'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const auth = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-authority');
const contractMod = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-authority-contract');
const {
  MAX_EVENTS,
  AUTHORITY_FORMAT,
  AUTHORITY_VERSION,
  serializeDocument
} = require('../lib/keeper-continuity-schema');
const {
  RESERVATIONS_FORMAT,
  RESERVATIONS_VERSION
} = require('../tools/blue-whale/bw-c20-durable-admission/file-native-contracts');
const {
  createEnrolledAllocationFixture
} = require('./helpers/bw-daily-allocation-fixtures');
const {
  createInstallationContext,
  readReservationsStrict,
  readAuthorityPresence,
  continuityAuthorityPath
} = require('../tools/blue-whale/bw-c20-durable-admission/pilot-file-continuity');
const {
  stageContinuityDelta
} = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-bootstrap-continuity');
const {
  verifyComponentDelta
} = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-verify');

describe('BW-C20:F Continuity Reserved Publication Maximum Capacity Guard (MAX_EVENTS = 10000)', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-res-cap-'));
    fs.chmodSync(tmpDir, 0o700);
  });

  afterEach(() => {
    if (tmpDir && fs.existsSync(tmpDir)) {
      try {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      } catch (_) {}
    }
  });

  function generateCanonicalEvents(count) {
    const events = new Array(count);
    for (let i = 0; i < count; i++) {
      const seq = String(i + 1).padStart(12, '0');
      events[i] = {
        event_id: `00000000-0000-4000-8000-${seq}`,
        timestamp: '2026-10-01T12:00:00.000Z',
        transition: 'owner_promoted',
        actor_label: 'system_bootstrap',
        subject_label: 'keeper_alpha'
      };
    }
    return events;
  }

  test('genuine v4 enrollment with 10000 events rejects reserve at capacity inside native lock before RESERVE_PREPARED', async () => {
    expect(MAX_EVENTS).toBe(10000);

    const tenThousandEvents = generateCanonicalEvents(MAX_EVENTS);

    // Setup genuine v4 enrollment with 10000 events populated BEFORE capture/enroll
    const fix = await createEnrolledAllocationFixture({
      tmpDir,
      subName: 'cap-10k',
      terrariumId: 'forest-1',
      birthEnabled: false,
      continuityEnabled: true,
      reservedPublication: true,
      historyRows: 5,
      beforeCapture: async ({ fileFixture }) => {
        const eventsPath = continuityAuthorityPath(fileFixture.roots);
        fs.writeFileSync(eventsPath, serializeDocument({
          format: AUTHORITY_FORMAT,
          version: AUTHORITY_VERSION,
          events: tenThousandEvents
        }), { mode: 0o600 });
      }
    });

    try {
      const installCtx = createInstallationContext({
        fileContext: fix.fileContext,
        cohort: fix.fileFixture.cohort,
        roots: fix.fileFixture.roots,
        registry: fix.fileFixture.registry,
        terrariumId: 'forest-1',
        incarnation: fix.fileFixture.incarnations.N
      });

      const eventsFile = continuityAuthorityPath(fix.fileFixture.roots);
      const originalEventsBytes = fs.readFileSync(eventsFile);
      const sidecarFile = path.join(fix.fileFixture.roots.N, 'keeper-continuity', 'reservations.json');
      const originalSidecarBytes = fs.existsSync(sidecarFile) ? fs.readFileSync(sidecarFile) : null;

      // Verify genuine v4 enrollment prestate with 10000 events
      const statBefore = fs.lstatSync(eventsFile);
      expect(statBefore.nlink).toBe(2); // genuine source original pair 2 anchored into authority allocations
      const presenceBefore = readAuthorityPresence(fix.fileFixture.roots);
      expect(presenceBefore.present).toBe(true);
      expect(presenceBefore.document.events.length).toBe(MAX_EVENTS);

      const cursorBefore = fix.fileFixture.cohort.cursor();
      expect(cursorBefore.sequence).toBe('0');

      const sidecarBefore = readReservationsStrict(fix.fileFixture.roots);
      expect(sidecarBefore.reservations.length).toBe(0);

      // Verify authority is clean before reserve
      expect(auth.getPendingReservation(fix.authority)).toBeNull();
      expect(auth.getActiveReservationTicket(fix.authority)).toBeNull();
      expect(() => auth.assertReservedWriterReady(fix.fileFixture.cohort)).not.toThrow();

      // Attempt to reserve event 10001 (exceeding MAX_EVENTS)
      const overflowEvent = {
        event_id: '00000000-0000-4000-8000-000000010001',
        timestamp: '2026-10-01T12:00:00.000Z',
        transition: 'owner_promoted',
        actor_label: 'system_bootstrap',
        subject_label: 'keeper_alpha'
      };

      // Capacity guard INSIDE native install lock must reject before advance RESERVE_PREPARED
      await expect(fix.fileFixture.cohort.reserveContinuity({
        installationContext: installCtx,
        transactionId: 'tx-cap-overflow',
        event: overflowEvent
      })).rejects.toThrow(expect.objectContaining({ code: 'KEEPER_CONTINUITY_CAP_EXCEEDED' }));

      // Invariants after capacity refusal:
      // 1. Authority PENDING was never set (rejection happened before advance RESERVE_PREPARED)
      expect(auth.getPendingReservation(fix.authority)).toBeNull();

      // 2. Active ticket was never minted
      expect(auth.getActiveReservationTicket(fix.authority)).toBeNull();

      // 3. Sidecar reservations.json was untouched (0 reservations)
      const sidecarAfter = readReservationsStrict(fix.fileFixture.roots);
      expect(sidecarAfter.reservations.length).toBe(0);

      // 4. events.json was untouched (still exactly 10000 events)
      const presenceAfter = readAuthorityPresence(fix.fileFixture.roots);
      expect(presenceAfter.document.events.length).toBe(MAX_EVENTS);
      expect(fs.readFileSync(eventsFile)).toEqual(originalEventsBytes);
      expect(fs.existsSync(sidecarFile) ? fs.readFileSync(sidecarFile) : null).toEqual(originalSidecarBytes);

      // 5. Cursor was not advanced
      expect(fix.fileFixture.cohort.cursor()).toEqual(cursorBefore);

      // 6. Writer readiness and capture ability remain intact afterwards
      expect(() => auth.assertReservedWriterReady(fix.fileFixture.cohort)).not.toThrow();

      // 7. Staging a delta still succeeds
      const stagingRoot = path.join(tmpDir, 'staging-cut1-cap');
      const candidate1 = await stageContinuityDelta({
        dbContext: fix.dbContext,
        fileContext: fix.fileContext,
        source: fix.source,
        parentVerifiedCut: null,
        ownedStagingRoot: stagingRoot,
        verifiedSeed: fix.seedRef,
        authority: fix.authority
      });
      const verifiedCut1 = verifyComponentDelta({
        candidate: candidate1,
        parentVerifiedCut: null,
        stagingRoot
      });
      expect(verifiedCut1.sha256).toBeDefined();

      try { fs.rmSync(stagingRoot, { recursive: true, force: true }); } catch (_) {}
    } finally {
      fix.cleanup();
    }
  });

  test('attempting to reserve an already published event in 10000-event authority rejects with conflict before effects', async () => {
    const tenThousandEvents = generateCanonicalEvents(MAX_EVENTS);

    const fix = await createEnrolledAllocationFixture({
      tmpDir,
      subName: 'cap-published-conflict',
      terrariumId: 'forest-1',
      birthEnabled: false,
      continuityEnabled: true,
      reservedPublication: true,
      historyRows: 5,
      beforeCapture: async ({ fileFixture }) => {
        const eventsPath = continuityAuthorityPath(fileFixture.roots);
        fs.writeFileSync(eventsPath, serializeDocument({
          format: AUTHORITY_FORMAT,
          version: AUTHORITY_VERSION,
          events: tenThousandEvents
        }), { mode: 0o600 });
      }
    });

    try {
      const installCtx = createInstallationContext({
        fileContext: fix.fileContext,
        cohort: fix.fileFixture.cohort,
        roots: fix.fileFixture.roots,
        registry: fix.fileFixture.registry,
        terrariumId: 'forest-1',
        incarnation: fix.fileFixture.incarnations.N
      });

      const cursorBefore = fix.fileFixture.cohort.cursor();
      const existingEvent = { ...tenThousandEvents[0] };

      // Attempting to reserve an event already published in authority must reject
      await expect(fix.fileFixture.cohort.reserveContinuity({
        installationContext: installCtx,
        transactionId: 'tx-already-published-reserve',
        event: existingEvent
      })).rejects.toThrow(/already published|cannot acquire reservation ownership|Keeper continuity event conflict/i);

      // Verify zero side-effects
      expect(auth.getPendingReservation(fix.authority)).toBeNull();
      expect(auth.getActiveReservationTicket(fix.authority)).toBeNull();
      expect(readReservationsStrict(fix.fileFixture.roots).reservations.length).toBe(0);
      expect(fix.fileFixture.cohort.cursor()).toEqual(cursorBefore);
    } finally {
      fix.cleanup();
    }
  });
});
