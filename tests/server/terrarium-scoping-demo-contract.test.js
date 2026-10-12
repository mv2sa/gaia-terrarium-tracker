'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const request = require('supertest');

describe('Active demo session terrarium scoping contract', () => {
  let app;
  let root;
  let notes;
  let stagingDir;
  let cookie;
  let previousEnv;

  beforeAll(async () => {
    jest.resetModules();
    previousEnv = { ...process.env };
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'scoping-demo-suite-'));
    notes = path.join(root, 'notes');
    stagingDir = path.join(root, 'staging');
    for (const dir of ['notes/primary', 'demo', 'camera', 'public', 'staging']) {
      fs.mkdirSync(path.join(root, dir), { recursive: true });
    }
    fs.writeFileSync(
      path.join(notes, 'terrariums.json'),
      JSON.stringify({
        default_terrarium: 'primary',
        terrariums: [
          { id: 'primary', name: 'Primary Habitat', has_camera: false, has_sensors: false, theme: 'tropical' }
        ]
      })
    );
    Object.assign(process.env, {
      NOTES_DIR: notes,
      DEMO_NOTES_DIR: path.join(root, 'demo'),
      TIMELAPSE_DIR: path.join(root, 'camera'),
      PUBLIC_DIR: path.join(root, 'public'),
      UPLOAD_STAGING_DIR: stagingDir,
      LOCAL_AUTH_ENABLED: '1',
      TERRARIUM_HELPERS_ONLY: '1',
      PI_API_URL: 'http://127.0.0.1:1'
    });
    app = require('../../server');

    await request(app).get('/api/auth/status');
    const setupToken = fs.readFileSync(path.join(notes, 'setup-token.txt'), 'utf8').trim();
    const setupResult = await request(app).post('/api/auth/setup').send({
      setupToken,
      username: 'Owner',
      email: 'owner@example.com',
      password: 'long-enough-password',
      confirmPassword: 'long-enough-password'
    });
    expect(setupResult.status).toBe(200);
    cookie = setupResult.headers['set-cookie'][0];

    const provision = await request(app)
      .post('/api/demo/provision')
      .set('Cookie', cookie)
      .send({ anchorDate: '2026-06-18' });
    expect(provision.status).toBe(201);
  }, 25000);

  afterAll(async () => {
    await app?.locals?.overviewTimeline?.close();
    fs.rmSync(root, { recursive: true, force: true });
    process.env = previousEnv;
    jest.resetModules();
  });

  it('rejects query terrarium=../x with 400 during an active demo session', async () => {
    const response = await request(app)
      .get('/api/config?terrarium=../x')
      .set('Cookie', cookie);
    expect(response.status).toBe(400);
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.body).toEqual({
      code: 'TERRARIUM_INVALID',
      error: 'A valid terrarium identifier is required.',
      retryable: false
    });
    expect(JSON.stringify(response.body)).not.toContain('../x');
  });

  it("rejects JSON body terrarium: ['a', 'b'] with 400 during an active demo session", async () => {
    const response = await request(app)
      .post('/api/config')
      .set('Cookie', cookie)
      .send({ terrarium: ['a', 'b'], uploadInstructions: 'noop' });
    expect(response.status).toBe(400);
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.body).toEqual({
      code: 'TERRARIUM_INVALID',
      error: 'A valid terrarium identifier is required.',
      retryable: false
    });
  });

  it('rejects demo-../x with 400', async () => {
    const response = await request(app)
      .get('/api/config?terrarium=demo-../x')
      .set('Cookie', cookie);
    expect(response.status).toBe(400);
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.body).toEqual({
      code: 'TERRARIUM_INVALID',
      error: 'A valid terrarium identifier is required.',
      retryable: false
    });
    expect(JSON.stringify(response.body)).not.toContain('../x');
  });

  it('resolves a valid demo id to the demo workspace', async () => {
    const response = await request(app)
      .get('/api/config?terrarium=demo-arcadia')
      .set('Cookie', cookie);
    expect(response.status).toBe(200);
    expect(response.body.demo).toBe(true);
  });

  it('rejects multipart upload with malformed body terrarium during active demo leaving no file behind', async () => {
    const tinyJpeg = Buffer.from([255, 216, 255, 224, 0, 16, 74, 70, 73, 70, 0, 255, 217]);
    const response = await request(app)
      .post('/api/upload')
      .set('Cookie', cookie)
      .field('terrarium', '../x')
      .attach('photo', tinyJpeg, { filename: 'sample.jpg', contentType: 'image/jpeg' });
    expect(response.status).toBe(400);
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.body).toEqual({
      code: 'TERRARIUM_INVALID',
      error: 'A valid terrarium identifier is required.',
      retryable: false
    });
    const stagedFiles = fs.readdirSync(stagingDir, { recursive: true, withFileTypes: true }).filter(d => d.isFile());
    expect(stagedFiles).toHaveLength(0);
  });

  it('rejects multipart upload with repeated array body terrarium during active demo leaving no file behind', async () => {
    const tinyJpeg = Buffer.from([255, 216, 255, 224, 0, 16, 74, 70, 73, 70, 0, 255, 217]);
    const response = await request(app)
      .post('/api/upload')
      .set('Cookie', cookie)
      .field('terrarium', 'first')
      .field('terrarium', 'second')
      .attach('photo', tinyJpeg, { filename: 'sample2.jpg', contentType: 'image/jpeg' });
    expect(response.status).toBe(400);
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.body).toEqual({
      code: 'TERRARIUM_INVALID',
      error: 'A valid terrarium identifier is required.',
      retryable: false
    });
    const stagedFiles = fs.readdirSync(stagingDir, { recursive: true, withFileTypes: true }).filter(d => d.isFile());
    expect(stagedFiles).toHaveLength(0);
  });

  it('keeps scope-exempt paths unchanged during active demo session', async () => {
    const terrariumsRes = await request(app)
      .get('/api/terrariums?terrarium=../x')
      .set('Cookie', cookie);
    expect(terrariumsRes.status).toBe(200);
    expect(terrariumsRes.body.terrariums).toBeDefined();

    const versionRes = await request(app)
      .get('/api/version?terrarium=../x')
      .set('Cookie', cookie);
    expect(versionRes.status).toBe(200);
    expect(versionRes.body.version).toBeDefined();
  });
});
