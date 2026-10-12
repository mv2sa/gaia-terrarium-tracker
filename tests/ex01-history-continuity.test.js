'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const express = require('express');
const request = require('supertest');
const { createUploadsService } = require('../lib/services/uploads');
const { createCaretakerNoteService } = require('../lib/services/caretaker-note');
const { createObservationsRouter } = require('../routes/observations');
const { createResidentsRouter } = require('../routes/residents');
const { createStaticRouter } = require('../routes/static');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ex01-history-continuity-'));
let tp;
beforeEach(() => {
  tp = { terrariumId: 'arbitrary-a', notesDir: root, photosDir: path.join(root, 'photos'), observationsDir: path.join(root, 'observations'), baselineJsonFile: path.join(root, 'baseline.json'), terrarium: { has_camera: false } };
  fs.mkdirSync(tp.photosDir, { recursive: true }); fs.mkdirSync(tp.observationsDir, { recursive: true });
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));
const logger = { error: jest.fn() };
function photo(name) { const file = path.join(tp.photosDir, name); fs.writeFileSync(file, Buffer.from([255, 216, 255, 0])); const restored = new Date('2026-09-01T00:00:00Z'); fs.utimesSync(file, restored, restored); return file; }
function log(rows) { const file = path.join(tp.observationsDir, '2026-07-10-observations.jsonl'); fs.writeFileSync(file, rows.map(row => typeof row === 'string' ? row : JSON.stringify(row)).join('\n') + '\n'); return file; }
function notes(overrides = {}) { return createCaretakerNoteService({ fs, observationJsonlPath: (dir, date) => path.join(dir, `${date}-observations.jsonl`), logger, dateFactory: () => new Date(), ...overrides }); }

test('restored uploads prefer exact legacy capture metadata, then timestamp filename including collision suffix, then mtime', () => {
  const names = ['uploaded_legacy.jpg', 'uploaded_nested.jpg', 'uploaded_2026-07-03T10-20-30-456Z-2.jpg', 'uploaded_unknown.jpg'];
  names.forEach(photo);
  const file = log([
    { image: names[0], image_time: '2026-07-01T12:00:00+02:00', observation: { narrative: 'never exposed' } },
    { image: `/former/root/arbitrary-a/photos/${names[1]}`, image_time: 'invalid', observation: { datetime: '2026-07-02T12:00:00Z', summary: 'never exposed' } }
  ]);
  const before = fs.readFileSync(file); const readFileSync = jest.fn(fs.readFileSync);
  const result = createUploadsService({ fs: { ...fs, readFileSync }, path }).listUploads(tp);
  expect(result.map(row => row.filename)).toEqual([names[3], names[2], names[1], names[0]]);
  expect(result.map(row => row.taken_at)).toEqual(['2026-09-01T00:00:00.000Z', '2026-07-03T10:20:30.456Z', '2026-07-02T12:00:00.000Z', '2026-07-01T10:00:00.000Z']);
  expect(readFileSync).toHaveBeenCalledTimes(1);
  for (const row of result) expect(Object.keys(row).sort()).toEqual(['filename', 'taken_at', 'uploaded_at', 'url']);
  expect(fs.readFileSync(file)).toEqual(before);
  for (const name of names) expect(fs.readFileSync(path.join(tp.photosDir, name))).toEqual(Buffer.from([255, 216, 255, 0]));
});

test('unknown/malformed rows and unsafe or cross-enclosure image identities cannot supply timestamps', () => {
  const name = 'uploaded_2026-07-04T00-00-00-000Z.jpg'; photo(name);
  const rows = ['{bad', '', null, [], 42, {}, { image: {} },
    ...[`/old/arbitrary-b/photos/${name}`, `../${name}`, `/old/arbitrary-a/photos/../photos/${name}`, `./${name}`, `folder/${name}`, `C:\\photos\\${name}`, 'not-uploaded.jpg', 'uploaded_unknown.jpg']
      .map(image => ({ image, image_time: '2020-01-01T00:00:00Z' })),
    ...['bad', '2026-02-30T00:00:00Z', '2026-99-99T00:00:00Z', '2026-01-01T99:00:00Z', 42].map(image_time => ({ image: name, image_time }))];
  const file = log(rows); const before = fs.readFileSync(file);
  fs.mkdirSync(path.join(tp.observationsDir, '2026-07-11-observations.jsonl'));
  fs.symlinkSync(file, path.join(tp.observationsDir, '2026-07-12-observations.jsonl'));
  fs.writeFileSync(path.join(tp.observationsDir, 'unrelated.json'), 'not history');
  expect(createUploadsService({ fs, path }).listUploads(tp)[0].taken_at).toBe('2026-07-04T00:00:00.000Z');
  expect(fs.readFileSync(file)).toEqual(before);
  log([{ image: path.join(tp.photosDir, name), image_time: '2026-07-05T00:00:00Z' }]);
  expect(createUploadsService({ fs, path }).listUploads(tp)[0].taken_at).toBe('2026-07-05T00:00:00.000Z');
});

