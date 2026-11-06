'use strict';

const {
  parseRequest, parseOperation, parseHead, makeReceipt, lifecycleError
} = require('../lib/backup-key-lifecycle-contract');
const {
  uuid, digest, makeFixture, identify, context, request, expectRejected, expectThrown,
  cleanFacts, unsafeFacts, safeFacts, promote, seedDone,
  materialFinishRace, pureFinishRace, leaseFailureRowRace, completedExportDuringDescribe,
  freshCasModelMismatch, claimFailureAndRestartScenario, claimReplayScenario,
  leaseClaimReplayScenario, directPureFinishRaceScenario, freshTerminalLookupScenario,
  pureFinishBoundaryScenario, failurePersistenceScenario, invalidIdentityScenario,
  createModelChangeScenario, exportBoundaryScenario, leaseFinishBoundaryScenario,
  leaseFinishMalformedResultScenario, leaseMissingOrHeldFinishScenarios, leaseDoneRaceScenarios,
  leaseRetryAndCommitThrowScenarios, leaseChangedIdentityScenarios, finishResultValidationScenarios,
  exportClaimReplayScenario
} = require('./helpers/backup-key-lifecycle-coordinator-lease-fixtures');

test('claim failure never invokes a provider and a fresh coordinator cannot adopt persistent INTENT', async () => {
  const result = await claimFailureAndRestartScenario();
  expect(result.claimCode).toBe('C07C_UNSETTLED');
  expect(result.noProviderBeforeClaim).toBe(true);
  expect(result.recoveryRequired).toBe(true);
  expect(result.replayCode).toBe('C07C_RECOVERY_REQUIRED');
  expect(result.providerCalls).toBe(1);
  expect(result.receipt.code).toBe('C07C_DONE');
});

test('a concurrent exact claim replay returns durable DONE or refuses unresolved INTENT without provider adoption', async () => {
  const result = await claimReplayScenario();
  expect(result.replay).toEqual(result.doneFixture.state.operations[0].terminalResult);
  expect(result.doneFixture.state.events).not.toContain('material:create');
  expect(result.intentCode).toBe('C07C_RECOVERY_REQUIRED');
  expect(result.intentFixture.state.events).not.toContain('material:create');
  expect(result.refusalCode).toBe('C07C_PROVIDER_REFUSED');
  expect(result.cleanFixture.state.events).not.toContain('material:create');
});

test('a concurrent exact lease claim replay returns void without a second consumer invocation', async () => {
  const result = await leaseClaimReplayScenario();
  expect(result.result).toBeUndefined();
  expect(result.fixture.state.events.filter(event => event === 'material:borrow')).toHaveLength(result.calls);
});

test('direct pure finish races return the exact committed receipt, and bounded CAS loss leaves a fence', async () => {
  const result = await directPureFinishRaceScenario();
  expect(result.result).toEqual(result.winner);
  expect(result.fixture.state.operations.find(operation => operation.opId === result.cancel.opId).phase).toBe('DONE');
  expect(result.boundedError).toBe('C07C_RECOVERY_REQUIRED');
  expect(result.bounded.state.events.filter(event => event === 'material:create')).toHaveLength(1);
  expect(result.bounded.state.operations[0].phase).toBe('INTENT');
  expect(result.other.status({}, context).recoveryRequired).toBe(true);
});

test('fresh authoritative exact terminal lookup wins a CAS race without applying the model twice', async () => {
  const result = await freshTerminalLookupScenario();
  expect((await result.run)).toEqual(result.fixture.state.operations.at(-1).terminalResult);
  expect(result.fixture.state.head.snapshot.keys[0].reason).toBe('cancelled-pending');
  const conflict = await freshTerminalLookupScenario('conflict');
  await expectRejected('CONFLICT', conflict.run);
});

test('material finish rereads exact DONE, missing, held, and conflicting claimant rows', async () => {
  const done = materialFinishRace('done');
  expect((await done.run).code).toBe('C07C_DONE');
  for (const [mode, code] of [['missing', 'RECOVERY_REQUIRED'], ['HOLD', 'RECOVERY_REQUIRED'],
    ['conflict', 'CONFLICT']]) {
    const attempt = materialFinishRace(mode);
    try { await expectRejected(code, attempt.run); }
    catch (error) { throw new Error(`${mode}: ${error.message}`); }
    expect(attempt.fixture.state.events.filter(event => event === 'material:create')).toHaveLength(1);
  }
});

test('pure finish trusts a freshly persisted exact DONE and refuses a changed in-flight operation row', async () => {
  const done = await pureFinishRace('DONE');
  expect((await done.run).code).toBe('C07C_DONE');
  const held = await pureFinishRace('HOLD');
  await expectRejected('RECOVERY_REQUIRED', held.run);
});

test('fresh CAS refuses unexpected same-revision snapshots and model advancement under an INTENT', async () => {
  const pure = await freshCasModelMismatch('pure');
  await expectRejected('REVISION_MISMATCH', pure.run);
  const pureRevision = await freshCasModelMismatch('pureRevision');
  await expectRejected('REVISION_MISMATCH', pureRevision.run);
  const effect = await freshCasModelMismatch('effectful');
  await expectRejected('STORE_CORRUPT', effect.run);
  const effectRevision = await freshCasModelMismatch('effectfulRevision');
  await expectRejected('STORE_CORRUPT', effectRevision.run);
  expect(effect.fixture.state.operations[0].phase).toBe('INTENT');
  expect(effect.fixture.state.events.filter(event => event === 'material:create')).toHaveLength(1);
});

