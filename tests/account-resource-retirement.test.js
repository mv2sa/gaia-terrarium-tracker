'use strict';

const express = require('express');
const request = require('supertest');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { createAuthAccountsRouter } = require('../routes/auth');
const { createBuzzService } = require('../lib/services/buzz');
const { createStaticRouter } = require('../routes/static');
const { trackTempDir, cleanupTempDirs } = require('./temp-dir-cleanup')(fs);

afterAll(cleanupTempDirs);
const temp = () => trackTempDir(path.join(os.tmpdir(), 'retirement-'));
const logger = { error: jest.fn(), warn: jest.fn() };

test.each(['missing', 'unconfigured', 'configured'])('paused startup checks the actual %s Local Auth roster', mode => {
  const { createSettingsComposition } = require('../lib/route-wiring/demo-config-routes');
  const { createLocalAuthService } = require('../lib/local-auth');
  const { emptyState, saveState, createUser } = require('../lib/local-auth-store');
  const { createBuzzPushStore } = require('../lib/buzz-push-store');
  const crypto = require('node:crypto');
  const notesDir = temp();
  const auth = createLocalAuthService({ notesDir });
  const store = createBuzzPushStore({ fs, path, notesDir });
  const configured = mode === 'configured';
  const state = configured ? createUser(emptyState(), { username: 'sample', email: 'sample@example.com', password: 'long-enough-password' }).state : emptyState();
  if (mode !== 'missing') saveState(auth.filePath, state);
  const retained = state.users[0]?.id || 'other';
  for (const [index, user] of [retained, 'subject'].entries()) {
    store.subscribe(user, { endpoint: `https://web.push.apple.com/fixture-${index}`, keys: {
      p256dh: crypto.createECDH('prime256v1').generateKeys().toString('base64url'), auth: crypto.randomBytes(16).toString('base64url') } });
  }
  const settings = createSettingsComposition({ core: { fs, path }, paths: { NOTES_DIR: notesDir }, constants: {}, services: {},
    auth: { localAuthEnabled: () => true, getLocalAuthService: () => auth } }, () => false);
  try { settings.startBuzz(); } finally { settings.buzz.stop(); }
  expect(store.statusForUser(retained).subscriptionCount).toBe(1);
  expect(store.statusForUser('subject').subscriptionCount).toBe(Number(!configured));
});

test.each(['demote_owner', 'remove_owner_access'])('paused startup handles a pending %s without granting delivery', async action => {
  const { createSettingsComposition } = require('../lib/route-wiring/demo-config-routes');
  const { createLocalAuthService } = require('../lib/local-auth');
  const { emptyState, createUser, createSession, saveState } = require('../lib/local-auth-store');
  const { createBuzzPushStore } = require('../lib/buzz-push-store');
  const crypto = require('node:crypto');
  const notesDir = temp();
  const auth = createLocalAuthService({ notesDir, ownerAuthorityDependencies: {
    grantStore: { consume: () => true }, publishAudit: async () => {},
    credentialCleanup: jest.fn().mockRejectedValueOnce(new Error('pending'))
  } });
  const actor = createUser(emptyState(), { username: 'actor', password: 'fixture password' });
  const target = createUser(actor.state, { username: 'subject', password: 'fixture password' });
  target.user.role = 'owner';
  const { state, session } = createSession(target.state, actor.user.id);
  saveState(auth.filePath, state);
  const store = createBuzzPushStore({ fs, path, notesDir });
  store.subscribe(target.user.id, { endpoint: 'https://web.push.apple.com/fixture', keys: {
    p256dh: crypto.createECDH('prime256v1').generateKeys().toString('base64url'), auth: crypto.randomBytes(16).toString('base64url') } });
  const result = await auth.requestOwnerAuthority({ actorId: actor.user.id, targetId: target.user.id, sessionId: session.id,
    action, grant: 'synthetic', authorityRevision: state.authorityRevision, actorLabel: 'First', subjectLabel: 'Other' });
  expect(result.status).toBe(202);
  const settings = createSettingsComposition({ core: { fs, path }, paths: { NOTES_DIR: notesDir }, constants: {}, services: {},
    auth: { localAuthEnabled: () => true, getLocalAuthService: () => auth } }, () => false);
  const pending = settings.buzz.pendingPushCleanup(auth.listAccounts());
  expect(pending.has(target.user.id)).toBe(action === 'remove_owner_access');
  try { settings.startBuzz(); } finally { settings.buzz.stop(); }
  const subject = auth.listAccounts().find(a => a.id === target.user.id);
  expect(settings.buzz.pendingPushCleanup([subject]).size).toBe(0);
  expect(subject.revocation_pending).toBe(true);
  expect(require('../lib/application-authorization').canAccessMonitoring(subject, false)).toBe(false);
  expect(store.statusForUser(target.user.id).subscriptionCount).toBe(Number(action === 'demote_owner'));
  await auth.recoverOwnerAuthority();
  expect(auth.listAccounts().find(a => a.id === subject.id).revocation_pending).toBe(false);
  expect(store.statusForUser(target.user.id).subscriptionCount).toBe(Number(action === 'demote_owner'));
});

