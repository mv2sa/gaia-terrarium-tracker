'use strict';

const express = require('express');

function handleDemoSensorTrends({ res, range, cacheInfo, ambientCacheInfo, trendOpts, aggregateSensorTrends, addSensorCacheMetadata }) {
  if (!cacheInfo.available) {
    return res.json({
      range,
      aggregation: null,
      source: 'sensor_telemetry',
      buckets: [],
      metadata: {
        source_policy: 'demo_session_cache',
        source_detail: 'authenticated_demo_workspace',
        available: false,
        reason: 'no_sensor_history',
        cache_available: false,
        live_pi_available: false,
        ambient_available: false
      }
    });
  }
  const payload = aggregateSensorTrends(cacheInfo.rows, [], trendOpts);
  return res.json(addSensorCacheMetadata(payload, cacheInfo, ambientCacheInfo, {
    sourcePolicy: 'demo_session_cache',
    sourceDetail: 'authenticated_demo_workspace',
    livePiUnavailable: true
  }));
}

function handleServerCanonicalSensorTrends({
  res, range, start, end, terrarium, referenceZoneId, trendOpts,
  rangeDays, fetchAllCanonicalHistory, aggregateSensorTrends, logger
}) {
  if (rangeDays(range) > 366) return res.status(400).json({ code: 'SENSOR_QUERY_RANGE_INVALID', error: 'Sensor trends support at most 366 days.' });
  const startISO = start.toISOString();
  const endISO = end.toISOString();
  return fetchAllCanonicalHistory(terrarium.id, startISO, endISO, {})
    .then(terrariumHistory => Promise.all([
      terrariumHistory,
      fetchAllCanonicalHistory(referenceZoneId, startISO, endISO, {}).catch(() => [])
    ]))
    .then(([terrariumHistory, ambientHistory]) => {
      const payload = aggregateSensorTrends(terrariumHistory, ambientHistory, trendOpts);
      const ambientRows = ambientHistory.rows || ambientHistory;
      return res.json({
        ...payload,
        metadata: {
          ...(payload.metadata || {}),
          source_policy: 'server_sensor_authority',
          live_pi_available: false,
          live_pi_unavailable: false,
          cache_available: false,
          ambient_available: ambientRows.length > 0,
          ambient_source: ambientRows.length ? 'server_sensor_authority' : 'unavailable',
          cache_partial: false
        }
      });
    })
    .catch(error => {
      logger.error(`Sensor trends: canonical history fetch failed for ${terrarium.id}:`, error.message);
      return res.status(503).json({ code: error.code || 'SENSOR_HISTORY_UNAVAILABLE', error: error.message });
    });
}

function handleLivePiSensorTrends({
  res, start, end, terrarium, referenceZoneId, trendOpts,
  cacheInfo, ambientCacheInfo, waitForAllStarted, fetchPiHistoryRange,
  getSensorTerrariumParam, formatLocalDateTime, aggregateSensorTrends,
  addSensorCacheMetadata, logger, piOfflinePayload
}) {
  const startISO = formatLocalDateTime(start);
  const endISO = formatLocalDateTime(end);

  if (typeof waitForAllStarted !== 'function') throw new TypeError('Sensor trend fanout completion dependency required');
  return waitForAllStarted([
    () => fetchPiHistoryRange(getSensorTerrariumParam(terrarium), startISO, endISO),
    () => fetchPiHistoryRange(referenceZoneId, startISO, endISO).catch(() => [])
  ])
    .then(([terrariumHistory, ambientHistory]) => {
      const payload = aggregateSensorTrends(terrariumHistory, ambientHistory, trendOpts);
      return res.json({
        ...payload,
        metadata: {
          ...(payload.metadata || {}),
          live_pi_available: true,
          live_pi_unavailable: false,
          cache_available: cacheInfo.available,
          cache_days: cacheInfo.daysWithRows,
          cache_expected_days: cacheInfo.expectedDays
        }
      });
    })
    .catch(err => {
      logger.error(`Sensor trends: Pi history fetch failed for ${terrarium.id}:`, err.message);
      if (cacheInfo.available) {
        const payload = aggregateSensorTrends(cacheInfo.rows, ambientCacheInfo.rows, trendOpts);
        return res.json(addSensorCacheMetadata(payload, cacheInfo, ambientCacheInfo, {
          sourcePolicy: 'restored_sensor_cache',
          livePiUnavailable: true,
          livePiError: err.message
        }));
      }
      return res.status(503).json(piOfflinePayload());
    });
}

