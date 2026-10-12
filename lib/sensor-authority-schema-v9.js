'use strict';

const { validateV8, validateBlobs, expectedV8Objects } = require('./sensor-authority-schema-v8');
const { rowsEvidence } = require('./sqlite-typed-evidence');
const {
  MAX_SERIES_COUNT,
  logicalSeriesSeedWithinBounds,
  deterministicSeriesId,
  sha256,
  canonicalBytes,
  canonicalLogicalAssignment,
  canonicalLogicalReassignment,
  canonicalLogicalMoveDestination
} = require('./sensor-logical-series-canonical');

const SAFE = Number.MAX_SAFE_INTEGER;
const TIME = name => `INTEGER NOT NULL CHECK(typeof(${name})='integer' AND ${name} BETWEEN 0 AND ${SAFE})`;
const HEX = name => `CHECK(length(${name})=64 AND ${name} NOT GLOB '*[^0-9a-f]*')`;

const V9_OBJECTS = {
  sensor_logical_series: `CREATE TABLE sensor_logical_series (series_id TEXT PRIMARY KEY,terrarium_id TEXT NOT NULL,recorded_label TEXT NOT NULL,name TEXT NOT NULL,purpose TEXT NOT NULL,name_version INTEGER NOT NULL CHECK(typeof(name_version)='integer' AND name_version BETWEEN 1 AND ${SAFE}),status TEXT NOT NULL CHECK(status IN ('active','staged','retired','detached')),created_at_ms ${TIME('created_at_ms')},updated_at_ms ${TIME('updated_at_ms')})`,
  sensor_logical_series_scope: 'CREATE UNIQUE INDEX sensor_logical_series_scope ON sensor_logical_series(terrarium_id,recorded_label)',
  sensor_logical_series_lookup: 'CREATE INDEX sensor_logical_series_lookup ON sensor_logical_series(terrarium_id,name)',
  sensor_logical_name_reservations: `CREATE TABLE sensor_logical_name_reservations (terrarium_id TEXT NOT NULL,name TEXT NOT NULL,series_id TEXT NOT NULL,reserved_at_ms ${TIME('reserved_at_ms')},PRIMARY KEY(terrarium_id,name),FOREIGN KEY(series_id) REFERENCES sensor_logical_series(series_id))`,
  sensor_logical_name_events: `CREATE TABLE sensor_logical_name_events (event_id TEXT PRIMARY KEY,operation_id TEXT NOT NULL,series_id TEXT NOT NULL,prior_name TEXT NOT NULL,new_name TEXT NOT NULL,prior_version INTEGER NOT NULL CHECK(typeof(prior_version)='integer' AND prior_version BETWEEN 1 AND ${SAFE}),new_version INTEGER NOT NULL CHECK(typeof(new_version)='integer' AND new_version BETWEEN 1 AND ${SAFE}),request_sha256 TEXT NOT NULL ${HEX('request_sha256')},created_at_ms ${TIME('created_at_ms')},entry_sha256 TEXT NOT NULL ${HEX('entry_sha256')},FOREIGN KEY(series_id) REFERENCES sensor_logical_series(series_id))`,
  sensor_logical_memberships: `CREATE TABLE sensor_logical_memberships (series_id TEXT NOT NULL,producer_id TEXT NOT NULL,terrarium_id TEXT NOT NULL,recorded_label TEXT NOT NULL,reason TEXT NOT NULL CHECK(reason IN ('v9_seed','assignment','restore')),linked_at_ms ${TIME('linked_at_ms')},PRIMARY KEY(series_id,producer_id),UNIQUE(producer_id),FOREIGN KEY(series_id) REFERENCES sensor_logical_series(series_id))`,
  sensor_logical_intents: `CREATE TABLE sensor_logical_intents (operation_id TEXT PRIMARY KEY,contract_version TEXT NOT NULL CHECK(contract_version IN ('sensor-logical-assignment-v1','sensor-logical-reassignment-v1','sensor-logical-move-destination-v1')),intent_blob BLOB NOT NULL CHECK(typeof(intent_blob)='blob' AND length(intent_blob) BETWEEN 1 AND 16384),intent_hash TEXT NOT NULL ${HEX('intent_hash')},series_id TEXT NOT NULL,created_at_ms ${TIME('created_at_ms')},FOREIGN KEY(operation_id) REFERENCES sensor_assignment_requests(operation_id))`,
  sensor_logical_rename_requests: `CREATE TABLE sensor_logical_rename_requests (operation_id TEXT PRIMARY KEY,series_id TEXT NOT NULL,request_sha256 TEXT NOT NULL ${HEX('request_sha256')},result TEXT NOT NULL CHECK(result IN ('renamed','no_change')),name TEXT NOT NULL,name_version INTEGER NOT NULL CHECK(typeof(name_version)='integer' AND name_version BETWEEN 1 AND ${SAFE}),created_at_ms ${TIME('created_at_ms')},FOREIGN KEY(series_id) REFERENCES sensor_logical_series(series_id))`,
  sensor_logical_series_no_delete: "CREATE TRIGGER sensor_logical_series_no_delete BEFORE DELETE ON sensor_logical_series WHEN OLD.status <> 'staged' BEGIN SELECT RAISE(ABORT,'sensor logical series are immutable'); END",
  sensor_logical_series_immutable_fields: "CREATE TRIGGER sensor_logical_series_immutable_fields BEFORE UPDATE ON sensor_logical_series WHEN NEW.series_id IS NOT OLD.series_id OR NEW.terrarium_id IS NOT OLD.terrarium_id OR NEW.recorded_label IS NOT OLD.recorded_label OR NEW.purpose IS NOT OLD.purpose OR NEW.created_at_ms IS NOT OLD.created_at_ms BEGIN SELECT RAISE(ABORT,'sensor logical series scope and purpose are immutable'); END",
  sensor_logical_name_reservations_no_update: "CREATE TRIGGER sensor_logical_name_reservations_no_update BEFORE UPDATE ON sensor_logical_name_reservations BEGIN SELECT RAISE(ABORT,'sensor logical name reservations are immutable'); END",
  sensor_logical_name_reservations_no_delete: "CREATE TRIGGER sensor_logical_name_reservations_no_delete BEFORE DELETE ON sensor_logical_name_reservations WHEN EXISTS(SELECT 1 FROM sensor_logical_series s WHERE s.series_id=OLD.series_id AND s.status<>'staged') BEGIN SELECT RAISE(ABORT,'sensor logical name reservations are immutable'); END",
  sensor_logical_name_events_no_update: "CREATE TRIGGER sensor_logical_name_events_no_update BEFORE UPDATE ON sensor_logical_name_events BEGIN SELECT RAISE(ABORT,'sensor logical name events are immutable'); END",
  sensor_logical_name_events_no_delete: "CREATE TRIGGER sensor_logical_name_events_no_delete BEFORE DELETE ON sensor_logical_name_events BEGIN SELECT RAISE(ABORT,'sensor logical name events are immutable'); END",
  sensor_logical_memberships_no_update: "CREATE TRIGGER sensor_logical_memberships_no_update BEFORE UPDATE ON sensor_logical_memberships BEGIN SELECT RAISE(ABORT,'sensor logical memberships are immutable'); END",
  sensor_logical_memberships_no_delete: "CREATE TRIGGER sensor_logical_memberships_no_delete BEFORE DELETE ON sensor_logical_memberships WHEN OLD.reason='v9_seed' OR EXISTS(SELECT 1 FROM sensor_assignment_operations o JOIN sensor_assignment_entries e ON e.operation_id=o.operation_id WHERE e.new_producer_id=OLD.producer_id AND o.phase='committed') BEGIN SELECT RAISE(ABORT,'sensor logical memberships are immutable'); END",
  sensor_logical_intents_no_update: "CREATE TRIGGER sensor_logical_intents_no_update BEFORE UPDATE ON sensor_logical_intents BEGIN SELECT RAISE(ABORT,'sensor logical intents are immutable'); END",
  sensor_logical_intents_no_delete: "CREATE TRIGGER sensor_logical_intents_no_delete BEFORE DELETE ON sensor_logical_intents BEGIN SELECT RAISE(ABORT,'sensor logical intents are immutable'); END",
  sensor_logical_rename_requests_no_update: "CREATE TRIGGER sensor_logical_rename_requests_no_update BEFORE UPDATE ON sensor_logical_rename_requests BEGIN SELECT RAISE(ABORT,'sensor logical rename requests are immutable'); END",
  sensor_logical_rename_requests_no_delete: "CREATE TRIGGER sensor_logical_rename_requests_no_delete BEFORE DELETE ON sensor_logical_rename_requests BEGIN SELECT RAISE(ABORT,'sensor logical rename requests are immutable'); END"
};
Object.freeze(V9_OBJECTS);

