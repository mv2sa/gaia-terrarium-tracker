'use strict';

const express = require('express');
const { readAuditLog } = require('../lib/auth-audit');
const { normalizeRole, ROLES, isActiveKeeper } = require('../lib/authorization');
const { ARCADIA_DEMO_ACTIVE } = require('../lib/middleware/arcadia-scope-policy');
const { transitionFor } = require('../lib/owner-authority-schema');
const { normalizeEmail, normalizeUsername, validatePassword } = require('../lib/local-auth-store');

function authenticatedUserPayload(session) {
  return {
    id: session.user.id,
    username: session.user.username,
    role: session.user.role || 'admin'
  };
}

function createAuthRouter(deps) {
  const {
    getLocalAuthService,
    renderLocalAuthPage,
    renderLocalAuthRecoveryPage,
    renderPasswordResetPage,
    renderPasswordResetRequestPage,
    localAuthEnabled,
    clearSessionCookie,
    deriveWorkspaceKey,
    deleteSessionWorkspace,
    demoNotesDir,
    notesDir,
    reauthGrantStore,
    reauthRateLimit = () => ({ allowed: false, retryAfterMs: 60_000 }),
    logger = console
  } = deps;
  const router = (deps.createRouter || express.Router)();
  router.use('/api/auth', (req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    // Bound identity fields before setup, sign-in and either recovery path
    // hand them to the shared account store. Never trim or cap a password here.
    for (const field of ['email', 'username', 'identifier']) {
      const value = req.body?.[field];
      if (value != null && (typeof value !== 'string' || value.trim().length > 320)) {
        return res.status(400).json({ error: 'Enter a valid email address or username.', code: 'INVALID_IDENTIFIER' });
      }
    }
    const service = getLocalAuthService();
    if (typeof service.humanAuthAvailable === 'function' && !service.humanAuthAvailable()) {
      return res.status(503).json({ error: 'Local Auth is temporarily unavailable.', code: 'AUTH_RECOVERY_REQUIRED' });
    }
    return next();
  });

  router.get('/login', renderLocalAuthPage);
  router.get('/recover', renderLocalAuthRecoveryPage);
  router.get('/reset-password', renderPasswordResetPage);
  router.get('/reset-request', renderPasswordResetRequestPage);

  router.get('/api/auth/status', (req, res) => {
    const service = getLocalAuthService();
    const session = service.sessionFromRequest(req);
    res.json({
      enabled: localAuthEnabled(),
      configured: service.configured(),
      authenticated: !!session,
      user: session ? authenticatedUserPayload(session) : null
    });
  });

  router.post('/api/auth/setup', (req, res) => {
    // Invalid local input must never reach the setup-token limiter or the throwing user factory.
    const body = req.body || {};
    const username = Object.hasOwn(body, 'username') ? body.username : normalizeEmail(body.email);
    if ((username !== null || Object.hasOwn(body, 'username')) && (typeof username !== 'string' || !normalizeUsername(username))) {
      return res.status(400).json({ error: 'Enter a valid admin username.', code: 'INVALID_USERNAME' });
    }
    if ((Object.hasOwn(body, 'password') || username) && !validatePassword(body.password)) {
      return res.status(400).json({ error: 'Password must be at least 12 characters.', code: 'WEAK_PASSWORD' });
    }
    const service = getLocalAuthService();
    const result = service.setup(body);
    if (result.token) service.setSessionCookie(res, result.token);
    res.status(result.status).json(result.body);
  });

  router.post('/api/auth/login', (req, res) => {
    const service = getLocalAuthService();
    const result = service.login(req.body || {});
    if (result.token) service.setSessionCookie(res, result.token);
    res.status(result.status).json(result.body);
  });

  // Interim Local Auth break-glass reset (Amora 2.0 A2-04). Never sets a session cookie: the
  // result of service.recover() never includes a token, and the caller is expected to sign in
  // again through /api/auth/login with their new password.
  router.post('/api/auth/recover', (req, res) => {
    const service = getLocalAuthService();
    try {
      const result = service.recover(req.body || {});
      return res.status(result.status).json(result.body);
    } catch (err) {
      logger.error(
        '[auth/recover] Recovery failed safely:',
        err && (err.code || err.name) ? (err.code || err.name) : 'UNKNOWN_ERROR'
      );
      return res.status(500).json({
        error: 'Recovery could not be confirmed safely. Try signing in with the new password before retrying.',
        code: 'RECOVERY_FAILED'
      });
    }
  });

  router.post('/api/auth/reset-request', (req, res) => {
    const service = getLocalAuthService();
    try {
      const result = service.requestPasswordReset(req.body || {}, { ip: req.ip });
      return res.status(result.status).json(result.body);
    } catch (err) {
      logger.error(
        '[auth/reset-request] Reset request failed safely:',
        err && (err.code || err.name) ? (err.code || err.name) : 'UNKNOWN_ERROR'
      );
      return res.status(503).json({ error: 'Could not confirm the request. Try again later.', code: 'RESET_UNAVAILABLE' });
    }
  });

  router.post('/api/auth/reset-complete', (req, res) => {
    const service = getLocalAuthService();
    try {
      const result = service.completePasswordReset(req.body || {});
      return res.status(result.status).json(result.body);
    } catch (err) {
      logger.error(
        '[auth/reset-complete] Reset complete failed safely:',
        err && (err.code || err.name) ? (err.code || err.name) : 'UNKNOWN_ERROR'
      );
      return res.status(503).json({
        error: 'Could not confirm the change. Try signing in with the new password before retrying.',
        code: 'RESET_UNAVAILABLE'
      });
    }
  });

  router.post('/api/auth/logout', async (req, res) => {
    const service = getLocalAuthService();
    const session = service.sessionFromRequest(req);
    if (session?.session?.id && deriveWorkspaceKey && deleteSessionWorkspace) {
      try {
        await deleteSessionWorkspace({
          demoNotesDir,
          notesDir,
          workspaceKey: deriveWorkspaceKey(session.session.id)
        });
      } catch (err) {
        logger.error(
          '[arcadia] Failed to delete the current session demo workspace during logout:',
          err && (err.code || err.name) ? (err.code || err.name) : 'UNKNOWN_ERROR'
        );
        return res.status(500).json({
          error: 'Unable to clean up the Demo Mode workspace before logout.',
          code: 'DEMO_WORKSPACE_CLEANUP_FAILED'
        });
      }
    }
    const result = service.logout(req);
    res.setHeader('Set-Cookie', clearSessionCookie());
    res.status(result.status).json(result.body);
  });

  router.post('/api/auth/reauth/password', (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const service = getLocalAuthService();
    const session = service.sessionFromRequest(req);
    const body = req.body;
    const keys = ['password', 'target_id', 'action', 'final_role', 'authority_revision'];
    if (!session || !body || normalizeRole(session.user?.role) !== ROLES.OWNER || Object.keys(body).length !== keys.length ||
        keys.some(key => !Object.hasOwn(body, key)) || !transitionFor(body.action, body.final_role) ||
        typeof body.target_id !== 'string' || !body.target_id || !Number.isSafeInteger(body.authority_revision)) {
      return res.status(401).json({ error: 'Re-authentication failed.', code: 'REAUTH_FAILED' });
    }
    const limit = reauthRateLimit({ actorUserId: session.user.id, ip: req.ip });
    if (!limit.allowed) {
      res.setHeader('Retry-After', String(Math.max(1, Math.ceil(limit.retryAfterMs / 1000))));
      return res.status(429).json({ error: 'Re-authentication failed.', code: 'REAUTH_RATE_LIMITED' });
    }
    const target = service.listAccounts().find(account => account.id === body.target_id);
    const expectedTarget = body.action === 'promote_owner' ? isActiveKeeper(target) : body.action === 'reenable_keeper'
      ? target && normalizeRole(target.role) === ROLES.KEEPER && target.disabled && !target.revocation_pending
      : target && normalizeRole(target.role) === ROLES.OWNER && !target.disabled && !target.removed && !target.revocation_pending;
    if (!expectedTarget) {
      return res.status(401).json({ error: 'Re-authentication failed.', code: 'REAUTH_FAILED' });
    }
    const verified = service.verifyCurrentPassword({ password: body.password, sessionId: session.session.id });
    if (!verified || verified.authorityRevision !== body.authority_revision) return res.status(401).json({ error: 'Re-authentication failed.', code: 'REAUTH_FAILED' });
    const grant = reauthGrantStore?.issue({ actorUserId: session.user.id, sessionId: session.session.id, targetId: body.target_id, action: body.action, finalRole: body.final_role, authorityRevision: body.authority_revision });
    if (!grant) return res.status(429).json({ error: 'Re-authentication failed.', code: 'REAUTH_FAILED' });
    return res.status(200).json(grant);
  });

  return router;
}

