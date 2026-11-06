'use strict';

const fs = require('node:fs');
const path = require('node:path');
const {
  createFixtureLifecycleStore
} = require('../lib/backup-key-lifecycle-store');
const { createKeyLifecycleModel } = require('../lib/backup-key-lifecycle-model');
const lifecycleStoreRecords = require('../lib/backup-key-lifecycle-store-records');
const { makeReceipt } = require('../lib/backup-key-lifecycle-contract');
const {
  faultDatabase,
  faultFilesystem,
  exerciseBoundedReadFaults,
  exerciseHeadRowCorruption,
  exerciseDatabaseUncertainty,
  modeChangeAfterSettings
} = require('./helpers/backup-key-lifecycle-store-fault-fixtures');
const { runStoreRecordGuardCases } = require('./helpers/backup-key-lifecycle-store-record-guards');
const {
  PRIVATE_ROOT,
  makeDatabaseConstructor,
  createStoreFixture,
  emptyModel,
  request,
  prepareCreate,
  finishCreate,
  prepareExport,
  publishExport,
  createActiveStoreFixture,
  uuid,
  digest,
  modelSnapshot,
  register,
  beginExport,
  currentBinding,
  publish,
  acknowledge,
  activate
} = require('./helpers/backup-key-lifecycle-store-fixtures');

const fixtures = [];

function fixture(options) {
  const created = createStoreFixture(options);
  fixtures.push(created);
  return created;
}

function reopened(created, Database = makeDatabaseConstructor(), fsImpl = fs) {
  const store = createFixtureLifecycleStore({ notesDir: created.notesDir, storeRoot: created.storeRoot,
    modelId: created.modelId, Database, fsImpl });
  fixtures.push({ ...created, store });
  return store;
}

function code(suffix) { return `C07C_${suffix}`; }

function expectCode(action, suffix) {
  expect(action).toThrow(expect.objectContaining({ code: code(suffix), message: code(suffix) }));
}

function initialize(created) {
  const model = emptyModel();
  return created.store.initialize({ snapshot: model.snapshot });
}

afterEach(() => {
  for (const created of fixtures.splice(0)) {
    try { created.store.close(); }
    catch (error) {
      if (error.code !== code('UNSETTLED')) throw error;
    }
  }
});

test('import and factory are lazy, and explicit initialization creates only the empty model', () => {
  let ioCalls = 0;
  const fakeFs = Object.create(fs);
  for (const name of ['openSync', 'fstatSync', 'lstatSync', 'realpathSync', 'closeSync', 'readdirSync', 'fsyncSync']) {
    Object.defineProperty(fakeFs, name, { value() { ioCalls++; throw new Error('unexpected factory I/O'); } });
  }
  const base = path.join(PRIVATE_ROOT, 'factory-lazy');
  const lazy = createFixtureLifecycleStore({ notesDir: `${base}/notes`,
    storeRoot: `${base}/notes/auth/backup-lifecycle`, modelId: uuid(1),
    Database: makeDatabaseConstructor(), fsImpl: fakeFs });
  expect(Object.isFrozen(lazy)).toBe(true);
  expect(Object.keys(lazy)).toEqual(['modelId', 'initialize', 'read', 'claim', 'bindExport', 'finish', 'hold', 'close']);
  expect(lazy.modelId).toBe(uuid(1));
  expect(ioCalls).toBe(0);
  expect(() => lazy.close()).not.toThrow();
  expect(ioCalls).toBe(0);
  expectCode(() => lazy.read(), 'CLOSED');
});

test('journal, synchronous, and busy-timeout pragmas are checked rather than assumed', () => {
  const createMismatch = fixture({ Database: faultDatabase({ marker: 'pragma sentinel',
    pragmaOverride: { statement: 'journal_mode = DELETE', value: 'memory' } }) });
  expectCode(() => initialize(createMismatch), 'STORE_UNAVAILABLE');

  const journal = fixture();
  initialize(journal);
  journal.store.close();
  expectCode(() => reopened(journal, faultDatabase({ marker: 'journal mode sentinel',
    pragmaOverride: { statement: 'journal_mode', value: 'memory' } })).read(), 'STORE_CORRUPT');

  for (const [statement, value] of [['synchronous', 2], ['busy_timeout', 999]]) {
    const stored = fixture();
    initialize(stored);
    stored.store.close();
    const badPragma = faultDatabase({ marker: 'connection pragma sentinel',
      pragmaOverride: { statement, value } });
    expectCode(() => reopened(stored, badPragma).read(), 'STORE_CORRUPT');
  }
});

test('bounded SQLite reads reject malformed injected rows before parsing or returning them', () => {
  exerciseBoundedReadFaults({ fixture, initialize, reopen: reopened, expectCode });
});

test('head columns, revisions, and canonical snapshot bytes are revalidated on reopen', () => {
  exerciseHeadRowCorruption({ fixture, initialize, reopen: reopened, expectCode });
});

test('database read, write, and commit uncertainties quarantine only their handle', () => {
  exerciseDatabaseUncertainty({ fixture, initialize, reopen: reopened, expectCode, request, uuid });
});

test('raw SQLite open/read/begin and replay rollback failures are reduced to fixed store errors', () => {
  const openControl = { marker: 'pragma private sentinel', commitThenThrow: false, commitThrow: false,
    rollbackThenThrow: false, writeThenThrow: false, closeThenThrow: false,
    beginThrow: false, readThenThrow: false, zeroOperationChanges: false,
    pragmaThenThrow: { statement: 'synchronous = EXTRA' } };
  const opening = fixture({ Database: faultDatabase(openControl) });
  expectCode(() => initialize(opening), 'STORE_UNAVAILABLE');

  const readControl = { marker: 'raw read private sentinel', commitThenThrow: false, commitThrow: false,
    rollbackThenThrow: false, writeThenThrow: false, closeThenThrow: false,
    beginThrow: false, readBeginThrow: false, readThenThrow: false, zeroOperationChanges: false };
  const unreadable = fixture({ Database: faultDatabase(readControl) });
  initialize(unreadable);
  readControl.readThenThrow = true;
  expectCode(() => unreadable.store.read(), 'STORE_UNAVAILABLE');
  unreadable.store.close();

  const beginControl = { marker: 'read begin private sentinel', commitThenThrow: false, commitThrow: false,
    rollbackThenThrow: false, writeThenThrow: false, closeThenThrow: false,
    beginThrow: false, readBeginThrow: false, readThenThrow: false, zeroOperationChanges: false };
  const noRead = fixture({ Database: faultDatabase(beginControl) });
  initialize(noRead);
  beginControl.readBeginThrow = true;
  expectCode(() => noRead.store.read(), 'UNSETTLED');
  noRead.store.close();

  const replayControl = { marker: 'rollback replay sentinel', commitThenThrow: false, commitThrow: false,
    rollbackThenThrow: false, writeThenThrow: false, closeThenThrow: false,
    beginThrow: false, readBeginThrow: false, readThenThrow: false, zeroOperationChanges: false };
  const replay = fixture({ Database: faultDatabase(replayControl) });
  initialize(replay);
  const create = prepareCreate(replay, 1, uuid(9382));
  finishCreate(replay, create);
  replayControl.rollbackThenThrow = true;
  expectCode(() => replay.store.claim({ expectedStoreRevision: 0, request: create.request }), 'UNSETTLED');
  replay.store.close();
});

