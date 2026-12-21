'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');
const { createUploadsService } = require('../lib/services/uploads');
const { createCareService } = require('../lib/services/care');
const { createFeedbackService } = require('../lib/services/feedback');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ex01-retained-services-'));
const logger = { error: jest.fn() };
beforeEach(() => fs.mkdirSync(root, { recursive: true }));
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

test('JPEG byte validation, safe filenames, and exclusive storage retain original bytes', () => {
  const service = createUploadsService({ fs, path, logger });
  const source = path.join(root, 'incoming');
  fs.writeFileSync(source, Buffer.from([255, 216, 255, 0]));
  expect(service.isLikelyJpeg(source)).toBe(true);
  const moved = service.moveUploadWithoutOverwrite(source, root, 'uploaded_a.jpg');
  expect(moved.filename).toBe('uploaded_a.jpg');
  fs.writeFileSync(source, Buffer.from([255, 216, 255, 1]));
  expect(service.moveUploadWithoutOverwrite(source, root, 'uploaded_a.jpg').filename).toBe('uploaded_a-1.jpg');
  expect(fs.readFileSync(moved.path)).toEqual(Buffer.from([255, 216, 255, 0]));
  fs.writeFileSync(source, 'not jpeg'); expect(service.isLikelyJpeg(source)).toBe(false);
  fs.writeFileSync(source, Buffer.from([255])); expect(service.isLikelyJpeg(source)).toBe(false);
  expect(service.isLikelyJpeg(path.join(root, 'missing'))).toBe(false);
  for (const name of [undefined, '../uploaded_a.jpg', 'other.jpg']) expect(service.safeUploadedFilename(name)).toBeNull();
  expect(service.safeUploadedFilename('uploaded_a.JPEG')).toBe('uploaded_a.JPEG');
  const exists = Object.assign(new Error('exists'), { code: 'EEXIST' });
  expect(() => createUploadsService({ fs: { ...fs, copyFileSync: () => { throw exists; } }, path }).moveUploadWithoutOverwrite(source, root, 'x.jpg')).toThrow('Could not allocate');
  for (const cleanupFails of [false, true]) {
    const fakeFs = { ...fs, copyFileSync: () => { throw new Error('copy'); }, existsSync: () => cleanupFails,
      unlinkSync: () => { throw new Error('cleanup'); } };
    expect(() => createUploadsService({ fs: fakeFs, path }).moveUploadWithoutOverwrite(source, root, 'x.jpg')).toThrow('copy');
  }
});

test.each([
  ['2026:07:10 12:00:00|+02:00', 0, '2026-07-10T10:00:00.000Z'],
  ['2026:07:10 12:00:00|', 0, 'local'],
  ['bad|bad', 0, null], ['', 0, null], ['2026:07:10 12:00:00|', 1, null]
])('reads EXIF without an analyzer: %s', async (stdout, code, expected) => {
  const spawn = jest.fn(() => {
    const child = new EventEmitter(); child.stdout = new EventEmitter();
    process.nextTick(() => { child.stdout.emit('data', Buffer.from(stdout)); child.emit('close', code); });
    return child;
  });
  const result = await createUploadsService({ fs, path, spawn }).getExifTakenDate('fixture.jpg');
  if (expected === 'local') expect(result).toEqual(new Date('2026-07-10 12:00:00'));
  else expect(result?.toISOString() || null).toBe(expected);
  expect(spawn).toHaveBeenCalledWith('python3', ['-c', expect.stringContaining('from PIL import Image'), 'fixture.jpg']);
});

test('EXIF process errors resolve unavailable and demo capture dates bypass EXIF entirely', async () => {
  const children = [];
  const spawn = () => {
    const child = new EventEmitter(); child.stdout = new EventEmitter(); child.stderr = new EventEmitter();
    child.kill = jest.fn(() => false); children.push(child);
    process.nextTick(() => child.emit('error', new Error('missing python'))); return child;
  };
  const setTimer = jest.fn(() => 'exif-timer'), clearTimer = jest.fn();
  const uploads = createUploadsService({ fs, path, spawn, setTimeout: setTimer, clearTimeout: clearTimer });
  const settled = jest.fn();
  const work = uploads.getExifTakenDate('fixture.jpg').then(result => { settled(); return result; });
  await new Promise(resolve => setImmediate(resolve));
  expect(children[0].kill).toHaveBeenCalledWith('SIGKILL');
  expect(settled).not.toHaveBeenCalled(); expect(clearTimer).not.toHaveBeenCalled();
  children[0].emit('close', -2);
  expect(await work).toBeNull(); expect(clearTimer).toHaveBeenCalledWith('exif-timer');
  const getExifTakenDate = jest.fn();
  const now = new Date('2026-07-10T12:00:00Z');
  const service = createUploadsService({ fs, path, getExifTakenDate, dateFactory: () => now });
  expect(await service.resolveUploadTakenDate({ filePath: 'fixture.jpg', demo: true })).toEqual(now);
  expect(getExifTakenDate).not.toHaveBeenCalled();
  const fallback = uploads.resolveUploadTakenDate({ filePath: 'fixture.jpg' });
  await new Promise(resolve => setImmediate(resolve));
  expect(children[1].kill).toHaveBeenCalledWith('SIGKILL'); children[1].emit('close', -2);
  expect(await fallback).toBeInstanceOf(Date);
  expect(clearTimer).toHaveBeenCalledTimes(2);
});

