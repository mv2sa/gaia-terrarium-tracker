'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const express = require('express');
const request = require('supertest');

const { makeServerFixtureRoot, stopServer } = require('../../../tests/helpers/gaia-http-process');
const { createBackupArchiveToFile } = require('../../../lib/backup-export');
const { createBackupDestinationConfig } = require('../../../lib/backup-destination-config');
const { createBackupDestinationJournal } = require('../../../lib/backup-destination-journal');
const { assessFutureAllocations } = require('../../../lib/backup-capacity-preflight');
const { createBackupDestinationService } = require('../../../lib/services/backup-destinations');
const { createBackupDestinationRouter } = require('../../../routes/backup-destinations');
const { createBackupSchedulerService } = require('../../../lib/services/backup-scheduler');
const {
  sha256Hex,
  setupFreshOwner,
  loginOwner,
  runExportJob
} = require('../bw-c18-clean-host-drills/http-client');
const {
  reserveUnreachablePiUrl,
  createNativeDataEnvironment,
  populateSourceInstallation,
  seedLiveSourceCareLedgers
} = require('../bw-c18-clean-host-drills/source-fixture');
const { snapshotDirectoryHashes } = require('../bw-c18-clean-host-drills/verify-restored');
const { ALL_SIX_CATEGORIES, bootGaiaServer } = require('../bw-c18-clean-host-drills/runner');
const {
  REPO_ROOT,
  privateDir,
  privateFile,
  crashServer,
  statExpectedRoot,
  buildLocalDestinationRegistry,
  runRawCameraCli,
  awaitDeliveryTerminal,
  assertRedacted,
  mountRealBackupRouter,
  createSnapshotProviderForEnv,
  seedValidC13CameraFrame,
  buildCrashSyncEnv,
  waitForSyncSignal
} = require('./shared');

async function deliverToRegisteredDestination(client, destinationId, exportResult) {
  const jobId = exportResult.job.job_id || exportResult.job.id;
  const statusRes = await client.requestJson(
    'GET',
    `/api/backup/destinations?source_job_id=${encodeURIComponent(jobId)}&sha256=${encodeURIComponent(exportResult.sha256)}&bytes=${exportResult.buffer.length}`
  );
  assert.equal(statusRes.status, 200, `Destination status failed: ${statusRes.rawText}`);
  const dest = statusRes.body.destinations.find(item => item.id === destinationId);
  assert.ok(dest && dest.state === 'available', `Destination ${destinationId} should be available`);
  const createRes = await client.requestJson('POST', '/api/backup/deliveries', {
    destination_id: destinationId,
    config_revision: statusRes.body.config_revision,
    source_job_id: jobId,
    sha256: exportResult.sha256,
    bytes: exportResult.buffer.length,
    idempotency_key: crypto.randomUUID(),
    risk_acknowledgement: { accepted: true, condition: dest.risk_condition }
  });
  assert.equal(createRes.status, 202, `Delivery create failed (${createRes.status}): ${createRes.rawText}`);
  const settled = await awaitDeliveryTerminal(client, createRes.body.attempt_id);
  assert.equal(settled.status, 'verified', `Baseline delivery failed: ${JSON.stringify(settled)}`);
  return { statusRes: statusRes.body, delivery: settled };
}

function createSchedulerEnvironment({ sourceEnv, fixture, c09DestDir, cameraDestDir, stateDir, cameraOverrides = {} }) {
  const registryPath = path.join(sourceEnv.NOTES_DIR, 'terrariums.json');
  const destRegistry = buildLocalDestinationRegistry('sched-primary', 'Scheduled Primary', c09DestDir);
  const destConfig = createBackupDestinationConfig({
    env: { BACKUP_DESTINATIONS_ENABLED: '1', BACKUP_DESTINATIONS_JSON: JSON.stringify(destRegistry) },
    excludedRoots: [sourceEnv.NOTES_DIR, sourceEnv.TIMELAPSE_DIR, cameraDestDir, stateDir]
  });
  const schedulePayload = {
    version: 1,
    hour: 2,
    minute: 0,
    timezone: 'Etc/UTC',
    destinationId: 'sched-primary',
    encryptionMode: 'plain',
    appPhaseTimeoutSeconds: 600,
    cameraPhaseTimeoutSeconds: 1800,
    scriptMode: 'module',
    camera: {
      dest: cameraDestDir,
      sourceMode: 'local',
      sourceDir: sourceEnv.TIMELAPSE_DIR,
      registryFile: registryPath,
      minFreeBytes: 0,
      minFreeInodes: 0,
      ...cameraOverrides
    }
  };
  const scheduleEnv = {
    BACKUP_SCHEDULE_ENABLED: '1',
    BACKUP_SCHEDULE_JSON: JSON.stringify(schedulePayload),
    BACKUP_SCHEDULE_STATE_DIR: stateDir
  };
  const { snapshotProvider, close: closeAuthority } = createSnapshotProviderForEnv(sourceEnv);

  function buildService({ nowFn, createArchive = createBackupArchiveToFile, sensorAuthorityAvailable = true } = {}) {
    return createBackupSchedulerService({
      env: scheduleEnv,
      notesDir: sourceEnv.NOTES_DIR,
      timelapseDir: sourceEnv.TIMELAPSE_DIR,
      repoRoot: REPO_ROOT,
      installationTimezone: 'Etc/UTC',
      destinationConfig: destConfig,
      excludedRoots: [sourceEnv.NOTES_DIR, sourceEnv.TIMELAPSE_DIR],
      sensorAuthorityAvailable,
      loadRegistry: () => JSON.parse(fs.readFileSync(registryPath, 'utf8')),
      createBackupArchiveToFile: createArchive,
      snapshotLogicalAuthorityForExport: snapshotProvider,
      nowFn,
      logger: { log: () => {}, warn: () => {}, error: () => {} }
    });
  }

  return { registryPath, fixture, buildService, closeAuthority };
}

