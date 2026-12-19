'use strict';

const express = require('express');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const request = require('supertest');
const { createResidentsRouter } = require('../routes/residents');
const { createUploadsService } = require('../lib/services/uploads');
const {
  createResidentUploadArtifact,
  captureFileIdentity,
  fileIdentityMatches
} = require('../lib/upload-analysis');

const testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'routes-residents-artifact-'));
const notesDir = path.join(testDir, 'notes');
const defaultTPaths = {
  terrariumId: 'primary',
  terrarium: { id: 'primary', has_camera: true, camera_prefix: 'camera-a' },
  notesDir: path.join(notesDir, 'primary'),
  analyzerStateDir: path.join(notesDir, 'cache', 'vision'),
  photosDir: path.join(notesDir, 'primary', 'photos'),
  observationsDir: path.join(notesDir, 'primary', 'observations'),
  baselineJsonFile: path.join(notesDir, 'primary', 'enclosure_baseline.json')
};

function cleanTestDir() {
  fs.rmSync(testDir, { recursive: true, force: true });
}

function ensureDirs() {
  fs.mkdirSync(defaultTPaths.notesDir, { recursive: true });
  fs.mkdirSync(defaultTPaths.photosDir, { recursive: true });
  fs.mkdirSync(defaultTPaths.observationsDir, { recursive: true });
}

function pathInsideDir(candidatePath, dir) {
  const resolved = path.resolve(candidatePath);
  const resolvedDir = path.resolve(dir);
  return resolved === resolvedDir || resolved.startsWith(resolvedDir + path.sep);
}

function getLocalDateStr(date = new Date()) {
  return date.toISOString().slice(0, 10);
}

function moveUploadWithoutOverwrite(sourcePath, targetDir, filename) {
  if (!fs.existsSync(targetDir)) fs.mkdirSync(targetDir, { recursive: true });
  const ext = path.extname(filename);
  const stem = filename.slice(0, filename.length - ext.length);
  for (let i = 0; i < 1000; i += 1) {
    const candidateName = i === 0 ? filename : `${stem}-${i}${ext}`;
    const candidatePath = path.join(targetDir, candidateName);
    try {
      fs.copyFileSync(sourcePath, candidatePath, fs.constants.COPYFILE_EXCL);
      fs.unlinkSync(sourcePath);
      return { path: candidatePath, filename: candidateName };
    } catch (err) {
      if (err.code === 'EEXIST') continue;
      throw err;
    }
  }
  throw new Error(`Could not allocate a unique upload filename for ${filename}`);
}

function logger() {
  return { log: jest.fn(), error: jest.fn() };
}

function mounted(router) {
  const app = express();
  app.use(express.json());
  app.use((req, res, next) => {
    req.tPaths = defaultTPaths;
    next();
  });
  app.use(router);
  return request(app);
}

function normalizeBaselineResidents(data = {}) {
  return {
    ...data,
    residents: Array.isArray(data.residents) ? data.residents : (data.resident ? [data.resident] : [])
  };
}

function residentPhotoRelativePath(residentId, slot = 'profile') {
  return `residents/${residentId}/${slot}.jpg`;
}

function residentPhotoFingerprint(photoPath) {
  const stat = fs.statSync(photoPath);
  return `${stat.size}:${Math.trunc(stat.mtimeMs)}`;
}

function ensureSafeResidentPhotoDir(tPaths, residentId) {
  const residentsDir = path.join(tPaths.notesDir, 'residents');
  const targetDir = path.join(residentsDir, residentId);
  if (!pathInsideDir(targetDir, tPaths.notesDir)) return null;
  fs.mkdirSync(targetDir, { recursive: true });
  return { targetDir, realTargetDir: fs.realpathSync(targetDir), realNotesDir: fs.realpathSync(tPaths.notesDir) };
}

function existingSafeResidentPhotoDir(tPaths, residentId) {
  const targetDir = path.join(tPaths.notesDir, 'residents', residentId);
  if (!pathInsideDir(targetDir, tPaths.notesDir)) return null;
  return { targetDir, exists: fs.existsSync(targetDir) };
}

