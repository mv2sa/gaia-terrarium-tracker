'use strict';

const express = require('express');
const { createBackupKeysService } = require('../lib/services/backup-keys');

const NO_STORE = 'private, no-store';
const SAFE_COPY = 'The backup key request could not be completed.';
const RATE_COPY = 'Too many recent key confirmations. Try again later.';

function ownCode(error) {
  if (error === null || typeof error !== 'object') return '';
  const descriptor = Object.getOwnPropertyDescriptor(error, 'code');
  if (!descriptor || !Object.hasOwn(descriptor, 'value') || typeof descriptor.value !== 'string' ||
      !/^(?:BACKUP_KEY_[A-Z_]+|C07C_[A-Z_]+|C07B_[A-Z_]+)$/.test(descriptor.value)) return '';
  return descriptor.value;
}

function responseStatus(code) {
  if (code === 'BACKUP_KEY_OWNER_REQUIRED' || code === 'C07C_AUTHORITY_REQUIRED' ||
      code === 'C07B_AUTHORITY_REQUIRED') return 403;
  if (code === 'BACKUP_KEY_CONFIRM_RATE_LIMITED') return 429;
  if (code === 'BACKUP_KEY_CONFIRMATION_FAILED') return 401;
  if (code === 'BACKUP_KEY_CONFIRMATION_REQUIRED') return 401;
  if (code.includes('INVALID_INPUT')) return 400;
  if (code === 'C07C_REVISION_MISMATCH' || code === 'C07C_CONFLICT' ||
      code === 'C07C_INVALID_TRANSITION' || code === 'C07C_LIMIT_EXCEEDED') return 409;
  if (code === 'C07C_RECOVERY_REQUIRED' || code === 'C07C_NOT_INITIALIZED' ||
      code === 'BACKUP_KEY_NOT_CONFIGURED' || code === 'BACKUP_KEY_MANAGEMENT_DISABLED') return 503;
  if (code === 'C07C_PROVIDER_REFUSED') return 409;
  return 503;
}

function sendFailure(res, error) {
  if (res.headersSent) {
    if (typeof res.destroy === 'function') res.destroy();
    return undefined;
  }
  const code = ownCode(error) || 'BACKUP_KEY_UNAVAILABLE';
  const status = responseStatus(code);
  if (code === 'BACKUP_KEY_CONFIRM_RATE_LIMITED') {
    const descriptor = Object.getOwnPropertyDescriptor(error, 'retryAfter');
    const value = descriptor && Object.hasOwn(descriptor, 'value') ? descriptor.value : undefined;
    const retryAfter = Number.isSafeInteger(value) ? Math.min(3600, Math.max(1, value)) : 60;
    res.setHeader('Retry-After', String(retryAfter));
  }
  return res.status(status).json({ code, error: code === 'BACKUP_KEY_CONFIRM_RATE_LIMITED' ? RATE_COPY : SAFE_COPY });
}

function sendRecoveryBytes(res, bytes) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const clean = () => {
      res.removeListener('finish', onFinish);
      res.removeListener('error', onError);
      res.removeListener('close', onClose);
    };
    const onFinish = () => {
      settled = true;
      clean();
      resolve();
    };
    const onError = () => {
      if (settled) return;
      settled = true;
      clean();
      reject(Object.assign(new Error('BACKUP_KEY_DOWNLOAD_INTERRUPTED'), {
        code: 'BACKUP_KEY_DOWNLOAD_INTERRUPTED'
      }));
    };
    const onClose = () => {
      if (!res.writableFinished) onError();
    };
    res.once('finish', onFinish);
    res.once('error', onError);
    res.once('close', onClose);
    try { res.end(bytes); }
    catch (_) { onError(); }
  });
}

function createBackupKeysRouter(deps) {
  const { createRouter = express.Router } = deps;
  const service = deps.service || (deps.serviceDeps ? createBackupKeysService(deps.serviceDeps) : null);
  if (!service || ['status', 'confirm', 'operate', 'download'].some(name => typeof service[name] !== 'function')) {
    throw new TypeError('Backup key service is required.');
  }
  const router = createRouter();
  router.use((_req, res, next) => {
    res.setHeader('Cache-Control', NO_STORE);
    return next();
  });

  router.get('/api/backup/keys/status', (req, res) => {
    try { return res.status(200).json(service.status(req)); }
    catch (error) { return sendFailure(res, error); }
  });

  router.post('/api/backup/keys/confirm', async (req, res) => {
    try { return res.status(200).json(await service.confirm(req, req.body)); }
    catch (error) { return sendFailure(res, error); }
  });

  router.post('/api/backup/keys/operations', async (req, res) => {
    try { return res.status(200).json(await service.operate(req, req.body)); }
    catch (error) { return sendFailure(res, error); }
  });

  router.post('/api/backup/keys/exports/:exportId/download', async (req, res) => {
    try {
      await service.download(req, req.body, bytes => {
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        res.setHeader('Content-Disposition', 'attachment; filename="backup-recovery-key.json"');
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.setHeader('Content-Length', String(bytes.length));
        return sendRecoveryBytes(res, bytes);
      });
    } catch (error) { return sendFailure(res, error); }
    return undefined;
  });
  return router;
}

module.exports = { createBackupKeysRouter };
