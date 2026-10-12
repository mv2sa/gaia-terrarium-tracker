'use strict';

const fs = require('fs');
const crypto = require('crypto');
const os = require('os');
const path = require('path');
const Database = require('better-sqlite3');
const { resolveSensorAuthorityConfig } = require('../lib/sensor-authority-config');
const { openSensorAuthorityStore } = require('../lib/sensor-authority-store');
const { hashSensorPayload } = require('../lib/sensor-authority-canonical');
const { createSensorAuthorityService } = require('../lib/services/sensor-authority');
const { validateBatch, contiguousSequence } = require('../lib/sensor-authority-domain');
const { writeNodeCredentialSecret, deleteNodeCredentialSecret } = require('../lib/sensor-authority-credentials');
const { seedReleasedHistoryReadiness } = require('./helpers/sensor-history-readiness');

let root; let notes; let config; let clock; let service;
const revisionHash = value => crypto.createHash('sha256').update(value, 'utf8').digest('hex');
function event(sequence, extra = {}) {
  const value = { producer_id: 'p1', generation_id: 'g1', sequence, event_type: 'reading', terrarium_id: 'terra', label: 'temp', config_revision_id: 'r1', calibration_revision_id: 'c1', observed_at_utc: '2026-01-01T00:00:00.000Z', original_timestamp: '2026-01-01 00:00', source_timezone: 'Etc/UTC', raw_value: 1.5, raw_unit: 'C', calibrated_value: 1.5, calibrated_unit: 'C', ...extra };
  if (value.event_type !== 'reading') for (const key of ['raw_value', 'raw_unit', 'calibrated_value', 'calibrated_unit']) delete value[key];
  if (value.event_type === 'heater_marker') Object.assign(value, { heater_state: extra.heater_state || 'active', heater_reason: extra.heater_reason || 'dry_down' });
  return { ...value, payload_hash: hashSensorPayload(value) };
}
function batch(events) { return { batch_id: 'b1', node_id: 'n1', producer_id: 'p1', generation_id: 'g1', fence: 1, terrarium_id: 'terra', label: 'temp', events }; }
function signedFor(value) { return { batch_id: value.batch_id, node_id: value.node_id, generation_id: value.generation_id, fence: String(value.fence) }; }
function saveRequiredRevisions(target = service) {
  target.saveRevision({ kind: 'config', revisionId: 'r1', terrariumId: 'terra', label: 'temp', payloadJson: '{}', payloadHash: revisionHash('{}') });
  target.saveRevision({ kind: 'calibration', revisionId: 'c1', terrariumId: 'terra', label: 'temp', payloadJson: '{}', payloadHash: revisionHash('{}') });
}
function acknowledgeRequiredRevisions(target = service) {
  target.issueAssignmentRevisions({ producerId: 'p1', generationId: 'g1', configRevisionId: 'r1', calibrationRevisionId: 'c1' });
  target.recordProvisioningAcknowledgment({ nodeId: 'n1', producerId: 'p1', terrariumId: 'terra', label: 'temp', generationId: 'g1', fence: 1, configRevisionId: 'r1', configRevisionSha256: revisionHash('{}'), calibrationRevisionId: 'c1', calibrationRevisionSha256: revisionHash('{}') });
}
function stagingInput(overrides = {}) {
  const configText = '{"config":2}', calibrationText = '{"offset":1}';
  return { producerId: 'p1', nodeId: 'n1', terrariumId: 'terra', label: 'temp', generationId: 'g2', fence: 2,
    config: { kind: 'config', revisionId: 'r2', terrariumId: 'terra', label: 'temp', payloadJson: configText, payloadHash: revisionHash(configText) },
    calibration: { kind: 'calibration', revisionId: 'c2', terrariumId: 'terra', label: 'temp', payloadJson: calibrationText, payloadHash: revisionHash(calibrationText) }, ...overrides };
}
function enrollProducer(target, input) {
  if (typeof input.nodeId === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(input.nodeId) && typeof input.terrariumId === 'string' && input.terrariumId && !target.open().prepare("SELECT 1 FROM sensor_node_credentials WHERE node_id=? AND state='active'").get(input.nodeId)) {
    target.registerCredentialMetadata({ credentialId: `fixture-${input.nodeId}`, nodeId: input.nodeId, state: 'active', allowedTerrariumIds: [input.terrariumId] });
  }
  return target.registerProducer(input);
}
function seedHistoryReadiness(target = service, options = {}) { return seedReleasedHistoryReadiness(target, { ...options, setupProducers: true, keepOpen: true }); }
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'sensor-service-')); notes = path.join(root, 'notes'); fs.mkdirSync(notes); clock = 1000;
  config = resolveSensorAuthorityConfig({ env: { SENSOR_AUTHORITY_ENABLED: '1' }, notesDir: notes, fs });
  service = createSensorAuthorityService({ config, openStore: () => openSensorAuthorityStore({ config, fs, Database, notesDir: notes }), hashPayload: hashSensorPayload, readCredentialSecret: () => Buffer.alloc(32), randomBytes: size => Buffer.alloc(size, 7), validateTerrarium: () => true, now: () => clock, staleAfterMs: 50 });
  service.registerCredentialMetadata({ credentialId: 'active', nodeId: 'n1', state: 'active', allowedTerrariumIds: ['terra', ...Array.from({ length: 20 }, (_, index) => `terra-${String(index).padStart(2, '0')}`)] });
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

test('dormancy prevents opening and health is inert', () => {
  const off = createSensorAuthorityService({ config: { enabled: false }, openStore: jest.fn(), hashPayload: hashSensorPayload });
  expect(off.health()).toEqual({ enabled: false });
  expect(() => off.ingest(batch([event(1)]))).toThrow(expect.objectContaining({ code: 'SENSOR_AUTHORITY_DISABLED' }));
});
test('disabled history reads fail closed with not-ready status',()=>{const off=createSensorAuthorityService({config:{enabled:false},openStore:jest.fn(),hashPayload:hashSensorPayload});expect(()=>off.listEvents({terrariumId:'terra',from:'2026-01-01T00:00:00.000Z',to:'2026-01-02T00:00:00.000Z'})).toThrow(expect.objectContaining({code:'SENSOR_HISTORY_NOT_READY',statusCode:503}));});

test('rethrows unexpected authority initialization failures from history readiness checks', () => {
  const failure = Object.assign(new Error('database unavailable'), { code: 'SQLITE_BUSY' });
  const unavailable = createSensorAuthorityService({
    config: { enabled: true },
    openStore: () => { throw failure; },
    hashPayload: hashSensorPayload
  });
  expect(() => unavailable.listEvents({ terrariumId: 'terra', from: '2026-01-01T00:00:00.000Z', to: '2026-01-02T00:00:00.000Z' }))
    .toThrow(failure);
});

test('delivery progress reports empty and committed assignment state without credentials', () => {
  service.registerProducer({ producerId: 'p1', nodeId: 'n1', terrariumId: 'terra', label: 'temp', generationId: 'g1', fence: 1 });
  expect(service.deliveryProgress()).toEqual({ physical_event_count: 0, canonical_event_count: 0, excluded_event_count: 0, assignments: [{ producer_id: 'p1', node_id: 'n1', terrarium_id: 'terra', label: 'temp', generation_id: 'g1', fence: 1, committed_through_sequence: 0, latest_sequence: null, latest_event_type: null }] });
  saveRequiredRevisions(); acknowledgeRequiredRevisions(); service.ingest(batch([event(1)]));
  expect(service.deliveryProgress()).toEqual({ physical_event_count: 1, canonical_event_count: 1, excluded_event_count: 0, assignments: [{ producer_id: 'p1', node_id: 'n1', terrarium_id: 'terra', label: 'temp', generation_id: 'g1', fence: 1, committed_through_sequence: 1, latest_sequence: 1, latest_event_type: 'reading' }] });
});

test('dormant enrollment generates no entropy and writes no secret', () => {
  const randomBytes = jest.fn(); const writeCredentialSecret = jest.fn();
  const off = createSensorAuthorityService({ config: { enabled: false }, openStore: jest.fn(), hashPayload: hashSensorPayload, randomBytes, writeCredentialSecret, validateTerrarium: () => true });
  expect(() => off.enrollNode({ allowedTerrariumIds: ['terra'] })).toThrow(expect.objectContaining({ code: 'SENSOR_AUTHORITY_DISABLED' }));
  expect(randomBytes).not.toHaveBeenCalled(); expect(writeCredentialSecret).not.toHaveBeenCalled();
});