function safeResidentReferencePhotoPath(photoPath, dir) {
  if (!pathInsideDir(photoPath, dir) || !fs.existsSync(photoPath)) return null;
  const stat = fs.lstatSync(photoPath);
  return stat.isFile() && !stat.isSymbolicLink() ? photoPath : null;
}

function residentsDeps(overrides = {}) {
  const deps = {
    fs,
    path,
    crypto,
    uploadSinglePhoto: (req, res, next) => next(),
    rejectUnresolvedTerrariumUpload: jest.fn(() => false),
    explicitTerrariumId: jest.fn(req => req.tPaths?.terrariumId ?? null),
    invalidTerrariumId: Symbol('invalid-terrarium-id'),
    resolveDemoScope: jest.fn(),
    getLocalDateStr,
    safeResidentId: jest.fn(value => /^[a-z0-9][a-z0-9-]{0,39}$/.test(String(value || '')) ? String(value) : null),
    isLikelyJpeg: jest.fn(() => true),
    requestedResidentPhotoSlot: jest.fn(req => {
      const slot = req.query.slot ?? req.body?.slot ?? 'profile';
      return ['profile', 'head', 'body', 'side'].includes(String(slot)) ? String(slot) : null;
    }),
    pathInsideDir,
    ensureSafeResidentPhotoDir,
    clearBaselineResidentPhotoQuality: jest.fn(() => true),
    residentPhotoRelativePath,
    residentPhotoFingerprint,
    safeResidentReferencePhotoPath,
    normalizeBaselineResidents: jest.fn(normalizeBaselineResidents),
    residentForReferenceScore: jest.fn((baseline, id) => (baseline.residents || []).find(r => r.id === id) || {}),
    scoreResidentReferencePhotoWithAi: jest.fn(async () => ({ status: 'excellent', score: 0.95 })),
    persistBaselineResidentPhotoScore: jest.fn(() => true),
    setAiStatus: jest.fn(),
    residentReferenceStatusForScore: jest.fn(() => 'needs_replacement'),
    existingSafeResidentPhotoDir,
    clearBaselineResidentPhotoReference: jest.fn(() => true),
    createResidentUploadArtifact: jest.fn(() => null),
    runUploadAnalysis: jest.fn(() => Promise.resolve({})),
    scheduleUploadAnalysis: jest.fn((_terrariumId, task) => Promise.resolve().then(task)),
    captureFileIdentity,
    fileIdentityMatches,
    appendUploadAnalysisUnavailableObservation: jest.fn(() => Promise.resolve()),
    getExifTakenDate: jest.fn(() => Promise.resolve(null)),
    logger: logger(),
    ...overrides
  };
  deps.resolveUploadTakenDate = overrides.resolveUploadTakenDate || createUploadsService({ getExifTakenDate: deps.getExifTakenDate, logger: deps.logger }).resolveUploadTakenDate;
  return deps;
}

function uploadWithFile(filePath, extra = {}) {
  return (req, res, next) => {
    req.file = { path: filePath, filename: path.basename(filePath), ...extra };
    next();
  };
}

beforeEach(() => {
  cleanTestDir();
  ensureDirs();
  jest.useRealTimers();
});

test('an unsupported Timeline hard link restores the previous resident reference and explains the requirement', async () => {
  const target = path.join(defaultTPaths.notesDir, 'residents', 'picasso', 'profile.jpg');
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, 'old-photo');
  const staged = path.join(testDir, 'new.jpg');
  fs.writeFileSync(staged, 'new-photo');
  const io = { ...fs, linkSync() { throw Object.assign(new Error('private path'), { code: 'EOPNOTSUPP' }); } };
  const uploads = createUploadsService({ fs: io, path });
  const createArtifact = createResidentUploadArtifact({ fs: io, path, notesDir, getLocalDateStr,
    moveUploadWithoutOverwrite: uploads.moveUploadWithoutOverwrite });
  const deps = residentsDeps({ uploadSinglePhoto: uploadWithFile(staged), createResidentUploadArtifact: createArtifact });
  const result = await mounted(createResidentsRouter(deps)).post('/api/residents/picasso/photo').send({});
  expect(result.status).toBe(500);
  expect(result.body.error).toContain('hard links');
  expect(result.body.error).not.toContain('private path');
  expect(fs.readFileSync(target, 'utf8')).toBe('old-photo');
  expect(fs.readdirSync(defaultTPaths.photosDir)).toEqual([]);
  expect(deps.clearBaselineResidentPhotoQuality).not.toHaveBeenCalled();
});

