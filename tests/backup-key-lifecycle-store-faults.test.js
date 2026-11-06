'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createFixtureLifecycleStore } = require('../lib/backup-key-lifecycle-store');
const { LIMITS, makeReceipt, parseRequest } = require('../lib/backup-key-lifecycle-contract');
const {
  makeDatabaseConstructor,
  createStoreFixture,
  PRIVATE_ROOT,
  emptyModel,
  request,
  prepareCreate,
  finishCreate,
  prepareActiveStore,
  uuid,
  digest
} = require('./helpers/backup-key-lifecycle-store-fixtures');
const {
  rawDatabase,
  faultDatabase,
  faultFilesystem,
  addLeaseHistory,
  addModelLimitHistory,
  rawUpdateOperation
} = require('./helpers/backup-key-lifecycle-store-fault-fixtures');

const fixtures = [];

function fixture(options) {
  const created = createStoreFixture(options);
  fixtures.push(created);
  return created;
}

function reopen(created, Database = makeDatabaseConstructor(), fsImpl = fs) {
  const store = createFixtureLifecycleStore({ notesDir: created.notesDir, storeRoot: created.storeRoot,
    modelId: created.modelId, Database, fsImpl });
  fixtures.push({ ...created, store });
  return store;
}

function code(suffix) { return `C07C_${suffix}`; }

function expectCode(action, suffix) {
  expect(action).toThrow(expect.objectContaining({ code: code(suffix), message: code(suffix) }));
}

function initialize(created) { return created.store.initialize({ snapshot: emptyModel().snapshot }); }

function claimedFixture(opId) {
  const created = fixture();
  initialize(created);
  const candidate = request('CREATE_CANDIDATE', 0, { keyId: uuid(101) }, opId);
  created.store.claim({ expectedStoreRevision: 0, request: candidate });
  created.store.close();
  return { created, request: candidate };
}

function expectCorruptRead(created) { expectCode(() => reopen(created).read(), 'STORE_CORRUPT'); }

afterEach(() => {
  for (const created of fixtures.splice(0)) {
    try { created.store.close(); }
    catch (error) {
      if (error.code !== code('UNSETTLED')) throw error;
    }
  }
});

test('safe paths require canonical owner-pinned roots, private leaf files, and no aliases or sidecars', () => {
  const wrongMode = fixture();
  fs.chmodSync(wrongMode.storeRoot, 0o750);
  expectCode(() => wrongMode.store.read(), 'UNSAFE_PATH');
  fs.chmodSync(wrongMode.storeRoot, 0o700);

  const unsafeParent = fixture();
  fs.chmodSync(unsafeParent.base, 0o777);
  expectCode(() => unsafeParent.store.read(), 'UNSAFE_PATH');
  fs.chmodSync(unsafeParent.base, 0o700);

  const missingRoot = fixture();
  fs.rmdirSync(missingRoot.storeRoot);
  expectCode(() => missingRoot.store.read(), 'UNSAFE_PATH');

  const symlinkRoot = fixture();
  const movedRoot = `${symlinkRoot.storeRoot}-moved`;
  fs.renameSync(symlinkRoot.storeRoot, movedRoot);
  fs.symlinkSync(movedRoot, symlinkRoot.storeRoot);
  expectCode(() => symlinkRoot.store.read(), 'UNSAFE_PATH');

  const hardlinked = fixture();
  initialize(hardlinked);
  hardlinked.store.close();
  const alias = `${hardlinked.base}/lifecycle-alias`;
  fs.linkSync(hardlinked.databasePath, alias);
  expectCode(() => reopen(hardlinked).read(), 'UNSAFE_PATH');

  const unsafeWal = fixture();
  initialize(unsafeWal);
  unsafeWal.store.close();
  fs.writeFileSync(`${unsafeWal.databasePath}-wal`, 'not a supported journal', { mode: 0o600 });
  expectCode(() => reopen(unsafeWal).read(), 'UNSAFE_PATH');
  fs.unlinkSync(`${unsafeWal.databasePath}-wal`);

  const unsafeShm = fixture();
  initialize(unsafeShm);
  unsafeShm.store.close();
  fs.writeFileSync(`${unsafeShm.databasePath}-shm`, 'no shared memory', { mode: 0o600 });
  expectCode(() => reopen(unsafeShm).read(), 'UNSAFE_PATH');
  fs.unlinkSync(`${unsafeShm.databasePath}-shm`);

  const unknown = fixture();
  initialize(unknown);
  unknown.store.close();
  fs.writeFileSync(`${unknown.storeRoot}/unexpected-sidecar`, 'unknown', { mode: 0o600 });
  expectCode(() => reopen(unknown).read(), 'UNSAFE_PATH');
});

