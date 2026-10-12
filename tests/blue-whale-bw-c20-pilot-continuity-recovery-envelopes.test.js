'use strict';

const fs = require('fs');
const path = require('path');
const Database = require('better-sqlite3');

const auth = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-authority');
const { bootstrapContinuityComponent } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-bootstrap-continuity');
const { bootstrapBirthComponent } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-bootstrap-birth');
const { parsePilotPublicationsLogStrict } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-file-journal');
const { databaseStateHash } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-recovery-source');

const {
  makeScratchDir,
  isPidAlive,
  readMetaJson,
  readEnrollmentContract,
  runEnvelopeChild,
  runEnvelopeRecoverer,
  captureAuthorityMetaSnapshot,
  CONTINUITY,
  PENDING,
  TICKET
} = require('./helpers/bw-recovery-envelope-fixture');

const OWNED_EVENT_ID = '00000000-0000-4000-8000-000000000301';

function eventsOf(roots) {
  const raw = fs.readFileSync(path.join(roots.N, 'keeper-continuity', 'events.json'), 'utf8');
  return JSON.parse(raw).events;
}

function publicationSequence(journalRoot) {
  const parsed = parsePilotPublicationsLogStrict(path.join(journalRoot, 'publications', 'publications.jsonl'));
  return parsed.lastSequence;
}

function sourceDatabaseHash(dbPath) {
  const db = new Database(dbPath, { readonly: true });
  try { return databaseStateHash(db); } finally { db.close(); }
}

function linkBytesSha(linkPath) {
  return require('crypto').createHash('sha256').update(fs.readFileSync(linkPath)).digest('hex');
}

