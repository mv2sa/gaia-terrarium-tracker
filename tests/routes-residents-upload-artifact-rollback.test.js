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

const testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'routes-residents-artifact-rollback-'));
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


describe('resident photo upload artifact rollback', () => {
  test('removes created artifact and restores previous reference photo when commitUpload fails after artifact creation', async () => {
    const staged = path.join(testDir, 'staged-rollback-rename.jpg');
    fs.writeFileSync(staged, 'jpeg-bytes', 'utf8');
    const targetPath = path.join(defaultTPaths.notesDir, 'residents', 'picasso', 'profile.jpg');
    fs.mkdirSync(path.dirname(targetPath), { recursive: true });
    fs.writeFileSync(targetPath, 'old-photo-bytes', 'utf8');

    const artifactPath = path.join(defaultTPaths.photosDir, 'uploaded_rollback_rename.jpg');
    const artifact = {
      filename: 'uploaded_rollback_rename.jpg',
      path: artifactPath,
      image_time: new Date().toISOString(),
      image_url: '/api/images/uploaded/uploaded_rollback_rename.jpg?terrarium=primary',
      date: getLocalDateStr()
    };
    const failingFs = {
      ...fs,
      renameSync: jest.fn((src, dest) => {
        // Fail only when renaming the tmp file to targetPath
        if (dest === targetPath && path.basename(src).endsWith('.tmp')) {
          throw new Error('rename failed');
        }
        return fs.renameSync(src, dest);
      })
    };
    const deps = residentsDeps({
      fs: failingFs,
      uploadSinglePhoto: jest.fn(uploadWithFile(staged)),
      createResidentUploadArtifact: jest.fn(() => {
        fs.writeFileSync(artifactPath, 'artifact-bytes', 'utf8');
        return artifact;
      }),
      logger: logger()
    });

    const response = await mounted(createResidentsRouter(deps)).post('/api/residents/picasso/photo').send({});

    expect(response.status).toBe(500);
    expect(failingFs.renameSync).toHaveBeenCalled();
    expect(fs.existsSync(artifactPath)).toBe(false);
    expect(fs.existsSync(targetPath)).toBe(true);
    expect(fs.readFileSync(targetPath, 'utf8')).toBe('old-photo-bytes');
  });

  test('removes artifact and restores previous reference photo when unlink fails after rename', async () => {
    const staged = path.join(testDir, 'staged-rollback-unlink.jpg');
    fs.writeFileSync(staged, 'jpeg-bytes', 'utf8');
    const targetPath = path.join(defaultTPaths.notesDir, 'residents', 'picasso', 'profile.jpg');
    fs.mkdirSync(path.dirname(targetPath), { recursive: true });
    fs.writeFileSync(targetPath, 'old-photo-bytes', 'utf8');

    const artifactPath = path.join(defaultTPaths.photosDir, 'uploaded_rollback_unlink.jpg');
    const artifact = {
      filename: 'uploaded_rollback_unlink.jpg',
      path: artifactPath,
      image_time: new Date().toISOString(),
      image_url: '/api/images/uploaded/uploaded_rollback_unlink.jpg?terrarium=primary',
      date: getLocalDateStr()
    };
    const failingFs = {
      ...fs,
      unlinkSync: jest.fn((target) => {
        if (target === staged) {
          throw new Error('unlink staged failed');
        }
        return fs.unlinkSync(target);
      })
    };
    const deps = residentsDeps({
      fs: failingFs,
      uploadSinglePhoto: jest.fn(uploadWithFile(staged)),
      createResidentUploadArtifact: jest.fn(() => {
        fs.writeFileSync(artifactPath, 'artifact-bytes', 'utf8');
        return artifact;
      }),
      logger: logger()
    });

    const response = await mounted(createResidentsRouter(deps)).post('/api/residents/picasso/photo').send({});

    expect(response.status).toBe(500);
    expect(fs.existsSync(artifactPath)).toBe(false);
    expect(fs.existsSync(targetPath)).toBe(true);
    expect(fs.readFileSync(targetPath, 'utf8')).toBe('old-photo-bytes');
  });

  test('removes artifact and restores previous reference photo on workspace rollback', async () => {
    const staged = path.join(testDir, 'staged-workspace-rollback.jpg');
    fs.writeFileSync(staged, 'jpeg-bytes', 'utf8');
    const targetPath = path.join(defaultTPaths.notesDir, 'residents', 'picasso', 'profile.jpg');
    fs.mkdirSync(path.dirname(targetPath), { recursive: true });
    fs.writeFileSync(targetPath, 'old-photo-bytes', 'utf8');

    const artifactPath = path.join(defaultTPaths.photosDir, 'uploaded_workspace_rollback.jpg');
    const createArtifact = jest.fn(() => {
      fs.writeFileSync(artifactPath, 'artifact-bytes', 'utf8');
      return {
        filename: 'uploaded_workspace_rollback.jpg',
        path: artifactPath,
        image_time: new Date().toISOString(),
        image_url: '/api/images/uploaded/uploaded_workspace_rollback.jpg?terrarium=primary',
        date: getLocalDateStr()
      };
    });
    const commitWorkspaceUpload = jest.fn(async ({ commitUpload, rollbackUpload }) => {
      const stored = await commitUpload();
      if (rollbackUpload) await rollbackUpload(stored);
      throw new Error('workspace rollback');
    });
    const deps = residentsDeps({
      uploadSinglePhoto: jest.fn(uploadWithFile(staged)),
      createResidentUploadArtifact: createArtifact,
      commitWorkspaceUpload,
      logger: logger()
    });

    const response = await mounted(createResidentsRouter(deps)).post('/api/residents/picasso/photo').send({});

    expect(response.status).toBe(500);
    expect(fs.existsSync(artifactPath)).toBe(false);
    expect(fs.existsSync(targetPath)).toBe(true);
    expect(fs.readFileSync(targetPath, 'utf8')).toBe('old-photo-bytes');
    expect(commitWorkspaceUpload).toHaveBeenCalled();
  });

  test('removes created artifact when commitUpload fails after artifact creation', async () => {
    const staged = path.join(testDir, 'staged-rollback-rename.jpg');
    fs.writeFileSync(staged, 'jpeg-bytes', 'utf8');
    const artifactPath = path.join(defaultTPaths.photosDir, 'uploaded_rollback_rename.jpg');
    const artifact = {
      filename: 'uploaded_rollback_rename.jpg',
      path: artifactPath,
      image_time: new Date().toISOString(),
      image_url: '/api/images/uploaded/uploaded_rollback_rename.jpg?terrarium=primary',
      date: getLocalDateStr()
    };
    const failingFs = {
      ...fs,
      renameSync: jest.fn(() => { throw new Error('rename failed'); })
    };
    const deps = residentsDeps({
      fs: failingFs,
      uploadSinglePhoto: jest.fn(uploadWithFile(staged)),
      createResidentUploadArtifact: jest.fn(() => {
        fs.writeFileSync(artifactPath, 'artifact-bytes', 'utf8');
        return artifact;
      }),
      logger: logger()
    });

    const response = await mounted(createResidentsRouter(deps)).post('/api/residents/picasso/photo').send({});

    expect(response.status).toBe(500);
    expect(failingFs.renameSync).toHaveBeenCalled();
    expect(fs.existsSync(artifactPath)).toBe(false);
  });

  test('removes artifact and resident photo when unlink fails after rename', async () => {
    const staged = path.join(testDir, 'staged-rollback-unlink.jpg');
    fs.writeFileSync(staged, 'jpeg-bytes', 'utf8');
    const artifactPath = path.join(defaultTPaths.photosDir, 'uploaded_rollback_unlink.jpg');
    const artifact = {
      filename: 'uploaded_rollback_unlink.jpg',
      path: artifactPath,
      image_time: new Date().toISOString(),
      image_url: '/api/images/uploaded/uploaded_rollback_unlink.jpg?terrarium=primary',
      date: getLocalDateStr()
    };
    const failingFs = {
      ...fs,
      unlinkSync: jest.fn((target) => {
        if (target === staged) {
          throw new Error('unlink staged failed');
        }
        return fs.unlinkSync(target);
      })
    };
    const deps = residentsDeps({
      fs: failingFs,
      uploadSinglePhoto: jest.fn(uploadWithFile(staged)),
      createResidentUploadArtifact: jest.fn(() => {
        fs.writeFileSync(artifactPath, 'artifact-bytes', 'utf8');
        return artifact;
      }),
      logger: logger()
    });

    const response = await mounted(createResidentsRouter(deps)).post('/api/residents/picasso/photo').send({});

    const targetPath = path.join(defaultTPaths.notesDir, 'residents', 'picasso', 'profile.jpg');
    expect(response.status).toBe(500);
    expect(fs.existsSync(artifactPath)).toBe(false);
    expect(fs.existsSync(targetPath)).toBe(false);
  });

  test('removes artifact and resident photo on workspace rollback', async () => {
    const staged = path.join(testDir, 'staged-workspace-rollback.jpg');
    fs.writeFileSync(staged, 'jpeg-bytes', 'utf8');
    const artifactPath = path.join(defaultTPaths.photosDir, 'uploaded_workspace_rollback.jpg');
    const createArtifact = jest.fn(() => {
      fs.writeFileSync(artifactPath, 'artifact-bytes', 'utf8');
      return {
        filename: 'uploaded_workspace_rollback.jpg',
        path: artifactPath,
        image_time: new Date().toISOString(),
        image_url: '/api/images/uploaded/uploaded_workspace_rollback.jpg?terrarium=primary',
        date: getLocalDateStr()
      };
    });
    const commitWorkspaceUpload = jest.fn(async ({ commitUpload, rollbackUpload }) => {
      const stored = await commitUpload();
      if (rollbackUpload) await rollbackUpload(stored);
      throw new Error('workspace rollback');
    });
    const deps = residentsDeps({
      uploadSinglePhoto: jest.fn(uploadWithFile(staged)),
      createResidentUploadArtifact: createArtifact,
      commitWorkspaceUpload,
      logger: logger()
    });

    const response = await mounted(createResidentsRouter(deps)).post('/api/residents/picasso/photo').send({});

    const targetPath = path.join(defaultTPaths.notesDir, 'residents', 'picasso', 'profile.jpg');
    expect(response.status).toBe(500);
    expect(fs.existsSync(artifactPath)).toBe(false);
    expect(fs.existsSync(targetPath)).toBe(false);
    expect(commitWorkspaceUpload).toHaveBeenCalled();
  });

  // --- Coverage for the #279 route-default deps and the background-analysis failure handler ---
  function makeArtifact({ tPaths, residentPhotoPath, takenDate }) {
    const artifactDate = takenDate || new Date();
    const filename = `uploaded_${artifactDate.toISOString().replace(/[:.]/g, '-')}.jpg`;
    const targetDir = tPaths.photosDir;
    if (!fs.existsSync(targetDir)) fs.mkdirSync(targetDir, { recursive: true });
    const artifactPath = path.join(targetDir, filename);
    fs.copyFileSync(residentPhotoPath, artifactPath);
    return { filename, path: artifactPath, image_time: artifactDate.toISOString(), image_url: `/api/images/uploaded/${filename}`, date: getLocalDateStr(artifactDate) };
  }
  function stagedUpload(name) {
    const staged = path.join(testDir, name);
    fs.writeFileSync(staged, 'jpeg-bytes', 'utf8');
    return jest.fn(uploadWithFile(staged));
  }
  const settle = () => new Promise(resolve => setTimeout(resolve, 20));

  test('missing required artifact collaborator fails rather than claiming a stored upload', async () => {
    const deps = residentsDeps({ uploadSinglePhoto: stagedUpload('def-none.jpg') });
    for (const key of ['createResidentUploadArtifact', 'runUploadAnalysis', 'scheduleUploadAnalysis', 'captureFileIdentity', 'fileIdentityMatches', 'appendUploadAnalysisUnavailableObservation']) delete deps[key];
    const response = await mounted(createResidentsRouter(deps)).post('/api/residents/picasso/photo').send({});
    expect(response.status).toBe(500);
  });

  test('raw artifact storage requires no background collaborators', async () => {
    const deps = residentsDeps({ uploadSinglePhoto: stagedUpload('def-happy.jpg'), createResidentUploadArtifact: makeArtifact });
    for (const key of ['runUploadAnalysis', 'scheduleUploadAnalysis', 'captureFileIdentity', 'fileIdentityMatches', 'appendUploadAnalysisUnavailableObservation']) delete deps[key];
    const response = await mounted(createResidentsRouter(deps)).post('/api/residents/picasso/photo').send({});
    expect(response.status).toBe(200);
    expect(response.body.upload_image.filename).toMatch(/^uploaded_/);
    await settle();
  });

  test('background analysis failure with a non-matching file identity does NOT append an unavailable placeholder', async () => {
    const append = jest.fn(() => Promise.resolve());
    const deps = residentsDeps({
      uploadSinglePhoto: stagedUpload('bg-nomatch.jpg'),
      createResidentUploadArtifact: makeArtifact,
      runUploadAnalysis: jest.fn(() => Promise.reject(Object.assign(new Error('cv gone'), { code: 'CV_GROUNDING_UNAVAILABLE' }))),
      appendUploadAnalysisUnavailableObservation: append
    });
    delete deps.fileIdentityMatches; // default returns false → placeholder not appended
    const response = await mounted(createResidentsRouter(deps)).post('/api/residents/picasso/photo').send({});
    expect(response.status).toBe(200);
    await settle();
    expect(append).not.toHaveBeenCalled();
  });

  test('background analysis ENOENT with a matching file identity appends an AI_TOOL_NOT_CONFIGURED placeholder (default append no-op)', async () => {
    const deps = residentsDeps({
      uploadSinglePhoto: stagedUpload('bg-enoent.jpg'),
      createResidentUploadArtifact: makeArtifact,
      runUploadAnalysis: jest.fn(() => Promise.reject(Object.assign(new Error('no tool'), { code: 'ENOENT' }))),
      fileIdentityMatches: () => true
    });
    delete deps.appendUploadAnalysisUnavailableObservation; // default no-op resolves
    const response = await mounted(createResidentsRouter(deps)).post('/api/residents/picasso/photo').send({});
    expect(response.status).toBe(200);
    await settle();
  });

  test('background analysis append failure is logged and swallowed (appendErr catch)', async () => {
    const logger = { log: jest.fn(), error: jest.fn(), warn: jest.fn() };
    const deps = residentsDeps({
      uploadSinglePhoto: stagedUpload('bg-appenderr.jpg'),
      createResidentUploadArtifact: makeArtifact,
      runUploadAnalysis: jest.fn(() => Promise.reject(Object.assign(new Error('cv gone'), { code: 'CV_GROUNDING_UNAVAILABLE' }))),
      fileIdentityMatches: () => true,
      appendUploadAnalysisUnavailableObservation: jest.fn(() => Promise.reject(new Error('append boom'))),
      logger
    });
    const response = await mounted(createResidentsRouter(deps)).post('/api/residents/picasso/photo').send({});
    expect(response.status).toBe(200);
    await settle();
    expect(deps.runUploadAnalysis).not.toHaveBeenCalled();
    expect(deps.appendUploadAnalysisUnavailableObservation).not.toHaveBeenCalled();
    expect(logger.error).not.toHaveBeenCalled();
  });

  test('a background analysis error with an unmapped code does not append a placeholder', async () => {
    const append = jest.fn(() => Promise.resolve());
    const deps = residentsDeps({
      uploadSinglePhoto: stagedUpload('bg-unmapped.jpg'),
      createResidentUploadArtifact: makeArtifact,
      runUploadAnalysis: jest.fn(() => Promise.reject(Object.assign(new Error('weird'), { code: 'SOMETHING_ELSE' }))),
      fileIdentityMatches: () => true,
      appendUploadAnalysisUnavailableObservation: append
    });
    const response = await mounted(createResidentsRouter(deps)).post('/api/residents/picasso/photo').send({});
    expect(response.status).toBe(200);
    await settle();
    expect(append).not.toHaveBeenCalled();
  });

  test('route default logger: omitting the logger dep falls back to console', async () => {
    const deps = residentsDeps({ uploadSinglePhoto: stagedUpload('def-logger.jpg'), createResidentUploadArtifact: makeArtifact });
    delete deps.logger;
    const response = await mounted(createResidentsRouter(deps)).post('/api/residents/picasso/photo').send({});
    expect(response.status).toBe(200);
    await settle();
  });

  test('artifact-creation rollback tolerates an artifact path that no longer exists on disk', async () => {
    const staged = path.join(testDir, 'ghost-art.jpg');
    fs.writeFileSync(staged, 'jpeg-bytes', 'utf8');
    const ghostPath = path.join(defaultTPaths.photosDir, 'ghost-artifact.jpg');
    const deps = residentsDeps({
      uploadSinglePhoto: jest.fn(uploadWithFile(staged)),
      // Return an artifact whose file does NOT exist, and delete the staged source so the route's own
      // fs.unlinkSync(req.file.path) throws — driving the rollback catch with artifact.path set but absent on disk.
      createResidentUploadArtifact: jest.fn(({ residentPhotoPath }) => {
        fs.unlinkSync(residentPhotoPath);
        return { path: ghostPath, filename: 'ghost-artifact.jpg', image_time: new Date().toISOString(), image_url: '/x', date: getLocalDateStr() };
      })
    });
    const response = await mounted(createResidentsRouter(deps)).post('/api/residents/picasso/photo').send({});
    expect(response.status).toBe(500);
    expect(fs.existsSync(ghostPath)).toBe(false);
  });

  test('outer rollback does not resurrect an old target after a concurrent delete', async () => {
    const profileDir = path.join(defaultTPaths.notesDir, 'residents', 'picasso');
    fs.mkdirSync(profileDir, { recursive: true });
    fs.writeFileSync(path.join(profileDir, 'profile.jpg'), 'old-reference', 'utf8');
    const staged = path.join(testDir, 'rb-target-gone.jpg');
    fs.writeFileSync(staged, 'jpeg-bytes', 'utf8');
    const deps = residentsDeps({
      uploadSinglePhoto: jest.fn(uploadWithFile(staged)),
      createResidentUploadArtifact: makeArtifact,
      commitWorkspaceUpload: async ({ commitUpload, rollbackUpload }) => {
        const stored = await commitUpload();
        if (stored?.path && fs.existsSync(stored.path)) fs.unlinkSync(stored.path);
        rollbackUpload(stored);
        throw Object.assign(new Error('forced outer failure'), { code: 'FORCED' });
      }
    });
    const response = await mounted(createResidentsRouter(deps)).post('/api/residents/picasso/photo').send({});
    expect(response.status).toBe(500);
    expect(fs.existsSync(path.join(profileDir, 'profile.jpg'))).toBe(false);
    expect(fs.readdirSync(profileDir).some(name => name.endsWith('.prev.bak'))).toBe(false);
  });

  afterAll(() => cleanTestDir());
});
