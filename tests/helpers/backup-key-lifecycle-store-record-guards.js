'use strict';

const records = require('../../lib/backup-key-lifecycle-store-records');
const { makeReceipt } = require('../../lib/backup-key-lifecycle-contract');
const modelFixtures = require('./backup-key-lifecycle-model-fixtures');

const { PURPOSE, uuid, digest, createFixture, register, beginExport, currentBinding,
  publish, acknowledge, activate } = modelFixtures;

function snapshotFor(model, state) { return model.projectPublic(state).snapshot; }

function createTransitionGuards(expectCode) {
  const empty = createFixture();
  const request = { opId: uuid(51001), expectedRevision: 0, type: 'CREATE_CANDIDATE', keyId: uuid(101) };
  const emptySnapshot = snapshotFor(empty.model, empty.state);
  const candidateState = register(empty.model, empty.state, 1);
  const candidateSnapshot = snapshotFor(empty.model, candidateState);
  expectCode(() => records.assertTransition(emptySnapshot, request, emptySnapshot, 'create'), 'REVISION_MISMATCH');
  expectCode(() => records.assertTransition(emptySnapshot, request,
    { ...emptySnapshot, revision: 1 }, 'create'), 'INVALID_TRANSITION');
  expectCode(() => records.assertTransition(emptySnapshot, { ...request, keyId: uuid(102) },
    candidateSnapshot, 'create'), 'INVALID_TRANSITION');
  const cancelled = { schemaVersion: 1, modelId: empty.modelId, purpose: PURPOSE, revision: 1,
    runtimeEnabled: false, keys: [{ keyId: uuid(101), fingerprint: digest(101), generation: 1,
      role: 'retired', reason: 'cancelled-pending' }], exports: [] };
  expectCode(() => records.assertTransition(emptySnapshot, request, cancelled, 'create'), 'INVALID_TRANSITION');

  const active = modelFixtures.makeActiveModel();
  const activeSnapshot = snapshotFor(active.model, active.state);
  const nextCandidate = register(active.model, active.state, 2);
  const nextSnapshot = snapshotFor(active.model, nextCandidate);
  const secondRequest = { opId: uuid(51002), expectedRevision: active.state.revision,
    type: 'CREATE_CANDIDATE', keyId: uuid(102) };
  const changedKey = { ...nextSnapshot, keys: nextSnapshot.keys.map(key => key.keyId === uuid(101)
    ? { ...key, role: 'decrypt-only' } : key) };
  expectCode(() => records.assertTransition(activeSnapshot, secondRequest, changedKey, 'create'), 'INVALID_TRANSITION');
  const changedExport = { ...nextSnapshot, exports: nextSnapshot.exports.map(item => ({
    ...item, descriptorSha256: digest(99999)
  })) };
  expectCode(() => records.assertTransition(activeSnapshot, secondRequest, changedExport, 'create'),
    'INVALID_TRANSITION');
}

