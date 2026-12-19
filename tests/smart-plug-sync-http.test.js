'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const request = require('supertest');
const { baselineRevision } = require('./helpers/baseline-revision');

const NOW = Date.parse('2026-06-18T10:00:00Z');
const ADDRESS = '192.168.42.11';
const PASSWORD = 'synthetic-device-password';

function fakeOutlet() {
  let jobs = [{ id: 900, enable: false, timespec: 'unrelated', calls: [] }];
  let output = false;
  let timerDuration = null;
  let timerStartedAt = null;
  let online = true;
  let next = 1;
  const mutations = [];
  const outlet = {
    deviceId: 'shelly-test-1', model: 'S4PL-00116US',
    listJobs: async () => ({ jobs: structuredClone(jobs), rev: 1 }),
    getConfig: async () => ({ initial_state: 'off', auto_on: false, auto_off: false, timezone: 'UTC' }),
    getClock: async () => ({ time: '10:00', unixtime: NOW / 1000 }),
    getSwitch: async () => ({
      id: 0, output, apower: output ? 8 : 0,
      ...(timerDuration != null ? { timer_duration: timerDuration, timer_started_at: timerStartedAt, timer_type: 'toggle_after' } : {})
    }),
    createJob: async spec => { const id = next++; jobs.push({ ...structuredClone(spec), id }); mutations.push(['create', id]); return { id, rev: 1 }; },
    updateJob: async (id, enable) => { jobs.find(job => job.id === id).enable = enable; mutations.push(['update', id, enable]); return { rev: 1 }; },
    deleteJob: async id => { jobs = jobs.filter(job => job.id !== id); mutations.push(['delete', id]); return { rev: 1 }; },
    setOutput: async (value, beforeSend, opts) => {
      if (typeof beforeSend === 'function' && await beforeSend() !== true) throw Object.assign(new Error('aborted'), { code: 'aborted' });
      const was_on = output;
      output = value;
      timerDuration = typeof opts?.toggleAfterSec === 'function' ? opts.toggleAfterSec(0) : opts?.toggleAfterSec ?? null;
      timerStartedAt = opts?.toggleAfterSec != null ? Math.floor(NOW / 1000) : null;
      mutations.push(['output', value]);
      return { was_on };
    }
  };
  return {
    outlet, mutations,
    connect: jest.fn(async ({ address, password, deviceId }) => {
      if (address !== ADDRESS || password !== PASSWORD || (deviceId && deviceId !== outlet.deviceId)) throw Error('identity');
      if (!online) throw Object.assign(new Error('offline'), { code: 'transport' });
      return outlet;
    }),
    setOnline: value => { online = value; },
    jobs: () => structuredClone(jobs), output: () => output
  };
}

