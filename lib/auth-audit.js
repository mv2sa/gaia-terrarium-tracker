'use strict';

const fs = require('fs');
const path = require('path');
const { authStoragePaths } = require('./auth-bootstrap');
const { writeFileAndSync, fsyncDirectory } = require('./atomic-write');

const AUDIT_LOG_FILE = 'recovery-audit.log';
const RECOVERY_EVENT = 'local_auth_recovery';
const RECOVERY_OUTCOMES = Object.freeze({
  SUCCESS: 'success',
  INVALID_CREDENTIALS: 'invalid_credentials',
  INVALID_PASSWORD: 'invalid_password',
  RATE_LIMITED: 'rate_limited',
  TRANSACTION_FAILED: 'transaction_failed',
  CLEANUP_PENDING: 'cleanup_pending'
});

const ALLOWED_EVENTS = new Set([
  'local_auth_recovery',
  'local_auth_passkey_signin',
  'invitation_issue',
  'invitation_delivery_failure',
  'invitation_activation',
  'invitation_accept',
  'invitation_revoke',
  'invitation_supersede',
  'owner_authority_change',
  'sensor_authority_enrollment',
  'sensor_authority_assignment',
  'sensor_authority_revisions',
  'sensor_authority_generation_stage',
  'sensor_assignment_requested',
  'sensor_assignment_cancelled',
  'sensor_assignment_activated',
  'sensor_assignment_blocked',
  'sensor_logical_series_renamed',
  'sensor_logical_series_assigned',
  'sensor_logical_series_reassigned',
  'sensor_logical_series_moved',
  'sensor_logical_series_purpose_updated',
  'sensor_logical_series_imported'
]);

const ALLOWED_OUTCOMES = new Set([
  'success',
  'failure',
  'invalid_credentials',
  'invalid_password',
  'rate_limited',
  'transaction_failed',
  'cleanup_pending',
  'pending', 'request', 'completion', 'retry', 'final_owner_denial', 'self_removal'
]);

const LOCK_ATTEMPTS = process.env.NODE_ENV === 'test' ? 3 : 10;
const LOCK_RETRY_MS = process.env.NODE_ENV === 'test' ? 5 : 50;
const LOCK_STALE_MS = 120000;

function auditLogPath(notesDir) {
  return path.join(authStoragePaths(notesDir).authDir, AUDIT_LOG_FILE);
}

function validateActorUserId(actorUserId) {
  if (actorUserId !== undefined && actorUserId !== null) {
    const str = String(actorUserId);
    if (str.length === 0 || str.length > 64 || !/^[a-zA-Z0-9_-]+$/.test(str)) {
      throw new Error('Invalid actorUserId format.');
    }
  }
}

function validateInvitationId(invitationId) {
  if (invitationId !== undefined && invitationId !== null) {
    const str = String(invitationId);
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(str)) {
      throw new Error('Invalid invitationId format.');
    }
  }
}

function validateEventId(eventId) {
  if (eventId !== undefined && eventId !== null) {
    const str = String(eventId);
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(str)) {
      throw new Error('Invalid eventId format.');
    }
  }
}

// The exact canonical persisted field set. A record carrying any other key is treated as
// noncanonical and must never be destructively rewritten during compaction.
const IDENTIFIER_FIELDS = ['nodeId', 'credentialId', 'producerId', 'generationId', 'fence', 'configRevisionId', 'calibrationRevisionId', 'operationId', 'requestHash', 'setHash', 'receiptHash', 'targetUserId', 'seriesId', 'documentSha256'];
const CANONICAL_FIELDS = new Set(['event', 'actorUserId', 'outcome', 'timestamp', 'invitationId', 'role', 'eventId', 'fromRole', 'toRole', 'authorityRevision', ...IDENTIFIER_FIELDS]);
const OWNER_FIELDS = new Set(['event', 'eventId', 'operationId', 'actorUserId', 'targetUserId', 'fromRole', 'toRole', 'authorityRevision', 'outcome', 'timestamp']);

