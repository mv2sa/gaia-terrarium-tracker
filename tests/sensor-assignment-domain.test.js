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

test('verified node map rejects hash and canonical-byte tampering', () => {
  const { db, domain } = fixture();
  db.exec('DROP TRIGGER sensor_assignment_node_map_commit_guard; DROP TRIGGER sensor_assignment_node_map_commit');
  db.prepare("UPDATE sensor_assignment_node_maps SET map_blob=x'7b7d'").run();
  expect(() => domain.getNodeMap('node-a')).toThrow(expect.objectContaining({ code: 'SENSOR_ASSIGNMENT_ARTIFACT_TAMPERED' }));
  db.close();
});

test('no-op request is durable, idempotent before CAS, and does not create an operation or advance version', () => {
  const { db, domain, map, request } = fixture();
  const first = domain.request(request());
  expect(first).toMatchObject({ result: 'no_change', node_version: map.node_version, replay: false });
  expect(db.prepare('SELECT COUNT(*) count FROM sensor_assignment_operations').get().count).toBe(0);
  expect(db.prepare('SELECT COUNT(*) count FROM sensor_assignment_request_probes').get().count).toBe(1);
  db.exec('DROP TRIGGER sensor_assignment_node_map_commit_guard; DROP TRIGGER sensor_assignment_node_map_commit');
  db.prepare("UPDATE sensor_assignment_node_maps SET map_blob=x'7b7d'").run();
  expect(domain.request(request())).toMatchObject({ result: 'no_change', replay: true });
  expect(() => domain.request(request({ probes: [] }))).toThrow(expect.objectContaining({ code: 'SENSOR_ASSIGNMENT_OPERATION_CONFLICT' }));
  expect(db.prepare('SELECT node_version FROM sensor_assignment_node_maps').get().node_version).toBe(map.node_version);
  db.close();
});

test('stale CAS rejects before staging', () => {
  const { db, domain, request } = fixture();
  expect(() => domain.request(request({ base_version: 'a'.repeat(64) }))).toThrow(expect.objectContaining({ code: 'SENSOR_ASSIGNMENT_STALE_VERSION' }));
  expect(db.prepare('SELECT COUNT(*) count FROM sensor_assignment_requests').get().count).toBe(0);
  db.close();
});

test('channel replacement keeps producer and calibration, authors config, and uses historical max fence', () => {
  const { db, domain, request } = fixture();
  db.prepare("INSERT INTO sensor_generations VALUES (?,?,?,?,?,?,?,?)").run('producer-a', 'retired-high', 'terra', 'temp', 7, 'retired', 'capture', 2);
  db.prepare('INSERT INTO sensor_generation_revisions VALUES (?,?,?,?,?)').run('producer-a', 'retired-high', 'config-a', 'calibration-a', 2);
  expect(domain.request(request({ probes: [{ channel: 1, terrarium: 'terra', label: 'temp' }] }))).toMatchObject({ result: 'transition', phase: 'requested' });
  const entry = db.prepare('SELECT * FROM sensor_assignment_entries WHERE operation_id=?').get(uuid);
  expect(entry).toMatchObject({ kind: 'replaced', old_producer_id: 'producer-a', new_producer_id: 'producer-a', old_fence: 1, new_fence: 8, old_calibration_revision_id: 'calibration-a', new_calibration_revision_id: 'calibration-a' });
  expect(entry.new_generation_id).not.toBe(entry.old_generation_id);
  expect(entry.new_config_revision_id).not.toBe(entry.old_config_revision_id);
  db.close();
});

test('channel replacement converts a migrated legacy pair to new strict revisions preserving offsets', () => {
  const db = v7Database({ legacyConfig: true });
  const legacyCalibration = '{\n  "temp_offset_c": -0.25,\n  "humidity_offset_pct": 1e-7\n}\n';
  db.prepare('UPDATE sensor_calibration_revisions SET payload_json=?,payload_hash=?').run(legacyCalibration, hashBytes(Buffer.from(legacyCalibration)));
  migrateV7ToV8(db);
  let identity = 0;
  const domain = createSensorAssignmentDomain({ database: db, now: () => 10, randomUUID: () => `legacy-${++identity}` });
  const map = domain.getNodeMap('node-a');
  domain.request({ operation_id: uuid, node_id: 'node-a', base_version: map.node_version, intent: 'save', history_policy: 'preserve', probes: [{ channel: 1, terrarium: 'terra', label: 'temp' }], reset_scopes: [], confirm_remove_all: false });
  const entry = db.prepare("SELECT * FROM sensor_assignment_entries WHERE operation_id=? AND kind='replaced'").get(uuid);
  expect(entry.new_config_revision_id).not.toBe('config-a');
  expect(entry.new_calibration_revision_id).not.toBe('calibration-a');
  expect(db.prepare('SELECT payload_json FROM sensor_calibration_revisions WHERE revision_id=?').get(entry.new_calibration_revision_id).payload_json).toBe('{"temp_offset_c":-0.25,"humidity_offset_pct":1e-7}');
  db.close();
});

