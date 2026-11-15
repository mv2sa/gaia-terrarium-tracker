'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { createTimelapseFrameStaging, frameStatIdentity } = require('../lib/timelapse-frame-staging');
const { createTimelapseStorageBudget, sanitizeStorageDiagnostic, formatStorageFailure } = require('../lib/timelapse-storage-budget');
const { executePrepareRenderFrames } = require('../lib/timelapse-stabilization-status');
const { createTimelapseService } = require('../lib/services/timelapse');

const GiB = 1024 ** 3;
const space = (available, total = 64 * GiB) => ({ bsize: 1, blocks: total, bavail: available });
let root, scratch, source, frame;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'timelapse-storage-test-'));
  scratch = path.join(root, 'scratch');
  fs.mkdirSync(scratch);
  source = path.join(root, 'source.jpg');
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

function stager(statfsSync = () => space(32 * GiB), overrides = {}, options = {}) {
  return createTimelapseFrameStaging({ fs: { ...fs, statfsSync, ...overrides }, path, stagingRoot: scratch, ...options });
}

test('recorded live geometry clears the bounded floor and stages a small selection without altering its source', async () => {
  const total = 489997189120, available = 47182659584;
  expect(Math.ceil(total * 0.1)).toBeGreaterThan(available);
  expect(Math.ceil(total * 0.1)).toBeGreaterThan(47182532608);
  const service = stager(() => space(available, total));
  const output = path.join(root, 'new-output', 'camera', 'timelapse.mp4');
  service.probeRenderStorage(output);
  expect(fs.existsSync(path.dirname(output))).toBe(false);
  const result = await service.stageFrames([frame]);
  expect(fs.readFileSync(result.photos[0])).toEqual(Buffer.alloc(150000, 42));
  result.cleanup();
  expect(fs.readFileSync(source)).toEqual(Buffer.alloc(150000, 42));
  expect(fs.readdirSync(scratch)).toEqual([]);
});

test.each([
  [2, GiB], [8, GiB], [10, GiB], [16, 1717986919], [32, 3435973837],
  [40, 4 * GiB], [64, 4 * GiB], [256, 4 * GiB], [1024, 4 * GiB]
])('capacity %s GiB retains exactly %s bytes and checks the exact boundary', (size, reserve) => {
  let available = reserve;
  const service = stager(() => space(available, size * GiB));
  expect(() => service.probeRenderStorage()).not.toThrow();
  available--;
  expect(() => service.probeRenderStorage()).toThrow(expect.objectContaining({
    storage: expect.objectContaining({ reason: 'reserve', stage: 'preflight', reserveBytes: reserve, availableBytes: available })
  }));
});

test.each([
  [10 * GiB - 1, GiB], [10 * GiB + 1, GiB + 1],
  [40 * GiB - 1, 4 * GiB], [40 * GiB + 1, 4 * GiB]
])('transition capacity %s uses ceiling rounding with reserve %s', (total, reserve) => {
  const service = stager(() => space(reserve - 1, total));
  expect(() => service.probeRenderStorage()).toThrow(expect.objectContaining({
    storage: expect.objectContaining({ reserveBytes: reserve })
  }));
});

test('the absolute floor still refuses a fully available half-GiB filesystem', () => {
  const service = stager(() => space(GiB / 2, GiB / 2));
  expect(() => service.probeRenderStorage()).toThrow(expect.objectContaining({
    storage: expect.objectContaining({ reserveBytes: GiB, availableBytes: GiB / 2 })
  }));
});

test('an injected absolute floor above the percentage ceiling is respected, independent of staging cap', () => {
  const service = stager(() => space(5 * GiB), {}, { reserveBytes: 6 * GiB, maxStagingBytes: 12 * GiB });
  expect(() => service.probeRenderStorage()).toThrow(expect.objectContaining({
    storage: expect.objectContaining({ reserveBytes: 6 * GiB, limitBytes: 12 * GiB })
  }));
});

