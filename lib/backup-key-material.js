'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { types } = require('node:util');
const { authProtectedPathInfo } = require('./auth-data-protection');
const {
  validateIdentity,
  validateDescription,
  validateBinding,
  encodeProtectedCandidate,
  encodeRecoveryCandidate,
  decodeProtectedCandidate,
  decodeRecoveryCandidate,
  descriptorSha256,
  getArtifactFailure,
  MAX_ARTIFACT_BYTES
} = require('./backup-recovery-artifact');
const {
  createRootSession,
  assertLeafAbsent,
  readPrivateFile,
  publishCreateOnly,
  getPublicationFailure
} = require('./backup-key-file-publication');
const {
  isBackupKeyOwnerRoots,
  getBackupKeyOwnerRootPaths,
  assertBackupKeyOwnerRoots,
  currentBackupKeyOwnerDataRoots
} = require('./backup-key-owner-roots');

const PURPOSE = 'portable-backup';
const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const CONFIG_FIELDS = ['modelId', 'notesDir', 'protectedRoot', 'recoveryRoot', 'dataRoots', 'assertAuthority', 'fsImpl'];
const KEY_FILE_SUFFIX = '.key';
const RECOVERY_FILE_SUFFIX = '.recovery.key';
const outcomes = new WeakMap();
const EMPTY_OUTCOME = Object.freeze({ published: false, durable: false, quiescent: true, cleanupComplete: true });
const UNKNOWN_RESTORE_SETTLEMENT = Object.freeze({ published: false, durable: false,
  quiescent: false, cleanupComplete: false });
const RESTORE_SETTLEMENT_FIELDS = Object.freeze(['readSettlement', 'onAccountingUncertain']);
const RESTORE_SETTLEMENT_REPORT_FIELDS = Object.freeze(['quiescent', 'cleanupComplete']);

function isId(value) { return typeof value === 'string' && value.length === 36 && ID.test(value); }

function freezeOutcome(value = EMPTY_OUTCOME) {
  return Object.freeze({ published: value.published, durable: value.durable === true,
    quiescent: value.quiescent === true, cleanupComplete: value.cleanupComplete === true });
}

function makeError(code, status = EMPTY_OUTCOME) {
  const error = new Error(code);
  error.code = code;
  outcomes.set(error, freezeOutcome(status));
  return error;
}

function getKeyAdapterFailure(error) {
  const value = outcomes.get(error);
  return value ? freezeOutcome(value) : undefined;
}

function exactDataRecord(value, fields) {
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

function readRestoreSettlementBinding(value) {
  const record = exactDataRecord(value, RESTORE_SETTLEMENT_FIELDS);
  if (!record || typeof record.readSettlement !== 'function' || types.isProxy(record.readSettlement) ||
      (record.onAccountingUncertain !== null &&
       (typeof record.onAccountingUncertain !== 'function' || types.isProxy(record.onAccountingUncertain)))) {
    return { safe: false, outcome: UNKNOWN_RESTORE_SETTLEMENT, onAccountingUncertain: null };
  }
  let report;
  try { report = Reflect.apply(record.readSettlement, undefined, []); }
  catch { return { safe: false, outcome: UNKNOWN_RESTORE_SETTLEMENT,
    onAccountingUncertain: record.onAccountingUncertain }; }
  const settlement = exactDataRecord(report, RESTORE_SETTLEMENT_REPORT_FIELDS);
  if (!settlement || typeof settlement.quiescent !== 'boolean' ||
      typeof settlement.cleanupComplete !== 'boolean') {
    return { safe: false, outcome: UNKNOWN_RESTORE_SETTLEMENT,
      onAccountingUncertain: record.onAccountingUncertain };
  }
  const outcome = freezeOutcome({ published: false, durable: false,
    quiescent: settlement.quiescent, cleanupComplete: settlement.cleanupComplete });
  return { safe: settlement.quiescent && settlement.cleanupComplete, outcome,
    onAccountingUncertain: record.onAccountingUncertain };
}

function inspectRestoreSettlement(lookup, context) {
  if (lookup === undefined) return undefined;
  let binding;
  try { binding = lookup(context); }
  catch { return { safe: false, outcome: UNKNOWN_RESTORE_SETTLEMENT, onAccountingUncertain: null }; }
  if (binding === undefined) return undefined;
  return readRestoreSettlementBinding(binding);
}

function failed(code) { throw makeError(code); }

function rawRecord(value, fields) {
  if (types.isProxy(value) || value === null || typeof value !== 'object') failed('C07B_INVALID_INPUT');
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) failed('C07B_INVALID_INPUT');
  const keys = Reflect.ownKeys(value);
  if (keys.some(key => typeof key !== 'string')) failed('C07B_INVALID_INPUT');
  const allowed = new Set(fields);
  const optionalFs = fields === CONFIG_FIELDS && !Object.hasOwn(value, 'fsImpl');
  if (keys.length !== fields.length - (optionalFs ? 1 : 0)) failed('C07B_INVALID_INPUT');
  const descriptors = Object.getOwnPropertyDescriptors(value);
  const copy = Object.create(null);
  for (const key of keys) {
    if (!allowed.has(key)) failed('C07B_INVALID_INPUT');
    const descriptor = descriptors[key];
    if (!descriptor || !descriptor.enumerable || !Object.hasOwn(descriptor, 'value')) failed('C07B_INVALID_INPUT');
    copy[key] = descriptor.value;
  }
  return copy;
}

