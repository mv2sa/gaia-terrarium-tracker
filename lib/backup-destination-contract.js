'use strict';

const { types } = require('node:util');
const { MAX_BACKUP_UPLOAD_BYTES } = require('./backup-upload-limit');
const { MAX_RECEIPT_BYTES } = require('./backup-destination-publication');
const { mountFingerprint } = require('./backup-destination-config');

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const SHA256 = /^[0-9a-f]{64}$/;
const RISK_CONDITIONS = Object.freeze(['same-filesystem', 'different-filesystem-unverified', 'unknown']);
const ERROR_COPY = Object.freeze({ BACKUP_DELIVERY_AUTHORITY_REQUIRED: 'A current Owner session is required.',
  BACKUP_DELIVERY_INVALID_INPUT: 'The backup delivery request is invalid.',
  BACKUP_DELIVERY_NOT_FOUND: 'The backup delivery attempt is unavailable.',
  BACKUP_DELIVERY_CONFLICT: 'The backup delivery request conflicts with an existing attempt.',
  BACKUP_DELIVERY_CONFIG_UNAVAILABLE: 'The registered destination is unavailable.',
  BACKUP_DELIVERY_CONFIG_STALE: 'The destination configuration changed. Review it and try again.',
  BACKUP_DELIVERY_SOURCE_UNAVAILABLE: 'The settled portable backup is unavailable.',
  BACKUP_DELIVERY_SOURCE_MISMATCH: 'The settled portable backup did not match its verified metadata.',
  BACKUP_DELIVERY_CAPACITY_INSUFFICIENT: 'The destination has demonstrably insufficient available space.',
  BACKUP_DELIVERY_DISK_FULL: 'The destination ran out of space while writing the backup.',
  BACKUP_DELIVERY_CANCELLED: 'The backup delivery was cancelled before publication.',
  BACKUP_DELIVERY_JOURNAL_UNAVAILABLE: 'Backup delivery evidence is unavailable; existing data is preserved.',
  BACKUP_DELIVERY_COMPLETION_UNCERTAIN: 'Publication may have completed. Reconcile this same attempt before retrying.',
  BACKUP_DELIVERY_RECONCILIATION_REQUIRED: 'This attempt requires same-attempt reconciliation.',
  BACKUP_DELIVERY_DESTINATION_UNAVAILABLE: 'The registered destination is unavailable.',
  BACKUP_DELIVERY_FILESYSTEM_UNSUPPORTED: 'The destination filesystem does not support verified publication.',
  BACKUP_DELIVERY_IO_FAILED: 'The backup delivery could not be completed.',
  BACKUP_DELIVERY_CLOSE_UNCERTAIN: 'A file or stream did not close cleanly; evidence is being preserved.',
  BACKUP_DELIVERY_OWNERSHIP_UNCERTAIN: 'Owned destination evidence could not be verified.',
  BACKUP_DELIVERY_READBACK_UNCERTAIN: 'Destination readback could not be verified.' });

function exactRecord(value, fields) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || types.isProxy(value)) return false;
  const keys = Reflect.ownKeys(value);
  if (keys.length !== fields.length || keys.some(key => typeof key !== 'string' || !fields.includes(key))) return false;
  return fields.every(field => {
    const descriptor = Object.getOwnPropertyDescriptor(value, field);
    return Boolean(descriptor && Object.hasOwn(descriptor, 'value') && descriptor.enumerable === true);
  });
}

function validBytes(value) { return Number.isSafeInteger(value) && value > 0 && value <= MAX_BACKUP_UPLOAD_BYTES; }
function validUuid(value) { return typeof value === 'string' && UUID.test(value); }
function validSha256(value) { return typeof value === 'string' && SHA256.test(value); }

function deliveryError(code, status = 503, uncertain = false) {
  return Object.assign(new Error(ERROR_COPY[code] || ERROR_COPY.BACKUP_DELIVERY_IO_FAILED), { code, status, uncertain });
}

function fixedErrorCode(error, safeCode = () => '') {
  const code = safeCode(error);
  return Object.hasOwn(ERROR_COPY, code) ? code : 'BACKUP_DELIVERY_IO_FAILED';
}