test.each([undefined, null, { bsize: 0, blocks: 1, bavail: 1 }, space(-1),
  space(65 * GiB), { bsize: Number.MAX_SAFE_INTEGER, blocks: 2, bavail: 1 }])(
  'unavailable or malformed statistics %j refuse before selection/allocation', stat => {
    const mkdir = jest.fn(fs.mkdtempSync);
    const service = stager(() => stat, { mkdtempSync: mkdir });
    expect(() => service.probeRenderStorage()).toThrow(expect.objectContaining({
      storage: expect.objectContaining({ reason: 'probe_unavailable', availableBytes: null, reserveBytes: null })
    }));
    expect(mkdir).not.toHaveBeenCalled();
  });

test('a throwing capacity probe is unavailable, not a claim that the filesystem is full', () => {
  const service = stager(() => { throw new Error('/private/storage'); });
  expect(() => service.probeRenderStorage()).toThrow(expect.objectContaining({
    storage: expect.objectContaining({ reason: 'probe_unavailable' })
  }));
});

test('an exact floor probe is not admission for a nonempty selection', async () => {
  const service = stager(() => space(4 * GiB));
  service.probeRenderStorage();
  await expect(service.stageFrames([frame])).rejects.toMatchObject({
    storage: { stage: 'selection', requestedBytes: 150000, reservedBytes: 0, reserveBytes: 4 * GiB }
  });
  expect(fs.readdirSync(scratch)).toEqual([]);
});

test('a short-circuited selection-cap failure does not label a partial sum as exact selected bytes', async () => {
  await expect(stager(undefined, {}, { maxStagingBytes: 149999 }).stageFrames([frame]))
    .rejects.toMatchObject({ storage: { reason: 'staging_limit', requestedBytes: null, limitBytes: 149999 } });
  expect(fs.readdirSync(scratch)).toEqual([]);
});

test('modeled materialized bytes still consume availability while the entire lease remains charged', async () => {
  let copied = 0;
  const writes = jest.fn((fd, buffer, offset, length) => {
    const count = fs.writeSync(fd, buffer, offset, length);
    copied += count;
    return count;
  });
  const service = stager(() => space(4 * GiB + 200000 - copied), { writeSync: writes });
  await expect(service.stageFrames([frame])).rejects.toMatchObject({
    storage: { reason: 'reserve', stage: 'copying', reservedBytes: 150000, availableBytes: 4 * GiB + 134464 }
  });
  expect(writes).toHaveBeenCalledTimes(1);
  expect(copied).toBe(65536);
  expect(fs.readdirSync(scratch)).toEqual([]);
  expect(fs.readFileSync(source)).toEqual(Buffer.alloc(150000, 42));
});

test.each(['ENOSPC', 'EDQUOT'])('actual %s during writing retains its failure-time charge and cleans the lease', async code => {
  const service = stager(undefined, { writeSync: () => { throw Object.assign(new Error('/private'), { code }); } });
  await expect(service.stageFrames([frame])).rejects.toMatchObject({
    code: 'TIMELAPSE_STAGING_SPACE',
    storage: { reason: code.toLowerCase(), stage: 'copying', reservedBytes: 150000, requestedBytes: 150000 }
  });
  expect(fs.readdirSync(scratch)).toEqual([]);
  expect(fs.readFileSync(source)).toEqual(Buffer.alloc(150000, 42));
});

test('output floor fails independently and missing output children are not created by preflight', () => {
  const output = path.join(root, 'missing', 'camera', 'timelapse.mp4');
  const service = stager(location => space(location === scratch ? 32 * GiB : 4 * GiB - 1));
  expect(() => service.probeRenderStorage(output)).toThrow(expect.objectContaining({
    storage: expect.objectContaining({ target: 'output', stage: 'preflight', limitBytes: null, requestedBytes: null })
  }));
  expect(fs.existsSync(path.dirname(output))).toBe(false);
  expect(fs.readdirSync(scratch)).toEqual([]);
});