test('initialization quarantines an ancestry change after opening its exclusive empty file', () => {
  const control = { storeRoot: null };
  const created = fixture({ Database: modeChangeAfterSettings(control) });
  control.storeRoot = created.storeRoot;
  expectCode(() => initialize(created), 'UNSAFE_PATH');
  fs.chmodSync(created.storeRoot, 0o700);
  created.store.close();
});

test('a concurrent rollback journal disappearing after enumeration is a safe admission race', () => {
  const created = fixture();
  initialize(created);
  created.store.close();
  const journal = `${created.databasePath}-journal`;
  fs.writeFileSync(journal, '', { mode: 0o600 });
  let races = 0;
  const journalRace = faultFilesystem({ failure: {
    method: 'lstatSync',
    match(args) {
      if (!String(args[0]).endsWith('/lifecycle.sqlite-journal')) return false;
      races++;
      fs.unlinkSync(args[0]);
      return true;
    },
    error: Object.assign(new Error('concurrent journal disappearance'), { code: 'ENOENT' })
  } });
  const fresh = reopened(created, makeDatabaseConstructor(), journalRace);
  expect(fresh.read().head.storeRevision).toBe(0);
  expect(races).toBe(1);
  expect(fs.existsSync(journal)).toBe(false);
});

test('initialize, read, reopen, canonical replay, conflict ordering, and store revision CAS are durable', () => {
  const created = fixture();
  const initial = initialize(created);
  expect(initial).toEqual({ head: expect.objectContaining({ storeRevision: 0, modelRevision: 0 }), operations: [] });
  expect(Object.isFrozen(initial)).toBe(true);
  expect(Object.isFrozen(initial.operations)).toBe(true);
  expectCode(() => created.store.initialize({ snapshot: emptyModel().snapshot }), 'CONFLICT');

  const create = prepareCreate(created, 1, uuid(9901));
  const originalKeyId = create.request.keyId;
  create.request.keyId = uuid(9991);
  expect(create.claim.operation.request.keyId).toBe(originalKeyId);
  create.request.keyId = originalKeyId;
  const done = finishCreate(created, create);
  expect(done.changed).toBe(true);
  expect(done.head.modelRevision).toBe(1);
  expect(done.head.storeRevision).toBe(2);
  expect(done.operation.phase).toBe('DONE');
  expect(done.operation.terminalResult.identity).toMatchObject({ keyId: uuid(101), fingerprint: digest(101) });
  expectCode(() => created.store.hold({ expectedStoreRevision: done.head.storeRevision,
    request: create.request, outcome: { published: null, durable: false, quiescent: false, cleanupComplete: false } }),
  'INVALID_TRANSITION');

  const replay = created.store.claim({ expectedStoreRevision: 0, request: create.request });
  expect(replay.changed).toBe(false);
  expect(replay.head.storeRevision).toBe(2);
  expect(replay.operation.phase).toBe('DONE');
  const finishReplay = created.store.finish({ expectedStoreRevision: 0, request: create.request,
    snapshot: create.snapshot });
  expect(finishReplay.changed).toBe(false);
  expect(finishReplay.head.modelRevision).toBe(1);
  expectCode(() => created.store.claim({ expectedStoreRevision: 2,
    request: { ...create.request, expectedRevision: 1 } }), 'CONFLICT');
  expectCode(() => created.store.finish({ expectedStoreRevision: 0,
    request: { ...create.request, expectedRevision: 1 }, snapshot: create.snapshot }), 'CONFLICT');
  expectCode(() => created.store.claim({ expectedStoreRevision: 0,
    request: request('CREATE_CANDIDATE', 0, { keyId: uuid(102) }, uuid(9902)) }), 'REVISION_MISMATCH');

  const current = created.store.read();
  expect(current.operations).toHaveLength(1);
  expect(current.operations[0].request.keyId).toBe(uuid(101));
  created.store.close();
  const fresh = reopened(created);
  expect(fresh.read()).toEqual(current);
  expectCode(() => fresh.read({ opId: uuid(9901) }), 'INVALID_INPUT');
});

