'use strict';

const { execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { pathToFileURL } = require('url');
const { trackTempDir, cleanupTempDirs } = require('./temp-dir-cleanup')(fs, { restoreWritable: true });

const modulePath = pathToFileURL(path.resolve(__dirname, '../lib/auth-v2/auth-v2-adapter.mjs')).href;

const VALID_SECRET = '0123456789abcdef0123456789abcdef';
const VALID_BASE_URL = 'http://127.0.0.1:3003';

function tempRoot() {
  const root = trackTempDir(path.join(os.tmpdir(), 'auth-v2-adapter-'));
  fs.mkdirSync(path.join(root, 'auth'), { recursive: true });
  return root;
}

function authStoragePaths(root) {
  return {
    notesDir: path.resolve(root),
    authDir: path.join(root, 'auth'),
    authDbFile: path.join(root, 'auth', 'auth.db')
  };
}

function buildEnv(overrides = {}) {
  const env = {
    ...process.env,
    BETTER_AUTH_TELEMETRY: 'false',
    BETTER_AUTH_SECRET: VALID_SECRET,
    BETTER_AUTH_BASE_URL: VALID_BASE_URL,
    ...overrides
  };
  for (const key of Object.keys(env)) {
    if (env[key] === undefined) {
      delete env[key];
    }
  }
  return env;
}

function runModuleScript(script, options = {}) {
  const notesDir = options.notesDir ? JSON.stringify(options.notesDir) : 'undefined';
  const prelude = options.prelude || '';
  return execFileSync(
    process.execPath,
    ['--input-type=module', '-e', `import fs from 'node:fs';
${prelude}
import { createAuthV2Adapter, AUTH_V2_CONFIG_ERROR_CODE, AUTH_V2_INIT_ERROR_CODE, validateRequiredSchema, resolvePasskeyOptions } from '${modulePath}';
const authStoragePaths = (dir) => ({ notesDir: dir, authDir: dir + '/auth', authDbFile: dir + '/auth/auth.db' });
const notesDir = ${notesDir};
${script}`],
    { encoding: 'utf8', env: buildEnv(options.env), cwd: options.cwd || process.cwd() }
  ).trim();
}



function createAuthV2AdapterScript(notesDir, { captureError = false } = {}) {
  const notesDirLiteral = JSON.stringify(notesDir);
  const errorCapture = captureError ? 'let thrown; try { ' : '';
  const errorEnd = captureError
    ? ' } catch (err) { thrown = err; } console.log(JSON.stringify({ thrown: thrown ? { code: thrown.code || err.name, message: thrown.message } : null }));'
    : '';
  return `
    ${errorCapture}
    const auth = createAuthV2Adapter({ env: process.env, authStoragePaths, notesDir: ${notesDirLiteral} });
    const ctx = await auth.$context;
    console.log(JSON.stringify({ ok: true, tables: ctx.options.database.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(r => r.name) }));
    ${errorEnd}
  `;
}

afterAll(cleanupTempDirs);

describe('auth-v2-adapter ESM module', () => {
  test('close waits for existing initialization, is idempotent, and closes after init failure', () => {
    const root = tempRoot();
    const output = runModuleScript(`
      let resolve;
      let database;
      const initial = new Promise(yes => { resolve = yes; });
      const auth = createAuthV2Adapter({ env: process.env, authStoragePaths, notesDir,
        createAuth: options => { database = options.database; return { $context: initial }; } });
      const closing = auth.close();
      const same = closing === auth.close();
      const openBefore = database.open;
      resolve({});
      let failed = false;
      try { await closing; } catch (_) { failed = true; }
      console.log(JSON.stringify({ same, openBefore, openAfter: database.open, failed }));
    `, { notesDir: root });
    expect(JSON.parse(output)).toEqual({ same: true, openBefore: true, openAfter: false, failed: true });
  });

  test('close succeeds for an initialized adapter and constructor failure releases its database', () => {
    const root = tempRoot();
    const output = runModuleScript(`
      const auth = createAuthV2Adapter({ env: process.env, authStoragePaths, notesDir });
      const ctx = await auth.$context;
      await auth.close(); await auth.close();
      let database, failed = false;
      try { createAuthV2Adapter({ env: process.env, authStoragePaths, notesDir,
        createAuth: options => { database = options.database; throw new Error('constructor'); } }); }
      catch (_) { failed = true; }
      console.log(JSON.stringify({ open: ctx.options.database.open, failed, constructorOpen: database.open }));
    `, { notesDir: root });
    expect(JSON.parse(output)).toEqual({ open: false, failed: true, constructorOpen: false });
  });

  test('exports createAuthV2Adapter as a function', () => {
    const output = runModuleScript('console.log(typeof createAuthV2Adapter);');
    expect(output).toBe('function');
  });

  test('creates a persistent auth database only after secure initialization', () => {
    const root = tempRoot();
    const script = createAuthV2AdapterScript(root);
    const output = runModuleScript(script, { notesDir: root });
    const result = JSON.parse(output);
    expect(result.ok).toBe(true);
    expect(result.tables).toContain('user');
    expect(result.tables).toContain('session');
    expect(result.tables).toContain('account');
    expect(result.tables).toContain('verification');
    expect(result.tables).toContain('passkey');
    expect(fs.existsSync(path.join(root, 'auth', 'auth.db'))).toBe(true);
    const authDirStat = fs.lstatSync(path.join(root, 'auth'));
    expect(authDirStat.isDirectory()).toBe(true);
    expect(authDirStat.isSymbolicLink()).toBe(false);
    expect((authDirStat.mode & 0o777)).toBe(0o700);
    const dbStat = fs.lstatSync(path.join(root, 'auth', 'auth.db'));
    expect(dbStat.isFile()).toBe(true);
    expect(dbStat.isSymbolicLink()).toBe(false);
    expect((dbStat.mode & 0o777)).toBe(0o600);
  });

  test('transactionally deletes Local Auth bridge sessions and passkeys while retaining identity rows', () => {
    const root = tempRoot();
    const script = `
      const auth = createAuthV2Adapter({ env: process.env, authStoragePaths, notesDir: ${JSON.stringify(root)} });
      await auth.$context;
      const bridgeId = auth.ensurePasskeyBridgeUser({ ownerId: 'owner-cleanup', ownerName: 'Cleanup owner' });
      const Database = (await import('better-sqlite3')).default;
      const db = new Database(${JSON.stringify(path.join(root, 'auth', 'auth.db'))});
      const now = Date.now();
      db.prepare('INSERT INTO session (id,expiresAt,token,createdAt,updatedAt,userId) VALUES (?,?,?,?,?,?)').run('session-cleanup', now + 60000, 'token-cleanup', now, now, bridgeId);
      db.prepare('INSERT INTO passkey (id,name,publicKey,userId,credentialID,counter,deviceType,backedUp,transports,createdAt) VALUES (?,?,?,?,?,?,?,?,?,?)').run('passkey-cleanup', 'Key', 'public', bridgeId, 'credential-cleanup', 0, 'singleDevice', 0, 'internal', now);
      await auth.deleteSessionsAndPasskeysForLocalUser('owner-cleanup');
      await auth.deleteSessionsAndPasskeysForLocalUser('owner-cleanup');
      console.log(JSON.stringify({
        sessions: db.prepare('SELECT COUNT(*) count FROM session WHERE userId=?').get(bridgeId).count,
        passkeys: db.prepare('SELECT COUNT(*) count FROM passkey WHERE userId=?').get(bridgeId).count,
        users: db.prepare('SELECT COUNT(*) count FROM user WHERE id=?').get(bridgeId).count
      }));
    `;
    expect(JSON.parse(runModuleScript(script, { notesDir: root }))).toEqual({ sessions: 0, passkeys: 0, users: 1 });
  });

  test('rejects a symlinked auth directory', () => {
    const root = trackTempDir(path.join(os.tmpdir(), 'auth-v2-adapter-symlink-'));
    const realDir = path.join(root, 'real');
    const authDir = path.join(root, 'notes', 'auth');
    fs.mkdirSync(realDir, { recursive: true });
    fs.mkdirSync(path.dirname(authDir), { recursive: true });
    fs.symlinkSync(realDir, authDir);
    const script = createAuthV2AdapterScript(path.join(root, 'notes'), { captureError: true });
    const output = runModuleScript(script, { notesDir: path.join(root, 'notes') });
    const result = JSON.parse(output);
    expect(result.thrown).toBeTruthy();
    expect(result.thrown.code).toBe('AUTH_V2_INIT_FAILED');
    expect(result.thrown.message).toMatch(/symbolic link/i);
  });

  test('rejects a symlinked database file', () => {
    const root = trackTempDir(path.join(os.tmpdir(), 'auth-v2-adapter-db-symlink-'));
    const notesDir = path.join(root, 'notes');
    const authDir = path.join(notesDir, 'auth');
    const realDb = path.join(root, 'real.db');
    fs.writeFileSync(realDb, '');
    fs.mkdirSync(authDir, { recursive: true });
    fs.symlinkSync(realDb, path.join(authDir, 'auth.db'));
    const script = createAuthV2AdapterScript(notesDir, { captureError: true });
    const output = runModuleScript(script, { notesDir });
    const result = JSON.parse(output);
    expect(result.thrown).toBeTruthy();
    expect(result.thrown.code).toBe('AUTH_V2_INIT_FAILED');
    expect(result.thrown.message).toMatch(/symbolic link/i);
  });

  test('rejects a non-regular database path', () => {
    const root = trackTempDir(path.join(os.tmpdir(), 'auth-v2-adapter-db-dir-'));
    const notesDir = path.join(root, 'notes');
    const authDir = path.join(notesDir, 'auth');
    fs.mkdirSync(authDir, { recursive: true });
    fs.mkdirSync(path.join(authDir, 'auth.db'), { recursive: true });
    const script = createAuthV2AdapterScript(notesDir, { captureError: true });
    const output = runModuleScript(script, { notesDir });
    const result = JSON.parse(output);
    expect(result.thrown).toBeTruthy();
    expect(result.thrown.code).toBe('AUTH_V2_INIT_FAILED');
    expect(result.thrown.message).toMatch(/not a regular file/i);
  });

  test('idempotent safe init/restart reuses existing database', () => {
    const root = tempRoot();
    const script = createAuthV2AdapterScript(root);
    runModuleScript(script, { notesDir: root });
    const firstStat = fs.lstatSync(path.join(root, 'auth', 'auth.db'));
    runModuleScript(script, { notesDir: root });
    const secondStat = fs.lstatSync(path.join(root, 'auth', 'auth.db'));
    expect(firstStat.ino).toBe(secondStat.ino);
    expect(fs.existsSync(path.join(root, 'auth', 'auth.db'))).toBe(true);
  });

  test('forces telemetry off even when a hostile env value is present', () => {
    const root = tempRoot();
    const script = `
      const auth = createAuthV2Adapter({ env: process.env, authStoragePaths, notesDir: ${JSON.stringify(root)} });
      console.log(JSON.stringify({ env: process.env.BETTER_AUTH_TELEMETRY, enabled: auth.options.telemetry.enabled }));
    `;
    const output = runModuleScript(script, { notesDir: root, env: { BETTER_AUTH_TELEMETRY: '1' } });
    const result = JSON.parse(output);
    expect(result.env).toBe('false');
    expect(result.enabled).toBe(false);
  });

  test('throws sanitized config error when authStoragePaths is missing', () => {
    const root = tempRoot();
    const script = `
      let thrown;
      try {
        createAuthV2Adapter({ env: process.env, notesDir: ${JSON.stringify(root)} });
      } catch (err) {
        thrown = err;
      }
      console.log(JSON.stringify({ code: thrown?.code, message: thrown?.message }));
    `;
    const output = runModuleScript(script, { notesDir: root, env: {} });
    const result = JSON.parse(output);
    expect(result.code).toBe('AUTH_V2_CONFIG_INVALID');
    expect(result.message).toMatch(/authStoragePaths is required/i);
  });

  test('throws sanitized config error when notesDir is missing', () => {
    const script = `
      let thrown;
      try {
        createAuthV2Adapter({ env: process.env, authStoragePaths });
      } catch (err) {
        thrown = err;
      }
      console.log(JSON.stringify({ code: thrown?.code, message: thrown?.message }));
    `;
    const output = runModuleScript(script);
    const result = JSON.parse(output);
    expect(result.code).toBe('AUTH_V2_CONFIG_INVALID');
    expect(result.message).toMatch(/NOTES_DIR is required/i);
  });

  test('throws sanitized config error when BETTER_AUTH_SECRET is missing', () => {
    let thrown;
    try {
      runModuleScript('createAuthV2Adapter({ env: process.env, authStoragePaths, notesDir: "/tmp/notes" });', {
        env: { BETTER_AUTH_SECRET: undefined }
      });
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeDefined();
    const output = `${thrown.stdout || ''}\n${thrown.stderr || ''}`;
    expect(output).toContain('AUTH_V2_CONFIG_INVALID');
    expect(output).not.toContain(VALID_SECRET);
    expect(thrown.status).not.toBe(0);
  });

  test('throws sanitized config error when BETTER_AUTH_SECRET is too short', () => {
    const shortSecret = 'tooshort123';
    let thrown;
    try {
      runModuleScript('createAuthV2Adapter({ env: process.env, authStoragePaths, notesDir: "/tmp/notes" });', {
        env: { BETTER_AUTH_SECRET: shortSecret },
      });
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeDefined();
    const output = `${thrown.stdout || ''}\n${thrown.stderr || ''}`;
    expect(output).toContain('AUTH_V2_CONFIG_INVALID');
    expect(output).not.toContain(shortSecret);
    expect(thrown.status).not.toBe(0);
  });

  test('throws sanitized config error when BETTER_AUTH_BASE_URL is missing', () => {
    let thrown;
    try {
      runModuleScript('createAuthV2Adapter({ env: process.env, authStoragePaths, notesDir: "/tmp/notes" });', {
        env: { BETTER_AUTH_BASE_URL: undefined },
      });
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeDefined();
    const output = `${thrown.stdout || ''}\n${thrown.stderr || ''}`;
    expect(output).toContain('AUTH_V2_CONFIG_INVALID');
    expect(output).not.toContain(VALID_SECRET);
    expect(thrown.status).not.toBe(0);
  });

  test('throws sanitized config error when BETTER_AUTH_BASE_URL is invalid', () => {
    let thrown;
    try {
      runModuleScript('createAuthV2Adapter({ env: process.env, authStoragePaths, notesDir: "/tmp/notes" });', {
        env: { BETTER_AUTH_BASE_URL: 'not a url' },
      });
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeDefined();
    const output = `${thrown.stdout || ''}\n${thrown.stderr || ''}`;
    expect(output).toContain('AUTH_V2_CONFIG_INVALID');
    expect(thrown.status).not.toBe(0);
  });

  test('throws sanitized config error when BETTER_AUTH_BASE_URL uses a javascript: scheme', () => {
    const badUrl = 'javascript:alert(1)';
    let thrown;
    try {
      runModuleScript('createAuthV2Adapter({ env: process.env, authStoragePaths, notesDir: "/tmp/notes" });', {
        env: { BETTER_AUTH_BASE_URL: badUrl },
      });
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeDefined();
    const output = `${thrown.stdout || ''}\n${thrown.stderr || ''}`;
    expect(output).toContain('AUTH_V2_CONFIG_INVALID');
    expect(output).not.toContain(badUrl);
    expect(output).not.toContain(VALID_SECRET);
    expect(thrown.status).not.toBe(0);
  });

  test('fails closed with schema error when required tables are missing', () => {
    const root = trackTempDir(path.join(os.tmpdir(), 'auth-v2-adapter-schema-'));
    const dbPath = path.join(root, 'auth.db');
    const script = `
      import Database from 'better-sqlite3';
      const db = new Database(${JSON.stringify(dbPath)});
      db.prepare("CREATE TABLE session (id TEXT)").run();
      let thrown;
      try {
        validateRequiredSchema(db);
      } catch (err) {
        thrown = err;
      }
      console.log(JSON.stringify({ code: thrown?.code, message: thrown?.message }));
    `;
    const output = runModuleScript(script, { notesDir: root });
    const result = JSON.parse(output);
    expect(result.code).toBe('AUTH_V2_SCHEMA_INVALID');
    expect(result.message).toMatch(/missing required tables/i);
  });

  const fullUserTable = 'CREATE TABLE user (id TEXT NOT NULL PRIMARY KEY, name TEXT NOT NULL, email TEXT NOT NULL, emailVerified INTEGER NOT NULL, image TEXT, createdAt date NOT NULL, updatedAt date NOT NULL)';
  const fullSessionTable = 'CREATE TABLE session (id TEXT NOT NULL PRIMARY KEY, expiresAt date NOT NULL, token TEXT NOT NULL UNIQUE, createdAt date NOT NULL, updatedAt date NOT NULL, ipAddress TEXT, userAgent TEXT, userId TEXT NOT NULL)';
  const fullAccountTable = 'CREATE TABLE account (id TEXT NOT NULL PRIMARY KEY, accountId TEXT NOT NULL, providerId TEXT NOT NULL, userId TEXT NOT NULL, accessToken TEXT, refreshToken TEXT, idToken TEXT, accessTokenExpiresAt date, refreshTokenExpiresAt date, scope TEXT, password TEXT, createdAt date NOT NULL, updatedAt date NOT NULL)';
  const fullVerificationTable = 'CREATE TABLE verification (id TEXT NOT NULL PRIMARY KEY, identifier TEXT NOT NULL, value TEXT NOT NULL, expiresAt date NOT NULL, createdAt date NOT NULL, updatedAt date NOT NULL)';

  // A fully-valid passkey table (+ its indexes) so the per-table schema tests below reach their
  // intended base-table failure instead of short-circuiting on a missing passkey table.
  const fullPasskeyTable = 'CREATE TABLE passkey (id TEXT NOT NULL PRIMARY KEY, name TEXT, publicKey TEXT NOT NULL, userId TEXT NOT NULL, credentialID TEXT NOT NULL, counter INTEGER NOT NULL, deviceType TEXT NOT NULL, backedUp INTEGER NOT NULL, transports TEXT, createdAt date, aaguid TEXT, FOREIGN KEY (userId) REFERENCES user(id) ON DELETE CASCADE)';
  const passkeyFixture = `db.prepare(${JSON.stringify(fullPasskeyTable)}).run();
      db.prepare("CREATE INDEX passkey_credentialID_idx ON passkey(credentialID)").run();
      db.prepare("CREATE INDEX passkey_userId_idx ON passkey(userId)").run();`;

  test('fails closed with schema error when a required column is missing', () => {
    const root = trackTempDir(path.join(os.tmpdir(), 'auth-v2-adapter-schema-col-'));
    const script = `
      import Database from 'better-sqlite3';
      const db = new Database(${JSON.stringify(path.join(root, 'auth.db'))});
      db.prepare("CREATE TABLE user (id TEXT NOT NULL PRIMARY KEY, name TEXT NOT NULL, email TEXT NOT NULL)").run();
      db.prepare("${fullSessionTable}").run();
      db.prepare("${fullAccountTable}").run();
      db.prepare("${fullVerificationTable}").run();
      ${passkeyFixture}
      let thrown;
      try { validateRequiredSchema(db); } catch (err) { thrown = err; }
      console.log(JSON.stringify({ code: thrown?.code, message: thrown?.message }));
    `;
    const output = runModuleScript(script, { notesDir: root });
    const result = JSON.parse(output);
    expect(result.code).toBe('AUTH_V2_SCHEMA_INVALID');
    expect(result.message).toMatch(/user missing column/i);
  });

  test('fails closed with schema error when a column has the wrong type', () => {
    const root = trackTempDir(path.join(os.tmpdir(), 'auth-v2-adapter-schema-type-'));
    const script = `
      import Database from 'better-sqlite3';
      const db = new Database(${JSON.stringify(path.join(root, 'auth.db'))});
      db.prepare("CREATE TABLE user (id TEXT NOT NULL PRIMARY KEY, name TEXT NOT NULL, email TEXT NOT NULL, emailVerified TEXT NOT NULL, image TEXT, createdAt date NOT NULL, updatedAt date NOT NULL)").run();
      db.prepare("${fullSessionTable}").run();
      db.prepare("${fullAccountTable}").run();
      db.prepare("${fullVerificationTable}").run();
      ${passkeyFixture}
      let thrown;
      try { validateRequiredSchema(db); } catch (err) { thrown = err; }
      console.log(JSON.stringify({ code: thrown?.code, message: thrown?.message }));
    `;
    const output = runModuleScript(script, { notesDir: root });
    const result = JSON.parse(output);
    expect(result.code).toBe('AUTH_V2_SCHEMA_INVALID');
    expect(result.message).toMatch(/column emailVerified has wrong type/i);
  });

  test('fails closed with schema error when a NOT NULL column is nullable', () => {
    const root = trackTempDir(path.join(os.tmpdir(), 'auth-v2-adapter-schema-null-'));
    const script = `
      import Database from 'better-sqlite3';
      const db = new Database(${JSON.stringify(path.join(root, 'auth.db'))});
      db.prepare("CREATE TABLE user (id TEXT NOT NULL PRIMARY KEY, name TEXT, email TEXT NOT NULL, emailVerified INTEGER NOT NULL, image TEXT, createdAt date NOT NULL, updatedAt date NOT NULL)").run();
      db.prepare("${fullSessionTable}").run();
      db.prepare("${fullAccountTable}").run();
      db.prepare("${fullVerificationTable}").run();
      ${passkeyFixture}
      let thrown;
      try { validateRequiredSchema(db); } catch (err) { thrown = err; }
      console.log(JSON.stringify({ code: thrown?.code, message: thrown?.message }));
    `;
    const output = runModuleScript(script, { notesDir: root });
    const result = JSON.parse(output);
    expect(result.code).toBe('AUTH_V2_SCHEMA_INVALID');
    expect(result.message).toMatch(/name must be NOT NULL/i);
  });

  test('fails closed with schema error when a primary key is missing', () => {
    const root = trackTempDir(path.join(os.tmpdir(), 'auth-v2-adapter-schema-pk-'));
    const script = `
      import Database from 'better-sqlite3';
      const db = new Database(${JSON.stringify(path.join(root, 'auth.db'))});
      db.prepare("CREATE TABLE user (id TEXT NOT NULL, name TEXT NOT NULL, email TEXT NOT NULL, emailVerified INTEGER NOT NULL, image TEXT, createdAt date NOT NULL, updatedAt date NOT NULL)").run();
      db.prepare("${fullSessionTable}").run();
      db.prepare("${fullAccountTable}").run();
      db.prepare("${fullVerificationTable}").run();
      ${passkeyFixture}
      let thrown;
      try { validateRequiredSchema(db); } catch (err) { thrown = err; }
      console.log(JSON.stringify({ code: thrown?.code, message: thrown?.message }));
    `;
    const output = runModuleScript(script, { notesDir: root });
    const result = JSON.parse(output);
    expect(result.code).toBe('AUTH_V2_SCHEMA_INVALID');
    expect(result.message).toMatch(/id must be PRIMARY KEY/i);
  });

  test('fails closed with schema error when a unique constraint is missing', () => {
    const root = trackTempDir(path.join(os.tmpdir(), 'auth-v2-adapter-schema-unique-'));
    const script = `
      import Database from 'better-sqlite3';
      const db = new Database(${JSON.stringify(path.join(root, 'auth.db'))});
      db.prepare("${fullUserTable}").run();
      db.prepare("${fullSessionTable}").run();
      db.prepare("${fullAccountTable}").run();
      db.prepare("${fullVerificationTable}").run();
      ${passkeyFixture}
      let thrown;
      try { validateRequiredSchema(db); } catch (err) { thrown = err; }
      console.log(JSON.stringify({ code: thrown?.code, message: thrown?.message }));
    `;
    const output = runModuleScript(script, { notesDir: root });
    const result = JSON.parse(output);
    expect(result.code).toBe('AUTH_V2_SCHEMA_INVALID');
    expect(result.message).toMatch(/user missing unique constraint/i);
  });

  test('fails closed with schema error when a required index is missing', () => {
    const root = trackTempDir(path.join(os.tmpdir(), 'auth-v2-adapter-schema-idx-'));
    const script = `
      import Database from 'better-sqlite3';
      const db = new Database(${JSON.stringify(path.join(root, 'auth.db'))});
      db.prepare("CREATE TABLE user (id TEXT NOT NULL PRIMARY KEY, name TEXT NOT NULL, email TEXT NOT NULL UNIQUE, emailVerified INTEGER NOT NULL, image TEXT, createdAt date NOT NULL, updatedAt date NOT NULL)").run();
      db.prepare("CREATE TABLE session (id TEXT NOT NULL PRIMARY KEY, expiresAt date NOT NULL, token TEXT NOT NULL UNIQUE, createdAt date NOT NULL, updatedAt date NOT NULL, ipAddress TEXT, userAgent TEXT, userId TEXT NOT NULL, FOREIGN KEY (userId) REFERENCES user(id) ON DELETE CASCADE)").run();
      db.prepare("CREATE INDEX session_userId_idx ON session(userId)").run();
      db.prepare("${fullAccountTable}").run();
      db.prepare("${fullVerificationTable}").run();
      db.prepare("CREATE INDEX verification_identifier_idx ON verification(identifier)").run();
      ${passkeyFixture}
      let thrown;
      try { validateRequiredSchema(db); } catch (err) { thrown = err; }
      console.log(JSON.stringify({ code: thrown?.code, message: thrown?.message }));
    `;
    const output = runModuleScript(script, { notesDir: root });
    const result = JSON.parse(output);
    expect(result.code).toBe('AUTH_V2_SCHEMA_INVALID');
    expect(result.message).toMatch(/account missing index/i);
  });

  test('fails closed with schema error when a foreign key is missing', () => {
    const root = trackTempDir(path.join(os.tmpdir(), 'auth-v2-adapter-schema-fk-'));
    const script = `
      import Database from 'better-sqlite3';
      const db = new Database(${JSON.stringify(path.join(root, 'auth.db'))});
      db.prepare("CREATE TABLE user (id TEXT NOT NULL PRIMARY KEY, name TEXT NOT NULL, email TEXT NOT NULL UNIQUE, emailVerified INTEGER NOT NULL, image TEXT, createdAt date NOT NULL, updatedAt date NOT NULL)").run();
      db.prepare("${fullSessionTable}").run();
      db.prepare("CREATE INDEX session_userId_idx ON session(userId)").run();
      db.prepare("${fullAccountTable}").run();
      db.prepare("CREATE INDEX account_userId_idx ON account(userId)").run();
      db.prepare("${fullVerificationTable}").run();
      db.prepare("CREATE INDEX verification_identifier_idx ON verification(identifier)").run();
      ${passkeyFixture}
      let thrown;
      try { validateRequiredSchema(db); } catch (err) { thrown = err; }
      console.log(JSON.stringify({ code: thrown?.code, message: thrown?.message }));
    `;
    const output = runModuleScript(script, { notesDir: root });
    const result = JSON.parse(output);
    expect(result.code).toBe('AUTH_V2_SCHEMA_INVALID');
    expect(result.message).toMatch(/session missing foreign key/i);
  });

  test('fails closed with schema error when the passkey table is missing its foreign key', () => {
    const root = trackTempDir(path.join(os.tmpdir(), 'auth-v2-adapter-schema-passkey-fk-'));
    const passkeyNoFk = 'CREATE TABLE passkey (id TEXT NOT NULL PRIMARY KEY, name TEXT, publicKey TEXT NOT NULL, userId TEXT NOT NULL, credentialID TEXT NOT NULL, counter INTEGER NOT NULL, deviceType TEXT NOT NULL, backedUp INTEGER NOT NULL, transports TEXT, createdAt date, aaguid TEXT)';
    const accountWithFk = 'CREATE TABLE account (id TEXT NOT NULL PRIMARY KEY, accountId TEXT NOT NULL, providerId TEXT NOT NULL, userId TEXT NOT NULL, accessToken TEXT, refreshToken TEXT, idToken TEXT, accessTokenExpiresAt date, refreshTokenExpiresAt date, scope TEXT, password TEXT, createdAt date NOT NULL, updatedAt date NOT NULL, FOREIGN KEY (userId) REFERENCES user(id) ON DELETE CASCADE)';
    const script = `
      import Database from 'better-sqlite3';
      const db = new Database(${JSON.stringify(path.join(root, 'auth.db'))});
      db.prepare("CREATE TABLE user (id TEXT NOT NULL PRIMARY KEY, name TEXT NOT NULL, email TEXT NOT NULL UNIQUE, emailVerified INTEGER NOT NULL, image TEXT, createdAt date NOT NULL, updatedAt date NOT NULL)").run();
      db.prepare("CREATE TABLE session (id TEXT NOT NULL PRIMARY KEY, expiresAt date NOT NULL, token TEXT NOT NULL UNIQUE, createdAt date NOT NULL, updatedAt date NOT NULL, ipAddress TEXT, userAgent TEXT, userId TEXT NOT NULL, FOREIGN KEY (userId) REFERENCES user(id) ON DELETE CASCADE)").run();
      db.prepare("CREATE INDEX session_userId_idx ON session(userId)").run();
      db.prepare(${JSON.stringify(accountWithFk)}).run();
      db.prepare("CREATE INDEX account_userId_idx ON account(userId)").run();
      db.prepare("${fullVerificationTable}").run();
      db.prepare("CREATE INDEX verification_identifier_idx ON verification(identifier)").run();
      db.prepare(${JSON.stringify(passkeyNoFk)}).run();
      db.prepare("CREATE INDEX passkey_credentialID_idx ON passkey(credentialID)").run();
      db.prepare("CREATE INDEX passkey_userId_idx ON passkey(userId)").run();
      let thrown;
      try { validateRequiredSchema(db); } catch (err) { thrown = err; }
      console.log(JSON.stringify({ code: thrown?.code, message: thrown?.message }));
    `;
    const result = JSON.parse(runModuleScript(script, { notesDir: root }));
    expect(result.code).toBe('AUTH_V2_SCHEMA_INVALID');
    expect(result.message).toMatch(/passkey missing foreign key/i);
  });

  describe('resolvePasskeyOptions', () => {
    test('derives rpID and origin from explicit trusted config', () => {
      const script = `
        const opts = resolvePasskeyOptions(
          { AUTH_RP_ID: 'terrarium.example.com', AUTH_ALLOWED_ORIGINS: 'https://terrarium.example.com, https://alt.example.com' },
          'https://ignored-fallback.example.com'
        );
        console.log(JSON.stringify(opts));
      `;
      const opts = JSON.parse(runModuleScript(script));
      expect(opts).toEqual({
        rpID: 'terrarium.example.com',
        rpName: 'Gaia Terrarium Tracker',
        origin: ['https://terrarium.example.com', 'https://alt.example.com']
      });
    });

    test('falls back to the validated base URL host/origin when no explicit config is set', () => {
      const script = `
        console.log(JSON.stringify(resolvePasskeyOptions({}, 'https://fallback.example.com:8443')));
      `;
      const opts = JSON.parse(runModuleScript(script));
      expect(opts).toEqual({
        rpID: 'fallback.example.com',
        rpName: 'Gaia Terrarium Tracker',
        origin: 'https://fallback.example.com:8443'
      });
    });

    test('ignores blank rpID and empty allowed-origins entries, falling back safely', () => {
      const script = `
        console.log(JSON.stringify(resolvePasskeyOptions({ AUTH_RP_ID: '   ', AUTH_ALLOWED_ORIGINS: ' , ,' }, 'http://localhost:3003')));
      `;
      const opts = JSON.parse(runModuleScript(script));
      expect(opts).toEqual({ rpID: 'localhost', rpName: 'Gaia Terrarium Tracker', origin: 'http://localhost:3003' });
    });
  });

  test('fails closed when auth database chmod is denied', () => {
    const root = tempRoot();
    const script = `
      const realFs = fs;
      const mockFs = new Proxy(realFs, {
        get(target, prop) {
          if (prop === 'chmodSync') {
            return (filePath, mode) => {
              if (String(filePath).endsWith('/auth.db')) {
                const err = new Error('chmod denied');
                err.code = 'EPERM';
                throw err;
              }
              return target.chmodSync(filePath, mode);
            };
          }
          return target[prop];
        }
      });
      let thrown;
      try {
        createAuthV2Adapter({ env: process.env, authStoragePaths, notesDir: ${JSON.stringify(root)}, fs: mockFs });
      } catch (err) { thrown = err; }
      console.log(JSON.stringify({ code: thrown?.code, message: thrown?.message }));
    `;
    const output = runModuleScript(script, { notesDir: root });
    const result = JSON.parse(output);
    expect(result.code).toBe('AUTH_V2_INIT_FAILED');
    expect(result.message).toMatch(/chmod failed/i);
  });

  test('fails closed when auth database mode is not exactly 0600 after chmod', () => {
    const root = tempRoot();
    const script = `
      const realFs = fs;
      const mockFs = new Proxy(realFs, {
        get(target, prop) {
          if (prop === 'chmodSync') {
            return (filePath, mode) => {
              if (String(filePath).endsWith('/auth.db')) {
                return target.chmodSync(filePath, 0o644);
              }
              return target.chmodSync(filePath, mode);
            };
          }
          return target[prop];
        }
      });
      let thrown;
      try {
        createAuthV2Adapter({ env: process.env, authStoragePaths, notesDir: ${JSON.stringify(root)}, fs: mockFs });
      } catch (err) { thrown = err; }
      console.log(JSON.stringify({ code: thrown?.code, message: thrown?.message }));
    `;
    const output = runModuleScript(script, { notesDir: root });
    const result = JSON.parse(output);
    expect(result.code).toBe('AUTH_V2_INIT_FAILED');
    expect(result.message).toMatch(/mode is 0644 but required 0600/i);
  });

  test('fails closed when auth directory chmod is denied', () => {
    const root = trackTempDir(path.join(os.tmpdir(), 'auth-v2-adapter-dir-chmod-'));
    fs.mkdirSync(path.join(root, 'auth'), { recursive: true });
    const script = `
      const realFs = fs;
      const mockFs = new Proxy(realFs, {
        get(target, prop) {
          if (prop === 'chmodSync') {
            return (filePath, mode) => {
              if (String(filePath).endsWith('/auth')) {
                const err = new Error('chmod denied');
                err.code = 'EPERM';
                throw err;
              }
              return target.chmodSync(filePath, mode);
            };
          }
          return target[prop];
        }
      });
      let thrown;
      try {
        createAuthV2Adapter({ env: process.env, authStoragePaths, notesDir: ${JSON.stringify(root)}, fs: mockFs });
      } catch (err) { thrown = err; }
      console.log(JSON.stringify({ code: thrown?.code, message: thrown?.message }));
    `;
    const output = runModuleScript(script, { notesDir: root });
    const result = JSON.parse(output);
    expect(result.code).toBe('AUTH_V2_INIT_FAILED');
    expect(result.message).toMatch(/Auth directory chmod failed/i);
  });

  test('fails closed when auth directory mode is not exactly 0700 after chmod', () => {
    const root = trackTempDir(path.join(os.tmpdir(), 'auth-v2-adapter-dir-mode-'));
    fs.mkdirSync(path.join(root, 'auth'), { recursive: true });
    const script = `
      const realFs = fs;
      const mockFs = new Proxy(realFs, {
        get(target, prop) {
          if (prop === 'chmodSync') {
            return (filePath, mode) => {
              if (String(filePath).endsWith('/auth')) {
                return target.chmodSync(filePath, 0o755);
              }
              return target.chmodSync(filePath, mode);
            };
          }
          return target[prop];
        }
      });
      let thrown;
      try {
        createAuthV2Adapter({ env: process.env, authStoragePaths, notesDir: ${JSON.stringify(root)}, fs: mockFs });
      } catch (err) { thrown = err; }
      console.log(JSON.stringify({ code: thrown?.code, message: thrown?.message }));
    `;
    const output = runModuleScript(script, { notesDir: root });
    const result = JSON.parse(output);
    expect(result.code).toBe('AUTH_V2_INIT_FAILED');
    expect(result.message).toMatch(/Auth directory mode is 0755 but required 0700/i);
  });

  test('afterVerification hook enforces userVerified and exact ceremony-origin match', () => {
    const root = tempRoot();
    const script = `
      const auth = createAuthV2Adapter({ env: process.env, authStoragePaths, notesDir: ${JSON.stringify(root)} });
      const passkeyPlugin = auth.options.plugins.find(p => p.options && p.options.authentication);
      const afterVerification = passkeyPlugin.options.authentication.afterVerification;
      const ctx = { headers: new Map([['x-tt-ceremony-origin', 'https://ex.com']]) };

      async function attempt(args) {
        try { await afterVerification(args); return { ok: true }; }
        catch (err) { return { ok: false, status: err.status, message: err.message }; }
      }

      const notVerified = await attempt({ ctx, verification: { authenticationInfo: { userVerified: false, origin: 'https://ex.com' } } });
      const originMissing = await attempt({ ctx: { headers: new Map() }, verification: { authenticationInfo: { userVerified: true, origin: 'https://ex.com' } } });
      const originMismatch = await attempt({ ctx, verification: { authenticationInfo: { userVerified: true, origin: 'https://evil.com' } } });
      const passed = await attempt({ ctx, verification: { authenticationInfo: { userVerified: true, origin: 'https://ex.com' } } });
      const plainHeaders = await attempt({ ctx: { headers: { 'x-tt-ceremony-origin': 'https://ex.com' } }, verification: { authenticationInfo: { userVerified: true, origin: 'https://ex.com' } } });

      console.log(JSON.stringify({ notVerified, originMissing, originMismatch, passed, plainHeaders }));
    `;
    const output = runModuleScript(script, { notesDir: root });
    const result = JSON.parse(output);
    expect(result.notVerified).toEqual({ ok: false, status: 401, message: 'Passkey user verification required.' });
    expect(result.originMissing).toEqual({ ok: false, status: 401, message: 'Passkey assertion origin mismatch.' });
    expect(result.originMismatch).toEqual({ ok: false, status: 401, message: 'Passkey assertion origin mismatch.' });
    expect(result.passed).toEqual({ ok: true });
    expect(result.plainHeaders).toEqual({ ok: true });
  });

  test('revokePasskeySession requires a token, deletes it, and confirms the row is gone', () => {
    const root = tempRoot();
    const script = `
      const auth = createAuthV2Adapter({ env: process.env, authStoragePaths, notesDir: ${JSON.stringify(root)} });
      const ctx = await auth.$context;

      let deletedToken = null;
      ctx.internalAdapter.deleteSession = async (token) => { deletedToken = token; };
      ctx.internalAdapter.findSession = async () => null;

      async function attempt(token) {
        try { await auth.revokePasskeySession(token); return { ok: true }; }
        catch (err) { return { ok: false, status: err.status, message: err.message }; }
      }

      const empty = await attempt('');
      const happy = await attempt('test-token');

      // Residual session (deleteSession silently no-ops) must fail closed.
      ctx.internalAdapter.findSession = async () => ({ session: { token: 'test-token' } });
      const residual = await attempt('test-token');

      console.log(JSON.stringify({ empty, happy, deletedToken, residual }));
    `;
    const output = runModuleScript(script, { notesDir: root });
    const result = JSON.parse(output);
    expect(result.empty).toEqual({ ok: false, status: 400, message: 'A session token is required to revoke a passkey session.' });
    expect(result.happy).toEqual({ ok: true });
    expect(result.deletedToken).toBe('test-token');
    expect(result.residual).toEqual({ ok: false, status: 500, message: 'Better Auth session revocation could not be confirmed.' });
  });

  test('pruneExpiredPasskeyVerifications deletes only expired verification rows', () => {
    const root = tempRoot();
    const script = `
      const auth = createAuthV2Adapter({ env: process.env, authStoragePaths, notesDir: ${JSON.stringify(root)} });
      const ctx = await auth.$context;

      await ctx.internalAdapter.createVerificationValue({ identifier: 'expired-1', value: 'x', expiresAt: new Date(Date.now() - 60000) });
      await ctx.internalAdapter.createVerificationValue({ identifier: 'live-1', value: 'y', expiresAt: new Date(Date.now() + 60000) });

      const before = await ctx.adapter.findMany({ model: 'verification' });
      auth.pruneExpiredPasskeyVerifications();
      const after = await ctx.adapter.findMany({ model: 'verification' });

      console.log(JSON.stringify({
        beforeIds: before.map(r => r.identifier).sort(),
        afterIds: after.map(r => r.identifier).sort()
      }));
    `;
    const output = runModuleScript(script, { notesDir: root });
    const result = JSON.parse(output);
    expect(result.beforeIds).toEqual(['expired-1', 'live-1']);
    expect(result.afterIds).toEqual(['live-1']);
  });
});
