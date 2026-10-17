'use strict';

const jsoncParser = require('jsonc-parser');

const STRATEGY = 'B';
const APP_DATA_FORMAT_VERSION = 2;

const POINT_KEYS = Object.freeze(['compatibility', 'manifestSha256', 'nativeIds', 'pointId', 'sourceCutoff']);
const COMPATIBILITY_KEYS = Object.freeze(['appDataFormatVersion', 'strategy']);
const NATIVE_IDS_KEYS = Object.freeze(['app', 'media']);

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const SHA256_HEX_REGEX = /^[0-9a-f]{64}$/;
const UTC_INSTANT_REGEX = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const MAX_POINT_BYTES = 64 * 1024; // 64 KiB bounded private JSON

function descriptorError(message, code = 'DESCRIPTOR_INVALID') {
  const error = new Error(message);
  error.code = code;
  return error;
}

function isValidUtc(value) {
  if (typeof value !== 'string' || !UTC_INSTANT_REGEX.test(value)) return false;
  const date = new Date(value);
  return !Number.isNaN(date.valueOf()) && date.toISOString() === value;
}

function exactKeys(value, expected, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw descriptorError(`${label} must be a non-null object`, 'POINT_INDEX_INVALID');
  }
  const actualKeys = Object.keys(value).sort();
  const expectedSorted = [...expected].sort();
  if (actualKeys.length !== expectedSorted.length || !actualKeys.every((k, i) => k === expectedSorted[i])) {
    throw descriptorError(`${label} must contain exactly ${expected.join(', ')}`, 'POINT_INDEX_INVALID');
  }
}

function assertNoDuplicateKeys(tree) {
  if (tree.type === 'object') {
    const seen = new Set();
    for (const prop of tree.children) {
      const key = prop.children[0].value;
      if (seen.has(key)) {
        throw descriptorError(`Duplicate key in point JSON: ${key}`, 'POINT_DUPLICATE_KEY');
      }
      seen.add(key);
      assertNoDuplicateKeys(prop.children[1]);
    }
  } else if (tree.type === 'array') {
    for (const child of tree.children) {
      assertNoDuplicateKeys(child);
    }
  }
}

function validatePointIndex(point) {
  if (!point || typeof point !== 'object' || Array.isArray(point)) {
    throw descriptorError('Point index must be an object', 'POINT_INDEX_INVALID');
  }
  exactKeys(point, POINT_KEYS, 'Point index');

  if (typeof point.pointId !== 'string' || !UUID_REGEX.test(point.pointId)) {
    throw descriptorError('pointId must be a canonical lowercase UUID', 'POINT_INDEX_INVALID');
  }

  if (!isValidUtc(point.sourceCutoff)) {
    throw descriptorError('sourceCutoff must be a valid canonical UTC ISO instant', 'POINT_INDEX_INVALID');
  }

  if (!point.nativeIds || typeof point.nativeIds !== 'object' || Array.isArray(point.nativeIds)) {
    throw descriptorError('nativeIds must be an object', 'POINT_INDEX_INVALID');
  }
  exactKeys(point.nativeIds, NATIVE_IDS_KEYS, 'nativeIds');
  if (typeof point.nativeIds.app !== 'string' || !SHA256_HEX_REGEX.test(point.nativeIds.app)) {
    throw descriptorError('nativeIds.app must be 64 lowercase hex characters', 'POINT_INDEX_INVALID');
  }
  if (typeof point.nativeIds.media !== 'string' || !SHA256_HEX_REGEX.test(point.nativeIds.media)) {
    throw descriptorError('nativeIds.media must be 64 lowercase hex characters', 'POINT_INDEX_INVALID');
  }

  if (typeof point.manifestSha256 !== 'string' || !SHA256_HEX_REGEX.test(point.manifestSha256)) {
    throw descriptorError('manifestSha256 must be 64 lowercase hex characters', 'POINT_INDEX_INVALID');
  }

  if (!point.compatibility || typeof point.compatibility !== 'object' || Array.isArray(point.compatibility)) {
    throw descriptorError('compatibility must be an object', 'POINT_INDEX_INVALID');
  }
  exactKeys(point.compatibility, COMPATIBILITY_KEYS, 'compatibility');
  if (point.compatibility.strategy !== STRATEGY) {
    throw descriptorError(`compatibility.strategy must be '${STRATEGY}', got '${point.compatibility.strategy}'`, 'POINT_INDEX_INVALID');
  }
  if (point.compatibility.appDataFormatVersion !== APP_DATA_FORMAT_VERSION) {
    throw descriptorError(`compatibility.appDataFormatVersion must be ${APP_DATA_FORMAT_VERSION}, got ${point.compatibility.appDataFormatVersion}`, 'POINT_INDEX_INVALID');
  }

  return Object.freeze({
    pointId: point.pointId,
    sourceCutoff: point.sourceCutoff,
    nativeIds: Object.freeze({
      app: point.nativeIds.app,
      media: point.nativeIds.media
    }),
    manifestSha256: point.manifestSha256,
    compatibility: Object.freeze({
      strategy: point.compatibility.strategy,
      appDataFormatVersion: point.compatibility.appDataFormatVersion
    })
  });
}