test('enrollment validates scope, persists one secret, and cleans up metadata failures', () => {
  const writes = []; const deletes = []; let entropy = 0;
  const enrolled = createSensorAuthorityService({
    config, openStore: () => openSensorAuthorityStore({ config, fs, Database, notesDir: notes }), hashPayload: hashSensorPayload,
    randomBytes: size => Buffer.alloc(size, ++entropy), validateTerrarium: id => id === 'terra',
    writeCredentialSecret: value => writes.push(value), deleteCredentialSecret: value => deletes.push(value)
  });
  const first = enrolled.enrollNode({ allowedTerrariumIds: ['terra'] });
  expect(first).toMatchObject({ allowedTerrariumIds: ['terra'] }); expect(first.nodeId).not.toBe(first.credentialId);
  expect(Buffer.from(first.secret, 'base64url')).toHaveLength(32); expect(writes).toHaveLength(1);
  expect(enrolled.listNodeAssignments({ nodeId: first.nodeId })).toEqual([]);
  expect(JSON.stringify(enrolled.listNodeAssignments({ nodeId: first.nodeId }))).not.toContain(first.secret);
  expect(() => enrolled.enrollNode({ allowedTerrariumIds: ['unknown'] })).toThrow(expect.objectContaining({ code: 'SENSOR_TERRARIUM_UNKNOWN' }));
  expect(() => enrolled.enrollNode({ allowedTerrariumIds: 'terra' })).toThrow(expect.objectContaining({ code: 'SENSOR_TERRARIUM_UNKNOWN' }));
  const noValidator = createSensorAuthorityService({ config, openStore: () => ({}), hashPayload: hashSensorPayload, randomBytes: crypto.randomBytes, writeCredentialSecret: jest.fn() });
  expect(() => noValidator.enrollNode()).toThrow(expect.objectContaining({ code: 'SENSOR_TERRARIUM_UNKNOWN' }));
  const noWriter = createSensorAuthorityService({ config, openStore: () => ({}), hashPayload: hashSensorPayload, randomBytes: crypto.randomBytes, validateTerrarium: () => true });
  expect(() => noWriter.enrollNode()).toThrow(expect.objectContaining({ code: 'SENSOR_CREDENTIAL_STORAGE_INSECURE' }));
  const badEntropy = createSensorAuthorityService({ config, openStore: () => ({}), hashPayload: hashSensorPayload, validateTerrarium: () => true, writeCredentialSecret: jest.fn() });
  expect(() => badEntropy.enrollNode()).toThrow(expect.objectContaining({ code: 'SENSOR_CREDENTIAL_ENTROPY_UNAVAILABLE' }));
  const badId = createSensorAuthorityService({ config, openStore: () => ({}), hashPayload: hashSensorPayload, randomBytes: () => ({ toString: () => 'bad id' }), validateTerrarium: () => true, writeCredentialSecret: jest.fn() });
  expect(() => badId.enrollNode()).toThrow(expect.objectContaining({ code: 'SENSOR_CREDENTIAL_ENTROPY_UNAVAILABLE' }));
  const badSecret = createSensorAuthorityService({ config, openStore: () => ({}), hashPayload: hashSensorPayload, randomBytes: size => size === 16 ? Buffer.alloc(16) : Buffer.alloc(31), validateTerrarium: () => true, writeCredentialSecret: jest.fn() });
  expect(() => badSecret.enrollNode()).toThrow(expect.objectContaining({ code: 'SENSOR_CREDENTIAL_ENTROPY_UNAVAILABLE' }));
  let duplicateEntropy = 0;
  const duplicate = createSensorAuthorityService({ config, openStore: () => enrolled.open(), hashPayload: hashSensorPayload, randomBytes: size => Buffer.alloc(size, ++duplicateEntropy), validateTerrarium: id => id === 'terra', writeCredentialSecret: value => writes.push(value), deleteCredentialSecret: value => deletes.push(value) });
  expect(() => duplicate.enrollNode({ allowedTerrariumIds: ['terra'] })).toThrow(expect.objectContaining({ code: 'SENSOR_CREDENTIAL_STATE_CONFLICT' }));
  expect(deletes).toHaveLength(1);
  duplicateEntropy = 0;
  const noDelete = createSensorAuthorityService({ config, openStore: () => enrolled.open(), hashPayload: hashSensorPayload, randomBytes: size => Buffer.alloc(size, ++duplicateEntropy), validateTerrarium: () => true, writeCredentialSecret: jest.fn() });
  expect(() => noDelete.enrollNode()).toThrow(expect.objectContaining({ code: 'SENSOR_CREDENTIAL_STATE_CONFLICT' }));
  duplicateEntropy = 0;
  const failedDelete = createSensorAuthorityService({ config, openStore: () => enrolled.open(), hashPayload: hashSensorPayload, randomBytes: size => Buffer.alloc(size, ++duplicateEntropy), validateTerrarium: () => true, writeCredentialSecret: jest.fn(), deleteCredentialSecret: () => { throw new Error('cleanup failed'); } });
  expect(() => failedDelete.enrollNode()).toThrow(expect.objectContaining({ code: 'SENSOR_CREDENTIAL_CLEANUP_FAILED' }));
  const scoped = createSensorAuthorityService({ config, openStore: () => enrolled.open(), hashPayload: hashSensorPayload, validateTerrarium: id => id === 'terra' });
  expect(() => scoped.registerProducer({ producerId: 'p-new', nodeId: 'n-new', terrariumId: 'missing', label: 'temp', generationId: 'g-new', fence: 1 })).toThrow(expect.objectContaining({ code: 'SENSOR_TERRARIUM_UNKNOWN' }));
});

test('registers monotonic fencing, immutable revisions and credential metadata', () => {
  expect(service.registerProducer({ producerId: 'p1', nodeId: 'n1', terrariumId: 'terra', label: 'temp', generationId: 'g1', fence: 1 })).toMatchObject({ fence: 1 });
  expect(() => service.registerProducer({ producerId: 'p1', nodeId: 'n1', terrariumId: 'terra', label: 'temp', generationId: 'g2', fence: 1 })).toThrow(expect.objectContaining({ code: 'SENSOR_GENERATION_STAGING_REQUIRED' }));
  expect(service.saveRevision({ kind: 'config', revisionId: 'r1', terrariumId: 'terra', label: 'temp', payloadJson: '{}', payloadHash: revisionHash('{}') })).toEqual({ created: true });
  expect(service.saveRevision({ kind: 'config', revisionId: 'r1', terrariumId: 'terra', label: 'temp', payloadJson: '{}', payloadHash: revisionHash('{}') })).toEqual({ created: false });
  expect(() => service.saveRevision({ kind: 'config', revisionId: 'r1', terrariumId: 'other', label: 'temp', payloadJson: '{}', payloadHash: revisionHash('{}') })).toThrow(expect.objectContaining({ code: 'SENSOR_REVISION_CONFLICT' }));
  expect(() => service.saveRevision({ kind: 'config', revisionId: 'r1', terrariumId: 'terra', label: 'temp', payloadJson: '{ }', payloadHash: revisionHash('{ }') })).toThrow(expect.objectContaining({ code: 'SENSOR_REVISION_CONFLICT' }));
  expect(() => service.saveRevision({ kind: 'config', revisionId: 'r2', terrariumId: 'terra', label: 'temp', payloadJson: '{}', payloadHash: 'b'.repeat(64) })).toThrow(expect.objectContaining({ code: 'SENSOR_REVISION_HASH_MISMATCH' }));
  expect(() => service.saveRevision({ kind: 'other' })).toThrow(expect.objectContaining({ code: 'SENSOR_REVISION_KIND_INVALID' }));
  expect(service.saveRevision({ kind: 'calibration', revisionId: 'c1', terrariumId: 'terra', label: 'temp', payloadJson: '{}', payloadHash: revisionHash('{}') })).toEqual({ created: true });
  expect(service.registerCredentialMetadata({ credentialId: 'cred', nodeId: 'n1', allowedTerrariumIds: ['terra'] })).toMatchObject({ state: 'pending', allowedTerrariumIds: ['terra'] });
  expect(() => service.registerCredentialMetadata({ credentialId: '', nodeId: 'n1' })).toThrow(expect.objectContaining({ code: 'SENSOR_CREDENTIAL_INVALID' }));
  expect(() => service.registerProducer({ producerId: 'bad id', nodeId: 'n1', terrariumId: 'terra', label: 'temp', generationId: 'g2', fence: 2 })).toThrow(expect.objectContaining({ code: 'SENSOR_PRODUCER_INVALID' }));
  expect(() => service.registerProducer({ producerId: 'p2', nodeId: 'n2', terrariumId: '', label: 'temp', generationId: 'g2', fence: 2 })).toThrow(expect.objectContaining({ code: 'SENSOR_PRODUCER_INVALID' }));
  expect(() => service.registerProducer({ producerId: 'p2', nodeId: 'n1', terrariumId: 'terra', label: 'other', generationId: 'g2', fence: 0 })).toThrow(expect.objectContaining({ code: 'SENSOR_FENCE_STALE' }));
  expect(() => service.saveRevision({ kind: 'config', revisionId: 'bad id', terrariumId: 'terra', label: 'temp', payloadJson: '{}', payloadHash: 'a'.repeat(64) })).toThrow(expect.objectContaining({ code: 'SENSOR_REVISION_INVALID' }));
  expect(() => service.saveRevision({ kind: 'config', revisionId: 'r2', terrariumId: '', label: 'temp', payloadJson: '{}', payloadHash: 'a'.repeat(64) })).toThrow(expect.objectContaining({ code: 'SENSOR_REVISION_INVALID' }));
  expect(() => service.saveRevision({ kind: 'config', revisionId: 'r2', terrariumId: 'terra', label: 'temp', payloadJson: null, payloadHash: 'bad' })).toThrow(expect.objectContaining({ code: 'SENSOR_REVISION_INVALID' }));
});

