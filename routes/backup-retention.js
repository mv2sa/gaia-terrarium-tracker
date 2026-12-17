'use strict';

const express = require('express');
const { createBackupRetentionService } = require('../lib/services/backup-retention');

const NO_STORE = 'private, no-store';
const SAFE_CODE = /^BACKUP_RETENTION_(?:AUTHORITY_REQUIRED|RESTORED_READ_ONLY|INVALID_POLICY|INVALID_INPUT|CONFIRMATION_REQUIRED|PREVIEW_STALE|SURVIVING_ARCHIVE_CORRUPT|ACTIVE_CONTENTION|LOCK_HELD|SCOPE_FAIL_CLOSED|DISK_FULL|AUDIT_UNAVAILABLE|APPLY_INTERRUPTED|APPLY_PARTIAL|APPLY_UNAVAILABLE|PREVIEW_UNAVAILABLE)$/;
const SAFE_COPY_MAP = Object.freeze({
  BACKUP_RETENTION_AUTHORITY_REQUIRED: 'Owner authorization is required.',
  BACKUP_RETENTION_RESTORED_READ_ONLY: 'Retention apply is disabled in restored read-only mode.',
  BACKUP_RETENTION_INVALID_POLICY: 'The retention policy is invalid.',
  BACKUP_RETENTION_INVALID_INPUT: 'The retention preview request is invalid.',
  BACKUP_RETENTION_CONFIRMATION_REQUIRED: 'An explicit preview digest confirmation is required.',
  BACKUP_RETENTION_PREVIEW_STALE: 'The retention preview digest no longer matches the current inventory.',
  BACKUP_RETENTION_SURVIVING_ARCHIVE_CORRUPT: 'A surviving protected archive failed full content verification.',
  BACKUP_RETENTION_ACTIVE_CONTENTION: 'Retention apply is blocked by an active backup, delivery, or restore operation.',
  BACKUP_RETENTION_LOCK_HELD: 'A backup destination retention lock is already held.',
  BACKUP_RETENTION_SCOPE_FAIL_CLOSED: 'Retention apply cannot proceed while a selected scope is fail-closed.',
  BACKUP_RETENTION_DISK_FULL: 'Retention apply failed due to insufficient storage space.',
  BACKUP_RETENTION_AUDIT_UNAVAILABLE: 'The retention audit log is unavailable.',
  BACKUP_RETENTION_APPLY_INTERRUPTED: 'A previous retention apply was interrupted and has been reconciled.',
  BACKUP_RETENTION_APPLY_PARTIAL: 'Retention apply stopped after an error with partial deletions.',
  BACKUP_RETENTION_APPLY_UNAVAILABLE: 'Retention apply is unavailable.',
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
  if (code === 'BACKUP_RETENTION_AUTHORITY_REQUIRED' || code === 'BACKUP_RETENTION_RESTORED_READ_ONLY') return 403;
  if (code === 'BACKUP_RETENTION_INVALID_POLICY' || code === 'BACKUP_RETENTION_INVALID_INPUT' ||
      code === 'BACKUP_RETENTION_CONFIRMATION_REQUIRED') return 400;
  if (code === 'BACKUP_RETENTION_PREVIEW_STALE' || code === 'BACKUP_RETENTION_SURVIVING_ARCHIVE_CORRUPT' ||
      code === 'BACKUP_RETENTION_ACTIVE_CONTENTION' || code === 'BACKUP_RETENTION_LOCK_HELD' ||
      code === 'BACKUP_RETENTION_SCOPE_FAIL_CLOSED') return 409;
  if (code === 'BACKUP_RETENTION_DISK_FULL') return 507;
  return 503;
}

function extractSafePartialApply(error) {
  if (!error || typeof error !== 'object') return null;
  const desc = Object.getOwnPropertyDescriptor(error, 'partialApply');
  const value = desc && Object.hasOwn(desc, 'value') ? desc.value : null;
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  return {
    apply_id: typeof value.apply_id === 'string' ? value.apply_id : '',
    status: typeof value.status === 'string' ? value.status : 'partial_failure',
    preview_digest: typeof value.preview_digest === 'string' ? value.preview_digest : '',
    audit_persisted: Boolean(value.audit_persisted),
    totals: value.totals || null,
    scopes: Array.isArray(value.scopes) ? value.scopes : []
  };
}

function extractAuditReference(error) {
  if (!error || typeof error !== 'object') return null;
  const refDesc = Object.getOwnPropertyDescriptor(error, 'auditReference');
  const direct = refDesc && Object.hasOwn(refDesc, 'value') ? refDesc.value : null;
  const partialDesc = Object.getOwnPropertyDescriptor(error, 'partialApply');
  const fallback = partialDesc && Object.hasOwn(partialDesc, 'value') ? partialDesc.value : null;
  const source = (direct && typeof direct === 'object' && !Array.isArray(direct)) ? direct
    : ((fallback && typeof fallback === 'object' && !Array.isArray(fallback)) ? fallback : null);
  if (!source || typeof source.apply_id !== 'string' || !source.apply_id) return null;
  return {
    apply_id: source.apply_id,
    status: typeof source.status === 'string' ? source.status : 'partial_failure',
    audit_persisted: Boolean(source.audit_persisted)
  };
}

function sendFailure(res, error, fallbackCode = 'BACKUP_RETENTION_PREVIEW_UNAVAILABLE') {
  if (res.headersSent || res.writableEnded || res.destroyed) {
    if (!res.writableEnded && typeof res.destroy === 'function') res.destroy();
    return undefined;
  }
  const code = errorCode(error) || fallbackCode;
  const payload = { code, error: SAFE_COPY_MAP[code] };
  if (fallbackCode === 'BACKUP_RETENTION_APPLY_UNAVAILABLE') {
    if (code === 'BACKUP_RETENTION_AUTHORITY_REQUIRED') {
      const ref = extractAuditReference(error);
      if (ref) payload.audit_reference = ref;
    } else {
      const partial = extractSafePartialApply(error);
      if (partial) payload.partial_apply = partial;
    }
  }
  return res.status(statusFor(code)).json(payload);
}

function noStore(_req, res, next) {
  res.setHeader('Cache-Control', NO_STORE);
  return next();
}

function attachDisconnectAbort(req, res) {
  const controller = new AbortController();
  const onAbort = () => controller.abort();
  const onClose = () => { if (!res.writableEnded) controller.abort(); };
  if (typeof req?.on === 'function') req.on('aborted', onAbort);
  if (typeof res?.on === 'function') res.on('close', onClose);
  if (req?.aborted || (res?.destroyed && !res?.writableEnded)) controller.abort();
  const detach = () => {
    if (typeof req?.removeListener === 'function') req.removeListener('aborted', onAbort);
    if (typeof res?.removeListener === 'function') res.removeListener('close', onClose);
  };
  return { signal: controller.signal, detach };
}

function createBackupRetentionRouter(deps = {}) {
  const { createRouter = express.Router } = deps;
  const service = deps.service || (deps.serviceDeps ? createBackupRetentionService(deps.serviceDeps) : null);
  if (!service || typeof service.preview !== 'function') throw new TypeError('Backup retention service is required.');
  const router = createRouter();
  router.post('/api/backup/retention/preview', noStore, async (req, res) => {
    const { signal, detach } = attachDisconnectAbort(req, res);
    try {
      const result = await service.preview(req, req.body, { signal });
      if (signal.aborted || res.destroyed || res.writableEnded) return undefined;
      return res.status(200).json(result);
    } catch (error) {
      return sendFailure(res, error, 'BACKUP_RETENTION_PREVIEW_UNAVAILABLE');
    } finally {
      detach();
    }
  });
  router.post('/api/backup/retention/apply', noStore, async (req, res) => {
    if (typeof service.apply !== 'function') {
      return sendFailure(res, null, 'BACKUP_RETENTION_APPLY_UNAVAILABLE');
    }
    const { signal, detach } = attachDisconnectAbort(req, res);
    try {
      const result = await service.apply(req, req.body, { signal });
      if (signal.aborted || res.destroyed || res.writableEnded) return undefined;
      return res.status(200).json(result);
    } catch (error) {
      return sendFailure(res, error, 'BACKUP_RETENTION_APPLY_UNAVAILABLE');
    } finally {
      detach();
    }
  });
  router.post('/api/backup/retention/reconcile', noStore, async (req, res) => {
    if (typeof service.reconcile !== 'function') {
      return sendFailure(res, null, 'BACKUP_RETENTION_APPLY_UNAVAILABLE');
    }
    const { signal, detach } = attachDisconnectAbort(req, res);
    try {
      const result = await service.reconcile(req, req.body, { signal });
      if (signal.aborted || res.destroyed || res.writableEnded) return undefined;
      return res.status(200).json(result);
    } catch (error) {
      return sendFailure(res, error, 'BACKUP_RETENTION_APPLY_UNAVAILABLE');
    } finally {
      detach();
    }
  });
  return router;
}

module.exports = Object.freeze({ createBackupRetentionRouter, errorCode, statusFor, sendFailure });
