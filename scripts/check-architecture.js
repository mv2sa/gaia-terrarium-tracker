'use strict';

// Architecture boundary guard (Project Sane Tiger).
//
// Project Fat Suit separated the codebase into layers with dependencies flowing one direction
// (logic is injected in, never imported down). Nothing stopped a future PR from re-coupling those
// layers and sliding back toward a monolith. This guard enforces the module boundaries documented
// in docs/backend-architecture.md ("Module boundaries") and the frontend feature/domain isolation
// in docs/frontend-architecture.md.
//
// Backend (CommonJS require):
//   - lib/services/*        may NOT import server.js, routes/*, or ANOTHER lib/services/* (inject it)
//   - routes/X              may import express + its OWN lib/services/X only; NOT another route or a
//                           non-matching service
//   - lib/* (non-service)   may NOT import server.js, routes/*, or lib/services/*
//   - composition root      (server.js, lib/create-app.js, lib/server-route-wiring.js,
//                           lib/server-app-runtime.js) may import anything
// Frontend (ESM import):
//   - public/app/domain/*   must stay pure: may NOT import app-state or features
//
// NOTE: strict feature-to-feature isolation is intentionally NOT enforced. Today features freely
// import each other's modules (single-file features, shared public/app/features/core/*, and some
// folder internals), so enforcing "only import another feature's index.js barrel" would require a
// large barrel-refactor rather than being a guard that passes as-is. That refactor is a candidate
// for a future Sane Tiger item; until then this guard covers the backend layering + domain purity.

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const COMPOSITION_ROOT = new Set([
  'server.js',
  'lib/create-app.js',
  'lib/server-route-wiring.js',
  'lib/server-app-runtime.js',
  // lib/route-wiring/* — extracted from lib/server-route-wiring.js (Project Amora 2.0, A2-01
  // backend-composition-headroom pass). Each file mounts one cohesive group of routes/services,
  // so it shares the composition root's "may wire anything" privilege;
  // lib/route-wiring/arcadia-route-deps.js is deliberately excluded because it only builds plain
  // lib/* helpers and stays a normal lib utility.
  'lib/route-wiring/backup-diagnostics-routes.js',
  'lib/route-wiring/camera-live-routes.js',
  'lib/route-wiring/demo-config-routes.js',
  'lib/route-wiring/media-care-routes.js',
  'lib/route-wiring/observation-intake-routes.js',
  'lib/route-wiring/overview-timeline-routes.js',
  'lib/route-wiring/passkey-registration-wiring.js',
  'lib/route-wiring/passkey-reauth-wiring.js',
  'lib/route-wiring/passkey-signin-wiring.js',
  'lib/route-wiring/residents-media-routes.js',
  'lib/route-wiring/setup-safety-routes.js',
  'lib/route-wiring/terrarium-sensor-routes.js',
  'lib/route-wiring/uploads-mount.js',
  // lib/server-wiring/* — extracted from server.js itself (same headroom pass). Each file
  // builds one cohesive service-construction chain, so it shares the composition root's "may
  // wire anything" privilege; lib/server-wiring/route-wiring-deps.js is deliberately excluded
  // because it only requires plain lib/* utilities (never lib/services/*, routes/*, or server.js)
  // and stays a normal lib utility — route-wiring-deps.js receives every already-constructed
  // service group as a parameter instead of requiring lib/services/* itself.
  'lib/server-wiring/care-baseline-config-group.js',
  'lib/server-wiring/timelapse-service-group.js',
  'lib/server-wiring/media-sensors-group.js',
  'lib/server-wiring/registry-baseline-group.js',
  'lib/server-wiring/sensor-authority-group.js',
  // Fixed read-only report child composition; never boots the server or writer authorities.
  'lib/server-wiring/report-worker-entry.js',
  'lib/server-wiring/report-execution-group.js'
]);

