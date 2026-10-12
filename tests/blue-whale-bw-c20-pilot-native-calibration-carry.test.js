'use strict';

// BW-C20:F native nondefault calibration-carry witness.
//
// This replaces the previously explicit "calibration carry is NOT QUALIFIED" limitation with
// genuine evidence: a pre-install seed rewrites the seeded calibration revision to a NONDEFAULT
// canonical payload, and the PUBLIC moveDestination path (driven through the approved pilot
// ledger + assignment domain/machine) carries that exact nondefault payload into a fresh
// calibration revision. The setup DML happens BEFORE recorder installation and is stated as an
// explicit precondition; the carry claim itself is produced afterwards through the public API
// and the real ledger, never by a post-recorder SQL rewrite.

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const {
  CALIBRATION_REVISION_ID,
  canonicalCalibrationPayload,
  createPilotCalibrationFixture
} = require('./helpers/bw-native-calibration-fixture');
const {
  createPilotAssignmentEnvironment,
  publishAndAcknowledge,
  buildSignedReceipt,
  buildTransport,
  serverWatermark
} = require('../tools/blue-whale/bw-c20-durable-admission/pilot-db-assignment-workflows');
const { getSourceProjectDescriptors } = require('../lib/sensor-authority-dla/source-spec');
const { decodeRow } = require('../lib/sensor-authority-dla/codec');

const NODE = 'node-a';
const LABEL = 'temp';
const SECONDARY = 'canopy-2';
const ZERO_CALIBRATION = '{"temp_offset_c":0,"humidity_offset_pct":0}';

const POSITIVE_CASES = [
  {
    terrariumId: 'rainforest-a',
    offsets: { temp_offset_c: -0.25, humidity_offset_pct: 1e-7 },
    expectedPayload: '{"temp_offset_c":-0.25,"humidity_offset_pct":1e-7}',
    scientific: '1e-7'
  },
  {
    terrariumId: 'desert-b',
    offsets: { temp_offset_c: 0.75, humidity_offset_pct: -12.5 },
    expectedPayload: '{"temp_offset_c":0.75,"humidity_offset_pct":-12.5}',
    scientific: null
  }
];

