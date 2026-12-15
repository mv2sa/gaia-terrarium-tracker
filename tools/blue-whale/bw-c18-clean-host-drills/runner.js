'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const {
  makeServerFixtureRoot,
  unusedPort,
  launchServer,
  stopServer
} = require('../../../tests/helpers/gaia-http-process');
const { encodeRecoveryCandidate } = require('../../../lib/backup-recovery-artifact');
const {
  sha256Hex,
  setupFreshOwner,
  confirmBackupKeyAction,
  operateBackupKey,
  downloadRecoveryKey,
  runExportJob,
  uploadRestoreArchive,
  previewRestoreJob,
  applyRestoreJob,
  abortRestoreJob
} = require('./http-client');
const {
  reserveUnreachablePiUrl,
  createNativeDataEnvironment,
  populateSourceInstallation,
  seedLiveSourceCareLedgers
} = require('./source-fixture');
const { snapshotDirectoryHashes, verifyRestoredInstallation } = require('./verify-restored');

const ALL_SIX_CATEGORIES = Object.freeze([
  'core',
  'observations',
  'reports',
  'uploads',
  'sensor_cache',
  'sensor_authority'
]);

function assertLoopbackOnly(child, port) {
  const portHex = Number(port).toString(16).toUpperCase().padStart(4, '0');
  const addresses = [];
  for (const table of ['tcp', 'tcp6']) {
    const rows = fs.readFileSync(`/proc/${child.pid}/net/${table}`, 'utf8').trim().split('\n').slice(1);
    for (const row of rows) {
      const fields = row.trim().split(/\s+/);
      const [address, localPort] = fields[1].split(':');
      if (localPort === portHex && fields[3] === '0A') addresses.push(address);
    }
  }
  assert.deepEqual(addresses, ['0100007F'], `Gaia drill server on port ${port} must bind loopback only`);
}

async function bootGaiaServer(env) {
  const port = await unusedPort();
  const fullEnv = { ...env, PORT: String(port) };
  const started = await launchServer(fullEnv);
  try {
    assertLoopbackOnly(started.child, port);
  } catch (err) {
    await stopServer(started.child).catch(() => {});
    throw err;
  }
  return {
    child: started.child,
    port,
    baseUrl: `http://127.0.0.1:${port}`,
    env: fullEnv
  };
}

function snapshotCleanHostState(cleanEnv) {
  return {
    notes: snapshotDirectoryHashes(cleanEnv.NOTES_DIR),
    recovery: snapshotDirectoryHashes(cleanEnv.SENSOR_RECOVERY_ROOT),
    authority: snapshotDirectoryHashes(cleanEnv.SENSOR_AUTHORITY_DIR),
    timelapse: snapshotDirectoryHashes(cleanEnv.TIMELAPSE_DIR),
    profiles: snapshotDirectoryHashes(cleanEnv.RESIDENT_PROFILE_AUTHORITY_DIR),
    state: snapshotDirectoryHashes(cleanEnv.EVERGREEN_INSTALLATION_STATE_DIR)
  };
}

async function provisionManagedKeyAndRecoveryFile({ client, password, modelId }) {
  const keyId = crypto.randomUUID();
  const exportId = crypto.randomUUID();
  await operateBackupKey(client, password, { opId: crypto.randomUUID(), expectedRevision: 0, type: 'INITIALIZE' });

  let status = (await client.requestJson('GET', '/api/backup/keys/status')).body;
  await operateBackupKey(client, password, {
    opId: crypto.randomUUID(),
    expectedRevision: status.revision,
    type: 'CREATE_CANDIDATE',
    keyId
  });

  status = (await client.requestJson('GET', '/api/backup/keys/status')).body;
  const exportReceipt = await operateBackupKey(client, password, {
    opId: crypto.randomUUID(),
    expectedRevision: status.revision,
    type: 'EXPORT_RECOVERY',
    keyId,
    exportId
  });

  status = (await client.requestJson('GET', '/api/backup/keys/status')).body;
  const recoveryBytes = await downloadRecoveryKey(
    client,
    password,
    exportReceipt.binding,
    exportId,
    status.revision
  );

  await operateBackupKey(client, password, {
    opId: crypto.randomUUID(),
    expectedRevision: status.revision,
    type: 'ACK_EXPORT',
    binding: exportReceipt.binding
  });

  status = (await client.requestJson('GET', '/api/backup/keys/status')).body;
  await operateBackupKey(client, password, {
    opId: crypto.randomUUID(),
    expectedRevision: status.revision,
    type: 'ACTIVATE_CANDIDATE',
    keyId
  });

  status = (await client.requestJson('GET', '/api/backup/keys/status')).body;
  const activeKey = status.keys.find(item => item.keyId === keyId && item.role === 'active');
  assert.ok(activeKey, 'Managed backup key must be active before encrypted export');
  return {
    recoveryBytes,
    encryptionSelection: {
      mode: 'managed-key',
      modelId,
      keyId,
      fingerprint: activeKey.fingerprint,
      expectedRevision: status.revision
    }
  };
}

