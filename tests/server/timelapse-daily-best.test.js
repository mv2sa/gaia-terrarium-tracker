'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const express = require('express');
const { PassThrough } = require('stream');
const request = require('supertest');
const { pathInsideDir, isWithinPath } = require('../../lib/path-safety');
const { createTimelapseService } = require('../../lib/services/timelapse');
const { createTimelapseRouter, encodeFfmpegVideo } = require('../../routes/timelapse');

describe('EX-08 daily-best Approach A quality selection and video retention', () => {
  let root, timelapseDir, outputDir, tPaths, deps, service;

  function makeFrame(dateStr, hourMin, camera = 'North') {
    const [y, m, d] = dateStr.split('-');
    const filename = path.join(timelapseDir, y, m, d, `${camera}_${y}${m}${d}${hourMin}00.jpg`);
    fs.mkdirSync(path.dirname(filename), { recursive: true });
    fs.writeFileSync(filename, `frame-${dateStr}-${hourMin}`);
    return filename;
  }

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'ex08-daily-best-'));
    timelapseDir = path.join(root, 'frames');
    outputDir = path.join(root, 'public', 'timelapse', 'arbitrary-north');
    fs.mkdirSync(timelapseDir, { recursive: true });
    fs.mkdirSync(outputDir, { recursive: true });
    tPaths = { terrariumId: 'arbitrary-north', observationsDir: path.join(root, 'notes', 'observations'), terrarium: { camera_prefix: 'North' } };
    deps = {
      fs,
      path,
      timelapseDir,
      legacyTimelapseDirs: [],
      scanFrameQuality: jest.fn(),
      stageFrames: jest.fn(async frames => ({ photos: frames.map((_, i) => path.join(root, `staged-${i}.jpg`)), cleanup: jest.fn() })),
      skippedTimelapseImageCache: new Map(),
      renderStates: new Map(),
      isWithinPath,
      pathInsideDir,
      observationJsonlPath: (dir, date) => path.join(dir, `${date}-observations.jsonl`),
      getTerrariumPaths: () => tPaths,
      resolveTerrarium: id => ({ id }),
      getTerrariumTimelapseOutputDir: () => outputDir,
      getTerrariumTimelapseVideoPath: (_, fn = 'timelapse.mp4') => path.join(outputDir, fn),
      getTerrariumTimelapseVideoUrl: (_, fn = 'timelapse.mp4') => `/timelapse/${fn}`,
      loadRegistry: () => ({ terrariums: [{ id: 'arbitrary-north', camera_prefix: 'North' }] }),
      logger: { log: jest.fn(), warn: jest.fn(), error: jest.fn() }
    };
    service = createTimelapseService(deps);
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  test('daily-best picks the argmax detail_score even when a noon frame is close behind', async () => {
    // Day 1: morning dim, crisp afternoon vs close noon
    const d1Morning = makeFrame('2026-06-01', '0800');
    const d1Noon = makeFrame('2026-06-01', '1200');
    const d1Afternoon = makeFrame('2026-06-01', '1600');
    const d1Night = makeFrame('2026-06-01', '2200');

    // Day 2: morning sharp, noon foggy
    const d2Morning = makeFrame('2026-06-02', '0900');
    const d2Noon = makeFrame('2026-06-02', '1200');

    const metricsMap = new Map([
      [d1Morning, { brightness_mean: 80, condensation_pct: 0, detail_score: 12, focus_score: 120, saturation_mean: 50, underexposed_pixel_pct: 20 }],
      [d1Noon, { brightness_mean: 80, condensation_pct: 0, detail_score: 24, focus_score: 300, saturation_mean: 50, underexposed_pixel_pct: 22 }],
      [d1Afternoon, { brightness_mean: 80, condensation_pct: 0, detail_score: 25, focus_score: 250, saturation_mean: 50, underexposed_pixel_pct: 23 }],
      [d1Night, { brightness_mean: 10, condensation_pct: 0, detail_score: 10, focus_score: 95, saturation_mean: 0, underexposed_pixel_pct: 90 }],
      [d2Morning, { brightness_mean: 80, condensation_pct: 0, detail_score: 30, focus_score: 340, saturation_mean: 50, underexposed_pixel_pct: 18 }],
      [d2Noon, { brightness_mean: 80, condensation_pct: 0, detail_score: 5, focus_score: 200, saturation_mean: 50, underexposed_pixel_pct: 25 }]
    ]);

    deps.scanFrameQuality.mockImplementation(async ({ frames, onResult }) => {
      for (const f of frames) {
        const m = metricsMap.get(f) || { brightness_mean: 80, condensation_pct: 0, detail_score: 15, focus_score: 100, saturation_mean: 50, underexposed_pixel_pct: 20 };
        await onResult({ status: 'measured', metrics: m, out_of_focus: m.focus_score < 25 }, f);
      }
    });

    const result = await service.selectRenderFrames(tPaths, { mode: 'daily-best', skipBlurry: true });
    // Day 1 winner: d1Afternoon (argmax detail_score 25 vs noon 24)
    // Day 2 winner: d2Morning (noon is foggy with detail 5 < fogThreshold 8)
    expect(result.photos).toEqual([d1Afternoon, d2Morning]);
    expect(result.frameDuration).toBe(0.5); // 2 frames -> 0.5s max cap
    expect(result.quality.included).toBe(2);
  });

  test('medium fog excluded by relative guard even when absolute fog floor is low', async () => {
    const fDarkClear = makeFrame('2026-06-03', '1000');
    const fMediumFog = makeFrame('2026-06-03', '1400');

    deps.scanFrameQuality.mockImplementation(async ({ frames, onResult }) => {
      for (const f of frames) {
        if (f === fDarkClear) {
          await onResult({ status: 'measured', metrics: { brightness_mean: 25, condensation_pct: 0, detail_score: 20, focus_score: 200, saturation_mean: 50, underexposed_pixel_pct: 0 }, out_of_focus: false }, f);
        } else {
          await onResult({ status: 'measured', metrics: { brightness_mean: 80, condensation_pct: 0, detail_score: 8.0, focus_score: 200, saturation_mean: 50, underexposed_pixel_pct: 0 }, out_of_focus: false }, f);
        }
      }
    });

    // dayMaxDetail = 20; fogFloor = max(7.5, 0.45 * 20) = 9.0
    // fMediumFog has detail 8.0 < 9.0 (even though 8.0 > DAILY_BEST_FOG_FLOOR 7.5), excluded by relative guard
    // fDarkClear has brightness_mean 25 < DAILY_BEST_DARK_FLOOR 30, excluded by dark floor
    const result = await service.selectRenderFrames(tPaths, { mode: 'daily-best' });
    expect(result.photos).toEqual([]);
    expect(result.quality.excluded_quality).toBe(2);
  });

  test('daily-best with only IR frames skips the day entirely', async () => {
    const dark1 = makeFrame('2026-06-03', '1000');
    const dark2 = makeFrame('2026-06-03', '1400');

    deps.scanFrameQuality.mockImplementation(async ({ frames, onResult }) => {
      for (const f of frames) {
        await onResult({ status: 'measured', metrics: { brightness_mean: 80, condensation_pct: 0, detail_score: 20, focus_score: 200, saturation_mean: 0, underexposed_pixel_pct: 0 }, out_of_focus: false }, f);
      }
    });

    const result = await service.selectRenderFrames(tPaths, { mode: 'daily-best' });
    expect(result.photos).toEqual([]);
    expect(result.quality.included).toBe(0);
  });

  test('daily-best with frames below darkFloor skips the day and increments excluded_quality', async () => {
    const dark1 = makeFrame('2026-06-04', '1000');
    const dark2 = makeFrame('2026-06-04', '1400');

    deps.scanFrameQuality.mockImplementation(async ({ frames, onResult }) => {
      for (const f of frames) {
        await onResult({ status: 'measured', metrics: { brightness_mean: 20, condensation_pct: 0, detail_score: 20, focus_score: 200, saturation_mean: 50, underexposed_pixel_pct: 0 }, out_of_focus: false }, f);
      }
    });

    const result = await service.selectRenderFrames(tPaths, { mode: 'daily-best' });
    expect(result.photos).toEqual([]);
    expect(result.quality.excluded_quality).toBe(2);
    expect(result.quality.included).toBe(0);
  });

  test('daily-best with only fogged frames skips the day and increments excluded_quality', async () => {
    const fog1 = makeFrame('2026-06-04', '1000');
    const fog2 = makeFrame('2026-06-04', '1400');

    deps.scanFrameQuality.mockImplementation(async ({ frames, onResult }) => {
      for (const f of frames) {
        const detail = f === fog2 ? 5.5 : 4.0;
        await onResult({ status: 'measured', metrics: { brightness_mean: 80, condensation_pct: 0, detail_score: detail, focus_score: 200, saturation_mean: 50, underexposed_pixel_pct: 0 }, out_of_focus: false }, f);
      }
    });

    const result = await service.selectRenderFrames(tPaths, { mode: 'daily-best' });
    expect(result.photos).toEqual([]);
    expect(result.quality.excluded_quality).toBe(2);
    expect(result.quality.included).toBe(0);
  });

  test('pins the inclusive boundary edges of automatic Daily Best gates', async () => {
    // dayMaxDetail = 20 -> fogFloor = max(7.5, 0.45 * 20) = 9.0
    // Edge frame at exact boundaries: saturation_mean === 8, brightness_mean === 30, detail_score === 9.0
    const edgeFrame = makeFrame('2026-06-05', '1200');
    const anchorFrame = makeFrame('2026-06-05', '1400');

    deps.scanFrameQuality.mockImplementation(async ({ frames, onResult }) => {
      for (const f of frames) {
        if (f === anchorFrame) {
          // anchor frame defines dayMaxDetail = 20, but fails dark floor (brightness 20 < 30)
          await onResult({
            status: 'measured',
            metrics: { brightness_mean: 20, condensation_pct: 0, detail_score: 20.0, focus_score: 100, saturation_mean: 20, underexposed_pixel_pct: 0 },
            out_of_focus: false
          }, f);
        } else {
          // edge frame: saturation_mean === 8, brightness_mean === 30, detail_score === 9.0 (exact fogFloor)
          await onResult({
            status: 'measured',
            metrics: { brightness_mean: 30, condensation_pct: 0, detail_score: 9.0, focus_score: 150, saturation_mean: 8, underexposed_pixel_pct: 0 },
            out_of_focus: false
          }, f);
        }
      }
    });

    const result = await service.selectRenderFrames(tPaths, { mode: 'daily-best' });
    expect(result.photos).toEqual([edgeFrame]);
    expect(result.quality.included).toBe(1);
  });

  test('omits a frame that changed after quality measurement in daily-best mode', async () => {
    const f1 = makeFrame('2026-06-06', '1200');
    const f2 = makeFrame('2026-06-07', '1200');
    deps.scanFrameQuality.mockImplementation(async ({ frames, onResult }) => {
      for (const f of frames) {
        if (f === f1) fs.appendFileSync(f1, 'mutated-after-scan');
        await onResult({ status: 'measured', metrics: { brightness_mean: 80, condensation_pct: 0, detail_score: 15, focus_score: 150, saturation_mean: 50, underexposed_pixel_pct: 20 }, out_of_focus: false }, f);
      }
    });
    const result = await service.selectRenderFrames(tPaths, { mode: 'daily-best' });
    expect(result.photos).toEqual([f2]);
    expect(result.quality.unavailable).toBe(1);
  });

  test('adaptive frame duration scales between min 0.1s and max 0.5s', () => {
    expect(service.getDailyBestFrameDuration(0)).toBe(0.5);
    expect(service.getDailyBestFrameDuration(1)).toBe(0.5);
    expect(service.getDailyBestFrameDuration(10)).toBe(0.5);
    expect(service.getDailyBestFrameDuration(20)).toBe(0.5); // 10/20 = 0.5s
    expect(service.getDailyBestFrameDuration(40)).toBe(0.25); // 10/40 = 0.25s
    expect(service.getDailyBestFrameDuration(100)).toBe(0.1); // 10/100 = 0.1s
    expect(service.getDailyBestFrameDuration(365)).toBe(0.1); // 10/365 floored at 0.1s
  });

  test('progress reporting callback emits during quality evaluation', async () => {
    makeFrame('2026-06-05', '1000');
    makeFrame('2026-06-05', '1200');
    makeFrame('2026-06-05', '1400');
    makeFrame('2026-06-05', '1600');
    makeFrame('2026-06-05', '1800');

    deps.scanFrameQuality.mockImplementation(async ({ frames, onResult }) => {
      for (const f of frames) {
        await onResult({ status: 'measured', metrics: { brightness_mean: 80, condensation_pct: 0, detail_score: 15, focus_score: 100, saturation_mean: 50, underexposed_pixel_pct: 20 }, out_of_focus: false }, f);
      }
    });

    const progressReports = [];
    await service.selectRenderFrames(tPaths, {
      mode: 'daily-best',
      onProgress: p => progressReports.push(p)
    });

    expect(progressReports.length).toBeGreaterThan(0);
    expect(progressReports[progressReports.length - 1]).toMatchObject({
      phase: 'evaluating',
      pct: expect.any(Number),
      action: expect.stringContaining('Evaluating photo quality')
    });
  });

  test('progress reporting reflects cached frames count and proportion', async () => {
    makeFrame('2026-06-05', '1000');
    makeFrame('2026-06-05', '1200');

    deps.scanFrameQuality.mockImplementationOnce(async ({ frames, onResult }) => {
      for (const f of frames) {
        await onResult({ status: 'measured', metrics: { brightness_mean: 80, condensation_pct: 0, detail_score: 15, focus_score: 100, saturation_mean: 50, underexposed_pixel_pct: 20 }, out_of_focus: false }, f, {
          cached: true, cachedCount: 2, uncachedCount: 0, totalCount: 2
        });
      }
    });

    const allCachedReports = [];
    await service.selectRenderFrames(tPaths, {
      mode: 'daily-best',
      onProgress: p => allCachedReports.push(p)
    });
    expect(allCachedReports[allCachedReports.length - 1]).toMatchObject({
      pct: 35,
      action: expect.stringContaining('all 2 frames cached')
    });

    deps.scanFrameQuality.mockImplementationOnce(async ({ frames, onResult }) => {
      const arr = Array.from(frames);
      await onResult({ status: 'measured', metrics: { brightness_mean: 80, condensation_pct: 0, detail_score: 15, focus_score: 100, saturation_mean: 50, underexposed_pixel_pct: 20 }, out_of_focus: false }, arr[0], {
        cached: true, cachedCount: 1, uncachedCount: 1, totalCount: 2
      });
      await onResult({ status: 'measured', metrics: { brightness_mean: 80, condensation_pct: 0, detail_score: 15, focus_score: 100, saturation_mean: 50, underexposed_pixel_pct: 20 }, out_of_focus: false }, arr[1], {
        cached: false, cachedCount: 1, uncachedCount: 1, totalCount: 2
      });
    });

    const partialReports = [];
    await service.selectRenderFrames(tPaths, {
      mode: 'daily-best',
      onProgress: p => partialReports.push(p)
    });
    expect(partialReports[partialReports.length - 1]).toMatchObject({
      pct: 35,
      action: expect.stringContaining('1 cached, scanning 1 of 1 new frames')
    });
  });

  test('disqualifies daytime frames with fog and skips fully fogged days without fallback', async () => {
    const d1Fog = makeFrame('2026-06-05', '1100');
    const d1Clean1 = makeFrame('2026-06-05', '1200');
    const d1Clean2 = makeFrame('2026-06-05', '1300');
    const d2FogHeavy = makeFrame('2026-06-06', '1000');
    const d2FogLight = makeFrame('2026-06-06', '1200');
    const d3Clean = makeFrame('2026-06-07', '1200');

    deps.scanFrameQuality.mockImplementation(async ({ frames, onResult }) => {
      const map = new Map([
        [d1Fog, { brightness_mean: 80, condensation_pct: 0, detail_score: 4.5, focus_score: 250, saturation_mean: 50, underexposed_pixel_pct: 15 }],
        [d1Clean1, { brightness_mean: 80, condensation_pct: 85, detail_score: 18, focus_score: 180, saturation_mean: 50, underexposed_pixel_pct: 20 }],
        [d1Clean2, { brightness_mean: 80, condensation_pct: 90, detail_score: 22, focus_score: 220, saturation_mean: 50, underexposed_pixel_pct: 15 }],
        [d2FogHeavy, { brightness_mean: 80, condensation_pct: 0, detail_score: 2.0, focus_score: 200, saturation_mean: 50, underexposed_pixel_pct: 10 }],
        [d2FogLight, { brightness_mean: 80, condensation_pct: 0, detail_score: 4.5, focus_score: 150, saturation_mean: 50, underexposed_pixel_pct: 10 }],
        [d3Clean, { brightness_mean: 80, condensation_pct: 0, detail_score: 20, focus_score: 190, saturation_mean: 50, underexposed_pixel_pct: 10 }]
      ]);
      for (const f of frames) {
        const m = map.get(f);
        await onResult({ status: 'measured', metrics: m, out_of_focus: false }, f);
      }
    });

    const result = await service.selectRenderFrames(tPaths, {
      mode: 'daily-best',
      fogThreshold: 8
    });

    // Day 1: d1Clean2 (22 > 18, fog 4.5 excluded); Day 2: all fogged, day skipped; Day 3: d3Clean
    expect(result.photos).toHaveLength(2);
    expect(result.photos[0]).toBe(d1Clean2);
    expect(result.photos[1]).toBe(d3Clean);
    // Day 1's fogged frame and both of Day 2's frames are quality rejections; Day 1's other
    // qualifying frame is an intentionally unchosen alternative, not a quality failure.
    expect(result.quality).toMatchObject({ excluded_quality: 3, excluded_sampling: 1, excluded_timestamp: 0, included: 2 });
  });

  test('picks crispest morning frame over softer midday frame without prime window bias', async () => {
    const crispMorning = makeFrame('2026-06-08', '0830');
    const softMidday = makeFrame('2026-06-08', '1230');

    deps.scanFrameQuality.mockImplementationOnce(async ({ frames, onResult }) => {
      await onResult({ status: 'measured', metrics: { brightness_mean: 80, condensation_pct: 0, detail_score: 25, focus_score: 300, saturation_mean: 50, underexposed_pixel_pct: 0 }, out_of_focus: false }, crispMorning);
      await onResult({ status: 'measured', metrics: { brightness_mean: 80, condensation_pct: 0, detail_score: 19, focus_score: 280, saturation_mean: 50, underexposed_pixel_pct: 0 }, out_of_focus: false }, softMidday);
    });

    const result = await service.selectRenderFrames(tPaths, { mode: 'daily-best' });
    expect(result.photos).toEqual([crispMorning]);
  });

  test('ranks comparable frames by detail_score then focus_score then photo name', async () => {
    const fHighFocus = makeFrame('2026-06-09', '1500');
    const fLowFocus = makeFrame('2026-06-09', '1730');

    deps.scanFrameQuality.mockImplementationOnce(async ({ frames, onResult }) => {
      await onResult({ status: 'measured', metrics: { brightness_mean: 80, condensation_pct: 0, detail_score: 20, focus_score: 250, saturation_mean: 50, underexposed_pixel_pct: 0 }, out_of_focus: false }, fHighFocus);
      await onResult({ status: 'measured', metrics: { brightness_mean: 80, condensation_pct: 0, detail_score: 20, focus_score: 200, saturation_mean: 50, underexposed_pixel_pct: 0 }, out_of_focus: false }, fLowFocus);
    });

    const result = await service.selectRenderFrames(tPaths, { mode: 'daily-best' });
    expect(result.photos).toEqual([fHighFocus]);
  });

  test('pickDailyBestFrames skips undated frames and selects highest detail', async () => {
    const earlier = makeFrame('2026-06-10', '1000');
    const crisp = makeFrame('2026-06-10', '1400');
    const undated = path.join(timelapseDir, 'undated.jpg');
    fs.writeFileSync(undated, 'bytes');

    deps.scanFrameQuality.mockImplementationOnce(async ({ frames, onResult }) => {
      await onResult({ status: 'measured', metrics: { brightness_mean: 80, condensation_pct: 0, detail_score: 18, focus_score: 200, saturation_mean: 50, underexposed_pixel_pct: 0 }, out_of_focus: false }, earlier);
      await onResult({ status: 'measured', metrics: { brightness_mean: 80, condensation_pct: 0, detail_score: 26, focus_score: 200, saturation_mean: 50, underexposed_pixel_pct: 0 }, out_of_focus: false }, crisp);
      await onResult({ status: 'measured', metrics: { brightness_mean: 80, condensation_pct: 0, detail_score: 20, focus_score: 200, saturation_mean: 50, underexposed_pixel_pct: 0 }, out_of_focus: false }, undated);
    });

    const result = await service.selectRenderFrames(tPaths, { mode: 'daily-best' });
    expect(result.photos).toContain(crisp);
    expect(result.photos).not.toContain(undated);
  });

  test('pickDailyBestFrames selects highest detail regardless of range and breaks ties', () => {
    const measurements = new Map([
      ['undated.jpg', { metrics: { brightness_mean: 80, condensation_pct: 0, detail_score: 15, focus_score: 100, saturation_mean: 50, underexposed_pixel_pct: 10 }, out_of_focus: false }],
      ['/2026/06/10/loose.jpg', { metrics: { brightness_mean: 80, condensation_pct: 0, detail_score: 15, focus_score: 100, saturation_mean: 50, underexposed_pixel_pct: 10 }, out_of_focus: false }],
      ['/2026/06/10/North_20260610120000.jpg', { metrics: { brightness_mean: 80, condensation_pct: 0, detail_score: 20, focus_score: 200, saturation_mean: 50, underexposed_pixel_pct: 10 }, out_of_focus: false }],
      ['/2026/06/10/North_20260610180000.jpg', { metrics: { brightness_mean: 80, condensation_pct: 0, detail_score: 25, focus_score: 250, saturation_mean: 50, underexposed_pixel_pct: 10 }, out_of_focus: false }]
    ]);

    const defaultPick = service.pickDailyBestFrames({
      measurements, quality: { excluded_quality: 0 }
    });
    expect(defaultPick).toContain('/2026/06/10/North_20260610180000.jpg');

    const tieMap = new Map([
      ['/2026/06/11/North_20260611083000.jpg', { metrics: { brightness_mean: 80, condensation_pct: 0, detail_score: 20, focus_score: 150, saturation_mean: 50, underexposed_pixel_pct: 10 }, out_of_focus: false }],
      ['/2026/06/11/North_20260611163000.jpg', { metrics: { brightness_mean: 80, condensation_pct: 0, detail_score: 20, focus_score: 220, saturation_mean: 50, underexposed_pixel_pct: 10 }, out_of_focus: false }]
    ]);
    const tiePick = service.pickDailyBestFrames({
      measurements: tieMap, quality: { excluded_quality: 0 }
    });
    expect(tiePick).toEqual(['/2026/06/11/North_20260611163000.jpg']);
  });

  test('pickDailyBestFrames breaks ties by photo.localeCompare and skips days with empty daylight', () => {
    const tieMap = new Map([
      ['/2026/06/12/North_20260612120000_b.jpg', { metrics: { brightness_mean: 80, condensation_pct: 0, detail_score: 20, focus_score: 200, saturation_mean: 50, underexposed_pixel_pct: 10 }, out_of_focus: false }],
      ['/2026/06/12/North_20260612120000_a.jpg', { metrics: { brightness_mean: 80, condensation_pct: 0, detail_score: 20, focus_score: 200, saturation_mean: 50, underexposed_pixel_pct: 10 }, out_of_focus: false }]
    ]);
    const tiePick = service.pickDailyBestFrames({
      measurements: tieMap, quality: { excluded_quality: 0 }
    });
    expect(tiePick).toEqual(['/2026/06/12/North_20260612120000_a.jpg']);

    const emptyDayMap = new Map([
      ['/2026/06/14/North_20260614120000.jpg', { metrics: null, out_of_focus: false }]
    ]);
    const emptyDayPick = service.pickDailyBestFrames({
      measurements: emptyDayMap, quality: { excluded_quality: 0 }
    });
    expect(emptyDayPick).toEqual([]);
  });

  describe('video retention (list and delete)', () => {
    test('lists saved videos sorted by modification time', () => {
      fs.writeFileSync(path.join(outputDir, 'timelapse.mp4'), 'default-video');
      fs.writeFileSync(path.join(outputDir, 'timelapse_2026-07-01.mp4'), 'dated-video-1');
      fs.writeFileSync(path.join(outputDir, 'timelapse_2026-08-01.mp4'), 'dated-video-2');
      fs.writeFileSync(path.join(outputDir, 'unrelated.txt'), 'not-a-video');

      const videos = service.listGeneratedTimelapseVideos('arbitrary-north');
      expect(videos).toHaveLength(3);
      const names = videos.map(v => v.filename);
      expect(names).toContain('timelapse.mp4');
      expect(names).toContain('timelapse_2026-07-01.mp4');
      expect(names).toContain('timelapse_2026-08-01.mp4');
      expect(names).not.toContain('unrelated.txt');
    });

    test('deletes a selected generated video file safely', () => {
      const target = path.join(outputDir, 'timelapse_2026-07-15.mp4');
      fs.writeFileSync(target, 'video-bytes');
      expect(fs.existsSync(target)).toBe(true);

      const res = service.deleteGeneratedTimelapseVideo('arbitrary-north', 'timelapse_2026-07-15.mp4');
      expect(res).toEqual({ deleted: true, filename: 'timelapse_2026-07-15.mp4' });
      expect(fs.existsSync(target)).toBe(false);
    });

    test('rejects invalid or traversal video filenames', () => {
      expect(() => service.deleteGeneratedTimelapseVideo('arbitrary-north', '../../etc/passwd'))
        .toThrow('Invalid timelapse video filename');
      expect(() => service.deleteGeneratedTimelapseVideo('arbitrary-north', 'source.jpg'))
        .toThrow('Invalid timelapse video filename');
      expect(() => service.deleteGeneratedTimelapseVideo('arbitrary-north', 'timelapse_absent.mp4'))
        .toThrow('Timelapse video not found');

      const unsafeService = createTimelapseService({
        ...deps,
        pathInsideDir: () => false
      });
      expect(() => unsafeService.deleteGeneratedTimelapseVideo('arbitrary-north', 'timelapse.mp4'))
        .toThrow('Unsafe timelapse video path');
    });

    test('listGeneratedTimelapseVideos handles missing directory and non-regular files', () => {
      const missingService = createTimelapseService({
        ...deps,
        getTerrariumTimelapseOutputDir: () => path.join(root, 'nonexistent-output')
      });
      expect(missingService.listGeneratedTimelapseVideos('arbitrary-north')).toEqual([]);

      const readdirFailService = createTimelapseService({
        ...deps,
        fs: { ...fs, readdirSync: () => { throw new Error('EACCES'); } }
      });
      expect(readdirFailService.listGeneratedTimelapseVideos('arbitrary-north')).toEqual([]);

      // Directory named timelapse_dir.mp4
      const dirNamedMp4 = path.join(outputDir, 'timelapse_dir.mp4');
      fs.mkdirSync(dirNamedMp4, { recursive: true });
      expect(service.listGeneratedTimelapseVideos('arbitrary-north').some(v => v.filename === 'timelapse_dir.mp4')).toBe(false);

      const unsafeService = createTimelapseService({
        ...deps,
        pathInsideDir: () => false
      });
      expect(unsafeService.listGeneratedTimelapseVideos('arbitrary-north')).toEqual([]);
    });

    test('HTTP GET and DELETE endpoints for videos with edge cases', async () => {
      const state = { status: 'idle', outputPath: path.join(outputDir, 'timelapse_to_delete.mp4'), videoUrl: '/timelapse/timelapse_to_delete.mp4' };
      fs.writeFileSync(path.join(outputDir, 'timelapse_to_delete.mp4'), 'bytes');
      let accepting = true;
      const runtimeLifecycle = {
        isAccepting: () => accepting,
        registerCancellation: jest.fn(),
        registerResource: jest.fn(),
        run: jest.fn(async (_name, fn) => fn())
      };
      const app = express();
      app.use(express.json());
      app.use((req, _res, next) => { req.tPaths = tPaths; next(); });
      app.use(createTimelapseRouter({
        fs, path,
        runtimeLifecycle,
        selectRenderFrames: service.selectRenderFrames,
        parseClockToMinutes: service.parseClockToMinutes,
        buildFfmpegConcatList: service.buildFfmpegConcatList,
        allPhotosFrameDurationSeconds: 1 / 30,
        getDailyBestFrameDuration: service.getDailyBestFrameDuration,
        getTerrariumTimelapseVideoPath: deps.getTerrariumTimelapseVideoPath,
        getTerrariumTimelapseVideoUrl: deps.getTerrariumTimelapseVideoUrl,
        listGeneratedTimelapseVideos: service.listGeneratedTimelapseVideos,
        deleteGeneratedTimelapseVideo: service.deleteGeneratedTimelapseVideo,
        getRenderState: () => state,
        logger: { log: jest.fn(), error: jest.fn() }
      }));

      // GET videos
      const listRes = await request(app).get('/api/timelapse/videos');
      expect(listRes.status).toBe(200);
      expect(listRes.body.videos.some(v => v.filename === 'timelapse_to_delete.mp4')).toBe(true);

      // DELETE video during shutdown
      accepting = false;
      const shutdownRes = await request(app).delete('/api/timelapse/videos/timelapse_to_delete.mp4');
      expect(shutdownRes.status).toBe(503);
      accepting = true;

      // DELETE video success
      const version = listRes.body.videos.find(video => video.filename === 'timelapse_to_delete.mp4').version;
      const delRes = await request(app).delete('/api/timelapse/videos/timelapse_to_delete.mp4').send({ version });
      expect(delRes.status).toBe(200);
      expect(delRes.body).toEqual({ deleted: true, filename: 'timelapse_to_delete.mp4' });
      expect(fs.existsSync(path.join(outputDir, 'timelapse_to_delete.mp4'))).toBe(false);
      expect(state.outputPath).toBeNull();
      expect(state.videoUrl).toBeNull();

      // DELETE video when active output is different
      fs.writeFileSync(path.join(outputDir, 'timelapse_different.mp4'), 'bytes');
      state.outputPath = path.join(outputDir, 'timelapse_active.mp4');
      state.videoUrl = '/timelapse/timelapse_active.mp4';
      const listed = (await request(app).get('/api/timelapse/videos')).body.videos;
      const other = listed.find(video => video.filename === 'timelapse_different.mp4');
      const diffDel = await request(app).delete('/api/timelapse/videos/timelapse_different.mp4').send({ version: other.version });
      expect(diffDel.status).toBe(200);
      expect(state.outputPath).toBe(path.join(outputDir, 'timelapse_active.mp4'));

    // GET and selectionOptions threshold coverage
    const listResThresholds = await request(app).get('/api/timelapse-candidates/ffmpeg-list?mode=daily-best&blurThreshold=40&darkThreshold=50');
    expect(listResThresholds.status).toBe(200);
    const listResHighBlur = await request(app).get('/api/timelapse-candidates/ffmpeg-list?mode=daily-best&blurThreshold=220');
    expect(listResHighBlur.status).toBe(200);
    const listResInvalid = await request(app).get('/api/timelapse-candidates/ffmpeg-list?mode=all&blurThreshold=abc&darkThreshold=xyz');
    expect(listResInvalid.status).toBe(200);

      // DELETE nonexistent
      const notFoundRes = await request(app).delete('/api/timelapse/videos/timelapse_nonexistent.mp4').send({ version });
      expect(notFoundRes.status).toBe(404);

      // DELETE invalid name
      const invalidRes = await request(app).delete('/api/timelapse/videos/not_a_timelapse.txt');
      expect(invalidRes.status).toBe(400);

      // DELETE demo mode rejection
      const demoApp = express();
      demoApp.use((req, _res, next) => { req.tPaths = { ...tPaths, demo: true }; next(); });
      demoApp.use(createTimelapseRouter({
        fs, path,
        isDemoTerrariumId: () => true,
        getTerrariumTimelapseVideoPath: deps.getTerrariumTimelapseVideoPath,
        getTerrariumTimelapseVideoUrl: deps.getTerrariumTimelapseVideoUrl,
        getRenderState: () => state,
        logger: { log: jest.fn(), error: jest.fn() }
      }));
      const demoDel = await request(demoApp).delete('/api/timelapse/videos/timelapse.mp4');
      expect(demoDel.status).toBe(409);

      // GET demo mode videos
      const demoGet = await request(demoApp).get('/api/timelapse/videos');
      expect(demoGet.status).toBe(200);
      expect(Array.isArray(demoGet.body.videos)).toBe(true);

      // DELETE unexpected error
      const brokenApp = express();
      brokenApp.use(express.json());
      brokenApp.use((req, _res, next) => { req.tPaths = tPaths; next(); });
      brokenApp.use(createTimelapseRouter({
        fs, path,
        getTerrariumTimelapseVideoPath: deps.getTerrariumTimelapseVideoPath,
        getTerrariumTimelapseVideoUrl: deps.getTerrariumTimelapseVideoUrl,
        listGeneratedTimelapseVideos: service.listGeneratedTimelapseVideos,
        deleteGeneratedTimelapseVideo: () => { throw new Error('disk-crash'); },
        getRenderState: () => state,
        logger: { log: jest.fn(), error: jest.fn() }
      }));
      fs.writeFileSync(path.join(outputDir, 'timelapse_fail.mp4'), 'bytes');
      const failedClip = (await request(brokenApp).get('/api/timelapse/videos')).body.videos.find(v => v.filename === 'timelapse_fail.mp4');
      const brokenDel = await request(brokenApp).delete('/api/timelapse/videos/timelapse_fail.mp4').send({ version: failedClip.version });
      expect(brokenDel.status).toBe(500);

      // DELETE missing function
      const noFnApp = express();
      noFnApp.use((req, _res, next) => { req.tPaths = tPaths; next(); });
      noFnApp.use(createTimelapseRouter({
        fs, path,
        getTerrariumTimelapseVideoPath: deps.getTerrariumTimelapseVideoPath,
        getTerrariumTimelapseVideoUrl: deps.getTerrariumTimelapseVideoUrl,
        deleteGeneratedTimelapseVideo: null,
        getRenderState: () => state,
        logger: { log: jest.fn(), error: jest.fn() }
      }));
      const noFnDel = await request(noFnApp).delete('/api/timelapse/videos/timelapse_fail.mp4');
      expect(noFnDel.status).toBe(500);
    });

    test('encodeFfmpegVideo aborts immediately if signal was already aborted', async () => {
      const controller = new AbortController();
      controller.abort();
      const spawn = jest.fn(() => ({
        stderr: { resume: jest.fn() },
        stdout: { resume: jest.fn() },
        kill: jest.fn(),
        once: jest.fn((event, cb) => { if (event === 'close') cb(1); })
      }));
      await expect(encodeFfmpegVideo({
        spawn,
        listPath: '/tmp/list.txt',
        tempOutputPath: '/tmp/out.mp4',
        photosLength: 1,
        timelapseOutputFps: 30,
        shouldDownscaleHd: false,
        timelapseHdScaleFilter: 'scale=hd',
        controller,
        logger: { log: jest.fn() }
      })).rejects.toThrow();
    });

    test('encodeFfmpegVideo appends minterpolate filter when crossfade is true and photosLength > 1', async () => {
      const controller = new AbortController();
      let spawnedArgs;
      const stdout = new PassThrough();
      const child = {
        stderr: { resume: jest.fn() },
        stdout,
        kill: jest.fn(),
        // Like a real child, close follows the end of the stdout stream.
        once: jest.fn((event, cb) => {
          if (event === 'close') stdout.once('end', () => cb(0));
        })
      };
      const spawn = jest.fn((cmd, args) => {
        spawnedArgs = args;
        stdout.end('frame=300\nprogress=end\n');
        return child;
      });

      await encodeFfmpegVideo({
        spawn,
        listPath: '/tmp/list.txt',
        tempOutputPath: '/tmp/out.mp4',
        photosLength: 10,
        timelapseOutputFps: 30,
        shouldDownscaleHd: false,
        timelapseHdScaleFilter: 'scale=hd',
        crossfade: true,
        totalVideoFrames: 300,
        controller,
        logger: { log: jest.fn() }
      });

      const vfIndex = spawnedArgs.indexOf('-vf');
      expect(spawnedArgs[vfIndex + 1]).toContain('minterpolate=fps=30:mi_mode=blend:scd=none');
    });

    test('encodeFfmpegVideo streams progress callbacks as stdout emits frame lines', async () => {
      const controller = new AbortController();
      const stdout = new PassThrough();
      const child = {
        stderr: { resume: jest.fn() },
        stdout,
        kill: jest.fn(),
        once: jest.fn((event, cb) => {
          if (event === 'close') stdout.once('end', () => cb(0));
        })
      };
      const spawn = jest.fn(() => child);
      const onProgress = jest.fn();

      const encodePromise = encodeFfmpegVideo({
        spawn,
        listPath: '/tmp/list.txt',
        tempOutputPath: '/tmp/out.mp4',
        photosLength: 10,
        timelapseOutputFps: 30,
        shouldDownscaleHd: false,
        timelapseHdScaleFilter: 'scale=hd',
        onProgress,
        totalVideoFrames: 25,
        controller,
        logger: { log: jest.fn() }
      });

      stdout.write('frame= 10\nfps=60.0\n');
      stdout.write('frame= 25\nfps=60.0\nprogress=end\n');
      stdout.end();

      await encodePromise;
      expect(onProgress).toHaveBeenCalledWith(10);
      expect(onProgress).toHaveBeenCalledWith(25);
    });

    test('render background progress callback updates renderState', async () => {
      let capturedProgress;
      const progressState = { status: 'idle' };
      const progressApp = express();
      progressApp.use((req, res, next) => { req.tPaths = tPaths; next(); });
      progressApp.use(createTimelapseRouter({
        ...deps,
        parseClockToMinutes: service.parseClockToMinutes,
        getRenderState: () => progressState,
        prepareRenderFrames: async (_scope, opts) => {
          capturedProgress = opts.onProgress;
          opts.onProgress({ pct: 50, action: 'testing', phase: 'evaluating' });
          opts.onProgress();
          return { photos: [], quality: {}, encodingPhotos: [], cleanup: jest.fn() };
        }
      }));
      const res = await request(progressApp).post('/api/timelapse/render').send({});
      expect(res.status).toBe(200);
      await new Promise(resolve => setTimeout(resolve, 50));
      expect(typeof capturedProgress).toBe('function');
      expect(progressState.status).toBe('error');
    });
  });
});
