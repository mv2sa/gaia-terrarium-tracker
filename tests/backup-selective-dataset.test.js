'use strict';

const fs = require('fs');
const path = require('path');
const {
  BACKUP_MANIFEST_ENTRY,
  BACKUP_V2_MANIFEST_INVALID,
  BACKUP_SOURCE_CHANGED,
  preflightCheckQuotas,
  makeStreamingQuotaAsserter,
  stageAuthorityIfSelected,
  finalizeManifestDataset,
  stageSelectiveBackupDataset
} = require('../lib/backup-selective-dataset');
const { snapshotBaselineFiles } = require('../lib/backup-export');
const exportJobs = require('../lib/backup-export-jobs');
const manifestValidation = require('../lib/backup-manifest-v2-validation');
const manifestV2 = require('../lib/backup-manifest-v2');
const backupV2Selection = require('../lib/backup-v2-selection');
const { BACKUP_V2_LIMIT_EXCEEDED } = require('../lib/backup-selective-quota');
const {
  CONFIRMED_ROW,
  CANDIDATE_ROW,
  registry,
  createTempDirManager,
  writeFile
} = require('./helpers/backup-selective-dataset-fixture');

const { tempDir, cleanup } = createTempDirManager('backup-selective-dataset-');
afterEach(cleanup);

