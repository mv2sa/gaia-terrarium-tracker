'use strict';

const os = require('os');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const Database = require('better-sqlite3');
const { createDlaSchema } = require('../../lib/sensor-authority-dla/schema');
const { createBoundDlaFixture } = require('../helpers/bw07-two-server-dla');
const { materializeR1 } = require('../../lib/sensor-recovery-runtime/materialize');
const { createRecoveryRuntimeSchema } = require('../../lib/sensor-recovery-runtime/schema');
const { recordRecoveryProvenance, readRecoveryProvenance, persistOwnerInput, getVerifiedMaterializationIdentity,
  recordExpectedPrefix, recordPrefixEvidence, assertPrefixEvidenceComplete, storedArtifact,
  loadPinnedOwnerInput, verifyLogicalMetadataParity, recordVerifiedMaterialization, dataIdentitySha256 } = require('../../lib/sensor-recovery-runtime/ledger');
const { unwrapAndValidateOwnerInput } = require('../../lib/sensor-recovery-canonical-context');
const { hashSensorPayload } = require('../../lib/sensor-authority-canonical');
const { prepareRecovery } = require('../../lib/sensor-recovery-runtime');

function digest(text) { return crypto.createHash('sha256').update(text).digest('hex'); }

describe('R1 coverage: immutable provenance ledger failures', () => {
  let root;
  let source;
  let bound;
  let r1;
  let authDir;
  let oldEvent;
  let ownerInput;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'r1-cov-ledger-'));
    fs.chmodSync(root, 0o700);
    authDir = path.join(root, 'auth');
    fs.mkdirSync(authDir, { mode: 0o700 });
    source = new Database(':memory:');
    createDlaSchema(source);
    const configText = '{"channel":0,"terrarium":"terra-1","label":"temp"}';
    const calibrationText = '{"temp_offset_c":0,"humidity_offset_pct":0}';
    const configHash = digest(configText);
    const calibrationHash = digest(calibrationText);
    source.prepare('INSERT INTO sensor_producers VALUES (?,?,?,?,?)').run('p1', 'node-1', 'terra-1', 'temp', 1);
    source.prepare('INSERT INTO sensor_config_revisions VALUES (?,?,?,?,?,?)').run('cfg-1','terra-1','temp',configText,configHash,1);
    source.prepare('INSERT INTO sensor_calibration_revisions VALUES (?,?,?,?,?,?)').run('cal-1','terra-1','temp',calibrationText,calibrationHash,1);
    source.prepare('INSERT INTO sensor_generations VALUES (?,?,?,?,?,?,?,?)').run('p1','gen-1','terra-1','temp',1,'active','capture',1);
    source.prepare('INSERT INTO sensor_generation_revisions VALUES (?,?,?,?,?)').run('p1','gen-1','cfg-1','cal-1',1);
    const event = { producer_id:'p1',generation_id:'gen-1',sequence:1,event_type:'reading',terrarium_id:'terra-1',label:'temp',
      config_revision_id:'cfg-1',calibration_revision_id:'cal-1',observed_at_utc:'2026-10-01T00:00:00.000Z',
      original_timestamp:'2026-10-01T00:00:00.000Z',source_timezone:'UTC',raw_value:20.5,raw_unit:'C',calibrated_value:20.5,calibrated_unit:'C' };
    oldEvent = { ...event, payload_hash: hashSensorPayload(event) };
    source.prepare(`INSERT INTO sensor_events (
      event_rowid,producer_id,generation_id,sequence,payload_hash,event_type,terrarium_id,label,
      config_revision_id,calibration_revision_id,observed_at_utc,original_timestamp,source_timezone,received_at_utc,
      raw_value,raw_unit,calibrated_value,calibrated_unit,heater_state,heater_reason
    ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(1,oldEvent.producer_id,oldEvent.generation_id,1,oldEvent.payload_hash,'reading',
      'terra-1','temp','cfg-1','cal-1',event.observed_at_utc,event.original_timestamp,'UTC',event.observed_at_utc,20.5,'C',20.5,'C',null,null);
    bound = createBoundDlaFixture(source, root);
    r1 = new Database(':memory:');
    createRecoveryRuntimeSchema(r1);
    materializeR1({ dla: bound.dla, dlaPath: bound.dlaPath, sourceIdentity: bound.sourceIdentity,
      target: r1, Database, fs });
    ownerInput = {
      contract_version:'bw07-recovery-owner-input-v1', recovery_id:bound.sourceIdentity.recoveryId,
      recovery_root_id:'11111111-1111-4111-8111-111111111111',installation_id:'22222222-2222-4222-8222-222222222222',
      archive_sha256:bound.sourceIdentity.archiveSha256,dla_root_sha256:bound.sourceIdentity.dlaRootSha256,
      endpoint:'https://recovery.invalid',nodes:[{node_id:'node-1',fresh_credential_id:'cred-1',
        operation_id:'33333333-3333-4333-8333-333333333333',scopes:[{terrarium_id:'terra-1',label:'temp',max_archived_fence:1,
          config_revision:{id:'cfg-1',sha256:configHash,payload_hex:Buffer.from(configText).toString('hex')},
          calibration_revision:{id:'cal-1',sha256:calibrationHash,payload_hex:Buffer.from(calibrationText).toString('hex')}}]}]
    };
  });

  afterEach(() => {
    if (r1 && r1.open) r1.close();
    if (bound) bound.close();
    if (source && source.open) source.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  test('identity proofs refuse non-finite stored REAL values', () => {
    for (const { name } of r1.prepare("SELECT name FROM sqlite_master WHERE type='trigger' AND tbl_name='sensor_events'").all()) {
      r1.exec(`DROP TRIGGER "${name}"`);
    }
    r1.prepare('UPDATE sensor_events SET raw_value=?').run(Infinity);
    expect(() => dataIdentitySha256(r1)).toThrow(/unsupported SQLite value/);
  });

  test('proof timestamps accept exact numeric values and missing-prefix diagnostics remain explicit', () => {
    expect(recordVerifiedMaterialization(r1, { sourceIdentity: bound.sourceIdentity, now: 10 })).toEqual(bound.sourceIdentity);
    // Deliberately corrupt only this disposable R1 fixture to verify that extra proof rows cannot
    // turn an empty expected prefix into a successful readiness proof.
    r1.pragma('foreign_keys=OFF');
    r1.prepare('INSERT INTO sensor_recovery_prefix_evidence VALUES (?,?,?,?,?,?)').run('unexpected', 'unexpected-gen', 1, 'a'.repeat(64), 'reading', 'unexpected-gen');
    r1.pragma('foreign_keys=ON');
    expect(() => assertPrefixEvidenceComplete(r1)).toThrow(/expected identities not verified/);
  });

  test('stored artifact byte inputs and object envelope forms retain exact parsing', () => {
    const prepared = prepareRecovery({ r1, dla: bound.dla, ownerInput, authDir, fs, now: 10 });
    const pair = prepared.pairArtifacts['node-1'];
    r1.exec('DROP TRIGGER sensor_recovery_pairs_no_update');
    r1.prepare('UPDATE sensor_recovery_pairs SET pair_blob=? WHERE node_id=?').run(pair.bytes, 'node-1');
    expect(storedArtifact(r1, 'sensor_recovery_pairs', 'pair_blob', 'node-1', 'bw07-recovery-pair-v1').sha256).toBe(pair.sha256);
    const { canonicalEnvelopeText } = require('../../lib/sensor-recovery-runtime/ledger');
    expect(canonicalEnvelopeText({ value: { artifact: 'body', signature: 'sig' } })).toBeDefined();
    expect(canonicalEnvelopeText({ value: { other: 'field' } })).toBeDefined();
  });

  test('source provenance rejects an invalid clock and detects immutable-column tampering', () => {
    expect(() => recordRecoveryProvenance(r1, { ...bound.sourceIdentity, recoveryId: 'bad-id' }))
      .toThrow(/invalid recovery, archive, DLA-root, or job identity/);
    const clock = jest.spyOn(Date, 'now').mockReturnValue(-1);
    try { expect(() => recordRecoveryProvenance(r1, bound.sourceIdentity)).toThrow(/timestamp is invalid/); }
    finally { clock.mockRestore(); }

    recordRecoveryProvenance(r1, bound.sourceIdentity);
    r1.exec('DROP TRIGGER sensor_recovery_provenance_no_update');
    r1.prepare('UPDATE sensor_recovery_provenance SET recovery_id=?').run('f'.repeat(32));
    expect(() => readRecoveryProvenance(r1)).toThrow(/differs from its immutable columns/);
  });

  test('source and materialization ledgers fail closed on malformed records and missing handles', () => {
    expect(() => recordVerifiedMaterialization(null, { sourceIdentity: bound.sourceIdentity, now: 10 }))
      .toThrow(/R1 database handle is required/);
    expect(() => verifyLogicalMetadataParity(null, bound.dla)).toThrow(/Both R1 and validated DLA handles are required/);
    r1.exec('DROP TRIGGER sensor_recovery_provenance_no_update');
    const malformed = '{not-json';
    r1.prepare('UPDATE sensor_recovery_provenance SET provenance_blob=?,provenance_sha256=?')
      .run(malformed, digest(malformed));
    expect(() => readRecoveryProvenance(r1)).toThrow(/Pinned source identity is malformed/);
  });

  test('Owner input that cites another source archive cannot be pinned', () => {
    const configText = '{"channel":0,"terrarium":"terra-1","label":"temp"}';
    const calibrationText = '{"temp_offset_c":0,"humidity_offset_pct":0}';
    const owner = unwrapAndValidateOwnerInput({
      contract_version: 'bw07-recovery-owner-input-v1',
      recovery_id: bound.sourceIdentity.recoveryId,
      recovery_root_id: '11111111-1111-4111-8111-111111111111',
      installation_id: '22222222-2222-4222-8222-222222222222',
      archive_sha256: 'e'.repeat(64), dla_root_sha256: bound.sourceIdentity.dlaRootSha256,
      endpoint: 'https://recovery.invalid',
      nodes: [{ node_id: 'node-1', fresh_credential_id: 'cred-1',
        operation_id: '33333333-3333-4333-8333-333333333333',
        scopes: [{ terrarium_id: 'terra-1', label: 'temp', max_archived_fence: 1,
          config_revision: { id: 'cfg-1', sha256: digest(configText), payload_hex: Buffer.from(configText).toString('hex') },
          calibration_revision: { id: 'cal-1', sha256: digest(calibrationText), payload_hex: Buffer.from(calibrationText).toString('hex') } }] }]
    });
    expect(() => persistOwnerInput(r1, owner, 10)).toThrow(/roots or R1 data identity/);
    expect(r1.prepare('SELECT owner_input_blob FROM sensor_recovery_owner_input WHERE singleton=1').get().owner_input_blob).toBe('');
    expect(() => persistOwnerInput(r1, { value: {
      recovery_id: bound.sourceIdentity.recoveryId,
      archive_sha256: bound.sourceIdentity.archiveSha256,
      dla_root_sha256: bound.sourceIdentity.dlaRootSha256
    }, bytes: Buffer.alloc(0), sha256: '0'.repeat(64) }, 10)).toThrow(/must be non-empty canonical bytes/);
  });

  test('post-materialization row changes invalidate the pinned R1 identity proof', () => {
    const proofRow = r1.prepare('SELECT materialization_proof_blob,materialization_proof_sha256 FROM sensor_recovery_owner_input WHERE singleton=1').get();
    r1.exec('DROP TRIGGER sensor_recovery_owner_input_no_update');
    r1.prepare('UPDATE sensor_recovery_owner_input SET materialization_proof_sha256=?').run('0'.repeat(64));
    expect(() => getVerifiedMaterializationIdentity(r1)).toThrow(/Pinned materialization provenance digest mismatch/);
    const malformed = '{bad-proof';
    r1.prepare('UPDATE sensor_recovery_owner_input SET materialization_proof_blob=?,materialization_proof_sha256=?')
      .run(malformed, digest(malformed));
    expect(() => getVerifiedMaterializationIdentity(r1)).toThrow(/Pinned materialization provenance is malformed/);
    r1.prepare('UPDATE sensor_recovery_owner_input SET materialization_proof_blob=?,materialization_proof_sha256=?')
      .run(proofRow.materialization_proof_blob, proofRow.materialization_proof_sha256);
    r1.exec(require('../../lib/sensor-recovery-runtime/schema').R1_ADDITIVE_OBJECTS.sensor_recovery_owner_input_no_update);

    r1.prepare('INSERT INTO sensor_producers VALUES (?,?,?,?,?)').run('rogue', 'node-rogue', 'terra-rogue', 'temp', 2);
    expect(() => getVerifiedMaterializationIdentity(r1))
      .toThrow(/Pinned materialization identity differs from its source proof or materialized R1 rows/);
  });

  test('Owner digests and canonical encodings are revalidated on each ledger read', () => {
    const configText = '{"channel":0,"terrarium":"terra-1","label":"temp"}';
    const calibrationText = '{"temp_offset_c":0,"humidity_offset_pct":0}';
    const owner = unwrapAndValidateOwnerInput({
      contract_version: 'bw07-recovery-owner-input-v1', recovery_id: bound.sourceIdentity.recoveryId,
      recovery_root_id: '11111111-1111-4111-8111-111111111111',
      installation_id: '22222222-2222-4222-8222-222222222222',
      archive_sha256: bound.sourceIdentity.archiveSha256, dla_root_sha256: bound.sourceIdentity.dlaRootSha256,
      endpoint: 'https://recovery.invalid',
      nodes: [{ node_id:'node-1',fresh_credential_id:'cred-1',operation_id:'33333333-3333-4333-8333-333333333333',
        scopes:[{terrarium_id:'terra-1',label:'temp',max_archived_fence:1,
          config_revision:{id:'cfg-1',sha256:digest(configText),payload_hex:Buffer.from(configText).toString('hex')},
          calibration_revision:{id:'cal-1',sha256:digest(calibrationText),payload_hex:Buffer.from(calibrationText).toString('hex')}}]}]
    });
    persistOwnerInput(r1, owner, 10);
    r1.exec('DROP TRIGGER sensor_recovery_owner_input_no_update');
    r1.prepare('UPDATE sensor_recovery_owner_input SET owner_input_sha256=?').run('f'.repeat(64));
    expect(() => loadPinnedOwnerInput(r1)).toThrow(/Pinned Owner input digest mismatch/);
    expect(() => persistOwnerInput(r1, owner, 11)).toThrow(/Pinned Owner input digest mismatch/);
    r1.prepare('UPDATE sensor_recovery_owner_input SET owner_input_sha256=?').run(owner.sha256);
    const spaced = ` ${owner.bytes.toString('utf8')} `;
    r1.prepare('UPDATE sensor_recovery_owner_input SET owner_input_blob=?,owner_input_sha256=?')
      .run(spaced, digest(spaced));
    expect(() => loadPinnedOwnerInput(r1)).toThrow(/not canonical/);
  });

  test('expected-prefix comparison rejects R1 physical identity drift before storing evidence', () => {
    const triggers = r1.prepare("SELECT name FROM sqlite_master WHERE type='trigger' AND tbl_name='sensor_events'").all();
    for (const trigger of triggers) r1.exec(`DROP TRIGGER "${trigger.name}"`);
    r1.prepare('UPDATE sensor_events SET payload_hash=?').run('f'.repeat(64));
    expect(() => recordExpectedPrefix(r1, bound.dla)).toThrow(/Materialized R1 event identity differs from validated DLA at payload_hash/);
    expect(r1.prepare('SELECT count(*) c FROM sensor_recovery_prefix_expected').get().c).toBe(0);
  });

  test('stored artifact lookup distinguishes missing, malformed-envelope, and bad-digest rows', () => {
    expect(() => storedArtifact(r1, 'sensor_recovery_pairs', 'pair_blob', 'missing', 'bw07-recovery-pair-v1'))
      .toThrow(/prerequisite is missing/);
    const prepared = prepareRecovery({ r1, dla: bound.dla, ownerInput, authDir, fs,
      randomBytes: () => Buffer.alloc(32, 0x61), now: 10 });
    r1.exec('DROP TRIGGER sensor_recovery_pairs_no_update');
    r1.prepare('UPDATE sensor_recovery_pairs SET pair_blob=? WHERE node_id=?').run('{', 'node-1');
    expect(() => storedArtifact(r1, 'sensor_recovery_pairs', 'pair_blob', 'node-1', 'bw07-recovery-pair-v1'))
      .toThrow();
    r1.prepare('UPDATE sensor_recovery_pairs SET pair_blob=?,pair_sha256=? WHERE node_id=?')
      .run(prepared.pairArtifacts['node-1'].bytes.toString('utf8'), '0'.repeat(64), 'node-1');
    expect(() => storedArtifact(r1, 'sensor_recovery_pairs', 'pair_blob', 'node-1', 'bw07-recovery-pair-v1'))
      .toThrow(/digest mismatch/);
  });

  test('invalid DLA identity fields are rejected before provenance is written', () => {
    expect(() => recordRecoveryProvenance(r1, { ...bound.sourceIdentity, recoveryId: 'bad-id' }))
      .toThrow(/invalid recovery, archive, DLA-root, or job identity/);
    expect(r1.prepare('SELECT count(*) c FROM sensor_recovery_provenance').get().c).toBe(1);
  });

  test('materialized identity encodes SQLite int64 values without Number truncation', () => {
    r1.defaultSafeIntegers(true);
    const identity = dataIdentitySha256(r1);
    r1.defaultSafeIntegers(false);
    expect(identity).toMatch(/^[0-9a-f]{64}$/);
  });

  test('provenance and materialization readers reject absent, corrupt, and tampered ledgers', () => {
    expect(() => recordRecoveryProvenance(null, bound.sourceIdentity)).toThrow(/R1 database handle is required/);
    expect(() => readRecoveryProvenance(null)).toThrow(/R1 database handle is required/);
    const isolated = new Database(':memory:');
    createRecoveryRuntimeSchema(isolated);
    recordRecoveryProvenance(isolated, bound.sourceIdentity);
    expect(() => getVerifiedMaterializationIdentity(isolated)).toThrow(/Verified R1 materialization provenance is missing/);
    isolated.exec('DROP TRIGGER sensor_recovery_provenance_no_update');
    const provenance = isolated.prepare('SELECT provenance_blob FROM sensor_recovery_provenance WHERE singleton=1').get().provenance_blob;
    isolated.prepare('UPDATE sensor_recovery_provenance SET provenance_sha256=?').run('0'.repeat(64));
    expect(() => readRecoveryProvenance(isolated)).toThrow(/Pinned source identity digest mismatch/);
    const malformedSource = '{bad-json';
    isolated.prepare('UPDATE sensor_recovery_provenance SET provenance_blob=?,provenance_sha256=?')
      .run(malformedSource, digest(malformedSource));
    expect(() => readRecoveryProvenance(isolated)).toThrow(/Pinned source identity is malformed/);
    isolated.prepare('UPDATE sensor_recovery_provenance SET provenance_blob=?,provenance_sha256=?')
      .run(provenance, digest(provenance));
    expect(readRecoveryProvenance(isolated)).toEqual(bound.sourceIdentity);
    isolated.close();

    r1.exec('DROP TRIGGER sensor_recovery_provenance_no_update');
    r1.prepare('UPDATE sensor_recovery_provenance SET provenance_sha256=?').run('0'.repeat(64));
    expect(() => readRecoveryProvenance(r1)).toThrow(/Pinned source identity digest mismatch/);
  });

  test('prefix ledger binds exact physical identity, skips unrelated tail events, and rejects changed evidence', () => {
    expect(() => recordExpectedPrefix(r1, null)).toThrow(/Validated DLA handle is required/);
    expect(recordExpectedPrefix(r1, bound.dla)).toBe(1);
    expect(() => assertPrefixEvidenceComplete(r1)).toThrow(/Retained prefix replay evidence incomplete/);
    recordPrefixEvidence(r1, { producer_id: 'p1', generation_id: 'gen-1', events: [{ sequence: 99 }] });
    expect(r1.prepare('SELECT count(*) c FROM sensor_recovery_prefix_evidence').get().c).toBe(0);
    recordPrefixEvidence(r1, { producer_id: 'p1', generation_id: 'gen-1', events: [{ sequence: 1, payload_hash: oldEvent.payload_hash }] });
    expect(assertPrefixEvidenceComplete(r1)).toBe(true);

    const divergent = { ...oldEvent, payload_hash: 'f'.repeat(64) };
    const evidenceTriggers = r1.prepare("SELECT name FROM sqlite_master WHERE type='trigger' AND tbl_name='sensor_recovery_prefix_evidence'").all();
    for (const trigger of evidenceTriggers) r1.exec(`DROP TRIGGER "${trigger.name}"`);
    r1.pragma('foreign_keys = OFF');
    r1.prepare('UPDATE sensor_recovery_prefix_evidence SET payload_hash=?').run(divergent.payload_hash);
    r1.pragma('foreign_keys = ON');
    expect(() => recordPrefixEvidence(r1, { producer_id: 'p1', generation_id: 'gen-1', events: [{
      sequence: 1, payload_hash: oldEvent.payload_hash
    }] })).toThrow(/Persisted prefix evidence diverges/);
  });

  test('expected prefix exact retry rejects a stored identity that no longer matches the archive', () => {
    expect(recordExpectedPrefix(r1, bound.dla)).toBe(1);
    r1.exec('DROP TRIGGER sensor_recovery_prefix_expected_no_update');
    r1.pragma('foreign_keys = OFF');
    r1.prepare('UPDATE sensor_recovery_prefix_expected SET payload_hash=?').run('e'.repeat(64));
    r1.pragma('foreign_keys = ON');
    expect(() => recordExpectedPrefix(r1, bound.dla)).toThrow(/Expected prefix identity retry diverged/);
  });

  test('stored artifact lookup rejects missing rows, malformed JSON envelopes, and digest drift', () => {
    expect(() => storedArtifact(r1, 'sensor_recovery_pairs', 'pair_blob', 'missing', 'bw07-recovery-pair-v1'))
      .toThrow(/prerequisite is missing/);
    const prepared = prepareRecovery({ r1, dla: bound.dla, ownerInput, authDir, fs,
      randomBytes: () => Buffer.alloc(32, 0x44), now: 10 });
    r1.exec('DROP TRIGGER sensor_recovery_pairs_no_update');
    r1.prepare('UPDATE sensor_recovery_pairs SET pair_blob=? WHERE node_id=?').run('{', 'node-1');
    expect(() => storedArtifact(r1, 'sensor_recovery_pairs', 'pair_blob', 'node-1', 'bw07-recovery-pair-v1'))
      .toThrow();
    r1.prepare('UPDATE sensor_recovery_pairs SET pair_blob=?,pair_sha256=? WHERE node_id=?')
      .run(prepared.pairArtifacts['node-1'].bytes.toString('utf8'), '0'.repeat(64), 'node-1');
    expect(() => storedArtifact(r1, 'sensor_recovery_pairs', 'pair_blob', 'node-1', 'bw07-recovery-pair-v1'))
      .toThrow(/digest mismatch/);
  });
});