test('authenticated baseline and native schedule settle through real protected service and worker', async () => {
  jest.resetModules();
  const envKeys = ['LOCAL_AUTH_ENABLED', 'NOTES_DIR', 'DEMO_NOTES_DIR', 'TIMELAPSE_DIR',
    'PUBLIC_DIR', 'PI_API_URL', 'TERRARIUM_HELPERS_ONLY', 'SMART_PLUG_SYNC_BENCH_HOSTS', 'TZ'];
  const oldEnv = Object.fromEntries(envKeys.map(key => [key, process.env[key]]));
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'smart-plug-http-'));
  const notesDir = path.join(root, 'notes');
  const fake = fakeOutlet();
  let captured;
  try {
    for (const dir of ['notes/primary', 'notes/other', 'demo', 'timelapse', 'public']) {
      fs.mkdirSync(path.join(root, dir), { recursive: true });
    }
    fs.writeFileSync(path.join(notesDir, 'terrariums.json'), JSON.stringify({
      default_terrarium: 'primary',
      terrariums: ['primary', 'other'].map(id => ({ id, name: id, species: 'Example', theme: 'tropical', has_sensors: false, has_camera: false }))
    }));
    Object.assign(process.env, {
      LOCAL_AUTH_ENABLED: '1', NOTES_DIR: notesDir, DEMO_NOTES_DIR: path.join(root, 'demo'),
      TIMELAPSE_DIR: path.join(root, 'timelapse'), PUBLIC_DIR: path.join(root, 'public'),
      PI_API_URL: 'http://127.0.0.1:1', TERRARIUM_HELPERS_ONLY: '1',
      SMART_PLUG_SYNC_BENCH_HOSTS: ADDRESS, TZ: 'UTC'
    });
    jest.doMock('../lib/smart-plug-sync/shelly-client', () => ({
      createShellyClient: ({ allowedHosts }) => {
        expect(allowedHosts).toEqual([ADDRESS]);
        return { connect: fake.connect };
      }
    }));
    jest.doMock('../lib/services/smart-plug-sync', () => {
      const actual = jest.requireActual('../lib/services/smart-plug-sync');
      return { createSmartPlugSyncService: deps => {
        captured = actual.createSmartPlugSyncService({ ...deps, nowMs: () => NOW });
        return captured;
      } };
    });
    const app = require('../server');
    await request(app).get('/api/auth/status');
    const setupToken = fs.readFileSync(path.join(notesDir, 'setup-token.txt'), 'utf8').trim();
    const setup = await request(app).post('/api/auth/setup').send({
      setupToken, username: 'Owner', email: 'owner@example.com',
      password: 'long-enough-password', confirmPassword: 'long-enough-password'
    });
    expect(setup.status).toBe(200);
    let cookie = setup.headers['set-cookie'][0];
    const url = '/api/baseline?terrarium=primary';
    const postBaseline = async body => request(app).post(url).set('Cookie', cookie)
      .set('X-Baseline-Revision', await baselineRevision(request(app), url, { Cookie: cookie })).send(body);
    const timing = (start, end) => ({ resident: { id: 'resident', name: 'Example', species: 'Example species', active: true },
      schedules: { ventilation: { timer: [
      { id: 'fan-1', action: 'run', start_time: start, end_time: end, max_intensity_pct: 100 }
    ] } } });
    const initial = await request(app).post(url).set('Cookie', cookie).send(timing('08:00', '11:00'));
    if (initial.status !== 200) throw new Error(`Initial baseline: ${initial.status} ${JSON.stringify(initial.body)}`);
    const flag = await request(app).put('/api/experimental-features').set('Cookie', cookie)
      .send({ feature: 'smart_plug_sync', enabled: true });
    expect(flag.status).toBe(200);
    expect(flag.body.features.smart_plug_sync).toBe(true);
    let releaseProbe, probeEntered;
    const started = new Promise(resolve => { probeEntered = resolve; });
    fake.connect.mockImplementationOnce(() => {
      probeEntered();
      return new Promise(resolve => { releaseProbe = () => resolve(fake.outlet); });
    });
    const pendingRegistration = request(app).post('/api/smart-plug-sync/plugs').set('Cookie', cookie)
      .send({ name: 'Bulb', address: ADDRESS, password: PASSWORD }).then(response => response);
    await started;
    const logout = await request(app).post('/api/auth/logout').set('Cookie', cookie).send({});
    releaseProbe();
    expect(logout.status).toBe(200);
    expect((await pendingRegistration).status).toBe(403);
    expect(fake.mutations).toEqual([]);
    const login = await request(app).post('/api/auth/login').send({ email: 'owner@example.com', password: 'long-enough-password' });
    expect(login.status).toBe(200);
    cookie = login.headers['set-cookie'][0];
    const registered = await request(app).post('/api/smart-plug-sync/plugs').set('Cookie', cookie)
      .send({ name: 'Bulb', address: ADDRESS, password: PASSWORD });
    expect(registered.status).toBe(200);
    const plugId = registered.body.plugs[0].id;
    expect(JSON.stringify(registered.body)).not.toMatch(/192\.168|synthetic-device-password|shelly-test-1/);
    expect(registered.body.timezone).toBe('UTC');
    const stateFile = path.join(notesDir, 'auth', 'smart-plug-sync.json');
    const beforeConsent = fs.readFileSync(stateFile);
    expect((await postBaseline(timing('09:00', '11:00'))).status).toBe(200);
    const stale = await request(app).put('/api/smart-plug-sync/binding?terrarium=primary')
      .set('Cookie', cookie).send({ target: 'ventilation', plugId, bulbOnly: true,
        expectedSchedule: { intervals: [{ start: '08:00', end: '11:00' }], timezone: 'UTC' } });
    expect(stale.status).toBe(409);
    expect(stale.body).toEqual({ code: 'SMART_PLUG_SYNC_TIMING_CHANGED' });
    expect(fs.readFileSync(stateFile)).toEqual(beforeConsent);
    expect(fake.mutations).toEqual([]);
    expect((await postBaseline(timing('08:00', '11:00'))).status).toBe(200);
    const bound = await request(app).put('/api/smart-plug-sync/binding?terrarium=primary')
      .set('Cookie', cookie).send({ target: 'ventilation', plugId, bulbOnly: true,
        expectedSchedule: { intervals: [{ start: '08:00', end: '11:00' }], timezone: 'UTC' } });
    expect(bound.status).toBe(200);
    expect(bound.body.bindings[0].status).toBe('pending');
    for (const preserveData of [true, false]) {
      const deletion = await request(app).delete('/api/terrariums/primary').set('Cookie', cookie).send({ preserveData });
      expect(deletion.status).toBe(409);
      expect(deletion.body).toMatchObject({ code: 'SMART_PLUG_SYNC_ACTIVE' });
      expect(deletion.body.error).toMatch(/stop.*verify/i);
    }
    expect(await captured.runOnce()).toMatchObject({ status: 'ok', results: [{ status: 'synced', output: true }] });
    expect(fake.output()).toBe(true);
    expect(fake.jobs().filter(job => job.id !== 900).map(job => job.timespec).sort())
      .toEqual(['0 0 11 * * *', '0 0 8 * * *']);
    expect(fake.jobs().filter(job => job.id !== 900).every(job => job.enable)).toBe(true);

    const beforeEdit = fake.jobs();
    const baselineFile = path.join(notesDir, 'primary', 'enclosure_baseline.json');
    const baselineBytes = fs.readFileSync(baselineFile);
    const contacts = fake.connect.mock.calls.length;
    fs.writeFileSync(baselineFile, '{invalid');
    expect(await captured.runOnce()).toMatchObject({ status: 'ok', results: [{ status: 'attention', reason: 'baseline-unavailable' }] });
    expect(fake.connect).toHaveBeenCalledTimes(contacts);
    expect(fake.jobs()).toEqual(beforeEdit);
    fs.writeFileSync(baselineFile, baselineBytes);
    fake.setOnline(false);
    const edited = await postBaseline(timing('12:00', '13:00'));
    expect(edited.status).toBe(200);
    expect(await captured.runOnce()).toMatchObject({ status: 'ok', results: [{ status: 'pending', reason: 'unavailable' }] });
    expect(fake.jobs()).toEqual(beforeEdit);
    expect(fake.output()).toBe(true);
    fake.setOnline(true);
    expect(await captured.runOnce()).toMatchObject({ status: 'ok', results: [{ status: 'synced', output: false }] });
    expect(fake.output()).toBe(false);
    expect(fake.jobs().filter(job => job.id !== 900).map(job => job.timespec).sort())
      .toEqual(['0 0 12 * * *', '0 0 13 * * *']);
    const ownedIds = fake.jobs().filter(job => job.id !== 900).map(job => job.id);

    // Exercise live probe, manual override start & cancel, and operational audit endpoints through real server.js
    const probeRes = await request(app).post('/api/smart-plug-sync/plugs/probe').set('Cookie', cookie).send({ plugId });
    expect(probeRes.status).toBe(200);
    expect(probeRes.body.plugs[0].health.reachability).toBe('reachable');

    const ovStart = await request(app).post('/api/smart-plug-sync/override?terrarium=primary')
      .set('Cookie', cookie).send({ target: 'ventilation', bindingId: bound.body.bindings[0].id, output: true, durationSec: 300 });
    expect(ovStart.status).toBe(200);
    expect(ovStart.body.bindings[0].override).toMatchObject({ output: true, durationSec: 300, state: 'pending', hardwareTimerExpected: true });
    expect(await captured.runOnce()).toMatchObject({ status: 'ok', results: [{ status: 'synced', output: true }] });
    const activeOvId = (await request(app).get('/api/smart-plug-sync').set('Cookie', cookie)).body.bindings[0].override.id;
    const ovCancel = await request(app).delete('/api/smart-plug-sync/override?terrarium=primary')
      .set('Cookie', cookie).send({ target: 'ventilation', bindingId: bound.body.bindings[0].id, overrideId: activeOvId });
    expect(ovCancel.status).toBe(200);
    expect(await captured.runOnce()).toMatchObject({ status: 'ok', results: [{ status: 'synced', output: false }] });

    const auditJson = await request(app).get('/api/smart-plug-sync/audit?limit=50').set('Cookie', cookie);
    expect(auditJson.status).toBe(200);
    expect(auditJson.body.events.map(e => e.event)).toEqual(expect.arrayContaining(['plug_registered', 'binding_created', 'override_started', 'override_applied', 'override_cancelled']));
    expect(JSON.stringify(auditJson.body)).not.toMatch(/192\.168|synthetic-device-password|shelly-test-1/);

    const auditDl = await request(app).get('/api/smart-plug-sync/audit/download?mode=sanitized').set('Cookie', cookie);
    expect(auditDl.status).toBe(200);
    expect(auditDl.headers['content-type']).toMatch(/application\/x-ndjson/);
    expect(auditDl.text).not.toContain('primary');
    expect(auditDl.text).not.toContain('Bulb');
    expect(auditDl.text).not.toMatch(/192\.168|synthetic-device-password|shelly-test-1/);

    expect((await request(app).delete('/api/smart-plug-sync/plugs').set('Cookie', cookie).send({ plugId })).status).toBe(409);
    const stop = await request(app).delete('/api/smart-plug-sync/binding?terrarium=primary')
      .set('Cookie', cookie).send({ target: 'ventilation', bindingId: bound.body.bindings[0].id });
    expect(stop.status).toBe(200);
    const stoppedDeletion = await request(app).delete('/api/terrariums/primary').set('Cookie', cookie).send({ preserveData: false });
    expect(stoppedDeletion.status).toBe(409);
    expect(stoppedDeletion.body.code).toBe('SMART_PLUG_SYNC_ACTIVE');
    expect((await request(app).delete('/api/smart-plug-sync/plugs').set('Cookie', cookie).send({ plugId })).status).toBe(409);
    fake.setOnline(false);
    expect(await captured.runOnce()).toMatchObject({ status: 'ok', results: [{ status: 'stop_pending' }] });
    expect((await request(app).get('/api/smart-plug-sync').set('Cookie', cookie)).body.bindings[0].status).toBe('stop_pending');
    fake.setOnline(true);
    expect(await captured.runOnce()).toMatchObject({ status: 'ok', results: [{ status: 'stopped' }] });
    expect(fake.jobs()).toEqual([{ id: 900, enable: false, timespec: 'unrelated', calls: [] }]);
    expect(fake.mutations.filter(call => call[0] === 'delete').slice(-2).map(call => call[1]).sort()).toEqual(ownedIds.sort());
    expect(fake.output()).toBe(false);
    expect((await request(app).get('/api/smart-plug-sync').set('Cookie', cookie)).body.bindings).toEqual([]);
    const removed = await request(app).delete('/api/smart-plug-sync/plugs').set('Cookie', cookie).send({ plugId });
    expect(removed.status).toBe(200);
    expect(removed.body.plugs).toEqual([]);
    expect(fs.statSync(path.join(notesDir, 'auth', 'smart-plug-sync.json')).mode & 0o777).toBe(0o600);
  } finally {
    jest.dontMock('../lib/smart-plug-sync/shelly-client');
    jest.dontMock('../lib/services/smart-plug-sync');
    for (const key of envKeys) {
      if (oldEnv[key] === undefined) delete process.env[key];
      else process.env[key] = oldEnv[key];
    }
    fs.rmSync(root, { recursive: true, force: true });
  }
}, 30000);

