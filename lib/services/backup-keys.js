'use strict';

const { types } = require('node:util');
const {
  createKeyLifecycleModel
} = require('../backup-key-lifecycle-model');
const { getLifecycleFailure, lifecycleError } = require('../backup-key-lifecycle-contract');
const {
  isBackupKeyOwnerConfig
} = require('../backup-key-owner-config');
const { createBackupKeyOwnerRoots } = require('../backup-key-owner-roots');
const {
  createBackupKeyOwnerMaterial,
  getBackupKeyOwnerMaterialFailure
} = require('../backup-key-owner-material');
const { createBackupKeyOwnerStore } = require('../backup-key-owner-store');
const { createBackupKeyOwnerCoordinator } = require('../backup-key-owner-coordinator');
const { createBackupKeyOwnerAuthority } = require('../backup-key-owner-authority');
const { createBackupKeyOwnerConfirmation, createStandaloneRecoveryConfirmation } = require('../backup-key-owner-confirmation');
const { decodeRecoveryCandidateSource } = require('../backup-recovery-artifact');
const {
  parseOwnerActionRequest,
  parseOwnerSelection,
  parseOwnerRestoreBinding,
  parseOwnerBinding,
  canonicalOwnerRequest,
  sameOwnerBinding,
  stripOwnerRestoreFields,
  validUuid
} = require('../backup-key-owner-validation');

const PURPOSE = 'portable-backup';
const STANDALONE_MODEL = '00000000-0000-4000-8000-000000000001';
const EMPTY_STATUS_ARRAY = Object.freeze([]);
const ALLOWED_LIFECYCLE_TYPES = new Set(['CREATE_CANDIDATE', 'EXPORT_RECOVERY', 'ACK_EXPORT',
  'ACTIVATE_CANDIDATE', 'CANCEL_CANDIDATE', 'REPORT_LOST']);
const INTERNAL_CODE = /^BACKUP_KEY_[A-Z_]+$/;
const ROOT_CODES = new Set(['C07B_INVALID_INPUT', 'C07B_UNSAFE_PATH', 'C07B_CONFLICT', 'C07B_UNSETTLED']);
const RESTORE_SETTLEMENT_FIELDS = Object.freeze(['readSettlement', 'onAccountingUncertain']);
const ACCOUNTING_UNCERTAIN_WARNING = Object.freeze({ code: 'BACKUP_KEY_ACCOUNTING_UNCERTAIN' });

function fixedError(code, extra = {}) {
  const error = new Error(code);
  error.code = code;
  for (const [key, value] of Object.entries(extra)) {
    Object.defineProperty(error, key, { value, enumerable: true, configurable: false, writable: false });
  }
  return error;
}

function getOwnData(value, field) {
  if (value === null || typeof value !== 'object' || types.isProxy(value)) return undefined;
  const descriptor = Object.getOwnPropertyDescriptor(value, field);
  return descriptor && Object.hasOwn(descriptor, 'value') ? descriptor.value : undefined;
}

function validActor(value) {
  if (value === null || typeof value !== 'object' || types.isProxy(value) ||
      (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null)) return null;
  const fields = Reflect.ownKeys(value);
  if (fields.length !== 3 || fields.some(field => !['userId', 'sessionId', 'authorityRevision'].includes(field))) return null;
  const values = {};
  for (const field of ['userId', 'sessionId', 'authorityRevision']) {
    const descriptor = Object.getOwnPropertyDescriptor(value, field);
    if (!descriptor || descriptor.enumerable !== true || !Object.hasOwn(descriptor, 'value')) return null;
    values[field] = descriptor.value;
  }
  if (!validUuid(values.userId) || !validUuid(values.sessionId) ||
      !Number.isSafeInteger(values.authorityRevision) || values.authorityRevision < 0) return null;
  return Object.freeze(values);
}

function exactRecord(value, fields) {
  if (value === null || typeof value !== 'object' || types.isProxy(value) ||
      (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null)) return null;
  const keys = Reflect.ownKeys(value);
  if (keys.length !== fields.length || keys.some(key => typeof key !== 'string' || !fields.includes(key))) return null;
  const descriptors = Object.getOwnPropertyDescriptors(value);
  const result = Object.create(null);
  for (const field of fields) {
    const descriptor = descriptors[field];
    if (!descriptor || descriptor.enumerable !== true || !Object.hasOwn(descriptor, 'value')) return null;
    result[field] = descriptor.value;
  }
  return result;
}

