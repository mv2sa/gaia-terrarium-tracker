'use strict';

const { types } = require('node:util');
const { isBackupKeyOwnerConfig } = require('./backup-key-owner-config');

const GRANT_TTL_MS = 5 * 60 * 1000;
const GRANT_LIMIT = 256;
const BUCKET_LIMIT = 1024;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const TOKEN = /^[A-Za-z0-9_-]{43}$/;

function fixedError(code) {
  const error = new Error(code);
  error.code = code;
  return error;
}

function exactRecord(value, fields) {
  if (value === null || typeof value !== 'object' || types.isProxy(value) ||
      (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null)) return null;
  const keys = Reflect.ownKeys(value);
  if (keys.length !== fields.length || keys.some(key => typeof key !== 'string' || !fields.includes(key))) return null;
  const descriptors = Object.getOwnPropertyDescriptors(value);
  const copy = Object.create(null);
  for (const field of fields) {
    const descriptor = descriptors[field];
    if (!descriptor || descriptor.enumerable !== true || !Object.hasOwn(descriptor, 'value')) return null;
    copy[field] = descriptor.value;
  }
  return copy;
}

function validActor(value) {
  const actor = exactRecord(value, ['userId', 'sessionId', 'authorityRevision']);
  return actor && typeof actor.userId === 'string' && UUID.test(actor.userId) &&
    typeof actor.sessionId === 'string' && UUID.test(actor.sessionId) &&
    Number.isSafeInteger(actor.authorityRevision) && actor.authorityRevision >= 0 ? actor : null;
}

function createBackupKeyOwnerConfirmation(options) {
  if (options === null || typeof options !== 'object' || types.isProxy(options) ||
      Object.getPrototypeOf(options) !== Object.prototype || Reflect.ownKeys(options).length !== 3 ||
      !Object.hasOwn(options, 'config') || !Object.hasOwn(options, 'crypto') || !Object.hasOwn(options, 'now') ||
      !isBackupKeyOwnerConfig(options.config) || !options.config.enabled || !options.config.configured ||
      options.crypto === null || typeof options.crypto !== 'object' || types.isProxy(options.crypto) ||
      typeof options.crypto.randomBytes !== 'function' || typeof options.crypto.createHash !== 'function' ||
      typeof options.now !== 'function' || types.isProxy(options.now)) throw fixedError('C07B_INVALID_INPUT');

  const { config, crypto, now } = options;
  return createConfirmationStore(config, crypto, now);
}

function createStandaloneRecoveryConfirmation({ crypto, now }) {
  return createConfirmationStore({ limits: { actorAttempts: 40, ipAttempts: 120, windowMs: 15 * 60 * 1000 } },
    crypto, now);
}

function createConfirmationStore(config, crypto, now) {
  const actorBuckets = new Map();
  const ipBuckets = new Map();
  const grants = new Map();

  function timestamp() {
    const value = now();
    return Number.isSafeInteger(value) && value >= 0 ? value : null;
  }

  function digest(value) {
    return crypto.createHash('sha256').update(value, 'utf8').digest('hex');
  }

  function purgeBuckets(map, time) {
    for (const [key, bucket] of map) {
      if (time >= bucket.startedAt && time - bucket.startedAt >= config.limits.windowMs) map.delete(key);
    }
  }

  function purgeGrants(time) {
    for (const [key, record] of grants) if (record.expiresAt <= time) grants.delete(key);
  }

  function bucketAvailable(map, key, time, limit) {
    const current = map.get(key);
    if (current && !(time >= current.startedAt && time - current.startedAt >= config.limits.windowMs)) {
      return current.count < limit;
    }
    return map.size < BUCKET_LIMIT || current !== undefined;
  }

  function admit(actorValue, ip) {
    const actor = validActor(actorValue);
    if (!actor || typeof ip !== 'string' || ip.length === 0 || ip.length > 255 || ip.includes('\0')) return null;
    const time = timestamp();
    if (time === null) return null;
    purgeBuckets(actorBuckets, time);
    purgeBuckets(ipBuckets, time);
    const actorKey = digest(actor.userId);
    const ipKey = digest(ip);
    if (!bucketAvailable(actorBuckets, actorKey, time, config.limits.actorAttempts) ||
        !bucketAvailable(ipBuckets, ipKey, time, config.limits.ipAttempts)) return null;
    for (const [map, key] of [[actorBuckets, actorKey], [ipBuckets, ipKey]]) {
      let bucket = map.get(key);
      if (!bucket || (time >= bucket.startedAt && time - bucket.startedAt >= config.limits.windowMs)) {
        bucket = { startedAt: time, count: 0 };
        map.set(key, bucket);
      }
      bucket.count++;
    }
    return true;
  }

  function issue(actorValue, modelId, purpose, actionCanonical) {
    const actor = validActor(actorValue);
    const time = timestamp();
    if (!actor || typeof modelId !== 'string' || !UUID.test(modelId) || purpose !== 'portable-backup' ||
        typeof actionCanonical !== 'string' || actionCanonical.length === 0 || time === null) return null;
    purgeGrants(time);
    if (grants.size >= GRANT_LIMIT) return null;
    let bytes;
    try { bytes = crypto.randomBytes(32); }
    catch (_) { throw fixedError('BACKUP_KEY_CONFIRM_UNAVAILABLE'); }
    if (!Buffer.isBuffer(bytes) || bytes.length !== 32) {
      bytes?.fill?.(0);
      throw fixedError('BACKUP_KEY_CONFIRM_UNAVAILABLE');
    }
    const grant = bytes.toString('base64url');
    bytes.fill(0);
    const expiresAt = time + GRANT_TTL_MS;
    if (!Number.isSafeInteger(expiresAt)) return null;
    grants.set(digest(grant), Object.freeze({ userId: actor.userId, sessionId: actor.sessionId,
      authorityRevision: actor.authorityRevision, modelId, purpose, actionCanonical, expiresAt }));
    return Object.freeze({ grant, expiresAt: new Date(expiresAt).toISOString() });
  }

  function consume(grantValue, actorValue, modelId, purpose, actionCanonical) {
    const actor = validActor(actorValue);
    if (typeof grantValue !== 'string' || grantValue.length !== 43 || !TOKEN.test(grantValue) || !actor ||
        typeof modelId !== 'string' || !UUID.test(modelId) || purpose !== 'portable-backup' ||
        typeof actionCanonical !== 'string') return false;
    const time = timestamp();
    if (time === null) return false;
    purgeGrants(time);
    const key = digest(grantValue);
    const record = grants.get(key);
    if (!record) return false;
    grants.delete(key);
    return record.expiresAt > time && record.userId === actor.userId && record.sessionId === actor.sessionId &&
      record.authorityRevision === actor.authorityRevision && record.modelId === modelId &&
      record.purpose === purpose && record.actionCanonical === actionCanonical;
  }

  function retryAfter() { return Math.min(3600, Math.max(1, Math.ceil(config.limits.windowMs / 1000))); }

  function close() {
    actorBuckets.clear();
    ipBuckets.clear();
    grants.clear();
  }

  return Object.freeze({ admit, issue, consume, retryAfter, close });
}

module.exports = { createBackupKeyOwnerConfirmation, createStandaloneRecoveryConfirmation, GRANT_LIMIT, BUCKET_LIMIT };
