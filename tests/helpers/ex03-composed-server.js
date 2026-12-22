'use strict';

// Dedicated child process: real server.js composition and real filesystem adapters.
// The external Pi and factory clocks are synthetic. No application route is replaced or intercepted.
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { createHash } = require('node:crypto');
const { execFileSync } = require('child_process');

const DAY = '2026-09-07';
// The selected log date stays DAY even when recorded on the next day. Timeline
// sorts by local clock within that date: use 18:00, after all 14:xx seed notes,
// rather than allowing a host midnight rollover to push the save onto page two.
const SAVE_AT = '2026-09-08T18:00:00.000Z';
const now = () => Date.parse(SAVE_AT);
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ex03-composed-'));
const notes = path.join(root, 'notes');
let app, listener, pi, closing = false;
let piRequests = 0;
const fleet = [
  { id: 'fern-house', name: 'Fern House', icon: '🌿', theme: 'tropical', has_camera: true, camera_prefix: 'fern-camera', has_sensors: true },
  { id: 'dune-house', name: 'Dune House', icon: '🏜️', theme: 'savannah', has_camera: false, has_sensors: true },
  { id: 'room-reference', name: 'Room Reference', role: 'reference', has_camera: false, has_sensors: false }
];

function seed() {
  for (const dir of ['notes', 'demo', 'camera/2026/09/07', 'profiles', 'installation']) fs.mkdirSync(path.join(root, dir), { recursive: true });
  fs.writeFileSync(path.join(notes, 'terrariums.json'), JSON.stringify({ default_terrarium: fleet[0].id, terrariums: fleet }));
  for (const row of fleet) {
    for (const dir of ['photos', 'observations']) fs.mkdirSync(path.join(notes, row.id, dir), { recursive: true });
    fs.writeFileSync(path.join(notes, row.id, 'config.json'), JSON.stringify({ temperatureUnit: 'c' }));
    fs.writeFileSync(path.join(notes, row.id, 'enclosure_baseline.json'), row.id === 'dune-house' ? 'invalid-synthetic-baseline' : JSON.stringify({
      environment_targets: { temperature_day: { min_c: 22, max_c: 28 }, humidity_night: { min_pct: 65, max_pct: 85 } }
    }));
  }
  const bytes = execFileSync('python3', ['-c', [
    'from PIL import Image, ImageDraw', 'import sys',
    'image = Image.new("RGB", (960, 640), (15, 45, 30))',
    'draw = ImageDraw.Draw(image)',
    'draw.rectangle((80, 80, 880, 560), fill=(55, 130, 85))',
    'draw.ellipse((320, 160, 640, 480), fill=(220, 180, 65))',
    'image.save(sys.stdout.buffer, format="JPEG", quality=92)'
  ].join('\n')], { timeout: 10000, maxBuffer: 2 * 1024 * 1024 });
  const camera = path.join(root, 'camera/2026/09/07/fern-camera_20260907120000.jpg');
  fs.writeFileSync(camera, bytes);
  fs.utimesSync(camera, new Date(`${DAY}T13:00:00Z`), new Date(`${DAY}T13:00:00Z`));
  fs.writeFileSync(path.join(notes, 'fern-house/photos/undated.jpg'), bytes);
  // More than the UI's 50-row page: all valid revisions must remain available.
  fs.writeFileSync(path.join(notes, `fern-house/observations/${DAY}-observations.jsonl`), Array.from({ length: 55 }, (_, i) => JSON.stringify({
    type: 'caretaker_note', timestamp: `${DAY}T14:${String(i).padStart(2, '0')}:00Z`, note: `Synthetic caretaker revision ${i + 1}`
  })).join('\n') + '\n');
  return bytes;
}

async function shutdown() {
  if (closing) return;
  closing = true;
  const deadline = setTimeout(() => process.exit(1), 8000);
  try {
    listener?.closeAllConnections();
    if (listener) await new Promise(resolve => listener.close(resolve));
    const cache = app?.locals.overviewTimeline;
    const closed = await cache?.close();
    if (closed && closed.status !== 200) throw new Error('Composed media/index cleanup refused its cache');
    if (cache?.cacheRoot && fs.existsSync(cache.cacheRoot)) throw new Error('Composed cache remained after close');
    pi?.closeAllConnections();
    if (pi) await new Promise(resolve => pi.close(resolve));
    fs.rmSync(root, { recursive: true, force: true });
    clearTimeout(deadline);
    process.exit(0);
  } catch (error) { process.send?.({ error: error.message }); process.exit(1); }
}