function parseCreationRequest(body) {
  const fields = ['destination_id', 'config_revision', 'source_job_id', 'sha256', 'bytes',
    'idempotency_key', 'risk_acknowledgement'];
  if (!exactRecord(body, fields) || typeof body.destination_id !== 'string' ||
      !/^[A-Za-z0-9_-]{1,64}$/.test(body.destination_id) || !validSha256(body.config_revision) ||
      !validUuid(body.source_job_id) || !validSha256(body.sha256) || !validBytes(body.bytes) ||
      !validUuid(body.idempotency_key) || !exactRecord(body.risk_acknowledgement, ['accepted', 'condition']) ||
      body.risk_acknowledgement.accepted !== true || !RISK_CONDITIONS.includes(body.risk_acknowledgement.condition)) {
    throw deliveryError('BACKUP_DELIVERY_INVALID_INPUT', 400);
  }
  return Object.freeze({ destinationId: body.destination_id, configRevision: body.config_revision,
    sourceJobId: body.source_job_id, sourceSha256: body.sha256, sourceBytes: body.bytes,
    idempotencyKey: body.idempotency_key, riskCondition: body.risk_acknowledgement.condition });
}

function parsePreviewQuery(query) {
  if (!query || typeof query !== 'object' || Array.isArray(query) || types.isProxy(query)) {
    throw deliveryError('BACKUP_DELIVERY_INVALID_INPUT', 400);
  }
  const keys = Reflect.ownKeys(query);
  if (keys.length === 0) return null;
  const fields = ['source_job_id', 'sha256', 'bytes'];
  if (keys.length !== fields.length || keys.some(key => typeof key !== 'string' || !fields.includes(key))) {
    throw deliveryError('BACKUP_DELIVERY_INVALID_INPUT', 400);
  }
  const values = {};
  for (const field of fields) {
    const descriptor = Object.getOwnPropertyDescriptor(query, field);
    if (!descriptor || !Object.hasOwn(descriptor, 'value') || typeof descriptor.value !== 'string') {
      throw deliveryError('BACKUP_DELIVERY_INVALID_INPUT', 400);
    }
    values[field] = descriptor.value;
  }
  if (!validUuid(values.source_job_id) || !validSha256(values.sha256) || !/^[1-9][0-9]*$/.test(values.bytes)) {
    throw deliveryError('BACKUP_DELIVERY_INVALID_INPUT', 400);
  }
  const bytes = Number(values.bytes);
  if (!validBytes(bytes) || String(bytes) !== values.bytes) throw deliveryError('BACKUP_DELIVERY_INVALID_INPUT', 400);
  return Object.freeze({ sourceJobId: values.source_job_id, sourceSha256: values.sha256, sourceBytes: bytes });
}

function requestFingerprint(request, crypto) {
  const binding = JSON.stringify({ destinationId: request.destinationId, configRevision: request.configRevision,
    sourceJobId: request.sourceJobId, sourceSha256: request.sourceSha256, sourceBytes: request.sourceBytes,
    idempotencyKey: request.idempotencyKey, riskAcknowledged: true, riskCondition: request.riskCondition });
  return crypto.createHash('sha256').update(binding, 'utf8').digest('hex');
}

function sameRequest(attempt, request, fingerprint) {
  return Boolean(attempt && attempt.idempotencyKey === request.idempotencyKey &&
    attempt.requestFingerprint === fingerprint && attempt.destinationId === request.destinationId &&
    attempt.configRevision === request.configRevision && attempt.sourceJobId === request.sourceJobId &&
    attempt.sourceSha256 === request.sourceSha256 && attempt.sourceBytes === request.sourceBytes &&
    attempt.riskAcknowledged === true && attempt.riskCondition === request.riskCondition);
}

function validSourceIdentity(identity, bytes) {
  const fields = ['dev', 'ino', 'uid', 'mode', 'nlink', 'size', 'mtimeMs', 'ctimeMs'];
  if (!exactRecord(identity, fields) || !fields.slice(0, 6).every(key => Number.isSafeInteger(identity[key]) && identity[key] >= 0)) return false;
  return Number.isFinite(identity.mtimeMs) && identity.mtimeMs >= 0 && Number.isFinite(identity.ctimeMs) &&
    identity.ctimeMs >= 0 && identity.mode === 0o600 && identity.nlink === 1 && identity.size === bytes;
}