function exportTransitionGuards(expectCode) {
  const fixture = createFixture();
  const pending = register(fixture.model, fixture.state, 1);
  const before = snapshotFor(fixture.model, pending);
  const request = { opId: uuid(52001), expectedRevision: pending.revision, type: 'EXPORT_RECOVERY',
    keyId: uuid(101), exportId: uuid(1001) };
  const firstBegin = beginExport(fixture.model, pending, 1, 1);
  const firstSnapshot = snapshotFor(fixture.model, firstBegin);
  const firstBinding = currentBinding(firstBegin, uuid(1001));
  expectCode(() => records.assertTransition(before, request, { ...before, revision: before.revision + 1 }, 'begin'),
    'INVALID_TRANSITION');
  const secondBegin = beginExport(fixture.model, pending, 1, 2);
  expectCode(() => records.assertTransition(before, request, snapshotFor(fixture.model, secondBegin), 'begin',
    currentBinding(secondBegin, uuid(1002))), 'INVALID_TRANSITION');
  expectCode(() => records.assertTransition(before, request, firstSnapshot, 'begin',
    { ...firstBinding, descriptorSha256: digest(55555) }), 'INVALID_TRANSITION');

  const duplicateBaseState = beginExport(fixture.model, pending, 1, 1);
  const duplicateBase = snapshotFor(fixture.model, duplicateBaseState);
  const originalItem = duplicateBase.exports[0];
  const duplicateItem = { ...originalItem, exportGeneration: 2, descriptorVersion: 2,
    descriptorSha256: digest(55557) };
  const duplicateRequest = { ...request, expectedRevision: duplicateBase.revision };
  const duplicateBinding = { modelId: duplicateItem.modelId, purpose: duplicateItem.purpose,
    keyId: duplicateItem.keyId, fingerprint: duplicateItem.fingerprint, keyGeneration: duplicateItem.keyGeneration,
    exportId: duplicateItem.exportId, exportGeneration: duplicateItem.exportGeneration,
    descriptorVersion: duplicateItem.descriptorVersion, descriptorSha256: duplicateItem.descriptorSha256 };
  expectCode(() => records.assertTransition(duplicateBase, duplicateRequest,
    { ...duplicateBase, revision: duplicateBase.revision + 1, exports: [...duplicateBase.exports, duplicateItem] },
    'begin', duplicateBinding), 'CONFLICT');

  const firstPublished = publish(fixture.model, firstBegin, 1);
  const secondState = beginExport(fixture.model, firstPublished, 1, 2);
  const secondPublished = publish(fixture.model, secondState, 2);
  const secondRequest = { opId: uuid(52002), expectedRevision: secondState.revision,
    type: 'EXPORT_RECOVERY', keyId: uuid(101), exportId: uuid(1002) };
  const alteredPrior = JSON.parse(JSON.stringify(snapshotFor(fixture.model, secondPublished)));
  alteredPrior.exports[0].descriptorSha256 = digest(55556);
  expectCode(() => records.assertTransition(snapshotFor(fixture.model, secondState), secondRequest,
    alteredPrior, 'publish', currentBinding(secondState, uuid(1002))), 'INVALID_TRANSITION');
  expectCode(() => records.assertTransition(snapshotFor(fixture.model, secondState), secondRequest,
    snapshotFor(fixture.model, secondState), 'publish', currentBinding(secondState, uuid(1002))),
  'REVISION_MISMATCH');

  const ackRequest = { opId: uuid(52003), expectedRevision: firstBegin.revision, type: 'ACK_EXPORT',
    binding: { ...firstBinding, exportId: uuid(1099) } };
  expectCode(() => records.assertTransition(firstSnapshot, ackRequest,
    { ...firstSnapshot, revision: firstSnapshot.revision + 1 }, 'pure'), 'INVALID_TRANSITION');
}