test('start-fresh selected scope reuses exact revisions and allocates a generation', () => {
  const { db, domain, request } = fixture();
  domain.request(request({ intent: 'start_fresh', reset_scopes: [{ terrarium: 'terra', label: 'temp' }] }));
  const entry = db.prepare('SELECT * FROM sensor_assignment_entries WHERE operation_id=?').get(uuid);
  expect(entry).toMatchObject({ kind: 'replaced', old_producer_id: 'producer-a', new_producer_id: 'producer-a', old_config_revision_id: 'config-a', new_config_revision_id: 'config-a', old_calibration_revision_id: 'calibration-a', new_calibration_revision_id: 'calibration-a', new_fence: 2 });
  db.close();
});

test('add uses fresh identities and default calibration while remove and remove-all obey request rules', () => {
  const { db, domain, request } = fixture();
  domain.request(request({ probes: [{ channel: 0, terrarium: 'terra', label: 'temp' }, { channel: 1, terrarium: 'other', label: 'humidity' }] }));
  const added = db.prepare("SELECT * FROM sensor_assignment_entries WHERE operation_id=? AND kind='added'").get(uuid);
  expect(added).toMatchObject({ terrarium: 'other', label: 'humidity', old_producer_id: null, new_fence: 1 });
  expect(added.new_producer_id).not.toBe('producer-a');
  expect(db.prepare('SELECT payload_json FROM sensor_calibration_revisions WHERE revision_id=?').get(added.new_calibration_revision_id).payload_json).toBe('{"temp_offset_c":0,"humidity_offset_pct":0}');
  expect(() => domain.request(request({ operation_id: secondUuid, probes: [] }))).toThrow();
  db.close();

  const removal = fixture();
  removal.domain.request(removal.request({ probes: [], confirm_remove_all: true }));
  expect(removal.db.prepare('SELECT kind,new_producer_id FROM sensor_assignment_entries WHERE operation_id=?').get(uuid)).toEqual({ kind: 'removed', new_producer_id: null });
  removal.db.close();
});

test('requested cancellation retires only staged sides and preserves history; blocked or published cannot cancel', () => {
  const { db, domain, request } = fixture();
  domain.request(request({ probes: [{ channel: 1, terrarium: 'terra', label: 'temp' }] }));
  const staged = db.prepare("SELECT new_producer_id producer,new_generation_id generation FROM sensor_assignment_entries WHERE operation_id=? AND kind='replaced'").get(uuid);
  domain.cancel(uuid);
  expect(db.prepare('SELECT state FROM sensor_generations WHERE producer_id=? AND generation_id=?').get(staged.producer, staged.generation).state).toBe('retired');
  expect(db.prepare('SELECT phase FROM sensor_assignment_operations WHERE operation_id=?').get(uuid).phase).toBe('cancelled');
  expect(db.prepare('SELECT COUNT(*) count FROM sensor_assignment_entries WHERE operation_id=?').get(uuid).count).toBe(1);
  expect(() => domain.cancel(uuid)).toThrow(expect.objectContaining({ code: 'SENSOR_ASSIGNMENT_OPERATION_UNAVAILABLE' }));
  db.close();

  const blocked = fixture();
  blocked.domain.request(blocked.request({ probes: [{ channel: 1, terrarium: 'terra', label: 'temp' }] }));
  blocked.domain.block(uuid, 'TEST_BLOCK');
  expect(() => blocked.domain.cancel(uuid)).toThrow(expect.objectContaining({ code: 'SENSOR_ASSIGNMENT_OPERATION_UNAVAILABLE' }));
  blocked.domain.clearBlock(uuid);
  expect(blocked.db.prepare('SELECT event_type FROM sensor_assignment_state_events WHERE operation_id=? ORDER BY ordinal').all(uuid).map(row => row.event_type)).toEqual(['requested', 'blocked', 'cleared']);
  blocked.db.close();
});

test('one unresolved operation per node rejects a second transition', () => {
  const { db, domain, request } = fixture();
  domain.request(request({ probes: [{ channel: 1, terrarium: 'terra', label: 'temp' }] }));
  expect(() => domain.request(request({ operation_id: secondUuid, probes: [] , confirm_remove_all: true }))).toThrow();
  expect(db.prepare("SELECT COUNT(*) count FROM sensor_assignment_operations WHERE phase='requested'").get().count).toBe(1);
  db.close();
});

