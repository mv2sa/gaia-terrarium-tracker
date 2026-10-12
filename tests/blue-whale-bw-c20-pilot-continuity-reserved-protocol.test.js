'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const auth = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-authority');
const contractMod = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-authority-contract');
const {
  RESERVATIONS_FORMAT,
  RESERVATIONS_VERSION
} = require('../tools/blue-whale/bw-c20-durable-admission/file-native-contracts');
const {
  makeContinuityTestEvent,
  getReservationsSidecarPath,
  getContinuityAuthorityPath,
  createReservedPublicationFixture,
  readReservationsStrict,
  readAuthorityPresence
} = require('./helpers/bw-reserved-publication-fixture');
const {
  createPostC1FaultFixture
} = require('./helpers/bw-daily-allocation-fixtures');
const {
  createInstallationContext
} = require('../tools/blue-whale/bw-c20-durable-admission/pilot-file-continuity');
const {
  stageContinuityDelta,
  commitContinuityHandoff,
  bootstrapContinuityComponent,
  captureContinuitySeed
} = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-bootstrap-continuity');
const {
  verifyComponentDelta
} = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-verify');
const {
  listPreparedIntents
} = require('../tools/blue-whale/bw-c20-durable-admission/pilot-file-journal');

describe('BW-C20:F Continuity Reserved Publication Protocol & State Machine Invariants', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-res-proto-'));
    fs.chmodSync(tmpDir, 0o700);
  });

  afterEach(() => {
    if (tmpDir && fs.existsSync(tmpDir)) {
      try {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      } catch (_) {}
    }
  });

  async function stageAndCommitCut1({ fix, stagingRoot }) {
    const candidate = await stageContinuityDelta({
      dbContext: fix.dbContext,
      fileContext: fix.fileContext,
      source: fix.source,
      parentVerifiedCut: null,
      ownedStagingRoot: stagingRoot,
      verifiedSeed: fix.seedRef,
      authority: fix.authority
    });
    const verifiedCut = verifyComponentDelta({ candidate, parentVerifiedCut: null, stagingRoot });
    return commitContinuityHandoff({
      authority: fix.authority,
      enrollment: fix.enrollment,
      verifiedCut,
      source: fix.source,
      stagingRoot,
      expectedHead: null
    });
  }

  async function setupFaultPost(subName, getArmedFault) {
    const post = await createPostC1FaultFixture({
      tmpDir,
      subName,
      continuityEnabled: true,
      reservedPublication: true,
      birthEnabled: false,
      getArmedFault
    });
    const installCtx = createInstallationContext({
      fileContext: post.fix.fileContext,
      cohort: post.fix.fileFixture.cohort,
      roots: post.fix.fileFixture.roots,
      registry: post.fix.fileFixture.registry,
      terrariumId: 'forest-1',
      incarnation: post.fix.fileFixture.incarnations.N
    });
    return {
      post,
      installCtx,
      cohort: post.fix.fileFixture.cohort,
      roots: post.fix.fileFixture.roots,
      authority: post.fix.authority,
      cleanup: () => post.cleanup()
    };
  }

  describe('1. Special Transaction IDs (constructor / prototype / __proto__) Lifecycle', () => {
    const specialIds = ['constructor', 'prototype', '__proto__'];

    test.each(specialIds)(
      'transactionId "%s" executes reserve -> publish -> sealed cut -> replay with array completions storage without prototype poisoning',
      async (txId) => {
        const { cohort, installCtx, roots, authority, fix, cleanup } = await createReservedPublicationFixture({
          tmpDir,
          subName: `special-id-${txId}`
        });

        try {
          const event = makeContinuityTestEvent(1, { subject_label: `keeper_${txId}` });
          const eventsFile = getContinuityAuthorityPath(roots);
          const cursorBefore = cohort.cursor();

          // 1. Reserve
          const ticket = await cohort.reserveContinuity({
            installationContext: installCtx,
            transactionId: txId,
            event
          });
          expect(ticket).toBeDefined();
          expect(() => auth.assertReservationTicketCap(ticket)).not.toThrow();

          // 2. Publish
          const pubResult = await cohort.publishReservedContinuity({
            installationContext: installCtx,
            ticket
          });
          expect(pubResult.status).toBe('COMMITTED');
          expect(pubResult.replayed).toBe(false);

          const cursorAfter = cohort.cursor();
          expect(BigInt(cursorAfter.sequence)).toBe(BigInt(cursorBefore.sequence) + 1n);

          // Canonical events.json inspection
          expect(fs.existsSync(eventsFile)).toBe(true);
          const eventsDoc = JSON.parse(fs.readFileSync(eventsFile, 'utf8'));
          expect(eventsDoc.events.some(e => e.event_id === event.event_id)).toBe(true);

          // Sidecar cleared
          const sidecar = readReservationsStrict(roots);
          expect(sidecar.reservations.length).toBe(0);

          // 3. Replay in genesis before seal returns replayed ticket and committed result
          const replayedTicket = await cohort.reserveContinuity({
            installationContext: installCtx,
            transactionId: txId,
            event: { ...event }
          });
          expect(replayedTicket).toBeDefined();
          expect(() => auth.assertReservationTicketCap(replayedTicket)).not.toThrow();

          const replayedPub = await cohort.publishReservedContinuity({
            installationContext: installCtx,
            ticket: replayedTicket
          });
          expect(replayedPub.status).toBe('COMMITTED');
          expect(replayedPub.replayed).toBe(true);
          expect(cohort.cursor()).toEqual(cursorAfter);

          // 4. Re-reserving same special transactionId with DIFFERENT event must reject
          const conflictingEvent = makeContinuityTestEvent(2, { subject_label: `keeper_conflict_${txId}` });
          await expect(cohort.reserveContinuity({
            installationContext: installCtx,
            transactionId: txId,
            event: conflictingEvent
          })).rejects.toThrow(/conflicts with completed input|conflict/i);

          // 5. Stage & commit Cut 1
          const cut1Staging = path.join(tmpDir, `staging-cut1-${txId}`);
          const head1 = await stageAndCommitCut1({ fix, stagingRoot: cut1Staging });
          expect(head1.ordinal).toBe('1');
          try { fs.rmSync(cut1Staging, { recursive: true, force: true }); } catch (_) {}

          // 6. After seal, genesis cohort is fenced: any operation on genesis owner must reject with STALE_SESSION_FENCE
          await expect(cohort.reserveContinuity({
            installationContext: installCtx,
            transactionId: txId,
            event: { ...event }
          })).rejects.toThrow(expect.objectContaining({ code: 'STALE_SESSION_FENCE' }));
        } finally {
          cleanup();
        }
      }
    );
  });

  describe('2. Fault Isolation, Cleanliness & Source-Only Rollback Immunity', () => {
    test('reserveprepare fault leaves NO prepared intent or sidecar reservation, and pending blocks ordinary mutations', async () => {
      let armedFault = 'reserveprepare';
      const f = await setupFaultPost('clean-reserveprepare', () => armedFault);

      try {
        const txId = 'tx-reserveprepare-clean';
        const event = makeContinuityTestEvent(101);

        await expect(f.cohort.reserveContinuity({
          installationContext: f.installCtx,
          transactionId: txId,
          event
        })).rejects.toThrow(/INJECTED_FAULT_reserveprepare/);

        // 1. Verify authority retains PENDING RESERVE_PREPARED
        const pending = auth.getPendingReservation(f.authority);
        expect(pending).not.toBeNull();
        expect(pending.phase).toBe('RESERVE_PREPARED');
        expect(pending.transactionId).toBe(txId);

        // 2. Verify NO prepared intent is left in intentsDir
        const intents = listPreparedIntents(path.join(f.post.fix.fileFixture.journalRoot, 'intents'));
        expect(intents.length).toBe(0);

        // 3. Verify sidecar reservations.json was NOT populated with the reservation
        const sidecar = readReservationsStrict(f.roots);
        expect(sidecar.reservations.length).toBe(0);

        // 4. Staging delta omitting authority must still reject before creating staging artifacts
        const uncreatedStaging = path.join(tmpDir, 'staging-uncreated-delta');
        await expect(stageContinuityDelta({
          dbContext: f.post.fix.dbContext,
          fileContext: f.post.fix.fileContext,
          source: f.post.fix.source,
          parentVerifiedCut: f.post.verifiedCut1,
          ownedStagingRoot: uncreatedStaging,
          session: f.post.session1
          // authority intentionally omitted: cohort-level readiness blocks before cadence
        })).rejects.toThrow(expect.objectContaining({ code: 'PROTECTED_RESERVATION_PENDING' }));
        expect(fs.existsSync(uncreatedStaging)).toBe(false);

        // 5. Capture seed omitting authority must also reject before creating seed artifacts
        const uncreatedSeed = path.join(tmpDir, 'seed-uncreated-delta');
        await expect(captureContinuitySeed({
          db: f.post.fix.dbFixture.db,
          dbContext: f.post.fix.dbContext,
          fileContext: f.post.fix.fileContext,
          source: f.post.fix.source,
          stagingRoot: uncreatedSeed
          // authority intentionally omitted
        })).rejects.toThrow(expect.objectContaining({ code: 'PROTECTED_RESERVATION_PENDING' }));
        expect(fs.existsSync(uncreatedSeed)).toBe(false);
      } finally {
        f.cleanup();
      }
    });

    test('source-only rollback removing reservation and intent while protected ticket is pending must still block', async () => {
      const { cohort, installCtx, roots, authority, fix, cleanup } = await createReservedPublicationFixture({
        tmpDir,
        subName: 'source-rollback-immunity'
      });

      try {
        const txId = 'tx-rollback-immunity';
        const event = makeContinuityTestEvent(102);

        // Clean reservation -> ticket issued, authority in RESERVED state
        const ticket = await cohort.reserveContinuity({
          installationContext: installCtx,
          transactionId: txId,
          event
        });
        expect(ticket).toBeDefined();
        expect(auth.getActiveReservationTicket(authority)).not.toBeNull();

        // Simulate source rollback by deleting reservations.json on disk
        const sidecarPath = getReservationsSidecarPath(roots);
        fs.unlinkSync(sidecarPath);
        expect(fs.existsSync(sidecarPath)).toBe(false);

        // While protected ticket is outstanding in authority, ordinary operations must still be blocked
        await expect(cohort.reserveContinuity({
          installationContext: installCtx,
          transactionId: 'tx-reserve-during-ticket',
          event: makeContinuityTestEvent(103)
        })).rejects.toThrow(expect.objectContaining({ code: 'PROTECTED_RESERVATION_PENDING' }));

        // Staging delta must also still block
        const uncreatedStaging = path.join(tmpDir, 'staging-rollback-blocked');
        await expect(stageContinuityDelta({
          dbContext: fix.dbContext,
          fileContext: fix.fileContext,
          source: fix.source,
          parentVerifiedCut: null,
          ownedStagingRoot: uncreatedStaging,
          authority
        })).rejects.toThrow(expect.objectContaining({ code: 'PROTECTED_RESERVATION_PENDING' }));
        expect(fs.existsSync(uncreatedStaging)).toBe(false);
      } finally {
        cleanup();
      }
    });
  });

  describe('3. Sealed Completed V4 Point Sidecar Tampering Refusal', () => {
    test('sealed completed v4 point rejects cold bootstrap if reservations.json is deleted', async () => {
      const { cohort, installCtx, roots, authority, fix, cleanup } = await createReservedPublicationFixture({
        tmpDir,
        subName: 'sealed-sidecar-deleted'
      });

      try {
        const event = makeContinuityTestEvent(201);
        const ticket = await cohort.reserveContinuity({
          installationContext: installCtx,
          transactionId: 'tx-seal-del',
          event
        });
        await cohort.publishReservedContinuity({
          installationContext: installCtx,
          ticket
        });

        // Stage and commit Cut 1
        const cut1Staging = path.join(tmpDir, 'staging-cut1-del');
        await stageAndCommitCut1({ fix, stagingRoot: cut1Staging });

        // Close genesis cohort and handles so publisher lock is released
        cohort.close();
        fix.allocScopeHandle.release();
        fix.dbFixture.close();
        fix.authority.close();

        // Delete sidecar file on disk
        const sidecarPath = getReservationsSidecarPath(roots);
        fs.unlinkSync(sidecarPath);
        expect(fs.existsSync(sidecarPath)).toBe(false);

        // Cold bootstrap must reject because sidecar is missing
        await expect(bootstrapContinuityComponent({
          authorityRoot: fix.authorityRoot,
          trustedPin: fix.trustedPin,
          expectedTerrariumId: 'forest-1'
        })).rejects.toThrow(/Protected reservation custody is missing|Reservation sidecar differs/i);
      } finally {
        cleanup();
      }
    });

    test('sealed completed v4 point rejects cold bootstrap if reservations.json is re-encoded with different formatting', async () => {
      const { cohort, installCtx, roots, authority, fix, cleanup } = await createReservedPublicationFixture({
        tmpDir,
        subName: 'sealed-sidecar-reencoded'
      });

      try {
        const event = makeContinuityTestEvent(202);
        const ticket = await cohort.reserveContinuity({
          installationContext: installCtx,
          transactionId: 'tx-seal-reencode',
          event
        });
        await cohort.publishReservedContinuity({
          installationContext: installCtx,
          ticket
        });

        // Stage and commit Cut 1
        const cut1Staging = path.join(tmpDir, 'staging-cut1-reencode');
        await stageAndCommitCut1({ fix, stagingRoot: cut1Staging });

        // Close genesis cohort and handles so publisher lock is released
        cohort.close();
        fix.allocScopeHandle.release();
        fix.dbFixture.close();
        fix.authority.close();

        // Re-encode sidecar with pretty-printed formatting (valid empty JSON but raw bytes / sha256 differ from planned compact custody)
        const sidecarPath = getReservationsSidecarPath(roots);
        fs.writeFileSync(sidecarPath, JSON.stringify({
          format: RESERVATIONS_FORMAT,
          version: RESERVATIONS_VERSION,
          reservations: []
        }, null, 2) + '\n', { mode: 0o600 });

        // Cold bootstrap must reject because byte hash / custody differs
        await expect(bootstrapContinuityComponent({
          authorityRoot: fix.authorityRoot,
          trustedPin: fix.trustedPin,
          expectedTerrariumId: 'forest-1'
        })).rejects.toThrow(/Reservation sidecar differs from protected custody/i);
      } finally {
        cleanup();
      }
    });
  });

  describe('4. Fresh Process Replay Invariants Across Cold Bootstrap', () => {
    test('P1 completed reserve replay -> genuine completed ticket -> publish replay no cursor/event duplication and returns ticket not pub result', async () => {
      const { cohort, installCtx, roots, authority, fix, cleanup } = await createReservedPublicationFixture({
        tmpDir,
        subName: 'cold-replay-proc'
      });

      let cold = null;
      try {
        const txId = 'tx-cold-replay-1';
        const event1 = makeContinuityTestEvent(301);

        // Reserve & publish in genesis
        const ticket1 = await cohort.reserveContinuity({
          installationContext: installCtx,
          transactionId: txId,
          event: event1
        });
        const pubResult1 = await cohort.publishReservedContinuity({
          installationContext: installCtx,
          ticket: ticket1
        });
        expect(pubResult1.status).toBe('COMMITTED');

        // Stage & commit Cut 1
        const cut1Staging = path.join(tmpDir, 'staging-cut1-cold-replay');
        await stageAndCommitCut1({ fix, stagingRoot: cut1Staging });

        // Close genesis handles
        cohort.close();
        fix.dbFixture.close();
        fix.allocScopeHandle.release();
        fix.authority.close();

        // Fresh handles for focused replay; the native worker separately proves a process exit.
        cold = await bootstrapContinuityComponent({
          authorityRoot: fix.authorityRoot,
          trustedPin: fix.trustedPin,
          expectedTerrariumId: 'forest-1'
        });

        const installCtx2 = createInstallationContext({
          fileContext: cold.fileContext,
          cohort: cold.source.fileCohort,
          roots: cold.fileContext.roots,
          registry: cold.fileContext.registry,
          terrariumId: 'forest-1',
          incarnation: cold.fileContext.incarnations.N
        });

        const cursorBeforeReplay = cold.source.fileCohort.cursor();

        // Replaying completed reserve MUST return a genuine completed ticket capability, NOT a pub result
        const replayedTicket = await cold.source.fileCohort.reserveContinuity({
          installationContext: installCtx2,
          transactionId: txId,
          event: event1
        });

        expect(replayedTicket).toBeDefined();
        expect(typeof replayedTicket).toBe('object');
        // Must be a valid ticket capability, not a committed result
        expect(() => auth.assertReservationTicketCap(replayedTicket)).not.toThrow();
        expect(replayedTicket.status).toBeUndefined();

        // Replaying publish with replayed ticket returns committed replay without advancing cursor
        const replayedPub = await cold.source.fileCohort.publishReservedContinuity({
          installationContext: installCtx2,
          ticket: replayedTicket
        });

        expect(replayedPub.status).toBe('COMMITTED');
        expect(replayedPub.replayed).toBe(true);
        expect(replayedPub.sequence).toBe(pubResult1.sequence);
        expect(replayedPub.digest).toBe(pubResult1.digest);
        expect(cold.source.fileCohort.cursor()).toEqual(cursorBeforeReplay);

        // Verify events.json on disk does not contain duplicates
        const eventsFile = getContinuityAuthorityPath(cold.fileContext.roots);
        const eventsDoc = JSON.parse(fs.readFileSync(eventsFile, 'utf8'));
        expect(eventsDoc.events.filter(e => e.event_id === event1.event_id).length).toBe(1);
      } finally {
        if (cold) {
          try { auth.releaseComponentSession({ authority: cold.authority, session: cold.session }); } catch (_) {}
          try { cold.source.fileCohort.close(); } catch (_) {}
          try { cold.dbContext.ledger.db.close(); } catch (_) {}
          try { cold.authority.close(); } catch (_) {}
        }
        cleanup();
      }
    });
  });

  describe('5. Exact State Progression Across Fault Injection Stages', () => {
    test('reserveprepare: authority PENDING is RESERVE_PREPARED, sidecar and events are untouched', async () => {
      let armedFault = 'reserveprepare';
      const f = await setupFaultPost('fault-exact-rp', () => armedFault);

      try {
        const txId = 'tx-exact-rp';
        const event = makeContinuityTestEvent(401);

        await expect(f.cohort.reserveContinuity({
          installationContext: f.installCtx,
          transactionId: txId,
          event
        })).rejects.toThrow(/INJECTED_FAULT_reserveprepare/);

        // Exact PENDING check
        const pending = auth.getPendingReservation(f.authority);
        expect(pending).not.toBeNull();
        expect(pending.phase).toBe('RESERVE_PREPARED');
        expect(pending.transactionId).toBe(txId);

        // Sidecar untouched
        const sidecar = readReservationsStrict(f.roots);
        expect(sidecar.reservations.length).toBe(0);

        // Events untouched
        const eventsFile = getContinuityAuthorityPath(f.roots);
        if (fs.existsSync(eventsFile)) {
          const eventsDoc = JSON.parse(fs.readFileSync(eventsFile, 'utf8'));
          expect(eventsDoc.events.some(e => e.event_id === event.event_id)).toBe(false);
        } else {
          expect(fs.existsSync(eventsFile)).toBe(false);
        }
      } finally {
        f.cleanup();
      }
    });

    test('source-reserve-beforecheckpoint: authority PENDING is RESERVE_PREPARED and sidecar contains written reservation', async () => {
      let armedFault = 'source-reserve-beforecheckpoint';
      const f = await setupFaultPost('fault-exact-srbc', () => armedFault);

      try {
        const txId = 'tx-exact-srbc';
        const event = makeContinuityTestEvent(402);

        await expect(f.cohort.reserveContinuity({
          installationContext: f.installCtx,
          transactionId: txId,
          event
        })).rejects.toThrow(/INJECTED_FAULT_source-reserve-beforecheckpoint/);

        // Authority retains PENDING RESERVE_PREPARED
        const pending = auth.getPendingReservation(f.authority);
        expect(pending).not.toBeNull();
        expect(pending.phase).toBe('RESERVE_PREPARED');
        expect(pending.transactionId).toBe(txId);

        // Sidecar contains written reservation from native service
        const sidecar = readReservationsStrict(f.roots);
        expect(sidecar.reservations.length).toBe(1);
        expect(sidecar.reservations[0].event_id).toBe(event.event_id);

        // Active ticket was NOT issued
        expect(auth.getActiveReservationTicket(f.authority)).toBeNull();
      } finally {
        f.cleanup();
      }
    });

    test('publishprepare: authority PENDING is PUBLISH_PREPARED, intent is present, events unmerged', async () => {
      let armedFault = null;
      const f = await setupFaultPost('fault-exact-pubprep', () => armedFault);

      try {
        const txId = 'tx-exact-pubprep';
        const event = makeContinuityTestEvent(403);

        const ticket = await f.cohort.reserveContinuity({
          installationContext: f.installCtx,
          transactionId: txId,
          event
        });

        // Arm publishprepare fault
        armedFault = 'publishprepare';
        await expect(f.cohort.publishReservedContinuity({
          installationContext: f.installCtx,
          ticket
        })).rejects.toThrow(/INJECTED_FAULT_publishprepare/);

        // Authority PENDING is PUBLISH_PREPARED
        const pending = auth.getPendingReservation(f.authority);
        expect(pending).not.toBeNull();
        expect(pending.phase).toBe('PUBLISH_PREPARED');
        expect(pending.transactionId).toBe(txId);

        // Prepared intent is written in intentsDir
        const intents = listPreparedIntents(path.join(f.post.fix.fileFixture.journalRoot, 'intents'));
        expect(intents.some(i => i.intent.transactionId === txId)).toBe(true);

        // Sidecar still has reservation
        const sidecar = readReservationsStrict(f.roots);
        expect(sidecar.reservations.some(r => r.event_id === event.event_id)).toBe(true);

        // Events not merged yet
        const eventsFile = getContinuityAuthorityPath(f.roots);
        if (fs.existsSync(eventsFile)) {
          const eventsDoc = JSON.parse(fs.readFileSync(eventsFile, 'utf8'));
          expect(eventsDoc.events.some(e => e.event_id === event.event_id)).toBe(false);
        } else {
          expect(fs.existsSync(eventsFile)).toBe(false);
        }
      } finally {
        f.cleanup();
      }
    });

    test('nativeafter_continuity_authority_write: events written, sidecar uncleared, PENDING is PUBLISH_PREPARED', async () => {
      let armedFault = null;
      const f = await setupFaultPost('fault-exact-nativewrite', () => armedFault);

      try {
        const txId = 'tx-exact-nativewrite';
        const event = makeContinuityTestEvent(404);

        const ticket = await f.cohort.reserveContinuity({
          installationContext: f.installCtx,
          transactionId: txId,
          event
        });

        armedFault = 'nativeafter_continuity_authority_write';
        await expect(f.cohort.publishReservedContinuity({
          installationContext: f.installCtx,
          ticket
        })).rejects.toThrow(/INJECTED_FAULT_nativeafter_continuity_authority_write/);

        // Authority PENDING is PUBLISH_PREPARED
        const pending = auth.getPendingReservation(f.authority);
        expect(pending).not.toBeNull();
        expect(pending.phase).toBe('PUBLISH_PREPARED');

        // Events were written to events.json
        const eventsFile = getContinuityAuthorityPath(f.roots);
        const eventsDoc = JSON.parse(fs.readFileSync(eventsFile, 'utf8'));
        expect(eventsDoc.events.some(e => e.event_id === event.event_id)).toBe(true);

        // Sidecar is uncleared
        const sidecar = readReservationsStrict(f.roots);
        expect(sidecar.reservations.some(r => r.event_id === event.event_id)).toBe(true);
      } finally {
        f.cleanup();
      }
    });

    test('checkpoint & pendingclear: authority PENDING is NATIVE_VERIFIED, sidecar cleared, events written', async () => {
      let armedFault = null;
      const f = await setupFaultPost('fault-exact-checkpoint', () => armedFault);

      try {
        const txId = 'tx-exact-checkpoint';
        const event = makeContinuityTestEvent(405);

        const ticket = await f.cohort.reserveContinuity({
          installationContext: f.installCtx,
          transactionId: txId,
          event
        });

        armedFault = 'checkpoint';
        await expect(f.cohort.publishReservedContinuity({
          installationContext: f.installCtx,
          ticket
        })).rejects.toThrow(/INJECTED_FAULT_checkpoint/);

        // Authority PENDING is NATIVE_VERIFIED
        const pending = auth.getPendingReservation(f.authority);
        expect(pending).not.toBeNull();
        expect(pending.phase).toBe('NATIVE_VERIFIED');

        // Sidecar was cleared
        const sidecar = readReservationsStrict(f.roots);
        expect(sidecar.reservations.some(r => r.event_id === event.event_id)).toBe(false);

        // Events written to events.json
        const eventsFile = getContinuityAuthorityPath(f.roots);
        const eventsDoc = JSON.parse(fs.readFileSync(eventsFile, 'utf8'));
        expect(eventsDoc.events.some(e => e.event_id === event.event_id)).toBe(true);
      } finally {
        f.cleanup();
      }
    });

    test('after-pending-clear: PENDING is null, completed receipt registered, unsealed head ahead causes cold bootstrap refusal', async () => {
      let armedFault = null;
      const f = await setupFaultPost('fault-exact-apc', () => armedFault);

      try {
        const txId = 'tx-exact-apc';
        const event = makeContinuityTestEvent(406);

        const ticket = await f.cohort.reserveContinuity({
          installationContext: f.installCtx,
          transactionId: txId,
          event
        });

        armedFault = 'after-pending-clear';
        await expect(f.cohort.publishReservedContinuity({
          installationContext: f.installCtx,
          ticket
        })).rejects.toThrow(/INJECTED_FAULT_after-pending-clear/);

        // PENDING must be null after pending clear
        expect(auth.getPendingReservation(f.authority)).toBeNull();
        expect(auth.getActiveReservationTicket(f.authority)).toBeNull();

        // Cold bootstrap must refuse unsealed continuity custody ahead of signed head
        await expect(bootstrapContinuityComponent({
          authorityRoot: f.post.fix.authorityRoot,
          trustedPin: f.post.fix.trustedPin,
          expectedTerrariumId: 'forest-1'
        })).rejects.toThrow(/Reservation completion inventory differs from the signed head/);
      } finally {
        f.cleanup();
      }
    });
  });
});
