'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const {
  LEGACY_IMPORT_STAGING_FILE,
  LEGACY_MIGRATION_STATUS_BLOCKED,
  LEGACY_MIGRATION_STATUS_SOURCE_ABSENT,
  LEGACY_MIGRATION_STATUS_STAGED,
  LEGACY_STAGING_TAMPERED_CODE,
  STAGING_FORMAT,
  STAGING_VERSION,
  stageLegacyAuthMigration,
  authStatePath,
  stagingPath,
  validateLocalAuthState,
  buildStagingPayload,
  validateStagingDocument,
  isStagingContentConsistent
} = require('../lib/auth-v2/auth-v2-legacy-import');
const { trackTempDir, cleanupTempDirs } = require('./temp-dir-cleanup')(fs);

afterAll(cleanupTempDirs);

function tempNotesDir() {
  const dir = trackTempDir(path.join(os.tmpdir(), 'auth-v2-legacy-import-'));
  fs.mkdirSync(path.join(dir, 'auth'), { recursive: true, mode: 0o700 });
  return dir;
}

function writeLocalAuth(notesDir, state) {
  const file = authStatePath(notesDir);
  fs.writeFileSync(file, JSON.stringify(state), { mode: 0o600 });
  return file;
}

function sha256Hex(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

describe('auth-v2-legacy-import staging', () => {
  test('returns source-absent when no local-auth.json exists', () => {
    const notesDir = tempNotesDir();
    const result = stageLegacyAuthMigration({ notesDir });
    expect(result.status).toBe(LEGACY_MIGRATION_STATUS_SOURCE_ABSENT);
    expect(result.reason).toMatch(/No local-auth\.json/i);
  });

  test('stages provenance for valid legacy users and reports migration blocked', () => {
    const notesDir = tempNotesDir();
    const state = {
      users: [{
        id: 'user-1',
        username: 'admin',
        email: 'admin@example.com',
        role: 'admin',
        createdAt: '2026-01-01T00:00:00.000Z',
        password: { algorithm: 'scrypt', salt: 'salt', hash: 'hash', keylen: 32 }
      }],
      sessions: [{ id: 'session-1', tokenHash: 'abc', userId: 'user-1' }]
    };
    const sourceFile = writeLocalAuth(notesDir, state);
    const result = stageLegacyAuthMigration({ notesDir });

    expect(result.status).toBe(LEGACY_MIGRATION_STATUS_STAGED);
    expect(result.migrationStatus).toBe(LEGACY_MIGRATION_STATUS_BLOCKED);
    expect(result.userCount).toBe(1);
    expect(result.fingerprint).toBe(sha256Hex(fs.readFileSync(sourceFile)));

    const staged = JSON.parse(fs.readFileSync(stagingPath(notesDir), 'utf8'));
    expect(staged.format).toBe('terrarium-tracker-auth-v2-legacy-staging');
    expect(staged.source.path).toBe(sourceFile);
    expect(staged.source.fingerprint).toBe(result.fingerprint);
    expect(staged.source.userCount).toBe(1);
    expect(staged.source.sessionCount).toBe(1);
    expect(staged.sessions).toEqual([]);
    expect(staged.users).toHaveLength(1);
    expect(staged.users[0]).toMatchObject({
      id: 'user-1',
      username: 'admin',
      email: 'admin@example.com',
      role: 'admin',
      createdAt: '2026-01-01T00:00:00.000Z',
      legacyPassword: state.users[0].password,
      migrated: false
    });
    expect(staged.migration.status).toBe(LEGACY_MIGRATION_STATUS_BLOCKED);
    expect(staged.migration.reason).toMatch(/Better Auth/);
  });

  test('returns blocked without a write when source fingerprint is unchanged', () => {
    const notesDir = tempNotesDir();
    const state = { users: [{ id: 'user-1', username: 'admin', password: { algorithm: 'scrypt', salt: 's', hash: 'h', keylen: 32 } }] };
    writeLocalAuth(notesDir, state);
    const first = stageLegacyAuthMigration({ notesDir });
    expect(first.status).toBe(LEGACY_MIGRATION_STATUS_STAGED);

    const before = fs.statSync(stagingPath(notesDir)).mtimeMs;
    const second = stageLegacyAuthMigration({ notesDir });
    expect(second.status).toBe(LEGACY_MIGRATION_STATUS_BLOCKED);
    expect(second.fingerprint).toBe(first.fingerprint);

    const after = fs.statSync(stagingPath(notesDir)).mtimeMs;
    expect(after).toBe(before);
  });

  test('re-stages when the source fingerprint changes', () => {
    const notesDir = tempNotesDir();
    const firstState = { users: [{ id: 'user-1', username: 'admin', password: { algorithm: 'scrypt', salt: 's', hash: 'h', keylen: 32 } }] };
    writeLocalAuth(notesDir, firstState);
    const first = stageLegacyAuthMigration({ notesDir });

    const secondState = { users: [{ id: 'user-1', username: 'admin', password: { algorithm: 'scrypt', salt: 's', hash: 'h2', keylen: 32 } }] };
    writeLocalAuth(notesDir, secondState);
    const second = stageLegacyAuthMigration({ notesDir });

    expect(second.status).toBe(LEGACY_MIGRATION_STATUS_STAGED);
    expect(second.fingerprint).not.toBe(first.fingerprint);
  });

  test('rejects malformed local-auth.json without modifying staging', () => {
    const notesDir = tempNotesDir();
    fs.writeFileSync(authStatePath(notesDir), 'not-json');
    expect(() => stageLegacyAuthMigration({ notesDir })).toThrow(/not valid JSON/);
    expect(fs.existsSync(stagingPath(notesDir))).toBe(false);
  });

  test('rejects local-auth.json with non-object root', () => {
    const notesDir = tempNotesDir();
    fs.writeFileSync(authStatePath(notesDir), '[]');
    expect(() => stageLegacyAuthMigration({ notesDir })).toThrow(/root must be an object/);
  });

  test('rejects local-auth.json without users array', () => {
    const notesDir = tempNotesDir();
    fs.writeFileSync(authStatePath(notesDir), '{}');
    expect(() => stageLegacyAuthMigration({ notesDir })).toThrow(/must contain a users array/);
  });

  test('rejects users array containing non-objects', () => {
    const notesDir = tempNotesDir();
    fs.writeFileSync(authStatePath(notesDir), JSON.stringify({ users: ['bad'] }));
    expect(() => stageLegacyAuthMigration({ notesDir })).toThrow(/users array may only contain objects/);
  });

  test('rejects duplicate user ids as a conflict', () => {
    const notesDir = tempNotesDir();
    const state = {
      users: [
        { id: 'dup', username: 'a', password: { algorithm: 'scrypt', salt: 's', hash: 'h', keylen: 32 } },
        { id: 'dup', username: 'b', password: { algorithm: 'scrypt', salt: 's', hash: 'h', keylen: 32 } }
      ]
    };
    fs.writeFileSync(authStatePath(notesDir), JSON.stringify(state));
    expect(() => stageLegacyAuthMigration({ notesDir })).toThrow(/Duplicate legacy user id/);
  });

  test('rejects duplicate usernames as a conflict', () => {
    const notesDir = tempNotesDir();
    const state = {
      users: [
        { id: 'a', username: 'admin', password: { algorithm: 'scrypt', salt: 's', hash: 'h', keylen: 32 } },
        { id: 'b', username: 'admin', password: { algorithm: 'scrypt', salt: 's', hash: 'h', keylen: 32 } }
      ]
    };
    fs.writeFileSync(authStatePath(notesDir), JSON.stringify(state));
    expect(() => stageLegacyAuthMigration({ notesDir })).toThrow(/Duplicate legacy username/);
  });

  test('rejects a user with a missing id', () => {
    const notesDir = tempNotesDir();
    const state = {
      users: [{ username: 'admin', password: { algorithm: 'scrypt', salt: 's', hash: 'h', keylen: 32 } }]
    };
    fs.writeFileSync(authStatePath(notesDir), JSON.stringify(state));
    expect(() => stageLegacyAuthMigration({ notesDir })).toThrow(/string id/);
  });

  test('rejects a user with a non-string username', () => {
    const notesDir = tempNotesDir();
    const state = {
      users: [{ id: 'a', username: 123, password: { algorithm: 'scrypt', salt: 's', hash: 'h', keylen: 32 } }]
    };
    fs.writeFileSync(authStatePath(notesDir), JSON.stringify(state));
    expect(() => stageLegacyAuthMigration({ notesDir })).toThrow(/string username/);
  });

  test('rejects a user with an invalid password envelope algorithm', () => {
    const notesDir = tempNotesDir();
    const state = {
      users: [{ id: 'a', username: 'admin', password: { algorithm: 'bcrypt', salt: 's', hash: 'h', keylen: 32 } }]
    };
    fs.writeFileSync(authStatePath(notesDir), JSON.stringify(state));
    expect(() => stageLegacyAuthMigration({ notesDir })).toThrow(/invalid password envelope/);
    expect(fs.existsSync(stagingPath(notesDir))).toBe(false);
  });

  test('rejects a user with an invalid password envelope keylen', () => {
    const notesDir = tempNotesDir();
    const state = {
      users: [{ id: 'a', username: 'admin', password: { algorithm: 'scrypt', salt: 's', hash: 'h', keylen: 0 } }]
    };
    fs.writeFileSync(authStatePath(notesDir), JSON.stringify(state));
    expect(() => stageLegacyAuthMigration({ notesDir })).toThrow(/invalid password envelope/);
    expect(fs.existsSync(stagingPath(notesDir))).toBe(false);
  });

  test('allows a user with no password envelope (legacyPassword: null)', () => {
    const notesDir = tempNotesDir();
    const state = { users: [{ id: 'a', username: 'admin' }] };
    writeLocalAuth(notesDir, state);
    const result = stageLegacyAuthMigration({ notesDir });
    expect(result.status).toBe(LEGACY_MIGRATION_STATUS_STAGED);
    const staged = JSON.parse(fs.readFileSync(stagingPath(notesDir), 'utf8'));
    expect(staged.users[0].legacyPassword).toBeNull();
  });

  test('does not delete or rewrite local-auth.json during staging', () => {
    const notesDir = tempNotesDir();
    const state = { users: [{ id: 'user-1', username: 'admin', password: { algorithm: 'scrypt', salt: 's', hash: 'h', keylen: 32 } }] };
    const sourceFile = writeLocalAuth(notesDir, state);
    const before = fs.readFileSync(sourceFile, 'utf8');
    stageLegacyAuthMigration({ notesDir });
    expect(fs.readFileSync(sourceFile, 'utf8')).toBe(before);
  });

  test('preserves legacy user id, username, email, and role in staging payload', () => {
    const notesDir = tempNotesDir();
    const state = {
      users: [{
        id: 'legacy-id',
        username: 'legacy-user',
        email: 'legacy@example.com',
        role: 'admin',
        createdAt: '2025-12-01T00:00:00.000Z',
        password: { algorithm: 'scrypt', salt: 'legacy-salt', hash: 'legacy-hash', keylen: 32 }
      }]
    };
    writeLocalAuth(notesDir, state);
    stageLegacyAuthMigration({ notesDir });
    const staged = JSON.parse(fs.readFileSync(stagingPath(notesDir), 'utf8'));
    const user = staged.users[0];
    expect(user.id).toBe('legacy-id');
    expect(user.username).toBe('legacy-user');
    expect(user.email).toBe('legacy@example.com');
    expect(user.role).toBe('admin');
    expect(user.createdAt).toBe('2025-12-01T00:00:00.000Z');
    expect(user.legacyPassword).toEqual(state.users[0].password);
  });

  test('uses safe defaults when optional legacy user fields are absent', () => {
    const notesDir = tempNotesDir();
    writeLocalAuth(notesDir, { users: [{ id: 'legacy-id', username: 'legacy-user' }] });
    stageLegacyAuthMigration({ notesDir });
    const user = JSON.parse(fs.readFileSync(stagingPath(notesDir), 'utf8')).users[0];
    expect(user).toMatchObject({ email: null, role: 'admin', createdAt: null, legacyPassword: null });
  });

  test('validateLocalAuthState preserves source exactly for valid input', () => {
    const state = { users: [{ id: 'u1', username: 'a', password: { algorithm: 'scrypt', salt: 's', hash: 'h', keylen: 32 } }] };
    const validated = validateLocalAuthState(JSON.stringify(state));
    expect(validated).toEqual(state);
  });

  test('buildStagingPayload includes source provenance and blocked status', () => {
    const state = { users: [{ id: 'u1', username: 'a', password: { algorithm: 'scrypt', salt: 's', hash: 'h', keylen: 32 } }], sessions: [] };
    const payload = buildStagingPayload('/notes/auth/local-auth.json', 'fingerprint', state);
    expect(payload.source.path).toBe('/notes/auth/local-auth.json');
    expect(payload.source.fingerprint).toBe('fingerprint');
    expect(payload.users[0].id).toBe('u1');
    expect(payload.migration.status).toBe(LEGACY_MIGRATION_STATUS_BLOCKED);
  });

  test('rejects a missing notesDir', () => {
    expect(() => stageLegacyAuthMigration()).toThrow(/NOTES_DIR is required/);
    expect(() => stageLegacyAuthMigration({})).toThrow(/NOTES_DIR is required/);
    expect(() => stageLegacyAuthMigration({ notesDir: '' })).toThrow(/NOTES_DIR is required/);
  });

  test('propagates non-ENOENT read errors from the source file', () => {
    const notesDir = tempNotesDir();
    const fsImpl = {
      readFileSync: () => { const e = new Error('denied'); e.code = 'EACCES'; throw e; }
    };
    expect(() => stageLegacyAuthMigration({ notesDir, fs: fsImpl })).toThrow('denied');
  });

  test('propagates a corrupted existing staging file', () => {
    const notesDir = tempNotesDir();
    const state = { users: [{ id: 'u1', username: 'a', password: { algorithm: 'scrypt', salt: 's', hash: 'h', keylen: 32 } }] };
    writeLocalAuth(notesDir, state);
    fs.writeFileSync(stagingPath(notesDir), 'not-json');
    expect(() => stageLegacyAuthMigration({ notesDir })).toThrow(/JSON/);
  });

  test('surfaces both write and temp-cleanup failures', () => {
    const notesDir = tempNotesDir();
    const state = { users: [{ id: 'u1', username: 'a', password: { algorithm: 'scrypt', salt: 's', hash: 'h', keylen: 32 } }] };
    writeLocalAuth(notesDir, state);
    const fsImpl = {
      ...fs,
      writeFileSync: () => { throw new Error('disk full'); },
      unlinkSync: () => { throw new Error('cleanup failed'); }
    };
    expect(() => stageLegacyAuthMigration({ notesDir, fs: fsImpl })).toThrow(AggregateError);
  });

  test('propagates the original write failure after successful temp cleanup', () => {
    const notesDir = tempNotesDir();
    const state = { users: [{ id: 'u1', username: 'a', password: { algorithm: 'scrypt', salt: 's', hash: 'h', keylen: 32 } }] };
    writeLocalAuth(notesDir, state);
    const fsImpl = {
      ...fs,
      writeFileSync: () => { throw new Error('disk full'); },
      unlinkSync: jest.fn()
    };
    expect(() => stageLegacyAuthMigration({ notesDir, fs: fsImpl })).toThrow('disk full');
    expect(fsImpl.unlinkSync).toHaveBeenCalled();
  });

  test('preserves the write failure when temp cleanup reports ENOENT', () => {
    const notesDir = tempNotesDir();
    writeLocalAuth(notesDir, { users: [{ id: 'u1', username: 'a' }] });
    const cleanup = () => {
      const error = new Error('already absent');
      error.code = 'ENOENT';
      throw error;
    };
    const fsImpl = { ...fs, writeFileSync: () => { throw new Error('disk full'); }, unlinkSync: cleanup };
    expect(() => stageLegacyAuthMigration({ notesDir, fs: fsImpl })).toThrow('disk full');
  });
});

function mergeDeep(base, overrides) {
  if (overrides === undefined || overrides === null) return base;
  if (Array.isArray(overrides)) return overrides;
  if (Array.isArray(base)) return overrides;
  if (typeof base === 'object' && typeof overrides === 'object') {
    const result = { ...base };
    for (const key of Object.keys(overrides)) {
      result[key] = mergeDeep(base[key], overrides[key]);
    }
    return result;
  }
  return overrides;
}

function validStagingDocument(overrides = {}) {
  const base = {
    format: STAGING_FORMAT,
    version: STAGING_VERSION,
    appVersion: 'A2-06',
    stagedAt: '2026-01-01T00:00:00.000Z',
    source: {
      path: '/notes/auth/local-auth.json',
      fingerprint: 'abc123',
      userCount: 1,
      sessionCount: 0
    },
    users: [{
      id: 'u1',
      username: 'a',
      email: null,
      role: 'admin',
      createdAt: null,
      legacyPassword: null,
      migrated: false
    }],
    sessions: [],
    migration: {
      status: LEGACY_MIGRATION_STATUS_BLOCKED,
      reason: 'Better Auth does not expose a supported public API.'
    }
  };
  return mergeDeep(base, overrides);
}

describe('validateStagingDocument', () => {
  test('accepts a well-formed staging document', () => {
    expect(validateStagingDocument(validStagingDocument())).toBe(true);
  });

  test('accepts a staging user with explicit null optional fields', () => {
    const doc = validStagingDocument({
      users: [{
        id: 'u1',
        username: 'a',
        email: null,
        role: null,
        createdAt: null,
        legacyPassword: null,
        migrated: false
      }]
    });
    expect(validateStagingDocument(doc)).toBe(true);
  });

  test('accepts a staging user with string optional fields', () => {
    const doc = validStagingDocument({
      users: [{
        id: 'u1',
        username: 'a',
        email: 'a@example.com',
        role: 'admin',
        createdAt: '2026-01-01T00:00:00.000Z',
        legacyPassword: null,
        migrated: false
      }]
    });
    expect(validateStagingDocument(doc)).toBe(true);
  });

  test.each([
    ['non-object root', null, /Staging document must be an object/],
    ['array root', [], /Staging document must be an object/],
    ['wrong format', validStagingDocument({ format: 'evil' }), /Staging format must be/],
    ['wrong version', validStagingDocument({ version: 2 }), /Staging version must be/],
    ['wrong appVersion', validStagingDocument({ appVersion: 'A2-05' }), /Staging appVersion must be/],
    ['missing stagedAt', validStagingDocument({ stagedAt: '' }), /Staging stagedAt must be/],
    ['source as string', validStagingDocument({ source: 'bad' }), /Staging source must be an object/],
    ['source as array', validStagingDocument({ source: [] }), /Staging source must be an object/],
    ['source.path empty', validStagingDocument({ source: { path: '' } }), /Staging source.path must be/],
    ['source.fingerprint empty', validStagingDocument({ source: { fingerprint: '' } }), /Staging source.fingerprint must be/],
    ['source.userCount negative', validStagingDocument({ source: { userCount: -1 } }), /Staging source.userCount must be/],
    ['source.userCount non-integer', validStagingDocument({ source: { userCount: 1.5 } }), /Staging source.userCount must be/],
    ['source.sessionCount negative', validStagingDocument({ source: { sessionCount: -1 } }), /Staging source.sessionCount must be/],
    ['source.sessionCount non-integer', validStagingDocument({ source: { sessionCount: 1.5 } }), /Staging source.sessionCount must be/]
  ])('rejects %s', (_label, document, pattern) => {
    expect(() => validateStagingDocument(document)).toThrow(pattern);
    expect(() => validateStagingDocument(document)).toThrow(expect.objectContaining({ code: LEGACY_STAGING_TAMPERED_CODE }));
  });

  test.each([
    ['users as object', validStagingDocument({ users: {} }), /Staging users must be an array/],
    ['users length mismatch', validStagingDocument({ users: [], source: { userCount: 1 } }), /Staging users length does not match/],
    ['user is null', validStagingDocument({ users: [null] }), /Staging user.*is malformed/],
    ['user non-object', validStagingDocument({ users: ['bad'] }), /Staging user.*is malformed/],
    ['user missing id', validStagingDocument({ users: [{ username: 'a', migrated: false, legacyPassword: null }] }), /Staging user.*is malformed/],
    ['user missing username', validStagingDocument({ users: [{ id: 'u1', migrated: false, legacyPassword: null }] }), /Staging user.*is malformed/],
    ['user wrong migrated', validStagingDocument({ users: [{ id: 'u1', username: 'a', migrated: true, legacyPassword: null }] }), /Staging user.*is malformed/],
    ['user invalid legacyPassword', validStagingDocument({ users: [{ id: 'u1', username: 'a', migrated: false, legacyPassword: { algorithm: 'bcrypt' } }] }), /Staging user.*is malformed/],
    ['sessions non-empty', validStagingDocument({ sessions: [{ id: 's1' }] }), /Staging sessions must be an empty array/],
    ['sessions non-array', validStagingDocument({ sessions: {} }), /Staging sessions must be an empty array/],
    ['migration as string', validStagingDocument({ migration: 'bad' }), /Staging migration must be an object/],
    ['migration status wrong', validStagingDocument({ migration: { status: 'EVIL', reason: 'x' } }), /Staging migration.status must be/],
    ['migration reason empty', validStagingDocument({ migration: { status: LEGACY_MIGRATION_STATUS_BLOCKED, reason: '' } }), /Staging migration.reason must be/]
  ])('rejects %s', (_label, document, pattern) => {
    expect(() => validateStagingDocument(document)).toThrow(pattern);
    expect(() => validateStagingDocument(document)).toThrow(expect.objectContaining({ code: LEGACY_STAGING_TAMPERED_CODE }));
  });
});

describe('auth-v2-legacy-import tamper detection', () => {
  function expectTamperNoWrite(notesDir, action, pattern) {
    const before = fs.statSync(stagingPath(notesDir)).mtimeMs;
    expect(action).toThrow(pattern);
    expect(action).toThrow(expect.objectContaining({ code: LEGACY_STAGING_TAMPERED_CODE }));
    expect(fs.statSync(stagingPath(notesDir)).mtimeMs).toBe(before);
  }

  function stageAndTamper(notesDir, state, mutate) {
    writeLocalAuth(notesDir, state);
    stageLegacyAuthMigration({ notesDir });
    const staged = JSON.parse(fs.readFileSync(stagingPath(notesDir), 'utf8'));
    mutate(staged);
    fs.writeFileSync(stagingPath(notesDir), JSON.stringify(staged), { mode: 0o600 });
  }

  test('rejects a matching staging file with the wrong format as tamper', () => {
    const notesDir = tempNotesDir();
    const state = { users: [{ id: 'u1', username: 'a', password: { algorithm: 'scrypt', salt: 's', hash: 'h', keylen: 32 } }] };
    const sourceFile = writeLocalAuth(notesDir, state);
    const first = stageLegacyAuthMigration({ notesDir });
    expect(first.status).toBe(LEGACY_MIGRATION_STATUS_STAGED);

    const staged = JSON.parse(fs.readFileSync(stagingPath(notesDir), 'utf8'));
    staged.format = 'evil-format';
    fs.writeFileSync(stagingPath(notesDir), JSON.stringify(staged), { mode: 0o600 });

    expect(() => stageLegacyAuthMigration({ notesDir })).toThrow(/Staging format must be/);
    expect(() => stageLegacyAuthMigration({ notesDir })).toThrow(expect.objectContaining({ code: LEGACY_STAGING_TAMPERED_CODE }));
  });

  test('rejects a matching staging file with wrong migration status as tamper', () => {
    const notesDir = tempNotesDir();
    const state = { users: [{ id: 'u1', username: 'a', password: { algorithm: 'scrypt', salt: 's', hash: 'h', keylen: 32 } }] };
    writeLocalAuth(notesDir, state);
    stageLegacyAuthMigration({ notesDir });

    const staged = JSON.parse(fs.readFileSync(stagingPath(notesDir), 'utf8'));
    staged.migration.status = 'AUTH_V2_LEGACY_MIGRATION_STAGED';
    fs.writeFileSync(stagingPath(notesDir), JSON.stringify(staged), { mode: 0o600 });

    expect(() => stageLegacyAuthMigration({ notesDir })).toThrow(/Staging migration.status must be/);
    expect(() => stageLegacyAuthMigration({ notesDir })).toThrow(expect.objectContaining({ code: LEGACY_STAGING_TAMPERED_CODE }));
  });

  test('rejects a matching staging file with non-empty sessions as tamper', () => {
    const notesDir = tempNotesDir();
    const state = { users: [{ id: 'u1', username: 'a', password: { algorithm: 'scrypt', salt: 's', hash: 'h', keylen: 32 } }] };
    writeLocalAuth(notesDir, state);
    stageLegacyAuthMigration({ notesDir });

    const staged = JSON.parse(fs.readFileSync(stagingPath(notesDir), 'utf8'));
    staged.sessions = [{ id: 's1' }];
    fs.writeFileSync(stagingPath(notesDir), JSON.stringify(staged), { mode: 0o600 });

    expect(() => stageLegacyAuthMigration({ notesDir })).toThrow(/Staging sessions must be an empty array/);
    expect(() => stageLegacyAuthMigration({ notesDir })).toThrow(expect.objectContaining({ code: LEGACY_STAGING_TAMPERED_CODE }));
  });

  test('rejects a matching staging file with a malformed user envelope as tamper', () => {
    const notesDir = tempNotesDir();
    const state = { users: [{ id: 'u1', username: 'a', password: { algorithm: 'scrypt', salt: 's', hash: 'h', keylen: 32 } }] };
    writeLocalAuth(notesDir, state);
    stageLegacyAuthMigration({ notesDir });

    const staged = JSON.parse(fs.readFileSync(stagingPath(notesDir), 'utf8'));
    staged.users[0].legacyPassword = { algorithm: 'bcrypt' };
    fs.writeFileSync(stagingPath(notesDir), JSON.stringify(staged), { mode: 0o600 });

    expect(() => stageLegacyAuthMigration({ notesDir })).toThrow(/Staging user.*is malformed/);
    expect(() => stageLegacyAuthMigration({ notesDir })).toThrow(expect.objectContaining({ code: LEGACY_STAGING_TAMPERED_CODE }));
  });

  test('rejects a matching staging file with changed userCount as tamper', () => {
    const notesDir = tempNotesDir();
    const state = { users: [{ id: 'u1', username: 'a', password: { algorithm: 'scrypt', salt: 's', hash: 'h', keylen: 32 } }] };
    writeLocalAuth(notesDir, state);
    stageLegacyAuthMigration({ notesDir });

    const staged = JSON.parse(fs.readFileSync(stagingPath(notesDir), 'utf8'));
    staged.source.userCount = 2;
    fs.writeFileSync(stagingPath(notesDir), JSON.stringify(staged), { mode: 0o600 });

    expect(() => stageLegacyAuthMigration({ notesDir })).toThrow(/Staging users length does not match/);
    expect(() => stageLegacyAuthMigration({ notesDir })).toThrow(expect.objectContaining({ code: LEGACY_STAGING_TAMPERED_CODE }));
  });

  test('rejects a matching staging file with a changed user role as tamper and does not rewrite', () => {
    const notesDir = tempNotesDir();
    const state = { users: [{ id: 'u1', username: 'a', role: 'admin', password: { algorithm: 'scrypt', salt: 's', hash: 'h', keylen: 32 } }] };
    stageAndTamper(notesDir, state, (staged) => { staged.users[0].role = 'keeper'; });
    expectTamperNoWrite(notesDir, () => stageLegacyAuthMigration({ notesDir }), /Staging document content does not match/);
  });

  test('rejects a matching staging file with a changed user email as tamper and does not rewrite', () => {
    const notesDir = tempNotesDir();
    const state = { users: [{ id: 'u1', username: 'a', email: 'a@example.com', password: { algorithm: 'scrypt', salt: 's', hash: 'h', keylen: 32 } }] };
    stageAndTamper(notesDir, state, (staged) => { staged.users[0].email = 'tampered@example.com'; });
    expectTamperNoWrite(notesDir, () => stageLegacyAuthMigration({ notesDir }), /Staging document content does not match/);
  });

  test('rejects a matching staging file with a changed password envelope as tamper and does not rewrite', () => {
    const notesDir = tempNotesDir();
    const state = { users: [{ id: 'u1', username: 'a', password: { algorithm: 'scrypt', salt: 's', hash: 'h', keylen: 32 } }] };
    stageAndTamper(notesDir, state, (staged) => { staged.users[0].legacyPassword.hash = 'tampered'; });
    expectTamperNoWrite(notesDir, () => stageLegacyAuthMigration({ notesDir }), /Staging document content does not match/);
  });

  test('rejects a matching staging file with a changed source path as tamper and does not rewrite', () => {
    const notesDir = tempNotesDir();
    const state = { users: [{ id: 'u1', username: 'a', password: { algorithm: 'scrypt', salt: 's', hash: 'h', keylen: 32 } }] };
    stageAndTamper(notesDir, state, (staged) => { staged.source.path = '/evil/local-auth.json'; });
    expectTamperNoWrite(notesDir, () => stageLegacyAuthMigration({ notesDir }), /Staging document content does not match/);
  });

  test('rejects a matching staging file with a changed source session count as tamper and does not rewrite', () => {
    const notesDir = tempNotesDir();
    const state = { users: [{ id: 'u1', username: 'a', password: { algorithm: 'scrypt', salt: 's', hash: 'h', keylen: 32 } }], sessions: [{ id: 's1', tokenHash: 'abc', userId: 'u1' }] };
    stageAndTamper(notesDir, state, (staged) => { staged.source.sessionCount = 99; });
    expectTamperNoWrite(notesDir, () => stageLegacyAuthMigration({ notesDir }), /Staging document content does not match/);
  });

  test('rejects a matching staging file with a changed migration reason as tamper and does not rewrite', () => {
    const notesDir = tempNotesDir();
    const state = { users: [{ id: 'u1', username: 'a', password: { algorithm: 'scrypt', salt: 's', hash: 'h', keylen: 32 } }] };
    stageAndTamper(notesDir, state, (staged) => { staged.migration.reason = 'shape-valid but wrong reason'; });
    expectTamperNoWrite(notesDir, () => stageLegacyAuthMigration({ notesDir }), /Staging document content does not match/);
  });

  test('rejects a matching staging file with a changed appVersion as tamper and does not rewrite', () => {
    const notesDir = tempNotesDir();
    const state = { users: [{ id: 'u1', username: 'a', password: { algorithm: 'scrypt', salt: 's', hash: 'h', keylen: 32 } }] };
    stageAndTamper(notesDir, state, (staged) => { staged.appVersion = 'A2-07'; });
    expectTamperNoWrite(notesDir, () => stageLegacyAuthMigration({ notesDir }), /Staging appVersion must be/);
  });

  test('rejects a matching staging file with a changed version as tamper and does not rewrite', () => {
    const notesDir = tempNotesDir();
    const state = { users: [{ id: 'u1', username: 'a', password: { algorithm: 'scrypt', salt: 's', hash: 'h', keylen: 32 } }] };
    stageAndTamper(notesDir, state, (staged) => { staged.version = 2; });
    expectTamperNoWrite(notesDir, () => stageLegacyAuthMigration({ notesDir }), /Staging version must be/);
  });

  test('rejects a matching staging file with reordered users as tamper and does not rewrite', () => {
    const notesDir = tempNotesDir();
    const state = {
      users: [
        { id: 'u1', username: 'a', password: { algorithm: 'scrypt', salt: 's', hash: 'h', keylen: 32 } },
        { id: 'u2', username: 'b', password: { algorithm: 'scrypt', salt: 's', hash: 'h', keylen: 32 } }
      ]
    };
    stageAndTamper(notesDir, state, (staged) => { staged.users.reverse(); });
    expectTamperNoWrite(notesDir, () => stageLegacyAuthMigration({ notesDir }), /Staging document content does not match/);
  });

  test('isStagingContentConsistent ignores stagedAt but compares every other field', () => {
    const expected = buildStagingPayload('/notes/auth/local-auth.json', 'fp', {
      users: [{ id: 'u1', username: 'a', password: { algorithm: 'scrypt', salt: 's', hash: 'h', keylen: 32 } }],
      sessions: []
    });
    const existing = JSON.parse(JSON.stringify(expected));
    existing.stagedAt = '2025-01-01T00:00:00.000Z';
    expect(isStagingContentConsistent(existing, expected)).toBe(true);

    existing.users[0].role = 'keeper';
    expect(isStagingContentConsistent(existing, expected)).toBe(false);
  });
});
