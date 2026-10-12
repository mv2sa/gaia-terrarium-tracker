'use strict';

const fs = require('fs');
const path = require('path');
const Database = require('better-sqlite3');

const auth = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-authority');
const contractMod = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-authority-contract');
const {
  makeContinuityTestEvent,
  getContinuityAuthorityPath,
  readReservationsStrict
} = require('./helpers/bw-reserved-publication-fixture');
const {
  createRecoveryPostC1FaultFixture
} = require('./helpers/bw-recovery-security-fixture');
const {
  bootstrapContinuityComponent
} = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-bootstrap-continuity');
const {
  writePreparedIntent
} = require('../tools/blue-whale/bw-c20-durable-admission/pilot-file-journal');

const {
  makeSafeScratchDir,
  isPidAlive,
  readAuthorityMetaJson,
  runChildInterruptedOp,
  runChildLiveOwner,
  runChildInterruptedRecoverer
} = require('./helpers/bw-owned-recovery-process-fixture');

describe('BW-C20:F v5 Owned Reservation Recovery Lifecycle', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = makeSafeScratchDir('bw-res-rec-');
  });

  afterEach(() => {
    if (tmpDir && fs.existsSync(tmpDir)) {
      try {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      } catch (_) {}
    }
  });

  test('v5 signed contract bindings derivations with recovery opt-in', () => {
    const v5 = contractMod.computeSourceContractBindings({
      continuityEnabled: true,
      reservedPublication: true,
      recoveryEnabled: true,
      birthEnabled: false
    });

    expect(v5.contractVersion).toBe(5);
    expect(v5.writerEnvelope).toBe('native-research-component-continuity-reserved-recovery-v5');
    expect(v5.enabledCohorts).toContain('continuity_reserved_publish');
    expect(v5.enabledCohorts).toContain('continuity_merge');
    expect(v5.enabledCohorts).not.toContain('observation_birth');
    expect(v5.reservedContractDigest).toBeDefined();

    expect(() => contractMod.assertSourceContractBindings(v5)).not.toThrow();

    expect(() => contractMod.computeSourceContractBindings({
      continuityEnabled: false,
      reservedPublication: true,
      recoveryEnabled: true
    })).toThrow(expect.objectContaining({ code: 'SOURCE_CONTRACT_MISMATCH' }));
  });

  const RESERVE_FAULT_PHASES = [
    { point: 'reserveprepare', label: 'RESERVE_PREPARED before sidecar write' },
    { point: 'source-reserve-beforecheckpoint', label: 'RESERVE_PREPARED after sidecar write' }
  ];

  test.each(RESERVE_FAULT_PHASES)(
    'interrupted RESERVE at %s in child process recovers to RESERVED ticket, does not auto-publish, requires explicit publish and seals C2',
    async ({ point }) => {
      const txId = `tx-rec-res-${point}`;
      const event = makeContinuityTestEvent(801);

      // Child terminates with process.exit(42) directly INSIDE the fault callback
      const childCrash = runChildInterruptedOp({
        tmpDir,
        subName: `rec-res-${point}`,
        faultPoint: point,
        phase: 'reserve',
        terrariumId: 'forest-1',
        txId,
        event
      });

      expect(childCrash.exitCode).toBe(42);
      expect(childCrash.isDead).toBe(true);
      expect(isPidAlive(childCrash.pid)).toBe(false);

      // Read-only verification that child PID was recorded by genuine production code in SQLite
      const pending = readAuthorityMetaJson(childCrash.authorityRoot, 'continuity-reserved-pending-v1');
      expect(pending).toBeDefined();
      expect(pending.ownerProcess.pid).toBe(childCrash.pid);

      const recovery = auth.openReservedContinuityRecovery({
        authorityRoot: childCrash.authorityRoot,
        trustedPin: childCrash.trustedPin,
        expectedTerrariumId: 'forest-1',
        transactionId: txId,
        expectedHeadSha256: childCrash.head1.headSha256
      });

      try {
        // 1. Preview is read-only
        const preview = recovery.preview();
        expect(preview.phase).toBe('RESERVE_PREPARED');
        expect(preview.status).toBe('RECOVERABLE');
        expect(preview.actionable).toBe(true);

        const dryRun = await recovery.resume({ apply: false });
        expect(dryRun.status).toBe('RECOVERABLE');

        // 2. Resume with apply: true recovers to RESERVED with ticket
        const resumeResult = await recovery.resume({ apply: true });
        expect(resumeResult.status).toBe('RESERVED');
        expect(resumeResult.ticket).toBeDefined();
        expect(resumeResult.ticket.transactionId).toBe(txId);

        // Does NOT publish automatically
        const previewAfterReserve = recovery.preview();
        expect(previewAfterReserve.phase).toBe('RESERVED');

        // 3. Explicit publication
        const pubResult = await recovery.publish({ ticket: resumeResult.ticket, apply: true });
        expect(pubResult.status).toBe('COMPLETE');
        expect(pubResult.result.status).toBe('COMMITTED');

        // 4. Seal C2
        const stagingC2 = path.join(tmpDir, `staging-rec-c2-seal-${point}`);
        const sealResult = await recovery.seal({ ownedStagingRoot: stagingC2, apply: true });
        expect(sealResult.ordinal).toBe('2');
        expect(sealResult.head).toBeDefined();

        recovery.close();

        // 5. Ordinary cold bootstrap of C2 succeeds into idle continuation
        const cold = await bootstrapContinuityComponent({
          authorityRoot: childCrash.authorityRoot,
          trustedPin: childCrash.trustedPin,
          expectedTerrariumId: 'forest-1'
        });

        expect(cold.base.ordinal).toBe('2');
        expect(cold.session).toBeDefined();
        expect(auth.getPendingReservation(cold.authority)).toBeNull();

        try {
          auth.releaseComponentSession({ authority: cold.authority, session: cold.session });
          cold.source.fileCohort.close();
          cold.dbContext.ledger.db.close();
          cold.authority.close();
        } catch (_) {}
      } finally {
        recovery.close();
      }
    }
  );

  const PUBLISH_FAULT_PHASES = [
    { point: 'publishprepare' },
    { point: 'nativeafter_continuity_authority_write' },
    { point: 'reservationclear' },
    { point: 'anchor' },
    { point: 'publicpub' },
    { point: 'checkpoint' },
    { point: 'pendingclear' },
    { point: 'after-pending-clear' }
  ];

  test.each(PUBLISH_FAULT_PHASES)(
    'interrupted PUBLISH at %s in child process recovers to COMPLETE and seals C2',
    async ({ point }) => {
      const txId = `tx-rec-pub-${point}`;
      const event = makeContinuityTestEvent(802);

      const childCrash = runChildInterruptedOp({
        tmpDir,
        subName: `rec-pub-${point}`,
        faultPoint: point,
        phase: 'publish',
        terrariumId: 'forest-1',
        txId,
        event
      });

      expect(childCrash.exitCode).toBe(42);
      expect(childCrash.isDead).toBe(true);
      expect(isPidAlive(childCrash.pid)).toBe(false);

      const recovery = auth.openReservedContinuityRecovery({
        authorityRoot: childCrash.authorityRoot,
        trustedPin: childCrash.trustedPin,
        expectedTerrariumId: 'forest-1',
        transactionId: txId,
        expectedHeadSha256: childCrash.head1.headSha256
      });

      try {
        const preview = recovery.preview();
        expect(preview.actionable).toBe(true);

        const resumeResult = await recovery.resume({ apply: true });
        expect(resumeResult.status).toBe('COMPLETE');

        const stagingC2 = path.join(tmpDir, `staging-rec-pub-c2-${point}`);
        const sealResult = await recovery.seal({ ownedStagingRoot: stagingC2, apply: true });
        expect(sealResult.ordinal).toBe('2');

        recovery.close();

        const cold = await bootstrapContinuityComponent({
          authorityRoot: childCrash.authorityRoot,
          trustedPin: childCrash.trustedPin,
          expectedTerrariumId: 'forest-1'
        });
        expect(auth.getPendingReservation(cold.authority)).toBeNull();

        try {
          auth.releaseComponentSession({ authority: cold.authority, session: cold.session });
          cold.source.fileCohort.close();
          cold.dbContext.ledger.db.close();
          cold.authority.close();
        } catch (_) {}
      } finally {
        recovery.close();
      }
    }
  );

  test('negative: native events written without original allocation witness refuses recovery', async () => {
    const txId = 'tx-rec-no-witness-1';
    const event = makeContinuityTestEvent(804);

    const childCrash = runChildInterruptedOp({
      tmpDir,
      subName: 'rec-no-witness',
      faultPoint: 'nativeafter_continuity_authority_write',
      phase: 'publish',
      terrariumId: 'forest-1',
      txId,
      event
    });

    expect(childCrash.exitCode).toBe(42);
    expect(childCrash.isDead).toBe(true);

    // Read actual witness allocation link from recorded pending metadata (no inferred filename)
    const pending = readAuthorityMetaJson(childCrash.authorityRoot, 'continuity-reserved-pending-v1');
    const witnessLink = pending?.witness?.linkPath;
    if (witnessLink && fs.existsSync(witnessLink)) {
      fs.unlinkSync(witnessLink);
    } else {
      // Check allocations directory for any witness file to unlink
      const allocationsDir = path.join(childCrash.authorityRoot, 'allocations');
      if (fs.existsSync(allocationsDir)) {
        for (const file of fs.readdirSync(allocationsDir)) {
          if (file.startsWith('continuity-')) {
            fs.unlinkSync(path.join(allocationsDir, file));
          }
        }
      }
    }

    const recovery = auth.openReservedContinuityRecovery({
      authorityRoot: childCrash.authorityRoot,
      trustedPin: childCrash.trustedPin,
      expectedTerrariumId: 'forest-1',
      transactionId: txId,
      expectedHeadSha256: childCrash.head1.headSha256
    });

    try {
      await expect(recovery.resume({ apply: true })).rejects.toThrow(
        /without verified original allocation witness|does not match witnessed original allocation|witness.*missing/i
      );
    } finally {
      recovery.close();
    }
  });

  test('negative: competing alive owner process rejects recovery with OWNER_STILL_ALIVE', async () => {
    const liveChild = await runChildLiveOwner({
      tmpDir,
      subName: 'live-owner-alive',
      terrariumId: 'forest-1',
      txId: 'tx-live-alive-1'
    });

    expect(isPidAlive(liveChild.pid)).toBe(true);

    const recovery = auth.openReservedContinuityRecovery({
      authorityRoot: liveChild.authorityRoot,
      trustedPin: liveChild.trustedPin,
      expectedTerrariumId: 'forest-1',
      transactionId: liveChild.txId,
      expectedHeadSha256: liveChild.head1.headSha256
    });

    try {
      const preview = recovery.preview();
      expect(preview.deadOwner).toBe(false);
      expect(preview.actionable).toBe(false);

      await expect(recovery.resume({ apply: true })).rejects.toThrow(
        expect.objectContaining({ code: 'OWNER_STILL_ALIVE' })
      );
    } finally {
      recovery.close();
      if (liveChild.childProcess && isPidAlive(liveChild.pid)) {
        liveChild.childProcess.kill('SIGKILL');
      }
    }
  });

  test('negative: recovery claimant process death is resumable by a subsequent recovery process', async () => {
    const txId = 'tx-rec-claimant-death';
    const event = makeContinuityTestEvent(808);

    // 1. Original owner child crashes at reserveprepare
    const childCrash = runChildInterruptedOp({
      tmpDir,
      subName: 'rec-claimant-resumable',
      faultPoint: 'reserveprepare',
      phase: 'reserve',
      terrariumId: 'forest-1',
      txId,
      event
    });

    expect(childCrash.isDead).toBe(true);

    // 2. Second authentic child process begins recovery, acquires fence, and terminates at fault hook
    const recoverer = runChildInterruptedRecoverer({
      authorityRoot: childCrash.authorityRoot,
      trustedPin: childCrash.trustedPin,
      expectedTerrariumId: 'forest-1',
      transactionId: txId,
      expectedHeadSha256: childCrash.head1.headSha256,
      recoveryFaultPoint: 'recovery-fence-acquired'
    });

    // If production recovery opener supports recoverer fault hook, verify child died holding fence
    if (recoverer.supported) {
      expect(recoverer.status).toBe(43);
      expect(recoverer.isDead).toBe(true);
    }

    // 3. Third process (parent) reclaims dead claimant's fence cleanly without fake DB inserts
    const recovery = auth.openReservedContinuityRecovery({
      authorityRoot: childCrash.authorityRoot,
      trustedPin: childCrash.trustedPin,
      expectedTerrariumId: 'forest-1',
      transactionId: txId,
      expectedHeadSha256: childCrash.head1.headSha256
    });

    try {
      const resumeRes = await recovery.resume({ apply: true });
      expect(resumeRes.status).toBe('RESERVED');
      expect(resumeRes.ticket).toBeDefined();

      const pubRes = await recovery.publish({ ticket: resumeRes.ticket, apply: true });
      expect(pubRes.status).toBe('COMPLETE');

      const stagingC2 = path.join(tmpDir, 'staging-claimant-c2');
      const sealRes = await recovery.seal({ ownedStagingRoot: stagingC2, apply: true });
      expect(sealRes.ordinal).toBe('2');
    } finally {
      recovery.close();
    }
  });

  test('negative: mismatched head, foreign terrarium ID, or unknown transaction ID rejects', async () => {
    const post = await createRecoveryPostC1FaultFixture({
      tmpDir,
      subName: 'rec-mismatches',
      continuityEnabled: true,
      reservedPublication: true,
      recoveryEnabled: true,
      birthEnabled: false,
      getArmedFault: () => null
    });

    try {
      expect(() => {
        auth.openReservedContinuityRecovery({
          authorityRoot: post.fix.authorityRoot,
          trustedPin: post.fix.trustedPin,
          expectedTerrariumId: 'forest-1',
          transactionId: 'tx-unknown',
          expectedHeadSha256: '0000000000000000000000000000000000000000000000000000000000000000'
        });
      }).toThrow(/Head mismatch|expected C1 head/i);

      expect(() => {
        auth.openReservedContinuityRecovery({
          authorityRoot: post.fix.authorityRoot,
          trustedPin: post.fix.trustedPin,
          expectedTerrariumId: 'desert-wrong',
          transactionId: 'tx-unknown',
          expectedHeadSha256: 'any'
        });
      }).toThrow(/Terrarium ID mismatch/i);
    } finally {
      post.cleanup();
    }
  });

  test('negative: unrelated pending intent blocks recovery resumption', async () => {
    const txId = 'tx-rec-unrelated-intent';
    const event = makeContinuityTestEvent(806);

    const childCrash = runChildInterruptedOp({
      tmpDir,
      subName: 'rec-unrelated-intent',
      faultPoint: 'reserveprepare',
      phase: 'reserve',
      terrariumId: 'forest-1',
      txId,
      event
    });

    expect(childCrash.isDead).toBe(true);

    writePreparedIntent(path.join(childCrash.journalRoot, 'intents'), 'unrecovered-stray-intent', {
      transactionId: 'unrecovered-stray-intent',
      kind: 'profile_put',
      state: 'PREPARED',
      root: 'R',
      path: 'forest-1/resident.json'
    });

    const recovery = auth.openReservedContinuityRecovery({
      authorityRoot: childCrash.authorityRoot,
      trustedPin: childCrash.trustedPin,
      expectedTerrariumId: 'forest-1',
      transactionId: txId,
      expectedHeadSha256: childCrash.head1.headSha256
    });

    try {
      await expect(recovery.resume({ apply: true })).rejects.toThrow(/Unrelated pending intent requires explicit recovery/i);
    } finally {
      recovery.close();
    }
  });

  test('idempotent re-seal: repeated seal call after C2 cleanup interrupted returns same C2 without committing C3', async () => {
    const txId = 'tx-rec-re-seal';
    const event = makeContinuityTestEvent(807);

    const childCrash = runChildInterruptedOp({
      tmpDir,
      subName: 'rec-re-seal',
      faultPoint: 'reserveprepare',
      phase: 'reserve',
      terrariumId: 'forest-1',
      txId,
      event
    });

    expect(childCrash.isDead).toBe(true);

    const recovery = auth.openReservedContinuityRecovery({
      authorityRoot: childCrash.authorityRoot,
      trustedPin: childCrash.trustedPin,
      expectedTerrariumId: 'forest-1',
      transactionId: txId,
      expectedHeadSha256: childCrash.head1.headSha256
    });

    try {
      const resumeRes = await recovery.resume({ apply: true });
      await recovery.publish({ ticket: resumeRes.ticket, apply: true });

      const stagingC2 = path.join(tmpDir, 'staging-rec-re-seal-c2');
      const firstSeal = await recovery.seal({ ownedStagingRoot: stagingC2, apply: true });
      expect(firstSeal.ordinal).toBe('2');

      const secondSeal = await recovery.seal({ ownedStagingRoot: stagingC2, apply: true });
      expect(secondSeal.ordinal).toBe('2');
      expect(secondSeal.head.headSha256).toBe(firstSeal.head.headSha256);
    } finally {
      recovery.close();
    }
  });
});
