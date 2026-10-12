'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { createResidentsService } = require('../lib/services/residents');
const { createUploadsService } = require('../lib/services/uploads');
const { createTimelapseService } = require('../lib/services/timelapse');
const { contextEpoch } = require('../lib/occupancy-authority');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'services-uploads-residents-'));
const tp = { notesDir: root, baselineJsonFile: path.join(root, 'baseline.json'), terrariumId: 'arbitrary', photosDir: path.join(root, 'photos') };
const inside = (candidate, dir) => candidate === dir || candidate.startsWith(dir + path.sep);
const jpg = file => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, Buffer.from([255, 216, 255, 0])); };
beforeEach(() => fs.mkdirSync(root, { recursive: true }));
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));
function make(overrides = {}) {
  const deps = { fs, path, crypto, residentIdPattern: /^[a-z0-9][a-z0-9_-]*$/, residentPhotoSlots: new Set(['profile', 'head', 'body', 'side']),
    pathInsideDir: inside, isLikelyJpeg: createUploadsService({ fs, path }).isLikelyJpeg,
    normalizeBaselineResidents: data => data, writeBaselineFiles: jest.fn(), ...overrides };
  return { deps, service: createResidentsService(deps) };
}
const baseline = residents => fs.writeFileSync(tp.baselineJsonFile, JSON.stringify({ residents, resident: residents?.[0] }));

test('resident routing helpers retain slots, relative paths and stable byte fingerprints', () => {
  const { service } = make();
  expect(service.normalizeResidentPhotoSlot('HEAD')).toBe('head'); expect(service.normalizeResidentPhotoSlot('bad')).toBe('profile');
  expect(service.normalizeResidentPhotoSlot()).toBe('profile');
  for (const slot of [undefined, null, '']) expect(service.requestedResidentPhotoSlot({ query: {}, body: { slot } })).toBe('profile');
  expect(service.requestedResidentPhotoSlot({ query: { slot: 'side' } })).toBe('side');
  expect(service.requestedResidentPhotoSlot({ query: { slot: 'bad' } })).toBeNull();
  expect(service.safeResidentId('pico-1')).toBe('pico-1'); expect(service.safeResidentId('../bad')).toBeNull(); expect(service.safeResidentId()).toBeNull();
  expect(service.residentPhotoRelativePath('pico')).toBe('residents/pico/profile.jpg');
  expect(service.residentPhotoRelativePath('pico', 'HEAD')).toBe('residents/pico/head.jpg');
  expect(service.residentPhotoRelativePath('pico', 'side')).toBe('residents/pico/side.jpg');
  expect(service.residentPhotoUrl).toBeUndefined();
  const photo = path.join(root, 'profile.jpg'); jpg(photo);
  expect(service.residentPhotoFingerprint(photo)).toBe(`${fs.statSync(photo).size}:${Math.trunc(fs.statSync(photo).mtimeMs)}:${crypto.createHash('sha256').update(fs.readFileSync(photo)).digest('hex')}`);
  expect(service.scoreResidentReferencePhotoWithAi).toBeUndefined();
});

test('reference file safety rejects missing, non-JPEG, nonfile, symlink and escaped realpaths', () => {
  const { service } = make(); const photo = path.join(root, 'profile.jpg'); jpg(photo);
  expect(service.safeResidentReferencePhotoPath(photo, root)).toBe(fs.realpathSync(photo));
  expect(service.safeResidentReferencePhotoPath(root, root)).toBeNull();
  expect(service.safeResidentReferencePhotoPath(path.join(root, 'missing'), root)).toBeNull();
  expect(service.safeResidentReferencePhotoPath('/outside.jpg', root)).toBeNull();
  fs.writeFileSync(photo, 'bad'); expect(service.safeResidentReferencePhotoPath(photo, root)).toBeNull();
  jpg(photo); fs.symlinkSync(photo, path.join(root, 'link.jpg')); expect(service.safeResidentReferencePhotoPath(path.join(root, 'link.jpg'), root)).toBeNull();
  expect(make({ fs: { ...fs, realpathSync: file => file === photo ? '/outside.jpg' : root } }).service.safeResidentReferencePhotoPath(photo, root)).toBeNull();
  expect(make({ fs: { ...fs, lstatSync: () => ({ isFile: () => true, isSymbolicLink: () => true }) } }).service.safeResidentReferencePhotoPath(photo, root)).toBeNull();
});

