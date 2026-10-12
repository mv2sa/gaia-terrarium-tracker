'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const { createOverviewTimelineCameras } = require('../lib/overview-timeline-cameras');
const { createMediaOriginals } = require('../lib/media-originals');
const collect = async iterable => { const rows = []; for await (const row of iterable) rows.push(row); return rows; };

describe('composed camera enumeration boundaries', () => {
  let root, raw, current, originals, io;
  const relative = '2026/09/07/cam_20260907120000.jpg';
  const context = { id: 'a' };
  function write(file, bytes = 'original') {
    const name = path.join(root, file); fs.mkdirSync(path.dirname(name), { recursive: true }); fs.writeFileSync(name, bytes); return name;
  }
  function create(cameraRoot = root) { return createOverviewTimelineCameras({ fs: io, path, root: cameraRoot, scope: { current: () => current }, originals }); }
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'overview-cameras-'));
    raw = { terrariums: [{ id: 'a', camera_prefix: 'cam', has_camera: true }, { id: 'b', camera_prefix: 'other', has_camera: true }] };
    current = { raw, demo: false }; io = Object.create(fs); originals = createMediaOriginals({ fs, path });
  });
  afterEach(() => { jest.restoreAllMocks(); fs.rmSync(root, { recursive: true, force: true }); });
  test('only canonical dates/owners/files enumerate and resolve, without original changes', async () => {
    const file = write(relative); const before = fs.readFileSync(file);
    write('2026/09/06/cam_20260906120000.jpg'); write('2026/09/08/cam_20260908120000.jpg');
    write('2026/09/07/other_20260907120000.jpg'); write('2026/09/07/unowned_20260907120000.jpg');
    write('2026/09/07/cam_20260908120000.jpg'); write('ignore/no.jpg'); write('2026/not-month/no.jpg'); write('2026/09/not-day/no.jpg');
    write('loose.jpg'); fs.mkdirSync(path.join(root, '2026/09/07/nested'));
    const cameras = create();
    const rows = await collect(cameras.frames(context, { start: '2026-09-07', end: '2026-09-07' }));
    expect(rows.map(row => row.ownerId).sort()).toEqual(['a', 'b']);
    expect(cameras.resolve(context, { relativePath: relative })).toMatchObject({ root, relativePath: relative, identity: { size: before.length } });
    expect(fs.readFileSync(file)).toEqual(before);
    expect(() => cameras.resolve({ id: 'b' }, { relativePath: relative })).toThrow(/unavailable/);
    for (const bad of [undefined, '/absolute', '../escape', '2026/09/07/not-a-frame.jpg']) expect(() => cameras.resolve(context, { relativePath: bad })).toThrow(/unavailable/);
    current.demo = true;
    expect(() => cameras.resolve(context, { relativePath: relative })).toThrow(/unavailable/);
    await expect(collect(cameras.frames(context))).rejects.toThrow(/unavailable/);
  });
  test('selects latest canonical timestamp while one unreadable peer cannot make another unavailable', async () => {
    const a = write(relative), newer = write('2026/09/07/cam_20260907130000.jpg'), older = write('2026/09/07/cam_20260907140000.jpg');
    fs.utimesSync(a, 10, 10); fs.utimesSync(newer, 30, 30); fs.utimesSync(older, 20, 20);
    const broken = '2026/09/07/other_20260907120000.jpg'; write(broken);
    write('2026/09/07/other_20260907130000.jpg');
    const open = originals.open;
    let failedPeer = false;
    originals.open = args => {
      if (args.relativePath.includes('/other_') && !failedPeer) { failedPeer = true; throw new Error('permission denied'); }
      return open(args);
    };
    const cameras = create(), result = await cameras.latest(context, ['a', 'b']);
    expect(result.a.relativePath).toBe('2026/09/07/cam_20260907140000.jpg'); expect(result.b.status).toBe('unavailable');
    expect(await cameras.latest(context, ['unregistered-result-key'])).toEqual({ 'unregistered-result-key': { status: 'missing' } });
  });
  test('ambiguous configuration stays unavailable even if some files match a prefix', async () => {
    write(relative);
    raw.terrariums.push({ id: 'duplicate', has_camera: true, camera_prefix: 'cam' }, { id: 'missing', has_camera: true });
    const result = await create().latest(context, ['a', 'missing']);
    expect(result.a.status).toBe('unavailable'); expect(result.missing.status).toBe('unavailable');
    // Missing-prefix owner is ambiguous even when its unique peer has a matching filename.
    raw.terrariums = [{ id: 'a', has_camera: true, camera_prefix: 'cam' }, { id: 'missing', has_camera: true }];
    expect((await create().latest(context, ['missing'])).missing.status).toBe('unavailable');
  });
  test('refuses root/ancestor symlinks, discovered symlinks and replaced directories', async () => {
    write(relative);
    const link = path.join(root, 'alias'); fs.symlinkSync(root, link);
    await expect(collect(create(link).frames(context))).rejects.toThrow(/unavailable/);
    await expect(collect(create().frames(context))).rejects.toThrow(/unavailable/); fs.unlinkSync(link);
    let rootReads = 0;
    io.lstatSync = file => {
      if (file === root && ++rootReads === 2) return { isSymbolicLink: () => false, isDirectory: () => false };
      return fs.lstatSync(file);
    };
    await expect(collect(create().frames(context))).rejects.toThrow(/unavailable/);
    rootReads = 0; io.lstatSync = file => {
      if (file === root && ++rootReads === 2) return { isSymbolicLink: () => true, isDirectory: () => true };
      return fs.lstatSync(file);
    };
    await expect(collect(create().frames(context))).rejects.toThrow(/unavailable/);
  });
  test('enforces abort, elapsed scan budget and total entries without silent truncation', async () => {
    write(relative);
    const controller = new AbortController(); controller.abort();
    await expect(collect(create().frames({ ...context, signal: controller.signal }))).rejects.toThrow(/unavailable/);
    const clock = jest.spyOn(Date, 'now').mockReturnValueOnce(0).mockReturnValue(5001);
    await expect(collect(create().frames(context))).rejects.toThrow(/unavailable/); clock.mockRestore();
    io.opendirSync = () => {
      let count = 0;
      return { readSync: () => count++ < 100001 ? { name: 'ignored', isSymbolicLink: () => false } : null, closeSync: jest.fn() };
    };
    await expect(collect(create().frames(context))).rejects.toThrow(/budget exceeded/);
  });

  test('shared iterator skips huge older days once complete and retains completed owners on budget failure', async () => {
    write(relative);
    write('2025/01/01/cam_20250101120000.jpg');
    let oldReads = 0;
    io.opendirSync = (directory, options) => {
      if (directory === path.join(root, '2025/01/01')) {
        return { readSync: () => {
          oldReads++;
          return { name: 'junk', isSymbolicLink: () => false };
        }, closeSync() {} };
      }
      return fs.opendirSync(directory, options);
    };
    io.lstatSync = file => file.endsWith('/junk') ? { isDirectory: () => false, isFile: () => false, isSymbolicLink: () => false } : fs.lstatSync(file);
    expect((await create().latest(context, ['a'])).a.status).toBe('available');
    expect(oldReads).toBe(0);
    const partial = await create().latest(context, ['a', 'b']);
    expect(partial.a.status).toBe('available');
    expect(partial.b.status).toBe('unavailable');
    expect(oldReads).toBeGreaterThan(99000);
  });
});
