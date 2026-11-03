'use strict';

const { domainError } = require('./sensor-authority-domain');
const {
  historyNotReady,
  assertHistoryReadReady: assertHistoryStoreReadReady,
  listCanonicalEvents
} = require('./sensor-authority-history-reader');
const { schemaFingerprint, expectedV10Fingerprint } = require('./sensor-authority-schema-v10');
const { createSensorLogicalProjectionResolver } = require('./sensor-logical-series-projection');

function createSensorHistoryReadSession({
  database,
  terrariumIds,
  validateTerrarium,
  assertEpochUnchanged = () => {},
  ownsDatabase = true
} = {}) {
  if (!database || typeof database.prepare !== 'function') {
    throw historyNotReady('Sensor authority database unavailable.');
  }
  if (typeof database.pragma !== 'function') {
    throw historyNotReady('Sensor authority database handle is invalid.');
  }

  const queryOnly = database.pragma('query_only', { simple: true });
  if (queryOnly !== 1) {
    throw historyNotReady('Snapshot database is not query_only.');
  }

  const userVersion = database.pragma('user_version', { simple: true });
  if (userVersion !== 10) {
    throw historyNotReady('Sensor authority schema is not V10.');
  }

  const currentFingerprint = schemaFingerprint(database);
  const expectedFingerprint = expectedV10Fingerprint();
  if (JSON.stringify(currentFingerprint) !== JSON.stringify(expectedFingerprint)) {
    throw historyNotReady('Sensor authority V10 fingerprint is invalid.');
  }

  assertHistoryStoreReadReady(database);

  const allowedTerrariumIds = new Set(
    Array.isArray(terrariumIds)
      ? terrariumIds
      : (terrariumIds && typeof terrariumIds[Symbol.iterator] === 'function' ? Array.from(terrariumIds) : [])
  );

  const effectiveValidateTerrarium = id => {
    if (!allowedTerrariumIds.has(id)) return false;
    if (typeof validateTerrarium === 'function') {
      return Boolean(validateTerrarium(id));
    }
    return true;
  };

  const logicalSeriesResolver = createSensorLogicalProjectionResolver({
    database,
    defaultVersion: 2
  });

  let closed = false;

  function listEvents(input) {
    if (closed) {
      throw domainError('SENSOR_HISTORY_SESSION_CLOSED', 'Sensor history read session is closed.', true);
    }
    assertEpochUnchanged();
    return listCanonicalEvents(database, {
      ...input,
      validateTerrarium: effectiveValidateTerrarium
    });
  }

  function close() {
    if (closed) return;
    closed = true;
    let epochError = null;
    try {
      assertEpochUnchanged();
    } catch (err) {
      epochError = err;
    }
    let dbError = null;
    if (ownsDatabase && typeof database.close === 'function') {
      try {
        database.close();
      } catch (err) {
        dbError = err;
      }
    }
    if (epochError) throw epochError;
    if (dbError) throw dbError;
  }

  return Object.freeze({
    listEvents,
    logicalSeriesResolver,
    close
  });
}

module.exports = {
  createSensorHistoryReadSession
};