test('strict factory and method admission rejects noncanonical paths, accessors, proxies, and unbounded records', () => {
  const base = path.join(PRIVATE_ROOT, 'admission');
  const config = { notesDir: `${base}/notes`, storeRoot: `${base}/notes/auth/backup-lifecycle`,
    modelId: uuid(1), Database: makeDatabaseConstructor(), fsImpl: fs };
  const invalidConfigs = [
    { ...config, notesDir: `${base}/notes/..` }, { ...config, storeRoot: `${base}/other` },
    { ...config, notesDir: '' }, { ...config, notesDir: 'relative/path' },
    { ...config, notesDir: `${base}/notes\0bad` }, { ...config, storeRoot: 17 },
    { ...config, modelId: 'not-a-uuid' }, { ...config, Database: {} },
    { ...config, Database: new Proxy(function Database() {}, {}) },
    { ...config, fsImpl: {} }, { ...config, fsImpl: null },
    { ...config, fsImpl: new Proxy(fs, {}) }, { ...config, fsImpl: { ...fs, fsyncSync: undefined } },
    { ...config, untrusted: true },
    Object.assign(Object.create({ foreign: true }), config),
    { ...config, [Symbol('private')]: true }
  ];
  for (const invalid of invalidConfigs) expectCode(() => createFixtureLifecycleStore(invalid), 'INVALID_INPUT');
  let getterCalls = 0;
  const accessor = { ...config };
  Object.defineProperty(accessor, 'notesDir', { enumerable: true, get() { getterCalls++; throw new Error('path secret'); } });
  expectCode(() => createFixtureLifecycleStore(accessor), 'INVALID_INPUT');
  let traps = 0;
  const proxy = new Proxy(config, { ownKeys() { traps++; throw new Error('proxy secret'); } });
  expectCode(() => createFixtureLifecycleStore(proxy), 'INVALID_INPUT');
  expect(getterCalls).toBe(0);
  expect(traps).toBe(0);

  const created = fixture();
  expectCode(() => created.store.initialize(), 'INVALID_INPUT');
  expectCode(() => created.store.claim(), 'INVALID_INPUT');
  expectCode(() => created.store.bindExport(), 'INVALID_INPUT');
  expectCode(() => created.store.finish(), 'INVALID_INPUT');
  expectCode(() => created.store.hold(), 'INVALID_INPUT');
  expectCode(() => created.store.initialize({ snapshot: emptyModel().snapshot, extra: true }), 'INVALID_INPUT');
  expectCode(() => created.store.initialize({ snapshot: { ...emptyModel().snapshot, modelId: uuid(2) } }), 'INVALID_INPUT');
  expectCode(() => created.store.initialize({ snapshot: { ...emptyModel().snapshot, keys: new Array(129) } }),
    'LIMIT_EXCEEDED');
  expectCode(() => created.store.claim({ expectedStoreRevision: 0, request: {
    opId: uuid(9801), expectedRevision: 0, type: 'CREATE_CANDIDATE', keyId: uuid(101), secret: 'private'
  } }), 'INVALID_INPUT');
  expectCode(() => created.store.claim({ expectedStoreRevision: -1,
    request: request('CREATE_CANDIDATE', 0, { keyId: uuid(101) }, uuid(9802)) }), 'INVALID_INPUT');
  const hostileRequest = {};
  Object.defineProperty(hostileRequest, 'opId', { enumerable: true, get() { getterCalls++; throw new Error('getter secret'); } });
  expectCode(() => created.store.claim({ expectedStoreRevision: 0, request: hostileRequest }), 'INVALID_INPUT');
  const hostileProxy = new Proxy({}, { ownKeys() { traps++; throw new Error('proxy request'); } });
  expectCode(() => created.store.claim({ expectedStoreRevision: 0, request: hostileProxy }), 'INVALID_INPUT');
  const revoked = Proxy.revocable({}, {});
  revoked.revoke();
  expectCode(() => created.store.finish({ expectedStoreRevision: 0,
    request: request('CREATE_CANDIDATE', 0, { keyId: uuid(101) }), snapshot: revoked.proxy }), 'INVALID_INPUT');
  expect(getterCalls).toBe(0);
  expect(traps).toBe(0);
  expect(fs.existsSync(created.databasePath)).toBe(false);
});

test('missing ordinary reads are not empty initialization and initialization requires an exclusive empty snapshot', () => {
  const created = fixture();
  expectCode(() => created.store.read(), 'NOT_INITIALIZED');
  expect(fs.existsSync(created.databasePath)).toBe(false);
  const empty = emptyModel();
  expectCode(() => created.store.initialize({ snapshot: { ...empty.snapshot, revision: 1 } }), 'INVALID_INPUT');
  expect(fs.existsSync(created.databasePath)).toBe(false);
  initialize(created);
  expectCode(() => created.store.initialize({ snapshot: empty.snapshot }), 'CONFLICT');
  expectCode(() => created.store.close(true), 'INVALID_INPUT');

  const alreadyStored = fixture();
  initialize(alreadyStored);
  alreadyStored.store.close();
  expectCode(() => reopened(alreadyStored).initialize({ snapshot: empty.snapshot }), 'CONFLICT');
});

test('claim admission rejects unsupported phases, pending candidates, unknown exports, and unusable roles', () => {
  const created = fixture();
  initialize(created);
  const binding = { modelId: created.modelId, purpose: 'portable-backup', keyId: uuid(101),
    fingerprint: digest(101), keyGeneration: 1, exportId: uuid(1001), exportGeneration: 1,
    descriptorVersion: 1, descriptorSha256: digest(1001) };
  expectCode(() => created.store.claim({ expectedStoreRevision: 0,
    request: request('ACK_EXPORT', 0, { binding }, uuid(9781)) }), 'INVALID_TRANSITION');
  expectCode(() => created.store.bindExport({ expectedStoreRevision: 0,
    request: request('EXPORT_RECOVERY', 0, { keyId: uuid(101), exportId: uuid(1001) }, uuid(9782)),
    snapshot: emptyModel().snapshot, binding }), 'INVALID_TRANSITION');
  expectCode(() => created.store.finish({ expectedStoreRevision: 0,
    request: request('CREATE_CANDIDATE', 0, { keyId: uuid(101) }, uuid(9783)), snapshot: emptyModel().snapshot }),
  'INVALID_TRANSITION');
  expectCode(() => created.store.hold({ expectedStoreRevision: 0,
    request: request('CREATE_CANDIDATE', 0, { keyId: uuid(101) }, uuid(9784)),
    outcome: { published: null, durable: false, quiescent: false, cleanupComplete: false } }), 'INVALID_TRANSITION');
  expectCode(() => created.store.claim({ expectedStoreRevision: 0,
    request: request('EXPORT_RECOVERY', 0, { keyId: uuid(101), exportId: uuid(1001) }, uuid(9785)) }),
  'INVALID_TRANSITION');
  expectCode(() => created.store.claim({ expectedStoreRevision: 0,
    request: request('LEASE_ENCRYPT', 0, { keyId: uuid(101) }, uuid(9786)) }), 'INVALID_TRANSITION');

  const candidate = prepareCreate(created, 1, uuid(9787));
  finishCreate(created, candidate);
  expectCode(() => created.store.claim({ expectedStoreRevision: created.store.read().head.storeRevision,
    request: request('CREATE_CANDIDATE', 1, { keyId: uuid(102) }, uuid(9788)) }), 'INVALID_TRANSITION');
});

