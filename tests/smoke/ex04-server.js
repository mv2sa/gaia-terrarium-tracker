'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { migrateLegacyOccupancy } = require('../../lib/occupancy-authority');
const { createBackupOwnerExternalRoot } = require('../helpers/backup-owner-external-root');
const root = process.env.EX04_EXTERNAL_SOURCE_ROOT === '1'
  ? createBackupOwnerExternalRoot('ex04-browser-')
  : fs.mkdtempSync(path.join(os.tmpdir(), 'ex04-browser-'));
if (process.env.EX04_EXTERNAL_SOURCE_ROOT !== '1') fs.chmodSync(root, 0o700);
const notes = path.join(root, 'notes');
let app, server, sensorServer;
let stopPromise;
let preserveRootRequested = false;
let startupFailed = false;
let finalizeResolver;

function sendParent(message) {
  return new Promise(resolve => {
    if (typeof process.send !== 'function' || !process.connected) return resolve(false);
    try { process.send(message, error => resolve(!error)); }
    catch (_) { resolve(false); }
  });
}

function closeServer(value, failureCode) {
  if (!value) return Promise.resolve();
  try {
    value.closeAllConnections?.();
    return new Promise((resolve, reject) => value.close(error => {
      if (error) reject(Object.assign(new Error(failureCode), { code: failureCode }));
      else resolve();
    }));
  } catch (_) { return Promise.reject(Object.assign(new Error(failureCode), { code: failureCode })); }
}

function retainRoot() {
  preserveRootRequested = true;
  if (finalizeResolver) {
    const resolve = finalizeResolver;
    finalizeResolver = undefined;
    resolve();
  }
}

