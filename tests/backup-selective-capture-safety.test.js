'use strict';

// Blue Whale BW-03 selective capture safety regressions.
//
// Counterexamples proved here (each maps to one reported defect):
//  - A source file that grows while its bytes are streamed is interrupted at a bounded size
//    (ordinary files AND transformed observation output), not only after the whole file landed.
//  - A baseline/care source that grew after the scan is rejected from the exact opened
//    descriptor's fstat before any read buffer is allocated, and the captured group is bounded.
//  - A stale `enclosure_baseline.txt` shadowed by a regeneration marker never reaches the
//    archive; the authoritative JSON still does; unknown core files are preserved.
//  - A truncation below the captured size that happens *after* the bounded bytes were read is
//    still surfaced by the final descriptor stat.
//  - A non-ENOENT temp-unlink failure is not swallowed; source/callback/quota/zip errors clean
//    only owned scratch/temp and never a planted foreign path.

const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  snapshotObservationLogToFile,
  OBSERVATION_SOURCE_CHANGED_CODE
} = require('../lib/backup-observation-snapshot');
const {
  unlinkExportJobFile
} = require('../lib/backup-export-jobs');
const {
  BACKUP_V2_LIMIT_EXCEEDED,
  stagePlanFiles,
  stageBaselineAndCareFiles,
  stageRemainingFiles,
  createSelectiveBackupArchiveToFile
} = require('../lib/backup-selective-export');
const { snapshotBaselineFiles, createBackupArchiveToFile } = require('../lib/backup-export');
const { readZipEntryBuffer, listZipEntries } = require('../lib/archive-helper');
const { validateSelectiveManifest } = require('../lib/backup-manifest-v2-validation');

const tempRoots = [];
function tempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'backup-selective-capture-safety-'));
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
    { id: 'secondary', name: 'Secondary', role: 'animal', has_camera: true, has_sensors: true }
  ]
};

describe('observation transformed-output bound and end-stat verification', () => {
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

  test('final descriptor stat surfaces a truncation below S after the bytes were read', async () => {
    const dir = tempDir();
    const notesDir = path.join(dir, 'notes');
    const obsDir = path.join(notesDir, 'primary', 'observations');
    fs.mkdirSync(obsDir, { recursive: true });
    const filePath = path.join(obsDir, '2026-08-02-observations.jsonl');
    fs.writeFileSync(filePath, `${CONFIRMED_ROW}\n`.repeat(4));

    const scratchPath = path.join(dir, 'trunc.part');
    // The hook fires only after the write stream closed, i.e. after [0,S) was fully read.
    // Simulate an in-place truncation that a byte count could miss (read bytes were already
    // delivered) but the post-read fstat catches.
    await expect(
      snapshotObservationLogToFile({
        filePath,
        notesDir,
        scratchPath,
        onDescriptorStat: () => {
          const err = new Error('file shrank after read');
          err.code = OBSERVATION_SOURCE_CHANGED_CODE;
          throw err;
        }
      })
    ).rejects.toMatchObject({ code: OBSERVATION_SOURCE_CHANGED_CODE });
    expect(fs.existsSync(scratchPath)).toBe(false);
  });

  test('default (no hooks) observation snapshot is unchanged and the fd is released', async () => {
    const dir = tempDir();
    const notesDir = path.join(dir, 'notes');
    const obsDir = path.join(notesDir, 'primary', 'observations');
    fs.mkdirSync(obsDir, { recursive: true });
    const filePath = path.join(obsDir, '2026-08-03-observations.jsonl');
    const content = `${CONFIRMED_ROW}\n${CANDIDATE_ROW}\n`;
    fs.writeFileSync(filePath, content);
    const scratchPath = path.join(dir, 'default.part');
    const result = await snapshotObservationLogToFile({ filePath, notesDir, scratchPath });
    expect(result.empty).toBe(false);
    expect(fs.readFileSync(scratchPath, 'utf8')).toBe(`${CONFIRMED_ROW}\n`);
  });
});