test('a sticky writable trusted ancestor is admitted without weakening the private database root', () => {
  const parent = fs.mkdtempSync(path.join(PRIVATE_ROOT, 'sticky-policy-'));
  const sticky = path.join(parent, 'sticky');
  fs.mkdirSync(sticky, { mode: 0o1777 });
  fs.chmodSync(sticky, 0o1777);
  const notesDir = path.join(sticky, 'notes');
  const authDir = path.join(notesDir, 'auth');
  const storeRoot = path.join(authDir, 'backup-lifecycle');
  fs.mkdirSync(notesDir, { mode: 0o700 });
  fs.mkdirSync(authDir, { mode: 0o700 });
  fs.mkdirSync(storeRoot, { mode: 0o700 });
  const store = createFixtureLifecycleStore({ notesDir, storeRoot, modelId: uuid(1),
    Database: makeDatabaseConstructor(), fsImpl: fs });
  fixtures.push({ store });
  expect(store.initialize({ snapshot: emptyModel().snapshot }).head.modelRevision).toBe(0);
  expect(fs.lstatSync(sticky).mode & 0o1000).toBe(0o1000);
});

test('root and database identity changes quarantine an already-open store', () => {
  const created = fixture();
  initialize(created);
  const moved = `${created.storeRoot}-old`;
  fs.renameSync(created.storeRoot, moved);
  fs.mkdirSync(created.storeRoot, { mode: 0o700 });
  expectCode(() => created.store.read(), 'UNSAFE_PATH');
  expectCode(() => created.store.read(), 'UNSAFE_PATH');
  created.store.close();

  const second = fixture();
  initialize(second);
  fs.linkSync(second.databasePath, `${second.base}/database-alias`);
  expectCode(() => second.store.read(), 'UNSAFE_PATH');
});

test('foreign modes, sizes, owners, descriptor identities, and non-directory roots fail closed', () => {
  const wrongMode = fixture();
  initialize(wrongMode);
  wrongMode.store.close();
  fs.chmodSync(wrongMode.databasePath, 0o640);
  expectCode(() => reopen(wrongMode).read(), 'UNSAFE_PATH');
  fs.chmodSync(wrongMode.databasePath, 0o600);

  const badOwnerControl = { marker: 'stat owner sentinel', statOverride: {
    method: 'lstatSync', match: args => String(args[0]).endsWith('/lifecycle.sqlite'), values: { uid: process.getuid() + 1 }
  } };
  const badOwner = fixture();
  initialize(badOwner);
  badOwner.store.close();
  expectCode(() => reopen(badOwner, makeDatabaseConstructor(), faultFilesystem(badOwnerControl)).read(), 'UNSAFE_PATH');

  const oversizedControl = { marker: 'stat size sentinel', statOverride: {
    method: 'lstatSync', match: args => String(args[0]).endsWith('/lifecycle.sqlite'),
    values: { size: Number.MAX_SAFE_INTEGER }
  } };
  const oversized = fixture();
  initialize(oversized);
  oversized.store.close();
  expectCode(() => reopen(oversized, makeDatabaseConstructor(), faultFilesystem(oversizedControl)).read(), 'UNSAFE_PATH');

  const movedFile = fixture();
  initialize(movedFile);
  const movedPath = path.join(movedFile.base, 'moved.sqlite');
  fs.renameSync(movedFile.databasePath, movedPath);
  fs.copyFileSync(movedPath, movedFile.databasePath);
  fs.chmodSync(movedFile.databasePath, 0o600);
  expectCode(() => movedFile.store.read(), 'UNSAFE_PATH');

  const nonDirectoryControl = { marker: 'root type sentinel', statOverride: {
    method: 'fstatSync', match: (args, fdPaths) => fdPaths.get(args[0]) === '/',
    values: { isDirectory: () => false }
  } };
  const wrongRootType = fixture({ fsImpl: faultFilesystem(nonDirectoryControl) });
  expectCode(() => wrongRootType.store.read(), 'UNSAFE_PATH');
});

