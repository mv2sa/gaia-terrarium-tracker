'use strict';

const { createSensorAssignmentDomain } = require('../lib/sensor-assignment-domain');
const canonical = require('../lib/sensor-assignment-canonical');
const { hashBytes } = canonical;
const { migrateV7ToV8 } = require('../lib/sensor-authority-schema-v8');
const { createSensorAuthorityService } = require('../lib/services/sensor-authority');
const { uuid, v7Database } = require('./helpers/sensor-authority-v8-fixture');

const secondUuid = '22222222-2222-4222-8222-222222222222';
const thirdUuid = '33333333-3333-4333-8333-333333333333';

function fixture() {
  const db = v7Database();
  migrateV7ToV8(db);
  let clock = 10;
  let identity = 0;
  const domain = createSensorAssignmentDomain({ database: db, now: () => ++clock, randomUUID: () => `generated-${++identity}` });
  const map = domain.getNodeMap('node-a');
  const request = (overrides = {}) => ({
    operation_id: uuid,
    node_id: 'node-a',
    base_version: map.node_version,
    intent: 'save',
    history_policy: 'preserve',
    probes: [{ channel: 0, terrarium: 'terra', label: 'temp' }],
    reset_scopes: [],
    confirm_remove_all: false,
    ...overrides
  });
  return { db, domain, map, request };
}

afterEach(() => jest.restoreAllMocks());

test('V9 move destination creates canonical intent, handles replay, and validateV9 passes after cancellation', () => {
  const db = v7Database();
  migrateV7ToV8(db);
  require('../lib/sensor-authority-schema-v9').migrateV8ToV9(db);
  let clock = 10;
  let identity = 0;
  const domain = createSensorAssignmentDomain({ database: db, now: () => ++clock, randomUUID: () => `generated-${++identity}` });

  // Add node-b with empty map and retire active generation on node-a
  const storedCanonical = require('../lib/sensor-assignment-stored-canonical');
  const emptyMapB = storedCanonical.canonicalStoredNodeMap('node-b', []);
  db.prepare('INSERT INTO sensor_assignment_node_maps VALUES (?,?,?,?,?)').run('node-b', emptyMapB.bytes, emptyMapB.sha256, emptyMapB.sha256, 1);
  db.prepare("INSERT INTO sensor_node_credentials VALUES (?,?,?,?,?)").run('cred-b', 'node-b', 'active', 1, null);

  db.prepare("UPDATE sensor_generations SET state='retired' WHERE state='active'").run();
  db.prepare("UPDATE sensor_logical_series SET status='retired' WHERE status='active'").run();
  require('../lib/sensor-authority-schema-v9').validateV9(db);

  const series = db.prepare('SELECT * FROM sensor_logical_series LIMIT 1').get();

  const moveBody = {
    operation_id: uuid,
    node_id: 'node-b',
    base_version: emptyMapB.sha256,
    series_id: series.series_id,
    terrarium: series.terrarium_id,
    channel: 2
  };

  const res = domain.moveDestination(moveBody);
  expect(res).toMatchObject({
    operation_id: uuid,
    result: 'transition',
    phase: 'requested',
    series_id: series.series_id,
    name: series.name,
    purpose: series.purpose,
    replay: false
  });

  // Check intent was saved with canonical move-destination contract
  const intent = db.prepare('SELECT * FROM sensor_logical_intents WHERE operation_id=?').get(uuid);
  expect(intent.contract_version).toBe('sensor-logical-move-destination-v1');

  // Replay returns phase 'requested'
  const replayReq = domain.moveDestination(moveBody);
  expect(replayReq).toMatchObject({
    operation_id: uuid,
    result: 'transition',
    phase: 'requested',
    series_id: series.series_id,
    replay: true
  });

  // Cancel move operation
  domain.cancel(uuid);
  require('../lib/sensor-authority-schema-v9').validateV9(db);

  // Replay after cancellation returns phase 'cancelled'
  const replayCancelled = domain.moveDestination(moveBody);
  expect(replayCancelled).toMatchObject({
    operation_id: uuid,
    result: 'transition',
    phase: 'cancelled',
    replay: true
  });

  db.close();
});

