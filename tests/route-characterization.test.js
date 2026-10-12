'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'route-characterization-'));
Object.assign(process.env, { NOTES_DIR: path.join(root, 'notes'), TIMELAPSE_DIR: path.join(root, 'timelapse'),
  TIMELAPSE_HOST_DIR: path.join(root, 'camera-upload-root'), PUBLIC_DIR: path.join(root, 'public'),
  DEMO_NOTES_DIR: path.join(root, 'demo-notes'), LOCAL_AUTH_ENABLED: '0', PI_API_URL: '' });
const primaryDir = path.join(process.env.NOTES_DIR, 'primary');
const photosDir = path.join(primaryDir, 'photos');
const observationsDir = path.join(primaryDir, 'observations');
const setupToken = 'route-characterization-setup-token';
function writeJson(file, value) { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, JSON.stringify(value)); }
function reset() {
  fs.rmSync(root, { recursive: true, force: true });
  for (const dir of [photosDir, observationsDir, process.env.TIMELAPSE_DIR, process.env.TIMELAPSE_HOST_DIR, process.env.PUBLIC_DIR]) fs.mkdirSync(dir, { recursive: true });
  writeJson(path.join(process.env.NOTES_DIR, 'terrariums.json'), { default_terrarium: 'primary', terrariums: [{ id: 'primary', name: 'Primary Habitat', resident: 'Route Resident', species: 'Example species', theme: 'tropical', has_sensors: true, has_camera: true }] });
  fs.writeFileSync(path.join(process.env.NOTES_DIR, 'setup-token.txt'), setupToken + '\n');
  writeJson(path.join(primaryDir, 'config.json'), { temperatureUnit: 'c' });
  writeJson(path.join(primaryDir, 'enclosure_baseline.json'), { schedules: { ventilation: { timer: [] }, fogger: [], mist_king: [] },
    residents: [{ id: 'route-resident', name: 'Route Resident', active: true }], primary_resident_id: 'route-resident' });
  fs.writeFileSync(path.join(primaryDir, 'enclosure_baseline.txt'), 'Route baseline');
  fs.writeFileSync(path.join(process.env.PUBLIC_DIR, 'index.html'), '<!doctype html><title>Route App Shell</title>');
  fs.writeFileSync(path.join(process.env.PUBLIC_DIR, 'style-guide.html'), '<!doctype html><title>Route Style Guide</title>');
}
jest.mock('child_process', () => ({ ...jest.requireActual('child_process'),
  spawn: jest.fn(() => { throw new Error('Unexpected external process'); }),
  exec: jest.fn(() => { throw new Error('Unexpected shell'); }),
  execFile: jest.fn(() => { throw new Error('Unexpected executable'); }) }));
reset(); jest.resetModules();
const app = require('../server');
const request = require('supertest');
beforeEach(() => {
  reset();
  global.fetch = jest.fn(async url => ({ ok: true, status: 200, json: async () => String(url).includes('/api/sensors/history') ? [] :
    { timestamp: '2026-06-18T20:00:00.000Z', probes: { 'Warm perch': { temp_c: 24.2, humidity_pct: 78 } }, computed: { vertical_temp_gradient_c: 1.2, humidity_spread_pct: 5 } } }));
});
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

