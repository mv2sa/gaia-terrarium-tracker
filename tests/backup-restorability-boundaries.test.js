'use strict';

// Blue Whale BW-03 restorability boundaries (Oracle Gate 1 M3a/M3b/M3c).
//
// Counterexamples proved here:
//  - M3a: an archive that would be un-uploadable by a restore in THIS build (its real compressed
//    size exceeds the shared 512 MiB cap boundary) is rejected with BACKUP_V2_LIMIT_EXCEEDED
//    `limit: 'archive_size'`; the owned ready archive is removed and unrelated planted files are
//    untouched. `total_bytes` stays the actual uncompressed captured total.
//  - M3b: a v2 manifest that omits `notes/terrariums.json` (zero-registry, a symlinked or
//    non-regular registry source) fails closed with BACKUP_V2_MANIFEST_INVALID and writes no ready
//    archive, while a normal partial subset and a full subset are still accepted.
//  - M3c: captured subset bytes containing an unrepresentable number (2^53+1, -0) are rejected
//    before staging with REGISTRY_NUMBER_NOT_REPRESENTABLE (+ structural pointer), no ready file,
//    while representable literals (0.1, 1.2300, a large exact int) archive their exact source
//    lexemes and never rewrite an unselected terrarium's prose.

const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  BACKUP_V2_LIMIT_EXCEEDED,
  BACKUP_V2_MANIFEST_INVALID,
  createSelectiveBackupArchiveToFile,
  stageRegistryFile,
  stageBaselineAndCareFiles,
  assertArchiveWithinUploadLimit,
  captureExactRegistryParse,
  makeQuotaError
} = require('../lib/backup-selective-export');
const {
  MAX_BACKUP_UPLOAD_BYTES
} = require('../lib/backup-upload-limit');
const { parseExactRegistryBytes } = require('../lib/json-number-exactness');
const { validateSelectiveManifest } = require('../lib/backup-manifest-v2-validation');
const { snapshotBaselineFiles } = require('../lib/backup-export');
const { listZipEntries, readZipEntryBuffer } = require('../lib/archive-helper');

const tempRoots = [];
function tempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'backup-restorability-boundaries-'));
  tempRoots.push(dir);
  return dir;
}
function writeFile(filePath, content = 'x') {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content);
}
afterEach(() => {
  while (tempRoots.length) fs.rmSync(tempRoots.pop(), { recursive: true, force: true });
});

const snapshotPorts = extra => ({
  snapshotBaselineFiles: (files, notesDir, opts) => snapshotBaselineFiles(files, notesDir, opts),
  ...extra
});

const registry = {
  default_terrarium: 'primary',
  terrariums: [
    { id: 'primary', name: 'Primary', role: 'animal', has_camera: true, has_sensors: true },
    { id: 'unselected', name: 'Unselected', role: 'animal', has_camera: true, has_sensors: true }
  ]
};

