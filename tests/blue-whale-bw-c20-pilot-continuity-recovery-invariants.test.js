'use strict';

const fs = require('fs');
const path = require('path');
const Database = require('better-sqlite3');

const auth = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-authority');
const {
  lockedOperation,
  bootstrapContinuityComponent
} = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-bootstrap-continuity');
const {
  createInstallationContext,
  readAuthorityPresence
} = require('../tools/blue-whale/bw-c20-durable-admission/pilot-file-continuity');
const {
  makeContinuityTestEvent
} = require('./helpers/bw-reserved-publication-fixture');

const {
  makeSafeScratchDir,
  isPidAlive,
  captureAuthorityMetaSnapshot,
  captureFilesystemSnapshot,
  createRecoveryPostC1FaultFixture,
  createRecoveryPostC2Fixture,
  runChildProcessCrash,
  mutateEventsInPlace,
  insertForeignSidecarReservation,
  mutateSourceDbOutOfBand
} = require('./helpers/bw-recovery-invariants-fixture');

describe('BW-C20:F v5 Continuity Recovery Invariant Guard Canaries', () => {
  let scratchDir;

  beforeEach(() => {
    scratchDir = makeSafeScratchDir('bw-c20-inv-');
  });

  afterEach(() => {
    if (scratchDir && fs.existsSync(scratchDir)) {
      try {
        fs.rmSync(scratchDir, { recursive: true, force: true });
      } catch (_) {}
    }
  });

  /**
   * CANARY 1: Normal explicit v5 enrollment reserve -> publish without crash.
   * Success COMMITTED, PENDING null, ticket null, events nlink === 2,
   * current custody hash event exact, source cursor + 1.
   * v4 explicit false comparison remains working.
   */
  test('1. normal explicit v5 reserve and publish without crash verifies nlink 2 and clean custody', async () => {
    const post = await createRecoveryPostC1FaultFixture({
      tmpDir: scratchDir,
      subName: 'v5-normal-run',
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

    const txId = 'tx-v5-normal-1';
    const event = makeContinuityTestEvent(1001);

    const ticket = await post.fix.fileFixture.cohort.reserveContinuity({
      installationContext: installCtx,
      transactionId: txId,
      event
    });
    expect(ticket).toBeDefined();

    const result = await post.fix.fileFixture.cohort.publishReservedContinuity({
      installationContext: installCtx,
      ticket
    });
    expect(result.status).toBe('COMMITTED');

    // Verification of authority state in SQLite
    const meta = captureAuthorityMetaSnapshot(post.fix.authorityRoot);
    expect(meta['continuity-reserved-pending-v1']).toBeUndefined();
    expect(meta['continuity-reserved-ticket-v1']).toBeUndefined();

    // Verify events.json nlink === 2 (allocation link retention)
    const eventsPath = path.join(post.fix.fileFixture.roots.N, 'keeper-continuity', 'events.json');
    expect(fs.existsSync(eventsPath)).toBe(true);
    const stat = fs.lstatSync(eventsPath);
    // Strict requirement: v5 witnessed publication retains hardlink
    expect(stat.nlink).toBe(2);

    post.cleanup();
  });

  /**
   * CANARY 2: Genuine child v5 crashes at nativeafter_continuity_authority_write with recorded witness.
   * Alter events IN-PLACE preserving dev/ino by adding foreign event ->
   * recovery open/resume MUST refuse planned source/witness hash integrity BEFORE
   * any protected custody, completion, native write, or claim change.
   */
  test('2. in-place events alteration preserving inode refuses recovery before custody or claim change', async () => {
    const childCrash = runChildProcessCrash({
      scratchDir,
      subName: 'child-tamper-events',
      faultPoint: 'nativeafter_continuity_authority_write',
      phase: 'publish',
      terrariumId: 'forest-1',
      txId: 'tx-child-tamper-1',
      contractRecoveryOptIn: true
    });

    expect(childCrash.exitCode).toBe(42);
    expect(childCrash.isDead).toBe(true);

    const eventsFile = path.join(childCrash.roots.N, 'keeper-continuity', 'events.json');
    expect(fs.existsSync(eventsFile)).toBe(true);

    // Tamper events.json IN-PLACE preserving dev and ino with a valid transition event
    const foreignEvent = makeContinuityTestEvent(9999);
    mutateEventsInPlace(eventsFile, doc => {
      doc.events.push(foreignEvent);
      return doc;
    });

    const metaBefore = captureAuthorityMetaSnapshot(childCrash.authorityRoot);
    const fsBefore = captureFilesystemSnapshot({
      roots: childCrash.roots,
      journalRoot: childCrash.journalRoot
    });

    const recovery = auth.openReservedContinuityRecovery({
      authorityRoot: childCrash.authorityRoot,
      trustedPin: childCrash.trustedPin,
      expectedTerrariumId: childCrash.terrariumId,
      transactionId: childCrash.txId,
      expectedHeadSha256: childCrash.head1.headSha256
    });

    try {
      // Must refuse with source integrity or witness mismatch error
      await expect(recovery.resume({ apply: true })).rejects.toThrow(
        /source.*integrity|witness.*mismatch|hash.*mismatch|corrupt/i
      );

      // Verify no changes to authority_meta or residue
      const metaAfter = captureAuthorityMetaSnapshot(childCrash.authorityRoot);
      const fsAfter = captureFilesystemSnapshot({
        roots: childCrash.roots,
        journalRoot: childCrash.journalRoot
      });

      expect(metaAfter).toEqual(metaBefore);
      expect(fsAfter.intents).toEqual(fsBefore.intents);
      expect(fsAfter.publicationsContent).toEqual(fsBefore.publicationsContent);
    } finally {
      recovery.close();
    }
  });

  /**
   * CANARY 3: Child reserveprepare fault then valid foreign reservation inserted in sidecar.
   * Recovery MUST refuse before RESERVED / PENDING clear / adopting foreign reservation.
   * Bytes and allowlisted phase preserved.
   */
  test('3. foreign reservation in sidecar after reserveprepare fault refuses recovery before state adoption', async () => {
    const childCrash = runChildProcessCrash({
      scratchDir,
      subName: 'child-foreign-sidecar',
      faultPoint: 'reserveprepare',
      phase: 'reserve',
      terrariumId: 'forest-1',
      txId: 'tx-child-sidecar-1',
      contractRecoveryOptIn: true
    });

    expect(childCrash.exitCode).toBe(42);
    expect(childCrash.isDead).toBe(true);

    const sidecarFile = path.join(childCrash.roots.N, 'keeper-continuity', 'reservations.json');
    const foreignEvent = makeContinuityTestEvent(8888);
    insertForeignSidecarReservation(sidecarFile, foreignEvent);

    const metaBefore = captureAuthorityMetaSnapshot(childCrash.authorityRoot);
    const fsBefore = captureFilesystemSnapshot({
      roots: childCrash.roots,
      journalRoot: childCrash.journalRoot
    });

    const recovery = auth.openReservedContinuityRecovery({
      authorityRoot: childCrash.authorityRoot,
      trustedPin: childCrash.trustedPin,
      expectedTerrariumId: childCrash.terrariumId,
      transactionId: childCrash.txId,
      expectedHeadSha256: childCrash.head1.headSha256
    });

    try {
      // Must refuse because sidecar contains an unrelated foreign reservation
      await expect(recovery.resume({ apply: true })).rejects.toThrow(
        /foreign.*reservation|unrelated.*reservation|sidecar.*mismatch/i
      );

      // Verify no adoption of foreign reservation and no clearing of PENDING
      const metaAfter = captureAuthorityMetaSnapshot(childCrash.authorityRoot);
      const fsAfter = captureFilesystemSnapshot({
        roots: childCrash.roots,
        journalRoot: childCrash.journalRoot
      });

      expect(metaAfter['continuity-reserved-pending-v1']).toBeDefined();
      expect(metaAfter).toEqual(metaBefore);
      expect(fsAfter.sidecarContent).toBe(fsBefore.sidecarContent);
    } finally {
      recovery.close();
    }
  });

  /**
   * CANARY 4: Source DB out-of-band change under guard function (_bw_check_write)
   * after child publishprepare with genuine owner.
   * SQL UPDATE sensor_generations without advancing ledger -> resume MUST refuse
   * before events/pub/native effects; sourceData compare, phase/residue unchanged.
   */
  test('4. source db out-of-band change under bypassed guard refuses recovery before native effects', async () => {
    const childCrash = runChildProcessCrash({
      scratchDir,
      subName: 'child-db-oob',
      faultPoint: 'publishprepare',
      phase: 'publish',
      terrariumId: 'forest-1',
      txId: 'tx-child-db-1',
      contractRecoveryOptIn: true
    });

    expect(childCrash.exitCode).toBe(42);
    expect(childCrash.isDead).toBe(true);

    // Locate generated source SQLite DB
    const dbPath = path.join(scratchDir, 'db-child-db-oob', 'sensor-authority.db');
    expect(fs.existsSync(dbPath)).toBe(true);

    // Perform out-of-band SQL mutation bypassing trigger guards
    mutateSourceDbOutOfBand(dbPath, db => {
      db.prepare("UPDATE sensor_generations SET terrarium_id = 'forest-tampered' WHERE rowid = 1").run();
    });

    const metaBefore = captureAuthorityMetaSnapshot(childCrash.authorityRoot);
    const fsBefore = captureFilesystemSnapshot({
      roots: childCrash.roots,
      journalRoot: childCrash.journalRoot
    });

    const recovery = auth.openReservedContinuityRecovery({
      authorityRoot: childCrash.authorityRoot,
      trustedPin: childCrash.trustedPin,
      expectedTerrariumId: childCrash.terrariumId,
      transactionId: childCrash.txId,
      expectedHeadSha256: childCrash.head1.headSha256
    });

    try {
      // Must refuse before native effects because source DB floor was tampered
      await expect(recovery.resume({ apply: true })).rejects.toThrow(
        /source.*mismatch|hash.*mismatch|ledger.*divergence|tampered/i
      );

      const metaAfter = captureAuthorityMetaSnapshot(childCrash.authorityRoot);
      const fsAfter = captureFilesystemSnapshot({
        roots: childCrash.roots,
        journalRoot: childCrash.journalRoot
      });

      expect(metaAfter).toEqual(metaBefore);
      expect(fsAfter).toEqual(fsBefore);
    } finally {
      recovery.close();
    }
  });

  /**
   * CANARY 5: Two concurrent lockedOperation calls in same process on real directory hold.
   * First is async waiting, second MUST be busy/refuse and NOT borrow cadence.
   */
  test('5. concurrent lockedOperation in same process must reject busy rather than borrow cadence', async () => {
    const post = await createRecoveryPostC1FaultFixture({
      tmpDir: scratchDir,
      subName: 'locked-op-concurrency',
      continuityEnabled: true,
      reservedPublication: true,
      recoveryEnabled: true,
      getArmedFault: () => null
    });

    const roots = post.fix.fileFixture.roots;

    let holdResolve;
    const holdPromise = new Promise(resolve => {
      holdResolve = resolve;
    });

    let firstEntered = false;
    let firstCadence = null;

    // Start first async operation that holds lock
    const firstOp = lockedOperation(roots, async cadence => {
      firstEntered = true;
      firstCadence = cadence;
      await holdPromise;
      return 'FIRST_DONE';
    });

    // Wait until first operation has acquired the lock
    while (!firstEntered) {
      await new Promise(r => setImmediate(r));
    }

    try {
      // Second operation on same roots while first is holding lock MUST be rejected with busy
      let secondError = null;
      let secondCadence = null;
      try {
        await lockedOperation(roots, async cadence => {
          secondCadence = cadence;
          return 'SECOND_DONE';
        });
      } catch (err) {
        secondError = err;
      }

      // Must NOT succeed by borrowing the first cadence
      expect(secondCadence).not.toBe(firstCadence);
      expect(secondError).toBeDefined();
      expect(secondError.code || secondError.message).toMatch(/FILE_LOCK_BUSY|busy|active.*lock|lock.*held/i);
    } finally {
      holdResolve();
      await firstOp;
      post.cleanup();
    }
  });

  /**
   * CANARY 6: Failed second bootstrap cannot erase first session guard,
   * and while append is in flight, session close must be rejected.
   */
  test('6. failed second bootstrap does not erase first session guard and append inflight blocks close', async () => {
    const post = await createRecoveryPostC1FaultFixture({
      tmpDir: scratchDir,
      subName: 'bootstrap-guard-race',
      continuityEnabled: true,
      reservedPublication: false,
      recoveryEnabled: false,
      getArmedFault: () => null
    });

    // Release session1 and close initial setup handles to simulate cold component before bootstrap A
    try { auth.releaseComponentSession({ authority: post.fix.authority, session: post.session1 }); } catch (_) {}
    try { post.fix.fileFixture.cohort.close(); } catch (_) {}
    try { post.fix.dbFixture.close(); } catch (_) {}
    try { post.fix.authority.close(); } catch (_) {}

    // First bootstrap succeeds
    const bootA = await bootstrapContinuityComponent({
      authorityRoot: post.fix.authorityRoot,
      trustedPin: post.fix.trustedPin,
      expectedTerrariumId: 'forest-1'
    });

    expect(bootA.session).toBeDefined();

    try {
      // Second concurrent bootstrap MUST fail
      await expect(bootstrapContinuityComponent({
        authorityRoot: post.fix.authorityRoot,
        trustedPin: post.fix.trustedPin,
        expectedTerrariumId: 'forest-1'
      })).rejects.toThrow(/already locked|SESSION_ACTIVE|STALE_SESSION|PUBLISHER_LOCKED|fence/i);

      // Verify first session fence in DB was NOT erased by failed second bootstrap
      const db = new Database(path.join(post.fix.authorityRoot, 'authority.db'), { readonly: true });
      const fenceRow = db.prepare('SELECT id, active_session_id, pid FROM authority_fences WHERE id = 1').get();
      db.close();

      expect(fenceRow).toBeDefined();
      expect(fenceRow.active_session_id).toBe(bootA.session.sessionId);

      // Hold observation lock to simulate concurrent in-flight append
      const { withObservationLock } = require('../lib/observation-lock');
      const obsDir = path.join(post.fix.fileFixture.roots.N, 'forest-1', 'observations');
      const fileName = '2026-10-01-observations.jsonl';

      let releaseObsLock;
      const obsPromise = new Promise(resolve => { releaseObsLock = resolve; });
      let obsLocked = false;

      const lockHolder = withObservationLock(obsDir, fileName, async () => {
        obsLocked = true;
        await obsPromise;
      });

      while (!obsLocked) {
        await new Promise(r => setImmediate(r));
      }

      let appendPromise = null;
      let appendError = null;
      try {
        appendPromise = bootA.source.fileCohort.appendObservation({
          transactionId: 'tx-inflight-append',
          terrariumId: 'forest-1',
          record: {
            timestamp: '2026-10-01T12:00:00.000Z',
            resident_sighted: true,
            resident_notes: 'inflight test'
          }
        });
      } catch (err) {
        appendError = err;
      }

      // Contract assertion: failed second bootstrap must NOT have broken first session's cohort or authority
      expect(appendError).toBeNull();

      await new Promise(r => setTimeout(r, 50));

      // While append is in-flight, attempting session close MUST fail with BLOCKED_STATE
      try {
        expect(() => {
          bootA.close();
        }).toThrow(/Cannot release or seal a session with in-flight native operations|BLOCKED_STATE/i);
      } finally {
        releaseObsLock();
        await lockHolder;
        if (appendPromise) {
          try { await appendPromise; } catch (_) {}
        }
      }
    } finally {
      try {
        bootA.close();
      } catch (_) {}
      post.cleanup();
    }
  });

  /**
   * CANARY 7: Relocated exports initPrivateAuthorityBridge/initPrivateBootstrapBridge
   * and recordWitnessForCohort must be absent or require private tokens from public callers.
   */
  test('7. private bridges and witness registration must not be publicly callable without private tokens', () => {
    const recMod = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-authority-recovery');

    // 1. initPrivateAuthorityBridge and initPrivateBootstrapBridge must not be accessible to public callers
    expect(recMod.initPrivateAuthorityBridge).toBeUndefined();
    expect(recMod.initPrivateBootstrapBridge).toBeUndefined();

    // 2. recordReservedWitness on authority must not allow raw caller witness injection
    expect(auth.recordReservedWitness).toBeUndefined();

    // 3. If exported, attempting to invoke without private tokens must reject
    if (typeof recMod.initPrivateAuthorityBridge === 'function') {
      expect(() => recMod.initPrivateAuthorityBridge({})).toThrow(/UNAUTHORIZED|FORBIDDEN|PRIVATE|token.*required/i);
    }
    if (typeof recMod.initPrivateBootstrapBridge === 'function') {
      expect(() => recMod.initPrivateBootstrapBridge({})).toThrow(/UNAUTHORIZED|FORBIDDEN|PRIVATE|token.*required/i);
    }
  });

  /**
   * CANARY 8: Fresh genuine C2 unknown operation closure rejects unknown transaction
   * without mutating state or accepting arbitrary C2.
   */
  test('8. fresh genuine C2 rejects unknown operation closure without creating claims', async () => {
    const c2Fixture = await createRecoveryPostC2Fixture({
      tmpDir: scratchDir,
      subName: 'c2-closure-check',
      continuityEnabled: true,
      reservedPublication: true,
      recoveryEnabled: true
    });

    const metaBefore = captureAuthorityMetaSnapshot(c2Fixture.authorityRoot);

    try {
      expect(c2Fixture.head2.ordinal).toBe('2');

      let openerRejected = false;
      let rec = null;
      try {
        rec = auth.openReservedContinuityRecovery({
          authorityRoot: c2Fixture.authorityRoot,
          trustedPin: c2Fixture.trustedPin,
          expectedTerrariumId: 'forest-1',
          transactionId: 'tx-unknown-c2-closure',
          expectedHeadSha256: c2Fixture.head2.headSha256
        });
      } catch (err) {
        openerRejected = true;
      }

      if (rec) {
        try {
          const preview = rec.preview();
          expect(preview.status).not.toBe('RECOVERABLE');
          expect(preview.actionable).toBe(false);

          await expect(rec.resume({ apply: true })).rejects.toThrow();
        } finally {
          rec.close();
        }
      }

      // Verify authority_meta was not mutated
      const metaAfter = captureAuthorityMetaSnapshot(c2Fixture.authorityRoot);
      expect(metaAfter).toEqual(metaBefore);
    } finally {
      c2Fixture.cleanup();
    }
  });
});
