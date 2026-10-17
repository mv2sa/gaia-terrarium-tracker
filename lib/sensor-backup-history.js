'use strict';

const nodeFs = require('fs');
const { openDlaReadOnly } = require('./sensor-authority-dla/schema');
const { TERRARIUM_ID } = require('./resident-profile-schema');
const projectionModule = require('./sensor-logical-series-projection');

function domainError(code, message, status = 400, retryable = false) {
  return Object.assign(new Error(message), { code, status, retryable });
}

function normalizeThrownError(err, fallbackMessage, fallbackCode) {
  if (err instanceof Error) {
    if (!err.code) {
      err.code = fallbackCode;
    }
    return err;
  }
  const hasObjMessage = Boolean(err && typeof err === 'object' && typeof err.message === 'string');
  const message = hasObjMessage
    ? err.message
    : (err !== undefined && err !== null ? String(err) : fallbackMessage);
  const errObj = new Error(message);
  if (err !== undefined && err !== null) {
    errObj.cause = err;
  }
  const code = (err && typeof err === 'object' && typeof err.code === 'string') ? err.code : fallbackCode;
  errObj.code = code;
  return errObj;
}

function utcInstant(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(value)) {
    return null;
  }
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) {
    return null;
  }
  const expectedIso = value.includes('.') ? value : value.replace('Z', '.000Z');
  return date.toISOString() === expectedIso ? date : null;
}

