'use strict';

const crypto = require('crypto');
const { createAuthRuntimeOwnership } = require('./auth-v2/runtime-ownership');
const { TRANSITIONS, validateState, label, stateFor, MAX_OPERATIONS, MAX_OPERATION_AUDIT_EVENTS } = require('./owner-authority-schema');
const MAX_CONTINUITY_OUTBOX = 1000;

function createOwnerAuthorityCoordinator(deps) {
  const { repository, grantStore, credentialCleanup, cleanupReady = async () => {}, publishAudit,
    publishContinuity: publishContinuityDependency = async () => {}, clock = () => new Date(),
    reserveContinuity = async () => {}, cancelContinuity = async () => {},
    IDs = { uuid: () => crypto.randomUUID() }, crashInjector = () => {} } = deps;
  if (!repository?.load || !repository?.save || !credentialCleanup || !publishAudit) throw new Error('Owner authority capabilities are required.');
  let queue = Promise.resolve();
  const ownership = createAuthRuntimeOwnership({ runtimeLifecycle: deps.runtimeLifecycle, label: 'owner-authority',
    closeResource: () => {
      // Inspect current durable state, not a historical rejected request. A
      // successful retry clears these obligations; close never replays them.
      const state = repository.load();
      if (state.continuityOutbox.length || state.operations.some(operation =>
        !['complete', 'denied'].includes(operation.phase) ||
        operation.audit_events.some(event => !operation.audit_published_event_ids.includes(event.eventId)))) {
        throw new Error('Owner authority recovery remains incomplete');
      }
    } });
  const now = () => new Date(clock()).toISOString();
  const denied = code => ({ status: 403, code });
  const activeOwner = user => user?.role === 'owner' && !user.disabled && !user.removed && !user.revocation_pending;
  const liveSession = (state, actorId, sessionId, at) => state.sessions.some(item =>
    item.id === sessionId && item.userId === actorId && new Date(item.expiresAt) > new Date(at));
  const saveOperation = (_state, operation) => {
    const live = repository.load();
    repository.save({ ...live,
      operations: live.operations.map(item => item.operation_id === operation.operation_id ? operation : item) });
  };
  function queued(work) {
    return ownership.run(() => {
      const result = queue.then(work);
      queue = result.then(() => undefined, () => undefined);
      return result;
    });
  }

  function auditEvent(operation, outcome) {
    return { event: 'owner_authority_change', eventId: IDs.uuid(), operationId: operation.operation_id,
      actorUserId: operation.actor_id, targetUserId: operation.target_id,
      fromRole: operation.prior_state.role, toRole: operation.final_state.role,
      authorityRevision: operation.committed_revision, outcome, timestamp: now() };
  }
  function appendAuditEvent(operation, outcome) {
    let events = operation.audit_events;
    let publishedIds = operation.audit_published_event_ids;
    if (events.length >= MAX_OPERATION_AUDIT_EVENTS) {
      if (outcome !== 'completion') return operation;
      const removable = events.findIndex(item => ['retry', 'failure'].includes(item.outcome));
      const removedId = events[removable].eventId;
      events = events.filter((_item, index) => index !== removable);
      publishedIds = publishedIds.filter(id => id !== removedId);
    }
    return { ...operation, audit_events: [...events, auditEvent(operation, outcome)],
      audit_published_event_ids: publishedIds, updated_at: now() };
  }
  function continuityEvent(operation) {
    return { version: 1, event_id: IDs.uuid(), timestamp: operation.created_at,
      transition: `${operation.actor_id === operation.target_id ? 'self_' : ''}${operation.action === 'demote_owner' ? 'owner_demoted' : 'owner_access_removed'}`,
      actor_label: operation.actor_label, subject_label: operation.subject_label };
  }
  function buildOperation(state, input, actor, target, timestamp) {
    const operation = { version: 1, operation_id: input.operationId || IDs.uuid(), actor_id: actor.id,
      target_id: target.id, action: input.action, prior_state: stateFor('owner'),
      final_state: stateFor('keeper', input.action === 'remove_owner_access', input.action === 'remove_owner_access'),
      base_revision: state.authorityRevision, committed_revision: state.authorityRevision + 1,
      phase: 'pending_committed', created_at: timestamp, updated_at: timestamp,
      actor_label: input.actorLabel, subject_label: input.subjectLabel,
      checkpoints: { sqlite_cleaned_at: null, cleanup_checkpointed_at: null, authority_finalized_at: null,
        audit_published_at: null, continuity_published_at: null },
      audit_events: [], audit_published_event_ids: [], continuity_event: null };
    operation.audit_events.push(auditEvent(operation, 'request'), auditEvent(operation, 'pending'));
    if (actor.id === target.id) operation.audit_events.push(auditEvent(operation, 'self_removal'));
    operation.continuity_event = continuityEvent(operation);
    return operation;
  }
  function prunable(state, operation) {
    return ['complete', 'denied'].includes(operation.phase) &&
      operation.audit_events.every(item => operation.audit_published_event_ids.includes(item.eventId)) &&
      (operation.phase === 'denied' || !state.continuityOutbox.some(item => item.event_id === operation.continuity_event?.event_id));
  }
  function prune(state, extra = 1) {
    const operations = [...state.operations];
    while (operations.length + extra > MAX_OPERATIONS) {
      const index = operations.findIndex(operation => prunable(state, operation));
      if (index < 0) return null;
      operations.splice(index, 1);
    }
    return operations;
  }
  async function publishOutstanding(operation) {
    for (const event of operation.audit_events) {
      if (operation.audit_published_event_ids.includes(event.eventId)) continue;
      await publishAudit(event);
      crashInjector('after_audit_publish');
      const state = repository.load();
      operation = state.operations.find(item => item.operation_id === operation.operation_id);
      operation = { ...operation, audit_published_event_ids: [...operation.audit_published_event_ids, event.eventId], updated_at: now() };
      saveOperation(state, operation);
    }
    return operation;
  }
  async function publishContinuity(operation) {
    const event = operation.continuity_event;
    if (!event) return;
    const state = repository.load();
    const retained = state.continuityOutbox.find(item => item.event_id === event?.event_id);
    if (retained) {
      await publishContinuityDependency(event);
      crashInjector('after_continuity_publication');
      const latest = repository.load();
      const matching = latest.continuityOutbox.find(item => item.event_id === event.event_id);
      if (matching && (matching.timestamp !== event.timestamp || matching.transition !== event.transition ||
        matching.actor_label !== event.actor_label || matching.subject_label !== event.subject_label)) {
        const error = new Error(`Keeper continuity conflict: event_id "${event.event_id}" already exists with different content.`);
        error.code = 'KEEPER_CONTINUITY_CONFLICT'; error.event_id = event.event_id; throw error;
      }
      repository.save({ ...latest, continuityOutbox: latest.continuityOutbox.filter(item => item.event_id !== event.event_id) });
      return;
    }
    if (operation.checkpoints.continuity_published_at === null) await publishContinuityDependency(event);
  }
  async function advance(operationId) {
    let state = repository.load(); validateState(state);
    let operation = state.operations.find(item => item.operation_id === operationId);
    if (!operation) return denied('OWNER_OPERATION_NOT_FOUND');
    if (['complete', 'denied'].includes(operation.phase)) {
      operation = await publishOutstanding(operation);
      await publishContinuity(operation);
      return { status: operation.phase === 'complete' ? 200 : 403, operation_id: operationId, phase: operation.phase };
    }
    if (operation.phase === 'pending_committed') {
      try { await credentialCleanup(operation); } catch (error) {
        if (error?.message?.startsWith('crash:')) throw error;
        state = repository.load(); operation = state.operations.find(item => item.operation_id === operationId);
        operation = appendAuditEvent(operation, 'failure');
        saveOperation(state, operation);
        await publishOutstanding(operation);
        return { status: 202, operation_id: operationId, phase: 'pending_committed', pending: true };
      }
      crashInjector('after_cleanup_return');
      const timestamp = now(); operation = { ...operation, phase: 'sqlite_cleaned', updated_at: timestamp,
        checkpoints: { ...operation.checkpoints, sqlite_cleaned_at: timestamp } };
      saveOperation(state, operation);
    }
    state = repository.load(); operation = state.operations.find(item => item.operation_id === operationId);
    if (operation.phase === 'sqlite_cleaned') {
      const timestamp = now(); operation = { ...operation, phase: 'cleanup_checkpointed', updated_at: timestamp,
        checkpoints: { ...operation.checkpoints, cleanup_checkpointed_at: timestamp } };
      saveOperation(state, operation); crashInjector('after_cleanup_checkpoint');
    }
    state = repository.load(); operation = state.operations.find(item => item.operation_id === operationId);
    if (operation.phase === 'cleanup_checkpointed') {
      const timestamp = now(); operation = { ...appendAuditEvent(operation, 'completion'), phase: 'authority_finalized', updated_at: timestamp,
        checkpoints: { ...operation.checkpoints, authority_finalized_at: timestamp } };
      repository.save({ ...state,
        users: state.users.map(user => user.id === operation.target_id ? { ...user, ...operation.final_state } : user),
        continuityOutbox: state.continuityOutbox.some(item => item.event_id === operation.continuity_event.event_id)
          ? state.continuityOutbox : [...state.continuityOutbox, operation.continuity_event],
        operations: state.operations.map(item => item.operation_id === operationId ? operation : item) });
      crashInjector('after_authority_save');
    }
    state = repository.load(); operation = state.operations.find(item => item.operation_id === operationId);
    operation = await publishOutstanding(operation);
    state = repository.load(); operation = state.operations.find(item => item.operation_id === operationId);
    await publishContinuity(operation);
    const timestamp = now(); operation = { ...operation, phase: 'complete', updated_at: timestamp,
      checkpoints: { ...operation.checkpoints, audit_published_at: timestamp, continuity_published_at: timestamp } };
    saveOperation(state, operation); crashInjector('after_continuity_publish');
    return { status: 200, operation_id: operationId, phase: 'complete' };
  }
  async function recordFinalOwnerDenial(state, input, actor, target) {
    const operations = prune(state); if (!operations) return { status: 503, code: 'OWNER_OPERATION_CAPACITY' };
    const timestamp = now(); const operation = buildOperation(state, input, actor, target, timestamp);
    operation.phase = 'denied'; operation.committed_revision = state.authorityRevision;
    operation.audit_events = [auditEvent(operation, 'request'), auditEvent(operation, 'final_owner_denial')];
    operation.continuity_event = null;
    repository.save({ ...state, operations: [...operations, operation] });
    try { await publishOutstanding(operation); } catch (_error) { /* durable denial audit replays at readiness */ }
    return denied('FINAL_OWNER_REQUIRED');
  }
  async function run(input) {
    let state = repository.load(); validateState(state);
    const existing = state.operations.find(item => item.operation_id === input?.operationId);
    if (existing) return advance(existing.operation_id);
    const actor = state.users.find(user => user.id === input?.actorId);
    const target = state.users.find(user => user.id === input?.targetId);
    const transition = TRANSITIONS[input?.action];
    if (!actor || !target || !transition || !['demote_owner', 'remove_owner_access'].includes(input.action) ||
      !input.sessionId || !label(input.actorLabel) || !label(input.subjectLabel)) return denied('OWNER_MUTATION_DENIED');
    if (state.operations.some(item => !['complete', 'denied'].includes(item.phase))) return denied('OWNER_MUTATION_IN_PROGRESS');
    if (!grantStore?.consume(input.grant, { actorUserId: actor.id, sessionId: input.sessionId, targetId: target.id,
      action: input.action, finalRole: transition.finalRole, authorityRevision: input.authorityRevision })) return denied('OWNER_MUTATION_DENIED');
    if (input.authorityRevision !== state.authorityRevision || !activeOwner(actor) || !activeOwner(target) ||
      !liveSession(state, actor.id, input.sessionId, now())) return denied('OWNER_MUTATION_DENIED');
    if (state.users.filter(activeOwner).length <= 1) return recordFinalOwnerDenial(state, input, actor, target);
    if (state.continuityOutbox.length >= MAX_CONTINUITY_OUTBOX) return { status: 503, code: 'OWNER_CONTINUITY_OUTBOX_FULL' };
    try { await cleanupReady(); } catch (_error) { return { status: 503, code: 'OWNER_CREDENTIAL_CLEANUP_UNAVAILABLE' }; }
    state = repository.load(); validateState(state);
    const liveActor = state.users.find(user => user.id === input.actorId);
    const liveTarget = state.users.find(user => user.id === input.targetId);
    if (input.authorityRevision !== state.authorityRevision || !activeOwner(liveActor) || !activeOwner(liveTarget) ||
        !liveSession(state, liveActor.id, input.sessionId, now()) ||
        state.operations.some(item => !['complete', 'denied'].includes(item.phase)) ||
        state.continuityOutbox.length >= MAX_CONTINUITY_OUTBOX) return denied('OWNER_MUTATION_DENIED');
    let operations = prune(state); if (!operations) return { status: 503, code: 'OWNER_OPERATION_CAPACITY' };
    const operation = buildOperation(state, input, liveActor, liveTarget, now());
    await reserveContinuity(operation.continuity_event);
    crashInjector('after_continuity_reservation');
    state = repository.load(); validateState(state);
    const reservedActor = state.users.find(user => user.id === input.actorId);
    const reservedTarget = state.users.find(user => user.id === input.targetId);
    if (input.authorityRevision !== state.authorityRevision || !activeOwner(reservedActor) || !activeOwner(reservedTarget) ||
        !liveSession(state, reservedActor.id, input.sessionId, now()) ||
        state.operations.some(item => !['complete', 'denied'].includes(item.phase)) ||
        state.continuityOutbox.length >= MAX_CONTINUITY_OUTBOX) {
      await cancelContinuity(operation.continuity_event); return denied('OWNER_MUTATION_DENIED');
    }
    operations = prune(state); if (!operations) { await cancelContinuity(operation.continuity_event); return { status: 503, code: 'OWNER_OPERATION_CAPACITY' }; }
    try { repository.save({ ...state, authorityRevision: state.authorityRevision + 1,
      users: state.users.map(user => user.id === target.id ? { ...user, revocation_pending: true } : user),
      sessions: state.sessions.filter(item => item.userId !== target.id),
      resetTokens: state.resetTokens.filter(item => item.userId !== target.id), operations: [...operations, operation] }); }
    catch (error) { await cancelContinuity(operation.continuity_event); throw error; }
    try {
      crashInjector('after_pending_save');
      const result = await advance(operation.operation_id);
      return { ...result, pendingCommitted: true, actorSessionRevoked: liveActor.id === liveTarget.id };
    } catch (error) {
      error.pendingCommitted = true; error.actorSessionRevoked = liveActor.id === liveTarget.id;
      error.operationId = operation.operation_id;
      error.phase = repository.load().operations.find(item => item.operation_id === operation.operation_id).phase;
      throw error;
    }
  }
  function authorize(input, includeTerminal = false) {
    const state = repository.load(); validateState(state);
    const operation = state.operations.find(item => item.operation_id === input?.operationId &&
      (includeTerminal || !['complete', 'denied'].includes(item.phase)));
    const actor = state.users.find(user => user.id === input?.actorId);
    return operation && operation.target_id !== actor?.id && activeOwner(actor) &&
      liveSession(state, actor.id, input.sessionId, now()) ? operation : null;
  }
  async function retry(input) {
    let operation = authorize(input); if (!operation) return denied('OWNER_OPERATION_DENIED');
    const state = repository.load(); operation = state.operations.find(item => item.operation_id === input.operationId);
    operation = appendAuditEvent(operation, 'retry');
    saveOperation(state, operation);
    return advance(input.operationId);
  }
  return {
    close: ownership.close,
    enqueue: queued, request: input => queued(() => run(input)), replay: id => queued(() => advance(id)),
    recover: () => queued(async () => { const state = repository.load(); const results = [];
      const retainedContinuityIds = new Set(); for (const event of state.continuityOutbox) retainedContinuityIds.add(event.event_id);
      for (const operation of state.operations.filter(item => !['complete', 'denied'].includes(item.phase) ||
        item.audit_events.some(event => !item.audit_published_event_ids.includes(event.eventId)) ||
        retainedContinuityIds.has(item.continuity_event?.event_id))) results.push(await advance(operation.operation_id));
      return results; }),
    ready: () => queued(async () => { const state = repository.load();
      const retainedContinuityIds = new Set(); for (const event of state.continuityOutbox) retainedContinuityIds.add(event.event_id);
      const pending = state.operations.filter(item => !['complete', 'denied'].includes(item.phase) ||
        item.audit_events.some(event => !item.audit_published_event_ids.includes(event.eventId)) ||
        retainedContinuityIds.has(item.continuity_event?.event_id));
      if (pending.some(item => !['complete', 'denied'].includes(item.phase))) await cleanupReady(); const results = [];
      for (const operation of pending) results.push(await advance(operation.operation_id));
      return results; }),
    retry: input => queued(() => retry(input)),
    status: input => queued(() => { const operation = authorize(input, true); return operation ? {
      status: operation.phase === 'complete' ? 200 : operation.phase === 'denied' ? 403 : 202,
      operation_id: operation.operation_id, phase: operation.phase
    } : denied('OWNER_OPERATION_DENIED'); })
  };
}

module.exports = { createOwnerAuthorityCoordinator };
