'use strict';

const { domainError } = require('./sensor-authority-domain');

const HEX64 = /^[0-9a-f]{64}$/;

function historyNotReady(message) {
  const error = domainError('SENSOR_HISTORY_NOT_READY', message, true);
  error.statusCode = 503;
  return error;
}

function utcInstant(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(value)) return null;
  const date = new Date(value);
  return Number.isFinite(date.getTime()) && date.toISOString() === (value.includes('.') ? value : value.replace('Z', '.000Z')) ? date : null;
}

function assertHistoryReadReady(database) {
  if (!database || typeof database.prepare !== 'function') {
    throw historyNotReady('Sensor authority database is unavailable.');
  }
  const lock = database.prepare('SELECT * FROM sensor_writer_coordinator WHERE singleton=1').get();
  if (lock) throw historyNotReady('Sensor history read authority is in maintenance.');
  const operations = database.prepare('SELECT DISTINCT operation_id FROM sensor_migration_checkpoints').all();
  if (operations.length !== 1) throw historyNotReady('A single completed migration operation is required.');
  const operationId = operations[0].operation_id;
  const phases = ['premap-retired', 'epoch-transitioned', 'pre-apply', 'import-complete', 'gate3c-verified'];
  const roles = [
    [null, 'prefence_rehearsal'],
    ['premap-retired', 'prefence_rehearsal'],
    ['epoch-transitioned', 'postfence_final'],
    ['pre-apply', 'postfence_final'],
    ['import-complete', 'gate3c_verification']
  ];
  const checkpoints = database.prepare('SELECT * FROM sensor_migration_checkpoints WHERE operation_id=? ORDER BY rowid').all(operationId);
  if (checkpoints.length !== 5 || checkpoints.some((row, index) => row.phase !== phases[index] || row.parent_phase !== roles[index][0] || row.artifact_role !== roles[index][1])) {
    throw historyNotReady('Migration checkpoints are not the exact completed five-phase graph.');
  }
  const complete = checkpoints[3];
  const verified = checkpoints[4];
  if (!HEX64.test(verified.verification_root_sha256 || '')) throw historyNotReady('Gate verification root is invalid.');
  const mutable = new Set(['rowid', 'phase', 'parent_phase', 'artifact_role', 'verification_root_sha256', 'committed_at_ms']);
  if (Object.keys(complete).some(column => !mutable.has(column) && complete[column] !== verified[column])) {
    throw historyNotReady('Import and gate identities differ.');
  }
  const activation = database.prepare('SELECT producer_id,generation_id,final_sequence FROM sensor_activation_old_watermarks WHERE activation_id=? ORDER BY producer_id,generation_id').all(complete.activation_id);
  const epoch = database.prepare("SELECT producer_id,generation_id,final_sequence FROM sensor_migration_checkpoint_watermarks WHERE operation_id=? AND phase='epoch-transitioned' ORDER BY producer_id,generation_id").all(operationId);
  const gate = database.prepare("SELECT producer_id,generation_id,final_sequence FROM sensor_migration_checkpoint_watermarks WHERE operation_id=? AND phase='gate3c-verified' ORDER BY producer_id,generation_id").all(operationId);
  if (activation.length !== 8 || epoch.length !== 8 || gate.length !== 8 || JSON.stringify(activation) !== JSON.stringify(epoch) || JSON.stringify(activation) !== JSON.stringify(gate)) {
    throw historyNotReady('Migration watermarks are not the exact eight-row set.');
  }
  return database;
}

function listCanonicalEvents(database, { terrariumId, from, to, limit = 1000, cursor = null, validateTerrarium }) {
  if (typeof terrariumId !== 'string' || !terrariumId) throw domainError('SENSOR_TERRARIUM_REQUIRED', 'Explicit terrarium id is required.');
  if (typeof validateTerrarium !== 'function' || !validateTerrarium(terrariumId)) throw domainError('SENSOR_TERRARIUM_UNKNOWN', 'Unknown terrarium id.');
  if (!database.prepare('SELECT 1 FROM sensor_producers WHERE terrarium_id=?').get(terrariumId)) return { rows: [], nextCursor: null };
  const start = utcInstant(from);
  const end = utcInstant(to);
  if (!start || !end || end <= start || end - start > 366 * 86400000) throw domainError('SENSOR_QUERY_RANGE_INVALID', 'Query range is invalid.');
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000) throw domainError('SENSOR_QUERY_PAGE_INVALID', 'Query pagination is invalid.');
  let cursorAt = start.toISOString();
  let cursorRowid = -1;
  if (cursor !== null) {
    if (!cursor || typeof cursor !== 'object' || Array.isArray(cursor) || JSON.stringify(Object.keys(cursor)) !== JSON.stringify(['observedAtUtc', 'rowid'])) {
      throw domainError('SENSOR_QUERY_PAGE_INVALID', 'Query cursor is invalid.');
    }
    const observed = utcInstant(cursor.observedAtUtc);
    if (!observed || !Number.isSafeInteger(cursor.rowid) || cursor.rowid < 0) throw domainError('SENSOR_QUERY_PAGE_INVALID', 'Query cursor is invalid.');
    cursorAt = observed.toISOString();
    cursorRowid = cursor.rowid;
  }
  // The retained index begins (terrarium_id,label,observed_at_utc). Scan a
  // bounded page per recorded label, then merge those small ordered candidates.
  // An enclosure-wide ORDER BY would sort its entire remaining history on every
  // page, making annual acquisition quadratic without a schema migration.
  const labels = database.prepare('SELECT DISTINCT label FROM sensor_events WHERE terrarium_id=? ORDER BY label').all(terrariumId);
  const statement = database.prepare('SELECT e.event_rowid AS rowid,e.*,g.range_end AS gap_range_end,g.reason AS gap_reason FROM sensor_canonical_events e LEFT JOIN sensor_gap_markers g USING(producer_id,generation_id,sequence) WHERE e.terrarium_id=? AND e.label=? AND e.observed_at_utc>=? AND e.observed_at_utc<? AND (e.observed_at_utc>? OR (e.observed_at_utc=? AND e.event_rowid>?)) ORDER BY e.observed_at_utc,e.event_rowid LIMIT ?');
  const lowerBound = cursorAt > start.toISOString() ? cursorAt : start.toISOString();
  const candidates = labels.flatMap(({ label }) => statement.all(terrariumId, label, lowerBound, end.toISOString(), cursorAt, cursorAt, cursorRowid, limit + 1));
  candidates.sort((left, right) => left.observed_at_utc < right.observed_at_utc ? -1 :
    left.observed_at_utc > right.observed_at_utc ? 1 : left.rowid - right.rowid);
  const canonicalRows = candidates.slice(0, limit + 1);
  const hasMore = canonicalRows.length > limit;
  const rows = canonicalRows.slice(0, limit).map(({ event_rowid: _eventRowid, ...row }) => row);
  const last = rows[rows.length - 1];
  return { rows, nextCursor: hasMore && last ? { observedAtUtc: last.observed_at_utc, rowid: last.rowid } : null };
}

module.exports = {
  historyNotReady,
  utcInstant,
  assertHistoryReadReady,
  listCanonicalEvents
};