describe('stageSelectiveBackupDataset core workflow & data ownership', () => {
  test('stages full dataset detached from live source, and validates entries and idempotent cleanup', async () => {
    const root = tempDir();
    const notesDir = path.join(root, 'notes');
    const outDir = tempDir();
    const scratchDir = path.join(outDir, 'job-scratch.d');

    // Create source notes tree
    writeFile(path.join(notesDir, 'terrariums.json'), JSON.stringify(registry, null, 2));
    writeFile(path.join(notesDir, 'primary', 'enclosure_baseline.json'), JSON.stringify({ species: 'crestie', generation: 1 }));
    writeFile(path.join(notesDir, 'primary', 'care', 'resident-notes.jsonl'), '{"note":"first feed"}\n');
    writeFile(path.join(notesDir, 'primary', 'observations', '2026-08-01-observations.jsonl'), `${CONFIRMED_ROW}\n${CANDIDATE_ROW}\n`);
    writeFile(path.join(notesDir, 'primary', 'reports', 'daily.json'), JSON.stringify({ status: 'nominal' }));
    writeFile(path.join(notesDir, 'secondary', 'enclosure_baseline.json'), JSON.stringify({ plant: 'fern' }));

    const progressPhases = [];
    const onProgress = evt => progressPhases.push(evt.phase);

    const generatedAt = '2026-08-01T12:00:00.000Z';
    const dataset = await stageSelectiveBackupDataset({
      notesDir,
      registry,
      selection: {
        terrariums: ['primary'],
        categories: ['core', 'observations', 'reports']
      },
      scratchDir,
      ports: {
        snapshotBaselineFiles
      },
      onProgress,
      generatedAt
    });

    expect(dataset).toBeDefined();
    expect(dataset.scratchDir).toBe(scratchDir);
    expect(dataset.canonicalSelection.terrariums).toEqual(['primary']);
    expect(dataset.manifest).toBeDefined();
    expect(dataset.manifest.version).toBe(2);
    expect(dataset.manifest.archive_scope).toBe('selective');
    expect(typeof dataset.cleanup).toBe('function');

    // Verify progress reporting occurred
    expect(progressPhases).toContain('scanning');
    expect(progressPhases).toContain('hashing');

    // Entries contract verification
    expect(Array.isArray(dataset.entries)).toBe(true);
    const manifestEntry = dataset.entries.find(e => e.name === BACKUP_MANIFEST_ENTRY);
    expect(manifestEntry).toBeDefined();
    expect(typeof manifestEntry.content).toBe('string');
    expect(manifestEntry.date.toISOString()).toBe(generatedAt);

    // All file entries must point to scratchDir, NEVER notesDir!
    const fileEntries = dataset.entries.filter(e => e.name !== BACKUP_MANIFEST_ENTRY);
    expect(fileEntries.length).toBeGreaterThan(0);
    for (const entry of fileEntries) {
      expect(typeof entry.name).toBe('string');
      expect(typeof entry.filePath).toBe('string');
      expect(entry.filePath.startsWith(scratchDir)).toBe(true);
      expect(entry.filePath.includes(notesDir)).toBe(false);
      expect(entry.date.toISOString()).toBe(generatedAt);
      expect(fs.existsSync(entry.filePath)).toBe(true);
    }

    // Verify manifest files list matches staged entries
    const manifestFilePaths = dataset.manifest.files.map(f => f.path);
    for (const entry of fileEntries) {
      expect(manifestFilePaths).toContain(entry.name);
    }

    // Capture the staged contents
    const stagedBytesMap = new Map();
    for (const entry of fileEntries) {
      stagedBytesMap.set(entry.name, fs.readFileSync(entry.filePath));
    }

    // DATA OWNERSHIP / SOURCE DETACHMENT TEST:
    // Completely wipe and mutate notesDir! The staged files must remain intact and bit-for-bit identical!
    fs.rmSync(notesDir, { recursive: true, force: true });
    expect(fs.existsSync(notesDir)).toBe(false);

    for (const entry of fileEntries) {
      expect(fs.existsSync(entry.filePath)).toBe(true);
      const currentBytes = fs.readFileSync(entry.filePath);
      expect(currentBytes).toEqual(stagedBytesMap.get(entry.name));

      const manifestRecord = dataset.manifest.files.find(f => f.path === entry.name);
      expect(manifestRecord).toBeDefined();
      expect(manifestRecord.size).toBe(currentBytes.length);
    }

    // Test cleanup token
    expect(fs.existsSync(scratchDir)).toBe(true);
    await dataset.cleanup();
    expect(fs.existsSync(scratchDir)).toBe(false);

    // Idempotent: second call does not throw or fail
    await expect(dataset.cleanup()).resolves.toBeUndefined();
  });

  test('observation log with only candidate rows is omitted with no-retained-bytes', async () => {
    const root = tempDir();
    const notesDir = path.join(root, 'notes');
    const outDir = tempDir();
    const scratchDir = path.join(outDir, 'candidate-only.d');

    writeFile(path.join(notesDir, 'terrariums.json'), JSON.stringify(registry, null, 2));
    writeFile(path.join(notesDir, 'primary', 'enclosure_baseline.json'), '{}');
    // Only candidate row, no confirmed row
    writeFile(path.join(notesDir, 'primary', 'observations', '2026-08-01-observations.jsonl'), `${CANDIDATE_ROW}\n`);

    const dataset = await stageSelectiveBackupDataset({
      notesDir,
      registry,
      selection: {
        terrariums: ['primary'],
        categories: ['core', 'observations']
      },
      scratchDir,
      ports: { snapshotBaselineFiles }
    });

    const obsOmission = dataset.manifest.omissions.find(o => o.path === 'notes/primary/observations/2026-08-01-observations.jsonl');
    expect(obsOmission).toBeDefined();
    expect(obsOmission.reason).toBe('no-retained-bytes');
    expect(dataset.entries.some(e => e.name.includes('2026-08-01-observations.jsonl'))).toBe(false);

    await dataset.cleanup();
  });

  test('stages sensor_authority when requested and archive is enabled', async () => {
    const root = tempDir();
    const notesDir = path.join(root, 'notes');
    const outDir = tempDir();
    const scratchDir = path.join(outDir, 'sensor-auth.d');

    const singleRegistry = {
      default_terrarium: 'primary',
      terrariums: [registry.terrariums[0]]
    };
    writeFile(path.join(notesDir, 'terrariums.json'), JSON.stringify(singleRegistry, null, 2));
    writeFile(path.join(notesDir, 'primary', 'enclosure_baseline.json'), '{}');

    const { TABLES, DESCRIPTORS, COMPANION_PATH, CLASSES } = require('../lib/sensor-authority-dla/archive-contract');
    const { hashTable, hashOverallRoot, sha256 } = require('../lib/sensor-authority-dla/evidence');

    const fakeStageSensorAuthorityExport = async ({ scratchDir: targetScratch }) => {
      const authDir = path.join(targetScratch, 'sensor-authority');
      fs.mkdirSync(authDir, { recursive: true });
      const manifestPath = path.join(authDir, 'manifest.json');
      const companionPath = path.join(authDir, 'companion.json');

      const dlaContext = {
        source_fingerprint: sha256('synthetic snapshot'),
        snapshot_time: '2026-08-01T12:00:00.000Z',
        export_operation_id: '00000000-0000-4000-8000-000000000090',
        app_version: '1.0.0',
        terrariums: ['primary'],
        physical_counts: Object.fromEntries(TABLES.map(table => [table, 0])),
        unresolved: 0
      };
      const tables = TABLES.map(source => ({
        source,
        dla_table: DESCRIPTORS[source].dlaTable,
        root: hashTable(source, []),
        rows: 0,
        chunks: []
      }));
      const dlaManifest = {
        format: 'gaia-sensor-authority-logical',
        version: 1,
        context: dlaContext,
        tables,
        companion: { path: COMPANION_PATH, sha256: sha256('companion') },
        digest_classes: [...CLASSES],
        dla_root: hashOverallRoot(tables.map(table => ({ tableName: table.source, rowCount: table.rows, tableRoot: table.root })))
      };

      fs.writeFileSync(manifestPath, JSON.stringify(dlaManifest, null, 2));
      fs.writeFileSync(companionPath, '{"companion":true}');

      const mStat = fs.statSync(manifestPath);
      const cStat = fs.statSync(companionPath);

      return {
        sensorAuthority: dlaManifest,
        stagedFiles: [
          { path: 'sensor-authority/manifest.json', filePath: manifestPath, size: mStat.size, sha256: sha256(fs.readFileSync(manifestPath)) },
          { path: COMPANION_PATH, filePath: companionPath, size: cStat.size, sha256: sha256('{"companion":true}') }
        ],
        archiveEntries: [
          { name: 'sensor-authority/manifest.json', filePath: manifestPath, size: mStat.size, sha256: sha256(fs.readFileSync(manifestPath)) },
          { name: COMPANION_PATH, filePath: companionPath, size: cStat.size, sha256: sha256('{"companion":true}') }
        ],
        totalBytes: mStat.size + cStat.size,
        entryCount: 2
      };
    };

    const dataset = await stageSelectiveBackupDataset({
      notesDir,
      registry: singleRegistry,
      selection: {
        terrariums: ['primary'],
        categories: ['core', 'sensor_authority']
      },
      scratchDir,
      ports: {
        snapshotBaselineFiles,
        sensorAuthorityArchiveEnabled: true,
        stageSensorAuthorityExport: fakeStageSensorAuthorityExport
      }
    });

    expect(dataset.manifest.sensor_authority).toBeDefined();
    const authorityEntry = dataset.entries.find(e => e.name === 'sensor-authority/manifest.json');
    expect(authorityEntry).toBeDefined();
    expect(authorityEntry.filePath.startsWith(scratchDir)).toBe(true);

    await dataset.cleanup();
  });
});

