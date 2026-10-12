'use strict';

// Request-scoped dependency injection. Each route factory explicitly opts into
// registration; no Express internals, prototypes or existing routers are patched.
const runtimeHandlersKey = Symbol('runtimeHandlers');
const registeredRouter = Symbol('registeredRouter');
const callbackRegistration = Symbol('callbackRegistration');

// Registration descriptor, not a function patch. Only callback completion mode
// is selected here; function arity is used solely for Express error dispatch.
function runtimeCallback(fn) {
  if (typeof fn !== 'function') throw new TypeError('Callback middleware required');
  return Object.freeze({ [callbackRegistration]: fn });
}

function createRuntimeRouter(router) {
  const registration = function runtimeRouter(req, res, next) { return router(req, res, next); };
  // Preserve the public app/router surface (locals and domain-owned properties).
  // Inheritance forwards access without inspecting any registrations.
  Object.setPrototypeOf(registration, router);
  registration[registeredRouter] = true;
  for (const method of ['get', 'head', 'post', 'put', 'patch', 'delete', 'options', 'all', 'use']) {
    registration[method] = (...args) => {
      const wrap = value => {
        if (Array.isArray(value)) return value.map(wrap);
        const callback = value && value[callbackRegistration];
        if (callback) value = callback;
        if (typeof value !== 'function') return value;
        if (value[registeredRouter]) return value;
        if (value.length === 4) return function runtimeError(error, req, res, next) {
          const handlers = req[runtimeHandlersKey];
          return handlers ? handlers[callback ? 'errorMiddleware' : 'errorHandler']('route-error', value).call(this, error, req, res, next) : value.call(this, error, req, res, next);
        };
        return function runtimeRoute(req, res, next) {
          const handlers = req[runtimeHandlersKey];
          if (!handlers) return value.call(this, req, res, next);
          return handlers[callback ? 'middleware' : 'handler']('route', value).call(this, req, res, next);
        };
      };
      router[method](...args.map(wrap));
      return registration;
    };
  }
  return registration;
}

function injectRuntimeHandlers(handlers) {
  return (req, res, next) => { req[runtimeHandlersKey] = handlers; next(); };
}

module.exports = { createRuntimeRouter, injectRuntimeHandlers, runtimeCallback };
