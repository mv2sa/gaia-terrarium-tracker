'use strict';

const canonical = require('./sensor-assignment-canonical');
const { validateBlobs, expectedV8Objects } = require('./sensor-authority-schema-v8');
const { V9_OBJECTS, validateV9 } = require('./sensor-authority-schema-v9');
const { rowsEvidence } = require('./sqlite-typed-evidence');
const {
  sha256,
  canonicalBytes,
  normalizeSeriesId,
  canonicalLogicalAssignment,
  canonicalLogicalReassignment,
  canonicalLogicalMoveDestination
} = require('./sensor-logical-series-canonical');

const SAFE = Number.MAX_SAFE_INTEGER;
const TIME = name => `INTEGER NOT NULL CHECK(typeof(${name})='integer' AND ${name} BETWEEN 0 AND ${SAFE})`;
const HEX = name => `CHECK(length(${name})=64 AND ${name} NOT GLOB '*[^0-9a-f]*')`;

const V10_OBJECTS = {
  sensor_logical_series: `CREATE TABLE sensor_logical_series (series_id TEXT PRIMARY KEY,terrarium_id TEXT NOT NULL,recorded_label TEXT NOT NULL,name TEXT NOT NULL,purpose TEXT NOT NULL,name_version INTEGER NOT NULL CHECK(typeof(name_version)='integer' AND name_version BETWEEN 1 AND ${SAFE}),status TEXT NOT NULL CHECK(status IN ('active','staged','retired','detached')),created_at_ms ${TIME('created_at_ms')},updated_at_ms ${TIME('updated_at_ms')}, purpose_version INTEGER NOT NULL DEFAULT 1 CHECK(typeof(purpose_version)='integer' AND purpose_version BETWEEN 1 AND ${SAFE}))`,
  sensor_logical_purpose_requests: `CREATE TABLE sensor_logical_purpose_requests (operation_id TEXT PRIMARY KEY,series_id TEXT NOT NULL,base_purpose_version INTEGER NOT NULL CHECK(typeof(base_purpose_version)='integer' AND base_purpose_version BETWEEN 1 AND ${SAFE}),purpose TEXT NOT NULL,request_blob BLOB NOT NULL CHECK(typeof(request_blob)='blob' AND length(request_blob) BETWEEN 1 AND 16384),request_sha256 TEXT NOT NULL ${HEX('request_sha256')},result TEXT NOT NULL CHECK(result IN ('updated','no_change')),purpose_version INTEGER NOT NULL CHECK(typeof(purpose_version)='integer' AND purpose_version BETWEEN 1 AND ${SAFE}),created_at_ms ${TIME('created_at_ms')},FOREIGN KEY(series_id) REFERENCES sensor_logical_series(series_id),UNIQUE(operation_id, series_id, request_sha256, purpose, purpose_version),CHECK((result='updated' AND purpose_version=base_purpose_version+1) OR (result='no_change' AND purpose_version=base_purpose_version)))`,
  sensor_logical_purpose_events: `CREATE TABLE sensor_logical_purpose_events (event_id TEXT PRIMARY KEY,operation_id TEXT NOT NULL UNIQUE,series_id TEXT NOT NULL,prior_purpose TEXT NOT NULL,new_purpose TEXT NOT NULL,prior_version INTEGER NOT NULL CHECK(typeof(prior_version)='integer' AND prior_version BETWEEN 1 AND ${SAFE}),new_version INTEGER NOT NULL CHECK(typeof(new_version)='integer' AND new_version BETWEEN 1 AND ${SAFE}),request_sha256 TEXT NOT NULL ${HEX('request_sha256')},created_at_ms ${TIME('created_at_ms')},entry_sha256 TEXT NOT NULL ${HEX('entry_sha256')},FOREIGN KEY(series_id) REFERENCES sensor_logical_series(series_id),FOREIGN KEY(operation_id, series_id, request_sha256, new_purpose, new_version) REFERENCES sensor_logical_purpose_requests(operation_id, series_id, request_sha256, purpose, purpose_version),UNIQUE(series_id, prior_version),UNIQUE(series_id, new_version),CHECK(new_version=prior_version+1 AND new_purpose<>prior_purpose))`,
  sensor_logical_import_applications: `CREATE TABLE sensor_logical_import_applications (document_sha256 TEXT PRIMARY KEY ${HEX('document_sha256')},operation_id TEXT NOT NULL UNIQUE,archive_version INTEGER NOT NULL CHECK(typeof(archive_version)='integer' AND archive_version IN (1, 2)),result_blob BLOB NOT NULL CHECK(typeof(result_blob)='blob' AND length(result_blob) BETWEEN 1 AND 16384),result_hash TEXT NOT NULL ${HEX('result_hash')},applied_at_ms ${TIME('applied_at_ms')})`,
  sensor_logical_series_immutable_fields: `CREATE TRIGGER sensor_logical_series_immutable_fields BEFORE UPDATE ON sensor_logical_series WHEN NEW.series_id IS NOT OLD.series_id OR NEW.terrarium_id IS NOT OLD.terrarium_id OR NEW.recorded_label IS NOT OLD.recorded_label OR NEW.created_at_ms IS NOT OLD.created_at_ms OR ((NEW.purpose IS NOT OLD.purpose OR NEW.purpose_version IS NOT OLD.purpose_version) AND (OLD.status='staged' OR NEW.purpose IS OLD.purpose OR NEW.purpose_version IS NOT (OLD.purpose_version+1) OR NEW.name IS NOT OLD.name OR NEW.name_version IS NOT OLD.name_version OR NEW.status IS NOT OLD.status OR NEW.updated_at_ms<OLD.updated_at_ms OR NOT EXISTS(SELECT 1 FROM sensor_logical_purpose_events e WHERE e.series_id=NEW.series_id AND e.prior_purpose=OLD.purpose AND e.new_purpose=NEW.purpose AND e.prior_version=OLD.purpose_version AND e.new_version=NEW.purpose_version AND e.created_at_ms=NEW.updated_at_ms))) BEGIN SELECT RAISE(ABORT,'sensor logical series scope and purpose are immutable'); END`,
  sensor_logical_purpose_requests_insert_guard: "CREATE TRIGGER sensor_logical_purpose_requests_insert_guard BEFORE INSERT ON sensor_logical_purpose_requests WHEN NOT EXISTS(SELECT 1 FROM sensor_logical_series s WHERE s.series_id=NEW.series_id AND s.status<>'staged' AND s.purpose_version=NEW.base_purpose_version AND ((NEW.result='no_change' AND NEW.purpose=s.purpose AND NEW.purpose_version=s.purpose_version) OR (NEW.result='updated' AND NEW.purpose<>s.purpose AND NEW.purpose_version=s.purpose_version+1))) BEGIN SELECT RAISE(ABORT,'invalid purpose request'); END",
  sensor_logical_purpose_requests_no_update: "CREATE TRIGGER sensor_logical_purpose_requests_no_update BEFORE UPDATE ON sensor_logical_purpose_requests BEGIN SELECT RAISE(ABORT,'sensor logical purpose requests are immutable'); END",
  sensor_logical_purpose_requests_no_delete: "CREATE TRIGGER sensor_logical_purpose_requests_no_delete BEFORE DELETE ON sensor_logical_purpose_requests BEGIN SELECT RAISE(ABORT,'sensor logical purpose requests are immutable'); END",
  sensor_logical_purpose_events_insert_guard: "CREATE TRIGGER sensor_logical_purpose_events_insert_guard BEFORE INSERT ON sensor_logical_purpose_events WHEN NOT EXISTS(SELECT 1 FROM sensor_logical_series s JOIN sensor_logical_purpose_requests r ON r.operation_id=NEW.operation_id AND r.series_id=NEW.series_id AND r.result='updated' AND r.request_sha256=NEW.request_sha256 AND r.base_purpose_version=NEW.prior_version AND r.purpose_version=NEW.new_version AND r.purpose=NEW.new_purpose AND r.created_at_ms=NEW.created_at_ms WHERE s.series_id=NEW.series_id AND s.status<>'staged' AND s.purpose_version=NEW.prior_version AND s.purpose=NEW.prior_purpose AND NEW.new_version=s.purpose_version+1 AND NEW.new_purpose<>s.purpose) BEGIN SELECT RAISE(ABORT,'invalid purpose event'); END",
  sensor_logical_purpose_events_no_update: "CREATE TRIGGER sensor_logical_purpose_events_no_update BEFORE UPDATE ON sensor_logical_purpose_events BEGIN SELECT RAISE(ABORT,'sensor logical purpose events are immutable'); END",
  sensor_logical_purpose_events_no_delete: "CREATE TRIGGER sensor_logical_purpose_events_no_delete BEFORE DELETE ON sensor_logical_purpose_events BEGIN SELECT RAISE(ABORT,'sensor logical purpose events are immutable'); END",
  sensor_logical_import_applications_no_update: "CREATE TRIGGER sensor_logical_import_applications_no_update BEFORE UPDATE ON sensor_logical_import_applications BEGIN SELECT RAISE(ABORT,'sensor logical import applications are immutable'); END",
  sensor_logical_import_applications_no_delete: "CREATE TRIGGER sensor_logical_import_applications_no_delete BEFORE DELETE ON sensor_logical_import_applications BEGIN SELECT RAISE(ABORT,'sensor logical import applications are immutable'); END"
};
Object.freeze(V10_OBJECTS);

