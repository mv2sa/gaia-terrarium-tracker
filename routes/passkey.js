'use strict';

const express = require('express');
const { isActiveOwner, isActiveKeeper } = require('../lib/authorization');
const { transitionFor } = require('../lib/owner-authority-schema');

// A2-09.3a Owner-gated passkey registration proxy.
//
// Mounted in the normal domain-route position (after localAuthGate, terrariumScoping,
// arcadiaScopePolicy, authorizationGate, and apiMutationGuard). It never mounts Better Auth's raw
// handler; it calls the injected registration service (which uses `auth.api.*` programmatically),
// so the session-issuing passkey authentication routes are never exposed. Both endpoints are POST
// so the mutation/origin protections apply; the proxy ALSO enforces its own exact-origin allow-list
// and Owner/IP rate limits, because direct `auth.api.*` dispatch bypasses Better Auth's own origin
// and rate-limit middleware.

// Sanitized error label for logs: a stable code/name, never raw messages/paths/stacks.
function sanitizedLabel(err) {
  return err && (err.code || err.name) ? (err.code || err.name) : 'UNKNOWN_ERROR';
}

function createPasskeyRouter(deps = {}) {
  const {
    service,
    isAllowedOrigin,
    rateLimit,
    logger = console
  } = deps;
  const router = (deps.createRouter || express.Router)();

  const owner = req => {
    const user = (req.auth || {}).user || {};
    const role = user.role;
    return (role === 'owner' || role === 'admin') ? user : null;
  };

  function guard(req, res) {
    const user = owner(req);
    if (!user || !user.id) {
      res.status(403).json({ error: 'Forbidden', code: 'FORBIDDEN' });
      return null;
    }
    const origin = req.headers.origin;
    if (!isAllowedOrigin(origin)) {
      res.status(403).json({ error: 'Origin not allowed', code: 'PASSKEY_ORIGIN_REJECTED' });
      return null;
    }
    const limit = rateLimit({ ownerId: user.id, ip: req.ip });
    if (!limit.ok) {
      res.setHeader('Retry-After', String(limit.retryAfterSeconds || 60));
      res.status(429).json({ error: 'Too many passkey requests.', code: 'PASSKEY_RATE_LIMITED' });
      return null;
    }
    return user;
  }

  router.post('/api/auth-v2/passkey/registration/options', async (req, res) => {
    const user = guard(req, res);
    if (!user) return;
    res.setHeader('Cache-Control', 'no-store');
    try {
      const result = await service.generateOptions({ ownerId: user.id, ownerName: user.email || user.username || user.id });
      return res.status(result.status).json(result.body);
    } catch (err) {
      logger.error('[passkey] options route failed:', sanitizedLabel(err));
      return res.status(503).json({ error: 'Passkey registration is unavailable.', code: 'PASSKEY_REGISTRATION_UNAVAILABLE' });
    }
  });

  router.post('/api/auth-v2/passkey/registration/verify', async (req, res) => {
    const user = guard(req, res);
    if (!user) return;
    res.setHeader('Cache-Control', 'no-store');
    try {
      const result = await service.verify({
        ownerId: user.id,
        sessionId: req.auth?.session?.id,
        // The browser echoes back the opaque ceremony handle from option generation (the HttpOnly
        // Better Auth challenge cookie is retained server-side and never leaves the process).
        ceremonyHandle: req.body && req.body.ceremonyHandle,
        attestation: req.body && req.body.attestation
      });
      return res.status(result.status).json(result.body);
    } catch (err) {
      logger.error('[passkey] verify route failed:', sanitizedLabel(err));
      return res.status(503).json({ error: 'Passkey registration is unavailable.', code: 'PASSKEY_REGISTRATION_UNAVAILABLE' });
    }
  });

  return router;
}

function createPasskeySigninRouter(deps = {}) {
  const {
    service,
    isAllowedOrigin = () => false,
    rateLimit = () => ({ ok: false }),
    setSessionCookie,
    logger = console
  } = deps;
  const router = (deps.createRouter || express.Router)();

  function signinGuard(req, res) {
    res.setHeader('Cache-Control', 'no-store');
    const origin = req.headers.origin;
    if (!isAllowedOrigin(origin)) {
      res.status(403).json({ error: 'Origin not allowed', code: 'PASSKEY_ORIGIN_REJECTED' });
      return false;
    }
    const limit = rateLimit({ ip: req.ip });
    if (!limit.ok) {
      res.setHeader('Retry-After', String(limit.retryAfterSeconds || 60));
      res.status(429).json({ error: 'Too many passkey requests.', code: 'PASSKEY_RATE_LIMITED' });
      return false;
    }
    return true;
  }

  router.post('/api/auth-v2/passkey/signin/options', async (req, res) => {
    if (!signinGuard(req, res)) return;
    try {
      const result = await service.generateOptions({ origin: req.headers.origin });
      return res.status(result.status).json(result.body);
    } catch (err) {
      logger.error('[passkey] signin options route failed:', sanitizedLabel(err));
      return res.status(503).json({ error: 'Passkey sign-in is unavailable.', code: 'PASSKEY_SIGNIN_UNAVAILABLE' });
    }
  });

  router.post('/api/auth-v2/passkey/signin/verify', async (req, res) => {
    if (!signinGuard(req, res)) return;
    try {
      const result = await service.verify({
        origin: req.headers.origin,
        ceremonyHandle: req.body && req.body.ceremonyHandle,
        response: req.body && req.body.response
      });
      if (result.sessionToken) {
        setSessionCookie(res, result.sessionToken);
      }
      return res.status(result.status).json(result.body);
    } catch (err) {
      logger.error('[passkey] signin verify route failed:', sanitizedLabel(err));
      return res.status(503).json({ error: 'Passkey sign-in is unavailable.', code: 'PASSKEY_SIGNIN_UNAVAILABLE' });
    }
  });

  return router;
}

