'use strict';

const fs = require('fs');
const path = require('path');
const {
  assertScratchDirectoryIdentity,
  cleanupOwnedScratchDir,
  stageSelectiveBackupDataset
} = require('../lib/backup-selective-dataset');
const { createSelectiveBackupArchiveToFile } = require('../lib/backup-selective-export');
const { snapshotBaselineFiles } = require('../lib/backup-export');
const exportJobs = require('../lib/backup-export-jobs');
const {
  registry,
  createTempDirManager,
  writeFile
} = require('./helpers/backup-selective-dataset-fixture');

const { tempDir, cleanup } = createTempDirManager('backup-selective-dataset-cleanup-');
afterEach(cleanup);

describe('lossless scratch ownership', () => {
  test('distinguishes adjacent inode values above Number.MAX_SAFE_INTEGER', async () => {
    const notesDir = path.join(tempDir(), 'notes');
    writeFile(path.join(notesDir, 'terrariums.json'), JSON.stringify(registry));
    const scratchDir = path.join(tempDir(), 'scratch.d');
    const firstInode = 9007199254740992n;
    const originalStat = fs.statSync;
    const originalLstat = fs.lstatSync;
    const statSpy = jest.spyOn(fs, 'statSync').mockImplementation((file, options) => {
      const stat = originalStat(file, options);
      return file === scratchDir ? { ...stat, ino: options?.bigint ? firstInode : Number(firstInode) } : stat;
    });
    const lstatSpy = jest.spyOn(fs, 'lstatSync').mockImplementation((file, options) => {
      const stat = originalLstat(file, options);
      return file === scratchDir ? {
        ...stat, ino: options?.bigint ? firstInode + 1n : Number(firstInode + 1n),
        isDirectory: () => true, isSymbolicLink: () => false
      } : stat;
    });
    try {
      const dataset = await stageSelectiveBackupDataset({
        notesDir, registry, scratchDir, selection: { terrariums: ['primary'] }, ports: { snapshotBaselineFiles }
      });
      await expect(dataset.cleanup()).rejects.toMatchObject({ code: 'BACKUP_SCRATCH_IDENTITY_MISMATCH' });
      expect(fs.existsSync(scratchDir)).toBe(true);
    } finally {
      statSpy.mockRestore();
      lstatSpy.mockRestore();
    }
  });
});