function normalizeSql(sql) { return sql.replace(/\s+/g, ' ').trim(); }
function actualObjects(db) { return db.prepare("SELECT name,sql,type FROM sqlite_master WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite@_%' ESCAPE '@'").all(); }

function expectedV9Objects() {
  const expected = expectedV8Objects();
  for (const [name, sql] of Object.entries(V9_OBJECTS)) {
    expected.set(name, normalizeSql(sql));
  }
  return expected;
}

function expectedV10Objects() {
  const expected = expectedV9Objects();
  for (const [name, sql] of Object.entries(V10_OBJECTS)) {
    expected.set(name, normalizeSql(sql));
  }
  return expected;
}

function createV10Objects(db) {
  for (const [name, sql] of Object.entries(V10_OBJECTS)) {
    if (name !== 'sensor_logical_series') {
      db.exec(sql);
    }
  }
}

function trimAscii(value) {
  return value.replace(/^[\x09\x0a\x0d\x20]+|[\x09\x0a\x0d\x20]+$/g, '');
}

function fail(message, code = 'SENSOR_LOGICAL_SERIES_INVALID') {
  throw Object.assign(new Error(message), { code });
}

function normalizePurpose(value, { requireVisible = false } = {}) {
  if (typeof value !== 'string') fail('purpose must be a string.');
  if (value !== trimAscii(value)) fail('purpose must be trimmed without leading or trailing whitespace.');
  let count = 0;
  for (let i = 0; i < value.length; i += 1) {
    const c = value.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff) {
      if (i + 1 >= value.length || value.charCodeAt(i + 1) < 0xdc00 || value.charCodeAt(i + 1) > 0xdfff) {
        fail('purpose contains an unpaired surrogate.');
      }
      i += 1;
    } else if (c >= 0xdc00 && c <= 0xdfff) {
      fail('purpose contains an unpaired surrogate.');
    } else if (c < 0x20 || c === 0x7f || (c >= 0x80 && c <= 0x9f)) {
      fail('purpose contains a forbidden control.');
    }
    count += 1;
  }
  if (!count || count > 64) fail('purpose must contain 1-64 Unicode scalar values.');
  if (requireVisible && !/\S/u.test(value)) fail('purpose must contain a non-whitespace Unicode scalar value.');
  return value;
}

