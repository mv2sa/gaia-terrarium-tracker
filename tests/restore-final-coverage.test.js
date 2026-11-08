'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');
const { Readable } = require('stream');
const { createRestoreJobOperations } = require('../lib/restore-job-operation');
const { createEncryptedFixture } = require('./helpers/blue-whale-c06b-fixture');
const { createRoutesBackupFixtures } = require('./routes-backup-demo-fixtures');
const { openEncryptedRestoreDataset } = require('../lib/restore-encrypted-dataset');
const { createZipBuffer, sha256Hex } = require('../lib/archive-helper');
const { createRestoreApplyEngine } = require('../lib/restore-apply');
const { writeFileAtomicFromStream } = require('../lib/atomic-write');
const { createExportDispatcher, startBackupExportCleanupTimer } = require('../routes/backup/helpers');

function makeTempDir(prefix) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  fs.chmodSync(root, 0o700);
  return root;
}

function response() {
  const res = new EventEmitter();
  res.statusCode = 200;
  res.status = code => { res.statusCode = code; return res; };
  res.json = body => { res.body = body; res.writableEnded = true; return res; };
  return res;
}

async function encryptedOperation(root, jobId, persistJobSafely = () => null) {
  const fixtureRoot = path.join(root, `fixture-${jobId}`);
  fs.mkdirSync(fixtureRoot, { recursive: true });
  const fixture = await createEncryptedFixture(fixtureRoot, { photoBytes: 1024 });
  const job = {
    id: jobId,
    sha256: fixture.options.expectedSha256,
    size: fixture.options.expectedSize,
    status: 'previewed',
    filesWritten: []
  };
  const active = new Set();
  const restoreJobs = new Map([[job.id, job]]);
  const manager = createRestoreJobOperations({
    fs,
    restoreStagingDir: root,
    restoreJobPaths: () => ({ uploadPath: fixture.options.archivePath }),
    hashFileAtPath: async () => fixture.options.expectedSha256,
    active,
    logger: { error() {} },
    persistJobSafely,
    restoreJobs
  });
  const req = new EventEmitter();
  req.body = { passphrase: fixture.passphrase };
  return { fixture, job, active, restoreJobs, manager, req };
}

