'use strict';

const express = require('express');
const fs = require('fs');
const os = require('os');
const path = require('path');
const request = require('supertest');
const { createUploadsRouter } = require('../routes/uploads');
const { createTimelapseRouter } = require('../routes/timelapse');
const { createImagesRouter } = require('../routes/images');
const {
  cameraOwnersFromRegistry,
  cameraFrameOwnershipValidation
} = require('../lib/camera-filename');

const testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'routes-uploads-images-'));
const defaultTPaths = {
  terrariumId: 'primary',
  terrarium: { id: 'primary', camera_prefix: '' },
  notesDir: path.join(testDir, 'notes', 'primary'),
  analyzerStateDir: path.join(testDir, 'notes', 'cache', 'vision'),
  photosDir: path.join(testDir, 'notes', 'primary', 'photos'),
  observationsDir: path.join(testDir, 'notes', 'primary', 'observations'),
  timelapseOutputDir: path.join(testDir, 'public', 'timelapse', 'primary')
};

function cleanTestDir() {
  fs.rmSync(testDir, { recursive: true, force: true });
}

function writeTinyJpeg(filePath) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0xff, 0xd9]));
}

function writeObservation(date, entries) {
  fs.mkdirSync(defaultTPaths.observationsDir, { recursive: true });
  fs.writeFileSync(
    path.join(defaultTPaths.observationsDir, `${date}-observations.jsonl`),
    entries.map(entry => JSON.stringify(entry)).join('\n') + '\n',
    'utf8'
  );
}

function pathInsideDir(candidatePath, dir) {
  const resolved = path.resolve(candidatePath);
  const resolvedDir = path.resolve(dir);
  return resolved === resolvedDir || resolved.startsWith(resolvedDir + path.sep);
}

function safeUploadedFilename(filename) {
  const value = String(filename || '');
  if (value !== path.basename(value)) return null;
  if (!/^uploaded_[A-Za-z0-9_.-]+\.jpe?g$/i.test(value)) return null;
  return value;
}

function safeResidentId(value) {
  const id = String(value || '');
  return /^[a-z0-9][a-z0-9-]{0,39}$/.test(id) ? id : null;
}

function normalizeResidentPhotoSlot(value) {
  return ['profile', 'head', 'body', 'side'].includes(value) ? value : 'profile';
}

function isLikelyJpeg(filePath) {
  try {
    const header = fs.readFileSync(filePath).subarray(0, 3);
    return header.length === 3 && header[0] === 0xff && header[1] === 0xd8 && header[2] === 0xff;
  } catch (_) {
    return false;
  }
}

function safeResidentReferencePhotoPath(photoPath, notesDir) {
  try {
    if (!pathInsideDir(photoPath, notesDir)) return null;
    const stat = fs.lstatSync(photoPath);
    if (!stat.isFile() || stat.isSymbolicLink()) return null;
    const realPhotoPath = fs.realpathSync(photoPath);
    const realNotesDir = fs.realpathSync(notesDir);
    if (!pathInsideDir(realPhotoPath, realNotesDir)) return null;
    if (!isLikelyJpeg(realPhotoPath)) return null;
    return realPhotoPath;
  } catch (_) {
    return null;
  }
}

function logger() {
  return { log: jest.fn(), error: jest.fn(), warn: jest.fn() };
}

function mounted(router, { tPaths = defaultTPaths, gate = false, publicDir = null, fallback = false } = {}) {
  const app = express();
  app.use(express.json());
  app.use((req, res, next) => {
    req.tPaths = typeof tPaths === 'function' ? tPaths(req) : tPaths;
    next();
  });
  if (gate) {
    app.use((req, res, next) => {
      const routePath = String(req.path || '').toLowerCase().replace(/\/+$/, '') || '/';
      if (req.method === 'POST' && [
        '/api/upload',
        '/api/analyze-latest',
        '/api/catch-up',
        '/api/uploads/score'
      ].includes(routePath)) {
        return res.status(428).json({ code: 'SAFETY_ACCEPTANCE_REQUIRED' });
      }
      return next();
    });
  }
  app.use(router);
  if (publicDir) app.use(express.static(publicDir));
  if (fallback) {
    app.get('/{*splat}', (req, res) => res.sendFile('index.html', { root: publicDir }));
  }
  return request(app);
}