function canonicalPurposeRequest(input, { allowWhitespaceOnly = false } = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) fail('Invalid purpose request input.');
  const keys = Object.keys(input);
  const expectedKeys = ['contract_version', 'operation_id', 'series_id', 'base_purpose_version', 'purpose'];
  if (keys.length !== expectedKeys.length || expectedKeys.some(k => !Object.hasOwn(input, k))) {
    fail('purpose_request has unexpected keys.');
  }
  if (input.contract_version !== 'sensor-logical-purpose-update-v1') fail('Invalid contract version.');
  const operationId = canonical.normalizeUuid(input.operation_id);
  const seriesId = normalizeSeriesId(input.series_id);
  if (!Number.isSafeInteger(input.base_purpose_version) || Object.is(input.base_purpose_version, -0) || input.base_purpose_version < 1) {
    fail('base_purpose_version must be a safe integer >= 1.');
  }
  const purpose = normalizePurpose(input.purpose, { requireVisible: !allowWhitespaceOnly });
  const value = {
    contract_version: 'sensor-logical-purpose-update-v1',
    operation_id: operationId,
    series_id: seriesId,
    base_purpose_version: input.base_purpose_version,
    purpose
  };
  const raw = canonicalBytes(value);
  return { value, bytes: raw, sha256: sha256(raw) };
}

const MAX_SERIES_IMPORT_COUNT = 4096;
const MAX_LEDGER_IMPORT_COUNT = 16384;

function canonicalImportApplicationResult(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) fail('Invalid import application result input.');
  const keys = Object.keys(input);
  const expectedKeys = [
    'contract_version',
    'operation_id',
    'document_sha256',
    'archive_version',
    'result',
    'series_added',
    'name_events_added',
    'rename_requests_added',
    'purpose_events_added',
    'purpose_requests_added',
    'reservations_added',
    'memberships_added',
    'detached_memberships',
    'applied_at_ms'
  ];
  if (keys.length !== expectedKeys.length || expectedKeys.some(k => !Object.hasOwn(input, k))) {
    fail('import_application_result has unexpected keys.');
  }
  if (input.contract_version !== 'sensor-logical-series-import-application-v1') {
    fail('Invalid contract version.');
  }
  if (typeof input.operation_id !== 'string' || input.operation_id !== input.operation_id.toLowerCase()) {
    fail('operation_id must be a lowercase UUIDv4.');
  }
  const operationId = canonical.normalizeUuid(input.operation_id);
  if (typeof input.document_sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(input.document_sha256)) {
    fail('document_sha256 must be a lowercase 64-character hex string.');
  }
  const documentSha256 = input.document_sha256;
  if (!Number.isSafeInteger(input.archive_version) || Object.is(input.archive_version, -0) || (input.archive_version !== 1 && input.archive_version !== 2)) {
    fail('archive_version must be 1 or 2.');
  }
  const archiveVersion = input.archive_version;
  if (input.result !== 'applied' && input.result !== 'no_change') {
    fail('result must be applied or no_change.');
  }
  const result = input.result;

  function validateCount(name, value, max) {
    if (!Number.isSafeInteger(value) || Object.is(value, -0) || value < 0 || value > max) {
      fail(`${name} must be a safe integer between 0 and ${max}.`);
    }
    return value;
  }

  const seriesAdded = validateCount('series_added', input.series_added, MAX_SERIES_IMPORT_COUNT);
  const nameEventsAdded = validateCount('name_events_added', input.name_events_added, MAX_LEDGER_IMPORT_COUNT);
  const renameRequestsAdded = validateCount('rename_requests_added', input.rename_requests_added, MAX_LEDGER_IMPORT_COUNT);
  const purposeEventsAdded = validateCount('purpose_events_added', input.purpose_events_added, MAX_LEDGER_IMPORT_COUNT);
  const purposeRequestsAdded = validateCount('purpose_requests_added', input.purpose_requests_added, MAX_LEDGER_IMPORT_COUNT);
  const reservationsAdded = validateCount('reservations_added', input.reservations_added, MAX_LEDGER_IMPORT_COUNT);
  const membershipsAdded = validateCount('memberships_added', input.memberships_added, MAX_LEDGER_IMPORT_COUNT);
  const detachedMemberships = validateCount('detached_memberships', input.detached_memberships, MAX_LEDGER_IMPORT_COUNT);

  if (detachedMemberships > membershipsAdded) {
    fail('detached_memberships cannot exceed memberships_added.');
  }

  if (archiveVersion === 1) {
    if (purposeEventsAdded !== 0 || purposeRequestsAdded !== 0) {
      fail('archive_version 1 cannot add purpose events or purpose requests.');
    }
  }

  if (result === 'no_change') {
    if (
      seriesAdded !== 0 ||
      nameEventsAdded !== 0 ||
      renameRequestsAdded !== 0 ||
      purposeEventsAdded !== 0 ||
      purposeRequestsAdded !== 0 ||
      reservationsAdded !== 0 ||
      membershipsAdded !== 0 ||
      detachedMemberships !== 0
    ) {
      fail('no_change result requires all added counts to be 0.');
    }
  }

  if (!Number.isSafeInteger(input.applied_at_ms) || Object.is(input.applied_at_ms, -0) || input.applied_at_ms < 0) {
    fail('applied_at_ms must be a safe integer >= 0.');
  }
  const appliedAtMs = input.applied_at_ms;

  const value = {
    contract_version: 'sensor-logical-series-import-application-v1',
    operation_id: operationId,
    document_sha256: documentSha256,
    archive_version: archiveVersion,
    result,
    series_added: seriesAdded,
    name_events_added: nameEventsAdded,
    rename_requests_added: renameRequestsAdded,
    purpose_events_added: purposeEventsAdded,
    purpose_requests_added: purposeRequestsAdded,
    reservations_added: reservationsAdded,
    memberships_added: membershipsAdded,
    detached_memberships: detachedMemberships,
    applied_at_ms: appliedAtMs
  };
  const raw = canonicalBytes(value);
  return { value, bytes: raw, sha256: sha256(raw) };
}

