'use strict';

const crypto = require('node:crypto');
const { types } = require('node:util');
const { validMembership } = require('./backup-archive-coverage');

const PREVIEW_CONTRACT_VERSION = 1;
const MAX_PREVIEW_AGE_MS = 24 * 60 * 60 * 1000;
const DIGEST_RE = /^[0-9a-f]{64}$/;
const RETENTION_CATEGORIES = Object.freeze(['application_archives', 'raw_camera_media']);
const PROTECTION_REASONS = Object.freeze({
  LATEST_VERIFIED: 'latest_verified', PINNED: 'pinned', ACTIVE_RESTORE_ANCHOR: 'active_restore_anchor',
  WITHIN_KEEP_COUNT: 'within_keep_count', WITHIN_CUTOFF: 'within_cutoff',
  FAIL_CLOSED_UNVERIFIED: 'fail_closed_unverified'
});
const RETENTION_ERROR_COPY = Object.freeze({
  BACKUP_RETENTION_AUTHORITY_REQUIRED: 'A current Owner session is required.',
  BACKUP_RETENTION_RESTORED_READ_ONLY: 'Retention deletion is unavailable in restored read-only mode.',
  BACKUP_RETENTION_INVALID_POLICY: 'The retention preview policy is invalid.',
  BACKUP_RETENTION_INVALID_INPUT: 'The retention preview request is invalid.',
  BACKUP_RETENTION_CONFIRMATION_REQUIRED: 'An explicit preview digest confirmation is required.',
  BACKUP_RETENTION_PREVIEW_STALE: 'The retention preview digest no longer matches the current inventory.',
  BACKUP_RETENTION_SURVIVING_ARCHIVE_CORRUPT: 'A surviving protected archive failed full content verification.',
  BACKUP_RETENTION_ACTIVE_CONTENTION: 'Retention apply is blocked by an active backup, delivery, or restore operation.',
  BACKUP_RETENTION_LOCK_HELD: 'A backup destination retention lock is already held.',
  BACKUP_RETENTION_SCOPE_FAIL_CLOSED: 'Retention apply cannot proceed while a selected scope is fail-closed.',
  BACKUP_RETENTION_DISK_FULL: 'Retention apply failed due to insufficient storage space.',
  BACKUP_RETENTION_AUDIT_UNAVAILABLE: 'The retention audit log is unavailable.',
  BACKUP_RETENTION_APPLY_INTERRUPTED: 'A previous retention apply was interrupted and has been reconciled.',
  BACKUP_RETENTION_APPLY_PARTIAL: 'Retention apply stopped after an error with partial deletions.',
  BACKUP_RETENTION_APPLY_UNAVAILABLE: 'Retention apply could not be completed.',
  BACKUP_RETENTION_PREVIEW_UNAVAILABLE: 'The retention preview could not be completed.'
});

function retentionError(code, status = 503) {
  return Object.assign(new Error(RETENTION_ERROR_COPY[code]), { code, status });
}

function validObject(value, keys) {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value) && !types.isProxy(value) &&
    Reflect.ownKeys(value).every(key => typeof key === 'string' && keys.includes(key) &&
      Object.hasOwn(Object.getOwnPropertyDescriptor(value, key), 'value')));
}

