'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const request = require('supertest');
const { migrateLegacyOccupancy } = require('../../lib/occupancy-authority');
const roots = new Set();

function makeServer() {
  jest.resetModules();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'server-reports-'));
  roots.add(root);
  const notesDir = path.join(root, 'notes');
  const demoNotesDir = path.join(root, 'demo-notes');
  const timelapseDir = path.join(root, 'timelapse');
  const publicDir = path.join(root, 'public');
  fs.mkdirSync(path.join(notesDir, 'primary'), { recursive: true });
  fs.mkdirSync(demoNotesDir, { recursive: true });
  fs.mkdirSync(timelapseDir, { recursive: true });
  fs.mkdirSync(publicDir, { recursive: true });
  fs.writeFileSync(path.join(notesDir, 'terrariums.json'), JSON.stringify({
    default_terrarium: 'primary',
    terrariums: [{ id: 'primary', aliases: ['primary-room'], name: 'Primary', species: 'Synthetic fixture', theme: 'tropical', has_sensors: false, has_camera: false }]
  }));
  fs.writeFileSync(path.join(notesDir, 'primary', 'enclosure_baseline.json'), JSON.stringify({
    resident: { id: 'real-resident', name: 'PRIVATE_REAL_RESIDENT', species: 'Example' },
    residents: [{ id: 'real-resident', name: 'PRIVATE_REAL_RESIDENT', species: 'Example', gender: 'unknown', gender_confirmed: false }],
    plants: { background: ['PRIVATE_REAL_PLANT'], cork_mounted: ['PRIVATE_REAL_CORK'], custom_structured: { variety: 'PRIVATE_REAL_VALUE' } },
    cleanup_crew: { other: ['PRIVATE_REAL_CREW'], custom_structured: { count: 2 } }
  }));
  process.env.LOCAL_AUTH_ENABLED = '1';
  process.env.NOTES_DIR = notesDir;
  process.env.DEMO_NOTES_DIR = demoNotesDir;
  process.env.TIMELAPSE_DIR = timelapseDir;
  process.env.PUBLIC_DIR = publicDir;
  process.env.PI_API_URL = 'http://127.0.0.1:1';
  process.env.TERRARIUM_HELPERS_ONLY = '1';
  return { app: require('../../server'), root, notesDir };
}

async function setupOwner(app, root) {
  await request(app).get('/api/auth/status');
  const setupToken = fs.readFileSync(path.join(root, 'notes', 'setup-token.txt'), 'utf8').trim();
  const response = await request(app).post('/api/auth/setup').send({
    setupToken, username: 'Owner', email: 'owner@example.com',
    password: 'long-enough-password', confirmPassword: 'long-enough-password'
  });
  expect(response.status).toBe(200);
  return response.headers['set-cookie'][0];
}

async function createKeeper(root) {
  const { createUser, loadState, saveState } = require('../../lib/local-auth');
  const statePath = path.join(root, 'notes', 'auth', 'local-auth.json');
  const state = loadState(statePath);
  const created = createUser(state, { username: 'keeper', email: 'keeper@example.com', password: 'long-enough-password' });
  const keeper = created.state.users.find(user => user.username === 'keeper');
  keeper.role = 'keeper';
  saveState(statePath, created.state);
}

afterEach(() => {
  for (const key of ['LOCAL_AUTH_ENABLED', 'NOTES_DIR', 'DEMO_NOTES_DIR', 'TIMELAPSE_DIR', 'PUBLIC_DIR', 'PI_API_URL', 'TERRARIUM_HELPERS_ONLY']) delete process.env[key];
});

afterAll(() => {
  jest.restoreAllMocks();
  for (const root of roots) fs.rmSync(root, { recursive: true, force: true });
});

