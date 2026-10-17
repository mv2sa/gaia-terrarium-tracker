'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const Database = require('better-sqlite3');
const { createOperationContext, normalizeRecoveryLimits } = require('../lib/backup-recovery/resources');
const { createPointIndex } = require('../lib/backup-recovery/descriptor');
const { validateInspectedClosure, runPreviewValidation, materializeRestoration, computeConfirmationHash } = require('../lib/backup-recovery/materialize');
const { createApplyContextFactory } = require('../scripts/blue-whale-apply-context');
const { readCompletedRestoreJob } = require('../lib/backup-recovery/completed-job');
const { TARGET_LEDGER_FILENAME } = require('../lib/sensor-recovery-paths');
const { readRestoreJobRecord, restoreJobPaths, restoreLockPath, readRestoreLock } = require('../lib/restore-jobs');
const { SOURCE_CUTOFF, privateDirectory, createMinimalCaptureFixture } = require('./helpers/backup-recovery-minimal-fixture');
const materializeFiles = require('../lib/backup-recovery/materialize-files');
const { validateInventoryPath, ancestors, isPathOverlap, readFile, mapInventoryOutput } = require('../lib/backup-recovery/materialize-files');
const { listZipEntries } = require('../lib/archive-helper');

const LIMITS_INPUT = Object.freeze({ maxEntries: 5000, maxFileBytes: 50 * 1024 * 1024, maxTotalBytes: 512 * 1024 * 1024,
  maxPrivateSnapshotBytes: 512 * 1024 * 1024, maxScratchBytes: 2 * 1024 * 1024 * 1024, maxDurationMs: 120000 });
const tempRoots = [];

// Multi-stage SQLite schema migrations, DLA recovery, and file-backed restore under instrumented Babel worker load
jest.setTimeout(60000);

function sandbox() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-c20-minimal-materialize-'));
  fs.chmodSync(base, 0o700);
  tempRoots.push(base);
  return base;
}

function protectedPaths(base, scratchDir, jobStore) {
  return {
    repositories: [path.join(base, 'app-repository'), path.join(base, 'media-repository')],
    scratch: [scratchDir, jobStore],
    caches: [path.join(base, 'repo-cache')],
    credentials: [path.join(base, 'repo-password')]
  };
}

function inspectNodeMutation(inspection, relativePath, patch) {
  return { ...inspection, nodes: inspection.nodes.map(node => node.relativePath === relativePath ? { ...node, ...patch } : node) };
}

function operationContext(base, prefix, limits) {
  const parent = privateDirectory(path.join(base, `${prefix}-scratch`));
  return createOperationContext({ scratchParent: parent, prefix, limits });
}

afterEach(() => tempRoots.splice(0).forEach(root => fs.rmSync(root, { recursive: true, force: true })));

