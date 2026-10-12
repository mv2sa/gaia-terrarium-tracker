'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const events = require('events');
const { EventEmitter } = events;
const { createUploadsService } = require('../../lib/services/uploads');
const { createResidentsService } = require('../../lib/services/residents');
const { createTimelapseService } = require('../../lib/services/timelapse');

function pathInsideDir(candidatePath, dir) {
  const resolved = path.resolve(candidatePath);
  const resolvedDir = path.resolve(dir);
  return resolved === resolvedDir || resolved.startsWith(resolvedDir + path.sep);
}
function writeJpeg(filePath, content = Buffer.from([0xff, 0xd8, 0xff, 0x00])) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content);
}

function writeJsonl(filePath, rows) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, rows.map(row => typeof row === 'string' ? row : JSON.stringify(row)).join('\n') + '\n', 'utf8');
}

function observationJsonlPath(observationsDir, dateStr) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(dateStr || ''))) return null;
  const filePath = path.resolve(observationsDir, `${dateStr}-observations.jsonl`);
  return pathInsideDir(filePath, observationsDir) ? filePath : null;
}

function quietLogger() {
  return { log: jest.fn(), error: jest.fn(), warn: jest.fn() };
}

function spawnWith(stdout, code = 0) {
  return jest.fn(() => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    process.nextTick(() => {
      if (stdout) child.stdout.emit('data', Buffer.from(stdout));
      child.emit('close', code);
    });
    return child;
  });
}

function createResidentsTestEnv(namespace) {
  if (typeof namespace !== 'string' || !namespace) {
    throw new Error('createResidentsTestEnv requires a non-empty namespace string');
  }
  const root = path.join(__dirname, '..', `temp_services_uploads_residents_${namespace}`);
  function resetRoot() {
    fs.rmSync(root, { recursive: true, force: true });
    fs.mkdirSync(root, { recursive: true });
  }

  function tPaths() {
    const notesDir = path.join(root, 'notes', 'primary');
    const observationsDir = path.join(notesDir, 'observations');
    const photosDir = path.join(notesDir, 'photos');
    fs.mkdirSync(observationsDir, { recursive: true });
    fs.mkdirSync(photosDir, { recursive: true });
    return {
      terrariumId: 'primary',
      terrarium: { id: 'primary', name: 'Forest', resident: 'Pico', species: 'gecko', camera_prefix: 'cam' },
      notesDir,
      photosDir,
      observationsDir,
      baselineFile: path.join(notesDir, 'baseline.md'),
      baselineJsonFile: path.join(notesDir, 'enclosure_baseline.json')
    };
  }

  function residentsDeps(overrides = {}) {
    return {
      fs,
      path,
      crypto,
      residentIdPattern: /^[a-z0-9][a-z0-9_-]*$/,
      residentPhotoSlots: new Set(['profile', 'head', 'body', 'side']),
      pathInsideDir,
      isLikelyJpeg: jest.fn(() => true),
      normalizeBaselineResidents: data => ({ ...data, residents: Array.isArray(data.residents) ? data.residents : [], resident: data.resident || (data.residents || [])[0] }),
      writeBaselineFiles: jest.fn(),
      ...overrides
    };
  }

  function createBaseline(tp) {
    fs.mkdirSync(tp.notesDir, { recursive: true });
    const baseline = { resident: { id: 'pico', photo: 'residents/pico/profile.jpg', reference_photos: { head: 'residents/pico/head.jpg' }, reference_photo_quality: { head: { ok: true }, profile: { ok: true } }, reference_photo_scores: { head: { overall: 30 }, profile: { overall: 40 } } }, residents: [{ id: 'pico', photo: 'residents/pico/profile.jpg', reference_photos: { head: 'residents/pico/head.jpg' }, reference_photo_quality: { head: { ok: true }, profile: { ok: true } }, reference_photo_scores: { head: { overall: 30 }, profile: { overall: 40 } } }, { id: 'other' }] };
    fs.writeFileSync(tp.baselineJsonFile, JSON.stringify(baseline), 'utf8');
    return baseline;
  }

  function timelapseDeps(overrides = {}) {
    const timelapseDir = path.join(root, 'timelapse');
    const outputDir = path.join(root, 'videos');
    const tp = tPaths();
    return {
      fs, path, timelapseDir,
      legacyTimelapseDirs: [path.join(root, 'legacy')], skippedTimelapseImageCache: new Map(), renderStates: new Map(),
      isWithinPath: (parentPath, childPath) => {
        const relative = path.relative(parentPath, childPath);
        return relative === '' || (!!relative && !relative.startsWith('..') && !path.isAbsolute(relative));
      },
      observationJsonlPath, getTerrariumPaths: jest.fn(() => tp),
      pathInsideDir, resolveTerrarium: jest.fn(id => ({ id: id || 'primary' })),
      loadRegistry: jest.fn(() => ({ terrariums: [{ id: 'primary', camera_prefix: 'cam' }, { id: 'other', camera_prefix: 'other' }, { id: 'latest', camera_prefix: 'latest' }] })),
      getTerrariumTimelapseOutputDir: jest.fn(() => outputDir),
      getTerrariumTimelapseVideoPath: jest.fn(id => path.join(outputDir, `${id || 'primary'}.mp4`)),
      getTerrariumTimelapseVideoUrl: jest.fn((id, filename = 'timelapse.mp4') => `/videos/${id}/${filename}`),
      logger: quietLogger(), tp, outputDir,
      ...overrides
    };
  }

  function uploadDeps(overrides = {}) {
    const tp = overrides.tp || tPaths();
    const logger = quietLogger();
    return {
      fs, path, spawn: spawnWith('2026:07:10 09:08:07|+00:00\n'),
      notesDir: path.join(root, 'notes'),
      getLocalDateStr: jest.fn(date => date instanceof Date ? date.toISOString().slice(0, 10) : '2026-07-10'),
      getTerrariumPaths: jest.fn(() => tp), logger, tp, loggerRef: logger,
      ...overrides
    };
  }

  beforeEach(resetRoot);
  afterEach(() => { jest.useRealTimers(); });
  afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

  return {
    root,
    resetRoot,
    pathInsideDir,
    writeJpeg,
    writeJsonl,
    observationJsonlPath,
    tPaths,
    quietLogger,
    residentsDeps,
    createBaseline,
    timelapseDeps,
    spawnWith,
    uploadDeps,
    createUploadsService,
    createResidentsService,
    createTimelapseService,
    fs,
    path,
    crypto,
    EventEmitter
  };
}

module.exports = {
  createResidentsTestEnv
};
