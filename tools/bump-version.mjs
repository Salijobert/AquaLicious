#!/usr/bin/env node
/**
 * AquaLicious Version Bump Tool (Single Source of Truth: frontend/version.json)
 *
 * Web / OTA Commands:
 *   patch | small          Increment Z (x.y.z -> x.y.(z+1)), e.g. 2.0.8 -> 2.0.9
 *   minor | big            Increment Y, reset Z (x.y.z -> x.(y+1).0), e.g. 2.0.9 -> 2.1.0
 *   major                  Increment X (requires --confirm-major)
 *
 * Android Native APK Commands (only when building a new APK):
 *   native-patch | native-small   Increment nativeVersionName Z + nativeVersionCode (+1)
 *   native-minor | native-big     Increment nativeVersionName Y, reset Z=0 + nativeVersionCode (+1)
 *
 * Flags:
 *   --confirm-major        Required confirmation to bump major version X
 *   --notes="..."          Release notes for CHANGELOG.md
 *   --tag                  Create local annotated git tag (never pushes)
 *   --dry-run              Preview changes without writing files
 *   --root=<dir>           Target repository root (for isolated testing)
 */

import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  parseSemverStrict,
  compareSemver,
  computeNextVersion,
  findRollbackVersions,
  findExistingBundleVersions,
  formatManilaDate
} from './version-utils.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const defaultRootDir = path.resolve(__dirname, '..');

function resolveGitNotesSinceLastTag(rootDir) {
  try {
    let range = '';
    try {
      const lastTag = execFileSync('git', ['describe', '--tags', '--abbrev=0'], {
        cwd: rootDir,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore']
      }).trim();
      if (lastTag) range = `${lastTag}..HEAD`;
    } catch {
      // No prior tag found; fall back to recent commits
    }
    const logArgs = range
      ? ['log', range, '--pretty=format:%s', '--no-merges']
      : ['log', '-n', '10', '--pretty=format:%s', '--no-merges'];
    const raw = execFileSync('git', logArgs, {
      cwd: rootDir,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore']
    }).trim();
    const lines = raw
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter((s) => s && !s.startsWith('chore(release): bump'));
    return lines.slice(0, 8);
  } catch {
    return [];
  }
}

