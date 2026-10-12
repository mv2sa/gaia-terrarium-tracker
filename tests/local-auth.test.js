'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const {
  LOCAL_AUTH_STATE_FILE,
  SESSION_COOKIE,
  SESSION_TTL_MS,
  authStatePath,
  emptyState,
  normalizeState,
  loadState,
  saveState,
  normalizeUsername,
  normalizeEmail,
  validatePassword,
  hashSecret,
  timingSafeEqualText,
  createPasswordRecord,
  verifyPassword,
  createUser,
  publicUser,
  findUserByIdentifier,
  identifierLimitKey,
  setUserPassword,
  revokeUserSessions,
  createSession,
  pruneExpiredSessions,
  findSessionUser,
  destroySession,
  parseCookies,
  sessionCookie,
  clearSessionCookie,
  createRateLimiter,
  createLocalAuthService
} = require('../lib/local-auth');
const { ensureAuthStorage } = require('../lib/auth-bootstrap');
const { trackTempDir, cleanupTempDirs } = require('./temp-dir-cleanup')(fs);

afterAll(cleanupTempDirs);

function tempDir(prefix = 'local-auth-') {
  return trackTempDir(path.join(os.tmpdir(), prefix));
}

describe('local-auth primitives', () => {
  test('resolves state path and normalizes persisted state', () => {
    const root = tempDir();
    expect(authStatePath(root)).toBe(path.join(root, 'auth', LOCAL_AUTH_STATE_FILE));
    expect(emptyState()).toEqual({ version: 3, authorityRevision: 0, users: [], sessions: [], resetTokens: [], auditOutbox: [], continuityOutbox: [], operations: [] });
    expect(normalizeState(null)).toEqual(emptyState());
    expect(() => normalizeState({ users: [{ id: 'u' }], sessions: 'bad', resetTokens: [] }, { strict: true })).toThrow('sessions');
    expect(normalizeState({ users: [{ id: 'u' }], sessions: [], resetTokens: [] })).toMatchObject({ version: 3, operations: [] });
    expect(normalizeState({ users: [{ id: 'legacy' }] }, { strict: true })).toMatchObject({ version: 3, operations: [] });
    expect(() => normalizeState({ ...emptyState(), version: 4 }, { strict: true })).toThrow('Unsupported');
    expect(() => normalizeState({ ...emptyState(), sessions: 'bad' }, { strict: true })).toThrow('sessions');
  });

  test('loads missing state as empty and propagates malformed JSON', () => {
    const root = tempDir();
    const file = path.join(root, 'state.json');
    expect(loadState(file)).toEqual(emptyState());
    fs.writeFileSync(file, '{bad');
    expect(() => loadState(file)).toThrow();
  });

  test('durably rewrites explicit v2 admin and blank roles as canonical v3 Owners', () => {
    const root = tempDir(); const file = path.join(root, 'state.json');
    fs.writeFileSync(file, JSON.stringify({ version: 2, authorityRevision: 2,
      users: [{ id: 'admin', role: 'admin' }, { id: 'blank', role: '' }], sessions: [], resetTokens: [],
      auditOutbox: [], continuityOutbox: [] }));
    expect(loadState(file).users.map(user => user.role)).toEqual(['owner', 'owner']);
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toMatchObject({ version: 3,
      users: [{ role: 'owner', disabled: false, removed: false, revocation_pending: false },
        { role: 'owner', disabled: false, removed: false, revocation_pending: false }] });
  });

  test('rejects an invalid canonical role', () => {
    expect(() => normalizeState({ ...emptyState(), users: [{ id: 'bad', role: 'adminx' }] }, { strict: true })).toThrow('role');
  });

  test.each(['authorityRevision', 'users', 'sessions', 'resetTokens', 'auditOutbox', 'continuityOutbox'])
  ('explicit v2 fails closed when %s is omitted', field => {
    const state = { version: 2, authorityRevision: 0, users: [], sessions: [], resetTokens: [], auditOutbox: [], continuityOutbox: [] };
    delete state[field];
    expect(() => normalizeState(state, { strict: true })).toThrow(`Local Auth v2 is missing ${field}.`);
  });

  test('saves state atomically and durably before exposing it to readers', () => {
    const root = tempDir();
    const file = path.join(root, 'nested', 'state.json');
    const renameSpy = jest.spyOn(fs, 'renameSync');
    const fsyncSpy = jest.spyOn(fs, 'fsyncSync');
    saveState(file, { users: [{ id: 'u' }], sessions: [], resetTokens: [] });
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).users[0].id).toBe('u');
    expect((fs.statSync(file).mode & 0o077)).toBe(0);
    expect(fsyncSpy).toHaveBeenCalledTimes(2);
    expect(fsyncSpy.mock.invocationCallOrder[0]).toBeLessThan(renameSpy.mock.invocationCallOrder[0]);
    expect(fsyncSpy.mock.invocationCallOrder[1]).toBeGreaterThan(renameSpy.mock.invocationCallOrder[0]);
    renameSpy.mockRestore();
    fsyncSpy.mockRestore();
  });

  test('normalizes usernames/emails and validates password length', () => {
    expect(normalizeUsername(' Keeper.Name@Home ')).toBe('keeper.name@home');
    expect(normalizeUsername(null)).toBeNull();
    expect(normalizeUsername('ab')).toBeNull();
    expect(normalizeUsername('bad space')).toBeNull();
    expect(normalizeEmail(' Keeper.Name@Home.Example ')).toBe('keeper.name@home.example');
    expect(normalizeEmail('not-email')).toBeNull();
    expect(normalizeEmail(null)).toBeNull();
    expect(validatePassword('short')).toBe(false);
    expect(validatePassword('long-enough-password')).toBe(true);
    expect(validatePassword(null)).toBe(false);
  });

  test('hashes and verifies passwords without accepting malformed records', () => {
    const record = createPasswordRecord('long-enough-password', { salt: 'fixed-salt' });
    expect(record).toMatchObject({ algorithm: 'scrypt', salt: 'fixed-salt', keylen: 32 });
    expect(verifyPassword('long-enough-password', record)).toBe(true);
    expect(verifyPassword('wrong-password', record)).toBe(false);
    expect(verifyPassword(null, record)).toBe(false);
    expect(verifyPassword('long-enough-password', { ...record, keylen: undefined })).toBe(true);
    expect(hashSecret(null)).toBe(hashSecret(''));
    expect(timingSafeEqualText('abc', 'abc')).toBe(true);
    expect(timingSafeEqualText('abc', 'abcd')).toBe(false);
    expect(timingSafeEqualText(null, '')).toBe(true);
    expect(verifyPassword('long-enough-password', null)).toBe(false);
    expect(verifyPassword('long-enough-password', { algorithm: 'bad' })).toBe(false);
    expect(() => createPasswordRecord('short')).toThrow('Password must be at least 12 characters.');
    expect(createPasswordRecord('long-enough-password').salt).toBeTruthy();
  });

  test('creates users and rejects duplicates/invalid input', () => {
    const now = new Date('2026-01-01T00:00:00Z');
    const created = createUser(emptyState(), { username: 'Admin', email: 'Admin@Example.com', password: 'long-enough-password' }, now);
    expect(created.user.username).toBe('admin');
    expect(created.user.email).toBe('admin@example.com');
    expect(created.user.createdAt).toBe(now.toISOString());
    expect(publicUser(created.user)).toEqual({ id: created.user.id, username: 'admin', email: 'admin@example.com', role: 'owner' });
    expect(publicUser({ id: 'u', username: 'user' })).toEqual({ id: 'u', username: 'user', role: 'admin' });
    expect(publicUser(null)).toBeNull();
    expect(() => createUser(created.state, { username: 'admin', password: 'long-enough-password' })).toThrow('User already exists.');
    expect(() => createUser(created.state, { username: 'other', email: 'ADMIN@example.com', password: 'long-enough-password' })).toThrow('Email is already in use.');
    expect(() => createUser(emptyState(), { username: 'valid', email: 'bad-email', password: 'long-enough-password' })).toThrow('A valid email address is required.');
    const emailUsername = createUser(emptyState(), { email: 'keeper@example.com', password: 'long-enough-password' }, now);
    expect(emailUsername.user).toMatchObject({ username: 'keeper@example.com', email: 'keeper@example.com' });
    expect(() => createUser(emptyState(), { username: 'x', password: 'long-enough-password' })).toThrow('Username must be');
    expect(() => createUser(emptyState(), { username: 'valid', password: 'short' })).toThrow('Password must be');
  });

  test('creates, finds, expires, and destroys sessions', () => {
    const now = new Date('2026-01-01T00:00:00Z');
    const created = createUser(emptyState(), { username: 'admin', password: 'long-enough-password' }, now);
    const withSession = createSession(created.state, created.user.id, now);
    expect(withSession.token).toMatch(/^[A-Za-z0-9_-]+$/);
    const found = findSessionUser(withSession.state, withSession.token, now);
    expect(found.user.username).toBe('admin');
    expect(findSessionUser(withSession.state, '', now)).toBeNull();
    const expiredAt = new Date(now.getTime() + SESSION_TTL_MS + 1);
    expect(findSessionUser(withSession.state, withSession.token, expiredAt)).toBeNull();
    expect(pruneExpiredSessions(withSession.state, expiredAt).sessions).toHaveLength(0);
    expect(findSessionUser({ users: [], sessions: withSession.state.sessions }, withSession.token, now)).toBeNull();
    expect(destroySession(withSession.state, withSession.token).sessions).toHaveLength(0);
    expect(pruneExpiredSessions(createSession(created.state, created.user.id).state).sessions).toHaveLength(1);
  });

  test('parses and formats session cookies', () => {
    expect(parseCookies('a=1; tt_session=hello%20there')).toMatchObject({ a: '1', [SESSION_COOKIE]: 'hello there' });
    expect(parseCookies('missing')).toEqual({});
    expect(parseCookies('=ignored; named=value')).toEqual({ named: 'value' });
    expect(sessionCookie('token-value')).toContain('HttpOnly');
    expect(sessionCookie('token-value', { secure: true })).toContain('Secure');
    expect(clearSessionCookie()).toContain('Max-Age=0');
  });

  test('rate limiter allows within window, blocks overflow, resets, and rolls windows', () => {
    const limiter = createRateLimiter({ maxAttempts: 2, windowMs: 1000 });
    expect(limiter.check('a', 0).allowed).toBe(true);
    expect(limiter.check('a', 10).allowed).toBe(true);
    const blocked = limiter.check('a', 20);
    expect(blocked.allowed).toBe(false);
    expect(blocked.retryAfterMs).toBe(980);
    expect(blocked.firstLimited).toBe(true);
    expect(limiter.check('a', 30).firstLimited).toBe(false);
    limiter.reset('a');
    limiter.reset();
    expect(limiter.check('a', 30).allowed).toBe(true);
    expect(limiter.check('b', 2000).allowed).toBe(true);
    expect(limiter.check('', 0).allowed).toBe(true);
  });

  test('rate limiter bounds its bucket map (evicts expired, then oldest, at capacity)', () => {
    const limiter = createRateLimiter({ maxAttempts: 5, windowMs: 1000, maxKeys: 2 });
    // Fill to capacity within one window.
    expect(limiter.check('a', 0).allowed).toBe(true);
    expect(limiter.check('b', 0).allowed).toBe(true);
    // A third NEW key at capacity (no entries expired yet) evicts the oldest to make room.
    expect(limiter.check('c', 0).allowed).toBe(true);
    // Later, a new key past the window prunes the now-expired buckets first.
    expect(limiter.check('d', 5000).allowed).toBe(true);
    // An evicted/expired key is treated as fresh (count resets to 1), proving it was not retained.
    expect(limiter.check('a', 5000).allowed).toBe(true);
  });

  test('findUserByIdentifier resolves by normalized email, direct username, or email-shaped fallback', () => {
    const withEmailUser = createUser(emptyState(), { username: 'keeper', email: 'Admin@Example.com', password: 'long-enough-password' });
    const withBoth = createUser(withEmailUser.state, { username: 'legacy@example.com', password: 'long-enough-password' });
    const emailUser = withEmailUser.user;
    const legacyUser = withBoth.user;
    const fullState = withBoth.state;
    expect(findUserByIdentifier(fullState, { email: 'ADMIN@EXAMPLE.COM' })).toMatchObject({ id: emailUser.id });
    expect(findUserByIdentifier(fullState, { username: 'keeper' })).toMatchObject({ id: emailUser.id });
    // Not email-shaped, so it is resolved as a username directly (mirrors login()'s dual lookup).
    expect(findUserByIdentifier(fullState, { email: 'keeper' })).toMatchObject({ id: emailUser.id });
    // A legacy username that happens to look like an email (no separate `email` field stored)
    // must still be found when queried by that email-shaped string.
    expect(findUserByIdentifier(fullState, { email: 'legacy@example.com' })).toMatchObject({ id: legacyUser.id });
    expect(findUserByIdentifier(fullState, { email: 'nobody@example.com' })).toBeNull();
    expect(findUserByIdentifier(fullState, { username: 'nobody' })).toBeNull();
    expect(findUserByIdentifier(fullState, {})).toBeNull();
    expect(findUserByIdentifier(fullState, null)).toBeNull();
  });

  test('identifierLimitKey normalizes emails/usernames and falls back to raw text or "invalid"', () => {
    expect(identifierLimitKey({ email: 'ADMIN@Example.com' })).toBe('admin@example.com');
    expect(identifierLimitKey({ username: 'Admin' })).toBe('admin');
    expect(identifierLimitKey({ email: 'not-email-or-username-shaped!!!' })).toBe('not-email-or-username-shaped!!!');
    expect(identifierLimitKey({ username: '!!!' })).toBe('!!!');
    expect(identifierLimitKey({})).toBe('invalid');
    expect(identifierLimitKey(null)).toBe('invalid');
  });

  test('setUserPassword replaces only the targeted user\'s password record', () => {
    const admin = createUser(emptyState(), { username: 'admin', password: 'long-enough-password' });
    const both = createUser(admin.state, { username: 'other', password: 'long-enough-password' });
    const newRecord = createPasswordRecord('another-long-password');
    const updated = setUserPassword(both.state, admin.user.id, newRecord);
    expect(updated.users.find(u => u.id === admin.user.id).password).toEqual(newRecord);
    expect(updated.users.find(u => u.id === both.user.id).password).toEqual(both.user.password);
    const untouched = setUserPassword(both.state, 'no-such-user', newRecord);
    expect(untouched.users.map(u => u.password)).toEqual(both.state.users.map(u => u.password));
  });

  test('revokeUserSessions removes only the targeted user\'s sessions', () => {
    const admin = createUser(emptyState(), { username: 'admin', password: 'long-enough-password' });
    const both = createUser(admin.state, { username: 'other', password: 'long-enough-password' });
    const withAdminSession = createSession(both.state, admin.user.id);
    const withBothSessions = createSession(withAdminSession.state, both.user.id);
    const revoked = revokeUserSessions(withBothSessions.state, admin.user.id);
    expect(revoked.sessions).toHaveLength(1);
    expect(revoked.sessions[0].userId).toBe(both.user.id);
    const noop = revokeUserSessions(withBothSessions.state, 'no-such-user');
    expect(noop.sessions).toHaveLength(2);
  });
});

