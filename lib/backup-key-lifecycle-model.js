'use strict';

const {
  validateCommand,
  validateFactoryOptions,
  validateInitialOptions,
  validateRestoreOptions,
  validateSnapshot
} = require('./backup-key-lifecycle-validation');

const PURPOSE = 'portable-backup';
const KEY_LIMIT = 128;
const EXPORT_LIMIT = 512;
const BINDING_FIELDS = ['modelId', 'purpose', 'keyId', 'fingerprint', 'keyGeneration',
  'exportId', 'exportGeneration', 'descriptorVersion', 'descriptorSha256'];
const UNSUPPORTED = new Set(['RETIRE', 'REVOKE', 'DESTROY', 'ENABLE_SCHEDULE']);

function fixedResult(code) { return Object.freeze({ ok: false, code }); }

function keyRecord(keyId, fingerprint, generation, role, reason) {
  return Object.freeze({ keyId, fingerprint, generation, role, reason });
}

function exportRecord(modelId, key, exportId, exportGeneration, descriptorVersion, descriptorSha256, status) {
  return Object.freeze({ modelId, purpose: PURPOSE, keyId: key.keyId, fingerprint: key.fingerprint,
    keyGeneration: key.generation, exportId, exportGeneration, descriptorVersion, descriptorSha256, status });
}

function cloneKey(key) {
  return keyRecord(key.keyId, key.fingerprint, key.generation, key.role, key.reason);
}

function cloneExport(item) {
  return Object.freeze({ modelId: item.modelId, purpose: item.purpose, keyId: item.keyId,
    fingerprint: item.fingerprint, keyGeneration: item.keyGeneration, exportId: item.exportId,
    exportGeneration: item.exportGeneration, descriptorVersion: item.descriptorVersion,
    descriptorSha256: item.descriptorSha256, status: item.status });
}

function makeState(brandedStates, modelId, revision, keys, exports) {
  const keyCopy = keys.map(cloneKey);
  const exportCopy = exports.map(cloneExport);
  Object.freeze(keyCopy);
  Object.freeze(exportCopy);
  const state = Object.freeze({ schemaVersion: 1, modelId, purpose: PURPOSE, revision,
    runtimeEnabled: false, keys: keyCopy, exports: exportCopy });
  brandedStates.add(state);
  return state;
}

function makeSnapshot(state) {
  const keys = state.keys.map(cloneKey);
  const exports = state.exports.map(cloneExport);
  Object.freeze(keys);
  Object.freeze(exports);
  return Object.freeze({ schemaVersion: 1, modelId: state.modelId, purpose: PURPOSE,
    revision: state.revision, runtimeEnabled: false, keys, exports });
}

function isUnsupported(type) { return UNSUPPORTED.has(type); }

function findKey(state, keyId) {
  for (const key of state.keys) if (key.keyId === keyId) return key;
  return null;
}

function findPendingKey(state) {
  for (const key of state.keys) if (key.role === 'pending') return key;
  return null;
}

function latestExport(state, keyId) {
  let latest = null;
  for (const item of state.exports) if (item.keyId === keyId) latest = item;
  return latest;
}

function detachedBinding(fields) {
  const binding = {};
  for (const field of BINDING_FIELDS) binding[field] = fields[field];
  return Object.freeze(binding);
}

function authorityBinding(state, command) {
  if (command.type === 'EXPORT_PUBLISHED' || command.type === 'ACK_EXPORT') {
    return detachedBinding(command.binding);
  }
  if (command.type === 'BEGIN_EXPORT') {
    const key = findKey(state, command.keyId);
    return Object.freeze({ modelId: state.modelId, purpose: PURPOSE, keyId: command.keyId,
      fingerprint: key ? key.fingerprint : null, keyGeneration: key ? key.generation : null,
      exportId: command.exportId, exportGeneration: state.exports.length + 1,
      descriptorVersion: command.descriptorVersion, descriptorSha256: command.descriptorSha256 });
  }
  if (command.type === 'REGISTER_CANDIDATE') {
    return Object.freeze({ modelId: state.modelId, purpose: PURPOSE, keyId: command.keyId,
      fingerprint: command.fingerprint, keyGeneration: state.keys.length + 1 });
  }
  const key = findKey(state, command.keyId);
  return Object.freeze({ modelId: state.modelId, purpose: PURPOSE, keyId: command.keyId,
    fingerprint: key ? key.fingerprint : null, keyGeneration: key ? key.generation : null });
}

