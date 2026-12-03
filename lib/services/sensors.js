'use strict';

const {
  CONTRACT_VERSION_V2,
  resolveDescriptor,
  sortDescriptors,
  adaptLatestToV2,
  adaptHistoryToV2,
  adaptHistoryToV2Async
} = require('../sensor-series-adapters');
const {
  aggregateSensorTrendsForWindow,
  filterSensorHistoryForWindow,
  getSensorRowTimestampMs,
  filterSensorHistoryForWindowAsync
} = require('../sensor-trends');
const { normalizeSourceExclusionProvenance } = require('../sensor-report-series');
const { waitForAllStarted } = require('../runtime-fanout');
const { collectPiHistoryChunks, reportPiStorageDates } = require('../pi-history-chunks');
const { readReportHistoryRange } = require('../report-history-range');
const {
  PAGE_SIZE,
  MAX_TIMESTAMP_GROUP_EVENTS,
  MAX_HISTORY_RESULT_EVENTS,
  historyError,
  rangeForHistory,
  encodeHistoryCursor,
  decodeHistoryCursor,
  canonicalMetric
} = require('../sensors-history-cursor');
const {
  dateLabelsBetween: dateLabelsBetweenHelper,
  readSensorCacheRange: readSensorCacheRangeHelper,
  readSensorCacheForDates: readSensorCacheForDatesHelper,
  addSensorCacheMetadata
} = require('../sensors-cache-reader');

