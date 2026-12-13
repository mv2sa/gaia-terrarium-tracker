'use strict';

const express = require('express');
const { createBackupRetentionService } = require('../lib/services/backup-retention');

const NO_STORE = 'private, no-store';
const SAFE_CODE = /^BACKUP_RETENTION_(?:AUTHORITY_REQUIRED|INVALID_POLICY|INVALID_INPUT|PREVIEW_UNAVAILABLE)$/;
const SAFE_COPY_MAP = Object.freeze({
  BACKUP_RETENTION_AUTHORITY_REQUIRED: 'Owner authorization is required.',
  BACKUP_RETENTION_INVALID_POLICY: 'The retention policy is invalid.',
  BACKUP_RETENTION_INVALID_INPUT: 'The retention preview request is invalid.',
  BACKUP_RETENTION_PREVIEW_UNAVAILABLE: 'The retention preview is unavailable.'
});

function errorCode(error) {
  if (!error || typeof error !== 'object') return '';
  const descriptor = Object.getOwnPropertyDescriptor(error, 'code');
  if (!descriptor || !Object.hasOwn(descriptor, 'value') || typeof descriptor.value !== 'string' ||
      !SAFE_CODE.test(descriptor.value)) return '';
  return descriptor.value;
}

function statusFor(code) {
  if (code === 'BACKUP_RETENTION_AUTHORITY_REQUIRED') return 403;
  if (code === 'BACKUP_RETENTION_INVALID_POLICY' || code === 'BACKUP_RETENTION_INVALID_INPUT') return 400;
  return 503;
}

function sendFailure(res, error) {
  if (res.headersSent) {
    if (typeof res.destroy === 'function') res.destroy();
    return undefined;
  }
  const code = errorCode(error) || 'BACKUP_RETENTION_PREVIEW_UNAVAILABLE';
  return res.status(statusFor(code)).json({ code, error: SAFE_COPY_MAP[code] });
}

function noStore(_req, res, next) {
  res.setHeader('Cache-Control', NO_STORE);
  return next();
}

function createBackupRetentionRouter(deps = {}) {
  const { createRouter = express.Router } = deps;
  const service = deps.service || (deps.serviceDeps ? createBackupRetentionService(deps.serviceDeps) : null);
  if (!service || typeof service.preview !== 'function') throw new TypeError('Backup retention service is required.');
  const router = createRouter();
  router.post('/api/backup/retention/preview', noStore, async (req, res) => {
    try { return res.status(200).json(await service.preview(req, req.body)); }
    catch (error) { return sendFailure(res, error); }
  });
  return router;
}

module.exports = Object.freeze({ createBackupRetentionRouter, errorCode, statusFor, sendFailure });