function pureTransitionGuards(expectCode) {
  const active = modelFixtures.makeActiveModel();
  const current = snapshotFor(active.model, active.state);
  const nextRevision = { ...current, revision: current.revision + 1 };
  expectCode(() => records.assertTransition(current,
    { type: 'ACTIVATE_CANDIDATE', keyId: uuid(101) }, nextRevision, 'pure'), 'INVALID_TRANSITION');
  expectCode(() => records.assertTransition(current, { type: 'LEASE_DECRYPT', keyId: uuid(101) },
    nextRevision, 'unchanged'), 'INVALID_TRANSITION');
  const pending = register(active.model, active.state, 2);
  const exportState = beginExport(active.model, pending, 2, 2);
  const published = publish(active.model, exportState, 2);
  const acked = acknowledge(active.model, published, 2);
  const activated = activate(active.model, acked, 2);
  const source = snapshotFor(active.model, acked);
  const request = { type: 'ACTIVATE_CANDIDATE', keyId: uuid(102) };
  const altered = JSON.parse(JSON.stringify(snapshotFor(active.model, activated)));
  altered.keys[0].reason = 'reported-lost';
  expectCode(() => records.assertTransition(source, request, altered, 'pure'), 'INVALID_TRANSITION');
  const changedExports = JSON.parse(JSON.stringify(snapshotFor(active.model, activated)));
  changedExports.exports[0].descriptorSha256 = digest(123457);
  expectCode(() => records.assertTransition(source, request, changedExports, 'pure'), 'INVALID_TRANSITION');

  const cancelled = active.model.transition(pending, { type: 'CANCEL_CANDIDATE',
    expectedRevision: pending.revision, keyId: uuid(102) }).state;
  const lostRequest = { type: 'REPORT_LOST', keyId: uuid(102) };
  const lost = { ...snapshotFor(active.model, cancelled), revision: cancelled.revision + 1,
    keys: snapshotFor(active.model, cancelled).keys.map(key => key.keyId === uuid(102)
      ? { ...key, reason: 'reported-lost' } : key) };
  expectCode(() => records.assertTransition(snapshotFor(active.model, cancelled), lostRequest, lost, 'pure'),
    'INVALID_TRANSITION');
}

function remainingShapeGuards(expectCode) {
  const fixture = createFixture();
  const pending = register(fixture.model, fixture.state, 1);
  const before = snapshotFor(fixture.model, pending);
  const exportRequest = { opId: uuid(54001), expectedRevision: before.revision,
    type: 'EXPORT_RECOVERY', keyId: uuid(101), exportId: uuid(1001) };
  expectCode(() => records.assertTransition(before, exportRequest,
    { ...before, revision: before.revision + 1 }, 'begin'), 'INVALID_TRANSITION');

  const begin = beginExport(fixture.model, pending, 1, 1);
  const binding = currentBinding(begin, uuid(1001));
  const begun = snapshotFor(fixture.model, begin);
  expectCode(() => records.assertTransition(begun, exportRequest,
    { ...begun, revision: begun.revision + 1, exports: [] }, 'publish', binding), 'INVALID_TRANSITION');

  const active = modelFixtures.makeActiveModel();
  const current = snapshotFor(active.model, active.state);
  const pendingAgain = register(active.model, active.state, 2);
  const cancelledState = active.model.transition(pendingAgain, { type: 'CANCEL_CANDIDATE',
    expectedRevision: pendingAgain.revision, keyId: uuid(102) }).state;
  const cancelRequest = { type: 'CANCEL_CANDIDATE', keyId: uuid(102) };
  const cancelled = JSON.parse(JSON.stringify(snapshotFor(active.model, cancelledState)));
  cancelled.keys[1].fingerprint = digest(123456);
  expectCode(() => records.assertTransition(snapshotFor(active.model, pendingAgain), cancelRequest,
    cancelled, 'pure'), 'INVALID_TRANSITION');
  const changedExportCount = { ...snapshotFor(active.model, cancelledState), exports: [] };
  expectCode(() => records.assertTransition(snapshotFor(active.model, pendingAgain), cancelRequest,
    changedExportCount, 'pure'), 'INVALID_TRANSITION');
  const changedOtherKey = JSON.parse(JSON.stringify(snapshotFor(active.model, cancelledState)));
  changedOtherKey.keys[0].role = 'decrypt-only';
  expectCode(() => records.assertTransition(snapshotFor(active.model, pendingAgain), cancelRequest,
    changedOtherKey, 'pure'), 'INVALID_TRANSITION');
  const expectedRoleMismatch = { ...current, revision: current.revision + 1,
    keys: current.keys.map(key => ({ ...key, role: 'retired', reason: 'cancelled-pending' })) };
  expectCode(() => records.assertTransition(current, { type: 'CANCEL_CANDIDATE', keyId: uuid(101) },
    expectedRoleMismatch, 'pure'), 'INVALID_TRANSITION');
}

