'use strict';

const { createFixtureLifecycleCoordinator } = require('../lib/backup-key-lifecycle-coordinator');
const { createKeyLifecycleModel } = require('../lib/backup-key-lifecycle-model');
const { LIMITS, parseOperation, parseHead, lifecycleError } = require('../lib/backup-key-lifecycle-contract');
const { createFakeStoreState, createFakeStore } = require('./helpers/backup-key-lifecycle-coordinator-fixtures');
const {
  uuid, digest, makeFixture, identify, context, request, expectThrown, expectRejected,
  makeBinding, makeSnapshot, setSnapshot, maximumKeySnapshot, maximumExportSnapshot,
  storedDone, seedDone, deferred, promote, addAcknowledgedCandidate, invalidInitializationFixtures
} = require('./helpers/backup-key-lifecycle-coordinator-lease-fixtures');

test('construction is dormant, result shape is frozen, and invalid ports/configuration fail closed', () => {
  const fixture = makeFixture();
  const coordinator = fixture.coordinator();
  expect(Object.keys(coordinator)).toEqual(['initialize', 'status', 'execute', 'withMaterial', 'close']);
  expect(Object.isFrozen(coordinator)).toBe(true);
  expect(fixture.state.head).toBeNull();
  expect(fixture.state.events).toEqual([]);
  expectThrown('INVALID_INPUT', () => createFixtureLifecycleCoordinator());
  expectThrown('INVALID_INPUT', () => createFixtureLifecycleCoordinator({
    store: {}, model: {}, material: {}, getMaterialFailure() {}, assertAuthority() {}
  }));
  let getterCalls = 0;
  const options = Object.create(null);
  Object.defineProperty(options, 'store', { enumerable: true, get() { getterCalls++; throw new Error('secret'); } });
  expectThrown('INVALID_INPUT', () => createFixtureLifecycleCoordinator(options));
  expect(getterCalls).toBe(0);

  const state = createFakeStoreState();
  const store = createFakeStore(state);
  const model = createKeyLifecycleModel({ assertAuthority: () => true });
  const material = { createGeneratedKey() {}, describeRecovery() {}, publishRecovery() {}, withKeyMaterial() {} };
  const proxyStore = new Proxy(store, { getPrototypeOf() { getterCalls++; throw new Error('proxy'); } });
  expectThrown('INVALID_INPUT', () => createFixtureLifecycleCoordinator({ store: proxyStore, model,
    material, getMaterialFailure() {}, assertAuthority() { return true; } }));
  expectThrown('INVALID_INPUT', () => createFixtureLifecycleCoordinator({ store, model, material: {},
    getMaterialFailure() {}, assertAuthority() { return true; } }));
  expect(getterCalls).toBe(0);
});

test('constructor rejects port accessors, invalid immutable model anchors, and proxied callbacks without invocation', () => {
  const state = createFakeStoreState();
  const store = createFakeStore(state);
  const model = createKeyLifecycleModel({ assertAuthority: () => true });
  const material = { createGeneratedKey() {}, describeRecovery() {}, publishRecovery() {}, withKeyMaterial() {} };
  const dependencies = { store, model, material, getMaterialFailure() {}, assertAuthority() { return true; } };
  expectThrown('INVALID_INPUT', () => createFixtureLifecycleCoordinator({ ...dependencies, model: null }));

  let getterCalls = 0;
  const badModel = { ...model };
  Object.defineProperty(badModel, 'initialState', { enumerable: true,
    get() { getterCalls++; throw new Error('model getter'); } });
  expectThrown('INVALID_INPUT', () => createFixtureLifecycleCoordinator({ ...dependencies, model: badModel }));

  const writableStore = { ...store };
  Object.defineProperty(writableStore, 'modelId', { value: uuid(1), enumerable: true,
    writable: true, configurable: true });
  expectThrown('INVALID_INPUT', () => createFixtureLifecycleCoordinator({ ...dependencies, store: writableStore }));
  let traps = 0;
  const authorityProxy = new Proxy(() => true, { apply() { traps++; return true; } });
  expectThrown('INVALID_INPUT', () => createFixtureLifecycleCoordinator({ ...dependencies,
    assertAuthority: authorityProxy }));
  expectThrown('INVALID_INPUT', () => createFixtureLifecycleCoordinator({ ...dependencies,
    getMaterialFailure: null }));
  expect(getterCalls).toBe(0);
  expect(traps).toBe(0);
});

test('initialize and status require authority and never synthesize healthy-empty missing state', () => {
  const fixture = makeFixture();
  const coordinator = fixture.coordinator();
  expectThrown('NOT_INITIALIZED', () => coordinator.status({}, context));
  expect(fixture.authorityCalls.map(call => call.action)).toEqual(['C07C_STATUS']);
  expect(fixture.state.events).toContain('store:read');

  const refused = makeFixture({ assertAuthority: () => false });
  expectThrown('AUTHORITY_REQUIRED', () => refused.coordinator().initialize(context));
  expect(refused.state.events).toEqual([]);
  const thrownAuthority = makeFixture({ assertAuthority: () => { throw new Error('private authority'); } });
  expectThrown('AUTHORITY_REQUIRED', () => thrownAuthority.coordinator().initialize(context));
  expect(thrownAuthority.state.events).toEqual([]);
  const thenable = {};
  Object.defineProperty(thenable, 'then', { get() { throw new Error('must not inspect then'); } });
  const thenableFixture = makeFixture({ assertAuthority: () => thenable });
  expectThrown('AUTHORITY_REQUIRED', () => thenableFixture.coordinator().initialize(context));
  expect(thenableFixture.state.events).toEqual([]);

  const initialized = makeFixture();
  const first = initialized.coordinator();
  const result = first.initialize(context);
  expect(result.head.modelRevision).toBe(0);
  expect(result.head.snapshot.runtimeEnabled).toBe(false);
  expect(Object.isFrozen(result)).toBe(true);
  expect(Object.isFrozen(result.head.snapshot)).toBe(true);
  expect(first.initialize(context)).toEqual(result);
  const lookup = first.status({ opId: uuid(999) }, context);
  expect(Object.hasOwn(lookup, 'operation')).toBe(true);
  expect(lookup.operation).toBeNull();
  expect(lookup.recoveryRequired).toBe(false);
});

