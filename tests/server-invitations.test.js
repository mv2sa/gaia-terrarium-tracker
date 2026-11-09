'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const request = require('supertest');

function setupServer({ localAuth = '1', authV2 = '1', invitedActivation } = {}) {
  jest.resetModules();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'server-invitations-'));
  const notesDir = path.join(root, 'notes');
  const publicDir = path.join(root, 'public');
  const timelapseDir = path.join(root, 'timelapse');
  fs.mkdirSync(path.join(notesDir, 'primary'), { recursive: true });
  fs.mkdirSync(publicDir, { recursive: true });
  fs.mkdirSync(timelapseDir, { recursive: true });
  fs.writeFileSync(path.join(notesDir, 'terrariums.json'), JSON.stringify({ default_terrarium: 'primary', terrariums: [{ id: 'primary', name: 'Primary', species: 'Example', theme: 'tropical', has_camera: false, has_sensors: false }] }));
  // Invited activation stays dormant unless AUTH_V2_INVITED_ACTIVATION is explicitly '1'; keep it
  // deterministic (never inherited from an outer shell) for the flag matrix.
  if (invitedActivation === '1') process.env.AUTH_V2_INVITED_ACTIVATION = '1';
  else delete process.env.AUTH_V2_INVITED_ACTIVATION;
  Object.assign(process.env, {
    NOTES_DIR: notesDir, PUBLIC_DIR: publicDir, TIMELAPSE_DIR: timelapseDir,
    DEMO_NOTES_DIR: path.join(root, 'demo-notes'), LOCAL_AUTH_ENABLED: localAuth,
    AUTH_V2_ENABLED: authV2, BETTER_AUTH_SECRET: '0123456789abcdef0123456789abcdef',
    BETTER_AUTH_BASE_URL: 'http://127.0.0.1:3003', TERRARIUM_HELPERS_ONLY: '1', PI_API_URL: 'http://127.0.0.1:1'
  });
  return { app: require('../server'), root };
}

afterEach(() => {
  for (const name of ['NOTES_DIR','PUBLIC_DIR','TIMELAPSE_DIR','DEMO_NOTES_DIR','LOCAL_AUTH_ENABLED','AUTH_V2_ENABLED','AUTH_V2_INVITED_ACTIVATION','BETTER_AUTH_SECRET','BETTER_AUTH_BASE_URL','TERRARIUM_HELPERS_ONLY','PI_API_URL']) delete process.env[name];
});

test('public acceptance is exempt from Local Auth and returns a uniform invalid-token response', async () => {
  const { app } = setupServer();
  const response = await request(app).post('/api/auth/invitations/accept').send({ token: 'bad' });
  expect(response.status).toBe(400);
  expect(response.body).toEqual({ error: 'Invalid invitation.' });
}, 30000);

test('GET /accept-invite is public and serves the set-password activation page', async () => {
  const { app } = setupServer();
  const response = await request(app).get('/accept-invite?token=some-token');
  expect(response.status).toBe(200);
  expect(response.headers['cache-control']).toBe('no-store, max-age=0');
  expect(response.headers['referrer-policy']).toBe('no-referrer');
  expect(response.text).toContain('Activate account');
  expect(response.text).toContain('id="activate-form"');
  expect(response.text).toContain('/api/auth/invitations/activate');
  expect(response.text).not.toContain('some-token'); // XSS-safe: token not server-interpolated
}, 30000);

test('POST /api/auth/invitations/activate is public but stays dormant (503) until the flag wires the bridge', async () => {
  const { app } = setupServer();
  const response = await request(app).post('/api/auth/invitations/activate')
    .send({ token: 'v1.00000000-0000-0000-0000-000000000000.aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', password: 'password12345', confirmPassword: 'password12345' });
  expect(response.status).toBe(503);
  expect(response.body.code).toBe('INVITATION_ACTIVATION_UNAVAILABLE');
}, 30000);

test('invitation management remains behind Local Auth and Owner authorization', async () => {
  const { app, root } = setupServer();
  await request(app).get('/api/auth/status');
  const token = fs.readFileSync(path.join(root, 'notes', 'setup-token.txt'), 'utf8').trim();
  const setup = await request(app).post('/api/auth/setup').send({ setupToken: token, username: 'Owner', email: 'owner@example.test', password: 'long-enough-password', confirmPassword: 'long-enough-password' });
  const cookie = setup.headers['set-cookie'][0];
  expect((await request(app).post('/api/auth/invitations').send({ email: 'new@example.test', role: 'keeper' })).status).toBe(401);
  const success = await request(app).post('/api/auth/invitations').set('Cookie', cookie).send({ email: 'new@example.test', role: 'keeper' });
  expect(success.status).toBe(201);
  expect(success.body.status).toBe('queued');
  await new Promise(resolve => setTimeout(resolve, 50));
}, 30000);
