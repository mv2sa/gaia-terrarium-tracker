'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const request = require('supertest');

test('normal composition has no provider runtime or retired routes and preserves raw arbitrary-scope reads', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ex01-runtime-'));
  const previous = { ...process.env };
  try {
    Object.assign(process.env, { NOTES_DIR: path.join(root, 'notes'), TIMELAPSE_DIR: path.join(root, 'frames'),
      PUBLIC_DIR: path.join(root, 'public'), DEMO_NOTES_DIR: path.join(root, 'demo'),
      TERRARIUM_HELPERS_ONLY: '1', LOCAL_AUTH_ENABLED: '0' });
    for (const dir of [process.env.NOTES_DIR, process.env.TIMELAPSE_DIR, process.env.PUBLIC_DIR]) fs.mkdirSync(dir);
    fs.mkdirSync(path.join(process.env.NOTES_DIR, 'arbitrary-habitat'));
    fs.writeFileSync(path.join(process.env.NOTES_DIR, 'terrariums.json'), JSON.stringify({
      default_terrarium: 'arbitrary-habitat', terrariums: [{ id: 'arbitrary-habitat', name: 'Synthetic habitat',
        has_camera: false, has_sensors: false }]
    }));
    jest.resetModules();
    jest.doMock('../lib/llm/oracle', () => { throw new Error('Retired provider runtime imported'); }, { virtual: true });
    const app = require('../server');
    expect(app).not.toHaveProperty('__oracleRuntime');
    expect(app).not.toHaveProperty('__automation');
    expect(app).not.toHaveProperty('generateStructuredEnvironmentTargets');
    expect(app.__runtimeContext.state.backupExportJobs).toBe(app.locals.backupExportJobs);
    expect(typeof app.generateBaselineMarkdown).toBe('function');
    const raw = await request(app).get('/api/observations?terrarium=arbitrary-habitat');
    expect(raw.status).toBe(200);
    expect(raw.body).toEqual([]);
    const note = await request(app).post('/api/caretaker-note?terrarium=arbitrary-habitat')
      .send({ date: '2026-06-18', note: 'Synthetic manual keeper note.' });
    expect(note.status).toBe(200);
    const uploads = await request(app).get('/api/uploads?terrarium=arbitrary-habitat');
    expect(uploads.status).toBe(200);
    for (const route of ['/api/oracle/providers', '/api/ai-status', '/api/report', '/api/list-reports',
      '/api/vision/status', '/api/unconfirmed-sightings', '/api/timelapse-candidates']) {
      expect((await request(app).get(`${route}?terrarium=arbitrary-habitat`)).status).toBe(404);
    }
    for (const route of ['/api/catch-up', '/api/analyze-latest', '/api/generate-report',
      '/api/identity-shadow', '/api/feedback', '/api/care-sheet/generate']) {
      expect((await request(app).post(`${route}?terrarium=arbitrary-habitat`).send({})).status).toBe(404);
    }
    const archive = await request(app).get('/api/archive?terrarium=arbitrary-habitat');
    expect(archive.status).toBe(200);
    expect(app.__runtimeContext.middleware).not.toHaveProperty('aiExecutionPolicy');
    expect(app.__runtimeContext.services).not.toHaveProperty('oracleLedger');
  } finally {
    jest.dontMock('../lib/llm/oracle');
    process.env = previous;
    fs.rmSync(root, { recursive: true, force: true });
  }
}, 15000);