describe('M3a shared archive/upload cap', () => {
  test('the shared constant is the frozen 512 MiB upload limit', () => {
    expect(MAX_BACKUP_UPLOAD_BYTES).toBe(512 * 1024 * 1024);
  });

  test('assertArchiveWithinUploadLimit rejects only once the real compressed size exceeds the cap', () => {
    const selection = { terrariums: ['primary'], categories: ['core'] };
    const base = { runningTotalBytes: 10, categoryTotals: { core: 10 }, terrariumTotals: { primary: 10 }, canonicalSelection: selection };

    // At or below the cap: no throw.
    expect(() => assertArchiveWithinUploadLimit({ ...base, writtenSize: 100, uploadLimitBytes: 100 })).not.toThrow();

    let err = null;
    try {
      assertArchiveWithinUploadLimit({ ...base, writtenSize: 101, uploadLimitBytes: 100 });
    } catch (caught) {
      err = caught;
    }
    expect(err).toMatchObject({ code: BACKUP_V2_LIMIT_EXCEEDED, limit: 'archive_size', total_bytes: 10, archive_bytes: 101 });
    // total_bytes stays the uncompressed captured total; archive_bytes is the compressed size.
    expect(err.details).toEqual({ total_bytes: 10, category_totals: { core: 10 }, terrarium_totals: { primary: 10 }, archive_bytes: 101 });
    // An unselected id never appears.
    expect(JSON.stringify(err.details)).not.toContain('unselected');
  });

  test('a real ZIP that overruns an injected small archive cap fails closed and leaves no ready archive', async () => {
    const root = tempDir();
    writeFile(path.join(root, 'terrariums.json'), JSON.stringify(registry, null, 2));
    writeFile(path.join(root, 'primary', 'enclosure_baseline.json'), '{"generation":1}');
    // Incompressible payload: the real ZIP header + stored bytes exceed the cap naturally.
    writeFile(path.join(root, 'primary', 'reports', 'noise.json'), Buffer.from(require('crypto').randomBytes(512)));

    const out = tempDir();
    const destPath = path.join(out, 'o.zip');
    const planted = path.join(out, 'planted.txt');
    fs.writeFileSync(planted, 'foreign');

    let err = null;
    try {
      await createSelectiveBackupArchiveToFile({
        notesDir: root,
        registry,
        tmpPath: path.join(out, 'o.zip.tmp'),
        destPath,
        scratchDir: path.join(out, 'o.d'),
        selection: { format_version: 2, terrariums: ['primary'] },
        ports: snapshotPorts({
          quotaRules: { maxFileBytes: 1024 * 1024, maxTotalBytes: 1024 * 1024, maxArchiveBytes: 64 }
        })
      });
    } catch (caught) {
      err = caught;
    }

    expect(err).toMatchObject({ code: BACKUP_V2_LIMIT_EXCEEDED, limit: 'archive_size' });
    expect(err.details.total_bytes).toBeGreaterThan(0);
    expect(err.details.archive_bytes).toBeGreaterThan(64);
    // total_bytes is the uncompressed captured total, never mislabeled as the compressed archive.
    expect(err.details.total_bytes).not.toBe(err.details.archive_bytes);

    // No ready archive, no temp, no scratch; the unrelated planted file survives.
    expect(fs.existsSync(destPath)).toBe(false);
    expect(fs.existsSync(path.join(out, 'o.zip.tmp'))).toBe(false);
    expect(fs.existsSync(path.join(out, 'o.d'))).toBe(false);
    expect(fs.readFileSync(planted, 'utf8')).toBe('foreign');
  });
});

