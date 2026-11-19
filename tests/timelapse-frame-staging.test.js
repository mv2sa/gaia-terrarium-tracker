'use strict';
const fs = require('fs');
const path = require('path');
const os = require('os');
const { createTimelapseFrameStaging, frameStatIdentity } = require('../lib/timelapse-frame-staging');
const { spaciousStatfs } = require('./helpers/timelapse-test-space');

let root, source, stagingRoot, frame;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'stage-test-'));
  const dir = path.join(root, 'camera');
  fs.mkdirSync(dir);
  stagingRoot = path.join(root, 'staging');
  fs.mkdirSync(stagingRoot);
  source = path.join(dir, 'frame.jpg');
  fs.writeFileSync(source, Buffer.alloc(150000, 42));
  const parents = {};
  let current = path.dirname(source);
  while (!parents[current]) {
    const stat = fs.statSync(current);
    parents[current] = `${stat.dev}:${stat.ino}`;
    current = path.dirname(current);
  }
  frame = { path: source, identity: frameStatIdentity(fs.statSync(source)), parents };
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));
const stager = (impl = {}) => createTimelapseFrameStaging({ fs: { ...fs, ...impl, statfsSync: spaciousStatfs }, path, stagingRoot });

test('private independent copies freeze encoder bytes despite later source or parent replacement', async () => {
  const result = await stager().stageFrames([frame]);
  expect(fs.statSync(path.dirname(result.photos[0])).mode & 0o777).toBe(0o700);
  expect(fs.statSync(result.photos[0]).mode & 0o777).toBe(0o600);
  fs.renameSync(path.dirname(source), path.join(root, 'old-camera'));
  fs.mkdirSync(path.dirname(source));
  fs.writeFileSync(source, 'FORBIDDEN OTHER ENCLOSURE');
  fs.writeFileSync(path.join(root, 'old-camera', 'frame.jpg'), 'truncated');
  expect(fs.readFileSync(result.photos[0])).toEqual(Buffer.alloc(150000, 42));
  result.cleanup();
  expect(fs.readdirSync(stagingRoot)).toEqual([]);
});

test('selection size check uses the shared cap and available-space admission with equality allowed', () => {
  const staging = createTimelapseFrameStaging({ fs: { ...fs, statfsSync: spaciousStatfs }, path, stagingRoot,
    maxStagingBytes: 150000 });
  expect(() => staging.checkSelectedScratchBytes(150000)).not.toThrow();
  expect(() => staging.checkSelectedScratchBytes(150001)).toThrow(expect.objectContaining({
    code: 'TIMELAPSE_STAGING_LIMIT', storage: expect.objectContaining({ stage: 'selection', requestedBytes: 150001 })
  }));
  const noSpace = createTimelapseFrameStaging({ fs: { ...fs, statfsSync: () => ({
    blocks: 100, bsize: 1000, bavail: 10
  }) }, path, stagingRoot, reserveBytes: 10000, reserveFraction: 0, maxStagingBytes: 20000 });
  expect(() => noSpace.checkSelectedScratchBytes(1)).toThrow(expect.objectContaining({
    code: 'TIMELAPSE_STAGING_SPACE', storage: expect.objectContaining({ stage: 'selection', requestedBytes: 1 })
  }));
});

test.each(['file', 'parent', 'parent-symlink', 'file-symlink', 'directory'])('rejects %s replacement before copying', async kind => {
  if (kind.startsWith('parent')) {
    fs.renameSync(path.dirname(source), path.join(root, 'old'));
    if (kind === 'parent-symlink') fs.symlinkSync(path.join(root, 'old'), path.dirname(source));
    else { fs.mkdirSync(path.dirname(source)); fs.writeFileSync(source, 'forbidden'); }
  } else {
    fs.unlinkSync(source);
    if (kind === 'file-symlink') fs.symlinkSync('/etc/passwd', source);
    else if (kind === 'directory') fs.mkdirSync(source);
    else fs.writeFileSync(source, 'forbidden');
  }
  await expect(stager().stageFrames([frame])).rejects.toThrow();
  expect(fs.readdirSync(stagingRoot)).toEqual([]);
});