function stop(options = {}) {
  if (options?.preserveRoot === true) retainRoot();
  if (stopPromise) return stopPromise;
  stopPromise = (async () => {
    const timer = setTimeout(() => process.exit(1), 8000);
    let failureCode = null;
    let lifecycleStatus = 'unknown';
    let rootRemoved = false;
    let httpClosed = false;
    try { await closeServer(server, 'EX04_HTTP_SERVER_CLOSE_FAILED'); httpClosed = true; }
    catch (error) { failureCode = error.code; }
    try { await closeServer(sensorServer, 'EX04_SENSOR_SERVER_CLOSE_FAILED'); }
    catch (error) { failureCode ||= error.code; }

    const lifecycle = app?.__runtimeContext?.lifecycle;
    if (!failureCode && httpClosed && lifecycle && typeof lifecycle.shutdown === 'function') {
      try {
        if (process.env.EX04_TEST_SHUTDOWN_CONTROL === 'failed') {
          lifecycle.reportFailure('ex04-test-close-control');
        }
        let result = await lifecycle.shutdown('ex04-fixture-teardown');
        if (process.env.EX04_TEST_SHUTDOWN_CONTROL === 'unknown') result = undefined;
        lifecycleStatus = ['drained', 'failed', 'timed_out'].includes(result?.status) ? result.status : 'unknown';
        if (result?.status !== 'drained' || !Array.isArray(result.pending) || result.pending.length !== 0 ||
            !Array.isArray(result.failures) || result.failures.length !== 0) {
          failureCode = lifecycleStatus === 'timed_out' ? 'EX04_RUNTIME_SHUTDOWN_TIMED_OUT'
            : lifecycleStatus === 'unknown' ? 'EX04_RUNTIME_SHUTDOWN_UNKNOWN' : 'EX04_RUNTIME_SHUTDOWN_FAILED';
        }
      } catch (_) {
        failureCode = 'EX04_RUNTIME_SHUTDOWN_FAILED';
      }
    } else if (!failureCode) {
      failureCode = 'EX04_RUNTIME_LIFECYCLE_UNAVAILABLE';
    }
    if (startupFailed && !failureCode) failureCode = 'EX04_STARTUP_FAILED';

    if (!failureCode && lifecycleStatus === 'drained' && !preserveRootRequested) {
      // Register before publishing readiness so an immediate parent ACK cannot be lost.
      const finalization = new Promise(resolve => { finalizeResolver = resolve; });
      const noticeSent = await sendParent({ cleanupReady: true, lifecycleStatus, fixtureRoot: root,
        removeRequested: true, failureCode: null });
      if (!noticeSent || !process.connected) retainRoot();
      await finalization;
    }
    // Let queued disconnect/signal handlers make retention sticky before deciding removal.
    await new Promise(resolve => setImmediate(resolve));
    if (!process.connected) preserveRootRequested = true;
    if (!failureCode && lifecycleStatus === 'drained' && !preserveRootRequested && process.connected) {
      try { fs.rmSync(root, { recursive: true, force: false }); rootRemoved = true; }
      catch (_) { failureCode = 'EX04_ROOT_REMOVAL_FAILED'; }
    }
    clearTimeout(timer);
    const rootPreserved = fs.existsSync(root);
    const result = Object.freeze({ stopped: true, lifecycleStatus, fixtureRoot: root,
      rootRemoved, rootPreserved, failureCode });
    await sendParent(result);
    process.exit(failureCode ? 1 : 0);
  })();
  return stopPromise;
}
async function start() {
  const resident = { id: 'fern', name: 'Fern', species: 'Synthetic species', gender: 'unknown_unsexed', gender_confirmed: false, active: true, diet: [] };
  const baseline = migrateLegacyOccupancy({ baseline: {
    resident, residents: [resident], primary_resident_id: resident.id, care_profiles: [], care_sheet: '', general_instructions: '',
    enclosure: { dimensions: '', door: '', camera: '', camera_location: 'unknown' }, soil: { leaf_litter: '', deep_soil: '', drainage: '' }, environment_targets: {},
    schedules: { main_lights: [], uvb_lights: { bulb: '', last_changed_date: '', timer: [] }, fogger: [], mist_king: [], ventilation: { fans: '', airflow: '', timer: [] } },
    cleanup_crew: { springtails: [], isopods: [], other: [] }, plants: { background: [], cork_mounted: [], ground: [] }
  }, installationTimezone: 'UTC', migrationInstant: '2020-01-01T00:00:00.000Z' });
  for (const dir of ['notes/weight-habitat/observations', 'notes/weight-habitat/photos', 'demo', 'camera', 'profiles', 'installation']) fs.mkdirSync(path.join(root, dir), { recursive: true });
  fs.writeFileSync(path.join(notes, 'terrariums.json'), JSON.stringify({ default_terrarium: 'weight-habitat', terrariums: [{ id: 'weight-habitat', name: 'Weight test enclosure', resident: 'Fern', species: 'Synthetic species', has_camera: false, has_sensors: false, theme: 'wetlands' }] }));
  fs.writeFileSync(path.join(notes, 'weight-habitat/enclosure_baseline.json'), JSON.stringify(baseline));
  let sensorUrl = 'http://127.0.0.1:1';
  if (process.env.EX04_LOCAL_SENSOR_MAP === '1') {
    // Settings reads the map even for this no-sensors enclosure. Supply only an
    // empty synthetic upstream map, through the real app proxy, without any Pi.
    sensorServer = require('http').createServer((req, res) => {
      const supported = req.method === 'GET' && new URL(req.url, 'http://localhost').pathname === '/api/sensors/map';
      res.writeHead(supported ? 200 : 404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(supported ? { probes: [] } : { error: 'Unsupported synthetic sensor request' }));
    }).listen(0, '127.0.0.1');
    await new Promise(resolve => sensorServer.once('listening', resolve));
    sensorUrl = `http://127.0.0.1:${sensorServer.address().port}`;
  }
  Object.assign(process.env, { NOTES_DIR: notes, DEMO_NOTES_DIR: path.join(root, 'demo'), TIMELAPSE_DIR: path.join(root, 'camera'), RESIDENT_PROFILE_AUTHORITY_DIR: path.join(root, 'profiles'), EVERGREEN_INSTALLATION_STATE_DIR: path.join(root, 'installation'),
    PUBLIC_DIR: path.resolve(__dirname, '../../public'), LOCAL_AUTH_ENABLED: '1', AUTH_V2_ENABLED: '0', TERRARIUM_HELPERS_ONLY: '1', TZ: 'Etc/UTC', PI_API_URL: sensorUrl });
  app = require('../../server'); server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  process.send({ ready: true, baseURL: `http://127.0.0.1:${server.address().port}`, fixtureRoot: root });
}
process.on('message', message => {
  try {
    if (message.action === 'stop') return void stop({ preserveRoot: message.preserveRoot === true });
    if (message.action === 'retain-root') { retainRoot(); return; }
    if (message.action === 'finalize-stop') {
      if (message.preserveRoot === true) preserveRootRequested = true;
      const resolve = finalizeResolver;
      finalizeResolver = undefined;
      resolve?.();
      return;
    }
    if (message.action === 'token') process.send({ id: message.id, value: fs.readFileSync(path.join(notes, 'setup-token.txt'), 'utf8').trim() });
    if (message.action === 'keeper') {
      const { createUser, loadState, saveState } = require('../../lib/local-auth');
      const file = path.join(notes, 'auth/local-auth.json');
      const created = createUser(loadState(file), { username: 'ComposedKeeper', email: 'composed-keeper@example.test', password: 'synthetic-composed-password' });
      created.state.users.find(user => user.id === created.user.id).role = 'keeper'; saveState(file, created.state);
      process.send({ id: message.id, value: true });
    }
  } catch (error) { process.send({ id: message.id, error: error.message }); }
});
process.once('SIGTERM', () => { void stop({ preserveRoot: true }); });
process.once('disconnect', () => { void stop({ preserveRoot: true }); });
start().catch(async () => {
  startupFailed = true;
  await sendParent({ error: 'EX04_STARTUP_FAILED', fixtureRoot: root });
  await stop({ preserveRoot: true });
});
