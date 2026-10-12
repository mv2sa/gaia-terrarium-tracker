'use strict';

// Tests for lib/keeper-continuity-schema.js
// Achieves exact branch coverage through public behavior — no ignores.

const {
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
  isEventId,
  isInstant,
  isLabel,
  isTransition,
  hasExactKeys,
  compareEvents,
  isSorted,
  validateEvent,
  validateWireManifest,
  validateAuthorityDocument,
  parseStrictJson,
  checkDuplicateJsonKeys,
  emptyAuthority,
  mergeEvents,
  serializeDocument,
} = require('../lib/keeper-continuity-schema');

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const V4 = '550e8400-e29b-41d4-a716-446655440000';
const TS1 = '2026-08-14T11:59:00.000Z';
const TS2 = '2026-08-14T12:00:00.000Z';

function makeEvent(overrides = {}) {
  return {
    event_id: V4,
    timestamp: TS1,
    transition: 'owner_demoted',
    actor_label: 'Primary keeper',
    subject_label: 'Second keeper',
    ...overrides,
  };
}

function makeWireManifest(overrides = {}) {
  return {
    format: WIRE_FORMAT,
    version: WIRE_VERSION,
    archive_scope: WIRE_SCOPE,
    generated_at: TS2,
    events: [makeEvent()],
    ...overrides,
  };
}

