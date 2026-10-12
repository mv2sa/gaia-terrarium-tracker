'use strict';

// EX-10 diagnostics: the timelapse staging budget is raised to a 4 GiB default, the date range
// selector holds no artificial cutoff, and every user-visible budget/empty-selection failure
// reports plain-language copy instead of internal staging jargon.
const fs = require('fs');
const os = require('os');
const path = require('path');
const express = require('express');
const request = require('supertest');
const { createTimelapseService } = require('../../lib/services/timelapse');
const { createTimelapseFrameStaging, frameStatIdentity } = require('../../lib/timelapse-frame-staging');
const { createTimelapseRouter } = require('../../routes/timelapse');
const { createRuntimeConstants } = require('../../lib/server-wiring/runtime-constants');
const { spaciousStatfs } = require('../helpers/timelapse-test-space');

const GIB = 1024 ** 3;
const DEFAULT_MAX_STAGING_BYTES = 4 * GIB;
const STAGING_LIMIT_MESSAGE = 'The selected date range contains too many photos to compile at once. Try narrowing the date range or selecting fewer hours per day.';
const STAGING_SPACE_MESSAGE = 'Server storage is running low and cannot safely prepare this video. Please choose a narrower date range or free up space on the server.';
const NO_MATCHING_FRAMES_MESSAGE = 'No camera photos were found matching the selected dates, times, and quality settings. (Note: continuous camera uploads on this server started on June 1, 2026).';

async function settleUntil(predicate) {
  for (let attempt = 0; attempt < 50; attempt++) {
    if (predicate()) return;
    await new Promise(resolve => setImmediate(resolve));
  }
}

describe('EX-10 timelapse date range selection has no artificial cutoff', () => {
  let root, timelapseDir, observationsDir, tPaths, deps, service;
  function frame(year, month, day, hour) {
    const filename = path.join(timelapseDir, year, month, day, `North_${year}${month}${day}${hour}0000.jpg`);
    fs.mkdirSync(path.dirname(filename), { recursive: true });
    fs.writeFileSync(filename, 'synthetic frame');
    return filename;
  }
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'ex10-selection-'));
    timelapseDir = path.join(root, 'frames');
    observationsDir = path.join(root, 'notes', 'observations');
    fs.mkdirSync(timelapseDir);
    tPaths = { terrariumId: 'arbitrary-north', observationsDir, terrarium: { camera_prefix: 'North' } };
    deps = { fs, path, timelapseDir, legacyTimelapseDirs: [], scanFrameQuality: jest.fn(),
      skippedTimelapseImageCache: new Map(), renderStates: new Map(),
      isWithinPath: (parent, child) => {
        const relative = path.relative(parent, child);
        return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
      },
      observationJsonlPath: (dir, date) => path.join(dir, `${date}-observations.jsonl`),
      getTerrariumPaths: () => tPaths,
      loadRegistry: () => ({ terrariums: [{ id: 'arbitrary-north', camera_prefix: 'North' }] }),
      logger: { log: jest.fn(), warn: jest.fn() } };
    service = createTimelapseService(deps);
  });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  test('unbounded and cross-year ranges select the oldest and newest archive dates', async () => {
    const oldest = frame('2024', '12', '31', '23');
    const middle = frame('2026', '06', '18', '12');
    const newest = frame('2027', '01', '02', '08');

    const all = await service.selectRenderFrames(tPaths, { skipBlurry: false });
    expect(all.photos).toEqual([oldest, middle, newest]);

    const spanning = await service.selectRenderFrames(tPaths, { skipBlurry: false,
      range: { startDate: '2024-12-01', endDate: '2027-01-31' } });
    expect(spanning.photos).toEqual([oldest, middle, newest]);

    const singleMonth = await service.selectRenderFrames(tPaths, { skipBlurry: false,
      range: { startDate: '2026-06-01', endDate: '2026-06-30' } });
    expect(singleMonth.photos).toEqual([middle]);

    const singleYear = await service.selectRenderFrames(tPaths, { skipBlurry: false,
      range: { startDate: '2024-01-01', endDate: '2024-12-31' } });
    expect(singleYear.photos).toEqual([oldest]);
  });

  test('selector source contains no hard-coded capture-start cutoff', () => {
    const source = fs.readFileSync(path.resolve(__dirname, '..', '..', 'lib', 'services', 'timelapse.js'), 'utf8');
    expect(source).not.toMatch(/2026-06-01|2026\/06\/01/);
    expect(source).not.toMatch(/CAPTURE_START|UPLOAD_START|DATE_CUTOFF|MIN_(?:FRAME_)?DATE/i);
  });
});