function createSensorsService(deps) {
  const {
    fs, path, notesDir, terrariumIdPattern, piClient, piOfflinePayload,
    getSensorTerrariumParam, sensorMapTargetsReference, ensureReferenceZone,
    writeSensorLogAtomic, getLocalDateStr, selectedSource = 'pi',
    canonicalPageReader, sensorAuthority = canonicalPageReader,
    logicalSeriesResolver, trendWindowResolver, trendFetchPiHistoryRange,
    trendFetchAllCanonicalHistory, sensorAuthorityRuntimeSchema,
    latestCacheTtlMs = 30000, now = Date.now
  } = deps;

  let historyLimits = null;
  if (deps && deps.historyResultLimits !== undefined) {
    const limits = deps.historyResultLimits;
    if (
      !limits ||
      typeof limits !== 'object' ||
      Array.isArray(limits) ||
      limits.mode !== 'bounded-report' ||
      !Number.isSafeInteger(limits.maxProjectedBytes) ||
      limits.maxProjectedBytes <= 0
    ) {
      throw historyError('SENSOR_HISTORY_CONFIG_INVALID', 'Invalid history result limits configuration.');
    }
    historyLimits = {
      mode: 'bounded-report',
      maxProjectedBytes: limits.maxProjectedBytes
    };
  }

  const latestCache = new Map();
  const clock = typeof now === 'function' ? now : Date.now;

  const isV8ServerTrendsCompat = selectedSource === 'server' && sensorAuthorityRuntimeSchema === 'v8';
  const resolveCanonicalAllowLegacy = options => Boolean(isV8ServerTrendsCompat && options?.allowLegacy !== false);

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
    const reader = typeof canonicalPageReader === 'function'
      ? canonicalPageReader
      : canonicalPageReader && canonicalPageReader.listEvents;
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

  function piSensorId(terrarium) {
    return typeof getSensorTerrariumParam === 'function' ? getSensorTerrariumParam(terrarium) : terrarium.sensor_id || terrarium.id;
  }

  async function fetchLatest(terrariumParamOrId, options = {}) {
    const terrariumId = typeof terrariumParamOrId === 'object' && terrariumParamOrId !== null
      ? (terrariumParamOrId.id || terrariumParamOrId.sensor_id)
      : terrariumParamOrId;
    const piTerrariumParam = typeof terrariumParamOrId === 'object' && terrariumParamOrId !== null
      ? piSensorId(terrariumParamOrId)
      : terrariumId;
    const timeoutMs = options.timeoutMs;
    const formatV2 = options.format === 'v2';
    const bypassCache = Boolean(options.noCache || options.refresh);

    const executeFetch = async () => {
      const url = `/api/sensors/latest?terrarium=${encodeURIComponent(piTerrariumParam)}`;
      const fetchOpts = timeoutMs ? { timeoutMs } : {};
      const data = await piClient.getJson(url, fetchOpts);
      if (formatV2) {
        return adaptLatestToV2(data, {
          terrariumId,
          logicalSeriesResolver: options.logicalSeriesResolver || logicalSeriesResolver,
          allowLegacy: !(options.logicalSeriesResolver || logicalSeriesResolver)
        });
      }
      return data;
    };

    if (bypassCache) {
      return await executeFetch();
    }

    const formatKey = formatV2 ? 'v2' : (options.format || 'legacy');
    const cacheKey = JSON.stringify([piTerrariumParam, formatKey, formatV2 ? terrariumId : null]);
    const currentTime = clock();

    const cached = latestCache.get(cacheKey);
    if (cached) {
      if (cached.inFlight) {
        return cached.inFlight;
      }
      if (cached.expiresAt > currentTime) {
        return cached.value;
      }
    }

    const inFlight = executeFetch();

    latestCache.set(cacheKey, { inFlight });
    try {
      const value = await inFlight;
      const ttl = typeof latestCacheTtlMs === 'number' ? latestCacheTtlMs : 30000;
      if (ttl > 0) {
        const resolveTime = clock();
        latestCache.set(cacheKey, {
          value,
          expiresAt: resolveTime + ttl
        });
      } else {
        latestCache.delete(cacheKey);
      }
      return value;
    } catch (err) {
      // A rejected fetch never replaces its own in-flight entry, so no newer entry can exist for
      // this key yet; remove the failed attempt so the next caller retries.
      latestCache.delete(cacheKey);
      throw err;
    }
  }

  async function fetchHistory(terrariumParam, startISO, endISO, options = {}) {
    if (selectedSource === 'pi') {
      const rawRows = await fetchPiHistoryRange(terrariumParam, startISO, endISO);
      if (options.format === 'v2') {
        return {
          ...adaptHistoryToV2(rawRows, { terrariumId: terrariumParam, logicalSeriesResolver: options.logicalSeriesResolver || logicalSeriesResolver, allowLegacy: !(options.logicalSeriesResolver || logicalSeriesResolver) }),
          source: 'pi'
        };
      }
      return { rows: rawRows, nextCursor: null, source: 'pi' };
    }
    if (selectedSource === 'server') return { ...await fetchCanonicalHistory(terrariumParam, startISO, endISO, options), source: 'server' };
    throw historyError('SENSOR_HISTORY_SOURCE_INVALID', 'Selected sensor history source is invalid.');
  }

  // Fetch a full date range of sensor history straight from the Pi (it returns every row for the
  // range, unpaginated). Returns an array; throws on Pi error so the caller can 503.
  async function fetchPiHistoryRange(terrariumParam, startISO, endISO, options = {}) {
    const url = `/api/sensors/history?start=${encodeURIComponent(startISO)}` +
      `&end=${encodeURIComponent(endISO)}&terrarium=${encodeURIComponent(terrariumParam)}`;
    const fetchOptions = {
      ...(options?.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
      ...(options?.signal ? { signal: options.signal, init: { signal: options.signal } } : {}),
      ...(options?.envelope ? { envelope: options.envelope } : {})
    };
    const data = Object.keys(fetchOptions).length ? await piClient.getJson(url, fetchOptions) : await piClient.getJson(url);
    return Array.isArray(data) ? data : [];
  }

  async function checkHistoryPresence(mapBody) {
    if (selectedSource === 'pi') {
      let response;
      try {
        response = await piClient.postJson('/api/sensors/history/exists', mapBody || {});
      } catch (error) {
        error.code = error.code || 'SENSOR_HISTORY_PRESENCE_UNAVAILABLE';
        throw error;
      }
      if (!response || typeof response !== 'object' || Array.isArray(response) || !Array.isArray(response.probes)) {
        throw historyError('SENSOR_HISTORY_PRESENCE_MALFORMED', 'Pi returned a malformed history presence response.');
      }
      return {
        probes: response.probes.map((probe, index) => {
          if (!probe || typeof probe !== 'object' || Array.isArray(probe) || !Number.isSafeInteger(probe.count) || probe.count < 0) {
            throw historyError('SENSOR_HISTORY_PRESENCE_MALFORMED', `Pi returned a malformed history presence probe at index ${index}.`);
          }
          const { count: _count, ...publicProbe } = probe;
          return { ...publicProbe, has_history: probe.count > 0 };
        })
      };
    }
    if (selectedSource !== 'server') throw historyError('SENSOR_HISTORY_SOURCE_INVALID', 'Selected sensor history source is invalid.');
    if (!sensorAuthority || typeof sensorAuthority.historyPresence !== 'function') throw historyError('SENSOR_HISTORY_UNAVAILABLE', 'Sensor history authority is unavailable.');
    return sensorAuthority.historyPresence(mapBody || {});
  }

  function sensorCacheDirForTerrariumId(terrariumId) {
    if (!terrariumId || !terrariumIdPattern.test(String(terrariumId))) return null;
    return path.join(notesDir, String(terrariumId), 'sensors');
  }

  function dateLabelsBetween(start, end) {
    return dateLabelsBetweenHelper(start, end, getLocalDateStr);
  }

  function readSensorCacheRangeForTerrariumId(terrariumId, start, end) {
    const sensorsDir = sensorCacheDirForTerrariumId(terrariumId);
    return readSensorCacheRange(sensorsDir, start, end);
  }

  function readSensorCacheRange(sensorsDir, start, end) {
    return readSensorCacheRangeHelper(sensorsDir, start, end, { fs, path, getLocalDateStr });
  }

  function readSensorCacheForDates(sensorsDir, dates = []) {
    return readSensorCacheForDatesHelper(sensorsDir, dates, { fs, path });
  }

  function readSensorCacheForTerrariumDates(terrariumId, dates) {
    const sensorsDir = sensorCacheDirForTerrariumId(terrariumId);
    return readSensorCacheForDates(sensorsDir, dates);
  }

  function sensorTrendError(code, message, status = 400) {
    const error = new Error(message); error.code = code; error.status = status; return error;
  }

  function requireAsOf(query) {
    const raw = query.as_of || query.asOf;
    if (!raw || !Number.isFinite(Date.parse(raw))) throw sensorTrendError('INVALID_AS_OF', raw ? 'Invalid as_of timestamp.' : 'Missing required as_of timestamp.');
    return new Date(Date.parse(raw)).toISOString();
  }

  function resolveSensorTrendWindow(query) {
    if (!trendWindowResolver || typeof trendWindowResolver.resolve !== 'function') {
      throw sensorTrendError('TREND_WINDOW_UNAVAILABLE', 'Trend window authority is unavailable.', 500);
    }
    try {
      return trendWindowResolver.resolve({
        range: query.range, date: query.date, start: query.start, end: query.end,
        comparison: query.comparison, asOf: requireAsOf(query)
      });
    } catch (error) { error.status = error.status || 400; throw error; }
  }

  function* invalidTimestampCountSteps(rows, batchSize = 1000) {
    if (!Array.isArray(rows) || rows.length === 0) return 0;
    let count = 0;
    for (let i = 0; i < rows.length; i++) {
      if (!Number.isFinite(getSensorRowTimestampMs(rows[i]))) {
        count++;
      }
      if ((i + 1) % batchSize === 0) yield;
    }
    return count;
  }

  function invalidTimestampCount(rows) {
    const gen = invalidTimestampCountSteps(rows);
    let res = gen.next();
    while (!res.done) res = gen.next();
    return res.value;
  }

  async function invalidTimestampCountAsync(rows, { yieldEventLoop, batchSize = 1000 }) {
    const gen = invalidTimestampCountSteps(rows, batchSize);
    let res = gen.next();
    while (!res.done) {
      await yieldEventLoop();
      res = gen.next();
    }
    return res.value;
  }

  function exactCacheInfo(sensorsDir, window, options) {
    const sourceDates = [...window.intersecting_dates];
    if (options?.includeEndBoundary && Number.isFinite(window.end_ms)) {
      const endpointDate = trendWindowResolver.civilDate(window.end_ms);
      if (!sourceDates.includes(endpointDate)) sourceDates.push(endpointDate);
    }
    const captureOutcome = options.captureOutcome === true;
    const outcomeDates = options.cacheOutcomeDates;
    const storageDates = reportPiStorageDates(window);
    const raw = readSensorCacheForDatesHelper(sensorsDir, storageDates || sourceDates, {
      fs, path, captureOutcome, outcomeDates: outcomeDates || sourceDates, envelope: options?.envelope,
      observationDate: storageDates && trendWindowResolver.civilDate
    });
    const rows = filterSensorHistoryForWindow(raw.rows, window, options);
    const coverageRows = filterSensorHistoryForWindow(raw.rows, window);
    const days = new Set(coverageRows.map(row => trendWindowResolver.civilDate(getSensorRowTimestampMs(row))));
    const expectedDates = outcomeDates || window.intersecting_dates;
    const daysWithRows = expectedDates.filter(date => days.has(date)).length;
    const available = outcomeDates ? daysWithRows > 0 : rows.length > 0;
    let acquisition_status;
    if (captureOutcome) {
      if (raw.acquisition_status === 'unavailable') {
        acquisition_status = 'unavailable';
      } else if (available) {
        acquisition_status = 'available';
      } else {
        acquisition_status = 'empty';
      }
    }
    return {
      rows,
      expectedDays: expectedDates.length,
      daysWithRows,
      available,
      invalidTimestampRows: raw.invalidTimestampRows ?? invalidTimestampCount(raw.rows),
      ...(captureOutcome ? { acquisition_status } : {})
    };
  }

  function emptySensorWindow(window, reason, sourcePolicy, ambientAvailable) {
    const response = { contract_version: CONTRACT_VERSION_V2, window: serializeSensorWindow(window), range: window.range,
      aggregation: null, source: 'sensor_telemetry', probe_series: [], buckets: [], metadata: {
        source_policy: sourcePolicy, available: false, reason, cache_available: false,
        live_pi_available: false, ambient_available: ambientAvailable === true
      } };
    if (window.comparison) {
      response.comparison = {
        contract_version: CONTRACT_VERSION_V2,
        window: serializeSensorWindow(window.comparison),
        range: window.comparison.range,
        aggregation: null,
        source: 'sensor_telemetry',
        probe_series: [],
        buckets: [],
        metadata: { source_policy: sourcePolicy, available: false, reason,
          cache_available: false, live_pi_available: false, ambient_available: false }
      };
    }
    return response;
  }

  function serializeSensorWindow(window) {
    const fields = ['id','mode','range','range_days','is_rolling','start_at','end_at','anchor_at','timezone',
      'duration_ms','selected_date','civil_start_date','civil_end_date','intersecting_dates'];
    const result = Object.fromEntries(fields.map(field => [field, window[field]]));
    if (window.comparison) result.comparison = serializeSensorWindow(window.comparison);
    if (window.key) Object.assign(result, { key: window.key, label: window.label, offset: window.offset,
      unit: window.unit, amount: window.amount });
    return result;
  }

  function emptyV2Envelope() {
    return { contract_version: CONTRACT_VERSION_V2, probe_series: [], rows: [] };
  }

  function normalizeV2History(raw, options) {
    if (raw && typeof raw === 'object' && !Array.isArray(raw) && raw.contract_version === CONTRACT_VERSION_V2) {
      const normalized = {
        contract_version: CONTRACT_VERSION_V2,
        probe_series: sortDescriptors(raw.probe_series || []),
        rows: Array.isArray(raw.rows) ? raw.rows : []
      };
      const prov = normalizeSourceExclusionProvenance(raw.source_exclusion_provenance);
      if (prov.length > 0) normalized.source_exclusion_provenance = prov;
      return normalized;
    }
    return adaptHistoryToV2(raw, options);
  }

  async function normalizeV2HistoryAsync(raw, options) {
    if (raw && typeof raw === 'object' && !Array.isArray(raw) && raw.contract_version === CONTRACT_VERSION_V2) {
      const normalized = {
        contract_version: CONTRACT_VERSION_V2,
        probe_series: sortDescriptors(raw.probe_series || []),
        rows: Array.isArray(raw.rows) ? raw.rows : []
      };
      const prov = normalizeSourceExclusionProvenance(raw.source_exclusion_provenance);
      if (prov.length > 0) normalized.source_exclusion_provenance = prov;
      await options.yieldEventLoop();
      return normalized;
    }
    return adaptHistoryToV2Async(raw, options);
  }

  async function loadServerWindow(terrariumId, window, referenceZoneId, options) {
    // Summary envelopes require page-level accounting before aggregation. Keep an injected
    // ordinary reader for reports, but route bounded summaries through the canonical paginator.
    const readAll = options?.envelope ? fetchAllCanonicalHistory : (trendFetchAllCanonicalHistory || fetchAllCanonicalHistory);
    const readWindow = historyLimits
      ? (...args) => readReportHistoryRange(readAll, ...args, historyLimits.maxProjectedBytes)
      : readAll;
    const descriptorCache = options?.descriptorCache || (historyLimits ? new Map() : undefined);
    const fetchOptions = {
      format: 'v2',
      logicalSeriesResolver: options?.logicalSeriesResolver || logicalSeriesResolver,
      allowLegacy: resolveCanonicalAllowLegacy(options),
      onProgress: options?.onProgress,
      ...(options?.signal ? { signal: options.signal } : {}),
      ...(options?.envelope ? { envelope: options.envelope } : {}),
      descriptorCache
    };
    const endAt = options.includeEndBoundary
      ? new Date(window.end_ms + 1000).toISOString()
      : window.end_at;
    let ambientAcquisition = {
      source_id: referenceZoneId || null,
      status: 'not_acquired'
    };
    const enclosureProgress = options?.onProgress
      ? p => options.onProgress({ ...p, target: 'enclosure', terrariumId })
      : undefined;
    const referenceProgress = options?.onProgress
      ? p => options.onProgress({ ...p, target: 'reference', terrariumId: referenceZoneId })
      : undefined;
    const [terrarium, ambient] = await waitForAllStarted([
      () => readWindow(terrariumId, window.start_at, endAt, { ...fetchOptions, onProgress: enclosureProgress }),
      async () => {
        if (!referenceZoneId) return emptyV2Envelope();
        try {
          const res = await readWindow(referenceZoneId, window.start_at, endAt, { ...fetchOptions, onProgress: referenceProgress });
          ambientAcquisition = {
            source_id: referenceZoneId,
            status: Array.isArray(res?.rows) && res.rows.length > 0 ? 'available' : 'empty'
          };
          return res;
        } catch (_) {
          ambientAcquisition = {
            source_id: referenceZoneId,
            status: 'unavailable'
          };
          if (typeof options?.onProgress === 'function') {
            options.onProgress({
              rowCount: 0,
              currentTimestamp: null,
              startISO: window.start_at,
              endISO: endAt,
              hasMore: false,
              failed: true,
              target: 'reference',
              terrariumId: referenceZoneId
            });
          }
          return emptyV2Envelope();
        }
      }
    ]);
    return { terrarium, ambient, ambientAcquisition };
  }

  async function loadPiWindow(terrariumParam, window, referenceZoneId, options) {
    const readPi = trendFetchPiHistoryRange || fetchPiHistoryRange;
    return collectPiHistoryChunks({ terrariumParam, referenceZoneId, window, options, readPi });
  }

  function unavailableHistoryWindow(window, sourcePolicy, reason, diagnostics, ambientHistory, ambientAvailable, ambientAcquisition) {
    return {
      window,
      terrariumHistory: emptyV2Envelope(),
      ambientHistory: ambientHistory || emptyV2Envelope(),
      source: sourcePolicy,
      metadata: {
        source_policy: sourcePolicy,
        available: false,
        reason,
        cache_available: false,
        live_pi_available: false,
        ambient_available: ambientAvailable === true,
        ambient_acquisition: ambientAcquisition
      },
      diagnostics
    };
  }

  function resolveWindowCache(dir, window, options) {
    if (selectedSource === 'server' && options?.demo !== true) {
      return { rows: [], expectedDays: window.intersecting_dates.length, daysWithRows: 0, available: false };
    }
    return exactCacheInfo(dir, window, options);
  }

  function loadRestoredCacheWindow({ demo, cache, ambientCache, adapterOpts, refZoneId, diagnostics }) {
    const source = demo ? 'demo_session_cache' : 'restored_sensor_cache';
    const terrariumV2 = normalizeV2History(cache.rows, adapterOpts);
    const ambientV2 = demo
      ? emptyV2Envelope()
      : normalizeV2History(ambientCache.rows, { terrariumId: refZoneId, logicalSeriesResolver, allowLegacy: true });
    const metadata = addSensorCacheMetadata({}, cache, ambientCache, {
      sourcePolicy: source,
      sourceDetail: demo ? 'authenticated_demo_workspace' : 'restored_cache_without_live_sensor_capability',
      livePiUnavailable: true
    }).metadata;
    metadata.ambient_acquisition = {
      source_id: demo ? null : (refZoneId || null),
      status: demo
        ? 'not_acquired'
        : (!refZoneId ? 'not_acquired' : ambientCache.acquisition_status)
    };
    if (demo && !cache.available) {
      diagnostics.push({ code: 'NO_SENSOR_HISTORY', message: 'No sensor history in demo session cache.' });
    }
    if (metadata.cache_partial) {
      diagnostics.push({ code: 'PARTIAL_CACHE', message: 'Sensor cache is partial for requested window.' });
    }
    if (cache.invalidTimestampRows > 0) {
      diagnostics.push({ code: 'TIMESTAMP_PARSE_FAILURE', message: 'Sensor rows with invalid timestamps were excluded.' });
      terrariumV2.source_exclusion_provenance = normalizeSourceExclusionProvenance(
        (terrariumV2.source_exclusion_provenance || []).concat([{
          reason: 'unparseable_time',
          scope: { type: 'report' },
          count: cache.invalidTimestampRows,
          source_stage: source
        }])
      );
    }
    return { terrariumV2, ambientV2, source, metadata };
  }

  async function loadRestoredCacheWindowAsync({ demo, cache, ambientCache, adapterOpts, refZoneId, diagnostics, yieldEventLoop }) {
    const source = demo ? 'demo_session_cache' : 'restored_sensor_cache';
    const terrariumV2 = await normalizeV2HistoryAsync(cache.rows, { ...adapterOpts, yieldEventLoop });
    await yieldEventLoop();
    const ambientV2 = demo
      ? emptyV2Envelope()
      : await normalizeV2HistoryAsync(ambientCache.rows, { terrariumId: refZoneId, logicalSeriesResolver, allowLegacy: true, yieldEventLoop });
    await yieldEventLoop();
    const metadata = addSensorCacheMetadata({}, cache, ambientCache, {
      sourcePolicy: source,
      sourceDetail: demo ? 'authenticated_demo_workspace' : 'restored_cache_without_live_sensor_capability',
      livePiUnavailable: true
    }).metadata;
    metadata.ambient_acquisition = {
      source_id: demo ? null : (refZoneId || null),
      status: demo
        ? 'not_acquired'
        : (!refZoneId ? 'not_acquired' : ambientCache.acquisition_status)
    };
    if (demo && !cache.available) {
      diagnostics.push({ code: 'NO_SENSOR_HISTORY', message: 'No sensor history in demo session cache.' });
    }
    if (metadata.cache_partial) {
      diagnostics.push({ code: 'PARTIAL_CACHE', message: 'Sensor cache is partial for requested window.' });
    }
    if (cache.invalidTimestampRows > 0) {
      diagnostics.push({ code: 'TIMESTAMP_PARSE_FAILURE', message: 'Sensor rows with invalid timestamps were excluded.' });
      terrariumV2.source_exclusion_provenance = normalizeSourceExclusionProvenance(
        (terrariumV2.source_exclusion_provenance || []).concat([{
          reason: 'unparseable_time',
          scope: { type: 'report' },
          count: cache.invalidTimestampRows,
          source_stage: source
        }])
      );
    }
    return { terrariumV2, ambientV2, source, metadata };
  }

  async function loadCanonicalWindow({ terrarium, window, refZoneId, includeEndBoundary, onProgress, yieldEventLoop, signal, envelope }) {
    let terrariumV2;
    let ambientV2;
    let rawServer;
    try {
      rawServer = await loadServerWindow(terrarium.id, window, refZoneId, { includeEndBoundary, onProgress, signal, envelope });
      terrariumV2 = yieldEventLoop
        ? await normalizeV2HistoryAsync(rawServer.terrarium, { terrariumId: terrarium.id, logicalSeriesResolver, yieldEventLoop })
        : normalizeV2History(rawServer.terrarium, { terrariumId: terrarium.id, logicalSeriesResolver });
      if (yieldEventLoop) await yieldEventLoop();
      ambientV2 = yieldEventLoop
        ? await normalizeV2HistoryAsync(rawServer.ambient, { terrariumId: refZoneId, logicalSeriesResolver, yieldEventLoop })
        : normalizeV2History(rawServer.ambient, { terrariumId: refZoneId, logicalSeriesResolver });
      if (yieldEventLoop) await yieldEventLoop();
    } catch (error) {
      throw sensorTrendError(error.code || 'SENSOR_HISTORY_UNAVAILABLE', error.message, 503);
    }
    const filteredAmbient = yieldEventLoop
      ? await filterSensorHistoryForWindowAsync(ambientV2, window, { includeEndBoundary, yieldEventLoop })
      : filterSensorHistoryForWindow(ambientV2, window, { includeEndBoundary });
    const ambientRows = filteredAmbient.rows;
    const ambientFailed = rawServer.ambientAcquisition.status === 'unavailable';
    const ambientStatus = !refZoneId
      ? 'not_acquired'
      : (ambientFailed ? 'unavailable' : (ambientRows.length > 0 ? 'available' : 'empty'));
    return {
      terrariumV2,
      ambientV2,
      source: 'server_sensor_authority',
      metadata: {
        source_policy: 'server_sensor_authority',
        live_pi_available: false,
        live_pi_unavailable: false,
        cache_available: false,
        cache_partial: false,
        ambient_available: ambientStatus === 'available',
        ambient_source: ambientFailed ? 'unavailable' : 'server_sensor_authority',
        ambient_acquisition: {
          source_id: refZoneId,
          status: ambientStatus
        }
      }
    };
  }

  async function loadPiOrCacheWindow({ terrarium, window, refZoneId, referenceParam, cachedReference, cache, ambientCache, adapterOpts, diagnostics, includeEndBoundary, onProgress, yieldEventLoop, signal, chunkTimeoutMs, envelope, summary, readMode }) {
    let rawPi;
    let livePiError = null;
    try {
      rawPi = await loadPiWindow(piSensorId(terrarium), window, cachedReference ? null : referenceParam, {
        includeEndBoundary,
        onProgress: typeof onProgress === 'function' ? progress => onProgress({
          ...progress, terrariumId: progress.target === 'reference' ? refZoneId : terrarium.id
        }) : undefined,
        yieldEventLoop,
        signal,
        chunkTimeoutMs,
        envelope,
        summary,
        readMode
      });
    } catch (error) {
      if (signal?.aborted || error?.code === 'SENSOR_HISTORY_SOURCE_OVERFLOW') throw error;
      livePiError = error;
    }

    if (!livePiError) {
      const invalidPi = yieldEventLoop
        ? await invalidTimestampCountAsync(rawPi.terrarium, { yieldEventLoop })
        : invalidTimestampCount(rawPi.terrarium);
      if (invalidPi > 0) {
        diagnostics.push({ code: 'TIMESTAMP_PARSE_FAILURE', message: 'Sensor rows with invalid timestamps were excluded.' });
      }
      const exactTerrariumRows = yieldEventLoop
        ? await filterSensorHistoryForWindowAsync(rawPi.terrarium, window, { includeEndBoundary, yieldEventLoop })
        : filterSensorHistoryForWindow(rawPi.terrarium, window, { includeEndBoundary });
      const ambientRows = cachedReference ? ambientCache.rows : rawPi.ambient;
      const exactAmbientRows = yieldEventLoop
        ? await filterSensorHistoryForWindowAsync(ambientRows, window, { includeEndBoundary, yieldEventLoop })
        : filterSensorHistoryForWindow(ambientRows, window, { includeEndBoundary });
      const terrariumV2 = yieldEventLoop
        ? await normalizeV2HistoryAsync(exactTerrariumRows, { ...adapterOpts, yieldEventLoop })
        : normalizeV2History(exactTerrariumRows, adapterOpts);
      const ambientV2 = yieldEventLoop
        ? await normalizeV2HistoryAsync(exactAmbientRows, { terrariumId: refZoneId, logicalSeriesResolver, allowLegacy: true, yieldEventLoop })
        : normalizeV2History(exactAmbientRows, { terrariumId: refZoneId, logicalSeriesResolver, allowLegacy: true });
      if (invalidPi > 0) {
        terrariumV2.source_exclusion_provenance = normalizeSourceExclusionProvenance(
          (terrariumV2.source_exclusion_provenance || []).concat([{
            reason: 'unparseable_time',
            scope: { type: 'report' },
            count: invalidPi,
            source_stage: 'pi_sensor_history'
          }])
        );
      }
      const ambientStatus = cachedReference ? ambientCache.acquisition_status : !refZoneId
        ? 'not_acquired'
        : (rawPi.ambientFailed ? 'unavailable' : (ambientV2.rows.length > 0 ? 'available' : 'empty'));
      return {
        terrariumV2,
        ambientV2,
        source: 'pi_sensor_history',
        metadata: {
          source_policy: 'pi_sensor_history',
          live_pi_available: true,
          live_pi_unavailable: false,
          cache_available: cache.available,
          cache_days: cache.daysWithRows,
          cache_expected_days: cache.expectedDays,
          cache_partial: cache.expectedDays > 0 && cache.daysWithRows > 0 && cache.daysWithRows < cache.expectedDays,
          ...(cachedReference ? { ambient_source: 'restored_sensor_cache' } : {}),
          ambient_available: ambientStatus === 'available',
          ambient_acquisition: {
            source_id: refZoneId,
            status: ambientStatus
          }
        }
      };
    }

    if (!cache.available) {
      const unavailable = sensorTrendError(livePiError?.code || 'SENSOR_HISTORY_UNAVAILABLE', livePiError?.message || 'Sensor history is unavailable.', 503);
      unavailable.cause = livePiError;
      throw unavailable;
    }
    const source = 'restored_sensor_cache';
    const terrariumV2 = yieldEventLoop
      ? await normalizeV2HistoryAsync(cache.rows, { ...adapterOpts, yieldEventLoop })
      : normalizeV2History(cache.rows, adapterOpts);
    const ambientV2 = yieldEventLoop
      ? await normalizeV2HistoryAsync(ambientCache.rows, { terrariumId: refZoneId, logicalSeriesResolver, allowLegacy: true, yieldEventLoop })
      : normalizeV2History(ambientCache.rows, { terrariumId: refZoneId, logicalSeriesResolver, allowLegacy: true });
    const metadata = addSensorCacheMetadata({}, cache, ambientCache, {
      sourcePolicy: source,
      livePiUnavailable: true,
      livePiError: /^SENSOR_[A-Z0-9_]+$/.test(livePiError?.code || '')
        ? livePiError.code
        : 'SENSOR_HISTORY_UNAVAILABLE'
    }).metadata;
    const ambientStatus = !refZoneId
      ? 'not_acquired'
      : ambientCache.acquisition_status;
    metadata.ambient_acquisition = {
      source_id: refZoneId,
      status: ambientStatus
    };
    diagnostics.push({ code: 'LIVE_PI_UNAVAILABLE', message: 'Live Pi sensor history fetch failed; using cached telemetry.' });
    if (metadata.cache_partial) {
      diagnostics.push({ code: 'PARTIAL_CACHE', message: 'Sensor cache is partial for requested window.' });
    }
    if (cache.invalidTimestampRows > 0) {
      diagnostics.push({ code: 'TIMESTAMP_PARSE_FAILURE', message: 'Sensor rows with invalid timestamps were excluded.' });
      terrariumV2.source_exclusion_provenance = normalizeSourceExclusionProvenance(
        (terrariumV2.source_exclusion_provenance || []).concat([{
          reason: 'unparseable_time',
          scope: { type: 'report' },
          count: cache.invalidTimestampRows,
          source_stage: source
        }])
      );
    }
    return { terrariumV2, ambientV2, source, metadata };
  }

  async function loadSensorHistoryWindow({ query, tPaths = {}, referenceZoneId, isReferenceZone, allowReferenceScope = false, window: explicitWindow, includeEndBoundary = false, cacheOutcomeDates, onProgress, yieldEventLoop, referenceContext, includeReference = true, signal, preserveEvidence = false, chunkTimeoutMs, envelope, summary, readMode }) {
    const window = explicitWindow || resolveSensorTrendWindow(query || {});
    const terrarium = tPaths?.terrarium;
    let refZoneId = null;
    if (includeReference) {
      const referenceOptedOut = Boolean(referenceContext && (referenceContext.referenceZone === null || referenceContext.registered === false));
      if (referenceOptedOut) {
        refZoneId = null;
      } else if (referenceContext?.referenceZone?.id) {
        refZoneId = referenceContext.referenceZone.id;
      } else if (referenceZoneId !== undefined) {
        refZoneId = referenceZoneId || null;
      } else {
        refZoneId = 'ambient';
      }
    }
    const checkReference = typeof isReferenceZone === 'function'
      ? isReferenceZone
      : (t => Boolean(t && (t.id === refZoneId || t.role === 'reference')));
    const sourcePolicy = selectedSource === 'server' ? 'server_sensor_authority' : 'pi_sensor_history';
    const diagnostics = [];

    if (!terrarium || (!allowReferenceScope && checkReference(terrarium))) {
      const reason = checkReference(terrarium) ? 'reference_zone' : 'no_sensors';
      diagnostics.push({
        code: reason.toUpperCase(),
        message: reason === 'reference_zone' ? 'Reference zone terrarium selected.' : 'No sensors configured for enclosure.'
      });
      return unavailableHistoryWindow(window, sourcePolicy, reason, diagnostics, null, false, {
        source_id: checkReference(terrarium) ? null : refZoneId,
        status: 'not_acquired'
      });
    }

    const demo = tPaths.demo === true;
    const terrDir = demo ? tPaths.sensorsDir : sensorCacheDirForTerrariumId(terrarium.id);
    const ambientDir = (includeReference && refZoneId) ? sensorCacheDirForTerrariumId(refZoneId) : null;
    const cacheOptions = { includeEndBoundary, cacheOutcomeDates, envelope };
    const captureOutcome = !demo && (terrarium.has_sensors === false || Boolean(cacheOutcomeDates));
    const cache = resolveWindowCache(terrDir, window, { ...cacheOptions, demo, captureOutcome });
    const ambientCache = (selectedSource === 'server' || demo || !includeReference || !refZoneId || !ambientDir)
      ? { rows: [], expectedDays: window.intersecting_dates.length, daysWithRows: 0, available: false, acquisition_status: 'not_acquired' }
      : exactCacheInfo(ambientDir, window, { ...cacheOptions, captureOutcome: true });

    if (selectedSource !== 'server' && terrarium.has_sensors === false && !cache.available) {
      if (cache.acquisition_status === 'unavailable') throw sensorTrendError('SENSOR_HISTORY_UNAVAILABLE', 'Retained sensor history could not be read.', 503);
      diagnostics.push({ code: 'NO_SENSORS', message: 'Sensors are not enabled for this enclosure.' });
      const ambientHistory = filterSensorHistoryForWindow(
        normalizeV2History(ambientCache.rows, { terrariumId: refZoneId, logicalSeriesResolver, allowLegacy: true }),
        window,
        { includeEndBoundary }
      );
      const ambStatus = !refZoneId
        ? 'not_acquired'
        : ambientCache.acquisition_status;
      return unavailableHistoryWindow(window, sourcePolicy, 'no_sensors', diagnostics, ambientHistory, ambientCache.available, {
        source_id: refZoneId,
        status: ambStatus
      });
    }

    const adapterOpts = {
      terrariumId: terrarium.id,
      logicalSeriesResolver: demo ? null : logicalSeriesResolver,
      allowLegacy: selectedSource !== 'server' || demo,
      preserveEvidence
    };

    let loaded;
    if (demo || (terrarium.has_sensors === false && cache.available)) {
      loaded = yieldEventLoop
        ? await loadRestoredCacheWindowAsync({ demo, cache, ambientCache, adapterOpts, refZoneId, diagnostics, yieldEventLoop })
        : loadRestoredCacheWindow({ demo, cache, ambientCache, adapterOpts, refZoneId, diagnostics });
    } else if (selectedSource === 'server') {
      loaded = await loadCanonicalWindow({ terrarium, window, refZoneId, includeEndBoundary, onProgress, yieldEventLoop, signal, envelope });
    } else {
      const cachedReference = Boolean(refZoneId && referenceContext?.referenceZone?.has_sensors === false);
      const referenceParam = refZoneId && referenceContext?.referenceZone ? piSensorId(referenceContext.referenceZone) : refZoneId;
      loaded = await loadPiOrCacheWindow({ terrarium, window, refZoneId, referenceParam, cachedReference, cache, ambientCache, adapterOpts, diagnostics, includeEndBoundary, onProgress, yieldEventLoop, signal, chunkTimeoutMs, envelope, summary, readMode });
    }

    if (loaded.source === 'restored_sensor_cache' && cache.acquisition_status === 'unavailable') {
      diagnostics.push({ code: 'SENSOR_CACHE_INCOMPLETE', message: 'Some retained sensor history could not be read.' });
    }
    const terrariumHistory = yieldEventLoop
      ? await filterSensorHistoryForWindowAsync(loaded.terrariumV2, window, { includeEndBoundary, yieldEventLoop })
      : filterSensorHistoryForWindow(loaded.terrariumV2, window, { includeEndBoundary });
    if (yieldEventLoop) await yieldEventLoop();
    const ambientHistory = yieldEventLoop
      ? await filterSensorHistoryForWindowAsync(loaded.ambientV2, window, { includeEndBoundary, yieldEventLoop })
      : filterSensorHistoryForWindow(loaded.ambientV2, window, { includeEndBoundary });
    if (yieldEventLoop) await yieldEventLoop();

    if (terrariumHistory.rows.length === 0 && loaded.metadata.available !== false) {
      diagnostics.push({ code: 'NO_ROWS', message: 'No sensor rows found for requested window.' });
    }

    return {
      window,
      terrariumHistory,
      ambientHistory,
      source: loaded.source,
      metadata: loaded.metadata,
      diagnostics
    };
  }

  async function compileSensorTrendWindow({ query, tPaths, referenceZoneId, isReferenceZone }) {
    const primaryLoaded = await loadSensorHistoryWindow({ query, tPaths, referenceZoneId, isReferenceZone });
    const window = primaryLoaded.window;
    if (primaryLoaded.metadata.available === false) {
      return emptySensorWindow(window, primaryLoaded.metadata.reason, primaryLoaded.source, primaryLoaded.metadata.ambient_available);
    }
    const terrarium = tPaths.terrarium;
    const demo = tPaths.demo === true;
    const options = {
      range: window.range,
      format: 'v2',
      terrariumId: terrarium.id,
      logicalSeriesResolver: demo ? null : logicalSeriesResolver,
      allowLegacy: selectedSource !== 'server' || demo || resolveCanonicalAllowLegacy(),
      sourcePolicy: primaryLoaded.source
    };

    let comparisonLoaded;
    if (window.comparison) {
      comparisonLoaded = await loadSensorHistoryWindow({
        query: { ...query, window: window.comparison },
        window: window.comparison,
        tPaths,
        referenceZoneId,
        isReferenceZone
      });
    }

    const payload = aggregateSensorTrendsForWindow(primaryLoaded.terrariumHistory, primaryLoaded.ambientHistory, window, options);
    payload.window = serializeSensorWindow(window);
    payload.metadata = { ...payload.metadata, ...primaryLoaded.metadata, source_policy: primaryLoaded.source };

    if (comparisonLoaded) {
      let compPayload;
      if (comparisonLoaded.metadata.available === false) {
        compPayload = emptySensorWindow(window.comparison, comparisonLoaded.metadata.reason, comparisonLoaded.source, comparisonLoaded.metadata.ambient_available);
      } else {
        compPayload = aggregateSensorTrendsForWindow(comparisonLoaded.terrariumHistory, comparisonLoaded.ambientHistory, window.comparison, {
          ...options,
          range: window.comparison.range,
          sourcePolicy: comparisonLoaded.source
        });
        compPayload.window = serializeSensorWindow(window.comparison);
        compPayload.metadata = { ...compPayload.metadata, ...comparisonLoaded.metadata, source_policy: comparisonLoaded.source };
      }
      payload.comparison = compPayload;
    }
    return payload;
  }

  return {
    historySource: selectedSource, logicalSeriesResolver, piOfflinePayload,
    getSensorTerrariumParam, sensorMapTargetsReference, ensureReferenceZone,
    writeSensorLogAtomic, fetchPiHistoryRange, checkHistoryPresence,
    sensorCacheDirForTerrariumId, readSensorCacheRange,
    readSensorCacheRangeForTerrariumId, readSensorCacheForDates,
    readSensorCacheForTerrariumDates, addSensorCacheMetadata,
    fetchLatest, fetchHistory, fetchCanonicalHistory, fetchAllCanonicalHistory,
    readHistory: fetchHistory, listHistory: fetchHistory, projectCanonicalRows,
    encodeHistoryCursor, decodeHistoryCursor, dateLabelsBetween, trendWindowResolver,
    compileSensorTrendWindow, resolveSensorTrendWindow, serializeSensorWindow,
    loadSensorHistoryWindow
  };
}

module.exports = { createSensorsService };