test('auth UI, setup, login, status and logout preserve their contracts', async () => {
  const page = await request(app).get('/login'); expect(page.status).toBe(200); expect(page.text).toContain('Create Account');
  const initial = await request(app).get('/api/auth/status'); expect(initial.status).toBe(200);
  expect(initial.body).toMatchObject({ enabled: false, configured: false, authenticated: false, user: null });
  const setup = await request(app).post('/api/auth/setup').send({ setupToken, username: 'routekeeper', email: 'routekeeper@example.test', password: 'route-password-123', confirmPassword: 'route-password-123' });
  expect(setup.status).toBe(200); expect(setup.body).toMatchObject({ configured: true, user: { username: 'routekeeper', role: 'owner' } });
  expect(setup.headers['set-cookie']).toEqual(expect.arrayContaining([expect.stringContaining('tt_session=')]));
  const login = await request(app).post('/api/auth/login').send({ email: 'routekeeper@example.test', password: 'route-password-123' });
  expect(login.status).toBe(200); expect(login.body.user).toMatchObject({ username: 'routekeeper', role: 'owner' });
  const logout = await request(app).post('/api/auth/logout').set('Cookie', login.headers['set-cookie']);
  expect(logout.status).toBe(200); expect(logout.body).toEqual({ success: true }); expect(logout.headers['set-cookie'][0]).toContain('Max-Age=0');
});
test('invalid auth setup and login return client errors', async () => {
  const setup = await request(app).post('/api/auth/setup').send({ setupToken: 'wrong-token', username: 'routekeeper', email: 'routekeeper@example.test', password: 'route-password-123', confirmPassword: 'route-password-123' });
  expect(setup.status).toBe(401); expect(setup.body.code).toBe('INVALID_SETUP_TOKEN');
  const login = await request(app).post('/api/auth/login').send({ email: 'routekeeper@example.test', password: 'wrong-password' });
  expect(login.status).toBe(401); expect(login.body.code).toBe('INVALID_CREDENTIALS');
});
test('raw upload listing ignores legacy inference and preserves stored records', async () => {
  const filename = 'uploaded_2026-06-18T20-00-00-000Z.jpg'; const image = path.join(photosDir, filename);
  fs.writeFileSync(image, Buffer.from([255, 216, 255, 0]));
  const taken = new Date('2026-06-18T20:00:00.000Z'); fs.utimesSync(image, taken, taken);
  const log = path.join(observationsDir, '2026-06-18-observations.jsonl');
  const bytes = JSON.stringify({ image, image_time: taken.toISOString(), observation: { summary: 'Upload observed' } }) + '\n'; fs.writeFileSync(log, bytes);
  const response = await request(app).get('/api/uploads'); expect(response.status).toBe(200);
  expect(response.body).toEqual([{ filename, url: `/api/images/uploaded/${filename}?terrarium=primary`, taken_at: taken.toISOString(), uploaded_at: fs.statSync(image).birthtime.toISOString() }]);
  expect(fs.readFileSync(log, 'utf8')).toBe(bytes);
});
test('retired mutation endpoints cannot modify archived reports or observations', async () => {
  const report = path.join(primaryDir, 'diagnostics', 'old.json'); writeJson(report, { report_markdown: '# Historical report' });
  const before = fs.readFileSync(report);
  expect((await request(app).post('/api/diagnostic').send({ windowDays: 30 })).status).toBe(404);
  expect((await request(app).delete('/api/diagnostic/old')).status).toBe(404);
  expect((await request(app).post('/api/feedback/batch').send({ images: ['old.jpg'], feedbackType: 'confirm' })).status).toBe(404);
  expect(fs.readFileSync(report)).toEqual(before);
});
test('deterministic context dump returns factual telemetry and manual context, not seasonal prose', async () => {
  fs.writeFileSync(path.join(observationsDir, '2026-06-18-observations.jsonl'), JSON.stringify({ type: 'caretaker_note', note: 'Manual record' }) + '\n');
  const response = await request(app).get('/api/context-dump'); expect(response.status).toBe(200);
  expect(response.body.markdown).toContain('# 📋 Data Report'); expect(response.body.markdown).toContain('Sensor');
  expect(response.body.markdown).not.toContain('Recent Narrative Reports');
});
test('FFmpeg list stays plain text and empty when no raw frames exist', async () => {
  const response = await request(app).get('/api/timelapse-candidates/ffmpeg-list'); expect(response.status).toBe(200);
  expect(response.headers['content-type']).toContain('text/plain'); expect(response.headers['content-disposition']).toContain('ffmpeg_timelapse_list.txt'); expect(response.text).toBe('');
});
test('non-API frontend paths retain the uncached SPA fallback', async () => {
  const response = await request(app).get('/terrariums/primary/dashboard'); expect(response.status).toBe(200);
  expect(response.text).toContain('Route App Shell'); expect(response.headers['cache-control']).toContain('no-store');
});