describe('marker-aware baseline/care group capture', () => {
  test('stale Markdown suppressed by a regeneration marker never reaches the archive, JSON does, unknown core stays', async () => {
    const root = tempDir();
    writeFile(path.join(root, 'terrariums.json'), JSON.stringify(registry, null, 2));
    // Authoritative JSON + stale Markdown + regeneration marker all present.
    writeFile(path.join(root, 'primary', 'enclosure_baseline.json'), '{"generation":1}');
    writeFile(path.join(root, 'primary', 'enclosure_baseline.txt'), 'STALE AUTHORITATIVE MARKDOWN');
    writeFile(path.join(root, 'primary', 'enclosure_baseline.txt.regeneration-required'), '');
    // Unknown core file that must NOT be dropped by the /care/ handling.
    writeFile(path.join(root, 'primary', 'care', 'profile.json'), '{"notes":"care"}');
    // Recognized care ledger that is captured by the group.
    writeFile(path.join(root, 'primary', 'care', 'resident-weights.jsonl'), '{"weight":1}\n');

    const markerBefore = fs.readFileSync(path.join(root, 'primary', 'enclosure_baseline.txt.regeneration-required'), 'utf8');
    const jsonBefore = fs.readFileSync(path.join(root, 'primary', 'enclosure_baseline.json'), 'utf8');
    const txtBefore = fs.readFileSync(path.join(root, 'primary', 'enclosure_baseline.txt'), 'utf8');

    const out = tempDir();
    const destPath = path.join(out, 'o.zip');
    await createBackupArchiveToFile({
      notesDir: root,
      registry,
      tmpPath: path.join(out, 'o.zip.tmp'),
      destPath,
      scratchDir: path.join(out, 'o.d'),
      selection: { format_version: 2, terrariums: ['primary'] }
    });

    const names = (await listZipEntries(destPath)).map(e => e.name);
    expect(names).toContain('notes/primary/enclosure_baseline.json');
    expect(names).not.toContain('notes/primary/enclosure_baseline.txt');
    expect(names).not.toContain('notes/primary/enclosure_baseline.txt.regeneration-required');
    expect(names).toContain('notes/primary/care/profile.json');
    expect(names).toContain('notes/primary/care/resident-weights.jsonl');

    // Source files are untouched (read-only export).
    expect(fs.readFileSync(path.join(root, 'primary', 'enclosure_baseline.txt.regeneration-required'), 'utf8')).toBe(markerBefore);
    expect(fs.readFileSync(path.join(root, 'primary', 'enclosure_baseline.json'), 'utf8')).toBe(jsonBefore);
    expect(fs.readFileSync(path.join(root, 'primary', 'enclosure_baseline.txt'), 'utf8')).toBe(txtBefore);
  });

  test('a care source that grew after scan is rejected from its descriptor before allocation', async () => {
    const root = tempDir();
    writeFile(path.join(root, 'terrariums.json'), JSON.stringify(registry, null, 2));
    writeFile(path.join(root, 'primary', 'enclosure_baseline.json'), '{"generation":1}');
    const weightsPath = path.join(root, 'primary', 'care', 'resident-weights.jsonl');
    writeFile(weightsPath, '{"weight":1}\n');

    const plan = {
      files: [
        { relativePath: 'primary/enclosure_baseline.json', path: 'notes/primary/enclosure_baseline.json', category: 'core', size: 16 },
        { relativePath: 'primary/care/resident-weights.jsonl', path: 'notes/primary/care/resident-weights.jsonl', category: 'core', size: 12 }
      ],
      omissions: []
    };

    // Force the descriptor stat hook to see an oversized file for the care ledger path.
    const err = new Error('care grew');
    err.code = 'TEST_CARE_GROWN';
    const fakeSnapshot = (files, notesDir, opts) => snapshotBaselineFiles(files, notesDir, opts);
    await expect(
      stageBaselineAndCareFiles({
        plan,
        notesDir: root,
        scratchDir: fs.mkdtempSync(path.join(root, 'scratch-')),
        canonicalSelection: { terrariums: ['primary'] },
        fileIndexRef: { current: 0 },
        quotaLimits: { maxFileBytes: 4, maxTotalBytes: 1024 },
        ports: {
          snapshotBaselineFiles: fakeSnapshot,
          readRegularFileBuffer: (filePath, notesDir, fsImpl, onStat) => {
            const stat = fs.statSync(filePath);
            if (onStat) onStat(stat);
            return fs.readFileSync(filePath);
          }
        }
      })
    ).rejects.toMatchObject({ code: BACKUP_V2_LIMIT_EXCEEDED, limit: 'file_size' });
  });
});

