'use strict';

const fs = require('node:fs');
const {
  createStoreFixture,
  makeDatabaseConstructor,
  emptyModel,
  prepareActiveStore,
  prepareCreate,
  finishCreate,
  prepareExport,
  request,
  uuid,
  digest
} = require('./helpers/backup-key-lifecycle-store-fixtures');
const { createFixtureLifecycleStore } = require('../lib/backup-key-lifecycle-store');

const stores = [];

function fixture() {
  const created = createStoreFixture();
  stores.push(created.store);
  return created;
}

function reopen(created) {
  const store = createFixtureLifecycleStore({ notesDir: created.notesDir, storeRoot: created.storeRoot,
    modelId: created.modelId, Database: makeDatabaseConstructor(), fsImpl: fs });
  stores.push(store);
  return store;
}

function code(suffix) { return `C07C_${suffix}`; }

function expectCode(action, suffix) {
  expect(action).toThrow(expect.objectContaining({ code: code(suffix), message: code(suffix) }));
}

function initialize(created) { return created.store.initialize({ snapshot: emptyModel().snapshot }); }

afterEach(() => {
  for (const store of stores.splice(0)) {
    try { store.close(); }
    catch (error) {
      if (error.code !== code('UNSETTLED')) throw error;
    }
  }
});

test('only an exact original claimant can advance material and lease intents', () => {
  const empty = fixture();
  const emptySnapshot = initialize(empty).head.snapshot;
  const unclaimedCreate = request('CREATE_CANDIDATE', 0, { keyId: uuid(101) }, uuid(62001));
  expectCode(() => empty.store.finish({ expectedStoreRevision: 0, request: unclaimedCreate,
    snapshot: emptySnapshot }), 'INVALID_TRANSITION');
  const unclaimedLease = request('LEASE_DECRYPT', 0, { keyId: uuid(101) }, uuid(62002));
  expectCode(() => empty.store.finish({ expectedStoreRevision: 0, request: unclaimedLease,
    snapshot: emptySnapshot }), 'INVALID_TRANSITION');
  expectCode(() => empty.store.finish({ expectedStoreRevision: -1, request: unclaimedCreate,
    snapshot: emptySnapshot }), 'INVALID_INPUT');
  expectCode(() => empty.store.bindExport({ expectedStoreRevision: 0, request: unclaimedCreate,
    snapshot: emptySnapshot, binding: {} }), 'INVALID_TRANSITION');
  expectCode(() => empty.store.bindExport({ expectedStoreRevision: -1,
    request: request('EXPORT_RECOVERY', 0, { keyId: uuid(101), exportId: uuid(1001) }, uuid(62006)),
    snapshot: emptySnapshot, binding: {} }), 'INVALID_INPUT');
  expectCode(() => empty.store.hold({ expectedStoreRevision: 0,
    request: request('REPORT_LOST', 0, { keyId: uuid(101) }, uuid(62005)),
    outcome: { published: null, durable: false, quiescent: false, cleanupComplete: false } }), 'INVALID_TRANSITION');
  expectCode(() => empty.store.hold({ expectedStoreRevision: 0, request: unclaimedCreate,
    outcome: { published: null, durable: false, quiescent: false, cleanupComplete: false } }), 'INVALID_TRANSITION');

  const active = fixture();
  const model = prepareActiveStore(active);
  const missingLease = request('LEASE_DECRYPT', model.state.revision, { keyId: uuid(101) }, uuid(62003));
  expectCode(() => active.store.finish({ expectedStoreRevision: model.storeRevision,
    request: missingLease, snapshot: model.snapshot }), 'INVALID_TRANSITION');
  const candidate = request('CREATE_CANDIDATE', model.state.revision, { keyId: uuid(102) }, uuid(62004));
  const claimed = active.store.claim({ expectedStoreRevision: model.storeRevision, request: candidate });
  const changedRequest = { ...candidate, expectedRevision: candidate.expectedRevision + 1 };
  expectCode(() => active.store.finish({ expectedStoreRevision: claimed.head.storeRevision,
    request: changedRequest, snapshot: model.snapshot }), 'CONFLICT');
});