function validateEventSpecificFields(event, { actorUserId, invitationId, role }) {
  if (event === 'local_auth_recovery' || event === 'local_auth_passkey_signin' || event === 'owner_authority_change' || event.startsWith('sensor_authority_') || event.startsWith('sensor_assignment_') || event.startsWith('sensor_logical_series_')) {
    if (invitationId !== undefined && invitationId !== null) {
      throw new Error(`invitationId is forbidden for ${event}.`);
    }
    if (role !== undefined && role !== null) {
      throw new Error(`role is forbidden for ${event}.`);
    }
  } else {
    // Invitation events
    if (invitationId === undefined || invitationId === null) {
      throw new Error('invitationId is required for invitation events.');
    }
    if (role === undefined || role === null) {
      throw new Error('role is required for invitation events.');
    }
    if (!['keeper', 'demo'].includes(role)) {
      throw new Error('Invalid role in audit metadata.');
    }
    if (event === 'invitation_accept') {
      if (actorUserId !== undefined && actorUserId !== null) {
        throw new Error('actorUserId is forbidden for invitation_accept.');
      }
    } else {
      if (actorUserId === undefined || actorUserId === null) {
        throw new Error('actorUserId is required for invitation events.');
      }
    }
  }
}

function sanitizeAuditEvent(fields = {}) {
  if (!fields) {
    throw new Error('Audit event name is required.');
  }
  const { event, actorUserId, outcome, now = new Date(), invitationId, role, eventId } = fields;
  if (event === 'owner_authority_change') {
    for (const key of Object.keys(fields)) if (key !== 'now' && !OWNER_FIELDS.has(key)) throw new Error(`Unexpected Owner authority audit field: ${key}.`);
  }

  if (typeof event !== 'string' || !event.trim()) {
    throw new Error('Audit event name is required.');
  }
  if (!ALLOWED_EVENTS.has(event)) {
    throw new Error(`Audit event must be one of: ${[...ALLOWED_EVENTS].join(', ')}.`);
  }
  if (!ALLOWED_OUTCOMES.has(outcome)) {
    throw new Error(`Audit outcome must be one of: ${[...ALLOWED_OUTCOMES].join(', ')}.`);
  }

  validateActorUserId(actorUserId);
  validateInvitationId(invitationId);
  validateEventId(eventId);
  if (role !== undefined && role !== null) {
    if (!['keeper', 'demo', 'owner', 'admin'].includes(role)) {
      throw new Error('Invalid role in audit metadata.');
    }
  }
  validateEventSpecificFields(event, { actorUserId, invitationId, role });
  for (const name of IDENTIFIER_FIELDS) if (fields[name] !== undefined && !/^[A-Za-z0-9_-]{1,64}$/.test(String(fields[name]))) throw new Error(`Invalid ${name} format.`);
  if (event === 'owner_authority_change') {
    if (!actorUserId || !fields.targetUserId || !eventId ||
        !((fields.fromRole === 'keeper' && fields.toRole === 'owner') ||
          (fields.fromRole === 'owner' && fields.toRole === 'keeper')) ||
        !Number.isSafeInteger(fields.authorityRevision) || fields.authorityRevision < 0) {
      throw new Error('Invalid owner authority audit metadata.');
    }
  }

  const record = {
    event,
    actorUserId: actorUserId == null ? null : String(actorUserId),
    outcome,
    timestamp: (now instanceof Date ? now : new Date(now)).toISOString()
  };

  if (invitationId !== undefined && invitationId !== null) {
    record.invitationId = String(invitationId);
  }
  if (role !== undefined && role !== null) {
    record.role = String(role);
  }
  if (eventId !== undefined && eventId !== null) {
    record.eventId = String(eventId);
  }
  for (const name of IDENTIFIER_FIELDS) if (fields[name] !== undefined && fields[name] !== null) record[name] = String(fields[name]);
  if (fields.fromRole !== undefined) record.fromRole = fields.fromRole;
  if (fields.toRole !== undefined) record.toRole = fields.toRole;
  if (fields.authorityRevision !== undefined) record.authorityRevision = fields.authorityRevision;

  return record;
}

