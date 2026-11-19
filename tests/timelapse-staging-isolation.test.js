'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const { createTimelapseFrameStaging } = require('../lib/timelapse-frame-staging');
const { spaciousStatfs } = require('./helpers/timelapse-test-space');

let root;
beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'scratch-isolation-')); });
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));
function staging(stagingRoot, forbiddenRoots, overrides = {}) {
  const mkdtempSync = jest.fn(fs.mkdtempSync);
  const service = createTimelapseFrameStaging({ fs: { ...fs, statfsSync: spaciousStatfs, mkdtempSync, ...overrides }, path, stagingRoot, forbiddenRoots });
  return { ...service, mkdtempSync };
}

test.each(['notes', 'notes/enclosure/photos', 'ftp', 'public', 'protected-profile', 'backup-export', 'backup-restore'])(
  'rejects direct and symlink scratch inside %s before allocation', async name => {
    const store = path.join(root, name); fs.mkdirSync(store, { recursive: true });
    const scratch = path.join(store, 'scratch'); fs.mkdirSync(scratch);
    const alias = path.join(root, 'alias'); fs.symlinkSync(scratch, alias);
    for (const candidate of [store, scratch, alias]) {
      const service = staging(candidate, [store]);
      await expect(service.stageFrames([])).rejects.toMatchObject({ code: 'TIMELAPSE_STAGING_ISOLATION' });
      expect(() => service.createScratchDirectory()).toThrow('scratch storage');
      expect(service.mkdtempSync).not.toHaveBeenCalled();
    }
  });

test('resolves protected symlink aliases and nonexistent protected descendants without writing them', () => {
  const actual = path.join(root, 'actual'); fs.mkdirSync(actual);
  const alias = path.join(root, 'alias'); fs.symlinkSync(actual, alias);
  expect(() => staging(actual, [alias]).createScratchDirectory()).toThrow('scratch storage');
  const service = staging(root, [path.join(alias, 'future', 'notes')]);
  const allocated = service.createScratchDirectory();
  expect(path.dirname(allocated)).toBe(root);
  expect(fs.existsSync(path.join(actual, 'future'))).toBe(false);
  fs.rmSync(allocated, { recursive: true });
});

test('shared scratch parent permits data siblings but rejects future stores in job namespace', async () => {
  const notes = path.join(root, 'notes'); fs.mkdirSync(notes);
  const service = staging(root, [notes, path.join(root, 'backup', 'future')]);
  const copy = await service.stageFrames([]);
  const concat = service.createScratchDirectory();
  expect(path.dirname(concat)).toBe(root);
  expect(fs.statSync(concat).mode & 0o777).toBe(0o700);
  copy.cleanup(); fs.rmSync(concat, { recursive: true });
  const unsafe = staging(root, [path.join(root, 'timelapse-frames-future', 'notes')]);
  expect(() => unsafe.createScratchDirectory()).toThrow('scratch storage');
  expect(unsafe.mkdtempSync).not.toHaveBeenCalled();
});

test.each([undefined, '', 'relative'])('invalid scratch %j fails closed without allocation', value => {
  const service = staging(value, []);
  expect(() => service.createScratchDirectory()).toThrow('scratch storage');
  expect(service.mkdtempSync).not.toHaveBeenCalled();
});

test('nonexistent scratch, regular-file scratch and unreadable realpath fail closed', () => {
  const file = path.join(root, 'file'); fs.writeFileSync(file, 'not directory');
  for (const candidate of [file, path.join(root, 'missing')]) {
    const service = staging(candidate, []);
    expect(() => service.createScratchDirectory()).toThrow('scratch storage');
    expect(service.mkdtempSync).not.toHaveBeenCalled();
  }
  const service = staging(root, [], { realpathSync: () => { throw new Error('private'); } });
  expect(() => service.createScratchDirectory()).toThrow('scratch storage');
  expect(service.mkdtempSync).not.toHaveBeenCalled();
});