function completedActiveHistory() {
  const fixture = createFixture();
  let state = fixture.state;
  const createRequest = { opId: uuid(53001), expectedRevision: 0, type: 'CREATE_CANDIDATE', keyId: uuid(101) };
  state = register(fixture.model, state, 1);
  const createSnapshot = snapshotFor(fixture.model, state);
  const createOperation = records.makeOperation(createRequest, 'DONE', fixture.modelId, {
    terminalResult: makeReceipt(createRequest, createSnapshot, 'C07C_DONE')
  });
  const exportRequest = { opId: uuid(53002), expectedRevision: state.revision, type: 'EXPORT_RECOVERY',
    keyId: uuid(101), exportId: uuid(1001) };
  state = beginExport(fixture.model, state, 1, 1);
  const binding = currentBinding(state, uuid(1001));
  state = publish(fixture.model, state, 1);
  const exportedSnapshot = snapshotFor(fixture.model, state);
  const exportOperation = records.makeOperation(exportRequest, 'DONE', fixture.modelId, {
    binding, terminalResult: makeReceipt(exportRequest, exportedSnapshot, 'C07C_DONE')
  });
  const ackRequest = { opId: uuid(53003), expectedRevision: state.revision, type: 'ACK_EXPORT', binding };
  state = acknowledge(fixture.model, state, 1);
  const ackOperation = records.makeOperation(ackRequest, 'DONE', fixture.modelId, {
    terminalResult: makeReceipt(ackRequest, snapshotFor(fixture.model, state), 'C07C_DONE')
  });
  const activateRequest = { opId: uuid(53004), expectedRevision: state.revision,
    type: 'ACTIVATE_CANDIDATE', keyId: uuid(101) };
  state = activate(fixture.model, state, 1);
  const activateOperation = records.makeOperation(activateRequest, 'DONE', fixture.modelId, {
    terminalResult: makeReceipt(activateRequest, snapshotFor(fixture.model, state), 'C07C_DONE')
  });
  const snapshot = snapshotFor(fixture.model, state);
  const head = records.makeHead(snapshot, 7, fixture.modelId);
  return { model: fixture.model, state, snapshot, head,
    operations: [createOperation, exportOperation, ackOperation, activateOperation] };
}

function completedRotatedHistory() {
  const history = completedActiveHistory();
  const model = history.model;
  let state = history.state;
  const createRequest = { opId: uuid(53501), expectedRevision: state.revision,
    type: 'CREATE_CANDIDATE', keyId: uuid(102) };
  state = register(model, state, 2);
  const candidateSnapshot = snapshotFor(model, state);
  const createOperation = records.makeOperation(createRequest, 'DONE', history.head.modelId, {
    terminalResult: makeReceipt(createRequest, candidateSnapshot, 'C07C_DONE')
  });
  const exportRequest = { opId: uuid(53502), expectedRevision: state.revision,
    type: 'EXPORT_RECOVERY', keyId: uuid(102), exportId: uuid(1002) };
  state = beginExport(model, state, 2, 2);
  const binding = currentBinding(state, uuid(1002));
  state = publish(model, state, 2);
  const publishedSnapshot = snapshotFor(model, state);
  const exportOperation = records.makeOperation(exportRequest, 'DONE', history.head.modelId, {
    binding, terminalResult: makeReceipt(exportRequest, publishedSnapshot, 'C07C_DONE')
  });
  const ackRequest = { opId: uuid(53503), expectedRevision: state.revision, type: 'ACK_EXPORT', binding };
  state = acknowledge(model, state, 2);
  const ackOperation = records.makeOperation(ackRequest, 'DONE', history.head.modelId, {
    terminalResult: makeReceipt(ackRequest, snapshotFor(model, state), 'C07C_DONE')
  });
  const activateRequest = { opId: uuid(53504), expectedRevision: state.revision,
    type: 'ACTIVATE_CANDIDATE', keyId: uuid(102) };
  state = activate(model, state, 2);
  const activateOperation = records.makeOperation(activateRequest, 'DONE', history.head.modelId, {
    terminalResult: makeReceipt(activateRequest, snapshotFor(model, state), 'C07C_DONE')
  });
  return { ...history, state, snapshot: snapshotFor(model, state), operations: [
    ...history.operations, createOperation, exportOperation, ackOperation, activateOperation
  ] };
}

