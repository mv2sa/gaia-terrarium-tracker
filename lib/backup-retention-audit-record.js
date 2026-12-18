'use strict';

const { retentionError, canonicalJson } = require('./backup-retention-preview');

const AUDIT_VERSION = 1;
const MAX_AUDIT_RECORDS = 200;
const MAX_AUDIT_BYTES = 4 * 1024 * 1024;
const SAFE_STATUS = new Set(['in_progress', 'applied', 'noop', 'partial_failure', 'failed']);
const SAFE_CODE_RE = /^[A-Z][A-Z0-9_]{0,79}$/;

function sanitizePointEntry(point, kind) {
  const base = {
    point_id: typeof point?.point_id === 'string' ? point.point_id : '',
    category: point?.category === 'raw_camera_media' ? 'raw_camera_media' : 'application_archives',
    source_kind: typeof point?.source_kind === 'string' ? point.source_kind : null,
    sha256: typeof point?.sha256 === 'string' ? point.sha256 : null,
    manifest_sha256: typeof point?.manifest_sha256 === 'string' ? point.manifest_sha256 : null
  };
  if (kind === 'planned') return base;
  if (kind === 'deleted') {
    return {
      ...base,
      reclaimed_bytes: Number.isSafeInteger(point?.reclaimed_bytes) && point.reclaimed_bytes >= 0 ? point.reclaimed_bytes : 0,
      ...(Number.isSafeInteger(point?.preserved_shared_links) ? { preserved_shared_links: point.preserved_shared_links } : {}),
      ...(point?.sync_uncertain === true ? { sync_uncertain: true } : {})
    };
  }
  if (kind === 'failed') {
    const code = typeof point?.error_code === 'string' && SAFE_CODE_RE.test(point.error_code)
      ? point.error_code : 'BACKUP_RETENTION_APPLY_UNAVAILABLE';
    return {
      ...base,
      error_code: code,
      ...(typeof point?.receipt_unlinked === 'boolean' ? { receipt_unlinked: point.receipt_unlinked } : {}),
      ...(typeof point?.archive_unlinked === 'boolean' ? { archive_unlinked: point.archive_unlinked } : {}),
      ...(Number.isSafeInteger(point?.reclaimed_bytes) && point.reclaimed_bytes >= 0
        ? { reclaimed_bytes: point.reclaimed_bytes } : {}),
      ...(typeof point?.retired === 'boolean' ? { retired: point.retired } : {}),
      ...(Number.isSafeInteger(point?.files_unlinked) && point.files_unlinked >= 0
        ? { files_unlinked: point.files_unlinked } : {}),
      ...(point?.mutation_uncertain === true ? { mutation_uncertain: true } : {})
    };
  }
  return {
    ...base,
    reasons: Array.isArray(point?.reasons) ? point.reasons.filter(v => typeof v === 'string') : []
  };
}

function sanitizeScopeEntry(scope) {
  return {
    category: scope?.category === 'raw_camera_media' ? 'raw_camera_media' : 'application_archives',
    scope_id: typeof scope?.scope_id === 'string' ? scope.scope_id : '',
    destination_id: typeof scope?.destination_id === 'string' ? scope.destination_id : null,
    status: typeof scope?.status === 'string' ? scope.status : 'failed',
    surviving_verified: Number.isSafeInteger(scope?.surviving_verified) ? scope.surviving_verified : 0,
    reclaimed_bytes: Number.isSafeInteger(scope?.reclaimed_bytes) ? scope.reclaimed_bytes : 0,
    preserved_shared_links: Number.isSafeInteger(scope?.preserved_shared_links) ? scope.preserved_shared_links : 0,
    pending_point: scope?.pending_point ? sanitizePointEntry(scope.pending_point, 'planned') : null,
    planned_candidates: (scope?.planned_candidates || []).map(p => sanitizePointEntry(p, 'planned')),
    deleted_points: (scope?.deleted_points || []).map(p => sanitizePointEntry(p, 'deleted')),
    preserved_points: (scope?.preserved_points || []).map(p => sanitizePointEntry(p, 'preserved')),
    failed_points: (scope?.failed_points || []).map(p => sanitizePointEntry(p, 'failed'))
  };
}

function sanitizeRunLockIdentity(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  if (typeof value.dev !== 'string' || !/^\d+$/.test(value.dev) ||
      typeof value.ino !== 'string' || !/^\d+$/.test(value.ino)) return null;
  return { dev: value.dev, ino: value.ino };
}