function validateRetentionPolicy(policy, nowMs) {
  if (!Number.isSafeInteger(nowMs) || nowMs < 0 || nowMs > 8640000000000000) {
    throw retentionError('BACKUP_RETENTION_PREVIEW_UNAVAILABLE');
  }
  const invalid = () => { throw retentionError('BACKUP_RETENTION_INVALID_POLICY', 400); };
  if (!validObject(policy, ['keep_last', 'keep_days', 'older_than_iso'])) invalid();
  const keep_last = policy.keep_last ?? null, keep_days = policy.keep_days ?? null;
  const older_than_iso = policy.older_than_iso ?? null;
  if (keep_last === null && keep_days === null && older_than_iso === null) invalid();
  if (keep_days !== null && older_than_iso !== null) invalid();
  if (keep_last !== null && (!Number.isSafeInteger(keep_last) || keep_last < 1 || keep_last > 10000)) invalid();
  if (keep_days !== null && (!Number.isSafeInteger(keep_days) || keep_days < 1 || keep_days > 36500)) invalid();
  let resolved_cutoff_ms = null, resolved_cutoff_iso = null;
  if (keep_days !== null) {
    resolved_cutoff_ms = nowMs - keep_days * 86400000;
    if (resolved_cutoff_ms < 0) invalid();
    resolved_cutoff_iso = new Date(resolved_cutoff_ms).toISOString();
  } else if (older_than_iso !== null) {
    if (typeof older_than_iso !== 'string') invalid();
    resolved_cutoff_ms = Date.parse(older_than_iso);
    if (!Number.isFinite(resolved_cutoff_ms) || resolved_cutoff_ms > nowMs ||
        new Date(resolved_cutoff_ms).toISOString() !== older_than_iso) invalid();
    resolved_cutoff_iso = older_than_iso;
  }
  return Object.freeze({ keep_last, keep_days, older_than_iso, resolved_cutoff_iso, resolved_cutoff_ms });
}

function validateList(value, { fallback, min, max, pattern, allowed }) {
  if (value === undefined) return fallback;
  if (!Array.isArray(value) || types.isProxy(value) || value.length < min || value.length > max ||
      new Set(value).size !== value.length ||
      value.some(item => typeof item !== 'string' || (pattern && !pattern.test(item)) ||
        (allowed && !allowed.includes(item)))) throw retentionError('BACKUP_RETENTION_INVALID_INPUT', 400);
  return Object.freeze([...value]);
}

function validatePreviewRequest(input, nowMs) {
  if (!validObject(input, ['policy', 'categories', 'destination_ids', 'pinned_point_ids', 'active_restore_anchors'])) {
    throw retentionError('BACKUP_RETENTION_INVALID_INPUT', 400);
  }
  const policy = validateRetentionPolicy(input.policy, nowMs);
  const categories = validateList(input.categories, { fallback: Object.freeze([...RETENTION_CATEGORIES]),
    min: 1, max: 2, allowed: RETENTION_CATEGORIES });
  const destination_ids = validateList(input.destination_ids, { fallback: null, min: 1, max: 16,
    pattern: /^[A-Za-z0-9_-]{1,64}$/ });
  const idOptions = { fallback: Object.freeze([]), min: 0, max: 512, pattern: /^[A-Za-z0-9._:-]{1,128}$/ };
  const pinned_point_ids = validateList(input.pinned_point_ids, idOptions);
  const active_restore_anchors = validateList(input.active_restore_anchors, idOptions);
  return Object.freeze({ policy, categories, destination_ids, pinned_point_ids, active_restore_anchors });
}

function validateApplyPolicy(policy, nowMs) {
  if (!validObject(policy, ['keep_last', 'keep_days', 'older_than_iso', 'resolved_cutoff_iso'])) {
    throw retentionError('BACKUP_RETENTION_INVALID_POLICY', 400);
  }
  const base = validateRetentionPolicy({
    keep_last: policy.keep_last, keep_days: policy.keep_days, older_than_iso: policy.older_than_iso
  }, nowMs);
  const supplied = policy.resolved_cutoff_iso;
  if (supplied === undefined || supplied === null) {
    if (base.keep_days !== null) throw retentionError('BACKUP_RETENTION_INVALID_POLICY', 400);
    return base;
  }
  if (typeof supplied !== 'string') throw retentionError('BACKUP_RETENTION_INVALID_POLICY', 400);
  if (base.older_than_iso !== null) {
    if (supplied !== base.older_than_iso) throw retentionError('BACKUP_RETENTION_INVALID_POLICY', 400);
    return base;
  }
  if (base.keep_days === null) throw retentionError('BACKUP_RETENTION_INVALID_POLICY', 400);
  const ms = Date.parse(supplied);
  if (!Number.isFinite(ms) || ms < 0 || new Date(ms).toISOString() !== supplied || ms > base.resolved_cutoff_ms) {
    throw retentionError('BACKUP_RETENTION_INVALID_POLICY', 400);
  }
  if (base.resolved_cutoff_ms - ms > MAX_PREVIEW_AGE_MS) {
    throw retentionError('BACKUP_RETENTION_PREVIEW_STALE', 409);
  }
  return Object.freeze({ ...base, resolved_cutoff_iso: supplied, resolved_cutoff_ms: ms });
}