function tableEvidence(db, name) {
  const statement = db.prepare(`SELECT * FROM ${name} ORDER BY rowid`).safeIntegers(true);
  return rowsEvidence(statement.iterate());
}

function seriesV9Evidence(db) {
  const statement = db.prepare('SELECT series_id, terrarium_id, recorded_label, name, purpose, name_version, status, created_at_ms, updated_at_ms FROM sensor_logical_series ORDER BY rowid').safeIntegers(true);
  return rowsEvidence(statement.iterate());
}

function snapshotV9Rows(db) {
  const names = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map(row => row.name);
  const values = new Map();
  for (const name of names) {
    if (name === 'sensor_logical_series') {
      values.set(name, seriesV9Evidence(db));
    } else {
      values.set(name, tableEvidence(db, name));
    }
  }
  return values;
}

function assertV9RowsUnchanged(db, before, reject) {
  for (const [name, expected] of before) {
    const actual = name === 'sensor_logical_series' ? seriesV9Evidence(db) : tableEvidence(db, name);
    if (actual.count !== expected.count || actual.root !== expected.root) {
      reject(`V9 table changed during V10 migration: ${name}.`);
    }
  }
}

function validateV10Schema(db, reject) {
  if (db.pragma('user_version', { simple: true }) !== 10) reject('Sensor authority schema is not V10.');
  const expected = expectedV10Objects();
  const actual = actualObjects(db);
  for (const row of actual) {
    if (!expected.has(row.name)) reject(`Unexpected V10 object: ${row.name}.`);
    if (normalizeSql(row.sql) !== expected.get(row.name)) reject(`Invalid V10 object: ${row.name}.`);
  }
  for (const name of expected.keys()) {
    if (!actual.some(row => row.name === name)) reject(`Missing V10 object: ${name}.`);
  }
  validateBlobs(db, reject);
}

function validateV10Intents(db, reject) {
  const intents = db.prepare('SELECT operation_id, contract_version, intent_blob, intent_hash, series_id, created_at_ms FROM sensor_logical_intents').all();
  for (const row of intents) {
    if (!Buffer.isBuffer(row.intent_blob) || sha256(row.intent_blob) !== row.intent_hash) reject('Invalid sensor_logical_intents BLOB hash.');
    const req = db.prepare('SELECT operation_id FROM sensor_assignment_requests WHERE operation_id=?').get(row.operation_id);
    if (!req) reject(`Intent references missing request: ${row.operation_id}.`);
    let decoded;
    try { decoded = JSON.parse(row.intent_blob.toString('utf8')); }
    catch (_) { reject('Intent blob is not valid JSON.'); }
    let canonicalDoc;
    try {
      const parsers = {
        'sensor-logical-assignment-v1': canonicalLogicalAssignment,
        'sensor-logical-reassignment-v1': canonicalLogicalReassignment,
        'sensor-logical-move-destination-v1': canonicalLogicalMoveDestination
      };
      const parse = parsers[row.contract_version];
      /* istanbul ignore next -- contract_version is CHECK-constrained to the three known values, so a missing parser is unreachable through SQL */
      if (!parse) reject(`Unknown intent contract_version: ${row.contract_version}.`);
      canonicalDoc = parse(decoded, { allowWhitespaceOnly: true });
    } catch (_) {
      reject('Intent blob is not canonical.');
    }
    /* istanbul ignore next -- sha256 equality follows from byte equality */
    if (!canonicalDoc.bytes.equals(row.intent_blob) || canonicalDoc.sha256 !== row.intent_hash) reject('Intent blob bytes mismatch canonical format.');
    if (canonicalDoc.value.series_id !== row.series_id) reject('Intent series_id mismatch.');
  }
}

function validateV10Series(db, reject) {
  const seriesRows = db.prepare('SELECT series_id, terrarium_id, recorded_label, name, purpose, name_version, status, created_at_ms, updated_at_ms, purpose_version FROM sensor_logical_series').all();
  const seriesMap = new Map();
  for (const s of seriesRows) {
    if (s.name.toLowerCase() === 'heater') reject(`Series ${s.series_id} has forbidden name 'heater'.`);
    if (s.updated_at_ms < s.created_at_ms) reject(`Series ${s.series_id} updated_at_ms is before created_at_ms.`);
    /* istanbul ignore next -- name_version is CHECK-constrained to >= 1 */
    if (s.name_version < 1) reject(`Series ${s.series_id} name_version is invalid.`);
    /* istanbul ignore next -- purpose_version is CHECK-constrained to >= 1 */
    if (s.purpose_version < 1) reject(`Series ${s.series_id} purpose_version is invalid.`);
    try {
      normalizePurpose(s.purpose);
    } catch (_) {
      reject(`Series ${s.series_id} has invalid purpose text.`);
    }
    seriesMap.set(s.series_id, s);

    const activeGens = db.prepare(`
      SELECT COUNT(*) as count FROM sensor_logical_memberships m
      JOIN sensor_generations g ON g.producer_id=m.producer_id
      WHERE m.series_id=? AND g.state='active' AND g.purpose='capture'
    `).get(s.series_id).count;

    if (s.status === 'active' && activeGens === 0) {
      reject(`Active series ${s.series_id} has no active capture generations.`);
    }
    if (s.status !== 'active' && activeGens > 0) {
      reject(`Series ${s.series_id} with active capture generations has status ${s.status}.`);
    }
    if (s.status === 'staged') {
      const opId = s.series_id.replace(/^series-/, '');
      const op = db.prepare("SELECT phase FROM sensor_assignment_operations WHERE operation_id=? AND phase IN ('requested','published','acknowledged','switched')").get(opId);
      if (!op) reject(`Staged series ${s.series_id} has no unresolved operation.`);
      if (s.purpose_version !== 1) reject(`Staged series ${s.series_id} must remain at purpose_version 1.`);
    }
  }
  return { seriesRows, seriesMap };
}

