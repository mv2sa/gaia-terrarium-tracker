'use strict';

const express = require('express');
const {
  createExperimentalFeaturesService,
  INPUT_INVALID,
  STATE_MALFORMED,
  STATE_UNREADABLE,
  STATE_WRITE_FAILED
} = require('../lib/services/experimental-features');

const ERRORS = Object.freeze({
  [INPUT_INVALID]: Object.freeze({
    status: 400,
    body: { error: 'Request body must contain a feature and enabled boolean.', code: INPUT_INVALID }
  }),
  [STATE_MALFORMED]: Object.freeze({
    status: 500,
    body: { error: 'Experimental feature state is malformed.', code: STATE_MALFORMED }
  }),
  [STATE_UNREADABLE]: Object.freeze({
    status: 503,
    body: { error: 'Experimental feature state is unavailable.', code: STATE_UNREADABLE }
  }),
  [STATE_WRITE_FAILED]: Object.freeze({
    status: 500,
    body: { error: 'Experimental feature state could not be saved.', code: STATE_WRITE_FAILED }
  }),
  SMART_PLUG_SYNC_ACTIVE: Object.freeze({
    status: 409,
    body: { error: 'Stop Smart Plug Sync and verify the plug before hiding the feature.', code: 'SMART_PLUG_SYNC_ACTIVE' }
  }),
  SMART_PLUG_SYNC_BUSY: Object.freeze({
    status: 409,
    body: { error: 'Smart Plug Sync is busy. Check the current setting before trying again.', code: 'SMART_PLUG_SYNC_BUSY' }
  }),
  SMART_PLUG_SYNC_UNAVAILABLE: Object.freeze({
    status: 503,
    body: { error: 'Smart Plug Sync state could not be verified.', code: 'SMART_PLUG_SYNC_UNAVAILABLE' }
  })
});
const GET_FALLBACK = ERRORS[STATE_UNREADABLE];
const PUT_FALLBACK = ERRORS[STATE_WRITE_FAILED];

function responseError(error, fallback) {
  const code = error && typeof error.code === 'string' && Object.hasOwn(ERRORS, error.code)
    ? error.code : null;
  return code ? ERRORS[code] : fallback;
}

function createExperimentalFeaturesRouter(deps = {}) {
  const service = deps.service || createExperimentalFeaturesService(deps);
  const router = (deps.createRouter || express.Router)();
  const logger = deps.logger || console;

  router.get('/api/experimental-features', (req, res) => {
    res.set('Cache-Control', 'no-store');
    try {
      return res.json(service.readExperimentalFeatures());
    } catch (error) {
      const failure = responseError(error, GET_FALLBACK);
      logger.error('[experimental-features] Failed to read state.', { code: failure.body.code });
      return res.status(failure.status).json(failure.body);
    }
  });

  router.put('/api/experimental-features', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    try {
      const save = () => service.writeExperimentalFeatures(req.body);
      if (req.body?.feature === 'monitoring_incidents') {
        if (!deps.authorizeBuzz?.(req, true) || !deps.withBuzzFlagMutation) {
          return res.status(403).json({ error: 'Forbidden.', code: 'BUZZ_FORBIDDEN' });
        }
        if (typeof req.body.enabled !== 'boolean' || Object.keys(req.body).length !== 2) {
          return res.status(400).json(ERRORS[INPUT_INVALID].body);
        }
        return res.json(await deps.withBuzzFlagMutation(req.body.enabled, save));
      }
      if (req.body?.feature === 'hardware_cards') {
        if (typeof req.body.enabled !== 'boolean' || Object.keys(req.body).length !== 2) {
          return res.status(400).json(ERRORS[INPUT_INVALID].body);
        }
        if (typeof deps.withHardwareCardsFlagMutation === 'function') {
          return res.json(await deps.withHardwareCardsFlagMutation(req.body.enabled, save));
        }
        return res.json(save());
      }
      if (req.body?.feature !== 'smart_plug_sync') {
        const saved = save();
        if (req.body?.feature === 'keeper_ai') deps.onKeeperAiFlagChanged?.(req.body.enabled === true);
        return res.json(saved);
      }
      if (!deps.authorizeSmartPlugOwner?.(req) || !deps.withSmartPlugFlagMutation) {
        return res.status(403).json({ error: 'Forbidden.', code: 'SMART_PLUG_SYNC_FORBIDDEN' });
      }
      if (typeof req.body.enabled !== 'boolean') return res.status(400).json(ERRORS[INPUT_INVALID].body);
      return res.json(await deps.withSmartPlugFlagMutation(req.body.enabled, save));
    } catch (error) {
      const failure = responseError(error, PUT_FALLBACK);
      const code = failure.body.code;
      if (code !== INPUT_INVALID) logger.error('[experimental-features] Failed to write state.', { code });
      return res.status(failure.status).json(failure.body);
    }
  });

  return router;
}

module.exports = { createExperimentalFeaturesRouter };
