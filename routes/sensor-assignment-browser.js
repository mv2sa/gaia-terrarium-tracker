'use strict';
const express = require('express');
const { canonicalBytes, parseBoundedCompanionDocument } = require('../lib/sensor-logical-series-canonical');

function send(res, status, value) {
  res.set('Cache-Control', 'no-store');
  return res.status(status).json(value);
}

function normalizeSchema(runtimeSchema) {
  if (runtimeSchema === undefined || runtimeSchema === null) return 'v7';
  if (typeof runtimeSchema !== 'string') {
    throw Object.assign(new Error('runtimeSchema must be v7, v8, v9, or v10'), { code: 'SENSOR_ASSIGNMENT_RUNTIME_SCHEMA_INVALID' });
  }
  const normalized = runtimeSchema.trim().toLowerCase();
  if (!['v7', 'v8', 'v9', 'v10'].includes(normalized)) {
    throw Object.assign(new Error('runtimeSchema must be v7, v8, v9, or v10'), { code: 'SENSOR_ASSIGNMENT_RUNTIME_SCHEMA_INVALID' });
  }
  return normalized;
}

function normalizeControlsEnabled(assignmentControlsEnabled, controlsEnabled) {
  const value = assignmentControlsEnabled !== undefined ? assignmentControlsEnabled : controlsEnabled;
  if (typeof value === 'boolean') return value;
  if (typeof value === 'string') {
    const trimmed = value.trim().toLowerCase();
    if (trimmed === 'true' || trimmed === '1' || trimmed === 'enabled') return true;
    if (trimmed === 'false' || trimmed === '0' || trimmed === 'disabled' || trimmed === '') return false;
    throw Object.assign(new Error('Invalid assignment controls flag'), { code: 'SENSOR_ASSIGNMENT_CONTROLS_FLAG_INVALID' });
  }
  if (typeof value === 'number') {
    if (value === 1) return true;
    if (value === 0) return false;
    throw Object.assign(new Error('Invalid assignment controls flag'), { code: 'SENSOR_ASSIGNMENT_CONTROLS_FLAG_INVALID' });
  }
  if (value === undefined || value === null) return false;
  throw Object.assign(new Error('Invalid assignment controls flag'), { code: 'SENSOR_ASSIGNMENT_CONTROLS_FLAG_INVALID' });
}