test('rolls back resident media when baseline metadata conflicts', async () => {
  const target = path.join(defaultTPaths.notesDir, 'residents', 'picasso', 'profile.jpg');
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, 'old-photo');
  const staged = path.join(testDir, 'replacement.jpg');
  fs.writeFileSync(staged, 'new-photo');
  const conflict = () => { throw Object.assign(new Error('conflict'), { code: 'BASELINE_EPOCH_CONFLICT' }); };
  const artifactPath = path.join(testDir, 'replacement-artifact.jpg');
  const createArtifact = jest.fn(() => { fs.writeFileSync(artifactPath, 'artifact'); return { path: artifactPath, filename: 'replacement-artifact.jpg' }; });
  const replaced = await mounted(createResidentsRouter(residentsDeps({ uploadSinglePhoto: uploadWithFile(staged), createResidentUploadArtifact: createArtifact, clearBaselineResidentPhotoQuality: conflict }))).post('/api/residents/picasso/photo').send({});
  expect(replaced.status).toBe(500);
  expect(fs.readFileSync(target, 'utf8')).toBe('old-photo');
  expect(fs.existsSync(artifactPath)).toBe(false);

  fs.unlinkSync(target);
  const newStaged = path.join(testDir, 'new-conflict.jpg');
  fs.writeFileSync(newStaged, 'new-photo');
  const added = await mounted(createResidentsRouter(residentsDeps({ uploadSinglePhoto: uploadWithFile(newStaged), clearBaselineResidentPhotoQuality: conflict }))).post('/api/residents/picasso/photo').send({});
  expect(added.status).toBe(500);
  expect(fs.existsSync(target)).toBe(false);

  const workspaceStaged = path.join(testDir, 'workspace-conflict.jpg');
  fs.writeFileSync(workspaceStaged, 'new-photo');
  const workspaceArtifactPath = path.join(testDir, 'workspace-artifact.jpg');
  const workspace = await mounted(createResidentsRouter(residentsDeps({
    uploadSinglePhoto: uploadWithFile(workspaceStaged),
    commitWorkspaceUpload: jest.fn(async ({ commitUpload }) => { const stored = await commitUpload(); fs.unlinkSync(stored.path); return stored; }),
    createResidentUploadArtifact: jest.fn(() => { fs.writeFileSync(workspaceArtifactPath, 'artifact'); return { path: workspaceArtifactPath, filename: 'workspace-artifact.jpg' }; }),
    clearBaselineResidentPhotoQuality: conflict
  }))).post('/api/residents/picasso/photo').send({});
  expect(workspace.status).toBe(500);
  expect(fs.existsSync(workspaceArtifactPath)).toBe(false);
});

test('keeps committed resident media when only derived baseline Markdown fails', async () => {
  const target = path.join(defaultTPaths.notesDir, 'residents', 'picasso', 'profile.jpg');
  const staged = path.join(testDir, 'derived-failure.jpg');
  fs.writeFileSync(staged, 'new-photo');
  const artifactPath = path.join(testDir, 'derived-artifact.jpg');
  const derivedFailure = () => { throw Object.assign(new Error('markdown'), { authoritativeCommitted: true, code: 'BASELINE_DERIVED_WRITE_FAILED' }); };
  const uploaded = await mounted(createResidentsRouter(residentsDeps({
    uploadSinglePhoto: uploadWithFile(staged),
    createResidentUploadArtifact: jest.fn(() => { fs.writeFileSync(artifactPath, 'artifact'); return { path: artifactPath, filename: 'derived-artifact.jpg' }; }),
    clearBaselineResidentPhotoQuality: derivedFailure
  }))).post('/api/residents/picasso/photo').send({});
  expect(uploaded.status).toBe(200);
  expect(fs.readFileSync(target, 'utf8')).toBe('new-photo');
  expect(fs.existsSync(artifactPath)).toBe(true);

  const deleted = await mounted(createResidentsRouter(residentsDeps({ clearBaselineResidentPhotoReference: derivedFailure }))).delete('/api/residents/picasso/photo').send({});
  expect(deleted.status).toBe(200);
  expect(deleted.body.deleted).toBe(true);
  expect(fs.existsSync(target)).toBe(false);
});

