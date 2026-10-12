'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const request = require('supertest');
const { createResidentsRouter } = require('../routes/residents');
const { createResidentsService } = require('../lib/services/residents');
const { createObservationsRouter } = require('../routes/observations');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'routes-obs-retained-'));
const tp = { terrariumId: 'arbitrary', notesDir: root, baselineJsonFile: path.join(root, 'baseline.json') };
const inside = (candidate, dir) => candidate === dir || candidate.startsWith(dir + path.sep);
beforeEach(() => fs.mkdirSync(root, { recursive: true }));
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));
function setup(overrides = {}) {
  const helpers = createResidentsService({ fs, path, crypto, residentIdPattern: /^[a-z0-9-]+$/, residentPhotoSlots: new Set(['profile', 'head', 'body', 'side']), pathInsideDir: inside });
  const deps = { fs, path, crypto, ...helpers, pathInsideDir: inside,
    uploadSinglePhoto: (req, res, next) => { const file = path.join(root, 'staged.jpg'); fs.writeFileSync(file, 'jpeg-bytes'); req.file = { path: file }; next(); },
    rejectUnresolvedTerrariumUpload: () => false, explicitTerrariumId: () => 'arbitrary', invalidTerrariumId: Symbol('invalid'),
    clearBaselineResidentPhotoQuality: jest.fn(), clearBaselineResidentPhotoReference: jest.fn(),
    createResidentUploadArtifact: jest.fn(() => null), resolveUploadTakenDate: async () => new Date('2026-07-10T12:00:00Z'), isLikelyJpeg: () => true,
    logger: { log: jest.fn(), error: jest.fn() }, ...overrides };
  const app = express(); app.use(express.json()); app.use((req, res, next) => { req.tPaths = tp; next(); }); app.use(createResidentsRouter(deps));
  return { deps, client: request(app) };
}

test('observations router forwards read-only results and does not mount retired mutations', async () => {
  const service = { listObservations: jest.fn(() => ({ body: [{ type: 'caretaker_note', note: 'manual' }] })) };
  const app = express(); app.use((req, res, next) => { req.tPaths = tp; next(); }); app.use(createObservationsRouter({ service }));
  const client = request(app); expect((await client.get('/api/observations?date=2026-07-10')).body).toEqual([{ type: 'caretaker_note', note: 'manual' }]);
  expect(service.listObservations).toHaveBeenCalledWith(tp, '2026-07-10');
  service.listObservations.mockReturnValue({ status: 400, body: { error: 'date' } }); expect((await client.get('/api/observations')).status).toBe(400);
  for (const route of ['/api/observations/delete', '/api/observation/edit', '/api/observation/reanalyze']) expect((await client.post(route)).status).toBe(404);
});

test('stores profile and additional slots and supports platforms without O_NOFOLLOW', async () => {
  for (const slot of ['profile', 'head']) {
    const { client, deps } = setup({ fs: { ...fs, constants: { O_CREAT: fs.constants.O_CREAT, O_EXCL: fs.constants.O_EXCL, O_WRONLY: fs.constants.O_WRONLY } } });
    const response = await client.post(`/api/residents/pico/photo?slot=${slot}`).send({});
    expect(response.status).toBe(200); expect(response.body).toMatchObject({ ok: true, resident_id: 'pico', slot, reference_photo: `residents/pico/${slot}.jpg`, photo: slot === 'profile' ? 'residents/pico/profile.jpg' : '' });
    // The retired /api/images/residents display URL is no longer returned; the retained identity
    // fields above are the contract.
    expect(response.body.url).toBeUndefined(); expect(fs.existsSync(path.join(root, `residents/pico/${slot}.jpg`))).toBe(true);
    expect(fs.existsSync(path.join(root, 'staged.jpg'))).toBe(false); expect(deps.createResidentUploadArtifact).toHaveBeenCalled();
    expect((await client.post('/api/residents/pico/photo/score').send({})).status).toBe(404);
  }
});

test('quota rollback and stale generations preserve typed responses and clean staging', async () => {
  for (const [code, status] of [['DEMO_WORKSPACE_OVERSIZED', 413], ['DEMO_WORKSPACE_STALE', 409]]) {
    const { client } = setup({ commitWorkspaceUpload: async () => { throw Object.assign(new Error('workspace'), { code }); } });
    expect((await client.post('/api/residents/pico/photo').send({})).status).toBe(status);
    expect(fs.existsSync(path.join(root, 'staged.jpg'))).toBe(false);
  }
  const { client } = setup({ residentPhotoFingerprint: () => 'rolled-back', commitWorkspaceUpload: async ({ commitUpload, rollbackUpload }) => {
    const stored = await commitUpload(); rollbackUpload({}); rollbackUpload({ path: path.join(root, 'missing') }); rollbackUpload(stored); return stored;
  } });
  expect((await client.post('/api/residents/pico/photo').send({})).status).toBe(200);
  expect(fs.existsSync(path.join(root, 'residents/pico/profile.jpg'))).toBe(false);
});

