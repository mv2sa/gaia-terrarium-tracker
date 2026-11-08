'use strict';

const {
  uuid, digest, makeFixture, identify
} = require('./backup-key-lifecycle-coordinator-fixtures');
const {
  parseRequest, parseOperation, parseHead, makeReceipt, lifecycleError, getLifecycleFailure
} = require('../../lib/backup-key-lifecycle-contract');

const context = Object.freeze({ authorized: true, modelAllowed: true, sentinel: 'context-private' });
const cleanFacts = Object.freeze({ published: false, durable: false, quiescent: true, cleanupComplete: true });
const unsafeFacts = Object.freeze({ published: true, durable: false, quiescent: true, cleanupComplete: true });
const safeFacts = Object.freeze({ published: true, durable: true, quiescent: true, cleanupComplete: true });
const UNKNOWN_OUTCOME = Object.freeze({ published: null, durable: false, quiescent: false, cleanupComplete: false });
let nextOperation = 9000;

function request(type, fields, expectedRevision = 0, opId = uuid(++nextOperation)) {
  return { opId, expectedRevision, type, ...fields };
}

function expectThrown(code, action) {
  expect(action).toThrow(expect.objectContaining({ code: `C07C_${code}`, message: `C07C_${code}` }));
}

async function expectRejected(code, promise) {
  await expect(promise).rejects.toMatchObject({ code: `C07C_${code}`, message: `C07C_${code}` });
}

function makeBinding(modelId, keyId, fingerprint, exportId, keyGeneration, exportGeneration) {
  return { modelId, purpose: 'portable-backup', keyId, fingerprint, keyGeneration, exportId,
    exportGeneration, descriptorVersion: 1, descriptorSha256: digest(exportGeneration + 10000) };
}

function makeSnapshot(modelId = uuid(1), keys = [], exports = [], revision = 0) {
  return { schemaVersion: 1, modelId, purpose: 'portable-backup', revision,
    runtimeEnabled: false, keys, exports };
}

function setSnapshot(fixture, snapshot, storeRevision = 0) {
  fixture.state.head = parseHead({ schemaVersion: 1, modelId: fixture.modelId,
    storeRevision, modelRevision: snapshot.revision, snapshot }, fixture.modelId);
}

function maximumKeySnapshot(modelId, keyCount) {
  const keys = [];
  for (let index = 0; index < keyCount; index++) keys.push({ keyId: uuid(20000 + index),
    fingerprint: digest(20000 + index), generation: index + 1, role: 'retired', reason: 'reported-lost' });
  return makeSnapshot(modelId, keys);
}

function maximumExportSnapshot(modelId) {
  const key = { keyId: uuid(30000), fingerprint: digest(30000), generation: 1,
    role: 'pending', reason: null };
  const exports = [];
  for (let index = 0; index < 512; index++) exports.push({ modelId, purpose: 'portable-backup',
    keyId: key.keyId, fingerprint: key.fingerprint, keyGeneration: 1,
    exportId: uuid(40000 + index), exportGeneration: index + 1, descriptorVersion: 1,
    descriptorSha256: digest(40000 + index), status: 'pending' });
  return makeSnapshot(modelId, [key], exports);
}

function storedDone(requestValue, modelId, modelRevision = 0) {
  const value = parseRequest(requestValue);
  const terminalResult = { opId: value.opId, type: value.type, code: 'C07C_DONE',
    modelRevision, identity: null, binding: null };
  return parseOperation({ opId: value.opId, request: value, phase: 'DONE',
    baseRevision: value.expectedRevision, binding: null, outcome: null, terminalResult }, modelId);
}