test('initialize rejects corrupt persisted views and uncertain initialization results', () => {
  const { corrupt, unavailable } = invalidInitializationFixtures();
  for (const fixture of corrupt) expectThrown('STORE_CORRUPT', () => fixture.coordinator().initialize(context));
  expectThrown('STORE_UNAVAILABLE', () => unavailable.coordinator().initialize(context));
});

test('model port throws and fixed refusal results are mapped without raw exception data', async () => {
  const thrown = makeFixture({ modelWrapper: model => Object.freeze({ ...model,
    initialState() { throw new Error('model-private'); }
  }) });
  expectThrown('INVALID_TRANSITION', () => thrown.coordinator().initialize(context));
  expect(thrown.state.events).toEqual([]);

  const projected = makeFixture({ modelWrapper: model => Object.freeze({ ...model,
    projectPublic() { return { ok: false, code: 'C07_INVALID_INPUT' }; }
  }) });
  expectThrown('INVALID_INPUT', () => projected.coordinator().initialize(context));
  expect(projected.state.events).toEqual([]);
  const nullProjection = makeFixture({ modelWrapper: model => Object.freeze({ ...model,
    projectPublic() { return null; }
  }) });
  expectThrown('INVALID_TRANSITION', () => nullProjection.coordinator().initialize(context));

  const restored = makeFixture({ modelWrapper: model => Object.freeze({ ...model,
    restoreSnapshot() { return { ok: false, code: 'C07_BINDING_MISMATCH' }; }
  }) });
  const coordinator = restored.coordinator();
  coordinator.initialize(context);
  await expectRejected('INVALID_TRANSITION', coordinator.execute(request('CREATE_CANDIDATE', {
    keyId: uuid(101)
  }), context));
  expect(restored.state.events).not.toContain('material:create');

  const mismatchedState = makeFixture({ modelWrapper: model => Object.freeze({ ...model,
    restoreSnapshot() { return { ok: true, state: { revision: 1 } }; }
  }) });
  const mismatchCoordinator = mismatchedState.coordinator();
  mismatchCoordinator.initialize(context);
  await expectRejected('STORE_CORRUPT', mismatchCoordinator.execute(request('CREATE_CANDIDATE', {
    keyId: uuid(101)
  }), context));
  await expectRejected('STORE_CORRUPT', mismatchCoordinator.withMaterial({ opId: uuid(9950),
    expectedRevision: 0, keyId: uuid(101), usage: 'decrypt' }, context, () => {}));
  expect(mismatchedState.state.events).not.toContain('material:create');

  const rawModelCode = makeFixture({ modelWrapper: model => Object.freeze({ ...model,
    initialState() { return { ok: false, code: 'untrusted model result' }; }
  }) });
  expectThrown('INVALID_TRANSITION', () => rawModelCode.coordinator().initialize(context));
});

test('unsettled authoritative reread after provider work is fixed and fences that connection', async () => {
  const fixture = makeFixture();
  const coordinator = fixture.coordinator();
  coordinator.initialize(context);
  fixture.state.materialBehavior.createGeneratedKey = async input => {
    fixture.state.faults.beforeRead = () => { throw new Error('private store read'); };
    return identify(Number.parseInt(input.keyId.slice(-12), 16));
  };
  await expectRejected('UNSETTLED', coordinator.execute(request('CREATE_CANDIDATE', {
    keyId: uuid(101)
  }), context));
  expect(fixture.state.operations[0].phase).toBe('INTENT');
  expectThrown('UNSETTLED', () => coordinator.status({}, context));
});

