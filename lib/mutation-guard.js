'use strict';

// Shared same-origin guard for mutating /api requests. Centralizes the
// ad hoc `requestOriginAllowed` / `rejectCrossOriginMutation` checks that
// used to be duplicated (and only applied) on a handful of routes.
//
// This is a lightweight origin/referer check, not an auth/session/CSRF
// mechanism — it exists to make cross-site mutation requests (e.g. from a
// malicious page in a browser that still sends cookies/credentials) fail
// by default. Clients that send no Origin and no Referer (native apps,
// curl, same-origin fetches in some browsers) are allowed through.

const MUTATING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
const DEFAULT_CROSS_ORIGIN_MUTATION_ERROR = 'Cross-origin requests are not allowed for this operation';

function isMutatingMethod(method) {
  return MUTATING_METHODS.has(String(method || '').toUpperCase());
}

function isGuardedApiPath(requestPath) {
  if (typeof requestPath !== 'string') return false;
  const normalizedPath = requestPath.toLowerCase();
  return normalizedPath === '/api' || normalizedPath.startsWith('/api/');
}

// Returns true when the request's Origin (or, failing that, Referer) header
// names the same host as the request itself. Requests with neither header
// are allowed through (see note above).
function requestOriginAllowed(req) {
  const host = req.get('host');
  const origin = req.get('origin');
  if (origin) {
    try {
      return new URL(origin).host === host;
    } catch (_) {
      return false;
    }
  }
  const referer = req.get('referer');
  if (referer) {
    try {
      return new URL(referer).host === host;
    } catch (_) {
      return false;
    }
  }
  return true;
}

// Checks whether this specific request should be rejected as a
// cross-origin mutation. Returns true (and writes the 403 response) when
// rejected, false when the request should proceed.
function mutationGuardPayload(options = {}) {
  const payload = { error: options.message || DEFAULT_CROSS_ORIGIN_MUTATION_ERROR };
  if (options.code) payload.code = options.code;
  return payload;
}

function rejectCrossOriginApiMutation(req, res, options = {}) {
  if (!isGuardedApiPath(req.path) || !isMutatingMethod(req.method) || requestOriginAllowed(req)) {
    return false;
  }
  res.status(403).json(mutationGuardPayload(options));
  return true;
}

// Express middleware applying the guard to every mutating /api request.
function createApiMutationGuard(options = {}) {
  return function mutationGuardMiddleware(req, res, next) {
    if (rejectCrossOriginApiMutation(req, res, options)) return;
    next();
  };
}

const apiMutationGuard = createApiMutationGuard();

module.exports = {
  DEFAULT_CROSS_ORIGIN_MUTATION_ERROR,
  isMutatingMethod,
  isGuardedApiPath,
  requestOriginAllowed,
  mutationGuardPayload,
  rejectCrossOriginApiMutation,
  createApiMutationGuard,
  apiMutationGuard
};
