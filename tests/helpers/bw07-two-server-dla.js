'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const Database = require('better-sqlite3');
const { createPositiveClosureFixture } = require('./dla-closure-fixture');
const { createSensorLogicalSeriesV2Domain } = require('../../lib/sensor-logical-series-v2-domain');
const { canonicalBytes } = require('../../lib/sensor-logical-series-canonical');
const { createSensorAuthorityService } = require('../../lib/services/sensor-authority');
const { snapshotLogicalAuthorityForExport } = require('../../lib/sensor-logical-authority-export-maintenance');
const { hashSensorPayload } = require('../../lib/sensor-authority-canonical');
const { exportDla, restoreDla, openDla } = require('../../lib/sensor-authority-dla');
const { TARGET_DB_FILENAME } = require('../../lib/sensor-recovery-paths');
const { readVerifiedDlaIdentity } = require('../../lib/sensor-recovery-runtime/provenance');
const { computeDlaRoot, hashPrivateArtifactTree, deriveRestoreIdentity } = require('../../lib/sensor-recovery-runtime/provenance');
const { openDla: openReadonlyDla } = require('../../lib/sensor-authority-dla/open');

const EXPORT_OPERATION = '00000000-0000-4000-8000-000000000090';
const EXPORT_JOB = '00000000-0000-4000-8000-000000000091';
const RESTORE_JOB = '11111111-2222-4aaa-8bbb-555566667777';
const ARCHIVE_SHA256 = 'a'.repeat(64);
const EXPORT_CONTEXT = Object.freeze({
  source_fingerprint: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
  snapshot_time: '2030-01-01T00:00:00.000Z',
  export_operation_id: EXPORT_OPERATION,
  app_version: '1.2.3',
  terrariums: ['terra']
});

function mkdirPrivate(directory) {
  fs.mkdirSync(directory, { mode: 0o700 });
  fs.chmodSync(directory, 0o700);
}

function createBoundDlaFixture(sourceDb, root) {
  const id = Math.random().toString(16).slice(2);
  const artifactDir = path.join(root, `fixture-artifacts-${id}`);
  mkdirPrivate(artifactDir);
  const bindingDir = path.join(root, `fixture-restore-${id}`);
  mkdirPrivate(bindingDir);
  const dlaPath = path.join(bindingDir, TARGET_DB_FILENAME);
  sourceDb.exec(`VACUUM INTO '${dlaPath.replace(/'/g, "''")}'`);
  fs.chmodSync(dlaPath, 0o600);
  const dla = openReadonlyDla({ dbPath: dlaPath, Database, fs });
  const dlaRoot = computeDlaRoot(dla);
  fs.writeFileSync(path.join(artifactDir, 'archive-manifest.json'), JSON.stringify({
    contract_version: 'bw07-recovery-test-artifact-v1', fixture_nonce: id,
    sensor_authority: { version: 1, dla_root: dlaRoot }
  }), { mode: 0o600, flag: 'wx' });
  const artifact = hashPrivateArtifactTree(artifactDir, { fs });
  const restoreIdentity = deriveRestoreIdentity(artifact.archiveSha256);
  const finalDir = path.join(root, restoreIdentity.recoveryId);
  fs.renameSync(bindingDir, finalDir);
  const finalDlaPath = path.join(finalDir, TARGET_DB_FILENAME);
  fs.writeFileSync(path.join(finalDir, 'target-binding.json'), JSON.stringify({
    contract_version: 'sensor-recovery-target-binding-v1',
    recovery_id: restoreIdentity.recoveryId,
    job_id: restoreIdentity.jobId,
    archive_sha256: artifact.archiveSha256,
    bound_at_utc: '2026-10-04T12:00:00.000Z'
  }), { mode: 0o600, flag: 'wx' });
  fs.chmodSync(path.join(finalDir, 'target-binding.json'), 0o600);
  dla.close();
  const verifiedDla = openReadonlyDla({ dbPath: finalDlaPath, Database, fs });
  return { dla: verifiedDla, dlaPath: finalDlaPath,
    sourceIdentity: readVerifiedDlaIdentity(verifiedDla, finalDlaPath, { fs }),
    artifactSha256: artifact.archiveSha256, close: () => verifiedDla.close() };
}

