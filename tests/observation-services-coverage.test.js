'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { createObservationsService } = require('../lib/services/observations');
const { createCaretakerNoteService } = require('../lib/services/caretaker-note');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'obs-services-coverage-'));
const paths = { observationsDir: root, terrariumId: 'arbitrary-enclosure', terrarium: { has_camera: true, camera_prefix: 'camera' } };
const date = '2026-07-10';
const file = path.join(root, `${date}-observations.jsonl`);
const pathInsideDir = (filePath, dir) => filePath.startsWith(path.resolve(dir) + path.sep);
function make(overrides = {}) {
  const cameraFramesForDate = jest.fn(() => [{ path: '/frames/raw.jpg', mtime: new Date('2026-07-10T10:00:00Z') }]);
  const deps = { fs, path, pathInsideDir, getLocalDateStr: () => date, cameraFramesForDate,
    timelapseImageUrl: (image, id) => `/camera?frame=${encodeURIComponent(image)}&terrarium=${id}`, ...overrides };
  return { service: createObservationsService(deps), deps };
}
beforeEach(() => { fs.mkdirSync(root, { recursive: true }); });
afterEach(() => { fs.rmSync(root, { recursive: true, force: true }); });
afterAll(() => { fs.rmSync(root, { recursive: true, force: true }); });

test('projects raw camera files without an analysis directory and never appends a synthetic row', () => {
  fs.rmdirSync(root);
  const { service, deps } = make();
  expect(service.listObservations(paths).body).toEqual([{ type: 'camera_frame', image: '/frames/raw.jpg',
    image_url: '/camera?frame=%2Fframes%2Fraw.jpg&terrarium=arbitrary-enclosure', image_time: '2026-07-10T10:00:00.000Z' }]);
  expect(deps.cameraFramesForDate).toHaveBeenCalledWith(date, 'camera', paths.terrariumId);
  expect(fs.existsSync(root)).toBe(false);
});

test('retains only manual text, enumerates already analyzed frames, and preserves every stored byte', () => {
  const bytes = '\nmalformed\nnull\n42\n' + [
    { image: '/frames/raw.jpg', resident_sighted: true, color: {}, observation: { narrative: 'retired' } },
    { type: 'caretaker_note', note: 'manual', timestamp: '2026-07-10T09:00:00Z', actions: { misted: true }, caretaker_insights: ['retired'] },
    { type: 'caretaker_note', note: {} }
  ].map(JSON.stringify).join('\n') + '\n';
  fs.writeFileSync(file, bytes);
  const { service } = make();
  expect(service.listObservations(paths, date).body).toEqual([
    { type: 'caretaker_note', note: 'manual', timestamp: '2026-07-10T09:00:00Z' },
    expect.objectContaining({ type: 'camera_frame', image: '/frames/raw.jpg' })
  ]);
  expect(fs.readFileSync(file, 'utf8')).toBe(bytes);
  expect(service.editObservation).toBeUndefined();
  expect(service.deleteObservation).toBeUndefined();
  expect(service.reanalyzeObservation).toBeUndefined();
});

test('validates dates and forwards camera ownership failures without falling back', () => {
  const { service } = make();
  expect(service.listObservations(paths, '../other').status).toBe(400);
  expect(service.observationJsonlPath(root, null)).toBeNull();
  expect(make({ pathInsideDir: () => false }).service.observationJsonlPath(root, date)).toBeNull();
  for (const status of [undefined, 422]) {
    const error = Object.assign(new Error('prefix required'), { code: 'CAMERA_PREFIX_REQUIRED', status, cameraStatus: { unavailable: true } });
    const made = make({ cameraFramesForDate: () => { throw error; } });
    expect(made.service.listObservations(paths, date)).toEqual({ status: status || 409,
      body: { error: 'prefix required', code: error.code, camera_status: error.cameraStatus } });
  }
  const made = make({ cameraFramesForDate: () => { throw new Error('disk'); } });
  expect(() => made.service.listObservations(paths, date)).toThrow('disk');
});

