'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { migrateLegacyOccupancy } = require('../../lib/occupancy-authority');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ex04-browser-'));
const notes = path.join(root, 'notes');
let app, server, sensorServer;

async function stop() {
  const timer = setTimeout(() => process.exit(1), 8000);
  try {
    server?.closeAllConnections();
    if (server) await new Promise(resolve => server.close(resolve));
    sensorServer?.closeAllConnections();
    if (sensorServer) await new Promise(resolve => sensorServer.close(resolve));
    await app?.locals.overviewTimeline?.close();
    fs.rmSync(root, { recursive: true, force: true }); clearTimeout(timer); process.exit(0);
  } catch (_) { process.exit(1); }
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
  process.send({ ready: true, baseURL: `http://127.0.0.1:${server.address().port}` });
}
process.on('message', message => {
  try {
    if (message.action === 'stop') return stop();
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
process.once('SIGTERM', stop);
process.once('disconnect', stop);
start().catch(async error => { process.send?.({ error: error.message }); await stop(); });