async function buildRecoveryConfirmation(client, ownerPassword, job, phase, recoveryBytes) {
  const request = {
    opId: crypto.randomUUID(),
    expectedRevision: 0,
    type: 'RESTORE_MATERIAL',
    jobId: job.id,
    sha256: job.sha256,
    phase,
    sourceSha256: sha256Hex(recoveryBytes)
  };
  const grant = await confirmBackupKeyAction(client, ownerPassword, request);
  return {
    recoveryFile: recoveryBytes.toString('utf8'),
    keyConfirmation: { request, grant }
  };
}

async function runEncryptedNegativeDrills({ cleanClient, cleanOwner, cleanEnv, genuineJob, archiveBytes, genuineRecoveryBytes }) {
  const before = snapshotCleanHostState(cleanEnv);
  const verdicts = {};

  const missingKeyRes = await previewRestoreJob(cleanClient, genuineJob.id, {});
  assert.equal(missingKeyRes.status, 400);
  assert.equal(missingKeyRes.body?.code, 'BACKUP_KEY_INVALID_INPUT');
  assert.deepEqual(snapshotCleanHostState(cleanEnv), before, 'Missing-key failure must not mutate clean host');
  verdicts.missingKey = { status: missingKeyRes.status, code: missingKeyRes.body.code };

  const wrongPassRes = await previewRestoreJob(cleanClient, genuineJob.id, {
    passphrase: 'wrong-passphrase-for-bw-c18-drill!'
  });
  assert.equal(wrongPassRes.status, 400);
  assert.equal(wrongPassRes.body?.code, 'RESTORE_AUTHENTICATION_FAILED');
  assert.deepEqual(snapshotCleanHostState(cleanEnv), before, 'Wrong-passphrase failure must not mutate clean host');
  verdicts.wrongPassphrase = { status: wrongPassRes.status, code: wrongPassRes.body.code };

  const unrelatedMaterial = crypto.randomBytes(32).toString('base64url');
  const wrongRecoveryBytes = encodeRecoveryCandidate({
    modelId: '00000000-0000-4000-8000-000000080099',
    purpose: 'portable-backup',
    keyId: '00000000-0000-4000-8000-000000000899',
    fingerprint: sha256Hex(Buffer.from(unrelatedMaterial, 'utf8')),
    keyGeneration: 1,
    exportId: '00000000-0000-4000-8000-000000001899',
    exportGeneration: 1,
    descriptorVersion: 1
  }, unrelatedMaterial);
  const wrongRecoveryBody = await buildRecoveryConfirmation(
    cleanClient, cleanOwner.password, genuineJob, 'preview', wrongRecoveryBytes
  );
  const wrongRecoveryRes = await previewRestoreJob(cleanClient, genuineJob.id, wrongRecoveryBody);
  assert.equal(wrongRecoveryRes.status, 400);
  assert.equal(wrongRecoveryRes.body?.code, 'RESTORE_AUTHENTICATION_FAILED');
  assert.deepEqual(snapshotCleanHostState(cleanEnv), before, 'Wrong-recovery-file failure must not mutate clean host');
  verdicts.wrongRecoveryFile = { status: wrongRecoveryRes.status, code: wrongRecoveryRes.body.code };

  const tamperedBytes = Buffer.from(archiveBytes);
  const flipIndex = Math.floor(tamperedBytes.length / 2);
  tamperedBytes[flipIndex] ^= 0xff;
  const tamperedJob = await uploadRestoreArchive(cleanClient, 'tampered.zip', tamperedBytes);
  const tamperedConfirm = await buildRecoveryConfirmation(
    cleanClient, cleanOwner.password, tamperedJob, 'preview', genuineRecoveryBytes
  );
  const tamperedRes = await previewRestoreJob(cleanClient, tamperedJob.id, tamperedConfirm);
  assert.ok(tamperedRes.status === 400 || tamperedRes.status === 409, `Tampered archive must fail closed, got ${tamperedRes.status}`);
  assert.ok(
    ['RESTORE_AUTHENTICATION_FAILED', 'RESTORE_ARCHIVE_INVALID', 'CHECKSUM_MISMATCH', 'RESTORE_PREVIEW_FAILED']
      .includes(tamperedRes.body?.code),
    `Unexpected tampered archive failure code: ${tamperedRes.body?.code}`
  );
  const abortRes = await abortRestoreJob(cleanClient, tamperedJob.id);
  assert.equal(abortRes.status, 200);
  assert.equal(
    fs.existsSync(path.join(cleanEnv.BACKUP_RESTORE_STAGING_DIR, 'restore.lock')),
    false,
    'Aborting tampered restore job must not leave restore.lock behind'
  );
  assert.deepEqual(snapshotCleanHostState(cleanEnv), before, 'Tampered-archive failure must not mutate clean host');
  verdicts.tamperedArchive = { status: tamperedRes.status, code: tamperedRes.body.code };

  const terrariumCheck = await cleanClient.requestJson('GET', '/api/terrariums');
  assert.equal(terrariumCheck.body?.needs_setup, true);
  assert.deepEqual(terrariumCheck.body?.terrariums, []);
  return verdicts;
}