function validateApplyRequest(input, nowMs) {
  if (!validObject(input, ['policy', 'confirm_preview_digest', 'categories', 'destination_ids',
    'pinned_point_ids', 'active_restore_anchors'])) {
    throw retentionError('BACKUP_RETENTION_INVALID_INPUT', 400);
  }
  if (typeof input.confirm_preview_digest !== 'string' || !DIGEST_RE.test(input.confirm_preview_digest)) {
    throw retentionError('BACKUP_RETENTION_CONFIRMATION_REQUIRED', 400);
  }
  const policy = validateApplyPolicy(input.policy, nowMs);
  const categories = validateList(input.categories, { fallback: Object.freeze([...RETENTION_CATEGORIES]),
    min: 1, max: 2, allowed: RETENTION_CATEGORIES });
  const destination_ids = validateList(input.destination_ids, { fallback: null, min: 1, max: 16,
    pattern: /^[A-Za-z0-9_-]{1,64}$/ });
  const idOptions = { fallback: Object.freeze([]), min: 0, max: 512, pattern: /^[A-Za-z0-9._:-]{1,128}$/ };
  const pinned_point_ids = validateList(input.pinned_point_ids, idOptions);
  const active_restore_anchors = validateList(input.active_restore_anchors, idOptions);
  return Object.freeze({
    confirm_preview_digest: input.confirm_preview_digest,
    previewRequest: Object.freeze({ policy, categories, destination_ids, pinned_point_ids, active_restore_anchors })
  });
}

function computeCameraPrunePlanSha256(cameraScope, cryptoImpl = crypto) {
  const payload = {
    candidates: [...(cameraScope?.candidates || [])]
      .map(point => ({ manifest_sha256: point.manifest_sha256, run_id: point.point_id }))
      .sort((a, b) => compareAscii(a.run_id, b.run_id)),
    protected: [...(cameraScope?.protected_points || [])]
      .map(point => ({ manifest_sha256: point.manifest_sha256, run_id: point.point_id }))
      .sort((a, b) => compareAscii(a.run_id, b.run_id)),
    version: 1
  };
  return cryptoImpl.createHash('sha256').update(`${canonicalJson(payload)}\n`).digest('hex');
}

function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(item => canonicalJson(item) ?? 'null').join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().filter(key => value[key] !== undefined)
      .map(key => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

function computePreviewDigest(payload, cryptoImpl = crypto) {
  return cryptoImpl.createHash('sha256').update(canonicalJson(payload)).digest('hex');
}

function freezeDeep(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.values(value).forEach(freezeDeep);
    Object.freeze(value);
  }
  return value;
}

function validPoint(point) {
  return Boolean(point && typeof point.point_id === 'string' && point.point_id &&
    Number.isSafeInteger(point.timestamp_ms) && point.timestamp_ms >= 0 && point.timestamp_ms <= 8640000000000000 &&
    Number.isSafeInteger(point.measured_bytes) && point.measured_bytes >= 0 &&
    typeof point.timestamp_iso === 'string' && Number.isFinite(Date.parse(point.timestamp_iso)) &&
    Date.parse(point.timestamp_iso) === point.timestamp_ms &&
    new Date(point.timestamp_ms).toISOString() === point.timestamp_iso);
}

function matchesSet(point, set) {
  return [point.point_id, point.sha256, point.manifest_sha256, point.source_job_id, point.cycle_id]
    .some(value => value && set.has(value));
}