test('clean failure and uncertain success remain persistent fences and reserve creation identifiers', () => {
  const created = fixture();
  initialize(created);
  const create = prepareCreate(created, 1, uuid(9701));
  const safeRefusal = { published: false, durable: false, quiescent: true, cleanupComplete: true };
  const failure = created.store.hold({ expectedStoreRevision: create.claim.head.storeRevision,
    request: create.request, outcome: safeRefusal });
  expect(failure.operation.phase).toBe('CLEAN_FAILURE');
  expect(failure.operation.terminalResult.code).toBe(code('PROVIDER_REFUSED'));
  expect(failure.operation.terminalResult.identity).toBeNull();
  expect(created.store.hold({ expectedStoreRevision: 0, request: create.request, outcome: safeRefusal }).changed).toBe(false);
  expectCode(() => created.store.hold({ expectedStoreRevision: 0, request: create.request,
    outcome: { published: null, durable: false, quiescent: true, cleanupComplete: true } }), 'CONFLICT');
  expectCode(() => created.store.finish({ expectedStoreRevision: failure.head.storeRevision,
    request: create.request, snapshot: create.snapshot }), 'INVALID_TRANSITION');
  expectCode(() => created.store.claim({ expectedStoreRevision: failure.head.storeRevision,
    request: request('CREATE_CANDIDATE', 0, { keyId: uuid(101) }, uuid(9702)) }), 'CONFLICT');
  created.store.close();
  const fresh = reopened(created);
  expect(fresh.read().operations[0].phase).toBe('CLEAN_FAILURE');

  const second = fixture();
  initialize(second);
  const candidate = prepareCreate(second, 1, uuid(9711));
  const cleanSuccess = { published: true, durable: true, quiescent: true, cleanupComplete: true };
  const held = second.store.hold({ expectedStoreRevision: candidate.claim.head.storeRevision,
    request: candidate.request, outcome: cleanSuccess });
  expect(held.changed).toBe(false);
  expect(held.operation.phase).toBe('INTENT');
  expect(held.operation.outcome).toBeNull();
  expect(held.head.storeRevision).toBe(candidate.claim.head.storeRevision);
  second.store.close();
  expect(reopened(second).read().operations[0].phase).toBe('INTENT');
});

test('export binding is revision-bound, exact, retained in receipts, and replayable after the head advances', () => {
  const created = fixture();
  initialize(created);
  const candidate = prepareCreate(created, 1, uuid(9601));
  finishCreate(created, candidate);
  const exported = prepareExport(created, candidate, 1, uuid(9602));
  const wrongBinding = { ...exported.binding, exportId: uuid(1099) };
  expectCode(() => created.store.bindExport({ expectedStoreRevision: exported.claimed.head.storeRevision,
    request: exported.request, snapshot: exported.snapshot, binding: wrongBinding }), 'INVALID_INPUT');
  const boundReplay = created.store.bindExport({ expectedStoreRevision: 0, request: exported.request,
    snapshot: exported.snapshot, binding: exported.binding });
  expect(boundReplay.changed).toBe(false);
  const stale = { ...exported.snapshot, revision: exported.snapshot.revision + 1 };
  expectCode(() => created.store.bindExport({ expectedStoreRevision: exported.claimed.head.storeRevision,
    request: exported.request, snapshot: stale, binding: exported.binding }), 'CONFLICT');
  expect(exported.bound.operation.phase).toBe('EXPORT_BOUND');
  expect(exported.bound.operation.binding).toEqual(exported.binding);
  expect(exported.bound.head.modelRevision).toBe(2);

  const published = publishExport(created, exported);
  expect(published.result.operation.phase).toBe('DONE');
  expect(published.result.operation.binding).toEqual(exported.binding);
  expect(published.result.operation.terminalResult.binding).toEqual(exported.binding);
  const ackRequest = request('ACK_EXPORT', published.published.revision, { binding: exported.binding }, uuid(9603));
  const acked = acknowledge(candidate.model, published.published, 1);
  const ackDone = created.store.finish({ expectedStoreRevision: published.result.head.storeRevision,
    request: ackRequest, snapshot: modelSnapshot(candidate.model, acked) });
  const activated = activate(candidate.model, acked, 1);
  const activateRequest = request('ACTIVATE_CANDIDATE', acked.revision, { keyId: uuid(101) }, uuid(9604));
  created.store.finish({ expectedStoreRevision: ackDone.head.storeRevision, request: activateRequest,
    snapshot: modelSnapshot(candidate.model, activated) });
  const replay = created.store.finish({ expectedStoreRevision: 0, request: exported.request,
    snapshot: published.snapshot });
  expect(replay.changed).toBe(false);
  expect(replay.head.modelRevision).toBe(5);
  expect(replay.operation.terminalResult.binding).toEqual(exported.binding);
  const boundTerminalReplay = created.store.bindExport({ expectedStoreRevision: 0, request: exported.request,
    snapshot: exported.snapshot, binding: exported.binding });
  expect(boundTerminalReplay.changed).toBe(false);
  expectCode(() => created.store.bindExport({ expectedStoreRevision: 0, request: exported.request,
    snapshot: stale, binding: exported.binding }), 'REVISION_MISMATCH');
  const noKey = { ...exported.snapshot, keys: [], exports: [] };
  const retiredKey = { ...exported.snapshot, keys: [{ ...exported.snapshot.keys[0],
    role: 'retired', reason: 'cancelled-pending' }], exports: [] };
  const noExport = { ...exported.snapshot, exports: [] };
  const publishedInstead = { ...exported.snapshot, exports: exported.snapshot.exports.map(item => ({
    ...item, status: 'published'
  })) };
  const changedBindingRow = { ...exported.snapshot, exports: exported.snapshot.exports.map(item => ({
    ...item, descriptorSha256: digest(8889)
  })) };
  for (const invalidBindingSnapshot of [noKey, retiredKey, noExport, publishedInstead, changedBindingRow]) {
    expectCode(() => created.store.bindExport({ expectedStoreRevision: 0, request: exported.request,
      snapshot: invalidBindingSnapshot, binding: exported.binding }), 'INVALID_TRANSITION');
  }
  expectCode(() => created.store.finish({ expectedStoreRevision: 0, request: exported.request,
    snapshot: { ...published.snapshot, revision: published.snapshot.revision + 1 } }), 'CONFLICT');
  expectCode(() => created.store.claim({ expectedStoreRevision: replay.head.storeRevision,
    request: request('EXPORT_RECOVERY', 5, { keyId: uuid(101), exportId: uuid(1001) }, uuid(9605)) }), 'CONFLICT');
});

