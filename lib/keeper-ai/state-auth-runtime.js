'use strict';

const path = require('path');
const { normalizeRole, ROLES, humanAuthEligible } = require('../authorization');

const fail = (code, status) => Object.assign(new Error(code), { code, status });

function createAuthScopeRuntime({ localAuthEnabled = () => true, getLocalAuthService = () => null,
  resolveCurrentIdentity = null, resolveCurrentScope = null, reportRestoreFence = null, notesDir = null,
  clock = Date.now, isActiveDemoSession = () => false } = {}) {
  function assertRestore() {
    if (reportRestoreFence?.isBlocked?.()) throw fail('RESTORE_BLOCKED', 503);
  }

  function checkDemoSession(freshReq) {
    if (typeof isActiveDemoSession !== 'function') return true;
    try {
      const active = isActiveDemoSession(freshReq);
      if (typeof active !== 'boolean') return true;
      return active;
    } catch (_err) {
      return true;
    }
  }

  function resolveIdentityMatch(req) {
    if (resolveCurrentIdentity) return resolveCurrentIdentity(req);
    const enabled = typeof localAuthEnabled === 'function' ? localAuthEnabled() : localAuthEnabled;
    const service = getLocalAuthService();
    if (!enabled || typeof service?.sessionFromRequest !== 'function') return null;
    return service.sessionFromRequest(req);
  }

  function getAuthority(req) {
    if (!req || req.tPaths?.demo === true) return { authenticated: false, isDemo: Boolean(req?.tPaths?.demo) };
    const match = resolveIdentityMatch(req);
    if (!match) return { authenticated: false };

    const user = match?.user;
    const expires = match?.session?.expiresAt;
    if (expires && (!Number.isFinite(Date.parse(expires)) || Date.parse(expires) <= clock())) return { authenticated: false };
    if (match?.authenticated === false || match?.isDemo || !user || typeof user.id !== 'string' ||
        !user.id.trim() || !humanAuthEligible(user)) return { authenticated: false };

    const freshReq = {
      ...req,
      auth: {
        ...(req?.auth || {}),
        session: match.session,
        user: match.user
      }
    };
    if (checkDemoSession(freshReq)) {
      return { authenticated: false, isDemo: true };
    }

    const role = normalizeRole(user.role);
    return { authenticated: true, user, userId: user.id, role, session: match.session,
      isOwner: role === ROLES.OWNER, isKeeper: role === ROLES.OWNER || role === ROLES.KEEPER };
  }

  function assertAuthority(req, owner) {
    assertRestore();
    const auth = getAuthority(req);
    if (!auth.authenticated) throw fail('AUTH_REQUIRED', 401);
    if (owner ? !auth.isOwner : !auth.isKeeper) throw fail('FORBIDDEN', 403);
    return auth;
  }

  function getScope(req) {
    const explicit = req?.query?.terrarium;
    if (typeof explicit !== 'string' || !explicit.trim()) return null;
    if (req?.tPaths?.demo === true) return null;

    const match = resolveIdentityMatch(req);
    if (match?.session) {
      const freshReq = {
        ...req,
        auth: {
          ...(req?.auth || {}),
          session: match.session,
          user: match.user
        }
      };
      if (checkDemoSession(freshReq)) return null;
    }

    if (resolveCurrentScope) return resolveCurrentScope(req);
    const id = req.tPaths?.terrarium?.id || req.tPaths?.terrariumId;
    if (id !== explicit || !req.tPaths || req.tPaths.demo === true) return null;
    const workspaceKey = req.tPaths.workspaceKey || (notesDir ? path.resolve(notesDir) : null);
    return workspaceKey ? { canonicalTerrariumId: id, workspaceKey, isDemo: false, tPaths: req.tPaths } : null;
  }

  function assertScopeMatch(req, expected) {
    const scope = getScope(req);
    if (!scope || scope.isDemo || typeof scope.workspaceKey !== 'string' || !scope.workspaceKey ||
        scope.canonicalTerrariumId !== req.query.terrarium || (expected && scope.canonicalTerrariumId !== expected)) throw fail('FORBIDDEN', 403);
    return scope;
  }

  return { getAuthority, getScope, assertRestore, assertOwnerAuthority: req => assertAuthority(req, true),
    assertKeeperAuthority: req => assertAuthority(req, false), assertScopeMatch };
}

module.exports = { createAuthScopeRuntime };
