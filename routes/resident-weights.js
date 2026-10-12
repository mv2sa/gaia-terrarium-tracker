'use strict';

const express = require('express');

function createResidentWeightsRouter({ service, createRouter = express.Router }) {
  const router = createRouter();
  function handle(operation) {
    return async (req, res) => {
      res.set('Cache-Control', 'no-store');
      try {
        const result = await service[operation]({ request: req, query: req.query, body: req.body, recordId: req.params.recordId });
        if (operation === 'exportHistory') {
          res.set('Content-Disposition', `attachment; filename="resident-weights.${result.format}"`);
          if (result.format === 'csv') return res.type('text/csv').send(result.body);
          return res.json(result.body);
        }
        return res.status(operation === 'record' && !result.replayed ? 201 : 200).json(result);
      } catch (error) {
        const status = error.status || 503;
        return res.status(status).json({ code: error.status ? error.code : 'WEIGHT_UNAVAILABLE',
          error: error.status ? error.message : 'Resident weights are unavailable.', retryable: status === 503 || status === 409 });
      }
    };
  }
  router.get('/api/resident-weights', handle('history'));
  router.post('/api/resident-weights', handle('record'));
  router.post('/api/resident-weights/:recordId/corrections', handle('record'));
  router.put('/api/resident-weights/preference', handle('preference'));
  router.put('/api/resident-weights/target', handle('target'));
  router.get('/api/resident-weights/export', handle('exportHistory'));
  return router;
}
module.exports = { createResidentWeightsRouter };