test('manual targets preserve bounds, legacy humidity and source; care factory exposes no generation', () => {
  const service = createCareService();
  expect(service.withConfigDefaults()).toEqual({ temperatureUnit: 'c', overviewSensor: { mode: 'named', selectedProbe: null, meanProbes: [] } });
  expect(service.withConfigDefaults({ temperatureUnit: 'f', batchHour: 2, uploadInstructions: 'old', analysisMode: 'old' }))
    .toEqual({ temperatureUnit: 'f', overviewSensor: { mode: 'named', selectedProbe: null, meanProbes: [] } });
  expect(service.withConfigDefaults({ overviewSensor: { mode: 'mean', selectedProbe: null, meanProbes: ['p1'] } }))
    .toEqual({ temperatureUnit: 'c', overviewSensor: { mode: 'mean', selectedProbe: null, meanProbes: ['p1'] } });
  expect(service.generateCareSheet).toBeUndefined(); expect(service.buildCareReconciliation).toBeUndefined();
  for (const value of [null, undefined, '', 'bad']) expect(service.finiteOrNull(value)).toBeNull();
  for (const value of ['   ', '\t\r\n', false, true, [], [2], {}, { value: 2 }]) expect(service.finiteOrNull(value)).toBeNull();
  expect(service.finiteOrNull('2')).toBe(2);
  expect(service.finiteOrNull(' 0 ')).toBe(0);
  const targets = service.sanitizeEnvironmentTargets({ temperature_day: { min_c: 20.111, max_c: 25.666 }, humidity: { min_pct: 50, max_pct: 70 } });
  expect(targets.temperature_day).toEqual({ min_c: 20.11, max_c: 25.67 });
  expect(targets.humidity_day).toEqual({ min_pct: 50, max_pct: 70 }); expect(targets.humidity_night).toEqual(targets.humidity_day);
  expect(targets.source).toBe('manual');
  for (const raw of [{ min_c: -21, max_c: 20 }, { min_c: 20, max_c: 61 }, { min_c: 30, max_c: 20 }, { min_c: 20 }]) {
    expect(service.sanitizeRange(raw, { minAllowed: -20, maxAllowed: 60 })).toEqual({ min_c: null, max_c: null });
  }
  expect(service.sanitizeRange()).toEqual({ min_c: null, max_c: null });
  expect(service.sanitizeRange({ min_pct: 0, max_pct: 100 })).toEqual({ min_pct: 0, max_pct: 100 });
  expect(service.sanitizeEnvironmentTargets({ humidity_day: { min_pct: 40, max_pct: 60 }, source: 'keeper' }).humidity).toEqual({ min_pct: 40, max_pct: 60 });
  expect(service.sanitizeEnvironmentTargets({ humidity_night: { min_pct: 30, max_pct: 50 } }).humidity).toEqual({ min_pct: 30, max_pct: 50 });
  expect(service.hasAnyEnvironmentTarget()).toBe(false);
  const cleared = { humidity: { min_pct: 0, max_pct: 75 }, humidity_day: null, humidity_night: null };
  expect(service.hasAnyEnvironmentTarget(cleared)).toBe(false);
  expect(service.hasAnyEnvironmentTarget(service.sanitizeEnvironmentTargets(cleared))).toBe(false);
  expect(service.hasAnyEnvironmentTarget(service.sanitizeEnvironmentTargets())).toBe(false);
  for (const key of ['temperature_day', 'temperature_night', 'temperature_basking', 'humidity_day', 'humidity_night', 'humidity']) {
    expect(service.hasAnyEnvironmentTarget({ [key]: key.startsWith('humidity') ? { min_pct: 40, max_pct: 60 } : { min_c: 20, max_c: 25 } })).toBe(true);
  }
});

test('feedback recovery finishes interrupted transactions under the occupancy epoch and fails closed on conflicts', async () => {
  const tPaths = { notesDir: root, baselineJsonFile: path.join(root, 'baseline.json') };
  const store = { pendingFeedbackTransactions: jest.fn(() => [{ expectedEpoch: 'epoch', eventId: 'event' }]), recover: jest.fn(async () => 'recovered') };
  const commit = jest.fn(async ({ commit }) => ({ committed: true, value: await commit() }));
  const deps = { fs, evergreenCutover: { resident_context_runtime: true }, feedbackTransactionStore: store, commitResidentContextEpoch: commit };
  expect(await createFeedbackService(deps).recoverPendingFeedbackTransactions(tPaths)).toEqual(['recovered']);
  expect(commit).toHaveBeenCalledWith({ baselineJsonFile: tPaths.baselineJsonFile, expectedEpoch: 'epoch', commit: expect.any(Function) });
  expect(store.recover).toHaveBeenCalledWith(root, 'event');
  await expect(createFeedbackService({ ...deps, commitResidentContextEpoch: async () => ({ committed: false }) }).recoverPendingFeedbackTransactions(tPaths))
    .rejects.toMatchObject({ code: 'FEEDBACK_RECOVERY_EPOCH_CONFLICT', eventId: 'event' });
  expect(await createFeedbackService({ fs }).recoverPendingFeedbackTransactions(tPaths)).toEqual([]);
  expect(await createFeedbackService({ fs, evergreenCutover: deps.evergreenCutover, commitResidentContextEpoch: commit }).recoverPendingFeedbackTransactions(tPaths)).toEqual([]);
  expect(createFeedbackService(deps).recordFeedback).toBeUndefined();
});
