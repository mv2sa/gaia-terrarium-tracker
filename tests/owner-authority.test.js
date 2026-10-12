'use strict';

const { createOwnerAuthorityCoordinator } = require('../lib/owner-authority');
const { validateState } = require('../lib/owner-authority-schema');

const UUIDS = Array.from({ length: 20 }, (_, index) => `00000000-0000-4000-8000-${String(index + 1).padStart(12, '0')}`);
const owner = (id, extra = {}) => ({ id, role: 'owner', disabled: false, removed: false, revocation_pending: false, password: { hash: id }, ...extra });
const baseState = () => ({ version: 3, authorityRevision: 4,
  users: [owner(UUIDS[0]), owner(UUIDS[1]), owner(UUIDS[2])],
  sessions: [
    { id: 'actor-session', userId: UUIDS[0], expiresAt: '2099-01-01T00:00:00.000Z' },
    { id: 'target-session', userId: UUIDS[1], expiresAt: '2099-01-01T00:00:00.000Z' },
    { id: 'other-session', userId: UUIDS[2], expiresAt: '2099-01-01T00:00:00.000Z' }
  ], resetTokens: [{ userId: UUIDS[1], tokenHash: 'reset', expiresAt: '2099-01-01T00:00:00.000Z' }],
  auditOutbox: [], continuityOutbox: [], operations: [] });

function harness(options = {}) {
  let current = structuredClone(options.state || baseState());
  let idIndex = 3;
  const cleanup = []; const audit = []; const continuity = [];
  const repository = { load: () => structuredClone(current), save: next => { current = structuredClone(next); } };
  const coordinator = createOwnerAuthorityCoordinator({ repository,
    runtimeLifecycle: options.runtimeLifecycle,
    clock: () => new Date('2026-01-01T00:00:00.000Z'), IDs: { uuid: () => UUIDS[idIndex++] },
    grantStore: options.grantStore || { consume: () => true },
    credentialCleanup: async operation => { cleanup.push(operation.operation_id); },
    publishAudit: async event => { if (!audit.includes(event.eventId)) audit.push(event.eventId); },
    publishContinuity: async event => { if (!continuity.includes(event.event_id)) continuity.push(event.event_id); },
    reserveContinuity: options.reserveContinuity,
    cancelContinuity: options.cancelContinuity,
    crashInjector: options.crashInjector || (() => {}) });
  const input = { actorId: UUIDS[0], targetId: UUIDS[1], sessionId: 'actor-session',
    action: 'demote_owner', grant: 'grant', authorityRevision: 4, actorLabel: 'Current owner', subjectLabel: 'Next owner' };
  return { coordinator, input, get state() { return structuredClone(current); }, cleanup, audit, continuity };
}

test('requires capabilities and supports safe defaults', async () => {
  expect(() => createOwnerAuthorityCoordinator({})).toThrow('capabilities');
  let current = baseState();
  const coordinator = createOwnerAuthorityCoordinator({
    repository: { load: () => current, save: next => { current = next; } },
    grantStore: { consume: () => true }, credentialCleanup: async () => {},
    publishAudit: async () => {}, publishContinuity: async () => {}
  });
  const result = await coordinator.request({ actorId: UUIDS[0], targetId: UUIDS[1], sessionId: 'actor-session',
    action: 'demote_owner', grant: 'g', authorityRevision: 4, actorLabel: 'A', subjectLabel: 'B' });
  expect(result.status).toBe(200);
  expect(await coordinator.replay(result.operation_id)).toMatchObject({ status: 200, phase: 'complete' });
  expect(await coordinator.recover()).toEqual([]);
  await expect(coordinator.close()).resolves.toBeUndefined();
});

test.each([false, true])('shutdown checks unresolved committed authority after request retry=%s', async retry => {
  const { createRuntimeLifecycle } = require('../lib/runtime-lifecycle');
  const runtimeLifecycle = createRuntimeLifecycle();
  let crashed = false;
  const value = harness({ runtimeLifecycle, crashInjector: point => {
    if (!crashed && point === 'after_pending_save') { crashed = true; throw new Error('interrupted'); }
  } });
  await expect(value.coordinator.request(value.input)).rejects.toThrow('interrupted');
  if (retry) {
    const operationId = value.state.operations[0].operation_id;
    expect(await value.coordinator.replay(operationId)).toMatchObject({ status: 200, phase: 'complete' });
  }
  expect((await runtimeLifecycle.shutdown('test')).status).toBe(retry ? 'drained' : 'failed');
});

test('readiness stays lazy without pending work and cleanup preflight runs before mutation', async () => {
  const calls = []; let current = baseState();
  const coordinator = createOwnerAuthorityCoordinator({ repository: { load: () => current, save: next => { current = next; } },
    grantStore: { consume: () => true }, cleanupReady: async () => { calls.push('ready'); },
    credentialCleanup: async () => { calls.push('cleanup'); }, publishAudit: async () => {} });
  await coordinator.ready();
  expect(calls).toEqual([]);
  await coordinator.request({ actorId: UUIDS[0], targetId: UUIDS[1], sessionId: 'actor-session',
    action: 'demote_owner', grant: 'g', authorityRevision: 4, actorLabel: 'A', subjectLabel: 'B' });
  expect(calls[0]).toBe('ready');
});

