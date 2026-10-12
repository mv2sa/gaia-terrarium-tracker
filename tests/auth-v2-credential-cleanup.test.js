'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const Database = require('better-sqlite3');
const { createLocalAuthCredentialCleanup } = require('../lib/auth-v2/credential-cleanup');
const { createInvitationService } = require('../lib/services/invitations');
const { validateBetterAuthSchema, validateInvitationOnlySchema } = require('../lib/auth-v2/auth-schema');

function root() { return fs.mkdtempSync(path.join(os.tmpdir(), 'auth-cleanup-')); }
function createSchema(notesDir, { sessionMatch = '' } = {}) {
  const authDir = path.join(notesDir, 'auth'); fs.mkdirSync(authDir, { recursive: true, mode: 0o700 });
  const db = new Database(path.join(authDir, 'auth.db'));
  db.exec(`PRAGMA foreign_keys=ON;
    CREATE TABLE user(id TEXT NOT NULL PRIMARY KEY,name TEXT NOT NULL,email TEXT NOT NULL UNIQUE,emailVerified INTEGER NOT NULL,image TEXT,createdAt date NOT NULL,updatedAt date NOT NULL);
    CREATE TABLE session(id TEXT NOT NULL PRIMARY KEY,expiresAt date NOT NULL,token TEXT NOT NULL UNIQUE,createdAt date NOT NULL,updatedAt date NOT NULL,ipAddress TEXT,userAgent TEXT,userId TEXT NOT NULL REFERENCES user(id) ON DELETE CASCADE ${sessionMatch});
    CREATE INDEX session_userId_idx ON session(userId);
    CREATE TABLE account(id TEXT NOT NULL PRIMARY KEY,accountId TEXT NOT NULL,providerId TEXT NOT NULL,userId TEXT NOT NULL REFERENCES user(id) ON DELETE CASCADE,accessToken TEXT,refreshToken TEXT,idToken TEXT,accessTokenExpiresAt date,refreshTokenExpiresAt date,scope TEXT,password TEXT,createdAt date NOT NULL,updatedAt date NOT NULL);
    CREATE INDEX account_userId_idx ON account(userId);
    CREATE TABLE verification(id TEXT NOT NULL PRIMARY KEY,identifier TEXT NOT NULL,value TEXT NOT NULL,expiresAt date NOT NULL,createdAt date NOT NULL,updatedAt date NOT NULL);
    CREATE INDEX verification_identifier_idx ON verification(identifier);
    CREATE TABLE passkey(id TEXT NOT NULL PRIMARY KEY,name TEXT,publicKey TEXT NOT NULL,userId TEXT NOT NULL REFERENCES user(id) ON DELETE CASCADE,credentialID TEXT NOT NULL,counter INTEGER NOT NULL,deviceType TEXT NOT NULL,backedUp INTEGER NOT NULL,transports TEXT,createdAt date,aaguid TEXT);
    CREATE INDEX passkey_credentialID_idx ON passkey(credentialID); CREATE INDEX passkey_userId_idx ON passkey(userId);`);
  db.close(); fs.chmodSync(path.join(authDir, 'auth.db'), 0o600);
}
function createInvitationDb(notesDir) {
  const invitation = createInvitationService({ notesDir, authV2Enabled: true, localAuthEnabled: () => true,
    deliveryHook: { request: jest.fn(() => ({ status: 'queued' })) }, logger: { info: jest.fn(), error: jest.fn() } });
  invitation.issue({ actorId: 'owner', actorRole: 'owner', email: 'keeper@example.com', role: 'keeper' });
  return path.join(notesDir, 'auth', 'auth.db');
}

test('Auth-v2-disabled install with no database is ready and cleanup is an idempotent no-op', async () => {
  const notesDir = root(); const cleanup = createLocalAuthCredentialCleanup({ notesDir, logger: { info: jest.fn() } });
  await cleanup.ready(); await cleanup.deleteSessionsAndPasskeysForLocalUser('owner');
  expect(fs.existsSync(path.join(notesDir, 'auth', 'auth.db'))).toBe(false);
  fs.rmSync(notesDir, { recursive: true, force: true });
});