test('relabel is removed plus added with a fresh producer', () => {
  const { db, domain, request } = fixture();
  domain.request(request({ probes: [{ channel: 0, terrarium: 'terra', label: 'humidity' }] }));
  const entries = db.prepare('SELECT kind,old_producer_id,new_producer_id FROM sensor_assignment_entries WHERE operation_id=? ORDER BY kind').all(uuid);
  expect(entries).toEqual([
    expect.objectContaining({ kind: 'added', old_producer_id: null }),
    { kind: 'removed', old_producer_id: 'producer-a', new_producer_id: null }
  ]);
  expect(entries[0].new_producer_id).not.toBe('producer-a');
  db.close();
});

test('disjoint nodes can stage concurrently while a global added-scope race has one winner', () => {
  const db = v7Database();
  db.prepare('INSERT INTO sensor_node_credentials VALUES (?,?,?,?,?)').run('credential-b', 'node-b', 'active', 1, null);
  migrateV7ToV8(db);
  let identity = 0;
  const domain = createSensorAssignmentDomain({ database: db, now: () => 20, randomUUID: () => `concurrent-${++identity}` });
  const mapA = domain.getNodeMap('node-a'); const mapB = domain.getNodeMap('node-b');
  const base = { intent: 'save', history_policy: 'preserve', reset_scopes: [], confirm_remove_all: false };
  domain.request({ ...base, operation_id: uuid, node_id: 'node-a', base_version: mapA.node_version, probes: [{ channel: 0, terrarium: 'terra', label: 'temp' }, { channel: 1, terrarium: 'shared', label: 'humidity' }] });
  domain.request({ ...base, operation_id: secondUuid, node_id: 'node-b', base_version: mapB.node_version, probes: [{ channel: 0, terrarium: 'other', label: 'temp' }] });
  expect(db.prepare("SELECT COUNT(*) count FROM sensor_assignment_operations WHERE phase='requested'").get().count).toBe(2);
  domain.cancel(secondUuid);
  expect(() => domain.request({ ...base, operation_id: thirdUuid, node_id: 'node-b', base_version: mapB.node_version, probes: [{ channel: 0, terrarium: 'shared', label: 'humidity' }] })).toThrow();
  expect(db.prepare("SELECT operation_id FROM sensor_assignment_scope_reservations WHERE terrarium='shared' AND label='humidity'").get().operation_id).toBe(uuid);
  db.close();
});

function v8Service(db, deleteCredentialSecret = jest.fn(), now = () => 50) {
  return createSensorAuthorityService({ config: { enabled: true }, openStore: () => db, hashPayload: () => '', deleteCredentialSecret, now });
}

test('V8 credential finalization revokes before deletion, retries deletion failure, and is idempotent', () => {
  const db = v7Database(); migrateV7ToV8(db);
  const order = []; let failDelete = true;
  const remove = jest.fn(() => { order.push(db.prepare("SELECT state FROM sensor_node_credentials WHERE credential_id='credential-a'").get().state); if (failDelete) throw new Error('disk'); });
  const service = v8Service(db, remove);
  expect(() => service.finalizeCredential({ credentialId: 'credential-a', nodeId: 'wrong' })).toThrow(expect.objectContaining({ code: 'SENSOR_CREDENTIAL_NOT_FOUND' }));
  expect(remove).not.toHaveBeenCalled();
  expect(() => service.finalizeCredential({ credentialId: 'credential-a', nodeId: 'node-a' })).toThrow(expect.objectContaining({ code: 'SENSOR_CREDENTIAL_DELETE_INCOMPLETE' }));
  expect(order).toEqual(['revoked']);
  expect(db.prepare('SELECT COUNT(*) count FROM sensor_assignment_credential_finalizations').get().count).toBe(0);
  failDelete = false;
  expect(service.finalizeCredential({ credentialId: 'credential-a', nodeId: 'node-a' })).toMatchObject({ state: 'finalized' });
  expect(db.prepare('SELECT COUNT(*) count FROM sensor_assignment_credential_finalizations').get().count).toBe(1);
  expect(service.finalizeCredential({ credentialId: 'credential-a', nodeId: 'node-a' })).toMatchObject({ state: 'finalized' });
  expect(remove).toHaveBeenCalledTimes(2);
  db.close();
});

test('V8 credential finalization fails closed when secret deletion is unavailable', () => {
  const db = v7Database(); migrateV7ToV8(db);
  const service = v8Service(db, null);
  expect(() => service.finalizeCredential({ credentialId: 'credential-a', nodeId: 'node-a' })).toThrow(expect.objectContaining({ code: 'SENSOR_CREDENTIAL_DELETE_INCOMPLETE' }));
  expect(db.prepare("SELECT state FROM sensor_node_credentials WHERE credential_id='credential-a'").get().state).toBe('revoked');
  expect(db.prepare('SELECT COUNT(*) count FROM sensor_assignment_credential_finalizations').get().count).toBe(0);
  db.close();
});

