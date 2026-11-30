#!/usr/bin/env node
/**
 * AquaLicious Mobile App OTA Updater E2E Verification Suite (Local Mock Server)
 *
 * Strictly uses a local Node HTTP mock update server (zero live requests)
 * and mocks @capgo/capacitor-updater's native bridge in Playwright (390x844).
 *
 * Prints one PASS/FAIL/BLOCKED line per check and saves screenshots to tests/screenshots/.
 */

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { chromium } from '../tools/node_modules/playwright/index.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, '..');
const distDir = path.join(rootDir, 'frontend', 'dist');
const screenshotsDir = path.join(__dirname, 'screenshots');
fs.mkdirSync(screenshotsDir, { recursive: true });

const versionMeta = JSON.parse(fs.readFileSync(path.join(rootDir, 'frontend', 'version.json'), 'utf8'));
const CURRENT_WEB_VER = versionMeta.webVersion;
const [curMaj, curMin, curPatch] = CURRENT_WEB_VER.split('.').map(Number);
const NEXT_WEB_VER = `${curMaj}.${curMin}.${curPatch + 1}`;
const privKeyPath = path.join(rootDir, 'tools', 'keys', 'ota_private_key.pem');
const privKeyPem = fs.readFileSync(privKeyPath, 'utf8');

function signPayload(version, checksum) {
  const sig = crypto.sign('SHA256', Buffer.from(`${version}:${checksum}`, 'utf8'), {
    key: privKeyPem,
    dsaEncoding: 'ieee-p1363'
  });
  return sig.toString('base64');
}

function makeSampleBundleBytes(version) {
  // Valid minimal payload for local mock ZIP transport & SHA-256 verification
  return Buffer.from(`PK_MOCK_AQUALICIOUS_BUNDLE_${version}_${'x'.repeat(2048)}`, 'utf8');
}

let passed = 0;
let failed = 0;
function report(cond, name, detail = '') {
  if (cond) {
    console.log(`PASS ${name}${detail ? ' (' + detail + ')' : ''}`);
    passed++;
  } else {
    console.error(`FAIL ${name}${detail ? ': ' + detail : ''}`);
    failed++;
  }
}

// Configurable local mock update server state
const mockState = {
  mode: 'up_to_date', // up_to_date | upgrade | bad_sig | wrong_checksum | html | 500 | timeout | downgrade
  targetVersion: CURRENT_WEB_VER,
  manifestRequests: [],
  bundleRequests: [],
  delayMs: 40
};

const mime = {
  html: 'text/html; charset=utf-8',
  js: 'application/javascript; charset=utf-8',
  css: 'text/css; charset=utf-8',
  json: 'application/json; charset=utf-8',
  svg: 'image/svg+xml',
  png: 'image/png',
  ttf: 'font/ttf'
};