test.each(['EACCES', 'ENOTDIR', 'EIO'])('output path %s does not ascend to a healthier parent', code => {
  const output = path.join(root, 'output', 'timelapse.mp4');
  const statfs = jest.fn(() => space(32 * GiB));
  const service = stager(statfs, { statSync: filename => {
    if (filename === path.dirname(output)) throw Object.assign(new Error('/private'), { code });
    return fs.statSync(filename);
  } });
  expect(() => service.probeRenderStorage(output)).toThrow(expect.objectContaining({
    storage: expect.objectContaining({ reason: 'probe_unavailable', target: 'output' })
  }));
  expect(statfs).toHaveBeenCalledTimes(1);
});

test('the pre-encode check cannot ascend when the actual output directory is absent', () => {
  const output = path.join(root, 'missing', 'timelapse.mp4');
  const service = stager();
  service.probeRenderStorage(output);
  expect(() => service.checkOutputStorage(output)).toThrow(expect.objectContaining({
    storage: expect.objectContaining({ reason: 'probe_unavailable', stage: 'encoding', target: 'output' })
  }));
});

test('a different output device does not discard pending scratch commitments', async () => {
  const output = path.join(root, 'timelapse.mp4');
  const service = stager(location => space(location === scratch ? 32 * GiB : 4 * GiB + 149999), {
    statSync: filename => Object.assign(fs.statSync(filename), { dev: filename === root ? 999 : 1 })
  });
  const result = await service.stageFrames([frame]);
  expect(() => service.checkOutputStorage(output)).toThrow(expect.objectContaining({
    storage: expect.objectContaining({ reservedBytes: 150000, reserveBytes: 4 * GiB, target: 'output' })
  }));
  result.cleanup();
  expect(() => service.checkOutputStorage(output)).not.toThrow();
});

test.each([
  ['reserve', 'selection'], ['probe_unavailable', 'preflight']
])('early %s refusal performs zero quality calls and allocations', async (reason, stage) => {
  const select = jest.fn();
  const allocation = jest.fn();
  const probe = jest.fn(() => { throw Object.assign(new Error('blocked'), { storage: { reason, stage } }); });
  await expect(executePrepareRenderFrames({
    tPaths: {}, selectRenderFrames: select, stageFrames: allocation, probeRenderStorage: probe
  })).rejects.toThrow('blocked');
  expect(probe).toHaveBeenCalledTimes(1);
  expect(select).not.toHaveBeenCalled();
  expect(allocation).not.toHaveBeenCalled();
});

test('invalid direct preparation options and cancellation both precede probes and selection', async () => {
  const probe = jest.fn(), select = jest.fn();
  await expect(executePrepareRenderFrames({
    tPaths: {}, options: { range: { startDate: '2026-02-30' } },
    probeRenderStorage: probe, selectRenderFrames: select
  })).rejects.toMatchObject({ code: 'TIMELAPSE_RANGE_INVALID' });
  const controller = new AbortController(); controller.abort();
  await expect(executePrepareRenderFrames({
    tPaths: {}, options: { signal: controller.signal }, probeRenderStorage: probe, selectRenderFrames: select
  })).rejects.toThrow('aborted');
  expect(probe).not.toHaveBeenCalled();
  expect(select).not.toHaveBeenCalled();
});

