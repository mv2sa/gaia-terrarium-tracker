'use strict';

const express = require('express');
const { createCaretakerNoteService } = require('../lib/services/caretaker-note');

function sendResult(res, result) {
  if (result.status) return res.status(result.status).json(result.body);
  return res.json(result.body);
}

function createCaretakerNoteRouter(deps) {
  const service = deps.service || createCaretakerNoteService(deps);
  const router = (deps.createRouter || express.Router)();

  router.get('/api/caretaker-note', (req, res) => {
    sendResult(res, service.getNote(req.tPaths, req.query.date));
  });

  router.post('/api/caretaker-note', async (req, res) => {
    sendResult(res, await service.saveNote(req.tPaths, req.body));
  });

  return router;
}

module.exports = { createCaretakerNoteRouter };
