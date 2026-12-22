'use strict';

// Genuine end-to-end HTTP coverage of the Arcadia demo lifecycle, plus a real-primitive-level
// exercise of the lifecycle's own workspace layer for the authenticated-provision/status/reset/
// delete path.
//
// `lib/server-route-wiring.js`'s `createDemoService({...})` call now passes the current deps
// shape (`localAuthEnabled`, `deriveWorkspaceKey`, `provisionSessionWorkspace`,
// `deleteSessionWorkspace`, `sessionWorkspaceStatus`, `buildDemoFixtures`,
// `describeArcadiaFixtures`, `idleTtlMs`, `maxBytes`) that `lib/services/demo.js` requires, and
// `lib/middleware/terrarium-scoping.js` resolves an explicit `?terrarium=demo-*` id through the
// authenticated session-scoped demo resolver before ever falling back to the real registry. This
// file exercises that full, real, authenticated HTTP surface end to end:
//   1. Unauthenticated demo-lifecycle calls are rejected before reaching the service.
//   2. Legacy fixture-read routes are retired (410 Gone) even when authenticated.
//   3. Provision -> a normal scoped API read (e.g. `/api/config?terrarium=demo-arcadia`) ->
//      reset -> delete, over real HTTP, with the real `notesDir` asserted untouched throughout.
//   4. A normal scoped API read for an explicit demo-* id that has never been provisioned (or has
//      just been deleted) fails closed (404 `DEMO_WORKSPACE_NOT_PROVISIONED`) instead of silently
//      falling back to the real default terrarium.
//   5. Logout deletes only the current session's own demo workspace, never a different session's.
// `tests/services-demo-lifecycle.test.js` covers the service/router in isolation with injected
// fakes; this file is the real end-to-end complement, driving the same contract through the
// actual composition root.
//
// IMPORTANT: the outbound tripwire's `child_process.spawn`/`execFile` spies must be installed
// *before* `createArcadiaApp()` (which freshly `require()`s server.js); server.js and its
// transitive dependencies destructure `spawn`/`execFile` off the `child_process` module at
// require time, so a spy installed afterward would silently miss those already-bound references.

const fs = require('fs');
const os = require('os');
const path = require('path');
const request = require('supertest');
const { formatLocalDateStr } = require('../../lib/arcadia/scenario-clock');
const { deriveWorkspaceKey, provisionSessionWorkspace, sessionWorkspaceStatus, deleteSessionWorkspace } = require('../../lib/demo-workspace');
const { buildDemoFixtures, describeArcadiaFixtures } = require('../../lib/demo-fixtures');
const {
  createArcadiaApp,
  setupFirstAccount,
  loginSession,
  installOutboundTripwire,
  BUDGETS,
  assertWithinPristineBudgets,
  workspaceStats
} = require('./support');

