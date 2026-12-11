'use strict';

// Contract test: every registered API route must have a classification in the centralized
// authorization policy table. This prevents new routes from silently bypassing the gate.

const fs = require('fs');
const os = require('os');
const path = require('path');

const {
  buildPolicyEntries,
  classifyRoute,
  CLASSIFICATIONS
} = require('../lib/authorization');
const {
  APPLICATION_ROUTE_POLICY_TABLE
} = require('../lib/application-authorization');
const { trackTempDir, cleanupTempDirs } = require('./temp-dir-cleanup')(fs);

afterAll(cleanupTempDirs);

const POLICY_ENTRIES = buildPolicyEntries(APPLICATION_ROUTE_POLICY_TABLE);

const EXEMPT_METHODS = new Set(['_ALL']);
const EXEMPT_PATHS = new Set();

function collectExpressRoutes(stack, prefix = '') {
  const routes = [];
  for (const layer of stack || []) {
    if (layer.route) {
      const methods = Object.keys(layer.route.methods)
        .filter(m => m !== '_all' && layer.route.methods[m])
        .map(m => m.toUpperCase());
      for (const method of methods) {
        routes.push({ method, path: prefix + layer.route.path });
      }
      if (layer.route.stack) {
        routes.push(...collectExpressRoutes(layer.route.stack, prefix + layer.route.path));
      }
    } else if (['router', 'runtimeRouter'].includes(layer.name) && layer.handle && layer.handle.stack) {
      const routerPath = extractRouterPath(layer);
      routes.push(...collectExpressRoutes(layer.handle.stack, prefix + routerPath));
    }
  }
  return routes;
}

function extractRouterPath(layer) {
  if (layer && typeof layer.rawPath === 'string') {
    const normalized = layer.rawPath.replace(/\/+$/, '');
    return normalized || '';
  }
  const regexp = layer?.regexp;
  if (!regexp || !regexp.source) return '';
  const source = regexp.source;
  // Root-mounted routers use /^\/?(?=\/|$)/i; they contribute no prefix.
  if (source.includes('(?=\\/|$)') && !source.includes('\\/api') && !source.includes('\\/[^')) {
    return '';
  }
  // For a prefixed router like /^\/api\/foo(?:\/(?=\$))?$/i, extract the literal prefix.
  const match = source.match(/^\^\\\/?(.+?)(?:\(\?:\\\/\(\?=\\\$\)\)\?\$|\$)/i);
  return match ? '/' + match[1].replace(/\\\//g, '/') : '';
}

function isRegisteredApiRoute(method, path) {
  return path.startsWith('/api/') && !EXEMPT_METHODS.has(method) && !EXEMPT_PATHS.has(path);
}

describe('authorization route inventory contract', () => {
  function getUnclassifiedRoutes() {
    const root = trackTempDir(path.join(os.tmpdir(), 'auth-route-inventory-'));
    const notesDir = path.join(root, 'notes');
    const timelapseDir = path.join(root, 'timelapse');
    const publicDir = path.join(root, 'public');
    fs.mkdirSync(path.join(notesDir, 'primary'), { recursive: true });
    fs.mkdirSync(timelapseDir, { recursive: true });
    fs.mkdirSync(publicDir, { recursive: true });
    fs.writeFileSync(
      path.join(notesDir, 'terrariums.json'),
      JSON.stringify({
        default_terrarium: 'primary',
        terrariums: [{ id: 'primary', name: 'Primary', species: 'Example', theme: 'tropical', has_sensors: false, has_camera: false }]
      }),
      'utf8'
    );

    jest.resetModules();
    process.env.NOTES_DIR = notesDir;
    process.env.TIMELAPSE_DIR = timelapseDir;
    process.env.PUBLIC_DIR = publicDir;
    process.env.PI_API_URL = 'http://127.0.0.1:1';
    process.env.TERRARIUM_HELPERS_ONLY = '1';
    process.env.LOCAL_AUTH_ENABLED = '1';

    const app = require('../server');
    const routes = collectExpressRoutes(app.router.stack);
    const unclassified = [];
    for (const { method, path: routePath } of routes) {
      if (!isRegisteredApiRoute(method, routePath)) continue;
      const classification = classifyRoute(POLICY_ENTRIES, method, routePath);
      if (classification === CLASSIFICATIONS.UNKNOWN) {
        unclassified.push(`${method} ${routePath}`);
      }
    }

    delete process.env.NOTES_DIR;
    delete process.env.TIMELAPSE_DIR;
    delete process.env.PUBLIC_DIR;
    delete process.env.PI_API_URL;
    delete process.env.TERRARIUM_HELPERS_ONLY;
    delete process.env.LOCAL_AUTH_ENABLED;

    return { routes, unclassified };
  }

  test('every registered /api route has a policy classification', () => {
    const { unclassified } = getUnclassifiedRoutes();
    expect(unclassified).toEqual([]);
  });

  test('policy table covers all expected route groups', () => {
    const { routes } = getUnclassifiedRoutes();
    const apiRoutes = routes.filter(r => isRegisteredApiRoute(r.method, r.path));
    const groups = new Set();
    for (const { method, path } of apiRoutes) {
      const classification = classifyRoute(POLICY_ENTRIES, method, path);
      groups.add(classification);
    }
    expect(groups.has(CLASSIFICATIONS.PUBLIC)).toBe(true);
    expect(groups.has(CLASSIFICATIONS.DEMO)).toBe(true);
    expect(groups.has(CLASSIFICATIONS.KEEPER)).toBe(true);
    expect(groups.has(CLASSIFICATIONS.OWNER)).toBe(true);
  });
});