function normalizeSql(sql) { return sql.replace(/\s+/g, ' ').trim(); }
function actualObjects(db) { return db.prepare("SELECT name,sql,type FROM sqlite_master WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite@_%' ESCAPE '@'").all(); }

function createV9Objects(db) {
  for (const sql of Object.values(V9_OBJECTS)) {
    db.exec(sql);
  }
}

function expectedV9Objects() {
  const expected = expectedV8Objects();
  for (const [name, sql] of Object.entries(V9_OBJECTS)) {
    expected.set(name, normalizeSql(sql));
  }
  return expected;
}

function tableEvidence(db, name) {
  const statement = db.prepare(`SELECT * FROM ${name} ORDER BY rowid`).safeIntegers(true);
  return rowsEvidence(statement.iterate());
}

function snapshotV8Rows(db) {
  const names = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map(row => row.name);
  const values = new Map();
  for (const name of names) values.set(name, tableEvidence(db, name));
  return values;
}

function assertV8RowsUnchanged(db, before, reject) {
  for (const [name, expected] of before) {
    const actual = tableEvidence(db, name);
    if (actual.count !== expected.count || actual.root !== expected.root) reject(`V8 table changed during V9 migration: ${name}.`);
  }
}

function validateV9Schema(db, reject) {
  if (db.pragma('user_version', { simple: true }) !== 9) reject('Sensor authority schema is not V9.');
  const expected = expectedV9Objects();
  const actual = actualObjects(db);
  for (const row of actual) {
    if (!expected.has(row.name)) reject(`Unexpected V9 object: ${row.name}.`);
    if (normalizeSql(row.sql) !== expected.get(row.name)) reject(`Invalid V9 object: ${row.name}.`);
  }
  for (const name of expected.keys()) {
    if (!actual.some(row => row.name === name)) reject(`Missing V9 object: ${name}.`);
  }
  // Validate existing V8 BLOBs and relations
  validateBlobs(db, reject);
}