test('actual C07-a transitions complete candidate, export, ACK, rotation, historical decrypt, and loss', async () => {
  const fixture = makeFixture();
  const first = fixture.coordinator();
  first.initialize(context);
  const key1 = await promote(first, 1, 0);
  expect(key1.created.identity).toEqual(identify(101));
  expect(key1.exported.binding).toEqual(makeBinding(fixture.modelId, uuid(101), digest(101),
    uuid(1001), 1, 1));
  const savedExport = fixture.state.operations.find(operation => operation.request.type === 'EXPORT_RECOVERY');
  await expectRejected('CONFLICT', first.execute({ ...savedExport.request, exportId: uuid(1999) }, context));
  await expectRejected('CONFLICT', first.execute(request('EXPORT_RECOVERY', {
    keyId: key1.keyId, exportId: key1.exportId
  }, key1.exported.modelRevision), context));
  expect(key1.acknowledged.identity).toBeNull();
  expect(key1.activated.binding).toBeNull();
  expect(key1.activated.modelRevision).toBe(5);

  const second = fixture.coordinator();
  const restarted = second.status({}, context);
  expect(restarted.head.snapshot.keys[0].role).toBe('active');
  const key2 = await promote(second, 2, restarted.head.modelRevision);
  expect(second.status({}, context).head.snapshot.keys.map(key => key.role))
    .toEqual(['decrypt-only', 'active']);
  expect(await second.withMaterial({ opId: uuid(9900), expectedRevision: key2.activated.modelRevision,
    keyId: key2.keyId, usage: 'encrypt' }, context, () => {})).toBeUndefined();
  expect(await second.withMaterial({ opId: uuid(9904), expectedRevision: key2.activated.modelRevision,
    keyId: key2.keyId, usage: 'decrypt' }, context, () => {})).toBeUndefined();
  const consumerCalls = [];
  const historicalLease = { opId: uuid(9901), expectedRevision: key2.activated.modelRevision,
    keyId: key1.keyId, usage: 'decrypt' };
  const leaseResult = await second.withMaterial(historicalLease, context, value => {
    consumerCalls.push(value);
    return 'consumer-private-result';
  });
  expect(leaseResult).toBeUndefined();
  expect(consumerCalls).toHaveLength(1);
  await expect(second.withMaterial(historicalLease, context, () => { consumerCalls.push('replayed'); }))
    .resolves.toBeUndefined();
  expect(consumerCalls).toHaveLength(1);
  expect(consumerCalls[0]).toEqual({ fixtureOnly: true });
  expect(second.status({}, context).head.modelRevision).toBe(key2.activated.modelRevision);

  const lost = await second.execute(request('REPORT_LOST', { keyId: key2.keyId }, key2.activated.modelRevision), context);
  const afterLoss = second.status({}, context);
  expect(lost.identity).toBeNull();
  expect(afterLoss.head.snapshot.keys.map(key => key.role)).toEqual(['decrypt-only', 'retired']);
  await expectRejected('INVALID_TRANSITION', second.withMaterial({ opId: uuid(9902),
    expectedRevision: lost.modelRevision, keyId: key1.keyId, usage: 'encrypt' }, context, () => {}));
  expect(afterLoss.recoveryRequired).toBe(false);
  expect(JSON.stringify(afterLoss)).not.toContain('context-private');
  expect(JSON.stringify(afterLoss)).not.toContain('consumer-private-result');
  expect(fixture.authorityCalls.map(call => call.action)).toContain('C07C_LEASE_DECRYPT');
  expect(fixture.modelAuthorityCalls.some(call => call.context === context && call.action === 'REGISTER_CANDIDATE')).toBe(true);
  expect(fixture.state.events.indexOf('store:claim')).toBeLessThan(fixture.state.events.indexOf('material:create'));
  expect(fixture.state.events.indexOf('store:bindExport')).toBeLessThan(fixture.state.events.indexOf('material:publish'));
});

test('disjoint old-key decrypt and candidate mutation complete concurrently without losing either state', async () => {
  const fixture = makeFixture();
  const coordinator = fixture.coordinator();
  coordinator.initialize(context);
  await promote(coordinator, 1, 0);
  const second = await promote(coordinator, 2, 5);
  const leaseGates = new Map();
  fixture.state.materialBehavior.withKeyMaterial = async (identity, operationContext, use) => {
    const gate = deferred();
    leaseGates.set(identity.keyId, { gate, use });
    await gate.promise;
    await use(Object.freeze({ fixtureOnly: true }));
  };
  const oldLease = coordinator.withMaterial({ opId: uuid(9911), expectedRevision: 10,
    keyId: uuid(101), usage: 'decrypt' }, context, () => {});
  await Promise.resolve();
  await expectRejected('RECOVERY_REQUIRED', coordinator.withMaterial({ opId: uuid(9912),
    expectedRevision: 10, keyId: uuid(101), usage: 'decrypt' }, context, () => {}));
  await expectRejected('RECOVERY_REQUIRED', coordinator.execute(request('REPORT_LOST', {
    keyId: uuid(101)
  }, 10), context));

  const candidate = await coordinator.execute(request('CREATE_CANDIDATE', { keyId: uuid(103) }, 10), context);
  expect(candidate.modelRevision).toBe(11);
  const activeLease = coordinator.withMaterial({ opId: uuid(9913), expectedRevision: 11,
    keyId: second.keyId, usage: 'decrypt' }, context, () => {});
  await Promise.resolve();
  expect(leaseGates.has(uuid(101))).toBe(true);
  expect(leaseGates.has(uuid(102))).toBe(true);

  const exported = await coordinator.execute(request('EXPORT_RECOVERY', {
    keyId: uuid(103), exportId: uuid(1003)
  }, 11), context);
  const acknowledged = await coordinator.execute(request('ACK_EXPORT', { binding: exported.binding },
    exported.modelRevision), context);
  await expectRejected('RECOVERY_REQUIRED', coordinator.execute(request('ACTIVATE_CANDIDATE', {
    keyId: uuid(103)
  }, acknowledged.modelRevision), context));

  for (const keyId of [uuid(101), uuid(102)]) leaseGates.get(keyId).gate.resolve();
  await Promise.all([oldLease, activeLease]);
  const final = coordinator.status({}, context);
  expect(final.head.modelRevision).toBe(acknowledged.modelRevision);
  expect(final.head.snapshot.keys.map(key => key.role)).toEqual(['decrypt-only', 'active', 'pending']);
  expect(final.operations.filter(operation => operation.request.type.startsWith('LEASE_') &&
    operation.phase === 'DONE')).toHaveLength(2);
});