describe('stageSelectiveBackupDataset validation & error handling', () => {
  test('rejects when ports.snapshotBaselineFiles is omitted or invalid', async () => {
    await expect(stageSelectiveBackupDataset()).rejects.toThrow(TypeError);
    await expect(stageSelectiveBackupDataset({})).rejects.toThrow(TypeError);
    await expect(stageSelectiveBackupDataset({ ports: {} })).rejects.toThrow(TypeError);
    await expect(stageSelectiveBackupDataset({ ports: { snapshotBaselineFiles: 'not-a-func' } })).rejects.toThrow(TypeError);
  });

  test('rejects when generatedAt is an invalid date string', async () => {
    const root = tempDir();
    await expect(
      stageSelectiveBackupDataset({
        notesDir: root,
        registry,
        ports: { snapshotBaselineFiles },
        generatedAt: 'invalid-date'
      })
    ).rejects.toThrow(/Invalid backup export generatedAt value/);
  });

  test('rejects when selection contains an unknown terrarium', async () => {
    const root = tempDir();
    writeFile(path.join(root, 'terrariums.json'), JSON.stringify(registry, null, 2));
    const outDir = tempDir();
    const scratchDir = path.join(outDir, 'scratch.d');

    await expect(
      stageSelectiveBackupDataset({
        notesDir: root,
        registry,
        selection: { terrariums: ['non-existent'] },
        scratchDir,
        ports: { snapshotBaselineFiles }
      })
    ).rejects.toMatchObject({ code: 'BACKUP_SELECTION_UNKNOWN_TERRARIUM' });
  });

  test('rejects when selection has an invalid category', async () => {
    const root = tempDir();
    writeFile(path.join(root, 'terrariums.json'), JSON.stringify(registry, null, 2));
    const outDir = tempDir();
    const scratchDir = path.join(outDir, 'scratch.d');

    await expect(
      stageSelectiveBackupDataset({
        notesDir: root,
        registry,
        selection: { terrariums: ['primary'], categories: ['invalid_cat'] },
        scratchDir,
        ports: { snapshotBaselineFiles }
      })
    ).rejects.toBeDefined();
  });

  test('rejects when plan has closure errors', async () => {
    const root = tempDir();
    writeFile(path.join(root, 'terrariums.json'), JSON.stringify(registry, null, 2));
    const outDir = tempDir();
    const scratchDir = path.join(outDir, 'scratch.d');

    const spy = jest.spyOn(backupV2Selection, 'buildSelectionPlan').mockReturnValueOnce({
      files: [],
      omissions: [],
      excludedRoots: [],
      closureErrors: [{ code: 'MISSING_DEPENDENCY', path: 'notes/primary' }]
    });

    try {
      await expect(
        stageSelectiveBackupDataset({
          notesDir: root,
          registry,
          selection: { terrariums: ['primary'] },
          scratchDir,
          ports: { snapshotBaselineFiles }
        })
      ).rejects.toMatchObject({ code: 'BACKUP_MANIFEST_CLOSURE_ERROR' });
    } finally {
      spy.mockRestore();
    }
  });

  test('rejects registry with non-representable IEEE-754 number with REGISTRY_NUMBER_NOT_REPRESENTABLE', async () => {
    const root = tempDir();
    const notesDir = path.join(root, 'notes');
    writeFile(
      path.join(notesDir, 'terrariums.json'),
      '{"terrariums":[{"id":"primary","name":"Primary","role":"animal","overflow":9007199254740993}],"default_terrarium":"primary"}'
    );
    writeFile(path.join(notesDir, 'primary', 'enclosure_baseline.json'), '{}');
    const outDir = tempDir();
    const scratchDir = path.join(outDir, 'scratch.d');

    await expect(
      stageSelectiveBackupDataset({
        notesDir,
        registry: {
          default_terrarium: 'primary',
          terrariums: [{ id: 'primary', name: 'Primary', role: 'animal' }]
        },
        selection: { terrariums: ['primary'] },
        scratchDir,
        ports: { snapshotBaselineFiles }
      })
    ).rejects.toMatchObject({ code: 'REGISTRY_NUMBER_NOT_REPRESENTABLE' });
  });

  test('rejects when registry read fails during staging with BACKUP_SOURCE_CHANGED', async () => {
    const root = tempDir();
    writeFile(path.join(root, 'terrariums.json'), JSON.stringify(registry, null, 2));
    writeFile(path.join(root, 'primary', 'enclosure_baseline.json'), '{}');
    const outDir = tempDir();
    const scratchDir = path.join(outDir, 'scratch.d');

    await expect(
      stageSelectiveBackupDataset({
        notesDir: root,
        registry,
        selection: { terrariums: ['primary'] },
        scratchDir,
        ports: {
          snapshotBaselineFiles,
          readRegularFileBuffer: () => { throw new Error('EIO: I/O error'); }
        }
      })
    ).rejects.toMatchObject({ code: BACKUP_SOURCE_CHANGED });
  });

  test('rejects when terrarium configuration changes during staging with BACKUP_SOURCE_CHANGED', async () => {
    const root = tempDir();
    const regPath = path.join(root, 'terrariums.json');
    writeFile(regPath, JSON.stringify(registry, null, 2));
    writeFile(path.join(root, 'primary', 'enclosure_baseline.json'), '{}');
    const outDir = tempDir();
    const scratchDir = path.join(outDir, 'scratch.d');

    // Simulate registry being altered between plan and stageRegistryFile
    const alteredRegistry = {
      default_terrarium: 'primary',
      terrariums: [
        { ...registry.terrariums[0], name: 'Altered Name' },
        registry.terrariums[1]
      ]
    };

    await expect(
      stageSelectiveBackupDataset({
        notesDir: root,
        registry,
        selection: { terrariums: ['primary'] },
        scratchDir,
        ports: {
          snapshotBaselineFiles,
          readRegularFileBuffer: () => Buffer.from(JSON.stringify(alteredRegistry))
        }
      })
    ).rejects.toMatchObject({ code: BACKUP_SOURCE_CHANGED });
  });

  test('rejects when manifest validation fails with BACKUP_V2_MANIFEST_INVALID and cleans owned scratch', async () => {
    const root = tempDir();
    writeFile(path.join(root, 'terrariums.json'), JSON.stringify(registry, null, 2));
    writeFile(path.join(root, 'primary', 'enclosure_baseline.json'), '{}');
    const outDir = tempDir();
    const scratchDir = path.join(outDir, 'scratch.d');

    const validateSpy = jest.spyOn(manifestValidation, 'validateSelectiveManifest').mockReturnValue({
      valid: false,
      error: 'Simulated manifest validation failure'
    });

    try {
      await expect(
        stageSelectiveBackupDataset({
          notesDir: root,
          registry,
          selection: { terrariums: ['primary'] },
          scratchDir,
          ports: { snapshotBaselineFiles }
        })
      ).rejects.toMatchObject({ code: BACKUP_V2_MANIFEST_INVALID });
    } finally {
      validateSpy.mockRestore();
    }

    // Owned scratch directory was cleaned up on failure
    expect(fs.existsSync(scratchDir)).toBe(false);
  });

  test('pre-existing foreign scratch path is left completely untouched on failure', async () => {
    const root = tempDir();
    writeFile(path.join(root, 'terrariums.json'), JSON.stringify(registry, null, 2));
    const outDir = tempDir();
    const scratchDir = path.join(outDir, 'planted.d');

    // Plant a foreign directory
    fs.mkdirSync(scratchDir, { recursive: true });
    fs.writeFileSync(path.join(scratchDir, 'keep.txt'), 'do-not-delete');

    await expect(
      stageSelectiveBackupDataset({
        notesDir: root,
        registry,
        selection: { terrariums: ['primary'] },
        scratchDir,
        ports: { snapshotBaselineFiles }
      })
    ).rejects.toMatchObject({ code: 'EEXIST' });

    // The foreign directory and its file MUST survive untouched
    expect(fs.existsSync(scratchDir)).toBe(true);
    expect(fs.readFileSync(path.join(scratchDir, 'keep.txt'), 'utf8')).toBe('do-not-delete');
  });

  test('staging failure handles already-removed scratch directory (ENOENT) during failure cleanup', async () => {
    const root = tempDir();
    const notesDir = path.join(root, 'notes');
    writeFile(path.join(notesDir, 'terrariums.json'), JSON.stringify(registry, null, 2));
    writeFile(path.join(notesDir, 'primary', 'enclosure_baseline.json'), '{}');
    writeFile(path.join(notesDir, 'primary', 'reports', 'daily.json'), '{"report":"data"}');
    const outDir = tempDir();
    const scratchDir = path.join(outDir, 'enoent-scratch.d');

    const stageSpy = jest.spyOn(exportJobs, 'stageFileToScratch').mockImplementation(async () => {
      // Remove scratchDir while staging is running to simulate external disappearance
      fs.rmSync(scratchDir, { recursive: true, force: true });
      throw new Error('Forced staging error after scratch vanished');
    });

    try {
      await expect(
        stageSelectiveBackupDataset({
          notesDir,
          registry,
          selection: { terrariums: ['primary'], categories: ['core', 'reports'] },
          scratchDir,
          ports: { snapshotBaselineFiles }
        })
      ).rejects.toThrow('Forced staging error after scratch vanished');
    } finally {
      stageSpy.mockRestore();
    }
  });

  test('combines staging failure and scratch removal failure', async () => {
    const root = tempDir();
    writeFile(path.join(root, 'terrariums.json'), JSON.stringify(registry, null, 2));
    writeFile(path.join(root, 'primary', 'enclosure_baseline.json'), '{}');
    writeFile(path.join(root, 'primary', 'reports', 'daily.json'), '{"report":"data"}');
    const outDir = tempDir();
    const scratchDir = path.join(outDir, 'fail-combine.d');

    const rmSpy = jest.spyOn(exportJobs, 'removeScratchDir').mockImplementation(() => {
      throw new Error('EACCES: permission denied on scratch rm');
    });

    const stageSpy = jest.spyOn(exportJobs, 'stageFileToScratch').mockImplementation(async () => {
      throw new Error('Staging failure');
    });

    try {
      await expect(
        stageSelectiveBackupDataset({
          notesDir: root,
          registry,
          selection: { terrariums: ['primary'], categories: ['core', 'reports'] },
          scratchDir,
          ports: { snapshotBaselineFiles }
        })
      ).rejects.toThrow(/Backup export failed and a related cleanup step also failed/);
    } finally {
      rmSpy.mockRestore();
      stageSpy.mockRestore();
    }
  });

  test('cleanup token does not swallow thrown failures (including falsy exceptions)', async () => {
    const root = tempDir();
    const notesDir = path.join(root, 'notes');
    writeFile(path.join(notesDir, 'terrariums.json'), JSON.stringify(registry, null, 2));
    writeFile(path.join(notesDir, 'primary', 'enclosure_baseline.json'), '{}');
    const outDir = tempDir();
    const scratchDir = path.join(outDir, 'token-fail.d');

    const dataset = await stageSelectiveBackupDataset({
      notesDir,
      registry,
      selection: { terrariums: ['primary'] },
      scratchDir,
      ports: { snapshotBaselineFiles }
    });

    const rmSpy = jest.spyOn(exportJobs, 'removeScratchDir').mockImplementation(() => {
      // Throw a falsy value (0 or false) to test that falsey exceptions are never swallowed
      throw 0;
    });

    try {
      await expect(dataset.cleanup()).rejects.toBe(0);
    } finally {
      rmSpy.mockRestore();
    }

    // Now clean up properly
    await dataset.cleanup();
  });
});

