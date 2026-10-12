'use strict';

const { DEFAULT_MAX_MESSAGE_LENGTH, createDiagnosticsLogger, formatArgForRing } = require('../lib/diagnostics-logger');

function fakeRing() {
  return { push: jest.fn() };
}

describe('createDiagnosticsLogger', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe('formatArgForRing', () => {
    test('labels arbitrary collections without walking their contents', () => {
      expect(formatArgForRing([1], 20)).toBe('[array]');
      expect(formatArgForRing({ value: 'a.'.repeat(20) }, 10)).toBe('[object]');
      expect(formatArgForRing(new Error('a.'.repeat(20)), 10)).toBe('[VALUE_OMITTED]');
    });
  });

  test('never reassigns any property of the real global console (no monkeypatching)', () => {
    const originalLog = console.log;
    const originalInfo = console.info;
    const originalWarn = console.warn;
    const originalError = console.error;
    const originalDebug = console.debug;

    const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    const logger = createDiagnosticsLogger({ ring: fakeRing() });
    logger.log('x');
    logger.error('y');

    expect(logSpy).toHaveBeenCalledWith('x');
    expect(errorSpy).toHaveBeenCalledWith('y');
    logSpy.mockRestore();
    errorSpy.mockRestore();

    expect(console.log).toBe(originalLog);
    expect(console.info).toBe(originalInfo);
    expect(console.warn).toBe(originalWarn);
    expect(console.error).toBe(originalError);
    expect(console.debug).toBe(originalDebug);
  });

  test('is compatible with existing console-style variadic call sites for every level', () => {
    const underlying = { debug: jest.fn(), info: jest.fn(), log: jest.fn(), warn: jest.fn(), error: jest.fn() };
    const ring = fakeRing();
    const logger = createDiagnosticsLogger({ underlying, ring, scope: 'svc' });

    logger.debug('a', 1);
    logger.info('b', 2);
    logger.log('c', 3);
    logger.warn('d', 4);
    logger.error('e', 5);

    expect(underlying.debug).toHaveBeenCalledWith('a', 1);
    expect(underlying.info).toHaveBeenCalledWith('b', 2);
    expect(underlying.log).toHaveBeenCalledWith('c', 3);
    expect(underlying.warn).toHaveBeenCalledWith('d', 4);
    expect(underlying.error).toHaveBeenCalledWith('e', 5);
    expect(ring.push).toHaveBeenCalledTimes(5);
  });

  test('preserves the underlying logger\'s own `this` binding and passes arguments through unchanged', () => {
    const calls = [];
    const underlying = {
      prefix: '[svc]',
      error(...args) {
        calls.push({ self: this, args });
      }
    };
    const logger = createDiagnosticsLogger({ underlying, ring: fakeRing() });

    logger.error('boom', { code: 1 });

    expect(calls).toHaveLength(1);
    expect(calls[0].self).toBe(underlying);
    expect(calls[0].args).toEqual(['boom', { code: 1 }]);
  });

  test('falls back to the underlying .log method when a level-specific method is missing', () => {
    const underlying = { log: jest.fn() };
    const logger = createDiagnosticsLogger({ underlying, ring: fakeRing() });

    logger.debug('fallback message');

    expect(underlying.log).toHaveBeenCalledWith('fallback message');
  });

  test('pushes level/scope/message/redactionOptions into the ring for every call', () => {
    const ring = fakeRing();
    const redactionOptions = { notesDir: '/notes' };
    const logger = createDiagnosticsLogger({ underlying: { error: jest.fn() }, ring, scope: 'diagnosticService', redactionOptions });

    logger.error('failed:', 'reason');

    expect(ring.push).toHaveBeenCalledWith('error', 'diagnosticService', 'failed: reason', redactionOptions);
  });

  test('formats an Error argument using only its name/message, never its raw stack', () => {
    const ring = fakeRing();
    const logger = createDiagnosticsLogger({ underlying: { error: jest.fn() }, ring });
    const err = new Error('disk full');

    logger.error('[report] failed:', err);

    const [, , message] = ring.push.mock.calls[0];
    expect(message).toBe('[report] failed: Error: disk full');
    expect(message).not.toMatch(/at .*\(.*:\d+:\d+\)/);
    expect(err.stack.split('\n').length).toBeGreaterThan(1); // sanity: the stack we deliberately excluded was non-trivial
  });

  test('formats an Error with no message using just its name', () => {
    const ring = fakeRing();
    const logger = createDiagnosticsLogger({ underlying: { error: jest.fn() }, ring });
    const err = new Error();

    logger.error(err);

    expect(ring.push.mock.calls[0][2]).toBe('Error: ');
  });

  test('formats a custom Error subclass with an empty name by falling back to "Error"', () => {
    const ring = fakeRing();
    const logger = createDiagnosticsLogger({ underlying: { error: jest.fn() }, ring });
    const err = new Error('custom');
    err.name = '';

    logger.error(err);

    expect(ring.push.mock.calls[0][2]).toBe('Error: custom');
  });

  test('formats undefined and null arguments as literal text instead of throwing or dropping them', () => {
    const ring = fakeRing();
    const logger = createDiagnosticsLogger({ underlying: { info: jest.fn() }, ring });

    logger.info('value:', undefined, null);

    expect(ring.push.mock.calls[0][2]).toBe('value: undefined null');
  });

  test('uses a fixed label instead of serializing plain object arguments', () => {
    const ring = fakeRing();
    const logger = createDiagnosticsLogger({ underlying: { info: jest.fn() }, ring });

    logger.info('payload:', { a: 1 });

    expect(ring.push.mock.calls[0][2]).toBe('payload: [object]');
  });

  test('uses the same fixed label for circular objects', () => {
    const ring = fakeRing();
    const logger = createDiagnosticsLogger({ underlying: { info: jest.fn() }, ring });
    const circular = {};
    circular.self = circular;

    logger.info('circular:', circular);

    expect(ring.push.mock.calls[0][2]).toBe('circular: [object]');
  });

  test('redacts a bounded message before truncating its retained text', () => {
    const ring = fakeRing();
    const logger = createDiagnosticsLogger({ underlying: { info: jest.fn() }, ring, maxMessageLength: 10 });

    logger.info('a.'.repeat(25));

    const message = ring.push.mock.calls[0][2];
    expect(message).toBe('a.a.a.a.a.…[truncated]');
  });

  test('redacts a complete credential before any retained text is truncated', () => {
    const ring = fakeRing();
    const logger = createDiagnosticsLogger({ underlying: { info: jest.fn() }, ring, maxMessageLength: 10 });

    logger.info('SETUP_TOKEN=top-secret-value');

    const message = ring.push.mock.calls[0][2];
    expect(message).toBe('SETUP_TOKE…[truncated]');
    expect(message).not.toContain('top-secret-value');
  });

  test('omits oversized values before formatting or redacting their raw contents', () => {
    const ring = fakeRing();
    const redact = jest.fn(value => value);
    const logger = createDiagnosticsLogger({ underlying: { info: jest.fn() }, ring, redact });
    const oversized = 'x'.repeat((64 * 1024) + 1);

    logger.info(oversized);

    expect(ring.push).toHaveBeenCalledWith('info', 'app', '[VALUE_OMITTED]', undefined);
    expect(redact).not.toHaveBeenCalledWith(oversized, undefined);
  });

  test('labels arrays and objects without traversing accessors or nested values', () => {
    const ring = fakeRing();
    const logger = createDiagnosticsLogger({ underlying: { info: jest.fn() }, ring });
    const accessor = {};
    Object.defineProperty(accessor, 'secret', {
      enumerable: true,
      get: () => { throw new Error('must not run'); }
    });

    logger.info(
      Array.from({ length: 20 }, (_, index) => index),
      { nested: { deeper: { deepest: { value: true } } } },
      accessor,
      new Date('2026-01-01T00:00:00.000Z')
    );

    const message = ring.push.mock.calls[0][2];
    expect(message).toBe('[array] [object] [object] [object]');
  });

  test('uses fixed labels for bigint, symbols, and functions', () => {
    const ring = fakeRing();
    const logger = createDiagnosticsLogger({ underlying: { info: jest.fn() }, ring });

    logger.info(1n, Symbol('private'), () => {});

    expect(ring.push.mock.calls[0][2]).toBe('[bigint] [symbol] [function]');
  });

  test('does not retain nested collection values', () => {
    const ring = fakeRing();
    const logger = createDiagnosticsLogger({ underlying: { info: jest.fn() }, ring });
    const largeSafeValue = 'a.'.repeat(2500);

    logger.info(Array.from({ length: 16 }, () => largeSafeValue), false, { a: 1, b: 2, c: 3, d: 4, e: 5, f: 6, g: 7, h: 8, i: 9, j: 10, k: 11, l: 12, m: 13, n: 14, o: 15, p: 16, q: 17 });

    const message = ring.push.mock.calls[0][2];
    expect(message).toBe('[array] false [object]');
    expect(message).not.toContain(largeSafeValue);
  });

  test('does not invoke collection accessors', () => {
    const ring = fakeRing();
    const logger = createDiagnosticsLogger({ underlying: { info: jest.fn() }, ring });
    const object = Object.fromEntries(Array.from({ length: 17 }, (_, index) => [`key${index}`, index]));
    Object.defineProperty(object, 'getter', { enumerable: true, get: () => { throw new Error('must not run'); } });
    Object.defineProperty(object, 'setter', { enumerable: true, set: () => { throw new Error('must not run'); } });

    logger.info([1], object);

    const message = ring.push.mock.calls[0][2];
    expect(message).toBe('[array] [object]');

    const setterOnly = {};
    Object.defineProperty(setterOnly, 'setter', { enumerable: true, set: () => { throw new Error('must not run'); } });
    logger.info(setterOnly);
    expect(ring.push.mock.calls[1][2]).toBe('[object]');
  });

  test('does not truncate a message at or under the default maxMessageLength', () => {
    const ring = fakeRing();
    const logger = createDiagnosticsLogger({ underlying: { info: jest.fn() }, ring });

    logger.info('short message');

    expect(ring.push.mock.calls[0][2]).toBe('short message');
    expect(DEFAULT_MAX_MESSAGE_LENGTH).toBeGreaterThan('short message'.length);
  });

  test('never breaks the caller when the ring push throws', () => {
    const ring = { push: jest.fn(() => { throw new Error('ring is full'); }) };
    const underlying = { error: jest.fn() };
    const logger = createDiagnosticsLogger({ underlying, ring });

    expect(() => logger.error('still logs to underlying')).not.toThrow();
    expect(underlying.error).toHaveBeenCalledWith('still logs to underlying');
  });

  test('never breaks the caller when no ring is injected at all', () => {
    const underlying = { error: jest.fn() };
    const logger = createDiagnosticsLogger({ underlying });

    expect(() => logger.error('no ring configured')).not.toThrow();
    expect(underlying.error).toHaveBeenCalledWith('no ring configured');
  });

  test('defaults underlying to console and scope to "app" when not overridden', () => {
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    const ring = fakeRing();
    const logger = createDiagnosticsLogger({ ring });

    logger.error('default-scoped');

    expect(errorSpy).toHaveBeenCalledWith('default-scoped');
    expect(ring.push).toHaveBeenCalledWith('error', 'app', 'default-scoped', undefined);
  });

  test('can be constructed with no dependencies object at all, defaulting deps to {}', () => {
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    const logger = createDiagnosticsLogger();

    expect(() => logger.error('no deps at all')).not.toThrow();
    expect(errorSpy).toHaveBeenCalledWith('no deps at all');
  });

  test('child() derives a distinctly-scoped logger that shares the same ring and underlying console', () => {
    const ring = fakeRing();
    const underlying = { error: jest.fn(), warn: jest.fn() };
    const parent = createDiagnosticsLogger({ underlying, ring, scope: 'parent' });

    const child = parent.child('child-scope');
    child.warn('from child');
    parent.error('from parent');

    expect(ring.push).toHaveBeenCalledWith('warn', 'child-scope', 'from child', undefined);
    expect(ring.push).toHaveBeenCalledWith('error', 'parent', 'from parent', undefined);
    expect(underlying.warn).toHaveBeenCalledWith('from child');
    expect(underlying.error).toHaveBeenCalledWith('from parent');
  });

  test('child() accepts overrides (e.g. distinct redactionOptions) without mutating the parent logger', () => {
    const ring = fakeRing();
    const parentRedaction = { notesDir: '/parent-notes' };
    const childRedaction = { notesDir: '/child-notes' };
    const underlying = { info: jest.fn() };
    const parent = createDiagnosticsLogger({ underlying, ring, scope: 'parent', redactionOptions: parentRedaction });

    const child = parent.child('http', { redactionOptions: childRedaction });
    child.info('scoped');
    parent.info('unscoped');

    expect(ring.push).toHaveBeenCalledWith('info', 'http', 'scoped', childRedaction);
    expect(ring.push).toHaveBeenCalledWith('info', 'parent', 'unscoped', parentRedaction);
  });
});
