/**
 * AquaLicious In-App Self-Update (OTA Web Bundle Updater)
 *
 * Powered by self-hosted @capgo/capacitor-updater with ECDSA P-256 signature verification,
 * reactive UI store (survives drawer close/re-render), staged restarts, and telemetry diagnostics.
 * Runs strictly within native Capacitor APK; cleanly no-ops in web browsers.
 */

import { useSyncExternalStore } from 'react';
import { isCapacitorApp } from '../utils/platform.js';
import { getUpdateCryptoKey, getPublicKeyFingerprint } from '../config/updatePublicKey.js';
import { verifyManifestSignatureWithKey } from '../utils/cryptoVerification.js';
import {
  APP_WEB_VERSION,
  APP_NATIVE_VERSION_NAME,
  APP_NATIVE_VERSION_CODE
} from '../config/appVersion.js';

export interface UpdateManifest {
  version: string;
  bundleUrl: string;
  checksum: string;
  minNativeVersion: number;
  mandatory?: boolean;
  releaseNotes?: string;
  signature: string;
}

export type UpdateCheckResult =
  | { status: 'disabled' }
  | { status: 'up_to_date'; version: string }
  | { status: 'native_update_required'; minNativeVersion: number; downloadUrl: string; message: string }
  | { status: 'update_ready'; version: string; releaseNotes?: string; mandatory: boolean }
  | { status: 'postponed'; version: string; message: string }
  | { status: 'error'; message: string; code?: string };

export type UpdaterPhase =
  | 'idle'
  | 'checking'
  | 'up_to_date'
  | 'downloading'
  | 'ready'
  | 'restarting'
  | 'native_update_required'
  | 'error';

export interface UpdateDiagnostics {
  nativeVersion: number;
  baseAppVersion: string;
  installedVersion: string;
  runningBundleVersion: string;
  versionComparison?: string;
  lastResult?: string;
  publicKeyFingerprint: string; // first 16 hex chars
  manifestUrl: string;
  lastCheckedAt?: string;
  httpStatus?: number;
  cacheControlHeader?: string;
  xVercelCacheHeader?: string;
  lastManifestFetched?: {
    version: string;
    bundleUrl: string;
    checksumPrefix: string;
    signatureLengthBytes: number;
    signatureFormat: string;
    rawPayload: string;
  } | null;
  signatureVerificationResult?: {
    status: 'PASS' | 'FAIL' | 'SKIPPED' | 'NOT_RUN';
    reason: string;
  };
  zipDownloadStatus?: {
    status: 'NOT_ATTEMPTED' | 'DOWNLOADING' | 'SUCCESS' | 'CHECKSUM_MISMATCH' | 'FAILED';
    checksumExpected?: string;
    error?: string;
  };
  failingStep:
    | 'none'
    | 'network'
    | 'timeout'
    | 'parse'
    | 'native_gate'
    | 'downgrade'
    | 'signature_verify'
    | 'download';
  lastError?: string;
}

export interface StagedBundleInfo {
  id?: string;
  version: string;
  releaseNotes?: string;
  mandatory: boolean;
}

export interface UpdaterState {
  phase: UpdaterPhase;
  message: string | null;
  supportCode: string | null;
  downloadPercent: number | null;
  readyBundle: StagedBundleInfo | null;
  nativeUpgrade: { minNativeVersion: number; downloadUrl: string } | null;
  runningVersion: string;
  isManual: boolean;
  dismissed: boolean;
  drawerOpen: boolean;
  updatedToastVersion: string | null;
  diagnostics: UpdateDiagnostics;
}

// Single source of truth derived from frontend/version.json via appVersion.ts
export const CURRENT_NATIVE_VERSION_CODE: number = APP_NATIVE_VERSION_CODE;
export const BASE_APP_VERSION: string = APP_NATIVE_VERSION_NAME;
export const BUNDLED_APP_VERSION: string = APP_WEB_VERSION;
export const DEFAULT_BUNDLE_VERSION: string = APP_WEB_VERSION;

export const DEFAULT_MANIFEST_URL = 'https://aqualicious.vercel.app/update-manifest.json';
export const UPDATE_MANIFEST_URL =
  (typeof import.meta !== 'undefined' && (import.meta as any).env?.VITE_UPDATE_MANIFEST_URL) ||
  DEFAULT_MANIFEST_URL;

export const CHECK_INTERVAL_MS = 2 * 60 * 60 * 1000; // Background checks rate-limited to every 2 hours
export const DEFAULT_CHECK_TIMEOUT_MS = 20_000; // 20s timeout on manual/background update checks

