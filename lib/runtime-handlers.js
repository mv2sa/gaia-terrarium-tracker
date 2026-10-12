'use strict';

const { AsyncResource } = require('node:async_hooks');

// Explicit wrappers, not an Express/router patch. Callback mode never uses
// finish/close as a substitute for next() or a returned settlement promise.
function createRuntimeHandlers({ runtimeLifecycle }) {
  function invoke(label, fn, receiver, args, next, callbackMode) {
    let forwarded = false;
    const forward = value => {
      if (forwarded) return;
      forwarded = true;
      try { next(value); }
      catch (_) { runtimeLifecycle.reportFailure(`${label}:next-threw`); }
    };
    const fail = error => {
      if (forwarded) runtimeLifecycle.reportFailure(`${label}:after-next`);
      else forward(error);
    };
    try {
      return runtimeLifecycle.run(label, () => new Promise(resolve => {
        let returned = false, passed = false, promiseReturned = false;
        // External callbacks may invoke next from another async context. Restore
        // the live owner before handing execution to the next registered wrapper.
        const trackedNext = AsyncResource.bind(value => {
          passed = true;
          forward(value);
          if (returned && !promiseReturned) resolve();
        });
        try {
          const value = fn.apply(receiver, [...args, trackedNext]);
          promiseReturned = Boolean(value && typeof value.then === 'function');
          returned = true;
          if (promiseReturned) Promise.resolve(value).then(resolve, error => { fail(error); resolve(); });
          else if (!callbackMode || passed) resolve();
        } catch (error) { fail(error); resolve(); }
      }));
    } catch (error) { fail(error); return Promise.resolve(); }
  }

  function wrap(label, fn, callbackMode, errorMode) {
    if (typeof fn !== 'function') throw new TypeError('Explicit lifecycle handler required');
    if (errorMode) return function runtimeErrorHandler(error, req, res, next) {
      return invoke(label, fn, this, [error, req, res], next, callbackMode);
    };
    return function runtimeHandler(req, res, next) {
      return invoke(label, fn, this, [req, res], next, callbackMode);
    };
  }

  return {
    handler: (label, fn) => wrap(label, fn, false, false),
    middleware: (label, fn) => wrap(label, fn, true, false),
    errorHandler: (label, fn) => wrap(label, fn, false, true),
    errorMiddleware: (label, fn) => wrap(label, fn, true, true)
  };
}

module.exports = { createRuntimeHandlers };