describe('EX-10 staging budget defaults to 4 GiB', () => {
  let root, stagingRoot, source, frame;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'ex10-staging-'));
    const camera = path.join(root, 'camera');
    fs.mkdirSync(camera);
    stagingRoot = path.join(root, 'staging');
    fs.mkdirSync(stagingRoot);
    source = path.join(camera, 'North_20260618120000.jpg');
    fs.writeFileSync(source, Buffer.alloc(4096, 42));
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

  function frameWithSize(size) {
    return { ...frame, identity: frameStatIdentity({ ...fs.statSync(source), size }) };
  }
  function staging({ fstatSize, statfs = spaciousStatfs, maxStagingBytes, impl = {} } = {}) {
    const io = { ...fs, statfsSync: statfs, ...impl };
    if (fstatSize !== undefined) {
      io.fstatSync = fd => {
        const stat = fs.fstatSync(fd);
        if (stat.isFile()) stat.size = fstatSize;
        return stat;
      };
    }
    const options = { fs: io, path, stagingRoot };
    if (maxStagingBytes !== undefined) options.maxStagingBytes = maxStagingBytes;
    return createTimelapseFrameStaging(options);
  }

  test('a frame set sized exactly at 4 GiB is admitted before any copying', async () => {
    const stagingImpl = staging({ fstatSize: DEFAULT_MAX_STAGING_BYTES,
      impl: { readSync: () => { throw new Error('stop-after-admission'); } } });
    let error;
    try { await stagingImpl.stageFrames([frameWithSize(DEFAULT_MAX_STAGING_BYTES)]); } catch (caught) { error = caught; }
    expect(error).toBeDefined();
    expect(error.code).not.toBe('TIMELAPSE_STAGING_LIMIT');
    expect(error.code).not.toBe('TIMELAPSE_STAGING_SPACE');
    expect(fs.readdirSync(stagingRoot)).toEqual([]);
  });

  test('exceeding 4 GiB throws TIMELAPSE_STAGING_LIMIT with user-friendly copy', async () => {
    let error;
    try {
      await staging({ fstatSize: DEFAULT_MAX_STAGING_BYTES + 1 }).stageFrames([frameWithSize(DEFAULT_MAX_STAGING_BYTES + 1)]);
    } catch (caught) { error = caught; }
    expect(error).toMatchObject({ code: 'TIMELAPSE_STAGING_LIMIT', message: STAGING_LIMIT_MESSAGE });
    expect(error.message).toContain('too many photos');
    expect(fs.readdirSync(stagingRoot)).toEqual([]);
  });

  test('insufficient safe space throws TIMELAPSE_STAGING_SPACE with user-friendly copy', async () => {
    let error;
    try {
      await staging({ fstatSize: 4096, statfs: () => { throw new Error('statfs unavailable'); } })
        .stageFrames([frameWithSize(4096)]);
    } catch (caught) { error = caught; }
    expect(error).toMatchObject({ code: 'TIMELAPSE_STAGING_SPACE', message: STAGING_SPACE_MESSAGE });
    expect(error.message).toContain('Server storage is running low');
    expect(fs.readdirSync(stagingRoot)).toEqual([]);
  });
});

describe('EX-10 TIMELAPSE_MAX_STAGING_BYTES env configuration', () => {
  const rootDir = path.resolve(__dirname, '..', '..');
  const baseEnv = { NOTES_DIR: path.join(os.tmpdir(), 'ex10-notes') };

  test('explicit positive safe integer overrides the 4 GiB default', () => {
    const constants = createRuntimeConstants({ rootDir,
      env: { ...baseEnv, TIMELAPSE_MAX_STAGING_BYTES: String(9 * GIB) } });
    expect(constants.DEFAULT_TIMELAPSE_MAX_STAGING_BYTES).toBe(DEFAULT_MAX_STAGING_BYTES);
    expect(constants.TIMELAPSE_MAX_STAGING_BYTES).toBe(9 * GIB);
  });

  test('unset and invalid values fall back to the 4 GiB default', () => {
    expect(createRuntimeConstants({ rootDir, env: baseEnv }).TIMELAPSE_MAX_STAGING_BYTES)
      .toBe(DEFAULT_MAX_STAGING_BYTES);
    for (const value of ['', '0', '-1', 'abc', '1.5', String(Number.MAX_SAFE_INTEGER + 1), 'NaN']) {
      const constants = createRuntimeConstants({ rootDir, env: { ...baseEnv, TIMELAPSE_MAX_STAGING_BYTES: value } });
      expect(constants.TIMELAPSE_MAX_STAGING_BYTES).toBe(DEFAULT_MAX_STAGING_BYTES);
    }
  });
});

