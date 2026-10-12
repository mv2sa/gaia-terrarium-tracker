'use strict';

const express = require('express');
const { adaptLatestToV2, adaptHistoryToV2 } = require('../lib/sensor-series-adapters');

function createSensorsRouter(deps) {
  const {
    fs,
    path,
    piClient,
    piOfflinePayload,
    getSensorTerrariumParam,
    writeSensorLogAtomic,
    logger,
    sensorHistorySource = 'pi',
    sensorsService
  } = deps;
  const router = (deps.createRouter || express.Router)();

  // Real-time proxy
  router.get('/api/sensors/latest', async (req, res) => {
    const terrarium = req.tPaths.terrarium;
    const piTerrariumParam = getSensorTerrariumParam(terrarium);
    const formatV2 = req.query.format === 'v2';

    try {
      const data = await piClient.getJson(`/api/sensors/latest?terrarium=${piTerrariumParam}`);
      if (formatV2) {
        const v2 = adaptLatestToV2(data, {
          terrariumId: terrarium.id,
          logicalSeriesResolver: deps.logicalSeriesResolver || sensorsService?.logicalSeriesResolver,
          allowLegacy: !(deps.logicalSeriesResolver || sensorsService?.logicalSeriesResolver)
        });
        return res.json(v2);
      }
      res.json(data);
    } catch (error) {
      logger.error(`Failed to contact Pi sensor API for ${terrarium.id}:`, error.message);
      res.status(503).json(piOfflinePayload());
    }
  });

  // ─── Sensor probe assignment map (proxied to the Pi) ────────────────────────────────
  // Lets the dashboard assign each physical probe (multiplexer channel) to a terrarium and
  // give it a label, instead of the mapping being hard-coded on the Pi.
  router.get('/api/sensors/map', async (req, res) => {
    try {
      res.json(await piClient.getJson('/api/sensors/map', {
        terrariumId: req.tPaths?.terrariumId
      }));
    } catch (error) {
      logger.error('Failed to fetch sensor map from Pi:', error.message);
      res.status(503).json(piOfflinePayload());
    }
  });

  // Report which multiplexer channels have a live probe and how each is currently assigned.
  router.get('/api/sensors/scan', async (req, res) => {
    try {
      res.json(await piClient.getJson('/api/sensors/scan', {
        terrariumId: req.tPaths?.terrariumId
      }));
    } catch (error) {
      logger.error('Failed to fetch sensor scan from Pi:', error.message);
      res.status(503).json(piOfflinePayload());
    }
  });

  // Report which (terrarium,label) pairs already have stored history, so the dashboard can warn before
  // a new probe assignment merges its readings into a prior probe's series (data is keyed by label).
  router.post('/api/sensors/history/exists', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    try {
      res.json(await sensorsService.checkHistoryPresence(req.body || {}));
    } catch (error) {
      const input = error.code === 'SENSOR_HISTORY_PRESENCE_INPUT_INVALID' || error.code === 'SENSOR_TERRARIUM_UNKNOWN';
      const unavailable = error.code === 'SENSOR_MAP_NORMALIZATION_UNAVAILABLE' || error.code === 'SENSOR_HISTORY_UNAVAILABLE';
      const status = input ? 400 : unavailable ? 503 : ['SENSOR_MAP_NORMALIZATION_MALFORMED', 'SENSOR_HISTORY_PRESENCE_MALFORMED'].includes(error.code) ? 502 : 503;
      res.status(status).json({ code: error.code || 'SENSOR_HISTORY_UNAVAILABLE', error: error.message });
    }
  });

  // Daily historic logs retrieval with lazy-loading cache fallback
  router.get('/api/sensors/history', async (req, res) => {
    const { date } = req.query; // YYYY-MM-DD
    const terrarium = req.tPaths.terrarium;
    const formatV2 = req.query.format === 'v2';
    if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      return res.status(400).json({ error: 'Valid date query param required.' });
    }

    const start = localDayStart(date);
    const end = new Date(start);
    end.setDate(end.getDate() + 1);
    if (sensorHistorySource === 'server') {
      try {
        const result = await sensorsService.fetchHistory(terrarium.id, start.toISOString(), end.toISOString(), {
          limit: req.query.limit === undefined ? undefined : Number(req.query.limit),
          cursor: req.query.cursor,
          format: req.query.format
        });
        res.set('X-TT-History-Source', 'server');
        if (result.nextCursor || result.next_cursor) res.set('X-TT-History-Next-Cursor', result.nextCursor || result.next_cursor);
        return res.json(formatV2 ? result : result.rows);
      } catch (error) {
        return res.status(error.code === 'SENSOR_QUERY_PAGE_INVALID' ? 400 : 503)
          .json({ code: error.code || 'SENSOR_HISTORY_UNAVAILABLE', error: error.message });
      }
    }
    res.set('X-TT-History-Source', 'pi');

    const logDir = req.tPaths.sensorsDir;
    if (!fs.existsSync(logDir)) {
      fs.mkdirSync(logDir, { recursive: true });
    }
    const logFile = path.join(logDir, `${date}-sensors.jsonl`);

    if (fs.existsSync(logFile)) {
      try {
        const lines = fs.readFileSync(logFile, 'utf8').trim().split('\n');
        const rows = lines.filter(Boolean).map(line => JSON.parse(line));
        if (formatV2) {
          return res.json(adaptHistoryToV2(rows, {
            terrariumId: terrarium.id,
            logicalSeriesResolver: deps.logicalSeriesResolver || sensorsService?.logicalSeriesResolver,
            allowLegacy: !(deps.logicalSeriesResolver || sensorsService?.logicalSeriesResolver)
          }));
        }
        return res.json(rows);
      } catch (err) {
        return res.status(500).json({ error: 'Failed to read local sensor logs: ' + err.message });
      }
    }

    // Lazy load fallback: Fetch from Pi on demand if missing (e.g. if cron was offline/failed)
    try {
      logger.log(`Cache miss: Fetching sensor history for ${terrarium.id} on ${date} from Pi...`);
      const start = `${date}T00:00:00`;
      // Calculate exclusive upper limit (next day T00:00:00) to avoid sqlite float string truncation exclusions
      const parts = date.split('-');
      const current = new Date(parts[0], parts[1] - 1, parts[2]);
      const nextDay = new Date(current);
      nextDay.setDate(nextDay.getDate() + 1);
      const pad = (n) => String(n).padStart(2, '0');
      const end = `${nextDay.getFullYear()}-${pad(nextDay.getMonth() + 1)}-${pad(nextDay.getDate())}T00:00:00`;

      const piTerrariumParam = getSensorTerrariumParam(terrarium);

      const data = await piClient.getJson(`/api/sensors/history?start=${start}&end=${end}&terrarium=${piTerrariumParam}`);

      if (data && data.length > 0) {
        writeSensorLogAtomic(logFile, data);
        if (formatV2) {
          return res.json(adaptHistoryToV2(data, {
            terrariumId: terrarium.id,
            logicalSeriesResolver: deps.logicalSeriesResolver || sensorsService?.logicalSeriesResolver,
            allowLegacy: !(deps.logicalSeriesResolver || sensorsService?.logicalSeriesResolver)
          }));
        }
        return res.json(data);
      }
      if (formatV2) {
        return res.json(adaptHistoryToV2([], {
          terrariumId: terrarium.id,
          logicalSeriesResolver: deps.logicalSeriesResolver || sensorsService?.logicalSeriesResolver,
          allowLegacy: !(deps.logicalSeriesResolver || sensorsService?.logicalSeriesResolver)
        }));
      }
      return res.json([]);
    } catch (error) {
      logger.error(`Failed to fetch sensor history from Pi for ${date} (${terrarium.id}):`, error.message);
      res.status(503).json(piOfflinePayload('Pi sensors offline and no local cache available'));
    }
  });

  return router;
}

function localDayStart(date) {
  const [year, month, day] = date.split('-').map(Number);
  return new Date(year, month - 1, day);
}

module.exports = { createSensorsRouter };