async function runHostPolicyComposition(benchHostsValue, assertion, { seedState } = {}) {
  jest.resetModules();
  const envKeys = ['LOCAL_AUTH_ENABLED', 'NOTES_DIR', 'DEMO_NOTES_DIR', 'TIMELAPSE_DIR',
    'PUBLIC_DIR', 'PI_API_URL', 'TERRARIUM_HELPERS_ONLY', 'SMART_PLUG_SYNC_BENCH_HOSTS', 'TZ'];
  const oldEnv = Object.fromEntries(envKeys.map(key => [key, process.env[key]]));
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'smart-plug-policy-'));
  const notesDir = path.join(root, 'notes');
  const fake = fakeOutlet();
  let clientArgs = null;
  let captured = null;
  try {
    for (const dir of ['notes/primary', 'demo', 'timelapse', 'public']) {
      fs.mkdirSync(path.join(root, dir), { recursive: true });
    }
    fs.writeFileSync(path.join(notesDir, 'terrariums.json'), JSON.stringify({
      default_terrarium: 'primary',
      terrariums: [{ id: 'primary', name: 'primary', species: 'Example', theme: 'tropical', has_sensors: false, has_camera: false }]
    }));
    if (seedState) {
      fs.mkdirSync(path.join(notesDir, 'auth'), { recursive: true, mode: 0o700 });
      fs.writeFileSync(path.join(notesDir, 'auth', 'smart-plug-sync.json'), JSON.stringify(seedState), { mode: 0o600 });
    }
    Object.assign(process.env, {
      LOCAL_AUTH_ENABLED: '1', NOTES_DIR: notesDir, DEMO_NOTES_DIR: path.join(root, 'demo'),
      TIMELAPSE_DIR: path.join(root, 'timelapse'), PUBLIC_DIR: path.join(root, 'public'),
      PI_API_URL: 'http://127.0.0.1:1', TERRARIUM_HELPERS_ONLY: '1', TZ: 'UTC'
    });
    if (benchHostsValue === undefined) delete process.env.SMART_PLUG_SYNC_BENCH_HOSTS;
    else process.env.SMART_PLUG_SYNC_BENCH_HOSTS = benchHostsValue;
    jest.doMock('../lib/smart-plug-sync/shelly-client', () => ({
      createShellyClient: args => {
        clientArgs = args;
        return { connect: fake.connect };
      }
    }));
    jest.doMock('../lib/services/smart-plug-sync', () => {
      const actual = jest.requireActual('../lib/services/smart-plug-sync');
      return { createSmartPlugSyncService: deps => {
        captured = actual.createSmartPlugSyncService({ ...deps, nowMs: () => NOW });
        return captured;
      } };
    });
    const app = require('../server');
    await request(app).get('/api/auth/status');
    const setupToken = fs.readFileSync(path.join(notesDir, 'setup-token.txt'), 'utf8').trim();
    const setup = await request(app).post('/api/auth/setup').send({
      setupToken, username: 'Owner', email: 'owner@example.com',
      password: 'long-enough-password', confirmPassword: 'long-enough-password'
    });
    const cookie = setup.headers['set-cookie'][0];
    await request(app).put('/api/experimental-features').set('Cookie', cookie)
      .send({ feature: 'smart_plug_sync', enabled: true }).expect(200);
    await assertion({ app, cookie, fake, clientArgs, captured });
  } finally {
    jest.dontMock('../lib/smart-plug-sync/shelly-client');
    jest.dontMock('../lib/services/smart-plug-sync');
    for (const key of envKeys) {
      if (oldEnv[key] === undefined) delete process.env[key];
      else process.env[key] = oldEnv[key];
    }
    fs.rmSync(root, { recursive: true, force: true });
  }
}

