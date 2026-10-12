'use strict';

const express = require('express');
const { createVersionService } = require('../lib/services/version');

function createVersionRouter(deps = {}) {
  const service = deps.service || createVersionService(deps);
  const router = (deps.createRouter || express.Router)();

  router.get('/api/version', (_req, res) => {
    res.setHeader('Cache-Control', 'no-store, max-age=0');
    res.json(service.versionPayload());
  });

  return router;
}

module.exports = { createVersionRouter };
