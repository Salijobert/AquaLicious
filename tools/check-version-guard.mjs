#!/usr/bin/env node
/**
 * AquaLicious Version Bump Guard
 *
 * Fails if frontend source files changed since the last released OTA manifest version
 * while webVersion was NOT bumped ahead of the committed manifest version.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  compareSemver,
  computeFrontendSourceHash,
  computeNextVersion
} from './version-utils.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const defaultRootDir = path.resolve(__dirname, '..');

export function checkVersionGuard({ rootDir = defaultRootDir } = {}) {
  const versionJsonPath = path.join(rootDir, 'frontend', 'version.json');
  const manifestPath = path.join(rootDir, 'frontend', 'public', 'update-manifest.json');

  if (!fs.existsSync(versionJsonPath)) {
    return {
      ok: false,
      code: 'MISSING_VERSION_JSON',
      message: `frontend/version.json not found at ${versionJsonPath}`
    };
  }

  const meta = JSON.parse(fs.readFileSync(versionJsonPath, 'utf8'));
  const manifestVer = fs.existsSync(manifestPath)
    ? String(JSON.parse(fs.readFileSync(manifestPath, 'utf8')).version || '0.0.0')
    : '0.0.0';

  const currentSourceHash = computeFrontendSourceHash(rootDir);
  const lastHash = meta.lastReleaseSourceHash || '';

  if (compareSemver(meta.webVersion, manifestVer) > 0) {
    return {
      ok: true,
      code: 'VERSION_BUMPED_AHEAD_OF_MANIFEST',
      webVersion: meta.webVersion,
      manifestVersion: manifestVer,
      currentSourceHash,
      message: `webVersion (${meta.webVersion}) is already bumped ahead of manifest (${manifestVer}).`
    };
  }

  if (lastHash && currentSourceHash !== lastHash) {
    const nextSmall = computeNextVersion(meta.webVersion, 'patch');
    const nextBig = computeNextVersion(meta.webVersion, 'minor');
    return {
      ok: false,
      code: 'SOURCE_CHANGED_WITHOUT_BUMP',
      webVersion: meta.webVersion,
      manifestVersion: manifestVer,
      lastReleaseSourceHash: lastHash,
      currentSourceHash,
      message: `Frontend source changed since release ${manifestVer}, but webVersion is still ${meta.webVersion}. Run "npm run release:small" (-> ${nextSmall}) or "npm run release:big" (-> ${nextBig}).`
    };
  }

  return {
    ok: true,
    code: 'SOURCE_UNCHANGED',
    webVersion: meta.webVersion,
    manifestVersion: manifestVer,
    currentSourceHash,
    message: `Frontend source matches release baseline ${manifestVer}.`
  };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === __filename;
if (isMain) {
  const rootArg = process.argv.slice(2).find((a) => a.startsWith('--root='));
  const rootDir = rootArg ? path.resolve(rootArg.slice('--root='.length)) : defaultRootDir;
  const res = checkVersionGuard({ rootDir });
  if (res.ok) {
    console.log(`PASS [Version Guard] ${res.message}`);
    process.exit(0);
  } else {
    console.error(`FAIL [Version Guard] ${res.message}`);
    process.exit(1);
  }
}