function resolveSensorCacheInfo({
  req, terrarium, start, end, range, rangeDays, demoScope,
  sensorHistorySource, referenceZoneId, isReferenceZone,
  readSensorCacheRange, readSensorCacheRangeForTerrariumId
}) {
  const emptyCacheInfo = {
    rows: [],
    expectedDays: rangeDays(range),
    daysWithRows: 0,
    available: false
  };
  const cacheInfo = sensorHistorySource === 'server' ? emptyCacheInfo : terrarium && !isReferenceZone(terrarium)
    ? (demoScope
        ? readSensorCacheRange(req.tPaths.sensorsDir, start, end)
        : readSensorCacheRangeForTerrariumId(terrarium.id, start, end))
    : { rows: [], expectedDays: rangeDays(range), daysWithRows: 0, available: false };
  const ambientCacheInfo = sensorHistorySource === 'server' || demoScope
    ? emptyCacheInfo
    : readSensorCacheRangeForTerrariumId(referenceZoneId, start, end);

  return { cacheInfo, ambientCacheInfo };
}

function handleLegacySensorTrends(req, res, deps) {
  const {
    normalizeRange,
    waitForAllStarted,
    rangeDays,
    isValidTrendDate,
    readSensorCacheRange,
    readSensorCacheRangeForTerrariumId,
    referenceZoneId,
    isReferenceZone,
    aggregateSensorTrends,
    addSensorCacheMetadata,
    formatLocalDateTime,
    fetchPiHistoryRange,
    fetchAllCanonicalHistory,
    sensorHistorySource = 'pi',
    getSensorTerrariumParam,
    piOfflinePayload,
    logger = console
  } = deps;

  const terrarium = req.tPaths.terrarium;
  const range = normalizeRange(req.query.range);
  const end = req.query.end && isValidTrendDate(req.query.end)
    ? new Date(`${req.query.end}T23:59:59.999`)
    : new Date();
  const start = req.query.start && isValidTrendDate(req.query.start)
    ? new Date(`${req.query.start}T00:00:00.000`)
    : new Date(end);
  if (!(req.query.start && isValidTrendDate(req.query.start))) {
    start.setDate(start.getDate() - rangeDays(range) + 1);
    start.setHours(0, 0, 0, 0);
  }
  const demoScope = req.tPaths.demo === true;
  const { cacheInfo, ambientCacheInfo } = resolveSensorCacheInfo({
    req, terrarium, start, end, range, rangeDays, demoScope,
    sensorHistorySource, referenceZoneId, isReferenceZone,
    readSensorCacheRange, readSensorCacheRangeForTerrariumId
  });

  if (!terrarium || isReferenceZone(terrarium) || (sensorHistorySource !== 'server' && terrarium.has_sensors === false && !cacheInfo.available)) {
    return res.json({
      range,
      aggregation: null,
      source: 'sensor_telemetry',
      buckets: [],
      metadata: {
        source_policy: 'pi_sensor_history',
        available: false,
        reason: isReferenceZone(terrarium) ? 'reference_zone' : 'no_sensors',
        cache_available: false,
        live_pi_available: false,
        ambient_available: ambientCacheInfo.available
      }
    });
  }

  const trendOpts = { range };

  if (demoScope) {
    return handleDemoSensorTrends({
      res, range, cacheInfo, ambientCacheInfo, trendOpts,
      aggregateSensorTrends, addSensorCacheMetadata
    });
  }

  if (sensorHistorySource === 'server') {
    return handleServerCanonicalSensorTrends({
      res, range, start, end, terrarium, referenceZoneId, trendOpts,
      rangeDays, fetchAllCanonicalHistory, aggregateSensorTrends, logger
    });
  }

  if (terrarium.has_sensors === false && cacheInfo.available) {
    const payload = aggregateSensorTrends(cacheInfo.rows, ambientCacheInfo.rows, trendOpts);
    return res.json(addSensorCacheMetadata(payload, cacheInfo, ambientCacheInfo, {
      sourcePolicy: 'restored_sensor_cache',
      sourceDetail: 'restored_cache_without_live_sensor_capability',
      livePiUnavailable: true
    }));
  }

  return handleLivePiSensorTrends({
    res, start, end, terrarium, referenceZoneId, trendOpts,
    cacheInfo, ambientCacheInfo, waitForAllStarted, fetchPiHistoryRange,
    getSensorTerrariumParam, formatLocalDateTime, aggregateSensorTrends,
    addSensorCacheMetadata, logger, piOfflinePayload
  });
}

const EXPORT_KEYS = new Set(['terrarium', 'format', 'range', 'date', 'as_of']);
const INSTANT = /^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/;

function exportScopeError(req, deps) {
  const { terrarium: id } = req.query;
  if (typeof id !== 'string' || !id || deps.explicitTerrariumId(req) !== id) {
    return [400, 'TERRARIUM_INVALID', 'An explicit terrarium identifier is required.'];
  }
  const scope = req.tPaths;
  if (scope?.terrariumId !== id || scope.terrarium?.id !== id) {
    return [404, 'TERRARIUM_NOT_FOUND', 'Terrarium not found.'];
  }
  if (deps.isReferenceZone(scope.terrarium)) {
    return [400, 'SENSOR_TRENDS_REFERENCE_ZONE', 'Select an enclosure to download sensor trends.'];
  }
  // A partial path object could cause the config reader to resolve the real default enclosure.
  const hasPaths = [scope.notesDir, scope.configFile, scope.sensorsDir].every(value => typeof value === 'string' && value.length > 0);
  if (!hasPaths || (scope.demo && !scope.workspaceKey)) {
    return [503, 'SENSOR_HISTORY_UNAVAILABLE', 'Enclosure data is unavailable.'];
  }
  return null;
}

