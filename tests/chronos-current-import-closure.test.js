'use strict';

const { execFileSync } = require('child_process');
const path = require('path');
const { validateBlobs, sha } = require('../lib/sensor-authority-integrity');
const canonical = require('../lib/sensor-assignment-canonical');
const stored = require('../lib/sensor-assignment-stored-canonical');

const reject = message => { throw new Error(message); };

// Query-boundary fixture: real canonical documents, with independently corruptible
// persisted projections. No predecessor schema or migration is needed to validate them.
function integrityFixture(kind = 'retained') {
  const operationId = '11111111-1111-4111-8111-111111111111';
  const revision = (id, payload) => ({ id, payload, sha256: sha(Buffer.from(payload)) });
  const pointer = {
    terrarium_id: 'terra', label: 'temp', producer_id: 'producer', generation_id: 'generation', fence: 1,
    config_revision: revision('config', '{"channel":0,"terrarium":"terra","label":"temp"}'),
    calibration_revision: revision('calibration', '{"temp_offset_c":0,"humidity_offset_pct":0}')
  };
  const old = kind === 'added' ? null : pointer;
  const next = kind === 'removed' ? null : kind === 'replaced' ? { ...pointer, generation_id: 'replacement', fence: 2 } : pointer;
  const desired = stored.canonicalStoredNodeMap('node', next ? [next] : []);
  const setValue = { intent: 'save', retained: [], replaced: [], added: [], removed: [] };
  setValue[kind].push({ terrarium_id: 'terra', label: 'temp', old, new: next });
  const set = stored.canonicalStoredOperationSet(setValue);
  const request = canonical.canonicalRequest({ operation_id: operationId, node_id: 'node', base_version: 'a'.repeat(64), intent: 'save', history_policy: 'preserve', probes: [], reset_scopes: [], confirm_remove_all: true });
  const auth = stored.canonicalStoredAuthorization({
    contract_version: 'bw07-config-activation-v1', operation_id: operationId, node_id: 'node', intent: 'save',
    request_sha256: request.sha256, operation_set_sha256: set.sha256,
    old_set: old ? [old] : [], new_set: next ? [next] : [], expires_at: Number.MAX_SAFE_INTEGER
  });
  const grant = stored.canonicalStoredGrant({
    contract_version: 'bw07-config-fence-grant-v1', operation_id: operationId, node_id: 'node',
    authorization_sha256: auth.sha256, operation_set_sha256: set.sha256,
    old_set: old ? [old] : [], new_set: next ? [next] : [], granted_at_ms: 2, expires_at: Number.MAX_SAFE_INTEGER
  });
  const receipt = stored.canonicalStoredReceipt({
    contract_version: 'bw07-config-transition-receipt-v1', operation_id: operationId,
    request_sha256: request.sha256, operation_set_sha256: set.sha256, authorization_sha256: auth.sha256, grant_sha256: grant.sha256,
    retained: kind === 'retained' ? [pointer] : [], new: next && kind !== 'retained' ? [next] : [], old_seals: [], local_committed_at: 3
  });
  const row = {
    operation_id: operationId, node_id: 'node', node_version: desired.sha256, map_blob: desired.bytes, map_hash: desired.sha256,
    desired_blob: desired.bytes, desired_hash: desired.sha256, operation_set_blob: set.bytes, operation_set_hash: set.sha256,
    request_blob: request.bytes, request_hash: request.sha256, base_version: 'a'.repeat(64), intent: 'save', history_policy: 'preserve', confirm_remove_all: 1,
    transition_operation_id: operationId, phase: 'requested', requested_at_ms: 1, state_changed_at_ms: 1, blocked_code: null,
    authorization_blob: auth.bytes, authorization_hash: auth.sha256, grant_blob: grant.bytes, grant_hash: grant.sha256,
    receipt_blob: receipt.bytes, receipt_hash: receipt.sha256
  };
  const entry = { kind, ordinal: 0, terrarium: 'terra', label: 'temp' };
  for (const [prefix, value] of [['old', old], ['new', next]]) {
    for (const field of ['producer_id', 'generation_id', 'fence']) entry[`${prefix}_${field}`] = value ? value[field] : null;
    for (const type of ['config', 'calibration']) {
      entry[`${prefix}_${type}_revision_id`] = value ? value[`${type}_revision`].id : null;
      entry[`${prefix}_${type}_hash`] = value ? value[`${type}_revision`].sha256 : null;
    }
  }
  const state = { row, entry, events: [{ event_type: 'requested', to_phase: 'requested', occurred_at_ms: 1 }], watermarks: [], override: () => undefined };
  const db = { prepare(sql) {
    const custom = state.override(sql);
    const rows = custom !== undefined ? custom :
      sql.includes('sensor_config_revisions') || sql.includes('sensor_calibration_revisions') ? [{ payload_json: pointer.config_revision.payload, payload_hash: pointer.config_revision.sha256 }] :
        sql.includes('sensor_assignment_entries') ? [entry] :
          sql.includes('sensor_assignment_state_events') ? state.events :
            sql.includes('sensor_assignment_closing_watermarks') ? state.watermarks :
              sql.includes('sensor_assignment_request_probes') || sql.includes('sensor_assignment_request_resets') || sql.includes('sensor_assignment_publications') ? [] : [row];
    return { all: () => rows, get: () => {
      const value = sql.includes('sensor_config_revisions') ? pointer.config_revision : pointer.calibration_revision;
      return { revision_id: value.id, payload_json: value.payload, payload_hash: value.sha256 };
    } };
  } };
  return { db, state, pointer };
}

