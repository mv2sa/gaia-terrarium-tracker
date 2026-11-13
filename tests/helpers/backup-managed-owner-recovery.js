'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { decodeRecoveryCandidateSource } = require('../../lib/backup-recovery-artifact');
const { openEncryptedRestoreDataset } = require('../../lib/restore-encrypted-dataset');
const { restoreJobPaths } = require('../../lib/restore-jobs');
const { mountProductionOwnerBackup } = require('./backup-managed-owner-test-harness');

function fixedError(code) { return Object.assign(new Error(code), { code }); }
function digest(bytes) { return crypto.createHash('sha256').update(bytes).digest('hex'); }

async function verifyEncryptedArchive({ archivePath, recoveryBytes, expectedConfig, expectedRegistry, scratchParent }) {
  const handle = decodeRecoveryCandidateSource(Buffer.from(recoveryBytes));
  const passphrase = handle.material.toString('utf8');
  try {
    const archiveBytes = fs.readFileSync(archivePath);
    const dataset = await openEncryptedRestoreDataset({ archivePath, expectedSha256: digest(archiveBytes),
      expectedSize: archiveBytes.length, passphrase, scratchParent });
    try {
      const names = dataset.entries.map(entry => entry.name);
      let configMatches = false, registryMatches = false, secretAbsent = true;
      for (const entry of dataset.entries) {
        const bytes = await dataset.readEntryBuffer(entry.name);
        if (entry.name === 'notes/habitat/config.json') configMatches = bytes.equals(expectedConfig);
        if (entry.name === 'notes/terrariums.json') registryMatches = bytes.equals(expectedRegistry);
        secretAbsent = secretAbsent && !bytes.includes(handle.material);
        bytes.fill(0);
      }
      const authFilesAbsent = !names.some(name => name.startsWith('notes/auth/'));
      const protectedPathsAbsent = authFilesAbsent && !names.some(name => name.endsWith('.key') ||
        name.endsWith('.recovery.key') || name.endsWith('lifecycle.sqlite'));
      if (!configMatches || !registryMatches || !secretAbsent || !protectedPathsAbsent) {
        throw fixedError('C07_OWNER_ARCHIVE_FIDELITY_FAILED');
      }
      return { verified: true, entries: names.length, configSha256: digest(expectedConfig),
        registrySha256: digest(expectedRegistry), secretAbsent, protectedPathsAbsent, authFilesAbsent };
    } finally { await dataset.close(); }
  } finally { handle.release(); }
}

function nativeCookieFromLogin(response) {
  const cookie = response.headers?.['set-cookie']?.[0]?.split(';')[0];
  if (response.status !== 200 || typeof cookie !== 'string' || !/^tt_session=[A-Za-z0-9_%._-]+$/.test(cookie)) {
    throw fixedError('C07_OWNER_NATIVE_LOGIN_FAILED');
  }
  return cookie;
}

function writeFreshFailureEvidence(caseRoot, fixtures, error, phase, jobId, resourceCloseComplete,
  primaryFailureCode, safeFailureCode) {
  const destinationRelative = path.relative(caseRoot, fixtures.testDir);
  if (!destinationRelative || path.isAbsolute(destinationRelative) || destinationRelative.split(path.sep).includes('..')) {
    throw fixedError('C07_OWNER_FRESH_FAILURE_EVIDENCE_INVALID');
  }
  const authDir = path.join(fixtures.notesDir, 'auth');
  const record = {
    version: 1,
    phase,
    code: safeFailureCode(error),
    destinationRelative,
    destinationPreserved: fs.existsSync(fixtures.testDir),
    nativeAuthStatePresent: fs.existsSync(path.join(authDir, 'local-auth.json')),
    managedKeyRootPresent: fs.existsSync(path.join(authDir, 'backup-keys')),
    lifecycleRootPresent: fs.existsSync(path.join(authDir, 'backup-lifecycle')),
    cleanupComplete: false,
    resourcesClosed: resourceCloseComplete === true,
    ...(primaryFailureCode ? { primaryCode: primaryFailureCode } : {}),
    ...(typeof jobId === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(jobId)
      ? { restoreJobId: jobId } : {})
  };
  const bytes = Buffer.from(`${JSON.stringify(record)}\n`);
  try { fs.writeFileSync(path.join(caseRoot, 'fresh-failure-evidence.json'), bytes, { flag: 'wx', mode: 0o600 }); }
  catch (_) { throw fixedError('C07_OWNER_FRESH_FAILURE_EVIDENCE_WRITE_FAILED'); }
  finally { bytes.fill(0); }
  return record;
}

async function readStatus(client, headers) {
  const response = await client.get('/api/backup/keys/status').set(headers);
  if (response.status !== 200) throw fixedError('BACKUP_KEY_STATUS_FAILED');
  return response.body;
}

async function uploadRestoreArchive(client, headers, archivePath) {
  const response = await client.post('/api/backup/restore/jobs').set(headers).attach('archive', archivePath);
  if (response.status !== 201) throw fixedError('C07_OWNER_RESTORE_UPLOAD_FAILED');
  return response.body;
}

