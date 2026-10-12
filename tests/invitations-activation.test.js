'use strict';

const Database = require('better-sqlite3');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  createInvitationService,
  INVITATION_TTL_MS,
  tokenHash,
  validToken
} = require('../lib/services/invitations');

function service(overrides = {}) {
  let time = Date.parse('2026-01-01T00:00:00.000Z');
  const deliveryHook = jest.fn(() => ({ status: 'queued' }));
  const instance = createInvitationService({
    db: new Database(':memory:'),
    authV2Enabled: true,
    localAuthEnabled: () => true,
    now: () => time,
    deliveryHook,
    ...overrides
  });
  return { instance, deliveryHook, advance: ms => { time += ms; } };
}

// Minimal in-memory stand-in for the Local Auth cross-store bridge, mirroring the real
// createLocalAuthService contract: idempotent on the exact {invitationId,id} binding, throws on any
// namespace collision, and exposes a readable binding + identifier check. `service({ ...localStore() })`
// wires all three injected deps at once.
function localStore(initial = []) {
  const users = initial.slice();
  return {
    users,
    activateLocalInvitedAccount({ invitationId, id, email, role }) {
      const existing = users.find(u => u.invitationId === invitationId && u.id === id);
      if (existing) return { id: existing.id, invitationId, email: existing.email, role: existing.role };
      if (users.some(u => u.email === email || u.id === id || u.invitationId === invitationId)) {
        throw new Error('conflict');
      }
      users.push({ id, invitationId, email, role });
      return { id, invitationId, email, role };
    },
    findLocalInvitedAccountBinding(invitationId) {
      const u = users.find(x => x.invitationId === invitationId);
      return u ? { id: u.id, invitationId: u.invitationId, email: u.email, role: u.role } : null;
    },
    localIdentifierExists(email) {
      return users.some(u => u.email === email);
    }
  };
}

const GOOD_PW = 'password12345';

function issueToken(instance, deliveryHook, email = 'keeper@example.test', role = 'keeper') {
  const issued = instance.issue({ actorId: 'owner-1', actorRole: 'owner', email, role });
  return { token: deliveryHook.mock.calls.at(-1)[0].token, invitationId: issued.body.id };
}

