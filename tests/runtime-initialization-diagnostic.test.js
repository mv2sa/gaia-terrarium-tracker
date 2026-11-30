'use strict';

const diagnosticModule = require('../lib/runtime-initialization-diagnostic');
const {
  INITIALIZATION_FAILURE_PREFIX,
  formatInitializationDiagnostic,
  parseInitializationDiagnostic
} = diagnosticModule;

describe('runtime-initialization-diagnostic', () => {
  describe('exported API surface', () => {
    test('exports only the prefix and formatter/parser functions', () => {
      const exportedKeys = Object.keys(diagnosticModule).sort();
      expect(exportedKeys).toEqual([
        'INITIALIZATION_FAILURE_PREFIX',
        'formatInitializationDiagnostic',
        'parseInitializationDiagnostic'
      ]);
      expect(typeof INITIALIZATION_FAILURE_PREFIX).toBe('string');
      expect(typeof formatInitializationDiagnostic).toBe('function');
      expect(typeof parseInitializationDiagnostic).toBe('function');
    });
  });

  describe('code allowlist and category mapping', () => {
    const expectedMappings = [
      ['EADDRINUSE', 'address-in-use'],
      ['EACCES', 'permission'],
      ['EPERM', 'permission'],
      ['EMFILE', 'resource-limit'],
      ['ENFILE', 'resource-limit'],
      ['ENOSPC', 'resource-limit'],
      ['ENOMEM', 'resource-limit'],
      ['ENOENT', 'filesystem'],
      ['BIND_HOST_INVALID', 'configuration'],
      ['NOTES_DIR_REQUIRED', 'configuration'],
      ['SENSOR_HISTORY_SOURCE_INVALID', 'configuration'],
      ['PROFILE_AUTHORITY_UNAVAILABLE', 'configuration'],
      ['RESIDENT_PROFILE_AUTHORITY_ROOT_UNSAFE', 'configuration'],
      ['SENSOR_TERRARIUM_VALIDATOR_UNAVAILABLE', 'configuration'],
      ['SENSOR_HISTORY_NOT_READY', 'configuration']
    ];

    test.each(expectedMappings)('known code %s formats with category %s and round-trips through parser', (code, category) => {
      const err = Object.assign(new Error('private failure'), { code });
      const line = formatInitializationDiagnostic('composition', err);
      expect(line).toBe(`${INITIALIZATION_FAILURE_PREFIX}${JSON.stringify({ phase: 'composition', category, code })}`);
      expect(parseInitializationDiagnostic(line)).toEqual({ phase: 'composition', category, code });
    });

    test('supports inherited code getter on error-like objects', () => {
      class CustomServiceError extends Error {
        get code() {
          return 'EACCES';
        }
      }
      const err = new CustomServiceError('permission denied');
      const line = formatInitializationDiagnostic('startup', err);
      expect(line).toBe(`${INITIALIZATION_FAILURE_PREFIX}${JSON.stringify({ phase: 'startup', category: 'permission', code: 'EACCES' })}`);
      expect(parseInitializationDiagnostic(line)).toEqual({ phase: 'startup', category: 'permission', code: 'EACCES' });
    });

    test('unknown codes map to static UNKNOWN record', () => {
      for (const unknownCode of ['ECONNREFUSED', 'EEXIST', 'SQLITE_BUSY', 'SOME_SECRET_CODE', 'CUSTOM_123']) {
        const error = { code: unknownCode };
        const line = formatInitializationDiagnostic('startup', error);
        expect(line).toBe(`${INITIALIZATION_FAILURE_PREFIX}${JSON.stringify({ phase: 'startup', category: 'unknown', code: 'UNKNOWN' })}`);
        expect(line).not.toContain(unknownCode);
        const parsed = parseInitializationDiagnostic(line);
        expect(parsed).toEqual({ phase: 'startup', category: 'unknown', code: 'UNKNOWN' });
      }
    });
  });

  describe('primitive thrown values', () => {
    test.each([
      ['allowlisted string primitive', 'EADDRINUSE'],
      ['allowlisted config string primitive', 'NOTES_DIR_REQUIRED'],
      ['unlisted string primitive', 'SOME_CUSTOM_ERROR'],
      ['number primitive', 42],
      ['boolean primitive', true],
      ['symbol primitive', Symbol('sym')],
      ['null', null],
      ['undefined', undefined]
    ])('primitive thrown value %s always becomes category unknown and code UNKNOWN', (name, primitive) => {
      const line = formatInitializationDiagnostic('composition', primitive);
      expect(line).toBe(`${INITIALIZATION_FAILURE_PREFIX}${JSON.stringify({ phase: 'composition', category: 'unknown', code: 'UNKNOWN' })}`);
      if (typeof primitive === 'string') {
        expect(line).not.toContain(primitive);
      }
      expect(parseInitializationDiagnostic(line)).toEqual({ phase: 'composition', category: 'unknown', code: 'UNKNOWN' });
    });
  });

  describe('phases', () => {
    test.each(['composition', 'startup', 'http-listen'])('supports failure phase %s', phase => {
      const line = formatInitializationDiagnostic(phase, { code: 'ENOENT' });
      const parsed = parseInitializationDiagnostic(line);
      expect(parsed).toEqual({ phase, category: 'filesystem', code: 'ENOENT' });
    });

    test('invalid formatter phase throws RangeError with static message and never interpolates phase', () => {
      const sensitivePhase = 'SECRET_TOKEN_DO_NOT_INTERPOLATE_xyz';
      for (const invalidPhase of [sensitivePhase, 'teardown', 'bad-phase', '', null, undefined, 123]) {
        let caughtError;
        try {
          formatInitializationDiagnostic(invalidPhase, { code: 'EADDRINUSE' });
        } catch (err) {
          caughtError = err;
        }
        expect(caughtError).toBeInstanceOf(RangeError);
        expect(caughtError.message).toBe('Invalid initialization phase');
      }
    });

    test('parser rejects invalid phase', () => {
      const invalidLine = `${INITIALIZATION_FAILURE_PREFIX}${JSON.stringify({
        phase: 'invalid-phase',
        category: 'address-in-use',
        code: 'EADDRINUSE'
      })}`;
      expect(parseInitializationDiagnostic(invalidLine)).toBeNull();
    });
  });

  describe('safety and redaction contracts', () => {
    test('never exposes sensitive message, stack, cause, path, or arbitrary properties', () => {
      const sentinel = 'SECRET_TOKEN_DO_NOT_LEAK_xyz123';
      const sensitiveError = new Error(`Failed to read config: ${sentinel}`);
      sensitiveError.code = 'NOTES_DIR_REQUIRED';
      sensitiveError.path = `/etc/secrets/${sentinel}`;
      sensitiveError.cause = new Error(`Underlying DB error: ${sentinel}`);
      sensitiveError.arbitraryProperty = { authKey: sentinel };

      const formatted = formatInitializationDiagnostic('composition', sensitiveError);
      expect(formatted).not.toContain(sentinel);
      expect(formatted).not.toContain('Failed to read config');
      expect(formatted).not.toContain('/etc/secrets');
      expect(formatted).not.toContain('Underlying DB error');
      expect(formatted).not.toContain('authKey');

      expect(formatted).toBe(
        `${INITIALIZATION_FAILURE_PREFIX}${JSON.stringify({ phase: 'composition', category: 'configuration', code: 'NOTES_DIR_REQUIRED' })}`
      );
    });

    test('guards against throwing code getter without leaking or throwing', () => {
      const explodingError = {};
      Object.defineProperty(explodingError, 'code', {
        get() {
          throw new Error('EXPLODING_GETTER_EXCEPTION');
        }
      });

      const formatted = formatInitializationDiagnostic('http-listen', explodingError);
      expect(formatted).not.toContain('EXPLODING_GETTER_EXCEPTION');
      expect(formatted).toBe(
        `${INITIALIZATION_FAILURE_PREFIX}${JSON.stringify({ phase: 'http-listen', category: 'unknown', code: 'UNKNOWN' })}`
      );
    });
  });

  describe('parser and validator', () => {
    test('parses formatted diagnostic line with single trailing newline or crlf', () => {
      const line = formatInitializationDiagnostic('http-listen', { code: 'EADDRINUSE' });
      expect(parseInitializationDiagnostic(line)).toEqual({ phase: 'http-listen', category: 'address-in-use', code: 'EADDRINUSE' });
      expect(parseInitializationDiagnostic(line + '\n')).toEqual({ phase: 'http-listen', category: 'address-in-use', code: 'EADDRINUSE' });
      expect(parseInitializationDiagnostic(line + '\r\n')).toEqual({ phase: 'http-listen', category: 'address-in-use', code: 'EADDRINUSE' });
    });

    test('rejects known code and category mismatch as invalid line', () => {
      const mismatchedLine1 = `${INITIALIZATION_FAILURE_PREFIX}${JSON.stringify({
        phase: 'composition',
        category: 'filesystem',
        code: 'NOTES_DIR_REQUIRED'
      })}`;
      expect(parseInitializationDiagnostic(mismatchedLine1)).toBeNull();

      const mismatchedLine2 = `${INITIALIZATION_FAILURE_PREFIX}${JSON.stringify({
        phase: 'http-listen',
        category: 'permission',
        code: 'EADDRINUSE'
      })}`;
      expect(parseInitializationDiagnostic(mismatchedLine2)).toBeNull();

      const mismatchedLine3 = `${INITIALIZATION_FAILURE_PREFIX}${JSON.stringify({
        phase: 'startup',
        category: 'unknown',
        code: 'ENOENT'
      })}`;
      expect(parseInitializationDiagnostic(mismatchedLine3)).toBeNull();
    });

    test('unknown code returns static UNKNOWN record without echoing untrusted categories', () => {
      for (const claimedCategory of ['custom', 'filesystem', 'configuration']) {
        const untrustedCode = 'SECRET_TOKEN_IN_CODE_456';
        const line = `${INITIALIZATION_FAILURE_PREFIX}${JSON.stringify({
          phase: 'startup',
          category: claimedCategory,
          code: untrustedCode
        })}`;
        const parsed = parseInitializationDiagnostic(line);
        expect(parsed).toEqual({ phase: 'startup', category: 'unknown', code: 'UNKNOWN' });
        expect(JSON.stringify(parsed)).not.toContain(untrustedCode);
        expect(JSON.stringify(parsed)).not.toContain(claimedCategory);
      }
    });

    test('unknown code remains static UNKNOWN when the claimed category is unknown', () => {
      const line = `${INITIALIZATION_FAILURE_PREFIX}${JSON.stringify({
        phase: 'startup',
        category: 'unknown',
        code: 'SECRET_TOKEN_IN_CODE_456'
      })}`;
      expect(parseInitializationDiagnostic(line)).toEqual({ phase: 'startup', category: 'unknown', code: 'UNKNOWN' });
    });

    test.each([
      ['non-string', 12345],
      ['null', null],
      ['undefined', undefined],
      ['empty string', ''],
      ['missing prefix', '{"phase":"startup","category":"unknown","code":"UNKNOWN"}'],
      ['wrong prefix', '[server] initialization-failure {"phase":"startup","category":"unknown","code":"UNKNOWN"}'],
      ['internal newline', `${INITIALIZATION_FAILURE_PREFIX}{"phase":"startup",\n"category":"unknown","code":"UNKNOWN"}`],
      ['internal cr', `${INITIALIZATION_FAILURE_PREFIX}{"phase":"startup",\r"category":"unknown","code":"UNKNOWN"}`],
      ['invalid json', `${INITIALIZATION_FAILURE_PREFIX}{not json}`],
      ['json number', `${INITIALIZATION_FAILURE_PREFIX}123`],
      ['json string', `${INITIALIZATION_FAILURE_PREFIX}"hello"`],
      ['json array', `${INITIALIZATION_FAILURE_PREFIX}["startup"]`],
      ['json null', `${INITIALIZATION_FAILURE_PREFIX}null`],
      ['missing category', `${INITIALIZATION_FAILURE_PREFIX}{"phase":"startup","code":"EADDRINUSE"}`],
      ['missing phase', `${INITIALIZATION_FAILURE_PREFIX}{"category":"address-in-use","code":"EADDRINUSE"}`],
      ['missing code', `${INITIALIZATION_FAILURE_PREFIX}{"phase":"startup","category":"address-in-use"}`],
      ['invalid phase', `${INITIALIZATION_FAILURE_PREFIX}{"phase":"teardown","category":"address-in-use","code":"EADDRINUSE"}`],
      ['extra unknown keys', `${INITIALIZATION_FAILURE_PREFIX}{"phase":"startup","category":"address-in-use","code":"EADDRINUSE","extra":"leak"}`],
      ['non-string code', `${INITIALIZATION_FAILURE_PREFIX}{"phase":"startup","category":"address-in-use","code":123}`],
      ['non-string phase', `${INITIALIZATION_FAILURE_PREFIX}{"phase":1,"category":"address-in-use","code":"EADDRINUSE"}`],
      ['non-string category', `${INITIALIZATION_FAILURE_PREFIX}{"phase":"startup","category":123,"code":"EADDRINUSE"}`],
      ['oversized line', `${INITIALIZATION_FAILURE_PREFIX}{"phase":"startup","category":"unknown","code":"${'a'.repeat(2000)}"}`]
    ])('rejects malformed line: %s', (name, input) => {
      expect(parseInitializationDiagnostic(input)).toBeNull();
    });
  });

  describe('options object format support', () => {
    test('supports options object as first argument in formatInitializationDiagnostic', () => {
      expect(formatInitializationDiagnostic({ phase: 'startup', code: 'EADDRINUSE' })).toBe(
        `${INITIALIZATION_FAILURE_PREFIX}${JSON.stringify({ phase: 'startup', category: 'address-in-use', code: 'EADDRINUSE' })}`
      );
      expect(formatInitializationDiagnostic({ phase: 'composition', error: { code: 'ENOENT' } })).toBe(
        `${INITIALIZATION_FAILURE_PREFIX}${JSON.stringify({ phase: 'composition', category: 'filesystem', code: 'ENOENT' })}`
      );
    });
  });
});
