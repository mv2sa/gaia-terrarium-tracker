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
  const heldPages = new Map();
  const HELD_PAGE_LIMIT = 2;

  function canonicalRequestKey(input) {
    try {
      if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
      const proto = Object.getPrototypeOf(input);
      if (proto !== Object.prototype && proto !== null) return null;
      const descriptors = Object.getOwnPropertyDescriptors(input);
      const allowed = new Set(['terrariumId', 'from', 'to', 'limit', 'cursor']);
      if (Reflect.ownKeys(descriptors).some(key => typeof key !== 'string' || !allowed.has(key))) return null;
      for (const descriptor of Object.values(descriptors)) {
        if (!Object.hasOwn(descriptor, 'value') || !descriptor.enumerable) return null;
      }
      const values = Object.fromEntries(Object.entries(descriptors).map(([key, descriptor]) => [key, descriptor.value]));
      if (typeof values.terrariumId !== 'string' || !values.terrariumId ||
          typeof values.from !== 'string' || typeof values.to !== 'string') return null;
      const limit = values.limit === undefined ? 1000 : values.limit;
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000) return null;
      let cursor = values.cursor;
      if (cursor === undefined || cursor === null) cursor = null;
      else {
        if (!cursor || typeof cursor !== 'object' || Array.isArray(cursor)) return null;
        const cursorProto = Object.getPrototypeOf(cursor);
        const foreignPlainCursor = cursorProto && Object.getPrototypeOf(cursorProto) === null &&
          Object.getOwnPropertyDescriptor(cursorProto, 'constructor')?.value?.name === 'Object';
        if (cursorProto !== Object.prototype && cursorProto !== null && !foreignPlainCursor) return null;
        const cursorDescriptors = Object.getOwnPropertyDescriptors(cursor);
        if (Reflect.ownKeys(cursorDescriptors).length !== 2 ||
            Reflect.ownKeys(cursorDescriptors).some((key, index) =>
              key !== ['observedAtUtc', 'rowid'][index])) return null;
        const observed = cursorDescriptors.observedAtUtc;
        const rowid = cursorDescriptors.rowid;
        if (!observed || !rowid || !Object.hasOwn(observed, 'value') || !observed.enumerable ||
            !Object.hasOwn(rowid, 'value') || !rowid.enumerable ||
            typeof observed.value !== 'string' || !Number.isFinite(Date.parse(observed.value)) ||
            !Number.isSafeInteger(rowid.value) || rowid.value < 0) return null;
        cursor = { observedAtUtc: observed.value, rowid: rowid.value };
      }
      return JSON.stringify([values.terrariumId, values.from, values.to, limit, cursor]);
    } catch (_) {
      return null;
    }
  }

  function readReuseState() {
    try {
      const dataVersion = database.pragma('data_version', { simple: true });
      const totalChanges = database.prepare('SELECT total_changes() AS total_changes').get()?.total_changes;
      const mainSchemaVersion = database.pragma('main.schema_version', { simple: true });
      const tempSchemaVersion = database.pragma('temp.schema_version', { simple: true });
      const counters = [dataVersion, totalChanges, mainSchemaVersion, tempSchemaVersion];
      if (!counters.every(value => Number.isSafeInteger(value) && value >= 0)) return null;
      return counters;
    } catch (_) {
      return null;
    }
  }

  function clonePage(page) {
    return { rows: structuredClone(page.rows), nextCursor: page.nextCursor == null ? null : structuredClone(page.nextCursor) };
  }

  function listEvents(input) {
    if (closed) {
      throw domainError('SENSOR_HISTORY_SESSION_CLOSED', 'Sensor history read session is closed.', true);
    }
    assertEpochUnchanged();
    const requestKey = canonicalRequestKey(input);
    const request = { ...input };
    let validateForRead = effectiveValidateTerrarium;
    let before = requestKey === null ? null : readReuseState();
    for (const [key, entry] of heldPages) {
      if (key === requestKey && before && JSON.stringify(entry.state) === JSON.stringify(before)) {
        heldPages.delete(key);
        const terrariumId = request.terrariumId;
        let allowed;
        try { allowed = effectiveValidateTerrarium(terrariumId); }
        catch (error) { heldPages.clear(); throw error; }
        if (!allowed) {
          heldPages.clear();
          throw domainError('SENSOR_TERRARIUM_UNKNOWN', 'Unknown terrarium id.');
        }
        // Validation may write to SQLite or mutate the shared cursor. Preserve its
        // single invocation and the reader's copied-argument ordering on fallback.
        validateForRead = id => id === terrariumId;
        const sameRequest = canonicalRequestKey(request) === requestKey;
        before = readReuseState();
        if (sameRequest && before && JSON.stringify(entry.state) === JSON.stringify(before)) return clonePage(entry.page);
        break;
      }
      if (!before || JSON.stringify(entry.state) !== JSON.stringify(before)) heldPages.delete(key);
    }
    if (requestKey !== null) heldPages.delete(requestKey);
    let page;
    try {
      page = listCanonicalEvents(database, {
        ...request,
        validateTerrarium: validateForRead
      });
    } catch (error) {
      heldPages.clear();
      throw error;
    }
    const after = requestKey === null ? null : readReuseState();
    if (!closed && before && after && JSON.stringify(before) === JSON.stringify(after) &&
        canonicalRequestKey(request) === requestKey) {
      heldPages.set(requestKey, { page: clonePage(page), state: after });
      while (heldPages.size > HELD_PAGE_LIMIT) heldPages.delete(heldPages.keys().next().value);
    }
    return page;
  }

  function close() {
    if (closed) return;
    heldPages.clear();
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
