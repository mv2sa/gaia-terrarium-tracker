'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { createTimelapseService } = require('../lib/services/timelapse');

function isWithinPath(parentPath, childPath) {
  const relative = path.relative(parentPath, childPath);
  return relative === '' || (!!relative && !relative.startsWith('..') && !path.isAbsolute(relative));
}

function writeJpeg(filePath) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, Buffer.from([0xff, 0xd8, 0xff, 0x00]));
}

function writeJsonl(filePath, entries) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, entries.map(e => JSON.stringify(e)).join('\n') + '\n', 'utf8');
}

describe('timelapse historical path rebasing', () => {
  let root;
  let timelapseDir;
  let observationsDir;
  let service;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'tl-rebase-'));
    timelapseDir = path.join(root, 'data', 'timelapse');
    observationsDir = path.join(root, 'notes', 'observations');
    fs.mkdirSync(timelapseDir, { recursive: true });
    fs.mkdirSync(observationsDir, { recursive: true });
    service = createTimelapseService({
      fs,
      path,
      timelapseDir,
      legacyTimelapseDirs: [path.join(root, 'mnt', 'timelapse')],
      skippedTimelapseImageCache: new Map(),
      isWithinPath,
      observationJsonlPath: (dir, date) => path.join(dir, `${date}-observations.jsonl`),
      getTerrariumPaths: () => ({ terrariumId: 'gaia', observationsDir }),
      loadRegistry: () => ({ terrariums: [{ id: 'gaia', camera_prefix: 'cam' }] }),
      residentSighted: entry => entry.resident_sighted === true,
      residentConfirmed: entry => entry.resident_confirmed === true,
      logger: { log() {}, error() {} }
    });
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  describe('normalizeTimelapseImagePath', () => {
    it('rebases a historical absolute root onto the current timelapse dir by date tail', () => {
      const real = path.join(timelapseDir, '2026', '06', '20', 'cam_20260620130000.jpg');
      writeJpeg(real);
      const historical = '/home/keeper/terrarium-tracker/timelapse/2026/06/20/cam_20260620130000.jpg';
      expect(service.normalizeTimelapseImagePath(historical)).toBe(path.resolve(real));
    });

    it('returns the resolved path unchanged when the date-tail frame does not exist', () => {
      const gone = '/home/keeper/terrarium-tracker/timelapse/2026/06/20/cam_deleted.jpg';
      expect(service.normalizeTimelapseImagePath(gone)).toBe(path.resolve(gone));
    });

    it('does not rebase a path without a YYYY/MM/DD/<file> tail', () => {
      const noTail = '/home/keeper/terrarium-tracker/timelapse/loose.jpg';
      expect(service.normalizeTimelapseImagePath(noTail)).toBe(path.resolve(noTail));
    });

    it('never escapes the timelapse dir via traversal in the tail', () => {
      const traversal = '/x/2026/06/20/../../../etc/passwd';
      expect(service.normalizeTimelapseImagePath(traversal)).toBe(path.resolve(traversal));
    });

    it('leaves blank and already-existing paths untouched', () => {
      expect(service.normalizeTimelapseImagePath('')).toBe('');
      const real = path.join(timelapseDir, '2026', '06', '21', 'cam.jpg');
      writeJpeg(real);
      expect(service.normalizeTimelapseImagePath(real)).toBe(path.resolve(real));
    });
  });

  describe('skip set for historical roots', () => {
    it('matches historical exclusions to real on-disk frames without rewriting records', () => {
      const oldRoot = '/home/keeper/terrarium-tracker/timelapse';
      const good = path.join(timelapseDir, '2026', '06', '20', 'cam_20260620130000.jpg');
      const blurry = path.join(timelapseDir, '2026', '06', '20', 'cam_20260620080000.jpg');
      writeJpeg(good);
      writeJpeg(blurry);
      writeJsonl(path.join(observationsDir, '2026-06-20-observations.jsonl'), [
        { image: `${oldRoot}/2026/06/20/cam_20260620080000.jpg`, sharpness: { status: 'blurry', score: 10 }, color: { dark_pct: 5 }, observation: { timestamp: '08:00' } },
        { image: `${oldRoot}/2026/06/20/cam_20260620130000.jpg`, sharpness: { status: 'sharp', score: 900 }, color: { dark_pct: 5 }, zones: { a: { mean: 100 } }, condensation: { fog_pct: 1, top_condensation_pct: 1 }, observation: { timestamp: '13:00' } }
      ]);

      // The blurry old-root frame resolves to its real path so all-mode filtering can exclude it.
      expect(new Set(service.getSkippedTimelapseImagePaths('gaia'))).toEqual(new Set([path.resolve(blurry)]));
    });
  });
});