test('domain uses default now/hash/randomUUID dependencies when omitted', () => {
  const db = v7Database();
  migrateV7ToV8(db);
  require('../lib/sensor-authority-schema-v9').migrateV8ToV9(db);
  const domain = createSensorAssignmentDomain({ database: db });
  const map = domain.getNodeMap('node-a');
  expect(map.node_version).toMatch(/^[0-9a-f]{64}$/);
  const res = domain.assign({
    operation_id: uuid,
    node_id: 'node-a',
    base_version: map.node_version,
    destination: { channel: 1, terrarium: 'terra', name: 'Default Deps', purpose: 'Basking' }
  });
  expect(res.result).toBe('transition');
  db.close();
});

test('V9 assign rejects reused operation ids and in-use destination channels', () => {
  const db = v7Database();
  migrateV7ToV8(db);
  require('../lib/sensor-authority-schema-v9').migrateV8ToV9(db);
  const domain = createSensorAssignmentDomain({ database: db, now: () => 100, randomUUID: () => 'generated-x' });
  const map = domain.getNodeMap('node-a');

  domain.assign({
    operation_id: uuid,
    node_id: 'node-a',
    base_version: map.node_version,
    destination: { channel: 1, terrarium: 'terra', name: 'Warm Side', purpose: 'Basking' }
  });

  // Reused operation id with different content
  expect(() => domain.assign({
    operation_id: uuid,
    node_id: 'node-a',
    base_version: map.node_version,
    destination: { channel: 2, terrarium: 'terra', name: 'Different', purpose: 'Other' }
  })).toThrow(expect.objectContaining({ code: 'SENSOR_ASSIGNMENT_OPERATION_CONFLICT' }));

  // Destination channel already in use on this node
  expect(() => domain.assign({
    operation_id: secondUuid,
    node_id: 'node-a',
    base_version: map.node_version,
    destination: { channel: 0, terrarium: 'terra', name: 'Channel Clash', purpose: 'Other' }
  })).toThrow(expect.objectContaining({ code: 'SENSOR_ASSIGNMENT_CHANNEL_CONFLICT' }));

  db.close();
});

