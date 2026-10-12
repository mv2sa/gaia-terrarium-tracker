'use strict';
const express = require('express');

// Expected outcomes are returned as sanitized result objects by the service. An unexpected throw
// (e.g. a fail-closed storage-hardening rejection) must still fail closed as a sanitized 503
// without leaking internal error detail such as paths or stack traces.
function unavailable(res) {
  res.status(503).json({ error: 'Invitation service unavailable.', code: 'INVITATION_SERVICE_UNAVAILABLE' });
}

function createInvitationAcceptanceRouter({ service, activationLimiter, createRouter = express.Router }) {
  const router = createRouter();
  router.post('/api/auth/invitations/accept', (req, res) => {
    try {
      const result = service.accept(req.body);
      res.status(result.status).json(result.body);
    } catch (_) {
      unavailable(res);
    }
  });
  // Public set-password activation. A bounded per-IP limiter (trusted req.ip) fronts the service so a
  // single client cannot flood activation attempts; the activation itself stays dormant (503) until
  // the AUTH_V2_INVITED_ACTIVATION bridge is wired at the composition root.
  router.post('/api/auth/invitations/activate', (req, res) => {
    try {
      if (activationLimiter) {
        const limit = activationLimiter.check(req.ip);
        if (!limit.allowed) {
          return res.status(429).json({ error: 'Too many activation attempts. Try again later.', code: 'AUTH_RATE_LIMITED' });
        }
      }
      const result = service.activate(req.body, { ip: req.ip });
      res.status(result.status).json(result.body);
    } catch (_) {
      unavailable(res);
    }
  });
  return router;
}

function createInvitationManagementRouter({ service, createRouter = express.Router }) {
  const router = createRouter();
  const user = req => (req.auth || {}).user || {};
  const role = req => user(req).role;
  const owner = (req, res, next) => {
    const actorRole = role(req);
    if (actorRole === 'owner' || actorRole === 'admin') return next();
    return res.status(403).json({ error: 'Forbidden.' });
  };
  router.post('/api/auth/invitations', owner, (req, res) => {
    try {
      const result = service.issue({ ...req.body, actorId: user(req).id, actorRole: role(req) });
      res.status(result.status).json(result.body);
    } catch (_) {
      unavailable(res);
    }
  });
  router.get('/api/auth/invitations', owner, (_req, res) => res.json({ invitations: service.list() }));
  router.delete('/api/auth/invitations/:id', owner, (req, res) => {
    const result = service.revoke(req.params.id, role(req), user(req).id);
    res.status(result.status).json(result.body);
  });
  return router;
}
module.exports = { createInvitationAcceptanceRouter, createInvitationManagementRouter };