function validSourceSelection(value, kind) {
  if (kind === 'plain') return value === null;
  if (!exactRecord(value, ['mode', 'modelId', 'keyId', 'fingerprint', 'expectedRevision'])) return false;
  return value.mode === 'managed-key' && validUuid(value.modelId) && validUuid(value.keyId) &&
    validSha256(value.fingerprint) && Number.isSafeInteger(value.expectedRevision) && value.expectedRevision >= 0;
}

function validateSourceHandle(handle, request) {
  const metadata = handle?.metadata;
  if (!exactRecord(metadata, ['jobId', 'sha256', 'bytes', 'kind', 'selection', 'archiveVersion', 'identity']) ||
      metadata.jobId !== request.sourceJobId || metadata.sha256 !== request.sourceSha256 ||
      metadata.bytes !== request.sourceBytes || metadata.archiveVersion !== 2 ||
      !['plain', 'managed'].includes(metadata.kind) || !validSourceSelection(metadata.selection, metadata.kind) ||
      !validSourceIdentity(metadata.identity, request.sourceBytes) ||
      !handle.stream || typeof handle.stream[Symbol.asyncIterator] !== 'function' ||
      !handle.closed || typeof handle.closed.then !== 'function' || typeof handle.release !== 'function') {
    throw deliveryError('BACKUP_DELIVERY_SOURCE_UNAVAILABLE', 409);
  }
  return metadata;
}

function readDecimal(value) {
  if (typeof value === 'bigint' && value >= 0n) return value.toString(10);
  if (Number.isSafeInteger(value) && value >= 0) return String(value);
  if (typeof value === 'string' && /^(?:0|[1-9][0-9]*)$/.test(value)) return value;
  return null;
}

function destinationJournalIdentity(destination, crypto) {
  const identity = destination?.identity;
  const dev = readDecimal(identity?.dev), ino = readDecimal(identity?.ino), uid = readDecimal(identity?.uid);
  if (dev === null || ino === null || uid === null || !Number.isSafeInteger(identity?.mode) || identity.mode !== 0o700) {
    throw deliveryError('BACKUP_DELIVERY_FILESYSTEM_UNSUPPORTED', 503);
  }
  const decimalValues = [dev, ino, uid];
  const numbers = decimalValues.map(value => Number(value));
  if (numbers.some((value, index) => !Number.isSafeInteger(value) || String(value) !== decimalValues[index])) {
    throw deliveryError('BACKUP_DELIVERY_FILESYSTEM_UNSUPPORTED', 503);
  }
  const fingerprint = destination.mountFingerprint || mountFingerprint(destination, crypto);
  if (destination.kind === 'mounted' && !validSha256(fingerprint)) throw deliveryError('BACKUP_DELIVERY_FILESYSTEM_UNSUPPORTED', 503);
  return Object.freeze({ dev: numbers[0], ino: numbers[1], uid: numbers[2], mode: identity.mode,
    mountFingerprint: fingerprint || null });
}

function riskCondition(sourceIdentity, destinationIdentity) {
  const sourceDev = readDecimal(sourceIdentity?.dev), destinationDev = readDecimal(destinationIdentity?.dev);
  if (sourceDev === null || destinationDev === null) return 'unknown';
  return sourceDev === destinationDev ? 'same-filesystem' : 'different-filesystem-unverified';
}

function isoInstant(value) {
  const date = value instanceof Date ? value : new Date(value);
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

function capacityByteString(value) {
  return typeof value === 'string' && /^(?:0|[1-9][0-9]*)$/.test(value) ? value : null;
}

function safePhaseMap(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || types.isProxy(value)) return Object.freeze({});
  const output = {};
  const keys = Object.keys(value).slice(0, 16);
  for (const key of keys) {
    if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/.test(key)) continue;
    output[key] = value[key] === null ? null : capacityByteString(value[key]);
  }
  return Object.freeze(output);
}