function compareAscii(a, b) {
  const x = String(a ?? ''), y = String(b ?? '');
  return x < y ? -1 : x > y ? 1 : 0;
}

function parseBigIntField(value) {
  if (typeof value === 'bigint' && value >= 0n) return value;
  if (Number.isSafeInteger(value) && value >= 0) return BigInt(value);
  if (typeof value === 'string' && /^(?:0|[1-9]\d*)$/.test(value)) return BigInt(value);
  return 0n;
}

function compareBigInt(a, b) {
  const left = parseBigIntField(a), right = parseBigIntField(b);
  return left < right ? -1 : left > right ? 1 : 0;
}

function checkedSum(a, b) {
  const sum = a + b;
  if (!Number.isSafeInteger(b) || b < 0 || !Number.isSafeInteger(sum)) {
    throw retentionError('BACKUP_RETENTION_PREVIEW_UNAVAILABLE');
  }
  return sum;
}

function accountCandidates(scope, protectedPoints, candidates) {
  if (scope.byte_accounting_mode === 'hardlink_exclusive_inodes' && !scope.inode_sizes && candidates.length) {
    throw retentionError('BACKUP_RETENTION_PREVIEW_UNAVAILABLE');
  }
  if (scope.byte_accounting_mode !== 'hardlink_exclusive_inodes' || !scope.inode_sizes) {
    return candidates.reduce((sum, point) => { point.exclusive_bytes = point.measured_bytes; return checkedSum(sum, point.measured_bytes); }, 0);
  }
  const protectedInodes = new Set(protectedPoints.flatMap(point => point.inode_keys || []));
  const refs = new Map();
  for (const point of candidates) for (const key of new Set(point.inode_keys || [])) refs.set(key, (refs.get(key) || 0) + 1);
  const size = key => {
    const bytes = scope.inode_sizes instanceof Map ? scope.inode_sizes.get(key) : scope.inode_sizes[key];
    if (!Number.isSafeInteger(bytes) || bytes < 0) throw retentionError('BACKUP_RETENTION_PREVIEW_UNAVAILABLE');
    return bytes;
  };
  for (const key of refs.keys()) size(key);
  for (const point of candidates) {
    point.exclusive_bytes = [...new Set(point.inode_keys || [])].reduce((sum, key) =>
      checkedSum(sum, !protectedInodes.has(key) && refs.get(key) === 1 ? size(key) : 0), 0);
  }
  return [...refs.keys()].reduce((sum, key) => checkedSum(sum, protectedInodes.has(key) ? 0 : size(key)), 0);
}

function publicPoint(point) {
  return { point_id: point.point_id, category: point.category, source_kind: point.source_kind || null,
    timestamp_iso: point.timestamp_iso, measured_bytes: point.measured_bytes, sha256: point.sha256 ?? null,
    manifest_sha256: point.manifest_sha256 ?? null };
}

// The local index only knows the producer's selection, bound to the exact
// published receipt. Missing evidence cannot prove that a survivor covers it.
function archiveCoverage(scope, candidates, protectedPoints) {
  if (scope.category !== 'application_archives' || !candidates.length) return {};
  let incomplete = false;
  const evidence = [];
  function membership(points) {
    const animals = new Set(), references = new Set();
    for (const point of points) {
      const { terrarium_ids, reference_ids = [] } = point;
      if (!validMembership({ terrarium_ids, reference_ids })) {
        incomplete = true;
        continue;
      }
      evidence.push([point.source_kind, point.point_id, terrarium_ids, reference_ids]);
      for (const id of terrarium_ids) animals.add(id);
      for (const id of reference_ids) references.add(id);
    }
    return { animals, references };
  }
  const retained = membership(protectedPoints), removing = membership(candidates);
  const missing = key => [...removing[key]].filter(id => !retained[key].has(id)).sort(compareAscii);
  return { coverage: { losing_terrarium_ids: missing('animals'), losing_reference_ids: missing('references'), incomplete,
    membership_digest: computePreviewDigest(evidence) } };
}