function copyDataRoots(value) {
  if (types.isProxy(value) || !Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype) {
    failed('C07B_INVALID_INPUT');
  }
  const length = Object.getOwnPropertyDescriptor(value, 'length').value;
  if (length < 1 || length > 64) failed('C07B_INVALID_INPUT');
  const keys = Reflect.ownKeys(value);
  if (keys.length !== length + 1) failed('C07B_INVALID_INPUT');
  const descriptors = Object.getOwnPropertyDescriptors(value);
  const roots = [];
  for (let index = 0; index < length; index++) {
    const descriptor = descriptors[String(index)];
    if (!descriptor || !descriptor.enumerable || !Object.hasOwn(descriptor, 'value') ||
        typeof descriptor.value !== 'string') failed('C07B_INVALID_INPUT');
    roots.push(descriptor.value);
  }
  return Object.freeze(roots);
}

function isCanonicalPath(value) {
  return typeof value === 'string' && value.length > 0 && path.isAbsolute(value) && path.resolve(value) === value;
}

function validateConfiguration(value) {
  const options = rawRecord(value, CONFIG_FIELDS);
  if (!isId(options.modelId) || !isCanonicalPath(options.notesDir) ||
      !isCanonicalPath(options.protectedRoot) || !isCanonicalPath(options.recoveryRoot) ||
      typeof options.assertAuthority !== 'function' || types.isProxy(options.assertAuthority)) failed('C07B_INVALID_INPUT');
  const dataRoots = copyDataRoots(options.dataRoots);
  if (dataRoots.some(root => !isCanonicalPath(root)) || new Set(dataRoots).size !== dataRoots.length ||
      !dataRoots.includes(options.notesDir)) failed('C07B_INVALID_INPUT');
  const authDir = authProtectedPathInfo(options.notesDir).authDir;
  if (options.protectedRoot !== path.join(authDir, 'backup-keys')) failed('C07B_INVALID_INPUT');
  for (const sourceRoot of dataRoots) {
    if (pathWithin(sourceRoot, options.recoveryRoot) || pathWithin(options.recoveryRoot, sourceRoot)) {
      failed('C07B_INVALID_INPUT');
    }
    if (sourceRoot !== options.notesDir &&
        (pathWithin(sourceRoot, options.protectedRoot) || pathWithin(options.protectedRoot, sourceRoot))) {
      failed('C07B_INVALID_INPUT');
    }
  }
  const fsImpl = Object.hasOwn(options, 'fsImpl') ? options.fsImpl : fs;
  if (types.isProxy(fsImpl) || fsImpl === null || typeof fsImpl !== 'object') failed('C07B_INVALID_INPUT');
  return Object.freeze({ modelId: options.modelId, notesDir: options.notesDir,
    protectedRoot: options.protectedRoot, recoveryRoot: options.recoveryRoot,
    dataRoots, assertAuthority: options.assertAuthority, fsImpl });
}

