'use strict';

const { ERROR_CODES, createR1Error } = require('./errors');

const LOGICAL_SERIES_COLUMNS = 'series_id,terrarium_id,recorded_label,name,purpose,name_version,status,created_at_ms,updated_at_ms,purpose_version';
const PURPOSE_REQUEST_COLUMNS = 'operation_id,series_id,base_purpose_version,purpose,request_blob,request_sha256,result,purpose_version,created_at_ms';
const PURPOSE_EVENT_COLUMNS = 'event_id,operation_id,series_id,prior_purpose,new_purpose,prior_version,new_version,request_sha256,created_at_ms,entry_sha256';

function rowsMatchByColumns(expectedRows, actualRows, columns) {
  if (expectedRows.length !== actualRows.length) return false;
  for (let index = 0; index < expectedRows.length; index += 1) {
    for (const column of columns.split(',')) {
      const expected = expectedRows[index][column];
      const actual = actualRows[index][column];
      if (Buffer.isBuffer(expected) && Buffer.isBuffer(actual)) {
        if (!expected.equals(actual)) return false;
      } else if (expected !== actual) {
        return false;
      }
    }
  }
  return true;
}

function initialPurposeStates(seriesRows, requestRows, eventRows) {
  const states = new Map();
  for (const series of seriesRows) {
    if (series.status === 'staged') {
      throw createR1Error(ERROR_CODES.R1_MATERIALIZATION_FAILED, `Logical series ${series.series_id} is staged; refusing historical materialization.`, 409);
    }
    const requests = requestRows.filter(row => row.series_id === series.series_id);
    const events = eventRows.filter(row => row.series_id === series.series_id);
    if (requests.length === 0 && events.length === 0) {
      if (series.purpose_version !== 1) {
        throw createR1Error(ERROR_CODES.R1_MATERIALIZATION_FAILED, `Logical series ${series.series_id} has no purpose history for version ${series.purpose_version}.`, 409);
      }
      states.set(series.series_id, { purpose: series.purpose, version: series.purpose_version });
      continue;
    }
    let version = Number.POSITIVE_INFINITY;
    for (const row of requests) version = Math.min(version, row.base_purpose_version);
    for (const row of events) version = Math.min(version, row.prior_version);
    const firstEvent = events.find(row => row.prior_version === version);
    const firstNoChange = requests.find(row => row.base_purpose_version === version && row.result === 'no_change');
    const purpose = firstEvent ? firstEvent.prior_purpose : firstNoChange && firstNoChange.purpose;
    if (typeof purpose !== 'string') {
      throw createR1Error(ERROR_CODES.R1_MATERIALIZATION_FAILED, `Logical series ${series.series_id} has no valid historical purpose seed.`, 409);
    }
    if ((firstEvent && firstNoChange && firstEvent.prior_purpose !== firstNoChange.purpose) ||
        events.filter(row => row.prior_version === version).some(row => row.prior_purpose !== purpose) ||
        requests.filter(row => row.base_purpose_version === version && row.result === 'no_change').some(row => row.purpose !== purpose)) {
      throw createR1Error(ERROR_CODES.R1_MATERIALIZATION_FAILED, `Logical series ${series.series_id} has conflicting purpose history at version ${version}.`, 409);
    }
    states.set(series.series_id, { purpose, version });
  }
  return states;
}

function preparePurposeHistory(dla, r1) {
  const series = dla.prepare(`SELECT ${LOGICAL_SERIES_COLUMNS} FROM sensor_logical_series ORDER BY series_id`).all();
  const requests = dla.prepare(`SELECT ${PURPOSE_REQUEST_COLUMNS} FROM sensor_logical_purpose_requests ORDER BY series_id,base_purpose_version,created_at_ms,operation_id`).all();
  const events = dla.prepare(`SELECT ${PURPOSE_EVENT_COLUMNS} FROM sensor_logical_purpose_events ORDER BY series_id,prior_version,created_at_ms,operation_id`).all();
  const existingSeries = r1.prepare(`SELECT ${LOGICAL_SERIES_COLUMNS} FROM sensor_logical_series ORDER BY series_id`).all();
  const existingRequests = r1.prepare(`SELECT ${PURPOSE_REQUEST_COLUMNS} FROM sensor_logical_purpose_requests ORDER BY series_id,base_purpose_version,created_at_ms,operation_id`).all();
  const existingEvents = r1.prepare(`SELECT ${PURPOSE_EVENT_COLUMNS} FROM sensor_logical_purpose_events ORDER BY series_id,prior_version,created_at_ms,operation_id`).all();
  const replayed = existingSeries.length + existingRequests.length + existingEvents.length > 0;
  if (replayed && (!rowsMatchByColumns(series, existingSeries, LOGICAL_SERIES_COLUMNS) ||
      !rowsMatchByColumns(requests, existingRequests, PURPOSE_REQUEST_COLUMNS) ||
      !rowsMatchByColumns(events, existingEvents, PURPOSE_EVENT_COLUMNS))) {
    throw createR1Error(ERROR_CODES.R1_MATERIALIZATION_FAILED, 'Existing logical purpose history differs from the validated DLA.', 409);
  }
  return { series, requests, events, replayed, seeds: replayed ? null : initialPurposeStates(series, requests, events) };
}

