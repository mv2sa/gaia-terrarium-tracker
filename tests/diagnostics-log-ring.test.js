'use strict';

const {
  DEFAULT_MAX_EVENTS,
  DEFAULT_MAX_BYTES,
  REDACTION_FAILURE_PLACEHOLDER,
  TIMESTAMP_FAILURE_PLACEHOLDER,
  createDiagnosticsLogRing
} = require('../lib/diagnostics-log-ring');

const identityRedact = (text) => text;

describe('createDiagnosticsLogRing', () => {
  test('is a factory with no shared module-level state between instances', () => {
    const ringA = createDiagnosticsLogRing({ redact: identityRedact });
    const ringB = createDiagnosticsLogRing({ redact: identityRedact });

    ringA.push('info', 'scope', 'only in A');

    expect(ringA.stats().count).toBe(1);
    expect(ringB.stats().count).toBe(0);
    expect(ringB.snapshot()).toEqual([]);
  });

  test('defaults maxEvents to 500 and maxBytes to 512 KiB when not overridden', () => {
    const ring = createDiagnosticsLogRing();
    expect(DEFAULT_MAX_EVENTS).toBe(500);
    expect(DEFAULT_MAX_BYTES).toBe(512 * 1024);
    expect(ring.stats().maxEvents).toBe(500);
    expect(ring.stats().maxBytes).toBe(512 * 1024);
  });

  test('uses the real system clock for the "at" timestamp when dateFactory is not overridden', () => {
    const ring = createDiagnosticsLogRing({ redact: identityRedact });
    const before = Date.now();
    ring.push('info', 'scope', 'hi');
    const after = Date.now();

    const [entry] = ring.snapshot();
    const atMs = Date.parse(entry.at);
    expect(atMs).toBeGreaterThanOrEqual(before);
    expect(atMs).toBeLessThanOrEqual(after);
  });

  test('uses the injected dateFactory deterministically for every entry, independent of the real clock', () => {
    const dateFactory = jest.fn(() => new Date('2026-01-01T00:00:00.000Z'));
    const ring = createDiagnosticsLogRing({ redact: identityRedact, dateFactory });

    ring.push('info', 'scope', 'first');
    ring.push('warn', 'scope', 'second');

    const entries = ring.snapshot();
    expect(entries[0].at).toBe('2026-01-01T00:00:00.000Z');
    expect(entries[1].at).toBe('2026-01-01T00:00:00.000Z');
    expect(dateFactory).toHaveBeenCalledTimes(2);
  });

  test('keeps push fail-open for the app when the injected timestamp source fails', () => {
    const ring = createDiagnosticsLogRing({
      redact: identityRedact,
      dateFactory: () => { throw new Error('clock unavailable'); }
    });

    expect(() => ring.push('info', 'scope', 'captured safely')).not.toThrow();
    expect(ring.snapshot()).toEqual([
      expect.objectContaining({
        at: TIMESTAMP_FAILURE_PLACEHOLDER,
        message: 'captured safely'
      })
    ]);
  });

  test('redacts a message synchronously before it is ever stored, using the default redaction helper', () => {
    const ring = createDiagnosticsLogRing();
    ring.push('error', 'auth', 'SETUP_TOKEN=abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789');

    const [entry] = ring.snapshot();
    expect(entry.message).toContain('SETUP_TOKEN=[REDACTED]');
    expect(entry.message).not.toContain('abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789');
    expect(ring.snapshotRedactedText()).not.toContain('abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789');
  });

  test('invokes the injected redact function with the stringified message and the given redaction options before storing', () => {
    const redact = jest.fn((text) => text.toUpperCase());
    const ring = createDiagnosticsLogRing({ redact });
    const redactionOptions = { notesDir: '/notes' };

    ring.push('info', 'scope', 'hello', redactionOptions);

    expect(redact).toHaveBeenCalledWith('hello', redactionOptions);
    expect(ring.snapshot()[0].message).toBe('HELLO');
  });

  test('coerces nullish and non-string messages to strings via String(message ?? \'\') before redaction', () => {
    const ring = createDiagnosticsLogRing({ redact: identityRedact });

    ring.push('info', 'scope', null);
    ring.push('info', 'scope', undefined);
    ring.push('info', 'scope', 12345);

    const [nullEntry, undefinedEntry, numberEntry] = ring.snapshot();
    expect(nullEntry.message).toBe('');
    expect(undefinedEntry.message).toBe('');
    expect(numberEntry.message).toBe('12345');
  });

  test('never throws when the injected redact function throws, storing only the fixed placeholder and counting the failure', () => {
    const redact = jest.fn(() => { throw new Error('secret leaked into a throwing redaction rule'); });
    const ring = createDiagnosticsLogRing({ redact });

    expect(() => ring.push('error', 'scope', 'this text must never be retained')).not.toThrow();
    expect(() => ring.push('error', 'scope', 'neither must this text')).not.toThrow();

    const entries = ring.snapshot();
    expect(entries).toHaveLength(2);
    expect(entries[0].message).toBe(REDACTION_FAILURE_PLACEHOLDER);
    expect(entries[1].message).toBe(REDACTION_FAILURE_PLACEHOLDER);
    // The placeholder is a single fixed string -- never interpolated with any fragment of the
    // failed input -- so both failures must be byte-for-byte identical.
    expect(entries[0].message).toBe(entries[1].message);
    expect(ring.stats().redactionErrorCount).toBe(2);
    expect(ring.snapshotRedactedText()).not.toContain('this text must never be retained');
    expect(ring.snapshotRedactedText()).not.toContain('neither must this text');
  });

  test('never throws when the message itself cannot be coerced to a string', () => {
    const ring = createDiagnosticsLogRing({ redact: identityRedact });
    const poisoned = { [Symbol.toPrimitive]() { throw new Error('cannot stringify'); } };

    expect(() => ring.push('error', 'scope', poisoned)).not.toThrow();

    const [entry] = ring.snapshot();
    expect(entry.message).toBe(REDACTION_FAILURE_PLACEHOLDER);
    expect(ring.stats().redactionErrorCount).toBe(1);
  });

  test('falls back to a stringified value when the injected redact function succeeds but returns a non-string', () => {
    const ring = createDiagnosticsLogRing({ redact: () => 42 });

    ring.push('info', 'scope', 'anything');

    expect(ring.snapshot()[0].message).toBe('42');
    expect(ring.stats().redactionErrorCount).toBe(0);
  });

  test('falls back to an empty string when the injected redact function succeeds but returns null or undefined', () => {
    const ringWithNull = createDiagnosticsLogRing({ redact: () => null });
    const ringWithUndefined = createDiagnosticsLogRing({ redact: () => undefined });

    ringWithNull.push('info', 'scope', 'anything');
    ringWithUndefined.push('info', 'scope', 'anything');

    expect(ringWithNull.snapshot()[0].message).toBe('');
    expect(ringWithUndefined.snapshot()[0].message).toBe('');
    expect(ringWithNull.stats().redactionErrorCount).toBe(0);
  });

  test('evicts the oldest entries first once maxEvents is exceeded, tracking droppedCount', () => {
    const ring = createDiagnosticsLogRing({ redact: identityRedact, maxEvents: 3, maxBytes: 1024 * 1024 });

    for (let i = 0; i < 5; i++) ring.push('info', 'scope', `m${i}`);

    const entries = ring.snapshot();
    expect(entries.map(e => e.message)).toEqual(['m2', 'm3', 'm4']);
    expect(entries.map(e => e.seq)).toEqual([2, 3, 4]);
    expect(ring.stats().count).toBe(3);
    expect(ring.stats().droppedCount).toBe(2);
  });

  test('evicts the oldest entries first once maxBytes is exceeded, tracking droppedCount and byte totals', () => {
    const ring = createDiagnosticsLogRing({ redact: identityRedact, maxEvents: 100, maxBytes: 15 });

    ring.push('info', 'scope', 'aaaaa'); // 5 bytes, total 5
    ring.push('info', 'scope', 'bbbbb'); // 5 bytes, total 10
    ring.push('info', 'scope', 'ccccc'); // 5 bytes, total 15 (== cap, no eviction)
    ring.push('info', 'scope', 'ddddd'); // 5 bytes, total 20 > 15 -> evict "aaaaa"

    const entries = ring.snapshot();
    expect(entries.map(e => e.message)).toEqual(['bbbbb', 'ccccc', 'ddddd']);
    expect(ring.stats().count).toBe(3);
    expect(ring.stats().bytes).toBe(15);
    expect(ring.stats().droppedCount).toBe(1);
  });

  test('evicts more than one oldest entry within a single push when the new entry alone requires freeing multiple slots', () => {
    const ring = createDiagnosticsLogRing({ redact: identityRedact, maxEvents: 100, maxBytes: 30 });

    ring.push('info', 'scope', 'aaaaa'); // 5 bytes, total 5
    ring.push('info', 'scope', 'bbbbb'); // 5 bytes, total 10
    ring.push('info', 'scope', 'ccccc'); // 5 bytes, total 15
    ring.push('info', 'scope', 'd'.repeat(25)); // 25 bytes, total 40 -> evict "aaaaa" (35) then "bbbbb" (30)

    const entries = ring.snapshot();
    expect(entries.map(e => e.message)).toEqual(['ccccc', 'd'.repeat(25)]);
    expect(ring.stats().count).toBe(2);
    expect(ring.stats().bytes).toBe(30);
    expect(ring.stats().droppedCount).toBe(2);
  });

  test('evicts a single entry whose own size alone exceeds maxBytes, leaving the ring empty rather than over budget', () => {
    const ring = createDiagnosticsLogRing({ redact: identityRedact, maxEvents: 100, maxBytes: 10 });

    ring.push('error', 'scope', 'x'.repeat(50));

    expect(ring.snapshot()).toEqual([]);
    expect(ring.stats().count).toBe(0);
    expect(ring.stats().bytes).toBe(0);
    expect(ring.stats().droppedCount).toBe(1);
  });

  test('accounts bytes using UTF-8 byte length, not UTF-16 string length, for multi-byte unicode characters', () => {
    const ring = createDiagnosticsLogRing({ redact: identityRedact, maxEvents: 100, maxBytes: 1024 });

    ring.push('info', 'scope', 'e\u0301'); // combining accent -- still exercises multi-byte accounting distinctly from .length
    ring.push('info', 'scope', '\u00e9'); // 'é' -- length 1, 2 bytes in UTF-8
    ring.push('info', 'scope', '\u{1F98E}'); // reptile emoji -- length 2 (surrogate pair), 4 bytes in UTF-8

    const entries = ring.snapshot();
    expect(entries[1].bytes).toBe(2);
    expect(entries[1].bytes).toBeGreaterThan('\u00e9'.length);
    expect(entries[2].bytes).toBe(4);
    expect(entries[2].bytes).toBe(Buffer.byteLength('\u{1F98E}', 'utf8'));
    expect(ring.stats().bytes).toBe(entries[0].bytes + entries[1].bytes + entries[2].bytes);
  });

  test('snapshot() returns copies: mutating a returned entry or array never affects ring state or later snapshots', () => {
    const ring = createDiagnosticsLogRing({ redact: identityRedact });
    ring.push('info', 'scope', 'original');

    const snap1 = ring.snapshot();
    snap1[0].message = 'MUTATED';
    snap1.push({ seq: 999, at: 'fake', level: 'info', scope: 'fake', message: 'injected', bytes: 0 });

    const snap2 = ring.snapshot();
    expect(snap2).toHaveLength(1);
    expect(snap2[0].message).toBe('original');
    expect(snap1).not.toBe(snap2);
    expect(snap1[0]).not.toBe(snap2[0]);
  });

  test('a snapshot taken earlier is unaffected by later pushes, evictions, or clear()', () => {
    const ring = createDiagnosticsLogRing({ redact: identityRedact, maxEvents: 1 });
    ring.push('info', 'scope', 'first');
    const snap1 = ring.snapshot();

    ring.push('info', 'scope', 'second'); // evicts "first" from the live ring
    ring.clear();

    expect(snap1).toHaveLength(1);
    expect(snap1[0].message).toBe('first');
  });

  test('snapshotRedactedText() renders one "<at> [<level>] <scope>: <message>" line per entry', () => {
    const dateFactory = jest.fn(() => new Date('2026-02-03T04:05:06.000Z'));
    const ring = createDiagnosticsLogRing({ redact: identityRedact, dateFactory });

    ring.push('info', 'http', 'GET /api/x -> 200 (1ms)');
    ring.push('error', 'auth', 'login failed');

    expect(ring.snapshotRedactedText()).toBe(
      '2026-02-03T04:05:06.000Z [info] http: GET /api/x -> 200 (1ms)\n' +
      '2026-02-03T04:05:06.000Z [error] auth: login failed'
    );
  });

  test('snapshotRedactedText() returns an empty string for an empty ring', () => {
    const ring = createDiagnosticsLogRing();
    expect(ring.snapshotRedactedText()).toBe('');
  });

  test('stats() reports count, bytes, caps, droppedCount, and redactionErrorCount accurately', () => {
    const ring = createDiagnosticsLogRing({
      redact: (text) => { if (text === 'boom') throw new Error('nope'); return text; },
      maxEvents: 2,
      maxBytes: 1024
    });

    ring.push('info', 'scope', 'a');
    ring.push('info', 'scope', 'boom');
    ring.push('info', 'scope', 'b'); // evicts the first entry ("a") once maxEvents(2) is exceeded

    expect(ring.stats()).toEqual({
      count: 2,
      bytes: expect.any(Number),
      maxEvents: 2,
      maxBytes: 1024,
      droppedCount: 1,
      redactionErrorCount: 1
    });
  });

  test('clear() resets entries, bytes, droppedCount, and redactionErrorCount', () => {
    const ring = createDiagnosticsLogRing({
      redact: (text) => { if (text === 'boom') throw new Error('nope'); return text; },
      maxEvents: 1
    });

    ring.push('info', 'scope', 'a');
    ring.push('info', 'scope', 'boom'); // redaction failure, counted
    ring.push('info', 'scope', 'b'); // eviction, counted

    ring.clear();

    expect(ring.snapshot()).toEqual([]);
    expect(ring.stats()).toEqual({
      count: 0,
      bytes: 0,
      maxEvents: 1,
      maxBytes: DEFAULT_MAX_BYTES,
      droppedCount: 0,
      redactionErrorCount: 0
    });
  });

  test('never retains a literal secret across mixed eviction, redaction-failure, and normal push scenarios', () => {
    const secret = 'sk-or-v1-abcdefghijklmnopqrstuvwxyz123456';
    const ring = createDiagnosticsLogRing({ maxEvents: 2 });

    ring.push('error', 'scope', `OPENROUTER_API_KEY=${secret}`);
    ring.push('info', 'scope', 'unrelated entry one');
    ring.push('info', 'scope', 'unrelated entry two'); // evicts the secret-bearing entry, if it survived redaction

    const serialized = JSON.stringify(ring.snapshot());
    expect(serialized).not.toContain(secret);
    expect(ring.snapshotRedactedText()).not.toContain(secret);
  });
});