test('a disjoint older decrypt lease does not fence activation that leaves its key historical', async () => {
  const fixture = makeFixture();
  const coordinator = fixture.coordinator();
  coordinator.initialize(context);
  await promote(coordinator, 1, 0);
  const second = await promote(coordinator, 2, 5);
  const gate = deferred();
  fixture.state.materialBehavior.withKeyMaterial = async (identity, operationContext, use) => {
    await gate.promise;
    await use(Object.freeze({ fixtureOnly: true }));
  };
  const oldLease = coordinator.withMaterial({ opId: uuid(9914), expectedRevision: 10,
    keyId: uuid(101), usage: 'decrypt' }, context, () => {});
  await Promise.resolve();
  const created = await coordinator.execute(request('CREATE_CANDIDATE', { keyId: uuid(103) }, 10), context);
  const exported = await coordinator.execute(request('EXPORT_RECOVERY', { keyId: uuid(103),
    exportId: uuid(1003) }, created.modelRevision), context);
  const acknowledged = await coordinator.execute(request('ACK_EXPORT', { binding: exported.binding },
    exported.modelRevision), context);
  const activated = await coordinator.execute(request('ACTIVATE_CANDIDATE', { keyId: uuid(103) },
    acknowledged.modelRevision), context);
  expect(activated.modelRevision).toBe(acknowledged.modelRevision + 1);
  gate.resolve();
  await oldLease;
  expect(coordinator.status({}, context).head.snapshot.keys.map(key => key.role))
    .toEqual(['decrypt-only', 'decrypt-only', 'active']);
  expect(fixture.state.operations.find(operation => operation.opId === uuid(9914)).phase).toBe('DONE');
  expect(second.keyId).toBe(uuid(102));
});

test('historical decrypt stays available during candidate INTENT, EXPORT_BOUND, and HOLD without rewriting them', async () => {
  const fixture = makeFixture();
  const coordinator = fixture.coordinator();
  coordinator.initialize(context);
  const first = await promote(coordinator, 1, 0);
  await promote(coordinator, 2, first.activated.modelRevision);
  let releaseCreate;
  fixture.state.materialBehavior.createGeneratedKey = () => new Promise(resolve => { releaseCreate = resolve; });
  const createRequest = request('CREATE_CANDIDATE', { keyId: uuid(103) }, 10);
  const create = coordinator.execute(createRequest, context);
  expect(fixture.state.operations.at(-1).phase).toBe('INTENT');
  await expectRejected('RECOVERY_REQUIRED', coordinator.withMaterial({ opId: uuid(9920),
    expectedRevision: 10, keyId: uuid(101), usage: 'encrypt' }, context, () => {}));
  expect(await coordinator.withMaterial({ opId: uuid(9921), expectedRevision: 10,
    keyId: uuid(101), usage: 'decrypt' }, context, () => {})).toBeUndefined();
  releaseCreate(identify(103));
  await create;
  expect(fixture.state.operations.find(operation => operation.opId === createRequest.opId).phase).toBe('DONE');

  const publishGate = deferred();
  let describedBinding;
  fixture.state.materialBehavior.publishRecovery = (binding) => {
    describedBinding = binding;
    return publishGate.promise;
  };
  const exportRequest = request('EXPORT_RECOVERY', { keyId: uuid(103), exportId: uuid(1003) }, 11);
  const exporting = coordinator.execute(exportRequest, context);
  for (let turn = 0; turn < 20 && fixture.state.operations.at(-1).phase !== 'EXPORT_BOUND'; turn++) {
    await Promise.resolve();
  }
  expect(fixture.state.operations.at(-1).phase).toBe('EXPORT_BOUND');
  await coordinator.withMaterial({ opId: uuid(9922), expectedRevision: 12,
    keyId: uuid(101), usage: 'decrypt' }, context, () => {});
  publishGate.resolve({ binding: describedBinding, published: true, durable: true });
  const published = await exporting;
  const acknowledged = await coordinator.execute(request('ACK_EXPORT', { binding: published.binding },
    published.modelRevision), context);
  const activated = await coordinator.execute(request('ACTIVATE_CANDIDATE', { keyId: uuid(103) },
    acknowledged.modelRevision), context);

  fixture.state.materialBehavior.createGeneratedKey = async () => { throw new Error('unbranded candidate failure'); };
  await expectRejected('RECOVERY_REQUIRED', coordinator.execute(request('CREATE_CANDIDATE', {
    keyId: uuid(104)
  }, activated.modelRevision), context));
  const hold = fixture.state.operations.at(-1);
  expect(hold.phase).toBe('HOLD');
  await coordinator.withMaterial({ opId: uuid(9923), expectedRevision: activated.modelRevision,
    keyId: uuid(101), usage: 'decrypt' }, context, () => {});
  expect(fixture.state.operations.find(operation => operation.opId === hold.opId).phase).toBe('HOLD');
  expect(coordinator.status({}, context).recoveryRequired).toBe(true);
});

test('lease preflight enforces role, staleness, duplicate reservations, and bounded history', async () => {
  const active = makeFixture();
  const coordinator = active.coordinator();
  coordinator.initialize(context);
  const promoted = await promote(coordinator, 1, 0);
  await expectRejected('REVISION_MISMATCH', coordinator.withMaterial({ opId: uuid(9940),
    expectedRevision: promoted.activated.modelRevision - 1, keyId: promoted.keyId, usage: 'decrypt' },
  context, () => {}));
  await expectRejected('INVALID_TRANSITION', coordinator.withMaterial({ opId: uuid(9941),
    expectedRevision: promoted.activated.modelRevision, keyId: uuid(999), usage: 'decrypt' }, context, () => {}));
  let pending = await coordinator.execute(request('CREATE_CANDIDATE', { keyId: uuid(102) },
    promoted.activated.modelRevision), context);
  await expectRejected('INVALID_TRANSITION', coordinator.withMaterial({ opId: uuid(9942),
    expectedRevision: pending.modelRevision, keyId: uuid(102), usage: 'decrypt' }, context, () => {}));

  const duplicateHolds = makeFixture();
  const heldCoordinator = duplicateHolds.coordinator();
  heldCoordinator.initialize(context);
  for (const [index, keyId] of [uuid(102), uuid(103)].entries()) {
    const heldRequest = request('CREATE_CANDIDATE', { keyId }, 0, uuid(9950 + index));
    duplicateHolds.state.operations.push(parseOperation({ opId: heldRequest.opId, request: heldRequest,
      phase: 'HOLD', baseRevision: 0, binding: null,
      outcome: { published: null, durable: false, quiescent: false, cleanupComplete: false },
      terminalResult: null }, duplicateHolds.modelId));
  }
  await expectRejected('RECOVERY_REQUIRED', heldCoordinator.withMaterial({ opId: uuid(9952),
    expectedRevision: 0, keyId: uuid(101), usage: 'decrypt' }, context, () => {}));

  const full = makeFixture();
  const fullCoordinator = full.coordinator();
  fullCoordinator.initialize(context);
  full.state.operations = Array.from({ length: LIMITS.operations }, (_, index) =>
    storedDone(request('REPORT_LOST', { keyId: uuid(80000 + index) }, 0, uuid(90000 + index)), full.modelId));
  await expectRejected('LIMIT_EXCEEDED', fullCoordinator.withMaterial({ opId: uuid(9953),
    expectedRevision: 0, keyId: uuid(101), usage: 'decrypt' }, context, () => {}));
});

