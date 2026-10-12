'use strict';

const express = require('express');

function createResidentLifecycleRouter({ service, authorize, createRouter = express.Router }) {
  const router = createRouter();
  async function handle(operation, req, res) {
    try {
      if (authorize) {
        const allowed = await authorize(req);
        if (!allowed) return res.status(403).json({ code: 'LIFECYCLE_FORBIDDEN', error: 'Forbidden.' });
      }
      const body = { ...(req.body || {}) };
      if (req.params.residentId) body.resident_id = req.params.residentId;
      const result = await service.operate({ tPaths: req.tPaths, operation, body });
      return res.json(result);
    } catch (error) {
      if (error && error.code === 'FILE_LOCK_BUSY') error.code = 'LIFECYCLE_LOCK_BUSY';
      const durabilityFailure = error.committed || [
        'LIFECYCLE_AUTHORITY_UNAVAILABLE', 'LIFECYCLE_DURABLE_STATE_CORRUPT',
        'LIFECYCLE_REGISTRY_TARGET_MISSING', 'REGISTRY_PUBLICATION_PENDING',
        'EIO', 'ENOSPC', 'EACCES', 'EROFS', 'EDQUOT', 'EMFILE', 'ENFILE'
      ].includes(error.code);
      const status = durabilityFailure ? 503
        : ['LIFECYCLE_LOCK_BUSY', 'LIFECYCLE_EPOCH_CONFLICT', 'LIFECYCLE_OPERATION_CONFLICT', 'LIFECYCLE_OPERATION_SUPERSEDED', 'LIFECYCLE_REPAIR_PENDING'].includes(error.code) ? 409 : 400;
      return res.status(status).json({ code: error.code || 'LIFECYCLE_UNAVAILABLE', error: error.message, retryable: ['LIFECYCLE_LOCK_BUSY', 'LIFECYCLE_REPAIR_PENDING', 'LIFECYCLE_EPOCH_CONFLICT', 'LIFECYCLE_OPERATION_CONFLICT'].includes(error.code), ...(error.committed ? { committed: true, response: error.response, repair_status: error.repair_status || 'required' } : {}) });
    }
  }
  router.post('/api/residents', async (req, res) => handle('create', req, res));
  router.post('/api/residents/:residentId/archive', async (req, res) => handle('archive', req, res));
  router.post('/api/residents/:residentId/reactivate', async (req, res) => handle('reactivate', req, res));
  router.post('/api/residents/succession', async (req, res) => handle('succession', req, res));
  return router;
}

module.exports = { createResidentLifecycleRouter };