function createAuthAuditRouter(deps) {
  const { notesDir, getLocalAuthService, localAuthEnabled, logger = console } = deps;
  const router = (deps.createRouter || express.Router)();

  router.get('/api/auth/audit', (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (localAuthEnabled() === false) {
      return res.status(403).json({ error: 'Forbidden', code: 'FORBIDDEN' });
    }
    const isDemo = Boolean(req.tPaths && req.tPaths.demo === true) || req[ARCADIA_DEMO_ACTIVE] === true;
    if (isDemo) {
      return res.status(403).json({ error: 'Forbidden', code: 'FORBIDDEN' });
    }
    const service = getLocalAuthService();
    const session = service.sessionFromRequest(req);
    if (!session) {
      return res.status(401).json({ error: 'Local Auth session required', code: 'AUTH_REQUIRED' });
    }
    const role = normalizeRole(session.user?.role);
    if (role !== ROLES.OWNER) {
      return res.status(403).json({ error: 'Forbidden', code: 'FORBIDDEN' });
    }
    try {
      const records = readAuditLog(notesDir);
      res.json({ events: records });
    } catch (err) {
      logger.error(
        '[auth/audit] Failed to read audit log:',
        err && (err.code || err.name) ? (err.code || err.name) : 'UNKNOWN_ERROR'
      );
      res.status(500).json({ error: 'Failed to read audit log.' });
    }
  });

  router.get('/api/auth/audit/download', (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (localAuthEnabled() === false) {
      return res.status(403).send('Forbidden');
    }
    const isDemo = Boolean(req.tPaths && req.tPaths.demo === true) || req[ARCADIA_DEMO_ACTIVE] === true;
    if (isDemo) {
      return res.status(403).send('Forbidden');
    }
    const service = getLocalAuthService();
    const session = service.sessionFromRequest(req);
    if (!session) {
      return res.status(401).send('Local Auth session required');
    }
    const role = normalizeRole(session.user?.role);
    if (role !== ROLES.OWNER) {
      return res.status(403).send('Forbidden');
    }
    try {
      const records = readAuditLog(notesDir);
      const jsonl = records.map(r => JSON.stringify(r)).join('\n') + '\n';
      res.setHeader('Content-Type', 'application/x-ndjson; charset=utf-8');
      res.setHeader('Content-Disposition', 'attachment; filename="audit-log.jsonl"');
      res.send(jsonl);
    } catch (err) {
      logger.error(
        '[auth/audit/download] Failed to export audit log:',
        err && (err.code || err.name) ? (err.code || err.name) : 'UNKNOWN_ERROR'
      );
      res.status(500).send('Failed to export audit log.');
    }
  });

  return router;
}