describe('EX-10 service group forwards the configured staging budget', () => {
  function capturedStagingOptions(deps) {
    let captured;
    jest.resetModules();
    jest.doMock('../../lib/timelapse-frame-staging', () => ({
      frameStatIdentity: jest.fn(),
      createTimelapseFrameStaging: options => {
        captured = options;
        return { stageFrames: jest.fn(), createScratchDirectory: jest.fn() };
      }
    }));
    jest.doMock('../../lib/services/timelapse', () => ({ createTimelapseService: () => ({}) }));
    jest.doMock('../../lib/timelapse-quality-runner', () => ({ createTimelapseQualityRunner: () => ({ scanFrameQuality: jest.fn() }) }));
    try {
      jest.isolateModules(() => {
        const { createTimelapseServiceGroup } = require('../../lib/server-wiring/timelapse-service-group');
        createTimelapseServiceGroup(deps);
      });
    } finally {
      jest.dontMock('../../lib/timelapse-frame-staging');
      jest.dontMock('../../lib/services/timelapse');
      jest.dontMock('../../lib/timelapse-quality-runner');
      jest.resetModules();
    }
    return captured;
  }
  const baseDeps = () => ({ fs, path, rootDir: path.resolve(__dirname, '..', '..'), spawn: jest.fn() });

  test('prefers an explicit maxStagingBytes dependency', () => {
    expect(capturedStagingOptions({ ...baseDeps(), maxStagingBytes: 123456789 }).maxStagingBytes).toBe(123456789);
  });

  test('falls back to the runtime-constants value when no explicit dependency is set', () => {
    expect(capturedStagingOptions({ ...baseDeps(), constants: { TIMELAPSE_MAX_STAGING_BYTES: 987654321 } }).maxStagingBytes)
      .toBe(987654321);
  });

  test('uses a 4 GiB fallback when neither is provided', () => {
    expect(capturedStagingOptions(baseDeps()).maxStagingBytes).toBe(DEFAULT_MAX_STAGING_BYTES);
  });
});

describe('EX-10 empty selection copy names the upload start date', () => {
  test('render reports the user-friendly no-matching-frames guidance', async () => {
    const state = { status: 'idle', outputPath: null, videoUrl: null, posterUrl: null };
    const helpers = createTimelapseService({ fs, path });
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => { req.tPaths = { terrariumId: 'arbitrary-camera', terrarium: { camera_prefix: 'North' } }; next(); });
    app.use(createTimelapseRouter({
      fs, path, spawn: jest.fn(),
      createScratchDirectory: () => fs.mkdtempSync(path.join(os.tmpdir(), 'ex10-scratch-')),
      selectRenderFrames: jest.fn(async () => ({ photos: [], quality: {} })),
      prepareRenderFrames: jest.fn(async () => ({ photos: [], encodingPhotos: [], quality: {} })),
      allPhotosFrameDurationSeconds: 0.1, timelapseOutputFps: 30, timelapseHdScaleFilter: 'scale=1920:-2',
      parseClockToMinutes: helpers.parseClockToMinutes, buildFfmpegConcatList: helpers.buildFfmpegConcatList,
      timelapseImageUrl: () => null,
      getRenderState: () => state,
      getTerrariumTimelapseVideoPath: () => null,
      getTerrariumTimelapseVideoUrl: () => null,
      findLatestGeneratedTimelapseVideo: () => null,
      dateFactory: () => new Date('2026-06-18T12:00:00Z'),
      logger: { log: jest.fn(), error: jest.fn() }
    }));
    const response = await request(app).post('/api/timelapse/render').send({});
    expect(response.status).toBe(200);
    await settleUntil(() => state.status === 'error');
    expect(state.status).toBe('error');
    expect(state.error).toBe(NO_MATCHING_FRAMES_MESSAGE);
    expect(state.error).toContain('June 1, 2026');
  });
});
