'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { Readable, PassThrough } = require('stream');
const { readRegularFileBuffer, snapshotObservationLogToFile, streamObservationToScratch } = require('../lib/backup-observation-snapshot');
const { stageRegistryFile } = require('../lib/backup-selective-export');

describe('bounded descriptor lifetime regressions', () => {
  let root;
  let source;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'backup-descriptor-'));
    const dir = path.join(root, 'observations');
    fs.mkdirSync(dir);
    source = path.join(dir, '2026-01-01-observations.jsonl');
    fs.writeFileSync(source, '{"resident_sighted":false}\r\n\r\n');
  });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));
  const args = () => ({ filePath: source, notesDir: root, scratchPath: path.join(root, 'snapshot.part') });

  test('reads exactly captured bytes even if the stat observer returns nothing and appends later bytes', () => {
    const original = fs.readFileSync(source);
    const result = readRegularFileBuffer(source, root, fs, stat => {
      expect(stat.size).toBe(original.length);
      fs.appendFileSync(source, ' '.repeat(4096));
    });
    expect(result).toEqual(original);
    expect(fs.statSync(source).size).toBe(original.length + 4096);
  });

  test('rejects a short bounded read and releases its descriptor once', () => {
    const closeSync = jest.fn(fd => fs.closeSync(fd));
    expect(() => readRegularFileBuffer(source, root, { ...fs, closeSync }, () => fs.truncateSync(source, 0))).toThrow(expect.objectContaining({ code: 'OBSERVATION_SOURCE_CHANGED' }));
    expect(closeSync).toHaveBeenCalledTimes(1);
  });

  test('refuses an invalid descriptor size before allocating', () => {
    const io = { ...fs, fstatSync: () => ({ isFile: () => true, size: -1 }) };
    expect(() => readRegularFileBuffer(source, root, io, () => {})).toThrow(expect.objectContaining({ code: 'BACKUP_EXPORT_SOURCE_UNSAFE' }));
  });

  test('a bounded empty descriptor returns empty bytes without attempting a read', () => {
    fs.truncateSync(source, 0);
    const readSync = jest.fn((...values) => fs.readSync(...values));
    expect(readRegularFileBuffer(source, root, { ...fs, readSync }, () => {})).toEqual(Buffer.alloc(0));
    expect(readSync).not.toHaveBeenCalled();
  });

  test('rejects post-read truncation on the normal path without an enabling test hook', async () => {
    const io = {
      ...fs,
      createWriteStream(file, options) {
        const stream = fs.createWriteStream(file, options);
        stream.on('finish', () => fs.truncateSync(source, 0));
        return stream;
      }
    };
    await expect(snapshotObservationLogToFile({ ...args(), fsImpl: io })).rejects.toMatchObject({ code: 'OBSERVATION_SOURCE_CHANGED' });
    expect(fs.existsSync(args().scratchPath)).toBe(false);
  });

  test('releases the acquired descriptor if read-stream construction throws', async () => {
    const failure = new Error('Synthetic read construction failure');
    const closeSync = jest.fn(fd => fs.closeSync(fd));
    await expect(snapshotObservationLogToFile({ ...args(), fsImpl: { ...fs, closeSync, createReadStream() { throw failure; } } })).rejects.toBe(failure);
    expect(closeSync).toHaveBeenCalledTimes(1);
  });

  test('surfaces a descriptor-close failure after a successful pipeline', async () => {
    const failure = Object.assign(new Error('Synthetic descriptor close failure'), { code: 'EIO' });
    const io = { ...fs, closeSync(fd) { fs.closeSync(fd); throw failure; } };
    await expect(snapshotObservationLogToFile({ ...args(), fsImpl: io })).rejects.toBe(failure);
  });

  test('retains both a synchronous source binding failure and its descriptor-close failure', async () => {
    const primary = new Error('Synthetic stream binding failure');
    const cleanup = Object.assign(new Error('Synthetic close failure'), { code: 'EIO' });
    const raw = Readable.from([Buffer.from('data')]);
    raw.pipe = () => { throw primary; };
    const io = {
      ...fs,
      createReadStream: () => raw,
      createWriteStream: () => new PassThrough(),
      closeSync(fd) { fs.closeSync(fd); throw cleanup; }
    };
    await expect(snapshotObservationLogToFile({ ...args(), fsImpl: io })).rejects.toMatchObject({
      cause: primary, errors: [primary, cleanup], code: 'OBSERVATION_SNAPSHOT_FAILED'
    });
    raw.destroy();
  });

  test('a descriptor-verification failure is fail-closed and removes the owned scratch file', async () => {
    const failure = Object.assign(new Error('Synthetic end-stat failure'), { code: 'EIO' });
    const rawStream = Readable.from([Buffer.from('{}\n')]);
    await expect(streamObservationToScratch({
      rawStream, initialSize: 3, scratchPath: args().scratchPath,
      verifySourceEnd() { throw failure; }
    })).rejects.toBe(failure);
    expect(fs.existsSync(args().scratchPath)).toBe(false);
  });

  test('a standalone verifier may omit stat metadata without replacing the byte-count guard', async () => {
    const rawStream = Readable.from([Buffer.from('{}\n')]);
    const result = await streamObservationToScratch({
      rawStream, initialSize: 3, scratchPath: args().scratchPath,
      verifySourceEnd: () => undefined
    });
    expect(result.source_size).toBe(3);
  });

  test('a short standalone source fails even without an end-stat callback', async () => {
    await expect(streamObservationToScratch({
      rawStream: Readable.from([Buffer.from('{}\n')]), initialSize: 5,
      scratchPath: args().scratchPath
    })).rejects.toMatchObject({ code: 'OBSERVATION_SOURCE_CHANGED' });
    expect(fs.existsSync(args().scratchPath)).toBe(false);
  });

  test('a registry that grew after scanning retains its quota error and is rejected before buffer allocation', async () => {
    const filePath = path.join(root, 'terrariums.json');
    fs.writeFileSync(filePath, '{"terrariums":[{"id":"alpha","name":"Alpha"}]}');
    const scratchPath = path.join(root, 'registry.part');
    const read = jest.fn((...values) => fs.readSync(...values));
      await expect(stageRegistryFile({
        file: { path: 'notes/terrariums.json', filePath, size: 1 }, notesDir: root, scratchPath,
        canonicalSelection: { terrariums: ['alpha'], categories: ['core'] },
        plan: { terrariums: [{ id: 'alpha', name: 'Alpha', has_camera: true, has_sensors: true }] },
        quotaLimits: { maxFileBytes: 4, maxTotalBytes: 8 },
        ports: { readRegularFileBuffer(file, notes, io, observe) {
          return readRegularFileBuffer(file, notes, { ...io, readSync: read }, observe);
        } }
      })).rejects.toMatchObject({ code: 'BACKUP_V2_LIMIT_EXCEEDED', limit: 'file_size' });
      expect(read).not.toHaveBeenCalled();
      expect(fs.existsSync(scratchPath)).toBe(false);
  });

  test('a failed snapshot cannot asynchronously close the next snapshot reused descriptor', async () => {
    const original = fs.readFileSync(source);
    for (let index = 0; index < 6; index++) {
      const foreign = path.join(root, `foreign-${index}.part`);
      fs.writeFileSync(foreign, 'foreign file');
      await expect(snapshotObservationLogToFile({ ...args(), scratchPath: foreign })).rejects.toMatchObject({ code: 'EEXIST' });
      const scratchPath = path.join(root, `owned-${index}.part`);
      const result = await snapshotObservationLogToFile({ ...args(), scratchPath });
      expect(result.source_size).toBe(original.length);
      expect(fs.readFileSync(scratchPath)).toEqual(original);
      expect(fs.readFileSync(foreign, 'utf8')).toBe('foreign file');
    }
  });
});
