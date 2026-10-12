'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { createHash } = require('crypto');
const { createTimelapseService } = require('../lib/services/timelapse');
const {
  normalizeRange, parseFrameDateTime, formatTimestamp, summarizeTimestamps, buildCoverage, sortFramePaths,
  createTimestampSummary
} = require('../lib/timelapse-coverage');
const { completedInventory, skippedInventory, probeArchiveInventory } = require('../lib/timelapse-archive-availability');

describe('timelapse coverage helpers', () => {
  const invalid = field => expect.objectContaining({ code: 'TIMELAPSE_RANGE_INVALID', field });
  const none = { startDate: null, endDate: null, startMinute: null, endMinute: null };

  test('range normalization accepts absent, null, blank and zero limits and real calendar dates', () => {
    expect(normalizeRange()).toEqual(none);
    expect(normalizeRange(null)).toEqual(none);
    expect(normalizeRange({ startDate: null, endDate: '', startMinute: '  ', endMinute: undefined })).toEqual(none);
    expect(normalizeRange({ startDate: '2024-02-29', endDate: '2026-12-31', startMinute: 0, endMinute: 1439 }))
      .toEqual({ startDate: '2024-02-29', endDate: '2026-12-31', startMinute: 0, endMinute: 1439 });
    expect(normalizeRange({ startMinute: 0, endMinute: 0 })).toMatchObject({ startMinute: 0, endMinute: 0 });
    expect(normalizeRange({ startMinute: 90, endMinute: 90 })).toMatchObject({ startMinute: 90, endMinute: 90 });
    expect(normalizeRange({ startDate: '2026-06-01', endDate: '2026-06-01' }))
      .toMatchObject({ startDate: '2026-06-01', endDate: '2026-06-01' });
  });

  test.each([
    ['range', 'x'], ['range', ['2026-06-01']], ['range', 5],
    ['startDate', { startDate: '2025-02-29' }], ['endDate', { endDate: '2026-13-01' }],
    ['startDate', { startDate: '2026-6-1' }], ['endDate', { endDate: 20260601 }],
    ['startDate', { startDate: 'not a date' }], ['endDate', { endDate: '2026-04-31' }],
    ['startMinute', { startMinute: -1 }], ['endMinute', { endMinute: 1440 }],
    ['startMinute', { startMinute: 1.5 }], ['endMinute', { endMinute: '60' }],
    ['startMinute', { startMinute: NaN }], ['endMinute', { endMinute: true }],
    ['dateOrder', { startDate: '2026-06-02', endDate: '2026-06-01' }],
    ['minuteOrder', { startMinute: 601, endMinute: 600 }]
  ])('range normalization rejects invalid %s instead of widening it', (field, range) => {
    expect(() => normalizeRange(range)).toThrow(invalid(field));
  });

  test('frame times come from camera names, loose timestamps or path dates and reject invalid clocks', () => {
    expect(parseFrameDateTime('/x/North_20260618133045.jpg', 'North_20260618133045.jpg'))
      .toEqual({ dateStr: '2026-06-18', minutes: 810, seconds: 45 });
    expect(parseFrameDateTime('/x/North_20260618246045.jpg', 'North_20260618246045.jpg')).toBeNull();
    expect(parseFrameDateTime('/x/frame_20260618_123015.png', 'frame_20260618_123015.png'))
      .toEqual({ dateStr: '2026-06-18', minutes: 750, seconds: 15 });
    expect(parseFrameDateTime('/x/frame_20260618_1230.jpg', 'frame_20260618_1230.jpg'))
      .toEqual({ dateStr: '2026-06-18', minutes: 750, seconds: null });
    expect(parseFrameDateTime('/x/frame_20260230_1230.jpg', 'frame_20260230_1230.jpg')).toBeNull();
    expect(parseFrameDateTime('/2026/06/18/loose.jpg', 'loose.jpg')).toEqual({ dateStr: '2026-06-18', minutes: null });
    expect(parseFrameDateTime('/2026/02/30/loose.jpg', 'loose.jpg')).toBeNull();
    expect(parseFrameDateTime('/loose.jpg', 'loose.jpg')).toBeNull();
  });

  test('timestamps keep source precision, carry no timezone and never invent seconds or mtimes', () => {
    expect(formatTimestamp(null)).toBeNull();
    expect(formatTimestamp({ dateStr: '2026-06-18', minutes: null })).toBe('2026-06-18');
    expect(formatTimestamp({ dateStr: '2026-06-18', minutes: 65, seconds: 7 })).toBe('2026-06-18T01:05:07');
    expect(formatTimestamp({ dateStr: '2026-06-18', minutes: 65, seconds: 0 })).toBe('2026-06-18T01:05:00');
    expect(formatTimestamp({ dateStr: '2026-06-18', minutes: 65, seconds: null })).toBe('2026-06-18T01:05');
    expect(formatTimestamp({ dateStr: '2026-06-18', minutes: 65 })).toBe('2026-06-18T01:05');
    const infos = [
      { dateStr: '2026-06-18', minutes: 600, seconds: 0 }, null,
      { dateStr: '2026-06-17', minutes: null }, { dateStr: '2026-06-19', minutes: 5, seconds: 9 }, undefined
    ];
    expect(summarizeTimestamps(infos)).toEqual({ count: 5, firstTimestamp: '2026-06-17',
      lastTimestamp: '2026-06-19T00:05:09', unknownTimestampCount: 2 });
    expect(summarizeTimestamps([])).toEqual({ count: 0, firstTimestamp: null, lastTimestamp: null, unknownTimestampCount: 0 });
    const inventory = { available: null, excludedRange: null, availabilityReason: 'unavailable' };
    expect(buildCoverage({ requested: none, inventory, selected: infos }))
      .toEqual({ clock: 'camera_filename_wall_time', requested: none, available: null,
        selected: summarizeTimestamps(infos), excludedRange: null, availabilityReason: 'unavailable', encodedFrameCount: null });
  });

  test('roster sorts chronologically, then unknown times lexically, deterministically', () => {
    const info = {
      a: { dateStr: '2026-06-18', minutes: 60, seconds: 0 }, b: { dateStr: '2026-06-17', minutes: null },
      c: { dateStr: '2026-06-18', minutes: 60, seconds: 0 }, u2: null, u1: null
    };
    const order = ['u2', 'c', 'u1', 'a', 'b'];
    expect(sortFramePaths(order, key => info[key])).toEqual(['b', 'a', 'c', 'u1', 'u2']);
    expect(sortFramePaths(['c', 'a'], key => info[key])).toEqual(['a', 'c']);
    expect(sortFramePaths(['u1', 'a'], key => info[key])).toEqual(['a', 'u1']);
    expect(sortFramePaths(['a', 'u1'], key => info[key])).toEqual(['a', 'u1']);
  });
});