function sameBinding(stored, requested) {
  for (const field of BINDING_FIELDS) if (stored[field] !== requested[field]) return false;
  return true;
}

function copyStateRecords(state) {
  return { keys: state.keys.map(cloneKey), exports: state.exports.map(cloneExport) };
}

function applyCommand(state, command) {
  const current = copyStateRecords(state);
  const { keys, exports } = current;

  if (command.type === 'REGISTER_CANDIDATE') {
    if (findKey(state, command.keyId) || state.keys.some(key => key.fingerprint === command.fingerprint) ||
        findPendingKey(state)) return { code: 'C07_INVALID_TRANSITION' };
    if (keys.length >= KEY_LIMIT) return { code: 'C07_LIMIT_EXCEEDED' };
    keys.push(keyRecord(command.keyId, command.fingerprint, keys.length + 1, 'pending', null));
    return { keys, exports };
  }

  if (command.type === 'BEGIN_EXPORT') {
    const key = findKey(state, command.keyId);
    if (!key || key.role !== 'pending' || key.generation !== state.keys.length) {
      return { code: 'C07_INVALID_TRANSITION' };
    }
    if (state.exports.some(item => item.exportId === command.exportId)) {
      return { code: 'C07_INVALID_TRANSITION' };
    }
    if (exports.length >= EXPORT_LIMIT) return { code: 'C07_LIMIT_EXCEEDED' };
    exports.push(exportRecord(state.modelId, key, command.exportId, exports.length + 1,
      command.descriptorVersion, command.descriptorSha256, 'pending'));
    return { keys, exports };
  }

  if (command.type === 'EXPORT_PUBLISHED' || command.type === 'ACK_EXPORT') {
    const requested = command.binding;
    const key = findKey(state, requested.keyId);
    if (!key) return { code: 'C07_INVALID_TRANSITION' };
    const currentExport = latestExport(state, key.keyId);
    if (!currentExport || !sameBinding(currentExport, requested)) {
      return { code: 'C07_BINDING_MISMATCH' };
    }
    const exportIndex = currentExport.exportGeneration - 1;
    if (command.type === 'EXPORT_PUBLISHED') {
      if (key.role !== 'pending' || currentExport.status !== 'pending') return { code: 'C07_INVALID_TRANSITION' };
      exports[exportIndex] = exportRecord(currentExport.modelId,
        { keyId: currentExport.keyId, fingerprint: currentExport.fingerprint, generation: currentExport.keyGeneration },
        currentExport.exportId, currentExport.exportGeneration, currentExport.descriptorVersion,
        currentExport.descriptorSha256, 'published');
      return { keys, exports };
    }
    if (currentExport.status === 'acknowledged') return { code: 'C07_ACK_REPLAY' };
    if (key.role !== 'pending' || currentExport.status !== 'published') return { code: 'C07_INVALID_TRANSITION' };
    exports[exportIndex] = exportRecord(currentExport.modelId,
      { keyId: currentExport.keyId, fingerprint: currentExport.fingerprint, generation: currentExport.keyGeneration },
      currentExport.exportId, currentExport.exportGeneration, currentExport.descriptorVersion,
      currentExport.descriptorSha256, 'acknowledged');
    return { keys, exports };
  }

  if (command.type === 'ACTIVATE_CANDIDATE') {
    const candidate = findKey(state, command.keyId);
    if (!candidate || candidate.role !== 'pending' || candidate.generation !== state.keys.length) {
      return { code: 'C07_INVALID_TRANSITION' };
    }
    const currentExport = latestExport(state, candidate.keyId);
    if (!currentExport || currentExport.status !== 'acknowledged') return { code: 'C07_ACK_REQUIRED' };
    for (let index = 0; index < keys.length; index++) {
      const key = keys[index];
      if (key.role === 'active') keys[index] = keyRecord(key.keyId, key.fingerprint, key.generation, 'decrypt-only', null);
      else if (key.keyId === candidate.keyId) keys[index] = keyRecord(key.keyId, key.fingerprint, key.generation, 'active', null);
    }
    return { keys, exports };
  }

  if (command.type === 'CANCEL_CANDIDATE') {
    const candidate = findKey(state, command.keyId);
    if (!candidate || candidate.role !== 'pending' || candidate.generation !== state.keys.length) {
      return { code: 'C07_INVALID_TRANSITION' };
    }
    const index = keys.findIndex(key => key.keyId === candidate.keyId);
    keys[index] = keyRecord(candidate.keyId, candidate.fingerprint, candidate.generation,
      'retired', 'cancelled-pending');
    return { keys, exports };
  }

  const key = findKey(state, command.keyId);
  if (!key || key.role === 'retired') return { code: 'C07_INVALID_TRANSITION' };
  const index = keys.findIndex(item => item.keyId === key.keyId);
  keys[index] = keyRecord(key.keyId, key.fingerprint, key.generation, 'retired', 'reported-lost');
  return { keys, exports };
}