test('ordered export histories transition only their selected row while preserving earlier exports', () => {
  const created = fixture();
  initialize(created);
  const candidate = prepareCreate(created, 1, uuid(9631));
  finishCreate(created, candidate);
  const first = prepareExport(created, candidate, 1, uuid(9632));
  const firstPublished = publishExport(created, first);
  const secondRequest = request('EXPORT_RECOVERY', firstPublished.published.revision,
    { keyId: uuid(101), exportId: uuid(1002) }, uuid(9633));
  const secondClaim = created.store.claim({ expectedStoreRevision: firstPublished.result.head.storeRevision,
    request: secondRequest });
  const secondState = beginExport(candidate.model, firstPublished.published, 1, 2);
  const secondSnapshot = modelSnapshot(candidate.model, secondState);
  const secondBinding = currentBinding(secondState, uuid(1002));
  const secondBound = created.store.bindExport({ expectedStoreRevision: secondClaim.head.storeRevision,
    request: secondRequest, snapshot: secondSnapshot, binding: secondBinding });
  const secondPublishedState = publish(candidate.model, secondState, 2);
  const secondDone = created.store.finish({ expectedStoreRevision: secondBound.head.storeRevision,
    request: secondRequest, snapshot: modelSnapshot(candidate.model, secondPublishedState) });
  expect(secondDone.head.snapshot.exports.map(item => item.status)).toEqual(['published', 'published']);
  const ackRequest = request('ACK_EXPORT', secondPublishedState.revision,
    { binding: secondBinding }, uuid(9634));
  const acknowledged = acknowledge(candidate.model, secondPublishedState, 2);
  const ackDone = created.store.finish({ expectedStoreRevision: secondDone.head.storeRevision,
    request: ackRequest, snapshot: modelSnapshot(candidate.model, acknowledged) });
  expect(ackDone.head.snapshot.exports.map(item => item.status)).toEqual(['published', 'acknowledged']);
});

test('export intent and publication compare complete model snapshots before committing', () => {
  const created = fixture();
  initialize(created);
  const candidate = prepareCreate(created, 1, uuid(9641));
  finishCreate(created, candidate);
  const exportRequest = request('EXPORT_RECOVERY', candidate.state.revision,
    { keyId: uuid(101), exportId: uuid(1001) }, uuid(9642));
  const claim = created.store.claim({ expectedStoreRevision: created.store.read().head.storeRevision,
    request: exportRequest });
  const begin = beginExport(candidate.model, candidate.state, 1, 1);
  const beginSnapshot = modelSnapshot(candidate.model, begin);
  const binding = currentBinding(begin, uuid(1001));
  const altered = { ...beginSnapshot, exports: beginSnapshot.exports.map(item => ({
    ...item, descriptorSha256: digest(8888)
  })) };
  expectCode(() => created.store.bindExport({ expectedStoreRevision: claim.head.storeRevision,
    request: exportRequest, snapshot: altered, binding }), 'INVALID_TRANSITION');
  expectCode(() => created.store.bindExport({ expectedStoreRevision: claim.head.storeRevision,
    request: exportRequest, snapshot: modelSnapshot(candidate.model, candidate.state), binding }), 'REVISION_MISMATCH');
  const otherBegin = beginExport(candidate.model, candidate.state, 1, 2);
  expectCode(() => created.store.bindExport({ expectedStoreRevision: claim.head.storeRevision,
    request: exportRequest, snapshot: modelSnapshot(candidate.model, otherBegin), binding }), 'INVALID_TRANSITION');
  const bound = created.store.bindExport({ expectedStoreRevision: claim.head.storeRevision,
    request: exportRequest, snapshot: beginSnapshot, binding });
  const stillPending = { ...beginSnapshot, revision: beginSnapshot.revision + 1 };
  expectCode(() => created.store.finish({ expectedStoreRevision: bound.head.storeRevision,
    request: exportRequest, snapshot: stillPending }), 'INVALID_TRANSITION');
  expect(publishExport(created, { request: exportRequest, claimed: claim, begun: begin,
    snapshot: beginSnapshot, binding, bound, model: candidate.model }).result.operation.phase).toBe('DONE');
});

test('clean unpublished export reservations remain readable after a later candidate cancellation', () => {
  const created = fixture();
  initialize(created);
  const candidate = prepareCreate(created, 1, uuid(9647));
  finishCreate(created, candidate);
  const exported = prepareExport(created, candidate, 1, uuid(9648));
  const refusal = { published: false, durable: false, quiescent: true, cleanupComplete: true };
  const held = created.store.hold({ expectedStoreRevision: exported.bound.head.storeRevision,
    request: exported.request, outcome: refusal });
  expect(held.operation.phase).toBe('CLEAN_FAILURE');
  const cancelledState = candidate.model.transition(exported.begun, { type: 'CANCEL_CANDIDATE',
    expectedRevision: exported.begun.revision, keyId: uuid(101) }).state;
  const cancelRequest = request('CANCEL_CANDIDATE', exported.begun.revision,
    { keyId: uuid(101) }, uuid(9649));
  const cancelled = created.store.finish({ expectedStoreRevision: held.head.storeRevision,
    request: cancelRequest, snapshot: modelSnapshot(candidate.model, cancelledState) });
  created.store.close();
  const recovered = reopened(created).read();
  expect(recovered.head.modelRevision).toBe(cancelled.head.modelRevision);
  expect(recovered.operations.find(operation => operation.opId === exported.request.opId).phase).toBe('CLEAN_FAILURE');
});

test('pure transitions reject missing, wrong-role, and previously retired targets', () => {
  const uninitializedModel = emptyModel();
  const missingExport = fixture();
  initialize(missingExport);
  const missingAck = request('ACK_EXPORT', 0, { binding: {
    modelId: missingExport.modelId, purpose: 'portable-backup', keyId: uuid(101), fingerprint: digest(101),
    keyGeneration: 1, exportId: uuid(1001), exportGeneration: 1, descriptorVersion: 1,
    descriptorSha256: digest(1001)
  } }, uuid(9651));
  expectCode(() => missingExport.store.finish({ expectedStoreRevision: 0, request: missingAck,
    snapshot: { ...uninitializedModel.snapshot, revision: 1 } }), 'INVALID_TRANSITION');

  const active = createActiveStoreFixture(fixture);
  const staleState = { ...active.snapshot, revision: active.snapshot.revision + 1 };
  const wrongCancel = request('CANCEL_CANDIDATE', active.state.revision, { keyId: uuid(101) }, uuid(9652));
  const retiredActive = { ...staleState, keys: staleState.keys.map(key => key.keyId === uuid(101)
    ? { ...key, role: 'retired', reason: 'cancelled-pending' } : key) };
  expectCode(() => active.created.store.finish({ expectedStoreRevision: active.storeRevision,
    request: wrongCancel, snapshot: retiredActive }), 'INVALID_TRANSITION');
  const missingCancel = request('CANCEL_CANDIDATE', active.state.revision, { keyId: uuid(999) }, uuid(9653));
  expectCode(() => active.created.store.finish({ expectedStoreRevision: active.storeRevision,
    request: missingCancel, snapshot: staleState }), 'INVALID_TRANSITION');
  const wrongActivation = request('ACTIVATE_CANDIDATE', active.state.revision, { keyId: uuid(101) }, uuid(9654));
  expectCode(() => active.created.store.finish({ expectedStoreRevision: active.storeRevision,
    request: wrongActivation, snapshot: staleState }), 'INVALID_TRANSITION');
});

