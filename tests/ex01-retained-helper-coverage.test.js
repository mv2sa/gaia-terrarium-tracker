'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { createTimelapseService } = require('../lib/services/timelapse');
const { isWithinPath, pathInsideDir } = require('../lib/path-safety');
const { createObservationLogStore } = require('../lib/observation-log-store');
const { withFileMutationLock } = require('../lib/fs-mutation-lock');
const { sightingTier } = require('../lib/behavior-stats');
const { buildOnboardingChecklist, dismissChecklistItem } = require('../lib/onboarding-checklist');

let root;
beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'retained-helper-')); });
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));
function makeTimelapse(overrides = {}) {
  const timelapseDir = path.join(root, 'frames');
  const observationsDir = path.join(root, 'observations');
  const output = path.join(root, 'output');
  const tPaths = { terrariumId: 'arbitrary', observationsDir };
  const deps = { fs, path, timelapseDir, legacyTimelapseDirs: [timelapseDir, path.join(root, 'legacy')],
    skippedTimelapseImageCache: new Map(), renderStates: new Map(), isWithinPath, pathInsideDir,
    observationJsonlPath: (dir, date) => path.join(dir, `${date}-observations.jsonl`),
    getTerrariumPaths: () => tPaths, resolveTerrarium: id => ({ id }),
    getTerrariumTimelapseOutputDir: () => output,
    getTerrariumTimelapseVideoPath: id => path.join(output, `${id}.mp4`),
    getTerrariumTimelapseVideoUrl: (id, file) => `/video/${id}/${file}`,
    loadRegistry: () => ({ terrariums: [{ id: 'arbitrary', camera_prefix: 'cam' }] }),
    logger: { log: jest.fn(), warn: jest.fn(), error: jest.fn() }, ...overrides };
  return { service: createTimelapseService(deps), deps, timelapseDir, observationsDir, output, tPaths };
}
function write(file, text = 'synthetic') {
  fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); return file;
}

test('historical path rebasing and URL escaping retain original/demo scope semantics', () => {
  const { service, timelapseDir } = makeTimelapse();
  const actual = write(path.join(timelapseDir, 'loose frame.jpg'));
  expect(service.normalizeTimelapseImagePath(path.join(root, 'legacy', 'loose frame.jpg'))).toBe(actual);
  expect(service.normalizeTimelapseImagePath(path.join(root, 'legacy', 'gone.jpg'))).toBe(path.join(root, 'legacy', 'gone.jpg'));
  expect(service.timelapseImageUrl(actual)).toBe('/api/images/timelapse/loose%20frame.jpg');
  expect(service.timelapseImageUrl(actual, 'arbitrary')).toContain('?terrarium=arbitrary');
  expect(service.timelapseImageUrl('demo://assets/godofredo-profile-left')).toBe('/api/images/timelapse/demo-asset/godofredo-profile-left');
});

test('legacy exclusion cache is defensive, invalidates changed observations and ignores uploads', () => {
  const { service, observationsDir, timelapseDir, tPaths } = makeTimelapse();
  const photo = write(path.join(timelapseDir, '2026/06/18/cam_20260618120000.jpg'));
  const log = write(path.join(observationsDir, '2026-06-18-observations.jsonl'), [
    { image: photo, sharpness: { status: 'blurry' } },
    { image: '/photos/private.jpg', sharpness: { status: 'blurry' } },
    { image: '/uploaded_private.jpg', sharpness: { status: 'blurry' } }
  ].map(JSON.stringify).join('\n'));
  expect(service.getSkippedTimelapseImagePaths(tPaths, [photo])).toEqual(new Set([photo]));
  service.getSkippedTimelapseImagePaths(tPaths, [photo]).clear();
  expect(service.getSkippedTimelapseImagePaths(tPaths, [photo])).toEqual(new Set([photo]));
  fs.writeFileSync(log, '{}\n');
  expect(service.getSkippedTimelapseImagePaths(tPaths, [photo])).toEqual(new Set());
  expect(service.getSkippedTimelapseImagePaths(tPaths, ['/outside.jpg', path.join(timelapseDir, 'loose.jpg')])).toEqual(new Set());
});