test('a malformed claim response is corruption and cannot authorize provider work', async () => {
  const fixture = makeFixture();
  const coordinator = fixture.coordinator();
  coordinator.initialize(context);
  fixture.state.mutationOverride = (name, value) => name === 'claim' ? {
    ...value, operation: parseOperation({ ...value.operation, request: {
      ...value.operation.request, keyId: uuid(102)
    } }, fixture.modelId)
  } : value;
  await expectRejected('STORE_CORRUPT', coordinator.execute(request('CREATE_CANDIDATE', {
    keyId: uuid(101)
  }), context));
  expect(fixture.state.events).not.toContain('material:create');
});

test('branded clean refusal persists CLEAN_FAILURE and fixes replay without replacement', async () => {
  const fixture = makeFixture();
  const coordinator = fixture.coordinator();
  coordinator.initialize(context);
  const operation = request('CREATE_CANDIDATE', { keyId: uuid(101) });
  fixture.state.materialBehavior.createGeneratedKey = async () => {
    throw fixture.brandMaterialFailure(new Error('secret provider message'), cleanFacts);
  };
  await expectRejected('PROVIDER_REFUSED', coordinator.execute(operation, context));
  expect(fixture.state.operations[0].phase).toBe('CLEAN_FAILURE');
  expect(fixture.state.operations[0].terminalResult).toMatchObject({ code: 'C07C_PROVIDER_REFUSED',
    identity: null, binding: null });
  await expectRejected('PROVIDER_REFUSED', coordinator.execute(operation, context));
  expect(fixture.state.events.filter(event => event === 'material:create')).toHaveLength(1);
  expect(JSON.stringify(fixture.state.operations)).not.toContain('secret provider message');
});

test('unbranded, malformed, unsafe, and thrown evidence remain persistent HOLD without reading error properties', async () => {
  const unbranded = makeFixture();
  const c1 = unbranded.coordinator();
  c1.initialize(context);
  let propertyReads = 0;
  const hostileError = new Proxy(new Error('private'), {
    get() { propertyReads++; throw new Error('must not inspect'); },
    ownKeys() { propertyReads++; throw new Error('must not inspect'); }
  });
  unbranded.state.materialBehavior.createGeneratedKey = async () => { throw hostileError; };
  await expectRejected('RECOVERY_REQUIRED', c1.execute(request('CREATE_CANDIDATE', {
    keyId: uuid(101)
  }), context));
  expect(propertyReads).toBe(0);
  expect(unbranded.state.operations[0].phase).toBe('HOLD');
  expect(unbranded.state.operations[0].outcome).toEqual({
    published: null, durable: false, quiescent: false, cleanupComplete: false
  });

  const malformed = makeFixture();
  const c2 = malformed.coordinator();
  c2.initialize(context);
  let evidenceGets = 0;
  const badFacts = { published: false, durable: false, quiescent: true };
  Object.defineProperty(badFacts, 'cleanupComplete', { enumerable: true, get() {
    evidenceGets++; throw new Error('private evidence');
  } });
  malformed.state.materialBehavior.createGeneratedKey = async () => {
    throw malformed.brandMaterialFailure(new Error('provider'), badFacts);
  };
  await expectRejected('RECOVERY_REQUIRED', c2.execute(request('CREATE_CANDIDATE', {
    keyId: uuid(102)
  }), context));
  expect(evidenceGets).toBe(0);

  const unsafe = makeFixture();
  const c3 = unsafe.coordinator();
  c3.initialize(context);
  unsafe.state.materialBehavior.createGeneratedKey = async () => {
    throw unsafe.brandMaterialFailure(new Error('provider'), unsafeFacts);
  };
  await expectRejected('RECOVERY_REQUIRED', c3.execute(request('CREATE_CANDIDATE', {
    keyId: uuid(103)
  }), context));
  expect(unsafe.state.operations[0].phase).toBe('HOLD');

  const successThenThrow = makeFixture();
  const c4 = successThenThrow.coordinator();
  c4.initialize(context);
  successThenThrow.state.materialBehavior.createGeneratedKey = async () => {
    throw successThenThrow.brandMaterialFailure(new Error('after success'), safeFacts);
  };
  await expectRejected('RECOVERY_REQUIRED', c4.execute(request('CREATE_CANDIDATE', {
    keyId: uuid(104)
  }), context));
  expect(successThenThrow.state.operations[0].outcome.published).toBeNull();
});