test.each([null, ['relative'], [undefined]])('invalid authoritative roots %j fail closed', roots => {
  expect(() => staging(root, roots).createScratchDirectory()).toThrow('scratch storage');
});

test('unavailable protected root resolution, including root ancestor, fails closed', () => {
  for (const code of ['EACCES', 'ENOENT']) {
    const service = staging(root, ['/unavailable'], { realpathSync: filename => {
      if (filename === root) return root;
      throw Object.assign(new Error('private'), { code });
    } });
    expect(() => service.createScratchDirectory()).toThrow('scratch storage');
    expect(service.mkdtempSync).not.toHaveBeenCalled();
  }
});

test('every allocation revalidates scratch alias and does not silently relocate', () => {
  const safe = path.join(root, 'safe'), notes = path.join(root, 'notes'), alias = path.join(root, 'alias');
  fs.mkdirSync(safe); fs.mkdirSync(notes); fs.symlinkSync(safe, alias);
  const service = staging(alias, [notes]);
  const first = service.createScratchDirectory();
  expect(path.dirname(first)).toBe(safe);
  fs.unlinkSync(alias); fs.symlinkSync(notes, alias);
  expect(() => service.createScratchDirectory()).toThrow('scratch storage');
  expect(service.mkdtempSync).toHaveBeenCalledTimes(1);
  fs.rmSync(first, { recursive: true });
});

test('composition shares one captured scratch allocator for frame and concat output', async () => {
  const scratch = path.join(root, 'scratch'), notes = path.join(root, 'notes');
  fs.mkdirSync(scratch); fs.mkdirSync(notes);
  const tmpdir = jest.spyOn(os, 'tmpdir').mockReturnValue(scratch);
  try {
    const { createTimelapseServiceGroup } = require('../lib/server-wiring/timelapse-service-group');
    const service = createTimelapseServiceGroup({ fs: { ...fs, statfsSync: spaciousStatfs }, path, rootDir: root, spawn: jest.fn(),
      stagingForbiddenRoots: [notes], timelapseDir: path.join(root, 'ftp'),
      getTerrariumTimelapseVideoPath: id => path.join(root, 'output', id, 'timelapse.mp4'),
      loadRegistry: () => ({ terrariums: [{ id: 'arbitrary', camera_prefix: 'cam' }] }),
      isWithinPath: (parent, child) => child === parent || child.startsWith(parent + path.sep)
    });
    // Runtime configuration is captured once; subsequent environment changes
    // cannot send the concat list to a different (unsafe) os.tmpdir().
    tmpdir.mockReturnValue(notes);
    const result = await service.prepareRenderFrames({ terrariumId: 'arbitrary' }, { darkEnabled: false, blurEnabled: false, fogEnabled: false });
    const concat = service.createScratchDirectory();
    expect(path.dirname(concat)).toBe(scratch);
    expect(fs.readdirSync(notes)).toEqual([]);
    expect(fs.readdirSync(scratch)).toHaveLength(2);
    expect(fs.existsSync(path.join(root, 'output'))).toBe(false);
    expect(service.checkOutputStorage).toEqual(expect.any(Function));
    result.cleanup(); fs.rmSync(concat, { recursive: true });
  } finally {
    tmpdir.mockRestore();
  }
});

