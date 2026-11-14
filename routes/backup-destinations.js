'use strict';

const express = require('express');
const { createBackupDestinationService } = require('../lib/services/backup-destinations');

const NO_STORE = 'private, no-store';
const SAFE_CODE = /^(?:BACKUP_DELIVERY_(?:AUTHORITY_REQUIRED|INVALID_INPUT|NOT_FOUND|CONFLICT|CONFIG_UNAVAILABLE|CONFIG_STALE|SOURCE_UNAVAILABLE|SOURCE_MISMATCH|CAPACITY_INSUFFICIENT|DISK_FULL|CANCELLED|JOURNAL_UNAVAILABLE|COMPLETION_UNCERTAIN|RECONCILIATION_REQUIRED|DESTINATION_UNAVAILABLE|FILESYSTEM_UNSUPPORTED|IO_FAILED|CLOSE_UNCERTAIN|OWNERSHIP_UNCERTAIN|READBACK_UNCERTAIN))$/;
const SAFE_COPY = 'The backup delivery could not be completed.';

function errorCode(error) {
  if (!error || typeof error !== 'object') return '';
  const descriptor = Object.getOwnPropertyDescriptor(error, 'code');
  if (!descriptor || !Object.hasOwn(descriptor, 'value') || typeof descriptor.value !== 'string' ||
      !SAFE_CODE.test(descriptor.value)) return '';
  return descriptor.value;
}

function statusFor(code) {
  if (code === 'BACKUP_DELIVERY_AUTHORITY_REQUIRED') return 403;
  if (code === 'BACKUP_DELIVERY_INVALID_INPUT') return 400;
  if (code === 'BACKUP_DELIVERY_NOT_FOUND') return 404;
  if (code === 'BACKUP_DELIVERY_CAPACITY_INSUFFICIENT') return 507;
  if (code === 'BACKUP_DELIVERY_CONFLICT' || code === 'BACKUP_DELIVERY_CONFIG_STALE' ||
      code === 'BACKUP_DELIVERY_SOURCE_UNAVAILABLE' || code === 'BACKUP_DELIVERY_SOURCE_MISMATCH') return 409;
  return 503;
}

function sendFailure(res, error) {
  if (res.headersSent) {
    if (typeof res.destroy === 'function') res.destroy();
    return undefined;
  }
  const code = errorCode(error) || 'BACKUP_DELIVERY_IO_FAILED';
  return res.status(statusFor(code)).json({ code, error: SAFE_COPY });
}

function noStore(_req, res, next) {
  res.setHeader('Cache-Control', NO_STORE);
  return next();
}

function createBackupDestinationRouter(deps = {}) {
  const { createRouter = express.Router } = deps;
  const service = deps.service || (deps.serviceDeps ? createBackupDestinationService(deps.serviceDeps) : null);
  if (!service || ['status', 'create', 'get', 'cancel'].some(name => typeof service[name] !== 'function')) {
    throw new TypeError('Backup destination service is required.');
  }
  const router = createRouter();
  router.get('/api/backup/destinations', noStore, async (req, res) => {
    try { return res.status(200).json(await service.status(req, req.query)); }
    catch (error) { return sendFailure(res, error); }
  });
  router.post('/api/backup/deliveries', noStore, async (req, res) => {
    try { return res.status(202).json(await service.create(req, req.body)); }
    catch (error) { return sendFailure(res, error); }
  });
  router.get('/api/backup/deliveries/:id', noStore, async (req, res) => {
    try { return res.status(200).json(await service.get(req, req.params.id)); }
    catch (error) { return sendFailure(res, error); }
  });
  router.post('/api/backup/deliveries/:id/cancel', noStore, async (req, res) => {
    try { return res.status(200).json(await service.cancel(req, req.params.id, req.body)); }
    catch (error) { return sendFailure(res, error); }
  });
  return router;
}

module.exports = Object.freeze({ createBackupDestinationRouter, errorCode, statusFor, sendFailure });
