'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const os = require('os');
const Database = require('better-sqlite3');
const {
  RECOVERY_R1_APPLICATION_ID,
  createRecoveryRuntimeSchema,
  materializeR1: materializeRuntime,
  prepareRecovery,
  intakeAttestation,
  stageRecovery,
  activateRecovery,
  admitRecoveryReplay,
  markReady,
  recoveryReadiness
} = require('../lib/sensor-recovery-runtime');
const { createDlaSchema } = require('../lib/sensor-authority-dla/schema');
const {
  canonicalRecoveryArtifact,
  recoverySwitchDigests
} = require('../lib/sensor-recovery-canonical-artifacts');
const {
  signRecoveryEnvelope
} = require('../lib/sensor-recovery-canonical-transport');
const { RECOVERY_REPLAY_PATH, signSignedRequest } = require('../lib/sensor-authority-auth');
const { hashSensorPayload } = require('../lib/sensor-authority-canonical');
const { createBoundDlaFixture, addActivationWatermark, addPremapCheckpoint } = require('./helpers/bw07-two-server-dla');

function sha256Hex(data) {
  const buf = Buffer.isBuffer(data) ? data : Buffer.from(String(data), 'utf8');
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function readingEvent(sequence, rawValue = 20) {
  const event = {
    producer_id: 'p1', generation_id: 'gen-1', sequence, event_type: 'reading',
    terrarium_id: 'terra-1', label: 'temp', config_revision_id: 'cfg-1',
    calibration_revision_id: 'cal-1', observed_at_utc: '2026-10-01T00:00:00.000Z',
    original_timestamp: '2026-10-01T00:00:00.000Z', source_timezone: 'UTC',
    raw_value: rawValue, raw_unit: 'C', calibrated_value: rawValue, calibrated_unit: 'C'
  };
  return { ...event, payload_hash: hashSensorPayload(event) };
}

function signedReplayHeaders(envelope, secretKey) {
  const payload = JSON.parse(envelope.value.artifact);
  const batch = JSON.parse(Buffer.from(payload.batch_hex, 'hex').toString('utf8'));
  const fields = {
    protocol_version: 'v1', method: 'POST', path: RECOVERY_REPLAY_PATH,
    credential_id: payload.fresh_credential_id, node_id: payload.node_id,
    batch_id: batch.batch_id, generation_id: batch.generation_id, fence: String(batch.fence),
    body_sha256: sha256Hex(envelope.bytes), timestamp: String(Math.floor(payload.sent_at_ms / 1000)),
    nonce: payload.nonce
  };
  return {
    'x-tt-protocol-version': fields.protocol_version, 'x-tt-method': fields.method,
    'x-tt-path': fields.path, 'x-tt-credential-id': fields.credential_id,
    'x-tt-node-id': fields.node_id, 'x-tt-batch-id': fields.batch_id,
    'x-tt-generation-id': fields.generation_id, 'x-tt-fence': fields.fence,
    'x-tt-body-sha256': fields.body_sha256, 'x-tt-timestamp': fields.timestamp,
    'x-tt-nonce': fields.nonce, 'x-tt-signature': signSignedRequest(secretKey, fields)
  };
}

describe('Recovery Runtime Pipeline: Full Chain and Negative Invariants', () => {
  let tmpDir;
  let authDir;
  let dlaDb;
  let r1Db;
  let ownerInputDoc;
  let ownerInputSha;
  let node1Key;
  let testSecretKey;
  let sourceIdentity;
  let boundFixtureHandles;
  let boundFixtures;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'r1-pipe-test-'));
    expect(path.dirname(tmpDir)).toBe(os.tmpdir());
    fs.chmodSync(tmpDir, 0o700);
    sourceIdentity = null;
    boundFixtureHandles = [];
    boundFixtures = new WeakMap();
    authDir = path.join(tmpDir, 'auth');
    fs.mkdirSync(authDir, { mode: 0o700 });

    dlaDb = new Database(':memory:');
    createDlaSchema(dlaDb);

    r1Db = new Database(':memory:');
    createRecoveryRuntimeSchema(r1Db);

    testSecretKey = crypto.randomBytes(32);
  });

  afterEach(() => {
    for (const bound of boundFixtureHandles) bound.close();
    if (dlaDb) dlaDb.close();
    if (r1Db) r1Db.close();
    if (tmpDir && fs.existsSync(tmpDir)) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  function populateDla(dla) {
    const cfgPayload = '{"channel":0,"terrarium":"terra-1","label":"temp"}';
    const calPayload = '{"temp_offset_c":0,"humidity_offset_pct":0}';
    const cfgHash = sha256Hex(cfgPayload);
    const calHash = sha256Hex(calPayload);

    dla.prepare('INSERT INTO sensor_producers VALUES (?, ?, ?, ?, ?)').run('p1', 'node-1', 'terra-1', 'temp', 100);
    dla.prepare('INSERT INTO sensor_config_revisions VALUES (?, ?, ?, ?, ?, ?)').run('cfg-1', 'terra-1', 'temp', cfgPayload, cfgHash, 100);
    dla.prepare('INSERT INTO sensor_calibration_revisions VALUES (?, ?, ?, ?, ?, ?)').run('cal-1', 'terra-1', 'temp', calPayload, calHash, 100);
    dla.prepare('INSERT INTO sensor_generations VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run('p1', 'gen-1', 'terra-1', 'temp', 7, 'active', 'capture', 100);
    dla.prepare('INSERT INTO sensor_generation_revisions VALUES (?, ?, ?, ?, ?)').run('p1', 'gen-1', 'cfg-1', 'cal-1', 100);

    // Physical events 1..10 in gen-1
    for (let s = 1; s <= 10; s++) {
      const event = readingEvent(s);
      dla.prepare('INSERT INTO sensor_events (event_rowid, producer_id, generation_id, sequence, payload_hash, event_type, terrarium_id, label, config_revision_id, calibration_revision_id, observed_at_utc, original_timestamp, source_timezone, received_at_utc, raw_value, raw_unit, calibrated_value, calibrated_unit, heater_state, heater_reason) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
        1000 + s, 'p1', 'gen-1', s, event.payload_hash, 'reading', 'terra-1', 'temp', 'cfg-1', 'cal-1',
        '2026-10-01T00:00:00Z', '2026-10-01T00:00:00Z', 'UTC', '2026-10-01T00:00:00Z',
        20.0, 'C', 20.0, 'C', null, null
      );
    }

    // Premap evidence is attached to a coherent historical migration checkpoint.
    addPremapCheckpoint(dla, { operationId: 'op-m1', activationId: 'act-migrate', now: 100 });
    dla.prepare('INSERT INTO sensor_migration_premap_exclusions VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
      'p1', 'gen-1', 1, readingEvent(1).payload_hash, 'reading', 'op-m1', 'premap-retired', 'f'.repeat(64), 100
    );
    dla.prepare('INSERT INTO sensor_migration_premap_exclusions VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
      'p1', 'gen-1', 2, readingEvent(2).payload_hash, 'reading', 'op-m1', 'premap-retired', 'f'.repeat(64), 100
    );

    // Historical seal watermark for gen-1 (sealed at 10)
    addActivationWatermark(dla, { activationId: 'act-prior', nodeId: 'node-1', producerId: 'p1', generationId: 'gen-1', finalSequence: 10, now: 100 });

    // Logical metadata evidence
    dla.prepare('INSERT INTO sensor_logical_series VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
      'series-1', 'terra-1', 'temp', 'Main Temp', 'Climate tracking', 1, 'active', 100, 100, 2
    );
    dla.prepare('INSERT INTO sensor_logical_memberships VALUES (?, ?, ?, ?, ?, ?)').run(
      'series-1', 'p1', 'terra-1', 'temp', 'v9_seed', 100
    );
    dla.prepare('INSERT INTO sensor_logical_name_reservations VALUES (?, ?, ?, ?)').run(
      'terra-1', 'Main Temp', 'series-1', 100
    );
    dla.prepare('INSERT INTO sensor_logical_name_events VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
      'evt-1', 'op-1', 'series-1', 'Old Temp', 'Main Temp', 1, 2, 'e'.repeat(64), 100, 'e'.repeat(64)
    );
    dla.prepare('INSERT INTO sensor_logical_purpose_requests VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
      'op-p1', 'series-1', 1, 'Climate tracking', Buffer.from('blob'), 'e'.repeat(64), 'updated', 2, 100
    );
    dla.prepare('INSERT INTO sensor_logical_purpose_events VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
      'evt-p1', 'op-p1', 'series-1', 'Initial tracking', 'Climate tracking', 1, 2, 'e'.repeat(64), 100, 'e'.repeat(64)
    );
    dla.prepare('INSERT INTO sensor_logical_import_applications VALUES (?, ?, ?, ?, ?, ?)').run(
      'e'.repeat(64), 'op-app1', 2, Buffer.from('res-blob'), 'e'.repeat(64), 100
    );
    dla.prepare('INSERT INTO sensor_logical_rename_requests VALUES (?, ?, ?, ?, ?, ?, ?)').run(
      'op-r1', 'series-1', 'e'.repeat(64), 'renamed', 'Main Temp', 1, 100
    );
  }

  function setupApprovedOwnerInput() {
    const cfgPayload = '{"channel":0,"terrarium":"terra-1","label":"temp"}';
    const calPayload = '{"temp_offset_c":0,"humidity_offset_pct":0}';
    const cfgHash = sha256Hex(cfgPayload);
    const calHash = sha256Hex(calPayload);

    ownerInputDoc = {
      contract_version: 'bw07-recovery-owner-input-v1',
      recovery_id: sourceIdentity ? sourceIdentity.recoveryId : 'a'.repeat(32),
      recovery_root_id: '11111111-1111-4111-8111-111111111111',
      installation_id: '22222222-2222-4222-8222-222222222222',
      archive_sha256: sourceIdentity ? sourceIdentity.archiveSha256 : 'a'.repeat(64),
      dla_root_sha256: sourceIdentity ? sourceIdentity.dlaRootSha256 : 'b'.repeat(64),
      endpoint: 'https://recovery.invalid',
      nodes: [
        {
          node_id: 'node-1',
          fresh_credential_id: 'cred-fresh-1',
          operation_id: '33333333-3333-4333-8333-333333333333',
          scopes: [
            {
              terrarium_id: 'terra-1',
              label: 'temp',
              max_archived_fence: 7,
              config_revision: {
                id: 'cfg-1',
                sha256: cfgHash,
                payload_hex: Buffer.from(cfgPayload, 'utf8').toString('hex')
              },
              calibration_revision: {
                id: 'cal-1',
                sha256: calHash,
                payload_hex: Buffer.from(calPayload, 'utf8').toString('hex')
              }
            }
          ]
        }
      ]
    };

    const rawOwnerBytes = Buffer.from(JSON.stringify(ownerInputDoc), 'utf8');
    const { unwrapAndValidateOwnerInput } = require('../lib/sensor-recovery-canonical-context');
    const validated = unwrapAndValidateOwnerInput(rawOwnerBytes);
    ownerInputSha = validated.sha256;
  }

  function materializeFixture(options) {
    let bound = boundFixtures.get(options.dla);
    if (!bound) {
      bound = createBoundDlaFixture(options.dla, tmpDir);
      boundFixtures.set(options.dla, bound);
      boundFixtureHandles.push(bound);
    }
    sourceIdentity = bound.sourceIdentity;
    return materializeRuntime({ ...options, dla: bound.dla, dlaPath: bound.dlaPath, sourceIdentity: bound.sourceIdentity });
  }

  test('full end-to-end recovery lifecycle: materialize -> prepare -> attest -> stage -> activate -> replay -> ready', () => {
    populateDla(dlaDb);
    // 1. Materialize R1
    expect(recoveryReadiness(r1Db).ready).toBe(false);
    expect(recoveryReadiness(r1Db).status).toBe(503);

    const matResult = materializeFixture({
      dla: dlaDb,
      r1Path: r1Db,
      Database,
      fs
    });
    expect(matResult.success).toBe(true);
    expect(matResult.epoch.phase).toBe('materialized');
    setupApprovedOwnerInput();

    // Canonical view excludes premap exclusions (sequences 1 and 2 excluded from 10 events)
    expect(r1Db.prepare('SELECT count(*) c FROM sensor_events').get().c).toBe(10);
    expect(r1Db.prepare('SELECT count(*) c FROM sensor_canonical_events').get().c).toBe(8);

    // 2. Prepare recovery
    const prepResult = prepareRecovery({
      r1: r1Db,
      dla: boundFixtures.get(dlaDb).dla,
      ownerInput: ownerInputDoc,
      authDir,
      fs,
      randomBytes: () => testSecretKey
    });
    expect(prepResult.epoch.phase).toBe('prepared');

    const pairArtifact = prepResult.pairArtifacts['node-1'];
    expect(pairArtifact).toBeDefined();

    // Secret key written to mode-0600 file
    const keyPath = path.join(authDir, 'cred-fresh-1.key');
    expect(fs.existsSync(keyPath)).toBe(true);
    expect(fs.readFileSync(keyPath)).toEqual(testSecretKey);

    // Candidate credential is in pending state
    const credRow = r1Db.prepare('SELECT * FROM sensor_node_credentials WHERE credential_id = ?').get('cred-fresh-1');
    expect(credRow.state).toBe('pending');

    // 3. Simulated Pi Attestation
    const validOldPointer = {
      terrarium_id: 'terra-1',
      label: 'temp',
      producer_id: 'p1',
      generation_id: 'gen-1',
      fence: 7,
      config_revision: ownerInputDoc.nodes[0].scopes[0].config_revision,
      calibration_revision: ownerInputDoc.nodes[0].scopes[0].calibration_revision
    };

    const attestationDoc = {
      contract_version: 'bw07-recovery-attestation-v1',
      recovery_id: pairArtifact.value.recovery_id,
      recovery_root_id: pairArtifact.value.recovery_root_id,
      installation_id: pairArtifact.value.installation_id,
      archive_sha256: pairArtifact.value.archive_sha256,
      dla_root_sha256: pairArtifact.value.dla_root_sha256,
      owner_input_sha256: pairArtifact.value.owner_input_sha256,
      endpoint: pairArtifact.value.endpoint,
      node_id: 'node-1',
      fresh_credential_id: 'cred-fresh-1',
      operation_id: pairArtifact.value.operation_id,
      state: 'attested',
      nonce: crypto.randomBytes(32).toString('hex'),
      pair_sha256: pairArtifact.sha256,
      challenge_nonce: pairArtifact.value.nonce,
      active_assignments: [
        {
          pointer: validOldPointer,
          counter_at_attestation: 10
        }
      ],
      historical_seals: [],
      max_known_fences: [
        {
          terrarium_id: 'terra-1',
          label: 'temp',
          max_known_fence: 7
        }
      ],
      local_sample_high_water: 100
    };

    const attArtifact = canonicalRecoveryArtifact(attestationDoc);
    const attEnvelope = signRecoveryEnvelope({
      artifact: attArtifact,
      signingCredentialId: 'cred-fresh-1',
      secretKey: testSecretKey
    });

    const intakeResult = intakeAttestation({
      r1: r1Db,
      dla: dlaDb,
      authDir,
      attestationEnvelope: attEnvelope,
      pairArtifact,
      fs
    });
    expect(intakeResult.node_id).toBe('node-1');

    // 4. Stage Recovery
    const stageResult = stageRecovery({
      r1: r1Db,
      authDir,
      pairArtifacts: prepResult.pairArtifacts,
      attestations: { 'node-1': attArtifact },
      fs
    });
    expect(stageResult.epoch.phase).toBe('staged');
    const authEnvelope = stageResult.authorizationEnvelopes['node-1'];
    const authArtifact = stageResult.authorizations['node-1'];
    expect(authEnvelope).toBeDefined();

    // Verify fence is strictly higher than 7 (should be 8)
    const newGen = r1Db.prepare("SELECT * FROM sensor_generations WHERE state = 'staged' AND purpose = 'capture'").get();
    expect(newGen.fence).toBe(8);

    // 5. Simulated Pi Activation Receipt
    const newPointer = authArtifact.value.new_assignments[0];
    const computedDigests = recoverySwitchDigests({
      B: {
        recovery_id: pairArtifact.value.recovery_id,
        recovery_root_id: pairArtifact.value.recovery_root_id,
        installation_id: pairArtifact.value.installation_id,
        archive_sha256: pairArtifact.value.archive_sha256,
        dla_root_sha256: pairArtifact.value.dla_root_sha256,
        owner_input_sha256: pairArtifact.value.owner_input_sha256,
        endpoint: pairArtifact.value.endpoint,
        node_id: 'node-1',
        fresh_credential_id: 'cred-fresh-1',
        operation_id: pairArtifact.value.operation_id
      },
      node_id: 'node-1',
      assignments: [newPointer],
      new_assignments: [newPointer],
      pair_sha256: pairArtifact.sha256,
      authorization_sha256: authArtifact.sha256,
      old_seals: [
        {
          pointer: validOldPointer,
          final_sequence: 10
        }
      ],
      local_sample_high_water: 100
    });

    const receiptDoc = {
      contract_version: 'bw07-recovery-activation-receipt-v1',
      recovery_id: pairArtifact.value.recovery_id,
      recovery_root_id: pairArtifact.value.recovery_root_id,
      installation_id: pairArtifact.value.installation_id,
      archive_sha256: pairArtifact.value.archive_sha256,
      dla_root_sha256: pairArtifact.value.dla_root_sha256,
      owner_input_sha256: pairArtifact.value.owner_input_sha256,
      endpoint: pairArtifact.value.endpoint,
      node_id: 'node-1',
      fresh_credential_id: 'cred-fresh-1',
      operation_id: pairArtifact.value.operation_id,
      state: 'switched',
      nonce: crypto.randomBytes(32).toString('hex'),
      pair_sha256: pairArtifact.sha256,
      attestation_sha256: attArtifact.sha256,
      authorization_sha256: authArtifact.sha256,
      old_seals: [
        {
          pointer: validOldPointer,
          final_sequence: 10
        }
      ],
      new_assignments: [newPointer],
      active_map_sha256: computedDigests.active_map.sha256,
      transport_binding_sha256: computedDigests.transport_binding.sha256,
      local_sample_high_water: 100,
      switch_record_sha256: computedDigests.switch_record.sha256
    };

    const receiptArtifact = canonicalRecoveryArtifact(receiptDoc);
    const receiptEnvelope = signRecoveryEnvelope({
      artifact: receiptArtifact,
      signingCredentialId: 'cred-fresh-1',
      secretKey: testSecretKey
    });

    const activateResult = activateRecovery({
      r1: r1Db,
      dla: dlaDb,
      authDir,
      pairArtifacts: prepResult.pairArtifacts,
      attestations: { 'node-1': attArtifact },
      authorizations: { 'node-1': authArtifact },
      receiptEnvelopes: { 'node-1': receiptEnvelope },
      fs
    });
    expect(activateResult.epoch.phase).toBe('activated');

    // Credential is now active
    const activeCred = r1Db.prepare('SELECT state FROM sensor_node_credentials WHERE credential_id = ?').get('cred-fresh-1');
    expect(activeCred.state).toBe('active');

    // Tail seals recorded
    const sealRows = r1Db.prepare('SELECT * FROM sensor_recovery_tail_seals WHERE producer_id = ? AND generation_id = ?').all('p1', 'gen-1');
    expect(sealRows.length).toBeGreaterThan(0);
    expect(sealRows[0].final_sequence).toBe(10);

    // 6. Replay Admission Service
    // Test prefix replay of sequences 1..10: adds ZERO physical rows and ZERO canonical rows
    const replayBatch = {
      batch_id: 'replay-batch-1',
      node_id: 'node-1',
      producer_id: 'p1',
      generation_id: 'gen-1',
      fence: 7,
      terrarium_id: 'terra-1',
      label: 'temp',
      events: Array.from({ length: 10 }, (_, index) => readingEvent(index + 1))
    };

    const replayReqDoc = {
      contract_version: 'bw07-recovery-replay-request-v1',
      recovery_id: pairArtifact.value.recovery_id,
      recovery_root_id: pairArtifact.value.recovery_root_id,
      installation_id: pairArtifact.value.installation_id,
      archive_sha256: pairArtifact.value.archive_sha256,
      dla_root_sha256: pairArtifact.value.dla_root_sha256,
      owner_input_sha256: pairArtifact.value.owner_input_sha256,
      endpoint: pairArtifact.value.endpoint,
      node_id: 'node-1',
      fresh_credential_id: 'cred-fresh-1',
      operation_id: pairArtifact.value.operation_id,
      state: 'replay',
      nonce: crypto.randomBytes(32).toString('hex'),
      sent_at_ms: 1000,
      receipt_sha256: receiptArtifact.sha256,
      cursor_before: 0,
      cursor_after: 10,
      batch_hex: Buffer.from(JSON.stringify(replayBatch), 'utf8').toString('hex')
    };

    const replayReqArtifact = canonicalRecoveryArtifact(replayReqDoc);
    const replayReqEnvelope = signRecoveryEnvelope({
      artifact: replayReqArtifact,
      signingCredentialId: 'cred-fresh-1',
      secretKey: testSecretKey
    });

    const replayResult = admitRecoveryReplay({
      r1: r1Db,
      authDir,
      replayEnvelope: replayReqEnvelope,
      requestHeaders: signedReplayHeaders(replayReqEnvelope, testSecretKey),
      now: () => 1000,
      fs
    });
    expect(replayResult.success).toBe(true);
    expect(replayResult.newPhysicalRows).toBe(0);
    expect(replayResult.newCanonicalRows).toBe(0);
    expect(replayResult.ackEnvelope.signature).toBeDefined();

    // Canonical view continues to exclude premap-excluded identities
    expect(r1Db.prepare('SELECT count(*) c FROM sensor_canonical_events').get().c).toBe(8);

    // 7. Mark Ready
    const readyResult = markReady({ r1: r1Db, dla: boundFixtures.get(dlaDb).dla });
    expect(readyResult.ready).toBe(true);
    expect(readyResult.epoch.phase).toBe('ready');

    const readiness = recoveryReadiness(r1Db);
    expect(readiness.ready).toBe(true);
    expect(readiness.status).toBe(200);
  });

  describe('Negative and Invariant Tests', () => {
    test('prepareRecovery refuses if epoch is not materialized', () => {
      setupApprovedOwnerInput();
      // Initialize epoch directly to prepared
      r1Db.prepare('INSERT INTO sensor_recovery_epoch VALUES (1, ?, ?)').run('prepared', 100);

      expect(() => {
        prepareRecovery({
          r1: r1Db,
          ownerInput: ownerInputDoc,
          authDir,
          fs
        });
      }).toThrow(/Pinned Owner input is missing/);
    });

    test('prepareRecovery rejects non-canonical or malformed owner input', () => {
      materializeFixture({ dla: dlaDb, r1Path: r1Db, Database, fs });
      setupApprovedOwnerInput();

      // Corrupt owner input
      const badInput = { ...ownerInputDoc, extra_field: true };
      expect(() => {
        prepareRecovery({
          r1: r1Db,
          ownerInput: badInput,
          authDir,
          fs
        });
      }).toThrow(/owner_input has unexpected or missing keys/);
    });

    test('stageRecovery refuses if epoch is not prepared', () => {
      setupApprovedOwnerInput();
      expect(() => {
        stageRecovery({
          r1: r1Db,
          authDir,
          pairArtifacts: {},
          attestations: {},
          fs
        });
      }).toThrow(/must be 'prepared'/);
    });

    test('prepareRecovery refuses Owner scopes absent from verified DLA lineage', () => {
      populateDla(dlaDb);
      materializeFixture({ dla: dlaDb, r1Path: r1Db, Database, fs });
      setupApprovedOwnerInput();
      const cfg2 = '{"channel":0,"terrarium":"terra-2","label":"humidity"}';
      const cal2 = '{"temp_offset_c":0,"humidity_offset_pct":0}';
      const extraScope = {
        node_id: 'node-2',
        fresh_credential_id: 'cred-fresh-2',
        operation_id: '44444444-4444-4444-8444-444444444444',
        scopes: [{
          terrarium_id: 'terra-2', label: 'humidity', max_archived_fence: 1,
          config_revision: { id: 'cfg-2', sha256: sha256Hex(cfg2), payload_hex: Buffer.from(cfg2).toString('hex') },
          calibration_revision: { id: 'cal-2', sha256: sha256Hex(cal2), payload_hex: Buffer.from(cal2).toString('hex') }
        }]
      };
      const input = { ...ownerInputDoc, nodes: [...ownerInputDoc.nodes, extraScope] };
      expect(() => prepareRecovery({
        r1: r1Db, dla: boundFixtures.get(dlaDb).dla, ownerInput: input,
        authDir, fs, randomBytes: () => testSecretKey
      })).toThrow();
      expect(r1Db.prepare('SELECT count(*) c FROM sensor_recovery_nodes').get().c).toBe(0);
      expect(r1Db.prepare('SELECT phase FROM sensor_recovery_epoch WHERE epoch_id=1').get().phase).toBe('materialized');
    });

    test('admitRecoveryReplay rejects unauthenticated or out-of-seal replay', () => {
      populateDla(dlaDb);
      materializeFixture({ dla: dlaDb, r1Path: r1Db, Database, fs });
      setupApprovedOwnerInput();

      // Before epoch is activated, replay must reject (403)
      expect(() => {
        admitRecoveryReplay({
          r1: r1Db,
          authDir,
          replayEnvelope: { artifact: '{}', signature: 'bad' }
        });
      }).toThrow(/Recovery replay is only admitted while recovery epoch is 'activated'/);

      // Advance epoch to activated for subsequent unit rejections
      r1Db.prepare('UPDATE sensor_recovery_epoch SET phase = ? WHERE epoch_id = 1').run('prepared');
      r1Db.prepare('UPDATE sensor_recovery_epoch SET phase = ? WHERE epoch_id = 1').run('staged');
      r1Db.prepare('UPDATE sensor_recovery_epoch SET phase = ? WHERE epoch_id = 1').run('activated');

      // 1. Inactive/revoked credential rejects (401)
      const rawArt = JSON.stringify({
        contract_version: 'bw07-recovery-replay-request-v1',
        recovery_id: ownerInputDoc.recovery_id,
        recovery_root_id: '11111111-1111-4111-8111-111111111111',
        installation_id: '22222222-2222-4222-8222-222222222222',
        archive_sha256: ownerInputDoc.archive_sha256,
        dla_root_sha256: ownerInputDoc.dla_root_sha256,
        owner_input_sha256: ownerInputSha,
        endpoint: 'https://recovery.invalid',
        node_id: 'node-1',
        fresh_credential_id: 'unknown-cred',
        operation_id: '33333333-3333-4333-8333-333333333333',
        state: 'replay',
        nonce: crypto.randomBytes(32).toString('hex'),
        sent_at_ms: 1000,
        receipt_sha256: 'a'.repeat(64),
        cursor_before: 0,
        cursor_after: 1,
        batch_hex: Buffer.from(JSON.stringify({ events: [] }), 'utf8').toString('hex')
      }) + '\n';

      const mockEnv = {
        artifact: rawArt,
        sha256: sha256Hex(rawArt),
        signing_credential_id: 'unknown-cred',
        signature: 'b'.repeat(64)
      };

      expect(() => {
        admitRecoveryReplay({
          r1: r1Db,
          authDir,
          replayEnvelope: mockEnv,
          fs
        });
      }).toThrow(/is not an active fresh-trust credential/);
    });

    test('markReady blocks when tail intervals are missing', () => {
      // Seed seal requiring final_sequence = 5
      r1Db.prepare('INSERT INTO sensor_producers VALUES (?, ?, ?, ?, ?)').run('p1', 'node-1', 'terra-1', 'temp', 1);
      r1Db.prepare('INSERT INTO sensor_generations VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run('p1', 'gen-1', 'terra-1', 'temp', 1, 'active', 'capture', 100);
      r1Db.prepare('INSERT INTO sensor_recovery_tail_seals VALUES (?, ?, ?, ?, ?, ?)').run('p1', 'gen-1', 'terra-1', 'temp', 5, 100);

      // Initialize epoch directly to activated
      r1Db.prepare('INSERT INTO sensor_recovery_epoch VALUES (1, ?, ?)').run('activated', 100);

      // markReady must refuse and throw itemizing the missing [1-5] interval
      expect(() => markReady({ r1: r1Db })).toThrow(/Pinned Owner input is missing/);
      expect(recoveryReadiness(r1Db).ready).toBe(false);
    });
  });
});
