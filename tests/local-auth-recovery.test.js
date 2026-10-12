'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const {
  SESSION_COOKIE,
  authStatePath,
  emptyState,
  loadState,
  saveState,
  createPasswordRecord,
  createUser,
  setUserPassword,
  revokeUserSessions,
  createSession,
  createLocalAuthService
} = require('../lib/local-auth');
const { ensureAuthStorage } = require('../lib/auth-bootstrap');
const { writeRecoveryMarker, readRecoveryMarker, recoveryTransactionPath } = require('../lib/auth-recovery');
const { RECOVERY_EVENT, RECOVERY_OUTCOMES } = require('../lib/auth-audit');
const { trackTempDir, cleanupTempDirs } = require('./temp-dir-cleanup')(fs);

afterAll(cleanupTempDirs);

function tempDir(prefix = 'local-auth-recovery-') {
  return trackTempDir(path.join(os.tmpdir(), prefix));
}
describe('local-auth service recovery (Amora 2.0 A2-04 interim break-glass reset)', () => {
  function setupService() {
    const notesDir = tempDir();
    const storage = ensureAuthStorage(notesDir, { token: 'setup-token' });
    return {
      notesDir,
      storage,
      service: createLocalAuthService({ notesDir, setupTokenFile: storage.setupTokenFile })
    };
  }

  function setUpAdmin(service) {
    return service.setup({
      setupToken: 'setup-token',
      username: 'Admin',
      email: 'admin@example.com',
      password: 'original-long-password',
      confirmPassword: 'original-long-password'
    });
  }

  test('resets the password, revokes every session, and rotates the setup token without ever returning it', () => {
    const { service, storage } = setupService();
    const setup = setUpAdmin(service);
    const oldCookie = setup.token;
    const oldToken = fs.readFileSync(storage.setupTokenFile, 'utf8').trim();

    const result = service.recover({
      setupToken: oldToken,
      identifier: 'admin@example.com',
      password: 'recovered-long-password',
      confirmPassword: 'recovered-long-password'
    });

    expect(result.status).toBe(200);
    expect(result.body).toEqual({ success: true });
    expect(result).not.toHaveProperty('token');
    expect(JSON.stringify(result.body)).not.toContain(oldToken);

    // Old session is revoked.
    const staleReq = { headers: { cookie: `${SESSION_COOKIE}=${encodeURIComponent(oldCookie)}` } };
    expect(service.sessionFromRequest(staleReq)).toBeNull();

    // Old password no longer works; new password does.
    expect(service.login({ email: 'admin@example.com', password: 'original-long-password' })).toMatchObject({ status: 401 });
    expect(service.login({ email: 'admin@example.com', password: 'recovered-long-password' })).toMatchObject({ status: 200 });

    // The setup token file was rotated in place, atomically, and never leaked in the response.
    const newToken = fs.readFileSync(storage.setupTokenFile, 'utf8').trim();
    expect(newToken).not.toBe(oldToken);
    expect(fs.statSync(storage.setupTokenFile).mode & 0o777).toBe(0o600);

    // The old token can no longer be replayed for a second recovery; the new one works.
    expect(service.recover({
      setupToken: oldToken,
      identifier: 'admin@example.com',
      password: 'third-long-password',
      confirmPassword: 'third-long-password'
    })).toMatchObject({ status: 401, body: { code: 'INVALID_RECOVERY_REQUEST' } });
    expect(service.recover({
      setupToken: newToken,
      identifier: 'admin@example.com',
      password: 'fourth-long-password',
      confirmPassword: 'fourth-long-password'
    })).toMatchObject({ status: 200 });
  });

  test('recovers by username identifier as well as by email identifier', () => {
    const { service, storage } = setupService();
    setUpAdmin(service);
    const token = fs.readFileSync(storage.setupTokenFile, 'utf8').trim();
    const result = service.recover({
      setupToken: token,
      identifier: 'Admin',
      password: 'recovered-long-password',
      confirmPassword: 'recovered-long-password'
    });
    expect(result.status).toBe(200);
    expect(service.login({ username: 'admin', password: 'recovered-long-password' })).toMatchObject({ status: 200 });
  });

  test('returns a byte-identical non-enumerating response for an invalid token and an unknown account', () => {
    const { service, storage } = setupService();
    setUpAdmin(service);
    const token = fs.readFileSync(storage.setupTokenFile, 'utf8').trim();

    const wrongToken = service.recover({
      setupToken: 'not-the-real-token',
      identifier: 'admin@example.com',
      password: 'recovered-long-password',
      confirmPassword: 'recovered-long-password'
    });
    const wrongIdentifier = service.recover({
      setupToken: token,
      identifier: 'nobody@example.com',
      password: 'recovered-long-password',
      confirmPassword: 'recovered-long-password'
    });
    const missingBoth = service.recover(null);

    expect(wrongToken).toMatchObject({ status: 401, body: { error: 'Invalid recovery token or account.', code: 'INVALID_RECOVERY_REQUEST' } });
    expect(JSON.stringify(wrongToken)).toBe(JSON.stringify(wrongIdentifier));
    expect(JSON.stringify(wrongToken)).toBe(JSON.stringify(missingBoth));

    // Neither branch mutated any state: the legitimate token/account still recovers cleanly.
    expect(service.recover({
      setupToken: token,
      identifier: 'admin@example.com',
      password: 'recovered-long-password',
      confirmPassword: 'recovered-long-password'
    })).toMatchObject({ status: 200 });
  });

  test('refuses setup-token recovery for a non-Owner (Keeper) account, non-enumeratingly and without mutation', () => {
    const { service, storage, notesDir } = setupService();
    setUpAdmin(service); // canonical Owner: admin@example.com (role admin)
    const token = fs.readFileSync(storage.setupTokenFile, 'utf8').trim();

    // An invited Keeper (as SG-02 activation would create) exists alongside the Owner.
    const statePath = authStatePath(notesDir);
    const state = loadState(statePath);
    state.users.push({
      id: 'keeper-1', invitationId: 'inv-1', username: 'keeper@example.test', email: 'keeper@example.test',
      role: 'keeper', createdAt: new Date().toISOString(), password: createPasswordRecord('keeper-long-password')
    });
    saveState(statePath, state);

    // The host-held setup token must NOT reset the Keeper, and the refusal is byte-identical to a
    // bad-token attempt so it cannot be used to probe which identifiers are non-Owner accounts.
    const nonOwner = service.recover({ setupToken: token, identifier: 'keeper@example.test', password: 'attacker-long-password', confirmPassword: 'attacker-long-password' });
    const badToken = service.recover({ setupToken: 'not-the-real-token', identifier: 'keeper@example.test', password: 'attacker-long-password', confirmPassword: 'attacker-long-password' });
    expect(nonOwner).toMatchObject({ status: 401, body: { code: 'INVALID_RECOVERY_REQUEST' } });
    expect(JSON.stringify(nonOwner)).toBe(JSON.stringify(badToken));

    // The Keeper's password is unchanged, and the Owner can still recover with the same token.
    expect(service.login({ email: 'keeper@example.test', password: 'keeper-long-password' })).toMatchObject({ status: 200 });
    expect(service.recover({ setupToken: token, identifier: 'admin@example.com', password: 'owner-recovered-password', confirmPassword: 'owner-recovered-password' })).toMatchObject({ status: 200 });
  });

  test('rejects a password confirmation mismatch only after token and account are proven valid', () => {
    const { service, storage } = setupService();
    setUpAdmin(service);
    const token = fs.readFileSync(storage.setupTokenFile, 'utf8').trim();
    const result = service.recover({
      setupToken: token,
      identifier: 'admin@example.com',
      password: 'recovered-long-password',
      confirmPassword: 'different-long-password'
    });
    expect(result).toMatchObject({ status: 400, body: { code: 'PASSWORD_CONFIRMATION_MISMATCH' } });
    // The token must still be live afterward -- a confirmation mismatch is not a completed
    // recovery and must not rotate anything.
    expect(fs.readFileSync(storage.setupTokenFile, 'utf8').trim()).toBe(token);
  });

  test('enforces the same password policy as setup/login', () => {
    const { service, storage } = setupService();
    setUpAdmin(service);
    const token = fs.readFileSync(storage.setupTokenFile, 'utf8').trim();
    const result = service.recover({
      setupToken: token,
      identifier: 'admin@example.com',
      password: 'short',
      confirmPassword: 'short'
    });
    expect(result).toMatchObject({ status: 400, body: { code: 'WEAK_PASSWORD' } });
    expect(fs.readFileSync(storage.setupTokenFile, 'utf8').trim()).toBe(token);
  });

  test('rate-limits repeated attempts against a single identifier, independent of the global cap', () => {
    const { service } = setupService();
    setUpAdmin(service);
    const attempt = () => service.recover({
      setupToken: 'wrong',
      identifier: 'admin@example.com',
      password: 'x-long-enough-password',
      confirmPassword: 'x-long-enough-password'
    }).status;
    const statuses = [attempt(), attempt(), attempt(), attempt(), attempt(), attempt()];
    expect(statuses).toEqual([401, 401, 401, 401, 401, 429]);
  });

  test('recovery identifier rate limiting is normalized (case/whitespace-insensitive) like login', () => {
    const { service } = setupService();
    setUpAdmin(service);
    const attempt = identifier => service.recover({
      setupToken: 'wrong',
      identifier,
      password: 'x-long-enough-password',
      confirmPassword: 'x-long-enough-password'
    }).status;
    const variants = ['admin@example.com', 'ADMIN@EXAMPLE.COM', ' Admin@Example.com ', 'admin@example.com', 'admin@example.com', 'ADMIN@EXAMPLE.COM'];
    const statuses = variants.map(attempt);
    expect(statuses).toEqual([401, 401, 401, 401, 401, 429]);
  });

  test('rate-limits globally across many distinct identifiers, independent of any single identifier cap', () => {
    const { service } = setupService();
    setUpAdmin(service);
    const attempt = identifier => service.recover({
      setupToken: 'wrong',
      identifier,
      password: 'x-long-enough-password',
      confirmPassword: 'x-long-enough-password'
    }).status;
    const statuses = [];
    for (let i = 0; i < 10; i += 1) {
      statuses.push(attempt(`user-${i}@example.com`));
    }
    // Ten distinct identifiers, one attempt each: no single identifier bucket (max 5) is anywhere
    // near tripped, so every one of these must be allowed through to the token check.
    expect(statuses).toEqual(new Array(10).fill(401));
    // The 11th call, regardless of identifier, is the global cap's turn to trip.
    expect(attempt('user-99@example.com')).toBe(429);
  });

  test('a transaction failure still spends the identifier rate-limit attempt (no free retry)', () => {
    const { service, storage } = setupService();
    setUpAdmin(service);
    const token = fs.readFileSync(storage.setupTokenFile, 'utf8').trim();
    const originalOpenSync = fs.openSync.bind(fs);
    const spy = jest.spyOn(fs, 'openSync').mockImplementation((filePath, ...rest) => {
      if (String(filePath).includes('local-auth.json')) {
        throw new Error('simulated disk failure while applying recovered auth state');
      }
      return originalOpenSync(filePath, ...rest);
    });
    try {
      expect(() => service.recover({
        setupToken: token,
        identifier: 'admin@example.com',
        password: 'recovered-long-password',
        confirmPassword: 'recovered-long-password'
      })).toThrow('simulated disk failure while applying recovered auth state');
    } finally {
      spy.mockRestore();
    }
    const attempt = () => service.recover({
      setupToken: 'wrong',
      identifier: 'admin@example.com',
      password: 'x-long-enough-password',
      confirmPassword: 'x-long-enough-password'
    }).status;
    // Exactly 4 more allowed attempts remain (5 total minus the 1 already spent by the failed
    // transaction above), then the 5th additional call trips the identifier limiter.
    expect([attempt(), attempt(), attempt(), attempt(), attempt()]).toEqual([401, 401, 401, 401, 429]);
  });

  test('a non-crash failure isolated to phase C (token rotation) leaves the old token live but is self-healed by the very next recovery call, with no restart', () => {
    const { service, storage, notesDir } = setupService();
    setUpAdmin(service);
    const oldToken = fs.readFileSync(storage.setupTokenFile, 'utf8').trim();
    const originalRenameSync = fs.renameSync.bind(fs);
    // Target only phase C's atomic rename (tmp -> setup-token.txt); phase A's marker rename and
    // phase B's state-file rename must land for real, so the transaction fails exactly where the
    // sub-agent's finding was scoped to: after auth state already changed, before the token did.
    const spy = jest.spyOn(fs, 'renameSync').mockImplementation((src, dest) => {
      if (String(dest) === storage.setupTokenFile) {
        throw new Error('simulated disk failure while rotating the setup token');
      }
      return originalRenameSync(src, dest);
    });
    try {
      expect(() => service.recover({
        setupToken: oldToken,
        identifier: 'admin@example.com',
        password: 'recovered-long-password',
        confirmPassword: 'recovered-long-password'
      })).toThrow('simulated disk failure while rotating the setup token');
    } finally {
      spy.mockRestore();
    }

    // Phase B already landed for real: the password changed and sessions were revoked even
    // though the overall transaction is not yet complete.
    expect(service.login({ email: 'admin@example.com', password: 'recovered-long-password' })).toMatchObject({ status: 200 });
    // Phase C never ran: the old token is still the one on disk, and a marker is still pending —
    // without self-heal, this old token would stay replayable for the rest of this process's
    // life, exactly as the sub-agent's finding described.
    expect(fs.readFileSync(storage.setupTokenFile, 'utf8').trim()).toBe(oldToken);
    const pendingMarker = readRecoveryMarker(recoveryTransactionPath(notesDir));
    expect(pendingMarker).not.toBeNull();
    const resumedToken = pendingMarker.newToken;

    // The very next call to recover() — even one that is itself invalid — must finish the
    // stranded transaction as a side effect, before it evaluates its own request at all.
    const followUp = service.recover({
      setupToken: 'not-the-right-token',
      identifier: 'admin@example.com',
      password: 'x-long-enough-password',
      confirmPassword: 'x-long-enough-password'
    });
    expect(followUp).toMatchObject({ status: 401, body: { code: 'INVALID_RECOVERY_REQUEST' } });
    expect(readRecoveryMarker(recoveryTransactionPath(notesDir))).toBeNull();
    expect(fs.readFileSync(storage.setupTokenFile, 'utf8').trim()).toBe(resumedToken);
    // The old token — live only because of the earlier failure — is now finally dead.
    expect(service.recover({
      setupToken: oldToken,
      identifier: 'admin@example.com',
      password: 'y-long-enough-password',
      confirmPassword: 'y-long-enough-password'
    })).toMatchObject({ status: 401, body: { code: 'INVALID_RECOVERY_REQUEST' } });
  });

  test('selectively revokes only the recovered owner\'s sessions when multiple accounts exist', () => {
    const notesDir = tempDir();
    const storage = ensureAuthStorage(notesDir, { token: 'setup-token' });
    const stateFile = path.join(notesDir, 'auth', 'state.json');
    const ownerA = createUser(emptyState(), { username: 'owner-a', email: 'owner-a@example.com', password: 'owner-a-long-password' });
    const ownerB = createUser(ownerA.state, { username: 'owner-b', email: 'owner-b@example.com', password: 'owner-b-long-password' });
    const sessionA1 = createSession(ownerB.state, ownerA.user.id);
    const sessionA2 = createSession(sessionA1.state, ownerA.user.id);
    const sessionB1 = createSession(sessionA2.state, ownerB.user.id);
    saveState(stateFile, sessionB1.state);

    const service = createLocalAuthService({ notesDir, setupTokenFile: storage.setupTokenFile, stateFile });
    const token = fs.readFileSync(storage.setupTokenFile, 'utf8').trim();
    const result = service.recover({
      setupToken: token,
      identifier: 'owner-a@example.com',
      password: 'owner-a-recovered-password',
      confirmPassword: 'owner-a-recovered-password'
    });
    expect(result.status).toBe(200);

    const reqFor = tok => ({ headers: { cookie: `${SESSION_COOKIE}=${encodeURIComponent(tok)}` } });
    expect(service.sessionFromRequest(reqFor(sessionA1.token))).toBeNull();
    expect(service.sessionFromRequest(reqFor(sessionA2.token))).toBeNull();
    expect(service.sessionFromRequest(reqFor(sessionB1.token))).not.toBeNull();
    expect(service.login({ email: 'owner-b@example.com', password: 'owner-b-long-password' })).toMatchObject({ status: 200 });
    expect(service.login({ email: 'owner-a@example.com', password: 'owner-a-recovered-password' })).toMatchObject({ status: 200 });
  });

  test('a fresh service construction deterministically completes a recovery transaction left behind by a crashed process', () => {
    const notesDir = tempDir();
    const storage = ensureAuthStorage(notesDir, { token: 'setup-token' });
    const stateFile = path.join(notesDir, 'auth', 'state.json');
    const created = createUser(emptyState(), { username: 'admin', email: 'admin@example.com', password: 'original-long-password' });
    const withSession = createSession(created.state, created.user.id);
    saveState(stateFile, withSession.state);

    // Simulate a process that had already durably recorded the recovery marker (phase A) but
    // crashed before applying it to local-auth.json or setup-token.txt.
    const newPasswordRecord = createPasswordRecord('recovered-long-password');
    const marker = {
      userId: created.user.id,
      passwordRecord: newPasswordRecord,
      newToken: 'r'.repeat(43),
      startedAt: new Date().toISOString()
    };
    writeRecoveryMarker(recoveryTransactionPath(notesDir), marker);

    const service = createLocalAuthService({ notesDir, setupTokenFile: storage.setupTokenFile, stateFile });

    expect(readRecoveryMarker(recoveryTransactionPath(notesDir))).toBeNull();
    expect(fs.readFileSync(storage.setupTokenFile, 'utf8').trim()).toBe('r'.repeat(43));
    expect(service.login({ email: 'admin@example.com', password: 'recovered-long-password' })).toMatchObject({ status: 200 });
    expect(service.login({ email: 'admin@example.com', password: 'original-long-password' })).toMatchObject({ status: 401 });
    const staleReq = { headers: { cookie: `${SESSION_COOKIE}=${encodeURIComponent(withSession.token)}` } };
    expect(service.sessionFromRequest(staleReq)).toBeNull();
  });

  test('resumes idempotently even when phase B already landed for real before the crash', () => {
    const notesDir = tempDir();
    const storage = ensureAuthStorage(notesDir, { token: 'setup-token' });
    const stateFile = path.join(notesDir, 'auth', 'state.json');
    const created = createUser(emptyState(), { username: 'admin', email: 'admin@example.com', password: 'original-long-password' });
    saveState(stateFile, created.state);

    const newPasswordRecord = createPasswordRecord('recovered-long-password');
    const marker = {
      userId: created.user.id,
      passwordRecord: newPasswordRecord,
      newToken: 'r'.repeat(43),
      startedAt: new Date().toISOString()
    };
    writeRecoveryMarker(recoveryTransactionPath(notesDir), marker);
    // Phase B's real effect already happened before the crash; the callback must tolerate being
    // replayed against a state that already reflects it.
    saveState(stateFile, setUserPassword(revokeUserSessions(loadState(stateFile), created.user.id), created.user.id, newPasswordRecord));

    const service = createLocalAuthService({ notesDir, setupTokenFile: storage.setupTokenFile, stateFile });

    expect(readRecoveryMarker(recoveryTransactionPath(notesDir))).toBeNull();
    expect(fs.readFileSync(storage.setupTokenFile, 'utf8').trim()).toBe('r'.repeat(43));
    expect(service.login({ email: 'admin@example.com', password: 'recovered-long-password' })).toMatchObject({ status: 200 });
  });

  describe('sanitized audit trail', () => {
    function setupServiceWithAudit() {
      const notesDir = tempDir();
      const storage = ensureAuthStorage(notesDir, { token: 'setup-token' });
      const recordAuditEvent = jest.fn();
      const service = createLocalAuthService({ notesDir, setupTokenFile: storage.setupTokenFile, recordAuditEvent });
      return { notesDir, storage, service, recordAuditEvent };
    }

    test('records success with the actor user id, and never with a token or password', () => {
      const { service, storage, recordAuditEvent } = setupServiceWithAudit();
      setUpAdmin(service);
      const token = fs.readFileSync(storage.setupTokenFile, 'utf8').trim();
      recordAuditEvent.mockClear();
      const result = service.recover({
        setupToken: token,
        identifier: 'admin@example.com',
        password: 'recovered-long-password',
        confirmPassword: 'recovered-long-password'
      });
      expect(result.status).toBe(200);
      expect(recordAuditEvent).toHaveBeenCalledTimes(1);
      const [call] = recordAuditEvent.mock.calls[0];
      expect(call.event).toBe(RECOVERY_EVENT);
      expect(call.outcome).toBe(RECOVERY_OUTCOMES.SUCCESS);
      expect(typeof call.actorUserId).toBe('string');
      expect(JSON.stringify(call)).not.toMatch(/token|password/i);
    });

    test('records invalid_credentials with no actor for both a bad token and an unknown account', () => {
      const { service, storage, recordAuditEvent } = setupServiceWithAudit();
      setUpAdmin(service);
      const token = fs.readFileSync(storage.setupTokenFile, 'utf8').trim();
      recordAuditEvent.mockClear();
      service.recover({ setupToken: 'wrong', identifier: 'admin@example.com', password: 'x', confirmPassword: 'x' });
      expect(recordAuditEvent).toHaveBeenLastCalledWith({ event: RECOVERY_EVENT, outcome: RECOVERY_OUTCOMES.INVALID_CREDENTIALS });
      recordAuditEvent.mockClear();
      service.recover({ setupToken: token, identifier: 'nobody@example.com', password: 'x', confirmPassword: 'x' });
      expect(recordAuditEvent).toHaveBeenLastCalledWith({ event: RECOVERY_EVENT, outcome: RECOVERY_OUTCOMES.INVALID_CREDENTIALS });
    });

    test('records invalid_password with the actor user id for both a confirmation mismatch and a weak password', () => {
      const { service, storage, recordAuditEvent } = setupServiceWithAudit();
      setUpAdmin(service);
      const token = fs.readFileSync(storage.setupTokenFile, 'utf8').trim();
      recordAuditEvent.mockClear();
      service.recover({ setupToken: token, identifier: 'admin@example.com', password: 'recovered-long-password', confirmPassword: 'different-long-password' });
      expect(recordAuditEvent).toHaveBeenCalledTimes(1);
      expect(recordAuditEvent.mock.calls[0][0]).toMatchObject({ event: RECOVERY_EVENT, outcome: RECOVERY_OUTCOMES.INVALID_PASSWORD });
      expect(typeof recordAuditEvent.mock.calls[0][0].actorUserId).toBe('string');
      recordAuditEvent.mockClear();
      service.recover({ setupToken: token, identifier: 'admin@example.com', password: 'short', confirmPassword: 'short' });
      expect(recordAuditEvent.mock.calls[0][0]).toMatchObject({ event: RECOVERY_EVENT, outcome: RECOVERY_OUTCOMES.INVALID_PASSWORD });
    });

    test('records transaction_failed with the actor user id when a phase throws, and never with a token or password', () => {
      const { service, storage, recordAuditEvent } = setupServiceWithAudit();
      setUpAdmin(service);
      const token = fs.readFileSync(storage.setupTokenFile, 'utf8').trim();
      const originalRenameSync = fs.renameSync.bind(fs);
      const spy = jest.spyOn(fs, 'renameSync').mockImplementation((src, dest) => {
        if (String(dest) === storage.setupTokenFile) {
          throw new Error('simulated disk failure while rotating the setup token');
        }
        return originalRenameSync(src, dest);
      });
      recordAuditEvent.mockClear();
      try {
        expect(() => service.recover({
          setupToken: token,
          identifier: 'admin@example.com',
          password: 'recovered-long-password',
          confirmPassword: 'recovered-long-password'
        })).toThrow('simulated disk failure while rotating the setup token');
      } finally {
        spy.mockRestore();
      }
      expect(recordAuditEvent).toHaveBeenCalledTimes(1);
      const [call] = recordAuditEvent.mock.calls[0];
      expect(call.event).toBe(RECOVERY_EVENT);
      expect(call.outcome).toBe(RECOVERY_OUTCOMES.TRANSACTION_FAILED);
      expect(typeof call.actorUserId).toBe('string');
      expect(JSON.stringify(call)).not.toMatch(/token|password/i);
    });

    test('records rate_limited with no actor for both the global and per-identifier caps', () => {
      const { service, recordAuditEvent } = setupServiceWithAudit();
      setUpAdmin(service);
      for (let i = 0; i < 5; i += 1) {
        service.recover({ setupToken: 'wrong', identifier: 'admin@example.com', password: 'x', confirmPassword: 'x' });
      }
      recordAuditEvent.mockClear();
      service.recover({ setupToken: 'wrong', identifier: 'admin@example.com', password: 'x', confirmPassword: 'x' });
      expect(recordAuditEvent).toHaveBeenLastCalledWith({ event: RECOVERY_EVENT, outcome: RECOVERY_OUTCOMES.RATE_LIMITED });

      const globalOnly = setupServiceWithAudit();
      setUpAdmin(globalOnly.service);
      for (let i = 0; i < 10; i += 1) {
        globalOnly.service.recover({ setupToken: 'wrong', identifier: `user-${i}@example.com`, password: 'x', confirmPassword: 'x' });
      }
      globalOnly.recordAuditEvent.mockClear();
      globalOnly.service.recover({ setupToken: 'wrong', identifier: 'user-99@example.com', password: 'x', confirmPassword: 'x' });
      expect(globalOnly.recordAuditEvent).toHaveBeenLastCalledWith({ event: RECOVERY_EVENT, outcome: RECOVERY_OUTCOMES.RATE_LIMITED });
    });
  });

  describe('invited account activation and bindings', () => {
    test('activateInvitedAccount requires an existing owner and fails closed without one', () => {
      const { service } = setupService();
      // No owner has been set up yet: an invited account must never become the first user.
      expect(() => service.activateInvitedAccount({
        invitationId: 'invite-1',
        id: 'user-1',
        email: 'keeper@example.test',
        role: 'keeper',
        password: 'password12345'
      })).toThrow('An owner account must exist before activating an invited account.');
    });

    test('activateInvitedAccount happy path, idempotency, and validations', () => {
      const { service } = setupService();
      service.setup({ setupToken: 'setup-token', email: 'owner@example.test', password: 'owner-long-password', confirmPassword: 'owner-long-password' });

      // 1. Happy path
      const user = service.activateInvitedAccount({
        invitationId: 'invite-1',
        id: 'user-1',
        email: 'keeper@example.test',
        role: 'keeper',
        password: 'password12345'
      });
      expect(user).toEqual({
        id: 'user-1',
        username: 'keeper@example.test',
        email: 'keeper@example.test',
        role: 'keeper',
        invitationId: 'invite-1'
      });

      // 2. Idempotent retry
      const userRetry = service.activateInvitedAccount({
        invitationId: 'invite-1',
        id: 'user-1',
        email: 'keeper@example.test',
        role: 'keeper',
        password: 'differentpassword'
      });
      expect(userRetry).toEqual(user);

      // 3. Idempotent retry with mismatching email/role throws
      expect(() => service.activateInvitedAccount({
        invitationId: 'invite-1',
        id: 'user-1',
        email: 'different@example.test',
        role: 'keeper',
        password: 'password12345'
      })).toThrow('Email or role mismatch for existing binding.');

      // 4. Invalid role
      expect(() => service.activateInvitedAccount({
        invitationId: 'invite-2',
        id: 'user-2',
        email: 'keeper2@example.test',
        role: 'admin',
        password: 'password12345'
      })).toThrow('Invalid role.');

      // 5. Invalid email
      expect(() => service.activateInvitedAccount({
        invitationId: 'invite-2',
        id: 'user-2',
        email: 'bademail',
        role: 'keeper',
        password: 'password12345'
      })).toThrow('A valid email address is required.');

      // 6. Weak password
      expect(() => service.activateInvitedAccount({
        invitationId: 'invite-2',
        id: 'user-2',
        email: 'keeper2@example.test',
        role: 'keeper',
        password: 'short'
      })).toThrow('Password must be at least 12 characters.');
    });

    test('activateInvitedAccount collision checks', () => {
      const { service } = setupService();
      service.setup({ setupToken: 'setup-token', email: 'owner@example.test', password: 'owner-long-password', confirmPassword: 'owner-long-password' });

      // Create a user first
      service.activateInvitedAccount({
        invitationId: 'invite-1',
        id: 'user-1',
        email: 'keeper@example.test',
        role: 'keeper',
        password: 'password12345'
      });

      // Email collision
      expect(() => service.activateInvitedAccount({
        invitationId: 'invite-2',
        id: 'user-2',
        email: 'keeper@example.test',
        role: 'keeper',
        password: 'password12345'
      })).toThrow('Email is already in use.');

      // User ID collision
      expect(() => service.activateInvitedAccount({
        invitationId: 'invite-2',
        id: 'user-1',
        email: 'keeper2@example.test',
        role: 'keeper',
        password: 'password12345'
      })).toThrow('User ID is already in use.');

      // Invitation ID collision
      expect(() => service.activateInvitedAccount({
        invitationId: 'invite-1',
        id: 'user-2',
        email: 'keeper2@example.test',
        role: 'keeper',
        password: 'password12345'
      })).toThrow('Invitation ID is already in use.');
    });

    test('findInvitedAccountBinding and identifierExists', () => {
      const { service } = setupService();

      // Create admin user
      service.setup({
        setupToken: 'setup-token',
        username: 'admin',
        email: 'admin@example.com',
        password: 'password12345',
        confirmPassword: 'password12345'
      });

      expect(service.findInvitedAccountBinding('invite-1')).toBeNull();
      expect(service.identifierExists('keeper@example.test')).toBe(false);

      service.activateInvitedAccount({
        invitationId: 'invite-1',
        id: 'user-1',
        email: 'keeper@example.test',
        role: 'keeper',
        password: 'password12345'
      });

      expect(service.findInvitedAccountBinding('invite-1')).toEqual({
        id: 'user-1',
        username: 'keeper@example.test',
        email: 'keeper@example.test',
        role: 'keeper',
        invitationId: 'invite-1'
      });

      expect(service.identifierExists('keeper@example.test')).toBe(true);

      // Branch coverage for identifierExists:
      expect(service.identifierExists('admin')).toBe(true);
      expect(service.identifierExists('ADMIN')).toBe(true); // case-insensitive username match
      expect(service.identifierExists('ADMIN@EXAMPLE.COM')).toBe(true); // case-insensitive email match
    });

    test('loginIpLimiter rate limits by IP', () => {
      const { service } = setupService();
      setUpAdmin(service);

      const attempt = (identifier, ip) => service.login({ email: identifier, password: 'wrong' }, { ip }).status;

      // 10 attempts allowed for a single IP
      const statuses = [];
      for (let i = 0; i < 11; i++) {
        statuses.push(attempt(`admin-${i}@example.com`, '1.2.3.4'));
      }
      expect(statuses.slice(0, 10)).toEqual(new Array(10).fill(401));
      expect(statuses[10]).toBe(429);
    });
  });
});