test('readiness preflights cleanup and replays pending work before returning', async () => {
  let crashed = false;
  const seeded = harness({ crashInjector: point => { if (!crashed && point === 'after_pending_save') { crashed = true; throw new Error('crash'); } } });
  await expect(seeded.coordinator.request(seeded.input)).rejects.toThrow('crash');
  let current = seeded.state; const calls = [];
  const coordinator = createOwnerAuthorityCoordinator({ repository: { load: () => structuredClone(current), save: next => { current = structuredClone(next); } },
    grantStore: { consume: () => true }, cleanupReady: async () => { calls.push('ready'); },
    credentialCleanup: async () => { calls.push('cleanup'); }, publishAudit: async () => {} });
  await coordinator.ready();
  expect(calls).toEqual(['ready', 'cleanup']); expect(current.operations[0].phase).toBe('complete');
});

test('readiness republishes terminal audit evidence without opening credential cleanup', async () => {
  const seeded = harness(); await seeded.coordinator.request(seeded.input);
  let current = seeded.state; current.operations[0].audit_published_event_ids = [];
  const calls = [];
  const coordinator = createOwnerAuthorityCoordinator({ repository: { load: () => structuredClone(current), save: next => { current = structuredClone(next); } },
    grantStore: { consume: () => true }, cleanupReady: async () => { calls.push('ready'); },
    credentialCleanup: async () => {}, publishAudit: async event => { calls.push(event.eventId); } });
  await coordinator.ready();
  expect(calls).toHaveLength(current.operations[0].audit_events.length);
  expect(current.operations[0].audit_published_event_ids).toHaveLength(current.operations[0].audit_events.length);
});

test('cleanup readiness failure denies before the pending authority commit', async () => {
  const test = harness();
  let current = test.state;
  const coordinator = createOwnerAuthorityCoordinator({ repository: { load: () => structuredClone(current), save: next => { current = next; } },
    grantStore: { consume: () => true }, cleanupReady: async () => { throw new Error('offline'); },
    credentialCleanup: async () => {}, publishAudit: async () => {} });
  await expect(coordinator.request(test.input)).resolves.toMatchObject({ status: 503, code: 'OWNER_CREDENTIAL_CLEANUP_UNAVAILABLE' });
  expect(current.operations).toEqual([]); expect(current.authorityRevision).toBe(4);
});

test('reloads and revalidates authority after awaited cleanup readiness', async () => {
  let current = baseState();
  const coordinator = createOwnerAuthorityCoordinator({ repository: { load: () => structuredClone(current), save: next => { current = structuredClone(next); } },
    grantStore: { consume: () => true }, cleanupReady: async () => {
      current = { ...current, authorityRevision: 5, sessions: [...current.sessions,
        { id: 'concurrent', userId: UUIDS[2], expiresAt: '2099-01-01T00:00:00.000Z' }] };
    }, credentialCleanup: async () => {}, publishAudit: async () => {} });
  await expect(coordinator.request(harness().input)).resolves.toMatchObject({ status: 403, code: 'OWNER_MUTATION_DENIED' });
  expect(current.authorityRevision).toBe(5); expect(current.sessions.some(item => item.id === 'concurrent')).toBe(true);
  expect(current.operations).toEqual([]);
});

test('full continuity outbox denies before cleanup or pending commit', async () => {
  const state = baseState(); state.continuityOutbox = Array.from({ length: 1000 }, (_item, index) => ({
    version: 1, event_id: `00000000-0000-4000-8006-${String(index + 1).padStart(12, '0')}`,
    timestamp: '2026-01-01T00:00:00.000Z', transition: 'owner_demoted', actor_label: 'A', subject_label: 'B' }));
  const test = harness({ state });
  await expect(test.coordinator.request(test.input)).resolves.toMatchObject({ status: 503, code: 'OWNER_CONTINUITY_OUTBOX_FULL' });
  expect(test.cleanup).toEqual([]); expect(test.state.operations).toEqual([]);
});

test('continuity capacity rejection occurs before pending commit and credential cleanup', async () => {
  const test = harness({ reserveContinuity: async () => {
    throw Object.assign(new Error('full'), { code: 'KEEPER_CONTINUITY_CAP_EXCEEDED' });
  } });
  await expect(test.coordinator.request(test.input)).rejects.toMatchObject({ code: 'KEEPER_CONTINUITY_CAP_EXCEEDED' });
  expect(test.state.authorityRevision).toBe(4);
  expect(test.state.operations).toEqual([]);
  expect(test.cleanup).toEqual([]);
});

