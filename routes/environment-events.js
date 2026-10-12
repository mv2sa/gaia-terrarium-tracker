'use strict';

const express = require('express');
const { createEnvironmentEventsService } = require('../lib/services/environment-events');

function createEnvironmentEventsRouter(deps) {
  const service = deps.service || createEnvironmentEventsService(deps);
  const router = (deps.createRouter || express.Router)();
  router.get('/api/environment-events', (req, res) => {
    try {
      return res.json(service.environmentEvents({ query: req.query, tPaths: req.tPaths }));
    } catch (err) {
      // Only controlled input/unavailability messages reach the keeper. Never
      // reflect filesystem paths or untrusted baseline content in errors.
      if (err.status === 400 || err.status === 503) {
        return res.status(err.status).json({ error: err.message, code: err.code });
      }
      return res.status(500).json({ error: 'Failed to compile environment events.' });
    }
  });
  return router;
}

module.exports = { createEnvironmentEventsRouter };