test.each(['relative', '/bad//frame', '/bad/../frame', '/bad/./frame'])('rejects invalid path %s', async filename => {
  await expect(stager().stageFrames([{ ...frame, path: filename }])).rejects.toThrow('Invalid');
  expect(fs.readdirSync(stagingRoot)).toEqual([]);
});

test.each(['open', 'read', 'write', 'zero-write', 'short-read', 'changed', 'parent-swap', 'chmod'])('cleans up %s copy failure', async kind => {
  const impl = { ...fs };
  if (kind === 'open') impl.openSync = (file, ...args) => {
    if (file.startsWith(stagingRoot)) throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
    return fs.openSync(file, ...args);
  };
  if (kind === 'read') impl.readSync = () => { throw new Error('read failed'); };
  if (kind === 'write') impl.writeSync = () => { throw new Error('disk full'); };
  if (kind === 'zero-write') impl.writeSync = () => 0;
  if (kind === 'short-read') impl.readSync = () => 0;
  if (kind === 'chmod') impl.chmodSync = () => { throw new Error('chmod failed'); };
  let injected = false;
  if (['changed', 'parent-swap'].includes(kind)) impl.readSync = (...args) => {
    const bytes = fs.readSync(...args);
    if (!injected) {
      injected = true;
      if (kind === 'changed') fs.appendFileSync(source, 'change');
      else { fs.renameSync(path.dirname(source), path.join(root, 'old')); fs.mkdirSync(path.dirname(source)); }
    }
    return bytes;
  };
  const expected = {
    open: 'Server storage is running low and cannot safely prepare this video.', read: 'read failed', write: 'disk full',
    'zero-write': 'Timelapse staging write failed.', 'short-read': 'Timelapse source frame truncated.',
    changed: 'Timelapse source frame changed.', 'parent-swap': 'Timelapse source directory changed.',
    chmod: 'chmod failed'
  };
  await expect(stager(impl).stageFrames([frame])).rejects.toThrow(expected[kind]);
  expect(fs.readdirSync(stagingRoot)).toEqual([]);
});

test('partial writes complete and cancellation before/during copy cleans everything', async () => {
  const impl = { ...fs, writeSync: (fd, buffer, offset, length) => fs.writeSync(fd, buffer, offset, Math.min(length, 1000)) };
  const result = await stager(impl).stageFrames([frame]);
  expect(fs.readFileSync(result.photos[0])).toEqual(fs.readFileSync(source));
  result.cleanup();
  const controller = new AbortController();
  controller.abort();
  await expect(stager().stageFrames([frame], { signal: controller.signal })).rejects.toThrow('aborted');
  const active = new AbortController();
  const done = stager().stageFrames([frame], { signal: active.signal });
  active.abort();
  await expect(done).rejects.toThrow('aborted');
  expect(fs.readdirSync(stagingRoot)).toEqual([]);
});

const space = (available = 10000000, total = 20000000) => ({ bsize: 1, bavail: available, blocks: total });
function budget(options = {}, impl = {}) {
  return createTimelapseFrameStaging({ fs: { ...fs, statfsSync: () => space(), ...impl }, path, stagingRoot,
    maxStagingBytes: 300000, reserveBytes: 1000000, reserveFraction: 0.1, ...options });
}

test.each([{ maxStagingBytes: -1 }, { maxStagingBytes: Infinity }, { reserveBytes: -1 },
  { reserveBytes: NaN }, { reserveFraction: NaN }, { reserveFraction: -0.1 }, { reserveFraction: 1.1 }])(
  'rejects invalid budget %j', options => expect(() => budget(options)).toThrow('Invalid'));

