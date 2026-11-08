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

const PURPOSE = 'portable-backup';
const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const CONFIG_FIELDS = ['modelId', 'notesDir', 'protectedRoot', 'recoveryRoot', 'dataRoots', 'assertAuthority', 'fsImpl'];
const KEY_FILE_SUFFIX = '.key';
const RECOVERY_FILE_SUFFIX = '.recovery.key';
const outcomes = new WeakMap();
const EMPTY_OUTCOME = Object.freeze({ published: false, durable: false, quiescent: true, cleanupComplete: true });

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

function createFixtureKeyAdapter(input) {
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
        dataRoots: config.dataRoots, pins });
      session.assertPlacement();
      result = await operation(session, value => { currentOutcome = freezeOutcome(value); });
      session.assertPlacement();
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
    try { return decodeProtectedCandidate(bytes, identity); }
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
        try { randomBytes = crypto.randomBytes(32); }
        catch (_) { failed('C07B_IO_FAILED'); }
        const material = randomBytes.toString('base64url');
        const passphrase = Buffer.from(material, 'utf8');
        let fingerprint;
        try { fingerprint = crypto.createHash('sha256').update(passphrase).digest('hex'); }
        finally { Uint8Array.prototype.fill.call(passphrase, 0); }
        const identity = publicIdentity(command.keyId, fingerprint);
        artifact = encodeProtectedCandidate(identity, material);
        const published = publishCreateOnly(config.fsImpl, session.protectedFd, leaf, artifact, session.assertPlacement);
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
        try { await use(handle.material); }
        catch (_) { failed('C07B_CONSUMER_FAILED'); }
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
        artifact = encodeRecoveryCandidate(request, handle.material.toString('utf8'));
        const digest = descriptorSha256(artifact);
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
        artifact = encodeRecoveryCandidate(description, handle.material.toString('utf8'));
        if (descriptorSha256(artifact) !== binding.descriptorSha256) failed('C07B_BINDING_MISMATCH');
        const published = publishCreateOnly(config.fsImpl, session.recoveryFd, leaf, artifact, session.assertPlacement);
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
        handle = decodeRecoveryCandidate(bytes, expectedBinding);
      } finally { bytes.fill(0); }
      try {
        try { await use(handle.material); }
        catch (_) { failed('C07B_CONSUMER_FAILED'); }
      } finally { handle.release(); }
    });
  }

  return Object.freeze({ createGeneratedKey, withKeyMaterial, describeRecovery, publishRecovery, withRecoveryMaterial });
}

module.exports = { createFixtureKeyAdapter, getKeyAdapterFailure };
