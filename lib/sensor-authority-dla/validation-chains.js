'use strict';

const { createGenericValidationError } = require('./errors');
const { canonicalBytes, sha256 } = require('../sensor-logical-series-canonical');
const { checkLogicalReplay } = require('./validation-guard-logical');

function checkNameEventsChain(db, series) {
  const seriesId = series.series_id;
  const currentNameVersion = Number(series.name_version);

  const stmt = db.prepare(
    'SELECT event_id, operation_id, series_id, prior_name, new_name, prior_version, new_version, request_sha256, created_at_ms, entry_sha256 ' +
    'FROM sensor_logical_name_events WHERE series_id=? ORDER BY new_version ASC, event_id ASC'
  ).safeIntegers(true);

  let expectedVersion = 1;
  for (const e of stmt.iterate(seriesId)) {
    const priorVer = Number(e.prior_version);
    const newVer = Number(e.new_version);

    if (priorVer !== expectedVersion || newVer !== expectedVersion + 1) {
      throw createGenericValidationError({
        check: 'name_events_chain',
        table: 'sensor_logical_name_events',
        message: 'Name event chain broken',
        ids: { seriesId, eventId: e.event_id }
      });
    }

    if (e.prior_name === e.new_name) {
      throw createGenericValidationError({
        check: 'name_events_chain',
        table: 'sensor_logical_name_events',
        message: 'Name event prior_name cannot equal new_name',
        ids: { seriesId, eventId: e.event_id }
      });
    }

    const payload = {
      event_id: e.event_id,
      operation_id: e.operation_id,
      series_id: e.series_id,
      prior_name: e.prior_name,
      new_name: e.new_name,
      prior_version: priorVer,
      new_version: newVer,
      request_sha256: e.request_sha256,
      created_at_ms: Number(e.created_at_ms)
    };

    const computed = sha256(canonicalBytes(payload));
    if (computed !== e.entry_sha256) {
      throw createGenericValidationError({
        check: 'name_events_hash',
        table: 'sensor_logical_name_events',
        message: 'Invalid name event entry_sha256',
        ids: { seriesId, eventId: e.event_id }
      });
    }

    expectedVersion = newVer;
  }

  if (expectedVersion === 1 && currentNameVersion !== 1) {
    throw createGenericValidationError({ check: 'name_events_chain', table: 'sensor_logical_name_events',
      message: `Series has name_version ${currentNameVersion} but no name events`, ids: { seriesId } });
  }
  if (expectedVersion !== currentNameVersion) {
    throw createGenericValidationError({
      check: 'name_events_tip',
      table: 'sensor_logical_name_events',
      message: 'Name event chain tip does not match series name_version',
      ids: { seriesId }
    });
  }
}

