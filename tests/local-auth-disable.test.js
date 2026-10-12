'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const {
  normalizeState,
  isUserDisabled,
  setUserDisabled,
  createLocalAuthService
} = require('../lib/local-auth');

function tempDir(prefix = 'local-auth-disable-') {
  const dir = path.join(os.tmpdir(), prefix + crypto.randomBytes(4).toString('hex'));
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

describe('Local Auth account disable/enable primitive', () => {
  let root;
  let setupTokenFile;
  let stateFile;

  beforeEach(() => {
    root = tempDir();
    setupTokenFile = path.join(root, 'setup-token');
    stateFile = path.join(root, 'local-auth.json');
    fs.writeFileSync(setupTokenFile, 'initial-setup-token');
  });

  afterEach(() => {
    try { fs.rmSync(root, { recursive: true, force: true }); } catch (_) {}
  });

  function makeService() {
    return createLocalAuthService({ notesDir: root, setupTokenFile, stateFile });
  }

  function seedOwnerAndKeeper(service) {
    const owner = service.setup({
      setupToken: 'initial-setup-token',
      email: 'owner@example.com',
      username: 'owner',
      password: 'long-enough-password',
      confirmPassword: 'long-enough-password'
    });
    const keeper = service.activateInvitedAccount({
      invitationId: 'inv-1',
      id: 'keeper-id-1',
      email: 'keeper@example.com',
      role: 'keeper',
      password: 'keeper-password-123'
    });
    return { ownerId: owner.body.user.id, keeperId: keeper.id };
  }

  function readState() {
    return JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  }

  function ownerSessionId(ownerId) {
    return readState().sessions.find(session => session.userId === ownerId).id;
  }

  describe('pure helpers', () => {
    it('isUserDisabled is true only when disabled === true', () => {
      expect(isUserDisabled({ disabled: true })).toBe(true);
      expect(isUserDisabled({ disabled: false })).toBe(false);
      expect(isUserDisabled({})).toBe(false);
      expect(isUserDisabled(null)).toBe(false);
      expect(isUserDisabled(undefined)).toBe(false);
    });

    it('setUserDisabled sets the flag for the matching user only, idempotently, and can re-enable', () => {
      const state = normalizeState({ users: [{ id: 'a' }, { id: 'b' }] });
      const disabled = setUserDisabled(state, 'a', true);
      expect(disabled.users.find(u => u.id === 'a').disabled).toBe(true);
      expect(disabled.users.find(u => u.id === 'b').disabled).toBe(false);

      const again = setUserDisabled(disabled, 'a', true);
      expect(again.users.find(u => u.id === 'a').disabled).toBe(true);

      const enabled = setUserDisabled(again, 'a', false);
      expect(enabled.users.find(u => u.id === 'a').disabled).toBe(false);
    });

    it('setUserDisabled is a no-op when the user id matches nobody', () => {
      const state = normalizeState({ users: [{ id: 'a' }] });
      expect(setUserDisabled(state, 'missing', true).users).toEqual([
        { id: 'a', role: 'owner', disabled: false, removed: false, revocation_pending: false }
      ]);
    });
  });

  describe('login gate', () => {
    it('rejects a disabled account with the same generic 401 as a bad password (non-enumerating)', async () => {
      const service = makeService();
      const { ownerId, keeperId } = seedOwnerAndKeeper(service);
      expect(service.login({ email: 'keeper@example.com', password: 'keeper-password-123' }).status).toBe(200);

      expect((await service.setAccountDisabled({ actorUserId: ownerId, sessionId: ownerSessionId(ownerId), targetUserId: keeperId })).status).toBe(200);

      const blocked = service.login({ email: 'keeper@example.com', password: 'keeper-password-123' });
      expect(blocked).toEqual({ status: 401, body: { error: 'Invalid email or password.', code: 'INVALID_CREDENTIALS' } });
    });
  });

  describe('setAccountDisabled authorization', () => {
    it('rechecks the live Owner session after queued work is released', async () => {
      const service = makeService();
      const { ownerId, keeperId } = seedOwnerAndKeeper(service);
      const sessionId = ownerSessionId(ownerId);
      let release;
      const blocker = service.enqueueAuthority(() => new Promise(resolve => { release = resolve; }));
      const pending = service.setAccountDisabled({ actorUserId: ownerId, sessionId, targetUserId: keeperId });
      await new Promise(resolve => setImmediate(resolve));
      const before = readState();
      const revoked = { ...before, users: before.users.map(user => user.id === ownerId ? { ...user, role: 'keeper' } : user),
        sessions: before.sessions.filter(session => session.id !== sessionId) };
      fs.writeFileSync(stateFile, JSON.stringify(revoked));
      release();
      await blocker;
      expect(await pending).toEqual({ status: 403, body: { error: 'Only an owner can change account status.', code: 'FORBIDDEN' } });
      const after = readState();
      expect(after.users.find(user => user.id === keeperId).disabled).toBe(false);
      expect(after.authorityRevision).toBe(before.authorityRevision);
    });

    it('returns 403 when the actor is not an owner', async () => {
      const service = makeService();
      const { keeperId } = seedOwnerAndKeeper(service);
      expect(await service.setAccountDisabled({ actorUserId: keeperId, targetUserId: keeperId }))
        .toEqual({ status: 403, body: { error: 'Only an owner can change account status.', code: 'FORBIDDEN' } });
    });

    it('returns 403 when the actor does not exist', async () => {
      const service = makeService();
      const { keeperId } = seedOwnerAndKeeper(service);
      expect((await service.setAccountDisabled({ actorUserId: 'ghost', sessionId: 'missing', targetUserId: keeperId })).status).toBe(403);
    });

    it('returns 404 when the target does not exist', async () => {
      const service = makeService();
      const { ownerId } = seedOwnerAndKeeper(service);
      expect(await service.setAccountDisabled({ actorUserId: ownerId, sessionId: ownerSessionId(ownerId), targetUserId: 'ghost' }))
        .toEqual({ status: 404, body: { error: 'Account not found.', code: 'ACCOUNT_NOT_FOUND' } });
    });

    it('refuses to disable an owner account', async () => {
      const service = makeService();
      const { ownerId } = seedOwnerAndKeeper(service);
      expect(await service.setAccountDisabled({ actorUserId: ownerId, sessionId: ownerSessionId(ownerId), targetUserId: ownerId }))
        .toEqual({ status: 400, body: { error: 'Owner accounts cannot be disabled.', code: 'CANNOT_DISABLE_OWNER' } });
    });
  });

  describe('disable / enable effects', () => {
    it('disabling flags the account, revokes only its sessions, and returns the new state', async () => {
      const service = makeService();
      const { ownerId, keeperId } = seedOwnerAndKeeper(service);
      service.login({ email: 'keeper@example.com', password: 'keeper-password-123' });
      service.login({ email: 'keeper@example.com', password: 'keeper-password-123' });

      let state = readState();
      expect(state.sessions.filter(s => s.userId === keeperId).length).toBeGreaterThanOrEqual(2);

      const res = await service.setAccountDisabled({ actorUserId: ownerId, sessionId: ownerSessionId(ownerId), targetUserId: keeperId });
      expect(res.body).toEqual({ user: expect.objectContaining({ id: keeperId, role: 'keeper' }), disabled: true });

      state = readState();
      expect(state.users.find(u => u.id === keeperId).disabled).toBe(true);
      expect(state.sessions.filter(s => s.userId === keeperId)).toHaveLength(0);
      expect(state.sessions.filter(s => s.userId === ownerId).length).toBeGreaterThanOrEqual(1);
    });

    it('legacy re-enable is denied after disabling', async () => {
      const service = makeService();
      const { ownerId, keeperId } = seedOwnerAndKeeper(service);
      await service.setAccountDisabled({ actorUserId: ownerId, sessionId: ownerSessionId(ownerId), targetUserId: keeperId });
      expect(service.login({ email: 'keeper@example.com', password: 'keeper-password-123' }).status).toBe(401);

      const res = await service.setAccountDisabled({ actorUserId: ownerId, sessionId: ownerSessionId(ownerId), targetUserId: keeperId, disabled: false });
      expect(res).toMatchObject({ status: 403, body: { code: 'ACCOUNT_REENABLE_DENIED' } });
      expect(readState().users.find(u => u.id === keeperId).disabled).toBe(true);
    });

    it('is idempotent: re-disabling an already-disabled account stays disabled and re-revokes sessions', async () => {
      const service = makeService();
      const { ownerId, keeperId } = seedOwnerAndKeeper(service);
      await service.setAccountDisabled({ actorUserId: ownerId, sessionId: ownerSessionId(ownerId), targetUserId: keeperId });
      expect((await service.setAccountDisabled({ actorUserId: ownerId, sessionId: ownerSessionId(ownerId), targetUserId: keeperId })).status).toBe(200);

      const state = readState();
      expect(state.users.find(u => u.id === keeperId).disabled).toBe(true);
      expect(state.sessions.filter(s => s.userId === keeperId)).toHaveLength(0);
    });
  });

  describe('legacy role handling (A2-07)', () => {
    it('treats a missing-role actor as owner and a missing-role target as owner (cannot be disabled)', async () => {
      const service = makeService();
      seedOwnerAndKeeper(service);

      const state = readState();
      const owner = state.users.find(u => u.username === 'owner');
      delete owner.role; // legacy owner with no role field
      state.users.push({ id: 'legacy-2', username: 'legacy2', createdAt: new Date().toISOString(), password: owner.password });
      fs.writeFileSync(stateFile, JSON.stringify(state));

      // Legacy no-role actor is treated as owner (allowed to act); legacy no-role target is treated
      // as owner (cannot be disabled) -> the owner-guard fires rather than a 403 or a success.
      expect(await service.setAccountDisabled({ actorUserId: owner.id, sessionId: ownerSessionId(owner.id), targetUserId: 'legacy-2' }))
        .toEqual({ status: 400, body: { error: 'Owner accounts cannot be disabled.', code: 'CANNOT_DISABLE_OWNER' } });
    });
  });

  describe('listAccounts', () => {
    it('lists every account with its public shape plus the disabled flag', () => {
      const service = makeService();
      const { ownerId, keeperId } = seedOwnerAndKeeper(service);
      const accounts = service.listAccounts();
      expect(accounts).toHaveLength(2);
      expect(accounts.find(a => a.id === ownerId)).toMatchObject({ id: ownerId, role: 'owner', disabled: false });
      expect(accounts.find(a => a.id === keeperId)).toMatchObject({ id: keeperId, role: 'keeper', disabled: false });
    });

    it('reflects disabled=true after an account is disabled', async () => {
      const service = makeService();
      const { ownerId, keeperId } = seedOwnerAndKeeper(service);
      await service.setAccountDisabled({ actorUserId: ownerId, sessionId: ownerSessionId(ownerId), targetUserId: keeperId });
      expect(service.listAccounts().find(a => a.id === keeperId).disabled).toBe(true);
    });
  });
});
