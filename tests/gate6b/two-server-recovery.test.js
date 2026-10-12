'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const crypto = require('crypto');
const Database = require('better-sqlite3');
const { createExportRestoreMaterialization } = require('../helpers/bw07-two-server-dla');
const {
  PYTHON,
  copyPrivate,
  makeOwnerInput,
  postBytes,
  readPhysicalEvents,
  requestStatus,
  runPi,
  startServer
} = require('../helpers/bw07-two-server-lifecycle');
const { readVerifiedDlaIdentity } = require('../../lib/sensor-recovery-runtime/provenance');
const { canonicalRecoveryArtifact } = require('../../lib/sensor-recovery-canonical-artifacts');
const { signRecoveryEnvelope } = require('../../lib/sensor-recovery-canonical-transport');
const { B_KEYS } = require('../../lib/sensor-recovery-canonical-types');
const { RECOVERY_REPLAY_PATH, signSignedRequest } = require('../../lib/sensor-authority-auth');
const { hashSensorPayload } = require('../../lib/sensor-authority-canonical');
const {
  prepareRecovery, intakeAttestation, stageRecovery, activateRecovery, openSensorRecoveryRuntime,
  getRecoveryEpoch, markReady, recoveryReadiness, recoveryTailReport, assertTailReadiness
} = require('../../lib/sensor-recovery-runtime');

const REPO_ROOT = path.join(__dirname, '..', '..');
const PYTHON_FOR_VERIFY = PYTHON;

function makeReplayProbe({ pair, receipt, pointer, key, event, sequence, batchId, oldCredential = false }) {
  const nonce = crypto.randomBytes(32).toString('hex');
  const sentAtMs = Date.now();
  const eventFields = ['producer_id', 'generation_id', 'sequence', 'event_type', 'terrarium_id', 'label',
    'config_revision_id', 'calibration_revision_id', 'observed_at_utc', 'original_timestamp', 'source_timezone',
    ...(event.event_type === 'reading' ? ['raw_value', 'raw_unit', 'calibrated_value', 'calibrated_unit'] :
      event.event_type === 'heater_marker' ? ['heater_state', 'heater_reason'] : ['gap_range_end', 'gap_reason'])];
  const replayEvent = Object.fromEntries(eventFields.map(field => [field, field === 'sequence' ? sequence : event[field]]));
  replayEvent.payload_hash = hashSensorPayload(replayEvent);
  const batch = {
    batch_id: batchId, node_id: pair.value.node_id, producer_id: pointer.producer_id,
    generation_id: pointer.generation_id, fence: pointer.fence,
    terrarium_id: pointer.terrarium_id, label: pointer.label, events: [replayEvent]
  };
  const binding = Object.fromEntries(B_KEYS.map(keyName => [keyName, pair.value[keyName]]));
  const artifact = canonicalRecoveryArtifact({
    contract_version: 'bw07-recovery-replay-request-v1', ...binding,
    state: 'replay', nonce, sent_at_ms: sentAtMs, receipt_sha256: receipt.sha256,
    cursor_before: sequence === 1 ? 0 : 10, cursor_after: sequence,
    batch_hex: Buffer.from(JSON.stringify(batch), 'utf8').toString('hex')
  }, { isolatedLoopback: true });
  const envelope = signRecoveryEnvelope({ artifact, signingCredentialId: pair.value.fresh_credential_id,
    secretKey: key, isolatedLoopback: true });
  const fields = {
    protocol_version: 'v1', method: 'POST', path: RECOVERY_REPLAY_PATH,
    credential_id: oldCredential ? 'old-credential-a' : pair.value.fresh_credential_id,
    node_id: pair.value.node_id, batch_id: batch.batch_id, generation_id: batch.generation_id,
    fence: String(batch.fence), body_sha256: crypto.createHash('sha256').update(envelope.bytes).digest('hex'),
    timestamp: String(Math.floor(sentAtMs / 1000)), nonce
  };
  const headers = {
    'x-tt-protocol-version': fields.protocol_version, 'x-tt-method': fields.method,
    'x-tt-path': fields.path, 'x-tt-credential-id': fields.credential_id,
    'x-tt-node-id': fields.node_id, 'x-tt-batch-id': fields.batch_id,
    'x-tt-generation-id': fields.generation_id, 'x-tt-fence': fields.fence,
    'x-tt-body-sha256': fields.body_sha256, 'x-tt-timestamp': fields.timestamp,
    'x-tt-nonce': fields.nonce, 'x-tt-signature': signSignedRequest(key, fields)
  };
  return { bytes: envelope.bytes, headers };
}

