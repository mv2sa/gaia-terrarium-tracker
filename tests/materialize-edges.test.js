'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const Database = require('better-sqlite3');
const {
  materializeRestoration,
  runPreviewValidation
} = require('../lib/backup-recovery/materialize');
const { normalizeRecoveryLimits } = require('../lib/backup-recovery/resources');
const { privateDirectory, createMinimalCaptureFixture } = require('./helpers/backup-recovery-minimal-fixture');
const {
  LIMITS_INPUT,
  createSandbox,
  createProtectedSet,
  createOpContext,
  createTestApplyContextFactory,
  mutateStagedAppFile,
  cleanDirectoryPartials,
  runPreviewHelper,
  makeMaterializeArgs,
  runEdgePreview
} = require('./helpers/backup-recovery-job-faults');
const markerCore = require('../lib/app-data-format-marker-core');
const { writeRestoreJobRecord, readRestoreJobRecord, restoreJobPaths } = require('../lib/restore-jobs');
const { TARGET_LEDGER_FILENAME } = require('../lib/sensor-recovery-paths');

const tempRoots = [];
afterEach(() => tempRoots.splice(0).forEach(r => fs.rmSync(r, { recursive: true, force: true })));

// Multi-stage SQLite schema migrations, DLA recovery, and file-backed restore under instrumented Babel worker load
jest.setTimeout(60000);