function createTestApplyEngine(notesDir, overrides = {}) {
  return createRestoreApplyEngine({
    readZipEntryBuffer: async () => Buffer.alloc(0),
    correctLegacyJsonPaths: text => ({ text, corrections: [] }),
    getRegistryTerrariums: registry => registry.terrariums || [],
    isValidTrendDate: () => true,
    getLocalDateStr: () => '2026-07-09',
    RestorePreviewError: Error,
    fileTargetPath: (_notesDir, manifestPath) => path.join(notesDir, manifestPath.replace(/^notes\//, '')),
    assertNoSymlinkPathComponents() {},
    assertNotAuthProtectedPath() {},
    writeFileAtomic() {},
    fs,
    path,
    ...overrides
  });
}

describe('restore final strict-coverage edges', () => {
  test('stream-eligible apply fails closed before input open when writer port is absent', async () => {
    const root = makeTempDir('restore-final-missing-writer-');
    const routeFixtures = createRoutesBackupFixtures('restore-final-missing-writer');
    routeFixtures.resetFixtures();
    let source;
    try {
      const fixtureRoot = path.join(root, 'ciphertext');
      fs.mkdirSync(fixtureRoot, { recursive: true });
      const encrypted = await createEncryptedFixture(fixtureRoot, { photoBytes: 1024 });
      source = await openEncryptedRestoreDataset(encrypted.options);
      const notesDir = routeFixtures.notesDir;
      const filePath = 'notes/habitat/photos/generated.jpg';
      const target = path.join(notesDir, 'habitat', 'photos', 'generated.jpg');
      let opened = 0;
      const entry = {
        name: filePath,
        targetPath: target,
        size: encrypted.known.get(filePath).length,
        sha256: encrypted.result.manifest.files.find(file => file.path === filePath).sha256,
        corrections: [],
        openReadStream: async () => { opened++; throw new Error('must not open without writer'); }
      };
      const applyEngine = createTestApplyEngine(notesDir);
      await expect(applyEngine.writeRestoreFiles({
        buffer: source,
        notesDir,
        writes: [{ path: filePath, action: 'write' }],
        legacyPathRewrites: [],
        preparedPlan: { entries: { [filePath]: entry } }
      })).rejects.toMatchObject({ code: 'RESTORE_APPLY_FAILED' });
      expect(opened).toBe(0);
      expect(fs.existsSync(target)).toBe(false);
    } finally {
      if (source) await source.close();
      routeFixtures.cleanTestDir();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test('verified encrypted preflight rejects a manifest path absent from authenticated entries', async () => {
    const root = makeTempDir('restore-final-missing-metadata-');
    const routeFixtures = createRoutesBackupFixtures('restore-final-missing-metadata');
    routeFixtures.resetFixtures();
    let source;
    try {
      const fixtureRoot = path.join(root, 'ciphertext');
      fs.mkdirSync(fixtureRoot, { recursive: true });
      const encrypted = await createEncryptedFixture(fixtureRoot, { photoBytes: 1024 });
      source = await openEncryptedRestoreDataset(encrypted.options);
      const notesDir = routeFixtures.notesDir;
      const engine = createTestApplyEngine(notesDir);
      const missing = 'notes/primary/photos/not-in-authenticated-inventory.jpg';
      const putStream = jest.fn();
      await expect(engine.preflightRestoreFiles({
        buffer: source,
        notesDir,
        writes: [{ path: missing, action: 'write' }],
        legacyPathRewrites: [],
        preparedStore: { putStream }
      })).rejects.toMatchObject({ code: 'RESTORE_ARCHIVE_INVALID' });
      expect(putStream).not.toHaveBeenCalled();
      expect(fs.existsSync(path.join(notesDir, 'primary', 'photos', 'not-in-authenticated-inventory.jpg'))).toBe(false);
    } finally {
      if (source) await source.close();
      routeFixtures.cleanTestDir();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test('direct streamed apply handles missing optional audit metadata and checkpoint callback', async () => {
    const root = makeTempDir('restore-final-direct-stream-');
    let source;
    try {
      const fixtureRoot = path.join(root, 'ciphertext');
      fs.mkdirSync(fixtureRoot, { recursive: true });
      const encrypted = await createEncryptedFixture(fixtureRoot, { photoBytes: 16 * 1024 });
      source = await openEncryptedRestoreDataset(encrypted.options);
      const notesDir = path.join(root, 'notes');
      const target = path.join(notesDir, 'habitat', 'photos', 'generated.jpg');
      const relativePath = 'notes/habitat/photos/generated.jpg';
      const bytes = encrypted.known.get(relativePath);
      const entry = {
        name: relativePath,
        targetPath: target,
        size: bytes.length,
        sha256: encrypted.result.manifest.files.find(file => file.path === relativePath).sha256,
        openReadStream: async () => Readable.from([bytes])
      };
      const engine = createTestApplyEngine(notesDir, {
        writeFileAtomicFromStream: (file, readable, options) => writeFileAtomicFromStream(fs, file, readable, options)
      });
      const result = await engine.writeRestoreFiles({
        buffer: source,
        notesDir,
        writes: [{ path: relativePath, action: 'write' }],
        legacyPathRewrites: [],
        preparedPlan: { entries: { [relativePath]: entry } }
      });
      expect(result.filesWritten).toEqual([relativePath]);
      expect(fs.readFileSync(target)).toEqual(bytes);
    } finally {
      if (source) await source.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test('preflight executes resident-care input validation and rejects an invalid baseline value', async () => {
    const root = makeTempDir('restore-final-preflight-');
    const notesDir = path.join(root, 'notes');
    const invalidCare = Buffer.from('not-json');
    try {
      const engine = createTestApplyEngine(notesDir, {
        readZipEntryBuffer: async () => invalidCare
      });
      await expect(engine.preflightRestoreFiles({
        buffer: Buffer.alloc(0),
        notesDir,
        writes: [{ path: 'notes/primary/care/resident-weight-preferences.json', action: 'write' }],
        legacyPathRewrites: []
      })).rejects.toHaveProperty('code', 'RESTORE_WEIGHT_INVALID');

      const invalidBaselineEngine = createTestApplyEngine(notesDir, {
        readZipEntryBuffer: async () => Buffer.from(JSON.stringify({ bioactive: 'false', residents: [] }))
      });
      await expect(invalidBaselineEngine.preflightRestoreFiles({
        buffer: Buffer.alloc(0),
        notesDir,
        writes: [{ path: 'notes/primary/enclosure_baseline.json', action: 'write' }],
        legacyPathRewrites: []
      })).rejects.toHaveProperty('code', 'BASELINE_BIOACTIVE_INVALID');
      await expect(invalidBaselineEngine.writeRestoreFiles({
        buffer: Buffer.alloc(0),
        notesDir,
        writes: [{ path: 'notes/primary/enclosure_baseline.json', action: 'write' }],
        legacyPathRewrites: []
      })).rejects.toHaveProperty('code', 'BASELINE_BIOACTIVE_INVALID');

      const malformedBaselineEngine = createTestApplyEngine(notesDir, {
        readZipEntryBuffer: async () => Buffer.from('{malformed-json')
      });
      await expect(malformedBaselineEngine.preflightRestoreFiles({
        buffer: Buffer.alloc(0),
        notesDir,
        writes: [{ path: 'notes/primary/enclosure_baseline.json', action: 'write' }],
        legacyPathRewrites: []
      })).rejects.toHaveProperty('code', 'BASELINE_MALFORMED');
      await expect(malformedBaselineEngine.writeRestoreFiles({
        buffer: Buffer.alloc(0),
        notesDir,
        writes: [{ path: 'notes/primary/enclosure_baseline.json', action: 'write' }],
        legacyPathRewrites: []
      })).rejects.toHaveProperty('code', 'BASELINE_MALFORMED');

      await expect(engine.validateCarePlan({
        notesDir,
        writes: [{ path: 'notes/primary/care/resident-weight-preferences.json', action: 'write' }],
        preparedPlan: { entries: { 'notes/primary/care/resident-weight-preferences.json': { buffer: invalidCare } } }
      })).rejects.toHaveProperty('code', 'RESTORE_WEIGHT_INVALID');
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });

  test('mounted restore uses the production default stream writer when no port override exists', async () => {
    const routeFixtures = createRoutesBackupFixtures('restore-final-default-writer');
    routeFixtures.resetFixtures();
    try {
      const fixtureRoot = path.join(routeFixtures.testDir, 'encrypted-default-writer');
      fs.mkdirSync(fixtureRoot, { recursive: true });
      const encrypted = await createEncryptedFixture(fixtureRoot, { photoBytes: 16 * 1024 });
      const { client, router, deps } = routeFixtures.mountedBackup({
        writeFileAtomicFromStream: undefined,
        sensorRecoveryConfig: { recoveryPort: { dormantSentinel: true }, archiveEnabled: false }
      });
      const uploaded = await client.post('/api/backup/restore/jobs').attach('archive', encrypted.options.archivePath);
      expect(uploaded.status).toBe(201);
      const job = uploaded.body;
      const preview = await client.post(`/api/backup/restore/jobs/${job.id}/preview`)
        .send({ passphrase: encrypted.passphrase });
      expect(preview.status).toBe(200);
      const applied = await client.post(`/api/backup/restore/jobs/${job.id}/apply`)
        .send({ sha256: job.sha256, mode: 'additive', passphrase: encrypted.passphrase });
      expect(applied.status).toBe(200);
      expect(applied.body.success).toBe(true);
      expect(fs.readFileSync(path.join(routeFixtures.notesDir, 'habitat', 'photos', 'generated.jpg')))
        .toEqual(encrypted.known.get('notes/habitat/photos/generated.jpg'));
      expect(router.restoreJobs.get(job.id).status).toBe('applied');
      expect(deps.writeFileAtomicFromStream).toBeUndefined();
    } finally { routeFixtures.cleanTestDir(); }
  });

  test('failed pre-write hold persistence never invokes the writer or permits external mutation', async () => {
    const root = makeTempDir('restore-final-hold-before-write-');
    let holdPersistenceAttempts = 0;
    const context = await encryptedOperation(root, 'hold-before-write', (_job, reason) => {
      if (reason === 'recording external atomic hold') {
        holdPersistenceAttempts++;
        return new Error('injected hold persistence failure');
      }
      return null;
    });
    let writeInvocationCount = 0;
    const target = path.join(root, 'must-not-publish.bin');
    const res = response();
    try {
      await context.manager.run(context.req, res, context.job, true,
        async (_source, _response, operation) => operation.runAtomicWrite(async () => {
          writeInvocationCount++;
          fs.writeFileSync(target, 'unexpected');
        }));
      expect(holdPersistenceAttempts).toBe(1);
      expect(writeInvocationCount).toBe(0);
      expect(fs.existsSync(target)).toBe(false);
      expect(context.job.externalAtomicHold).toBeUndefined();
      expect(res.statusCode).toBe(500);
      expect(context.active.has(context.job.id)).toBe(false);
      expect(fs.readdirSync(root).some(name => name.startsWith('restore-attempt-'))).toBe(false);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });

  test('plain operation runAtomicWrite remains compatible without an attempt root or durable hold', async () => {
    const root = makeTempDir('restore-final-plain-operation-');
    const archive = await createZipBuffer([{ name: 'backup-manifest.json', content: '{}' }]);
    const uploadPath = path.join(root, 'plain.zip');
    fs.writeFileSync(uploadPath, archive.buffer);
    const job = { id: 'plain-write', status: 'previewed', sha256: sha256Hex(archive.buffer), size: archive.buffer.length };
    const active = new Set();
    const persistJobSafely = jest.fn();
    const manager = createRestoreJobOperations({
      fs,
      restoreStagingDir: root,
      restoreJobPaths: () => ({ uploadPath }),
      hashFileAtPath: async () => job.sha256,
      active,
      logger: { error() {} },
      persistJobSafely,
      restoreJobs: new Map([[job.id, job]])
    });
    const req = new EventEmitter();
    const res = response();
    let writes = 0;
    try {
      await manager.run(req, res, job, true, async (source, staged, operation) => {
        expect(source).toBe(uploadPath);
        await operation.runAtomicWrite(async () => { writes++; });
        staged.json({ success: true });
      });
      expect(writes).toBe(1);
      expect(job.externalAtomicHold).toBeUndefined();
      expect(persistJobSafely).not.toHaveBeenCalled();
      expect(res.body.success).toBe(true);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });

  test('legacy pending-cleanup record without a code receives the safe guard code', async () => {
    const root = makeTempDir('restore-final-legacy-warning-');
    const job = { id: 'legacy-warning', status: 'interrupted', encryptedCleanupPending: {} };
    const active = new Set();
    const manager = createRestoreJobOperations({
      fs,
      restoreStagingDir: root,
      restoreJobPaths: () => ({ uploadPath: path.join(root, 'unused.zip') }),
      hashFileAtPath: async () => 'unused',
      active,
      logger: { error() {} },
      persistJobSafely() {},
      restoreJobs: new Map([[job.id, job]])
    });
    const res = response();
    try {
      await manager.run(new EventEmitter(), res, job, true, async () => {
        throw new Error('must not enter pending work');
      });
      expect(res.statusCode).toBe(409);
      expect(res.body.code).toBe('RESTORE_DATASET_UNSETTLED');
      expect(active.has(job.id)).toBe(false);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });

  test('external hold without an existing warning rehydrates a visible warning and guard', () => {
    const root = makeTempDir('restore-final-rehydrate-hold-');
    const job = { id: 'rehydrate-hold', status: 'applied', externalAtomicHold: { attempt: 'restore-attempt-1-AbCdEf' } };
    const active = new Set();
    try {
      const manager = createRestoreJobOperations({
        fs,
        restoreStagingDir: root,
        restoreJobPaths: () => ({ uploadPath: path.join(root, 'unused.zip') }),
        hashFileAtPath: async () => 'unused',
        active,
        logger: { error() {} },
        persistJobSafely() {},
        restoreJobs: new Map([[job.id, job]])
      });
      expect(manager.hasPending(job.id)).toBe(true);
      expect(active.has(job.id)).toBe(true);
      expect(job.encryptedCleanupPending).toEqual({
        code: 'RESTORE_DATASET_UNSETTLED',
        attempts: [{ name: job.externalAtomicHold.attempt, quiescent: false }]
      });
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });

  test('malformed staged ZIP reaches the legacy listing-specific refusal branch', async () => {
    const root = makeTempDir('restore-final-malformed-listing-');
    const uploadPath = path.join(root, 'bad.zip');
    const badBytes = Buffer.from('not a zip file');
    fs.writeFileSync(uploadPath, badBytes);
    const job = {
      id: 'malformed-listing',
      status: 'previewed',
      sha256: sha256Hex(badBytes),
      size: badBytes.length
    };
    const res = response();
    const callback = jest.fn();
    const manager = createRestoreJobOperations({
      fs,
      restoreStagingDir: root,
      restoreJobPaths: () => ({ uploadPath }),
      hashFileAtPath: async () => job.sha256,
      active: new Set(),
      logger: { error() {} },
      persistJobSafely() {},
      restoreJobs: new Map([[job.id, job]])
    });
    try {
      await manager.run(new EventEmitter(), res, job, false, callback);
      expect(res.statusCode).toBe(400);
      expect(res.body.code).toBe('RESTORE_ARCHIVE_INVALID');
      expect(callback).not.toHaveBeenCalled();
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });

  test('source cleanup refusal retains attempt root while an external hold is pending', async () => {
    const root = makeTempDir('restore-final-resource-cleanup-');
    const context = await encryptedOperation(root, 'resource-cleanup');
    const originalRmdir = fs.rmdirSync;
    const rmdirSpy = jest.spyOn(fs, 'rmdirSync').mockImplementation(directory => {
      if (path.basename(String(directory)).startsWith('prepared-')) {
        throw Object.assign(new Error('prepared-root cleanup refusal'), { code: 'EACCES' });
      }
      return originalRmdir.call(fs, directory);
    });
    const res = response();
    try {
      await context.manager.run(context.req, res, context.job, true,
        async (_source, staged, operation) => {
          await operation.runAtomicWrite(async () => 'settled');
          staged.json({ success: true });
        });
      expect(res.statusCode).toBe(200);
      expect(res.body.cleanup_warning.code).toBe('RESTORE_DATASET_CLEANUP_FAILED');
      expect(context.job.externalAtomicHold).toBeDefined();
      expect(context.manager.hasPending(context.job.id)).toBe(true);
      const attemptRoot = path.join(root, context.job.externalAtomicHold.attempt);
      expect(fs.existsSync(attemptRoot)).toBe(true);
      expect(fs.readdirSync(attemptRoot).some(name => name.startsWith('prepared-'))).toBe(true);
    } finally {
      rmdirSpy.mockRestore();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test('backup helper dispatch and cleanup timer preserve no-lifecycle fallback behavior', () => {
    const dispatched = jest.fn();
    const logger = { error: jest.fn() };
    const dispatch = createExportDispatcher({
      setImmediateFn: fn => { dispatched(); fn(); },
      logger
    });
    const work = jest.fn();
    dispatch(work);
    expect(dispatched).toHaveBeenCalledTimes(1);
    expect(work).toHaveBeenCalledTimes(1);

    let timerCallback;
    const cleanupBackupExportJobs = jest.fn();
    const timer = startBackupExportCleanupTimer({
      setIntervalFn: callback => { timerCallback = callback; return {}; },
      cleanupBackupExportJobs,
      logger
    });
    expect(timer).toEqual({});
    timerCallback();
    expect(cleanupBackupExportJobs).toHaveBeenCalledTimes(1);
  });
});
