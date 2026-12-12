'use strict';

const express = require('express');

// The injected guard must require a real, active Owner session and Local Auth.
function createSmartPlugSyncRouter({ service, authorizeOwner, pinGrantAuthority, createRouter = express.Router }) {
  const router = createRouter();
  const owner = async (req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    try {
      if (await authorizeOwner(req) !== true || req.tPaths?.demo === true) {
        return res.status(403).json({ code: 'SMART_PLUG_SYNC_FORBIDDEN' });
      }
      return next();
    } catch (_) {
      return res.status(403).json({ code: 'SMART_PLUG_SYNC_FORBIDDEN' });
    }
  };
  const scope = (req, res, next) => {
    const id = req.query.terrarium;
    if (typeof id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(id)) {
      return res.status(400).json({ code: 'SMART_PLUG_SYNC_SCOPE_REQUIRED' });
    }
    if (!req.tPaths || req.tPaths.terrariumId !== id || !req.tPaths.terrarium ||
        req.tPaths.terrarium.id !== id || req.tPaths.terrarium.role === 'reference' || id === 'ambient') {
      return res.status(404).json({ code: 'SMART_PLUG_SYNC_SCOPE_INVALID' });
    }
    return next();
  };
  const errors = {
    SMART_PLUG_SYNC_ACTIVE: 409,
    SMART_PLUG_SYNC_RESTORE_BLOCKED: 409,
    SMART_PLUG_SYNC_BUSY: 409,
    SMART_PLUG_SYNC_CONFLICT: 409,
    SMART_PLUG_SYNC_PLUG_LIMIT: 409,
    SMART_PLUG_SYNC_TIMING_CHANGED: 409,
    FILE_LOCK_BUSY: 409,
    SMART_PLUG_SYNC_INVALID: 400,
    SMART_PLUG_SYNC_AUTH_REQUIRED: 400,
    SMART_PLUG_SYNC_UNSUPPORTED_DEVICE: 400,
    SMART_PLUG_SYNC_AUTH_FAILED: 400,
    SMART_PLUG_SYNC_TIMING_INELIGIBLE: 400,
    SMART_PLUG_SYNC_NOT_FOUND: 404,
    SMART_PLUG_SYNC_FORBIDDEN: 403,
    SMART_PLUG_SYNC_HOST_NOT_ALLOWED: 403,
    SMART_PLUG_SYNC_DEVICE_UNREACHABLE: 502,
    SMART_PLUG_SYNC_UNAVAILABLE: 503
  };
  const issuer = req => {
    let pinned;
    try { pinned = pinGrantAuthority?.(req); } catch (_) { /* fail closed */ }
    if (!pinned || typeof pinned.isLive !== 'function' || typeof pinned.run !== 'function') {
      throw Object.assign(new Error('Forbidden'), { code: 'SMART_PLUG_SYNC_FORBIDDEN' });
    }
    return pinned;
  };
  const handle = fn => async (req, res) => {
    try {
      return res.json(await fn(req));
    } catch (error) {
      const code = Object.hasOwn(errors, error?.code) ? error.code : 'SMART_PLUG_SYNC_UNAVAILABLE';
      const status = errors[code];
      return res.status(status).json({ code, ...(status === 409 && (code === 'FILE_LOCK_BUSY' || code === 'SMART_PLUG_SYNC_BUSY') ? { retryable: true } : {}) });
    }
  };
  router.get('/api/smart-plug-sync', owner, handle(() => service.snapshot()));
  router.post('/api/smart-plug-sync/plugs', owner, handle(req => service.register(req.body, issuer(req))));
  router.delete('/api/smart-plug-sync/plugs', owner, handle(req => service.remove(req.body, issuer(req))));
  router.put('/api/smart-plug-sync/binding', owner, scope, handle(req => service.bind(req.tPaths, req.body, issuer(req))));
  router.patch('/api/smart-plug-sync/binding', owner, scope, handle(req => service.setSteadyOutput(req.tPaths, req.body, issuer(req))));
  router.delete('/api/smart-plug-sync/binding', owner, scope, handle(req => service.stop(req.tPaths, req.body)));
  return router;
}

module.exports = { createSmartPlugSyncRouter };
