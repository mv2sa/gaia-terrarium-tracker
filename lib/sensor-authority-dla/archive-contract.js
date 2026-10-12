'use strict';

const { INCLUDED_TABLES, getSourceProjectDescriptors, DIGEST_CLASSES } = require('./source-spec');

const TABLES = Object.freeze([...INCLUDED_TABLES].sort());
const DESCRIPTORS = getSourceProjectDescriptors();
const COMPANION_PATH = 'sensor-authority/companion-v2.json';
const MANIFEST_PATH = 'sensor-authority/manifest.json';
const CLASSES = Object.freeze([DIGEST_CLASSES.RECOMPUTABLE_ROOT, DIGEST_CLASSES.RECOMPUTABLE_CONTENT, DIGEST_CLASSES.OPAQUE_SOURCE]);
const CAPS = Object.freeze({ maxEntries: 5000, maxEntryBytes: 50 * 1024 * 1024,
  maxTotalBytes: 512 * 1024 * 1024, maxUploadBytes: 512 * 1024 * 1024 });
const HEX = /^[0-9a-f]{64}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

// Fixed, privacy-preserving failure categories. `check` stays the precise
// internal label; `category` is the bounded owner-actionable class and never
// carries paths, identifiers or raw cause messages.
const ERROR_CATEGORIES = Object.freeze({
  SOURCE_STATE: 'source_state',
  QUOTA: 'quota',
  STORAGE: 'storage',
  REQUEST: 'request',
  INTERNAL: 'internal',
  CLEANUP: 'cleanup'
});
const QUOTA_CHECKS = new Set(['entry_quota', 'byte_quota', 'row_quota', 'manifest_quota']);
const REQUEST_CHECKS = new Set(['limits', 'path', 'context', 'permissions', 'file_type', 'source_overlap', 'target']);
const FS_ERROR_CODES = new Set(['ENOSPC', 'EACCES', 'EROFS', 'EDQUOT', 'EIO', 'EMFILE', 'ENFILE',
  'ENOTDIR', 'ENOENT', 'EPERM', 'ENOMEM']);

function categoryFor(check) {
  if (QUOTA_CHECKS.has(check)) return ERROR_CATEGORIES.QUOTA;
  if (check === 'cleanup') return ERROR_CATEGORIES.CLEANUP;
  if (REQUEST_CHECKS.has(check)) return ERROR_CATEGORIES.REQUEST;
  return ERROR_CATEGORIES.SOURCE_STATE;
}

function archiveError(check, category = categoryFor(check), errno = null) {
  const error = new Error('DLA archive validation failed');
  Object.assign(error, { code: 'DLA_ARCHIVE_INVALID', category, check });
  if (errno !== null) error.errno = errno;
  return error;
}

function requireArchive(condition, check) {
  if (!condition) throw archiveError(check);
}

// Classify a thrown failure into the fixed category enum without copying the
// original message, path or identifiers into the public error.
function classifyArchiveFailure(error) {
  if (error && error.code === 'DLA_ARCHIVE_INVALID') return error;
  if (error && typeof error.code === 'string' && FS_ERROR_CODES.has(error.code)) {
    return archiveError('storage', ERROR_CATEGORIES.STORAGE, error.code);
  }
  if (error && typeof error.code === 'string' && error.code.startsWith('DLA_')) {
    return archiveError('source', ERROR_CATEGORIES.SOURCE_STATE);
  }
  return archiveError('internal', ERROR_CATEGORIES.INTERNAL);
}

// A captured snapshot may be a better-sqlite3 readonly handle or a query_only
// handle from the shared maintenance API. A live read-write opener matches neither.
function isReadOnlySnapshot(database) {
  return Boolean(database) && typeof database.transaction === 'function'
    && database.inTransaction !== true
    && (database.readonly === true
      || (typeof database.pragma === 'function' && database.pragma('query_only', { simple: true }) === 1));
}

function exact(value, keys) {
  requireArchive(value !== null && typeof value === 'object' && !Array.isArray(value), 'shape');
  const actual = Object.keys(value);
  requireArchive(actual.length === keys.length && keys.every(key => Object.hasOwn(value, key)), 'keys');
}

function integer(value, min = 0) {
  return Number.isSafeInteger(value) && !Object.is(value, -0) && value >= min;
}

function normalizeLimits(input = {}) {
  requireArchive(input !== null && typeof input === 'object' && !Array.isArray(input), 'limits');
  const allowed = [...Object.keys(CAPS), 'reservedEntries', 'reservedBytes'];
  requireArchive(Object.keys(input).every(key => allowed.includes(key)), 'limits');
  const limits = { ...CAPS, reservedEntries: 0, reservedBytes: 0, ...input };
  for (const [key, cap] of Object.entries(CAPS)) {
    requireArchive(integer(limits[key], 1) && limits[key] <= cap, 'limits');
  }
  requireArchive(integer(limits.reservedEntries) && limits.reservedEntries < limits.maxEntries,
    'limits');
  requireArchive(integer(limits.reservedBytes) && limits.reservedBytes < Math.min(limits.maxTotalBytes, limits.maxUploadBytes), 'limits');
  return Object.freeze(limits);
}

function chunkPath(table, ordinal) {
  requireArchive(Object.hasOwn(DESCRIPTORS, table) && integer(ordinal, 1) && ordinal <= CAPS.maxEntries, 'chunk_path');
  return `sensor-authority/${table}/${String(ordinal).padStart(4, '0')}.ndjson`;
}

function createArchiveBudget(limits) {
  let entries = limits.reservedEntries;
  let bytes = limits.reservedBytes;
  return {
    addEntry() {
      entries += 1;
      requireArchive(entries <= limits.maxEntries, 'entry_quota');
    },
    addBytes(size) {
      requireArchive(integer(size), 'byte_quota');
      bytes += size;
      requireArchive(bytes <= Math.min(limits.maxTotalBytes, limits.maxUploadBytes), 'byte_quota');
    }
  };
}

module.exports = { TABLES, DESCRIPTORS, COMPANION_PATH, MANIFEST_PATH, CLASSES,
  HEX, UUID, ERROR_CATEGORIES, archiveError, requireArchive, classifyArchiveFailure,
  isReadOnlySnapshot, exact, integer, normalizeLimits, chunkPath, createArchiveBudget };