test('the mounted server exposes Reports to Owner/Keeper while legacy report endpoints remain Owner-only', async () => {
  const { app, root } = makeServer();
  const ownerCookie = await setupOwner(app, root);
  await createKeeper(root);
  const login = await request(app).post('/api/auth/login').send({ email: 'keeper@example.com', password: 'long-enough-password' });
  expect(login.status).toBe(200);
  const keeperCookie = login.headers['set-cookie'][0];

  for (const cookie of [ownerCookie, keeperCookie]) {
    const report = await request(app).get('/api/reports?terrarium=primary&timeframe=3').set('Cookie', cookie);
    expect(report.status).toBe(200);
    expect(report.body.contract_version).toBe('keeper-report-v1');
    expect(report.body.scope.id).toBe('primary');
    expect(report.body.sections).toHaveLength(11);
    const roster = report.body.sections.find(section => section.key === 'residents').records;
    expect(roster).toHaveLength(1);
    expect(roster[0]).toMatchObject({ id: 'real-resident', gender: 'unknown_unsexed', gender_confirmed: false });
    expect(report.body.sections.find(section => section.key === 'plants').records).toEqual([{
      background: ['PRIVATE_REAL_PLANT'], cork_mounted: ['PRIVATE_REAL_CORK'], custom_structured: { variety: 'PRIVATE_REAL_VALUE' }
    }]);
    expect(report.body.sections.find(section => section.key === 'cleanup_crew').records).toEqual([{
      other: ['PRIVATE_REAL_CREW'], custom_structured: { count: 2 }
    }]);
    const progress = await request(app).get('/api/reports/progress?terrarium=primary&reportId=server-report').set('Cookie', cookie);
    expect(progress.status).toBe(200);
    expect(progress.body).toMatchObject({ contract_version: 'keeper-report-progress-v2',
      scope: { id: 'primary', kind: 'enclosure' }, report_id: 'server-report', status: 'unknown' });
    // Unknown phase must never fabricate a source cursor.
    expect(progress.body.cursor_date).toBeUndefined();
  }
  expect(fs.existsSync(path.join(root, 'notes', 'primary', '.keeper-reports', 'latest.json'))).toBe(false);
  const saved = await request(app).post('/api/reports?terrarium=primary&timeframe=3&sensors=false').set('Cookie', ownerCookie);
  expect(saved.status).toBe(200);
  expect(saved.headers['cache-control']).toBe('private, no-store');
  expect(saved.body).toMatchObject({
    contract_version: 'keeper-report-latest-v1', scope: { id: 'primary', kind: 'enclosure' }, status: 'saved'
  });
  expect(saved.body.report.contract_version).toBe('keeper-report-v1');
  expect(fs.statSync(path.join(root, 'notes', 'primary', '.keeper-reports')).mode & 0o777).toBe(0o700);
  expect(fs.statSync(path.join(root, 'notes', 'primary', '.keeper-reports', 'latest.json')).mode & 0o777).toBe(0o600);
  for (const cookie of [ownerCookie, keeperCookie]) {
    const latest = await request(app).get('/api/reports/latest?terrarium=primary').set('Cookie', cookie);
    expect(latest.status).toBe(200);
    expect(latest.headers['cache-control']).toBe('private, no-store');
    expect(latest.body).toEqual(saved.body);
  }
  // Durable save settles the exact report id to 'saved' with no fabricated cursor.
  const savedWithId = await request(app).post('/api/reports?terrarium=primary&timeframe=3&sensors=false&reportId=server-report-saved').set('Cookie', ownerCookie);
  expect(savedWithId.status).toBe(200);
  expect(savedWithId.body.report_id).toBe('server-report-saved');
  const savedProgress = await request(app).get('/api/reports/progress?terrarium=primary&reportId=server-report-saved').set('Cookie', ownerCookie);
  expect(savedProgress.status).toBe(200);
  expect(savedProgress.body).toMatchObject({
    contract_version: 'keeper-report-progress-v2', scope: { id: 'primary', kind: 'enclosure' },
    report_id: 'server-report-saved', status: 'saved'
  });
  expect(savedProgress.body.cursor_date).toBeUndefined();
  const aliasRead = await request(app).get('/api/reports/latest?terrarium=primary-room').set('Cookie', ownerCookie);
  expect(aliasRead.status).toBe(400);
  expect(aliasRead.body.code).toBe('REPORT_SCOPE_REQUIRED');
  expect(aliasRead.headers['cache-control']).toBe('private, no-store');
  const crossOrigin = await request(app).post('/api/reports?terrarium=primary').set('Cookie', keeperCookie).set('Origin', 'https://attacker.invalid');
  expect(crossOrigin.status).toBe(403);
  expect((await request(app).get('/api/reports?terrarium=missing').set('Cookie', ownerCookie)).status).toBe(404);
  expect((await request(app).get('/api/reports/progress?terrarium=missing&reportId=x').set('Cookie', keeperCookie)).status).toBe(404);

  expect((await request(app).get('/api/context-dump?terrarium=primary&telemetry=false').set('Cookie', ownerCookie)).status).toBe(200);
  expect((await request(app).get('/api/data-report/progress?terrarium=primary').set('Cookie', ownerCookie)).status).toBe(200);
  expect((await request(app).get('/api/context-dump?terrarium=primary').set('Cookie', keeperCookie)).status).toBe(403);
  expect((await request(app).get('/api/data-report/progress?terrarium=primary').set('Cookie', keeperCookie)).status).toBe(403);
}, 15000);