test('camera-disabled scopes do not enumerate; demo never reads the real frame root', () => {
  const demoCameraFramesForDate = jest.fn(() => []);
  const { service, deps } = make({ demoCameraFramesForDate });
  expect(service.listObservations({ ...paths, terrarium: { has_camera: false } }, date).body).toEqual([]);
  expect(deps.cameraFramesForDate).not.toHaveBeenCalled();
  service.listObservations({ ...paths, terrarium: { has_camera: false, camera_prefix: 'raw' } }, date);
  service.listObservations({ ...paths, terrarium: undefined, demo: true }, date);
  service.listObservations({ ...paths, terrarium: undefined }, date);
  expect(deps.cameraFramesForDate).toHaveBeenCalledTimes(2);
  expect(deps.cameraFramesForDate).toHaveBeenLastCalledWith(date, '', paths.terrariumId);
  expect(demoCameraFramesForDate).toHaveBeenCalledWith(expect.objectContaining({ demo: true }), date);
});

test('historical readers retain raw records for backup and canonical telemetry, ignoring malformed lines', () => {
  fs.writeFileSync(file, '\nnull\nfalse\nbad\n' + JSON.stringify({ image: 'historic', color: { green_pct: 2 } }) + '\n');
  fs.writeFileSync(path.join(root, 'ignore.txt'), '{}');
  fs.writeFileSync(path.join(root, '2025-01-01-observations.jsonl'), '{}');
  fs.writeFileSync(path.join(root, '2027-01-01-observations.jsonl'), '{}');
  const { service } = make();
  expect(service.readObservationsRange(root, date, date)).toEqual([{ image: 'historic', color: { green_pct: 2 }, date }]);
  expect(service.readObservationRecordsForDates(root, [date, 'bad', '2026-07-11'])).toEqual([
    { entry: { image: 'historic', color: { green_pct: 2 } }, source_civil_date: date }
  ]);
  expect(service.readObservationRecordsForDates(root)).toEqual([]);
  expect(service.readObservationRecordsForDates(root, null)).toEqual([]);
  expect(service.readObservationRecordsForDates(null, [date])).toEqual([]);
  expect(service.readObservationRecordsForDates(root + '-missing', [date])).toEqual([]);
  expect(service.readObservationsRange(null, date, date)).toEqual([]);
  expect(service.readObservationsRange(root + '-missing', date, date)).toEqual([]);
  expect(make({ fs: { ...fs, readdirSync: () => { throw new Error('disk'); } } }).service.readObservationsRange(root, date, date)).toEqual([]);
  expect(make({ fs: { ...fs, readFileSync: () => { throw new Error('disk'); } } }).service.readObservationsRange(root, date, date)).toEqual([]);
});

test('manual notes append text only, retain previous bytes, and invoke no report callback', async () => {
  const bytes = '\n' + JSON.stringify({ type: 'caretaker_note', note: 'previous' }) + '\n' + JSON.stringify({ image: 'historic' }) + '\n';
  fs.writeFileSync(file, bytes);
  const { service } = make();
  const runDailyReportBackground = jest.fn();
  const notes = createCaretakerNoteService({ fs, observationJsonlPath: service.observationJsonlPath,
    dateFactory: () => new Date('2026-07-10T12:00:00Z'), logger: { error: jest.fn() }, runDailyReportBackground });
  const saved = await notes.saveNote(paths, { date, note: 'replacement', actions: { misted: true } });
  expect(saved.body.entry).toEqual({ type: 'caretaker_note', note: 'replacement', timestamp: '2026-07-10T12:00:00.000Z' });
  expect(fs.readFileSync(file, 'utf8').startsWith(bytes)).toBe(true);
  expect(notes.getNote(paths, date).body.note).toBe('replacement');
  expect(runDailyReportBackground).not.toHaveBeenCalled();
  expect((await notes.saveNote(paths, { date, note: {} })).status).toBe(400);
});
