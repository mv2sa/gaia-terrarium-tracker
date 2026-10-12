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

function createSensorTrendsRouter(deps) {
  const service = deps.sensorsService;
  const router = (deps.createRouter || express.Router)();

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