async function start() {
  const bytes = seed();
  pi = http.createServer((req, res) => {
    piRequests++;
    const url = new URL(req.url, 'http://localhost');
    res.setHeader('Content-Type', 'application/json');
    if (url.pathname === '/api/sensors/latest' && url.searchParams.get('terrarium') === 'fern-house') {
      res.end(JSON.stringify({ contract_version: 'sensor-telemetry-v2', timestamp: `${DAY}T11:00:00Z`,
        probe_series: [{ series_id: 'canopy', name: 'Canopy', recorded_label: 'Canopy', purpose: 'Upper air' }, { series_id: 'floor', name: 'Forest floor', recorded_label: 'Forest floor', purpose: 'Lower air' }],
        readings: { canopy: { temp_c: 27.3, humidity_pct: 68 }, floor: { temp_c: 22.4, humidity_pct: 81 } } }));
    } else if (url.pathname === '/api/sensors/latest') { res.statusCode = 503; res.end(JSON.stringify({ error: 'Synthetic Pi source unavailable' })); }
    else if (url.pathname === '/api/sensors/history') res.end('[]');
    else res.end(JSON.stringify({ probes: [], channels: [], rows: [] }));
  });
  await new Promise(resolve => pi.listen(0, '127.0.0.1', resolve));
  Object.assign(process.env, { NOTES_DIR: notes, DEMO_NOTES_DIR: path.join(root, 'demo'), TIMELAPSE_DIR: path.join(root, 'camera'),
    RESIDENT_PROFILE_AUTHORITY_DIR: path.join(root, 'profiles'), EVERGREEN_INSTALLATION_STATE_DIR: path.join(root, 'installation'),
    // This child fixture owns the Pi latest and explicitly-empty history endpoints above.
    PUBLIC_DIR: path.resolve(__dirname, '../../public'), LOCAL_AUTH_ENABLED: '1', AUTH_V2_ENABLED: '0', SENSOR_HISTORY_SOURCE: 'pi',
    TERRARIUM_HELPERS_ONLY: '1', TZ: 'Etc/UTC', PI_API_URL: `http://127.0.0.1:${pi.address().port}` });
  // Inject only supported factory clock dependencies before server composition.
  // Each wrapper delegates to the real implementation; HTTP, timers, append,
  // source enumeration, SQLite, and invalidation remain unchanged.
  const caretaker = require('../../lib/services/caretaker-note');
  const createCaretakerNoteService = caretaker.createCaretakerNoteService;
  caretaker.createCaretakerNoteService = deps => createCaretakerNoteService({ ...deps, dateFactory: () => new Date(now()) });
  for (const [file, factory] of [
    ['../../lib/timeline-sources', 'createTimelineSources'],
    ['../../lib/timeline-index', 'createTimelineIndex'],
    ['../../lib/services/timeline', 'createTimelineService']
  ]) {
    const module = require(file);
    const create = module[factory];
    module[factory] = deps => create({ ...deps, now });
  }
  app = require('../../server');
  listener = app.listen(0, '127.0.0.1');
  await new Promise(resolve => listener.once('listening', resolve));
  process.send({ ready: true, baseURL: `http://127.0.0.1:${listener.address().port}`, day: DAY, saveAt: SAVE_AT, original: bytes.toString('base64') });
}

process.on('message', async message => {
  try {
    if (message.action === 'stop') return shutdown();
    if (message.action === 'token') process.send({ id: message.id, value: fs.readFileSync(path.join(notes, 'setup-token.txt'), 'utf8').trim() });
    if (message.action === 'pi-count') process.send({ id: message.id, value: piRequests });
    if (message.action === 'observation-logs') {
      // Include every synthetic enclosure, Demo and date. A resident append
      // can leave the latest general note unchanged, or create a new day file.
      const logs = fs.readdirSync(root, { recursive: true }).filter(file => file.endsWith('-observations.jsonl')).sort();
      const value = logs.map(file => [file, createHash('sha256').update(fs.readFileSync(path.join(root, file))).digest('hex')]);
      process.send({ id: message.id, value });
    }
    if (message.action === 'keeper') {
      const { createUser, loadState, saveState } = require('../../lib/local-auth');
      const file = path.join(notes, 'auth/local-auth.json');
      const created = createUser(loadState(file), { username: 'ComposedKeeper', email: 'composed-keeper@example.test', password: 'synthetic-composed-password' });
      created.state.users.find(user => user.id === created.user.id).role = 'keeper';
      saveState(file, created.state);
      process.send({ id: message.id, value: true });
    }
  } catch (error) { process.send?.({ id: message.id, error: error.message }); }
});
process.once('SIGTERM', shutdown);
process.once('disconnect', shutdown);
start().catch(async error => { process.send?.({ error: error.message }); await shutdown(); });