test('lease preflight rejects duplicate per-key intents, non-decrypt fences, and multiple candidate holds', async () => {
  const duplicate = makeFixture();
  const duplicateCoordinator = duplicate.coordinator();
  duplicateCoordinator.initialize(context);
  for (const opId of [uuid(9960), uuid(9961)]) {
    const lease = request('LEASE_DECRYPT', { keyId: uuid(102) }, 0, opId);
    duplicate.state.operations.push(parseOperation({ opId, request: lease, phase: 'INTENT',
      baseRevision: 0, binding: null, outcome: null, terminalResult: null }, duplicate.modelId));
  }
  await expectRejected('RECOVERY_REQUIRED', duplicateCoordinator.withMaterial({ opId: uuid(9962),
    expectedRevision: 0, keyId: uuid(101), usage: 'decrypt' }, context, () => {}));

  const encryptFence = makeFixture();
  const encryptCoordinator = encryptFence.coordinator();
  encryptCoordinator.initialize(context);
  const encryptRequest = request('LEASE_ENCRYPT', { keyId: uuid(102) }, 0, uuid(9963));
  encryptFence.state.operations.push(parseOperation({ opId: encryptRequest.opId, request: encryptRequest,
    phase: 'INTENT', baseRevision: 0, binding: null, outcome: null, terminalResult: null }, encryptFence.modelId));
  await expectRejected('RECOVERY_REQUIRED', encryptCoordinator.withMaterial({ opId: uuid(9964),
    expectedRevision: 0, keyId: uuid(101), usage: 'decrypt' }, context, () => {}));

  const holds = makeFixture();
  const holdCoordinator = holds.coordinator();
  holdCoordinator.initialize(context);
  for (const [index, keyId] of [uuid(102), uuid(103)].entries()) {
    const candidate = request('CREATE_CANDIDATE', { keyId }, 0, uuid(9970 + index));
    holds.state.operations.push(parseOperation({ opId: candidate.opId, request: candidate, phase: 'HOLD',
      baseRevision: 0, binding: null,
      outcome: { published: null, durable: false, quiescent: false, cleanupComplete: false },
      terminalResult: null }, holds.modelId));
  }
  await expectRejected('RECOVERY_REQUIRED', holdCoordinator.withMaterial({ opId: uuid(9972),
    expectedRevision: 0, keyId: uuid(101), usage: 'decrypt' }, context, () => {}));
});

test('fresh coordinator may decrypt a different unheld key while retaining a held old-key decrypt lease', async () => {
  const fixture = makeFixture();
  const first = fixture.coordinator();
  first.initialize(context);
  await promote(first, 1, 0);
  const secondKey = await promote(first, 2, 5);
  const acknowledged = await addAcknowledgedCandidate(first, 3, secondKey.activated.modelRevision);
  const heldRevision = acknowledged.modelRevision;
  fixture.state.materialBehavior.withKeyMaterial = async () => { throw new Error('unsettled old read'); };
  const oldRequest = { opId: uuid(9930), expectedRevision: heldRevision,
    keyId: uuid(101), usage: 'decrypt' };
  await expectRejected('RECOVERY_REQUIRED', first.withMaterial(oldRequest, context, () => {}));
  const held = fixture.state.operations.find(operation => operation.opId === oldRequest.opId);
  expect(held.phase).toBe('HOLD');
  const originalHold = JSON.stringify(held);
  delete fixture.state.materialBehavior.withKeyMaterial;

  const fresh = fixture.coordinator();
  await expectRejected('RECOVERY_REQUIRED', fresh.withMaterial({ opId: uuid(9931),
    expectedRevision: heldRevision, keyId: uuid(101), usage: 'decrypt' },
  context, () => {}));
  const borrowsBefore = fixture.state.events.filter(event => event === 'material:borrow').length;
  expect(await fresh.withMaterial({ opId: uuid(9932), expectedRevision: heldRevision,
    keyId: secondKey.keyId, usage: 'decrypt' }, context, () => {})).toBeUndefined();
  expect(fixture.state.events.filter(event => event === 'material:borrow')).toHaveLength(borrowsBefore + 1);
  expect(JSON.stringify(fixture.state.operations.find(operation => operation.opId === oldRequest.opId)))
    .toBe(originalHold);
  expect(fresh.status({}, context).recoveryRequired).toBe(true);
  await expectRejected('RECOVERY_REQUIRED', fresh.execute(request('REPORT_LOST', {
    keyId: uuid(101)
  }, heldRevision), context));
  await expectRejected('RECOVERY_REQUIRED', fresh.execute(request('ACTIVATE_CANDIDATE', {
    keyId: uuid(103)
  }, heldRevision), context));
});