test('date and clock APIs preserve invalid, path-only, inclusive and unrestricted ranges', () => {
  const { service } = makeTimelapse();
  for (const clock of ['bad', '24:00', '12:60']) expect(service.parseClockToMinutes(clock)).toBeNull();
  expect(service.parseClockToMinutes('1:02')).toBe(62);
  expect(service.extractFrameDateTime('/2026/06/18/loose.jpg')).toEqual({ dateStr: '2026-06-18', minutes: null });
  expect(service.extractFrameDateTime('/loose.jpg')).toBeNull();
  expect(service.frameWithinTimelapseRange(null, {})).toBe(false);
  expect(service.frameWithinTimelapseRange({ dateStr: '2026-06-18', minutes: null }, { endMinute: 60 })).toBe(false);
  expect(service.frameWithinTimelapseRange({ dateStr: '2026-06-18', minutes: 61 }, { endMinute: 60 })).toBe(false);
  expect(service.frameWithinTimelapseRange({ dateStr: '2026-06-18', minutes: 60 }, {})).toBe(true);
  expect(service.buildFfmpegConcatList([], 1)).toBe('');
  const listWithCrossfade = service.buildFfmpegConcatList(['/a.jpg', '/b.jpg'], 0.5, { crossfade: true });
  expect(listWithCrossfade).toContain('duration 0.350000');
  expect(listWithCrossfade).toContain('duration 0.150000');
  const allPhotosCrossfade = service.buildFfmpegConcatList(['/a.jpg', '/b.jpg'], 1 / 30, { crossfade: true });
  expect(allPhotosCrossfade).toContain('duration 0.023333');
  expect(allPhotosCrossfade).toContain('duration 0.010000');
  expect(service.buildFfmpegConcatList(['/a.jpg'], 0.5, { crossfade: true })).toContain("file '/a.jpg'");
  // Every file entry declares the high-resolution packet clock; the last source gets two terminal
  // copies (first with its own interval, second bare) and the sum of durations is drift-free.
  const lines = service.buildFfmpegConcatList(['/a.jpg', '/b.png'], 10 / 37, { crossfade: false }).trim().split('\n');
  expect(lines).toEqual([
    "file '/a.jpg'", 'option framerate 30000', 'duration 0.270270',
    "file '/b.png'", 'option framerate 30000', 'duration 0.270271',
    "file '/b.png'", 'option framerate 30000', 'duration 0.270270',
    "file '/b.png'", 'option framerate 30000'
  ]);
  const many = service.buildFfmpegConcatList(Array.from({ length: 37 }, (_, i) => `/f${i}.jpg`), 10 / 37);
  const total = many.split('\n').filter(l => l.startsWith('duration ')).slice(0, 37)
    .reduce((sum, l) => sum + Math.round(Number(l.slice(9)) * 1e6), 0);
  expect(total).toBe(10000000);
  expect(service.cameraFramesForDate('2026-06-18')).toEqual([]);
  expect(service.getAllPhotosRecursive('/absent')).toEqual([]);
});

test('generated-video discovery filters candidates, sorts newest, and retains singleton render state', () => {
  const { service, output } = makeTimelapse();
  expect(service.findLatestGeneratedTimelapseVideo('arbitrary')).toBeNull();
  fs.mkdirSync(output);
  expect(service.findLatestGeneratedTimelapseVideo('arbitrary')).toBeNull();
  write(path.join(output, 'not-video.txt'));
  fs.mkdirSync(path.join(output, 'timelapse_directory.mp4'));
  write(path.join(output, 'timelapse.mp4'));
  const latest = write(path.join(output, 'timelapse_dated.mp4'));
  fs.utimesSync(latest, new Date(2000000000000), new Date(2000000000000));
  expect(service.findLatestGeneratedTimelapseVideo('arbitrary').outputPath).toBe(latest);
  expect(service.getRenderState('arbitrary')).toBe(service.getRenderState('arbitrary'));
  expect(service.getRenderState('another')).not.toBe(service.getRenderState('arbitrary'));
  expect(makeTimelapse({ pathInsideDir: () => false }).service.findLatestGeneratedTimelapseVideo('arbitrary')).toBeNull();
  expect(makeTimelapse({ fs: { ...fs, readdirSync: () => { throw new Error('unreadable'); } } }).service.findLatestGeneratedTimelapseVideo('arbitrary')).toBeNull();
  expect(makeTimelapse({ fs: { ...fs, statSync: () => { throw new Error('vanished'); } } }).service.findLatestGeneratedTimelapseVideo('arbitrary')).toBeNull();
});

test('latest and dated camera frames order multiple files; fallback still rejects foreign frames', () => {
  const { service, timelapseDir, deps } = makeTimelapse();
  const first = write(path.join(timelapseDir, '2026/06/18/cam_20260618120000.jpg'));
  const second = write(path.join(timelapseDir, '2026/06/18/cam_20260618130000.jpg'));
  write(path.join(timelapseDir, '2026/06/18/foreign_20260618140000.jpg'));
  fs.utimesSync(first, new Date(100000), new Date(100000));
  fs.utimesSync(second, new Date(200000), new Date(200000));
  expect(service.findLatestImage('cam')).toBe(second);
  expect(service.cameraFramesForDate('2026-06-18', 'cam').map(row => row.path)).toEqual([first, second]);
  let failed = false;
  const fallback = createTimelapseService({ ...deps, fs: { ...fs, readdirSync: dir => {
    if (!failed) { failed = true; throw new Error('fast scan unavailable'); }
    return fs.readdirSync(dir);
  } } });
  expect(fallback.findLatestImage('cam')).toBe(second);
  const duplicate = { terrariums: [{ id: 'a', camera_prefix: 'cam' }, { id: 'b', camera_prefix: 'cam' }] };
  expect(() => createTimelapseService({ ...deps, loadRegistry: () => duplicate }).findLatestImage('cam')).toThrow(expect.objectContaining({ code: 'CAMERA_PREFIX_REQUIRED' }));
  failed = false;
  expect(() => createTimelapseService({ ...deps, loadRegistry: () => duplicate, fs: { ...fs, readdirSync: dir => {
    if (!failed) { failed = true; throw new Error('fast failed'); } return fs.readdirSync(dir);
  } } }).findLatestImage('cam')).toThrow(expect.objectContaining({ code: 'CAMERA_PREFIX_REQUIRED' }));
});

