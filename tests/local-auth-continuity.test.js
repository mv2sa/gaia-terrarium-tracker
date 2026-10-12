'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { createLocalAuthService, emptyState, loadState, saveState } = require('../lib/local-auth');
const { createKeeperContinuityService } = require('../lib/services/keeper-continuity');
const { createReauthGrantStore } = require('../lib/reauth-grants');

const roots = [];
afterAll(() => roots.forEach(root => fs.rmSync(root, { recursive: true, force: true })));
function fixture(name) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), name)); roots.push(root);
  const setupTokenFile = path.join(root, 'setup-token'); fs.writeFileSync(setupTokenFile, 'setup');
  return { root, setupTokenFile };
}
const EVENT = { version: 1, event_id: '00000000-0000-4000-8000-000000000001',
  timestamp: '2026-01-01T00:00:00.000Z', transition: 'owner_promoted',
  actor_label: 'Actor', subject_label: 'Subject' };

test('readiness retains a continuity item mutated after publication', async () => {
  const { root, setupTokenFile } = fixture('local-auth-continuity-conflict-');
  const service = createLocalAuthService({ notesDir: root, setupTokenFile, publishContinuity: async event => {
    const state = loadState(service.filePath);
    state.continuityOutbox = state.continuityOutbox.map(item => item.event_id === event.event_id
      ? { ...item, subject_label: 'Changed after publication' } : item);
    saveState(service.filePath, state);
  } });
  saveState(service.filePath, { ...emptyState(), continuityOutbox: [EVENT] });
  await expect(service.ready()).resolves.toEqual([]);
  expect(service.humanAuthAvailable()).toBe(false);
  expect(loadState(service.filePath).continuityOutbox[0].subject_label).toBe('Changed after publication');
  await expect(service.close()).rejects.toThrow('Local Auth recovery remains incomplete');
});

test('readiness tolerates a continuity item removed concurrently after publication', async () => {
  const { root, setupTokenFile } = fixture('local-auth-continuity-removed-');
  const service = createLocalAuthService({ notesDir: root, setupTokenFile, publishContinuity: async event => {
    const state = loadState(service.filePath);
    saveState(service.filePath, { ...state,
      continuityOutbox: state.continuityOutbox.filter(item => item.event_id !== event.event_id) });
  } });
  saveState(service.filePath, { ...emptyState(), continuityOutbox: [EVENT] });
  await expect(service.ready()).resolves.toEqual([]);
  expect(service.humanAuthAvailable()).toBe(true);
  await expect(service.close()).resolves.toBeUndefined();
});

function adapter(authority) {
  const portable = event => { const { version: _version, ...value } = event; return value; };
  return { reserve: event => authority.reserveEvent(portable(event)),
    publish: async event => { const value = portable(event); await authority.reserveEvent(value); return authority.publishReservedEvent(value); },
    cancel: event => authority.cancelReservation(portable(event)),
    reconcile: events => authority.reconcileReservations(events.map(portable)) };
}

test('promotion reserves capacity before commit and rejects full authority without mutation', async () => {
  const { root, setupTokenFile } = fixture('local-auth-continuity-capacity-');
  const authority = { reserveEvent: jest.fn(async () => { throw Object.assign(new Error('full'), { code: 'KEEPER_CONTINUITY_CAP_EXCEEDED' }); }) };
  const grants = createReauthGrantStore(); const stateFile = path.join(root, 'state.json');
  saveState(stateFile, { ...emptyState(), authorityRevision: 1, users: [
    { id: 'owner', username: 'owner', role: 'owner', password: { salt: 'x', hash: 'x' } },
    { id: 'keeper', username: 'keeper', role: 'keeper', password: { salt: 'x', hash: 'x' } }],
  sessions: [{ id: 'session', userId: 'owner', expiresAt: '2099-01-01T00:00:00.000Z' }] });
  const before = loadState(stateFile); const service = createLocalAuthService({ notesDir: root, setupTokenFile,
    stateFile, reauthGrantStore: grants, reserveContinuity: event => authority.reserveEvent(event) });
  await expect(service.promoteKeeper({ grant: grants.issue({ actorUserId: 'owner', sessionId: 'session',
    targetId: 'keeper', action: 'promote_owner', finalRole: 'owner', authorityRevision: 1 }).grant,
  authorityRevision: 1, actorLabel: 'Owner', subjectLabel: 'Keeper', actorUserId: 'owner',
  targetUserId: 'keeper', sessionId: 'session' })).rejects.toMatchObject({ code: 'KEEPER_CONTINUITY_CAP_EXCEEDED' });
  expect(loadState(stateFile)).toEqual(before);
});