test.each([undefined, '   '])('direct app-settings registration, bind, and removal work with SMART_PLUG_SYNC_BENCH_HOSTS=%p', async benchHosts => {
  await runHostPolicyComposition(benchHosts, async ({ app, cookie, clientArgs, captured }) => {
    expect(clientArgs).toEqual({ allowedHosts: null, allowAnyPrivateHost: true });
    const status = await request(app).get('/api/smart-plug-sync').set('Cookie', cookie);
    expect(status.status).toBe(200);
    expect(status.body.available).toBe(true);
    await request(app).post('/api/baseline?terrarium=primary').set('Cookie', cookie).send({
      resident: { id: 'resident', name: 'Example', species: 'Example species', active: true },
      schedules: { ventilation: { timer: [{ id: 'fan-1', action: 'run', start_time: '08:00', end_time: '11:00', max_intensity_pct: 100 }] } }
    }).expect(200);
    const added = await request(app).post('/api/smart-plug-sync/plugs').set('Cookie', cookie)
      .send({ name: 'Direct Bulb', address: ADDRESS, password: PASSWORD });
    expect(added.status).toBe(200);
    expect(added.body.plugs).toHaveLength(1);
    const plugId = added.body.plugs[0].id;
    const binding = await request(app).put('/api/smart-plug-sync/binding?terrarium=primary').set('Cookie', cookie)
      .send({ target: 'ventilation', plugId, bulbOnly: true, expectedSchedule: { intervals: [{ start: '08:00', end: '11:00' }], timezone: 'UTC' } }).expect(200);
    expect(await captured.runOnce()).toMatchObject({ status: 'ok', results: [{ status: 'synced', output: true }] });
    await request(app).delete('/api/smart-plug-sync/binding?terrarium=primary').set('Cookie', cookie)
      .send({ target: 'ventilation', bindingId: binding.body.bindings[0].id }).expect(200);
    expect(await captured.runOnce()).toMatchObject({ status: 'ok', results: [{ status: 'stopped' }] });
    const removed = await request(app).delete('/api/smart-plug-sync/plugs').set('Cookie', cookie)
      .send({ plugId });
    expect(removed.status).toBe(200);
    expect(removed.body.plugs).toEqual([]);
  });
}, 30000);