describe('owner authority integration', () => {
  test('returns unavailable without a coordinator and delegates when injected', async () => {
    const root = tempDir('local-auth-owner-authority-');
    const setupTokenFile = path.join(root, 'setup-token');
    fs.writeFileSync(setupTokenFile, 'setup');
    const unavailable = createLocalAuthService({ notesDir: root, setupTokenFile });
    expect(unavailable.requestOwnerAuthority({})).toMatchObject({ status: 503, body: { code: 'OWNER_AUTHORITY_UNAVAILABLE' } });
    expect(unavailable.replayOwnerAuthority('missing')).toBeUndefined();
    expect(unavailable.recoverOwnerAuthority()).toBeUndefined();
    await expect(unavailable.ready()).resolves.toEqual([]);
    const ownerAuthority = { request: jest.fn().mockResolvedValue({ status: 202 }), replay: jest.fn(), recover: jest.fn() };
    const service = createLocalAuthService({ notesDir: root, setupTokenFile, ownerAuthority });
    await expect(service.requestOwnerAuthority({ action: 'demote_owner' })).resolves.toEqual({ status: 202 });
    expect(ownerAuthority.request).toHaveBeenCalledWith({ action: 'demote_owner' });
    service.replayOwnerAuthority('operation'); service.recoverOwnerAuthority();
    expect(ownerAuthority.replay).toHaveBeenCalledWith('operation'); expect(ownerAuthority.recover).toHaveBeenCalled();
  });

  test('delegates readiness to the coordinator readiness capability', async () => {
    const root = tempDir('local-auth-owner-ready-delegate-'); const setupTokenFile = path.join(root, 'setup-token'); fs.writeFileSync(setupTokenFile, 'setup');
    const ready = jest.fn().mockResolvedValue(['recovered']);
    const service = createLocalAuthService({ notesDir: root, setupTokenFile, ownerAuthority: { ready } });
    await expect(service.ready()).resolves.toEqual(['recovered']); expect(ready).toHaveBeenCalledTimes(1);
  });

  test('constructs a coordinator from injected dependencies and the disk repository', async () => {
    const root = tempDir('local-auth-owner-deps-');
    const setupTokenFile = path.join(root, 'setup-token');
    fs.writeFileSync(setupTokenFile, 'setup');
    const ownerAuthorityDependencies = { grantStore: { consume: () => false }, credentialCleanup: async () => {},
      publishAudit: async () => {}, publishContinuity: async () => {} };
    const service = createLocalAuthService({ notesDir: root, setupTokenFile, ownerAuthorityDependencies });
    await expect(service.requestOwnerAuthority({})).resolves.toMatchObject({ status: 403 });
  });

  test('persists a successful authority saga through the default disk repository', async () => {
    const root = tempDir('local-auth-owner-disk-');
    const setupTokenFile = path.join(root, 'setup-token'); fs.writeFileSync(setupTokenFile, 'setup');
    const actorId = '00000000-0000-4000-8000-000000000001';
    const targetId = '00000000-0000-4000-8000-000000000002';
    const stateFile = path.join(root, 'state.json');
    saveState(stateFile, { ...emptyState(), users: [
      { id: actorId, username: 'actor', role: 'owner', disabled: false, removed: false, revocation_pending: false },
      { id: targetId, username: 'target', role: 'owner', disabled: false, removed: false, revocation_pending: false }
    ], sessions: [{ id: 'actor-session', userId: actorId, tokenHash: 'hash', createdAt: '2026-01-01T00:00:00.000Z', expiresAt: '2099-01-01T00:00:00.000Z' }] });
    const service = createLocalAuthService({ notesDir: root, setupTokenFile, stateFile,
      ownerAuthorityDependencies: { grantStore: { consume: () => true }, credentialCleanup: async () => {},
        publishAudit: async () => {}, publishContinuity: async () => {}, clock: () => new Date('2026-01-01T00:00:00.000Z') } });
    await expect(service.requestOwnerAuthority({ actorId, targetId, sessionId: 'actor-session', action: 'demote_owner',
      grant: 'grant', authorityRevision: 0, actorLabel: 'Actor', subjectLabel: 'Target' })).resolves.toMatchObject({ status: 200 });
    expect(loadState(stateFile)).toMatchObject({ authorityRevision: 1, users: [{ role: 'owner' }, { role: 'keeper' }] });
  });

  test('denies legacy re-enable for removed accounts and awaits owner readiness', async () => {
    const root = tempDir('local-auth-owner-ready-'); const setupTokenFile = path.join(root, 'setup-token');
    fs.writeFileSync(setupTokenFile, 'setup');
    const recoverAuthority = jest.fn().mockResolvedValue([]);
    const ownerAuthority = { request: jest.fn(), retry: jest.fn(), status: jest.fn(), replay: jest.fn(), recover: recoverAuthority };
    const service = createLocalAuthService({ notesDir: root, setupTokenFile, ownerAuthority });
    saveState(service.filePath, { ...emptyState(), users: [
      { id: 'owner', username: 'owner', role: 'owner' },
      { id: 'removed', username: 'removed', role: 'keeper', disabled: true, removed: true }
    ] });
    await expect(service.setAccountDisabled({ actorUserId: 'owner', targetUserId: 'removed', disabled: false })).resolves.toMatchObject({ status: 403, body: { code: 'ACCOUNT_REENABLE_DENIED' } });
    await expect(service.ready()).resolves.toEqual([]); expect(recoverAuthority).toHaveBeenCalledTimes(1);
    service.retryOwnerAuthority({ operationId: 'one' }); service.statusOwnerAuthority({ operationId: 'one' });
    expect(ownerAuthority.retry).toHaveBeenCalledWith({ operationId: 'one' });
    expect(ownerAuthority.status).toHaveBeenCalledWith({ operationId: 'one' });
  });

  test('keeps unavailable identities reserved in the invitation namespace', () => {
    const root = tempDir('local-auth-identity-tombstone-'); const setupTokenFile = path.join(root, 'setup-token');
    fs.writeFileSync(setupTokenFile, 'setup');
    const service = createLocalAuthService({ notesDir: root, setupTokenFile });
    saveState(service.filePath, { ...emptyState(), users: [{ id: 'owner', username: 'owner', role: 'owner' },
      { id: 'gone', username: 'gone@example.com', email: 'gone@example.com', role: 'keeper', disabled: true, removed: true }] });
    expect(service.identifierExists('gone@example.com')).toBe(true);
  });

  test('uses the coordinator queue for promotion and rejects an unavailable invited binding', async () => {
    const root = tempDir('local-auth-owner-queue-'); const setupTokenFile = path.join(root, 'setup-token');
    fs.writeFileSync(setupTokenFile, 'setup');
    const enqueue = jest.fn(work => Promise.resolve().then(work));
    const ownerAuthority = { enqueue, request: jest.fn(), retry: jest.fn(), status: jest.fn(), replay: jest.fn(), recover: jest.fn() };
    const service = createLocalAuthService({ notesDir: root, setupTokenFile, ownerAuthority,
      reauthGrantStore: { consume: () => false } });
    await service.promoteKeeper({}); expect(enqueue).toHaveBeenCalledTimes(1);
    saveState(service.filePath, { ...emptyState(), users: [
      { id: 'owner', username: 'owner', role: 'owner' },
      { id: 'invited', invitationId: 'invite', username: 'invited@example.com', email: 'invited@example.com',
        role: 'keeper', disabled: true, removed: true }
    ] });
    expect(() => service.activateInvitedAccount({ invitationId: 'invite', id: 'invited', email: 'invited@example.com',
      role: 'keeper', password: 'long-enough-password' })).toThrow('unavailable');
  });
});

