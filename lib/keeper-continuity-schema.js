'use strict';

// EV-03C Keeper Continuity Schema
//
// Defines the strict manifest-v2 scope for immutable historical keeper attribution.
// Contract: docs/backup-restore-semantics.md §"Evergreen EV-03 keeper continuity manifest v2"
//
// Wire manifest (backup-manifest.json inside the archive closure):
//   { "format": "terrarium-tracker-backup", "version": 2,
//     "archive_scope": "keeper_continuity", "generated_at": "<instant>",
//     "events": [ { "event_id": "<uuidv4>", "timestamp": "<instant>",
//                   "transition": "<one of 5>", "actor_label": "<label>",
//                   "subject_label": "<label>" } ] }
//
// Authority file (<NOTES_DIR>/keeper-continuity/events.json):
//   { "format": "terrarium-tracker-keeper-continuity", "version": 1, "events": [...] }
//
// Both documents share the same event schema, ordering, and 10 000-event cap.

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const WIRE_FORMAT = 'terrarium-tracker-backup';
const WIRE_VERSION = 2;
const WIRE_SCOPE = 'keeper_continuity';

const AUTHORITY_FORMAT = 'terrarium-tracker-keeper-continuity';
const AUTHORITY_VERSION = 1;

const MAX_EVENTS = 10_000;

const WIRE_TOP_KEYS = ['format', 'version', 'archive_scope', 'generated_at', 'events'];
const WIRE_EVENT_KEYS = ['event_id', 'timestamp', 'transition', 'actor_label', 'subject_label'];
const AUTHORITY_TOP_KEYS = ['format', 'version', 'events'];

const TRANSITIONS = Object.freeze([
  'owner_promoted',
  'owner_demoted',
  'owner_access_removed',
  'self_owner_demoted',
  'self_owner_access_removed',
]);

// Lowercase UUIDv4 with required RFC 4122 version (4) and variant (8/9/a/b) bits.
const UUID_V4_LC = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

// Strict UTC millisecond instant: exactly YYYY-MM-DDTHH:mm:ss.sssZ
const INSTANT_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

// ---------------------------------------------------------------------------
// Primitive validators
// ---------------------------------------------------------------------------

/**
 * True when `v` is a lowercase UUIDv4 with the required RFC 4122 version/variant bits.
 * @param {unknown} v
 * @returns {boolean}
 */
function isEventId(v) {
  return typeof v === 'string' && UUID_V4_LC.test(v);
}

/**
 * True when `v` is a strict UTC millisecond instant that round-trips through Date.
 * @param {unknown} v
 * @returns {boolean}
 */
function isInstant(v) {
  if (typeof v !== 'string' || !INSTANT_RE.test(v)) return false;
  // Reject impossible dates (e.g. Feb 30) by round-tripping through Date.
  // Invalid dates throw from toISOString(); catch that as a rejection.
  try {
    return new Date(v).toISOString() === v;
  } catch (_) {
    return false;
  }
}

/**
 * True when `v` is a non-empty string that contains no control characters
 * and whose UTF-8 encoding is at most 120 bytes.
 * @param {unknown} v
 * @returns {boolean}
 */
function isLabel(v) {
  if (typeof v !== 'string' || v.length === 0) return false;
  if (v.trim() !== v) return false;
  // Do not allow UTF-16 strings containing malformed Unicode. Buffer would
  // otherwise silently replace lone surrogates with U+FFFD.
  for (let i = 0; i < v.length; i++) {
    const code = v.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = v.charCodeAt(++i);
      if (!Number.isInteger(next) || next < 0xdc00 || next > 0xdfff) return false;
    } else if (code >= 0xdc00 && code <= 0xdfff) return false;
  }
  return (
    // Persisted labels are immutable: whitespace is content, not something to normalize.
    !/[\u0000-\u001f\u007f\u0080-\u009f]/u.test(v) &&
    Buffer.byteLength(v, 'utf8') <= 120
  );
}

/**
 * True when `v` is one of the five canonical keeper-continuity transitions.
 * @param {unknown} v
 * @returns {boolean}
 */
function isTransition(v) {
  return typeof v === 'string' && TRANSITIONS.includes(v);
}

// ---------------------------------------------------------------------------
// Object-shape helpers
// ---------------------------------------------------------------------------

/**
 * True when `obj` is a plain object with exactly the same key SET as `keys`.
 * JSON object key order is not semantic; insertion order is not enforced.
 * @param {unknown} obj
 * @param {readonly string[]} keys
 * @returns {boolean}
 */
