'use strict';

const { CONTRACT_VERSION_V2, sortDescriptors, adaptHistoryToV2, adaptHistoryToV2Async } = require('./sensor-series-adapters');
const { filterSensorHistoryForWindow, filterSensorHistoryForWindowAsync, getSensorRowTimestampMs } = require('./sensor-trends');
const { normalizeSourceExclusionProvenance } = require('./sensor-report-series');
const { waitForAllStarted } = require('./runtime-fanout');
const { collectPiHistoryChunks, reportPiStorageDates } = require('./pi-history-chunks');
const { readReportHistoryRange } = require('./report-history-range');
const { readSensorCacheForDates: readSensorCacheForDatesHelper, addSensorCacheMetadata } = require('./sensors-cache-reader');

function createSensorWindowLoader({ fs, path, logicalSeriesResolver, piSensorId, fetchPiHistoryRange, trendFetchPiHistoryRange, fetchAllCanonicalHistory, trendFetchAllCanonicalHistory, sensorTrendError, trendWindowResolver, historyLimits, resolveCanonicalAllowLegacy, selectedSource }) {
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

    if (!livePiError) return buildLivePiWindowResult({ rawPi, window, refZoneId, cachedReference, cache, ambientCache, adapterOpts, diagnostics, includeEndBoundary, yieldEventLoop });
    return buildFallbackCacheWindowResult({ livePiError, refZoneId, cache, ambientCache, adapterOpts, diagnostics, yieldEventLoop });
  }

  async function buildLivePiWindowResult({ rawPi, window, refZoneId, cachedReference, cache, ambientCache, adapterOpts, diagnostics, includeEndBoundary, yieldEventLoop }) {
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

  async function buildFallbackCacheWindowResult({ livePiError, refZoneId, cache, ambientCache, adapterOpts, diagnostics, yieldEventLoop }) {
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

  return { exactCacheInfo, emptySensorWindow, serializeSensorWindow, normalizeV2History, unavailableHistoryWindow, resolveWindowCache, loadRestoredCacheWindow, loadRestoredCacheWindowAsync, loadCanonicalWindow, loadPiOrCacheWindow };
}

module.exports = { createSensorWindowLoader };