describe('Gate 6b bounded DLA/R1 interoperability diagnostic', () => {
  let root;
  let chain;

  beforeAll(async () => {
    fs.mkdirSync(os.tmpdir(), { recursive: true, mode: 0o700 });
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'bw07-two-server-'));
    fs.chmodSync(root, 0o700);
    expect(path.dirname(root)).toBe(os.tmpdir());
    chain = await createExportRestoreMaterialization(root);
  }, 120000);

  afterAll(() => {
    if (chain) chain.close();
    if (root && fs.existsSync(root)) fs.rmSync(root, { recursive: true, force: true });
  });

  test('exports a real V10 snapshot, restores and opens DLA, and independently verifies three-way parity', () => {
    expect(chain.exported.sensorAuthority.tables.length).toBeGreaterThan(0);
    expect(chain.restored.dlaRoot).toBe(chain.exported.sensorAuthority.dla_root);
    expect(chain.dla.pragma('query_only', { simple: true })).toBe(1);
    const sourceEvents = chain.source.prepare('SELECT COUNT(*) AS count FROM sensor_events').get().count;
    const archiveEvents = chain.exported.sensorAuthority.context.physical_counts.sensor_events;
    const restoredEvents = chain.dla.prepare('SELECT COUNT(*) AS count FROM sensor_events').get().count;
    expect(archiveEvents).toBe(sourceEvents);
    expect(restoredEvents).toBe(sourceEvents);
    for (const table of ['sensor_events', 'sensor_config_revisions', 'sensor_calibration_revisions',
      'sensor_migration_premap_exclusions']) {
      const key = table === 'sensor_events' ? 'event_rowid' : table === 'sensor_migration_premap_exclusions'
        ? 'producer_id,generation_id,sequence' : 'revision_id';
      const sourceRows = table === 'sensor_events'
        ? chain.source.prepare('SELECT rowid AS event_rowid,* FROM sensor_events ORDER BY rowid').all()
        : chain.source.prepare(`SELECT * FROM ${table} ORDER BY ${key}`).all();
      const restoredRows = chain.dla.prepare(`SELECT * FROM ${table} ORDER BY ${key}`).all();
      expect(restoredRows).toEqual(sourceRows);
    }

    const verify = spawnSync(PYTHON_FOR_VERIFY, [
      '-I', '-B', path.join(REPO_ROOT, 'tools/gate6b/verify_dla.py'),
      '--source', chain.sourcePath,
      '--archive', chain.archivePath,
      '--dla', chain.dlaPath,
      '--json'
    ], { cwd: REPO_ROOT, encoding: 'utf8', timeout: 120000 });
    expect(verify.status).toBe(0);
    const result = JSON.parse(verify.stdout);
    expect(result.overall_parity).toBe(true);
    expect(result.dla_root).toBe(chain.exported.sensorAuthority.dla_root);
  }, 120000);

  test('attempts actual R1 materialization from the restored DLA without manufacturing readiness', () => {
    const materialized = chain.materialize();
    expect(materialized.epoch.phase).toBe('materialized');
    expect(chain.r1.pragma('application_id', { simple: true })).toBe(0x47523031);
    expect(chain.r1.prepare('SELECT COUNT(*) AS count FROM sensor_events').get().count)
      .toBe(chain.dla.prepare('SELECT COUNT(*) AS count FROM sensor_events').get().count);
  });

  test('DEFECT: markReady revalidates the loopback receipt without its isolated-loopback option', async () => {
    const key = crypto.randomBytes(32);
    const authDir = path.join(root, 'fresh-auth');
    const piCredentialDir = path.join(root, 'pi-auth');
    const piDbPath = path.join(root, 'pi.sqlite');
    const missingPiDbPath = path.join(root, 'pi-missing-tail.sqlite');
    fs.mkdirSync(authDir, { mode: 0o700 });
    fs.chmodSync(authDir, 0o700);
    fs.mkdirSync(piCredentialDir, { mode: 0o700 });
    fs.chmodSync(piCredentialDir, 0o700);
    let server = null;
    let port = 0;
    let r1 = chain.r1;
    const phaseHistory = [];
    try {
      const materialized = r1 ? { epoch: getRecoveryEpoch(r1) } : chain.materialize();
      phaseHistory.push(materialized.epoch.phase);
      const identity = readVerifiedDlaIdentity(chain.dla, chain.dlaPath, { fs });
      const events = readPhysicalEvents(chain.dla, 'producer-a', 'generation-a');
      expect(chain.dla.prepare("SELECT COUNT(*) AS count FROM sensor_generations WHERE state='retired'").get().count).toBe(2);
      expect(chain.dla.prepare('SELECT COUNT(*) AS count FROM sensor_migration_premap_exclusions').get().count).toBe(1);

      const disabled = await startServer({ dbPath: chain.r1Path, authDir, enabled: false });
      port = disabled.port;
      try {
        expect(await requestStatus(port)).toBe(503);
      } finally {
        await disabled.stop();
      }
      const endpoint = `http://127.0.0.1:${port}`;
      const ownerInput = makeOwnerInput({ dla: chain.dla, sourceIdentity: identity, endpoint });
      const node = ownerInput.nodes[0];
      const pairResult = prepareRecovery({ r1, dla: chain.dla, ownerInput, authDir, fs,
        isolatedLoopback: true, randomBytes: () => key });
      phaseHistory.push(pairResult.epoch.phase);
      const pair = pairResult.pairArtifacts[node.node_id];
      const ownerBinding = Object.fromEntries(B_KEYS.map(keyName => [keyName, pair.value[keyName]]));
      expect(r1.prepare('SELECT COUNT(*) AS count FROM sensor_recovery_event_exclusions').get().count).toBe(1);
      expect(r1.prepare(`SELECT COUNT(*) AS count FROM sensor_canonical_events
        WHERE producer_id='producer-a' AND generation_id='generation-a' AND sequence=1`).get().count).toBe(0);
      const pairEnvelope = signRecoveryEnvelope({ artifact: pair, signingCredentialId: node.fresh_credential_id,
        secretKey: key, isolatedLoopback: true });

      const piInit = runPi({ operation: 'init', database_path: piDbPath, credential_dir: piCredentialDir,
        pointer: {
          terrarium_id: 'terra', label: 'temp', producer_id: 'producer-a', generation_id: 'generation-a', fence: 1,
          config_revision: node.scopes[0].config_revision, calibration_revision: node.scopes[0].calibration_revision
        }, archive_events: events, binding: ownerBinding, key_hex: key.toString('hex') });
      expect(piInit.output.transition_store).toBe(true);
      expect(piInit.output.events).toBe(8);
      expect(fs.statSync(path.join(piCredentialDir, `${node.fresh_credential_id}.key`)).mode & 0o777).toBe(0o600);
      expect(fs.statSync(path.join(piCredentialDir, `${node.fresh_credential_id}.owner.json`)).mode & 0o777).toBe(0o600);

      const attested = runPi({ operation: 'attest', database_path: piDbPath,
        credential_dir: piCredentialDir, binding: ownerBinding, pair_envelope: pairEnvelope.bytes.toString('utf8') });
      const attestationEnvelope = attested.output.envelope;
      const attestationDoc = JSON.parse(JSON.parse(attestationEnvelope).artifact);
      expect(attestationDoc.active_assignments[0].counter_at_attestation).toBe(10);
      expect(runPi({ operation: 'progress', database_path: piDbPath,
        credential_dir: piCredentialDir, binding: ownerBinding }).output.outage_ticks).toBeGreaterThan(0);
      intakeAttestation({ r1, dla: chain.dla, authDir, pairArtifact: pair,
        attestationEnvelope, fs, isolatedLoopback: true });
      expect(r1.prepare('SELECT COUNT(*) AS count FROM sensor_recovery_attestations').get().count).toBe(1);

      const staged = stageRecovery({ r1, authDir, pairArtifacts: { [node.node_id]: pair },
        attestations: { [node.node_id]: attestationDoc }, fs, isolatedLoopback: true });
      phaseHistory.push(staged.epoch.phase);
      const authorizationEnvelope = JSON.stringify(staged.authorizationEnvelopes[node.node_id]);
      const applyInput = {
        operation: 'apply', database_path: piDbPath, credential_dir: piCredentialDir,
        binding: ownerBinding, pair_envelope: pairEnvelope.bytes.toString('utf8'),
        attestation_envelope: attestationEnvelope, authorization_envelope: authorizationEnvelope
      };
      const receiptEnvelopeText = runPi(applyInput).output.envelope;
      expect(JSON.parse(receiptEnvelopeText).artifact).toContain('"state":"switched"');
      expect(runPi(applyInput).output.envelope).toBe(receiptEnvelopeText);

      // Pi committed its switch. Reopen the R1 DB before recording its activation receipt.
      r1.close();
      r1 = openSensorRecoveryRuntime({ dbPath: chain.r1Path, Database, fs });
      chain.r1 = r1;
      expect(getRecoveryEpoch(r1).phase).toBe('staged');
      server = await startServer({ dbPath: chain.r1Path, authDir, enabled: true, port });
      const receiptEnvelope = JSON.parse(receiptEnvelopeText);
      const activationInput = {
        r1, dla: chain.dla, authDir, pairArtifacts: { [node.node_id]: pair },
        attestations: { [node.node_id]: attestationDoc },
        authorizations: { [node.node_id]: staged.authorizations[node.node_id] },
        receiptEnvelopes: { [node.node_id]: receiptEnvelope }, fs, isolatedLoopback: true
      };
      const activation = activateRecovery(activationInput);
      phaseHistory.push(activation.epoch.phase);
      const activationAck = JSON.stringify(activation.activationAcks[node.node_id]);
      expect(JSON.stringify(activateRecovery(activationInput).activationAcks[node.node_id])).toBe(activationAck);
      expect(recoveryReadiness(r1, { isolatedLoopback: true }).status).toBe(503);
      expect(await requestStatus(port, { path: '/normal-readiness-probe', method: 'GET' })).toBe(503);

      const acknowledgeInput = { operation: 'acknowledge', database_path: piDbPath,
        credential_dir: piCredentialDir, binding: ownerBinding, activation_ack_envelope: activationAck,
        authorization_envelope: authorizationEnvelope, receipt_envelope: receiptEnvelopeText };
      expect(runPi(acknowledgeInput).output.acknowledged).toBe(true);
      expect(runPi(acknowledgeInput).output.acknowledged).toBe(true);

      const historicalPointer = attestationDoc.active_assignments[0].pointer;
      const prefixEvent = events.find(event => event.sequence === 1);
      const receiptBinding = { sha256: receiptEnvelope.sha256 };
      const oldCredentialRequest = makeReplayProbe({ pair, receipt: receiptBinding, pointer: historicalPointer,
        key, event: prefixEvent, sequence: 1, batchId: 'old-credential-probe', oldCredential: true });
      expect((await postBytes(port, oldCredentialRequest.bytes, oldCredentialRequest.headers)).status).not.toBe(200);
      const outsideSealRequest = makeReplayProbe({ pair, receipt: receiptBinding, pointer: historicalPointer,
        key, event: prefixEvent, sequence: 11, batchId: 'outside-seal-probe' });
      expect((await postBytes(port, outsideSealRequest.bytes, outsideSealRequest.headers)).status).not.toBe(200);
      const supersededFenceRequest = makeReplayProbe({ pair, receipt: receiptBinding,
        pointer: { ...historicalPointer, fence: historicalPointer.fence + 1 },
        key, event: prefixEvent, sequence: 1, batchId: 'superseded-fence-probe' });
      expect((await postBytes(port, supersededFenceRequest.bytes, supersededFenceRequest.headers)).status).not.toBe(200);

      // Strict prefix retry adds zero rows; replaying the same signed nonce is rejected.
      const prefixRequest = makeReplayProbe({ pair, receipt: receiptBinding, pointer: historicalPointer,
        key, event: prefixEvent, sequence: 1, batchId: 'prefix-probe' });
      const physicalBeforePrefix = r1.prepare('SELECT COUNT(*) AS count FROM sensor_events').get().count;
      const canonicalBeforePrefix = r1.prepare('SELECT COUNT(*) AS count FROM sensor_canonical_events').get().count;
      expect((await postBytes(port, prefixRequest.bytes, prefixRequest.headers)).status).toBe(200);
      expect(r1.prepare('SELECT COUNT(*) AS count FROM sensor_events').get().count).toBe(physicalBeforePrefix);
      expect(r1.prepare('SELECT COUNT(*) AS count FROM sensor_canonical_events').get().count).toBe(canonicalBeforePrefix);
      expect((await postBytes(port, prefixRequest.bytes, prefixRequest.headers)).status).not.toBe(200);

      // A copied Pi DB missing sequence 7 must itemize the gap and cannot make R1 READY.
      copyPrivate(piDbPath, missingPiDbPath);
      const removed = runPi({ operation: 'delete_outbox', database_path: missingPiDbPath,
        credential_dir: piCredentialDir, binding: ownerBinding, producer_id: historicalPointer.producer_id,
        generation_id: historicalPointer.generation_id, sequence: 7 });
      expect(removed.output.deleted).toBe(1);
      const missingReplay = runPi({ operation: 'replay', database_path: missingPiDbPath,
        credential_dir: piCredentialDir, binding: ownerBinding });
      const generationKey = `${historicalPointer.producer_id}/${historicalPointer.generation_id}`;
      expect(missingReplay.output.completed).toBe(false);
      expect(missingReplay.output.identities).toBe(7);
      expect(missingReplay.output.missing).toEqual({ [generationKey]: [[7, 7]] });
      expect(missingReplay.output.progress_ticks).toBeGreaterThan(0);
      expect(recoveryTailReport(r1, { isolatedLoopback: true }).seals[0].missing_intervals)
        .toEqual([{ start: 7, end: 7, start_sequence: 7, end_sequence: 7, length: 1 }]);
      expect(() => assertTailReadiness(r1, { requireSeals: true })).toThrow(/incomplete tail coverage/);
      expect(recoveryReadiness(r1, { isolatedLoopback: true }).status).toBe(503);

      // The original Pi DB replays the retained row. Lose that response, restart both server and R1 DB,
      // then retry the same pending batch through the newly started real server process.
      const replayInput = { operation: 'replay', database_path: piDbPath,
        credential_dir: piCredentialDir, binding: ownerBinding, drop_first_response: true };
      const dropped = runPi(replayInput);
      expect(dropped.output).toMatchObject({ completed: false, lost_response: true, failure_type: 'ReplayTransportError' });
      expect(dropped.output.pending_batch_sha256).toMatch(/^[0-9a-f]{64}$/);
      expect(dropped.output.progress_ticks).toBeGreaterThanOrEqual(3);
      await server.stop();
      server = null;
      r1.close();
      r1 = openSensorRecoveryRuntime({ dbPath: chain.r1Path, Database, fs });
      chain.r1 = r1;
      expect(getRecoveryEpoch(r1).phase).toBe('activated');
      expect(r1.prepare('SELECT COUNT(*) AS count FROM sensor_events').get().count).toBe(8);
      expect(recoveryTailReport(r1, { isolatedLoopback: true }).seals[0].missing_intervals).toEqual([]);
      r1.close();
      server = await startServer({ dbPath: chain.r1Path, authDir, enabled: true, port });
      const replay = runPi({ operation: 'replay', database_path: piDbPath,
        credential_dir: piCredentialDir, binding: ownerBinding });
      expect(replay.output.completed).toBe(true);
      expect(replay.output.identities).toBe(8);
      expect(replay.output.missing).toEqual({});
      expect(replay.output.progress_ticks).toBeGreaterThanOrEqual(5);
      expect(replay.output.delivery.every(row => row[1] === 'acknowledged' && row[2] === 1)).toBe(true);

      // Activation retries after server restart return byte-identical ACKs and receipts.
      await server.stop();
      server = null;
      r1 = openSensorRecoveryRuntime({ dbPath: chain.r1Path, Database, fs });
      chain.r1 = r1;
      const activationRetry = activateRecovery({ ...activationInput, r1 });
      expect(JSON.stringify(activationRetry.activationAcks[node.node_id])).toBe(activationAck);
      expect(runPi(applyInput).output.envelope).toBe(receiptEnvelopeText);

      const prefixCount = chain.dla.prepare('SELECT COUNT(*) AS count FROM sensor_events').get().count;
      const canonicalPrefixCount = prefixCount - chain.dla.prepare(
        'SELECT COUNT(*) AS count FROM sensor_migration_premap_exclusions'
      ).get().count;
      expect(r1.prepare('SELECT COUNT(*) AS count FROM sensor_events').get().count).toBe(prefixCount + 5);
      expect(r1.prepare('SELECT COUNT(*) AS count FROM sensor_canonical_events').get().count).toBe(canonicalPrefixCount + 5);
      expect(r1.prepare(`SELECT COUNT(*) AS count FROM sensor_events WHERE producer_id=? AND generation_id=? AND sequence BETWEEN 1 AND 5`)
        .get(historicalPointer.producer_id, historicalPointer.generation_id).count).toBe(3);
      expect(r1.prepare(`SELECT COUNT(*) AS count FROM sensor_events WHERE producer_id=? AND generation_id=? AND sequence BETWEEN 6 AND 10`)
        .get(historicalPointer.producer_id, historicalPointer.generation_id).count).toBe(5);
      expect(r1.prepare('SELECT COUNT(*) AS count FROM sensor_recovery_event_exclusions').get().count).toBe(1);
      expect(r1.prepare(`SELECT COUNT(*) AS count FROM sensor_canonical_events
        WHERE producer_id=? AND generation_id=? AND sequence=1`)
        .get(historicalPointer.producer_id, historicalPointer.generation_id).count).toBe(0);
      const tail = recoveryTailReport(r1, { isolatedLoopback: true });
      expect(tail.prefix.complete).toBe(true);
      expect(tail.seals.every(seal => seal.complete)).toBe(true);
      expect(phaseHistory).toEqual(['materialized', 'prepared', 'staged', 'activated']);
      const ready = markReady({ r1, dla: chain.dla, isolatedLoopback: true });
      phaseHistory.push(ready.epoch.phase);
      expect(ready.ready).toBe(true);
      expect(recoveryReadiness(r1, { isolatedLoopback: true }).status).toBe(200);
      expect(phaseHistory).toEqual(['materialized', 'prepared', 'staged', 'activated', 'ready']);
    } finally {
      if (server) await server.stop();
    }
  }, 180000);

});