function safeCapacity(input) {
  const status = ['sufficient', 'insufficient', 'unknown', 'advisory'].includes(input?.status) ? input.status : 'unknown';
  const checkedAt = isoInstant(input?.checked_at) || null;
  const processIdentity = ['root', 'non_root', 'unverified'].includes(input?.process_identity)
    ? input.process_identity : 'unverified';
  const members = Array.isArray(input?.members) ? input.members.slice(0, 16).map(member => ({
    id: typeof member?.id === 'string' && /^[A-Za-z0-9._:-]{1,64}$/.test(member.id) ? member.id : null,
    status: ['sufficient', 'insufficient', 'unknown', 'advisory'].includes(member?.status) ? member.status : 'unknown',
    process_identity: ['root', 'non_root', 'unverified'].includes(member?.process_identity) ? member.process_identity : 'unverified',
    filesystem_identity: ['verified_directory', 'unverified'].includes(member?.filesystem_identity) ? member.filesystem_identity : 'unverified',
    filesystem_grouping: ['pooled', 'unpooled'].includes(member?.filesystem_grouping) ? member.filesystem_grouping : 'unpooled',
    pool_id: typeof member?.pool_id === 'string' && /^pool-[1-9][0-9]*$/.test(member.pool_id) ? member.pool_id : null,
    target_state: ['ready', 'missing_target', 'permission_denied', 'not_a_directory', 'symlink_fault', 'malformed_stats', 'unsupported'].includes(member?.target_state)
      ? member.target_state : 'unsupported',
    provisional: member?.provisional === true,
    destination_ready: member?.destination_ready === true,
    measurement_state: ['changed', 'verified', 'unverified', 'unavailable'].includes(member?.measurement_state)
      ? member.measurement_state : 'unavailable',
    available_bytes: capacityByteString(member?.available_bytes),
    minimum_bytes: capacityByteString(member?.minimum_bytes) || '0',
    estimate_bytes: capacityByteString(member?.estimate_bytes),
    demand_complete: member?.demand_complete === true,
    phase_demands: Array.isArray(member?.phase_demands) ? member.phase_demands.slice(0, 16).map(demand => ({
      phase: typeof demand?.phase === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/.test(demand.phase) ? demand.phase : null,
      kind: ['exact', 'lower_bound', 'estimate', 'unknown'].includes(demand?.kind) ? demand.kind : 'unknown',
      minimum_bytes: capacityByteString(demand?.minimum_bytes), estimate_bytes: capacityByteString(demand?.estimate_bytes),
      demand_complete: demand?.demand_complete === true
    })) : []
  })) : [];
  const pools = Array.isArray(input?.pools) ? input.pools.slice(0, 16).map(pool => ({
    id: typeof pool?.id === 'string' && /^pool-[1-9][0-9]*$/.test(pool.id) ? pool.id : null,
    status: ['sufficient', 'insufficient', 'unknown', 'advisory'].includes(pool?.status) ? pool.status : 'unknown',
    members: Array.isArray(pool?.members) ? pool.members.slice(0, 16).filter(id => typeof id === 'string' && /^[A-Za-z0-9._:-]{1,64}$/.test(id)) : [],
    filesystem_identity: pool?.filesystem_identity === 'verified_common_device' ? 'verified_common_device' : 'unverified',
    process_identity: ['root', 'non_root', 'unverified'].includes(pool?.process_identity) ? pool.process_identity : 'unverified',
    capacity_readings: ['consistent', 'divergent'].includes(pool?.capacity_readings) ? pool.capacity_readings : 'divergent',
    available_bytes: capacityByteString(pool?.available_bytes),
    provisional_members_excluded: pool?.provisional_members_excluded === true,
    demand_complete: pool?.demand_complete === true,
    phase_minimum_bytes: safePhaseMap(pool?.phase_minimum_bytes),
    phase_estimate_bytes: safePhaseMap(pool?.phase_estimate_bytes),
    peak_minimum_bytes: capacityByteString(pool?.peak_minimum_bytes) || '0',
    peak_estimate_bytes: capacityByteString(pool?.peak_estimate_bytes)
  })) : [];
  return Object.freeze({ status, checked_at: checkedAt, process_identity: processIdentity,
    members: Object.freeze(members.map(Object.freeze)), pools: Object.freeze(pools.map(Object.freeze)) });
}