describe('bounded point-index manual restoration', () => {
  test('binds both typed Restic snapshots and exact category/control closures to the O5 point', async () => {
    const base = sandbox(), fixture = await createMinimalCaptureFixture(base, LIMITS_INPUT);
    const manifestBytes = fs.readFileSync(path.join(fixture.appStagingDir, 'backup-manifest.json'));
    const { parseSelectiveManifestBytes } = require('../lib/backup-manifest-v2-validation');
    const manifest = parseSelectiveManifestBytes(manifestBytes);
    const closure = validateInspectedClosure({ point: fixture.point, manifest, manifestBytes, appInspection: fixture.appInspection,
      mediaInspection: fixture.mediaInspection, limits: fixture.limits });
    expect(closure.payloadFiles).toBeLessThanOrEqual(5000);
    expect(closure.app.controlCount).toBe(1);
    const manifestSizeDrift = inspectNodeMutation(fixture.appInspection, 'backup-manifest.json', { size: 1 });
    manifestSizeDrift.totalBytes += 1 - fixture.appInspection.nodes.find(node => node.relativePath === 'backup-manifest.json').size;
    expect(() => validateInspectedClosure({ point: fixture.point, manifest, manifestBytes,
      appInspection: manifestSizeDrift,
      mediaInspection: fixture.mediaInspection, limits: fixture.limits })).toThrow('manifest size differs');
    expect(() => validateInspectedClosure({ point: fixture.point, manifest, manifestBytes,
      appInspection: { ...fixture.appInspection, tags: ['gaia-b-ffffffff-ffff-4fff-8fff-ffffffffffff-1'] },
      mediaInspection: fixture.mediaInspection, limits: fixture.limits })).toThrow('does not bind');
    expect(() => validateInspectedClosure({ point: fixture.point, manifest, manifestBytes,
      appInspection: { ...fixture.appInspection, nodes: [...fixture.appInspection.nodes,
        { relativePath: 'notes/unknown-secret.pem', type: 'file', size: 1, inode: '18446744073709551615', mtime: SOURCE_CUTOFF }],
        fileCount: fixture.appInspection.fileCount + 1, totalBytes: fixture.appInspection.totalBytes + 1 },
      mediaInspection: fixture.mediaInspection, limits: fixture.limits })).toThrow('outside supported restore categories');
    expect(() => validateInspectedClosure({ point: fixture.point, manifest, manifestBytes,
      appInspection: inspectNodeMutation(fixture.appInspection, 'backup-manifest.json', { inode: '01' }),
      mediaInspection: fixture.mediaInspection, limits: fixture.limits })).toThrow('uint64');
    const duplicateInode = fixture.appInspection.nodes.find(node => node.type === 'file' && node.relativePath.startsWith('notes/'));
    const otherNotesPath = 'notes/terra-1/care/other.json';
    const extraNotesBytes = Buffer.from('not a manifested path');
    expect(() => validateInspectedClosure({ point: fixture.point, manifest, manifestBytes,
      appInspection: { ...fixture.appInspection, nodes: [...fixture.appInspection.nodes,
        { ...duplicateInode, relativePath: otherNotesPath, size: extraNotesBytes.length }], fileCount: fixture.appInspection.fileCount + 1,
        totalBytes: fixture.appInspection.totalBytes + extraNotesBytes.length },
      mediaInspection: fixture.mediaInspection, limits: fixture.limits })).toThrow('file size or inode');
    expect(() => validateInspectedClosure({ point: fixture.point, manifest, manifestBytes,
      appInspection: { ...fixture.appInspection, nodes: fixture.appInspection.nodes.map(node => node.type === 'dir' ? { ...node, size: 0 } : node) },
      mediaInspection: fixture.mediaInspection, limits: fixture.limits })).toThrow('directory node');
    expect(() => validateInspectedClosure({ point: fixture.point, manifest, manifestBytes,
      appInspection: fixture.appInspection, mediaInspection: fixture.mediaInspection,
      limits: { ...fixture.limits, maxEntries: 1 } })).toThrow('payload/control file limits');
    expect(() => validateInspectedClosure({ point: fixture.point, manifest, manifestBytes,
      appInspection: { ...fixture.appInspection, nodes: fixture.appInspection.nodes.map(node => node.relativePath === 'keeper-continuity/events.json'
        ? { ...node, type: 'link' } : node) }, mediaInspection: fixture.mediaInspection, limits: fixture.limits })).toThrow('node type is invalid');
    expect(() => validateInspectedClosure({ point: fixture.point, manifest, manifestBytes,
      appInspection: { ...fixture.appInspection, nodes: [...fixture.appInspection.nodes,
        fixture.appInspection.nodes.find(node => node.type === 'file')] },
      mediaInspection: fixture.mediaInspection, limits: fixture.limits })).toThrow('Duplicate inspected path');
  });

  test('previews a bounded file-backed restore archive and fails closed on manifest/overlap/context drift', async () => {
    const base = sandbox(), fixture = await createMinimalCaptureFixture(base, LIMITS_INPUT);
    const destinationRoot = privateDirectory(path.join(base, 'preview-destination'));
    const operation = operationContext(base, 'preview', fixture.limits);
    const protectedSet = protectedPaths(base, operation.dir, path.join(base, 'jobs'));
    const run = extra => runPreviewValidation({ point: fixture.point, extractedAppDir: fixture.appStagingDir,
      extractedMediaDir: fixture.mediaStagingDir, destinationRoot, limits: fixture.limits, protectedPaths: protectedSet,
      operationContext: operation, appInspection: fixture.appInspection, mediaInspection: fixture.mediaInspection,
      check: operation.check, ...extra });
    const preview = await run();
    expect(preview.status).toBe('preview_ready');
    expect(preview.pointId).toBe(fixture.point.pointId);
    expect(preview.portablePreview.checksum_verified).toBe(true);
    expect(operation.measurements().temporaryBytes).toBe(0);
    await expect(run({ overlapPaths: [path.join(destinationRoot, 'cold-source-root')] })).rejects.toMatchObject({ code: 'DESTINATION_OVERLAP_FORBIDDEN' });
    await expect(run({ point: { ...fixture.point, manifestSha256: '0'.repeat(64) } })).rejects.toMatchObject({ code: 'MANIFEST_HASH_MISMATCH' });
    operation.cleanup();
  });

  test('applies the real restore/DLA/continuity pipeline directly to fixed roots and verifies the existing job result', async () => {
    const base = sandbox(), fixture = await createMinimalCaptureFixture(base, LIMITS_INPUT);
    fs.rmSync(fixture.installation.sourceDir, { recursive: true });
    expect(fs.existsSync(fixture.installation.sourceDir)).toBe(false);

    const createApplyContext = createApplyContextFactory({ fsImpl: fs, DatabaseImpl: Database });
    const destinationRoot = privateDirectory(path.join(base, 'restored-root'));
    const restoreStagingDir = path.join(base, 'restore-job-store');
    const limits = normalizeRecoveryLimits(LIMITS_INPUT);
    const protectedSet = protectedPaths(base, path.join(base, 'configured-scratch'), restoreStagingDir);
    const previewOperation = operationContext(base, 'preview', limits);
    const preview = await runPreviewValidation({ point: fixture.point, extractedAppDir: fixture.appStagingDir,
      extractedMediaDir: fixture.mediaStagingDir, destinationRoot, limits, protectedPaths: protectedSet,
      operationContext: previewOperation, appInspection: fixture.appInspection, mediaInspection: fixture.mediaInspection,
      fsImpl: fs, check: previewOperation.check });
    previewOperation.cleanup();

    const applyOperation = operationContext(base, 'apply', limits);
    const common = { point: fixture.point, confirmationHash: preview.confirmationHash,
      extractedAppDir: fixture.appStagingDir, extractedMediaDir: fixture.mediaStagingDir, destinationRoot,
      limits, protectedPaths: protectedSet,
      operationContext: applyOperation, restoreStagingDir, createApplyContext,
      appInspection: fixture.appInspection, mediaInspection: fixture.mediaInspection, fsImpl: fs, Database };
    const result = await materializeRestoration({ ...common, check: applyOperation.check });
    expect(result.job.status).toBe('applied');
    expect(result.job.completedCategories).toEqual(['notes', 'resident_profiles', 'keeper_continuity', 'sensor_authority', 'timelapse']);
    expect(result.paths.notesDir).toBe(path.join(destinationRoot, 'notes'));
    expect(result.paths.profileDir).toBe(path.join(destinationRoot, 'resident-profile-authority'));
    expect(result.paths.historyDbPath).toBe(path.join(destinationRoot, 'sensor-history', result.job.recoveryId, 'dla.sqlite'));
    expect(fs.readdirSync(result.paths.authorityDir)).toEqual([]);
    expect(fs.readdirSync(path.join(result.paths.notesDir, 'auth'))).toEqual([]);
    expect(fs.existsSync(path.join(destinationRoot, 'sensor-authority', result.job.recoveryId))).toBe(false);
    const historyBytes = fs.readFileSync(result.job.manualRecovery.paths.historyDbPath);
    expect(result.job.manualRecovery.historySha256).toBe(crypto.createHash('sha256').update(historyBytes).digest('hex'));
    expect(fs.existsSync(path.join(destinationRoot, 'installation'))).toBe(false);
    expect(fs.existsSync(path.join(destinationRoot, 'sensor-history', result.job.recoveryId, TARGET_LEDGER_FILENAME))).toBe(true);
    const marker = require('../lib/app-data-format-marker-core').readMarker({ stateDir: result.paths.installationStateDir, fsImpl: fs });
    expect(marker.restore_operation_id).toBe(result.job.id);
    expect(marker.restore_point_binding).toBe(result.job.sha256);
    expect(readCompletedRestoreJob({ jobPath: result.jobPath, configuredPaths: result.paths, fs, Database })).toEqual(result.job);
    applyOperation.cleanup();
  });

  test('releases only its owned lock after a durable interrupted job so a fresh sibling can apply', async () => {
    const base = sandbox(), fixture = await createMinimalCaptureFixture(base, LIMITS_INPUT);
    fs.rmSync(fixture.installation.sourceDir, { recursive: true, force: true });
    const createApplyContext = createApplyContextFactory({ fsImpl: fs, DatabaseImpl: Database });
    const restoreStagingDir = path.join(base, 'shared-restore-job-store');
    const limits = normalizeRecoveryLimits(LIMITS_INPUT);
    const failedDestination = privateDirectory(path.join(base, 'failed-sibling'));
    const failedPreviewOperation = operationContext(base, 'failed-preview', limits);
    const failedPreview = await runPreviewValidation({ point: fixture.point, extractedAppDir: fixture.appStagingDir,
      extractedMediaDir: fixture.mediaStagingDir, destinationRoot: failedDestination, limits,
      protectedPaths: protectedPaths(base, failedPreviewOperation.dir, restoreStagingDir),
      operationContext: failedPreviewOperation, appInspection: fixture.appInspection,
      mediaInspection: fixture.mediaInspection, check: failedPreviewOperation.check });
    failedPreviewOperation.cleanup();

    const failedJobId = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
    const failedOperation = operationContext(base, 'failed-apply', limits);
    await expect(materializeRestoration({ point: fixture.point, confirmationHash: failedPreview.confirmationHash,
      extractedAppDir: fixture.appStagingDir, extractedMediaDir: fixture.mediaStagingDir, destinationRoot: failedDestination,
      limits, protectedPaths: protectedPaths(base, failedOperation.dir, restoreStagingDir), operationContext: failedOperation,
      restoreStagingDir, jobId: failedJobId, createApplyContext: async () => { throw new Error('context construction failed'); },
      appInspection: fixture.appInspection, mediaInspection: fixture.mediaInspection, fsImpl: fs, Database,
      check: failedOperation.check })).rejects.toThrow('context construction failed');
    const failedJobPath = path.join(restoreStagingDir, `restore-job-${failedJobId}.json`);
    const interrupted = readRestoreJobRecord(failedJobPath);
    expect(interrupted).toMatchObject({ status: 'interrupted', sha256: expect.stringMatching(/^[a-f0-9]{64}$/) });
    expect(fs.existsSync(restoreLockPath(restoreStagingDir))).toBe(false);
    expect(fs.existsSync(restoreJobPaths(restoreStagingDir, failedJobId).uploadPath)).toBe(true);
    failedOperation.cleanup();

    const siblingDestination = privateDirectory(path.join(base, 'fresh-sibling'));
    const siblingPreviewOperation = operationContext(base, 'sibling-preview', limits);
    const siblingPreview = await runPreviewValidation({ point: fixture.point, extractedAppDir: fixture.appStagingDir,
      extractedMediaDir: fixture.mediaStagingDir, destinationRoot: siblingDestination, limits,
      protectedPaths: protectedPaths(base, siblingPreviewOperation.dir, restoreStagingDir),
      operationContext: siblingPreviewOperation, appInspection: fixture.appInspection,
      mediaInspection: fixture.mediaInspection, check: siblingPreviewOperation.check });
    siblingPreviewOperation.cleanup();

    const siblingJobId = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
    const siblingOperation = operationContext(base, 'sibling-apply', limits);
    const siblingJob = await materializeRestoration({ point: fixture.point, confirmationHash: siblingPreview.confirmationHash,
      extractedAppDir: fixture.appStagingDir, extractedMediaDir: fixture.mediaStagingDir, destinationRoot: siblingDestination,
      limits, protectedPaths: protectedPaths(base, siblingOperation.dir, restoreStagingDir), operationContext: siblingOperation,
      restoreStagingDir, jobId: siblingJobId, createApplyContext, appInspection: fixture.appInspection,
      mediaInspection: fixture.mediaInspection, fsImpl: fs, Database, check: siblingOperation.check });
    expect(siblingJob.job.status).toBe('applied');
    expect(readRestoreJobRecord(failedJobPath).status).toBe('interrupted');
    expect(readRestoreLock(restoreLockPath(restoreStagingDir))).toBeNull();
    siblingOperation.cleanup();
  });

  test('rejects concurrent same-job applies with distinct invocation tokens and then resumes the owner', async () => {
    const base = sandbox(), fixture = await createMinimalCaptureFixture(base, LIMITS_INPUT);
    fs.rmSync(fixture.installation.sourceDir, { recursive: true, force: true });
    const createApplyContext = createApplyContextFactory({ fsImpl: fs, DatabaseImpl: Database });
    const destinationRoot = privateDirectory(path.join(base, 'concurrent-destination'));
    const restoreStagingDir = path.join(base, 'concurrent-restore-job-store');
    const limits = normalizeRecoveryLimits(LIMITS_INPUT);
    const previewOperation = operationContext(base, 'concurrent-preview', limits);
    const preview = await runPreviewValidation({ point: fixture.point, extractedAppDir: fixture.appStagingDir,
      extractedMediaDir: fixture.mediaStagingDir, destinationRoot, limits,
      protectedPaths: protectedPaths(base, previewOperation.dir, restoreStagingDir), operationContext: previewOperation,
      appInspection: fixture.appInspection, mediaInspection: fixture.mediaInspection, check: previewOperation.check });
    previewOperation.cleanup();

    const jobId = 'abababab-abab-4bab-8bab-abababababab';
    const firstOperation = operationContext(base, 'concurrent-first', limits);
    let signalEnteredFactory;
    const enteredFactory = new Promise(resolve => { signalEnteredFactory = resolve; });
    let unblockFactory;
    const factoryGate = new Promise(resolve => { unblockFactory = resolve; });
    const blockedApplyContextFactory = async args => {
      signalEnteredFactory();
      await factoryGate;
      return createApplyContext(args);
    };
    const firstApply = materializeRestoration({ point: fixture.point, confirmationHash: preview.confirmationHash,
      extractedAppDir: fixture.appStagingDir, extractedMediaDir: fixture.mediaStagingDir, destinationRoot, limits,
      protectedPaths: protectedPaths(base, firstOperation.dir, restoreStagingDir), operationContext: firstOperation,
      restoreStagingDir, jobId, createApplyContext: blockedApplyContextFactory,
      appInspection: fixture.appInspection, mediaInspection: fixture.mediaInspection, fsImpl: fs, Database,
      check: firstOperation.check });
    const firstOutcome = firstApply.then(value => ({ value }), error => ({ error }));
    await enteredFactory;
    expect(readRestoreLock(restoreLockPath(restoreStagingDir))).toMatchObject({ jobId });

    const competingOperation = operationContext(base, 'concurrent-second', limits);
    try {
      await expect(materializeRestoration({ point: fixture.point, confirmationHash: preview.confirmationHash,
        extractedAppDir: fixture.appStagingDir, extractedMediaDir: fixture.mediaStagingDir, destinationRoot, limits,
        protectedPaths: protectedPaths(base, competingOperation.dir, restoreStagingDir), operationContext: competingOperation,
        restoreStagingDir, jobId, createApplyContext, appInspection: fixture.appInspection,
        mediaInspection: fixture.mediaInspection, fsImpl: fs, Database, check: competingOperation.check }))
        .rejects.toMatchObject({ code: 'RESTORE_LOCKED', heldBy: jobId });
    } finally {
      unblockFactory();
      competingOperation.cleanup();
    }
    const outcome = await firstOutcome;
    if (outcome.error) throw outcome.error;
    const result = outcome.value;
    expect(result.job.status).toBe('applied');
    expect(readRestoreLock(restoreLockPath(restoreStagingDir))).toBeNull();
    firstOperation.cleanup();
  });

  test('retains an interrupted existing job, refuses foreign output, and resumes its owned category checkpoint', async () => {
    const base = sandbox(), fixture = await createMinimalCaptureFixture(base, LIMITS_INPUT);
    const createApplyContext = createApplyContextFactory({ fsImpl: fs, DatabaseImpl: Database });
    const destinationRoot = privateDirectory(path.join(base, 'resume-root'));
    const restoreStagingDir = path.join(base, 'resume-job-store');
    const limits = normalizeRecoveryLimits(LIMITS_INPUT);
    const protectedSet = protectedPaths(base, path.join(base, 'configured-scratch'), restoreStagingDir);
    const previewOperation = operationContext(base, 'preview', limits);
    const preview = await runPreviewValidation({ point: fixture.point, extractedAppDir: fixture.appStagingDir,
      extractedMediaDir: fixture.mediaStagingDir, destinationRoot, limits, protectedPaths: protectedSet,
      operationContext: previewOperation, appInspection: fixture.appInspection, mediaInspection: fixture.mediaInspection,
      check: previewOperation.check });
    previewOperation.cleanup();

    const jobId = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
    const firstOperation = operationContext(base, 'first-apply', limits);
    let interrupt = true;
    const firstCheck = phase => {
      firstOperation.check();
      if (interrupt && phase === 'before-category-publish') {
        interrupt = false;
        throw Object.assign(new Error('interrupt category publish'), { code: 'ABORT_ERR' });
      }
    };
    await expect(materializeRestoration({ point: fixture.point, confirmationHash: preview.confirmationHash,
      extractedAppDir: fixture.appStagingDir, extractedMediaDir: fixture.mediaStagingDir, destinationRoot, limits,
      protectedPaths: protectedSet, jobRoot: restoreStagingDir, jobId, createApplyContext, appInspection: fixture.appInspection,
      mediaInspection: fixture.mediaInspection, fsImpl: fs, Database, operationContext: firstOperation, check: firstCheck }))
      .rejects.toThrow('interrupt category publish');
    firstOperation.cleanup();
    const jobPath = path.join(restoreStagingDir, `restore-job-${jobId}.json`);
    const interrupted = require('../lib/restore-jobs').readRestoreJobRecord(jobPath);
    expect(interrupted.status).toBe('interrupted');
    expect(interrupted.categoryCheckpoints.notes.phase).toBe('complete');
    expect(interrupted.categoryCheckpoints.keeper_continuity.phase).toBe('complete');
    expect(() => readCompletedRestoreJob({ jobPath, configuredPaths: interrupted.manualRecovery.paths, fs, Database }))
      .toThrow('applied status is invalid');

    const secondOperation = operationContext(base, 'resume-apply', limits);
    const resumed = await materializeRestoration({ point: fixture.point, confirmationHash: preview.confirmationHash,
      extractedAppDir: fixture.appStagingDir, extractedMediaDir: fixture.mediaStagingDir, destinationRoot, limits,
      protectedPaths: protectedSet, jobRoot: restoreStagingDir, jobId, createApplyContext, appInspection: fixture.appInspection,
      mediaInspection: fixture.mediaInspection, fsImpl: fs, Database, operationContext: secondOperation, check: secondOperation.check });
    expect(resumed.job.status).toBe('applied');
    expect(resumed.job.categoryCheckpoints.resident_profiles.phase).toBe('complete');
    secondOperation.cleanup();
  });

  test('exercises bounded materialize filesystem helpers and file-backed ZIP controls', async () => {
    const base = sandbox(), root = privateDirectory(path.join(base, 'helper-root'));
    const sourceRoot = privateDirectory(path.join(base, 'source-root'));
    const destinationRoot = privateDirectory(path.join(base, 'destination-root'));
    const payload = Buffer.from('safe payload');
    fs.writeFileSync(path.join(sourceRoot, 'source.bin'), payload, { mode: 0o600 });
    expect(validateInventoryPath('nested/file.json')).toBe('nested/file.json');
    expect(ancestors('a/b/c')).toEqual(['a', 'a/b']);
    expect(isPathOverlap('/a/b', '/a')).toBe(true);
    expect(isPathOverlap('/a/b', '/ab')).toBe(false);
    expect(materializeFiles.assertPrivateDirectory(root).path).toBe(root);
    expect(() => validateInventoryPath('../escape')).toThrow('canonical and relative');
    expect(() => validateInventoryPath('a\\b')).toThrow('canonical and relative');
    const file = path.join(root, 'one');
    fs.writeFileSync(file, payload, { mode: 0o600 });
    expect(materializeFiles.hashAbsolutePath(file, fs, 100).sha256).toBe(crypto.createHash('sha256').update(payload).digest('hex'));
    expect(readFile(root, 'one', 100)).toEqual(payload);
    expect(materializeFiles.existsSyncNoFollow(file, fs)).toBe(true);
    expect(materializeFiles.existsSyncNoFollow(path.join(root, 'absent'), fs)).toBe(false);
    expect(() => materializeFiles.hashAbsolutePath(file, fs, 1)).toThrow();
    expect(() => materializeFiles.assertSafeContainedPath(root, '../outside', fs)).toThrow();

    const outputParents = materializeFiles.ensureOutputParents(destinationRoot, 'terra/nested/profile.json', fs);
    expect(outputParents).toBe(path.join(destinationRoot, 'terra', 'nested'));
    const copied = materializeFiles.copyBoundedOutput({ sourceRoot, item: { relativePath: 'source.bin', size: payload.length,
      sha256: crypto.createHash('sha256').update(payload).digest('hex') }, destinationRoot, relativePath: 'copy.bin',
      maxBytes: 100, fsImpl: fs, check() {} });
    expect(copied.size).toBe(payload.length);
    expect(() => materializeFiles.copyBoundedOutput({ sourceRoot, item: { relativePath: 'source.bin', size: payload.length,
      sha256: '0'.repeat(64) }, destinationRoot, relativePath: 'wrong.bin', maxBytes: 100, fsImpl: fs, check() {} })).toThrow();
    expect(mapInventoryOutput('resident-profile-authority/terra/resident.json')).toEqual({ rootKey: 'profile', relativePath: 'terra/resident.json' });
    expect(mapInventoryOutput('timelapse/2026/frame.jpg')).toEqual({ rootKey: 'timelapse', relativePath: '2026/frame.jpg' });
    expect(mapInventoryOutput('notes/terrariums.json')).toBeNull();
    expect(materializeFiles.outputRootFor({ profileDir: 'profile', timelapseDir: 'media' }, 'profile')).toBe('profile');
    expect(() => materializeFiles.outputRootFor({}, 'notes')).toThrow('invalid');

    const removable = path.join(root, 'removable');
    materializeFiles.writePrivateFile(removable, payload, fs);
    const stat = fs.lstatSync(removable, { bigint: true });
    const checkpoint = { dev: String(stat.dev), ino: String(stat.ino), size: payload.length,
      sha256: crypto.createHash('sha256').update(payload).digest('hex') };
    materializeFiles.unlinkOwnedFile(removable, checkpoint, fs);
    expect(fs.existsSync(removable)).toBe(false);

    const storedPath = path.join(root, 'stored.zip');
    const stored = await materializeFiles.writeStoredArchive({ entries: [{ name: 'payload.bin', buffer: payload }],
      tmpPath: `${storedPath}.tmp`, destPath: storedPath, limits: LIMITS_INPUT, check() {} });
    expect(stored.path).toBe(storedPath);
    expect((await listZipEntries(storedPath)).map(entry => entry.name)).toEqual(['payload.bin']);
    const interruptedPath = path.join(root, 'interrupted.zip');
    await expect(materializeFiles.writeStoredArchive({ entries: [{ name: 'payload.bin', buffer: payload }],
      tmpPath: `${interruptedPath}.tmp`, destPath: interruptedPath, limits: LIMITS_INPUT, check() { throw new Error('zip interrupted'); } }))
      .rejects.toThrow('zip interrupted');

    const capture = await createMinimalCaptureFixture(base, LIMITS_INPUT);
    const manifestBytes = fs.readFileSync(path.join(capture.appStagingDir, 'backup-manifest.json'));
    const zipPath = path.join(base, 'portable-helper.zip');
    const portable = await materializeFiles.buildPortableZipFromRestoredApp({ extractedAppDir: capture.appStagingDir,
      manifestBytes, zipPath, limits: LIMITS_INPUT, fsImpl: fs, check() {} });
    expect(portable.sha256).toMatch(/^[a-f0-9]{64}$/);
    expect((await listZipEntries(zipPath)).some(entry => entry.name === 'backup-manifest.json')).toBe(true);
    await expect(materializeFiles.buildPortableZipFromRestoredApp({ extractedAppDir: capture.appStagingDir,
      manifestBytes: Buffer.from('{}'), zipPath: path.join(base, 'bad.zip'), limits: LIMITS_INPUT, fsImpl: fs, check() {} }))
      .rejects.toThrow('manifest');
  });
});
