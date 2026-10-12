'use strict';

// Project Amora 2.0, A2-11.1: bounded, redacted, in-memory diagnostics log ring.
//
// Factory only -- no module-level state, no disk persistence. A single instance is meant to be
// constructed once by a composition root (out of scope for this sub-todo) and threaded by
// reference wherever it is needed, exactly like the other bounded in-memory precedents in this
// codebase. Every entry is redacted
// synchronously *before* it is stored -- the ring's memory must never hold an unredacted secret,
// even transiently between requests.

const { redactDiagnosticsLog } = require('./diagnostics-redaction');

const DEFAULT_MAX_EVENTS = 500;
const DEFAULT_MAX_BYTES = 512 * 1024; // 512 KiB
const TIMESTAMP_FAILURE_PLACEHOLDER = 'unknown';
// Deliberately a single fixed string with no interpolated data (not even the message length or a
// fragment of the original text) -- a redaction failure must never leak anything about the input
// that failed to redact. `stats().redactionErrorCount` is the separate, safe place to observe how
// often this happened.
const REDACTION_FAILURE_PLACEHOLDER = '[REDACTION_ERROR] entry dropped before retention';

function createDiagnosticsLogRing(deps = {}) {
  const {
    maxEvents = DEFAULT_MAX_EVENTS,
    maxBytes = DEFAULT_MAX_BYTES,
    redact = redactDiagnosticsLog,
    // A single injected clock is enough: every retained entry only ever needs one deterministic
    // timestamp source (`at`), so there is no second `nowMs`-shaped dependency that would sit
    // unused -- keeping the dependency list exactly as large as what push() actually consumes.
    dateFactory = () => new Date()
  } = deps;

  // Oldest-first. Only push()/clear() ever mutate this array; snapshot() always returns a copy.
  let entries = [];
  let seq = 0;
  let totalBytes = 0;
  let droppedCount = 0; // evicted for capacity -- distinct from a redaction failure.
  let redactionErrorCount = 0;

  function evictUntilWithinBounds() {
    while (entries.length > 0 && (entries.length > maxEvents || totalBytes > maxBytes)) {
      const removed = entries.shift();
      totalBytes -= removed.bytes;
      droppedCount += 1;
    }
  }

  function push(level, scope, message, redactionOptions) {
    let safeMessage;
    try {
      safeMessage = redact(String(message ?? ''), redactionOptions);
      if (typeof safeMessage !== 'string') safeMessage = String(safeMessage ?? '');
    } catch (_err) {
      redactionErrorCount += 1;
      safeMessage = REDACTION_FAILURE_PLACEHOLDER;
    }
    const bytes = Buffer.byteLength(safeMessage, 'utf8');
    let at;
    try {
      at = dateFactory().toISOString();
    } catch (_err) {
      at = TIMESTAMP_FAILURE_PLACEHOLDER;
    }
    entries.push({
      seq: seq++,
      at,
      level,
      scope,
      message: safeMessage,
      bytes
    });
    totalBytes += bytes;
    // A single entry larger than maxBytes on its own is still bounded correctly: the loop keeps
    // shifting (including the just-pushed entry, if nothing smaller remains) until the ring is
    // back within both caps, even if that means ending up empty. It never retains a
    // partially-evicted entry.
    evictUntilWithinBounds();
  }

  function snapshot() {
    // Plain-array, plain-object copy: callers (e.g. bundle creation) never hold a live reference
    // into ring-internal state, so a concurrent push()/clear() can never mutate a snapshot
    // already handed out, and mutating a returned entry can never corrupt the ring.
    return entries.map(entry => ({ ...entry }));
  }

  function snapshotRedactedText() {
    return snapshot()
      .map(entry => `${entry.at} [${entry.level}] ${entry.scope}: ${entry.message}`)
      .join('\n');
  }

  function stats() {
    return {
      count: entries.length,
      bytes: totalBytes,
      maxEvents,
      maxBytes,
      droppedCount,
      redactionErrorCount
    };
  }

  function clear() {
    entries = [];
    totalBytes = 0;
    droppedCount = 0;
    redactionErrorCount = 0;
  }

  return { push, snapshot, snapshotRedactedText, stats, clear };
}

module.exports = {
  DEFAULT_MAX_EVENTS,
  DEFAULT_MAX_BYTES,
  REDACTION_FAILURE_PLACEHOLDER,
  TIMESTAMP_FAILURE_PLACEHOLDER,
  createDiagnosticsLogRing
};