function observationJsonlPath(observationsDir, dateStr) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(dateStr || ''))) return null;
  const filePath = path.resolve(observationsDir, `${dateStr}-observations.jsonl`);
  return pathInsideDir(filePath, observationsDir) ? filePath : null;
}

function uploadDeps(overrides = {}) {
  const stagedPath = path.join(testDir, 'staging', 'incoming.jpg');
  const log = logger();
  const base = {
    fs,
    path,
    uploadSinglePhoto: jest.fn((req, res, next) => {
      writeTinyJpeg(stagedPath);
      req.file = { path: stagedPath, filename: 'incoming.jpg' };
      next();
    }),
    rejectUnresolvedTerrariumUpload: jest.fn(() => false),
    explicitTerrariumId: jest.fn(req => req.tPaths?.terrariumId ?? null),
    invalidTerrariumId: Symbol('invalid-terrarium-id'),
    resolveDemoScope: jest.fn(),
    isLikelyJpeg: jest.fn(() => true),
    getExifTakenDate: jest.fn(async () => null),
    moveUploadWithoutOverwrite: jest.fn((sourcePath, targetDir, filename) => {
      fs.mkdirSync(targetDir, { recursive: true });
      const targetPath = path.join(targetDir, filename);
      fs.copyFileSync(sourcePath, targetPath);
      fs.unlinkSync(sourcePath);
      return { path: targetPath, filename };
    }),
    loadConfig: jest.fn(() => ({})),
    // Issue #238 PR4C: uploads always run the enrichment analyzer (CV grounding + eligible LLM, award bundled;
    // or a persisted CV-only observation). There is no CV-vs-LLM toggle / post-hoc CV award path.
    analyzeImageWithAgy: jest.fn(async () => ({ type: 'observation', image: '', image_time: '2026-06-18T20:00:00.000Z', photo_award_score: { overall: 9 }, observation: { datetime: '2026-06-18T20:00:00.000Z' } })),
    runCvAnalyzer: jest.fn(async () => ({ type: 'observation', image: '', observation: { datetime: '2026-06-18T20:00:00.000Z' } })),
    isUploadedObservationEntry: jest.fn(entry => entry && entry.type === 'observation'),
    scoreUploadObservationSafely: jest.fn(async () => ({ score: { overall: 9 }, error: null })),
    updateUploadedObservationAward: jest.fn(),
    appendObservationResult: jest.fn(),
    appendUploadAnalysisUnavailableObservation: jest.fn(() => ({ date: '2026-06-18' })),
    aiToolMissingResponse: jest.fn(() => ({ status: 503, body: { error: 'AI missing', code: 'AI_TOOL_NOT_CONFIGURED' } })),
    getLocalDateStr: jest.fn(() => '2026-06-18'),
    loadRegistry: jest.fn(() => ({ terrariums: [{ id: 'primary', has_camera: true }] })),
    getRegistryTerrariums: jest.fn(registry => registry.terrariums || []),
    findLatestImage: jest.fn(() => path.join(testDir, 'timelapse', 'latest.jpg')),
    observationJsonlPath: jest.fn(observationJsonlPath),
    catchUpTerrariumDate: jest.fn(async () => ({ success: true, processed: ['a.jpg'], reportUpdated: true })),
    normalizeTimelapseImagePath: jest.fn(value => path.resolve(value)),
    timelapseImageUrl: jest.fn(value => `/api/images/timelapse/${encodeURIComponent(path.basename(value))}`),
    residentSighted: jest.fn(entry => entry.resident_sighted === true),
    residentConfirmed: jest.fn(entry => entry.resident_confirmed === true),
    photoAwardScoreForEntry: jest.fn(entry => entry?.photo_award_score || null),
    rankPhotoAwardCandidates: jest.fn(candidates => candidates.map((candidate, index) => ({ ...candidate, award_rank: index + 1 }))),
    isAwardEligible: jest.fn(score => !!score),
    entryMatchesUploadedImage: jest.fn((entry, image) => path.basename(entry.image || '') === path.basename(image || '')),
    pathInsideDir,
    logger: log
  };
  const deps = { ...base, ...overrides };
  deps.runUploadAnalysis = overrides.runUploadAnalysis || jest.fn();
  deps.flushUploadAnalysis = () => Promise.resolve();
  return deps;
}