test('upgrading with a pre-existing legacy binding and unset SMART_PLUG_SYNC_BENCH_HOSTS stays inhibited without contacting the plug', async () => {
  const legacyState = {
    version: 1,
    plugs: [{ id: 'legacy-plug', name: 'Legacy Bulb', model: 'S4PL-00116US', address: ADDRESS, password: PASSWORD, deviceId: 'shelly-test-1' }],
    binding: {
      terrariumId: 'primary', timingId: 'fan-1', plugId: 'legacy-plug',
      desired: { start: '08:00', end: '11:00', timezone: 'UTC', generation: 'legacy-gen' },
      stopping: false, journal: { deviceId: 'shelly-test-1', jobs: [], desired: null, inFlight: null }, status: 'pending'
    }
  };
  await runHostPolicyComposition(undefined, async ({ app, cookie, fake, captured }) => {
    await request(app).post('/api/baseline?terrarium=primary').set('Cookie', cookie).send({
      resident: { id: 'resident', name: 'Example', species: 'Example species', active: true },
      schedules: { ventilation: { timer: [{ id: 'fan-1', action: 'run', start_time: '08:00', end_time: '11:00', max_intensity_pct: 100 }] } }
    }).expect(409);
    const status = await request(app).get('/api/smart-plug-sync').set('Cookie', cookie);
    expect(status.status).toBe(200);
    expect(status.body.bindings[0]).toMatchObject({ status: 'attention', reason: 'host-policy' });
    expect(await captured.runOnce()).toMatchObject({ status: 'ok', results: [{ status: 'attention', reason: 'host-policy' }] });
    expect(fake.connect).not.toHaveBeenCalled();
  }, { seedState: legacyState });
}, 30000);