describe('invitation service activation', () => {
  test('activate() happy path: creates the loggable account, marks activated once, role from invite', () => {
    const store = localStore();
    const recordAuditEvent = jest.fn();
    const { instance, deliveryHook } = service({ ...store, recordAuditEvent });
    const { token } = issueToken(instance, deliveryHook, 'Keeper@Example.test', 'keeper');

    const res = instance.activate({ token, password: GOOD_PW, confirmPassword: GOOD_PW });
    expect(res).toEqual({ status: 201, body: { activated: true } });

    // Role came from the invite; a single loggable account exists; the ledger row is fully activated.
    expect(store.users).toEqual([expect.objectContaining({ email: 'keeper@example.test', role: 'keeper' })]);
    const acc = instance.open().prepare('SELECT * FROM tt_invited_accounts').get();
    expect(acc.status).toBe('activated');
    expect(acc.activated_at_ms).not.toBeNull();
    expect(acc.local_auth_user_id).toBe(acc.id);
    expect(recordAuditEvent.mock.calls.filter(c => c[0].event === 'invitation_accept')).toHaveLength(1);
  });

  test('activate() throttles per invitation (keyed on the token invitation id) before any DB work', () => {
    const store = localStore();
    // Allow the first check for a key, deny subsequent ones.
    const seen = new Map();
    const activationRateLimiter = { check: jest.fn(key => { seen.set(key, (seen.get(key) || 0) + 1); return { allowed: seen.get(key) <= 1 }; }) };
    const { instance, deliveryHook } = service({ ...store, activationRateLimiter });
    const { token, invitationId } = issueToken(instance, deliveryHook, 'keeper@example.test', 'keeper');

    expect(instance.activate({ token, password: GOOD_PW, confirmPassword: GOOD_PW }).status).toBe(201);
    expect(activationRateLimiter.check).toHaveBeenCalledWith(invitationId);
    const limited = instance.activate({ token, password: GOOD_PW, confirmPassword: GOOD_PW });
    expect(limited).toEqual({ status: 429, body: { error: 'Too many activation attempts. Try again later.', code: 'AUTH_RATE_LIMITED' } });
    expect(store.users).toHaveLength(1);
  });

  test('accept and activate deny an ineligible Local Auth identity before state transition', () => {
    const store = localStore(); const localInvitationEligible = jest.fn(() => false);
    const { instance, deliveryHook } = service({ ...store, localInvitationEligible });
    const { token } = issueToken(instance, deliveryHook, 'keeper@example.test', 'keeper');
    expect(instance.accept({ token })).toMatchObject({ status: 400 });
    expect(instance.activate({ token, password: GOOD_PW, confirmPassword: GOOD_PW })).toMatchObject({ status: 400 });
    expect(instance.open().prepare('SELECT COUNT(*) n FROM tt_invited_accounts').get().n).toBe(0);
    expect(localInvitationEligible).toHaveBeenCalledWith('keeper@example.test');
  });

  test('reconciliation leaves an ineligible activating identity untouched', () => {
    const store = localStore(); const { instance, deliveryHook } = service({ ...store, localInvitationEligible: () => false });
    const { token } = issueToken(instance, deliveryHook, 'keeper@example.test', 'keeper');
    const id = token.slice(3, 39); const db = instance.open();
    db.prepare("INSERT INTO tt_invited_accounts (id,invitation_id,email,role,status,created_at_ms) VALUES (?,?,?,?,?,?)")
      .run('account', id, 'keeper@example.test', 'keeper', 'activating', 1);
    instance.reconcileActivations();
    expect(db.prepare('SELECT status FROM tt_invited_accounts WHERE id=?').get('account').status).toBe('activating');
  });

  test('activate() per-invitation throttle reserves nothing when it denies a fresh invitation', () => {
    const store = localStore();
    const activationRateLimiter = { check: jest.fn(() => ({ allowed: false })) };
    const { instance, deliveryHook } = service({ ...store, activationRateLimiter });
    const { token } = issueToken(instance, deliveryHook, 'keeper@example.test', 'keeper');
    expect(instance.activate({ token, password: GOOD_PW, confirmPassword: GOOD_PW }).status).toBe(429);
    expect(instance.open().prepare('SELECT COUNT(*) AS n FROM tt_invited_accounts').get().n).toBe(0);
    expect(store.users).toHaveLength(0);
  });

  test('activate() integrates with the real Local Auth service so the new account can log in', () => {
    const { ensureAuthStorage } = require('../lib/auth-bootstrap');
    const { createLocalAuthService } = require('../lib/local-auth');
    const notesDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sg02-integration-'));
    const storage = ensureAuthStorage(notesDir, { token: 'setup-token' });
    const localAuth = createLocalAuthService({ notesDir, setupTokenFile: storage.setupTokenFile });
    // An Owner must exist before any invited account can be activated.
    localAuth.setup({ setupToken: 'setup-token', email: 'owner@example.test', password: 'owner-long-password', confirmPassword: 'owner-long-password' });

    const { instance, deliveryHook } = service({
      activateLocalInvitedAccount: localAuth.activateInvitedAccount,
      findLocalInvitedAccountBinding: localAuth.findInvitedAccountBinding,
      localIdentifierExists: localAuth.identifierExists
    });
    const { token } = issueToken(instance, deliveryHook, 'keeper@example.test', 'keeper');
    expect(instance.activate({ token, password: 'keeper-long-password', confirmPassword: 'keeper-long-password' }))
      .toEqual({ status: 201, body: { activated: true } });

    const login = localAuth.login({ email: 'keeper@example.test', password: 'keeper-long-password' });
    expect(login.status).toBe(200);
    expect(login.body.user.role).toBe('keeper');
    fs.rmSync(notesDir, { recursive: true, force: true });
  });

  test('activate() rejects weak or mismatched passwords with distinct codes, before any token work', () => {
    const store = localStore();
    const { instance } = service(store);
    const wellFormed = 'v1.00000000-0000-0000-0000-000000000000.aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    expect(instance.activate({ token: wellFormed, password: 'short', confirmPassword: 'short' }))
      .toMatchObject({ status: 400, body: { code: 'WEAK_PASSWORD' } });
    expect(instance.activate({ token: 'anything', password: GOOD_PW, confirmPassword: 'nope' }))
      .toMatchObject({ status: 400, body: { code: 'PASSWORD_CONFIRMATION_MISMATCH' } });
    expect(store.users).toHaveLength(0);
  });

  test('activate() fails closed (503) and reserves nothing when either bridge dependency is missing', () => {
    for (const deps of [{}, { activateLocalInvitedAccount: jest.fn() }, { findLocalInvitedAccountBinding: jest.fn() }]) {
      const { instance, deliveryHook } = service(deps);
      const { token } = issueToken(instance, deliveryHook);
      expect(instance.activate({ token, password: GOOD_PW, confirmPassword: GOOD_PW }))
        .toMatchObject({ status: 503, body: { code: 'INVITATION_ACTIVATION_UNAVAILABLE' } });
      expect(instance.open().prepare('SELECT COUNT(*) AS n FROM tt_invited_accounts').get().n).toBe(0);
    }
  });

  test('activate() rejects a malformed or unknown token as a generic invalid invitation', () => {
    const { instance } = service(localStore());
    expect(instance.activate({ token: 'not-a-token', password: GOOD_PW, confirmPassword: GOOD_PW }))
      .toEqual({ status: 400, body: { error: 'Invalid invitation.' } });
    const unknown = 'v1.00000000-0000-0000-0000-000000000000.aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    expect(instance.activate({ token: unknown, password: GOOD_PW, confirmPassword: GOOD_PW }))
      .toEqual({ status: 400, body: { error: 'Invalid invitation.' } });
    // Default parameters: no payload at all is treated as a mismatch (both undefined), never a throw.
    expect(instance.activate().status).toBe(400);
  });

  test('activate() replay after full activation is a generic invalid, with no duplicate account', () => {
    const store = localStore();
    const { instance, deliveryHook } = service(store);
    const { token } = issueToken(instance, deliveryHook);
    expect(instance.activate({ token, password: GOOD_PW, confirmPassword: GOOD_PW }).status).toBe(201);
    expect(instance.activate({ token, password: GOOD_PW, confirmPassword: GOOD_PW }))
      .toEqual({ status: 400, body: { error: 'Invalid invitation.' } });
    expect(store.users).toHaveLength(1);
  });

  test('activate() refuses a revoked invitation and creates no account', () => {
    const store = localStore();
    const { instance, deliveryHook } = service(store);
    const { token, invitationId } = issueToken(instance, deliveryHook, 'a@example.test', 'keeper');
    instance.revoke(invitationId, 'owner', 'owner-1');
    expect(instance.activate({ token, password: GOOD_PW, confirmPassword: GOOD_PW }).status).toBe(400);
    expect(store.users).toHaveLength(0);
  });

  test('activate() refuses a superseded invitation', () => {
    const store = localStore();
    const { instance, deliveryHook } = service(store);
    const first = issueToken(instance, deliveryHook, 'b@example.test', 'keeper');
    issueToken(instance, deliveryHook, 'b@example.test', 'demo'); // supersedes the first
    expect(instance.activate({ token: first.token, password: GOOD_PW, confirmPassword: GOOD_PW }).status).toBe(400);
    expect(store.users).toHaveLength(0);
  });

  test('activate() refuses an expired invitation', () => {
    const store = localStore();
    const { instance, deliveryHook, advance } = service(store);
    const { token } = issueToken(instance, deliveryHook, 'c@example.test', 'keeper');
    advance(INVITATION_TTL_MS + 1);
    expect(instance.activate({ token, password: GOOD_PW, confirmPassword: GOOD_PW }).status).toBe(400);
    expect(store.users).toHaveLength(0);
  });

  test('activate() continues a legacy accept() pending_verification row while the token is live, auditing once', () => {
    const store = localStore();
    const recordAuditEvent = jest.fn();
    const { instance, deliveryHook } = service({ ...store, recordAuditEvent });
    const { token } = issueToken(instance, deliveryHook, 'legacy@example.test', 'keeper');
    // Legacy path marks the invitation accepted and creates a pending_verification row (audits once).
    expect(instance.accept({ token }).status).toBe(201);
    // The new activation flow continues that same row to a fully activated, loggable account.
    expect(instance.activate({ token, password: GOOD_PW, confirmPassword: GOOD_PW }).status).toBe(201);
    expect(store.users).toEqual([expect.objectContaining({ email: 'legacy@example.test', role: 'keeper' })]);
    const acc = instance.open().prepare('SELECT * FROM tt_invited_accounts').get();
    expect(acc.status).toBe('activated');
    // accept() audited invitation_accept once; activate() must NOT audit it a second time.
    expect(recordAuditEvent.mock.calls.filter(c => c[0].event === 'invitation_accept')).toHaveLength(1);
  });

  test('activate() refuses when an existing account row disagrees with its invitation identity', () => {
    const store = localStore();
    const { instance, deliveryHook } = service(store);
    const { token, invitationId } = issueToken(instance, deliveryHook, 'keeper@example.test', 'keeper');
    const db = instance.open();
    db.prepare("INSERT INTO tt_invited_accounts (id,invitation_id,email,role,status,created_at_ms,activation_started_at_ms,local_auth_user_id) VALUES (?,?,?,?, 'activating', ?, ?, ?)")
      .run('acc-1', invitationId, 'wrong@example.test', 'keeper', 1, 1, 'acc-1');
    expect(instance.activate({ token, password: GOOD_PW, confirmPassword: GOOD_PW }))
      .toEqual({ status: 400, body: { error: 'Invalid invitation.' } });
    expect(store.users).toHaveLength(0);
  });

  test('activate() leaves the row activating on bridge failure and resumes the same account on retry', () => {
    let fail = true;
    const store = localStore();
    const bridge = jest.fn(args => { if (fail) throw new Error('boom'); return store.activateLocalInvitedAccount(args); });
    const { instance, deliveryHook } = service({
      activateLocalInvitedAccount: bridge,
      findLocalInvitedAccountBinding: store.findLocalInvitedAccountBinding,
      localIdentifierExists: store.localIdentifierExists
    });
    const { token } = issueToken(instance, deliveryHook);
    expect(instance.activate({ token, password: GOOD_PW, confirmPassword: GOOD_PW }))
      .toEqual({ status: 400, body: { error: 'Invalid invitation.' } });
    const db = instance.open();
    const acc1 = db.prepare('SELECT * FROM tt_invited_accounts').get();
    expect(acc1.status).toBe('activating');

    fail = false;
    expect(instance.activate({ token, password: GOOD_PW, confirmPassword: GOOD_PW }).status).toBe(201);
    const acc2 = db.prepare('SELECT * FROM tt_invited_accounts').get();
    expect(acc2.status).toBe('activated');
    expect(acc2.id).toBe(acc1.id);
  });

  test('activate() fails closed if the loggable account cannot be read back matching the invitation', () => {
    const store = localStore();
    const { instance, deliveryHook } = service({
      activateLocalInvitedAccount: store.activateLocalInvitedAccount,
      findLocalInvitedAccountBinding: () => ({ id: 'x', invitationId: 'y', email: 'wrong@example.test', role: 'demo' }),
      localIdentifierExists: store.localIdentifierExists
    });
    const { token } = issueToken(instance, deliveryHook);
    expect(instance.activate({ token, password: GOOD_PW, confirmPassword: GOOD_PW }))
      .toEqual({ status: 400, body: { error: 'Invalid invitation.' } });
    expect(instance.open().prepare('SELECT status FROM tt_invited_accounts').get().status).toBe('activating');
  });

  test('issue() also refuses an email that already exists as a Local Auth identifier', () => {
    const { instance } = service({ localIdentifierExists: email => email === 'keeper@example.test' });
    expect(instance.issue({ actorId: 'owner-1', actorRole: 'owner', email: 'keeper@example.test', role: 'keeper' }))
      .toMatchObject({ status: 409, body: { code: 'INVITATION_ALREADY_ACCEPTED' } });
  });

  test('migration is idempotent and enforces row-count and invariant guards', () => {
    const db = new Database(':memory:');
    const instance = createInvitationService({ db, authV2Enabled: true, now: () => 1000, deliveryHook: () => ({ status: 'queued' }) });
    expect(() => instance.open()).not.toThrow();
    expect(() => instance.open()).not.toThrow(); // marker skips rerun

    const realPrepare = db.prepare.bind(db);
    const spyCount = jest.spyOn(db, 'prepare').mockImplementation(sql => {
      if (sql.includes('COUNT(*) AS count FROM tt_invited_accounts_new')) return { get: () => ({ count: 999 }) };
      return realPrepare(sql);
    });
    db.prepare('DELETE FROM tt_auth_migration WHERE id=?').run('invited_account_activation_v1');
    expect(() => instance.open()).toThrow('Migration row count mismatch.');
    spyCount.mockRestore();

    const spyInvariant = jest.spyOn(db, 'prepare').mockImplementation(sql => {
      if (sql.includes("status = 'activated' AND (activated_at_ms IS NULL")) return { get: () => ({ count: 1 }) };
      return realPrepare(sql);
    });
    expect(() => instance.open()).toThrow('Invariant violation');
    spyInvariant.mockRestore();
  });

  test('schema validation rejects a missing invited-accounts table', () => {
    const db = new Database(':memory:');
    db.exec('CREATE TABLE tt_auth_migration (id TEXT PRIMARY KEY, applied_at_ms INTEGER NOT NULL)');
    db.prepare('INSERT INTO tt_auth_migration(id, applied_at_ms) VALUES (?,?)').run('invitation_objects_v1', 0);
    const instance = createInvitationService({ db, authV2Enabled: true, deliveryHook: () => ({ status: 'queued' }) });
    expect(() => instance.open()).toThrow('Invalid auth schema.');
  });

  test('schema validation rejects a post-migration column drift in another table', () => {
    const db = new Database(':memory:');
    db.exec('CREATE TABLE tt_auth_migration (id TEXT PRIMARY KEY, applied_at_ms INTEGER NOT NULL)');
    db.exec("CREATE TABLE tt_auth_invitations (id, token_hash, recipient_email, role, issued_by_user_id, lifecycle_status, delivery_status, created_at_ms, expires_at_ms, accepted_at_ms, revoked_at_ms, WRONG_NAME)");
    db.exec("CREATE TABLE tt_invited_accounts (id TEXT PRIMARY KEY, invitation_id TEXT NOT NULL UNIQUE REFERENCES tt_auth_invitations(id), email TEXT NOT NULL UNIQUE, role TEXT NOT NULL CHECK(role IN ('keeper','demo')), status TEXT NOT NULL CHECK(status IN ('pending_verification','activating','activated')), created_at_ms INTEGER NOT NULL, activation_started_at_ms INTEGER, activated_at_ms INTEGER, local_auth_user_id TEXT UNIQUE, CHECK(status <> 'activated' OR (activated_at_ms IS NOT NULL AND local_auth_user_id IS NOT NULL)))");
    db.exec('CREATE TABLE tt_audit_outbox (id INTEGER PRIMARY KEY AUTOINCREMENT, event_data TEXT NOT NULL, created_at_ms INTEGER NOT NULL)');
    for (const id of ['invitation_objects_v1', 'audit_outbox_v1', 'invited_account_activation_v1']) {
      db.prepare('INSERT INTO tt_auth_migration(id, applied_at_ms) VALUES (?,?)').run(id, 0);
    }
    const instance = createInvitationService({ db, authV2Enabled: true, deliveryHook: () => ({ status: 'queued' }) });
    expect(() => instance.open()).toThrow('Invalid auth schema.');
  });

  test('schema validation is not bypassable by a tautological (OR 1=1) CHECK even with correct columns', () => {
    const db = new Database(':memory:');
    db.exec('CREATE TABLE tt_auth_migration (id TEXT PRIMARY KEY, applied_at_ms INTEGER NOT NULL)');
    db.exec("CREATE TABLE tt_auth_invitations (id, token_hash, recipient_email, role, issued_by_user_id, lifecycle_status, delivery_status, created_at_ms, expires_at_ms, accepted_at_ms, revoked_at_ms, superseded_at_ms)");
    // All columns correct, but the role CHECK is weakened with a tautology.
    db.exec("CREATE TABLE tt_invited_accounts (id TEXT PRIMARY KEY, invitation_id TEXT NOT NULL UNIQUE REFERENCES tt_auth_invitations(id), email TEXT NOT NULL UNIQUE, role TEXT NOT NULL CHECK(role IN ('keeper','demo') OR 1=1), status TEXT NOT NULL CHECK(status IN ('pending_verification','activating','activated')), created_at_ms INTEGER NOT NULL, activation_started_at_ms INTEGER, activated_at_ms INTEGER, local_auth_user_id TEXT UNIQUE, CHECK(status <> 'activated' OR (activated_at_ms IS NOT NULL AND local_auth_user_id IS NOT NULL)))");
    db.exec('CREATE TABLE tt_audit_outbox (id INTEGER PRIMARY KEY AUTOINCREMENT, event_data TEXT NOT NULL, created_at_ms INTEGER NOT NULL)');
    for (const id of ['invitation_objects_v1', 'audit_outbox_v1', 'invited_account_activation_v1']) {
      db.prepare('INSERT INTO tt_auth_migration(id, applied_at_ms) VALUES (?,?)').run(id, 0);
    }
    const instance = createInvitationService({ db, authV2Enabled: true, deliveryHook: () => ({ status: 'queued' }) });
    expect(() => instance.open()).toThrow('Invalid auth schema.');
  });

  test('schema validation rejects an unreadable invited-accounts CREATE statement', () => {
    const db = new Database(':memory:');
    const instance = createInvitationService({ db, authV2Enabled: true, deliveryHook: () => ({ status: 'queued' }) });
    instance.open();
    const realPrepare = db.prepare.bind(db);
    const spy = jest.spyOn(db, 'prepare').mockImplementation(sql => {
      if (sql.includes("SELECT sql FROM sqlite_master WHERE type='table' AND name='tt_invited_accounts'")) return { get: () => null };
      return realPrepare(sql);
    });
    expect(() => instance.open()).toThrow('Invalid auth schema.');
    spy.mockRestore();
  });

  test('reconcileActivations finalizes an activating row once its matching binding exists, and only then', () => {
    const store = localStore();
    const { instance, deliveryHook } = service(store);
    const { invitationId } = issueToken(instance, deliveryHook, 'keeper@example.test', 'keeper');
    const db = instance.open();
    db.prepare("INSERT INTO tt_invited_accounts (id,invitation_id,email,role,status,created_at_ms,activation_started_at_ms,local_auth_user_id) VALUES (?,?,?,?, 'activating', ?, ?, ?)")
      .run('acc-1', invitationId, 'keeper@example.test', 'keeper', 1, 1, 'acc-1');

    instance.reconcileActivations(); // no binding yet -> untouched
    expect(db.prepare('SELECT status FROM tt_invited_accounts WHERE id=?').get('acc-1').status).toBe('activating');

    store.users.push({ id: 'acc-1', invitationId, email: 'keeper@example.test', role: 'keeper' });
    instance.reconcileActivations(); // binding now exists -> finalized
    expect(db.prepare('SELECT status FROM tt_invited_accounts WHERE id=?').get('acc-1').status).toBe('activated');
  });

  test('reconcileActivations skips a binding that does not match the row', () => {
    const { instance, deliveryHook } = service({
      activateLocalInvitedAccount: jest.fn(),
      findLocalInvitedAccountBinding: () => ({ id: 'other', invitationId: 'nope', email: 'x@example.test', role: 'demo' }),
      localIdentifierExists: () => false
    });
    const { invitationId } = issueToken(instance, deliveryHook, 'keeper@example.test', 'keeper');
    const db = instance.open();
    db.prepare("INSERT INTO tt_invited_accounts (id,invitation_id,email,role,status,created_at_ms,activation_started_at_ms,local_auth_user_id) VALUES (?,?,?,?, 'activating', ?, ?, ?)")
      .run('acc-1', invitationId, 'keeper@example.test', 'keeper', 1, 1, 'acc-1');
    instance.reconcileActivations();
    expect(db.prepare('SELECT status FROM tt_invited_accounts WHERE id=?').get('acc-1').status).toBe('activating');
  });

  test('reconcileActivations is a no-op without a binding finder wired', () => {
    const { instance, deliveryHook } = service();
    const { invitationId } = issueToken(instance, deliveryHook, 'keeper@example.test', 'keeper');
    const db = instance.open();
    db.prepare("INSERT INTO tt_invited_accounts (id,invitation_id,email,role,status,created_at_ms,activation_started_at_ms,local_auth_user_id) VALUES (?,?,?,?, 'activating', ?, ?, ?)")
      .run('acc-1', invitationId, 'keeper@example.test', 'keeper', 1, 1, 'acc-1');
    expect(() => instance.reconcileActivations()).not.toThrow();
    expect(db.prepare('SELECT status FROM tt_invited_accounts WHERE id=?').get('acc-1').status).toBe('activating');
  });

  test('reconcileActivations logs sanitized codes on read failure (Error, code, and unknown shapes)', () => {
    const logger = { error: jest.fn() };
    const { instance } = service({ logger });
    const db = instance.open();
    const realPrepare = db.prepare.bind(db);
    let toThrow = new Error('read failed');
    const spy = jest.spyOn(db, 'prepare').mockImplementation(sql => {
      if (sql.includes("SELECT * FROM tt_invited_accounts WHERE status = 'activating'")) throw toThrow;
      return realPrepare(sql);
    });
    instance.reconcileActivations();
    expect(logger.error).toHaveBeenCalledWith('reconcileActivations failed to read activating accounts:', 'Error');
    const coded = new Error('x'); coded.code = 'MY_CODE'; toThrow = coded; logger.error.mockClear();
    instance.reconcileActivations();
    expect(logger.error).toHaveBeenCalledWith('reconcileActivations failed to read activating accounts:', 'MY_CODE');
    toThrow = {}; logger.error.mockClear();
    instance.reconcileActivations();
    expect(logger.error).toHaveBeenCalledWith('reconcileActivations failed to read activating accounts:', 'UNKNOWN_ERROR');
    spy.mockRestore();
  });

  test('reconcileActivations logs a sanitized code for every per-row error shape', () => {
    for (const [thrown, expected] of [[new Error('b'), 'Error'], [Object.assign(new Error('x'), { code: 'ROW_CODE' }), 'ROW_CODE'], [{}, 'UNKNOWN_ERROR']]) {
      const logger = { error: jest.fn() };
      const { instance, deliveryHook } = service({
        logger,
        findLocalInvitedAccountBinding: () => { throw thrown; },
        activateLocalInvitedAccount: jest.fn(),
        localIdentifierExists: () => false
      });
      const { invitationId } = issueToken(instance, deliveryHook, 'keeper@example.test', 'keeper');
      const db = instance.open();
      db.prepare("INSERT INTO tt_invited_accounts (id,invitation_id,email,role,status,created_at_ms,activation_started_at_ms,local_auth_user_id) VALUES (?,?,?,?, 'activating', ?, ?, ?)")
        .run('acc-1', invitationId, 'keeper@example.test', 'keeper', 1, 1, 'acc-1');
      instance.reconcileActivations();
      expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('reconcileActivations failed for row'), expected);
    }
  });

  test('activate() bridge failures are logged as sanitized codes for every error shape', () => {
    for (const [thrown, expected] of [[new Error('boom'), 'Error'], [Object.assign(new Error('x'), { code: 'DB_X' }), 'DB_X'], [{}, 'UNKNOWN_ERROR']]) {
      const store = localStore();
      const logger = { error: jest.fn() };
      const { instance, deliveryHook } = service({
        logger,
        activateLocalInvitedAccount: () => { throw thrown; },
        findLocalInvitedAccountBinding: store.findLocalInvitedAccountBinding,
        localIdentifierExists: store.localIdentifierExists
      });
      const { token } = issueToken(instance, deliveryHook);
      expect(instance.activate({ token, password: GOOD_PW, confirmPassword: GOOD_PW }).status).toBe(400);
      expect(logger.error).toHaveBeenCalledWith('activateLocalInvitedAccount failed:', expected);
    }
  });

  test('activate() fails closed when Local Auth is disabled or Auth v2 is off', () => {
    const localDisabled = service({ localAuthEnabled: () => false }).instance;
    expect(localDisabled.activate({ token: 'x', password: GOOD_PW, confirmPassword: GOOD_PW }))
      .toMatchObject({ status: 503, body: { code: 'LOCAL_AUTH_DISABLED' } });
    const v2Disabled = createInvitationService({ db: new Database(':memory:'), authV2Enabled: false, localAuthEnabled: () => true });
    expect(v2Disabled.activate({ token: 'x', password: GOOD_PW, confirmPassword: GOOD_PW }))
      .toMatchObject({ status: 503, body: { code: 'LOCAL_AUTH_DISABLED' } });
  });

  test('activate() resumes a legacy accept() continuation after a bridge failure (no permanent strand)', () => {
    let fail = true;
    const store = localStore();
    const bridge = jest.fn(args => { if (fail) throw new Error('boom'); return store.activateLocalInvitedAccount(args); });
    const { instance, deliveryHook } = service({
      activateLocalInvitedAccount: bridge,
      findLocalInvitedAccountBinding: store.findLocalInvitedAccountBinding,
      localIdentifierExists: store.localIdentifierExists
    });
    const { token } = issueToken(instance, deliveryHook, 'legacy@example.test', 'keeper');
    expect(instance.accept({ token }).status).toBe(201); // legacy: invitation accepted + pending_verification row
    expect(instance.activate({ token, password: GOOD_PW, confirmPassword: GOOD_PW }).status).toBe(400); // bridge fails -> activating
    fail = false;
    expect(instance.activate({ token, password: GOOD_PW, confirmPassword: GOOD_PW }).status).toBe(201); // resumes; not stranded
    expect(instance.open().prepare('SELECT status FROM tt_invited_accounts').get().status).toBe('activated');
  });

  test('activate() refuses an accepted invitation that has no invited-account row', () => {
    const store = localStore();
    const { instance, deliveryHook } = service(store);
    const { token, invitationId } = issueToken(instance, deliveryHook);
    instance.open().prepare("UPDATE tt_auth_invitations SET lifecycle_status='accepted' WHERE id=?").run(invitationId);
    expect(instance.activate({ token, password: GOOD_PW, confirmPassword: GOOD_PW }).status).toBe(400);
    expect(store.users).toHaveLength(0);
  });

  test('activate() fails closed generically if the binding readback throws', () => {
    const store = localStore();
    const { instance, deliveryHook } = service({
      activateLocalInvitedAccount: store.activateLocalInvitedAccount,
      findLocalInvitedAccountBinding: () => { throw new Error('io error'); },
      localIdentifierExists: store.localIdentifierExists
    });
    const { token } = issueToken(instance, deliveryHook);
    expect(instance.activate({ token, password: GOOD_PW, confirmPassword: GOOD_PW }))
      .toEqual({ status: 400, body: { error: 'Invalid invitation.' } });
    expect(instance.open().prepare('SELECT status FROM tt_invited_accounts').get().status).toBe('activating');
  });

  test('reconcileActivations does not re-audit a legacy already-accepted invitation', () => {
    const store = localStore();
    const recordAuditEvent = jest.fn();
    const { instance, deliveryHook } = service({ ...store, recordAuditEvent });
    const { invitationId } = issueToken(instance, deliveryHook, 'keeper@example.test', 'keeper');
    const db = instance.open();
    db.prepare("UPDATE tt_auth_invitations SET lifecycle_status='accepted' WHERE id=?").run(invitationId);
    db.prepare("INSERT INTO tt_invited_accounts (id,invitation_id,email,role,status,created_at_ms,activation_started_at_ms,local_auth_user_id) VALUES (?,?,?,?, 'activating', ?, ?, ?)")
      .run('acc-1', invitationId, 'keeper@example.test', 'keeper', 1, 1, 'acc-1');
    store.users.push({ id: 'acc-1', invitationId, email: 'keeper@example.test', role: 'keeper' });
    recordAuditEvent.mockClear();
    instance.reconcileActivations();
    expect(db.prepare('SELECT status FROM tt_invited_accounts WHERE id=?').get('acc-1').status).toBe('activated');
    expect(recordAuditEvent.mock.calls.filter(c => c[0].event === 'invitation_accept')).toHaveLength(0);
  });

  test('schema validation is case-sensitive on string literals (an uppercased invariant literal is rejected)', () => {
    const db = new Database(':memory:');
    db.exec('CREATE TABLE tt_auth_migration (id TEXT PRIMARY KEY, applied_at_ms INTEGER NOT NULL)');
    db.exec("CREATE TABLE tt_auth_invitations (id, token_hash, recipient_email, role, issued_by_user_id, lifecycle_status, delivery_status, created_at_ms, expires_at_ms, accepted_at_ms, revoked_at_ms, superseded_at_ms)");
    // All columns correct, but the invariant literal is uppercased so SQLite would never enforce it
    // for lowercase 'activated'. Case-folding validation would miss this; the strict body must not.
    db.exec("CREATE TABLE tt_invited_accounts (id TEXT PRIMARY KEY, invitation_id TEXT NOT NULL UNIQUE REFERENCES tt_auth_invitations(id), email TEXT NOT NULL UNIQUE, role TEXT NOT NULL CHECK(role IN ('keeper','demo')), status TEXT NOT NULL CHECK(status IN ('pending_verification','activating','activated')), created_at_ms INTEGER NOT NULL, activation_started_at_ms INTEGER, activated_at_ms INTEGER, local_auth_user_id TEXT UNIQUE, CHECK(status <> 'ACTIVATED' OR (activated_at_ms IS NOT NULL AND local_auth_user_id IS NOT NULL)))");
    db.exec('CREATE TABLE tt_audit_outbox (id INTEGER PRIMARY KEY AUTOINCREMENT, event_data TEXT NOT NULL, created_at_ms INTEGER NOT NULL)');
    for (const id of ['invitation_objects_v1', 'audit_outbox_v1', 'invited_account_activation_v1']) {
      db.prepare('INSERT INTO tt_auth_migration(id, applied_at_ms) VALUES (?,?)').run(id, 0);
    }
    const instance = createInvitationService({ db, authV2Enabled: true, deliveryHook: () => ({ status: 'queued' }) });
    expect(() => instance.open()).toThrow('Invalid auth schema.');
  });
});