const server = http.createServer(async (req, res) => {
  const urlObj = new URL(req.url || '/', 'http://127.0.0.1');
  const pathname = urlObj.pathname;

  if (pathname === '/__mock/update-manifest.json') {
    mockState.manifestRequests.push({
      url: req.url,
      cacheControl: req.headers['cache-control'] || '',
      pragma: req.headers['pragma'] || '',
      ts: Date.now()
    });

    if (mockState.delayMs > 0) {
      await new Promise((r) => setTimeout(r, mockState.delayMs));
    }

    if (mockState.mode === 'timeout') {
      await new Promise((r) => setTimeout(r, 3500));
      if (!res.writableEnded) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('{}');
      }
      return;
    }

    if (mockState.mode === '500') {
      res.writeHead(500, { 'Content-Type': 'text/plain' });
      res.end('Internal Server Error');
      return;
    }

    if (mockState.mode === 'html') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end('<!doctype html><html><body>SPA Fallback HTML</body></html>');
      return;
    }

    const ver = mockState.targetVersion;
    const bundleBytes = makeSampleBundleBytes(ver);
    const realChecksum = crypto.createHash('sha256').update(bundleBytes).digest('hex');

    let checksum = realChecksum;
    let signature = signPayload(ver, checksum);

    if (mockState.mode === 'bad_sig') {
      // Flip first characters of genuine signature
      signature = 'AAAA' + signature.slice(4);
    } else if (mockState.mode === 'wrong_checksum') {
      // Valid signature for manifest checksum, but actual zip bytes won't match checksum!
      checksum = 'deadbeef'.repeat(8);
      signature = signPayload(ver, checksum);
    }

    res.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-cache, no-store, must-revalidate'
    });
    res.end(
      JSON.stringify({
        version: ver,
        bundleUrl: `https://aqualicious.vercel.app/updates/bundle-${ver}.zip`,
        checksum,
        minNativeVersion: 1,
        mandatory: false,
        releaseNotes: `Release ${ver}`,
        signature
      })
    );
    return;
  }

  if (pathname.startsWith('/__mock/updates/')) {
    const file = path.basename(pathname);
    mockState.bundleRequests.push({ file, ts: Date.now() });
    const match = file.match(/bundle-(.+)\.zip/);
    const ver = match ? match[1] : CURRENT_WEB_VER;
    if (mockState.mode === 'timeout') {
      await new Promise((r) => setTimeout(r, 3500));
    }
    const bundleBytes = makeSampleBundleBytes(ver);
    res.writeHead(200, {
      'Content-Type': 'application/zip',
      'Content-Length': String(bundleBytes.length)
    });
    res.end(bundleBytes);
    return;
  }

  // Static frontend/dist hosting
  let filePath = path.join(distDir, pathname === '/' ? 'index.html' : pathname);
  if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
    filePath = path.join(distDir, 'index.html');
  }
  const ext = path.extname(filePath).slice(1);
  res.writeHead(200, { 'Content-Type': mime[ext] || 'application/octet-stream' });
  fs.createReadStream(filePath).pipe(res);
});

await new Promise((r) => server.listen(0, '127.0.0.1', r));
const baseUrl = `http://127.0.0.1:${server.address().port}`;