test('cumulative and shared caps reject before any copying; exact cap succeeds and cleanup releases it', async () => {
  const readSync = jest.fn(fs.readSync);
  const staging = budget({}, { readSync });
  await expect(staging.stageFrames([frame, frame, frame])).rejects.toMatchObject({ code: 'TIMELAPSE_STAGING_LIMIT' });
  expect(readSync).not.toHaveBeenCalled();
  expect(fs.readdirSync(stagingRoot)).toEqual([]);
  const first = staging.stageFrames([frame, frame]);
  await expect(staging.stageFrames([frame])).rejects.toMatchObject({ code: 'TIMELAPSE_STAGING_LIMIT' });
  const result = await first;
  await expect(staging.stageFrames([frame])).rejects.toMatchObject({ code: 'TIMELAPSE_STAGING_LIMIT' });
  result.cleanup(); result.cleanup();
  (await staging.stageFrames([frame])).cleanup();
});

test.each([-1, 1.5, Number.MAX_SAFE_INTEGER + 1])('rejects unsafe verified fstat size %s', size => {
  const impl = { fstatSync: fd => {
    const stat = fs.fstatSync(fd);
    if (stat.isFile()) stat.size = size;
    return stat;
  } };
  const fake = { ...fs.statSync(source), size };
  return expect(budget({ maxStagingBytes: Number.MAX_SAFE_INTEGER }, impl)
    .stageFrames([{ ...frame, identity: frameStatIdentity(fake) }])).rejects.toMatchObject({ code: 'TIMELAPSE_STAGING_LIMIT' });
});

test('rejects overflow in cumulative verified sizes', async () => {
  const size = Number.MAX_SAFE_INTEGER;
  const staging = budget({ maxStagingBytes: size }, { fstatSync: fd => {
    const stat = fs.fstatSync(fd); if (stat.isFile()) stat.size = size; return stat;
  } });
  const big = { ...frame, identity: frameStatIdentity({ ...fs.statSync(source), size }) };
  await expect(staging.stageFrames([big, big])).rejects.toMatchObject({ code: 'TIMELAPSE_STAGING_LIMIT' });
});

test.each([space(2149999), space(-1), space(30000000), { ...space(), bsize: 0 },
  { ...space(), blocks: -1 }, { ...space(), bavail: NaN }, { ...space(), bsize: Number.MAX_SAFE_INTEGER }])(
  'invalid/insufficient statfs fails closed before creating output: %j', stat => {
    const mkdtempSync = jest.fn(fs.mkdtempSync);
    return expect(budget({}, { statfsSync: () => stat, mkdtempSync }).stageFrames([frame]))
      .rejects.toMatchObject({ code: 'TIMELAPSE_STAGING_SPACE' }).then(() => {
        expect(mkdtempSync).not.toHaveBeenCalled();
      });
  });

test('exact free-space boundary accepted; falling space during copying aborts and releases', async () => {
  const statfsSync = jest.fn(() => space(2150000));
  const staging = budget({}, { statfsSync });
  (await staging.stageFrames([frame])).cleanup();
  statfsSync.mockReturnValueOnce(space(2150000)).mockReturnValueOnce(space(2150000))
    .mockReturnValueOnce(space(2149999));
  await expect(staging.stageFrames([frame])).rejects.toMatchObject({ code: 'TIMELAPSE_STAGING_SPACE' });
  expect(fs.readdirSync(stagingRoot)).toEqual([]);
  (await staging.stageFrames([frame])).cleanup();
});

test('statfs unavailable, ENOSPC, EDQUOT and directory creation failure are controlled and release admission', async () => {
  await expect(budget({}, { statfsSync: () => { throw new Error('/private'); } }).stageFrames([frame]))
    .rejects.toMatchObject({ code: 'TIMELAPSE_STAGING_SPACE' });
  for (const code of ['ENOSPC', 'EDQUOT']) {
    const staging = budget({}, { mkdtempSync: jest.fn().mockImplementationOnce(() => { throw Object.assign(new Error('/private'), { code }); }).mockImplementation(fs.mkdtempSync) });
    await expect(staging.stageFrames([frame])).rejects.toMatchObject({ code: 'TIMELAPSE_STAGING_SPACE' });
    (await staging.stageFrames([frame])).cleanup();
  }
});