test('pending cleanup retry retains one reservation and final publication completes once', async () => {
  let offline = true; const reserved = new Map(); const published = [];
  const reserve = jest.fn(async event => { reserved.set(event.event_id, structuredClone(event)); });
  let current = baseState(); let idIndex = 3;
  const coordinator = createOwnerAuthorityCoordinator({
    repository: { load: () => structuredClone(current), save: next => { current = structuredClone(next); } },
    clock: () => new Date('2026-01-01T00:00:00.000Z'), IDs: { uuid: () => UUIDS[idIndex++] },
    grantStore: { consume: () => true }, reserveContinuity: reserve,
    cancelContinuity: async event => { reserved.delete(event.event_id); },
    credentialCleanup: async () => { if (offline) throw new Error('offline'); }, publishAudit: async () => {},
    publishContinuity: async event => { published.push(event.event_id); reserved.delete(event.event_id); }
  });
  const pending = await coordinator.request(harness().input);
  expect(pending.status).toBe(202); expect(reserved.size).toBe(1); expect(reserve).toHaveBeenCalledTimes(1);
  offline = false; await coordinator.recover();
  expect(current.operations[0].phase).toBe('complete'); expect(reserved.size).toBe(0);
  expect(published).toEqual([current.operations[0].continuity_event.event_id]);
});

test('post-reservation stale authority and repository write failure cancel exact reservation', async () => {
  const cancelled = [];
  let current = baseState();
  const stale = createOwnerAuthorityCoordinator({ repository: { load: () => structuredClone(current), save: next => { current = structuredClone(next); } },
    grantStore: { consume: () => true }, credentialCleanup: async () => {}, publishAudit: async () => {},
    reserveContinuity: async () => { current.authorityRevision += 1; }, cancelContinuity: async event => cancelled.push(event.event_id) });
  await expect(stale.request(harness().input)).resolves.toMatchObject({ code: 'OWNER_MUTATION_DENIED' });
  expect(cancelled).toHaveLength(1);

  current = baseState(); let saves = 0;
  const failing = createOwnerAuthorityCoordinator({ repository: { load: () => structuredClone(current), save: next => {
    saves += 1; if (saves === 1) throw new Error('disk'); current = structuredClone(next);
  } }, grantStore: { consume: () => true }, credentialCleanup: async () => {}, publishAudit: async () => {},
  reserveContinuity: async () => {}, cancelContinuity: async event => cancelled.push(event.event_id) });
  await expect(failing.request(harness().input)).rejects.toThrow('disk');
  expect(cancelled).toHaveLength(2);
});

test('default cancellation hook safely handles stale state after reservation', async () => {
  let current = baseState();
  const coordinator = createOwnerAuthorityCoordinator({ repository: { load: () => structuredClone(current),
    save: next => { current = structuredClone(next); } }, grantStore: { consume: () => true },
  credentialCleanup: async () => {}, publishAudit: async () => {}, reserveContinuity: async () => {
    current.authorityRevision += 1;
  } });
  await expect(coordinator.request(harness().input)).resolves.toMatchObject({ code: 'OWNER_MUTATION_DENIED' });
});

test('post-reservation operation capacity failure cancels the exact reservation', async () => {
  const oneOwner = baseState(); oneOwner.users = [oneOwner.users[0]]; oneOwner.sessions = [oneOwner.sessions[0]];
  oneOwner.resetTokens = [];
  const seed = harness({ state: oneOwner }); await seed.coordinator.request({ ...seed.input, targetId: UUIDS[0] });
  const denied = seed.state.operations[0];
  let current = baseState(); const cancelled = [];
  const deniedRecord = index => {
    const operationId = `00000000-0000-4000-a100-${String(index + 1).padStart(12, '0')}`;
    return { ...structuredClone(denied), operation_id: operationId,
      audit_events: denied.audit_events.map((audit, auditIndex) => ({ ...audit,
        eventId: `00000000-0000-4000-b100-${String(index * 2 + auditIndex + 1).padStart(12, '0')}`,
        operationId })),
      audit_published_event_ids: [] };
  };
  current.operations = Array.from({ length: 99 }, (_v, index) => deniedRecord(index));
  const coordinator = createOwnerAuthorityCoordinator({ repository: { load: () => structuredClone(current),
    save: next => { current = structuredClone(next); } }, grantStore: { consume: () => true },
    credentialCleanup: async () => {}, publishAudit: async () => {}, reserveContinuity: async () => {
      current.operations.push(deniedRecord(99));
    }, cancelContinuity: async event => cancelled.push(event.event_id) });
  await expect(coordinator.request(harness().input)).resolves.toMatchObject({ code: 'OWNER_OPERATION_CAPACITY' });
  expect(cancelled).toHaveLength(1);
});

test('commits pending atomically, revokes local credentials, and finalizes without another revision', async () => {
  const test = harness();
  const result = await test.coordinator.request(test.input);
  expect(result).toMatchObject({ status: 200, phase: 'complete', pendingCommitted: true, actorSessionRevoked: false });
  expect(test.state.authorityRevision).toBe(5);
  expect(test.state.users[1]).toMatchObject({ role: 'keeper', disabled: false, removed: false, revocation_pending: false, password: { hash: UUIDS[1] } });
  expect(test.state.sessions.map(session => session.id)).toEqual(['actor-session', 'other-session']);
  expect(test.state.resetTokens).toEqual([]);
  expect(test.cleanup).toHaveLength(1); expect(test.audit).toHaveLength(3);
  expect(test.state.continuityOutbox).toHaveLength(0);
});