function hasExactKeys(obj, keys) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return false;
  const actual = Object.keys(obj);
  if (actual.length !== keys.length) return false;
  const expected = new Set(keys);
  return actual.every(k => expected.has(k));
}

// ---------------------------------------------------------------------------
// Event validation
// ---------------------------------------------------------------------------

/**
 * Validate a single continuity event object.  Throws on any violation.
 * @param {unknown} e
 * @param {string} context  human-readable location for error messages
 */
function validateEvent(e, context = 'event') {
  if (!hasExactKeys(e, WIRE_EVENT_KEYS)) {
    throw new Error(`Keeper continuity ${context}: must have exactly keys ${WIRE_EVENT_KEYS.join(', ')}.`);
  }
  if (!isEventId(e.event_id)) {
    throw new Error(`Keeper continuity ${context}: event_id must be a lowercase UUIDv4.`);
  }
  if (!isInstant(e.timestamp)) {
    throw new Error(`Keeper continuity ${context}: timestamp must be a strict UTC millisecond instant.`);
  }
  if (!isTransition(e.transition)) {
    throw new Error(`Keeper continuity ${context}: transition "${e.transition}" is not a valid transition.`);
  }
  if (!isLabel(e.actor_label)) {
    throw new Error(`Keeper continuity ${context}: actor_label is invalid.`);
  }
  if (!isLabel(e.subject_label)) {
    throw new Error(`Keeper continuity ${context}: subject_label is invalid.`);
  }
}

// ---------------------------------------------------------------------------
// Event ordering
// ---------------------------------------------------------------------------

/**
 * Compare two validated events for canonical ordering: timestamp ascending,
 * then event_id ascending for ties.
 * @param {{ timestamp: string, event_id: string }} a
 * @param {{ timestamp: string, event_id: string }} b
 * @returns {number}
 */
function compareEvents(a, b) {
  if (a.timestamp < b.timestamp) return -1;
  if (a.timestamp > b.timestamp) return 1;
  if (a.event_id < b.event_id) return -1;
  if (a.event_id > b.event_id) return 1;
  return 0;
}

/**
 * True when the events array is already in canonical order (no sort needed).
 * @param {Array<{ timestamp: string, event_id: string }>} events
 * @returns {boolean}
 */
function isSorted(events) {
  for (let i = 1; i < events.length; i++) {
    if (compareEvents(events[i - 1], events[i]) > 0) return false;
  }
  return true;
}

// ---------------------------------------------------------------------------
// Wire manifest validation
// ---------------------------------------------------------------------------

/**
 * Parse a wire JSON buffer with duplicate-key rejection and strict UTF-8 requirement.
 * Returns the parsed value.  Throws on any violation.
 * @param {Buffer|string} raw
 * @returns {unknown}
 */
function parseStrictJson(raw) {
  const text = typeof raw === 'string' ? raw : (() => {
    // Verify the input is valid UTF-8 using a fatal decoder — any invalid byte
    // sequence throws instead of substituting U+FFFD.
    try {
      return new TextDecoder('utf-8', { fatal: true }).decode(raw);
    } catch (_) {
      throw new Error('Keeper continuity wire JSON is not valid UTF-8.');
    }
  })();

  // Detect duplicate keys before parsing for structure.
  checkDuplicateJsonKeys(text);

  return JSON.parse(text);
}

/**
 * Scan JSON text for duplicate keys at any object level.
 * Throws an error naming the first duplicate key found.
 * This is intentionally a simple recursive descent scanner that handles
 * the JSON subset produced by this module (no edge cases involving
 * escaped quotes in property names that would fool a regex approach).
 * @param {string} text
 */