function buildChangelogContent(existingText, heading, bulletLines) {
  const cleanIntro =
    '# Changelog\n\nAll notable AquaLicious web/OTA and native Android shell releases are documented here.\nRelease dates use Asia/Manila time.\n';
  const entry = `## [${heading}] - ${formatManilaDate()} (Asia/Manila)\n${bulletLines.map((b) => `- ${b}`).join('\n')}\n`;

  if (!existingText || !existingText.trim()) {
    return `${cleanIntro}\n${entry}`;
  }

  const normalized = existingText.replace(/\r\n/g, '\n');
  const firstHeadingIdx = normalized.search(/^##\s+\[/m);
  if (firstHeadingIdx === -1) {
    return `${normalized.trimEnd()}\n\n${entry}`;
  }
  const head = normalized.slice(0, firstHeadingIdx).trimEnd();
  const tail = normalized.slice(firstHeadingIdx);
  return `${head}\n\n${entry}\n${tail}`;
}

function applyAtomicWrites(writes, options = {}) {
  const snapshots = writes.map((w) => {
    const existed = fs.existsSync(w.filePath);
    return {
      filePath: w.filePath,
      existed,
      prevContent: existed ? fs.readFileSync(w.filePath) : null
    };
  });

  try {
    for (let i = 0; i < writes.length; i++) {
      const w = writes[i];
      if (typeof options.onBeforeWrite === 'function') {
        options.onBeforeWrite(i, w);
      }
      fs.mkdirSync(path.dirname(w.filePath), { recursive: true });
      fs.writeFileSync(w.filePath, w.nextContent, 'utf8');
    }
  } catch (err) {
    for (let i = snapshots.length - 1; i >= 0; i--) {
      const snap = snapshots[i];
      try {
        if (snap.existed && snap.prevContent !== null) {
          fs.writeFileSync(snap.filePath, snap.prevContent);
        } else if (!snap.existed && fs.existsSync(snap.filePath)) {
          fs.unlinkSync(snap.filePath);
        }
      } catch {
        // Best-effort rollback per file
      }
    }
    throw new Error(`Atomic version update aborted and rolled back: ${err.message}`);
  }
}

export function bumpVersion({
  kind,
  confirmMajor = false,
  notes = '',
  tag = false,
  dryRun = false,
  rootDir = defaultRootDir,
  onBeforeWrite
}) {
  if (!kind) {
    throw new Error('Missing bump kind. Specify: small (patch), big (minor), major, native-small (native-patch), or native-big (native-minor).');
  }

  const normalizedKind = kind.toLowerCase();
  const isNative = normalizedKind.startsWith('native-');
  const isMajor = normalizedKind === 'major';

  if (isMajor && !confirmMajor) {
    throw new Error('Refusing major version bump without explicit confirmation flag (--confirm-major).');
  }

  const versionJsonPath = path.join(rootDir, 'frontend', 'version.json');
  if (!fs.existsSync(versionJsonPath)) {
    throw new Error(`Single source of truth missing: ${versionJsonPath}`);
  }

  const versionMeta = JSON.parse(fs.readFileSync(versionJsonPath, 'utf8'));
  parseSemverStrict(versionMeta.webVersion);
  parseSemverStrict(versionMeta.nativeVersionName);
  if (!Number.isInteger(versionMeta.nativeVersionCode) || versionMeta.nativeVersionCode < 1) {
    throw new Error(`Invalid nativeVersionCode in frontend/version.json: ${versionMeta.nativeVersionCode}`);
  }

  const changelogPath = path.join(rootDir, 'CHANGELOG.md');
  const existingChangelog = fs.existsSync(changelogPath) ? fs.readFileSync(changelogPath, 'utf8') : '';

  const bulletNotes = notes && String(notes).trim()
    ? String(notes)
        .split(/\r?\n|;\s*/)
        .map((s) => s.trim())
        .filter(Boolean)
    : resolveGitNotesSinceLastTag(rootDir);
  if (bulletNotes.length === 0) {
    bulletNotes.push(isNative ? 'Native Android shell build.' : 'Maintenance updates and bug fixes.');
  }

  const nowIso = new Date().toISOString();

  if (!isNative) {
    const nextWebVersion = computeNextVersion(versionMeta.webVersion, normalizedKind);

    // Strictly enforce monotonic forward progression against current, committed manifest, rollback manifests, and existing bundle files
    const manifestPath = path.join(rootDir, 'frontend', 'public', 'update-manifest.json');
    const manifestVer = fs.existsSync(manifestPath)
      ? String(JSON.parse(fs.readFileSync(manifestPath, 'utf8')).version || '0.0.0')
      : '0.0.0';
    const { highestVersion: rollbackHighest } = findRollbackVersions(rootDir);

    let floorVersion = versionMeta.webVersion;
    let floorSource = 'frontend/version.json';
    if (compareSemver(manifestVer, floorVersion) > 0) {
      floorVersion = manifestVer;
      floorSource = 'frontend/public/update-manifest.json';
    }
    if (compareSemver(rollbackHighest, floorVersion) > 0) {
      floorVersion = rollbackHighest;
      floorSource = 'rollback_bundle_* manifest';
    }

    if (compareSemver(nextWebVersion, floorVersion) <= 0) {
      throw new Error(
        `Refusing bump: computed ${nextWebVersion} is not strictly greater than ${floorVersion} (from ${floorSource}).`
      );
    }

    const updatesDir = path.join(rootDir, 'frontend', 'public', 'updates');
    const existingBundles = findExistingBundleVersions(updatesDir);
    if (existingBundles.includes(nextWebVersion)) {
      throw new Error(
        `Refusing bump: bundle-${nextWebVersion}.zip already exists in ${updatesDir}. Choose a higher version.`
      );
    }

    const frontendPkgPath = path.join(rootDir, 'frontend', 'package.json');
    const backendPkgPath = path.join(rootDir, 'backend', 'package.json');

    const frontendPkg = JSON.parse(fs.readFileSync(frontendPkgPath, 'utf8'));
    const backendPkg = JSON.parse(fs.readFileSync(backendPkgPath, 'utf8'));

    const nextMeta = { ...versionMeta, webVersion: nextWebVersion, updatedAt: nowIso };
    frontendPkg.version = nextWebVersion;
    backendPkg.version = nextWebVersion;

    const writes = [
      { filePath: versionJsonPath, nextContent: JSON.stringify(nextMeta, null, 2) + '\n' },
      { filePath: frontendPkgPath, nextContent: JSON.stringify(frontendPkg, null, 2) + '\n' },
      { filePath: backendPkgPath, nextContent: JSON.stringify(backendPkg, null, 2) + '\n' },
      {
        filePath: changelogPath,
        nextContent: buildChangelogContent(existingChangelog, nextWebVersion, bulletNotes)
      }
    ];

    if (!dryRun) {
      applyAtomicWrites(writes, { onBeforeWrite });
      if (tag) {
        execFileSync('git', ['tag', '-a', `v${nextWebVersion}`, '-m', `Release v${nextWebVersion}`], {
          cwd: rootDir,
          stdio: 'inherit'
        });
      }
    }

    return {
      mode: 'web',
      previousVersion: versionMeta.webVersion,
      nextVersion: nextWebVersion,
      nativeVersionName: versionMeta.nativeVersionName,
      nativeVersionCode: versionMeta.nativeVersionCode,
      files: writes.map((w) => path.relative(rootDir, w.filePath)),
      tagged: Boolean(!dryRun && tag ? `v${nextWebVersion}` : null)
    };
  } else {
    const nextNativeName = computeNextVersion(versionMeta.nativeVersionName, normalizedKind);
    if (compareSemver(nextNativeName, versionMeta.nativeVersionName) <= 0) {
      throw new Error(`Refusing native downgrade: ${nextNativeName} <= ${versionMeta.nativeVersionName}`);
    }
    const nextNativeCode = versionMeta.nativeVersionCode + 1;

    const mobilePkgPath = path.join(rootDir, 'mobile', 'package.json');
    const buildGradlePath = path.join(rootDir, 'mobile', 'android', 'app', 'build.gradle');
    const mobilePkg = JSON.parse(fs.readFileSync(mobilePkgPath, 'utf8'));
    const buildGradle = fs.readFileSync(buildGradlePath, 'utf8');

    const codePattern = /(\bversionCode\s+)\d+/;
    const namePattern = /(\bversionName\s+["'])([^"']+)(["'])/;
    if (!codePattern.test(buildGradle) || !namePattern.test(buildGradle)) {
      throw new Error(`Could not locate versionCode / versionName fields in ${buildGradlePath}`);
    }

    const nextGradle = buildGradle
      .replace(codePattern, `$1${nextNativeCode}`)
      .replace(namePattern, `$1${nextNativeName}$3`);

    mobilePkg.version = nextNativeName;
    const nextMeta = {
      ...versionMeta,
      nativeVersionName: nextNativeName,
      nativeVersionCode: nextNativeCode,
      updatedAt: nowIso
    };

    const writes = [
      { filePath: versionJsonPath, nextContent: JSON.stringify(nextMeta, null, 2) + '\n' },
      { filePath: mobilePkgPath, nextContent: JSON.stringify(mobilePkg, null, 2) + '\n' },
      { filePath: buildGradlePath, nextContent: nextGradle },
      {
        filePath: changelogPath,
        nextContent: buildChangelogContent(
          existingChangelog,
          `Android APK ${nextNativeName} (code ${nextNativeCode})`,
          bulletNotes
        )
      }
    ];

    if (!dryRun) {
      applyAtomicWrites(writes, { onBeforeWrite });
      if (tag) {
        execFileSync(
          'git',
          ['tag', '-a', `apk-v${nextNativeName}-code${nextNativeCode}`, '-m', `Android APK v${nextNativeName} (code ${nextNativeCode})`],
          { cwd: rootDir, stdio: 'inherit' }
        );
      }
    }

    return {
      mode: 'native',
      webVersion: versionMeta.webVersion,
      previousNativeName: versionMeta.nativeVersionName,
      nextNativeName,
      previousNativeCode: versionMeta.nativeVersionCode,
      nextNativeCode,
      files: writes.map((w) => path.relative(rootDir, w.filePath)),
      tagged: Boolean(!dryRun && tag ? `apk-v${nextNativeName}-code${nextNativeCode}` : null)
    };
  }
}

// CLI entry point
const isMain = process.argv[1] && path.resolve(process.argv[1]) === __filename;
if (isMain) {
  const args = process.argv.slice(2);
  const kindArg = args.find((a) => !a.startsWith('--'));
  const confirmMajor = args.includes('--confirm-major');
  const tag = args.includes('--tag');
  const dryRun = args.includes('--dry-run');
  const notesArg = args.find((a) => a.startsWith('--notes='));
  const rootArg = args.find((a) => a.startsWith('--root='));

  try {
    const res = bumpVersion({
      kind: kindArg,
      confirmMajor,
      notes: notesArg ? notesArg.slice('--notes='.length) : '',
      tag,
      dryRun,
      rootDir: rootArg ? path.resolve(rootArg.slice('--root='.length)) : defaultRootDir
    });

    if (res.mode === 'web') {
      console.log(
        `${dryRun ? '[DRY-RUN] ' : ''}Bumped web/OTA version: ${res.previousVersion} -> ${res.nextVersion}`
      );
    } else {
      console.log(
        `${dryRun ? '[DRY-RUN] ' : ''}Bumped native Android version: ${res.previousNativeName} (code ${res.previousNativeCode}) -> ${res.nextNativeName} (code ${res.nextNativeCode})`
      );
    }
    console.log('Updated files:', res.files.join(', '));
    if (res.tagged) console.log('Created local git tag:', res.tagged, '(not pushed)');
  } catch (err) {
    console.error('ERROR:', err.message);
    process.exit(1);
  }
}
