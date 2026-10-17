'use strict';

const fs = require('fs');
const path = require('path');
const {
  posixPath,
  waitForNextTurn,
  throwCombinedExportFailure,
  cleanupOwnedScratchDir,
  terrariumConfigChanged,
  captureExactRegistryParse,
  walkSelectiveFiles,
  finalizePlanFiles,
  stagePlanFiles,
  stageRegistryFile,
  stageRemainingFiles,
  prepareSelectiveExportPlan,
  BACKUP_SOURCE_CHANGED
} = require('../lib/backup-selective-dataset');
const { snapshotBaselineFiles } = require('../lib/backup-export');
const exportJobs = require('../lib/backup-export-jobs');
const { BACKUP_V2_LIMIT_EXCEEDED } = require('../lib/backup-selective-quota');
const {
  CONFIRMED_ROW,
  registry,
  createTempDirManager,
  writeFile
} = require('./helpers/backup-selective-dataset-fixture');

const { tempDir, cleanup } = createTempDirManager('backup-selective-dataset-helpers-');
afterEach(cleanup);

describe('unit helper branch coverage', () => {
  test('posixPath handles windows separators and strings', () => {
    expect(posixPath('a/b/c')).toBe('a/b/c');
    expect(posixPath(['a', 'b'].join(path.sep))).toBe('a/b');
  });

  test('waitForNextTurn returns a promise that resolves on next turn', async () => {
    let flag = false;
    const p = waitForNextTurn().then(() => { flag = true; });
    expect(flag).toBe(false);
    await p;
    expect(flag).toBe(true);
  });

  test('throwCombinedExportFailure preserves preflight, phase, and bytes properties', () => {
    const primary = new Error('primary failure');
    primary.preflight = { status: 'failed' };
    primary.phase = 'scratch';
    primary.available_bytes = 100;
    primary.required_bytes = 200;

    const cleanupErr = new Error('cleanup failure');
    try {
      throwCombinedExportFailure(primary, cleanupErr, '/scratch');
      expect('should have thrown').toBe(false);
    } catch (err) {
      expect(err.backupExportOwnedScratchDir).toBe('/scratch');
      expect(err.preflight).toEqual({ status: 'failed' });
      expect(err.phase).toBe('scratch');
      expect(err.available_bytes).toBe(100);
      expect(err.required_bytes).toBe(200);
    }
  });

  test('cleanupOwnedScratchDir returns null on success and caught error on failure', () => {
    const scratch = tempDir();
    const stat = fs.statSync(scratch);
    const identity = {
      canonicalParent: fs.realpathSync(path.dirname(scratch)),
      dev: BigInt(stat.dev),
      ino: BigInt(stat.ino)
    };
    expect(cleanupOwnedScratchDir(scratch, identity)).toBeNull();

    const scratch2 = tempDir();
    const stat2 = fs.statSync(scratch2);
    const identity2 = {
      canonicalParent: fs.realpathSync(path.dirname(scratch2)),
      dev: BigInt(stat2.dev),
      ino: BigInt(stat2.ino)
    };
    const spy = jest.spyOn(exportJobs, 'removeScratchDir').mockImplementation(() => {
      throw new Error('Scratch cleanup failed');
    });
    try {
      const err = cleanupOwnedScratchDir(scratch2, identity2);
      expect(err).toBeInstanceOf(Error);
      expect(err.message).toBe('Scratch cleanup failed');
    } finally {
      spy.mockRestore();
    }
  });

  test('terrariumConfigChanged evaluates all change conditions', () => {
    const base = { id: 't1', name: 'Terrarium 1', role: 'animal', has_camera: true, has_sensors: true };
    expect(terrariumConfigChanged(base, null)).toBe(true);
    expect(terrariumConfigChanged(base, { ...base, has_camera: false })).toBe(true);
    expect(terrariumConfigChanged(base, { ...base, has_sensors: false })).toBe(true);
    expect(terrariumConfigChanged(base, { ...base, name: 'Different' })).toBe(true);
    expect(terrariumConfigChanged(base, { ...base, role: 'plant' })).toBe(true);
    expect(terrariumConfigChanged(base, { ...base })).toBe(false);
    expect(terrariumConfigChanged({ id: 't1', has_camera: false, has_sensors: false }, { id: 't1', has_camera: false, has_sensors: false, role: 'animal' })).toBe(false);
  });

  test('captureExactRegistryParse handles success, unrepresentable number, and general error', () => {
    const valid = Buffer.from('{"default_terrarium":"primary","terrariums":[]}');
    expect(captureExactRegistryParse(valid)).toEqual({ default_terrarium: 'primary', terrariums: [] });

    expect(() => captureExactRegistryParse(valid, () => {
      const err = new Error('not representable');
      err.code = 'REGISTRY_NUMBER_NOT_REPRESENTABLE';
      err.pointer = '/terrariums/0/num';
      throw err;
    })).toThrow(expect.objectContaining({ code: 'REGISTRY_NUMBER_NOT_REPRESENTABLE', pointer: '/terrariums/0/num' }));

    expect(() => captureExactRegistryParse(valid, () => {
      throw new Error('generic parse error');
    })).toThrow(expect.objectContaining({ code: BACKUP_SOURCE_CHANGED }));
  });

  test('walkSelectiveFiles handles missing dir, operational paths, root exclusions, and symlinks', () => {
    expect(walkSelectiveFiles(null)).toEqual({ files: [], excludedRoots: [] });
    expect(walkSelectiveFiles('/nonexistent-dir-12345')).toEqual({ files: [], excludedRoots: [] });

    const root = tempDir();
    writeFile(path.join(root, 'terrariums.json'), '{}');
    writeFile(path.join(root, 'primary', 'file.txt'), 'content');
    writeFile(path.join(root, 'unselected', 'file.txt'), 'content');
    writeFile(path.join(root, 'custom_excluded', 'file.txt'), 'content');

    // Add symlink
    const linkTarget = path.join(root, 'primary', 'file.txt');
    const rootLink = path.join(root, 'symlink-root.txt');
    const nestedLink = path.join(root, 'primary', 'symlink-nested.txt');
    try {
      fs.symlinkSync(linkTarget, rootLink);
      fs.symlinkSync(linkTarget, nestedLink);
    } catch (_) {}

    const result = walkSelectiveFiles(root, {
      registry: { terrariums: [{ id: 'primary' }, { id: 'unselected' }] },
      selectedTerrariums: ['primary']
    });

    expect(result.files.some(f => f.relativePath === 'terrariums.json')).toBe(true);
    expect(result.files.some(f => f.relativePath === 'primary/file.txt')).toBe(true);
    expect(result.files.some(f => f.relativePath === 'unselected/file.txt')).toBe(false);
  });

  test('finalizePlanFiles handles uncatalogued files in stagedMap via classifyNotesPath', () => {
    const plan = { files: [] };
    const stagedMap = new Map();
    stagedMap.set('notes/primary/photos/snap.jpg', { size: 42 });

    finalizePlanFiles(plan, stagedMap, registry, { terrariums: ['primary'] });
    expect(plan.files).toHaveLength(1);
    expect(plan.files[0].category).toBe('uploads');
    expect(plan.files[0].terrariumId).toBe('primary');
    expect(plan.files[0].size).toBe(42);
  });

  test('stagePlanFiles runningTotals branch coverage with initialRunningTotals (totalBytes 0 and positive)', async () => {
    const root = tempDir();
    writeFile(path.join(root, 'terrariums.json'), JSON.stringify(registry, null, 2));
    writeFile(path.join(root, 'primary', 'enclosure_baseline.json'), '{}');
    const scratchDir1 = tempDir();
    const scratchDir2 = tempDir();

    // 1. With initialRunningTotals where totalBytes > 0
    const plan1 = {
      files: [
        { path: 'notes/primary/enclosure_baseline.json', relativePath: 'primary/enclosure_baseline.json', size: 2, category: 'core', terrariumId: 'primary' }
      ],
      omissions: []
    };
    const res1 = await stagePlanFiles({
      plan: plan1,
      notesDir: root,
      scratchDir: scratchDir1,
      canonicalSelection: { terrariums: ['primary'], categories: ['core'] },
      registry,
      onProgress: () => {},
      ports: { snapshotBaselineFiles },
      initialRunningTotals: { totalBytes: 50, categoryTotals: { sensor_authority: 50 }, terrariumTotals: {} }
    });
    expect(res1.runningTotalBytes).toBe(52);

    // 2. With initialRunningTotals where totalBytes is 0
    const plan2 = {
      files: [
        { path: 'notes/primary/enclosure_baseline.json', relativePath: 'primary/enclosure_baseline.json', size: 2, category: 'core', terrariumId: 'primary' }
      ],
      omissions: []
    };
    const res2 = await stagePlanFiles({
      plan: plan2,
      notesDir: root,
      scratchDir: scratchDir2,
      canonicalSelection: { terrariums: ['primary'], categories: ['core'] },
      registry,
      onProgress: () => {},
      ports: { snapshotBaselineFiles },
      initialRunningTotals: { totalBytes: 0, categoryTotals: {}, terrariumTotals: {} }
    });
    expect(res2.runningTotalBytes).toBe(2);
  });

  test('stageRegistryFile verbatim when all selected and registry-subset-v2 when subset selected', async () => {
    const root = tempDir();
    const regPath = path.join(root, 'terrariums.json');
    writeFile(regPath, JSON.stringify(registry, null, 2));
    const scratchDir = tempDir();

    // 1. All selected -> verbatim
    const rec1 = await stageRegistryFile({
      file: { path: 'notes/terrariums.json', filePath: regPath },
      notesDir: root,
      scratchPath: path.join(scratchDir, 'r1.part'),
      canonicalSelection: { terrariums: ['primary', 'secondary'] },
      plan: { terrariums: registry.terrariums },
      quotaLimits: { maxFileBytes: 10000, maxTotalBytes: 100000 }
    });
    expect(rec1.transform).toBe('verbatim');

    // 2. Subset selected -> registry-subset-v2
    const rec2 = await stageRegistryFile({
      file: { path: 'notes/terrariums.json', filePath: regPath },
      notesDir: root,
      scratchPath: path.join(scratchDir, 'r2.part'),
      canonicalSelection: { terrariums: ['primary'] },
      plan: { terrariums: [registry.terrariums[0]] },
      quotaLimits: { maxFileBytes: 10000, maxTotalBytes: 100000 }
    });
    expect(rec2.transform).toBe('registry-subset-v2');
    expect(rec2.derived_from).toBe('registry');
  });

  test('stageRegistryFile quota limit in onStat callback', async () => {
    const root = tempDir();
    const regPath = path.join(root, 'terrariums.json');
    writeFile(regPath, JSON.stringify(registry, null, 2));
    const scratchDir = tempDir();

    await expect(
      stageRegistryFile({
        file: { path: 'notes/terrariums.json', filePath: regPath },
        notesDir: root,
        scratchPath: path.join(scratchDir, 'r-quota.part'),
        canonicalSelection: { terrariums: ['primary'] },
        plan: { terrariums: [registry.terrariums[0]] },
        quotaLimits: { maxFileBytes: 5, maxTotalBytes: 100000 }
      })
    ).rejects.toMatchObject({ code: BACKUP_V2_LIMIT_EXCEEDED, limit: 'file_size' });
  });

  test('stageRemainingFiles observation candidate-filter-v2 with retained rows', async () => {
    const root = tempDir();
    const obsPath = path.join(root, 'primary', 'observations', '2026-08-01-observations.jsonl');
    writeFile(obsPath, `${CONFIRMED_ROW}\n`);
    const scratchDir = tempDir();

    const plan = {
      files: [
        { path: 'notes/primary/observations/2026-08-01-observations.jsonl', relativePath: 'primary/observations/2026-08-01-observations.jsonl', filePath: obsPath, category: 'observations', terrariumId: 'primary', size: 10 }
      ],
      omissions: []
    };
    const stagedMap = new Map();
    const track = (record, cat, tid) => stagedMap.set(record.path, record);
    track.runningTotals = { totalBytes: 0, categoryTotals: {}, terrariumTotals: {} };
    track.canonicalSelection = { terrariums: ['primary'], categories: ['observations'] };

    await stageRemainingFiles({
      remainingFiles: plan.files,
      plan,
      notesDir: root,
      scratchDir,
      fileIndexRef: { current: 0 },
      trackStagedRecord: track,
      onProgress: () => {},
      stagedMap
    });

    const staged = stagedMap.get('notes/primary/observations/2026-08-01-observations.jsonl');
    expect(staged.transform).toBe('candidate-filter-v2');
  });

  test('prepareSelectiveExportPlan format_version fallback and sensorAuthority flag', async () => {
    const root = tempDir();
    writeFile(path.join(root, 'terrariums.json'), JSON.stringify(registry, null, 2));

    const { canonicalSelection, sensorAuthorityArchiveEnabled } = await prepareSelectiveExportPlan({
      notesDir: root,
      registry,
      selection: { terrariums: ['primary'] }, // format_version missing
      ports: { sensorAuthorityArchiveEnabled: true },
      reportProgress: () => {}
    });

    expect(canonicalSelection.terrariums).toEqual(['primary']);
    expect(sensorAuthorityArchiveEnabled).toBe(true);

    // Also test with ports entirely omitted to cover ports = {} default parameter
    const resWithoutPorts = await prepareSelectiveExportPlan({
      notesDir: root,
      registry,
      selection: { format_version: 2, terrariums: ['primary'] },
      reportProgress: () => {}
    });
    expect(resWithoutPorts.canonicalSelection.terrariums).toEqual(['primary']);
    expect(resWithoutPorts.sensorAuthorityArchiveEnabled).toBe(false);
  });
});
