'use strict';

// Test-only route-existence probe. Rather than reaching into Express's internal router stack
// (which would couple this suite to Express 4's specific `_router`/`layer` shape), this asks the
// *running app* the same question a real client would: issue the declared method/path and check
// whether Express's own "no route matched" fallback fired. Express's default 404 for an unmatched
// route is always `Cannot <METHOD> <path>` HTML with no JSON body, which is trivially
// distinguishable from every real Arcadia route handler (which always returns JSON, even for its
// own 401/403/404s). This lets contract tests catch route-table drift (a contract-declared route
// that was renamed/removed) without depending on Express internals.

const request = require('supertest');

// Fills in a route template's `:param`/`*` placeholders with an inert `x` so the path can be
// requested literally, e.g. `/api/demo/status` stays as-is and `/api/diagnostic/:id` becomes
// `/api/diagnostic/x`.
function fillRouteTemplate(routeTemplate) {
  return routeTemplate
    .split('/')
    .map(segment => {
      if (segment === '*') return 'x';
      if (segment.startsWith(':')) return 'x';
      return segment;
    })
    .join('/');
}

function parseMethodRoute(entry) {
  const match = /^([A-Z]+)\s+(.+)$/.exec(entry);
  if (!match) throw new Error(`Arcadia route entry "${entry}" is not in "METHOD /path" form.`);
  return { method: match[1].toLowerCase(), routePath: fillRouteTemplate(match[2]) };
}

// Returns true if the running `app` has a real route mounted for `"METHOD /path"` (i.e. Express's
// own unmatched-route fallback did not fire), regardless of what status code the real handler
// returns (401/403/404 from a real handler is a mounted route; Express's own textual "Cannot
// <METHOD> <path>" fallback is not).
async function isRouteMounted(app, entry) {
  const { method, routePath } = parseMethodRoute(entry);
  const response = await request(app)[method](routePath);
  const isExpressFallback404 = response.status === 404
    && typeof response.text === 'string'
    && /^Cannot [A-Z]+ /.test(response.text);
  return !isExpressFallback404;
}

module.exports = { isRouteMounted };