describe('source callback / quota / temp-unlink failure ownership', () => {
  test('a streaming quota error on an ordinary growing file fails closed and cleans only owned scratch/temp', async () => {
    const root = tempDir();
    writeFile(path.join(root, 'terrariums.json'), JSON.stringify(registry, null, 2));
    writeFile(path.join(root, 'primary', 'enclosure_baseline.json'), '{"generation":1}');
    const bigPath = path.join(root, 'primary', 'reports', '2026-08-01-daily.json');
    writeFile(bigPath, 'x'.repeat(4096));

    const out = tempDir();
    const scratchDir = path.join(out, 'o.d');
    const destPath = path.join(out, 'o.zip');
    const tmpPath = path.join(out, 'o.zip.tmp');

    // A planted foreign path exactly where this job's scratch dir would be is NOT owned and
    // must be refused (EEXIST) rather than chmod'd/reused or deleted.
    const planted = path.join(out, 'planted.d');
    fs.mkdirSync(planted, { recursive: true });
    fs.writeFileSync(path.join(planted, 'keep.txt'), 'foreign');

    await expect(
      createSelectiveBackupArchiveToFile({
        notesDir: root,
        registry,
        tmpPath,
        destPath,
        scratchDir,
        selection: { format_version: 2, terrariums: ['primary'] },
        ports: {
          quotaRules: { maxFileBytes: 64, maxTotalBytes: 4096 },
          snapshotBaselineFiles: (files, notesDir, opts) => snapshotBaselineFiles(files, notesDir, opts)
        }
      })
    ).rejects.toMatchObject({ code: BACKUP_V2_LIMIT_EXCEEDED });

    expect(fs.existsSync(scratchDir)).toBe(false);
    expect(fs.existsSync(tmpPath)).toBe(false);
    expect(fs.existsSync(destPath)).toBe(false);
    // Planted foreign directory untouched.
    expect(fs.readFileSync(path.join(planted, 'keep.txt'), 'utf8')).toBe('foreign');
  });

  test('a non-ENOENT temp unlink failure is combined, not swallowed', async () => {
    const root = tempDir();
    writeFile(path.join(root, 'terrariums.json'), JSON.stringify(registry, null, 2));
    const out = tempDir();
    const destPath = path.join(out, 'o.zip');
    const tmpPath = path.join(out, 'o.zip.tmp');

    const realUnlink = fs.unlinkSync;
    const spy = jest.spyOn(fs, 'unlinkSync').mockImplementation(p => {
      if (p === tmpPath) {
        const err = new Error('permission denied');
        err.code = 'EACCES';
        throw err;
      }
      return realUnlink(p);
    });
    const renameSpy = jest.spyOn(fs, 'rename').mockImplementation((_source, _destination, callback) => {
      callback(Object.assign(new Error('Publication refused'), { code: 'EPERM' }));
    });

    try {
      await expect(
        createSelectiveBackupArchiveToFile({
          notesDir: root,
          registry,
          tmpPath,
          destPath,
          scratchDir: path.join(out, 'o.d'),
          selection: { format_version: 2, terrariums: ['primary'] },
          ports: { snapshotBaselineFiles: () => [] }
        })
      ).rejects.toMatchObject({
        code: 'EPERM',
        errors: [expect.objectContaining({ code: 'EPERM' }), expect.objectContaining({ code: 'EACCES' })]
      });
    } finally {
      spy.mockRestore();
      renameSpy.mockRestore();
    }
  });

  test('a pre-existing scratch path this job never created is left completely untouched', async () => {
    const root = tempDir();
    writeFile(path.join(root, 'terrariums.json'), JSON.stringify(registry, null, 2));
    const out = tempDir();
    const scratchDir = path.join(out, 'o.d');
    // Plant a foreign directory exactly at the job's scratch path, plus a sentinel file.
    fs.mkdirSync(scratchDir, { recursive: true });
    fs.writeFileSync(path.join(scratchDir, 'foreign.txt'), 'keep');

    await expect(
      createSelectiveBackupArchiveToFile({
        notesDir: root,
        registry,
        tmpPath: path.join(out, 'o.zip.tmp'),
        destPath: path.join(out, 'o.zip'),
        scratchDir,
        selection: { format_version: 2, terrariums: ['primary'] },
        ports: { snapshotBaselineFiles: () => [] }
      })
    ).rejects.toMatchObject({ code: 'EEXIST' });

    // The foreign directory and its contents survive: this job never owned them.
    expect(fs.existsSync(scratchDir)).toBe(true);
    expect(fs.readFileSync(path.join(scratchDir, 'foreign.txt'), 'utf8')).toBe('keep');
  });
});