async function exportFromPopulatedSource({
  encrypted, root, sourceRoot, deliveryRoot, handoffRoot, unreachablePiUrl, terrariums, sourceOwner, onStage, state
}) {
  const modelId = '00000000-0000-4000-8000-000000018001';
  const sourceEnv = createNativeDataEnvironment(sourceRoot, {
    PI_API_URL: unreachablePiUrl,
    SENSOR_HISTORY_SOURCE: 'pi',
    SENSOR_AUTHORITY_ENABLED: '1',
    SENSOR_AUTHORITY_ARCHIVE_ENABLED: '1',
    ...(encrypted ? {
      BACKUP_KEY_MANAGEMENT_ENABLED: '1',
      BACKUP_KEY_MODEL_ID: modelId,
      BACKUP_KEY_RECOVERY_DELIVERY_DIR: deliveryRoot
    } : {})
  });
  const fixture = populateSourceInstallation(sourceEnv, terrariums);
  if (typeof onStage === 'function') await onStage('source_populated', { root, sourceRoot });

  state.sourceServer = await bootGaiaServer(sourceEnv);
  if (typeof onStage === 'function') {
    await onStage('source_server_started', { root, sourceRoot, pid: state.sourceServer.child.pid });
  }
  const { client: sourceClient } = await setupFreshOwner(state.sourceServer.baseUrl, sourceEnv.NOTES_DIR, sourceOwner);
  const seededCare = await seedLiveSourceCareLedgers(sourceClient, sourceEnv, fixture);

  let exportRequest = {
    format_version: 2,
    terrariums: [fixture.terrariums.primaryId, fixture.terrariums.secondaryId, fixture.terrariums.referenceId],
    categories: [...ALL_SIX_CATEGORIES]
  };
  if (encrypted) {
    const managed = await provisionManagedKeyAndRecoveryFile({
      client: sourceClient,
      password: sourceOwner.password,
      modelId
    });
    state.recoveryBytes = managed.recoveryBytes;
    fs.writeFileSync(path.join(handoffRoot, 'backup-recovery-key.json'), state.recoveryBytes, { mode: 0o600 });
    exportRequest = { ...exportRequest, encryption: managed.encryptionSelection };
  }

  const exported = await runExportJob(sourceClient, exportRequest);
  const archivePath = path.join(handoffRoot, 'archive.zip');
  fs.writeFileSync(archivePath, exported.buffer, { mode: 0o600 });

  const excludedCheckedOnSource = encrypted
    ? [...fixture.excludedPaths, ...fixture.encryptedExcludedPaths]
    : [...fixture.excludedPaths];
  for (const relPath of excludedCheckedOnSource) {
    assert.equal(
      fs.existsSync(path.join(sourceEnv.NOTES_DIR, relPath)),
      true,
      `Excluded path must exist on source before destruction: ${relPath}`
    );
  }
  const sourceSetupTokenSha256 = sha256Hex(fs.readFileSync(path.join(sourceEnv.NOTES_DIR, 'setup-token.txt')));
  const sourceLocalAuthSha256 = sha256Hex(fs.readFileSync(path.join(sourceEnv.NOTES_DIR, 'auth', 'local-auth.json')));

  await stopServer(state.sourceServer.child);
  state.sourceServer = null;
  fs.rmSync(sourceRoot, { recursive: true, force: true });
  if (fs.existsSync(deliveryRoot)) fs.rmSync(deliveryRoot, { recursive: true, force: true });
  assert.equal(fs.existsSync(sourceRoot), false, 'Source instance directory must be completely destroyed');
  if (typeof onStage === 'function') await onStage('source_destroyed', { root, sourceRoot });

  return {
    fixture,
    seededCare,
    archivePath,
    archiveSha256: exported.sha256,
    excludedCheckedOnSource,
    sourceSetupTokenSha256,
    sourceLocalAuthSha256
  };
}