test('safe directory creation and lookup fail closed on nested symlinks, invalid nodes and realpath escapes', () => {
  const { service } = make();
  expect(service.existingSafeResidentPhotoDir(tp, 'new')).toMatchObject({ exists: false });
  expect(service.ensureSafeResidentPhotoDir(tp, 'pico')).toMatchObject({ targetDir: path.join(root, 'residents/pico') });
  expect(service.existingSafeResidentPhotoDir(tp, 'pico').exists).toBe(true);
  expect(service.ensureSafeResidentPhotoDir(tp, 'pico')).not.toBeNull();
  const unsafe = make({ pathInsideDir: () => false }).service;
  expect(unsafe.ensureSafeResidentPhotoDir(tp, 'pico')).toBeNull(); expect(unsafe.existingSafeResidentPhotoDir(tp, 'pico')).toBeNull();
  for (const target of [path.join(root, 'residents'), path.join(root, 'residents/pico')]) {
    for (const node of ['file', 'symlink', 'escape']) {
      const fakeFs = { ...fs,
        lstatSync: file => file === target && node !== 'escape' ? { isDirectory: () => node !== 'file', isSymbolicLink: () => node === 'symlink' } : fs.lstatSync(file),
        realpathSync: file => file === target && node === 'escape' ? '/outside' : fs.realpathSync(file) };
      const bad = make({ fs: fakeFs }).service;
      expect(bad.ensureSafeResidentPhotoDir(tp, 'pico')).toBeNull(); expect(bad.existingSafeResidentPhotoDir(tp, 'pico')).toBeNull();
    }
  }
  expect(make({ fs: { ...fs, realpathSync: () => { throw new Error('disk'); } } }).service.existingSafeResidentPhotoDir(tp, 'pico')).toBeNull();
});

test('reference replacement and deletion clear only the selected stale metadata and preserve unrelated residents', async () => {
  const { service, deps } = make();
  const resident = { id: 'pico', photo: 'residents/pico/profile.jpg', reference_photos: { profile: 'residents/pico/profile.jpg', head: 'residents/pico/head.jpg' },
    reference_photo_quality: { profile: 'old', head: 'old' }, reference_photo_scores: { profile: { overall: 80 }, head: { overall: 70 } } };
  baseline([resident, { id: 'other', reference_photo_scores: { head: { overall: 90 } } }]);
  expect(service.clearBaselineResidentPhotoReference(tp, 'pico', 'profile')).toBe(true);
  const saved = deps.writeBaselineFiles.mock.calls.at(-1)[1];
  expect(saved.resident.photo).toBe(''); expect(saved.resident.reference_photos.head).toBe('residents/pico/head.jpg');
  expect(saved.residents[1].reference_photo_scores.head.overall).toBe(90);
  expect(service.clearBaselineResidentPhotoReference(tp, 'pico', 'head')).toBe(true);
  expect(service.clearBaselineResidentPhotoQuality(tp, 'pico', 'profile')).toBe(true);
  expect(deps.writeBaselineFiles.mock.calls.at(-1)[1].resident.reference_photo_scores.profile).toBeUndefined();
  for (const method of ['clearBaselineResidentPhotoReference', 'clearBaselineResidentPhotoQuality']) {
    expect(service[method](tp, 'missing', 'profile')).toBe(false);
    expect(service[method]({ ...tp, baselineJsonFile: path.join(root, 'missing') }, 'pico', 'profile')).toBe(false);
    baseline(null); expect(service[method](tp, 'pico', 'profile')).toBe(false);
    baseline([null, { id: 'other' }, { id: 'pico' }]); expect(service[method](tp, 'pico', 'profile')).toBe(false);
    baseline([{ id: 'other' }, { id: 'pico', reference_photo_scores: { head: { overall: 60 } } }]);
    expect(service[method](tp, 'pico', 'head', { lockHeld: true })).toBe(true);
    expect(deps.writeBaselineFiles.mock.calls.at(-1)[1].resident.id).toBe('other');
    baseline([{ id: 'pico', reference_photo_quality: { head: 'old' } }]); expect(service[method](tp, 'pico', 'head')).toBe(true);
  }
});

