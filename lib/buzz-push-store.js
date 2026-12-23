'use strict';

const crypto = require('node:crypto');
const { isDeepStrictEqual } = require('node:util');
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
  onBindingChange,
  maxPerUser = MAX_SUBSCRIPTIONS_PER_USER,
  maxTotal = MAX_SUBSCRIPTIONS_TOTAL
}) {
  const local = { fs, path, notesDir, crypto };
  const vapidFile = createStateFile({ ...local, filename: VAPID_FILENAME, limit: 4096 });
  const subscriptionsFile = createStateFile({ ...local, filename: SUBSCRIPTIONS_FILENAME, limit: 256 * 1024 });
  // Only the active delivery batch holds a snapshot. Every durable mutation below
  // invalidates removed identities synchronously, including endpoint transfers.
  let delivery = null;
  // After restart a readable replacement may still be waiting for directory
  // sync. Until the first confirmation we cannot narrow this to specific users.
  let pendingSync = null;

  function cleanupUnconfirmed(id) {
    return pendingSync === null || pendingSync.has(id);
  }

  function confirmRetirement() {
    storage(() => subscriptionsFile.syncDirectory());
    pendingSync = new Set();
  }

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
      onBindingChange?.();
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

  function invalidateChangedBindings(state, subscriptions, gone) {
    // Retained rows keep their object identity. Transfers replace the row.
    for (const row of state.subscriptions) {
      // Routine provider expiry cannot add a browser to the removal scope.
      if (!subscriptions.includes(row)) onBindingChange?.(gone?.has(row.endpointHash) ? null : row.userId, row.endpointHash);
    }
    for (const row of subscriptions) {
      if (!state.subscriptions.includes(row)) onBindingChange?.(row.userId, row.endpointHash);
    }
  }

  function writeSubscriptions(state, subscriptions, gone) {
    // Remember provider expiry across pruning and restart without retaining an
    // account, endpoint or keys. Never expose this installation-wide list.
    const expiredHashes = new Set(state.expiredHashes);
    if (gone?.size) {
      const retained = new Set(subscriptions.map(item => item.endpointHash));
      for (const hash of gone) if (!retained.has(hash)) expiredHashes.add(hash);
    }
    let published = true;
    try {
      storage(() => subscriptionsFile.write(JSON.stringify({ version: 1, subscriptions, expiredHashes: [...expiredHashes].slice(-maxTotal) })));
      pendingSync = new Set();
    } catch (error) {
      // Preserve another keeper's prepared removal only when the old state is
      // still authoritative and distinguishable from the attempted change.
      try {
        published = isDeepStrictEqual(state.subscriptions, subscriptions) || !isDeepStrictEqual(state, readSubscriptions());
      } catch { /* An unreadable result may have committed. */ }
      if (published && pendingSync) {
        for (const row of state.subscriptions) if (!subscriptions.includes(row)) pendingSync.add(row.userId);
      }
      throw error;
    } finally {
      if (published) invalidateChangedBindings(state, subscriptions, gone);
      // Rename can succeed before directory sync fails. Preserve the error, but
      // never send to a possibly revoked endpoint from the current batch.
      invalidateRevokedDeliveries(subscriptions);
    }
  }

  function summaryFor(subscriptions, userId, gone) {
    const mine = subscriptions.filter(item => item.userId === userId);
    const active = mine.filter(item => !gone?.has(item.endpointHash));
    return {
      subscriptionCount: active.length,
      maxPerUser,
      endpointHashes: active.map(item => item.endpointHash),
      endpointCreatedAt: Object.fromEntries(active.map(item => [item.endpointHash, item.createdAt])),
      expiredEndpointHashes: mine.filter(item => gone?.has(item.endpointHash)).map(item => item.endpointHash)
    };
  }

  function statusForUser(userId, gone) {
    if (!identifier(userId)) throw buzzError('BUZZ_INVALID');
    return summaryFor(readSubscriptions().subscriptions, userId, gone);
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

  function checkEnrollmentTarget(userId, endpoint, gone, reuse = false, eligibleIds) {
    if (!identifier(userId)) throw buzzError('BUZZ_INVALID');
    const parsed = validatePushEndpoint(endpoint);
    if (!parsed) throw buzzError('BUZZ_INVALID');
    const endpointHash = hashEndpoint(parsed.href);
    // Do not revive a known-gone endpoint on reuse or account transfer. A
    // successful replacement can retire its expired predecessor in one write.
    const state = readSubscriptions();
    // Preparation must see the same bindings as the writer after pruning,
    // without publishing any changes in the read-only admission check.
    const current = state.subscriptions.filter(item => !gone?.has(item.endpointHash) && (!eligibleIds || eligibleIds.has(item.userId)));
    const binding = current.find(item => item.endpointHash === endpointHash);
    if (state.expiredHashes.includes(endpointHash) || gone?.has(endpointHash) ||
        (reuse && !binding)) {
      throw Object.assign(new Error('Push endpoint expired.'), { code: 'BUZZ_PUSH_EXPIRED', status: 409 });
    }
    const existing = binding?.userId === userId ? binding : null;
    const withoutEndpoint = current.filter(item => item.endpointHash !== endpointHash);
    if (!existing && (withoutEndpoint.filter(item => item.userId === userId).length >= maxPerUser || withoutEndpoint.length >= maxTotal)) {
      throw pushLimitError();
    }
    return { state, current, existing, withoutEndpoint, endpointHash, parsed };
  }

  function subscribe(userId, input, gone) {
    const keys = validatePushKeys(input?.keys);
    if (!keys) throw buzzError('BUZZ_INVALID');
    const at = now();
    if (!timestamp(at)) throw buzzError('BUZZ_UNAVAILABLE');
    const { state, current, existing, withoutEndpoint, endpointHash, parsed } =
      checkEnrollmentTarget(userId, input?.endpoint, gone, input.reuse === true);
    let next;
    if (existing) {
      next = current.map(item => item.id === existing.id
        ? { ...item, keys, updatedAt: at }
        : item);
    } else {
      // One browser push endpoint belongs to at most one signed-in account on a shared device.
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
    writeSubscriptions(state, next, gone);
    return summaryFor(next, userId);
  }

  function unsubscribe(userId, endpoint, gone) {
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
    if (next.length !== current.length) writeSubscriptions(state, next, gone);
    return summaryFor(next, userId, gone);
  }

  function revokeUser(userId, gone, requireDurable = false) {
    if (!identifier(userId)) throw buzzError('BUZZ_INVALID');
    const state = readSubscriptions();
    const current = state.subscriptions;
    const next = current.filter(item => item.userId !== userId);
    const removed = current.length - next.length;
    if (removed > 0) writeSubscriptions(state, next, gone);
    else if (requireDurable && cleanupUnconfirmed(userId)) confirmRetirement();
    return { removed, ...summaryFor(next, userId) };
  }

  function pruneByHashes(hashes) {
    const gone = new Set(Array.isArray(hashes) ? hashes.filter(hash => typeof hash === 'string' && HEX64_RE.test(hash)) : []);
    if (gone.size === 0) return 0;
    const state = readSubscriptions();
    const current = state.subscriptions;
    const next = current.filter(item => !gone.has(item.endpointHash));
    const removed = current.length - next.length;
    // The account may have removed or transferred this endpoint while the
    // provider response was in flight. Remember expiry even without the old row.
    writeSubscriptions(state, next, gone);
    return removed;
  }

  function pruneIneligibleUsers(eligibleIds, gone) {
    if (!(eligibleIds instanceof Set)) return 0;
    const state = readSubscriptions();
    const current = state.subscriptions;
    const next = current.filter(item => eligibleIds.has(item.userId));
    const removed = current.length - next.length;
    if (removed > 0) writeSubscriptions(state, next, gone);
    else if (pendingSync === null || pendingSync.size) confirmRetirement();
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
    cleanupUnconfirmed,
    checkEnrollmentTarget,
    subscribe,
    unsubscribe,
    revokeUser,
    pruneByHashes,
    pruneIneligibleUsers,
    hasActiveSubscription
  };
}

module.exports = {
  VAPID_FILENAME,
  SUBSCRIPTIONS_FILENAME,
  createBuzzPushStore
};