test('missing compatibility history falls back, but genuine history I/O errors propagate', () => {
  const name = 'uploaded_2026-02-30T00-00-00-000Z.jpg'; photo(name);
  fs.rmdirSync(tp.observationsDir);
  const service = createUploadsService({ fs, path });
  expect(service.listUploads(tp)[0].taken_at).toBe('2026-09-01T00:00:00.000Z');
  expect(service.listUploads({ ...tp, observationsDir: undefined })[0].taken_at).toBe('2026-09-01T00:00:00.000Z');
  const denied = Object.assign(new Error('private path'), { code: 'EACCES' });
  const fakeFs = { ...fs, readdirSync: dir => { if (dir === tp.observationsDir) throw denied; return fs.readdirSync(dir); } };
  expect(() => createUploadsService({ fs: fakeFs, path }).listUploads(tp)).toThrow(denied);
  fs.mkdirSync(tp.observationsDir); log([{ image: name, image_time: '2026-07-01T00:00:00Z' }]);
  expect(() => createUploadsService({ fs: { ...fs, readFileSync: () => { throw denied; } }, path }).listUploads(tp)).toThrow(denied);
  expect(service.listUploads({ ...tp, terrariumId: undefined })[0].taken_at).toBe('2026-07-01T00:00:00.000Z');
});

test('latest valid manual note survives malformed/nonrecord rows without changing any bytes', () => {
  const file = log([{ type: 'caretaker_note', note: 'old' }, { type: 'caretaker_note', timestamp: '2026-07-10T12:00:00Z', note: 'latest', actions: { misted: true } },
    '{broken', null, [], false, 42, '', { type: 'caretaker_note', note: {} }, { type: 'camera_frame' }]);
  const before = fs.readFileSync(file);
  expect(notes().getNote(tp, '2026-07-10')).toEqual({ body: { type: 'caretaker_note', timestamp: '2026-07-10T12:00:00Z', note: 'latest' } });
  expect(fs.readFileSync(file)).toEqual(before);
  log(['{bad', null, [], { type: 'caretaker_note', note: null }]); expect(notes().getNote(tp, '2026-07-10')).toEqual({ body: { note: '' } });
});

test('note reads treat only ENOENT as absence, not permission errors hidden by existsSync', () => {
  expect(notes().getNote(tp, '2026-07-10')).toEqual({ body: { note: '' } });
  const denied = Object.assign(new Error('private filesystem detail'), { code: 'EACCES' });
  const result = notes({ fs: { ...fs, existsSync: () => false, readFileSync: () => { throw denied; } } }).getNote(tp, '2026-07-10');
  expect(result).toEqual({ status: 500, body: { error: 'Failed to read caretaker note.' } });
});

test('manual note validation and append errors preserve truthful outcomes', async () => {
  const service = notes();
  expect(service.getNote(tp, 'bad').status).toBe(400);
  expect(notes({ observationJsonlPath: () => null }).getNote(tp, '2026-07-10').status).toBe(400);
  expect((await service.saveNote(tp, {})).status).toBe(400);
  expect((await service.saveNote(tp, { date: '2026-07-10', note: {} })).status).toBe(400);
  expect((await service.saveNote(tp, { date: '2026-07-10' })).body.entry.note).toBe('');
  const failed = notes({ observationLogStore: { appendObservationEntry: async () => { throw new Error('disk'); } } });
  expect((await failed.saveNote(tp, { date: '2026-07-10', note: 'manual' })).status).toBe(500);
});

test('observations router constructs its retained service and static router serves a real generated video', async () => {
  const app = express(); app.use((req, _res, next) => { req.tPaths = tp; next(); });
  app.use(createObservationsRouter({ fs, path, getLocalDateStr: () => '2026-07-10', pathInsideDir: () => true }));
  expect((await request(app).get('/api/observations')).body).toEqual([]);
  const video = path.join(root, 'video.mp4'); fs.writeFileSync(video, 'retained video');
  app.use(createStaticRouter({ publicDir: root, setAppShellNoCacheHeaders: () => {}, service: { timelapseVideoPath: () => video } }));
  const response = await request(app).get('/timelapse.mp4'); expect(response.status).toBe(200);
  expect(response.body.toString()).toBe('retained video');
  fs.writeFileSync(path.join(root, 'style-guide.html'), 'retained style guide');
  expect((await request(app).get('/style-guide')).text).toBe('retained style guide');
});

test('successful reference replacement removes the prior backup after metadata commits', async () => {
  const targetDir = path.join(root, 'residents/r'); fs.mkdirSync(targetDir, { recursive: true });
  const target = path.join(targetDir, 'profile.jpg'); fs.writeFileSync(target, 'previous');
  const staged = path.join(root, 'staged.jpg'); fs.writeFileSync(staged, 'replacement');
  const app = express(); app.use(express.json()); app.use((req, _res, next) => { req.tPaths = tp; next(); });
  app.use(createResidentsRouter({ fs, path, crypto: require('crypto'),
    uploadSinglePhoto: (req, _res, next) => { req.file = { path: staged }; next(); }, explicitTerrariumId: () => tp.terrariumId,
    rejectUnresolvedTerrariumUpload: () => false, safeResidentId: id => id, isLikelyJpeg: () => true,
    requestedResidentPhotoSlot: () => 'profile', pathInsideDir: () => true, ensureSafeResidentPhotoDir: () => ({ targetDir }),
    resolveUploadTakenDate: async () => new Date(), createResidentUploadArtifact: () => null,
    clearBaselineResidentPhotoQuality: async () => {}, residentPhotoFingerprint: () => 'fingerprint',
    residentPhotoRelativePath: () => 'residents/r/profile.jpg', logger }));
  expect((await request(app).post('/api/residents/r/photo').send({})).status).toBe(200);
  expect(fs.readFileSync(target, 'utf8')).toBe('replacement'); expect(fs.readdirSync(targetDir)).toEqual(['profile.jpg']);
});
