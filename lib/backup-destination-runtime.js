'use strict';

function createBackupDestinationOperationOwner() {
  const pending = new Set();
  const keyed = new Map();

  function run(key, operation, coalesce = false) {
    const previous = key === null ? null : keyed.get(key);
    if (coalesce && previous) return previous.promise;
    const entry = { key, promise: null };
    const promise = previous
      ? previous.promise.catch(() => {}).then(operation)
      : Promise.resolve().then(operation);
    entry.promise = promise;
    pending.add(entry);
    if (key !== null) keyed.set(key, entry);
    const settle = () => {
      pending.delete(entry);
      if (key !== null && keyed.get(key) === entry) keyed.delete(key);
    };
    promise.then(settle, settle);
    return promise;
  }

  async function drain() {
    while (pending.size) await Promise.allSettled([...pending].map(entry => entry.promise));
  }

  return Object.freeze({ run, drain, get size() { return pending.size; } });
}

function trackBackupDestinationSourceCleanup(operationOwner, unsafeRuntime, consumerId, cleanup) {
  return operationOwner.run(`source-cleanup:${consumerId}`, async () => {
    try { return await cleanup(); }
    catch (error) {
      unsafeRuntime.add(`backup:destinations:source-cleanup:${consumerId}`);
      throw error;
    }
  }, true);
}

function requestBackupDestinationSourceRelease(operationOwner, unsafeRuntime, releaseLease, info) {
  const attemptId = info.attempt.attemptId;
  const cleanup = trackBackupDestinationSourceCleanup(operationOwner, unsafeRuntime, attemptId,
    () => releaseLease(info.handle));
  void cleanup.catch(() => { info.quiescent = false; unsafeRuntime.add(attemptId); });
}

function createBackupDestinationSessionCloser(unsafeRuntime, closeUncertain) {
  return function closeDestinationSession(destinationSession, attemptId) {
    if (!destinationSession || destinationSession.closeAttempted === true) {
      if (destinationSession?.closeFailed) throw closeUncertain();
      return true;
    }
    destinationSession.closeAttempted = true;
    try { destinationSession.session.close(); return true; }
    catch (_) {
      destinationSession.closeFailed = true;
      unsafeRuntime.add(attemptId);
      throw closeUncertain();
    }
  };
}

module.exports = Object.freeze({ createBackupDestinationOperationOwner,
  trackBackupDestinationSourceCleanup, requestBackupDestinationSourceRelease,
  createBackupDestinationSessionCloser });