test('returns truthful pending for recoverable cleanup failure and later readiness converges', async () => {
  let fail = true; let current = baseState(); let idIndex = 3;
  const coordinator = createOwnerAuthorityCoordinator({
    repository: { load: () => structuredClone(current), save: next => { current = structuredClone(next); } },
    clock: () => new Date('2026-01-01T00:00:00.000Z'), IDs: { uuid: () => UUIDS[idIndex++] },
    grantStore: { consume: () => true },
    credentialCleanup: async () => { if (fail) throw Object.assign(new Error('temporarily unavailable'), { recoverable: true }); },
    publishAudit: async () => {}, publishContinuity: async () => {}
  });
  const input = { actorId: UUIDS[0], targetId: UUIDS[1], sessionId: 'actor-session', action: 'demote_owner',
    grant: 'grant', authorityRevision: 4, actorLabel: 'Actor', subjectLabel: 'Subject' };
  await expect(coordinator.request(input)).resolves.toMatchObject({ status: 202, phase: 'pending_committed', pending: true });
  expect(current.users[1].revocation_pending).toBe(true);
  fail = false; await coordinator.recover();
  expect(current.operations[0].phase).toBe('complete');
});

test('converts cleanup faults to truthful pending and exposes shared queue', async () => {
  let current = baseState(); let idIndex = 3;
  const coordinator = createOwnerAuthorityCoordinator({
    repository: { load: () => structuredClone(current), save: next => { current = structuredClone(next); } },
    clock: () => new Date('2026-01-01T00:00:00.000Z'), IDs: { uuid: () => UUIDS[idIndex++] },
    grantStore: { consume: () => true }, credentialCleanup: async () => { throw new Error('fatal cleanup'); },
    publishAudit: async () => {}, publishContinuity: async () => {}
  });
  const input = { actorId: UUIDS[0], targetId: UUIDS[1], sessionId: 'actor-session', action: 'demote_owner',
    grant: 'grant', authorityRevision: 4, actorLabel: 'Actor', subjectLabel: 'Subject' };
  await expect(coordinator.request(input)).resolves.toMatchObject({ status: 202, pendingCommitted: true,
    operation_id: expect.any(String), phase: 'pending_committed' });
  await expect(coordinator.enqueue(() => 'queued')).resolves.toBe('queued');
});

test('allows self-removal only with another owner and reports the revoked actor session', async () => {
  const test = harness();
  const result = await test.coordinator.request({ ...test.input, targetId: UUIDS[0], action: 'remove_owner_access', subjectLabel: 'Current owner' });
  expect(result.actorSessionRevoked).toBe(true);
  expect(test.state.users[0]).toMatchObject({ role: 'keeper', disabled: true, removed: true, revocation_pending: false });
  expect(test.state.sessions.some(session => session.userId === UUIDS[0])).toBe(false);
  expect(test.state.operations[0].continuity_event.transition).toBe('self_owner_access_removed');
});

test('annotates an after-pending-save self-removal crash for cookie clearing', async () => {
  let crashed = false;
  const test = harness({ crashInjector: point => { if (!crashed && point === 'after_pending_save') { crashed = true; throw new Error('crash:pending'); } } });
  await expect(test.coordinator.request({ ...test.input, targetId: UUIDS[0], subjectLabel: 'Current' })).rejects.toMatchObject({
    pendingCommitted: true, actorSessionRevoked: true, operationId: expect.any(String), phase: 'pending_committed'
  });
});

test('consumes a well-formed grant before stale-revision and final-owner denials', async () => {
  const bindings = [];
  const stale = harness({ grantStore: { consume: (_grant, binding) => (bindings.push(binding), true) } });
  expect(await stale.coordinator.request({ ...stale.input, authorityRevision: 3 })).toMatchObject({ code: 'OWNER_MUTATION_DENIED' });
  expect(bindings).toHaveLength(1);
  const state = baseState(); state.users = [state.users[0]]; state.sessions = [state.sessions[0]]; state.resetTokens = [];
  const final = harness({ state, grantStore: { consume: () => true } });
  expect(await final.coordinator.request({ ...final.input, targetId: UUIDS[0] })).toMatchObject({ code: 'FINAL_OWNER_REQUIRED' });
  expect(final.state.authorityRevision).toBe(4);
  expect(final.state.operations[0]).toMatchObject({ phase: 'denied', continuity_event: null });
  expect(final.state.operations[0].audit_events.map(event => event.outcome)).toEqual(['request', 'final_owner_denial']);
  expect(final.state.operations[0].audit_published_event_ids).toHaveLength(2);
});

test('rejects malformed, expired-session, missing-grant, and active-operation requests', async () => {
  const malformed = harness();
  expect(await malformed.coordinator.request({ ...malformed.input, actorLabel: '' })).toMatchObject({ code: 'OWNER_MUTATION_DENIED' });
  const expiredState = baseState(); expiredState.sessions[0].expiresAt = '2020-01-01T00:00:00.000Z';
  expect(await harness({ state: expiredState }).coordinator.request(harness().input)).toMatchObject({ code: 'OWNER_MUTATION_DENIED' });
  expect(await harness({ grantStore: { consume: () => false } }).coordinator.request(harness().input)).toMatchObject({ code: 'OWNER_MUTATION_DENIED' });
  const pending = harness();
  await expect(pending.coordinator.request(pending.input)).resolves.toMatchObject({ status: 200 });
  const state = pending.state; state.operations[0].phase = 'pending_committed'; state.operations[0].checkpoints = {
    sqlite_cleaned_at: null, cleanup_checkpointed_at: null, authority_finalized_at: null, audit_published_at: null, continuity_published_at: null };
  state.users[1] = owner(UUIDS[1], { revocation_pending: true });
  expect(await harness({ state }).coordinator.request({ ...pending.input, targetId: UUIDS[2] })).toMatchObject({ code: 'OWNER_MUTATION_IN_PROGRESS' });
});

