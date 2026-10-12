'use strict';

const express = require('express');

function createSetupChecksRouter(deps) {
  const {
    currentSetupValidationSnapshot,
    setupRetestAllowed,
    runSetupRetest,
    logger
  } = deps;
  const router = (deps.createRouter || express.Router)();

  router.get('/api/setup-checks', async (req, res) => {
    try {
      res.json(await currentSetupValidationSnapshot());
    } catch (err) {
      logger.error('[setup-checks] Failed to build setup validation snapshot:', err.message);
      res.status(500).json({ error: 'Failed to load setup validation.', code: 'SETUP_CHECKS_FAILED' });
    }
  });

  router.post('/api/setup-checks/retest', async (req, res) => {
    const checkId = String((req.body && req.body.checkId) || '').trim();
    const terrariumId = req.tPaths.terrariumId || 'global';
    const gate = setupRetestAllowed(checkId, terrariumId);
    if (!gate.allowed) {
      return res.status(429).json({
        error: 'Setup validation retest was requested too recently. Try again shortly.',
        code: 'SETUP_RETEST_RATE_LIMITED',
        retry_after_ms: gate.retryAfterMs
      });
    }
    try {
      res.json(await runSetupRetest(checkId, req.tPaths));
    } catch (err) {
      res.status(err.status || 500).json({
        error: err.status === 400 ? err.message : 'Setup validation retest failed.',
        code: err.code || 'SETUP_RETEST_FAILED'
      });
    }
  });

  return router;
}

module.exports = { createSetupChecksRouter };