function readRestoreSettlementOptions(value) {
  if (value === undefined || value === null || typeof value !== 'object' || types.isProxy(value) ||
      (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null)) return null;
  const keys = Reflect.ownKeys(value);
  if (keys.length < 1 || keys.length > RESTORE_SETTLEMENT_FIELDS.length ||
      keys.some(key => typeof key !== 'string' || !RESTORE_SETTLEMENT_FIELDS.includes(key)) ||
      !keys.includes('readSettlement')) return null;
  const descriptors = Object.getOwnPropertyDescriptors(value);
  const reader = descriptors.readSettlement;
  if (!reader || reader.enumerable !== true || !Object.hasOwn(reader, 'value') ||
      typeof reader.value !== 'function' || types.isProxy(reader.value)) return null;
  let onAccountingUncertain = null;
  if (Object.hasOwn(descriptors, 'onAccountingUncertain')) {
    const warning = descriptors.onAccountingUncertain;
    if (!warning || warning.enumerable !== true || !Object.hasOwn(warning, 'value') ||
        typeof warning.value !== 'function' || types.isProxy(warning.value)) return null;
    onAccountingUncertain = warning.value;
  }
  return Object.freeze({ readSettlement: reader.value, onAccountingUncertain });
}

function verifyNativeResult(value, actor) {
  if (value === null || typeof value !== 'object' || types.isProxy(value)) return false;
  const user = getOwnData(value, 'user');
  const session = getOwnData(value, 'session');
  const revision = getOwnData(value, 'authorityRevision');
  const userId = getOwnData(user, 'id');
  const sessionId = getOwnData(session, 'id');
  const sessionUserId = getOwnData(session, 'userId');
  return user !== null && typeof user === 'object' && !types.isProxy(user) &&
    session !== null && typeof session === 'object' && !types.isProxy(session) &&
    userId === actor.userId && sessionId === actor.sessionId &&
    sessionUserId === actor.userId && revision === actor.authorityRevision;
}

function isKnownFixedCode(error) {
  const code = getOwnData(error, 'code');
  return typeof code === 'string' && (INTERNAL_CODE.test(code) || ROOT_CODES.has(code));
}

function safeFailure(error) {
  const lifecycle = getLifecycleFailure(error);
  if (lifecycle) return fixedError(lifecycle.code);
  const materialFailure = getBackupKeyOwnerMaterialFailure(error);
  const materialCode = getOwnData(error, 'code');
  if (materialFailure && materialCode === 'C07B_KEY_UNAVAILABLE') {
    return fixedError('BACKUP_KEY_MATERIAL_UNAVAILABLE');
  }
  if (materialFailure && ROOT_CODES.has(materialCode)) return fixedError(materialCode);
  if (isKnownFixedCode(error)) return fixedError(getOwnData(error, 'code'));
  return fixedError('BACKUP_KEY_UNAVAILABLE');
}

function canonicalSelection(selection) {
  return JSON.stringify({ mode: selection.mode, modelId: selection.modelId, keyId: selection.keyId,
    fingerprint: selection.fingerprint, expectedRevision: selection.expectedRevision });
}

function publicKey(value) {
  return Object.freeze({ keyId: value.keyId, fingerprint: value.fingerprint,
    generation: value.generation, role: value.role, reason: value.reason });
}

function publicExport(value) {
  return Object.freeze({ modelId: value.modelId, purpose: value.purpose, keyId: value.keyId,
    fingerprint: value.fingerprint, keyGeneration: value.keyGeneration, exportId: value.exportId,
    exportGeneration: value.exportGeneration, descriptorVersion: value.descriptorVersion,
    descriptorSha256: value.descriptorSha256, status: value.status });
}

function publicBinding(value) {
  if (!value) return null;
  return parseOwnerBinding(value);
}

function publicOutcome(value) {
  if (!value) return null;
  return Object.freeze({ published: value.published, durable: value.durable,
    quiescent: value.quiescent, cleanupComplete: value.cleanupComplete });
}

function publicOperation(value) {
  const terminal = value.terminalResult;
  return Object.freeze({ opId: value.opId, type: value.request.type, phase: value.phase,
    baseRevision: value.baseRevision, binding: publicBinding(value.binding), outcome: publicOutcome(value.outcome),
    code: terminal ? terminal.code : (value.phase === 'HOLD' ? 'C07C_RECOVERY_REQUIRED' : null),
    modelRevision: terminal ? terminal.modelRevision : value.baseRevision });
}

function statusDto(config, state, status = null) {
  const snapshot = status?.head?.snapshot;
  const keys = snapshot ? snapshot.keys.map(publicKey) : EMPTY_STATUS_ARRAY;
  const exports = snapshot ? snapshot.exports.map(publicExport) : EMPTY_STATUS_ARRAY;
  const operations = status ? status.operations.map(publicOperation) : EMPTY_STATUS_ARRAY;
  const recoveryRequired = state === 'recovery-required' || status?.recoveryRequired === true;
  return Object.freeze({ enabled: config.enabled === true, state: recoveryRequired ? 'recovery-required' : state,
    modelId: config.configured ? config.modelId : null,
    revision: status?.head ? status.head.modelRevision : null,
    keys: Object.freeze(keys), exports: Object.freeze(exports), operations: Object.freeze(operations), recoveryRequired });
}