for (const crashPoint of ['after_pending_save', 'after_cleanup_return', 'after_cleanup_checkpoint',
  'after_authority_save', 'after_audit_publish', 'after_continuity_publication', 'after_continuity_publish']) {
  test(`recovers idempotently after ${crashPoint}`, async () => {
    let crashed = false;
    const test = harness({ crashInjector: point => { if (!crashed && point === crashPoint) { crashed = true; throw new Error(`crash:${point}`); } } });
    await expect(test.coordinator.request(test.input)).rejects.toThrow(`crash:${crashPoint}`);
    const recovered = harness({ state: test.state });
    await recovered.coordinator.recover();
    expect(recovered.state.operations[0].phase).toBe('complete');
    expect(recovered.state.authorityRevision).toBe(5);
    expect(recovered.state.users[1]).toMatchObject({ role: 'keeper', revocation_pending: false });
    await recovered.coordinator.recover();
    expect(recovered.state.authorityRevision).toBe(5);
    expect(new Set(recovered.audit).size).toBe(recovered.audit.length);
    expect(new Set(recovered.continuity).size).toBe(recovered.continuity.length);
  });
}

test('continuity publication conflict keeps the exact outbox event pending for recovery', async () => {
  let current = baseState(); let idIndex = 3;
  const repository = { load: () => structuredClone(current), save: next => { current = structuredClone(next); } };
  const coordinator = createOwnerAuthorityCoordinator({ repository,
    clock: () => new Date('2026-01-01T00:00:00.000Z'), IDs: { uuid: () => UUIDS[idIndex++] },
    grantStore: { consume: () => true }, credentialCleanup: async () => {}, publishAudit: async () => {},
    publishContinuity: async () => { throw Object.assign(new Error('different content'), { code: 'KEEPER_CONTINUITY_CONFLICT' }); } });
  await expect(coordinator.request(harness().input)).rejects.toMatchObject({ code: 'KEEPER_CONTINUITY_CONFLICT' });
  expect(current.operations[0].phase).toBe('authority_finalized');
  expect(current.continuityOutbox).toEqual([current.operations[0].continuity_event]);
  await expect(coordinator.ready()).rejects.toMatchObject({ code: 'KEEPER_CONTINUITY_CONFLICT' });
  expect(current.continuityOutbox).toEqual([current.operations[0].continuity_event]);
});

test('detects a same-ID coordinator outbox mutation after publication', async () => {
  let current = baseState(); let idIndex = 3;
  const repository = { load: () => structuredClone(current), save: next => { current = structuredClone(next); } };
  const coordinator = createOwnerAuthorityCoordinator({ repository,
    clock: () => new Date('2026-01-01T00:00:00.000Z'), IDs: { uuid: () => UUIDS[idIndex++] },
    grantStore: { consume: () => true }, credentialCleanup: async () => {}, publishAudit: async () => {},
    publishContinuity: async event => {
      current.continuityOutbox = current.continuityOutbox.map(item => item.event_id === event.event_id
        ? { ...item, subject_label: 'Changed after publication' } : item);
    } });
  await expect(coordinator.request(harness().input)).rejects.toMatchObject({ code: 'KEEPER_CONTINUITY_CONFLICT' });
  expect(current.continuityOutbox[0].subject_label).toBe('Changed after publication');
});

test('completed placeholder checkpoint republishes a retained event and accepts reordered keys', async () => {
  const seeded = harness(); await seeded.coordinator.request(seeded.input);
  const state = seeded.state; const event = state.operations[0].continuity_event;
  state.continuityOutbox = [{ subject_label: event.subject_label, actor_label: event.actor_label,
    transition: event.transition, timestamp: event.timestamp, event_id: event.event_id, version: event.version }];
  state.operations[0].checkpoints.continuity_published_at = '2026-01-01T00:00:00.000Z';
  const recovered = harness({ state });
  await recovered.coordinator.ready();
  expect(recovered.continuity).toEqual([event.event_id]);
  expect(recovered.state.continuityOutbox).toEqual([]);
});

test('publishes an authority-finalized operation whose outbox is already absent', async () => {
  const seeded = harness(); await seeded.coordinator.request(seeded.input);
  const state = seeded.state; const event = state.operations[0].continuity_event;
  state.operations[0].phase = 'authority_finalized';
  state.operations[0].checkpoints.audit_published_at = null;
  state.operations[0].checkpoints.continuity_published_at = null;
  const recovered = harness({ state });
  await recovered.coordinator.ready();
  expect(recovered.continuity).toEqual([event.event_id]);
});