test('pinned credential cannot be finalized or have its secret deleted', () => {
  const { db, domain, request } = fixture();
  domain.request(request({ probes: [{ channel: 1, terrarium: 'terra', label: 'temp' }] }));
  db.prepare('INSERT INTO sensor_assignment_publications VALUES (?,?,?,?,?,?)').run(uuid, Buffer.from('{}'), 'a'.repeat(64), 'b'.repeat(64), 'credential-a', 30);
  const remove = jest.fn(); const service = v8Service(db, remove);
  expect(() => service.finalizeCredential({ credentialId: 'credential-a', nodeId: 'node-a' })).toThrow(expect.objectContaining({ code: 'SENSOR_CREDENTIAL_PINNED' }));
  expect(() => domain.cancel(uuid)).toThrow(expect.objectContaining({ code: 'SENSOR_ASSIGNMENT_OPERATION_UNAVAILABLE' }));
  expect(remove).not.toHaveBeenCalled();
  expect(db.prepare("SELECT state FROM sensor_node_credentials WHERE credential_id='credential-a'").get().state).toBe('active');
  db.close();
});

test('re-adding a retired scope allocates a fresh producer identity', () => {
  const db = v7Database();
  db.prepare("UPDATE sensor_generations SET state='retired'").run();
  migrateV7ToV8(db);
  let identity = 0;
  const domain = createSensorAssignmentDomain({ database: db, now: () => 40, randomUUID: () => `readd-${++identity}` });
  const map = domain.getNodeMap('node-a');
  domain.request({ operation_id: uuid, node_id: 'node-a', base_version: map.node_version, intent: 'save', history_policy: 'preserve', probes: [{ channel: 0, terrarium: 'terra', label: 'temp' }], reset_scopes: [], confirm_remove_all: false });
  const entry = db.prepare("SELECT old_producer_id,new_producer_id,new_fence FROM sensor_assignment_entries WHERE kind='added'").get();
  expect(entry).toMatchObject({ old_producer_id: null, new_fence: 1 });
  expect(entry.new_producer_id).not.toBe('producer-a');
  db.close();
});

test('an active scope owned by another node is rejected before reservation', () => {
  const db = v7Database();
  db.prepare('INSERT INTO sensor_node_credentials VALUES (?,?,?,?,?)').run('credential-b', 'node-b', 'active', 1, null);
  migrateV7ToV8(db);
  let identity = 0;
  const domain = createSensorAssignmentDomain({ database: db, now: () => 40, randomUUID: () => `owner-${++identity}` });
  const map = domain.getNodeMap('node-b');
  expect(() => domain.request({ operation_id: uuid, node_id: 'node-b', base_version: map.node_version, intent: 'save', history_policy: 'preserve', probes: [{ channel: 0, terrarium: 'terra', label: 'temp' }], reset_scopes: [], confirm_remove_all: false })).toThrow(expect.objectContaining({ code: 'SENSOR_ASSIGNMENT_SCOPE_CONFLICT' }));
  expect(db.prepare('SELECT COUNT(*) count FROM sensor_assignment_scope_reservations').get().count).toBe(0);
  db.close();
});

test('operation retrieval verifies exact stored BLOB hashes and canonical bytes', () => {
  const { db, domain, request } = fixture();
  domain.request(request({ probes: [{ channel: 1, terrarium: 'terra', label: 'temp' }] }));
  expect(domain.getOperation(uuid)).toMatchObject({ phase: 'requested', blocked_code: null });
  db.exec('DROP TRIGGER sensor_assignment_operation_immutable_fields');
  db.prepare("UPDATE sensor_assignment_operations SET operation_set_blob=x'7b7d'").run();
  expect(() => domain.getOperation(uuid)).toThrow(expect.objectContaining({ code: 'SENSOR_ASSIGNMENT_ARTIFACT_TAMPERED' }));
  db.close();
});

