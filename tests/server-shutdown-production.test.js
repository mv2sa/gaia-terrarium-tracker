'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { fork } = require('node:child_process');
const { contextEpoch } = require('../lib/occupancy-authority');
const children = new Set();
const roots = [];

afterEach(async () => {
  await Promise.all([...children].map(child => new Promise(resolve => {
    if (child.exitCode !== null || child.signalCode !== null) return resolve();
    child.once('exit', resolve); child.kill('SIGKILL');
  })));
  children.clear();
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function launch(scenario, localAuth = '0') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shutdown-production-'));
  roots.push(root);
  const notes = path.join(root, 'notes');
  fs.mkdirSync(path.join(notes, 'arbitrary'), { recursive: true });
  fs.mkdirSync(path.join(root, 'public'));
  fs.writeFileSync(path.join(root, 'public/index.html'), 'synthetic shell');
  fs.writeFileSync(path.join(notes, 'terrariums.json'), JSON.stringify({ default_terrarium: 'arbitrary',
    terrariums: [{ id: 'arbitrary', name: 'Synthetic', theme: 'tropical', has_sensors: false, has_camera: false }] }));
  const authority = { schema_version: 2, installation_timezone: 'UTC', residents: [], periods: [],
    primary_resident_id: null, provenance: { source: 'test' } };
  if (scenario.startsWith('weight-')) {
    authority.residents = [{ id: 'resident', name: 'Synthetic resident', species: 'Synthetic', active: true }];
    authority.primary_resident_id = 'resident';
    authority.periods = [{ resident_id: 'resident', start_at: '2026-01-01T00:00:00.000Z', end_at: null,
      arrival_date: '2026-01-01', departure_date: null, recognition_namespace: 'synthetic-residency', primary: true }];
  }
  authority.context_epoch = contextEpoch(authority);
  fs.writeFileSync(path.join(notes, 'arbitrary/enclosure_baseline.json'), JSON.stringify(authority));
  fs.mkdirSync(path.join(root, 'installation'), { mode: 0o700 });
  fs.writeFileSync(path.join(root, 'installation/app-data-format.json'), JSON.stringify({
    schema_version: 1, app_data_format_version: 2, initialized_at: '2026-09-07T00:00:00.000Z',
    migration_operation_id: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', migration_plan_sha256: 'a'.repeat(64)
  }), { mode: 0o600 });
  const child = fork(path.join(__dirname, '../server.js'), [scenario], {
    execArgv: ['--require', path.join(__dirname, 'fixtures/server-shutdown-production.cjs')],
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    env: { ...process.env, PORT: '0', TZ: 'UTC', EVERGREEN_CUTOVER: '1', NOTES_DIR: notes, PUBLIC_DIR: path.join(root, 'public'),
      TIMELAPSE_DIR: path.join(root, 'timelapse'), DEMO_NOTES_DIR: path.join(root, 'demo'),
      RESIDENT_PROFILE_AUTHORITY_DIR: path.join(root, 'profiles'), SENSOR_AUTHORITY_DIR: path.join(root, 'sensors'),
      EVERGREEN_INSTALLATION_STATE_DIR: path.join(root, 'installation'),
      UPLOAD_STAGING_DIR: path.join(root, 'staging'),
      LOCAL_AUTH_ENABLED: localAuth, AUTH_V2_ENABLED: scenario === 'lazy-auth' ? '1' : '0',
      AUTH_V2_PASSKEY_REGISTRATION: '1', AUTH_V2_PASSKEY_SIGNIN: '1', SENSOR_AUTHORITY_ENABLED: '0',
      PI_API_URL: 'http://127.0.0.1:1' }
  });
  children.add(child);
  const events = [], listeners = new Set();
  let output = '';
  child.stdout.on('data', chunk => { output += chunk; });
  child.stderr.on('data', chunk => { output += chunk; });
  child.on('message', message => { events.push(message); for (const listener of listeners) listener(); });
  const exit = new Promise(resolve => child.once('exit', (code, signal) => resolve({ code, signal })));
  const wait = event => new Promise((resolve, reject) => {
    const timer = setTimeout(() => { listeners.delete(check); reject(new Error(`Missing ${event}: ${output} ${JSON.stringify(events)}`)); }, 10000);
    function check() {
      const value = events.find(item => item.event === event);
      if (value) { clearTimeout(timer); listeners.delete(check); resolve(value); }
    }
    listeners.add(check); check();
  });
  return { child, events, wait, exit, root, notes, authority, output: () => output };
}

function request(port, url, body) {
  const req = http.request({ host: '127.0.0.1', port, path: url, method: body ? 'POST' : 'GET',
    headers: body ? { 'Content-Type': 'application/json' } : {} });
  const response = new Promise((resolve, reject) => {
    req.on('response', res => { res.resume(); res.on('end', () => resolve(res.statusCode)); });
    req.on('error', reject);
  });
  req.end(body && JSON.stringify(body));
  return { req, response };
}

test.each(['0', '1'])('actual server entry boots and naturally exits with Local Auth %s', async localAuth => {
  const run = launch('idle', localAuth);
  const { port } = await run.wait('listening');
  expect(await request(port, '/api/version').response).toBe(200);
  run.child.kill('SIGTERM');
  expect((await run.wait('outcome')).value).toBe('[runtime] shutdown drained');
  expect(await run.exit).toEqual({ code: 0, signal: null });
  expect(fs.existsSync(path.join(run.notes, 'auth/auth.db'))).toBe(false);
}, 15000);

test('all enabled passkey factories share lifecycle without initializing lazy auth databases on close', async () => {
  const run = launch('lazy-auth', '1');
  await run.wait('listening'); run.child.kill('SIGTERM');
  expect((await run.wait('outcome')).value).toBe('[runtime] shutdown drained');
  expect(await run.exit).toEqual({ code: 0, signal: null });
  expect(fs.existsSync(path.join(run.notes, 'auth/auth.db'))).toBe(false);
}, 15000);

test('actual routed caretaker append settles after disconnect and repeated signals', async () => {
  const run = launch('write');
  const { port } = await run.wait('listening');
  const operation = request(port, '/api/caretaker-note?terrarium=arbitrary', { date: '2026-09-07', note: 'Synthetic pending write' });
  operation.response.catch(() => {});
  await run.wait('accepted'); operation.req.destroy();
  run.child.kill('SIGTERM'); await run.wait('signal'); run.child.kill('SIGINT');
  expect(run.events.some(event => event.event === 'outcome')).toBe(false);
  run.child.send('release'); await run.wait('published');
  expect((await run.wait('outcome')).value).toBe('[runtime] shutdown drained');
  expect(await run.exit).toEqual({ code: 0, signal: null });
  const rows = fs.readFileSync(path.join(run.notes, 'arbitrary/observations/2026-09-07-observations.jsonl'), 'utf8').trim().split('\n');
  expect(rows.map(JSON.parse)).toEqual([expect.objectContaining({ type: 'caretaker_note', note: 'Synthetic pending write' })]);
}, 15000);

test.each(['startup', 'startup-failure'])('actual entry %s cannot listen late and closes startup resources', async scenario => {
  const run = launch(scenario);
  await run.wait('starting');
  if (scenario === 'startup') { run.child.kill('SIGTERM'); await run.wait('signal'); }
  run.child.send('release');
  if (scenario === 'startup-failure') {
    const diagnostic = await run.wait('diagnostic');
    expect(diagnostic.value).toBe('[runtime] initialization-failure {"phase":"startup","category":"unknown","code":"UNKNOWN"}');
  }
  expect((await run.wait('outcome')).value).toBe(`[runtime] shutdown ${scenario === 'startup' ? 'drained' : 'failed'}`);
  expect(await run.exit).toEqual({ code: scenario === 'startup' ? 0 : 1, signal: null });
  expect(run.events.some(event => event.event === 'listening')).toBe(false);
  if (scenario === 'startup') {
    expect(run.events.some(event => event.event === 'diagnostic')).toBe(false);
  }
  expect(run.output()).not.toContain('private startup details');
}, 15000);

test('actual entry synthetic composition failure emits sanitized diagnostic and shuts down with failure exit', async () => {
  const run = launch('composition-failure');
  const diagnostic = await run.wait('diagnostic');
  expect(diagnostic.value).toBe(
    '[runtime] initialization-failure {"phase":"composition","category":"configuration","code":"NOTES_DIR_REQUIRED"}'
  );
  expect((await run.wait('outcome')).value).toBe('[runtime] shutdown failed');
  expect(await run.exit).toEqual({ code: 1, signal: null });
  expect(run.output()).not.toContain('private composition detail');
  expect(run.output()).not.toContain('sensitive-token-999');
}, 15000);

test('production parser owns an incomplete body across the fence and disconnect', async () => {
  const run = launch('idle');
  const { port } = await run.wait('listening');
  const req = http.request({ host: '127.0.0.1', port, path: '/api/caretaker-note?terrarium=arbitrary', method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Content-Length': '1000' } });
  req.on('error', () => {});
  req.write('{');
  // A separate successful request proves the listener has processed connections.
  expect(await request(port, '/api/version').response).toBe(200);
  run.child.kill('SIGTERM'); await run.wait('signal');
  expect(run.events.some(event => event.event === 'outcome')).toBe(false);
  req.destroy();
  expect((await run.wait('outcome')).value).toBe('[runtime] shutdown drained');
  expect(await run.exit).toEqual({ code: 0, signal: null });
}, 15000);

test('production export is reserved before 202 and drains only after deferred dispatch', async () => {
  const run = launch('export');
  const { port } = await run.wait('listening');
  expect(await request(port, '/api/backup/export/jobs', {}).response).toBe(202);
  await run.wait('reserved'); run.child.kill('SIGTERM'); await run.wait('signal');
  expect(run.events.some(event => event.event === 'outcome')).toBe(false);
  run.child.send('dispatch'); await run.wait('dispatched');
  expect((await run.wait('outcome')).value).toBe('[runtime] shutdown drained');
  expect(await run.exit).toEqual({ code: 0, signal: null });
}, 15000);

test('production multipart disconnect closes the parser and file before shutdown', async () => {
  const run = launch('idle');
  const { port } = await run.wait('listening');
  const req = http.request({ host: '127.0.0.1', port, path: '/api/upload?terrarium=arbitrary', method: 'POST',
    headers: { 'Content-Type': 'multipart/form-data; boundary=synthetic', 'Content-Length': '100000' } });
  req.on('error', () => {});
  req.write('--synthetic\r\nContent-Disposition: form-data; name="photo"; filename="partial.jpg"\r\nContent-Type: image/jpeg\r\n\r\n');
  req.write(Buffer.from([255, 216, 255, 0]));
  for (let i = 0; i < 100 && !fs.readdirSync(path.join(run.root, 'staging')).length; i++) await new Promise(resolve => setTimeout(resolve, 5));
  expect(fs.readdirSync(path.join(run.root, 'staging'))).toHaveLength(1);
  run.child.kill('SIGTERM'); await run.wait('signal'); req.destroy();
  expect((await run.wait('outcome')).value).toBe('[runtime] shutdown drained');
  expect(await run.exit).toEqual({ code: 0, signal: null });
  expect(fs.readdirSync(path.join(run.root, 'staging'))).toEqual([]);
}, 15000);

test('actual production resident parser retains an undefined-return callback across disconnect and fencing', async () => {
  const run = launch('callback');
  const { port } = await run.wait('listening');
  const operation = request(port, '/api/residents/synthetic/photo?terrarium=arbitrary', {});
  operation.response.catch(() => {});
  await run.wait('callback-entered'); operation.req.destroy();
  run.child.kill('SIGTERM'); await run.wait('signal'); run.child.kill('SIGINT');
  expect(run.events.some(event => event.event === 'outcome')).toBe(false);
  run.child.send('release'); await run.wait('callback-completed');
  expect((await run.wait('outcome')).value).toBe('[runtime] shutdown drained');
  expect(await run.exit).toEqual({ code: 0, signal: null });
}, 15000);

test('failed consumer close with a referenced interval exits nonzero without closing its provider', async () => {
  const run = launch('close-retained-handle');
  await run.wait('listening');
  const started = Date.now(); run.child.kill('SIGTERM');
  await run.wait('consumer-close-failed');
  expect(await run.exit).toEqual({ code: 1, signal: null });
  expect(Date.now() - started).toBeLessThan(25000);
  expect(run.events.some(event => event.event === 'provider-closed')).toBe(false);
  expect(run.output()).not.toContain('private cleanup details');
}, 15000);

test.each(['weight-write', 'weight-correction'])('actual %s keeps the authorized locked mutation owned after disconnect and repeated signals', async scenario => {
  const run = launch(scenario);
  const { port } = await run.wait('listening');
  const base = '/api/resident-weights';
  const scope = '?terrarium=arbitrary&resident_id=resident';
  const originalId = '123e4567-e89b-42d3-a456-000000000001';
  const correctionId = '123e4567-e89b-42d3-a456-000000000002';
  const body = { operation_id: originalId, context_epoch: run.authority.context_epoch,
    source_value: '42.50', source_unit: 'g', measured_date: '2026-06-01' };
  const ledger = path.join(run.notes, 'arbitrary/care/resident-weights.jsonl');
  const baseline = fs.readFileSync(path.join(run.notes, 'arbitrary/enclosure_baseline.json'));
  let prior = '';
  if (scenario === 'weight-correction') {
    expect(await request(port, base + scope, body).response).toBe(201);
    prior = fs.readFileSync(ledger, 'utf8');
  }
  const correction = scenario === 'weight-correction';
  const operation = request(port, base + (correction ? `/${originalId}/corrections` : '') + scope,
    correction ? { ...body, operation_id: correctionId, source_value: '43.125' } : body);
  operation.response.catch(() => {});
  await run.wait('weight-accepted');
  expect(fs.existsSync(path.join(run.notes, 'arbitrary/enclosure_baseline.json.mutation-lock'))).toBe(true);
  expect(fs.existsSync(ledger) ? fs.readFileSync(ledger, 'utf8') : '').toBe(prior);
  operation.req.destroy(); run.child.kill('SIGTERM'); await run.wait('signal'); run.child.kill('SIGINT');
  expect(run.events.some(event => event.event === 'outcome')).toBe(false);
  run.child.send('release-weight');
  expect((await run.wait('outcome')).value).toBe('[runtime] shutdown drained');
  expect(await run.exit).toEqual({ code: 0, signal: null });
  const bytes = fs.readFileSync(ledger, 'utf8');
  expect(bytes.startsWith(prior)).toBe(true);
  const records = bytes.trim().split('\n').map(JSON.parse);
  expect(records).toHaveLength(correction ? 2 : 1);
  expect(records.at(-1)).toMatchObject({ version: 2, measured_date: '2026-06-01', record_id: correction ? correctionId : originalId,
    corrects: correction ? originalId : null, source_value: correction ? '43.125' : '42.50', source_unit: 'g' });
  const published = run.events.findIndex(event => event.event === 'weight-published' && event.recordId === records.at(-1).record_id);
  expect(published).toBeGreaterThan(-1);
  expect(published).toBeLessThan(run.events.findIndex(event => event.event === 'outcome'));
  expect(fs.readFileSync(path.join(run.notes, 'arbitrary/enclosure_baseline.json'))).toEqual(baseline);
  expect(fs.existsSync(path.join(run.notes, 'arbitrary/enclosure_baseline.json.mutation-lock'))).toBe(false);
}, 15000);