test('create completion rejects valid but nonmatching model snapshots before committing', () => {
  const created = fixture();
  initialize(created);
  const candidate = prepareCreate(created, 1, uuid(9551));
  const alternateModel = createKeyLifecycleModel({ assertAuthority: () => true });
  const empty = alternateModel.initialState({ modelId: created.modelId }).state;
  const otherKey = register(alternateModel, empty, 2);
  const otherSnapshot = modelSnapshot(alternateModel, otherKey);
  expectCode(() => created.store.finish({ expectedStoreRevision: candidate.claim.head.storeRevision,
    request: candidate.request, snapshot: otherSnapshot }), 'INVALID_TRANSITION');
  expectCode(() => created.store.finish({ expectedStoreRevision: candidate.claim.head.storeRevision,
    request: candidate.request, snapshot: { ...candidate.snapshot, keys: [], revision: 1 } }), 'INVALID_TRANSITION');
  expectCode(() => created.store.finish({ expectedStoreRevision: candidate.claim.head.storeRevision,
    request: candidate.request, snapshot: emptyModel().snapshot }), 'REVISION_MISMATCH');
  const cancelled = { schemaVersion: 1, modelId: created.modelId, purpose: 'portable-backup', revision: 1,
    runtimeEnabled: false, keys: [{ keyId: uuid(101), fingerprint: digest(101), generation: 1,
      role: 'retired', reason: 'cancelled-pending' }], exports: [] };
  expectCode(() => created.store.finish({ expectedStoreRevision: candidate.claim.head.storeRevision,
    request: candidate.request, snapshot: cancelled }), 'INVALID_TRANSITION');
  expect(finishCreate(created, candidate).operation.phase).toBe('DONE');
});

test('model transition guards refuse metadata changes independently of their input parser', () => {
  const current = { schemaVersion: 1, modelId: uuid(1), purpose: 'portable-backup', revision: 0,
    runtimeEnabled: false, keys: [], exports: [] };
  const changedModel = { ...current, modelId: uuid(2), revision: 1 };
  expectCode(() => lifecycleStoreRecords.assertTransition(current,
    { type: 'CREATE_CANDIDATE', keyId: uuid(101) }, changedModel, 'create'), 'INVALID_TRANSITION');
});

test('record transition guards reject malformed non-current snapshots without weakening model validation', () => {
  runStoreRecordGuardCases(expectCode);
});

test('bounded store views reject over-history, duplicate reservations, and orphaned model rows', () => {
  const empty = emptyModel();
  const head = lifecycleStoreRecords.makeHead(empty.snapshot, 2, empty.modelId);
  const firstCreate = request('CREATE_CANDIDATE', 0, { keyId: uuid(101) }, uuid(9521));
  const intent = lifecycleStoreRecords.makeOperation(firstCreate, 'INTENT', empty.modelId);
  expectCode(() => lifecycleStoreRecords.validateStoreView(head, [intent, intent], empty.modelId), 'STORE_CORRUPT');
  const duplicateCreate = lifecycleStoreRecords.makeOperation({ ...firstCreate, opId: uuid(9522) },
    'INTENT', empty.modelId);
  expectCode(() => lifecycleStoreRecords.validateStoreView(head, [intent, duplicateCreate], empty.modelId), 'STORE_CORRUPT');
  const firstExport = request('EXPORT_RECOVERY', 0,
    { keyId: uuid(101), exportId: uuid(1001) }, uuid(9523));
  const secondExport = { ...firstExport, opId: uuid(9524) };
  const exportRows = [lifecycleStoreRecords.makeOperation(firstExport, 'INTENT', empty.modelId),
    lifecycleStoreRecords.makeOperation(secondExport, 'INTENT', empty.modelId)];
  expectCode(() => lifecycleStoreRecords.validateStoreView(head, exportRows, empty.modelId), 'STORE_CORRUPT');
  expectCode(() => lifecycleStoreRecords.validateStoreView(head, new Array(4097).fill(intent), empty.modelId),
    'STORE_CORRUPT');
  const orphanKeyHead = lifecycleStoreRecords.makeHead({ ...modelSnapshot(empty.model, register(empty.model,
    empty.state, 1)), revision: 0 }, 0, empty.modelId);
  expectCode(() => lifecycleStoreRecords.validateStoreView(orphanKeyHead, [], empty.modelId), 'STORE_CORRUPT');

  const candidateState = register(empty.model, empty.state, 1);
  const candidateSnapshot = modelSnapshot(empty.model, candidateState);
  const createRequest = request('CREATE_CANDIDATE', 0, { keyId: uuid(101) }, uuid(9525));
  const createReceipt = makeReceipt(createRequest, candidateSnapshot, code('DONE'));
  const createDone = lifecycleStoreRecords.makeOperation(createRequest, 'DONE', empty.modelId,
    { terminalResult: createReceipt });
  const exportState = beginExport(empty.model, candidateState, 1, 1);
  const orphanExportHead = lifecycleStoreRecords.makeHead(modelSnapshot(empty.model, exportState), 1, empty.modelId);
  expectCode(() => lifecycleStoreRecords.validateStoreView(orphanExportHead, [createDone], empty.modelId),
    'STORE_CORRUPT');
  expectCode(() => lifecycleStoreRecords.validateStoreView(head, [intent], uuid(2)), 'STORE_CORRUPT');
});

