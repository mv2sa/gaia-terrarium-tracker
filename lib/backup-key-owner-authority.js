'use strict';

const { types } = require('node:util');

const CONTEXTS = new WeakMap();
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const DIGEST = /^[0-9a-f]{64}$/;

function exactActor(value) {
  if (value === null || typeof value !== 'object' || types.isProxy(value) ||
      (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null)) return null;
  const keys = Reflect.ownKeys(value);
  if (keys.length !== 3 || keys.some(key => !['userId', 'sessionId', 'authorityRevision'].includes(key))) return null;
  const descriptors = Object.getOwnPropertyDescriptors(value);
  const values = {};
  for (const key of ['userId', 'sessionId', 'authorityRevision']) {
    const descriptor = descriptors[key];
    if (!descriptor || descriptor.enumerable !== true || !Object.hasOwn(descriptor, 'value')) return null;
    values[key] = descriptor.value;
  }
  if (typeof values.userId !== 'string' || !UUID.test(values.userId) ||
      typeof values.sessionId !== 'string' || !UUID.test(values.sessionId) ||
      !Number.isSafeInteger(values.authorityRevision) || values.authorityRevision < 0) return null;
  return Object.freeze(values);
}

function canonical(value) {
  if (value === null) return 'null';
  if (typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value))) return String(value);
  if (Array.isArray(value)) {
    if (types.isProxy(value) || Object.getPrototypeOf(value) !== Array.prototype) throw new TypeError('invalid data');
    const lengthDescriptor = Object.getOwnPropertyDescriptor(value, 'length');
    const length = lengthDescriptor && lengthDescriptor.value;
    if (!Number.isSafeInteger(length) || Reflect.ownKeys(value).length !== length + 1) throw new TypeError('invalid data');
    const descriptors = Object.getOwnPropertyDescriptors(value);
    const values = [];
    for (let index = 0; index < length; index++) {
      const descriptor = descriptors[String(index)];
      if (!descriptor || descriptor.enumerable !== true || !Object.hasOwn(descriptor, 'value')) throw new TypeError('invalid data');
      values.push(canonical(descriptor.value));
    }
    return `[${values.join(',')}]`;
  }
  if (typeof value !== 'object' || types.isProxy(value) ||
      (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null)) {
    throw new TypeError('invalid data');
  }
  const keys = Reflect.ownKeys(value);
  if (keys.some(key => typeof key !== 'string')) throw new TypeError('invalid data');
  const descriptors = Object.getOwnPropertyDescriptors(value);
  const fields = [];
  for (const key of keys.sort()) {
    const descriptor = descriptors[key];
    if (!descriptor || descriptor.enumerable !== true || !Object.hasOwn(descriptor, 'value')) throw new TypeError('invalid data');
    fields.push(`${JSON.stringify(key)}:${canonical(descriptor.value)}`);
  }
  return `{${fields.join(',')}}`;
}

function same(left, right) {
  try { return canonical(left) === canonical(right); }
  catch (_) { return false; }
}

function validDigest(value) { return typeof value === 'string' && DIGEST.test(value); }

function identityFromSnapshot(specification, keyId) {
  const key = specification.snapshot?.keys?.find(item => item.keyId === keyId);
  if (!key) return null;
  return Object.freeze({ modelId: specification.snapshot.modelId, purpose: 'portable-backup',
    keyId: key.keyId, fingerprint: key.fingerprint, keyGeneration: key.generation });
}

