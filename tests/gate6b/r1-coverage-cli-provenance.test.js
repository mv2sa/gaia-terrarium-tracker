'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const Database = require('better-sqlite3');
const { runCli } = require('../../scripts/sensor-recovery');
const { createDlaSchema } = require('../../lib/sensor-authority-dla/schema');
const { createBoundDlaFixture } = require('../helpers/bw07-two-server-dla');
const { materializeR1 } = require('../../lib/sensor-recovery-runtime/materialize');
const { R1_ADDITIVE_OBJECTS } = require('../../lib/sensor-recovery-runtime/schema');
const {
  createRecoveryRuntimeSchema,
  prepareRecovery,
  intakeAttestation,
  stageRecovery,
  activateRecovery,
  markReady
} = require('../../lib/sensor-recovery-runtime');
const { canonicalRecoveryArtifact, recoverySwitchDigests } = require('../../lib/sensor-recovery-canonical-artifacts');
const { signRecoveryEnvelope } = require('../../lib/sensor-recovery-canonical-transport');
const { canonicalBytes, sha256 } = require('../../lib/sensor-recovery-canonical-types');

async function createRig() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'r1-cov-cli-'));
  fs.chmodSync(root, 0o700);
  const source = new Database(':memory:');
  createDlaSchema(source);
  source.prepare('INSERT INTO sensor_producers VALUES (?,?,?,?,?)').run('p1', 'node-1', 'terra-1', 'temp', 1);
  const configText = '{"channel":0,"terrarium":"terra-1","label":"temp"}';
  const calibrationText = '{"temp_offset_c":0,"humidity_offset_pct":0}';
  const digest = text => sha256(Buffer.from(text));
  source.prepare('INSERT INTO sensor_config_revisions VALUES (?,?,?,?,?,?)')
    .run('cfg-1', 'terra-1', 'temp', configText, digest(configText), 1);
  source.prepare('INSERT INTO sensor_calibration_revisions VALUES (?,?,?,?,?,?)')
    .run('cal-1', 'terra-1', 'temp', calibrationText, digest(calibrationText), 1);
  source.prepare('INSERT INTO sensor_generations VALUES (?,?,?,?,?,?,?,?)')
    .run('p1', 'gen-1', 'terra-1', 'temp', 1, 'active', 'capture', 1);
  source.prepare('INSERT INTO sensor_generation_revisions VALUES (?,?,?,?,?)')
    .run('p1', 'gen-1', 'cfg-1', 'cal-1', 1);
  const bound = createBoundDlaFixture(source, root);
  const r1Path = path.join(path.dirname(bound.dlaPath), 'r1.sqlite');
  materializeR1({ dla: bound.dla, dlaPath: bound.dlaPath, sourceIdentity: bound.sourceIdentity,
    r1Path, Database, fs });
  const authDir = path.join(root, 'auth');
  fs.mkdirSync(authDir, { mode: 0o700 });
  const protectedRoots = {};
  for (const key of ['authorityDir', 'notesDir', 'authDir']) {
    protectedRoots[key] = path.join(root, `protected-${key}`);
    fs.mkdirSync(protectedRoots[key], { mode: 0o700 });
  }
  const config = { id: 'cfg-1', sha256: digest(configText), payload_hex: Buffer.from(configText).toString('hex') };
  const calibration = { id: 'cal-1', sha256: digest(calibrationText), payload_hex: Buffer.from(calibrationText).toString('hex') };
  const owner = {
    contract_version: 'bw07-recovery-owner-input-v1',
    recovery_id: bound.sourceIdentity.recoveryId,
    recovery_root_id: '11111111-1111-4111-8111-111111111111',
    installation_id: '22222222-2222-4222-8222-222222222222',
    archive_sha256: bound.sourceIdentity.archiveSha256,
    dla_root_sha256: bound.sourceIdentity.dlaRootSha256,
    endpoint: 'https://recovery.invalid',
    nodes: [{ node_id: 'node-1', fresh_credential_id: 'cred-1',
      operation_id: '33333333-3333-4333-8333-333333333333',
      scopes: [{ terrarium_id: 'terra-1', label: 'temp', max_archived_fence: 1,
        config_revision: config, calibration_revision: calibration }] }]
  };
  const ownerPath = path.join(root, 'owner.json');
  fs.writeFileSync(ownerPath, JSON.stringify(owner), { mode: 0o600, flag: 'wx' });
  const confirm = `${bound.sourceIdentity.recoveryId}:${bound.sourceIdentity.dlaRootSha256}:${bound.sourceIdentity.archiveSha256}`;
  return {
    root, source, bound, r1Path, authDir, protectedRoots, owner, ownerPath, confirm,
    close() { bound.close(); source.close(); fs.rmSync(root, { recursive: true, force: true }); }
  };
}