async function runCaptureCrashAndMissingDestinationDrill({ terrariums = {}, onStage = null } = {}) {
  const root = makeServerFixtureRoot('bw-c19a-crash-');
  const sourceRoot = path.join(root, 'source');
  const primaryDest = privateDir(path.join(root, 'dest-primary'));
  const missingDest = privateDir(path.join(root, 'dest-missing'));
  const substitutedDest = privateDir(path.join(root, 'dest-substituted'));
  const cameraDest = privateDir(path.join(root, 'camera-repo'));
  const schedC09Dest = privateDir(path.join(root, 'sched-c09-dest'));
  const schedCameraDest = privateDir(path.join(root, 'sched-camera-dest'));
  const schedStateDir = path.join(root, 'sched-state');
  const owner = { username: 'C19aOwner', email: 'c19a-owner@bw-c19.test', password: 'c19a-owner-password-19!' };
  const state = { server: null, restartedServer: null };

  try {
    const unreachablePiUrl = await reserveUnreachablePiUrl();
    const destRegistry = {
      version: 1,
      destinations: [
        { id: 'primary-dest', label: 'Primary Local', kind: 'local', root: primaryDest, expectedRoot: statExpectedRoot(primaryDest), mount: null },
        { id: 'missing-dest', label: 'Missing Local', kind: 'local', root: missingDest, expectedRoot: statExpectedRoot(missingDest), mount: null },
        { id: 'substituted-dest', label: 'Substituted Local', kind: 'local', root: substitutedDest, expectedRoot: statExpectedRoot(substitutedDest), mount: null }
      ]
    };
    const cameraStatusConfig = { version: 1, dest: cameraDest, scriptMode: 'module' };
    const sourceEnv = createNativeDataEnvironment(sourceRoot, {
      PI_API_URL: unreachablePiUrl,
      SENSOR_HISTORY_SOURCE: 'pi',
      SENSOR_AUTHORITY_ENABLED: '1',
      SENSOR_AUTHORITY_ARCHIVE_ENABLED: '1',
      BACKUP_DESTINATIONS_ENABLED: '1',
      BACKUP_DESTINATIONS_JSON: JSON.stringify(destRegistry),
      BACKUP_CAMERA_STATUS_JSON: JSON.stringify(cameraStatusConfig)
    });
    const fixture = populateSourceInstallation(sourceEnv, terrariums);
    seedValidC13CameraFrame(sourceEnv.TIMELAPSE_DIR, 'cw_');
    const exportSync = buildCrashSyncEnv({
      mode: 'export-staging',
      syncDir: path.join(root, 'sync'),
      stagingDir: sourceEnv.BACKUP_EXPORT_STAGING_DIR
    });
    state.server = await bootGaiaServer({ ...sourceEnv, ...exportSync.env });
    if (typeof onStage === 'function') await onStage('server_started', { root, pid: state.server.child.pid });

    const { client } = await setupFreshOwner(state.server.baseUrl, sourceEnv.NOTES_DIR, owner);
    await seedLiveSourceCareLedgers(client, sourceEnv, fixture);

    // Replace synthetic excluded-canary experimental-features.json with canonical schema-v1 via HTTP so C11 health reads are authorized.
    fs.rmSync(path.join(sourceEnv.NOTES_DIR, 'auth', 'experimental-features.json'), { force: true });
    const expRes = await client.requestJson('PUT', '/api/experimental-features', { feature: 'blue_whale', enabled: true });
    assert.equal(expRes.status, 200, `Failed enabling blue_whale: ${expRes.rawText}`);

    // Baseline Day-1 verified recovery points (C09 + C13).
    const allIds = [fixture.terrariums.primaryId, fixture.terrariums.secondaryId, fixture.terrariums.referenceId];
    const baselineExport = await runExportJob(client, { format_version: 2, terrariums: allIds, categories: [...ALL_SIX_CATEGORIES] });
    const baselineDelivery = await deliverToRegisteredDestination(client, 'primary-dest', baselineExport);
    const baselineCam = runRawCameraCli([
      'backup', '--source-dir', sourceEnv.TIMELAPSE_DIR, '--dest', cameraDest,
      '--registry-file', path.join(sourceEnv.NOTES_DIR, 'terrariums.json'),
      '--min-free-bytes', '0', '--min-free-inodes', '0'
    ]);
    assert.equal(baselineCam.ok, true);
    assert.equal(runRawCameraCli(['verify', '--dest', cameraDest, '--all']).hashes_verified, true);

    const healthBefore = await client.requestJson('GET', '/api/backup/export/options?include_health=1&include_camera_status=1');
    assert.equal(healthBefore.status, 200, `C11 baseline health failed: ${healthBefore.rawText}`);
    assert.equal(healthBefore.body?.health?.camera_repository?.state, 'ok');
    assert.equal(healthBefore.body?.health?.camera_repository?.observed?.verified_point_count, 1);

    const priorPrimarySnapshot = snapshotDirectoryHashes(primaryDest);
    const priorCameraSnapshot = snapshotDirectoryHashes(cameraDest);

    // Drill A1: After Day-1 source has already been verified off-host and retired locally (no active C09 hold),
    // start a real second export, synchronize on live in-progress staging, SIGKILL real server.js,
    // then reboot and verify startup sweep + no partial publication for that real job ID.
    const baselineJobId = baselineExport.job.job_id || baselineExport.job.id;
    fs.rmSync(path.join(sourceEnv.BACKUP_EXPORT_STAGING_DIR, `backup-export-${baselineJobId}.zip`), { force: true });
    privateFile(exportSync.armFile, '1');
    const inFlightCreateRes = await client.requestJson('POST', '/api/backup/export/jobs', {
      format_version: 2,
      terrariums: allIds,
      categories: [...ALL_SIX_CATEGORIES]
    });
    assert.equal(inFlightCreateRes.status, 202, `In-flight export start failed: ${inFlightCreateRes.rawText}`);
    const interruptedJobId = inFlightCreateRes.body?.job_id || inFlightCreateRes.body?.id;
    assert.ok(interruptedJobId, 'In-flight export must return a real job ID');

    const syncSignal = await waitForSyncSignal(exportSync.readyFile, { child: state.server.child });
    assert.equal(syncSignal.jobId, interruptedJobId, 'Crash sync must pause the live export job');
    const inFlightTmp = path.join(sourceEnv.BACKUP_EXPORT_STAGING_DIR, `backup-export-${interruptedJobId}.zip.tmp`);
    const inFlightReady = path.join(sourceEnv.BACKUP_EXPORT_STAGING_DIR, `backup-export-${interruptedJobId}.zip`);
    const inFlightScratchDir = path.join(sourceEnv.BACKUP_EXPORT_STAGING_DIR, `backup-export-${interruptedJobId}.d`);
    assert.equal(fs.existsSync(inFlightTmp), true, 'Live in-flight export must hold real staged .zip.tmp');
    assert.ok(fs.statSync(inFlightTmp).size > 0, 'Live in-flight .zip.tmp must hold staged bytes');
    assert.equal(fs.existsSync(inFlightScratchDir), true, 'Live in-flight export must hold real scratch .d');
    assert.ok(fs.readdirSync(inFlightScratchDir).length > 0, 'Live in-flight export scratch .d must contain staged entries');
    assert.equal(fs.existsSync(inFlightReady), false, 'Live in-flight export must not have published .zip before SIGKILL');
    const liveStatusBeforeKill = await client.requestJson('GET', `/api/backup/export/jobs/${interruptedJobId}`);
    assert.equal(liveStatusBeforeKill.status, 200);
    assert.notEqual(liveStatusBeforeKill.body?.status, 'ready', 'Export job must still be in-flight at SIGKILL');

    await crashServer(state.server.child);
    state.server = null;
    assert.deepEqual(snapshotDirectoryHashes(primaryDest), priorPrimarySnapshot);
    assert.deepEqual(snapshotDirectoryHashes(cameraDest), priorCameraSnapshot);

    state.restartedServer = await bootGaiaServer(sourceEnv);
    const relogin = await loginOwner(state.restartedServer.baseUrl, owner);
    assert.equal(relogin.status, 200);
    const restartedClient = relogin.client;

    assert.equal(fs.existsSync(inFlightTmp), false, 'Startup sweep must remove orphaned export .zip.tmp');
    assert.equal(fs.existsSync(inFlightScratchDir), false, 'Startup sweep must remove orphaned export scratch .d');
    assert.equal(fs.existsSync(inFlightReady), false, 'Interrupted export must never publish partial .zip');
    const ghostJobRes = await restartedClient.requestJson('GET', `/api/backup/export/jobs/${interruptedJobId}`);
    assert.equal(ghostJobRes.status, 404, 'Crashed in-flight export must never report ready');
    assert.deepEqual(snapshotDirectoryHashes(primaryDest), priorPrimarySnapshot);
    assert.deepEqual(snapshotDirectoryHashes(cameraDest), priorCameraSnapshot);

    // Drill A2: Missing C09 destination + inode-substituted C09 destination on real HTTP server.
    const secondExport = await runExportJob(restartedClient, { format_version: 2, terrariums: allIds, categories: [...ALL_SIX_CATEGORIES] });
    const secondJobId = secondExport.job.job_id || secondExport.job.id;

    fs.rmSync(missingDest, { recursive: true, force: true });
    fs.rmSync(substitutedDest, { recursive: true, force: true });
    privateDir(substitutedDest);

    const destStatusAfter = await restartedClient.requestJson('GET', '/api/backup/destinations');
    assert.equal(destStatusAfter.status, 200);
    assertRedacted(destStatusAfter.body, [root, primaryDest, missingDest, substitutedDest]);
    const destById = new Map(destStatusAfter.body.destinations.map(item => [item.id, item]));
    assert.equal(destById.get('primary-dest')?.state, 'available');
    assert.equal(destById.get('missing-dest')?.state, 'unavailable');
    assert.equal(destById.get('missing-dest')?.code, 'BACKUP_DELIVERY_DESTINATION_UNAVAILABLE');
    assert.equal(destById.get('substituted-dest')?.state, 'unavailable');
    assert.equal(destById.get('substituted-dest')?.code, 'BACKUP_DELIVERY_DESTINATION_UNAVAILABLE');

    const deliverMissingRes = await restartedClient.requestJson('POST', '/api/backup/deliveries', {
      destination_id: 'missing-dest',
      config_revision: destStatusAfter.body.config_revision,
      source_job_id: secondJobId,
      sha256: secondExport.sha256,
      bytes: secondExport.buffer.length,
      idempotency_key: crypto.randomUUID(),
      risk_acknowledgement: { accepted: true, condition: 'same-filesystem' }
    });
    assert.equal(deliverMissingRes.status, 503);
    assert.ok(
      ['BACKUP_DELIVERY_DESTINATION_UNAVAILABLE', 'BACKUP_DELIVERY_CONFIG_UNAVAILABLE'].includes(deliverMissingRes.body?.code),
      `Unexpected missing destination code: ${deliverMissingRes.body?.code}`
    );
    assertRedacted(deliverMissingRes.body, [root, missingDest]);

    const deliverSubRes = await restartedClient.requestJson('POST', '/api/backup/deliveries', {
      destination_id: 'substituted-dest',
      config_revision: destStatusAfter.body.config_revision,
      source_job_id: secondJobId,
      sha256: secondExport.sha256,
      bytes: secondExport.buffer.length,
      idempotency_key: crypto.randomUUID(),
      risk_acknowledgement: { accepted: true, condition: 'same-filesystem' }
    });
    assert.equal(deliverSubRes.status, 503);
    assert.ok(
      ['BACKUP_DELIVERY_DESTINATION_UNAVAILABLE', 'BACKUP_DELIVERY_CONFIG_UNAVAILABLE'].includes(deliverSubRes.body?.code),
      `Unexpected substituted destination code: ${deliverSubRes.body?.code}`
    );
    assertRedacted(deliverSubRes.body, [root, substitutedDest]);
    assert.equal(fs.readdirSync(substitutedDest).length, 0, 'Substituted destination must receive zero writes');
    assert.deepEqual(snapshotDirectoryHashes(primaryDest), priorPrimarySnapshot);

    // Drill A3: Prime C11 camera observer on restarted server, then move camera dest and prove honest degradation retaining previous_observed.
    const healthOnRestarted = await restartedClient.requestJson(
      'GET',
      '/api/backup/export/options?include_health=1&include_camera_status=1'
    );
    assert.equal(healthOnRestarted.status, 200);
    assert.equal(healthOnRestarted.body?.health?.camera_repository?.state, 'ok');
    assert.equal(healthOnRestarted.body?.health?.camera_repository?.observed?.verified_point_count, 1);

    const movedCameraDest = path.join(root, 'camera-repo-moved');
    fs.renameSync(cameraDest, movedCameraDest);
    const healthAfterMissingCam = await restartedClient.requestJson(
      'GET',
      '/api/backup/export/options?include_health=1&include_camera_status=1'
    );
    assert.equal(healthAfterMissingCam.status, 200);
    assertRedacted(healthAfterMissingCam.body, [root, cameraDest, movedCameraDest]);
    assert.equal(healthAfterMissingCam.body?.health?.camera_repository?.state, 'unavailable');
    assert.equal(
      healthAfterMissingCam.body?.health?.camera_repository?.previous_observed?.verified_point_count,
      1,
      'C11 health must retain previous_observed honestly when camera destination disappears'
    );
    assert.equal(runRawCameraCli(['verify', '--dest', movedCameraDest, '--all']).hashes_verified, true);

    await stopServer(state.restartedServer.child);
    state.restartedServer = null;

    // Integrated C10 all-category cycle: Day 1 succeeds, Day 2 fails fast when camera dest is missing without touching Day 1 C09 artifacts.
    const sched = createSchedulerEnvironment({
      sourceEnv,
      fixture,
      c09DestDir: schedC09Dest,
      cameraDestDir: schedCameraDest,
      stateDir: schedStateDir
    });
    let day2MissingCam;
    try {
      let clockMs = Date.parse('2026-12-07T02:05:00.000Z');
      const scheduler = sched.buildService({ nowFn: () => clockMs });
      const day1 = await scheduler.runCycleIfDue({ trigger: 'scheduled' });
      assert.equal(day1.outcome, 'verified');
      const schedC09Day1Snapshot = snapshotDirectoryHashes(schedC09Dest);

      fs.rmSync(schedCameraDest, { recursive: true, force: true });
      clockMs = Date.parse('2026-12-08T02:05:00.000Z');
      day2MissingCam = await scheduler.runCycleIfDue({ trigger: 'scheduled' });
      assert.equal(day2MissingCam.outcome, 'failed');
      assert.deepEqual(snapshotDirectoryHashes(schedC09Dest), schedC09Day1Snapshot, 'Preflight failure must write zero Track 1 files');
      const statusAfterDay2 = scheduler.getStatus();
      assert.equal(statusAfterDay2.latest_verified_cycle.scheduleDay, '2026-12-07');
      const rpoBefore = statusAfterDay2.rpo_age_seconds;
      clockMs += 3600 * 1000;
      assert.equal(scheduler.getStatus().rpo_age_seconds, rpoBefore + 3600);
    } finally {
      sched.closeAuthority();
    }

    const receipt = {
      drill: 'BW-C19-a-crash-and-missing-destination',
      status: 'PASS',
      baselineDeliveryId: baselineDelivery.delivery.attempt_id,
      interruptedExportJobId: interruptedJobId,
      orphanSweptAfterSigkill: true,
      missingDestinationCode: deliverMissingRes.body.code,
      substitutedDestinationCode: deliverSubRes.body.code,
      c10MissingCameraOutcome: day2MissingCam.outcome,
      c10MissingCameraCode: day2MissingCam.code,
      c11RetainedPreviousObserved: true,
      priorRecoveryPointsIntact: true,
      tempRootPath: root
    };
    assertRedacted({ ...receipt, tempRootPath: undefined }, [root, owner.password]);
    return receipt;
  } finally {
    await Promise.allSettled([
      state.restartedServer ? stopServer(state.restartedServer.child) : Promise.resolve(),
      state.server ? stopServer(state.server.child) : Promise.resolve()
    ]);
    fs.rmSync(root, { recursive: true, force: true });
  }
}