function parsePersistedAuditEvent(record) {
  if (!record || typeof record !== 'object') {
    throw new Error('Invalid record format.');
  }
  // Strict field matrix: reject any noncanonical/legacy/unknown key so compaction never
  // silently drops fields it does not understand.
  for (const key of Object.keys(record)) {
    if (!CANONICAL_FIELDS.has(key)) {
      throw new Error(`Unexpected field in persisted record: ${key}.`);
    }
  }
  if (record.event === 'owner_authority_change') for (const key of Object.keys(record)) if (!OWNER_FIELDS.has(key)) throw new Error(`Unexpected Owner authority audit field: ${key}.`);
  const { event, actorUserId, outcome, timestamp, invitationId, role, eventId } = record;

  if (typeof event !== 'string' || !event.trim() || !ALLOWED_EVENTS.has(event)) {
    throw new Error('Invalid event in persisted record.');
  }
  if (!ALLOWED_OUTCOMES.has(outcome)) {
    throw new Error('Invalid outcome in persisted record.');
  }
  if (typeof timestamp !== 'string' || isNaN(Date.parse(timestamp))) {
    throw new Error('Invalid timestamp in persisted record.');
  }

  validateActorUserId(actorUserId);
  validateInvitationId(invitationId);
  validateEventId(eventId);
  if (role !== undefined && role !== null) {
    if (!['keeper', 'demo', 'owner', 'admin'].includes(role)) {
      throw new Error('Invalid role in audit metadata.');
    }
  }
  validateEventSpecificFields(event, { actorUserId, invitationId, role });
  for (const name of IDENTIFIER_FIELDS) if (record[name] !== undefined && !/^[A-Za-z0-9_-]{1,64}$/.test(String(record[name]))) throw new Error(`Invalid ${name} format.`);
  if (event === 'owner_authority_change' &&
      (!actorUserId || !record.targetUserId || !eventId ||
       !((record.fromRole === 'keeper' && record.toRole === 'owner') ||
         (record.fromRole === 'owner' && record.toRole === 'keeper')) ||
       !Number.isSafeInteger(record.authorityRevision) || record.authorityRevision < 0)) {
    throw new Error('Invalid owner authority audit metadata.');
  }

  const parsed = {
    event,
    actorUserId: actorUserId == null ? null : String(actorUserId),
    outcome,
    timestamp // preserve exactly
  };

  if (invitationId !== undefined && invitationId !== null) {
    parsed.invitationId = String(invitationId);
  }
  if (role !== undefined && role !== null) {
    parsed.role = String(role);
  }
  if (eventId !== undefined && eventId !== null) {
    parsed.eventId = String(eventId);
  }
  for (const name of IDENTIFIER_FIELDS) if (record[name] !== undefined && record[name] !== null) parsed[name] = String(record[name]);
  if (record.fromRole !== undefined) parsed.fromRole = record.fromRole;
  if (record.toRole !== undefined) parsed.toRole = record.toRole;
  if (record.authorityRevision !== undefined) parsed.authorityRevision = record.authorityRevision;

  return parsed;
}

function acquireAuditLock(lockPath) {
  for (let attempt = 0; attempt < LOCK_ATTEMPTS; attempt++) {
    try {
      fs.mkdirSync(lockPath, { mode: 0o700 });
      return;
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
      try {
        const age = Date.now() - fs.statSync(lockPath).mtimeMs;
        if (age > LOCK_STALE_MS) {
          fs.rmdirSync(lockPath);
        }
      } catch (statErr) {
        if (statErr.code !== 'ENOENT' && statErr.code !== 'ENOTEMPTY') throw statErr;
      }
      if (attempt + 1 < LOCK_ATTEMPTS) {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, LOCK_RETRY_MS);
      }
    }
  }
  const err = new Error('Audit log is locked by another process.');
  err.code = 'AUDIT_LOCK_BUSY';
  throw err;
}

function releaseAuditLock(lockPath) {
  try {
    fs.rmdirSync(lockPath);
  } catch {
    // ignore
  }
}

// Reads existing canonical records. Returns { records, rawContent, failed }; `failed` is true if
// the file could not be read or any line is unparseable/noncanonical, signalling the caller to
// use the non-destructive append-only path instead of rewriting.
function readExistingAuditRecords(filePath) {
  const records = [];
  let rawContent = null;
  if (fs.existsSync(filePath)) {
    try {
      rawContent = fs.readFileSync(filePath, 'utf8');
      for (const line of rawContent.split('\n')) {
        if (!line.trim()) continue;
        try {
          records.push(parsePersistedAuditEvent(JSON.parse(line)));
        } catch {
          return { records: [], rawContent, failed: true };
        }
      }
    } catch {
      return { records: [], rawContent, failed: true };
    }
  }
  return { records, rawContent, failed: false };
}

