'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { createCameraArchiveEnumerator } = require('../lib/camera-archive-enumerator');
const { createMediaOriginals } = require('../lib/media-originals');
const { isWithinPath } = require('../lib/path-safety');

describe('one bounded camera archive enumerator', () => {
  let root;
  beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'camera-enumerator-')); });
  afterEach(() => { jest.restoreAllMocks(); fs.rmSync(root, { recursive: true, force: true }); });
  function write(relative) {
    const file = path.join(root, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, 'original'); return file;
  }
  function enumerate(options = {}, io = fs) {
    return [...createCameraArchiveEnumerator({ fs: io, path }).enumerate({ root, ...options })];
  }
  test('dated traversal is newest-first, range-aware, checkpointed, with end-of-day events', () => {
    for (const file of ['2025/01/01/a.jpg', '2026/09/06/b.jpg', '2026/09/07/c.jpg', '2026/09/08/d.jpg',
      '2026/bad/month', '2026/09/bad/day', 'ignored', '2024', '2026/09/07/nested/ignored.jpg']) write(file);
    const events = enumerate({ start: '2026-09-07', end: '2026-09-07' });
    expect(events.filter(e => e.type === 'file').map(e => e.relativePath)).toEqual(['2026/09/07/c.jpg']);
    expect(events.filter(e => e.type === 'dayEnd')).toEqual([{ type: 'dayEnd', relativePath: '2026/09/07' }]);
    expect(events.some(e => e.type === 'checkpoint')).toBe(true);
    expect(enumerate().filter(e => e.type === 'file').map(e => e.relativePath))
      .toEqual(['2026/09/08/d.jpg', '2026/09/07/c.jpg', '2026/09/06/b.jpg', '2025/01/01/a.jpg']);
  });
  test('recursive legacy and single-day modes preserve files without imposing classifier policy', () => {
    write('legacy/cam_20260907120000.jpeg'); write('root.jpg'); write('uploaded_manual.jpg');
    expect(enumerate({ mode: 'recursive' }).filter(e => e.type === 'file')).toHaveLength(3);
    expect(enumerate({ mode: 'day' }).filter(e => e.type === 'file')).toHaveLength(2);
    expect(enumerate({ stat: () => null })).toEqual([]);
    expect(() => enumerate({ stat: () => ({ isDirectory: () => false }) })).toThrow('directory unavailable');
  });
  test('per-caller safe stat can omit unsafe entries; strict symlink and permissions propagate', () => {
    write('2026/09/07/a.jpg'); write('2026/09/07/skip.jpg');
    const events = enumerate({ stat: file => file.endsWith('skip.jpg') || file.endsWith('/2026') ? null : fs.statSync(file) });
    expect(events.filter(e => e.type === 'file')).toEqual([]);
    expect(enumerate({ mode: 'recursive', stat: file => file.endsWith('skip.jpg') ? null : fs.statSync(file) })
      .filter(e => e.type === 'file')).toHaveLength(1);
    fs.symlinkSync(path.join(root, '2026'), path.join(root, 'link'));
    expect(() => enumerate({ rejectSymlinks: true })).toThrow('symlink');
    const error = Object.assign(new Error('denied'), { code: 'EACCES' });
    expect(() => enumerate({}, { ...fs, opendirSync() { throw error; } })).toThrow(error);
  });
  test('iterator closes handles on early return, errors and bounded entry/depth exhaustion', () => {
    write('2026/09/07/a.jpg'); write('2026/09/07/b.jpg');
    const close = jest.fn();
    const io = { ...fs, opendirSync(...args) {
      const directory = fs.opendirSync(...args);
      return { readSync: () => directory.readSync(), closeSync() { close(); directory.closeSync(); } };
    } };
    const iterator = createCameraArchiveEnumerator({ fs: io, path }).enumerate({ root });
    iterator.next(); iterator.return(); expect(close).toHaveBeenCalledTimes(1);
    expect(() => enumerate({ maxEntries: 1 }, io)).toThrow('entry budget');
    expect(() => enumerate({ maxDepth: 1 }, io)).toThrow('depth');
    expect(close.mock.calls.length).toBeGreaterThan(2);
    const otherStat = file => file.endsWith('a.jpg') ? { isDirectory: () => false, isFile: () => false } : fs.statSync(file);
    expect(enumerate({ stat: otherStat }).filter(e => e.type === 'file')).toHaveLength(1);
    expect(enumerate({ mode: 'recursive', stat: otherStat }).filter(e => e.type === 'file')).toHaveLength(1);
    expect(enumerate({ stat: file => file.endsWith('a.jpg') ? null : fs.statSync(file) })
      .filter(e => e.type === 'file')).toHaveLength(1);
  });
  test('all five consumers delegate traversal to the same primitive, retaining ownership and mtime ties', async () => {
    const api = require('../lib/camera-archive-enumerator');
    const factory = api.createCameraArchiveEnumerator;
    const calls = [];
    jest.spyOn(api, 'createCameraArchiveEnumerator').mockImplementation(deps => {
      const shared = factory(deps);
      return { enumerate(options) { calls.push(options.mode || 'dated'); return shared.enumerate(options); } };
    });
    let createTimelapseService, createOverviewTimelineCameras;
    jest.isolateModules(() => {
      // Supply the instrumented shared export to both isolated consumers.
      jest.doMock('../lib/camera-archive-enumerator', () => api);
      createTimelapseService = require('../lib/services/timelapse').createTimelapseService;
      createOverviewTimelineCameras = require('../lib/overview-timeline-cameras').createOverviewTimelineCameras;
    });
    jest.dontMock('../lib/camera-archive-enumerator');
    const a = write('2026/09/07/North Door_20260907120000.jpg');
    const b = write('2026/09/07/North Door_20260907130000.jpg');
    write('2026/09/07/uploaded_20260907140000.jpg'); write('2026/09/07/peer_20260907140000.jpg');
    fs.utimesSync(a, 10, 10); fs.utimesSync(b, 10, 10);
    const raw = { terrariums: [{ id: 'arbitrary', camera_prefix: 'North Door' }, { id: 'peer', camera_prefix: 'peer' }] };
    const service = createTimelapseService({ fs, path, timelapseDir: root, loadRegistry: () => raw, isWithinPath,
      logger: { warn() {}, error() {}, log() {} } });
    expect(service.findLatestImage('North Door', { strict: true })).toBe(a);
    expect(service.cameraFramesForDate('2026-09-07', 'North Door').map(e => e.path)).toEqual([a, b]);
    expect(service.getAllPhotosRecursive(root, 'North Door').sort()).toEqual([a, b]);
    const overview = createOverviewTimelineCameras({ fs, path, root, scope: { current: () => ({ raw, demo: false }) },
      originals: createMediaOriginals({ fs, path }) });
    expect((await overview.latest({}, ['arbitrary'])).arbitrary.filename).toBe(path.basename(b));
    const frames = []; for await (const frame of overview.frames({})) frames.push(frame);
    expect(frames).toHaveLength(3);
    expect(calls).toEqual(['dated', 'day', 'recursive', 'dated', 'dated']);
    expect(fs.readFileSync(a, 'utf8')).toBe('original');
  });
});
