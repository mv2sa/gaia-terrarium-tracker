'use strict';

const { createKeyLifecycleModel } = require('../../lib/backup-key-lifecycle-model');
const { createFixtureLifecycleCoordinator } = require('../../lib/backup-key-lifecycle-coordinator');
const {
  LIMITS, parseRequest, parseOutcome, parseHead, parseOperation, makeReceipt, lifecycleError
} = require('../../lib/backup-key-lifecycle-contract');

function uuid(number) { return `00000000-0000-4000-8000-${number.toString(16).padStart(12, '0')}`; }

function digest(number) { return number.toString(16).padStart(64, '0'); }

function applyFault(state, name) {
  const fault = state.faults[name];
  if (!fault) return;
  delete state.faults[name];
  if (typeof fault === 'function') fault(state);
  else throw fault;
}

function makeHead(modelId, snapshot, storeRevision) {
  return parseHead({ schemaVersion: 1, modelId, storeRevision,
    modelRevision: snapshot.revision, snapshot }, modelId);
}

function mutation(state, operation, snapshot, changed) {
  state.head = makeHead(state.modelId, snapshot, state.head.storeRevision + (changed ? 1 : 0));
  return Object.freeze({ head: state.head, operation, changed });
}

function view(state) {
  if (!state.head) throw lifecycleError('NOT_INITIALIZED');
  if (state.viewOverride) return state.viewOverride(state);
  return Object.freeze({ head: state.head, operations: Object.freeze([...state.operations]) });
}

function overrideMutation(state, name, value) {
  if (state.mutationOverride) return state.mutationOverride(name, value);
  return value;
}

function assertRevision(state, expectedStoreRevision) {
  if (!state.head) throw lifecycleError('NOT_INITIALIZED');
  if (state.head.storeRevision !== expectedStoreRevision) throw lifecycleError('REVISION_MISMATCH');
}

function findOperation(state, opId) { return state.operations.find(item => item.opId === opId) || null; }

function replaceOperation(state, operation) {
  const index = state.operations.findIndex(item => item.opId === operation.opId);
  if (index < 0) state.operations.push(operation);
  else state.operations[index] = operation;
}

function cleanOutcome(outcome) {
  return outcome.published === false && outcome.durable === false &&
    outcome.quiescent === true && outcome.cleanupComplete === true;
}

function unresolved(state) { return state.operations.filter(item =>
  item.phase === 'INTENT' || item.phase === 'EXPORT_BOUND' || item.phase === 'HOLD'); }

function compatibleClaims(request, prior) {
  if (request.type === 'CREATE_CANDIDATE' || request.type === 'EXPORT_RECOVERY') {
    return prior.every(item => item.phase === 'INTENT' && item.request.type === 'LEASE_DECRYPT' &&
      item.request.keyId !== request.keyId);
  }
  if (request.type !== 'LEASE_DECRYPT') return false;
  let candidates = 0;
  return prior.every(item => {
    if ((item.phase === 'INTENT' || item.phase === 'HOLD') && item.request.type === 'LEASE_DECRYPT') {
      return item.request.keyId !== request.keyId;
    }
    const candidate = (item.request.type === 'CREATE_CANDIDATE' || item.request.type === 'EXPORT_RECOVERY') &&
      (item.phase === 'INTENT' || item.phase === 'EXPORT_BOUND' || item.phase === 'HOLD');
    if (candidate && item.request.keyId !== request.keyId) candidates++;
    return candidate && item.request.keyId !== request.keyId;
  }) && candidates <= 1;
}

function createFakeStoreState(modelId = uuid(1)) {
  return { modelId, head: null, operations: [], faults: Object.create(null), events: [] };
}