function checkPurposeEventsChain(db, series) {
  const seriesId = series.series_id;
  const currentPurposeVersion = Number(series.purpose_version);

  const stmt = db.prepare(
    'SELECT event_id, operation_id, series_id, prior_purpose, new_purpose, prior_version, new_version, request_sha256, created_at_ms, entry_sha256 ' +
    'FROM sensor_logical_purpose_events WHERE series_id=? ORDER BY new_version ASC, event_id ASC'
  ).safeIntegers(true);

  let expectedVersion = 1;
  for (const e of stmt.iterate(seriesId)) {
    const priorVer = Number(e.prior_version);
    const newVer = Number(e.new_version);

    if (priorVer !== expectedVersion || newVer !== expectedVersion + 1) {
      throw createGenericValidationError({
        check: 'purpose_events_chain',
        table: 'sensor_logical_purpose_events',
        message: 'Purpose event chain broken',
        ids: { seriesId, eventId: e.event_id }
      });
    }

    if (e.prior_purpose === e.new_purpose) {
      throw createGenericValidationError({
        check: 'purpose_events_chain',
        table: 'sensor_logical_purpose_events',
        message: 'Purpose event prior_purpose cannot equal new_purpose',
        ids: { seriesId, eventId: e.event_id }
      });
    }

    const payload = {
      event_id: e.event_id,
      operation_id: e.operation_id,
      series_id: e.series_id,
      prior_purpose: e.prior_purpose,
      new_purpose: e.new_purpose,
      prior_version: priorVer,
      new_version: newVer,
      request_sha256: e.request_sha256,
      created_at_ms: Number(e.created_at_ms)
    };

    const computed = sha256(canonicalBytes(payload));
    if (computed !== e.entry_sha256) {
      throw createGenericValidationError({
        check: 'purpose_events_hash',
        table: 'sensor_logical_purpose_events',
        message: 'Invalid purpose event entry_sha256',
        ids: { seriesId, eventId: e.event_id }
      });
    }

    expectedVersion = newVer;
  }

  if (expectedVersion === 1 && currentPurposeVersion !== 1) {
    throw createGenericValidationError({ check: 'purpose_events_chain', table: 'sensor_logical_purpose_events',
      message: `Series has purpose_version ${currentPurposeVersion} but no purpose events`, ids: { seriesId } });
  }
  if (expectedVersion !== currentPurposeVersion) {
    throw createGenericValidationError({
      check: 'purpose_events_tip',
      table: 'sensor_logical_purpose_events',
      message: 'Purpose event chain tip does not match series purpose_version',
      ids: { seriesId }
    });
  }
}

function checkPurposeRequestsAndEvents(db) {
  const reqStmt = db.prepare(
    'SELECT operation_id, series_id, base_purpose_version, purpose, request_blob, request_sha256, result, purpose_version, created_at_ms ' +
    'FROM sensor_logical_purpose_requests'
  ).safeIntegers(true);

  const eventFindStmt = db.prepare(
    'SELECT event_id, operation_id, series_id, prior_purpose, new_purpose, prior_version, new_version, request_sha256, created_at_ms ' +
    'FROM sensor_logical_purpose_events WHERE operation_id=?'
  ).safeIntegers(true);

  let updatedReqCount = 0;

  for (const r of reqStmt.iterate()) {
    const baseVer = Number(r.base_purpose_version);
    const purpVer = Number(r.purpose_version);

    if (r.result === 'no_change') {
      if (baseVer !== purpVer) {
        throw createGenericValidationError({
          check: 'purpose_request_versions',
          table: 'sensor_logical_purpose_requests',
          message: 'Purpose request with no_change must preserve purpose version',
          ids: { operationId: r.operation_id, seriesId: r.series_id }
        });
      }
      const existingEvt = eventFindStmt.get(r.operation_id);
      if (existingEvt) {
        throw createGenericValidationError({
          check: 'purpose_request_no_event',
          table: 'sensor_logical_purpose_requests',
          message: 'no_change purpose request must not produce purpose event',
          ids: { operationId: r.operation_id, seriesId: r.series_id }
        });
      }
    } else {
      updatedReqCount += 1;
      const evt = eventFindStmt.get(r.operation_id);
      if (!evt) {
        throw createGenericValidationError({
          check: 'purpose_request_missing_event',
          table: 'sensor_logical_purpose_requests',
          message: 'Updated purpose request missing matching purpose event',
          ids: { operationId: r.operation_id, seriesId: r.series_id }
        });
      }

      if (
        evt.series_id !== r.series_id ||
        evt.request_sha256 !== r.request_sha256 ||
        Number(evt.prior_version) !== baseVer ||
        Number(evt.new_version) !== purpVer ||
        evt.new_purpose !== r.purpose ||
        Number(evt.created_at_ms) !== Number(r.created_at_ms)
      ) {
        throw createGenericValidationError({
          check: 'purpose_request_event_mismatch',
          table: 'sensor_logical_purpose_requests',
          message: 'Purpose event fields do not match purpose request',
          ids: { operationId: r.operation_id, seriesId: r.series_id, eventId: evt.event_id }
        });
      }
    }
  }

  const totalEventsCount = db.prepare('SELECT COUNT(*) AS cnt FROM sensor_logical_purpose_events').get().cnt;
  if (Number(totalEventsCount) !== updatedReqCount) {
    throw createGenericValidationError({
      check: 'purpose_events_unmatched',
      table: 'sensor_logical_purpose_events',
      message: 'Purpose events count does not match updated purpose requests count'
    });
  }
}

