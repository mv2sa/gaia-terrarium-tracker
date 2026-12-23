'use strict';

// Integration test: the real server with Local Auth enabled enforces Owner/Keeper/Demo
// authorization after the Arcadia scope policy and before the AI execution gate.

const fs = require('fs');
const os = require('os');
const path = require('path');
const request = require('supertest');
const { trackTempDir, cleanupTempDirs } = require('./temp-dir-cleanup')(fs);

afterAll(cleanupTempDirs);

function makeApp() {
  jest.resetModules();
  const root = trackTempDir(path.join(os.tmpdir(), 'authz-server-int-'));
  const notesDir = path.join(root, 'notes');
  const demoNotesDir = path.join(root, 'demo-notes');
  const timelapseDir = path.join(root, 'timelapse');
  const publicDir = path.join(root, 'public');
  fs.mkdirSync(path.join(notesDir, 'primary'), { recursive: true });
  fs.mkdirSync(timelapseDir, { recursive: true });
  fs.mkdirSync(demoNotesDir, { recursive: true });
  fs.mkdirSync(publicDir, { recursive: true });
  fs.writeFileSync(
    path.join(notesDir, 'terrariums.json'),
    JSON.stringify({
      default_terrarium: 'primary',
      terrariums: [{ id: 'primary', name: 'Primary', species: 'Example', theme: 'tropical', has_sensors: false, has_camera: false }]
    }),
    'utf8'
  );

  process.env.LOCAL_AUTH_ENABLED = '1';
  process.env.NOTES_DIR = notesDir;
  process.env.DEMO_NOTES_DIR = demoNotesDir;
  process.env.TIMELAPSE_DIR = timelapseDir;
  process.env.PUBLIC_DIR = publicDir;
  process.env.PI_API_URL = 'http://127.0.0.1:1';
  process.env.TERRARIUM_HELPERS_ONLY = '1';

  return { app: require('../server'), root, notesDir };
}

async function setupUser(app, root, role = 'admin') {
  await request(app).get('/api/auth/status');
  const setupToken = fs.readFileSync(path.join(root, 'notes', 'setup-token.txt'), 'utf8').trim();
  const setup = await request(app).post('/api/auth/setup').send({
    setupToken,
    username: role === 'admin' ? 'Owner' : 'Keeper',
    email: `${role}@example.com`,
    password: 'long-enough-password',
    confirmPassword: 'long-enough-password'
  });
  expect(setup.status).toBe(200);
  return setup.headers['set-cookie'][0];
}

afterEach(() => {
  delete process.env.LOCAL_AUTH_ENABLED;
  delete process.env.NOTES_DIR;
  delete process.env.DEMO_NOTES_DIR;
  delete process.env.TIMELAPSE_DIR;
  delete process.env.PUBLIC_DIR;
  delete process.env.PI_API_URL;
  delete process.env.TERRARIUM_HELPERS_ONLY;
});

