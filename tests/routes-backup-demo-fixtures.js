'use strict';

// Shared end-to-end fixture builder for routes/backup.js, used by both
// tests/routes-backup-demo.test.js (sync export + restore) and
// tests/routes-backup-file-backed.test.js (Blue Whale BW-01 file-backed export jobs). Extracted
// so the two focused suites never duplicate this setup: each calls
// createRoutesBackupFixtures(tempDirName) with its own unique on-disk directory name (so parallel
// Jest workers never race on the same fixture directory) and gets back the exact same
// notesDir/registry/mountedBackup wiring the original single file used.

const express = require('express');
const fs = require('fs');
const os = require('os');
const path = require('path');
const request = require('supertest');
const { createBackupRouter } = require('../routes/backup');
const { createBackupArchive } = require('../lib/backup-export');
const { resolveExportStagingDir, exportJobFilePaths, BackupExportDiskFullError } = require('../lib/backup-export-jobs');
const {
  createZipBuffer,
  listZipEntries,
  readZipEntryBuffer,
  sha256Hex,
  assertNoSymlinkPathComponents
} = require('../lib/archive-helper');
const {
  decodeBackupBase64,
  readBackupManifest,
  fileTargetPath,
  RestorePreviewError,
  buildRestorePreview
} = require('../lib/restore-preview');
const { correctLegacyJsonPaths } = require('../lib/legacy-path-correction');
const { cameraConfigurationValidation } = require('../lib/camera-filename');
const { assertNotAuthProtectedPath } = require('../lib/auth-data-protection');
const { writeFileAtomicFromStream } = require('../lib/atomic-write');

const defaultRegistry = {
  default_terrarium: 'primary',
  terrariums: [
    {
      id: 'primary',
      name: 'Primary Habitat',
      role: 'animal',
      has_camera: true,
      has_sensors: true,
      camera_prefix: 'primary'
    },
    { id: 'camera-off', name: 'Camera Off', role: 'animal', has_camera: false, has_sensors: false }
  ]
};

