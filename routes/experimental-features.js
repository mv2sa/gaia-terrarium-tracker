'use strict';

const express = require('express');
const {
  createExperimentalFeaturesService,
  INPUT_INVALID,
  STATE_MALFORMED,
  STATE_UNREADABLE,
  STATE_WRITE_FAILED
} = require('../lib/services/experimental-features');

const GET_STATE_ERROR = Object.freeze({
  [STATE_MALFORMED]: Object.freeze({
    status: 500,
    body: { error: 'Experimental feature state is malformed.', code: STATE_MALFORMED }
  }),
  [STATE_UNREADABLE]: Object.freeze({
    status: 503,
    body: { error: 'Experimental feature state is unavailable.', code: STATE_UNREADABLE }
  })
});

function createExperimentalFeaturesRouter(deps = {}) {
  const service = deps.service || createExperimentalFeaturesService(deps);
  const router = (deps.createRouter || express.Router)();
  const logger = deps.logger || console;

  router.get('/api/experimental-features', (req, res) => {
    res.set('Cache-Control', 'no-store');
    try {
      return res.json(service.readExperimentalFeatures());
    } catch (error) {
      const failure = GET_STATE_ERROR[error?.code] || GET_STATE_ERROR[STATE_UNREADABLE];
      logger.error('[experimental-features] Failed to read state.', { code: failure.body.code });
      return res.status(failure.status).json(failure.body);
    }
  });

  router.put('/api/experimental-features', (req, res) => {
    res.set('Cache-Control', 'no-store');
    const body = req.body;
    if (!body || typeof body !== 'object' || Array.isArray(body) ||
        Object.keys(body).length !== 1 || !Object.hasOwn(body, 'enabled') ||
        typeof body.enabled !== 'boolean') {
      return res.status(400).json({
        error: 'Request body must contain only an enabled boolean.',
        code: INPUT_INVALID
      });
    }

    try {
      return res.json(service.writeExperimentalFeatures({ enabled: body.enabled }));
    } catch (error) {
      const code = error?.code === INPUT_INVALID ? INPUT_INVALID : STATE_WRITE_FAILED;
      if (code !== INPUT_INVALID) logger.error('[experimental-features] Failed to write state.', { code });
      const status = code === INPUT_INVALID ? 400 : 500;
      const errorMessage = code === INPUT_INVALID
        ? 'Request body must contain only an enabled boolean.'
        : 'Experimental feature state could not be saved.';
      return res.status(status).json({ error: errorMessage, code });
    }
  });

  return router;
}

module.exports = { createExperimentalFeaturesRouter };
