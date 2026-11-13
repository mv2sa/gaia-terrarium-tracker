'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createBackupOwnerAuthPorts } = require('../lib/backup-owner-auth');
const { ARCADIA_DEMO_ACTIVE } = require('../lib/middleware/arcadia-scope-policy');
const { createLocalAuthService, emptyState, createUser, createSession, saveState, sessionCookie } = require('../lib/local-auth');

function fixture() {
  const current = { user: { id: 'owner', role: 'owner' }, session: { id: 'session' } };
  const auth = { humanAuthAvailable: jest.fn(() => true), sessionFromRequest: jest.fn(() => current),
    getAuthorityRevision: jest.fn(() => 7), isLiveActiveOwnerSession: jest.fn(() => true),
    verifyCurrentPassword: jest.fn(() => ({ ...current, authorityRevision: 7 })) };
  const getLocalAuthService = jest.fn(() => auth), localAuthEnabled = jest.fn(() => true);
  return { current, auth, getLocalAuthService, localAuthEnabled,
    ports: createBackupOwnerAuthPorts({ getLocalAuthService, localAuthEnabled }) };
}

describe('C07 real Owner authority ports', () => {
  test('resolves a fresh installation-wide identity and forwards only the native password primitive', () => {
    const f = fixture(), req = { headers: {} };
    const actor = f.ports.getOwner(req);
    expect(actor).toEqual({ userId: 'owner', sessionId: 'session', authorityRevision: 7 });
    expect(Object.isFrozen(actor)).toBe(true);
    expect(f.auth.sessionFromRequest).toHaveBeenCalledWith(req);
    expect(f.ports.isOwnerLive(actor)).toBe(true);
    expect(f.auth.isLiveActiveOwnerSession).toHaveBeenCalledWith({ ownerId: 'owner', sessionId: 'session' });
    const input = { password: ' byte-exact password ', sessionId: 'session' };
    expect(f.ports.verifyPassword(input)).toEqual({ ...f.current, authorityRevision: 7 });
    expect(f.auth.verifyCurrentPassword).toHaveBeenCalledWith(input);
  });

  test.each([undefined, null, false, 'true'])('disabled or nonboolean auth (%p) never resolves a service', enabled => {
    const f = fixture(); f.localAuthEnabled.mockReturnValue(enabled);
    expect(f.ports.getOwner({})).toBeNull();
    expect(f.ports.isOwnerLive({})).toBe(false);
    expect(f.ports.verifyPassword({})).toBeNull();
    expect(f.getLocalAuthService).not.toHaveBeenCalled();
  });

  test('absent native service, missing ports and unavailable human auth fail closed', () => {
    for (const deps of [{}, { localAuthEnabled: () => true }, { localAuthEnabled: () => true, getLocalAuthService: () => null }]) {
      const ports = createBackupOwnerAuthPorts(deps);
      expect(ports.getOwner({})).toBeNull();
      expect(ports.isOwnerLive({})).toBe(false);
      expect(ports.verifyPassword({})).toBeNull();
    }
    const f = fixture(); f.auth.humanAuthAvailable.mockReturnValue(false);
    expect(f.ports.getOwner({})).toBeNull();
    expect(f.ports.isOwnerLive({})).toBe(false);
    expect(f.ports.verifyPassword({})).toBeNull();
    expect(f.auth.sessionFromRequest).not.toHaveBeenCalled();
    expect(f.auth.verifyCurrentPassword).not.toHaveBeenCalled();
  });

  test('Demo, missing requests and stale caller identities cannot be used as Owner authority', () => {
    const f = fixture();
    for (const req of [null, undefined, { tPaths: { demo: true } }, { [ARCADIA_DEMO_ACTIVE]: true }]) {
      expect(f.ports.getOwner(req)).toBeNull();
    }
    expect(f.auth.sessionFromRequest).not.toHaveBeenCalled();
    f.auth.sessionFromRequest.mockReturnValue(null);
    expect(f.ports.getOwner({ auth: { user: { role: 'owner' } } })).toBeNull();
    f.auth.sessionFromRequest.mockReturnValue(f.current);
    for (const user of [{ role: 'keeper' }, { role: 'demo' }, { role: 'unexpected' },
      { role: 'owner', disabled: true }, { role: 'owner', removed: true }, { role: 'owner', revocation_pending: true }]) {
      f.current.user = user;
      expect(f.ports.getOwner({})).toBeNull();
    }
  });

  test('invalid authority revisions and changed authority revoke previously resolved operations', () => {
    const f = fixture();
    for (const revision of [-1, NaN, 1.5, '7', undefined]) {
      f.auth.getAuthorityRevision.mockReturnValue(revision);
      expect(f.ports.getOwner({})).toBeNull();
    }
    f.auth.getAuthorityRevision.mockReturnValue(7);
    const actor = f.ports.getOwner({});
    expect(f.ports.isOwnerLive(null)).toBe(false);
    f.auth.getAuthorityRevision.mockReturnValue(8);
    expect(f.ports.isOwnerLive(actor)).toBe(false);
    expect(f.auth.isLiveActiveOwnerSession).not.toHaveBeenCalled();
    f.auth.getAuthorityRevision.mockReturnValue(7);
    f.auth.isLiveActiveOwnerSession.mockReturnValue(false);
    expect(f.ports.isOwnerLive(actor)).toBe(false);
  });

  test('native persisted login, password checking and logout are the actual authority', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'c07-owner-auth-'));
    let auth;
    try {
      const stateFile = path.join(root, 'auth', 'local-auth.json');
      const created = createUser(emptyState(), { username: 'generated-owner', email: 'owner@example.test', password: 'generated-only-password' });
      const signedIn = createSession(created.state, created.user.id);
      saveState(stateFile, signedIn.state);
      auth = createLocalAuthService({ notesDir: root, stateFile, setupTokenFile: path.join(root, 'setup-token.txt') });
      const ports = createBackupOwnerAuthPorts({ localAuthEnabled: () => true, getLocalAuthService: () => auth });
      const req = { headers: { cookie: sessionCookie(signedIn.token).split(';')[0] } };
      const actor = ports.getOwner(req);
      expect(actor.userId).toBe(created.user.id);
      expect(ports.isOwnerLive(actor)).toBe(true);
      expect(ports.verifyPassword({ sessionId: actor.sessionId, password: 'wrong-password' })).toBeNull();
      expect(ports.verifyPassword({ sessionId: actor.sessionId, password: 'generated-only-password' }).authorityRevision).toBe(actor.authorityRevision);
      auth.logout(req);
      expect(ports.getOwner(req)).toBeNull();
      expect(ports.isOwnerLive(actor)).toBe(false);
      expect(ports.verifyPassword({ sessionId: actor.sessionId, password: 'generated-only-password' })).toBeNull();
    } finally {
      await auth?.close();
      fs.rmSync(root, { recursive: true });
    }
  });
});