function checkNameReservations(db) {
  const stmt = db.prepare(
    'SELECT r.series_id, r.terrarium_id, r.name, s.terrarium_id AS s_terrarium_id ' +
    'FROM sensor_logical_name_reservations r ' +
    'LEFT JOIN sensor_logical_series s ON s.series_id = r.series_id'
  ).safeIntegers(true);

  for (const row of stmt.iterate()) {
    if (!row.s_terrarium_id) {
      throw createGenericValidationError({
        check: 'name_reservations_series',
        table: 'sensor_logical_name_reservations',
        message: 'Name reservation references missing series',
        ids: { seriesId: row.series_id }
      });
    }
    if (row.terrarium_id !== row.s_terrarium_id) {
      throw createGenericValidationError({
        check: 'name_reservations_terrarium',
        table: 'sensor_logical_name_reservations',
        message: 'Name reservation terrarium does not match series terrarium',
        ids: { seriesId: row.series_id }
      });
    }
  }
}

function checkRenameRequests(db) {
  const reqStmt = db.prepare(
    'SELECT operation_id, series_id, request_sha256, result, name, name_version, created_at_ms ' +
    'FROM sensor_logical_rename_requests'
  ).safeIntegers(true);

  const eventFindStmt = db.prepare(
    'SELECT event_id, operation_id, series_id, new_name, new_version, request_sha256 ' +
    'FROM sensor_logical_name_events WHERE operation_id=?'
  ).safeIntegers(true);

  for (const r of reqStmt.iterate()) {
    if (r.result === 'no_change') {
      const existingEvt = eventFindStmt.get(r.operation_id);
      if (existingEvt) {
        throw createGenericValidationError({
          check: 'rename_request_no_event',
          table: 'sensor_logical_rename_requests',
          message: 'no_change rename request must not produce name event',
          ids: { operationId: r.operation_id, seriesId: r.series_id }
        });
      }
    } else {
      const evt = eventFindStmt.get(r.operation_id);
      if (!evt) {
        throw createGenericValidationError({
          check: 'rename_request_missing_event',
          table: 'sensor_logical_rename_requests',
          message: 'Renamed request missing matching name event',
          ids: { operationId: r.operation_id, seriesId: r.series_id }
        });
      }
      if (
        evt.series_id !== r.series_id ||
        evt.new_name !== r.name ||
        Number(evt.new_version) !== Number(r.name_version) ||
        evt.request_sha256 !== r.request_sha256
      ) {
        throw createGenericValidationError({
          check: 'rename_request_event_mismatch',
          table: 'sensor_logical_rename_requests',
          message: 'Name event fields do not match rename request',
          ids: { operationId: r.operation_id, seriesId: r.series_id, eventId: evt.event_id }
        });
      }
    }
  }
}

function checkSeriesChains(db) {
  const stmt = db.prepare(
    'SELECT series_id, terrarium_id, name, purpose, name_version, purpose_version FROM sensor_logical_series'
  ).safeIntegers(true);

  for (const s of stmt.iterate()) {
    checkNameEventsChain(db, s);
    checkPurposeEventsChain(db, s);
  }

  checkPurposeRequestsAndEvents(db);
  checkNameReservations(db);
  checkRenameRequests(db);
  checkLogicalReplay(db);
}

module.exports = {
  checkNameEventsChain,
  checkPurposeEventsChain,
  checkPurposeRequestsAndEvents,
  checkNameReservations,
  checkRenameRequests,
  checkSeriesChains
};