function leaseOperation(history, phase, suffix, fields = {}) {
  const request = { opId: uuid(53100 + suffix), expectedRevision: history.state.revision,
    type: fields.type || 'LEASE_DECRYPT', keyId: uuid(101) };
  if (phase === 'DONE') {
    const receipt = fields.terminalResult || makeReceipt(request, history.snapshot, 'C07C_DONE');
    return records.makeOperation(request, phase, history.head.modelId, { terminalResult: receipt });
  }
  if (phase === 'CLEAN_FAILURE') {
    const outcome = { published: false, durable: false, quiescent: true, cleanupComplete: true };
    return records.makeOperation(request, phase, history.head.modelId, {
      outcome, terminalResult: fields.terminalResult || makeReceipt(request, history.snapshot, 'C07C_PROVIDER_REFUSED')
    });
  }
  if (phase === 'INTENT') return records.makeOperation(request, phase, history.head.modelId);
  return records.makeOperation(request, phase, history.head.modelId, {
    outcome: fields.outcome || { published: null, durable: false, quiescent: false, cleanupComplete: false }
  });
}

function validateView(head, operations, modelId) { return records.validateStoreView(head, operations, modelId); }

function viewCorruptionGuards(expectCode) {
  const empty = createFixture();
  const emptyHead = records.makeHead(snapshotFor(empty.model, empty.state), 1, empty.modelId);
  const request = { opId: uuid(53201), expectedRevision: 0, type: 'CREATE_CANDIDATE', keyId: uuid(101) };
  const intent = records.makeOperation(request, 'INTENT', empty.modelId);
  expectCode(() => validateView(emptyHead, [intent], uuid(2)), 'STORE_CORRUPT');
  expect(validateView(emptyHead, [intent], empty.modelId).operations).toEqual([intent]);
  const missingClaimRevision = records.makeHead(emptyHead.snapshot, 0, empty.modelId);
  expectCode(() => validateView(missingClaimRevision, [intent], empty.modelId), 'STORE_CORRUPT');

  const history = completedActiveHistory();
  const decryptIntent = leaseOperation(history, 'INTENT', 1);
  const intentHead = records.makeHead(history.snapshot, history.head.storeRevision + 1, history.head.modelId);
  expect(validateView(intentHead, [...history.operations, decryptIntent], history.head.modelId).operations).toHaveLength(5);
  const heldLease = leaseOperation(history, 'HOLD', 2);
  expect(validateView(intentHead, [...history.operations, heldLease], history.head.modelId).operations).toHaveLength(5);
  const completedLease = leaseOperation(history, 'DONE', 3);
  expect(validateView(intentHead, [...history.operations, completedLease], history.head.modelId).operations).toHaveLength(5);
  const refusedLease = leaseOperation(history, 'CLEAN_FAILURE', 4);
  expect(validateView(intentHead, [...history.operations, refusedLease], history.head.modelId).operations).toHaveLength(5);

  const rotated = completedRotatedHistory();
  const oldDecrypt = records.makeOperation({ opId: uuid(53120), expectedRevision: rotated.state.revision,
    type: 'LEASE_DECRYPT', keyId: uuid(101) }, 'INTENT', rotated.head.modelId);
  const rotatedHead = records.makeHead(rotated.snapshot,
    Math.max(rotated.head.storeRevision + 1, rotated.operations.length + 1), rotated.head.modelId);
  expect(validateView(rotatedHead, [...rotated.operations, oldDecrypt], rotated.head.modelId).operations)
    .toHaveLength(rotated.operations.length + 1);

  const wrongRole = { ...history.snapshot, keys: history.snapshot.keys.map(key => key.keyId === uuid(101)
    ? { ...key, role: 'decrypt-only' } : key) };
  const wrongRoleHead = records.makeHead(wrongRole, intentHead.storeRevision, history.head.modelId);
  const encryptIntent = leaseOperation(history, 'INTENT', 5, { type: 'LEASE_ENCRYPT' });
  expectCode(() => validateView(wrongRoleHead, [...history.operations, encryptIntent], history.head.modelId),
    'STORE_CORRUPT');
  const badIdentity = { ...makeReceipt(
    { opId: uuid(53106), expectedRevision: history.state.revision, type: 'LEASE_DECRYPT', keyId: uuid(101) },
    history.snapshot, 'C07C_DONE'), identity: { modelId: history.head.modelId, purpose: PURPOSE,
      keyId: uuid(101), fingerprint: digest(999) } };
  const badIdentityLease = leaseOperation(history, 'DONE', 6, { terminalResult: badIdentity });
  expectCode(() => validateView(intentHead, [...history.operations, badIdentityLease], history.head.modelId),
    'STORE_CORRUPT');
  const earlyReceipt = { ...badIdentity, identity: { ...badIdentity.identity, fingerprint: digest(101) },
    opId: uuid(53107), modelRevision: history.state.revision - 1 };
  const earlyLease = leaseOperation(history, 'DONE', 7, { terminalResult: earlyReceipt });
  expectCode(() => validateView(intentHead, [...history.operations, earlyLease], history.head.modelId), 'STORE_CORRUPT');
  const earlyRefusal = { ...makeReceipt(
    { opId: uuid(53108), expectedRevision: history.state.revision, type: 'LEASE_DECRYPT', keyId: uuid(101) },
    history.snapshot, 'C07C_PROVIDER_REFUSED'), modelRevision: history.state.revision - 1 };
  const earlyFailure = leaseOperation(history, 'CLEAN_FAILURE', 8, { terminalResult: earlyRefusal });
  expectCode(() => validateView(intentHead, [...history.operations, earlyFailure], history.head.modelId), 'STORE_CORRUPT');
}