function createFakeStore(state) {
  let connectionClosed = false;
  function open() {
    if (connectionClosed) throw lifecycleError('CLOSED');
  }
  function initialize({ snapshot }) {
    open();
    applyFault(state, 'beforeInitialize');
    if (state.head) throw lifecycleError('CONFLICT');
    const parsed = parseHead({ schemaVersion: 1, modelId: state.modelId, storeRevision: 0,
      modelRevision: snapshot.revision, snapshot }, state.modelId);
    if (parsed.modelRevision !== 0 || parsed.snapshot.keys.length || parsed.snapshot.exports.length) {
      throw lifecycleError('INVALID_INPUT');
    }
    state.head = parsed;
    state.events.push('store:initialize');
    applyFault(state, 'afterInitialize');
    return state.initializeOverride ? state.initializeOverride(state, view(state)) : view(state);
  }
  function read() {
    open();
    applyFault(state, 'beforeRead');
    state.events.push('store:read');
    const result = view(state);
    applyFault(state, 'afterRead');
    return result;
  }
  function claim({ expectedStoreRevision, request: requestValue }) {
    open();
    applyFault(state, 'beforeClaim');
    const request = parseRequest(requestValue);
    const existing = findOperation(state, request.opId);
    if (existing) {
      if (JSON.stringify(existing.request) !== JSON.stringify(request)) throw lifecycleError('CONFLICT');
      return overrideMutation(state, 'claim', Object.freeze({ head: state.head, operation: existing, changed: false }));
    }
    assertRevision(state, expectedStoreRevision);
    if (state.operations.length >= LIMITS.operations) throw lifecycleError('LIMIT_EXCEEDED');
    if (unresolved(state).length > 0) {
      if (!compatibleClaims(request, unresolved(state))) throw lifecycleError('RECOVERY_REQUIRED');
    }
    if (request.type === 'CREATE_CANDIDATE' &&
        (state.head.snapshot.keys.some(key => key.keyId === request.keyId) ||
         state.operations.some(item => item.request.type === 'CREATE_CANDIDATE' && item.request.keyId === request.keyId))) {
      throw lifecycleError('CONFLICT');
    }
    if (request.type === 'EXPORT_RECOVERY' &&
        (state.head.snapshot.exports.some(item => item.exportId === request.exportId) ||
         state.operations.some(item => item.request.type === 'EXPORT_RECOVERY' &&
           item.request.exportId === request.exportId))) throw lifecycleError('CONFLICT');
    const operation = parseOperation({ opId: request.opId, request, phase: 'INTENT',
      baseRevision: request.expectedRevision, binding: null, outcome: null, terminalResult: null }, state.modelId);
    replaceOperation(state, operation);
    state.head = makeHead(state.modelId, state.head.snapshot, state.head.storeRevision + 1);
    state.events.push('store:claim');
    applyFault(state, 'afterClaim');
    return overrideMutation(state, 'claim', Object.freeze({ head: state.head, operation, changed: true }));
  }
  function bindExport({ expectedStoreRevision, request: requestValue, snapshot, binding }) {
    open();
    applyFault(state, 'beforeBindExport');
    const request = parseRequest(requestValue);
    const existing = findOperation(state, request.opId);
    if (!existing || JSON.stringify(existing.request) !== JSON.stringify(request)) throw lifecycleError('CONFLICT');
    if (existing.phase === 'EXPORT_BOUND' && JSON.stringify(existing.binding) === JSON.stringify(binding)) {
      return overrideMutation(state, 'bindExport', Object.freeze({ head: state.head, operation: existing, changed: false }));
    }
    if (existing.phase !== 'INTENT') throw lifecycleError('INVALID_TRANSITION');
    assertRevision(state, expectedStoreRevision);
    const nextHead = makeHead(state.modelId, snapshot, state.head.storeRevision + 1);
    const operation = parseOperation({ opId: request.opId, request, phase: 'EXPORT_BOUND',
      baseRevision: request.expectedRevision, binding, outcome: null, terminalResult: null }, state.modelId);
    replaceOperation(state, operation);
    state.head = nextHead;
    state.events.push('store:bindExport');
    applyFault(state, 'afterBindExport');
    return overrideMutation(state, 'bindExport', Object.freeze({ head: state.head, operation, changed: true }));
  }
  function finish({ expectedStoreRevision, request: requestValue, snapshot }) {
    open();
    applyFault(state, 'beforeFinish');
    const request = parseRequest(requestValue);
    const existing = findOperation(state, request.opId);
    if (existing && JSON.stringify(existing.request) !== JSON.stringify(request)) throw lifecycleError('CONFLICT');
    if (existing && existing.phase === 'DONE') {
      return overrideMutation(state, 'finish', Object.freeze({ head: state.head, operation: existing, changed: false }));
    }
    assertRevision(state, expectedStoreRevision);
    const pure = ['ACK_EXPORT', 'ACTIVATE_CANDIDATE', 'CANCEL_CANDIDATE', 'REPORT_LOST'].includes(request.type);
    if (!existing && !pure) throw lifecycleError('INVALID_TRANSITION');
    const phaseValid = existing && (request.type === 'EXPORT_RECOVERY'
      ? existing.phase === 'EXPORT_BOUND' : existing.phase === 'INTENT');
    if (existing && !phaseValid) throw lifecycleError('INVALID_TRANSITION');
    const terminalResult = makeReceipt(request, snapshot, 'C07C_DONE');
    const operation = parseOperation({ opId: request.opId, request, phase: 'DONE',
      baseRevision: request.expectedRevision, binding: existing ? existing.binding : null,
      outcome: null, terminalResult }, state.modelId);
    replaceOperation(state, operation);
    const result = mutation(state, operation, snapshot, true);
    state.events.push('store:finish');
    applyFault(state, 'afterFinish');
    return overrideMutation(state, 'finish', result);
  }
  function hold({ expectedStoreRevision, request: requestValue, outcome: outcomeValue }) {
    open();
    applyFault(state, 'beforeHold');
    const request = parseRequest(requestValue);
    const outcome = parseOutcome(outcomeValue);
    const existing = findOperation(state, request.opId);
    if (!existing || JSON.stringify(existing.request) !== JSON.stringify(request)) throw lifecycleError('CONFLICT');
    if ((existing.phase === 'CLEAN_FAILURE' || existing.phase === 'HOLD') &&
        JSON.stringify(existing.outcome) === JSON.stringify(outcome)) {
      return overrideMutation(state, 'hold', Object.freeze({ head: state.head, operation: existing, changed: false }));
    }
    if (existing.phase !== 'INTENT' && existing.phase !== 'EXPORT_BOUND') {
      throw lifecycleError('INVALID_TRANSITION');
    }
    assertRevision(state, expectedStoreRevision);
    const phase = cleanOutcome(outcome) ? 'CLEAN_FAILURE' : 'HOLD';
    const terminalResult = phase === 'CLEAN_FAILURE'
      ? makeReceipt(request, state.head.snapshot, 'C07C_PROVIDER_REFUSED') : null;
    const operation = parseOperation({ opId: request.opId, request, phase,
      baseRevision: request.expectedRevision, binding: existing.binding, outcome, terminalResult }, state.modelId);
    replaceOperation(state, operation);
    const result = mutation(state, operation, state.head.snapshot, true);
    state.events.push('store:hold');
    applyFault(state, 'afterHold');
    return overrideMutation(state, 'hold', result);
  }
  function close() {
    if (connectionClosed) return undefined;
    applyFault(state, 'beforeClose');
    connectionClosed = true;
    state.events.push('store:close');
    return state.closeReturn;
  }
  const port = { initialize, read, claim, bindExport, finish, hold, close };
  Object.defineProperty(port, 'modelId', { value: state.modelId, enumerable: true,
    writable: false, configurable: false });
  return Object.freeze(port);
}