// Non-destructive fallback: preserve all existing bytes verbatim and append one record, adding a
// separating newline first if the current content does not already end with one.
function appendOnlyAuditRecord(filePath, record, rawContent) {
  const prefix = (rawContent === null || (rawContent.length > 0 && !rawContent.endsWith('\n'))) ? '\n' : '';
  const descriptor = fs.openSync(filePath, 'a', 0o600);
  try {
    fs.writeFileSync(descriptor, `${prefix}${JSON.stringify(record)}\n`, 'utf8');
    fs.fsyncSync(descriptor);
  } finally {
    fs.closeSync(descriptor);
  }
  fsyncDirectory(fs, path.dirname(filePath));
}

// Leniently scans the existing raw content for a persisted eventId, skipping malformed or
// noncanonical lines. Used to keep the append-only fallback idempotent when compaction is unsafe.
function auditLogContainsEventId(rawContent, eventId) {
  if (rawContent === null) return false;
  for (const line of rawContent.split('\n')) {
    if (!line.trim()) continue;
    try {
      if (parsePersistedAuditEvent(JSON.parse(line)).eventId === eventId) return true;
    } catch {
      // skip malformed/noncanonical lines
    }
  }
  return false;
}

// Dedupes by eventId (keeping the earliest), applies 90-day retention, idempotently adds the new
// record, enforces the 10-MiB cap newest-first, and writes atomically.
function writeCompactedAuditLog(filePath, records, record) {
  const seen = new Set();
  let kept = records.filter(r => {
    if (r.eventId == null) return true;
    if (seen.has(r.eventId)) return false;
    seen.add(r.eventId);
    return true;
  });

  const alreadyPresent = record.eventId != null && seen.has(record.eventId);

  const cutoff = new Date(record.timestamp).getTime() - 90 * 24 * 60 * 60 * 1000;
  kept = kept.filter(r => new Date(r.timestamp).getTime() >= cutoff);

  if (!alreadyPresent) {
    kept.push(record);
  }

  let totalBytes = 0;
  const serializedLines = [];
  const MAX_BYTES = 10 * 1024 * 1024; // 10 MiB
  for (let i = kept.length - 1; i >= 0; i--) {
    const line = JSON.stringify(kept[i]) + '\n';
    const bytes = Buffer.byteLength(line, 'utf8');
    if (totalBytes + bytes > MAX_BYTES) break;
    totalBytes += bytes;
    serializedLines.unshift(line);
  }

  let tmpFile = null;
  try {
    tmpFile = `${filePath}.${process.pid}.${Date.now()}.tmp`;
    writeFileAndSync(fs, tmpFile, serializedLines.join(''), 0o600);
    fs.renameSync(tmpFile, filePath);
    tmpFile = null;
    fsyncDirectory(fs, path.dirname(filePath));
  } finally {
    if (tmpFile) {
      try {
        fs.unlinkSync(tmpFile);
      } catch {
        // ignore
      }
    }
  }
}

function appendAuditEvent(notesDir, fields) {
  const record = sanitizeAuditEvent(fields);
  const filePath = auditLogPath(notesDir);
  const lockPath = `${filePath}.lock`;

  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  acquireAuditLock(lockPath);

  try {
    const { records, rawContent, failed } = readExistingAuditRecords(filePath);
    if (failed) {
      // Keep the fallback idempotent: if this eventId is already persisted among the parseable
      // lines, do not append it again (compaction cannot run to dedupe while content is unsafe).
      if (record.eventId != null && auditLogContainsEventId(rawContent, record.eventId)) {
        return record;
      }
      appendOnlyAuditRecord(filePath, record, rawContent);
      return record;
    }
    writeCompactedAuditLog(filePath, records, record);
    return record;
  } finally {
    releaseAuditLock(lockPath);
  }
}

function createAuthAuditRecorder(notesDir) {
  return fields => appendAuditEvent(notesDir, fields);
}

function readAuditLog(notesDir) {
  const filePath = auditLogPath(notesDir);
  if (!fs.existsSync(filePath)) {
    return [];
  }
  const content = fs.readFileSync(filePath, 'utf8');
  const lines = content.split('\n');
  const records = [];
  for (const line of lines) {
    if (!line.trim()) continue;
    try {
      const record = JSON.parse(line);
      records.push(parsePersistedAuditEvent(record));
    } catch {
      // Ignore unparseable lines
    }
  }
  return records;
}

module.exports = {
  AUDIT_LOG_FILE,
  RECOVERY_EVENT,
  RECOVERY_OUTCOMES,
  auditLogPath,
  sanitizeAuditEvent,
  parsePersistedAuditEvent,
  appendAuditEvent,
  createAuthAuditRecorder,
  readAuditLog
};