function createRoutesBackupFixtures(tempDirName) {
  const prefix = (tempDirName ? String(tempDirName).replace(/[^a-zA-Z0-9_-]/g, '_') : 'routes-backup') + '-';
  const testDir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const notesDir = path.join(testDir, 'notes');
  const publicDir = path.join(testDir, 'public');

  function cleanTestDir() {
    fs.rmSync(testDir, { recursive: true, force: true });
  }

  function writeJson(filePath, value) {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, JSON.stringify(value, null, 2), 'utf8');
  }

  function writeRegistry(registry = defaultRegistry) {
    writeJson(path.join(notesDir, 'terrariums.json'), registry);
  }

  function loadRegistry() {
    const filePath = path.join(notesDir, 'terrariums.json');
    return fs.existsSync(filePath) ? JSON.parse(fs.readFileSync(filePath, 'utf8')) : { default_terrarium: null, terrariums: [] };
  }

  function saveRegistry(registry) {
    writeJson(path.join(notesDir, 'terrariums.json'), registry);
  }

  function getRegistryTerrariums(registry = loadRegistry()) {
    return (Array.isArray(registry.terrariums) ? registry.terrariums : [])
      .filter(item => item && typeof item.id === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(item.id));
  }

  function writeFileAtomic(filePath, content) {
    const tmp = `${filePath}.test-write.tmp`;
    fs.writeFileSync(tmp, content);
    fs.renameSync(tmp, filePath);
  }

  function localDate(date = new Date('2026-07-09T12:00:00')) {
    const pad = value => String(value).padStart(2, '0');
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
  }

  function isValidTrendDate(dateStr) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(dateStr || ''))) return false;
    const parsed = new Date(`${dateStr}T12:00:00`);
    return !Number.isNaN(parsed.getTime()) && localDate(parsed) === dateStr;
  }

  function binaryParser(res, callback) {
    const chunks = [];
    res.on('data', chunk => chunks.push(chunk));
    res.on('end', () => callback(null, Buffer.concat(chunks)));
  }

  function archiveFor({ files, terrariums = [{ id: 'restored', name: 'Restored', role: 'animal', has_camera: true, has_sensors: true }], defaultTerrarium = terrariums[0]?.id || null, extraManifest = {} }) {
    const manifestFiles = files.map(file => ({
      path: file.path,
      size: file.buffer.length,
      sha256: sha256Hex(file.buffer)
    }));
    const manifest = {
      format: 'terrarium-tracker-backup',
      version: 1,
      default_terrarium: defaultTerrarium,
      terrariums,
      files: manifestFiles,
      ...extraManifest
    };
    return createZipBuffer([
      { name: 'backup-manifest.json', content: JSON.stringify(manifest) },
      ...files.map(file => ({ name: file.path, buffer: file.buffer }))
    ]);
  }

  // Fake for `createBackupArchiveToFile`: writes real bytes to `destPath` (so the download route's
  // `fs.createReadStream(job.path)` has a real file to read) while letting each test control the
  // reported progress events and the resulting sha256/size the same way the old buffer-based mocks did.
  function fakeArchiveToFile(content, sha256) {
    return jest.fn(async ({ onProgress, destPath, selectionPlan } = {}) => {
      if (typeof onProgress === 'function') onProgress();
      fs.mkdirSync(path.dirname(destPath), { recursive: true });
      fs.writeFileSync(destPath, content);
      return { path: destPath, size: Buffer.byteLength(content), sha256,
        manifest: { version: 2, archive_scope: 'selective', selection: selectionPlan } };
    });
  }

  function backupDeps(overrides = {}) {
    let jobSeq = 0;
    const logger = { error: jest.fn(), log: jest.fn() };
    return {
      fs,
      path,
      crypto: {
        randomUUID: jest.fn(() => `00000000-0000-4000-8000-${String(++jobSeq).padStart(12, '0')}`)
      },
      notesDir,
      parseRestoreArchiveUpload: (req, res, next) => next(),
      createBackupArchive,
      decodeBackupBase64,
      readBackupManifest,
      readZipEntryBuffer,
      assertNoSymlinkPathComponents,
      assertNotAuthProtectedPath,
      buildRestorePreview,
      fileTargetPath,
      RestorePreviewError,
      correctLegacyJsonPaths,
      loadRegistry,
      saveRegistry,
      getRegistryTerrariums,
      cameraConfigurationValidation,
      writeFileAtomic,
      writeFileAtomicFromStream: (file, readable, opts) => writeFileAtomicFromStream(fs, file, readable, opts),
      isValidTrendDate,
      getLocalDateStr: localDate,
      backupExportJobs: new Map(),
      backupExportState: { activeJobId: null },
      env: {},
      logger,
      setImmediateFn: fn => fn(),
      setIntervalFn: jest.fn(() => ({ unref: jest.fn() })),
      nowFn: jest.fn(() => 1000),
      dateFactory: () => new Date('2026-06-24T12:34:56.789Z'),
      ...overrides
    };
  }

  function mountedBackup(overrides = {}) {
    const deps = backupDeps(overrides);
    const app = express();
    app.use(express.json({ limit: '50mb' }));
    const router = createBackupRouter(deps);
    app.locals.backupExportJobs = router.backupExportJobs;
    app.locals.cleanupBackupExportJobs = router.cleanupBackupExportJobs;
    app.use(router);
    return { client: request(app), router, deps };
  }

  function resetFixtures() {
    cleanTestDir();
    fs.mkdirSync(path.join(notesDir, 'primary', 'photos'), { recursive: true });
    fs.mkdirSync(path.join(notesDir, 'primary', 'sensors'), { recursive: true });
    fs.mkdirSync(path.join(notesDir, 'camera-off', 'photos'), { recursive: true });
    fs.mkdirSync(publicDir, { recursive: true });
    writeRegistry();
    fs.writeFileSync(path.join(notesDir, 'primary', 'photos', 'keeper.jpg'), 'photo', 'utf8');
    fs.writeFileSync(path.join(notesDir, 'primary', 'config.json'), '{"ok":true}', 'utf8');
    fs.writeFileSync(path.join(notesDir, 'camera-off', 'photos', 'excluded.jpg'), 'secret photo', 'utf8');
  }

  return {
    fs,
    path,
    request,
    testDir,
    notesDir,
    publicDir,
    defaultRegistry,
    cleanTestDir,
    resetFixtures,
    writeJson,
    writeRegistry,
    loadRegistry,
    saveRegistry,
    getRegistryTerrariums,
    writeFileAtomic,
    writeFileAtomicFromStream,
    localDate,
    isValidTrendDate,
    binaryParser,
    archiveFor,
    fakeArchiveToFile,
    backupDeps,
    mountedBackup,
    createBackupRouter,
    createBackupArchive,
    resolveExportStagingDir,
    exportJobFilePaths,
    BackupExportDiskFullError,
    createZipBuffer,
    listZipEntries,
    readZipEntryBuffer,
    sha256Hex,
    assertNoSymlinkPathComponents,
    decodeBackupBase64,
    readBackupManifest,
    fileTargetPath,
    RestorePreviewError,
    buildRestorePreview,
    correctLegacyJsonPaths,
    cameraConfigurationValidation,
    assertNotAuthProtectedPath
  };
}

module.exports = { createRoutesBackupFixtures };
