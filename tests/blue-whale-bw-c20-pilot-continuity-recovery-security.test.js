'use strict';

const fs = require('fs');
const path = require('path');
const Database = require('better-sqlite3');

const auth = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-authority');
const bootstrapMod = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-bootstrap');
const { bootstrapContinuityComponent } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-bootstrap-continuity');
const { createInstallationContext } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-file-continuity');
const { makeContinuityTestEvent } = require('./helpers/bw-reserved-publication-fixture');

const {
  makeSafeScratchDir,
  isPidAlive,
  captureAuthorityMetaSnapshot,
  captureFilesystemSnapshot,
  createRecoveryEnrolledAllocationFixture,
  createRecoveryPostC1FaultFixture,
  createRecoveryPostC2Fixture,
  runChildProcessCrash
} = require('./helpers/bw-recovery-security-fixture');

describe('BW-C20:F v5 Owned Recovery Security and Contract Boundary Specifications', () => {
  let scratchDir;

  beforeEach(() => {
    scratchDir = makeSafeScratchDir('bw-c20-sec-');
  });

  afterEach(() => {
    if (scratchDir && fs.existsSync(scratchDir)) {
      try {
        fs.rmSync(scratchDir, { recursive: true, force: true });
      } catch (_) {}
    }
  });

  /**
   * TEST 1: Raw capability issuer exports and private admission helpers MUST NOT
   * mint authentic capabilities from caller-shaped JSON.
   */
  test('1. raw capability issuers and private admission helpers must not issue authentic capabilities from caller-shaped JSON', () => {
    // 1. Raw capability factories must not be exported on public authority module
    expect(auth.createReservationTicketCap).toBeUndefined();
    expect(auth.createAuthenticatedStateCap).toBeUndefined();
    expect(auth.createEnrollmentCap).toBeUndefined();

    // 2. If exposed, attempting to mint capability from caller-crafted JSON must be rejected by assertors
    if (typeof auth.createReservationTicketCap === 'function') {
      const forgedTicket = auth.createReservationTicketCap({
        format: 'bw-c20-continuity-reservation-ticket',
        version: 1,
        transactionId: 'attack-tx-forged',
        authorityId: 'attack-auth-forged',
        eventId: '00000000-0000-4000-8000-000000000666'
      }, {
        authorityId: 'attack-auth-forged',
        transactionId: 'attack-tx-forged',
        event: { event_id: '00000000-0000-4000-8000-000000000666' }
      });

      expect(() => auth.assertReservationTicketCap(forgedTicket)).toThrow(/FORGED|UNAUTHORIZED/i);
    }

    if (typeof auth.createAuthenticatedStateCap === 'function') {
      const forgedState = auth.createAuthenticatedStateCap({
        format: 'bw-c20-authenticated-state',
        version: 1,
        authorityId: 'attack-auth-forged'
      }, {
        authorityId: 'attack-auth-forged'
      });

      expect(() => auth.assertAuthenticatedStateCap(forgedState)).toThrow(/FORGED|UNAUTHORIZED/i);
    }

    if (typeof auth.createEnrollmentCap === 'function') {
      const forgedEnroll = auth.createEnrollmentCap({
        format: 'bw-c20-authority-enrollment',
        version: 1,
        authorityId: 'attack-auth-forged'
      }, {
        payload: { authorityId: 'attack-auth-forged' }
      });

      expect(() => auth.assertEnrollmentCap(forgedEnroll)).toThrow(/FORGED|UNAUTHORIZED/i);
    }

    // 3. Raw bootstrap helper and unauthenticated witness callback must not be public
    expect(bootstrapMod.createRecoveryBootstrapAdmission).toBeUndefined();
    expect(auth.recordReservedWitness).toBeUndefined();
  });

  /**
   * TEST 2: Genuine v5 live-owner RESERVED op: recovery.publish with omitted, plain,
   * or copied tickets must refuse BEFORE mutating protected PENDING, intents, or disk state.
   */
  test('2. genuine live-owner RESERVED op: recovery.publish with omitted, plain, or copied ticket must refuse BEFORE mutating PENDING or intents', async () => {
    const post = await createRecoveryPostC1FaultFixture({
      tmpDir: scratchDir,
      subName: 'live-pub-refuse',
      continuityEnabled: true,
      reservedPublication: true,
      recoveryEnabled: true,
      birthEnabled: false,
      getArmedFault: () => null
    });

    const installCtx = createInstallationContext({
      fileContext: post.fix.fileContext,
      cohort: post.fix.fileFixture.cohort,
      roots: post.fix.fileFixture.roots,
      registry: post.fix.fileFixture.registry,
      terrariumId: 'forest-1',
      incarnation: post.fix.fileFixture.incarnations.N
    });

    const txId = 'tx-live-reserved-1';
    const event = makeContinuityTestEvent(9101);

    // 1. Live process cleanly reserves continuity op -> state is RESERVED
    const ticket = await post.fix.fileFixture.cohort.reserveContinuity({
      installationContext: installCtx,
      transactionId: txId,
      event
    });
    expect(ticket).toBeDefined();

    // 2. Open restricted recovery handle while live owner is active
    const recovery = auth.openReservedContinuityRecovery({
      authorityRoot: post.fix.authorityRoot,
      trustedPin: post.fix.trustedPin,
      expectedTerrariumId: 'forest-1',
      transactionId: txId,
      expectedHeadSha256: post.head1.headSha256
    });

    const invalidTickets = [
      { name: 'omitted ticket', ticketArg: undefined },
      { name: 'plain string ticket', ticketArg: 'tx-live-reserved-1' },
      { name: 'plain caller-shaped object', ticketArg: { transactionId: txId, eventId: event.event_id } },
      { name: 'copied/tampered ticket', ticketArg: { ...ticket, transactionId: 'tx-tampered-copy' } }
    ];

    try {
      for (const { name, ticketArg } of invalidTickets) {
        // Capture baseline snapshot before attempt
        const metaBefore = captureAuthorityMetaSnapshot(post.fix.authorityRoot);
        const fsBefore = captureFilesystemSnapshot({
          roots: post.fix.fileFixture.roots,
          journalRoot: post.fix.fileFixture.journalRoot
        });

        let refusalError = null;
        try {
          await recovery.publish({ ticket: ticketArg, apply: true });
        } catch (err) {
          refusalError = err;
        }

        // Each invalid ticket must be refused
        expect(refusalError).toBeDefined();

        // Snapshot after rejection MUST remain strictly identical to baseline before call
        const metaAfter = captureAuthorityMetaSnapshot(post.fix.authorityRoot);
        const fsAfter = captureFilesystemSnapshot({
          roots: post.fix.fileFixture.roots,
          journalRoot: post.fix.fileFixture.journalRoot
        });

        // Verification of source effect / mutation:
        // PENDING must NOT have been written to authority_meta before checking dead owner
        expect(metaAfter['continuity-reserved-pending-v1']).toBeUndefined();
        expect(metaAfter).toEqual(metaBefore);
        expect(fsAfter.intents).toEqual(fsBefore.intents);
        expect(fsAfter).toEqual(fsBefore);
      }
    } finally {
      recovery.close();
      post.cleanup();
    }
  });

  /**
   * TEST 3: Genuine child process crash at fault: parent preview/resume must NOT
   * claim status RECOVERABLE or actionable on unknown transaction IDs.
   */
  test('3. genuine child process crash at fault: parent preview must not claim RECOVERABLE on unknown transaction', async () => {
    const childCrash = runChildProcessCrash({
      scratchDir,
      subName: 'child-prev-crash',
      faultPoint: 'reserveprepare',
      phase: 'reserve',
      terrariumId: 'forest-1',
      txId: 'tx-child-prev-1',
      contractRecoveryOptIn: true
    });

    // Proof 1: Child process terminated with exit code 42
    expect(childCrash.exitCode).toBe(42);

    // Proof 2: Child PID is genuinely dead in the OS
    expect(childCrash.isDead).toBe(true);
    expect(isPidAlive(childCrash.pid)).toBe(false);

    // Proof 3: SQLite DB was NOT edited by tests: child PID is recorded by production
    const db = new Database(path.join(childCrash.authorityRoot, 'authority.db'), { readonly: true });
    try {
      const row = db.prepare("SELECT value FROM authority_meta WHERE key = 'continuity-reserved-pending-v1'").get();
      expect(row).toBeDefined();
      const pending = JSON.parse(row.value);
      expect(pending.ownerProcess.pid).toBe(childCrash.pid);
    } finally {
      db.close();
    }

    // Parent opens preview with UNKNOWN transaction ID
    let unknownOpenerRejected = false;
    let unknownRec = null;
    try {
      unknownRec = auth.openReservedContinuityRecovery({
        authorityRoot: childCrash.authorityRoot,
        trustedPin: childCrash.trustedPin,
        expectedTerrariumId: childCrash.terrariumId,
        transactionId: 'tx-foreign-unknown',
        expectedHeadSha256: childCrash.head1.headSha256
      });
    } catch (err) {
      unknownOpenerRejected = true;
      expect(err.message || err.code).toMatch(/UNKNOWN_TRANSACTION|no.*reservation|not found/i);
    }

    if (unknownRec) {
      try {
        const preview = unknownRec.preview();
        expect(preview.status).not.toBe('RECOVERABLE');
        expect(preview.actionable).toBe(false);
        expect(preview.phase).toBe('UNKNOWN');

        await expect(unknownRec.resume({ apply: true })).rejects.toThrow(
          /No active or planned reservation found to resume for transactionId tx-foreign-unknown|UNKNOWN_TRANSACTION|no matching/i
        );
      } finally {
        unknownRec.close();
      }
    }
  });

  /**
   * TEST 4: Genuine child process crash at fault: native events written without verified
   * original allocation witness MUST fail unchanged without mutating residual state.
   */
  test('4. genuine child process crash at fault: missing original allocation witness must fail unchanged', async () => {
    const childCrash = runChildProcessCrash({
      scratchDir,
      subName: 'child-wit-crash',
      faultPoint: 'nativeafter_continuity_authority_write',
      phase: 'publish',
      terrariumId: 'forest-1',
      txId: 'tx-child-wit-1',
      contractRecoveryOptIn: true
    });

    expect(childCrash.exitCode).toBe(42);
    expect(childCrash.isDead).toBe(true);

    // Damage only the original allocation named by the genuine protected operation.
    // A lock-busy refusal is not evidence that this allocation was checked.
    const recorded = captureAuthorityMetaSnapshot(childCrash.authorityRoot);
    const witness = recorded['continuity-reserved-witness-v1'] || recorded['continuity-reserved-pending-v1']?.witness;
    expect(witness?.linkPath).toEqual(expect.any(String));
    expect(fs.lstatSync(witness.linkPath).isFile()).toBe(true);
    fs.unlinkSync(witness.linkPath);
    expect(fs.existsSync(witness.linkPath)).toBe(false);

    const fsBefore = captureFilesystemSnapshot({
      roots: childCrash.roots,
      journalRoot: childCrash.journalRoot
    });
    const metaBefore = captureAuthorityMetaSnapshot(childCrash.authorityRoot);

    const realRec = auth.openReservedContinuityRecovery({
      authorityRoot: childCrash.authorityRoot,
      trustedPin: childCrash.trustedPin,
      expectedTerrariumId: childCrash.terrariumId,
      transactionId: childCrash.txId,
      expectedHeadSha256: childCrash.head1.headSha256
    });

    try {
      // Must refuse because original allocation witness is missing
      await expect(realRec.resume({ apply: true })).rejects.toThrow(/witness|original.*allocation|ENOENT/i);

      // Residue must remain strictly unchanged
      const fsAfter = captureFilesystemSnapshot({
        roots: childCrash.roots,
        journalRoot: childCrash.journalRoot
      });
      const metaAfter = captureAuthorityMetaSnapshot(childCrash.authorityRoot);

      expect(fsAfter).toEqual(fsBefore);
      expect(metaAfter).toEqual(metaBefore);
    } finally {
      realRec.close();
    }
  });

  /**
   * TEST 5: v4-enrolled pending reservation blocks ordinary boot and v5 recovery opener
   * must reject contract mismatch before writing fences.
   */
  test('5. v4-enrolled pending reservation blocks ordinary boot and v5 recovery opener must reject contract mismatch before write', async () => {
    // Explicitly run with v4 legacy contract (recoveryEnabled: false)
    const childCrash = runChildProcessCrash({
      scratchDir,
      subName: 'child-v4-crash',
      faultPoint: 'reserveprepare',
      phase: 'reserve',
      terrariumId: 'forest-1',
      txId: 'tx-v4-pending',
      contractRecoveryOptIn: false
    });

    expect(childCrash.exitCode).toBe(42);
    expect(childCrash.isDead).toBe(true);

    // 1. Verify that enrollment in SQLite is contractVersion 4
    const db = new Database(path.join(childCrash.authorityRoot, 'authority.db'), { readonly: true });
    let enrollPayload;
    try {
      const enrollRow = db.prepare('SELECT signed_enrollment_json FROM authority_enrollments').get();
      enrollPayload = JSON.parse(enrollRow.signed_enrollment_json).payload;
      expect(enrollPayload.contractVersion).toBe(4);
    } finally {
      db.close();
    }

    // 2. Ordinary cold boot remains blocked due to unresolved pending reservation
    await expect(bootstrapContinuityComponent({
      authorityRoot: childCrash.authorityRoot,
      trustedPin: childCrash.trustedPin,
      expectedTerrariumId: childCrash.terrariumId
    })).rejects.toThrow(/Protected.*reservation.*pending|Unresolved pending reservation/i);

    const metaBeforeV5Open = captureAuthorityMetaSnapshot(childCrash.authorityRoot);

    // 3. v5 recovery opener must reject v4 enrollment contract before write
    expect(() => auth.openReservedContinuityRecovery({
      authorityRoot: childCrash.authorityRoot,
      trustedPin: childCrash.trustedPin,
      expectedTerrariumId: childCrash.terrariumId,
      transactionId: childCrash.txId,
      expectedHeadSha256: childCrash.head1.headSha256
    })).toThrow(/contract.*version.*5|SOURCE_CONTRACT_MISMATCH|recovery not enabled/i);

    // 4. Verify no recovery fences were written
    const metaAfterV5Open = captureAuthorityMetaSnapshot(childCrash.authorityRoot);
    expect(metaAfterV5Open['continuity-recovery-fence-v1']).toBeUndefined();
    expect(metaAfterV5Open).toEqual(metaBeforeV5Open);
  });

  /**
   * TEST 6: Wrong transaction lookup cannot resume another pending op.
   */
  test('6. wrong transaction lookup cannot resume another pending op', async () => {
    const childCrash = runChildProcessCrash({
      scratchDir,
      subName: 'child-lookup-sec',
      faultPoint: 'reserveprepare',
      phase: 'reserve',
      terrariumId: 'forest-1',
      txId: 'tx-alpha-actual',
      contractRecoveryOptIn: true
    });

    expect(childCrash.exitCode).toBe(42);
    expect(childCrash.isDead).toBe(true);

    const recBeta = auth.openReservedContinuityRecovery({
      authorityRoot: childCrash.authorityRoot,
      trustedPin: childCrash.trustedPin,
      expectedTerrariumId: childCrash.terrariumId,
      transactionId: 'tx-beta-unrelated',
      expectedHeadSha256: childCrash.head1.headSha256
    });

    try {
      // Must NOT resume tx-alpha-actual under tx-beta-unrelated
      await expect(recBeta.resume({ apply: true })).rejects.toThrow(
        /No active.*reservation.*tx-beta-unrelated|transaction mismatch/i
      );
    } finally {
      recBeta.close();
    }
  });

  /**
   * TEST 7: C1 expected head check must reject unrelated head at ordinal 2 (never accept "any 2").
   */
  test('7. C1 expected head check must reject unrelated head at ordinal 2', async () => {
    // Construct genuine C2 through handoff (no DB hacks)
    const c2Fixture = await createRecoveryPostC2Fixture({
      tmpDir: scratchDir,
      subName: 'c2-genuine-head',
      continuityEnabled: true,
      reservedPublication: true,
      recoveryEnabled: true
    });

    try {
      expect(c2Fixture.head2.ordinal).toBe('2');

      const unrelatedHeadSha256 = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

      // Must reject unrelated head and NEVER accept "any 2"
      expect(() => auth.openReservedContinuityRecovery({
        authorityRoot: c2Fixture.authorityRoot,
        trustedPin: c2Fixture.trustedPin,
        expectedTerrariumId: 'forest-1',
        transactionId: 'tx-any-test',
        expectedHeadSha256: unrelatedHeadSha256
      })).toThrow(/Head mismatch/i);
    } finally {
      c2Fixture.cleanup();
    }
  });

  /**
   * TEST 8: Preview and open must be strictly non-mutating, corrupted authority must
   * not issue capabilities, and public fixture must propagate genuine v5 contract bindings.
   */
  test('8. preview and open must be strictly non-mutating, corrupted authority must not issue capabilities, and public fixture must propagate genuine v5 contract bindings', async () => {
    // 8A: Preview and open must be strictly non-mutating
    const childCrash = runChildProcessCrash({
      scratchDir,
      subName: 'child-preview-nonmutate',
      faultPoint: 'reserveprepare',
      phase: 'reserve',
      terrariumId: 'forest-1',
      txId: 'tx-preview-clean',
      contractRecoveryOptIn: true
    });

    const metaBefore = captureAuthorityMetaSnapshot(childCrash.authorityRoot);
    const fsBefore = captureFilesystemSnapshot({
      roots: childCrash.roots,
      journalRoot: childCrash.journalRoot
    });

    const rec = auth.openReservedContinuityRecovery({
      authorityRoot: childCrash.authorityRoot,
      trustedPin: childCrash.trustedPin,
      expectedTerrariumId: childCrash.terrariumId,
      transactionId: childCrash.txId,
      expectedHeadSha256: childCrash.head1.headSha256
    });

    rec.preview();
    rec.close();

    const metaAfter = captureAuthorityMetaSnapshot(childCrash.authorityRoot);
    const fsAfter = captureFilesystemSnapshot({
      roots: childCrash.roots,
      journalRoot: childCrash.journalRoot
    });

    // Zero persistent claims, zero leftover recovery fences, zero file modifications
    expect(metaAfter).toEqual(metaBefore);
    expect(fsAfter).toEqual(fsBefore);

    // 8B: Corrupted authority must reject before issuing capabilities
    const corruptedDir = path.join(scratchDir, 'corrupted-auth');
    fs.cpSync(childCrash.authorityRoot, corruptedDir, { recursive: true });
    const dbCorrupt = new Database(path.join(corruptedDir, 'authority.db'));
    try {
      dbCorrupt.prepare("UPDATE authority_enrollments SET signed_enrollment_json = 'INVALID_JSON_CORRUPT'").run();
    } finally {
      dbCorrupt.close();
    }

    expect(() => auth.openReservedContinuityRecovery({
      authorityRoot: corruptedDir,
      trustedPin: childCrash.trustedPin,
      expectedTerrariumId: childCrash.terrariumId,
      transactionId: childCrash.txId,
      expectedHeadSha256: childCrash.head1.headSha256
    })).toThrow();

    // 8C: Public fixture creation with explicit recoveryEnabled: true must genuinely enroll v5 contract
    const v5Dir = path.join(scratchDir, 'v5-genuine-check');
    fs.mkdirSync(v5Dir, { recursive: true, mode: 0o700 });

    const fix = await createRecoveryEnrolledAllocationFixture({
      tmpDir: v5Dir,
      subName: 'v5-enroll',
      terrariumId: 'forest-1',
      continuityEnabled: true,
      reservedPublication: true,
      recoveryEnabled: true,
      birthEnabled: false
    });

    try {
      const dbV5 = new Database(path.join(fix.authorityRoot, 'authority.db'), { readonly: true });
      const enrollRow = dbV5.prepare('SELECT signed_enrollment_json FROM authority_enrollments').get();
      dbV5.close();
      const enrollment = JSON.parse(enrollRow.signed_enrollment_json).payload;

      // When recovery is explicitly requested, enrolled contract must be version 5 with recovery envelope
      expect(enrollment.contractVersion).toBe(5);
      expect(enrollment.writerEnvelope).toBe('native-research-component-continuity-reserved-recovery-v5');
    } finally {
      fix.cleanup();
    }
  });
});