function headConsistencyGuards(expectCode) {
  const empty = createFixture();
  const emptySnapshot = snapshotFor(empty.model, empty.state);
  const emptyHead = records.makeHead(emptySnapshot, 1, empty.modelId);
  const createRequest = { opId: uuid(53301), expectedRevision: 0,
    type: 'CREATE_CANDIDATE', keyId: uuid(101) };
  const createdState = register(empty.model, empty.state, 1);
  const createdSnapshot = snapshotFor(empty.model, createdState);
  const receipt = makeReceipt(createRequest, createdSnapshot, 'C07C_DONE');
  const createIntent = records.makeOperation(createRequest, 'INTENT', empty.modelId);
  const createDone = records.makeOperation(createRequest, 'DONE', empty.modelId, { terminalResult: receipt });
  expectCode(() => validateView(emptyHead, [records.makeOperation({ ...createRequest,
    expectedRevision: 1 }, 'INTENT', empty.modelId)], empty.modelId), 'STORE_CORRUPT');
  expectCode(() => validateView(emptyHead, [createDone], empty.modelId), 'STORE_CORRUPT');

  const createdHead = records.makeHead(createdSnapshot, 2, empty.modelId);
  const safeOutcome = { published: true, durable: true, quiescent: true, cleanupComplete: true };
  expectCode(() => validateView(createdHead, [records.makeOperation(createRequest, 'DONE', empty.modelId,
    { outcome: safeOutcome, terminalResult: receipt })], empty.modelId), 'STORE_CORRUPT');
  const wrongIdentity = { ...receipt, identity: { ...receipt.identity, fingerprint: digest(999) } };
  expectCode(() => validateView(createdHead, [records.makeOperation(createRequest, 'DONE', empty.modelId,
    { terminalResult: wrongIdentity })], empty.modelId), 'STORE_CORRUPT');
  expectCode(() => validateView(createdHead, [records.makeOperation(createRequest, 'DONE', empty.modelId,
    { terminalResult: { ...receipt, modelRevision: 0 } })], empty.modelId), 'STORE_CORRUPT');
  expectCode(() => validateView(createdHead, [createIntent], empty.modelId), 'STORE_CORRUPT');

  const refusalOutcome = { published: false, durable: false, quiescent: true, cleanupComplete: true };
  const refusal = makeReceipt(createRequest, emptySnapshot, 'C07C_PROVIDER_REFUSED');
  expectCode(() => validateView(createdHead, [records.makeOperation(createRequest, 'CLEAN_FAILURE', empty.modelId,
    { outcome: refusalOutcome, terminalResult: refusal })], empty.modelId), 'STORE_CORRUPT');
  const wrongFailureRevision = records.makeOperation(createRequest, 'CLEAN_FAILURE', empty.modelId, {
    outcome: refusalOutcome, terminalResult: { ...refusal, modelRevision: 1 }
  });
  const advancedEmptyHead = records.makeHead({ ...emptySnapshot, revision: 1 }, 2, empty.modelId);
  expectCode(() => validateView(advancedEmptyHead, [wrongFailureRevision], empty.modelId), 'STORE_CORRUPT');

  const cancelledSnapshot = { schemaVersion: 1, modelId: empty.modelId, purpose: PURPOSE, revision: 1,
    runtimeEnabled: false, keys: [{ keyId: uuid(101), fingerprint: digest(101), generation: 1,
      role: 'retired', reason: 'cancelled-pending' }], exports: [] };
  const cancelRequest = { opId: uuid(53302), expectedRevision: 0, type: 'CANCEL_CANDIDATE', keyId: uuid(101) };
  const cancelReceipt = makeReceipt(cancelRequest, cancelledSnapshot, 'C07C_DONE');
  const cancelHead = records.makeHead(cancelledSnapshot, 1, empty.modelId);
  expectCode(() => validateView(cancelHead, [records.makeOperation(cancelRequest, 'DONE', empty.modelId,
    { terminalResult: { ...cancelReceipt, modelRevision: 0 } })], empty.modelId), 'STORE_CORRUPT');
}