function createBackupKeyOwnerAuthority(options) {
  if (options === null || typeof options !== 'object' || types.isProxy(options) ||
      Object.getPrototypeOf(options) !== Object.prototype || Reflect.ownKeys(options).length !== 3 ||
      !Object.hasOwn(options, 'modelId') || !Object.hasOwn(options, 'getOwner') || !Object.hasOwn(options, 'isOwnerLive') ||
      (options.modelId !== null && (typeof options.modelId !== 'string' || !UUID.test(options.modelId))) ||
      typeof options.getOwner !== 'function' || types.isProxy(options.getOwner) ||
      typeof options.isOwnerLive !== 'function' || types.isProxy(options.isOwnerLive)) {
    throw Object.assign(new Error('BACKUP_KEY_AUTHORITY_INVALID'), { code: 'BACKUP_KEY_AUTHORITY_INVALID' });
  }
  const { modelId, getOwner, isOwnerLive } = options;

  function isCurrentOwner(req, expectedActor) {
    const actor = exactActor(expectedActor);
    if (!actor) return false;
    let current;
    try { current = exactActor(getOwner(req)); }
    catch (_) { return false; }
    if (!current || current.userId !== actor.userId || current.sessionId !== actor.sessionId ||
        current.authorityRevision !== actor.authorityRevision) return false;
    try { return isOwnerLive(current) === true; }
    catch (_) { return false; }
  }

  function mint(req, actorValue, specification) {
    const actor = exactActor(actorValue);
    if (!actor || specification === null || typeof specification !== 'object' || types.isProxy(specification) ||
        !isCurrentOwner(req, actor)) return null;
    const context = Object.freeze(Object.create(null));
    CONTEXTS.set(context, { req, actor, modelId, specification,
      derivedDescription: null, derivedBinding: null });
    return context;
  }

  function assertAuthority(context, action, metadata) {
    const entry = CONTEXTS.get(context);
    if (!entry || !isCurrentOwner(entry.req, entry.actor)) return false;
    const specification = entry.specification;
    if (specification.kind === 'status') {
      return action === 'C07C_STATUS' && same(metadata, specification.query);
    }
    if (specification.kind === 'initialize') {
      return action === 'C07C_INITIALIZE' && same(metadata, { modelId: entry.modelId });
    }
    if (action === 'C07C_LEASE_ENCRYPT' || action === 'C07C_LEASE_DECRYPT') {
      const expected = specification.leaseRequest;
      const usage = action === 'C07C_LEASE_ENCRYPT' ? 'encrypt' : 'decrypt';
      const expectedType = usage === 'encrypt' ? 'LEASE_ENCRYPT' : 'LEASE_DECRYPT';
      return expected !== undefined && expected.type === expectedType && same(metadata, expected);
    }
    if (action === 'ACK_EXPORT' && specification.request?.type === 'ACK_EXPORT') {
      return same(metadata, specification.request) || same(metadata, specification.request.binding);
    }
    if (['ACTIVATE_CANDIDATE', 'CANCEL_CANDIDATE', 'REPORT_LOST'].includes(action) &&
        specification.request?.type === action) {
      return same(metadata, specification.request) ||
        same(metadata, identityFromSnapshot(specification, specification.request.keyId));
    }
    if (action === specification.request?.type) {
      return same(metadata, specification.request);
    }
    if (action === 'REGISTER_CANDIDATE' && specification.request?.type === 'CREATE_CANDIDATE') {
      const expected = { modelId: entry.modelId, purpose: 'portable-backup',
        keyId: specification.request.keyId, fingerprint: metadata?.fingerprint,
        keyGeneration: specification.expectedKeyGeneration };
      return validDigest(metadata?.fingerprint) && same(metadata, expected);
    }
    if (action === 'BEGIN_EXPORT' && specification.request?.type === 'EXPORT_RECOVERY') {
      const expected = specification.exportDescription;
      if (!expected || !validDigest(metadata?.descriptorSha256)) return false;
      const binding = { ...expected, descriptorSha256: metadata.descriptorSha256 };
      if (!same(metadata, binding)) return false;
      specification.derivedDescription = Object.freeze({ ...expected });
      specification.derivedBinding = Object.freeze(binding);
      return true;
    }
    if (action === 'EXPORT_PUBLISHED' && specification.request?.type === 'EXPORT_RECOVERY') {
      return specification.derivedBinding !== null && same(metadata, specification.derivedBinding);
    }
    if (action === 'C07B_CREATE_KEY' && specification.request?.type === 'CREATE_CANDIDATE') {
      return same(metadata, { modelId: entry.modelId, purpose: 'portable-backup',
        keyId: specification.request.keyId });
    }
    if (action === 'C07B_DESCRIBE_RECOVERY' && specification.request?.type === 'EXPORT_RECOVERY') {
      const expected = specification.exportDescription;
      if (!expected || !same(metadata, expected)) return false;
      specification.derivedDescription = Object.freeze({ ...expected });
      return true;
    }
    if (action === 'C07B_PUBLISH_RECOVERY' && specification.request?.type === 'EXPORT_RECOVERY') {
      const expected = specification.derivedDescription;
      if (!expected || !validDigest(metadata?.descriptorSha256)) return false;
      const binding = { ...expected, descriptorSha256: metadata.descriptorSha256 };
      if (specification.derivedBinding && !same(binding, specification.derivedBinding)) return false;
      specification.derivedBinding = Object.freeze(binding);
      return same(metadata, binding);
    }
    if (action === 'C07B_BORROW_KEY') {
      return specification.materialIdentity !== undefined && same(metadata, specification.materialIdentity);
    }
    if (action === 'C07B_BORROW_RECOVERY') {
      return specification.recoveryBinding !== undefined && same(metadata, specification.recoveryBinding);
    }
    return false;
  }

  return Object.freeze({ mint, isCurrentOwner, assertAuthority });
}

module.exports = { createBackupKeyOwnerAuthority };