test('Daily Best stages only measured date winners even when All Photos exceeds the shared cap', async () => {
  const cameraRoot = path.join(root, 'camera');
  const observationsDir = path.join(root, 'notes', 'observations');
  const tPaths = { terrariumId: 'arbitrary-camera', observationsDir, terrarium: { camera_prefix: 'North' } };
  const paths = ['18120000', '18130000', '19120000', '19130000'].map(tail => {
    const filename = path.join(cameraRoot, '2026', '06', tail.slice(0, 2), `North_202606${tail}.jpg`);
    fs.mkdirSync(path.dirname(filename), { recursive: true });
    fs.writeFileSync(filename, 'fixture!');
    return filename;
  });
  const staging = stager(undefined, {}, { maxStagingBytes: 20 });
  const scanFrameQuality = jest.fn(async ({ frames, onResult }) => {
    for (const photo of frames) await onResult({
      status: 'measured', out_of_focus: false,
      metrics: { detail_score: 15, focus_score: 150, brightness_mean: 50, saturation_mean: 50 }
    }, photo);
  });
  const service = createTimelapseService({
    fs, path, timelapseDir: cameraRoot, legacyTimelapseDirs: [], ...staging, scanFrameQuality,
    isWithinPath: (parent, child) => child === parent || child.startsWith(parent + path.sep),
    renderStates: new Map(), skippedTimelapseImageCache: new Map(),
    observationJsonlPath: (directory, date) => path.join(directory, `${date}-observations.jsonl`),
    getTerrariumTimelapseVideoPath: () => path.join(root, 'timelapse.mp4'),
    getTerrariumPaths: () => tPaths,
    loadRegistry: () => ({ terrariums: [{ id: tPaths.terrariumId, camera_prefix: 'North' }] }),
    logger: { log: jest.fn(), warn: jest.fn() }
  });
  const best = await service.prepareRenderFrames(tPaths, { mode: 'daily-best', stabilize: false });
  expect(best.photos).toHaveLength(2);
  expect(best.encodingPhotos.map(filename => fs.statSync(filename).size)).toEqual([8, 8]);
  expect(scanFrameQuality).toHaveBeenCalledTimes(1);
  best.cleanup();
  await expect(service.prepareRenderFrames(tPaths, { mode: 'all', stabilize: false }))
    .rejects.toMatchObject({ storage: { reason: 'staging_limit' } });
  expect(paths.map(filename => fs.readFileSync(filename, 'utf8'))).toEqual(Array(4).fill('fixture!'));
  expect(fs.readdirSync(scratch)).toEqual([]);
});

test('public diagnostics retain only fixed enums and nonnegative safe-integer observations', () => {
  const input = {
    target: 'scratch', stage: 'copying', reason: 'reserve', availableBytes: Infinity,
    reserveBytes: -1, requestedBytes: '12', reservedBytes: Number.MAX_SAFE_INTEGER + 1,
    limitBytes: 0, path: '/private', stack: 'private', fits: true
  };
  expect(sanitizeStorageDiagnostic(input)).toEqual({
    target: 'scratch', stage: 'copying', reason: 'reserve', availableBytes: null,
    reserveBytes: null, requestedBytes: null, reservedBytes: null, limitBytes: 0
  });
  expect(sanitizeStorageDiagnostic({ ...input, reason: '/private' })).toBeNull();
  expect(sanitizeStorageDiagnostic(null)).toBeNull();
  expect(formatStorageFailure(null)).toBeNull();
});

test.each(['reserve', 'staging_limit', 'enospc', 'edquot', 'probe_unavailable', 'cleanup_pending'])(
  'public %s copy is fixed and never exposes diagnostic paths', reason => {
    const copy = formatStorageFailure({ target: 'output', stage: 'preflight', reason, path: '/private' });
    expect(copy).toEqual(expect.any(String));
    expect(copy).not.toContain('/private');
  });

test('shared budget helper uses the caller reservation owner and output has no staging cap estimate', () => {
  const budget = createTimelapseStorageBudget({
    fs: { ...fs, statfsSync: () => space(4 * GiB) }, path, stagingRoot: scratch,
    reserveBytes: GiB, reserveFraction: 0.1, maxStagingBytes: 20, getReserved: () => 1
  });
  expect(() => budget.checkOutputStorage(path.join(root, 'timelapse.mp4'))).toThrow(expect.objectContaining({
    storage: expect.objectContaining({ reservedBytes: 1, requestedBytes: null, limitBytes: null })
  }));
});
