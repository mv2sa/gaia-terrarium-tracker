'use strict';

// Real FFmpeg regression for #917: identifiable equal-luminance synthetic JPEG sources (and PNGs
// derived from them) go through the PRODUCTION concat list and encoder. FFmpeg is required; a
// missing binary fails rather than skips.
const fs = require('fs');
const os = require('os');
const path = require('path');
const express = require('express');
const request = require('supertest');
const { spawn, spawnSync } = require('child_process');
const { buildFfmpegConcatList } = require('../lib/timelapse-video-artifacts');
const { encodeTimelapseVideo, expectedEncodedFrames } = require('../lib/timelapse-encoder');
const { createTimelapseService } = require('../lib/services/timelapse');
const { createTimelapseRouter } = require('../routes/timelapse');
const {
  decodeFrame, blendFit, createMarkerSources, hashFiles, decodeVideoFrames, probeVideo, run: runTool
} = require('./helpers/timelapse-encoding-fixtures');

jest.setTimeout(240000);

const FPS = 30;
const ALL_D = 1 / 30;
const service = createTimelapseService({ fs, path });
const dailyD = count => service.getDailyBestFrameDuration(count);

async function encodeThroughProduction({ dir, files, duration, crossfade, name }) {
  const listPath = path.join(dir, `${name}.txt`);
  const out = path.join(dir, `${name}.mp4`);
  // The downloadable form (with the portable cap comments) is what manual users feed FFmpeg.
  fs.writeFileSync(listPath, buildFfmpegConcatList(files, duration, { crossfade, outputFps: FPS }));
  const expectedFrames = expectedEncodedFrames(files.length, duration, FPS);
  const reported = await encodeTimelapseVideo({
    spawn, listPath, tempOutputPath: out, photosLength: files.length, timelapseOutputFps: FPS,
    shouldDownscaleHd: false, timelapseHdScaleFilter: 'scale=64:-2', crossfade, expectedFrames,
    controller: new AbortController(), logger: { log: jest.fn() }
  });
  expect(reported).toBe(expectedFrames);
  const frames = decodeVideoFrames(out);
  expect(frames).toHaveLength(expectedFrames);
  expect(probeVideo(out)).toMatchObject({ frames: expectedFrames, fps: '30/1' });
  expect(probeVideo(out).duration).toBeCloseTo(expectedFrames / FPS, 1);
  fs.unlinkSync(out);
  return { frames, expectedFrames };
}

// Classifies every decoded frame as a pure source id or a blend between the current source and the
// next one; anything else (sentinel, duplicate of the wrong source, garbage) throws.
function analyze(frames, count) {
  const timeline = [];
  let current = -1;
  frames.forEach((frame, index) => {
    const decoded = decodeFrame(frame);
    if (decoded.pure) {
      if (decoded.id >= count) throw new Error(`frame ${index}: unexpected id ${decoded.id}`);
      current = decoded.id;
      timeline.push({ id: decoded.id, pure: true });
      return;
    }
    const fit = blendFit(frame, current, current + 1);
    if (current < 0 || current + 1 >= count || fit.rmse > 30 || fit.alpha < -0.05 || fit.alpha > 1.05) {
      throw new Error(`frame ${index}: unresolvable blend after id ${current} (rmse ${fit.rmse})`);
    }
    timeline.push({ id: current + 1, pure: false, from: current, alpha: fit.alpha });
  });
  return timeline;
}

function expectEveryIdentityInOrder(timeline, count) {
  const visited = [];
  for (const item of timeline) {
    if (item.pure) {
      if (visited[visited.length - 1] !== item.id) visited.push(item.id);
    } else {
      // A blend is only valid between the source on screen and its immediate successor.
      if (visited[visited.length - 1] !== item.from && visited[visited.length - 1] !== item.id) {
        throw new Error(`blend from ${item.from} follows ${visited[visited.length - 1]}`);
      }
      if (visited[visited.length - 1] !== item.id) visited.push(item.id);
    }
  }
  expect(visited).toEqual(Array.from({ length: count }, (_, i) => i));
  expect(timeline[0]).toMatchObject({ id: 0, pure: true });
  expect(timeline[timeline.length - 1]).toMatchObject({ id: count - 1, pure: true });
}