test.each(['retirement', 'startup'])('a failed directory sync during %s stays pending through an unsuccessful retry', mode => {
  const { createBuzzPushStore } = require('../lib/buzz-push-store');
  const crypto = require('node:crypto');
  const notesDir = temp(), storage = Object.create(fs);
  const pushStore = createBuzzPushStore({ fs: storage, path, notesDir });
  for (const id of ['actor', 'subject']) pushStore.subscribe(id, { endpoint: `https://web.push.apple.com/${id}`, keys: {
    p256dh: crypto.createECDH('prime256v1').generateKeys().toString('base64url'), auth: crypto.randomBytes(16).toString('base64url') } });
  let cleanup, retired = mode === 'startup';
  const clearIntervalFn = jest.fn(), acquire = jest.fn();
  const buzz = createBuzzService({ store: { snapshot: () => ({ monitoring: false }) }, acquire, pushStore, pushSender: {},
    readPushEligibleUsers: () => ({ verified: true, eligibleIds: new Set(retired ? ['actor'] : ['actor', 'subject']) }),
    setIntervalFn: fn => { cleanup = fn; return 7; }, clearIntervalFn, featureEnabled: () => true, logger });
  storage.fsyncSync = fd => {
    if (fs.fstatSync(fd).isDirectory()) throw new Error('storage unavailable');
    fs.fsyncSync(fd);
  };
  const accounts = [{ id: 'subject', revocation_pending: true }, { id: 'actor' }];
  const fail = jest.fn();
  buzz.start();
  if (!retired) {
    retired = true;
    try { buzz.revokeDisabledPush('subject'); } catch { fail(); }
  }
  expect(fail).toHaveBeenCalledTimes(Number(mode === 'retirement'));
  expect(pushStore.statusForUser('subject').subscriptionCount).toBe(0);
  expect(buzz.pendingPushCleanup(accounts)).toEqual(new Set(['subject']));
  cleanup();
  expect(clearIntervalFn).not.toHaveBeenCalled();
  expect(buzz.pendingPushCleanup(accounts)).toEqual(new Set(['subject']));
  expect(() => buzz.revokeDisabledPush('subject')).toThrow();
  storage.fsyncSync = fs.fsyncSync;
  cleanup();
  expect(clearIntervalFn).toHaveBeenCalledWith(7);
  expect(buzz.pendingPushCleanup(accounts).size).toBe(0);
  expect(pushStore.statusForUser('actor').subscriptionCount).toBe(1);
  expect(acquire).not.toHaveBeenCalled();
  buzz.stop();
});