async function restoreOnCleanHost({
  encrypted, cleanRoot, handoffRoot, archivePath, unreachablePiUrl, cleanOwner, fixture, state
}) {
  const cleanEnv = createNativeDataEnvironment(cleanRoot, {
    PI_API_URL: unreachablePiUrl,
    SENSOR_AUTHORITY_ENABLED: '0',
    SENSOR_AUTHORITY_ARCHIVE_ENABLED: '1'
  });
  state.cleanServer = await bootGaiaServer(cleanEnv);
  const { client: cleanClient } = await setupFreshOwner(state.cleanServer.baseUrl, cleanEnv.NOTES_DIR, cleanOwner);
  const cleanSetupTokenSha256Before = sha256Hex(fs.readFileSync(path.join(cleanEnv.NOTES_DIR, 'setup-token.txt')));

  const initialTerrariums = await cleanClient.requestJson('GET', '/api/terrariums');
  assert.equal(initialTerrariums.status, 200);
  assert.equal(initialTerrariums.body?.needs_setup, true);
  assert.deepEqual(initialTerrariums.body?.terrariums, []);

  if (encrypted) {
    const keyStatus = await cleanClient.requestJson('GET', '/api/backup/keys/status');
    assert.equal(keyStatus.status, 200);
    assert.equal(keyStatus.body?.state, 'disabled');
  }

  const archiveBytes = fs.readFileSync(archivePath);
  const restoreJob = await uploadRestoreArchive(cleanClient, 'archive.zip', archiveBytes);

  let negativeDrills = null;
  let previewBody = {};
  let applyPayload = { mode: 'additive', sha256: restoreJob.sha256 };
  if (encrypted) {
    const retainedRecovery = fs.readFileSync(path.join(handoffRoot, 'backup-recovery-key.json'));
    try {
      negativeDrills = await runEncryptedNegativeDrills({
        cleanClient, cleanOwner, cleanEnv, genuineJob: restoreJob, archiveBytes, genuineRecoveryBytes: retainedRecovery
      });
      previewBody = await buildRecoveryConfirmation(cleanClient, cleanOwner.password, restoreJob, 'preview', retainedRecovery);
      const applyConfirm = await buildRecoveryConfirmation(cleanClient, cleanOwner.password, restoreJob, 'apply', retainedRecovery);
      applyPayload = { ...applyPayload, ...applyConfirm };
    } finally {
      retainedRecovery.fill(0);
    }
  }

  const previewRes = await previewRestoreJob(cleanClient, restoreJob.id, previewBody);
  assert.equal(previewRes.status, 200, `Restore preview failed (${previewRes.status}): ${previewRes.rawText}`);
  assert.equal(previewRes.body?.preview?.checksum_verified, true);

  const applyRes = await applyRestoreJob(cleanClient, restoreJob.id, applyPayload);
  assert.equal(applyRes.status, 200, `Restore apply failed (${applyRes.status}): ${applyRes.rawText}`);
  assert.equal(applyRes.body?.success, true);
  assert.equal(
    fs.existsSync(path.join(cleanEnv.NOTES_DIR, fixture.terrariums.primaryId, '.keeper-reports')),
    false,
    'Restore apply must exclude derived .keeper-reports subtree'
  );

  await stopServer(state.cleanServer.child);
  state.cleanServer = null;
  return { cleanEnv, negativeDrills, applyBody: applyRes.body, cleanSetupTokenSha256Before };
}