function createAuthAccountsRouter(deps) {
  const { getLocalAuthService, localAuthEnabled, clearSessionCookie,
    logger = console } = deps;
  const router = (deps.createRouter || express.Router)();
  const asyncRoute = handler => (req, res, next) => Promise.resolve(handler(req, res)).catch(error => {
    logger.error('[auth/accounts] request failed:', error?.code || error?.name || 'UNKNOWN_ERROR');
    void next;
    return res.status(500).json({ error: 'Owner account request failed.', code: 'OWNER_OPERATION_FAILED' });
  });

  // Shared Owner-only guard mirroring the audit router: Local Auth must be enabled, the request
  // must not be in demo scope, an authenticated Local Auth session is required, and its role must
  // normalize to Owner. Returns { service, session } on success, or null after writing the error.
  function requireOwner(req, res) {
    res.setHeader('Cache-Control', 'no-store');
    const isDemo = Boolean(req.tPaths && req.tPaths.demo === true) || req[ARCADIA_DEMO_ACTIVE] === true;
    if (localAuthEnabled() === false || isDemo) {
      res.status(403).json({ error: 'Forbidden', code: 'FORBIDDEN' });
      return null;
    }
    const service = getLocalAuthService();
    if (typeof service.humanAuthAvailable === 'function' && !service.humanAuthAvailable()) {
      res.status(503).json({ error: 'Local Auth is temporarily unavailable.', code: 'AUTH_RECOVERY_REQUIRED' });
      return null;
    }
    const session = service.sessionFromRequest(req);
    if (!session) {
      res.status(401).json({ error: 'Local Auth session required', code: 'AUTH_REQUIRED' });
      return null;
    }
    if (normalizeRole(session.user?.role) !== ROLES.OWNER) {
      res.status(403).json({ error: 'Forbidden', code: 'FORBIDDEN' });
      return null;
    }
    return { service, session };
  }

  router.get('/api/auth/accounts', (req, res) => {
    const ctx = requireOwner(req, res);
    if (!ctx) return;
    const accounts = ctx.service.listAccounts();
    const pending = deps.pendingPushCleanup?.(accounts);
    res.json({ accounts: accounts.map(account => pending?.has(account.id) ? { ...account, pushCleanupPending: true } : account),
      authority_revision: typeof ctx.service.getAuthorityRevision === 'function' ? ctx.service.getAuthorityRevision() : 0 });
  });

  router.post('/api/auth/accounts/:id/promote', asyncRoute(async (req, res) => {
    const ctx = requireOwner(req, res);
    if (!ctx) return;
    const body = req.body;
    const keys = ['grant', 'authority_revision', 'actor_label', 'subject_label'];
    const label = value => typeof value === 'string' && !/[\u0000-\u001f\u007f]/u.test(value) && Buffer.byteLength(value.trim(), 'utf8') <= 120 && value.trim() ? value.trim() : null;
    if (!body || Object.keys(body).length !== keys.length || keys.some(key => !Object.hasOwn(body, key)) ||
        !label(body.actor_label) || !label(body.subject_label) || typeof body.grant !== 'string' ||
        !body.grant || !Number.isSafeInteger(body.authority_revision)) {
      return res.status(400).json({ error: 'Promotion could not be completed.', code: 'PROMOTION_DENIED' });
    }
    const result = await ctx.service.promoteKeeper({ grant: body.grant, authorityRevision: body.authority_revision,
      actorLabel: label(body.actor_label), subjectLabel: label(body.subject_label), actorUserId: ctx.session.user.id,
      sessionId: ctx.session.session.id, targetUserId: req.params.id });
    return res.status(result.status).json(result.body);
  }));

  router.post('/api/auth/accounts/:id/reenable', asyncRoute(async (req, res) => {
    const ctx = requireOwner(req, res); if (!ctx) return;
    const body = req.body; const keys = ['grant', 'authority_revision'];
    if (!body || Object.keys(body).length !== keys.length || keys.some(key => !Object.hasOwn(body, key)) ||
        typeof body.grant !== 'string' || !body.grant || !Number.isSafeInteger(body.authority_revision)) {
      return res.status(400).json({ error: 'Account access could not be restored.', code: 'ACCOUNT_REENABLE_DENIED' });
    }
    // Retry cleanup before restoring access, including after a crash or a failed disk write.
    if (ctx.service.listAccounts().some(user => user.id === req.params.id && user.disabled)) {
      try { deps.revokeDisabledPush?.(req.params.id); }
      catch { return res.status(503).json({ error: 'Account access could not be restored.', code: 'ACCOUNT_REENABLE_DENIED' }); }
    }
    const result = await ctx.service.reenableKeeper({ actorUserId: ctx.session.user.id,
      sessionId: ctx.session.session.id, targetUserId: req.params.id, grant: body.grant,
      authorityRevision: body.authority_revision });
    return res.status(result.status).json(result.body);
  }));

  function retirePush(id) {
    try { deps.revokeDisabledPush?.(id); return {}; }
    catch {
      logger.error('[auth/accounts] Push cleanup pending before reactivation.');
      return { pushCleanupPending: true };
    }
  }

  // Owner-only enable/disable. Body { disabled: boolean } (defaults to true = disable). The service
  // primitive re-checks Owner-actor, refuses to disable an Owner, and revokes the target's sessions.
  router.patch('/api/auth/accounts/:id', asyncRoute(async (req, res) => {
    const ctx = requireOwner(req, res);
    if (!ctx) return;
    const result = await ctx.service.setAccountDisabled({
      actorUserId: ctx.session.user.id,
      sessionId: ctx.session.session.id,
      targetUserId: req.params.id,
      disabled: req.body?.disabled !== false
    });
    const cleanup = result.status === 200 && result.body.disabled ? retirePush(req.params.id) : {};
    res.status(result.status).json({ ...result.body, ...cleanup });
  }));

  async function runOwnerOperation(req, res, action) {
    const ctx = requireOwner(req, res);
    if (!ctx) return;
    const body = req.body;
    const keys = ['grant', 'authority_revision', 'actor_label', 'subject_label'];
    const validLabel = value => typeof value === 'string' && value.trim() === value && value.length > 0 &&
      value.length <= 120 && Buffer.byteLength(value, 'utf8') <= 120 && !/[\u0000-\u001f\u007f]/u.test(value);
    if (!body || Object.keys(body).length !== keys.length || keys.some(key => !Object.hasOwn(body, key)) ||
        typeof body.grant !== 'string' || !body.grant || !validLabel(body.actor_label) || !validLabel(body.subject_label) ||
        !Number.isSafeInteger(body.authority_revision)) return res.status(400).json({ error: 'Owner operation denied.', code: 'OWNER_MUTATION_DENIED' });
    try {
      const result = await ctx.service.requestOwnerAuthority({ actorId: ctx.session.user.id, targetId: req.params.id,
        sessionId: ctx.session.session.id, action, finalRole: 'keeper', grant: body.grant,
        authorityRevision: body.authority_revision, actorLabel: body.actor_label, subjectLabel: body.subject_label });
      if (result.actorSessionRevoked) res.setHeader('Set-Cookie', clearSessionCookie());
      const cleanup = action === 'remove_owner_access' && result.pendingCommitted ? retirePush(req.params.id) : {};
      if (result.status >= 400) return res.status(result.status).json({ error: 'Owner operation denied.', code: result.code || 'OWNER_MUTATION_DENIED' });
      return res.status(result.status).json({ operation_id: result.operation_id, phase: result.phase, ...cleanup, ...(result.status === 202 ? { pending: true } : {}) });
    } catch (error) {
      logger.error('[auth/owner-operation] operation failed:', error?.code || error?.name || 'UNKNOWN_ERROR');
      if (error?.actorSessionRevoked) res.setHeader('Set-Cookie', clearSessionCookie());
      if (error?.pendingCommitted && error?.operationId) {
        const cleanup = action === 'remove_owner_access' ? retirePush(req.params.id) : {};
        return res.status(202).json({ operation_id: error.operationId, phase: error.phase || 'pending_committed', ...cleanup, pending: true });
      }
      return res.status(500).json({ error: 'Owner operation could not be confirmed.', code: 'OWNER_OPERATION_FAILED' });
    }
  }
  router.post('/api/auth/accounts/:id/demote', asyncRoute((req, res) => runOwnerOperation(req, res, 'demote_owner')));
  router.delete('/api/auth/accounts/:id', asyncRoute((req, res) => runOwnerOperation(req, res, 'remove_owner_access')));

  router.post('/api/auth/owner-operations/:id/retry', asyncRoute(async (req, res) => {
    const ctx = requireOwner(req, res); if (!ctx) return;
    try {
      const result = await ctx.service.retryOwnerAuthority({ operationId: req.params.id, actorId: ctx.session.user.id, sessionId: ctx.session.session.id });
      if (result.status === 200 && deps.revokeDisabledPush) {
        // The operation receipt deliberately omits account IDs. Reconcile from current authority,
        // never a caller-supplied target or a stale operation that may since have been reversed.
        try {
          for (const account of ctx.service.listAccounts()) if (account.removed && retirePush(account.id).pushCleanupPending) result.pushCleanupPending = true;
        } catch { result.pushCleanupPending = true; logger.error('[auth/accounts] Push cleanup pending before reactivation.'); }
      }
      return res.status(result.status).json(result);
    } catch (error) {
      logger.error('[auth/owner-operation] retry failed:', error?.code || error?.name || 'UNKNOWN_ERROR');
      return res.status(500).json({ error: 'Owner operation retry failed.', code: 'OWNER_OPERATION_FAILED' });
    }
  }));
  router.get('/api/auth/owner-operations/:id', asyncRoute(async (req, res) => {
    const ctx = requireOwner(req, res); if (!ctx) return;
    try {
      const result = await ctx.service.statusOwnerAuthority({ operationId: req.params.id, actorId: ctx.session.user.id, sessionId: ctx.session.session.id });
      return res.status(result.status).json(result);
    } catch (error) {
      logger.error('[auth/owner-operation] status failed:', error?.code || error?.name || 'UNKNOWN_ERROR');
      return res.status(500).json({ error: 'Owner operation status failed.', code: 'OWNER_OPERATION_FAILED' });
    }
  }));

  return router;
}

module.exports = { createAuthRouter, createAuthAuditRouter, createAuthAccountsRouter };