test('filesystem exception categories, directory scans, exclusive races, and cleanup uncertainty are bounded', () => {
  const primitive = fixture({ fsImpl: faultFilesystem({ failure: {
    method: 'openSync', match: args => args[0] === '/', error: 'private primitive error'
  } }) });
  expectCode(() => primitive.store.read(), 'UNSAFE_PATH');

  const proxyError = new Proxy(new Error('proxy path secret'), {});
  const proxied = fixture({ fsImpl: faultFilesystem({ failure: {
    method: 'openSync', match: args => args[0] === '/', error: proxyError
  } }) });
  expectCode(() => proxied.store.read(), 'UNSAFE_PATH');

  const badEntries = fixture({ fsImpl: faultFilesystem({ readdirValue: null }) });
  expectCode(() => badEntries.store.read(), 'UNSAFE_PATH');

  const nonEnoent = Object.assign(new Error('private path error'), { code: 'EACCES' });
  const badLeaf = fixture();
  initialize(badLeaf);
  badLeaf.store.close();
  const failingStat = faultFilesystem({ failure: {
    method: 'lstatSync', match: args => String(args[0]).endsWith('/lifecycle.sqlite'), error: nonEnoent
  } });
  expectCode(() => reopen(badLeaf, makeDatabaseConstructor(), failingStat).read(), 'UNSAFE_PATH');

  const noCode = fixture();
  initialize(noCode);
  noCode.store.close();
  expectCode(() => reopen(noCode, makeDatabaseConstructor(), faultFilesystem({ failure: {
    method: 'lstatSync', match: args => String(args[0]).endsWith('/lifecycle.sqlite'), error: new Error('no code')
  } })).read(), 'UNSAFE_PATH');

  const primitiveLeaf = fixture();
  initialize(primitiveLeaf);
  primitiveLeaf.store.close();
  expectCode(() => reopen(primitiveLeaf, makeDatabaseConstructor(), faultFilesystem({ failure: {
    method: 'lstatSync', match: args => String(args[0]).endsWith('/lifecycle.sqlite'), error: 'private primitive'
  } })).read(), 'UNSAFE_PATH');

  const unreadableEntries = fixture({ fsImpl: faultFilesystem({ failure: {
    method: 'readdirSync', error: new Error('directory scan sentinel')
  } }) });
  expectCode(() => unreadableEntries.store.read(), 'UNSAFE_PATH');

  const foreignDirectory = fixture({ fsImpl: faultFilesystem({ statOverride: {
    method: 'fstatSync', match: (args, fdPaths) => fdPaths.get(args[0]) === '/',
    values: { uid: process.getuid() + 1 }
  } }) });
  expectCode(() => foreignDirectory.store.read(), 'UNSAFE_PATH');

  const raceControl = { createRace: true };
  const race = fixture({ fsImpl: faultFilesystem(raceControl) });
  expectCode(() => initialize(race), 'CONFLICT');
  expect(fs.statSync(race.databasePath).mode & 0o7777).toBe(0o600);

  const earlyClose = fixture({ fsImpl: faultFilesystem({
    failure: { method: 'fstatSync', match: (args, fdPaths) => fdPaths.get(args[0]) === '/',
      error: new Error('root stat sentinel') },
    closeThenThrow: true
  }) });
  expectCode(() => earlyClose.store.read(), 'UNSETTLED');
});

test('pinned leaf admission and database-open cleanup failures never adopt replacements', () => {
  const symlinked = fixture();
  initialize(symlinked);
  symlinked.store.close();
  const target = path.join(symlinked.base, 'database-target.sqlite');
  fs.renameSync(symlinked.databasePath, target);
  fs.symlinkSync(target, symlinked.databasePath);
  expectCode(() => reopen(symlinked).read(), 'UNSAFE_PATH');

  const pinned = fixture();
  initialize(pinned);
  pinned.store.close();
  const pinFault = faultFilesystem({
    statOverride: { method: 'fstatSync', match: (args, fdPaths) => String(fdPaths.get(args[0])).endsWith('/lifecycle.sqlite'),
      values: { ino: -1 } },
    closeThenThrow: true
  });
  expectCode(() => reopen(pinned, makeDatabaseConstructor(), pinFault).read(), 'UNSETTLED');

  const pinReject = faultFilesystem({ statOverride: {
    method: 'fstatSync', match: (args, fdPaths) => String(fdPaths.get(args[0])).endsWith('/lifecycle.sqlite'),
    values: { ino: -1 }
  } });
  expectCode(() => reopen(pinned, makeDatabaseConstructor(), pinReject).read(), 'UNSAFE_PATH');

  const pinOpenFailure = faultFilesystem({ failure: {
    method: 'openSync', match: args => String(args[0]).endsWith('/lifecycle.sqlite'),
    error: Object.assign(new Error('pinned leaf open'), { code: 'EACCES' })
  } });
  expectCode(() => reopen(pinned, makeDatabaseConstructor(), pinOpenFailure).read(), 'UNSAFE_PATH');

  const newLeaf = fixture({ fsImpl: faultFilesystem({
    statOverride: { method: 'lstatSync', match: args => String(args[0]).endsWith('/lifecycle.sqlite'),
      values: { mode: 0o100640 } },
    closeThenThrow: true
  }) });
  expectCode(() => initialize(newLeaf), 'UNSETTLED');

  const badNewLeaf = fixture({ fsImpl: faultFilesystem({ statOverride: {
    method: 'lstatSync', match: args => String(args[0]).endsWith('/lifecycle.sqlite'), values: { mode: 0o100640 }
  } }) });
  expectCode(() => initialize(badNewLeaf), 'UNSAFE_PATH');

  const openRace = function Database() { throw Object.assign(new Error('exclusive open race'), { code: 'EEXIST' }); };
  const openExists = fixture({ Database: openRace });
  expectCode(() => initialize(openExists), 'CONFLICT');
  expect(fs.statSync(openExists.databasePath).mode & 0o7777).toBe(0o600);
});

test('directory entry snapshots fail closed when a leaf disappears or a scan is stale', () => {
  const staleNames = fixture({ fsImpl: faultFilesystem({ readdirValue: ['lifecycle.sqlite'] }) });
  expectCode(() => initialize(staleNames), 'UNSAFE_PATH');

  const missing = fixture();
  expectCode(() => missing.store.read(), 'NOT_INITIALIZED');
  expect(fs.existsSync(missing.databasePath)).toBe(false);
});

