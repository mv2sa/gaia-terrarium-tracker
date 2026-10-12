'use strict';

// Focused unit coverage for the Project Blue Whale BW-01 staging module's stream/write helpers:
// stageFileToScratch() (one-immutable-read-per-source-file staging, hashing while writing,
// never-delete-pre-existing-file ownership tracking, mode/permission hardening) and
// writeZipEntriesToFile() (atomic temp-then-rename archive writes, ENOSPC-vs-generic failure
// classification, combined primary+cleanup failure surfacing). Complements
// tests/backup-export-jobs-staging.test.js (path/filesystem helpers), the router-level tests
// (tests/routes-backup-demo.test.js), and the end-to-end job-lifecycle tests
// (tests/server/backup-restore-demo.test.js).

const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');
const {
  BackupExportDiskFullError,
  stageFileToScratch,
  writeZipEntriesToFile
} = require('../lib/backup-export-jobs');

const testRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'backup-export-jobs-streams-'));

function freshDir(name) {
  const dir = path.join(testRoot, name);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

// Waits (bounded by wall-clock time, not a fixed tick count) for the exclusive-create open behind
// a test's in-flight stageFileToScratch()/writeZipEntriesToFile() call to actually land on disk,
// so a "dual failure once ownership was established" test only forces its cleanup failure after
// real ownership is confirmed. A wall-clock bound (rather than a fixed setImmediate tick count) is
// used because the real async fs open can legitimately take longer than a handful of ticks under
// system load (e.g. many Jest workers running in parallel), and a tick-count-only bound was
// observed to occasionally time out and fail this assertion under that load.
async function waitForFileToExist(filePath, { timeoutMs = 2000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (!fs.existsSync(filePath) && Date.now() < deadline) {
    await new Promise(resolve => setImmediate(resolve));
  }
  return fs.existsSync(filePath);
}

afterAll(() => {
  fs.rmSync(testRoot, { recursive: true, force: true });
});

describe('stageFileToScratch', () => {
  test('streams a source readable into a brand-new 0600 scratch file, hashing as it writes', async () => {
    const dir = freshDir('stage-happy');
    const sourcePath = path.join(dir, 'source.txt');
    fs.writeFileSync(sourcePath, 'hello scratch world');
    const scratchPath = path.join(dir, '000001.part');

    const result = await stageFileToScratch({ source: fs.createReadStream(sourcePath), scratchPath });

    expect(result.size).toBe(Buffer.byteLength('hello scratch world'));
    expect(result.sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(fs.readFileSync(scratchPath, 'utf8')).toBe('hello scratch world');
    expect(fs.statSync(scratchPath).mode & 0o777).toBe(0o600);
  });

  test('rejects and cleans up the partial scratch file when the source readable errors', async () => {
    const dir = freshDir('stage-source-error');
    const scratchPath = path.join(dir, '000001.part');
    const source = new EventEmitter();
    source.pipe = jest.fn();
    const boom = new Error('source read failed');

    const promise = stageFileToScratch({ source, scratchPath });
    await new Promise(resolve => setImmediate(resolve));
    source.emit('error', boom);

    await expect(promise).rejects.toBe(boom);
    expect(fs.existsSync(scratchPath)).toBe(false);
  });

  test('destroys the source readable when the scratch writer errors', async () => {
    const dir = freshDir('stage-destination-error');
    const scratchPath = path.join(dir, '000001.part');
    const source = new EventEmitter();
    source.pipe = jest.fn();
    source.destroy = jest.fn();
    const destination = new EventEmitter();
    destination.destroy = jest.fn(() => destination.emit('close'));
    const createWriteStreamSpy = jest.spyOn(fs, 'createWriteStream').mockReturnValue(destination);

    try {
      const promise = stageFileToScratch({ source, scratchPath });
      const diskFull = Object.assign(new Error('no space left on device'), { code: 'ENOSPC' });
      destination.emit('error', diskFull);

      await expect(promise).rejects.toBeInstanceOf(BackupExportDiskFullError);
      expect(source.destroy).toHaveBeenCalledTimes(1);
      expect(destination.destroy).toHaveBeenCalledTimes(1);
    } finally {
      createWriteStreamSpy.mockRestore();
    }
  });

  test('rejects synchronously when fs.createWriteStream throws before any stream is wired up', async () => {
    const source = new EventEmitter();
    source.pipe = jest.fn();
    await expect(stageFileToScratch({ source, scratchPath: undefined })).rejects.toThrow();
  });

  test('rejects and does not hang when source.pipe(dest) throws synchronously', async () => {
    const dir = freshDir('stage-sync-pipe-throw');
    const scratchPath = path.join(dir, '000001.part');
    const boom = new Error('sync pipe boom');
    const source = { on: jest.fn(), pipe: jest.fn(() => { throw boom; }) };

    await expect(stageFileToScratch({ source, scratchPath })).rejects.toBe(boom);
    expect(fs.existsSync(scratchPath)).toBe(false);
  });

  test('never deletes a pre-existing directory at scratchPath when the exclusive-create open fails', async () => {
    const dir = freshDir('stage-preexisting-dir');
    const scratchPath = path.join(dir, 'already-a-directory.d');
    fs.mkdirSync(scratchPath);
    const source = new EventEmitter();
    source.pipe = jest.fn();

    // scratchPath already exists as a directory: the exclusive ('wx') open fails with EEXIST and
    // 'open' never fires, so this call never owned scratchPath -- cleanup must not run at all,
    // and the pre-existing directory is left completely untouched (no aggregate error, no
    // attempted unlink).
    let caught = null;
    try {
      await stageFileToScratch({ source, scratchPath });
    } catch (err) {
      caught = err;
    }
    expect(caught).not.toBeNull();
    expect(caught.code).toBe('EEXIST');
    expect(caught).not.toBeInstanceOf(AggregateError);
    expect(fs.existsSync(scratchPath)).toBe(true);
    expect(fs.statSync(scratchPath).isDirectory()).toBe(true);
  });

  test('never deletes a pre-existing regular file at scratchPath when the exclusive-create open fails', async () => {
    const dir = freshDir('stage-preexisting-file');
    const scratchPath = path.join(dir, 'already-a-file.part');
    fs.writeFileSync(scratchPath, 'do not touch me');
    const source = new EventEmitter();
    source.pipe = jest.fn();

    await expect(stageFileToScratch({ source, scratchPath })).rejects.toMatchObject({ code: 'EEXIST' });
    expect(fs.readFileSync(scratchPath, 'utf8')).toBe('do not touch me');
  });

  test('combines a later source failure with a cleanup failure once the scratch file was actually created (owned)', async () => {
    const dir = freshDir('stage-dual-failure-owned');
    const scratchPath = path.join(dir, '000001.part');
    const source = new EventEmitter();
    source.pipe = jest.fn();

    const promise = stageFileToScratch({ source, scratchPath });
    // Wait for the exclusive-create open to actually succeed (so this call genuinely owns
    // scratchPath) before forcing both a primary failure and a cleanup failure -- proving the
    // AggregateError path is only ever reached once real ownership was established.
    expect(await waitForFileToExist(scratchPath)).toBe(true);
    fs.chmodSync(dir, 0o500);
    try {
      const boom = new Error('source read failed after open');
      source.emit('error', boom);
      await expect(promise).rejects.toMatchObject({
        errors: [boom, expect.objectContaining({ code: 'EACCES' })]
      });
    } finally {
      fs.chmodSync(dir, 0o700);
    }
  });

  test('ignores a second failure and a late close event once already settled', async () => {
    const dir = freshDir('stage-double-settle');
    const scratchPath = path.join(dir, '000001.part');
    const source = new EventEmitter();
    source.pipe = jest.fn();

    const promise = stageFileToScratch({ source, scratchPath });
    const firstError = new Error('first failure');
    source.emit('error', firstError);
    // A second error after the first settles the promise must be a no-op (branch coverage for
    // fail()'s early return).
    source.emit('error', new Error('second failure, should be ignored'));

    await expect(promise).rejects.toBe(firstError);
    expect(fs.existsSync(scratchPath)).toBe(false);
  });
});

describe('writeZipEntriesToFile', () => {
  function realCreateZipStream(entries) {
    return require('../lib/archive-helper').createZipStream(entries);
  }

  test('streams entries to tmpPath then atomically renames to destPath, hashing as it writes', async () => {
    const dir = freshDir('write-happy');
    const tmpPath = path.join(dir, 'backup-export-happy.zip.tmp');
    const destPath = path.join(dir, 'backup-export-happy.zip');
    const entries = [{ name: 'backup-manifest.json', content: '{"ok":true}' }];

    const result = await writeZipEntriesToFile({ createZipStream: realCreateZipStream, entries, tmpPath, destPath });

    expect(result).toEqual({ size: expect.any(Number), sha256: expect.stringMatching(/^[a-f0-9]{64}$/) });
    expect(result.size).toBeGreaterThan(0);
    expect(fs.existsSync(destPath)).toBe(true);
    expect(fs.existsSync(tmpPath)).toBe(false);
  });

  test('rejects and never touches the filesystem when createZipStream throws synchronously', async () => {
    const dir = freshDir('write-sync-throw');
    const tmpPath = path.join(dir, 'backup-export-throw.zip.tmp');
    const destPath = path.join(dir, 'backup-export-throw.zip');
    const boom = new Error('bad entries');
    const throwing = () => { throw boom; };

    await expect(writeZipEntriesToFile({ createZipStream: throwing, entries: [], tmpPath, destPath })).rejects.toBe(boom);
    expect(fs.existsSync(tmpPath)).toBe(false);
  });

  test('classifies an archive-stream ENOSPC error as disk-full and cleans up the temp file', async () => {
    const dir = freshDir('write-archive-enospc');
    const tmpPath = path.join(dir, 'backup-export-enospc.zip.tmp');
    const destPath = path.join(dir, 'backup-export-enospc.zip');
    const { EventEmitter } = require('events');

    const fakeArchive = new EventEmitter();
    fakeArchive.pipe = jest.fn();
    const fakeCreateZipStream = () => fakeArchive;

    const promise = writeZipEntriesToFile({ createZipStream: fakeCreateZipStream, entries: [{ name: 'x' }], tmpPath, destPath });
    // Let fs.createWriteStream(tmpPath) actually open before the archive fails, matching how a
    // mid-write ENOSPC would arrive in production.
    await new Promise(resolve => setImmediate(resolve));
    const enospc = new Error('no space left on device');
    enospc.code = 'ENOSPC';
    fakeArchive.emit('error', enospc);

    await expect(promise).rejects.toBeInstanceOf(BackupExportDiskFullError);
    expect(fs.existsSync(tmpPath)).toBe(false);
    expect(fs.existsSync(destPath)).toBe(false);
  });

  test('propagates a non-ENOSPC output-stream error without disk-full classification', async () => {
    const dir = freshDir('write-output-error');
    const tmpPath = path.join(dir, 'backup-export-outerr.zip.tmp');
    const destPath = path.join(dir, 'backup-export-outerr.zip');
    const entries = [{ name: 'backup-manifest.json', content: '{"ok":true}' }];

    const createWriteStreamSpy = jest.spyOn(fs, 'createWriteStream').mockImplementation(() => {
      const { PassThrough } = require('stream');
      const fake = new PassThrough();
      process.nextTick(() => {
        const err = new Error('EIO: i/o error');
        err.code = 'EIO';
        fake.emit('error', err);
      });
      return fake;
    });

    try {
      await expect(
        writeZipEntriesToFile({ createZipStream: realCreateZipStream, entries, tmpPath, destPath })
      ).rejects.toMatchObject({ code: 'EIO' });
    } finally {
      createWriteStreamSpy.mockRestore();
    }
    expect(fs.existsSync(destPath)).toBe(false);
  });

  test('rejects when the final rename fails, without classifying it as disk-full', async () => {
    const dir = freshDir('write-rename-fail');
    const tmpPath = path.join(dir, 'backup-export-rename.zip.tmp');
    const destPath = path.join(dir, 'backup-export-rename.zip');
    const entries = [{ name: 'backup-manifest.json', content: '{"ok":true}' }];

    const renameSpy = jest.spyOn(fs, 'rename').mockImplementation((from, to, cb) => {
      const err = new Error('rename failed');
      err.code = 'EXDEV';
      cb(err);
    });

    try {
      await expect(
        writeZipEntriesToFile({ createZipStream: realCreateZipStream, entries, tmpPath, destPath })
      ).rejects.toMatchObject({ code: 'EXDEV' });
    } finally {
      renameSpy.mockRestore();
    }
    expect(fs.existsSync(destPath)).toBe(false);
  });

  test('ignores a second failure and a late close event once already settled', async () => {
    const dir = freshDir('write-double-settle');
    const tmpPath = path.join(dir, 'backup-export-double.zip.tmp');
    const destPath = path.join(dir, 'backup-export-double.zip');
    const { EventEmitter } = require('events');

    const fakeArchive = new EventEmitter();
    fakeArchive.pipe = jest.fn();
    const fakeOutput = new EventEmitter();
    // Cleanup now always waits for `output` to report 'close' before touching tmpPath (see
    // writeZipEntriesToFile's outputClosed handling), so the fake destination stream needs a
    // `destroy()` the way a real fs.WriteStream would have; the test drives 'close' itself below
    // to simulate destroy() eventually completing.
    fakeOutput.destroy = jest.fn();
    const createWriteStreamSpy = jest.spyOn(fs, 'createWriteStream').mockReturnValue(fakeOutput);

    try {
      const promise = writeZipEntriesToFile({
        createZipStream: () => fakeArchive,
        entries: [{ name: 'x' }],
        tmpPath,
        destPath
      });
      const firstError = new Error('first failure');
      fakeArchive.emit('error', firstError);
      // A second error after the first settles the promise must be a no-op (branch coverage for
      // fail()'s early return), as must a 'close' event that arrives after settling.
      fakeArchive.emit('error', new Error('second failure, should be ignored'));
      fakeOutput.emit('close');
      await expect(promise).rejects.toBe(firstError);
    } finally {
      createWriteStreamSpy.mockRestore();
    }
    expect(fs.existsSync(tmpPath)).toBe(false);
    expect(fs.existsSync(destPath)).toBe(false);
  });

  test('rejects immediately on a late error that arrives while the atomic rename is still in flight', async () => {
    // `output`'s 'close' handler kicks off fs.rename(tmpPath, destPath) asynchronously and only
    // settles once that callback fires. If some other error arrives in that narrow window (before
    // the rename callback runs), fail() must not re-destroy an already-closed `output` -- it must
    // clean up and reject immediately, and the eventual (now-irrelevant) rename callback must not
    // throw or double-settle the already-rejected promise.
    const dir = freshDir('write-close-race');
    const tmpPath = path.join(dir, 'backup-export-race.zip.tmp');
    const destPath = path.join(dir, 'backup-export-race.zip');
    const { EventEmitter } = require('events');

    const fakeArchive = new EventEmitter();
    fakeArchive.pipe = jest.fn();
    const fakeOutput = new EventEmitter();
    fakeOutput.destroy = jest.fn();
    const createWriteStreamSpy = jest.spyOn(fs, 'createWriteStream').mockReturnValue(fakeOutput);
    let renameCallback;
    const renameSpy = jest.spyOn(fs, 'rename').mockImplementation((from, to, cb) => {
      renameCallback = cb;
    });

    try {
      const promise = writeZipEntriesToFile({
        createZipStream: () => fakeArchive,
        entries: [{ name: 'x' }],
        tmpPath,
        destPath
      });
      fakeOutput.emit('close');
      expect(renameCallback).toBeInstanceOf(Function);
      const midRenameErr = new Error('archive error while rename is still in flight');
      fakeArchive.emit('error', midRenameErr);
      await expect(promise).rejects.toBe(midRenameErr);
      // fail() must not call output.destroy() again once output has already closed.
      expect(fakeOutput.destroy).not.toHaveBeenCalled();
      // The late rename callback firing afterward (success or failure) must be a harmless no-op.
      expect(() => renameCallback(null)).not.toThrow();
    } finally {
      createWriteStreamSpy.mockRestore();
      renameSpy.mockRestore();
    }
  });

  test('writes the ready archive with mode 0600 after the atomic rename', async () => {
    const dir = freshDir('write-mode');
    const tmpPath = path.join(dir, 'backup-export-mode.zip.tmp');
    const destPath = path.join(dir, 'backup-export-mode.zip');
    const entries = [{ name: 'backup-manifest.json', content: '{"ok":true}' }];

    await writeZipEntriesToFile({ createZipStream: realCreateZipStream, entries, tmpPath, destPath });

    expect(fs.statSync(destPath).mode & 0o777).toBe(0o600);
  });

  test('rejects synchronously when fs.createWriteStream(tmpPath) throws before any stream is wired up', async () => {
    const fakeArchive = new EventEmitter();
    fakeArchive.pipe = jest.fn();
    await expect(
      writeZipEntriesToFile({ createZipStream: () => fakeArchive, entries: [{ name: 'x' }], tmpPath: undefined, destPath: undefined })
    ).rejects.toThrow();
  });

  test('rejects and does not hang when archive.pipe(output) throws synchronously', async () => {
    const dir = freshDir('write-sync-pipe-throw');
    const tmpPath = path.join(dir, 'backup-export-syncpipe.zip.tmp');
    const destPath = path.join(dir, 'backup-export-syncpipe.zip');
    const boom = new Error('sync archive pipe boom');
    const fakeArchive = new EventEmitter();
    fakeArchive.pipe = jest.fn(() => { throw boom; });

    await expect(
      writeZipEntriesToFile({ createZipStream: () => fakeArchive, entries: [{ name: 'x' }], tmpPath, destPath })
    ).rejects.toBe(boom);
    expect(fs.existsSync(tmpPath)).toBe(false);
    expect(fs.existsSync(destPath)).toBe(false);
  });

  test('never deletes a pre-existing directory at tmpPath when the exclusive-create open fails', async () => {
    const dir = freshDir('write-preexisting-dir');
    const tmpPath = path.join(dir, 'already-a-directory.zip.tmp');
    const destPath = path.join(dir, 'already-a-directory.zip');
    fs.mkdirSync(tmpPath);
    const fakeArchive = new EventEmitter();
    fakeArchive.pipe = jest.fn();

    // tmpPath already exists as a directory: the exclusive ('wx') open fails with EEXIST and
    // 'open' never fires, so this call never owned tmpPath -- cleanup must not run at all, and
    // the pre-existing directory is left completely untouched (no aggregate error, no attempted
    // unlink).
    let caught = null;
    try {
      await writeZipEntriesToFile({ createZipStream: () => fakeArchive, entries: [{ name: 'x' }], tmpPath, destPath });
    } catch (err) {
      caught = err;
    }
    expect(caught).not.toBeNull();
    expect(caught.code).toBe('EEXIST');
    expect(caught).not.toBeInstanceOf(AggregateError);
    expect(fs.existsSync(tmpPath)).toBe(true);
    expect(fs.statSync(tmpPath).isDirectory()).toBe(true);
    expect(fs.existsSync(destPath)).toBe(false);
  });

  test('never deletes a pre-existing regular file at tmpPath when the exclusive-create open fails', async () => {
    const dir = freshDir('write-preexisting-file');
    const tmpPath = path.join(dir, 'already-a-file.zip.tmp');
    const destPath = path.join(dir, 'already-a-file.zip');
    fs.writeFileSync(tmpPath, 'do not touch me');
    const fakeArchive = new EventEmitter();
    fakeArchive.pipe = jest.fn();

    await expect(
      writeZipEntriesToFile({ createZipStream: () => fakeArchive, entries: [{ name: 'x' }], tmpPath, destPath })
    ).rejects.toMatchObject({ code: 'EEXIST' });
    expect(fs.readFileSync(tmpPath, 'utf8')).toBe('do not touch me');
  });

  test('combines a later archive failure with a cleanup failure once tmpPath was actually created (owned)', async () => {
    const dir = freshDir('write-dual-failure-owned');
    const tmpPath = path.join(dir, 'owned.zip.tmp');
    const destPath = path.join(dir, 'owned.zip');
    const fakeArchive = new EventEmitter();
    fakeArchive.pipe = jest.fn();

    const promise = writeZipEntriesToFile({ createZipStream: () => fakeArchive, entries: [{ name: 'x' }], tmpPath, destPath });
    // Wait for the real fs.createWriteStream(tmpPath) open to actually succeed (so this call
    // genuinely owns tmpPath) before locking the parent directory so the eventual cleanup unlink
    // fails -- proving the AggregateError path is only ever reached once real ownership was
    // established.
    expect(await waitForFileToExist(tmpPath)).toBe(true);
    fs.chmodSync(dir, 0o500);
    try {
      const boom = new Error('archive failed after tmp file was created');
      fakeArchive.emit('error', boom);
      await expect(promise).rejects.toMatchObject({
        errors: [boom, expect.objectContaining({ code: 'EACCES' })]
      });
    } finally {
      fs.chmodSync(dir, 0o700);
    }
  });
});
