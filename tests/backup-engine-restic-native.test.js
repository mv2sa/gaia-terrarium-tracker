'use strict';

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { createResticRepository } = require('../lib/backup-engine-restic');

describe('Native Restic Execution Acceptance Suite', () => {
  const engineDirEnv = process.env.BW_C20_TEST_ENGINE_DIR;
  const runNative = engineDirEnv ? describe : describe.skip;

  if (engineDirEnv) {
    test('when BW_C20_TEST_ENGINE_DIR supplied real restic MUST exist and fail if missing', () => {
      const expectedBinary = path.join(engineDirEnv, 'restic');
      expect(fs.existsSync(expectedBinary)).toBe(true);
    });
  }

  runNative('End-to-End Real Restic Repository Acceptance', () => {
    let testRoot;
    let repoDir;
    let passwordFile;
    let wrongPasswordFile;
    let scratchDir;
    let sourceDir;
    let targetDir;
    let repo;
    let binaryCandidate;

    beforeEach(() => {
      jest.restoreAllMocks(); // Ensure no fake hashes or spies touch native execution!

      testRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'restic-native-drill-'));
      fs.chmodSync(testRoot, 0o700);

      binaryCandidate = path.join(process.env.BW_C20_TEST_ENGINE_DIR, 'restic');

      repoDir = path.join(testRoot, 'real-repo');
      scratchDir = path.join(testRoot, 'real-scratch');
      fs.mkdirSync(scratchDir, { mode: 0o700 });

      passwordFile = path.join(testRoot, 'held-password.txt');
      fs.writeFileSync(passwordFile, 'correct-master-drill-passphrase\n', { mode: 0o600 });

      wrongPasswordFile = path.join(testRoot, 'wrong-password.txt');
      fs.writeFileSync(wrongPasswordFile, 'incorrect-wrong-passphrase\n', { mode: 0o600 });

      sourceDir = path.join(testRoot, 'source');
      fs.mkdirSync(sourceDir, { mode: 0o700 });

      targetDir = path.join(testRoot, 'target');
      fs.mkdirSync(targetDir, { mode: 0o700 });

      repo = createResticRepository({
        binaryPath: binaryCandidate,
        repositoryDir: repoDir,
        passwordFile,
        scratchDir
      });
    });

    afterEach(() => {
      try {
        fs.rmSync(testRoot, { recursive: true, force: true });
      } catch (_) {}
    });

    test(
      'runs complete drill: init -> capture C1 & C2 -> delete source/cache -> exact restore C1 bytes/mtimes -> wrong key fails -> verify check passes',
      async () => {
        // 1. Explicit initialize
        const initResult = await repo.initialize();
        expect(initResult.initialized).toBe(true);
        expect(fs.existsSync(path.join(repoDir, 'config'))).toBe(true);

        // 2. Generate arbitrary payload data for C1 (files with specific bytes and explicit mtimes)
        const c1File1 = path.join(sourceDir, 'file1.txt');
        const c1Data1 = 'alpha-payload-data-' + crypto.randomBytes(64).toString('hex') + '\n';
        fs.writeFileSync(c1File1, c1Data1, { mode: 0o600 });
        const mtime1 = new Date('2024-03-15T10:30:00Z');
        fs.utimesSync(c1File1, mtime1, mtime1);

        const c1SubDir = path.join(sourceDir, 'nested');
        fs.mkdirSync(c1SubDir, { mode: 0o700 });
        const c1File2 = path.join(c1SubDir, 'file2.bin');
        const c1Data2 = crypto.randomBytes(512);
        fs.writeFileSync(c1File2, c1Data2, { mode: 0o600 });
        const mtime2 = new Date('2024-04-20T14:45:00Z');
        fs.utimesSync(c1File2, mtime2, mtime2);

        // 3. Capture C1
        const c1Backup = await repo.backup({ inputDir: sourceDir, tag: 'c1-snapshot' });
        expect(c1Backup.nativeId).toMatch(/^[0-9a-f]{64}$/);
        expect(c1Backup.tag).toBe('c1-snapshot');
        expect(c1Backup.summary.files_new).toBe(2);
        expect(c1Backup.summary.total_files_processed).toBe(2);

        // 4. Mutate source for C2: modify file1, add file3
        const c2Data1 = 'mutated-c2-payload-' + crypto.randomBytes(64).toString('hex') + '\n';
        fs.writeFileSync(c1File1, c2Data1, { mode: 0o600 });
        const mtime1Mutated = new Date('2024-05-01T08:00:00Z');
        fs.utimesSync(c1File1, mtime1Mutated, mtime1Mutated);

        const c2File3 = path.join(sourceDir, 'file3.txt');
        const c2Data3 = 'new-file-in-c2\n';
        fs.writeFileSync(c2File3, c2Data3, { mode: 0o600 });
        const mtime3 = new Date('2024-05-02T09:00:00Z');
        fs.utimesSync(c2File3, mtime3, mtime3);

        // Capture C2
        const c2Backup = await repo.backup({ inputDir: sourceDir, tag: 'c2-snapshot' });
        expect(c2Backup.nativeId).toMatch(/^[0-9a-f]{64}$/);
        expect(c2Backup.tag).toBe('c2-snapshot');
        expect(c2Backup.nativeId).not.toBe(c1Backup.nativeId);

        // 5. Delete source and cache directory
        fs.rmSync(sourceDir, { recursive: true, force: true });
        expect(fs.existsSync(sourceDir)).toBe(false);

        const cacheDir = path.join(scratchDir, 'cache');
        if (fs.existsSync(cacheDir)) {
          fs.rmSync(cacheDir, { recursive: true, force: true });
        }

        // 6. Restore original C1 snapshot to fresh targetDir
        const restoreResult = await repo.restore({
          nativeId: c1Backup.nativeId,
          targetDir
        });
        expect(restoreResult.restored).toBe(true);
        expect(restoreResult.nativeId).toBe(c1Backup.nativeId);
        expect(restoreResult.targetDir).toBe(targetDir);

        // 7. Verify exact original C1 bytes and mtimes
        const restoredFile1 = path.join(targetDir, 'file1.txt');
        const restoredFile2 = path.join(targetDir, 'nested', 'file2.bin');
        const restoredFile3 = path.join(targetDir, 'file3.txt');

        expect(fs.existsSync(restoredFile1)).toBe(true);
        expect(fs.existsSync(restoredFile2)).toBe(true);
        expect(fs.existsSync(restoredFile3)).toBe(false);

        expect(fs.readFileSync(restoredFile1, 'utf8')).toBe(c1Data1);
        expect(fs.readFileSync(restoredFile2)).toEqual(c1Data2);

        const stat1 = fs.statSync(restoredFile1);
        const stat2 = fs.statSync(restoredFile2);
        expect(Math.floor(stat1.mtimeMs / 1000)).toBe(Math.floor(mtime1.getTime() / 1000));
        expect(Math.floor(stat2.mtimeMs / 1000)).toBe(Math.floor(mtime2.getTime() / 1000));

        // 8. Wrong key fails / unpublished drill
        const wrongScratch = path.join(testRoot, 'wrong-scratch');
        fs.mkdirSync(wrongScratch, { mode: 0o700 });
        const wrongRepo = createResticRepository({
          binaryPath: binaryCandidate,
          repositoryDir: repoDir,
          passwordFile: wrongPasswordFile,
          scratchDir: wrongScratch
        });

        const freshWrongTarget = path.join(testRoot, 'wrong-target');
        fs.mkdirSync(freshWrongTarget, { mode: 0o700 });

        await expect(wrongRepo.restore({ nativeId: c1Backup.nativeId, targetDir: freshWrongTarget }))
          .rejects.toMatchObject({ code: 'ERR_RESTIC_AUTH_FAILED' });
        expect(fs.readdirSync(freshWrongTarget)).toHaveLength(0);

        // 9. Verify command passes
        const verifyResult = await repo.verify();
        expect(verifyResult).toEqual({ verified: true });
      },
      30000
    );
  });
});
