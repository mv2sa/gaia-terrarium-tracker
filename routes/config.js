'use strict';

const express = require('express');
const { validateConfigUpdates } = require('../lib/services/config');

function createConfigRouter(deps) {
  const { loadConfig, saveConfig } = deps;
  const router = (deps.createRouter || express.Router)();

  router.get('/api/config', (req, res) => {
    try {
      res.json(loadConfig(req.tPaths, { strict: true }));
    } catch (_) {
      res.status(500).json({ error: 'Configuration could not be loaded.', code: 'CONFIG_LOAD_FAILED' });
    }
  });

  router.post('/api/config', (req, res) => {
    const { terrarium, terrariumId, tPaths, ...updates } = Object(req.body);
    let validatedUpdates;
    try { validatedUpdates = validateConfigUpdates(updates, req.tPaths?.terrariumId); }
    catch (_) { return res.status(400).json({ error: 'Invalid overview sensor configuration.', code: 'OVERVIEW_CONFIG_INVALID' }); }
    // Refuse to overwrite unreadable/corrupt saved fields with defaults on mutation.
    try {
      const config = loadConfig(req.tPaths, { strict: true });
      const updated = { ...config, ...validatedUpdates };
      saveConfig(updated, req.tPaths);
      res.json(updated);
    } catch (error) {
      if (error.replacementVisible === true) {
        return res.status(503).json({ error: 'Configuration changed, but durability is unconfirmed. Check saved settings.', code: 'CONFIG_SAVE_UNCONFIRMED' });
      }
      res.status(500).json({ error: 'Configuration could not be saved.', code: 'CONFIG_SAVE_FAILED' });
    }
  });

  return router;
}

module.exports = { createConfigRouter };