function evaluateScope(scope, request) {
  const unverified = [...(scope.unverified_entries || [])];
  const points = [];
  for (const point of scope.points || []) {
    if (validPoint(point)) points.push(point);
    else unverified.push({ id: typeof point?.point_id === 'string' ? point.point_id : '', reason: 'invalid_point_metadata' });
  }
  points.sort((a, b) => (scope.category === 'raw_camera_media' ?
    (b.published_seq || 0) - (a.published_seq || 0) ||
      compareBigInt(b.published_ns, a.published_ns) || compareBigInt(b.inventory_ns, a.inventory_ns) : 0) ||
    b.timestamp_ms - a.timestamp_ms || compareAscii(b.point_id, a.point_id));
  unverified.sort((a, b) => compareAscii(a.id, b.id) || compareAscii(a.leaf, b.leaf) || compareAscii(a.reason, b.reason));
  let failure = null;
  if (!['ok', 'empty', 'not_configured'].includes(scope.status)) failure = scope.fail_closed_reason || scope.status;
  else if (scope.required_latest_point_id && !points.some(point => point.point_id === scope.required_latest_point_id)) failure = 'unverified_latest';
  else if (unverified.length) failure = scope.fail_closed_reason || 'corrupt_inventory';
  const pinned = new Set([...request.pinned_point_ids, ...(scope.pinned_ids || [])]);
  const anchors = new Set([...request.active_restore_anchors, ...(scope.active_anchors || [])]);
  const protectedPoints = [], candidates = [];
  for (const [index, point] of points.entries()) {
    const reasons = [];
    if (index === 0 || point.point_id === scope.required_latest_point_id) reasons.push(PROTECTION_REASONS.LATEST_VERIFIED);
    if (matchesSet(point, pinned)) reasons.push(PROTECTION_REASONS.PINNED);
    if (matchesSet(point, anchors)) reasons.push(PROTECTION_REASONS.ACTIVE_RESTORE_ANCHOR);
    if (failure) reasons.push(PROTECTION_REASONS.FAIL_CLOSED_UNVERIFIED);
    else {
      if (request.policy.keep_last !== null && index < request.policy.keep_last) reasons.push(PROTECTION_REASONS.WITHIN_KEEP_COUNT);
      if (request.policy.resolved_cutoff_ms !== null && point.timestamp_ms >= request.policy.resolved_cutoff_ms) reasons.push(PROTECTION_REASONS.WITHIN_CUTOFF);
    }
    if (reasons.length) protectedPoints.push({ ...point, protection_reasons: reasons });
    else candidates.push({ ...point, reason: request.policy.keep_last !== null ?
      (request.policy.resolved_cutoff_ms !== null ? 'exceeds_keep_count_and_older_than_cutoff' : 'exceeds_keep_count') : 'older_than_cutoff' });
  }
  const bytes = failure ? 0 : accountCandidates(scope, protectedPoints, candidates);
  return { category: scope.category, scope_id: scope.scope_id, destination_id: scope.destination_id ?? null,
    ...archiveCoverage(scope, candidates, protectedPoints),
    destination_label: scope.destination_label || null,
    verification_mode: scope.verification_mode || 'receipt_metadata_only',
    restore_anchors_inspected: Boolean(scope.restore_anchors_inspected),
    status: failure || (points.length ? 'ok' : scope.status === 'not_configured' ? 'not_configured' : 'empty'),
    fail_closed_reason: failure, byte_accounting_mode: scope.byte_accounting_mode || 'exact_file_size',
    protected_points: protectedPoints.map(point => ({ ...publicPoint(point), protection_reasons: point.protection_reasons })),
    candidates: candidates.map(point => ({ ...publicPoint(point), exclusive_bytes: point.exclusive_bytes, reason: point.reason })),
    unverified_entries: unverified, reclaimable_bytes_estimate: bytes };
}

