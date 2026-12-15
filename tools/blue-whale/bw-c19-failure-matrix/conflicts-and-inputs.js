'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const { makeServerFixtureRoot, stopServer } = require('../../../tests/helpers/gaia-http-process');
const { createZipBuffer } = require('../../../lib/archive-helper');
const { createBackupArchiveToFile } = require('../../../lib/backup-export');
const { WIRE_FORMAT } = require('../../../lib/keeper-continuity-schema');
const { encodeRecoveryCandidate } = require('../../../lib/backup-recovery-artifact');
const { restoreLockPath } = require('../../../lib/restore-jobs');
const {
  sha256Hex,
  createLoopbackClient,
  setupFreshOwner,
  runExportJob,
  uploadRestoreArchive,
  previewRestoreJob,
  applyRestoreJob,
  abortRestoreJob
} = require('../bw-c18-clean-host-drills/http-client');
const {
  reserveUnreachablePiUrl,
  createNativeDataEnvironment,
  populateSourceInstallation,
  seedLiveSourceCareLedgers
} = require('../bw-c18-clean-host-drills/source-fixture');
const { snapshotDirectoryHashes } = require('../bw-c18-clean-host-drills/verify-restored');
const {
  bootGaiaServer,
  snapshotCleanHostState,
  buildRecoveryConfirmation,
  exportFromPopulatedSource
} = require('../bw-c18-clean-host-drills/runner');
const {
  privateDir,
  privateFile,
  runRawCameraCli,
  buildHostileRawZip,
  assertRedacted
} = require('./shared');

async function makeCustomZip(entries) {
  const { buffer } = await createZipBuffer(entries);
  return buffer;
}

function snapshotDurableDirHashes(rootDir) {
  if (!fs.existsSync(rootDir)) return [];
  const results = [];
  function walk(current) {
    for (const entry of fs.readdirSync(current, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.name === '.keeper-reports') continue;
      const fullPath = path.join(current, entry.name);
      if (entry.isDirectory()) walk(fullPath);
      else if (entry.isFile()) {
        results.push({
          path: path.relative(rootDir, fullPath),
          sha256: sha256Hex(fs.readFileSync(fullPath))
        });
      }
    }
  }
  walk(rootDir);
  return results;
}

function snapshotPopulatedHostState(hostEnv) {
  return {
    notes: snapshotDurableDirHashes(hostEnv.NOTES_DIR),
    recovery: snapshotDirectoryHashes(hostEnv.SENSOR_RECOVERY_ROOT),
    authority: snapshotDirectoryHashes(hostEnv.SENSOR_AUTHORITY_DIR),
    timelapse: snapshotDirectoryHashes(hostEnv.TIMELAPSE_DIR),
    profiles: snapshotDirectoryHashes(hostEnv.RESIDENT_PROFILE_AUTHORITY_DIR),
    state: snapshotDirectoryHashes(hostEnv.EVERGREEN_INSTALLATION_STATE_DIR)
  };
}