function createSensorAssignmentBrowserRouter({
  createRouter = express.Router,
  service,
  runtimeSchema = 'v7',
  assignmentControlsEnabled,
  controlsEnabled,
  purposeEditEnabled = false,
  historicalCatalog = false
} = {}) {
  const schema = normalizeSchema(runtimeSchema);
  const isHistorical = Boolean(historicalCatalog || service?.historicalCatalog);
  const isControlsEnabled = normalizeControlsEnabled(assignmentControlsEnabled, controlsEnabled);
  const controlsHeaderValue = isControlsEnabled ? 'enabled' : 'disabled';
  if (typeof purposeEditEnabled !== 'boolean') throw Object.assign(new Error('Invalid Purpose edit flag'), { code: 'SENSOR_PURPOSE_EDIT_FLAG_INVALID' });
  const purposeHeaderValue = schema === 'v10' ? (purposeEditEnabled ? 'enabled' : 'disabled') : 'unavailable';
  const router = createRouter();
  const conflict = new Set([
    'SENSOR_ASSIGNMENT_STALE_VERSION',
    'SENSOR_ASSIGNMENT_OPERATION_CONFLICT',
    'SENSOR_ASSIGNMENT_SCOPE_CONFLICT',
    'SENSOR_ASSIGNMENT_OPERATION_UNAVAILABLE',
    'SENSOR_ASSIGNMENT_NAME_CONFLICT',
    'SENSOR_ASSIGNMENT_CHANNEL_CONFLICT',
    'SENSOR_ASSIGNMENT_MOVE_BLOCKED',
    'SENSOR_LOGICAL_RENAME_CONFLICT',
    'SENSOR_LOGICAL_STALE_VERSION',
    'SENSOR_LOGICAL_SERIES_STAGED',
    'SENSOR_LOGICAL_NAME_RESERVED',
    'SENSOR_LOGICAL_IMPORT_CONFLICT',
    'SENSOR_LOGICAL_NAME_CONFLICT',
    'SENSOR_LOGICAL_PURPOSE_CONFLICT',
    'SENSOR_LOGICAL_PURPOSE_STALE_VERSION',
    'SENSOR_LOGICAL_IMPORT_OPERATION_CONFLICT'
  ]);

  const run = (fn, res, beforeSend) => {
    try {
      const value = fn();
      if (typeof beforeSend === 'function') beforeSend(res);
      return send(res, value?.result === 'transition' ? 201 : 200, value);
    } catch (e) {
      const status = e.status || (e.retryable ? 503 : conflict.has(e.code) ? 409 : (e.code === 'SENSOR_LOGICAL_SERIES_NOT_FOUND' || e.code === 'SENSOR_ASSIGNMENT_SOURCE_UNKNOWN') ? 404 : 400);
      return send(res, status, { code: e.code || 'SENSOR_ASSIGNMENT_INVALID', ...(e.retryable ? { retryable: true } : {}) });
    }
  };

  const requireLogicalSeriesV9 = (_req, res, next) => (schema === 'v9' || schema === 'v10')
    ? next()
    : send(res, 409, { code: 'SENSOR_LOGICAL_SERIES_V9_REQUIRED' });

  const requireLogicalSeriesRead = (_req, res, next) => (schema === 'v9' || schema === 'v10' || isHistorical)
    ? next()
    : send(res, 409, { code: 'SENSOR_LOGICAL_SERIES_V9_REQUIRED' });

  router.get('/api/sensors/map', (req, res, next) => {
    res.set('Cache-Control', 'no-store');
    if (schema === 'v7' && !isHistorical) return next();
    res.set('X-Sensor-Logical-Series', (schema === 'v9' || schema === 'v10' || isHistorical) ? 'available' : 'unavailable');
    res.set('X-Sensor-Assignment-Controls', controlsHeaderValue);
    res.set('X-Sensor-Purpose-Edit', purposeHeaderValue);
    if (req.query.operation_id !== undefined) return run(() => service.operationStatus(req.query.operation_id), res);
    return run(() => service.list(), res);
  });

  router.put('/api/sensors/map', (req, res) => run(() => {
    const moveSource = req.get('X-Sensor-Move-Source');
    return moveSource === undefined ? service.request(req.body, req.auth?.user?.id)
      : service.request(req.body, req.auth?.user?.id, moveSource, req.get('X-Sensor-Move-Series'));
  }, res));

  router.post('/api/sensors/map/cancel', (req, res) => {
    if (!req.body || Object.keys(req.body).length !== 1 || typeof req.body.operation_id !== 'string') {
      return send(res, 400, { code: 'SENSOR_ASSIGNMENT_INVALID' });
    }
    return run(() => service.cancel(req.body, req.auth?.user?.id), res);
  });

  router.get('/api/sensors/logical-series', requireLogicalSeriesRead, (req, res) => {
    res.set('X-Sensor-Purpose-Edit', purposeHeaderValue);
    const format = req.query.format;
    if (format !== undefined && format !== 'v1' && format !== 'v2') return send(res, 400, { code: 'SENSOR_LOGICAL_PROJECTION_VERSION_INVALID' });
    if (schema !== 'v10' && !isHistorical && format === 'v2') return send(res, 400, { code: 'SENSOR_LOGICAL_PROJECTION_V2_UNAVAILABLE' });
    return run(() => service.listLogicalSeries(format === 'v2' ? 2 : 1), res);
  });

  router.post('/api/sensors/logical-series/:seriesId/rename', requireLogicalSeriesV9, (req, res) => {
    return run(() => service.renameLogicalSeries(req.params.seriesId, req.body, req.auth?.user?.id), res);
  });

  router.post('/api/sensors/logical-series/:seriesId/purpose', requireLogicalSeriesV9, (req, res) => {
    return run(() => service.updatePurpose(req.params.seriesId, req.body, req.auth?.user?.id), res);
  });

  router.post('/api/sensors/reassign', requireLogicalSeriesV9, (req, res) => run(() => service.reassign(req.body, req.auth?.user?.id), res));

  router.post('/api/sensors/assign', requireLogicalSeriesV9, (req, res) => run(() => service.assign(req.body, req.auth?.user?.id), res));

  router.post('/api/sensors/move/destination', requireLogicalSeriesV9, (req, res) => run(() => service.moveDestination(req.body, req.auth?.user?.id), res));

  router.get('/api/sensors/logical-series/export', requireLogicalSeriesV9, (req, res) => run(
    () => service.exportLogicalMetadata(req.query.format),
    res,
    r => r.set('Content-Disposition', 'attachment; filename="gaia-sensor-logical-series.json"')
  ));

  const parseImportBody = (req, res, next) => {
    if (Buffer.isBuffer(req.body)) {
      if (req.body.length > 1048576) {
        return send(res, 400, { code: 'SENSOR_LOGICAL_IMPORT_SIZE_EXCEEDED' });
      }
      try {
        const raw = req.body;
        req.body = JSON.parse(raw.toString('utf8'));
        if (!raw.equals(canonicalBytes(req.body))) return send(res, 400, { code: 'SENSOR_LOGICAL_IMPORT_INVALID' });
      } catch (_) {
        return send(res, 400, { code: 'SENSOR_LOGICAL_IMPORT_INVALID' });
      }
    } else if (typeof req.body === 'string') {
      if (Buffer.byteLength(req.body, 'utf8') > 1048576) {
        return send(res, 400, { code: 'SENSOR_LOGICAL_IMPORT_SIZE_EXCEEDED' });
      }
      try {
        req.body = JSON.parse(req.body);
      } catch (_) {
        return send(res, 400, { code: 'SENSOR_LOGICAL_IMPORT_INVALID' });
      }
    }
    if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)) {
      return send(res, 400, { code: 'SENSOR_LOGICAL_IMPORT_INVALID' });
    }
    next();
  };

  router.post('/api/sensors/logical-series/import/preview', requireLogicalSeriesV9, parseImportBody, (req, res) => run(() => service.previewLogicalMetadata(schema === 'v10' ? canonicalBytes(req.body) : parseBoundedCompanionDocument(canonicalBytes(req.body)).bytes), res));

  router.post('/api/sensors/logical-series/import/apply', requireLogicalSeriesV9, parseImportBody, (req, res) => run(() => service.applyLogicalMetadata(req.body, req.auth?.user?.id), res));

  router.use((err, req, res, next) => {
    if (err && (err.type === 'entity.too.large' || err.status === 413)) {
      return send(res, 400, { code: 'SENSOR_LOGICAL_IMPORT_SIZE_EXCEEDED' });
    }
    if (err) {
      return send(res, 400, { code: 'SENSOR_LOGICAL_IMPORT_INVALID' });
    }
    next();
  });

  return router;
}

module.exports = { createSensorAssignmentBrowserRouter };