describe('timelapse archive availability probe', () => {
  const entries = [{ path: '/a', id: '1' }, { path: '/b', id: '2' }];
  const probe = (overrides = {}) => probeArchiveInventory({
    rootUsable: () => true,
    walk: async onFile => { for (const entry of entries) onFile(entry); },
    signal: undefined,
    infoFor: entry => ({ dateStr: entry.path === '/a' ? '2026-06-01' : '2026-06-09', minutes: null }),
    inRange: info => info.dateStr === '2026-06-09',
    identityOf: entry => entry.id,
    candidates: new Map([['/b', '2']]),
    ...overrides
  });

  test('completed inventories report observed counts and bounds without partial values', async () => {
    expect(await probe()).toEqual({ availabilityReason: null, excludedRange: 1,
      available: { count: 2, firstTimestamp: '2026-06-01', lastTimestamp: '2026-06-09', unknownTimestampCount: 0 } });
    expect(completedInventory(createTimestampSummary(), 0)).toEqual({ availabilityReason: null, excludedRange: 0,
      available: { count: 0, firstTimestamp: null, lastTimestamp: null, unknownTimestampCount: 0 } });
    expect(skippedInventory()).toEqual({ available: null, excludedRange: null, availabilityReason: 'unavailable' });
  });

  test.each([
    ['unusable root', { rootUsable: () => false }],
    ['replaced candidate', { candidates: new Map([['/b', 'other']]) }],
    ['removed candidate', { candidates: new Map([['/b', '2'], ['/gone', '3']]) }],
    ['added candidate', { candidates: new Map() }]
  ])('%s discards metadata as unavailable', async (_name, overrides) => {
    expect(await probe(overrides)).toEqual({ available: null, excludedRange: null, availabilityReason: 'unavailable' });
  });

  test('bounded failures map to an enum, while cancellation and camera configuration errors propagate', async () => {
    const failing = message => ({ walk: async () => { throw new Error(message); } });
    expect((await probe(failing('Camera archive entry budget exceeded'))).availabilityReason).toBe('archive_budget');
    expect((await probe(failing('Camera archive depth exceeded'))).availabilityReason).toBe('archive_budget');
    const fault = await probe(failing('EACCES: private /path/detail'));
    expect(fault).toEqual({ available: null, excludedRange: null, availabilityReason: 'unavailable' });
    expect(JSON.stringify(fault)).not.toContain('/path');
    const controller = new AbortController(); controller.abort();
    await expect(probe({ ...failing('Timelapse preparation aborted.'), signal: controller.signal })).rejects.toThrow('aborted');
    const config = Object.assign(new Error('prefix required'), { code: 'CAMERA_PREFIX_REQUIRED' });
    await expect(probe({ walk: async () => { throw config; } })).rejects.toBe(config);
  });
});