test('domain public API validates dependencies, identifiers, missing rows, and tampered payloads', () => {
  expect(() => createSensorAssignmentDomain({})).toThrow(TypeError);
  expect(() => createSensorAssignmentDomain({ database: {} })).toThrow(TypeError);
  const { db, domain } = fixture();
  expect(domain.getNodeMap('node-a')).toEqual(expect.objectContaining({ node_id: 'node-a' }));
  expect(domain.getNodeMap('node-a')).toEqual(domain.listNodeMap('node-a'));
  expect(domain.getOperation(uuid)).toBeNull();
  expect(domain.credentialPins('credential-a')).toEqual([]);
  expect(domain.isCredentialPinned('credential-a')).toBe(false);
  expect(() => domain.getNodeMap('unknown')).toThrow(expect.objectContaining({ code: 'SENSOR_ASSIGNMENT_NODE_UNKNOWN' }));
  expect(() => domain.credentialPins('bad.id')).toThrow();
  expect(() => domain.getOperation('bad')).toThrow();
  db.exec('DROP TRIGGER sensor_assignment_node_map_commit_guard; DROP TRIGGER sensor_assignment_node_map_commit');
  db.prepare("UPDATE sensor_assignment_node_maps SET map_blob=x'7b' ").run();
  expect(() => domain.getNodeMap('node-a')).toThrow(expect.objectContaining({ code: 'SENSOR_ASSIGNMENT_ARTIFACT_TAMPERED' }));
  db.close();
});

test('domain translates canonical stored-map and configuration failures to tamper errors', () => {
  let value = fixture();
  value.db.exec('DROP TRIGGER sensor_assignment_node_map_commit_guard; DROP TRIGGER sensor_assignment_node_map_commit');
  const decoded = JSON.parse(value.db.prepare('SELECT map_blob FROM sensor_assignment_node_maps').get().map_blob);
  decoded.probes[0].producer_id = 'bad.id';
  const bytes = Buffer.from(JSON.stringify(decoded));
  value.db.prepare('UPDATE sensor_assignment_node_maps SET map_blob=?,map_hash=?,node_version=?').run(bytes, hashBytes(bytes), hashBytes(bytes));
  expect(() => value.domain.getNodeMap('node-a')).toThrow(expect.objectContaining({ code: 'SENSOR_ASSIGNMENT_ARTIFACT_TAMPERED' }));
  value.db.close();

  value = fixture();
  value.db.exec('DROP TRIGGER sensor_assignment_node_map_commit_guard; DROP TRIGGER sensor_assignment_node_map_commit');
  const map = JSON.parse(value.db.prepare('SELECT map_blob FROM sensor_assignment_node_maps').get().map_blob);
  map.probes[0].config_revision.payload = '{"terrarium":"terra"}';
  map.probes[0].config_revision.sha256 = hashBytes(Buffer.from(map.probes[0].config_revision.payload));
  const malformed = Buffer.from(JSON.stringify(map));
  value.db.prepare('UPDATE sensor_assignment_node_maps SET map_blob=?,map_hash=?,node_version=?').run(malformed, hashBytes(malformed), hashBytes(malformed));
  expect(() => value.domain.request(value.request({ base_version: hashBytes(malformed) }))).toThrow(expect.objectContaining({ code: 'SENSOR_ASSIGNMENT_ARTIFACT_TAMPERED' }));
  value.db.close();
});

test('domain validates block state and stored operation canonical bytes independently of hashes', () => {
  const { db, domain, request } = fixture();
  expect(() => domain.block(uuid, '')).toThrow(expect.objectContaining({ code: 'SENSOR_ASSIGNMENT_BLOCK_INVALID' }));
  expect(() => domain.block(uuid, 'x'.repeat(129))).toThrow(expect.objectContaining({ code: 'SENSOR_ASSIGNMENT_BLOCK_INVALID' }));
  expect(() => domain.block(uuid, 'TEST')).toThrow(expect.objectContaining({ code: 'SENSOR_ASSIGNMENT_OPERATION_UNAVAILABLE' }));
  expect(() => domain.clearBlock(uuid)).toThrow(expect.objectContaining({ code: 'SENSOR_ASSIGNMENT_NOT_BLOCKED' }));
  domain.request(request({ probes: [{ channel: 1, terrarium: 'terra', label: 'temp' }] }));
  domain.block(uuid, 'TEST');
  expect(() => domain.block(uuid, 'AGAIN')).toThrow(expect.objectContaining({ code: 'SENSOR_ASSIGNMENT_OPERATION_UNAVAILABLE' }));
  db.exec('DROP TRIGGER sensor_assignment_operation_immutable_fields');
  const desired = Buffer.from('{}');
  db.prepare('UPDATE sensor_assignment_operations SET desired_blob=?,desired_hash=?').run(desired, hashBytes(desired));
  expect(() => domain.getOperation(uuid)).toThrow(expect.objectContaining({ code: 'SENSOR_ASSIGNMENT_ARTIFACT_TAMPERED' }));
  db.close();
});

test('credential pin query exposes published operation identity', () => {
  const { db, domain, request } = fixture();
  domain.request(request({ probes: [{ channel: 1, terrarium: 'terra', label: 'temp' }] }));
  db.prepare('INSERT INTO sensor_assignment_publications VALUES (?,?,?,?,?,?)').run(uuid, Buffer.from('{}'), 'a'.repeat(64), 'b'.repeat(64), 'credential-a', 30);
  expect(domain.credentialPins('credential-a')).toEqual([{ operation_id: uuid, node_id: 'node-a', phase: 'published' }]);
  expect(domain.isCredentialPinned('credential-a')).toBe(true);
  db.close();
});

