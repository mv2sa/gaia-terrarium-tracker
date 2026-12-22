'use strict';

const express = require('express');
const request = require('supertest');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { createAuthAccountsRouter } = require('../routes/auth');
const { createBuzzService } = require('../lib/services/buzz');
const { createStaticRouter } = require('../routes/static');
const { createCameraLiveRouter } = require('../routes/camera-live');
const { createTerrariumsService } = require('../lib/services/terrariums');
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
    }), revokeDisabledPush: buzz.revokeDisabledPush, logger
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

function cameras(overrides = {}) {
  const notesDir = temp();
  const garden = { id: 'garden', name: 'Garden', has_camera: false };
  let registry = { default_terrarium: 'garden', terrariums: [garden, { id: 'other' }] };
  const loadRegistry = () => registry;
  const configs = new Map([['garden', { configured: true, host: 'fixture.invalid', username: 'example', password: 'synthetic' }]]);
  const deleteConfig = jest.fn(id => configs.delete(id));
  const readConfig = jest.fn(id => configs.get(id));
  const writeConfig = jest.fn(value => configs.set(value.terrariumId, value));
  const getSnapshot = jest.fn(() => Buffer.from([255, 216, 255]));
  const createClient = jest.fn(() => ({ getSnapshot }));
  const renderStates = new Map();
  const stageConfig = jest.fn((id, cleanupOnly) => {
    if (cleanupOnly) return null;
    const existing = configs.get(id);
    if (!existing) return null;
    deleteConfig(id);
    return action => { if (action === 'restore') configs.set(id, existing); };
  });
  const cameraRetirement = require('../lib/camera-retirement').createCameraRetirement({ loadRegistry, stageConfig });
  const terrariums = createTerrariumsService({
    fs, path, notesDir, logger, renderStates, loadRegistry, cameraRetirement,
    getRegistryTerrariums: data => data.terrariums, isReferenceZone: () => false,
    findPreservedTerrariumByName: () => garden, isReservedOperationalRootName: () => false,
    reservedTerrariumIds: new Set(), getTerrariumTimelapseOutputDir: id => path.join(notesDir, 'videos', id),
    buildSeedBaseline: () => ({}), writeBaselineFiles: jest.fn(),
    mutateRegistryDurablySync: fn => {
      const next = fn(registry);
      registry = next.registry || next;
      return registry;
    },
    ...overrides
  });
  const app = express();
  app.use(express.json());
  app.use(createCameraLiveRouter({ logger, readConfig, writeConfig, deleteConfig, createClient, cameraRetirement }));
  return { client: request(app), terrariums, readConfig, writeConfig, deleteConfig, getSnapshot, renderStates, configs, loadRegistry, stageConfig };
}

const configPath = '/api/cameras/garden/config';
const livePath = '/api/cameras/garden/live';
const config = { host: 'fixture.invalid', username: 'example', password: 'synthetic' };
test.each(['notes', 'videos', 'both'])('reports committed removal and independent pending cleanup: %s', failure => {
  const io = Object.create(fs);
  io.rmSync = jest.fn(file => {
    const kind = path.basename(path.dirname(file)) === 'videos' ? 'videos' : 'notes';
    if (failure === 'both' || failure === kind) throw new Error('private fixture detail');
  });
  const f = cameras({ fs: io });
  f.stageConfig.mockReturnValueOnce(() => { throw new Error('camera disposal'); });
  const result = f.terrariums.deleteTerrarium('garden', { preserveData: false });
  expect(io.rmSync).toHaveBeenCalledTimes(2);
  expect(result.body).toMatchObject({ removed: 'garden', preservedData: false, cameraCleanupPending: true,
    dataCleanupPending: failure !== 'videos', videoCleanupPending: failure !== 'notes' });
  expect(f.loadRegistry().terrariums.map(item => item.id)).toEqual(['other']);
  expect(JSON.stringify(result)).not.toContain('private');
});

test.each([true, false])('removal retires live configuration and stale editors through re-creation (preserve: %s)', async preserveData => {
  const f = cameras();
  const editor = await f.client.get(configPath).expect(200);
  await f.client.get(livePath).expect(200);
  expect(f.terrariums.deleteTerrarium('garden', { preserveData }).body).toMatchObject({ removed: 'garden', preservedData: preserveData });
  expect(f.configs.has('garden')).toBe(false);
  await f.client.get(livePath).expect(404);
  await f.client.get(configPath).expect(404);
  expect(f.loadRegistry().default_terrarium).toBe('other');
  expect((await f.terrariums.createTerrarium({ name: 'Garden' })).status).toBe(201);
  await f.client.put(configPath).set('X-Camera-Revision', editor.headers['x-camera-revision']).send(config).expect(409);
  await f.client.get(livePath).expect(404);
  expect(f.getSnapshot).toHaveBeenCalledTimes(1);
  expect(f.writeConfig).not.toHaveBeenCalled();
});

