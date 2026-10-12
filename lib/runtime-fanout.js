'use strict';

// Keep the caller's ownership until every started sibling (and its returned
// continuations) settles. Preserve Promise.all's original first rejection.
async function waitForAllStarted(operations) {
  const pending = operations.map(operation => Promise.resolve().then(operation));
  try {
    return await Promise.all(pending);
  } catch (error) {
    await Promise.allSettled(pending);
    throw error;
  }
}

module.exports = { waitForAllStarted };