test('preflight accepts only safely admitted rollback journals and rejects broken database constructors', () => {
  const journal = fixture();
  initialize(journal);
  journal.store.close();
  fs.writeFileSync(`${journal.databasePath}-journal`, '', { mode: 0o600 });
  let opened = 0;
  const unavailableDatabase = function Database() { opened++; throw new Error('database open secret'); };
  expectCode(() => reopen(journal, unavailableDatabase).read(), 'STORE_UNAVAILABLE');
  expect(opened).toBe(1);

  const constructorFailure = fixture();
  initialize(constructorFailure);
  constructorFailure.store.close();
  const brokenConstructor = function Database() { throw new Error('database open secret'); };
  expectCode(() => reopen(constructorFailure, brokenConstructor).read(), 'STORE_UNAVAILABLE');

  const unsafeAfterOpen = fixture({ Database: makeDatabaseConstructor(database => {
    fs.chmodSync(unsafeAfterOpen.databasePath, 0o640);
    return { close() { database.close(); throw new Error('close after open sentinel'); } };
  }) });
  expectCode(() => initialize(unsafeAfterOpen), 'UNSETTLED');
});

test('a valid concurrent rollback journal is admitted to SQLite locking instead of rejected as unsafe', () => {
  const created = fixture();
  initialize(created);
  created.store.close();
  const Database = makeDatabaseConstructor();
  let writer = new Database(created.databasePath, { fileMustExist: true, timeout: 1000 });
  let observer;
  try {
    writer.pragma('journal_mode = DELETE');
    writer.pragma('synchronous = EXTRA');
    writer.exec('BEGIN IMMEDIATE');
    writer.prepare('UPDATE lifecycle_head SET store_revision = 1 WHERE singleton = 1').run();
    expect(fs.lstatSync(`${created.databasePath}-journal`).isFile()).toBe(true);
    observer = reopen(created);
    expect(observer.read().head.storeRevision).toBe(0);
    writer.exec('COMMIT');
    writer.close();
    writer = undefined;
    expect(observer.read().head.storeRevision).toBe(1);
  } finally {
    if (writer) writer.close();
    if (observer) observer.close();
  }
});

test('unknown database schema versions fail closed', () => {
  const schema = fixture();
  initialize(schema);
  schema.store.close();
  const schemaDb = rawDatabase(schema);
  schemaDb.pragma('user_version = 2');
  schemaDb.close();
  expectCode(() => reopen(schema).read(), 'STORE_CORRUPT');
});

test('database identity, exact table set, strictness, and ordered columns are verified', () => {
  const foreignApp = fixture();
  initialize(foreignApp);
  foreignApp.store.close();
  let db = rawDatabase(foreignApp);
  db.pragma('application_id = 17');
  db.close();
  expectCode(() => reopen(foreignApp).read(), 'STORE_CORRUPT');

  const extraObject = fixture();
  initialize(extraObject);
  extraObject.store.close();
  db = rawDatabase(extraObject);
  db.exec('CREATE TABLE foreign_table (value TEXT)');
  db.close();
  expectCode(() => reopen(extraObject).read(), 'STORE_CORRUPT');

  const wrongHead = fixture();
  initialize(wrongHead);
  wrongHead.store.close();
  db = rawDatabase(wrongHead);
  db.exec('DROP TABLE lifecycle_head; CREATE TABLE lifecycle_head (singleton INTEGER PRIMARY KEY, junk TEXT) STRICT');
  db.close();
  expectCode(() => reopen(wrongHead).read(), 'STORE_CORRUPT');

  const nonStrict = fixture();
  initialize(nonStrict);
  nonStrict.store.close();
  db = rawDatabase(nonStrict);
  db.exec('DROP TABLE lifecycle_operations; CREATE TABLE lifecycle_operations (op_id TEXT NOT NULL PRIMARY KEY, request_json TEXT NOT NULL, phase TEXT NOT NULL, base_revision INTEGER NOT NULL, binding_json TEXT, outcome_json TEXT, terminal_result_json TEXT)');
  db.close();
  expectCode(() => reopen(nonStrict).read(), 'STORE_CORRUPT');
});

test('head row limits, canonical serialization, and scalar corruption are checked before public reads', () => {
  const noHead = fixture();
  initialize(noHead);
  noHead.store.close();
  let db = rawDatabase(noHead);
  db.exec('DELETE FROM lifecycle_head');
  db.close();
  expectCode(() => reopen(noHead).read(), 'STORE_CORRUPT');

  const longSnapshot = fixture();
  initialize(longSnapshot);
  longSnapshot.store.close();
  db = rawDatabase(longSnapshot);
  db.prepare('UPDATE lifecycle_head SET snapshot_json = ? WHERE singleton = 1')
    .run('"' + 'x'.repeat(1048576) + '"');
  db.close();
  expectCode(() => reopen(longSnapshot).read(), 'STORE_CORRUPT');

  const longModel = fixture();
  initialize(longModel);
  longModel.store.close();
  db = rawDatabase(longModel);
  db.prepare('UPDATE lifecycle_head SET model_id = ? WHERE singleton = 1').run('m'.repeat(37));
  db.close();
  expectCode(() => reopen(longModel).read(), 'STORE_CORRUPT');

  const nonCanonical = fixture();
  initialize(nonCanonical);
  const claim = prepareCreate(nonCanonical, 1, uuid(9904));
  nonCanonical.store.close();
  db = rawDatabase(nonCanonical);
  db.prepare('UPDATE lifecycle_operations SET request_json = ? WHERE op_id = ?')
    .run(JSON.stringify(claim.request, null, 2), claim.request.opId);
  db.close();
  expectCode(() => reopen(nonCanonical).read(), 'STORE_CORRUPT');
});