test('render guards precede retirement; cleanup failure leaves the registration available for retry', () => {
  const f = cameras();
  f.renderStates.set('garden', { renderActive: true });
  expect(f.terrariums.deleteTerrarium('garden').status).toBe(409);
  expect(f.deleteConfig).not.toHaveBeenCalled();
  f.renderStates.clear();
  f.deleteConfig.mockImplementationOnce(() => { throw new Error('private fixture detail'); });
  const failed = f.terrariums.deleteTerrarium('garden');
  expect(failed.status).toBe(503);
  expect(JSON.stringify(failed)).not.toContain('private');
  expect(f.loadRegistry().terrariums).toHaveLength(2);
  expect(f.terrariums.deleteTerrarium('garden').body.removed).toBe('garden');
});

for (const preserveData of [true, false]) {
  test.each(['onBeforeDeleteTerrarium', 'mutateRegistryDurablySync', 'before publication', 'changed target'])(
    `a refusal in %s leaves the camera and its settings intact (preserve: ${preserveData})`, async hook => {
      const refusal = () => { throw new Error('Removal did not start'); };
      const f = cameras(hook === 'before publication' ? { mutateRegistryDurablySync: fn => { fn(f.loadRegistry()); refusal(); } }
        : hook === 'changed target' ? { mutateRegistryDurablySync: fn => fn({ terrariums: [{ id: 'other' }] }) }
          : { [hook]: refusal });
      const editor = await f.client.get(configPath).expect(200);
      expect(f.terrariums.deleteTerrarium('garden', { preserveData }).status).toBe(hook === 'changed target' ? 409 : 500);
      expect(f.loadRegistry().terrariums).toHaveLength(2);
    expect(f.deleteConfig).toHaveBeenCalledTimes(Number(['before publication', 'onBeforeDeleteTerrarium'].includes(hook)));
      const current = await f.client.get(configPath).expect(200);
      expect(current.headers['x-camera-revision']).toBe(editor.headers['x-camera-revision']);
      expect(current.body.configured).toBe(true);
      await f.client.get(livePath).expect(200);
    }
  );

  test(`a disposal failure after publication keeps the camera disconnected (preserve: ${preserveData})`, async () => {
    const f = cameras();
    const editor = await f.client.get(configPath).expect(200);
    f.stageConfig.mockImplementationOnce(id => {
      f.configs.delete(id);
      return () => { throw new Error('private fixture'); };
    });
    const result = f.terrariums.deleteTerrarium('garden', { preserveData });
    expect(result.body).toMatchObject({ removed: 'garden', preservedData: preserveData, cameraCleanupPending: true });
    expect(JSON.stringify(result)).not.toContain('private');
    f.loadRegistry().terrariums.push({ id: 'garden' });
    await f.client.get(livePath).expect(404);
    await f.client.put(configPath).set('X-Camera-Revision', editor.headers['x-camera-revision']).send(config).expect(409);
    expect(f.writeConfig).not.toHaveBeenCalled();
  });
}

test('a pending snapshot cannot deliver a retired feed', async () => {
  const f = cameras();
  const started = Promise.withResolvers();
  const snapshot = Promise.withResolvers();
  f.getSnapshot.mockImplementation(() => { started.resolve(); return snapshot.promise; });
  const response = f.client.get(livePath).then(res => res);
  await started.promise;
  f.terrariums.deleteTerrarium('garden');
  snapshot.resolve(Buffer.from([255, 216, 255]));
  expect((await response).status).toBe(404);
});

test('camera updates hold removal until the write settles, then a fresh removal retires the stored config', async () => {
  const f = cameras();
  const started = Promise.withResolvers();
  const deferred = Promise.withResolvers();
  const editor = await f.client.get(configPath).expect(200);
  f.writeConfig.mockImplementation(() => { started.resolve(); return deferred.promise; });
  const saved = f.client.put(configPath).set('X-Camera-Revision', editor.headers['x-camera-revision']).send(config).then(res => res);
  await started.promise;
  const removal = f.terrariums.deleteTerrarium('garden');
  deferred.resolve();
  expect((await saved).status).toBe(200);
  expect(removal).toMatchObject({ status: 409, body: { code: 'CAMERA_BUSY' } });
  expect(f.deleteConfig).not.toHaveBeenCalled();
  expect(f.terrariums.deleteTerrarium('garden').body.removed).toBe('garden');
  expect(f.configs.has('garden')).toBe(false);
});

test('a failed orphan cleanup blocks re-creation until the stored configuration is gone', async () => {
  const f = cameras();
  f.terrariums.deleteTerrarium('garden');
  f.configs.set('garden', config);
  f.deleteConfig.mockImplementationOnce(() => { throw new Error('storage failure'); });
  expect((await f.terrariums.createTerrarium({ name: 'Garden' })).status).toBe(503);
  await f.client.get(livePath).expect(404);
  expect((await f.terrariums.createTerrarium({ name: 'Garden' })).status).toBe(201);
  expect(f.configs.has('garden')).toBe(false);
});