test('create failure persistence preserves a concurrently held or missing claim rather than rewriting it', async () => {
  for (const mode of ['held', 'missing', 'done']) {
    const fixture = makeFixture();
    const coordinator = fixture.coordinator();
    coordinator.initialize(context);
    const operation = request('CREATE_CANDIDATE', { keyId: uuid(105) });
    fixture.state.materialBehavior.createGeneratedKey = async () => {
      const index = fixture.state.operations.findIndex(item => item.opId === operation.opId);
      if (mode === 'missing') fixture.state.operations.splice(index, 1);
      else fixture.state.operations[index] = parseOperation({ ...fixture.state.operations[index], phase: 'HOLD',
        outcome: { published: null, durable: false, quiescent: false, cleanupComplete: false },
        terminalResult: null }, fixture.modelId);
      if (mode === 'done') {
        const snapshot = { schemaVersion: 1, modelId: fixture.modelId, purpose: 'portable-backup',
          revision: 1, runtimeEnabled: false, keys: [{ keyId: uuid(105), fingerprint: digest(105),
            generation: 1, role: 'pending', reason: null }], exports: [] };
        seedDone(fixture.state, operation, snapshot);
      }
      throw new Error('unbranded create failure');
    };
    await expectRejected(mode === 'held' ? 'RECOVERY_REQUIRED' : 'UNSETTLED',
      coordinator.execute(operation, context));
    if (mode === 'held') expect(fixture.state.operations[0].phase).toBe('HOLD');
    if (mode === 'missing') expect(fixture.state.operations).toHaveLength(0);
    if (mode === 'done') expect(fixture.state.operations[0].phase).toBe('DONE');
  }
});

test('invalid provider identity or description metadata holds intent and never publishes or replaces', async () => {
  const createFixture = makeFixture();
  const create = createFixture.coordinator();
  create.initialize(context);
  createFixture.state.materialBehavior.createGeneratedKey = async () => ({ ...identify(101), extra: 'sentinel' });
  await expectRejected('RECOVERY_REQUIRED', create.execute(request('CREATE_CANDIDATE', {
    keyId: uuid(101)
  }), context));
  expect(createFixture.state.operations[0].phase).toBe('HOLD');

  const exportFixture = makeFixture();
  const coordinator = exportFixture.coordinator();
  coordinator.initialize(context);
  await coordinator.execute(request('CREATE_CANDIDATE', { keyId: uuid(101) }), context);
  exportFixture.state.materialBehavior.describeRecovery = async () => ({ modelId: uuid(1), purpose: 'portable-backup' });
  await expectRejected('RECOVERY_REQUIRED', coordinator.execute(request('EXPORT_RECOVERY', {
    keyId: uuid(101), exportId: uuid(1001)
  }, 1), context));
  expect(exportFixture.state.operations[1].phase).toBe('HOLD');
  expect(exportFixture.state.events).not.toContain('store:bindExport');
  expect(exportFixture.state.events).not.toContain('material:publish');
});

test('publication return facts and binding are strict; bad success metadata becomes HOLD after EXPORT_BOUND', async () => {
  const fixture = makeFixture();
  const coordinator = fixture.coordinator();
  coordinator.initialize(context);
  await coordinator.execute(request('CREATE_CANDIDATE', { keyId: uuid(101) }), context);
  fixture.state.materialBehavior.publishRecovery = async binding => ({ binding, published: false, durable: false });
  await expectRejected('RECOVERY_REQUIRED', coordinator.execute(request('EXPORT_RECOVERY', {
    keyId: uuid(101), exportId: uuid(1001)
  }, 1), context));
  expect(fixture.state.operations[1].phase).toBe('HOLD');
  expect(fixture.state.operations[1].binding.exportId).toBe(uuid(1001));
  expect(fixture.state.operations[1].terminalResult).toBeNull();

  const altered = makeFixture();
  const second = altered.coordinator();
  second.initialize(context);
  await second.execute(request('CREATE_CANDIDATE', { keyId: uuid(101) }), context);
  altered.state.materialBehavior.publishRecovery = async binding => ({ binding: { ...binding,
    descriptorSha256: digest(999) }, published: true, durable: true });
  await expectRejected('RECOVERY_REQUIRED', second.execute(request('EXPORT_RECOVERY', {
    keyId: uuid(101), exportId: uuid(1001)
  }, 1), context));
  expect(altered.state.operations[1].phase).toBe('HOLD');
});

test('post-bound branded clean publication refusal keeps exact binding in CLEAN_FAILURE', async () => {
  const fixture = makeFixture();
  const coordinator = fixture.coordinator();
  coordinator.initialize(context);
  await coordinator.execute(request('CREATE_CANDIDATE', { keyId: uuid(101) }), context);
  fixture.state.materialBehavior.publishRecovery = async () => {
    throw fixture.brandMaterialFailure(new Error('private publisher detail'), cleanFacts);
  };
  await expectRejected('PROVIDER_REFUSED', coordinator.execute(request('EXPORT_RECOVERY', {
    keyId: uuid(101), exportId: uuid(1001)
  }, 1), context));
  expect(fixture.state.operations[1].phase).toBe('CLEAN_FAILURE');
  expect(fixture.state.operations[1].binding.exportId).toBe(uuid(1001));
  expect(fixture.state.operations[1].terminalResult.binding).toBeNull();
  expect(JSON.stringify(fixture.state.operations)).not.toContain('private publisher detail');
  await expectRejected('CONFLICT', coordinator.execute(request('EXPORT_RECOVERY', {
    keyId: uuid(101), exportId: uuid(1001)
  }, fixture.state.head.modelRevision, uuid(9501)), context));
});

