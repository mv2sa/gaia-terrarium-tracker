'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { createTimelapseService } = require('../lib/services/timelapse');
const { createObservationsService } = require('../lib/services/observations');
const { isWithinPath, pathInsideDir } = require('../lib/path-safety');
const { createRegistryService } = require('../lib/services/registry');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'camera-ownership-live-'));

function timelapseService(timelapseDir, overrides = {}) {
  return createTimelapseService({
    fs,
    path,
    isWithinPath,
    timelapseDir,
    legacyTimelapseDirs: [],
    skippedTimelapseImageCache: new Map(),
    renderStates: new Map(),
    loadRegistry: () => ({
      terrariums: [
        { id: 'alpha', camera_prefix: 'cam' },
        { id: 'beta', camera_prefix: 'cam2' },
        { id: 'gamma', camera_prefix: 'camera' },
        { id: 'arbitrary-42', camera_prefix: 'North Door' }
      ]
    }),
    logger: { warn: jest.fn(), error: jest.fn(), log: jest.fn() },
    ...overrides
  });
}

beforeEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

afterAll(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

test('all live timelapse selectors reject colliding, malformed, and foreign frames', () => {
  const timelapseDir = path.join(root, 'timelapse');
  const dayDir = path.join(timelapseDir, '2026', '07', '13');
  fs.mkdirSync(dayDir, { recursive: true });
  const names = [
    'cam_20260713100000.jpg',
    'cam2_20260713110000.jpg',
    'camera_20260713120000.jpg',
    'North Door_20260713130000.jpg',
    'cam_missing.jpg',
    'cam_20260714140000.jpg'
  ];
  names.forEach((name, index) => {
    const file = path.join(dayDir, name);
    fs.writeFileSync(file, 'frame');
    fs.utimesSync(file, new Date(2026, 6, 13, index), new Date(2026, 6, 13, index));
  });

  const service = timelapseService(timelapseDir);
  const expected = path.join(dayDir, names[0]);
  expect(service.findLatestImage('cam')).toBe(expected);
  expect(service.cameraFramesForDate('2026-07-13', 'cam').map(frame => frame.path)).toEqual([expected]);
  expect(service.getAllPhotosRecursive(timelapseDir, 'cam')).toEqual([expected]);
  expect(service.findLatestImage('North Door')).toBe(path.join(dayDir, names[3]));
  expect(service.findLatestImage()).toBeNull();

  const older = path.join(dayDir, 'cam_extra_20260713090000.jpg');
  fs.writeFileSync(older, 'frame');
  fs.utimesSync(older, new Date(2020, 0, 1), new Date(2020, 0, 1));
  expect(service.cameraFramesForDate('2026-07-13', 'cam').map(frame => frame.path)).toEqual([
    older,
    expected
  ]);
});

test('live selectors fail closed when camera registry ownership is unavailable', () => {
  const timelapseDir = path.join(root, 'timelapse');
  fs.mkdirSync(timelapseDir, { recursive: true });
  fs.mkdirSync(path.join(timelapseDir, '2026', '07', '13'), { recursive: true });
  const logger = { warn: jest.fn(), log: jest.fn(), error: jest.fn() };
  const service = timelapseService(timelapseDir, {
    loadRegistry: () => { throw new Error('registry unavailable'); },
    logger
  });
  expect(service.fileMatchesCameraPrefix('cam_20260713120000.jpg', 'cam')).toBe(false);
  expect(service.findLatestImage('cam')).toBeNull();
  expect(service.cameraFramesForDate()).toEqual([]);
  expect(service.cameraFramesForDate('2026-07-13', 'cam')).toEqual([]);
  expect(service.getAllPhotosRecursive(timelapseDir, 'cam')).toEqual([]);
  expect(logger.warn).toHaveBeenCalled();

  const logOnly = { log: jest.fn(), error: jest.fn() };
  expect(timelapseService(timelapseDir, {
    loadRegistry: () => { throw new Error('registry unavailable'); },
    logger: logOnly
  }).fileMatchesCameraPrefix('cam_20260713120000.jpg', 'cam')).toBe(false);
  expect(timelapseService(timelapseDir, { logger: logOnly })
    .fileMatchesCameraPrefix('cam2_20260713120000.jpg', 'cam')).toBe(false);
  expect(logOnly.log).toHaveBeenCalled();
});

test('recursive fallback keeps the newest owned frame outside date folders', () => {
  const timelapseDir = path.join(root, 'timelapse');
  const misc = path.join(timelapseDir, 'misc');
  fs.mkdirSync(misc, { recursive: true });
  const newer = path.join(misc, 'cam_new_20260713120000.jpg');
  const older = path.join(misc, 'cam_old_20260713110000.jpg');
  fs.writeFileSync(newer, 'frame');
  fs.writeFileSync(older, 'frame');
  fs.writeFileSync(path.join(misc, 'notes.txt'), 'not a frame');
  fs.utimesSync(newer, new Date(2026, 6, 13, 12), new Date(2026, 6, 13, 12));
  fs.utimesSync(older, new Date(2026, 6, 13, 11), new Date(2026, 6, 13, 11));
  let firstRootRead = true;
  const fakeFs = {
    ...fs,
    opendirSync: (directory, options) => {
      if (directory === timelapseDir && firstRootRead) {
        firstRootRead = false;
        throw new Error('fast scan unavailable');
      }
      return fs.opendirSync(directory, options);
    }
  };
  const service = timelapseService(timelapseDir, { fs: fakeFs });
  expect(service.findLatestImage('cam')).toBe(newer);
  expect(service.getAllPhotosRecursive(timelapseDir, 'cam')).toEqual([newer, older]);
});

test('single legacy camera owns timestamped frames while mixed prefix-less scope fails closed', () => {
  const timelapseDir = path.join(root, 'timelapse');
  const dayDir = path.join(timelapseDir, '2026', '07', '13');
  fs.mkdirSync(dayDir, { recursive: true });
  const legacy = path.join(dayDir, 'legacy-name_20260713100000.jpg');
  const malformed = path.join(dayDir, 'legacy-name.jpg');
  const upload = path.join(dayDir, 'uploaded_20260713110000.jpg');
  [legacy, malformed, upload].forEach(file => fs.writeFileSync(file, 'frame'));

  const single = timelapseService(timelapseDir, {
    loadRegistry: () => ({
      terrariums: [{ id: 'arbitrary-legacy-42', has_camera: true }]
    })
  });
  expect(single.findLatestImage()).toBe(legacy);
  expect(single.cameraFramesForDate('2026-07-13', '', 'arbitrary-legacy-42')
    .map(frame => frame.path)).toEqual([legacy]);

  const mixed = timelapseService(timelapseDir, {
    loadRegistry: () => ({
      terrariums: [
        { id: 'legacy', has_camera: true },
        { id: 'prefixed', has_camera: true, camera_prefix: 'north' }
      ]
    })
  });
  let error;
  try {
    mixed.cameraFramesForDate('2026-07-13', '', 'legacy');
  } catch (err) {
    error = err;
  }
  expect(error).toMatchObject({ code: 'CAMERA_PREFIX_REQUIRED', status: 409 });
});

test('raw camera intake passes both authoritative prefix and arbitrary terrarium id', () => {
  const cameraFramesForDate = jest.fn(() => []);
  const service = createObservationsService({
    fs, path, pathInsideDir, cameraFramesForDate,
    timelapseImageUrl: jest.fn(), getLocalDateStr: () => '2026-07-13'
  });
  expect(service.listObservations({
    terrariumId: 'arbitrary-42',
    terrarium: { camera_prefix: 'North Door' },
    observationsDir: path.join(root, 'observations')
  }, '2026-07-13')).toEqual({ body: [] });
  expect(cameraFramesForDate).toHaveBeenCalledWith('2026-07-13', 'North Door', 'arbitrary-42');
});

test('findLatestImage strict mode surfaces traversal faults instead of degrading to null', () => {
  // The default swallows traversal errors and falls back, ultimately returning null, which is right
  // for rendering callers. A status caller cannot use that: null would make an unreadable archive
  // directory indistinguishable from "this camera has no frames", reporting an infrastructure
  // failure as a routine one. Strict callers get the error.
  const failingFs = {
    ...fs,
    existsSync: () => true,
    statSync: () => ({ isDirectory: () => true }),
    opendirSync: () => { throw Object.assign(new Error('EIO'), { code: 'EIO' }); }
  };
  const service = timelapseService(path.join(root, 'strict'), { fs: failingFs });

  expect(() => service.findLatestImage('cam', { strict: true }))
    .toThrow(expect.objectContaining({ code: 'EIO' }));
  // Default behavior is unchanged for every existing caller.
  expect(service.findLatestImage('cam')).toBeNull();
});

test('strict findLatestImage surfaces a registry read failure through the REAL registry service', () => {
  // Deliberately wires the real registry service rather than a double that throws unconditionally.
  // A double hides the production semantics that actually mattered here: loadRegistry fails soft to
  // an empty registry, so unless strict is forwarded, a registry fault arrives as "no camera
  // owners" and is reported as a routine "no frame found".
  const notesDir = path.join(root, 'registry-fault');
  fs.mkdirSync(notesDir, { recursive: true });
  const registryFile = path.join(notesDir, 'terrariums.json');
  fs.writeFileSync(registryFile, '{corrupt', 'utf8');
  const registry = createRegistryService({
    fs, path, notesDir, registryFile, logger: { warn() {}, error() {}, log() {} }
  });

  const mediaDir = path.join(root, 'registry-fault-media');
  fs.mkdirSync(mediaDir, { recursive: true });
  const service = timelapseService(mediaDir, { loadRegistry: registry.loadRegistry });

  expect(() => service.findLatestImage('cam', { strict: true })).toThrow();
  // Default callers still degrade quietly.
  expect(service.findLatestImage('cam')).toBeNull();
});

test('strict findLatestImage reports an absent or unreadable media root as a fault', () => {
  // existsSync() answers false for EACCES and ENOTDIR as well as genuine absence, so strict callers
  // must probe with a throwing call. A strict caller is asking about a CONFIGURED camera, so an
  // absent root is a misconfiguration rather than an ordinary empty folder.
  const absent = timelapseService(path.join(root, 'absent'), {
    fs: { ...fs, statSync: () => { throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); } }
  });
  expect(() => absent.findLatestImage('cam', { strict: true }))
    .toThrow(expect.objectContaining({ code: 'ENOENT' }));
  // Non-strict callers still degrade quietly.
  expect(absent.findLatestImage('cam')).toBeNull();

  const unreadable = timelapseService(path.join(root, 'unreadable'), {
    fs: { ...fs, statSync: () => { throw Object.assign(new Error('EACCES'), { code: 'EACCES' }); } }
  });
  expect(() => unreadable.findLatestImage('cam', { strict: true }))
    .toThrow(expect.objectContaining({ code: 'EACCES' }));
  // Non-strict callers keep degrading quietly.
  expect(unreadable.findLatestImage('cam')).toBeNull();
});