function validateV10NameReservations(db, seriesRows, seriesMap, reject) {
  const reservations = db.prepare('SELECT terrarium_id, name, series_id, reserved_at_ms FROM sensor_logical_name_reservations').all();
  for (const r of reservations) {
    if (r.name.toLowerCase() === 'heater') reject(`Reservation has forbidden name 'heater': ${r.name}.`);
    const series = seriesMap.get(r.series_id);
    if (!series) reject(`Reservation references missing series: ${r.series_id}.`);
    if (series.terrarium_id !== r.terrarium_id) reject(`Reservation terrarium ${r.terrarium_id} does not match series terrarium ${series.terrarium_id}.`);
  }
  for (const s of seriesRows) {
    const res = db.prepare('SELECT series_id FROM sensor_logical_name_reservations WHERE terrarium_id=? AND name=?').get(s.terrarium_id, s.name);
    if (!res || res.series_id !== s.series_id) reject(`Series ${s.series_id} current name '${s.name}' is not reserved.`);
  }
}

function validateV10NameEventsAndRenames(db, seriesMap, reject) {
  const nameEvents = db.prepare('SELECT event_id, operation_id, series_id, prior_name, new_name, prior_version, new_version, request_sha256, created_at_ms, entry_sha256 FROM sensor_logical_name_events ORDER BY series_id, new_version, event_id').all();
  const eventsBySeries = new Map();
  for (const e of nameEvents) {
    const payload = {
      event_id: e.event_id,
      operation_id: e.operation_id,
      series_id: e.series_id,
      prior_name: e.prior_name,
      new_name: e.new_name,
      prior_version: e.prior_version,
      new_version: e.new_version,
      request_sha256: e.request_sha256,
      created_at_ms: e.created_at_ms
    };
    const expectedHash = sha256(canonicalBytes(payload));
    if (e.entry_sha256 !== expectedHash) reject(`Name event ${e.event_id} entry_sha256 mismatch.`);
    const series = seriesMap.get(e.series_id);
    if (!series) reject(`Name event ${e.event_id} references missing series: ${e.series_id}.`);
    if (e.new_version !== e.prior_version + 1) reject(`Name event ${e.event_id} non-consecutive version.`);

    if (!eventsBySeries.has(e.series_id)) eventsBySeries.set(e.series_id, []);
    eventsBySeries.get(e.series_id).push(e);
  }

  for (const [seriesId, s] of seriesMap) {
    const events = eventsBySeries.get(seriesId) || [];
    if (events.length === 0) {
      if (s.name_version !== 1) reject(`Series ${seriesId} with name_version ${s.name_version} has no name events.`);
    } else {
      if (events[0].prior_version !== 1) reject(`Series ${seriesId} event chain must start at prior_version 1.`);
      for (let i = 0; i < events.length; i += 1) {
        if (i > 0) {
          if (events[i].prior_version !== events[i - 1].new_version) reject(`Series ${seriesId} event chain version broken at ${events[i].event_id}.`);
          if (events[i].prior_name !== events[i - 1].new_name) reject(`Series ${seriesId} event chain name broken at ${events[i].event_id}.`);
        }
      }
      const lastEvent = events[events.length - 1];
      if (lastEvent.new_name !== s.name || lastEvent.new_version !== s.name_version) {
        reject(`Series ${seriesId} current state does not match end of name event chain.`);
      }
    }
  }

  const renameRequests = db.prepare('SELECT operation_id, series_id, request_sha256, result, name, name_version, created_at_ms FROM sensor_logical_rename_requests').all();
  const renamedRequestsByOperation = new Map();
  for (const rr of renameRequests) {
    const series = seriesMap.get(rr.series_id);
    if (!series) reject(`Rename request references missing series: ${rr.series_id}.`);
    if (rr.result === 'renamed') {
      const matchEvent = db.prepare('SELECT event_id FROM sensor_logical_name_events WHERE operation_id=? AND request_sha256=?').get(rr.operation_id, rr.request_sha256);
      if (!matchEvent) reject(`Rename request ${rr.operation_id} marked renamed but missing matching name event.`);
      renamedRequestsByOperation.set(rr.operation_id, rr);
    }
  }
  for (const event of nameEvents) {
    const request = renamedRequestsByOperation.get(event.operation_id);
    if (!request || request.series_id !== event.series_id || request.request_sha256 !== event.request_sha256 || request.name !== event.new_name || request.name_version !== event.new_version) reject(`Name event ${event.event_id} lacks an exact renamed request.`);
  }
}

function validateV10MembershipsAndProducers(db, seriesMap, reject) {
  const memberships = db.prepare('SELECT series_id, producer_id, terrarium_id, recorded_label, reason, linked_at_ms FROM sensor_logical_memberships').all();
  const membershipProducerIds = new Set();
  for (const m of memberships) {
    /* istanbul ignore next -- UNIQUE(producer_id) prevents duplicates */
    if (membershipProducerIds.has(m.producer_id)) reject(`Duplicate membership for producer ${m.producer_id}.`);
    membershipProducerIds.add(m.producer_id);
    const series = seriesMap.get(m.series_id);
    if (!series) reject(`Membership references missing series: ${m.series_id}.`);
    if (series.terrarium_id !== m.terrarium_id || series.recorded_label !== m.recorded_label) {
      reject(`Membership scope mismatch for series ${m.series_id}.`);
    }
    const localProducer = db.prepare('SELECT producer_id, terrarium_id, label FROM sensor_producers WHERE producer_id=?').get(m.producer_id);
    if (localProducer) {
      if (localProducer.terrarium_id !== m.terrarium_id || localProducer.label !== m.recorded_label) {
        reject(`Producer ${m.producer_id} membership scope mismatch with sensor_producers.`);
      }
    }
  }

  const producers = db.prepare(`
    SELECT p.producer_id, p.terrarium_id, p.label
    FROM sensor_producers p
    WHERE p.label != 'heater'
      AND NOT EXISTS(
        SELECT 1 FROM sensor_assignment_operations o
        JOIN sensor_assignment_entries e ON e.operation_id=o.operation_id
        WHERE e.new_producer_id=p.producer_id AND o.phase='cancelled'
          AND NOT EXISTS(SELECT 1 FROM sensor_generations g WHERE g.producer_id=p.producer_id AND g.state='active')
          AND NOT EXISTS(SELECT 1 FROM sensor_events e WHERE e.producer_id=p.producer_id)
      )
  `).all();
  for (const p of producers) {
    const membership = db.prepare('SELECT series_id,terrarium_id,recorded_label FROM sensor_logical_memberships WHERE producer_id=?').get(p.producer_id);
    if (!membership) reject(`Producer ${p.producer_id} missing logical series membership.`);
    /* istanbul ignore next -- producer scope verified above */
    if (membership.terrarium_id !== p.terrarium_id || membership.recorded_label !== p.label) reject(`Producer ${p.producer_id} membership scope mismatch.`);
  }
}

