'use strict';

const { redactDiagnosticsLog } = require('./diagnostics-redaction');

// Project Amora 2.0, A2-11.1: structured logger injection adapter.
//
// Deliberately NOT the design sketch's `(scope, message, redactionOptions)` call signature --
// every existing call site in this codebase uses the injected `logger` exactly like `console`
// (`logger.error('[scope] message:', err)`, `logger.warn(...)`, variadic `logger.log(...)`, ...).
// This factory wraps an `underlying` console-like object with the SAME variadic
// debug/info/log/warn/error(...args) shape, so a composition root can swap `logger: console` for
// `logger: createDiagnosticsLogger({ underlying: console, ring })` at a call site without
// changing a single existing `logger.*(...)` call anywhere in that service. It never reassigns
// any property of the real global `console` object -- this is a plain wrapper object handed to
// `deps.logger`, not a monkeypatch.

const DEFAULT_MAX_MESSAGE_LENGTH = 4096;
const LEVELS = ['debug', 'info', 'log', 'warn', 'error'];
const MAX_FORMATTED_ARGUMENT_LENGTH = 64 * 1024;
const OMITTED_VALUE = '[VALUE_OMITTED]';
const TRUNCATED_MESSAGE = '…[truncated]';

// Errors are formatted from their name/message only -- never their `.stack` (absolute filesystem
// paths, and far less bounded than any other argument shape) -- before the ring's own
// redact-before-retention pass (lib/diagnostics-redaction.js) runs over the resulting text.
function formatArgForRing(value, maxLength = MAX_FORMATTED_ARGUMENT_LENGTH) {
  if (value instanceof Error) {
    const message = `${value.name || 'Error'}: ${value.message || ''}`;
    return message.length <= maxLength ? message : OMITTED_VALUE;
  }
  if (typeof value === 'string') return value.length <= maxLength ? value : OMITTED_VALUE;
  if (value === undefined || value === null || typeof value === 'boolean' || typeof value === 'number') {
    return String(value);
  }
  if (typeof value === 'bigint') return '[bigint]';
  if (typeof value === 'symbol') return '[symbol]';
  if (typeof value === 'function') return '[function]';
  return Array.isArray(value) ? '[array]' : '[object]';
}

function redactAndBound(message, maxMessageLength, redact, redactionOptions) {
  const redacted = redact(message, redactionOptions);
  if (redacted.length <= maxMessageLength) return redacted;
  return `${redacted.slice(0, maxMessageLength)}${TRUNCATED_MESSAGE}`;
}

function boundedRingMessage(args, maxMessageLength, redact, redactionOptions) {
  let joined = '';
  for (const arg of args) {
    const formatted = formatArgForRing(arg);
    const safeArgument = redactAndBound(formatted, MAX_FORMATTED_ARGUMENT_LENGTH, redact, redactionOptions);
    const separator = joined ? ' ' : '';
    if (joined.length + separator.length + safeArgument.length > maxMessageLength) {
      return redactAndBound(`${joined}${separator}${safeArgument}`, maxMessageLength, redact, redactionOptions);
    }
    joined += `${separator}${safeArgument}`;
  }
  return redactAndBound(joined, maxMessageLength, redact, redactionOptions);
}

function createDiagnosticsLogger(deps = {}) {
  const {
    underlying = console,
    ring,
    onRecord,
    scope = 'app',
    redactionOptions,
    maxMessageLength = DEFAULT_MAX_MESSAGE_LENGTH,
    redact = redactDiagnosticsLog
  } = deps;

  function capture(level, args) {
    try {
      const redacted = boundedRingMessage(args, maxMessageLength, redact, redactionOptions);
      ring.push(level, scope, redacted, redactionOptions);
      if (typeof onRecord === 'function') {
        try { onRecord(level, scope, redacted); } catch (_err) { /* best effort */ }
      }
    } catch (_err) {
      // A ring/formatting failure must never break the caller's underlying logging call -- the
      // diagnostics ring is a best-effort side channel, not a dependency of the request path.
    }
  }

  function bindLevel(level) {
    return function (...args) {
      capture(level, args);
      // Preserve the underlying logger's own `this` and every argument unchanged, exactly as if
      // the caller had invoked `underlying[level](...args)` directly -- required for loggers
      // whose methods read `this` (e.g. a bound child logger), and so console output/behavior
      // never differs from calling the injected logger directly.
      const fn = underlying[level] || underlying.log;
      return fn.apply(underlying, args);
    };
  }

  const logger = {};
  for (const level of LEVELS) logger[level] = bindLevel(level);

  // Lets a caller derive a distinctly-scoped (and/or distinctly-redacted) logger that still
  // shares the same ring and underlying console, without ever changing the
  // debug/info/log/warn/error(...args) call sites that already exist -- e.g. the HTTP capture
  // middleware scopes itself this way instead of taking on the fixed-signature shape.
  logger.child = function child(childScope, overrides = {}) {
    return createDiagnosticsLogger({
      underlying,
      ring,
      onRecord,
      redactionOptions,
      maxMessageLength,
      redact,
      ...overrides,
      scope: childScope
    });
  };

  return logger;
}

module.exports = { DEFAULT_MAX_MESSAGE_LENGTH, createDiagnosticsLogger, formatArgForRing };
