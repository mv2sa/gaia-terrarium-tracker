'use strict';

const { createCanonicalHistoryReader } = require('../sensors-canonical-history');
const { createSensorWindowLoader } = require('../sensors-window-loader');

const {
  adaptLatestToV2,
  adaptHistoryToV2
} = require('../sensor-series-adapters');
const {
  aggregateSensorTrendsForWindow,
  filterSensorHistoryForWindow,
  filterSensorHistoryForWindowAsync
} = require('../sensor-trends');
const {
  historyError,
  encodeHistoryCursor,
  decodeHistoryCursor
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

  const { projectCanonicalRows, fetchCanonicalHistory, fetchAllCanonicalHistory } = createCanonicalHistoryReader({
    sensorAuthority: canonicalPageReader, logicalSeriesResolver, resolveCanonicalAllowLegacy, historyLimits
  });

  function piSensorId(terrarium) {
    return typeof getSensorTerrariumParam === 'function' ? getSensorTerrariumParam(terrarium) : terrarium.sensor_id || terrarium.id;
  }

  function abortLatestError() {
    return Object.assign(new Error('Sensor latest request aborted.'), {
      name: 'AbortError',
      code: 'SENSOR_REQUEST_ABORTED'
    });
  }

  function attachLatestWaiter(entry, signal) {
    entry.waiters += 1;
    if (!signal) {
      return entry.promise.finally(() => { entry.waiters -= 1; });
    }
    return new Promise((resolve, reject) => {
      let settled = false;
      const finish = (fn, value) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', onAbort);
        entry.waiters -= 1;
        fn(value);
      };
      const onAbort = () => {
        finish(reject, abortLatestError());
        if (entry.waiters === 0) {
          entry.cancelled = true;
          latestCache.delete(entry.cacheKey);
          entry.controller.abort();
        }
      };
      signal.addEventListener('abort', onAbort, { once: true });
      entry.promise.then(value => finish(resolve, value), error => finish(reject, error));
    });
  }

  async function fetchLatest(terrariumParamOrId, options = {}) {
    const signal = options.signal || null;
    if (signal?.aborted) throw abortLatestError();
    const terrariumId = typeof terrariumParamOrId === 'object' && terrariumParamOrId !== null
      ? (terrariumParamOrId.id || terrariumParamOrId.sensor_id)
      : terrariumParamOrId;
    const piTerrariumParam = typeof terrariumParamOrId === 'object' && terrariumParamOrId !== null
      ? piSensorId(terrariumParamOrId)
      : terrariumId;
    const timeoutMs = options.timeoutMs;
    const formatV2 = options.format === 'v2';
    const bypassCache = Boolean(options.noCache || options.refresh);

    const executeFetch = async fetchSignal => {
      const url = `/api/sensors/latest?terrarium=${encodeURIComponent(piTerrariumParam)}`;
      const fetchOpts = {};
      if (timeoutMs) fetchOpts.timeoutMs = timeoutMs;
      if (fetchSignal) fetchOpts.signal = fetchSignal;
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
      return await executeFetch(signal);
    }

    const formatKey = formatV2 ? 'v2' : (options.format || 'legacy');
    const cacheKey = JSON.stringify([piTerrariumParam, formatKey, formatV2 ? terrariumId : null]);
    const currentTime = clock();

    const cached = latestCache.get(cacheKey);
    if (cached) {
      if (cached.inFlight) {
        return attachLatestWaiter(cached.inFlight, signal);
      }
      if (cached.expiresAt > currentTime) {
        return cached.value;
      }
    }

    const controller = signal ? new AbortController() : null;
    const entry = { cacheKey, controller, waiters: 0, cancelled: false, promise: null };
    entry.promise = executeFetch(controller ? controller.signal : null).then(value => {
      if (!entry.cancelled) {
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
      }
      return value;
    }, err => {
      // A rejected fetch never replaces its own in-flight entry, so no newer entry can exist for
      // this key unless a sole caller already cancelled and evicted it.
      if (!entry.cancelled) latestCache.delete(cacheKey);
      throw err;
    });

    latestCache.set(cacheKey, { inFlight: entry });
    return attachLatestWaiter(entry, signal);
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

  const { exactCacheInfo, emptySensorWindow, serializeSensorWindow, normalizeV2History,
    unavailableHistoryWindow, resolveWindowCache, loadRestoredCacheWindow,
    loadRestoredCacheWindowAsync, loadCanonicalWindow, loadPiOrCacheWindow } = createSensorWindowLoader({
    fs, path, logicalSeriesResolver, piSensorId, fetchPiHistoryRange, trendFetchPiHistoryRange,
    fetchAllCanonicalHistory, trendFetchAllCanonicalHistory, sensorTrendError, trendWindowResolver,
    historyLimits, resolveCanonicalAllowLegacy, selectedSource
  });

  function resolveReferenceZoneId({ includeReference, referenceContext, referenceZoneId }) {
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
    return refZoneId;
  }

  function recordEmptyHistory(terrariumHistory, loaded, diagnostics) {
    if (terrariumHistory.rows.length === 0 && loaded.metadata.available !== false) {
      diagnostics.push({ code: 'NO_ROWS', message: 'No sensor rows found for requested window.' });
    }
  }

  function resolveTrendReference(loaded, cache, reference, signal) {
    const { metadata, source } = loaded;
    const acquisition = metadata.ambient_acquisition;
    const live = source === 'pi_sensor_history' && metadata.ambient_source !== 'restored_sensor_cache';
    // An empty live result is evidence in its own right. Only a failed read
    // permits substituting the registered reference's verified cache.
    if (live && acquisition.status === 'unavailable' && reference?.id && reference.id === acquisition.source_id &&
        cache.acquisition_status === 'available' && !signal?.aborted) {
      loaded.ambientV2 = normalizeV2History(cache.rows, { terrariumId: reference.id, logicalSeriesResolver, allowLegacy: true });
      acquisition.status = 'available';
      metadata.ambient_source = 'restored_sensor_cache';
    }
    const available = acquisition.status === 'available';
    const restored = available && (source === 'restored_sensor_cache' || metadata.ambient_source === 'restored_sensor_cache');
    metadata.ambient_available = available;
    metadata.ambient_source = !available ? 'unavailable' : restored ? 'restored_sensor_cache' : source;
    metadata.ambient_cache_partial = restored && cache.daysWithRows < cache.expectedDays;
    if (restored) {
      metadata.ambient_cache_days = cache.daysWithRows;
      metadata.ambient_cache_expected_days = cache.expectedDays;
    }
  }

  async function loadSensorHistoryWindow({ query, tPaths = {}, referenceZoneId, isReferenceZone, allowReferenceScope = false, window: explicitWindow, includeEndBoundary = false, cacheOutcomeDates, onProgress, yieldEventLoop, referenceContext, includeReference = true, signal, preserveEvidence = false, chunkTimeoutMs, envelope, summary, readMode, trendPeriod = false }) {
    const window = explicitWindow || resolveSensorTrendWindow(query || {});
    const terrarium = tPaths?.terrarium;
    const refZoneId = resolveReferenceZoneId({ includeReference, referenceContext, referenceZoneId });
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

    if (trendPeriod) resolveTrendReference(loaded, ambientCache, referenceContext?.referenceZone, signal);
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

    recordEmptyHistory(terrariumHistory, loaded, diagnostics);

    return {
      window,
      terrariumHistory,
      ambientHistory,
      source: loaded.source,
      metadata: loaded.metadata,
      diagnostics
    };
  }

  function compilePeriod(loaded, options) {
    const { window, metadata, source, terrariumHistory, ambientHistory } = loaded;
    if (metadata.available === false) {
      return emptySensorWindow(window, metadata.reason, source, metadata.ambient_available);
    }
    // A damaged reference file may still contain individually readable rows.
    // Suppress them consistently for charts, comparisons and both downloads.
    const payload = aggregateSensorTrendsForWindow(terrariumHistory, metadata.ambient_available ? ambientHistory : [], window, {
      ...options, sourcePolicy: source
    });
    payload.window = serializeSensorWindow(window);
    payload.metadata = { ...payload.metadata, ...metadata, source_policy: source };
    // The shared history reader also describes unused cache inventory for Reports.
    // Trends coverage describes only the source of this period's measurements.
    if (source === 'pi_sensor_history') {
      delete payload.metadata.cache_days;
      delete payload.metadata.cache_expected_days;
      payload.metadata.cache_partial = false;
    }
    return payload;
  }

  async function compileComparison(params, options, remainingMs) {
    const unavailable = () => emptySensorWindow(params.window, 'comparison_unavailable', null, false);
    if (remainingMs <= 0) return unavailable();
    const controller = new AbortController();
    let timer;
    try {
      const deadline = new Promise(resolve => {
        timer = setTimeout(() => {
          controller.abort();
          resolve(null);
        }, Math.min(deps.trendComparisonTimeoutMs ?? 10000, remainingMs));
      });
      const loaded = await Promise.race([
        loadSensorHistoryWindow({ ...params, signal: controller.signal }), deadline
      ]);
      return loaded ? compilePeriod(loaded, options) : unavailable();
    } catch {
      return unavailable();
    } finally {
      clearTimeout(timer);
    }
  }

  async function compileSensorTrendWindow({ query, tPaths, referenceZoneId, isReferenceZone, referenceContext }) {
    // Reserve time for context and rendering within the workspace's 30s deadline.
    const comparisonDeadline = clock() + 24000;
    const scope = { tPaths, referenceZoneId, isReferenceZone, referenceContext, trendPeriod: true };
    const primaryLoaded = await loadSensorHistoryWindow({ ...scope, query });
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
      allowLegacy: selectedSource !== 'server' || demo || resolveCanonicalAllowLegacy()
    };

    const payload = compilePeriod(primaryLoaded, options);
    if (window.comparison) {
      payload.comparison = await compileComparison({
        ...scope, window: window.comparison
      }, { ...options, primaryDates: window.intersecting_dates }, comparisonDeadline - clock());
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
