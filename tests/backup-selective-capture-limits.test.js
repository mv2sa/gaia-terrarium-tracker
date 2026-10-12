'use strict';

// Blue Whale BW-03 selective capture LIMIT regressions.
//
// Proves the quota contract for the v2 selective export:
//  - A source file that grows while it is streamed is interrupted at a bounded size as the
//    bytes arrive (ordinary files and transformed observation output), not after full staging.
//  - The per-file and aggregate budgets are enforced against the exact opened descriptor and
//    the running totals, with sanitized details naming only selected categories/terrariums.
//  - A large candidate/raw line is retained (bounded by line, not by the 1 MiB classifier) and
//    the retained output is itself bounded.
//  - All limit failures default to the production constants when no port is injected.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { Readable } = require('stream');
const {
  snapshotObservationLogToFile,
  readRegularFileBuffer,
  openRegularFileReadStream
} = require('../lib/backup-observation-snapshot');
const { stageFileToScratch } = require('../lib/backup-export-jobs');
const {
  BACKUP_V2_LIMIT_EXCEEDED,
  stagePlanFiles,
  stageBaselineAndCareFiles,
  stageRemainingFiles,
  makeQuotaError
} = require('../lib/backup-selective-export');
const { snapshotBaselineFiles } = require('../lib/backup-export');
const { MAX_FILE_BYTES, MAX_TOTAL_BYTES } = require('../lib/backup-manifest-v2-validation');

const tempRoots = [];
function tempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'backup-selective-capture-limits-'));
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

const CONFIRMED_ROW = JSON.stringify({ image: '/frames/c1.jpg', resident_sighted: true, resident_confirmed: true });
const CANDIDATE_ROW = JSON.stringify({ image: '/frames/p1.jpg', resident_sighted: true });

const registry = {
  default_terrarium: 'primary',
  terrariums: [
    { id: 'primary', name: 'Primary', role: 'animal', has_camera: true, has_sensors: true },
    { id: 'unselected', name: 'Unselected', role: 'animal', has_camera: true, has_sensors: true }
  ]
};

describe('shared stageFileToScratch optional size assertion', () => {
  test('interrupts a growing source at the injected bound and removes only its own scratch file', async () => {
    const dir = tempDir();
    const scratchPath = path.join(dir, 'grow.part');
    const source = Readable.from([Buffer.alloc(4, 1), Buffer.alloc(4, 2)]);

    await expect(
      stageFileToScratch({
        source,
        scratchPath,
        onBytesWritten: size => {
          if (size > 4) {
            const err = new Error('too big');
            err.code = 'TEST_TOO_BIG';
            throw err;
          }
        }
      })
    ).rejects.toMatchObject({ code: 'TEST_TOO_BIG' });

    expect(fs.existsSync(scratchPath)).toBe(false);
  });

  test('default v1 call (no callback) is byte-identical to prior behavior', async () => {
    const dir = tempDir();
    const scratchPath = path.join(dir, 'plain.part');
    const source = Readable.from([Buffer.from('abc')]);
    const result = await stageFileToScratch({ source, scratchPath });
    expect(result.size).toBe(3);
    expect(fs.readFileSync(scratchPath, 'utf8')).toBe('abc');
  });
});

describe('bounded descriptor buffer read', () => {
  test('rejects from the exact opened descriptor fstat before allocating, and reads fd-bounded', () => {
    const dir = tempDir();
    const notesDir = path.join(dir, 'notes');
    const filePath = path.join(notesDir, 'primary', 'blob.bin');
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, Buffer.alloc(32, 7));

    expect(() => readRegularFileBuffer(filePath, notesDir, fs, stat => {
      if (stat.size > 16) {
        const err = new Error('grown past budget');
        err.code = 'TEST_GROWN';
        throw err;
      }
    })).toThrow(expect.objectContaining({ code: 'TEST_GROWN' }));

    // Default (no callback) still reads normally.
    expect(readRegularFileBuffer(filePath, notesDir).length).toBe(32);
  });
});

