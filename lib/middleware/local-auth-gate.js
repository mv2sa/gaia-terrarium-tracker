'use strict';

const AUTH_REQUIRED_PAYLOAD = Object.freeze({
  error: 'Local Auth session required',
  code: 'AUTH_REQUIRED'
});
const EMPTY_LOCAL_AUTH_PRE_AUTH_ASSET_PATHS = new Set();

function wantsHtml(req) {
  return String(req.headers.accept || '').includes('text/html');
}

function isLocalAuthExempt(req, deps) {
  const {
    localAuthEnabled,
    localAuthApiPaths,
    localAuthPreAuthAssetPaths,
    localAuthStyleguideBypass,
    localAuthStyleguidePaths
  } = deps;
  const preAuthAssetPaths = localAuthPreAuthAssetPaths || EMPTY_LOCAL_AUTH_PRE_AUTH_ASSET_PATHS;
  if (!localAuthEnabled()) return true;
  if (req.path === '/login' || req.path === '/recover' || req.path === '/favicon.ico' || req.path === '/favicon.svg' || req.path === '/accept-invite' || req.path === '/reset-password' || req.path === '/reset-request') return true;
  if (localAuthApiPaths.has(req.path)) return true;
  if (preAuthAssetPaths.has(req.path) && (req.method === 'GET' || req.method === 'HEAD')) return true;
  return localAuthStyleguideBypass() && localAuthStyleguidePaths.has(req.path);
}

function createLocalAuthGate(deps) {
  const { getLocalAuthService } = deps;

  return function localAuthGate(req, res, next) {
    if (isLocalAuthExempt(req, deps)) {
      if (req.path === '/favicon.svg') res.set('Cache-Control', 'no-store, max-age=0');
      return next();
    }
    const service = getLocalAuthService();
    if (typeof service.humanAuthAvailable === 'function' && !service.humanAuthAvailable()) {
      if (req.path.startsWith('/api/')) return res.status(503).json({ error: 'Local Auth is temporarily unavailable.', code: 'AUTH_RECOVERY_REQUIRED' });
      return res.redirect('/login');
    }
    const session = service.sessionFromRequest(req);
    if (session) {
      req.auth = { user: session.user, session: session.session };
      return next();
    }
    if (req.path.startsWith('/api/')) {
      if (
        req.path === '/api/sensors/map' ||
        req.path === '/api/sensors/map/cancel' ||
        req.path.startsWith('/api/sensors/logical-series') ||
        req.path === '/api/sensors/reassign' ||
        req.path === '/api/sensors/assign' ||
        req.path === '/api/sensors/move/destination'
      ) {
        res.set('Cache-Control', 'no-store');
      }
      return res.status(401).json(AUTH_REQUIRED_PAYLOAD);
    }
    if (req.method === 'GET' || req.method === 'HEAD' || wantsHtml(req)) {
      return res.redirect('/login');
    }
    return res.status(401).json(AUTH_REQUIRED_PAYLOAD);
  };
}

module.exports = {
  AUTH_REQUIRED_PAYLOAD,
  wantsHtml,
  isLocalAuthExempt,
  createLocalAuthGate
};