describe('tmpPath foreign preservation and ownership (Parent Finding 1)', () => {
  test.each([true, false])('preserves a late foreign tmpPath when the progress callback throws: %s', async shouldThrow => {
    const notesDir = path.join(tempDir(), 'notes');
    writeFile(path.join(notesDir, 'terrariums.json'), JSON.stringify(registry));
    const outDir = tempDir();
    const tmpPath = path.join(outDir, 'late-foreign.tmp');
    const destPath = path.join(outDir, 'out.zip');
    const failure = new Error('Stopped before ZIP allocation');

    await expect(createSelectiveBackupArchiveToFile({
      notesDir, registry, selection: { terrariums: ['primary'] },
      scratchDir: path.join(outDir, 'scratch.d'), tmpPath, destPath,
      ports: { snapshotBaselineFiles },
      onProgress: progress => {
        if (progress.phase !== 'archiving') return;
        fs.writeFileSync(tmpPath, 'KEEP', { flag: 'wx', mode: 0o600 });
        if (shouldThrow) throw failure;
      }
    })).rejects.toMatchObject(shouldThrow ? { message: failure.message } : { code: 'EEXIST' });

    expect(fs.readFileSync(tmpPath, 'utf8')).toBe('KEEP');
    expect(fs.existsSync(destPath)).toBe(false);
  });

  test('preserves pre-existing foreign tmpPath on stage failure (unknown terrarium)', async () => {
    const root = tempDir();
    const notesDir = path.join(root, 'notes');
    writeFile(path.join(notesDir, 'terrariums.json'), JSON.stringify(registry, null, 2));

    const outDir = tempDir();
    const tmpPath = path.join(outDir, 'foreign.tmp');
    const destPath = path.join(outDir, 'out.zip');
    const scratchDir = path.join(outDir, 'scratch.d');

    // Plant a foreign pre-existing file at tmpPath
    writeFile(tmpPath, 'FOREIGN_PREEXISTING_TMP_KEEP');

    await expect(
      createSelectiveBackupArchiveToFile({
        notesDir,
        registry,
        selection: { terrariums: ['unknown-terrarium-id'] },
        scratchDir,
        tmpPath,
        destPath,
        ports: { snapshotBaselineFiles }
      })
    ).rejects.toMatchObject({ code: 'BACKUP_SELECTION_UNKNOWN_TERRARIUM' });

    // The foreign pre-existing tmpPath MUST survive with exact contents intact
    expect(fs.existsSync(tmpPath)).toBe(true);
    expect(fs.readFileSync(tmpPath, 'utf8')).toBe('FOREIGN_PREEXISTING_TMP_KEEP');
  });

  test('preserves pre-existing foreign tmpPath on archive writer EEXIST failure', async () => {
    const root = tempDir();
    const notesDir = path.join(root, 'notes');
    writeFile(path.join(notesDir, 'terrariums.json'), JSON.stringify(registry, null, 2));
    writeFile(path.join(notesDir, 'primary', 'enclosure_baseline.json'), '{}');

    const outDir = tempDir();
    const tmpPath = path.join(outDir, 'occupied.tmp');
    const destPath = path.join(outDir, 'out.zip');
    const scratchDir = path.join(outDir, 'scratch.d');

    // Plant a foreign pre-existing file at tmpPath
    writeFile(tmpPath, 'OCCUPIED_PREEXISTING_TMP_KEEP');

    await expect(
      createSelectiveBackupArchiveToFile({
        notesDir,
        registry,
        selection: { terrariums: ['primary'] },
        scratchDir,
        tmpPath,
        destPath,
        ports: { snapshotBaselineFiles }
      })
    ).rejects.toMatchObject({ code: 'EEXIST' });

    // The foreign pre-existing tmpPath MUST survive with exact contents intact
    expect(fs.existsSync(tmpPath)).toBe(true);
    expect(fs.readFileSync(tmpPath, 'utf8')).toBe('OCCUPIED_PREEXISTING_TMP_KEEP');
  });

  test('normal export unlinks owned tmpPath when writer succeeds', async () => {
    const root = tempDir();
    const notesDir = path.join(root, 'notes');
    writeFile(path.join(notesDir, 'terrariums.json'), JSON.stringify(registry, null, 2));
    writeFile(path.join(notesDir, 'primary', 'enclosure_baseline.json'), '{}');

    const outDir = tempDir();
    const tmpPath = path.join(outDir, 'normal.tmp');
    const destPath = path.join(outDir, 'out.zip');
    const scratchDir = path.join(outDir, 'scratch.d');

    expect(fs.existsSync(tmpPath)).toBe(false);

    const result = await createSelectiveBackupArchiveToFile({
      notesDir,
      registry,
      selection: { terrariums: ['primary'] },
      scratchDir,
      tmpPath,
      destPath,
      ports: { snapshotBaselineFiles }
    });

    expect(result.size).toBeGreaterThan(0);
    expect(fs.existsSync(destPath)).toBe(true);
    // tmpPath was atomically renamed to destPath or cleaned up
    expect(fs.existsSync(tmpPath)).toBe(false);
  });
});

