'use strict';

const { spawnSync: defaultSpawnSync } = require('node:child_process');
const { parseCameraFrameFilename } = require('./camera-filename');
const { validSha256 } = require('./backup-destination-contract');

const MANIFEST_YIELD_INTERVAL = 256;

function compareCodePoints(a, b) {
  let i = 0, j = 0;
  while (i < a.length && j < b.length) {
    const ca = a.codePointAt(i), cb = b.codePointAt(j);
    if (ca !== cb) return ca - cb;
    i += ca > 0xffff ? 2 : 1;
    j += cb > 0xffff ? 2 : 1;
  }
  return a.length - b.length;
}

function validDate(year, month, day) {
  const y = Number(year), m = Number(month), d = Number(day);
  const leap = y % 4 === 0 && (y % 100 !== 0 || y % 400 === 0);
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  return y >= 1 && m >= 1 && m <= 12 && d >= 1 && d <= days[m - 1];
}

function validateRelativeFramePath(path) {
  const parts = path.split('/');
  if (parts.length !== 4 || parts.some(part => !part || part === '.' || part === '..')) return false;
  const [year, month, day, filename] = parts;
  if (!/^\d{4}$/.test(year) || !/^\d{2}$/.test(month) || !/^\d{2}$/.test(day) ||
      !validDate(year, month, day) || /[\x00-\x1f\x7f\\]/.test(filename) ||
      Buffer.byteLength(filename, 'utf8') > 255) return false;
  const parsed = parseCameraFrameFilename(filename);
  return Boolean(parsed && parsed.validTimestamp && parsed.timestamp.slice(0, 8) === year + month + day);
}

function validManifestHeader(manifest, expectedRunId, expectedInventoryNs, expectedFiles) {
  const value = manifest.value;
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      !['files,inventory_ns,run_id,version', 'files,inventory_ns,provenance,run_id,version']
        .includes(Object.keys(value).sort().join(',')) || value.version !== 1 || value.run_id !== expectedRunId) return false;
  const raw = manifest.rawDecimals?.get('inventory_ns') ?? null;
  return raw !== null && BigInt(raw) === expectedInventoryNs && Array.isArray(value.files) &&
    value.files.length >= 1 && value.files.length <= 100000 && BigInt(value.files.length) === expectedFiles;
}

function validItem(item, lastPath) {
  return Boolean(item && typeof item === 'object' && !Array.isArray(item) &&
    Object.keys(item).sort().join(',') === 'mtime_ns,path,sha256,size' &&
    typeof item.path === 'string' && compareCodePoints(item.path, lastPath) > 0 && validateRelativeFramePath(item.path) &&
    Number.isSafeInteger(item.size) && item.size >= 0 && typeof item.mtime_ns === 'number' &&
    Number.isInteger(item.mtime_ns) && item.mtime_ns >= 0 && validSha256(item.sha256));
}

function* validateCameraManifestGen({ manifest, expectedRunId, expectedInventoryNs, expectedFiles, expectedBytes, budget, chargeBudget }) {
  if (!validManifestHeader(manifest, expectedRunId, expectedInventoryNs, expectedFiles)) throw new Error('invalid manifest');
  const expectedFilesMap = new Map(), expectedDirs = new Set();
  let lastPath = '', totalBytes = 0n, checked = 0;
  for (const item of manifest.value.files) {
    if (++checked % MANIFEST_YIELD_INTERVAL === 0) {
      chargeBudget(budget);
      yield;
      chargeBudget(budget);
    }
    if (!validItem(item, lastPath)) throw new Error('invalid manifest');
    lastPath = item.path;
    const [year, month, day] = item.path.split('/');
    expectedDirs.add(year); expectedDirs.add(`${year}/${month}`); expectedDirs.add(`${year}/${month}/${day}`);
    totalBytes += BigInt(item.size);
    expectedFilesMap.set(item.path, BigInt(item.size));
  }
  if (totalBytes !== expectedBytes) throw new Error('invalid manifest');
  return { expectedFilesMap, expectedDirs };
}

function isFileFlockHeld({ fd, spawnSync: spawnSyncImpl = defaultSpawnSync }) {
  try {
    const result = spawnSyncImpl('/usr/bin/flock', ['--shared', '--nonblock', '--conflict-exit-code', '75', '3'], {
      stdio: ['ignore', 'ignore', 'ignore', fd], timeout: 5000
    });
    return Boolean(result?.error) || result?.status !== 0;
  } catch (_) { return true; }
}

module.exports = { validateCameraManifestGen, isFileFlockHeld };
