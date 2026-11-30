#!/usr/bin/env node
/**
 * AquaLicious Version Consistency Checker
 *
 * Ensures single source of truth (frontend/version.json) agrees across:
 *   - frontend/package.json
 *   - backend/package.json
 *   - backend/src/routes/configRoutes.ts (no hardcoded version literals)
 *   - frontend/src/config/appVersion.ts & frontend/src/services/updater.ts
 *   - mobile/package.json & mobile/android/app/build.gradle
 *   - frontend/public/update-manifest.json & rollback_bundle_* manifests
 *   - tools/release-ota-bundle.mjs (no hardcoded '2.0.1' default)
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseSemverStrict, compareSemver, findRollbackVersions } from './version-utils.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const defaultRootDir = path.resolve(__dirname, '..');

export function runConsistencyChecks({ rootDir = defaultRootDir, strictManifest = false } = {}) {
  const results = [];
  const check = (cond, name, detail = '') => {
    results.push({ ok: Boolean(cond), name, detail });
  };

  const versionJsonPath = path.join(rootDir, 'frontend', 'version.json');
  if (!fs.existsSync(versionJsonPath)) {
    check(false, 'frontend/version.json exists', `Missing at ${versionJsonPath}`);
    return results;
  }

  const meta = JSON.parse(fs.readFileSync(versionJsonPath, 'utf8'));
  let validWeb = false;
  let validNative = false;
  try {
    parseSemverStrict(meta.webVersion);
    validWeb = true;
  } catch (e) {
    check(false, 'frontend/version.json webVersion is valid semver', e.message);
  }
  try {
    parseSemverStrict(meta.nativeVersionName);
    validNative = true;
  } catch (e) {
    check(false, 'frontend/version.json nativeVersionName is valid semver', e.message);
  }
  if (validWeb) check(true, `frontend/version.json webVersion (${meta.webVersion}) is valid semver`);
  if (validNative) check(true, `frontend/version.json nativeVersionName (${meta.nativeVersionName}) is valid semver`);
  check(
    Number.isInteger(meta.nativeVersionCode) && meta.nativeVersionCode >= 1,
    `frontend/version.json nativeVersionCode (${meta.nativeVersionCode}) is positive integer`
  );

  // 1. Package versions match version.json
  const fePkgPath = path.join(rootDir, 'frontend', 'package.json');
  const bePkgPath = path.join(rootDir, 'backend', 'package.json');
  const mobPkgPath = path.join(rootDir, 'mobile', 'package.json');

  const fePkg = JSON.parse(fs.readFileSync(fePkgPath, 'utf8'));
  const bePkg = JSON.parse(fs.readFileSync(bePkgPath, 'utf8'));
  const mobPkg = JSON.parse(fs.readFileSync(mobPkgPath, 'utf8'));

  check(
    fePkg.version === meta.webVersion,
    `frontend/package.json (${fePkg.version}) === version.json.webVersion (${meta.webVersion})`
  );
  check(
    bePkg.version === meta.webVersion,
    `backend/package.json (${bePkg.version}) === version.json.webVersion (${meta.webVersion})`
  );
  check(
    mobPkg.version === meta.nativeVersionName,
    `mobile/package.json (${mobPkg.version}) === version.json.nativeVersionName (${meta.nativeVersionName})`
  );

  // 2. Android build.gradle matches nativeVersionCode & nativeVersionName
  const gradlePath = path.join(rootDir, 'mobile', 'android', 'app', 'build.gradle');
  const gradleTxt = fs.readFileSync(gradlePath, 'utf8');
  const codeMatch = gradleTxt.match(/\bversionCode\s+(\d+)/);
  const nameMatch = gradleTxt.match(/\bversionName\s+["']([^"']+)["']/);
  const gradleCode = codeMatch ? parseInt(codeMatch[1], 10) : -1;
  const gradleName = nameMatch ? nameMatch[1] : '';

  check(
    gradleCode === meta.nativeVersionCode,
    `build.gradle versionCode (${gradleCode}) === version.json.nativeVersionCode (${meta.nativeVersionCode})`
  );
  check(
    Boolean(gradleName) && compareSemver(gradleName, meta.nativeVersionName) === 0,
    `build.gradle versionName ("${gradleName}") matches nativeVersionName ("${meta.nativeVersionName}")`
  );

  // 3. No hardcoded literal version constants in updater/configRoutes/release script
  const appVerPath = path.join(rootDir, 'frontend', 'src', 'config', 'appVersion.ts');
  const appVerExists = fs.existsSync(appVerPath);
  check(appVerExists, 'frontend/src/config/appVersion.ts exists');
  if (appVerExists) {
    const appVerTxt = fs.readFileSync(appVerPath, 'utf8');
    check(appVerTxt.includes('version.json'), 'appVersion.ts imports single source of truth version.json');
  }

  const updaterPath = path.join(rootDir, 'frontend', 'src', 'services', 'updater.ts');
  if (fs.existsSync(updaterPath)) {
    const updTxt = fs.readFileSync(updaterPath, 'utf8');
    check(
      !/export const DEFAULT_BUNDLE_VERSION\s*=\s*['"]2\./.test(updTxt) &&
        !/export const BASE_APP_VERSION\s*=\s*['"]1\./.test(updTxt) &&
        !/export const CURRENT_NATIVE_VERSION_CODE\s*=\s*\d+/.test(updTxt),
      'updater.ts derives bundle and native versions from appVersion (no hardcoded literals)'
    );
  }

  const cfgRoutesPath = path.join(rootDir, 'backend', 'src', 'routes', 'configRoutes.ts');
  if (fs.existsSync(cfgRoutesPath)) {
    const cfgTxt = fs.readFileSync(cfgRoutesPath, 'utf8');
    check(
      !/version:\s*['"]2\./.test(cfgTxt) && cfgTxt.includes('config.appVersion'),
      'backend/src/routes/configRoutes.ts reads config.appVersion dynamically'
    );
  }

  const relScriptPath = path.join(rootDir, 'tools', 'release-ota-bundle.mjs');
  if (fs.existsSync(relScriptPath)) {
    const relTxt = fs.readFileSync(relScriptPath, 'utf8');
    check(
      !/versionArg\s*\?\s*versionArg\.split\(['"]=['"]\)\[1\]\s*:\s*['"]2\.0\.1['"]/.test(relTxt),
      'tools/release-ota-bundle.mjs has no hardcoded 2.0.1 fallback'
    );
  }

  // 4. Committed manifest & rollback manifests check
  const manifestPath = path.join(rootDir, 'frontend', 'public', 'update-manifest.json');
  if (fs.existsSync(manifestPath)) {
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    const cmp = compareSemver(meta.webVersion, manifest.version);
    check(
      strictManifest ? cmp === 0 : cmp >= 0,
      strictManifest
        ? `update-manifest.json (${manifest.version}) === version.json.webVersion (${meta.webVersion})`
        : `version.json.webVersion (${meta.webVersion}) >= committed update-manifest.json (${manifest.version})`
    );
    check(
      Number(manifest.minNativeVersion || 1) === Number(meta.minNativeVersion),
      `update-manifest.json minNativeVersion (${manifest.minNativeVersion}) === version.json.minNativeVersion (${meta.minNativeVersion})`
    );
  }

  const { highestVersion: rollbackHighest } = findRollbackVersions(rootDir);
  check(
    compareSemver(meta.webVersion, rollbackHighest) >= 0,
    `version.json.webVersion (${meta.webVersion}) >= highest rollback manifest (${rollbackHighest})`
  );

  return results;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === __filename;
if (isMain) {
  const args = process.argv.slice(2);
  const strictManifest = args.includes('--strict-manifest');
  const rootArg = args.find((a) => a.startsWith('--root='));
  const rootDir = rootArg ? path.resolve(rootArg.slice('--root='.length)) : defaultRootDir;

  const results = runConsistencyChecks({ rootDir, strictManifest });
  let passed = 0;
  let failed = 0;
  for (const r of results) {
    if (r.ok) {
      console.log(`PASS [Consistency] ${r.name}`);
      passed++;
    } else {
      console.error(`FAIL [Consistency] ${r.name}${r.detail ? ': ' + r.detail : ''}`);
      failed++;
    }
  }
  console.log(`\nConsistency Check: ${passed} PASSED, ${failed} FAILED`);
  if (failed > 0) process.exit(1);
}