function createFileArtifactProvider(filePath, jobId, expectedSha256) {
  const st = fs.lstatSync(filePath);
  const identity = Object.freeze({
    dev: st.dev, ino: st.ino, uid: st.uid, mode: st.mode & 0o7777,
    nlink: st.nlink, size: st.size, mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs
  });
  const metadata = Object.freeze({
    jobId, sha256: expectedSha256, bytes: st.size,
    kind: 'plain', selection: null, archiveVersion: 2, identity
  });
  return Object.freeze({
    metadata,
    provider: Object.freeze({
      acquire({ jobId: reqId, expectedSha256: reqSha, expectedBytes }) {
        if (reqId !== metadata.jobId || reqSha !== metadata.sha256 || expectedBytes !== metadata.bytes) {
          throw Object.assign(new Error('Source unavailable'), { code: 'BACKUP_DELIVERY_SOURCE_UNAVAILABLE' });
        }
        const stream = fs.createReadStream(filePath);
        let resolveClosed;
        const closed = new Promise(resolve => { resolveClosed = resolve; });
        stream.once('close', () => resolveClosed(Object.freeze({ closed: true })));
        let releasePromise;
        return Object.freeze({
          metadata,
          stream,
          closed,
          release() {
            if (releasePromise) return releasePromise;
            if (!stream.destroyed) stream.destroy();
            releasePromise = closed.then(() => Object.freeze({ closed: true, released: true }));
            return releasePromise;
          }
        });
      }
    })
  });
}

