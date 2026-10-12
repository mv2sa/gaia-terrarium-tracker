'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { createTimelapseService } = require('../lib/services/timelapse');
const { createTimelapseFrameStaging } = require('../lib/timelapse-frame-staging');
const { spaciousStatfs } = require('./helpers/timelapse-test-space');

describe('raw frame selection', () => {
  let root, timelapseDir, observationsDir, tPaths, service, scanFrameQuality, deps;
  const measured = (focus = false, brightness = 50, overrides = {}) => ({
    status: 'measured',
    reason: null,
    metrics: {
      brightness_mean: brightness,
      condensation_pct: 1.0,
      detail_score: 15.0,
      focus_score: 150,
      saturation_mean: 50.0,
      underexposed_pixel_pct: 0,
      ...overrides
    },
    out_of_focus: focus
  });
  function frame(hour, camera = 'North', day = '18') {
    const filename = path.join(timelapseDir, '2026', '06', day, `${camera}_202606${day}${hour}0000.jpg`);
    fs.mkdirSync(path.dirname(filename), { recursive: true });
    fs.writeFileSync(filename, 'synthetic frame');
    return filename;
  }
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'quality-selection-'));
    timelapseDir = path.join(root, 'frames');
    observationsDir = path.join(root, 'notes', 'observations');
    fs.mkdirSync(timelapseDir);
    tPaths = { terrariumId: 'arbitrary-north', observationsDir, terrarium: { camera_prefix: 'North' } };
    scanFrameQuality = jest.fn(async ({ frames, onResult }) => {
      for (const photo of frames) await onResult(measured(), photo);
    });
    deps = { fs, path, timelapseDir, legacyTimelapseDirs: [], scanFrameQuality,
      skippedTimelapseImageCache: new Map(), renderStates: new Map(),
      isWithinPath: (parent, child) => {
        const relative = path.relative(parent, child);
        return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
      },
      observationJsonlPath: (dir, date) => path.join(dir, `${date}-observations.jsonl`),
      getTerrariumPaths: () => tPaths,
      loadRegistry: () => ({ terrariums: [
        { id: 'arbitrary-north', camera_prefix: 'North' },
        { id: 'arbitrary-south', camera_prefix: 'South' }
      ] }), logger: { log: jest.fn(), warn: jest.fn() } };
    service = createTimelapseService(deps);
  });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  test('fresh frames without observations are measured in sorted order, after ownership/date/time filtering', async () => {
    const later = frame('14');
    const earlier = frame('13');
    frame('12'); frame('13', 'South'); frame('13', 'North', '19');
    const result = await service.selectRenderFrames(tPaths, {
      range: { startDate: '2026-06-18', endDate: '2026-06-18', startMinute: 780, endMinute: 840 }
    });
    expect(result.photos).toEqual([earlier, later]);
    expect(result.quality).toEqual({ enabled: true, considered: 2, excluded_legacy: 0,
      excluded_quality: 0, excluded_sampling: 0, excluded_timestamp: 0, unavailable: 0, included: 2 });
    expect(scanFrameQuality).toHaveBeenCalledTimes(1);
    expect(fs.existsSync(observationsDir)).toBe(false);
  });

  test('disabled quality never reads historical files or launches the worker', async () => {
    const photo = frame('13');
    const result = await service.selectRenderFrames(tPaths, { darkEnabled: false, blurEnabled: false, fogEnabled: false });
    expect(result.photos).toEqual([photo]);
    expect(result.quality.enabled).toBe(false);
    expect(scanFrameQuality).not.toHaveBeenCalled();
  });

  test('legacy string skipBlurry false disables all quality filters in selectRenderFrames', async () => {
    const photo = frame('13');
    const result = await service.selectRenderFrames(tPaths, { skipBlurry: 'false' });
    expect(result.photos).toEqual([photo]);
    expect(result.quality.enabled).toBe(false);
    expect(scanFrameQuality).not.toHaveBeenCalled();
  });

  test('uses raw focus classification even when rounded score is 120; dark exclusion is strictly below darkFloor at 30', async () => {
    const photos = ['10', '11', '12', '13'].map(hour => frame(hour));
    const outcomes = [measured(true), measured(false, 29.99), measured(false, 30),
      { status: 'unavailable', metrics: null, out_of_focus: null }];
    scanFrameQuality.mockImplementation(async ({ frames, onResult }) => {
      let i = 0;
      for (const photo of frames) await onResult(outcomes[i++], photo);
    });
    const result = await service.selectRenderFrames(tPaths);
    expect(result.photos).toEqual([photos[2]]);
    expect(result.quality).toEqual({
      enabled: true, considered: 4, excluded_legacy: 0, excluded_quality: 2, excluded_sampling: 0,
      excluded_timestamp: 0, unavailable: 1, included: 1
    });
  });

  test('retains exact read-only historical blur/dark/zone/fog/cond exclusions', async () => {
    const entries = [
      { sharpness: { status: 'BLURRY' } }, { color: { dark_pct: 35 } },
      { zones: { a: { mean: 89.999 } } }, { condensation: { fog_pct: 20 } },
      { condensation: { top_condensation_pct: 20 } },
      { sharpness: { status: 'measured', score: 1 }, color: { dark_pct: 34.9999 },
        zones: { a: { mean: 90 } }, condensation: { fog_pct: 19.999, top_condensation_pct: 19.999 } }
    ].map((entry, index) => ({ ...entry, image: frame(String(10 + index)) }));
    fs.mkdirSync(observationsDir, { recursive: true });
    const filename = path.join(observationsDir, '2026-06-18-observations.jsonl');
    const contents = '\ninvalid-json\n' + entries.map(entry => JSON.stringify(entry)).join('\n') + '\n';
    fs.writeFileSync(filename, contents);
    const result = await service.selectRenderFrames(tPaths);
    expect(result.photos).toEqual([entries[5].image]);
    expect(result.quality.excluded_legacy).toBe(5);
    expect(fs.readFileSync(filename, 'utf8')).toBe(contents);
    expect([...service.getSkippedTimelapseImagePaths(tPaths)]).toHaveLength(5);
  });

  test('rejects symlink files, symlink parents, invalid filenames and paths outside the root', async () => {
    const good = frame('13');
    const link = frame('14');
    fs.unlinkSync(link);
    fs.symlinkSync(good, link);
    fs.symlinkSync(path.dirname(good), path.join(timelapseDir, 'linked'));
    fs.writeFileSync(path.join(timelapseDir, 'invalid.jpg'), 'invalid');
    fs.mkdirSync(path.join(timelapseDir, 'directory.jpg'));
    expect((await service.selectRenderFrames(tPaths)).photos).toEqual([good]);
    expect(service.getAllPhotosRecursive(root, 'North', tPaths.terrariumId)).toEqual([]);
    fs.renameSync(timelapseDir, path.join(root, 'real-frames'));
    fs.symlinkSync(path.join(root, 'real-frames'), timelapseDir);
    expect((await service.selectRenderFrames(tPaths)).photos).toEqual([]);
  });

  test('omits a changing frame and rechecks earlier frames after the scan', async () => {
    const first = frame('12'), second = frame('13'), third = frame('14');
    scanFrameQuality.mockImplementation(async ({ onResult }) => {
      await onResult(measured(), first);
      fs.appendFileSync(second, 'changed');
      await onResult(measured(), second);
      fs.appendFileSync(first, 'changed later');
      await onResult(measured(), third);
    });
    const result = await service.selectRenderFrames(tPaths);
    expect(result.photos).toEqual([third]);
    expect(result.quality.unavailable).toBe(2);
  });

  test('all unavailable and worker failures reject rather than falling back to unfiltered frames', async () => {
    frame('13');
    scanFrameQuality.mockImplementation(async ({ frames, onResult }) => {
      for (const photo of frames) await onResult({ status: 'unavailable' }, photo);
    });
    await expect(service.selectRenderFrames(tPaths)).rejects.toMatchObject({
      message: 'All timelapse frames are unavailable.', quality: { unavailable: 1, included: 0 }
    });
    scanFrameQuality.mockRejectedValue(new Error('worker failed'));
    await expect(service.selectRenderFrames(tPaths)).rejects.toThrow('worker failed');
  });

  test('no matching frames does not spawn; unknown explicit scope and registry faults fail closed', async () => {
    frame('13');
    expect((await service.selectRenderFrames(tPaths, { range: { startDate: '2030-01-01' } })).photos).toEqual([]);
    expect(scanFrameQuality).not.toHaveBeenCalled();
    await expect(service.selectRenderFrames({ ...tPaths, terrariumId: 'unknown' })).rejects.toThrow('Unknown');
    const broken = createTimelapseService({ ...deps, loadRegistry: () => { throw new Error('registry unavailable'); } });
    await expect(broken.selectRenderFrames(tPaths)).rejects.toThrow('registry unavailable');
  });

  test('aborts before and after measurement', async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(service.selectRenderFrames(tPaths, { signal: controller.signal })).rejects.toThrow('aborted');
    frame('13');
    const active = new AbortController();
    scanFrameQuality.mockImplementation(async () => active.abort());
    await expect(service.selectRenderFrames(tPaths, { signal: active.signal })).rejects.toThrow('aborted');
  });

  test('historically excluded-only selection skips the worker and retains empty-selection counts', async () => {
    const photo = frame('13');
    fs.mkdirSync(observationsDir, { recursive: true });
    fs.writeFileSync(path.join(observationsDir, '2026-06-18-observations.jsonl'),
      JSON.stringify({ image: photo, sharpness: { status: 'blurry' } }) + '\n');
    const result = await service.selectRenderFrames(tPaths);
    expect(result.photos).toEqual([]);
    expect(result.quality).toMatchObject({ considered: 1, excluded_legacy: 1, unavailable: 0, included: 0 });
    expect(scanFrameQuality).not.toHaveBeenCalled();
  });

  test('a frame removed during scanning is unavailable, never an unfiltered fallback', async () => {
    const photo = frame('13');
    scanFrameQuality.mockImplementation(async ({ onResult }) => {
      fs.unlinkSync(photo);
      await onResult(measured(), photo);
    });
    await expect(service.selectRenderFrames(tPaths)).rejects.toThrow('All timelapse frames are unavailable');
  });

  test('filesystem permission faults propagate instead of appearing to be an empty archive', async () => {
    frame('13');
    const fault = Object.assign(new Error('Permission denied'), { code: 'EACCES' });
    const broken = createTimelapseService({ ...deps, fs: { ...fs, lstatSync: () => { throw fault; } } });
    await expect(broken.selectRenderFrames(tPaths)).rejects.toBe(fault);
  });

  test('quality rejection of every frame is a valid empty selection, not all-unavailable', async () => {
    frame('13');
    scanFrameQuality.mockImplementation(async ({ frames, onResult }) => {
      for (const photo of frames) await onResult(measured(true), photo);
    });
    expect(await service.selectRenderFrames(tPaths)).toMatchObject({ photos: [],
      quality: { excluded_quality: 1, unavailable: 0, included: 0 } });
  });

  test('resolves ownership from the explicit ID even without a camera object', async () => {
    const photo = frame('13');
    expect((await service.selectRenderFrames({ terrariumId: tPaths.terrariumId, observationsDir })).photos)
      .toEqual([photo]);
    await expect(service.selectRenderFrames({ observationsDir })).rejects.toThrow('Unknown');
  });

  test('a frame disappearing between enumeration and identity capture is counted unavailable', async () => {
    const photo = frame('13');
    const racing = createTimelapseService({ ...deps, fs: { ...fs,
      existsSync: filename => {
        if (filename === observationsDir) fs.unlinkSync(photo);
        return fs.existsSync(filename);
      }
    } });
    await expect(racing.selectRenderFrames(tPaths)).rejects.toMatchObject({
      code: 'TIMELAPSE_FRAMES_UNAVAILABLE', quality: { considered: 1, unavailable: 1 }
    });
    expect(scanFrameQuality).not.toHaveBeenCalled();
  });

  test('realpath escaping the root after lstat and nonregular entries are never measured', async () => {
    const photo = frame('13');
    const escaped = createTimelapseService({ ...deps, fs: { ...fs,
      realpathSync: filename => filename === photo ? path.join(root, 'outside.jpg') : fs.realpathSync(filename)
    } });
    expect((await escaped.selectRenderFrames(tPaths)).photos).toEqual([]);
    const nonregular = createTimelapseService({ ...deps, fs: { ...fs,
      lstatSync: filename => filename === photo ? {
        isSymbolicLink: () => false, isFile: () => false, isDirectory: () => false
      } : fs.lstatSync(filename)
    } });
    expect((await nonregular.selectRenderFrames(tPaths)).photos).toEqual([]);
    expect(scanFrameQuality).not.toHaveBeenCalled();
  });

  test('a frame replaced by a directory during scanning cannot pass the identity recheck', async () => {
    const photo = frame('13');
    scanFrameQuality.mockImplementation(async ({ onResult }) => {
      fs.unlinkSync(photo);
      fs.mkdirSync(photo);
      await onResult(measured(), photo);
    });
    await expect(service.selectRenderFrames(tPaths)).rejects.toMatchObject({
      code: 'TIMELAPSE_FRAMES_UNAVAILABLE'
    });
  });

  test('newline-containing paths are rejected before filesystem inspection', async () => {
    frame('13', 'North\nunsafe');
    expect((await service.selectRenderFrames(tPaths)).photos).toEqual([]);
    expect(scanFrameQuality).not.toHaveBeenCalled();
  });

  test('preparation freezes selected quality bytes and retains original poster paths', async () => {
    const photo = frame('13');
    const stageRoot = path.join(root, 'staging'); fs.mkdirSync(stageRoot);
    const { stageFrames } = createTimelapseFrameStaging({ fs: { ...fs, statfsSync: spaciousStatfs }, path, stagingRoot: stageRoot });
    const preparing = createTimelapseService({ ...deps, stageFrames });
    const result = await preparing.prepareRenderFrames(tPaths, {});
    expect(result.photos).toEqual([photo]);
    expect(result.encodingPhotos).not.toContain(photo);
    fs.writeFileSync(photo, 'forbidden replacement');
    expect(fs.readFileSync(result.encodingPhotos[0], 'utf8')).toBe('synthetic frame');
    expect(result.quality.included).toBe(1);
    result.cleanup();
    expect(fs.readdirSync(stageRoot)).toEqual([]);
  });

  test.each(['file', 'parent'])('preparation rejects %s swaps after quality selection, never stages replacement', async kind => {
    const photo = frame('13');
    const stageRoot = path.join(root, 'staging'); fs.mkdirSync(stageRoot);
    const { stageFrames } = createTimelapseFrameStaging({ fs: { ...fs, statfsSync: spaciousStatfs }, path, stagingRoot: stageRoot });
    const preparing = createTimelapseService({ ...deps, stageFrames: async (frames, options) => {
      if (kind === 'file') { fs.unlinkSync(photo); fs.symlinkSync('/etc/passwd', photo); }
      else {
        fs.renameSync(path.dirname(photo), path.join(root, 'previous'));
        fs.mkdirSync(path.dirname(photo)); fs.writeFileSync(photo, 'forbidden replacement');
      }
      return stageFrames(frames, options);
    } });
    await expect(preparing.prepareRenderFrames(tPaths, { darkEnabled: false, blurEnabled: false, fogEnabled: false })).rejects.toThrow();
    expect(scanFrameQuality).not.toHaveBeenCalled();
    expect(fs.readdirSync(stageRoot)).toEqual([]);
  });

  test('excludes fogged, dark, and IR frames while retaining clear frames in all mode', async () => {
    const fogged = frame('10');
    const ir = frame('11');
    const dark = frame('12');
    const clear = frame('13');
    const highCondClear = frame('14');
    scanFrameQuality.mockImplementation(async ({ frames, onResult }) => {
      await onResult(measured(false, 50, { detail_score: 4.5 }), fogged);
      await onResult(measured(false, 50, { saturation_mean: 0 }), ir);
      await onResult(measured(false, 15), dark);
      await onResult(measured(false, 50, { detail_score: 18.0, saturation_mean: 55.0 }), clear);
      await onResult(measured(false, 50, { detail_score: 16.0, saturation_mean: 50.0, condensation_pct: 85.0 }), highCondClear);
    });

    const result = await service.selectRenderFrames(tPaths, { fogThreshold: 8, darkFloor: 30 });
    expect(result.photos).toEqual([clear, highCondClear]);
    expect(result.quality.excluded_quality).toBe(3);
    expect(result.quality.included).toBe(2);
  });

  test('all mode permits each gate to be individually disabled by its flag', async () => {
    const fogFrame = frame('10');
    const blurFrame = frame('11');
    const darkFrame = frame('12');
    const outcomes = [
      measured(false, 50, { detail_score: 4.0 }), // fogged
      measured(true, 50),                         // blurry
      measured(false, 15)                         // dark
    ];
    scanFrameQuality.mockImplementation(async ({ frames, onResult }) => {
      let i = 0;
      for (const photo of frames) await onResult(outcomes[i++], photo);
    });

    // fog off -> fog frames included
    const fogOff = await service.selectRenderFrames(tPaths, { fogEnabled: false, blurEnabled: true, darkEnabled: true });
    expect(fogOff.photos).toContain(fogFrame);
    expect(fogOff.photos).not.toContain(blurFrame);
    expect(fogOff.photos).not.toContain(darkFrame);

    // blur off -> soft frames included
    const blurOff = await service.selectRenderFrames(tPaths, { fogEnabled: true, blurEnabled: false, darkEnabled: true });
    expect(blurOff.photos).not.toContain(fogFrame);
    expect(blurOff.photos).toContain(blurFrame);
    expect(blurOff.photos).not.toContain(darkFrame);

    // dark off -> dark frames included
    const darkOff = await service.selectRenderFrames(tPaths, { fogEnabled: true, blurEnabled: true, darkEnabled: false });
    expect(darkOff.photos).not.toContain(fogFrame);
    expect(darkOff.photos).not.toContain(blurFrame);
    expect(darkOff.photos).toContain(darkFrame);
  });

  test('frameQualifies rejects missing result or metrics', () => {
    const { frameQualifies } = require('../lib/services/timelapse');
    expect(frameQualifies(null, {})).toBe(false);
    expect(frameQualifies({}, {})).toBe(false);
  });
});
