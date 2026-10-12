'use strict';

// Same-account, two-session isolation, proven at two layers that are both real and stable today:
// (1) two Local Auth logins for one account (via the real `/api/auth/login` HTTP flow) always
// mint two independent session cookies/ids, and (2) the real per-session workspace primitives
// (`lib/demo-workspace.js`'s `deriveWorkspaceKey`/`provisionSessionWorkspace`/
// `sessionWorkspaceStatus`, independently unit-tested in `tests/demo-workspace-session.test.js`)
// keep two session-keyed workspaces on disk fully independent, end to end against real files,
// composed through the real `lib/services/demo-scope.js` resolver.
//
// This exercises those primitives and the resolver directly (rather than only through
// `/api/demo/*` HTTP) so isolation at the storage layer is proven independently of the route
// wiring; `tests/arcadia/testkit-live-demo-lifecycle.test.js` is the real-HTTP complement that
// drives the same two-session-isolation contract through `/api/demo/*` and a normal scoped API
// route end to end.

const fs = require('fs');
const os = require('os');
const path = require('path');
const request = require('supertest');
const {
  createArcadiaApp,
  setupFirstAccount,
  loginSession,
  buildFixedScenario,
  provisionSessionWorkspace,
  resolveIsolatedDemoScope,
  workspaceRootForSession,
  demoWorkspacePaths,
  FIXED_ANCHOR_DATE
} = require('./support');

