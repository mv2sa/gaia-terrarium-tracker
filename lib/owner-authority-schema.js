'use strict';

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const MAX_OPERATIONS = 100;
const MAX_OPERATION_AUDIT_EVENTS = 64;
const PHASES = ['pending_committed', 'sqlite_cleaned', 'cleanup_checkpointed', 'authority_finalized', 'audit_published', 'continuity_published', 'complete', 'denied'];
const TRANSITIONS = Object.freeze({
  promote_owner: { prior: 'keeper', final: 'owner', finalRole: 'owner' },
  demote_owner: { prior: 'owner', final: 'keeper', finalRole: 'keeper' },
  remove_owner_access: { prior: 'owner', final: 'keeper', finalRole: 'keeper' }
  , reenable_keeper: { prior: 'keeper', final: 'keeper', finalRole: 'keeper' }
});
const ACTIONS = new Set(['demote_owner', 'remove_owner_access']);
const OUTCOMES = new Set(['request', 'pending', 'completion', 'retry', 'failure', 'final_owner_denial', 'self_removal']);
const OP_KEYS = ['version', 'operation_id', 'actor_id', 'target_id', 'action', 'prior_state', 'final_state', 'base_revision', 'committed_revision', 'phase', 'created_at', 'updated_at', 'actor_label', 'subject_label', 'checkpoints', 'audit_events', 'audit_published_event_ids', 'continuity_event'];
const CHECKPOINT_KEYS = ['sqlite_cleaned_at', 'cleanup_checkpointed_at', 'authority_finalized_at', 'audit_published_at', 'continuity_published_at'];
const exact = (v, keys) => v && typeof v === 'object' && !Array.isArray(v) && Object.keys(v).length === keys.length && keys.every(k => Object.hasOwn(v, k));
const uuid = v => typeof v === 'string' && UUID_V4.test(v);
const instant = v => typeof v === 'string' && INSTANT.test(v) && new Date(v).toISOString() === v;
const label = v => {
  if (typeof v !== 'string' || v.length === 0 || /[\u0000-\u001f\u007f\u0080-\u009f]/u.test(v)) return false;
  if (v.trim() !== v) return false;
  for (let i = 0; i < v.length; i++) {
    const code = v.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = v.charCodeAt(++i);
      if (!Number.isInteger(next) || next < 0xdc00 || next > 0xdfff) return false;
    } else if (code >= 0xdc00 && code <= 0xdfff) return false;
  }
  return Buffer.byteLength(v, 'utf8') <= 120;
};
const bad = m => { throw new Error(`Invalid owner authority state: ${m}.`); };
const stateFor = (role, disabled = false, removed = false, pending = false) => ({ role, disabled, removed, revocation_pending: pending });
const transitionFor = (action, finalRole) => TRANSITIONS[action]?.finalRole === finalRole ? TRANSITIONS[action] : null;