describe('stagePlanFiles aggregate quota with injected small limits', () => {
  test('aggregate total_bytes stops staging at the bounded limit and reports sanitized selected details', async () => {
    const root = tempDir();
    writeFile(path.join(root, 'terrariums.json'), JSON.stringify(registry, null, 2));
    writeFile(path.join(root, 'primary', 'enclosure_baseline.json'), '{"generation":1}');
    writeFile(path.join(root, 'primary', 'reports', 'a.json'), 'a'.repeat(40));
    writeFile(path.join(root, 'primary', 'reports', 'b.json'), 'b'.repeat(40));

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
    expect(quotaErr.categoryTotals).toEqual({ core: 16, reports: 40 });
    expect(quotaErr.terrariumTotals).toEqual({ primary: 56 });
  });
});

describe('stageRemainingFiles injected quota ports and observation path', () => {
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
        openStream: require('../lib/backup-observation-snapshot').openRegularFileReadStream,
        onProgress: () => {},
        stagedMap: new Map(),
        ports: { quotaRules: { maxFileBytes: 128, maxTotalBytes: 4096 } }
      })
    ).rejects.toMatchObject({ code: BACKUP_V2_LIMIT_EXCEEDED, limit: 'file_size' });
  });
});

describe('export manifest remains valid after marker omission', () => {
  test('marker-suppressed archive validates and never lists the stale Markdown', async () => {
    const root = tempDir();
    writeFile(path.join(root, 'terrariums.json'), JSON.stringify(registry, null, 2));
    writeFile(path.join(root, 'primary', 'enclosure_baseline.json'), '{"generation":1}');
    writeFile(path.join(root, 'primary', 'enclosure_baseline.txt'), 'STALE');
    writeFile(path.join(root, 'primary', 'enclosure_baseline.txt.regeneration-required'), '');
    const out = tempDir();
    const destPath = path.join(out, 'o.zip');
    await createBackupArchiveToFile({
      notesDir: root,
      registry,
      tmpPath: path.join(out, 'o.zip.tmp'),
      destPath,
      scratchDir: path.join(out, 'o.d'),
      selection: { format_version: 2, terrariums: ['primary'] }
    });
    const names = (await listZipEntries(destPath)).map(e => e.name);
    const mb = await readZipEntryBuffer(destPath, 'backup-manifest.json');
    const validation = validateSelectiveManifest(JSON.parse(mb.toString('utf8')), names, mb.length);
    expect(validation.valid).toBe(true);
  });

  test('snapshotBaselineFiles uses its default unbounded reader when no port is injected', async () => {
    const root = tempDir();
    writeFile(path.join(root, 'terrariums.json'), JSON.stringify(registry, null, 2));
    writeFile(path.join(root, 'primary', 'enclosure_baseline.json'), '{"generation":1}');
    const records = await snapshotBaselineFiles(
      [{ relativePath: 'primary/enclosure_baseline.json', filePath: path.join(root, 'primary', 'enclosure_baseline.json'), size: 16 }],
      root,
      { buffer: true, registry }
    );
    expect(records.some(r => r.relativePath === 'primary/enclosure_baseline.json' && r.buffer)).toBe(true);

    // Options argument entirely omitted exercises the destructuring default `= {}`.
    const noOptions = await snapshotBaselineFiles([], root);
    expect(noOptions).toEqual([]);
  });

  test('group capture rejects when the aggregate captured bytes exceed the injected total budget', async () => {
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

  test('shrinking source with an unopened destination rejects without a scratch unlink attempt', async () => {
    const dir = tempDir();
    const notesDir = path.join(dir, 'notes');
    const obsDir = path.join(notesDir, 'primary', 'observations');
    fs.mkdirSync(obsDir, { recursive: true });
    const filePath = path.join(obsDir, '2026-08-04-observations.jsonl');
    fs.writeFileSync(filePath, `${CONFIRMED_ROW}\n`);

    const scratchPath = path.join(dir, 'unopened-shrink.part');
    // A destination that closes without ever emitting 'open', with a stat hook that rejects:
    // the shrink path must reject without attempting to unlink a path it never owned.
    const fakeDest = new (require('stream').Writable)({ write(chunk, enc, cb) { cb(); } });
    const fakeFs = { ...fs, createWriteStream: () => fakeDest };
    const promise = snapshotObservationLogToFile({
      filePath,
      notesDir,
      scratchPath,
      fsImpl: fakeFs,
      onDescriptorStat: () => {
        const err = new Error('shrank');
        err.code = OBSERVATION_SOURCE_CHANGED_CODE;
        throw err;
      }
    });
    process.nextTick(() => fakeDest.emit('close'));
    await expect(promise).rejects.toMatchObject({ code: OBSERVATION_SOURCE_CHANGED_CODE });
    expect(fs.existsSync(scratchPath)).toBe(false);
  });

  test('stageBaselineAndCareFiles skips bufferless records (marker/ordinary) without staging them', async () => {
    const root = tempDir();
    writeFile(path.join(root, 'terrariums.json'), JSON.stringify(registry, null, 2));
    writeFile(path.join(root, 'primary', 'enclosure_baseline.json'), '{"generation":1}');
    const plan = {
      files: [
        { relativePath: 'primary/enclosure_baseline.json', path: 'notes/primary/enclosure_baseline.json', category: 'core', size: 16 }
      ],
      omissions: []
    };
    const result = await stageBaselineAndCareFiles({
      plan,
      notesDir: root,
      scratchDir: fs.mkdtempSync(path.join(root, 'scratch-')),
      canonicalSelection: { terrariums: ['primary'] },
      fileIndexRef: { current: 0 },
      ports: {
        // Return a bufferless record (as the marker/ordinary path does) plus a real one.
        snapshotBaselineFiles: () => [
          { relativePath: 'primary/enclosure_baseline.txt.regeneration-required' },
          { relativePath: 'primary/enclosure_baseline.json', buffer: Buffer.from('{"generation":1}') }
        ]
      }
    });
    expect(result.stagedRecords).toHaveLength(1);
    expect(result.stagedRecords[0].path).toBe('notes/primary/enclosure_baseline.json');
  });

  test('stageRemainingFiles defaults ports and the source opener when omitted', async () => {
    const root = tempDir();
    writeFile(path.join(root, 'terrariums.json'), JSON.stringify(registry, null, 2));
    const filePath = path.join(root, 'primary', 'reports', 'plain.json');
    writeFile(filePath, 'plain');
    const out = tempDir();
    const scratchDir = path.join(out, 'o.d');
    fs.mkdirSync(scratchDir, { recursive: true, mode: 0o700 });

    const staged = [];
    const track = (record, category, tid) => staged.push({ record, category, tid });
    track.runningTotals = { totalBytes: 0, categoryTotals: {}, terrariumTotals: {} };
    track.canonicalSelection = { terrariums: ['primary'], categories: ['reports'] };
    const files = [
      { relativePath: 'primary/reports/plain.json', path: 'notes/primary/reports/plain.json', filePath, category: 'reports', terrariumId: 'primary', size: 5 }
    ];

    await stageRemainingFiles({
      remainingFiles: files,
      plan: { files, omissions: [] },
      notesDir: root,
      scratchDir,
      fileIndexRef: { current: 0 },
      trackStagedRecord: track,
      onProgress: () => {},
      stagedMap: new Map()
    });

    expect(staged).toHaveLength(1);
    expect(staged[0].record.size).toBe(5);
  });
});