async function runC09DiskFullSubdrill(root, sampleArchivePath) {
  const c09Dest = privateDir(path.join(root, 'c09-diskfull-dest'));
  const journalDir = privateDir(path.join(root, 'c09-diskfull-journal'));
  const archiveBytes = fs.readFileSync(sampleArchivePath);
  const archiveSha = sha256Hex(archiveBytes);
  const destRegistry = buildLocalDestinationRegistry('diskfull-dest', 'Disk Full Dest', c09Dest);
  const destConfig = createBackupDestinationConfig({
    env: { BACKUP_DESTINATIONS_ENABLED: '1', BACKUP_DESTINATIONS_JSON: JSON.stringify(destRegistry) },
    excludedRoots: [journalDir]
  });
  const journal = createBackupDestinationJournal({ stagingDir: journalDir });
  journal.loadBeforeCleanup();
  const owner = Object.freeze({ userId: 'owner-1', sessionId: 'sess-c19a', authorityRevision: 1 });
  const sourceJobId1 = crypto.randomUUID();
  const sourceJobId2 = crypto.randomUUID();
  const sourceJobId3 = crypto.randomUUID();
  const providers = new Map([
    [sourceJobId1, createFileArtifactProvider(sampleArchivePath, sourceJobId1, archiveSha)],
    [sourceJobId2, createFileArtifactProvider(sampleArchivePath, sourceJobId2, archiveSha)],
    [sourceJobId3, createFileArtifactProvider(sampleArchivePath, sourceJobId3, archiveSha)]
  ]);
  const artifactProvider = Object.freeze({
    acquire(opts) {
      const entry = providers.get(opts.jobId);
      if (!entry) throw Object.assign(new Error('Source unavailable'), { code: 'BACKUP_DELIVERY_SOURCE_UNAVAILABLE' });
      return entry.provider.acquire(opts);
    }
  });

  let injectPreflightFull = false;
  let injectMidCopyEnospc = false;
  const wrappedFs = new Proxy(fs, {
    get(target, prop) {
      if (prop === 'statfsSync' && injectPreflightFull) {
        return () => ({ bsize: 4096n, bavail: 0n, blocks: 100000n, bfree: 0n, files: 1000n, ffree: 1000n });
      }
      if (prop === 'writeSync' && injectMidCopyEnospc) {
        return (...args) => {
          injectMidCopyEnospc = false;
          throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
        };
      }
      const value = target[prop];
      return typeof value === 'function' ? value.bind(target) : value;
    }
  });

  const service = createBackupDestinationService({
    fs: wrappedFs,
    config: destConfig,
    journal,
    artifactProvider,
    assessFutureAllocations,
    getOwner: () => owner,
    isOwnerLive: () => true
  });
  const app = express();
  app.use(express.json());
  app.use(createBackupDestinationRouter({ service }));
  const client = request(app);

  try {
    // Baseline Day-1 verified copy on destination.
    const status1 = await client.get('/api/backup/destinations')
      .query({ source_job_id: sourceJobId1, sha256: archiveSha, bytes: String(archiveBytes.length) });
    assert.equal(status1.status, 200);
    const riskCondition = status1.body.destinations[0].risk_condition;
    const rev = status1.body.config_revision;
    const create1 = await client.post('/api/backup/deliveries').send({
      destination_id: 'diskfull-dest',
      config_revision: rev,
      source_job_id: sourceJobId1,
      sha256: archiveSha,
      bytes: archiveBytes.length,
      idempotency_key: crypto.randomUUID(),
      risk_acknowledgement: { accepted: true, condition: riskCondition }
    });
    assert.equal(create1.status, 202);
    let settled1 = null;
    for (let i = 0; i < 200; i += 1) {
      const poll = await client.get(`/api/backup/deliveries/${create1.body.attempt_id}`);
      if (poll.body.status === 'verified') { settled1 = poll.body; break; }
      await new Promise(resolve => setTimeout(resolve, 15));
    }
    assert.ok(settled1, 'Baseline C09 copy must verify');
    const priorDestSnapshot = snapshotDirectoryHashes(c09Dest);

    // Preflight demonstrable insufficiency -> HTTP 507 BACKUP_DELIVERY_CAPACITY_INSUFFICIENT.
    injectPreflightFull = true;
    const preflightFail = await client.post('/api/backup/deliveries').send({
      destination_id: 'diskfull-dest',
      config_revision: rev,
      source_job_id: sourceJobId2,
      sha256: archiveSha,
      bytes: archiveBytes.length,
      idempotency_key: crypto.randomUUID(),
      risk_acknowledgement: { accepted: true, condition: riskCondition }
    });
    injectPreflightFull = false;
    assert.equal(preflightFail.status, 507);
    assert.equal(preflightFail.body?.code, 'BACKUP_DELIVERY_CAPACITY_INSUFFICIENT');
    assert.deepEqual(snapshotDirectoryHashes(c09Dest), priorDestSnapshot);

    // Runtime mid-copy ENOSPC -> conservative reconciliation-required with BACKUP_DELIVERY_DISK_FULL, source hold retained, Day-1 intact.
    injectMidCopyEnospc = true;
    const create3 = await client.post('/api/backup/deliveries').send({
      destination_id: 'diskfull-dest',
      config_revision: rev,
      source_job_id: sourceJobId3,
      sha256: archiveSha,
      bytes: archiveBytes.length,
      idempotency_key: crypto.randomUUID(),
      risk_acknowledgement: { accepted: true, condition: riskCondition }
    });
    assert.equal(create3.status, 202);
    let settled3 = null;
    for (let i = 0; i < 200; i += 1) {
      const poll = await client.get(`/api/backup/deliveries/${create3.body.attempt_id}`);
      if (['failed', 'verified', 'completion-uncertain', 'reconciliation-required'].includes(poll.body.status)) {
        settled3 = poll.body;
        break;
      }
      await new Promise(resolve => setTimeout(resolve, 15));
    }
    assert.equal(settled3?.status, 'reconciliation-required');
    assert.equal(settled3?.error?.code, 'BACKUP_DELIVERY_DISK_FULL');
    assert.equal(journal.holdsSourceJob(sourceJobId3), true, 'Uncertain mid-copy ENOSPC must preserve source hold');
    // Verify Day-1 verified archive & receipt remain byte-identical despite failed attempt temp file.
    const destSnapAfterEnospc = snapshotDirectoryHashes(c09Dest);
    for (const entry of priorDestSnapshot) {
      assert.ok(
        destSnapAfterEnospc.some(item => item.path === entry.path && item.sha256 === entry.sha256),
        `Prior verified destination artifact ${entry.path} must remain byte-identical after ENOSPC`
      );
    }

    return { preflightCode: preflightFail.body.code, runtimeCode: settled3.error.code };
  } finally {
    await service.close().catch(() => {});
  }
}