test('failed upload rollback preserves a concurrent successor and discards its stale backup', async () => {
  const target = path.join(defaultTPaths.notesDir, 'residents', 'picasso', 'profile.jpg');
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, 'old-photo');
  const staged = path.join(testDir, 'concurrent-successor.jpg');
  fs.writeFileSync(staged, 'request-photo');
  const response = await mounted(createResidentsRouter(residentsDeps({
    uploadSinglePhoto: uploadWithFile(staged),
    clearBaselineResidentPhotoQuality: jest.fn(() => {
      fs.writeFileSync(target, 'request-photo');
      throw Object.assign(new Error('conflict'), { code: 'BASELINE_EPOCH_CONFLICT' });
    })
  }))).post('/api/residents/picasso/photo').send({});
  expect(response.status).toBe(500);
  expect(fs.readFileSync(target, 'utf8')).toBe('request-photo');
  expect(fs.readdirSync(path.dirname(target)).some(name => name.endsWith('.prev.bak'))).toBe(false);
});

test('inner rollback preserves a successor installed before staged cleanup fails', async () => {
  const target = path.join(defaultTPaths.notesDir, 'residents', 'picasso', 'profile.jpg');
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, 'old-photo');
  const staged = path.join(testDir, 'inner-successor.jpg');
  fs.writeFileSync(staged, 'same-bytes');
  const fsWithInterleave = {
    ...fs,
    unlinkSync: jest.fn(file => {
      if (file === staged) {
        fs.writeFileSync(target, 'same-bytes');
        throw new Error('staged cleanup failed');
      }
      return fs.unlinkSync(file);
    })
  };
  const response = await mounted(createResidentsRouter(residentsDeps({ fs: fsWithInterleave, uploadSinglePhoto: uploadWithFile(staged) }))).post('/api/residents/picasso/photo').send({});
  expect(response.status).toBe(500);
  expect(fs.readFileSync(target, 'utf8')).toBe('same-bytes');
  expect(fs.readdirSync(path.dirname(target)).some(name => name.endsWith('.prev.bak'))).toBe(false);
});

test('generation helpers fail closed when media vanishes during rollback checks', async () => {
  const staged = path.join(testDir, 'vanishing-generation.jpg');
  fs.writeFileSync(staged, 'photo');
  const fsWithVanishingStat = {
    ...fs,
    statSync: jest.fn(file => {
      if (String(file).endsWith('profile.jpg')) throw Object.assign(new Error('gone'), { code: 'ENOENT' });
      return fs.statSync(file, { bigint: true });
    })
  };
  const response = await mounted(createResidentsRouter(residentsDeps({ fs: fsWithVanishingStat, uploadSinglePhoto: uploadWithFile(staged) }))).post('/api/residents/picasso/photo').send({});
  expect(response.status).toBe(200);
});

afterAll(() => {
  cleanTestDir();
});