test('clean describe refusal permanently reserves an export ID before any model binding', async () => {
  const fixture = makeFixture();
  const coordinator = fixture.coordinator();
  coordinator.initialize(context);
  await coordinator.execute(request('CREATE_CANDIDATE', { keyId: uuid(101) }), context);
  fixture.state.materialBehavior.describeRecovery = async () => {
    throw fixture.brandMaterialFailure(new Error('description refusal'), cleanFacts);
  };
  await expectRejected('PROVIDER_REFUSED', coordinator.execute(request('EXPORT_RECOVERY', {
    keyId: uuid(101), exportId: uuid(1001)
  }, 1), context));
  expect(fixture.state.operations[1].phase).toBe('CLEAN_FAILURE');
  expect(fixture.state.head.snapshot.exports).toHaveLength(0);
  await expectRejected('CONFLICT', coordinator.execute(request('EXPORT_RECOVERY', {
    keyId: uuid(101), exportId: uuid(1001)
  }, 1, uuid(9503)), context));
  expect(fixture.state.events).not.toContain('material:publish');
});

test('lease release classifies branded consumer refusal, unknown failures, missing use, and duplicate use safely', async () => {
  const clean = makeFixture();
  const c1 = clean.coordinator();
  c1.initialize(context);
  await promote(c1, 1, 0);
  clean.state.materialBehavior.withKeyMaterial = async (identity, ctx, use) => {
    try { await use(Object.freeze({ fixtureOnly: true })); }
    catch { throw clean.brandMaterialFailure(new Error('private consumer detail'), cleanFacts); }
  };
  await expectRejected('PROVIDER_REFUSED', c1.withMaterial({ opId: uuid(13001),
    expectedRevision: 5, keyId: uuid(101), usage: 'decrypt' }, context, () => { throw new Error('consumer'); }));
  expect(clean.state.operations.at(-1).phase).toBe('CLEAN_FAILURE');
  await expectRejected('PROVIDER_REFUSED', c1.withMaterial({ opId: uuid(13001),
    expectedRevision: 5, keyId: uuid(101), usage: 'decrypt' }, context, () => {}));

  const missingUse = makeFixture();
  const c2 = missingUse.coordinator();
  c2.initialize(context);
  await promote(c2, 1, 0);
  missingUse.state.materialBehavior.withKeyMaterial = async () => undefined;
  await expectRejected('RECOVERY_REQUIRED', c2.withMaterial({ opId: uuid(13002),
    expectedRevision: 5, keyId: uuid(101), usage: 'decrypt' }, context, () => {}));
  expect(missingUse.state.operations.at(-1).phase).toBe('HOLD');

  let failureReads = 0;
  const duplicate = makeFixture({ getMaterialFailure: () => { failureReads++; return cleanFacts; } });
  const c3 = duplicate.coordinator();
  c3.initialize(context);
  await promote(c3, 1, 0);
  duplicate.state.materialBehavior.withKeyMaterial = async (identity, ctx, use) => {
    await use(Object.freeze({ fixtureOnly: true }));
    await use(Object.freeze({ fixtureOnly: true }));
  };
  await expectRejected('RECOVERY_REQUIRED', c3.withMaterial({ opId: uuid(13003),
    expectedRevision: 5, keyId: uuid(101), usage: 'decrypt' }, context, () => {}));
  expect(duplicate.state.operations.at(-1).phase).toBe('HOLD');
  expect(failureReads).toBe(0);

  const safeError = makeFixture();
  const c4 = safeError.coordinator();
  c4.initialize(context);
  await promote(c4, 1, 0);
  safeError.state.materialBehavior.withKeyMaterial = async () => {
    throw safeError.brandMaterialFailure(new Error('success-shaped throw'), safeFacts);
  };
  await expectRejected('RECOVERY_REQUIRED', c4.withMaterial({ opId: uuid(13004),
    expectedRevision: 5, keyId: uuid(101), usage: 'decrypt' }, context, () => {}));
  expect(safeError.state.operations.at(-1).phase).toBe('HOLD');

  const getterFailure = makeFixture({ getMaterialFailure() { throw new Error('failure getter'); } });
  const c5 = getterFailure.coordinator();
  c5.initialize(context);
  await promote(c5, 1, 0);
  getterFailure.state.materialBehavior.withKeyMaterial = async () => { throw new Error('raw borrow failure'); };
  await expectRejected('RECOVERY_REQUIRED', c5.withMaterial({ opId: uuid(13005),
    expectedRevision: 5, keyId: uuid(101), usage: 'decrypt' }, context, () => {}));
  expect(getterFailure.state.operations.at(-1).outcome.published).toBeNull();
});