describe('M3b registry closure invariant', () => {
  test('normal partial and full subsets still produce a restorable registry entry', async () => {
    for (const terrariums of [['primary'], ['primary', 'unselected']]) {
      const root = tempDir();
      writeFile(path.join(root, 'terrariums.json'), JSON.stringify(registry, null, 2));
      writeFile(path.join(root, 'primary', 'enclosure_baseline.json'), '{"generation":1}');

      const out = tempDir();
      const destPath = path.join(out, 'o.zip');
      const result = await createSelectiveBackupArchiveToFile({
        notesDir: root,
        registry,
        tmpPath: path.join(out, 'o.zip.tmp'),
        destPath,
        scratchDir: path.join(out, 'o.d'),
        ports: snapshotPorts(),
        selection: { format_version: 2, terrariums }
      });
      expect(result.manifest.files.some(f => f.path === 'notes/terrariums.json')).toBe(true);
      const names = (await listZipEntries(destPath)).map(e => e.name);
      expect(names).toContain('notes/terrariums.json');
    }
  });

  test('validateSelectiveManifest requires exactly one notes/terrariums.json with null terrarium_id and core category', () => {
    const base = {
      format: 'terrarium-tracker-backup',
      version: 2,
      archive_scope: 'selective',
      generated_at: '2026-10-03T12:00:00.000Z',
      selection: { terrariums: ['primary'], categories: ['core'] },
      terrariums: [{ id: 'primary', name: 'Primary', has_camera: true, has_sensors: true, role: 'animal' }],
      default_terrarium: 'primary',
      categories: [
        { id: 'core', status: 'included' },
        { id: 'observations', status: 'excluded', reason: 'category-not-selected' },
        { id: 'reports', status: 'excluded', reason: 'category-not-selected' },
        { id: 'uploads', status: 'excluded', reason: 'category-not-selected' },
        { id: 'sensor_cache', status: 'excluded', reason: 'category-not-selected' },
        { id: 'sensor_authority', status: 'unavailable', reason: 'not-available-in-v2-pr-a' }
      ],
      exclusions: [],
      excluded_roots: [],
      exclusions_summary: [],
      omissions: [],
      files: [
        { path: 'notes/terrariums.json', category: 'core', terrarium_id: null, size: 10, sha256: 'a'.repeat(64), transform: 'verbatim' }
      ],
      sensor_authority: null
    };

    // Valid base first: an accepted manifest with the registry present.
    expect(validateSelectiveManifest(base).valid).toBe(true);

    // Zero-registry: omitting the registry entry alone (nothing else changed) must fail.
    const omitted = structuredClone(base);
    omitted.files = [];
    const res = validateSelectiveManifest(omitted);
    expect(res.valid).toBe(false);
    expect(res.error).toContain('notes/terrariums.json');

    // The same diagnostic must not be masked by a second, different requirement: the base above is
    // otherwise valid, so the only failing invariant is the missing registry.
    expect(validateSelectiveManifest({ ...base, files: [{ ...base.files[0], category: 'observations' }] }).valid).toBe(false);
  });

  test('a zero-registry source tree fails closed with BACKUP_V2_MANIFEST_INVALID and writes no ready archive', async () => {
    const root = tempDir();
    // notesDir exists but has no terrariums.json at all.
    writeFile(path.join(root, 'primary', 'enclosure_baseline.json'), '{"generation":1}');

    const out = tempDir();
    const destPath = path.join(out, 'o.zip');
    let err = null;
    try {
      await createSelectiveBackupArchiveToFile({
        notesDir: root,
        registry,
        tmpPath: path.join(out, 'o.zip.tmp'),
        destPath,
        scratchDir: path.join(out, 'o.d'),
        ports: snapshotPorts(),
        selection: { format_version: 2, terrariums: ['primary'] }
      });
    } catch (caught) {
      err = caught;
    }
    expect(err).toMatchObject({ code: BACKUP_V2_MANIFEST_INVALID });
    expect(fs.existsSync(destPath)).toBe(false);
    expect(fs.existsSync(path.join(out, 'o.d'))).toBe(false);
  });

  test('a symlinked registry source is skipped, so the export fails closed rather than shipping an unrestorable ZIP', async () => {
    const root = tempDir();
    const realRegistry = path.join(root, 'real-registry.json');
    writeFile(realRegistry, JSON.stringify(registry, null, 2));
    try {
      fs.symlinkSync(realRegistry, path.join(root, 'terrariums.json'));
    } catch (e) {
      if (e.code === 'EPERM') return; // platform refuses symlinks: nothing to prove here
      throw e;
    }
    writeFile(path.join(root, 'primary', 'enclosure_baseline.json'), '{"generation":1}');

    const out = tempDir();
    const destPath = path.join(out, 'o.zip');
    await expect(createSelectiveBackupArchiveToFile({
      notesDir: root,
      registry,
      tmpPath: path.join(out, 'o.zip.tmp'),
      destPath,
      scratchDir: path.join(out, 'o.d'),
      ports: snapshotPorts(),
      selection: { format_version: 2, terrariums: ['primary'] }
    })).rejects.toMatchObject({ code: BACKUP_V2_MANIFEST_INVALID });
    expect(fs.existsSync(destPath)).toBe(false);
  });

  test('a directory occupying notes/terrariums.json is not a regular source and fails closed', async () => {
    const root = tempDir();
    fs.mkdirSync(path.join(root, 'terrariums.json'), { recursive: true });
    writeFile(path.join(root, 'primary', 'enclosure_baseline.json'), '{"generation":1}');

    const out = tempDir();
    const destPath = path.join(out, 'o.zip');
    await expect(createSelectiveBackupArchiveToFile({
      notesDir: root,
      registry,
      tmpPath: path.join(out, 'o.zip.tmp'),
      destPath,
      scratchDir: path.join(out, 'o.d'),
      ports: snapshotPorts(),
      selection: { format_version: 2, terrariums: ['primary'] }
    })).rejects.toMatchObject({ code: BACKUP_V2_MANIFEST_INVALID });
    expect(fs.existsSync(destPath)).toBe(false);
  });
});