test('invitation-service-created database without Better Auth tables is a verified no-op', async () => {
  const notesDir = root();
  createInvitationDb(notesDir);
  const cleanup = createLocalAuthCredentialCleanup({ notesDir, logger: { info: jest.fn() } });
  await cleanup.ready();
  await cleanup.deleteSessionsAndPasskeysForLocalUser('owner');
  const db = new Database(path.join(notesDir, 'auth', 'auth.db'), { readonly: true });
  expect(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('account','passkey','session','user')").all()).toHaveLength(0);
  db.close();
  fs.rmSync(notesDir, { recursive: true, force: true });
});

test.each([
  ['unknown table', db => db.exec('CREATE TABLE unknown(id TEXT)')],
  ['invalid columns', db => db.exec('ALTER TABLE tt_audit_outbox ADD COLUMN extra TEXT')],
  ['missing index', db => db.exec('DROP INDEX tt_auth_invitations_email_state')],
  ['extra index', db => db.exec('CREATE INDEX extra_invitation_index ON tt_auth_invitations(role)')],
  ['extra audit index', db => db.exec('CREATE INDEX unexpected_audit_index ON tt_audit_outbox(created_at_ms)')],
  ['renamed index', db => db.exec('DROP INDEX tt_auth_invitations_email_state; CREATE INDEX wrong_email_state ON tt_auth_invitations(recipient_email,lifecycle_status)')],
  ['unique index drift', db => db.exec('DROP INDEX tt_auth_invitations_email_state; CREATE UNIQUE INDEX tt_auth_invitations_email_state ON tt_auth_invitations(recipient_email,lifecycle_status)')],
  ['partial index drift', db => db.exec("DROP INDEX tt_auth_invitations_email_state; CREATE INDEX tt_auth_invitations_email_state ON tt_auth_invitations(recipient_email,lifecycle_status) WHERE lifecycle_status='active'")],
  ['missing foreign key', db => { db.exec('PRAGMA foreign_keys=OFF; ALTER TABLE tt_invited_accounts RENAME TO old_accounts; CREATE TABLE tt_invited_accounts AS SELECT * FROM old_accounts; DROP TABLE old_accounts'); }],
  ['missing marker', db => db.prepare('DELETE FROM tt_auth_migration WHERE id=?').run('audit_outbox_v1')],
  ['extra marker', db => db.prepare('INSERT INTO tt_auth_migration(id,applied_at_ms) VALUES (?,?)').run('future_marker', 1)]
])('invitation-only classifier rejects %s', async (_name, mutate) => {
  const notesDir = root(); const dbPath = createInvitationDb(notesDir); const db = new Database(dbPath);
  mutate(db); db.close();
  await expect(createLocalAuthCredentialCleanup({ notesDir, logger: { info: jest.fn() } }).ready())
    .rejects.toMatchObject({ code: 'AUTH_CREDENTIAL_CLEANUP_UNAVAILABLE' });
  fs.rmSync(notesDir, { recursive: true, force: true });
});

test('shared validators default to throwing on malformed schemas', () => {
  const notesDir = root(); const dbPath = createInvitationDb(notesDir); const invitationDb = new Database(dbPath);
  expect(() => validateBetterAuthSchema(invitationDb)).toThrow('missing required tables'); invitationDb.close();
  createSchema(notesDir); const betterDb = new Database(dbPath);
  expect(() => validateInvitationOnlySchema(betterDb)).toThrow('neither'); betterDb.close();
  fs.rmSync(notesDir, { recursive: true, force: true });
});

test('existing database cleanup deletes credentials and retains user/account rows', async () => {
  const notesDir = root(); createSchema(notesDir);
  const dbPath = path.join(notesDir, 'auth', 'auth.db'); const db = new Database(dbPath);
  db.prepare('INSERT INTO user(id,name,email,emailVerified,createdAt,updatedAt) VALUES (?,?,?,?,?,?)').run('localauth:owner', 'Owner', 'owner@example.com', 1, '2026-01-01', '2026-01-01');
  db.prepare('INSERT INTO account(id,accountId,providerId,userId,createdAt,updatedAt) VALUES (?,?,?,?,?,?)').run('account', 'account', 'local', 'localauth:owner', '2026-01-01', '2026-01-01');
  db.prepare('INSERT INTO session(id,expiresAt,token,createdAt,updatedAt,userId) VALUES (?,?,?,?,?,?)').run('session', '2099-01-01', 'token', '2026-01-01', '2026-01-01', 'localauth:owner');
  db.prepare('INSERT INTO passkey(id,publicKey,userId,credentialID,counter,deviceType,backedUp) VALUES (?,?,?,?,?,?,?)').run('passkey', 'key', 'localauth:owner', 'credential', 0, 'singleDevice', 0); db.close();
  const cleanup = createLocalAuthCredentialCleanup({ notesDir, logger: { info: jest.fn() } });
  await cleanup.ready(); await cleanup.deleteSessionsAndPasskeysForLocalUser('owner'); await cleanup.deleteSessionsAndPasskeysForLocalUser('owner');
  const verify = new Database(dbPath, { readonly: true });
  expect(verify.prepare('SELECT COUNT(*) n FROM session').get().n).toBe(0);
  expect(verify.prepare('SELECT COUNT(*) n FROM passkey').get().n).toBe(0);
  expect(verify.prepare('SELECT COUNT(*) n FROM user').get().n).toBe(1);
  expect(verify.prepare('SELECT COUNT(*) n FROM account').get().n).toBe(1); verify.close();
  fs.rmSync(notesDir, { recursive: true, force: true });
});

test('existing malformed database fails readiness without requiring Better Auth environment config', async () => {
  const notesDir = root(); const authDir = path.join(notesDir, 'auth'); fs.mkdirSync(authDir, { recursive: true, mode: 0o700 });
  const db = new Database(path.join(authDir, 'auth.db')); db.exec('CREATE TABLE user(id TEXT PRIMARY KEY)'); db.close();
  fs.chmodSync(path.join(authDir, 'auth.db'), 0o600);
  await expect(createLocalAuthCredentialCleanup({ notesDir, logger: { info: jest.fn() } }).ready())
    .rejects.toMatchObject({ code: 'AUTH_CREDENTIAL_CLEANUP_UNAVAILABLE' });
  fs.rmSync(notesDir, { recursive: true, force: true });
});

test.each(['directory', 'symlink'])('existing %s auth.db is rejected, never treated as absent', async kind => {
  const notesDir = root(); const authDir = path.join(notesDir, 'auth'); fs.mkdirSync(authDir, { recursive: true, mode: 0o700 });
  const dbPath = path.join(authDir, 'auth.db');
  if (kind === 'directory') fs.mkdirSync(dbPath);
  else { const target = path.join(notesDir, 'target.db'); fs.writeFileSync(target, ''); fs.symlinkSync(target, dbPath); }
  await expect(createLocalAuthCredentialCleanup({ notesDir, logger: { info: jest.fn() } }).ready())
    .rejects.toMatchObject({ code: 'AUTH_CREDENTIAL_CLEANUP_UNAVAILABLE' });
  fs.rmSync(notesDir, { recursive: true, force: true });
});

test.each(['session', 'passkey'])('readiness rejects %s table without userId before mutation', async table => {
  const notesDir = root(); createSchema(notesDir); const dbPath = path.join(notesDir, 'auth', 'auth.db');
  const db = new Database(dbPath); db.exec(`DROP TABLE ${table}; CREATE TABLE ${table}(id TEXT PRIMARY KEY)`); db.close();
  await expect(createLocalAuthCredentialCleanup({ notesDir, logger: { info: jest.fn() } }).ready())
    .rejects.toMatchObject({ code: 'AUTH_CREDENTIAL_CLEANUP_UNAVAILABLE' });
  fs.rmSync(notesDir, { recursive: true, force: true });
});

test('readiness rejects real SQLite MATCH FULL drift even though FK PRAGMA reports NONE', async () => {
  const notesDir = root(); createSchema(notesDir, { sessionMatch: 'MATCH FULL' }); const dbPath = path.join(notesDir, 'auth', 'auth.db');
  const reopened = new Database(dbPath, { readonly: true });
  expect(reopened.prepare("PRAGMA foreign_key_list('session')").get().match).toBe('NONE'); reopened.close();
  await expect(createLocalAuthCredentialCleanup({ notesDir, logger: { info: jest.fn() } }).ready())
    .rejects.toMatchObject({ code: 'AUTH_CREDENTIAL_CLEANUP_UNAVAILABLE' });
  fs.rmSync(notesDir, { recursive: true, force: true });
});

test('unrelated MATCH NONE text cannot mask a later MATCH FULL foreign key', async () => {
  const notesDir = root(); createSchema(notesDir); const dbPath = path.join(notesDir, 'auth', 'auth.db');
  const db = new Database(dbPath); db.pragma('foreign_keys = OFF');
  db.exec(`DROP TABLE session;
    CREATE TABLE session(
      id TEXT NOT NULL PRIMARY KEY, expiresAt date NOT NULL, token TEXT NOT NULL UNIQUE,
      createdAt date NOT NULL, updatedAt date NOT NULL, ipAddress TEXT, userAgent TEXT,
      userId TEXT NOT NULL, CHECK('MATCH NONE'='MATCH NONE'),
      FOREIGN KEY(userId) REFERENCES user(id) ON DELETE CASCADE MATCH FULL
    ); CREATE INDEX session_userId_idx ON session(userId);`);
  expect(db.prepare("PRAGMA foreign_key_list('session')").get().match).toBe('NONE'); db.close();
  await expect(createLocalAuthCredentialCleanup({ notesDir, logger: { info: jest.fn() } }).ready())
    .rejects.toMatchObject({ code: 'AUTH_CREDENTIAL_CLEANUP_UNAVAILABLE' });
  fs.rmSync(notesDir, { recursive: true, force: true });
});

test('quoted complete foreign-key text cannot mask a later MATCH FULL foreign key', async () => {
  const notesDir = root(); createSchema(notesDir); const dbPath = path.join(notesDir, 'auth', 'auth.db');
  const db = new Database(dbPath); db.pragma('foreign_keys = OFF');
  db.exec(`DROP TABLE session;
    CREATE TABLE session(
      id TEXT NOT NULL PRIMARY KEY, expiresAt date NOT NULL, token TEXT NOT NULL UNIQUE,
      createdAt date NOT NULL, updatedAt date NOT NULL, ipAddress TEXT, userAgent TEXT,
      userId TEXT NOT NULL, CHECK('it''s REFERENCES user(id) MATCH NONE ' IS NOT NULL),
      FOREIGN KEY(userId) REFERENCES user(id) ON DELETE CASCADE MATCH FULL
    ); CREATE INDEX session_userId_idx ON session(userId);`);
  expect(db.prepare("PRAGMA foreign_key_list('session')").get().match).toBe('NONE'); db.close();
  await expect(createLocalAuthCredentialCleanup({ notesDir, logger: { info: jest.fn() } }).ready())
    .rejects.toMatchObject({ code: 'AUTH_CREDENTIAL_CLEANUP_UNAVAILABLE' });
  fs.rmSync(notesDir, { recursive: true, force: true });
});

test('literal ending in an escaped quote cannot hide a later MATCH FULL foreign key', async () => {
  const notesDir = root(); createSchema(notesDir); const dbPath = path.join(notesDir, 'auth', 'auth.db');
  const db = new Database(dbPath); db.pragma('foreign_keys = OFF');
  db.exec(`DROP TABLE session;
    CREATE TABLE session(
      id TEXT NOT NULL PRIMARY KEY, expiresAt date NOT NULL, token TEXT NOT NULL UNIQUE,
      createdAt date NOT NULL, updatedAt date NOT NULL, ipAddress TEXT, userAgent TEXT,
      userId TEXT NOT NULL, CHECK('''' IS NOT NULL),
      FOREIGN KEY(userId) REFERENCES user(id) ON DELETE CASCADE MATCH FULL
    ); CREATE INDEX session_userId_idx ON session(userId);`);
  expect(db.prepare("PRAGMA foreign_key_list('session')").get().match).toBe('NONE'); db.close();
  await expect(createLocalAuthCredentialCleanup({ notesDir, logger: { info: jest.fn() } }).ready())
    .rejects.toMatchObject({ code: 'AUTH_CREDENTIAL_CLEANUP_UNAVAILABLE' });
  fs.rmSync(notesDir, { recursive: true, force: true });
});

test('escaped quoted identifiers cannot spoof foreign-key parsing', async () => {
  const notesDir = root(); createSchema(notesDir); const dbPath = path.join(notesDir, 'auth', 'auth.db');
  const db = new Database(dbPath); db.pragma('foreign_keys = OFF');
  db.exec(`DROP TABLE session;
    CREATE TABLE session(
      id TEXT NOT NULL PRIMARY KEY, expiresAt date NOT NULL, token TEXT NOT NULL UNIQUE,
      createdAt date NOT NULL, updatedAt date NOT NULL, ipAddress TEXT, userAgent TEXT,
      userId TEXT NOT NULL REFERENCES "us""er"(id) ON DELETE CASCADE MATCH FULL
    ); CREATE INDEX session_userId_idx ON session(userId);`);
  db.close();
  await expect(createLocalAuthCredentialCleanup({ notesDir, logger: { info: jest.fn() } }).ready())
    .rejects.toMatchObject({ code: 'AUTH_CREDENTIAL_CLEANUP_UNAVAILABLE' });
  fs.rmSync(notesDir, { recursive: true, force: true });
});

test('commented MATCH NONE cannot mask a later MATCH FULL foreign key', async () => {
  const notesDir = root(); createSchema(notesDir, { sessionMatch: '/* MATCH NONE */ MATCH FULL' });
  const dbPath = path.join(notesDir, 'auth', 'auth.db'); const db = new Database(dbPath, { readonly: true });
  expect(db.prepare("PRAGMA foreign_key_list('session')").get().match).toBe('NONE'); db.close();
  await expect(createLocalAuthCredentialCleanup({ notesDir, logger: { info: jest.fn() } }).ready())
    .rejects.toMatchObject({ code: 'AUTH_CREDENTIAL_CLEANUP_UNAVAILABLE' });
  fs.rmSync(notesDir, { recursive: true, force: true });
});

test.each(['MATCH "FULL"', 'MATCH `FULL`', 'MATCH [FULL]', 'MATCH CUSTOM'])
('noncanonical SQLite %s operand is rejected instead of falling back to NONE', async sessionMatch => {
  const notesDir = root(); createSchema(notesDir, { sessionMatch });
  const dbPath = path.join(notesDir, 'auth', 'auth.db'); const db = new Database(dbPath, { readonly: true });
  expect(db.prepare("PRAGMA foreign_key_list('session')").get().match).toBe('NONE'); db.close();
  await expect(createLocalAuthCredentialCleanup({ notesDir, logger: { info: jest.fn() } }).ready())
    .rejects.toMatchObject({ code: 'AUTH_CREDENTIAL_CLEANUP_UNAVAILABLE' });
  fs.rmSync(notesDir, { recursive: true, force: true });
});

test('invitation-only readiness rejects foreign-key action drift', async () => {
  const notesDir = root(); const dbPath = createInvitationDb(notesDir); const db = new Database(dbPath);
  db.pragma('foreign_keys = OFF');
  db.exec(`ALTER TABLE tt_invited_accounts RENAME TO old_accounts;
    CREATE TABLE tt_invited_accounts (
      id TEXT PRIMARY KEY, invitation_id TEXT NOT NULL UNIQUE REFERENCES tt_auth_invitations(id) ON DELETE CASCADE,
      email TEXT NOT NULL UNIQUE, role TEXT NOT NULL CHECK(role IN ('keeper','demo')),
      status TEXT NOT NULL CHECK(status IN ('pending_verification','activating','activated')),
      created_at_ms INTEGER NOT NULL, activation_started_at_ms INTEGER, activated_at_ms INTEGER,
      local_auth_user_id TEXT UNIQUE,
      CHECK(status <> 'activated' OR (activated_at_ms IS NOT NULL AND local_auth_user_id IS NOT NULL))
    ); DROP TABLE old_accounts;`);
  db.close();
  await expect(createLocalAuthCredentialCleanup({ notesDir, logger: { info: jest.fn() } }).ready())
    .rejects.toMatchObject({ code: 'AUTH_CREDENTIAL_CLEANUP_UNAVAILABLE' });
  fs.rmSync(notesDir, { recursive: true, force: true });
});

test('rejects invalid ids and propagates non-ENOENT filesystem failures', async () => {
  expect(() => createLocalAuthCredentialCleanup()).toThrow('NOTES_DIR');
  const notesDir = root();
  const cleanup = createLocalAuthCredentialCleanup({ notesDir });
  await expect(cleanup.deleteSessionsAndPasskeysForLocalUser('')).rejects.toThrow('user id');
  const fsImpl = { ...fs, lstatSync: () => { throw Object.assign(new Error('denied'), { code: 'EACCES' }); } };
  await expect(createLocalAuthCredentialCleanup({ notesDir, fsImpl }).ready()).rejects.toMatchObject({ code: 'EACCES' });
  fs.rmSync(notesDir, { recursive: true, force: true });
});

test('fails closed when database triggers prevent credential deletion', async () => {
  const notesDir = root(); createSchema(notesDir); const dbPath = path.join(notesDir, 'auth', 'auth.db');
  const db = new Database(dbPath);
  db.prepare('INSERT INTO user(id,name,email,emailVerified,createdAt,updatedAt) VALUES (?,?,?,?,?,?)').run('localauth:owner', 'Owner', 'owner@example.com', 1, '2026-01-01', '2026-01-01');
  db.prepare('INSERT INTO session(id,expiresAt,token,createdAt,updatedAt,userId) VALUES (?,?,?,?,?,?)').run('session', '2099-01-01', 'token', '2026-01-01', '2026-01-01', 'localauth:owner');
  db.exec('CREATE TRIGGER keep_session BEFORE DELETE ON session BEGIN SELECT RAISE(IGNORE); END'); db.close();
  await expect(createLocalAuthCredentialCleanup({ notesDir }).deleteSessionsAndPasskeysForLocalUser('owner'))
    .rejects.toThrow('could not be confirmed');
  fs.rmSync(notesDir, { recursive: true, force: true });
});
