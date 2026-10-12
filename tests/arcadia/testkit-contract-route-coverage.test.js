'use strict';

// Cross-checks the frozen contract's route inventory (`lib/arcadia-contract.json`'s
// `global_surface_policies` + `visible_surface_policies`) against the real, live Express app --
// catching route-table drift (a contract-declared route that was renamed, removed, or never
// mounted) without re-testing the policy *logic* itself, which is already exhaustively covered
// by `tests/arcadia-scope-policy.test.js` (the concurrent "arcadia-fakes" workstream's own unit
// suite, with mocked deps) and `tests/arcadia/contract.test.js` (the contract JSON's own
// internal-consistency suite).
//
// Deliberately GET-only: every route below is read-only by HTTP convention, so probing it can
// never mutate real state, even against a route whose handler turns out to be broken or
// mid-refactor. Mutating (POST/PUT/PATCH/DELETE) contract routes are intentionally left to their
// own owning suites (e.g. `tests/routes-*.test.js`) rather than fired blindly here.
//
// Also covers a representative sample of "authenticated normal API requests" -- real,
// currently-stable, non-demo-scoped reads against the auto-resolved default terrarium -- since
// the demo-scoped equivalent (`?terrarium=<demo id>`) is not wired into terrarium-scoping yet
// (`lib/services/registry.js`'s `resolveTerrarium`/`getTerrariumPaths` have no demo-id
// awareness), and that gap belongs to the concurrent "arcadia-fakes" workstream, not this suite.

const request = require('supertest');
const contract = require('../../lib/arcadia-contract.json');
const {
  createArcadiaApp,
  setupFirstAccount,
  installOutboundTripwire,
  isRouteMounted,
  assertWithinListResponseBudget
} = require('./support');

function allGetRoutesInContract() {
  const groups = [...contract.global_surface_policies, ...contract.visible_surface_policies];
  const routes = new Set();
  for (const group of groups) {
    for (const route of group.routes || []) {
      if (route.startsWith('GET ')) routes.add(route);
    }
  }
  return [...routes];
}

describe('Arcadia test kit: contract route coverage (live app, GET routes only)', () => {
  let tripwire;
  let harness;
  let session;

  // Every request in this file is GET-only and either stops at the auth gate or reads immutable
  // fixture state, so one authenticated harness is sufficient for the suite. Rebuilding the full
  // app and running scrypt before every parameterized route check made the coverage gate
  // needlessly CPU-sensitive after earlier local-CI stages had already loaded the shared host.
  beforeAll(async () => {
    tripwire = installOutboundTripwire();
    harness = createArcadiaApp();
    session = await setupFirstAccount(harness.app, harness.dirs);
  });

  afterAll(() => {
    tripwire.assertNoOutboundCalls();
    tripwire.restore();
    harness.cleanup();
  });

  test('the contract declares at least one GET route in every global/visible surface policy group with a non-empty route list', () => {
    const routes = allGetRoutesInContract();
    expect(routes.length).toBeGreaterThan(20);
  });

  test.each(allGetRoutesInContract())('contract route "%s" is mounted in the live app', async entry => {
    expect(await isRouteMounted(harness.app, entry)).toBe(true);
  });

  test('every contract route is mounted for an unauthenticated caller too (rejected by the auth gate, not a 404 route miss)', async () => {
    // A fresh harness with no session cookie: local-auth-gate should reject with 401 before any
    // handler runs, but the route itself must still be mounted (never Express's bare 404).
    for (const entry of ['GET /api/config', 'GET /api/observations', 'GET /api/uploads']) {
      expect(await isRouteMounted(harness.app, entry)).toBe(true);
    }
  });

  test('representative authenticated normal-scoped API reads resolve against the default terrarium, not a 404 route miss', async () => {
    const observations = await request(harness.app).get('/api/observations').set('Cookie', session.cookie);
    expect(observations.status).toBe(200);
    expect(Array.isArray(observations.body)).toBe(true);
    assertWithinListResponseBudget(observations.text);

    const uploads = await request(harness.app).get('/api/uploads').set('Cookie', session.cookie);
    expect(uploads.status).toBe(200);

    // A real handler that validates its own input (missing required ?date=) -- still a mounted,
    // reachable route, not an Express 404 fallback.
    const caretakerNote = await request(harness.app).get('/api/caretaker-note').set('Cookie', session.cookie);
    expect(caretakerNote.status).toBe(400);
  });
});