function receiptDocument(attempt, verifiedAt) {
  return Object.freeze({ version: 1, attempt_id: attempt.attemptId,
    source: Object.freeze({ job_id: attempt.sourceJobId, sha256: attempt.sourceSha256, bytes: attempt.sourceBytes,
      archive_version: 2, kind: attempt.sourceKind }),
    destination: Object.freeze({ id: attempt.destinationId, kind: attempt.destinationKind,
      config_revision: attempt.configRevision,
      root_identity: Object.freeze({ dev: String(attempt.destinationIdentity.dev), ino: String(attempt.destinationIdentity.ino),
        uid: String(attempt.destinationIdentity.uid), mode: attempt.destinationIdentity.mode }),
      mount_fingerprint: attempt.destinationIdentity.mountFingerprint }),
    verification: Object.freeze({ outcome: 'verified', verified_at: verifiedAt }) });
}

function receiptBytes(attempt, verifiedAt) {
  const bytes = Buffer.from(`${JSON.stringify(receiptDocument(attempt, verifiedAt))}\n`, 'utf8');
  if (bytes.length > MAX_RECEIPT_BYTES) throw deliveryError('BACKUP_DELIVERY_FILESYSTEM_UNSUPPORTED', 503);
  return bytes;
}

function validateReceiptBytes(bytes, attempt) {
  if (!Buffer.isBuffer(bytes) || bytes.length <= 0 || bytes.length > MAX_RECEIPT_BYTES) return null;
  let parsed;
  try { parsed = JSON.parse(bytes.toString('utf8')); } catch (_) { return null; }
  if (!exactRecord(parsed, ['version', 'attempt_id', 'source', 'destination', 'verification']) ||
      parsed.version !== 1 || parsed.attempt_id !== attempt.attemptId ||
      !exactRecord(parsed.source, ['job_id', 'sha256', 'bytes', 'archive_version', 'kind']) ||
      parsed.source.job_id !== attempt.sourceJobId || parsed.source.sha256 !== attempt.sourceSha256 ||
      parsed.source.bytes !== attempt.sourceBytes || parsed.source.archive_version !== 2 ||
      parsed.source.kind !== attempt.sourceKind ||
      !exactRecord(parsed.destination, ['id', 'kind', 'config_revision', 'root_identity', 'mount_fingerprint']) ||
      parsed.destination.id !== attempt.destinationId || parsed.destination.kind !== attempt.destinationKind ||
      parsed.destination.config_revision !== attempt.configRevision ||
      !exactRecord(parsed.destination.root_identity, ['dev', 'ino', 'uid', 'mode']) ||
      parsed.destination.root_identity.dev !== String(attempt.destinationIdentity.dev) ||
      parsed.destination.root_identity.ino !== String(attempt.destinationIdentity.ino) ||
      parsed.destination.root_identity.uid !== String(attempt.destinationIdentity.uid) ||
      parsed.destination.root_identity.mode !== attempt.destinationIdentity.mode ||
      parsed.destination.mount_fingerprint !== attempt.destinationIdentity.mountFingerprint ||
      !exactRecord(parsed.verification, ['outcome', 'verified_at']) || parsed.verification.outcome !== 'verified' ||
      typeof parsed.verification.verified_at !== 'string' || isoInstant(parsed.verification.verified_at) !== parsed.verification.verified_at ||
      `${JSON.stringify(parsed)}\n` !== bytes.toString('utf8')) return null;
  return Object.freeze({ version: 1, attempt_id: attempt.attemptId, sha256: attempt.sourceSha256,
    bytes: attempt.sourceBytes, verified_at: parsed.verification.verified_at });
}

function phaseIsPublished(attempt) {
  const phase = attempt?.phase === 'reconciliation-required' ? attempt.resumePhase : attempt?.phase;
  return Boolean(attempt?.publishedIdentity || ['publication-intent', 'published', 'receipt-published', 'complete'].includes(phase));
}

function progressPhase(attempt) {
  return attempt?.phase === 'reconciliation-required' ? attempt.resumePhase : attempt?.phase;
}

