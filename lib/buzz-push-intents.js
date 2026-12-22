'use strict';

const { randomUUID } = require('node:crypto');

// The single Buzz writer consumes a ticket and mutates storage synchronously.
// Restart, expiry and any binding change invalidate delayed requests. Tickets
// never grant access: the route must verify the account and session every time.
function createPushIntents(clock = () => performance.now()) {
  const pending = new Map();
  function active(user) {
    const item = pending.get(user);
    if (item && clock() >= item.deadline) pending.delete(user);
    return pending.get(user);
  }
  function prepare(user, session, operation) {
    if (!['subscribe', 'unsubscribe', 'subscriptions'].includes(operation)) {
      throw Object.assign(new Error('Invalid push change.'), { code: 'BUZZ_INVALID' });
    }
    pending.delete(user);
    if (pending.size >= 64) pending.delete(pending.keys().next().value);
    const ticket = randomUUID();
    pending.set(user, { session, operation, ticket, deadline: clock() + 30000 });
    return { ticket };
  }
  function settle(user, session, ticket) {
    const item = active(user);
    if (item && item.session === session && item.ticket === ticket) pending.delete(user);
  }
  function consume(user, session, operation, ticket) {
    const item = active(user);
    if (!item || item.session !== session || item.operation !== operation || item.ticket !== ticket) {
      throw Object.assign(new Error('Push change is stale.'), { code: 'BUZZ_PUSH_STALE' });
    }
    // A transfer affects both accounts. Even a no-op removal must supersede
    // earlier enrollments which have not reached the server yet.
    pending.clear();
  }
  return { active, prepare, consume, settle, invalidate: () => pending.clear() };
}

module.exports = { createPushIntents };
