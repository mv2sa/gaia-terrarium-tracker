'use strict';

const crypto = require('node:crypto');
const { createStateFile } = require('./keeper-ai/state-file');
const { buzzError, timestamp, identifier } = require('./buzz-episodes');
const { generateVapidKeypair, validateVapidRecord } = require('./buzz-push-vapid');
const {
  MAX_ENDPOINT_LENGTH,
  validatePushEndpoint,
  validatePushKeys,
  hashEndpoint
} = require('./buzz-push-validation');

const VAPID_FILENAME = 'buzz-push-vapid.json';
const SUBSCRIPTIONS_FILENAME = 'buzz-push-subscriptions.json';
const MAX_SUBSCRIPTIONS_PER_USER = 8;
const MAX_SUBSCRIPTIONS_TOTAL = 64;
const HEX64_RE = /^[a-f0-9]{64}$/;

function pushLimitError() {
  return Object.assign(new Error('Push subscription limit reached.'), { code: 'BUZZ_PUSH_LIMIT', status: 409 });
}

function exactKeys(value, expected) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return false;
  const keys = Object.keys(value);
  return keys.length === expected.length && expected.every(key => Object.hasOwn(value, key));
}

function validSubscriptionRecord(record) {
  if (!exactKeys(record, ['id', 'userId', 'endpoint', 'endpointHash', 'keys', 'createdAt', 'updatedAt'])) return false;
  if (!identifier(record.id) || !identifier(record.userId)) return false;
  if (!timestamp(record.createdAt) || !timestamp(record.updatedAt)) return false;
  const parsed = validatePushEndpoint(record.endpoint);
  if (!parsed || parsed.href !== record.endpoint) return false;
  if (typeof record.endpointHash !== 'string' || !HEX64_RE.test(record.endpointHash) ||
      record.endpointHash !== hashEndpoint(record.endpoint)) {
    return false;
  }
  const keys = validatePushKeys(record.keys);
  return Boolean(keys && keys.p256dh === record.keys.p256dh && keys.auth === record.keys.auth);
}

function parseSubscriptionsDocument(content, maxTotal) {
  if (content === null) return { subscriptions: [], expiredHashes: [] };
  let parsed;
  try {
    parsed = JSON.parse(content);
  } catch {
    throw buzzError('BUZZ_UNAVAILABLE');
  }
  const fields = ['version', 'subscriptions'];
  if (parsed?.expiredHashes !== undefined) fields.push('expiredHashes');
  if (!exactKeys(parsed, fields) || parsed.version !== 1 ||
      !Array.isArray(parsed.subscriptions) || parsed.subscriptions.length > maxTotal) {
    throw buzzError('BUZZ_UNAVAILABLE');
  }
  const { subscriptions, expiredHashes = [] } = parsed;
  if (!Array.isArray(expiredHashes) || expiredHashes.length > maxTotal ||
      !expiredHashes.every(hash => typeof hash === 'string' && HEX64_RE.test(hash))) throw buzzError('BUZZ_UNAVAILABLE');
  const seenIds = new Set();
  const seenHashes = new Set(expiredHashes);
  if (seenHashes.size !== expiredHashes.length) throw buzzError('BUZZ_UNAVAILABLE');
  for (const item of parsed.subscriptions) {
    if (!validSubscriptionRecord(item) || seenIds.has(item.id) || seenHashes.has(item.endpointHash)) {
      throw buzzError('BUZZ_UNAVAILABLE');
    }
    seenIds.add(item.id);
    seenHashes.add(item.endpointHash);
  }
  return { subscriptions, expiredHashes };
}