function normalizePath(file) {
  return String(file || '').replace(/\\/g, '/').replace(/^\.\//, '');
}

function defaultTrackedFiles({ execImpl = execFileSync } = {}) {
  return execImpl('git', ['ls-files', '-z'], { encoding: 'utf8' })
    .split('\0')
    .map(normalizePath)
    .filter(Boolean);
}

// Resolve a relative import/require specifier to a repo-relative path (no extension normalization
// beyond adding nothing). Returns null for bare specifiers (npm / node builtins — always allowed).
function resolveSpecifier(fromFile, spec) {
  if (!spec.startsWith('.')) return null;
  let resolved = path.posix.normalize(path.posix.join(path.posix.dirname(fromFile), spec));
  // CommonJS requires are usually extensionless (require('./residents')); append .js so the resolved
  // path matches the layer-classification regexes. Leave paths that already carry an extension.
  if (!/\.[a-z0-9]+$/i.test(resolved)) resolved += '.js';
  return normalizePath(resolved);
}

// Remove comments (line + block) while preserving string/template literals intact, so a `require`
// or `import ... from` quoted inside a comment (e.g. a JSDoc @example or a "moved from …" note) is
// not mistaken for a real dependency. String-aware so `//` or `/*` inside a string isn't stripped.
function stripComments(src) {
  let out = '';
  let state = 'code'; // code | line | block | sq | dq | tpl
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    const c2 = src[i + 1];
    if (state === 'code') {
      if (c === '/' && c2 === '/') { state = 'line'; i++; continue; }
      if (c === '/' && c2 === '*') { state = 'block'; i++; continue; }
      out += c;
      if (c === "'") state = 'sq';
      else if (c === '"') state = 'dq';
      else if (c === '`') state = 'tpl';
      continue;
    }
    if (state === 'line') { if (c === '\n') { state = 'code'; out += c; } continue; }
    if (state === 'block') { if (c === '*' && c2 === '/') { state = 'code'; i++; } continue; }
    // inside a string/template literal: copy verbatim, honour escapes, until the closing quote
    out += c;
    if (c === '\\') { out += (c2 || ''); i++; continue; }
    if ((state === 'sq' && c === "'") || (state === 'dq' && c === '"') || (state === 'tpl' && c === '`')) state = 'code';
  }
  return out;
}

// Collect the import/require specifiers of a file (both CJS require('x') and ESM import ... from 'x'
// / export ... from 'x' / import 'x'). Comments are stripped first to avoid false matches.
function importSpecifiers(content) {
  const source = stripComments(content);
  const specs = [];
  const patterns = [
    /\brequire\(\s*['"]([^'"]+)['"]\s*\)/g,
    /\b(?:import|export)\b[^'"()]*?\bfrom\s*['"]([^'"]+)['"]/g,
    /\bimport\s*['"]([^'"]+)['"]/g
  ];
  for (const re of patterns) {
    let m;
    while ((m = re.exec(source))) specs.push(m[1]);
  }
  return specs;
}

function serviceName(file) {
  const m = /^lib\/services\/([a-z0-9-]+)\.js$/.exec(file);
  return m ? m[1] : null;
}

function routeName(file) {
  const m = /^routes\/([a-z0-9-]+)\.js$/.exec(file);
  return m ? m[1] : null;
}

function featureName(file) {
  const m = /^public\/app\/features\/([a-z0-9-]+)(?:\/.*|\.js)$/.exec(file);
  return m ? m[1] : null;
}

function isService(file) { return serviceName(file) !== null; }
function isRoute(file) { return routeName(file) !== null; }
function isLibNonService(file) {
  return file.startsWith('lib/') && file.endsWith('.js') && !isService(file) && !COMPOSITION_ROOT.has(file);
}
function isDomain(file) { return /^public\/app\/domain\/.+\.js$/.test(file); }