function validateEvent(e) {
  const keys = ['event', 'eventId', 'operationId', 'actorUserId', 'targetUserId', 'fromRole', 'toRole', 'authorityRevision', 'outcome', 'timestamp'];
  if (!exact(e, keys) || e.event !== 'owner_authority_change' || !uuid(e.eventId) || !uuid(e.operationId) || !uuid(e.actorUserId) || !uuid(e.targetUserId) || !['owner', 'keeper'].includes(e.fromRole) || !['owner', 'keeper'].includes(e.toRole) || !Number.isSafeInteger(e.authorityRevision) || e.authorityRevision < 0 || !OUTCOMES.has(e.outcome) || !instant(e.timestamp)) bad('invalid audit event');
  return e;
}
function validateContinuity(e) {
  if (!exact(e, ['version', 'event_id', 'timestamp', 'transition', 'actor_label', 'subject_label']) || e.version !== 1 || !uuid(e.event_id) || !instant(e.timestamp) || !label(e.actor_label) || !label(e.subject_label) || !['owner_demoted', 'owner_access_removed', 'self_owner_demoted', 'self_owner_access_removed'].includes(e.transition)) bad('invalid continuity event');
}
function validateOperation(op, users) {
  if (!exact(op, OP_KEYS) || op.version !== 1 || !uuid(op.operation_id) || !uuid(op.actor_id) || !uuid(op.target_id) || !ACTIONS.has(op.action) || !exact(op.prior_state, ['role','disabled','removed','revocation_pending']) || !exact(op.final_state, ['role','disabled','removed','revocation_pending']) || !Number.isSafeInteger(op.base_revision) || op.base_revision < 0 || !Number.isSafeInteger(op.committed_revision) || !PHASES.includes(op.phase) || !instant(op.created_at) || !instant(op.updated_at) || !label(op.actor_label) || !label(op.subject_label) || !exact(op.checkpoints, CHECKPOINT_KEYS) || !Array.isArray(op.audit_events) || op.audit_events.length > MAX_OPERATION_AUDIT_EVENTS || !Array.isArray(op.audit_published_event_ids) || !op.audit_published_event_ids.every(uuid)) bad('invalid operation');
  const removed = op.action === 'remove_owner_access';
  if (op.prior_state.role !== 'owner' || op.prior_state.disabled || op.prior_state.removed || op.prior_state.revocation_pending ||
      op.final_state.role !== 'keeper' || op.final_state.disabled !== removed || op.final_state.removed !== removed || op.final_state.revocation_pending) bad('invalid authority state');
  if (op.phase === 'denied') {
    if (op.committed_revision !== op.base_revision || op.continuity_event !== null) bad('invalid denied operation');
  } else if (op.committed_revision !== op.base_revision + 1 || op.continuity_event === null) bad('invalid committed operation');
  const seen = new Set(); for (const e of op.audit_events) { validateEvent(e); if (seen.has(e.eventId) || e.operationId !== op.operation_id || e.actorUserId !== op.actor_id || e.targetUserId !== op.target_id || e.fromRole !== op.prior_state.role || e.toRole !== op.final_state.role || e.authorityRevision !== op.committed_revision) bad('audit linkage mismatch'); seen.add(e.eventId); }
  if (op.audit_published_event_ids.some(id => !seen.has(id))) bad('unknown published audit event');
  if (op.continuity_event !== null) { validateContinuity(op.continuity_event); const expected = `${op.actor_id === op.target_id ? 'self_' : ''}${op.action === 'demote_owner' ? 'owner_demoted' : 'owner_access_removed'}`; if (op.continuity_event.transition !== expected || op.continuity_event.actor_label !== op.actor_label || op.continuity_event.subject_label !== op.subject_label) bad('continuity linkage mismatch'); }
  for (const v of Object.values(op.checkpoints)) if (v !== null && !instant(v)) bad('invalid checkpoint');
  const phaseIndex = PHASES.indexOf(op.phase);
  for (const [phase, key] of Object.entries({ sqlite_cleaned: 'sqlite_cleaned_at',
    cleanup_checkpointed: 'cleanup_checkpointed_at', authority_finalized: 'authority_finalized_at' })) {
    if (op.phase !== 'denied' && (phaseIndex >= PHASES.indexOf(phase)) !== (op.checkpoints[key] !== null)) bad('phase checkpoint mismatch');
  }
  if (op.phase === 'complete' && (op.checkpoints.audit_published_at === null || op.checkpoints.continuity_published_at === null)) bad('terminal checkpoint missing');
  if (!users.some(u => u.id === op.actor_id) || !users.some(u => u.id === op.target_id)) bad('operation references missing user');
  return op;
}
function migrateV2ToV3(state) {
  if (!state || state.version !== 2) bad('expected v2 state');
  for (const k of ['authorityRevision','users','sessions','resetTokens','auditOutbox','continuityOutbox']) {
    if (!Object.hasOwn(state,k)) throw new Error(`Local Auth v2 is missing ${k}.`);
    if (k !== 'authorityRevision' && !Array.isArray(state[k])) bad('invalid v2 state');
  }
  const users = state.users.map(u => { if (!u || typeof u !== 'object' || typeof u.id !== 'string' || u.revocation_pending) bad('invalid user'); const role = u.role === undefined || u.role === null || u.role === '' || u.role === 'admin' ? 'owner' : u.role; if (!['owner','keeper','demo'].includes(role)) bad('invalid legacy role'); return {...u, role, disabled: u.disabled ?? false, removed: u.removed ?? false, revocation_pending: false}; });
  return {...state, version: 3, users, operations: []};
}
function validateState(state) {
  const keys = ['version','authorityRevision','users','sessions','resetTokens','auditOutbox','continuityOutbox','operations'];
  if (!exact(state, keys) || state.version !== 3 || !Number.isSafeInteger(state.authorityRevision) || state.authorityRevision < 0 || keys.slice(2).some(k => !Array.isArray(state[k])) || state.operations.length > MAX_OPERATIONS) bad('invalid state header');
  const ids = new Set(), activeTargets = new Set(); for (const u of state.users) { if (!u || typeof u.id !== 'string' || ids.has(u.id) || !['owner','keeper','demo'].includes(u.role) || typeof u.disabled !== 'boolean' || typeof u.removed !== 'boolean' || typeof u.revocation_pending !== 'boolean') bad('invalid user'); ids.add(u.id); }
  const opIds = new Set(), eventIds = new Set(); for (const op of state.operations) { validateOperation(op,state.users); if (opIds.has(op.operation_id)) bad('duplicate operation linkage'); opIds.add(op.operation_id); if (!['complete','denied'].includes(op.phase) && op.committed_revision > state.authorityRevision) bad('authority revision linkage'); for (const event of op.audit_events) { if (eventIds.has(event.eventId)) bad('duplicate audit event'); eventIds.add(event.eventId); } if (op.continuity_event) { if (eventIds.has(op.continuity_event.event_id)) bad('duplicate event'); eventIds.add(op.continuity_event.event_id); } const pendingPhase = ['pending_committed','sqlite_cleaned','cleanup_checkpointed'].includes(op.phase); if (pendingPhase && (activeTargets.has(op.target_id) || state.users.find(u=>u.id===op.target_id)?.revocation_pending !== true)) bad('pending linkage'); if (pendingPhase) activeTargets.add(op.target_id); const target=state.users.find(u=>u.id===op.target_id); if (['authority_finalized','audit_published','continuity_published'].includes(op.phase) && (target.role!==op.final_state.role || target.disabled!==op.final_state.disabled || target.removed!==op.final_state.removed || target.revocation_pending)) bad('final state linkage'); }
  const pendingUsers = state.users.filter(user => user.revocation_pending);
  if (pendingUsers.length !== activeTargets.size || pendingUsers.some(user => !activeTargets.has(user.id))) bad('pending linkage');
  if (state.operations.filter(operation => !['complete', 'denied'].includes(operation.phase)).length > 1) {
    bad('multiple unresolved operations');
  }
  return state;
}
module.exports = { TRANSITIONS, transitionFor, label, migrateV2ToV3, validateState, stateFor, MAX_OPERATIONS, MAX_OPERATION_AUDIT_EVENTS };