test('lease completion refuses a changed public identity even when the key still has an allowed role', async () => {
  const fixture = makeFixture();
  const coordinator = fixture.coordinator();
  coordinator.initialize(context);
  await promote(coordinator, 1, 0);
  let release;
  const blocked = new Promise(resolve => { release = resolve; });
  fixture.state.materialBehavior.withKeyMaterial = async (identity, ctx, use) => {
    await blocked;
    await use(Object.freeze({ fixtureOnly: true }));
  };
  const lease = coordinator.withMaterial({ opId: uuid(13006), expectedRevision: 5,
    keyId: uuid(101), usage: 'decrypt' }, context, () => {});
  await Promise.resolve();
  const snapshot = JSON.parse(JSON.stringify(fixture.state.head.snapshot));
  snapshot.keys[0].fingerprint = digest(999);
  snapshot.exports[0].fingerprint = digest(999);
  fixture.state.head = parseHead({ ...fixture.state.head, snapshot }, fixture.modelId);
  release();
  await expectRejected('RECOVERY_REQUIRED', lease);
  expect(fixture.state.operations.at(-1).phase).toBe('HOLD');
  expect(fixture.state.operations.at(-1).terminalResult).toBeNull();
});

test('lease mutation result admission quarantines a malformed settled provider reply', async () => {
  const malformed = await leaseFinishMalformedResultScenario();
  await expectRejected('STORE_CORRUPT', malformed.run);
  expect(malformed.fixture.state.operations.at(-1).phase).toBe('DONE');
  await expectRejected('UNSETTLED', malformed.coordinator.withMaterial(malformed.lease,
    context, () => {}));
  const invalidHead = await leaseFinishBoundaryScenario('malformed-head');
  await expectRejected('STORE_CORRUPT', invalidHead.run);
  const exhausted = await leaseFinishBoundaryScenario('retry');
  await expectRejected('RECOVERY_REQUIRED', exhausted.run);
  expect(exhausted.fixture.state.operations.at(-1).phase).toBe('INTENT');
});

test('pure finish rejects malformed mutation results and reports bounded CAS loss distinctly', async () => {
  const malformed = await pureFinishBoundaryScenario('malformed-result');
  await expectRejected('STORE_CORRUPT', malformed.run);
  expect(malformed.fixture.state.operations.at(-1).phase).toBe('DONE');
  const exhausted = await pureFinishBoundaryScenario('bounded-conflict');
  await expectRejected('CONFLICT', exhausted.run);
  expect(exhausted.fixture.state.events.filter(event => event === 'material:create')).toHaveLength(1);
});

test('provider-failure persistence fixes uncertain writes, malformed replies, evidence mismatches, and bounded CAS loss', async () => {
  const cases = [
    ['store-failure', 'UNSETTLED', 'INTENT'], ['malformed-result', 'STORE_CORRUPT', 'HOLD'],
    ['wrong-evidence', 'STORE_CORRUPT', 'CLEAN_FAILURE'],
    ['bounded-conflict', 'RECOVERY_REQUIRED', 'INTENT'], ['getter-failure', 'RECOVERY_REQUIRED', 'HOLD']
  ];
  for (const [mode, code, phase] of cases) {
    const scenario = await failurePersistenceScenario(mode);
    await expectRejected(code, scenario.run);
    expect(scenario.fixture.state.operations[0].phase).toBe(phase);
    expect(scenario.fixture.state.events.filter(event => event === 'material:create')).toHaveLength(1);
  }
});

test('create and export boundaries keep persistent fences when authoritative state changes', async () => {
  const invalid = await invalidIdentityScenario();
  await expectRejected('RECOVERY_REQUIRED', invalid.run);
  expect(invalid.fixture.state.operations[0].phase).toBe('HOLD');
  const changedCreate = await createModelChangeScenario();
  await expectRejected('UNSETTLED', changedCreate.run);
  expect(changedCreate.fixture.state.operations[0].phase).toBe('INTENT');

  const cases = [
    ['binding-mismatch', 'RECOVERY_REQUIRED', 'HOLD', false, false],
    ['pre-bind-change', 'STORE_CORRUPT', 'INTENT', false, false],
    ['bind-result', 'STORE_CORRUPT', 'EXPORT_BOUND', true, false],
    ['bind-malformed', 'STORE_CORRUPT', 'EXPORT_BOUND', true, false],
    ['bind-retry', 'RECOVERY_REQUIRED', 'INTENT', false, false],
    ['publish-change', 'UNSETTLED', 'EXPORT_BOUND', true, true]
  ];
  for (const [mode, code, phase, bound, published] of cases) {
    const scenario = await exportBoundaryScenario(mode);
    await expectRejected(code, scenario.run);
    expect(scenario.fixture.state.operations.at(-1).phase).toBe(phase);
    expect(scenario.fixture.state.events.includes('store:bindExport')).toBe(bound);
    expect(scenario.fixture.state.events.includes('material:publish')).toBe(published);
  }
});

test('an exact export claim completed concurrently replays without repeating describe or publication', async () => {
  const replay = await exportClaimReplayScenario();
  expect((await replay.run).code).toBe('C07C_DONE');
  expect(replay.fixture.state.events).not.toContain('material:describe');
  expect(replay.fixture.state.events).not.toContain('material:publish');
});

test('lease refusal persistence respects concurrent HOLD, DONE, missing, and altered operation rows', async () => {
  for (const [mode, code] of [['hold', 'RECOVERY_REQUIRED'], ['done', 'UNSETTLED'],
    ['missing', 'UNSETTLED'], ['altered', 'UNSETTLED']]) {
    const result = await leaseFailureRowRace(mode);
    await expectRejected(code, result.run);
  }
});

