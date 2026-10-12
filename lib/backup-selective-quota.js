'use strict';

// Cohesive quota primitives for the selective-v2 export (Project Blue Whale BW-03). Extracted from
// lib/backup-selective-export.js so the exporter stays under the file-size soft cap and the quota
// arithmetic/sanitization lives in one reviewable place.
//
// Two responsibilities:
//   - resolve the effective per-file / aggregate byte budgets (production constants by default;
//     ports.quotaRules injects deliberately tiny overrides in tests so the streaming interrupt and
//     post-write archive-cap paths can be proven without fabricating multi-megabyte fixtures).
//   - build the single BACKUP_V2_LIMIT_EXCEEDED error shape, sanitizing category/terrarium totals
//     down to the selected IDs only so no unselected ID, host path, or private value can leak.

const {
  MAX_FILE_BYTES,
  MAX_TOTAL_BYTES
} = require('./backup-manifest-v2-validation');
const { MAX_BACKUP_UPLOAD_BYTES } = require('./backup-upload-limit');

const BACKUP_V2_LIMIT_EXCEEDED = 'BACKUP_V2_LIMIT_EXCEEDED';

function resolveQuotaLimits(ports = {}) {
  const rules = ports.quotaRules || {};
  const maxFileBytes = Number.isInteger(rules.maxFileBytes) && rules.maxFileBytes > 0
    ? rules.maxFileBytes
    : MAX_FILE_BYTES;
  const maxTotalBytes = Number.isInteger(rules.maxTotalBytes) && rules.maxTotalBytes > 0
    ? rules.maxTotalBytes
    : MAX_TOTAL_BYTES;
  // The archive/upload cap is a fixed production constant (512 MiB). It is only overridable through
  // the test-only ports.quotaRules injection so the post-write archive-size boundary can be proven
  // with a real ZIP instead of a fabricated >512 MiB fixture. There is no HTTP/request override.
  const maxArchiveBytes = Number.isInteger(rules.maxArchiveBytes) && rules.maxArchiveBytes > 0
    ? rules.maxArchiveBytes
    : MAX_BACKUP_UPLOAD_BYTES;
  return { maxFileBytes, maxTotalBytes, maxArchiveBytes };
}

function makeQuotaError(limitType, details = {}, canonicalSelection = {}) {
  const err = new Error(`Backup quota exceeded: ${limitType}`);
  err.code = BACKUP_V2_LIMIT_EXCEEDED;
  err.limit = limitType;
  err.total_bytes = details.total_bytes || 0;
  err.totalBytes = err.total_bytes;

  const allowedCats = new Set(canonicalSelection.categories || []);
  const allowedTids = new Set(canonicalSelection.terrariums || []);

  const sanitizedCats = {};
  for (const [k, v] of Object.entries(details.category_totals || {})) {
    if (allowedCats.has(k)) sanitizedCats[k] = v;
  }
  const sanitizedTids = {};
  for (const [k, v] of Object.entries(details.terrarium_totals || {})) {
    if (allowedTids.has(k)) sanitizedTids[k] = v;
  }

  err.category_totals = sanitizedCats;
  err.categoryTotals = sanitizedCats;
  err.terrarium_totals = sanitizedTids;
  err.terrariumTotals = sanitizedTids;
  // The public export-job error surface (routes/backup.js backupExportJobFailure) reads
  // `err.details`, and combineExportFailures() wraps the primary failure in an AggregateError whose
  // `.cause` is the classified primary. Without `details` here the real quota breakdown was lost
  // and the route serialized zeros. Populate it with the SAME already-sanitized (selected-only)
  // maps, never raw source paths or private values. The direct aliases above stay for compatibility
  // with existing unit tests and callers that read err.categoryTotals/err.terrariumTotals.
  err.details = {
    total_bytes: err.total_bytes,
    category_totals: sanitizedCats,
    terrarium_totals: sanitizedTids
  };
  if (details.path) err.path = details.path;
  if (details.size !== undefined) err.size = details.size;
  if (details.entriesTotal !== undefined) err.entriesTotal = details.entriesTotal;
  if (details.archive_bytes !== undefined) {
    err.archive_bytes = details.archive_bytes;
    err.details.archive_bytes = details.archive_bytes;
  }
  return err;
}

// The archive produced by an export must itself be uploadable by a restore in THIS build, otherwise
// the operator gets a download that every restore path rejects at the multipart layer. After the
// ZIP has been fully written (its compressed size is only knowable then), reject with the same
// BACKUP_V2_LIMIT_EXCEEDED class, limit `archive_size`, so the job surfaces a structured limit
// failure rather than a generic write error. `total_bytes` remains the actual UNCOMPRESSED captured
// total (the UI labels it as uncompressed); the actual compressed size is carried separately as
// `archive_bytes`.
function assertArchiveWithinUploadLimit({ writtenSize, runningTotalBytes, categoryTotals, terrariumTotals, canonicalSelection, uploadLimitBytes = MAX_BACKUP_UPLOAD_BYTES }) {
  if (!Number.isSafeInteger(writtenSize) || writtenSize <= uploadLimitBytes) return;
  throw makeQuotaError('archive_size', {
    total_bytes: runningTotalBytes,
    archive_bytes: writtenSize,
    category_totals: categoryTotals,
    terrarium_totals: terrariumTotals
  }, canonicalSelection);
}

module.exports = {
  BACKUP_V2_LIMIT_EXCEEDED,
  resolveQuotaLimits,
  makeQuotaError,
  assertArchiveWithinUploadLimit
};