async function runInvalidInputsAndKeyMaterialDrill({ terrariums = {} } = {}) {
  const root = makeServerFixtureRoot('bw-c19c-inputs-');
  const sourceRoot = path.join(root, 'source');
  const deliveryRoot = path.join(root, 'delivery');
  const handoffRoot = privateDir(path.join(root, 'handoff'));
  const cleanRoot = path.join(root, 'clean-host');
  const sourceOwner = { username: 'C19cSrc', email: 'c19c-src@bw-c19.test', password: 'c19c-src-owner-password-19!' };
  const cleanOwner = { username: 'C19cClean', email: 'c19c-clean@bw-c19.test', password: 'c19c-clean-owner-password-19!' };
  const state = { sourceServer: null, cleanServer: null, recoveryBytes: null };

  try {
    const unreachablePiUrl = await reserveUnreachablePiUrl();
    const encryptedExport = await exportFromPopulatedSource({
      encrypted: true, root, sourceRoot, deliveryRoot, handoffRoot, unreachablePiUrl, terrariums, sourceOwner, state
    });
    const encryptedBytes = fs.readFileSync(encryptedExport.archivePath);
    const genuineRecovery = fs.readFileSync(path.join(handoffRoot, 'backup-recovery-key.json'));
    state.recoveryBytes = genuineRecovery;

    // Also build a clean plain v2 archive from a tiny isolated fixture.
    const plainSrcRoot = path.join(root, 'plain-src');
    const plainEnv = createNativeDataEnvironment(plainSrcRoot, { PI_API_URL: unreachablePiUrl });
    const plainFixture = populateSourceInstallation(plainEnv, {
      primaryId: 'cedar-north-1',
      primaryName: 'Cedar North One',
      secondaryId: 'granite-south-2',
      secondaryName: 'Granite South Two',
      referenceId: 'corridor-ref-0',
      referenceName: 'Corridor Reference'
    });
    const plainZipPath = path.join(handoffRoot, 'plain-v2.zip');
    await createBackupArchiveToFile({
      notesDir: plainEnv.NOTES_DIR,
      registry: JSON.parse(fs.readFileSync(path.join(plainEnv.NOTES_DIR, 'terrariums.json'), 'utf8')),
      selection: {
        format_version: 2,
        terrariums: [plainFixture.terrariums.primaryId],
        categories: ['core', 'observations']
      },
      tmpPath: `${plainZipPath}.tmp`,
      destPath: plainZipPath,
      scratchDir: path.join(root, 'plain-src.d')
    });
    const plainBytes = fs.readFileSync(plainZipPath);

    const cleanEnv = createNativeDataEnvironment(cleanRoot, {
      PI_API_URL: unreachablePiUrl,
      SENSOR_AUTHORITY_ENABLED: '0',
      SENSOR_AUTHORITY_ARCHIVE_ENABLED: '1'
    });
    state.cleanServer = await bootGaiaServer(cleanEnv);
    const { client } = await setupFreshOwner(state.cleanServer.baseUrl, cleanEnv.NOTES_DIR, cleanOwner);
    const before = snapshotCleanHostState(cleanEnv);
    const lockFile = restoreLockPath(cleanEnv.BACKUP_RESTORE_STAGING_DIR);

    // 1. Unauthenticated caller refused (401) across export, restore, and key endpoints.
    const unauthClient = createLoopbackClient(state.cleanServer.baseUrl);
    const unauthExport = await unauthClient.requestJson('POST', '/api/backup/export/jobs', { format_version: 2, terrariums: ['any'], categories: ['core'] });
    assert.equal(unauthExport.status, 401);
    const unauthKey = await unauthClient.requestJson('POST', '/api/backup/keys/confirm', { request: {}, password: 'x' });
    assert.equal(unauthKey.status, 401);

    // 2. Empty-registry export rejected with zero fallback.
    const emptyRegistryExport = await client.requestJson('POST', '/api/backup/export/jobs', {
      format_version: 2,
      terrariums: ['nonexistent-terrarium-bw-c19'],
      categories: ['core']
    });
    assert.equal(emptyRegistryExport.status, 400);
    assert.equal(emptyRegistryExport.body?.code, 'BACKUP_SELECTION_EMPTY_REGISTRY');

    // 3. Legacy buffered restore endpoints reject selective v2 archives (409 SELECTIVE_RESTORE_JOB_REQUIRED).
    const legacyDryRun = await client.uploadMultipart('/api/backup/restore/dry-run', 'archive', 'plain-v2.zip', plainBytes);
    assert.equal(legacyDryRun.status, 409);
    assert.equal(legacyDryRun.body?.code, 'SELECTIVE_RESTORE_JOB_REQUIRED');
    const legacyApply = await client.uploadMultipart('/api/backup/restore/apply', 'archive', 'plain-v2.zip', plainBytes);
    assert.equal(legacyApply.status, 409);
    assert.equal(legacyApply.body?.code, 'SELECTIVE_RESTORE_JOB_REQUIRED');

    // 4. Invalid / hostile archive uploads fail closed with zero host mutation.
    const hostileArchives = [
      { label: 'nonZipGarbage', bytes: Buffer.from('not-a-zip-file-payload-bw-c19', 'utf8') },
      { label: 'truncatedZip', bytes: plainBytes.subarray(0, Math.floor(plainBytes.length / 2)) },
      {
        label: 'checksumMismatch',
        bytes: await makeCustomZip([
          {
            name: 'backup-manifest.json',
            buffer: Buffer.from(JSON.stringify({
              format: WIRE_FORMAT,
              version: 1,
              default_terrarium: 'bad-sum',
              terrariums: [{ id: 'bad-sum', name: 'Bad Sum', role: 'animal', has_camera: false, has_sensors: false }],
              files: [{ path: 'notes/bad-sum/config.json', size: 12, sha256: 'a'.repeat(64) }]
            }), 'utf8')
          },
          { name: 'notes/bad-sum/config.json', buffer: Buffer.from('{"ok":false}', 'utf8') }
        ])
      },
      {
        label: 'unsupportedManifest',
        bytes: await makeCustomZip([
          { name: 'backup-manifest.json', buffer: Buffer.from(JSON.stringify({ format: WIRE_FORMAT, version: 99 }), 'utf8') }
        ])
      },
      {
        label: 'duplicateKeyManifest',
        bytes: await makeCustomZip([
          { name: 'backup-manifest.json', buffer: Buffer.from(`{"format":"${WIRE_FORMAT}","version":2,"version":2,"archive_scope":"selective"}`, 'utf8') }
        ])
      },
      { label: 'zipSlip', bytes: buildHostileRawZip(['../escape-bw-c19.txt']) },
      {
        label: 'symlinkEntry',
        bytes: buildHostileRawZip([{
          name: 'notes/link-escape',
          versionMadeBy: (3 << 8) | 20,
          externalFileAttributes: (0o120777 << 16) >>> 0
        }])
      },
      {
        label: 'authPathInjection',
        bytes: await makeCustomZip([
          {
            name: 'backup-manifest.json',
            buffer: Buffer.from(JSON.stringify({
              format: WIRE_FORMAT,
              version: 1,
              default_terrarium: 'auth-inj',
              terrariums: [{ id: 'auth-inj', name: 'Auth Inj', role: 'animal', has_camera: false, has_sensors: false }],
              files: [{ path: 'notes/setup-token.txt', size: 5, sha256: sha256Hex(Buffer.from('forged')) }]
            }), 'utf8')
          },
          { name: 'notes/setup-token.txt', buffer: Buffer.from('forged', 'utf8') }
        ])
      },
      {
        label: 'derivedKeeperReportsInjection',
        bytes: await makeCustomZip([
          {
            name: 'backup-manifest.json',
            buffer: Buffer.from(JSON.stringify({
              format: WIRE_FORMAT,
              version: 1,
              default_terrarium: 'rep-inj',
              terrariums: [{ id: 'rep-inj', name: 'Rep Inj', role: 'animal', has_camera: false, has_sensors: false }],
              files: [{ path: 'notes/rep-inj/.keeper-reports/latest.json', size: 2, sha256: sha256Hex(Buffer.from('{}')) }]
            }), 'utf8')
          },
          { name: 'notes/rep-inj/.keeper-reports/latest.json', buffer: Buffer.from('{}', 'utf8') }
        ])
      }
    ];

    const archiveVerdicts = {};
    for (const item of hostileArchives) {
      const job = await uploadRestoreArchive(client, `${item.label}.zip`, item.bytes);
      const preview = await previewRestoreJob(client, job.id, {});
      assert.ok(preview.status === 400 || preview.status === 409, `${item.label} must fail closed, got ${preview.status}`);
      assertRedacted(preview.body, [root, cleanRoot]);
      archiveVerdicts[item.label] = { status: preview.status, code: preview.body?.code || null };
      assert.equal((await abortRestoreJob(client, job.id)).status, 200);
    }
    assert.equal(archiveVerdicts.checksumMismatch.code, 'CHECKSUM_MISMATCH');
    assert.ok(['UNSUPPORTED_MANIFEST', 'PROTECTED_MANIFEST_INVALID'].includes(archiveVerdicts.unsupportedManifest.code));
    assert.equal(archiveVerdicts.duplicateKeyManifest.code, 'UNSUPPORTED_MANIFEST');

    // 5. Mandatory preview, confirmation hash, and mode validation on valid staged job.
    const plainJob = await uploadRestoreArchive(client, 'plain-v2.zip', plainBytes);
    const applyWithoutPreview = await applyRestoreJob(client, plainJob.id, { mode: 'additive', sha256: plainJob.sha256 });
    assert.equal(applyWithoutPreview.status, 409);
    assert.equal(applyWithoutPreview.body?.code, 'RESTORE_JOB_PREVIEW_REQUIRED');
    const badMode = await applyRestoreJob(client, plainJob.id, { mode: 'destructive', sha256: plainJob.sha256 });
    assert.equal(badMode.status, 400);
    assert.equal(badMode.body?.code, 'UNSUPPORTED_RESTORE_MODE');

    // Supplying recovery key material against a plain (unencrypted) archive must fail closed.
    const plainWithKeyBody = await buildRecoveryConfirmation(client, cleanOwner.password, plainJob, 'preview', genuineRecovery);
    const plainKeyMismatch = await previewRestoreJob(client, plainJob.id, plainWithKeyBody);
    assert.equal(plainKeyMismatch.status, 400);
    assert.equal(plainKeyMismatch.body?.code, 'BACKUP_KEY_MATERIAL_ARCHIVE_MISMATCH');
    assert.equal((await abortRestoreJob(client, plainJob.id)).status, 200);

    // 6. Expanded bad key material, confirmation binding, and single-use grant replay proofs.
    const encJob = await uploadRestoreArchive(client, 'encrypted-v2.zip', encryptedBytes);
    const shortPassRes = await previewRestoreJob(client, encJob.id, { passphrase: 'too-short' });
    assert.equal(shortPassRes.status, 400);
    assert.ok(['RESTORE_PASSPHRASE_INVALID', 'BACKUP_KEY_INVALID_INPUT'].includes(shortPassRes.body?.code));

    const newlinePassRes = await previewRestoreJob(client, encJob.id, { passphrase: 'valid-length-but-has\nnewline-19!' });
    assert.equal(newlinePassRes.status, 400);
    assert.ok(['RESTORE_PASSPHRASE_INVALID', 'BACKUP_KEY_INVALID_INPUT'].includes(newlinePassRes.body?.code));

    const malformedRecovery = Buffer.from('{"format":"not-a-recovery-key","broken":true}\n', 'utf8');
    const malformedBody = await buildRecoveryConfirmation(client, cleanOwner.password, encJob, 'preview', malformedRecovery);
    const malformedRes = await previewRestoreJob(client, encJob.id, malformedBody);
    assert.equal(malformedRes.status, 400);
    assert.ok(['BACKUP_KEY_RECOVERY_FILE_INVALID', 'BACKUP_KEY_INVALID_INPUT'].includes(malformedRes.body?.code));

    const wrongPurposeMaterial = crypto.randomBytes(32).toString('base64url');
    const wrongPurposeParsed = JSON.parse(encodeRecoveryCandidate({
      modelId: '00000000-0000-4000-8000-000000080111',
      purpose: 'portable-backup',
      keyId: '00000000-0000-4000-8000-000000000111',
      fingerprint: sha256Hex(Buffer.from(wrongPurposeMaterial, 'utf8')),
      keyGeneration: 1,
      exportId: '00000000-0000-4000-8000-000000001111',
      exportGeneration: 1,
      descriptorVersion: 1
    }, wrongPurposeMaterial).toString('utf8'));
    wrongPurposeParsed.purpose = 'wrong-purpose-scope';
    const wrongPurposeRecovery = Buffer.from(`${JSON.stringify(wrongPurposeParsed)}\n`, 'utf8');
    const wrongPurposeBody = await buildRecoveryConfirmation(client, cleanOwner.password, encJob, 'preview', wrongPurposeRecovery);
    const wrongPurposeRes = await previewRestoreJob(client, encJob.id, wrongPurposeBody);
    assert.equal(wrongPurposeRes.status, 400);
    assert.ok(['BACKUP_KEY_RECOVERY_FILE_INVALID', 'BACKUP_KEY_INVALID_INPUT'].includes(wrongPurposeRes.body?.code));

    const oversizedRecovery = Buffer.alloc(9 * 1024, 'x');
    const oversizedRequest = {
      opId: crypto.randomUUID(),
      expectedRevision: 0,
      type: 'RESTORE_MATERIAL',
      jobId: encJob.id,
      sha256: encJob.sha256,
      phase: 'preview',
      sourceSha256: sha256Hex(oversizedRecovery)
    };
    const oversizedConfirm = await client.requestJson('POST', '/api/backup/keys/confirm', {
      request: oversizedRequest,
      password: cleanOwner.password
    });
    assert.equal(oversizedConfirm.status, 200);
    const oversizedRes = await previewRestoreJob(client, encJob.id, {
      recoveryFile: oversizedRecovery.toString('utf8'),
      keyConfirmation: {
        request: oversizedRequest,
        grant: oversizedConfirm.body.grant
      }
    });
    assert.equal(oversizedRes.status, 400);
    assert.ok(['BACKUP_KEY_RECOVERY_FILE_INVALID', 'BACKUP_KEY_INVALID_INPUT'].includes(oversizedRes.body?.code));

    // Wrong Owner password on confirm refused (401).
    const wrongOwnerPwConfirm = await client.requestJson('POST', '/api/backup/keys/confirm', {
      request: {
        opId: crypto.randomUUID(),
        expectedRevision: 0,
        type: 'RESTORE_MATERIAL',
        jobId: encJob.id,
        sha256: encJob.sha256,
        phase: 'preview',
        sourceSha256: sha256Hex(genuineRecovery)
      },
      password: 'wrong-owner-password-for-confirm!'
    });
    assert.equal(wrongOwnerPwConfirm.status, 401);

    // Valid preview consumes its single-use grant; replaying that same grant must fail closed, and using a preview grant on apply must fail closed!
    const validPreviewBody = await buildRecoveryConfirmation(client, cleanOwner.password, encJob, 'preview', genuineRecovery);
    const validPreviewRes = await previewRestoreJob(client, encJob.id, validPreviewBody);
    assert.equal(validPreviewRes.status, 200);

    const replayPreviewRes = await previewRestoreJob(client, encJob.id, validPreviewBody);
    assert.equal(replayPreviewRes.status, 403);
    assert.ok(
      ['BACKUP_KEY_CONFIRMATION_REQUIRED', 'BACKUP_KEY_CONFIRMATION_INVALID'].includes(replayPreviewRes.body?.code),
      `Unexpected grant replay code: ${replayPreviewRes.body?.code}`
    );

    const freshPreviewGrantBody = await buildRecoveryConfirmation(client, cleanOwner.password, encJob, 'preview', genuineRecovery);
    const crossPhaseApplyRes = await applyRestoreJob(client, encJob.id, {
      mode: 'additive',
      sha256: encJob.sha256,
      ...freshPreviewGrantBody
    });
    assert.equal(crossPhaseApplyRes.status, 403);
    assert.equal(crossPhaseApplyRes.body?.code, 'BACKUP_KEY_CONFIRMATION_REQUIRED');

    assert.equal((await abortRestoreJob(client, encJob.id)).status, 200);
    assert.equal(fs.existsSync(lockFile), false, 'Aborting failed jobs must leave no restore.lock');
    assert.deepEqual(snapshotCleanHostState(cleanEnv), before, 'All invalid-input & bad-key attempts must leave clean host completely untouched');

    const receipt = {
      drill: 'BW-C19-c-invalid-inputs-and-bad-key-material',
      status: 'PASS',
      unauthExportStatus: unauthExport.status,
      emptyRegistryExportCode: emptyRegistryExport.body.code,
      legacyDryRunCode: legacyDryRun.body.code,
      archiveVerdicts,
      applyWithoutPreviewCode: applyWithoutPreview.body.code,
      plainKeyMismatchCode: plainKeyMismatch.body.code,
      malformedRecoveryCode: malformedRes.body.code,
      wrongPurposeRecoveryCode: wrongPurposeRes.body.code,
      wrongOwnerPasswordStatus: wrongOwnerPwConfirm.status,
      grantReplayCode: replayPreviewRes.body.code,
      crossPhaseGrantCode: crossPhaseApplyRes.body.code,
      zeroHostMutationVerified: true,
      tempRootPath: root
    };
    assertRedacted({ ...receipt, tempRootPath: undefined }, [root, sourceOwner.password, cleanOwner.password]);
    return receipt;
  } finally {
    if (state.recoveryBytes) state.recoveryBytes.fill(0);
    await Promise.allSettled([
      state.cleanServer ? stopServer(state.cleanServer.child) : Promise.resolve(),
      state.sourceServer ? stopServer(state.sourceServer.child) : Promise.resolve()
    ]);
    fs.rmSync(root, { recursive: true, force: true });
  }
}