function validateV9Intents(db, reject) {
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
    if (!canonicalDoc.bytes.equals(row.intent_blob) || canonicalDoc.sha256 !== row.intent_hash) reject('Intent blob bytes mismatch canonical format.');
    if (canonicalDoc.value.series_id !== row.series_id) reject('Intent series_id mismatch.');
  }
}

function validateV9Series(db, reject) {
  const seriesRows = db.prepare('SELECT series_id, terrarium_id, recorded_label, name, purpose, name_version, status, created_at_ms, updated_at_ms FROM sensor_logical_series').all();
  const seriesMap = new Map();
  for (const s of seriesRows) {
    if (s.name.toLowerCase() === 'heater') reject(`Series ${s.series_id} has forbidden name 'heater'.`);
    if (s.updated_at_ms < s.created_at_ms) reject(`Series ${s.series_id} updated_at_ms is before created_at_ms.`);
    /* istanbul ignore next -- name_version is CHECK-constrained to >= 1, so this branch is unreachable through SQL */
    if (s.name_version < 1) reject(`Series ${s.series_id} name_version is invalid.`);
    seriesMap.set(s.series_id, s);

    // Active series check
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
    }
  }
  return { seriesRows, seriesMap };
}

function validateV9NameReservations(db, seriesRows, seriesMap, reject) {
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

function validateV9NameEventsAndRenames(db, seriesMap, reject) {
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

function validateV9MembershipsAndProducers(db, seriesMap, reject) {
  const memberships = db.prepare('SELECT series_id, producer_id, terrarium_id, recorded_label, reason, linked_at_ms FROM sensor_logical_memberships').all();
  const membershipProducerIds = new Set();
  for (const m of memberships) {
    /* istanbul ignore next -- UNIQUE(producer_id) prevents two memberships sharing a producer, so this branch is unreachable through SQL */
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

  // Validate all non-heater producers belong to a series (except uncommitted cancelled operations)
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
    /* istanbul ignore next -- producer scope is already validated against its membership in the membership loop above, so this check is redundant */
    if (membership.terrarium_id !== p.terrarium_id || membership.recorded_label !== p.label) reject(`Producer ${p.producer_id} membership scope mismatch.`);
  }
}

function validateV9(db, reject = message => { throw new Error(message); }) {
  validateV9Schema(db, reject);
  validateV9Intents(db, reject);
  const { seriesRows, seriesMap } = validateV9Series(db, reject);
  validateV9NameReservations(db, seriesRows, seriesMap, reject);
  validateV9NameEventsAndRenames(db, seriesMap, reject);
  validateV9MembershipsAndProducers(db, seriesMap, reject);

  if (db.pragma('integrity_check').some(row => row.integrity_check !== 'ok') || db.pragma('foreign_key_check').length) reject('Sensor authority integrity check failed.');
}

function seedLogicalSeries(db, reject) {
  const scopes = db.prepare(`
    SELECT DISTINCT terrarium_id, label FROM sensor_producers WHERE label != 'heater'
    UNION SELECT DISTINCT terrarium_id, label FROM sensor_generations WHERE label != 'heater'
    UNION SELECT DISTINCT terrarium_id, label FROM sensor_config_revisions WHERE label != 'heater'
    UNION SELECT DISTINCT terrarium_id, label FROM sensor_calibration_revisions WHERE label != 'heater'
    UNION SELECT DISTINCT terrarium_id, label FROM sensor_events WHERE label != 'heater'
    ORDER BY terrarium_id, label
    LIMIT ${MAX_SERIES_COUNT + 1}
  `).all();
  const membershipCount = db.prepare("SELECT COUNT(*) count FROM sensor_producers WHERE label != 'heater'").get().count;
  if (!logicalSeriesSeedWithinBounds(scopes.length, membershipCount)) reject('V9 migration logical seed exceeds supported bounds.');

  const insertSeries = db.prepare('INSERT INTO sensor_logical_series VALUES (?,?,?,?,?,?,?,?,?)');
  const insertReservation = db.prepare('INSERT INTO sensor_logical_name_reservations VALUES (?,?,?,?)');
  const insertMembership = db.prepare('INSERT INTO sensor_logical_memberships VALUES (?,?,?,?,?,?)');

  for (const scope of scopes) {
    const terrariumId = scope.terrarium_id;
    const label = scope.label;
    const seriesId = deterministicSeriesId(terrariumId, label);

    const producers = db.prepare('SELECT producer_id,created_at_ms FROM sensor_producers WHERE terrarium_id=? AND label=? ORDER BY created_at_ms,producer_id').all(terrariumId, label);
    const activeGen = db.prepare("SELECT 1 FROM sensor_generations WHERE terrarium_id=? AND label=? AND state='active' AND purpose='capture'").get(terrariumId, label);

    let status = 'detached';
    if (activeGen) {
      status = 'active';
    } else if (producers.length > 0) {
      status = 'retired';
    }

    const earliestProducerTime = producers.length > 0 ? producers[0].created_at_ms : 0;
    const createdAt = earliestProducerTime;

    insertSeries.run(seriesId, terrariumId, label, label, label, 1, status, createdAt, createdAt);
    insertReservation.run(terrariumId, label, seriesId, createdAt);

    for (const p of producers) {
      insertMembership.run(seriesId, p.producer_id, terrariumId, label, 'v9_seed', p.created_at_ms);
    }
  }
}

function migrateV8ToV9(db, reject = message => { throw new Error(message); }, step = () => {}, options = {}) {
  validateV8(db, reject);
  const prior = {
    foreign_keys: db.pragma('foreign_keys', { simple: true }),
    legacy: db.pragma('legacy_alter_table', { simple: true }),
    synchronous: db.pragma('synchronous', { simple: true })
  };
  db.pragma('foreign_keys=OFF');
  db.pragma('legacy_alter_table=ON');
  db.pragma('synchronous=FULL');
  try {
    /* istanbul ignore next -- better-sqlite3 pragma writes always take effect, so this guard is unreachable */
    if (db.pragma('foreign_keys', { simple: true }) !== 0 || db.pragma('synchronous', { simple: true }) !== 2) reject('V9 migration pragmas did not take effect.');
    db.exec('BEGIN IMMEDIATE');
    step('v9-locked', db);
    validateV8(db, reject);
    if (db.prepare("SELECT 1 FROM sensor_assignment_operations WHERE phase IN ('requested','published','acknowledged','switched') LIMIT 1").get()) reject('V9 migration refuses unresolved assignment operations.');
    if (db.prepare("SELECT 1 FROM sensor_generations WHERE state='staged' AND purpose='capture' LIMIT 1").get()) reject('V9 migration refuses staged capture generations.');
    /* istanbul ignore next -- validateV8 above already enforces integrity_check and foreign_key_check, so this re-check is unreachable */
    if (db.pragma('integrity_check')[0].integrity_check !== 'ok' || db.pragma('foreign_key_check').length) reject('V8 health check failed.');
    if (typeof options.expectedPreflightCheck === 'function') options.expectedPreflightCheck(db);
    const before = snapshotV8Rows(db);
    createV9Objects(db);
    step('v9-objects-created', db);
    seedLogicalSeries(db, reject);
    step('v9-seeded', db);
    assertV8RowsUnchanged(db, before, reject);
    db.pragma('user_version=9');
    step('v9-version-set', db);
    validateV9(db, reject);
    step('v9-before-commit', db);
    db.exec('COMMIT');
    step('v9-after-commit', db);
  } catch (error) {
    if (db.inTransaction) db.exec('ROLLBACK');
    throw error;
  } finally {
    db.pragma(`legacy_alter_table=${prior.legacy ? 'ON' : 'OFF'}`);
    db.pragma(`foreign_keys=${prior.foreign_keys ? 'ON' : 'OFF'}`);
    db.pragma(`synchronous=${prior.synchronous}`);
  }
}

const V9_STATEMENTS = Object.freeze(Object.values(V9_OBJECTS));
function schemaFingerprint(db) {
  return actualObjects(db).sort((a, b) => a.name.localeCompare(b.name)).map(row => `${row.type}:${row.name}:${normalizeSql(row.sql)}`);
}
function objectType(sql) {
  return /^CREATE(?: UNIQUE)? (TABLE|INDEX|TRIGGER|VIEW)\b/.exec(sql)[1].toLowerCase();
}
function expectedV9Fingerprint() {
  return [...expectedV9Objects()].sort((a, b) => a[0].localeCompare(b[0])).map(([name, sql]) => `${objectType(sql)}:${name}:${normalizeSql(sql)}`);
}

module.exports = {
  V9_OBJECTS,
  V9_STATEMENTS,
  createV9Objects,
  migrateV8ToV9,
  validateV9,
  schemaFingerprint,
  expectedV9Fingerprint,
  isV9: db => db.pragma('user_version', { simple: true }) === 9
};