test('replays reauthorize, return exact terminal receipts, and never repeat provider or consumer work', async () => {
  const fixture = makeFixture();
  const coordinator = fixture.coordinator();
  coordinator.initialize(context);
  const createRequest = request('CREATE_CANDIDATE', { keyId: uuid(101) }, 0, uuid(9910));
  const created = await coordinator.execute(createRequest, context);
  const before = fixture.state.events.filter(event => event === 'material:create').length;
  await expectRejected('CONFLICT', coordinator.execute({ ...createRequest, keyId: uuid(102) }, context));
  await expectRejected('CONFLICT', coordinator.execute(request('CREATE_CANDIDATE', {
    keyId: uuid(101)
  }, 0, uuid(9911)), context));
  await coordinator.execute(request('CANCEL_CANDIDATE', { keyId: uuid(101) }, 1), context);
  await expectRejected('AUTHORITY_REQUIRED', coordinator.execute(createRequest,
    { authorized: false, modelAllowed: true }));
  expect(await coordinator.execute(createRequest, context)).toEqual(created);
  expect(fixture.state.events.filter(event => event === 'material:create')).toHaveLength(before);
  await expectRejected('CONFLICT', coordinator.execute({ ...createRequest, expectedRevision: 1 }, context));
  await expectRejected('INVALID_INPUT', coordinator.execute(request('LEASE_ENCRYPT', {
    keyId: uuid(101)
  }, 2), context));
  const lookup = coordinator.status({ opId: createRequest.opId }, context);
  expect(lookup.operation.terminalResult).toEqual(created);
  expect(lookup.recoveryRequired).toBe(false);
});

test('pure finish races preserve exact terminal completion and leave durable fences after bounded CAS loss', async () => {
  const raced = makeFixture();
  const coordinator = raced.coordinator();
  coordinator.initialize(context);
  await coordinator.execute(request('CREATE_CANDIDATE', { keyId: uuid(101) }), context);
  const cancel = request('CANCEL_CANDIDATE', { keyId: uuid(101) }, 1);
  let winner;
  raced.state.faults.beforeFinish = () => { winner = raced.coordinator().execute(cancel, context); };
  const result = await coordinator.execute(cancel, context);
  expect(result).toEqual(await winner);
  expect(raced.state.operations.find(operation => operation.opId === cancel.opId).phase).toBe('DONE');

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
  await expectRejected('RECOVERY_REQUIRED', other.execute(candidate, context));
  expect(bounded.state.events.filter(event => event === 'material:create')).toHaveLength(1);
  expect(bounded.state.operations[0].phase).toBe('INTENT');
  expect(other.status({}, context).recoveryRequired).toBe(true);
});

test('fresh current-view DONE wins before finish, while changed same-revision state refuses CAS', async () => {
  const winner = makeFixture();
  const coordinator = winner.coordinator();
  coordinator.initialize(context);
  await coordinator.execute(request('CREATE_CANDIDATE', { keyId: uuid(101) }), context);
  const cancel = request('CANCEL_CANDIDATE', { keyId: uuid(101) }, 1);
  let reads = 0;
  winner.state.viewOverride = state => {
    reads++;
    if (reads === 2) {
      const snapshot = JSON.parse(JSON.stringify(state.head.snapshot));
      snapshot.revision++;
      snapshot.keys[0].role = 'retired';
      snapshot.keys[0].reason = 'cancelled-pending';
      seedDone(state, cancel, snapshot);
    }
    return Object.freeze({ head: state.head, operations: Object.freeze([...state.operations]) });
  };
  const receipt = await coordinator.execute(cancel, context);
  expect(receipt).toEqual(winner.state.operations.at(-1).terminalResult);

  const changed = makeFixture();
  const changedCoordinator = changed.coordinator();
  changedCoordinator.initialize(context);
  await changedCoordinator.execute(request('CREATE_CANDIDATE', { keyId: uuid(101) }), context);
  const cancelRequest = request('CANCEL_CANDIDATE', { keyId: uuid(101) }, 1);
  let snapshots = 0;
  changed.state.viewOverride = state => {
    snapshots++;
    if (snapshots === 2) {
      const snapshot = JSON.parse(JSON.stringify(state.head.snapshot));
      snapshot.keys[0].role = 'retired';
      snapshot.keys[0].reason = 'cancelled-pending';
      state.head = parseHead({ ...state.head, snapshot, storeRevision: state.head.storeRevision + 1 }, state.modelId);
    }
    return Object.freeze({ head: state.head, operations: Object.freeze([...state.operations]) });
  };
  await expectRejected('REVISION_MISMATCH', changedCoordinator.execute(cancelRequest, context));
});

test('malformed mutation claim replies are quarantined before provider work', async () => {
  const fixture = makeFixture();
  const coordinator = fixture.coordinator();
  coordinator.initialize(context);
  fixture.state.mutationOverride = (name, value) => {
    if (name !== 'claim') return value;
    const requestCopy = { ...value.operation.request, keyId: uuid(102) };
    const operation = parseOperation({ ...value.operation, request: requestCopy }, fixture.modelId);
    return { ...value, operation };
  };
  await expectRejected('STORE_CORRUPT', coordinator.execute(request('CREATE_CANDIDATE', {
    keyId: uuid(101)
  }), context));
  expect(fixture.state.events).not.toContain('material:create');
});

