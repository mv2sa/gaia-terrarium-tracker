'use strict';

const { TRANSITIONS, label, migrateV2ToV3, validateState } = require('../lib/owner-authority-schema');

const uuid = number => `00000000-0000-4000-8000-${String(number).padStart(12, '0')}`;
const user = (id, pending = false) => ({ id, role: 'owner', disabled: false, removed: false, revocation_pending: pending });
const checkpoints = () => ({ sqlite_cleaned_at: null, cleanup_checkpointed_at: null,
  authority_finalized_at: null, audit_published_at: null, continuity_published_at: null });
function operation(overrides = {}) {
  const audit = (eventId, outcome = 'pending') => ({ event: 'owner_authority_change', eventId, operationId: uuid(3),
    actorUserId: uuid(1), targetUserId: uuid(2), fromRole: 'owner', toRole: 'keeper', authorityRevision: 1,
    outcome, timestamp: '2026-01-01T00:00:00.000Z' });
  const base = { version: 1, operation_id: uuid(3),
    actor_id: uuid(1), target_id: uuid(2), action: 'demote_owner',
    prior_state: { role: 'owner', disabled: false, removed: false, revocation_pending: false },
    final_state: { role: 'keeper', disabled: false, removed: false, revocation_pending: false },
    base_revision: 0, committed_revision: 1, phase: 'pending_committed', created_at: '2026-01-01T00:00:00.000Z',
    updated_at: '2026-01-01T00:00:00.000Z', actor_label: 'Actor', subject_label: 'Subject', checkpoints: checkpoints(),
    audit_events: [audit(uuid(4), 'request'), audit(uuid(5))], audit_published_event_ids: [],
    continuity_event: { version: 1, event_id: uuid(6), transition: 'owner_demoted',
      actor_label: 'Actor', subject_label: 'Subject', timestamp: '2026-01-01T00:00:00.000Z' } };
  return { ...base, ...overrides };
}
const state = (operations = [], users = [user(uuid(1)), user(uuid(2), operations.some(item => item.phase === 'pending_committed'))]) =>
  ({ version: 3, authorityRevision: operations.length ? 1 : 0, users, sessions: [], resetTokens: [],
    auditOutbox: [], continuityOutbox: [], operations });

test('publishes canonical transitions, labels, and exact v2 migration', () => {
  expect(TRANSITIONS).toMatchObject({ demote_owner: { finalRole: 'keeper' }, remove_owner_access: { finalRole: 'keeper' } });
  expect(label('Keeper')).toBe(true); expect(label('')).toBe(false); expect(label(' padded ')).toBe(false);
  expect(label('\ud800')).toBe(false); expect(label('\udc00')).toBe(false);
  expect(label('\ud800A')).toBe(false); expect(label('\ud83d\ude00')).toBe(true);
  const v2 = { version: 2, authorityRevision: 4, users: [], sessions: [], resetTokens: [], auditOutbox: [], continuityOutbox: [] };
  expect(migrateV2ToV3(v2)).toEqual({ ...v2, version: 3, operations: [] });
  expect(require('../lib/owner-authority-schema').transitionFor('demote_owner', 'keeper')).toBeTruthy();
  expect(require('../lib/owner-authority-schema').transitionFor('demote_owner', 'owner')).toBeNull();
  expect(require('../lib/owner-authority-schema').transitionFor('unknown', 'keeper')).toBeNull();
});

test('rejects uppercase persisted continuity UUIDs', () => {
  const op = operation();
  op.continuity_event.event_id = 'AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA';
  expect(() => validateState(state([op]))).toThrow('continuity');
});

test('canonicalizes every legacy Owner alias and preserves explicit lifecycle flags', () => {
  const migrated = migrateV2ToV3({ version: 2, authorityRevision: 0, users: [
    { id: 'missing' }, { id: 'null', role: null }, { id: 'blank', role: '' }, { id: 'admin', role: 'admin' },
    { id: 'keeper', role: 'keeper', disabled: true, removed: true }
  ], sessions: [], resetTokens: [], auditOutbox: [], continuityOutbox: [] });
  expect(migrated.users.map(user => user.role)).toEqual(['owner', 'owner', 'owner', 'owner', 'keeper']);
  expect(migrated.users[4]).toMatchObject({ disabled: true, removed: true, revocation_pending: false });
  expect(() => migrateV2ToV3({ version: 2, authorityRevision: 0, users: [{ id: 'bad', role: 'bad' }],
    sessions: [], resetTokens: [], auditOutbox: [], continuityOutbox: [] })).toThrow('legacy role');
});