function addActivationWatermark(dla, { activationId, nodeId, producerId, generationId, finalSequence, now = 1 }) {
  const digest = crypto.createHash('sha256').update(activationId).digest('hex');
  const receipt = crypto.createHash('sha256').update(`receipt:${activationId}`).digest('hex');
  dla.prepare('INSERT INTO sensor_activation_authorizations VALUES (?,?,?,?,?)')
    .run(activationId, nodeId, now + 1000, digest, now);
  dla.prepare('INSERT INTO sensor_activation_transitions VALUES (?,?,?,?,?,?,?)')
    .run(activationId, nodeId, digest, finalSequence, now, receipt, now);
  dla.prepare('INSERT INTO sensor_activation_old_watermarks VALUES (?,?,?,?)')
    .run(activationId, producerId, generationId, finalSequence);
}

function addPremapCheckpoint(dla, { operationId, activationId, now = 1 }) {
  const digest = 'f'.repeat(64);
  dla.prepare('INSERT INTO sensor_activation_authorizations VALUES (?,?,?,?,?)')
    .run(activationId, 'fixture-node', now + 1000, digest, now);
  dla.prepare('INSERT INTO sensor_activation_transitions VALUES (?,?,?,?,?,?,?)')
    .run(activationId, 'fixture-node', digest, 0, now, 'e'.repeat(64), now);
  dla.prepare(`INSERT INTO sensor_migration_checkpoints (
    checkpoint_rowid,operation_id,phase,parent_phase,artifact_role,metadata_sha256,snapshot_sha256,dry_run_id,
    source_namespace,source_timezone,dst_policy,allocation_policy_sha256,source_mapping_proof_sha256,
    premap_evidence_manifest_sha256,mapping_manifest_sha256,expected_ledger_root_sha256,report_sha256,
    sensor_samples_high_water,sensor_readings_row_count,sensor_readings_sorted_key_sha256,
    sensor_readings_secondary_row_count,sensor_readings_secondary_sorted_key_sha256,manifest_entry_count,
    chunk_entry_limit,activation_id,authorization_sha256,receipt_sha256,verification_root_sha256,committed_at_ms
  ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
    1, operationId, 'premap-retired', null, 'prefence_rehearsal', digest, digest, 'a'.repeat(64),
    'fixture', 'UTC', 'ambiguous-reject_nonexistent-reject', digest, digest, digest, digest, digest, digest,
    0, 0, digest, 0, digest, 0, null, activationId, digest, null, null, now
  );
}

function addSyntheticPremapExclusion(database) {
  const operationId = 'premap-loopback-fixture';
  const activationId = 'premap-loopback-activation';
  const artifactSha = crypto.createHash('sha256').update(activationId).digest('hex');
  const evidenceSha = 'f'.repeat(64);
  const event = database.prepare(`SELECT producer_id,generation_id,sequence,payload_hash,event_type
    FROM sensor_events WHERE producer_id='producer-a' AND generation_id='generation-a' AND sequence=1`).get();
  if (!event || event.event_type !== 'reading') throw new Error('premap fixture reading identity is missing');

  database.prepare(`INSERT INTO sensor_activation_authorizations
    (activation_id,node_id,expires_at,artifact,artifact_sha256,signature,signing_credential_id,created_at_ms)
    VALUES (?,?,?,?,?,?,?,?)`).run(
    activationId, 'node-a', 1000, '{}', artifactSha, 'a'.repeat(64), 'credential-a', 100
  );
  database.prepare(`INSERT INTO sensor_migration_checkpoints (
    operation_id,phase,parent_phase,artifact_role,metadata_sha256,snapshot_sha256,dry_run_id,
    source_namespace,source_timezone,dst_policy,allocation_policy_sha256,source_mapping_proof_sha256,
    premap_evidence_manifest_sha256,mapping_manifest_sha256,expected_ledger_root_sha256,report_sha256,
    sensor_samples_high_water,sensor_readings_row_count,sensor_readings_sorted_key_sha256,
    sensor_readings_secondary_row_count,sensor_readings_secondary_sorted_key_sha256,manifest_entry_count,
    chunk_entry_limit,activation_id,authorization_sha256,receipt_sha256,verification_root_sha256,committed_at_ms
  ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
    operationId, 'premap-retired', null, 'prefence_rehearsal', evidenceSha, evidenceSha, evidenceSha,
    'synthetic-loopback', 'UTC', 'ambiguous-reject_nonexistent-reject', evidenceSha, evidenceSha,
    evidenceSha, evidenceSha, evidenceSha, evidenceSha, 0, 1, evidenceSha, 0, evidenceSha, 1,
    null, activationId, artifactSha, null, null, 100
  );
  database.prepare(`INSERT INTO sensor_migration_premap_exclusions
    (producer_id,generation_id,sequence,payload_hash,event_type,operation_id,checkpoint_phase,
      premap_evidence_manifest_sha256,retired_at_ms)
    VALUES (?,?,?,?,?,?,?,?,?)`).run(
    event.producer_id, event.generation_id, event.sequence, event.payload_hash, event.event_type,
    operationId, 'premap-retired', evidenceSha, 100
  );
}

async function createExportRestoreMaterialization(root) {
  const fixture = createPositiveClosureFixture();
  addSyntheticPremapExclusion(fixture.v10Db);
  require('../../lib/sensor-authority-schema-v10').validateV10(fixture.v10Db);
  const authorityDir = path.join(root, 'authority');
  const snapshotParent = path.join(root, 'snapshots');
  const exportDir = path.join(root, 'archive');
  const recoveryRoot = path.join(root, 'restored');
  const protectedRoots = {
    authorityDir,
    notesDir: path.join(root, 'notes'),
    authDir: path.join(root, 'protected-auth')
  };
  for (const directory of [authorityDir, snapshotParent, exportDir, recoveryRoot,
    protectedRoots.notesDir, protectedRoots.authDir]) mkdirPrivate(directory);

  let source;
  let dla;
  let r1;
  const r1Path = path.join(root, 'runtime.sqlite');
  try {
    const sourcePath = path.join(authorityDir, 'source.sqlite');
    await fixture.v10Db.backup(sourcePath);
    fs.chmodSync(sourcePath, 0o600);
    const config = { enabled: true, runtimeSchema: 'v10', authorityDir, dbPath: sourcePath };
    const service = createSensorAuthorityService({
      config,
      openStore: () => new Database(sourcePath),
      hashPayload: hashSensorPayload,
      readCredentialSecret: () => Buffer.alloc(32, 0x41),
      randomBytes: size => Buffer.alloc(size, 0x42),
      validateTerrarium: () => true,
      now: () => 1000
    });
    source = await snapshotLogicalAuthorityForExport({
      config, service, Database, fs,
      operationId: EXPORT_OPERATION,
      jobId: EXPORT_JOB,
      snapshotParent
    });
    const expectedCoordinator = source.prepare(
      'SELECT * FROM sensor_writer_coordinator WHERE singleton=1'
    ).get();
    const companionBytes = canonicalBytes(createSensorLogicalSeriesV2Domain({
      database: fixture.v10Db,
      now: () => Date.parse(EXPORT_CONTEXT.snapshot_time)
    }).exportLogicalSeriesMetadataV2());
    const exported = exportDla({
      database: source,
      outputDir: exportDir,
      context: EXPORT_CONTEXT,
      companionBytes,
      expectedCoordinator,
      fs,
      Database
    });
    const chunks = new Map(exported.stagedFiles.map(file => [file.path, fs.readFileSync(file.filePath)]));
    const restored = await restoreDla({
      manifest: exported.sensorAuthority,
      readChunk: async entry => {
        const bytes = chunks.get(entry);
        if (!bytes) throw Object.assign(new Error('Missing exported DLA entry.'), { code: 'ENOENT' });
        return bytes;
      },
      recoveryRoot,
      archiveSha256: ARCHIVE_SHA256,
      jobId: RESTORE_JOB,
      protectedRoots,
      fs,
      Database
    });
    const dlaPath = path.join(recoveryRoot, restored.recoveryId, TARGET_DB_FILENAME);
    dla = openDla({ dbPath: dlaPath, Database, fs });
    return {
      fixture, source, dla, r1: null, sourcePath: path.join(authorityDir, 'source.sqlite'),
      archivePath: exportDir, dlaPath, r1Path, exported, restored,
      materialize() {
        const { materializeR1 } = require('../../lib/sensor-recovery-runtime');
        if (!fs.existsSync(r1Path)) {
          const descriptor = fs.openSync(r1Path, 'wx', 0o600);
          fs.closeSync(descriptor);
        }
        r1 = new Database(r1Path, { fileMustExist: true });
        const sourceIdentity = readVerifiedDlaIdentity(dla, this.dlaPath, { fs });
        const result = materializeR1({ dla, dlaPath: this.dlaPath, sourceIdentity, target: r1, Database, fs });
        this.r1 = r1;
        return result;
      },
      close() {
        if (this.r1 && this.r1.open) this.r1.close();
        if (dla && dla.open) dla.close();
        if (source && source.open) source.close();
        fixture.dlaDb.close();
        fixture.v10Db.close();
      }
    };
  } catch (error) {
    if (r1 && r1.open) r1.close();
    if (dla && dla.open) dla.close();
    if (source && source.open) source.close();
    fixture.dlaDb.close();
    fixture.v10Db.close();
    throw error;
  }
}

module.exports = {
  createExportRestoreMaterialization,
  createBoundDlaFixture,
  addActivationWatermark,
  addPremapCheckpoint
};
