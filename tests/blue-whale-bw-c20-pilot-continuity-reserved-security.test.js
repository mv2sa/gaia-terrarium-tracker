'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const auth = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-authority');
const contractMod = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-authority-contract');
const { RESERVATIONS_FORMAT } = require('../tools/blue-whale/bw-c20-durable-admission/file-native-contracts');
const {
  makeContinuityTestEvent,
  getReservationsSidecarPath,
  getContinuityAuthorityPath,
  continuityAuthorityPath,
  createReservedPublicationFixture,
  createPostC1ReservedFixture,
  readReservationsStrict,
  readAuthorityPresence
} = require('./helpers/bw-reserved-publication-fixture');

describe('BW-C20:F Continuity Reserved Publication Security & Boundary Invariants', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-res-sec-'));
    fs.chmodSync(tmpDir, 0o700);
  });

  afterEach(() => {
    if (tmpDir && fs.existsSync(tmpDir)) {
      try {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      } catch (_) {}
    }
  });

  describe('1. Raw Authority Phase/Mint/Owner Exports Access Control', () => {
    test('raw phase, mint, and owner exports are not exposed on authority module', () => {
      // Main exports must remove raw phase transitions, ticket minting, and owner retrieval
      expect(auth.prepareReserve).toBeUndefined();
      expect(auth.completeReserve).toBeUndefined();
      expect(auth.preparePublish).toBeUndefined();
      expect(auth.verifyNativePublish).toBeUndefined();
      expect(auth.finishPublish).toBeUndefined();
      expect(auth.mintReservationTicket).toBeUndefined();
      expect(auth.getContinuityOwner).toBeUndefined();
    });

    test('calling advanceReservedOperation directly with caller JSON lacks native-lock provenance and rejects', () => {
      expect(() => {
        auth.advanceReservedOperation({
          transactionId: 'tx-unproven',
          phase: 'RESERVE_PREPARED'
        });
      }).toThrow(/provenance|Reservation operation lacks genuine native-lock/i);

      expect(() => {
        auth.advanceReservedOperation(null);
      }).toThrow(/provenance|Reservation operation lacks genuine native-lock/i);

      expect(() => {
        auth.advanceReservedOperation(Object.freeze({ kind: 'native-reservation-operation' }));
      }).toThrow(/provenance|Reservation operation lacks genuine native-lock/i);
    });

    test('calling inspectReservedTicket directly with arbitrary or forged ticket object rejects', async () => {
      const { cohort, cleanup } = await createReservedPublicationFixture({ tmpDir, subName: 'inspect-ticket' });
      try {
        expect(() => {
          auth.inspectReservedTicket({
            cohort,
            ticket: {
              format: 'bw-c20-continuity-reservation-ticket',
              version: 1,
              transactionId: 'tx-forged-inspect'
            }
          });
        }).toThrow(expect.objectContaining({ code: 'FORGED_RESERVATION_TICKET' }));

        expect(() => {
          auth.inspectReservedTicket({
            cohort,
            ticket: null
          });
        }).toThrow(expect.objectContaining({ code: 'FORGED_RESERVATION_TICKET' }));
      } finally {
        cleanup();
      }
    });

    test('calling assertReservedOperationIdAvailable correctly manages ID reservations', async () => {
      const { cohort, fix, cleanup } = await createReservedPublicationFixture({ tmpDir, subName: 'op-id-check' });
      try {
        // Available ID check succeeds
        expect(() => {
          auth.assertReservedOperationIdAvailable(cohort, 'tx-available-check');
        }).not.toThrow();

        // Foreign object check does not grant or corrupt authority
        expect(() => {
          auth.assertReservedOperationIdAvailable({}, 'tx-available-check');
        }).not.toThrow();

        expect(auth.getPendingReservation(fix.authority)).toBeNull();
      } finally {
        cleanup();
      }
    });
  });

  describe('2. Reserve Replay with Conflicting Five-Field Content', () => {
    test('exact same transactionId and identical event content replay returns same ticket idempotently', async () => {
      const { cohort, installCtx, roots, cleanup } = await createReservedPublicationFixture({
        tmpDir,
        subName: 'replay-clean'
      });
      try {
        const event = makeContinuityTestEvent(10);
        const cursorBefore = cohort.cursor();
        const eventsFile = getContinuityAuthorityPath(roots);
        const eventsBefore = fs.existsSync(eventsFile) ? fs.readFileSync(eventsFile) : null;

        const ticket1 = await cohort.reserveContinuity({
          installationContext: installCtx,
          transactionId: 'tx-replay-exact',
          event
        });
        expect(ticket1).toBeDefined();

        const sidecarBefore = fs.readFileSync(getReservationsSidecarPath(roots), 'utf8');

        // Exact same replay
        const ticket2 = await cohort.reserveContinuity({
          installationContext: installCtx,
          transactionId: 'tx-replay-exact',
          event: { ...event }
        });

        expect(ticket2).toEqual(ticket1);
        expect(cohort.cursor()).toEqual(cursorBefore);

        const sidecarAfter = fs.readFileSync(getReservationsSidecarPath(roots), 'utf8');
        expect(sidecarAfter).toBe(sidecarBefore);

        // Canonical events.json must remain untouched on reserve
        const eventsAfter = fs.existsSync(eventsFile) ? fs.readFileSync(eventsFile) : null;
        expect(eventsAfter).toEqual(eventsBefore);
      } finally {
        cleanup();
      }
    });

    test('reserve replay with same transactionId and same event_id but DIFFERENT five-field content must reject before modification', async () => {
      const { cohort, installCtx, roots, authority, cleanup } = await createReservedPublicationFixture({
        tmpDir,
        subName: 'replay-conflict'
      });
      try {
        const eventA = makeContinuityTestEvent(11, {
          subject_label: 'keeper_alpha',
          transition: 'owner_promoted'
        });

        const eventsFile = getContinuityAuthorityPath(roots);
        const eventsBefore = fs.existsSync(eventsFile) ? fs.readFileSync(eventsFile) : null;

        const ticket1 = await cohort.reserveContinuity({
          installationContext: installCtx,
          transactionId: 'tx-replay-conflict',
          event: eventA
        });
        expect(ticket1).toBeDefined();

        const cursorBefore = cohort.cursor();
        const sidecarBefore = fs.readFileSync(getReservationsSidecarPath(roots), 'utf8');
        const activeTicketBefore = auth.getActiveReservationTicket(authority);

        // Same transactionId, same event_id, but different subject_label
        const eventTampered = {
          ...eventA,
          subject_label: 'keeper_tampered'
        };

        await expect(cohort.reserveContinuity({
          installationContext: installCtx,
          transactionId: 'tx-replay-conflict',
          event: eventTampered
        })).rejects.toThrow(/conflict|duplicate ID|protected.*pending/i);

        // Verify sidecar, cursor, events.json, and authority were not mutated by the rejected tampered replay
        expect(cohort.cursor()).toEqual(cursorBefore);
        expect(fs.readFileSync(getReservationsSidecarPath(roots), 'utf8')).toBe(sidecarBefore);
        expect(fs.existsSync(eventsFile) ? fs.readFileSync(eventsFile) : null).toEqual(eventsBefore);
        expect(auth.getActiveReservationTicket(authority)).toEqual(activeTicketBefore);
      } finally {
        cleanup();
      }
    });
  });

  describe('3. Ticket Provenance, Installation Binding & Stale Session Refusal', () => {
    test('copied/plain JSON ticket is rejected before publish preparation', async () => {
      const { cohort, installCtx, roots, cleanup } = await createReservedPublicationFixture({
        tmpDir,
        subName: 'copied-ticket'
      });
      try {
        const event = makeContinuityTestEvent(20);
        const eventsFile = getContinuityAuthorityPath(roots);
        const eventsBefore = fs.existsSync(eventsFile) ? fs.readFileSync(eventsFile) : null;

        const ticket = await cohort.reserveContinuity({
          installationContext: installCtx,
          transactionId: 'tx-copy-test',
          event
        });

        // Cloned plain object without internal capability symbol
        const copiedTicket = { ...ticket };

        await expect(cohort.publishReservedContinuity({
          installationContext: installCtx,
          ticket: copiedTicket
        })).rejects.toThrow(expect.objectContaining({ code: 'FORGED_RESERVATION_TICKET' }));

        // Ensure events.json was not mutated
        expect(fs.existsSync(eventsFile) ? fs.readFileSync(eventsFile) : null).toEqual(eventsBefore);
      } finally {
        cleanup();
      }
    });

    test('genuine ticket from foreign cohort/installation scope is rejected before publish', async () => {
      const fixtureA = await createReservedPublicationFixture({ tmpDir, subName: 'scope-a', terrariumId: 'forest-1' });
      const fixtureB = await createReservedPublicationFixture({ tmpDir, subName: 'scope-b', terrariumId: 'desert-2' });
      try {
        const event = makeContinuityTestEvent(21);
        const eventsFileB = getContinuityAuthorityPath(fixtureB.roots);
        const eventsBeforeB = fs.existsSync(eventsFileB) ? fs.readFileSync(eventsFileB) : null;

        const ticketA = await fixtureA.cohort.reserveContinuity({
          installationContext: fixtureA.installCtx,
          transactionId: 'tx-scope-mismatch',
          event
        });

        // Attempt to publish ticketA through cohortB with installCtxB
        await expect(fixtureB.cohort.publishReservedContinuity({
          installationContext: fixtureB.installCtx,
          ticket: ticketA
        })).rejects.toThrow(/another source or session|scope|IntegrityViolationError|not bound/i);

        // Ensure authority B has no pending or committed publish and events.json untouched
        expect(auth.getPendingReservation(fixtureB.authority)).toBeNull();
        expect(auth.getActiveReservationTicket(fixtureB.authority)).toBeNull();
        expect(fs.existsSync(eventsFileB) ? fs.readFileSync(eventsFileB) : null).toEqual(eventsBeforeB);
      } finally {
        fixtureA.cleanup();
        fixtureB.cleanup();
      }
    });

    test('publish reserved continuity with stale released session must refuse before PUB/PREPARE/native write', async () => {
      const post = await createPostC1ReservedFixture({
        tmpDir,
        subName: 'stale-session'
      });
      try {
        const event = makeContinuityTestEvent(22);
        const eventsFile = getContinuityAuthorityPath(post.roots);
        const eventsBefore = fs.existsSync(eventsFile) ? fs.readFileSync(eventsFile) : null;
        const cursorBefore = post.cohort.cursor();

        const ticket = await post.cohort.reserveContinuity({
          installationContext: post.installCtx,
          transactionId: 'tx-stale-session',
          event
        });
        expect(ticket).toBeDefined();

        // Explicitly release the component session fence
        auth.releaseComponentSession({
          authority: post.authority,
          session: post.session1
        });

        // Publishing with released session must fail with STALE_SESSION_FENCE
        await expect(post.cohort.publishReservedContinuity({
          installationContext: post.installCtx,
          ticket
        })).rejects.toThrow(expect.objectContaining({ code: 'STALE_SESSION_FENCE' }));

        // Ensure continuity authority events remain unmutated and cursor unchanged
        expect(fs.existsSync(eventsFile) ? fs.readFileSync(eventsFile) : null).toEqual(eventsBefore);
        expect(post.cohort.cursor()).toEqual(cursorBefore);
      } finally {
        post.cleanup();
      }
    });

    test('genuine exact ticket publish succeeds and advances cursor once', async () => {
      const { cohort, installCtx, roots, cleanup } = await createReservedPublicationFixture({
        tmpDir,
        subName: 'genuine-exact-pub'
      });
      try {
        const event = makeContinuityTestEvent(23);
        const cursorBefore = cohort.cursor();
        const eventsFile = getContinuityAuthorityPath(roots);

        const ticket = await cohort.reserveContinuity({
          installationContext: installCtx,
          transactionId: 'tx-genuine-pub',
          event
        });

        const result = await cohort.publishReservedContinuity({
          installationContext: installCtx,
          ticket
        });

        expect(result.status).toBe('COMMITTED');
        expect(result.added).toBe(1);

        const cursorAfter = cohort.cursor();
        expect(BigInt(cursorAfter.sequence)).toBe(BigInt(cursorBefore.sequence) + 1n);

        // Genuine canonical events.json must exist and contain the published event
        expect(fs.existsSync(eventsFile)).toBe(true);
        const presence = readAuthorityPresence(roots);
        expect(presence.present).toBe(true);
        expect(presence.document.events.some(e => e.event_id === event.event_id)).toBe(true);

        const sidecar = readReservationsStrict(roots);
        expect(sidecar.reservations.some(e => e.event_id === event.event_id)).toBe(false);
      } finally {
        cleanup();
      }
    });
  });

  describe('4. Reservation Sidecar Alteration, Deletion, or Corruption Boundary', () => {
    test('missing sidecar file after reserve causes publish to refuse before events mutation', async () => {
      const { cohort, installCtx, roots, cleanup } = await createReservedPublicationFixture({
        tmpDir,
        subName: 'sidecar-missing'
      });
      try {
        const event = makeContinuityTestEvent(30);
        const eventsFile = getContinuityAuthorityPath(roots);
        const eventsBefore = fs.existsSync(eventsFile) ? fs.readFileSync(eventsFile) : null;
        const cursorBefore = cohort.cursor();

        const ticket = await cohort.reserveContinuity({
          installationContext: installCtx,
          transactionId: 'tx-sidecar-missing',
          event
        });

        // Delete the reservations sidecar file on disk
        const sidecarPath = getReservationsSidecarPath(roots);
        fs.unlinkSync(sidecarPath);
        expect(fs.existsSync(sidecarPath)).toBe(false);

        await expect(cohort.publishReservedContinuity({
          installationContext: installCtx,
          ticket
        })).rejects.toThrow();

        // Authority events and cursor must not have mutated
        expect(cohort.cursor()).toEqual(cursorBefore);
        expect(fs.existsSync(eventsFile) ? fs.readFileSync(eventsFile) : null).toEqual(eventsBefore);
      } finally {
        cleanup();
      }
    });

    test('altered sidecar file bytes after reserve causes publish to refuse before events mutation', async () => {
      const { cohort, installCtx, roots, cleanup } = await createReservedPublicationFixture({
        tmpDir,
        subName: 'sidecar-corrupted'
      });
      try {
        const event = makeContinuityTestEvent(31);
        const eventsFile = getContinuityAuthorityPath(roots);
        const eventsBefore = fs.existsSync(eventsFile) ? fs.readFileSync(eventsFile) : null;
        const cursorBefore = cohort.cursor();

        const ticket = await cohort.reserveContinuity({
          installationContext: installCtx,
          transactionId: 'tx-sidecar-corrupted',
          event
        });

        const sidecarPath = getReservationsSidecarPath(roots);
        // Corrupt sidecar file with malformed JSON
        fs.writeFileSync(sidecarPath, '{"invalid_json": true, incomplete:');

        await expect(cohort.publishReservedContinuity({
          installationContext: installCtx,
          ticket
        })).rejects.toThrow();

        // Continuity events and cursor must not be modified
        expect(cohort.cursor()).toEqual(cursorBefore);
        expect(fs.existsSync(eventsFile) ? fs.readFileSync(eventsFile) : null).toEqual(eventsBefore);
      } finally {
        cleanup();
      }
    });

    test('unrelated event inserted into sidecar causes publish to refuse before events mutation and preserves raw bytes', async () => {
      const { cohort, installCtx, roots, cleanup } = await createReservedPublicationFixture({
        tmpDir,
        subName: 'sidecar-unrelated'
      });
      try {
        const event = makeContinuityTestEvent(32);
        const eventsFile = getContinuityAuthorityPath(roots);
        const eventsBefore = fs.existsSync(eventsFile) ? fs.readFileSync(eventsFile) : null;
        const cursorBefore = cohort.cursor();

        const ticket = await cohort.reserveContinuity({
          installationContext: installCtx,
          transactionId: 'tx-sidecar-unrelated',
          event
        });

        const sidecarPath = getReservationsSidecarPath(roots);
        const unrelatedEvent = makeContinuityTestEvent(999, { subject_label: 'unrelated_keeper' });

        // Add unrelated event to sidecar alongside owned event
        fs.writeFileSync(sidecarPath, JSON.stringify({
          format: RESERVATIONS_FORMAT,
          version: 1,
          reservations: [event, unrelatedEvent]
        }) + '\n', { mode: 0o600 });

        const rawBytesBefore = fs.readFileSync(sidecarPath, 'utf8');

        // Publish must refuse before mutating events
        await expect(cohort.publishReservedContinuity({
          installationContext: installCtx,
          ticket
        })).rejects.toThrow();

        // Continuity events and cursor must NOT have been mutated
        expect(cohort.cursor()).toEqual(cursorBefore);
        expect(fs.existsSync(eventsFile) ? fs.readFileSync(eventsFile) : null).toEqual(eventsBefore);

        // Unrelated bytes must be preserved intact (no blind cancellation or reconciliation)
        const rawBytesAfter = fs.readFileSync(sidecarPath, 'utf8');
        expect(rawBytesAfter).toBe(rawBytesBefore);
      } finally {
        cleanup();
      }
    });
  });

  describe('5. Reserve Native Poststate Verification Fault Boundary', () => {
    test('reserveNative poststate mismatch during fault hook retains PENDING and refuses ticket', async () => {
      let faultHookTriggered = false;

      const { cohort, installCtx, authority, roots, cleanup } = await createReservedPublicationFixture({
        tmpDir,
        subName: 'poststate-mismatch',
        fault: (point) => {
          if (point === 'source-reserve-beforecheckpoint') {
            faultHookTriggered = true;
            // Native service has written reservations.json. Alter it so on-disk bytes fail to match plannedHash.
            const sidecarPath = getReservationsSidecarPath(roots);
            const content = JSON.parse(fs.readFileSync(sidecarPath, 'utf8'));
            content.reservations[0].subject_label = 'tampered_poststate';
            fs.writeFileSync(sidecarPath, JSON.stringify(content) + '\n', { mode: 0o600 });
          }
        }
      });

      try {
        const event = makeContinuityTestEvent(40);
        const txId = 'tx-poststate-tamper';
        const eventsFile = getContinuityAuthorityPath(roots);

        // When poststate fails to match plan, reserveContinuity must refuse to issue ticket
        await expect(cohort.reserveContinuity({
          installationContext: installCtx,
          transactionId: txId,
          event
        })).rejects.toThrow(/poststate differs|differ/i);

        expect(faultHookTriggered).toBe(true);

        // Authority MUST retain PENDING state (RESERVE_PREPARED) rather than promoting to active ticket
        const pending = auth.getPendingReservation(authority);
        expect(pending).not.toBeNull();
        expect(pending.transactionId).toBe(txId);
        expect(pending.phase).toBe('RESERVE_PREPARED');

        // Active ticket must NOT be minted
        expect(auth.getActiveReservationTicket(authority)).toBeNull();

        // events.json was not created
        expect(fs.existsSync(eventsFile)).toBe(false);
      } finally {
        cleanup();
      }
    });
  });

  describe('6. Finish Publish Pending Clear Readback Fault Invariants', () => {
    test('altered pub tip/checkpoint/intent at pendingclear hook must refuse and retain NATIVE_VERIFIED pending', async () => {
      let armFault = false;
      let postHookRan = false;

      const post = await createPostC1ReservedFixture({
        tmpDir,
        subName: 'finish-readback',
        faultCallback: (point) => {
          if (point === 'pendingclear' && armFault) {
            postHookRan = true;
            // Inject a leftover prepared intent file into intentsDir right before finishPublish
            const intentsDir = path.join(post.fix.fileFixture.journalRoot, 'intents');
            if (fs.existsSync(intentsDir)) {
              fs.writeFileSync(
                path.join(intentsDir, 'intent-injected-lingering.json'),
                JSON.stringify({ kind: 'stray_intent', active: true }) + '\n'
              );
            }
          }
        }
      });

      try {
        const event = makeContinuityTestEvent(50);
        const txId = 'tx-finish-readback';

        // Reserve cleanly without fault
        const ticket = await post.cohort.reserveContinuity({
          installationContext: post.installCtx,
          transactionId: txId,
          event
        });
        expect(ticket).toBeDefined();

        // Arm fault for publish
        armFault = true;

        // Finish phase must validate readback of actual intents/checkpoint/tip; must refuse if intent persists
        await expect(post.cohort.publishReservedContinuity({
          installationContext: post.installCtx,
          ticket
        })).rejects.toThrow();

        expect(postHookRan).toBe(true);

        // Authority MUST retain PENDING in NATIVE_VERIFIED phase rather than marking complete
        const pending = auth.getPendingReservation(post.authority);
        expect(pending).not.toBeNull();
        expect(pending.transactionId).toBe(txId);
        expect(pending.phase).toBe('NATIVE_VERIFIED');
      } finally {
        post.cleanup();
      }
    });
  });

  describe('7. Shared Operation ID Conflicts & Contract Versioning', () => {
    test('shared operation ID conflict with continuity NOOP before reserve prevents durable effects', async () => {
      const { fix, cohort, installCtx, roots, cleanup } = await createReservedPublicationFixture({
        tmpDir,
        subName: 'shared-id-noop'
      });
      try {
        const txId = 'tx-shared-noop-conflict';
        const eventsFile = getContinuityAuthorityPath(roots);
        const eventsBefore = fs.existsSync(eventsFile) ? fs.readFileSync(eventsFile) : null;

        // Perform genuine continuity NOOP merge
        const noop = await cohort.mergeContinuity({
          installationContext: installCtx,
          transactionId: txId,
          events: []
        });
        expect(noop.status).toBe('NOOP');

        const event = makeContinuityTestEvent(60);

        // Reserving with shared ID must reject BEFORE durable sidecar / pending effects
        await expect(cohort.reserveContinuity({
          installationContext: installCtx,
          transactionId: txId,
          event
        })).rejects.toThrow(/conflict|duplicate ID/i);

        // Authority pending must remain null
        expect(auth.getPendingReservation(fix.authority)).toBeNull();

        // Reservations sidecar must not contain event
        const sidecar = readReservationsStrict(roots);
        if (sidecar.present) {
          expect(sidecar.reservations.some(e => e.event_id === event.event_id)).toBe(false);
        }

        // events.json must be untouched
        expect(fs.existsSync(eventsFile) ? fs.readFileSync(eventsFile) : null).toEqual(eventsBefore);
      } finally {
        cleanup();
      }
    });

    test('shared operation ID conflict with observation append before reserve prevents durable effects', async () => {
      const { fix, cohort, installCtx, roots, cleanup } = await createReservedPublicationFixture({
        tmpDir,
        subName: 'shared-id-obs'
      });
      try {
        const txId = 'tx-shared-obs-conflict';
        const eventsFile = getContinuityAuthorityPath(roots);
        const eventsBefore = fs.existsSync(eventsFile) ? fs.readFileSync(eventsFile) : null;

        // Perform observation append with txId
        const obsRes = await cohort.appendObservation({
          transactionId: txId,
          terrariumId: 'forest-1',
          record: {
            timestamp: '2026-10-01T12:00:00.000Z',
            resident_sighted: true,
            resident_notes: 'Observation for shared ID conflict'
          }
        });
        expect(obsRes.status).toBe('COMMITTED');

        const event = makeContinuityTestEvent(61);

        // Reserving with shared ID must reject BEFORE durable sidecar / pending effects
        await expect(cohort.reserveContinuity({
          installationContext: installCtx,
          transactionId: txId,
          event
        })).rejects.toThrow(/conflict|duplicate ID/i);

        // Authority pending must remain null
        expect(auth.getPendingReservation(fix.authority)).toBeNull();

        // Reservations sidecar must not contain event
        const sidecar = readReservationsStrict(roots);
        if (sidecar.present) {
          expect(sidecar.reservations.some(e => e.event_id === event.event_id)).toBe(false);
        }

        // events.json must be untouched
        expect(fs.existsSync(eventsFile) ? fs.readFileSync(eventsFile) : null).toEqual(eventsBefore);
      } finally {
        cleanup();
      }
    });

    test('assertReservationCustodyAvailable detects conflict with authority continuity NOOP', async () => {
      const { fix, cohort, installCtx, cleanup } = await createReservedPublicationFixture({
        tmpDir,
        subName: 'shared-id-custody'
      });
      try {
        const txId = 'tx-shared-noop-custody';
        await cohort.mergeContinuity({
          installationContext: installCtx,
          transactionId: txId,
          events: []
        });

        // Authority check must reject available custody
        expect(() => {
          auth.assertReservationCustodyAvailable(cohort, txId);
        }).toThrow(/reserved by a continuity NOOP/);
      } finally {
        cleanup();
      }
    });

    test('explicit v4 reserved publication flag without continuityEnabled fails closed', () => {
      expect(() => {
        contractMod.computeSourceContractBindings({
          continuityEnabled: false,
          reservedPublication: true
        });
      }).toThrow(expect.objectContaining({ code: 'SOURCE_CONTRACT_MISMATCH' }));
    });

    test('v3 enrollment cannot be adopted for v4 reserved publication', () => {
      const v3Bindings = contractMod.computeSourceContractBindings({
        continuityEnabled: true,
        birthEnabled: true,
        reservedPublication: false
      });
      expect(v3Bindings.contractVersion).toBe(3);

      // Attempting to assert v3 bindings in a context requiring v4 reserved publication must fail
      const v4Required = {
        ...v3Bindings,
        enabledCohorts: [...v3Bindings.enabledCohorts, 'continuity_reserved_publish']
      };
      expect(() => {
        contractMod.assertSourceContractBindings(v4Required);
      }).toThrow(expect.objectContaining({ code: 'SOURCE_CONTRACT_MISMATCH' }));
    });
  });
});