describe('Arcadia test kit: same-account two-session isolation', () => {
  let harness;

  afterEach(() => {
    if (harness) harness.cleanup();
    harness = null;
  });

  test('two logins for the same account mint two independent, non-interchangeable sessions', async () => {
    harness = createArcadiaApp();
    const sessionA = await setupFirstAccount(harness.app, harness.dirs);
    const sessionB = await loginSession(harness.app, sessionA.credentials);

    expect(sessionA.cookie).not.toEqual(sessionB.cookie);
    expect(sessionA.sessionToken).not.toEqual(sessionB.sessionToken);
    expect(sessionA.user.id).toBe(sessionB.user.id);

    const configA = await request(harness.app).get('/api/config').set('Cookie', sessionA.cookie);
    const configB = await request(harness.app).get('/api/config').set('Cookie', sessionB.cookie);
    expect(configA.status).toBe(200);
    expect(configB.status).toBe(200);

    const loggedOutA = await request(harness.app).post('/api/auth/logout').set('Cookie', sessionA.cookie);
    expect(loggedOutA.status).toBe(200);
    const rejectedA = await request(harness.app).get('/api/config').set('Cookie', sessionA.cookie);
    expect(rejectedA.status).toBe(401);
    // Session B, for the same account, is untouched by session A's logout.
    const stillOkB = await request(harness.app).get('/api/config').set('Cookie', sessionB.cookie);
    expect(stillOkB.status).toBe(200);
  });

  describe('resolveDemoScope isolation contract (real files, session-keyed roots)', () => {
    let demoNotesDir;
    let notesDir;

    beforeEach(() => {
      demoNotesDir = fs.mkdtempSync(path.join(os.tmpdir(), 'arcadia-testkit-isolation-demo-'));
      notesDir = fs.mkdtempSync(path.join(os.tmpdir(), 'arcadia-testkit-isolation-notes-'));
    });

    afterEach(() => {
      fs.rmSync(demoNotesDir, { recursive: true, force: true });
      fs.rmSync(notesDir, { recursive: true, force: true });
    });

    test('two sessions resolve to two independent workspace roots with independent mutations', async () => {
      // The workspace root for a session id is a pure, deterministic function of that id --
      // computable before anything is ever provisioned -- and provisioning must land exactly
      // there, never somewhere else derived on the fly.
      const predictedRootA = workspaceRootForSession(demoNotesDir, 'session-a');
      const predictedRootB = workspaceRootForSession(demoNotesDir, 'session-b');
      expect(predictedRootA).not.toBe(predictedRootB);

      const scenarioA = buildFixedScenario({ profile: 'showcase' });
      const scenarioB = buildFixedScenario({
        profile: 'mutated',
        overrides: { mutationNote: 'Session B only: replaced the substrate after a routine deep clean.' }
      });

      const rootA = await provisionSessionWorkspace({ demoNotesDir, notesDir, sessionId: 'session-a', scenario: scenarioA });
      const rootB = await provisionSessionWorkspace({ demoNotesDir, notesDir, sessionId: 'session-b', scenario: scenarioB });
      expect(rootA).toBe(predictedRootA);
      expect(rootB).toBe(predictedRootB);

      const resolvedA = resolveIsolatedDemoScope({ demoNotesDir, notesDir, sessionId: 'session-a' });
      const resolvedB = resolveIsolatedDemoScope({ demoNotesDir, notesDir, sessionId: 'session-b' });

      expect(resolvedA.tPaths).toBeTruthy();
      expect(resolvedB.tPaths).toBeTruthy();
      expect(resolvedA.tPaths.notesDir).not.toBe(resolvedB.tPaths.notesDir);
      expect(resolvedA.tPaths.observationsDir).not.toBe(resolvedB.tPaths.observationsDir);
      expect(resolvedA.tPaths.workspaceRoot).toBe(rootA);
      expect(resolvedB.tPaths.workspaceRoot).toBe(rootB);

      // The mutation note (folded into the anchor date's observations, per
      // lib/arcadia/scenario-caretaker-notes.js's foldCaretakerNotesIntoObservations) is on disk
      // under session B's own workspace only -- session A's copy of the same anchor-date file
      // still carries the canonical (unmutated) note text instead.
      const anchorObservationsFileName = `${FIXED_ANCHOR_DATE}-observations.jsonl`;
      const anchorObservationsA = fs.readFileSync(
        path.join(resolvedA.tPaths.observationsDir, anchorObservationsFileName), 'utf8');
      const anchorObservationsB = fs.readFileSync(
        path.join(resolvedB.tPaths.observationsDir, anchorObservationsFileName), 'utf8');
      expect(anchorObservationsB).toContain('Session B only: replaced the substrate after a routine deep clean.');
      expect(anchorObservationsA).not.toContain('Session B only');
      expect(anchorObservationsA).toContain('Evening check: mist reservoir topped off and water dish refreshed.');

      const provenanceA = JSON.parse(fs.readFileSync(demoWorkspacePaths(rootA).provenanceFile, 'utf8'));
      const provenanceB = JSON.parse(fs.readFileSync(demoWorkspacePaths(rootB).provenanceFile, 'utf8'));
      expect(provenanceA.ai_rejection_case).toBeUndefined();
      expect(provenanceB.ai_rejection_case).toBeUndefined();
    });

    test('resetting one session workspace never touches the other session workspace', async () => {
      const scenarioA1 = buildFixedScenario({ profile: 'showcase' });
      const scenarioB = buildFixedScenario({ profile: 'showcase' });
      const rootA = await provisionSessionWorkspace({ demoNotesDir, notesDir, sessionId: 'session-a', scenario: scenarioA1 });
      const rootB = await provisionSessionWorkspace({ demoNotesDir, notesDir, sessionId: 'session-b', scenario: scenarioB });

      const provenanceFileB = demoWorkspacePaths(rootB).provenanceFile;
      const beforeResetB = fs.readdirSync(rootB).sort();
      const beforeResetBBytes = fs.readFileSync(provenanceFileB, 'utf8');

      // Reset session A only (a second real provision into the same root -- the exact operation
      // the live `/api/demo/reset` route performs, per `lib/services/demo.js`'s `resetDemo()`,
      // which itself just calls `provisionDemo()` again).
      const scenarioA2 = buildFixedScenario({ profile: 'mutated', overrides: { mutationNote: 'Post-reset keeper note.' } });
      await provisionSessionWorkspace({ demoNotesDir, notesDir, sessionId: 'session-a', scenario: scenarioA2 });

      const afterResetB = fs.readdirSync(rootB).sort();
      const afterResetBBytes = fs.readFileSync(provenanceFileB, 'utf8');
      expect(afterResetB).toEqual(beforeResetB);
      expect(afterResetBBytes).toEqual(beforeResetBBytes);
    });
  });
});