describe('restore materialization edge cases and fault injection', () => {
  test('validates keeper continuity wire format and catches corruption', async () => {
    const base = createSandbox(tempRoots);
    const dest = privateDirectory(path.join(base, 'dest'));
    const limits = normalizeRecoveryLimits(LIMITS_INPUT);
    const op = createOpContext(base, 'cont', limits);
    const protectedSet = createProtectedSet(base, op.dir, path.join(base, 'jobs'));
    const { factory } = createTestApplyContextFactory();

    // 1. Malformed continuity JSON (line 693)
    const fix1 = await createMinimalCaptureFixture(path.join(base, 'fix1'), LIMITS_INPUT);
    const corrupt1 = mutateStagedAppFile(fix1, 'keeper-continuity/events.json', Buffer.from('not-json'));
    const prev1 = await runPreviewHelper(fix1, dest, op, protectedSet, {
      point: corrupt1.point, appInspection: corrupt1.appInspection
    });
    await expect(materializeRestoration(makeMaterializeArgs(fix1, dest, prev1, path.join(base, 'store1'), op, protectedSet, factory, {
      point: corrupt1.point, appInspection: corrupt1.appInspection
    }))).rejects.toMatchObject({ code: 'CONTINUITY_INVALID' });

    // 2. Unsupported shape (missing events or wrong version - line 696)
    const fix2 = await createMinimalCaptureFixture(path.join(base, 'fix2'), LIMITS_INPUT);
    const corrupt2 = mutateStagedAppFile(fix2, 'keeper-continuity/events.json', Buffer.from(JSON.stringify({
      format: 'terrarium-tracker-backup', version: 99, archive_scope: 'keeper_continuity', events: []
    })));
    const dest2 = privateDirectory(path.join(base, 'dest2'));
    const prev2 = await runPreviewHelper(fix2, dest2, op, protectedSet, {
      point: corrupt2.point, appInspection: corrupt2.appInspection
    });
    await expect(materializeRestoration(makeMaterializeArgs(fix2, dest2, prev2, path.join(base, 'store2'), op, protectedSet, factory, {
      point: corrupt2.point, appInspection: corrupt2.appInspection
    }))).rejects.toMatchObject({ code: 'CONTINUITY_INVALID' });

    op.cleanup();
  });

  test('enforces output root emptiness, non-canonical staging, and upload integrity', async () => {
    const base = createSandbox(tempRoots);
    const fixture = await createMinimalCaptureFixture(base, LIMITS_INPUT);
    const dest = privateDirectory(path.join(base, 'dest'));
    const limits = normalizeRecoveryLimits(LIMITS_INPUT);
    const op = createOpContext(base, 'roots', limits);
    const protectedSet = createProtectedSet(base, op.dir, path.join(base, 'jobs'));
    const { factory } = createTestApplyContextFactory();
    const preview = await runPreviewHelper(fixture, dest, op, protectedSet);

    const runWith = (store, extra = {}) => materializeRestoration(
      makeMaterializeArgs(fixture, dest, preview, store, op, protectedSet, factory, extra)
    );

    // 1. Non-canonical staging dir
    await expect(runWith(`${base}/./store-non-canonical`)).rejects.toMatchObject({ code: 'RESTORE_JOB_STORE_INVALID' });

    // 2. New destination is not empty (contains pre-existing file)
    fs.writeFileSync(path.join(dest, 'stray.txt'), 'stray');
    await expect(runWith(path.join(base, 'store-roots-1'))).rejects.toMatchObject({ code: 'DESTINATION_NOT_EMPTY' });
    fs.rmSync(path.join(dest, 'stray.txt'));

    // 3. Uncheckpointed category root is not empty on resume
    const storeResumeRoots = privateDirectory(path.join(base, 'store-roots-2'));
    const resumeRootsJobId = 'aaaaaaaa-1111-4ccc-8ddd-eeeeeeeeeeee';
    const resumeRootsPaths = restoreJobPaths(storeResumeRoots, resumeRootsJobId);
    writeRestoreJobRecord(resumeRootsPaths.recordPath, { id: resumeRootsJobId, createdAt: Date.now(), status: 'interrupted' });
    const rogueCategoryDir = path.join(dest, 'resident-profile-authority');
    fs.mkdirSync(rogueCategoryDir, { mode: 0o700 });
    fs.writeFileSync(path.join(rogueCategoryDir, 'stray-profile.json'), '{}');
    await expect(runWith(storeResumeRoots, { jobId: resumeRootsJobId })).rejects.toMatchObject({ code: 'RESTORE_OUTPUT_CONFLICT' });
    fs.rmSync(rogueCategoryDir, { recursive: true, force: true });

    // 4. Existing upload is a symlink or directory
    const storeUpload = privateDirectory(path.join(base, 'store-upload'));
    const uploadJobId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
    const uploadPaths = restoreJobPaths(storeUpload, uploadJobId);
    writeRestoreJobRecord(uploadPaths.recordPath, { id: uploadJobId, createdAt: Date.now(), status: 'uploaded' });
    fs.symlinkSync(dest, uploadPaths.uploadPath);
    await expect(runWith(storeUpload, { jobId: uploadJobId })).rejects.toMatchObject({ code: 'RESTORE_UPLOAD_INVALID' });
    fs.rmSync(uploadPaths.uploadPath);

    // 5. Existing upload is missing when job has sha256
    writeRestoreJobRecord(uploadPaths.recordPath, { id: uploadJobId, createdAt: Date.now(), status: 'uploaded', sha256: 'a'.repeat(64) });
    await expect(runWith(storeUpload, { jobId: uploadJobId })).rejects.toMatchObject({ code: 'RESTORE_UPLOAD_MISSING' });

    // 6. Existing upload checksum mismatch (line 479)
    fs.writeFileSync(uploadPaths.uploadPath, Buffer.from('mismatched-upload-bytes'), { mode: 0o600 });
    await expect(runWith(storeUpload, { jobId: uploadJobId })).rejects.toMatchObject({ code: 'RESTORE_UPLOAD_CHECKSUM_MISMATCH' });
    fs.rmSync(uploadPaths.uploadPath);

    // 7. Existing job manualRecovery.paths differ from destination
    const archiveBytes = Buffer.from('zip-content');
    fs.writeFileSync(uploadPaths.uploadPath, archiveBytes, { mode: 0o600 });
    const archiveSha = crypto.createHash('sha256').update(archiveBytes).digest('hex');
    writeRestoreJobRecord(uploadPaths.recordPath, {
      id: uploadJobId, createdAt: Date.now(), status: 'interrupted', sha256: archiveSha, size: archiveBytes.length,
      manualRecovery: { paths: { notesDir: '/other-dest/notes' } }
    });
    await expect(runWith(storeUpload, { jobId: uploadJobId })).rejects.toMatchObject({ code: 'RESTORE_JOB_IDENTITY_MISMATCH' });

    // 8. Resumed job with unowned directory in destination (line 263)
    const storeRogue = privateDirectory(path.join(base, 'store-rogue'));
    const rogueJobId = '88888888-7777-4666-8555-444444444444';
    const roguePaths = restoreJobPaths(storeRogue, rogueJobId);
    writeRestoreJobRecord(roguePaths.recordPath, { id: rogueJobId, createdAt: Date.now(), status: 'interrupted' });
    fs.mkdirSync(path.join(dest, 'unowned-folder'), { mode: 0o700 });
    await expect(runWith(storeRogue, { jobId: rogueJobId })).rejects.toMatchObject({ code: 'DESTINATION_NOT_EMPTY' });
    fs.rmSync(path.join(dest, 'unowned-folder'), { recursive: true, force: true });

    // 9. Non-empty notes/auth directory on resume
    const destAuth = privateDirectory(path.join(base, 'dest-auth'));
    const prevAuth = await runPreviewHelper(fixture, destAuth, op, protectedSet);
    const storeAuth = privateDirectory(path.join(base, 'store-auth'));
    const authJobId = 'cccccccc-dddd-4eee-8fff-000000000000';
    let stopAtContinuity = true;
    const checkStop = phase => {
      op.check();
      if (stopAtContinuity && phase === 'before-continuity-mutation') {
        stopAtContinuity = false;
        throw Object.assign(new Error('stop at continuity'), { code: 'ABORT_ERR' });
      }
    };
    await expect(materializeRestoration(makeMaterializeArgs(fixture, destAuth, prevAuth, storeAuth, op, protectedSet, factory, {
      jobId: authJobId, check: checkStop
    }))).rejects.toThrow('stop at continuity');

    const authDir = path.join(destAuth, 'notes', 'auth');
    fs.writeFileSync(path.join(authDir, 'stray-token.txt'), 'stray', { mode: 0o600 });
    await expect(materializeRestoration(makeMaterializeArgs(fixture, destAuth, prevAuth, storeAuth, op, protectedSet, factory, {
      jobId: authJobId
    }))).rejects.toMatchObject({ code: 'RESTORE_OUTPUT_CONFLICT' });
    fs.rmSync(path.join(authDir, 'stray-token.txt'));

    // 10. Output root identity changed on resume
    const jobPathsAuth = restoreJobPaths(storeAuth, authJobId);
    const recAuth = readRestoreJobRecord(jobPathsAuth.recordPath);
    recAuth.manualRecovery.rootIdentity.notes.ino = '999999999';
    writeRestoreJobRecord(jobPathsAuth.recordPath, recAuth);
    await expect(materializeRestoration(makeMaterializeArgs(fixture, destAuth, prevAuth, storeAuth, op, protectedSet, factory, {
      jobId: authJobId
    }))).rejects.toMatchObject({ code: 'RESTORE_ROOT_IDENTITY_MISMATCH' });

    op.cleanup();
  });

  test('exercises category copy checkpoint recovery, partials, and reservations', async () => {
    const base = createSandbox(tempRoots);
    const fixture = await createMinimalCaptureFixture(base, LIMITS_INPUT);
    const dest = privateDirectory(path.join(base, 'dest-cp'));
    const limits = normalizeRecoveryLimits(LIMITS_INPUT);
    const op = createOpContext(base, 'cp', limits);
    const protectedSet = createProtectedSet(base, op.dir, path.join(base, 'jobs'));
    const { factory } = createTestApplyContextFactory();
    const store = privateDirectory(path.join(base, 'store-cp'));
    const jobId = '11111111-2222-4333-8444-555555555555';
    const preview = await runPreviewHelper(fixture, dest, op, protectedSet);

    // Run first restore up to resident-profile publish failure to get valid interrupted state
    let stopAtProfile = true;
    const checkStop = phase => {
      op.check();
      if (stopAtProfile && phase === 'before-category-publish') {
        stopAtProfile = false;
        throw Object.assign(new Error('stop at profile publish'), { code: 'ABORT_ERR' });
      }
    };

    await expect(materializeRestoration(makeMaterializeArgs(fixture, dest, preview, store, op, protectedSet, factory, {
      jobId, check: checkStop
    }))).rejects.toThrow('stop at profile publish');

    const jobPaths = restoreJobPaths(store, jobId);
    const jobRecord = readRestoreJobRecord(jobPaths.recordPath);
    expect(jobRecord.status).toBe('interrupted');

    // 1. Partial file exists without valid recorded progress -> RESTORE_PARTIAL_UNSAFE
    const profileNode = fixture.appInspection.nodes.find(n => n.relativePath.startsWith('resident-profile-authority/') && n.type === 'file');
    const profileRelative = profileNode.relativePath.slice('resident-profile-authority/'.length);
    const targetPath = path.join(dest, 'resident-profile-authority', profileRelative);
    const partialName = `.${path.basename(targetPath)}.${jobId}.partial`;
    const partialPath = path.join(path.dirname(targetPath), partialName);
    fs.writeFileSync(partialPath, 'partial', { mode: 0o600 });

    jobRecord.categoryCopyInProgress = null;
    writeRestoreJobRecord(jobPaths.recordPath, jobRecord);

    const runResume = () => materializeRestoration(makeMaterializeArgs(fixture, dest, preview, store, op, protectedSet, factory, { jobId }));

    await expect(runResume()).rejects.toMatchObject({ code: 'RESTORE_PARTIAL_UNSAFE' });

    // 2. Partial exists with matching record but unsafe mode (0o644) -> RESTORE_PARTIAL_UNSAFE
    const sourceBytes = fs.readFileSync(path.join(fixture.appStagingDir, profileNode.relativePath));
    const sourceHash = crypto.createHash('sha256').update(sourceBytes).digest('hex');
    jobRecord.categoryCopyInProgress = {
      key: `profile:${profileRelative}`,
      tempRelativePath: [...profileRelative.split('/').slice(0, -1), partialName].join('/'),
      size: sourceBytes.length,
      sha256: sourceHash
    };
    writeRestoreJobRecord(jobPaths.recordPath, jobRecord);
    fs.chmodSync(partialPath, 0o644);
    await expect(runResume()).rejects.toMatchObject({ code: 'RESTORE_PARTIAL_UNSAFE' });

    // 3. Partial exists with matching record and valid mode 0o600 -> successfully cleaned up
    fs.chmodSync(partialPath, 0o600);

    // Resume unlinks partial (lines 394-397) and checkpoints profile; interrupt on second publish
    let publishCount = 0;
    const checkSecond = phase => {
      op.check();
      if (phase === 'before-category-publish') {
        publishCount++;
        if (publishCount === 2) {
          throw Object.assign(new Error('stop at second publish'), { code: 'ABORT_ERR' });
        }
      }
    };
    await expect(materializeRestoration(makeMaterializeArgs(fixture, dest, preview, store, op, protectedSet, factory, {
      jobId, check: checkSecond
    }))).rejects.toThrow('stop at second publish');

    // 4. Target already exists with matching checkpoint on disk -> skips copy (lines 353, 375-376)
    const recCheckpoint = readRestoreJobRecord(jobPaths.recordPath);
    expect(recCheckpoint.categoryFileCheckpoints?.[`profile:${profileRelative}`]).toBeDefined();
    fs.writeFileSync(targetPath, sourceBytes, { mode: 0o600 });
    let stopTimelapse = true;
    const checkTimelapse = phase => {
      op.check();
      if (stopTimelapse && phase === 'before-category-publish') {
        stopTimelapse = false;
        throw Object.assign(new Error('stop at timelapse'), { code: 'ABORT_ERR' });
      }
    };
    await expect(materializeRestoration(makeMaterializeArgs(fixture, dest, preview, store, op, protectedSet, factory, {
      jobId, check: checkTimelapse
    }))).rejects.toThrow('stop at timelapse');

    // 5. Target exists with diverged checkpoint -> RESTORE_CHECKPOINT_INVALID
    fs.writeFileSync(targetPath, 'divergent-disk-bytes');
    await expect(runResume()).rejects.toMatchObject({ code: 'RESTORE_CHECKPOINT_INVALID' });

    // 6. Target already exists on disk without checkpoint and without progress -> RESTORE_OUTPUT_CONFLICT
    recCheckpoint.categoryFileCheckpoints = null;
    recCheckpoint.categoryCopyInProgress = null;
    writeRestoreJobRecord(jobPaths.recordPath, recCheckpoint);
    fs.writeFileSync(targetPath, sourceBytes, { mode: 0o600 });
    await expect(runResume()).rejects.toMatchObject({ code: 'RESTORE_OUTPUT_CONFLICT' });

    // 7. Target exists on disk with progress matching but content diverged -> RESTORE_CHECKPOINT_INVALID
    recCheckpoint.categoryCopyInProgress = {
      key: `profile:${profileRelative}`,
      size: sourceBytes.length,
      sha256: sourceHash
    };
    writeRestoreJobRecord(jobPaths.recordPath, recCheckpoint);
    fs.writeFileSync(targetPath, 'divergent-disk-bytes');
    await expect(runResume()).rejects.toMatchObject({ code: 'RESTORE_CHECKPOINT_INVALID' });

    // 8. Target exists with progress matching and disk content matching -> recovers checkpoint (lines 381-383)
    cleanDirectoryPartials(path.join(dest, 'timelapse'));
    fs.writeFileSync(targetPath, sourceBytes, { mode: 0o600 });
    const recoveredResume = await runResume();
    expect(recoveredResume.job.status).toBe('applied');

    // 9. Output copy reservation failure augments error message
    const q = await runEdgePreview(fixture, base, 'quota', limits);
    let reserveCount = 0;
    const origReserve = q.op.reserveTempBytes;
    q.op.reserveTempBytes = b => {
      reserveCount++;
      if (reserveCount >= 4) throw new Error('Quota exceeded in test');
      return origReserve(b);
    };
    await expect(materializeRestoration(makeMaterializeArgs(fixture, q.dest, q.prev, q.store, q.op, q.prot, factory)))
      .rejects.toThrow(/Quota exceeded in test \(category=profile fileBytes=/);
    q.op.cleanup();

    op.cleanup();
  });

  async function setupEdgeEnv() {
    const base = createSandbox(tempRoots);
    const fixture = await createMinimalCaptureFixture(base, LIMITS_INPUT);
    return { base, fixture, limits: normalizeRecoveryLimits(LIMITS_INPUT), factory: createTestApplyContextFactory().factory };
  }

  test('collaborator outcome 1: abort signal triggered in apply pipeline', async () => {
    const { base, fixture, limits, factory } = await setupEdgeEnv();
    const a = await runEdgePreview(fixture, base, 'pipe-abort', limits);
    const controller = new AbortController();
    controller.abort();
    await expect(materializeRestoration(makeMaterializeArgs(fixture, a.dest, a.prev, a.store, a.op, a.prot, factory, { signal: controller.signal })))
      .rejects.toMatchObject({ code: 'RESTORE_APPLY_INCOMPLETE' });
    a.op.cleanup();
  });

  test('collaborator outcome 2: marker binding mismatch when marker differs from current job', async () => {
    const { base, fixture, limits, factory } = await setupEdgeEnv();
    const m = await runEdgePreview(fixture, base, 'pipe-marker', limits);
    const markerJobId = '22222222-3333-4444-8555-666666666666';
    const stateDir = path.join(m.dest, 'evergreen-installation-state');
    const injectMarkerCheck = phase => {
      m.op.check();
      if (phase === 'before-category-publish') {
        if (!fs.existsSync(stateDir)) fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
        try {
          markerCore.initializeRestoreMarker({
            stateDir, restoreOperationId: '99999999-9999-4999-8999-999999999999', pointBinding: '9'.repeat(64),
            restoreInstant: new Date().toISOString(), fsImpl: fs
          });
        } catch (_) {}
      }
    };
    await expect(materializeRestoration(makeMaterializeArgs(fixture, m.dest, m.prev, m.store, m.op, m.prot, factory, {
      jobId: markerJobId, check: injectMarkerCheck
    }))).rejects.toMatchObject({ code: 'MARKER_BINDING_MISMATCH' });
    m.op.cleanup();
  });

  test('collaborator outcome 3: persistJobSafely catches write error and returns AggregateError', async () => {
    const { base, fixture, limits, factory } = await setupEdgeEnv();
    const p = await runEdgePreview(fixture, base, 'pipe-pjs', limits);
    const checkPjs = phase => {
      p.op.check();
      if (phase === 'before-category-publish') {
        fs.chmodSync(p.store, 0o500);
        throw new Error('simulated interrupt for pjs');
      }
    };
    let caughtPjs = null;
    try { await materializeRestoration(makeMaterializeArgs(fixture, p.dest, p.prev, p.store, p.op, p.prot, factory, { check: checkPjs })); }
    catch (err) { caughtPjs = err; }
    finally { try { fs.chmodSync(p.store, 0o700); } catch (_) {} }
    expect(caughtPjs).toBeInstanceOf(AggregateError);
    expect(caughtPjs.message).toBe('Restore failed and durable cleanup also failed.');
    expect(caughtPjs.cleanupErrors.length).toBeGreaterThan(0);
    p.op.cleanup();
  });

  test('collaborator outcome 4: archive creation failure in copyInputToOwnedArchive releases reservation', async () => {
    const { base, fixture, limits, factory } = await setupEdgeEnv();
    const zf = await runEdgePreview(fixture, base, 'pipe-zipfail', limits);
    const checkZipChunk = phase => {
      zf.op.check();
      if (phase === 'zip-chunk') throw new Error('simulated zip fail');
    };
    await expect(materializeRestoration(makeMaterializeArgs(fixture, zf.dest, zf.prev, zf.store, zf.op, zf.prot, factory, { check: checkZipChunk })))
      .rejects.toThrow('simulated zip fail');
    zf.op.cleanup();
  });

  test('collaborator outcome 5: restore lock release failure on success (lines 422, 679-681)', async () => {
    const { base, fixture, limits, factory } = await setupEdgeEnv();
    const lr = await runEdgePreview(fixture, base, 'pipe-lockrel', limits);
    const checkLockRel = phase => {
      lr.op.check();
      if (phase === 'before-category-publish') {
        const lp = path.join(lr.store, 'restore.lock');
        if (fs.existsSync(lp)) fs.rmSync(lp);
      }
    };
    await expect(materializeRestoration(makeMaterializeArgs(fixture, lr.dest, lr.prev, lr.store, lr.op, lr.prot, factory, { check: checkLockRel })))
      .rejects.toMatchObject({ code: 'RESTORE_LOCK_RELEASE_FAILED' });
    lr.op.cleanup();
  });

  test('collaborator outcome 6: persistJobSafely catches error and returns error object (line 254)', async () => {
    const { base, fixture, limits, factory } = await setupEdgeEnv();
    const p2 = await runEdgePreview(fixture, base, 'pjs2', limits);
    let persistSafelyResult = null;
    const customApplyFactory = async (args) => {
      const genuine = await factory(args);
      fs.chmodSync(p2.store, 0o500);
      try { persistSafelyResult = args.persistJobSafely({ status: 'interrupted' }); }
      finally { fs.chmodSync(p2.store, 0o700); }
      return genuine;
    };
    await materializeRestoration(makeMaterializeArgs(fixture, p2.dest, p2.prev, p2.store, p2.op, p2.prot, customApplyFactory));
    expect(Boolean(persistSafelyResult && persistSafelyResult.message)).toBe(true);
    p2.op.cleanup();
  });

  test('collaborator outcome 7: writeRestoreJobFilesForApply returns incomplete without body.code (branch 141 arm 1)', async () => {
    const { base, fixture, limits, factory } = await setupEdgeEnv();
    const nc = await runEdgePreview(fixture, base, 'nocode', limits);
    const factoryNoCode = async (args) => {
      const genuine = await factory(args);
      const origFinalize = genuine.context.restoreApplyEngine.finalizeRestoreLifecycle;
      genuine.context.restoreApplyEngine.finalizeRestoreLifecycle = async (...a) => {
        const res = await origFinalize(...a);
        args.job.dlaPublished = false;
        return res;
      };
      return genuine;
    };
    await expect(materializeRestoration(makeMaterializeArgs(fixture, nc.dest, nc.prev, nc.store, nc.op, nc.prot, factoryNoCode)))
      .rejects.toMatchObject({ code: 'RESTORE_APPLY_INCOMPLETE' });
    nc.op.cleanup();
  });

  test('collaborator outcome 8: marker mismatch where restore_point_binding differs (branch 150 arm 2)', async () => {
    const { base, fixture, limits, factory } = await setupEdgeEnv();
    const ms = await runEdgePreview(fixture, base, 'markersha', limits);
    const markerShaJobId = '55555555-4444-4333-8222-111111111111';
    const stateDirSha = path.join(ms.dest, 'evergreen-installation-state');
    const injectWrongShaCheck = phase => {
      ms.op.check();
      if (phase === 'before-category-publish') {
        if (!fs.existsSync(stateDirSha)) fs.mkdirSync(stateDirSha, { recursive: true, mode: 0o700 });
        try {
          markerCore.initializeRestoreMarker({
            stateDir: stateDirSha, restoreOperationId: markerShaJobId, pointBinding: '8'.repeat(64),
            restoreInstant: new Date().toISOString(), fsImpl: fs
          });
        } catch (_) {}
      }
    };
    await expect(materializeRestoration(makeMaterializeArgs(fixture, ms.dest, ms.prev, ms.store, ms.op, ms.prot, factory, {
      jobId: markerShaJobId, check: injectWrongShaCheck
    }))).rejects.toMatchObject({ code: 'MARKER_BINDING_MISMATCH' });
    ms.op.cleanup();
  });

  test('collaborator outcome 9: continuity apply returns no completion result (line 597)', async () => {
    const { base, fixture, limits, factory } = await setupEdgeEnv();
    const nr = await runEdgePreview(fixture, base, 'nores', limits);
    const factoryNoRes = async (args) => {
      const genuine = await factory(args);
      Object.defineProperty(args.job, 'result', { get: () => null, set: () => {}, configurable: true });
      return genuine;
    };
    await expect(materializeRestoration(makeMaterializeArgs(fixture, nr.dest, nr.prev, nr.store, nr.op, nr.prot, factoryNoRes)))
      .rejects.toMatchObject({ code: 'RESTORE_CONTINUITY_INCOMPLETE' });
    nr.op.cleanup();
  });

  test('collaborator outcome 10: incomplete category checkpoints before finalize (line 629)', async () => {
    const { base, fixture, limits, factory } = await setupEdgeEnv();
    const ic = await runEdgePreview(fixture, base, 'incomp', limits);
    const factoryIncomplete = async (args) => {
      const genuine = await factory(args);
      let realCheckpoints = args.job.categoryCheckpoints;
      let access = 0;
      Object.defineProperty(args.job, 'categoryCheckpoints', {
        get: () => {
          access++;
          if (access >= 10) return { ...realCheckpoints, timelapse: { phase: 'pending' } };
          return realCheckpoints;
        },
        set: v => { realCheckpoints = v; },
        configurable: true
      });
      return genuine;
    };
    await expect(materializeRestoration(makeMaterializeArgs(fixture, ic.dest, ic.prev, ic.store, ic.op, ic.prot, factoryIncomplete)))
      .rejects.toMatchObject({ code: 'RESTORE_APPLY_INCOMPLETE' });
    ic.op.cleanup();
  });

  test('collaborator outcome 11: non-object string error thrown (line 413 asErrorRecord defaults)', async () => {
    const { base, fixture, limits, factory } = await setupEdgeEnv();
    const str = await runEdgePreview(fixture, base, 'str', limits);
    const checkStr = phase => {
      str.op.check();
      if (phase === 'before-category-publish') throw 'plain string failure';
    };
    await expect(materializeRestoration(makeMaterializeArgs(fixture, str.dest, str.prev, str.store, str.op, str.prot, factory, { check: checkStr })))
      .rejects.toBe('plain string failure');
    str.op.cleanup();
  });

  test('collaborator outcome 12: error after completionVerified = true (branch 153 arm 1)', async () => {
    const { base, fixture, limits, factory } = await setupEdgeEnv();
    const comp = await runEdgePreview(fixture, base, 'comp', limits);
    let throwAfterReadCompleted = false;
    let realRecovery = null;
    const factoryComp = async (args) => {
      const genuine = await factory(args);
      Object.defineProperty(args.job, 'manualRecovery', {
        get: () => {
          if (throwAfterReadCompleted) throw new Error('throw after completionVerified');
          return realRecovery;
        },
        set: v => { realRecovery = v; },
        configurable: true
      });
      return genuine;
    };
    const fsComp = {
      ...fs,
      openSync: (...args) => {
        const fd = fs.openSync(...args);
        if (typeof args[0] === 'string' && args[0].endsWith('dla.sqlite') && realRecovery) {
          throwAfterReadCompleted = true;
        }
        return fd;
      }
    };
    await expect(materializeRestoration(makeMaterializeArgs(fixture, comp.dest, comp.prev, comp.store, comp.op, comp.prot, factoryComp, { fsImpl: fsComp })))
      .rejects.toThrow('throw after completionVerified');
    comp.op.cleanup();
  });

  test('collaborator outcome 13: copyInputToOwnedArchive when archivePath exists on rejection (branch 84 arm 1)', async () => {
    const { base, fixture, limits, factory } = await setupEdgeEnv();
    const ze = await runEdgePreview(fixture, base, 'zipex', limits);
    const zipExJobId = '77777777-6666-4555-8444-333333333333';
    const checkZipEx = phase => {
      ze.op.check();
      if (phase === 'zip-chunk') {
        const up = restoreJobPaths(ze.store, zipExJobId).uploadPath;
        if (!fs.existsSync(up)) fs.writeFileSync(up, 'dummy-partial');
        throw new Error('zip build failed with archive present');
      }
    };
    await expect(materializeRestoration(makeMaterializeArgs(fixture, ze.dest, ze.prev, ze.store, ze.op, ze.prot, factory, { jobId: zipExJobId, check: checkZipEx })))
      .rejects.toThrow('zip build failed with archive present');
    const upEx = restoreJobPaths(ze.store, zipExJobId).uploadPath;
    if (fs.existsSync(upEx)) fs.rmSync(upEx);
    ze.op.cleanup();
  });

  test('collaborator outcome 14: non-object null error thrown (line 413 asErrorRecord defaults)', async () => {
    const { base, fixture, limits, factory } = await setupEdgeEnv();
    const ne = await runEdgePreview(fixture, base, 'nullerr', limits);
    const checkNullErr = phase => {
      ne.op.check();
      if (phase === 'before-category-publish') throw null;
    };
    await expect(materializeRestoration(makeMaterializeArgs(fixture, ne.dest, ne.prev, ne.store, ne.op, ne.prot, factory, { check: checkNullErr })))
      .rejects.toBeNull();
    ne.op.cleanup();
  });

  test('collaborator outcome 15: resume with dlaPublished = true, timelapse complete, and matching marker (covers branches 146, 150 arm 1)', async () => {
    const { base, fixture, limits, factory } = await setupEdgeEnv();
    const r3 = await runEdgePreview(fixture, base, 'res3', limits);
    const r3JobId = '99999999-aaaa-4bbb-8ccc-dddddddddddd';
    let pubCount = 0;
    const checkStopPub = phase => {
      r3.op.check();
      if (phase === 'before-category-publish') {
        pubCount++;
        if (pubCount === 2) throw Object.assign(new Error('stop at 2nd publish'), { code: 'ABORT_ERR' });
      }
    };
    await expect(materializeRestoration(makeMaterializeArgs(fixture, r3.dest, r3.prev, r3.store, r3.op, r3.prot, factory, { jobId: r3JobId, check: checkStopPub })))
      .rejects.toThrow('stop at 2nd publish');

    const r3Paths = restoreJobPaths(r3.store, r3JobId);
    const r3Rec = readRestoreJobRecord(r3Paths.recordPath);
    markerCore.initializeRestoreMarker({
      stateDir: path.join(r3.dest, 'evergreen-installation-state'), restoreOperationId: r3JobId,
      pointBinding: r3Rec.sha256, restoreInstant: new Date().toISOString(), fsImpl: fs
    });
    cleanDirectoryPartials(path.join(r3.dest, 'timelapse'));
    r3Rec.categoryCheckpoints.timelapse = { phase: 'complete', completedAt: Date.now() };
    writeRestoreJobRecord(r3Paths.recordPath, r3Rec);
    const r3Resumed = await materializeRestoration(makeMaterializeArgs(fixture, r3.dest, r3.prev, r3.store, r3.op, r3.prot, factory, { jobId: r3JobId }));
    expect(r3Resumed.job.status).toBe('applied');
    r3.op.cleanup();
  });

  test('collaborator outcome 16: resume with dlaPublished = true and notes pending (branch 138 arm 1)', async () => {
    const { base, fixture, limits, factory } = await setupEdgeEnv();
    const dres = await runEdgePreview(fixture, base, 'dres', limits);
    const dresJobId = '77777777-1111-4222-8333-444444444444';
    const firstFactory = async (args) => {
      const genuine = await factory(args);
      const origMark = genuine.context.restoreApplyEngine.markRestorePublicationCompleted;
      genuine.context.restoreApplyEngine.markRestorePublicationCompleted = (...a) => {
        const res = origMark(...a);
        throw Object.assign(new Error('interrupt right after DLA published'), { code: 'ABORT_ERR' });
      };
      return genuine;
    };
    await expect(materializeRestoration(makeMaterializeArgs(fixture, dres.dest, dres.prev, dres.store, dres.op, dres.prot, firstFactory, { jobId: dresJobId })))
      .rejects.toMatchObject({ code: 'RESTORE_APPLY_INCOMPLETE' });

    await expect(materializeRestoration(makeMaterializeArgs(fixture, dres.dest, dres.prev, dres.store, dres.op, dres.prot, factory, { jobId: dresJobId })))
      .rejects.toMatchObject({ code: 'RESTORE_APPLY_INCOMPLETE' });
    dres.op.cleanup();
  });

  test('validates evidence tampering, DLA failure, output closures, and archive cleanup', async () => {
    const base = createSandbox(tempRoots);
    const fixture = await createMinimalCaptureFixture(base, LIMITS_INPUT);
    const limits = normalizeRecoveryLimits(LIMITS_INPUT);
    const { factory } = createTestApplyContextFactory();

    // 1. Evidence tampering on resume: interrupt first to get evidence files written
    const tm = await runEdgePreview(fixture, base, 'tamper', limits);
    const tmJobId = '33333333-4444-4555-8666-777777777777';
    let stopAtContinuity = true;
    const checkStop = phase => {
      tm.op.check();
      if (stopAtContinuity && phase === 'before-continuity-mutation') {
        stopAtContinuity = false;
        throw Object.assign(new Error('stop at continuity'), { code: 'ABORT_ERR' });
      }
    };
    await expect(materializeRestoration(makeMaterializeArgs(fixture, tm.dest, tm.prev, tm.store, tm.op, tm.prot, factory, {
      jobId: tmJobId, check: checkStop
    }))).rejects.toThrow('stop at continuity');

    const evidenceFile = path.join(tm.dest, 'evergreen-installation-state', 'recovery-evidence', 'backup-manifest.json');
    fs.writeFileSync(evidenceFile, 'tampered-evidence-bytes', { mode: 0o600 });
    await expect(materializeRestoration(makeMaterializeArgs(fixture, tm.dest, tm.prev, tm.store, tm.op, tm.prot, factory, {
      jobId: tmJobId
    }))).rejects.toMatchObject({ code: 'RESTORE_EVIDENCE_MISMATCH' });
    tm.op.cleanup();

    // 2. Output closure: rogue entry in installation-state
    const cl = await runEdgePreview(fixture, base, 'closure', limits);
    const addRogueStateCheck = phase => {
      cl.op.check();
      if (phase === 'before-category-publish') {
        fs.writeFileSync(path.join(cl.dest, 'evergreen-installation-state', 'rogue.json'), '{}', { mode: 0o600 });
      }
    };
    await expect(materializeRestoration(makeMaterializeArgs(fixture, cl.dest, cl.prev, cl.store, cl.op, cl.prot, factory, {
      check: addRogueStateCheck
    }))).rejects.toMatchObject({ code: 'RESTORE_OUTPUT_CLOSURE_MISMATCH' });
    cl.op.cleanup();

    // 3. Sensor-history contains unowned recovery entry on ensureOutputRoots (resumed job)
    const hi = await runEdgePreview(fixture, base, 'history', limits);
    const resumeHistoryJobId = 'bbbbbbbb-2222-4ccc-8ddd-eeeeeeeeeeee';
    const resumeHistoryPaths = restoreJobPaths(hi.store, resumeHistoryJobId);
    writeRestoreJobRecord(resumeHistoryPaths.recordPath, { id: resumeHistoryJobId, createdAt: Date.now(), status: 'interrupted' });
    const rogueHistoryDir = path.join(hi.dest, 'sensor-history');
    fs.mkdirSync(rogueHistoryDir, { recursive: true, mode: 0o700 });
    fs.mkdirSync(path.join(rogueHistoryDir, 'unowned-recovery-entry'), { mode: 0o700 });
    await expect(materializeRestoration(makeMaterializeArgs(fixture, hi.dest, hi.prev, hi.store, hi.op, hi.prot, factory, {
      jobId: resumeHistoryJobId
    }))).rejects.toMatchObject({ code: 'RESTORE_OUTPUT_CONFLICT' });
    hi.op.cleanup();

    // 4. Output closure: sensor-history contains extra entry at closure verification
    const ch = await runEdgePreview(fixture, base, 'cl-hist', limits);
    const addRogueHistoryCheck = phase => {
      ch.op.check();
      if (phase === 'before-category-publish') {
        fs.mkdirSync(path.join(ch.dest, 'sensor-history', 'extra-rogue'), { recursive: true, mode: 0o700 });
      }
    };
    await expect(materializeRestoration(makeMaterializeArgs(fixture, ch.dest, ch.prev, ch.store, ch.op, ch.prot, factory, {
      check: addRogueHistoryCheck
    }))).rejects.toMatchObject({ code: 'RESTORE_OUTPUT_CLOSURE_MISMATCH' });
    ch.op.cleanup();

    // 5. Output closure: recovery-evidence contains rogue entry
    const ce = await runEdgePreview(fixture, base, 'cl-ev', limits);
    const addRogueEvCheck = phase => {
      ce.op.check();
      if (phase === 'before-category-publish') {
        fs.writeFileSync(path.join(ce.dest, 'evergreen-installation-state', 'recovery-evidence', 'rogue.json'), '{}', { mode: 0o600 });
      }
    };
    await expect(materializeRestoration(makeMaterializeArgs(fixture, ce.dest, ce.prev, ce.store, ce.op, ce.prot, factory, {
      check: addRogueEvCheck
    }))).rejects.toMatchObject({ code: 'RESTORE_OUTPUT_CLOSURE_MISMATCH' });
    ce.op.cleanup();

    // 6. Managed DLA ledger inspection failure (RESTORE_DLA_RESULT_INVALID - line 656)
    const dl = await runEdgePreview(fixture, base, 'dla-inacc', limits);
    let ledgerLstats = 0;
    const fsDlaInaccessible = {
      ...fs,
      lstatSync: (target, opts) => {
        if (typeof target === 'string' && target.endsWith(TARGET_LEDGER_FILENAME)) {
          ledgerLstats++;
          if (ledgerLstats === 34) {
            const err = new Error('permission denied');
            err.code = 'EACCES';
            throw err;
          }
        }
        return fs.lstatSync(target, opts);
      }
    };
    await expect(materializeRestoration(makeMaterializeArgs(fixture, dl.dest, dl.prev, dl.store, dl.op, dl.prot, factory, {
      fsImpl: fsDlaInaccessible
    }))).rejects.toMatchObject({ code: 'RESTORE_DLA_RESULT_INVALID' });
    dl.op.cleanup();

    // 7. Preview failure while zip exists does not release non-existent zip (branch 163 arm 1)
    const pf = await runEdgePreview(fixture, base, 'prevfail', limits);
    fs.writeFileSync(path.join(pf.op.dir, 'preview-notes'), 'blocking-file', { mode: 0o400 });
    await expect(runPreviewValidation({
      point: fixture.point, extractedAppDir: fixture.appStagingDir, extractedMediaDir: fixture.mediaStagingDir,
      destinationRoot: pf.dest, limits, protectedPaths: pf.prot, operationContext: pf.op,
      appInspection: fixture.appInspection, mediaInspection: fixture.mediaInspection
    })).rejects.toBeDefined();
    pf.op.cleanup();

    // 8. Preview failure before zip exists releases zip reservation (Stmt 549 & branch 163 arm 0)
    const pz = await runEdgePreview(fixture, base, 'prev-zip-rel', limits);
    const checkZipFailInPreview = phase => {
      pz.op.check();
      if (phase === 'zip-chunk') throw new Error('fail during portable zip build in preview');
    };
    await expect(runPreviewValidation({
      point: fixture.point, extractedAppDir: fixture.appStagingDir, extractedMediaDir: fixture.mediaStagingDir,
      destinationRoot: pz.dest, limits, protectedPaths: pz.prot, operationContext: pz.op,
      appInspection: fixture.appInspection, mediaInspection: fixture.mediaInspection,
      check: checkZipFailInPreview
    })).rejects.toThrow('fail during portable zip build in preview');
    pz.op.cleanup();

    // 9. removeArchiveFile unsafe mode (RESTORE_ARCHIVE_UNSAFE)
    const ru = await runEdgePreview(fixture, base, 'rem-unsafe', limits);
    let previewZipLstat = 0;
    const fsUnsafeZip = {
      ...fs,
      lstatSync: (target, opts) => {
        const real = fs.lstatSync(target, opts);
        if (typeof target === 'string' && target.endsWith('restore-preview.zip')) {
          previewZipLstat++;
          if (previewZipLstat === 1) {
            return new Proxy(real, {
              get(t, prop) {
                if (prop === 'mode') return 0o100644n;
                const val = Reflect.get(t, prop);
                return typeof val === 'function' ? val.bind(t) : val;
              }
            });
          }
        }
        return real;
      }
    };
    await expect(runPreviewHelper(fixture, ru.dest, ru.op, ru.prot, { fsImpl: fsUnsafeZip }))
      .rejects.toMatchObject({ code: 'RESTORE_ARCHIVE_UNSAFE' });
    ru.op.cleanup();

    // 10. removeArchiveFile changed before cleanup (RESTORE_ARCHIVE_CHANGED)
    const rc = await runEdgePreview(fixture, base, 'rem-chg', limits);
    let previewZipLstats2 = 0;
    const fsChgZip = {
      ...fs,
      lstatSync: (target, opts) => {
        const real = fs.lstatSync(target, opts);
        if (typeof target === 'string' && target.endsWith('restore-preview.zip')) {
          previewZipLstats2++;
          if (previewZipLstats2 === 4) {
            return new Proxy(real, {
              get(t, prop) {
                if (prop === 'ino') return 999999999n;
                const val = Reflect.get(t, prop);
                return typeof val === 'function' ? val.bind(t) : val;
              }
            });
          }
        }
        return real;
      }
    };
    await expect(runPreviewHelper(fixture, rc.dest, rc.op, rc.prot, { fsImpl: fsChgZip }))
      .rejects.toMatchObject({ code: 'RESTORE_ARCHIVE_CHANGED' });
    rc.op.cleanup();
  });
});