test('binds status and retry to a different live active owner', async () => {
  let crashed = false;
  const test = harness({ crashInjector: point => { if (!crashed && point === 'after_pending_save') { crashed = true; throw new Error('crash'); } } });
  await expect(test.coordinator.request(test.input)).rejects.toThrow('crash');
  const operationId = test.state.operations[0].operation_id;
  expect(await test.coordinator.status({ operationId, actorId: UUIDS[1], sessionId: 'target-session' })).toMatchObject({ code: 'OWNER_OPERATION_DENIED' });
  expect(await test.coordinator.retry({ operationId, actorId: UUIDS[1], sessionId: 'target-session' })).toMatchObject({ code: 'OWNER_OPERATION_DENIED' });
  expect(await test.coordinator.status({ operationId, actorId: UUIDS[2], sessionId: 'other-session' })).toMatchObject({ status: 202 });
  expect(await test.coordinator.retry({ operationId, actorId: UUIDS[2], sessionId: 'other-session' })).toMatchObject({ status: 200 });
  expect(test.state.operations[0].audit_events.map(event => event.outcome)).toContain('retry');
  expect(test.state.operations[0].audit_events.map(event => event.outcome)).toContain('completion');
  expect(await test.coordinator.status({ operationId, actorId: UUIDS[2], sessionId: 'other-session' })).toMatchObject({ status: 200, phase: 'complete' });
  expect(await test.coordinator.replay('00000000-0000-4000-8000-999999999999')).toMatchObject({ code: 'OWNER_OPERATION_NOT_FOUND' });
});

test('persists a failure event before returning cleanup pending', async () => {
  const test = harness();
  test.coordinator.enqueue(() => undefined);
  const failing = createOwnerAuthorityCoordinator({
    repository: { load: () => test.state, save: () => {} }, grantStore: { consume: () => true },
    credentialCleanup: async () => { throw new Error('offline'); }, publishAudit: async () => {}
  });
  // Use the dedicated recoverable harness above for behavior; event presence is asserted from a writable repository.
  let current = baseState(); let index = 3;
  const writable = createOwnerAuthorityCoordinator({ repository: { load: () => structuredClone(current), save: next => { current = structuredClone(next); } },
    clock: () => new Date('2026-01-01T00:00:00.000Z'), IDs: { uuid: () => UUIDS[index++] },
    grantStore: { consume: () => true }, credentialCleanup: async () => { throw new Error('offline'); }, publishAudit: async () => {} });
  await expect(writable.request(test.input)).resolves.toMatchObject({ status: 202 });
  expect(current.operations[0].audit_events.map(event => event.outcome)).toEqual(['request', 'pending', 'failure']);
  void failing;
});

test('prunes fully durable terminal records and refuses when capacity is unprunable', async () => {
  const seed = harness(); await seed.coordinator.request(seed.input);
  const completed = seed.state.operations[0];
  const state = baseState();
  state.users[1] = { ...state.users[1], role: 'keeper' };
  state.operations = Array.from({ length: 100 }, (_, index) => {
    const id = `00000000-0000-4000-8001-${String(index + 1).padStart(12, '0')}`;
    return { ...structuredClone(completed), operation_id: id,
      audit_events: completed.audit_events.map((event, eventIndex) => ({ ...event,
        eventId: `00000000-0000-4000-8002-${String(index * 4 + eventIndex + 1).padStart(12, '0')}`, operationId: id })),
      audit_published_event_ids: completed.audit_events.map((_event, eventIndex) =>
        `00000000-0000-4000-8002-${String(index * 4 + eventIndex + 1).padStart(12, '0')}`) };
  });
  state.continuityOutbox = [];
  state.operations.forEach((operation, index) => { operation.continuity_event = { ...completed.continuity_event,
    event_id: `00000000-0000-4000-8003-${String(index + 1).padStart(12, '0')}` }; });
  const pruned = harness({ state });
  await expect(pruned.coordinator.request({ ...pruned.input, targetId: UUIDS[2], operationId: UUIDS[19] })).resolves.toMatchObject({ status: 200 });
  expect(pruned.state.operations).toHaveLength(100);

  const blockedState = structuredClone(state);
  blockedState.operations.forEach(operation => { operation.phase = 'pending_committed'; operation.audit_published_event_ids = []; });
  // Duplicate active targets are invalid, so use terminal-but-unpublished records to test capacity refusal.
  blockedState.operations.forEach(operation => { operation.phase = 'complete'; });
  blockedState.users.forEach(user => { user.revocation_pending = false; });
  const blocked = harness({ state: blockedState });
  await expect(blocked.coordinator.request({ ...blocked.input, targetId: UUIDS[2], operationId: UUIDS[19] })).resolves.toMatchObject({ status: 503, code: 'OWNER_OPERATION_CAPACITY' });

  const retainedState = structuredClone(state);
  retainedState.continuityOutbox = retainedState.operations.map(operation => operation.continuity_event);
  const retained = harness({ state: retainedState });
  await expect(retained.coordinator.request({ ...retained.input, targetId: UUIDS[2], operationId: UUIDS[19] }))
    .resolves.toMatchObject({ status: 503, code: 'OWNER_OPERATION_CAPACITY' });
});