test('machine metadata ids are restricted and credential state slots are unique per node', () => {
  service.revokeCredential({ credentialId: 'active', nodeId: 'n1' });
  for (const value of ['bad id', 'bad.id', 'é', 'x'.repeat(65)]) {
    expect(() => service.registerCredentialMetadata({ credentialId: value, nodeId: 'n1' })).toThrow(expect.objectContaining({ code: 'SENSOR_CREDENTIAL_INVALID' }));
    expect(() => service.registerProducer({ producerId: value, nodeId: 'n1', terrariumId: 'terra', label: 'temp', generationId: 'g1', fence: 1 })).toThrow(expect.objectContaining({ code: 'SENSOR_PRODUCER_INVALID' }));
  }
  service.registerCredentialMetadata({ credentialId: 'active1', nodeId: 'n1', state: 'active' });
  expect(() => service.registerCredentialMetadata({ credentialId: 'active2', nodeId: 'n1', state: 'active' })).toThrow(expect.objectContaining({ code: 'SENSOR_CREDENTIAL_STATE_CONFLICT' }));
  service.registerCredentialMetadata({ credentialId: 'pending1', nodeId: 'n1' });
  expect(() => service.registerCredentialMetadata({ credentialId: 'pending2', nodeId: 'n1' })).toThrow(expect.objectContaining({ code: 'SENSOR_CREDENTIAL_STATE_CONFLICT' }));
  expect(() => service.registerCredentialMetadata({ credentialId: 'other', nodeId: 'n2', allowedTerrariumIds: ['terra', 'terra'] })).toThrow(expect.objectContaining({ code: 'SENSOR_CREDENTIAL_INVALID' }));
});

test('issues immutable scoped assignment revisions and lists active node assignments', () => {
  service.registerProducer({ producerId: 'p1', nodeId: 'n1', terrariumId: 'terra', label: 'temp', generationId: 'g1', fence: 1 }); saveRequiredRevisions();
  expect(service.issueAssignmentRevisions({ producerId: 'p1', generationId: 'g1', configRevisionId: 'r1', calibrationRevisionId: 'c1' })).toMatchObject({ created: true });
  expect(service.issueAssignmentRevisions({ producerId: 'p1', generationId: 'g1', configRevisionId: 'r1', calibrationRevisionId: 'c1' })).toMatchObject({ created: false });
  expect(service.listNodeAssignments({ nodeId: 'n1' })).toEqual([{ producer_id: 'p1', terrarium_id: 'terra', label: 'temp', generation_id: 'g1', fence: 1, config_revision_id: 'r1', calibration_revision_id: 'c1', config_revision_sha256: revisionHash('{}'), calibration_revision_sha256: revisionHash('{}') }]);
  expect(() => service.issueAssignmentRevisions({ producerId: 'bad id', generationId: 'g1', configRevisionId: 'r1', calibrationRevisionId: 'c1' })).toThrow(expect.objectContaining({ code: 'SENSOR_ASSIGNMENT_INVALID' }));
  expect(() => service.issueAssignmentRevisions({ producerId: 'missing', generationId: 'g1', configRevisionId: 'r1', calibrationRevisionId: 'c1' })).toThrow(expect.objectContaining({ code: 'SENSOR_ASSIGNMENT_UNAVAILABLE' }));
  service.saveRevision({ kind: 'config', revisionId: 'r2', terrariumId: 'other', label: 'temp', payloadJson: '{}', payloadHash: revisionHash('{}') });
  expect(() => service.issueAssignmentRevisions({ producerId: 'p1', generationId: 'g1', configRevisionId: 'r2', calibrationRevisionId: 'c1' })).toThrow(expect.objectContaining({ code: 'SENSOR_ASSIGNMENT_REVISION_SCOPE' }));
  service.saveRevision({ kind: 'config', revisionId: 'r3', terrariumId: 'terra', label: 'temp', payloadJson: '[]', payloadHash: revisionHash('[]') });
  expect(() => service.issueAssignmentRevisions({ producerId: 'p1', generationId: 'g1', configRevisionId: 'r3', calibrationRevisionId: 'c1' })).toThrow(expect.objectContaining({ code: 'SENSOR_ASSIGNMENT_CONFLICT' }));
  expect(() => service.listNodeAssignments({ nodeId: '' })).toThrow(expect.objectContaining({ code: 'SENSOR_ASSIGNMENT_INVALID' }));
});

test('atomically saves exact revisions and binds them to an enrolled node', () => {
  service.registerCredentialMetadata({ credentialId: 'active', nodeId: 'n1', state: 'active', allowedTerrariumIds: ['terra'] });
  service.registerCredentialMetadata({ credentialId: 'active2', nodeId: 'n2', state: 'active', allowedTerrariumIds: ['terra'] });
  service.registerProducer({ producerId: 'p1', nodeId: 'n1', terrariumId: 'terra', label: 'temp', generationId: 'g1', fence: 1 });
  expect(() => service.registerProducer({ producerId: 'p1', nodeId: 'n2', terrariumId: 'terra', label: 'temp', generationId: 'g1-other', fence: 2 })).toThrow(expect.objectContaining({ code: 'SENSOR_PRODUCER_CONFLICT' }));
  const payload = value => ({ kind: value === 'r1' ? 'config' : 'calibration', revisionId: value, terrariumId: 'terra', label: 'temp', payloadJson: `{"${value}":1}`, payloadHash: revisionHash(`{"${value}":1}`) });
  expect(service.saveAndIssueAssignmentRevisions({ producerId: 'p1', generationId: 'g1', config: payload('r1'), calibration: payload('c1') })).toMatchObject({ created: true });
  expect(service.listNodeAssignments({ nodeId: 'n1' })[0]).toMatchObject({ config_revision_id: 'r1', calibration_revision_id: 'c1' });
  expect(service.saveAndIssueAssignmentRevisions({ producerId: 'p1', generationId: 'g1', config: payload('r1'), calibration: payload('c1') })).toMatchObject({ created: false });
  service.saveRevision({ kind: 'calibration', revisionId: 'c2', terrariumId: 'terra', label: 'temp', payloadJson: '{"c2":1}', payloadHash: revisionHash('{"c2":1}') });
  expect(() => service.saveAndIssueAssignmentRevisions({ producerId: 'p1', generationId: 'g1', config: payload('r1'), calibration: payload('c2') })).toThrow(expect.objectContaining({ code: 'SENSOR_ASSIGNMENT_CONFLICT' }));
  expect(() => service.saveAndIssueAssignmentRevisions({ producerId: 'missing', generationId: 'g1', config: payload('r1'), calibration: payload('c1') })).toThrow(expect.objectContaining({ code: 'SENSOR_ASSIGNMENT_UNAVAILABLE' }));
  expect(() => service.saveAndIssueAssignmentRevisions({ producerId: 'p1', generationId: 'g1', config: payload('r1') })).toThrow(expect.objectContaining({ code: 'SENSOR_REVISION_INVALID' }));
  for (const bad of [
    { ...payload('r1'), terrariumId: 'other' },
    { ...payload('c1'), payloadHash: '0'.repeat(64) },
    { ...payload('c1'), revisionId: 'bad id' },
    { ...payload('c1'), label: 'other' }
  ]) expect(() => service.saveAndIssueAssignmentRevisions({ producerId: 'p1', generationId: 'g1', config: payload('r1'), calibration: bad })).toThrow(expect.objectContaining({ code: 'SENSOR_REVISION_INVALID' }));
});

test('atomically stages a complete generation without changing the active assignment', () => {
  service.registerProducer({ producerId: 'p1', nodeId: 'n1', terrariumId: 'terra', label: 'temp', generationId: 'g1', fence: 1 });
  saveRequiredRevisions(); service.issueAssignmentRevisions({ producerId: 'p1', generationId: 'g1', configRevisionId: 'r1', calibrationRevisionId: 'c1' });
  const revision = (kind, id, text) => ({ kind, revisionId: id, terrariumId: 'terra', label: 'temp', payloadJson: text, payloadHash: revisionHash(text) });
  const input = { producerId: 'p1', nodeId: 'n1', terrariumId: 'terra', label: 'temp', generationId: 'g2', fence: 2, config: revision('config', 'r2', '{"config":2}'), calibration: revision('calibration', 'c2', '{"offset":1}') };
  expect(service.stageGeneration(input)).toMatchObject({ created: true, producerId: 'p1', generationId: 'g2', fence: 2, configRevisionId: 'r2', calibrationRevisionId: 'c2' });
  expect(service.stageGeneration(input)).toMatchObject({ created: false });
  expect(service.open().prepare('SELECT generation_id,state FROM sensor_generations ORDER BY generation_id').all()).toEqual([{ generation_id: 'g1', state: 'active' }, { generation_id: 'g2', state: 'staged' }]);
  expect(service.listNodeAssignments({ nodeId: 'n1' })).toHaveLength(1);
  expect(service.listNodeAssignments({ nodeId: 'n1' })[0].generation_id).toBe('g1');
  expect(() => service.registerProducer({ producerId: 'p1', nodeId: 'n1', terrariumId: 'terra', label: 'temp', generationId: 'g3', fence: 3 })).toThrow(expect.objectContaining({ code: 'SENSOR_GENERATION_STAGING_REQUIRED' }));
  expect(() => service.stageGeneration({ ...input, generationId: 'g3', fence: 3 })).toThrow(expect.objectContaining({ code: 'SENSOR_STAGING_CONFLICT' }));
  expect(() => service.stageGeneration({ ...input, config: { ...input.config, payloadJson: '{}', payloadHash: revisionHash('{}') } })).toThrow(expect.objectContaining({ code: 'SENSOR_REVISION_CONFLICT' }));
  expect(() => service.stageGeneration({ ...input, generationId: 'g3', fence: 1 })).toThrow(expect.objectContaining({ code: 'SENSOR_FENCE_STALE' }));
});