test('domain translates injected stored-boundary failures and sorts active channels', () => {
  let value=fixture();const original=JSON.parse;const parse=jest.spyOn(JSON,'parse').mockImplementationOnce(()=>{throw new Error('json');});expect(()=>value.domain.getNodeMap('node-a')).toThrow(expect.objectContaining({code:'SENSOR_ASSIGNMENT_ARTIFACT_TAMPERED'}));parse.mockRestore();value.db.close();
  value=fixture();const canonicalMap=jest.spyOn(require('../lib/sensor-assignment-stored-canonical'),'canonicalStoredNodeMap').mockReturnValueOnce({value:{node_id:'node-a',probes:[]},bytes:Buffer.from('different'),sha256:value.map.node_version});expect(()=>value.domain.getNodeMap('node-a')).toThrow(expect.objectContaining({code:'SENSOR_ASSIGNMENT_ARTIFACT_TAMPERED'}));canonicalMap.mockRestore();value.db.close();
  value=fixture();const stored=require('../lib/sensor-assignment-stored-canonical');const real=stored.canonicalStoredNodeMap;const malformed={...value.map.probes[0],config_revision:{...value.map.probes[0].config_revision,payload:'{"terrarium":"terra"}'}};jest.spyOn(stored,'canonicalStoredNodeMap').mockImplementationOnce(()=>({value:{node_id:'node-a',probes:[malformed]},bytes:value.db.prepare('SELECT map_blob FROM sensor_assignment_node_maps').get().map_blob,sha256:value.map.node_version}));expect(()=>value.domain.request(value.request())).toThrow(expect.objectContaining({code:'SENSOR_ASSIGNMENT_ARTIFACT_TAMPERED'}));stored.canonicalStoredNodeMap.mockRestore();expect(real).toBeTruthy();value.db.close();
  value=fixture();const classify=jest.spyOn(stored,'classifyStoredRevisionPair').mockImplementationOnce(()=>{throw new Error('pair');});expect(()=>value.domain.request(value.request({probes:[{channel:1,terrarium:'terra',label:'temp'}]}))).toThrow(expect.objectContaining({code:'SENSOR_ASSIGNMENT_ARTIFACT_TAMPERED'}));classify.mockRestore();value.db.close();
});

test('domain rejects canonical operation documents even when stored hashes match', () => {
  const {db,domain,request}=fixture();domain.request(request({probes:[{channel:1,terrarium:'terra',label:'temp'}]}));db.exec('DROP TRIGGER sensor_assignment_operation_immutable_fields');const row=db.prepare('SELECT desired_blob FROM sensor_assignment_operations').get();const altered=Buffer.concat([row.desired_blob,Buffer.from(' ')]);db.prepare('UPDATE sensor_assignment_operations SET desired_blob=?,desired_hash=?').run(altered,hashBytes(altered));expect(()=>domain.getOperation(uuid)).toThrow(expect.objectContaining({code:'SENSOR_ASSIGNMENT_ARTIFACT_TAMPERED'}));db.close();
});

test('active probe validation sorts multiple persisted channels', () => {
  const db=v7Database();const config=Buffer.from('{"channel":1,"terrarium":"other","label":"humidity"}');const calibration=Buffer.from('{"temp_offset_c":0,"humidity_offset_pct":0}');db.prepare('INSERT INTO sensor_producers VALUES (?,?,?,?,?)').run('producer-b','node-a','other','humidity',2);db.prepare('INSERT INTO sensor_config_revisions VALUES (?,?,?,?,?,?)').run('config-b','other','humidity',config.toString(),hashBytes(config),2);db.prepare('INSERT INTO sensor_calibration_revisions VALUES (?,?,?,?,?,?)').run('calibration-b','other','humidity',calibration.toString(),hashBytes(calibration),2);db.prepare('INSERT INTO sensor_generations VALUES (?,?,?,?,?,?,?,?)').run('producer-b','generation-b','other','humidity',1,'active','capture',2);db.prepare('INSERT INTO sensor_generation_revisions VALUES (?,?,?,?,?)').run('producer-b','generation-b','config-b','calibration-b',2);db.prepare('INSERT INTO sensor_provisioning_acknowledgments VALUES (?,?,?,?,?,?,?,?,?)').run('producer-b','generation-b','node-a','other','humidity',1,'config-b','calibration-b',2);migrateV7ToV8(db);const domain=createSensorAssignmentDomain({database:db,now:()=>3,randomUUID:()=> 'unused'});const map=domain.getNodeMap('node-a');expect(domain.request({operation_id:uuid,node_id:'node-a',base_version:map.node_version,intent:'save',history_policy:'preserve',probes:[{channel:1,terrarium:'other',label:'humidity'},{channel:0,terrarium:'terra',label:'temp'}],reset_scopes:[],confirm_remove_all:false})).toMatchObject({result:'no_change'});db.close();
});

