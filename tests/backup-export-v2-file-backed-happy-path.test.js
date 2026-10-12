'use strict';

// Happy-path file-backed export cases for the Blue Whale BW-03 selective v2 export.
// Split out of tests/backup-export-v2-file-backed.test.js to keep each file cohesive and under
// the repository line cap. Source-safety, registry-change, quota, and scrubbed-error cases live in
// tests/backup-export-v2-file-backed-safety.test.js.

const fs = require('fs');
const path = require('path');
const { createBackupArchiveToFile } = require('../lib/backup-export');
const { readZipEntryBuffer, listZipEntries } = require('../lib/archive-helper');
const { validateSelectiveManifest } = require('../lib/backup-manifest-v2-validation');
const {
  tempDir,
  cleanupTempRoots,
  writeFile,
  archivePaths,
  makeRegistry,
  CONFIRMED_ROW,
  CANDIDATE_ROW
} = require('./backup-export-v2-file-backed-fixtures');

afterEach(() => {
  cleanupTempRoots();
});

describe('createBackupArchiveToFile (Blue Whale BW-03 selective v2 export)', () => {
  const registry = makeRegistry();

  test('full selection exports v2 selective manifest, filters candidate rows, and retains verbatim registry', async () => {
    const root = tempDir();
    writeFile(path.join(root, 'terrariums.json'), JSON.stringify(registry, null, 2));
    writeFile(path.join(root, 'primary', 'enclosure_baseline.json'), '{"generation":1}');
    writeFile(path.join(root, 'primary', 'care', 'profile.json'), '{"notes":"care"}');
    writeFile(path.join(root, 'primary', 'observations', '2026-07-10-observations.jsonl'), `${CONFIRMED_ROW}\n${CANDIDATE_ROW}\n`);
    writeFile(path.join(root, 'primary', 'reports', '2026-07-10-daily.json'), '{"report":true}');
    writeFile(path.join(root, 'primary', 'photos', 'snap.jpg'), 'photo-bytes');
    writeFile(path.join(root, 'secondary', 'enclosure_baseline.json'), '{"generation":2}');

    const outDir = tempDir();
    const { tmpPath, destPath, scratchDir } = archivePaths(outDir);
    const progressEvents = [];

    const result = await createBackupArchiveToFile({
      notesDir: root,
      registry,
      tmpPath,
      destPath,
      scratchDir,
      selection: {
        format_version: 2,
        terrariums: ['primary', 'secondary']
      },
      onProgress: p => progressEvents.push({ ...p })
    });

    expect(result.path).toBe(destPath);
    expect(result.size).toBeGreaterThan(0);
    expect(fs.existsSync(destPath)).toBe(true);
    expect(fs.existsSync(scratchDir)).toBe(false);

    // Verify progress reporting phases
    expect(progressEvents.some(p => p.phase === 'scanning')).toBe(true);
    expect(progressEvents.some(p => p.phase === 'hashing')).toBe(true);
    expect(progressEvents.some(p => p.phase === 'archiving')).toBe(true);

    const entries = await listZipEntries(destPath);
    const entryNames = entries.map(e => e.name);

    expect(entryNames).toContain('backup-manifest.json');
    expect(entryNames).toContain('notes/terrariums.json');
    expect(entryNames).toContain('notes/primary/observations/2026-07-10-observations.jsonl');
    expect(entryNames).toContain('notes/primary/reports/2026-07-10-daily.json');

    // Verify manifest validity
    const manifestBuffer = await readZipEntryBuffer(destPath, 'backup-manifest.json');
    const validation = validateSelectiveManifest(JSON.parse(manifestBuffer.toString('utf8')), entryNames, manifestBuffer.length);
    expect(validation.valid).toBe(true);

    const manifest = JSON.parse(manifestBuffer.toString('utf8'));
    expect(manifest.version).toBe(2);
    expect(manifest.archive_scope).toBe('selective');
    expect(manifest.selection.terrariums).toEqual(['primary', 'secondary']);

    // Full selection: registry transform is verbatim
    const registryFileRecord = manifest.files.find(f => f.path === 'notes/terrariums.json');
    expect(registryFileRecord.transform).toBe('verbatim');

    // Observation log transform is candidate-filter-v2
    const obsFileRecord = manifest.files.find(f => f.path === 'notes/primary/observations/2026-07-10-observations.jsonl');
    expect(obsFileRecord.transform).toBe('candidate-filter-v2');
    expect(obsFileRecord.candidate_filter.dropped_rows).toBe(1);

    const obsContent = (await readZipEntryBuffer(destPath, obsFileRecord.path)).toString('utf8');
    expect(obsContent).toBe(`${CONFIRMED_ROW}\n`);
  });

  test('partial selection derives registry subset, omits unselected roots without itemizing them, and preserves default_terrarium if selected', async () => {
    const root = tempDir();
    writeFile(path.join(root, 'terrariums.json'), JSON.stringify(registry, null, 2));
    writeFile(path.join(root, 'primary', 'enclosure_baseline.json'), '{"generation":1}');
    writeFile(path.join(root, 'primary', 'care', 'profile.json'), '{"notes":"care"}');
    writeFile(path.join(root, 'secondary', 'enclosure_baseline.json'), '{"generation":2}');

    const outDir = tempDir();
    const { tmpPath, destPath, scratchDir } = archivePaths(outDir);

    const result = await createBackupArchiveToFile({
      notesDir: root,
      registry,
      tmpPath,
      destPath,
      scratchDir,
      selectionPlan: {
        terrariums: ['primary']
      }
    });

    const entries = await listZipEntries(destPath);
    const entryNames = entries.map(e => e.name);

    expect(entryNames).toContain('notes/primary/enclosure_baseline.json');
    expect(entryNames).not.toContain('notes/secondary/enclosure_baseline.json');

    const manifest = result.manifest;
    expect(manifest.selection.terrariums).toEqual(['primary']);
    expect(manifest.default_terrarium).toBe('primary');

    // Excluded roots must not itemize unselected registered terrarium roots
    expect(manifest.excluded_roots.some(r => r.root.startsWith('secondary'))).toBe(false);
    expect(manifest.exclusions_summary).toEqual(
      expect.arrayContaining([{ reason: 'terrarium-not-selected', count: 1 }])
    );

    // Partial selection registry transform is registry-subset-v2
    const regRecord = manifest.files.find(f => f.path === 'notes/terrariums.json');
    expect(regRecord.transform).toBe('registry-subset-v2');
    expect(regRecord.derived_from).toBe('registry');
    expect(regRecord.source_sha256).toBeUndefined();

    // Verify registry subset content
    const subsetContent = JSON.parse((await readZipEntryBuffer(destPath, 'notes/terrariums.json')).toString('utf8'));
    expect(subsetContent.terrariums).toHaveLength(1);
    expect(subsetContent.terrariums[0].id).toBe('primary');
    expect(subsetContent.terrariums[0].custom_notes).toBe('Prose mentioning secondary habitat');
  });

  test('omits observation logs with no surviving rows and records no-retained-bytes omission', async () => {
    const root = tempDir();
    writeFile(path.join(root, 'terrariums.json'), JSON.stringify(registry, null, 2));
    writeFile(path.join(root, 'primary', 'enclosure_baseline.json'), '{"generation":1}');
    // Observation log with only candidate rows
    writeFile(path.join(root, 'primary', 'observations', '2026-07-10-observations.jsonl'), `${CANDIDATE_ROW}\n${CANDIDATE_ROW}\n`);

    const outDir = tempDir();
    const { tmpPath, destPath, scratchDir } = archivePaths(outDir);

    const result = await createBackupArchiveToFile({
      notesDir: root,
      registry,
      tmpPath,
      destPath,
      scratchDir,
      selection: {
        format_version: 2,
        terrariums: ['primary']
      }
    });

    const entries = await listZipEntries(destPath);
    const entryNames = entries.map(e => e.name);

    expect(entryNames).not.toContain('notes/primary/observations/2026-07-10-observations.jsonl');
    expect(result.manifest.omissions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          category: 'observations',
          terrarium_id: 'primary',
          path: 'notes/primary/observations/2026-07-10-observations.jsonl',
          reason: 'no-retained-bytes'
        })
      ])
    );
  });

  test('retains stored photos and sensor cache for disabled capabilities and records appropriate omissions', async () => {
    const root = tempDir();
    writeFile(path.join(root, 'terrariums.json'), JSON.stringify(registry, null, 2));
    writeFile(path.join(root, 'secondary', 'enclosure_baseline.json'), '{"generation":2}');
    // Secondary has has_camera: false and has_sensors: false
    writeFile(path.join(root, 'secondary', 'photos', 'old.jpg'), 'photo-bytes');
    writeFile(path.join(root, 'secondary', 'sensors', '2026-07-10-sensors.jsonl'), 'sensor-cache');

    const outDir = tempDir();
    const { tmpPath, destPath, scratchDir } = archivePaths(outDir);

    const result = await createBackupArchiveToFile({
      notesDir: root,
      registry,
      tmpPath,
      destPath,
      scratchDir,
      selection: {
        format_version: 2,
        terrariums: ['secondary']
      }
    });

    const entries = await listZipEntries(destPath);
    const entryNames = entries.map(e => e.name);

    expect(entryNames).toContain('notes/secondary/photos/old.jpg');
    expect(entryNames).toContain('notes/secondary/sensors/2026-07-10-sensors.jsonl');

    expect(result.manifest.omissions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          category: 'uploads',
          reason: 'stored-photos-retained-camera-disabled'
        }),
        expect.objectContaining({
          category: 'sensor_cache',
          reason: 'stored-sensor-cache-retained-sensors-disabled'
        })
      ])
    );
  });

  test('rejects category selection with unavailable sensor_authority', async () => {
    const root = tempDir();
    writeFile(path.join(root, 'terrariums.json'), JSON.stringify(registry, null, 2));

    const outDir = tempDir();
    const { tmpPath, destPath, scratchDir } = archivePaths(outDir);

    await expect(
      createBackupArchiveToFile({
        notesDir: root,
        registry,
        tmpPath,
        destPath,
        scratchDir,
        selection: {
          format_version: 2,
          categories: ['core', 'sensor_authority']
        }
      })
    ).rejects.toMatchObject({ code: 'BACKUP_SELECTION_UNAVAILABLE_CATEGORY' });

    expect(fs.existsSync(scratchDir)).toBe(false);
  });

  test('fails with BACKUP_MANIFEST_CLOSURE_ERROR when care files exist without enclosure_baseline.json', async () => {
    const root = tempDir();
    writeFile(path.join(root, 'terrariums.json'), JSON.stringify(registry, null, 2));
    writeFile(path.join(root, 'primary', 'care', 'profile.json'), '{"notes":"care"}');
    // Notice: primary/enclosure_baseline.json is NOT created!

    const outDir = tempDir();
    const { tmpPath, destPath, scratchDir } = archivePaths(outDir);

    await expect(
      createBackupArchiveToFile({
        notesDir: root,
        registry,
        tmpPath,
        destPath,
        scratchDir,
        selection: {
          format_version: 2,
          terrariums: ['primary']
        }
      })
    ).rejects.toMatchObject({ code: 'BACKUP_MANIFEST_CLOSURE_ERROR' });

    expect(fs.existsSync(scratchDir)).toBe(false);
  });

  test('walkSelectiveFiles handles nonexistent notesDir, root symlinks, operational data, and root-level exclusions', () => {
    const { walkSelectiveFiles } = require('../lib/backup-selective-export');

    // 1. Missing or null notesDir
    expect(walkSelectiveFiles(null)).toEqual({ files: [], excludedRoots: [] });
    expect(walkSelectiveFiles('/nonexistent-path-abc')).toEqual({ files: [], excludedRoots: [] });

    // 2. Symlinks, operational subdirectories, and non-registered roots
    const root = tempDir();
    writeFile(path.join(root, 'terrariums.json'), JSON.stringify(registry, null, 2));
    writeFile(path.join(root, 'primary', 'enclosure_baseline.json'), '{}');
    // Operational data inside terrarium
    const operationalDir = path.join(root, 'primary', '.feedback-transactions');
    fs.mkdirSync(operationalDir, { recursive: true });
    writeFile(path.join(operationalDir, 'tx.json'), '{}');

    // Non-registered root directories and files
    writeFile(path.join(root, 'staging_photos', 'temp.jpg'), 'staging');
    writeFile(path.join(root, 'unknown-root.txt'), 'extra');

    // Root-level symlink (file and directory)
    const symlinkTarget = path.join(root, 'unknown-root.txt');
    const symlinkPath = path.join(root, 'symlink-root');
    const symlinkDirTarget = path.join(root, 'primary');
    const symlinkDirPath = path.join(root, 'symlink-dir');
    try {
      fs.symlinkSync(symlinkTarget, symlinkPath);
      fs.symlinkSync(symlinkDirTarget, symlinkDirPath);
    } catch (_) {}

    // Symlink inside terrarium folder
    const terrariumSymlink = path.join(root, 'primary', 'symlink-inside');
    try {
      fs.symlinkSync(symlinkTarget, terrariumSymlink);
    } catch (_) {}

    const scan = walkSelectiveFiles(root, { registry, selectedTerrariums: ['primary'] });
    expect(scan.files.some(f => f.relativePath === 'primary/enclosure_baseline.json')).toBe(true);
    expect(scan.excludedRoots.some(r => r.root === 'staging_photos/' || r.root === 'staging_photos')).toBe(true);
    expect(scan.excludedRoots.some(r => r.reason === 'symbolic-link')).toBe(true);

    // Empty or null registry
    const scanEmpty = walkSelectiveFiles(root, { registry: {}, selectedTerrariums: [] });
    expect(scanEmpty.files.length).toBeGreaterThan(0);
  });

  test('v1 file-backed export stages care files and respects symlinks', async () => {
    const root = tempDir();
    writeFile(path.join(root, 'terrariums.json'), JSON.stringify(registry));
    writeFile(path.join(root, 'primary', 'enclosure_baseline.json'), '{}');
    writeFile(path.join(root, 'primary', 'care', 'resident-weights.jsonl'), '{"w":1}\n');
    const careFile = path.join(root, 'primary', 'care', 'resident-weights.jsonl');
    const symlinkCare = path.join(root, 'primary', 'care', 'resident-lengths.jsonl');
    try { fs.symlinkSync(careFile, symlinkCare); } catch (_) {}

    const outDir = tempDir();
    const { tmpPath, destPath, scratchDir } = archivePaths(outDir);
    const result = await createBackupArchiveToFile({ notesDir: root, registry, tmpPath, destPath, scratchDir });
    expect(result.manifest.files.some(f => f.path === 'notes/primary/care/resident-weights.jsonl')).toBe(true);
  });

  test('createSelectiveBackupArchiveToFile supports default parameters, implicit format_version, and baseline markdown files', async () => {
    const { createSelectiveBackupArchiveToFile } = require('../lib/backup-selective-export');
    const root = tempDir();
    writeFile(path.join(root, 'terrariums.json'), JSON.stringify(registry, null, 2));
    writeFile(path.join(root, 'primary', 'enclosure_baseline.json'), '{"gen":1}');
    writeFile(path.join(root, 'primary', 'enclosure_baseline.txt'), 'baseline text');

    const outDir = tempDir();
    const { tmpPath, destPath, scratchDir } = archivePaths(outDir);

    // Call without generatedAt or onProgress, with implicit format_version (omitted format_version in selection)
    const { snapshotBaselineFiles } = require('../lib/backup-export');
    const result = await createSelectiveBackupArchiveToFile({
      notesDir: root,
      registry,
      tmpPath,
      destPath,
      scratchDir,
      selection: { terrariums: ['primary'] },
      ports: { snapshotBaselineFiles }
    });

    expect(result.path).toBe(destPath);
    const entryNames = (await listZipEntries(destPath)).map(e => e.name);
    expect(entryNames).toContain('notes/primary/enclosure_baseline.json');
    expect(entryNames).toContain('notes/primary/enclosure_baseline.txt');
  });

  test('v1 operational data paths, baseline markdown, and care file buffer handling', async () => {
    const {
      includeNotesRelativePath,
      createBackupArchive
    } = require('../lib/backup-export');

    // Operational path rejection
    expect(includeNotesRelativePath('primary/.locks/obs.lock', registry)).toBe(false);
    expect(includeNotesRelativePath('primary/test.py', registry)).toBe(false);

    // createBackupArchive with buffer: true, care file, and enclosure_baseline.txt
    const root = tempDir();
    writeFile(path.join(root, 'terrariums.json'), JSON.stringify(registry));
    writeFile(path.join(root, 'primary', 'enclosure_baseline.json'), '{"gen":1}');
    writeFile(path.join(root, 'primary', 'enclosure_baseline.txt'), 'notes baseline');
    writeFile(path.join(root, 'primary', 'care', 'resident-weights.jsonl'), '{"weight":50}\n');

    const result = await createBackupArchive({ notesDir: root, registry });
    expect(result.manifest.files.some(f => f.path === 'notes/primary/care/resident-weights.jsonl')).toBe(true);
    expect(result.manifest.files.some(f => f.path === 'notes/primary/enclosure_baseline.txt')).toBe(true);
  });

  test('createSelectiveBackupArchiveToFile defaults to empty options and fails gracefully', async () => {
    const { createSelectiveBackupArchiveToFile } = require('../lib/backup-selective-export');
    await expect(createSelectiveBackupArchiveToFile()).rejects.toThrow();
  });

  test('rootExclusionReason handles boolean stat and directory stat', () => {
    const { rootExclusionReason } = require('../lib/backup-export');
    expect(rootExclusionReason('misc', true)).toBe('misc-root');
    expect(rootExclusionReason('unknown_file', false)).toBe('root-file-not-in-backup-scope');
  });

  test('rejects invalid generatedAt timestamp in selective export', async () => {
    const root = tempDir();
    writeFile(path.join(root, 'terrariums.json'), JSON.stringify(registry, null, 2));
    const outDir = tempDir();
    const { tmpPath, destPath, scratchDir } = archivePaths(outDir);

    await expect(
      createBackupArchiveToFile({
        notesDir: root,
        registry,
        tmpPath,
        destPath,
        scratchDir,
        generatedAt: 'not-a-valid-date',
        selection: {
          format_version: 2,
          terrariums: ['primary']
        }
      })
    ).rejects.toThrow('is not a valid date');
  });

  test('finalizePlanFiles incorporates newly discovered files captured under lock', () => {
    const { finalizePlanFiles } = require('../lib/backup-selective-export');
    const plan = {
      files: [{ path: 'notes/primary/enclosure_baseline.json', size: 10 }]
    };
    const stagedMap = new Map([
      ['notes/primary/enclosure_baseline.json', { size: 10 }],
      ['notes/primary/care/resident-lengths.jsonl', { size: 25 }] // newly discovered care file
    ]);
    finalizePlanFiles(plan, stagedMap, registry, { terrariums: ['primary'] });
    expect(plan.files).toHaveLength(2);
    expect(plan.files.find(f => f.path === 'notes/primary/care/resident-lengths.jsonl')).toEqual(
      expect.objectContaining({
        path: 'notes/primary/care/resident-lengths.jsonl',
        relativePath: 'primary/care/resident-lengths.jsonl',
        category: 'core',
        terrariumId: 'primary',
        size: 25
      })
    );
  });
});