test('lease completion consumes authoritative DONE replay and avoids repeating material work', async () => {
  const { first, replay } = await leaseDoneRaceScenarios();
  expect(await first.run).toBeUndefined();
  expect(first.fixture.state.operations.find(item => item.opId === first.lease.opId).phase).toBe('DONE');
  expect(await replay.run).toBeUndefined();
});

test('lease finish refuses missing or newly held operation rows after provider settlement', async () => {
  for (const scenario of await leaseMissingOrHeldFinishScenarios()) {
    await expectRejected(scenario.mode === 'missing' ? 'UNSETTLED' : 'RECOVERY_REQUIRED', scenario.run);
  }
});

test('lease CAS retries a real store revision conflict and quarantines commit-then-throw', async () => {
  const { retryResult, commitResult } = await leaseRetryAndCommitThrowScenarios();
  expect(await retryResult.run).toBeUndefined();
  expect(retryResult.fixture.state.operations.at(-1).phase).toBe('DONE');
  await expectRejected('UNSETTLED', commitResult.run);
  expect(commitResult.fixture.state.operations.at(-1).phase).toBe('DONE');
  await expect(commitResult.fixture.coordinator().withMaterial(commitResult.lease, context,
    () => { throw new Error('replay consumer'); })).resolves.toBeUndefined();
});

test('lease hold write CAS retry retains the branded refusal without re-running the consumer', async () => {
  const fixture = makeFixture();
  const coordinator = fixture.coordinator();
  coordinator.initialize(context);
  await promote(coordinator, 1, 0);
  fixture.state.faults.beforeHold = state => {
    state.head = parseHead({ ...state.head, storeRevision: state.head.storeRevision + 1 }, state.modelId);
    throw lifecycleError('REVISION_MISMATCH');
  };
  fixture.state.materialBehavior.withKeyMaterial = async (identity, ctx, use) => {
    try { await use(Object.freeze({ fixtureOnly: true })); }
    catch { throw fixture.brandMaterialFailure(new Error('settled consumer refusal'), cleanFacts); }
  };
  await expectRejected('PROVIDER_REFUSED', coordinator.withMaterial({ opId: uuid(13113),
    expectedRevision: 5, keyId: uuid(101), usage: 'decrypt' }, context, () => { throw new Error('consumer'); }));
  expect(fixture.state.operations.at(-1).phase).toBe('CLEAN_FAILURE');
});

test('lease hold persistence validates returned evidence and stops after bounded CAS loss', async () => {
  const malformed = makeFixture();
  const c1 = malformed.coordinator();
  c1.initialize(context);
  await promote(c1, 1, 0);
  malformed.state.materialBehavior.withKeyMaterial = () => {
    throw malformed.brandMaterialFailure(new Error('clean refusal'), cleanFacts);
  };
  malformed.state.mutationOverride = (name, value) => {
    if (name !== 'hold') return value;
    const operation = parseOperation({ ...value.operation, phase: 'HOLD', outcome: unsafeFacts,
      terminalResult: null }, malformed.modelId);
    return { ...value, operation };
  };
  await expectRejected('STORE_CORRUPT', c1.withMaterial({ opId: uuid(13130),
    expectedRevision: 5, keyId: uuid(101), usage: 'decrypt' }, context, () => {}));

  const bounded = makeFixture();
  const c2 = bounded.coordinator();
  c2.initialize(context);
  await promote(c2, 1, 0);
  const repeatHoldConflict = state => {
    state.head = parseHead({ ...state.head, storeRevision: state.head.storeRevision + 1 }, state.modelId);
    state.faults.beforeHold = repeatHoldConflict;
    throw lifecycleError('REVISION_MISMATCH');
  };
  bounded.state.faults.beforeHold = repeatHoldConflict;
  bounded.state.materialBehavior.withKeyMaterial = () => {
    throw bounded.brandMaterialFailure(new Error('clean refusal'), cleanFacts);
  };
  await expectRejected('RECOVERY_REQUIRED', c2.withMaterial({ opId: uuid(13131),
    expectedRevision: 5, keyId: uuid(101), usage: 'decrypt' }, context, () => {}));
  expect(bounded.state.operations.at(-1).phase).toBe('INTENT');
});

test('synchronous lease-provider throw and finish result mismatch are fixed and fenced', async () => {
  const synchronous = makeFixture();
  const first = synchronous.coordinator();
  first.initialize(context);
  await promote(first, 1, 0);
  synchronous.state.materialBehavior.withKeyMaterial = () => {
    throw synchronous.brandMaterialFailure(new Error('private sync failure'), cleanFacts);
  };
  await expectRejected('PROVIDER_REFUSED', first.withMaterial({ opId: uuid(13132),
    expectedRevision: 5, keyId: uuid(101), usage: 'decrypt' }, context, () => {}));

  const mismatched = makeFixture();
  const second = mismatched.coordinator();
  second.initialize(context);
  await promote(second, 1, 0);
  mismatched.state.mutationOverride = (name, value) => {
    if (name !== 'finish') return value;
    const requestCopy = { ...value.operation.request, keyId: uuid(102) };
    const wrong = parseOperation({ ...value.operation, request: {
      ...requestCopy
    }, terminalResult: { ...value.operation.terminalResult, identity: {
      ...value.operation.terminalResult.identity, keyId: uuid(102), fingerprint: digest(102)
    } } }, mismatched.modelId);
    return { ...value, operation: wrong };
  };
  await expectRejected('STORE_CORRUPT', second.withMaterial({ opId: uuid(13133),
    expectedRevision: 5, keyId: uuid(101), usage: 'decrypt' }, context, () => {}));
});