async function materialBody(mounted, job, recoveryText, sourceSha256, phase, password, freshGrant) {
  const request = { opId: crypto.randomUUID(), expectedRevision: 0, type: 'RESTORE_MATERIAL',
    jobId: job.id, sha256: job.sha256, phase, sourceSha256 };
  const grant = await freshGrant(mounted.client, mounted.headers(), password, request);
  return { recoveryFile: recoveryText, keyConfirmation: { request, grant } };
}

async function previewWithRecovery(mounted, job, recoveryText, sourceSha256, phase, password, freshGrant) {
  const body = await materialBody(mounted, job, recoveryText, sourceSha256, phase, password, freshGrant);
  return mounted.client.post(`/api/backup/restore/jobs/${job.id}/preview`)
    .set(mounted.headers()).send(body);
}

async function freshRestore({ caseRoot, handoffRoot, expectedMode, freshModelId, fixedNow,
  ownerPassword, createSourceFixture, freshGrant, safeFailureCode }) {
  if (fs.readdirSync(caseRoot).sort().join(',') !== 'expected-owner-restore.json,handoff') {
    throw fixedError('C07_OWNER_FRESH_INPUT_NOT_ISOLATED');
  }
  if (!fs.existsSync(path.join(handoffRoot, 'archive.zip')) || !fs.existsSync(path.join(handoffRoot, 'recovery.json')) ||
      fs.readdirSync(handoffRoot).sort().join(',') !== 'archive.zip,recovery.json') throw fixedError('C07_OWNER_HANDOFF_NOT_MINIMAL');
  if (process.env.C07_OWNER_INSTALL_ROOT || process.env.C07_OWNER_ORIGINAL_ROOT) throw fixedError('C07_OWNER_ORIGINAL_ROOT_VISIBLE');
  const archiveStat = fs.lstatSync(path.join(handoffRoot, 'archive.zip'));
  const recoveryStat = fs.lstatSync(path.join(handoffRoot, 'recovery.json'));
  if (!archiveStat.isFile() || archiveStat.isSymbolicLink() || archiveStat.uid !== process.getuid() ||
      (archiveStat.mode & 0o777) !== 0o600 || archiveStat.nlink !== 1 ||
      !recoveryStat.isFile() || recoveryStat.isSymbolicLink() || recoveryStat.uid !== process.getuid() ||
      (recoveryStat.mode & 0o777) !== 0o600 || recoveryStat.nlink !== 1) throw fixedError('C07_OWNER_HANDOFF_PERMISSIONS_INVALID');
  let mounted, recoveryBytes, recoveryText, material, expectedConfig, expectedRegistry;
  let phase = 'fixture-setup', jobId, outcome, failure, primaryFailureCode;
  let resourceCloseComplete = false;
  const expectedStat = fs.lstatSync(path.join(caseRoot, 'expected-owner-restore.json'));
  if (!expectedStat.isFile() || expectedStat.isSymbolicLink() || expectedStat.uid !== process.getuid() ||
      (expectedStat.mode & 0o777) !== 0o600 || expectedStat.nlink !== 1) throw fixedError('C07_OWNER_EXPECTED_BYTES_INVALID');
  const expected = JSON.parse(fs.readFileSync(path.join(caseRoot, 'expected-owner-restore.json'), 'utf8'));
  expectedConfig = Buffer.from(expected.configBase64, 'base64');
  expectedRegistry = Buffer.from(expected.registryBase64, 'base64');
  if (digest(expectedConfig) !== expected.configSha256 || digest(expectedRegistry) !== expected.registrySha256) {
    throw fixedError('C07_OWNER_EXPECTED_BYTES_INVALID');
  }
  const { fixtures } = createSourceFixture(`c07-owner-fresh-${expectedMode}`);
  try {
    fixtures.resetFixtures();
    fs.chmodSync(fixtures.testDir, 0o700);
    mounted = mountProductionOwnerBackup(fixtures, { modelId: freshModelId, now: fixedNow,
      deliveryDirName: 'fresh-recovery-delivery', backupOverrides: { crypto } });
    nativeCookieFromLogin(await mounted.loginOwner(mounted.client));
    const freshAuthStat = fs.lstatSync(path.join(fixtures.notesDir, 'auth', 'local-auth.json'));
    const freshAuthValid = freshAuthStat.isFile() && !freshAuthStat.isSymbolicLink() &&
      freshAuthStat.uid === process.getuid() && (freshAuthStat.mode & 0o777) === 0o600 && freshAuthStat.nlink === 1;
    const absentOriginalState = !fs.existsSync(path.join(fixtures.notesDir, 'auth', 'backup-keys')) &&
      !fs.existsSync(path.join(fixtures.notesDir, 'auth', 'backup-lifecycle'));
    if (!absentOriginalState || !freshAuthValid) throw fixedError('C07_OWNER_FRESH_INSTALL_HAS_KEY_STATE');
    const archivePath = path.join(handoffRoot, 'archive.zip');
    recoveryBytes = fs.readFileSync(path.join(handoffRoot, 'recovery.json'));
    recoveryText = recoveryBytes.toString('utf8');
    const sourceSha256 = digest(recoveryBytes);
    phase = 'upload';
    const job = await uploadRestoreArchive(mounted.client, mounted.headers(), archivePath);
    jobId = job.id;
    phase = 'preview';
    const preview = await previewWithRecovery(mounted, job, recoveryText, sourceSha256, 'preview', ownerPassword, freshGrant);
    if (expectedMode === 'wrong-pair') {
      if (preview.status !== 400 || preview.body.code !== 'RESTORE_AUTHENTICATION_FAILED' ||
          mounted.router.restoreJobs.get(job.id).status !== 'uploaded' ||
          fs.existsSync(path.join(fixtures.notesDir, 'habitat'))) throw fixedError('C07_OWNER_WRONG_PAIR_ACCEPTED');
      outcome = { ok: true, mode: 'wrong-pair', code: preview.body.code, noMutation: true,
        noOriginalLifecycle: absentOriginalState, recoverySha256: sourceSha256 };
    } else {
      if (preview.status !== 200 || preview.body.status !== 'previewed') throw fixedError('C07_OWNER_RECOVERY_PREVIEW_FAILED');
      phase = 'apply';
      const body = await materialBody(mounted, job, recoveryText, sourceSha256, 'apply', ownerPassword, freshGrant);
      const applied = await mounted.client.post(`/api/backup/restore/jobs/${job.id}/apply`)
        .set(mounted.headers()).send({ ...body, sha256: job.sha256, mode: 'additive' });
      if (applied.status !== 200 || applied.body.success !== true ||
          mounted.router.restoreJobs.get(job.id).status !== 'applied') throw fixedError('C07_OWNER_RECOVERY_APPLY_FAILED');
      const restoredConfig = fs.readFileSync(path.join(fixtures.notesDir, 'habitat', 'config.json'));
      const restoredRegistry = fs.readFileSync(path.join(fixtures.notesDir, 'terrariums.json'));
      if (!restoredConfig.equals(expectedConfig) || !restoredRegistry.equals(expectedRegistry)) {
        throw fixedError('C07_OWNER_RESTORED_CONTENT_MISMATCH');
      }
      const replay = await mounted.client.post(`/api/backup/restore/jobs/${job.id}/apply`)
        .set(mounted.headers()).send({ sha256: job.sha256, mode: 'additive' });
      if (replay.status !== 200 || replay.body.idempotent_replay !== true) throw fixedError('C07_OWNER_TERMINAL_APPLY_REPLAY_FAILED');
      const record = fs.readFileSync(restoreJobPaths(mounted.router.restoreStagingDir, job.id).recordPath, 'utf8');
      const secretHandle = decodeRecoveryCandidateSource(Buffer.from(recoveryBytes));
      material = secretHandle.material.toString('utf8');
      secretHandle.release();
      if (record.includes(material) || record.includes(recoveryText)) throw fixedError('C07_OWNER_RESTORE_JOB_SECRET_LEAK');
      recoveryText = undefined;
      const noOriginalLifecycle = absentOriginalState &&
        !fs.existsSync(path.join(fixtures.notesDir, 'auth', 'backup-keys')) &&
        !fs.existsSync(path.join(fixtures.notesDir, 'auth', 'backup-lifecycle'));
      outcome = { ok: true, mode: 'recovery', success: true, idempotentReplay: true,
        noOriginalLifecycle, modelIndependent: true, freshNativeAuth: freshAuthValid, recoverySha256: sourceSha256,
        archiveSha256: job.sha256, expectedConfigSha256: expected.configSha256,
        actualConfigSha256: digest(restoredConfig), expectedRegistrySha256: expected.registrySha256,
        actualRegistrySha256: digest(restoredRegistry), restoredFiles: applied.body.files_written?.length || 0 };
    }
  } catch (error) { failure = error; }
  finally {
    try { await mounted?.close(); resourceCloseComplete = true; }
    catch (_) {
      primaryFailureCode = failure ? safeFailureCode(failure) : undefined;
      failure = fixedError('C07_OWNER_FRESH_CLEANUP_UNCERTAIN');
    }
    if (failure) writeFreshFailureEvidence(caseRoot, fixtures, failure, phase, jobId,
      resourceCloseComplete, primaryFailureCode, safeFailureCode);
    recoveryBytes?.fill(0);
    recoveryText = undefined;
    material = undefined;
    expectedConfig?.fill(0);
    expectedRegistry?.fill(0);
  }
  if (failure) throw failure;
  return outcome;
}

module.exports = Object.freeze({ verifyEncryptedArchive, writeFreshFailureEvidence,
  uploadRestoreArchive, materialBody, previewWithRecovery, freshRestore });