async function runCleanHostDrill({ encrypted, terrariums = {}, onStage = null }) {
  const root = makeServerFixtureRoot(encrypted ? 'bw-c18-enc-' : 'bw-c18-plain-');
  const sourceRoot = path.join(root, 'source');
  const deliveryRoot = path.join(root, 'source-recovery-delivery');
  const handoffRoot = path.join(root, 'handoff');
  const cleanRoot = path.join(root, 'clean-host');

  const sourceOwner = {
    username: 'SourceDrillOwner',
    email: 'source-owner@bw-c18.test',
    password: 'source-host-owner-password-18!'
  };
  const cleanOwner = {
    username: 'CleanDrillOwner',
    email: 'clean-owner@bw-c18.test',
    password: 'clean-host-owner-password-18!'
  };
  const state = { sourceServer: null, cleanServer: null, restartedServer: null, recoveryBytes: null };

  try {
    fs.mkdirSync(handoffRoot, { recursive: true, mode: 0o700 });
    const unreachablePiUrl = await reserveUnreachablePiUrl();
    const exported = await exportFromPopulatedSource({
      encrypted, root, sourceRoot, deliveryRoot, handoffRoot, unreachablePiUrl, terrariums, sourceOwner, onStage, state
    });
    const restored = await restoreOnCleanHost({
      encrypted, cleanRoot, handoffRoot, archivePath: exported.archivePath,
      unreachablePiUrl, cleanOwner, fixture: exported.fixture, state
    });
    state.restartedServer = await bootGaiaServer(restored.cleanEnv);
    const verification = await verifyRestoredInstallation({
      baseUrl: state.restartedServer.baseUrl,
      cleanEnv: restored.cleanEnv,
      sourceRoot,
      sourceOwner,
      cleanOwner,
      fixture: exported.fixture,
      seededCare: exported.seededCare,
      applyBody: restored.applyBody,
      authProof: {
        sourceSetupTokenSha256: exported.sourceSetupTokenSha256,
        sourceLocalAuthSha256: exported.sourceLocalAuthSha256,
        cleanSetupTokenSha256Before: restored.cleanSetupTokenSha256Before
      },
      excludedCheckedOnSource: exported.excludedCheckedOnSource
    });
    return {
      drill: encrypted ? 'BW-C18-b' : 'BW-C18-a',
      status: 'PASS',
      encrypted,
      archiveSha256: exported.archiveSha256,
      categoriesExported: [...ALL_SIX_CATEGORIES],
      sourceDestroyed: true,
      cleanRestartVerified: true,
      negativeDrills: restored.negativeDrills,
      verification,
      tempRootPath: root
    };
  } finally {
    if (state.recoveryBytes) state.recoveryBytes.fill(0);
    await Promise.allSettled([
      state.restartedServer ? stopServer(state.restartedServer.child) : Promise.resolve(),
      state.cleanServer ? stopServer(state.cleanServer.child) : Promise.resolve(),
      state.sourceServer ? stopServer(state.sourceServer.child) : Promise.resolve()
    ]);
    fs.rmSync(root, { recursive: true, force: true });
  }
}

async function runPlainCleanHostDrill(options = {}) {
  return runCleanHostDrill({ ...options, encrypted: false });
}

async function runEncryptedCleanHostDrill(options = {}) {
  return runCleanHostDrill({ ...options, encrypted: true });
}

module.exports = {
  ALL_SIX_CATEGORIES,
  bootGaiaServer,
  snapshotCleanHostState,
  provisionManagedKeyAndRecoveryFile,
  buildRecoveryConfirmation,
  exportFromPopulatedSource,
  runPlainCleanHostDrill,
  runEncryptedCleanHostDrill
};