test('mutation blockers include candidate holds while still allowing different-key decrypt', () => {
  const created = fixture();
  const active = prepareActiveStore(created);
  const heldRequest = request('CREATE_CANDIDATE', active.state.revision, { keyId: uuid(102) }, uuid(62101));
  const claimed = created.store.claim({ expectedStoreRevision: active.storeRevision, request: heldRequest });
  const held = created.store.hold({ expectedStoreRevision: claimed.head.storeRevision, request: heldRequest,
    outcome: { published: null, durable: false, quiescent: true, cleanupComplete: false } });
  expectCode(() => created.store.claim({ expectedStoreRevision: held.head.storeRevision,
    request: request('CREATE_CANDIDATE', active.state.revision, { keyId: uuid(103) }, uuid(62102)) }),
  'RECOVERY_REQUIRED');
  expectCode(() => created.store.finish({ expectedStoreRevision: held.head.storeRevision,
    request: request('REPORT_LOST', active.state.revision, { keyId: uuid(101) }, uuid(62103)),
    snapshot: active.snapshot }), 'RECOVERY_REQUIRED');
});

test('unusable decryption and stale model revisions are rejected before durable reservations', () => {
  const created = fixture();
  initialize(created);
  const requestValue = request('LEASE_DECRYPT', 0, { keyId: uuid(101) }, uuid(62201));
  expectCode(() => created.store.claim({ expectedStoreRevision: 0, request: requestValue }), 'INVALID_TRANSITION');
  expectCode(() => created.store.claim({ expectedStoreRevision: 0,
    request: request('CREATE_CANDIDATE', 1, { keyId: uuid(102) }, uuid(62202)) }), 'REVISION_MISMATCH');
  expectCode(() => created.store.finish({ expectedStoreRevision: 0,
    request: request('REPORT_LOST', 1, { keyId: uuid(101) }, uuid(62203)), snapshot: emptyModel().snapshot }),
  'REVISION_MISMATCH');
  expect(created.store.read().operations).toHaveLength(0);
});

test('hold refuses completed pure records, invalid evidence, and unsupported pure requests', () => {
  const created = fixture();
  const active = prepareActiveStore(created);
  const requestValue = request('REPORT_LOST', active.state.revision, { keyId: uuid(101) }, uuid(62301));
  const lost = active.model.transition(active.state, { type: 'REPORT_LOST',
    expectedRevision: active.state.revision, keyId: uuid(101) }).state;
  const done = created.store.finish({ expectedStoreRevision: active.storeRevision, request: requestValue,
    snapshot: active.model.projectPublic(lost).snapshot });
  expectCode(() => created.store.hold({ expectedStoreRevision: done.head.storeRevision, request: requestValue,
    outcome: { published: null, durable: false, quiescent: false, cleanupComplete: false } }), 'INVALID_TRANSITION');
  expectCode(() => created.store.hold({ expectedStoreRevision: done.head.storeRevision,
    request: request('ACTIVATE_CANDIDATE', done.head.modelRevision, { keyId: uuid(101) }, uuid(62302)),
    outcome: { published: null, durable: false, quiescent: false, cleanupComplete: false } }), 'INVALID_TRANSITION');
  expectCode(() => created.store.hold({ expectedStoreRevision: -1, request: requestValue,
    outcome: { published: null, durable: false, quiescent: false, cleanupComplete: false } }), 'INVALID_INPUT');
});

test('bound export request replays conflict when the detached binding payload changes', () => {
  const created = fixture();
  initialize(created);
  const candidate = prepareCreate(created, 1, uuid(62401));
  finishCreate(created, candidate);
  const exported = prepareExport(created, candidate, 1, uuid(62402));
  const altered = { ...exported.binding, descriptorSha256: digest(62403) };
  expectCode(() => created.store.bindExport({ expectedStoreRevision: 0, request: exported.request,
    snapshot: exported.snapshot, binding: altered }), 'CONFLICT');
});