test('staged acknowledgments create one immutable activation authorization after the complete set', () => {
  const signed = createSensorAuthorityService({ config, openStore: () => openSensorAuthorityStore({ config, fs, Database, notesDir: notes }), hashPayload: hashSensorPayload, randomBytes: size => Buffer.alloc(size, 9), validateTerrarium: () => true, now: () => 1700000000000, signActivationAuthorization: ({ artifactSha256 }) => ({ credentialId: 'active', signature: crypto.createHmac('sha256', Buffer.alloc(32, 1)).update(artifactSha256).digest('hex') }) });
  signed.registerProducer({ producerId: 'p1', nodeId: 'n1', terrariumId: 'terra', label: 'temp', generationId: 'g1', fence: 1 });
  saveRequiredRevisions(signed); signed.issueAssignmentRevisions({ producerId: 'p1', generationId: 'g1', configRevisionId: 'r1', calibrationRevisionId: 'c1' });
  const staged = stagingInput(); expect(signed.stageGeneration(staged).created).toBe(true);
  expect(signed.stagedProvisioning({ nodeId: 'n1' }).activationAuthorization).toBeNull();
  const ack = { nodeId: 'n1', producerId: 'p1', terrariumId: 'terra', label: 'temp', generationId: 'g2', fence: 2, configRevisionId: 'r2', configRevisionSha256: staged.config.payloadHash, calibrationRevisionId: 'c2', calibrationRevisionSha256: staged.calibration.payloadHash };
  expect(signed.recordStagedProvisioningAcknowledgment(ack)).toMatchObject({ created: true });
  expect(signed.recordStagedProvisioningAcknowledgment(ack)).toMatchObject({ created: false });
  const first = signed.stagedProvisioning({ nodeId: 'n1' }).activationAuthorization;
  const second = signed.stagedProvisioning({ nodeId: 'n1' }).activationAuthorization;
  expect(first).toEqual(second); expect(first.artifact.endsWith('\n')).toBe(true);
  const artifact = JSON.parse(first.artifact); expect(artifact).toMatchObject({ contract_version: 'bw07-staged-activation-v1', node_id: 'n1' });
  expect(artifact.assignments).toHaveLength(1); expect(artifact.assignments[0]).toMatchObject({ old_generation_id: 'g1', new_generation_id: 'g2' });
  expect(signed.open().prepare('SELECT COUNT(*) count FROM sensor_activation_authorizations').get().count).toBe(1);
});

test('staged acknowledgment validates exact durable state and conflicts fail closed', () => {
  service.registerProducer({ producerId: 'p1', nodeId: 'n1', terrariumId: 'terra', label: 'temp', generationId: 'g1', fence: 1 });
  service.stageGeneration(stagingInput()); const input = stagingInput();
  const ack = { nodeId: 'n1', producerId: 'p1', terrariumId: 'terra', label: 'temp', generationId: 'g2', fence: 2, configRevisionId: 'r2', configRevisionSha256: input.config.payloadHash, calibrationRevisionId: 'c2', calibrationRevisionSha256: input.calibration.payloadHash };
  expect(() => service.recordStagedProvisioningAcknowledgment({ ...ack, fence: 0 })).toThrow(expect.objectContaining({ code: 'SENSOR_STAGED_ACK_INVALID' }));
  expect(() => service.recordStagedProvisioningAcknowledgment({ ...ack, label: 'other' })).toThrow(expect.objectContaining({ code: 'SENSOR_STAGED_ACK_MISMATCH' }));
  expect(service.recordStagedProvisioningAcknowledgment(ack)).toMatchObject({ created: true });
  service.open().prepare("UPDATE sensor_staged_acknowledgments SET label='other' WHERE producer_id='p1'").run();
  expect(() => service.recordStagedProvisioningAcknowledgment(ack)).toThrow(expect.objectContaining({ code: 'SENSOR_STAGED_ACK_CONFLICT' }));
});

test('staged authorization requires complete scopes and an available signer', () => {
  expect(service.stagedProvisioning({ nodeId: 'n1' }).activationAuthorization).toBeNull();
  service.registerProducer({ producerId: 'p1', nodeId: 'n1', terrariumId: 'terra', label: 'temp', generationId: 'g1', fence: 1 });
  saveRequiredRevisions(); service.issueAssignmentRevisions({ producerId: 'p1', generationId: 'g1', configRevisionId: 'r1', calibrationRevisionId: 'c1' });
  service.stageGeneration(stagingInput());
  expect(() => service.stagedProvisioning({ nodeId: 'bad id' })).toThrow(expect.objectContaining({ code: 'SENSOR_STAGED_FETCH_INVALID' }));
  expect(service.stagedProvisioning({ nodeId: 'n1' }).activationAuthorization).toBeNull();
  const input = stagingInput(); service.recordStagedProvisioningAcknowledgment({ nodeId: 'n1', producerId: 'p1', terrariumId: 'terra', label: 'temp', generationId: 'g2', fence: 2, configRevisionId: 'r2', configRevisionSha256: input.config.payloadHash, calibrationRevisionId: 'c2', calibrationRevisionSha256: input.calibration.payloadHash });
  expect(() => service.stagedProvisioning({ nodeId: 'n1' })).toThrow(expect.objectContaining({ code: 'SENSOR_ACTIVATION_SIGNER_UNAVAILABLE' }));
  service.open().prepare("UPDATE sensor_generations SET state='retired' WHERE generation_id='g1'").run();
  expect(service.stagedProvisioning({ nodeId: 'n1' }).activationAuthorization).toBeNull();
});

test('staging reuses exact immutable revision rows without rewriting them', () => {
  service.registerProducer({ producerId: 'p1', nodeId: 'n1', terrariumId: 'terra', label: 'temp', generationId: 'g1', fence: 1 });
  const input = stagingInput(); service.saveRevision(input.config); service.saveRevision(input.calibration);
  const before = service.open().prepare('SELECT revision_id,created_at_ms FROM sensor_config_revisions WHERE revision_id=?').get('r2');
  expect(service.stageGeneration(input)).toMatchObject({ created: true });
  expect(service.open().prepare('SELECT revision_id,created_at_ms FROM sensor_config_revisions WHERE revision_id=?').get('r2')).toEqual(before);
});

test('staging rolls back revisions when the second revision is invalid', () => {
  service.registerProducer({ producerId: 'p1', nodeId: 'n1', terrariumId: 'terra', label: 'temp', generationId: 'g1', fence: 1 });
  const configRevision = { kind: 'config', revisionId: 'stage-config', terrariumId: 'terra', label: 'temp', payloadJson: '{}', payloadHash: revisionHash('{}') };
  const calibration = { kind: 'calibration', revisionId: 'stage-cal', terrariumId: 'terra', label: 'temp', payloadJson: '{}', payloadHash: '0'.repeat(64) };
  expect(() => service.stageGeneration({ producerId: 'p1', nodeId: 'n1', terrariumId: 'terra', label: 'temp', generationId: 'g2', fence: 2, config: configRevision, calibration })).toThrow(expect.objectContaining({ code: 'SENSOR_REVISION_INVALID' }));
  expect(service.open().prepare("SELECT 1 FROM sensor_config_revisions WHERE revision_id='stage-config'").get()).toBeUndefined();
  expect(service.open().prepare("SELECT 1 FROM sensor_generations WHERE generation_id='g2'").get()).toBeUndefined();
});

test('staging is fail-closed for identity, scope, authorization, active state and durable conflict', () => {
  service.registerProducer({ producerId: 'p1', nodeId: 'n1', terrariumId: 'terra', label: 'temp', generationId: 'g1', fence: 1 });
  for (const input of [stagingInput({ producerId: 'bad id' }), stagingInput({ nodeId: 'bad id' }), stagingInput({ generationId: 'bad id' }), stagingInput({ terrariumId: '' }), stagingInput({ label: '' }), stagingInput({ config: null }), stagingInput({ fence: 0 })]) expect(() => service.stageGeneration(input)).toThrow(expect.objectContaining({ code: 'SENSOR_STAGING_INVALID' }));
  expect(() => service.stageGeneration(stagingInput({ producerId: 'missing' }))).toThrow(expect.objectContaining({ code: 'SENSOR_STAGING_SCOPE_MISMATCH' }));
  service.open().prepare("UPDATE sensor_node_credentials SET state='revoked' WHERE node_id='n1'").run();
  expect(() => service.stageGeneration(stagingInput())).toThrow(expect.objectContaining({ code: 'SENSOR_NODE_TERRARIUM_UNAUTHORIZED' }));
  service.open().prepare("UPDATE sensor_node_credentials SET state='active' WHERE node_id='n1'").run();
  service.open().prepare("UPDATE sensor_generations SET state='retired' WHERE generation_id='g1'").run();
  expect(() => service.stageGeneration(stagingInput())).toThrow(expect.objectContaining({ code: 'SENSOR_ASSIGNMENT_UNAVAILABLE' }));
  service.open().prepare("UPDATE sensor_generations SET state='active' WHERE generation_id='g1'").run();
  service.saveRevision(stagingInput().config); service.saveRevision(stagingInput().calibration);
  service.open().prepare("INSERT INTO sensor_generations(producer_id,generation_id,terrarium_id,label,fence,state,purpose,created_at_ms) VALUES ('p1','g2','terra','temp',2,'retired','capture',1)").run();
  expect(() => service.stageGeneration(stagingInput())).toThrow(expect.objectContaining({ code: 'SENSOR_STAGING_CONFLICT' }));
});