test('composed HTTP accepts simultaneous targets on distinct plugs', async () => {
  const seedState = { version: 2, bindings: [], plugs: [
    { id: 'p1', name: 'One', model: 'S4PL-00116US', address: ADDRESS, password: PASSWORD, deviceId: 'device-1' },
    { id: 'p2', name: 'Two', model: 'S4PL-00116US', address: '192.168.42.12', password: PASSWORD, deviceId: 'device-2' }
  ] };
  await runHostPolicyComposition(ADDRESS, async ({ app, cookie }) => {
    const row = { start_time: '08:00', end_time: '11:00', max_intensity_pct: 100 };
    await request(app).post('/api/baseline?terrarium=primary').set('Cookie', cookie).send({
      resident: { id: 'resident', name: 'Example', species: 'Example species', active: true },
      schedules: { ventilation: { timer: [{ ...row, action: 'run' }] }, main_lights: [{ ...row, action: 'ON' }] }
    }).expect(200);
    for (const [target, plugId] of [['ventilation', 'p1'], ['main_lights', 'p2']]) {
      const response = await request(app).put('/api/smart-plug-sync/binding?terrarium=primary').set('Cookie', cookie)
        .send({ target, plugId, bulbOnly: true, expectedSchedule: { intervals: [{ start: '08:00', end: '11:00' }], timezone: 'UTC' } });
      expect(response.status).toBe(200);
    }
    const status = await request(app).get('/api/smart-plug-sync').set('Cookie', cookie);
    expect(status.body.bindings.map(b => b.target)).toEqual(['ventilation', 'main_lights']);
    await request(app).delete('/api/smart-plug-sync/binding?terrarium=primary').set('Cookie', cookie)
      .send({ target: 'main_lights', bindingId: status.body.bindings[1].id }).expect(200);
  }, { seedState });
}, 30000);