function pathWithin(parent, child) {
  const relative = path.relative(parent, child);
  return relative === '' || (!!relative && relative !== '..' &&
    !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

function ownOutcome(error) {
  const own = outcomes.get(error);
  if (own) return { code: error.code, outcome: own };
  const published = getPublicationFailure(error);
  if (published) return published;
  const artifact = getArtifactFailure(error);
  if (artifact) return { code: artifact.code, outcome: EMPTY_OUTCOME };
  return { code: 'C07B_IO_FAILED', outcome: EMPTY_OUTCOME };
}

function mergeOutcome(current, incoming) {
  const published = current.published === true || incoming.published === true ? true :
    (current.published === null || incoming.published === null ? null : false);
  return freezeOutcome({
    published,
    durable: published === true && (current.published === true
      ? current.durable && incoming.durable === true : incoming.durable === true),
    quiescent: current.quiescent && incoming.quiescent === true,
    cleanupComplete: current.cleanupComplete && incoming.cleanupComplete === true
  });
}

function mustFence(value) {
  return !value.quiescent || !value.cleanupComplete || value.published === null ||
    (value.published === true && !value.durable);
}

function frozenFields(source, fields) {
  const binding = {};
  for (const field of fields) binding[field] = source[field];
  return Object.freeze(binding);
}

function validCryptoPort(value) {
  return value !== null && typeof value === 'object' && !types.isProxy(value) &&
    typeof value.randomBytes === 'function' && typeof value.createHash === 'function';
}

function createKeyAdapter(input, cryptoImpl, getDataRoots, getRestoreSettlement) {
  if (!validCryptoPort(cryptoImpl) || (getRestoreSettlement !== undefined &&
      (typeof getRestoreSettlement !== 'function' || types.isProxy(getRestoreSettlement)))) {
    throw makeError('C07B_INVALID_INPUT');
  }
  let config;
  try { config = validateConfiguration(input); }
  catch (_) { throw makeError('C07B_INVALID_INPUT'); }
  let busy = false;
  let fenced = false;
  let latchedOutcome;
  const pins = { protectedRoot: null, recoveryRoot: null };

  async function rooted(operation, disposeResult) {
    let session;
    let result;
    let primary;
    let currentOutcome = freezeOutcome();
    let failureCode = 'C07B_IO_FAILED';
    try {
      session = createRootSession({ fsImpl: config.fsImpl, notesDir: config.notesDir,
        protectedRoot: config.protectedRoot, recoveryRoot: config.recoveryRoot,
        dataRoots: getDataRoots ? getDataRoots() : config.dataRoots, pins });
      session.assertPlacement();
      if (getDataRoots) getDataRoots();
      result = await operation(session, value => { currentOutcome = freezeOutcome(value); });
      session.assertPlacement();
      if (getDataRoots) getDataRoots();
    } catch (error) {
      primary = error;
      const info = ownOutcome(error);
      currentOutcome = mergeOutcome(currentOutcome, info.outcome);
      failureCode = info.code;
    }
    if (session) {
      try { session.close(); }
      catch (error) {
        const info = ownOutcome(error);
        currentOutcome = mergeOutcome(currentOutcome, info.outcome);
        currentOutcome = freezeOutcome({ ...currentOutcome, durable: currentOutcome.published === true ? false : currentOutcome.durable,
          quiescent: false });
        primary = error;
        failureCode = 'C07B_UNSETTLED';
      }
    }
    if (primary) {
      if (result !== undefined && disposeResult) {
        try { disposeResult(result); } catch (_) {}
      }
      throw makeError(failureCode, currentOutcome);
    }
    return result;
  }

  async function invoke(action, binding, context, operation) {
    if (busy) throw makeError('C07B_BUSY');
    if (fenced) throw makeError('C07B_UNSETTLED', latchedOutcome);
    busy = true;
    try {
      let authorized;
      try { authorized = config.assertAuthority(context, action, binding); }
      catch (_) { throw makeError('C07B_AUTHORITY_REQUIRED'); }
      if (authorized !== true) throw makeError('C07B_AUTHORITY_REQUIRED');
      return await operation();
    } catch (error) {
      const info = ownOutcome(error);
      const failureOutcome = info.outcome;
      const code = info.code;
      if (mustFence(failureOutcome)) {
        fenced = true;
        latchedOutcome = freezeOutcome(failureOutcome);
      }
      throw makeError(code, failureOutcome);
    } finally { busy = false; }
  }

  function assertAdapterIdentity(identity) {
    if (identity.modelId !== config.modelId || identity.purpose !== PURPOSE) failed('C07B_BINDING_MISMATCH');
  }

  function publicIdentity(keyId, fingerprint) {
    return Object.freeze({ modelId: config.modelId, purpose: PURPOSE, keyId, fingerprint });
  }

  function keyLeaf(keyId) { return `${keyId}${KEY_FILE_SUFFIX}`; }
  function recoveryLeaf(exportId) { return `${exportId}${RECOVERY_FILE_SUFFIX}`; }

  function readKeyHandle(session, identity) {
    const bytes = readPrivateFile(config.fsImpl, session.protectedFd, keyLeaf(identity.keyId), MAX_ARTIFACT_BYTES);
    try { return decodeProtectedCandidate(bytes, identity, cryptoImpl); }
    finally { bytes.fill(0); }
  }

  async function createGeneratedKey(inputValue, context) {
    const command = rawRecord(inputValue, ['keyId']);
    if (!isId(command.keyId)) failed('C07B_INVALID_INPUT');
    const authorityBinding = Object.freeze({ modelId: config.modelId, purpose: PURPOSE, keyId: command.keyId });
    return invoke('C07B_CREATE_KEY', authorityBinding, context, () => rooted(async (session, setOutcome) => {
      const leaf = keyLeaf(command.keyId);
      assertLeafAbsent(config.fsImpl, session.protectedFd, leaf);
      let randomBytes;
      let artifact;
      try {
        try {
          randomBytes = cryptoImpl.randomBytes(32);
          if (!Buffer.isBuffer(randomBytes) || randomBytes.length !== 32) failed('C07B_IO_FAILED');
        }
        catch (_) { failed('C07B_IO_FAILED'); }
        const material = randomBytes.toString('base64url');
        const passphrase = Buffer.from(material, 'utf8');
        let fingerprint;
        try { fingerprint = cryptoImpl.createHash('sha256').update(passphrase).digest('hex'); }
        finally { Uint8Array.prototype.fill.call(passphrase, 0); }
        const identity = publicIdentity(command.keyId, fingerprint);
        artifact = encodeProtectedCandidate(identity, material, cryptoImpl);
        const published = publishCreateOnly(config.fsImpl, session.protectedFd, leaf, artifact,
          session.assertPlacement);
        setOutcome({ published: published.published, durable: published.durable,
          quiescent: true, cleanupComplete: true });
        return identity;
      } finally {
        randomBytes?.fill(0);
        artifact?.fill(0);
      }
    }));
  }

  async function withKeyMaterial(identityValue, context, use) {
    const identity = validateIdentity(identityValue);
    if (typeof use !== 'function' || types.isProxy(use)) failed('C07B_INVALID_INPUT');
    const binding = frozenFields(identity, ['modelId', 'purpose', 'keyId', 'fingerprint']);
    return invoke('C07B_BORROW_KEY', binding, context, async () => {
      assertAdapterIdentity(identity);
      const handle = await rooted(session => readKeyHandle(session, identity), handle => handle.release());
      try {
        let consumerFailed = false;
        try { await use(handle.material); }
        catch (_) { consumerFailed = true; }
        const settlement = inspectRestoreSettlement(getRestoreSettlement, context);
        if (settlement && !settlement.safe) {
          if (consumerFailed && settlement.onAccountingUncertain) {
            try { settlement.onAccountingUncertain(); } catch (_) { /* preserve material uncertainty */ }
          }
          throw makeError('C07B_UNSETTLED', settlement.outcome);
        }
        if (consumerFailed) failed('C07B_CONSUMER_FAILED');
      } finally { handle.release(); }
    });
  }

  async function describeRecovery(requestValue, context) {
    const request = validateDescription(requestValue);
    const binding = frozenFields(request, ['modelId', 'purpose', 'keyId', 'fingerprint', 'keyGeneration',
      'exportId', 'exportGeneration', 'descriptorVersion']);
    return invoke('C07B_DESCRIBE_RECOVERY', binding, context, () => rooted(async session => {
      assertAdapterIdentity(request);
      if (request.descriptorVersion !== 1) failed('C07B_BINDING_MISMATCH');
      const identity = publicIdentity(request.keyId, request.fingerprint);
      const handle = readKeyHandle(session, identity);
      let artifact;
      try {
        artifact = encodeRecoveryCandidate(request, handle.material.toString('utf8'), cryptoImpl);
        const digest = descriptorSha256(artifact, cryptoImpl);
        return Object.freeze({ ...request, descriptorSha256: digest });
      } finally {
        artifact?.fill(0);
        handle.release();
      }
    }));
  }

  async function publishRecovery(bindingValue, context) {
    const binding = validateBinding(bindingValue);
    const publicBinding = frozenFields(binding, ['modelId', 'purpose', 'keyId', 'fingerprint',
      'keyGeneration', 'exportId', 'exportGeneration', 'descriptorVersion', 'descriptorSha256']);
    return invoke('C07B_PUBLISH_RECOVERY', publicBinding, context, () => rooted(async (session, setOutcome) => {
      assertAdapterIdentity(binding);
      if (binding.descriptorVersion !== 1) failed('C07B_BINDING_MISMATCH');
      const leaf = recoveryLeaf(binding.exportId);
      assertLeafAbsent(config.fsImpl, session.recoveryFd, leaf);
      const identity = publicIdentity(binding.keyId, binding.fingerprint);
      const handle = readKeyHandle(session, identity);
      let artifact;
      try {
        const description = frozenFields(binding, ['modelId', 'purpose', 'keyId', 'fingerprint',
          'keyGeneration', 'exportId', 'exportGeneration', 'descriptorVersion']);
        artifact = encodeRecoveryCandidate(description, handle.material.toString('utf8'), cryptoImpl);
        if (descriptorSha256(artifact, cryptoImpl) !== binding.descriptorSha256) failed('C07B_BINDING_MISMATCH');
        const published = publishCreateOnly(config.fsImpl, session.recoveryFd, leaf, artifact,
          session.assertPlacement);
        setOutcome({ published: published.published, durable: published.durable,
          quiescent: true, cleanupComplete: true });
        return Object.freeze({ binding: publicBinding, published: true, durable: true });
      } finally {
        artifact?.fill(0);
        handle.release();
      }
    }));
  }

  async function withRecoveryMaterial(inputValue, context, use) {
    const inputCopy = rawRecord(inputValue, ['exportId', 'expectedBinding']);
    if (!isId(inputCopy.exportId) || typeof use !== 'function' || types.isProxy(use)) failed('C07B_INVALID_INPUT');
    const expectedBinding = validateBinding(inputCopy.expectedBinding);
    const binding = frozenFields(expectedBinding, ['modelId', 'purpose', 'keyId', 'fingerprint',
      'keyGeneration', 'exportId', 'exportGeneration', 'descriptorVersion', 'descriptorSha256']);
    return invoke('C07B_BORROW_RECOVERY', binding, context, async () => {
      assertAdapterIdentity(expectedBinding);
      if (inputCopy.exportId !== expectedBinding.exportId || expectedBinding.descriptorVersion !== 1) {
        failed('C07B_BINDING_MISMATCH');
      }
      const bytes = await rooted(session => readPrivateFile(config.fsImpl, session.recoveryFd,
        recoveryLeaf(inputCopy.exportId), MAX_ARTIFACT_BYTES), value => Uint8Array.prototype.fill.call(value, 0));
      let handle;
      try {
        handle = decodeRecoveryCandidate(bytes, expectedBinding, cryptoImpl);
      } finally { bytes.fill(0); }
      try {
        try { await use(handle.material); }
        catch (_) { failed('C07B_CONSUMER_FAILED'); }
      } finally { handle.release(); }
    });
  }

  async function withRecoveryArtifact(bindingValue, context, useBytes) {
    const binding = validateBinding(bindingValue);
    if (typeof useBytes !== 'function' || types.isProxy(useBytes)) failed('C07B_INVALID_INPUT');
    return invoke('C07B_BORROW_RECOVERY', binding, context, async () => {
      assertAdapterIdentity(binding);
      if (binding.descriptorVersion !== 1) failed('C07B_BINDING_MISMATCH');
      const bytes = await rooted(session => readPrivateFile(config.fsImpl, session.recoveryFd,
        recoveryLeaf(binding.exportId), MAX_ARTIFACT_BYTES), value => Uint8Array.prototype.fill.call(value, 0));
      let handle;
      try { handle = decodeRecoveryCandidate(bytes, binding, cryptoImpl); }
      catch (error) { bytes.fill(0); throw error; }
      try {
        try { await useBytes(bytes); }
        catch (_) { failed('C07B_CONSUMER_FAILED'); }
      } finally {
        handle.release();
        bytes.fill(0);
      }
    });
  }

  return Object.freeze({ createGeneratedKey, withKeyMaterial, describeRecovery, publishRecovery,
    withRecoveryMaterial, withRecoveryArtifact });
}

function createFixtureKeyAdapter(input) {
  const adapter = createKeyAdapter(input, crypto);
  return Object.freeze({ createGeneratedKey: adapter.createGeneratedKey, withKeyMaterial: adapter.withKeyMaterial,
    describeRecovery: adapter.describeRecovery, publishRecovery: adapter.publishRecovery,
    withRecoveryMaterial: adapter.withRecoveryMaterial });
}

function createOwnerKeyAdapter(input, cryptoImpl, getRestoreSettlement) {
  if (getRestoreSettlement !== undefined &&
      (typeof getRestoreSettlement !== 'function' || types.isProxy(getRestoreSettlement))) {
    throw makeError('C07B_INVALID_INPUT');
  }
  if (input === null || typeof input !== 'object' || types.isProxy(input) ||
      Object.getPrototypeOf(input) !== Object.prototype || Reflect.ownKeys(input).length !== 3 ||
      !Object.hasOwn(input, 'roots') || !Object.hasOwn(input, 'fsImpl') || !Object.hasOwn(input, 'assertAuthority')) {
    throw makeError('C07B_INVALID_INPUT');
  }
  const descriptors = Object.getOwnPropertyDescriptors(input);
  if (['roots', 'fsImpl', 'assertAuthority'].some(field => !descriptors[field] ||
      descriptors[field].enumerable !== true || !Object.hasOwn(descriptors[field], 'value'))) {
    throw makeError('C07B_INVALID_INPUT');
  }
  const values = Object.fromEntries(['roots', 'fsImpl', 'assertAuthority']
    .map(field => [field, descriptors[field].value]));
  if (!isBackupKeyOwnerRoots(values.roots) || typeof values.assertAuthority !== 'function' ||
      types.isProxy(values.assertAuthority)) throw makeError('C07B_INVALID_INPUT');
  const paths = getBackupKeyOwnerRootPaths(values.roots);
  const adapter = createKeyAdapter({ modelId: paths.modelId, notesDir: paths.notesDir,
    protectedRoot: paths.protectedRoot, recoveryRoot: paths.deliveryRoot,
    dataRoots: paths.dataRoots, assertAuthority: values.assertAuthority, fsImpl: values.fsImpl }, cryptoImpl,
  () => currentBackupKeyOwnerDataRoots(values.roots), getRestoreSettlement);
  const checked = method => (...args) => {
    try { assertBackupKeyOwnerRoots(values.roots); }
    catch (_) { throw makeError('C07B_UNSAFE_PATH'); }
    return Reflect.apply(method, adapter, args);
  };
  return Object.freeze({ createGeneratedKey: checked(adapter.createGeneratedKey),
    withKeyMaterial: checked(adapter.withKeyMaterial), describeRecovery: checked(adapter.describeRecovery),
    publishRecovery: checked(adapter.publishRecovery), withRecoveryMaterial: checked(adapter.withRecoveryMaterial),
    withRecoveryArtifact: checked(adapter.withRecoveryArtifact) });
}

module.exports = { createFixtureKeyAdapter, createOwnerKeyAdapter, getKeyAdapterFailure };