// Each source must start within one output frame of its cumulative boundary i*D*fps: that bounds
// drift for any N (a per-frame 6-decimal rounding error would accumulate past it), and the total
// frame count is asserted exactly elsewhere. The last source keeps its full interval.
function expectHolds(timeline, count, duration) {
  const starts = new Array(count).fill(-1);
  timeline.forEach((item, index) => { if (item.pure && starts[item.id] < 0) starts[item.id] = index; });
  starts.forEach((start, id) => {
    expect(start).toBeGreaterThanOrEqual(0);
    expect(Math.abs(start - id * duration * FPS)).toBeLessThanOrEqual(1.5);
  });
  const lastRun = timeline.length - starts[count - 1];
  expect(Math.abs(lastRun - Math.max(1, duration * FPS))).toBeLessThanOrEqual(1.5);
}

function expectBlends(timeline, count, duration, crossfade) {
  if (!crossfade) {
    expect(timeline.every(item => item.pure)).toBe(true);
    return;
  }
  // 30% transition is resolvable only when it spans at least two output frames.
  if (duration * FPS * 0.3 < 2) return;
  for (let id = 0; id < count - 1; id++) {
    const blends = timeline.filter(item => !item.pure && item.from === id);
    expect(blends.length).toBeGreaterThanOrEqual(1);
    blends.forEach(item => expect(item.alpha).toBeGreaterThan(0.02));
    blends.forEach(item => expect(item.alpha).toBeLessThan(0.98));
    for (let i = 1; i < blends.length; i++) expect(blends[i].alpha).toBeGreaterThanOrEqual(blends[i - 1].alpha - 0.02);
  }
}