test('malformed head snapshots fail closed before becoming public state', () => {
  const corruptHead = fixture();
  initialize(corruptHead);
  corruptHead.store.close();
  const headDb = rawDatabase(corruptHead);
  headDb.prepare('UPDATE lifecycle_head SET snapshot_json = ? WHERE singleton = 1').run('{broken');
  headDb.close();
  expectCode(() => reopen(corruptHead).read(), 'STORE_CORRUPT');
});

test('oversized raw operation columns are rejected before JSON parsing', () => {
  const malformed = fixture();
  initialize(malformed);
  const create = prepareCreate(malformed, 1, uuid(9901));
  malformed.store.close();
  const malformedDb = rawDatabase(malformed);
  malformedDb.prepare('UPDATE lifecycle_operations SET request_json = ? WHERE op_id = ?')
    .run(JSON.stringify({ request: 's'.repeat(LIMITS.recordBytes + 1) }), create.request.opId);
  malformedDb.close();
  expectCode(() => reopen(malformed).read(), 'STORE_CORRUPT');
});

test('raw operation row bounds, nullable fields, and canonical request records fail closed', () => {
  const longId = claimedFixture(uuid(48801));
  rawUpdateOperation(longId.created, longId.request.opId, 'op_id', 'x'.repeat(37));
  expectCorruptRead(longId.created);

  const longPhase = claimedFixture(uuid(48802));
  rawUpdateOperation(longPhase.created, longPhase.request.opId, 'phase', 'INTENT' + 'x'.repeat(16));
  expectCorruptRead(longPhase.created);

  const longOutcome = claimedFixture(uuid(48803));
  rawUpdateOperation(longOutcome.created, longOutcome.request.opId, 'outcome_json', 'x'.repeat(LIMITS.recordBytes + 1));
  expectCorruptRead(longOutcome.created);

  const encodedNull = claimedFixture(uuid(48804));
  rawUpdateOperation(encodedNull.created, encodedNull.request.opId, 'binding_json', 'null');
  expectCorruptRead(encodedNull.created);

  const invalidRevision = claimedFixture(uuid(48805));
  rawUpdateOperation(invalidRevision.created, invalidRevision.request.opId, 'base_revision', -1);
  expectCorruptRead(invalidRevision.created);

  const invalidRequest = claimedFixture(uuid(48806));
  rawUpdateOperation(invalidRequest.created, invalidRequest.request.opId, 'request_json', '{}');
  expectCorruptRead(invalidRequest.created);
});

test('stored operation history must agree with head revisions, phases, and permanent reservations', () => {
  const lowRevision = claimedFixture(uuid(48701));
  const db = rawDatabase(lowRevision.created);
  db.prepare('UPDATE lifecycle_head SET store_revision = 0 WHERE singleton = 1').run();
  db.close();
  expectCorruptRead(lowRevision.created);

  const pureIntent = fixture();
  initialize(pureIntent);
  pureIntent.store.close();
  const binding = { modelId: pureIntent.modelId, purpose: 'portable-backup', keyId: uuid(101),
    fingerprint: digest(101), keyGeneration: 1, exportId: uuid(1001),
    exportGeneration: 1, descriptorVersion: 1, descriptorSha256: digest(1001) };
  const ackRequest = parseRequest({ opId: uuid(48702), expectedRevision: 0, type: 'ACK_EXPORT', binding });
  const pureDb = rawDatabase(pureIntent);
  pureDb.prepare('INSERT INTO lifecycle_operations (op_id, request_json, phase, base_revision) VALUES (?, ?, ?, ?)')
    .run(ackRequest.opId, JSON.stringify(ackRequest), 'INTENT', 0);
  pureDb.prepare('UPDATE lifecycle_head SET store_revision = 1 WHERE singleton = 1').run();
  pureDb.close();
  expectCorruptRead(pureIntent);

  const duplicate = fixture();
  initialize(duplicate);
  duplicate.store.close();
  const duplicateDb = rawDatabase(duplicate);
  const insert = duplicateDb.prepare('INSERT INTO lifecycle_operations (op_id, request_json, phase, base_revision, binding_json, outcome_json, terminal_result_json) VALUES (?, ?, ?, 0, NULL, ?, ?)');
  const refusalOutcome = { published: false, durable: false, quiescent: true, cleanupComplete: true };
  for (const opId of [uuid(48703), uuid(48704)]) {
    const requestValue = parseRequest({ opId, expectedRevision: 0, type: 'CREATE_CANDIDATE', keyId: uuid(101) });
    const receipt = makeReceipt(requestValue, emptyModel().snapshot, 'C07C_PROVIDER_REFUSED');
    insert.run(opId, JSON.stringify(requestValue), 'CLEAN_FAILURE', JSON.stringify(refusalOutcome), JSON.stringify(receipt));
  }
  duplicateDb.prepare('UPDATE lifecycle_head SET store_revision = 2 WHERE singleton = 1').run();
  duplicateDb.close();
  expectCorruptRead(duplicate);
});

