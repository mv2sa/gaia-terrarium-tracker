'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const Database = require('better-sqlite3');

const { makeServerFixtureRoot, stopServer } = require('../../../tests/helpers/gaia-http-process');
const {
  createRestoreJobUploadMiddleware,
  restoreJobPaths,
  restoreLockPath,
  readRestoreLock
} = require('../../../lib/restore-jobs');
const { openEncryptedRestoreDataset } = require('../../../lib/restore-encrypted-dataset');
const { createBackupArchiveToFile } = require('../../../lib/backup-export');
const { WIRE_FORMAT } = require('../../../lib/keeper-continuity-schema');
const { ENCRYPTION_MODE } = require('../../../lib/backup-encrypted-zip');
const { readBackupManifest, fileTargetPath } = require('../../../lib/restore-preview');
const { createZipBuffer, readZipEntryBuffer } = require('../../../lib/archive-helper');
const { restoreDla } = require('../../../lib/sensor-authority-dla');
const { createBackupSchedulerService } = require('../../../lib/services/backup-scheduler');
const { createBackupDestinationConfig } = require('../../../lib/backup-destination-config');
const {
  sha256Hex,
  setupFreshOwner,
  loginOwner,
  uploadRestoreArchive,
  previewRestoreJob,
  applyRestoreJob,
  abortRestoreJob
} = require('../bw-c18-clean-host-drills/http-client');
const {
  reserveUnreachablePiUrl,
  createNativeDataEnvironment,
  populateSourceInstallation
} = require('../bw-c18-clean-host-drills/source-fixture');
const { snapshotDirectoryHashes, verifyRestoredInstallation } = require('../bw-c18-clean-host-drills/verify-restored');
const {
  bootGaiaServer,
  snapshotCleanHostState,
  buildRecoveryConfirmation,
  exportFromPopulatedSource
} = require('../bw-c18-clean-host-drills/runner');
const {
  REPO_ROOT,
  privateDir,
  privateFile,
  crashServer,
  buildLocalDestinationRegistry,
  runRawCameraCli,
  assertRedacted,
  mountRealBackupRouter,
  createSnapshotProviderForEnv,
  seedValidC13CameraFrame,
  buildCrashSyncEnv,
  waitForSyncSignal
} = require('./shared');