function createPasskeyReauthRouter(deps = {}) {
  const { service, getLocalAuthService, isAllowedOrigin = () => false,
    rateLimit = () => ({ ok: false }), logger = console } = deps;
  const router = (deps.createRouter || express.Router)();
  function guard(req, res) {
    res.setHeader('Cache-Control', 'no-store');
    const localAuth = getLocalAuthService?.();
    if (typeof localAuth?.humanAuthAvailable === 'function' && !localAuth.humanAuthAvailable()) {
      res.status(503).json({ error: 'Local Auth is temporarily unavailable.', code: 'AUTH_RECOVERY_REQUIRED' }); return null;
    }
    const session = localAuth?.sessionFromRequest(req);
    if (!session || !isActiveOwner(session.user)) {
      res.status(403).json({ error: 'Forbidden', code: 'FORBIDDEN' }); return null;
    }
    const origin = req.headers.origin;
    if (!isAllowedOrigin(origin)) {
      res.status(403).json({ error: 'Origin not allowed', code: 'PASSKEY_ORIGIN_REJECTED' }); return null;
    }
    const limit = rateLimit({ ownerId: session.user.id, ip: req.ip });
    if (!limit.ok) {
      res.setHeader('Retry-After', String(limit.retryAfterSeconds || 60));
      res.status(429).json({ error: 'Too many passkey requests.', code: 'PASSKEY_RATE_LIMITED' }); return null;
    }
    const body = req.body;
    const baseKeys = ['target_id', 'action', 'final_role', 'authority_revision'];
    const routeKeys = req.path.endsWith('/verify') ? [...baseKeys, 'ceremonyHandle', 'response'] : baseKeys;
    if (!body || Object.keys(body).length !== routeKeys.length || routeKeys.some(key => !Object.hasOwn(body, key)) ||
        !transitionFor(body.action, body.final_role) || typeof body.target_id !== 'string' ||
        !Number.isSafeInteger(body.authority_revision)) {
      res.status(400).json({ error: 'Re-authentication failed.', code: 'REAUTH_FAILED' }); return null;
    }
    const local = getLocalAuthService();
    const target = local.listAccounts().find(account => account.id === body.target_id);
    const validTarget = body.action === 'promote_owner' ? isActiveKeeper(target) : body.action === 'reenable_keeper'
      ? target && target.role === 'keeper' && target.disabled === true && target.revocation_pending !== true
      : isActiveOwner(target);
    if (local.getAuthorityRevision() !== body.authority_revision || !validTarget) {
      res.status(401).json({ error: 'Re-authentication failed.', code: 'REAUTH_FAILED' }); return null;
    }
    return { session, origin, body };
  }
  const input = context => ({ actorUserId: context.session.user.id, sessionId: context.session.session.id,
    targetId: context.body.target_id, action: context.body.action, finalRole: context.body.final_role,
    authorityRevision: context.body.authority_revision, origin: context.origin });
  router.post('/api/auth-v2/passkey/reauth/options', async (req, res) => {
    const context = guard(req, res); if (!context) return;
    try { const result = await service.generateOptions(input(context)); return res.status(result.status).json(result.body); }
    catch (error) { logger.error('[passkey] reauth options route failed:', sanitizedLabel(error)); return res.status(503).json({ error: 'Passkey re-authentication is unavailable.', code: 'PASSKEY_REAUTH_UNAVAILABLE' }); }
  });
  router.post('/api/auth-v2/passkey/reauth/verify', async (req, res) => {
    const context = guard(req, res); if (!context) return;
    try { const result = await service.verify({ ...input(context), ceremonyHandle: context.body.ceremonyHandle,
      response: context.body.response }); return res.status(result.status).json(result.body); }
    catch (error) { logger.error('[passkey] reauth verify route failed:', sanitizedLabel(error)); return res.status(503).json({ error: 'Passkey re-authentication is unavailable.', code: 'PASSKEY_REAUTH_UNAVAILABLE' }); }
  });
  return router;
}

module.exports = { createPasskeyRouter, createPasskeySigninRouter, createPasskeyReauthRouter };
