'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const { createTimelapseService } = require('../lib/services/timelapse');
const { buildRouteWiringDeps } = require('../lib/server-wiring/route-wiring-deps');
const { createRoutesBackupFixtures } = require('./routes-backup-demo-fixtures');
const { restoreLockPath } = require('../lib/restore-jobs');
const { createCameraArchiveEnumerator } = require('../lib/camera-archive-enumerator');

describe('EX03 changed backend boundary regressions', () => {
  let root;
  beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'ex03-backend-coverage-')); });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  test('recursive fallback propagates ownership errors instead of reporting missing evidence', () => {
    const timelapseDir = path.join(root, 'frames');
    fs.mkdirSync(path.join(timelapseDir, 'misc'), { recursive: true });
    fs.writeFileSync(path.join(timelapseDir, 'misc/cam_20260907120000.jpg'), 'frame');
    const io = Object.create(fs);
    let rootOpens = 0;
    io.opendirSync = (file, options) => {
      if (file === timelapseDir && ++rootOpens === 1) throw new Error('dated traversal unavailable');
      if (file === path.join(timelapseDir, 'misc')) throw Object.assign(new Error('camera ownership unavailable'), { code: 'CAMERA_PREFIX_REQUIRED' });
      return fs.opendirSync(file, options);
    };
    const service = createTimelapseService({ fs: io, path, timelapseDir,
      loadRegistry: () => ({ terrariums: [{ id: 'arbitrary', camera_prefix: 'cam', has_camera: true }] }),
      logger: { error: jest.fn(), log: jest.fn() } });
    expect(() => service.findLatestImage('cam')).toThrow(expect.objectContaining({ code: 'CAMERA_PREFIX_REQUIRED' }));
    expect(rootOpens).toBe(2);
    expect(fs.readFileSync(path.join(timelapseDir, 'misc/cam_20260907120000.jpg'), 'utf8')).toBe('frame');
  });

  test('inclusive date bounds reject earlier/later frames while retaining both endpoints', () => {
    const service = createTimelapseService({ fs, path, timelapseDir: root });
    const range = { startDate: '2026-09-07', endDate: '2026-09-08' };
    expect(service.frameWithinTimelapseRange({ dateStr: '2026-09-06', minutes: null }, range)).toBe(false);
    expect(service.frameWithinTimelapseRange({ dateStr: '2026-09-09', minutes: null }, range)).toBe(false);
    for (const dateStr of ['2026-09-07', '2026-09-08']) expect(service.frameWithinTimelapseRange({ dateStr, minutes: null }, range)).toBe(true);
  });
  test('actual recursive enumerator emits only checkpoints and files, never dated day-end events', () => {
    const directory = path.join(root, '2026/09/07'); fs.mkdirSync(directory, { recursive: true });
    const frame = path.join(directory, 'camera_20260907120000.jpg'); fs.writeFileSync(frame, 'frame');
    const rows = [...createCameraArchiveEnumerator({ fs, path }).enumerate({ root, mode: 'recursive' })];
    expect(rows.some(row => row.type === 'checkpoint')).toBe(true);
    expect(rows.filter(row => row.type === 'file').map(row => row.path)).toEqual([frame]);
    expect(rows.every(row => ['checkpoint', 'file'].includes(row.type))).toBe(true);
    // photoEntries consumes this exact mode, so its post-checkpoint non-file guard is
    // unreachable under the current collaborator contract. Do not invent a fake event merely
    // to turn that defensive branch green; its disposition belongs to the production owner.
  });

  test('dependency bag supplies a live date factory and safe defaults without optional legacy camera roots', () => {
    const deps = { rootDir: root, runtimeConstants: { NOTES_DIR: path.join(root, 'notes'), PUBLIC_DIR: path.join(root, 'public'),
      DEMO_NOTES_DIR: path.join(root, 'demo'), TIMELAPSE_DIR: path.join(root, 'camera') }, registryService: {},
    baselineResidentHelpers: {}, careBaselineConfigGroup: {}, timelapseGroup: {}, residentsService: {},
    mediaSensorsGroup: {}, diagnosticsObservability: {}, authService: {}, piClient: {}, stagingDir: path.join(root, 'staging'),
    machineAuthority: { logicalProjectionResolver: {} } };
    const before = Date.now(), result = buildRouteWiringDeps(deps), date = result.dateFactory();
    expect(date).toBeInstanceOf(Date); expect(date.getTime()).toBeGreaterThanOrEqual(before);
    expect(result.persistentRoots).toEqual(expect.arrayContaining([deps.runtimeConstants.NOTES_DIR, path.join(root, 'data/timelapse')]));
    expect(result.persistentRoots.every(file => path.isAbsolute(file))).toBe(true);
    expect(result.logicalSeriesResolver).toBe(deps.machineAuthority.logicalProjectionResolver);
  });
});

describe('EX03 durable restore publication fence', () => {
  const fixture = createRoutesBackupFixtures('temp_ex03_restore_fence_coverage');
  beforeEach(() => fixture.resetFixtures());
  afterAll(() => fixture.cleanTestDir());
  test('a durable lock fences reads even when in-memory job state is empty; only ENOENT means clear', () => {
    const { router } = fixture.mountedBackup();
    const file = restoreLockPath(router.restoreStagingDir);
    expect(router.restoreBlocked()).toBe(false);
    fixture.fs.writeFileSync(file, 'not valid JSON');
    expect(router.restoreBlocked()).toBe(true);
    expect(fixture.fs.readFileSync(file, 'utf8')).toBe('not valid JSON');
    fixture.fs.unlinkSync(file);
    expect(router.restoreBlocked()).toBe(false);
    clearInterval(router.restoreJobCleanupTimer);
    clearInterval(router.backupExportCleanupTimer);
  });
});
