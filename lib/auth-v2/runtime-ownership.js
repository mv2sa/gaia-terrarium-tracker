'use strict';

// Own promises, not HTTP responses. Closing never calls an initializer or recovery
// entry point; the resource callback may only inspect already-owned handles.
function createAuthRuntimeOwnership({ runtimeLifecycle, label, closeResource = () => {}, after = [] }) {
  const pending = new Set();
  let closing = false, closePromise;
  function assertOpen() {
    if (closing) throw Object.assign(new Error('Auth resource is closing'), { code: 'RUNTIME_SHUTTING_DOWN', status: 503 });
  }
  function retain(promise) {
    pending.add(promise);
    promise.then(() => pending.delete(promise), () => pending.delete(promise));
    return promise;
  }
  function run(fn) {
    assertOpen();
    if (runtimeLifecycle) {
      // run dispatches immediately, but its promise is ownership, not the API's
      // return value. Synchronous auth transactions must remain synchronous.
      let result, thrown;
      const owned = runtimeLifecycle.run(label, () => {
        try { result = fn(); return result; }
        catch (error) { thrown = error; throw error; }
      });
      retain(owned);
      if (thrown) throw thrown;
      return result;
    }
    // Preserve synchronous legacy return values and immediate initializer dispatch.
    const result = fn();
    retain(Promise.resolve(result));
    return result;
  }
  function defer(dispatch, fn) {
    assertOpen();
    return retain(runtimeLifecycle ? runtimeLifecycle.defer(label, dispatch, fn) : new Promise((resolve, reject) => {
      dispatch(() => { try { resolve(fn()); } catch (error) { reject(error); } });
    }));
  }
  function close() {
    if (closePromise) return closePromise;
    closing = true;
    closePromise = (async () => {
      while (pending.size) await Promise.allSettled([...pending]);
      // Preserve close status results for the coordinator as well as rejections.
      // Settled request failures are not evidence of unresolved resource state.
      return await closeResource();
    })();
    return closePromise;
  }
  if (runtimeLifecycle) runtimeLifecycle.registerResource(label, close, { after });
  return { run, defer, close, assertOpen };
}

module.exports = { createAuthRuntimeOwnership };