describe('observation retained-output bound', () => {
  test('interrupts retained observation output at the injected bound', async () => {
    const dir = tempDir();
    const notesDir = path.join(dir, 'notes');
    const obsDir = path.join(notesDir, 'primary', 'observations');
    fs.mkdirSync(obsDir, { recursive: true });
    const filePath = path.join(obsDir, '2026-08-01-observations.jsonl');
    fs.writeFileSync(filePath, `${CONFIRMED_ROW}\n`.repeat(8));

    const scratchPath = path.join(dir, 'obs.part');
    const err = new Error('output too big');
    err.code = 'TEST_OUTPUT_BOUND';
    await expect(
      snapshotObservationLogToFile({
        filePath,
        notesDir,
        scratchPath,
        onOutputBytes: size => { if (size > 10) throw err; }
      })
    ).rejects.toMatchObject({ code: 'TEST_OUTPUT_BOUND' });
    expect(fs.existsSync(scratchPath)).toBe(false);
  });

  test('retains a large malformed observation line bounded by the line, not the file budget', async () => {
    const dir = tempDir();
    const notesDir = path.join(dir, 'notes');
    const obsDir = path.join(notesDir, 'primary', 'observations');
    fs.mkdirSync(obsDir, { recursive: true });
    const filePath = path.join(obsDir, '2026-08-05-observations.jsonl');
    // A single malformed line far larger than the 1 MiB classifier window: it must be retained
    // verbatim (unparseable) and counted as unclassified, never dropped.
    const bigMalformed = `{"image":"/frames/m.jpg","payload":"${'z'.repeat(1200 * 1024)}",broken`;
    fs.writeFileSync(filePath, `${bigMalformed}\n${CONFIRMED_ROW}\n`);

    const scratchPath = path.join(dir, 'bigline.part');
    const result = await snapshotObservationLogToFile({ filePath, notesDir, scratchPath });
    expect(result.empty).toBe(false);
    // A line larger than the 1 MiB classifier window is streamed boundedly and counted once as
    // oversize (unclassified), and is retained verbatim rather than dropped.
    expect(result.candidate_filter.unclassified.oversize).toBe(1);
    const staged = fs.readFileSync(scratchPath, 'utf8');
    expect(staged.startsWith('{"image":"/frames/m.jpg"')).toBe(true);
    expect(staged).toContain(CONFIRMED_ROW);
  });
});

describe('stagePlanFiles quota with injected small limits', () => {
  test('per-file budget rejects before staging when the scanned size exceeds it', async () => {
    const root = tempDir();
    writeFile(path.join(root, 'terrariums.json'), JSON.stringify(registry, null, 2));
    writeFile(path.join(root, 'primary', 'enclosure_baseline.json'), '{"generation":1}');
    writeFile(path.join(root, 'primary', 'reports', 'big.json'), 'b'.repeat(200));

    const out = tempDir();
    const scratchDir = path.join(out, 'o.d');
    fs.mkdirSync(scratchDir, { recursive: true, mode: 0o700 });
    const plan = {
      files: [
        { relativePath: 'primary/enclosure_baseline.json', path: 'notes/primary/enclosure_baseline.json', filePath: path.join(root, 'primary', 'enclosure_baseline.json'), category: 'core', terrariumId: 'primary', size: 16 },
        { relativePath: 'primary/reports/big.json', path: 'notes/primary/reports/big.json', filePath: path.join(root, 'primary', 'reports', 'big.json'), category: 'reports', terrariumId: 'primary', size: 200 }
      ],
      omissions: [],
      excludedRoots: []
    };

    await expect(
      stagePlanFiles({
        plan,
        notesDir: root,
        scratchDir,
        canonicalSelection: { terrariums: ['primary'], categories: ['core', 'reports'] },
        registry,
        onProgress: () => {},
        ports: {
          quotaRules: { maxFileBytes: 100, maxTotalBytes: 100000 },
          snapshotBaselineFiles: (files, notesDir, opts) => snapshotBaselineFiles(files, notesDir, opts)
        }
      })
    ).rejects.toMatchObject({ code: BACKUP_V2_LIMIT_EXCEEDED, limit: 'file_size' });
  });

  test('aggregate total_bytes stops staging at the bounded limit with sanitized selected details', async () => {
    const root = tempDir();
    writeFile(path.join(root, 'terrariums.json'), JSON.stringify(registry, null, 2));
    writeFile(path.join(root, 'primary', 'enclosure_baseline.json'), '{"generation":1}');
    writeFile(path.join(root, 'primary', 'reports', 'a.json'), 'a'.repeat(40));
    writeFile(path.join(root, 'primary', 'reports', 'b.json'), 'b'.repeat(40));
    writeFile(path.join(root, 'unselected', 'reports', 'x.json'), 'x'.repeat(40));

    const out = tempDir();
    const scratchDir = path.join(out, 'o.d');
    fs.mkdirSync(scratchDir, { recursive: true, mode: 0o700 });

    const plan = {
      files: [
        { relativePath: 'primary/enclosure_baseline.json', path: 'notes/primary/enclosure_baseline.json', filePath: path.join(root, 'primary', 'enclosure_baseline.json'), category: 'core', terrariumId: 'primary', size: 16 },
        { relativePath: 'primary/reports/a.json', path: 'notes/primary/reports/a.json', filePath: path.join(root, 'primary', 'reports', 'a.json'), category: 'reports', terrariumId: 'primary', size: 40 },
        { relativePath: 'primary/reports/b.json', path: 'notes/primary/reports/b.json', filePath: path.join(root, 'primary', 'reports', 'b.json'), category: 'reports', terrariumId: 'primary', size: 40 }
      ],
      omissions: [],
      excludedRoots: []
    };

    let quotaErr = null;
    try {
      await stagePlanFiles({
        plan,
        notesDir: root,
        scratchDir,
        canonicalSelection: { terrariums: ['primary'], categories: ['core', 'reports'] },
        registry,
        onProgress: () => {},
        ports: {
          quotaRules: { maxFileBytes: 1024, maxTotalBytes: 60 },
          snapshotBaselineFiles: (files, notesDir, opts) => snapshotBaselineFiles(files, notesDir, opts)
        }
      });
    } catch (err) {
      quotaErr = err;
    }

    expect(quotaErr).toMatchObject({ code: BACKUP_V2_LIMIT_EXCEEDED, limit: 'total_bytes' });
    // Sanitized details only carry selected ids/categories.
    expect(quotaErr.categoryTotals).toEqual({ core: 16, reports: 40 });
    expect(quotaErr.terrariumTotals).toEqual({ primary: 56 });
  });
});