describe('local-auth service', () => {
  function setupService() {
    const notesDir = tempDir();
    const storage = ensureAuthStorage(notesDir, { token: 'setup-token' });
    return {
      notesDir,
      storage,
      service: createLocalAuthService({ notesDir, setupTokenFile: storage.setupTokenFile })
    };
  }

  test('setup creates the first admin and session, but never returns the raw token', () => {
    const { service } = setupService();
    expect(service.configured()).toBe(false);
    const result = service.setup({ setupToken: 'setup-token', username: 'Admin', email: 'admin@example.com', password: 'long-enough-password', confirmPassword: 'long-enough-password' });
    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({ configured: true, user: { username: 'admin', email: 'admin@example.com', role: 'owner' } });
    expect(result.body).not.toHaveProperty('token');
    expect(result.token).toBeTruthy();
    expect(service.configured()).toBe(true);
  });

  test('setup can use email as username when no username is provided', () => {
    const { service } = setupService();
    const result = service.setup({
      setupToken: 'setup-token',
      email: 'keeper@example.com',
      password: 'long-enough-password',
      confirmPassword: 'long-enough-password'
    });
    expect(result).toMatchObject({
      status: 200,
      body: { user: { username: 'keeper@example.com', email: 'keeper@example.com' } }
    });
  });

  test('setup rejects invalid tokens, repeated setup, and rate-limit overflow', () => {
    const { service } = setupService();
    expect(service.setup(null)).toMatchObject({ status: 401 });
    expect(service.setup({ setupToken: 'wrong', username: 'Admin', password: 'long-enough-password' })).toMatchObject({ status: 401 });
    for (let i = 0; i < 4; i += 1) service.setup({ setupToken: `wrong-${i}`, username: 'Admin', password: 'long-enough-password' });
    expect(service.setup({ setupToken: 'wrong-more', username: 'Admin', password: 'long-enough-password' })).toMatchObject({ status: 429 });
    const second = setupService().service;
    expect(second.setup({ setupToken: 'setup-token', username: 'Admin', email: 'bad', password: 'long-enough-password', confirmPassword: 'long-enough-password' })).toMatchObject({ status: 400, body: { code: 'INVALID_EMAIL' } });
    expect(second.setup({ setupToken: 'setup-token', username: 'Admin', email: 'admin@example.com', password: 'long-enough-password', confirmPassword: 'different-password' })).toMatchObject({ status: 400, body: { code: 'PASSWORD_CONFIRMATION_MISMATCH' } });
    expect(second.setup({ setupToken: 'setup-token', username: 'Admin', email: 'admin@example.com', password: 'long-enough-password', confirmPassword: 'long-enough-password' })).toMatchObject({ status: 200 });
    expect(second.setup({ setupToken: 'setup-token', username: 'Other', email: 'other@example.com', password: 'long-enough-password', confirmPassword: 'long-enough-password' })).toMatchObject({ status: 409 });
  });

  test('login returns a session for valid credentials and rate-limits repeated failures', () => {
    const { service } = setupService();
    service.setup({ setupToken: 'setup-token', username: 'Admin', email: 'admin@example.com', password: 'long-enough-password', confirmPassword: 'long-enough-password' });
    expect(service.login(null, { ip: '1.1.1.1' })).toMatchObject({ status: 401 });
    expect(service.login({ email: 'not-email', password: 'long-enough-password' }, { ip: '1.1.1.2' })).toMatchObject({ status: 401 });
    expect(service.login({ email: 'not@valid', password: 'long-enough-password' }, { ip: '1.1.1.3' })).toMatchObject({ status: 401 });
    expect(service.login({ email: 'admin@example.com', password: 'wrong' }, { ip: '1.1.1.4' })).toMatchObject({ status: 401 });
    for (let i = 0; i < 7; i += 1) service.login({ email: 'admin@example.com', password: 'wrong' }, { ip: `1.1.1.5.${i}` });
    expect(service.login({ email: 'admin@example.com', password: 'wrong' }, { ip: '1.1.1.6' })).toMatchObject({ status: 429 });
    const fresh = setupService().service;
    fresh.setup({ setupToken: 'setup-token', username: 'Admin', email: 'admin@example.com', password: 'long-enough-password', confirmPassword: 'long-enough-password' });
    const ok = fresh.login({ email: 'admin@example.com', password: 'long-enough-password' });
    expect(ok).toMatchObject({ status: 200, body: { configured: true, user: { username: 'admin' } } });
    expect(ok.token).toBeTruthy();
    expect(fresh.login({ username: 'Admin', password: 'long-enough-password' })).toMatchObject({ status: 200 });
  });

  test('successful email login resets the same rate-limit bucket used by failures', () => {
    const { service } = setupService();
    service.setup({ setupToken: 'setup-token', username: 'Admin', email: 'admin@example.com', password: 'long-enough-password', confirmPassword: 'long-enough-password' });
    for (let i = 0; i < 7; i += 1) service.login({ email: 'admin@example.com', password: 'wrong' }, { ip: `2.2.2.${i}` });
    expect(service.login({ email: 'admin@example.com', password: 'long-enough-password' }, { ip: '2.2.2.99' })).toMatchObject({ status: 200 });
    expect(service.login({ email: 'admin@example.com', password: 'long-enough-password' }, { ip: '2.2.2.100' })).toMatchObject({ status: 200 });
  });

  test('logs in legacy email-shaped usernames without a stored email field', () => {
    const notesDir = tempDir();
    const storage = ensureAuthStorage(notesDir, { token: 'setup-token' });
    const stateFile = path.join(notesDir, 'auth', 'state.json');
    const created = createUser(emptyState(), { username: 'legacy@example.com', password: 'long-enough-password' });
    saveState(stateFile, created.state);
    const service = createLocalAuthService({ notesDir, setupTokenFile: storage.setupTokenFile, stateFile });
    expect(service.login({ email: 'legacy@example.com', password: 'long-enough-password' })).toMatchObject({ status: 200 });
  });

  test('logs in legacy at-sign usernames that are not valid emails', () => {
    const notesDir = tempDir();
    const storage = ensureAuthStorage(notesDir, { token: 'setup-token' });
    const stateFile = path.join(notesDir, 'auth', 'state.json');
    const created = createUser(emptyState(), { username: 'keeper@local', password: 'long-enough-password' });
    saveState(stateFile, created.state);
    const service = createLocalAuthService({ notesDir, setupTokenFile: storage.setupTokenFile, stateFile });
    expect(service.login({ email: 'keeper@local', password: 'long-enough-password' })).toMatchObject({ status: 200 });
  });

  test('reads and clears sessions from request cookies', () => {
    const { service } = setupService();
    const setup = service.setup({ setupToken: 'setup-token', username: 'Admin', email: 'admin@example.com', password: 'long-enough-password', confirmPassword: 'long-enough-password' });
    const req = { headers: { cookie: `${SESSION_COOKIE}=${encodeURIComponent(setup.token)}` } };
    expect(service.sessionFromRequest(req).user.username).toBe('admin');
    expect(service.logout(req)).toMatchObject({ status: 200, body: { success: true } });
    expect(service.sessionFromRequest(req)).toBeNull();
    expect(service.logout({ headers: {} })).toMatchObject({ status: 200 });
  });

  test('sets a secure session cookie when configured', () => {
    const { storage, notesDir } = setupService();
    const service = createLocalAuthService({ notesDir, setupTokenFile: storage.setupTokenFile, secureCookies: true });
    const res = { setHeader: jest.fn() };
    service.setSessionCookie(res, 'token');
    expect(res.setHeader).toHaveBeenCalledWith('Set-Cookie', expect.stringContaining('Secure'));
  });

  test('startSessionForUser mints and persists a session for a valid user, and returns 401 for unknown user', () => {
    const { service } = setupService();
    const setup = service.setup({ setupToken: 'setup-token', username: 'Admin', email: 'admin@example.com', password: 'long-enough-password', confirmPassword: 'long-enough-password' });
    const userId = setup.body.user.id;

    const result = service.startSessionForUser(userId);
    expect(result.status).toBe(200);
    expect(result.token).toBeTruthy();
    expect(result.body.user.username).toBe('admin');

    // Verify the session is readable
    const req = { headers: { cookie: `${SESSION_COOKIE}=${encodeURIComponent(result.token)}` } };
    expect(service.sessionFromRequest(req).user.username).toBe('admin');

    // Unknown user
    const badResult = service.startSessionForUser('unknown-user-id');
    expect(badResult.status).toBe(401);
    expect(badResult.body.code).toBe('INVALID_CREDENTIALS');
  });

  test('startSessionForUser refuses a non-Owner (demoted) account even if the user exists', () => {
    const { service, notesDir } = setupService();
    const setup = service.setup({ setupToken: 'setup-token', username: 'Admin', email: 'admin@example.com', password: 'long-enough-password', confirmPassword: 'long-enough-password' });
    const userId = setup.body.user.id;

    // Simulate a demoted account by rewriting its role to a non-Owner value.
    const statePath = authStatePath(notesDir);
    const state = loadState(statePath);
    state.users = state.users.map(u => (u.id === userId ? { ...u, role: 'keeper' } : u));
    saveState(statePath, state);
    const sessionsBefore = loadState(statePath).sessions.length;

    const result = service.startSessionForUser(userId);
    expect(result.status).toBe(401);
    expect(result.body.code).toBe('INVALID_CREDENTIALS');
    // No NEW session was minted for the non-Owner.
    expect(loadState(statePath).sessions).toHaveLength(sessionsBefore);
  });

  test('startSessionForUser treats a legacy role-less account as Owner (defaults to admin)', () => {
    const { service, notesDir } = setupService();
    const setup = service.setup({ setupToken: 'setup-token', username: 'Admin', email: 'admin@example.com', password: 'long-enough-password', confirmPassword: 'long-enough-password' });
    const userId = setup.body.user.id;

    // Simulate a legacy account persisted before roles existed (no `role` field at all).
    const statePath = authStatePath(notesDir);
    const state = loadState(statePath);
    state.users = state.users.map(u => {
      if (u.id !== userId) return u;
      const { role, ...rest } = u; // drop the role field
      return rest;
    });
    saveState(statePath, state);

    const result = service.startSessionForUser(userId);
    expect(result.status).toBe(200);
    expect(result.token).toBeTruthy();
  });
});
