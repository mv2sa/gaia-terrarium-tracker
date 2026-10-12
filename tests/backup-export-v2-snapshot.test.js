'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  snapshotObservationLogToFile,
  openAndVerifyObservationDescriptor,
  BACKUP_EXPORT_SOURCE_UNSAFE_CODE,
  OBSERVATION_SOURCE_CHANGED_CODE
} = require('../lib/backup-observation-snapshot');

const testRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'backup-export-v2-snapshot-'));

function freshDir(name) {
  const dir = path.join(testRoot, name);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

afterAll(() => {
  fs.rmSync(testRoot, { recursive: true, force: true });
});

const CONFIRMED_ROW = JSON.stringify({ image: '/frames/c1.jpg', resident_sighted: true, resident_confirmed: true });
const CANDIDATE_ROW = JSON.stringify({ image: '/frames/p1.jpg', resident_sighted: true });
const MALFORMED_ROW = '{"image":"/frames/m1.jpg",broken';

describe('backup-observation-snapshot pure helper', () => {
  test('handles completely empty source file (S === 0) cleanly without end=-1 error', async () => {
    const dir = freshDir('empty-file');
    const notesDir = path.join(dir, 'notes');
    const obsDir = path.join(notesDir, 'primary', 'observations');
    fs.mkdirSync(obsDir, { recursive: true });
    const filePath = path.join(obsDir, '2026-07-01-observations.jsonl');
    fs.writeFileSync(filePath, Buffer.alloc(0));

    const scratchPath = path.join(dir, 'scratch.part');
    const result = await snapshotObservationLogToFile({ filePath, notesDir, scratchPath });

    expect(result.empty).toBe(true);
    expect(result.size).toBe(0);
    expect(result.source_size).toBe(0);
    expect(result.sha256).toBeNull();
    expect(result.candidate_filter).toEqual({
      dropped_rows: 0,
      unclassified: { oversize: 0, invalid_utf8: 0, unparseable: 0 }
    });
    expect(fs.existsSync(scratchPath)).toBe(false);
  });

  test('filters candidate rows while preserving confirmed rows and recording candidate_filter stats', async () => {
    const dir = freshDir('filter-candidates');
    const notesDir = path.join(dir, 'notes');
    const obsDir = path.join(notesDir, 'primary', 'observations');
    fs.mkdirSync(obsDir, { recursive: true });
    const filePath = path.join(obsDir, '2026-07-02-observations.jsonl');

    const content = `${CONFIRMED_ROW}\n${CANDIDATE_ROW}\n${MALFORMED_ROW}\n`;
    fs.writeFileSync(filePath, Buffer.from(content, 'utf8'));

    const scratchPath = path.join(dir, 'scratch.part');
    const result = await snapshotObservationLogToFile({ filePath, notesDir, scratchPath });

    expect(result.empty).toBe(false);
    expect(result.source_size).toBe(Buffer.byteLength(content, 'utf8'));
    expect(result.candidate_filter.dropped_rows).toBe(1);
    expect(result.candidate_filter.unclassified.unparseable).toBe(1);

    const stagedContent = fs.readFileSync(scratchPath, 'utf8');
    expect(stagedContent).toBe(`${CONFIRMED_ROW}\n${MALFORMED_ROW}\n`);
    expect(result.size).toBe(Buffer.byteLength(stagedContent, 'utf8'));
  });

  test('ignores appends made to the file after lock release because stream is bounded to initial size S', async () => {
    const dir = freshDir('append-race');
    const notesDir = path.join(dir, 'notes');
    const obsDir = path.join(notesDir, 'primary', 'observations');
    fs.mkdirSync(obsDir, { recursive: true });
    const filePath = path.join(obsDir, '2026-07-03-observations.jsonl');

    const initialContent = `${CONFIRMED_ROW}\n`;
    fs.writeFileSync(filePath, Buffer.from(initialContent, 'utf8'));

    const scratchPath = path.join(dir, 'scratch.part');

    // Custom lock wrapper that appends 100 candidate rows after releasing lock
    const customLock = async (d, f, fn) => {
      const res = await fn();
      // Emulate concurrent writer appending to file right after lock is released
      const appended = `${CANDIDATE_ROW}\n`.repeat(10);
      fs.appendFileSync(filePath, Buffer.from(appended, 'utf8'));
      return res;
    };

    const result = await snapshotObservationLogToFile({ filePath, notesDir, scratchPath, withLock: customLock });

    expect(result.empty).toBe(false);
    expect(result.source_size).toBe(Buffer.byteLength(initialContent, 'utf8'));
    const stagedContent = fs.readFileSync(scratchPath, 'utf8');
    expect(stagedContent).toBe(`${CONFIRMED_ROW}\n`);
  });

  test('reads cleanly from open fd even if file is renamed concurrently after lock release', async () => {
    const dir = freshDir('rename-race');
    const notesDir = path.join(dir, 'notes');
    const obsDir = path.join(notesDir, 'primary', 'observations');
    fs.mkdirSync(obsDir, { recursive: true });
    const filePath = path.join(obsDir, '2026-07-04-observations.jsonl');

    const content = `${CONFIRMED_ROW}\n`;
    fs.writeFileSync(filePath, Buffer.from(content, 'utf8'));

    const scratchPath = path.join(dir, 'scratch.part');

    const customLock = async (d, f, fn) => {
      const res = await fn();
      const renamedPath = path.join(obsDir, '2026-07-04-observations.jsonl.renamed');
      fs.renameSync(filePath, renamedPath);
      return res;
    };

    const result = await snapshotObservationLogToFile({ filePath, notesDir, scratchPath, withLock: customLock });
    expect(result.empty).toBe(false);
    expect(fs.readFileSync(scratchPath, 'utf8')).toBe(`${CONFIRMED_ROW}\n`);
  });

  test('fails with OBSERVATION_SOURCE_CHANGED if file is shrunk in-place during read', async () => {
    const dir = freshDir('shrink-race');
    const notesDir = path.join(dir, 'notes');
    const obsDir = path.join(notesDir, 'primary', 'observations');
    fs.mkdirSync(obsDir, { recursive: true });
    const filePath = path.join(obsDir, '2026-07-05-observations.jsonl');

    // Create a 10 KB file
    const initialContent = `${CONFIRMED_ROW}\n`.repeat(50);
    fs.writeFileSync(filePath, Buffer.from(initialContent, 'utf8'));

    const scratchPath = path.join(dir, 'scratch.part');

    const customLock = async (d, f, fn) => {
      const res = await fn();
      // Shrink file in-place immediately after lock release
      fs.truncateSync(filePath, 10);
      return res;
    };

    await expect(
      snapshotObservationLogToFile({ filePath, notesDir, scratchPath, withLock: customLock })
    ).rejects.toThrow(expect.objectContaining({ code: OBSERVATION_SOURCE_CHANGED_CODE }));

    expect(fs.existsSync(scratchPath)).toBe(false);
  });

  test('rejects non-regular files and paths outside notesDir with BACKUP_EXPORT_SOURCE_UNSAFE', async () => {
    const dir = freshDir('unsafe-sources');
    const notesDir = path.join(dir, 'notes');
    const obsDir = path.join(notesDir, 'primary', 'observations');
    fs.mkdirSync(obsDir, { recursive: true });

    // 1. Directory instead of regular file
    const subDir = path.join(obsDir, '2026-07-06-observations.jsonl');
    fs.mkdirSync(subDir);
    await expect(
      openAndVerifyObservationDescriptor(subDir, notesDir)
    ).rejects.toThrow(expect.objectContaining({ code: BACKUP_EXPORT_SOURCE_UNSAFE_CODE }));

    // 2. Symlink pointing outside notesDir
    const outsideFile = path.join(dir, 'outside.jsonl');
    fs.writeFileSync(outsideFile, 'data\n');
    const symlinkPath = path.join(obsDir, '2026-07-07-observations.jsonl');
    try {
      fs.symlinkSync(outsideFile, symlinkPath);
      await expect(
        openAndVerifyObservationDescriptor(symlinkPath, notesDir)
      ).rejects.toThrow(expect.objectContaining({ code: BACKUP_EXPORT_SOURCE_UNSAFE_CODE }));
    } catch (e) {
      if (e.code !== 'EPERM') throw e;
    }

    // 3. File outside notesDir directly
    const fdOutside = fs.openSync(outsideFile, 'r');
    try {
      const { assertDescriptorInsideNotesDir } = require('../lib/backup-observation-snapshot');
      expect(() => assertDescriptorInsideNotesDir(fdOutside, notesDir)).toThrow(
        expect.objectContaining({ code: BACKUP_EXPORT_SOURCE_UNSAFE_CODE })
      );
    } finally {
      fs.closeSync(fdOutside);
    }
  });

  test('snapshotObservationLogToFile works with default arguments', async () => {
    const dir = freshDir('default-args');
    const notesDir = path.join(dir, 'notes');
    const obsDir = path.join(notesDir, 'primary', 'observations');
    fs.mkdirSync(obsDir, { recursive: true });
    const filePath = path.join(obsDir, '2026-07-09-observations.jsonl');
    fs.writeFileSync(filePath, Buffer.from(`${CONFIRMED_ROW}\n`, 'utf8'));

    const scratchPath = path.join(dir, 'default.part');
    // Call without passing withLock or fsImpl to exercise default arguments
    const result = await snapshotObservationLogToFile({ filePath, notesDir, scratchPath });
    expect(result.empty).toBe(false);
    expect(fs.readFileSync(scratchPath, 'utf8')).toBe(`${CONFIRMED_ROW}\n`);
  });

  test('streamObservationToScratch works with default fsImpl argument', async () => {
    const dir = freshDir('stream-default-fs');
    const notesDir = path.join(dir, 'notes');
    const obsDir = path.join(notesDir, 'primary', 'observations');
    fs.mkdirSync(obsDir, { recursive: true });
    const filePath = path.join(obsDir, '2026-07-11-observations.jsonl');
    fs.writeFileSync(filePath, Buffer.from(`${CONFIRMED_ROW}\n`, 'utf8'));

    const { streamObservationToScratch } = require('../lib/backup-observation-snapshot');
    const rawStream = fs.createReadStream(filePath);
    const scratchPath = path.join(dir, 'out.part');
    const result = await streamObservationToScratch({
      rawStream,
      initialSize: Buffer.byteLength(`${CONFIRMED_ROW}\n`, 'utf8'),
      scratchPath
    });
    expect(result.empty).toBe(false);
    expect(fs.readFileSync(scratchPath, 'utf8')).toBe(`${CONFIRMED_ROW}\n`);
  });

  test('ignores duplicate failure triggers when stream is already settled', async () => {
    const dir = freshDir('double-fail');
    const filePath = path.join(dir, 'sample.jsonl');
    fs.writeFileSync(filePath, `${CONFIRMED_ROW}\n`);
    const scratchPath = path.join(dir, 'double-fail.part');

    const fakeRawStream = fs.createReadStream(filePath);
    const { streamObservationToScratch } = require('../lib/backup-observation-snapshot');
    const promise = streamObservationToScratch({
      rawStream: fakeRawStream,
      initialSize: Buffer.byteLength(`${CONFIRMED_ROW}\n`, 'utf8'),
      scratchPath
    });

    fakeRawStream.emit('error', new Error('first error'));
    fakeRawStream.emit('error', new Error('second error'));

    await expect(promise).rejects.toThrow('first error');
  });

  test('leaves pre-existing scratch file untouched when destination open fails with EEXIST', async () => {
    const dir = freshDir('eexist-case');
    const notesDir = path.join(dir, 'notes');
    const obsDir = path.join(notesDir, 'primary', 'observations');
    fs.mkdirSync(obsDir, { recursive: true });
    const filePath = path.join(obsDir, '2026-07-10-observations.jsonl');
    fs.writeFileSync(filePath, Buffer.from(`${CONFIRMED_ROW}\n`, 'utf8'));

    const scratchPath = path.join(dir, 'pre-existing.part');
    fs.writeFileSync(scratchPath, 'do not delete me');

    await expect(
      snapshotObservationLogToFile({ filePath, notesDir, scratchPath })
    ).rejects.toThrow(expect.objectContaining({ code: 'EEXIST' }));

    // Verify pre-existing scratch file was not deleted
    expect(fs.existsSync(scratchPath)).toBe(true);
    expect(fs.readFileSync(scratchPath, 'utf8')).toBe('do not delete me');
  });

  test('re-throws non-symlink errors from openSync', async () => {
    const dir = freshDir('nonexistent');
    const notesDir = path.join(dir, 'notes');
    const missingFile = path.join(notesDir, 'primary', 'observations', '2026-07-09-observations.jsonl');
    await expect(
      openAndVerifyObservationDescriptor(missingFile, notesDir)
    ).rejects.toThrow(expect.objectContaining({ code: 'ENOENT' }));
  });

  test('unlinks scratch file when all rows are filtered out as candidates (empty output)', async () => {
    const dir = freshDir('all-candidates');
    const notesDir = path.join(dir, 'notes');
    const obsDir = path.join(notesDir, 'primary', 'observations');
    fs.mkdirSync(obsDir, { recursive: true });
    const filePath = path.join(obsDir, '2026-07-10-observations.jsonl');
    fs.writeFileSync(filePath, Buffer.from(`${CANDIDATE_ROW}\n${CANDIDATE_ROW}\n`, 'utf8'));

    const scratchPath = path.join(dir, 'empty-result.part');
    const result = await snapshotObservationLogToFile({ filePath, notesDir, scratchPath });
    expect(result.empty).toBe(true);
    expect(result.size).toBe(0);
    expect(result.candidate_filter.dropped_rows).toBe(2);
    expect(fs.existsSync(scratchPath)).toBe(false);
  });

  test('cleans up partial scratch file on stream error', async () => {
    const dir = freshDir('stream-error');
    const notesDir = path.join(dir, 'notes');
    const obsDir = path.join(notesDir, 'primary', 'observations');
    fs.mkdirSync(obsDir, { recursive: true });
    const filePath = path.join(obsDir, '2026-07-08-observations.jsonl');
    fs.writeFileSync(filePath, Buffer.from(`${CONFIRMED_ROW}\n`, 'utf8'));

    // 1. Synchronous createWriteStream error
    const { streamObservationToScratch } = require('../lib/backup-observation-snapshot');
    const dummyStream = fs.createReadStream(filePath);
    await expect(
      streamObservationToScratch({
        rawStream: dummyStream,
        initialSize: 10,
        scratchPath: path.join(dir, 'scratch.part'),
        fsImpl: {
          ...fs,
          createWriteStream: () => { throw new Error('synchronous createWriteStream error'); }
        }
      })
    ).rejects.toThrow('synchronous createWriteStream error');

    // 2. Stream error after file open (opened === true)
    const scratchPath = path.join(dir, 'opened-error.part');
    const customLock = async (d, f, fn) => fn();
    const fakeFs = {
      ...fs,
      createReadStream: (...args) => {
        const stream = fs.createReadStream(...args);
        process.nextTick(() => stream.emit('error', new Error('async read error')));
        return stream;
      }
    };
    await expect(
      snapshotObservationLogToFile({ filePath, notesDir, scratchPath, withLock: customLock, fsImpl: fakeFs })
    ).rejects.toThrow('async read error');
    expect(fs.existsSync(scratchPath)).toBe(false);
  });
});
