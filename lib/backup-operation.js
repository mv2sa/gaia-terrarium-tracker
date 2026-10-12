'use strict';

// Parsers return their real completion promise, including retained storage I/O.
// next() admits the consumer; a direct parser response is not a completion signal.
function parsedBackupOperation(parse, handler, req, res, next) {
  let consumer;
  let resolveCallback;
  const callback = new Promise(resolve => { resolveCallback = resolve; });
  callback.catch(() => {});
  const parsed = parse(req, res, error => {
    consumer = error ? Promise.reject(error) : Promise.resolve().then(() => handler(req, res, next));
    resolveCallback(consumer);
    return consumer;
  });
  // Callback-only injected parsers remain supported; direct-response parsers must
  // explicitly return completion instead of relying on response interception.
  return Promise.resolve(parsed || callback).then(() => consumer);
}

function registerBackupOperation(router, method, path, runtimeLifecycle, ...handlers) {
  if (!runtimeLifecycle) return router[method](path, ...handlers);
  const handler = handlers[handlers.length - 1];
  return router[method](path, (req, res, next) => {
    try {
      return runtimeLifecycle.run(`backup:${method}:${path}`, () => handlers.length === 1
        ? handler(req, res, next)
        : parsedBackupOperation(handlers[0], handler, req, res, next)).catch(next);
    } catch (error) { return next(error); }
  });
}

module.exports = { registerBackupOperation };
