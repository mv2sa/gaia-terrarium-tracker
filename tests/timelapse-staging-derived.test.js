'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const { createTimelapseFrameStaging, frameStatIdentity } = require('../lib/timelapse-frame-staging');
const { spaciousStatfs } = require('./helpers/timelapse-test-space');

let root, source, stagingRoot, frame;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'derived-test-'));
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

afterEach(() => {
  try { fs.rmSync(root, { recursive: true, force: true }); } catch (_) {}
});

const space = (available = 10000000, total = 20000000) => ({ bsize: 1, bavail: available, blocks: total });

function createStager(options = {}, impl = {}) {
  return createTimelapseFrameStaging({
    fs: { ...fs, statfsSync: spaciousStatfs, ...impl },
    path,
    stagingRoot,
    ...options
  });
}

describe('Timelapse staging derived leases', () => {
  test('stageFrames extends result with directory and reserveDerivedBytes', async () => {
    const stager = createStager();
    const result = await stager.stageFrames([frame]);
    expect(result).toHaveProperty('photos');
    expect(result).toHaveProperty('cleanup');
    expect(result).toHaveProperty('directory');
    expect(result).toHaveProperty('reserveDerivedBytes');
    expect(typeof result.directory).toBe('string');
    expect(typeof result.reserveDerivedBytes).toBe('function');
    expect(fs.statSync(result.directory).mode & 0o777).toBe(0o700);
    expect(path.dirname(result.photos[0])).toBe(result.directory);
    result.cleanup();
  });

  test('reserveDerivedBytes allocates an exclusive 0700 subdirectory with derived- prefix', async () => {
    const stager = createStager();
    const result = await stager.stageFrames([frame]);
    const derived = result.reserveDerivedBytes(50000);
    expect(derived).toMatchObject({ bytes: 50000 });
    expect(typeof derived.assertSpace).toBe('function');
    expect(typeof derived.cleanup).toBe('function');
    expect(path.dirname(derived.directory)).toBe(result.directory);
    expect(path.basename(derived.directory).startsWith('derived-')).toBe(true);
    const dStat = fs.lstatSync(derived.directory);
    expect(dStat.isDirectory()).toBe(true);
    expect(dStat.isSymbolicLink()).toBe(false);
    expect(dStat.mode & 0o777).toBe(0o700);
    derived.cleanup();
    result.cleanup();
    expect(fs.readdirSync(stagingRoot)).toEqual([]);
  });

  test('reservation arithmetic: original + derived shared total <= maxStagingBytes', async () => {
    const stager = createStager({ maxStagingBytes: 300000 });
    const result = await stager.stageFrames([frame]); // 150,000
    const derived = result.reserveDerivedBytes(150000);
    expect(() => result.reserveDerivedBytes(1)).toThrow(expect.objectContaining({ code: 'TIMELAPSE_STAGING_LIMIT' }));
    derived.cleanup();
    const derived2 = result.reserveDerivedBytes(150000);
    derived2.cleanup();
    result.cleanup();
  });

  test('multiple derived leases cumulatively charge budget and can be cleaned up individually', async () => {
    const stager = createStager({ maxStagingBytes: 400000 });
    const result = await stager.stageFrames([frame]); // 150,000
    const d1 = result.reserveDerivedBytes(100000);
    const d2 = result.reserveDerivedBytes(100000);
    expect(() => result.reserveDerivedBytes(50001)).toThrow(expect.objectContaining({ code: 'TIMELAPSE_STAGING_LIMIT' }));
    const d3 = result.reserveDerivedBytes(50000);
    expect(() => result.reserveDerivedBytes(1)).toThrow(expect.objectContaining({ code: 'TIMELAPSE_STAGING_LIMIT' }));
    d1.cleanup();
    const d4 = result.reserveDerivedBytes(100000);
    d2.cleanup();
    d3.cleanup();
    d4.cleanup();
    result.cleanup();
  });

  test('shared factory counter across multiple stageFrames leases and derived leases', async () => {
    const stager = createStager({ maxStagingBytes: 500000 });
    const r1 = await stager.stageFrames([frame]); // 150,000
    const d1 = r1.reserveDerivedBytes(100000); // 250,000
    const r2 = await stager.stageFrames([frame]); // 400,000
    const d2 = r2.reserveDerivedBytes(100000); // 500,000
    expect(() => r1.reserveDerivedBytes(1)).toThrow(expect.objectContaining({ code: 'TIMELAPSE_STAGING_LIMIT' }));
    expect(() => r2.reserveDerivedBytes(1)).toThrow(expect.objectContaining({ code: 'TIMELAPSE_STAGING_LIMIT' }));
    r1.cleanup(); // frees 250,000
    const d3 = r2.reserveDerivedBytes(250000);
    d2.cleanup();
    d3.cleanup();
    r2.cleanup();
  });

  test.each([
    0, -1, -50000, NaN, Infinity, -Infinity, 1.5, '10000', null, undefined, {}, Number.MAX_SAFE_INTEGER
  ])('reserveDerivedBytes rejects invalid bytes %j with TIMELAPSE_STAGING_LIMIT', async invalidBytes => {
    const stager = createStager({ maxStagingBytes: 500000 });
    const result = await stager.stageFrames([frame]);
    expect(() => result.reserveDerivedBytes(invalidBytes)).toThrow(expect.objectContaining({ code: 'TIMELAPSE_STAGING_LIMIT' }));
    result.cleanup();
  });

  test('ENOSPC reserve rule denial without output directory', async () => {
    const statfsSync = jest.fn(() => space(5000000));
    const stager = createStager({ reserveBytes: 1000000, reserveFraction: 0.1 }, { statfsSync });
    const result = await stager.stageFrames([frame]);
    statfsSync.mockReturnValue(space(1000000));
    expect(() => result.reserveDerivedBytes(50000)).toThrow(expect.objectContaining({ code: 'TIMELAPSE_STAGING_SPACE' }));
    const entries = fs.readdirSync(result.directory);
    expect(entries.every(e => e.endsWith('.jpg'))).toBe(true);
    statfsSync.mockReturnValue(space(5000000));
    const derived = result.reserveDerivedBytes(50000);
    derived.cleanup();
    result.cleanup();
  });

  test('derived directory creation mkdtemp failure rolls back charge', async () => {
    let callCount = 0;
    const mkdtempSync = jest.fn(prefix => {
      callCount++;
      if (callCount === 2) throw Object.assign(new Error('no space on device'), { code: 'ENOSPC' });
      return fs.mkdtempSync(prefix);
    });
    const stager = createStager({ maxStagingBytes: 300000 }, { mkdtempSync });
    const result = await stager.stageFrames([frame]);
    expect(() => result.reserveDerivedBytes(100000)).toThrow(expect.objectContaining({ code: 'TIMELAPSE_STAGING_SPACE' }));
    const derived = result.reserveDerivedBytes(150000);
    derived.cleanup();
    result.cleanup();
  });

  test('derived directory creation mkdtemp EDQUOT rolls back charge', async () => {
    let callCount = 0;
    const mkdtempSync = jest.fn(prefix => {
      callCount++;
      if (callCount === 2) throw Object.assign(new Error('quota exceeded'), { code: 'EDQUOT' });
      return fs.mkdtempSync(prefix);
    });
    const stager = createStager({ maxStagingBytes: 300000 }, { mkdtempSync });
    const result = await stager.stageFrames([frame]);
    expect(() => result.reserveDerivedBytes(100000)).toThrow(expect.objectContaining({ code: 'TIMELAPSE_STAGING_SPACE' }));
    const derived = result.reserveDerivedBytes(150000);
    derived.cleanup();
    result.cleanup();
  });

  test('derived directory creation chmod failure cleans up dir and rolls back charge', async () => {
    let chmodFailed = false;
    const chmodSync = jest.fn((target, mode) => {
      if (typeof target === 'string' && path.basename(target).startsWith('derived-') && !chmodFailed) {
        chmodFailed = true;
        throw new Error('chmod derived failed');
      }
      return fs.chmodSync(target, mode);
    });
    const stager = createStager({ maxStagingBytes: 300000 }, { chmodSync });
    const result = await stager.stageFrames([frame]);
    expect(() => result.reserveDerivedBytes(100000)).toThrow('chmod derived failed');
    const entries = fs.readdirSync(result.directory);
    expect(entries.every(e => !path.basename(e).startsWith('derived-'))).toBe(true);
    const derived = result.reserveDerivedBytes(150000);
    derived.cleanup();
    result.cleanup();
  });

  test('derived directory chmod failure with rmSync failure retains charge and returns retry cleanup', async () => {
    let chmodFailed = false;
    const chmodSync = jest.fn((target, mode) => {
      if (typeof target === 'string' && path.basename(target).startsWith('derived-') && !chmodFailed) {
        chmodFailed = true;
        throw new Error('chmod derived failed');
      }
      return fs.chmodSync(target, mode);
    });
    let rmDerivedCalled = false;
    const rmSync = jest.fn((target, opts) => {
      if (typeof target === 'string' && path.basename(target).startsWith('derived-') && !rmDerivedCalled) {
        rmDerivedCalled = true;
        throw new Error('rm derived failed');
      }
      return fs.rmSync(target, opts);
    });
    const stager = createStager({ maxStagingBytes: 300000 }, { chmodSync, rmSync });
    const result = await stager.stageFrames([frame]);
    let error;
    try { result.reserveDerivedBytes(100000); } catch (err) { error = err; }
    expect(error).toBeDefined();
    expect(error.code).toBe('TIMELAPSE_STAGING_SPACE');
    expect(typeof error.cleanup).toBe('function');
    expect(() => result.reserveDerivedBytes(100000)).toThrow(expect.objectContaining({ code: 'TIMELAPSE_STAGING_LIMIT' }));
    error.cleanup();
    const derived = result.reserveDerivedBytes(150000);
    derived.cleanup();
    result.cleanup();
  });

  test('derived lease cleanup rmSync failure retains charge and returns retry handle', async () => {
    let failRm = true;
    const rmSync = jest.fn((target, opts) => {
      if (typeof target === 'string' && path.basename(target).startsWith('derived-') && failRm) {
        failRm = false;
        throw new Error('cannot rm derived');
      }
      return fs.rmSync(target, opts);
    });
    const stager = createStager({ maxStagingBytes: 300000 }, { rmSync });
    const result = await stager.stageFrames([frame]);
    const derived = result.reserveDerivedBytes(100000);
    expect(() => derived.cleanup()).toThrow(expect.objectContaining({ code: 'TIMELAPSE_STAGING_SPACE', cleanup: derived.cleanup }));
    expect(() => result.reserveDerivedBytes(100000)).toThrow(expect.objectContaining({ code: 'TIMELAPSE_STAGING_LIMIT' }));
    derived.cleanup();
    const d2 = result.reserveDerivedBytes(150000);
    d2.cleanup();
    result.cleanup();
  });

  test('root cleanup releases original and still-live derived bytes without double counting', async () => {
    const stager = createStager({ maxStagingBytes: 400000 });
    const result = await stager.stageFrames([frame]); // 150,000
    const d1 = result.reserveDerivedBytes(100000);
    const d2 = result.reserveDerivedBytes(100000);
    d1.cleanup();
    result.cleanup();
    expect(fs.readdirSync(stagingRoot)).toEqual([]);
    d2.cleanup();
    result.cleanup();
    const r2 = await stager.stageFrames([frame]);
    const d3 = r2.reserveDerivedBytes(250000);
    d3.cleanup();
    r2.cleanup();
  });

  test('root cleanup failure holds both original and child charges and supplies retry handle', async () => {
    let failRootRm = true;
    const rmSync = jest.fn((target, opts) => {
      if (target === result.directory && failRootRm) {
        failRootRm = false;
        throw new Error('cannot remove root');
      }
      return fs.rmSync(target, opts);
    });
    const stager = createStager({ maxStagingBytes: 400000 }, { rmSync });
    const result = await stager.stageFrames([frame]);
    const d1 = result.reserveDerivedBytes(200000);
    expect(d1).toBeDefined();
    expect(() => result.cleanup()).toThrow(expect.objectContaining({ code: 'TIMELAPSE_STAGING_SPACE', cleanup: result.cleanup }));
    expect(() => result.reserveDerivedBytes(100000)).toThrow(expect.objectContaining({ code: 'TIMELAPSE_STAGING_LIMIT' }));
    result.cleanup();
    expect(fs.readdirSync(stagingRoot)).toEqual([]);
    const r2 = await stager.stageFrames([frame]);
    r2.cleanup();
  });

  test('post-release deny: cannot reserve derived bytes after root cleanup', async () => {
    const stager = createStager();
    const result = await stager.stageFrames([frame]);
    result.cleanup();
    expect(() => result.reserveDerivedBytes(10000)).toThrow(expect.objectContaining({ code: 'TIMELAPSE_STAGING_ISOLATION' }));
  });

  test('same inode lease guard: root replacement, symlink, deletion, chmod, or foreign UID denied', async () => {
    // 1. Root deleted before reserveDerivedBytes
    const s1 = createStager();
    const r1 = await s1.stageFrames([frame]);
    fs.rmSync(r1.directory, { recursive: true, force: true });
    expect(() => r1.reserveDerivedBytes(1000)).toThrow(expect.objectContaining({ code: 'TIMELAPSE_STAGING_ISOLATION' }));

    // 2. Root replaced with symlink
    const s2 = createStager();
    const r2 = await s2.stageFrames([frame]);
    fs.rmSync(r2.directory, { recursive: true, force: true });
    fs.symlinkSync(root, r2.directory);
    expect(() => r2.reserveDerivedBytes(1000)).toThrow(expect.objectContaining({ code: 'TIMELAPSE_STAGING_ISOLATION' }));
    fs.unlinkSync(r2.directory);

    // 3. Root replaced with another directory (new inode)
    const s3 = createStager();
    const r3 = await s3.stageFrames([frame]);
    fs.rmSync(r3.directory, { recursive: true, force: true });
    fs.mkdirSync(r3.directory);
    expect(() => r3.reserveDerivedBytes(1000)).toThrow(expect.objectContaining({ code: 'TIMELAPSE_STAGING_ISOLATION' }));
    fs.rmSync(r3.directory, { recursive: true });

    // 4. Root replaced with regular file
    const s4 = createStager();
    const r4 = await s4.stageFrames([frame]);
    fs.rmSync(r4.directory, { recursive: true, force: true });
    fs.writeFileSync(r4.directory, 'file');
    expect(() => r4.reserveDerivedBytes(1000)).toThrow(expect.objectContaining({ code: 'TIMELAPSE_STAGING_ISOLATION' }));
    fs.unlinkSync(r4.directory);

    // 5. Root chmoded to 0777
    const s5 = createStager();
    const r5 = await s5.stageFrames([frame]);
    fs.chmodSync(r5.directory, 0o777);
    expect(() => r5.reserveDerivedBytes(1000)).toThrow(expect.objectContaining({ code: 'TIMELAPSE_STAGING_ISOLATION' }));
    r5.cleanup();

    // 6. Root dev mismatch
    let hookDev = false;
    let r6Dir;
    const lstatSyncMockDev = jest.fn(target => {
      const stat = fs.lstatSync(target);
      if (hookDev && target === r6Dir) {
        const fake = Object.create(stat);
        fake.dev = stat.dev + 999;
        return fake;
      }
      return stat;
    });
    const s6 = createStager({}, { lstatSync: lstatSyncMockDev });
    const r6 = await s6.stageFrames([frame]);
    r6Dir = r6.directory;
    hookDev = true;
    expect(() => r6.reserveDerivedBytes(1000)).toThrow(expect.objectContaining({ code: 'TIMELAPSE_STAGING_ISOLATION' }));
    r6.cleanup();

    // 7. Root ino mismatch
    let hookIno = false;
    let r7Dir;
    const lstatSyncMockIno = jest.fn(target => {
      const stat = fs.lstatSync(target);
      if (hookIno && target === r7Dir) {
        const fake = Object.create(stat);
        fake.ino = stat.ino + 999;
        return fake;
      }
      return stat;
    });
    const s7 = createStager({}, { lstatSync: lstatSyncMockIno });
    const r7 = await s7.stageFrames([frame]);
    r7Dir = r7.directory;
    hookIno = true;
    expect(() => r7.reserveDerivedBytes(1000)).toThrow(expect.objectContaining({ code: 'TIMELAPSE_STAGING_ISOLATION' }));
    r7.cleanup();
  });

  test('foreign UID injection via getuid and currentUid options', async () => {
    const s1 = createStager({ getuid: () => 99999 });
    await expect(s1.stageFrames([frame])).rejects.toMatchObject({ code: 'TIMELAPSE_STAGING_ISOLATION' });
    const s2 = createStager({ getuid: 99999 });
    await expect(s2.stageFrames([frame])).rejects.toMatchObject({ code: 'TIMELAPSE_STAGING_ISOLATION' });
    const s3 = createStager({ currentUid: 99999 });
    await expect(s3.stageFrames([frame])).rejects.toMatchObject({ code: 'TIMELAPSE_STAGING_ISOLATION' });

    const realUid = process.getuid();
    const s4 = createStager({ getuid: () => realUid });
    (await s4.stageFrames([frame])).cleanup();
    const s5 = createStager({ getuid: realUid });
    (await s5.stageFrames([frame])).cleanup();
    const s6 = createStager({ currentUid: realUid });
    (await s6.stageFrames([frame])).cleanup();

    const origGetuid = process.getuid;
    try {
      delete process.getuid;
      const s7 = createStager();
      (await s7.stageFrames([frame])).cleanup();
    } finally {
      process.getuid = origGetuid;
    }
  });

  test('assertSpace on derived lease: space checks, guard checks, and lifecycle', async () => {
    const statfsSync = jest.fn(() => space(5000000));
    const stager = createStager({ reserveBytes: 1000000, reserveFraction: 0.1 }, { statfsSync });
    const result = await stager.stageFrames([frame]);
    const derived = result.reserveDerivedBytes(50000);

    expect(() => derived.assertSpace()).not.toThrow();
    expect(() => derived.assertSpace(1000)).not.toThrow();
    expect(() => derived.assertSpace(-1)).toThrow(expect.objectContaining({ code: 'TIMELAPSE_STAGING_LIMIT' }));
    expect(() => derived.assertSpace(NaN)).toThrow(expect.objectContaining({ code: 'TIMELAPSE_STAGING_LIMIT' }));

    statfsSync.mockReturnValue(space(1000000));
    expect(() => derived.assertSpace()).toThrow(expect.objectContaining({ code: 'TIMELAPSE_STAGING_SPACE' }));

    statfsSync.mockReturnValue(space(5000000));
    fs.rmSync(derived.directory, { recursive: true, force: true });
    expect(() => derived.assertSpace()).toThrow(expect.objectContaining({ code: 'TIMELAPSE_STAGING_ISOLATION' }));

    derived.cleanup();
    expect(() => derived.assertSpace()).toThrow(expect.objectContaining({ code: 'TIMELAPSE_STAGING_ISOLATION' }));
    result.cleanup();
  });

  test('assertSpace rejects replaced or symlinked derived directory', async () => {
    const stager = createStager();
    const result = await stager.stageFrames([frame]);
    const derived = result.reserveDerivedBytes(50000);

    fs.rmSync(derived.directory, { recursive: true, force: true });
    fs.symlinkSync(root, derived.directory);
    expect(() => derived.assertSpace()).toThrow(expect.objectContaining({ code: 'TIMELAPSE_STAGING_ISOLATION' }));
    fs.unlinkSync(derived.directory);

    fs.mkdirSync(derived.directory);
    expect(() => derived.assertSpace()).toThrow(expect.objectContaining({ code: 'TIMELAPSE_STAGING_ISOLATION' }));
    fs.rmSync(derived.directory, { recursive: true });

    fs.writeFileSync(derived.directory, 'file');
    expect(() => derived.assertSpace()).toThrow(expect.objectContaining({ code: 'TIMELAPSE_STAGING_ISOLATION' }));
    fs.unlinkSync(derived.directory);

    result.cleanup();
  });

  test('assertSpace rejects root replacement while derived lease is active', async () => {
    const stager = createStager();
    const result = await stager.stageFrames([frame]);
    const derived = result.reserveDerivedBytes(50000);
    fs.rmSync(result.directory, { recursive: true, force: true });
    expect(() => derived.assertSpace()).toThrow(expect.objectContaining({ code: 'TIMELAPSE_STAGING_ISOLATION' }));
  });

  test('assertSpace rejects derived directory dev or ino or mode or uid mismatch', async () => {
    let hook = 'none';
    let derivedPath;
    const lstatSync = jest.fn(target => {
      const stat = fs.lstatSync(target);
      if (target === derivedPath) {
        if (hook === 'dev') { const fake = Object.create(stat); fake.dev = stat.dev + 999; return fake; }
        if (hook === 'ino') { const fake = Object.create(stat); fake.ino = stat.ino + 999; return fake; }
        if (hook === 'mode') { const fake = Object.create(stat); fake.mode = 0o777; return fake; }
        if (hook === 'uid') { const fake = Object.create(stat); fake.uid = stat.uid + 999; return fake; }
      }
      return stat;
    });

    const stager = createStager({}, { lstatSync });
    const result = await stager.stageFrames([frame]);
    const derived = result.reserveDerivedBytes(50000);
    derivedPath = derived.directory;

    hook = 'dev';
    expect(() => derived.assertSpace()).toThrow(expect.objectContaining({ code: 'TIMELAPSE_STAGING_ISOLATION' }));
    hook = 'ino';
    expect(() => derived.assertSpace()).toThrow(expect.objectContaining({ code: 'TIMELAPSE_STAGING_ISOLATION' }));
    hook = 'mode';
    expect(() => derived.assertSpace()).toThrow(expect.objectContaining({ code: 'TIMELAPSE_STAGING_ISOLATION' }));
    hook = 'uid';
    expect(() => derived.assertSpace()).toThrow(expect.objectContaining({ code: 'TIMELAPSE_STAGING_ISOLATION' }));

    hook = 'none';
    derived.cleanup();
    result.cleanup();
  });

  test('validateScratch and isolation branches coverage', async () => {
    expect(() => createTimelapseFrameStaging({ fs, path, stagingRoot: 123 }).createScratchDirectory())
      .toThrow(expect.objectContaining({ code: 'TIMELAPSE_STAGING_ISOLATION' }));
    expect(() => createTimelapseFrameStaging({ fs, path, stagingRoot: 'relative/path' }).createScratchDirectory())
      .toThrow(expect.objectContaining({ code: 'TIMELAPSE_STAGING_ISOLATION' }));
    expect(() => createTimelapseFrameStaging({ fs, path, stagingRoot, forbiddenRoots: 'not-array' }).createScratchDirectory())
      .toThrow(expect.objectContaining({ code: 'TIMELAPSE_STAGING_ISOLATION' }));

    const filePath = path.join(root, 'a-file');
    fs.writeFileSync(filePath, 'hello');
    expect(() => createTimelapseFrameStaging({ fs, path, stagingRoot: filePath }).createScratchDirectory())
      .toThrow(expect.objectContaining({ code: 'TIMELAPSE_STAGING_ISOLATION' }));

    expect(() => createTimelapseFrameStaging({ fs, path, stagingRoot, forbiddenRoots: [123] }).createScratchDirectory())
      .toThrow(expect.objectContaining({ code: 'TIMELAPSE_STAGING_ISOLATION' }));
    expect(() => createTimelapseFrameStaging({ fs, path, stagingRoot, forbiddenRoots: ['relative/path'] }).createScratchDirectory())
      .toThrow(expect.objectContaining({ code: 'TIMELAPSE_STAGING_ISOLATION' }));
    expect(() => createTimelapseFrameStaging({ fs, path, stagingRoot, forbiddenRoots: [stagingRoot] }).createScratchDirectory())
      .toThrow(expect.objectContaining({ code: 'TIMELAPSE_STAGING_ISOLATION' }));

    const nonExistent = path.join(root, 'non-existent-sub');
    const service = createTimelapseFrameStaging({ fs: { ...fs, statfsSync: spaciousStatfs }, path, stagingRoot, forbiddenRoots: [nonExistent] });
    const dir = service.createScratchDirectory();
    fs.rmSync(dir, { recursive: true });

    const brokenFs = {
      ...fs,
      realpathSync: filename => {
        if (filename.includes('forbidden-err')) {
          const err = new Error('permission denied');
          err.code = 'EACCES';
          throw err;
        }
        return fs.realpathSync(filename);
      }
    };
    expect(() => createTimelapseFrameStaging({ fs: brokenFs, path, stagingRoot, forbiddenRoots: [path.join(root, 'forbidden-err')] }).createScratchDirectory())
      .toThrow(expect.objectContaining({ code: 'TIMELAPSE_STAGING_ISOLATION' }));

    const rootFailFs = {
      ...fs,
      realpathSync: filename => {
        if (filename === stagingRoot) return stagingRoot;
        const err = new Error('not found');
        err.code = 'ENOENT';
        throw err;
      }
    };
    expect(() => createTimelapseFrameStaging({ fs: rootFailFs, path, stagingRoot, forbiddenRoots: ['/foo'] }).createScratchDirectory())
      .toThrow(expect.objectContaining({ code: 'TIMELAPSE_STAGING_ISOLATION' }));

    const collisionRoot = path.join(stagingRoot, 'timelapse-frames-test');
    expect(() => createTimelapseFrameStaging({ fs, path, stagingRoot, forbiddenRoots: [collisionRoot] }).createScratchDirectory())
      .toThrow(expect.objectContaining({ code: 'TIMELAPSE_STAGING_ISOLATION' }));

    const collisionStager = createTimelapseFrameStaging({
      fs: { ...fs, statfsSync: spaciousStatfs },
      path,
      stagingRoot,
      forbiddenRoots: [collisionRoot]
    });
    await expect(collisionStager.stageFrames([frame])).rejects.toMatchObject({ code: 'TIMELAPSE_STAGING_ISOLATION' });
  });

  test('stageFrames EDQUOT failure wraps to TIMELAPSE_STAGING_SPACE', async () => {
    const mkdtempSync = jest.fn(() => {
      throw Object.assign(new Error('quota exceeded'), { code: 'EDQUOT' });
    });
    const stager = createStager({}, { mkdtempSync });
    await expect(stager.stageFrames([frame])).rejects.toMatchObject({ code: 'TIMELAPSE_STAGING_SPACE' });
  });

  test('stageFrames initial directory verification failure cleans up and throws TIMELAPSE_STAGING_ISOLATION', async () => {
    let hookedSymlink = false;
    const lstatSync1 = jest.fn(target => {
      const stat = fs.lstatSync(target);
      if (!hookedSymlink) {
        hookedSymlink = true;
        const fake = Object.create(stat);
        fake.isSymbolicLink = () => true;
        return fake;
      }
      return stat;
    });
    const s1 = createStager({}, { lstatSync: lstatSync1 });
    await expect(s1.stageFrames([frame])).rejects.toMatchObject({ code: 'TIMELAPSE_STAGING_ISOLATION' });
    expect(fs.readdirSync(stagingRoot)).toEqual([]);

    let hookedDir = false;
    const lstatSync2 = jest.fn(target => {
      const stat = fs.lstatSync(target);
      if (!hookedDir) {
        hookedDir = true;
        const fake = Object.create(stat);
        fake.isDirectory = () => false;
        return fake;
      }
      return stat;
    });
    const s2 = createStager({}, { lstatSync: lstatSync2 });
    await expect(s2.stageFrames([frame])).rejects.toMatchObject({ code: 'TIMELAPSE_STAGING_ISOLATION' });
    expect(fs.readdirSync(stagingRoot)).toEqual([]);

    let hookedMode = false;
    const lstatSync3 = jest.fn(target => {
      const stat = fs.lstatSync(target);
      if (!hookedMode) {
        hookedMode = true;
        const fake = Object.create(stat);
        fake.mode = 0o777;
        return fake;
      }
      return stat;
    });
    const s3 = createStager({}, { lstatSync: lstatSync3 });
    await expect(s3.stageFrames([frame])).rejects.toMatchObject({ code: 'TIMELAPSE_STAGING_ISOLATION' });
    expect(fs.readdirSync(stagingRoot)).toEqual([]);
  });

  test('derived directory post-mkdir verification failure cleans up and rolls back charge', async () => {
    let hookDerived = false;
    const lstatSync = jest.fn(target => {
      const stat = fs.lstatSync(target);
      if (hookDerived && typeof target === 'string' && path.basename(target).startsWith('derived-')) {
        const fake = Object.create(stat);
        fake.isSymbolicLink = () => true;
        return fake;
      }
      return stat;
    });
    const stager = createStager({ maxStagingBytes: 300000 }, { lstatSync });
    const result = await stager.stageFrames([frame]);
    hookDerived = true;
    expect(() => result.reserveDerivedBytes(100000)).toThrow(expect.objectContaining({ code: 'TIMELAPSE_STAGING_ISOLATION' }));
    hookDerived = false;
    const d = result.reserveDerivedBytes(150000);
    d.cleanup();
    result.cleanup();
  });
});
