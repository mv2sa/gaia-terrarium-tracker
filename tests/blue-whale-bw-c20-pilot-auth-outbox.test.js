'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');

const contractMod = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-authority-contract');
const { readAuthorityPresence } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-file-continuity');
const { ABSENT_AUTH_DB_BRANCH } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-auth-factory');
const { assertDisjointAuthPaths } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-auth-custody');
const {
  stageContinuityDelta,
  commitContinuityHandoff,
  bootstrapContinuityComponent
} = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-bootstrap-continuity');
const { verifyComponentDelta } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-verify');
const { readAuthenticatedProof } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-authority');
const { validateAuthSourceBinding } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-auth-source-binding');
const { loadState } = require('../lib/local-auth-store');
const {
  createPilotAuthFixture,
  fileIdentity,
  readAuthorityMeta,
  readSignedEnrollmentPayload,
  scanStagedCandidate
} = require('./helpers/bw-auth-live-fixture');

const TERRARIUM_ID = 'forest-1';
const RESERVATIONS_PATH = roots => path.join(roots.N, 'keeper-continuity', 'reservations.json');

function ownerA(id) {
  return { id: id || '00000000-0000-4000-8000-000000000001', username: 'ownerA', password: 'password12345', role: 'owner' };
}
function ownerB(id) {
  return { id: id || '00000000-0000-4000-8000-000000000002', username: 'ownerB', password: 'password67890', role: 'owner' };
}