function exportWindowError(query, deps) {
  const { format, range, date, as_of: anchor } = query;
  if (Object.keys(query).some(key => !EXPORT_KEYS.has(key)) || !['csv', 'json'].includes(format)) {
    return [400, 'SENSOR_EXPORT_QUERY_INVALID', 'Choose CSV or JSON and a supported Trends window.'];
  }
  if (typeof range !== 'string' || !Object.hasOwn(deps.trendRangeDays, range) || deps.trendRangeDays[range] > 366) {
    return [400, 'SENSOR_QUERY_RANGE_INVALID', 'Sensor trends support at most 366 days.'];
  }
  // A calendar window must also have a representable exclusive end date.
  if (!deps.isValidTrendDate(date) || date === '9999-12-31') return [400, 'TREND_WINDOW_RANGE_INVALID', 'Invalid Trends date.'];
  if (typeof anchor !== 'string' || !INSTANT.test(anchor) || !deps.isValidTrendDate(anchor.slice(0, 10)) || !Number.isFinite(Date.parse(anchor))) {
    return [400, 'INVALID_AS_OF', 'An ISO timestamp with timezone is required.'];
  }
  return null;
}

async function exportSensorTrends(req, res, deps) {
  res.set('Cache-Control', 'private, no-store');
  const invalid = exportScopeError(req, deps) || exportWindowError(req.query, deps);
  if (invalid) {
    const [status, code, error] = invalid;
    return res.status(status).json({ code, error });
  }
  const { format, range, date, as_of } = req.query;
  let config;
  try {
    config = deps.loadConfig(req.tPaths, { strict: true });
  } catch {
    return res.status(503).json({ code: 'SENSOR_CONFIG_UNAVAILABLE', error: 'Enclosure configuration is unavailable.' });
  }
  try {
    const payload = await deps.sensorsService.compileSensorTrendWindow({
      query: { format: 'v2', range: deps.normalizeRange(range), date, as_of },
      tPaths: req.tPaths, referenceZoneId: deps.referenceZoneId, isReferenceZone: deps.isReferenceZone
    });
    if (payload.metadata.available === false) {
      return res.status(409).json({ code: 'SENSOR_TRENDS_UNAVAILABLE', error: 'Sensor telemetry is unavailable.' });
    }
    if (req.tPaths.demo && payload.metadata.source_policy !== 'demo_session_cache') {
      return res.status(503).json({ code: 'SENSOR_HISTORY_UNAVAILABLE', error: 'Demo history is unavailable.' });
    }
    const result = deps.formatSensorTrendsExport({ format, payload, terrariumId: req.tPaths.terrariumId,
      temperatureUnit: config.temperatureUnit });
    res.set('Content-Type', result.contentType);
    res.set('X-Content-Type-Options', 'nosniff');
    res.set('Content-Disposition', `attachment; filename="${result.filename}"`);
    return res.send(result.body);
  } catch (err) {
    if (err.status === 400) return res.status(400).json({ code: 'TREND_WINDOW_RANGE_INVALID', error: 'Invalid Trends window.' });
    if (err.status === 503) return res.status(503).json({ code: 'SENSOR_HISTORY_UNAVAILABLE', error: 'Sensor history is unavailable.' });
    return res.status(500).json({ code: 'SENSOR_EXPORT_FAILED', error: 'Could not prepare the download.' });
  }
}

function createSensorTrendsRouter(deps) {
  const service = deps.sensorsService;
  const router = (deps.createRouter || express.Router)();

  router.get('/api/sensor-trends/export', (req, res) => exportSensorTrends(req, res, deps));

  router.get('/api/sensor-trends', async (req, res) => {
    try {
      if (req.query.format === 'v2') {
        if (!service || typeof service.compileSensorTrendWindow !== 'function') throw new Error('Trend window authority is unavailable.');
        return res.json(await service.compileSensorTrendWindow({
          query: req.query,
          tPaths: req.tPaths,
          referenceZoneId: deps.referenceZoneId,
          isReferenceZone: deps.isReferenceZone
        }));
      }
      return await handleLegacySensorTrends(req, res, deps);
    } catch (err) {
      const logger = deps.logger || console;
      logger.error('Sensor trends API error:', err);
      const status = Number.isInteger(err.status) ? err.status : 500;
      return res.status(status).json({ error: err.message || 'Failed to compile sensor trends', code: err.code });
    }
  });

  return router;
}

module.exports = { createSensorTrendsRouter };
