'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { createLocalAuthService, emptyState, loadState, saveState } = require('../lib/local-auth');

test('re-enables a removed Keeper only through a fresh exact grant on the shared queue', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'owner-reenable-'));
  const setupTokenFile = path.join(root, 'setup-token'); fs.writeFileSync(setupTokenFile, 'setup');
  const consume = jest.fn(() => true);
  const service = createLocalAuthService({ notesDir: root, setupTokenFile, reauthGrantStore: { consume } });
  saveState(service.filePath, { ...emptyState(), authorityRevision: 2, users: [
    { id: 'owner', username: 'owner', role: 'owner' },
    { id: 'removed', username: 'removed', role: 'keeper', disabled: true, removed: true }
  ], sessions: [{ id: 'session', userId: 'owner', tokenHash: 'hash', createdAt: '2026-01-01T00:00:00.000Z', expiresAt: '2099-01-01T00:00:00.000Z' }] });
  await expect(service.reenableKeeper({ actorUserId: 'owner', sessionId: 'session', targetUserId: 'removed',
    grant: 'grant', authorityRevision: 2 })).resolves.toMatchObject({ status: 200, body: { disabled: false, authority_revision: 3 } });
  expect(consume).toHaveBeenCalledWith('grant', { actorUserId: 'owner', sessionId: 'session', targetId: 'removed',
    action: 'reenable_keeper', finalRole: 'keeper', authorityRevision: 2 });
  expect(loadState(service.filePath).users[1]).toMatchObject({ role: 'keeper', disabled: false, removed: false });
  const disabled = loadState(service.filePath); disabled.users[1].disabled = true; disabled.authorityRevision = 4; saveState(service.filePath, disabled);
  await expect(service.reenableKeeper({ actorUserId: 'owner', sessionId: 'session', targetUserId: 'removed',
    grant: 'grant-2', authorityRevision: 4 })).resolves.toMatchObject({ status: 200 });
  await expect(service.reenableKeeper({})).resolves.toMatchObject({ status: 403 });
  fs.rmSync(root, { recursive: true, force: true });
});

test('failed readiness closes human sessions and invitation eligibility distinguishes identities', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'owner-ready-fail-'));
  const setupTokenFile = path.join(root, 'setup-token'); fs.writeFileSync(setupTokenFile, 'setup');
  const service = createLocalAuthService({ notesDir: root, setupTokenFile,
    ownerAuthority: { ready: async () => { throw new Error('corrupt'); } } });
  await service.ready(); expect(service.humanAuthAvailable()).toBe(false);
  expect(service.sessionFromRequest({ headers: {} })).toBeNull();
  expect(service.startSessionForUser('active')).toMatchObject({ status: 503, body: { code: 'AUTH_RECOVERY_REQUIRED' } });
  saveState(service.filePath, { ...emptyState(), users: [
    { id: 'active', username: 'active@example.com', email: 'active@example.com', role: 'keeper' },
    { id: 'disabled', username: 'disabled@example.com', email: 'disabled@example.com', role: 'keeper', disabled: true }] });
  expect(service.invitationIdentityEligible('new@example.com')).toBe(true);
  expect(service.invitationIdentityEligible('active@example.com')).toBe(true);
  expect(service.invitationIdentityEligible('disabled@example.com')).toBe(false);
  expect(service.invitationIdentityEligible('not-an-email')).toBe(true);
  fs.rmSync(root, { recursive: true, force: true });
});

test('live active Owner session predicate fails closed across stale and mismatched bindings', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'owner-session-live-'));
  const setupTokenFile = path.join(root, 'setup-token'); fs.writeFileSync(setupTokenFile, 'setup');
  const service = createLocalAuthService({ notesDir: root, setupTokenFile });
  saveState(service.filePath, { ...emptyState(), users: [
    { id: 'owner', username: 'owner', role: 'owner' }, { id: 'disabled', username: 'disabled', role: 'owner', disabled: true }
  ], sessions: [
    { id: 'live', userId: 'owner', expiresAt: '2099-01-01T00:00:00.000Z' },
    { id: 'expired', userId: 'owner', expiresAt: '2020-01-01T00:00:00.000Z' },
    { id: 'disabled-session', userId: 'disabled', expiresAt: '2099-01-01T00:00:00.000Z' }
  ] });
  expect(service.isLiveActiveOwnerSession({ ownerId: 'owner', sessionId: 'live' })).toBe(true);
  expect(service.isLiveActiveOwnerSession({ ownerId: 'owner', sessionId: 'expired' })).toBe(false);
  expect(service.isLiveActiveOwnerSession({ ownerId: 'other', sessionId: 'live' })).toBe(false);
  expect(service.isLiveActiveOwnerSession({ ownerId: 'disabled', sessionId: 'disabled-session' })).toBe(false);
  expect(service.isLiveActiveOwnerSession()).toBe(false);
  fs.rmSync(root, { recursive: true, force: true });
});