function sanitizeAuditRecord(record) {
  const status = SAFE_STATUS.has(record?.status) ? record.status : 'failed';
  const errorCode = typeof record?.error_code === 'string' && SAFE_CODE_RE.test(record.error_code)
    ? record.error_code : null;
  const runLockIdentity = sanitizeRunLockIdentity(record?.run_lock_identity);
  const p = record?.policy || {};
  const t = record?.totals || {};
  return {
    apply_id: typeof record?.apply_id === 'string' ? record.apply_id : '',
    status,
    error_code: errorCode,
    started_at: typeof record?.started_at === 'string' ? record.started_at : null,
    completed_at: typeof record?.completed_at === 'string' ? record.completed_at : null,
    preview_digest: typeof record?.preview_digest === 'string' ? record.preview_digest : '',
    actor_id: typeof record?.actor_id === 'string' ? record.actor_id : null,
    interface_kind: record?.interface_kind === 'cli' ? 'cli' : 'http',
    ...(runLockIdentity ? { run_lock_identity: runLockIdentity } : {}),
    ...(typeof record?.reconciled_at === 'string' ? { reconciled_at: record.reconciled_at } : {}),
    ...(typeof record?.reconciled_by === 'string' ? { reconciled_by: record.reconciled_by } : {}),
    ...(record?.reconciled_via === 'cli' || record?.reconciled_via === 'http'
      ? { reconciled_via: record.reconciled_via } : {}),
    policy: {
      keep_last: p.keep_last ?? null,
      keep_days: p.keep_days ?? null,
      older_than_iso: p.older_than_iso ?? null,
      resolved_cutoff_iso: p.resolved_cutoff_iso ?? null
    },
    totals: {
      scopes_applied: Number.isSafeInteger(t.scopes_applied) ? t.scopes_applied : 0,
      deleted_points: Number.isSafeInteger(t.deleted_points) ? t.deleted_points : 0,
      preserved_points: Number.isSafeInteger(t.preserved_points) ? t.preserved_points : 0,
      failed_points: Number.isSafeInteger(t.failed_points) ? t.failed_points : 0,
      reclaimed_bytes: Number.isSafeInteger(t.reclaimed_bytes) ? t.reclaimed_bytes : 0,
      surviving_verified: Number.isSafeInteger(t.surviving_verified) ? t.surviving_verified : 0,
      preserved_shared_links: Number.isSafeInteger(t.preserved_shared_links) ? t.preserved_shared_links : 0
    },
    scopes: (record?.scopes || []).map(sanitizeScopeEntry)
  };
}

function serializeBoundedLedger(rootIdentity, records, requiredApplyId) {
  const requiredSet = new Set(
    requiredApplyId instanceof Set ? requiredApplyId
      : (Array.isArray(requiredApplyId) ? requiredApplyId : (requiredApplyId ? [requiredApplyId] : []))
  );
  const envelopeOverhead = Buffer.byteLength(
    `${canonicalJson({ version: AUDIT_VERSION, root_identity: rootIdentity, records: [] })}\n`, 'utf8'
  );
  const serialized = records.map(rec => ({
    record: rec,
    bytes: Buffer.byteLength(canonicalJson(rec), 'utf8')
  }));
  const retained = [];
  let totalBytes = envelopeOverhead;
  const activeIndices = new Set();
  for (let i = 0; i < serialized.length; i++) {
    const rec = serialized[i].record;
    if (requiredSet.has(rec.apply_id) || rec.status === 'in_progress') activeIndices.add(i);
  }
  for (let i = 0; i < serialized.length; i++) {
    if (!activeIndices.has(i)) continue;
    const cost = serialized[i].bytes + (retained.length > 0 ? 1 : 0);
    if (retained.length >= MAX_AUDIT_RECORDS || totalBytes + cost > MAX_AUDIT_BYTES) {
      throw retentionError('BACKUP_RETENTION_AUDIT_UNAVAILABLE', 503);
    }
    retained.push({ index: i, record: serialized[i].record });
    totalBytes += cost;
  }
  for (let i = 0; i < serialized.length; i++) {
    if (activeIndices.has(i)) continue;
    if (retained.length >= MAX_AUDIT_RECORDS) break;
    const cost = serialized[i].bytes + (retained.length > 0 ? 1 : 0);
    if (totalBytes + cost > MAX_AUDIT_BYTES) continue;
    retained.push({ index: i, record: serialized[i].record });
    totalBytes += cost;
  }
  retained.sort((a, b) => a.index - b.index);
  const finalRecords = retained.map(item => item.record);
  const finalIds = new Set(finalRecords.map(rec => rec.apply_id));
  for (const reqId of requiredSet) {
    if (!finalIds.has(reqId)) throw retentionError('BACKUP_RETENTION_AUDIT_UNAVAILABLE', 503);
  }
  const payload = Buffer.from(
    `${canonicalJson({ version: AUDIT_VERSION, root_identity: rootIdentity, records: finalRecords })}\n`, 'utf8'
  );
  if (payload.length > MAX_AUDIT_BYTES) throw retentionError('BACKUP_RETENTION_AUDIT_UNAVAILABLE', 503);
  return payload;
}

function buildWorstCaseOutcomeRecord(intentRecord) {
  const maxCode = 'E'.repeat(80);
  const scopes = (intentRecord?.scopes || []).map(scope => {
    const worstFailed = (scope.planned_candidates || []).map(cand => ({
      ...cand,
      error_code: maxCode,
      receipt_unlinked: true,
      archive_unlinked: true,
      reclaimed_bytes: Number.MAX_SAFE_INTEGER,
      retired: true,
      files_unlinked: 999999,
      mutation_uncertain: true
    }));
    return {
      ...scope,
      status: 'partial_failure',
      reclaimed_bytes: Number.MAX_SAFE_INTEGER,
      preserved_shared_links: 999999,
      deleted_points: [],
      failed_points: worstFailed
    };
  });
  return sanitizeAuditRecord({
    ...intentRecord,
    status: 'partial_failure',
    error_code: maxCode,
    completed_at: intentRecord?.started_at || '2026-01-01T00:00:00.000Z',
    totals: {
      scopes_applied: scopes.length,
      deleted_points: 999999,
      preserved_points: 999999,
      failed_points: 999999,
      reclaimed_bytes: Number.MAX_SAFE_INTEGER,
      surviving_verified: 999999,
      preserved_shared_links: 999999
    },
    scopes
  });
}

module.exports = Object.freeze({
  AUDIT_VERSION,
  MAX_AUDIT_RECORDS,
  MAX_AUDIT_BYTES,
  sanitizeAuditRecord,
  serializeBoundedLedger,
  buildWorstCaseOutcomeRecord
});
