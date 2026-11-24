'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  createDiagnosticRetention,
  assertWithinScratch,
  measureDirectoryBytes
} = require('../scripts/local-ci/diagnostic-retention');

describe('diagnostic-retention helper', () => {
  let tmpRoot;
  let scratchDir;

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'diag-retention-test-'));
    scratchDir = path.join(tmpRoot, 'scratch');
    fs.mkdirSync(scratchDir, { recursive: true, mode: 0o700 });
  });

  afterEach(() => {
    try {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    } catch (_) {}
  });

  describe('option validation before any I/O', () => {
    it('requires scratchDir on factory instantiation', () => {
      expect(() => createDiagnosticRetention({})).toThrow('SCRATCH_DIR_REQUIRED');
      expect(() => createDiagnosticRetention({ scratchDir: '' })).toThrow('SCRATCH_DIR_REQUIRED');
      expect(() => createDiagnosticRetention({ scratchDir: null })).toThrow('SCRATCH_DIR_REQUIRED');
    });

    it('rejects invalid, NaN, zero, or negative maxCount before I/O', () => {
      expect(() => createDiagnosticRetention({ scratchDir, maxCount: -1 })).toThrow('INVALID_MAX_COUNT');
      expect(() => createDiagnosticRetention({ scratchDir, maxCount: 0 })).toThrow('INVALID_MAX_COUNT');
      expect(() => createDiagnosticRetention({ scratchDir, maxCount: NaN })).toThrow('INVALID_MAX_COUNT');
      expect(() => createDiagnosticRetention({ scratchDir, maxCount: '5' })).toThrow('INVALID_MAX_COUNT');
      expect(() => createDiagnosticRetention({ scratchDir, maxCount: 2.5 })).toThrow('INVALID_MAX_COUNT');
    });

    it('rejects invalid, NaN, zero, or negative maxBytes before I/O', () => {
      expect(() => createDiagnosticRetention({ scratchDir, maxBytes: -100 })).toThrow('INVALID_MAX_BYTES');
      expect(() => createDiagnosticRetention({ scratchDir, maxBytes: 0 })).toThrow('INVALID_MAX_BYTES');
      expect(() => createDiagnosticRetention({ scratchDir, maxBytes: NaN })).toThrow('INVALID_MAX_BYTES');
      expect(() => createDiagnosticRetention({ scratchDir, maxBytes: '1000' })).toThrow('INVALID_MAX_BYTES');
      expect(() => createDiagnosticRetention({ scratchDir, maxBytes: Infinity })).toThrow('INVALID_MAX_BYTES');
    });

    it('rejects escaping or unsafe prefix before I/O', () => {
      expect(() => createDiagnosticRetention({ scratchDir, prefix: '../escape' })).toThrow('INVALID_PREFIX');
      expect(() => createDiagnosticRetention({ scratchDir, prefix: '/absolute' })).toThrow('INVALID_PREFIX');
      expect(() => createDiagnosticRetention({ scratchDir, prefix: '' })).toThrow('INVALID_PREFIX');
      expect(() => createDiagnosticRetention({ scratchDir, prefix: 'bad prefix!' })).toThrow('INVALID_PREFIX');

      const retention = createDiagnosticRetention({ scratchDir });
      expect(() => retention.allocate({ prefix: '../escape' })).toThrow('INVALID_PREFIX');
    });

    it('rejects escaping or unsafe ownerFileName before I/O', () => {
      expect(() => createDiagnosticRetention({ scratchDir, ownerFileName: '../escape.json' })).toThrow('INVALID_OWNER_FILENAME');
      expect(() => createDiagnosticRetention({ scratchDir, ownerFileName: '/owner.json' })).toThrow('INVALID_OWNER_FILENAME');
      expect(() => createDiagnosticRetention({ scratchDir, ownerFileName: '.' })).toThrow('INVALID_OWNER_FILENAME');
      expect(() => createDiagnosticRetention({ scratchDir, ownerFileName: '..' })).toThrow('INVALID_OWNER_FILENAME');
      expect(() => createDiagnosticRetention({ scratchDir, ownerFileName: '' })).toThrow('INVALID_OWNER_FILENAME');
    });

    it('rejects empty, invalid, or oversized token generators', () => {
      const retentionEmpty = createDiagnosticRetention({ scratchDir, tokenGenerator: () => '' });
      expect(() => retentionEmpty.allocate()).toThrow('INVALID_TOKEN');

      const retentionWhitespace = createDiagnosticRetention({ scratchDir, tokenGenerator: () => 'token with spaces' });
      expect(() => retentionWhitespace.allocate()).toThrow('INVALID_TOKEN');

      const retentionSlash = createDiagnosticRetention({ scratchDir, tokenGenerator: () => 'token/with/slash' });
      expect(() => retentionSlash.allocate()).toThrow('INVALID_TOKEN');

      const retentionTooLong = createDiagnosticRetention({ scratchDir, tokenGenerator: () => 'x'.repeat(300) });
      expect(() => retentionTooLong.allocate()).toThrow('INVALID_TOKEN');
    });

    it('rejects invalid bounds passed to prune()', () => {
      const retention = createDiagnosticRetention({ scratchDir });
      expect(() => retention.prune({ maxCount: -1 })).toThrow('INVALID_MAX_COUNT');
      expect(() => retention.prune({ maxBytes: -1 })).toThrow('INVALID_MAX_BYTES');
      expect(() => retention.prune({ maxCount: NaN })).toThrow('INVALID_MAX_COUNT');
      expect(() => retention.prune({ maxBytes: NaN })).toThrow('INVALID_MAX_BYTES');
    });
  });

  describe('scratch root validation and adoption defense', () => {
    it('refuses existing scratch root with unsafe permissions without chmodding', () => {
      const unsafeScratch = path.join(tmpRoot, 'unsafe-scratch');
      fs.mkdirSync(unsafeScratch, { mode: 0o777 });
      fs.chmodSync(unsafeScratch, 0o777);

      const retention = createDiagnosticRetention({ scratchDir: unsafeScratch });
      expect(() => retention.allocate()).toThrow(/UNSAFE_SCRATCH_ROOT.*expected 700/);

      // Verify permissions remained 0777 (not adopted or modified)
      const afterStat = fs.lstatSync(unsafeScratch);
      expect(afterStat.mode & 0o777).toBe(0o777);
    });

    it('refuses existing scratch root with foreign UID', () => {
      const foreignScratch = path.join(tmpRoot, 'foreign-scratch');
      fs.mkdirSync(foreignScratch, { mode: 0o700 });

      const retention = createDiagnosticRetention({
        scratchDir: foreignScratch,
        getuid: () => fs.lstatSync(foreignScratch).uid + 1
      });

      expect(() => retention.allocate()).toThrow(/UNSAFE_SCRATCH_ROOT.*foreign UID/);
    });

    it('creates missing scratch root with exclusive 0700 permissions', () => {
      const missingScratch = path.join(tmpRoot, 'new-scratch');
      const retention = createDiagnosticRetention({ scratchDir: missingScratch });
      const handle = retention.allocate();

      expect(fs.existsSync(missingScratch)).toBe(true);
      const stat = fs.lstatSync(missingScratch);
      expect(stat.mode & 0o777).toBe(0o700);
      expect(fs.existsSync(handle.runDir)).toBe(true);
    });
  });

  describe('path containment and traversal defense', () => {
    it('assertWithinScratch accepts scratch directory and nested paths', () => {
      const nested = path.join(scratchDir, 'node-coverage-123');
      expect(assertWithinScratch(nested, scratchDir, fs)).toBe(path.resolve(nested));
      expect(assertWithinScratch(scratchDir, scratchDir, fs)).toBe(path.resolve(scratchDir));
    });

    it('assertWithinScratch refuses invalid or null-byte paths', () => {
      expect(() => assertWithinScratch(null, scratchDir, fs)).toThrow('INVALID_TARGET_PATH');
      expect(() => assertWithinScratch('invalid\0path', scratchDir, fs)).toThrow('INVALID_TARGET_PATH');
      expect(() => assertWithinScratch(scratchDir, null, fs)).toThrow('INVALID_SCRATCH_DIR');
    });

    it('assertWithinScratch refuses paths outside the scratch root', () => {
      expect(() => assertWithinScratch('/etc/passwd', scratchDir, fs)).toThrow(/escapes scratch root/);
    });

    it('assertWithinScratch refuses sibling directory with common prefix', () => {
      const sibling = `${scratchDir}-evil`;
      expect(() => assertWithinScratch(sibling, scratchDir, fs)).toThrow(/escapes scratch root/);
    });

    it('assertWithinScratch refuses paths escaping via parent directory traversal', () => {
      const escaped = path.join(scratchDir, '..', 'escape');
      expect(() => assertWithinScratch(escaped, scratchDir, fs)).toThrow(/escapes scratch root/);
    });

    it('assertWithinScratch refuses when scratch root is a symlink', () => {
      const realDir = path.join(tmpRoot, 'real-scratch');
      fs.mkdirSync(realDir, { recursive: true, mode: 0o700 });
      const symlinkScratch = path.join(tmpRoot, 'symlink-scratch');
      fs.symlinkSync(realDir, symlinkScratch);

      expect(() => assertWithinScratch(path.join(symlinkScratch, 'child'), symlinkScratch, fs)).toThrow(
        /scratch root is a symlink/
      );
    });
  });

  describe('allocation, isolation, and identity tracking', () => {
    it('allocates exclusive 0700 run directory with 0600 owner token file', () => {
      let now = 1000;
      const clock = () => now;
      let tokenSeq = 1;
      const tokenGenerator = () => `token-${tokenSeq++}`;

      const retention = createDiagnosticRetention({ scratchDir, clock, tokenGenerator });
      const handle = retention.allocate({ prefix: 'diag-run-' });

      expect(handle.runId).toBeDefined();
      expect(handle.token).toBe('token-1');
      expect(fs.existsSync(handle.runDir)).toBe(true);

      const dirStat = fs.lstatSync(handle.runDir);
      expect(dirStat.isDirectory()).toBe(true);
      expect(dirStat.mode & 0o777).toBe(0o700);

      const ownerPath = path.join(handle.runDir, 'owner.json');
      expect(fs.existsSync(ownerPath)).toBe(true);
      const ownerStat = fs.lstatSync(ownerPath);
      expect(ownerStat.isFile()).toBe(true);
      expect(ownerStat.mode & 0o777).toBe(0o600);
      expect(ownerStat.nlink).toBe(1);

      const ownerData = JSON.parse(fs.readFileSync(ownerPath, 'utf8'));
      expect(ownerData.runId).toBe(handle.runId);
      expect(ownerData.token).toBe('token-1');
      expect(ownerData.allocatedAt).toBe(1000);

      const run = retention.getRun(handle.runId);
      expect(run.active).toBe(true);
      expect(run.status).toBe('active');
      expect(run.hasEvidence).toBe(false);
      expect(run.consumed).toBe(false);
    });

    it('isolates concurrent allocations without cross-talk', () => {
      const retention = createDiagnosticRetention({ scratchDir });
      const run1 = retention.allocate({ prefix: 'run-a-' });
      const run2 = retention.allocate({ prefix: 'run-b-' });

      expect(run1.runId).not.toBe(run2.runId);
      expect(run1.runDir).not.toBe(run2.runDir);
      expect(run1.token).not.toBe(run2.token);

      run1.markComplete({ status: 'passed' });
      expect(retention.getRun(run1.runId).active).toBe(false);
      expect(retention.getRun(run2.runId).active).toBe(true);
    });
  });

  describe('measurement failure and underreporting defense', () => {
    it('fails closed and keeps run active/protected when measurement fails on symlink', () => {
      const retention = createDiagnosticRetention({ scratchDir });
      const handle = retention.allocate();

      // Introduce an internal symlink inside the run directory
      const extFile = path.join(tmpRoot, 'ext.txt');
      fs.writeFileSync(extFile, 'external-data');
      fs.symlinkSync(extFile, path.join(handle.runDir, 'link.txt'));

      const result = retention.completeRun(handle.runId, { status: 'passed' });
      expect(result).toEqual({
        ok: false,
        reason: 'MEASUREMENT_FAILED',
        error: 'UNSAFE_SYMLINK'
      });

      // Run must remain active and protected, NOT green zero, NOT eligible
      const run = retention.getRun(handle.runId);
      expect(run.active).toBe(true);
      expect(run.bytes).toBe(0);

      const summary = retention.getSummary();
      expect(summary.activeCount).toBe(1);
      expect(summary.eligibleCount).toBe(0);
    });

    it('forbids caller bytes underreporting actual disk usage', () => {
      const retention = createDiagnosticRetention({ scratchDir });
      const handle = retention.allocate();

      // Write 500 bytes to disk
      fs.writeFileSync(path.join(handle.runDir, 'data.bin'), Buffer.alloc(500));

      // Attempt to claim bytes: 50 (underreport)
      const underreportResult = retention.completeRun(handle.runId, { status: 'passed', bytes: 50 });
      expect(underreportResult).toEqual({
        ok: false,
        reason: 'BYTES_UNDERREPORT_FORBIDDEN'
      });

      // Accurate or larger override is accepted
      const validResult = retention.completeRun(handle.runId, { status: 'passed', bytes: 1000 });
      expect(validResult.ok).toBe(true);
      expect(validResult.bytes).toBe(1000);
    });
  });

  describe('descriptor-relative O_NOFOLLOW security verification', () => {
    it('refuses when owner file is hardlinked (nlink > 1)', () => {
      const retention = createDiagnosticRetention({ scratchDir });
      const handle = retention.allocate();
      retention.completeRun(handle.runId);

      const hardlinkPath = path.join(tmpRoot, 'token-hardlink');
      fs.linkSync(path.join(handle.runDir, 'owner.json'), hardlinkPath);

      const verifyResult = retention.verifyRun(handle.runId);
      expect(verifyResult).toEqual({ ok: false, reason: 'HARDLINKED_TOKEN' });
    });

    it('refuses when owner file is replaced by a symlink', () => {
      const retention = createDiagnosticRetention({ scratchDir });
      const handle = retention.allocate();
      retention.completeRun(handle.runId);

      const targetFile = path.join(tmpRoot, 'secret.key');
      fs.writeFileSync(targetFile, 'secret-data');

      const ownerPath = path.join(handle.runDir, 'owner.json');
      fs.unlinkSync(ownerPath);
      fs.symlinkSync(targetFile, ownerPath);

      const verifyResult = retention.verifyRun(handle.runId);
      expect(verifyResult).toEqual({ ok: false, reason: 'OWNER_FILE_SYMLINK' });
    });

    it('refuses when owner file has foreign mode or foreign UID', () => {
      let mockUid = process.getuid();
      const retention = createDiagnosticRetention({ scratchDir, getuid: () => mockUid });
      const handle = retention.allocate();
      retention.completeRun(handle.runId);

      const ownerPath = path.join(handle.runDir, 'owner.json');
      fs.chmodSync(ownerPath, 0o666);
      expect(retention.verifyRun(handle.runId)).toEqual({ ok: false, reason: 'FOREIGN_OWNER_MODE' });

      fs.chmodSync(ownerPath, 0o600);
      mockUid += 1; // change expected UID to simulate foreign caller
      expect(retention.verifyRun(handle.runId)).toEqual({ ok: false, reason: 'FOREIGN_UID' });
    });

    it('refuses when owner file inode is replaced', () => {
      const retention = createDiagnosticRetention({ scratchDir });
      const handle = retention.allocate();
      retention.completeRun(handle.runId);

      const ownerPath = path.join(handle.runDir, 'owner.json');
      const dummyFile = path.join(scratchDir, 'dummy-file');
      // Allocate a distinct inode before unlinking so immediate inode reuse cannot mask substitution.
      fs.writeFileSync(dummyFile, JSON.stringify({ token: handle.token, runId: handle.runId }), { mode: 0o600 });
      fs.unlinkSync(ownerPath);
      fs.renameSync(dummyFile, ownerPath);

      const verifyResult = retention.verifyRun(handle.runId);
      expect(verifyResult).toEqual({ ok: false, reason: 'OWNER_FILE_REPLACED' });
    });

    it('refuses when token is mismatched or owner file is corrupt', () => {
      const retention = createDiagnosticRetention({ scratchDir });
      const handle = retention.allocate();
      retention.completeRun(handle.runId);

      const ownerPath = path.join(handle.runDir, 'owner.json');
      fs.writeFileSync(ownerPath, JSON.stringify({ token: 'wrong-token', runId: handle.runId }), { mode: 0o600 });
      expect(retention.verifyRun(handle.runId)).toEqual({ ok: false, reason: 'TOKEN_MISMATCH' });

      fs.writeFileSync(ownerPath, 'not-valid-json', { mode: 0o600 });
      expect(retention.verifyRun(handle.runId)).toEqual({ ok: false, reason: 'OWNER_FILE_CORRUPT' });
    });
  });

  describe('nested entry verification on removal and prune', () => {
    it('refuses to remove or prune when run directory contains an unsafe nested symlink', () => {
      const retention = createDiagnosticRetention({ scratchDir, maxCount: 1 });
      const handle = retention.allocate();

      // Put legitimate diagnostic log
      fs.writeFileSync(path.join(handle.runDir, 'test.log'), 'test');
      retention.completeRun(handle.runId);

      // Now sneak a nested symlink inside
      const outsideFile = path.join(tmpRoot, 'outside.txt');
      fs.writeFileSync(outsideFile, 'secret');
      fs.symlinkSync(outsideFile, path.join(handle.runDir, 'nested-symlink'));

      const removeResult = retention.removeRun(handle.runId);
      expect(removeResult).toEqual({ ok: false, reason: 'UNSAFE_NESTED_SYMLINK' });
      expect(fs.existsSync(handle.runDir)).toBe(true);

      // Allocate second run so total (2) exceeds maxCount (1)
      const handle2 = retention.allocate();
      retention.completeRun(handle2.runId);

      const pruneResult = retention.prune({ maxCount: 1 });
      expect(pruneResult.evicted).toEqual([handle2.runId]);
      expect(pruneResult.refusals).toEqual([{ runId: handle.runId, reason: 'UNSAFE_NESTED_SYMLINK' }]);
      expect(fs.existsSync(handle.runDir)).toBe(true);
    });

    it('refuses when run directory has foreign mode or substituted inode', () => {
      const retention = createDiagnosticRetention({ scratchDir });
      const handle = retention.allocate();
      retention.completeRun(handle.runId);

      fs.chmodSync(handle.runDir, 0o777);
      expect(retention.verifyRun(handle.runId)).toEqual({ ok: false, reason: 'FOREIGN_MODE' });

      fs.chmodSync(handle.runDir, 0o700);

      // Keep the original inode alive so the replacement cannot reuse it.
      const originalIdentity = fs.lstatSync(handle.runDir);
      fs.renameSync(handle.runDir, path.join(tmpRoot, 'replaced-run-dir'));
      fs.mkdirSync(handle.runDir, { mode: 0o700 });
      const replacementIdentity = fs.lstatSync(handle.runDir);
      expect([replacementIdentity.dev, replacementIdentity.ino]).not.toEqual([originalIdentity.dev, originalIdentity.ino]);
      fs.writeFileSync(path.join(handle.runDir, 'owner.json'), JSON.stringify({ token: handle.token, runId: handle.runId }), { mode: 0o600 });

      expect(retention.verifyRun(handle.runId)).toEqual({ ok: false, reason: 'IDENTITY_SUBSTITUTION' });
    });
  });

  describe('bounded eviction and retention invariants', () => {
    it('evicts oldest eligible runs when maxCount bound is exceeded', () => {
      let clockTime = 1000;
      const retention = createDiagnosticRetention({
        scratchDir,
        maxCount: 2,
        clock: () => clockTime
      });

      clockTime = 1000;
      const r1 = retention.allocate();
      retention.completeRun(r1.runId, { status: 'passed' });

      clockTime = 2000;
      const r2 = retention.allocate();
      retention.completeRun(r2.runId, { status: 'passed' });

      clockTime = 3000;
      const r3 = retention.allocate();
      retention.completeRun(r3.runId, { status: 'passed' });

      clockTime = 4000;
      const r4 = retention.allocate();
      retention.completeRun(r4.runId, { status: 'passed' });

      const pruneResult = retention.prune();
      expect(pruneResult.evicted).toEqual([r1.runId, r2.runId]);
      expect(fs.existsSync(r1.runDir)).toBe(false);
      expect(fs.existsSync(r2.runDir)).toBe(false);
      expect(fs.existsSync(r3.runDir)).toBe(true);
      expect(fs.existsSync(r4.runDir)).toBe(true);

      const summary = retention.getSummary();
      expect(summary.currentCount).toBe(2);
      expect(summary.evictedCount).toBe(2);
    });

    it('evicts oldest eligible runs when maxBytes bound is exceeded', () => {
      let clockTime = 1000;
      const retention = createDiagnosticRetention({
        scratchDir,
        maxBytes: 300,
        clock: () => clockTime
      });

      clockTime = 1000;
      const r1 = retention.allocate();
      retention.completeRun(r1.runId, { bytes: 150 });

      clockTime = 2000;
      const r2 = retention.allocate();
      retention.completeRun(r2.runId, { bytes: 150 });

      clockTime = 3000;
      const r3 = retention.allocate();
      retention.completeRun(r3.runId, { bytes: 150 });

      const pruneResult = retention.prune();
      expect(pruneResult.evicted).toEqual([r1.runId]);
      expect(pruneResult.currentBytes).toBe(300);
      expect(fs.existsSync(r1.runDir)).toBe(false);
      expect(fs.existsSync(r2.runDir)).toBe(true);
      expect(fs.existsSync(r3.runDir)).toBe(true);
    });

    it('preserves active run and unconsumed failure evidence during prune', () => {
      const retention = createDiagnosticRetention({ scratchDir, maxCount: 1 });

      const rActive = retention.allocate({ prefix: 'active-' });

      const rEvidence = retention.allocate({ prefix: 'evidence-' });
      retention.completeRun(rEvidence.runId, { status: 'failed', hasEvidence: true });

      const rPassed = retention.allocate({ prefix: 'passed-' });
      retention.completeRun(rPassed.runId, { status: 'passed', hasEvidence: false });

      const pruneResult = retention.prune({ maxCount: 1 });
      expect(pruneResult.evicted).toEqual([rPassed.runId]);
      expect(fs.existsSync(rActive.runDir)).toBe(true);
      expect(fs.existsSync(rEvidence.runDir)).toBe(true);
      expect(fs.existsSync(rPassed.runDir)).toBe(false);

      // Consume failure evidence
      retention.consumeEvidence(rEvidence.runId);
      const prune2 = retention.prune({ maxCount: 1 });
      expect(prune2.evicted).toEqual([rEvidence.runId]);
      expect(fs.existsSync(rEvidence.runDir)).toBe(false);
      expect(fs.existsSync(rActive.runDir)).toBe(true);
    });

    it('removeRun refuses to delete active or unconsumed evidence runs', () => {
      const retention = createDiagnosticRetention({ scratchDir });
      const rActive = retention.allocate();
      expect(retention.removeRun(rActive.runId)).toEqual({ ok: false, reason: 'RUN_ACTIVE' });

      retention.completeRun(rActive.runId, { status: 'failed', hasEvidence: true });
      expect(retention.removeRun(rActive.runId)).toEqual({ ok: false, reason: 'UNCONSUMED_EVIDENCE' });

      retention.consumeEvidence(rActive.runId);
      expect(retention.removeRun(rActive.runId)).toEqual({ ok: true, runId: rActive.runId });
      expect(fs.existsSync(rActive.runDir)).toBe(false);
    });
  });

  describe('cleanup failure tracking', () => {
    it('does not claim removed when rmSync throws an error', () => {
      const mockFs = {
        ...fs,
        rmSync: jest.fn().mockImplementation(() => {
          throw Object.assign(new Error('Permission denied'), { code: 'EPERM' });
        })
      };

      const retention = createDiagnosticRetention({ scratchDir, maxCount: 1, fsImpl: mockFs });
      const handle1 = retention.allocate();
      retention.completeRun(handle1.runId);
      const handle2 = retention.allocate();
      retention.completeRun(handle2.runId);

      const pruneResult = retention.prune({ maxCount: 1 });
      expect(pruneResult.evicted).toEqual([]);
      expect(pruneResult.failures).toEqual([
        { runId: handle1.runId, reason: 'CLEANUP_FAILED' },
        { runId: handle2.runId, reason: 'CLEANUP_FAILED' }
      ]);

      const run = retention.getRun(handle1.runId);
      expect(run.evicted).toBe(false);

      const removeResult = retention.removeRun(handle1.runId);
      expect(removeResult).toEqual({ ok: false, reason: 'CLEANUP_FAILED', error: 'EPERM' });
      expect(retention.getRun(handle1.runId).evicted).toBe(false);
    });
  });

  describe('conventional coverage protection', () => {
    it('never touches conventional coverage, locks, or unowned directories', () => {
      const foreignDir = path.join(scratchDir, 'unowned-legacy-diagnostic');
      fs.mkdirSync(foreignDir, { mode: 0o700 });
      fs.writeFileSync(path.join(foreignDir, 'data.txt'), 'legacy');

      const coverageDir = path.join(scratchDir, 'coverage');
      fs.mkdirSync(coverageDir, { mode: 0o700 });
      fs.writeFileSync(path.join(coverageDir, 'coverage-final.json'), '{}');

      const lockDir = path.join(scratchDir, '.node-coverage.lock');
      fs.mkdirSync(lockDir, { mode: 0o700 });

      const retention = createDiagnosticRetention({ scratchDir, maxCount: 1 });
      const handle1 = retention.allocate();
      retention.completeRun(handle1.runId);
      const handle2 = retention.allocate();
      retention.completeRun(handle2.runId);

      const pruneResult = retention.prune({ maxCount: 1 });
      expect(pruneResult.evicted).toEqual([handle1.runId]);
      expect(fs.existsSync(handle1.runDir)).toBe(false);
      expect(fs.existsSync(handle2.runDir)).toBe(true);

      expect(fs.existsSync(foreignDir)).toBe(true);
      expect(fs.existsSync(coverageDir)).toBe(true);
      expect(fs.existsSync(lockDir)).toBe(true);
    });
  });
});