test('lease hold write failure and malformed evidence results preserve only the prior durable fence', async () => {
  const unsettled = makeFixture();
  const c1 = unsettled.coordinator();
  c1.initialize(context);
  await promote(c1, 1, 0);
  unsettled.state.materialBehavior.withKeyMaterial = async () => { throw new Error('unbranded'); };
  unsettled.state.faults.afterHold = () => { throw lifecycleError('UNSETTLED'); };
  await expectRejected('UNSETTLED', c1.withMaterial({ opId: uuid(13120), expectedRevision: 5,
    keyId: uuid(101), usage: 'decrypt' }, context, () => {}));
  expect(unsettled.state.operations.at(-1).phase).toBe('HOLD');

  const malformed = makeFixture();
  const c2 = malformed.coordinator();
  c2.initialize(context);
  await promote(c2, 1, 0);
  malformed.state.materialBehavior.withKeyMaterial = async () => { throw new Error('unbranded'); };
  malformed.state.mutationOverride = (name, value) => name === 'hold' ? { ...value, changed: 'no' } : value;
  await expectRejected('STORE_CORRUPT', c2.withMaterial({ opId: uuid(13121), expectedRevision: 5,
    keyId: uuid(101), usage: 'decrypt' }, context, () => {}));
});

test('lease finish rereads and preserves intervening model state and retains a fence if the identity changes', async () => {
  const { preserved, changed, refusalCode, opId } = await leaseChangedIdentityScenarios();
  expect(preserved.created.modelRevision).toBe(6);
  expect(preserved.status.head.snapshot.keys.map(key => key.role)).toEqual(['active', 'pending']);
  expect(preserved.fixture.state.operations.find(operation => operation.opId === preserved.opId).phase)
    .toBe('DONE');
  expect(refusalCode).toBe('C07C_RECOVERY_REQUIRED');
  expect(changed.state.operations.find(operation => operation.opId === opId).phase).toBe('HOLD');
});

test('create finish commit-then-throw is quarantined and a fresh coordinator proves exact DONE replay', async () => {
  const fixture = makeFixture();
  const coordinator = fixture.coordinator();
  coordinator.initialize(context);
  const operation = request('CREATE_CANDIDATE', { keyId: uuid(101) });
  fixture.state.faults.afterFinish = () => { throw lifecycleError('UNSETTLED'); };
  await expectRejected('UNSETTLED', coordinator.execute(operation, context));
  expect(fixture.state.operations[0].phase).toBe('DONE');
  expectThrown('UNSETTLED', () => coordinator.status({}, context));
  const providerCalls = fixture.state.events.filter(event => event === 'material:create').length;
  const restarted = fixture.coordinator();
  const exact = await restarted.execute(operation, context);
  expect(exact).toEqual(fixture.state.operations[0].terminalResult);
  expect(fixture.state.events.filter(event => event === 'material:create')).toHaveLength(providerCalls);
});

test('final finish independently validates terminal operation and head values', async () => {
  const { altered, badHead } = await finishResultValidationScenarios();
  await expectRejected('STORE_CORRUPT', altered.run);
  await expectRejected('STORE_CORRUPT', badHead.run);
});

test('claim and bind commit-then-throw never permit later provider effects or republication', async () => {
  const claimed = makeFixture();
  const first = claimed.coordinator();
  first.initialize(context);
  claimed.state.faults.afterClaim = () => { throw lifecycleError('UNSETTLED'); };
  await expectRejected('UNSETTLED', first.execute(request('CREATE_CANDIDATE', { keyId: uuid(101) }), context));
  expect(claimed.state.operations[0].phase).toBe('INTENT');
  expect(claimed.state.events).not.toContain('material:create');

  const bound = makeFixture();
  const coordinator = bound.coordinator();
  coordinator.initialize(context);
  await coordinator.execute(request('CREATE_CANDIDATE', { keyId: uuid(101) }), context);
  bound.state.faults.afterBindExport = () => { throw lifecycleError('UNSETTLED'); };
  await expectRejected('UNSETTLED', coordinator.execute(request('EXPORT_RECOVERY', {
    keyId: uuid(101), exportId: uuid(1001)
  }, 1), context));
  expect(bound.state.operations[1].phase).toBe('EXPORT_BOUND');
  expect(bound.state.events).not.toContain('material:publish');
  await expectRejected('RECOVERY_REQUIRED', bound.coordinator().execute(request('EXPORT_RECOVERY', {
    keyId: uuid(101), exportId: uuid(1001)
  }, 1, bound.state.operations[1].opId), context));
  expect(bound.state.events).not.toContain('material:publish');
});