async function runPopulatedHostConflictsDrill() {
  const root = makeServerFixtureRoot('bw-c19c-conflicts-');
  const targetRoot = path.join(root, 'target-host');
  const incomingRoot = path.join(root, 'incoming-src');
  const handoffRoot = privateDir(path.join(root, 'handoff'));
  const targetOwner = { username: 'C19cTarget', email: 'c19c-target@bw-c19.test', password: 'c19c-target-owner-password-19!' };
  const state = { targetServer: null };

  try {
    const unreachablePiUrl = await reserveUnreachablePiUrl();
    const targetEnv = createNativeDataEnvironment(targetRoot, {
      PI_API_URL: unreachablePiUrl,
      SENSOR_HISTORY_SOURCE: 'pi',
      SENSOR_AUTHORITY_ENABLED: '1',
      SENSOR_AUTHORITY_ARCHIVE_ENABLED: '1'
    });
    const targetFixture = populateSourceInstallation(targetEnv, {
      primaryId: 'canopy-west',
      primaryName: 'Canopy West Vivarium',
      secondaryId: 'basalt-east',
      secondaryName: 'Basalt East Terrarium',
      referenceId: 'hall-ambient',
      referenceName: 'Hall Ambient Reference'
    });
    state.targetServer = await bootGaiaServer(targetEnv);
    const { client } = await setupFreshOwner(state.targetServer.baseUrl, targetEnv.NOTES_DIR, targetOwner);
    await seedLiveSourceCareLedgers(client, targetEnv, targetFixture);

    // Unknown explicit terrarium export on populated host fails closed with zero default fallback.
    const unknownExport = await client.requestJson('POST', '/api/backup/export/jobs', {
      format_version: 2,
      terrariums: ['nonexistent-terrarium-bw-c19'],
      categories: ['core']
    });
    assert.equal(unknownExport.status, 400);
    assert.equal(unknownExport.body?.code, 'BACKUP_SELECTION_UNKNOWN_TERRARIUM');

    // Export an archive of target's own canopy-west enclosure (will conflict in additive mode and allow live-append test in overwrite mode).
    const collidingExport = await runExportJob(client, {
      format_version: 2,
      terrariums: ['canopy-west'],
      categories: ['core', 'observations', 'reports', 'uploads', 'sensor_cache']
    });
    const targetSnapBefore = snapshotPopulatedHostState(targetEnv);
    const lockFile = restoreLockPath(targetEnv.BACKUP_RESTORE_STAGING_DIR);

    // C1: Additive terrarium ID & file conflict on populated host -> 409 RESTORE_CONFLICT, lock released, zero mutation.
    const additiveJob = await uploadRestoreArchive(client, 'colliding.zip', collidingExport.buffer);
    const additivePreview = await previewRestoreJob(client, additiveJob.id, {});
    assert.equal(additivePreview.status, 200, `Additive preview failed (${additivePreview.status}): ${additivePreview.rawText}`);
    const additiveRes = await applyRestoreJob(client, additiveJob.id, { mode: 'additive', sha256: additiveJob.sha256 });
    assert.equal(additiveRes.status, 409);
    assert.equal(additiveRes.body?.code, 'RESTORE_CONFLICT');
    assert.ok((additiveRes.body?.terrarium_conflicts || []).includes('canopy-west'));
    assert.equal(fs.existsSync(lockFile), false);
    assert.deepEqual(snapshotPopulatedHostState(targetEnv), targetSnapBefore);

    // C2: Overwrite role conflict (existing animal 'canopy-west' vs incoming reference 'canopy-west') -> 409 RESTORE_ROLE_CONFLICT, zero mutation.
    const roleConflictZip = await makeCustomZip([
      {
        name: 'backup-manifest.json',
        buffer: Buffer.from(JSON.stringify({
          format: WIRE_FORMAT,
          version: 1,
          default_terrarium: 'canopy-west',
          terrariums: [{ id: 'canopy-west', name: 'Conflicting Role', role: 'reference', has_camera: false, has_sensors: true }],
          files: [{ path: 'notes/canopy-west/config.json', size: 17, sha256: sha256Hex(Buffer.from('{"role_flip":1}\n')) }]
        }), 'utf8')
      },
      { name: 'notes/canopy-west/config.json', buffer: Buffer.from('{"role_flip":1}\n', 'utf8') }
    ]);
    const roleJob = await uploadRestoreArchive(client, 'role-conflict.zip', roleConflictZip);
    assert.equal((await previewRestoreJob(client, roleJob.id, { mode: 'overwrite' })).status, 200);
    const roleRes = await applyRestoreJob(client, roleJob.id, { mode: 'overwrite', sha256: roleJob.sha256 });
    assert.equal(roleRes.status, 409);
    assert.equal(roleRes.body?.code, 'RESTORE_ROLE_CONFLICT');
    assert.equal(fs.existsSync(lockFile), false);
    assert.deepEqual(snapshotPopulatedHostState(targetEnv), targetSnapBefore);

    // C3: Camera-prefix collision (disjoint new enclosure sharing canopy-west's camera_prefix 'cw_') -> 409 CAMERA_PREFIX_REQUIRED before any write!
    const prefixConflictZip = await makeCustomZip([
      {
        name: 'backup-manifest.json',
        buffer: Buffer.from(JSON.stringify({
          format: WIRE_FORMAT,
          version: 1,
          default_terrarium: 'orchid-loft-8',
          terrariums: [{
            id: 'orchid-loft-8',
            name: 'Orchid Loft Eight',
            role: 'animal',
            has_camera: true,
            has_sensors: false,
            camera_prefix: 'cw_'
          }],
          files: [{ path: 'notes/orchid-loft-8/config.json', size: 13, sha256: sha256Hex(Buffer.from('{"prefix":1}\n')) }]
        }), 'utf8')
      },
      { name: 'notes/orchid-loft-8/config.json', buffer: Buffer.from('{"prefix":1}\n', 'utf8') }
    ]);
    const prefixJob = await uploadRestoreArchive(client, 'prefix-conflict.zip', prefixConflictZip);
    assert.equal((await previewRestoreJob(client, prefixJob.id, {})).status, 200);
    const prefixRes = await applyRestoreJob(client, prefixJob.id, { mode: 'additive', sha256: prefixJob.sha256 });
    assert.equal(prefixRes.status, 409);
    assert.equal(prefixRes.body?.code, 'CAMERA_PREFIX_REQUIRED');
    assert.equal(fs.existsSync(path.join(targetEnv.NOTES_DIR, 'orchid-loft-8')), false, 'Camera-prefix collision must block before creating any directory or file');
    assert.equal(fs.existsSync(lockFile), false);
    assert.deepEqual(snapshotPopulatedHostState(targetEnv), targetSnapBefore);

    // C4: Live observation append between preview and apply on overwrite job -> 409 RESTORE_CONFLICT preserving live care observation!
    const obsConflictJob = await uploadRestoreArchive(client, 'obs-conflict.zip', collidingExport.buffer);
    assert.equal((await previewRestoreJob(client, obsConflictJob.id, { mode: 'overwrite' })).status, 200);
    const liveNoteText = 'Live welfare check recorded after preview before apply';
    const liveNoteRes = await client.requestJson('POST', '/api/caretaker-note?terrarium=canopy-west', {
      date: '2026-10-15',
      note: liveNoteText
    });
    assert.equal(liveNoteRes.status, 200, `Live caretaker note append failed (${liveNoteRes.status}): ${liveNoteRes.rawText}`);

    const obsApplyRes = await applyRestoreJob(client, obsConflictJob.id, { mode: 'overwrite', sha256: obsConflictJob.sha256 });
    assert.equal(obsApplyRes.status, 409);
    assert.equal(obsApplyRes.body?.code, 'RESTORE_CONFLICT');
    const obsBytesAfter = fs.readFileSync(path.join(targetEnv.NOTES_DIR, targetFixture.observationRelPath), 'utf8');
    assert.equal(obsBytesAfter.includes(liveNoteText), true, 'Live caretaker observation appended after preview must be preserved verbatim');
    assert.equal((await abortRestoreJob(client, obsConflictJob.id)).status, 200);
    assert.equal(fs.existsSync(lockFile), false);

    // C5: Positive control on populated host — disjoint arbitrary new enclosure restores cleanly in additive mode without mutating existing enclosures!
    const incomingEnv = createNativeDataEnvironment(incomingRoot, { PI_API_URL: unreachablePiUrl });
    const incomingFixture = populateSourceInstallation(incomingEnv, {
      primaryId: 'moss-alcove-5',
      primaryName: 'Moss Alcove Five',
      secondaryId: 'quartz-step-6',
      secondaryName: 'Quartz Step Six',
      referenceId: 'north-ambient-9',
      referenceName: 'North Ambient Nine'
    });
    const incomingRegPath = path.join(incomingEnv.NOTES_DIR, 'terrariums.json');
    const incomingReg = JSON.parse(fs.readFileSync(incomingRegPath, 'utf8'));
    for (const item of incomingReg.terrariums) {
      if (item.id === 'moss-alcove-5') item.camera_prefix = 'ma5_';
    }
    fs.writeFileSync(incomingRegPath, `${JSON.stringify(incomingReg, null, 2)}\n`, { mode: 0o600 });
    const disjointZipPath = path.join(handoffRoot, 'disjoint.zip');
    await createBackupArchiveToFile({
      notesDir: incomingEnv.NOTES_DIR,
      registry: incomingReg,
      selection: { format_version: 2, terrariums: [incomingFixture.terrariums.primaryId], categories: ['core', 'observations', 'sensor_cache'] },
      tmpPath: `${disjointZipPath}.tmp`,
      destPath: disjointZipPath,
      scratchDir: path.join(root, 'disjoint.d')
    });
    const existingCanopyBefore = snapshotDurableDirHashes(path.join(targetEnv.NOTES_DIR, 'canopy-west'));
    const existingRefBefore = snapshotDurableDirHashes(path.join(targetEnv.NOTES_DIR, 'hall-ambient'));
    const disjointJob = await uploadRestoreArchive(client, 'disjoint.zip', fs.readFileSync(disjointZipPath));
    assert.equal((await previewRestoreJob(client, disjointJob.id, {})).status, 200);
    const disjointApply = await applyRestoreJob(client, disjointJob.id, { mode: 'additive', sha256: disjointJob.sha256 });
    assert.equal(disjointApply.status, 200, `Disjoint additive restore failed: ${disjointApply.rawText}`);
    assert.deepEqual(snapshotDurableDirHashes(path.join(targetEnv.NOTES_DIR, 'canopy-west')), existingCanopyBefore);
    assert.deepEqual(snapshotDurableDirHashes(path.join(targetEnv.NOTES_DIR, 'hall-ambient')), existingRefBefore);
    const listAfter = await client.requestJson('GET', '/api/terrariums');
    assert.deepEqual(
      listAfter.body.terrariums.map(t => t.id).sort(),
      ['basalt-east', 'canopy-west', 'hall-ambient', 'moss-alcove-5']
    );

    // C6: C14 raw camera 4-way merge conflict matrix (size_mismatch, sha256_mismatch, type_mismatch, parent_type_mismatch).
    const camSrc = privateDir(path.join(root, 'c14-src'));
    const camRepo = privateDir(path.join(root, 'c14-repo'));
    const camScratch = privateDir(path.join(root, 'c14-scratch'));
    const camTarget = privateDir(path.join(root, 'c14-target'));
    const jpegHeader = Buffer.from([0xff, 0xd8, 0xff, 0xe0]);
    const jpegTail = Buffer.from([0xff, 0xd9]);
    const frames = [
      ['2026/10/11/cw_20261011120000.jpg', Buffer.concat([jpegHeader, Buffer.from('frame-size-11'), jpegTail])],
      ['2026/10/12/cw_20261012120000.jpg', Buffer.concat([jpegHeader, Buffer.from('frame-sha-12A'), jpegTail])],
      ['2026/10/13/cw_20261013120000.jpg', Buffer.concat([jpegHeader, Buffer.from('frame-type-13'), jpegTail])],
      ['2026/10/14/cw_20261014120000.jpg', Buffer.concat([jpegHeader, Buffer.from('frame-pblk-14'), jpegTail])],
      ['2026/10/15/cw_20261015120000.jpg', Buffer.concat([jpegHeader, Buffer.from('frame-add-15'), jpegTail])]
    ];
    for (const [rel, bytes] of frames) privateFile(path.join(camSrc, rel), bytes);
    assert.equal(runRawCameraCli(['backup', '--source-dir', camSrc, '--dest', camRepo, '--min-free-bytes', '0', '--min-free-inodes', '0']).ok, true);
    assert.equal(runRawCameraCli(['restore-stage', '--dest', camRepo, '--scratch', camScratch, '--min-free-bytes', '0', '--min-free-inodes', '0']).ok, true);

    privateFile(path.join(camTarget, '2026/10/11/cw_20261011120000.jpg'), Buffer.from('short'));
    privateFile(path.join(camTarget, '2026/10/12/cw_20261012120000.jpg'), Buffer.concat([jpegHeader, Buffer.from('frame-sha-12B'), jpegTail]));
    privateDir(path.join(camTarget, '2026/10/13/cw_20261013120000.jpg'));
    privateFile(path.join(camTarget, '2026/10/14'), 'file-blocking-day-dir');
    const camTargetBefore = snapshotDirectoryHashes(camTarget);

    const camPreview = runRawCameraCli(['merge-preview', '--scratch', camScratch, '--target', camTarget]);
    assert.equal(camPreview.can_apply, false);
    assert.equal(camPreview.summary.conflict_count, 4);
    assert.deepEqual(
      camPreview.conflicts.map(c => c.reason).sort(),
      ['parent_type_mismatch', 'sha256_mismatch', 'size_mismatch', 'type_mismatch']
    );
    const camApply = runRawCameraCli([
      'merge-apply', '--scratch', camScratch, '--target', camTarget,
      '--confirm-plan', camPreview.plan_sha256, '--min-free-bytes', '0', '--min-free-inodes', '0'
    ], { expectFail: true });
    assert.equal(camApply.code, 'MERGE_CONFLICTS');
    assert.equal(fs.existsSync(path.join(camTarget, '2026/10/15/cw_20261015120000.jpg')), false, 'Conflicting merge must not partially apply sibling frames');
    assert.deepEqual(snapshotDirectoryHashes(camTarget), camTargetBefore);

    const receipt = {
      drill: 'BW-C19-c-populated-host-conflicts',
      status: 'PASS',
      unknownTerrariumCode: unknownExport.body.code,
      additiveConflictCode: additiveRes.body.code,
      roleConflictCode: roleRes.body.code,
      cameraPrefixConflictCode: prefixRes.body.code,
      liveObservationConflictCode: obsApplyRes.body.code,
      disjointAdditiveSucceeded: true,
      c14ConflictReasons: camPreview.conflicts.map(c => c.reason).sort(),
      c14ApplyCode: camApply.code,
      tempRootPath: root
    };
    assertRedacted({ ...receipt, tempRootPath: undefined }, [root, targetOwner.password]);
    return receipt;
  } finally {
    await Promise.allSettled([
      state.targetServer ? stopServer(state.targetServer.child) : Promise.resolve()
    ]);
    fs.rmSync(root, { recursive: true, force: true });
  }
}

module.exports = {
  runInvalidInputsAndKeyMaterialDrill,
  runPopulatedHostConflictsDrill
};