test('observation validation fails before mutation and composite locks are sorted/deduplicated', async () => {
  const file = '2026-06-18-observations.jsonl';
  const target = write(path.join(root, file), '\n{bad}\n{"note":"original"}\n');
  const before = fs.readFileSync(target);
  const store = createObservationLogStore();
  const validate = jest.fn(entries => { expect(entries).toEqual([{ note: 'original' }]); throw new Error('conflict'); });
  await expect(store.rewriteObservationEntries(root, file, { validate })).rejects.toThrow('conflict');
  await expect(store.upsertObservationEntry(root, file, { validate })).rejects.toThrow('conflict');
  expect(fs.readFileSync(target)).toEqual(before);
  const events = [];
  const composite = createObservationLogStore({ withObservationLock: async (_dir, name, fn) => {
    events.push(`enter:${name}`); const result = await fn(); events.push(`exit:${name}`); return result;
  } });
  expect(await composite.withObservationFilesLocked(root, ['b', 'a', 'b'], () => 42)).toBe(42);
  expect(events).toEqual(['enter:a', 'enter:b', 'exit:b', 'exit:a']);
  expect(await composite.withObservationFilesLocked(root, [], () => 'empty', {})).toBe('empty');
});

test('historical dismissed tier and optional onboarding defaults remain available', () => {
  expect(sightingTier({ feedback: [{ type: 'dismiss' }] })).toBe('dismissed');
  expect(buildOnboardingChecklist({}).items.length).toBeGreaterThan(0);
  expect(buildOnboardingChecklist({}, { dismissed: 'bad' }).items.length).toBeGreaterThan(0);
  expect(dismissChecklistItem({ dismissed: ['old'] }, 'new').dismissed).toEqual(['new', 'old']);
});

test('async startup lock recovery rejects live ownership and reclaims dead ownership', async () => {
  const dir = path.join(root, 'startup.lock');
  fs.mkdirSync(dir);
  write(path.join(dir, 'owner.json'), JSON.stringify({ pid: 42, start_ticks: 'ticks', token: 'old', leaseUntil: new Date(0).toISOString() }));
  await expect(withFileMutationLock(dir, async () => 1, { startupRecovery: true, isOwnerAlive: () => true })).rejects.toMatchObject({ code: 'FILE_LOCK_BUSY' });
  await expect(withFileMutationLock(dir, async () => 42, { startupRecovery: true, isOwnerAlive: () => false })).resolves.toBe(42);
  expect(fs.existsSync(dir)).toBe(false);
});

test.each(['renewed', 'restore-fails', 'mkdir-denied'])('expired-lock reclaim race: %s', async mode => {
  const dir = path.join(root, 'race.lock'); fs.mkdirSync(dir);
  write(path.join(dir, 'owner.json'), JSON.stringify({ token: 'old', leaseUntil: new Date(0).toISOString() }));
  let moved = false;
  const impl = { ...fs, renameSync: (from, to) => {
    if (moved && mode === 'restore-fails') throw new Error('restore denied');
    fs.renameSync(from, to); moved = true;
    if (mode !== 'mkdir-denied') write(path.join(to, 'owner.json'), JSON.stringify({ token: 'new', leaseUntil: new Date(200000).toISOString() }));
  }, mkdirSync: (target, options) => {
    if (moved && target === dir) throw Object.assign(new Error('mkdir denied'), { code: 'EACCES' });
    return fs.mkdirSync(target, options);
  } };
  await expect(withFileMutationLock(dir, async () => {}, { fsImpl: impl, nowMs: () => 100000 })).rejects.toThrow();
});

test('legacy filesystem release tolerates entries disappearing before fallback removal', async () => {
  const dir = path.join(root, 'legacy.lock');
  const impl = { ...fs, rmSync: undefined, existsSync: file => file.includes('.releasing-') ? false : fs.existsSync(file) };
  await expect(withFileMutationLock(dir, async () => 'ok', { fsImpl: impl })).resolves.toBe('ok');
});

test('a failed stale-lock rename leaves the existing owner untouched and reports busy', async () => {
  const dir = path.join(root, 'rename-race.lock');
  fs.mkdirSync(dir);
  const owner = JSON.stringify({ token: 'old', leaseUntil: new Date(0).toISOString() });
  write(path.join(dir, 'owner.json'), owner);
  const operation = jest.fn();
  const impl = { ...fs, renameSync: () => { throw Object.assign(new Error('rename denied'), { code: 'EACCES' }); } };
  await expect(withFileMutationLock(dir, operation, { fsImpl: impl, nowMs: () => 100000 }))
    .rejects.toMatchObject({ code: 'FILE_LOCK_BUSY' });
  expect(operation).not.toHaveBeenCalled();
  expect(fs.readFileSync(path.join(dir, 'owner.json'), 'utf8')).toBe(owner);
});
