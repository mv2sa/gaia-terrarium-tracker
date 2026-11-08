'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const NativeDatabase = require('better-sqlite3');
const { createFixtureLifecycleStore } = require('../../lib/backup-key-lifecycle-store');
const { createKeyLifecycleModel } = require('../../lib/backup-key-lifecycle-model');
const {
  PURPOSE,
  uuid,
  digest,
  createFixture,
  register,
  beginExport,
  currentBinding,
  publish,
  acknowledge,
  activate
} = require('./backup-key-lifecycle-model-fixtures');

const PRIVATE_ROOT = process.env.C07C_FIXTURE_ROOT || fs.mkdtempSync(path.join(os.tmpdir(), 'c07c-store-fixtures-'));
let fixtureIndex = 0;

function nativeDatabase(filename, options) {
  const binding = process.env.C07C_NATIVE_BINDING;
  return new NativeDatabase(filename, binding ? { ...options, nativeBinding: binding } : options);
}

function makeDatabaseConstructor(transform = database => database) {
  function Database(filename, options) { return transform(nativeDatabase(filename, options)); }
  return Database;
}

function createStoreFixture({ Database = makeDatabaseConstructor(), fsImpl = fs } = {}) {
  const rootStat = fs.lstatSync(PRIVATE_ROOT);
  if (!rootStat.isDirectory() || rootStat.uid !== process.getuid() || (rootStat.mode & 0o7777) !== 0o700) {
    throw new Error('private fixture root is not safely owned');
  }
  fixtureIndex += 1;
  const base = fs.mkdtempSync(path.join(PRIVATE_ROOT, `store-${fixtureIndex}-`));
  const notesDir = path.join(base, 'notes');
  const authDir = path.join(notesDir, 'auth');
  const storeRoot = path.join(authDir, 'backup-lifecycle');
  fs.mkdirSync(notesDir, { mode: 0o700 });
  fs.mkdirSync(authDir, { mode: 0o700 });
  fs.mkdirSync(storeRoot, { mode: 0o700 });
  const modelId = uuid(1);
  const store = createFixtureLifecycleStore({ notesDir, storeRoot, modelId, Database, fsImpl });
  return { base, notesDir, authDir, storeRoot, databasePath: path.join(storeRoot, 'lifecycle.sqlite'), modelId, store };
}

function emptyModel() {
  const fixture = createFixture();
  return { ...fixture, snapshot: fixture.model.projectPublic(fixture.state).snapshot };
}

function modelSnapshot(model, state) { return model.projectPublic(state).snapshot; }

function request(type, expectedRevision, fields = {}, opId = uuid(9000 + fixtureIndex)) {
  return { opId, expectedRevision, type, ...fields };
}

function createCandidateState(model, state, number) {
  return register(model, state, number);
}

function prepareCreate(fixture, number = 1, opId = uuid(9000 + fixtureIndex)) {
  const requestValue = request('CREATE_CANDIDATE', 0, { keyId: uuid(100 + number) }, opId);
  const claim = fixture.store.claim({ expectedStoreRevision: 0, request: requestValue });
  const model = createKeyLifecycleModel({ assertAuthority: () => true });
  const empty = model.initialState({ modelId: fixture.modelId }).state;
  const state = createCandidateState(model, empty, number);
  return { request: requestValue, claim, model, state, snapshot: model.projectPublic(state).snapshot };
}

function finishCreate(fixture, create) {
  return fixture.store.finish({ expectedStoreRevision: create.claim.head.storeRevision,
    request: create.request, snapshot: create.snapshot });
}

function prepareExport(fixture, create, exportNumber = 1, opId = uuid(9100 + fixtureIndex)) {
  const baseRevision = create.state.revision;
  const requestValue = request('EXPORT_RECOVERY', baseRevision,
    { keyId: uuid(100 + exportNumber), exportId: uuid(1000 + exportNumber) }, opId);
  const claimed = fixture.store.claim({ expectedStoreRevision: fixture.store.read().head.storeRevision,
    request: requestValue });
  const begun = beginExport(create.model, create.state, exportNumber, exportNumber);
  const snapshot = create.model.projectPublic(begun).snapshot;
  const binding = currentBinding(begun, uuid(1000 + exportNumber));
  const bound = fixture.store.bindExport({ expectedStoreRevision: claimed.head.storeRevision,
    request: requestValue, snapshot, binding });
  return { request: requestValue, claimed, begun, snapshot, binding, bound, model: create.model };
}