function restartAfterRename(verified = true) {
  const { createBuzzPushStore } = require('../lib/buzz-push-store');
  const crypto = require('node:crypto');
  const storage = Object.create(fs), notesDir = temp();
  const open = () => createBuzzPushStore({ fs: storage, path, notesDir });
  const original = open();
  original.subscribe('subject', { endpoint: 'https://web.push.apple.com/fixture', keys: {
    p256dh: crypto.createECDH('prime256v1').generateKeys().toString('base64url'), auth: crypto.randomBytes(16).toString('base64url') } });
  storage.fsyncSync = fd => {
    if (fs.fstatSync(fd).isDirectory()) throw new Error('directory sync failed');
    fs.fsyncSync(fd);
  };
  expect(() => original.revokeUser('subject', undefined, true)).toThrow();
  const pushStore = open();
  expect(pushStore.listSubscriptions()).toEqual([]);
  const acquire = jest.fn(), clearIntervalFn = jest.fn();
  let retry;
  const prune = jest.spyOn(pushStore, 'pruneIneligibleUsers');
  const schedule = jest.fn(fn => { retry = fn; return 7; });
  const buzz = createBuzzService({ store: { snapshot: () => ({ monitoring: false }) }, acquire, pushStore, pushSender: {},
    readPushEligibleUsers: () => ({ verified, eligibleIds: new Set(['actor']) }),
    setIntervalFn: schedule, clearIntervalFn, featureEnabled: () => true, logger });
  const reenableKeeper = jest.fn(() => ({ status: 200, body: { disabled: false } }));
  const client = accounts(buzz, { listAccounts: () => [{ id: 'subject', disabled: true }], reenableKeeper });
  const restore = () => client.post('/api/auth/accounts/subject/reenable').send({ grant: 'synthetic', authority_revision: 2 });
  const pending = async () => (await client.get('/api/auth/accounts').expect(200)).body.accounts[0].pushCleanupPending;
  buzz.start();
  return { buzz, storage, retry, schedule, prune, clearIntervalFn, acquire, pending, restore, reenableKeeper,
    recoverRoster() { verified = true; } };
}

test('roster recovery after restart clears the warning without a restore request', async () => {
  const f = restartAfterRename(false);
  expect(f.schedule).toHaveBeenCalledTimes(1);
  f.retry();
  expect(f.prune).not.toHaveBeenCalled();
  f.recoverRoster();
  expect(await f.pending()).toBe(true);
  f.retry();
  expect(f.schedule).toHaveBeenCalledTimes(1);
  expect(f.clearIntervalFn).not.toHaveBeenCalled();
  expect(await f.pending()).toBe(true);
  f.storage.fsyncSync = jest.fn(fs.fsyncSync);
  f.retry();
  expect(f.clearIntervalFn).toHaveBeenCalledWith(7);
  expect(f.storage.fsyncSync).toHaveBeenCalledTimes(1);
  expect(await f.pending()).toBeUndefined();
  expect(f.reenableKeeper).not.toHaveBeenCalled();
  expect(f.acquire).not.toHaveBeenCalled();
  f.buzz.stop();
});

test.each(['retry', 'restore'])('restarting after rename requires durable confirmation by %s', async recovery => {
  const { buzz, storage, retry, clearIntervalFn, acquire, pending, restore, reenableKeeper } = restartAfterRename();
  expect(await pending()).toBe(true);
  await restore().expect(503);
  expect(reenableKeeper).not.toHaveBeenCalled();
  retry();
  expect(clearIntervalFn).not.toHaveBeenCalled();
  expect(await pending()).toBe(true);
  storage.fsyncSync = jest.fn(fs.fsyncSync);
  if (recovery === 'retry') retry();
  await restore().expect(200);
  expect(reenableKeeper).toHaveBeenCalledTimes(1);
  expect(await pending()).toBeUndefined();
  if (recovery === 'restore') retry();
  expect(clearIntervalFn).toHaveBeenCalledWith(7);
  expect(storage.fsyncSync).toHaveBeenCalledTimes(1);
  expect(acquire).not.toHaveBeenCalled();
  buzz.stop();
});

