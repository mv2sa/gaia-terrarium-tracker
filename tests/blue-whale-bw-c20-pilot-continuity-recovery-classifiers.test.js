'use strict';

const fs = require('fs');
const path = require('path');

const auth = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-authority');

const {
  makeSafeScratchDir,
  isPidAlive,
  runChildProcessCrash,
  readMetaJson,
  sidecarPath,
  intentPath,
  lockDir,
  publisherLockPath,
  writeSourceSidecarBytes,
  cloneFileViaAtomicRename,
  rewriteIntentBody,
  removeLockOwnerField,
  captureClassifierSnapshot,
  PENDING,
  TICKET,
  COMPLETIONS,
  CURRENT
} = require('./helpers/bw-recovery-classifier-fixture');

function openRecovery(child, txId) {
  return auth.openReservedContinuityRecovery({
    authorityRoot: child.authorityRoot,
    trustedPin: child.trustedPin,
    expectedTerrariumId: 'forest-1',
    transactionId: txId,
    expectedHeadSha256: child.head1.headSha256
  });
}

async function resumeRefusal(recovery) {
  try {
    await recovery.resume({ apply: true });
    return null;
  } catch (err) {
    return err;
  }
}

describe('BW-C20:F v5 Owned Recovery Source Classifier Negatives', () => {
  let tmpDir;

  beforeEach(() => { tmpDir = makeSafeScratchDir('bw-cls-'); });
  afterEach(() => {
    if (tmpDir && fs.existsSync(tmpDir)) {
      try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) {}
    }
  });

  /**
   * 1. reserveprepare crash, then the exact planned sidecar bytes are written into the
   * SOURCE sidecar as an independent private file WITHOUT a native witness. Recovery
   * must refuse on the missing native allocation witness before any mutable phase,
   * ticket, witness, publication, head or source change.
   */
  test('1. injected exact sidecar bytes without native witness must refuse before any mutation', async () => {
    const txId = 'tx-cls-witness';
    const child = runChildProcessCrash({
      scratchDir: tmpDir, subName: 'cls-witness', faultPoint: 'reserveprepare',
      phase: 'reserve', contractRecoveryOptIn: true, txId
    });

    expect(child.exitCode).toBe(42);
    expect(child.isDead).toBe(true);
    expect(isPidAlive(child.pid)).toBe(false);

    const pending = readMetaJson(child.authorityRoot, PENDING);
    expect(pending).toBeDefined();
    expect(pending.phase).toBe('RESERVE_PREPARED');
    expect(pending.ownerProcess.pid).toBe(child.pid);
    // No native sidecar witness exists at this fault point
    expect(pending.sidecarWitness).toBeUndefined();

    // Inject the exact planned bytes as an independent private source file (no witness)
    writeSourceSidecarBytes(child.roots, Buffer.from(pending.plannedSidecar, 'base64'));
    expect(fs.lstatSync(sidecarPath(child.roots)).nlink).toBe(1);

    const before = captureClassifierSnapshot({ authorityRoot: child.authorityRoot, roots: child.roots, journalRoot: child.journalRoot });

    const recovery = openRecovery(child, txId);
    let refusal;
    try { refusal = await resumeRefusal(recovery); }
    finally { recovery.close(); }

    expect(refusal).toBeDefined();
    expect(refusal.message).toMatch(/witness|allocation/i);
    expect(refusal.message).not.toMatch(/FILE_LOCK_BUSY|busy|OBSERVATION_LOCK_BUSY/i);

    const after = captureClassifierSnapshot({ authorityRoot: child.authorityRoot, roots: child.roots, journalRoot: child.journalRoot });
    expect(after).toEqual(before);
    // No replacement ticket/witness/completion was minted
    expect(after.meta[TICKET]).toBeUndefined();
    expect(after.meta[COMPLETIONS]).toEqual(before.meta[COMPLETIONS]);
  });

  /**
   * 2. source-reserve-beforecheckpoint crash leaves the genuine native sidecar writer
   * witness. Replacing the SOURCE sidecar with an identical-byte clone via atomic
   * rename from a new 0600 file outside the protected allocation must refuse on the
   * original allocation identity before adopting a ticket or changing phase.
   */
  test('2. identical-byte sidecar clone via atomic rename must refuse original allocation identity', async () => {
    const txId = 'tx-cls-clone';
    const child = runChildProcessCrash({
      scratchDir: tmpDir, subName: 'cls-clone', faultPoint: 'source-reserve-beforecheckpoint',
      phase: 'reserve', contractRecoveryOptIn: true, txId
    });

    expect(child.exitCode).toBe(42);
    expect(child.isDead).toBe(true);

    const pending = readMetaJson(child.authorityRoot, PENDING);
    expect(pending.phase).toBe('RESERVE_PREPARED');
    expect(pending.sidecarWitness).toBeDefined();
    expect(pending.sidecarWitness.role).toBe('reservations');

    const target = sidecarPath(child.roots);
    const statBefore = fs.lstatSync(target, { bigint: true });
    expect(String(statBefore.nlink)).toBe('2');
    const originalIno = String(statBefore.ino);
    const bytes = fs.readFileSync(target);

    // Clone identical bytes to a new 0600 file outside allocations, then atomic rename
    cloneFileViaAtomicRename(target, bytes, tmpDir);
    const statAfter = fs.lstatSync(target, { bigint: true });
    expect(String(statAfter.ino)).not.toBe(originalIno);
    expect(fs.readFileSync(target).equals(bytes)).toBe(true);

    // Original retained allocation link still points at the previous inode
    const witnessLink = pending.sidecarWitness.linkPath;
    expect(fs.existsSync(witnessLink)).toBe(true);
    expect(String(fs.lstatSync(witnessLink).ino)).toBe(originalIno);

    const before = captureClassifierSnapshot({ authorityRoot: child.authorityRoot, roots: child.roots, journalRoot: child.journalRoot });

    const recovery = openRecovery(child, txId);
    let refusal;
    try { refusal = await resumeRefusal(recovery); }
    finally { recovery.close(); }

    expect(refusal).toBeDefined();
    expect(refusal.message).toMatch(/witness|allocation|mismatch/i);
    expect(refusal.message).not.toMatch(/FILE_LOCK_BUSY|busy|OBSERVATION_LOCK_BUSY/i);

    const after = captureClassifierSnapshot({ authorityRoot: child.authorityRoot, roots: child.roots, journalRoot: child.journalRoot });
    expect(after).toEqual(before);
    // Refusal happens before adopting a ticket or changing phase
    expect(after.meta[TICKET]).toBeUndefined();
    expect(after.meta[PENDING].phase).toBe('RESERVE_PREPARED');
    expect(after.meta[CURRENT]).toEqual(before.meta[CURRENT]);
  });

  const INTENT_MUTATIONS = [
    { label: 'kind', mutate: intent => ({ ...intent, kind: 'profile_put' }) },
    { label: 'requestDigest', mutate: intent => ({ ...intent, requestDigest: '0'.repeat(64) }) }
  ];

  test.each(INTENT_MUTATIONS)(
    '3. publishprepare crash with conflicting intent body (%s) must refuse without deleting the intent',
    async ({ mutate }) => {
      const txId = 'tx-cls-intent';
      const child = runChildProcessCrash({
        scratchDir: tmpDir, subName: 'cls-intent', faultPoint: 'publishprepare',
        phase: 'publish', contractRecoveryOptIn: true, txId
      });

      expect(child.exitCode).toBe(42);
      expect(child.isDead).toBe(true);

      const file = intentPath(child.journalRoot, txId);
      expect(fs.existsSync(file)).toBe(true);
      const originalIntent = JSON.parse(fs.readFileSync(file, 'utf8'));
      expect(originalIntent.transactionId).toBe(txId);
      expect(originalIntent.kind).toBe('continuity_reserved_publish');

      rewriteIntentBody(file, mutate);
      expect(fs.lstatSync(file).mode & 0o777).toBe(0o600);

      const before = captureClassifierSnapshot({ authorityRoot: child.authorityRoot, roots: child.roots, journalRoot: child.journalRoot });

      const recovery = openRecovery(child, txId);
      let refusal;
      try { refusal = await resumeRefusal(recovery); }
      finally { recovery.close(); }

      expect(refusal).toBeDefined();
      expect(refusal.message).toMatch(/intent|explicit recovery/i);
      expect(refusal.message).not.toMatch(/FILE_LOCK_BUSY|busy|OBSERVATION_LOCK_BUSY/i);

      // The conflicting intent is preserved, not deleted, and no native effect occurred
      expect(fs.existsSync(file)).toBe(true);
      const after = captureClassifierSnapshot({ authorityRoot: child.authorityRoot, roots: child.roots, journalRoot: child.journalRoot });
      expect(after).toEqual(before);
      expect(after.meta[PENDING].phase).toBe('PUBLISH_PREPARED');
    }
  );

  /**
   * 4. reserveprepare crash leaves the genuine installation lock owner record. Removing
   * ONLY the SOURCE lock boot identity (an unverifiable claim) must make recovery refuse
   * without reclaiming the lock, renaming a token, or creating evidence files.
   */
  test('4. unverifiable lock owner (boot identity removed) must refuse without reclaiming the lock', async () => {
    const txId = 'tx-cls-lock';
    const child = runChildProcessCrash({
      scratchDir: tmpDir, subName: 'cls-lock', faultPoint: 'reserveprepare',
      phase: 'reserve', contractRecoveryOptIn: true, txId
    });

    expect(child.exitCode).toBe(42);
    expect(child.isDead).toBe(true);

    const ownerPath = path.join(lockDir(child.roots), 'owner.json');
    expect(fs.existsSync(ownerPath)).toBe(true);
    const owner = JSON.parse(fs.readFileSync(ownerPath, 'utf8'));
    expect(owner.pid).toBe(child.pid);
    expect(typeof owner.boot_id).toBe('string');
    removeLockOwnerField(ownerPath, 'boot_id');
    expect(fs.lstatSync(ownerPath).mode & 0o777).toBe(0o600);

    const before = captureClassifierSnapshot({ authorityRoot: child.authorityRoot, roots: child.roots, journalRoot: child.journalRoot });
    expect(before.lockDir.some(entry => entry.name === 'owner.json')).toBe(true);

    const recovery = openRecovery(child, txId);
    let refusal;
    try { refusal = await resumeRefusal(recovery); }
    finally { recovery.close(); }

    expect(refusal).toBeDefined();
    expect(refusal.message).toMatch(/lock|owner|unverifiable|busy/i);

    // Lock bytes/inode, journal metadata, source and head are byte-for-byte unchanged
    const after = captureClassifierSnapshot({ authorityRoot: child.authorityRoot, roots: child.roots, journalRoot: child.journalRoot });
    expect(after).toEqual(before);
    expect(fs.existsSync(ownerPath)).toBe(true);
    expect(after.meta[PENDING].phase).toBe('RESERVE_PREPARED');
  });

  const PUBLISHER_BOOT_MUTATIONS = [
    { label: 'missing bootId', mutate: lock => { const { bootId, ...rest } = lock; return rest; } },
    { label: 'malformed bootId', mutate: lock => ({ ...lock, bootId: 'not-a-valid-boot-uuid' }) }
  ];

  test.each(PUBLISHER_BOOT_MUTATIONS)(
    '4b. unverifiable publisher .publisher.lock owner (%s) must refuse with INTEGRITY_VIOLATION without reclaiming',
    async ({ mutate }) => {
      const txId = 'tx-cls-publisher';
      const child = runChildProcessCrash({
        scratchDir: tmpDir, subName: 'cls-publisher', faultPoint: 'reserveprepare',
        phase: 'reserve', contractRecoveryOptIn: true, txId
      });

      expect(child.exitCode).toBe(42);
      expect(child.isDead).toBe(true);

      const lockFile = publisherLockPath(child.journalRoot);
      expect(fs.existsSync(lockFile)).toBe(true);

      // Genuine child publisher lock identity recorded by production
      const lock = JSON.parse(fs.readFileSync(lockFile, 'utf8'));
      expect(lock.pid).toBe(child.pid);
      expect(lock.startTicks).toBe(child.startTicks);
      expect(typeof lock.token).toBe('string');
      expect(typeof lock.bootId).toBe('string');
      expect(isPidAlive(lock.pid)).toBe(false);

      const statBefore = fs.lstatSync(lockFile, { bigint: true });
      const mutated = mutate({ ...lock });
      fs.writeFileSync(lockFile, JSON.stringify(mutated), { mode: 0o600 });
      fs.chmodSync(lockFile, 0o600);
      expect(fs.lstatSync(lockFile).mode & 0o777).toBe(0o600);
      const bytesAfterMutation = fs.readFileSync(lockFile);

      // The dead installation lock may be authenticated-reclaimed; exclude only that field.
      const before = captureClassifierSnapshot({ authorityRoot: child.authorityRoot, roots: child.roots, journalRoot: child.journalRoot });
      const beforeRest = { ...before };
      delete beforeRest.lockDir;

      const recovery = openRecovery(child, txId);
      let refusal;
      try { refusal = await resumeRefusal(recovery); }
      finally { recovery.close(); }

      expect(refusal).toBeDefined();
      expect(refusal.name).toBe('IntegrityViolationError');
      expect(refusal.code).toBe('INTEGRITY_VIOLATION');
      expect(refusal.message).toMatch(/publisher boot/i);
      expect(refusal.message).not.toMatch(/PUBLISHER_LOCKED|FILE_LOCK_BUSY|OBSERVATION_LOCK_BUSY/i);

      // Publisher lock bytes + inode stay exact; no claim/recovered residue created
      const statAfter = fs.lstatSync(lockFile, { bigint: true });
      expect(String(statAfter.ino)).toBe(String(statBefore.ino));
      expect(fs.readFileSync(lockFile)).toEqual(bytesAfterMutation);
      const dotfiles = fs.readdirSync(child.journalRoot).filter(name => name.startsWith('.')).sort();
      expect(dotfiles).toEqual(['.publisher.lock']);

      // Selected publisher/journal/meta/head/source/allocations snapshots unchanged
      const after = captureClassifierSnapshot({ authorityRoot: child.authorityRoot, roots: child.roots, journalRoot: child.journalRoot });
      const afterRest = { ...after };
      delete afterRest.lockDir;
      expect(afterRest).toEqual(beforeRest);
      expect(after.meta[PENDING].phase).toBe('RESERVE_PREPARED');
      expect(after.meta[TICKET]).toBeUndefined();
    }
  );

  /**
   * 4c. reservationclear crash leaves native events plus a completed cleared sidecar
   * before the anchor. Replacing the cleared SOURCE sidecar with an identical-byte
   * clone via atomic rename must refuse on the original sidecar allocation witness
   * (not a generic busy error) before any phase or completion change.
   */
  test('4c. cleared sidecar byte-identical clone after reservationclear must refuse original allocation witness', async () => {
    const txId = 'tx-cls-cleared-clone';
    const child = runChildProcessCrash({
      scratchDir: tmpDir, subName: 'cls-cleared', faultPoint: 'reservationclear',
      phase: 'publish', contractRecoveryOptIn: true, txId
    });

    expect(child.exitCode).toBe(42);
    expect(child.isDead).toBe(true);

    const pending = readMetaJson(child.authorityRoot, PENDING);
    expect(pending.phase).toBe('PUBLISH_PREPARED');
    expect(typeof pending.clearedSidecar).toBe('string');
    expect(pending.sidecarWitness).toBeDefined();
    expect(pending.sidecarWitness.role).toBe('reservations');

    const target = sidecarPath(child.roots);
    const statBefore = fs.lstatSync(target, { bigint: true });
    expect(String(statBefore.nlink)).toBe('2');
    const originalIno = String(statBefore.ino);
    const bytes = fs.readFileSync(target);
    expect(bytes.equals(Buffer.from(pending.clearedSidecar, 'base64'))).toBe(true);

    cloneFileViaAtomicRename(target, bytes, tmpDir);
    const statAfter = fs.lstatSync(target, { bigint: true });
    expect(String(statAfter.ino)).not.toBe(originalIno);
    expect(fs.readFileSync(target).equals(bytes)).toBe(true);

    // Protected sidecar witness original retained link still points at the old inode
    const witnessLink = pending.sidecarWitness.linkPath;
    expect(fs.existsSync(witnessLink)).toBe(true);
    expect(String(fs.lstatSync(witnessLink).ino)).toBe(originalIno);

    const before = captureClassifierSnapshot({ authorityRoot: child.authorityRoot, roots: child.roots, journalRoot: child.journalRoot });

    const recovery = openRecovery(child, txId);
    let refusal;
    try { refusal = await resumeRefusal(recovery); }
    finally { recovery.close(); }

    expect(refusal).toBeDefined();
    expect(refusal.message).toMatch(/witness|allocation/i);
    expect(refusal.message).not.toMatch(/PUBLISHER_LOCKED|FILE_LOCK_BUSY|OBSERVATION_LOCK_BUSY/i);

    const after = captureClassifierSnapshot({ authorityRoot: child.authorityRoot, roots: child.roots, journalRoot: child.journalRoot });
    expect(after).toEqual(before);
    expect(after.meta[PENDING].phase).toBe('PUBLISH_PREPARED');
    const completions = after.meta[COMPLETIONS] || [];
    expect(completions.some(entry => entry.transactionId === txId)).toBe(false);
  });

  /**
   * 5. Positive control: a genuine source-reserve-beforecheckpoint crash remains a
   * valid v5 recovery. No witness is manufactured by the test; the real recovery
   * returns a restricted ticket, publishes, and seals C2.
   */
  test('5. positive control: genuine source-reserve-beforecheckpoint recovers, publishes and seals C2', async () => {
    const txId = 'tx-cls-positive';
    const child = runChildProcessCrash({
      scratchDir: tmpDir, subName: 'cls-positive', faultPoint: 'source-reserve-beforecheckpoint',
      phase: 'reserve', contractRecoveryOptIn: true, txId
    });

    expect(child.exitCode).toBe(42);
    expect(child.isDead).toBe(true);

    const pending = readMetaJson(child.authorityRoot, PENDING);
    expect(pending.phase).toBe('RESERVE_PREPARED');
    expect(pending.sidecarWitness).toBeDefined();

    const recovery = openRecovery(child, txId);
    try {
      const preview = recovery.preview();
      expect(preview.phase).toBe('RESERVE_PREPARED');
      expect(preview.actionable).toBe(true);

      const resumeResult = await recovery.resume({ apply: true });
      expect(resumeResult.status).toBe('RESERVED');
      expect(resumeResult.ticket).toBeDefined();

      const publishResult = await recovery.publish({ ticket: resumeResult.ticket, apply: true });
      expect(publishResult.status).toBe('COMPLETE');

      const staging = path.join(tmpDir, 'cls-positive-seal');
      const sealResult = await recovery.seal({ ownedStagingRoot: staging, apply: true });
      expect(sealResult.ordinal).toBe('2');

      const completions = readMetaJson(child.authorityRoot, COMPLETIONS) || [];
      expect(completions.some(entry => entry.transactionId === txId)).toBe(true);
    } finally {
      recovery.close();
    }
  });
});