describe('quota limits & capacity preflight enforcement', () => {
  test('rejects preflight when plan entries exceed MAX_FILE_ENTRIES', () => {
    const files = Array.from({ length: 5001 }, (_, i) => ({
      path: `notes/file${i}.txt`,
      size: 10,
      category: 'core'
    }));
    expect(() => preflightCheckQuotas(files, { terrariums: ['primary'], categories: ['core'] })).toThrow(
      expect.objectContaining({ code: BACKUP_V2_LIMIT_EXCEEDED, limit: 'entry_count' })
    );
  });

  test('rejects preflight when a single file exceeds maxFileBytes', () => {
    const files = [{ path: 'notes/big.bin', size: 55 * 1024 * 1024, category: 'core' }];
    expect(() => preflightCheckQuotas(files, { terrariums: ['primary'], categories: ['core'] })).toThrow(
      expect.objectContaining({ code: BACKUP_V2_LIMIT_EXCEEDED, limit: 'file_size' })
    );
  });

  test('rejects preflight when total bytes exceed maxTotalBytes', () => {
    const files = [
      { path: 'notes/a.bin', size: 80, category: 'core', terrariumId: 'primary' },
      { path: 'notes/b.bin', size: 80, category: 'core', terrariumId: 'primary' }
    ];
    expect(() => preflightCheckQuotas(files, { terrariums: ['primary'], categories: ['core'] }, { maxFileBytes: 100, maxTotalBytes: 150 })).toThrow(
      expect.objectContaining({ code: BACKUP_V2_LIMIT_EXCEEDED, limit: 'total_bytes' })
    );
  });

  test('manifest size exceeding maxFileBytes triggers file_size quota error', () => {
    const hugeManifest = {
      format: 'terrarium-tracker-backup',
      version: 2,
      archive_scope: 'selective',
      huge: 'x'.repeat(51 * 1024 * 1024),
      files: []
    };
    const spy = jest.spyOn(manifestV2, 'buildSelectiveManifest').mockReturnValue(hugeManifest);
    try {
      expect(() => finalizeManifestDataset({
        plan: { files: [], omissions: [], excludedRoots: [] },
        stagedMap: new Map(),
        archiveEntries: [],
        runningTotalBytes: 0,
        runningCategoryTotals: {},
        runningTerrariumTotals: {},
        generatedAt: new Date().toISOString(),
        entryDate: new Date(),
        canonicalSelection: { terrariums: ['primary'], categories: ['core'] }
      })).toThrow(expect.objectContaining({ code: BACKUP_V2_LIMIT_EXCEEDED, limit: 'file_size' }));
    } finally {
      spy.mockRestore();
    }
  });

  test('manifest size pushing total beyond maxTotalBytes triggers total_bytes quota error', () => {
    expect(() => finalizeManifestDataset({
      plan: { files: [], omissions: [], excludedRoots: [] },
      stagedMap: new Map(),
      archiveEntries: [],
      runningTotalBytes: 512 * 1024 * 1024,
      runningCategoryTotals: {},
      runningTerrariumTotals: {},
      generatedAt: new Date().toISOString(),
      entryDate: new Date(),
      canonicalSelection: { terrariums: ['primary'], categories: ['core'] }
    })).toThrow(expect.objectContaining({ code: BACKUP_V2_LIMIT_EXCEEDED, limit: 'total_bytes' }));
  });

  test('stageAuthorityIfSelected quota rejections for count and total bytes', async () => {
    const scratchDir = tempDir();

    // 1. Entry count exceeds MAX_FILE_ENTRIES
    await expect(
      stageAuthorityIfSelected({
        canonicalSelection: { categories: ['sensor_authority'] },
        scratchDir,
        registry,
        ports: {
          stageSensorAuthorityExport: async () => ({
            sensorAuthority: {},
            archiveEntries: [],
            entryCount: 5002,
            totalBytes: 10
          })
        },
        reportProgress: () => {},
        plan: { files: [] },
        quotaLimits: { maxFileBytes: 1000, maxTotalBytes: 100000 }
      })
    ).rejects.toMatchObject({ code: BACKUP_V2_LIMIT_EXCEEDED, limit: 'entry_count' });

    // 2. Total bytes exceeds maxTotalBytes
    await expect(
      stageAuthorityIfSelected({
        canonicalSelection: { categories: ['sensor_authority'] },
        scratchDir,
        registry,
        ports: {
          stageSensorAuthorityExport: async () => ({
            sensorAuthority: {},
            archiveEntries: [],
            entryCount: 1,
            totalBytes: 200
          })
        },
        reportProgress: () => {},
        plan: { files: [] },
        quotaLimits: { maxFileBytes: 1000, maxTotalBytes: 100 }
      })
    ).rejects.toMatchObject({ code: BACKUP_V2_LIMIT_EXCEEDED, limit: 'total_bytes' });
  });

  test('makeStreamingQuotaAsserter throws on file_size and total_bytes limits', () => {
    const asserter = makeStreamingQuotaAsserter({
      file: { path: 'notes/test.bin' },
      runningTotals: { totalBytes: 50, categoryTotals: {}, terrariumTotals: {} },
      quotaLimits: { maxFileBytes: 100, maxTotalBytes: 120 },
      canonicalSelection: { terrariums: ['primary'], categories: ['core'] }
    });

    expect(() => asserter(110)).toThrow(expect.objectContaining({ code: BACKUP_V2_LIMIT_EXCEEDED, limit: 'file_size' }));
    expect(() => asserter(80)).toThrow(expect.objectContaining({ code: BACKUP_V2_LIMIT_EXCEEDED, limit: 'total_bytes' }));
    expect(() => asserter(20)).not.toThrow();
  });
});