test('terminal receipts and claimed operations are cross-checked against the current head', () => {
  const unexpectedOutcome = fixture();
  initialize(unexpectedOutcome);
  const created = prepareCreate(unexpectedOutcome, 1, uuid(48671));
  finishCreate(unexpectedOutcome, created);
  unexpectedOutcome.store.close();
  rawUpdateOperation(unexpectedOutcome, created.request.opId, 'outcome_json',
    JSON.stringify({ published: true, durable: true, quiescent: true, cleanupComplete: true }));
  expectCorruptRead(unexpectedOutcome);

  const wrongReceiptRevision = fixture();
  initialize(wrongReceiptRevision);
  const finished = prepareCreate(wrongReceiptRevision, 1, uuid(48672));
  finishCreate(wrongReceiptRevision, finished);
  wrongReceiptRevision.store.close();
  const receiptDb = rawDatabase(wrongReceiptRevision);
  const receiptRow = receiptDb.prepare('SELECT terminal_result_json FROM lifecycle_operations WHERE op_id = ?')
    .get(finished.request.opId);
  const receipt = JSON.parse(receiptRow.terminal_result_json);
  receipt.modelRevision = 0;
  receiptDb.prepare('UPDATE lifecycle_operations SET terminal_result_json = ? WHERE op_id = ?')
    .run(JSON.stringify(receipt), finished.request.opId);
  receiptDb.close();
  expectCorruptRead(wrongReceiptRevision);

  const unresolvedKey = claimedFixture(uuid(48673));
  const keySnapshot = { schemaVersion: 1, modelId: unresolvedKey.created.modelId,
    purpose: 'portable-backup', revision: 0, runtimeEnabled: false,
    keys: [{ keyId: uuid(101), fingerprint: digest(101), generation: 1, role: 'pending', reason: null }],
    exports: [] };
  const keyDb = rawDatabase(unresolvedKey.created);
  keyDb.prepare('UPDATE lifecycle_head SET model_revision = 0, snapshot_json = ? WHERE singleton = 1')
    .run(JSON.stringify(keySnapshot));
  keyDb.close();
  expectCorruptRead(unresolvedKey.created);

  const unresolvedRevision = claimedFixture(uuid(48674));
  const advancedEmpty = { ...emptyModel().snapshot, revision: 1 };
  const revisionDb = rawDatabase(unresolvedRevision.created);
  revisionDb.prepare('UPDATE lifecycle_head SET model_revision = 1, snapshot_json = ? WHERE singleton = 1')
    .run(JSON.stringify(advancedEmpty));
  revisionDb.close();
  expectCorruptRead(unresolvedRevision.created);
});

test('operation history count is bounded before rows are materialized', () => {
  const overflow = fixture();
  initialize(overflow);
  overflow.store.close();
  const overflowDb = rawDatabase(overflow);
  const insert = overflowDb.prepare('INSERT INTO lifecycle_operations (op_id, request_json, phase, base_revision, binding_json, outcome_json, terminal_result_json) VALUES (?, ?, ?, 0, NULL, NULL, NULL)');
  overflowDb.exec('BEGIN IMMEDIATE');
  try {
    for (let index = 0; index <= LIMITS.operations; index++) {
      insert.run(uuid(40000 + index), '{}', 'INTENT');
    }
    overflowDb.prepare('UPDATE lifecycle_head SET store_revision = ? WHERE singleton = 1').run(LIMITS.operations + 1);
    overflowDb.exec('COMMIT');
  } catch (error) {
    overflowDb.exec('ROLLBACK');
    throw error;
  }
  overflowDb.close();
  expectCode(() => reopen(overflow).read(), 'STORE_CORRUPT');
});

test('4096 canonical terminal records are admitted but the next reservation is refused', () => {
  const created = fixture();
  const active = prepareActiveStore(created);
  addLeaseHistory(created, active, LIMITS.operations - created.store.read().operations.length);
  created.store.close();
  const fresh = reopen(created);
  const view = fresh.read();
  expect(view.operations).toHaveLength(LIMITS.operations);
  const lease = request('LEASE_DECRYPT', active.state.revision, { keyId: uuid(101) }, uuid(49999));
  expectCode(() => fresh.claim({ expectedStoreRevision: view.head.storeRevision, request: lease }), 'LIMIT_EXCEEDED');
  const lost = active.model.transition(active.state, { type: 'REPORT_LOST',
    expectedRevision: active.state.revision, keyId: uuid(101) }).state;
  const lossRequest = request('REPORT_LOST', active.state.revision, { keyId: uuid(101) }, uuid(49998));
  expectCode(() => fresh.finish({ expectedStoreRevision: view.head.storeRevision, request: lossRequest,
    snapshot: active.model.projectPublic(lost).snapshot }), 'LIMIT_EXCEEDED');
});