function seedDone(state, requestValue, snapshot) {
  const value = parseRequest(requestValue);
  const terminalResult = makeReceipt(value, snapshot, 'C07C_DONE');
  const operation = parseOperation({ opId: value.opId, request: value, phase: 'DONE',
    baseRevision: value.expectedRevision, binding: null, outcome: null, terminalResult }, state.modelId);
  const index = state.operations.findIndex(item => item.opId === operation.opId);
  if (index < 0) state.operations.push(operation);
  else state.operations[index] = operation;
  state.head = parseHead({ schemaVersion: 1, modelId: state.modelId,
    storeRevision: state.head.storeRevision + 1, modelRevision: snapshot.revision, snapshot }, state.modelId);
  return operation;
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

async function promote(coordinator, number, expectedRevision) {
  const keyId = uuid(100 + number);
  const exportId = uuid(1000 + number);
  const created = await coordinator.execute(request('CREATE_CANDIDATE', { keyId }, expectedRevision), context);
  const exported = await coordinator.execute(request('EXPORT_RECOVERY', { keyId, exportId }, created.modelRevision), context);
  const acknowledged = await coordinator.execute(request('ACK_EXPORT', { binding: exported.binding }, exported.modelRevision), context);
  const activated = await coordinator.execute(request('ACTIVATE_CANDIDATE', { keyId }, acknowledged.modelRevision), context);
  return { keyId, exportId, created, exported, acknowledged, activated };
}

async function addAcknowledgedCandidate(coordinator, number, expectedRevision) {
  const keyId = uuid(100 + number);
  const created = await coordinator.execute(request('CREATE_CANDIDATE', { keyId }, expectedRevision), context);
  const exported = await coordinator.execute(request('EXPORT_RECOVERY', { keyId, exportId: uuid(1000 + number) },
    created.modelRevision), context);
  return coordinator.execute(request('ACK_EXPORT', { binding: exported.binding }, exported.modelRevision), context);
}

function materialFinishRace(mode) {
  const fixture = makeFixture();
  const coordinator = fixture.coordinator();
  coordinator.initialize(context);
  const operation = request('CREATE_CANDIDATE', { keyId: uuid(101) });
  let reads = 0;
  fixture.state.viewOverride = state => {
    reads++;
    if (reads === 3) {
      if (mode === 'done') {
        const snapshot = makeSnapshot(state.modelId, [{ keyId: uuid(101), fingerprint: digest(101),
          generation: 1, role: 'pending', reason: null }], [], 1);
        seedDone(state, operation, snapshot);
      } else if (mode === 'missing') {
        state.operations = state.operations.filter(item => item.opId !== operation.opId);
      } else {
        const storedRequest = mode === 'conflict' ? { ...operation, keyId: uuid(102) } : operation;
        const row = { opId: operation.opId, request: storedRequest, phase: mode === 'HOLD' ? 'HOLD' : 'INTENT',
          baseRevision: operation.expectedRevision, binding: null,
          outcome: mode === 'HOLD' ? UNKNOWN_OUTCOME : null, terminalResult: null };
        const canonical = parseOperation(row, state.modelId);
        state.operations = state.operations.map(item => item.opId === operation.opId ? canonical : item);
      }
    }
    return Object.freeze({ head: state.head, operations: Object.freeze([...state.operations]) });
  };
  return { fixture, coordinator, operation, run: coordinator.execute(operation, context) };
}

async function pureFinishRace(phase) {
  const fixture = makeFixture();
  const coordinator = fixture.coordinator();
  coordinator.initialize(context);
  await coordinator.execute(request('CREATE_CANDIDATE', { keyId: uuid(101) }), context);
  const operation = request('CANCEL_CANDIDATE', { keyId: uuid(101) }, 1);
  let reads = 0;
  fixture.state.viewOverride = state => {
    reads++;
    if (reads === 2) {
      const snapshot = JSON.parse(JSON.stringify(state.head.snapshot));
      if (phase === 'DONE') {
        snapshot.revision++;
        snapshot.keys[0].role = 'retired';
        snapshot.keys[0].reason = 'cancelled-pending';
      }
      const row = phase === 'DONE' ? storedDone(operation, state.modelId, snapshot.revision) :
        parseOperation({ opId: operation.opId, request: operation, phase,
          baseRevision: operation.expectedRevision, binding: null,
          outcome: phase === 'HOLD' ? UNKNOWN_OUTCOME : null, terminalResult: null }, state.modelId);
      fixture.state.operations = fixture.state.operations.filter(item => item.opId !== operation.opId);
      fixture.state.operations.push(row);
      fixture.state.head = parseHead({ ...state.head, storeRevision: state.head.storeRevision + 1,
        modelRevision: snapshot.revision, snapshot }, state.modelId);
    }
    return Object.freeze({ head: state.head, operations: Object.freeze([...state.operations]) });
  };
  return { fixture, coordinator, operation, run: coordinator.execute(operation, context) };
}

async function leaseFailureRowRace(mode) {
  const fixture = makeFixture();
  const coordinator = fixture.coordinator();
  coordinator.initialize(context);
  const promoted = await promote(coordinator, 1, 0);
  const lease = { opId: uuid(13200 + ['hold', 'done', 'missing', 'altered'].indexOf(mode)),
    expectedRevision: promoted.activated.modelRevision, keyId: promoted.keyId, usage: 'decrypt' };
  const canonical = parseRequest({ opId: lease.opId, expectedRevision: lease.expectedRevision,
    type: 'LEASE_DECRYPT', keyId: lease.keyId });
  fixture.state.materialBehavior.withKeyMaterial = () => {
    const index = fixture.state.operations.findIndex(item => item.opId === lease.opId);
    if (mode === 'missing') fixture.state.operations.splice(index, 1);
    else if (mode === 'altered') {
      fixture.state.operations[index] = parseOperation({ ...fixture.state.operations[index],
        request: { ...canonical, keyId: uuid(102) } }, fixture.modelId);
    } else if (mode === 'hold') {
      fixture.state.operations[index] = parseOperation({ ...fixture.state.operations[index], phase: 'HOLD',
        outcome: UNKNOWN_OUTCOME }, fixture.modelId);
    } else {
      const terminalResult = makeReceipt(canonical, fixture.state.head.snapshot, 'C07C_DONE');
      fixture.state.operations[index] = parseOperation({ ...fixture.state.operations[index], phase: 'DONE',
        terminalResult }, fixture.modelId);
    }
    throw new Error('unbranded lease failure');
  };
  return { fixture, coordinator, lease, run: coordinator.withMaterial(lease, context, () => {}) };
}

async function completedExportDuringDescribe() {
  const fixture = makeFixture();
  const coordinator = fixture.coordinator();
  coordinator.initialize(context);
  await coordinator.execute(request('CREATE_CANDIDATE', { keyId: uuid(101) }), context);
  const operation = request('EXPORT_RECOVERY', { keyId: uuid(101), exportId: uuid(1001) }, 1);
  fixture.state.materialBehavior.describeRecovery = async description => {
    const binding = { ...description, descriptorSha256: digest(description.exportGeneration + 10000) };
    const snapshot = makeSnapshot(fixture.modelId, [{ keyId: uuid(101), fingerprint: digest(101),
      generation: 1, role: 'pending', reason: null }], [{ ...binding, status: 'published' }], 3);
    const terminalResult = makeReceipt(operation, snapshot, 'C07C_DONE');
    const row = parseOperation({ opId: operation.opId, request: operation, phase: 'DONE',
      baseRevision: operation.expectedRevision, binding, outcome: null, terminalResult }, fixture.modelId);
    const index = fixture.state.operations.findIndex(item => item.opId === operation.opId);
    fixture.state.operations[index] = row;
    fixture.state.head = parseHead({ schemaVersion: 1, modelId: fixture.modelId,
      storeRevision: fixture.state.head.storeRevision + 1, modelRevision: 3, snapshot }, fixture.modelId);
    return binding;
  };
  return { fixture, coordinator, operation, run: coordinator.execute(operation, context) };
}

async function freshCasModelMismatch(mode) {
  const fixture = makeFixture();
  const coordinator = fixture.coordinator();
  coordinator.initialize(context);
  let operation;
  const pure = mode === 'pure' || mode === 'pureRevision';
  if (pure) {
    await coordinator.execute(request('CREATE_CANDIDATE', { keyId: uuid(101) }), context);
    operation = request('CANCEL_CANDIDATE', { keyId: uuid(101) }, 1);
  } else operation = request('CREATE_CANDIDATE', { keyId: uuid(101) });
  let reads = 0;
  fixture.state.viewOverride = state => {
    reads++;
    if (reads === (pure ? 2 : 3)) {
      const snapshot = pure ? JSON.parse(JSON.stringify(state.head.snapshot)) :
        makeSnapshot(state.modelId, [{ keyId: uuid(102), fingerprint: digest(102), generation: 1,
          role: 'pending', reason: null }], [], mode === 'effectfulRevision' ? 1 : 0);
      if (pure && mode === 'pure') {
        snapshot.keys[0].role = 'retired';
        snapshot.keys[0].reason = 'cancelled-pending';
      }
      if (pure && mode === 'pureRevision') snapshot.revision++;
      state.head = parseHead({ ...state.head, snapshot, modelRevision: snapshot.revision,
        storeRevision: state.head.storeRevision + 1 }, state.modelId);
    }
    return Object.freeze({ head: state.head, operations: Object.freeze([...state.operations]) });
  };
  return { fixture, coordinator, operation, run: coordinator.execute(operation, context) };
}

async function claimFailureAndRestartScenario() {
  const fixture = makeFixture();
  const coordinator = fixture.coordinator();
  coordinator.initialize(context);
  fixture.state.faults.beforeClaim = () => { throw lifecycleError('UNSETTLED'); };
  let claimCode;
  try { await coordinator.execute(request('CREATE_CANDIDATE', { keyId: uuid(101) }), context); }
  catch (error) { claimCode = getLifecycleFailure(error)?.code; }
  const noProviderBeforeClaim = !fixture.state.events.includes('material:create');
  let release;
  fixture.state.materialBehavior.createGeneratedKey = () => new Promise(resolve => { release = resolve; });
  const pendingRequest = request('CREATE_CANDIDATE', { keyId: uuid(101) });
  const pending = fixture.coordinator().execute(pendingRequest, context);
  const recoveryRequired = fixture.coordinator().status({}, context).recoveryRequired;
  let replayCode;
  try { await fixture.coordinator().execute(pendingRequest, context); }
  catch (error) { replayCode = getLifecycleFailure(error)?.code; }
  const providerCalls = fixture.state.events.filter(event => event === 'material:create').length;
  release(identify(101));
  const receipt = await pending;
  return { fixture, claimCode, noProviderBeforeClaim, recoveryRequired, replayCode, providerCalls, receipt };
}

async function claimReplayScenario() {
  const doneFixture = makeFixture();
  const doneCoordinator = doneFixture.coordinator();
  doneCoordinator.initialize(context);
  const doneRequest = request('CREATE_CANDIDATE', { keyId: uuid(101) });
  const doneSnapshot = makeSnapshot(doneFixture.modelId, [{ keyId: uuid(101), fingerprint: digest(101),
    generation: 1, role: 'pending', reason: null }], [], 1);
  doneFixture.state.faults.beforeClaim = state => seedDone(state, doneRequest, doneSnapshot);
  const replay = await doneCoordinator.execute(doneRequest, context);

  const intentFixture = makeFixture();
  const intentCoordinator = intentFixture.coordinator();
  intentCoordinator.initialize(context);
  const intentRequest = request('CREATE_CANDIDATE', { keyId: uuid(102) });
  intentFixture.state.faults.beforeClaim = state => {
    const requestCopy = parseRequest(intentRequest);
    const operation = parseOperation({ opId: requestCopy.opId, request: requestCopy, phase: 'INTENT',
      baseRevision: requestCopy.expectedRevision, binding: null, outcome: null, terminalResult: null }, state.modelId);
    state.operations.push(operation);
    state.head = parseHead({ ...state.head, storeRevision: state.head.storeRevision + 1 }, state.modelId);
  };
  let intentCode;
  try { await intentCoordinator.execute(intentRequest, context); }
  catch (error) { intentCode = getLifecycleFailure(error)?.code; }

  const cleanFixture = makeFixture();
  const cleanCoordinator = cleanFixture.coordinator();
  cleanCoordinator.initialize(context);
  const refusedRequest = request('CREATE_CANDIDATE', { keyId: uuid(103) });
  cleanFixture.state.faults.beforeClaim = state => {
    const requestCopy = parseRequest(refusedRequest);
    const terminalResult = makeReceipt(requestCopy, state.head.snapshot, 'C07C_PROVIDER_REFUSED');
    const operation = parseOperation({ opId: requestCopy.opId, request: requestCopy,
      phase: 'CLEAN_FAILURE', baseRevision: requestCopy.expectedRevision, binding: null,
      outcome: cleanFacts, terminalResult }, state.modelId);
    state.operations.push(operation);
    state.head = parseHead({ ...state.head, storeRevision: state.head.storeRevision + 1 }, state.modelId);
  };
  let refusalCode;
  try { await cleanCoordinator.execute(refusedRequest, context); }
  catch (error) { refusalCode = getLifecycleFailure(error)?.code; }
  return { doneFixture, doneRequest, replay, intentFixture, intentCode, cleanFixture, refusalCode };
}

async function leaseClaimReplayScenario() {
  const fixture = makeFixture();
  const coordinator = fixture.coordinator();
  coordinator.initialize(context);
  await promote(coordinator, 1, 0);
  const lease = { opId: uuid(12091), expectedRevision: 5, keyId: uuid(101), usage: 'decrypt' };
  const canonical = parseRequest({ opId: lease.opId, expectedRevision: lease.expectedRevision,
    type: 'LEASE_DECRYPT', keyId: lease.keyId });
  fixture.state.faults.beforeClaim = state => {
    const receipt = makeReceipt(canonical, state.head.snapshot, 'C07C_DONE');
    const operation = parseOperation({ opId: canonical.opId, request: canonical, phase: 'DONE',
      baseRevision: canonical.expectedRevision, binding: null, outcome: null, terminalResult: receipt }, state.modelId);
    state.operations.push(operation);
    state.head = parseHead({ ...state.head, storeRevision: state.head.storeRevision + 1 }, state.modelId);
  };
  const calls = fixture.state.events.filter(event => event === 'material:borrow').length;
  const result = await coordinator.withMaterial(lease, context, () => { throw new Error('must not run'); });
  return { fixture, lease, result, calls };
}

async function directPureFinishRaceScenario() {
  const fixture = makeFixture();
  const coordinator = fixture.coordinator();
  coordinator.initialize(context);
  await coordinator.execute(request('CREATE_CANDIDATE', { keyId: uuid(101) }), context);
  const cancel = request('CANCEL_CANDIDATE', { keyId: uuid(101) }, 1);
  let winner;
  fixture.state.faults.beforeFinish = () => { winner = fixture.coordinator().execute(cancel, context); };
  const result = await coordinator.execute(cancel, context);
  const bounded = makeFixture();
  const other = bounded.coordinator();
  other.initialize(context);
  const candidate = request('CREATE_CANDIDATE', { keyId: uuid(102) });
  const repeatConflict = state => {
    state.head = parseHead({ ...state.head, storeRevision: state.head.storeRevision + 1 }, state.modelId);
    state.faults.beforeFinish = repeatConflict;
    throw lifecycleError('REVISION_MISMATCH');
  };
  bounded.state.faults.beforeFinish = repeatConflict;
  let boundedError;
  try { await other.execute(candidate, context); }
  catch (error) { boundedError = getLifecycleFailure(error)?.code; }
  return { fixture, cancel, result, winner: await winner, bounded, other, boundedError };
}

async function freshTerminalLookupScenario(mode = 'done') {
  const fixture = makeFixture();
  const coordinator = fixture.coordinator();
  coordinator.initialize(context);
  await coordinator.execute(request('CREATE_CANDIDATE', { keyId: uuid(101) }), context);
  const cancel = request('CANCEL_CANDIDATE', { keyId: uuid(101) }, 1);
  let reads = 0;
  fixture.state.viewOverride = state => {
    reads++;
    if (reads === 2) {
      const snapshot = JSON.parse(JSON.stringify(state.head.snapshot));
      snapshot.revision++;
      if (mode === 'done') {
        snapshot.keys[0].role = 'retired';
        snapshot.keys[0].reason = 'cancelled-pending';
      }
      const storedRequest = mode === 'conflict' ? { ...cancel, keyId: uuid(102) } : cancel;
      const row = storedDone(storedRequest, state.modelId, snapshot.revision);
      const index = state.operations.findIndex(item => item.opId === cancel.opId);
      if (index < 0) state.operations.push(row);
      else state.operations[index] = row;
      state.head = parseHead({ ...state.head, storeRevision: state.head.storeRevision + 1,
        modelRevision: snapshot.revision, snapshot }, state.modelId);
    }
    return Object.freeze({ head: state.head, operations: Object.freeze([...state.operations]) });
  };
  return { fixture, operation: cancel, run: coordinator.execute(cancel, context) };
}

async function pendingCandidateFixture() {
  const fixture = makeFixture();
  const coordinator = fixture.coordinator();
  coordinator.initialize(context);
  const created = await coordinator.execute(request('CREATE_CANDIDATE', { keyId: uuid(101) }), context);
  return { fixture, coordinator, created };
}

function advanceFakeHead(state) {
  const snapshot = JSON.parse(JSON.stringify(state.head.snapshot));
  snapshot.revision++;
  state.head = parseHead({ ...state.head, storeRevision: state.head.storeRevision + 1,
    modelRevision: snapshot.revision, snapshot }, state.modelId);
}

async function pureFinishBoundaryScenario(mode) {
  const { fixture, coordinator, created } = await pendingCandidateFixture();
  const operation = request('CANCEL_CANDIDATE', { keyId: uuid(101) }, created.modelRevision);
  if (mode === 'malformed-result') {
    fixture.state.mutationOverride = (name, value) => name === 'finish' ? { ...value, changed: 'invalid' } : value;
  } else {
    const retryConflict = state => {
      state.head = parseHead({ ...state.head, storeRevision: state.head.storeRevision + 1 }, state.modelId);
      state.faults.beforeFinish = retryConflict;
      throw lifecycleError('REVISION_MISMATCH');
    };
    fixture.state.faults.beforeFinish = retryConflict;
  }
  return { fixture, coordinator, operation, run: coordinator.execute(operation, context) };
}

async function failurePersistenceScenario(mode) {
  const options = mode === 'getter-failure'
    ? { getMaterialFailure() { throw new Error('private evidence getter'); } } : {};
  const fixture = makeFixture(options);
  const coordinator = fixture.coordinator();
  coordinator.initialize(context);
  const operation = request('CREATE_CANDIDATE', { keyId: uuid(101) });
  fixture.state.materialBehavior.createGeneratedKey = async () => {
    if (mode === 'wrong-evidence') {
      throw fixture.brandMaterialFailure(new Error('private refusal'), cleanFacts);
    }
    throw new Error('private create failure');
  };
  if (mode === 'store-failure') {
    fixture.state.faults.beforeHold = () => { throw lifecycleError('UNSETTLED'); };
  } else if (mode === 'malformed-result') {
    fixture.state.mutationOverride = (name, value) => name === 'hold' ? { ...value, changed: 'invalid' } : value;
  } else if (mode === 'wrong-evidence') {
    fixture.state.mutationOverride = (name, value) => {
      if (name !== 'hold') return value;
      const operationResult = parseOperation({ ...value.operation, phase: 'INTENT',
        outcome: null, terminalResult: null }, fixture.modelId);
      return { ...value, operation: operationResult };
    };
  } else if (mode === 'bounded-conflict') {
    const retryConflict = state => {
      state.head = parseHead({ ...state.head, storeRevision: state.head.storeRevision + 1 }, state.modelId);
      state.faults.beforeHold = retryConflict;
      throw lifecycleError('REVISION_MISMATCH');
    };
    fixture.state.faults.beforeHold = retryConflict;
  }
  return { fixture, coordinator, operation, run: coordinator.execute(operation, context) };
}

async function invalidIdentityScenario() {
  const fixture = makeFixture();
  const coordinator = fixture.coordinator();
  coordinator.initialize(context);
  fixture.state.materialBehavior.createGeneratedKey = async () => ({ ...identify(101), keyId: uuid(102) });
  const operation = request('CREATE_CANDIDATE', { keyId: uuid(101) });
  return { fixture, coordinator, operation, run: coordinator.execute(operation, context) };
}

async function createModelChangeScenario() {
  const fixture = makeFixture();
  const coordinator = fixture.coordinator();
  coordinator.initialize(context);
  fixture.state.materialBehavior.createGeneratedKey = async () => {
    const snapshot = makeSnapshot(fixture.modelId, [{ keyId: uuid(102), fingerprint: digest(102),
      generation: 1, role: 'pending', reason: null }], [], 1);
    fixture.state.head = parseHead({ ...fixture.state.head, storeRevision: fixture.state.head.storeRevision + 1,
      modelRevision: 1, snapshot }, fixture.modelId);
    return identify(101);
  };
  const operation = request('CREATE_CANDIDATE', { keyId: uuid(101) });
  return { fixture, coordinator, operation, run: coordinator.execute(operation, context) };
}

async function exportBoundaryScenario(mode) {
  const { fixture, coordinator, created } = await pendingCandidateFixture();
  const operation = request('EXPORT_RECOVERY', { keyId: uuid(101), exportId: uuid(1001) }, created.modelRevision);
  if (mode === 'binding-mismatch') {
    fixture.state.materialBehavior.describeRecovery = async description => ({ ...description,
      keyId: uuid(102), descriptorSha256: digest(description.exportGeneration + 10000) });
  } else if (mode === 'pre-bind-change') {
    fixture.state.materialBehavior.describeRecovery = async description => {
      advanceFakeHead(fixture.state);
      return { ...description, descriptorSha256: digest(description.exportGeneration + 10000) };
    };
  } else if (mode === 'bind-result') {
    fixture.state.mutationOverride = (name, value) => {
      if (name !== 'bindExport') return value;
      const snapshot = { ...value.head.snapshot, revision: value.head.modelRevision + 1 };
      const head = parseHead({ ...value.head, modelRevision: snapshot.revision, snapshot }, fixture.modelId);
      return { ...value, head };
    };
  } else if (mode === 'bind-malformed') {
    fixture.state.mutationOverride = (name, value) => name === 'bindExport'
      ? { ...value, changed: 'invalid' } : value;
  } else if (mode === 'bind-retry') {
    const retryConflict = state => {
      state.head = parseHead({ ...state.head, storeRevision: state.head.storeRevision + 1 }, state.modelId);
      state.faults.beforeBindExport = retryConflict;
      throw lifecycleError('REVISION_MISMATCH');
    };
    fixture.state.faults.beforeBindExport = retryConflict;
  } else if (mode === 'publish-change') {
    fixture.state.materialBehavior.publishRecovery = async binding => {
      advanceFakeHead(fixture.state);
      return { binding, published: true, durable: true };
    };
  }
  return { fixture, coordinator, operation, run: coordinator.execute(operation, context) };
}

async function leaseFinishBoundaryScenario(mode) {
  const fixture = makeFixture();
  const coordinator = fixture.coordinator();
  coordinator.initialize(context);
  const promoted = await promote(coordinator, 1, 0);
  if (mode === 'malformed-head') {
    fixture.state.mutationOverride = (name, value) => name === 'finish' ? {
      ...value,
      head: parseHead({ ...value.head, storeRevision: value.head.storeRevision + 1 }, fixture.modelId)
    } : value;
  } else {
    const retryConflict = state => {
      state.head = parseHead({ ...state.head, storeRevision: state.head.storeRevision + 1 }, state.modelId);
      state.faults.beforeFinish = retryConflict;
      throw lifecycleError('REVISION_MISMATCH');
    };
    fixture.state.faults.beforeFinish = retryConflict;
  }
  const lease = { opId: uuid(mode === 'malformed-head' ? 13300 : 13301),
    expectedRevision: promoted.activated.modelRevision, keyId: promoted.keyId, usage: 'decrypt' };
  return { fixture, coordinator, lease, run: coordinator.withMaterial(lease, context, () => {}) };
}

async function leaseFinishMalformedResultScenario() {
  const fixture = makeFixture();
  const coordinator = fixture.coordinator();
  coordinator.initialize(context);
  const promoted = await promote(coordinator, 1, 0);
  fixture.state.mutationOverride = (name, value) => name === 'finish'
    ? { ...value, changed: 'invalid' } : value;
  const lease = { opId: uuid(13302), expectedRevision: promoted.activated.modelRevision,
    keyId: promoted.keyId, usage: 'decrypt' };
  return { fixture, coordinator, lease, run: coordinator.withMaterial(lease, context, () => {}) };
}

function invalidInitializationFixtures() {
  const revision = makeFixture();
  revision.state.initializeOverride = (state, view) => {
    const snapshot = makeSnapshot(state.modelId, [], [], 1);
    return Object.freeze({ ...view, head: parseHead({ ...view.head, modelRevision: 1, snapshot }, state.modelId) });
  };
  const populated = makeFixture();
  const key = { keyId: uuid(20001), fingerprint: digest(20001), generation: 1,
    role: 'retired', reason: 'reported-lost' };
  populated.state.initializeOverride = (state, view) => Object.freeze({ ...view,
    head: parseHead({ ...view.head, snapshot: makeSnapshot(state.modelId, [key]) }, state.modelId) });
  const operations = makeFixture();
  operations.state.initializeOverride = (state, view) => Object.freeze({ ...view,
    operations: [storedDone(request('REPORT_LOST', { keyId: uuid(999) }), state.modelId)] });
  const unavailable = makeFixture();
  unavailable.state.initializeOverride = () => { throw new Error('private initialize result'); };
  return { corrupt: [revision, populated, operations], unavailable };
}

async function leaseMissingOrHeldFinishScenarios() {
  const scenarios = [];
  for (const mode of ['missing', 'HOLD']) {
    const fixture = makeFixture();
    const coordinator = fixture.coordinator();
    coordinator.initialize(context);
    const promoted = await promote(coordinator, 1, 0);
    const lease = { opId: uuid(mode === 'missing' ? 13500 : 13501),
      expectedRevision: promoted.activated.modelRevision, keyId: promoted.keyId, usage: 'decrypt' };
    fixture.state.materialBehavior.withKeyMaterial = async (identity, ctx, use) => {
      await use(Object.freeze({ fixtureOnly: true }));
      const index = fixture.state.operations.findIndex(item => item.opId === lease.opId);
      if (mode === 'missing') fixture.state.operations.splice(index, 1);
      else fixture.state.operations[index] = parseOperation({ ...fixture.state.operations[index], phase: 'HOLD',
        outcome: UNKNOWN_OUTCOME, terminalResult: null }, fixture.modelId);
    };
    scenarios.push({ mode, fixture, run: coordinator.withMaterial(lease, context, () => {}) });
  }
  return scenarios;
}

async function leaseDoneRaceScenarios() {
  const fixture = makeFixture();
  const coordinator = fixture.coordinator();
  coordinator.initialize(context);
  const promoted = await promote(coordinator, 1, 0);
  const lease = { opId: uuid(13510), expectedRevision: promoted.activated.modelRevision,
    keyId: promoted.keyId, usage: 'decrypt' };
  const canonical = parseRequest({ opId: lease.opId, expectedRevision: lease.expectedRevision,
    type: 'LEASE_DECRYPT', keyId: lease.keyId });
  fixture.state.materialBehavior.withKeyMaterial = async (identity, contextValue, use) => {
    await use(Object.freeze({ fixtureOnly: true }));
    const index = fixture.state.operations.findIndex(item => item.opId === lease.opId);
    const terminalResult = makeReceipt(canonical, fixture.state.head.snapshot, 'C07C_DONE');
    fixture.state.operations[index] = parseOperation({ ...fixture.state.operations[index], phase: 'DONE',
      terminalResult }, fixture.modelId);
  };
  const first = { fixture, lease, run: coordinator.withMaterial(lease, context, () => {}) };

  const unchanged = makeFixture();
  const second = unchanged.coordinator();
  second.initialize(context);
  const secondActive = await promote(second, 1, 0);
  unchanged.state.mutationOverride = (name, value) => name === 'finish' ? { ...value, changed: false } : value;
  const replay = { fixture: unchanged, lease: { opId: uuid(13511),
    expectedRevision: secondActive.activated.modelRevision, keyId: secondActive.keyId, usage: 'decrypt' },
  run: second.withMaterial({ opId: uuid(13511), expectedRevision: secondActive.activated.modelRevision,
    keyId: secondActive.keyId, usage: 'decrypt' }, context, () => {}) };
  return { first, replay };
}

async function leaseRetryAndCommitThrowScenarios() {
  const retry = makeFixture();
  const coordinator = retry.coordinator();
  coordinator.initialize(context);
  const active = await promote(coordinator, 1, 0);
  retry.state.faults.beforeFinish = state => {
    state.head = parseHead({ ...state.head, storeRevision: state.head.storeRevision + 1 }, state.modelId);
    throw lifecycleError('REVISION_MISMATCH');
  };
  const lease = { opId: uuid(13520), expectedRevision: active.activated.modelRevision,
    keyId: active.keyId, usage: 'decrypt' };
  const retryResult = { fixture: retry, lease, run: coordinator.withMaterial(lease, context, () => {}) };

  const committed = makeFixture();
  const second = committed.coordinator();
  second.initialize(context);
  const committedActive = await promote(second, 1, 0);
  committed.state.faults.afterFinish = () => { throw lifecycleError('UNSETTLED'); };
  const committedLease = { opId: uuid(13521), expectedRevision: committedActive.activated.modelRevision,
    keyId: committedActive.keyId, usage: 'decrypt' };
  const commitResult = { fixture: committed, lease: committedLease,
    run: second.withMaterial(committedLease, context, () => {}) };
  return { retryResult, commitResult };
}

async function leaseChangedIdentityScenarios() {
  const fixture = makeFixture();
  const coordinator = fixture.coordinator();
  coordinator.initialize(context);
  const firstActive = await promote(coordinator, 1, 0);
  let release;
  const blocked = new Promise(resolve => { release = resolve; });
  fixture.state.materialBehavior.withKeyMaterial = async (identity, ctx, use) => {
    await blocked;
    await use(Object.freeze({ fixtureOnly: true }));
  };
  const lease = coordinator.withMaterial({ opId: uuid(13530), expectedRevision: firstActive.activated.modelRevision,
    keyId: firstActive.keyId, usage: 'decrypt' }, context, () => {});
  await Promise.resolve();
  const created = await coordinator.execute(request('CREATE_CANDIDATE', { keyId: uuid(102) },
    firstActive.activated.modelRevision), context);
  release();
  await lease;
  const preserved = { fixture, created, status: coordinator.status({}, context), opId: uuid(13530) };

  const changed = makeFixture();
  const second = changed.coordinator();
  second.initialize(context);
  const active = await promote(second, 1, 0);
  let finish;
  const gate = new Promise(resolve => { finish = resolve; });
  changed.state.materialBehavior.withKeyMaterial = async (identity, ctx, use) => {
    await gate;
    await use(Object.freeze({ fixtureOnly: true }));
  };
  const staleLease = second.withMaterial({ opId: uuid(13531), expectedRevision: active.activated.modelRevision,
    keyId: active.keyId, usage: 'decrypt' }, context, () => {});
  await Promise.resolve();
  const snapshot = JSON.parse(JSON.stringify(changed.state.head.snapshot));
  snapshot.keys[0].role = 'retired';
  snapshot.keys[0].reason = 'reported-lost';
  changed.state.head = parseHead({ ...changed.state.head, modelRevision: snapshot.revision,
    snapshot, storeRevision: changed.state.head.storeRevision + 1 }, changed.modelId);
  finish();
  const refusalCode = await staleLease.then(() => null, error => getLifecycleFailure(error)?.code);
  return { preserved, changed, refusalCode, opId: uuid(13531) };
}

async function finishResultValidationScenarios() {
  const fixture = makeFixture();
  const coordinator = fixture.coordinator();
  coordinator.initialize(context);
  const operation = request('CREATE_CANDIDATE', { keyId: uuid(101) });
  fixture.state.mutationOverride = (name, value) => {
    if (name !== 'finish') return value;
    const requestCopy = { ...value.operation.request, keyId: uuid(102) };
    const terminalResult = { ...value.operation.terminalResult,
      identity: { ...value.operation.terminalResult.identity, keyId: uuid(102), fingerprint: digest(102) } };
    return { ...value, operation: parseOperation({ ...value.operation, request: requestCopy, terminalResult },
      fixture.modelId) };
  };
  const altered = { fixture, run: coordinator.execute(operation, context) };

  const badHead = makeFixture();
  const second = badHead.coordinator();
  second.initialize(context);
  badHead.state.mutationOverride = (name, value) => name === 'finish' ? {
    ...value, head: parseHead({ ...value.head, storeRevision: value.head.storeRevision + 1 }, badHead.modelId)
  } : value;
  return { altered, badHead: { fixture: badHead, run: second.execute(operation, context) } };
}

async function exportClaimReplayScenario() {
  const { fixture, coordinator, created } = await pendingCandidateFixture();
  const operation = request('EXPORT_RECOVERY', { keyId: uuid(101), exportId: uuid(1001) }, created.modelRevision);
  fixture.state.faults.beforeClaim = state => {
    const binding = makeBinding(state.modelId, uuid(101), digest(101), uuid(1001), 1, 1);
    const snapshot = makeSnapshot(state.modelId, [{ keyId: uuid(101), fingerprint: digest(101),
      generation: 1, role: 'pending', reason: null }], [{ ...binding, status: 'published' }], 2);
    const terminalResult = makeReceipt(operation, snapshot, 'C07C_DONE');
    state.operations.push(parseOperation({ opId: operation.opId, request: parseRequest(operation),
      phase: 'DONE', baseRevision: operation.expectedRevision, binding, outcome: null,
      terminalResult }, state.modelId));
    state.head = parseHead({ ...state.head, storeRevision: state.head.storeRevision + 1,
      modelRevision: snapshot.revision, snapshot }, state.modelId);
  };
  return { fixture, operation, run: coordinator.execute(operation, context) };
}

module.exports = { uuid, digest, makeFixture, identify, context, cleanFacts, unsafeFacts, safeFacts,
  request, expectThrown, expectRejected, makeBinding, makeSnapshot, setSnapshot,
  maximumKeySnapshot, maximumExportSnapshot, storedDone, seedDone, deferred, promote, addAcknowledgedCandidate,
  materialFinishRace, pureFinishRace, leaseFailureRowRace, completedExportDuringDescribe,
  freshCasModelMismatch, claimFailureAndRestartScenario, claimReplayScenario,
  leaseClaimReplayScenario, directPureFinishRaceScenario, freshTerminalLookupScenario,
  pureFinishBoundaryScenario, failurePersistenceScenario, invalidIdentityScenario,
  createModelChangeScenario, exportBoundaryScenario, leaseFinishBoundaryScenario,
  leaseFinishMalformedResultScenario, invalidInitializationFixtures,
  leaseMissingOrHeldFinishScenarios, leaseDoneRaceScenarios, leaseRetryAndCommitThrowScenarios,
  leaseChangedIdentityScenarios, finishResultValidationScenarios, exportClaimReplayScenario };