describe('timelapse selection coverage and accounting', () => {
  let root, timelapseDir, observationsDir, scan, deps, service, metricsByName;
  const alpha = () => ({ terrariumId: 'alpha-arbitrary', observationsDir, terrarium: { camera_prefix: 'Alpha' } });
  const digest = file => createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  const metrics = (detail, overrides = {}) => ({ status: 'measured', out_of_focus: false,
    metrics: { brightness_mean: 80, detail_score: detail, focus_score: 100, saturation_mean: 50, ...overrides } });
  function frame(date, time, prefix = 'Alpha', extension = 'jpg') {
    const [year, month, day] = date.split('-');
    const file = path.join(timelapseDir, year, month, day, `${prefix}_${year}${month}${day}${time}.${extension}`);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `synthetic ${date} ${time}`);
    return file;
  }
  const sum = q => q.excluded_legacy + q.excluded_quality + q.excluded_sampling + q.excluded_timestamp + q.unavailable + q.included;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'selection-coverage-'));
    timelapseDir = path.join(root, 'frames');
    observationsDir = path.join(root, 'notes', 'observations');
    fs.mkdirSync(timelapseDir);
    metricsByName = new Map();
    scan = jest.fn(async ({ frames, onResult }) => {
      for (const photo of frames) await onResult(metricsByName.get(path.basename(photo)) || metrics(15), photo);
    });
    deps = { fs, path, timelapseDir, legacyTimelapseDirs: [], scanFrameQuality: scan,
      skippedTimelapseImageCache: new Map(), renderStates: new Map(),
      isWithinPath: (parent, child) => {
        const relative = path.relative(parent, child);
        return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
      },
      observationJsonlPath: (dir, date) => path.join(dir, `${date}-observations.jsonl`),
      getTerrariumPaths: () => alpha(),
      loadRegistry: () => ({ terrariums: [
        { id: 'alpha-arbitrary', camera_prefix: 'Alpha' }, { id: 'beta-arbitrary', camera_prefix: 'Beta' }
      ] }), logger: { log: jest.fn(), warn: jest.fn() } };
    service = createTimelapseService(deps);
  });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  test('unrestricted selection reports owned availability only, without paths or other terrariums', async () => {
    const first = frame('2026-06-10', '081500'), last = frame('2026-06-12', '235959', 'Alpha', 'jpeg');
    frame('2026-06-11', '120000', 'Beta');
    const before = [digest(first), digest(last)];
    const result = await service.selectRenderFrames(alpha(), { skipBlurry: false });
    expect(result.coverage).toEqual({
      clock: 'camera_filename_wall_time',
      requested: { startDate: null, endDate: null, startMinute: null, endMinute: null },
      available: { count: 2, firstTimestamp: '2026-06-10T08:15:00', lastTimestamp: '2026-06-12T23:59:59', unknownTimestampCount: 0 },
      selected: { count: 2, firstTimestamp: '2026-06-10T08:15:00', lastTimestamp: '2026-06-12T23:59:59', unknownTimestampCount: 0 },
      excludedRange: 0,
      availabilityReason: null,
      encodedFrameCount: null
    });
    expect(result.quality).toMatchObject({ enabled: false, considered: 2, excluded_sampling: 0, excluded_timestamp: 0, included: 2 });
    expect(JSON.stringify(result.coverage)).not.toMatch(/Alpha|Beta|frames|synthetic|\//);
    expect([digest(first), digest(last)]).toEqual(before);
    expect(fs.existsSync(observationsDir)).toBe(false);

    const beta = await service.selectRenderFrames({ ...alpha(), terrariumId: 'beta-arbitrary', terrarium: { camera_prefix: 'Beta' } },
      { skipBlurry: false });
    expect(beta.coverage.available.count).toBe(1);
    await expect(service.selectRenderFrames({ ...alpha(), terrariumId: 'unregistered' }, {})).rejects.toThrow('Unknown timelapse camera scope.');
  });

  test('range endpoints use the camera wall clock, inclusive through the end minute, per day', async () => {
    frame('2026-06-09', '090000');
    const wanted = [frame('2026-06-10', '090000'), frame('2026-06-10', '095959'), frame('2026-06-11', '090030')];
    frame('2026-06-10', '100000'); frame('2026-06-10', '085959'); frame('2026-06-12', '090000');
    const range = { startDate: '2026-06-10', endDate: '2026-06-11', startMinute: 540, endMinute: 599 };
    const result = await service.selectRenderFrames(alpha(), { skipBlurry: false, range, includeArchiveAvailability: true });
    expect(result.photos).toEqual(wanted);
    expect(result.coverage.availabilityReason).toBeNull();
    expect(result.coverage.requested).toEqual(range);
    expect(result.coverage.available).toMatchObject({ count: 7, firstTimestamp: '2026-06-09T09:00:00', lastTimestamp: '2026-06-12T09:00:00' });
    expect(result.coverage.selected).toMatchObject({ count: 3, firstTimestamp: '2026-06-10T09:00:00', lastTimestamp: '2026-06-11T09:00:30' });
    expect(result.coverage.excludedRange).toBe(4);
    expect(result.quality.considered).toBe(3);
    expect(result.coverage.available.count - result.quality.considered).toBe(result.coverage.excludedRange);
  });

  test.each([
    ['start date only', { startDate: '2026-06-11' }, 2],
    ['end date only', { endDate: '2026-06-10' }, 1],
    ['start minute only', { startMinute: 600 }, 2],
    ['end minute only', { endMinute: 540 }, 1],
    ['blank and null limits', { startDate: '', endDate: null, startMinute: '', endMinute: null }, 3],
    ['empty range', {}, 3],
    ['equal start and end minute', { startMinute: 600, endMinute: 600 }, 1],
    ['zero start minute', { startMinute: 0 }, 3]
  ])('partial or default range: %s', async (_name, range, count) => {
    frame('2026-06-10', '090000'); frame('2026-06-11', '100000'); frame('2026-06-12', '110000');
    const result = await service.selectRenderFrames(alpha(), { skipBlurry: false, range, includeArchiveAvailability: true });
    expect(result.photos).toHaveLength(count);
    expect(result.coverage.excludedRange).toBe(3 - count);
    expect(result.coverage.available.count).toBe(3);
    expect(result.coverage.availabilityReason).toBeNull();
  });

  test('leap-day ranges are accepted and impossible dates reject before any scan or archive access', async () => {
    const leap = frame('2024-02-29', '120000');
    const ok = await service.selectRenderFrames(alpha(), { skipBlurry: false, range: { startDate: '2024-02-29', endDate: '2024-02-29' } });
    expect(ok.photos).toEqual([leap]);
    const spies = { opendirSync: jest.fn(fs.opendirSync), statSync: jest.fn(fs.statSync), lstatSync: jest.fn(fs.lstatSync) };
    const registry = jest.fn(deps.loadRegistry);
    const guarded = createTimelapseService({ ...deps, loadRegistry: registry, fs: { ...fs, ...spies } });
    for (const range of [{ startDate: '2026-02-29' }, { endMinute: 1440 }, { startDate: '2026-06-02', endDate: '2026-06-01' },
      { startMinute: 5, endMinute: 4 }, 'x']) {
      await expect(guarded.selectRenderFrames(alpha(), { range })).rejects.toMatchObject({ code: 'TIMELAPSE_RANGE_INVALID' });
    }
    expect(scan).not.toHaveBeenCalled();
    expect(registry).not.toHaveBeenCalled();
    for (const spy of Object.values(spies)) expect(spy).not.toHaveBeenCalled();
  });

  test('date-pruned selection skips global availability unless requested and never enters other days', async () => {
    const wanted = frame('2026-06-10', '090000'); frame('2025-01-01', '090000');
    const opened = [];
    const io = { ...fs, opendirSync: (dir, options) => { opened.push(dir); return fs.opendirSync(dir, options); } };
    const range = { startDate: '2026-06-10', endDate: '2026-06-10' };
    const result = await createTimelapseService({ ...deps, fs: io }).selectRenderFrames(alpha(), { skipBlurry: false, range });
    expect(result.photos).toEqual([wanted]);
    expect(result.coverage).toMatchObject({ available: null, excludedRange: null, availabilityReason: 'unavailable',
      selected: { count: 1, firstTimestamp: '2026-06-10T09:00:00' } });
    expect(opened.some(dir => dir.includes(path.join('2025', '01')))).toBe(false);
    const enriched = await createTimelapseService(deps).selectRenderFrames(alpha(), { skipBlurry: false, range, includeArchiveAvailability: true });
    expect(enriched.photos).toEqual([wanted]);
    expect(enriched.coverage).toMatchObject({ available: { count: 2, firstTimestamp: '2025-01-01T09:00:00' }, excludedRange: 1, availabilityReason: null });
  });

  describe('optional global availability probe', () => {
    const range = { startDate: '2026-06-10', endDate: '2026-06-10' };
    const select = (io, options = {}) => createTimelapseService({ ...deps, fs: io })
      .selectRenderFrames(alpha(), { skipBlurry: false, range, includeArchiveAvailability: true, ...options });
    function fragileDirectory(target, behaviour) {
      let probing = 0, closed = 0;
      const io = { ...fs, opendirSync(directory, options) {
        if (directory !== target) return fs.opendirSync(directory, options);
        probing++;
        return { readSync() { return behaviour(probing); }, closeSync() { closed++; } };
      } };
      return { io, closed: () => closed };
    }

    test('an oversized archive outside the window succeeds with exact selection and archive_budget metadata', async () => {
      const wanted = frame('2026-06-10', '090000'); const old = path.dirname(frame('2025-01-01', '090000'));
      let count = 0;
      const huge = fragileDirectory(old, () => (count++ < 100100
        ? { name: `unrelated-${count}.txt`, isDirectory: () => false, isSymbolicLink: () => false } : null));
      const result = await select(huge.io);
      expect(result.photos).toEqual([wanted]);
      expect(result.quality).toMatchObject({ considered: 1, included: 1 });
      expect(result.coverage).toMatchObject({ available: null, excludedRange: null, availabilityReason: 'archive_budget' });
      expect(huge.closed()).toBe(1);
    });

    test('a filesystem fault outside the window leaves metadata unavailable and closes handles', async () => {
      const wanted = frame('2026-06-10', '090000'); const old = path.dirname(frame('2025-01-01', '090000'));
      const broken = fragileDirectory(old, () => { throw Object.assign(new Error('EIO private detail'), { code: 'EIO' }); });
      const result = await select(broken.io);
      expect(result.photos).toEqual([wanted]);
      expect(result.coverage).toMatchObject({ available: null, excludedRange: null, availabilityReason: 'unavailable' });
      expect(JSON.stringify(result.coverage)).not.toMatch(/EIO|private/);
      expect(broken.closed()).toBe(1);
    });

    test('an oversized selected window fails explicitly instead of publishing partial metadata', async () => {
      const day = path.dirname(frame('2026-06-10', '090000'));
      let count = 0;
      const huge = fragileDirectory(day, () => (count++ < 100100
        ? { name: `unrelated-${count}.txt`, isDirectory: () => false, isSymbolicLink: () => false } : null));
      await expect(select(huge.io)).rejects.toThrow('entry budget exceeded');
      expect(huge.closed()).toBe(1);
    });

    test('unrestricted and clock-only selection reuse one traversal and fail when it is oversized', async () => {
      frame('2026-06-10', '090000'); const old = path.dirname(frame('2025-01-01', '090000'));
      let count = 0;
      const huge = fragileDirectory(old, () => (count++ < 100100
        ? { name: `unrelated-${count}.txt`, isDirectory: () => false, isSymbolicLink: () => false } : null));
      for (const options of [{ range: {} }, { range: { startMinute: 60 } }]) {
        count = 0;
        await expect(select(huge.io, options)).rejects.toThrow('entry budget exceeded');
      }
      frame('2026-06-11', '230000');
      const opens = jest.fn(fs.opendirSync);
      const once = await select({ ...fs, opendirSync: opens }, { range: { startMinute: 60, endMinute: 600 } });
      expect(once.coverage).toMatchObject({ available: { count: 3 }, excludedRange: 1, availabilityReason: null,
        selected: { count: 2 } });
      expect(opens.mock.calls.filter(([dir]) => dir === timelapseDir)).toHaveLength(1);
    });

    test('a missing archive root is unavailable metadata, while an empty existing archive is a genuine zero', async () => {
      const empty = await select(fs, { range: {} });
      expect(empty.photos).toEqual([]);
      expect(empty.coverage).toMatchObject({ available: { count: 0, firstTimestamp: null }, excludedRange: 0, availabilityReason: null });
      fs.rmSync(timelapseDir, { recursive: true });
      for (const options of [{ range: {} }, { range }]) {
        const missing = await select(fs, options);
        expect(missing.photos).toEqual([]);
        expect(missing.coverage).toMatchObject({ available: null, excludedRange: null, availabilityReason: 'unavailable' });
      }
    });

    test.each(['add', 'delete', 'replace'])('a source that is %sd between passes discards global metadata', async change => {
      const target = frame('2026-06-10', '090000'); const other = frame('2026-06-10', '100000');
      frame('2025-01-01', '090000');
      let passes = 0;
      const io = { ...fs, opendirSync(directory, options) {
        if (directory === timelapseDir && ++passes === 2) {
          if (change === 'add') frame('2026-06-10', '110000');
          if (change === 'delete') fs.unlinkSync(other);
          if (change === 'replace') { fs.writeFileSync(other + '.tmp', 'replacement with a new identity'); fs.renameSync(other + '.tmp', other); }
        }
        return fs.opendirSync(directory, options);
      } };
      const result = await select(io);
      expect(passes).toBeGreaterThanOrEqual(2);
      // The selected roster is never enriched with newer frames; a deleted source is unavailable.
      expect(result.photos).toEqual(change === 'delete' ? [target] : [target, other]);
      expect(result.coverage).toMatchObject({ available: null, excludedRange: null, availabilityReason: 'unavailable',
        selected: { count: change === 'delete' ? 1 : 2 } });
    });

    test('cancellation during the probe propagates instead of becoming optional metadata failure', async () => {
      frame('2026-06-10', '090000'); frame('2025-01-01', '090000');
      const controller = new AbortController();
      let passes = 0;
      const io = { ...fs, opendirSync(directory, options) {
        if (directory === timelapseDir && ++passes === 2) controller.abort();
        return fs.opendirSync(directory, options);
      } };
      let count = 0;
      const old = path.join(timelapseDir, '2025', '01', '01');
      const slow = { ...io, opendirSync(directory, options) {
        if (directory !== old) return io.opendirSync(directory, options);
        return { readSync: () => (count++ < 40 ? { name: `x${count}.txt`, isDirectory: () => false, isSymbolicLink: () => false } : null), closeSync() {} };
      } };
      await expect(select(slow, { signal: controller.signal })).rejects.toThrow('aborted');
    });
  });

  test('final roster is chronological even when the undated tree sorts differently', async () => {
    const dated = frame('2026-06-10', '090000');
    const legacy = path.join(timelapseDir, 'legacy', 'Alpha_20260101090000.jpg');
    fs.mkdirSync(path.dirname(legacy)); fs.writeFileSync(legacy, 'legacy synthetic');
    const result = await service.selectRenderFrames(alpha(), { skipBlurry: false });
    expect(result.photos).toEqual([legacy, dated]);
  });

  test('daily best reconciles every category, counts rejects on winning days and keeps chosen IDs', async () => {
    const ir = frame('2026-06-10', '080000'), fog = frame('2026-06-10', '120000');
    const winner = frame('2026-06-10', '100000'), alternative = frame('2026-06-10', '110000');
    const allBad = [frame('2026-06-11', '090000'), frame('2026-06-11', '100000')];
    const legacy = frame('2026-06-12', '090000'), winnerTwo = frame('2026-06-12', '100000');
    const vanished = frame('2026-06-13', '100000');
    metricsByName.set(path.basename(ir), metrics(40, { saturation_mean: 2 }));
    metricsByName.set(path.basename(fog), metrics(5));
    metricsByName.set(path.basename(winner), metrics(30));
    metricsByName.set(path.basename(alternative), metrics(20));
    for (const bad of allBad) metricsByName.set(path.basename(bad), metrics(30, { saturation_mean: 1 }));
    metricsByName.set(path.basename(winnerTwo), metrics(25));
    metricsByName.set(path.basename(vanished), { status: 'unavailable', metrics: null, out_of_focus: null });
    fs.mkdirSync(observationsDir, { recursive: true });
    const log = path.join(observationsDir, '2026-06-12-observations.jsonl');
    const contents = `${JSON.stringify({ image: legacy, sharpness: { status: 'blurry' }, keeper: 'note' })}\nnot-json\n`;
    fs.writeFileSync(log, contents);
    const before = digest(log);
    const result = await service.selectRenderFrames(alpha(), { mode: 'daily-best' });
    expect(result.photos).toEqual([winner, winnerTwo]);
    expect(result.quality).toEqual({ enabled: true, considered: 9, excluded_legacy: 1, excluded_quality: 4,
      excluded_sampling: 1, excluded_timestamp: 0, unavailable: 1, included: 2 });
    expect(sum(result.quality)).toBe(result.quality.considered);
    expect(result.coverage.selected).toMatchObject({ count: 2, firstTimestamp: '2026-06-10T10:00:00', lastTimestamp: '2026-06-12T10:00:00' });
    expect(result.coverage.available.count).toBe(9);
    expect(digest(log)).toBe(before);
  });

  test('daily best counts ungroupable valid dates as timestamp exclusions, not quality failures', () => {
    const quality = { excluded_quality: 0, excluded_sampling: 0, excluded_timestamp: 0 };
    const measurements = new Map([
      ['/loose/undated.jpg', metrics(20)], ['/2026/06/10/North_20260610100000.jpg', metrics(20)],
      ['/2026/02/30/loose.jpg', metrics(20)]
    ]);
    expect(service.pickDailyBestFrames({ measurements, quality })).toEqual(['/2026/06/10/North_20260610100000.jpg']);
    expect(quality).toEqual({ excluded_quality: 0, excluded_sampling: 0, excluded_timestamp: 2 });
  });

  test('all photos mode counts quality rejects only and keeps sampling and timestamp at zero', async () => {
    const good = frame('2026-06-10', '100000'), dark = frame('2026-06-10', '110000'), gone = frame('2026-06-10', '120000');
    metricsByName.set(path.basename(good), metrics(20, { focus_score: 150 }));
    metricsByName.set(path.basename(dark), metrics(20, { brightness_mean: 1, focus_score: 150 }));
    metricsByName.set(path.basename(gone), { status: 'unavailable', metrics: null, out_of_focus: null });
    const result = await service.selectRenderFrames(alpha(), {});
    expect(result.photos).toEqual([good]);
    expect(result.quality).toMatchObject({ considered: 3, excluded_quality: 1, excluded_sampling: 0, excluded_timestamp: 0, unavailable: 1, included: 1 });
    expect(sum(result.quality)).toBe(3);
  });

  test('a winner changed after the scan is unavailable and no alternative is reselected', async () => {
    const winner = frame('2026-06-10', '100000'), alternative = frame('2026-06-10', '110000');
    metricsByName.set(path.basename(winner), metrics(30));
    metricsByName.set(path.basename(alternative), metrics(20));
    scan.mockImplementation(async ({ frames, onResult }) => {
      for (const photo of frames) await onResult(metricsByName.get(path.basename(photo)), photo);
      fs.writeFileSync(winner, 'replaced after scan with different bytes');
    });
    const result = await service.selectRenderFrames(alpha(), { mode: 'daily-best' });
    expect(result.photos).toEqual([]);
    expect(result.quality).toMatchObject({ considered: 2, excluded_sampling: 1, unavailable: 1, included: 0 });
    expect(sum(result.quality)).toBe(2);
    expect(result.coverage.selected).toMatchObject({ count: 0, firstTimestamp: null, lastTimestamp: null });
  });
});