function identify(number, modelId = uuid(1)) {
  return { modelId, purpose: 'portable-backup', keyId: uuid(number), fingerprint: digest(number) };
}

function createFakeMaterial(state) {
  function createGeneratedKey(input, context) {
    state.events.push('material:create');
    const custom = state.materialBehavior.createGeneratedKey;
    if (custom) return custom(input, context);
    const number = Number.parseInt(input.keyId.slice(-12), 16);
    return Promise.resolve(Object.freeze(identify(number, state.modelId)));
  }
  function describeRecovery(input, context) {
    state.events.push('material:describe');
    const custom = state.materialBehavior.describeRecovery;
    if (custom) return custom(input, context);
    return Promise.resolve(Object.freeze({ ...input, descriptorSha256: digest(input.exportGeneration + 10000) }));
  }
  function publishRecovery(binding, context) {
    state.events.push('material:publish');
    const custom = state.materialBehavior.publishRecovery;
    if (custom) return custom(binding, context);
    return Promise.resolve(Object.freeze({ binding, published: true, durable: true }));
  }
  function withKeyMaterial(identity, context, use) {
    state.events.push('material:borrow');
    const custom = state.materialBehavior.withKeyMaterial;
    if (custom) return custom(identity, context, use);
    return Promise.resolve().then(() => use(Object.freeze({ fixtureOnly: true })));
  }
  return Object.freeze({ createGeneratedKey, describeRecovery, publishRecovery, withKeyMaterial });
}

function makeFixture(options = {}) {
  const modelId = options.modelId || uuid(1);
  const state = createFakeStoreState(modelId);
  state.materialBehavior = options.materialBehavior || Object.create(null);
  state.modelWrapper = options.modelWrapper;
  const modelAuthorityCalls = [];
  const authorityCalls = [];
  const materialFailureMap = new WeakMap();
  const modelAuthority = options.modelAuthority || ((context, action, binding) => {
    modelAuthorityCalls.push({ context, action, binding });
    return context && context.modelAllowed === true;
  });
  const assertAuthority = options.assertAuthority || ((context, action, metadata) => {
    authorityCalls.push({ context, action, metadata });
    return context && context.authorized === true;
  });
  const getMaterialFailure = options.getMaterialFailure || (error => materialFailureMap.get(error));
  function coordinator() {
    const model = createKeyLifecycleModel({ assertAuthority: modelAuthority });
    const exposedModel = state.modelWrapper ? state.modelWrapper(model) : model;
    return createFixtureLifecycleCoordinator({ store: createFakeStore(state), model: exposedModel,
      material: createFakeMaterial(state), getMaterialFailure, assertAuthority });
  }
  function brandMaterialFailure(error, outcome) {
    materialFailureMap.set(error, outcome);
    return error;
  }
  return { modelId, state, authorityCalls, modelAuthorityCalls, coordinator, brandMaterialFailure };
}

module.exports = { uuid, digest, createFakeStoreState, createFakeStore, makeFixture, identify };