describe('real FFmpeg timelapse encoding (#917)', () => {
  let root;
  let jpeg;
  let png;
  let jpegHashes;
  let pngHashes;
  const TOTAL = 2533;

  beforeAll(() => {
    expect(spawnSync('ffmpeg', ['-version']).status).toBe(0);
    expect(spawnSync('ffprobe', ['-version']).status).toBe(0);
    const base = process.env.TMPDIR || os.tmpdir();
    root = fs.mkdtempSync(path.join(base, 'timelapse-real-'));
    ({ jpeg, png } = createMarkerSources(path.join(root, 'sources'), TOTAL));
    jpegHashes = hashFiles(jpeg);
    pngHashes = hashFiles(png);
  });
  afterAll(() => {
    // Sources and encodes are immutable inputs/outputs of this test, never of production media.
    expect(hashFiles(jpeg)).toEqual(jpegHashes);
    expect(hashFiles(png)).toEqual(pngHashes);
    fs.rmSync(root, { recursive: true, force: true });
  });

  test('fixtures are identifiable, equal-luminance and distinct per source', () => {
    const decoded = [0, 1, 2, 1000, TOTAL - 1].map(id => {
      const raw = runTool('ffmpeg', ['-v', 'error', '-i', jpeg[id], '-f', 'rawvideo', '-pix_fmt', 'gray', 'pipe:1']).stdout;
      expect(decodeFrame(raw)).toEqual({ pure: true, id });
      return raw.reduce((sum, v) => sum + v, 0) / raw.length;
    });
    decoded.forEach(mean => expect(Math.abs(mean - decoded[0])).toBeLessThan(1));
    expect(new Set(jpegHashes).size).toBe(TOTAL);
    expect(new Set(pngHashes).size).toBe(TOTAL);
  });

  describe.each([['jpeg'], ['png']])('%s sources', format => {
    const sources = () => (format === 'jpeg' ? jpeg : png);

    describe.each([['all', () => ALL_D], ['daily-best', count => dailyD(count)]])('%s mode', (mode, durationFor) => {
      describe.each([[false], [true]])('crossfade=%s', crossfade => {
        test.each([[1], [2], [4]])('%i source(s)', async count => {
          const duration = durationFor(count);
          const files = sources().slice(0, count);
          const { frames } = await encodeThroughProduction({ dir: root, files, duration, crossfade, name: `${format}-${mode}-${crossfade}-${count}` });
          const timeline = analyze(frames, count);
          expectEveryIdentityInOrder(timeline, count);
          expectHolds(timeline, count, duration);
          expectBlends(timeline, count, duration, crossfade);
        });
      });
    });
  });

  describe.each([[false], [true]])('long sequences, crossfade=%s', crossfade => {
    test(`All Photos ${TOTAL} sources at 1/30 s: exact count, one frame each, no sentinel`, async () => {
      const { frames, expectedFrames } = await encodeThroughProduction({ dir: root, files: jpeg, duration: ALL_D, crossfade, name: `all-${crossfade}` });
      expect(expectedFrames).toBe(TOTAL);
      const timeline = analyze(frames, TOTAL);
      expectEveryIdentityInOrder(timeline, TOTAL);
      // Crossfade cannot visibly dissolve a single 1/30 s frame; identity and duration are preserved.
      expect(timeline.every(item => item.pure)).toBe(true);
      expect(timeline.map(item => item.id)).toEqual(Array.from({ length: TOTAL }, (_, i) => i));
    });

    test('Daily Best 37 sources at 10/37 s: 300 frames, no rounding drift', async () => {
      const duration = dailyD(37);
      expect(duration).toBeCloseTo(10 / 37, 12);
      const { frames, expectedFrames } = await encodeThroughProduction({ dir: root, files: jpeg.slice(0, 37), duration, crossfade, name: `d37-${crossfade}` });
      expect(expectedFrames).toBe(300);
      const timeline = analyze(frames, 37);
      expectEveryIdentityInOrder(timeline, 37);
      expectHolds(timeline, 37, duration);
      expectBlends(timeline, 37, duration, crossfade);
    });

    test('Daily Best 100 sources at 0.1 s: 300 frames; 131 sources: 393 frames', async () => {
      const first = await encodeThroughProduction({ dir: root, files: jpeg.slice(0, 100), duration: dailyD(100), crossfade, name: `d100-${crossfade}` });
      expect(first.expectedFrames).toBe(300);
      const t100 = analyze(first.frames, 100);
      expectEveryIdentityInOrder(t100, 100);
      expectHolds(t100, 100, dailyD(100));
      const second = await encodeThroughProduction({ dir: root, files: jpeg.slice(0, 131), duration: dailyD(131), crossfade, name: `d131-${crossfade}` });
      expect(dailyD(131)).toBeCloseTo(0.1, 12);
      expect(second.expectedFrames).toBe(393);
      const t131 = analyze(second.frames, 131);
      expectEveryIdentityInOrder(t131, 131);
      expectHolds(t131, 131, dailyD(131));
    });
  });

  test('derived PNG long sequences match the same identities', async () => {
    const { frames } = await encodeThroughProduction({ dir: root, files: png, duration: ALL_D, crossfade: false, name: 'png-all' });
    expectEveryIdentityInOrder(analyze(frames, TOTAL), TOTAL);
  });

  test('a cap beyond the available frames is rejected as an undercount and cleaned by the caller', async () => {
    const files = jpeg.slice(0, 4);
    const listPath = path.join(root, 'cap.txt');
    fs.writeFileSync(listPath, buildFfmpegConcatList(files, 0.5, { crossfade: false }));
    const run = expectedFrames => encodeTimelapseVideo({
      spawn, listPath, tempOutputPath: path.join(root, 'cap.mp4'), photosLength: 4, timelapseOutputFps: FPS,
      shouldDownscaleHd: false, timelapseHdScaleFilter: 'x', expectedFrames,
      controller: new AbortController(), logger: { log: jest.fn() }
    });
    await expect(run(500)).rejects.toMatchObject({ code: 'TIMELAPSE_ENCODE_VERIFICATION' });
    await expect(run(60)).resolves.toBe(60);
  });

  test('downloadable list keeps original source paths and the terminal copies', () => {
    const list = buildFfmpegConcatList(jpeg.slice(0, 3), 0.5, { crossfade: false });
    const files = list.split('\n').filter(line => line.startsWith('file ')).map(line => line.slice(6, -1));
    expect(files).toEqual([jpeg[0], jpeg[1], jpeg[2], jpeg[2], jpeg[2]].map(file => path.resolve(file)));
    expect(list.match(/option framerate 30000/g)).toHaveLength(5);
    const withCap = buildFfmpegConcatList(jpeg.slice(0, 3), 0.5, { crossfade: false, outputFps: FPS });
    expect(withCap.split('\n').slice(0, 2)).toEqual([
      '# Encode at 30 fps with -frames:v 45; the last two entries are terminal padding',
      '# outside the output, so exact durations require that cap.'
    ]);
    expect(withCap.split('\n').filter(line => line.startsWith('file '))).toHaveLength(5);
  });

  describe('router publication with real FFmpeg', () => {
    const tPaths = { terrariumId: 'arbitrary-real', terrarium: { camera_prefix: 'CamX' } };
    let state;
    let outputDir;
    let client;
    let prepare;

    beforeEach(() => {
      outputDir = fs.mkdtempSync(path.join(root, 'out-'));
      state = { status: 'idle', outputPath: path.join(outputDir, 'timelapse.mp4'), videoUrl: '/v' };
      const coverage = {
        clock: 'camera_filename_wall_time', requested: {}, available: { count: 4 }, selected: { count: 4 },
        excludedRange: 0, encodedFrameCount: null
      };
      prepare = jest.fn(async () => ({
        photos: jpeg.slice(0, 4), encodingPhotos: jpeg.slice(0, 4), quality: { included: 4 }, coverage, cleanup: async () => {}
      }));
      const app = express();
      app.use(express.json());
      app.use((req, res, next) => { req.tPaths = tPaths; next(); });
      app.use(createTimelapseRouter({
        fs, path, spawn, createScratchDirectory: () => fs.mkdtempSync(path.join(outputDir, 'scratch-')),
        prepareRenderFrames: prepare, selectRenderFrames: jest.fn(), timelapseHdScaleFilter: 'scale=64:-2',
        timelapseOutputFps: FPS, allPhotosFrameDurationSeconds: ALL_D, parseClockToMinutes: service.parseClockToMinutes,
        buildFfmpegConcatList, getRenderState: () => state,
        findLatestGeneratedTimelapseVideo: () => null,
        getTerrariumTimelapseVideoPath: (_, name = 'timelapse.mp4') => path.join(outputDir, name),
        getTerrariumTimelapseVideoUrl: (_, name = 'timelapse.mp4') => `/videos/${name}`,
        timelapseImageUrl: () => '/poster', logger: { log: jest.fn(), error: jest.fn() }
      }));
      client = request(app);
    });

    async function settle() {
      for (let i = 0; i < 400 && state.status === 'rendering'; i++) await new Promise(resolve => setTimeout(resolve, 25));
    }

    test('publishes a verified clip, binds coverage to it, and drops it when the file is replaced', async () => {
      expect((await client.post('/api/timelapse/render').send({ mode: 'all', crossfade: false, stabilize: false })).status).toBe(200);
      const pending = (await client.get('/api/timelapse/render-status')).body;
      expect(pending.coverage?.encodedFrameCount ?? null).toBeNull();
      await settle();
      expect(state.status).toBe('idle');
      const published = (await client.get('/api/timelapse/render-status')).body;
      expect(published.coverage).toMatchObject({ selected: { count: 4 }, encodedFrameCount: 4 });
      expect(JSON.stringify(published)).not.toContain('coverageVideoIdentity');
      fs.writeFileSync(state.outputPath, 'externally replaced');
      expect((await client.get('/api/timelapse/render-status')).body.coverage).toBeNull();
    });

    test('a failed re-render keeps the prior clip but never attaches the attempted coverage', async () => {
      await client.post('/api/timelapse/render').send({ stabilize: false });
      await settle();
      const prior = fs.readFileSync(state.outputPath);
      prepare.mockRejectedValueOnce(new Error('private/path'));
      await client.post('/api/timelapse/render').send({ stabilize: false });
      await settle();
      expect(state.status).toBe('error');
      expect(state.error).toBe('Timelapse preparation or encoding failed.');
      expect(fs.readFileSync(state.outputPath).equals(prior)).toBe(true);
      expect((await client.get('/api/timelapse/render-status')).body.coverage).toBeNull();
    });
  });
});