test('export binding authority, CAS retry, replay, and bounded CAS loss preserve the publication fence', async () => {
  const retry = makeFixture();
  const coordinator = retry.coordinator();
  coordinator.initialize(context);
  await coordinator.execute(request('CREATE_CANDIDATE', { keyId: uuid(101) }), context);
  retry.state.faults.beforeBindExport = state => {
    state.head = parseHead({ ...state.head, storeRevision: state.head.storeRevision + 1 }, state.modelId);
    throw lifecycleError('REVISION_MISMATCH');
  };
  const exported = await coordinator.execute(request('EXPORT_RECOVERY', {
    keyId: uuid(101), exportId: uuid(1001)
  }, 1), context);
  expect(exported.code).toBe('C07C_DONE');
  expect(retry.state.events.filter(event => event === 'material:describe')).toHaveLength(1);
  expect(retry.state.events.filter(event => event === 'material:publish')).toHaveLength(1);

  const noChange = makeFixture();
  const c2 = noChange.coordinator();
  c2.initialize(context);
  await c2.execute(request('CREATE_CANDIDATE', { keyId: uuid(101) }), context);
  noChange.state.mutationOverride = (name, value) => name === 'bindExport' ? { ...value, changed: false } : value;
  await expectRejected('RECOVERY_REQUIRED', c2.execute(request('EXPORT_RECOVERY', {
    keyId: uuid(101), exportId: uuid(1001)
  }, 1), context));
  expect(noChange.state.operations[1].phase).toBe('EXPORT_BOUND');
  expect(noChange.state.events).not.toContain('material:publish');

  const auth = makeFixture({ modelAuthority: (ctx, action) => action !== 'BEGIN_EXPORT' });
  const c3 = auth.coordinator();
  c3.initialize(context);
  await c3.execute(request('CREATE_CANDIDATE', { keyId: uuid(101) }), context);
  await expectRejected('RECOVERY_REQUIRED', c3.execute(request('EXPORT_RECOVERY', {
    keyId: uuid(101), exportId: uuid(1001)
  }, 1), context));
  expect(auth.state.operations[1].phase).toBe('HOLD');
  expect(auth.state.events).not.toContain('store:bindExport');
  expect(auth.state.events).not.toContain('material:publish');
});

test('an already-DONE export observed after describe is never adopted for a new publication call', async () => {
  const result = await completedExportDuringDescribe();
  await expectRejected('RECOVERY_REQUIRED', result.run);
  expect(result.fixture.state.events).not.toContain('material:publish');
});

test('actual store-revision mismatches retry only while operation phase and model snapshot remain unchanged', async () => {
  const fixture = makeFixture();
  const coordinator = fixture.coordinator();
  coordinator.initialize(context);
  fixture.state.faults.beforeFinish = state => {
    state.head = parseHead({ ...state.head, storeRevision: state.head.storeRevision + 1 }, state.modelId);
    throw lifecycleError('REVISION_MISMATCH');
  };
  const operation = request('CREATE_CANDIDATE', { keyId: uuid(101) });
  const receipt = await coordinator.execute(operation, context);
  expect(receipt.code).toBe('C07C_DONE');
  expect(fixture.state.events.filter(event => event === 'material:create')).toHaveLength(1);

  const held = makeFixture({ materialBehavior: {
    createGeneratedKey: async () => { throw new Error('unbranded'); }
  } });
  const second = held.coordinator();
  second.initialize(context);
  held.state.faults.beforeHold = state => {
    state.head = parseHead({ ...state.head, storeRevision: state.head.storeRevision + 1 }, state.modelId);
    throw lifecycleError('REVISION_MISMATCH');
  };
  await expectRejected('RECOVERY_REQUIRED', second.execute(request('CREATE_CANDIDATE', {
    keyId: uuid(102)
  }), context));
  expect(held.state.operations[0].phase).toBe('HOLD');
});

test('malformed store state and unbranded store failures become fixed corruption/unavailable errors', () => {
  const corrupt = makeFixture();
  const coordinator = corrupt.coordinator();
  coordinator.initialize(context);
  corrupt.state.head = Object.freeze({ ...corrupt.state.head, modelId: uuid(2) });
  expectThrown('STORE_CORRUPT', () => coordinator.status({}, context));
  expectThrown('UNSETTLED', () => coordinator.status({}, context));

  const unavailable = makeFixture();
  const status = unavailable.coordinator();
  status.initialize(context);
  let propertyReads = 0;
  const error = new Proxy(new Error('db-private'), { get() { propertyReads++; throw new Error('no read'); } });
  unavailable.state.faults.beforeRead = () => { throw error; };
  expectThrown('STORE_UNAVAILABLE', () => status.status({}, context));
  expect(propertyReads).toBe(0);
  expectThrown('UNSETTLED', () => status.status({}, context));
});

test('close failure is fixed and a second close cannot certify unsettled connection state', () => {
  const fixture = makeFixture();
  const coordinator = fixture.coordinator();
  coordinator.initialize(context);
  fixture.state.faults.beforeClose = () => { throw new Error('private close'); };
  expectThrown('UNSETTLED', () => coordinator.close());
  expectThrown('UNSETTLED', () => coordinator.close());
});