function checkDuplicateJsonKeys(text) {
  let pos = 0;

  function skipWhitespace() {
    while (pos < text.length && /\s/.test(text[pos])) pos++;
  }

  function parseString() {
    // pos is on the opening "
    pos++; // skip "
    let result = '';
    while (pos < text.length) {
      const ch = text[pos];
      if (ch === '\\') {
        pos++; // skip backslash
        if (pos >= text.length) throw new Error('Unterminated string in JSON.');
        const esc = text[pos];
        pos++;
        if (esc === 'u') {
          // \uXXXX — decode the four hex digits to a real character.
          const hex = text.slice(pos, pos + 4);
          if (!/^[0-9a-fA-F]{4}$/.test(hex)) {
            throw new Error('Invalid \\uXXXX escape in JSON string.');
          }
          result += String.fromCharCode(parseInt(hex, 16));
          pos += 4;
        } else {
          // Other escapes: map to canonical character.
          const escMap = { '"': '"', '\\': '\\', '/': '/', b: '\b', f: '\f', n: '\n', r: '\r', t: '\t' };
          result += esc in escMap ? escMap[esc] : esc;
        }
      } else if (ch === '"') {
        pos++; // skip closing "
        return result;
      } else {
        result += ch;
        pos++;
      }
    }
    throw new Error('Unterminated string in JSON.');
  }

  function parseValue() {
    skipWhitespace();
    if (pos >= text.length) return;
    const ch = text[pos];
    if (ch === '{') {
      parseObject();
    } else if (ch === '[') {
      parseArray();
    } else if (ch === '"') {
      parseString();
    } else {
      // number, true, false, null — scan until delimiter
      while (pos < text.length && !/[\s,\]{}]/.test(text[pos])) pos++;
    }
  }

  function parseObject() {
    pos++; // skip {
    skipWhitespace();
    const keys = new Set();
    if (text[pos] === '}') { pos++; return; }
    while (pos < text.length) {
      skipWhitespace();
      if (text[pos] !== '"') throw new Error('Expected string key in JSON object.');
      const key = parseString();
      if (keys.has(key)) {
        throw new Error(`Keeper continuity wire JSON has duplicate key: "${key}".`);
      }
      keys.add(key);
      skipWhitespace();
      if (text[pos] !== ':') throw new Error('Expected ":" in JSON object.');
      pos++; // skip :
      parseValue();
      skipWhitespace();
      if (text[pos] === '}') { pos++; return; }
      if (text[pos] === ',') { pos++; continue; }
      throw new Error('Expected "," or "}" in JSON object.');
    }
  }

  function parseArray() {
    pos++; // skip [
    skipWhitespace();
    if (text[pos] === ']') { pos++; return; }
    while (pos < text.length) {
      parseValue();
      skipWhitespace();
      if (text[pos] === ']') { pos++; return; }
      if (text[pos] === ',') { pos++; continue; }
      throw new Error('Expected "," or "]" in JSON array.');
    }
  }

  parseValue();
}

/**
 * Validate a parsed wire manifest object for the keeper_continuity scope.
 * Throws on any violation.
 * @param {unknown} manifest
 * @returns {{ events: Array }} the manifest (pass-through for chaining)
 */
function validateWireManifest(manifest) {
  if (!hasExactKeys(manifest, WIRE_TOP_KEYS)) {
    throw new Error('Keeper continuity wire manifest must have exactly the keys: format, version, archive_scope, generated_at, events.');
  }
  if (manifest.format !== WIRE_FORMAT) {
    throw new Error(`Keeper continuity wire manifest: format must be "${WIRE_FORMAT}".`);
  }
  if (manifest.version !== WIRE_VERSION) {
    throw new Error(`Keeper continuity wire manifest: version must be ${WIRE_VERSION}.`);
  }
  if (manifest.archive_scope !== WIRE_SCOPE) {
    throw new Error(`Keeper continuity wire manifest: archive_scope must be "${WIRE_SCOPE}".`);
  }
  if (!isInstant(manifest.generated_at)) {
    throw new Error('Keeper continuity wire manifest: generated_at must be a strict UTC millisecond instant.');
  }
  if (!Array.isArray(manifest.events)) {
    throw new Error('Keeper continuity wire manifest: events must be an array.');
  }
  if (manifest.events.length > MAX_EVENTS) {
    throw new Error(`Keeper continuity wire manifest: at most ${MAX_EVENTS} events are allowed.`);
  }
  const ids = new Set();
  for (let i = 0; i < manifest.events.length; i++) {
    validateEvent(manifest.events[i], `events[${i}]`);
    const id = manifest.events[i].event_id;
    if (ids.has(id)) {
      throw new Error(`Keeper continuity wire manifest: duplicate event_id "${id}".`);
    }
    ids.add(id);
  }
  if (!isSorted(manifest.events)) {
    throw new Error('Keeper continuity wire manifest: events must be ordered by timestamp then event_id.');
  }
  return manifest;
}

// ---------------------------------------------------------------------------
// Authority document validation
// ---------------------------------------------------------------------------

/**
 * Validate a parsed authority document.
 * Throws on any violation.
 * @param {unknown} doc
 * @returns {object} the document (pass-through)
 */
