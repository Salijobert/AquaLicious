#!/usr/bin/env node
/**
 * AquaLicious Automatic Version Tooling & Guards Unit/Integration Tests
 *
 * Runs isolated in os.tmpdir() (never modifies real repo versions or git state),
 * plus runs read-only checks on real workspace consistency & guard tools.
 * Prints one PASS/FAIL/BLOCKED line per check.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  parseSemverStrict,
  compareSemver,
  computeNextVersion,
  computeDistHash,
  computeFrontendSourceHash,
  computeZipBundleHash,
  evaluateDistHashGuard,
  validatePosixZipArchive,
  crc32Buffer
} from '../tools/version-utils.mjs';
import { bumpVersion } from '../tools/bump-version.mjs';
import { runConsistencyChecks } from '../tools/check-version-consistency.mjs';
import { checkVersionGuard } from '../tools/check-version-guard.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const realRoot = path.resolve(__dirname, '..');

let passed = 0;
let failed = 0;

function check(cond, name, detail = '') {
  if (cond) {
    console.log(`PASS ${name}${detail ? ' (' + detail + ')' : ''}`);
    passed++;
  } else {
    console.error(`FAIL ${name}${detail ? ': ' + detail : ''}`);
    failed++;
  }
}

function createFixtureWorkspace(tmpRoot, overrides = {}) {
  const webVersion = overrides.webVersion || '2.0.8';
  const manifestVersion = overrides.manifestVersion || webVersion;
  const nativeVersionName = overrides.nativeVersionName || '1.0.0';
  const nativeVersionCode = overrides.nativeVersionCode || 1;

  fs.mkdirSync(path.join(tmpRoot, 'frontend', 'src', 'config'), { recursive: true });
  fs.mkdirSync(path.join(tmpRoot, 'frontend', 'src', 'services'), { recursive: true });
  fs.mkdirSync(path.join(tmpRoot, 'frontend', 'public', 'updates'), { recursive: true });
  fs.mkdirSync(path.join(tmpRoot, 'frontend', 'dist', 'assets'), { recursive: true });
  fs.mkdirSync(path.join(tmpRoot, 'backend', 'src', 'routes'), { recursive: true });
  fs.mkdirSync(path.join(tmpRoot, 'mobile', 'android', 'app'), { recursive: true });
  fs.mkdirSync(path.join(tmpRoot, 'tools'), { recursive: true });

  fs.writeFileSync(path.join(tmpRoot, 'frontend', 'dist', 'index.html'), '<html><body>app v1</body></html>');
  fs.writeFileSync(path.join(tmpRoot, 'frontend', 'dist', 'assets', 'app.js'), 'console.log("bundle");');
  const distHash = overrides.lastReleaseDistHash ?? computeDistHash(path.join(tmpRoot, 'frontend', 'dist'));

  fs.writeFileSync(path.join(tmpRoot, 'frontend', 'src', 'config', 'appVersion.ts'), "import versionMeta from '../../version.json';\nexport const APP_WEB_VERSION = versionMeta.webVersion;\n");
  fs.writeFileSync(path.join(tmpRoot, 'frontend', 'src', 'services', 'updater.ts'), "import { APP_WEB_VERSION } from '../config/appVersion.js';\nexport const BUNDLED_APP_VERSION = APP_WEB_VERSION;\n");
  fs.writeFileSync(path.join(tmpRoot, 'frontend', 'index.html'), '<html></html>');
  fs.writeFileSync(path.join(tmpRoot, 'frontend', 'vite.config.ts'), 'export default {};');

  fs.writeFileSync(path.join(tmpRoot, 'backend', 'src', 'routes', 'configRoutes.ts'), 'export const v = config.appVersion;\n');
  fs.writeFileSync(path.join(tmpRoot, 'tools', 'release-ota-bundle.mjs'), '// reads version.json\n');

  fs.writeFileSync(
    path.join(tmpRoot, 'frontend', 'package.json'),
    JSON.stringify({ name: 'fe', version: webVersion }, null, 2) + '\n'
  );
  fs.writeFileSync(
    path.join(tmpRoot, 'backend', 'package.json'),
    JSON.stringify({ name: 'be', version: webVersion }, null, 2) + '\n'
  );
  fs.writeFileSync(
    path.join(tmpRoot, 'mobile', 'package.json'),
    JSON.stringify({ name: 'mob', version: nativeVersionName }, null, 2) + '\n'
  );
  fs.writeFileSync(
    path.join(tmpRoot, 'mobile', 'android', 'app', 'build.gradle'),
    `android {\n  defaultConfig {\n    applicationId "com.aqualicious.pos"\n    versionCode ${nativeVersionCode}\n    versionName "${nativeVersionName}"\n  }\n}\n`
  );
  fs.writeFileSync(
    path.join(tmpRoot, 'frontend', 'public', 'update-manifest.json'),
    JSON.stringify({ version: manifestVersion, bundleUrl: `https://example.com/bundle-${manifestVersion}.zip`, checksum: 'abc', minNativeVersion: 1, signature: 'sig' }, null, 2) + '\n'
  );
  fs.writeFileSync(
    path.join(tmpRoot, 'CHANGELOG.md'),
    '# Changelog\n\n## [2.0.8] - 2026-11-16 (Asia/Manila)\n- Initial\n'
  );

  const meta = {
    webVersion,
    nativeVersionName,
    nativeVersionCode,
    minNativeVersion: 1,
    lastReleaseDistHash: distHash,
    lastReleaseSourceHash: 'placeholder',
    updatedAt: '2026-11-16T00:00:00.000Z'
  };
  fs.writeFileSync(path.join(tmpRoot, 'frontend', 'version.json'), JSON.stringify(meta, null, 2) + '\n');

  // Set real source hash unless overridden
  const resGuardInit = checkVersionGuard({ rootDir: tmpRoot });
  meta.lastReleaseSourceHash = overrides.lastReleaseSourceHash ?? resGuardInit.currentSourceHash;
  fs.writeFileSync(path.join(tmpRoot, 'frontend', 'version.json'), JSON.stringify(meta, null, 2) + '\n');
}

const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'aqualicious-ver-spec-'));

try {
  console.log('======================================================================');
  console.log('RUNNING VERSION TOOLING & GUARDS TEST SUITE');
  console.log('======================================================================');

  // 1. Numeric Semver Comparison & Boundary Checks
  check(compareSemver('2.0.10', '2.0.9') > 0, 'Numeric semver: 2.0.10 > 2.0.9 (not lexicographical string compare)');
  check(compareSemver('2.10.0', '2.9.0') > 0, 'Numeric semver: 2.10.0 > 2.9.0');
  check(compareSemver('2.9.10', '2.9.9') > 0, 'Numeric semver: 2.9.10 > 2.9.9');
  check(compareSemver('2.0.9', '2.0.9') === 0, 'Numeric semver: 2.0.9 == 2.0.9');
  check(compareSemver('2.0.8', '2.0.9') < 0, 'Numeric semver: 2.0.8 < 2.0.9');

  let threwLeadingZero = false;
  try {
    parseSemverStrict('2.0.09');
  } catch {
    threwLeadingZero = true;
  }
  check(threwLeadingZero, 'parseSemverStrict rejects leading zero (2.0.09)');

  // 2. Arithmetic across digit boundaries
  check(computeNextVersion('2.0.8', 'patch') === '2.0.9', 'Small bump arithmetic: 2.0.8 -> 2.0.9');
  check(computeNextVersion('2.0.9', 'patch') === '2.0.10', 'Small bump arithmetic across digit boundary: 2.0.9 -> 2.0.10');
  check(computeNextVersion('2.9.9', 'patch') === '2.9.10', 'Small bump arithmetic across digit boundary: 2.9.9 -> 2.9.10');
  check(computeNextVersion('2.0.9', 'minor') === '2.1.0', 'Big bump arithmetic: 2.0.9 -> 2.1.0');
  check(computeNextVersion('2.9.0', 'minor') === '2.10.0', 'Big bump arithmetic across digit boundary: 2.9.0 -> 2.10.0');
  check(computeNextVersion('2.1.5', 'major') === '3.0.0', 'Major bump arithmetic: 2.1.5 -> 3.0.0');

  // 3. Real patch (small) and minor (big) bump execution + CHANGELOG + consistency
  const ws1 = path.join(tmpBase, 'ws1');
  createFixtureWorkspace(ws1, { webVersion: '2.0.8' });

  const b1 = bumpVersion({ kind: 'patch', notes: 'Fix updater status banner', rootDir: ws1 });
  check(b1.nextVersion === '2.0.9', 'bumpVersion(patch) bumps 2.0.8 -> 2.0.9');
  const meta1 = JSON.parse(fs.readFileSync(path.join(ws1, 'frontend', 'version.json'), 'utf8'));
  const fe1 = JSON.parse(fs.readFileSync(path.join(ws1, 'frontend', 'package.json'), 'utf8'));
  const be1 = JSON.parse(fs.readFileSync(path.join(ws1, 'backend', 'package.json'), 'utf8'));
  const chg1 = fs.readFileSync(path.join(ws1, 'CHANGELOG.md'), 'utf8');
  check(meta1.webVersion === '2.0.9' && fe1.version === '2.0.9' && be1.version === '2.0.9', 'Patch bump synchronizes version.json, frontend/package.json, and backend/package.json');
  check(chg1.includes('## [2.0.9]') && chg1.includes('(Asia/Manila)') && chg1.includes('Fix updater status banner'), 'CHANGELOG.md includes new version, Asia/Manila date, and CLI notes');

  const b2 = bumpVersion({ kind: 'minor', notes: 'Quarterly feature update', rootDir: ws1 });
  check(b2.nextVersion === '2.1.0', 'bumpVersion(minor) bumps 2.0.9 -> 2.1.0');

  // 4. Major bump requires --confirm-major
  let majorRejected = false;
  try {
    bumpVersion({ kind: 'major', confirmMajor: false, rootDir: ws1 });
  } catch {
    majorRejected = true;
  }
  check(majorRejected, 'Major bump refuses without confirmMajor flag');

  const b3 = bumpVersion({ kind: 'major', confirmMajor: true, notes: 'Breaking architecture v3', rootDir: ws1 });
  check(b3.nextVersion === '3.0.0', 'Major bump succeeds when confirmMajor=true (2.1.0 -> 3.0.0)');

  // 5. Refuse equal/lower than committed manifest or rollback manifest or existing zip
  const wsRefuse = path.join(tmpBase, 'wsRefuse');
  createFixtureWorkspace(wsRefuse, { webVersion: '2.0.7', manifestVersion: '2.0.8' });
  let refusedVsManifest = false;
  try {
    bumpVersion({ kind: 'patch', rootDir: wsRefuse }); // tries 2.0.8 <= manifest 2.0.8
  } catch (e) {
    refusedVsManifest = e.message.includes('not strictly greater');
  }
  check(refusedVsManifest, 'Refuses bump producing version equal to committed manifest (2.0.8 <= 2.0.8)');

  const wsRollback = path.join(tmpBase, 'wsRollback');
  createFixtureWorkspace(wsRollback, { webVersion: '2.0.7', manifestVersion: '2.0.7' });
  fs.mkdirSync(path.join(wsRollback, 'rollback_bundle_2.0.8'), { recursive: true });
  fs.writeFileSync(
    path.join(wsRollback, 'rollback_bundle_2.0.8', 'update-manifest.json'),
    JSON.stringify({ version: '2.0.8' })
  );
  let refusedVsRollback = false;
  try {
    bumpVersion({ kind: 'patch', rootDir: wsRollback }); // tries 2.0.8 <= rollback 2.0.8
  } catch (e) {
    refusedVsRollback = e.message.includes('rollback_bundle');
  }
  check(refusedVsRollback, 'Refuses bump not strictly greater than rollback manifest (2.0.8 <= rollback 2.0.8)');

  const wsExistingZip = path.join(tmpBase, 'wsExistingZip');
  createFixtureWorkspace(wsExistingZip, { webVersion: '2.0.8' });
  fs.writeFileSync(path.join(wsExistingZip, 'frontend', 'public', 'updates', 'bundle-2.0.9.zip'), 'existing');
  let refusedExistingZip = false;
  try {
    bumpVersion({ kind: 'patch', rootDir: wsExistingZip }); // 2.0.9 already in updates/
  } catch (e) {
    refusedExistingZip = e.message.includes('already exists');
  }
  check(refusedExistingZip, 'Refuses bump when target bundle-X.Y.Z.zip already exists in updates/');

  // 6. Atomic update rollback on mid-write failure
  const wsAtomic = path.join(tmpBase, 'wsAtomic');
  createFixtureWorkspace(wsAtomic, { webVersion: '2.0.8' });
  const origMetaRaw = fs.readFileSync(path.join(wsAtomic, 'frontend', 'version.json'), 'utf8');
  const origFeRaw = fs.readFileSync(path.join(wsAtomic, 'frontend', 'package.json'), 'utf8');
  const origBeRaw = fs.readFileSync(path.join(wsAtomic, 'backend', 'package.json'), 'utf8');
  const origChgRaw = fs.readFileSync(path.join(wsAtomic, 'CHANGELOG.md'), 'utf8');
  let atomicThrew = false;
  try {
    bumpVersion({
      kind: 'patch',
      rootDir: wsAtomic,
      onBeforeWrite: (idx) => {
        if (idx === 2) throw new Error('Simulated I/O disk failure on 3rd file');
      }
    });
  } catch {
    atomicThrew = true;
  }
  check(atomicThrew, 'Atomic write failure throws cleanly');
  check(
    fs.readFileSync(path.join(wsAtomic, 'frontend', 'version.json'), 'utf8') === origMetaRaw &&
      fs.readFileSync(path.join(wsAtomic, 'frontend', 'package.json'), 'utf8') === origFeRaw &&
      fs.readFileSync(path.join(wsAtomic, 'backend', 'package.json'), 'utf8') === origBeRaw &&
      fs.readFileSync(path.join(wsAtomic, 'CHANGELOG.md'), 'utf8') === origChgRaw,
    'Atomic rollback restores ALL previously modified files identically after failure'
  );

  // 7. Native Android bump (versionName + versionCode) leaves webVersion untouched
  const wsNative = path.join(tmpBase, 'wsNative');
  createFixtureWorkspace(wsNative, { webVersion: '2.0.8', nativeVersionName: '1.0.0', nativeVersionCode: 1 });
  const bn1 = bumpVersion({ kind: 'native-patch', notes: 'Update min native API', rootDir: wsNative });
  const natMeta = JSON.parse(fs.readFileSync(path.join(wsNative, 'frontend', 'version.json'), 'utf8'));
  const natMobPkg = JSON.parse(fs.readFileSync(path.join(wsNative, 'mobile', 'package.json'), 'utf8'));
  const natGradle = fs.readFileSync(path.join(wsNative, 'mobile', 'android', 'app', 'build.gradle'), 'utf8');
  check(
    bn1.nextNativeName === '1.0.1' &&
      bn1.nextNativeCode === 2 &&
      natMeta.webVersion === '2.0.8' &&
      natMobPkg.version === '1.0.1' &&
      natGradle.includes('versionCode 2') &&
      natGradle.includes('versionName "1.0.1"'),
    'native-patch updates nativeVersionName (1.0.0 -> 1.0.1), increments versionCode (1 -> 2), and keeps webVersion (2.0.8)'
  );

  const bn2 = bumpVersion({ kind: 'native-minor', notes: 'Major native plugin upgrade', rootDir: wsNative });
  check(
    bn2.nextNativeName === '1.1.0' && bn2.nextNativeCode === 3,
    'native-minor updates nativeVersionName (1.0.1 -> 1.1.0) and increments versionCode (2 -> 3)'
  );

  // 8. Consistency Checker across all files
  const consPass = runConsistencyChecks({ rootDir: wsNative });
  check(consPass.every((r) => r.ok), 'Consistency check passes when all native and web files match');
  fs.writeFileSync(
    path.join(wsNative, 'backend', 'package.json'),
    JSON.stringify({ name: 'be', version: '9.9.9' }, null, 2)
  );
  const consFail = runConsistencyChecks({ rootDir: wsNative });
  check(consFail.some((r) => !r.ok && r.name.includes('backend/package.json')), 'Consistency check catches mismatch in backend/package.json');

  // 9. Source & Dist Hash Guard behavior
  const wsGuard = path.join(tmpBase, 'wsGuard');
  createFixtureWorkspace(wsGuard, { webVersion: '2.0.8', manifestVersion: '2.0.8' });
  const gClean = checkVersionGuard({ rootDir: wsGuard });
  check(gClean.ok, 'Version source guard passes when source hash matches baseline');

  // Modify frontend source without bumping
  fs.writeFileSync(path.join(wsGuard, 'frontend', 'src', 'services', 'updater.ts'), '// modified code without bump\n');
  const gDirtyNoBump = checkVersionGuard({ rootDir: wsGuard });
  check(!gDirtyNoBump.ok && gDirtyNoBump.code === 'SOURCE_CHANGED_WITHOUT_BUMP', 'Version source guard FAILS when frontend source changes without version bump');

  // Dist hash guard unit check
  const dgRefuse = evaluateDistHashGuard({
    distHash: 'hash_new',
    lastReleaseDistHash: 'hash_old',
    targetVersion: '2.0.8',
    previousManifestVersion: '2.0.8'
  });
  check(!dgRefuse.allowed && dgRefuse.reason === 'CONTENT_CHANGED_WITHOUT_BUMP', 'Dist hash guard refuses signing when dist changed without bump');

  const dgReuse = evaluateDistHashGuard({
    distHash: 'hash_same',
    lastReleaseDistHash: 'hash_same',
    targetVersion: '2.0.8',
    previousManifestVersion: '2.0.8'
  });
  check(dgReuse.allowed && dgReuse.reason === 'UNCHANGED_CONTENT_SAME_VERSION', 'Dist hash guard permits re-use when dist hash is byte-identical');

  // 10. End-to-end release script refusal + success against temp workspace (without mutating repo)
  const wsRel = path.join(tmpBase, 'wsRel');
  createFixtureWorkspace(wsRel, { webVersion: '2.0.8', manifestVersion: '2.0.8' });
  // Change dist file without bumping version -> release-ota-bundle --skip-build must REFUSE
  fs.writeFileSync(path.join(wsRel, 'frontend', 'dist', 'assets', 'app.js'), 'console.log("changed-unbumped");');
  let relRefusedChanged = false;
  try {
    execFileSync('node', [path.join(realRoot, 'tools', 'release-ota-bundle.mjs'), `--root=${wsRel}`, '--skip-build'], {
      encoding: 'utf8',
      stdio: 'pipe'
    });
  } catch (err) {
    const out = `${err.stdout || ''}\n${err.stderr || ''}`;
    relRefusedChanged = out.includes('CONTENT_CHANGED_WITHOUT_BUMP') || out.includes('already exists') || out.includes('Dist Hash Guard');
  }
  check(relRefusedChanged, 'release-ota-bundle.mjs refuses signing modified dist without version bump');

  // Now bump small (2.0.8 -> 2.0.9) and run release-ota-bundle --skip-build --root=wsRel -> must SUCCEED & verify!
  bumpVersion({ kind: 'patch', notes: 'OTA test 2.0.9', rootDir: wsRel });
  const relOut = execFileSync(
    'node',
    [path.join(realRoot, 'tools', 'release-ota-bundle.mjs'), `--root=${wsRel}`, '--skip-build', '--notes=OTA test 2.0.9'],
    { encoding: 'utf8' }
  );
  const newManifest = JSON.parse(fs.readFileSync(path.join(wsRel, 'frontend', 'public', 'update-manifest.json'), 'utf8'));
  const verifyNew = execFileSync(
    'node',
    [path.join(realRoot, 'tools', 'release-ota-bundle.mjs'), `--root=${wsRel}`, '--verify-only'],
    { encoding: 'utf8' }
  );
  const zip209Path = path.join(wsRel, 'frontend', 'public', 'updates', 'bundle-2.0.9.zip');
  const zip209Check = validatePosixZipArchive(zip209Path, { requireIndexHtml: true, requireAssets: true });
  check(
    relOut.includes('SUCCESS: OTA Release Bundle Packaged, Verified, and Signed!') &&
      newManifest.version === '2.0.9' &&
      fs.existsSync(zip209Path) &&
      verifyNew.includes('PASS [Signature]') &&
      zip209Check.entries.every((n) => !n.includes('\\')),
    'release-ota-bundle.mjs packages, signs, writes POSIX 2.0.9 manifest, and passes --verify-only after version bump'
  );

  // Unit check: validatePosixZipArchive must explicitly reject Windows backslash entries (assets\bad.js)
  const badZipPath = path.join(tmpBase, 'bad_windows_paths.zip');
  {
    const badName = Buffer.from('assets\\bad.js', 'utf8');
    const rawData = Buffer.from('console.log(1);', 'utf8');
    const crc = crc32Buffer(rawData);
    const lf = Buffer.alloc(30);
    lf.writeUInt32LE(0x04034b50, 0);
    lf.writeUInt16LE(20, 4);
    lf.writeUInt16LE(0, 8);
    lf.writeUInt32LE(crc, 14);
    lf.writeUInt32LE(rawData.length, 18);
    lf.writeUInt32LE(rawData.length, 22);
    lf.writeUInt16LE(badName.length, 26);

    const cdOffset = lf.length + badName.length + rawData.length;
    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(20, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(0, 10);
    cd.writeUInt32LE(crc, 16);
    cd.writeUInt32LE(rawData.length, 20);
    cd.writeUInt32LE(rawData.length, 24);
    cd.writeUInt16LE(badName.length, 28);
    cd.writeUInt32LE(0, 42);

    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(1, 8);
    eocd.writeUInt16LE(1, 10);
    eocd.writeUInt32LE(cd.length + badName.length, 12);
    eocd.writeUInt32LE(cdOffset, 16);

    fs.writeFileSync(badZipPath, Buffer.concat([lf, badName, rawData, cd, badName, eocd]));
  }
  let rejectedWinSlash = false;
  try {
    validatePosixZipArchive(badZipPath, { requireIndexHtml: false, requireAssets: false });
  } catch (err) {
    rejectedWinSlash = err.message.includes('Windows backslash');
  }
  check(rejectedWinSlash, 'validatePosixZipArchive rejects ZIP archives containing Windows backslash paths');

  // 11. Real Workspace Baseline Verification
  const realMeta = JSON.parse(fs.readFileSync(path.join(realRoot, 'frontend', 'version.json'), 'utf8'));
  const realManifest = JSON.parse(fs.readFileSync(path.join(realRoot, 'frontend', 'public', 'update-manifest.json'), 'utf8'));

  const realConsistency = runConsistencyChecks({ rootDir: realRoot, strictManifest: false });
  check(
    realConsistency.every((r) => r.ok),
    `Real workspace version consistency check passes (single source of truth at ${realMeta.webVersion})`
  );

  const realGuard = checkVersionGuard({ rootDir: realRoot });
  const currentSrcHash = computeFrontendSourceHash(realRoot);
  const srcMatchesRelease = currentSrcHash === realMeta.lastReleaseSourceHash;
  check(
    srcMatchesRelease ? realGuard.ok : !realGuard.ok && realGuard.code === 'SOURCE_CHANGED_WITHOUT_BUMP',
    srcMatchesRelease
      ? `Real workspace version guard passes on clean released source (${realMeta.webVersion})`
      : 'Real workspace version guard accurately flags un-bumped frontend changes awaiting user release command'
  );

  // Verify computeZipBundleHash agrees with current published manifest bundle
  const currentZipPath = path.join(realRoot, 'frontend', 'public', 'updates', `bundle-${realManifest.version}.zip`);
  const currentZipHash = computeZipBundleHash(currentZipPath);
  check(
    currentZipHash === realMeta.lastReleaseDistHash,
    `Real bundle-${realManifest.version}.zip hash matches version.json.lastReleaseDistHash`
  );
} finally {
  fs.rmSync(tmpBase, { recursive: true, force: true });
}

console.log('======================================================================');
console.log(`VERSION TOOLING SPEC: ${passed} PASSED, ${failed} FAILED`);
console.log('======================================================================');
if (failed > 0) process.exit(1);