test('pure ACK, activation, cancellation, and loss transitions commit atomically with receipts', () => {
  const { created, model, state, storeRevision } = createActiveStoreFixture(fixture);
  let current = state;
  let currentStoreRevision = storeRevision;
  const candidateState = register(model, current, 2);
  const candidateRequest = request('CREATE_CANDIDATE', current.revision,
    { keyId: uuid(102) }, uuid(9501));
  const claimed = created.store.claim({ expectedStoreRevision: currentStoreRevision, request: candidateRequest });
  const candidateDone = created.store.finish({ expectedStoreRevision: claimed.head.storeRevision,
    request: candidateRequest, snapshot: modelSnapshot(model, candidateState) });
  current = candidateState;
  currentStoreRevision = candidateDone.head.storeRevision;
  const cancelRequest = request('CANCEL_CANDIDATE', current.revision, { keyId: uuid(102) }, uuid(9502));
  const cancelled = model.transition(current, { type: 'CANCEL_CANDIDATE', expectedRevision: current.revision,
    keyId: uuid(102) }).state;
  const cancelDone = created.store.finish({ expectedStoreRevision: currentStoreRevision, request: cancelRequest,
    snapshot: modelSnapshot(model, cancelled) });
  expect(cancelDone.operation.phase).toBe('DONE');
  expect(cancelDone.operation.terminalResult.identity).toBeNull();
  expect(cancelDone.head.modelRevision).toBe(current.revision + 1);

  const lostRequest = request('REPORT_LOST', cancelled.revision, { keyId: uuid(101) }, uuid(9503));
  const lost = model.transition(cancelled, { type: 'REPORT_LOST', expectedRevision: cancelled.revision,
    keyId: uuid(101) }).state;
  expectCode(() => created.store.finish({ expectedStoreRevision: cancelDone.head.storeRevision,
    request: { ...lostRequest, expectedRevision: lostRequest.expectedRevision - 1 },
    snapshot: modelSnapshot(model, lost) }), 'REVISION_MISMATCH');
  const lostDone = created.store.finish({ expectedStoreRevision: cancelDone.head.storeRevision,
    request: lostRequest, snapshot: modelSnapshot(model, lost) });
  expect(lostDone.operation.phase).toBe('DONE');
  expect(lostDone.head.snapshot.keys.find(key => key.keyId === uuid(101)).role).toBe('retired');
  expect(lostDone.head.snapshot.keys.some(key => key.role === 'active')).toBe(false);
  expect(created.store.finish({ expectedStoreRevision: 0, request: lostRequest,
    snapshot: modelSnapshot(model, lost) }).changed).toBe(false);
  created.store.close();
  const recovered = reopened(created).read();
  expect(recovered.operations.find(operation => operation.opId === cancelRequest.opId).terminalResult.code).toBe(code('DONE'));
  expect(recovered.operations.find(operation => operation.opId === lostRequest.opId).terminalResult.code).toBe(code('DONE'));
});

test('activation preserves retirement reasons from earlier candidates in a fresh store view', () => {
  const { created, model, state } = createActiveStoreFixture(fixture);
  const secondState = register(model, state, 2);
  const secondRequest = request('CREATE_CANDIDATE', state.revision, { keyId: uuid(102) }, uuid(9511));
  const secondClaim = created.store.claim({ expectedStoreRevision: created.store.read().head.storeRevision,
    request: secondRequest });
  let finished = created.store.finish({ expectedStoreRevision: secondClaim.head.storeRevision,
    request: secondRequest, snapshot: modelSnapshot(model, secondState) });
  const cancelledState = model.transition(secondState, { type: 'CANCEL_CANDIDATE',
    expectedRevision: secondState.revision, keyId: uuid(102) }).state;
  const cancelRequest = request('CANCEL_CANDIDATE', secondState.revision, { keyId: uuid(102) }, uuid(9512));
  finished = created.store.finish({ expectedStoreRevision: finished.head.storeRevision, request: cancelRequest,
    snapshot: modelSnapshot(model, cancelledState) });
  const thirdState = register(model, cancelledState, 3);
  const thirdRequest = request('CREATE_CANDIDATE', cancelledState.revision, { keyId: uuid(103) }, uuid(9513));
  const thirdClaim = created.store.claim({ expectedStoreRevision: finished.head.storeRevision,
    request: thirdRequest });
  finished = created.store.finish({ expectedStoreRevision: thirdClaim.head.storeRevision,
    request: thirdRequest, snapshot: modelSnapshot(model, thirdState) });
  const thirdCreate = { model, state: thirdState };
  const exported = prepareExport(created, thirdCreate, 3, uuid(9514));
  const published = publishExport(created, exported);
  const ackRequest = request('ACK_EXPORT', published.published.revision,
    { binding: published.binding }, uuid(9515));
  const acked = acknowledge(model, published.published, 3);
  const ackDone = created.store.finish({ expectedStoreRevision: published.result.head.storeRevision,
    request: ackRequest, snapshot: modelSnapshot(model, acked) });
  const activeState = activate(model, acked, 3);
  const activateRequest = request('ACTIVATE_CANDIDATE', acked.revision, { keyId: uuid(103) }, uuid(9516));
  const activated = created.store.finish({ expectedStoreRevision: ackDone.head.storeRevision,
    request: activateRequest, snapshot: modelSnapshot(model, activeState) });
  expect(activated.head.snapshot.keys.find(key => key.keyId === uuid(102))).toMatchObject({
    role: 'retired', reason: 'cancelled-pending'
  });
  expect(activated.head.snapshot.keys.find(key => key.keyId === uuid(103)).role).toBe('active');
});

test('a held candidate permits different-key decryption but blocks encryption and its own key', () => {
  const { created, state, snapshot } = createActiveStoreFixture(fixture);
  const candidate = request('CREATE_CANDIDATE', state.revision, { keyId: uuid(102) }, uuid(9401));
  const claimed = created.store.claim({ expectedStoreRevision: created.store.read().head.storeRevision,
    request: candidate });
  const held = created.store.hold({ expectedStoreRevision: claimed.head.storeRevision, request: candidate,
    outcome: { published: null, durable: false, quiescent: true, cleanupComplete: false } });
  const decrypt = request('LEASE_DECRYPT', state.revision, { keyId: uuid(101) }, uuid(9402));
  const lease = created.store.claim({ expectedStoreRevision: held.head.storeRevision, request: decrypt });
  expect(lease.operation.phase).toBe('INTENT');
  const leaseDone = created.store.finish({ expectedStoreRevision: lease.head.storeRevision,
    request: decrypt, snapshot });
  expect(leaseDone.operation.phase).toBe('DONE');
  expect(leaseDone.head.modelRevision).toBe(state.revision);
  expect(leaseDone.head.snapshot).toEqual(snapshot);
  expectCode(() => created.store.claim({ expectedStoreRevision: leaseDone.head.storeRevision,
    request: request('CREATE_CANDIDATE', state.revision, { keyId: uuid(103) }, uuid(9405)) }), 'RECOVERY_REQUIRED');
  expectCode(() => created.store.claim({ expectedStoreRevision: leaseDone.head.storeRevision,
    request: request('LEASE_ENCRYPT', state.revision, { keyId: uuid(101) }, uuid(9403)) }), 'RECOVERY_REQUIRED');
  expectCode(() => created.store.claim({ expectedStoreRevision: leaseDone.head.storeRevision,
    request: request('LEASE_DECRYPT', state.revision, { keyId: uuid(102) }, uuid(9404)) }), 'RECOVERY_REQUIRED');
  expectCode(() => created.store.finish({ expectedStoreRevision: leaseDone.head.storeRevision,
    request: candidate, snapshot }), 'RECOVERY_REQUIRED');
});

