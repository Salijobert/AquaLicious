#!/usr/bin/env node
/**
 * Release OTA Web Bundle Tool
 *
 * Reads single source of truth frontend/version.json, enforces strict monotonic semver,
 * dist-hash guard, and duplicate-version protection, builds frontend (unless --skip-build),
 * packages assets into a zip archive, computes SHA-256, signs with ECDSA P-256 IEEE P1363,
 * self-verifies with the production public key, emits update-manifest.json, and stops before publishing.
 *
 * Usage:
 *   node tools/release-ota-bundle.mjs [--bump=small|big|patch|minor] [--skip-build] [--verify-only]
 *   node tools/release-ota-bundle.mjs [--bundleVersion=X.Y.Z] [--minNativeVersion=N] [--mandatory] [--notes="..."] [--re-sign-only]
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  verifyManifestSignatureWithKey,
  validateProductionPublicKey
} from '../frontend/src/utils/cryptoVerification.ts';
import {
  parseSemverStrict,
  compareSemver,
  computeDistHash,
  computeFrontendSourceHash,
  findRollbackVersions,
  findExistingBundleVersions,
  evaluateDistHashGuard,
  createPosixZipFromDirectory,
  validatePosixZipArchive
} from './version-utils.mjs';
import { bumpVersion } from './bump-version.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const defaultRootDir = path.resolve(__dirname, '..');

const args = process.argv.slice(2);
const rootArg = args.find((a) => a.startsWith('--root='));
const rootDir = rootArg ? path.resolve(rootArg.slice('--root='.length)) : defaultRootDir;

const isVerifyOnly = args.includes('--verify-only') || args.includes('--check');
const manifestArg = args.find((a) => a.startsWith('--manifest='));
const customManifestPath = manifestArg ? manifestArg.slice('--manifest='.length) : null;

const bumpArg = args.find((a) => a.startsWith('--bump='));
const bumpKind = bumpArg ? bumpArg.slice('--bump='.length) : null;

const versionArg = args.find((a) => a.startsWith('--bundleVersion='));
const minNativeArg = args.find((a) => a.startsWith('--minNativeVersion='));
const notesArg = args.find((a) => a.startsWith('--notes='));
const isMandatory = args.includes('--mandatory');
const isReSignOnly = args.includes('--re-sign-only');
const isSkipBuild = args.includes('--skip-build');
const shouldTag = args.includes('--tag');

const publicKeyPath = path.join(__dirname, 'keys', 'ota_public_key.pem');
if (!fs.existsSync(publicKeyPath)) {
  console.error('ERROR: OTA public key not found at', publicKeyPath);
  process.exit(1);
}
const publicKeyPem = fs.readFileSync(publicKeyPath, 'utf8');
validateProductionPublicKey(publicKeyPem, true);

const cleanPubB64 = publicKeyPem.replace(/-----BEGIN PUBLIC KEY-----|-----END PUBLIC KEY-----|\s+/g, '');
const pubKeyDer = Buffer.from(cleanPubB64, 'base64');
const pubKeyFingerprint = crypto.createHash('sha256').update(pubKeyDer).digest('hex');

async function verifyManifestAndBundle(manifestPath) {
  console.log('='.repeat(70));
  console.log('AquaLicious OTA Manifest & Bundle Self-Verification');
  console.log('='.repeat(70));

  if (!fs.existsSync(manifestPath)) {
    console.error(`ERROR: Manifest file not found at: ${manifestPath}`);
    return false;
  }

  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  console.log(`Manifest File:     ${manifestPath}`);
  console.log(`Bundle Version:    ${manifest.version}`);
  console.log(`Bundle URL:        ${manifest.bundleUrl}`);
  console.log(`Reported Checksum: ${manifest.checksum}`);
  console.log(`Public Key FP:     ${pubKeyFingerprint.slice(0, 16)}...`);
  console.log(`Signature (b64):   ${manifest.signature ? manifest.signature.slice(0, 32) + '...' : '(none)'}`);

  if (!manifest.version || !manifest.checksum || !manifest.signature || !manifest.bundleUrl) {
    console.error('ERROR: Manifest is missing required fields (version, checksum, signature, bundleUrl)');
    return false;
  }

  let bundleFileName;
  try {
    const urlObj = new URL(manifest.bundleUrl);
    bundleFileName = path.basename(urlObj.pathname);
  } catch {
    bundleFileName = path.basename(manifest.bundleUrl);
  }

  const candidatePaths = [
    path.join(rootDir, 'frontend', 'public', 'updates', bundleFileName),
    path.join(rootDir, 'frontend', 'dist', 'updates', bundleFileName),
    path.join(rootDir, '.temp_ota', bundleFileName)
  ];

  const resolvedBundlePath = candidatePaths.find((p) => fs.existsSync(p));
  if (!resolvedBundlePath) {
    console.error(`ERROR: Bundle archive "${bundleFileName}" not found in candidate locations:`);
    candidatePaths.forEach((p) => console.error(`  - ${p}`));
    return false;
  }

  console.log(`Resolved Bundle:   ${resolvedBundlePath}`);
  const bundleBuffer = fs.readFileSync(resolvedBundlePath);
  const computedHash = crypto.createHash('sha256').update(bundleBuffer).digest('hex');
  console.log(`Computed SHA-256:  ${computedHash}`);

  if (computedHash.toLowerCase() !== manifest.checksum.toLowerCase()) {
    console.error('FAIL: SHA-256 hash mismatch!');
    console.error(`  Manifest: ${manifest.checksum}`);
    console.error(`  Computed: ${computedHash}`);
    return false;
  }
  console.log('PASS [Checksum]: Bundle SHA-256 matches manifest checksum exactly.');

  try {
    const zipCheck = validatePosixZipArchive(resolvedBundlePath, { requireIndexHtml: true, requireAssets: true });
    console.log(`PASS [ZIP POSIX]: Verified ${zipCheck.entryCount} entries use POSIX forward slashes only (Android-safe) with root index.html.`);
  } catch (zipErr) {
    console.error(`FAIL [ZIP POSIX]: ${zipErr.message}`);
    return false;
  }

  const cryptoKey = await crypto.webcrypto.subtle.importKey(
    'spki',
    pubKeyDer,
    { name: 'ECDSA', namedCurve: 'P-256' },
    false,
    ['verify']
  );

  const isValidSig = await verifyManifestSignatureWithKey(
    { version: manifest.version, checksum: manifest.checksum, signature: manifest.signature },
    cryptoKey,
    crypto.webcrypto.subtle
  );

  if (!isValidSig) {
    console.error('FAIL [Signature]: Cryptographic signature verification failed with production public key!');
    return false;
  }
  console.log('PASS [Signature]: Cryptographic ECDSA P-256 signature mathematically verified with production public key.');
  console.log('\n======================================================================');
  console.log('ALL INTEGRITY & SIGNATURE CHECKS PASSED: Bundle is ready for distribution.');
  console.log('======================================================================\n');
  return true;
}

if (isVerifyOnly) {
  const manifestPath = customManifestPath || path.join(rootDir, 'frontend', 'public', 'update-manifest.json');
  const ok = await verifyManifestAndBundle(manifestPath);
  process.exit(ok ? 0 : 1);
}

const releaseNotesRaw = notesArg ? notesArg.slice('--notes='.length) : '';
const releaseNotes = releaseNotesRaw || 'Performance enhancements and bug fixes.';

// Optional pre-release bump
if (bumpKind) {
  if (!['patch', 'small', 'minor', 'big'].includes(bumpKind.toLowerCase())) {
    console.error(`ERROR: --bump only supports patch, small, minor, or big (got "${bumpKind}").`);
    process.exit(1);
  }
  const bumpResult = bumpVersion({
    kind: bumpKind,
    notes: releaseNotesRaw,
    tag: shouldTag,
    rootDir
  });
  console.log(`[0/5] Version bumped: ${bumpResult.previousVersion} -> ${bumpResult.nextVersion}`);
}

const versionJsonPath = path.join(rootDir, 'frontend', 'version.json');
if (!fs.existsSync(versionJsonPath)) {
  console.error(`ERROR: Single source of truth not found at ${versionJsonPath}`);
  process.exit(1);
}
const versionMeta = JSON.parse(fs.readFileSync(versionJsonPath, 'utf8'));

const bundleVersion = versionArg ? versionArg.slice('--bundleVersion='.length) : versionMeta.webVersion;
const minNativeVersion = minNativeArg
  ? parseInt(minNativeArg.slice('--minNativeVersion='.length), 10)
  : Number(versionMeta.minNativeVersion || 1);

try {
  parseSemverStrict(bundleVersion);
} catch (err) {
  console.error('ERROR:', err.message);
  process.exit(1);
}

if (bundleVersion !== versionMeta.webVersion) {
  console.error(
    `ERROR: Requested bundleVersion (${bundleVersion}) does not match frontend/version.json (${versionMeta.webVersion}). Run "npm run release:small" or "npm run release:big" first so the built app and manifest cannot disagree.`
  );
  process.exit(1);
}

const publicManifestPath = path.join(rootDir, 'frontend', 'public', 'update-manifest.json');
const existingManifest = fs.existsSync(publicManifestPath)
  ? JSON.parse(fs.readFileSync(publicManifestPath, 'utf8'))
  : null;

// Enforce rollback manifest monotonicity
const { highestVersion: rollbackHighest } = findRollbackVersions(rootDir);
if (compareSemver(bundleVersion, rollbackHighest) <= 0) {
  console.error(
    `ERROR: Version ${bundleVersion} is not strictly greater than rollback manifest version ${rollbackHighest}.`
  );
  process.exit(1);
}

const tempUpdatesDir = path.join(rootDir, '.temp_ota');
const publicUpdatesDir = path.join(rootDir, 'frontend', 'public', 'updates');
const distUpdatesDir = path.join(rootDir, 'frontend', 'dist', 'updates');

// Refuse overwriting an existing version archive in updates/ unless --re-sign-only
const existingBundleVersions = findExistingBundleVersions(publicUpdatesDir);
if (!isReSignOnly && existingBundleVersions.includes(bundleVersion)) {
  console.error(
    `ERROR: bundle-${bundleVersion}.zip already exists in ${publicUpdatesDir}. Bump the version before signing a new release.`
  );
  process.exit(1);
}

const privateKeyPath = path.join(__dirname, 'keys', 'ota_private_key.pem');
if (!fs.existsSync(privateKeyPath)) {
  console.error('ERROR: OTA private key not found at', privateKeyPath);
  process.exit(1);
}
const privateKeyPem = fs.readFileSync(privateKeyPath, 'utf8');

console.log('='.repeat(70));
console.log('AquaLicious In-App OTA Web Bundle Release');
console.log(`Bundle Version:     ${bundleVersion}`);
console.log(`Min Native Code:    ${minNativeVersion}`);
console.log(`Mandatory:          ${isMandatory}`);
console.log(`Release Notes:      ${releaseNotes}`);
console.log(`Mode:               ${isReSignOnly ? 'Re-sign existing bundle' : isSkipBuild ? 'Package existing dist (--skip-build)' : 'Full build & package'}`);
console.log('='.repeat(70));

fs.mkdirSync(tempUpdatesDir, { recursive: true });
fs.mkdirSync(publicUpdatesDir, { recursive: true });
fs.mkdirSync(distUpdatesDir, { recursive: true });

const zipFileName = `bundle-${bundleVersion}.zip`;
const tempZipPath = path.join(tempUpdatesDir, zipFileName);
const publicZipPath = path.join(publicUpdatesDir, zipFileName);
const distZipPath = path.join(distUpdatesDir, zipFileName);
const frontendDistDir = path.join(rootDir, 'frontend', 'dist');

let currentDistHash = versionMeta.lastReleaseDistHash || '';

if (!isReSignOnly) {
  if (!isSkipBuild) {
    console.log('\n[1/5] Building frontend assets (tsc && vite build)...');
    execSync('npm run build', { cwd: path.join(rootDir, 'frontend'), stdio: 'inherit' });
  } else {
    console.log('\n[1/5] Packaging existing frontend/dist assets directly (--skip-build)...');
    const distIndexPath = path.join(frontendDistDir, 'index.html');
    if (!fs.existsSync(distIndexPath)) {
      console.error('ERROR: frontend/dist/index.html not found. Run npm run build in frontend first.');
      process.exit(1);
    }
  }

  currentDistHash = computeDistHash(frontendDistDir);
  const guard = evaluateDistHashGuard({
    distHash: currentDistHash,
    lastReleaseDistHash: versionMeta.lastReleaseDistHash || '',
    targetVersion: bundleVersion,
    previousManifestVersion: existingManifest?.version || '0.0.0'
  });

  if (!guard.allowed) {
    console.error(`\nERROR [Dist Hash Guard]: ${guard.message}`);
    process.exit(1);
  }
  console.log(`  Dist Guard PASS: ${guard.message}`);

  console.log('\n[2/5] Compressing web bundle into zip archive...');
  if (fs.existsSync(tempZipPath)) fs.unlinkSync(tempZipPath);

  createPosixZipFromDirectory(frontendDistDir, tempZipPath, {
    excludeNames: ['updates', 'deliverables', 'update-manifest.json']
  });

  fs.copyFileSync(tempZipPath, distZipPath);
  fs.copyFileSync(tempZipPath, publicZipPath);
} else {
  console.log('\n[1-2/5] Re-sign only: Using existing archive', zipFileName);
  if (!fs.existsSync(tempZipPath)) {
    if (fs.existsSync(publicZipPath)) {
      fs.copyFileSync(publicZipPath, tempZipPath);
    } else {
      console.error('ERROR: Archive not found at', tempZipPath);
      process.exit(1);
    }
  }
  fs.copyFileSync(tempZipPath, distZipPath);
  fs.copyFileSync(tempZipPath, publicZipPath);
}

const zipStats = fs.statSync(tempZipPath);
console.log(`  Archive ready: ${zipFileName} (${(zipStats.size / 1024).toFixed(1)} KB)`);

console.log('\n[3/5] Calculating SHA-256 checksum...');
const fileBuffer = fs.readFileSync(tempZipPath);
const checksum = crypto.createHash('sha256').update(fileBuffer).digest('hex');
console.log(`  Checksum (SHA-256): ${checksum}`);

console.log('\n[4/5] Generating cryptographic digital signature (ECDSA P-256 IEEE P1363)...');
const payload = `${bundleVersion}:${checksum}`;
const signatureBuffer = crypto.sign('SHA256', Buffer.from(payload, 'utf8'), {
  key: privateKeyPem,
  dsaEncoding: 'ieee-p1363'
});

if (signatureBuffer.length !== 64) {
  console.error(`ERROR: Generated signature is ${signatureBuffer.length} bytes (expected 64 bytes IEEE P1363)`);
  process.exit(1);
}

const signature = signatureBuffer.toString('base64');
console.log(`  Signature generated: ${signature.slice(0, 32)}... (${signatureBuffer.length} bytes IEEE P1363, ${signature.length} b64 chars)`);

console.log('\n[5/5] Writing manifest, updating release hashes, and running --verify-only...');
const manifest = {
  version: bundleVersion,
  bundleUrl: `https://aqualicious.vercel.app/updates/${zipFileName}`,
  checksum,
  minNativeVersion,
  mandatory: isMandatory,
  releaseNotes,
  signature,
  builtAt: new Date().toISOString()
};

const manifestJson = JSON.stringify(manifest, null, 2).replace(/\r\n/g, '\n') + '\n';
const distManifestPath = path.join(frontendDistDir, 'update-manifest.json');

fs.writeFileSync(publicManifestPath, manifestJson, { encoding: 'utf8' });
fs.writeFileSync(distManifestPath, manifestJson, { encoding: 'utf8' });

// Verify manifest & zip before updating version.json release baseline
const verified = await verifyManifestAndBundle(publicManifestPath);
if (!verified) {
  console.error('FATAL: Post-sign verification failed!');
  process.exit(1);
}

// Record verified baseline dist & source hashes into single source of truth
const updatedMeta = {
  ...versionMeta,
  lastReleaseDistHash: currentDistHash || versionMeta.lastReleaseDistHash,
  lastReleaseSourceHash: computeFrontendSourceHash(rootDir),
  updatedAt: new Date().toISOString()
};
fs.writeFileSync(versionJsonPath, JSON.stringify(updatedMeta, null, 2) + '\n', 'utf8');

console.log('SUCCESS: OTA Release Bundle Packaged, Verified, and Signed!');
console.log(`  Manifest: /update-manifest.json (${bundleVersion})`);
console.log(`  Bundle:   /updates/${zipFileName}`);
console.log('  Previous bundles preserved in frontend/public/updates/ for rollback.');
console.log('  Stopped before publishing. Review changes and publish via Vercel when ready.\n');
