'use strict';

const { canonicalJson } = require('./db-projection');
const { parseStrict } = require('./core-artifacts');
const { sha256Hex } = require('./pilot-component-cut');
const { validateAuthSourceBinding, verifyAuthAllocationWitness } = require('./pilot-auth-source-binding');
const { pinnedBytes } = require('./pilot-recovery-source');
const path = require('path');

function read(db, key) {
  const row = db.prepare('SELECT value FROM authority_meta WHERE key=?').get(key);
  return row ? parseStrict(Buffer.from(row.value)) : null;
}
function fail(code, message) { throw Object.assign(new Error(message), { code }); }
function validateAuthCustody(inst, enrollment, { allowPending = false, expectedDigest = null } = {}) {
  if (enrollment.contractVersion !== 6) return null;
  if (!enrollment.authSource || sha256Hex(canonicalJson(enrollment.authSource)) !== enrollment.authSourceDigest) {
    fail('REFUSED_AUTH_SOURCE_ALLOCATION', 'Signed auth source commitment is missing or changed');
  }
  validateAuthSourceBinding(enrollment.authSource);
  const pending = read(inst.db, 'auth-outbox-pending-v1');
  if (pending?.writePrepared) fail('REFUSED_UNWITNESSED_SAVE', 'Native auth write has no authenticated post-allocation');
  if (pending?.auditPrepared) fail('REFUSED_UNWITNESSED_SAVE', 'Native audit write remains uncertain');
  if (pending && !allowPending) fail('REFUSED_AUTH_PHASE', 'Pending auth operation blocks ordinary source admission');
  const current = read(inst.db, 'auth-current-allocation-v1');
  if (!current?.witness || !/^(0|[1-9]\d*)$/.test(current.writeVersion) || current.witness.version !== current.writeVersion) {
    fail('REFUSED_AUTH_SOURCE_ALLOCATION', 'Protected auth write custody is missing');
  }
  const actual = verifyAuthAllocationWitness(current.witness, enrollment.authSource.authFilePath);
  if (expectedDigest !== null && sha256Hex(canonicalJson(current)) !== expectedDigest) fail('REFUSED_AUTH_SOURCE_ALLOCATION', 'Auth custody differs from the sealed head');
  const state = parseStrict(actual.bytes);
  require('../../../lib/owner-authority-schema').validateState(state);
  if (state.authorityRevision !== current.authRevision) fail('REFUSED_AUTH_SOURCE_ALLOCATION', 'Auth revision differs from witnessed native state');
  const auditFile = path.join(enrollment.authSource.authDir, 'auth/recovery-audit.log');
  let audit = null;
  try {
    const actual = pinnedBytes(auditFile, 1);
    audit = { dev: actual.dev, ino: actual.ino, sha256: actual.sha256, size: actual.size };
  } catch (error) { if (error.code !== 'ENOENT') throw error; }
  if (canonicalJson(audit) !== canonicalJson(read(inst.db, 'auth-audit-current-v1'))) fail('REFUSED_AUTH_SOURCE_ALLOCATION', 'Native audit differs from protected custody');
  return { current, state, pending };
}

function assertNativeAuthOperation(record, state, { requireComplete = false, requireOutbox = true } = {}) {
  const op = state.operations.find(item => item.operation_id === record.operationId);
  if (!op || op.actor_id !== record.actorId || op.target_id !== record.targetId || op.action !== record.action ||
      op.base_revision !== record.authorityRevision || op.actor_label !== record.actorLabel || op.subject_label !== record.subjectLabel ||
      canonicalJson(op.continuity_event) !== canonicalJson(record.continuityEvent)) {
    fail('REFUSED_AUTH_OPERATION_BINDING', 'Native auth operation differs from protected request and event');
  }
  if (!['authority_finalized', 'complete'].includes(op.phase) || !op.checkpoints.authority_finalized_at ||
      !op.checkpoints.cleanup_checkpointed_at || !op.checkpoints.sqlite_cleaned_at) {
    fail('REFUSED_AUTH_PHASE', 'Native auth operation is not finalized');
  }
  const target = state.users.find(user => user.id === record.targetId);
  if (!target || Object.keys(op.final_state).some(key => target[key] !== op.final_state[key]) ||
      state.sessions.some(session => session.userId === record.targetId) || state.resetTokens.some(token => token.userId === record.targetId)) {
    fail('REFUSED_AUTH_OPERATION_BINDING', 'Native target revocation differs from final state');
  }
  const outbox = state.continuityOutbox.find(event => event.event_id === record.continuityEvent.event_id);
  if (state.continuityOutbox.some(event => event.event_id !== record.continuityEvent.event_id)) fail('REFUSED_AUTH_OPERATION_BINDING', 'Unrelated native auth outbox blocks owned recovery');
  if (requireOutbox && canonicalJson(outbox) !== canonicalJson(record.continuityEvent)) fail('REFUSED_AUTH_OPERATION_BINDING', 'Owned native auth outbox event is missing or changed');
  if (outbox && canonicalJson(outbox) !== canonicalJson(record.continuityEvent)) fail('REFUSED_AUTH_OPERATION_BINDING', 'Conflicting native auth outbox event');
  if (requireComplete && (op.phase !== 'complete' || outbox ||
      op.audit_events.some(event => !op.audit_published_event_ids.includes(event.eventId)))) fail('REFUSED_AUTH_PHASE', 'Native auth audit and continuity acknowledgment is incomplete');
  return op;
}

module.exports = { read, fail, validateAuthCustody, assertNativeAuthOperation };