test('lease HOLD and clean refusal cannot be completed by a finish call', () => {
  const held = createActiveStoreFixture(fixture);
  const heldRequest = request('LEASE_DECRYPT', held.state.revision, { keyId: uuid(101) }, uuid(9371));
  const heldClaim = held.created.store.claim({ expectedStoreRevision: held.storeRevision, request: heldRequest });
  const unknown = { published: null, durable: false, quiescent: false, cleanupComplete: false };
  const holdResult = held.created.store.hold({ expectedStoreRevision: heldClaim.head.storeRevision,
    request: heldRequest, outcome: unknown });
  expectCode(() => held.created.store.finish({ expectedStoreRevision: holdResult.head.storeRevision,
    request: heldRequest, snapshot: held.snapshot }), 'RECOVERY_REQUIRED');

  const refused = createActiveStoreFixture(fixture);
  const refusedRequest = request('LEASE_DECRYPT', refused.state.revision,
    { keyId: uuid(101) }, uuid(9372));
  const refusalClaim = refused.created.store.claim({ expectedStoreRevision: refused.storeRevision,
    request: refusedRequest });
  const clean = { published: false, durable: false, quiescent: true, cleanupComplete: true };
  const refusal = refused.created.store.hold({ expectedStoreRevision: refusalClaim.head.storeRevision,
    request: refusedRequest, outcome: clean });
  expectCode(() => refused.created.store.finish({ expectedStoreRevision: refusal.head.storeRevision,
    request: refusedRequest, snapshot: refused.snapshot }), 'INVALID_TRANSITION');
});

test('disjoint decrypt leases allow unrelated mutations and finish against the latest snapshot', () => {
  const { created, model, state, snapshot } = createActiveStoreFixture(fixture);
  const decrypt = request('LEASE_DECRYPT', state.revision, { keyId: uuid(101) }, uuid(9301));
  const lease = created.store.claim({ expectedStoreRevision: created.store.read().head.storeRevision,
    request: decrypt });
  const candidateRequest = request('CREATE_CANDIDATE', state.revision, { keyId: uuid(102) }, uuid(9302));
  const candidateClaim = created.store.claim({ expectedStoreRevision: lease.head.storeRevision,
    request: candidateRequest });
  const createdState = register(model, state, 2);
  const candidateDone = created.store.finish({ expectedStoreRevision: candidateClaim.head.storeRevision,
    request: candidateRequest, snapshot: modelSnapshot(model, createdState) });
  expect(candidateDone.head.modelRevision).toBe(state.revision + 1);
  expect(candidateDone.head.snapshot.keys).toHaveLength(2);
  expect(candidateDone.head.storeRevision).toBe(lease.head.storeRevision + 2);
  const latestLease = created.store.finish({ expectedStoreRevision: candidateDone.head.storeRevision,
    request: decrypt, snapshot: candidateDone.head.snapshot });
  expect(latestLease.operation.phase).toBe('DONE');
  expect(latestLease.head.snapshot).toEqual(candidateDone.head.snapshot);
  expect(latestLease.head.modelRevision).toBe(createdState.revision);
  expect(snapshot.keys[0].role).toBe('active');
});

test('unfinished lease blocks same-key mutation and ACTIVATE locks the prior active key', () => {
  const { created, state, model, storeRevision } = createActiveStoreFixture(fixture);
  const leaseRequest = request('LEASE_DECRYPT', state.revision, { keyId: uuid(101) }, uuid(19251));
  const lease = created.store.claim({ expectedStoreRevision: storeRevision, request: leaseRequest });
  const lossRequest = request('REPORT_LOST', state.revision, { keyId: uuid(101) }, uuid(19252));
  const lost = model.transition(state, { type: 'REPORT_LOST', expectedRevision: state.revision, keyId: uuid(101) }).state;
  expectCode(() => created.store.finish({ expectedStoreRevision: lease.head.storeRevision,
    request: lossRequest, snapshot: modelSnapshot(model, lost) }), 'RECOVERY_REQUIRED');
  const candidateRequest = request('CREATE_CANDIDATE', state.revision, { keyId: uuid(102) }, uuid(19253));
  const claimed = created.store.claim({ expectedStoreRevision: lease.head.storeRevision, request: candidateRequest });
  const pending = register(model, state, 2);
  const done = created.store.finish({ expectedStoreRevision: claimed.head.storeRevision,
    request: candidateRequest, snapshot: modelSnapshot(model, pending) });
  const begin = beginExport(model, pending, 2, 2);
  const binding = { ...begin.exports[1] };
  delete binding.status;
  const exportRequest = request('EXPORT_RECOVERY', pending.revision,
    { keyId: uuid(102), exportId: uuid(1002) }, uuid(19254));
  const exportClaim = created.store.claim({ expectedStoreRevision: done.head.storeRevision, request: exportRequest });
  const bound = created.store.bindExport({ expectedStoreRevision: exportClaim.head.storeRevision,
    request: exportRequest, snapshot: modelSnapshot(model, begin), binding });
  const publishedState = publish(model, begin, 2);
  const exportDone = created.store.finish({ expectedStoreRevision: bound.head.storeRevision,
    request: exportRequest, snapshot: modelSnapshot(model, publishedState) });
  const acked = acknowledge(model, publishedState, 2);
  const ackRequest = request('ACK_EXPORT', publishedState.revision, { binding }, uuid(19255));
  const ackDone = created.store.finish({ expectedStoreRevision: exportDone.head.storeRevision,
    request: ackRequest, snapshot: modelSnapshot(model, acked) });
  const activated = activate(model, acked, 2);
  const activateRequest = request('ACTIVATE_CANDIDATE', acked.revision, { keyId: uuid(102) }, uuid(19256));
  expectCode(() => created.store.finish({ expectedStoreRevision: ackDone.head.storeRevision,
    request: activateRequest, snapshot: modelSnapshot(model, activated) }), 'RECOVERY_REQUIRED');
});