function createKeyLifecycleModel(options) {
  if (!validateFactoryOptions(options)) {
    const error = new Error('C07_INVALID_INPUT');
    error.code = 'C07_INVALID_INPUT';
    throw error;
  }
  const assertAuthority = options.assertAuthority;
  const brandedStates = new WeakSet();

  function initialState(input) {
    const parsed = validateInitialOptions(input);
    if (!parsed) return fixedResult('C07_INVALID_INPUT');
    const state = makeState(brandedStates, parsed.modelId, 0, [], []);
    return Object.freeze({ ok: true, state });
  }

  function transition(state, input, operationContext) {
    if (state === null || typeof state !== 'object' || !brandedStates.has(state)) {
      return fixedResult('C07_INVALID_INPUT');
    }
    const command = validateCommand(input);
    if (!command) return fixedResult('C07_INVALID_INPUT');
    if (command.expectedRevision !== state.revision) return fixedResult('C07_REVISION_MISMATCH');
    if (isUnsupported(command.type)) return fixedResult('C07_POLICY_UNIMPLEMENTED');
    const binding = authorityBinding(state, command);
    let authorized;
    try { authorized = assertAuthority(operationContext, command.type, binding); }
    catch (_) { return fixedResult('C07_AUTHORITY_REQUIRED'); }
    if (authorized !== true) return fixedResult('C07_AUTHORITY_REQUIRED');
    const applied = applyCommand(state, command);
    if (applied.code) return fixedResult(applied.code);
    if (state.revision === Number.MAX_SAFE_INTEGER) return fixedResult('C07_LIMIT_EXCEEDED');
    const next = makeState(brandedStates, state.modelId, state.revision + 1, applied.keys, applied.exports);
    return Object.freeze({ ok: true, state: next });
  }

  function restoreSnapshot(value, anchorInput) {
    const anchors = validateRestoreOptions(anchorInput);
    if (!anchors) return fixedResult('C07_INVALID_INPUT');
    const restored = validateSnapshot(value);
    if (!restored.ok) return fixedResult(restored.code);
    if (restored.state.modelId !== anchors.expectedModelId) return fixedResult('C07_BINDING_MISMATCH');
    if (restored.state.revision !== anchors.expectedRevision) return fixedResult('C07_REVISION_MISMATCH');
    const state = makeState(brandedStates, restored.state.modelId, restored.state.revision,
      restored.state.keys, restored.state.exports);
    return Object.freeze({ ok: true, state });
  }

  function projectPublic(state) {
    if (state === null || typeof state !== 'object' || !brandedStates.has(state)) {
      return fixedResult('C07_INVALID_INPUT');
    }
    return Object.freeze({ ok: true, snapshot: makeSnapshot(state) });
  }

  return Object.freeze({ initialState, transition, restoreSnapshot, projectPublic });
}

module.exports = { createKeyLifecycleModel };