test('strict request and callback admission rejects hostile inputs before store or material effects', async () => {
  const fixture = makeFixture();
  const coordinator = fixture.coordinator();
  coordinator.initialize(context);
  const before = fixture.state.events.length;
  let traps = 0;
  const proxy = new Proxy({}, { ownKeys() { traps++; throw new Error('proxy'); } });
  await expectRejected('INVALID_INPUT', coordinator.execute(proxy, context));
  await expectRejected('INVALID_INPUT', coordinator.withMaterial({ opId: uuid(9920), expectedRevision: 0,
    keyId: uuid(101), usage: 'encrypt' }, context, new Proxy(() => {}, { apply() { traps++; return undefined; } })));
  let getterCalls = 0;
  const accessor = request('CREATE_CANDIDATE', { keyId: uuid(101) });
  Object.defineProperty(accessor, 'type', { enumerable: true, get() { getterCalls++; throw new Error('private'); } });
  await expectRejected('INVALID_INPUT', coordinator.execute(accessor, context));
  expect(traps).toBe(0);
  expect(getterCalls).toBe(0);
  expect(fixture.state.events.length).toBe(before);
  expectThrown('INVALID_INPUT', () => coordinator.status({ opId: 'bad' }, context));
});

test('coordinator authority and real model authority remain distinct and receive the real context', async () => {
  const fixture = makeFixture();
  const coordinator = fixture.coordinator();
  coordinator.initialize(context);
  await expectRejected('AUTHORITY_REQUIRED', coordinator.execute(request('CREATE_CANDIDATE', {
    keyId: uuid(100)
  }), { authorized: false, modelAllowed: true }));
  await expectRejected('RECOVERY_REQUIRED', coordinator.execute(request('CREATE_CANDIDATE', {
    keyId: uuid(101)
  }), { authorized: true, modelAllowed: false }));
  expect(fixture.state.events).toContain('material:create');
  expect(fixture.modelAuthorityCalls.at(-1).context).toMatchObject({ modelAllowed: false });
  expect(fixture.state.operations[0].phase).toBe('HOLD');
  expect(fixture.state.operations[0].outcome.published).toBeNull();
});

test('preflight refuses stale revisions, duplicate reservations, unsupported model targets, and holds', async () => {
  const fixture = makeFixture();
  const coordinator = fixture.coordinator();
  coordinator.initialize(context);
  await expectRejected('REVISION_MISMATCH', coordinator.execute(request('CREATE_CANDIDATE', {
    keyId: uuid(101)
  }, 1), context));
  const refused = makeFixture({ materialBehavior: {
    createGeneratedKey: async () => { throw new Error('unbranded provider detail'); }
  } });
  const heldCoordinator = refused.coordinator();
  heldCoordinator.initialize(context);
  await expectRejected('RECOVERY_REQUIRED', heldCoordinator.execute(request('CREATE_CANDIDATE', {
    keyId: uuid(102)
  }), context));
  await expectRejected('CONFLICT', heldCoordinator.execute(request('CREATE_CANDIDATE', {
    keyId: uuid(102)
  }, 0, uuid(9931)), context));
  await expectRejected('RECOVERY_REQUIRED', heldCoordinator.execute(request('CANCEL_CANDIDATE', {
    keyId: uuid(102)
  }), context));
  expect(refused.state.events.filter(event => event === 'material:create')).toHaveLength(1);
  await expectRejected('INVALID_TRANSITION', coordinator.execute(request('EXPORT_RECOVERY', {
    keyId: uuid(999), exportId: uuid(1001)
  }), context));
});

test('preflight enforces permanent IDs, candidate state, model bounds, and operation-history capacity', async () => {
  const active = makeFixture();
  const coordinator = active.coordinator();
  coordinator.initialize(context);
  await coordinator.execute(request('CREATE_CANDIDATE', { keyId: uuid(101) }), context);
  await expectRejected('CONFLICT', coordinator.execute(request('CREATE_CANDIDATE', {
    keyId: uuid(101)
  }, 1), context));
  await expectRejected('INVALID_TRANSITION', coordinator.execute(request('CREATE_CANDIDATE', {
    keyId: uuid(102)
  }, 1), context));
  await coordinator.execute(request('EXPORT_RECOVERY', { keyId: uuid(101), exportId: uuid(1001) }, 1), context);
  const afterExport = coordinator.status({}, context).head.modelRevision;
  await expectRejected('CONFLICT', coordinator.execute(request('EXPORT_RECOVERY', {
    keyId: uuid(101), exportId: uuid(1001)
  }, afterExport), context));

  const fullKeys = makeFixture();
  fullKeys.coordinator().initialize(context);
  setSnapshot(fullKeys, maximumKeySnapshot(fullKeys.modelId, 128));
  await expectRejected('LIMIT_EXCEEDED', fullKeys.coordinator().execute(request('CREATE_CANDIDATE', {
    keyId: uuid(50000)
  }), context));

  const fullExports = makeFixture();
  fullExports.coordinator().initialize(context);
  setSnapshot(fullExports, maximumExportSnapshot(fullExports.modelId));
  await expectRejected('LIMIT_EXCEEDED', fullExports.coordinator().execute(request('EXPORT_RECOVERY', {
    keyId: uuid(30000), exportId: uuid(50001)
  }), context));

  const maxRevision = makeFixture();
  maxRevision.coordinator().initialize(context);
  setSnapshot(maxRevision, makeSnapshot(maxRevision.modelId, [], [], Number.MAX_SAFE_INTEGER));
  await expectRejected('LIMIT_EXCEEDED', maxRevision.coordinator().execute(request('CREATE_CANDIDATE', {
    keyId: uuid(50002)
  }, Number.MAX_SAFE_INTEGER), context));

  const fullHistory = makeFixture();
  fullHistory.coordinator().initialize(context);
  fullHistory.state.operations = Array.from({ length: LIMITS.operations }, (_, index) =>
    storedDone(request('REPORT_LOST', { keyId: uuid(60000 + index) }, 0, uuid(70000 + index)), fullHistory.modelId));
  await expectRejected('LIMIT_EXCEEDED', fullHistory.coordinator().execute(request('CREATE_CANDIDATE', {
    keyId: uuid(80000)
  }), context));
});