test.each([
  null,
  { version: 1 },
  { version: 2, users: [], sessions: [], resetTokens: [], auditOutbox: [], continuityOutbox: [] },
  { version: 2, authorityRevision: 0, users: null, sessions: [], resetTokens: [], auditOutbox: [], continuityOutbox: [] },
  { version: 2, authorityRevision: 0, users: [null], sessions: [], resetTokens: [], auditOutbox: [], continuityOutbox: [] },
  { version: 2, authorityRevision: 0, users: [user(uuid(1), true)], sessions: [], resetTokens: [], auditOutbox: [], continuityOutbox: [] },
  { version: 2, authorityRevision: 0, users: [], sessions: [], resetTokens: [], auditOutbox: null, continuityOutbox: null }
])('rejects malformed v2 migration %#', value => expect(() => migrateV2ToV3(value)).toThrow());

test.each([
  value => ({ ...value, extra: true }),
  value => ({ ...value, authorityRevision: -1 }),
  value => ({ ...value, users: null }),
  value => ({ ...value, users: [user(uuid(1)), user(uuid(1))] }),
  value => ({ ...value, users: [null] }),
  value => ({ ...value, operations: Array.from({ length: 101 }, () => operation()) })
])('rejects malformed v3 state header/collections %#', mutate => expect(() => validateState(mutate(state()))).toThrow());

test.each([
  op => ({ ...op, extra: true }), op => ({ ...op, version: 2 }), op => ({ ...op, operation_id: 'bad' }),
  op => ({ ...op, actor_id: 'bad' }), op => ({ ...op, target_id: 'bad' }), op => ({ ...op, action: 'unknown' }),
  op => ({ ...op, prior_state: 'keeper' }), op => ({ ...op, final_state: 'owner' }), op => ({ ...op, base_revision: -1 }),
  op => ({ ...op, committed_revision: 3 }), op => ({ ...op, phase: 'unknown' }), op => ({ ...op, created_at: 'bad' }),
  op => ({ ...op, updated_at: 'bad' }), op => ({ ...op, actor_label: '' }), op => ({ ...op, subject_label: ' padded ' }),
  op => ({ ...op, checkpoints: { ...op.checkpoints, extra: null } }),
  op => ({ ...op, audit_events: [{ ...op.audit_events[0], extra: true }] }),
  op => ({ ...op, continuity_event: { ...op.continuity_event, extra: true } })
])('rejects malformed operation shape %#', mutate => {
  const op = mutate(operation()); expect(() => validateState(state([op], [user(uuid(1)), user(uuid(2), true)]))).toThrow();
});

test.each([
  op => ({ ...op, actor_id: uuid(9) }),
  op => ({ ...op, audit_events: [{ ...op.audit_events[0], outcome: 'unknown' }] }),
  op => ({ ...op, audit_events: [{ ...op.audit_events[0], authorityRevision: 0 }] }),
  op => ({ ...op, continuity_event: { ...op.continuity_event, event_id: 'bad' } }),
  op => ({ ...op, continuity_event: { ...op.continuity_event, transition: 'unknown' } }),
  op => ({ ...op, continuity_event: { ...op.continuity_event, actor_label: 'Other' } }),
  op => ({ ...op, continuity_event: { ...op.continuity_event, timestamp: 'bad' } }),
  op => ({ ...op, checkpoints: { ...op.checkpoints, sqlite_cleaned_at: 'bad' } }),
  op => ({ ...op, phase: 'sqlite_cleaned' }),
  op => ({ ...op, phase: 'pending_committed', checkpoints: { ...op.checkpoints, sqlite_cleaned_at: '2026-01-01T00:00:00.000Z' } })
])('rejects invalid operation semantics %#', mutate => {
  const op = mutate(operation()); expect(() => validateState(state([op], [user(uuid(1)), user(uuid(2), true)]))).toThrow();
});

test('enforces operation, target, and pending linkage while allowing valid self and completed records', () => {
  const op = operation();
  expect(validateState(state([op]))).toBeTruthy();
  expect(() => validateState(state([op, { ...op }] ))).toThrow('duplicate operation');
  const second = operation({ operation_id: uuid(7),
    audit_events: op.audit_events.map((event, index) => ({ ...event, eventId: uuid(8 + index), operationId: uuid(7) })),
    continuity_event: { ...op.continuity_event, event_id: uuid(10) } });
  expect(() => validateState(state([op, second]))).toThrow();
  expect(() => validateState(state([op], [user(uuid(1)), user(uuid(2), false)]))).toThrow('pending linkage');
  expect(() => validateState(state([op], [user(uuid(1), true), user(uuid(2), false)]))).toThrow('pending linkage');
  const self = operation({ actor_id: uuid(1), target_id: uuid(1), subject_label: 'Actor',
    audit_events: op.audit_events.map(event => ({ ...event, targetUserId: uuid(1) })),
    continuity_event: { ...op.continuity_event, transition: 'self_owner_demoted', subject_label: 'Actor' } });
  expect(validateState(state([self], [user(uuid(1), true)]))).toBeTruthy();
  const complete = operation({ phase: 'complete', checkpoints: Object.fromEntries(Object.keys(checkpoints()).map(key => [key, '2026-01-01T00:00:00.000Z'])) });
  expect(validateState(state([complete], [user(uuid(1)), { ...user(uuid(2)), role: 'keeper' }]))).toBeTruthy();
  expect(validateState(state([complete], [user(uuid(1)), user(uuid(2))]))).toBeTruthy();
  expect(() => validateState(state([{ ...complete, checkpoints: { ...complete.checkpoints, continuity_published_at: null } }],
    [user(uuid(1)), { ...user(uuid(2)), role: 'keeper' }]))).toThrow('terminal checkpoint');
});