test('startup reconciles an abandoned pre-commit reservation without publishing an event', async () => {
  const { root, setupTokenFile } = fixture('local-auth-continuity-abandoned-');
  const authority = createKeeperContinuityService({ notesDir: root }); const bridge = adapter(authority);
  const event = { event_id: '00000000-0000-4000-8000-000000000099', timestamp: '2026-01-01T00:00:00.000Z',
    transition: 'owner_promoted', actor_label: 'Owner', subject_label: 'Keeper' };
  await authority.reserveEvent(event);
  const service = createLocalAuthService({ notesDir: root, setupTokenFile,
    publishContinuity: bridge.publish, reconcileContinuity: bridge.reconcile });
  await service.ready(); expect((await authority.snapshot()).events).toEqual([]);
  await expect(authority.reserveEvent({ ...event, actor_label: 'Different' })).resolves.toBeTruthy();
});

test('promotion cancels its reservation when live authority changes during the await', async () => {
  const { root, setupTokenFile } = fixture('local-auth-continuity-cancel-'); const stateFile = path.join(root, 'state.json');
  const grants = createReauthGrantStore(); const cancelled = [];
  saveState(stateFile, { ...emptyState(), authorityRevision: 1, users: [
    { id: 'owner', username: 'owner', role: 'owner' }, { id: 'keeper', username: 'keeper', role: 'keeper' }],
  sessions: [{ id: 'session', userId: 'owner', expiresAt: '2099-01-01T00:00:00.000Z' }] });
  const service = createLocalAuthService({ notesDir: root, setupTokenFile, stateFile, reauthGrantStore: grants,
    reserveContinuity: async () => { const state = loadState(stateFile); state.authorityRevision = 2; saveState(stateFile, state); },
    cancelContinuity: async event => { cancelled.push(event.event_id); } });
  const grant = grants.issue({ actorUserId: 'owner', sessionId: 'session', targetId: 'keeper',
    action: 'promote_owner', finalRole: 'owner', authorityRevision: 1 }).grant;
  await expect(service.promoteKeeper({ grant, authorityRevision: 1, actorLabel: 'Owner', subjectLabel: 'Keeper',
    actorUserId: 'owner', targetUserId: 'keeper', sessionId: 'session' })).resolves.toMatchObject({ status: 403 });
  expect(cancelled).toHaveLength(1); expect(loadState(stateFile).users[1].role).toBe('keeper');
});

test.each(['\ud800', '\udc00', '\ud800A'])('persisted outbox rejects malformed surrogate %p', value => {
  const { root, setupTokenFile } = fixture('local-auth-continuity-surrogate-');
  const service = createLocalAuthService({ notesDir: root, setupTokenFile });
  expect(() => saveState(service.filePath, { ...emptyState(), continuityOutbox: [{ ...EVENT, actor_label: value }] }))
    .toThrow('continuity outbox');
});