function validateAuthorityDocument(doc) {
  if (!hasExactKeys(doc, AUTHORITY_TOP_KEYS)) {
    throw new Error('Keeper continuity authority: must have exactly the keys: format, version, events.');
  }
  if (doc.format !== AUTHORITY_FORMAT) {
    throw new Error(`Keeper continuity authority: format must be "${AUTHORITY_FORMAT}".`);
  }
  if (doc.version !== AUTHORITY_VERSION) {
    throw new Error(`Keeper continuity authority: version must be ${AUTHORITY_VERSION}.`);
  }
  if (!Array.isArray(doc.events)) {
    throw new Error('Keeper continuity authority: events must be an array.');
  }
  if (doc.events.length > MAX_EVENTS) {
    throw new Error(`Keeper continuity authority: at most ${MAX_EVENTS} events are allowed.`);
  }
  const ids = new Set();
  for (let i = 0; i < doc.events.length; i++) {
    validateEvent(doc.events[i], `events[${i}]`);
    const id = doc.events[i].event_id;
    if (ids.has(id)) {
      throw new Error(`Keeper continuity authority: duplicate event_id "${id}".`);
    }
    ids.add(id);
  }
  if (!isSorted(doc.events)) {
    throw new Error('Keeper continuity authority: events must be ordered by timestamp then event_id.');
  }
  return doc;
}

// ---------------------------------------------------------------------------
// Canonical empty authority document
// ---------------------------------------------------------------------------

/**
 * Return the canonical empty authority document (ENOENT → empty state).
 * @returns {{ format: string, version: number, events: [] }}
 */
function emptyAuthority() {
  return { format: AUTHORITY_FORMAT, version: AUTHORITY_VERSION, events: [] };
}

// ---------------------------------------------------------------------------
// Merge helpers
// ---------------------------------------------------------------------------

/**
 * Merge `incoming` events into `existing` events, applying idempotent/conflict rules:
 *  - identical event_id + identical content → no-op (idempotent)
 *  - identical event_id + different content → throw CONFLICT error
 *  - new event_id → add
 * Returns a new sorted events array capped at MAX_EVENTS.
 * Throws when the merged result would exceed MAX_EVENTS.
 *
 * @param {Array} existing   validated existing events
 * @param {Array} incoming   validated incoming events (may overlap)
 * @returns {Array}          merged, sorted, deduplicated events
 */
function mergeEvents(existing, incoming) {
  // Index existing events by id for O(1) lookup.
  const byId = new Map(existing.map(e => [e.event_id, e]));
  const added = [];

  for (const event of incoming) {
    const prior = byId.get(event.event_id);
    if (prior) {
      // Idempotent: same content is fine, different content is a conflict.
      if (
        prior.timestamp !== event.timestamp ||
        prior.transition !== event.transition ||
        prior.actor_label !== event.actor_label ||
        prior.subject_label !== event.subject_label
      ) {
        const err = new Error(
          `Keeper continuity conflict: event_id "${event.event_id}" already exists with different content.`
        );
        err.code = 'KEEPER_CONTINUITY_CONFLICT';
        err.event_id = event.event_id;
        throw err;
      }
      // Identical → no-op (skip)
    } else {
      added.push(event);
      byId.set(event.event_id, event);
    }
  }

  if (added.length === 0) {
    // Pure no-op — return existing as-is (already sorted and validated).
    return existing;
  }

  const merged = [...existing, ...added];
  if (merged.length > MAX_EVENTS) {
    const err = new Error(
      `Keeper continuity cap exceeded: merging would produce ${merged.length} events (max ${MAX_EVENTS}).`
    );
    err.code = 'KEEPER_CONTINUITY_CAP_EXCEEDED';
    throw err;
  }

  merged.sort(compareEvents);
  return merged;
}

// ---------------------------------------------------------------------------
// Serialization
// ---------------------------------------------------------------------------

/**
 * Serialize a validated authority document or wire manifest to a JSON Buffer
 * (UTF-8, no trailing newline, compact).
 * @param {object} doc
 * @returns {Buffer}
 */
function serializeDocument(doc) {
  return Buffer.from(JSON.stringify(doc), 'utf8');
}

// ---------------------------------------------------------------------------
// Exports
// ---------------------------------------------------------------------------

module.exports = {
  // Constants
  WIRE_FORMAT,
  WIRE_VERSION,
  WIRE_SCOPE,
  AUTHORITY_FORMAT,
  AUTHORITY_VERSION,
  MAX_EVENTS,
  TRANSITIONS,
  WIRE_TOP_KEYS,
  WIRE_EVENT_KEYS,
  AUTHORITY_TOP_KEYS,

  // Primitive validators (exported for direct unit testing)
  isEventId,
  isInstant,
  isLabel,
  isTransition,
  hasExactKeys,
  compareEvents,
  isSorted,

  // Document validators
  validateEvent,
  validateWireManifest,
  validateAuthorityDocument,

  // Parsing
  parseStrictJson,
  checkDuplicateJsonKeys,

  // State helpers
  emptyAuthority,
  mergeEvents,
  serializeDocument,
};