test('V9 reassign and move reject reused operation ids and cross-probe channel conflicts', () => {
  const db = v7Database();
  // Add a second active probe on node-a
  const config = Buffer.from('{"channel":1,"terrarium":"terra","label":"humidity"}');
  const calibration = Buffer.from('{"temp_offset_c":0,"humidity_offset_pct":0}');
  db.prepare('INSERT INTO sensor_producers VALUES (?,?,?,?,?)').run('producer-b', 'node-a', 'terra', 'humidity', 2);
  db.prepare('INSERT INTO sensor_config_revisions VALUES (?,?,?,?,?,?)').run('config-b', 'terra', 'humidity', config.toString(), hashBytes(config), 2);
  db.prepare('INSERT INTO sensor_calibration_revisions VALUES (?,?,?,?,?,?)').run('calibration-b', 'terra', 'humidity', calibration.toString(), hashBytes(calibration), 2);
  db.prepare('INSERT INTO sensor_generations VALUES (?,?,?,?,?,?,?,?)').run('producer-b', 'generation-b', 'terra', 'humidity', 1, 'active', 'capture', 2);
  db.prepare('INSERT INTO sensor_generation_revisions VALUES (?,?,?,?,?)').run('producer-b', 'generation-b', 'config-b', 'calibration-b', 2);
  db.prepare('INSERT INTO sensor_provisioning_acknowledgments VALUES (?,?,?,?,?,?,?,?,?)').run('producer-b', 'generation-b', 'node-a', 'terra', 'humidity', 1, 'config-b', 'calibration-b', 2);
  migrateV7ToV8(db);
  require('../lib/sensor-authority-schema-v9').migrateV8ToV9(db);
  let uid = 0;
  const domain = createSensorAssignmentDomain({ database: db, now: () => 100, randomUUID: () => `generated-y-${++uid}` });
  const map = domain.getNodeMap('node-a');

  // Reassign: destination channel 1 is occupied by a different probe (humidity)
  expect(() => domain.reassign({
    operation_id: uuid,
    node_id: 'node-a',
    base_version: map.node_version,
    source: { terrarium: 'terra', label: 'temp' },
    destination: { channel: 1, terrarium: 'terra', name: 'Clash', purpose: 'Other' },
    confirm_remove_all: false
  })).toThrow(expect.objectContaining({ code: 'SENSOR_ASSIGNMENT_CHANNEL_CONFLICT' }));

  // Reassign successfully to a free channel, then reuse the operation id with different content
  domain.reassign({
    operation_id: uuid,
    node_id: 'node-a',
    base_version: map.node_version,
    source: { terrarium: 'terra', label: 'temp' },
    destination: { channel: 2, terrarium: 'terra', name: 'Moved', purpose: 'Other' },
    confirm_remove_all: false
  });
  expect(() => domain.reassign({
    operation_id: uuid,
    node_id: 'node-a',
    base_version: map.node_version,
    source: { terrarium: 'terra', label: 'temp' },
    destination: { channel: 3, terrarium: 'terra', name: 'Different', purpose: 'Other' },
    confirm_remove_all: false
  })).toThrow(expect.objectContaining({ code: 'SENSOR_ASSIGNMENT_OPERATION_CONFLICT' }));

  // Move reuse with different content
  domain.cancel(uuid);
  db.prepare("UPDATE sensor_generations SET state='retired' WHERE state='active'").run();
  db.prepare("UPDATE sensor_logical_series SET status='retired' WHERE status='active'").run();
  const series = db.prepare('SELECT * FROM sensor_logical_series LIMIT 1').get();
  const emptyMapC = require('../lib/sensor-assignment-stored-canonical').canonicalStoredNodeMap('node-c', []);
  db.prepare('INSERT INTO sensor_assignment_node_maps VALUES (?,?,?,?,?)').run('node-c', emptyMapC.bytes, emptyMapC.sha256, emptyMapC.sha256, 1);
  db.prepare("INSERT INTO sensor_node_credentials VALUES (?,?,?,?,?)").run('cred-c', 'node-c', 'active', 1, null);

  const moveBody = {
    operation_id: secondUuid,
    node_id: 'node-c',
    base_version: emptyMapC.sha256,
    series_id: series.series_id,
    terrarium: series.terrarium_id,
    channel: 1
  };
  domain.moveDestination(moveBody);
  expect(() => domain.moveDestination({ ...moveBody, channel: 2 })).toThrow(expect.objectContaining({ code: 'SENSOR_ASSIGNMENT_OPERATION_CONFLICT' }));

  db.close();
});

