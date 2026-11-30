import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import zlib from 'node:zlib';

const STRICT_SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

/**
 * Validates and parses a strict semantic version string "X.Y.Z".
 * Rejects leading zeros (e.g. "02.0.1"), pre-release tags, or non-numeric parts.
 */
export function parseSemverStrict(str) {
  if (typeof str !== 'string') {
    throw new Error(`Invalid version: expected string, got ${typeof str}`);
  }
  const trimmed = str.trim();
  const match = trimmed.match(STRICT_SEMVER_RE);
  if (!match) {
    throw new Error(`Invalid strict semver "${str}". Expected format X.Y.Z without leading zeros.`);
  }
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

/**
 * Parses a version string numerically into integer segments (supports 2-part like "1.0" as [1, 0]).
 */
export function parseVersionParts(str) {
  const clean = String(str || '').trim().replace(/^[^\d]*/, '');
  if (!clean) return [0, 0, 0];
  return clean.split('.').map((part) => {
    const num = parseInt(part, 10);
    return Number.isNaN(num) ? 0 : num;
  });
}

/**
 * Compares two version strings numerically per segment.
 * Returns 1 if a > b, -1 if a < b, 0 if equal.
 */
export function compareSemver(a, b) {
  const pa = parseVersionParts(a);
  const pb = parseVersionParts(b);
  const maxLen = Math.max(pa.length, pb.length, 3);
  for (let i = 0; i < maxLen; i++) {
    const na = pa[i] || 0;
    const nb = pb[i] || 0;
    if (na > nb) return 1;
    if (na < nb) return -1;
  }
  return 0;
}

/**
 * Computes the next semantic version for small ('patch'/'small'), big ('minor'/'big'), or major ('major') updates.
 */
export function computeNextVersion(current, kind) {
  const [major, minor, patch] = parseSemverStrict(current);
  switch (kind) {
    case 'patch':
    case 'small':
    case 'native-patch':
    case 'native-small':
      return `${major}.${minor}.${patch + 1}`;
    case 'minor':
    case 'big':
    case 'native-minor':
    case 'native-big':
      return `${major}.${minor + 1}.0`;
    case 'major':
      return `${major + 1}.0.0`;
    default:
      throw new Error(`Unknown bump kind: "${kind}"`);
  }
}

/**
 * Recursively collects files under a directory as { relPosix, fullPath } sorted by relPosix.
 */
function collectFilesSorted(baseDir, currentDir, excludeNames, out = []) {
  if (!fs.existsSync(currentDir)) return out;
  const entries = fs.readdirSync(currentDir, { withFileTypes: true });
  for (const entry of entries) {
    if (excludeNames.includes(entry.name)) continue;
    const full = path.join(currentDir, entry.name);
    if (entry.isDirectory()) {
      collectFilesSorted(baseDir, full, excludeNames, out);
    } else if (entry.isFile()) {
      const relPosix = path.relative(baseDir, full).replace(/\\/g, '/');
      out.push({ relPosix, fullPath: full });
    }
  }
  return out;
}

/**
 * Computes a deterministic SHA-256 hash over all files in dirPath,
 * sorted lexicographically by relative POSIX path.
 */
export function computeDirectoryHash(dirPath, { excludeNames = [] } = {}) {
  if (!fs.existsSync(dirPath)) {
    throw new Error(`Directory not found for hashing: ${dirPath}`);
  }
  const files = collectFilesSorted(dirPath, dirPath, excludeNames);
  files.sort((a, b) => (a.relPosix < b.relPosix ? -1 : a.relPosix > b.relPosix ? 1 : 0));

  const hash = crypto.createHash('sha256');
  for (const item of files) {
    hash.update(item.relPosix, 'utf8');
    hash.update('\0');
    hash.update(fs.readFileSync(item.fullPath));
    hash.update('\n');
  }
  return hash.digest('hex');
}

/**
 * Computes deterministic SHA-256 hash over frontend source files that produce the web bundle.
 */
export function computeFrontendSourceHash(rootDir) {
  const frontendDir = path.join(rootDir, 'frontend');
  const candidates = [];

  const srcDir = path.join(frontendDir, 'src');
  if (fs.existsSync(srcDir)) {
    collectFilesSorted(rootDir, srcDir, [], candidates);
  }

  const singleFiles = [
    'frontend/index.html',
    'frontend/vite.config.ts',
    'frontend/vite.config.js',
    'frontend/tailwind.config.js',
    'frontend/tailwind.config.ts',
    'frontend/tailwind.config.cjs',
    'frontend/tailwind.config.mjs',
    'frontend/postcss.config.js',
    'frontend/postcss.config.ts',
    'frontend/postcss.config.cjs',
    'frontend/postcss.config.mjs'
  ];

  for (const rel of singleFiles) {
    const full = path.join(rootDir, rel);
    if (fs.existsSync(full) && fs.statSync(full).isFile()) {
      candidates.push({ relPosix: rel, fullPath: full });
    }
  }

  candidates.sort((a, b) => (a.relPosix < b.relPosix ? -1 : a.relPosix > b.relPosix ? 1 : 0));

  const hash = crypto.createHash('sha256');
  for (const item of candidates) {
    hash.update(item.relPosix, 'utf8');
    hash.update('\0');
    hash.update(fs.readFileSync(item.fullPath));
    hash.update('\n');
  }
  return hash.digest('hex');
}

/**
 * Computes deterministic SHA-256 hash over frontend/dist excluding updates, deliverables, and update-manifest.json.
 */
export function computeDistHash(distDir) {
  return computeDirectoryHash(distDir, {
    excludeNames: ['updates', 'deliverables', 'update-manifest.json']
  });
}

/**
 * Pure Node.js ZIP reader computing the exact same sorted SHA-256 hash over uncompressed entries
 * as computeDistHash, excluding updates/, deliverables/, and update-manifest.json.
 */
export function computeZipBundleHash(zipPath) {
  if (!fs.existsSync(zipPath)) {
    throw new Error(`Zip archive not found: ${zipPath}`);
  }
  const buf = fs.readFileSync(zipPath);

  // Locate End of Central Directory (0x06054b50)
  let eocdOffset = -1;
  const minOffset = Math.max(0, buf.length - 65558);
  for (let i = buf.length - 22; i >= minOffset; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset === -1) {
    throw new Error(`Invalid ZIP archive (EOCD not found): ${zipPath}`);
  }

  const totalEntries = buf.readUInt16LE(eocdOffset + 10);
  const cdOffset = buf.readUInt32LE(eocdOffset + 16);

  const excludeNames = new Set(['updates', 'deliverables', 'update-manifest.json']);
  const entries = [];
  let cursor = cdOffset;

  for (let i = 0; i < totalEntries; i++) {
    if (buf.readUInt32LE(cursor) !== 0x02014b50) {
      throw new Error(`Corrupt ZIP central directory at entry ${i} in ${zipPath}`);
    }
    const method = buf.readUInt16LE(cursor + 10);
    const compressedSize = buf.readUInt32LE(cursor + 20);
    const nameLen = buf.readUInt16LE(cursor + 28);
    const extraLen = buf.readUInt16LE(cursor + 30);
    const commentLen = buf.readUInt16LE(cursor + 32);
    const localHeaderOffset = buf.readUInt32LE(cursor + 42);

    const rawName = buf.toString('utf8', cursor + 46, cursor + 46 + nameLen);
    cursor += 46 + nameLen + extraLen + commentLen;

    const normName = rawName.replace(/\\/g, '/').replace(/^\.\//, '');
    if (!normName || normName.endsWith('/')) continue;

    const firstSegment = normName.split('/')[0];
    if (excludeNames.has(normName) || excludeNames.has(firstSegment)) continue;

    if (buf.readUInt32LE(localHeaderOffset) !== 0x04034b50) {
      throw new Error(`Invalid local file header in ZIP for ${normName}`);
    }
    const localNameLen = buf.readUInt16LE(localHeaderOffset + 26);
    const localExtraLen = buf.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
    const compressedData = buf.subarray(dataStart, dataStart + compressedSize);

    let uncompressedData;
    if (method === 0) {
      uncompressedData = compressedData;
    } else if (method === 8) {
      uncompressedData = zlib.inflateRawSync(compressedData);
    } else {
      throw new Error(`Unsupported ZIP compression method ${method} for ${normName}`);
    }

    entries.push({ relPosix: normName, data: uncompressedData });
  }

  entries.sort((a, b) => (a.relPosix < b.relPosix ? -1 : a.relPosix > b.relPosix ? 1 : 0));

  const hash = crypto.createHash('sha256');
  for (const entry of entries) {
    hash.update(entry.relPosix, 'utf8');
    hash.update('\0');
    hash.update(entry.data);
    hash.update('\n');
  }
  return hash.digest('hex');
}

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

/**
 * Computes standard IEEE 802.3 CRC-32 as an unsigned 32-bit integer.
 */
export function crc32Buffer(buf) {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc = CRC32_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function assertSafePosixEntryName(name, contextLabel) {
  if (!name || name.includes('\0')) {
    throw new Error(`Invalid empty or NUL ZIP entry (${contextLabel}): "${name}"`);
  }
  if (name.includes('\\')) {
    throw new Error(`Windows backslash path separator is forbidden in ZIP (${contextLabel}): "${name}"`);
  }
  if (name.startsWith('/')) {
    throw new Error(`Absolute leading slash is forbidden in ZIP (${contextLabel}): "${name}"`);
  }
  if (name.split('/').includes('..')) {
    throw new Error(`Path traversal segment ".." is forbidden in ZIP (${contextLabel}): "${name}"`);
  }
}

/**
 * Compresses srcDir into a POSIX-compliant PKZIP archive (forward-slash paths only,
 * safe for @capgo/capacitor-updater on Android/iOS).
 */
export function createPosixZipFromDirectory(
  srcDir,
  destZipPath,
  { excludeNames = ['updates', 'deliverables', 'update-manifest.json'] } = {}
) {
  if (!fs.existsSync(srcDir)) {
    throw new Error(`Source directory not found for ZIP creation: ${srcDir}`);
  }
  const files = collectFilesSorted(srcDir, srcDir, excludeNames);
  files.sort((a, b) => (a.relPosix < b.relPosix ? -1 : a.relPosix > b.relPosix ? 1 : 0));

  const dosTime = 0x0000;
  const dosDate = 0x5901; // Deterministic 2024-08-01
  const utf8Flag = 0x0800;
  const unixFileAttrs = (0o100644 << 16) >>> 0;

  const localParts = [];
  const cdParts = [];
  let offset = 0;

  for (const item of files) {
    assertSafePosixEntryName(item.relPosix, 'entry');
    const nameBuf = Buffer.from(item.relPosix, 'utf8');
    const raw = fs.readFileSync(item.fullPath);
    const crc = crc32Buffer(raw);
    const deflated = zlib.deflateRawSync(raw, { level: 9 });
    const useDeflate = deflated.length < raw.length;
    const method = useDeflate ? 8 : 0;
    const payload = useDeflate ? deflated : raw;

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(utf8Flag, 6);
    localHeader.writeUInt16LE(method, 8);
    localHeader.writeUInt16LE(dosTime, 10);
    localHeader.writeUInt16LE(dosDate, 12);
    localHeader.writeUInt32LE(crc, 14);
    localHeader.writeUInt32LE(payload.length, 18);
    localHeader.writeUInt32LE(raw.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28);

    const cdHeader = Buffer.alloc(46);
    cdHeader.writeUInt32LE(0x02014b50, 0);
    cdHeader.writeUInt16LE(0x0314, 4);
    cdHeader.writeUInt16LE(20, 6);
    cdHeader.writeUInt16LE(utf8Flag, 8);
    cdHeader.writeUInt16LE(method, 10);
    cdHeader.writeUInt16LE(dosTime, 12);
    cdHeader.writeUInt16LE(dosDate, 14);
    cdHeader.writeUInt32LE(crc, 16);
    cdHeader.writeUInt32LE(payload.length, 20);
    cdHeader.writeUInt32LE(raw.length, 24);
    cdHeader.writeUInt16LE(nameBuf.length, 28);
    cdHeader.writeUInt16LE(0, 30);
    cdHeader.writeUInt16LE(0, 32);
    cdHeader.writeUInt16LE(0, 34);
    cdHeader.writeUInt16LE(0, 36);
    cdHeader.writeUInt32LE(unixFileAttrs, 38);
    cdHeader.writeUInt32LE(offset >>> 0, 42);

    localParts.push(localHeader, nameBuf, payload);
    cdParts.push(cdHeader, nameBuf);

    offset += localHeader.length + nameBuf.length + payload.length;
  }

  const cdBuf = Buffer.concat(cdParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(cdBuf.length >>> 0, 12);
  eocd.writeUInt32LE(offset >>> 0, 16);
  eocd.writeUInt16LE(0, 20);

  const zipBuf = Buffer.concat([...localParts, cdBuf, eocd]);
  fs.mkdirSync(path.dirname(destZipPath), { recursive: true });
  const tmpPath = `${destZipPath}.tmp-${process.pid}`;
  fs.writeFileSync(tmpPath, zipBuf);
  fs.renameSync(tmpPath, destZipPath);

  return { entryCount: files.length, byteLength: zipBuf.length };
}

/**
 * Validates that every ZIP entry uses clean POSIX paths (no Windows '\', no traversal,
 * valid Local + Central headers, CRC-32 & inflation check) and required web bundle layout.
 */
export function validatePosixZipArchive(
  zipPath,
  { requireIndexHtml = true, requireAssets = false } = {}
) {
  if (!fs.existsSync(zipPath)) {
    throw new Error(`Zip archive not found: ${zipPath}`);
  }
  const buf = fs.readFileSync(zipPath);

  let eocdOffset = -1;
  const minOffset = Math.max(0, buf.length - 65558);
  for (let i = buf.length - 22; i >= minOffset; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset === -1) {
    throw new Error(`Invalid ZIP archive (EOCD not found): ${zipPath}`);
  }

  const totalEntries = buf.readUInt16LE(eocdOffset + 10);
  const cdOffset = buf.readUInt32LE(eocdOffset + 16);

  const entries = [];
  let cursor = cdOffset;

  for (let i = 0; i < totalEntries; i++) {
    if (buf.readUInt32LE(cursor) !== 0x02014b50) {
      throw new Error(`Corrupt ZIP central directory at entry ${i} in ${zipPath}`);
    }
    const method = buf.readUInt16LE(cursor + 10);
    const cdCrc = buf.readUInt32LE(cursor + 16);
    const compressedSize = buf.readUInt32LE(cursor + 20);
    const uncompressedSize = buf.readUInt32LE(cursor + 24);
    const nameLen = buf.readUInt16LE(cursor + 28);
    const extraLen = buf.readUInt16LE(cursor + 30);
    const commentLen = buf.readUInt16LE(cursor + 32);
    const localHeaderOffset = buf.readUInt32LE(cursor + 42);

    const cdName = buf.toString('utf8', cursor + 46, cursor + 46 + nameLen);
    cursor += 46 + nameLen + extraLen + commentLen;

    assertSafePosixEntryName(cdName, 'central directory');

    if (buf.readUInt32LE(localHeaderOffset) !== 0x04034b50) {
      throw new Error(`Invalid local file header in ZIP for ${cdName}`);
    }
    const localNameLen = buf.readUInt16LE(localHeaderOffset + 26);
    const localExtraLen = buf.readUInt16LE(localHeaderOffset + 28);
    const localName = buf.toString(
      'utf8',
      localHeaderOffset + 30,
      localHeaderOffset + 30 + localNameLen
    );
    assertSafePosixEntryName(localName, 'local header');
    if (localName !== cdName) {
      throw new Error(`Mismatched local vs central ZIP entry name: "${localName}" vs "${cdName}"`);
    }

    if (cdName.endsWith('/')) continue;

    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
    const compressedData = buf.subarray(dataStart, dataStart + compressedSize);

    let uncompressedData;
    if (method === 0) {
      uncompressedData = compressedData;
    } else if (method === 8) {
      uncompressedData = zlib.inflateRawSync(compressedData);
    } else {
      throw new Error(`Unsupported ZIP compression method ${method} for ${cdName}`);
    }

    if (uncompressedData.length !== uncompressedSize) {
      throw new Error(`Uncompressed size mismatch for ${cdName}`);
    }
    const actualCrc = crc32Buffer(uncompressedData);
    if (actualCrc !== cdCrc) {
      throw new Error(`CRC-32 mismatch for ${cdName}`);
    }

    entries.push(cdName);
  }

  if (requireIndexHtml && !entries.includes('index.html')) {
    throw new Error(`ZIP archive is missing root "index.html": ${zipPath}`);
  }
  if (requireAssets && !entries.some((n) => n.startsWith('assets/'))) {
    throw new Error(`ZIP archive is missing POSIX "assets/" entries: ${zipPath}`);
  }

  return { entryCount: entries.length, entries };
}

/**
 * Scans rollback_bundle_* folders in rootDir for committed/saved rollback manifests.
 */
export function findRollbackVersions(rootDir) {
  const results = [];
  if (!fs.existsSync(rootDir)) return { entries: results, highestVersion: '0.0.0' };

  for (const entry of fs.readdirSync(rootDir, { withFileTypes: true })) {
    if (!entry.isDirectory() || !entry.name.startsWith('rollback_bundle_')) continue;
    const manifestPath = path.join(rootDir, entry.name, 'update-manifest.json');
    if (!fs.existsSync(manifestPath)) continue;
    try {
      const parsed = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
      if (parsed.version) {
        results.push({ dir: entry.name, version: String(parsed.version) });
      }
    } catch {
      // Ignore unreadable rollback JSON
    }
  }

  let highestVersion = '0.0.0';
  for (const item of results) {
    if (compareSemver(item.version, highestVersion) > 0) {
      highestVersion = item.version;
    }
  }

  return { entries: results, highestVersion };
}

/**
 * Scans frontend/public/updates/ for existing bundle-X.Y.Z.zip files.
 */
export function findExistingBundleVersions(updatesDir) {
  const versions = [];
  if (!fs.existsSync(updatesDir)) return versions;
  for (const name of fs.readdirSync(updatesDir)) {
    const match = name.match(/^bundle-(\d+\.\d+\.\d+)\.zip$/);
    if (match) {
      versions.push(match[1]);
    }
  }
  versions.sort(compareSemver);
  return versions;
}

/**
 * Formats a Date as YYYY-MM-DD in Asia/Manila timezone.
 */
export function formatManilaDate(date = new Date()) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Manila',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).format(date);
}

/**
 * Evaluates whether signing a bundle with distHash & targetVersion is allowed given previous manifest state.
 */
export function evaluateDistHashGuard({
  distHash,
  lastReleaseDistHash,
  targetVersion,
  previousManifestVersion
}) {
  const cmp = compareSemver(targetVersion, previousManifestVersion || '0.0.0');
  if (cmp < 0) {
    return {
      allowed: false,
      reason: 'DOWNGRADE_REJECTED',
      message: `Target version ${targetVersion} is lower than previous manifest version ${previousManifestVersion}.`
    };
  }
  if (cmp > 0) {
    return {
      allowed: true,
      reason: 'VERSION_BUMPED',
      message: `Target version ${targetVersion} > previous ${previousManifestVersion}.`
    };
  }
  // cmp === 0 (equal version)
  if (lastReleaseDistHash && distHash === lastReleaseDistHash) {
    return {
      allowed: true,
      reason: 'UNCHANGED_CONTENT_SAME_VERSION',
      message: `Built content hash matches ${targetVersion} exactly; unchanged content may reuse version.`
    };
  }
  if (lastReleaseDistHash && distHash !== lastReleaseDistHash) {
    return {
      allowed: false,
      reason: 'CONTENT_CHANGED_WITHOUT_BUMP',
      message: `Built frontend/dist content changed since ${previousManifestVersion} (${lastReleaseDistHash.slice(0, 12)} -> ${distHash.slice(0, 12)}), but version is still ${targetVersion}. Bump version first.`
    };
  }
  return {
    allowed: false,
    reason: 'VERSION_NOT_BUMPED',
    message: `Version ${targetVersion} matches previous manifest version ${previousManifestVersion} without recorded baseline hash. Bump version first.`
  };
}