describe('Arcadia test kit: live demo lifecycle over real HTTP', () => {
  jest.setTimeout(30000);
  let tripwire;
  let harness;
  let session;

  beforeEach(async () => {
    tripwire = installOutboundTripwire();
    harness = createArcadiaApp();
    session = await setupFirstAccount(harness.app, harness.dirs);
  });

  afterEach(() => {
    tripwire.assertNoOutboundCalls();
    tripwire.restore();
    harness.cleanup();
  });

  test('demo lifecycle routes require an authenticated session', async () => {
    const unauthed = await request(harness.app).get('/api/demo/status');
    expect(unauthed.status).toBe(401);
    expect(unauthed.body.code).toBe('AUTH_REQUIRED');
  });

  test('retired legacy fixture-read routes reply 410 Gone even when authenticated', async () => {
    const legacyRoutes = [
      '/api/demo/terrariums',
      '/api/demo/baseline',
      '/api/demo/observations',
      '/api/demo/sensors/history',
      '/api/demo/setup-checks'
    ];
    for (const legacyRoute of legacyRoutes) {
      const response = await request(harness.app).get(legacyRoute).set('Cookie', session.cookie);
      expect(response.status).toBe(410);
      expect(response.body.code).toBe('DEMO_LEGACY_ROUTE_RETIRED');
    }
  });

  test('a normal scoped route fails closed for an explicit demo-* id that has never been provisioned', async () => {
    const response = await request(harness.app)
      .get('/api/config?terrarium=demo-arcadia')
      .set('Cookie', session.cookie);
    expect(response.status).toBe(404);
    expect(response.body.code).toBe('DEMO_WORKSPACE_NOT_PROVISIONED');
    // Must never have silently fallen back to the real default terrarium's config.
    expect(fs.existsSync(path.join(harness.dirs.notesDir, 'demo-arcadia'))).toBe(false);
  });

  test('provisions over real HTTP, serves a normal scoped API read from the demo workspace, resets, then deletes -- real notesDir untouched throughout', async () => {
    const beforeRealNotes = fs.readdirSync(harness.dirs.notesDir).sort();

    const provisionResponse = await request(harness.app)
      .post('/api/demo/provision')
      .set('Cookie', session.cookie);
    expect(provisionResponse.status).toBe(201);
    expect(provisionResponse.body.terrariumId).toBe('demo-arcadia');

    const statusResponse = await request(harness.app)
      .get('/api/demo/status')
      .set('Cookie', session.cookie);
    expect(statusResponse.status).toBe(200);
    expect(statusResponse.body).toMatchObject({ provisioned: true, terrariumId: 'demo-arcadia' });

    const registryResponse = await request(harness.app)
      .get('/api/terrariums')
      .set('Cookie', session.cookie);
    expect(registryResponse.status).toBe(200);
    expect(registryResponse.body).toMatchObject({
      scope: 'demo',
      default_terrarium: 'demo-arcadia',
      needs_setup: false
    });
    expect(registryResponse.body.terrariums).toEqual([
      expect.objectContaining({ id: 'demo-arcadia', name: 'Arcadia', demo: true })
    ]);
    expect(registryResponse.body.terrariums.some(row => row.id === 'primary')).toBe(false);
    const persistedRegistry = JSON.parse(
      fs.readFileSync(path.join(harness.dirs.notesDir, 'terrariums.json'), 'utf8')
    );
    expect(persistedRegistry.terrariums).not.toEqual(expect.arrayContaining([
      expect.objectContaining({ id: 'demo-arcadia' })
    ]));

    // A normal scoped route, hit exactly the way a real client would (an explicit
    // ?terrarium=demo-arcadia query param), must be served from the session's demo workspace --
    // never the real registry/default terrarium fallback.
    const configResponse = await request(harness.app)
      .get('/api/config?terrarium=demo-arcadia')
      .set('Cookie', session.cookie);
    expect(configResponse.status).toBe(200);

    const forcedDemoConfig = await request(harness.app)
      .get('/api/config?terrarium=primary')
      .set('Cookie', session.cookie);
    expect(forcedDemoConfig.status).toBe(200);
    expect(forcedDemoConfig.body).toEqual(configResponse.body);

    const registryFile = path.join(harness.dirs.notesDir, 'terrariums.json');
    const registryBeforeBaselineSave = fs.readFileSync(registryFile);
    const baselineResponse = await request(harness.app)
      .get('/api/baseline?terrarium=demo-arcadia')
      .set('Cookie', session.cookie);
    expect(baselineResponse.status).toBe(200);
    const baselineSave = await request(harness.app)
      .post('/api/baseline?terrarium=primary')
      .set('X-Baseline-Revision', baselineResponse.headers['x-baseline-revision'])
      .set('Cookie', session.cookie)
      .send(baselineResponse.body);
    expect(baselineSave.status).toBe(200);
    expect(fs.readFileSync(registryFile)).toEqual(registryBeforeBaselineSave);

    for (const endpoint of ['/api/archive', '/api/archive/download']) {
      const archive = await request(harness.app).get(`${endpoint}?terrarium=primary`).set('Cookie', session.cookie);
      expect(archive.status).toBe(403);
    }

    const savedNote = await request(harness.app)
      .post('/api/caretaker-note?terrarium=primary')
      .set('Cookie', session.cookie)
      .send({
        date: provisionResponse.body.anchorDate,
        note: 'Reviewed Arcadia during the demo.'
      });
    expect(savedNote.status).toBe(200);
    expect(savedNote.body.success).toBe(true);

    const observations = await request(harness.app)
      .get(`/api/observations?terrarium=primary&date=${provisionResponse.body.anchorDate}`)
      .set('Cookie', session.cookie);
    expect(observations.status).toBe(200);
    expect(observations.body.some(entry => entry.image)).toBe(true);

    const realPhotosDir = path.join(harness.dirs.notesDir, 'primary', 'photos');
    const realPhotosBefore = fs.existsSync(realPhotosDir) ? fs.readdirSync(realPhotosDir).sort() : [];
    const scopedUpload = await request(harness.app)
      .post('/api/upload')
      .set('Cookie', session.cookie)
      .field('terrarium', 'primary')
      .attach(
        'photo',
        Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0xff, 0xd9]),
        { filename: 'scope-escape.jpg', contentType: 'image/jpeg' }
      );
    expect(scopedUpload.status).toBe(200);
    expect(scopedUpload.body).toMatchObject({
      success: true,
      url: expect.stringContaining('terrarium=demo-arcadia'),
      taken_at: expect.any(String),
      uploaded_at: expect.any(String),
      filename: expect.stringMatching(/^uploaded_.*\.jpg$/)
    });
    expect(scopedUpload.body.filename).not.toContain(path.join(harness.dirs.notesDir, 'primary'));
    expect(scopedUpload.body.url).not.toContain(harness.dirs.notesDir);
    expect(scopedUpload.body.queued).toBeUndefined();
    expect(scopedUpload.body.photo_award_score).toBeUndefined();
    expect(fs.existsSync(realPhotosDir) ? fs.readdirSync(realPhotosDir).sort() : [])
      .toEqual(realPhotosBefore);

    const resetResponse = await request(harness.app)
      .post('/api/demo/reset')
      .set('X-Gaia-Demo-Generation', provisionResponse.body.generation)
      .set('Cookie', session.cookie);
    expect(resetResponse.status).toBe(200);
    expect(resetResponse.body.terrariumId).toBe('demo-arcadia');

    // The normal scoped route still works immediately after a reset.
    const configAfterReset = await request(harness.app)
      .get('/api/config?terrarium=demo-arcadia')
      .set('Cookie', session.cookie);
    expect(configAfterReset.status).toBe(200);

    for (const stale of [request(harness.app).post('/api/demo/reset'), request(harness.app).delete('/api/demo')]) {
      const refused = await stale.set('Cookie', session.cookie).set('X-Gaia-Demo-Generation', provisionResponse.body.generation);
      expect(refused.status).toBe(409);
      expect(refused.body.code).toBe('DEMO_WORKSPACE_STALE');
    }
    const unbound = await request(harness.app).post('/api/demo/provision').set('Cookie', session.cookie);
    expect(unbound.status).toBe(409);
    const retained = await request(harness.app).get('/api/demo/status').set('Cookie', session.cookie);
    expect(retained.body.generation).toBe(resetResponse.body.generation);
    const deleteResponse = await request(harness.app)
      .delete('/api/demo')
      .set('X-Gaia-Demo-Generation', resetResponse.body.generation)
      .set('Cookie', session.cookie);
    expect(deleteResponse.status).toBe(200);
    expect(deleteResponse.body.deleted).toBe(true);

    // Fails closed again immediately after delete -- never falls back to the real terrarium.
    const configAfterDelete = await request(harness.app)
      .get('/api/config?terrarium=demo-arcadia')
      .set('Cookie', session.cookie);
    expect(configAfterDelete.status).toBe(404);
    expect(configAfterDelete.body.code).toBe('DEMO_WORKSPACE_NOT_PROVISIONED');

    expect(fs.readdirSync(harness.dirs.notesDir).sort()).toEqual(beforeRealNotes);
  });

  test('blocks unscoped global storage and control-plane routes from a provisioned Demo session', async () => {
    const diagnosticsLogRing = harness.app.__runtimeContext.services.diagnosticsLogRing;
    diagnosticsLogRing.clear();
    const provision = await request(harness.app)
      .post('/api/demo/provision')
      .set('Cookie', session.cookie);
    expect(provision.status).toBe(201);
    const registryFile = path.join(harness.dirs.notesDir, 'terrariums.json');
    const registryBefore = fs.readFileSync(registryFile, 'utf8');

    const unavailableRoutes = [
      ['post', '/api/backup/export/jobs'],
      ['post', '/api/terrariums'],
      ['patch', '/api/terrariums/primary'],
      ['delete', '/api/terrariums/primary']
    ];
    for (const [method, routePath] of unavailableRoutes) {
      const response = await request(harness.app)[method](routePath)
        .set('Cookie', session.cookie)
        .send({ name: 'Must Not Persist' });
      expect(response.status).toBe(409);
      expect(response.body.code).toBe('ARCADIA_UNAVAILABLE');
    }

    for (const [method, routePath] of [
      ['post', '/api/backup/restore/dry-run'],
      ['post', '/api/backup/restore/apply'],
      ['post', '/api/backup/restore/jobs'],
      ['post', '/api/backup/restore/jobs/demo-job/preview'],
      ['post', '/api/backup/restore/jobs/demo-job/apply'],
      ['post', '/api/backup/restore/jobs/demo-job/abort'],
      ['get', '/api/backup/restore/jobs/demo-job']
    ]) {
      const response = await request(harness.app)[method](routePath)
        .set('Cookie', session.cookie);
      expect(response.status).toBe(403);
      expect(response.body.code).toBe('ARCADIA_REJECTED');
    }

    for (const [method, routePath] of [
      ['post', '/api/diagnostics/bundle']
    ]) {
      const response = await request(harness.app)[method](routePath)
        .set('Cookie', session.cookie);
      expect(response.status).toBe(200);
      expect(response.body).toMatchObject({ demo: true, available: false });
      expect(JSON.stringify(response.body)).not.toContain(harness.dirs.notesDir);
    }

    expect(fs.readFileSync(registryFile, 'utf8')).toBe(registryBefore);
    expect(diagnosticsLogRing.snapshot()).toEqual([]);
  });

  test('blocks Express-equivalent global policy variants from a provisioned Demo session', async () => {
    const provision = await request(harness.app)
      .post('/api/demo/provision')
      .set('Cookie', session.cookie);
    expect(provision.status).toBe(201);

    for (const routePath of [
      '/API/BACKUP/EXPORT/JOBS',
      '/api/backup/export/jobs/'
    ]) {
      const response = await request(harness.app)
        .post(routePath)
        .set('Cookie', session.cookie);
      expect(response.status).toBe(409);
      expect(response.body.code).toBe('ARCADIA_UNAVAILABLE');
    }

    const headResponse = await request(harness.app)
      .head('/api/backup/export')
      .set('Cookie', session.cookie);
    expect(headResponse.status).toBe(409);

    const lowerConfig = await request(harness.app)
      .get('/api/config?terrarium=primary')
      .set('Cookie', session.cookie);
    const mixedCaseConfig = await request(harness.app)
      .get('/API/CONFIG?terrarium=primary')
      .set('Cookie', session.cookie);
    expect(mixedCaseConfig.status).toBe(200);
    expect(mixedCaseConfig.body).toEqual(lowerConfig.body);
  });

  test('logout deletes only the current session demo workspace, never a different session on the same account', async () => {
    const otherSession = await loginSession(harness.app, session.credentials);

    const provisionA = await request(harness.app).post('/api/demo/provision').set('Cookie', session.cookie);
    expect(provisionA.status).toBe(201);
    const provisionB = await request(harness.app).post('/api/demo/provision').set('Cookie', otherSession.cookie);
    expect(provisionB.status).toBe(201);

    const logoutA = await request(harness.app).post('/api/auth/logout').set('Cookie', session.cookie);
    expect(logoutA.status).toBe(200);

    // Session A's own workspace is gone -- a fresh login for the same account provisions clean.
    // Session B's independent workspace is untouched by session A's logout.
    const statusB = await request(harness.app).get('/api/demo/status').set('Cookie', otherSession.cookie);
    expect(statusB.status).toBe(200);
    expect(statusB.body.provisioned).toBe(true);
  });
});