test('a paused retry after a roster exception rechecks retention and stops on shutdown', () => {
  const pruneIneligibleUsers = jest.fn();
  const clearIntervalFn = jest.fn(), setIntervalFn = jest.fn(() => 8), acquire = jest.fn();
  const retainedIds = new Set(['owner', 'pending-demotion']);
  const readPushEligibleUsers = jest.fn(() => { throw new Error('roster offline'); });
  const buzz = createBuzzService({ store: { snapshot: () => ({ monitoring: false }) }, acquire,
    pushStore: { pruneIneligibleUsers }, pushSender: {}, readPushEligibleUsers,
    setIntervalFn, clearIntervalFn, featureEnabled: () => true, logger });
  buzz.start();
  expect(setIntervalFn).toHaveBeenCalledTimes(1);
  expect(pruneIneligibleUsers).not.toHaveBeenCalled();
  readPushEligibleUsers.mockReturnValueOnce({ verified: true, eligibleIds: new Set(['owner']), retainedIds });
  setIntervalFn.mock.calls[0][0]();
  expect(pruneIneligibleUsers).toHaveBeenCalledWith(retainedIds, new Set());
  expect(clearIntervalFn).toHaveBeenCalledWith(8);
  buzz.reconcilePushSubscriptions();
  expect(setIntervalFn).toHaveBeenCalledTimes(2);
  buzz.stop();
  expect(clearIntervalFn).toHaveBeenCalledTimes(2);
  expect(acquire).not.toHaveBeenCalled();
});

test('a completed removal with failed alert storage reports pending cleanup and retries locally while paused', async () => {
  const saved = new Set(['actor', 'subject']);
  let cleanup, removed = false;
  const clearIntervalFn = jest.fn(), acquire = jest.fn();
  const pushStore = {
    revokeUser: () => { throw new Error('unavailable'); },
    listSubscriptions: () => [...saved].map(userId => ({ userId })),
    pruneIneligibleUsers: ids => { for (const id of saved) if (!ids.has(id)) saved.delete(id); }
  };
  const buzz = createBuzzService({ store: { snapshot: () => ({ monitoring: false }) }, acquire, pushStore, pushSender: {},
    readPushEligibleUsers: () => ({ verified: true, eligibleIds: new Set(removed ? ['actor'] : ['actor', 'subject']) }),
    setIntervalFn: callback => { cleanup = callback; return 7; }, clearIntervalFn, featureEnabled: () => true, logger });
  const client = accounts(buzz, {
    requestOwnerAuthority: () => { removed = true; return { status: 200, phase: 'complete', operation_id: 'fixture', pendingCommitted: true }; },
    listAccounts: () => [{ id: 'actor' }, { id: 'subject', removed, disabled: removed }]
  });
  buzz.start();
  const result = await client.delete('/api/auth/accounts/subject').send(confirmation).expect(200);
  expect(result.body).toMatchObject({ phase: 'complete', pushCleanupPending: true });
  expect((await client.get('/api/auth/accounts')).body.accounts).toEqual([
    { id: 'actor' }, { id: 'subject', removed: true, disabled: true, pushCleanupPending: true }
  ]);
  cleanup();
  expect(clearIntervalFn).toHaveBeenCalledWith(7);
  expect((await client.get('/api/auth/accounts')).body.accounts[1]).not.toHaveProperty('pushCleanupPending');
  expect([...saved]).toEqual(['actor']);
  expect(acquire).not.toHaveBeenCalled();
  buzz.stop();
});

function pausedBuzz(eligibleIds) {
  const subscriptions = new Set(['subject', 'actor']);
  const pushStore = {
    revokeUser: jest.fn(id => subscriptions.delete(id)),
    pruneIneligibleUsers: jest.fn(ids => {
      for (const id of subscriptions) if (!ids.has(id)) subscriptions.delete(id);
    })
  };
  const acquire = jest.fn();
  const buzz = createBuzzService({
    store: { snapshot: () => ({ monitoring: false }) }, acquire, pushStore, pushSender: {},
    readPushEligibleUsers: () => ({ verified: true, eligibleIds }), featureEnabled: () => true, logger
  });
  return { acquire, buzz, subscriptions, pushStore };
}

test('startup after interrupted removal prunes a removed account even while monitoring stays paused', () => {
  const { acquire, buzz, subscriptions } = pausedBuzz(new Set(['actor']));
  buzz.start();
  buzz.stop();
  expect(acquire).not.toHaveBeenCalled();
  expect([...subscriptions]).toEqual(['actor']);
});

