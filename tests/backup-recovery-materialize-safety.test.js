'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const Database = require('better-sqlite3');
const {
  validateInspectedClosure,
  computeConfirmationHash,
  assertNoProtectedOverlap,
  assertApplyContext,
  runPreviewValidation,
  materializeRestoration
} = require('../lib/backup-recovery/materialize');
const { createPointIndex } = require('../lib/backup-recovery/descriptor');
const { normalizeRecoveryLimits, createOperationContext } = require('../lib/backup-recovery/resources');
const { privateDirectory, createMinimalCaptureFixture } = require('./helpers/backup-recovery-minimal-fixture');
const {
  LIMITS_INPUT,
  createSandbox,
  createProtectedSet,
  createOpContext,
  createTestApplyContextFactory,
  mutateStagedAppFile,
  mutateStagedMediaFile
} = require('./helpers/backup-recovery-job-faults');

const tempRoots = [];
afterEach(() => tempRoots.splice(0).forEach(r => fs.rmSync(r, { recursive: true, force: true })));

// Multi-stage SQLite schema migrations, DLA recovery, and file-backed restore under instrumented Babel worker load
jest.setTimeout(60000);

describe('restore materialization safety and validation invariants', () => {
  test('validates operation context requirements, mode, canonical path, and limits matching', async () => {
    const base = createSandbox(tempRoots);
    const fixture = await createMinimalCaptureFixture(base, LIMITS_INPUT);
    const limits = normalizeRecoveryLimits(LIMITS_INPUT);
    const op = createOpContext(base, 'op-test', limits);

    // Missing operation context
    await expect(materializeRestoration({
      point: fixture.point,
      operationContext: null
    })).rejects.toMatchObject({ code: 'OPERATION_CONTEXT_REQUIRED' });

    // Relative or non-canonical dir
    await expect(materializeRestoration({
      point: fixture.point,
      operationContext: { dir: './relative', check: () => {}, reserveTempBytes: () => {}, measurements: () => {} }
    })).rejects.toMatchObject({ code: 'OPERATION_CONTEXT_REQUIRED' });

    // Non-0700 directory mode via assertPrivateDirectory
    const publicDir = path.join(base, 'public-scratch');
    fs.mkdirSync(publicDir, { mode: 0o755 });
    await expect(materializeRestoration({
      point: fixture.point,
      operationContext: { dir: publicDir, check: () => {}, reserveTempBytes: () => () => {}, measurements: () => ({}) }
    })).rejects.toMatchObject({ code: 'RESTORE_PATH_UNSAFE' });

    // Mode check in validateOperationContext directly via mode drift
    let modeCall = 0;
    const driftingStat = {
      isSymbolicLink: () => false,
      isDirectory: () => true,
      get mode() {
        modeCall++;
        return modeCall === 1 ? 0o700 : 0o755;
      },
      uid: process.getuid ? process.getuid() : 0,
      dev: 1n,
      ino: 1n
    };
    const driftingFs = { ...fs, lstatSync: () => driftingStat, realpathSync: p => p };
    await expect(materializeRestoration({
      point: fixture.point,
      operationContext: { dir: op.dir, check: () => {}, reserveTempBytes: () => () => {}, measurements: () => ({}) },
      fsImpl: driftingFs
    })).rejects.toMatchObject({ code: 'OPERATION_CONTEXT_INVALID' });

    // Limits mismatch
    const mismatchedOp = createOperationContext({
      scratchParent: privateDirectory(path.join(base, 'scratch-alt')),
      limits: { ...limits, maxEntries: 100 }
    });
    await expect(materializeRestoration({
      point: fixture.point,
      limits,
      operationContext: mismatchedOp
    })).rejects.toMatchObject({ code: 'OPERATION_LIMITS_MISMATCH' });

    mismatchedOp.cleanup();
    op.cleanup();
  });

  test('computes confirmation hash with explicit or omitted limits', () => {
    const point = createPointIndex({
      pointId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      sourceCutoff: '2026-10-16T12:00:00.000Z',
      nativeIds: { app: 'a'.repeat(64), media: 'b'.repeat(64) },
      manifestSha256: 'c'.repeat(64)
    });
    const hashWithLimits = computeConfirmationHash({ point, destinationRoot: '/target', dev: '1', ino: '2', limits: LIMITS_INPUT });
    expect(hashWithLimits).toMatch(/^[a-f0-9]{64}$/);

    // Omitted limits covers input = {} default argument in normalizeRestoreLimits
    const hashWithoutLimits = computeConfirmationHash({ point, destinationRoot: '/target', dev: '1', ino: '2' });
    expect(hashWithoutLimits).toMatch(/^[a-f0-9]{64}$/);
  });

  test('assertNoProtectedOverlap rejects invalid structures, relative paths, and overlaps', () => {
    const dest = '/opt/dest';
    expect(() => assertNoProtectedOverlap(dest, null)).toThrow('Protected restore paths are required');
    expect(() => assertNoProtectedOverlap(dest, ['not-an-object'])).toThrow('Protected restore paths are required');

    expect(() => assertNoProtectedOverlap(dest, { repositories: ['relative/path'] })).toThrow('canonical and absolute');
    expect(() => assertNoProtectedOverlap(dest, { repositories: ['/non/canonical/../path'] })).toThrow('canonical and absolute');
    expect(() => assertNoProtectedOverlap(dest, { repositories: [123] })).toThrow('canonical and absolute');
    expect(() => assertNoProtectedOverlap(dest, {}, ['relative/overlap'])).toThrow('canonical and absolute');

    // Overlap checks
    expect(() => assertNoProtectedOverlap('/opt/dest', { repositories: ['/opt/dest'] })).toThrow('Destination root overlaps');
    expect(() => assertNoProtectedOverlap('/opt/dest', { scratch: ['/opt/dest/subdir'] })).toThrow('Destination root overlaps');
    expect(() => assertNoProtectedOverlap('/opt/dest/sub', { caches: ['/opt/dest'] })).toThrow('Destination root overlaps');
    expect(() => assertNoProtectedOverlap('/opt/dest', {}, ['/opt/dest'])).toThrow('Destination root overlaps');

    // Disjoint passes, also testing default overlapPaths = []
    expect(() => assertNoProtectedOverlap('/opt/dest', {
      repositories: ['/repo'],
      scratch: undefined,
      caches: undefined,
      credentials: ['/creds']
    })).not.toThrow();
  });

  test('assertApplyContext enforces collaborator invariants, methods, ports, and manifests', () => {
    const dummyPaths = {
      notesDir: '/target/notes',
      profileDir: '/target/resident-profile-authority',
      timelapseDir: '/target/timelapse',
      authorityDir: '/target/sensor-authority',
      installationStateDir: '/target/evergreen-installation-state'
    };
    const expectedManifest = { format: 'terrarium-tracker-backup', version: 2, files: [] };
    const jobBinding = {
      restoreStagingDir: '/staging',
      jobId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
      jobPath: '/staging/restore-job-dddddddd-dddd-4ddd-8ddd-dddddddddddd.json',
      uploadPath: '/staging/restore-job-dddddddd-dddd-4ddd-8ddd-dddddddddddd.upload',
      persistJob: () => {},
      persistJobSafely: () => {}
    };

    expect(() => assertApplyContext(null, dummyPaths, expectedManifest, jobBinding)).toThrow('createApplyContext must supply');
    expect(() => assertApplyContext([], dummyPaths, expectedManifest, jobBinding)).toThrow('createApplyContext must supply');
    expect(() => assertApplyContext({ mode: 'overwrite' }, dummyPaths, expectedManifest, jobBinding)).toThrow('createApplyContext must supply');

    const recoveryRoot = path.join(path.dirname(dummyPaths.authorityDir), 'sensor-history');
    const expectedDlaRoots = {
      authorityDir: dummyPaths.authorityDir,
      notesDir: dummyPaths.notesDir,
      authDir: path.join(dummyPaths.notesDir, 'auth'),
      mediaDir: dummyPaths.timelapseDir
    };
    const makeValidResult = () => ({
      mode: 'overwrite',
      preview: { files: [] },
      manifest: expectedManifest,
      incomingTerrariums: [],
      merged: {},
      existingRegistry: {},
      legacyPathRewrites: [],
      resumedFilePaths: new Set(),
      absentBaselinePaths: new Set(),
      continuityService: { previewMerge: () => {}, applyMergeAtBoundary: () => {} },
      context: {
        notesDir: dummyPaths.notesDir,
        restoreStagingDir: jobBinding.restoreStagingDir,
        restoreJobPaths: (store, id) => ({
          recordPath: path.join(store, `restore-job-${id}.json`),
          uploadPath: path.join(store, `restore-job-${id}.upload`)
        }),
        persistJob: jobBinding.persistJob,
        persistJobSafely: jobBinding.persistJobSafely,
        restoreApplyEngine: {
          createRestoreAudit: () => {}, preflightRestoreFiles: () => {}, withRestoreLocks: () => {},
          validateCarePreimages: () => {}, validateCarePlan: () => {}, prepareRestoreLifecycle: () => {},
          writeRestoreFiles: () => {}, applyRestoreLifecycle: () => {}, markRestorePublicationCompleted: () => {},
          finalizeRestoreLifecycle: () => {}, finalizeRestoreAudit: () => {}
        },
        failApplyForJob: () => {},
        getRegistryTerrariums: () => [],
        cameraConfigurationValidation: () => {},
        mutateRegistryDurably: () => {},
        saveRegistry: () => {},
        loadRegistry: () => {},
        isRestoreDiskFullError: () => false,
        logger: { error: () => {} },
        sensorAuthorityArchiveEnabled: true,
        recoveryPort: {
          recoveryRoot,
          Database: function DB() {},
          protectedRoots: expectedDlaRoots
        }
      }
    });

    expect(assertApplyContext(makeValidResult(), dummyPaths, expectedManifest, jobBinding)).toBeDefined();

    // Context missing or notesDir mismatch
    const badNotes = makeValidResult();
    badNotes.context.notesDir = '/wrong';
    expect(() => assertApplyContext(badNotes, dummyPaths, expectedManifest, jobBinding)).toThrow('collaborator');

    // Missing engine method
    const badEngine = makeValidResult();
    delete badEngine.context.restoreApplyEngine.createRestoreAudit;
    expect(() => assertApplyContext(badEngine, dummyPaths, expectedManifest, jobBinding)).toThrow('collaborator');

    // Missing context method
    const badContextMethod = makeValidResult();
    delete badContextMethod.context.saveRegistry;
    expect(() => assertApplyContext(badContextMethod, dummyPaths, expectedManifest, jobBinding)).toThrow('collaborator');

    // Missing logger error
    const badLogger = makeValidResult();
    badLogger.context.logger = {};
    expect(() => assertApplyContext(badLogger, dummyPaths, expectedManifest, jobBinding)).toThrow('collaborator');

    // Store mismatch or callbacks mismatch
    const badStore = makeValidResult();
    badStore.context.restoreStagingDir = '/other-staging';
    expect(() => assertApplyContext(badStore, dummyPaths, expectedManifest, jobBinding)).toThrow('existing durable restore-job paths');

    const badPersist = makeValidResult();
    badPersist.context.persistJob = () => {};
    expect(() => assertApplyContext(badPersist, dummyPaths, expectedManifest, jobBinding)).toThrow('existing durable restore-job paths');

    // Job paths divergence
    const badPathsRet = makeValidResult();
    badPathsRet.context.restoreJobPaths = () => ({ recordPath: '/divergent', uploadPath: '/divergent' });
    expect(() => assertApplyContext(badPathsRet, dummyPaths, expectedManifest, jobBinding)).toThrow('differ from the existing job record');

    // Sensor authority disabled or recoveryRoot mismatch
    const badArchive = makeValidResult();
    badArchive.context.sensorAuthorityArchiveEnabled = false;
    expect(() => assertApplyContext(badArchive, dummyPaths, expectedManifest, jobBinding)).toThrow('separate managed-history DLA port');

    const badRecoveryRoot = makeValidResult();
    badRecoveryRoot.context.recoveryPort.recoveryRoot = '/wrong-history';
    expect(() => assertApplyContext(badRecoveryRoot, dummyPaths, expectedManifest, jobBinding)).toThrow('separate managed-history DLA port');

    // Malformed protected roots in recoveryPort
    const badRoots = makeValidResult();
    badRoots.context.recoveryPort.protectedRoots = { invalid: true };
    expect(() => assertApplyContext(badRoots, dummyPaths, expectedManifest, jobBinding)).toThrow('genuine typed DLA protected roots');

    // Overlapping recoveryPort protected root with recoveryRoot
    const overlapRoot = makeValidResult();
    overlapRoot.context.recoveryPort.protectedRoots = {
      ...expectedDlaRoots,
      notesDir: recoveryRoot
    };
    expect(() => assertApplyContext(overlapRoot, dummyPaths, expectedManifest, jobBinding)).toThrow('does not protect the actual destination/live storage roots');

    // Mismatched protected root path
    const mismatchedRoot = makeValidResult();
    mismatchedRoot.context.recoveryPort.protectedRoots = {
      ...expectedDlaRoots,
      authorityDir: '/other-authority'
    };
    expect(() => assertApplyContext(mismatchedRoot, dummyPaths, expectedManifest, jobBinding)).toThrow('does not protect the actual destination/live storage roots');

    // Non-array preview files or incoming terrariums
    const badPreviewFiles = makeValidResult();
    badPreviewFiles.preview = { files: 'not-array' };
    expect(() => assertApplyContext(badPreviewFiles, dummyPaths, expectedManifest, jobBinding)).toThrow('omitted preview');

    // Continuity service missing
    const badContinuity = makeValidResult();
    badContinuity.continuityService = {};
    expect(() => assertApplyContext(badContinuity, dummyPaths, expectedManifest, jobBinding)).toThrow('omitted preview');

    // Manifest mismatch
    const badManifest = makeValidResult();
    badManifest.manifest = { different: true };
    expect(() => assertApplyContext(badManifest, dummyPaths, expectedManifest, jobBinding)).toThrow('differs from authenticated portable manifest');
  });

  test('runPreviewValidation handles default arguments, un-isolated errors, and cleanup guards', async () => {
    const base = createSandbox(tempRoots);
    const fixture = await createMinimalCaptureFixture(base, LIMITS_INPUT);
    const dest = privateDirectory(path.join(base, 'preview-dest'));
    const op = createOpContext(base, 'prev', fixture.limits);
    const protectedSet = createProtectedSet(base, op.dir, path.join(base, 'jobs'));

    // Omit overlapPaths and fsImpl to exercise default args
    const preview = await runPreviewValidation({
      point: fixture.point,
      extractedAppDir: fixture.appStagingDir,
      extractedMediaDir: fixture.mediaStagingDir,
      destinationRoot: dest,
      limits: fixture.limits,
      protectedPaths: protectedSet,
      operationContext: op,
      appInspection: fixture.appInspection,
      mediaInspection: fixture.mediaInspection
    });
    expect(preview.status).toBe('preview_ready');

    // Error before portable zip creation releases zip reservation
    const badPoint = { ...fixture.point, manifestSha256: '0'.repeat(64) };
    await expect(runPreviewValidation({
      point: badPoint,
      extractedAppDir: fixture.appStagingDir,
      extractedMediaDir: fixture.mediaStagingDir,
      destinationRoot: dest,
      limits: fixture.limits,
      protectedPaths: protectedSet,
      operationContext: op,
      appInspection: fixture.appInspection,
      mediaInspection: fixture.mediaInspection
    })).rejects.toMatchObject({ code: 'MANIFEST_HASH_MISMATCH' });

    op.cleanup();
  });

  test('validates profile and media files against corrupt headers, extensions, and baselines', async () => {
    const base = createSandbox(tempRoots);
    const fixture = await createMinimalCaptureFixture(base, LIMITS_INPUT);
    const dest = privateDirectory(path.join(base, 'validate-dest'));
    const op = createOpContext(base, 'val', fixture.limits);
    const protectedSet = createProtectedSet(base, op.dir, path.join(base, 'jobs'));

    // 1. Malformed notes/terrariums.json
    const fixture1 = await createMinimalCaptureFixture(path.join(base, 'fix1'), LIMITS_INPUT);
    const corrupt1 = mutateStagedAppFile(fixture1, 'notes/terrariums.json', Buffer.from('not-valid-json'));
    await expect(runPreviewValidation({
      point: corrupt1.point,
      extractedAppDir: fixture1.appStagingDir,
      extractedMediaDir: fixture1.mediaStagingDir,
      destinationRoot: dest,
      limits: fixture1.limits,
      protectedPaths: protectedSet,
      operationContext: op,
      appInspection: corrupt1.appInspection,
      mediaInspection: fixture1.mediaInspection
    })).rejects.toMatchObject({ code: 'PROFILE_INVALID' });

    // 2. Corrupt enclosure baseline JSON
    const fixture2 = await createMinimalCaptureFixture(path.join(base, 'fix2'), LIMITS_INPUT);
    const corrupt2 = mutateStagedAppFile(fixture2, 'notes/terra-1/enclosure_baseline.json', Buffer.from('{corrupted-baseline'));
    await expect(runPreviewValidation({
      point: corrupt2.point,
      extractedAppDir: fixture2.appStagingDir,
      extractedMediaDir: fixture2.mediaStagingDir,
      destinationRoot: dest,
      limits: fixture2.limits,
      protectedPaths: protectedSet,
      operationContext: op,
      appInspection: corrupt2.appInspection,
      mediaInspection: fixture2.mediaInspection
    })).rejects.toMatchObject({ code: 'PROFILE_INVALID' });

    // 3. Resident profile path is not registered (unregistered terrarium)
    const fixture3 = await createMinimalCaptureFixture(path.join(base, 'fix3'), LIMITS_INPUT);
    const rogueDir = 'resident-profile-authority/unknown-terra';
    const rogueDirFull = path.join(fixture3.appStagingDir, rogueDir);
    fs.mkdirSync(rogueDirFull, { recursive: true, mode: 0o700 });
    const rogueDirInode = String(fs.statSync(rogueDirFull).ino);
    const rogueFile = `${rogueDir}/res1.json`;
    const rogueFull = path.join(fixture3.appStagingDir, rogueFile);
    const buf3 = Buffer.from('{}');
    fs.writeFileSync(rogueFull, buf3, { mode: 0o600 });
    const rogueInode = String(fs.statSync(rogueFull).ino);
    const nodes3 = [
      ...fixture3.appInspection.nodes,
      { relativePath: rogueDir, type: 'dir', inode: rogueDirInode, mtime: fixture3.point.sourceCutoff },
      { relativePath: rogueFile, type: 'file', size: buf3.length, inode: rogueInode, mtime: fixture3.point.sourceCutoff }
    ];
    const totalBytes3 = nodes3.filter(n => n.type === 'file').reduce((s, n) => s + n.size, 0);
    const appInspection3 = {
      ...fixture3.appInspection,
      nodes: nodes3,
      totalBytes: totalBytes3,
      fileCount: fixture3.appInspection.fileCount + 1
    };
    await expect(runPreviewValidation({
      point: fixture3.point,
      extractedAppDir: fixture3.appStagingDir,
      extractedMediaDir: fixture3.mediaStagingDir,
      destinationRoot: dest,
      limits: fixture3.limits,
      protectedPaths: protectedSet,
      operationContext: op,
      appInspection: appInspection3,
      mediaInspection: fixture3.mediaInspection
    })).rejects.toMatchObject({ code: 'PROFILE_INVALID' });

    // 4. Missing captured baseline for terrarium with profile
    const fixture4 = await createMinimalCaptureFixture(path.join(base, 'fix4'), LIMITS_INPUT);
    const baselinePath = 'notes/terra-1/enclosure_baseline.json';
    fs.rmSync(path.join(fixture4.appStagingDir, baselinePath), { force: true });
    const manifestPath4 = path.join(fixture4.appStagingDir, 'backup-manifest.json');
    const manifest4 = JSON.parse(fs.readFileSync(manifestPath4, 'utf8'));
    manifest4.files = manifest4.files.filter(f => f.path !== baselinePath);
    const newManifestBytes4 = Buffer.from(JSON.stringify(manifest4, null, 2));
    fs.writeFileSync(manifestPath4, newManifestBytes4, { mode: 0o600 });
    const newManifestSha4 = crypto.createHash('sha256').update(newManifestBytes4).digest('hex');
    const nodes4 = fixture4.appInspection.nodes
      .filter(n => n.relativePath !== baselinePath)
      .map(n => n.relativePath === 'backup-manifest.json' ? { ...n, size: newManifestBytes4.length, inode: String(fs.statSync(manifestPath4).ino) } : n);
    const totalBytes4 = nodes4.filter(n => n.type === 'file').reduce((sum, n) => sum + n.size, 0);
    const appInspection4 = {
      ...fixture4.appInspection,
      nodes: nodes4,
      totalBytes: totalBytes4,
      fileCount: nodes4.filter(n => n.type === 'file').length
    };
    await expect(runPreviewValidation({
      point: { ...fixture4.point, manifestSha256: newManifestSha4 },
      extractedAppDir: fixture4.appStagingDir,
      extractedMediaDir: fixture4.mediaStagingDir,
      destinationRoot: dest,
      limits: fixture4.limits,
      protectedPaths: protectedSet,
      operationContext: op,
      appInspection: appInspection4,
      mediaInspection: fixture4.mediaInspection
    })).rejects.toMatchObject({ code: 'PROFILE_INVALID' });

    // 5. Resident in profile is not in captured baseline
    const fixture5 = await createMinimalCaptureFixture(path.join(base, 'fix5'), LIMITS_INPUT);
    const unlistedPath = 'resident-profile-authority/terra-1/ghost.json';
    const unlistedFull = path.join(fixture5.appStagingDir, unlistedPath);
    const buf5 = Buffer.from('{}');
    fs.writeFileSync(unlistedFull, buf5, { mode: 0o600 });
    const unlistedInode = String(fs.statSync(unlistedFull).ino);
    const nodes5 = [
      ...fixture5.appInspection.nodes,
      { relativePath: unlistedPath, type: 'file', size: buf5.length, inode: unlistedInode, mtime: fixture5.point.sourceCutoff }
    ];
    const totalBytes5 = nodes5.filter(n => n.type === 'file').reduce((s, n) => s + n.size, 0);
    const appInspection5 = {
      ...fixture5.appInspection,
      nodes: nodes5,
      totalBytes: totalBytes5,
      fileCount: fixture5.appInspection.fileCount + 1
    };
    await expect(runPreviewValidation({
      point: fixture5.point,
      extractedAppDir: fixture5.appStagingDir,
      extractedMediaDir: fixture5.mediaStagingDir,
      destinationRoot: dest,
      limits: fixture5.limits,
      protectedPaths: protectedSet,
      operationContext: op,
      appInspection: appInspection5,
      mediaInspection: fixture5.mediaInspection
    })).rejects.toMatchObject({ code: 'PROFILE_INVALID' });

    // 6. Corrupt resident profile JSON
    const fixture6 = await createMinimalCaptureFixture(path.join(base, 'fix6'), LIMITS_INPUT);
    const profileNode6 = fixture6.appInspection.nodes.find(n => n.relativePath.startsWith('resident-profile-authority/') && n.type === 'file');
    const corrupt6 = mutateStagedAppFile(fixture6, profileNode6.relativePath, Buffer.from('{corrupted-profile-json'));
    await expect(runPreviewValidation({
      point: corrupt6.point,
      extractedAppDir: fixture6.appStagingDir,
      extractedMediaDir: fixture6.mediaStagingDir,
      destinationRoot: dest,
      limits: fixture6.limits,
      protectedPaths: protectedSet,
      operationContext: op,
      appInspection: corrupt6.appInspection,
      mediaInspection: fixture6.mediaInspection
    })).rejects.toMatchObject({ code: 'PROFILE_INVALID' });

    // 7. Resident profile schema validation fails or ID mismatch
    const fixture7 = await createMinimalCaptureFixture(path.join(base, 'fix7'), LIMITS_INPUT);
    const profileNode7 = fixture7.appInspection.nodes.find(n => n.relativePath.startsWith('resident-profile-authority/') && n.type === 'file');
    const corrupt7 = mutateStagedAppFile(fixture7, profileNode7.relativePath, Buffer.from(JSON.stringify({
      resident_id: 'mismatch',
      terrarium_id: 'terra-1'
    })));
    await expect(runPreviewValidation({
      point: corrupt7.point,
      extractedAppDir: fixture7.appStagingDir,
      extractedMediaDir: fixture7.mediaStagingDir,
      destinationRoot: dest,
      limits: fixture7.limits,
      protectedPaths: protectedSet,
      operationContext: op,
      appInspection: corrupt7.appInspection,
      mediaInspection: fixture7.mediaInspection
    })).rejects.toMatchObject({ code: 'PROFILE_INVALID' });

    // 8. Unsupported media extension (.png)
    const fixture8 = await createMinimalCaptureFixture(path.join(base, 'fix8'), LIMITS_INPUT);
    const badMediaNode = 'timelapse/test-video.png';
    const corrupt8 = mutateStagedMediaFile(fixture8, badMediaNode, Buffer.from('png-bytes'));
    await expect(runPreviewValidation({
      point: fixture8.point,
      extractedAppDir: fixture8.appStagingDir,
      extractedMediaDir: fixture8.mediaStagingDir,
      destinationRoot: dest,
      limits: fixture8.limits,
      protectedPaths: protectedSet,
      operationContext: op,
      appInspection: fixture8.appInspection,
      mediaInspection: corrupt8.mediaInspection
    })).rejects.toMatchObject({ code: 'MEDIA_FORMAT_UNSUPPORTED' });

    // 9. Corrupt JPEG magic bytes
    const fixture9 = await createMinimalCaptureFixture(path.join(base, 'fix9'), LIMITS_INPUT);
    const jpegNode9 = fixture9.mediaInspection.nodes.find(n => n.relativePath.endsWith('.jpg') && n.type === 'file');
    const corrupt9 = mutateStagedMediaFile(fixture9, jpegNode9.relativePath, Buffer.from([0x00, 0x00, 0x00, 0x00]));
    await expect(runPreviewValidation({
      point: fixture9.point,
      extractedAppDir: fixture9.appStagingDir,
      extractedMediaDir: fixture9.mediaStagingDir,
      destinationRoot: dest,
      limits: fixture9.limits,
      protectedPaths: protectedSet,
      operationContext: op,
      appInspection: fixture9.appInspection,
      mediaInspection: corrupt9.mediaInspection
    })).rejects.toMatchObject({ code: 'MEDIA_FORMAT_INVALID' });

    // 10. Baseline without residents and without periods (exercises || [] on line 190)
    const fixture10 = await createMinimalCaptureFixture(path.join(base, 'fix10'), LIMITS_INPUT);
    const emptyBaseline = Buffer.from(JSON.stringify({ occupancy: [] }));
    const corrupt10 = mutateStagedAppFile(fixture10, 'notes/terra-1/enclosure_baseline.json', emptyBaseline);
    await expect(runPreviewValidation({
      point: corrupt10.point,
      extractedAppDir: fixture10.appStagingDir,
      extractedMediaDir: fixture10.mediaStagingDir,
      destinationRoot: dest,
      limits: fixture10.limits,
      protectedPaths: protectedSet,
      operationContext: op,
      appInspection: corrupt10.appInspection,
      mediaInspection: fixture10.mediaInspection
    })).rejects.toMatchObject({ code: 'PROFILE_INVALID' });

    // 11. Media files with .mp4 and .jpeg extensions (exercises line 210 arms)
    const fixture11 = await createMinimalCaptureFixture(path.join(base, 'fix11'), LIMITS_INPUT);
    const origNode11 = fixture11.mediaInspection.nodes.find(n => n.relativePath.endsWith('.jpg') && n.type === 'file');
    const origPath11 = path.join(fixture11.mediaStagingDir, origNode11.relativePath);
    fs.rmSync(origPath11);
    const mp4Path11 = path.join(path.dirname(origPath11), 'clip.mp4');
    const jpegPath11 = path.join(path.dirname(origPath11), 'clip.jpeg');
    const validJpegBytes = Buffer.from('/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAARCAABAAEDASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwDi6KKK+ZP3E//Z', 'base64');
    fs.writeFileSync(mp4Path11, Buffer.from('mp4-data'), { mode: 0o600 });
    fs.writeFileSync(jpegPath11, validJpegBytes, { mode: 0o600 });
    const updatedMediaNodes11 = fixture11.mediaInspection.nodes.filter(n => n.relativePath !== origNode11.relativePath);
    updatedMediaNodes11.push({
      relativePath: path.posix.join(path.posix.dirname(origNode11.relativePath), 'clip.mp4'),
      type: 'file', size: 8, inode: String(fs.statSync(mp4Path11).ino), mtime: fixture11.point.sourceCutoff
    });
    updatedMediaNodes11.push({
      relativePath: path.posix.join(path.posix.dirname(origNode11.relativePath), 'clip.jpeg'),
      type: 'file', size: validJpegBytes.length, inode: String(fs.statSync(jpegPath11).ino), mtime: fixture11.point.sourceCutoff
    });
    const mediaInspection11 = {
      ...fixture11.mediaInspection,
      nodes: updatedMediaNodes11,
      totalBytes: updatedMediaNodes11.filter(n => n.type === 'file').reduce((s, n) => s + n.size, 0),
      fileCount: updatedMediaNodes11.filter(n => n.type === 'file').length
    };
    const prev11 = await runPreviewValidation({
      point: fixture11.point,
      extractedAppDir: fixture11.appStagingDir,
      extractedMediaDir: fixture11.mediaStagingDir,
      destinationRoot: dest,
      limits: fixture11.limits,
      protectedPaths: protectedSet,
      operationContext: op,
      appInspection: fixture11.appInspection,
      mediaInspection: mediaInspection11
    });
    expect(prev11.status).toBe('preview_ready');

    op.cleanup();
  });

  test('validates staging store security, job arguments, and duplicate identities', async () => {
    const base = createSandbox(tempRoots);
    const fixture = await createMinimalCaptureFixture(base, LIMITS_INPUT);
    const dest = privateDirectory(path.join(base, 'staging-dest'));
    const op = createOpContext(base, 'stage-op', fixture.limits);
    const protectedSet = createProtectedSet(base, op.dir, path.join(base, 'jobs'));
    const { factory } = createTestApplyContextFactory(base);

    const preview = await runPreviewValidation({
      point: fixture.point, extractedAppDir: fixture.appStagingDir, extractedMediaDir: fixture.mediaStagingDir,
      destinationRoot: dest, limits: fixture.limits, protectedPaths: protectedSet, operationContext: op,
      appInspection: fixture.appInspection, mediaInspection: fixture.mediaInspection
    });

    const common = {
      point: fixture.point, confirmationHash: preview.confirmationHash,
      extractedAppDir: fixture.appStagingDir, extractedMediaDir: fixture.mediaStagingDir,
      destinationRoot: dest, limits: fixture.limits, protectedPaths: protectedSet,
      operationContext: op, createApplyContext: factory,
      appInspection: fixture.appInspection, mediaInspection: fixture.mediaInspection,
      Database
    };

    // Missing createApplyContext
    await expect(materializeRestoration({ ...common, createApplyContext: null }))
      .rejects.toMatchObject({ code: 'RESTORE_APPLY_CONTEXT_REQUIRED' });

    // Conflicting store arguments
    await expect(materializeRestoration({ ...common, restoreStagingDir: '/a', jobRoot: '/b' }))
      .rejects.toMatchObject({ code: 'RESTORE_JOB_STORE_INVALID' });

    // Staging path is not string
    await expect(materializeRestoration({ ...common, restoreStagingDir: 123 }))
      .rejects.toMatchObject({ code: 'RESTORE_JOB_STORE_INVALID' });

    // Confirmation hash mismatch
    await expect(materializeRestoration({ ...common, restoreStagingDir: path.join(base, 'stores'), confirmationHash: 'wrong' }))
      .rejects.toMatchObject({ code: 'CONFIRMATION_HASH_MISMATCH' });

    // Invalid Job ID
    await expect(materializeRestoration({ ...common, restoreStagingDir: path.join(base, 'stores'), jobId: 'not-a-uuid' }))
      .rejects.toMatchObject({ code: 'RESTORE_JOB_ID_INVALID' });

    // Staging store parent unsafe (symlink)
    const symlinkParent = path.join(base, 'symlink-parent');
    fs.symlinkSync(base, symlinkParent);
    await expect(materializeRestoration({ ...common, restoreStagingDir: path.join(symlinkParent, 'store') }))
      .rejects.toMatchObject({ code: 'RESTORE_JOB_STORE_INVALID' });

    // Staging store contains rogue file
    const rogueStore = privateDirectory(path.join(base, 'rogue-store'));
    fs.writeFileSync(path.join(rogueStore, 'unknown.bin'), 'rogue');
    await expect(materializeRestoration({ ...common, restoreStagingDir: rogueStore }))
      .rejects.toMatchObject({ code: 'RESTORE_JOB_STORE_UNSAFE' });

    // Staging store created brand-new covers mkdir/chmod/fsync
    const freshStore = path.join(base, 'fresh-store-to-create');
    const validJobId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    let stopEarly = true;
    const earlyCheck = phase => {
      if (stopEarly && phase === 'before-category-publish') {
        stopEarly = false;
        throw Object.assign(new Error('early stop'), { code: 'ABORT_ERR' });
      }
    };
    await expect(materializeRestoration({
      ...common, restoreStagingDir: freshStore, jobId: validJobId, check: earlyCheck
    })).rejects.toThrow('early stop');
    expect(fs.existsSync(freshStore)).toBe(true);

    // In-memory job differs from durable record on disk
    await expect(materializeRestoration({
      ...common, restoreStagingDir: freshStore, job: { id: validJobId, sha256: '2'.repeat(64) }
    })).rejects.toMatchObject({ code: 'RESTORE_JOB_IDENTITY_MISMATCH' });

    // Existing upload exists without job record
    const orphanedUploadStore = privateDirectory(path.join(base, 'orphaned-upload-store'));
    const orphanId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    fs.writeFileSync(path.join(orphanedUploadStore, `restore-job-${orphanId}.upload`), 'upload');
    await expect(materializeRestoration({
      ...common, restoreStagingDir: orphanedUploadStore, jobId: orphanId
    })).rejects.toMatchObject({ code: 'RESTORE_JOB_RECORD_INVALID' });

    // Staging store creation failure with non-EEXIST error (line 230)
    const failingMkdirFs = {
      ...fs,
      mkdirSync: (p, opts) => {
        if (typeof p === 'string' && p.endsWith('staging-eacces')) {
          const err = new Error('permission denied');
          err.code = 'EACCES';
          throw err;
        }
        return fs.mkdirSync(p, opts);
      }
    };
    await expect(materializeRestoration({
      ...common, restoreStagingDir: path.join(base, 'staging-eacces'), fsImpl: failingMkdirFs
    })).rejects.toMatchObject({ code: 'EACCES' });

    // Top-level API default arguments when called with no arguments
    await expect(materializeRestoration()).rejects.toMatchObject({ code: 'POINT_INDEX_INVALID' });
    await expect(runPreviewValidation()).rejects.toMatchObject({ code: 'POINT_INDEX_INVALID' });

    // materializeRestoration with unsupported media extension in media inspection (line 209)
    const badMediaNode = { relativePath: 'timelapse/invalid.png', type: 'file', size: 5, inode: '11111', mtime: fixture.point.sourceCutoff };
    const badMediaInspection = {
      ...fixture.mediaInspection,
      nodes: [...fixture.mediaInspection.nodes, badMediaNode],
      totalBytes: fixture.mediaInspection.totalBytes + 5,
      fileCount: fixture.mediaInspection.fileCount + 1
    };
    fs.writeFileSync(path.join(fixture.mediaStagingDir, 'timelapse/invalid.png'), 'bytes', { mode: 0o600 });
    await expect(materializeRestoration({
      ...common, restoreStagingDir: path.join(base, 'store-bad-media'), mediaInspection: badMediaInspection
    })).rejects.toMatchObject({ code: 'MEDIA_FORMAT_UNSUPPORTED' });
    fs.rmSync(path.join(fixture.mediaStagingDir, 'timelapse/invalid.png'), { force: true });

    op.cleanup();
  });
});