describe('M3c captured-subset number exactness', () => {
  const selection = { terrariums: ['primary'], categories: ['core'] };

  function stageArgs() {
    const root = tempDir();
    const filePath = path.join(root, 'terrariums.json');
    const out = tempDir();
    return {
      notesDir: root,
      filePath,
      scratchPath: path.join(out, 'registry.part'),
      file: { path: 'notes/terrariums.json', filePath, size: 1 },
      canonicalSelection: selection,
      plan: { terrariums: [{ id: 'primary', name: 'Primary', has_camera: true, has_sensors: true }] }
    };
  }

  test.each([
    ['9007199254740993', '2^53+1'],
    ['-0', 'negative zero']
  ])('rejects unrepresentable %s (%s) before staging and writes no scratch file', async (literal, label) => {
    const args = stageArgs();
    const source = `{"terrariums":[{"id":"primary","extra":{"n":${literal}}}],"default_terrarium":"primary"}`;
    fs.writeFileSync(args.filePath, source);
    args.file.size = Buffer.byteLength(source);

    let err = null;
    try {
      await stageRegistryFile(args);
    } catch (caught) {
      err = caught;
    }
    expect(err).toMatchObject({ code: 'REGISTRY_NUMBER_NOT_REPRESENTABLE' });
    // A structural pointer names where, and no numeric value is echoed.
    expect(typeof err.pointer).toBe('string');
    expect(err.pointer).toContain('/terrariums/0/extra/n');
    expect(err.pointer).not.toContain(literal);
    expect(fs.existsSync(args.scratchPath)).toBe(false);
    void label;
  });

  test('the full exporter rejects an unrepresentable captured subset and writes no ready archive', async () => {
    const root = tempDir();
    writeFile(path.join(root, 'terrariums.json'),
      '{"terrariums":[{"id":"primary","extra":{"n":9007199254740993}},{"id":"unselected","prose":"PRIVATE-UNSELECTED-PROSE"}],"default_terrarium":"primary"}');
    writeFile(path.join(root, 'primary', 'enclosure_baseline.json'), '{"generation":1}');

    const out = tempDir();
    const destPath = path.join(out, 'o.zip');
    await expect(createSelectiveBackupArchiveToFile({
      notesDir: root,
      registry,
      tmpPath: path.join(out, 'o.zip.tmp'),
      destPath,
      scratchDir: path.join(out, 'o.d'),
      ports: snapshotPorts(),
      selection: { format_version: 2, terrariums: ['primary'] }
    })).rejects.toMatchObject({ code: 'REGISTRY_NUMBER_NOT_REPRESENTABLE' });
    expect(fs.existsSync(destPath)).toBe(false);
    // Source registry is never rewritten.
    expect(fs.readFileSync(path.join(root, 'terrariums.json'), 'utf8')).toContain('PRIVATE-UNSELECTED-PROSE');
  });

  test.each([
    ['0.1'],
    ['1.2300'],
    ['9007199254740992']
  ])('representable literal %s archives its exact source lexeme and never rewrites an unselected terrararium', async (literal) => {
    const root = tempDir();
    const source = `{"terrariums":[{"id":"primary","name":"Primary","extra":{"n":${literal}}},{"id":"unselected","prose":"UNSELECTED-PROSE"}],"default_terrarium":"primary"}`;
    writeFile(path.join(root, 'terrariums.json'), source);
    writeFile(path.join(root, 'primary', 'enclosure_baseline.json'), '{"generation":1}');

    const out = tempDir();
    const destPath = path.join(out, 'o.zip');
    const result = await createSelectiveBackupArchiveToFile({
      notesDir: root,
      registry,
      tmpPath: path.join(out, 'o.zip.tmp'),
      destPath,
      scratchDir: path.join(out, 'o.d'),
      ports: snapshotPorts(),
      selection: { format_version: 2, terrariums: ['primary'] }
    });
    expect(result.path).toBe(destPath);

    // The archived subset keeps the exact literal bytes (the guard does not re-serialize).
    const archived = (await readZipEntryBuffer(destPath, 'notes/terrariums.json')).toString('utf8');
    expect(archived).toContain(literal);
    expect(archived).not.toContain('unselected');
    expect(archived).not.toContain('UNSELECTED-PROSE');
    expect(parseExactRegistryBytes(Buffer.from(archived)).terrariums).toHaveLength(1);

    // Source prose is never rewritten by the read-only export.
    expect(fs.readFileSync(path.join(root, 'terrariums.json'), 'utf8')).toBe(source);
  });

  test('makeQuotaError still exposes the direct aliases for compatibility', () => {
    const err = makeQuotaError('file_size', { path: 'notes/x', size: 1, total_bytes: 1 }, selection);
    expect(err.category_totals).toEqual({});
    expect(err.categoryTotals).toEqual({});
    expect(err.terrarium_totals).toEqual({});
    expect(err.terrariumTotals).toEqual({});
  });
});