test('staging rolls back a first revision insert when a later database write fails', () => {
  service.registerProducer({ producerId: 'p1', nodeId: 'n1', terrariumId: 'terra', label: 'temp', generationId: 'g1', fence: 1 });
  service.open().exec("CREATE TRIGGER fail_staged_cal BEFORE INSERT ON sensor_calibration_revisions WHEN NEW.revision_id='c2' BEGIN SELECT RAISE(ABORT,'injected'); END;");
  expect(() => service.stageGeneration(stagingInput())).toThrow('injected');
  expect(service.open().prepare("SELECT 1 FROM sensor_config_revisions WHERE revision_id='r2'").get()).toBeUndefined();
  expect(service.open().prepare("SELECT 1 FROM sensor_generations WHERE generation_id='g2'").get()).toBeUndefined();
});

test('staging rejects unknown terrariums and missing validators before mutation', () => {
  const noValidator = createSensorAuthorityService({ config, openStore: () => service.open(), hashPayload: hashSensorPayload });
  expect(() => noValidator.stageGeneration(stagingInput())).toThrow(expect.objectContaining({ code: 'SENSOR_TERRARIUM_VALIDATOR_UNAVAILABLE' }));
  const scoped = createSensorAuthorityService({ config, openStore: () => service.open(), hashPayload: hashSensorPayload, validateTerrarium: value => value === 'terra' });
  expect(() => scoped.stageGeneration(stagingInput({ terrariumId: 'missing' }))).toThrow(expect.objectContaining({ code: 'SENSOR_TERRARIUM_UNKNOWN' }));
});

test.each(['draining', 'held', 'blocked'])('staging rejects coordinator phase %s with zero mutation', phase => {
  service.registerProducer({ producerId: 'p1', nodeId: 'n1', terrariumId: 'terra', label: 'temp', generationId: 'g1', fence: 1 });
  service.open().prepare('INSERT INTO sensor_writer_coordinator(singleton,operation_id,owner,type,scope,phase,started_at_ms,heartbeat_at_ms,recovery_metadata) VALUES (1,?,?,?,?,?,?,?,?)').run(`op-${phase}`, 'test', 'import', 'all', phase, 1, 1, null);
  expect(() => service.stageGeneration(stagingInput())).toThrow(expect.objectContaining({ code: 'SENSOR_AUTHORITY_MAINTENANCE', retryable: true }));
  expect(service.open().prepare("SELECT 1 FROM sensor_generations WHERE state='staged'").get()).toBeUndefined();
  expect(service.open().prepare("SELECT 1 FROM sensor_config_revisions WHERE revision_id='r2'").get()).toBeUndefined();
});

test('rolls back a newly inserted revision when a later revision in the same issuance fails', () => {
  // Revisions are immutable, so an orphan left behind by a partial issuance would permanently
  // consume its revision id and could never be reissued with the correct bytes.
  service.registerCredentialMetadata({ credentialId: 'roll-active', nodeId: 'n-roll', state: 'active', allowedTerrariumIds: ['terra'] });
  service.registerProducer({ producerId: 'p-roll', nodeId: 'n-roll', terrariumId: 'terra', label: 'temp', generationId: 'g-roll', fence: 1 });
  service.saveRevision({ kind: 'calibration', revisionId: 'c-roll', terrariumId: 'terra', label: 'temp', payloadJson: '{"a":1}', payloadHash: revisionHash('{"a":1}') });

  const freshConfig = { kind: 'config', revisionId: 'r-roll-new', terrariumId: 'terra', label: 'temp', payloadJson: '{"new":1}', payloadHash: revisionHash('{"new":1}') };
  // The config inserts successfully, then the calibration conflicts with the stored bytes above.
  const conflictingCalibration = { kind: 'calibration', revisionId: 'c-roll', terrariumId: 'terra', label: 'temp', payloadJson: '{"b":2}', payloadHash: revisionHash('{"b":2}') };
  expect(() => service.saveAndIssueAssignmentRevisions({ producerId: 'p-roll', generationId: 'g-roll', config: freshConfig, calibration: conflictingCalibration }))
    .toThrow(expect.objectContaining({ code: 'SENSOR_REVISION_CONFLICT' }));

  // If 'r-roll-new' had survived the failed issuance, reissuing it with different bytes would be
  // refused as an immutable conflict. Succeeding proves the insert was rolled back.
  const reissued = { ...freshConfig, payloadJson: '{"different":2}', payloadHash: revisionHash('{"different":2}') };
  const validCalibration = { kind: 'calibration', revisionId: 'c-roll-2', terrariumId: 'terra', label: 'temp', payloadJson: '{"c":3}', payloadHash: revisionHash('{"c":3}') };
  expect(service.saveAndIssueAssignmentRevisions({ producerId: 'p-roll', generationId: 'g-roll', config: reissued, calibration: validCalibration }))
    .toMatchObject({ created: true, configRevisionId: 'r-roll-new' });
  expect(service.listNodeAssignments({ nodeId: 'n-roll' })[0]).toMatchObject({ config_revision_id: 'r-roll-new', calibration_revision_id: 'c-roll-2' });
});

test('active revision issuance rejects invalid kind and invalid immutable payload', () => {
  service.registerProducer({ producerId: 'p1', nodeId: 'n1', terrariumId: 'terra', label: 'temp', generationId: 'g1', fence: 1 });
  const good = { kind: 'config', revisionId: 'r1', terrariumId: 'terra', label: 'temp', payloadJson: '{}', payloadHash: revisionHash('{}') };
  expect(() => service.saveAndIssueAssignmentRevisions({ producerId: 'p1', generationId: 'g1', config: { ...good, kind: 'other' }, calibration: good })).toThrow(expect.objectContaining({ code: 'SENSOR_REVISION_KIND_INVALID' }));
  expect(() => service.saveAndIssueAssignmentRevisions({ producerId: 'p1', generationId: 'g1', config: { ...good, payloadHash: '0'.repeat(64) }, calibration: good })).toThrow(expect.objectContaining({ code: 'SENSOR_REVISION_INVALID' }));
});

test('producer registration requires an active enrolled credential and terrarium authorization', () => {
  const missingValidator = createSensorAuthorityService({ config, openStore: () => service.open(), hashPayload: hashSensorPayload });
  expect(() => missingValidator.registerProducer({ producerId: 'p0', nodeId: 'n1', terrariumId: 'terra', label: 'temp', generationId: 'g0', fence: 1 })).toThrow(expect.objectContaining({ code: 'SENSOR_TERRARIUM_VALIDATOR_UNAVAILABLE' }));
  const scoped = createSensorAuthorityService({ config, openStore: () => openSensorAuthorityStore({ config, fs, Database, notesDir: notes }), hashPayload: hashSensorPayload, validateTerrarium: id => id === 'terra', now: () => clock });
  expect(() => scoped.registerProducer({ producerId: 'p1', nodeId: 'missing', terrariumId: 'terra', label: 'temp', generationId: 'g1', fence: 1 })).toThrow(expect.objectContaining({ code: 'SENSOR_NODE_TERRARIUM_UNAUTHORIZED' }));
  scoped.registerCredentialMetadata({ credentialId: 'pending', nodeId: 'n3', allowedTerrariumIds: ['terra'] });
  expect(() => scoped.registerProducer({ producerId: 'p1', nodeId: 'n3', terrariumId: 'terra', label: 'temp', generationId: 'g1', fence: 1 })).toThrow(expect.objectContaining({ code: 'SENSOR_NODE_TERRARIUM_UNAUTHORIZED' }));
  scoped.registerCredentialMetadata({ credentialId: 'active3', nodeId: 'n3', state: 'active', allowedTerrariumIds: ['other'] });
  expect(() => scoped.registerProducer({ producerId: 'p1', nodeId: 'n3', terrariumId: 'terra', label: 'temp', generationId: 'g1', fence: 1 })).toThrow(expect.objectContaining({ code: 'SENSOR_NODE_TERRARIUM_UNAUTHORIZED' }));
  scoped.registerCredentialMetadata({ credentialId: 'active2', nodeId: 'n2', state: 'active', allowedTerrariumIds: ['terra'] });
  expect(scoped.registerProducer({ producerId: 'p2', nodeId: 'n2', terrariumId: 'terra', label: 'temp', generationId: 'g2', fence: 1 })).toMatchObject({ producerId: 'p2' });
  expect(() => scoped.registerProducer({ producerId: 'p2', nodeId: 'n1', terrariumId: 'unknown', label: 'temp', generationId: 'g1', fence: 1 })).toThrow(expect.objectContaining({ code: 'SENSOR_TERRARIUM_UNKNOWN' }));
});

test('producer insertion path is exercised for an authorized enrolled node', () => {
  service.registerCredentialMetadata({ credentialId: 'active', nodeId: 'n1', state: 'active', allowedTerrariumIds: ['terra'] });
  expect(service.registerProducer({ producerId: 'p1', nodeId: 'n1', terrariumId: 'terra', label: 'temp', generationId: 'g1', fence: 1 })).toMatchObject({ producerId: 'p1' });
  expect(() => service.registerProducer({ producerId: 'p1', nodeId: 'n1', terrariumId: 'terra', label: 'temp', generationId: 'g2', fence: 2 })).toThrow(expect.objectContaining({ code: 'SENSOR_GENERATION_STAGING_REQUIRED' }));
});