test('prunes fully published denied records without continuity events', async () => {
  const state = baseState(); state.users = [state.users[0]]; state.sessions = [state.sessions[0]]; state.resetTokens = [];
  const seeded = harness({ state }); await seeded.coordinator.request({ ...seeded.input, targetId: UUIDS[0] });
  const denied = seeded.state.operations[0]; const full = baseState(); full.operations = Array.from({ length: 100 }, (_v, index) => ({
    ...structuredClone(denied), operation_id: `00000000-0000-4000-a000-${String(index + 1).padStart(12, '0')}`,
    audit_events: denied.audit_events.map((event, eventIndex) => ({ ...event,
      operationId: `00000000-0000-4000-a000-${String(index + 1).padStart(12, '0')}`,
      eventId: `00000000-0000-4000-b000-${String(index * 2 + eventIndex + 1).padStart(12, '0')}` })),
    audit_published_event_ids: denied.audit_events.map((_event, eventIndex) =>
      `00000000-0000-4000-b000-${String(index * 2 + eventIndex + 1).padStart(12, '0')}`)
  }));
  const pruned = harness({ state: full });
  await expect(pruned.coordinator.request(pruned.input)).resolves.toMatchObject({ status: 200 });
});

test('replays and reports denied records, and final-owner denial respects unprunable capacity', async () => {
  const oneOwner = baseState(); oneOwner.users = [oneOwner.users[0]]; oneOwner.sessions = [oneOwner.sessions[0]]; oneOwner.resetTokens = [];
  const deniedHarness = harness({ state: oneOwner });
  await deniedHarness.coordinator.request({ ...deniedHarness.input, targetId: UUIDS[0] });
  const operationId = deniedHarness.state.operations[0].operation_id;
  expect(await deniedHarness.coordinator.replay(operationId)).toMatchObject({ status: 403, phase: 'denied' });
  await expect(deniedHarness.coordinator.ready()).resolves.toEqual([]);
  const state = deniedHarness.state; state.sessions.push({ id: 'observer', userId: UUIDS[2], expiresAt: '2099-01-01T00:00:00.000Z' });
  state.users.push(owner(UUIDS[2]));
  const observer = harness({ state });
  expect(await observer.coordinator.status({ operationId, actorId: UUIDS[2], sessionId: 'observer' })).toMatchObject({ status: 403, phase: 'denied' });

  const full = structuredClone(oneOwner);
  full.operations = Array.from({ length: 100 }, (_unused, index) => {
    const operation = structuredClone(deniedHarness.state.operations[0]);
    operation.operation_id = `00000000-0000-4000-8004-${String(index + 1).padStart(12, '0')}`;
    operation.audit_events = operation.audit_events.map((event, eventIndex) => ({ ...event,
      operationId: operation.operation_id, eventId: `00000000-0000-4000-8005-${String(index * 2 + eventIndex + 1).padStart(12, '0')}` }));
    operation.audit_published_event_ids = [];
    return operation;
  });
  const blocked = harness({ state: full });
  expect(await blocked.coordinator.request({ ...blocked.input, targetId: UUIDS[0] })).toMatchObject({ status: 503, code: 'OWNER_OPERATION_CAPACITY' });
});

test('denial remains truthful when audit publication is temporarily unavailable', async () => {
  const state = baseState(); state.users = [state.users[0]]; state.sessions = [state.sessions[0]]; state.resetTokens = [];
  let current = state;
  const coordinator = createOwnerAuthorityCoordinator({ repository: { load: () => structuredClone(current), save: next => { current = structuredClone(next); } },
    grantStore: { consume: () => true }, credentialCleanup: async () => {}, publishAudit: async () => { throw new Error('audit offline'); } });
  await expect(coordinator.request({ ...harness().input, targetId: UUIDS[0] })).resolves.toMatchObject({ status: 403, code: 'FINAL_OWNER_REQUIRED' });
  expect(current.operations[0]).toMatchObject({ phase: 'denied', audit_published_event_ids: [] });
});

test('checkpoint writes preserve unrelated state added while cleanup awaits', async () => {
  let current = baseState(); let release;
  const cleanup = new Promise(resolve => { release = resolve; });
  const coordinator = createOwnerAuthorityCoordinator({ repository: { load: () => structuredClone(current), save: next => { current = structuredClone(next); } },
    grantStore: { consume: () => true }, credentialCleanup: async () => cleanup, publishAudit: async () => {} });
  const request = coordinator.request(harness().input);
  await new Promise(resolve => setImmediate(resolve));
  current.sessions.push({ id: 'concurrent', userId: UUIDS[2], expiresAt: '2099-01-01T00:00:00.000Z' });
  release(); await request;
  expect(current.sessions.some(session => session.id === 'concurrent')).toBe(true);
});

test('postcommit recovery tolerates later unrelated authority revisions', async () => {
  let crashed = false;
  const seeded = harness({ crashInjector: point => { if (!crashed && point === 'after_pending_save') { crashed = true; throw new Error('crash'); } } });
  await expect(seeded.coordinator.request(seeded.input)).rejects.toThrow('crash');
  const state = seeded.state; state.authorityRevision += 1;
  const recovered = harness({ state });
  await recovered.coordinator.recover();
  expect(recovered.state.operations[0].phase).toBe('complete');
  expect(recovered.state.authorityRevision).toBe(6);
});

