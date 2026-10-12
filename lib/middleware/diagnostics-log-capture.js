'use strict';

const { ARCADIA_DEMO_ACTIVE } = require('./arcadia-scope-policy');

const DEMO_ROUTE_PREFIX = /^\/api\/demo(?:\/|$)/i;
// Registry reads augment the real registry with the caller's session Demo terrarium outside the
// generic Arcadia policy table, so this one surface needs the pure session classifier as well.
const DEMO_SESSION_AWARE_PATH = /^\/api\/terrariums\/?$/i;

// Project Amora 2.0, A2-11.1: HTTP-level diagnostics log capture middleware.
//
// Captures only method + req.path + status + duration for every request that finishes -- no
// query string, headers, body, or cookies ever reach the ring. Demo/Arcadia-scoped requests
// (`req.tPaths.demo === true`) are dropped at finish time. Requests that finish before scoping
// are also dropped because their demo status cannot be proven: a process-global ring must never
// mix in per-session Arcadia workspace activity from one or many concurrent demo sessions.
function createDiagnosticsLogCapture(deps = {}) {
  const {
    logger,
    nowMs = () => Date.now(),
    isActiveDemoSession = () => false,
    redactionOptions,
    scope = 'http'
  } = deps;

  // Computed once per middleware instance (composition-root construction time), not per request:
  // scope/redactionOptions are fixed wiring configuration, not request-dependent. `logger.child`
  // is how a plain console-style logger (lib/diagnostics-logger.js) gets a distinct scope/
  // redaction context without this middleware adopting the incompatible fixed
  // (scope, message, redactionOptions) call signature itself. Falls back to the injected logger
  // as-is for a minimal fake that never implements `child`.
  const childOverrides = redactionOptions === undefined ? {} : { redactionOptions };
  const scopedLogger = logger && typeof logger.child === 'function'
    ? logger.child(scope, childOverrides)
    : logger;

  return function diagnosticsLogCapture(req, res, next) {
    const startedAtMs = nowMs();
    res.on('finish', () => {
      try {
        // Terrarium/demo scoping middleware runs later in the chain but always resolves well
        // before the response finishes, so req.tPaths is populated by the time this listener
        // fires even though it is registered earlier.
        if (
          !req.tPaths ||
          req.tPaths.demo === true ||
          req[ARCADIA_DEMO_ACTIVE] === true ||
          DEMO_ROUTE_PREFIX.test(req.path) ||
          (DEMO_SESSION_AWARE_PATH.test(req.path) && isActiveDemoSession(req))
        ) return;
        const durationMs = Math.max(0, nowMs() - startedAtMs);
        scopedLogger.info(`${req.method} ${req.path} -> ${res.statusCode} (${durationMs}ms)`);
      } catch (_err) {
        // A logger/formatter failure must never surface here -- the response has already
        // finished, so there is no request left to fail.
      }
    });
    next();
  };
}

module.exports = { createDiagnosticsLogCapture };
