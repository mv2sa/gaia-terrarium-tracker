'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const { createHash } = require('crypto');
const { createTimelapseService } = require('../lib/services/timelapse');
const { isWithinPath } = require('../lib/path-safety');

describe('timelapse selected archive bounds and eligibility', () => {
  let root, recent, old, video, deps, tPaths;
  const digest = file => createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'timelapse-bounds-'));
    recent = path.join(root, '2026/09/07'); old = path.join(root, '2025/01/01');
    fs.mkdirSync(recent, { recursive: true }); fs.mkdirSync(old, { recursive: true });
    fs.writeFileSync(path.join(recent, 'North Door_20260907120000.jpg'), 'original JPEG fixture');
    video = path.join(root, 'previous.mp4'); fs.writeFileSync(video, 'previous published video');
    tPaths = { terrariumId: 'north', terrarium: { camera_prefix: 'North Door' } };
    deps = { fs, path, timelapseDir: root, isWithinPath, loadRegistry: () => ({ terrariums: [
      { id: 'north', camera_prefix: 'North Door' }, { id: 'south', camera_prefix: 'South' }
    ] }), logger: { warn: jest.fn(), error: jest.fn(), log: jest.fn() } };
  });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));
  function hugeDirectory(target) {
    let count = 0, closed = 0;
    const io = { ...fs, opendirSync(directory, options) {
      if (directory !== target) return fs.opendirSync(directory, options);
      return { readSync() {
        if (count >= 100100) return null;
        return { name: `unrelated-${count++}.txt`, isDirectory: () => false, isSymbolicLink: () => false };
      }, closeSync() { closed++; } };
    } };
    return { io, count: () => count, closed: () => closed };
  }
  test('recent-day render selection ignores more than 100k old files without entering their directory', async () => {
    const huge = hugeDirectory(old), original = path.join(recent, 'North Door_20260907120000.jpg');
    const before = [digest(original), digest(video)];
    const service = createTimelapseService({ ...deps, fs: huge.io });
    const result = await service.selectRenderFrames(tPaths, { skipBlurry: false,
      range: { startDate: '2026-09-07', endDate: '2026-09-07' } });
    expect(result.photos).toEqual([original]);
    expect(result.quality.included).toBe(1);
    expect(huge.count()).toBe(0); expect(huge.closed()).toBe(0);
    expect([digest(original), digest(video)]).toEqual(before);
  });
  test('oversized selected window fails explicitly, closes its handle and never changes original/video', async () => {
    const huge = hugeDirectory(recent), original = path.join(recent, 'North Door_20260907120000.jpg');
    const before = [digest(original), digest(video)];
    const service = createTimelapseService({ ...deps, fs: huge.io });
    await expect(service.selectRenderFrames(tPaths, { skipBlurry: false,
      range: { startDate: '2026-09-07', endDate: '2026-09-07' } })).rejects.toThrow('entry budget exceeded');
    expect(huge.count()).toBeGreaterThan(99000); expect(huge.count()).toBeLessThanOrEqual(100001);
    expect(huge.closed()).toBe(1);
    expect([digest(original), digest(video)]).toEqual(before);
  });
  test('render traversal yields cancellation checkpoints before exhausting the selected window', async () => {
    const huge = hugeDirectory(recent), controller = new AbortController();
    const service = createTimelapseService({ ...deps, fs: huge.io });
    const pending = service.selectRenderFrames(tPaths, { skipBlurry: false, signal: controller.signal });
    setImmediate(() => controller.abort());
    await expect(pending).rejects.toThrow('aborted');
    expect(huge.count()).toBeLessThan(100); expect(huge.closed()).toBe(1);
  });
  test('strict latest and day ignore hidden, nonimage and other-camera dangling links before stat', () => {
    const ignored = ['.North Door_20260907120000.jpg', 'unrelated.txt', 'South_20260907130000.jpg', 'uploaded_20260907140000.jpg'];
    for (const name of ignored) fs.symlinkSync(path.join(root, 'absent'), path.join(recent, name));
    const stat = jest.fn(fs.statSync);
    const service = createTimelapseService({ ...deps, fs: { ...fs, statSync: stat } });
    const original = path.join(recent, 'North Door_20260907120000.jpg');
    expect(service.findLatestImage('North Door', { strict: true })).toBe(original);
    expect(service.cameraFramesForDate('2026-09-07', 'North Door', 'north').map(frame => frame.path)).toEqual([original]);
    expect(stat.mock.calls.some(([file]) => ignored.includes(path.basename(file)))).toBe(false);
    const eligible = path.join(recent, 'North Door_20260907150000.jpg');
    fs.symlinkSync(path.join(root, 'absent'), eligible);
    expect(() => service.findLatestImage('North Door', { strict: true })).toThrow(expect.objectContaining({ code: 'ENOENT' }));
    expect(() => service.cameraFramesForDate('2026-09-07', 'North Door', 'north')).toThrow(expect.objectContaining({ code: 'ENOENT' }));
    expect(service.findLatestImage('North Door')).toBeNull();
  });
  test('legacy undated frames remain eligible under a dated render selection', async () => {
    const legacy = path.join(root, 'legacy/North Door_20260907130000.jpg');
    fs.mkdirSync(path.dirname(legacy)); fs.writeFileSync(legacy, 'legacy fixture');
    const result = await createTimelapseService(deps).selectRenderFrames(tPaths, { skipBlurry: false,
      range: { startDate: '2026-09-07', endDate: '2026-09-07' } });
    expect(result.photos).toContain(legacy);
  });
});
