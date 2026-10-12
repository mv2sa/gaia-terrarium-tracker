'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createResidentsService } = require('../lib/services/residents');
const { createUploadsService } = require('../lib/services/uploads');
const { createTimelapseService } = require('../lib/services/timelapse');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'services-uploads-residents-completion-'));
beforeEach(() => fs.mkdirSync(root, { recursive: true }));
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));
const inside = (file, dir) => file === dir || file.startsWith(dir + path.sep);
const jpg = file => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, Buffer.from([255, 216, 255, 0])); };

test('reference cleanup preserves an unrelated primary alias and rejects malformed resident collections', () => {
  const tp = { notesDir: root, baselineJsonFile: path.join(root, 'baseline.json') };
  const writeBaselineFiles = jest.fn();
  const service = createResidentsService({ fs, path, pathInsideDir: inside, residentPhotoSlots: new Set(['profile', 'head']),
    normalizeBaselineResidents: data => data, writeBaselineFiles });
  const directory = path.join(root, 'residents/pico/directory.jpg'); fs.mkdirSync(directory, { recursive: true });
  expect(service.safeResidentReferencePhotoPath(directory, root)).toBeNull();
  fs.rmSync(path.join(root, 'residents'), { recursive: true });
  expect(service.ensureSafeResidentPhotoDir(tp, 'new-resident').targetDir).toContain('new-resident');
  fs.writeFileSync(tp.baselineJsonFile, JSON.stringify({ resident: { id: 'other' }, residents: [{ id: 'pico', photo: 'residents/pico/profile.jpg' }] }));
  expect(service.clearBaselineResidentPhotoReference(tp, 'pico', 'profile')).toBe(true);
  expect(writeBaselineFiles.mock.calls.at(-1)[1]).toMatchObject({ resident: { id: 'other' }, residents: [{ id: 'pico', photo: '' }] });
  fs.writeFileSync(tp.baselineJsonFile, JSON.stringify({ resident: { id: 'other' }, residents: [{ id: 'pico', reference_photo_quality: { head: { ok: true } }, reference_photo_scores: { head: { overall: 42 } } }] }));
  expect(service.clearBaselineResidentPhotoQuality(tp, 'pico', 'head')).toBe(true);
  expect(writeBaselineFiles.mock.calls.at(-1)[1].resident).toEqual({ id: 'other' });
  fs.writeFileSync(tp.baselineJsonFile, JSON.stringify({ resident: { id: 'pico' }, residents: {} }));
  expect(service.clearBaselineResidentPhotoReference(tp, 'pico', 'profile')).toBe(false);
  expect(service.clearBaselineResidentPhotoQuality(tp, 'pico', 'profile')).toBe(false);
});

function timelapseDeps(overrides = {}) {
  return { fs, path, timelapseDir: path.join(root, 'frames'), legacyTimelapseDirs: [path.join(root, 'legacy')],
    pathInsideDir: inside, isWithinPath: (parent, child) => inside(child, parent),
    loadRegistry: () => ({ terrariums: [{ id: 'arbitrary', camera_prefix: 'cam' }] }), logger: { error: jest.fn(), log: jest.fn() }, ...overrides };
}
test('raw timelapse latest-image scans preserve fallback traversal and range utilities', () => {
  const deps = timelapseDeps(); const service = createTimelapseService(deps);
  const missing = path.join(root, 'legacy/2026/07/10/missing.jpg'); expect(service.normalizeTimelapseImagePath(missing)).toBe(path.resolve(missing));
  const first = path.join(deps.timelapseDir, '2026/07/10/cam_20260710120000.jpg'); jpg(first);
  expect(service.findLatestImage('cam')).toBe(first);
  const later = path.join(deps.timelapseDir, 'misc/cam_20260710130000.jpg'); jpg(later); fs.writeFileSync(path.join(path.dirname(later), 'notes.txt'), 'not an image');
  const firstTime = new Date('2026-07-10T12:00:00Z');
  const laterTime = new Date('2026-07-10T13:00:00Z');
  fs.utimesSync(first, firstTime, firstTime);
  fs.utimesSync(later, laterTime, laterTime);
  let firstRead = true;
  const fallback = createTimelapseService({ ...deps, fs: { ...fs, opendirSync: (dir, options) => { if (dir === deps.timelapseDir && firstRead) { firstRead = false; throw new Error('fast path'); } return fs.opendirSync(dir, options); } } });
  expect(fallback.findLatestImage('cam')).toBe(later);
  for (const range of [{ endDate: '2026-07-10' }, { startMinute: 1 }, { endMinute: 1 }]) expect(service.timelapseRangeIsActive(range)).toBe(true);
  expect(service.frameWithinTimelapseRange({ dateStr: '2026-07-10', minutes: null }, {})).toBe(true);
});

test('neither latest-image scan swallows ambiguous camera ownership errors', () => {
  const deps = timelapseDeps({ loadRegistry: () => ({ terrariums: [{ id: 'one', has_camera: true }, { id: 'two', has_camera: true, camera_prefix: 'other' }] }) });
  jpg(path.join(deps.timelapseDir, '2026/07/10/other_20260710120000.jpg'));
  expect(() => createTimelapseService(deps).findLatestImage()).toThrow(expect.objectContaining({ code: 'CAMERA_PREFIX_REQUIRED', status: 409 }));
  jpg(path.join(deps.timelapseDir, 'misc/other_20260710120000.jpg'));
  let rootReads = 0;
  const fallback = createTimelapseService({ ...deps, fs: { ...fs, opendirSync: (dir, options) => { if (dir === deps.timelapseDir && rootReads++ === 0) throw new Error('fallback'); return fs.opendirSync(dir, options); } } });
  expect(() => fallback.findLatestImage()).toThrow(expect.objectContaining({ code: 'CAMERA_PREFIX_REQUIRED', status: 409 }));
});

test('failed raw-upload allocation does not unlink an absent target', () => {
  const fakeFs = { ...fs, copyFileSync: () => { throw Object.assign(new Error('denied'), { code: 'EACCES' }); }, existsSync: () => false, unlinkSync: jest.fn() };
  expect(() => createUploadsService({ fs: fakeFs, path }).moveUploadWithoutOverwrite(path.join(root, 'src.jpg'), root, 'x.jpg')).toThrow('denied');
  expect(fakeFs.unlinkSync).not.toHaveBeenCalled();
});