async function setupCapacitorContext(browser) {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 } });

  // Proxy updater URLs to local HTTP mock server (zero live traffic)
  await ctx.route('https://aqualicious.vercel.app/update-manifest.json**', async (route) => {
    const req = route.request();
    const u = new URL(req.url());
    try {
      const r = await fetch(`${baseUrl}/__mock/update-manifest.json${u.search}`, {
        headers: await req.allHeaders()
      });
      const body = await r.text();
      await route.fulfill({
        status: r.status,
        headers: Object.fromEntries(r.headers.entries()),
        body
      });
    } catch (err) {
      await route.abort('internetdisconnected');
    }
  });

  await ctx.route('https://aqualicious.vercel.app/updates/**', async (route) => {
    const req = route.request();
    const u = new URL(req.url());
    try {
      const r = await fetch(`${baseUrl}/__mock${u.pathname}`);
      const buf = Buffer.from(await r.arrayBuffer());
      await route.fulfill({
        status: r.status,
        headers: Object.fromEntries(r.headers.entries()),
        body: buf
      });
    } catch {
      await route.abort('failed');
    }
  });

  // Stub backend API requests
  await ctx.route('**/api/products**', (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: '[]' })
  );
  await ctx.route('**/api/config**', (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: '{}' })
  );
  await ctx.route('**/api/**', (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: '[]' })
  );

  await ctx.addInitScript(() => {
    window.__AQUALICIOUS_UPDATER_TIMEOUT_MS__ = 1200;
    window.androidBridge = {};

    const listenersMap = new Map();
    const nextCallbackIds = { count: 1 };

    const getBundleState = () => {
      try {
        return JSON.parse(localStorage.getItem('__mock_capgo_state__') || 'null') || {
          current: { id: 'builtin', version: '' },
          next: null,
          resetCalls: 0,
          downloadCalls: 0
        };
      } catch {
        return { current: { id: 'builtin', version: '' }, next: null, resetCalls: 0, downloadCalls: 0 };
      }
    };
    const saveBundleState = (s) => localStorage.setItem('__mock_capgo_state__', JSON.stringify(s));

    const emitDownload = (id, percent) => {
      const cbs = listenersMap.get('download') || [];
      cbs.forEach((cb) => {
        try {
          cb({ percent, bundle: { id } });
        } catch {}
      });
    };

    const pluginImpl = {
      async notifyAppReady() {
        return {};
      },
      async current() {
        const s = getBundleState();
        return { bundle: s.current, native: '1.0.0' };
      },
      async download(opts) {
        const s = getBundleState();
        s.downloadCalls = (s.downloadCalls || 0) + 1;
        saveBundleState(s);

        const id = 'bundle-' + opts.version;
        emitDownload(id, 25);
        const resp = await fetch(opts.url);
        if (!resp.ok) throw new Error('Download HTTP ' + resp.status);
        emitDownload(id, 65);
        const ab = await resp.arrayBuffer();
        const digestBuf = await crypto.subtle.digest('SHA-256', ab);
        const actualHex = Array.from(new Uint8Array(digestBuf))
          .map((b) => b.toString(16).padStart(2, '0'))
          .join('');
        if (opts.checksum && actualHex.toLowerCase() !== opts.checksum.toLowerCase()) {
          throw new Error('Checksum verification failed');
        }
        emitDownload(id, 100);
        return { id, version: opts.version, checksum: actualHex, status: 'pending' };
      },
      async next(opts) {
        const s = getBundleState();
        const ver = String(opts.id || '').replace(/^bundle-/, '');
        s.next = { id: opts.id, version: ver };
        saveBundleState(s);
        window.__CAPGO_NEXT_CALLED__ = opts.id;
        return { id: opts.id, version: ver };
      },
      async set(opts) {
        const s = getBundleState();
        const ver = String(opts.id || '').replace(/^bundle-/, '');
        s.current = { id: opts.id, version: ver };
        s.next = null;
        saveBundleState(s);
        window.__CAPGO_SET_CALLED__ = opts.id;
        window.location.reload();
        return new Promise(() => {});
      },
      async reload() {
        const s = getBundleState();
        if (s.next) {
          s.current = s.next;
          s.next = null;
          saveBundleState(s);
        }
        window.location.reload();
        return new Promise(() => {});
      },
      async reset() {
        const s = getBundleState();
        s.next = null;
        s.resetCalls = (s.resetCalls || 0) + 1;
        saveBundleState(s);
        window.__CAPGO_RESET_CALLED__ = (window.__CAPGO_RESET_CALLED__ || 0) + 1;
        return {};
      },
      async delete(opts) {
        window.__CAPGO_DELETE_CALLED__ = (window.__CAPGO_DELETE_CALLED__ || 0) + 1;
        return { deleted: opts?.id || true };
      }
    };

    window.Capacitor = {
      PluginHeaders: [
        {
          name: 'CapacitorUpdater',
          methods: [
            { name: 'notifyAppReady', rtype: 'promise' },
            { name: 'current', rtype: 'promise' },
            { name: 'download', rtype: 'promise' },
            { name: 'next', rtype: 'promise' },
            { name: 'set', rtype: 'promise' },
            { name: 'reload', rtype: 'promise' },
            { name: 'reset', rtype: 'promise' },
            { name: 'delete', rtype: 'promise' },
            { name: 'addListener', rtype: 'callback' },
            { name: 'removeListener', rtype: 'promise' }
          ]
        }
      ],
      nativePromise(plugin, method, options) {
        if (plugin !== 'CapacitorUpdater') return Promise.resolve({});
        if (method === 'removeListener') {
          const arr = listenersMap.get(options.eventName) || [];
          listenersMap.set(options.eventName, arr.filter((fn) => fn !== options.__cb));
          return Promise.resolve();
        }
        if (typeof pluginImpl[method] === 'function') {
          return pluginImpl[method](options || {});
        }
        return Promise.reject(new Error(`Mock method ${method} missing`));
      },
      nativeCallback(plugin, method, options, callback) {
        if (plugin === 'CapacitorUpdater' && method === 'addListener') {
          const ev = options.eventName;
          const arr = listenersMap.get(ev) || [];
          arr.push(callback);
          listenersMap.set(ev, arr);
          return String(nextCallbackIds.count++);
        }
        return '0';
      }
    };
  });

  return ctx;
}