test.each([
  op => ({ ...op, action: 'remove_owner_access', final_state: { ...op.final_state, role: 'owner' } }),
  op => ({ ...op, prior_state: { ...op.prior_state, disabled: true } }),
  op => ({ ...op, final_state: { ...op.final_state, revocation_pending: true } }),
  op => ({ ...op, audit_published_event_ids: [uuid(19)] }),
  op => ({ ...op, actor_id: uuid(18), audit_events: op.audit_events.map(event => ({ ...event, actorUserId: uuid(18) })) }),
  op => ({ ...op, continuity_event: null })
])('strict authority semantic branch %#', mutate => {
  const op = mutate(operation());
  const users = [user(uuid(1)), user(uuid(2), op.phase === 'pending_committed'), user(uuid(19))];
  expect(() => validateState(state([op], users))).toThrow();
});

test('rejects pending users without operations and duplicate pending target linkage', () => {
  expect(() => validateState(state([], [user(uuid(1), true)]))).toThrow('pending linkage');
  const first = operation();
  const second = operation({ operation_id: uuid(7), audit_events: first.audit_events.map((event, index) => ({
    ...event, eventId: uuid(8 + index), operationId: uuid(7) })), continuity_event: { ...first.continuity_event, event_id: uuid(10) } });
  expect(() => validateState(state([first, second], [user(uuid(1)), user(uuid(2), true)]))).toThrow();
});

test('rejects distinct-target unresolved operations globally', () => {
  const first = operation();
  const second = operation({ operation_id: uuid(7), target_id: uuid(3),
    audit_events: first.audit_events.map((event, index) => ({ ...event, eventId: uuid(8 + index),
      operationId: uuid(7), targetUserId: uuid(3) })),
    continuity_event: { ...first.continuity_event, event_id: uuid(10), subject_label: 'Third' },
    subject_label: 'Third' });
  expect(() => validateState(state([first, second], [user(uuid(1)), user(uuid(2), true), user(uuid(3), true)])))
    .toThrow('multiple unresolved operations');
});

test('rejects continuity/action mismatch, global duplicate event IDs, and finalized target drift', () => {
  const op = operation();
  expect(() => validateState(state([{ ...op, continuity_event: { ...op.continuity_event, transition: 'owner_access_removed' } }]))).toThrow('continuity');
  const complete = operation({ phase: 'complete', checkpoints: Object.fromEntries(Object.keys(checkpoints()).map(key => [key, '2026-01-01T00:00:00.000Z'])),
    audit_published_event_ids: op.audit_events.map(event => event.eventId) });
  expect(validateState(state([complete], [user(uuid(1)), user(uuid(2))]))).toBeTruthy();
  const second = operation({ operation_id: uuid(7), audit_events: op.audit_events.map(event => ({ ...event, operationId: uuid(7) })),
    continuity_event: { ...op.continuity_event, event_id: uuid(10) } });
  expect(() => validateState(state([op, second], [user(uuid(1)), user(uuid(2), true)]))).toThrow('duplicate audit');
  const denied = operation({ phase: 'denied', committed_revision: 0, continuity_event: null });
  expect(() => validateState(state([{ ...denied, committed_revision: 1 }], [user(uuid(1)), user(uuid(2))]))).toThrow('denied');
  const firstComplete = operation({ phase: 'complete', checkpoints: Object.fromEntries(Object.keys(checkpoints()).map(key => [key, '2026-01-01T00:00:00.000Z'])) });
  const secondComplete = { ...structuredClone(firstComplete), operation_id: uuid(7),
    audit_events: firstComplete.audit_events.map((event, index) => ({ ...event, eventId: uuid(11 + index), operationId: uuid(7) })) };
  expect(() => validateState(state([firstComplete, secondComplete], [user(uuid(1)), { ...user(uuid(2)), role: 'keeper' }]))).toThrow('duplicate event');
  const finalized = operation({ phase: 'audit_published', checkpoints: { ...checkpoints(), sqlite_cleaned_at: '2026-01-01T00:00:00.000Z', cleanup_checkpointed_at: '2026-01-01T00:00:00.000Z', authority_finalized_at: '2026-01-01T00:00:00.000Z' } });
  expect(() => validateState(state([finalized], [user(uuid(1)), user(uuid(2))]))).toThrow('final state');
  expect(validateState({ ...state([op]), authorityRevision: 2 })).toBeTruthy();
  expect(() => validateState({ ...state([op]), authorityRevision: 0 })).toThrow('revision linkage');
});