test('active assignments without a revision binding fail closed instead of disappearing', () => {
  service.registerProducer({ producerId: 'p1', nodeId: 'n1', terrariumId: 'terra', label: 'temp', generationId: 'g1', fence: 1 });
  expect(() => service.listNodeAssignments({ nodeId: 'n1' })).toThrow(expect.objectContaining({ code: 'SENSOR_ASSIGNMENT_INCOMPLETE' }));
});

test('records only exact provisioning acknowledgments and reports matching durable state', () => {
  service.registerProducer({ producerId: 'p1', nodeId: 'n1', terrariumId: 'terra', label: 'temp', generationId: 'g1', fence: 1 }); saveRequiredRevisions();
  service.issueAssignmentRevisions({ producerId: 'p1', generationId: 'g1', configRevisionId: 'r1', calibrationRevisionId: 'c1' });
  const ack = { nodeId: 'n1', producerId: 'p1', terrariumId: 'terra', label: 'temp', generationId: 'g1', fence: 1, configRevisionId: 'r1', configRevisionSha256: revisionHash('{}'), calibrationRevisionId: 'c1', calibrationRevisionSha256: revisionHash('{}') };
  expect(service.assignmentProvisioned({ producerId: 'p1', generationId: 'g1' })).toBe(false);
  expect(service.recordProvisioningAcknowledgment(ack)).toMatchObject({ acknowledged: true, created: true });
  expect(service.recordProvisioningAcknowledgment(ack)).toMatchObject({ acknowledged: true, created: false });
  expect(service.assignmentProvisioned({ producerId: 'p1', generationId: 'g1' })).toBe(true);
  expect(() => service.recordProvisioningAcknowledgment({ ...ack, fence: 0 })).toThrow(expect.objectContaining({ code: 'SENSOR_PROVISIONING_ACK_INVALID' }));
  for (const changed of [{ nodeId: 'n2' }, { terrariumId: 'other' }, { label: 'humidity' }, { fence: 2 }, { configRevisionId: 'other' }, { calibrationRevisionId: 'other' }, { configRevisionSha256: '0'.repeat(64) }, { calibrationRevisionSha256: '0'.repeat(64) }]) expect(() => service.recordProvisioningAcknowledgment({ ...ack, ...changed })).toThrow(expect.objectContaining({ code: 'SENSOR_PROVISIONING_ACK_MISMATCH' }));
  service.open().prepare('UPDATE sensor_provisioning_acknowledgments SET label=? WHERE producer_id=?').run('other', 'p1');
  expect(() => service.recordProvisioningAcknowledgment(ack)).toThrow(expect.objectContaining({ code: 'SENSOR_PROVISIONING_ACK_CONFLICT' }));
  expect(service.assignmentProvisioned({ producerId: 'p1', generationId: 'g1' })).toBe(false);
  expect(() => service.assignmentProvisioned({ producerId: '', generationId: 'g1' })).toThrow(expect.objectContaining({ code: 'SENSOR_ASSIGNMENT_INVALID' }));
});

test('fails closed instead of truncating more than sixteen node assignments', () => {
  for (let index = 0; index < 17; index += 1) {
    const id = `p${index}`; const terrarium = `terra-${String(index).padStart(2, '0')}`;
    service.registerProducer({ producerId: id, nodeId: 'n1', terrariumId: terrarium, label: 'temp', generationId: 'g1', fence: 1 });
    service.saveRevision({ kind: 'config', revisionId: `r${index}`, terrariumId: terrarium, label: 'temp', payloadJson: '{}', payloadHash: revisionHash('{}') });
    service.saveRevision({ kind: 'calibration', revisionId: `c${index}`, terrariumId: terrarium, label: 'temp', payloadJson: '{}', payloadHash: revisionHash('{}') });
    service.issueAssignmentRevisions({ producerId: id, generationId: 'g1', configRevisionId: `r${index}`, calibrationRevisionId: `c${index}` });
  }
  expect(() => service.listNodeAssignments({ nodeId: 'n1' })).toThrow(expect.objectContaining({ code: 'SENSOR_ASSIGNMENT_LIMIT' }));
});

test('authorizes route states, node identity and durable terrarium bindings', () => {
  service.registerCredentialMetadata({ credentialId: 'active', nodeId: 'n1', state: 'active', allowedTerrariumIds: ['terra'] });
  service.registerCredentialMetadata({ credentialId: 'pending', nodeId: 'n1', allowedTerrariumIds: ['terra'] });
  service.registerCredentialMetadata({ credentialId: 'overlap', nodeId: 'n1', state: 'overlap', allowedTerrariumIds: ['terra'] });
  expect(service.authorizeCredential({ credentialId: 'active', nodeId: 'n1', route: 'proof_prepare' })).toMatchObject({ state: 'active' });
  expect(service.authorizeCredential({ credentialId: 'pending', nodeId: 'n1', route: 'proof_prove' })).toMatchObject({ state: 'pending' });
  expect(service.authorizeCredential({ credentialId: 'overlap', nodeId: 'n1', route: 'batch', terrariumId: 'terra' })).toMatchObject({ state: 'overlap' });
  expect(service.authorizeCredential({ credentialId: 'active', nodeId: 'n1', route: 'provisioning' })).toMatchObject({ state: 'active' });
  expect(service.authorizeCredential({ credentialId: 'overlap', nodeId: 'n1', route: 'provisioning' })).toMatchObject({ state: 'overlap' });
  expect(() => service.authorizeCredential({ credentialId: 'overlap', nodeId: 'n1', route: 'proof_prepare' })).toThrow(expect.objectContaining({ code: 'SENSOR_CREDENTIAL_UNAUTHORIZED' }));
  expect(() => service.authorizeCredential({ credentialId: 'active', nodeId: 'wrong', route: 'batch' })).toThrow(expect.objectContaining({ code: 'SENSOR_CREDENTIAL_UNAUTHORIZED' }));
  expect(() => service.authorizeCredential({ credentialId: 'active', nodeId: 'n1', route: 'batch', terrariumId: 'other' })).toThrow(expect.objectContaining({ code: 'SENSOR_CREDENTIAL_TERRARIUM_UNAUTHORIZED' }));
  expect(() => service.authorizeCredential({ credentialId: 'active', nodeId: 'n1', route: 'unknown' })).toThrow(expect.objectContaining({ code: 'SENSOR_CREDENTIAL_INVALID' }));
  service.open().prepare("UPDATE sensor_node_credentials SET state='revoked',revoked_at_ms=? WHERE credential_id='active'").run(clock);
  expect(() => service.authorizeCredential({ credentialId: 'active', nodeId: 'n1', route: 'batch' })).toThrow(expect.objectContaining({ code: 'SENSOR_CREDENTIAL_UNAUTHORIZED' }));
});

test('claims credential-scoped nonces transactionally, rejects replay and cleans only expired claims', () => {
  service.registerCredentialMetadata({ credentialId: 'active', nodeId: 'n1', state: 'active', allowedTerrariumIds: ['terra'] });
  service.registerCredentialMetadata({ credentialId: 'other', nodeId: 'n2', state: 'active', allowedTerrariumIds: ['terra'] });
  const nonce = 'a'.repeat(64); const expiry = clock + 30000;
  expect(service.claimNonce({ credentialId: 'active', nodeId: 'n1', nonce, expiresAtMs: expiry, route: 'batch', terrariumId: 'terra' })).toMatchObject({ credentialId: 'active', nonce });
  expect(() => service.claimNonce({ credentialId: 'active', nodeId: 'n1', nonce, expiresAtMs: expiry, route: 'batch' })).toThrow(expect.objectContaining({ code: 'SENSOR_AUTH_NONCE_REPLAY' }));
  expect(service.claimNonce({ credentialId: 'other', nodeId: 'n2', nonce, expiresAtMs: expiry, route: 'batch' })).toMatchObject({ credentialId: 'other' });
  for (const args of [{ nonce: 'bad', expiresAtMs: expiry, route: 'batch' }, { nonce: 'b'.repeat(64), expiresAtMs: clock + 29999, route: 'batch' }, { nonce: 'b'.repeat(64), expiresAtMs: expiry, route: 'bad' }]) expect(() => service.claimNonce({ credentialId: 'active', nodeId: 'n1', ...args })).toThrow(expect.objectContaining({ code: 'SENSOR_AUTH_NONCE_INVALID' }));
  clock = expiry + 1;
  service.claimNonce({ credentialId: 'active', nodeId: 'n1', nonce: 'c'.repeat(64), expiresAtMs: clock + 30000, route: 'batch' });
  expect(service.open().prepare('SELECT COUNT(*) AS n FROM sensor_credential_nonces WHERE nonce=?').get(nonce).n).toBe(0);
});

test('neutral authenticated nonce claims consume before proof semantics and reject replay or revoked credentials', () => {
  service.registerCredentialMetadata({ credentialId: 'active', nodeId: 'n1', state: 'active' });
  service.registerCredentialMetadata({ credentialId: 'pending', nodeId: 'n1' });
  const expiry = clock + 30000;
  expect(service.claimAuthenticatedNonce({ credentialId: 'pending', nodeId: 'n1', nonce: 'd'.repeat(64), expiresAtMs: expiry })).toEqual({ credentialId: 'pending', nonce: 'd'.repeat(64), expiresAtMs: expiry });
  expect(() => service.claimAuthenticatedNonce({ credentialId: 'pending', nodeId: 'n1', nonce: 'd'.repeat(64), expiresAtMs: expiry })).toThrow(expect.objectContaining({ code: 'SENSOR_AUTH_NONCE_REPLAY' }));
  expect(() => service.claimAuthenticatedNonce({ credentialId: 'pending', nodeId: 'wrong', nonce: 'e'.repeat(64), expiresAtMs: expiry })).toThrow(expect.objectContaining({ code: 'SENSOR_CREDENTIAL_UNAUTHORIZED' }));
  service.open().prepare("UPDATE sensor_node_credentials SET state='revoked',revoked_at_ms=? WHERE credential_id='pending'").run(clock);
  expect(() => service.claimAuthenticatedNonce({ credentialId: 'pending', nodeId: 'n1', nonce: 'e'.repeat(64), expiresAtMs: expiry })).toThrow(expect.objectContaining({ code: 'SENSOR_CREDENTIAL_UNAUTHORIZED' }));
});

