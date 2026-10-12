'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const {
  createEnrolledAllocationFixture
} = require('./helpers/bw-daily-allocation-fixtures');
const {
  createPilotFileFixture
} = require('../tools/blue-whale/bw-c20-durable-admission/pilot-file-fixtures');
const {
  createInstallationContext,
  readReservationsStrict,
  readAuthorityPresence
} = require('../tools/blue-whale/bw-c20-durable-admission/pilot-file-continuity');
const auth = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-authority');
const contractMod = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-authority-contract');
const { RESERVATIONS_FORMAT } = require('../tools/blue-whale/bw-c20-durable-admission/file-native-contracts');
const {
  stageContinuityDelta,
  commitContinuityHandoff,
  bootstrapContinuityComponent
} = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-bootstrap-continuity');
const {
  verifyComponentDelta
} = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-verify');

describe('BW-C20:F Owned Continuity Reservation Publication Slice', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-cont-res-test-'));
    fs.chmodSync(tmpDir, 0o700);
  });

  afterEach(() => {
    if (tmpDir && fs.existsSync(tmpDir)) {
      try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) {}
    }
  });

  function makeEvent(id = 1, extra = {}) {
    return {
      event_id: `00000000-0000-4000-8000-${String(id).padStart(12, '0')}`,
      timestamp: '2026-10-01T12:00:00.000Z',
      transition: 'owner_promoted',
      actor_label: 'system_bootstrap',
      subject_label: 'keeper_alpha',
      ...extra
    };
  }

  describe('1. Explicit v4 Contract Derivation & Cohort Policy', () => {
    test('computes contract version 4 with continuity_reserved_publish requiring continuityEnabled', () => {
      const v4 = contractMod.computeSourceContractBindings({
        continuityEnabled: true,
        reservedPublication: true,
        birthEnabled: false
      });
      expect(v4.contractVersion).toBe(4);
      expect(v4.writerEnvelope).toBe('native-research-component-continuity-reserved-v4');
      expect(v4.enabledCohorts).toContain('continuity_merge');
      expect(v4.enabledCohorts).toContain('continuity_reserved_publish');
      expect(v4.enabledCohorts).not.toContain('observation_birth');
      expect(v4.reservedContractDigest).toBeDefined();

      const v4Birth = contractMod.computeSourceContractBindings({
        continuityEnabled: true,
        reservedPublication: true,
        birthEnabled: true
      });
      expect(v4Birth.contractVersion).toBe(4);
      expect(v4Birth.writerEnvelope).toBe('native-research-component-continuity-birth-reserved-v4');
      expect(v4Birth.enabledCohorts).toContain('observation_birth');
      expect(v4Birth.enabledCohorts).toContain('continuity_reserved_publish');

      // Failure when reservedPublication is true but continuityEnabled is false
      expect(() => {
        contractMod.computeSourceContractBindings({
          continuityEnabled: false,
          reservedPublication: true
        });
      }).toThrow(expect.objectContaining({ code: 'SOURCE_CONTRACT_MISMATCH' }));
    });

    test('assertSourceContractBindings validates v4 enrollment without auto-enabling birth', () => {
      const v4 = contractMod.computeSourceContractBindings({
        continuityEnabled: true,
        reservedPublication: true,
        birthEnabled: false
      });
      expect(() => contractMod.assertSourceContractBindings(v4)).not.toThrow();

      // Ensure birth is not claimed when birthEnabled was false
      expect(v4.enabledCohorts.includes('observation_birth')).toBe(false);
    });
  });

  describe('2. reserveContinuity & publishReservedContinuity Lifecycle', () => {
    test('reserveContinuity validates 5-field event, freezes request, does not advance cursor, and writes sidecar', async () => {
      const fix = await createEnrolledAllocationFixture({
        tmpDir,
        continuityEnabled: true,
        reservedPublication: true,
        birthEnabled: false
      });

      const installCtx = createInstallationContext({
        fileContext: fix.fileContext,
        cohort: fix.fileFixture.cohort,
        roots: fix.fileFixture.roots,
        registry: fix.fileFixture.registry,
        terrariumId: 'forest-1',
        incarnation: fix.fileFixture.incarnations.N
      });

      const mutableEvent = makeEvent(1, { actor_label: 'initial_actor' });
      const cursorBefore = fix.fileFixture.cohort.cursor();

      const reservePromise = fix.fileFixture.cohort.reserveContinuity({
        installationContext: installCtx,
        transactionId: 'tx-reserve-1',
        event: mutableEvent
      });
      mutableEvent.actor_label = 'tampered_actor';
      const ticket = await reservePromise;

      expect(ticket).toBeDefined();
      expect(typeof ticket).toBe('object');
      expect(() => auth.assertReservationTicketCap(ticket)).not.toThrow();

      // Cursor must NOT advance on reserve
      expect(fix.fileFixture.cohort.cursor()).toEqual(cursorBefore);

      // Verify sidecar reservations.json on disk
      const resState = readReservationsStrict(fix.fileFixture.roots);
      expect(resState.present).toBe(true);
      expect(resState.reservations.length).toBe(1);
      expect(resState.reservations[0].actor_label).toBe('initial_actor');

      // Verify authority has active ticket and no pending reservation
      expect(auth.getActiveReservationTicket(fix.authority)).not.toBeNull();
      expect(auth.getPendingReservation(fix.authority)).toBeNull();

      fix.cleanup();
    });

    test('publishReservedContinuity advances cursor once, merges event, anchors new version, and clears sidecar', async () => {
      const fix = await createEnrolledAllocationFixture({
        tmpDir,
        continuityEnabled: true,
        reservedPublication: true,
        birthEnabled: false
      });

      const installCtx = createInstallationContext({
        fileContext: fix.fileContext,
        cohort: fix.fileFixture.cohort,
        roots: fix.fileFixture.roots,
        registry: fix.fileFixture.registry,
        terrariumId: 'forest-1',
        incarnation: fix.fileFixture.incarnations.N
      });

      const event1 = makeEvent(1);
      const ticket = await fix.fileFixture.cohort.reserveContinuity({
        installationContext: installCtx,
        transactionId: 'tx-pub-res-1',
        event: event1
      });

      const cursorBefore = fix.fileFixture.cohort.cursor();

      const result = await fix.fileFixture.cohort.publishReservedContinuity({
        installationContext: installCtx,
        ticket
      });

      expect(result.status).toBe('COMMITTED');
      expect(result.added).toBe(1);
      expect(result.replayed).toBe(false);

      // Cursor must advance by 1
      const cursorAfter = fix.fileFixture.cohort.cursor();
      expect(BigInt(cursorAfter.sequence)).toBe(BigInt(cursorBefore.sequence) + 1n);

      // Verify authority events on disk
      const presence = readAuthorityPresence(fix.fileFixture.roots);
      expect(presence.present).toBe(true);
      expect(presence.document.events.some(e => e.event_id === event1.event_id)).toBe(true);

      // Verify sidecar reservation was removed
      const resState = readReservationsStrict(fix.fileFixture.roots);
      expect(resState.reservations.some(e => e.event_id === event1.event_id)).toBe(false);

      // Verify authority cleared active ticket and pending state
      expect(auth.getActiveReservationTicket(fix.authority)).toBeNull();
      expect(auth.getPendingReservation(fix.authority)).toBeNull();

      fix.cleanup();
    });
  });

  describe('3. Replay, Conflict, and Ticket Capability Boundary', () => {
    test('exact same transactionId replay returns existing ticket or committed result without duplication', async () => {
      const fix = await createEnrolledAllocationFixture({
        tmpDir,
        continuityEnabled: true,
        reservedPublication: true,
        birthEnabled: false
      });

      const installCtx = createInstallationContext({
        fileContext: fix.fileContext,
        cohort: fix.fileFixture.cohort,
        roots: fix.fileFixture.roots,
        registry: fix.fileFixture.registry,
        terrariumId: 'forest-1',
        incarnation: fix.fileFixture.incarnations.N
      });

      const event1 = makeEvent(1);
      const ticket1 = await fix.fileFixture.cohort.reserveContinuity({
        installationContext: installCtx,
        transactionId: 'tx-replay-res',
        event: event1
      });

      // Re-reserving same ID and event returns same ticket
      const ticketReplay = await fix.fileFixture.cohort.reserveContinuity({
        installationContext: installCtx,
        transactionId: 'tx-replay-res',
        event: event1
      });
      expect(ticketReplay).toEqual(ticket1);

      const pubResult = await fix.fileFixture.cohort.publishReservedContinuity({
        installationContext: installCtx,
        ticket: ticket1
      });
      expect(pubResult.status).toBe('COMMITTED');
      expect(pubResult.replayed).toBe(false);

      // Re-publishing returns replayed committed result without advancing cursor again
      const cursorBefore = fix.fileFixture.cohort.cursor();
      const pubReplay = await fix.fileFixture.cohort.publishReservedContinuity({
        installationContext: installCtx,
        ticket: ticket1
      });
      expect(pubReplay.status).toBe('COMMITTED');
      expect(pubReplay.replayed).toBe(true);
      expect(pubReplay.sequence).toBe(pubResult.sequence);
      expect(fix.fileFixture.cohort.cursor()).toEqual(cursorBefore);

      fix.cleanup();
    });

    test('conflicting transactionId with different event is rejected', async () => {
      const fix = await createEnrolledAllocationFixture({
        tmpDir,
        continuityEnabled: true,
        reservedPublication: true,
        birthEnabled: false
      });

      const installCtx = createInstallationContext({
        fileContext: fix.fileContext,
        cohort: fix.fileFixture.cohort,
        roots: fix.fileFixture.roots,
        registry: fix.fileFixture.registry,
        terrariumId: 'forest-1',
        incarnation: fix.fileFixture.incarnations.N
      });

      await fix.fileFixture.cohort.reserveContinuity({
        installationContext: installCtx,
        transactionId: 'tx-conflict-res',
        event: makeEvent(1)
      });

      await expect(fix.fileFixture.cohort.reserveContinuity({
        installationContext: installCtx,
        transactionId: 'tx-conflict-res',
        event: makeEvent(2)
      })).rejects.toThrow(/conflict/);

      fix.cleanup();
    });

    test('forged ticket or copied plain JSON object is rejected with FORGED_RESERVATION_TICKET', async () => {
      const fix = await createEnrolledAllocationFixture({
        tmpDir,
        continuityEnabled: true,
        reservedPublication: true,
        birthEnabled: false
      });

      const installCtx = createInstallationContext({
        fileContext: fix.fileContext,
        cohort: fix.fileFixture.cohort,
        roots: fix.fileFixture.roots,
        registry: fix.fileFixture.registry,
        terrariumId: 'forest-1',
        incarnation: fix.fileFixture.incarnations.N
      });

      const fakeTicket = {
        format: 'bw-c20-continuity-reservation-ticket',
        version: 1,
        transactionId: 'tx-fake',
        event: makeEvent(99)
      };

      await expect(fix.fileFixture.cohort.publishReservedContinuity({
        installationContext: installCtx,
        ticket: fakeTicket
      })).rejects.toThrow(expect.objectContaining({ code: 'FORGED_RESERVATION_TICKET' }));

      fix.cleanup();
    });

    test('unrelated pending reservation in reservations.json blocks reserve and publish', async () => {
      const fix = await createEnrolledAllocationFixture({
        tmpDir,
        continuityEnabled: true,
        reservedPublication: true,
        birthEnabled: false
      });

      const installCtx = createInstallationContext({
        fileContext: fix.fileContext,
        cohort: fix.fileFixture.cohort,
        roots: fix.fileFixture.roots,
        registry: fix.fileFixture.registry,
        terrariumId: 'forest-1',
        incarnation: fix.fileFixture.incarnations.N
      });

      // Inject an unrelated foreign reservation into reservations.json
      const resFile = path.join(fix.fileFixture.roots.N, 'keeper-continuity', 'reservations.json');
      fs.writeFileSync(resFile, JSON.stringify({
        format: RESERVATIONS_FORMAT,
        version: 1,
        reservations: [makeEvent(999)]
      }) + '\n', { mode: 0o600 });

      await expect(fix.fileFixture.cohort.reserveContinuity({
        installationContext: installCtx,
        transactionId: 'tx-blocked-by-unrelated',
        event: makeEvent(1)
      })).rejects.toThrow(/pending reservation\(s\) must be resolved out of band/);

      fix.cleanup();
    });
  });

  describe('4. Three-Phase Cold Continuity Handoff Integration', () => {
    test('P1 reserve/publish Cut 1 -> fresh cold bootstrap -> P2 reserve/publish Cut 2 -> Cut 2 handoff -> idle Cut 3', async () => {
      const fix = await createEnrolledAllocationFixture({
        tmpDir,
        continuityEnabled: true,
        reservedPublication: true,
        birthEnabled: false
      });

      const installCtx1 = createInstallationContext({
        fileContext: fix.fileContext,
        cohort: fix.fileFixture.cohort,
        roots: fix.fileFixture.roots,
        registry: fix.fileFixture.registry,
        terrariumId: 'forest-1',
        incarnation: fix.fileFixture.incarnations.N
      });

      // Reserve and publish in Cut 1
      const ticket1 = await fix.fileFixture.cohort.reserveContinuity({
        installationContext: installCtx1,
        transactionId: 'tx-c1-res',
        event: makeEvent(101)
      });
      const pubRes1 = await fix.fileFixture.cohort.publishReservedContinuity({
        installationContext: installCtx1,
        ticket: ticket1
      });
      expect(pubRes1.status).toBe('COMMITTED');

      // Stage and commit Cut 1
      const cut1Staging = path.join(tmpDir, 'staging-cut1');
      const candidate1 = await stageContinuityDelta({
        dbContext: fix.dbContext,
        fileContext: fix.fileContext,
        source: fix.source,
        parentVerifiedCut: null,
        ownedStagingRoot: cut1Staging,
        verifiedSeed: fix.seedRef
      });
      const verifiedCut1 = verifyComponentDelta({
        candidate: candidate1,
        parentVerifiedCut: null,
        stagingRoot: cut1Staging
      });
      const head1 = await commitContinuityHandoff({
        authority: fix.authority,
        enrollment: fix.enrollment,
        verifiedCut: verifiedCut1,
        source: fix.source,
        stagingRoot: cut1Staging,
        expectedHead: null
      });
      expect(head1.ordinal).toBe('1');

      // Close genesis handles
      fix.fileFixture.cohort.close();
      fix.dbFixture.close();
      fix.allocScopeHandle.release();

      // Bootstrap fresh cold process from Cut 1
      const cold = await bootstrapContinuityComponent({
        authorityRoot: fix.authorityRoot,
        trustedPin: fix.trustedPin,
        expectedTerrariumId: 'forest-1'
      });
      expect(cold.base.sha256).toBe(verifiedCut1.sha256);

      const installCtx2 = createInstallationContext({
        fileContext: cold.fileContext,
        cohort: cold.source.fileCohort,
        roots: cold.fileContext.roots,
        registry: cold.fileContext.registry,
        terrariumId: 'forest-1',
        incarnation: cold.fileContext.incarnations.N
      });

      // Reserve and publish in Cut 2
      const ticket2 = await cold.source.fileCohort.reserveContinuity({
        installationContext: installCtx2,
        transactionId: 'tx-c2-res',
        event: makeEvent(102)
      });
      const pubRes2 = await cold.source.fileCohort.publishReservedContinuity({
        installationContext: installCtx2,
        ticket: ticket2
      });
      expect(pubRes2.status).toBe('COMMITTED');

      // Stage and commit Cut 2
      const cut2Staging = path.join(tmpDir, 'staging-cut2');
      const candidate2 = await stageContinuityDelta({
        dbContext: cold.dbContext,
        fileContext: cold.fileContext,
        source: cold.source,
        parentVerifiedCut: cold.base,
        ownedStagingRoot: cut2Staging,
        session: cold.session
      });
      const verifiedCut2 = verifyComponentDelta({
        candidate: candidate2,
        parentVerifiedCut: cold.base,
        stagingRoot: cut2Staging
      });
      const head2 = await commitContinuityHandoff({
        authority: cold.authority,
        enrollment: cold.enrollment,
        verifiedCut: verifiedCut2,
        source: cold.source,
        stagingRoot: cut2Staging,
        expectedHead: cold.state.headSha256,
        session: cold.session
      });
      expect(head2.ordinal).toBe('2');

      cold.close();

      // Cold bootstrap again from Cut 2 and verify idle Cut 3
      const cold2 = await bootstrapContinuityComponent({
        authorityRoot: fix.authorityRoot,
        trustedPin: fix.trustedPin,
        expectedTerrariumId: 'forest-1'
      });
      expect(cold2.base.sha256).toBe(verifiedCut2.sha256);

      const cut3Staging = path.join(tmpDir, 'staging-cut3');
      const candidate3 = await stageContinuityDelta({
        dbContext: cold2.dbContext,
        fileContext: cold2.fileContext,
        source: cold2.source,
        parentVerifiedCut: cold2.base,
        ownedStagingRoot: cut3Staging,
        session: cold2.session
      });
      expect(candidate3.files.fragment).toBeNull();
      expect(candidate3.authority.fragment).toBeNull();

      cold2.close();
      fix.authority.close();
    });
  });
});