describe('BW-C20:F v5 Owned Recovery Envelope Evidence', () => {
  let tmpDir;

  beforeEach(() => { tmpDir = makeScratchDir('bw-env-'); });
  afterEach(() => {
    if (tmpDir && fs.existsSync(tmpDir)) {
      try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) {}
    }
  });

  /**
   * CASE 1: nonempty C1 (native completed publication, version >= 1), then a new
   * owned v5 op crashes at publishprepare. Fresh recovery resumes and seals C2.
   * C1 anchor bytes retained at old inode; C2 is a new inode with only the owned
   * event appended; file cursor +1; DB unchanged; ordinary cold bootstrap idle.
   */
  test('1. nonempty C1 owned v5 publish fault recovers and seals C2 preserving C1 anchor bytes', async () => {
    const txId = 'tx-env-case1';
    const child = runEnvelopeChild({
      tmpDir, subName: 'case1', phase: 'publish', faultPoint: 'publishprepare', txId
    });

    expect(child.exitCode).toBe(42);
    expect(child.isDead).toBe(true);
    expect(isPidAlive(child.pid)).toBe(false);

    // Original owner identity recorded by genuine production code (read-only)
    const pending = readMetaJson(child.authorityRoot, PENDING);
    expect(pending).toBeDefined();
    expect(pending.ownerProcess.pid).toBe(child.pid);

    // C1 is a nonempty native continuity publication at version 1
    const c1 = readMetaJson(child.authorityRoot, CONTINUITY);
    expect(c1).toBeDefined();
    expect(c1.version).toBe('1');
    expect(c1.present).toBe(true);
    expect(eventsOf(child.roots).map(e => e.event_id)).toEqual([
      '00000000-0000-4000-8000-000000000101',
      '00000000-0000-4000-8000-000000000102'
    ]);
    const c1Seq = publicationSequence(child.journalRoot);
    expect(BigInt(c1Seq) >= 1n).toBe(true);

    const c1Link = c1.allocation.linkPath;
    const c1Ino = String(c1.allocation.ino);
    const c1Sha = c1.allocation.sha256;
    expect(fs.existsSync(c1Link)).toBe(true);
    expect(String(fs.lstatSync(c1Link).ino)).toBe(c1Ino);

    const dbHashBefore = sourceDatabaseHash(child.dbPath);

    const staging = path.join(tmpDir, 'staging-case1');
    const recovery = auth.openReservedContinuityRecovery({
      authorityRoot: child.authorityRoot, trustedPin: child.trustedPin,
      expectedTerrariumId: 'forest-1', transactionId: txId, expectedHeadSha256: child.head1.headSha256
    });

    try {
      const preview = recovery.preview();
      expect(preview.phase).toBe('PUBLISH_PREPARED');
      expect(preview.actionable).toBe(true);

      const resumeResult = await recovery.resume({ apply: true });
      expect(resumeResult.status).toBe('COMPLETE');

      const sealResult = await recovery.seal({ ownedStagingRoot: staging, apply: true });
      expect(sealResult.ordinal).toBe('2');
    } finally {
      recovery.close();
    }

    // C2 is a NEW inode (not the C1 inode) with only the owned event appended
    const c2 = readMetaJson(child.authorityRoot, CONTINUITY);
    expect(c2.version).toBe('2');
    expect(String(c2.allocation.ino)).not.toBe(c1Ino);
    expect(eventsOf(child.roots).map(e => e.event_id)).toEqual([
      '00000000-0000-4000-8000-000000000101',
      '00000000-0000-4000-8000-000000000102',
      OWNED_EVENT_ID
    ]);

    // File cursor advanced by exactly one publication
    expect(publicationSequence(child.journalRoot)).toBe(String(BigInt(c1Seq) + 1n));

    // C1 original anchor bytes remain exact at the old inode
    expect(fs.existsSync(c1Link)).toBe(true);
    expect(String(fs.lstatSync(c1Link).ino)).toBe(c1Ino);
    expect(linkBytesSha(c1Link)).toBe(c1Sha);

    // Source DB table state unchanged by recovery
    expect(sourceDatabaseHash(child.dbPath)).toBe(dbHashBefore);

    // Ordinary cold bootstrap settles into idle continuation at C2
    const cold = await bootstrapContinuityComponent({
      authorityRoot: child.authorityRoot, trustedPin: child.trustedPin, expectedTerrariumId: 'forest-1'
    });
    expect(cold.base.ordinal).toBe('2');
    expect(auth.getPendingReservation(cold.authority)).toBeNull();
    try {
      auth.releaseComponentSession({ authority: cold.authority, session: cold.session });
      cold.source.fileCohort.close();
      cold.dbContext.ledger.db.close();
      cold.authority.close();
    } catch (_) {}
  });

  /**
   * CASE 2: same envelope with birthEnabled=true AND recoveryEnabled=true.
   * Signed v5 enrollment declares both policies; a reserved publish fault after
   * the native events write is recovered and sealed preserving the birth policy.
   */
  test('2. birthEnabled and recoveryEnabled v5 envelope recovers and seals preserving birth policy', async () => {
    const txId = 'tx-env-case2';
    const child = runEnvelopeChild({
      tmpDir, subName: 'case2', birthEnabled: true, phase: 'publish',
      faultPoint: 'nativeafter_continuity_authority_write', txId
    });

    expect(child.exitCode).toBe(42);
    expect(child.isDead).toBe(true);

    // Signed v5 enrollment declares both observation_birth and continuity_reserved_publish
    const enrollment = readEnrollmentContract(child.authorityRoot);
    expect(enrollment.contractVersion).toBe(5);
    expect(enrollment.enabledCohorts).toContain('observation_birth');
    expect(enrollment.enabledCohorts).toContain('continuity_reserved_publish');

    const staging = path.join(tmpDir, 'staging-case2');
    const recovery = auth.openReservedContinuityRecovery({
      authorityRoot: child.authorityRoot, trustedPin: child.trustedPin,
      expectedTerrariumId: 'forest-1', transactionId: txId, expectedHeadSha256: child.head1.headSha256
    });

    try {
      const preview = recovery.preview();
      expect(preview.actionable).toBe(true);

      const resumeResult = await recovery.resume({ apply: true });
      expect(resumeResult.status).toBe('COMPLETE');

      // Restricted recovery seal must preserve the optional birth policy
      const sealResult = await recovery.seal({ ownedStagingRoot: staging, apply: true });
      expect(sealResult.ordinal).toBe('2');
    } finally {
      recovery.close();
    }

    // Cold bootstrap must remain birth-flagged at C2
    const cold = await bootstrapBirthComponent({
      authorityRoot: child.authorityRoot, trustedPin: child.trustedPin, expectedTerrariumId: 'forest-1'
    });
    expect(cold.base.ordinal).toBe('2');
    try {
      auth.releaseComponentSession({ authority: cold.authority, session: cold.session });
      cold.source.fileCohort.close();
      cold.dbContext.ledger.db.close();
      cold.authority.close();
    } catch (_) {}
  });

  /**
   * CASE 3: a fresh recovery opener after a sealed owned C2 accepts only that
   * transaction/C1 head; preview is COMPLETE; seal returns the SAME C2 without a
   * third cut. Foreign unknown transactions on the same C1/C2 are rejected.
   */
  test('3. fresh recovery opener after sealed C2 returns same C2 and rejects foreign unknown transaction', async () => {
    const txId = 'tx-env-case3';
    const child = runEnvelopeChild({
      tmpDir, subName: 'case3', phase: 'publish', faultPoint: 'publishprepare', txId
    });
    expect(child.isDead).toBe(true);

    const staging = path.join(tmpDir, 'staging-case3');
    const first = auth.openReservedContinuityRecovery({
      authorityRoot: child.authorityRoot, trustedPin: child.trustedPin,
      expectedTerrariumId: 'forest-1', transactionId: txId, expectedHeadSha256: child.head1.headSha256
    });
    let firstHead;
    try {
      await first.resume({ apply: true });
      const s1 = await first.seal({ ownedStagingRoot: staging, apply: true });
      expect(s1.ordinal).toBe('2');
      firstHead = s1.head.headSha256;
    } finally {
      first.close();
    }
    const c2AfterFirst = readMetaJson(child.authorityRoot, CONTINUITY);
    const seqAfterFirst = publicationSequence(child.journalRoot);

    // Fresh opaque handle (all prior handles closed) accepts only the same transaction
    const fresh = auth.openReservedContinuityRecovery({
      authorityRoot: child.authorityRoot, trustedPin: child.trustedPin,
      expectedTerrariumId: 'forest-1', transactionId: txId, expectedHeadSha256: child.head1.headSha256
    });
    try {
      const preview = fresh.preview();
      expect(preview.phase).toBe('COMPLETE');
      expect(preview.status).toBe('COMPLETE');
      expect(preview.isSealedC2).toBe(true);

      const s2 = await fresh.seal({ ownedStagingRoot: staging, apply: true });
      expect(s2.ordinal).toBe('2');
      expect(s2.head.headSha256).toBe(firstHead);
    } finally {
      fresh.close();
    }

    // No third cut / source change / anchor change
    const c2AfterFresh = readMetaJson(child.authorityRoot, CONTINUITY);
    expect(c2AfterFresh.version).toBe('2');
    expect(c2AfterFresh.allocation.ino).toBe(c2AfterFirst.allocation.ino);
    expect(publicationSequence(child.journalRoot)).toBe(seqAfterFirst);

    // Foreign unknown transaction on the same C1/C2 is rejected (no ordinal hack)
    let foreignRejected = false;
    try {
      const foreign = auth.openReservedContinuityRecovery({
        authorityRoot: child.authorityRoot, trustedPin: child.trustedPin,
        expectedTerrariumId: 'forest-1', transactionId: 'tx-foreign-unknown', expectedHeadSha256: child.head1.headSha256
      });
      try {
        await foreign.seal({ ownedStagingRoot: staging, apply: true });
      } catch (err) {
        foreignRejected = true;
        expect(err.message).toMatch(/not this operation's exact owned C2|Head mismatch|successor/i);
      } finally {
        foreign.close();
      }
    } catch (err) {
      foreignRejected = true;
      expect(err.message).toMatch(/not this operation's exact owned C2|Head mismatch|successor/i);
    }
    expect(foreignRejected).toBe(true);
  });

  /**
   * CASE 4: the original recoverer exits at 'recovery-after-seal' inside the actual
   * seal, so C2 is committed but the recovery fence/journal claim remain held by the
   * dead process. A fresh opener + seal cleans up only its own claim/token, returns
   * the same C2, and cold bootstrap succeeds. No manual authority claims inserted.
   */
  test('4. recoverer death after seal is cleaned up by a fresh opener without a third cut', async () => {
    const txId = 'tx-env-case4';
    const child = runEnvelopeChild({
      tmpDir, subName: 'case4', phase: 'publish', faultPoint: 'publishprepare', txId
    });
    expect(child.isDead).toBe(true);

    const staging = path.join(tmpDir, 'staging-case4');
    const recoverer = runEnvelopeRecoverer({
      authorityRoot: child.authorityRoot, trustedPin: child.trustedPin, transactionId: txId,
      expectedHeadSha256: child.head1.headSha256, ownedStagingRoot: staging,
      recoveryFaultPoint: 'recovery-after-seal'
    });

    // Production must accept the recovery fault callback
    expect(recoverer.supported).toBe(true);
    expect(recoverer.status).toBe(43);
    expect(recoverer.point).toBe('recovery-after-seal');

    // Actual C2 committed, but the recovery fence remains held by the dead recoverer
    const c2AfterDeath = readMetaJson(child.authorityRoot, CONTINUITY);
    expect(c2AfterDeath.version).toBe('2');
    const fence = readMetaJson(child.authorityRoot, 'continuity-recovery-fence-v1');
    expect(fence).toBeDefined();
    expect(isPidAlive(fence.pid)).toBe(false);

    const seqAfterDeath = publicationSequence(child.journalRoot);

    // Fresh opener reclaims the dead claim and returns the same C2 without a third cut
    const fresh = auth.openReservedContinuityRecovery({
      authorityRoot: child.authorityRoot, trustedPin: child.trustedPin,
      expectedTerrariumId: 'forest-1', transactionId: txId, expectedHeadSha256: child.head1.headSha256
    });
    try {
      const preview = fresh.preview();
      expect(preview.status).toBe('COMPLETE');
      const sealResult = await fresh.seal({ ownedStagingRoot: staging, apply: true });
      expect(sealResult.ordinal).toBe('2');
    } finally {
      fresh.close();
    }

    const c2AfterCleanup = readMetaJson(child.authorityRoot, CONTINUITY);
    expect(c2AfterCleanup.version).toBe('2');
    expect(c2AfterCleanup.allocation.ino).toBe(c2AfterDeath.allocation.ino);
    expect(publicationSequence(child.journalRoot)).toBe(seqAfterDeath);

    // Ordinary cold bootstrap succeeds
    const cold = await bootstrapContinuityComponent({
      authorityRoot: child.authorityRoot, trustedPin: child.trustedPin, expectedTerrariumId: 'forest-1'
    });
    expect(cold.base.ordinal).toBe('2');
    try {
      auth.releaseComponentSession({ authority: cold.authority, session: cold.session });
      cold.source.fileCohort.close();
      cold.dbContext.ledger.db.close();
      cold.authority.close();
    } catch (_) {}
  });

  /**
   * CASE 5: a legitimate native observation appended before seal is rejected as an
   * unauthorized source tail/floor before any staging is created, leaving the source
   * originals intact.
   */
  test('5. legitimate native observation extra is rejected as an unauthorized tail before staging', async () => {
    const txId = 'tx-env-case5';
    const child = runEnvelopeChild({
      tmpDir, subName: 'case5', phase: 'publish', faultPoint: 'publishprepare', txId,
      appendObservationFirst: true
    });
    expect(child.isDead).toBe(true);

    // The legitimate native observation changed the source observation file
    const obsFile = path.join(child.roots.N, 'forest-1', 'observations', '2026-10-01-observations.jsonl');
    const obsBefore = fs.readFileSync(obsFile);
    const staging = path.join(tmpDir, 'staging-case5');

    let refusal = null;
    let recovery = null;
    try {
      recovery = auth.openReservedContinuityRecovery({
        authorityRoot: child.authorityRoot, trustedPin: child.trustedPin,
        expectedTerrariumId: 'forest-1', transactionId: txId, expectedHeadSha256: child.head1.headSha256
      });
      await recovery.resume({ apply: true });
    } catch (err) {
      refusal = err;
    } finally {
      if (recovery) recovery.close();
    }

    // Must refuse with a specific source tail/floor integrity error
    expect(refusal).toBeDefined();
    expect(refusal.message).toMatch(/Unrelated source|unauthorized extra tail|floor mismatch|does not match|drifted|state differs|integrity/i);

    // No staging data created
    expect(fs.existsSync(staging)).toBe(false);

    // Source originals intact (observation file unchanged by the refused recovery)
    expect(fs.readFileSync(obsFile).equals(obsBefore)).toBe(true);

    // No protected completion state was created for this transaction
    const snapshot = captureAuthorityMetaSnapshot(child.authorityRoot);
    const completions = snapshot['continuity-reserved-completions-v1'] || [];
    expect(completions.some(entry => entry.transactionId === txId)).toBe(false);
  });
});
