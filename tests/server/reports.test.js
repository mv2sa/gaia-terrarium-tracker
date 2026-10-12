'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const request = require('supertest');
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
    terrariums: [{ id: 'primary', name: 'Primary', species: 'Synthetic fixture', theme: 'tropical', has_sensors: false, has_camera: false }]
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
    expect(progress.body.status).toBe('idle');
  }
  expect((await request(app).get('/api/reports?terrarium=missing').set('Cookie', ownerCookie)).status).toBe(404);
  expect((await request(app).get('/api/reports/progress?terrarium=missing&reportId=x').set('Cookie', keeperCookie)).status).toBe(404);

  expect((await request(app).get('/api/context-dump?terrarium=primary&telemetry=false').set('Cookie', ownerCookie)).status).toBe(200);
  expect((await request(app).get('/api/data-report/progress?terrarium=primary').set('Cookie', ownerCookie)).status).toBe(200);
  expect((await request(app).get('/api/context-dump?terrarium=primary').set('Cookie', keeperCookie)).status).toBe(403);
  expect((await request(app).get('/api/data-report/progress?terrarium=primary').set('Cookie', keeperCookie)).status).toBe(403);
});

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
    expect(global.fetch).not.toHaveBeenCalled();
    expect(fs.readFileSync(path.join(notesDir, 'primary', 'enclosure_baseline.json'))).toEqual(realBaseline);
  } finally {
    global.fetch = originalFetch;
  }
});