describe('resident photo upload artifact', () => {
  test('stores a resident artifact without registering background analysis', async () => {
    const staged = path.join(testDir, 'staged-lifecycle.jpg');
    fs.writeFileSync(staged, 'jpeg-bytes', 'utf8');
    const artifactName = 'uploaded_resident_lifecycle.jpg';
    const deps = residentsDeps({
      uploadSinglePhoto: jest.fn(uploadWithFile(staged)),
      createResidentUploadArtifact: ({ tPaths, residentPhotoPath }) => {
        const artifactPath = path.join(tPaths.photosDir, artifactName);
        fs.copyFileSync(residentPhotoPath, artifactPath);
        return { filename: artifactName, path: artifactPath, image_time: new Date().toISOString() };
      },
      scheduleUploadAnalysis: jest.fn(),
      runUploadAnalysis: jest.fn()
    });

    const response = await mounted(createResidentsRouter(deps)).post('/api/residents/picasso/photo').send({});
    expect(response.status).toBe(200);
    expect(deps.scheduleUploadAnalysis).not.toHaveBeenCalled();
    expect(deps.runUploadAnalysis).not.toHaveBeenCalled();
  });

  test('defaults capture-date resolution to the non-demo EXIF path', async () => {
    const exifDate = new Date('2026-02-01T12:00:00.000Z');
    const getExifTakenDate = jest.fn(() => Promise.resolve(exifDate));
    const { resolveUploadTakenDate } = createUploadsService({ getExifTakenDate, logger: logger() });

    await expect(resolveUploadTakenDate({ filePath: '/tmp/photo.jpg' })).resolves.toEqual(exifDate);
    expect(getExifTakenDate).toHaveBeenCalledWith('/tmp/photo.jpg');
  });

  test('creates a normal Uploads artifact and cache-safe URL for every resident photo upload', async () => {
    const staged = path.join(testDir, 'staged-artifact.jpg');
    fs.writeFileSync(staged, 'jpeg-bytes', 'utf8');
    const analyzeImageWithAgy = jest.fn(async () => ({
      image: 'uploaded_2026-06-19T12-00-00-000Z.jpg',
      image_time: '2026-06-19T12:00:00.000Z',
      observation: { timestamp: '12:00', datetime: '2026-06-19T12:00:00.000Z', summary: 'resident reference' },
      resident_sighted: true,
      resident_notes: 'Reference photo',
      generation_source: 'llm'
    }));
    const appendObservationResult = jest.fn(() => Promise.resolve());
    const runUploadAnalysis = jest.fn(async ({ imagePath, takenDate, tPaths }) => {
      const result = await analyzeImageWithAgy(imagePath, true, tPaths, { fuelPolicy: 'manual_vision' });
      await appendObservationResult(tPaths, result, getLocalDateStr(takenDate));
      return result;
    });
    const createArtifact = ({ tPaths, residentPhotoPath, takenDate }) => {
      const artifactDate = takenDate || new Date();
      const formattedTime = artifactDate.toISOString().replace(/[:.]/g, '-');
      const filename = `uploaded_${formattedTime}.jpg`;
      const targetDir = tPaths.photosDir;
      if (!fs.existsSync(targetDir)) fs.mkdirSync(targetDir, { recursive: true });
      const artifactPath = path.join(targetDir, filename);
      fs.copyFileSync(residentPhotoPath, artifactPath);
      fs.utimesSync(artifactPath, artifactDate, artifactDate);
      return {
        filename,
        path: artifactPath,
        image_time: artifactDate.toISOString(),
        image_url: `/api/images/uploaded/${encodeURIComponent(filename)}?terrarium=${encodeURIComponent(tPaths.terrariumId)}`,
        date: getLocalDateStr(artifactDate)
      };
    };
    const schedule = jest.fn((_terrariumId, task) => Promise.resolve().then(task));
    const deps = residentsDeps({
      uploadSinglePhoto: jest.fn(uploadWithFile(staged)),
      createResidentUploadArtifact: createArtifact,
      runUploadAnalysis,
      scheduleUploadAnalysis: schedule,
      captureFileIdentity: (fs, filePath) => ({ hash: crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex') }),
      fileIdentityMatches: () => true
    });

    const response = await mounted(createResidentsRouter(deps)).post('/api/residents/picasso/photo').send({});

    expect(response.status).toBe(200);
    expect(response.body.ok).toBe(true);
    expect(response.body.url).toBeUndefined();
    expect(response.body.photo).toBe('residents/picasso/profile.jpg');
    expect(response.body.reference_photo).toBe('residents/picasso/profile.jpg');
    expect(response.body.photo_fingerprint).toBeTruthy();
    expect(response.body.upload_image).toMatchObject({
      filename: expect.stringMatching(/^uploaded_/),
      image_url: expect.stringMatching(/\/api\/images\/uploaded\//)
    });
    const artifactPath = path.join(defaultTPaths.photosDir, response.body.upload_image.filename);
    expect(fs.existsSync(artifactPath)).toBe(true);
    expect(response.body.upload_image.path).toBeUndefined();
    expect(fs.existsSync(path.join(defaultTPaths.notesDir, 'residents', 'picasso', 'profile.jpg'))).toBe(true);
    // Wait for the scheduled background analysis to complete.
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(schedule).not.toHaveBeenCalled();
    expect(analyzeImageWithAgy).not.toHaveBeenCalled();
    expect(appendObservationResult).not.toHaveBeenCalled();
  });

  test('uses client lastModified for the artifact timestamp when EXIF is absent', async () => {
    const staged = path.join(testDir, 'staged-lastmodified.jpg');
    fs.writeFileSync(staged, 'jpeg-bytes', 'utf8');
    const clientDate = new Date('2026-03-15T14:30:00.000Z');
    let capturedTakenDate;
    const createArtifact = jest.fn(({ tPaths, residentPhotoPath, takenDate }) => {
      capturedTakenDate = takenDate;
      const formattedTime = takenDate.toISOString().replace(/[:.]/g, '-');
      const filename = `uploaded_${formattedTime}.jpg`;
      const targetDir = tPaths.photosDir;
      const artifactPath = path.join(targetDir, filename);
      fs.copyFileSync(residentPhotoPath, artifactPath);
      return {
        filename,
        path: artifactPath,
        image_time: takenDate.toISOString(),
        image_url: `/api/images/uploaded/${encodeURIComponent(filename)}?terrarium=${encodeURIComponent(tPaths.terrariumId)}`,
        date: getLocalDateStr(takenDate)
      };
    });
    const getExif = jest.fn(() => Promise.resolve(null));
    const deps = residentsDeps({
      uploadSinglePhoto: jest.fn(uploadWithFile(staged, { lastModified: clientDate.getTime() })),
      createResidentUploadArtifact: createArtifact,
      getExifTakenDate: getExif
    });

    const response = await mounted(createResidentsRouter(deps))
      .post('/api/residents/picasso/photo')
      .send({ lastModified: String(clientDate.getTime()) });

    expect(response.status).toBe(200);
    expect(getExif).toHaveBeenCalledWith(staged);
    expect(capturedTakenDate.toISOString()).toBe(clientDate.toISOString());
    expect(response.body.upload_image.image_time).toBe(clientDate.toISOString());
  });

  test('uses EXIF DateTimeOriginal for the artifact timestamp when present', async () => {
    const staged = path.join(testDir, 'staged-exif.jpg');
    fs.writeFileSync(staged, 'jpeg-bytes', 'utf8');
    const exifDate = new Date('2026-02-10T09:15:00.000Z');
    let capturedTakenDate;
    const createArtifact = jest.fn(({ tPaths, residentPhotoPath, takenDate }) => {
      capturedTakenDate = takenDate;
      const formattedTime = takenDate.toISOString().replace(/[:.]/g, '-');
      const filename = `uploaded_${formattedTime}.jpg`;
      const targetDir = tPaths.photosDir;
      const artifactPath = path.join(targetDir, filename);
      fs.copyFileSync(residentPhotoPath, artifactPath);
      return {
        filename,
        path: artifactPath,
        image_time: takenDate.toISOString(),
        image_url: `/api/images/uploaded/${encodeURIComponent(filename)}?terrarium=${encodeURIComponent(tPaths.terrariumId)}`,
        date: getLocalDateStr(takenDate)
      };
    });
    const getExif = jest.fn(() => Promise.resolve(exifDate));
    const deps = residentsDeps({
      uploadSinglePhoto: jest.fn(uploadWithFile(staged, { lastModified: Date.now() })),
      createResidentUploadArtifact: createArtifact,
      getExifTakenDate: getExif
    });

    const response = await mounted(createResidentsRouter(deps))
      .post('/api/residents/picasso/photo')
      .send({ lastModified: String(Date.now()) });

    expect(response.status).toBe(200);
    expect(getExif).toHaveBeenCalledWith(staged);
    expect(capturedTakenDate.toISOString()).toBe(exifDate.toISOString());
    expect(response.body.upload_image.image_time).toBe(exifDate.toISOString());
  });

  test('createResidentUploadArtifact copies a resident photo into the uploads directory', () => {
    const residentPhotoPath = path.join(defaultTPaths.notesDir, 'source.jpg');
    fs.writeFileSync(residentPhotoPath, 'jpeg-bytes', 'utf8');
    const createArtifact = createResidentUploadArtifact({
      fs, path, getLocalDateStr, moveUploadWithoutOverwrite
    });

    const artifact = createArtifact({ tPaths: defaultTPaths, residentPhotoPath });

    expect(artifact.filename).toMatch(/^uploaded_/);
    expect(artifact.path).toContain(defaultTPaths.photosDir);
    expect(fs.existsSync(artifact.path)).toBe(true);
  });

  test('createResidentUploadArtifact logs and continues when utimes fails', () => {
    const residentPhotoPath = path.join(defaultTPaths.notesDir, 'source.jpg');
    fs.writeFileSync(residentPhotoPath, 'jpeg-bytes', 'utf8');
    const logger = { error: jest.fn(), log: jest.fn() };
    const createArtifact = createResidentUploadArtifact({
      fs: {
        ...fs,
        utimesSync: jest.fn(() => { throw new Error('read-only fs'); })
      },
      path,
      getLocalDateStr,
      moveUploadWithoutOverwrite,
      logger
    });

    const artifact = createArtifact({ tPaths: defaultTPaths, residentPhotoPath });

    expect(artifact.filename).toMatch(/^uploaded_/);
    expect(fs.existsSync(artifact.path)).toBe(true);
    expect(logger.error).toHaveBeenCalledWith('[resident upload artifact] Failed to set utimes on file:', expect.any(Error));
  });

  test('createResidentUploadArtifact creates photosDir if missing', () => {
    const altPhotosDir = path.join(testDir, 'new-photos');
    fs.rmSync(altPhotosDir, { recursive: true, force: true });
    const residentPhotoPath = path.join(defaultTPaths.notesDir, 'source.jpg');
    fs.writeFileSync(residentPhotoPath, 'jpeg-bytes', 'utf8');
    const createArtifact = createResidentUploadArtifact({
      fs, path, getLocalDateStr, moveUploadWithoutOverwrite
    });

    const artifact = createArtifact({
      tPaths: { ...defaultTPaths, photosDir: altPhotosDir },
      residentPhotoPath
    });

    expect(fs.existsSync(altPhotosDir)).toBe(true);
    expect(fs.existsSync(artifact.path)).toBe(true);
    expect(artifact.path.startsWith(altPhotosDir)).toBe(true);
  });

  test('createResidentUploadArtifact removes tmpCopy even when move fails', () => {
    const altPhotosDir = path.join(testDir, 'failing-photos');
    fs.rmSync(altPhotosDir, { recursive: true, force: true });
    const residentPhotoPath = path.join(defaultTPaths.notesDir, 'source.jpg');
    fs.writeFileSync(residentPhotoPath, 'jpeg-bytes', 'utf8');

    let tmpCopyPath;
    const instrumentedFs = {
      ...fs,
      copyFileSync: (src, dest, ...args) => {
        tmpCopyPath = dest;
        return fs.copyFileSync(src, dest, ...args);
      }
    };
    const createArtifact = createResidentUploadArtifact({
      fs: instrumentedFs,
      path,
      getLocalDateStr,
      moveUploadWithoutOverwrite: () => { throw new Error('move failed'); },
      logger: { error: jest.fn(), log: jest.fn() }
    });

    expect(() => createArtifact({ tPaths: { ...defaultTPaths, photosDir: altPhotosDir }, residentPhotoPath })).toThrow('move failed');
    expect(tmpCopyPath).toBeTruthy();
    expect(fs.existsSync(tmpCopyPath)).toBe(false);
  });

  afterAll(() => {
    cleanTestDir();
  });
});