async function runRealServerCrashAndResumeRestoreDrill({ encrypted = false, terrariums = {}, onStage = null } = {}) {
  const root = makeServerFixtureRoot(encrypted ? 'bw-c19b-enc-' : 'bw-c19b-plain-');
  const sourceRoot = path.join(root, 'source');
  const deliveryRoot = path.join(root, 'delivery');
  const handoffRoot = privateDir(path.join(root, 'handoff'));
  const cleanRoot = path.join(root, 'clean-host');
  const sourceOwner = { username: 'C19bSrc', email: 'c19b-src@bw-c19.test', password: 'c19b-src-owner-password-19!' };
  const cleanOwner = { username: 'C19bClean', email: 'c19b-clean@bw-c19.test', password: 'c19b-clean-owner-password-19!' };
  const state = { sourceServer: null, cleanServer: null, restartedServer: null, postResumeServer: null, recoveryBytes: null };

  try {
    const unreachablePiUrl = await reserveUnreachablePiUrl();
    const exported = await exportFromPopulatedSource({
      encrypted, root, sourceRoot, deliveryRoot, handoffRoot, unreachablePiUrl, terrariums, sourceOwner, onStage, state
    });

    const cleanEnv = createNativeDataEnvironment(cleanRoot, {
      PI_API_URL: unreachablePiUrl,
      SENSOR_AUTHORITY_ENABLED: '0',
      SENSOR_AUTHORITY_ARCHIVE_ENABLED: '1'
    });
    const restoreSync = buildCrashSyncEnv({
      mode: 'restore-apply-checkpoint',
      syncDir: path.join(root, 'sync'),
      stagingDir: cleanEnv.BACKUP_RESTORE_STAGING_DIR
    });
    state.cleanServer = await bootGaiaServer({ ...cleanEnv, ...restoreSync.env });
    if (typeof onStage === 'function') await onStage('clean_server_started', { root, pid: state.cleanServer.child.pid });
    const { client: cleanClient } = await setupFreshOwner(state.cleanServer.baseUrl, cleanEnv.NOTES_DIR, cleanOwner);
    const cleanSetupTokenSha256Before = sha256Hex(fs.readFileSync(path.join(cleanEnv.NOTES_DIR, 'setup-token.txt')));

    const archiveBytes = fs.readFileSync(exported.archivePath);
    const restoreJob = await uploadRestoreArchive(cleanClient, 'archive.zip', archiveBytes);
    const retainedRecovery = encrypted ? fs.readFileSync(path.join(handoffRoot, 'backup-recovery-key.json')) : null;
    if (retainedRecovery) state.recoveryBytes = retainedRecovery;

    const previewBody = encrypted
      ? await buildRecoveryConfirmation(cleanClient, cleanOwner.password, restoreJob, 'preview', retainedRecovery)
      : {};
    const previewRes = await previewRestoreJob(cleanClient, restoreJob.id, previewBody);
    assert.equal(previewRes.status, 200, `Preview failed (${previewRes.status}): ${previewRes.rawText}`);

    // Start a real in-flight apply request, synchronize right after a durable file checkpoint while apply remains in flight, then SIGKILL real server.js.
    const { recordPath } = restoreJobPaths(cleanEnv.BACKUP_RESTORE_STAGING_DIR, restoreJob.id);
    const lockFile = restoreLockPath(cleanEnv.BACKUP_RESTORE_STAGING_DIR);
    privateFile(restoreSync.armFile, '1');
    const initialApplyPayload = encrypted
      ? { mode: 'additive', sha256: restoreJob.sha256, ...(await buildRecoveryConfirmation(cleanClient, cleanOwner.password, restoreJob, 'apply', retainedRecovery)) }
      : { mode: 'additive', sha256: restoreJob.sha256 };
    const inFlightApply = applyRestoreJob(cleanClient, restoreJob.id, initialApplyPayload)
      .then(res => ({ settled: true, res }))
      .catch(err => ({ settled: false, err }));

    const checkpointSignal = await waitForSyncSignal(restoreSync.readyFile, { child: state.cleanServer.child });
    assert.equal(checkpointSignal.jobId, restoreJob.id, 'Crash sync must pause the live restore apply job');
    const durableBeforeKill = JSON.parse(fs.readFileSync(recordPath, 'utf8'));
    assert.equal(durableBeforeKill.status, 'applying');
    assert.ok(Array.isArray(durableBeforeKill.filesWritten) && durableBeforeKill.filesWritten.length >= 1,
      'Live apply must checkpoint at least one restored file before SIGKILL');
    if (Array.isArray(durableBeforeKill.registryRestoreWritePaths)) {
      assert.ok(durableBeforeKill.filesWritten.length < durableBeforeKill.registryRestoreWritePaths.length,
        'Live apply must be interrupted mid-restore with remaining files unwritten');
    }
    const lockBeforeKill = readRestoreLock(lockFile);
    assert.equal(lockBeforeKill?.jobId, restoreJob.id);
    assert.equal(lockBeforeKill?.pid, state.cleanServer.child.pid);
    const partialHashesBeforeKill = new Map();
    for (const manifestPath of durableBeforeKill.filesWritten) {
      const target = fileTargetPath(cleanEnv.NOTES_DIR, manifestPath);
      assert.equal(fs.existsSync(target), true, `Checkpointed partial file must exist on disk before SIGKILL: ${manifestPath}`);
      partialHashesBeforeKill.set(manifestPath, sha256Hex(fs.readFileSync(target)));
    }

    await crashServer(state.cleanServer.child);
    state.cleanServer = null;
    const applyOutcome = await inFlightApply;
    assert.equal(applyOutcome.settled, false, 'In-flight apply HTTP request must be interrupted by SIGKILL');
    for (const [manifestPath, expectedHash] of partialHashesBeforeKill.entries()) {
      assert.equal(sha256Hex(fs.readFileSync(fileTargetPath(cleanEnv.NOTES_DIR, manifestPath))), expectedHash,
        'Checkpointed partial file must survive SIGKILL intact');
    }

    // Reboot real server.js onto the crashed data root and verify fail-closed rehydration + fencing.
    state.restartedServer = await bootGaiaServer(cleanEnv);
    const relogin = await loginOwner(state.restartedServer.baseUrl, cleanOwner);
    assert.equal(relogin.status, 200);
    const client2 = relogin.client;

    const statusAfterCrash = await client2.requestJson('GET', `/api/backup/restore/jobs/${restoreJob.id}`);
    assert.equal(statusAfterCrash.status, 200);
    assert.equal(statusAfterCrash.body?.status, 'interrupted', 'Crashed applying job must rehydrate as interrupted');
    const durableAfterReboot = JSON.parse(fs.readFileSync(recordPath, 'utf8'));
    assert.deepEqual(durableAfterReboot.filesWritten, durableBeforeKill.filesWritten,
      'Interrupted job must preserve checkpointed filesWritten across restart');
    assert.equal(fs.existsSync(lockFile), true, 'restore.lock must remain held across crash restart');
    const stateWhileLocked = snapshotCleanHostState(cleanEnv);

    // Competing ordinary restore job is explicitly blocked with 409 RESTORE_LOCKED naming the holder, and a competing typed DLA job fails closed (409 RESTORE_REGISTRY_PROOF_REQUIRED).
    const competingManifest = {
      format: WIRE_FORMAT,
      version: 1,
      default_terrarium: 'competing-enclosure',
      terrariums: [{ id: 'competing-enclosure', name: 'Competing', role: 'animal', has_camera: false, has_sensors: false }],
      files: [{ path: 'notes/competing-enclosure/config.json', size: 11, sha256: sha256Hex(Buffer.from('{"c":true}\n')) }]
    };
    const { buffer: competingPlainZip } = await createZipBuffer([
      { name: 'backup-manifest.json', buffer: Buffer.from(JSON.stringify(competingManifest), 'utf8') },
      { name: 'notes/competing-enclosure/config.json', buffer: Buffer.from('{"c":true}\n', 'utf8') }
    ]);
    const competingJob = await uploadRestoreArchive(client2, 'competing.zip', competingPlainZip);
    assert.equal((await previewRestoreJob(client2, competingJob.id, {})).status, 200);
    const competingRes = await applyRestoreJob(client2, competingJob.id, { mode: 'additive', sha256: competingJob.sha256 });
    assert.equal(competingRes.status, 409);
    assert.equal(competingRes.body?.code, 'RESTORE_LOCKED');
    assert.equal(competingRes.body?.held_by, restoreJob.id);
    assert.deepEqual(snapshotCleanHostState(cleanEnv), stateWhileLocked);
    assert.equal((await abortRestoreJob(client2, competingJob.id)).status, 200);

    // Wrong confirmation hash and wrong mode both fail closed while keeping lock held.
    const badHashRes = await applyRestoreJob(client2, restoreJob.id, { mode: 'additive', sha256: '0'.repeat(64) });
    assert.equal(badHashRes.status, 409);
    assert.equal(badHashRes.body?.code, 'RESTORE_JOB_HASH_MISMATCH');
    const badModeRes = await applyRestoreJob(client2, restoreJob.id, { mode: 'overwrite', sha256: restoreJob.sha256 });
    assert.equal(badModeRes.status, 409);
    assert.equal(badModeRes.body?.code, 'RESTORE_JOB_MODE_MISMATCH');
    assert.equal(fs.existsSync(lockFile), true);

    let encryptedResumeWrongKeyCode = null;
    if (encrypted) {
      const wrongKeyResume = await applyRestoreJob(client2, restoreJob.id, {
        mode: 'additive',
        sha256: restoreJob.sha256,
        passphrase: 'wrong-passphrase-during-interrupted-resume!'
      });
      assert.equal(wrongKeyResume.status, 400);
      assert.equal(wrongKeyResume.body?.code, 'RESTORE_AUTHENTICATION_FAILED');
      encryptedResumeWrongKeyCode = wrongKeyResume.body.code;
      assert.equal(fs.existsSync(lockFile), true, 'Wrong key on resume must keep interrupted lock held');
      assert.equal((await client2.requestJson('GET', `/api/backup/restore/jobs/${restoreJob.id}`)).body?.status, 'interrupted');
    }

    // Explicit same-job resume completes cleanly, releases lock, and restores all 6 categories.
    const resumePayload = encrypted
      ? { mode: 'additive', sha256: restoreJob.sha256, ...(await buildRecoveryConfirmation(client2, cleanOwner.password, restoreJob, 'apply', retainedRecovery)) }
      : { mode: 'additive', sha256: restoreJob.sha256 };
    const resumedRes = await applyRestoreJob(client2, restoreJob.id, resumePayload);
    assert.equal(resumedRes.status, 200, `Same-job resume failed (${resumedRes.status}): ${resumedRes.rawText}`);
    assert.equal(resumedRes.body?.success, true);
    assert.equal(fs.existsSync(lockFile), false, 'Successful resume must release restore.lock');
    for (const [manifestPath, expectedHash] of partialHashesBeforeKill.entries()) {
      assert.equal(sha256Hex(fs.readFileSync(fileTargetPath(cleanEnv.NOTES_DIR, manifestPath))), expectedHash,
        'Same-job resume must preserve previously checkpointed partial files');
    }

    // Terminal-after-publication crash before lock release: restore the exact applied lock token, SIGKILL, reboot, verify exact stale lock recovery + keyless replay.
    const recoveryId = resumedRes.body.sensor_authority?.recovery_id || resumedRes.body.sensorAuthority?.recovery_id;
    const dlaPath = path.join(cleanEnv.SENSOR_RECOVERY_ROOT, recoveryId, 'dla.sqlite');
    const dlaShaBefore = sha256Hex(fs.readFileSync(dlaPath));
    const appliedDurable = JSON.parse(fs.readFileSync(recordPath, 'utf8'));
    assert.ok(appliedDurable.registryRestoreAuth?.lockToken, 'Applied typed selective job must retain its exact lockToken');
    privateFile(lockFile, JSON.stringify({
      jobId: restoreJob.id,
      pid: process.pid,
      token: appliedDurable.registryRestoreAuth.lockToken,
      startedAt: Date.now()
    }));
    await crashServer(state.restartedServer.child);
    state.restartedServer = null;

    state.postResumeServer = await bootGaiaServer(cleanEnv);
    assert.equal(readRestoreLock(lockFile), null, 'Restart after terminal applied publication must release exact stale selective lock');
    assert.equal(sha256Hex(fs.readFileSync(dlaPath)), dlaShaBefore, 'Published DLA bytes must remain intact across terminal lock recovery');

    const postLogin = await loginOwner(state.postResumeServer.baseUrl, cleanOwner);
    assert.equal(postLogin.status, 200);
    // Terminal applied replay succeeds without supplying key material again.
    const replayRes = await applyRestoreJob(postLogin.client, restoreJob.id, { mode: 'additive', sha256: restoreJob.sha256 });
    assert.equal(replayRes.status, 200);
    assert.equal(replayRes.body?.idempotent_replay, true);

    const verification = await verifyRestoredInstallation({
      baseUrl: state.postResumeServer.baseUrl,
      cleanEnv,
      sourceRoot,
      sourceOwner,
      cleanOwner,
      fixture: exported.fixture,
      seededCare: exported.seededCare,
      applyBody: resumedRes.body,
      authProof: {
        sourceSetupTokenSha256: exported.sourceSetupTokenSha256,
        sourceLocalAuthSha256: exported.sourceLocalAuthSha256,
        cleanSetupTokenSha256Before
      },
      excludedCheckedOnSource: exported.excludedCheckedOnSource
    });

    const receipt = {
      drill: encrypted ? 'BW-C19-b-encrypted-crash-resume' : 'BW-C19-b-plain-crash-resume',
      status: 'PASS',
      encrypted,
      checkpointedFilesBeforeCrash: durableBeforeKill.filesWritten.length,
      rehydratedStatus: statusAfterCrash.body.status,
      competingJobCode: competingRes.body.code,
      badHashCode: badHashRes.body.code,
      badModeCode: badModeRes.body.code,
      encryptedResumeWrongKeyCode,
      terminalLockRecovered: true,
      idempotentReplayVerified: true,
      verification,
      tempRootPath: root
    };
    assertRedacted({ ...receipt, tempRootPath: undefined }, [root, sourceOwner.password, cleanOwner.password]);
    return receipt;
  } finally {
    if (state.recoveryBytes) state.recoveryBytes.fill(0);
    await Promise.allSettled([
      state.postResumeServer ? stopServer(state.postResumeServer.child) : Promise.resolve(),
      state.restartedServer ? stopServer(state.restartedServer.child) : Promise.resolve(),
      state.cleanServer ? stopServer(state.cleanServer.child) : Promise.resolve(),
      state.sourceServer ? stopServer(state.sourceServer.child) : Promise.resolve()
    ]);
    fs.rmSync(root, { recursive: true, force: true });
  }
}