async function runCaptureDiskFullAndMissingSourceDrill({ terrariums = {} } = {}) {
  const root = makeServerFixtureRoot('bw-c19a-diskfull-');
  const sourceRoot = path.join(root, 'source');
  try {
    const unreachablePiUrl = await reserveUnreachablePiUrl();
    const sourceEnv = createNativeDataEnvironment(sourceRoot, {
      PI_API_URL: unreachablePiUrl,
      SENSOR_AUTHORITY_ENABLED: '1',
      SENSOR_AUTHORITY_ARCHIVE_ENABLED: '1'
    });
    const fixture = populateSourceInstallation(sourceEnv, terrariums);
    seedValidC13CameraFrame(sourceEnv.TIMELAPSE_DIR, 'cw_');
    const notesSnapshotBefore = snapshotDirectoryHashes(sourceEnv.NOTES_DIR);
    const allIds = [fixture.terrariums.primaryId, fixture.terrariums.secondaryId, fixture.terrariums.referenceId];

    // A4a: Export preflight disk-full (statfs=0) -> BACKUP_EXPORT_DISK_FULL.
    const zeroStatfsFs = new Proxy(fs, {
      get(target, prop) {
        if (prop === 'statfsSync') {
          return () => ({ bsize: 4096n, bavail: 0n, blocks: 100000n, bfree: 0n, files: 1000n, ffree: 1000n });
        }
        const value = target[prop];
        return typeof value === 'function' ? value.bind(target) : value;
      }
    });
    const preflightRouter = mountRealBackupRouter(sourceEnv, {
      fs: zeroStatfsFs,
      createBackupArchiveToFile: opts => createBackupArchiveToFile({
        ...opts,
        ports: { ...(opts.ports || {}), fs: zeroStatfsFs }
      })
    });
    const createPreflight = await preflightRouter.client.post('/api/backup/export/jobs').send({
      format_version: 2,
      terrariums: allIds,
      categories: ['core', 'observations', 'reports', 'uploads', 'sensor_cache']
    });
    assert.equal(createPreflight.status, 202);
    let preflightJob = null;
    for (let i = 0; i < 100; i += 1) {
      const poll = await preflightRouter.client.get(`/api/backup/export/jobs/${createPreflight.body.job_id}`);
      if (['ready', 'failed'].includes(poll.body.status)) { preflightJob = poll.body; break; }
      await new Promise(resolve => setTimeout(resolve, 15));
    }
    assert.equal(preflightJob?.status, 'failed');
    assert.equal(preflightJob?.error?.code, 'BACKUP_EXPORT_DISK_FULL');
    assert.deepEqual(snapshotDirectoryHashes(sourceEnv.NOTES_DIR), notesSnapshotBefore);

    // A4b: Export runtime ENOSPC -> BACKUP_EXPORT_DISK_FULL + sample archive for A5.
    const runtimeRouter = mountRealBackupRouter(sourceEnv, {
      createBackupArchiveToFile: async () => {
        throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
      }
    });
    const createRuntime = await runtimeRouter.client.post('/api/backup/export/jobs').send({
      format_version: 2,
      terrariums: allIds,
      categories: ['core', 'observations', 'reports', 'uploads', 'sensor_cache']
    });
    assert.equal(createRuntime.status, 202);
    let runtimeJob = null;
    for (let i = 0; i < 100; i += 1) {
      const poll = await runtimeRouter.client.get(`/api/backup/export/jobs/${createRuntime.body.job_id}`);
      if (['ready', 'failed'].includes(poll.body.status)) { runtimeJob = poll.body; break; }
      await new Promise(resolve => setTimeout(resolve, 15));
    }
    assert.equal(runtimeJob?.status, 'failed');
    assert.equal(runtimeJob?.error?.code, 'BACKUP_EXPORT_DISK_FULL');

    // Generate one real selective archive to feed C09 disk-full subdrill.
    const sampleArchivePath = path.join(root, 'sample-export.zip');
    await createBackupArchiveToFile({
      notesDir: sourceEnv.NOTES_DIR,
      registry: JSON.parse(fs.readFileSync(path.join(sourceEnv.NOTES_DIR, 'terrariums.json'), 'utf8')),
      selection: { format_version: 2, terrariums: allIds, categories: ['core', 'observations', 'reports', 'uploads', 'sensor_cache'] },
      tmpPath: `${sampleArchivePath}.tmp`,
      destPath: sampleArchivePath,
      scratchDir: path.join(root, 'sample-export.d')
    });
    const c09Result = await runC09DiskFullSubdrill(root, sampleArchivePath);

    // A6a: Integrated C10 all-category cycle Track 1 ENOSPC latches without damaging Day 1.
    const c10DestA = privateDir(path.join(root, 'c10-t1-dest'));
    const c10CamA = privateDir(path.join(root, 'c10-t1-cam'));
    const c10StateA = path.join(root, 'c10-t1-state');
    const schedA = createSchedulerEnvironment({ sourceEnv, fixture, c09DestDir: c10DestA, cameraDestDir: c10CamA, stateDir: c10StateA });
    let t1Fail;
    try {
      let clockA = Date.parse('2026-12-07T02:05:00.000Z');
      let failTrack1Enospc = false;
      const svcA = schedA.buildService({
        nowFn: () => clockA,
        createArchive: async opts => {
          if (failTrack1Enospc) throw Object.assign(new Error('ENOSPC'), { code: 'BACKUP_EXPORT_DISK_FULL' });
          return createBackupArchiveToFile(opts);
        }
      });
      assert.equal((await svcA.runCycleIfDue({ trigger: 'scheduled' })).outcome, 'verified');
      const day1DestASnap = snapshotDirectoryHashes(c10DestA);
      const day1CamASnap = snapshotDirectoryHashes(c10CamA);

      failTrack1Enospc = true;
      clockA = Date.parse('2026-12-08T02:05:00.000Z');
      t1Fail = await svcA.runCycleIfDue({ trigger: 'scheduled' });
      assert.equal(t1Fail.outcome, 'failed');
      assert.equal(t1Fail.code, 'BACKUP_EXPORT_DISK_FULL');
      assert.equal(svcA.getStatus().latest_verified_cycle.scheduleDay, '2026-12-07');
      assert.equal((await svcA.runCycleIfDue({ trigger: 'scheduled' })).outcome, 'skipped_terminal');
      assert.deepEqual(snapshotDirectoryHashes(c10DestA), day1DestASnap);
      assert.deepEqual(snapshotDirectoryHashes(c10CamA), day1CamASnap);
    } finally {
      schedA.closeAuthority();
    }

    // A6b: Real C13 Python CLI capacity exhaustion (--min-free-bytes exceeding disk) inside C10 Track 2 preserves Day 1.
    const c10DestB = privateDir(path.join(root, 'c10-t2-dest'));
    const c10CamB = privateDir(path.join(root, 'c10-t2-cam'));
    const c10StateB = path.join(root, 'c10-t2-state');
    const schedB1 = createSchedulerEnvironment({ sourceEnv, fixture, c09DestDir: c10DestB, cameraDestDir: c10CamB, stateDir: c10StateB });
    let clockB = Date.parse('2026-12-07T02:05:00.000Z');
    try {
      assert.equal((await schedB1.buildService({ nowFn: () => clockB }).runCycleIfDue({ trigger: 'scheduled' })).outcome, 'verified');
    } finally {
      schedB1.closeAuthority();
    }
    const day1CamBSnap = snapshotDirectoryHashes(c10CamB);

    const schedB2 = createSchedulerEnvironment({
      sourceEnv,
      fixture,
      c09DestDir: c10DestB,
      cameraDestDir: c10CamB,
      stateDir: c10StateB,
      cameraOverrides: { minFreeBytes: Number.MAX_SAFE_INTEGER }
    });
    let t2Fail;
    try {
      clockB = Date.parse('2026-12-08T02:05:00.000Z');
      const svcB2 = schedB2.buildService({ nowFn: () => clockB });
      t2Fail = await svcB2.runCycleIfDue({ trigger: 'scheduled' });
      assert.equal(t2Fail.outcome, 'failed');
      assert.equal(t2Fail.code, 'INSUFFICIENT_SPACE');
      assert.equal(svcB2.getStatus().latest_verified_cycle.scheduleDay, '2026-12-07');
      const publishedPointsOnly = entries => entries.filter(item => item.path !== '.c13-backup.lock');
      assert.deepEqual(publishedPointsOnly(snapshotDirectoryHashes(c10CamB)), publishedPointsOnly(day1CamBSnap));
      assert.equal(runRawCameraCli(['verify', '--dest', c10CamB, '--all']).hashes_verified, true);
    } finally {
      schedB2.closeAuthority();
    }

    // A7: Missing authoritative source roots fail closed (empty TIMELAPSE_DIR, unavailable sensor authority, corrupt registry).
    const emptyCamSource = privateDir(path.join(root, 'empty-cam-source'));
    const emptyCamDest = privateDir(path.join(root, 'empty-cam-dest'));
    const emptyCamRes = runRawCameraCli([
      'backup', '--source-dir', emptyCamSource, '--dest', emptyCamDest,
      '--min-free-bytes', '0', '--min-free-inodes', '0'
    ], { expectFail: true });
    assert.equal(emptyCamRes.ok, false);
    assert.equal(emptyCamRes.code, 'SOURCE_EMPTY');

    const noAuthorityState = path.join(root, 'c10-no-auth-state');
    const noAuthorityDest = privateDir(path.join(root, 'c10-no-auth-dest'));
    const noAuthorityCam = privateDir(path.join(root, 'c10-no-auth-cam'));
    const noAuthSched = createSchedulerEnvironment({
      sourceEnv, fixture, c09DestDir: noAuthorityDest, cameraDestDir: noAuthorityCam, stateDir: noAuthorityState
    });
    let noAuthFail;
    try {
      noAuthFail = await noAuthSched.buildService({
        nowFn: () => Date.parse('2026-12-07T02:05:00.000Z'),
        sensorAuthorityAvailable: false
      }).runCycleIfDue({ trigger: 'scheduled' });
      assert.equal(noAuthFail.outcome, 'failed');
      assert.equal(noAuthFail.code, 'SENSOR_AUTHORITY_UNAVAILABLE');
      assert.equal(fs.readdirSync(noAuthorityDest).length, 0);
    } finally {
      noAuthSched.closeAuthority();
    }

    const corruptRegistryRoot = path.join(root, 'corrupt-reg-source');
    const corruptEnv = createNativeDataEnvironment(corruptRegistryRoot, { PI_API_URL: unreachablePiUrl });
    privateFile(path.join(corruptEnv.NOTES_DIR, 'terrariums.json'), '{not-valid-json');
    const corruptRouter = mountRealBackupRouter(corruptEnv);
    const corruptCreate = await corruptRouter.client.post('/api/backup/export/jobs').send({
      format_version: 2,
      terrariums: ['canopy-west'],
      categories: ['core']
    });
    assert.ok(corruptCreate.status >= 400, `Corrupt registry export must fail closed, got ${corruptCreate.status}`);

    const receipt = {
      drill: 'BW-C19-a-disk-full-and-missing-source',
      status: 'PASS',
      exportPreflightCode: preflightJob.error.code,
      exportRuntimeCode: runtimeJob.error.code,
      c09PreflightCode: c09Result.preflightCode,
      c09RuntimeCode: c09Result.runtimeCode,
      c10Track1DiskFullCode: t1Fail.code,
      c10Track2SpaceCode: t2Fail.code,
      missingCameraSourceCode: emptyCamRes.code,
      missingSensorAuthorityCode: noAuthFail.code,
      corruptRegistryStatus: corruptCreate.status,
      sourceNotesUnchanged: true,
      tempRootPath: root
    };
    assertRedacted({ ...receipt, tempRootPath: undefined }, [root]);
    return receipt;
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

module.exports = {
  runCaptureCrashAndMissingDestinationDrill,
  runCaptureDiskFullAndMissingSourceDrill
};
