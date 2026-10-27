'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const { createPilotDbFixture } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-db-fixtures');
const {
  FIXED_NOW,
  createPilotAssignmentEnvironment,
  requestChannelTransition,
  publishAndAcknowledge,
  buildSignedReceipt,
  buildTransport,
  serverWatermark
} = require('../tools/blue-whale/bw-c20-durable-admission/pilot-db-assignment-workflows');
const logicalCanonical = require('../lib/sensor-logical-series-canonical');
const v3 = require('../lib/sensor-assignment-v3-canonical');
const { getSourceProjectDescriptors } = require('../lib/sensor-authority-dla/source-spec');
const { decodeRow } = require('../lib/sensor-authority-dla/codec');

const NODE = 'node-a';
const TERRARIUM = 'forest-1';
const SECONDARY = 'canopy-2';

describe('BW-C20:F native assignment workflow witnesses', () => {
  let tmpDir;
  let fixture;
  let env;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-native-assignment-'));
    fixture = createPilotDbFixture({ scratchRoot: tmpDir, scale: 16, terrariumId: TERRARIUM });
    env = createPilotAssignmentEnvironment({ pilotFixture: fixture });
  });

  afterEach(() => {
    if (env) env.dispose();
    if (fixture) fixture.close();
    if (tmpDir && fs.existsSync(tmpDir)) fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function driveFullReceipt(operationId) {
    const request = requestChannelTransition(env, { operationId, nodeId: NODE, terrariumId: TERRARIUM, label: 'temp', channel: 1 });
    expect(request.result).toBe('transition');
    const published = publishAndAcknowledge(env, { operationId, nodeId: NODE });
    const oldSeals = published.oldPointers.map(pointer => ({
      terrarium_id: pointer.terrarium_id, label: pointer.label, producer_id: pointer.producer_id,
      generation_id: pointer.generation_id, final_sequence: serverWatermark(env, pointer.producer_id, pointer.generation_id) + 10
    }));
    const { receipt, signature } = buildSignedReceipt(env, {
      operationId, requestSha256: published.requestHash, operationSetSha256: published.operationSetHash,
      authorizationSha256: published.ackResult.value.authorization.sha256, grantSha256: published.ackResult.value.grant.sha256,
      newPointers: published.newPointers, oldSeals
    });
    return { published, receipt, signature, oldSeals };
  }

  describe('machine receipt with authenticated transport', () => {
    test('full receipt commits typed native changes and a payload-free nonce dropped touch', () => {
      const operationId = crypto.randomUUID();
      const { published, receipt, signature } = driveFullReceipt(operationId);
      const transport = buildTransport(env, { nodeId: NODE });

      // Cursor captured immediately before the receipt so the journal range proves exactly
      // what the one machine call committed.
      const cursorBefore = env.cursor();
      const result = env.machine.receipt({
        node_id: NODE, operation_id: operationId, receipt: receipt.bytes.toString(),
        receipt_sha256: receipt.sha256, signing_credential_id: env.signingCredentialId, signature
      }, transport);
      const cursorAfter = env.cursor();

      expect(result.value).toMatchObject({ mode: 'config-transition-receipt', node_id: NODE, operation_id: operationId, committed: true, state: 'committed' });

      // Authoritative journal evidence: the genuine ledger readRange recomputes each stored
      // digest and verifies contiguity/parent chain across the exact committed range.
      const records = fixture.ledger.readRange({ after: cursorBefore, through: cursorAfter });
      const machineRecords = records.filter(record => record.writerId === 'assignment-machine');
      expect(machineRecords).toHaveLength(1);
      const [machineRecord] = machineRecords;

      // Transport nonce is recorded ONLY as a payload-free dropped touch (table name only).
      expect(machineRecord.droppedTouches).toEqual(['sensor_credential_nonces']);
      expect(machineRecord.droppedTouches.every(entry => typeof entry === 'string')).toBe(true);

      // Decode the typed state cells through the real DLA descriptor + codec APIs and assert
      // the OLD generation retired and the NEW generation active by exact table/key.
      const descriptors = getSourceProjectDescriptors();
      const generationChanges = machineRecord.changes.filter(change => change.table === 'sensor_generations');
      const decodedState = pointer => {
        const change = generationChanges.find(entry =>
          entry.key.producer_id === pointer.producer_id && entry.key.generation_id === pointer.generation_id);
        expect(change).toBeDefined();
        return decodeRow(change.cells, descriptors.sensor_generations.projectedColumns).state;
      };
      expect(decodedState(published.oldPointers[0])).toBe('retired');
      expect(decodedState(published.newPointers[0])).toBe('active');

      // Independent physical DB reads confirm the same committed native state.
      expect(fixture.db.prepare('SELECT phase FROM sensor_assignment_operations WHERE operation_id=?').get(operationId).phase).toBe('committed');
      expect(fixture.db.prepare('SELECT state FROM sensor_generations WHERE producer_id=? AND generation_id=?').get(published.oldPointers[0].producer_id, published.oldPointers[0].generation_id).state).toBe('retired');
      expect(fixture.db.prepare('SELECT state FROM sensor_generations WHERE producer_id=? AND generation_id=?').get(published.newPointers[0].producer_id, published.newPointers[0].generation_id).state).toBe('active');
      expect(fixture.db.prepare('SELECT count(*) c FROM sensor_assignment_receipts WHERE operation_id=?').get(operationId).c).toBe(1);

      // Secret/nonce privacy scans: neither the transport nonce nor the disposable signing
      // secret may appear anywhere in the committed journal wire.
      const serialized = JSON.stringify(machineRecord);
      expect(serialized).not.toContain(transport.nonce);
      expect(serialized).not.toContain(env.disposableSecret.toString('hex'));
      expect(serialized).not.toContain(env.disposableSecret.toString('base64url'));
      // The consumed nonce is physically committed (correct replay protection) while the
      // journal carries only its payload-free table-name touch.
      expect(fixture.db.prepare('SELECT count(*) c FROM sensor_credential_nonces WHERE nonce=?').get(transport.nonce).c).toBe(1);
    });

    test('bad receipt signature refuses before any ledger advance', () => {
      const operationId = crypto.randomUUID();
      const { receipt } = driveFullReceipt(operationId);
      const cursorBefore = env.cursor();
      const journalBefore = env.journalRecords().length;
      const transport = buildTransport(env, { nodeId: NODE });

      expect(() => env.machine.receipt({
        node_id: NODE, operation_id: operationId, receipt: receipt.bytes.toString(),
        receipt_sha256: receipt.sha256, signing_credential_id: env.signingCredentialId, signature: '0'.repeat(64)
      }, transport)).toThrow(expect.objectContaining({ code: 'SENSOR_ASSIGNMENT_RECEIPT_CONFLICT' }));

      expect(env.cursor()).toEqual(cursorBefore);
      expect(env.journalRecords().length).toBe(journalBefore);
      expect(fixture.db.prepare('SELECT phase FROM sensor_assignment_operations WHERE operation_id=?').get(operationId).phase).toBe('acknowledged');
      expect(fixture.db.prepare('SELECT count(*) c FROM sensor_credential_nonces WHERE nonce=?').get(transport.nonce).c).toBe(0);
      expect(fixture.db.prepare('SELECT count(*) c FROM _bw_tx_touches').get().c).toBe(0);
    });

    test('replayed authenticated nonce refuses with a typed replay error', () => {
      const nonce = crypto.randomBytes(32).toString('hex');
      const first = buildTransport(env, { nodeId: NODE, nonceHex: nonce });
      env.machine.fetch({ node_id: NODE, allow_publish: false }, first);
      expect(fixture.db.prepare('SELECT count(*) c FROM sensor_credential_nonces WHERE nonce=?').get(nonce).c).toBe(1);

      // Snapshot cursor + journal length + nonce rowcount + touches after the successful fetch.
      const cursorBefore = env.cursor();
      const journalBefore = env.journalRecords().length;
      const nonceRowsBefore = fixture.db.prepare('SELECT count(*) c FROM sensor_credential_nonces').get().c;
      expect(fixture.db.prepare('SELECT count(*) c FROM _bw_tx_touches').get().c).toBe(0);

      const replay = buildTransport(env, { nodeId: NODE, nonceHex: nonce });
      expect(() => env.machine.fetch({ node_id: NODE, allow_publish: false }, replay))
        .toThrow(expect.objectContaining({ code: 'SENSOR_AUTH_NONCE_REPLAY' }));

      // The failed replay advances nothing: same cursor, journal, nonce rows and zero touches.
      expect(env.cursor()).toEqual(cursorBefore);
      expect(env.journalRecords().length).toBe(journalBefore);
      expect(fixture.db.prepare('SELECT count(*) c FROM sensor_credential_nonces').get().c).toBe(nonceRowsBefore);
      expect(fixture.db.prepare('SELECT count(*) c FROM sensor_credential_nonces WHERE nonce=?').get(nonce).c).toBe(1);
      expect(fixture.db.prepare('SELECT count(*) c FROM _bw_tx_touches').get().c).toBe(0);
    });

    test('fetch resolves the genuine active credential identity and signs with its bound secret', () => {
      const activeCredential = fixture.db.prepare("SELECT credential_id FROM sensor_node_credentials WHERE node_id=? AND state='active'").get(NODE).credential_id;
      expect(activeCredential).toBe(env.signingCredentialId);

      const operationId = crypto.randomUUID();
      requestChannelTransition(env, { operationId, nodeId: NODE, terrariumId: TERRARIUM, label: 'temp', channel: 1 });
      const result = env.machine.fetch({ node_id: NODE, allow_publish: true }, buildTransport(env, { nodeId: NODE }));

      expect(result.value.signing_credential_id).toBe(activeCredential);
      // Identity-bound signing: the response verifies only under the exact generated secret
      // bound to that credential id, not a shared key for arbitrary ids.
      expect(result.value.signature).toBe(v3.hmac(env.disposableSecret, 'bw07-config-transition-fetch-v1', NODE, result.value.operation_sha256));
    });

    test('a receipt under an unknown signing credential fails closed with no advance', () => {
      const operationId = crypto.randomUUID();
      const { receipt } = driveFullReceipt(operationId);
      const transport = buildTransport(env, { nodeId: NODE });
      const cursorBefore = env.cursor();
      const journalBefore = env.journalRecords().length;
      const nonceRowsBefore = fixture.db.prepare('SELECT count(*) c FROM sensor_credential_nonces').get().c;

      expect(() => env.machine.receipt({
        node_id: NODE, operation_id: operationId, receipt: receipt.bytes.toString(),
        receipt_sha256: receipt.sha256, signing_credential_id: 'cred-not-enrolled', signature: '0'.repeat(64)
      }, transport)).toThrow(expect.objectContaining({ code: 'SENSOR_ASSIGNMENT_SIGNER_UNAVAILABLE' }));

      expect(env.cursor()).toEqual(cursorBefore);
      expect(env.journalRecords().length).toBe(journalBefore);
      expect(fixture.db.prepare('SELECT count(*) c FROM sensor_credential_nonces').get().c).toBe(nonceRowsBefore);
      expect(fixture.db.prepare('SELECT phase FROM sensor_assignment_operations WHERE operation_id=?').get(operationId).phase).toBe('acknowledged');
    });

    test('a transport bound to the wrong node or credential refuses before any nonce write', () => {
      const operationId = crypto.randomUUID();
      requestChannelTransition(env, { operationId, nodeId: NODE, terrariumId: TERRARIUM, label: 'temp', channel: 1 });

      const cases = [
        buildTransport(env, { nodeId: NODE, credentialId: 'cred-canary-revoked' }),
        buildTransport(env, { nodeId: 'node-b' }),
        buildTransport(env, { nodeId: NODE, credentialId: 'cred-not-enrolled' })
      ];
      for (const transport of cases) {
        const cursorBefore = env.cursor();
        const journalBefore = env.journalRecords().length;
        const nonceRowsBefore = fixture.db.prepare('SELECT count(*) c FROM sensor_credential_nonces').get().c;
        expect(() => env.machine.fetch({ node_id: NODE, allow_publish: false }, transport))
          .toThrow(expect.objectContaining({ code: 'SENSOR_CREDENTIAL_UNAUTHORIZED' }));
        expect(env.cursor()).toEqual(cursorBefore);
        expect(env.journalRecords().length).toBe(journalBefore);
        expect(fixture.db.prepare('SELECT count(*) c FROM sensor_credential_nonces').get().c).toBe(nonceRowsBefore);
        expect(fixture.db.prepare('SELECT count(*) c FROM _bw_tx_touches').get().c).toBe(0);
      }
    });
  });

  describe('reassign / move / block / clear native paths', () => {
    test('reassign retires the source generation and starts a new active logical series', () => {
      const operationId = crypto.randomUUID();
      const nodeMap = env.createDomain(fixture.db).getNodeMap(NODE);
      const result = env.runDomain('reassign', domain => domain.reassign({
        operation_id: operationId, node_id: NODE, base_version: nodeMap.node_version,
        source: { terrarium: TERRARIUM, label: 'temp' },
        destination: { channel: 1, terrarium: TERRARIUM, name: 'Reassigned Sensor', purpose: 'ambient_temperature' },
        confirm_remove_all: false
      }));
      expect(result).toMatchObject({ result: 'transition', phase: 'requested', series_id: `series-${operationId}` });

      const set = JSON.parse(fixture.db.prepare('SELECT operation_set_blob FROM sensor_assignment_operations WHERE operation_id=?').get(operationId).operation_set_blob.toString('utf8'));
      expect(set.removed.map(entry => entry.label)).toEqual(['temp']);
      expect(set.added.map(entry => entry.label)).toEqual([`series-${operationId}`]);
      expect(fixture.db.prepare("SELECT status FROM sensor_logical_series WHERE series_id=?").get(`series-${operationId}`).status).toBe('staged');

      const published = publishAndAcknowledge(env, { operationId, nodeId: NODE });
      const oldSeals = published.oldPointers.map(pointer => ({
        terrarium_id: pointer.terrarium_id, label: pointer.label, producer_id: pointer.producer_id,
        generation_id: pointer.generation_id, final_sequence: serverWatermark(env, pointer.producer_id, pointer.generation_id) + 5
      }));
      const { receipt, signature } = buildSignedReceipt(env, {
        operationId, requestSha256: published.requestHash, operationSetSha256: published.operationSetHash,
        authorizationSha256: published.ackResult.value.authorization.sha256, grantSha256: published.ackResult.value.grant.sha256,
        newPointers: published.newPointers, oldSeals
      });
      env.machine.receipt({
        node_id: NODE, operation_id: operationId, receipt: receipt.bytes.toString(), receipt_sha256: receipt.sha256,
        signing_credential_id: env.signingCredentialId, signature
      }, buildTransport(env, { nodeId: NODE }));

      // Retired history preserved; new series active
      expect(fixture.db.prepare('SELECT status FROM sensor_logical_series WHERE name=?').get('temp').status).toBe('retired');
      expect(fixture.db.prepare('SELECT status FROM sensor_logical_series WHERE series_id=?').get(`series-${operationId}`).status).toBe('active');
      expect(fixture.db.prepare('SELECT state FROM sensor_generations WHERE producer_id=? AND generation_id=?').get(published.oldPointers[0].producer_id, published.oldPointers[0].generation_id).state).toBe('retired');
      expect(fixture.db.prepare('SELECT state FROM sensor_generations WHERE producer_id=? AND generation_id=?').get(published.newPointers[0].producer_id, published.newPointers[0].generation_id).state).toBe('active');
    });

    test('moveDestination re-adds a retired series scope with a fresh config revision', () => {
      const reassignId = crypto.randomUUID();
      const nodeMap = env.createDomain(fixture.db).getNodeMap(NODE);
      env.runDomain('reassign', domain => domain.reassign({
        operation_id: reassignId, node_id: NODE, base_version: nodeMap.node_version,
        source: { terrarium: TERRARIUM, label: 'temp' },
        destination: { channel: 1, terrarium: TERRARIUM, name: 'Reassigned Sensor', purpose: 'ambient_temperature' },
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
      env.machine.receipt({
        node_id: NODE, operation_id: reassignId, receipt: signed.receipt.bytes.toString(), receipt_sha256: signed.receipt.sha256,
        signing_credential_id: env.signingCredentialId, signature: signed.signature
      }, buildTransport(env, { nodeId: NODE }));

      const retiredSeries = fixture.db.prepare("SELECT series_id FROM sensor_logical_series WHERE name='temp'").get();
      expect(fixture.db.prepare("SELECT status FROM sensor_logical_series WHERE series_id=?").get(retiredSeries.series_id).status).toBe('retired');

      const moveId = crypto.randomUUID();
      const mapAfter = env.createDomain(fixture.db).getNodeMap(NODE);
      const move = env.runDomain('move', domain => domain.moveDestination({
        operation_id: moveId, node_id: NODE, base_version: mapAfter.node_version,
        series_id: retiredSeries.series_id, terrarium: TERRARIUM, channel: 0
      }));
      expect(move).toMatchObject({ result: 'transition', phase: 'requested', name: 'temp' });
      const moveSet = JSON.parse(fixture.db.prepare('SELECT operation_set_blob FROM sensor_assignment_operations WHERE operation_id=?').get(moveId).operation_set_blob.toString('utf8'));
      expect(moveSet.added.map(entry => entry.label)).toEqual(['temp']);
      // Positive config evidence only: the re-added scope carries the requested fresh config
      // revision (channel 0, this terrarium/label).
      const addedConfig = JSON.parse(moveSet.added[0].new.config_revision.payload);
      expect(addedConfig).toMatchObject({ channel: 0, terrarium: TERRARIUM, label: 'temp' });
      // Calibration carry with nondefault offsets remains NOT QUALIFIED by this fixture: the
      // pilot seed only ever holds the zero calibration revision, so no carry is asserted and
      // no protected-database seed is faked here.
    });

    test('block and clearBlock exercise native durable phase fields and refusals', () => {
      const operationId = crypto.randomUUID();
      requestChannelTransition(env, { operationId, nodeId: NODE, terrariumId: TERRARIUM, label: 'temp', channel: 1 });

      const blocked = env.runDomain('block', domain => domain.block(operationId, 'SENSOR_TEST_BLOCK'));
      expect(blocked).toMatchObject({ operation_id: operationId, phase: 'requested', blocked_code: 'SENSOR_TEST_BLOCK' });
      const row = fixture.db.prepare('SELECT phase, blocked_code, blocked_from_phase FROM sensor_assignment_operations WHERE operation_id=?').get(operationId);
      expect(row).toMatchObject({ phase: 'requested', blocked_code: 'SENSOR_TEST_BLOCK', blocked_from_phase: 'requested' });

      const cleared = env.runDomain('clear', domain => domain.clearBlock(operationId));
      expect(cleared).toMatchObject({ operation_id: operationId, cleared: true });
      expect(fixture.db.prepare('SELECT blocked_code, blocked_from_phase FROM sensor_assignment_operations WHERE operation_id=?').get(operationId)).toEqual({ blocked_code: null, blocked_from_phase: null });

      // Refusals preserved: invalid block code and clearing a non-blocked operation
      expect(() => env.runDomain('block', domain => domain.block(operationId, '')))
        .toThrow(expect.objectContaining({ code: 'SENSOR_ASSIGNMENT_BLOCK_INVALID' }));
      expect(() => env.runDomain('clear', domain => domain.clearBlock(operationId)))
        .toThrow(expect.objectContaining({ code: 'SENSOR_ASSIGNMENT_NOT_BLOCKED' }));
      expect(() => env.runDomain('block', domain => domain.block(crypto.randomUUID(), 'X')))
        .toThrow(expect.objectContaining({ code: 'SENSOR_ASSIGNMENT_OPERATION_UNAVAILABLE' }));
    });
  });

  describe('logical series companion metadata', () => {
    test('export + preview tie the confirmation code to the full canonical document and refuse conflicts', () => {
      const db = new (require('better-sqlite3'))(':memory:');
      require('../lib/sensor-authority-current-schema').createCurrentSensorAuthoritySchema(db);
      expect(db.prepare("SELECT COUNT(*) count FROM sqlite_master WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite@_%' ESCAPE '@'").get().count).toBe(168);
      const domain = require('../lib/sensor-assignment-domain').createSensorAssignmentDomain({ database: db, now: () => FIXED_NOW });
      const { heldCoordinator, buildV2Document } = require('./helpers/sensor-logical-v2-domain-fixture');
      const { importConfirmationCodeV2 } = require('../lib/sensor-logical-series-v2-canonical');
      try {
      const document = domain.exportLogicalSeriesMetadata();
      expect(document).toMatchObject({ version: 2, source_schema: 10 });
      heldCoordinator(db, document);
      const preview = domain.previewLogicalSeriesMetadata(document, env.validateTerrarium);
      expect(preview.contract_version).toBe('sensor-logical-series-import-preview-v2');
      expect(preview.document_sha256).toBe(document.document_sha256);
      expect(preview.confirmation_code).toBe(importConfirmationCodeV2(document.document_sha256));
      const args = { document, document_sha256: document.document_sha256, confirmation_code: preview.confirmation_code };
      expect(domain.applyLogicalSeriesMetadata(args, env.validateTerrarium).replayed).toBe(false);
      expect(domain.applyLogicalSeriesMetadata(args, env.validateTerrarium).replayed).toBe(true);
      const proofBefore = db.prepare('SELECT * FROM sensor_logical_import_applications').all();
      expect(proofBefore).toHaveLength(1);

      // Unknown explicit terrarium is rejected before any ledger advance
      const baseSeries = buildV2Document({ seriesSpecs: [{ series_id: 'series-11111111-1111-4111-8111-111111111111',
        terrarium_id: TERRARIUM, recorded_label: 'temp', name: 'Temp', purpose: 'Ambient', status: 'active', created_at_ms: 100 }] }).value.series[0];
      const foreignSeriesPayload = { ...baseSeries, terrarium_id: 'rogue-unknown' };
      delete foreignSeriesPayload.entry_sha256;
      const foreignSeries = { ...foreignSeriesPayload, entry_sha256: logicalCanonical.sha256(logicalCanonical.canonicalBytes(foreignSeriesPayload)) };
      const foreignReservationPayload = { terrarium_id: 'rogue-unknown', name: baseSeries.name, series_id: baseSeries.series_id, reserved_at_ms: baseSeries.created_at_ms };
      const foreignReservation = { ...foreignReservationPayload, entry_sha256: logicalCanonical.sha256(logicalCanonical.canonicalBytes(foreignReservationPayload)) };
      const unknownPayload = {
        format: document.format, version: document.version, generated_at: document.generated_at, source_schema: document.source_schema,
        series: [foreignSeries], name_events: [], rename_requests: [], purpose_events: [], purpose_requests: [], name_reservations: [foreignReservation], memberships: []
      };
      const unknownDoc = { ...unknownPayload, document_sha256: logicalCanonical.sha256(logicalCanonical.canonicalBytes(unknownPayload)) };
      const cursorBefore = env.cursor();
      heldCoordinator(db, unknownDoc);
      const currentStoreBefore = db.serialize();
      expect(() => domain.previewLogicalSeriesMetadata(unknownDoc, env.validateTerrarium))
        .toThrow(expect.objectContaining({ code: 'SENSOR_LOGICAL_TERRARIUM_UNKNOWN' }));
      expect(env.cursor()).toEqual(cursorBefore);
      expect(db.serialize()).toEqual(currentStoreBefore);
      expect(db.prepare('SELECT * FROM sensor_logical_import_applications').all()).toEqual(proofBefore);

      // Wrong document hash is rejected
      const tampered = { ...document, document_sha256: 'f'.repeat(64) };
      expect(() => domain.previewLogicalSeriesMetadata(tampered, env.validateTerrarium))
        .toThrow(expect.objectContaining({ code: 'SENSOR_LOGICAL_IMPORT_INVALID' }));
      expect(db.prepare('SELECT * FROM sensor_logical_import_applications').all()).toEqual(proofBefore);
      expect(db.serialize()).toEqual(currentStoreBefore);
      } finally { db.close(); }
    });

    test('pilot V11 rejects current export, preview and apply at the schema boundary without ledger advance', () => {
      const domain = env.createDomain(fixture.db);
      expect(fixture.db.pragma('user_version', { simple: true })).toBe(11);
      const cursorBefore = env.cursor();
      const journalBefore = env.journalRecords().length;
      for (const invoke of [() => domain.exportLogicalSeriesMetadata(),
        () => domain.previewLogicalSeriesMetadata(null, env.validateTerrarium),
        () => env.runDomain('apply-metadata', txDomain => txDomain.applyLogicalSeriesMetadata(null, env.validateTerrarium))]) {
        expect(invoke).toThrow(expect.objectContaining({ code: 'SENSOR_AUTHORITY_SCHEMA_VERSION_INVALID', message: 'Sensor authority database must be schema version 10.' }));
      }
      expect(env.cursor()).toEqual(cursorBefore);
      expect(env.journalRecords().length).toBe(journalBefore);
      expect(fixture.db.prepare('SELECT count(*) c FROM _bw_tx_touches').get().c).toBe(0);
    });
  });

  describe('fault-after-native-transition rollback', () => {
    test('a fault raised after a real native transition rolls back rows, journal, cursor and touches', () => {
      const faultTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-native-assignment-fault-'));
      let armed = false;
      const faultFixture = createPilotDbFixture({
        scratchRoot: faultTmp, scale: 16, terrariumId: TERRARIUM,
        fault: point => { if (armed && point === 'before_commit') throw new Error('INJECTED_FAULT_before_commit'); }
      });
      let faultEnv;
      try {
        faultEnv = createPilotAssignmentEnvironment({ pilotFixture: faultFixture });
        const operationId = crypto.randomUUID();
        const nodeMap = faultEnv.createDomain(faultFixture.db).getNodeMap(NODE);
        const cursorBefore = faultEnv.cursor();
        const journalBefore = faultEnv.journalRecords().length;

        armed = true;
        let injected = null;
        try {
          faultEnv.runDomain('request', domain => domain.request({
            operation_id: operationId, node_id: NODE, base_version: nodeMap.node_version, intent: 'save',
            history_policy: 'preserve', probes: [{ channel: 1, terrarium: TERRARIUM, label: 'temp' }],
            reset_scopes: [], confirm_remove_all: false
          }));
        } catch (error) { injected = error; } finally { armed = false; }

        expect(injected).toBeDefined();
        expect(injected.message).toMatch(/INJECTED_FAULT_before_commit/);
        // The native transition really happened inside the callback, then rolled back
        expect(faultFixture.db.prepare('SELECT 1 FROM sensor_assignment_operations WHERE operation_id=?').get(operationId)).toBeUndefined();
        expect(faultFixture.db.prepare('SELECT 1 FROM sensor_assignment_requests WHERE operation_id=?').get(operationId)).toBeUndefined();
        expect(faultEnv.cursor()).toEqual(cursorBefore);
        expect(faultEnv.journalRecords().length).toBe(journalBefore);
        expect(faultFixture.db.prepare('SELECT count(*) c FROM _bw_tx_touches').get().c).toBe(0);
      } finally {
        faultEnv?.dispose();
        faultFixture.close();
        fs.rmSync(faultTmp, { recursive: true, force: true });
      }
    });
  });

  describe('environment disposal', () => {
    test('dispose closes the service, zeroes only environment-owned secrets and retains caller entries', () => {
      const callerStore = new Map();
      const callerKey = crypto.randomBytes(32);
      callerStore.set('caller-owned', callerKey);

      const localEnv = createPilotAssignmentEnvironment({ pilotFixture: fixture, secretStore: callerStore });
      // Snapshot the generated canary bytes before disposal for the privacy check.
      const canarySnapshot = Buffer.from(localEnv.disposableSecret);
      expect(callerStore.get(localEnv.signingCredentialId).equals(canarySnapshot)).toBe(true);

      localEnv.dispose();

      // Environment-owned generated secret is zeroed in place and removed from the store.
      expect(localEnv.disposableSecret.every(byte => byte === 0)).toBe(true);
      expect(callerStore.has(localEnv.signingCredentialId)).toBe(false);
      // The unrelated caller-owned Map entry survives byte-for-byte.
      expect(callerStore.get('caller-owned')).toBe(callerKey);
      expect(callerStore.get('caller-owned').equals(callerKey)).toBe(true);
      // Service is closed; the proxied handle never closed the caller-owned fixture database.
      expect(() => localEnv.service.open()).toThrow(expect.objectContaining({ code: 'RUNTIME_SHUTTING_DOWN' }));
      expect(fixture.db.open).toBe(true);
      // Idempotent: a second dispose neither throws nor disturbs retained caller state.
      expect(() => localEnv.dispose()).not.toThrow();
      expect(callerStore.get('caller-owned')).toBe(callerKey);
    });
  });
});
