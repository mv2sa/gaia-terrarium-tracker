'use strict';

const express = require('express');

function createResidentNotesRouter({ service, createRouter = express.Router }) {
  const router = createRouter();

  function handle(operation) {
    return async (req, res) => {
      res.set('Cache-Control', 'no-store');
      try {
        const result = await service[operation]({
          request: req,
          query: req.query,
          body: req.body,
          noteId: req.params.noteId,
          recordId: req.params.noteId
        });
        if (operation === 'list') {
          return res.status(200).json(result);
        }
        return res.status(result.replayed ? 200 : 201).json(result.item);
      } catch (error) {
        const status = error.status || 503;
        return res.status(status).json({
          code: error.status ? error.code : 'NOTE_UNAVAILABLE',
          error: error.status ? error.message : 'Resident notes are unavailable.',
          retryable: status === 503 || (status === 409 && error.code !== 'NOTE_EPOCH_CONFLICT')
        });
      }
    };
  }

  router.get('/api/resident-notes', handle('list'));
  router.post('/api/resident-notes', handle('create'));
  router.post('/api/resident-notes/links', handle('link'));
  router.post('/api/resident-notes/:noteId/revisions', handle('revise'));

  return router;
}

module.exports = { createResidentNotesRouter };