test('cleanup failure holds reservation, supplies retry handle, and cannot silently admit more bytes', async () => {
  const rmSync = jest.fn().mockImplementationOnce(() => { throw new Error('cannot remove'); }).mockImplementation(fs.rmSync);
  const staging = budget({ maxStagingBytes: 150000 }, { rmSync });
  const result = await staging.stageFrames([frame]);
  expect(() => result.cleanup()).toThrow(expect.objectContaining({ code: 'TIMELAPSE_STAGING_SPACE', cleanup: result.cleanup }));
  await expect(staging.stageFrames([frame])).rejects.toMatchObject({ code: 'TIMELAPSE_STAGING_LIMIT' });
  result.cleanup();
  (await staging.stageFrames([frame])).cleanup();
});

test('failed copy with failed cleanup exposes a retry handle and preserves the charge', async () => {
  const staging = budget({ maxStagingBytes: 150000 }, {
    writeSync: () => { throw new Error('write'); },
    rmSync: jest.fn().mockImplementationOnce(() => { throw new Error('remove'); }).mockImplementation(fs.rmSync)
  });
  let error;
  try { await staging.stageFrames([frame]); } catch (caught) { error = caught; }
  expect(error.code).toBe('TIMELAPSE_STAGING_SPACE');
  await expect(staging.stageFrames([frame])).rejects.toMatchObject({ code: 'TIMELAPSE_STAGING_LIMIT' });
  error.cleanup();
  expect(fs.readdirSync(stagingRoot)).toEqual([]);
});

test('aggregate reservations also protect free space across jobs below the byte cap', async () => {
  const staging = budget({}, { statfsSync: () => space(2299999) });
  const first = staging.stageFrames([frame]);
  await expect(staging.stageFrames([frame])).rejects.toMatchObject({ code: 'TIMELAPSE_STAGING_SPACE' });
  const result = await first;
  result.cleanup();
  (await staging.stageFrames([frame])).cleanup();
});

test('cancellation releases budget after removing its partial copy', async () => {
  const staging = budget({ maxStagingBytes: 150000 });
  const controller = new AbortController();
  const first = staging.stageFrames([frame], { signal: controller.signal });
  controller.abort();
  await expect(first).rejects.toThrow('aborted');
  (await staging.stageFrames([frame])).cleanup();
  expect(fs.readdirSync(stagingRoot)).toEqual([]);
});

test('a growing source cannot expand its reserved copy size between open and copy', async () => {
  const staging = budget({}, { openSync: (file, ...args) => {
    const fd = fs.openSync(file, ...args);
    if (file.startsWith(stagingRoot)) fs.appendFileSync(source, 'growth');
    return fd;
  } });
  await expect(staging.stageFrames([frame])).rejects.toThrow('source frame changed');
  expect(fs.readdirSync(stagingRoot)).toEqual([]);
});

test('default headroom retains at least 1 GiB even on a small filesystem', async () => {
  const staging = createTimelapseFrameStaging({ fs: { ...fs, statfsSync: () => space(1024 ** 3, 2 * 1024 ** 3) }, path, stagingRoot });
  await expect(staging.stageFrames([frame])).rejects.toMatchObject({ code: 'TIMELAPSE_STAGING_SPACE' });
  expect(fs.readdirSync(stagingRoot)).toEqual([]);
});

test('stageFrames additive return structure includes photos, cleanup, directory, and reserveDerivedBytes', async () => {
  const result = await stager().stageFrames([frame]);
  expect(result).toEqual({
    photos: expect.any(Array),
    cleanup: expect.any(Function),
    directory: expect.any(String),
    reserveDerivedBytes: expect.any(Function)
  });
  expect(result.photos).toHaveLength(1);
  expect(result.directory).toBe(path.dirname(result.photos[0]));
  result.cleanup();
  expect(fs.readdirSync(stagingRoot)).toEqual([]);
});