describe('version-neutral current assignment integrity', () => {
  test.each(['retained', 'added', 'removed', 'replaced'])('accepts canonical %s projections', kind => {
    const { db } = integrityFixture(kind);
    expect(() => validateBlobs(db, reject)).not.toThrow();
  });

  test.each([
    ['payload hash', sql => sql.startsWith('SELECT payload_json'), [{ payload_json: '{}', payload_hash: 'bad' }]],
    ['BLOB hash', sql => sql.startsWith('SELECT map_blob,map_hash'), [{ map_blob: 'not a blob' }]],
    ['BLOB hash', sql => sql.startsWith('SELECT map_blob,map_hash'), [{ map_blob: Buffer.from('{}'), map_hash: 'bad' }]],
    ['not valid JSON', sql => sql.startsWith('SELECT node_id,map_blob'), [{ map_blob: Buffer.from('{') }]],
    ['not canonical', sql => sql.startsWith('SELECT node_id,map_blob'), [{ map_blob: Buffer.from('{}') }]],
    ['bytes are not canonical', sql => sql.startsWith('SELECT node_id,map_blob'), [{ map_blob: Buffer.from('{ "node_id":"node","probes":[]}') }]],
    ['version mismatch', sql => sql.startsWith('SELECT node_id,map_blob'), [{ map_blob: stored.canonicalStoredNodeMap('node', []).bytes, node_version: 'bad' }]],
    ['must have one LF', sql => sql.startsWith('SELECT authorization_blob,grant_blob'), [{ authorization_blob: Buffer.alloc(0) }]],
    ['must have one LF', sql => sql.startsWith('SELECT authorization_blob,grant_blob'), [{ authorization_blob: Buffer.from('{}') }]],
    ['not valid JSON', sql => sql.startsWith('SELECT authorization_blob,grant_blob'), [{ authorization_blob: Buffer.from('{\n') }]],
    ['not canonical', sql => sql.startsWith('SELECT authorization_blob,grant_blob'), [{ authorization_blob: Buffer.from('{}\n') }]]
  ])('rejects %s at the document boundary', (error, matches, rows) => {
    const { db, state } = integrityFixture();
    state.override = sql => matches(sql) ? rows : undefined;
    expect(() => validateBlobs(db, reject)).toThrow(error);
  });

  test('rejects noncanonical artifact bytes even with a valid canonical value', () => {
    const { db, state } = integrityFixture();
    state.override = sql => sql.startsWith('SELECT authorization_blob,grant_blob') ? [{ authorization_blob: Buffer.from(` ${state.row.authorization_blob}`) }] : undefined;
    expect(() => validateBlobs(db, reject)).toThrow('bytes are not canonical');
  });

  test.each(['node_id', 'operation_id', 'base_version', 'intent', 'history_policy', 'confirm_remove_all'])('checks request relational field %s', field => {
    const { db, state } = integrityFixture();
    state.override = sql => sql.startsWith('SELECT operation_id,node_id,base_version') ? [{ ...state.row, [field]: field === 'confirm_remove_all' ? 0 : 'mismatch' }] : undefined;
    expect(() => validateBlobs(db, reject)).toThrow('Assignment request relational mismatch');
  });

  test.each(['probes', 'resets'])('checks request relational %s', table => {
    const { db, state } = integrityFixture();
    state.override = sql => sql.includes(`FROM sensor_assignment_request_${table}`) ? [{ unexpected: true }] : undefined;
    expect(() => validateBlobs(db, reject)).toThrow('Assignment request relational mismatch');
  });

  test.each(['empty', 'first', 'phase', 'time', 'phase-time', 'blocked'])('checks state projection: %s', mutation => {
    const { db, state } = integrityFixture();
    if (mutation === 'empty') state.events = [];
    if (mutation === 'first') state.events[0].event_type = 'wrong';
    if (mutation === 'phase') state.events[0].to_phase = 'wrong';
    if (mutation === 'time') state.events[0].occurred_at_ms = 2;
    if (mutation === 'phase-time' || mutation === 'blocked') state.row.requested_at_ms = 2;
    if (mutation === 'blocked') state.row.blocked_code = 'blocked';
    if (mutation === 'blocked') expect(() => validateBlobs(db, reject)).not.toThrow();
    else expect(() => validateBlobs(db, reject)).toThrow('state projection is inconsistent');
  });

  test.each(['operation', 'artifact', 'receipt', 'committed-seals', 'present-seals'])('checks %s relational integrity', mutation => {
    const { db, state } = integrityFixture();
    if (mutation === 'operation') state.row.transition_operation_id = 'wrong';
    if (mutation === 'artifact') state.override = sql => sql.startsWith('SELECT a.operation_id') ? [{ ...state.row, authorization_hash: 'wrong' }] : undefined;
    if (mutation === 'receipt') state.override = sql => sql.startsWith('SELECT r.operation_id') ? [{ ...state.row, request_hash: 'wrong' }] : undefined;
    if (mutation === 'committed-seals') state.override = sql => sql.startsWith('SELECT r.operation_id') ? [{ ...state.row, phase: 'committed' }] : undefined;
    if (mutation.endsWith('seals')) state.watermarks = [{ final_sequence: 42 }];
    expect(() => validateBlobs(db, reject)).toThrow(/relational/);
  });

  test('accepts matching committed receipt seals', () => {
    const { db, state } = integrityFixture();
    state.override = sql => sql.startsWith('SELECT r.operation_id') ? [{ ...state.row, phase: 'committed' }] : undefined;
    expect(() => validateBlobs(db, reject)).not.toThrow();
  });
});

test('fresh current schema and store import closure excludes predecessor schemas and offline recovery', () => {
  const loaded = JSON.parse(execFileSync(process.execPath, ['-e', `
    const schema = require('./lib/sensor-authority-schema-v10');
    const store = require('./lib/sensor-authority-store-v10');
    if ('migrateV9ToV10' in schema || 'migrateSensorAuthorityStoreV9ToV10' in store) {
      throw new Error('Current API exposes offline migration');
    }
    console.log(JSON.stringify(Object.keys(require.cache)));
  `], { cwd: path.resolve(__dirname, '..'), encoding: 'utf8' }));
  expect(loaded.some(file => /sensor-authority-integrity\.js$/.test(file))).toBe(true);
  expect(loaded.filter(file => /sensor-authority-schema(?:-v[89])?\.js$|sensor-authority-v10-offline-migration\.js$/.test(file))).toEqual([]);
});