function historicalPurposeAtVersion(eventsBySeries, series, version) {
  const sEvents = eventsBySeries.get(series.series_id) || [];
  if (sEvents.length === 0) {
    return version === 1 ? series.purpose : null;
  }
  if (version === 1) return sEvents[0].prior_purpose;
  const match = sEvents.find(e => e.new_version === version);
  return match ? match.new_purpose : null;
}

function validateV10PurposeEvents(db, seriesMap, reject) {
  const events = db.prepare('SELECT event_id, operation_id, series_id, prior_purpose, new_purpose, prior_version, new_version, request_sha256, created_at_ms, entry_sha256 FROM sensor_logical_purpose_events ORDER BY series_id, new_version, event_id').all();
  const eventsBySeries = new Map();
  const eventsByOperation = new Map();

  for (const e of events) {
    const payload = {
      event_id: e.event_id,
      operation_id: e.operation_id,
      series_id: e.series_id,
      prior_purpose: e.prior_purpose,
      new_purpose: e.new_purpose,
      prior_version: e.prior_version,
      new_version: e.new_version,
      request_sha256: e.request_sha256,
      created_at_ms: e.created_at_ms
    };
    const expectedHash = sha256(canonicalBytes(payload));
    if (e.entry_sha256 !== expectedHash) reject(`Purpose event ${e.event_id} entry_sha256 mismatch.`);
    const series = seriesMap.get(e.series_id);
    if (!series) reject(`Purpose event ${e.event_id} references missing series: ${e.series_id}.`);
    if (series.status === 'staged') reject(`Staged series ${e.series_id} cannot have purpose events.`);

    try {
      normalizePurpose(e.prior_purpose);
      normalizePurpose(e.new_purpose);
    } catch (_) {
      reject(`Purpose event ${e.event_id} has invalid purpose text.`);
    }
    /* istanbul ignore next -- CHECK(new_version=prior_version+1 AND new_purpose<>prior_purpose) */
    if (e.new_purpose === e.prior_purpose) reject(`Purpose event ${e.event_id} has identical prior and new purpose.`);
    /* istanbul ignore next -- CHECK(new_version=prior_version+1 AND new_purpose<>prior_purpose) */
    if (e.new_version !== e.prior_version + 1) reject(`Purpose event ${e.event_id} non-consecutive version.`);

    if (!eventsBySeries.has(e.series_id)) eventsBySeries.set(e.series_id, []);
    eventsBySeries.get(e.series_id).push(e);

    /* istanbul ignore next -- UNIQUE(operation_id) prevents duplicates */
    if (eventsByOperation.has(e.operation_id)) reject(`Duplicate purpose event operation_id: ${e.operation_id}.`);
    eventsByOperation.set(e.operation_id, e);
  }

  return { events, eventsBySeries, eventsByOperation };
}

function validateV10PurposeEventChains(seriesMap, eventsBySeries, reject) {
  for (const [seriesId, s] of seriesMap) {
    const sEvents = eventsBySeries.get(seriesId) || [];
    if (sEvents.length === 0) {
      if (s.purpose_version !== 1) {
        reject(`Series ${seriesId} with purpose_version ${s.purpose_version} has no purpose events.`);
      }
    } else {
      if (sEvents[0].prior_version !== 1) {
        reject(`Series ${seriesId} purpose event chain must start at prior_version 1.`);
      }
      for (let i = 0; i < sEvents.length; i += 1) {
        if (i > 0) {
          if (sEvents[i].prior_version !== sEvents[i - 1].new_version) {
            reject(`Series ${seriesId} purpose event chain version broken at ${sEvents[i].event_id}.`);
          }
          if (sEvents[i].prior_purpose !== sEvents[i - 1].new_purpose) {
            reject(`Series ${seriesId} purpose event chain purpose broken at ${sEvents[i].event_id}.`);
          }
        }
      }
      const lastEvent = sEvents[sEvents.length - 1];
      if (lastEvent.new_purpose !== s.purpose || lastEvent.new_version !== s.purpose_version) {
        reject(`Series ${seriesId} current state does not match end of purpose event chain.`);
      }
    }
  }
}