function copyPurposeHistory(r1, history) {
  if (history.replayed) return 0;
  const insertSeries = r1.prepare(
    'INSERT INTO sensor_logical_series (series_id,terrarium_id,recorded_label,name,purpose,name_version,status,created_at_ms,updated_at_ms,purpose_version) VALUES (?,?,?,?,?,?,?,?,?,?)'
  );
  for (const row of history.series) {
    const seed = history.seeds.get(row.series_id);
    insertSeries.run(row.series_id, row.terrarium_id, row.recorded_label, row.name, seed.purpose,
      row.name_version, row.status, row.created_at_ms, row.created_at_ms, seed.version);
  }

  const eventsByOperation = new Map(history.events.map(row => [row.operation_id, row]));
  const consumedEvents = new Set();
  const insertRequest = r1.prepare(`INSERT INTO sensor_logical_purpose_requests (${PURPOSE_REQUEST_COLUMNS}) VALUES (?,?,?,?,?,?,?,?,?)`);
  const insertEvent = r1.prepare(`INSERT INTO sensor_logical_purpose_events (${PURPOSE_EVENT_COLUMNS}) VALUES (?,?,?,?,?,?,?,?,?,?)`);
  const updateSeries = r1.prepare('UPDATE sensor_logical_series SET purpose=?,purpose_version=?,updated_at_ms=? WHERE series_id=?');

  for (const request of history.requests) {
    const current = r1.prepare('SELECT purpose,purpose_version,status FROM sensor_logical_series WHERE series_id=?').get(request.series_id);
    if (!current || current.status === 'staged' || current.purpose_version !== request.base_purpose_version) {
      throw createR1Error(ERROR_CODES.R1_MATERIALIZATION_FAILED, `Purpose request ${request.operation_id} does not continue the validated historical series state.`, 409);
    }
    if (request.result === 'no_change') {
      if (request.purpose !== current.purpose || request.purpose_version !== current.purpose_version || eventsByOperation.has(request.operation_id)) {
        throw createR1Error(ERROR_CODES.R1_MATERIALIZATION_FAILED, `No-change purpose request ${request.operation_id} conflicts with historical series state.`, 409);
      }
      insertRequest.run(...PURPOSE_REQUEST_COLUMNS.split(',').map(column => request[column]));
      continue;
    }

    const event = eventsByOperation.get(request.operation_id);
    if (request.result !== 'updated' || request.purpose === current.purpose ||
        request.purpose_version !== current.purpose_version + 1 || !event ||
        event.series_id !== request.series_id || event.prior_purpose !== current.purpose ||
        event.new_purpose !== request.purpose || event.prior_version !== current.purpose_version ||
        event.new_version !== request.purpose_version || event.request_sha256 !== request.request_sha256 ||
        event.created_at_ms !== request.created_at_ms) {
      throw createR1Error(ERROR_CODES.R1_MATERIALIZATION_FAILED, `Updated purpose request ${request.operation_id} lacks an exact forward event.`, 409);
    }
    insertRequest.run(...PURPOSE_REQUEST_COLUMNS.split(',').map(column => request[column]));
    insertEvent.run(...PURPOSE_EVENT_COLUMNS.split(',').map(column => event[column]));
    updateSeries.run(event.new_purpose, event.new_version, event.created_at_ms, event.series_id);
    consumedEvents.add(event.operation_id);
  }

  if (consumedEvents.size !== history.events.length) {
    throw createR1Error(ERROR_CODES.R1_MATERIALIZATION_FAILED, 'DLA contains an unpaired historical purpose event.', 409);
  }
  for (const row of history.series) {
    const current = r1.prepare('SELECT purpose,purpose_version,updated_at_ms FROM sensor_logical_series WHERE series_id=?').get(row.series_id);
    if (!current || current.purpose !== row.purpose || current.purpose_version !== row.purpose_version || current.updated_at_ms > row.updated_at_ms) {
      throw createR1Error(ERROR_CODES.R1_MATERIALIZATION_FAILED, `Historical purpose replay does not reach final DLA state for ${row.series_id}.`, 409);
    }
    if (current.updated_at_ms !== row.updated_at_ms) {
      r1.prepare('UPDATE sensor_logical_series SET updated_at_ms=? WHERE series_id=?').run(row.updated_at_ms, row.series_id);
    }
  }
  return history.requests.length + history.events.length + history.series.length;
}

module.exports = { preparePurposeHistory, copyPurposeHistory, initialPurposeStates, rowsMatchByColumns };