test('persisted outbox rejects padded and C1 labels while accepting a valid surrogate pair', () => {
  const { root, setupTokenFile } = fixture('local-auth-continuity-labels-');
  const service = createLocalAuthService({ notesDir: root, setupTokenFile });
  for (const actor_label of [' padded ', 'A\u0085B']) {
    expect(() => saveState(service.filePath, { ...emptyState(), continuityOutbox: [{ ...EVENT, actor_label }] }))
      .toThrow('continuity outbox');
  }
  expect(() => saveState(service.filePath, { ...emptyState(), continuityOutbox: [{ ...EVENT, actor_label: 'Keeper 😀' }] }))
    .not.toThrow();
});

test('startup ownership includes non-denied operation continuity events', async () => {
  const { root, setupTokenFile } = fixture('local-auth-continuity-operation-owner-'); const seen = [];
  const actorId = '00000000-0000-4000-8000-00000000000a';
  const targetId = '00000000-0000-4000-8000-00000000000b';
  const operationEvent = { ...EVENT, event_id: '00000000-0000-4000-8000-000000000002', transition: 'owner_demoted' };
  const ownerAuthority = { ready: jest.fn(async () => []) };
  const service = createLocalAuthService({ notesDir: root, setupTokenFile, ownerAuthority,
    reconcileContinuity: async events => { seen.push(...events); } });
  const operation = { version: 1, operation_id: '00000000-0000-4000-8000-000000000010', actor_id: actorId, target_id: targetId,
    action: 'demote_owner', prior_state: { role: 'owner', disabled: false, removed: false, revocation_pending: false },
    final_state: { role: 'keeper', disabled: false, removed: false, revocation_pending: false }, base_revision: 0,
    committed_revision: 1, phase: 'complete', created_at: EVENT.timestamp, updated_at: EVENT.timestamp,
    actor_label: 'Actor', subject_label: 'Subject', checkpoints: { sqlite_cleaned_at: EVENT.timestamp,
      cleanup_checkpointed_at: EVENT.timestamp, authority_finalized_at: EVENT.timestamp,
      audit_published_at: EVENT.timestamp, continuity_published_at: EVENT.timestamp }, audit_events: [],
    audit_published_event_ids: [], continuity_event: operationEvent };
  saveState(service.filePath, { ...emptyState(), authorityRevision: 1,
    users: [{ id: actorId, username: 'actor', role: 'owner', disabled: false, removed: false, revocation_pending: false },
      { id: targetId, username: 'target', role: 'keeper', disabled: false, removed: false, revocation_pending: false }],
    operations: [operation] });
  await service.ready(); expect(seen).toEqual([operationEvent]);
});

test('startup ownership excludes denied operations without continuity events', async () => {
  const { root, setupTokenFile } = fixture('local-auth-continuity-denied-'); const seen = [];
  const service = createLocalAuthService({ notesDir: root, setupTokenFile,
    reconcileContinuity: async events => { seen.push(...events); } });
  const actorId = '00000000-0000-4000-8000-00000000000a';
  const targetId = '00000000-0000-4000-8000-00000000000b';
  const denied = { version: 1, operation_id: '00000000-0000-4000-8000-000000000010', actor_id: actorId,
    target_id: targetId, action: 'demote_owner', prior_state: { role: 'owner', disabled: false, removed: false, revocation_pending: false },
    final_state: { role: 'keeper', disabled: false, removed: false, revocation_pending: false }, base_revision: 0,
    committed_revision: 0, phase: 'denied', created_at: EVENT.timestamp, updated_at: EVENT.timestamp,
    actor_label: 'Actor', subject_label: 'Subject', checkpoints: { sqlite_cleaned_at: null,
      cleanup_checkpointed_at: null, authority_finalized_at: null, audit_published_at: null,
      continuity_published_at: null }, audit_events: [], audit_published_event_ids: [], continuity_event: null };
  saveState(service.filePath, { ...emptyState(), users: [
    { id: actorId, username: 'actor', role: 'owner', disabled: false, removed: false, revocation_pending: false },
    { id: targetId, username: 'target', role: 'owner', disabled: false, removed: false, revocation_pending: false }],
  operations: [denied] });
  await service.ready(); expect(seen).toEqual([]);
});