function sha256(cryptoImpl, value) { return cryptoImpl.createHash('sha256').update(value).digest('hex'); }

function sha256Utf8(cryptoImpl, value) {
  const bytes = Buffer.from(value, 'utf8');
  try { return sha256(cryptoImpl, bytes); }
  finally { bytes.fill(0); }
}

function createBackupKeysService(dependencies) {
  const deps = exactRecord(dependencies, ['config', 'fs', 'Database', 'crypto', 'now',
    'getOwner', 'isOwnerLive', 'verifyPassword']);
  const validConfig = Boolean(deps && isBackupKeyOwnerConfig(deps.config));
  let validEnabledProviders = false;
  if (validConfig) {
    validEnabledProviders = !deps.config.enabled;
    if (deps.config.enabled) {
      try {
        validEnabledProviders = typeof deps.Database === 'function' && !types.isProxy(deps.Database) &&
          deps.crypto !== null && typeof deps.crypto === 'object' && !types.isProxy(deps.crypto) &&
          typeof deps.crypto.randomBytes === 'function' && typeof deps.crypto.createHash === 'function' &&
          typeof deps.crypto.randomUUID === 'function';
      } catch (_) {
        validEnabledProviders = false;
      }
    }
  }
  if (!deps || !validConfig || !validEnabledProviders || deps.fs === null || typeof deps.fs !== 'object' ||
      types.isProxy(deps.fs) || typeof deps.now !== 'function' || types.isProxy(deps.now) ||
      typeof deps.getOwner !== 'function' || types.isProxy(deps.getOwner) ||
      typeof deps.isOwnerLive !== 'function' || types.isProxy(deps.isOwnerLive) ||
      typeof deps.verifyPassword !== 'function' || types.isProxy(deps.verifyPassword)) {
    throw fixedError('BACKUP_KEY_INVALID_CONFIGURATION');
  }
  const { config, fs, Database, crypto, now, getOwner, isOwnerLive, verifyPassword } = deps;
  const roots = config.enabled
    ? createBackupKeyOwnerRoots({ config, fsImpl: fs, uid: process.getuid() }) : null;
  const authority = createBackupKeyOwnerAuthority({ modelId: config.configured ? config.modelId : null,
    getOwner, isOwnerLive });
  let confirmation = config.enabled
    ? createBackupKeyOwnerConfirmation({ config, crypto, now }) : null;
  const selectedAuthorities = new WeakMap();
  const managedRestoreSettlements = new WeakMap();
  let composition = null;
  let closed = false;
  let activeWork = 0;

  function assertOpen() {
    if (closed) throw lifecycleError('CLOSED');
  }

  function beginWork() {
    assertOpen();
    activeWork++;
    return () => { activeWork--; };
  }

  function requireOwner(req) {
    let actor;
    try { actor = validActor(getOwner(req)); }
    catch (_) { actor = null; }
    if (!actor || !authority.isCurrentOwner(req, actor)) throw fixedError('BACKUP_KEY_OWNER_REQUIRED');
    return actor;
  }

  function requireEnabled() {
    if (!config.enabled) throw fixedError(config.state === 'disabled'
      ? 'BACKUP_KEY_MANAGEMENT_DISABLED' : 'BACKUP_KEY_NOT_CONFIGURED');
  }

  function requireStandalone(request) {
    if (request.type !== 'RESTORE_MATERIAL' || request.expectedRevision !== 0) {
      throw fixedError('BACKUP_KEY_MANAGEMENT_DISABLED');
    }
    try {
      if (crypto === null || typeof crypto !== 'object' || types.isProxy(crypto) ||
          typeof crypto.randomBytes !== 'function' || typeof crypto.createHash !== 'function') {
        throw fixedError('BACKUP_KEY_MANAGEMENT_DISABLED');
      }
    } catch (_) { throw fixedError('BACKUP_KEY_MANAGEMENT_DISABLED'); }
  }

  function createComposition() {
    if (composition) return composition;
    const assertAuthority = authority.assertAuthority;
    const store = createBackupKeyOwnerStore({ roots, Database, fsImpl: fs });
    const material = createBackupKeyOwnerMaterial({ roots, fsImpl: fs, crypto, assertAuthority },
      context => managedRestoreSettlements.get(context));
    const model = createKeyLifecycleModel({ assertAuthority });
    const coordinator = createBackupKeyOwnerCoordinator({ store, model, material,
      getMaterialFailure: getBackupKeyOwnerMaterialFailure, assertAuthority });
    composition = Object.freeze({ store, material, coordinator });
    return composition;
  }

  function statusContext(req, actor) {
    const context = authority.mint(req, actor, { kind: 'status', query: Object.freeze({}) });
    if (!context) throw fixedError('BACKUP_KEY_OWNER_REQUIRED');
    return context;
  }

  function readLifecycleStatus(req, actor) {
    const comp = createComposition();
    return comp.coordinator.status({}, statusContext(req, actor));
  }

  function status(req) {
    assertOpen();
    const actor = requireOwner(req);
    if (!config.enabled) return statusDto(config, config.state);
    const rootState = roots.inspect();
    if (rootState.state !== 'initialized') return statusDto(config, rootState.state);
    let statusValue;
    try { statusValue = readLifecycleStatus(req, actor); }
    catch (error) {
      const lifecycle = getLifecycleFailure(error);
      if (lifecycle?.code === 'C07C_AUTHORITY_REQUIRED' ||
          getOwnData(error, 'code') === 'BACKUP_KEY_OWNER_REQUIRED') {
        throw fixedError('BACKUP_KEY_OWNER_REQUIRED');
      }
      return statusDto(config, 'recovery-required');
    }
    return statusDto(config, 'ready', statusValue);
  }

  function readConfirmationEnvelope(body) {
    const record = exactRecord(body, ['request', 'password']);
    if (!record || typeof record.password !== 'string' || Buffer.byteLength(record.password, 'utf8') > 1024) {
      throw fixedError('BACKUP_KEY_INVALID_INPUT');
    }
    const request = parseOwnerActionRequest(record.request);
    return { request, password: record.password };
  }

  function stripBodyField(body, field) {
    if (body === null || typeof body !== 'object' || types.isProxy(body)) return false;
    if (!Object.hasOwn(body, field)) return true;
    const descriptor = Object.getOwnPropertyDescriptor(body, field);
    if (Reflect.deleteProperty(body, field)) return true;
    if (descriptor.writable === true) { body[field] = undefined; return true; }
    return false;
  }

  async function confirm(req, body) {
    let finishWork;
    try { finishWork = beginWork(); }
    catch (error) { stripBodyField(body, 'password'); throw error; }
    try {
    let actor;
    try {
      actor = requireOwner(req);
      if (config.state !== 'disabled') requireEnabled();
    } catch (error) {
      stripBodyField(body, 'password');
      throw error;
    }
    let envelope;
    try { envelope = readConfirmationEnvelope(body); }
    catch (error) {
      stripBodyField(body, 'password');
      throw error;
    }
    let password = envelope.password;
    try {
      if (!stripBodyField(body, 'password')) throw fixedError('BACKUP_KEY_INVALID_INPUT');
      if (!config.enabled) {
        requireStandalone(envelope.request);
        confirmation ||= createStandaloneRecoveryConfirmation({ crypto, now });
      }
      const admitted = confirmation.admit(actor, req?.ip);
      if (admitted !== true) throw fixedError('BACKUP_KEY_CONFIRM_RATE_LIMITED', {
        retryAfter: confirmation.retryAfter()
      });
      let verified;
      try { verified = await verifyPassword({ password, sessionId: actor.sessionId }); }
      catch (_) { verified = null; }
      if (!verifyNativeResult(verified, actor) || !authority.isCurrentOwner(req, actor)) {
        throw fixedError('BACKUP_KEY_CONFIRMATION_FAILED');
      }
      const issued = confirmation.issue(actor, config.enabled ? config.modelId : STANDALONE_MODEL, PURPOSE,
        canonicalOwnerRequest(envelope.request));
      if (!issued) throw fixedError('BACKUP_KEY_CONFIRM_CAPACITY');
      return issued;
    } finally { password = undefined; }
    } finally { finishWork(); }
  }

  function readOperationEnvelope(body) {
    const record = exactRecord(body, ['request', 'grant']);
    if (!record || typeof record.grant !== 'string' || record.grant.length > 128) {
      throw fixedError('BACKUP_KEY_INVALID_INPUT');
    }
    return { request: parseOwnerActionRequest(record.request), grant: record.grant };
  }

  function consumeGrant(req, actor, grant, request) {
    const accepted = confirmation && confirmation.consume(grant, actor, config.modelId, PURPOSE,
      canonicalOwnerRequest(request));
    if (!accepted || !authority.isCurrentOwner(req, actor)) {
      throw fixedError('BACKUP_KEY_CONFIRMATION_REQUIRED');
    }
  }

  function makeOperationSpecification(request, statusValue) {
    const snapshot = statusValue?.head?.snapshot;
    const specification = { kind: 'operation', request, snapshot };
    if (request.type === 'CREATE_CANDIDATE' && snapshot) {
      specification.expectedKeyGeneration = snapshot.keys.length + 1;
    }
    if (request.type === 'EXPORT_RECOVERY') {
      const key = snapshot?.keys.find(item => item.keyId === request.keyId);
      if (key) {
        specification.exportDescription = Object.freeze({ modelId: config.modelId, purpose: PURPOSE,
          keyId: key.keyId, fingerprint: key.fingerprint, keyGeneration: key.generation,
          exportId: request.exportId, exportGeneration: snapshot.exports.length + 1, descriptorVersion: 1 });
      }
    }
    return specification;
  }

  function operationReceipt(value) {
    return Object.freeze({ opId: value.opId, type: value.type, code: value.code,
      modelRevision: value.modelRevision, identity: value.identity ? Object.freeze({ ...value.identity }) : null,
      binding: value.binding ? publicBinding(value.binding) : null });
  }

  async function operate(req, body) {
    let finishWork;
    try { finishWork = beginWork(); }
    catch (error) { stripBodyField(body, 'grant'); throw error; }
    try {
    let actor;
    try {
      actor = requireOwner(req);
      requireEnabled();
    } catch (error) {
      stripBodyField(body, 'grant');
      throw error;
    }
    let envelope;
    try { envelope = readOperationEnvelope(body); }
    finally { stripBodyField(body, 'grant'); }
    const { request } = envelope;
    if (request.type !== 'INITIALIZE' && !ALLOWED_LIFECYCLE_TYPES.has(request.type)) {
      throw fixedError('BACKUP_KEY_INVALID_INPUT');
    }
    consumeGrant(req, actor, envelope.grant, request);
    if (!authority.isCurrentOwner(req, actor)) throw fixedError('BACKUP_KEY_OWNER_REQUIRED');

    if (request.type === 'INITIALIZE') {
      const rootState = roots.inspect();
      if (rootState.state === 'recovery-required') throw lifecycleError('RECOVERY_REQUIRED');
      if (rootState.state === 'not-initialized') {
        try { roots.initialize(); }
        catch (error) { throw safeFailure(error); }
        const context = authority.mint(req, actor, { kind: 'initialize' });
        if (!context) throw fixedError('BACKUP_KEY_OWNER_REQUIRED');
        try {
          const initialized = createComposition().coordinator.initialize(context);
          return statusDto(config, 'ready', initialized);
        } catch (error) { throw safeFailure(error); }
      }
      let existing;
      try { existing = readLifecycleStatus(req, actor); }
      catch (error) { throw safeFailure(error); }
      return statusDto(config, 'ready', existing);
    }

    const rootState = roots.inspect();
    if (rootState.state === 'not-initialized') throw lifecycleError('NOT_INITIALIZED');
    if (rootState.state !== 'initialized') throw lifecycleError('RECOVERY_REQUIRED');
    let current;
    try { current = readLifecycleStatus(req, actor); }
    catch (error) { throw safeFailure(error); }
    const context = authority.mint(req, actor, makeOperationSpecification(request, current));
    if (!context) throw fixedError('BACKUP_KEY_OWNER_REQUIRED');
    try { return operationReceipt(await createComposition().coordinator.execute(request, context)); }
    catch (error) { throw safeFailure(error); }
    } finally { finishWork(); }
  }

  function loadReadyStatus(req, actor) {
    requireEnabled();
    const rootState = roots.inspect();
    if (rootState.state === 'not-initialized') throw lifecycleError('NOT_INITIALIZED');
    if (rootState.state !== 'initialized') throw lifecycleError('RECOVERY_REQUIRED');
    const value = readLifecycleStatus(req, actor);
    return value;
  }

  function selectExport(req, selectionValue) {
    assertOpen();
    const actor = requireOwner(req);
    requireEnabled();
    const selection = parseOwnerSelection(selectionValue);
    if (selection.modelId !== config.modelId) throw lifecycleError('INVALID_INPUT');
    let current;
    try { current = loadReadyStatus(req, actor); }
    catch (error) { throw safeFailure(error); }
    if (current.recoveryRequired || current.head.modelRevision !== selection.expectedRevision) {
      throw lifecycleError('REVISION_MISMATCH');
    }
    const key = current.head.snapshot.keys.find(item => item.keyId === selection.keyId);
    if (!key || key.role !== 'active' || key.fingerprint !== selection.fingerprint) {
      throw lifecycleError('INVALID_TRANSITION');
    }
    const authorityToken = Object.freeze(Object.create(null));
    selectedAuthorities.set(authorityToken, { req, actor, selection, used: false, jobId: null });
    return Object.freeze({ authority: authorityToken, selection });
  }

  function withLeaseCallback(use, callbackState) {
    return async function useLeaseMaterial(value) {
      callbackState.called++;
      try {
        await use(value);
        callbackState.completed = true;
      } catch (error) {
        callbackState.failed = true;
        callbackState.error = error;
        throw error;
      }
    };
  }

  function accountLeaseFailure(error, callbackState) {
    if (callbackState.failed) throw callbackState.error;
    if (callbackState.completed) throw fixedError('BACKUP_KEY_ACCOUNTING_UNCERTAIN');
    throw safeFailure(error);
  }

  async function withExportMaterial(authorityToken, selectionValue, jobId, use) {
    const finishWork = beginWork();
    try {
    requireEnabled();
    const selected = selectedAuthorities.get(authorityToken);
    const selection = parseOwnerSelection(selectionValue);
    if (!selected || selected.used || !validUuid(jobId) || typeof use !== 'function' || types.isProxy(use) ||
        canonicalSelection(selection) !== canonicalSelection(selected.selection)) {
      throw fixedError('BACKUP_KEY_AUTHORITY_REQUIRED');
    }
    if (!authority.isCurrentOwner(selected.req, selected.actor)) throw fixedError('BACKUP_KEY_OWNER_REQUIRED');
    selected.used = true;
    selected.jobId = jobId;
    let current;
    try { current = loadReadyStatus(selected.req, selected.actor); }
    catch (error) { throw safeFailure(error); }
    if (current.head.modelRevision !== selection.expectedRevision) throw lifecycleError('REVISION_MISMATCH');
    const key = current.head.snapshot.keys.find(item => item.keyId === selection.keyId);
    if (!key || key.role !== 'active' || key.fingerprint !== selection.fingerprint) {
      throw lifecycleError('INVALID_TRANSITION');
    }
    let opId;
    try { opId = crypto.randomUUID(); }
    catch (_) { throw fixedError('BACKUP_KEY_UNAVAILABLE'); }
    if (!validUuid(opId)) throw fixedError('BACKUP_KEY_UNAVAILABLE');
    const leaseRequest = Object.freeze({ opId, expectedRevision: selection.expectedRevision,
      type: 'LEASE_ENCRYPT', keyId: selection.keyId });
    const context = authority.mint(selected.req, selected.actor, { kind: 'export-material', leaseRequest,
      materialIdentity: Object.freeze({ modelId: config.modelId, purpose: PURPOSE,
        keyId: selection.keyId, fingerprint: selection.fingerprint }), jobId });
    if (!context) throw fixedError('BACKUP_KEY_OWNER_REQUIRED');
    const callbackState = { called: 0, completed: false, failed: false, error: undefined };
    try {
      await createComposition().coordinator.withMaterial({ opId, expectedRevision: selection.expectedRevision,
        keyId: selection.keyId, usage: 'encrypt' }, context, withLeaseCallback(use, callbackState));
      if (callbackState.called !== 1 || !callbackState.completed) throw fixedError('BACKUP_KEY_MATERIAL_UNAVAILABLE');
      return undefined;
    } catch (error) { accountLeaseFailure(error, callbackState); }
    } finally { finishWork(); }
  }

  function requestBindingAndSnapshot(req, actor, selection) {
    if (selection.modelId !== config.modelId) throw lifecycleError('INVALID_INPUT');
    const current = loadReadyStatus(req, actor);
    if (current.head.modelRevision !== selection.expectedRevision) throw lifecycleError('REVISION_MISMATCH');
    const key = current.head.snapshot.keys.find(item => item.keyId === selection.keyId);
    if (!key || (key.role !== 'active' && key.role !== 'decrypt-only') ||
        key.fingerprint !== selection.fingerprint) {
      throw lifecycleError('INVALID_TRANSITION');
    }
    return { current, key };
  }

  function confirmationForRestore(req, value, actor, binding, sourceSha256, expectedRevision) {
    const confirmationRecord = exactRecord(value, ['request', 'grant']);
    if (!confirmationRecord || typeof confirmationRecord.grant !== 'string' ||
        confirmationRecord.grant.length > 128) throw fixedError('BACKUP_KEY_CONFIRMATION_REQUIRED');
    const request = parseOwnerActionRequest(confirmationRecord.request);
    if (request.type !== 'RESTORE_MATERIAL' || request.jobId !== binding.jobId ||
        request.sha256 !== binding.sha256 || request.phase !== binding.phase ||
        request.sourceSha256 !== sourceSha256 || request.expectedRevision !== expectedRevision) {
      throw fixedError('BACKUP_KEY_CONFIRMATION_REQUIRED');
    }
    if (!confirmation?.consume(confirmationRecord.grant, actor, config.enabled ? config.modelId : STANDALONE_MODEL, PURPOSE,
      canonicalOwnerRequest(request)) || !authority.isCurrentOwner(req, actor)) {
      throw fixedError('BACKUP_KEY_CONFIRMATION_REQUIRED');
    }
    return request;
  }

  async function withManagedRestore(req, actor, binding, selection, confirmationValue, use,
    settlementOptions) {
    requireEnabled();
    const { current } = requestBindingAndSnapshot(req, actor, selection);
    const sourceSha256 = sha256Utf8(crypto, canonicalSelection(selection));
    const confirmationRequest = confirmationForRestore(req, confirmationValue, actor, binding,
      sourceSha256, selection.expectedRevision);
    const leaseRequest = Object.freeze({ opId: confirmationRequest.opId, expectedRevision: selection.expectedRevision,
      type: 'LEASE_DECRYPT', keyId: selection.keyId });
    const context = authority.mint(req, actor, { kind: 'restore-managed', leaseRequest,
      materialIdentity: Object.freeze({ modelId: config.modelId, purpose: PURPOSE,
        keyId: selection.keyId, fingerprint: selection.fingerprint }),
      jobId: binding.jobId, sha256: binding.sha256, phase: binding.phase });
    if (!context) throw fixedError('BACKUP_KEY_OWNER_REQUIRED');
    if (settlementOptions) {
      const notify = settlementOptions.onAccountingUncertain;
      const onAccountingUncertain = notify ? () => {
        try { Reflect.apply(notify, undefined, [ACCOUNTING_UNCERTAIN_WARNING]); }
        catch (_) { /* notification must not alter lease settlement */ }
      } : null;
      managedRestoreSettlements.set(context, Object.freeze({
        readSettlement: settlementOptions.readSettlement, onAccountingUncertain
      }));
    }
    const callbackState = { called: 0, completed: false, failed: false, error: undefined };
    try {
      await createComposition().coordinator.withMaterial({ opId: confirmationRequest.opId,
        expectedRevision: current.head.modelRevision, keyId: selection.keyId, usage: 'decrypt' },
      context, withLeaseCallback(use, callbackState));
      if (callbackState.called !== 1 || !callbackState.completed) throw fixedError('BACKUP_KEY_MATERIAL_UNAVAILABLE');
      return undefined;
    } catch (error) { accountLeaseFailure(error, callbackState); }
    finally { if (settlementOptions) managedRestoreSettlements.delete(context); }
  }

  async function withRecoveryRestore(req, actor, binding, recoveryText, confirmationValue, use) {
    if (!config.enabled) {
      if (config.state !== 'disabled') requireEnabled();
      let request;
      try { request = parseOwnerActionRequest(getOwnData(confirmationValue, 'request')); }
      catch (_) { throw fixedError('BACKUP_KEY_MANAGEMENT_DISABLED'); }
      requireStandalone(request);
    }
    if (typeof recoveryText !== 'string' || Buffer.byteLength(recoveryText, 'utf8') > 8 * 1024) {
      throw fixedError('BACKUP_KEY_INVALID_INPUT');
    }
    const bytes = Buffer.from(recoveryText, 'utf8');
    let handle;
    try {
      if (bytes.toString('utf8') !== recoveryText) throw fixedError('BACKUP_KEY_INVALID_INPUT');
      handle = decodeRecoveryCandidateSource(bytes, crypto);
      const sourceSha256 = sha256(crypto, bytes);
      confirmationForRestore(req, confirmationValue, actor, binding, sourceSha256, 0);
      if (!authority.isCurrentOwner(req, actor)) throw fixedError('BACKUP_KEY_OWNER_REQUIRED');
    } catch (error) {
      handle?.release();
      bytes.fill(0);
      if (isKnownFixedCode(error) || getLifecycleFailure(error)) throw safeFailure(error);
      throw fixedError('BACKUP_KEY_RECOVERY_FILE_INVALID');
    }
    try { await use(handle.material); }
    finally {
      handle.release();
      bytes.fill(0);
    }
    return undefined;
  }

  async function withPassphraseRestore(req, actor, passphrase, use) {
    if (typeof passphrase !== 'string' || Buffer.byteLength(passphrase, 'utf8') > 1024) {
      throw fixedError('BACKUP_KEY_INVALID_INPUT');
    }
    if (!authority.isCurrentOwner(req, actor)) throw fixedError('BACKUP_KEY_OWNER_REQUIRED');
    const bytes = Buffer.from(passphrase, 'utf8');
    try { await use(bytes); }
    finally { bytes.fill(0); }
    return undefined;
  }

  async function withRestoreMaterial(req, bindingValue, use, settlementOptionsValue) {
    const settlementOptions = settlementOptionsValue === undefined
      ? undefined : readRestoreSettlementOptions(settlementOptionsValue);
    if (settlementOptionsValue !== undefined && !settlementOptions) {
      stripOwnerRestoreFields(req?.body);
      throw fixedError('BACKUP_KEY_INVALID_INPUT');
    }
    let finishWork;
    try { finishWork = beginWork(); }
    catch (error) { stripOwnerRestoreFields(req?.body); throw error; }
    try {
    const stripped = stripOwnerRestoreFields(req?.body);
    if (!stripped.valid) throw fixedError('BACKUP_KEY_INVALID_INPUT');
    const actor = requireOwner(req);
    const binding = parseOwnerRestoreBinding(bindingValue);
    if (typeof use !== 'function' || types.isProxy(use)) throw fixedError('BACKUP_KEY_INVALID_INPUT');
    const values = stripped.values;
    const sourceNames = ['passphrase', 'managedKey', 'recoveryFile'].filter(field => Object.hasOwn(values, field));
    if (sourceNames.length !== 1) throw fixedError('BACKUP_KEY_INVALID_INPUT');
    const source = sourceNames[0];
      if (source === 'passphrase') {
        if (Object.hasOwn(values, 'keyConfirmation')) throw fixedError('BACKUP_KEY_INVALID_INPUT');
      return await withPassphraseRestore(req, actor, values.passphrase, use);
    }
    if (!Object.hasOwn(values, 'keyConfirmation')) throw fixedError('BACKUP_KEY_CONFIRMATION_REQUIRED');
    if (source === 'managedKey') {
      const selection = parseOwnerSelection(values.managedKey);
      return await withManagedRestore(req, actor, binding, selection, values.keyConfirmation, use,
        settlementOptions);
    }
    return await withRecoveryRestore(req, actor, binding, values.recoveryFile, values.keyConfirmation, use);
    } finally { finishWork(); }
  }

  async function download(req, body, useBytes) {
    let finishWork;
    try { finishWork = beginWork(); }
    catch (error) { stripBodyField(body, 'grant'); throw error; }
    try {
    let actor;
    try {
      actor = requireOwner(req);
      requireEnabled();
      if (typeof useBytes !== 'function' || types.isProxy(useBytes)) throw fixedError('BACKUP_KEY_INVALID_INPUT');
    } catch (error) {
      stripBodyField(body, 'grant');
      throw error;
    }
    const record = exactRecord(body, ['request', 'grant']);
    if (!record || typeof record.grant !== 'string' || record.grant.length > 128) {
      stripBodyField(body, 'grant');
      throw fixedError('BACKUP_KEY_INVALID_INPUT');
    }
    stripBodyField(body, 'grant');
    const request = parseOwnerActionRequest(record.request);
    if (request.type !== 'DOWNLOAD_RECOVERY' || req?.params?.exportId !== request.binding.exportId) {
      throw fixedError('BACKUP_KEY_INVALID_INPUT');
    }
    if (!confirmation.consume(record.grant, actor, config.modelId, PURPOSE, canonicalOwnerRequest(request)) ||
        !authority.isCurrentOwner(req, actor)) throw fixedError('BACKUP_KEY_CONFIRMATION_REQUIRED');
    let current;
    try { current = loadReadyStatus(req, actor); }
    catch (error) { throw safeFailure(error); }
    if (current.head.modelRevision !== request.expectedRevision) throw lifecycleError('REVISION_MISMATCH');
    const matchingExport = current.head.snapshot.exports.find(item => item.exportId === request.binding.exportId &&
      item.keyId === request.binding.keyId);
    const matchingBinding = matchingExport && Object.freeze({ modelId: matchingExport.modelId,
      purpose: matchingExport.purpose, keyId: matchingExport.keyId, fingerprint: matchingExport.fingerprint,
      keyGeneration: matchingExport.keyGeneration, exportId: matchingExport.exportId,
      exportGeneration: matchingExport.exportGeneration, descriptorVersion: matchingExport.descriptorVersion,
      descriptorSha256: matchingExport.descriptorSha256 });
    if (!matchingExport || (matchingExport.status !== 'published' && matchingExport.status !== 'acknowledged') ||
        !sameOwnerBinding(matchingBinding, request.binding)) {
      throw lifecycleError('INVALID_TRANSITION');
    }
    const context = authority.mint(req, actor, { kind: 'download', request,
      recoveryBinding: request.binding });
    if (!context) throw fixedError('BACKUP_KEY_OWNER_REQUIRED');
    const callbackState = { completed: false, failed: false, error: undefined };
    try {
      await createComposition().material.withRecoveryArtifact(request.binding, context,
        async bytes => {
          try { await useBytes(bytes); callbackState.completed = true; }
          catch (error) { callbackState.failed = true; callbackState.error = error; throw error; }
        });
      return undefined;
    } catch (error) { accountLeaseFailure(error, callbackState); }
    } finally { finishWork(); }
  }

  function close() {
    if (activeWork > 0) throw lifecycleError('UNSETTLED');
    if (closed) return composition ? composition.coordinator.close() : undefined;
    if (!composition) {
      closed = true;
      confirmation?.close();
      return undefined;
    }
    try {
      return composition.coordinator.close();
    } finally {
      closed = true;
      confirmation?.close();
    }
  }

  return Object.freeze({ status, confirm, operate, download, selectExport, withExportMaterial,
    withRestoreMaterial, close });
}

module.exports = { createBackupKeysService };
