'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { createRuntimeConstants, parseTrustProxy } = require('../lib/server-wiring/runtime-constants');
const { resolveRequiredNotesDir, resolveExistingNotesDir } = require('../lib/required-notes-dir');
const {
  MAX_ACTIVE_RESIDENTS,
  RESIDENT_ID_PATTERN,
  RESIDENT_PHOTO_SLOTS,
  RESIDENT_PHOTO_QUALITY,
  CAMERA_LOCATION_VALUES,
  CAMERA_LOCATION_LABELS
} = require('../lib/resident-baseline-constants');

const rootDir = '/fake/root';
const defaultEnv = { NOTES_DIR: '/custom/notes' };

describe('resolveRequiredNotesDir', () => {
  test('rejects undefined, null, non-string, empty, and whitespace-only values', () => {
    const invalidValues = [undefined, null, 123, true, {}, [], '', '   ', '\t\n '];
    for (const val of invalidValues) {
      expect(() => resolveRequiredNotesDir(val)).toThrow(
        expect.objectContaining({
          code: 'NOTES_DIR_REQUIRED',
          message: 'NOTES_DIR is required; set it to the installation notes root.'
        })
      );
    }
  });

  test('normalizes trimmed absolute and relative paths without performing I/O', () => {
    expect(resolveRequiredNotesDir('/custom/notes')).toBe('/custom/notes');
    expect(resolveRequiredNotesDir('  /custom/notes  ')).toBe('/custom/notes');
    expect(resolveRequiredNotesDir('relative/notes')).toBe(path.resolve('relative/notes'));
    expect(resolveRequiredNotesDir('  relative/notes  ')).toBe(path.resolve('relative/notes'));
  });

  test('respects custom pathImpl', () => {
    const customPath = {
      resolve: jest.fn(val => `/mocked/${val}`)
    };
    const result = resolveRequiredNotesDir('  custom-path  ', { pathImpl: customPath });
    expect(customPath.resolve).toHaveBeenCalledWith('custom-path');
    expect(result).toBe('/mocked/custom-path');
  });

  test('requires an existing absolute directory for standalone callers without creating it', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'required-notes-dir-'));
    const file = path.join(root, 'not-a-directory');
    const missing = path.join(root, 'missing');
    fs.writeFileSync(file, 'x');
    try {
      expect(resolveExistingNotesDir(root)).toBe(root);
      expect(() => resolveExistingNotesDir(undefined)).toThrow(
        expect.objectContaining({ code: 'NOTES_DIR_REQUIRED' })
      );
      expect(() => resolveExistingNotesDir('relative/notes')).toThrow(
        expect.objectContaining({ code: 'NOTES_DIR_INVALID' })
      );
      expect(() => resolveExistingNotesDir(missing)).toThrow(
        expect.objectContaining({ code: 'NOTES_DIR_INVALID', cause: expect.objectContaining({ code: 'ENOENT' }) })
      );
      expect(fs.existsSync(missing)).toBe(false);
      expect(() => resolveExistingNotesDir(file)).toThrow(
        expect.objectContaining({ code: 'NOTES_DIR_INVALID' })
      );
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('resident-baseline-constants', () => {
  test('exports frozen labels and expected sets/patterns', () => {
    expect(MAX_ACTIVE_RESIDENTS).toBe(5);
    expect(RESIDENT_ID_PATTERN).toBeInstanceOf(RegExp);
    expect(RESIDENT_PHOTO_SLOTS).toBeInstanceOf(Set);
    expect(RESIDENT_PHOTO_QUALITY).toBeInstanceOf(Set);
    expect(CAMERA_LOCATION_VALUES).toBeInstanceOf(Set);
    expect(Object.isFrozen(CAMERA_LOCATION_LABELS)).toBe(true);
    expect(CAMERA_LOCATION_LABELS.unknown).toBe('Not specified');
  });
});

describe('createRuntimeConstants', () => {
  test('rejects missing or blank NOTES_DIR with NOTES_DIR_REQUIRED before constructing constants', () => {
    expect(() => createRuntimeConstants({ rootDir, env: {} })).toThrow(
      expect.objectContaining({ code: 'NOTES_DIR_REQUIRED' })
    );
    expect(() => createRuntimeConstants({ rootDir, env: { NOTES_DIR: '' } })).toThrow(
      expect.objectContaining({ code: 'NOTES_DIR_REQUIRED' })
    );
    expect(() => createRuntimeConstants({ rootDir, env: { NOTES_DIR: '   ' } })).toThrow(
      expect.objectContaining({ code: 'NOTES_DIR_REQUIRED' })
    );
    expect(() => createRuntimeConstants({ rootDir, env: { NOTES_DIR: 42 } })).toThrow(
      expect.objectContaining({ code: 'NOTES_DIR_REQUIRED' })
    );
    expect(() => createRuntimeConstants({ rootDir })).toThrow(
      expect.objectContaining({ code: 'NOTES_DIR_REQUIRED' })
    );
  });

  test('NOTES_DIR normalizes relative and whitespace-padded paths and derives paths from resolved NOTES_DIR', () => {
    const result = createRuntimeConstants({ rootDir, env: { NOTES_DIR: '  custom-notes  ' } });
    const expectedNotes = path.resolve('custom-notes');
    expect(result.NOTES_DIR).toBe(expectedNotes);
    expect(result.REGISTRY_FILE).toBe(path.join(expectedNotes, 'terrariums.json'));
    expect(result.RESIDENT_PROFILE_AUTHORITY_DIR).toBe(path.resolve(path.join(path.dirname(expectedNotes), 'resident-profile-authority')));
    expect(result.DEMO_NOTES_DIR).toBe(path.join(path.dirname(expectedNotes), 'terrarium-demo-notes'));
  });

  test('preserves resident and baseline constant exports matching direct imports', () => {
    const result = createRuntimeConstants({ rootDir, env: defaultEnv });
    expect(result.MAX_ACTIVE_RESIDENTS).toBe(MAX_ACTIVE_RESIDENTS);
    expect(result.RESIDENT_ID_PATTERN).toBe(RESIDENT_ID_PATTERN);
    expect(result.RESIDENT_PHOTO_SLOTS).toBe(RESIDENT_PHOTO_SLOTS);
    expect(result.RESIDENT_PHOTO_QUALITY).toBe(RESIDENT_PHOTO_QUALITY);
    expect(result.CAMERA_LOCATION_VALUES).toBe(CAMERA_LOCATION_VALUES);
    expect(result.CAMERA_LOCATION_LABELS).toBe(CAMERA_LOCATION_LABELS);
  });

  test('binds one installation trend-window resolver to the validated timezone', () => {
    const first = createRuntimeConstants({ rootDir, env: { ...defaultEnv, TZ: 'America/New_York' } });
    expect(first.INSTALLATION_TIMEZONE).toBe('America/New_York');
    expect(first.trendWindowResolver.getTimezone()).toBe('America/New_York');
    expect(first.trendWindowResolver.resolve({ range: '1d', date: '2026-06-10', asOf: '2026-06-20T12:00:00Z' }).timezone)
      .toBe('America/New_York');
    expect(first.trendWindowResolver.resolve({ range: '1d' }).timezone)
      .toBe('America/New_York');
    expect(() => createRuntimeConstants({ rootDir, env: { ...defaultEnv, TZ: 'Not/AZone' } })).toThrow('Invalid IANA timezone');
  });

  test('LOCAL_AUTH_ENABLED is true when explicitly set to "1"', () => {
    const result = createRuntimeConstants({ rootDir, env: { ...defaultEnv, LOCAL_AUTH_ENABLED: '1' } });
    expect(result.LOCAL_AUTH_ENABLED).toBe(true);
  });

  test('LOCAL_AUTH_ENABLED is false when explicitly set to "0"', () => {
    const result = createRuntimeConstants({ rootDir, env: { ...defaultEnv, LOCAL_AUTH_ENABLED: '0' } });
    expect(result.LOCAL_AUTH_ENABLED).toBe(false);
  });

  test('LOCAL_AUTH_ENABLED defaults true with no override, outside Jest, without helpers-only mode', () => {
    const result = createRuntimeConstants({ rootDir, env: defaultEnv });
    expect(result.LOCAL_AUTH_ENABLED).toBe(true);
  });

  test('LOCAL_AUTH_ENABLED is false while a Jest worker id is present', () => {
    const result = createRuntimeConstants({ rootDir, env: { ...defaultEnv, JEST_WORKER_ID: '1' } });
    expect(result.LOCAL_AUTH_ENABLED).toBe(false);
  });

  test('LOCAL_AUTH_ENABLED is false when TERRARIUM_HELPERS_ONLY is set', () => {
    const result = createRuntimeConstants({ rootDir, env: { ...defaultEnv, TERRARIUM_HELPERS_ONLY: '1' } });
    expect(result.LOCAL_AUTH_ENABLED).toBe(false);
  });

  test('retired provider, report, replay and daily-best runtime settings are not constructed', () => {
    const result = createRuntimeConstants({ rootDir, env: defaultEnv });
    expect(Object.keys(result).filter(key => /ORACLE|AUTOMATION|REPORT_|DAILY_BEST|MIND_EYE/.test(key))).toEqual([]);
  });

  test('LOCAL_AUTH_API_PATHS includes the privacy-safe version and recovery endpoints', () => {
    const result = createRuntimeConstants({ rootDir, env: defaultEnv });
    expect(result.LOCAL_AUTH_API_PATHS).toEqual(new Set([
      '/api/version',
      '/api/auth/status',
      '/api/auth/setup',
      '/api/auth/login',
      '/api/auth/logout',
      '/api/auth/recover',
      '/api/auth/invitations/accept',
      '/api/auth/invitations/activate',
      '/api/auth/reset-request',
      '/api/auth/reset-complete'
    ]));
  });

  test('AUTH_V2_ENABLED is true only for the exact env value "1"', () => {
    expect(createRuntimeConstants({ rootDir, env: { ...defaultEnv, AUTH_V2_ENABLED: '1' } }).AUTH_V2_ENABLED).toBe(true);
    expect(createRuntimeConstants({ rootDir, env: { ...defaultEnv, AUTH_V2_ENABLED: 'true' } }).AUTH_V2_ENABLED).toBe(false);
    expect(createRuntimeConstants({ rootDir, env: { ...defaultEnv, AUTH_V2_ENABLED: 'yes' } }).AUTH_V2_ENABLED).toBe(false);
    expect(createRuntimeConstants({ rootDir, env: { ...defaultEnv, AUTH_V2_ENABLED: '0' } }).AUTH_V2_ENABLED).toBe(false);
    expect(createRuntimeConstants({ rootDir, env: defaultEnv }).AUTH_V2_ENABLED).toBe(false);
  });

  test('TRUST_PROXY is undefined when the env var is unset (Express default, no behavior change)', () => {
    expect(createRuntimeConstants({ rootDir, env: defaultEnv }).TRUST_PROXY).toBeUndefined();
  });

  test('TRUST_PROXY reflects the parsed env value when provided', () => {
    expect(createRuntimeConstants({ rootDir, env: { ...defaultEnv, TRUST_PROXY: '1' } }).TRUST_PROXY).toBe(1);
    expect(createRuntimeConstants({ rootDir, env: { ...defaultEnv, TRUST_PROXY: 'loopback' } }).TRUST_PROXY).toBe('loopback');
  });
});

describe('parseTrustProxy', () => {
  test('returns undefined for unset, blank, whitespace-only, or non-string values', () => {
    expect(parseTrustProxy(undefined)).toBeUndefined();
    expect(parseTrustProxy('')).toBeUndefined();
    expect(parseTrustProxy('   ')).toBeUndefined();
    expect(parseTrustProxy(1)).toBeUndefined();
    expect(parseTrustProxy(null)).toBeUndefined();
  });

  test('maps the boolean-literal strings to booleans', () => {
    expect(parseTrustProxy('true')).toBe(true);
    expect(parseTrustProxy(' true ')).toBe(true);
    expect(parseTrustProxy('false')).toBe(false);
    expect(parseTrustProxy(' false ')).toBe(false);
  });

  test('maps a non-negative integer string to a hop count number', () => {
    expect(parseTrustProxy('0')).toBe(0);
    expect(parseTrustProxy('2')).toBe(2);
    expect(parseTrustProxy(' 3 ')).toBe(3);
  });

  test('passes any other string through verbatim (preset, subnet, or comma list)', () => {
    expect(parseTrustProxy('uniquelocal')).toBe('uniquelocal');
    expect(parseTrustProxy('10.0.0.0/8')).toBe('10.0.0.0/8');
    expect(parseTrustProxy('loopback, linklocal')).toBe('loopback, linklocal');
    expect(parseTrustProxy('-1')).toBe('-1');
  });
});