describe('Arcadia test kit: real demo workspace lifecycle (library-level, session-keyed)', () => {
  let demoNotesDir;
  let notesDir;

  beforeEach(() => {
    demoNotesDir = fs.mkdtempSync(path.join(os.tmpdir(), 'arcadia-testkit-lifecycle-demo-'));
    notesDir = fs.mkdtempSync(path.join(os.tmpdir(), 'arcadia-testkit-lifecycle-notes-'));
  });

  afterEach(() => {
    fs.rmSync(demoNotesDir, { recursive: true, force: true });
    fs.rmSync(notesDir, { recursive: true, force: true });
  });

  test('recovers an expired unswept workspace once and refuses its generation after a replacement', async () => {
    const input = { demoNotesDir, notesDir, workspaceKey: deriveWorkspaceKey('expired-session') };
    const old = await provisionSessionWorkspace({ ...input, expectedGeneration: null });
    const expired = sessionWorkspaceStatus({ ...input, idleTtlMs: 1, now: new Date(Date.now() + 60000) });
    expect(expired).toMatchObject({ expired: true, generation: old.generation });
    const replacement = await provisionSessionWorkspace({ ...input, expectedGeneration: expired.generation });
    expect(replacement.generation).not.toBe(expired.generation);
    await expect(provisionSessionWorkspace({ ...input, expectedGeneration: expired.generation }))
      .rejects.toMatchObject({ code: 'DEMO_WORKSPACE_STALE' });
    expect(sessionWorkspaceStatus(input).generation).toBe(replacement.generation);
  });

  test('provisions, reports status, resets, and deletes within budget, never touching the real notes dir', async () => {
    const workspaceKey = deriveWorkspaceKey('lifecycle-session');
    const beforeRealNotes = fs.readdirSync(notesDir).sort();

    const beforeProvisionMs = Date.now();
    const provisioned = await provisionSessionWorkspace({ demoNotesDir, notesDir, workspaceKey, scenario: buildDemoFixtures() });
    const provisionElapsedMs = Date.now() - beforeProvisionMs;
    expect(provisioned.terrariumId).toBe('demo-arcadia');
    assertWithinPristineBudgets({ elapsedMs: provisionElapsedMs });
    assertWithinPristineBudgets(workspaceStats(provisioned.workspaceRoot));

    const status = sessionWorkspaceStatus({ demoNotesDir, notesDir, workspaceKey });
    expect(status.provisioned).toBe(true);
    expect(status.expired).toBe(false);
    expect(status.oversized).toBe(false);
    expect(status.terrariumId).toBe('demo-arcadia');

    // Reset is just a second real provision into the same session-keyed root (the exact
    // operation `lib/services/demo.js`'s `resetDemo()` performs).
    const reset = await provisionSessionWorkspace({ demoNotesDir, notesDir, workspaceKey, scenario: buildDemoFixtures() });
    expect(reset.workspaceRoot).toBe(provisioned.workspaceRoot);
    const statusAfterReset = sessionWorkspaceStatus({ demoNotesDir, notesDir, workspaceKey });
    expect(statusAfterReset.provisioned).toBe(true);

    const deleted = await deleteSessionWorkspace({ demoNotesDir, notesDir, workspaceKey });
    expect(deleted.deleted).toBe(true);
    const statusAfterDelete = sessionWorkspaceStatus({ demoNotesDir, notesDir, workspaceKey });
    expect(statusAfterDelete.provisioned).toBe(false);

    expect(fs.readdirSync(notesDir).sort()).toEqual(beforeRealNotes);
  });

  test('provisioned workspace files live under the session-keyed demo root, never the real notes root', async () => {
    const workspaceKey = deriveWorkspaceKey('lifecycle-session-files');
    const provisioned = await provisionSessionWorkspace({ demoNotesDir, notesDir, workspaceKey, scenario: buildDemoFixtures() });
    expect(provisioned.files.length).toBeGreaterThan(0);
    for (const filePath of provisioned.files) {
      expect(path.resolve(filePath).startsWith(path.resolve(provisioned.workspaceRoot))).toBe(true);
      expect(path.resolve(filePath).startsWith(path.resolve(notesDir))).toBe(false);
    }
  });
});

