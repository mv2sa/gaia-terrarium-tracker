'use strict';

const { randomUUID } = require('node:crypto');
const { hashEndpoint, MAX_ENDPOINT_LENGTH } = require('./buzz-push-validation');
const MAX_PENDING_PER_KIND = 64;

function targetHash(endpoint) {
  if (typeof endpoint !== 'string' || endpoint.length > MAX_ENDPOINT_LENGTH) return null;
  try { return hashEndpoint(new URL(endpoint).href); }
  catch { return null; }
}

// The single Buzz writer consumes a ticket and mutates storage synchronously.
// Restart, expiry and conflicting binding changes invalidate delayed requests. Tickets
// never grant access: the route must verify the account and session every time.
function createPushIntents(clock = () => performance.now()) {
  const pending = new Map();
  function active(user) {
    const item = pending.get(user);
    if (item && clock() >= item.deadline) pending.delete(user);
    return pending.get(user);
  }
  function prepare(user, session, operation, { endpointHash, publicKey } = {}) {
    if (!['subscribe', 'unsubscribe', 'subscriptions'].includes(operation) ||
        (operation !== 'subscriptions' && (typeof endpointHash !== 'string' || !/^[a-f0-9]{64}$/.test(endpointHash))) ||
        (operation === 'subscribe' && (typeof publicKey !== 'string' || !/^[A-Za-z0-9_-]{87}$/.test(publicKey)))) {
      throw Object.assign(new Error('Invalid push change.'), { code: 'BUZZ_INVALID' });
    }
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
    const ticket = randomUUID();
    // A newer choice for the same browser supersedes an unsent enrollment.
    // A pending removal survives until a conflicting transfer is published.
    if (endpointHash) for (const [id, item] of pending) {
      if (item.operation === 'subscribe' && item.endpointHash === endpointHash) pending.delete(id);
    }
    pending.set(user, { session, operation, endpointHash, publicKey, ticket, deadline: clock() + 30000 });
    return { ticket };
  }
  function settle(user, session, ticket) {
    const item = active(user);
    if (item && item.session === session && item.ticket === ticket) pending.delete(user);
  }
  function consume(user, session, operation, ticket, endpoint) {
    const item = active(user);
    if (!item || item.session !== session || item.operation !== operation || item.ticket !== ticket ||
        (operation !== 'subscriptions' && item.endpointHash !== targetHash(endpoint))) {
      throw Object.assign(new Error('Push change is stale.'), { code: 'BUZZ_PUSH_STALE' });
    }
    pending.delete(user);
    return item.publicKey;
  }
  function invalidate(user, hash) {
    if (!user && !hash) return pending.clear();
    if (!hash) return pending.delete(user);
    for (const [id, item] of pending) {
      if (item.endpointHash === hash || (id === user && item.operation === 'subscriptions')) pending.delete(id);
    }
  }
  return { active, prepare, consume, settle, invalidate };
}

module.exports = { createPushIntents };
