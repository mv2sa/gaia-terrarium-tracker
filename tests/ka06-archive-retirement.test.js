'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const request = require('supertest');

const enclosure = 'arbitrary-enclosure';
const archivePaths = ['/api/archive', '/api/archive/download'];
const digest = bytes => crypto.createHash('sha256').update(bytes).digest('hex');

function fixture(authEnabled) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ka06-retirement-'));
  const notes = path.join(root, 'notes');
  const base = path.join(notes, enclosure);
  for (const dir of ['observations', 'diagnostics']) fs.mkdirSync(path.join(base, dir), { recursive: true });
  for (const dir of ['public', 'frames', 'demo']) fs.mkdirSync(path.join(root, dir));
  fs.writeFileSync(path.join(root, 'public', 'index.html'), '<!doctype html><title>SENTINEL-APP-SHELL</title>');
  fs.writeFileSync(path.join(notes, 'terrariums.json'), JSON.stringify({
    default_terrarium: enclosure,
    terrariums: [{ id: enclosure, name: 'Synthetic', has_camera: false, has_sensors: false }]
  }));
  const files = [
    [path.join(base, 'observations/2026-01-15-observations.jsonl'), Buffer.concat([
      Buffer.from('{"date":"2026-01-15","note":"kept"}\r\n\r\nnot-json\r\n'), Buffer.from([0xff, 0xfe, 0x0a])
    ])],
    [path.join(base, 'observations/2026-01-15-report.json'), Buffer.from('{"legacy":"report"}\r\n')],
    [path.join(base, 'diagnostics/2026-01-15T12-00-00Z-seasonal.json'), Buffer.from('{"legacy":"diagnostics"}\n')]
  ];
  for (const [file, bytes] of files) fs.writeFileSync(file, bytes);
  const originals = files.map(([file]) => {
    const bytes = fs.readFileSync(file);
    return { file, bytes, sha256: digest(bytes) };
  });
  Object.assign(process.env, {
    NOTES_DIR: notes, DEMO_NOTES_DIR: path.join(root, 'demo'), PUBLIC_DIR: path.join(root, 'public'),
    TIMELAPSE_DIR: path.join(root, 'frames'), SENSOR_AUTHORITY_DIR: path.join(root, 'sensors'),
    RESIDENT_PROFILE_AUTHORITY_DIR: path.join(root, 'profiles'), LOCAL_AUTH_ENABLED: authEnabled ? '1' : '0',
    TERRARIUM_HELPERS_ONLY: '1', PI_API_URL: 'http://127.0.0.1:1'
  });
  jest.resetModules();
  return { root, notes, originals };
}

async function ownerSession(app, notes) {
  await request(app).get('/api/auth/status').expect(200);
  const setupToken = fs.readFileSync(path.join(notes, 'setup-token.txt'), 'utf8').trim();
  const setup = await request(app).post('/api/auth/setup').send({
    setupToken, username: 'Owner', email: 'owner@example.com',
    password: 'long-enough-password', confirmPassword: 'long-enough-password'
  }).expect(200);
  return setup.headers['set-cookie'][0];
}

async function keeperSession(app, notes) {
  const { createUser, loadState, saveState } = require('../lib/local-auth');
  const file = path.join(notes, 'auth/local-auth.json');
  const updated = createUser(loadState(file), {
    username: 'keeper', email: 'keeper@example.com', password: 'long-enough-password'
  });
  updated.state.users.find(user => user.username === 'keeper').role = 'keeper';
  saveState(file, updated.state);
  const login = await request(app).post('/api/auth/login').send({
    email: 'keeper@example.com', password: 'long-enough-password'
  }).expect(200);
  return login.headers['set-cookie'][0];
}

test('retired archive implementation is absent', () => {
  for (const file of [
    'routes/archive.js',
    'lib/services/archive.js',
    'lib/historical-archive-files.js',
    'public/app/features/settings/archive.js'
  ]) {
    expect(fs.existsSync(path.join(__dirname, '..', file))).toBe(false);
  }
});

test('archive fails closed for all auth scopes while original records and backup access remain intact', async () => {
  const env = { ...process.env };
  let app;
  const { root, notes, originals } = fixture(true);
  try {
    app = require('../server');
    for (const endpoint of archivePaths) {
      const response = await request(app).get(endpoint).expect(401);
      expect(response.body.code).toBe('AUTH_REQUIRED');
    }
    const owner = await ownerSession(app, notes);
    const keeper = await keeperSession(app, notes);
    for (const endpoint of archivePaths) {
      const response = await request(app).get(endpoint).set('Cookie', keeper).expect(403);
      expect(response.body.code).toBe('FORBIDDEN');
    }
    for (const endpoint of ['/api/archive', `/api/archive?terrarium=${enclosure}`,
      `/api/archive/download?terrarium=${enclosure}&id=any`]) {
      const response = await request(app).get(endpoint).set('Cookie', owner).expect(404);
      expect(response.headers['content-type']).toMatch(/application\/json/);
      expect(response.headers['cache-control']).toBe('no-store');
      expect(response.text).not.toContain('SENTINEL-APP-SHELL');
    }
    const shell = await request(app).get('/').set('Cookie', owner).expect(200);
    expect(shell.text).toContain('SENTINEL-APP-SHELL');
    await request(app).get(`/api/observations?terrarium=${enclosure}`).set('Cookie', owner).expect(200);
    const options = await request(app).get('/api/backup/export/options').set('Cookie', owner).expect(200);
    expect(options.body.terrariums).toEqual(expect.arrayContaining([expect.objectContaining({ id: enclosure })]));
    await request(app).post('/api/demo/provision').set('Cookie', owner).send({ anchorDate: '2026-06-18' }).expect(201);
    for (const scope of [enclosure, 'demo-arcadia']) {
      for (const endpoint of archivePaths) {
        const denied = await request(app).get(`${endpoint}?terrarium=${scope}`).set('Cookie', owner).expect(403);
        expect(denied.body.code).toBeTruthy();
        expect(denied.text).not.toContain('SENTINEL-APP-SHELL');
      }
    }
    for (const { file, bytes, sha256 } of originals) {
      const current = fs.readFileSync(file);
      expect(current).toEqual(bytes);
      expect(digest(current)).toBe(sha256);
    }
  } finally {
    if (app) await app.__runtimeContext.lifecycle.shutdown('test cleanup');
    process.env = env;
    fs.rmSync(root, { recursive: true, force: true });
    jest.resetModules();
  }
}, 30000);

test('archive remains unmounted with local auth disabled', async () => {
  const env = { ...process.env };
  let app;
  const { root } = fixture(false);
  try {
    app = require('../server');
    for (const endpoint of [`/api/archive?terrarium=${enclosure}`, `/api/archive/download?terrarium=${enclosure}&id=any`]) {
      const response = await request(app).get(endpoint).expect(404);
      expect(response.headers['content-type']).toMatch(/application\/json/);
      expect(response.headers['cache-control']).toBe('no-store');
      expect(response.text).not.toContain('SENTINEL-APP-SHELL');
    }
  } finally {
    if (app) await app.__runtimeContext.lifecycle.shutdown('test cleanup');
    process.env = env;
    fs.rmSync(root, { recursive: true, force: true });
    jest.resetModules();
  }
}, 30000);