describe('shared constant and quota primitives fully covered', () => {
  test('resolveQuotaLimits defaults to the production constants with no ports and rejects non-positive overrides', () => {
    const { resolveQuotaLimits } = require('../lib/backup-selective-quota');
    const defaults = resolveQuotaLimits();
    expect(defaults).toEqual({
      maxFileBytes: 50 * 1024 * 1024,
      maxTotalBytes: 512 * 1024 * 1024,
      maxArchiveBytes: MAX_BACKUP_UPLOAD_BYTES
    });

    // A port object with no quotaRules and a quotaRules with non-positive/NaN values all fall back.
    expect(resolveQuotaLimits({})).toEqual(defaults);
    expect(resolveQuotaLimits({ quotaRules: {} })).toEqual(defaults);
    expect(resolveQuotaLimits({ quotaRules: { maxFileBytes: 0, maxTotalBytes: -1, maxArchiveBytes: 0 } })).toEqual(defaults);
    // Positive integer overrides win.
    expect(resolveQuotaLimits({ quotaRules: { maxFileBytes: 7, maxTotalBytes: 8, maxArchiveBytes: 9 } }))
      .toEqual({ maxFileBytes: 7, maxTotalBytes: 8, maxArchiveBytes: 9 });
  });

  test('makeQuotaError sanitizes unselected ids and carries the optional detail fields', () => {
    const err = makeQuotaError('total_bytes', {
      total_bytes: 10,
      category_totals: { core: 4, uploads: 6 },
      terrarium_totals: { primary: 10, unselected: 99 },
      path: 'notes/primary/x',
      size: 4,
      entriesTotal: 3
    }, { terrariums: ['primary'], categories: ['core'] });

    expect(err.details.category_totals).toEqual({ core: 4 });
    expect(err.details.terrarium_totals).toEqual({ primary: 10 });
    expect(err.path).toBe('notes/primary/x');
    expect(err.size).toBe(4);
    expect(err.entriesTotal).toBe(3);

    // Defaults with no details/canonicalSelection at all.
    const bare = makeQuotaError('entry_count');
    expect(bare.total_bytes).toBe(0);
    expect(bare.details).toEqual({ total_bytes: 0, category_totals: {}, terrarium_totals: {} });
    expect(bare.details.archive_bytes).toBeUndefined();
  });

  test('assertArchiveWithinUploadLimit falls back to the production cap when no uploadLimitBytes is given', () => {
    const selection = { terrariums: ['primary'], categories: ['core'] };
    expect(() => assertArchiveWithinUploadLimit({
      writtenSize: 1,
      runningTotalBytes: 1,
      categoryTotals: { core: 1 },
      terrariumTotals: { primary: 1 },
      canonicalSelection: selection
    })).not.toThrow();
    // A non-integer writtenSize is treated as "no violation" (defensive; the writer always reports ints).
    expect(() => assertArchiveWithinUploadLimit({
      writtenSize: Number.NaN,
      runningTotalBytes: 1,
      categoryTotals: {},
      terrariumTotals: {},
      canonicalSelection: selection
    })).not.toThrow();
  });

  test('stageBaselineAndCareFiles requires the snapshotBaselineFiles port for a grouped terrarium', async () => {
    const root = tempDir();
    writeFile(path.join(root, 'primary', 'enclosure_baseline.json'), '{"generation":1}');
    await expect(stageBaselineAndCareFiles({
      plan: {
        files: [
          { relativePath: 'primary/enclosure_baseline.json', path: 'notes/primary/enclosure_baseline.json', category: 'core', size: 16 }
        ],
        omissions: []
      },
      notesDir: root,
      scratchDir: path.join(root, 'scratch'),
      canonicalSelection: { terrariums: ['primary'] },
      fileIndexRef: { current: 0 },
      quotaLimits: { maxFileBytes: 1024, maxTotalBytes: 1024 },
      ports: {}
    })).rejects.toMatchObject({ name: 'TypeError' });

    // Omitting the ports argument entirely hits the destructuring default `= {}` and still fails
    // closed for a grouped terrarium with no snapshot reader.
    await expect(stageBaselineAndCareFiles({
      plan: {
        files: [
          { relativePath: 'primary/enclosure_baseline.json', path: 'notes/primary/enclosure_baseline.json', category: 'core', size: 16 }
        ],
        omissions: []
      },
      notesDir: root,
      scratchDir: path.join(root, 'scratch'),
      canonicalSelection: { terrariums: ['primary'] },
      fileIndexRef: { current: 0 },
      quotaLimits: { maxFileBytes: 1024, maxTotalBytes: 1024 }
    })).rejects.toMatchObject({ name: 'TypeError' });
  });

  test('captureExactRegistryParse propagates the exact pointer and fails closed on any other guard error', () => {
    const parsed = captureExactRegistryParse(Buffer.from('{"terrariums":[]}'));
    expect(parsed).toEqual({ terrariums: [] });

    // REGISTRY_NUMBER_NOT_REPRESENTABLE keeps its structural pointer, never a numeric value.
    let exactErr = null;
    try {
      captureExactRegistryParse(Buffer.from('{}'), () => {
        throw Object.assign(new Error('nope'), { code: 'REGISTRY_NUMBER_NOT_REPRESENTABLE', pointer: '/terrariums/0/n' });
      });
    } catch (caught) {
      exactErr = caught;
    }
    expect(exactErr).toMatchObject({ code: 'REGISTRY_NUMBER_NOT_REPRESENTABLE', pointer: '/terrariums/0/n' });

    // Every other guard failure keeps the export's BACKUP_SOURCE_CHANGED classification.
    let fallbackErr = null;
    try {
      captureExactRegistryParse(Buffer.from('{}'), () => {
        throw Object.assign(new Error('conflict'), { code: 'RESTORE_REGISTRY_CONFLICT' });
      });
    } catch (caught) {
      fallbackErr = caught;
    }
    expect(fallbackErr).toMatchObject({ code: 'BACKUP_SOURCE_CHANGED' });
  });

  test('a cap rejection whose ready-file unlink also fails is combined, keeping BACKUP_V2_LIMIT_EXCEEDED', async () => {
    const root = tempDir();
    writeFile(path.join(root, 'terrariums.json'), JSON.stringify(registry, null, 2));
    writeFile(path.join(root, 'primary', 'enclosure_baseline.json'), '{"generation":1}');
    writeFile(path.join(root, 'primary', 'reports', 'noise.json'), Buffer.from(require('crypto').randomBytes(512)));

    const out = tempDir();
    const destPath = path.join(out, 'o.zip');
    const jobs = require('../lib/backup-export-jobs');
    const realUnlink = jobs.unlinkExportJobFile;
    const spy = jest.spyOn(jobs, 'unlinkExportJobFile').mockImplementation(p => {
      if (p === destPath) {
        const err = new Error('permission denied');
        err.code = 'EACCES';
        throw err;
      }
      return realUnlink(p);
    });

    try {
      let err = null;
      try {
        await createSelectiveBackupArchiveToFile({
          notesDir: root,
          registry,
          tmpPath: path.join(out, 'o.zip.tmp'),
          destPath,
          scratchDir: path.join(out, 'o.d'),
          selection: { format_version: 2, terrariums: ['primary'] },
          ports: snapshotPorts({ quotaRules: { maxFileBytes: 1024 * 1024, maxTotalBytes: 1024 * 1024, maxArchiveBytes: 64 } })
        });
      } catch (caught) {
        err = caught;
      }
      expect(err).toMatchObject({ code: BACKUP_V2_LIMIT_EXCEEDED });
      expect(err.cause).toMatchObject({ code: BACKUP_V2_LIMIT_EXCEEDED, limit: 'archive_size' });
      expect(err.errors.length).toBe(2);
    } finally {
      spy.mockRestore();
    }
    // The failed unlink leaves the ready file on disk (never silently claimed as cleaned).
    if (fs.existsSync(destPath)) fs.rmSync(destPath, { force: true });
  });
});