describe('scratch directory identity binding and foreign replacement protection (Parent Finding 2)', () => {
  test('refuses cleanup when scratchDir is renamed and replaced with a fresh foreign directory', async () => {
    const root = tempDir();
    const notesDir = path.join(root, 'notes');
    writeFile(path.join(notesDir, 'terrariums.json'), JSON.stringify(registry, null, 2));
    writeFile(path.join(notesDir, 'primary', 'enclosure_baseline.json'), '{}');

    const outDir = tempDir();
    const scratchDir = path.join(outDir, 'scratch.d');

    const dataset = await stageSelectiveBackupDataset({
      notesDir,
      registry,
      selection: { terrariums: ['primary'] },
      scratchDir,
      ports: { snapshotBaselineFiles }
    });

    expect(fs.existsSync(scratchDir)).toBe(true);

    // Rename the original scratch directory elsewhere (as a backup operator might)
    const backupName = path.join(outDir, 'backup-staged-copy.d');
    fs.renameSync(dataset.scratchDir, backupName);

    // Now plant a NEW foreign directory with the SAME path and write a foreign file
    fs.mkdirSync(dataset.scratchDir);
    const foreignFile = path.join(dataset.scratchDir, 'FOREIGN_KEEP.txt');
    fs.writeFileSync(foreignFile, 'do-not-delete-me');

    // cleanup() must refuse because dev/ino does not match the allocated directory
    await expect(dataset.cleanup()).rejects.toMatchObject({ code: 'BACKUP_SCRATCH_IDENTITY_MISMATCH' });

    // The foreign directory and file MUST survive untouched
    expect(fs.existsSync(dataset.scratchDir)).toBe(true);
    expect(fs.readFileSync(foreignFile, 'utf8')).toBe('do-not-delete-me');

    // The original renamed directory MUST ALSO survive untouched (we never delete renamed paths)
    expect(fs.existsSync(backupName)).toBe(true);
  });

  test('refuses cleanup without traversal or deletion when scratchDir is replaced by a symlink', async () => {
    const root = tempDir();
    const notesDir = path.join(root, 'notes');
    writeFile(path.join(notesDir, 'terrariums.json'), JSON.stringify(registry, null, 2));
    writeFile(path.join(notesDir, 'primary', 'enclosure_baseline.json'), '{}');

    const outDir = tempDir();
    const scratchDir = path.join(outDir, 'scratch.d');

    const dataset = await stageSelectiveBackupDataset({
      notesDir,
      registry,
      selection: { terrariums: ['primary'] },
      scratchDir,
      ports: { snapshotBaselineFiles }
    });

    // Remove the allocated directory
    fs.rmSync(dataset.scratchDir, { recursive: true });

    // Create a real target directory with a file that must never be deleted
    const targetDir = tempDir();
    const sentinelFile = path.join(targetDir, 'sentinel.txt');
    fs.writeFileSync(sentinelFile, 'sentinel-keep');

    // Point scratchDir at targetDir via a symlink
    fs.symlinkSync(targetDir, dataset.scratchDir);

    // cleanup() must refuse without traversing or unlinking
    await expect(dataset.cleanup()).rejects.toMatchObject({ code: 'BACKUP_SCRATCH_IDENTITY_MISMATCH' });

    // The symlink survives and the target directory contents survive
    expect(fs.lstatSync(dataset.scratchDir).isSymbolicLink()).toBe(true);
    expect(fs.readFileSync(sentinelFile, 'utf8')).toBe('sentinel-keep');
  });

  test('refuses cleanup when scratchDir is replaced by a non-directory file', async () => {
    const root = tempDir();
    const notesDir = path.join(root, 'notes');
    writeFile(path.join(notesDir, 'terrariums.json'), JSON.stringify(registry, null, 2));
    writeFile(path.join(notesDir, 'primary', 'enclosure_baseline.json'), '{}');

    const outDir = tempDir();
    const scratchDir = path.join(outDir, 'scratch.d');

    const dataset = await stageSelectiveBackupDataset({
      notesDir,
      registry,
      selection: { terrariums: ['primary'] },
      scratchDir,
      ports: { snapshotBaselineFiles }
    });

    // Remove original directory and place a regular file at the same path
    fs.rmSync(dataset.scratchDir, { recursive: true });
    fs.writeFileSync(dataset.scratchDir, 'foreign-file-payload');

    await expect(dataset.cleanup()).rejects.toMatchObject({ code: 'BACKUP_SCRATCH_IDENTITY_MISMATCH' });

    expect(fs.readFileSync(dataset.scratchDir, 'utf8')).toBe('foreign-file-payload');
  });

  test('resolves cleanly when scratchDir was renamed elsewhere and path is absent (ENOENT)', async () => {
    const root = tempDir();
    const notesDir = path.join(root, 'notes');
    writeFile(path.join(notesDir, 'terrariums.json'), JSON.stringify(registry, null, 2));
    writeFile(path.join(notesDir, 'primary', 'enclosure_baseline.json'), '{}');

    const outDir = tempDir();
    const scratchDir = path.join(outDir, 'scratch.d');

    const dataset = await stageSelectiveBackupDataset({
      notesDir,
      registry,
      selection: { terrariums: ['primary'] },
      scratchDir,
      ports: { snapshotBaselineFiles }
    });

    const elsewhere = path.join(outDir, 'moved-away.d');
    fs.renameSync(dataset.scratchDir, elsewhere);

    // ENOENT check resolves cleanly
    await expect(dataset.cleanup()).resolves.toBeUndefined();

    // The moved directory elsewhere was NOT touched
    expect(fs.existsSync(elsewhere)).toBe(true);
  });

  test('assertScratchDirectoryIdentity unit checks for parent replacement, missing identity, and missing parent', () => {
    expect(() => assertScratchDirectoryIdentity('/tmp/scratch', null)).toThrow(
      expect.objectContaining({ code: 'BACKUP_SCRATCH_UNOWNED' })
    );

    const dir = tempDir();
    const stat = fs.statSync(dir);
    const validIdentity = {
      canonicalParent: fs.realpathSync(path.dirname(dir)),
      dev: BigInt(stat.dev),
      ino: BigInt(stat.ino)
    };

    expect(assertScratchDirectoryIdentity(dir, validIdentity)).toBe(true);

    // Parent mismatch
    const mismatchedIdentity = {
      ...validIdentity,
      canonicalParent: '/nonexistent-parent-different'
    };
    expect(() => assertScratchDirectoryIdentity(dir, mismatchedIdentity)).toThrow(
      expect.objectContaining({ code: 'BACKUP_SCRATCH_IDENTITY_MISMATCH' })
    );

    // Missing parent directory
    const missingParentPath = path.join('/nonexistent-parent-xyz', 'scratch');
    expect(assertScratchDirectoryIdentity(missingParentPath, validIdentity)).toBe(false);

    // Non-ENOENT realpath error rethrown
    const realpathSpy = jest.spyOn(fs, 'realpathSync').mockImplementationOnce(() => {
      const err = new Error('realpath permission denied');
      err.code = 'EACCES';
      throw err;
    });
    expect(() => assertScratchDirectoryIdentity(dir, validIdentity)).toThrow('realpath permission denied');
    realpathSpy.mockRestore();

    // Non-ENOENT lstat error rethrown
    const lstatSpy = jest.spyOn(fs, 'lstatSync').mockImplementationOnce(() => {
      const err = new Error('lstat permission denied');
      err.code = 'EACCES';
      throw err;
    });
    expect(() => assertScratchDirectoryIdentity(dir, validIdentity)).toThrow('lstat permission denied');
    lstatSpy.mockRestore();

    // Absent scratch returns null in cleanupOwnedScratchDir
    const absentScratch = path.join(path.dirname(dir), 'absent-scratch-child-' + Date.now());
    expect(cleanupOwnedScratchDir(absentScratch, validIdentity)).toBeNull();
  });
});