describe('BW-C20:F v6 Native Auth Continuity Outbox Lifecycle', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-auth-outbox-test-'));
    fs.chmodSync(tmpDir, 0o700);
  });

  afterEach(() => {
    if (tmpDir && fs.existsSync(tmpDir)) {
      try {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      } catch (_) {}
    }
  });

  describe('1. Explicit v6 Contract Derivation & Signed Cohort Policy', () => {
    test('computes contract version 6 with auth_outbox cohort and requires continuity+reserved publication', () => {
      const v6 = contractMod.computeSourceContractBindings({
        authOutboxEnabled: true,
        continuityEnabled: true,
        reservedPublication: true,
        birthEnabled: false
      });

      expect(v6.contractVersion).toBe(6);
      expect(v6.writerEnvelope).toBe('native-research-component-continuity-auth-outbox-v6');
      expect(v6.enabledCohorts).toContain('continuity_merge');
      expect(v6.enabledCohorts).toContain('continuity_reserved_publish');
      expect(v6.enabledCohorts).toContain('auth_outbox');
      expect(v6.enabledCohorts).not.toContain('observation_birth');
      expect(v6.authContractDigest).toBeDefined();

      // Compute policy only here: the mandatory signed auth-source custody is enforced against the
      // REAL signed enrollment (see the C1 authenticated proof in section 4). A plain compute
      // result carries no signed initial allocation and therefore must NOT satisfy the contract.
      expect(() => contractMod.assertSourceContractBindings(v6))
        .toThrow(expect.objectContaining({ code: 'SOURCE_CONTRACT_MISMATCH' }));

      // Refuses authOutboxEnabled without continuityEnabled
      expect(() => {
        contractMod.computeSourceContractBindings({
          authOutboxEnabled: true,
          continuityEnabled: false,
          reservedPublication: true
        });
      }).toThrow(expect.objectContaining({ code: 'SOURCE_CONTRACT_MISMATCH' }));

      // Refuses authOutboxEnabled without reservedPublication
      expect(() => {
        contractMod.computeSourceContractBindings({
          authOutboxEnabled: true,
          continuityEnabled: true,
          reservedPublication: false
        });
      }).toThrow(expect.objectContaining({ code: 'SOURCE_CONTRACT_MISMATCH' }));
    });

    test('named obligation: promotion embedded outbox remains future unqualified', () => {
      const v6 = contractMod.computeSourceContractBindings({
        authOutboxEnabled: true,
        continuityEnabled: true,
        reservedPublication: true
      });
      // The cohort includes auth_outbox (demotion / remove_access), NOT promotion_outbox
      expect(v6.enabledCohorts).not.toContain('promotion_outbox');
      expect(v6.enabledCohorts).not.toContain('embedded_promotion');
    });
  });

  describe('2. Topology & Boundary Guarantees', () => {
    test('rejects non-disjoint auth paths within roots N, T, R or staging', () => {
      const roots = {
        N: path.join(tmpDir, 'files', 'N'),
        T: path.join(tmpDir, 'files', 'T'),
        R: path.join(tmpDir, 'files', 'R')
      };
      const stagingRoot = path.join(tmpDir, 'staging');

      // Valid disjoint path outside N/T/R/staging
      const disjointPath = path.join(tmpDir, 'private-auth', 'local-auth.json');
      expect(() => assertDisjointAuthPaths(disjointPath, roots, stagingRoot)).not.toThrow();

      // Inside N
      expect(() => assertDisjointAuthPaths(path.join(roots.N, 'local-auth.json'), roots, stagingRoot))
        .toThrow(expect.objectContaining({ code: 'SOURCE_TOPOLOGY_VIOLATION' }));

      // Inside staging
      expect(() => assertDisjointAuthPaths(path.join(stagingRoot, 'local-auth.json'), roots, stagingRoot))
        .toThrow(expect.objectContaining({ code: 'SOURCE_TOPOLOGY_VIOLATION' }));
    });
  });

  describe('3. Native Authentication & Edge Refusal Matrix', () => {
    test('actor authentication failure rejects before issuing grant or mutating coordinator', async () => {
      const a = ownerA();
      const b = ownerB();
      const fix = await createPilotAuthFixture({
        tmpDir,
        subName: 'authfail',
        terrariumId: TERRARIUM_ID,
        users: [a, b],
        sessionId: 'session-owner-1',
        sessionUserId: a.id
      });
      const authService = fix.createAuthService();
      try {
        await authService.ready();
        expect(authService.humanAuthAvailable()).toBe(true);

        const before = fileIdentity(fix.authFilePath);

        // 1. Bad password refuses before coordinator
        const badPwRes = await authService.demoteOwner({
          actorPassword: 'wrong-password',
          actorUserId: a.id,
          authorityRevision: 1,
          sessionId: 'session-owner-1',
          targetUserId: b.id
        });
        expect(badPwRes.status).toBe(401);
        expect(badPwRes.code).toBe('AUTHENTICATION_FAILED');

        // State is unmodified
        expect(loadState(fix.authFilePath).authorityRevision).toBe(1);
        expect(loadState(fix.authFilePath).operations).toEqual([]);

        // 2. Invalid / expired session refuses before coordinator
        const badSessionRes = await authService.demoteOwner({
          actorPassword: a.password,
          actorUserId: a.id,
          authorityRevision: 1,
          sessionId: 'nonexistent-session',
          targetUserId: b.id
        });
        expect(badSessionRes.status).toBe(403);
        expect(badSessionRes.code).toBe('SESSION_INVALID');

        // Both refusals leave the native auth source byte-for-byte unchanged.
        expect(fileIdentity(fix.authFilePath)).toEqual(before);

        // 3. Changed same-ID request fingerprint conflict refuses before native coordinator.
        const opId = '00000000-0000-4000-8000-000000000099';
        // First genuine request under opId completes natively (records its request fingerprint).
        const first = await authService.demoteOwner({
          actorPassword: a.password,
          actorUserId: a.id,
          authorityRevision: 1,
          operationId: opId,
          sessionId: 'session-owner-1',
          targetUserId: b.id
        });
        expect(first.status).toBe(200);
        expect(first.phase).toBe('complete');
        const afterFirst = fileIdentity(fix.authFilePath);

        // The SAME operation ID with a changed request fingerprint must refuse before dispatch.
        await expect(authService.demoteOwner({
          actorLabel: 'Changed Actor',
          actorPassword: a.password,
          actorUserId: a.id,
          authorityRevision: 1,
          operationId: opId,
          sessionId: 'session-owner-1',
          targetUserId: b.id
        })).rejects.toMatchObject({ code: 'AUTH_REQUEST_CONFLICT' });
        // The conflict has no native effects.
        expect(fileIdentity(fix.authFilePath)).toEqual(afterFirst);

        // Exact replay (same fingerprint) returns the protected completion with no new source writes.
        const replay = await authService.demoteOwner({
          actorPassword: a.password,
          actorUserId: a.id,
          authorityRevision: 1,
          operationId: opId,
          sessionId: 'session-owner-1',
          targetUserId: b.id
        });
        expect(replay.status).toBe(200);
        expect(replay.phase).toBe('complete');
        expect(fileIdentity(fix.authFilePath)).toEqual(afterFirst);

        // Verify factory exposes ONLY named capabilities, NO callbacks or raw tickets
        expect(authService.ticket).toBeUndefined();
        expect(authService.rawTicket).toBeUndefined();
        expect(authService.publishContinuity).toBeUndefined();
        expect(authService.reserveContinuity).toBeUndefined();
        expect(authService.CLEANUP_BRANCH).toBe(ABSENT_AUTH_DB_BRANCH);
      } finally {
        try { await authService.close(); } finally { fix.cleanup(); }
      }
    });

    test('refuses final Owner demotion, settles native audit and preserves single-owner state without reservation', async () => {
      const sole = ownerA();
      const fix = await createPilotAuthFixture({
        tmpDir,
        subName: 'singleowner',
        terrariumId: TERRARIUM_ID,
        users: [sole],
        sessionId: 'session-sole',
        sessionUserId: sole.id
      });
      const authService = fix.createAuthService();
      try {
        await authService.ready();

        const result = await authService.demoteOwner({
          actorPassword: sole.password,
          actorUserId: sole.id,
          authorityRevision: 1,
          sessionId: 'session-sole',
          targetUserId: sole.id
        });

        expect(result.status).toBe(403);
        expect(result.code).toBe('FINAL_OWNER_REQUIRED');

        const after = loadState(fix.authFilePath);
        expect(after.users[0].role).toBe('owner');
        expect(after.continuityOutbox).toHaveLength(0);

        // Native denial is recorded and its audit is settled (not merely an owner role).
        const op = after.operations.find(item => item.phase === 'denied');
        expect(op).toBeDefined();
        expect(op.audit_published_event_ids.slice().sort()).toEqual(op.audit_events.map(event => event.eventId).sort());

        // Protected pending cleared; a denied completion is recorded for the operation.
        const meta = readAuthorityMeta(fix.authorityRoot, ['auth-outbox-pending-v1', 'auth-outbox-completions-v1']);
        expect(meta['auth-outbox-pending-v1']).toBeNull();
        const completions = JSON.parse(meta['auth-outbox-completions-v1']);
        expect(completions.some(item => item.denied === true)).toBe(true);

        // No source-continuity reservation was retained (the denial never reserves).
        const reservationsFile = RESERVATIONS_PATH(fix.fileFixture.roots);
        const sidecar = fs.existsSync(reservationsFile)
          ? JSON.parse(fs.readFileSync(reservationsFile, 'utf8'))
          : { reservations: [] };
        expect(sidecar.reservations).toEqual([]);

        // The signed auth source binding still validates against the current source.
        const payload = readSignedEnrollmentPayload(fix.authorityRoot, TERRARIUM_ID);
        expect(payload.authSource).toBeDefined();
        expect(() => validateAuthSourceBinding(payload.authSource)).not.toThrow();
      } finally {
        try { await authService.close(); } finally { fix.cleanup(); }
      }
    });
  });

  describe('4. Genuine P1 Genesis Lifecycle & Canary Scan', () => {
    test('P1 executes genuine Owner demotion, reserves & publishes continuity, drains outbox, settles C1 with zero canaries', async () => {
      const ownerCanaryPassword = 'canary-password-secret-12345';
      const ownerCanarySession = 'canary-session-token-998877';
      const alice = { id: '00000000-0000-4000-8000-000000000001', username: 'alice', password: ownerCanaryPassword, role: 'owner' };
      const bob = { id: '00000000-0000-4000-8000-000000000002', username: 'bob', password: 'otherpass12345', role: 'owner' };

      const fix = await createPilotAuthFixture({
        tmpDir,
        subName: 'p1',
        terrariumId: TERRARIUM_ID,
        users: [alice, bob],
        sessionId: ownerCanarySession,
        sessionUserId: alice.id
      });
      const authService = fix.createAuthService();
      const cut1Staging = path.join(tmpDir, 'staging-cut1');
      let candidate1;
      let verifiedCut1;
      let cold = null;

      try {
        await authService.ready();

        const result = await authService.demoteOwner({
          actorLabel: 'Alice (Owner)',
          actorPassword: ownerCanaryPassword,
          actorUserId: alice.id,
          authorityRevision: 1,
          operationId: '00000000-0000-4000-8000-000000000088',
          sessionId: ownerCanarySession,
          subjectLabel: 'Bob (Demoted)',
          targetUserId: bob.id
        });

        expect(result.status).toBe(200);
        expect(result.phase).toBe('complete');

        // Verify native store: target demoted, outbox drained
        const afterState = loadState(fix.authFilePath);
        expect(afterState.users.find(u => u.id === bob.id).role).toBe('keeper');
        expect(afterState.continuityOutbox).toHaveLength(0);

        // Verify continuity events on disk has the published event
        const presence = readAuthorityPresence(fix.fileFixture.roots);
        expect(presence.present).toBe(true);
        expect(presence.document.events.some(e => e.subject_label === 'Bob (Demoted)')).toBe(true);

        await authService.close();

        // Settle C1
        candidate1 = await stageContinuityDelta({
          dbContext: fix.dbContext,
          fileContext: fix.fileContext,
          ownedStagingRoot: cut1Staging,
          parentVerifiedCut: null,
          source: fix.source,
          verifiedSeed: fix.seedRef
        });
        verifiedCut1 = verifyComponentDelta({
          candidate: candidate1,
          parentVerifiedCut: null,
          stagingRoot: cut1Staging
        });
        const head1 = await commitContinuityHandoff({
          authority: fix.authority,
          enrollment: fix.enrollment,
          expectedHead: null,
          source: fix.source,
          stagingRoot: cut1Staging,
          verifiedCut: verifiedCut1
        });
        expect(head1.ordinal).toBe('1');

        // Genuine signed enrollment proof from the actual authority (mandatory v6 source contract).
        const proof = readAuthenticatedProof({ authority: fix.authority, expectedTerrariumId: TERRARIUM_ID });
        expect(() => contractMod.assertSourceContractBindings(proof.signedEnrollment.payload)).not.toThrow();
        expect(proof.signedEnrollment.payload.authSource).toBeDefined();
        expect(proof.signedEnrollment.payload.authSource.initialAllocation).toBeDefined();

        // Privacy scan: read EVERY declared new_object from the REAL staging path, verify its bytes,
        // then scan both the raw buffer and the parsed JSON (nested/base64 payloads decoded).
        const canaries = [
          ownerCanaryPassword,
          ownerCanarySession,
          alice.id,
          bob.id,
          fix.nativeState.users[0].password.hash,
          fix.nativeState.users[1].password.hash
        ];
        const scanned = scanStagedCandidate({ stagingRoot: cut1Staging, candidate: candidate1, canaries });
        expect(scanned).toBe(candidate1.new_objects.length);

        // Release the native fixtures, then cold bootstrap from C1.
        fix.releaseNative();
        cold = await bootstrapContinuityComponent({
          authorityRoot: fix.authorityRoot,
          expectedTerrariumId: TERRARIUM_ID,
          trustedPin: fix.trustedPin
        });
        expect(cold.base.sha256).toBe(verifiedCut1.sha256);
      } finally {
        try { await authService.close(); } catch (_) { /* already closed */ }
        if (cold) { try { cold.close(); } catch (_) { /* best effort */ } }
        fix.cleanup();
      }
    });
  });

  describe('5. Public Native Transition Matrix (demoteOwner / removeOwnerAccess, incl. self variants)', () => {
    const A = { id: '00000000-0000-4000-8000-0000000000c1', username: 'matrixA', password: 'matrix-pass-aaaa-1', role: 'owner' };
    const B = { id: '00000000-0000-4000-8000-0000000000c2', username: 'matrixB', password: 'matrix-pass-bbbb-2', role: 'owner' };

    const CASES = [
      { name: 'owner_demoted', call: 'demoteOwner', self: false },
      { name: 'owner_access_removed', call: 'removeOwnerAccess', self: false },
      { name: 'self_owner_demoted', call: 'demoteOwner', self: true },
      { name: 'self_owner_access_removed', call: 'removeOwnerAccess', self: true }
    ];

    test.each(CASES)('$name completes natively with the exact continuity transition', async ({ name, call, self }) => {
      const a = { ...A };
      const b = { ...B };
      const sessionId = `session-${name}`;
      const fix = await createPilotAuthFixture({
        tmpDir,
        subName: `matrix-${name}`,
        terrariumId: TERRARIUM_ID,
        users: [a, b],
        sessionId,
        sessionUserId: a.id
      });
      const authService = fix.createAuthService();
      try {
        await authService.ready();
        const target = self ? a : b;
        const result = await authService[call]({
          actorLabel: 'Matrix Actor',
          actorPassword: a.password,
          actorUserId: a.id,
          authorityRevision: 1,
          sessionId,
          subjectLabel: self ? 'Matrix Actor' : 'Matrix Subject',
          targetUserId: target.id
        });

        expect(result.status).toBe(200);
        expect(result.phase).toBe('complete');

        const after = loadState(fix.authFilePath);
        const action = call === 'demoteOwner' ? 'demote_owner' : 'remove_owner_access';
        const op = after.operations.find(item => item.action === action);
        expect(op).toBeDefined();
        expect(op.phase).toBe('complete');
        expect(op.continuity_event.transition).toBe(name);
        expect(after.continuityOutbox).toHaveLength(0);
        expect(after.users.find(u => u.id === target.id).role).toBe('keeper');
      } finally {
        try { await authService.close(); } finally { fix.cleanup(); }
      }
    });
  });
});