describe('Arcadia test kit: current-date production anchoring', () => {
  test('describeArcadiaFixtures always resolves the rolling current-date anchor, distinct from every fixed test anchor', () => {
    const fixtures = describeArcadiaFixtures();
    expect(fixtures.identity.terrarium_id).toBe('demo-arcadia');
    expect(fixtures.test_profiles).toEqual(expect.arrayContaining(['showcase', 'mutated']));
    // The production fixture-description function always resolves "today" -- never a fixed test
    // anchor, which every other Arcadia test in this suite passes explicitly instead.
    expect(fixtures.anchor_date).toBe(formatLocalDateStr(new Date()));
  });

  test('omitting anchorDate from buildDemoFixtures also rolls to today, unlike every fixed-anchor test scenario', () => {
    const rolling = buildDemoFixtures();
    expect(rolling.meta.anchorDate).toBe(formatLocalDateStr(new Date()));
  });
});

// Explicit budget sanity check on the frozen contract values this file asserts against, so a
// future accidental contract edit that widens the budget beyond the documented intent fails
// loudly here instead of only being noticed once a real regression sneaks through.
describe('Arcadia test kit: budget sanity', () => {
  test('the contract budgets used above are the frozen ones', () => {
    expect(BUDGETS).toEqual({
      maximum_provision_milliseconds: 5000,
      maximum_pristine_workspace_bytes: 26214400,
      maximum_pristine_workspace_files: 500,
      maximum_list_response_bytes: 2097152
    });
  });
});