test('accepted key and export maxima remain enforced by the persistent store', () => {
  const created = fixture();
  initialize(created);
  created.store.close();
  addModelLimitHistory(created);
  const fresh = reopen(created);
  const view = fresh.read();
  expect(view.head.snapshot.keys).toHaveLength(128);
  expect(view.head.snapshot.exports).toHaveLength(512);
  expect(view.operations).toHaveLength(640);
  expectCode(() => fresh.claim({ expectedStoreRevision: 640,
    request: request('CREATE_CANDIDATE', 514, { keyId: uuid(90001) }, uuid(90002)) }), 'LIMIT_EXCEEDED');
  expectCode(() => fresh.claim({ expectedStoreRevision: 640,
    request: request('EXPORT_RECOVERY', 514, { keyId: uuid(101), exportId: uuid(90003) }, uuid(90004)) }),
  'LIMIT_EXCEEDED');
});

test('store revision overflow is detected without writing and missing files are never recreated', () => {
  const created = fixture();
  initialize(created);
  created.store.close();
  const db = rawDatabase(created);
  db.prepare('UPDATE lifecycle_head SET store_revision = ? WHERE singleton = 1').run(Number.MAX_SAFE_INTEGER);
  db.close();
  const fresh = reopen(created);
  const view = fresh.read();
  const candidate = request('CREATE_CANDIDATE', 0, { keyId: uuid(101) }, uuid(48991));
  expectCode(() => fresh.claim({ expectedStoreRevision: view.head.storeRevision, request: candidate }), 'LIMIT_EXCEEDED');
  expect(fresh.read().head.storeRevision).toBe(Number.MAX_SAFE_INTEGER);

  const missing = fixture();
  expectCode(() => missing.store.read(), 'NOT_INITIALIZED');
  expect(fs.existsSync(missing.databasePath)).toBe(false);
});

test('model revision overflow remains fenced at the intent phase', () => {
  const created = fixture();
  initialize(created);
  created.store.close();
  const db = rawDatabase(created);
  const snapshot = { ...emptyModel().snapshot, revision: Number.MAX_SAFE_INTEGER };
  db.prepare('UPDATE lifecycle_head SET model_revision = ?, snapshot_json = ? WHERE singleton = 1')
    .run(Number.MAX_SAFE_INTEGER, JSON.stringify(snapshot));
  db.close();
  const fresh = reopen(created);
  const before = fresh.read();
  const candidate = request('CREATE_CANDIDATE', Number.MAX_SAFE_INTEGER, { keyId: uuid(101) }, uuid(48981));
  const claim = fresh.claim({ expectedStoreRevision: before.head.storeRevision, request: candidate });
  expectCode(() => fresh.finish({ expectedStoreRevision: claim.head.storeRevision, request: candidate,
    snapshot }), 'LIMIT_EXCEEDED');
  expect(fresh.read().operations[0].phase).toBe('INTENT');
  expect(fresh.read().head.modelRevision).toBe(Number.MAX_SAFE_INTEGER);
});

test('write and COMMIT uncertainty quarantine the connection while fresh stores prove the durable state', () => {
  const control = { marker: 'private database sentinel', commitThenThrow: false,
    commitThrow: false, rollbackThenThrow: false, writeThenThrow: false, closeThenThrow: false,
    beginThrow: false, readThenThrow: false, zeroOperationChanges: false };
  const created = fixture({ Database: faultDatabase(control) });
  initialize(created);
  const create = prepareCreate(created, 1, uuid(48001));
  control.commitThenThrow = true;
  expectCode(() => finishCreate(created, create), 'UNSETTLED');
  expectCode(() => created.store.read(), 'UNSETTLED');
  created.store.close();
  const fresh = reopen(created);
  const committed = fresh.read();
  expect(committed.operations[0].phase).toBe('DONE');
  expect(JSON.stringify(committed)).not.toContain(control.marker);
  fresh.close();

  const uncertain = { marker: 'write-only private sentinel', commitThenThrow: false,
    commitThrow: false, rollbackThenThrow: false, writeThenThrow: true, closeThenThrow: false };
  const rolledBack = fixture({ Database: faultDatabase(uncertain) });
  initialize(rolledBack);
  const candidate = request('CREATE_CANDIDATE', 0, { keyId: uuid(101) }, uuid(48002));
  expectCode(() => rolledBack.store.claim({ expectedStoreRevision: 0, request: candidate }), 'UNSETTLED');
  rolledBack.store.close();
  const proof = reopen(rolledBack).read();
  expect(proof.operations).toHaveLength(0);
  expect(proof.head.storeRevision).toBe(0);

  const rollback = { marker: 'rollback private sentinel', commitThenThrow: false,
    commitThrow: false, rollbackThenThrow: true, writeThenThrow: true, closeThenThrow: false };
  const rollbackFixture = fixture({ Database: faultDatabase(rollback) });
  initialize(rollbackFixture);
  expectCode(() => rollbackFixture.store.claim({ expectedStoreRevision: 0,
    request: request('CREATE_CANDIDATE', 0, { keyId: uuid(101) }, uuid(48003)) }), 'UNSETTLED');
  rollbackFixture.store.close();
  expect(reopen(rollbackFixture).read().operations).toHaveLength(0);
});