function validateV10PurposeRequests(db, seriesMap, eventsBySeries, eventsByOperation, reject) {
  const requests = db.prepare('SELECT operation_id, series_id, base_purpose_version, purpose, request_blob, request_sha256, result, purpose_version, created_at_ms FROM sensor_logical_purpose_requests').all();
  const updatedRequestsByOperation = new Map();

  for (const r of requests) {
    const series = seriesMap.get(r.series_id);
    if (!series) reject(`Purpose request references missing series: ${r.series_id}.`);

    if (!Buffer.isBuffer(r.request_blob) || sha256(r.request_blob) !== r.request_sha256) {
      reject('Invalid sensor_logical_purpose_requests BLOB hash.');
    }

    let parsed;
    try {
      parsed = JSON.parse(r.request_blob.toString('utf8'));
    } catch (_) {
      reject('Purpose request blob is not valid JSON.');
    }

    let canonicalDoc;
    try {
      canonicalDoc = canonicalPurposeRequest(parsed, { allowWhitespaceOnly: true });
    } catch (err) {
      reject(`Purpose request blob is not canonical: ${err.message}`);
    }

    if (!canonicalDoc.bytes.equals(r.request_blob) || canonicalDoc.sha256 !== r.request_sha256) {
      reject('Purpose request blob bytes mismatch canonical format.');
    }

    if (canonicalDoc.value.operation_id !== r.operation_id) reject('Purpose request operation_id mismatch.');
    if (canonicalDoc.value.series_id !== r.series_id) reject('Purpose request series_id mismatch.');
    if (canonicalDoc.value.base_purpose_version !== r.base_purpose_version) reject('Purpose request base_purpose_version mismatch.');
    if (canonicalDoc.value.purpose !== r.purpose) reject('Purpose request purpose mismatch.');

    if (r.result === 'updated') {
      /* istanbul ignore next -- CHECK((result='updated' AND purpose_version=base_purpose_version+1) OR (result='no_change' AND purpose_version=base_purpose_version)) */
      if (r.purpose_version !== r.base_purpose_version + 1) {
        reject(`Updated purpose request ${r.operation_id} must have purpose_version = base_purpose_version + 1.`);
      }
      const event = eventsByOperation.get(r.operation_id);
      if (!event) {
        reject(`Purpose request ${r.operation_id} marked updated but missing matching purpose event.`);
      }
      if (event.series_id !== r.series_id || event.request_sha256 !== r.request_sha256 || event.new_purpose !== r.purpose || event.new_version !== r.purpose_version || event.prior_version !== r.base_purpose_version || event.created_at_ms !== r.created_at_ms) {
        reject(`Updated purpose request ${r.operation_id} does not match linked purpose event.`);
      }
      updatedRequestsByOperation.set(r.operation_id, r);
    } else {
      /* istanbul ignore next -- CHECK((result='updated' AND purpose_version=base_purpose_version+1) OR (result='no_change' AND purpose_version=base_purpose_version)) */
      if (r.purpose_version !== r.base_purpose_version) {
        reject(`no_change purpose request ${r.operation_id} must have purpose_version = base_purpose_version.`);
      }
      if (eventsByOperation.has(r.operation_id)) {
        reject(`no_change purpose request ${r.operation_id} cannot have a purpose event.`);
      }
      const historicalPurpose = historicalPurposeAtVersion(eventsBySeries, series, r.base_purpose_version);
      if (historicalPurpose === null || historicalPurpose !== r.purpose) {
        reject(`no_change purpose request ${r.operation_id} purpose '${r.purpose}' does not match historical purpose at base version ${r.base_purpose_version}.`);
      }
    }
  }

  return updatedRequestsByOperation;
}

function validateV10PurposeRequestsAndEvents(db, seriesMap, reject) {
  const { events, eventsBySeries, eventsByOperation } = validateV10PurposeEvents(db, seriesMap, reject);
  validateV10PurposeEventChains(seriesMap, eventsBySeries, reject);
  const updatedRequestsByOperation = validateV10PurposeRequests(db, seriesMap, eventsBySeries, eventsByOperation, reject);

  for (const e of events) {
    const req = updatedRequestsByOperation.get(e.operation_id);
    if (!req || req.series_id !== e.series_id || req.request_sha256 !== e.request_sha256 || req.purpose !== e.new_purpose || req.purpose_version !== e.new_version || req.base_purpose_version !== e.prior_version || req.created_at_ms !== e.created_at_ms) {
      reject(`Purpose event ${e.event_id} lacks an exact updated request.`);
    }
  }
}

function validateV10ImportApplications(db, reject) {
  const apps = db.prepare('SELECT document_sha256, operation_id, archive_version, result_blob, result_hash, applied_at_ms FROM sensor_logical_import_applications').all();
  for (const row of apps) {
    if (!Buffer.isBuffer(row.result_blob) || sha256(row.result_blob) !== row.result_hash) {
      reject('Invalid sensor_logical_import_applications BLOB hash.');
    }
    let parsed;
    try {
      parsed = JSON.parse(row.result_blob.toString('utf8'));
    } catch (_) {
      reject(`Import application result_blob is not valid JSON: ${row.document_sha256}.`);
    }
    let canonicalDoc;
    try {
      canonicalDoc = canonicalImportApplicationResult(parsed);
    } catch (err) {
      reject(`Import application result_blob is not canonical: ${err.message}`);
    }
    if (!canonicalDoc.bytes.equals(row.result_blob) || canonicalDoc.sha256 !== row.result_hash) {
      reject('Import application result_blob bytes mismatch canonical format.');
    }
    if (canonicalDoc.value.operation_id !== row.operation_id) {
      reject(`Import application operation_id mismatch: ${row.document_sha256}.`);
    }
    if (canonicalDoc.value.document_sha256 !== row.document_sha256) {
      reject(`Import application document_sha256 mismatch: ${row.document_sha256}.`);
    }
    if (canonicalDoc.value.archive_version !== row.archive_version) {
      reject(`Import application archive_version mismatch: ${row.document_sha256}.`);
    }
    if (canonicalDoc.value.applied_at_ms !== row.applied_at_ms) {
      reject(`Import application applied_at_ms mismatch: ${row.document_sha256}.`);
    }
  }
}

// Logical-only validation is also used by the inert DLA projection. It does not
// inspect V10 schema objects, dropped authentication blobs, or database pragmas.
function validateV10LogicalState(db, reject) {
  validateV10Intents(db, reject);
  const { seriesRows, seriesMap } = validateV10Series(db, reject);
  validateV10NameReservations(db, seriesRows, seriesMap, reject);
  validateV10NameEventsAndRenames(db, seriesMap, reject);
  validateV10MembershipsAndProducers(db, seriesMap, reject);
  validateV10PurposeRequestsAndEvents(db, seriesMap, reject);
  validateV10ImportApplications(db, reject);
}