test('HTTP upgrades a legacy binding and disarms it via the worker', async () => {
  const seedState = { version: 1,
    plugs: [{ id: 'p1', name: 'One', model: 'S4PL-00116US', address: ADDRESS, password: PASSWORD, deviceId: 'shelly-test-1' }],
    binding: { terrariumId: 'primary', timingId: 'fan-1', plugId: 'p1',
      desired: { start: '08:00', end: '11:00', timezone: 'UTC', generation: 'old' },
      stopping: false, journal: null, status: 'pending' } };
  await runHostPolicyComposition(ADDRESS, async ({ app, cookie, captured }) => {
    const status = await request(app).get('/api/smart-plug-sync').set('Cookie', cookie);
    expect(status.body.bindings[0]).toMatchObject({ target: 'ventilation', reason: 'legacy-binding' });
    await request(app).delete('/api/smart-plug-sync/binding?terrarium=primary').set('Cookie', cookie)
      .send({ target: 'ventilation', bindingId: status.body.bindings[0].id }).expect(200);
    expect(await captured.runOnce()).toMatchObject({ status: 'ok', results: [{ status: 'stopped' }] });
    expect((await request(app).get('/api/smart-plug-sync').set('Cookie', cookie)).body.bindings).toEqual([]);
  }, { seedState });
}, 30000);

test.each(['8.8.8.8', '192.168.42.11,', 'not-an-ip'])('invalid SMART_PLUG_SYNC_BENCH_HOSTS (%s) fails closed without contacting device', async badValue => {
  await runHostPolicyComposition(badValue, async ({ app, cookie, fake, clientArgs }) => {
    expect(clientArgs).toEqual({ allowedHosts: [] });
    const status = await request(app).get('/api/smart-plug-sync').set('Cookie', cookie);
    expect(status.status).toBe(200);
    expect(status.body.available).toBe(false);
    const denied = await request(app).post('/api/smart-plug-sync/plugs').set('Cookie', cookie)
      .send({ name: 'Denied', address: ADDRESS, password: PASSWORD });
    expect(denied.status).toBe(503);
    expect(denied.body).toEqual({ code: 'SMART_PLUG_SYNC_UNAVAILABLE' });
    expect(fake.connect).not.toHaveBeenCalled();
  });
}, 30000);