function exportViewGuards(expectCode) {
  const history = completedActiveHistory();
  const createOperation = history.operations[0];
  const doneExport = history.operations[1];
  const exportRequest = doneExport.request;
  const binding = doneExport.binding;
  const doneBinding = { ...doneExport.terminalResult.binding };
  const retired = JSON.parse(JSON.stringify(history.snapshot));
  retired.keys[0].role = 'retired';
  retired.keys[0].reason = 'cancelled-pending';
  retired.exports[0].status = 'pending';
  const pendingHead = records.makeHead(retired, 7, history.head.modelId);
  expectCode(() => validateView(pendingHead, [createOperation, doneExport], history.head.modelId), 'STORE_CORRUPT');

  const wrongReceipt = records.makeOperation(exportRequest, 'DONE', history.head.modelId, {
    binding, terminalResult: { ...doneExport.terminalResult, modelRevision: 2 }
  });
  expectCode(() => validateView(history.head, [createOperation, wrongReceipt], history.head.modelId), 'STORE_CORRUPT');

  const pendingModel = beginExport(history.model, register(history.model,
    history.model.restoreSnapshot(history.snapshot, { expectedModelId: history.head.modelId,
      expectedRevision: history.head.modelRevision }).state, 2), 2, 2);
  const beginSnapshot = snapshotFor(history.model, pendingModel);
  const beginBinding = currentBinding(pendingModel, uuid(1002));
  const secondRequest = { opId: uuid(53401), expectedRevision: pendingModel.revision - 1,
    type: 'EXPORT_RECOVERY', keyId: uuid(102), exportId: uuid(1002) };
  const newCandidateRequest = { opId: uuid(53400), expectedRevision: history.state.revision,
    type: 'CREATE_CANDIDATE', keyId: uuid(102) };
  const newCandidateState = register(history.model, history.state, 2);
  const newCandidateSnapshot = snapshotFor(history.model, newCandidateState);
  const newCandidateReceipt = makeReceipt(newCandidateRequest, newCandidateSnapshot, 'C07C_DONE');
  const newCandidateDone = records.makeOperation(newCandidateRequest, 'DONE', history.head.modelId,
    { terminalResult: newCandidateReceipt });
  const bound = records.makeOperation(secondRequest, 'EXPORT_BOUND', history.head.modelId,
    { binding: beginBinding });
  const boundRows = [createOperation, doneExport, newCandidateDone, bound];
  const boundHead = records.makeHead(beginSnapshot, 12, history.head.modelId);
  expect(validateView(boundHead, boundRows, history.head.modelId).operations).toHaveLength(4);
  const heldBound = records.makeOperation(secondRequest, 'HOLD', history.head.modelId, {
    binding: beginBinding, outcome: { published: null, durable: false, quiescent: false, cleanupComplete: false }
  });
  expect(validateView(boundHead, [createOperation, doneExport, newCandidateDone, heldBound], history.head.modelId)
    .operations).toHaveLength(4);
  const unexpectedIntent = records.makeOperation(secondRequest, 'INTENT', history.head.modelId);
  expectCode(() => validateView(boundHead, [createOperation, doneExport, newCandidateDone, unexpectedIntent],
    history.head.modelId), 'STORE_CORRUPT');
  const advancedBegin = records.makeHead({ ...beginSnapshot, revision: beginSnapshot.revision + 1 },
    12, history.head.modelId);
  expectCode(() => validateView(advancedBegin, boundRows, history.head.modelId), 'STORE_CORRUPT');

  const refusalOutcome = { published: false, durable: false, quiescent: true, cleanupComplete: true };
  const refusal = records.makeOperation(secondRequest, 'CLEAN_FAILURE', history.head.modelId, {
    binding: beginBinding, outcome: refusalOutcome,
    terminalResult: makeReceipt(secondRequest, beginSnapshot, 'C07C_PROVIDER_REFUSED')
  });
  expect(validateView(boundHead, [createOperation, doneExport, newCandidateDone, refusal], history.head.modelId)
    .operations).toHaveLength(4);
  const publishedInstead = JSON.parse(JSON.stringify(beginSnapshot));
  publishedInstead.exports[1].status = 'published';
  expectCode(() => validateView(records.makeHead(publishedInstead, 12, history.head.modelId),
    [createOperation, doneExport, newCandidateDone, refusal], history.head.modelId), 'STORE_CORRUPT');

  const intentRequest = { ...secondRequest, opId: uuid(53402) };
  const cleanWithoutBinding = records.makeOperation(intentRequest, 'CLEAN_FAILURE', history.head.modelId, {
    outcome: refusalOutcome, terminalResult: makeReceipt(intentRequest, newCandidateSnapshot, 'C07C_PROVIDER_REFUSED')
  });
  expect(validateView(records.makeHead(newCandidateSnapshot, 9, history.head.modelId),
    [createOperation, doneExport, newCandidateDone, cleanWithoutBinding], history.head.modelId)
    .operations).toHaveLength(4);
  expect(doneBinding).toEqual(binding);
}

function runStoreRecordGuardCases(expectCode) {
  createTransitionGuards(expectCode);
  exportTransitionGuards(expectCode);
  pureTransitionGuards(expectCode);
  remainingShapeGuards(expectCode);
  viewCorruptionGuards(expectCode);
  headConsistencyGuards(expectCode);
  exportViewGuards(expectCode);
}

module.exports = Object.freeze({ runStoreRecordGuardCases });