describe('authorization server integration', () => {
  test('a registered demo-prefixed default preserves real account and camera controls until Demo is active', async () => {
    const { app, root, notesDir } = makeApp();
    const cookie = await setupUser(app, root);
    const id = 'demo-garden';
    fs.writeFileSync(path.join(notesDir, 'terrariums.json'), JSON.stringify({
      default_terrarium: id, terrariums: [{ id, name: 'Garden', has_camera: true, has_sensors: false }]
    }));
    const directory = path.join(root, 'public', 'timelapse', id);
    fs.mkdirSync(directory, { recursive: true });
    fs.writeFileSync(path.join(directory, 'timelapse.mp4'), 'synthetic clip');
    const read = url => request(app).get(url).set('Cookie', cookie);
    const camera = `/api/cameras/${id}/config`, video = `/timelapse/${id}/timelapse.mp4`;
    const accounts = await read('/api/auth/accounts').expect(200);
    expect(accounts.body.accounts).toHaveLength(1);
    expect((await read(camera).expect(200)).body.configured).toBe(false);
    await read(video).set('Range', 'bytes=0-3').expect(206);
    await request(app).post('/api/demo/provision').set('Cookie', cookie).send({ anchorDate: '2026-06-18' }).expect(201);
    await read('/api/auth/accounts').expect(403);
    expect([403, 404]).toContain((await read(camera)).status);
    await read(video).expect(404);
  }, 15000);

  test('environment timing is available in an authenticated demo workspace without real fallback', async () => {
    const { app, root, notesDir } = makeApp();
    const cookie = await setupUser(app, root, 'admin');
    fs.writeFileSync(path.join(notesDir, 'primary', 'enclosure_baseline.json'), JSON.stringify({
      schedules: { main_lights: [{ start_time: '01:23', end_time: '02:34', name: 'PRIVATE_REAL_SCHEDULE' }] }
    }));
    const originalFetch = global.fetch;
    global.fetch = jest.fn(() => { throw new Error('Demo must not call live integrations'); });
    try {
      const unknown = await request(app).get('/api/environment-events?terrarium=unknown').set('Cookie', cookie);
      expect(unknown.status).toBe(404);
      expect(JSON.stringify(unknown.body)).not.toContain('PRIVATE_REAL_SCHEDULE');
      const provision = await request(app).post('/api/demo/provision').set('Cookie', cookie).send({ anchorDate: '2026-06-18' });
      expect(provision.status).toBe(201);
      const response = await request(app).get('/api/environment-events')
        .query({ terrarium: 'demo-arcadia', format: 'v2', range: '1d', date: '2026-06-18', as_of: '2026-06-19T12:00:00.000Z' })
        .set('Cookie', cookie);
      expect(global.fetch).not.toHaveBeenCalled();
      expect(response.status).toBe(200);
      expect(response.body.events).toEqual(expect.any(Array));
      expect(response.body.events.length).toBeGreaterThan(0);
      expect(JSON.stringify(response.body)).not.toContain('PRIVATE_REAL_SCHEDULE');
    } finally { global.fetch = originalFetch; }
  }, 15000);
  test('Buzz requires real installation authority and keeps reveal, start, hide and resume separate', async () => {
    const { app, root } = makeApp();
    expect((await request(app).get('/api/buzz')).status).toBe(401);
    const cookie = await setupUser(app, root);
    const setFlag = enabled => request(app).put('/api/experimental-features').set('Cookie', cookie)
      .send({ feature: 'monitoring_incidents', enabled });
    const inbox = () => request(app).get('/api/buzz').set('Cookie', cookie);
    expect((await inbox()).ok).toBe(false);
    expect((await setFlag(true)).body.features.monitoring_incidents).toBe(true);
    const initial = (await inbox()).body;
    expect(initial).toMatchObject({ monitoring: false, everStarted: false, episodes: [], accountId: expect.any(String) });
    const start = await request(app).post('/api/buzz/monitoring').set('Cookie', cookie)
      .set('X-Gaia-Buzz-Account', encodeURIComponent(initial.accountId)).send({ enabled: true });
    expect(start.body).toMatchObject({ monitoring: true, everStarted: true });
    expect((await setFlag(false)).status).toBe(200);
    expect((await inbox()).ok).toBe(false);
    expect((await setFlag(true)).status).toBe(200);
    expect((await inbox()).body).toMatchObject({ monitoring: false, everStarted: true, coverage: 'unknown' });
    const demo = await request(app).post('/api/demo/provision').set('Cookie', cookie).send({ anchorDate: '2026-06-18' });
    expect(demo.status).toBe(201);
    expect((await inbox()).status).toBe(403);
    expect((await request(app).get('/api/buzz/push').set('Cookie', cookie)).status).toBe(403);
    await request(app).post('/api/buzz/push/intent').set('Cookie', cookie)
      .set('X-Gaia-Buzz-Account', encodeURIComponent(initial.accountId)).send({ operation: 'subscribe' }).expect(403);
    expect((await setFlag(false)).status).toBe(403);
  }, 15000);

  test('Buzz Web Push routes enforce auth, Demo isolation, SSRF rejection, and Keeper/Owner subscription lifecycle', async () => {
    const crypto = require('node:crypto');
    const { app, root, notesDir } = makeApp();
    const ownerCookie = await setupUser(app, root, 'admin');

    // Feature off: push endpoints fail closed and never create VAPID files.
    expect((await request(app).get('/api/buzz/push').set('Cookie', ownerCookie)).status).toBe(404);
    expect(fs.existsSync(path.join(notesDir, 'auth', 'buzz-push-vapid.json'))).toBe(false);

    // Reveal Monitoring incidents -> lazily generates VAPID keypair in private auth dir.
    await request(app).put('/api/experimental-features').set('Cookie', ownerCookie)
      .send({ feature: 'monitoring_incidents', enabled: true }).expect(200);
    const pushMeta = await request(app).get('/api/buzz/push').set('Cookie', ownerCookie).expect(200);
    expect(pushMeta.body.publicKey).toMatch(/^[A-Za-z0-9_-]{87}$/);
    expect(pushMeta.body.subscriptionCount).toBe(0);
    expect(fs.statSync(path.join(notesDir, 'auth', 'buzz-push-vapid.json')).mode & 0o777).toBe(0o600);

    const { publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const jwk = publicKey.export({ format: 'jwk' });
    const keys = {
      p256dh: Buffer.concat([Buffer.from([0x04]), Buffer.from(jwk.x, 'base64url'), Buffer.from(jwk.y, 'base64url')]).toString('base64url'),
      auth: crypto.randomBytes(16).toString('base64url')
    };
    const accountPin = encodeURIComponent(pushMeta.body.accountId);
    const subEndpoint = 'https://fcm.googleapis.com/fcm/send/owner-int-sub';
    const keeperEndpoint = 'https://updates.push.services.mozilla.com/wpush/v2/keeper-int';
    const ticket = async (operation, endpoint = subEndpoint, cookie = ownerCookie, pin = accountPin) => {
      const body = { operation };
      if (operation !== 'subscriptions') body.endpointHash = crypto.createHash('sha256').update(endpoint).digest('hex');
      if (operation === 'subscribe') Object.assign(body, { publicKey: pushMeta.body.publicKey, endpoint, keys });
      const view = await request(app).get('/api/buzz/push').set('Cookie', cookie).set('X-Gaia-Buzz-Account', pin).expect(200);
      const intent = await request(app).post('/api/buzz/push/intent').set('Cookie', cookie)
        .set('X-Gaia-Buzz-Revision', view.headers['x-gaia-buzz-revision'])
        .set('X-Gaia-Buzz-Account', pin).send(body).expect(200);
      return intent.body.ticket;
    };

    // Reject the endpoint before issuing a ticket; a substituted target cannot
    // consume a valid ticket either.
    const invalid = 'https://127.0.0.1/ssrf';
    await request(app).post('/api/buzz/push/intent').set('Cookie', ownerCookie)
      .set('X-Gaia-Buzz-Account', accountPin).set('X-Gaia-Buzz-Revision', pushMeta.headers['x-gaia-buzz-revision'])
      .send({ operation: 'subscribe', endpoint: invalid, keys, publicKey: pushMeta.body.publicKey,
        endpointHash: crypto.createHash('sha256').update(invalid).digest('hex') }).expect(400);
    await request(app).post('/api/buzz/push/subscribe').set('Cookie', ownerCookie)
      .set('X-Gaia-Buzz-Ticket', await ticket('subscribe'))
      .set('X-Gaia-Buzz-Account', accountPin)
      .send({ endpoint: invalid, keys }).expect(409, { code: 'BUZZ_PUSH_STALE' });

    // Valid Owner subscribe + unsubscribe.
    const sub = await request(app).post('/api/buzz/push/subscribe').set('Cookie', ownerCookie)
      .set('X-Gaia-Buzz-Ticket', await ticket('subscribe'))
      .set('X-Gaia-Buzz-Account', accountPin)
      .send({ endpoint: subEndpoint, keys }).expect(200);
    expect(sub.body.subscriptionCount).toBe(1);
    expect(fs.statSync(path.join(notesDir, 'auth', 'buzz-push-subscriptions.json')).mode & 0o777).toBe(0o600);

    // Keeper can subscribe their own browser, then disabling Keeper revokes their subscription on reconciliation.
    const { createUser, loadState, saveState } = require('../lib/local-auth');
    const stateFile = path.join(notesDir, 'auth', 'local-auth.json');
    const updated = createUser(loadState(stateFile), { username: 'pushkeeper', email: 'pushkeeper@example.com', password: 'long-enough-password' });
    const keeper = updated.state.users.find(u => u.username === 'pushkeeper');
    keeper.role = 'keeper';
    saveState(stateFile, updated.state);
    const login = await request(app).post('/api/auth/login')
      .send({ email: 'pushkeeper@example.com', password: 'long-enough-password' }).expect(200);
    const keeperCookie = login.headers['set-cookie'][0];
    const keeperPin = encodeURIComponent(keeper.id);
    const keeperSub = await request(app).post('/api/buzz/push/subscribe').set('Cookie', keeperCookie)
      .set('X-Gaia-Buzz-Ticket', await ticket('subscribe', keeperEndpoint, keeperCookie, keeperPin))
      .set('X-Gaia-Buzz-Account', keeperPin)
      .send({ endpoint: keeperEndpoint, keys }).expect(200);
    expect(keeperSub.body.subscriptionCount).toBe(1);

    // Disable keeper account via Owner account management route.
    await request(app).patch(`/api/auth/accounts/${keeper.id}`).set('Cookie', ownerCookie)
      .send({ disabled: true }).expect(200);
    // Revocation is durable before the next push API request, even with monitoring paused.
    expect(JSON.parse(fs.readFileSync(path.join(notesDir, 'auth', 'buzz-push-subscriptions.json'), 'utf8'))
      .subscriptions.map(item => item.userId)).toEqual([pushMeta.body.accountId]);
    await request(app).get('/api/buzz/push').set('Cookie', keeperCookie).expect(401);
    await request(app).get('/api/buzz/push').set('Cookie', ownerCookie).expect(200);
    const persistedSubs = JSON.parse(fs.readFileSync(path.join(notesDir, 'auth', 'buzz-push-subscriptions.json'), 'utf8'));
    expect(persistedSubs.subscriptions.map(item => item.userId)).toEqual([pushMeta.body.accountId]);

    // Owner clean unsubscribe and delete all.
    const unsub = await request(app).post('/api/buzz/push/unsubscribe').set('Cookie', ownerCookie)
      .set('X-Gaia-Buzz-Ticket', await ticket('unsubscribe'))
      .set('X-Gaia-Buzz-Account', accountPin)
      .send({ endpoint: subEndpoint }).expect(200);
    expect(unsub.body.subscriptionCount).toBe(0);
    await request(app).delete('/api/buzz/push/subscriptions').set('Cookie', ownerCookie)
      .set('X-Gaia-Buzz-Ticket', await ticket('subscriptions'))
      .set('X-Gaia-Buzz-Account', accountPin).expect(200);
  }, 15000);

  test('a verified Owner can save Pause while history is missing and the original history remains private', async () => {
    const { app, root, notesDir } = makeApp();
    const cookie = await setupUser(app, root);
    await request(app).put('/api/experimental-features').set('Cookie', cookie)
      .send({ feature: 'monitoring_incidents', enabled: true }).expect(200);
    const inbox = () => request(app).get('/api/buzz').set('Cookie', cookie);
    const { accountId } = (await inbox()).body;
    const decide = (enabled, account = accountId) => request(app).post('/api/buzz/monitoring').set('Cookie', cookie)
      .set('X-Gaia-Buzz-Account', encodeURIComponent(account)).send({ enabled });
    await decide(true).expect(200);
    const file = path.join(notesDir, 'auth', 'buzz-incidents.json');
    fs.renameSync(file, file + '.held');
    await inbox().expect(503);
    await decide(false, 'other-account').expect(403);
    expect(fs.readFileSync(path.join(notesDir, 'auth', 'buzz-monitoring.json'), 'utf8')).toBe('true');
    const paused = await decide(false).expect(200);
    expect(paused.body).toEqual({ accountId, timezone: expect.any(String), monitoring: false, historyUnavailable: true });
    expect((await decide(false)).body).toEqual(paused.body);
    await inbox().expect(503);
    await decide(true).expect(503);
    expect(fs.existsSync(file)).toBe(false);
    fs.renameSync(file + '.held', file);
    expect((await inbox()).body).toMatchObject({ accountId, monitoring: false, everStarted: true });
    await decide(true).expect(200);
  }, 15000);

  test('owner can access owner-only and keeper surfaces', async () => {
    const { app, root } = makeApp();
    const cookie = await setupUser(app, root, 'admin');

    const featureState = await request(app).get('/api/experimental-features').set('Cookie', cookie);
    expect(featureState.status).toBe(200);
    expect(featureState.body).toEqual({ features: { keeper_ai: false, blue_whale: false } });
    const featureWrite = await request(app).put('/api/experimental-features').set('Cookie', cookie)
      .send({ feature: 'keeper_ai', enabled: true });
    expect(featureWrite.status).toBe(200);
    expect(featureWrite.body.features.keeper_ai).toBe(true);

    expect((await request(app).get('/api/smart-plug-sync').set('Cookie', cookie)).status).toBe(503);
    const showPilot = await request(app).put('/api/experimental-features').set('Cookie', cookie)
      .send({ feature: 'smart_plug_sync', enabled: true });
    expect(showPilot.status).toBe(200);
    expect(showPilot.body.features.smart_plug_sync).toBe(true);
    const pilot = await request(app).get('/api/smart-plug-sync').set('Cookie', cookie);
    expect(pilot.status).toBe(200);
    expect(pilot.body).toEqual({ available: true, timezone: expect.any(String), plugs: [], bindings: [] });
    const unknownPilotScope = await request(app).put('/api/smart-plug-sync/binding?terrarium=unknown')
      .set('Cookie', cookie).send({ target: 'ventilation', plugId: 'plug-id', bulbOnly: true });
    expect(unknownPilotScope.status).toBe(404);

    const config = await request(app).get('/api/config').set('Cookie', cookie);
    expect(config.status).toBe(200);

    const observations = await request(app).get('/api/observations').set('Cookie', cookie);
    expect(observations.status).toBe(200);
    const events = await request(app).get('/api/environment-events?terrarium=primary&date=2026-06-18&range=1d').set('Cookie', cookie);
    expect(events.status).toBe(200);
    expect(events.body).toMatchObject({ events: [], source: 'baseline_schedules' });
    const archive = await request(app).get('/api/archive?terrarium=primary').set('Cookie', cookie);
    expect(archive.status).toBe(404);
    const unspecifiedArchive = await request(app).get('/api/archive').set('Cookie', cookie);
    expect(unspecifiedArchive.status).toBe(404);
    const unknownArchive = await request(app).get('/api/archive?terrarium=unknown').set('Cookie', cookie);
    expect(unknownArchive.status).toBe(404);
    const archiveDownload = await request(app).get('/api/archive/download?terrarium=primary&id=missing').set('Cookie', cookie);
    expect(archiveDownload.status).toBe(404);

    const version = await request(app).get('/api/version').set('Cookie', cookie);
    expect(version.status).toBe(200);
  }, 15000);

  test('keeper cannot access owner-only surfaces', async () => {
    const { app, root } = makeApp();
    // Create an owner first so setup passes, then manually create a keeper user.
    const ownerCookie = await setupUser(app, root, 'admin');

    const { createUser, loadState, saveState } = require('../lib/local-auth');
  const stateFile = path.join(root, 'notes', 'auth', 'local-auth.json');
  const state = loadState(stateFile);
  const updated = createUser(state, { username: 'keeper', email: 'keeper@example.com', password: 'long-enough-password' });
  const keeper = updated.state.users.find(u => u.username === 'keeper');
  keeper.role = 'keeper';
  saveState(stateFile, updated.state);

    const login = await request(app).post('/api/auth/login').send({
      email: 'keeper@example.com',
      password: 'long-enough-password'
    });
    expect(login.status).toBe(200);
    expect(login.body.user.role).toBe('keeper');
    const keeperCookie = login.headers['set-cookie'][0];

    const featureState = await request(app).get('/api/experimental-features').set('Cookie', keeperCookie);
    expect(featureState.status).toBe(200);
    expect(featureState.body.features.keeper_ai).toBe(false);
    const featureWrite = await request(app).put('/api/experimental-features').set('Cookie', keeperCookie)
      .send({ feature: 'keeper_ai', enabled: false });
    expect(featureWrite.status).toBe(403);
    expect((await request(app).get('/api/smart-plug-sync').set('Cookie', keeperCookie)).status).toBe(403);
    expect((await request(app).delete('/api/smart-plug-sync/plugs').set('Cookie', keeperCookie).send({ plugId: 'plug-1' })).status).toBe(403);
    await request(app).put('/api/experimental-features').set('Cookie', ownerCookie)
      .send({ feature: 'monitoring_incidents', enabled: true }).expect(200);
    expect((await request(app).get('/api/buzz').set('Cookie', keeperCookie)).body.accountId).toBe(keeper.id);
    for (const target of ['/api/buzz/mute', '/api/buzz/unmute', '/api/buzz/monitoring']) {
      await request(app).post(target).set('Cookie', keeperCookie).send({}).expect(403);
    }

    const observations = await request(app).get('/api/observations').set('Cookie', keeperCookie);
    expect(observations.status).toBe(200);
    const events = await request(app).get('/api/environment-events?terrarium=primary&format=v2&range=1d&as_of=2026-06-19T12:00:00Z').set('Cookie', keeperCookie);
    expect(events.status).toBe(200);
    expect(events.body.events).toEqual([]);
    expect((await request(app).get('/api/environment-events?terrarium=unknown').set('Cookie', keeperCookie)).status).toBe(404);

    const config = await request(app).get('/api/config').set('Cookie', keeperCookie);
    expect(config.status).toBe(403);
    expect(config.body.code).toBe('FORBIDDEN');

    const oracle = await request(app).get('/api/oracle/providers').set('Cookie', keeperCookie);
    expect(oracle.status).toBe(403);

    const backup = await request(app).get('/api/backup/export').set('Cookie', keeperCookie);
    expect(backup.status).toBe(403);
    for (const archivePath of ['/api/archive', '/api/archive/download']) {
      const archive = await request(app).get(`${archivePath}?terrarium=primary`).set('Cookie', keeperCookie);
      expect(archive.status).toBe(403);
      expect(archive.body.code).toBe('FORBIDDEN');
    }

    const sensors = await request(app).get('/api/sensors/scan').set('Cookie', keeperCookie);
    expect(sensors.status).toBe(403);

    const terrariums = await request(app).post('/api/terrariums').set('Cookie', keeperCookie).send({
      id: 'new-tank',
      name: 'New Tank',
      species: 'Example species'
    });
    expect(terrariums.status).toBe(201);
  }, 15000);

  test('unauthenticated requests are blocked before authorization for non-public API routes', async () => {
    const { app } = makeApp();
    const config = await request(app).get('/api/config');
    expect(config.status).toBe(401);
    expect(config.body.code).toBe('AUTH_REQUIRED');
  }, 15000);

  test('public API routes remain accessible without authentication', async () => {
    const { app } = makeApp();
    const version = await request(app).get('/api/version');
    expect(version.status).toBe(200);

    const status = await request(app).get('/api/auth/status');
    expect(status.status).toBe(200);
  }, 15000);

  test('demo scope requests are constrained to Arcadia-declared routes', async () => {
    const { app, root } = makeApp();
    const cookie = await setupUser(app, root, 'admin');

    const demoStatus = await request(app).get('/api/demo/status').set('Cookie', cookie);
    expect(demoStatus.status).toBe(200);

    // The central policy separately tests a scoped Demo workspace: this integration check
    // keeps the real server assertion deterministic and verifies the lifecycle route itself
    // remains reachable through Local Auth and the authorization gate.
    const demoFixtures = await request(app).get('/api/demo/fixtures').set('Cookie', cookie);
    expect(demoFixtures.status).toBe(200);
    const featureState = await request(app).get('/api/experimental-features?terrarium=demo-arcadia').set('Cookie', cookie);
    expect([403, 404]).toContain(featureState.status);
  }, 15000);

  test('unknown API routes fail closed', async () => {
    const { app, root } = makeApp();
    const cookie = await setupUser(app, root, 'admin');
    const unknown = await request(app).get('/api/not-a-real-route').set('Cookie', cookie);
    expect(unknown.status).toBe(403);
    expect(unknown.body.code).toBe('AUTHORIZATION_REQUIRED');
  }, 15000);

  test('local auth disabled bypasses authorization', async () => {
    jest.resetModules();
    const root = trackTempDir(path.join(os.tmpdir(), 'authz-server-noauth-'));
    const notesDir = path.join(root, 'notes');
    const timelapseDir = path.join(root, 'timelapse');
    const publicDir = path.join(root, 'public');
    fs.mkdirSync(path.join(notesDir, 'primary'), { recursive: true });
    fs.mkdirSync(timelapseDir, { recursive: true });
    fs.mkdirSync(publicDir, { recursive: true });
    fs.writeFileSync(
      path.join(notesDir, 'terrariums.json'),
      JSON.stringify({
        default_terrarium: 'primary',
        terrariums: [{ id: 'primary', name: 'Primary', species: 'Example', theme: 'tropical', has_sensors: false, has_camera: false }]
      }),
      'utf8'
    );

    process.env.LOCAL_AUTH_ENABLED = '0';
    process.env.NOTES_DIR = notesDir;
    process.env.TIMELAPSE_DIR = timelapseDir;
    process.env.PUBLIC_DIR = publicDir;
    process.env.PI_API_URL = 'http://127.0.0.1:1';
    process.env.TERRARIUM_HELPERS_ONLY = '1';

    const app = require('../server');
    const config = await request(app).get('/api/config');
    expect(config.status).toBe(200);
    const smartPlugFeatures = await request(app).put('/api/experimental-features')
      .send({ feature: 'smart_plug_sync', enabled: true });
    expect(smartPlugFeatures.status).toBe(403);
    expect((await request(app).get('/api/smart-plug-sync')).status).toBe(403);
    expect((await request(app).delete('/api/smart-plug-sync/plugs').send({ plugId: 'plug-1' })).status).toBe(403);
  }, 15000);
});