test('checkReplay returns null for unknown operation, replays accepted result, and conflicts on reused UUID with different content', () => {
  const { canonical } = { canonical: require('../lib/sensor-assignment-canonical') };
  const { db, domain, map, request } = fixture();
  const req = request();
  const doc = canonical.canonicalRequest(canonical.normalizeRequest(req));
  // Before any request is stored: returns null (not found).
  expect(domain.checkReplay(canonical.normalizeRequest(req), doc)).toBeNull();
  // Store the request via domain.request, then checkReplay must return the replay result.
  domain.request(req);
  const replayed = domain.checkReplay(canonical.normalizeRequest(req), doc);
  expect(replayed).toMatchObject({ operation_id: uuid, result: 'no_change', replay: true });
  // Same UUID but different request content (different probes) must throw OPERATION_CONFLICT.
  const conflicting = request({ probes: [] });
  const conflictDoc = canonical.canonicalRequest(canonical.normalizeRequest(conflicting));
  expect(() => domain.checkReplay(canonical.normalizeRequest(conflicting), conflictDoc))
    .toThrow(expect.objectContaining({ code: 'SENSOR_ASSIGNMENT_OPERATION_CONFLICT' }));
  db.close();
});

test('V9 assign atomically stages assignment, series, reservation, and membership with cancel cleanup and commit promotion', () => {
  const db = v7Database();
  migrateV7ToV8(db);
  require('../lib/sensor-authority-schema-v9').migrateV8ToV9(db);
  let clock = 10;
  let identity = 0;
  const domain = createSensorAssignmentDomain({ database: db, now: () => ++clock, randomUUID: () => `generated-${++identity}` });
  const map = domain.getNodeMap('node-a');

  const assignBody = {
    operation_id: uuid,
    node_id: 'node-a',
    base_version: map.node_version,
    destination: { channel: 1, terrarium: 'terra', name: 'Warm Side', purpose: 'Basking area' }
  };

  const res = domain.assign(assignBody);
  expect(res).toMatchObject({
    operation_id: uuid,
    result: 'transition',
    phase: 'requested',
    series_id: `series-${uuid}`,
    name: 'Warm Side',
    purpose: 'Basking area'
  });

  const stagedSeries = db.prepare('SELECT * FROM sensor_logical_series WHERE series_id=?').get(`series-${uuid}`);
  expect(stagedSeries).toMatchObject({
    name: 'Warm Side',
    purpose: 'Basking area',
    status: 'staged'
  });

  // Cancel transition: staged series, membership & reservation are removed, validateV9 passes
  domain.cancel(uuid);
  const cancelledSeries = db.prepare('SELECT * FROM sensor_logical_series WHERE series_id=?').get(`series-${uuid}`);
  expect(cancelledSeries).toBeUndefined();
  expect(db.prepare('SELECT 1 FROM sensor_logical_name_reservations WHERE series_id=?').get(`series-${uuid}`)).toBeUndefined();
  expect(db.prepare('SELECT 1 FROM sensor_logical_memberships WHERE series_id=?').get(`series-${uuid}`)).toBeUndefined();
  require('../lib/sensor-authority-schema-v9').validateV9(db);

  // Assign replay after cancellation reports actual phase 'cancelled'
  const replayed = domain.assign(assignBody);
  expect(replayed).toMatchObject({
    operation_id: uuid,
    result: 'transition',
    phase: 'cancelled',
    replay: true
  });

  db.close();
});