const STORAGE_ACTIVE_BUNDLE = 'aqualicious_active_bundle';
const STORAGE_LAST_CHECK = 'aqualicious_last_ota_check';
const STORAGE_STAGED_BUNDLE = 'aqualicious_staged_bundle';
const STORAGE_PENDING_UPDATED_VERSION = 'aqualicious_pending_updated_version';

function getCheckTimeoutMs(): number {
  if (typeof window !== 'undefined') {
    const override = Number((window as any).__AQUALICIOUS_UPDATER_TIMEOUT_MS__);
    if (Number.isFinite(override) && override > 0) return override;
  }
  return DEFAULT_CHECK_TIMEOUT_MS;
}

/**
 * Compares two semantic version strings numerically per segment (e.g. "2.0.10" > "2.0.9").
 * Returns > 0 if v1 > v2, < 0 if v1 < v2, and 0 if equal.
 */
export function compareSemver(v1: string, v2: string): number {
  const parse = (v: string) =>
    (v || '')
      .replace(/^[^\d]*/, '')
      .split('.')
      .map((n) => {
        const parsed = parseInt(n, 10);
        return Number.isNaN(parsed) ? 0 : parsed;
      });
  const p1 = parse(v1);
  const p2 = parse(v2);
  const maxLen = Math.max(p1.length, p2.length, 3);

  for (let i = 0; i < maxLen; i++) {
    const num1 = p1[i] || 0;
    const num2 = p2[i] || 0;
    if (num1 > num2) return 1;
    if (num1 < num2) return -1;
  }
  return 0;
}

/**
 * Returns the currently running web bundle version.
 */
export function getRunningBundleVersion(): string {
  if (typeof window === 'undefined') return BUNDLED_APP_VERSION;
  const stored = localStorage.getItem(STORAGE_ACTIVE_BUNDLE);
  if (stored && compareSemver(stored, BUNDLED_APP_VERSION) >= 0) {
    return stored;
  }
  return BUNDLED_APP_VERSION;
}

function readStagedBundleFromStorage(): StagedBundleInfo | null {
  if (typeof window === 'undefined') return null;
  try {
    const raw = localStorage.getItem(STORAGE_STAGED_BUNDLE);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (parsed && parsed.version && compareSemver(parsed.version, getRunningBundleVersion()) > 0) {
      return parsed;
    }
    localStorage.removeItem(STORAGE_STAGED_BUNDLE);
  } catch {
    localStorage.removeItem(STORAGE_STAGED_BUNDLE);
  }
  return null;
}

function createInitialDiagnostics(runningVer: string): UpdateDiagnostics {
  return {
    nativeVersion: CURRENT_NATIVE_VERSION_CODE,
    baseAppVersion: BASE_APP_VERSION,
    installedVersion: runningVer,
    runningBundleVersion: runningVer,
    versionComparison: 'Not checked yet',
    lastResult: 'Not checked yet',
    publicKeyFingerprint: 'ed5de5db3f339060',
    manifestUrl: UPDATE_MANIFEST_URL,
    failingStep: 'none'
  };
}

function createInitialState(): UpdaterState {
  const runningVer = getRunningBundleVersion();
  const staged = readStagedBundleFromStorage();
  return {
    phase: staged ? 'ready' : 'idle',
    message: staged ? 'Update downloaded. Restart to apply.' : null,
    supportCode: null,
    downloadPercent: null,
    readyBundle: staged,
    nativeUpgrade: null,
    runningVersion: runningVer,
    isManual: false,
    dismissed: false,
    drawerOpen: false,
    updatedToastVersion: null,
    diagnostics: createInitialDiagnostics(runningVer)
  };
}

let updaterState: UpdaterState = createInitialState();
const listeners = new Set<() => void>();
let inFlightCheckPromise: Promise<UpdateCheckResult> | null = null;
let initialized = false;

function emitState(): void {
  const runningVer = updaterState.runningVersion;
  updaterState = {
    ...updaterState,
    diagnostics: {
      ...updaterState.diagnostics,
      installedVersion: runningVer,
      runningBundleVersion: runningVer
    }
  };
  listeners.forEach((cb) => {
    try {
      cb();
    } catch {
      // Ignore subscriber render errors
    }
  });
}

