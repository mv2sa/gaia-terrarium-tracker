'use strict';

const express = require('express');
const { readLiveMonitorMode, writeLiveMonitorMode } = require('../lib/live-monitor-mode');

function createLiveMonitorModeRouter(deps = {}) {
  const router = (deps.createRouter || express.Router)();
  const readMode = deps.readLiveMonitorMode || deps.loadLiveMonitorMode || (async () => {
    if (!deps.notesDir) return { enabled: false };
    return readLiveMonitorMode({ notesDir: deps.notesDir, fs: deps.fs });
  });
  const writeMode = deps.writeLiveMonitorMode || deps.saveLiveMonitorMode || (async ({ enabled }) => {
    if (!deps.notesDir) {
      const err = new Error('Live monitor mode storage is unavailable.');
      err.code = 'LIVE_MONITOR_MODE_UNAVAILABLE';
      throw err;
    }
    return writeLiveMonitorMode({ notesDir: deps.notesDir, enabled, fs: deps.fs });
  });
  const logger = deps.logger || console;

  router.get('/api/live-monitor-mode', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    try {
      const result = await readMode();
      return res.status(200).json({ enabled: Boolean(result?.enabled) });
    } catch (err) {
      logger.error('[live-monitor-mode] Failed to read live monitor mode:', err);
      return res.status(500).json({ error: 'Live monitor mode could not be loaded.', code: 'LIVE_MONITOR_MODE_LOAD_FAILED' });
    }
  });

  router.put('/api/live-monitor-mode', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const body = req.body;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return res.status(400).json({ error: 'Request body must be an object with an enabled boolean.', code: 'LIVE_MONITOR_MODE_INVALID' });
    }

    if (typeof body.enabled !== 'boolean') {
      return res.status(400).json({ error: 'enabled must be a boolean.', code: 'LIVE_MONITOR_MODE_INVALID' });
    }

    const keys = Object.keys(body);
    if (keys.length !== 1 || keys[0] !== 'enabled') {
      return res.status(400).json({ error: 'Only the enabled field is accepted.', code: 'LIVE_MONITOR_MODE_INVALID' });
    }

    try {
      const result = await writeMode({ enabled: body.enabled });
      return res.status(200).json({ enabled: Boolean(result?.enabled) });
    } catch (err) {
      const code = err?.code || 'LIVE_MONITOR_MODE_SAVE_FAILED';
      logger.error('[live-monitor-mode] Failed to save live monitor mode:', err);
      let status = 500;
      if (code === 'LIVE_MONITOR_MODE_INVALID') status = 400;
      else if (code === 'LIVE_MONITOR_MODE_UNAVAILABLE') status = 503;
      return res.status(status).json({ error: 'Live monitor mode could not be saved.', code });
    }
  });

  return router;
}

module.exports = {
  createLiveMonitorModeRouter
};