test('V9 reassign creates distinct logical series with new purpose and default calibration', () => {
  const db = v7Database();
  migrateV7ToV8(db);
  require('../lib/sensor-authority-schema-v9').migrateV8ToV9(db);
  let clock = 10;
  let identity = 0;
  const domain = createSensorAssignmentDomain({ database: db, now: () => ++clock, randomUUID: () => `generated-${++identity}` });
  const map = domain.getNodeMap('node-a');

  const reassignBody = {
    operation_id: uuid,
    node_id: 'node-a',
    base_version: map.node_version,
    source: { terrarium: 'terra', label: 'temp' },
    destination: { channel: 0, terrarium: 'terra', name: 'Cool Side', purpose: 'Shelter area' },
    confirm_remove_all: false
  };

  const res = domain.reassign(reassignBody);
  expect(res).toMatchObject({
    operation_id: uuid,
    result: 'transition',
    phase: 'requested',
    series_id: `series-${uuid}`,
    name: 'Cool Side',
    purpose: 'Shelter area'
  });

  // Reassign cancellation: staged series is removed and validateV9 passes
  domain.cancel(uuid);
  expect(db.prepare('SELECT status FROM sensor_logical_series WHERE series_id=?').get(`series-${uuid}`)).toBeUndefined();
  require('../lib/sensor-authority-schema-v9').validateV9(db);

  // Replay after cancellation reports phase 'cancelled'
  const replayed = domain.reassign(reassignBody);
  expect(replayed).toMatchObject({
    operation_id: uuid,
    result: 'transition',
    phase: 'cancelled',
    replay: true
  });

  // Generic save rejects adding a new scope under V9
  const map2 = domain.getNodeMap('node-a');
  expect(() => domain.request({
    operation_id: secondUuid,
    node_id: 'node-a',
    base_version: map2.node_version,
    intent: 'save',
    history_policy: 'preserve',
    probes: [{ channel: 0, terrarium: 'terra', label: 'temp' }, { channel: 1, terrarium: 'terra', label: 'new-probe' }],
    reset_scopes: [],
    confirm_remove_all: false
  })).toThrow(expect.objectContaining({ code: 'SENSOR_ASSIGNMENT_V9_ADD_FORBIDDEN' }));

  db.close();
});

test('V9 move commit recomputes series status from both old and new members', () => {
  const db = v7Database();
  migrateV7ToV8(db);
  require('../lib/sensor-authority-schema-v9').migrateV8ToV9(db);
  let clock = 10;
  let identity = 0;
  const domain = createSensorAssignmentDomain({ database: db, now: () => ++clock, randomUUID: () => `generated-${++identity}` });
  const canonical = require('../lib/sensor-assignment-canonical');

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
  domain.moveDestination(moveBody);
  expect(db.prepare('SELECT status FROM sensor_logical_series WHERE series_id=?').get(series.series_id).status).toBe('retired');

  // Publish
  const publication = Buffer.from('{}');
  domain.fetchTransition({ nodeId: 'node-b', allowPublish: true, publicationEnabled: true, signingCredentialId: 'cred-b', publicationBlob: publication, publicationHash: canonical.hashBytes(publication), signature: 'a'.repeat(64) });

  // Build authorization/grant/receipt for the added probe
  const operation = db.prepare('SELECT * FROM sensor_assignment_operations WHERE operation_id=?').get(uuid);
  const request = db.prepare('SELECT request_hash,intent FROM sensor_assignment_requests WHERE operation_id=?').get(uuid);
  const set = JSON.parse(operation.operation_set_blob);
  const next = set.added[0].new;
  const authorization = canonical.canonicalAuthorization({ contract_version: 'bw07-config-activation-v1', operation_id: uuid, node_id: 'node-b', intent: request.intent, request_sha256: request.request_hash, operation_set_sha256: operation.operation_set_hash, old_set: [], new_set: [next], expires_at: Number.MAX_SAFE_INTEGER });
  const grant = canonical.canonicalGrant({ contract_version: 'bw07-config-fence-grant-v1', operation_id: uuid, node_id: 'node-b', authorization_sha256: authorization.sha256, operation_set_sha256: operation.operation_set_hash, old_set: [], new_set: [next], granted_at_ms: 30, expires_at: Number.MAX_SAFE_INTEGER });

  domain.acknowledgeTransition({ operationId: uuid, requestSha256: request.request_hash, operationSetSha256: operation.operation_set_hash, staged: [next], authorizationBlob: authorization.bytes, authorizationHash: authorization.sha256, authorizationSignature: 'b'.repeat(64), grantBlob: grant.bytes, grantHash: grant.sha256, grantSignature: 'c'.repeat(64), signingCredentialId: 'cred-b' });

  const receipt = canonical.canonicalReceipt({ contract_version: 'bw07-config-transition-receipt-v1', operation_id: uuid, request_sha256: request.request_hash, operation_set_sha256: operation.operation_set_hash, authorization_sha256: authorization.sha256, grant_sha256: grant.sha256, retained: [], new: [next], old_seals: [], local_committed_at: 40 });
  domain.acceptReceipt({ operationId: uuid, receiptBlob: receipt.bytes, receiptHash: receipt.sha256, acceptedTransportSigner: 'cred-b', signature: 'd'.repeat(64) });

  // Commit: the moved series must become active again
  expect(domain.commitAcceptedReceipt({ operationId: uuid })).toMatchObject({ committed: true, replay: false });
  expect(db.prepare('SELECT status FROM sensor_logical_series WHERE series_id=?').get(series.series_id).status).toBe('active');
  require('../lib/sensor-authority-schema-v9').validateV9(db);

  db.close();
});
