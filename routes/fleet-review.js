'use strict';

const express = require('express');
const STATUS = { FLEET_REVIEW_INVALID: 400, FLEET_REVIEW_USE_BUZZ_ENDPOINT: 400,
  FLEET_REVIEW_FORBIDDEN: 403, FLEET_REVIEW_NOT_FOUND: 404, FLEET_REVIEW_CONFLICT: 409, FLEET_REVIEW_RESTORE_ACTIVE: 409,
  FLEET_REVIEW_TIMEOUT: 503, FLEET_REVIEW_UNAVAILABLE: 503 };

function validBody(body) {
  return body !== null && typeof body === 'object' && !Array.isArray(body) &&
    (Object.getPrototypeOf(body) === Object.prototype || Object.getPrototypeOf(body) === null) &&
    Object.keys(body).length === 2 && Object.hasOwn(body, 'issue_key') && Object.hasOwn(body, 'evidence_fingerprint');
}

function sendError(res, error) {
  const code = Object.hasOwn(STATUS, error?.code) ? error.code : 'FLEET_REVIEW_UNAVAILABLE';
  return res.status(STATUS[code]).json({ code });
}

function createFleetReviewRouter({ service, isDemoRequest, authorizeReviewWrite, localAuthEnabled, createRouter = express.Router }) {
  const router = createRouter();
  router.get('/api/fleet-review', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    if (Object.keys(req.query).length) return sendError(res, { code: 'FLEET_REVIEW_INVALID' });
    try {
      const demo = Boolean(isDemoRequest?.(req));
      const enabled = typeof localAuthEnabled === 'function' ? localAuthEnabled() === true : Boolean(localAuthEnabled);
      return res.json(await service.getSnapshot({ demo, readOnly: demo || !enabled }));
    } catch (error) { return sendError(res, error); }
  });
  router.post('/api/fleet-review/review', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    try {
      const actor = req.auth?.user?.display_label || req.auth?.user?.username || req.auth?.user?.id;
      if (isDemoRequest?.(req) || authorizeReviewWrite?.(req) !== true || !actor) {
        return sendError(res, { code: 'FLEET_REVIEW_FORBIDDEN' });
      }
      if (Object.keys(req.query).length || !validBody(req.body)) return sendError(res, { code: 'FLEET_REVIEW_INVALID' });
      return res.json(await service.reviewItem(req.body, actor));
    } catch (error) { return sendError(res, error); }
  });
  return router;
}

module.exports = { createFleetReviewRouter };