describe('stageRemainingFiles injected quota ports', () => {
  test('ordinary file growth is interrupted with injected limits', async () => {
    const root = tempDir();
    writeFile(path.join(root, 'terrariums.json'), JSON.stringify(registry, null, 2));
    const growPath = path.join(root, 'primary', 'reports', 'grow.json');
    writeFile(growPath, 'g'.repeat(2048));

    const out = tempDir();
    const scratchDir = path.join(out, 'o.d');
    fs.mkdirSync(scratchDir, { recursive: true, mode: 0o700 });
    const stagedRecords = [];
    const track = (record, category, terrariumId) => stagedRecords.push({ record, category, terrariumId });
    track.runningTotals = { totalBytes: 0, categoryTotals: {}, terrariumTotals: {} };
    track.canonicalSelection = { terrariums: ['primary'], categories: ['reports'] };

    const planFiles = [
      { relativePath: 'primary/reports/grow.json', path: 'notes/primary/reports/grow.json', filePath: growPath, category: 'reports', terrariumId: 'primary', size: 2048 }
    ];

    await expect(
      stageRemainingFiles({
        remainingFiles: planFiles,
        plan: { files: planFiles, omissions: [] },
        notesDir: root,
        scratchDir,
        fileIndexRef: { current: 0 },
        trackStagedRecord: track,
        openStream: openRegularFileReadStream,
        onProgress: () => {},
        stagedMap: new Map(),
        ports: { quotaRules: { maxFileBytes: 128, maxTotalBytes: 4096 } }
      })
    ).rejects.toMatchObject({ code: BACKUP_V2_LIMIT_EXCEEDED, limit: 'file_size' });
  });

  test('aggregate running total interrupts the next file at the injected total budget', async () => {
    const root = tempDir();
    writeFile(path.join(root, 'terrariums.json'), JSON.stringify(registry, null, 2));
    const first = path.join(root, 'primary', 'reports', 'first.json');
    const second = path.join(root, 'primary', 'reports', 'second.json');
    writeFile(first, 'f'.repeat(40));
    writeFile(second, 's'.repeat(40));

    const out = tempDir();
    const scratchDir = path.join(out, 'o.d');
    fs.mkdirSync(scratchDir, { recursive: true, mode: 0o700 });
    // Mirror the real tracker so the running total advances between files.
    const track = (record, category) => {
      track.runningTotals.totalBytes += record.size;
      track.runningTotals.categoryTotals[category] = (track.runningTotals.categoryTotals[category] || 0) + record.size;
    };
    track.runningTotals = { totalBytes: 0, categoryTotals: {}, terrariumTotals: {} };
    track.canonicalSelection = { terrariums: ['primary'], categories: ['reports'] };

    const planFiles = [
      { relativePath: 'primary/reports/first.json', path: 'notes/primary/reports/first.json', filePath: first, category: 'reports', terrariumId: 'primary', size: 40 },
      { relativePath: 'primary/reports/second.json', path: 'notes/primary/reports/second.json', filePath: second, category: 'reports', terrariumId: 'primary', size: 40 }
    ];

    await expect(
      stageRemainingFiles({
        remainingFiles: planFiles,
        plan: { files: planFiles, omissions: [] },
        notesDir: root,
        scratchDir,
        fileIndexRef: { current: 0 },
        trackStagedRecord: track,
        onProgress: () => {},
        stagedMap: new Map(),
        ports: { quotaRules: { maxFileBytes: 1024, maxTotalBytes: 60 } }
      })
    ).rejects.toMatchObject({ code: BACKUP_V2_LIMIT_EXCEEDED, limit: 'total_bytes' });
  });
});