function cancellable(attempt) {
  return Boolean(attempt && !['verified', 'failed', 'cancelled'].includes(attempt.status) &&
    !phaseIsPublished(attempt) && progressPhase(attempt) !== 'reconciliation-required');
}

function publicAttempt(attempt, capacity = null, override = null, receiptAt = null,
  sourceReleaseReconciliationRequired = false) {
  const status = override?.status || attempt.status;
  const phase = override?.phase || attempt.phase;
  const errorCode = override?.errorCode || attempt.errorCode;
  const verifiedAt = status === 'verified' ?
    (receiptAt || (Number.isSafeInteger(attempt.verifiedAt) ? isoInstant(attempt.verifiedAt) : null) || isoInstant(attempt.updatedAt)) : null;
  const receipt = verifiedAt ? Object.freeze({ version: 1, attempt_id: attempt.attemptId,
    sha256: attempt.sourceSha256, bytes: attempt.sourceBytes, verified_at: verifiedAt }) : null;
  const safeErrorCode = errorCode ? (Object.hasOwn(ERROR_COPY, errorCode)
    ? errorCode : 'BACKUP_DELIVERY_RECONCILIATION_REQUIRED') : null;
  const error = safeErrorCode ? Object.freeze({ code: safeErrorCode,
    message: ERROR_COPY[safeErrorCode] }) : null;
  const sourceReleaseRequired = sourceReleaseReconciliationRequired === true;
  return Object.freeze({ attempt_id: attempt.attemptId,
    destination: Object.freeze({ id: attempt.destinationId, label: attempt.destinationLabel,
      kind: attempt.destinationKind, config_revision: attempt.configRevision }),
    source: Object.freeze({ job_id: attempt.sourceJobId, sha256: attempt.sourceSha256,
      bytes: attempt.sourceBytes, encryption: attempt.sourceKind }),
    status, phase, copied_bytes: Number.isSafeInteger(attempt.copiedBytes) ? attempt.copiedBytes : 0,
    capacity, risk: Object.freeze({ condition: attempt.riskCondition,
      independence: 'unverified', acknowledged: attempt.riskAcknowledged === true }),
    receipt, reconciliation_required: sourceReleaseRequired || ['completion-uncertain', 'reconciliation-required'].includes(status),
    source_release_reconciliation_required: sourceReleaseRequired,
    idempotency_key: attempt.idempotencyKey,
    cancel_available: cancellable({ ...attempt, status, phase }), error });
}

function sourceMetadataMatches(attempt, metadata) {
  const expected = attempt.sourceIdentity, actual = metadata.identity;
  return attempt.sourceJobId === metadata.jobId && attempt.sourceSha256 === metadata.sha256 &&
    attempt.sourceBytes === metadata.bytes && attempt.sourceKind === metadata.kind &&
    attempt.sourceFormatVersion === metadata.archiveVersion &&
    JSON.stringify(attempt.sourceSelection) === JSON.stringify(metadata.selection) &&
    ['dev', 'ino', 'uid', 'mode', 'nlink', 'size', 'mtimeMs', 'ctimeMs'].every(key => expected[key] === actual[key]);
}

function directoryIdentityMatches(left, right) {
  return Boolean(left && right && String(left.dev) === String(right.dev) && String(left.ino) === String(right.ino) &&
    String(left.uid) === String(right.uid) && left.mode === right.mode &&
    (left.mountFingerprint || null) === (right.mountFingerprint || null));
}

module.exports = Object.freeze({ MAX_BACKUP_UPLOAD_BYTES, MAX_RECEIPT_BYTES, UUID, SHA256,
  RISK_CONDITIONS, ERROR_COPY, exactRecord, validBytes, validUuid, validSha256, deliveryError,
  fixedErrorCode, parseCreationRequest, parsePreviewQuery, requestFingerprint, sameRequest,
  validSourceIdentity, validSourceSelection, validateSourceHandle, readDecimal, destinationJournalIdentity,
  riskCondition, isoInstant, safeCapacity, receiptBytes, validateReceiptBytes, phaseIsPublished, progressPhase,
  cancellable, publicAttempt, sourceMetadataMatches, directoryIdentityMatches });
