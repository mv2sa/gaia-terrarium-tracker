'use strict';

const express = require('express');

function createResidentLengthsRouter({ service, createRouter = express.Router }) {
  const router = createRouter();
  function handle(operation) {
    return async (req, res) => {
      res.set('Cache-Control', 'no-store');
      try {
        const result = await service[operation]({
          request: req,
          query: req.query,
          body: req.body,
          recordId: req.params.recordId
        });
        if (operation === 'exportHistory') {
          res.set('Content-Disposition', `attachment; filename="resident-lengths.${result.format}"`);
          if (result.format === 'csv') return res.type('text/csv').send(result.body);
          return res.json(result.body);
        }
        return res.status(operation === 'record' && !result.replayed ? 201 : 200).json(result);
      } catch (error) {
        const status = error.status || 503;
        return res.status(status).json({
          code: error.status ? error.code : 'LENGTH_UNAVAILABLE',
          error: error.status ? error.message : 'Resident lengths are unavailable.',
          retryable: status === 503 || status === 409
        });
      }
    };
  }
  router.get('/api/resident-lengths', handle('history'));
  router.post('/api/resident-lengths', handle('record'));
  router.post('/api/resident-lengths/:recordId/corrections', handle('record'));
  router.put('/api/resident-lengths/preference', handle('preference'));
  router.get('/api/resident-lengths/export', handle('exportHistory'));
  return router;
}

module.exports = { createResidentLengthsRouter };