const browser = await chromium.launch({
  executablePath: 'C:/Program Files/Google/Chrome/Application/chrome.exe'
});

try {
  console.log('======================================================================');
  console.log('AQUALICIOUS MOBILE OTA UPDATER E2E SPECIFICATION TESTS');
  console.log(`Mock Update Server: ${baseUrl} | Installed Baseline: ${CURRENT_WEB_VER}`);
  console.log('======================================================================');

  // -------------------------------------------------------------------------
  // 1. Manual Up-To-Date Check, Persistence Past 5s, Drawer Close Toast, Nav Clear, & Rate-Limit Bypass
  // -------------------------------------------------------------------------
  {
    const ctx = await setupCapacitorContext(browser);
    const page = await ctx.newPage();

    // Seed recent background check timestamp (rate limit active!) BEFORE loading
    await page.addInitScript(() => {
      localStorage.setItem('aqualicious_last_ota_check', String(Date.now() - 10_000));
    });

    mockState.mode = 'up_to_date';
    mockState.targetVersion = CURRENT_WEB_VER;
    mockState.delayMs = 250;
    mockState.manifestRequests = [];

    await page.goto(`${baseUrl}/#/`, { waitUntil: 'domcontentloaded' });
    await page.locator('#splash').waitFor({ state: 'detached', timeout: 5000 }).catch(() => {});

    // Open hamburger drawer
    await page.locator('button[aria-label="Toggle Navigation"]').click();
    await page.waitForTimeout(200);

    // Check simplified single customer version label (not "Version 1.0.0 (bundle 2.0.x)")
    const verLabelText = await page.locator('span[title="Tap 5 times for diagnostics"]').innerText();
    report(
      verLabelText.trim() === `Version ${CURRENT_WEB_VER}`,
      `Menu shows simplified customer version label ("${verLabelText.trim()}")`
    );

    // Tap "Check for updates" while rate-limit window is active -> must STILL fetch!
    const checkBtn = page.locator('button:has-text("Check for updates")');
    await checkBtn.click();

    // Verify immediate "Checking for updates..." + disabled button
    await page.waitForTimeout(60);
    const checkingText = await page.locator('[data-testid="drawer-updater-status"]').innerText();
    const isDisabledDuringCheck = await page.locator('button:has-text("Checking for updates")').isDisabled();
    report(
      checkingText.includes('Checking for updates') && isDisabledDuringCheck,
      'Tapping Check shows "Checking for updates…" and disables button'
    );

    // Wait for completion
    await page.waitForFunction(
      (ver) => (document.querySelector('[data-testid="drawer-updater-status"]')?.textContent || '').includes(`Version ${ver}`),
      CURRENT_WEB_VER
    );
    const upToDateText = await page.locator('[data-testid="drawer-updater-status"]').innerText();
    report(
      upToDateText.includes(`You're up to date. Version ${CURRENT_WEB_VER}.`),
      `Up-to-date check displays "You're up to date. Version ${CURRENT_WEB_VER}."`
    );

    // Verify rate limit was bypassed and fresh no-cache headers were sent
    report(
      mockState.manifestRequests.length === 1 &&
        mockState.manifestRequests[0].cacheControl.includes('no-store') &&
        mockState.manifestRequests[0].url.includes('t='),
      'Manual tap right after background check performed fresh cache-busted no-store request'
    );

    await page.screenshot({ path: path.join(screenshotsDir, 'updater_up_to_date_390.png') });

    // Confirm message does NOT vanish after 4.5 seconds!
    await page.waitForTimeout(4500);
    const stillVisibleAfter45s = await page.locator('[data-testid="drawer-updater-status"]').isVisible();
    report(stillVisibleAfter45s, 'Result message stays visible past 4.5s (not cleared by finally timer)');

    // Close drawer -> message appears as persistent toast!
    await page.locator('.aq-drawer-backdrop').click({ position: { x: 10, y: 780 } });
    await page.waitForTimeout(200);
    const toastVisible = await page.locator('[data-testid="updater-toast"]').isVisible();
    const toastText = await page.locator('[data-testid="updater-toast"]').innerText();
    report(
      toastVisible && toastText.includes(`You're up to date. Version ${CURRENT_WEB_VER}.`),
      'Closing drawer surfaces result as persistent toast'
    );
    await page.screenshot({ path: path.join(screenshotsDir, 'updater_toast_closed_drawer_390.png') });

    // Reopen drawer -> message still survives!
    await page.locator('button[aria-label="Toggle Navigation"]').click();
    await page.waitForTimeout(200);
    report(
      await page.locator('[data-testid="drawer-updater-status"]').isVisible(),
      'Message survives closing and reopening drawer'
    );

    // Verify Details modal shows installed version, Android shell, manifest fetched, comparison, lastResult, failingStep
    await page.locator('[data-testid="drawer-updater-status"] button:has-text("Details")').click();
    await page.waitForSelector('[role="dialog"][aria-labelledby="diagnostics-modal-title"]');
    const diagText = await page.locator('[role="dialog"][aria-labelledby="diagnostics-modal-title"]').innerText();
    report(
      diagText.includes(`Installed Version:\n${CURRENT_WEB_VER}`) || diagText.includes(CURRENT_WEB_VER) &&
        diagText.includes('Android App Shell:') &&
        diagText.includes('Manifest Version Fetched:') &&
        diagText.includes('Version Comparison:') &&
        diagText.includes('Last Result:') &&
        diagText.includes('Failing Step:') &&
        !diagText.includes('PRIVATE KEY'),
      'Diagnostics Details panel shows full telemetry and zero secrets'
    );
    await page.screenshot({ path: path.join(screenshotsDir, 'updater_diagnostics_390.png') });
    await page.locator('[role="dialog"][aria-labelledby="diagnostics-modal-title"] button:has-text("Close")').click();

    // Navigate away -> transient up-to-date message clears
    await page.locator('.aq-drawer-backdrop').click({ position: { x: 10, y: 780 } });
    await page.locator('a[href="#/login"]').first().click();
    await page.waitForTimeout(250);
    report(
      (await page.locator('[data-testid="updater-toast"]').count()) === 0,
      'Leaving the page dismisses transient update result message'
    );

    await ctx.close();
  }

  // -------------------------------------------------------------------------
  // 2. Real Update Flow (CURRENT -> NEXT), Progress, Staging via next(), Restart & Post-Restart Toast
  // -------------------------------------------------------------------------
  {
    const ctx = await setupCapacitorContext(browser);
    const page = await ctx.newPage();

    mockState.mode = 'upgrade';
    mockState.targetVersion = NEXT_WEB_VER;
    mockState.delayMs = 50;
    mockState.manifestRequests = [];
    mockState.bundleRequests = [];

    await page.goto(`${baseUrl}/#/`, { waitUntil: 'domcontentloaded' });
    await page.locator('#splash').waitFor({ state: 'detached', timeout: 5000 }).catch(() => {});

    await page.locator('button[aria-label="Toggle Navigation"]').click();
    await page.waitForTimeout(200);

    await page.locator('button:has-text("Check for updates")').click();
    await page.waitForFunction(
      () => (document.querySelector('[data-testid="drawer-updater-status"]')?.textContent || '').includes('Restart to apply'),
      null,
      { timeout: 5000 }
    );

    const readyText = await page.locator('[data-testid="drawer-updater-status"]').innerText();
    const hasRestartBtn = await page.locator('[data-testid="drawer-updater-status"] button:has-text("Restart")').isVisible();
    const nextCalled = await page.evaluate(() => window.__CAPGO_NEXT_CALLED__);
    const setCalledBeforeRestart = await page.evaluate(() => window.__CAPGO_SET_CALLED__ || false);

    report(
      readyText.includes('Update downloaded. Restart to apply.') && hasRestartBtn,
      'Newer signed manifest downloads, verifies, and shows Restart button'
    );
    report(
      nextCalled === `bundle-${NEXT_WEB_VER}` && !setCalledBeforeRestart,
      'Downloader stages bundle with CapacitorUpdater.next() and waits for Restart before calling set()'
    );
    await page.screenshot({ path: path.join(screenshotsDir, 'updater_ready_restart_390.png') });

    // Click Restart button -> triggers reload -> displays Updated to version toast & new menu label
    await Promise.all([
      page.waitForNavigation({ waitUntil: 'domcontentloaded' }),
      page.locator('[data-testid="drawer-updater-status"] button:has-text("Restart")').click()
    ]);
    await page.locator('#splash').waitFor({ state: 'detached', timeout: 5000 }).catch(() => {});

    const postToastVisible = await page.locator('[data-testid="post-update-toast"]').isVisible();
    const postToastText = await page.locator('[data-testid="post-update-toast"]').innerText();
    report(
      postToastVisible && postToastText.includes(`Updated to version ${NEXT_WEB_VER}`),
      `After Restart, one-time "Updated to version ${NEXT_WEB_VER}" toast appears`
    );
    await page.screenshot({ path: path.join(screenshotsDir, 'updater_post_restart_toast_390.png') });

    await page.locator('button[aria-label="Toggle Navigation"]').click();
    await page.waitForTimeout(200);
    const updatedLabel = await page.locator('span[title="Tap 5 times for diagnostics"]').innerText();
    report(
      updatedLabel.trim() === `Version ${NEXT_WEB_VER}`,
      `Menu label updates to "Version ${NEXT_WEB_VER}" after restart`
    );

    // Reload again -> one-time toast must NOT repeat
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.locator('#splash').waitFor({ state: 'detached', timeout: 5000 }).catch(() => {});
    report(
      (await page.locator('[data-testid="post-update-toast"]').count()) === 0,
      'Post-update toast appears once only and does not repeat on next launch'
    );

    await ctx.close();
  }

  // -------------------------------------------------------------------------
  // 3. Spam Taps Deduplication + Numeric Version Comparison (2.1.9 -> 2.1.10, 2.9.0 -> 2.10.0)
  // -------------------------------------------------------------------------
  {
    const ctx = await setupCapacitorContext(browser);
    const page = await ctx.newPage();

    mockState.mode = 'upgrade';
    mockState.targetVersion = '2.1.10';
    mockState.delayMs = 250;
    mockState.manifestRequests = [];
    mockState.bundleRequests = [];

    await page.addInitScript(() => {
      localStorage.setItem('aqualicious_active_bundle', '2.1.9');
    });

    await page.goto(`${baseUrl}/#/`, { waitUntil: 'domcontentloaded' });
    await page.locator('#splash').waitFor({ state: 'detached', timeout: 5000 }).catch(() => {});
    await page.locator('button[aria-label="Toggle Navigation"]').click();
    await page.waitForTimeout(150);

    // Spam 5 rapid clicks (only first executes while button disables / inFlight promise deduplicates)
    await page.evaluate(() => {
      const btn = Array.from(document.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('Check for updates')
      );
      for (let i = 0; i < 5; i++) btn?.click();
    });

    await page.waitForFunction(
      () => (document.querySelector('[data-testid="drawer-updater-status"]')?.textContent || '').includes('Restart to apply'),
      null,
      { timeout: 5000 }
    );

    report(
      mockState.manifestRequests.length === 1 && mockState.bundleRequests.length === 1,
      'Spam taps deduplicated: 1 manifest request and 1 bundle download (2.1.10 > 2.1.9)'
    );

    await ctx.close();
  }

  {
    // Verify 2.9.0 -> 2.10.0 numeric minor comparison
    const ctx = await setupCapacitorContext(browser);
    const page = await ctx.newPage();
    mockState.mode = 'upgrade';
    mockState.targetVersion = '2.10.0';
    mockState.delayMs = 20;
    await page.addInitScript(() => {
      localStorage.setItem('aqualicious_active_bundle', '2.9.0');
    });
    await page.goto(`${baseUrl}/#/`, { waitUntil: 'domcontentloaded' });
    await page.locator('#splash').waitFor({ state: 'detached', timeout: 5000 }).catch(() => {});
    await page.locator('button[aria-label="Toggle Navigation"]').click();
    await page.locator('button:has-text("Check for updates")').click();
    await page.waitForFunction(
      () => (document.querySelector('[data-testid="drawer-updater-status"]')?.textContent || '').includes('Restart to apply'),
      null,
      { timeout: 5000 }
    );
    report(true, 'Numeric minor comparison recognizes 2.10.0 > 2.9.0');
    await ctx.close();
  }

  // -------------------------------------------------------------------------
  // 4. All Failure Modes: Bad Sig, Wrong Checksum, HTML, 500, Timeout, Offline, Downgrade
  // -------------------------------------------------------------------------
  const errorCases = [
    {
      name: 'Bad signature',
      mode: 'bad_sig',
      targetVersion: NEXT_WEB_VER,
      expectedText: "couldn't be verified and was not installed. Your app is unchanged.",
      expectedCode: 'UPD-SIG-01',
      screenshot: 'updater_error_sig_390.png'
    },
    {
      name: 'Wrong checksum',
      mode: 'wrong_checksum',
      targetVersion: NEXT_WEB_VER,
      expectedText: "couldn't be verified and was not installed. Your app is unchanged.",
      expectedCode: 'UPD-CHK-01'
    },
    {
      name: 'HTML response',
      mode: 'html',
      targetVersion: NEXT_WEB_VER,
      expectedText: "The update server isn't available right now.",
      expectedCode: 'UPD-SRV-02'
    },
    {
      name: 'HTTP 500 response',
      mode: '500',
      targetVersion: NEXT_WEB_VER,
      expectedText: "The update server isn't available right now.",
      expectedCode: 'UPD-SRV-01'
    },
    {
      name: 'Request timeout',
      mode: 'timeout',
      targetVersion: NEXT_WEB_VER,
      expectedText: 'timed out',
      expectedCode: 'UPD-TMO-01'
    },
    {
      name: 'Offline connection',
      mode: 'offline',
      targetVersion: NEXT_WEB_VER,
      expectedText: 'No connection. Try again later.',
      expectedCode: 'UPD-NET-01'
    },
    {
      name: 'Downgrade attempt (2.0.7 vs current)',
      mode: 'downgrade',
      targetVersion: '2.0.7',
      expectedText: 'older than your current version',
      expectedCode: 'UPD-DWG-01'
    }
  ];

  for (const ec of errorCases) {
    const ctx = await setupCapacitorContext(browser);
    const page = await ctx.newPage();

    mockState.mode = ec.mode;
    mockState.targetVersion = ec.targetVersion;
    mockState.delayMs = 10;

    await page.goto(`${baseUrl}/#/`, { waitUntil: 'domcontentloaded' });
    await page.locator('#splash').waitFor({ state: 'detached', timeout: 5000 }).catch(() => {});

    if (ec.mode === 'offline') {
      await ctx.setOffline(true);
    }

    await page.locator('button[aria-label="Toggle Navigation"]').click();
    await page.waitForTimeout(150);
    await page.locator('button:has-text("Check for updates")').click();

    await page.waitForFunction(
      (code) => (document.querySelector('[data-testid="drawer-updater-status"]')?.textContent || '').includes(code),
      ec.expectedCode,
      { timeout: 6000 }
    );

    const statusBoxText = await page.locator('[data-testid="drawer-updater-status"]').innerText();
    const reEnabled = await page.locator('button:has-text("Check for updates")').isEnabled();

    if (ec.mode === 'wrong_checksum') {
      const resetCalled = await page.evaluate(() => window.__CAPGO_RESET_CALLED__ || 0);
      report(resetCalled === 0, 'Wrong checksum does NOT call CapacitorUpdater.reset(), leaving active bundle and error UI intact');
    }

    report(
      statusBoxText.includes(ec.expectedText) && statusBoxText.includes(ec.expectedCode) && reEnabled,
      `${ec.name} shows friendly error "${ec.expectedCode}" and re-enables button`
    );

    if (ec.screenshot) {
      await page.screenshot({ path: path.join(screenshotsDir, ec.screenshot) });
    }

    if (ec.mode === 'offline') {
      await ctx.setOffline(false);
    }
    await ctx.close();
  }

  console.log('======================================================================');
  console.log(`UPDATER E2E SPEC: ${passed} PASSED, ${failed} FAILED`);
  console.log('======================================================================');
  if (failed > 0) process.exit(1);
} finally {
  await browser.close();
  server.close();
}
