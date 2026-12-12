'use strict';

const { CONTRACT_VERSION_V2, resolveDescriptor, sortDescriptors } = require('./sensor-series-adapters');
const { PAGE_SIZE, MAX_TIMESTAMP_GROUP_EVENTS, MAX_HISTORY_RESULT_EVENTS, historyError, rangeForHistory, encodeHistoryCursor, decodeHistoryCursor, canonicalMetric } = require('./sensors-history-cursor');

function createCanonicalHistoryReader({ sensorAuthority, logicalSeriesResolver, resolveCanonicalAllowLegacy, historyLimits }) {
  function projectV2Reading({ row, item, outputKey, value, timestamp, terrariumId, resolver, allowLegacy, descriptorMap, pageDescriptorMap }) {
  if (typeof row.producer_id !== 'string' || !row.producer_id) throw historyError('SENSOR_LOGICAL_SERIES_UNRESOLVED', 'Canonical sensor row lacks producer identity.');
  const descKey = resolver ? `${terrariumId}\0${row.producer_id}\0${row.label}` : `${terrariumId}\0${row.label}`;
  let desc = descriptorMap.get(descKey);
  if (!desc) {
    desc = resolveDescriptor(row.label, { terrariumId, logicalSeriesResolver: resolver, producerId: row.producer_id, allowLegacy });
    if (resolver && desc.metadata_status === 'legacy_unresolved') {
      throw historyError('SENSOR_LOGICAL_SERIES_UNRESOLVED', `Unresolved sensor logical series for label "${row.label}".`);
    }
    descriptorMap.set(descKey, desc);
  }
  pageDescriptorMap.set(desc.series_id, desc);
  const reading = item.readings[desc.series_id] || {};
  if (Object.prototype.hasOwnProperty.call(reading, outputKey) && reading[outputKey] !== value) throw historyError('SENSOR_HISTORY_DUPLICATE', 'Contradictory duplicate metric.');
  reading[outputKey] = value;

  const tsMs = Date.parse(timestamp);
  const producerId = row.producer_id.trim();
  const hasCalib = typeof row.calibration_revision_id === 'string' && row.calibration_revision_id.trim().length > 0;
  const calibrationRevisionId = hasCalib ? row.calibration_revision_id.trim() : null;
  const isAvailable = Boolean(hasCalib);

  let lineageMap = reading._lineage;
  if (!lineageMap) {
    lineageMap = {};
    Object.defineProperty(reading, '_lineage', {
      value: lineageMap,
      enumerable: false,
      writable: true,
      configurable: true
    });
  }

  const existingEntry = lineageMap[outputKey];
  if (existingEntry) {
    if (existingEntry.producer_id !== producerId || existingEntry.calibration_revision_id !== calibrationRevisionId) {
      existingEntry.conflict = true;
      existingEntry.available = false;
    }
  } else {
    lineageMap[outputKey] = {
      tsMs,
      metric: outputKey,
      producer_id: producerId,
      calibration_revision_id: calibrationRevisionId,
      available: isAvailable,
      conflict: false
    };
  }
  item.readings[desc.series_id] = reading;
  }

  function projectCanonicalRows(rows, options = {}) {
    const isV2 = options.format === 'v2';
    const terrariumId = options.terrariumId;
    const resolver = options.logicalSeriesResolver || logicalSeriesResolver;
    const allowLegacy = resolveCanonicalAllowLegacy(options);
    const grouped = new Map();
    const descriptorMap = options.descriptorCache || new Map();
    const pageDescriptorMap = new Map();

    for (const row of rows) {
      if (!row || typeof row.observed_at_utc !== 'string' || !Number.isFinite(Date.parse(row.observed_at_utc))) throw historyError('SENSOR_HISTORY_INVALID_ROW', 'Canonical sensor row is invalid.');
      const timestamp = row.observed_at_utc;
      const item = grouped.get(timestamp) || {
        timestamp,
        heater_active: false,
        ...(isV2 ? { readings: {} } : { probes: {} })
      };
      if (row.event_type === 'gap_marker') {
        const marker = { range_end: row.gap_range_end, reason: row.gap_reason };
        // Keep the singular marker for existing readers of timestamp-grouped history.
        if (item.instrumentation_gap) {
          item.instrumentation_gaps ??= [item.instrumentation_gap];
          item.instrumentation_gaps.push(marker);
        }
        item.instrumentation_gap = marker;
      } else if (row.event_type === 'heater_marker') {
        if (item.heater_active && row.heater_state !== 'on') throw historyError('SENSOR_HISTORY_DUPLICATE', 'Contradictory heater markers.');
        item.heater_active = row.heater_state === 'on';
      } else if (row.event_type === 'reading') {
        const metric = canonicalMetric(row);
        if (!metric) continue;
        const [key, value] = metric;
        const outputKey = key === 'temp' ? 'temp_c' : 'humidity_pct';
        if (typeof row.label !== 'string' || !row.label) throw historyError('SENSOR_HISTORY_INVALID_ROW', 'Canonical sensor label is invalid.');
        if (isV2) {
          projectV2Reading({ row, item, outputKey, value, timestamp, terrariumId, resolver, allowLegacy, descriptorMap, pageDescriptorMap });
        } else {
          const probe = item.probes[row.label] || {};
          if (Object.prototype.hasOwnProperty.call(probe, outputKey) && probe[outputKey] !== value) throw historyError('SENSOR_HISTORY_DUPLICATE', 'Contradictory duplicate metric.');
          probe[outputKey] = value;
          item.probes[row.label] = probe;
        }
      } else throw historyError('SENSOR_HISTORY_INVALID_ROW', 'Canonical event type is unsupported.');
      grouped.set(timestamp, item);
    }
    const projectedRows = [...grouped.values()].sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp)).map(item => {
      // A heater marker owns its timestamp group.  Measurements captured at the
      // same instant are not ambient readings and are therefore not projected.
      if (item.heater_active) {
        if (isV2) item.readings = {};
        else item.probes = {};
      }
      return item;
    });

    if (isV2) {
      return {
        contract_version: CONTRACT_VERSION_V2,
        rows: projectedRows,
        probe_series: sortDescriptors(Array.from(pageDescriptorMap.values()))
      };
    }
    return projectedRows;
  }

  function compareHistoryCursors(left, right) {
    const time = Date.parse(left.observedAtUtc) - Date.parse(right.observedAtUtc);
    return time || left.rowid - right.rowid;
  }

  function validatePage(page) {
    if (!page || !Array.isArray(page.rows)) throw historyError('SENSOR_HISTORY_INVALID_PAGE', 'Canonical history page is invalid.');
    if (page.nextCursor !== null && page.nextCursor !== undefined) encodeHistoryCursor(page.nextCursor);
  }

  async function fetchCanonicalHistory(terrariumId, startISO, endISO, options = {}) {
    const { start, end } = rangeForHistory(startISO, endISO);
    const reader = typeof sensorAuthority === 'function'
      ? sensorAuthority
      : sensorAuthority && sensorAuthority.listEvents;
    if (typeof reader !== 'function') throw historyError('SENSOR_HISTORY_UNAVAILABLE', 'Canonical history reader is unavailable.');
    const cursor = decodeHistoryCursor(options.cursor);
    const requestedLimit = options.limit === undefined ? PAGE_SIZE : options.limit;
    if (!Number.isInteger(requestedLimit) || requestedLimit < 1 || requestedLimit > PAGE_SIZE) throw historyError('SENSOR_QUERY_PAGE_INVALID', 'Page limit is invalid.');
    if (options.signal?.aborted) throw historyError('SENSOR_HISTORY_CANCELLED', 'Sensor history request was cancelled.');
    const requestPage = cursorValue => reader({ terrariumId, from: start.toISOString(), to: end.toISOString(), limit: requestedLimit,
      cursor: cursorValue, ...(options.signal ? { signal: options.signal } : {}) });
    let page = await requestPage(cursor);
    validatePage(page);
    const paged = Boolean(page.nextCursor);
    const rawRows = [];
    let previousTimestamp = null;
    let currentCursor = cursor;
    let lastIncludedCursor = null;
    let groupTimestamp = null;
    let groupCount = 0;
    let lookaheadExists = false;
    const append = row => {
      if (!row || typeof row.observed_at_utc !== 'string' || !Number.isFinite(Date.parse(row.observed_at_utc))) throw historyError('SENSOR_HISTORY_INVALID_ROW', 'Canonical sensor row is invalid.');
      if (previousTimestamp && Date.parse(row.observed_at_utc) < Date.parse(previousTimestamp)) throw historyError('SENSOR_HISTORY_INVALID_PAGE', 'Canonical history rows are not chronological.');
      previousTimestamp = row.observed_at_utc;
      if (!Number.isSafeInteger(row.rowid) || row.rowid < 0) throw historyError('SENSOR_HISTORY_INVALID_PAGE', 'Canonical sensor row lacks a rowid.');
      if (groupTimestamp !== row.observed_at_utc) { groupTimestamp = row.observed_at_utc; groupCount = 0; }
      if (++groupCount > MAX_TIMESTAMP_GROUP_EVENTS) throw historyError('SENSOR_HISTORY_TIMESTAMP_GROUP_TOO_LARGE', 'A canonical timestamp group is too large.');
      rawRows.push(row);
      lastIncludedCursor = { observedAtUtc: row.observed_at_utc, rowid: row.rowid };
    };
    if (!page.rows.length && page.nextCursor) throw historyError('SENSOR_HISTORY_INVALID_PAGE', 'Canonical history page is invalid.');
    if (!page.nextCursor) page.rows.forEach(append);
    else {
      const trailingTimestamp = page.rows[page.rows.length - 1].observed_at_utc;
      for (const row of page.rows) {
        if (row.observed_at_utc !== trailingTimestamp) append(row);
      }
      for (const row of page.rows) {
        if (row.observed_at_utc === trailingTimestamp) append(row);
      }
      // Keep one page at a time while completing the trailing group.  The first
      // different timestamp is lookahead and is deliberately not materialized.
      let boundaryComplete = false;
      while (trailingTimestamp && previousTimestamp === trailingTimestamp && !boundaryComplete) {
        const nextCursor = page.nextCursor;
        if (currentCursor && compareHistoryCursors(nextCursor, currentCursor) <= 0) throw historyError('SENSOR_QUERY_PAGE_INVALID', 'Cursor does not make progress.');
        currentCursor = nextCursor;
        if (options.signal?.aborted) throw historyError('SENSOR_HISTORY_CANCELLED', 'Sensor history request was cancelled.');
        page = await requestPage(nextCursor);
        validatePage(page);
        if (!page.rows.length && page.nextCursor) throw historyError('SENSOR_HISTORY_INVALID_PAGE', 'Canonical history page is invalid.');
        let ended = false;
        for (const row of page.rows) {
          if (row.observed_at_utc !== trailingTimestamp) { ended = true; break; }
          append(row);
        }
        if (ended) lookaheadExists = true;
        if (ended || !page.nextCursor) boundaryComplete = true;
      }
    }
    const isV2 = options.format === 'v2';
    const projectedResult = projectCanonicalRows(rawRows, {
      format: options.format,
      terrariumId,
      logicalSeriesResolver: options.logicalSeriesResolver || logicalSeriesResolver,
      allowLegacy: resolveCanonicalAllowLegacy(options),
      descriptorCache: options.descriptorCache
    });
    const projected = isV2 ? projectedResult.rows : projectedResult;
    // A completed trailing group at authority end has no resumable boundary.
    // Only expose the last included event when a later timestamp was observed.
    const hasLookahead = paged && lookaheadExists;
    const nextCursor = hasLookahead ? encodeHistoryCursor(lastIncludedCursor) : null;
    if (isV2) {
      const result = {
        contract_version: CONTRACT_VERSION_V2,
        probe_series: projectedResult.probe_series,
        rows: projected,
        next_cursor: nextCursor
      };
      Object.defineProperty(result, '_rawEventCount', { value: rawRows.length, enumerable: false });
      return result;
    }
    const result = { rows: projected, nextCursor };
    Object.defineProperty(result, '_rawEventCount', { value: rawRows.length, enumerable: false });
    return result;
  }

  async function fetchAllCanonicalHistory(terrariumId, startISO, endISO, options = {}) {
    const rows = []; let cursor = null; let rawEventCount = 0;
    let totalProjectedBytes = 0;
    const isV2 = options.format === 'v2';
    const probeSeriesMap = new Map();
    const descriptorCache = options.descriptorCache || (historyLimits ? new Map() : undefined);
    do {
      const page = await fetchCanonicalHistory(terrariumId, startISO, endISO, {
        ...options,
        descriptorCache,
        cursor,
        limit: PAGE_SIZE
      });
      rawEventCount += page._rawEventCount || 0;
      if (!historyLimits) {
        if (rawEventCount > MAX_HISTORY_RESULT_EVENTS) throw historyError('SENSOR_HISTORY_RESULT_TOO_LARGE', 'Canonical sensor history result is too large.');
      } else {
        const pageBytes = Buffer.byteLength(JSON.stringify(page.rows), 'utf8');
        totalProjectedBytes += pageBytes;
        if (totalProjectedBytes > historyLimits.maxProjectedBytes) {
          throw historyError('SENSOR_HISTORY_RESULT_TOO_LARGE', 'Canonical sensor history result is too large.');
        }
      }
      if (options.envelope) {
        // Canonical source bytes are not available through the page-reader contract. Charge the
        // exact UTF-8 bytes of each bounded page's serialized projected V2 rows, including the
        // JSON array delimiters and separators. Descriptor/SQLite-page/raw-event bytes are not
        // included here; their existing page, metadata, group, and raw-event bounds still apply.
        options.envelope.trackRows(page.rows.length);
        options.envelope.trackBytes(1); // opening array bracket
        for (let rowIndex = 0; rowIndex < page.rows.length; rowIndex += 1) {
          const serializedRow = JSON.stringify(page.rows[rowIndex]);
          options.envelope.trackBytes(Buffer.byteLength(serializedRow, 'utf8'));
          if (rowIndex) options.envelope.trackBytes(1); // array comma
        }
        options.envelope.trackBytes(1); // closing array bracket
      }
      if (isV2) {
        for (const desc of page.probe_series) {
          const existing = probeSeriesMap.get(desc.series_id);
          if (existing && JSON.stringify([existing.name, existing.purpose, existing.recorded_label]) !== JSON.stringify([desc.name, desc.purpose, desc.recorded_label])) {
            throw historyError('SENSOR_HISTORY_SERIES_CONFLICT', 'Conflicting series descriptor across canonical history pages.');
          }
          probeSeriesMap.set(desc.series_id, desc);
        }
        rows.push(...page.rows);
        cursor = page.next_cursor;
      } else {
        rows.push(...page.rows);
        cursor = page.nextCursor;
      }
      if (typeof options.onProgress === 'function') {
        const lastRow = rows.length > 0 ? rows[rows.length - 1] : null;
        options.onProgress({
          rowCount: rows.length,
          rawEventCount,
          currentTimestamp: lastRow?.timestamp ?? null,
          startISO,
          endISO,
          hasMore: Boolean(cursor)
        });
        await new Promise(resolve => setImmediate(resolve));
      }
    } while (cursor);
    if (isV2) {
      return {
        contract_version: CONTRACT_VERSION_V2,
        probe_series: sortDescriptors(Array.from(probeSeriesMap.values())),
        rows
      };
    }
    return rows;
  }

  return { projectCanonicalRows, fetchCanonicalHistory, fetchAllCanonicalHistory };
}

module.exports = { createCanonicalHistoryReader };
