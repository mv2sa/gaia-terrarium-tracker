'use strict';

const { createHash, randomUUID } = require('node:crypto');
const { hashEndpoint, MAX_ENDPOINT_LENGTH, validatePushKeys } = require('./buzz-push-validation');
const MAX_PENDING_PER_KIND = 64;
const MAX_VIEWS = 512;

function stale() {
  return Object.assign(new Error('Push change is stale.'), { code: 'BUZZ_PUSH_STALE' });
}

function targetHash(endpoint) {
  if (typeof endpoint !== 'string' || endpoint.length > MAX_ENDPOINT_LENGTH) return null;
  try { return hashEndpoint(new URL(endpoint).href); }
  catch { return null; }
}

function enrollmentBinding(input) {
  const keys = validatePushKeys(input?.keys);
  if (!keys) return null;
  // Keep only a digest of the canonical browser keys and the reuse decision.
  return createHash('sha256').update(JSON.stringify([keys.p256dh, keys.auth, input.reuse === true])).digest('hex');
}

// The single Buzz writer consumes a ticket and mutates storage synchronously.
// Restart, expiry and conflicting binding changes invalidate delayed requests. Tickets
// never grant access: the route must verify the account and session every time.
function createPushIntents(clock = () => performance.now()) {
  const pending = new Map();
  // The endpoint may not be known until after the browser grants permission.
  // Record changes since each observation; at preparation check only its target.
  // Eviction requires a fresh read and never displaces an admitted ticket.
  const views = new Map();
  function observe(user, session) {
    for (const [id, view] of views) {
      if (view.user === user && view.session === session && !view.changed.size) return id;
    }
    if (views.size >= MAX_VIEWS) views.delete(views.keys().next().value);
    const id = randomUUID();
    views.set(id, { user, session, changed: new Set(), accountChanged: false });
    return id;
  }
  function changed(user, hashes, bindingOnly = false) {
    for (const [id, view] of views) {
      if (view.user === user && !bindingOnly) { views.delete(id); continue; }
      if (view.user === user) view.accountChanged = true;
      for (const hash of hashes) view.changed.add(hash);
      if (view.changed.size > MAX_VIEWS) views.delete(id);
    }
  }
  function active(user) {
    const item = pending.get(user);
    if (item && clock() >= item.deadline) pending.delete(user);
    return pending.get(user);
  }
  function prepare(user, session, operation, target = {}, revision, owned = [], verifyEnrollment) {
    const { endpointHash, publicKey, endpoint } = target;
    const binding = operation === 'subscribe' ? enrollmentBinding(target) : null;
    if (!['subscribe', 'unsubscribe', 'subscriptions'].includes(operation) ||
        (operation !== 'subscriptions' && (typeof endpointHash !== 'string' || !/^[a-f0-9]{64}$/.test(endpointHash))) ||
        (operation === 'subscribe' && (!binding || targetHash(endpoint) !== endpointHash || typeof publicKey !== 'string' || !/^[A-Za-z0-9_-]{87}$/.test(publicKey)))) {
      throw Object.assign(new Error('Invalid push change.'), { code: 'BUZZ_INVALID' });
    }
    const view = views.get(revision);
    if (!view || view.user !== user || view.session !== session || view.changed.has(endpointHash) ||
        (operation === 'subscriptions' && (view.accountChanged || owned.some(hash => view.changed.has(hash))))) throw stale();
    // Both removal scopes share a separate allowance. A burst of opt-ins
    // cannot prevent revocation or displace another account's pending change.
    if (pending.size >= MAX_PENDING_PER_KIND) {
      let count = 0;
      for (const id of pending.keys()) {
        const item = active(id);
        if (item && id !== user && (item.operation === 'subscribe') === (operation === 'subscribe')) count++;
      }
      if (count >= MAX_PENDING_PER_KIND) throw Object.assign(new Error('Push changes busy.'), { code: 'BUZZ_UNAVAILABLE' });
    }
    if (operation === 'subscribe') verifyEnrollment?.();
    const ticket = randomUUID();
    // A retained hash alone gives a former keeper no power over another
    // account. Removal fences only bindings still owned by this account.
    const targets = operation === 'subscriptions' ? owned :
      operation === 'subscribe' || owned.includes(endpointHash) ? [endpointHash] : [];
    changed(user, targets);
    // A newer choice for the same browser supersedes an unsent enrollment.
    // A pending removal survives until a conflicting transfer is published.
    for (const [id, item] of pending) {
      if (item.operation === 'subscribe' && targets.includes(item.endpointHash)) pending.delete(id);
    }
    pending.set(user, { session, operation, endpointHash, publicKey, binding, ticket, deadline: clock() + 30000 });
    return { ticket };
  }
  function settle(user, session, ticket) {
    const item = active(user);
    if (item && item.session === session && item.ticket === ticket) pending.delete(user);
  }
  function consume(user, session, operation, ticket, input) {
    const item = active(user);
    if (!item || item.session !== session || item.operation !== operation || item.ticket !== ticket ||
        (operation !== 'subscriptions' && item.endpointHash !== targetHash(input?.endpoint)) ||
        (operation === 'subscribe' && item.binding !== enrollmentBinding(input))) {
      throw stale();
    }
    pending.delete(user);
    changed(user, []);
    return item.publicKey;
  }
  function invalidate(user, hash) {
    if (!user && !hash) { views.clear(); return pending.clear(); }
    changed(user, hash ? [hash] : [], Boolean(hash));
    if (!hash) return pending.delete(user);
    for (const [id, item] of pending) {
      if (item.endpointHash === hash || (id === user && item.operation === 'subscriptions')) pending.delete(id);
    }
  }
  return { observe, active, prepare, consume, settle, invalidate };
}

module.exports = { createPushIntents };