function validateV10(db, reject = message => { throw new Error(message); }) {
  validateV10Schema(db, reject);
  validateV10Intents(db, reject);
  const { seriesRows, seriesMap } = validateV10Series(db, reject);
  validateV10NameReservations(db, seriesRows, seriesMap, reject);
  validateV10NameEventsAndRenames(db, seriesMap, reject);
  validateV10MembershipsAndProducers(db, seriesMap, reject);
  validateV10PurposeRequestsAndEvents(db, seriesMap, reject);
  validateV10ImportApplications(db, reject);

  if (db.pragma('integrity_check').some(row => row.integrity_check !== 'ok') || db.pragma('foreign_key_check').length) {
    reject('Sensor authority integrity check failed.');
  }
}

function migrateV9ToV10(db, reject = message => { throw new Error(message); }, step = () => {}, options = {}) {
  validateV9(db, reject);
  const prior = {
    foreign_keys: db.pragma('foreign_keys', { simple: true }),
    legacy: db.pragma('legacy_alter_table', { simple: true }),
    synchronous: db.pragma('synchronous', { simple: true })
  };
  db.pragma('foreign_keys=OFF');
  db.pragma('legacy_alter_table=ON');
  db.pragma('synchronous=FULL');
  try {
    /* istanbul ignore next -- better-sqlite3 pragma writes always take effect */
    if (db.pragma('foreign_keys', { simple: true }) !== 0 || db.pragma('synchronous', { simple: true }) !== 2) {
      reject('V10 migration pragmas did not take effect.');
    }
    db.exec('BEGIN IMMEDIATE');
    step('v10-locked', db);
    validateV9(db, reject);
    if (db.prepare("SELECT 1 FROM sensor_logical_series WHERE status='staged' LIMIT 1").get()) {
      reject('V10 migration refuses staged logical series.');
    }
    if (db.prepare("SELECT 1 FROM sensor_assignment_operations WHERE phase IN ('requested','published','acknowledged','switched') LIMIT 1").get()) {
      reject('V10 migration refuses unresolved assignment operations.');
    }
    if (db.prepare("SELECT 1 FROM sensor_generations WHERE state='staged' AND purpose='capture' LIMIT 1").get()) {
      reject('V10 migration refuses staged capture generations.');
    }
    const hasCoordinator = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='sensor_writer_coordinator'").get();
    /* istanbul ignore else -- sensor_writer_coordinator table is part of standard schema */
    if (hasCoordinator) {
      if (db.prepare("SELECT 1 FROM sensor_writer_coordinator LIMIT 1").get()) {
        reject('V10 migration refuses existing writer coordinator.');
      }
    }
    /* istanbul ignore next -- validateV9 already enforces integrity_check and foreign_key_check */
    if (db.pragma('integrity_check')[0].integrity_check !== 'ok' || db.pragma('foreign_key_check').length) {
      reject('V9 health check failed.');
    }
    if (typeof options.expectedPreflightCheck === 'function') options.expectedPreflightCheck(db);
    const before = snapshotV9Rows(db);

    db.exec('DROP TRIGGER sensor_logical_series_immutable_fields');
    db.exec(`ALTER TABLE sensor_logical_series ADD COLUMN purpose_version INTEGER NOT NULL DEFAULT 1 CHECK(typeof(purpose_version)='integer' AND purpose_version BETWEEN 1 AND ${SAFE})`);
    step('v10-series-altered', db);

    createV10Objects(db);
    step('v10-objects-created', db);

    const nonOneCount = db.prepare('SELECT COUNT(*) count FROM sensor_logical_series WHERE purpose_version <> 1').get().count;
    /* istanbul ignore next -- ALTER TABLE ADD COLUMN DEFAULT 1 guarantees purpose_version=1 */
    if (nonOneCount !== 0) reject('V10 migration seeded invalid purpose_version.');
    assertV9RowsUnchanged(db, before, reject);
    step('v10-purpose-seeded', db);

    db.pragma('user_version=10');
    step('v10-version-set', db);

    validateV10(db, reject);
    step('v10-before-commit', db);

    db.exec('COMMIT');
    step('v10-after-commit', db);
  } catch (error) {
    if (db.inTransaction) db.exec('ROLLBACK');
    throw error;
  } finally {
    db.pragma(`legacy_alter_table=${prior.legacy ? 'ON' : 'OFF'}`);
    db.pragma(`foreign_keys=${prior.foreign_keys ? 'ON' : 'OFF'}`);
    db.pragma(`synchronous=${prior.synchronous}`);
  }
}

const V10_STATEMENTS = Object.freeze(Object.values(V10_OBJECTS));

function objectType(sql) {
  return /^CREATE(?: UNIQUE)? (TABLE|INDEX|TRIGGER|VIEW)\b/.exec(sql)[1].toLowerCase();
}

function schemaFingerprint(db) {
  return actualObjects(db).sort((a, b) => a.name.localeCompare(b.name)).map(row => `${row.type}:${row.name}:${normalizeSql(row.sql)}`);
}

function expectedV10Fingerprint() {
  return [...expectedV10Objects()].sort((a, b) => a[0].localeCompare(b[0])).map(([name, sql]) => `${objectType(sql)}:${name}:${normalizeSql(sql)}`);
}

module.exports = {
  V10_OBJECTS,
  V10_STATEMENTS,
  createV10Objects,
  migrateV9ToV10,
  validateV10,
  validateV10LogicalState,
  schemaFingerprint,
  expectedV10Fingerprint,
  isV10: db => db.pragma('user_version', { simple: true }) === 10,
  canonicalPurposeRequest,
  canonicalImportApplicationResult,
  expectedV10Objects,
  snapshotV9Rows,
  assertV9RowsUnchanged,
  tableEvidence,
  seriesV9Evidence
};
