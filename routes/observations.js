'use strict';

const express = require('express');
const { createObservationsService } = require('../lib/services/observations');

function sendResult(res, result) {
  if (result.status) return res.status(result.status).json(result.body);
  return res.json(result.body);
}

function createObservationsRouter(deps) {
  const service = deps.service || createObservationsService(deps);
  const router = (deps.createRouter || express.Router)();

  router.get('/api/observations', (req, res) => {
    sendResult(res, service.listObservations(req.tPaths, req.query.date));
  });

  return router;
}

module.exports = { createObservationsRouter };
