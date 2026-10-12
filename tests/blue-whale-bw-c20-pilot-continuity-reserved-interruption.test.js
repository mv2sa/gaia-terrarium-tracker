'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const {
  createPostC1FaultFixture
} = require('./helpers/bw-daily-allocation-fixtures');
const {
  createInstallationContext,
  readReservationsStrict,
  readAuthorityPresence
} = require('../tools/blue-whale/bw-c20-durable-admission/pilot-file-continuity');
const auth = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-authority');
const {
  stageContinuityDelta,
  captureContinuitySeed,
  commitContinuityHandoff,
  bootstrapContinuityComponent
} = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-bootstrap-continuity');
const {
  listPreparedIntents
} = require('../tools/blue-whale/bw-c20-durable-admission/pilot-file-journal');

describe('BW-C20:F Continuity Reserved Publication Interruption & Fault Boundaries', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-cont-res-fault-'));
    fs.chmodSync(tmpDir, 0o700);
  });

  afterEach(() => {
    if (tmpDir && fs.existsSync(tmpDir)) {
      try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) {}
    }
  });

  function makeEvent(id = 1) {
    return {
      event_id: `00000000-0000-4000-8000-${String(id).padStart(12, '0')}`,
      timestamp: '2026-10-01T12:00:00.000Z',
      transition: 'owner_promoted',
      actor_label: 'system_bootstrap',
      subject_label: 'keeper_fault'
    };
  }

  describe('1. Canonical Reservation & Publication Fault Stages Table', () => {
    const faultStages = [
      { stage: 'reserveprepare', isReserveFault: true },
      { stage: 'source-reserve-beforecheckpoint', isReserveFault: true },
      { stage: 'publishprepare', isReserveFault: false },
      { stage: 'nativeafter_continuity_authority_write', isReserveFault: false },
      { stage: 'reservationclear', isReserveFault: false },
      { stage: 'anchor', isReserveFault: false },
      { stage: 'publicpub', isReserveFault: false },
      { stage: 'checkpoint', isReserveFault: false },
      { stage: 'pendingclear', isReserveFault: false }
    ];

    test.each(faultStages)(
      'fault stage "$stage" retains authority PENDING and blocks stage/capture/handoff/coldboot without artifacts',
      async ({ stage, isReserveFault }) => {
        let armedFault = stage;
        const post = await createPostC1FaultFixture({
          tmpDir,
          subName: `fault-${stage}`,
          continuityEnabled: true,
          reservedPublication: true,
          birthEnabled: false,
          getArmedFault: () => armedFault
        });

        const installCtx = createInstallationContext({
          fileContext: post.fix.fileContext,
          cohort: post.fix.fileFixture.cohort,
          roots: post.fix.fileFixture.roots,
          registry: post.fix.fileFixture.registry,
          terrariumId: 'forest-1',
          incarnation: post.fix.fileFixture.incarnations.N
        });

        const event = makeEvent(201);
        const txId = `tx-fault-${stage}`;

        try {
          if (isReserveFault) {
            await expect(post.fix.fileFixture.cohort.reserveContinuity({
              installationContext: installCtx,
              transactionId: txId,
              event
            })).rejects.toThrow(new RegExp(`INJECTED_FAULT_${stage}`));
          } else {
            // Unarm fault while reserving so ticket is issued cleanly
            armedFault = null;
            const ticket = await post.fix.fileFixture.cohort.reserveContinuity({
              installationContext: installCtx,
              transactionId: txId,
              event
            });
            // Re-arm fault for publish
            armedFault = stage;
            await expect(post.fix.fileFixture.cohort.publishReservedContinuity({
              installationContext: installCtx,
              ticket
            })).rejects.toThrow(new RegExp(`INJECTED_FAULT_${stage}`));
          }

          // Verify pending reservation is retained in authority
          const pending = auth.getPendingReservation(post.fix.authority);
          expect(pending).not.toBeNull();
          expect(pending.transactionId).toBe(txId);

          expect(() => auth.validateReservationCustody(post.fix.authority))
            .toThrow(expect.objectContaining({ code: 'PROTECTED_RESERVATION_PENDING' }));

          // Concrete state readback per fault stage
          const roots = post.fix.fileFixture.roots;
          const journalRoot = post.fix.fileFixture.journalRoot;
          const eventsFile = path.join(roots.N, 'keeper-continuity', 'events.json');
          const hasEventInEventsJson = fs.existsSync(eventsFile) &&
            JSON.parse(fs.readFileSync(eventsFile, 'utf8')).events.some(e => e.event_id === event.event_id);
          const sidecarState = readReservationsStrict(roots);
          const hasEventInSidecar = sidecarState.present &&
            sidecarState.reservations.some(r => r.event_id === event.event_id);
          const intents = listPreparedIntents(path.join(journalRoot, 'intents'));
          const hasIntent = intents.some(i => i.intent.transactionId === txId);
          const pubTipFile = path.join(journalRoot, 'publications', 'publication-tip.json');
          const checkpointFile = path.join(journalRoot, 'state', `N_${Buffer.from('keeper-continuity/events.json').toString('hex')}.json`);
          const cohortCursor = post.fix.fileFixture.cohort.cursor();
          const activeTicket = auth.getActiveReservationTicket(post.fix.authority);

          if (stage === 'reserveprepare') {
            expect(pending.phase).toBe('RESERVE_PREPARED');
            expect(activeTicket).toBeNull();
            expect(hasEventInSidecar).toBe(false);
            expect(hasEventInEventsJson).toBe(false);
            expect(cohortCursor.sequence).toBe('0');
            expect(hasIntent).toBe(false);
          } else if (stage === 'source-reserve-beforecheckpoint') {
            expect(pending.phase).toBe('RESERVE_PREPARED');
            expect(activeTicket).toBeNull();
            expect(hasEventInSidecar).toBe(true);
            expect(hasEventInEventsJson).toBe(false);
            expect(cohortCursor.sequence).toBe('0');
            expect(hasIntent).toBe(false);
          } else if (stage === 'publishprepare') {
            expect(pending.phase).toBe('PUBLISH_PREPARED');
            expect(activeTicket).not.toBeNull();
            expect(hasEventInSidecar).toBe(true);
            expect(hasEventInEventsJson).toBe(false);
            expect(hasIntent).toBe(true);
            expect(cohortCursor.sequence).toBe('0');
          } else if (stage === 'nativeafter_continuity_authority_write') {
            expect(pending.phase).toBe('PUBLISH_PREPARED');
            expect(activeTicket).not.toBeNull();
            expect(hasEventInSidecar).toBe(true);
            expect(hasEventInEventsJson).toBe(true);
            expect(hasIntent).toBe(true);
            expect(cohortCursor.sequence).toBe('0');
          } else if (stage === 'reservationclear') {
            expect(pending.phase).toBe('PUBLISH_PREPARED');
            expect(activeTicket).not.toBeNull();
            expect(hasEventInSidecar).toBe(false);
            expect(hasEventInEventsJson).toBe(true);
            expect(hasIntent).toBe(true);
            expect(cohortCursor.sequence).toBe('0');
          } else if (stage === 'anchor') {
            expect(pending.phase).toBe('NATIVE_VERIFIED');
            expect(activeTicket).not.toBeNull();
            expect(hasEventInSidecar).toBe(false);
            expect(hasEventInEventsJson).toBe(true);
            expect(cohortCursor.sequence).toBe('0');
          } else if (stage === 'publicpub') {
            expect(pending.phase).toBe('NATIVE_VERIFIED');
            expect(activeTicket).not.toBeNull();
            expect(hasEventInSidecar).toBe(false);
            expect(hasEventInEventsJson).toBe(true);
            expect(cohortCursor.sequence).toBe('1');
            expect(fs.existsSync(pubTipFile)).toBe(true);
            expect(fs.existsSync(checkpointFile)).toBe(false);
          } else if (stage === 'checkpoint') {
            expect(pending.phase).toBe('NATIVE_VERIFIED');
            expect(activeTicket).not.toBeNull();
            expect(hasEventInSidecar).toBe(false);
            expect(hasEventInEventsJson).toBe(true);
            expect(fs.existsSync(checkpointFile)).toBe(true);
            expect(hasIntent).toBe(true);
          } else if (stage === 'pendingclear') {
            expect(pending.phase).toBe('NATIVE_VERIFIED');
            expect(activeTicket).not.toBeNull();
            expect(hasEventInSidecar).toBe(false);
            expect(hasEventInEventsJson).toBe(true);
            expect(fs.existsSync(checkpointFile)).toBe(true);
            expect(hasIntent).toBe(false);
          }

          // 1. Stage refusal:
          const uncreatedStaging = path.join(tmpDir, `staging-refused-${stage}`);
          await expect(stageContinuityDelta({
            dbContext: post.fix.dbContext,
            fileContext: post.fix.fileContext,
            source: post.fix.source,
            parentVerifiedCut: post.verifiedCut1,
            ownedStagingRoot: uncreatedStaging,
            session: post.session1,
            authority: post.fix.authority
          })).rejects.toThrow(expect.objectContaining({ code: 'PROTECTED_RESERVATION_PENDING' }));
          expect(fs.existsSync(uncreatedStaging)).toBe(false);

          // 2. Capture seed refusal:
          const uncreatedSeed = path.join(tmpDir, `seed-refused-${stage}`);
          await expect(captureContinuitySeed({
            db: post.fix.dbFixture.db,
            dbContext: post.fix.dbContext,
            fileContext: post.fix.fileContext,
            source: post.fix.source,
            stagingRoot: uncreatedSeed,
            authority: post.fix.authority
          })).rejects.toThrow(expect.objectContaining({ code: 'PROTECTED_RESERVATION_PENDING' }));
          expect(fs.existsSync(uncreatedSeed)).toBe(false);

          // 3. Commit handoff refusal:
          await expect(commitContinuityHandoff({
            authority: post.fix.authority,
            enrollment: post.reboundEnrollment,
            verifiedCut: post.verifiedCut2,
            source: post.fix.source,
            stagingRoot: post.cut2PreStaging,
            expectedHead: post.state1.headSha256,
            session: post.session1
          })).rejects.toThrow(expect.objectContaining({ code: 'PROTECTED_RESERVATION_PENDING' }));

          // 4. Cold bootstrap refusal:
          await expect(bootstrapContinuityComponent({
            authorityRoot: post.fix.authorityRoot,
            trustedPin: post.fix.trustedPin,
            expectedTerrariumId: 'forest-1'
          })).rejects.toThrow(expect.objectContaining({ code: 'PROTECTED_RESERVATION_PENDING' }));

          // Confirm old head remains exact unchanged after ALL refusals:
          expect(post.fix.authority.readHead().headSha256).toBe(post.head1.headSha256);
          expect(post.fix.authority.readHead().ordinal).toBe('1');
        } finally {
          post.cleanup();
        }
      }
    );

    test('after-pending-clear represents a fully completed operation without residue pending', async () => {
      let armedFault = null;
      const post = await createPostC1FaultFixture({
        tmpDir,
        subName: 'fault-after-pending-clear',
        continuityEnabled: true,
        reservedPublication: true,
        birthEnabled: false,
        getArmedFault: () => armedFault
      });

      const installCtx = createInstallationContext({
        fileContext: post.fix.fileContext,
        cohort: post.fix.fileFixture.cohort,
        roots: post.fix.fileFixture.roots,
        registry: post.fix.fileFixture.registry,
        terrariumId: 'forest-1',
        incarnation: post.fix.fileFixture.incarnations.N
      });

      const event = makeEvent(301);
      const ticket = await post.fix.fileFixture.cohort.reserveContinuity({
        installationContext: installCtx,
        transactionId: 'tx-apc-test',
        event
      });

      armedFault = 'after-pending-clear';
      await expect(post.fix.fileFixture.cohort.publishReservedContinuity({
        installationContext: installCtx,
        ticket
      })).rejects.toThrow(/INJECTED_FAULT_after-pending-clear/);

      // Pending must be null after pending clear
      expect(auth.getPendingReservation(post.fix.authority)).toBeNull();

      // Cold bootstrap must refuse unsealed continuity custody ahead of signed head
      await expect(bootstrapContinuityComponent({
        authorityRoot: post.fix.authorityRoot,
        trustedPin: post.fix.trustedPin,
        expectedTerrariumId: 'forest-1'
      })).rejects.toThrow(/Reservation completion inventory differs from the signed head/);

      post.cleanup();
    });
  });

  describe('2. Builtin Native after_continuity_authority_write Crash Injection Verification', () => {
    test('native authority write crash leaves events.json written and reservations.json uncleared with PENDING retained', async () => {
      let armedFault = null;
      const post = await createPostC1FaultFixture({
        tmpDir,
        subName: 'native-crash',
        continuityEnabled: true,
        reservedPublication: true,
        birthEnabled: false,
        getArmedFault: () => armedFault
      });

      const installCtx = createInstallationContext({
        fileContext: post.fix.fileContext,
        cohort: post.fix.fileFixture.cohort,
        roots: post.fix.fileFixture.roots,
        registry: post.fix.fileFixture.registry,
        terrariumId: 'forest-1',
        incarnation: post.fix.fileFixture.incarnations.N
      });

      const event = makeEvent(401);
      const txId = 'tx-native-crash-1';
      const ticket = await post.fix.fileFixture.cohort.reserveContinuity({
        installationContext: installCtx,
        transactionId: txId,
        event
      });

      // Armed with native crash injector point
      armedFault = 'nativeafter_continuity_authority_write';

      await expect(post.fix.fileFixture.cohort.publishReservedContinuity({
        installationContext: installCtx,
        ticket
      })).rejects.toThrow(/INJECTED_FAULT_nativeafter_continuity_authority_write/);

      // Verify events.json on disk contains the new event
      const authorityPres = readAuthorityPresence(post.fix.fileFixture.roots);
      expect(authorityPres.present).toBe(true);
      expect(authorityPres.document.events.some(e => e.event_id === event.event_id)).toBe(true);

      // Verify reservations.json STILL contains the reservation (uncleared!)
      const resState = readReservationsStrict(post.fix.fileFixture.roots);
      expect(resState.present).toBe(true);
      expect(resState.reservations.some(e => e.event_id === event.event_id)).toBe(true);

      // Verify authority has PENDING retained
      const pending = auth.getPendingReservation(post.fix.authority);
      expect(pending).not.toBeNull();
      expect(pending.transactionId).toBe(txId);

      // Cursor sequence did not advance
      expect(post.fix.fileFixture.cohort.cursor().sequence).toBe('0');

      post.cleanup();
    });
  });
});