function backendViolations(file, resolvedTargets) {
  const violations = [];
  const add = (target, why) => violations.push({ file, target, message: `${file} imports ${target} — ${why}` });

  if (isService(file)) {
    for (const t of resolvedTargets) {
      if (t === 'server.js') add(t, 'a service must not import the server entry (inject what it needs).');
      else if (isRoute(t)) add(t, 'a service must not import a route.');
      else if (isService(t) && t !== file) add(t, 'a service must not import another service — inject the cross-service dependency instead.');
    }
  } else if (isRoute(file)) {
    const own = `lib/services/${routeName(file)}.js`;
    for (const t of resolvedTargets) {
      if (t === 'server.js') add(t, 'a route must not import the server entry.');
      else if (isRoute(t) && t !== file) add(t, 'a route must not import another route.');
      else if (isService(t) && t !== own) add(t, `a route may only import its own service (${own}), not another domain's service.`);
    }
  } else if (isLibNonService(file)) {
    for (const t of resolvedTargets) {
      if (t === 'server.js') add(t, 'a lib utility must not import the server entry.');
      else if (isRoute(t)) add(t, 'a lib utility must not import a route.');
      else if (isService(t)) add(t, 'a lib utility must not import a service.');
    }
  }
  return violations;
}

function frontendViolations(file, imports) {
  const violations = [];
  if (!isDomain(file)) return violations;

  // Domain modules must stay pure: no appState, no feature imports.
  for (const spec of imports) {
    const target = resolveSpecifier(file, spec);
    if (!target) continue;
    if (/\/app-state\.js$/.test(target) || featureName(target)) {
      violations.push({ file, target, message: `${file} imports ${target} — domain modules must stay pure (no appState/features); move shared logic here as pure functions instead.` });
    }
  }
  return violations;
}

function sensorAuthorityReadViolations(file, content) {
  if (!file.startsWith('lib/services/')) return [];
  const violations = [];
  const queries = content.match(/\bSELECT\b(?:(?!\bSELECT\b)[\s\S]){0,2000}?\b(?:FROM|JOIN)\s+sensor_events\b/gi) || [];
  for (const query of queries) {
    if (/physical-authority:\s*[a-z]/i.test(query)) continue;
    violations.push({
      file,
      target: 'sensor_events',
      message: `${file} reads sensor_events without an explicit physical-authority marker — historical/read-authority queries must use sensor_canonical_events.`
    });
  }
  return violations;
}

function checkArchitecture({ files, readFile = f => fs.readFileSync(f, 'utf8') } = {}) {
  const violations = [];
  for (const file of files) {
    if (!file.endsWith('.js')) continue;
    if (COMPOSITION_ROOT.has(file)) continue; // composition root may wire anything
    let content;
    try { content = readFile(file); } catch (_) { continue; }
    const specs = importSpecifiers(content);
    if (file.startsWith('lib/') || file.startsWith('routes/') || file === 'server.js') {
      const resolved = specs.map(s => resolveSpecifier(file, s)).filter(Boolean);
      violations.push(...backendViolations(file, resolved));
      violations.push(...sensorAuthorityReadViolations(file, content));
    } else if (file.startsWith('public/app/')) {
      violations.push(...frontendViolations(file, specs));
    }
  }
  return { ok: violations.length === 0, violations };
}

function main({
  logger = console,
  trackedFilesImpl = defaultTrackedFiles,
  readFile = f => fs.readFileSync(f, 'utf8'),
  exit = process.exit
} = {}) {
  const result = checkArchitecture({ files: trackedFilesImpl(), readFile });
  if (result.ok) {
    logger.log('Architecture guard passed (module boundaries respected).');
    return exit(0);
  }
  logger.error('Architecture guard FAILED — module boundaries violated:');
  result.violations.forEach(v => logger.error(`  - ${v.message}`));
  logger.error('\nSee docs/backend-architecture.md (Module boundaries) and docs/frontend-architecture.md. Cross-layer dependencies must be injected (backend) or shared via domain/*/the seam (frontend), not imported.');
  return exit(1);
}

if (require.main === module) {
  main();
}

module.exports = {
  COMPOSITION_ROOT,
  normalizePath,
  defaultTrackedFiles,
  resolveSpecifier,
  stripComments,
  importSpecifiers,
  serviceName,
  routeName,
  featureName,
  isService,
  isRoute,
  isLibNonService,
  isDomain,
  backendViolations,
  frontendViolations,
  sensorAuthorityReadViolations,
  checkArchitecture,
  main
};