test('retains multer limits, explicit scope resolution, ID, byte, slot and directory validation', async () => {
  const cases = [
    [{ uploadSinglePhoto: (req, res) => res.status(413).json({ error: 'too large' }) }, 413],
    [{ rejectUnresolvedTerrariumUpload: (req, res) => { res.status(404).json({ error: 'scope' }); return true; } }, 404],
    [{ isLikelyJpeg: () => false }, 400], [{ requestedResidentPhotoSlot: () => null }, 400],
    [{ pathInsideDir: () => false }, 400], [{ ensureSafeResidentPhotoDir: () => null }, 400]
  ];
  for (const [overrides, status] of cases) expect((await setup(overrides).client.post('/api/residents/pico/photo').send({})).status).toBe(status);
  expect((await setup().client.post('/api/residents/Bad_Id/photo').send({})).status).toBe(400);
  for (const error of [undefined, 'Only JPEG photo uploads are supported.']) {
    const response = await setup({ uploadSinglePhoto: (req, res, next) => { req.uploadValidationError = error; next(); } }).client.post('/api/residents/pico/photo').send({});
    expect(response.status).toBe(400); expect(response.body.error).toBe(error || 'No file uploaded');
  }
});

test('absent staging and failed cleanup do not mask validation errors', async () => {
  const missing = path.join(root, 'missing'); const uploadSinglePhoto = (req, res, next) => { req.file = { path: missing }; next(); };
  for (const overrides of [{ isLikelyJpeg: () => false }, { requestedResidentPhotoSlot: () => null }, { pathInsideDir: () => false }]) {
    expect((await setup({ uploadSinglePhoto, ...overrides }).client.post('/api/residents/pico/photo').send({})).status).toBe(400);
  }
  expect((await setup({ uploadSinglePhoto: (req, res, next) => next() }).client.post('/api/residents/Bad_Id/photo').send({})).status).toBe(400);
  const { client, deps } = setup({ uploadSinglePhoto, isLikelyJpeg: () => false, fs: { ...fs, existsSync: () => true, unlinkSync: () => { throw new Error('unlink'); } } });
  expect((await client.post('/api/residents/pico/photo').send({})).status).toBe(400); expect(deps.logger.error).toHaveBeenCalled();
});

test('symlink targets, unsafe temp paths and failed writes never replace another file', async () => {
  const dir = path.join(root, 'residents/pico'); fs.mkdirSync(dir, { recursive: true });
  const outside = path.join(root, 'outside.jpg'); fs.writeFileSync(outside, 'outside'); fs.symlinkSync(outside, path.join(dir, 'profile.jpg'));
  expect((await setup().client.post('/api/residents/pico/photo').send({})).status).toBe(400); expect(fs.readFileSync(outside, 'utf8')).toBe('outside'); fs.unlinkSync(path.join(dir, 'profile.jpg'));
  expect((await setup({ pathInsideDir: (file, parent) => file.endsWith('profile.jpg') || parent === root }).client.post('/api/residents/pico/photo').send({})).status).toBe(400);
  for (const fakeFs of [{ ...fs, openSync: () => { throw new Error('open'); } }, { ...fs, writeFileSync: (file, ...args) => { if (typeof file === 'number') throw new Error('write'); return fs.writeFileSync(file, ...args); } }]) {
    expect((await setup({ fs: fakeFs }).client.post('/api/residents/pico/photo').send({})).status).toBe(500);
    expect(fs.existsSync(path.join(root, 'staged.jpg'))).toBe(false);
  }
});

test('reference deletion validates paths and preserves old/successor media on metadata conflict', async () => {
  const file = path.join(root, 'residents/pico/profile.jpg'); fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, 'old');
  const { client } = setup();
  expect((await client.delete('/api/residents/pico/photo')).body).toEqual({ ok: true, resident_id: 'pico', slot: 'profile', deleted: true });
  expect((await client.delete('/api/residents/pico/photo')).body.deleted).toBe(false);
  expect((await client.delete('/api/residents/Bad_Id/photo')).status).toBe(400);
  for (const overrides of [{ requestedResidentPhotoSlot: () => null }, { pathInsideDir: () => false }, { existingSafeResidentPhotoDir: () => null, clearBaselineResidentPhotoReference: () => { throw new Error('ignored'); } }]) {
    expect((await setup(overrides).client.delete('/api/residents/pico/photo')).status).toBe(400);
  }
  fs.mkdirSync(file); expect((await client.delete('/api/residents/pico/photo')).status).toBe(400); fs.rmdirSync(file);
  for (const successor of [false, true]) {
    fs.writeFileSync(file, 'old'); const before = fs.readdirSync(path.dirname(file)).filter(name => name.includes('.delete-'));
    const failed = await setup({ clearBaselineResidentPhotoReference: () => { if (successor) fs.writeFileSync(file, 'successor'); throw new Error('conflict'); } }).client.delete('/api/residents/pico/photo');
    expect(failed.status).toBe(500); expect(fs.readFileSync(file, 'utf8')).toBe(successor ? 'successor' : 'old');
    expect(fs.readdirSync(path.dirname(file)).filter(name => name.includes('.delete-'))).toEqual(before);
  }
  fs.unlinkSync(file); expect((await setup({ clearBaselineResidentPhotoReference: () => { throw new Error('conflict'); } }).client.delete('/api/residents/pico/photo')).status).toBe(500);
  fs.writeFileSync(file, 'old'); expect((await setup({ fs: { ...fs, unlinkSync: () => { throw new Error('unlink'); } } }).client.delete('/api/residents/pico/photo')).status).toBe(500);
});