test('authenticated nonce retention uses signed timestamp boundaries and survives service reopen', () => {
  service.registerCredentialMetadata({ credentialId: 'active', nodeId: 'n1', state: 'active' });
  const timestampSeconds = 1; const expiry = timestampSeconds * 1000 + 30000;
  expect(service.claimAuthenticatedNonce({ credentialId: 'active', nodeId: 'n1', nonce: '2'.repeat(64), timestampSeconds, expiresAtMs: expiry })).toMatchObject({ expiresAtMs: expiry });
  expect(() => service.claimAuthenticatedNonce({ credentialId: 'active', nodeId: 'n1', nonce: '3'.repeat(64), timestampSeconds: timestampSeconds + 1, expiresAtMs: expiry })).toThrow(expect.objectContaining({ code: 'SENSOR_AUTH_NONCE_INVALID' }));
  expect(service.claimAuthenticatedNonce({ credentialId: 'active', nodeId: 'n1', nonce: '4'.repeat(64), timestampSeconds: 0, expiresAtMs: expiry })).toMatchObject({ expiresAtMs: expiry });
  const reopened = createSensorAuthorityService({ config, openStore: () => openSensorAuthorityStore({ config, fs, Database, notesDir: notes }), hashPayload: hashSensorPayload, now: () => timestampSeconds * 1000 });
  expect(() => reopened.claimAuthenticatedNonce({ credentialId: 'active', nodeId: 'n1', nonce: '2'.repeat(64), timestampSeconds, expiresAtMs: expiry })).toThrow(expect.objectContaining({ code: 'SENSOR_AUTH_NONCE_REPLAY' }));
});

test('deferred batch validation authenticates scope without inserting sensor rows', () => {
  service.registerProducer({ producerId: 'p1', nodeId: 'n1', terrariumId: 'terra', label: 'temp', generationId: 'g1', fence: 1 }); saveRequiredRevisions();
  acknowledgeRequiredRevisions();
  service.registerCredentialMetadata({ credentialId: 'active', nodeId: 'n1', state: 'active', allowedTerrariumIds: ['terra'] });
  const validBatch = batch([event(1)]); const signed = signedFor(validBatch);
  const result = service.validateDeferredBatch({ batch: validBatch, credentialId: 'active', nodeId: 'n1', signed });
  expect(result).toMatchObject({ deferred: true, batchId: 'b1', credential: { state: 'active' } });
  expect(service.open().prepare('SELECT COUNT(*) AS n FROM sensor_events').get().n).toBe(0);
  expect(() => service.validateDeferredBatch({ batch: { ...validBatch, node_id: 'other' }, credentialId: 'active', nodeId: 'n1', signed })).toThrow(expect.objectContaining({ code: 'SENSOR_BATCH_UNAUTHORIZED' }));
  const scopeConflict = { ...batch([event(1)]), producer_id: 'bad.id' };
  expect(() => service.validateDeferredBatch({ batch: scopeConflict, credentialId: 'active', nodeId: 'n1', signed: signedFor(scopeConflict) })).toThrow(expect.objectContaining({ code: 'SENSOR_BATCH_SCOPE_CONFLICT' }));
  const otherTerrarium = { ...batch([event(1)]), terrarium_id: 'other', events: [event(1, { terrarium_id: 'other' })] };
  expect(() => service.validateDeferredBatch({ batch: otherTerrarium, credentialId: 'active', nodeId: 'n1', signed: signedFor(otherTerrarium) })).toThrow(expect.objectContaining({ code: 'SENSOR_CREDENTIAL_TERRARIUM_UNAUTHORIZED' }));
});

test('deferred validation rejects missing generations and cross-series revisions without mutation', () => {
  service.registerCredentialMetadata({ credentialId: 'active', nodeId: 'n1', state: 'active', allowedTerrariumIds: ['terra'] });
  const validBatch = batch([event(1)]); const signed = signedFor(validBatch);
  expect(() => service.validateDeferredBatch({ batch: validBatch, credentialId: 'active', nodeId: 'n1', signed })).toThrow(expect.objectContaining({ code: 'SENSOR_BATCH_UNAUTHORIZED' }));
  service.registerProducer({ producerId: 'p1', nodeId: 'n1', terrariumId: 'terra', label: 'temp', generationId: 'g1', fence: 1 });
  service.saveRevision({ kind: 'config', revisionId: 'r1', terrariumId: 'other', label: 'temp', payloadJson: '{}', payloadHash: revisionHash('{}') });
  service.saveRevision({ kind: 'calibration', revisionId: 'c1', terrariumId: 'terra', label: 'temp', payloadJson: '{}', payloadHash: revisionHash('{}') });
  expect(() => service.validateDeferredBatch({ batch: validBatch, credentialId: 'active', nodeId: 'n1', signed })).toThrow(expect.objectContaining({ code: 'SENSOR_BATCH_REVISION_SCOPE' }));
  expect(service.open().prepare('SELECT COUNT(*) AS n FROM sensor_events').get().n).toBe(0);
});

test('deferred validation requires and binds every authenticated envelope field', () => {
  service.registerProducer({ producerId: 'p1', nodeId: 'n1', terrariumId: 'terra', label: 'temp', generationId: 'g1', fence: 1 }); saveRequiredRevisions();
  service.registerCredentialMetadata({ credentialId: 'active', nodeId: 'n1', state: 'active', allowedTerrariumIds: ['terra'] });
  const validBatch = batch([event(1)]); const signed = signedFor(validBatch);
  expect(() => service.validateDeferredBatch({ batch: validBatch, credentialId: 'active', nodeId: 'n1' })).toThrow(expect.objectContaining({ code: 'SENSOR_BATCH_UNAUTHORIZED' }));
  for (const [field, value] of [['batch_id', 'other'], ['node_id', 'other'], ['generation_id', 'other'], ['fence', '2']]) {
    expect(() => service.validateDeferredBatch({ batch: validBatch, credentialId: 'active', nodeId: 'n1', signed: { ...signed, [field]: value } })).toThrow(expect.objectContaining({ code: 'SENSOR_BATCH_UNAUTHORIZED' }));
  }
  expect(service.open().prepare('SELECT COUNT(*) AS n FROM sensor_events').get().n).toBe(0);
});

test('deferred validation detects an existing identity hash conflict without inserting', () => {
  service.registerProducer({ producerId: 'p1', nodeId: 'n1', terrariumId: 'terra', label: 'temp', generationId: 'g1', fence: 1 }); saveRequiredRevisions();
  acknowledgeRequiredRevisions();
  service.registerCredentialMetadata({ credentialId: 'active', nodeId: 'n1', state: 'active', allowedTerrariumIds: ['terra'] });
  const original = batch([event(1)]); service.ingest(original);
  expect(service.validateDeferredBatch({ batch: original, credentialId: 'active', nodeId: 'n1', signed: signedFor(original) })).toMatchObject({ deferred: true });
  const conflicting = batch([event(1, { raw_value: 9 })]);
  expect(() => service.validateDeferredBatch({ batch: conflicting, credentialId: 'active', nodeId: 'n1', signed: signedFor(conflicting) })).toThrow(expect.objectContaining({ code: 'SENSOR_BATCH_CONFLICT' }));
  expect(service.open().prepare('SELECT COUNT(*) AS n FROM sensor_events').get().n).toBe(1);
});

test('proof entropy and semantic defensive branches fail closed', () => {
  service.registerCredentialMetadata({ credentialId: 'active', nodeId: 'n1', state: 'active' });
  service.registerCredentialMetadata({ credentialId: 'pending', nodeId: 'n1' });
  const signed = { generation_id: 'proof', fence: '0', credential_id: 'active', node_id: 'n1', batch_id: 'defensive-proof' };
  const badEntropy = createSensorAuthorityService({ config, openStore: () => service.open(), hashPayload: hashSensorPayload, randomBytes: () => Buffer.alloc(1), now: () => clock });
  expect(() => badEntropy.proof({ signed, body: { mode: 'prepare', pending_credential_id: 'pending' } })).toThrow(expect.objectContaining({ code: 'SENSOR_PROOF_UNAVAILABLE' }));
  expect(() => service.proof({ signed: { ...signed, batch_id: 'bad id' }, body: { mode: 'prepare', pending_credential_id: 'pending' } })).toThrow(expect.objectContaining({ code: 'SENSOR_PROOF_INVALID' }));
  expect(() => service.authorizeCredential({ credentialId: 'active', nodeId: 'n1', route: 'batch', terrariumId: 4 })).toThrow(expect.objectContaining({ code: 'SENSOR_CREDENTIAL_INVALID' }));
  expect(() => service.resolveProofSigningCredential({ proofId: 'defensive-proof', nodeId: 'n1' })).toThrow(expect.objectContaining({ code: 'SENSOR_PROOF_SIGNER_UNAVAILABLE' }));
});

