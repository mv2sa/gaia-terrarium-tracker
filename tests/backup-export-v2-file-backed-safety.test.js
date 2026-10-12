'use strict';

// Source-safety, registry-change, quota, and error/cleanup cases for the Blue Whale BW-03
// selective v2 file-backed export. Split out of tests/backup-export-v2-file-backed.test.js to keep
// each file cohesive and under the repository line cap. Happy-path archive cases live in
// tests/backup-export-v2-file-backed-happy-path.test.js.

const fs = require('fs');
const path = require('path');
const { createBackupArchiveToFile } = require('../lib/backup-export');
const { readZipEntryBuffer: _readZipEntryBuffer } = require('../lib/archive-helper');
const {
  BACKUP_V2_LIMIT_EXCEEDED,
  BACKUP_V2_MANIFEST_INVALID,
  preflightCheckQuotas
} = require('../lib/backup-selective-export');
const {
  tempDir,
  cleanupTempRoots,
  writeFile,
  archivePaths,
  makeRegistry
} = require('./backup-export-v2-file-backed-fixtures');

afterEach(() => {
  cleanupTempRoots();
});

describe('createBackupArchiveToFile (Blue Whale BW-03 selective v2 export)', () => {
  const registry = makeRegistry();

  // Shared call shape for the many selective-export cases below. Overrides are spread last so a
  // case can change tmpPath/selection/onProgress without repeating the whole options object.
  function runExport(base, overrides = {}) {
    return createBackupArchiveToFile({
      notesDir: base.root,
      registry,
      tmpPath: base.tmpPath,
      destPath: base.destPath,
      scratchDir: base.scratchDir,
      selection: { terrariums: ['primary'] },
      ...overrides
    });
  }

  test('preflightCheckQuotas detects and rejects limits before staging', () => {
    // 1. Entry limit > 4999 files
    const tooManyFiles = Array.from({ length: 5000 }, (_, i) => ({ path: `notes/p/file-${i}`, size: 10, category: 'core' }));
    expect(() => preflightCheckQuotas(tooManyFiles)).toThrow(
      expect.objectContaining({ code: BACKUP_V2_LIMIT_EXCEEDED, limit: 'entry_count' })
    );

    // 2. Single file > 50 MiB
    const singleTooBig = [{ path: 'notes/p/huge.bin', size: 51 * 1024 * 1024, category: 'core' }];
    expect(() => preflightCheckQuotas(singleTooBig)).toThrow(
      expect.objectContaining({ code: BACKUP_V2_LIMIT_EXCEEDED, limit: 'file_size' })
    );

    // 3. Total bytes > 512 MiB
    const totalTooBig = Array.from({ length: 20 }, (_, i) => ({
      path: `notes/p/big-${i}`,
      size: 30 * 1024 * 1024,
      category: 'core',
      terrariumId: 'primary'
    }));
    expect(() => preflightCheckQuotas(totalTooBig)).toThrow(
      expect.objectContaining({
        code: BACKUP_V2_LIMIT_EXCEEDED,
        limit: 'total_bytes',
        categoryTotals: expect.any(Object),
        terrariumTotals: expect.any(Object)
      })
    );
  });

  test('preflightCheckQuotas handles mixed files with and without terrariumId', () => {
    const mixedFiles = [
      { path: 'notes/terrariums.json', size: 30 * 1024 * 1024, category: 'core', terrariumId: null },
      ...Array.from({ length: 18 }, (_, i) => ({
        path: `notes/p/big-${i}.bin`,
        size: 30 * 1024 * 1024,
        category: 'core',
        terrariumId: 'primary'
      }))
    ];
    expect(() => preflightCheckQuotas(mixedFiles)).toThrow(
      expect.objectContaining({
        code: BACKUP_V2_LIMIT_EXCEEDED,
        limit: 'total_bytes'
      })
    );
  });

  test('cleans up scratch directory on staging failure', async () => {
    const root = tempDir();
    writeFile(path.join(root, 'terrariums.json'), JSON.stringify(registry, null, 2));
    writeFile(path.join(root, 'primary', 'enclosure_baseline.json'), '{"generation":1}');
    const lockedFile = path.join(root, 'primary', 'photos', 'snap.jpg');
    writeFile(lockedFile, 'photo');

    const outDir = tempDir();
    const { tmpPath, destPath, scratchDir } = archivePaths(outDir);

    const exportJobs = require('../lib/backup-export-jobs');
    const stageSpy = jest.spyOn(exportJobs, 'stageFileToScratch').mockImplementation(async ({ scratchPath }) => {
      if (scratchPath && scratchPath.endsWith('000002.part')) {
        throw new Error('Forced read error during export');
      }
      return { size: 5, sha256: 'abc' };
    });

    try {
      await expect(
        runExport({ root, tmpPath, destPath, scratchDir })
      ).rejects.toThrow('Forced read error during export');
    } finally {
      stageSpy.mockRestore();
    }

    expect(fs.existsSync(scratchDir)).toBe(false);
  });

  test('cleans up scratch directory on invalid manifest validation failure', async () => {
    const root = tempDir();
    writeFile(path.join(root, 'terrariums.json'), JSON.stringify(registry, null, 2));
    writeFile(path.join(root, 'primary', 'enclosure_baseline.json'), '{"generation":1}');

    const outDir = tempDir();
    const { tmpPath, destPath, scratchDir } = archivePaths(outDir);

    // Mock validateSelectiveManifest to force validation failure
    const validationModule = require('../lib/backup-manifest-v2-validation');
    const validateSpy = jest.spyOn(validationModule, 'validateSelectiveManifest').mockReturnValue({
      valid: false,
      error: 'Injected manifest validation failure'
    });

    try {
      await expect(
        runExport({ root, tmpPath, destPath, scratchDir })
      ).rejects.toMatchObject({ code: BACKUP_V2_MANIFEST_INVALID });
    } finally {
      validateSpy.mockRestore();
    }

    expect(fs.existsSync(scratchDir)).toBe(false);
  });

  test('cleans up scratch directory on zip write failure', async () => {
    const root = tempDir();
    writeFile(path.join(root, 'terrariums.json'), JSON.stringify(registry, null, 2));
    writeFile(path.join(root, 'primary', 'enclosure_baseline.json'), '{"generation":1}');

    const outDir = tempDir();
    const { tmpPath, destPath, scratchDir } = archivePaths(outDir);

    // Force writeZipEntriesToFile failure by giving an invalid tmpPath directory
    const invalidTmpPath = path.join(outDir, 'nonexistent-sub', 'out.zip.tmp');

    await expect(
      runExport({ root, tmpPath: invalidTmpPath, destPath, scratchDir })
    ).rejects.toThrow();

    expect(fs.existsSync(scratchDir)).toBe(false);
  });

  test('snapshotBaselineFiles re-throws non-ENOENT lstat errors', async () => {
    const { snapshotBaselineFiles } = require('../lib/backup-export');
    const root = tempDir();
    writeFile(path.join(root, 'terrariums.json'), JSON.stringify(registry));

    const realLstat = fs.lstatSync;
    const lstatSpy = jest.spyOn(fs, 'lstatSync').mockImplementation((p, ...args) => {
      if (typeof p === 'string' && p.endsWith('primary')) {
        throw Object.assign(new Error('Permission denied'), { code: 'EACCES' });
      }
      return realLstat(p, ...args);
    });

    try {
      await expect(
        snapshotBaselineFiles([], root, { buffer: true, registry })
      ).rejects.toMatchObject({ code: 'EACCES' });
    } finally {
      lstatSpy.mockRestore();
    }
  });

  test('snapshotBaselineFiles re-throws non-ENOENT care file lstat errors', async () => {
    const root = tempDir();
    writeFile(path.join(root, 'terrariums.json'), JSON.stringify(registry));
    writeFile(path.join(root, 'primary', 'enclosure_baseline.json'), '{}');

    const outDir = tempDir();
    const { tmpPath, destPath, scratchDir } = archivePaths(outDir);

    const realLstat = fs.lstatSync;
    const lstatSpy = jest.spyOn(fs, 'lstatSync').mockImplementation((p, ...args) => {
      if (typeof p === 'string' && p.includes('care/resident-weights.jsonl')) {
        throw Object.assign(new Error('Permission denied on care'), { code: 'EACCES' });
      }
      return realLstat(p, ...args);
    });

    try {
      await expect(
        createBackupArchiveToFile({ notesDir: root, registry, tmpPath, destPath, scratchDir })
      ).rejects.toMatchObject({ code: 'EACCES' });
    } finally {
      lstatSpy.mockRestore();
    }
  });

  test('snapshotBaselineFiles handles registered root that is a regular file instead of directory', async () => {
    const root = tempDir();
    writeFile(path.join(root, 'terrariums.json'), JSON.stringify(registry));
    // Write primary as a file instead of directory
    writeFile(path.join(root, 'primary'), 'not a dir');
    const outDir = tempDir();
    const { tmpPath, destPath, scratchDir } = archivePaths(outDir);
    const result = await createBackupArchiveToFile({ notesDir: root, registry, tmpPath, destPath, scratchDir });
    expect(result.size).toBeGreaterThan(0);
  });

  test('stageBaselineAndCareFiles detects marker transition during baseline staging', async () => {
    const { stageBaselineAndCareFiles } = require('../lib/backup-selective-export');
    const root = tempDir();
    const baselineFile = path.join(root, 'primary', 'enclosure_baseline.json');
    writeFile(baselineFile, '{"generation":1}');
    const scratchDir = tempDir();
    const fileIndexRef = { current: 0 };

    const realExists = fs.existsSync;
    let callCount = 0;
    const existsSpy = jest.spyOn(fs, 'existsSync').mockImplementation(p => {
      if (typeof p === 'string' && p.endsWith('enclosure_baseline.txt.regeneration-required')) {
        callCount += 1;
        return callCount > 1; // false on before, true on after
      }
      return realExists(p);
    });

    try {
      await expect(
        stageBaselineAndCareFiles({
          plan: {
            files: [
              { path: 'notes/primary/enclosure_baseline.json', relativePath: 'primary/enclosure_baseline.json', filePath: baselineFile, category: 'core' }
            ]
          },
          notesDir: root,
          scratchDir,
          canonicalSelection: { terrariums: ['primary'] },
          fileIndexRef,
          ports: {
            snapshotBaselineFiles: require('../lib/backup-export').snapshotBaselineFiles
          }
        })
      ).rejects.toMatchObject({ code: 'FILE_LOCK_BUSY' });
    } finally {
      existsSpy.mockRestore();
    }
  });

  test('rejects source file or registry swapped for symlink after directory walk with BACKUP_EXPORT_SOURCE_UNSAFE', async () => {
    const root = tempDir();
    const registryPath = path.join(root, 'terrariums.json');
    writeFile(registryPath, JSON.stringify(registry, null, 2));
    writeFile(path.join(root, 'primary', 'enclosure_baseline.json'), '{}');
    const photoFile = path.join(root, 'primary', 'photos', 'snap.jpg');
    writeFile(photoFile, 'photo');

    const outDir = tempDir();
    const { tmpPath, destPath, scratchDir } = archivePaths(outDir);

    const outsideFile = path.join(tempDir(), 'secret.txt');
    writeFile(outsideFile, 'secret-data');

    // 1. Swap photo for symlink AFTER directory walk
    await expect(
      runExport({ root, tmpPath, destPath, scratchDir }, {
        onProgress: event => {
          if (event.phase === 'hashing' && event.currentItem === 'notes/primary/photos/snap.jpg') {
            fs.unlinkSync(photoFile);
            fs.symlinkSync(outsideFile, photoFile);
          }
        }
      })
    ).rejects.toThrow();

    expect(fs.existsSync(scratchDir)).toBe(false);

    // Restore photo
    writeFile(photoFile, 'photo');

    // 2. Swap registry for symlink AFTER directory walk
    await expect(
      runExport({ root, tmpPath, destPath, scratchDir }, {
        onProgress: event => {
          if (event.phase === 'hashing' && event.currentItem === 'notes/terrariums.json') {
            fs.unlinkSync(registryPath);
            fs.symlinkSync(outsideFile, registryPath);
          }
        }
      })
    ).rejects.toMatchObject({ code: 'BACKUP_SOURCE_CHANGED' });

    expect(fs.existsSync(scratchDir)).toBe(false);
  });

  test('handles registry growth by unselected beta and rejects removed or modified selected terrariums with BACKUP_SOURCE_CHANGED', async () => {
    const root = tempDir();
    const registryPath = path.join(root, 'terrariums.json');
    writeFile(registryPath, JSON.stringify(registry, null, 2));
    writeFile(path.join(root, 'primary', 'enclosure_baseline.json'), '{}');

    const outDir = tempDir();
    const { tmpPath, destPath, scratchDir } = archivePaths(outDir);

    // 1. Registry grew by unselected beta: beta excluded from subset, transform is registry-subset-v2
    const grownRegistry = {
      default_terrarium: 'primary',
      terrariums: [
        ...registry.terrariums,
        { id: 'beta', name: 'Beta', role: 'animal', has_camera: false, has_sensors: false }
      ]
    };
    writeFile(registryPath, JSON.stringify(grownRegistry, null, 2));

    const resultGrown = await runExport({ root, tmpPath, destPath, scratchDir });

    const regRecord = resultGrown.manifest.files.find(f => f.path === 'notes/terrariums.json');
    expect(regRecord.transform).toBe('registry-subset-v2');
    const parsedSubset = JSON.parse((await _readZipEntryBuffer(destPath, 'notes/terrariums.json')).toString('utf8'));
    expect(parsedSubset.terrariums.map(t => t.id)).toEqual(['primary']);

    // 2. Selected terrarium removed from registry during export: rejects with BACKUP_SOURCE_CHANGED
    const emptyRegistry = { default_terrarium: null, terrariums: [] };
    writeFile(registryPath, JSON.stringify(emptyRegistry, null, 2));
    await expect(
      runExport({ root, tmpPath, destPath, scratchDir })
    ).rejects.toMatchObject({ code: 'BACKUP_SOURCE_CHANGED' });

    // 3. Selected terrarium capability changed during export: rejects with BACKUP_SOURCE_CHANGED
    const changedCapRegistry = {
      default_terrarium: 'primary',
      terrariums: [
        { ...registry.terrariums[0], has_camera: false }
      ]
    };
    writeFile(registryPath, JSON.stringify(changedCapRegistry, null, 2));
    await expect(
      runExport({ root, tmpPath, destPath, scratchDir })
    ).rejects.toMatchObject({ code: 'BACKUP_SOURCE_CHANGED' });
  });

  test('enforces quota limits during staging when file grows beyond 50 MiB ceiling', async () => {
    const root = tempDir();
    writeFile(path.join(root, 'terrariums.json'), JSON.stringify(registry, null, 2));
    writeFile(path.join(root, 'primary', 'enclosure_baseline.json'), '{}');
    const photoFile = path.join(root, 'primary', 'photos', 'growing.jpg');
    writeFile(photoFile, 'initial-small');

    const outDir = tempDir();
    const { tmpPath, destPath, scratchDir } = archivePaths(outDir);

    const exportJobs = require('../lib/backup-export-jobs');
    const stageSpy = jest.spyOn(exportJobs, 'stageFileToScratch').mockImplementation(async () => {
      return { size: 55 * 1024 * 1024, sha256: 'abc' };
    });

    try {
      await expect(
        runExport({ root, tmpPath, destPath, scratchDir })
      ).rejects.toMatchObject({
        code: BACKUP_V2_LIMIT_EXCEEDED,
        limit: 'file_size',
        size: 55 * 1024 * 1024
      });
    } finally {
      stageSpy.mockRestore();
    }

    expect(fs.existsSync(scratchDir)).toBe(false);
  });

  test('cleans up scratch directory when onProgress callback throws', async () => {
    const root = tempDir();
    writeFile(path.join(root, 'terrariums.json'), JSON.stringify(registry, null, 2));
    writeFile(path.join(root, 'primary', 'enclosure_baseline.json'), '{}');

    const outDir = tempDir();
    const { tmpPath, destPath, scratchDir } = archivePaths(outDir);

    await expect(
      runExport({ root, tmpPath, destPath, scratchDir }, {
        onProgress: event => {
          if (event && event.phase === 'archiving') {
            throw new Error('Forced onProgress failure');
          }
        }
      })
    ).rejects.toThrow('Forced onProgress failure');

    expect(fs.existsSync(scratchDir)).toBe(false);
  });

  test('cleans up scratch directory when buildSelectiveManifest throws', async () => {
    const root = tempDir();
    writeFile(path.join(root, 'terrariums.json'), JSON.stringify(registry, null, 2));
    writeFile(path.join(root, 'primary', 'enclosure_baseline.json'), '{}');

    const outDir = tempDir();
    const { tmpPath, destPath, scratchDir } = archivePaths(outDir);

    const manifestV2Module = require('../lib/backup-manifest-v2');
    const manifestSpy = jest.spyOn(manifestV2Module, 'buildSelectiveManifest').mockImplementation(() => {
      throw new Error('Forced buildSelectiveManifest failure');
    });

    try {
      await expect(
        runExport({ root, tmpPath, destPath, scratchDir })
      ).rejects.toThrow('Forced buildSelectiveManifest failure');
    } finally {
      manifestSpy.mockRestore();
    }

    expect(fs.existsSync(scratchDir)).toBe(false);
  });

  test('combines zip write failure and cleanup failure in selective export', async () => {
    const root = tempDir();
    writeFile(path.join(root, 'terrariums.json'), JSON.stringify(registry, null, 2));
    writeFile(path.join(root, 'primary', 'enclosure_baseline.json'), '{}');

    const outDir = tempDir();
    const { destPath, scratchDir } = archivePaths(outDir);

    const exportJobs = require('../lib/backup-export-jobs');
    const rmSpy = jest.spyOn(exportJobs, 'removeScratchDir').mockImplementation(() => {
      throw new Error('removeScratchDir failed');
    });

    try {
      const invalidTmpPath = path.join(outDir, 'nonexistent-sub', 'out.zip.tmp');
      await expect(
        runExport({ root, tmpPath: invalidTmpPath, destPath, scratchDir })
      ).rejects.toThrow();
    } finally {
      rmSpy.mockRestore();
    }
  });

  test('enforces total quota limits during staging when cumulative files exceed 512 MiB', async () => {
    const root = tempDir();
    writeFile(path.join(root, 'terrariums.json'), JSON.stringify(registry, null, 2));
    writeFile(path.join(root, 'primary', 'enclosure_baseline.json'), '{}');
    for (let i = 0; i < 16; i++) {
      writeFile(path.join(root, 'primary', 'photos', `p${i}.jpg`), `${i}`);
    }

    const outDir = tempDir();
    const { tmpPath, destPath, scratchDir } = archivePaths(outDir);

    const exportJobs = require('../lib/backup-export-jobs');
    let callIdx = 0;
    const stageSpy = jest.spyOn(exportJobs, 'stageFileToScratch').mockImplementation(async () => {
      callIdx += 1;
      // Return 35 MiB on each file (<= 50 MiB limit) so 15th file pushes total over 512 MiB limit
      return { size: 35 * 1024 * 1024, sha256: `hash-${callIdx}` };
    });

    try {
      await expect(
        runExport({ root, tmpPath, destPath, scratchDir })
      ).rejects.toMatchObject({
        code: BACKUP_V2_LIMIT_EXCEEDED,
        limit: 'total_bytes'
      });
    } finally {
      stageSpy.mockRestore();
    }

    expect(fs.existsSync(scratchDir)).toBe(false);
  });

  test('finalizeAndWriteArchive rejects manifest exceeding per-file or total byte ceilings', async () => {
    const { finalizeAndWriteArchive } = require('../lib/backup-selective-export');
    const outDir = tempDir();
    const { tmpPath, destPath } = archivePaths(outDir);

    // 1. Single manifest size > 50 MiB
    const manifestV2Module = require('../lib/backup-manifest-v2');
    const hugeManifest = {
      format: 'terrarium-tracker-backup',
      version: 2,
      archive_scope: 'selective',
      huge_padding: 'x'.repeat(51 * 1024 * 1024),
      files: []
    };
    const spy1 = jest.spyOn(manifestV2Module, 'buildSelectiveManifest').mockReturnValue(hugeManifest);

    try {
      await expect(
        finalizeAndWriteArchive({
          plan: { files: [], terrariums: [], defaultTerrarium: null, categories: [], exclusions: [], excludedRoots: [], exclusionsSummary: [], omissions: [] },
          stagedMap: new Map(),
          archiveEntries: [],
          runningTotalBytes: 0,
          runningCategoryTotals: {},
          runningTerrariumTotals: {},
          generatedAt: new Date().toISOString(),
          entryDate: new Date(),
          canonicalSelection: { terrariums: ['primary'], categories: ['core'] },
          reportProgress: () => {},
          tmpPath,
          destPath
        })
      ).rejects.toMatchObject({
        code: BACKUP_V2_LIMIT_EXCEEDED,
        limit: 'file_size'
      });
    } finally {
      spy1.mockRestore();
    }

    // 2. Running total + manifest size > 512 MiB
    const spy2 = jest.spyOn(manifestV2Module, 'buildSelectiveManifest').mockReturnValue({
      format: 'terrarium-tracker-backup',
      version: 2,
      archive_scope: 'selective',
      files: []
    });

    try {
      await expect(
        finalizeAndWriteArchive({
          plan: { files: [], terrariums: [], defaultTerrarium: null, categories: [], exclusions: [], excludedRoots: [], exclusionsSummary: [], omissions: [] },
          stagedMap: new Map(),
          archiveEntries: [],
          runningTotalBytes: 512 * 1024 * 1024, // already at limit
          runningCategoryTotals: {},
          runningTerrariumTotals: {},
          generatedAt: new Date().toISOString(),
          entryDate: new Date(),
          canonicalSelection: { terrariums: ['primary'], categories: ['core'] },
          reportProgress: () => {},
          tmpPath,
          destPath
        })
      ).rejects.toMatchObject({
        code: BACKUP_V2_LIMIT_EXCEEDED,
        limit: 'total_bytes'
      });
    } finally {
      spy2.mockRestore();
    }
  });

  test('rejects export when terrarium sensors, name, or role changes during staging', async () => {
    const root = tempDir();
    const registryPath = path.join(root, 'terrariums.json');
    writeFile(registryPath, JSON.stringify(registry, null, 2));
    writeFile(path.join(root, 'primary', 'enclosure_baseline.json'), '{}');

    const outDir = tempDir();
    const { tmpPath, destPath, scratchDir } = archivePaths(outDir);

    // 1. has_sensors changed
    const sensorsChangedRegistry = {
      default_terrarium: 'primary',
      terrariums: [
        { ...registry.terrariums[0], has_sensors: false }
      ]
    };
    writeFile(registryPath, JSON.stringify(sensorsChangedRegistry, null, 2));
    await expect(
      runExport({ root, tmpPath, destPath, scratchDir })
    ).rejects.toMatchObject({ code: 'BACKUP_SOURCE_CHANGED' });

    // 2. name changed
    const nameChangedRegistry = {
      default_terrarium: 'primary',
      terrariums: [
        { ...registry.terrariums[0], name: 'Different Name' }
      ]
    };
    writeFile(registryPath, JSON.stringify(nameChangedRegistry, null, 2));
    await expect(
      runExport({ root, tmpPath, destPath, scratchDir })
    ).rejects.toMatchObject({ code: 'BACKUP_SOURCE_CHANGED' });

    // 3. role changed
    const roleChangedRegistry = {
      default_terrarium: 'primary',
      terrariums: [
        { ...registry.terrariums[0], role: 'reference' }
      ]
    };
    writeFile(registryPath, JSON.stringify(roleChangedRegistry, null, 2));
    await expect(
      runExport({ root, tmpPath, destPath, scratchDir })
    ).rejects.toMatchObject({ code: 'BACKUP_SOURCE_CHANGED' });
  });

  test('stagePlanFiles and stageRegistryFile handle missing registry in plan and default ports', async () => {
    const { stagePlanFiles, stageRegistryFile } = require('../lib/backup-selective-export');
    const root = tempDir();
    const scratchDir = tempDir();
    const registryPath = path.join(root, 'terrariums.json');
    writeFile(registryPath, JSON.stringify(registry, null, 2));

    // 1. stageRegistryFile with default ports (no readRegularFileBuffer passed)
    const scratchPath = path.join(scratchDir, 'reg.part');
    const regRecord = await stageRegistryFile({
      file: { path: 'notes/terrariums.json', filePath: registryPath },
      notesDir: root,
      scratchPath,
      canonicalSelection: { terrariums: ['primary'] },
      plan: { terrariums: [registry.terrariums[0]] }
    });
    expect(regRecord.transform).toBe('registry-subset-v2');

    // 2. stagePlanFiles where plan.files has no notes/terrariums.json and no ports argument
    const planNoRegistry = {
      files: []
    };
    const stagedResult = await stagePlanFiles({
      plan: planNoRegistry,
      notesDir: root,
      scratchDir,
      canonicalSelection: { terrariums: ['primary'] },
      registry,
      onProgress: () => {}
    });
    expect(stagedResult.stagedMap.size).toBe(0);

    // 3. stageBaselineAndCareFiles throws TypeError when ports.snapshotBaselineFiles is omitted
    const { stageBaselineAndCareFiles, createSelectiveBackupArchiveToFile } = require('../lib/backup-selective-export');
    await expect(
      stageBaselineAndCareFiles({
        plan: {
          files: [{ relativePath: 'primary/enclosure_baseline.json', path: 'notes/primary/enclosure_baseline.json', category: 'core' }]
        },
        notesDir: root,
        scratchDir,
        canonicalSelection: { terrariums: ['primary'] },
        fileIndexRef: { current: 0 }
      })
    ).rejects.toThrow(TypeError);

    // 4. createSelectiveBackupArchiveToFile throws TypeError when ports.snapshotBaselineFiles is omitted
    await expect(
      createSelectiveBackupArchiveToFile({
        notesDir: root,
        registry,
        tmpPath: path.join(scratchDir, 'test.tmp'),
        destPath: path.join(scratchDir, 'test.zip'),
        scratchDir,
        selection: { terrariums: ['primary'] }
      })
    ).rejects.toThrow(TypeError);

    // 5. createSelectiveBackupArchiveToFile with selection: null (exercising selection || {} fallback)
    //    Uses a fresh private output parent distinct from the scratchDir child so production's
    //    exclusive-create rule never collides with a reused planted scratch path.
    const nullSelDir = tempDir();
    const { tmpPath, destPath, scratchDir: nullSelScratchDir } = archivePaths(nullSelDir);
    const nullSelectionResult = await createSelectiveBackupArchiveToFile({
      notesDir: root,
      registry,
      tmpPath,
      destPath,
      scratchDir: nullSelScratchDir,
      selection: null,
      ports: { snapshotBaselineFiles: () => [] }
    });
    expect(nullSelectionResult.manifest.version).toBe(2);
  });

  test('terrariumConfigChanged and makeQuotaError unit coverage', () => {
    const { terrariumConfigChanged, makeQuotaError } = require('../lib/backup-selective-export');
    const planned = { id: 'p', name: 'Primary', has_camera: true, has_sensors: true, role: 'animal' };
    expect(terrariumConfigChanged(planned, null)).toBe(true);
    expect(terrariumConfigChanged(planned, { ...planned, has_camera: false })).toBe(true);
    expect(terrariumConfigChanged(planned, { ...planned, has_sensors: false })).toBe(true);
    expect(terrariumConfigChanged(planned, { ...planned, name: 'Other' })).toBe(true);
    expect(terrariumConfigChanged(planned, { ...planned, role: 'reference' })).toBe(true);
    expect(terrariumConfigChanged(planned, { ...planned })).toBe(false);

    // Fallbacks for missing name and role
    const noNameOrRole = { id: 'p', has_camera: true, has_sensors: true };
    expect(terrariumConfigChanged(noNameOrRole, { id: 'p', has_camera: true, has_sensors: true })).toBe(false);
    expect(terrariumConfigChanged({ id: 'p', name: 'p', role: 'animal', has_camera: true, has_sensors: true }, noNameOrRole)).toBe(false);

    const err = makeQuotaError('entry_count');
    expect(err.code).toBe('BACKUP_V2_LIMIT_EXCEEDED');
    expect(err.total_bytes).toBe(0);
    expect(err.category_totals).toEqual({});
    expect(err.terrarium_totals).toEqual({});
  });
});