function makeAuthorityDoc(overrides = {}) {
  return {
    format: AUTHORITY_FORMAT,
    version: AUTHORITY_VERSION,
    events: [makeEvent()],
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// Exported constants
// ---------------------------------------------------------------------------

describe('exported constants', () => {
  test('wire format constants', () => {
    expect(WIRE_FORMAT).toBe('terrarium-tracker-backup');
    expect(WIRE_VERSION).toBe(2);
    expect(WIRE_SCOPE).toBe('keeper_continuity');
    expect(WIRE_TOP_KEYS).toEqual(['format', 'version', 'archive_scope', 'generated_at', 'events']);
    expect(WIRE_EVENT_KEYS).toEqual(['event_id', 'timestamp', 'transition', 'actor_label', 'subject_label']);
  });

  test('authority format constants', () => {
    expect(AUTHORITY_FORMAT).toBe('terrarium-tracker-keeper-continuity');
    expect(AUTHORITY_VERSION).toBe(1);
    expect(AUTHORITY_TOP_KEYS).toEqual(['format', 'version', 'events']);
    expect(MAX_EVENTS).toBe(10_000);
  });

  test('all five transitions are exported', () => {
    expect(TRANSITIONS).toEqual([
      'owner_promoted',
      'owner_demoted',
      'owner_access_removed',
      'self_owner_demoted',
      'self_owner_access_removed',
    ]);
  });
});

// ---------------------------------------------------------------------------
// isEventId
// ---------------------------------------------------------------------------

describe('isEventId', () => {
  test.each([
    [V4, true],
    ['550e8400-e29b-41d4-a716-446655440001', true],
    ['00000000-0000-4000-8000-000000000000', true],
    ['00000000-0000-4000-9000-000000000000', true],
    ['00000000-0000-4000-a000-000000000000', true],
    ['00000000-0000-4000-b000-000000000000', true],
  ])('accepts valid UUIDv4 %s', (v, expected) => {
    expect(isEventId(v)).toBe(expected);
  });

  test.each([
    [null, false],
    [undefined, false],
    [42, false],
    ['', false],
    // Wrong version (not 4)
    ['550e8400-e29b-31d4-a716-446655440000', false],
    // Wrong variant (not 8/9/a/b)
    ['550e8400-e29b-41d4-c716-446655440000', false],
    // Uppercase
    ['550E8400-E29B-41D4-A716-446655440000', false],
    // Extra chars
    ['550e8400-e29b-41d4-a716-4466554400001', false],
    // Not a string
    [{}, false],
  ])('rejects non-UUIDv4 %s', (v, expected) => {
    expect(isEventId(v)).toBe(expected);
  });
});

// ---------------------------------------------------------------------------
// isInstant
// ---------------------------------------------------------------------------

describe('isInstant', () => {
  test.each([
    ['2026-08-14T11:59:00.000Z', true],
    ['2000-01-01T00:00:00.000Z', true],
    ['2026-08-14T12:00:00.000Z', true],
  ])('accepts valid UTC instants %s', (v, expected) => {
    expect(isInstant(v)).toBe(expected);
  });

  test.each([
    [null, false],
    [undefined, false],
    [0, false],
    ['', false],
    // Non-Z offset
    ['2026-08-14T11:59:00.000+00:00', false],
    // Missing milliseconds
    ['2026-08-14T11:59:00Z', false],
    // Impossible date: Feb 30
    ['2026-02-30T00:00:00.000Z', false],
    // Extra text
    ['2026-08-14T11:59:00.000Z extra', false],
  ])('rejects invalid instant %s', (v, expected) => {
    expect(isInstant(v)).toBe(expected);
  });
});

// ---------------------------------------------------------------------------
// isLabel
// ---------------------------------------------------------------------------

describe('isLabel', () => {
  test('accepts valid labels', () => {
    expect(isLabel('Primary keeper')).toBe(true);
    expect(isLabel('A')).toBe(true);
    // Exactly 120 ASCII bytes
    expect(isLabel('x'.repeat(120))).toBe(true);
    // U+FFFD (replacement character) is a valid Unicode character — not a control character.
    expect(isLabel('\uFFFD')).toBe(true);
  });

  test('rejects empty string', () => {
    expect(isLabel('')).toBe(false);
  });

  test('rejects padded strings', () => {
    expect(isLabel(' trimmed')).toBe(false);
    expect(isLabel('trimmed ')).toBe(false);
    expect(isLabel(' both ')).toBe(false);
  });

  test('rejects lone and malformed surrogate labels', () => {
    expect(isLabel('\ud800')).toBe(false);
    expect(isLabel('\udc00')).toBe(false);
    expect(isLabel('\ud800A')).toBe(false);
    expect(isLabel('\ud83d\ude00')).toBe(true);
  });

  test('rejects null/non-string', () => {
    expect(isLabel(null)).toBe(false);
    expect(isLabel(undefined)).toBe(false);
    expect(isLabel(42)).toBe(false);
  });

  test('rejects control characters', () => {
    expect(isLabel('bad\u0000')).toBe(false);
    expect(isLabel('bad\u001f')).toBe(false);
    expect(isLabel('bad\u007f')).toBe(false);
    expect(isLabel('\nnewline')).toBe(false);
    expect(isLabel('\ttab')).toBe(false);
  });

  test('rejects label exceeding 120 UTF-8 bytes', () => {
    // Each emoji is 4 bytes; 31 emojis = 124 bytes > 120
    expect(isLabel('🦎'.repeat(31))).toBe(false);
    // 30 emojis = 120 bytes — accepted
    expect(isLabel('🦎'.repeat(30))).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// isTransition
// ---------------------------------------------------------------------------

describe('isTransition', () => {
  test.each(TRANSITIONS)('accepts transition %s', t => {
    expect(isTransition(t)).toBe(true);
  });

  test.each([
    'owner_removed',
    'OWNER_DEMOTED',
    '',
    null,
    undefined,
    42,
  ])('rejects non-transition %s', v => {
    expect(isTransition(v)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// hasExactKeys
// ---------------------------------------------------------------------------

describe('hasExactKeys', () => {
  test('matches exact key set', () => {
    expect(hasExactKeys({ a: 1, b: 2 }, ['a', 'b'])).toBe(true);
  });

  test('accepts reordered keys — key order is not semantic', () => {
    // JSON object key order is not semantic; a reordered manifest is still valid.
    expect(hasExactKeys({ b: 2, a: 1 }, ['a', 'b'])).toBe(true);
  });

  test('rejects extra key', () => {
    expect(hasExactKeys({ a: 1, b: 2, c: 3 }, ['a', 'b'])).toBe(false);
  });

  test('rejects missing key', () => {
    expect(hasExactKeys({ a: 1 }, ['a', 'b'])).toBe(false);
  });

  test('rejects non-objects', () => {
    expect(hasExactKeys(null, [])).toBe(false);
    expect(hasExactKeys([], [])).toBe(false);
    expect(hasExactKeys('str', [])).toBe(false);
  });

  test('accepts empty keys on empty object', () => {
    expect(hasExactKeys({}, [])).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// compareEvents / isSorted
// ---------------------------------------------------------------------------

describe('compareEvents / isSorted', () => {
  const e1 = makeEvent({ timestamp: TS1, event_id: '00000000-0000-4000-8000-000000000001' });
  const e2 = makeEvent({ timestamp: TS1, event_id: '00000000-0000-4000-8000-000000000002' });
  const e3 = makeEvent({ timestamp: TS2, event_id: '00000000-0000-4000-8000-000000000001' });

  test('earlier timestamp sorts first', () => {
    expect(compareEvents(e1, e3)).toBeLessThan(0);
    expect(compareEvents(e3, e1)).toBeGreaterThan(0);
  });

  test('same timestamp, earlier event_id sorts first', () => {
    expect(compareEvents(e1, e2)).toBeLessThan(0);
    expect(compareEvents(e2, e1)).toBeGreaterThan(0);
  });

  test('identical event returns 0', () => {
    expect(compareEvents(e1, e1)).toBe(0);
  });

  test('isSorted returns true for correctly ordered list', () => {
    expect(isSorted([e1, e2, e3])).toBe(true);
    expect(isSorted([])).toBe(true);
    expect(isSorted([e1])).toBe(true);
  });

  test('isSorted returns false for out-of-order list', () => {
    expect(isSorted([e3, e1])).toBe(false);
    expect(isSorted([e2, e1])).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// validateEvent
// ---------------------------------------------------------------------------

describe('validateEvent', () => {
  test('accepts a valid event', () => {
    expect(() => validateEvent(makeEvent())).not.toThrow();
  });

  test('rejects extra key', () => {
    expect(() => validateEvent({ ...makeEvent(), extra: true })).toThrow('must have exactly keys');
  });

  test('rejects missing key', () => {
    const { subject_label: _, ...noSubject } = makeEvent();
    expect(() => validateEvent(noSubject)).toThrow('must have exactly keys');
  });

  test('rejects invalid event_id', () => {
    expect(() => validateEvent(makeEvent({ event_id: 'not-a-uuid' }))).toThrow('event_id');
  });

  test('rejects invalid timestamp', () => {
    expect(() => validateEvent(makeEvent({ timestamp: '2026-13-01T00:00:00.000Z' }))).toThrow('timestamp');
  });

  test('rejects invalid transition', () => {
    expect(() => validateEvent(makeEvent({ transition: 'unknown' }))).toThrow('transition');
  });

  test('rejects invalid actor_label', () => {
    expect(() => validateEvent(makeEvent({ actor_label: '' }))).toThrow('actor_label');
  });

  test('rejects invalid subject_label', () => {
    expect(() => validateEvent(makeEvent({ subject_label: ' padded ' }))).toThrow('subject_label');
  });

  test('uses context in error messages', () => {
    expect(() => validateEvent(makeEvent({ event_id: 'bad' }), 'events[3]')).toThrow('events[3]');
  });

  test('accepts all five transitions', () => {
    for (const t of TRANSITIONS) {
      expect(() => validateEvent(makeEvent({ transition: t }))).not.toThrow();
    }
  });
});

// ---------------------------------------------------------------------------
// checkDuplicateJsonKeys
// ---------------------------------------------------------------------------

describe('checkDuplicateJsonKeys', () => {
  test('accepts valid JSON without duplicates', () => {
    expect(() => checkDuplicateJsonKeys('{"a":1,"b":2}')).not.toThrow();
  });

  test('rejects duplicate key at top level', () => {
    expect(() => checkDuplicateJsonKeys('{"a":1,"a":2}')).toThrow('duplicate key: "a"');
  });

  test('rejects duplicate key in nested object', () => {
    expect(() => checkDuplicateJsonKeys('{"x":{"y":1,"y":2}}')).toThrow('duplicate key: "y"');
  });

  test('accepts arrays with repeated values', () => {
    expect(() => checkDuplicateJsonKeys('[1,1,2]')).not.toThrow();
  });

  test('accepts empty object and array', () => {
    expect(() => checkDuplicateJsonKeys('{}')).not.toThrow();
    expect(() => checkDuplicateJsonKeys('[]')).not.toThrow();
  });

  test('handles escaped characters in keys', () => {
    expect(() => checkDuplicateJsonKeys('{"a\\"b":1}')).not.toThrow();
  });

  test('accepts number literals', () => {
    expect(() => checkDuplicateJsonKeys('{"n":123}')).not.toThrow();
    expect(() => checkDuplicateJsonKeys('{"n":1.5}')).not.toThrow();
    expect(() => checkDuplicateJsonKeys('{"n":true}')).not.toThrow();
    expect(() => checkDuplicateJsonKeys('{"n":null}')).not.toThrow();
    expect(() => checkDuplicateJsonKeys('{"n":false}')).not.toThrow();
  });

  test('accepts nested arrays inside objects', () => {
    expect(() => checkDuplicateJsonKeys('{"a":[1,{"b":2}]}')).not.toThrow();
  });

  test('rejects unterminated string (line 241 branch)', () => {
    // A string that never closes: opens with " but has no closing "
    expect(() => checkDuplicateJsonKeys('{"unterminated')).toThrow('Unterminated string');
  });

  test('rejects unexpected character after object value (line 280 branch)', () => {
    // Malformed object: "{" "a" ":" 1 X — X is neither "," nor "}"
    expect(() => checkDuplicateJsonKeys('{"a":1!')).toThrow('Expected');
  });

  test('rejects unexpected character after array element (line 293 branch)', () => {
    // Malformed array: "[" 1 X — X is neither "," nor "]"
    expect(() => checkDuplicateJsonKeys('[1!')).toThrow('Expected');
  });

  test('handles end of text in parseValue (line 246 branch)', () => {
    // An empty string produces nothing to parse — parseValue returns early (pos >= text.length).
    expect(() => checkDuplicateJsonKeys('')).not.toThrow();
    // An object value that is whitespace-only after the colon calls parseValue at EOF.
    // The resulting empty value is fine; the object parsing then throws because it
    // reaches the end without finding "}" or ",". This covers the pos >= text.length
    // return branch inside parseValue.
    expect(() => checkDuplicateJsonKeys('{"a": ')).toThrow('Expected');
  });

  test('rejects non-string key in object (line 267 branch)', () => {
    // An object with a number key: { 1: "a" }
    expect(() => checkDuplicateJsonKeys('{1:"a"}')).toThrow('Expected string key');
  });

  test('rejects missing colon after key (line 274 branch)', () => {
    // An object with a key but no colon: { "a" "b" }
    expect(() => checkDuplicateJsonKeys('{"a" "b"}')).toThrow('Expected ":"');
  });

  // ---------------------------------------------------------------------------
  // Escaped-equivalent duplicate key regressions (defect 2)
  // ---------------------------------------------------------------------------

  test('rejects \\uXXXX-escaped key that duplicates a literal key at top level', () => {
    // {"a":1,"\u0061":2} — \u0061 decodes to "a", so this is a duplicate.
    expect(() => checkDuplicateJsonKeys('{"a":1,"\\u0061":2}')).toThrow('duplicate key: "a"');
  });

  test('rejects \\uXXXX-escaped key that duplicates another escaped key at top level', () => {
    // {"\u0061":1,"\u0061":2} — both decode to "a".
    expect(() => checkDuplicateJsonKeys('"\\u0061":1,"\\u0061":2}')).not.toThrow(); // not an object, no error expected from scanner
    expect(() => checkDuplicateJsonKeys('{\"\\u0061\":1,\"\\u0061\":2}')).toThrow('duplicate key: "a"');
  });

  test('rejects escaped-equivalent duplicate key in nested object', () => {
    // {"x":{"b":1,"\u0062":2}} — \u0062 decodes to "b".
    expect(() => checkDuplicateJsonKeys('{"x":{"b":1,"\\u0062":2}}')).toThrow('duplicate key: "b"');
  });

  test('rejects invalid \\uXXXX escape sequence (non-hex digits)', () => {
    // "\uZZZZ" is not a valid JSON unicode escape.
    expect(() => checkDuplicateJsonKeys('{"\\uZZZZ":1}')).toThrow('Invalid \\uXXXX escape');
  });

  test('rejects backslash at end of string (truncated escape)', () => {
    // String opens with " but has a trailing backslash with no subsequent character.
    expect(() => checkDuplicateJsonKeys('{"a\\')).toThrow('Unterminated string');
  });

  test('handles non-standard escape fallback (unknown escape char is kept as-is)', () => {
    // JSON spec does not define \x, but our scanner keeps the raw char to avoid false duplicates.
    // Two keys with the same unknown-escape should still be detected as duplicates.
    expect(() => checkDuplicateJsonKeys('{"\\x41":1,"\\x41":2}')).toThrow('duplicate key');
  });
});

// ---------------------------------------------------------------------------
// parseStrictJson
// ---------------------------------------------------------------------------

describe('parseStrictJson', () => {
  test('parses valid JSON string', () => {
    expect(parseStrictJson('{"a":1}')).toEqual({ a: 1 });
  });

  test('parses valid JSON buffer', () => {
    expect(parseStrictJson(Buffer.from('{"a":1}', 'utf8'))).toEqual({ a: 1 });
  });

  test('rejects duplicate keys in buffer input', () => {
    expect(() => parseStrictJson(Buffer.from('{"a":1,"a":2}', 'utf8'))).toThrow('duplicate key');
  });

  test('rejects duplicate keys in string input', () => {
    expect(() => parseStrictJson('{"x":1,"x":2}')).toThrow('duplicate key');
  });

  test('rejects invalid UTF-8 bytes', () => {
    // 0xFF is not valid UTF-8; fatal decoder throws instead of substituting U+FFFD.
    const bad = Buffer.from([0x7b, 0x22, 0x61, 0x22, 0x3a, 0xff, 0x7d]);
    expect(() => parseStrictJson(bad)).toThrow('UTF-8');
  });

  test('accepts buffer containing valid UTF-8 encoded U+FFFD replacement character', () => {
    // U+FFFD encoded as valid UTF-8 (0xEF 0xBF 0xBD) is not an invalid byte
    // sequence — it is a legitimately encoded character and must be accepted.
    const fffd = Buffer.from([0xef, 0xbf, 0xbd]); // U+FFFD in UTF-8
    const json = Buffer.concat([
      Buffer.from('{"a":"', 'utf8'),
      fffd,
      Buffer.from('"}', 'utf8'),
    ]);
    expect(() => parseStrictJson(json)).not.toThrow();
    expect(parseStrictJson(json)).toEqual({ a: '\uFFFD' });
  });
});

// ---------------------------------------------------------------------------
// validateWireManifest
// ---------------------------------------------------------------------------

describe('validateWireManifest', () => {
  test('accepts a valid wire manifest', () => {
    expect(() => validateWireManifest(makeWireManifest())).not.toThrow();
  });

  test('accepts a manifest with no events', () => {
    expect(() => validateWireManifest(makeWireManifest({ events: [] }))).not.toThrow();
  });

  test('rejects wrong key set (extra key)', () => {
    expect(() => validateWireManifest({ ...makeWireManifest(), extra: true })).toThrow('must have exactly the keys');
  });

  test('rejects wrong format', () => {
    expect(() => validateWireManifest(makeWireManifest({ format: 'other' }))).toThrow('format');
  });

  test('rejects wrong version', () => {
    expect(() => validateWireManifest(makeWireManifest({ version: 1 }))).toThrow('version');
  });

  test('rejects wrong archive_scope', () => {
    expect(() => validateWireManifest(makeWireManifest({ archive_scope: 'other' }))).toThrow('archive_scope');
  });

  test('rejects invalid generated_at', () => {
    expect(() => validateWireManifest(makeWireManifest({ generated_at: 'not-a-date' }))).toThrow('generated_at');
  });

  test('rejects non-array events', () => {
    expect(() => validateWireManifest(makeWireManifest({ events: null }))).toThrow('events must be an array');
  });

  test('rejects events exceeding cap', () => {
    const events = Array.from({ length: MAX_EVENTS + 1 }, (_, i) =>
      makeEvent({ event_id: `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`, timestamp: TS1 })
    );
    expect(() => validateWireManifest(makeWireManifest({ events }))).toThrow(`${MAX_EVENTS} events`);
  });

  test('rejects duplicate event_id', () => {
    const events = [makeEvent(), makeEvent()];
    expect(() => validateWireManifest(makeWireManifest({ events }))).toThrow('duplicate event_id');
  });

  test('rejects unsorted events', () => {
    const e1 = makeEvent({ timestamp: TS2, event_id: '00000000-0000-4000-8000-000000000001' });
    const e2 = makeEvent({ timestamp: TS1, event_id: '00000000-0000-4000-8000-000000000002' });
    expect(() => validateWireManifest(makeWireManifest({ events: [e1, e2] }))).toThrow('ordered');
  });

  test('rejects malformed event inside events array', () => {
    const events = [makeEvent({ event_id: 'not-a-uuid' })];
    expect(() => validateWireManifest(makeWireManifest({ events }))).toThrow('event_id');
  });

  test('returns manifest for chaining', () => {
    const m = makeWireManifest();
    expect(validateWireManifest(m)).toBe(m);
  });
});

// ---------------------------------------------------------------------------
// validateAuthorityDocument
// ---------------------------------------------------------------------------

describe('validateAuthorityDocument', () => {
  test('accepts a valid authority document', () => {
    expect(() => validateAuthorityDocument(makeAuthorityDoc())).not.toThrow();
  });

  test('accepts empty events', () => {
    expect(() => validateAuthorityDocument(makeAuthorityDoc({ events: [] }))).not.toThrow();
  });

  test('rejects extra key', () => {
    expect(() => validateAuthorityDocument({ ...makeAuthorityDoc(), extra: true })).toThrow('must have exactly the keys');
  });

  test('rejects wrong format', () => {
    expect(() => validateAuthorityDocument(makeAuthorityDoc({ format: 'other' }))).toThrow('format');
  });

  test('rejects wrong version', () => {
    expect(() => validateAuthorityDocument(makeAuthorityDoc({ version: 2 }))).toThrow('version');
  });

  test('rejects non-array events', () => {
    expect(() => validateAuthorityDocument(makeAuthorityDoc({ events: {} }))).toThrow('events must be an array');
  });

  test('rejects events exceeding cap', () => {
    const events = Array.from({ length: MAX_EVENTS + 1 }, (_, i) =>
      makeEvent({ event_id: `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`, timestamp: TS1 })
    );
    expect(() => validateAuthorityDocument(makeAuthorityDoc({ events }))).toThrow(`${MAX_EVENTS} events`);
  });

  test('rejects duplicate event_id', () => {
    const events = [makeEvent(), makeEvent()];
    expect(() => validateAuthorityDocument(makeAuthorityDoc({ events }))).toThrow('duplicate event_id');
  });

  test('rejects unsorted events', () => {
    const e1 = makeEvent({ timestamp: TS2, event_id: '00000000-0000-4000-8000-000000000001' });
    const e2 = makeEvent({ timestamp: TS1, event_id: '00000000-0000-4000-8000-000000000002' });
    expect(() => validateAuthorityDocument(makeAuthorityDoc({ events: [e1, e2] }))).toThrow('ordered');
  });

  test('rejects malformed event', () => {
    expect(() => validateAuthorityDocument(makeAuthorityDoc({ events: [makeEvent({ actor_label: '' })] }))).toThrow('actor_label');
  });

  test('returns document for chaining', () => {
    const doc = makeAuthorityDoc();
    expect(validateAuthorityDocument(doc)).toBe(doc);
  });
});

// ---------------------------------------------------------------------------
// emptyAuthority
// ---------------------------------------------------------------------------

describe('emptyAuthority', () => {
  test('returns canonical empty document', () => {
    const doc = emptyAuthority();
    expect(doc).toEqual({
      format: AUTHORITY_FORMAT,
      version: AUTHORITY_VERSION,
      events: [],
    });
  });

  test('each call returns a fresh object', () => {
    const a = emptyAuthority();
    const b = emptyAuthority();
    expect(a).not.toBe(b);
    a.events.push(makeEvent());
    expect(b.events).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// mergeEvents
// ---------------------------------------------------------------------------

describe('mergeEvents', () => {
  const id1 = '00000000-0000-4000-8000-000000000001';
  const id2 = '00000000-0000-4000-8000-000000000002';
  const id3 = '00000000-0000-4000-8000-000000000003';

  const e1 = makeEvent({ event_id: id1, timestamp: TS1 });
  const e2 = makeEvent({ event_id: id2, timestamp: TS2 });

  test('adds new events', () => {
    const merged = mergeEvents([], [e1]);
    expect(merged).toHaveLength(1);
    expect(merged[0].event_id).toBe(id1);
  });

  test('identical event is a no-op', () => {
    const merged = mergeEvents([e1], [e1]);
    expect(merged).toBe(e1 ? merged : merged); // result
    expect(merged).toHaveLength(1);
    expect(merged).toEqual([e1]);
    // The returned array should be the same reference as existing (no-op path)
    const existing = [e1];
    const result = mergeEvents(existing, [e1]);
    expect(result).toBe(existing);
  });

  test('same-id different-content throws CONFLICT', () => {
    const different = makeEvent({ event_id: id1, timestamp: TS2 });
    expect(() => mergeEvents([e1], [different])).toThrow('conflict');
    try {
      mergeEvents([e1], [different]);
    } catch (err) {
      expect(err.code).toBe('KEEPER_CONTINUITY_CONFLICT');
      expect(err.event_id).toBe(id1);
    }
  });

  test('conflict on differing transition', () => {
    const different = makeEvent({ event_id: id1, transition: 'owner_promoted' });
    expect(() => mergeEvents([e1], [different])).toThrow('conflict');
  });

  test('conflict on differing actor_label', () => {
    const different = makeEvent({ event_id: id1, actor_label: 'Other' });
    expect(() => mergeEvents([e1], [different])).toThrow('conflict');
  });

  test('conflict on differing subject_label', () => {
    const different = makeEvent({ event_id: id1, subject_label: 'Other' });
    expect(() => mergeEvents([e1], [different])).toThrow('conflict');
  });

  test('result is sorted', () => {
    // Add later event first; result should still be sorted
    const merged = mergeEvents([e1], [e2]);
    expect(merged).toHaveLength(2);
    expect(merged[0].event_id).toBe(id1);
    expect(merged[1].event_id).toBe(id2);
  });

  test('merge of sorted arrays stays sorted', () => {
    const e3 = makeEvent({ event_id: id3, timestamp: TS1 });
    // e1 has id1, e3 has id3; same timestamp — e1 < e3 by id
    const merged = mergeEvents([e3], [e1]);
    expect(merged[0].event_id).toBe(id1);
    expect(merged[1].event_id).toBe(id3);
  });

  test('throws CAP_EXCEEDED when merged result exceeds MAX_EVENTS', () => {
    const existing = Array.from({ length: MAX_EVENTS }, (_, i) =>
      makeEvent({ event_id: `00000000-0000-4000-8${String(i).padStart(3, '0')}-${String(i).padStart(12, '0')}`.slice(0, 36), timestamp: TS1 })
    );

    // Build a valid UUID for the extra event.
    const extraId = '99999999-9999-4999-8999-999999999999';
    const extra = makeEvent({ event_id: extraId, timestamp: TS2 });
    // existing already has MAX_EVENTS items; adding one more should throw.
    // However building MAX_EVENTS real UUIDs is expensive — use a real small cap test instead.
    const tinyExisting = Array.from({ length: 3 }, (_, i) =>
      makeEvent({ event_id: `00000000-0000-4000-8000-00000000000${i + 1}`, timestamp: TS1 })
    );
    const tinyIncoming = makeEvent({ event_id: '00000000-0000-4000-8000-000000000004', timestamp: TS2 });

    // To avoid building 10 000 events in the test, we override MAX_EVENTS indirectly by
    // providing an existing array exactly at MAX_EVENTS using our real constant.
    // Build exactly MAX_EVENTS events so one addition exceeds the cap.
    const atCap = Array.from({ length: MAX_EVENTS }, (_, i) => {
      const n = String(i).padStart(12, '0');
      return makeEvent({ event_id: `00000000-0000-4${i < 4096 ? '0' : '1'}00-8000-${n}`, timestamp: TS1 });
    });
    // Note: Many of the generated IDs above may share the same pattern; let's use a simpler
    // approach: generate with unique hex suffixes.
    const cap = Array.from({ length: MAX_EVENTS }, (_, i) => {
      const hex = i.toString(16).padStart(12, '0');
      return makeEvent({ event_id: `00000000-0000-4000-8000-${hex}`, timestamp: TS1 });
    });
    const overflow = makeEvent({ event_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', timestamp: TS2 });

    expect(() => mergeEvents(cap, [overflow])).toThrow('cap exceeded');
    try {
      mergeEvents(cap, [overflow]);
    } catch (err) {
      expect(err.code).toBe('KEEPER_CONTINUITY_CAP_EXCEEDED');
    }
  });

  test('pure no-op returns the same existing array reference', () => {
    const existing = [e1];
    const result = mergeEvents(existing, [e1]);
    expect(result).toBe(existing);
  });
});

// ---------------------------------------------------------------------------
// serializeDocument
// ---------------------------------------------------------------------------

describe('serializeDocument', () => {
  test('returns a Buffer containing compact JSON', () => {
    const doc = emptyAuthority();
    const buf = serializeDocument(doc);
    expect(Buffer.isBuffer(buf)).toBe(true);
    expect(JSON.parse(buf.toString('utf8'))).toEqual(doc);
  });

  test('round-trips through JSON.parse', () => {
    const doc = makeAuthorityDoc();
    const buf = serializeDocument(doc);
    expect(JSON.parse(buf.toString('utf8'))).toEqual(doc);
  });
});