test('a trusted server Demo request returns synthetic Reports without using real enclosure data or Pi collaborators', async () => {
  const { app, root, notesDir } = makeServer();
  const ownerCookie = await setupOwner(app, root);
  const realBaseline = fs.readFileSync(path.join(notesDir, 'primary', 'enclosure_baseline.json'));
  const originalFetch = global.fetch;
  global.fetch = jest.fn(() => { throw new Error('Demo report must not use Pi/network collaborators'); });
  try {
    const provision = await request(app).post('/api/demo/provision').set('Cookie', ownerCookie).send({ anchorDate: '2026-06-18' });
    expect(provision.status).toBe(201);
    const report = await request(app).get('/api/reports?terrarium=demo-arcadia&timeframe=7').set('Cookie', ownerCookie);
    expect(report.status).toBe(200);
    expect(report.body.contract_version).toBe('keeper-report-v1');
    expect(report.body.telemetry.details.source).toBe('arcadia_demo_simulator');
    expect(report.body.markdown).toContain('Synthetic Demo evidence only');
    expect(JSON.stringify(report.body)).not.toContain('PRIVATE_REAL_');
    const syntheticAbsent = await request(app).get('/api/reports/latest?terrarium=demo-arcadia').set('Cookie', ownerCookie);
    expect(syntheticAbsent).toMatchObject({ status: 200, body: { status: 'absent', report: null, saved_at: null } });
    expect(syntheticAbsent.headers['cache-control']).toBe('private, no-store');
    const syntheticReport = await request(app).post('/api/reports?terrarium=demo-arcadia&timeframe=7').set('Cookie', ownerCookie);
    expect(syntheticReport).toMatchObject({ status: 200, body: { status: 'synthetic', saved_at: null,
      report: { contract_version: 'keeper-report-v1' } } });
    expect(syntheticReport.headers['cache-control']).toBe('private, no-store');
    expect(fs.existsSync(path.join(notesDir, 'primary', '.keeper-reports'))).toBe(false);
    expect(global.fetch).not.toHaveBeenCalled();
    expect(fs.readFileSync(path.join(notesDir, 'primary', 'enclosure_baseline.json'))).toEqual(realBaseline);
  } finally {
    global.fetch = originalFetch;
  }
});

test('latest POST accepts a canonical occupancy-seeded synthetic enclosure and its saved caretaker note', async () => {
  const { app, root, notesDir } = makeServer();
  const ownerCookie = await setupOwner(app, root);
  const scope = { id: 'reports-browser-habitat', name: 'Synthetic report habitat', species: 'Synthetic species',
    resident: 'Example resident', theme: 'wetlands', has_camera: false, has_sensors: false };
  fs.mkdirSync(path.join(notesDir, scope.id, 'observations'), { recursive: true });
  const registryFile = path.join(notesDir, 'terrariums.json');
  const registry = JSON.parse(fs.readFileSync(registryFile, 'utf8'));
  fs.writeFileSync(registryFile, JSON.stringify({ ...registry,
    terrariums: [...registry.terrariums.filter(item => item.id !== scope.id), scope] }));
  const resident = { id: 'report-example-resident', name: scope.resident, species: scope.species,
    gender: 'unknown_unsexed', gender_confirmed: false, active: true };
  const authority = migrateLegacyOccupancy({ baseline: {
    resident, residents: [resident], primary_resident_id: resident.id, care_profiles: [], care_sheet: '', general_instructions: '',
    enclosure: { dimensions: '', door: '', camera: '', camera_location: 'unknown' },
    soil: { leaf_litter: '', deep_soil: '', drainage: '' },
    environment_targets: { temperature_day: { min_c: 22, max_c: 26 }, humidity_day: { min_pct: 50, max_pct: 75 } },
    schedules: { main_lights: [], uvb_lights: { bulb: '', last_changed_date: '', timer: [] }, fogger: [], mist_king: [],
      ventilation: { fans: '', airflow: '', timer: [] } },
    cleanup_crew: { springtails: [], isopods: [], other: [] }, plants: { background: [], cork_mounted: [], ground: [] }
  }, installationTimezone: 'Etc/UTC', migrationInstant: '2020-01-01T00:00:00.000Z' });
  fs.writeFileSync(path.join(notesDir, scope.id, 'enclosure_baseline.json'), JSON.stringify(authority));
  const baseline = await request(app).get(`/api/baseline?terrarium=${scope.id}`).set('Cookie', ownerCookie);
  expect(baseline.status).toBe(200);
  expect(baseline.body.residents).toMatchObject([{ id: resident.id, name: resident.name }]);
  const today = new Date().toISOString().slice(0, 10);
  const note = 'Synthetic keeper note retained in the complete Markdown download.';
  const savedNote = await request(app).post(`/api/caretaker-note?terrarium=${scope.id}`).set('Cookie', ownerCookie)
    .send({ date: today, note });
  expect(savedNote.status).toBe(200);
  const generated = await request(app).post(`/api/reports?terrarium=${scope.id}&timeframe=3&sensors=true&reportId=synthetic-browser-request`)
    .set('Cookie', ownerCookie);
  expect(generated.status).toBe(200);
  expect(generated.body.status).toBe('saved');
  expect(generated.body.report.markdown).toContain(note);
}, 15000);