function createBuzzPushStore({
  fs,
  path,
  notesDir,
  now = Date.now,
  maxPerUser = MAX_SUBSCRIPTIONS_PER_USER,
  maxTotal = MAX_SUBSCRIPTIONS_TOTAL
}) {
  const local = { fs, path, notesDir, crypto };
  const vapidFile = createStateFile({ ...local, filename: VAPID_FILENAME, limit: 4096 });
  const subscriptionsFile = createStateFile({ ...local, filename: SUBSCRIPTIONS_FILENAME, limit: 256 * 1024 });
  // Only the active delivery batch holds a snapshot. Every durable mutation below
  // invalidates removed identities synchronously, including endpoint transfers.
  let delivery = null;

  function storage(operation) {
    try {
      return operation();
    } catch (error) {
      if (error?.code === 'BUZZ_INVALID' || error?.code === 'BUZZ_PUSH_LIMIT' || error?.code === 'BUZZ_UNAVAILABLE') {
        throw error;
      }
      throw buzzError('BUZZ_UNAVAILABLE');
    }
  }

  function readVapidKeypair() {
    return storage(() => {
      const content = vapidFile.read();
      if (content === null) return null;
      let parsed;
      try {
        parsed = JSON.parse(content);
      } catch {
        throw buzzError('BUZZ_UNAVAILABLE');
      }
      return validateVapidRecord(parsed);
    });
  }

  function ensureVapidKeypair() {
    const existing = readVapidKeypair();
    if (existing) return existing;
    return storage(() => {
      const generated = generateVapidKeypair(now());
      const validated = validateVapidRecord(generated);
      // Endpoints registered against a lost private key can no longer receive pushes.
      const state = readSubscriptions();
      if (state.subscriptions.length) writeSubscriptions(state, []);
      vapidFile.write(JSON.stringify(generated));
      return validated;
    });
  }

  function readSubscriptions() {
    return storage(() => parseSubscriptionsDocument(subscriptionsFile.read(), maxTotal));
  }

  function invalidateRevokedDeliveries(subscriptions) {
    if (!delivery) return;
    const retained = new Set(subscriptions.map(item => item.id));
    for (const [id, entry] of delivery) {
      if (retained.has(id)) continue;
      delivery.delete(id);
      entry.controller.abort();
    }
  }

  function writeSubscriptions(state, subscriptions, expiredIds) {
    // Remember provider expiry across pruning and restart without retaining an
    // account, endpoint or keys. Never expose this installation-wide list.
    const expiredHashes = [...state.expiredHashes];
    if (expiredIds?.size) {
      const retained = new Set(subscriptions.map(item => item.id));
      for (const item of state.subscriptions) {
        if (expiredIds.has(item.id) && !retained.has(item.id)) expiredHashes.push(item.endpointHash);
      }
    }
    try {
      storage(() => subscriptionsFile.write(JSON.stringify({ version: 1, subscriptions, expiredHashes: expiredHashes.slice(-maxTotal) })));
    } finally {
      // Rename can succeed before directory sync fails. Preserve the error, but
      // never send to a possibly revoked endpoint from the current batch.
      invalidateRevokedDeliveries(subscriptions);
    }
  }

  function summaryFor(subscriptions, userId, expiredIds) {
    const mine = subscriptions.filter(item => item.userId === userId);
    const active = mine.filter(item => !expiredIds?.has(item.id));
    return {
      subscriptionCount: active.length,
      maxPerUser,
      endpointHashes: active.map(item => item.endpointHash),
      endpointCreatedAt: Object.fromEntries(active.map(item => [item.endpointHash, item.createdAt])),
      expiredEndpointHashes: mine.filter(item => expiredIds?.has(item.id)).map(item => item.endpointHash)
    };
  }

  function statusForUser(userId, expiredIds) {
    if (!identifier(userId)) throw buzzError('BUZZ_INVALID');
    return summaryFor(readSubscriptions().subscriptions, userId, expiredIds);
  }

  function listSubscriptions(signal) {
    const { subscriptions } = readSubscriptions();
    if (!signal) return subscriptions;
    const batch = new Map();
    delivery = batch;
    signal.addEventListener('abort', () => {
      if (delivery === batch) delivery = null;
    }, { once: true });
    return subscriptions.map(item => {
      const controller = new AbortController();
      batch.set(item.id, { userId: item.userId, endpointHash: item.endpointHash, controller });
      return { ...item, deliverySignal: AbortSignal.any([signal, controller.signal]) };
    });
  }

  function subscribe(userId, input, expiredIds) {
    if (!identifier(userId)) throw buzzError('BUZZ_INVALID');
    const parsed = validatePushEndpoint(input?.endpoint);
    const keys = validatePushKeys(input?.keys);
    if (!parsed || !keys) throw buzzError('BUZZ_INVALID');
    const at = now();
    if (!timestamp(at)) throw buzzError('BUZZ_UNAVAILABLE');
    const endpointHash = hashEndpoint(parsed.href);
    // Do not revive a known-gone endpoint on reuse or account transfer. A
    // successful replacement can retire its expired predecessor in one write.
    const state = readSubscriptions();
    const binding = state.subscriptions.find(item => item.endpointHash === endpointHash);
    if (state.expiredHashes.includes(endpointHash) || (binding && expiredIds?.has(binding.id)) ||
        (input.reuse === true && !binding)) {
      throw Object.assign(new Error('Push endpoint expired.'), { code: 'BUZZ_PUSH_EXPIRED', status: 409 });
    }
    const current = state.subscriptions.filter(item => !expiredIds?.has(item.id));
    const existing = binding?.userId === userId ? binding : null;
    let next;
    if (existing) {
      next = current.map(item => item.id === existing.id
        ? { ...item, keys, updatedAt: at }
        : item);
    } else {
      // One browser push endpoint belongs to at most one signed-in account on a shared device.
      const withoutEndpoint = current.filter(item => item.endpointHash !== endpointHash);
      const userCount = withoutEndpoint.filter(item => item.userId === userId).length;
      if (userCount >= maxPerUser || withoutEndpoint.length >= maxTotal) {
        throw pushLimitError();
      }
      next = [...withoutEndpoint, {
        id: crypto.randomUUID(),
        userId,
        endpoint: parsed.href,
        endpointHash,
        keys,
        createdAt: at,
        updatedAt: at
      }];
    }
    writeSubscriptions(state, next, expiredIds);
    return summaryFor(next, userId);
  }

  function unsubscribe(userId, endpoint, expiredIds) {
    if (!identifier(userId) || typeof endpoint !== 'string' || !endpoint || endpoint.length > MAX_ENDPOINT_LENGTH) {
      throw buzzError('BUZZ_INVALID');
    }
    const hashes = new Set([hashEndpoint(endpoint)]);
    try {
      const normalized = new URL(endpoint).href;
      hashes.add(hashEndpoint(normalized));
    } catch { /* Non-URL raw value still matches by direct hash only. */ }
    const state = readSubscriptions();
    const current = state.subscriptions;
    const next = current.filter(item => !(item.userId === userId && hashes.has(item.endpointHash)));
    if (next.length !== current.length) writeSubscriptions(state, next, expiredIds);
    return summaryFor(next, userId, expiredIds);
  }

  function revokeUser(userId, expiredIds) {
    if (!identifier(userId)) throw buzzError('BUZZ_INVALID');
    const state = readSubscriptions();
    const current = state.subscriptions;
    const next = current.filter(item => item.userId !== userId);
    const removed = current.length - next.length;
    if (removed > 0) writeSubscriptions(state, next, expiredIds);
    return { removed, ...summaryFor(next, userId) };
  }

  function pruneByIds(ids) {
    const idSet = new Set(Array.isArray(ids) ? ids.filter(identifier) : []);
    if (idSet.size === 0) return 0;
    const state = readSubscriptions();
    const current = state.subscriptions;
    const next = current.filter(item => !idSet.has(item.id));
    const removed = current.length - next.length;
    if (removed > 0) writeSubscriptions(state, next, idSet);
    return removed;
  }

  function pruneIneligibleUsers(eligibleIds, expiredIds) {
    if (!(eligibleIds instanceof Set)) return 0;
    const state = readSubscriptions();
    const current = state.subscriptions;
    const next = current.filter(item => eligibleIds.has(item.userId));
    const removed = current.length - next.length;
    if (removed > 0) writeSubscriptions(state, next, expiredIds);
    return removed;
  }

  function hasActiveSubscription(id, userId, endpointHash) {
    if (!identifier(id) || !identifier(userId)) return false;
    if (delivery) {
      const entry = delivery.get(id);
      return entry?.userId === userId && entry.endpointHash === endpointHash;
    }
    return readSubscriptions().subscriptions.some(item => (
      item.id === id &&
      item.userId === userId &&
      (!endpointHash || item.endpointHash === endpointHash)
    ));
  }

  return {
    readVapidKeypair,
    ensureVapidKeypair,
    listSubscriptions,
    statusForUser,
    subscribe,
    unsubscribe,
    revokeUser,
    pruneByIds,
    pruneIneligibleUsers,
    hasActiveSubscription
  };
}

module.exports = {
  VAPID_FILENAME,
  SUBSCRIPTIONS_FILENAME,
  createBuzzPushStore
};