function evaluateRetentionPreview({ request, scopes = [], nowMs = Date.now(), crypto: cryptoImpl = crypto }) {
  if (!validObject(request, ['policy', 'categories', 'destination_ids', 'pinned_point_ids', 'active_restore_anchors'])) {
    throw retentionError('BACKUP_RETENTION_INVALID_INPUT', 400);
  }
  const policy = request?.policy;
  const normalizedPolicy = validObject(policy, ['keep_last', 'keep_days', 'older_than_iso', 'resolved_cutoff_iso', 'resolved_cutoff_ms']) &&
    Object.hasOwn(policy, 'resolved_cutoff_iso') && Object.hasOwn(policy, 'resolved_cutoff_ms');
  const rawPolicy = normalizedPolicy ?
    { keep_last: policy.keep_last, keep_days: policy.keep_days, older_than_iso: policy.older_than_iso } : policy;
  const validated = validatePreviewRequest({ ...request, policy: rawPolicy,
    destination_ids: request?.destination_ids === null ? undefined : request?.destination_ids }, nowMs);
  let effectivePolicy = validated.policy;
  if (normalizedPolicy && validated.policy.keep_days !== null && typeof policy.resolved_cutoff_iso === 'string' &&
      Number.isSafeInteger(policy.resolved_cutoff_ms) && policy.resolved_cutoff_ms >= 0 &&
      policy.resolved_cutoff_ms <= validated.policy.resolved_cutoff_ms &&
      new Date(policy.resolved_cutoff_ms).toISOString() === policy.resolved_cutoff_iso) {
    effectivePolicy = Object.freeze({
      ...validated.policy,
      resolved_cutoff_iso: policy.resolved_cutoff_iso,
      resolved_cutoff_ms: policy.resolved_cutoff_ms
    });
  }
  const normalized = effectivePolicy === validated.policy ? validated : Object.freeze({ ...validated, policy: effectivePolicy });
  const evaluated = [...scopes].sort((a, b) => compareAscii(a.category, b.category) ||
    compareAscii(a.scope_id, b.scope_id)).map(scope => evaluateScope(scope, normalized));
  const totals = evaluated.reduce((sum, scope) => {
    sum.verified_points += scope.protected_points.length + scope.candidates.length;
    sum.protected_points += scope.protected_points.length;
    sum.candidate_points += scope.candidates.length;
    sum.unverified_entries += scope.unverified_entries.length;
    sum.reclaimable_bytes_estimate = checkedSum(sum.reclaimable_bytes_estimate, scope.reclaimable_bytes_estimate);
    if (scope.fail_closed_reason) sum.scopes_fail_closed++;
    return sum;
  }, { scopes_inspected: evaluated.length, scopes_fail_closed: 0, verified_points: 0, protected_points: 0,
    candidate_points: 0, unverified_entries: 0, reclaimable_bytes_estimate: 0 });
  const status = evaluated.length && evaluated.every(scope => scope.status === 'not_configured') ? 'not_configured' :
    totals.scopes_fail_closed === evaluated.length && evaluated.length ? 'fail_closed' :
      totals.scopes_fail_closed ? 'partial_fail_closed' : totals.verified_points ? 'ok' : 'empty';
  const { keep_last, keep_days, older_than_iso, resolved_cutoff_iso } = normalized.policy;
  const payload = { contract_version: 1, read_only: true, apply_supported: false, automatic_deletion_enabled: false,
    policy: { keep_last, keep_days, older_than_iso, resolved_cutoff_iso }, status, totals, scopes: evaluated };
  return freezeDeep({ ...payload, generated_at: new Date(nowMs).toISOString(), preview_digest: computePreviewDigest(payload, cryptoImpl) });
}

module.exports = { PREVIEW_CONTRACT_VERSION, RETENTION_CATEGORIES, PROTECTION_REASONS,
  RETENTION_ERROR_COPY, retentionError, matchesSet, validateRetentionPolicy, validatePreviewRequest, validateApplyPolicy,
  validateApplyRequest, canonicalJson, computePreviewDigest, computeCameraPrunePlanSha256, evaluateRetentionPreview };