async function runRestoreDiskFullDriftAndCameraFaultsDrill({ terrariums = {} } = {}) {
  const root = makeServerFixtureRoot('bw-c19b-faults-');
  const sourceRoot = path.join(root, 'source');
  const targetRoot = path.join(root, 'target');
  const driftTargetRoot = path.join(root, 'drift-target');
  const encryptedArchivePath = path.join(root, 'encrypted-source.zip');
  const plainArchivePath = path.join(root, 'plain-source.zip');
  const passphraseBuf = Buffer.from('bw-c19b-synthetic-passphrase-12345!', 'utf8');

  try {
    const unreachablePiUrl = await reserveUnreachablePiUrl();
    const sourceEnv = createNativeDataEnvironment(sourceRoot, {
      PI_API_URL: unreachablePiUrl,
      SENSOR_AUTHORITY_ENABLED: '1',
      SENSOR_AUTHORITY_ARCHIVE_ENABLED: '1'
    });
    const fixture = populateSourceInstallation(sourceEnv, terrariums);
    seedValidC13CameraFrame(sourceEnv.TIMELAPSE_DIR, 'cw_');
    const registry = JSON.parse(fs.readFileSync(path.join(sourceEnv.NOTES_DIR, 'terrariums.json'), 'utf8'));
    const allIds = [fixture.terrariums.primaryId, fixture.terrariums.secondaryId, fixture.terrariums.referenceId];
    const fiveCategoryArchivePath = path.join(root, 'plain-five-cat.zip');
    await createBackupArchiveToFile({
      notesDir: sourceEnv.NOTES_DIR,
      registry,
      selection: { format_version: 2, terrariums: allIds, categories: ['core', 'observations', 'reports', 'uploads', 'sensor_cache'] },
      tmpPath: `${fiveCategoryArchivePath}.tmp`,
      destPath: fiveCategoryArchivePath,
      scratchDir: path.join(root, 'five-cat.d')
    });
    const { snapshotProvider, close: closeAuthority } = createSnapshotProviderForEnv(sourceEnv);
    try {
      await createBackupArchiveToFile({
        notesDir: sourceEnv.NOTES_DIR,
        registry,
        selection: { format_version: 2, terrariums: allIds, categories: ['core', 'observations', 'reports', 'uploads', 'sensor_cache', 'sensor_authority'] },
        tmpPath: `${plainArchivePath}.tmp`,
        destPath: plainArchivePath,
        scratchDir: path.join(root, 'plain-export.d'),
        ports: { sensorAuthorityArchiveEnabled: true, snapshotLogicalAuthorityForExport: snapshotProvider, Database, fs }
      });
    } finally {
      closeAuthority();
    }
    await createBackupArchiveToFile({
      notesDir: sourceEnv.NOTES_DIR,
      registry,
      selection: { format_version: 2, terrariums: allIds, categories: ['core', 'observations', 'reports', 'uploads', 'sensor_cache'] },
      tmpPath: `${encryptedArchivePath}.tmp`,
      destPath: encryptedArchivePath,
      scratchDir: path.join(root, 'enc-export.d'),
      encryption: { mode: ENCRYPTION_MODE, passphrase: passphraseBuf.toString('utf8') }
    });

    const fiveCatBytes = fs.readFileSync(fiveCategoryArchivePath);
    const plainBytes = fs.readFileSync(plainArchivePath);
    const encBytes = fs.readFileSync(encryptedArchivePath);
    const encSha = sha256Hex(encBytes);

    // B4-upload: Upload-stage disk-full via real createRestoreJobUploadMiddleware leaves target clean and zero lock.
    const targetEnv = createNativeDataEnvironment(targetRoot, { PI_API_URL: unreachablePiUrl });
    const cleanTargetSnap = snapshotCleanHostState(targetEnv);
    const uploadFullMount = mountRealBackupRouter(targetEnv, {
      parseRestoreJobUpload: createRestoreJobUploadMiddleware({
        stagingDir: targetEnv.BACKUP_RESTORE_STAGING_DIR,
        storage: {
          _handleFile(_req, _file, cb) {
            cb(Object.assign(new Error('ENOSPC: no space left on device'), { code: 'RESTORE_DISK_FULL' }));
          },
          _removeFile(_req, _file, cb) { cb(null); }
        }
      })
    });
    const uploadFullRes = await uploadFullMount.client.post('/api/backup/restore/jobs').attach('archive', plainBytes, 'plain.zip');
    assert.equal(uploadFullRes.status, 500);
    assert.equal(uploadFullRes.body?.code, 'RESTORE_DISK_FULL');
    assert.equal(fs.existsSync(restoreLockPath(targetEnv.BACKUP_RESTORE_STAGING_DIR)), false);
    assert.deepEqual(snapshotCleanHostState(targetEnv), cleanTargetSnap);

    // B4a: Apply-stage ENOSPC on real multi-terrarium v2 archive -> RESTORE_DISK_FULL, lock retained, C10 scheduler fenced, restart+resume completes.
    const schedDest = privateDir(path.join(root, 'sched-dest'));
    const schedCam = privateDir(path.join(root, 'sched-cam'));
    const schedState = path.join(root, 'sched-state');
    const destConfig = createBackupDestinationConfig({
      env: { BACKUP_DESTINATIONS_ENABLED: '1', BACKUP_DESTINATIONS_JSON: JSON.stringify(buildLocalDestinationRegistry('d1', 'D1', schedDest)) },
      excludedRoots: [targetEnv.NOTES_DIR, targetEnv.TIMELAPSE_DIR, schedCam, schedState]
    });
    const scheduler = createBackupSchedulerService({
      env: {
        BACKUP_SCHEDULE_ENABLED: '1',
        BACKUP_SCHEDULE_STATE_DIR: schedState,
        BACKUP_SCHEDULE_JSON: JSON.stringify({
          version: 1, hour: 2, minute: 0, timezone: 'Etc/UTC', destinationId: 'd1', encryptionMode: 'plain',
          scriptMode: 'module', camera: { dest: schedCam, sourceMode: 'local', sourceDir: targetEnv.TIMELAPSE_DIR, registryFile: path.join(targetEnv.NOTES_DIR, 'terrariums.json') }
        })
      },
      notesDir: targetEnv.NOTES_DIR,
      timelapseDir: targetEnv.TIMELAPSE_DIR,
      repoRoot: REPO_ROOT,
      destinationConfig: destConfig,
      excludedRoots: [targetEnv.NOTES_DIR, targetEnv.TIMELAPSE_DIR],
      logger: { log: () => {}, warn: () => {}, error: () => {} }
    });

    let writeCount = 0;
    const enospcWrite = (target, content) => {
      writeCount += 1;
      if (writeCount === 2) {
        throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
      }
      privateFile(target, content);
    };
    const enospcStreamWrite = async (target, readable) => {
      const chunks = [];
      for await (const chunk of readable) chunks.push(chunk);
      enospcWrite(target, Buffer.concat(chunks));
    };

    const mounted1 = mountRealBackupRouter(targetEnv, {
      writeFileAtomic: enospcWrite,
      writeFileAtomicFromStream: enospcStreamWrite
    });
    mounted1.router.onRestoreMutation = () => scheduler.notifyRestoreMutation();

    const up = await mounted1.client.post('/api/backup/restore/jobs').attach('archive', fiveCatBytes, 'plain.zip');
    assert.equal(up.status, 201);
    const prev = await mounted1.client.post(`/api/backup/restore/jobs/${up.body.id}/preview`).send({});
    assert.equal(prev.status, 200);
    const interrupted = await mounted1.client.post(`/api/backup/restore/jobs/${up.body.id}/apply`).send({
      mode: 'additive', sha256: up.body.sha256
    });
    assert.equal(interrupted.status, 500, `Expected 500 RESTORE_DISK_FULL, got ${interrupted.status}: ${JSON.stringify(interrupted.body)}`);
    assert.equal(interrupted.body?.code, 'RESTORE_DISK_FULL');
    assert.equal(fs.existsSync(restoreLockPath(targetEnv.BACKUP_RESTORE_STAGING_DIR)), true);
    assert.equal(scheduler.getStatus().state, 'restore-fenced', 'Restore mutation must fence C10 scheduler');

    // Remount router (restart) and resume safely once space returns.
    const mounted2 = mountRealBackupRouter(targetEnv);
    const jobAfterRestart = await mounted2.client.get(`/api/backup/restore/jobs/${up.body.id}`);
    assert.equal(jobAfterRestart.body?.status, 'interrupted');
    assert.ok(jobAfterRestart.body?.files_written_count >= 1);

    const resumed = await mounted2.client.post(`/api/backup/restore/jobs/${up.body.id}/apply`).send({
      mode: 'additive', sha256: up.body.sha256
    });
    assert.equal(resumed.status, 200, `Disk-full resume failed: ${JSON.stringify(resumed.body)}`);
    assert.equal(resumed.body?.success, true);
    assert.equal(fs.existsSync(restoreLockPath(targetEnv.BACKUP_RESTORE_STAGING_DIR)), false);
    assert.equal(
      fs.existsSync(path.join(targetEnv.NOTES_DIR, fixture.observationRelPath)),
      true,
      'Resumed restore must materialize observations JSONL'
    );

    // B4b: External target drift on interrupted job fails closed (409 RESTORE_CONFLICT) keeping lock, then explicit abort releases lock safely without removing on-disk files.
    const driftEnv = createNativeDataEnvironment(driftTargetRoot, { PI_API_URL: unreachablePiUrl });
    let driftWrites = 0;
    let firstWrittenDigest;
    const driftWrite = (target, content) => {
      driftWrites += 1;
      if (driftWrites === 1) firstWrittenDigest = sha256Hex(content);
      if (driftWrites === 2) throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' });
      privateFile(target, content);
    };
    const driftStream = async (target, readable) => {
      const chunks = [];
      for await (const chunk of readable) chunks.push(chunk);
      driftWrite(target, Buffer.concat(chunks));
    };
    const driftMount1 = mountRealBackupRouter(driftEnv, {
      writeFileAtomic: driftWrite,
      writeFileAtomicFromStream: driftStream
    });
    const driftUp = await driftMount1.client.post('/api/backup/restore/jobs').attach('archive', fiveCatBytes, 'plain.zip');
    assert.equal((await driftMount1.client.post(`/api/backup/restore/jobs/${driftUp.body.id}/preview`).send({})).status, 200);
    const driftInt = await driftMount1.client.post(`/api/backup/restore/jobs/${driftUp.body.id}/apply`).send({
      mode: 'additive', sha256: driftUp.body.sha256
    });
    assert.equal(driftInt.body?.code, 'RESTORE_DISK_FULL');
    // The writer can receive a temporary sibling. Use the published path in
    // the durable checkpoint and verify its bytes before simulating drift.
    const { recordPath } = restoreJobPaths(driftEnv.BACKUP_RESTORE_STAGING_DIR, driftUp.body.id);
    const checkpoint = JSON.parse(fs.readFileSync(recordPath, 'utf8'));
    assert.equal(checkpoint.id, driftUp.body.id);
    assert.equal(checkpoint.status, 'interrupted');
    assert.equal(driftWrites, 2);
    // Baseline publication uses its own writer and may also be checkpointed.
    const manifest = await readBackupManifest(fiveCatBytes);
    const published = manifest.files.filter(file => file.sha256 === firstWrittenDigest && checkpoint.filesWritten.includes(file.path));
    assert.equal(published.length, 1, 'Expected one checkpoint matching the first completed writer');
    const firstWrittenTarget = fileTargetPath(driftEnv.NOTES_DIR, published[0].path);
    driftMount1.deps.assertNoSymlinkPathComponents(driftEnv.NOTES_DIR, firstWrittenTarget);
    assert.equal(sha256Hex(fs.readFileSync(firstWrittenTarget)), firstWrittenDigest);

    // Mutate the checkpointed file externally while interrupted.
    const driftedContent = Buffer.from('{"externally_drifted":true}\n', 'utf8');
    fs.writeFileSync(firstWrittenTarget, driftedContent);
    const driftMount2 = mountRealBackupRouter(driftEnv);
    const driftResume = await driftMount2.client.post(`/api/backup/restore/jobs/${driftUp.body.id}/apply`).send({
      mode: 'additive', sha256: driftUp.body.sha256
    });
    assert.equal(driftResume.status, 409);
    assert.equal(driftResume.body?.code, 'RESTORE_CONFLICT');
    assert.ok(driftResume.body.file_conflicts.includes(published[0].path));
    assert.equal(fs.existsSync(restoreLockPath(driftEnv.BACKUP_RESTORE_STAGING_DIR)), true);

    const driftAbort = await driftMount2.client.post(`/api/backup/restore/jobs/${driftUp.body.id}/abort`).send({});
    assert.equal(driftAbort.status, 200);
    assert.equal(fs.existsSync(restoreLockPath(driftEnv.BACKUP_RESTORE_STAGING_DIR)), false);
    assert.deepEqual(fs.readFileSync(firstWrittenTarget), driftedContent, 'Abort must never erase or overwrite on-disk files');

    // B4c: Encrypted dataset flush ENOSPC -> RESTORE_DISK_FULL with zero scratch residue before live mutation.
    const encScratchParent = privateDir(path.join(root, 'enc-flush-scratch'));
    let flushFailed = false;
    const enospcFlushFs = new Proxy(fs, {
      get(target, prop) {
        if (prop === 'fsyncSync' && !flushFailed) {
          return () => {
            flushFailed = true;
            throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
          };
        }
        const value = target[prop];
        return typeof value === 'function' ? value.bind(target) : value;
      }
    });
    let encryptedFlushCode = null;
    try {
      await openEncryptedRestoreDataset({
        archivePath: encryptedArchivePath,
        expectedSha256: encSha,
        expectedSize: encBytes.length,
        passphrase: passphraseBuf.toString('utf8'),
        scratchParent: encScratchParent,
        fsImpl: enospcFlushFs
      });
    } catch (err) {
      encryptedFlushCode = err?.code || null;
    }
    assert.equal(encryptedFlushCode, 'RESTORE_DISK_FULL');
    assert.equal(fs.readdirSync(encScratchParent).length, 0, 'Failed encrypted flush must clean up owned private scratch');

    // B4d: DLA SQLITE_FULL fails closed without publishing dla.sqlite.
    const dlaRecoveryRoot = privateDir(path.join(root, 'dla-full-recovery'));
    const dlaRecoveryId = 'c19bdeadbeef00000000000000000001';
    const dlaAuthDir = privateDir(path.join(root, 'dla-auth'));
    const dlaNotesDir = privateDir(path.join(root, 'dla-notes'));
    const dlaAuthSubDir = privateDir(path.join(dlaNotesDir, 'auth'));
    const dlaMediaDir = privateDir(path.join(root, 'dla-media'));
    const dlaManifest = await readBackupManifest(plainBytes, { sensorAuthorityArchiveEnabled: true });
    let fullDbConstructed = false;
    class FullDatabase extends Database {
      constructor(...args) {
        super(...args);
        fullDbConstructed = true;
      }

      exec(sql) {
        if (/^\s*COMMIT\s*;?\s*$/i.test(String(sql))) {
          throw Object.assign(new Error('database or disk is full'), { code: 'SQLITE_FULL' });
        }
        return super.exec(sql);
      }
    }
    let dlaFullError = null;
    try {
      await restoreDla({
        manifest: dlaManifest,
        readChunk: name => readZipEntryBuffer(plainBytes, name),
        recoveryRoot: dlaRecoveryRoot,
        recoveryId: dlaRecoveryId,
        archiveSha256: sha256Hex(plainBytes),
        jobId: crypto.randomUUID(),
        fs,
        Database: FullDatabase,
        protectedRoots: {
          authorityDir: dlaAuthDir,
          liveDir: dlaAuthDir,
          notesDir: dlaNotesDir,
          authDir: dlaAuthSubDir,
          mediaDir: dlaMediaDir
        }
      });
    } catch (err) {
      dlaFullError = err;
    }
    const dlaFullCode = dlaFullError?.code || null;
    const dlaFullCategory = dlaFullError?.category || null;
    const dlaFullErrno = dlaFullError?.errno || null;
    assert.equal(fullDbConstructed, true, 'DLA SQLITE_FULL drill must construct FullDatabase');
    assert.equal(dlaFullCode, 'DLA_ARCHIVE_INVALID', 'DLA SQLITE_FULL must fail closed with DLA_ARCHIVE_INVALID');
    assert.equal(dlaFullCategory, 'storage', 'DLA SQLITE_FULL must classify as storage failure');
    assert.equal(dlaFullErrno, 'SQLITE_FULL', 'DLA SQLITE_FULL must preserve SQLITE_FULL errno');
    assert.equal(fs.existsSync(path.join(dlaRecoveryRoot, dlaRecoveryId, 'dla.sqlite')), false);

    // B5: Real C13 -> C14 raw camera restore-stage & merge-apply capacity refusal + scratch incomplete + idempotent resume.
    const camRepo = privateDir(path.join(root, 'c13-repo'));
    const camBacked = runRawCameraCli([
      'backup', '--source-dir', sourceEnv.TIMELAPSE_DIR, '--dest', camRepo,
      '--registry-file', path.join(sourceEnv.NOTES_DIR, 'terrariums.json'),
      '--min-free-bytes', '0', '--min-free-inodes', '0'
    ]);
    assert.equal(camBacked.ok, true);
    const camRepoSnap = snapshotDirectoryHashes(camRepo);

    const lowSpaceScratch = privateDir(path.join(root, 'c14-lowspace-scratch'));
    const stageFull = runRawCameraCli([
      'restore-stage', '--dest', camRepo, '--scratch', lowSpaceScratch,
      '--min-free-bytes', String(Number.MAX_SAFE_INTEGER), '--min-free-inodes', '0'
    ], { expectFail: true });
    assert.equal(stageFull.code, 'INSUFFICIENT_SPACE');
    assert.equal(fs.existsSync(path.join(lowSpaceScratch, 'restore-receipt.json')), false);

    // Stage cleanly into a fresh scratch, simulate incomplete scratch (missing receipt -> SCRATCH_INCOMPLETE), then verify merge-apply capacity refusal + clean apply.
    const incompleteScratch = privateDir(path.join(root, 'c14-incomplete-scratch'));
    assert.equal(runRawCameraCli([
      'restore-stage', '--dest', camRepo, '--scratch', incompleteScratch,
      '--min-free-bytes', '0', '--min-free-inodes', '0'
    ]).ok, true);
    fs.unlinkSync(path.join(incompleteScratch, 'restore-receipt.json'));
    const incompleteVerify = runRawCameraCli(['restore-verify', '--scratch', incompleteScratch], { expectFail: true });
    assert.equal(incompleteVerify.code, 'SCRATCH_INCOMPLETE');

    const goodScratch = privateDir(path.join(root, 'c14-good-scratch'));
    const camTarget = privateDir(path.join(root, 'c14-target'));
    const existingSentinel = privateFile(path.join(camTarget, '2026', '10', '14', 'cw_20261014120000.jpg'), 'existing-sentinel-frame');
    assert.equal(runRawCameraCli([
      'restore-stage', '--dest', camRepo, '--scratch', goodScratch,
      '--min-free-bytes', '0', '--min-free-inodes', '0'
    ]).ok, true);
    const preview = runRawCameraCli(['merge-preview', '--scratch', goodScratch, '--target', camTarget]);
    assert.equal(preview.can_apply, true);
    const mergeFull = runRawCameraCli([
      'merge-apply', '--scratch', goodScratch, '--target', camTarget,
      '--confirm-plan', preview.plan_sha256,
      '--min-free-bytes', String(Number.MAX_SAFE_INTEGER), '--min-free-inodes', '0'
    ], { expectFail: true });
    assert.equal(mergeFull.code, 'INSUFFICIENT_SPACE');
    assert.equal(fs.readFileSync(existingSentinel, 'utf8'), 'existing-sentinel-frame');

    const mergeOk = runRawCameraCli([
      'merge-apply', '--scratch', goodScratch, '--target', camTarget,
      '--confirm-plan', preview.plan_sha256, '--min-free-bytes', '0', '--min-free-inodes', '0'
    ]);
    assert.equal(mergeOk.ok, true);
    const mergeReplay = runRawCameraCli([
      'merge-apply', '--scratch', goodScratch, '--target', camTarget,
      '--confirm-plan', preview.plan_sha256, '--min-free-bytes', '0', '--min-free-inodes', '0'
    ]);
    assert.equal(mergeReplay.already_completed, true);
    assert.equal(fs.readFileSync(existingSentinel, 'utf8'), 'existing-sentinel-frame');
    assert.deepEqual(snapshotDirectoryHashes(camRepo), camRepoSnap);
    assert.equal(runRawCameraCli(['verify', '--dest', camRepo, '--all']).hashes_verified, true);

    const receipt = {
      drill: 'BW-C19-b-disk-full-drift-and-camera-faults',
      status: 'PASS',
      uploadDiskFullCode: uploadFullRes.body.code,
      applyDiskFullCode: interrupted.body.code,
      schedulerFencedOnRestore: true,
      driftResumeCode: driftResume.body.code,
      abortPreservedOnDiskFile: true,
      encryptedFlushCode,
      dlaFullCode,
      dlaFullCategory,
      dlaFullErrno,
      c14StageDiskFullCode: stageFull.code,
      c14IncompleteScratchCode: incompleteVerify.code,
      c14MergeDiskFullCode: mergeFull.code,
      c14MergeReplayCompleted: mergeReplay.already_completed,
      c13RepoIntact: true,
      tempRootPath: root
    };
    assertRedacted({ ...receipt, tempRootPath: undefined }, [root]);
    return receipt;
  } finally {
    passphraseBuf.fill(0);
    fs.rmSync(root, { recursive: true, force: true });
  }
}

module.exports = {
  runRealServerCrashAndResumeRestoreDrill,
  runRestoreDiskFullDriftAndCameraFaultsDrill
};