test('retry and failure audit growth is bounded per operation and reserves completion capacity', async () => {
  let current = baseState(); let index = 3; let offline = true;
  const coordinator = createOwnerAuthorityCoordinator({ repository: { load: () => structuredClone(current), save: next => { current = structuredClone(next); } },
    clock: () => new Date('2026-01-01T00:00:00.000Z'), IDs: { uuid: () => `00000000-0000-4000-9000-${String(index++).padStart(12, '0')}` },
    grantStore: { consume: () => true }, credentialCleanup: async () => { if (offline) throw new Error('offline'); }, publishAudit: async () => {} });
  const first = await coordinator.request(harness().input); const operationId = first.operation_id;
  for (let attempt = 0; attempt < 80; attempt++) {
    await coordinator.retry({ operationId, actorId: UUIDS[2], sessionId: 'other-session' });
  }
  expect(current.operations[0].audit_events.length).toBeLessThanOrEqual(64);
  offline = false;
  await coordinator.retry({ operationId, actorId: UUIDS[2], sessionId: 'other-session' });
  expect(current.operations[0].phase).toBe('complete');
  expect(current.operations[0].audit_events).toHaveLength(64);
  expect(current.operations[0].audit_events.at(-1).outcome).toBe('completion');
});

test('audit-cap completion persists through the strict production validator', async () => {
  let current = baseState(); let index = 100; let offline = true;
  const repository = { load: () => structuredClone(current), save: next => {
    validateState(next); current = structuredClone(next);
  } };
  const coordinator = createOwnerAuthorityCoordinator({ repository,
    clock: () => new Date('2026-01-01T00:00:00.000Z'),
    IDs: { uuid: () => `00000000-0000-4000-a000-${String(index++).padStart(12, '0')}` },
    grantStore: { consume: () => true }, credentialCleanup: async () => { if (offline) throw new Error('offline'); },
    publishAudit: async () => {} });
  const first = await coordinator.request(harness().input);
  for (let attempt = 0; attempt < 80; attempt++) {
    await coordinator.retry({ operationId: first.operation_id, actorId: UUIDS[2], sessionId: 'other-session' });
  }
  offline = false;
  await coordinator.retry({ operationId: first.operation_id, actorId: UUIDS[2], sessionId: 'other-session' });
  expect(current.operations[0].phase).toBe('complete');
  expect(() => validateState(current)).not.toThrow();
});

test('propagates explicit crash-classified cleanup faults and deduplicates retained continuity', async () => {
  let current = baseState(); let index = 3;
  const coordinator = createOwnerAuthorityCoordinator({ repository: { load: () => structuredClone(current), save: next => { current = structuredClone(next); } },
    clock: () => new Date('2026-01-01T00:00:00.000Z'), IDs: { uuid: () => UUIDS[index++] },
    grantStore: { consume: () => true }, credentialCleanup: async () => { throw new Error('crash:cleanup'); }, publishAudit: async () => {} });
  await expect(coordinator.request(harness().input)).rejects.toThrow('crash:cleanup');

  const seeded = harness(); await seeded.coordinator.request(seeded.input);
  const state = seeded.state; const event = state.operations[0].continuity_event;
  state.operations[0].phase = 'cleanup_checkpointed';
  state.operations[0].checkpoints.authority_finalized_at = null;
  state.users[1] = owner(UUIDS[1], { revocation_pending: true });
  state.continuityOutbox = [event];
  const recovered = harness({ state }); await recovered.coordinator.recover();
  expect(recovered.state.continuityOutbox.filter(item => item.event_id === event.event_id)).toHaveLength(0);
});

test('resumes an existing pending operation idempotently', async () => {
  let crashed = false;
  const test = harness({ crashInjector: point => { if (!crashed && point === 'after_pending_save') { crashed = true; throw new Error('crash'); } } });
  await expect(test.coordinator.request(test.input)).rejects.toThrow('crash');
  const operationId = test.state.operations[0].operation_id;
  expect(await test.coordinator.request({ ...test.input, operationId })).toMatchObject({ status: 200, phase: 'complete' });
});

test('returns existing operation status and allows a later operation after completion', async () => {
  const test = harness();
  const first = await test.coordinator.request(test.input);
  expect(await test.coordinator.request({ ...test.input, operationId: first.operation_id })).toMatchObject({ status: 200, phase: 'complete' });
  const second = await test.coordinator.request({ ...test.input, actorId: UUIDS[2], sessionId: 'other-session',
    targetId: UUIDS[0], operationId: UUIDS[15], authorityRevision: 5, actorLabel: 'Third', subjectLabel: 'First' });
  expect(second.status).toBe(200);
  expect(test.state.authorityRevision).toBe(6);
});

test('completes a durably continuity-published operation without republishing', async () => {
  const seeded = harness();
  await seeded.coordinator.request(seeded.input);
  const state = seeded.state;
  state.operations[0].phase = 'continuity_published';
  const recovered = harness({ state });
  await recovered.coordinator.recover();
  expect(recovered.state.operations[0].phase).toBe('complete');
  expect(recovered.audit).toEqual([]); expect(recovered.continuity).toEqual([]);
});