test('composition wires media quality cache into container-local scratch, never a keeper data root', () => {
  const { createTimelapseServiceGroup } = require('../lib/server-wiring/timelapse-service-group');
  const Database = require('better-sqlite3');
  const dir = path.join(root, 'quality-service-test');
  const scratch = path.join(dir, 'tmp');
  fs.mkdirSync(scratch, { recursive: true, mode: 0o700 });
  const privateDir = path.join(dir, 'private');
  fs.mkdirSync(privateDir, { mode: 0o700 });
  const { tmpdir } = require('os');
  const tmpdirSpy = jest.spyOn(os, 'tmpdir').mockReturnValue(scratch);
  try {
    // 1. Bare factory calls retain the scratch fallback; creation stays lazy until first use.
    const g1 = createTimelapseServiceGroup({
      fs, path, rootDir: root, spawn: jest.fn(),
      timelapseDir: path.join(dir, 'timelapse'),
      Database
    });
    expect(g1.mediaQualityCache).toBeDefined();
    expect(fs.existsSync(path.join(scratch, 'gaia-media-quality-cache', 'media-quality.sqlite3'))).toBe(false);
    expect(g1.mediaQualityCache.get('terrarium', 'photo', 'identity')).toBeNull();
    expect(fs.existsSync(path.join(scratch, 'gaia-media-quality-cache', 'media-quality.sqlite3'))).toBe(true);
    expect(fs.lstatSync(path.join(scratch, 'gaia-media-quality-cache')).mode & 0o777).toBe(0o700);
    g1.mediaQualityCache.close();

    // 2. Explicit MEDIA_QUALITY_CACHE_DIR wins.
    const override = path.join(dir, 'override');
    const g2 = createTimelapseServiceGroup({
      fs, path, rootDir: root, spawn: jest.fn(), env: { MEDIA_QUALITY_CACHE_DIR: override }, Database
    });
    g2.mediaQualityCache.get('terrarium', 'photo', 'identity');
    expect(fs.existsSync(path.join(override, 'media-quality.sqlite3'))).toBe(true);
    g2.mediaQualityCache.close();

    // 3. Explicit dbPath wins over any root.
    const g3 = createTimelapseServiceGroup({
      fs, path, rootDir: root, spawn: jest.fn(),
      mediaQualityCacheDbPath: path.join(privateDir, 'explicit.sqlite3'), Database
    });
    g3.mediaQualityCache.get('terrarium', 'photo', 'identity');
    expect(fs.existsSync(path.join(privateDir, 'explicit.sqlite3'))).toBe(true);
    g3.mediaQualityCache.close();

    // 4. An injected cache instance is used as-is and no new database is created.
    const mockCache = { close: jest.fn() };
    const g4 = createTimelapseServiceGroup({
      fs, path, rootDir: root, spawn: jest.fn(), mediaQualityCache: mockCache
    });
    expect(g4.mediaQualityCache).toBe(mockCache);

    // 5. Without a Database constructor, no cache is configured.
    const g5 = createTimelapseServiceGroup({ fs, path, rootDir: root, spawn: jest.fn() });
    expect(g5.mediaQualityCache).toBeUndefined();
  } finally {
    tmpdirSpy.mockRestore();
  }
});

test('native cache defaults per notes installation and retains metrics across group recreation', () => {
  const { createTimelapseServiceGroup } = require('../lib/server-wiring/timelapse-service-group');
  const Database = require('better-sqlite3');
  const notesDir = path.join(root, 'native', 'notes');
  fs.mkdirSync(path.dirname(notesDir), { recursive: true });
  const create = () => createTimelapseServiceGroup({ fs, path, os, rootDir: root, spawn: jest.fn(), Database, notesDir, env: {} });
  const first = create();
  first.mediaQualityCache.putBatch('tank', [{ path: '/frame.jpg', identity: 'frame-id', metrics: {
    brightness_mean: 1, focus_score: 2, detail_score: 3, saturation_mean: 4,
    underexposed_pixel_pct: 5, condensation_pct: 6
  }, out_of_focus: false }]);
  first.mediaQualityCache.close();
  const second = create();
  expect(second.mediaQualityCache.get('tank', '/frame.jpg', 'frame-id')).toMatchObject({ metrics: { focus_score: 2 } });
  second.mediaQualityCache.close();
  const notesOther = path.join(root, 'other-install', 'notes');
  const other = createTimelapseServiceGroup({ fs, path, os, rootDir: root, spawn: jest.fn(), Database, notesDir: notesOther, env: {} });
  expect(other.mediaQualityCache.get('tank', '/frame.jpg', 'frame-id')).toBeNull();
  other.mediaQualityCache.close();
});