export function subscribeUpdaterState(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getUpdaterState(): UpdaterState {
  return updaterState;
}

export function useUpdaterState(): UpdaterState {
  return useSyncExternalStore(subscribeUpdaterState, getUpdaterState, getUpdaterState);
}

export function setMobileDrawerOpen(isOpen: boolean): void {
  if (updaterState.drawerOpen === isOpen) return;
  updaterState.drawerOpen = isOpen;
  emitState();
}

export function dismissUpdaterMessage(): void {
  updaterState.dismissed = true;
  emitState();
}

export function dismissTransientUpdaterState(): void {
  const transient =
    updaterState.phase === 'up_to_date' ||
    updaterState.phase === 'error' ||
    updaterState.phase === 'idle';
  if (!transient) return;
  updaterState.dismissed = true;
  emitState();
}

export function dismissUpdatedToast(): void {
  if (!updaterState.updatedToastVersion) return;
  updaterState.updatedToastVersion = null;
  emitState();
}

/**
 * Returns latest snapshot of OTA updater diagnostics (safe to display, contains no secrets).
 */
export function getLastUpdateDiagnostics(): UpdateDiagnostics {
  return {
    ...updaterState.diagnostics,
    installedVersion: updaterState.runningVersion,
    runningBundleVersion: updaterState.runningVersion
  };
}

async function verifyManifestSignature(manifest: UpdateManifest): Promise<{ valid: boolean; reason: string }> {
  try {
    const key = await getUpdateCryptoKey();
    const isValid = await verifyManifestSignatureWithKey(manifest, key);
    return {
      valid: isValid,
      reason: isValid
        ? 'Signature successfully verified against embedded P-256 public key'
        : 'SubtleCrypto.verify returned false (signature does not match payload)'
    };
  } catch (err: any) {
    console.warn('[Updater] Signature verification error:', err.message);
    return {
      valid: false,
      reason: `Verification error: ${err.message || 'Unknown error'}`
    };
  }
}

export async function notifyAppReady(): Promise<void> {
  if (!isCapacitorApp()) return;
  try {
    const { CapacitorUpdater } = await import('@capgo/capacitor-updater');
    await CapacitorUpdater.notifyAppReady();
    console.log('[Updater] App startup verified (notifyAppReady succeeded).');
  } catch (err: any) {
    console.warn('[Updater] notifyAppReady warning:', err.message);
  }
}

async function fetchManifestWithTimeout(url: string, timeoutMs: number): Promise<Response> {
  const controller = new AbortController();
  let timerId: ReturnType<typeof setTimeout> | undefined;
  try {
    timerId = setTimeout(() => controller.abort(), timeoutMs);
    return await fetch(url, {
      cache: 'no-store',
      headers: {
        'Cache-Control': 'no-cache, no-store',
        Pragma: 'no-cache'
      },
      signal: controller.signal
    });
  } finally {
    if (timerId !== undefined) clearTimeout(timerId);
  }
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number, timeoutMessage: string): Promise<T> {
  let timerId: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<never>((_, reject) => {
    timerId = setTimeout(() => {
      const err = new Error(timeoutMessage);
      err.name = 'TimeoutError';
      reject(err);
    }, timeoutMs);
  });
  try {
    return await Promise.race([promise, timeoutPromise]);
  } finally {
    if (timerId !== undefined) clearTimeout(timerId);
  }
}

/**
 * Checks for updates against /update-manifest.json and downloads verified bundles.
 * Manual checks bypass the rate limit, always perform a cache-busted request,
 * and deduplicate concurrent calls so repeated taps never start parallel downloads.
 */
export async function checkAndApplyUpdate(options: { manual?: boolean } = {}): Promise<UpdateCheckResult> {
  const manual = Boolean(options.manual);

  if (!isCapacitorApp()) {
    if (manual) {
      updaterState.phase = 'error';
      updaterState.supportCode = 'UPD-WEB-01';
      updaterState.message = 'Updates apply inside the AquaLicious Android app. (UPD-WEB-01)';
      updaterState.isManual = true;
      updaterState.dismissed = false;
      updaterState.diagnostics.lastResult = 'disabled (web browser)';
      emitState();
    }
    return { status: 'disabled' };
  }

  // Deduplicate concurrent checks / spam taps
  if (inFlightCheckPromise) {
    if (manual) {
      updaterState.isManual = true;
      updaterState.dismissed = false;
      emitState();
    }
    return inFlightCheckPromise;
  }

  const now = Date.now();
  const lastCheck = parseInt(localStorage.getItem(STORAGE_LAST_CHECK) || '0', 10);

  if (!manual && now - lastCheck < CHECK_INTERVAL_MS) {
    console.log('[Updater] Skipping auto-check: rate limit active.');
    return { status: 'up_to_date', version: updaterState.runningVersion };
  }

  inFlightCheckPromise = (async (): Promise<UpdateCheckResult> => {
    localStorage.setItem(STORAGE_LAST_CHECK, String(now));
    const currentVersion = getRunningBundleVersion();
    updaterState.runningVersion = currentVersion;

    const fp = await getPublicKeyFingerprint();
    const timeoutMs = getCheckTimeoutMs();

    updaterState.diagnostics = {
      nativeVersion: CURRENT_NATIVE_VERSION_CODE,
      baseAppVersion: BASE_APP_VERSION,
      installedVersion: currentVersion,
      runningBundleVersion: currentVersion,
      versionComparison: 'Pending manifest fetch',
      lastResult: 'Checking…',
      publicKeyFingerprint: fp.slice(0, 16),
      manifestUrl: UPDATE_MANIFEST_URL,
      lastCheckedAt: new Date(now).toISOString(),
      failingStep: 'none',
      signatureVerificationResult: { status: 'NOT_RUN', reason: 'Update check in progress' },
      zipDownloadStatus: { status: 'NOT_ATTEMPTED' }
    };

    if (manual) {
      updaterState.phase = 'checking';
      updaterState.message = 'Checking for updates…';
      updaterState.supportCode = null;
      updaterState.downloadPercent = null;
      updaterState.isManual = true;
      updaterState.dismissed = false;
      emitState();
    }

    try {
      const nonce = Math.random().toString(36).slice(2, 8);
      const manifestFetchUrl = `${UPDATE_MANIFEST_URL}?t=${now}&r=${nonce}`;
      let res: Response;

      try {
        if (typeof navigator !== 'undefined' && navigator.onLine === false) {
          throw new Error('Browser reports offline');
        }
        res = await fetchManifestWithTimeout(manifestFetchUrl, timeoutMs);
        updaterState.diagnostics.httpStatus = res.status;
        updaterState.diagnostics.cacheControlHeader = res.headers.get('cache-control') || 'none';
        updaterState.diagnostics.xVercelCacheHeader = res.headers.get('x-vercel-cache') || 'none';
      } catch (networkErr: any) {
        const isTimeout = networkErr?.name === 'AbortError' || networkErr?.name === 'TimeoutError';
        const code = isTimeout ? 'UPD-TMO-01' : 'UPD-NET-01';
        const msg = isTimeout
          ? 'Update check timed out. Try again later. (UPD-TMO-01)'
          : 'No connection. Try again later. (UPD-NET-01)';

        console.warn(`[Updater] ${isTimeout ? 'Timeout' : 'Network'} fetch failed:`, networkErr?.message);
        updaterState.diagnostics.failingStep = isTimeout ? 'timeout' : 'network';
        updaterState.diagnostics.lastError = networkErr?.message || code;
        updaterState.diagnostics.lastResult = `error (${code})`;

        if (manual) {
          updaterState.phase = 'error';
          updaterState.supportCode = code;
          updaterState.message = msg;
          updaterState.dismissed = false;
          emitState();
        }
        return { status: 'error', message: msg, code };
      }

      if (!res.ok) {
        const code = 'UPD-SRV-01';
        const msg = "The update server isn't available right now. (UPD-SRV-01)";
        console.warn(`[Updater] HTTP error fetching manifest: ${res.status}`);
        updaterState.diagnostics.failingStep = 'network';
        updaterState.diagnostics.lastError = `HTTP ${res.status}`;
        updaterState.diagnostics.lastResult = `error (${code})`;

        if (manual) {
          updaterState.phase = 'error';
          updaterState.supportCode = code;
          updaterState.message = msg;
          updaterState.dismissed = false;
          emitState();
        }
        return { status: 'error', message: msg, code };
      }

      let manifest: UpdateManifest;
      try {
        const rawText = await res.text();
        manifest = JSON.parse(rawText);
      } catch (parseErr: any) {
        const code = 'UPD-SRV-02';
        const msg = "The update server isn't available right now. (UPD-SRV-02)";
        console.warn('[Updater] Manifest JSON parse failed:', parseErr?.message);
        updaterState.diagnostics.failingStep = 'parse';
        updaterState.diagnostics.lastError = parseErr?.message || 'Invalid JSON response';
        updaterState.diagnostics.lastResult = `error (${code})`;

        if (manual) {
          updaterState.phase = 'error';
          updaterState.supportCode = code;
          updaterState.message = msg;
          updaterState.dismissed = false;
          emitState();
        }
        return { status: 'error', message: msg, code };
      }

      if (!manifest.version || !manifest.bundleUrl || !manifest.checksum || !manifest.signature) {
        const code = 'UPD-SRV-02';
        const msg = "The update server isn't available right now. (UPD-SRV-02)";
        console.warn('[Updater] Invalid manifest structure:', manifest);
        updaterState.diagnostics.failingStep = 'parse';
        updaterState.diagnostics.lastError = 'Missing required fields in manifest';
        updaterState.diagnostics.lastResult = `error (${code})`;

        if (manual) {
          updaterState.phase = 'error';
          updaterState.supportCode = code;
          updaterState.message = msg;
          updaterState.dismissed = false;
          emitState();
        }
        return { status: 'error', message: msg, code };
      }

      // Record fetched manifest details in diagnostics (no secrets)
      let sigBytesLen = 0;
      let sigFormat = 'unknown';
      try {
        const cleanB64 = manifest.signature.replace(/-/g, '+').replace(/_/g, '/');
        const b = atob(cleanB64);
        sigBytesLen = b.length;
        if (sigBytesLen === 64) {
          sigFormat = 'IEEE P1363 (64 bytes)';
        } else if (sigBytesLen > 64 && b.charCodeAt(0) === 0x30) {
          sigFormat = `ASN.1 DER (${sigBytesLen} bytes)`;
        } else {
          sigFormat = `Raw (${sigBytesLen} bytes)`;
        }
      } catch {
        // Ignore decode inspection errors
      }

      updaterState.diagnostics.lastManifestFetched = {
        version: manifest.version,
        bundleUrl: manifest.bundleUrl,
        checksumPrefix: manifest.checksum.slice(0, 12),
        signatureLengthBytes: sigBytesLen,
        signatureFormat: sigFormat,
        rawPayload: `${manifest.version}:${manifest.checksum}`
      };

      // Native Version Gate
      if (manifest.minNativeVersion && manifest.minNativeVersion > CURRENT_NATIVE_VERSION_CODE) {
        const code = 'UPD-APK-01';
        const msg = 'App update required. Please download the latest version from our website. (UPD-APK-01)';
        updaterState.diagnostics.failingStep = 'native_gate';
        updaterState.diagnostics.versionComparison = `Native ${CURRENT_NATIVE_VERSION_CODE} < required ${manifest.minNativeVersion}`;
        updaterState.diagnostics.lastResult = `native_update_required (${code})`;

        const upgradeDetail = {
          minNativeVersion: manifest.minNativeVersion,
          downloadUrl: 'https://aqualicious.vercel.app'
        };
        updaterState.nativeUpgrade = upgradeDetail;
        updaterState.phase = 'native_update_required';
        updaterState.supportCode = code;
        updaterState.message = msg;
        updaterState.dismissed = false;
        emitState();

        window.dispatchEvent(new CustomEvent('aqualicious:native-upgrade-required', { detail: upgradeDetail }));
        return {
          status: 'native_update_required',
          minNativeVersion: manifest.minNativeVersion,
          downloadUrl: 'https://aqualicious.vercel.app',
          message: msg
        };
      }

      // Numeric per-segment Version Comparison & Downgrade Rejection
      const cmp = compareSemver(manifest.version, currentVersion);
      if (cmp < 0) {
        const code = 'UPD-DWG-01';
        const msg = 'This update is older than your current version and was not installed. Your app is unchanged. (UPD-DWG-01)';
        console.warn(`[Updater] REJECTED downgrade: manifest ${manifest.version} < installed ${currentVersion}`);
        updaterState.diagnostics.failingStep = 'downgrade';
        updaterState.diagnostics.versionComparison = `${manifest.version} < ${currentVersion} (downgrade rejected)`;
        updaterState.diagnostics.signatureVerificationResult = {
          status: 'SKIPPED',
          reason: `Downgrade blocked (${manifest.version} < ${currentVersion})`
        };
        updaterState.diagnostics.lastResult = `error (${code})`;

        if (manual) {
          updaterState.phase = 'error';
          updaterState.supportCode = code;
          updaterState.message = msg;
          updaterState.dismissed = false;
          emitState();
        }
        return { status: 'error', message: msg, code };
      }

      if (cmp === 0) {
        // Check if update is already downloaded and waiting for restart
        if (updaterState.readyBundle && compareSemver(updaterState.readyBundle.version, currentVersion) > 0) {
          updaterState.phase = 'ready';
          updaterState.message = 'Update downloaded. Restart to apply.';
          updaterState.dismissed = false;
          emitState();
          return {
            status: 'update_ready',
            version: updaterState.readyBundle.version,
            releaseNotes: updaterState.readyBundle.releaseNotes,
            mandatory: updaterState.readyBundle.mandatory
          };
        }

        const msg = `You're up to date. Version ${currentVersion}.`;
        console.log(`[Updater] Current bundle (${currentVersion}) is up to date.`);
        updaterState.diagnostics.versionComparison = `${manifest.version} == ${currentVersion} (up to date)`;
        updaterState.diagnostics.signatureVerificationResult = {
          status: 'SKIPPED',
          reason: `Current bundle (${currentVersion}) equals manifest (${manifest.version})`
        };
        updaterState.diagnostics.lastResult = 'up_to_date';

        if (manual) {
          updaterState.phase = 'up_to_date';
          updaterState.supportCode = null;
          updaterState.message = msg;
          updaterState.dismissed = false;
          emitState();
        }
        return { status: 'up_to_date', version: currentVersion };
      }

      // Update is newer (cmp > 0)
      updaterState.diagnostics.versionComparison = `${manifest.version} > ${currentVersion} (update available)`;

      // Guard against interrupting checkout or upload in progress
      if ((window as any).__AQUALICIOUS_BUSY__) {
        const code = 'UPD-BSY-01';
        const msg = 'Finish your current checkout or upload before installing updates. (UPD-BSY-01)';
        console.log('[Updater] Postponing update: user activity in progress.');
        updaterState.diagnostics.signatureVerificationResult = {
          status: 'SKIPPED',
          reason: 'User busy flag set (__AQUALICIOUS_BUSY__)'
        };
        updaterState.diagnostics.lastResult = 'postponed (busy)';
        if (manual) {
          updaterState.phase = 'error';
          updaterState.supportCode = code;
          updaterState.message = msg;
          updaterState.dismissed = false;
          emitState();
          return { status: 'postponed', version: currentVersion, message: msg };
        }
        return { status: 'postponed', version: currentVersion, message: msg };
      }

      // Skip re-download if this exact version is already staged for restart
      if (updaterState.readyBundle && compareSemver(updaterState.readyBundle.version, manifest.version) === 0) {
        updaterState.phase = 'ready';
        updaterState.message = 'Update downloaded. Restart to apply.';
        updaterState.diagnostics.lastResult = 'update_ready (already staged)';
        updaterState.dismissed = false;
        emitState();
        return {
          status: 'update_ready',
          version: updaterState.readyBundle.version,
          releaseNotes: updaterState.readyBundle.releaseNotes,
          mandatory: updaterState.readyBundle.mandatory
        };
      }

      // Digital Signature Verification BEFORE downloading zip (ECDSA P-256)
      const sigCheck = await verifyManifestSignature(manifest);
      if (!sigCheck.valid) {
        const code = 'UPD-SIG-01';
        const msg = "This update couldn't be verified and was not installed. Your app is unchanged. (UPD-SIG-01)";
        console.error('[Updater] REJECTED: Digital signature verification failed for bundle', manifest.version, sigCheck.reason);
        updaterState.diagnostics.failingStep = 'signature_verify';
        updaterState.diagnostics.signatureVerificationResult = {
          status: 'FAIL',
          reason: sigCheck.reason
        };
        updaterState.diagnostics.lastResult = `error (${code})`;

        if (manual) {
          updaterState.phase = 'error';
          updaterState.supportCode = code;
          updaterState.message = msg;
          updaterState.dismissed = false;
          emitState();
        }
        return { status: 'error', message: msg, code };
      }

      updaterState.diagnostics.signatureVerificationResult = {
        status: 'PASS',
        reason: sigCheck.reason
      };

      // Download and stage via CapacitorUpdater.next() (never terminal set() before user clicks Restart)
      const resolvedBundleUrl = manifest.bundleUrl.startsWith('http')
        ? manifest.bundleUrl
        : new URL(manifest.bundleUrl, UPDATE_MANIFEST_URL).toString();

      updaterState.phase = 'downloading';
      updaterState.downloadPercent = 0;
      updaterState.message = 'Update available, downloading…';
      updaterState.dismissed = false;
      updaterState.diagnostics.zipDownloadStatus = {
        status: 'DOWNLOADING',
        checksumExpected: manifest.checksum
      };
      emitState();

      console.log(`[Updater] Downloading verified update bundle v${manifest.version}...`);

      let bundle: any;
      let downloadListenerHandle: { remove: () => Promise<void> } | null = null;
      try {
        const { CapacitorUpdater } = await import('@capgo/capacitor-updater');

        if (typeof CapacitorUpdater.addListener === 'function') {
          try {
            downloadListenerHandle = await CapacitorUpdater.addListener('download', (ev: any) => {
              const pct = typeof ev?.percent === 'number' ? Math.max(0, Math.min(100, Math.round(ev.percent))) : null;
              if (pct !== null && updaterState.phase === 'downloading') {
                updaterState.downloadPercent = pct;
                updaterState.message = `Update available, downloading… (${pct}%)`;
                emitState();
              }
            });
          } catch {
            // Optional progress listener
          }
        }

        bundle = await withTimeout(
          CapacitorUpdater.download({
            url: resolvedBundleUrl,
            version: manifest.version,
            checksum: manifest.checksum
          }),
          timeoutMs,
          'Bundle download timed out'
        );

        // Stage bundle for next launch / Restart without blowing away active React state
        if (typeof CapacitorUpdater.next === 'function' && bundle?.id) {
          await CapacitorUpdater.next({ id: bundle.id });
        }

        const stagedInfo: StagedBundleInfo = {
          id: bundle?.id,
          version: manifest.version,
          releaseNotes: manifest.releaseNotes,
          mandatory: Boolean(manifest.mandatory)
        };
        localStorage.setItem(STORAGE_STAGED_BUNDLE, JSON.stringify(stagedInfo));

        updaterState.phase = 'ready';
        updaterState.downloadPercent = 100;
        updaterState.supportCode = null;
        updaterState.readyBundle = stagedInfo;
        updaterState.message = 'Update downloaded. Restart to apply.';
        updaterState.dismissed = false;
        updaterState.diagnostics.zipDownloadStatus = {
          status: 'SUCCESS',
          checksumExpected: manifest.checksum
        };
        updaterState.diagnostics.failingStep = 'none';
        updaterState.diagnostics.lastResult = `update_ready (${manifest.version})`;
        emitState();

        console.log(`[Updater] Bundle v${manifest.version} downloaded and staged for restart.`);

        window.dispatchEvent(
          new CustomEvent('aqualicious:update-ready', {
            detail: {
              version: manifest.version,
              releaseNotes: manifest.releaseNotes,
              mandatory: Boolean(manifest.mandatory)
            }
          })
        );

        return {
          status: 'update_ready',
          version: manifest.version,
          releaseNotes: manifest.releaseNotes,
          mandatory: Boolean(manifest.mandatory)
        };
      } catch (downloadErr: any) {
        const errMsg = downloadErr?.message || 'Download failed';
        const isTimeout = downloadErr?.name === 'TimeoutError' || /timed? out/i.test(errMsg);
        const isChecksum = /checksum/i.test(errMsg);
        const code = isTimeout ? 'UPD-TMO-01' : 'UPD-CHK-01';
        const msg = isTimeout
          ? 'Update download timed out. Try again later. (UPD-TMO-01)'
          : "This update couldn't be verified and was not installed. Your app is unchanged. (UPD-CHK-01)";

        console.error('[Updater] Bundle download/verify failed:', errMsg);
        updaterState.diagnostics.failingStep = isTimeout ? 'timeout' : 'download';
        updaterState.diagnostics.lastError = errMsg;
        updaterState.diagnostics.lastResult = `error (${code})`;
        updaterState.diagnostics.zipDownloadStatus = {
          status: isChecksum ? 'CHECKSUM_MISMATCH' : 'FAILED',
          checksumExpected: manifest.checksum,
          error: errMsg
        };

        // Clean up any partial unactivated bundle WITHOUT calling reset()
        // (CapacitorUpdater.reset() forcibly reloads the WebView back to builtin and wipes the error UI).
        try {
          if (bundle?.id) {
            const { CapacitorUpdater } = await import('@capgo/capacitor-updater');
            if (typeof CapacitorUpdater.delete === 'function') {
              await CapacitorUpdater.delete({ id: bundle.id });
            }
          }
        } catch {
          // Ignore partial bundle cleanup errors
        }

        updaterState.phase = 'error';
        updaterState.supportCode = code;
        updaterState.downloadPercent = null;
        updaterState.message = msg;
        updaterState.dismissed = false;
        emitState();

        return { status: 'error', message: msg, code };
      } finally {
        if (downloadListenerHandle && typeof downloadListenerHandle.remove === 'function') {
          downloadListenerHandle.remove().catch(() => {});
        }
      }
    } catch (err: any) {
      const code = 'UPD-GEN-01';
      const msg = 'Update check failed. Please try again later. (UPD-GEN-01)';
      console.warn('[Updater] Unexpected error during update check:', err?.message);
      updaterState.diagnostics.lastError = err?.message || 'Unexpected error';
      updaterState.diagnostics.lastResult = `error (${code})`;
      if (manual) {
        updaterState.phase = 'error';
        updaterState.supportCode = code;
        updaterState.message = msg;
        updaterState.dismissed = false;
        emitState();
      }
      return { status: 'error', message: msg, code };
    } finally {
      inFlightCheckPromise = null;
    }
  })();

  return inFlightCheckPromise;
}

/**
 * Restarts the app immediately to activate a downloaded bundle.
 * Never interrupts active checkout or file upload.
 */
export async function restartApp(): Promise<void> {
  if (!isCapacitorApp()) return;

  if ((window as any).__AQUALICIOUS_BUSY__) {
    updaterState.phase = 'error';
    updaterState.supportCode = 'UPD-BSY-01';
    updaterState.message = 'Finish your current checkout or upload before restarting. (UPD-BSY-01)';
    updaterState.dismissed = false;
    emitState();
    return;
  }

  const staged = updaterState.readyBundle || readStagedBundleFromStorage();
  updaterState.phase = 'restarting';
  updaterState.message = 'Restarting to apply update…';
  emitState();

  if (staged?.version) {
    localStorage.setItem(STORAGE_PENDING_UPDATED_VERSION, staged.version);
    localStorage.setItem(STORAGE_ACTIVE_BUNDLE, staged.version);
    localStorage.removeItem(STORAGE_STAGED_BUNDLE);
  }

  try {
    const { CapacitorUpdater } = await import('@capgo/capacitor-updater');
    if (staged?.id && typeof CapacitorUpdater.set === 'function') {
      await CapacitorUpdater.set({ id: staged.id });
    } else {
      await CapacitorUpdater.reload();
    }
  } catch {
    window.location.reload();
  }
}

async function reconcileStartupVersion(): Promise<void> {
  if (!isCapacitorApp()) return;

  const prevStored = localStorage.getItem(STORAGE_ACTIVE_BUNDLE);
  const pendingUpdated = localStorage.getItem(STORAGE_PENDING_UPDATED_VERSION);

  let effectiveVersion = getRunningBundleVersion();

  try {
    const { CapacitorUpdater } = await import('@capgo/capacitor-updater');
    if (typeof CapacitorUpdater.current === 'function') {
      const curr = await CapacitorUpdater.current();
      const nativeBundleId = curr?.bundle?.id;
      const nativeBundleVer = curr?.bundle?.version;

      if (nativeBundleId === 'builtin') {
        // Rolled back to builtin APK web assets (or first launch)
        if (pendingUpdated && compareSemver(pendingUpdated, BUNDLED_APP_VERSION) > 0) {
          localStorage.removeItem(STORAGE_PENDING_UPDATED_VERSION);
        }
        effectiveVersion = BUNDLED_APP_VERSION;
      } else if (nativeBundleVer && /^\d+\.\d+\.\d+/.test(nativeBundleVer)) {
        effectiveVersion =
          compareSemver(nativeBundleVer, BUNDLED_APP_VERSION) >= 0
            ? nativeBundleVer
            : BUNDLED_APP_VERSION;
      }
    }
  } catch {
    // Fallback strictly to compiled BUNDLED_APP_VERSION vs storage
  }

  localStorage.setItem(STORAGE_ACTIVE_BUNDLE, effectiveVersion);
  updaterState.runningVersion = effectiveVersion;

  const upgradedFromPrevBundle = Boolean(prevStored && compareSemver(BUNDLED_APP_VERSION, prevStored) > 0);
  const completedPendingRestart = Boolean(pendingUpdated && compareSemver(effectiveVersion, pendingUpdated) >= 0);

  if (completedPendingRestart || upgradedFromPrevBundle) {
    localStorage.removeItem(STORAGE_PENDING_UPDATED_VERSION);
    localStorage.removeItem(STORAGE_STAGED_BUNDLE);
    updaterState.readyBundle = null;
    if (updaterState.phase === 'ready') {
      updaterState.phase = 'idle';
      updaterState.message = null;
    }
    updaterState.updatedToastVersion = effectiveVersion;
  }

  emitState();
}

/**
 * Initializes update listener, startup reconciliation, and rollback safety handshake.
 */
export function initAppUpdater(): void {
  if (!isCapacitorApp() || initialized) return;
  initialized = true;

  reconcileStartupVersion().catch(() => {});
  notifyAppReady().catch(() => {});

  // Defer first background check by 5 seconds to prioritize initial UI render
  setTimeout(() => {
    checkAndApplyUpdate({ manual: false }).catch(() => {});
  }, 5000);

  // Background check on app resume from background
  const capApp = (window as any).Capacitor?.Plugins?.App;
  if (capApp && typeof capApp.addListener === 'function') {
    capApp.addListener('appStateChange', (state: { isActive: boolean }) => {
      if (state.isActive) {
        checkAndApplyUpdate({ manual: false }).catch(() => {});
      }
    });
  }
}