function publishExport(fixture, exported) {
  const published = publish(exported.model, exported.begun, parseInt(exported.request.exportId.slice(-12), 16) - 1000);
  const snapshot = exported.model.projectPublic(published).snapshot;
  const result = fixture.store.finish({ expectedStoreRevision: exported.bound.head.storeRevision,
    request: exported.request, snapshot });
  return { ...exported, published, snapshot, result };
}

function prepareActiveStore(fixture) {
  const modelFixture = createFixture();
  let state = modelFixture.state;
  let head = fixture.store.initialize({ snapshot: modelFixture.model.projectPublic(state).snapshot }).head;
  let storeRevision = head.storeRevision;
  const createRequest = request('CREATE_CANDIDATE', state.revision, { keyId: uuid(101) }, uuid(9201 + fixtureIndex));
  const claim = fixture.store.claim({ expectedStoreRevision: storeRevision, request: createRequest });
  state = register(modelFixture.model, state, 1);
  let finished = fixture.store.finish({ expectedStoreRevision: claim.head.storeRevision, request: createRequest,
    snapshot: modelFixture.model.projectPublic(state).snapshot });
  storeRevision = finished.head.storeRevision;
  const exportRequest = request('EXPORT_RECOVERY', state.revision,
    { keyId: uuid(101), exportId: uuid(1001) }, uuid(9202 + fixtureIndex));
  const exportClaim = fixture.store.claim({ expectedStoreRevision: storeRevision, request: exportRequest });
  state = beginExport(modelFixture.model, state, 1, 1);
  const binding = currentBinding(state, uuid(1001));
  const bound = fixture.store.bindExport({ expectedStoreRevision: exportClaim.head.storeRevision,
    request: exportRequest, snapshot: modelFixture.model.projectPublic(state).snapshot, binding });
  state = publish(modelFixture.model, state, 1);
  finished = fixture.store.finish({ expectedStoreRevision: bound.head.storeRevision, request: exportRequest,
    snapshot: modelFixture.model.projectPublic(state).snapshot });
  storeRevision = finished.head.storeRevision;
  const ackRequest = request('ACK_EXPORT', state.revision, { binding }, uuid(9203 + fixtureIndex));
  state = acknowledge(modelFixture.model, state, 1);
  finished = fixture.store.finish({ expectedStoreRevision: storeRevision, request: ackRequest,
    snapshot: modelFixture.model.projectPublic(state).snapshot });
  storeRevision = finished.head.storeRevision;
  const activateRequest = request('ACTIVATE_CANDIDATE', state.revision, { keyId: uuid(101) }, uuid(9204 + fixtureIndex));
  state = activate(modelFixture.model, state, 1);
  finished = fixture.store.finish({ expectedStoreRevision: storeRevision, request: activateRequest,
    snapshot: modelFixture.model.projectPublic(state).snapshot });
  return { model: modelFixture.model, state, snapshot: modelFixture.model.projectPublic(state).snapshot,
    storeRevision: finished.head.storeRevision, head: finished.head };
}

function createActiveStoreFixture(makeFixture) {
  const created = makeFixture();
  const active = prepareActiveStore(created);
  return { created, ...active };
}

function operationRequest(type, opId, expectedRevision, keyId) {
  return { opId, expectedRevision, type, keyId };
}

module.exports = Object.freeze({ PRIVATE_ROOT, makeDatabaseConstructor, createStoreFixture, emptyModel, request,
  prepareCreate, finishCreate, prepareExport, publishExport, prepareActiveStore, operationRequest,
  createActiveStoreFixture, uuid, digest, PURPOSE, currentBinding, modelSnapshot, register, beginExport,
  publish, acknowledge, activate });