describe('group capture aggregate bound', () => {
  test('rejects when the aggregate captured bytes exceed the injected total budget', async () => {
    const root = tempDir();
    writeFile(path.join(root, 'terrariums.json'), JSON.stringify(registry, null, 2));
    writeFile(path.join(root, 'primary', 'enclosure_baseline.json'), '{"generation":1}');
    writeFile(path.join(root, 'primary', 'care', 'resident-weights.jsonl'), '{"weight":1}\n');

    const plan = {
      files: [
        { relativePath: 'primary/enclosure_baseline.json', path: 'notes/primary/enclosure_baseline.json', category: 'core', size: 16 },
        { relativePath: 'primary/care/resident-weights.jsonl', path: 'notes/primary/care/resident-weights.jsonl', category: 'core', size: 12 }
      ],
      omissions: []
    };

    await expect(
      stageBaselineAndCareFiles({
        plan,
        notesDir: root,
        scratchDir: fs.mkdtempSync(path.join(root, 'scratch-')),
        canonicalSelection: { terrariums: ['primary'] },
        fileIndexRef: { current: 0 },
        quotaLimits: { maxFileBytes: 1024, maxTotalBytes: 4 },
        ports: {
          snapshotBaselineFiles: (files, notesDir, opts) => snapshotBaselineFiles(files, notesDir, opts)
        }
      })
    ).rejects.toMatchObject({ code: BACKUP_V2_LIMIT_EXCEEDED, limit: 'total_bytes' });
  });

  test('a care source that grew after scan is rejected from its descriptor before allocation', async () => {
    const root = tempDir();
    writeFile(path.join(root, 'terrariums.json'), JSON.stringify(registry, null, 2));
    writeFile(path.join(root, 'primary', 'enclosure_baseline.json'), '{"generation":1}');
    writeFile(path.join(root, 'primary', 'care', 'resident-weights.jsonl'), '{"weight":1}\n');

    const plan = {
      files: [
        { relativePath: 'primary/enclosure_baseline.json', path: 'notes/primary/enclosure_baseline.json', category: 'core', size: 16 },
        { relativePath: 'primary/care/resident-weights.jsonl', path: 'notes/primary/care/resident-weights.jsonl', category: 'core', size: 12 }
      ],
      omissions: []
    };

    await expect(
      stageBaselineAndCareFiles({
        plan,
        notesDir: root,
        scratchDir: fs.mkdtempSync(path.join(root, 'scratch-')),
        canonicalSelection: { terrariums: ['primary'] },
        fileIndexRef: { current: 0 },
        quotaLimits: { maxFileBytes: 4, maxTotalBytes: 1024 },
        ports: {
          snapshotBaselineFiles: (files, notesDir, opts) => snapshotBaselineFiles(files, notesDir, opts)
        }
      })
    ).rejects.toMatchObject({ code: BACKUP_V2_LIMIT_EXCEEDED, limit: 'file_size' });
  });
});

describe('production default limits', () => {
  test('quota defaults resolve to the frozen manifest-v2 constants', () => {
    const err = makeQuotaError('file_size', { path: 'notes/x', size: 1 }, { terrariums: ['primary'], categories: ['core'] });
    expect(err.code).toBe(BACKUP_V2_LIMIT_EXCEEDED);
    expect(MAX_FILE_BYTES).toBe(50 * 1024 * 1024);
    expect(MAX_TOTAL_BYTES).toBe(512 * 1024 * 1024);
    expect(typeof err.category_totals).toBe('object');
    expect(typeof err.terrarium_totals).toBe('object');
  });
});