test('sensor-assignment-domain edge branches for assign, reassign, move, and logical membership', () => {
  const { db, domain, map, request } = fixture();
  const { migrateV8ToV9 } = require('../lib/sensor-authority-schema-v9');
  migrateV8ToV9(db);

  // 1. assign validation branches: stale version, name conflict, replay variations
  const assignReq = {
    operation_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    node_id: 'node-a',
    base_version: map.node_version,
    destination: { channel: 2, terrarium: 'terra', name: 'Ambient Temp', purpose: 'ambient' }
  };

  // Stale version
  expect(() => domain.assign({ ...assignReq, base_version: '0'.repeat(64) })).toThrow(
    expect.objectContaining({ code: 'SENSOR_ASSIGNMENT_STALE_VERSION' })
  );

  // Successful assign
  const assignRes = domain.assign(assignReq);
  expect(assignRes).toMatchObject({ result: 'transition', replay: false });

  // Name conflict on second assign with same name
  expect(() => domain.assign({
    operation_id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    node_id: 'node-a',
    base_version: map.node_version,
    destination: { channel: 3, terrarium: 'terra', name: 'Ambient Temp', purpose: 'ambient' }
  })).toThrow(expect.objectContaining({ code: 'SENSOR_ASSIGNMENT_NAME_CONFLICT' }));

  // Replay of assign
  const assignReplay = domain.assign(assignReq);
  expect(assignReplay).toMatchObject({ result: 'transition', replay: true, series_id: assignRes.series_id });

  // 2. reassign validation branches: stale version, unknown source, name conflict
  // First acknowledge and commit the initial state so we have a clean node map
  domain.cancel(assignReq.operation_id);
  const freshMap = domain.getNodeMap('node-a');

  const reassignReq = {
    operation_id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
    node_id: 'node-a',
    base_version: freshMap.node_version,
    source: { terrarium: 'terra', label: 'temp' },
    destination: { channel: 2, terrarium: 'terra', name: 'Basking Temp', purpose: 'basking' },
    confirm_remove_all: false
  };

  // Stale version
  expect(() => domain.reassign({ ...reassignReq, base_version: '0'.repeat(64) })).toThrow(
    expect.objectContaining({ code: 'SENSOR_ASSIGNMENT_STALE_VERSION' })
  );

  // Unknown source probe
  expect(() => domain.reassign({ ...reassignReq, source: { terrarium: 'terra', label: 'nonexistent-probe' } })).toThrow(
    expect.objectContaining({ code: 'SENSOR_ASSIGNMENT_SOURCE_UNKNOWN' })
  );

  // Name conflict: reserve the name first
  db.prepare('INSERT INTO sensor_logical_series VALUES (?,?,?,?,?,?,?,?,?)').run('other-series', 'terra', 'other-label', 'Basking Temp', 'other-purpose', 1, 'detached', 100, 100);
  db.prepare('INSERT INTO sensor_logical_name_reservations VALUES (?,?,?,?)').run('terra', 'Basking Temp', 'other-series', 100);
  expect(() => domain.reassign(reassignReq)).toThrow(
    expect.objectContaining({ code: 'SENSOR_ASSIGNMENT_NAME_CONFLICT' })
  );

  // Reassign with a non-conflicting name
  const reassignNonConflict = {
    ...reassignReq,
    destination: { channel: 2, terrarium: 'terra', name: 'Cool Temp', purpose: 'cooling' }
  };
  const reassignRes = domain.reassign(reassignNonConflict);
  expect(reassignRes).toMatchObject({ result: 'transition', replay: false });

  // Replay of reassign
  const reassignReplay = domain.reassign(reassignNonConflict);
  expect(reassignReplay).toMatchObject({ result: 'transition', replay: true });

  // Cancel to clean up
  domain.cancel(reassignReq.operation_id);

  // 3. moveDestination validation branches
  const activeSeries = db.prepare('SELECT * FROM sensor_logical_series LIMIT 1').get();
  const emptyMapD = require('../lib/sensor-assignment-stored-canonical').canonicalStoredNodeMap('node-d', []);
  db.prepare('INSERT INTO sensor_assignment_node_maps VALUES (?,?,?,?,?)').run('node-d', emptyMapD.bytes, emptyMapD.sha256, emptyMapD.sha256, 1);
  db.prepare("INSERT INTO sensor_node_credentials VALUES (?,?,?,?,?)").run('cred-d', 'node-d', 'active', 1, null);

  const moveReq = {
    operation_id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
    node_id: 'node-d',
    base_version: emptyMapD.sha256,
    series_id: activeSeries.series_id,
    terrarium: activeSeries.terrarium_id,
    channel: 0
  };

  // Series not found
  expect(() => domain.moveDestination({ ...moveReq, series_id: 'series-00000000-0000-4000-8000-000000000000' })).toThrow(
    expect.objectContaining({ code: 'SENSOR_LOGICAL_SERIES_NOT_FOUND' })
  );

  // Terrarium mismatch
  expect(() => domain.moveDestination({ ...moveReq, terrarium: 'wrong-terra' })).toThrow(
    expect.objectContaining({ code: 'SENSOR_ASSIGNMENT_MOVE_TERRARIUM_MISMATCH' })
  );

  // Active generation blocked (source probe is still active)
  expect(() => domain.moveDestination(moveReq)).toThrow(
    expect.objectContaining({ code: 'SENSOR_ASSIGNMENT_MOVE_BLOCKED' })
  );

  // Retire active generation to unblock move
  db.prepare("UPDATE sensor_generations SET state='retired' WHERE state='active'").run();

  // Stale version on node-d
  expect(() => domain.moveDestination({ ...moveReq, base_version: '0'.repeat(64) })).toThrow(
    expect.objectContaining({ code: 'SENSOR_ASSIGNMENT_STALE_VERSION' })
  );

  // Channel conflict: node-a already has channel 0 occupied
  const mapA = domain.getNodeMap('node-a');
  expect(() => domain.moveDestination({
    operation_id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
    node_id: 'node-a',
    base_version: mapA.node_version,
    series_id: activeSeries.series_id,
    terrarium: activeSeries.terrarium_id,
    channel: 0
  })).toThrow(expect.objectContaining({ code: 'SENSOR_ASSIGNMENT_CHANNEL_CONFLICT' }));

  // Corrupted prevCal JSON fallback
  db.prepare("UPDATE sensor_calibration_revisions SET payload_json='{invalid json'").run();
  const moveRes = domain.moveDestination(moveReq);
  expect(moveRes).toMatchObject({ result: 'transition', replay: false });

  // Move replay
  const moveReplay = domain.moveDestination(moveReq);
  expect(moveReplay).toMatchObject({ result: 'transition', replay: true });

  // Cancel move and replay after cancellation
  domain.cancel(moveReq.operation_id);
  const moveReplayCancelled = domain.moveDestination(moveReq);
  expect(moveReplayCancelled).toMatchObject({ replay: true, phase: 'cancelled', name: activeSeries.name, purpose: activeSeries.purpose });

  // Move destination for a series without prior calibration
  const uncalibratedSeries = {
    series_id: 'series-99999999-9999-4999-8999-999999999999',
    terrarium_id: 'terra',
    recorded_label: 'uncalibrated',
    name: 'Uncalibrated',
    purpose: 'testing',
    name_version: 1,
    status: 'detached',
    created_at_ms: 100,
    updated_at_ms: 100
  };
  db.prepare('INSERT INTO sensor_logical_series VALUES (?,?,?,?,?,?,?,?,?)').run(
    uncalibratedSeries.series_id, uncalibratedSeries.terrarium_id, uncalibratedSeries.recorded_label,
    uncalibratedSeries.name, uncalibratedSeries.purpose, 1, 'detached', 100, 100
  );
  db.prepare('INSERT INTO sensor_logical_name_reservations VALUES (?,?,?,?)').run(
    uncalibratedSeries.terrarium_id, uncalibratedSeries.name, uncalibratedSeries.series_id, 100
  );

  // Assign a probe to node-d first so it has a retained probe when we move into node-d
  const initialMapD = domain.getNodeMap('node-d');
  domain.assign({
    operation_id: 'ffffffff-ffff-4fff-8fff-ffffffffffff',
    node_id: 'node-d',
    base_version: initialMapD.node_version,
    destination: { channel: 5, terrarium: 'terra', name: 'Node D Sensor', purpose: 'sensor' }
  });
  // Fetch transition to acknowledge and commit
  const publication = Buffer.from('{}');
  domain.fetchTransition({
    nodeId: 'node-d',
    allowPublish: true,
    publicationEnabled: true,
    signingCredentialId: 'cred-d',
    publicationBlob: publication,
    publicationHash: canonical.hashBytes(publication),
    signature: 'a'.repeat(64)
  });
  const opD = db.prepare('SELECT * FROM sensor_assignment_operations WHERE operation_id=?').get('ffffffff-ffff-4fff-8fff-ffffffffffff');
  const reqD = db.prepare('SELECT request_hash,intent FROM sensor_assignment_requests WHERE operation_id=?').get('ffffffff-ffff-4fff-8fff-ffffffffffff');
  const setD = JSON.parse(opD.operation_set_blob);
  const nextD = setD.added[0].new;
  const authD = canonical.canonicalAuthorization({ contract_version: 'bw07-config-activation-v1', operation_id: 'ffffffff-ffff-4fff-8fff-ffffffffffff', node_id: 'node-d', intent: reqD.intent, request_sha256: reqD.request_hash, operation_set_sha256: opD.operation_set_hash, old_set: [], new_set: [nextD], expires_at: Number.MAX_SAFE_INTEGER });
  const grantD = canonical.canonicalGrant({ contract_version: 'bw07-config-fence-grant-v1', operation_id: 'ffffffff-ffff-4fff-8fff-ffffffffffff', node_id: 'node-d', authorization_sha256: authD.sha256, operation_set_sha256: opD.operation_set_hash, old_set: [], new_set: [nextD], granted_at_ms: 30, expires_at: Number.MAX_SAFE_INTEGER });

  domain.acknowledgeTransition({
    operationId: 'ffffffff-ffff-4fff-8fff-ffffffffffff',
    requestSha256: reqD.request_hash,
    operationSetSha256: opD.operation_set_hash,
    staged: [nextD],
    authorizationBlob: authD.bytes,
    authorizationHash: authD.sha256,
    authorizationSignature: 'b'.repeat(64),
    grantBlob: grantD.bytes,
    grantHash: grantD.sha256,
    grantSignature: 'c'.repeat(64),
    signingCredentialId: 'cred-d'
  });
  const rcptD = canonical.canonicalReceipt({
    contract_version: 'bw07-config-transition-receipt-v1',
    operation_id: 'ffffffff-ffff-4fff-8fff-ffffffffffff',
    request_sha256: reqD.request_hash,
    operation_set_sha256: opD.operation_set_hash,
    authorization_sha256: authD.sha256,
    grant_sha256: grantD.sha256,
    retained: [],
    new: [nextD],
    old_seals: [],
    local_committed_at: 100
  });
  domain.acceptReceipt({
    operationId: 'ffffffff-ffff-4fff-8fff-ffffffffffff',
    receiptBlob: rcptD.bytes,
    receiptHash: rcptD.sha256,
    acceptedTransportSigner: 'cred-d',
    signature: 'd'.repeat(64)
  });
  domain.commitAcceptedReceipt({ operationId: 'ffffffff-ffff-4fff-8fff-ffffffffffff' });

  // Now node-d has an active probe on channel 5. Move uncalibratedSeries to channel 1 on node-d
  const updatedMapD = domain.getNodeMap('node-d');
  const moveUncalibrated = domain.moveDestination({
    operation_id: '12121212-1212-4212-8212-121212121212',
    node_id: 'node-d',
    base_version: updatedMapD.node_version,
    series_id: uncalibratedSeries.series_id,
    terrarium: uncalibratedSeries.terrarium_id,
    channel: 1
  });
  expect(moveUncalibrated).toMatchObject({ result: 'transition', replay: false });
  domain.cancel('12121212-1212-4212-8212-121212121212');

  // Generic save under V9 where added.length === 0 (e.g. moving existing probe from channel 0 to channel 1)
  const mapA2 = domain.getNodeMap('node-a');
  const existingProbesA = mapA2.probes.map(p => ({
    channel: 1, // change channel 0 to 1
    terrarium: p.terrarium_id,
    label: p.label
  }));
  const saveShiftChannel = domain.request({
    operation_id: '34343434-3434-4434-8434-343434343434',
    node_id: 'node-a',
    base_version: mapA2.node_version,
    intent: 'save',
    history_policy: 'preserve',
    probes: existingProbesA,
    reset_scopes: [],
    confirm_remove_all: false
  });
  expect(saveShiftChannel).toMatchObject({ result: 'transition' });
  domain.cancel('34343434-3434-4434-8434-343434343434');

  // 4. Ingest authorization check: authorized with membership
  const producer = db.prepare('SELECT * FROM sensor_producers LIMIT 1').get();
  const gen = db.prepare('SELECT * FROM sensor_generations WHERE producer_id=? LIMIT 1').get(producer.producer_id);
  const rev = db.prepare('SELECT * FROM sensor_generation_revisions WHERE producer_id=? AND generation_id=?').get(producer.producer_id, gen.generation_id);
  db.prepare("UPDATE sensor_generations SET state='active' WHERE producer_id=? AND generation_id=?").run(producer.producer_id, gen.generation_id);

  const authRow = domain.authorizeIngestInTransaction({
    producerId: producer.producer_id,
    generationId: gen.generation_id,
    nodeId: producer.node_id,
    terrariumId: gen.terrarium_id,
    label: gen.label,
    fence: gen.fence,
    events: [{ sequence: 1, rangeEnd: 1, config_revision_id: rev.config_revision_id, calibration_revision_id: rev.calibration_revision_id }]
  });
  expect(authRow).toBeDefined();

  // Ingest check with heater label (skips logical series membership check)
  // Create a heater producer/generation
  db.prepare('INSERT INTO sensor_producers VALUES (?,?,?,?,?)').run('heater-prod', 'node-a', 'terra', 'heater', 100);
  db.prepare("INSERT INTO sensor_generations VALUES (?,?,?,?,?,?,?,?)").run('heater-prod', 'heater-gen', 'terra', 'heater', 1, 'active', 'capture', 100);
  db.prepare('INSERT INTO sensor_generation_revisions VALUES (?,?,?,?,?)').run('heater-prod', 'heater-gen', rev.config_revision_id, rev.calibration_revision_id, 100);
  db.prepare('INSERT INTO sensor_provisioning_acknowledgments VALUES (?,?,?,?,?,?,?,?,?)').run('heater-prod', 'heater-gen', 'node-a', 'terra', 'heater', 1, rev.config_revision_id, rev.calibration_revision_id, 100);
  const heaterRow = domain.authorizeIngestInTransaction({
    producerId: 'heater-prod',
    generationId: 'heater-gen',
    nodeId: 'node-a',
    terrariumId: 'terra',
    label: 'heater',
    fence: 1,
    events: [{ sequence: 1, rangeEnd: 1, config_revision_id: rev.config_revision_id, calibration_revision_id: rev.calibration_revision_id }]
  });
  expect(heaterRow).toBeDefined();

  // Insert a detached producer/generation that has acknowledgment but no membership
  db.prepare('INSERT INTO sensor_producers VALUES (?,?,?,?,?)').run('detached-producer', 'node-a', 'terra', 'temp-detached', 100);
  db.prepare("INSERT INTO sensor_generations VALUES (?,?,?,?,?,?,?,?)").run('detached-producer', 'gen-det', 'terra', 'temp-detached', 1, 'active', 'capture', 100);
  db.prepare('INSERT INTO sensor_generation_revisions VALUES (?,?,?,?,?)').run('detached-producer', 'gen-det', rev.config_revision_id, rev.calibration_revision_id, 100);
  db.prepare('INSERT INTO sensor_provisioning_acknowledgments VALUES (?,?,?,?,?,?,?,?,?)').run('detached-producer', 'gen-det', 'node-a', 'terra', 'temp-detached', 1, rev.config_revision_id, rev.calibration_revision_id, 100);

  expect(() => domain.authorizeIngestInTransaction({
    producerId: 'detached-producer',
    generationId: 'gen-det',
    nodeId: 'node-a',
    terrariumId: 'terra',
    label: 'temp-detached',
    fence: 1,
    events: [{ sequence: 1, rangeEnd: 1, config_revision_id: rev.config_revision_id, calibration_revision_id: rev.calibration_revision_id }]
  })).toThrow(expect.objectContaining({ code: 'SENSOR_BATCH_UNAUTHORIZED' }));

  // 5. Commit receipt retiring logical series (activeGens === 0)
  const mapDActive = domain.getNodeMap('node-d');
  domain.request({
    operation_id: '88888888-8888-4888-8888-888888888888',
    node_id: 'node-d',
    base_version: mapDActive.node_version,
    intent: 'save',
    history_policy: 'preserve',
    probes: [],
    reset_scopes: [],
    confirm_remove_all: true
  });
  domain.fetchTransition({
    nodeId: 'node-d',
    allowPublish: true,
    publicationEnabled: true,
    signingCredentialId: 'cred-d',
    publicationBlob: publication,
    publicationHash: canonical.hashBytes(publication),
    signature: 'a'.repeat(64)
  });
  const opD8 = db.prepare('SELECT * FROM sensor_assignment_operations WHERE operation_id=?').get('88888888-8888-4888-8888-888888888888');
  const reqD8 = db.prepare('SELECT request_hash,intent FROM sensor_assignment_requests WHERE operation_id=?').get('88888888-8888-4888-8888-888888888888');
  const setD8 = JSON.parse(opD8.operation_set_blob);
  const oldD8 = setD8.removed.map(e => e.old);
  const authD8 = canonical.canonicalAuthorization({ contract_version: 'bw07-config-activation-v1', operation_id: '88888888-8888-4888-8888-888888888888', node_id: 'node-d', intent: reqD8.intent, request_sha256: reqD8.request_hash, operation_set_sha256: opD8.operation_set_hash, old_set: oldD8, new_set: [], expires_at: Number.MAX_SAFE_INTEGER });
  const grantD8 = canonical.canonicalGrant({ contract_version: 'bw07-config-fence-grant-v1', operation_id: '88888888-8888-4888-8888-888888888888', node_id: 'node-d', authorization_sha256: authD8.sha256, operation_set_sha256: opD8.operation_set_hash, old_set: oldD8, new_set: [], granted_at_ms: 30, expires_at: Number.MAX_SAFE_INTEGER });
  domain.acknowledgeTransition({
    operationId: '88888888-8888-4888-8888-888888888888',
    requestSha256: reqD8.request_hash,
    operationSetSha256: opD8.operation_set_hash,
    staged: [],
    authorizationBlob: authD8.bytes,
    authorizationHash: authD8.sha256,
    authorizationSignature: 'b'.repeat(64),
    grantBlob: grantD8.bytes,
    grantHash: grantD8.sha256,
    grantSignature: 'c'.repeat(64),
    signingCredentialId: 'cred-d'
  });
  const rcptD8 = canonical.canonicalReceipt({
    contract_version: 'bw07-config-transition-receipt-v1',
    operation_id: '88888888-8888-4888-8888-888888888888',
    request_sha256: reqD8.request_hash,
    operation_set_sha256: opD8.operation_set_hash,
    authorization_sha256: authD8.sha256,
    grant_sha256: grantD8.sha256,
    retained: [],
    new: [],
    old_seals: [{ terrarium_id: 'terra', label: 'series-ffffffff-ffff-4fff-8fff-ffffffffffff', producer_id: oldD8[0].producer_id, generation_id: oldD8[0].generation_id, final_sequence: 0 }],
    local_committed_at: 100
  });
  domain.acceptReceipt({
    operationId: '88888888-8888-4888-8888-888888888888',
    receiptBlob: rcptD8.bytes,
    receiptHash: rcptD8.sha256,
    acceptedTransportSigner: 'cred-d',
    signature: 'd'.repeat(64)
  });
  const commitRes = domain.commitAcceptedReceipt({ operationId: '88888888-8888-4888-8888-888888888888' });
  expect(commitRes).toMatchObject({ committed: true });

  db.close();
});