describe('cleanup token retryability, falsy error preservation, and simultaneous failure combinations (Parent Finding 3)', () => {
  test('cleanup token retryability: first call throws Error, second call retries and succeeds, third call is idempotent no-op', async () => {
    const root = tempDir();
    const notesDir = path.join(root, 'notes');
    writeFile(path.join(notesDir, 'terrariums.json'), JSON.stringify(registry, null, 2));
    writeFile(path.join(notesDir, 'primary', 'enclosure_baseline.json'), '{}');

    const outDir = tempDir();
    const scratchDir = path.join(outDir, 'scratch.d');

    const dataset = await stageSelectiveBackupDataset({
      notesDir,
      registry,
      selection: { terrariums: ['primary'] },
      scratchDir,
      ports: { snapshotBaselineFiles }
    });

    expect(fs.existsSync(scratchDir)).toBe(true);

    // Simulate first cleanup failing due to temporary file lock / EBUSY
    const rmSpy = jest.spyOn(exportJobs, 'removeScratchDir').mockImplementationOnce(() => {
      throw new Error('EBUSY: resource busy');
    });

    // First call rejects
    await expect(dataset.cleanup()).rejects.toThrow('EBUSY: resource busy');

    // Directory still exists
    expect(fs.existsSync(scratchDir)).toBe(true);

    // Second call retries (cleaned was NOT set) and succeeds
    await expect(dataset.cleanup()).resolves.toBeUndefined();
    expect(fs.existsSync(scratchDir)).toBe(false);

    // Third call is an idempotent no-op
    await expect(dataset.cleanup()).resolves.toBeUndefined();

    rmSpy.mockRestore();
  });

  test('cleanup token retryability: first call throws falsy 0, second call retries and succeeds, third call is idempotent no-op', async () => {
    const root = tempDir();
    const notesDir = path.join(root, 'notes');
    writeFile(path.join(notesDir, 'terrariums.json'), JSON.stringify(registry, null, 2));
    writeFile(path.join(notesDir, 'primary', 'enclosure_baseline.json'), '{}');

    const outDir = tempDir();
    const scratchDir = path.join(outDir, 'scratch.d');

    const dataset = await stageSelectiveBackupDataset({
      notesDir,
      registry,
      selection: { terrariums: ['primary'] },
      scratchDir,
      ports: { snapshotBaselineFiles }
    });

    expect(fs.existsSync(scratchDir)).toBe(true);

    // Throw falsy 0
    const rmSpy = jest.spyOn(exportJobs, 'removeScratchDir').mockImplementationOnce(() => {
      throw 0;
    });

    // First call rejects with 0 (not swallowed!)
    await expect(dataset.cleanup()).rejects.toBe(0);

    // Directory still exists
    expect(fs.existsSync(scratchDir)).toBe(true);

    // Second call retries and succeeds
    await expect(dataset.cleanup()).resolves.toBeUndefined();
    expect(fs.existsSync(scratchDir)).toBe(false);

    // Third call is an idempotent no-op
    await expect(dataset.cleanup()).resolves.toBeUndefined();

    rmSpy.mockRestore();
  });

  test('createSelectiveBackupArchiveToFile tracks falsy thrown errors from onProgress and does not return success', async () => {
    const root = tempDir();
    const notesDir = path.join(root, 'notes');
    writeFile(path.join(notesDir, 'terrariums.json'), JSON.stringify(registry, null, 2));
    writeFile(path.join(notesDir, 'primary', 'enclosure_baseline.json'), '{}');

    const outDir = tempDir();
    const tmpPath = path.join(outDir, 'out.tmp');
    const destPath = path.join(outDir, 'out.zip');
    const scratchDir = path.join(outDir, 'scratch.d');

    await expect(
      createSelectiveBackupArchiveToFile({
        notesDir,
        registry,
        selection: { terrariums: ['primary'] },
        scratchDir,
        tmpPath,
        destPath,
        onProgress: () => {
          throw false;
        },
        ports: { snapshotBaselineFiles }
      })
    ).rejects.toBe(false);

    expect(fs.existsSync(destPath)).toBe(false);
  });

  test('createSelectiveBackupArchiveToFile preserves BOTH dataset cleanup and tmp cleanup errors when both fail simultaneously', async () => {
    const root = tempDir();
    const notesDir = path.join(root, 'notes');
    writeFile(path.join(notesDir, 'terrariums.json'), JSON.stringify(registry, null, 2));
    writeFile(path.join(notesDir, 'primary', 'enclosure_baseline.json'), '{}');

    const outDir = tempDir();
    const tmpPath = path.join(outDir, 'out.tmp');
    const destPath = path.join(outDir, 'out.zip');
    const scratchDir = path.join(outDir, 'scratch.d');

    const originalUnlink = fs.unlinkSync;
    const unlinkSpy = jest.spyOn(fs, 'unlinkSync').mockImplementation(p => {
      if (p === tmpPath) {
        const err = new Error('tmp unlink permission denied');
        err.code = 'EACCES_TMP';
        throw err;
      }
      return originalUnlink(p);
    });
    const renameFailure = Object.assign(new Error('Archive publication failed'), { code: 'EACCES_PUBLISH' });
    const renameSpy = jest.spyOn(fs, 'rename').mockImplementation((_source, _destination, callback) => callback(renameFailure));

    const rmSpy = jest.spyOn(exportJobs, 'removeScratchDir').mockImplementation(dir => {
      if (dir === scratchDir) {
        const err = new Error('scratch rm permission denied');
        err.code = 'EACCES_SCRATCH';
        throw err;
      }
      return fs.rmSync(dir, { recursive: true });
    });

    try {
      let caughtError = null;
      try {
        await createSelectiveBackupArchiveToFile({
          notesDir,
          registry,
          selection: { terrariums: ['primary'] },
          scratchDir,
          tmpPath,
          destPath,
          ports: { snapshotBaselineFiles }
        });
      } catch (err) {
        caughtError = err;
      }

      expect(caughtError).toBeDefined();
      expect(caughtError).toBeInstanceOf(AggregateError);
      const collectCodes = error => [error?.code, ...(error instanceof AggregateError ? error.errors.flatMap(collectCodes) : [])];
      const errorCodes = collectCodes(caughtError);
      expect(errorCodes).toContain('EACCES_PUBLISH');
      expect(errorCodes).toContain('EACCES_TMP');
      expect(errorCodes).toContain('EACCES_SCRATCH');
    } finally {
      unlinkSpy.mockRestore();
      renameSpy.mockRestore();
      rmSpy.mockRestore();
    }
  });
});