test('activation, revocation and abort report unavailable lifecycle records', () => {
  expect(() => service.activatePendingCredential({ pendingCredentialId: 'missing', nodeId: 'n1' })).toThrow(expect.objectContaining({ code: 'SENSOR_CREDENTIAL_ACTIVATION_UNAUTHORIZED' }));
  expect(() => service.revokeCredential({ credentialId: 'missing', nodeId: 'n1' })).toThrow(expect.objectContaining({ code: 'SENSOR_CREDENTIAL_NOT_FOUND' }));
  expect(() => service.abortPendingCredential({ credentialId: 'missing', nodeId: 'n1' })).toThrow(expect.objectContaining({ code: 'SENSOR_CREDENTIAL_ABORT_INVALID' }));
  service.registerCredentialMetadata({ credentialId: 'pending', nodeId: 'n1' });
  service.registerCredentialMetadata({ credentialId: 'active', nodeId: 'n1', state: 'active' });
  expect(() => service.activatePendingCredential({ pendingCredentialId: 'pending', nodeId: 'n1' })).toThrow(expect.objectContaining({ code: 'SENSOR_CREDENTIAL_ACTIVATION_UNAUTHORIZED' }));
  service.open().prepare("DELETE FROM sensor_node_credentials WHERE credential_id='active'").run();
  expect(() => service.activatePendingCredential({ pendingCredentialId: 'pending', nodeId: 'n1' })).toThrow(expect.objectContaining({ code: 'SENSOR_CREDENTIAL_ACTIVATION_UNAUTHORIZED' }));
});

test('credential lifecycle requires consumed proof and supports abort, activation, finalize and revoke', () => {
  service.registerCredentialMetadata({ credentialId: 'active', nodeId: 'n1', state: 'active' });
  service.registerCredentialMetadata({ credentialId: 'pending', nodeId: 'n1' });
  expect(() => service.activatePendingCredential({ pendingCredentialId: 'pending', nodeId: 'n1' })).toThrow(expect.objectContaining({ code: 'SENSOR_CREDENTIAL_ACTIVATION_UNAUTHORIZED' }));
  const signed = { generation_id: 'proof', fence: '0', credential_id: 'active', node_id: 'n1', batch_id: 'life-proof' };
  const prepared = service.proof({ signed, body: { mode: 'prepare', pending_credential_id: 'pending' } });
  service.proof({ signed: { ...signed, credential_id: 'pending' }, body: { mode: 'prove', proof_id: 'life-proof', challenge: prepared.challenge } });
  expect(service.activatePendingCredential({ pendingCredentialId: 'pending', nodeId: 'n1' })).toMatchObject({ state: 'active', previousCredentialId: 'active' });
  expect(service.finalizeCredential({ credentialId: 'active', nodeId: 'n1' })).toMatchObject({ state: 'revoked' });
  expect(() => service.authorizeCredential({ credentialId: 'active', nodeId: 'n1', route: 'batch' })).toThrow(expect.objectContaining({ code: 'SENSOR_CREDENTIAL_UNAUTHORIZED' }));
  service.registerCredentialMetadata({ credentialId: 'pending2', nodeId: 'n2' });
  expect(service.abortPendingCredential({ credentialId: 'pending2', nodeId: 'n2' })).toMatchObject({ aborted: true });
  expect(() => service.authorizeCredential({ credentialId: 'pending2', nodeId: 'n2', route: 'proof_prove' })).toThrow(expect.objectContaining({ code: 'SENSOR_CREDENTIAL_UNAUTHORIZED' }));
  expect(service.revokeCredential({ credentialId: 'pending', nodeId: 'n1' })).toMatchObject({ state: 'revoked' });
});

test('beginMaintenance supports optional recoveryMetadata stored atomically and rejects invalid metadata type', () => {
  const metadataString = JSON.stringify({ contract_version: 'test-v1', operation_id: 'op-meta' });
  const result = service.beginMaintenance({
    operationId: 'op-with-meta',
    owner: 'meta-owner',
    type: 'import',
    scope: 'all',
    recoveryMetadata: metadataString
  });
  expect(result).toEqual({ operationId: 'op-with-meta', phase: 'draining' });

  const stored = service.open().prepare('SELECT * FROM sensor_writer_coordinator WHERE singleton=1').get();
  expect(stored.operation_id).toBe('op-with-meta');
  expect(stored.owner).toBe('meta-owner');
  expect(stored.recovery_metadata).toBe(metadataString);

  expect(() => service.beginMaintenance({
    operationId: 'op-busy',
    owner: 'other',
    type: 'import',
    scope: 'all'
  })).toThrow(expect.objectContaining({ code: 'SENSOR_COORDINATOR_BUSY', retryable: true }));

  service.releaseMaintenance('op-with-meta');

  // Rejects non-string and non-null recoveryMetadata
  expect(() => service.beginMaintenance({
    operationId: 'op-bad-meta',
    owner: 'meta-owner',
    type: 'import',
    scope: 'all',
    recoveryMetadata: 12345
  })).toThrow(expect.objectContaining({ code: 'SENSOR_COORDINATOR_METADATA_INVALID' }));

  // Defaults to null when omitted
  const noMetaResult = service.beginMaintenance({
    operationId: 'op-no-meta',
    owner: 'meta-owner',
    type: 'import',
    scope: 'all'
  });
  expect(noMetaResult).toEqual({ operationId: 'op-no-meta', phase: 'draining' });
  const storedNoMeta = service.open().prepare('SELECT * FROM sensor_writer_coordinator WHERE singleton=1').get();
  expect(storedNoMeta.recovery_metadata).toBeNull();
  service.releaseMaintenance('op-no-meta');
});

test('beginMaintenance supports atomic start identity opt-in and validates non-negative safe clock', () => {
  clock = 5000;
  // Opt-in includeStartIdentity: true returns startedAtMs in same transactional result
  const optInResult = service.beginMaintenance({
    operationId: 'op-atomic-id',
    owner: 'atomic-owner',
    type: 'import',
    scope: 'all',
    includeStartIdentity: true
  });
  expect(optInResult).toEqual({
    operationId: 'op-atomic-id',
    phase: 'draining',
    startedAtMs: 5000
  });

  const stored = service.open().prepare('SELECT started_at_ms FROM sensor_writer_coordinator WHERE singleton=1').get();
  expect(stored.started_at_ms).toBe(5000);
  service.releaseMaintenance('op-atomic-id');

  // Opt-in with clock = 0 succeeds (non-negative safe integer including 0)
  clock = 0;
  const optInZeroResult = service.beginMaintenance({
    operationId: 'op-zero-id',
    owner: 'zero-owner',
    type: 'import',
    scope: 'all',
    includeStartIdentity: true
  });
  expect(optInZeroResult).toEqual({
    operationId: 'op-zero-id',
    phase: 'draining',
    startedAtMs: 0
  });
  const storedZero = service.open().prepare('SELECT started_at_ms FROM sensor_writer_coordinator WHERE singleton=1').get();
  expect(storedZero.started_at_ms).toBe(0);
  service.releaseMaintenance('op-zero-id');

  // Legacy default (includeStartIdentity omitted or false) with clock = 0 succeeds without startedAtMs
  clock = 0;
  const legacyZeroResult = service.beginMaintenance({
    operationId: 'op-legacy-zero',
    owner: 'legacy-owner',
    type: 'import',
    scope: 'all'
  });
  expect(legacyZeroResult).toEqual({
    operationId: 'op-legacy-zero',
    phase: 'draining'
  });
  expect(legacyZeroResult.startedAtMs).toBeUndefined();
  service.releaseMaintenance('op-legacy-zero');

  // Legacy default didn't gain new clock policy: negative timestamp still succeeds for legacy callers
  clock = -100;
  const legacyNegResult = service.beginMaintenance({
    operationId: 'op-legacy-neg',
    owner: 'legacy-owner',
    type: 'import',
    scope: 'all'
  });
  expect(legacyNegResult).toEqual({
    operationId: 'op-legacy-neg',
    phase: 'draining'
  });
  service.releaseMaintenance('op-legacy-neg');

  // Non-boolean truthy string does not trigger start identity opt-in
  clock = 2000;
  const stringOptResult = service.beginMaintenance({
    operationId: 'op-string-opt',
    owner: 'string-owner',
    type: 'import',
    scope: 'all',
    includeStartIdentity: 'true'
  });
  expect(stringOptResult).toEqual({
    operationId: 'op-string-opt',
    phase: 'draining'
  });
  expect(stringOptResult.startedAtMs).toBeUndefined();
  service.releaseMaintenance('op-string-opt');

  // Negative and invalid clock values fail closed before insert ONLY when includeStartIdentity: true
  for (const badClock of [-1, -100, NaN, Infinity, 1.5, '5000']) {
    clock = badClock;
    expect(() => service.beginMaintenance({
      operationId: 'op-bad-clock',
      owner: 'bad-clock-owner',
      type: 'import',
      scope: 'all',
      includeStartIdentity: true
    })).toThrow(expect.objectContaining({ code: 'SENSOR_COORDINATOR_CLOCK_INVALID' }));

    // Verifies no row was inserted
    expect(service.open().prepare('SELECT COUNT(*) count FROM sensor_writer_coordinator').get().count).toBe(0);
  }
});