function imagesDeps(overrides = {}) {
  return {
    fs,
    path,
    timelapseDir: path.join(testDir, 'timelapse'),
    safeUploadedFilename,
    pathInsideDir,
    loadRegistry: jest.fn(() => ({
      terrariums: [{ id: 'primary', has_camera: true, camera_prefix: 'camera-a' }]
    })),
    cameraOwnersFromRegistry,
    cameraFrameOwnershipValidation,
    safeResidentId,
    normalizeResidentPhotoSlot,
    safeResidentReferencePhotoPath,
    ...overrides
  };
}

function makeRenderState(overrides = {}) {
  return {
    status: 'idle',
    error: null,
    lastCompleted: null,
    videoUrl: '/timelapse/primary/timelapse.mp4',
    outputPath: path.join(defaultTPaths.timelapseOutputDir, 'timelapse.mp4'),
    posterUrl: null,
    downscaleHd: false,
    skipBlurry: true,
    ...overrides
  };
}

function timelapseDeps(overrides = {}) {
  const { state: stateOverrides = {}, ...restOverrides } = overrides;
  const state = makeRenderState(stateOverrides);
  const log = logger();
  const spawn = jest.fn((command, args) => {
    const outputPath = args[args.length - 1];
    const { EventEmitter } = require('events');
    const { PassThrough } = require('stream');
    const child = new EventEmitter();
    child.stderr = new PassThrough(); child.stdout = new PassThrough();
    setImmediate(() => {
      if (restOverrides.spawnStderr) child.stderr.write(restOverrides.spawnStderr);
      if ((restOverrides.spawnCode || 0) === 0) {
        fs.mkdirSync(path.dirname(outputPath), { recursive: true });
        fs.writeFileSync(outputPath, 'video', 'utf8');
        // Truthful terminal progress at the cap the production encoder requested.
        const capIndex = args.indexOf('-frames:v');
        if (capIndex >= 0) child.stdout.write(`frame=${args[capIndex + 1]}\nprogress=end\n`);
      }
      child.stderr.end(); child.stdout.end(); child.emit('close', restOverrides.spawnCode || 0);
    });
    return child;
  });
  const deps = {
    fs,
    path,
    os: { tmpdir: () => path.join(testDir, 'timelapse-work') },
    spawn,
    timelapseDir: path.join(testDir, 'timelapse'),
    timelapseHdScaleFilter: 'scale=hd',
    timelapseOutputFps: 30,
    allPhotosFrameDurationSeconds: 1 / 30,
    selectRenderFrames: jest.fn(async () => ({ photos: [
      path.join(testDir, 'timelapse', '2026', '06', '18', 'img A.jpg'),
      path.join(testDir, 'timelapse', '2026', '06', '19', 'img B.jpg')
    ], quality: { included: 2 } })),
    timelapseImageUrl: jest.fn(image => `/api/images/timelapse/${path.basename(image).replace(/ /g, '%20')}`),
    parseClockToMinutes: jest.fn(value => (value === '08:00' ? 480 : (value === '18:00' ? 1080 : null))),
    buildFfmpegConcatList: jest.fn(photos => photos.map(photo => `file '${photo}'`).join('\n') + '\n'),
    getRenderState: jest.fn(() => state),
    findLatestGeneratedTimelapseVideo: jest.fn(() => null),
    getTerrariumTimelapseVideoPath: jest.fn((terrariumId, filename = 'timelapse.mp4') => path.join(defaultTPaths.timelapseOutputDir, filename)),
    getTerrariumTimelapseVideoUrl: jest.fn((terrariumId, filename = 'timelapse.mp4') => `/timelapse/${terrariumId}/${filename}`),
    logger: log,
    state,
    spawn,
    ...restOverrides
  };
  deps.prepareRenderFrames = overrides.prepareRenderFrames || jest.fn(async (tPaths, options) => {
    const selected = await deps.selectRenderFrames(tPaths, options);
    return { ...selected, encodingPhotos: selected.photos, cleanup: async () => {} };
  });
  return deps;
}


module.exports = {
  express, fs, path, request,
  createUploadsRouter, createTimelapseRouter, createImagesRouter,
  testDir, defaultTPaths, cleanTestDir, writeTinyJpeg, writeObservation,
  pathInsideDir, mounted,
  uploadDeps, imagesDeps, timelapseDeps
};