test('authority mutations hold the baseline lock, await the repair fence, validate authority and update epochs', async () => {
  const fence = jest.fn(async () => {}); const lock = jest.fn(async (_path, fn) => fn());
  const { service, deps } = make({ evergreenCutover: { nullable_wire_contract: true }, lifecycleRepairFence: fence, withBaselineMutationLock: lock });
  baseline([{ id: 'pico', photo: 'residents/pico/profile.jpg' }]);
  await expect(service.clearBaselineResidentPhotoReference(tp, 'pico', 'profile', { lockHeld: true })).rejects.toMatchObject({ code: 'RESIDENT_CONTEXT_UNAVAILABLE' });
  expect(fence).toHaveBeenCalled(); expect(lock).not.toHaveBeenCalled();
  for (const slot of ['profile', 'head']) {
    for (const method of ['clearBaselineResidentPhotoReference', 'clearBaselineResidentPhotoQuality']) {
      const authority = { schema_version: 1, installation_timezone: 'UTC', provenance: { source: 'test' },
        periods: [{ resident_id: 'pico', start_at: '2026-01-01T00:00:00.000Z', end_at: null, primary: true }],
        residents: [{ id: 'other', active: false }, { id: 'pico', active: true,
        photo: 'residents/pico/profile.jpg', reference_photos: { [slot]: `residents/pico/${slot}.jpg` },
        reference_photo_quality: { [slot]: 'old' }, reference_photo_scores: { [slot]: { overall: 80 } } }], primary_resident_id: 'pico' };
      authority.context_epoch = contextEpoch(authority);
      fs.writeFileSync(tp.baselineJsonFile, JSON.stringify(authority));
      expect(await service[method](tp, 'pico', slot)).toBe(true);
      const [, next, options] = deps.writeBaselineFiles.mock.calls.at(-1);
      expect(next.context_epoch).not.toBe(authority.context_epoch); expect(options).toMatchObject({ lockHeld: true, authority: true, expectedJson: JSON.stringify(authority) });
    }
  }
  expect(lock).toHaveBeenCalled();
});

test('retained timelapse utilities preserve raw path, clock, range and concat behavior without analysis', () => {
  const timelapseDir = path.join(root, 'frames'); const output = path.join(root, 'videos');
  const service = createTimelapseService({ fs, path, timelapseDir, legacyTimelapseDirs: [path.join(root, 'legacy')], renderStates: new Map(),
    isWithinPath: (parent, child) => inside(child, parent), pathInsideDir: inside, resolveTerrarium: id => ({ id }),
    loadRegistry: () => ({ terrariums: [{ id: 'arbitrary', camera_prefix: 'cam' }] }),
    getTerrariumTimelapseOutputDir: () => output,
    getTerrariumTimelapseVideoPath: () => path.join(output, 'timelapse.mp4'), getTerrariumTimelapseVideoUrl: () => '/video.mp4',
    logger: { log: jest.fn(), error: jest.fn() } });
  expect(service.parseClockToMinutes('08:30')).toBe(510); expect(service.parseClockToMinutes('bad')).toBeNull();
  expect(service.buildFfmpegConcatList(['/frames/one.jpg'], 0.1)).toContain("file '/frames/one.jpg'");
  const frame = path.join(timelapseDir, '2026/07/10/cam_20260710120000.jpg'); jpg(frame);
  expect(service.cameraFramesForDate('2026-07-10', 'cam', 'arbitrary').map(row => row.path)).toEqual([frame]);
  expect(service.cameraFramesForDate('bad', 'cam', 'arbitrary')).toEqual([]);
  expect(service.findLatestImage('cam')).toBe(frame);
  expect(service.timelapseImageUrl(frame, 'arbitrary')).toContain('terrarium=arbitrary');
  expect(service.getRenderState('arbitrary').status).toBe('idle');
  expect(service.findLatestGeneratedTimelapseVideo('arbitrary')).toBeNull();
  fs.mkdirSync(output, { recursive: true }); fs.writeFileSync(path.join(output, 'timelapse.mp4'), 'video');
  expect(service.findLatestGeneratedTimelapseVideo('arbitrary').outputPath).toBe(path.join(output, 'timelapse.mp4'));
});