function createPointIndex({ pointId, sourceCutoff, nativeIds, manifestSha256 }) {
  return validatePointIndex({
    pointId,
    sourceCutoff,
    nativeIds,
    manifestSha256,
    compatibility: {
      strategy: STRATEGY,
      appDataFormatVersion: APP_DATA_FORMAT_VERSION
    }
  });
}

function parsePointIndex(text) {
  if (typeof text !== 'string' || text.length === 0) {
    throw descriptorError('Point JSON must be a non-empty string', 'POINT_JSON_INVALID');
  }
  if (text.length > MAX_POINT_BYTES) {
    throw descriptorError('Point JSON exceeds maximum size limit of 64 KiB', 'POINT_JSON_TOO_LARGE');
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (_) {
    throw descriptorError('Point JSON is malformed', 'POINT_JSON_INVALID');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw descriptorError('Point JSON must represent an object', 'POINT_JSON_INVALID');
  }
  const tree = jsoncParser.parseTree(text);
  assertNoDuplicateKeys(tree);

  return validatePointIndex(parsed);
}

function formatPointIndexJson(point) {
  const validated = validatePointIndex(point);
  return `${JSON.stringify(validated, null, 2)}\n`;
}

function formatPointTag({ pointId, cutoffEpochMs }) {
  if (typeof pointId !== 'string' || !UUID_REGEX.test(pointId)) {
    throw descriptorError('pointId must be a canonical UUID for point tag', 'POINT_TAG_INVALID');
  }
  const epoch = Number(cutoffEpochMs);
  if (!Number.isSafeInteger(epoch) || epoch <= 0) {
    throw descriptorError('cutoffEpochMs must be a positive integer for point tag', 'POINT_TAG_INVALID');
  }
  return `gaia-b-${pointId}-${epoch}`;
}

function parsePointTag(tag) {
  if (typeof tag !== 'string') return null;
  const match = /^gaia-b-([0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})-(\d+)$/.exec(tag);
  if (!match) return null;
  const cutoffEpochMs = Number(match[2]);
  if (!Number.isSafeInteger(cutoffEpochMs) || cutoffEpochMs <= 0) return null;
  return {
    pointId: match[1],
    cutoffEpochMs
  };
}

function validateInventoryPath(relativePath) {
  if (typeof relativePath !== 'string' || !relativePath || relativePath.length > 4096 ||
      relativePath.startsWith('/') || relativePath.includes('\\') || relativePath.includes('\0') ||
      /[\u0000-\u001f\u007f]/.test(relativePath) || relativePath.split('/').some(part => !part || part === '.' || part === '..')) {
    throw descriptorError(`Inventory path is not canonical and relative: ${relativePath}`, 'INVENTORY_PATH_INVALID');
  }
  return relativePath;
}

module.exports = {
  STRATEGY,
  APP_DATA_FORMAT_VERSION,
  POINT_KEYS,
  COMPATIBILITY_KEYS,
  NATIVE_IDS_KEYS,
  UUID_REGEX,
  SHA256_HEX_REGEX,
  UTC_INSTANT_REGEX,
  MAX_POINT_BYTES,
  descriptorError,
  isValidUtc,
  exactKeys,
  validatePointIndex,
  createPointIndex,
  parsePointIndex,
  formatPointIndexJson,
  formatPointTag,
  parsePointTag,
  validateInventoryPath,
  // Compatibility aliases
  validatePointRecord: validatePointIndex,
  createPointRecord: createPointIndex,
  parsePointRecord: parsePointIndex
};
