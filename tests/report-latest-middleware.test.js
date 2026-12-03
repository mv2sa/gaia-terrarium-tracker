'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const request = require('supertest');

const roots = new Set();
const envKeys = ['LOCAL_AUTH_ENABLED', 'NOTES_DIR', 'DEMO_NOTES_DIR', 'TIMELAPSE_DIR', 'PUBLIC_DIR', 'PI_API_URL', 'TERRARIUM_HELPERS_ONLY'];

function makeServer() {
  jest.resetModules();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'server-report-cache-'));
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
    default_terrarium: 'primary', terrariums: [{ id: 'primary', name: 'Primary', has_sensors: false, has_camera: false }]
  }));
  process.env.LOCAL_AUTH_ENABLED = '1';
  process.env.NOTES_DIR = notesDir;
  process.env.DEMO_NOTES_DIR = demoNotesDir;
  process.env.TIMELAPSE_DIR = timelapseDir;
  process.env.PUBLIC_DIR = publicDir;
  process.env.PI_API_URL = 'http://127.0.0.1:1';
  process.env.TERRARIUM_HELPERS_ONLY = '1';
  return { app: require('../server'), root };
}

async function setupOwner(app, root) {
  await request(app).get('/api/auth/status');
  const setupToken = fs.readFileSync(path.join(root, 'notes', 'setup-token.txt'), 'utf8').trim();
  const response = await request(app).post('/api/auth/setup').send({
    setupToken, username: 'Owner', email: 'owner@example.com', password: 'long-enough-password', confirmPassword: 'long-enough-password'
  });
  expect(response.status).toBe(200);
  return response.headers['set-cookie'][0];
}

afterEach(() => {
  for (const key of envKeys) delete process.env[key];
});

afterAll(() => {
  jest.restoreAllMocks();
  for (const root of roots) fs.rmSync(root, { recursive: true, force: true });
});

// Cold-server fixture budget: helpers-only app import, real owner password hashing, and HTTP checks under parallel gate load.
test('private no-store is established before mutation guard, scope resolution, authorization, and HEAD handling', async () => {
  const { app, root } = makeServer();
  const ownerCookie = await setupOwner(app, root);

  const crossOrigin = await request(app).post('/API/REPORTS/?terrarium=primary')
    .set('Origin', 'https://attacker.invalid');
  expect(crossOrigin.status).toBe(403);
  expect(crossOrigin.headers['cache-control']).toBe('private, no-store');

  const unauthenticated = await request(app).get('/API/REPORTS/LATEST/?terrarium=primary');
  expect([302, 401, 403]).toContain(unauthenticated.status);
  expect(unauthenticated.headers['cache-control']).toBe('private, no-store');

  const invalidScope = await request(app).get('/api/reports/latest?terrarium=unknown-scope').set('Cookie', ownerCookie);
  expect(invalidScope.status).toBe(404);
  expect(invalidScope.headers['cache-control']).toBe('private, no-store');

  const history = '/api/reports?archive=weekly&terrarium=primary';
  const denied = await request(app).get(history).expect('Cache-Control', 'private, no-store');
  expect([302, 401, 403]).toContain(denied.status);
  const { body } = await request(app).get(history).set('Cookie', ownerCookie).expect(200).expect('Cache-Control', 'private, no-store');
  expect(body).toMatchObject({ scope: { id: 'primary', kind: 'enclosure' }, revisions: [] });
  await request(app).head(history).set('Cookie', ownerCookie).expect(200).expect('Cache-Control', 'private, no-store');
  await request(app).get('/api/reports?archive=weekly&terrarium=unknown-scope').set('Cookie', ownerCookie).expect(404).expect('Cache-Control', 'private, no-store');
  const head = await request(app).head('/api/reports/latest?terrarium=primary').set('Cookie', ownerCookie);
  expect(head.status).toBe(200);
  expect(head.headers['cache-control']).toBe('private, no-store');
}, 30000);