function accounts(buzz, service) {
  const app = express();
  app.use(express.json());
  app.use(createAuthAccountsRouter({
    localAuthEnabled: () => true, getLocalAuthService: () => ({
      sessionFromRequest: () => ({ user: { role: 'owner', id: 'actor' }, session: { id: 'synthetic' } }), ...service
    }), revokeDisabledPush: buzz.revokeDisabledPush, pendingPushCleanup: buzz.pendingPushCleanup, logger
  }));
  return request(app);
}

const confirmation = { grant: 'synthetic', authority_revision: 1, actor_label: 'First', subject_label: 'Second' };
test.each(['complete', 'pending', 'interrupted', 'denied'])('Owner removal (%s) retires only committed targets during pause', async phase => {
  const { buzz, subscriptions } = pausedBuzz(new Set(['actor', 'subject']));
  const status = { complete: 200, pending: 202, interrupted: 202, denied: 403 }[phase];
  const client = accounts(buzz, { requestOwnerAuthority: async () => {
    if (phase === 'interrupted') throw Object.assign(new Error(), { pendingCommitted: true, operationId: 'op' });
    return { status, pendingCommitted: status < 400, operation_id: 'op', phase };
  } });
  await client.delete('/api/auth/accounts/subject').send(confirmation).expect(status);
  expect(subscriptions.has('actor')).toBe(true);
  expect(subscriptions.has('subject')).toBe(phase === 'denied');
});

test('an interrupted cleanup is retried before restoring access and cannot restore old alerts', async () => {
  const { buzz, pushStore, subscriptions } = pausedBuzz(new Set(['actor']));
  const reenableKeeper = jest.fn(() => ({ status: 200, body: { disabled: false } }));
  const client = accounts(buzz, {
    requestOwnerAuthority: () => ({ status: 202, pendingCommitted: true, operation_id: 'op' }),
    listAccounts: () => [{ id: 'subject', disabled: true, removed: true }], reenableKeeper
  });
  const unavailable = () => { throw new Error('fixture unavailable'); };
  pushStore.revokeUser.mockImplementationOnce(unavailable).mockImplementationOnce(unavailable);
  await client.delete('/api/auth/accounts/subject').send(confirmation).expect(202);
  const restore = () => client.post('/api/auth/accounts/subject/reenable').send({ grant: 'synthetic', authority_revision: 2 });
  await restore().expect(503);
  expect(reenableKeeper).not.toHaveBeenCalled();
  await restore().expect(200);
  expect([...subscriptions]).toEqual(['actor']);
});

test('a successful lifecycle retry cleans the removed account without revoking a current Keeper', async () => {
  const { buzz, subscriptions } = pausedBuzz(new Set(['actor']));
  const client = accounts(buzz, {
    retryOwnerAuthority: () => ({ status: 200, phase: 'complete' }),
    listAccounts: () => [{ id: 'subject', removed: true }, { id: 'actor', removed: false }]
  });
  await client.post('/api/auth/owner-operations/op/retry').send({}).expect(200);
  expect([...subscriptions]).toEqual(['actor']);
});

test('generated media stays outside Demo while the real workspace retains range playback', async () => {
  const publicDir = temp();
  const directory = path.join(publicDir, 'timelapse', 'garden');
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(path.join(directory, 'timelapse.mp4'), 'synthetic real-workspace clip');
  const app = express();
  let active = true;
  const tPaths = { terrariumId: 'garden' };
  app.use((req, res, next) => { req.tPaths = tPaths; next(); });
  const service = { timelapseVideoPath: jest.fn(() => null) };
  app.use(createStaticRouter({ publicDir, service, setAppShellNoCacheHeaders: jest.fn(),
    resolveActiveDemoScope: () => ({ active }) }));
  const url = '/timelapse/garden/timelapse.mp4';
  await request(app).get(url).expect(404);
  await request(app).head(url).expect(404);
  active = false;
  await request(app).get(url).set('Range', 'bytes=0-3').expect(206).expect('Cache-Control', /no-store/);
  tPaths.demo = true;
  await request(app).get(url).expect(404);
  await request(app).get('/timelapse.mp4').expect(200).expect('Content-Type', /video\/mp4/);
  expect(service.timelapseVideoPath).not.toHaveBeenCalled();
});
