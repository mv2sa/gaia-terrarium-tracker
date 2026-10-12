'use strict';

const express = require('express');
const { createTerrariumsService } = require('../lib/services/terrariums');

function sendResult(res, result) {
  if (result.status) return res.status(result.status).json(result.body);
  return res.json(result.body);
}

function createTerrariumsRouter(deps) {
  const service = deps.service || createTerrariumsService(deps);
  const router = (deps.createRouter || express.Router)();

  router.get('/api/terrariums', (req, res) => {
    sendResult(res, service.registryPayload(req.auth?.session?.id));
  });

  router.post('/api/terrariums', async (req, res, next) => {
    try { sendResult(res, await service.createTerrarium(req.body)); } catch (error) { next(error); }
  });

  router.patch('/api/terrariums/:id', async (req, res, next) => {
    try { sendResult(res, await service.updateTerrarium(req.params.id, req.body)); } catch (error) { next(error); }
  });

  router.delete('/api/terrariums/:id', async (req, res, next) => {
    try { sendResult(res, await service.deleteTerrarium(req.params.id, req.body)); } catch (error) { next(error); }
  });

  return router;
}

module.exports = { createTerrariumsRouter };