function prepareArgs(rig) {
  return ['prepare', `--r1-db=${rig.r1Path}`, `--dla-db=${rig.bound.dlaPath}`,
    `--owner-input=${rig.ownerPath}`, `--auth-dir=${rig.authDir}`,
    `--protected-roots=${JSON.stringify(rig.protectedRoots)}`, '--apply', `--confirm=${rig.confirm}`];
}

describe('R1 coverage: CLI materialization proof validation', () => {
  test('malformed, wrong-shape, and digest-divergent proof rows refuse Prepare before key creation', async () => {
    const rig = await createRig();
    try {
      const baseline = new Database(rig.r1Path);
      const originalProof = baseline.prepare('SELECT materialization_proof_blob FROM sensor_recovery_owner_input WHERE singleton=1').get().materialization_proof_blob;
      baseline.close();
      const db = new Database(rig.r1Path);
      db.exec('DROP TRIGGER sensor_recovery_owner_input_no_update');
      db.prepare('UPDATE sensor_recovery_owner_input SET materialization_proof_blob=?').run('{');
      db.exec(R1_ADDITIVE_OBJECTS.sensor_recovery_owner_input_no_update);
      db.close();
      await expect(runCli(prepareArgs(rig))).rejects.toThrow(/materialization provenance is corrupt/);
      expect(fs.existsSync(path.join(rig.authDir, 'cred-1.key'))).toBe(false);

      const shapeDb = new Database(rig.r1Path);
      shapeDb.exec('DROP TRIGGER sensor_recovery_owner_input_no_update');
      shapeDb.prepare('UPDATE sensor_recovery_owner_input SET materialization_proof_blob=?').run('{}');
      shapeDb.exec(R1_ADDITIVE_OBJECTS.sensor_recovery_owner_input_no_update);
      shapeDb.close();
      await expect(runCli(prepareArgs(rig))).rejects.toThrow(/materialization provenance fields are invalid/);

      const digestDb = new Database(rig.r1Path);
      digestDb.exec('DROP TRIGGER sensor_recovery_owner_input_no_update');
      const proof = JSON.parse(originalProof);
      proof.archive_sha256 = 'f'.repeat(64);
      const encoded = canonicalBytes(proof);
      digestDb.prepare('UPDATE sensor_recovery_owner_input SET materialization_proof_blob=?,materialization_proof_sha256=?')
        .run(encoded.toString('utf8'), sha256(encoded));
      digestDb.exec(R1_ADDITIVE_OBJECTS.sensor_recovery_owner_input_no_update);
      digestDb.close();
      await expect(runCli(prepareArgs(rig))).rejects.toThrow(/materialization provenance verification failed/);
    } finally { rig.close(); }
  });

  test('proof cannot substitute another recovery ID and READY cannot substitute Owner roots', async () => {
    const rig = await createRig();
    try {
      const missingPairPath = path.join(rig.root, 'missing-owner-pair.json');
      const missingAttPath = path.join(rig.root, 'missing-owner-attestation.json');
      fs.writeFileSync(missingPairPath, '{}', { mode: 0o600 });
      fs.writeFileSync(missingAttPath, '{}', { mode: 0o600 });
      await expect(runCli(['stage', `--r1-db=${rig.r1Path}`, `--dla-db=${rig.bound.dlaPath}`,
        `--pair=${missingPairPath}`, `--attestation=${missingAttPath}`, `--auth-dir=${rig.authDir}`,
        `--protected-roots=${JSON.stringify(rig.protectedRoots)}`, '--apply', `--confirm=${rig.confirm}`]))
        .rejects.toThrow(/no verified Owner recovery identity/);

      const db = new Database(rig.r1Path);
      db.exec('DROP TRIGGER sensor_recovery_owner_input_no_update');
      const row = db.prepare('SELECT materialization_proof_blob FROM sensor_recovery_owner_input WHERE singleton=1').get();
      const proof = JSON.parse(row.materialization_proof_blob);
      proof.recovery_id = 'f'.repeat(32);
      const encoded = canonicalBytes(proof);
      db.prepare('UPDATE sensor_recovery_owner_input SET materialization_proof_blob=?,materialization_proof_sha256=?')
        .run(encoded.toString('utf8'), sha256(encoded));
      db.exec(R1_ADDITIVE_OBJECTS.sensor_recovery_owner_input_no_update);
      db.close();
      await expect(runCli(prepareArgs(rig))).rejects.toThrow(/source identity differs from its materialization proof/);

      const ownerDb = new Database(rig.r1Path);
      ownerDb.exec('DROP TRIGGER sensor_recovery_owner_input_no_update');
      const validIdentityProof = JSON.parse(ownerDb.prepare('SELECT materialization_proof_blob FROM sensor_recovery_owner_input').get().materialization_proof_blob);
      validIdentityProof.recovery_id = rig.bound.sourceIdentity.recoveryId;
      const proofBytes = canonicalBytes(validIdentityProof);
      ownerDb.prepare('UPDATE sensor_recovery_owner_input SET materialization_proof_blob=?,materialization_proof_sha256=?')
        .run(proofBytes.toString('utf8'), sha256(proofBytes));
      const wrongOwner = { ...rig.owner, archive_sha256: 'e'.repeat(64) };
      const validated = require('../../lib/sensor-recovery-canonical-context').unwrapAndValidateOwnerInput(wrongOwner);
      ownerDb.prepare('UPDATE sensor_recovery_owner_input SET owner_input_blob=?,owner_input_sha256=?')
        .run(validated.bytes.toString('utf8'), validated.sha256);
      ownerDb.exec(R1_ADDITIVE_OBJECTS.sensor_recovery_owner_input_no_update);
      ownerDb.close();
      const pairPath = path.join(rig.root, 'pair.json');
      const attPath = path.join(rig.root, 'attestation.json');
      fs.writeFileSync(pairPath, '{}', { mode: 0o600 });
      fs.writeFileSync(attPath, '{}', { mode: 0o600 });
      await expect(runCli(['stage', `--r1-db=${rig.r1Path}`, `--dla-db=${rig.bound.dlaPath}`,
        `--pair=${pairPath}`, `--attestation=${attPath}`, `--auth-dir=${rig.authDir}`,
        `--protected-roots=${JSON.stringify(rig.protectedRoots)}`, '--apply', `--confirm=${rig.confirm}`]))
        .rejects.toThrow(/R1 source identity differs|Owner input differs|pinned R1 provenance/);
    } finally { rig.close(); }
  });

  test('Prepare, Stage, Activate, and READY require their private DLA provenance input', async () => {
    const rig = await createRig();
    try {
      const blankPath = path.join(rig.root, 'unmaterialized-r1.sqlite');
      const blank = new Database(blankPath);
      createRecoveryRuntimeSchema(blank);
      blank.close();
      fs.chmodSync(blankPath, 0o600);
      await expect(runCli(['prepare', `--r1-db=${blankPath}`, `--dla-db=${rig.bound.dlaPath}`, `--owner-input=${rig.ownerPath}`,
        `--auth-dir=${rig.authDir}`, `--protected-roots=${JSON.stringify(rig.protectedRoots)}`,
        '--apply', `--confirm=${rig.confirm}`]))
        .rejects.toThrow(/no verified materialization provenance/);

      await expect(runCli(['prepare', `--r1-db=${rig.r1Path}`, `--owner-input=${rig.ownerPath}`,
        `--auth-dir=${rig.authDir}`, `--protected-roots=${JSON.stringify(rig.protectedRoots)}`,
        '--apply', `--confirm=${rig.confirm}`]))
        .rejects.toThrow(/Prepare apply requires the verified source DLA database/);

      const pairPath = path.join(rig.root, 'pair-no-dla.json');
      const attPath = path.join(rig.root, 'att-no-dla.json');
      const authPath = path.join(rig.root, 'auth-no-dla.json');
      const receiptPath = path.join(rig.root, 'receipt-no-dla.json');
      for (const file of [pairPath, attPath, authPath, receiptPath]) fs.writeFileSync(file, '{}', { mode: 0o600 });
      await expect(runCli(['stage', `--r1-db=${rig.r1Path}`, `--pair=${pairPath}`, `--attestation=${attPath}`,
        `--auth-dir=${rig.authDir}`, `--protected-roots=${JSON.stringify(rig.protectedRoots)}`,
        '--apply', `--confirm=${rig.confirm}`]))
        .rejects.toThrow(/Stage apply requires the verified source DLA database/);
      await expect(runCli(['activate', `--r1-db=${rig.r1Path}`, `--pair=${pairPath}`, `--attestation=${attPath}`,
        `--authorization=${authPath}`, `--receipt=${receiptPath}`, `--auth-dir=${rig.authDir}`,
        `--protected-roots=${JSON.stringify(rig.protectedRoots)}`, '--apply', `--confirm=${rig.confirm}`]))
        .rejects.toThrow(/Activate apply requires the verified source DLA database/);

      const r1 = new Database(rig.r1Path);
      prepareRecovery({ r1, dla: rig.bound.dla, ownerInput: rig.owner,
        authDir: rig.authDir, fs, randomBytes: () => Buffer.alloc(32, 0x22), now: 10 });
      r1.close();
      await expect(runCli(['ready', `--r1-db=${rig.r1Path}`, `--recovery-id=${rig.bound.sourceIdentity.recoveryId}`,
        `--dla-root-sha256=${rig.bound.sourceIdentity.dlaRootSha256}`,
        `--archive-sha256=${rig.bound.sourceIdentity.archiveSha256}`,
        `--protected-roots=${JSON.stringify(rig.protectedRoots)}`, '--apply', `--confirm=${rig.confirm}`]))
        .rejects.toThrow(/Ready apply requires the verified source DLA database/);
    } finally { rig.close(); }
  });

  test('restore refuses every supplied identity component that diverges from artifact bytes', async () => {
    const rig = await createRig();
    try {
      const archiveDir = path.join(rig.root, 'identity-archive');
      fs.mkdirSync(archiveDir, { mode: 0o700 });
      fs.writeFileSync(path.join(archiveDir, 'archive-manifest.json'), JSON.stringify({
        sensor_authority: { dla_root: 'c'.repeat(64) }
      }), { mode: 0o600 });
      const args = ['restore-dla', `--archive-dir=${archiveDir}`, `--recovery-root=${rig.root}`];
      const dry = await runCli(args);
      const mismatches = [
        `--recovery-id=${'f'.repeat(32)}`,
        `--job-id=ffffffff-ffff-4fff-8fff-ffffffffffff`,
        `--archive-sha256=${'f'.repeat(64)}`,
        `--dla-root-sha256=${'f'.repeat(64)}`
      ];
      for (const option of mismatches) {
        await expect(runCli([...args, option])).rejects.toThrow(/Supplied restore identity differs from verified archive bytes/);
      }
      expect(dry.expectedBinding.recoveryId).toMatch(/^[0-9a-f]{32}$/);
    } finally { rig.close(); }
  });

  test('restore apply rejects archives with no verified DLA root before invoking restore', async () => {
    const rig = await createRig();
    try {
      const archiveDir = path.join(rig.root, 'rootless-archive');
      fs.mkdirSync(archiveDir, { mode: 0o700 });
      fs.writeFileSync(path.join(archiveDir, 'archive-manifest.json'), JSON.stringify({ version: 1 }), { mode: 0o600 });
      let invoked = false;
      await expect(runCli(['restore-dla', `--archive-dir=${archiveDir}`, `--recovery-root=${rig.root}`], {
        restoreDla: async () => { invoked = true; }
      })).rejects.toThrow(/verified DLA root/);
      expect(invoked).toBe(false);
    } finally { rig.close(); }
  });

  test('Prepare fails closed if the source provenance ledger API is unavailable', async () => {
    const rig = await createRig();
    try {
      const ledgerPath = '../../lib/sensor-recovery-runtime/ledger';
      const actualLedger = jest.requireActual(ledgerPath);
      jest.doMock(ledgerPath, () => ({ ...actualLedger,
        readRecoveryProvenance: undefined, assertRecoveryProvenance: undefined }));
      let isolatedScript;
      jest.isolateModules(() => { isolatedScript = require('../../scripts/sensor-recovery'); });
      await expect(isolatedScript.runCli(prepareArgs(rig)))
        .rejects.toThrow(/source provenance ledger API is unavailable/);
    } finally {
      jest.dontMock('../../lib/sensor-recovery-runtime/ledger');
      rig.close();
    }
  });

  test('READY CLI can revalidate an already-ready empty-prefix recovery against its source DLA', async () => {
    const rig = await createRig();
    try {
      const secret = Buffer.alloc(32, 0x5b);
      const r1 = new Database(rig.r1Path);
      const prepared = prepareRecovery({ r1, dla: rig.bound.dla, ownerInput: rig.owner,
        authDir: rig.authDir, fs, randomBytes: () => secret, now: 10 });
      const pair = prepared.pairArtifacts['node-1'];
      const p = pair.value;
      const scope = p.scopes[0];
      const oldPointer = { terrarium_id: scope.terrarium_id, label: scope.label,
        producer_id: 'p1', generation_id: 'gen-1', fence: 1,
        config_revision: scope.config_revision, calibration_revision: scope.calibration_revision };
      const att = canonicalRecoveryArtifact({
        contract_version: 'bw07-recovery-attestation-v1',
        recovery_id: p.recovery_id, recovery_root_id: p.recovery_root_id, installation_id: p.installation_id,
        archive_sha256: p.archive_sha256, dla_root_sha256: p.dla_root_sha256,
        owner_input_sha256: p.owner_input_sha256, endpoint: p.endpoint, node_id: 'node-1',
        fresh_credential_id: 'cred-1', operation_id: p.operation_id, state: 'attested', nonce: 'a'.repeat(64),
        pair_sha256: pair.sha256, challenge_nonce: p.nonce,
        active_assignments: [{ pointer: oldPointer, counter_at_attestation: 0 }], historical_seals: [],
        max_known_fences: [{ terrarium_id: scope.terrarium_id, label: scope.label, max_known_fence: 1 }],
        local_sample_high_water: 0
      });
      const attEnvelope = signRecoveryEnvelope({ artifact: att, signingCredentialId: 'cred-1', secretKey: secret });
      intakeAttestation({ r1, dla: rig.bound.dla, authDir: rig.authDir, pairArtifact: pair,
        attestationEnvelope: attEnvelope, fs, now: 11 });
      const staged = stageRecovery({ r1, authDir: rig.authDir, pairArtifacts: { 'node-1': pair },
        attestations: { 'node-1': att }, fs, now: 12 });
      const auth = staged.authorizations['node-1'];
      const oldSeals = [{ pointer: oldPointer, final_sequence: 0 }];
      const B = Object.fromEntries(['recovery_id','recovery_root_id','installation_id','archive_sha256','dla_root_sha256',
        'owner_input_sha256','endpoint','node_id','fresh_credential_id','operation_id'].map(key => [key, p[key]]));
      const next = auth.value.new_assignments[0];
      const digests = recoverySwitchDigests({ B, node_id: 'node-1', assignments: [next], new_assignments: [next],
        pair_sha256: pair.sha256, authorization_sha256: auth.sha256, old_seals: oldSeals, local_sample_high_water: 0 });
      const receipt = canonicalRecoveryArtifact({
        contract_version: 'bw07-recovery-activation-receipt-v1',
        recovery_id: p.recovery_id, recovery_root_id: p.recovery_root_id, installation_id: p.installation_id,
        archive_sha256: p.archive_sha256, dla_root_sha256: p.dla_root_sha256,
        owner_input_sha256: p.owner_input_sha256, endpoint: p.endpoint, node_id: 'node-1',
        fresh_credential_id: 'cred-1', operation_id: p.operation_id, state: 'switched', nonce: 'b'.repeat(64),
        pair_sha256: pair.sha256, attestation_sha256: att.sha256, authorization_sha256: auth.sha256,
        old_seals: oldSeals, new_assignments: [next], active_map_sha256: digests.active_map.sha256,
        transport_binding_sha256: digests.transport_binding.sha256, local_sample_high_water: 0,
        switch_record_sha256: digests.switch_record.sha256
      });
      const receiptEnvelope = signRecoveryEnvelope({ artifact: receipt, signingCredentialId: 'cred-1', secretKey: secret });
      activateRecovery({ r1, dla: rig.bound.dla, authDir: rig.authDir, fs,
        pairArtifacts: { 'node-1': pair }, attestations: { 'node-1': att }, authorizations: { 'node-1': auth },
        receiptEnvelopes: { 'node-1': receiptEnvelope } });
      expect(markReady({ r1, dla: rig.bound.dla, now: 20 }).ready).toBe(true);
      r1.close();

      const ready = await runCli(['ready', `--r1-db=${rig.r1Path}`, `--dla-db=${rig.bound.dlaPath}`,
        `--recovery-id=${rig.bound.sourceIdentity.recoveryId}`,
        `--dla-root-sha256=${rig.bound.sourceIdentity.dlaRootSha256}`,
        `--archive-sha256=${rig.bound.sourceIdentity.archiveSha256}`,
        `--protected-roots=${JSON.stringify(rig.protectedRoots)}`, '--apply', `--confirm=${rig.confirm}`]);
      expect(ready.ready).toBe(true);
      expect(ready.epoch.phase).toBe('ready');
    } finally { rig.close(); }
  });

  test('Prepare, Stage, Activate, and READY reject Owner or DLA identity drift before mutation', async () => {
    const rig = await createRig();
    let alternativeSource;
    let alternative;
    try {
      const other = new Database(':memory:');
      const { createDlaSchema } = require('../../lib/sensor-authority-dla/schema');
      createDlaSchema(other);
      alternative = createBoundDlaFixture(other, rig.root);
      alternativeSource = other;

      const wrongOwner = { ...rig.owner, archive_sha256: 'e'.repeat(64) };
      const wrongOwnerPath = path.join(rig.root, 'wrong-owner.json');
      fs.writeFileSync(wrongOwnerPath, JSON.stringify(wrongOwner), { mode: 0o600 });
      await expect(runCli(['prepare', `--r1-db=${rig.r1Path}`, `--dla-db=${rig.bound.dlaPath}`,
        `--owner-input=${wrongOwnerPath}`, `--auth-dir=${rig.authDir}`,
        `--protected-roots=${JSON.stringify(rig.protectedRoots)}`, '--apply', `--confirm=${rig.confirm}`]))
        .rejects.toThrow(/Owner input and DLA do not match the pinned R1 materialization identity/);

      const r1 = new Database(rig.r1Path);
      prepareRecovery({ r1, dla: rig.bound.dla, ownerInput: rig.owner, authDir: rig.authDir,
        fs, randomBytes: () => Buffer.alloc(32, 0x33), now: 10 });
      r1.close();
      const pairPath = path.join(rig.root, 'pair.json');
      const attestationPath = path.join(rig.root, 'attestation.json');
      const authorizationPath = path.join(rig.root, 'authorization.json');
      const receiptPath = path.join(rig.root, 'receipt.json');
      for (const artifactPath of [pairPath, attestationPath, authorizationPath, receiptPath]) {
        fs.writeFileSync(artifactPath, '{}', { mode: 0o600 });
      }
      await expect(runCli(['stage', `--r1-db=${rig.r1Path}`, `--dla-db=${alternative.dlaPath}`,
        `--auth-dir=${rig.authDir}`, `--pair=${pairPath}`, `--attestation=${attestationPath}`,
        `--protected-roots=${JSON.stringify(rig.protectedRoots)}`, '--apply', `--confirm=${rig.confirm}`]))
        .rejects.toThrow(/DLA identity differs from pinned R1 recovery provenance/);
      await expect(runCli(['activate', `--r1-db=${rig.r1Path}`, `--dla-db=${alternative.dlaPath}`,
        `--auth-dir=${rig.authDir}`, `--pair=${pairPath}`, `--attestation=${attestationPath}`,
        `--authorization=${authorizationPath}`, `--receipt=${receiptPath}`,
        `--protected-roots=${JSON.stringify(rig.protectedRoots)}`, '--apply', `--confirm=${rig.confirm}`]))
        .rejects.toThrow(/DLA identity differs from pinned R1 recovery provenance/);
      await expect(runCli(['ready', `--r1-db=${rig.r1Path}`, `--recovery-id=${'f'.repeat(32)}`,
        `--protected-roots=${JSON.stringify(rig.protectedRoots)}`, '--apply', `--confirm=${rig.confirm}`]))
        .rejects.toThrow(/Supplied READY binding differs from pinned R1 provenance/);
      await expect(runCli(['ready', `--r1-db=${rig.r1Path}`, `--dla-db=${alternative.dlaPath}`,
        `--protected-roots=${JSON.stringify(rig.protectedRoots)}`, '--apply', `--confirm=${rig.confirm}`]))
        .rejects.toThrow(/DLA identity differs from pinned R1 recovery provenance/);
    } finally {
      if (alternative) alternative.close();
      if (alternativeSource && alternativeSource.open) alternativeSource.close();
      rig.close();
    }
  });
});
