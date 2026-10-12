'use strict';
const express = require('express');
const fs = require('fs');
const os = require('os');
const path = require('path');
const request = require('supertest');
const { createUploadsRouter } = require('../routes/uploads');
const { createUploadsService } = require('../lib/services/uploads');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'routes-uploads-demo-'));
beforeEach(() => fs.mkdirSync(root, { recursive: true }));
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));
function setup(overrides = {}, demo = true) {
  const tPaths = { demo, terrariumId: demo ? 'demo-session' : 'arbitrary-real', photosDir: path.join(root, demo ? 'demo/photos' : 'real/photos') };
  const staged = path.join(root, 'staged.jpg');
  const deps = { fs, path, ...createUploadsService({ fs, path }),
    uploadSinglePhoto: (req, _res, next) => { fs.writeFileSync(staged, Buffer.from([255, 216, 255, 0])); req.file = { path: staged };
      req.cleanupTempUpload = () => { if (fs.existsSync(staged)) fs.unlinkSync(staged); }; next(); },
    explicitTerrariumId: req => req.tPaths.terrariumId, invalidTerrariumId: Symbol('invalid'),
    isDemoTerrariumId: id => id.startsWith('demo-'), resolveDemoScope: req => ({ tPaths: req.tPaths }),
    rejectUnresolvedTerrariumUpload: jest.fn(() => false), getExifTakenDate: jest.fn(async () => null),
    dateFactory: () => new Date('2026-06-18T20:00:00.000Z'), logger: { log: jest.fn(), error: jest.fn() }, ...overrides };
  // Build the real capture-date helper with the final injected collaborators, not a stale closure.
  deps.resolveUploadTakenDate = createUploadsService(deps).resolveUploadTakenDate;
  const app = express(); app.use(express.json()); app.use((req, _res, next) => { req.tPaths = tPaths; next(); }); app.use(createUploadsRouter(deps));
  return { client: request(app), deps, tPaths, staged };
}
test('demo and real raw uploads preserve scope and use no analysis collaborator', async () => {
  for (const demo of [true, false]) {
    const run = setup({}, demo);
    const response = await run.client.post('/api/upload').send({});
    expect(response.status).toBe(200); expect(response.body).toMatchObject({ success: true, filename: expect.stringMatching(/^uploaded_.*\.jpg$/), taken_at: expect.any(String) });
    expect(response.body.url).toContain(`terrarium=${run.tPaths.terrariumId}`);
    expect(fs.readFileSync(path.join(run.tPaths.photosDir, response.body.filename))).toEqual(Buffer.from([255, 216, 255, 0]));
    expect(response.body).not.toHaveProperty('analysis_status');
    if (demo) { expect(run.deps.getExifTakenDate).not.toHaveBeenCalled(); expect(run.deps.rejectUnresolvedTerrariumUpload).not.toHaveBeenCalled(); }
    else { expect(run.deps.getExifTakenDate).toHaveBeenCalled(); expect(run.deps.rejectUnresolvedTerrariumUpload).toHaveBeenCalled(); }
    for (const route of ['/api/analyze-latest', '/api/catch-up', '/api/uploads/score']) expect((await run.client.post(route).send({})).status).toBe(404);
  }
});
test('failed demo scope resolution cleans the staged photo before any storage commit', async () => {
  const run = setup({ explicitTerrariumId: () => 'demo-expired', resolveDemoScope: (_req, res) => { res.status(410).json({ code: 'DEMO_WORKSPACE_EXPIRED' }); return { handled: true }; } }, false);
  const response = await run.client.post('/api/upload').send({}); expect(response.status).toBe(410);
  expect(fs.existsSync(run.staged)).toBe(false); expect(fs.existsSync(run.tPaths.photosDir)).toBe(false);
});
test.each([['DEMO_WORKSPACE_OVERSIZED', 413], ['DEMO_WORKSPACE_STALE', 409]])('atomic commit rejection %s cleans staging', async (code, status) => {
  const run = setup({ commitWorkspaceUpload: async () => { throw Object.assign(new Error('workspace rejected'), { code }); } });
  expect((await run.client.post('/api/upload').send({})).status).toBe(status);
  expect(fs.existsSync(run.staged)).toBe(false);
  expect(fs.readdirSync(run.tPaths.photosDir)).toEqual([]);
});
test('quota rollback removes only the committed upload and surfaces its failure', async () => {
  const run = setup({ commitWorkspaceUpload: async ({ commitUpload, rollbackUpload }) => {
    const stored = commitUpload(); rollbackUpload({}); rollbackUpload({ path: path.join(root, 'missing') }); rollbackUpload(stored);
    throw Object.assign(new Error('quota'), { code: 'DEMO_WORKSPACE_OVERSIZED' });
  } });
  const response = await run.client.post('/api/upload').send({}); expect(response.status).toBe(413);
  expect(fs.readdirSync(run.tPaths.photosDir)).toEqual([]); expect(fs.existsSync(run.staged)).toBe(false);
});
