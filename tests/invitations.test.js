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

describe('invitation service', () => {
  test('rejects absent dependencies and covers disabled storage opening', () => {
    expect(createInvitationService().open()).toBeNull();
    const disabled = createInvitationService({ db: new Database(':memory:'), authV2Enabled: false });
    expect(disabled.open()).toBeNull();
    expect(disabled.issue().status).toBe(400);
  });
  test('issues an opaque, 24-hour Keeper invitation and never stores the raw token', () => {
    const { instance, deliveryHook } = service();
    const issued = instance.issue({ actorId: 'owner-1', actorRole: 'owner', email: 'Keeper@Example.test', role: 'keeper' });
    expect(issued.status).toBe(201);
    expect(issued.body).toEqual(expect.objectContaining({ email: 'keeper@example.test', role: 'keeper' }));
    expect(issued).not.toHaveProperty('token');
    expect(deliveryHook).toHaveBeenCalledWith(expect.objectContaining({
      type: 'auth.invitation.issued.v1', recipientEmail: 'keeper@example.test', role: 'keeper', token: expect.stringMatching(/^v1\./)
    }));
    const event = deliveryHook.mock.calls[0][0];
    expect(Object.isFrozen(event)).toBe(true);
    expect(Date.parse(event.expiresAt) - Date.parse(event.occurredAt)).toBe(INVITATION_TTL_MS);
    const row = instance.open().prepare('SELECT token_hash FROM tt_auth_invitations').get();
    expect(Buffer.isBuffer(row.token_hash)).toBe(true);
    expect(row.token_hash.equals(tokenHash(event.token))).toBe(true);
  });

  test('requires a delivery hook and does not mutate storage when unavailable', () => {
    const { instance } = service({ deliveryHook: undefined });
    const result = instance.issue({ actorId: 'owner-1', actorRole: 'owner', email: 'a@example.test', role: 'keeper' });
    expect(result).toEqual({ status: 503, body: expect.objectContaining({ code: 'INVITATION_DELIVERY_UNAVAILABLE' }) });
    expect(instance.open().prepare('SELECT COUNT(*) AS count FROM tt_auth_invitations').get().count).toBe(0);
  });

  test('preserves an active invitation when replacement delivery fails', () => {
    const { instance, deliveryHook } = service();
    expect(instance.issue({ actorId: 'owner-1', actorRole: 'owner', email: 'a@example.test', role: 'keeper' }).status).toBe(201);
    deliveryHook.mockImplementationOnce(() => { throw new Error('down'); });
    expect(instance.issue({ actorId: 'owner-1', actorRole: 'owner', email: 'a@example.test', role: 'demo' })).toEqual({ status: 503, body: expect.objectContaining({ code: 'INVITATION_DELIVERY_FAILED' }) });
    const rows = instance.list();
    expect(rows.filter(row => row.lifecycleStatus === 'active')).toHaveLength(1);
    expect(rows.find(row => row.lifecycleStatus === 'delivery_failed')).toBeTruthy();
  });

  test('returns a sanitized delivery failure when the hook throws', () => {
    const { instance } = service({ deliveryHook: () => { throw new Error('transport secret'); } });
    const result = instance.issue({ actorId: 'owner-1', actorRole: 'owner', email: 'throw@example.test', role: 'keeper' });
    expect(result).toEqual({ status: 503, body: { error: 'Invitation service unavailable.', code: 'INVITATION_DELIVERY_FAILED' } });
    expect(JSON.stringify(result)).not.toContain('secret');
  });

  test('accepts only a single active unexpired token and creates an inert account', () => {
    const { instance, deliveryHook, advance } = service();
    instance.issue({ actorId: 'owner-1', actorRole: 'owner', email: 'a@example.test', role: 'demo' });
    const token = deliveryHook.mock.calls[0][0].token;
    expect(validToken(token)).toBe(true);
    const accepted = instance.accept({ token });
    expect(accepted.status).toBe(201);
    expect(accepted.body.account).toEqual(expect.objectContaining({ email: 'a@example.test', role: 'demo', status: 'pending_verification' }));
    expect(instance.accept({ token })).toEqual({ status: 400, body: { error: 'Invalid invitation.' } });
    advance(INVITATION_TTL_MS);
    expect(instance.accept({ token: 'v1.00000000-0000-0000-0000-000000000000.aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' })).toEqual({ status: 400, body: { error: 'Invalid invitation.' } });
  });

  test('rejects invalid roles, emails, issuers, disabled auth, and non-owner actors', () => {
    const { instance } = service();
    for (const input of [
      { actorId: 'owner', actorRole: 'owner', email: 'bad', role: 'keeper' },
      { actorId: 'owner', actorRole: 'owner', email: 'a@example.test', role: 'owner' },
      { actorId: '', actorRole: 'owner', email: 'a@example.test', role: 'keeper' },
      { actorId: 'keeper', actorRole: 'keeper', email: 'a@example.test', role: 'keeper' }
    ]) expect(instance.issue(input).status).toBe(400);
    const disabled = createInvitationService({ db: new Database(':memory:'), authV2Enabled: false, localAuthEnabled: () => true, deliveryHook: () => ({ status: 'queued' }) });
    expect(disabled.issue({ actorId: 'owner', actorRole: 'owner', email: 'a@example.test', role: 'keeper' }).status).toBe(503);
  });

  test('lists and revokes active invitations and fails closed when Local Auth is disabled', () => {
    const { instance } = service();
    const issued = instance.issue({ actorId: 'owner-1', actorRole: 'owner', email: 'a@example.test', role: 'keeper' });
    expect(instance.list()).toHaveLength(1);
    expect(instance.revoke(issued.body.id, 'keeper').status).toBe(403);
    expect(instance.revoke('missing', 'owner').status).toBe(404);
    expect(instance.revoke(issued.body.id, 'owner')).toEqual({ status: 200, body: { revoked: true } });
    const localDisabled = createInvitationService({ db: new Database(':memory:'), authV2Enabled: true, localAuthEnabled: () => false, deliveryHook: () => ({ status: 'sent' }) });
    expect(localDisabled.accept({ token: 'v1.00000000-0000-0000-0000-000000000000.aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' })).toMatchObject({ status: 503 });
    expect(localDisabled.accept()).toMatchObject({ status: 503 });
  });

  test('accepts delivery hook request objects and treats invalid delivery acknowledgements as failures', () => {
    const request = jest.fn(() => ({ status: 'sent' }));
    const { instance } = service({ deliveryHook: { request } });
    expect(instance.issue({ actorId: 'owner-1', actorRole: 'owner', email: 'a@example.test', role: 'keeper' }).status).toBe(201);
    expect(request).toHaveBeenCalledTimes(1);
    const broken = service({ deliveryHook: () => ({ status: 'other' }) }).instance;
    expect(broken.issue({ actorId: 'owner-1', actorRole: 'owner', email: 'b@example.test', role: 'keeper' })).toEqual({ status: 503, body: expect.objectContaining({ code: 'INVITATION_DELIVERY_FAILED' }) });
    const direct = service({ deliveryHook: () => 'queued' }).instance;
    expect(direct.issue({ actorId: 'owner-1', actorRole: 'owner', email: 'c@example.test', role: 'keeper' }).status).toBe(201);
  });

  test('lazily opens the protected persistent auth database only for an enabled invitation operation', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'invitation-persistent-'));
    const notesDir = path.join(root, 'notes');
    const disabled = createInvitationService({ notesDir, authV2Enabled: false, localAuthEnabled: () => true, deliveryHook: () => ({ status: 'queued' }) });
    expect(disabled.issue({ actorId: 'owner', actorRole: 'owner', email: 'a@example.test', role: 'keeper' }).status).toBe(503);
    expect(fs.existsSync(path.join(notesDir, 'auth', 'auth.db'))).toBe(false);
    const enabled = createInvitationService({ notesDir, authV2Enabled: true, localAuthEnabled: () => true, deliveryHook: () => ({ status: 'sent' }) });
    expect(enabled.issue({ actorId: 'owner', actorRole: 'owner', email: 'a@example.test', role: 'keeper' }).status).toBe(201);
    expect(fs.existsSync(path.join(notesDir, 'auth', 'auth.db'))).toBe(true);
    fs.rmSync(root, { recursive: true, force: true });
  });

  test('opens an explicitly supplied database path without notes-directory bootstrap', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'invitation-db-path-'));
    const instance = createInvitationService({ dbPath: path.join(root, 'auth.db'), authV2Enabled: true, localAuthEnabled: () => true, deliveryHook: () => ({ status: 'queued' }) });
    expect(instance.issue({ actorId: 'owner', actorRole: 'owner', email: 'a@example.test', role: 'keeper' }).status).toBe(201);
    fs.rmSync(root, { recursive: true, force: true });
  });

  test('keeps acceptance invalid when local auth is enabled but Auth v2 is disabled', () => {
    const instance = createInvitationService({ db: new Database(':memory:'), authV2Enabled: false, localAuthEnabled: () => true });
    expect(instance.accept({ token: 'bad' }).status).toBe(503);
  });

  test('covers disabled list, missing persistent storage, default Local Auth, and malformed acceptance paths', () => {
    const disabled = createInvitationService({ db: new Database(':memory:'), authV2Enabled: false });
    expect(disabled.list()).toEqual([]);
    expect(disabled.revoke('any', 'owner').status).toBe(503);
    expect(disabled.accept({ token: 'bad' }).status).toBe(503);
    const missing = createInvitationService({ authV2Enabled: true, deliveryHook: () => ({ status: 'queued' }) });
    expect(() => missing.open()).toThrow(expect.objectContaining({ code: 'AUTH_DB_REQUIRED' }));
    const defaultAuth = createInvitationService({ db: new Database(':memory:'), authV2Enabled: true, deliveryHook: () => ({ status: 'queued' }) });
    expect(defaultAuth.issue({ actorId: 'owner', actorRole: 'owner', email: 'a@example.test', role: 'keeper' }).status).toBe(201);
    expect(defaultAuth.accept({}).status).toBe(400);
    expect(defaultAuth.accept().status).toBe(400);
    expect(defaultAuth.accept({ token: 'v1.00000000-0000-0000-0000-000000000000.aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' }).status).toBe(400);
  });

  test('rejects a corrupted invitation schema after migration', () => {
    const db = new Database(':memory:');
    db.exec('CREATE TABLE tt_auth_migration (id TEXT PRIMARY KEY, applied_at_ms INTEGER NOT NULL)');
    db.prepare('INSERT INTO tt_auth_migration(id, applied_at_ms) VALUES (?,?)').run('invitation_objects_v1', 0);
    const broken = createInvitationService({ db, authV2Enabled: true, deliveryHook: () => ({ status: 'queued' }) });
    try {
      broken.issue({ actorId: 'owner', actorRole: 'owner', email: 'a@example.test', role: 'keeper' });
      throw new Error('expected schema validation failure');
    } catch (err) {
      expect(err.code).toBe('AUTH_SCHEMA_INVALID');
    }
  });

  test('rolls back and rethrows when a statement inside a transaction fails', () => {
    const { instance } = service();
    const db = instance.open();
    const originalPrepare = db.prepare.bind(db);
    const rollback = jest.spyOn(db, 'exec');
    jest.spyOn(db, 'prepare').mockImplementation(sql => {
      if (/INSERT INTO tt_auth_invitations/.test(sql)) throw new Error('insert exploded');
      return originalPrepare(sql);
    });
    expect(() => instance.issue({ actorId: 'owner-1', actorRole: 'owner', email: 'a@example.test', role: 'keeper' })).toThrow('insert exploded');
    expect(rollback).toHaveBeenCalledWith('ROLLBACK');
    expect(instance.open().prepare('SELECT COUNT(*) AS count FROM tt_auth_invitations').get().count).toBe(0);
  });

  test('refuses to re-invite an email that already has an accepted account', () => {
    const { instance, deliveryHook } = service();
    instance.issue({ actorId: 'owner-1', actorRole: 'owner', email: 'a@example.test', role: 'demo' });
    const token = deliveryHook.mock.calls[0][0].token;
    expect(instance.accept({ token }).status).toBe(201);
    const result = instance.issue({ actorId: 'owner-1', actorRole: 'owner', email: 'a@example.test', role: 'keeper' });
    expect(result).toEqual({ status: 409, body: { error: 'An account already exists for this email.', code: 'INVITATION_ALREADY_ACCEPTED' } });
    // The doomed second invitation is never created or delivered.
    expect(instance.list().filter(row => row.lifecycleStatus !== 'accepted')).toHaveLength(0);
  });

  test('rolls back and rethrows when the migration itself fails mid-transaction', () => {
    const db = new Database(':memory:');
    const instance = createInvitationService({ db, authV2Enabled: true, deliveryHook: () => ({ status: 'queued' }) });
    const originalExec = db.exec.bind(db);
    jest.spyOn(db, 'exec').mockImplementation(sql => {
      if (/CREATE TABLE IF NOT EXISTS tt_auth_invitations/.test(sql)) throw new Error('migration exploded');
      return originalExec(sql);
    });
    expect(() => instance.open()).toThrow('migration exploded');
  });

  test('fails closed with a sanitized storage error when the auth database path is not secure', () => {
    const instance = createInvitationService({
      dbPath: '/notes/auth/auth.db',
      authV2Enabled: true,
      deliveryHook: () => ({ status: 'queued' }),
      fs: { lstatSync: () => ({ isSymbolicLink: () => true, isDirectory: () => false, isFile: () => false, mode: 0o120777 }), mkdirSync: () => {}, chmodSync: () => {} },
      Database: function FakeDatabase() { this.pragma = () => {}; }
    });
    expect(() => instance.open()).toThrow(expect.objectContaining({ code: 'AUTH_STORAGE_INSECURE' }));
  });

  test('rejects a migrated schema whose table columns are malformed', () => {
    const db = new Database(':memory:');
    db.exec('CREATE TABLE tt_auth_migration (id TEXT PRIMARY KEY, applied_at_ms INTEGER NOT NULL)');
    // Same column count as the real table but a wrong name, so length alone cannot detect the drift.
    db.exec('CREATE TABLE tt_auth_invitations (id,token_hash,recipient_email,role,issued_by_user_id,lifecycle_status,delivery_status,created_at_ms,expires_at_ms,accepted_at_ms,revoked_at_ms,WRONG_NAME)');
    db.exec('CREATE TABLE tt_invited_accounts (id, invitation_id, email, role, status, created_at_ms, activation_started_at_ms, activated_at_ms, local_auth_user_id)');
    db.prepare('INSERT INTO tt_auth_migration(id, applied_at_ms) VALUES (?,?)').run('invitation_objects_v1', 0);
    db.prepare('INSERT INTO tt_auth_migration(id, applied_at_ms) VALUES (?,?)').run('invited_account_activation_v1', 0);
    const broken = createInvitationService({ db, authV2Enabled: true, deliveryHook: () => ({ status: 'queued' }) });
    expect(() => broken.open()).toThrow(expect.objectContaining({ code: 'AUTH_SCHEMA_INVALID' }));
  });

  test('rejects a migrated schema with missing tables', () => {
    const db = new Database(':memory:');
    db.exec('CREATE TABLE tt_auth_migration (id TEXT PRIMARY KEY, applied_at_ms INTEGER NOT NULL)');
    db.exec('CREATE TABLE tt_invited_accounts (id, invitation_id, email, role, status, created_at_ms, activation_started_at_ms, activated_at_ms, local_auth_user_id)');
    db.prepare('INSERT INTO tt_auth_migration(id, applied_at_ms) VALUES (?,?)').run('invitation_objects_v1', 0);
    db.prepare('INSERT INTO tt_auth_migration(id, applied_at_ms) VALUES (?,?)').run('invited_account_activation_v1', 0);
    const broken = createInvitationService({ db, authV2Enabled: true, deliveryHook: () => ({ status: 'queued' }) });
    expect(() => broken.open()).toThrow(expect.objectContaining({ code: 'AUTH_SCHEMA_INVALID' }));
  });

  test('audit-failure decoupling: audit log write failure does not block invitation issue, accept, or revoke', () => {
    const recordAuditEvent = jest.fn(() => {
      throw new Error('audit write failed');
    });
    const { instance, deliveryHook } = service({ recordAuditEvent });

    // 1. Issue invitation
    const issued = instance.issue({ actorId: 'owner-1', actorRole: 'owner', email: 'a@example.test', role: 'keeper' });
    expect(issued.status).toBe(201);
    expect(recordAuditEvent).toHaveBeenCalled();

    // 2. Accept invitation
    const token = deliveryHook.mock.calls[0][0].token;
    const accepted = instance.accept({ token });
    expect(accepted.status).toBe(201);

    // 3. Revoke invitation
    const issued2 = instance.issue({ actorId: 'owner-1', actorRole: 'owner', email: 'b@example.test', role: 'keeper' });
    const revoked = instance.revoke(issued2.body.id, 'owner', 'owner-1');
    expect(revoked.status).toBe(200);
  });

  test('rolled-back acceptance does not write to audit log', () => {
    const recordAuditEvent = jest.fn();
    const { instance, deliveryHook } = service({ recordAuditEvent });
    instance.issue({ actorId: 'owner-1', actorRole: 'owner', email: 'a@example.test', role: 'keeper' });
    const token = deliveryHook.mock.calls[0][0].token;

    // Mock database prepare to fail during accept transaction
    const db = instance.open();
    const originalPrepare = db.prepare.bind(db);
    jest.spyOn(db, 'prepare').mockImplementation(sql => {
      if (/INSERT INTO tt_invited_accounts/.test(sql)) {
        throw new Error('db insert failed');
      }
      return originalPrepare(sql);
    });

    expect(() => instance.accept({ token })).toThrow('db insert failed');

    // Verify that recordAuditEvent was NOT called for accept
    const acceptCalls = recordAuditEvent.mock.calls.filter(call => call[0].event === 'invitation_accept');
    expect(acceptCalls).toHaveLength(0);
  });

  test('outbox read failure, JSON parse failure, and drainOutbox failure logging', () => {
    const recordAuditEvent = jest.fn();
    const logger = { error: jest.fn() };
    const { instance, deliveryHook } = service({ recordAuditEvent, logger });

    // 1. Outbox read failure
    const db = instance.open();
    const originalPrepare = db.prepare.bind(db);
    let prepareSpy = jest.spyOn(db, 'prepare').mockImplementation(sql => {
      if (/SELECT id, event_data, created_at_ms FROM tt_audit_outbox/.test(sql)) {
        throw { message: 'outbox read failed' };
      }
      return originalPrepare(sql);
    });

    instance.issue({ actorId: 'owner-1', actorRole: 'owner', email: 'a@example.test', role: 'keeper' });
    expect(logger.error).toHaveBeenCalledWith('Failed to read audit outbox:', 'UNKNOWN_ERROR');

    prepareSpy.mockRestore();
    logger.error.mockClear();

    // Test read failure with Error object
    prepareSpy = jest.spyOn(db, 'prepare').mockImplementation(sql => {
      if (/SELECT id, event_data, created_at_ms FROM tt_audit_outbox/.test(sql)) {
        throw new Error('outbox read failed');
      }
      return originalPrepare(sql);
    });

    instance.issue({ actorId: 'owner-1', actorRole: 'owner', email: 'a2@example.test', role: 'keeper' });
    expect(logger.error).toHaveBeenCalledWith('Failed to read audit outbox:', 'Error');

    prepareSpy.mockRestore();
    logger.error.mockClear();

    // 2. Outbox JSON parse failure
    db.prepare('INSERT INTO tt_audit_outbox (event_data, created_at_ms) VALUES (?, ?)').run('invalid_json', Date.now());
    // Trigger drainOutbox by issuing another invitation
    instance.issue({ actorId: 'owner-1', actorRole: 'owner', email: 'b@example.test', role: 'keeper' });
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('Failed to drain audit event'), 'SyntaxError');

    logger.error.mockClear();

    // 3. recordAuditEvent throws an object without code/name
    recordAuditEvent.mockImplementationOnce(() => {
      throw { message: 'failed' };
    });
    instance.issue({ actorId: 'owner-1', actorRole: 'owner', email: 'c@example.test', role: 'keeper' });
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('Failed to drain audit event'), 'UNKNOWN_ERROR');

    logger.error.mockClear();
  });

  test('supersedes an active invitation when a new one is issued and delivered successfully', () => {
    const recordAuditEvent = jest.fn();
    const { instance, deliveryHook } = service({ recordAuditEvent });

    // Issue first invitation
    const issued1 = instance.issue({ actorId: 'owner-1', actorRole: 'owner', email: 'a@example.test', role: 'keeper' });
    expect(issued1.status).toBe(201);

    // Issue second invitation to the same email
    const issued2 = instance.issue({ actorId: 'owner-1', actorRole: 'owner', email: 'a@example.test', role: 'demo' });
    expect(issued2.status).toBe(201);

    // Verify that the first invitation is superseded
    const list = instance.list();
    const first = list.find(row => row.id === issued1.body.id);
    expect(first.lifecycleStatus).toBe('superseded');

    // Verify that invitation_supersede was recorded
    const supersedeCalls = recordAuditEvent.mock.calls.filter(call => call[0].event === 'invitation_supersede');
    expect(supersedeCalls).toHaveLength(1);
    expect(supersedeCalls[0][0]).toMatchObject({
      event: 'invitation_supersede',
      actorUserId: 'owner-1',
      outcome: 'success',
      invitationId: issued1.body.id,
      role: 'keeper'
    });
  });

  test('drain passes the stored occurrence timestamp and a stable eventId to the recorder', () => {
    const recordAuditEvent = jest.fn();
    const { instance } = service({ recordAuditEvent, now: () => Date.parse('2026-03-03T03:03:03.000Z') });
    instance.issue({ actorId: 'owner-1', actorRole: 'owner', email: 'ts@example.test', role: 'keeper' });
    const issueCall = recordAuditEvent.mock.calls.find(c => c[0].event === 'invitation_issue')[0];
    expect(issueCall.now).toEqual(new Date('2026-03-03T03:03:03.000Z'));
    expect(issueCall.eventId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
  });

  test('upgrades a pre-existing A2-08 database that lacks the audit outbox', () => {
    // Simulate an A2-08 schema: invitation_objects_v1 applied, no tt_audit_outbox table.
    const db = new Database(':memory:');
    db.exec('CREATE TABLE tt_auth_migration (id TEXT PRIMARY KEY, applied_at_ms INTEGER NOT NULL)');
    db.exec(`CREATE TABLE tt_auth_invitations (
      id TEXT PRIMARY KEY, token_hash BLOB NOT NULL UNIQUE CHECK(length(token_hash)=32),
      recipient_email TEXT NOT NULL, role TEXT NOT NULL CHECK(role IN ('keeper','demo')),
      issued_by_user_id TEXT NOT NULL, lifecycle_status TEXT NOT NULL CHECK(lifecycle_status IN ('pending_delivery','active','delivery_failed','superseded','revoked','accepted')),
      delivery_status TEXT NOT NULL CHECK(delivery_status IN ('pending','queued','sent','failed')),
      created_at_ms INTEGER NOT NULL, expires_at_ms INTEGER NOT NULL,
      accepted_at_ms INTEGER, revoked_at_ms INTEGER, superseded_at_ms INTEGER
    )`);
    db.exec(`CREATE TABLE tt_invited_accounts (
      id TEXT PRIMARY KEY, invitation_id TEXT NOT NULL UNIQUE REFERENCES tt_auth_invitations(id),
      email TEXT NOT NULL UNIQUE, role TEXT NOT NULL CHECK(role IN ('keeper','demo')),
      status TEXT NOT NULL CHECK(status='pending_verification'), created_at_ms INTEGER NOT NULL
    )`);
    db.prepare('INSERT INTO tt_auth_migration(id, applied_at_ms) VALUES (?,?)').run('invitation_objects_v1', Date.now());
    expect(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='tt_audit_outbox'").get()).toBeUndefined();

    const recordAuditEvent = jest.fn();
    const instance = createInvitationService({ db, authV2Enabled: true, localAuthEnabled: () => true, now: () => Date.parse('2026-01-01T00:00:00.000Z'), deliveryHook: jest.fn(() => ({ status: 'queued' })), recordAuditEvent });
    // open() runs schema()/migrations and shape validation without throwing.
    expect(() => instance.open()).not.toThrow();
    expect(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='tt_audit_outbox'").get()).toMatchObject({ name: 'tt_audit_outbox' });
    // And the service works end-to-end on the upgraded DB.
    expect(instance.issue({ actorId: 'owner-1', actorRole: 'owner', email: 'u@example.test', role: 'keeper' }).status).toBe(201);
  });

  test('audit outbox migration failure rolls back and rethrows', () => {
    const db = new Database(':memory:');
    const realExec = db.exec.bind(db);
    jest.spyOn(db, 'exec').mockImplementation(sql => {
      if (/CREATE TABLE IF NOT EXISTS tt_audit_outbox/.test(sql)) {
        throw new Error('outbox create failed');
      }
      return realExec(sql);
    });
    const instance = createInvitationService({ db, authV2Enabled: true, localAuthEnabled: () => true });
    expect(() => instance.open()).toThrow('outbox create failed');
  });

  test('outbox drain is idempotent when the row delete fails after a successful append', () => {
    const notesDir = fs.mkdtempSync(path.join(os.tmpdir(), 'inv-outbox-'));
    const { auditLogPath, readAuditLog } = require('../lib/auth-audit');
    // Real audit recorder (derived from notesDir), in-memory invitation DB.
    const { instance } = service({ notesDir });
    const db = instance.open();

    // Fail the outbox DELETE so drained rows survive and are retried on later drains.
    const realPrepare = db.prepare.bind(db);
    let failDelete = true;
    const spy = jest.spyOn(db, 'prepare').mockImplementation(sql => {
      if (failDelete && /DELETE FROM tt_audit_outbox/.test(sql)) {
        return { run: () => { throw new Error('delete failed'); } };
      }
      return realPrepare(sql);
    });

    instance.issue({ actorId: 'owner-1', actorRole: 'owner', email: 'retry@example.test', role: 'keeper' });

    // Allow deletes again and trigger another drain; surviving rows are re-appended with their
    // stable eventIds, so the persisted audit log must not gain duplicates.
    failDelete = false;
    spy.mockRestore();
    instance.revoke('does-not-exist', 'owner', 'owner-1'); // triggers drainOutbox, no new events

    const records = readAuditLog(notesDir);
    expect(records.filter(r => r.event === 'invitation_issue')).toHaveLength(1);
    expect(records.filter(r => r.event === 'invitation_activation')).toHaveLength(1);
    // Outbox fully drained once deletes succeed.
    expect(db.prepare('SELECT COUNT(*) AS n FROM tt_audit_outbox').get().n).toBe(0);
    void auditLogPath;
  });

});