test('database read, begin, zero-row write, and initialization commits keep uncertainty fenced', () => {
  const initializationFault = { marker: 'initialize commit sentinel', commitThenThrow: true,
    commitThrow: false, rollbackThenThrow: false, writeThenThrow: false, closeThenThrow: false,
    beginThrow: false, readThenThrow: false, zeroOperationChanges: false };
  const partial = fixture({ Database: faultDatabase(initializationFault) });
  expectCode(() => initialize(partial), 'UNSETTLED');
  partial.store.close();
  expect(reopen(partial).read().head.modelRevision).toBe(0);

  const beginFault = { marker: 'begin sentinel', commitThenThrow: false,
    commitThrow: false, rollbackThenThrow: false, writeThenThrow: false, closeThenThrow: false,
    beginThrow: false, readThenThrow: false, zeroOperationChanges: false };
  const noBegin = fixture({ Database: faultDatabase(beginFault) });
  initialize(noBegin);
  beginFault.beginThrow = true;
  const candidate = request('CREATE_CANDIDATE', 0, { keyId: uuid(101) }, uuid(48601));
  expectCode(() => noBegin.store.claim({ expectedStoreRevision: 0, request: candidate }), 'UNSETTLED');
  noBegin.store.close();

  const readFault = { marker: 'read sentinel', commitThenThrow: false,
    commitThrow: false, rollbackThenThrow: false, writeThenThrow: false, closeThenThrow: false,
    beginThrow: false, readThenThrow: false, zeroOperationChanges: false };
  const unreadable = fixture({ Database: faultDatabase(readFault) });
  initialize(unreadable);
  readFault.readThenThrow = true;
  expectCode(() => unreadable.store.claim({ expectedStoreRevision: 0,
    request: request('CREATE_CANDIDATE', 0, { keyId: uuid(101) }, uuid(48602)) }), 'STORE_UNAVAILABLE');
  unreadable.store.close();

  const writeFault = { marker: 'write count sentinel', commitThenThrow: false,
    commitThrow: false, rollbackThenThrow: false, writeThenThrow: false, closeThenThrow: false,
    beginThrow: false, readThenThrow: false, zeroOperationChanges: true };
  const zeroWrite = fixture({ Database: faultDatabase(writeFault) });
  initialize(zeroWrite);
  expectCode(() => zeroWrite.store.claim({ expectedStoreRevision: 0,
    request: request('CREATE_CANDIDATE', 0, { keyId: uuid(101) }, uuid(48603)) }), 'UNSETTLED');
  zeroWrite.store.close();
  expect(reopen(zeroWrite).read().operations).toHaveLength(0);
});

test('database close failures are not swallowed and fresh handles remain authoritative', () => {
  const control = { marker: 'close private sentinel', commitThenThrow: false,
    commitThrow: false, rollbackThenThrow: false, writeThenThrow: false, closeThenThrow: false };
  const created = fixture({ Database: faultDatabase(control) });
  initialize(created);
  const create = prepareCreate(created, 1, uuid(47001));
  finishCreate(created, create);
  control.closeThenThrow = true;
  expectCode(() => created.store.close(), 'UNSETTLED');
  expectCode(() => created.store.read(), 'CLOSED');
  const fresh = reopen(created);
  expect(fresh.read().operations[0].phase).toBe('DONE');
  expect(JSON.stringify(fresh.read())).not.toContain(control.marker);
});

test('filesystem sync and descriptor-close failures surface fixed uncertainty without raw sentinels', () => {
  const syncControl = { marker: 'private fs sentinel', openRoot: false, fsyncThenThrow: false, closeThenThrow: false };
  const synced = fixture({ fsImpl: faultFilesystem(syncControl) });
  initialize(synced);
  const create = request('CREATE_CANDIDATE', 0, { keyId: uuid(101) }, uuid(46001));
  syncControl.fsyncThenThrow = true;
  expectCode(() => synced.store.claim({ expectedStoreRevision: 0, request: create }), 'UNSETTLED');
  synced.store.close();
  const fresh = reopen(synced).read();
  expect(fresh.operations[0].phase).toBe('INTENT');
  expect(JSON.stringify(fresh)).not.toContain(syncControl.marker);

  const openControl = { marker: 'root open sentinel', openRoot: true, fsyncThenThrow: false, closeThenThrow: false };
  const unavailable = fixture({ fsImpl: faultFilesystem(openControl) });
  expectCode(() => unavailable.store.read(), 'UNSAFE_PATH');

  const closeControl = { marker: 'descriptor close sentinel', openRoot: false,
    fsyncThenThrow: false, closeThenThrow: false };
  const closing = fixture({ fsImpl: faultFilesystem(closeControl) });
  initialize(closing);
  closeControl.closeThenThrow = true;
  expectCode(() => closing.store.close(), 'UNSETTLED');
});

test('SQLite rollback journal admission refuses a symlink and never deletes foreign resources', () => {
  const created = fixture();
  initialize(created);
  created.store.close();
  const journal = `${created.databasePath}-journal`;
  const target = `${created.base}/journal-target`;
  fs.writeFileSync(target, 'private journal target', { mode: 0o600 });
  fs.symlinkSync(target, journal);
  expectCode(() => reopen(created).read(), 'UNSAFE_PATH');
  expect(fs.lstatSync(journal).isSymbolicLink()).toBe(true);
});