function createBackupHistoryReader({
  dbPath,
  registry,
  backupCutoff,
  Database,
  fs = nodeFs
} = {}) {
  // 1. Validate dbPath
  if (typeof dbPath !== 'string' || !dbPath.trim() || !fs.existsSync(dbPath)) {
    throw domainError('SENSOR_BACKUP_DB_PATH_INVALID', 'A valid file path must be provided to createBackupHistoryReader.');
  }

  // 2. Validate registry and strict terrarium IDs (reject invalid, empty, whitespace-altered, duplicate IDs)
  if (!registry || typeof registry !== 'object' || Array.isArray(registry) || !Array.isArray(registry.terrariums) || registry.terrariums.length === 0) {
    throw domainError('SENSOR_BACKUP_REGISTRY_INVALID', 'A valid registry object with non-empty terrariums is required.');
  }

  const registeredIds = new Set();
  for (let i = 0; i < registry.terrariums.length; i++) {
    const t = registry.terrariums[i];
    if (!t || typeof t !== 'object' || Array.isArray(t)) {
      throw domainError('SENSOR_BACKUP_REGISTRY_INVALID', `Registry entry at index ${i} is invalid.`);
    }
    const id = t.id;
    if (typeof id !== 'string' || !id || id !== id.trim() || !TERRARIUM_ID.test(id)) {
      throw domainError('SENSOR_BACKUP_REGISTRY_INVALID', `Registry entry at index ${i} has an invalid or whitespace-altered terrarium ID.`);
    }
    if (registeredIds.has(id)) {
      throw domainError('SENSOR_BACKUP_REGISTRY_INVALID', `Duplicate terrarium ID in registry: ${id}`);
    }
    registeredIds.add(id);
  }

  // 3. Validate backupCutoff as canonical UTC
  const cutoffDate = utcInstant(backupCutoff);
  if (!cutoffDate) {
    throw domainError('SENSOR_BACKUP_CUTOFF_INVALID', 'Backup cutoff must be a canonical UTC ISO string.');
  }
  const canonicalCutoff = cutoffDate.toISOString();

  // 4. Validate Database constructor
  if (!Database || typeof Database !== 'function') {
    throw domainError('SENSOR_BACKUP_DATABASE_INVALID', 'Database constructor must be provided.');
  }

  // 5. Open DLA database using openDlaReadOnly (full schema validation, integrity/FK, canonical path, private modes)
  let db;
  try {
    db = openDlaReadOnly(dbPath, { Database, fs });
  } catch (err) {
    throw normalizeThrownError(err, 'Failed to open DLA database.', 'SENSOR_BACKUP_DLA_INVALID');
  }

  let isClosed = false;

  function assertNotClosed() {
    if (isClosed || !db || db.open === false) {
      throw domainError('SENSOR_BACKUP_READER_CLOSED', 'Backup history reader is closed.', 503);
    }
  }

  // Don't leak handles when resolver construction fails
  let baseResolver;
  try {
    baseResolver = projectionModule.createSensorLogicalProjectionResolver({
      database: db,
      sourceKind: 'backup-dla'
    });
  } catch (err) {
    const resolverErr = normalizeThrownError(err, 'Failed to initialize projection resolver.', 'SENSOR_BACKUP_RESOLVER_FAILED');
    try {
      db.close();
    } catch (closeErr) {
      resolverErr.cleanupError = normalizeThrownError(closeErr, 'Failed to close database after resolver failure.', 'SENSOR_BACKUP_CLOSE_FAILED');
    }
    throw resolverErr;
  }

  // Resolver wrappers must validate and reject unknown explicit terrarium IDs
  const logicalSeriesResolver = Object.freeze({
    resolveDescriptor(input) {
      assertNotClosed();
      if (input?.terrariumId !== undefined) {
        if (typeof input.terrariumId !== 'string' || !input.terrariumId.trim()) {
          throw domainError('SENSOR_TERRARIUM_REQUIRED', 'Explicit terrarium id is required.');
        }
        if (!registeredIds.has(input.terrariumId)) {
          throw domainError('SENSOR_TERRARIUM_UNKNOWN', `Unknown terrarium id: "${input.terrariumId}".`);
        }
      }
      return baseResolver.resolveDescriptor(input);
    },
    listLogicalSeries(input) {
      assertNotClosed();
      if (input?.terrariumId !== undefined) {
        if (typeof input.terrariumId !== 'string' || !registeredIds.has(input.terrariumId)) {
          throw domainError('SENSOR_TERRARIUM_UNKNOWN', `Unknown terrarium id: "${input.terrariumId}".`);
        }
      }
      return baseResolver.listLogicalSeries(input);
    }
  });

  function listEvents({ terrariumId, from, to, limit = 1000, cursor = null } = {}) {
    assertNotClosed();

    // 1. Validate terrariumId
    if (typeof terrariumId !== 'string' || !terrariumId) {
      throw domainError('SENSOR_TERRARIUM_REQUIRED', 'Explicit terrarium id is required.');
    }
    if (!registeredIds.has(terrariumId)) {
      throw domainError('SENSOR_TERRARIUM_UNKNOWN', 'Unknown terrarium id.');
    }

    // 2. Validate range
    const start = utcInstant(from);
    const end = utcInstant(to);
    if (!start || !end || end <= start || end - start > 366 * 86400000) {
      throw domainError('SENSOR_QUERY_RANGE_INVALID', 'Query range is invalid.');
    }

    // 3. Validate pagination limit
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000) {
      throw domainError('SENSOR_QUERY_PAGE_INVALID', 'Query pagination is invalid.');
    }

    // 4. Validate cursor (key order is not semantically significant, but reject extra or missing keys)
    let cursorAt = start.toISOString();
    let cursorRowid = -1;

    if (cursor !== null) {
      if (!cursor || typeof cursor !== 'object' || Array.isArray(cursor)) {
        throw domainError('SENSOR_QUERY_PAGE_INVALID', 'Query cursor is invalid.');
      }
      const keys = Object.keys(cursor);
      if (keys.length !== 2 || !('observedAtUtc' in cursor) || !('rowid' in cursor)) {
        throw domainError('SENSOR_QUERY_PAGE_INVALID', 'Query cursor is invalid.');
      }
      const observed = utcInstant(cursor.observedAtUtc);
      if (!observed || !Number.isSafeInteger(cursor.rowid) || cursor.rowid < 0) {
        throw domainError('SENSOR_QUERY_PAGE_INVALID', 'Query cursor is invalid.');
      }
      cursorAt = observed.toISOString();
      cursorRowid = cursor.rowid;
    }

    // 5. Only after all range, limit, and cursor inputs are validated, check if terrarium has producers
    const hasProducer = db.prepare('SELECT 1 FROM sensor_producers WHERE terrarium_id=?').get(terrariumId);
    if (!hasProducer) {
      return { rows: [], nextCursor: null };
    }

    const sql = `
      SELECT e.event_rowid AS rowid, e.*, g.range_end AS gap_range_end, g.reason AS gap_reason
      FROM sensor_events e
      LEFT JOIN sensor_gap_markers g USING(producer_id, generation_id, sequence)
      WHERE e.terrarium_id = ?
        AND e.observed_at_utc >= ?
        AND e.observed_at_utc < ?
        AND (e.observed_at_utc > ? OR (e.observed_at_utc = ? AND e.event_rowid > ?))
        AND NOT EXISTS (
          SELECT 1 FROM sensor_migration_premap_exclusions x
          WHERE x.producer_id = e.producer_id
            AND x.generation_id = e.generation_id
            AND x.sequence = e.sequence
        )
      ORDER BY e.observed_at_utc, e.event_rowid
      LIMIT ?
    `;

    // Use safeIntegers(true) to ensure huge 64-bit rowids are never rounded before bounds check
    const stmt = db.prepare(sql).safeIntegers(true);
    const canonicalRows = stmt.all(
      terrariumId,
      start.toISOString(),
      end.toISOString(),
      cursorAt,
      cursorAt,
      cursorRowid,
      limit + 1
    );

    const hasMore = canonicalRows.length > limit;
    const rawSlice = canonicalRows.slice(0, limit);

    const MAX_SAFE = BigInt(Number.MAX_SAFE_INTEGER);
    const MIN_SAFE = BigInt(Number.MIN_SAFE_INTEGER);

    const rows = rawSlice.map(({ event_rowid: _eventRowid, ...row }) => {
      const rawRowid = row.rowid;
      if (typeof rawRowid !== 'bigint' || rawRowid < 0n || rawRowid > MAX_SAFE) {
        throw domainError('SENSOR_HISTORY_INVALID_ROW', 'Rowid must be a safe non-negative integer.');
      }
      row.rowid = Number(rawRowid);

      // Check EVERY BigInt field before number conversion against MIN_SAFE/MAX_SAFE
      for (const key of Object.keys(row)) {
        const val = row[key];
        if (typeof val === 'bigint') {
          if (val < MIN_SAFE || val > MAX_SAFE) {
            throw domainError('SENSOR_HISTORY_INVALID_ROW', `Integer field "${key}" exceeds safe integer range.`);
          }
          row[key] = Number(val);
        }
      }

      return row;
    });

    const last = rows[rows.length - 1];
    const nextCursor = hasMore && last
      ? { observedAtUtc: last.observed_at_utc, rowid: last.rowid }
      : null;

    return { rows, nextCursor };
  }

  function historyPresence({ probes } = {}) {
    assertNotClosed();

    if (!Array.isArray(probes) || probes.length > 8) {
      throw domainError('SENSOR_HISTORY_PRESENCE_INPUT_INVALID', 'At most eight probes are allowed.');
    }

    const seenChannels = new Set();
    const seenScopes = new Set();

    const normalized = probes.map((probe, index) => {
      if (!probe || typeof probe !== 'object' || Array.isArray(probe) || !Number.isSafeInteger(probe.channel) || probe.channel < 0 || probe.channel > 7) {
        throw domainError('SENSOR_HISTORY_PRESENCE_INPUT_INVALID', `Probe ${index} is invalid.`);
      }

      const terrarium = typeof probe.terrarium === 'string' ? probe.terrarium.trim() : '';
      const label = typeof probe.label === 'string' ? probe.label.trim() : '';

      if (!terrarium || !label) {
        throw domainError('SENSOR_HISTORY_PRESENCE_INPUT_INVALID', `Probe ${index} has an invalid terrarium or label.`);
      }

      if (!registeredIds.has(terrarium)) {
        throw domainError('SENSOR_TERRARIUM_UNKNOWN', `Probe ${index} has an unknown terrarium id.`);
      }

      const scope = `${terrarium}\u0000${label}`;
      if (seenChannels.has(probe.channel) || seenScopes.has(scope)) {
        throw domainError('SENSOR_HISTORY_PRESENCE_INPUT_INVALID', 'Probe channels and scopes must be unique.');
      }

      seenChannels.add(probe.channel);
      seenScopes.add(scope);

      const sql = `
        SELECT observed_at_utc
        FROM sensor_events e
        WHERE e.terrarium_id = ?
          AND e.label = ?
          AND e.event_type = 'reading'
          AND NOT EXISTS (
            SELECT 1 FROM sensor_migration_premap_exclusions x
            WHERE x.producer_id = e.producer_id
              AND x.generation_id = e.generation_id
              AND x.sequence = e.sequence
          )
        ORDER BY e.observed_at_utc DESC, e.sequence DESC
        LIMIT 1
      `;

      const row = db.prepare(sql).get(terrarium, label);
      return {
        ...probe,
        terrarium,
        label,
        has_history: Boolean(row),
        last: row ? row.observed_at_utc : null
      };
    });

    return { probes: normalized };
  }

  function listLogicalSeries(input) {
    assertNotClosed();
    return logicalSeriesResolver.listLogicalSeries(input);
  }

  function close() {
    if (isClosed || !db || db.open === false) {
      isClosed = true;
      return;
    }
    let didThrow = false;
    let closeErr = null;
    try {
      db.close();
    } catch (err) {
      didThrow = true;
      closeErr = err;
    }
    if (didThrow) {
      const failure = closeErr instanceof Error ? closeErr : new Error(String(closeErr || 'Database close failed'));
      throw failure;
    }
    if (db.open !== false) {
      throw new Error('Database handle remained open after close call.');
    }
    isClosed = true;
  }

  const readiness = Object.freeze({
    historicalReadReady: true,
    liveIngestReady: false,
    hardwareReady: false,
    backupCutoff: canonicalCutoff
  });

  return {
    listEvents,
    historyPresence,
    logicalSeriesResolver,
    listLogicalSeries,
    readiness,
    close
  };
}

module.exports = {
  createBackupHistoryReader,
  utcInstant
};
