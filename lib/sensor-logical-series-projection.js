'use strict';

const { validateDlaSchema } = require('./sensor-authority-dla/schema');

function projectionError(code, message, status = 400, retryable = false) {
  return Object.assign(new Error(message), { code, status, retryable });
}

function parseProjectionVersion(input, defaultVersion) {
  if (input === undefined) return defaultVersion;
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    throw projectionError('SENSOR_LOGICAL_PROJECTION_VERSION_INVALID', 'Invalid sensor logical projection version.');
  }
  const { version } = input;
  if (version === undefined) return defaultVersion;
  if (version === 1) return 1;
  if (version === 2) return 2;
  throw projectionError('SENSOR_LOGICAL_PROJECTION_VERSION_INVALID', 'Invalid sensor logical projection version.');
}

function getUserVersion(db) {
  if (typeof db.pragma === 'function') {
    return db.pragma('user_version', { simple: true });
  }
  const row = db.prepare('PRAGMA user_version').get();
  return row?.user_version;
}

function isReadOnlyFileHandle(db) {
  if (!db || typeof db.pragma !== 'function') return false;
  if (db.readonly !== true) return false;
  if (!db.name || db.name === ':memory:' || db.memory === true) return false;
  return db.pragma('query_only', { simple: true }) === 1;
}

function assertV2Available(db, sourceKind) {
  if (sourceKind === 'backup-dla') {
    if (isReadOnlyFileHandle(db)) {
      try {
        validateDlaSchema(db, { checkIntegrity: false, checkForeignKeys: false });
        return;
      } catch (_) {
        // fall through to throw
      }
    }
    throw projectionError('SENSOR_LOGICAL_PROJECTION_V2_UNAVAILABLE', 'Sensor logical series projection v2 is unavailable.', 400, false);
  }
  const version = getUserVersion(db);
  if (typeof version !== 'number' || version < 10) {
    throw projectionError('SENSOR_LOGICAL_PROJECTION_V2_UNAVAILABLE', 'Sensor logical series projection v2 is unavailable.', 400, false);
  }
}

function createSensorLogicalProjectionResolver({ database, openDatabase, sourceKind, defaultVersion = 1 } = {}) {
  function withDatabase(callback) {
    let db = database;
    let shouldClose = false;
    if (!db && typeof openDatabase === 'function') { db = openDatabase(); shouldClose = Boolean(db); }
    if (!db || typeof db.prepare !== 'function') throw projectionError('SENSOR_AUTHORITY_DISABLED', 'Sensor authority database unavailable.', 503, true);
    try { return callback(db); }
    finally {
      if (shouldClose && typeof db.close === 'function') {
        try { db.close(); } catch (_) { /* close failure cannot change the completed read */ }
      }
    }
  }

  function resolveDescriptor(input) {
    const version = parseProjectionVersion(input, defaultVersion);
    return withDatabase(db => {
      if (version === 2) {
        assertV2Available(db, sourceKind);
      }
      const producerId = input?.producerId;
      const terrariumId = input?.terrariumId;
      const recordedLabel = input?.recordedLabel;

      if (producerId) {
        const row = version === 2
          ? db.prepare(`
              SELECT s.series_id, s.name, s.purpose, s.purpose_version, s.recorded_label
              FROM sensor_logical_memberships m
              JOIN sensor_logical_series s ON s.series_id = m.series_id
              WHERE m.producer_id = ?
            `).get(producerId)
          : db.prepare(`
              SELECT s.series_id, s.name, s.purpose, s.recorded_label
              FROM sensor_logical_memberships m
              JOIN sensor_logical_series s ON s.series_id = m.series_id
              WHERE m.producer_id = ?
            `).get(producerId);
        if (!row) {
          throw projectionError('SENSOR_LOGICAL_SERIES_UNRESOLVED', `Unresolved sensor logical series for producer "${producerId}".`, 404);
        }
        if (version === 2) {
          return {
            series_id: row.series_id,
            name: row.name,
            purpose: row.purpose,
            purpose_version: row.purpose_version,
            recorded_label: row.recorded_label,
            metadata_status: 'resolved'
          };
        }
        return {
          series_id: row.series_id,
          name: row.name,
          purpose: row.purpose,
          recorded_label: row.recorded_label,
          metadata_status: 'resolved'
        };
      }
      if (terrariumId && recordedLabel) {
        const row = version === 2
          ? db.prepare(`
              SELECT series_id, name, purpose, purpose_version, recorded_label
              FROM sensor_logical_series
              WHERE terrarium_id = ? AND recorded_label = ?
            `).get(terrariumId, recordedLabel)
          : db.prepare(`
              SELECT series_id, name, purpose, recorded_label
              FROM sensor_logical_series
              WHERE terrarium_id = ? AND recorded_label = ?
            `).get(terrariumId, recordedLabel);
        if (!row) {
          throw projectionError('SENSOR_LOGICAL_SERIES_UNRESOLVED', `Unresolved sensor logical series for "${terrariumId}/${recordedLabel}".`, 404);
        }
        if (version === 2) {
          return {
            series_id: row.series_id,
            name: row.name,
            purpose: row.purpose,
            purpose_version: row.purpose_version,
            recorded_label: row.recorded_label,
            metadata_status: 'resolved'
          };
        }
        return {
          series_id: row.series_id,
          name: row.name,
          purpose: row.purpose,
          recorded_label: row.recorded_label,
          metadata_status: 'resolved'
        };
      }
      throw projectionError('SENSOR_LOGICAL_SERIES_UNRESOLVED', 'Scope or producer identity required for descriptor resolution.');
    });
  }

  function listLogicalSeries(input) {
    const version = parseProjectionVersion(input, defaultVersion);
    return withDatabase(db => {
      if (version === 2) {
        assertV2Available(db, sourceKind);
        return {
          contract_version: 'sensor-logical-series-browser-v2',
          series: db.prepare("SELECT series_id,terrarium_id,recorded_label,name,purpose,name_version,status,purpose_version FROM sensor_logical_series WHERE status<>'staged' ORDER BY terrarium_id,name,series_id").all()
        };
      }
      return {
        contract_version: 'sensor-logical-series-browser-v1',
        series: db.prepare("SELECT series_id,terrarium_id,recorded_label,name,purpose,name_version,status FROM sensor_logical_series WHERE status<>'staged' ORDER BY terrarium_id,name,series_id").all()
      };
    });
  }

  return Object.freeze({
    resolveDescriptor,
    listLogicalSeries
  });
}

module.exports = {
  createSensorLogicalProjectionResolver
};