function makeScratch(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

/** Reassign the active source probe away (channel 0 -> channel 1) and commit the receipt. */
function driveReassignToRetired(env, fixture, terrariumId) {
  const reassignId = crypto.randomUUID();
  const nodeMap = env.createDomain(fixture.db).getNodeMap(NODE);
  const result = env.runDomain('reassign', domain => domain.reassign({
    operation_id: reassignId, node_id: NODE, base_version: nodeMap.node_version,
    source: { terrarium: terrariumId, label: LABEL },
    destination: { channel: 1, terrarium: terrariumId, name: 'Reassigned Sensor', purpose: 'ambient_temperature' },
    confirm_remove_all: false
  }));
  const published = publishAndAcknowledge(env, { operationId: reassignId, nodeId: NODE });
  const oldSeals = published.oldPointers.map(pointer => ({
    terrarium_id: pointer.terrarium_id, label: pointer.label, producer_id: pointer.producer_id,
    generation_id: pointer.generation_id, final_sequence: serverWatermark(env, pointer.producer_id, pointer.generation_id) + 5
  }));
  const signed = buildSignedReceipt(env, {
    operationId: reassignId, requestSha256: published.requestHash, operationSetSha256: published.operationSetHash,
    authorizationSha256: published.ackResult.value.authorization.sha256, grantSha256: published.ackResult.value.grant.sha256,
    newPointers: published.newPointers, oldSeals
  });
  const transport = buildTransport(env, { nodeId: NODE });
  const cursorBefore = env.cursor();
  env.machine.receipt({
    node_id: NODE, operation_id: reassignId, receipt: signed.receipt.bytes.toString(), receipt_sha256: signed.receipt.sha256,
    signing_credential_id: env.signingCredentialId, signature: signed.signature
  }, transport);
  const records = fixture.ledger.readRange({ after: cursorBefore, through: env.cursor() });
  const machineRecord = records.find(record => record.writerId === 'assignment-machine');
  const retiredSeries = fixture.db.prepare('SELECT series_id FROM sensor_logical_series WHERE terrarium_id=? AND recorded_label=? AND status=?')
    .get(terrariumId, LABEL, 'retired');
  return { reassignId, result, published, transport, machineRecord, retiredSeries };
}

describe('BW-C20:F native nondefault calibration carry', () => {
  test('fixture seeds the nondefault calibration before the recorder is installed', () => {
    const tmpDir = makeScratch('bw-native-calibration-seed-');
    const fixture = createPilotCalibrationFixture({
      scratchRoot: tmpDir,
      terrariumId: 'seed-check-c',
      calibrationOffsets: { temp_offset_c: -0.25, humidity_offset_pct: 1e-7 }
    });
    try {
      // Explicit precondition: the ledger is pristine, so no recorder transaction (and no
      // post-install DML) has run yet.
      expect(fixture.ledger.cursor().sequence).toBe('0');
      expect(fixture.calibrationRevisionId).toBe(CALIBRATION_REVISION_ID);
      expect(fixture.calibrationPayload).toBe(canonicalCalibrationPayload({ temp_offset_c: -0.25, humidity_offset_pct: 1e-7 }));
      expect(fixture.calibrationPayload).toBe('{"temp_offset_c":-0.25,"humidity_offset_pct":1e-7}');

      const seeded = fixture.db.prepare('SELECT terrarium_id, label, payload_json, payload_hash FROM sensor_calibration_revisions WHERE revision_id=?')
        .get(fixture.calibrationRevisionId);
      expect(seeded).toMatchObject({
        terrarium_id: 'seed-check-c', label: LABEL,
        payload_json: fixture.calibrationPayload, payload_hash: fixture.calibrationHash
      });

      // The node map is DERIVED during the V8 migration (before recorder installation) and it
      // already carries the nondefault calibration payload/hash. That proves the nondefault
      // seed predates installation rather than being a post-recorder mutation used to fake a
      // carry, and it keeps the node-map/calibration invariant consistent.
      const map = JSON.parse(fixture.db.prepare('SELECT map_blob FROM sensor_assignment_node_maps WHERE node_id=?').get(NODE).map_blob.toString('utf8'));
      expect(map.probes[0].calibration_revision.id).toBe(CALIBRATION_REVISION_ID);
      expect(map.probes[0].calibration_revision.payload).toBe(fixture.calibrationPayload);
      expect(map.probes[0].calibration_revision.sha256).toBe(fixture.calibrationHash);
      expect(map.probes[0].calibration_revision.payload).not.toBe(ZERO_CALIBRATION);
    } finally {
      fixture.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  describe.each(POSITIVE_CASES)('terrarium $terrariumId', scenario => {
    test('public moveDestination carries the exact nondefault canonical calibration revision', () => {
      const tmpDir = makeScratch('bw-native-calibration-carry-');
      const fixture = createPilotCalibrationFixture({
        scratchRoot: tmpDir,
        terrariumId: scenario.terrariumId,
        calibrationOffsets: scenario.offsets
      });
      const callerStore = new Map();
      const callerKey = crypto.randomBytes(32);
      callerStore.set('caller-owned', callerKey);
      const env = createPilotAssignmentEnvironment({
        pilotFixture: fixture,
        terrariumId: scenario.terrariumId,
        secondaryTerrariumId: SECONDARY,
        secretStore: callerStore
      });
      const secretSnapshot = Buffer.from(env.disposableSecret);
      try {
        expect(fixture.calibrationPayload).toBe(scenario.expectedPayload);

        // ---- reassign source active -> retired through the public domain/machine ----
        const { published, transport, machineRecord, retiredSeries } = driveReassignToRetired(env, fixture, scenario.terrariumId);
        expect(retiredSeries).toBeDefined();

        // Journal evidence: the transport nonce is a payload-free dropped touch only, and the
        // disposable signing secret never reaches the wire.
        expect(machineRecord).toBeDefined();
        expect(machineRecord.droppedTouches).toEqual(['sensor_credential_nonces']);
        const receiptWire = JSON.stringify(machineRecord);
        expect(receiptWire).not.toContain(transport.nonce);
        expect(receiptWire).not.toContain(secretSnapshot.toString('hex'));
        expect(receiptWire).not.toContain(secretSnapshot.toString('base64url'));

        // Source generation retired and history retained.
        expect(fixture.db.prepare('SELECT state FROM sensor_generations WHERE producer_id=? AND generation_id=?')
          .get(published.oldPointers[0].producer_id, published.oldPointers[0].generation_id).state).toBe('retired');
        const oldEventCount = fixture.db.prepare('SELECT count(*) c FROM sensor_events WHERE producer_id=? AND generation_id=?')
          .get(published.oldPointers[0].producer_id, published.oldPointers[0].generation_id).c;
        expect(oldEventCount).toBeGreaterThan(0);

        // ---- public moveDestination: retired series -> free channel 0 ----
        const moveId = crypto.randomUUID();
        const mapAfter = env.createDomain(fixture.db).getNodeMap(NODE);
        const cursorBeforeMove = env.cursor();
        const move = env.runDomain('move', domain => domain.moveDestination({
          operation_id: moveId, node_id: NODE, base_version: mapAfter.node_version,
          series_id: retiredSeries.series_id, terrarium: scenario.terrariumId, channel: 0
        }));
        const cursorAfterMove = env.cursor();
        expect(move).toMatchObject({ result: 'transition', phase: 'requested', name: LABEL });

        // Exact ledger range: readRange recomputes digests and validates contiguity.
        const moveRecords = fixture.ledger.readRange({ after: cursorBeforeMove, through: cursorAfterMove });
        expect(moveRecords).toHaveLength(1);
        const [moveRecord] = moveRecords;
        expect(moveRecord.writerId).toBe('assignment-domain');

        // New operation set blob carries the nondefault calibration revision (not config-only).
        const moveSet = JSON.parse(fixture.db.prepare('SELECT operation_set_blob FROM sensor_assignment_operations WHERE operation_id=?')
          .get(moveId).operation_set_blob.toString('utf8'));
        expect(moveSet.added).toHaveLength(1);
        const addedNew = moveSet.added[0].new;
        expect(addedNew.calibration_revision.payload).toBe(fixture.calibrationPayload);
        expect(addedNew.calibration_revision.sha256).toBe(fixture.calibrationHash);
        expect(addedNew.calibration_revision.id).not.toBe(fixture.calibrationRevisionId);

        // Actual DB row for the freshly generated carried revision.
        const newRevisionId = addedNew.calibration_revision.id;
        const newCalRow = fixture.db.prepare('SELECT revision_id, terrarium_id, label, payload_json, payload_hash FROM sensor_calibration_revisions WHERE revision_id=?')
          .get(newRevisionId);
        expect(newCalRow).toMatchObject({
          revision_id: newRevisionId, terrarium_id: scenario.terrariumId, label: LABEL,
          payload_json: fixture.calibrationPayload, payload_hash: fixture.calibrationHash
        });

        // Typed journal cells decoded through the real DLA descriptor + codec APIs.
        const descriptors = getSourceProjectDescriptors();
        const calChange = moveRecord.changes
          .filter(change => change.table === 'sensor_calibration_revisions')
          .find(change => change.key.revision_id === newRevisionId);
        expect(calChange).toBeDefined();
        const decoded = decodeRow(calChange.cells, descriptors.sensor_calibration_revisions.projectedColumns);
        expect(decoded.terrarium_id).toBe(scenario.terrariumId);
        expect(decoded.label).toBe(LABEL);
        expect(decoded.payload_json).toBe(fixture.calibrationPayload);
        expect(decoded.payload_hash).toBe(fixture.calibrationHash);
        expect(decoded.payload_json).not.toBe(ZERO_CALIBRATION);
        if (scenario.scientific) expect(decoded.payload_json).toContain(scenario.scientific);

        // The historical source revision is immutable and old events are retained.
        expect(fixture.db.prepare('SELECT payload_json, payload_hash FROM sensor_calibration_revisions WHERE revision_id=?')
          .get(fixture.calibrationRevisionId)).toMatchObject({
          payload_json: fixture.calibrationPayload, payload_hash: fixture.calibrationHash
        });
        expect(fixture.db.prepare('SELECT count(*) c FROM sensor_events WHERE producer_id=? AND generation_id=?')
          .get(published.oldPointers[0].producer_id, published.oldPointers[0].generation_id).c).toBe(oldEventCount);

        // Disposal zeroes only the environment-owned key and preserves caller Map entries.
        env.dispose();
        expect(env.disposableSecret.every(byte => byte === 0)).toBe(true);
        expect(callerStore.has(env.signingCredentialId)).toBe(false);
        expect(callerStore.get('caller-owned')).toBe(callerKey);
      } finally {
        env.dispose();
        fixture.close();
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });
  });

  test('moveDestination refuses still-active, wrong-terrarium and occupied-channel moves', () => {
    const tmpDir = makeScratch('bw-native-calibration-refusal-');
    const terrariumId = 'refusal-c';
    const fixture = createPilotCalibrationFixture({
      scratchRoot: tmpDir,
      terrariumId,
      calibrationOffsets: { temp_offset_c: -0.25, humidity_offset_pct: 1e-7 }
    });
    const env = createPilotAssignmentEnvironment({ pilotFixture: fixture, terrariumId, secondaryTerrariumId: SECONDARY });
    try {
      const activeSeries = fixture.db.prepare('SELECT series_id FROM sensor_logical_series WHERE terrarium_id=? AND recorded_label=? AND status=?')
        .get(terrariumId, LABEL, 'active');
      const map0 = env.createDomain(fixture.db).getNodeMap(NODE);

      // Source still active -> refuse.
      expect(() => env.runDomain('move', domain => domain.moveDestination({
        operation_id: crypto.randomUUID(), node_id: NODE, base_version: map0.node_version,
        series_id: activeSeries.series_id, terrarium: terrariumId, channel: 1
      }))).toThrow(expect.objectContaining({ code: 'SENSOR_ASSIGNMENT_MOVE_BLOCKED' }));

      // Wrong terrarium -> refuse before the active check.
      expect(() => env.runDomain('move', domain => domain.moveDestination({
        operation_id: crypto.randomUUID(), node_id: NODE, base_version: map0.node_version,
        series_id: activeSeries.series_id, terrarium: SECONDARY, channel: 1
      }))).toThrow(expect.objectContaining({ code: 'SENSOR_ASSIGNMENT_MOVE_TERRARIUM_MISMATCH' }));

      // Retire the source, then moving back onto the occupied channel refuses.
      const { retiredSeries } = driveReassignToRetired(env, fixture, terrariumId);
      const mapAfter = env.createDomain(fixture.db).getNodeMap(NODE);
      expect(() => env.runDomain('move', domain => domain.moveDestination({
        operation_id: crypto.randomUUID(), node_id: NODE, base_version: mapAfter.node_version,
        series_id: retiredSeries.series_id, terrarium: terrariumId, channel: 1
      }))).toThrow(expect.objectContaining({ code: 'SENSOR_ASSIGNMENT_CHANNEL_CONFLICT' }));
    } finally {
      env.dispose();
      fixture.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