test('store history and status are detached, bounded, and exact operation lookup is optional', () => {
  const fixture = makeFixture();
  const coordinator = fixture.coordinator();
  coordinator.initialize(context);
  const first = coordinator.status({}, context);
  expect(Object.keys(first)).toEqual(['head', 'operations', 'recoveryRequired']);
  expect(Object.isFrozen(first.operations)).toBe(true);
  expectThrown('INVALID_INPUT', () => coordinator.status({ opId: uuid(1), other: true }, context));
  fixture.state.operations = new Array(4097);
  expectThrown('LIMIT_EXCEEDED', () => coordinator.status({}, context));
});

test('store-read array admission refuses proxies, exotic arrays, holes, accessors, symbols, and duplicates', () => {
  function rejectOperations(operations) {
    const fixture = makeFixture();
    const coordinator = fixture.coordinator();
    coordinator.initialize(context);
    fixture.state.viewOverride = state => ({ head: state.head, operations });
    expectThrown('STORE_CORRUPT', () => coordinator.status({}, context));
  }
  let traps = 0;
  rejectOperations(new Proxy([], { get() { traps++; throw new Error('array proxy'); } }));
  expect(traps).toBe(0);
  rejectOperations({});
  const exotic = [];
  Object.setPrototypeOf(exotic, Object.create(Array.prototype));
  rejectOperations(exotic);
  const sparse = [];
  sparse.length = 1;
  rejectOperations(sparse);
  const hidden = [];
  hidden.length = 1;
  Object.defineProperty(hidden, '0', { value: null, enumerable: false });
  rejectOperations(hidden);
  const accessor = [];
  accessor.length = 1;
  let getterCalls = 0;
  Object.defineProperty(accessor, '0', { enumerable: true, get() { getterCalls++; throw new Error('secret'); } });
  rejectOperations(accessor);
  expect(getterCalls).toBe(0);
  const symbol = [];
  symbol[Symbol('extra')] = true;
  rejectOperations(symbol);

  const duplicate = makeFixture();
  const doneRequest = request('REPORT_LOST', { keyId: uuid(999) });
  const operation = storedDone(doneRequest, duplicate.modelId);
  const status = duplicate.coordinator();
  status.initialize(context);
  duplicate.state.operations = [operation, operation];
  expectThrown('STORE_CORRUPT', () => status.status({}, context));
});

test('store mutation results are strictly admitted and malformed claim replies quarantine the coordinator', async () => {
  const fixture = makeFixture();
  const coordinator = fixture.coordinator();
  coordinator.initialize(context);
  fixture.state.mutationOverride = (name, value) => name === 'claim' ? { ...value, changed: 'yes' } : value;
  await expectRejected('STORE_CORRUPT', coordinator.execute(request('CREATE_CANDIDATE', {
    keyId: uuid(101)
  }), context));
  expect(fixture.state.events).not.toContain('material:create');
  expectThrown('UNSETTLED', () => coordinator.status({}, context));

  const invalidClaim = makeFixture();
  const second = invalidClaim.coordinator();
  second.initialize(context);
  invalidClaim.state.mutationOverride = (name, value) => {
    if (name !== 'claim') return value;
    const operation = parseOperation({ ...value.operation, phase: 'HOLD',
      outcome: { published: null, durable: false, quiescent: false, cleanupComplete: false } }, invalidClaim.modelId);
    return { ...value, operation };
  };
  await expectRejected('STORE_CORRUPT', second.execute(request('CREATE_CANDIDATE', {
    keyId: uuid(101)
  }), context));
  expect(invalidClaim.state.events).not.toContain('material:create');

  const mismatchedClaim = makeFixture();
  const third = mismatchedClaim.coordinator();
  third.initialize(context);
  mismatchedClaim.state.mutationOverride = (name, value) => {
    if (name !== 'claim') return value;
    const requestCopy = { ...value.operation.request, keyId: uuid(102) };
    const operation = parseOperation({ ...value.operation, request: requestCopy }, mismatchedClaim.modelId);
    return { ...value, operation };
  };
  await expectRejected('STORE_CORRUPT', third.execute(request('CREATE_CANDIDATE', {
    keyId: uuid(101)
  }), context));
  expect(mismatchedClaim.state.events).not.toContain('material:create');
});

test('close refuses unsettled calls, then closes once and fences subsequent public work', async () => {
  const fixture = makeFixture();
  const coordinator = fixture.coordinator();
  coordinator.initialize(context);
  let release;
  fixture.state.materialBehavior.createGeneratedKey = () => new Promise(resolve => { release = resolve; });
  const pending = coordinator.execute(request('CREATE_CANDIDATE', { keyId: uuid(101) }), context);
  await expectRejected('UNSETTLED', Promise.resolve().then(() => coordinator.close()));
  release(identify(101));
  await pending;
  expect(coordinator.close()).toBeUndefined();
  expect(coordinator.close()).toBeUndefined();
  expectThrown('CLOSED', () => coordinator.status({}, context));

  const unsettledClose = makeFixture();
  const closeCoordinator = unsettledClose.coordinator();
  closeCoordinator.initialize(context);
  unsettledClose.state.closeReturn = true;
  expectThrown('UNSETTLED', () => closeCoordinator.close());
  expectThrown('UNSETTLED', () => closeCoordinator.close());
});
