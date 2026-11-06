'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { createPreparedRestoreDataset } = require('../lib/restore-prepared-dataset');
const { createEncryptedFixture } = require('./helpers/blue-whale-c06b-fixture');
const { createRestoreApplyEngine } = require('../lib/restore-apply');
const { createRestoreJobOperations } = require('../lib/restore-job-operation');
const { writeFileAtomicFromStream, getAtomicStreamCleanup } = require('../lib/atomic-write');

const CHUNK_SIZE = 65536;

function makeTempDir(prefix = 'atomic-pub-test-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  return {
    dir,
    cleanup() {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch (_) {}
    }
  };
}

describe('PreparedReadStream and dataset store reader', () => {
  let scratch;

  beforeEach(() => {
    scratch = makeTempDir();
  });

  afterEach(() => {
    scratch.cleanup();
  });

  test('openReadStream reads chunks <= 64KiB, verifies sha256, and property is non-enumerable', async () => {
    const store = await createPreparedRestoreDataset({ scratchParent: scratch.dir });
    const content = crypto.randomBytes(150 * 1024); // 150 KiB (3 chunks)
    const expectedSha256 = crypto.createHash('sha256').update(content).digest('hex');

    const entry = await store.put('data/large.bin', content);
    expect(entry.name).toBe('data/large.bin');
    expect(entry.size).toBe(content.length);
    expect(entry.sha256).toBe(expectedSha256);

    // Verify openReadStream is non-enumerable
    const descriptor = Object.getOwnPropertyDescriptor(entry, 'openReadStream');
    expect(descriptor).toBeDefined();
    expect(descriptor.enumerable).toBe(false);
    expect(typeof descriptor.value).toBe('function');

    // Verify .buffer is non-enumerable getter
    const bufDescriptor = Object.getOwnPropertyDescriptor(entry, 'buffer');
    expect(bufDescriptor).toBeDefined();
    expect(bufDescriptor.enumerable).toBe(false);
    expect(typeof bufDescriptor.get).toBe('function');

    const stream = await entry.openReadStream();
    const chunks = [];
    for await (const chunk of stream) {
      expect(chunk.length).toBeLessThanOrEqual(CHUNK_SIZE);
      chunks.push(chunk);
    }
    const total = Buffer.concat(chunks);
    expect(total).toEqual(content);

    const closeOutcome = await store.close();
    expect(closeOutcome.cleanupComplete).toBe(true);
    expect(closeOutcome.quiescent).toBe(true);
  });

  test('openReadStream abort checks: pre-aborted call signal or store signal', async () => {
    const store = await createPreparedRestoreDataset({ scratchParent: scratch.dir });
    await store.put('data/file.bin', Buffer.from('hello world'));

    const ac = new AbortController();
    ac.abort();

    await expect(store.openReadStream('data/file.bin', { signal: ac.signal }))
      .rejects.toThrow('Restore dataset operation was cancelled.');

    await expect(store.openReadStream('data/file.bin', { signal: { aborted: 'not-a-bool' } }))
      .rejects.toThrow('Restore dataset I/O operation failed.');

    await store.close();
  });

  test('openReadStream with aborted store signal', async () => {
    const storeController = new AbortController();
    const store = await createPreparedRestoreDataset({ scratchParent: scratch.dir, signal: storeController.signal });
    await store.put('data/file.bin', Buffer.from('hello world'));
    storeController.abort();

    await expect(store.openReadStream('data/file.bin'))
      .rejects.toThrow('Restore dataset operation was cancelled.');
  });

  test('openReadStream on closed store or missing entry', async () => {
    const store = await createPreparedRestoreDataset({ scratchParent: scratch.dir });
    await store.put('data/file.bin', Buffer.from('hello world'));
    await store.close();

    await expect(store.openReadStream('data/file.bin'))
      .rejects.toThrow('Restore dataset I/O operation failed.');

    const store2 = await createPreparedRestoreDataset({ scratchParent: scratch.dir });
    await expect(store2.openReadStream('data/missing.bin'))
      .rejects.toThrow('Restore dataset I/O operation failed.');
    await store2.close();
  });

  test('replacement refuses active async read stream', async () => {
    const store = await createPreparedRestoreDataset({ scratchParent: scratch.dir });
    const content = Buffer.alloc(100 * 1024, 0x41);
    await store.put('data/file.bin', content);

    const stream = await store.openReadStream('data/file.bin');
    // Stream is active! Replacing it now must throw
    await expect(store.replace('data/file.bin', Buffer.from('replacement')))
      .rejects.toThrow('Restore dataset I/O operation failed.');

    // Consume the stream so it cleans up
    for await (const _chunk of stream) {}

    // Now replacement succeeds
    const replaced = await store.replace('data/file.bin', Buffer.from('replacement'));
    expect(replaced.buffer).toEqual(Buffer.from('replacement'));

    await store.close();
  });

  test('call signal abort while stream is reading destroys stream with RESTORE_CANCELLED', async () => {
    const store = await createPreparedRestoreDataset({ scratchParent: scratch.dir });
    const content = Buffer.alloc(200 * 1024, 0x42);
    await store.put('data/abort.bin', content);

    const ac = new AbortController();
    const stream = await store.openReadStream('data/abort.bin', { signal: ac.signal });

    const readPromise = (async () => {
      for await (const _chunk of stream) {
        ac.abort();
      }
    })();

    await expect(readPromise).rejects.toThrow('Restore dataset operation was cancelled.');
    await store.close();
  });

  test('store close while reader stream is active cancels stream and awaits completion', async () => {
    const store = await createPreparedRestoreDataset({ scratchParent: scratch.dir });
    const content = Buffer.alloc(300 * 1024, 0x43);
    await store.put('data/active.bin', content);

    const stream = await store.openReadStream('data/active.bin');
    const iterator = stream[Symbol.asyncIterator]();
    await iterator.next(); // Read first chunk

    // Now call store.close() while stream is held
    const closePromise = store.close();
    const closeOutcome = await closePromise;
    expect(closeOutcome.cleanupComplete).toBe(true);
    expect(closeOutcome.quiescent).toBe(true);

    // Further reading should fail or end
    await expect(iterator.next()).rejects.toThrow('Restore dataset operation was cancelled.');
  });

  test('EOF integrity verification: tampered file causes stream error', async () => {
    const store = await createPreparedRestoreDataset({ scratchParent: scratch.dir });
    const content = Buffer.alloc(64 * 1024, 0x44);
    const entry = await store.put('data/tampered.bin', content);

    // Open read stream
    const stream = await entry.openReadStream();

    // Tamper with underlying file on disk
    const subroots = fs.readdirSync(scratch.dir).filter(n => n.startsWith('prepared-'));
    const storeFile = path.join(scratch.dir, subroots[0], '00000001.bin');
    const raw = fs.readFileSync(storeFile);
    raw[10] ^= 1; // Corrupt byte
    fs.writeFileSync(storeFile, raw);

    const readPromise = (async () => {
      for await (const _chunk of stream) {}
    })();

    await expect(readPromise).rejects.toThrow('Restore dataset I/O operation failed.');
    await store.close();
  });

  test('same-length corruption present before open is rejected before returning a stream', async () => {
    const store = await createPreparedRestoreDataset({ scratchParent: scratch.dir });
    const entry = await store.put('data/pre-corrupt.bin', Buffer.alloc(96 * 1024, 0x4a));
    const subroots = fs.readdirSync(scratch.dir).filter(n => n.startsWith('prepared-'));
    const storeFile = path.join(scratch.dir, subroots[0], '00000001.bin');
    const tampered = fs.readFileSync(storeFile);
    tampered[31] ^= 0x1;
    fs.writeFileSync(storeFile, tampered);

    await expect(entry.openReadStream()).rejects.toThrow('Restore dataset I/O operation failed.');
    const outcome = await store.close();
    expect(outcome.cleanupComplete).toBe(true);
  });

  test('pre-emission read failure rejects openReadStream without yielding payload', async () => {
    let failRead = false;
    const failingFs = {
      ...fs,
      readSync(fd, buffer, offset, length, position) {
        if (failRead) return 0;
        return fs.readSync(fd, buffer, offset, length, position);
      }
    };
    const store = await createPreparedRestoreDataset({ scratchParent: scratch.dir, fsImpl: failingFs });
    const entry = await store.put('data/pre-read-failure.bin', Buffer.alloc(96 * 1024, 0x4b));
    failRead = true;
    await expect(entry.openReadStream()).rejects.toThrow('Restore dataset I/O operation failed.');
    failRead = false;
    const outcome = await store.close();
    expect(outcome.cleanupComplete).toBe(true);
  });

  test('abort between listener registration and return destroys the assigned reader', async () => {
    const signal = {
      aborted: false,
      addEventListener() { this.aborted = true; },
      removeEventListener() {}
    };
    const store = await createPreparedRestoreDataset({ scratchParent: scratch.dir, signal });
    await store.put('data/listener-race.bin', Buffer.alloc(100 * 1024, 0x4c));
    const stream = await store.openReadStream('data/listener-race.bin');
    await expect((async () => {
      for await (const _chunk of stream) {}
    })()).rejects.toThrow('Restore dataset operation was cancelled.');
    await store.close();
  });

  test('listener registration failure destroys and settles the already-registered reader', async () => {
    const signal = {
      aborted: false,
      addEventListener() { throw new Error('registration failure'); },
      removeEventListener() {}
    };
    const store = await createPreparedRestoreDataset({ scratchParent: scratch.dir, signal });
    await store.put('data/listener-failure.bin', Buffer.from('safe'));
    await expect(store.openReadStream('data/listener-failure.bin'))
      .rejects.toThrow('Restore dataset I/O operation failed.');
    const outcome = await store.close();
    expect(outcome.quiescent).toBe(true);
    expect(outcome.cleanupComplete).toBe(true);
  });

  test('listener removal failure propagates unsettled cleanup and fences the store', async () => {
    const makeSignal = () => ({
      aborted: false,
      addEventListener() {},
      removeEventListener() { throw new Error('listener removal failure'); }
    });
    const store = await createPreparedRestoreDataset({ scratchParent: scratch.dir, signal: makeSignal() });
    await store.put('data/listener-remove.bin', Buffer.from('safe'));
    const stream = await store.openReadStream('data/listener-remove.bin', { signal: makeSignal() });
    await expect((async () => {
      for await (const _chunk of stream) {}
    })()).rejects.toThrow('Restore dataset has unsettled active operations.');
    const outcome = await store.close();
    expect(outcome.quiescent).toBe(false);
    expect(outcome.cleanupComplete).toBe(false);
  });

  test('open fd or fstat failure before emission throws RESTORE_DATASET_IO_FAILED', async () => {
    const store = await createPreparedRestoreDataset({ scratchParent: scratch.dir });
    await store.put('data/fail.bin', Buffer.from('hello'));

    // Corrupt subroot
    const subroots = fs.readdirSync(scratch.dir).filter(n => n.startsWith('prepared-'));
    const storeFile = path.join(scratch.dir, subroots[0], '00000001.bin');
    fs.unlinkSync(storeFile); // Remove file before openReadStream

    await expect(store.openReadStream('data/fail.bin'))
      .rejects.toThrow('Restore dataset I/O operation failed.');

    await store.close();
  });

  test('invalid storeSignal throws RESTORE_DATASET_IO_FAILED', async () => {
    const { createPreparedReadStream } = require('../lib/restore-prepared-read-stream');
    expect(() => createPreparedReadStream({
      name: 'file.bin',
      record: {},
      fsImpl: fs,
      storeSignal: { aborted: 'not-a-bool' },
      isClosed: () => false,
      assertSubrootValid: () => {},
      closeDescriptor: () => {},
      assertOwnedFileStat: () => {},
      datasetError: code => Object.assign(new Error(code), { code }),
      projectIoError: err => err,
      onReaderRegistered: () => {},
      onReaderDeregistered: () => {},
      recordUnsettledDescriptor: () => {}
    })).toThrow('RESTORE_DATASET_IO_FAILED');
  });

  test('initial stat check failure with failing close descriptor records unsettled descriptor', async () => {
    let failClose = false;
    let failStat = false;
    const failingFs = {
      ...fs,
      closeSync(fd) {
        fs.closeSync(fd);
        if (failClose) throw new Error('close error');
      },
      fstatSync(fd) {
        if (failStat) throw new Error('fstat error');
        return fs.fstatSync(fd);
      }
    };
    const store = await createPreparedRestoreDataset({ scratchParent: scratch.dir, fsImpl: failingFs });
    await store.put('data/file.bin', Buffer.from('test'));
    failStat = true;
    failClose = true;
    await expect(store.openReadStream('data/file.bin')).rejects.toThrow('Restore dataset I/O operation failed.');
    failStat = false;
    failClose = false;
    const outcome = await store.close();
    expect(outcome.quiescent).toBe(false);
  });

  test('store signal abort event while stream is open cancels stream with RESTORE_CANCELLED', async () => {
    const ac = new AbortController();
    const store = await createPreparedRestoreDataset({ scratchParent: scratch.dir, signal: ac.signal });
    await store.put('data/file.bin', Buffer.alloc(100 * 1024, 0x55));
    const stream = await store.openReadStream('data/file.bin');
    const readPromise = (async () => {
      for await (const _chunk of stream) {
        ac.abort();
      }
    })();
    await expect(readPromise).rejects.toThrow('Restore dataset operation was cancelled.');
    await store.close();
  });

  test('readSync throwing during stream read destroys stream with RESTORE_DATASET_IO_FAILED', async () => {
    let failRead = false;
    const failingFs = {
      ...fs,
      readSync(fd, buf, offset, length, pos) {
        if (failRead) throw new Error('read error');
        return fs.readSync(fd, buf, offset, length, pos);
      }
    };
    const store = await createPreparedRestoreDataset({ scratchParent: scratch.dir, fsImpl: failingFs });
    await store.put('data/file.bin', Buffer.alloc(100 * 1024, 0x56));
    const stream = await store.openReadStream('data/file.bin');
    failRead = true;
    await expect((async () => {
      for await (const _chunk of stream) {}
    })()).rejects.toThrow('Restore dataset I/O operation failed.');
    await store.close();
  });

  test('readSync returning 0 before EOF destroys stream with RESTORE_DATASET_IO_FAILED', async () => {
    let returnZero = false;
    const failingFs = {
      ...fs,
      readSync(fd, buf, offset, length, pos) {
        if (returnZero) return 0;
        return fs.readSync(fd, buf, offset, length, pos);
      }
    };
    const store = await createPreparedRestoreDataset({ scratchParent: scratch.dir, fsImpl: failingFs });
    await store.put('data/file.bin', Buffer.alloc(100 * 1024, 0x57));
    const stream = await store.openReadStream('data/file.bin');
    returnZero = true;
    await expect((async () => {
      for await (const _chunk of stream) {}
    })()).rejects.toThrow('Restore dataset I/O operation failed.');
    await store.close();
  });

  test('EOF postStat check throws destroys stream with RESTORE_DATASET_IO_FAILED', async () => {
    let reading = false;
    const failingFs = {
      ...fs,
      fstatSync(fd) {
        if (reading) throw new Error('postStat fail');
        return fs.fstatSync(fd);
      }
    };
    const store = await createPreparedRestoreDataset({ scratchParent: scratch.dir, fsImpl: failingFs });
    await store.put('data/file.bin', Buffer.from('test'));
    const stream = await store.openReadStream('data/file.bin');
    reading = true;
    await expect((async () => {
      for await (const _chunk of stream) {}
    })()).rejects.toThrow('Restore dataset I/O operation failed.');
    await store.close();
  });

  test('isClosed check in read() destroys stream with RESTORE_DATASET_IO_FAILED', async () => {
    const { createPreparedReadStream } = require('../lib/restore-prepared-read-stream');
    let closed = false;
    const store = await createPreparedRestoreDataset({ scratchParent: scratch.dir });
    const entry = await store.put('data/closed.bin', Buffer.alloc(100 * 1024, 0x59));
    const subroots = fs.readdirSync(scratch.dir).filter(n => n.startsWith('prepared-'));
    const filePath = path.join(scratch.dir, subroots[0], '00000001.bin');
    const stat = fs.statSync(filePath);
    const record = { filePath, dev: stat.dev, ino: stat.ino, size: stat.size, sha256: entry.sha256 };

    const stream = createPreparedReadStream({
      name: 'data/closed.bin',
      record,
      fsImpl: fs,
      isClosed: () => closed,
      assertSubrootValid: () => {},
      closeDescriptor: fd => fs.closeSync(fd),
      assertOwnedFileStat: () => {},
      datasetError: code => Object.assign(new Error(code), { code }),
      projectIoError: err => err,
      onReaderRegistered: () => {},
      onReaderDeregistered: () => {},
      recordUnsettledDescriptor: () => {}
    });

    closed = true;
    await expect((async () => {
      for await (const _chunk of stream) {}
    })()).rejects.toThrow('RESTORE_DATASET_IO_FAILED');
    await store.close();
  });

  test('read-side abort guard destroys stream even without an abort event listener', async () => {
    const { createPreparedReadStream } = require('../lib/restore-prepared-read-stream');
    const filePath = path.join(scratch.dir, 'read-abort.bin');
    fs.writeFileSync(filePath, Buffer.alloc(100 * 1024, 0x5a));
    const stat = fs.statSync(filePath);
    const record = {
      filePath,
      dev: stat.dev,
      ino: stat.ino,
      size: stat.size,
      sha256: crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex')
    };
    const callSignal = {
      aborted: false,
      addEventListener: () => {},
      removeEventListener: () => {}
    };
    const stream = createPreparedReadStream({
      name: 'data/abort.bin',
      record,
      fsImpl: fs,
      signal: callSignal,
      isClosed: () => false,
      assertSubrootValid: () => {},
      closeDescriptor: fd => fs.closeSync(fd),
      assertOwnedFileStat: (actual, expected) => {
        if (actual.dev !== expected.dev || actual.ino !== expected.ino || actual.size !== expected.size) {
          throw new Error('identity mismatch');
        }
      },
      datasetError: code => Object.assign(new Error(code), { code }),
      projectIoError: err => err,
      onReaderRegistered: () => {},
      onReaderDeregistered: () => {},
      recordUnsettledDescriptor: () => {}
    });
    callSignal.aborted = true;
    await expect((async () => {
      for await (const _chunk of stream) {}
    })()).rejects.toThrow('RESTORE_CANCELLED');
  });

  test('reader cancel without error projects a fresh generic error and short reads stay bounded', async () => {
    const { createPreparedReadStream } = require('../lib/restore-prepared-read-stream');
    const filePath = path.join(scratch.dir, 'short-read.bin');
    const content = Buffer.alloc(100 * 1024, 0x5b);
    fs.writeFileSync(filePath, content);
    const stat = fs.statSync(filePath);
    const record = {
      filePath,
      dev: stat.dev,
      ino: stat.ino,
      size: stat.size,
      sha256: crypto.createHash('sha256').update(content).digest('hex')
    };
    const registered = [];
    const stream = createPreparedReadStream({
      name: 'data/short-read.bin',
      record,
      fsImpl: {
        ...fs,
        readSync(fd, buf, offset, length, position) {
          return fs.readSync(fd, buf, offset, Math.max(1, Math.floor(length / 2)), position);
        }
      },
      isClosed: () => false,
      assertSubrootValid: () => {},
      closeDescriptor: fd => fs.closeSync(fd),
      assertOwnedFileStat: (actual, expected) => {
        if (actual.dev !== expected.dev || actual.ino !== expected.ino || actual.size !== expected.size) {
          throw new Error('identity mismatch');
        }
      },
      datasetError: code => Object.assign(new Error(code), { code }),
      projectIoError: err => err,
      onReaderRegistered: reader => registered.push(reader),
      onReaderDeregistered: () => {},
      recordUnsettledDescriptor: () => {}
    });
    const chunks = [];
    for await (const chunk of stream) chunks.push(chunk);
    expect(Buffer.concat(chunks)).toEqual(content);

    const second = createPreparedReadStream({
      name: 'data/short-read.bin',
      record,
      fsImpl: fs,
      isClosed: () => false,
      assertSubrootValid: () => {},
      closeDescriptor: fd => fs.closeSync(fd),
      assertOwnedFileStat: () => {},
      datasetError: code => Object.assign(new Error(code), { code }),
      projectIoError: err => err,
      onReaderRegistered: reader => registered.push(reader),
      onReaderDeregistered: () => {},
      recordUnsettledDescriptor: () => {}
    });
    registered.at(-1).cancel(Object.assign(new Error('private writer detail'), { code: 'ENOSPC' }));
    await expect((async () => {
      for await (const _chunk of second) {}
    })()).rejects.toThrow('RESTORE_DATASET_IO_FAILED');

    const third = createPreparedReadStream({
      name: 'data/short-read.bin',
      record,
      fsImpl: fs,
      isClosed: () => false,
      assertSubrootValid: () => {},
      closeDescriptor: fd => fs.closeSync(fd),
      assertOwnedFileStat: () => {},
      datasetError: code => Object.assign(new Error(code), { code }),
      projectIoError: err => err,
      onReaderRegistered: reader => registered.push(reader),
      onReaderDeregistered: () => {},
      recordUnsettledDescriptor: () => {}
    });
    const thirdReader = registered.at(-1);
    thirdReader.cancel();
    thirdReader.cancel();
    await expect((async () => {
      for await (const _chunk of third) {}
    })()).rejects.toThrow('RESTORE_CANCELLED');

    const fourth = createPreparedReadStream({
      name: 'data/short-read.bin',
      record,
      fsImpl: fs,
      isClosed: () => false,
      assertSubrootValid: () => {},
      closeDescriptor: fd => fs.closeSync(fd),
      assertOwnedFileStat: () => {},
      datasetError: code => Object.assign(new Error(code), { code }),
      onReaderRegistered: reader => registered.push(reader),
      onReaderDeregistered: () => {},
      recordUnsettledDescriptor: () => {}
    });
    registered.at(-1).cancel(Object.assign(new Error('private settlement detail'), { code: 'RESTORE_DATASET_UNSETTLED' }));
    await expect((async () => {
      for await (const _chunk of fourth) {}
    })()).rejects.toThrow('RESTORE_DATASET_UNSETTLED');

    expect(() => createPreparedReadStream({
      name: 'data/short-read.bin',
      record,
      fsImpl: { ...fs, constants: { ...fs.constants, O_NOFOLLOW: 0 } },
      isClosed: () => false,
      assertSubrootValid: () => {},
      closeDescriptor: fd => fs.closeSync(fd),
      assertOwnedFileStat: () => {},
      datasetError: code => Object.assign(new Error(code), { code }),
      projectIoError: err => err,
      onReaderRegistered: () => {},
      onReaderDeregistered: () => {},
      recordUnsettledDescriptor: () => {}
    })).toThrow('RESTORE_DATASET_IO_FAILED');

    expect(() => createPreparedReadStream({
      name: 'data/short-read.bin',
      record,
      fsImpl: { ...fs, constants: { ...fs.constants, O_NOFOLLOW: undefined } },
      isClosed: () => false,
      assertSubrootValid: () => {},
      closeDescriptor: fd => fs.closeSync(fd),
      assertOwnedFileStat: () => {},
      datasetError: code => Object.assign(new Error(code), { code }),
      onReaderRegistered: () => {},
      onReaderDeregistered: () => {},
      recordUnsettledDescriptor: () => {}
    })).toThrow('RESTORE_DATASET_IO_FAILED');
  });

  test('descriptor close failure during stream cleanup records unsettled descriptor', async () => {
    let failClose = false;
    const failingFs = {
      ...fs,
      closeSync(fd) {
        fs.closeSync(fd);
        if (failClose) {
          throw new Error('close error');
        }
      }
    };
    const store = await createPreparedRestoreDataset({ scratchParent: scratch.dir, fsImpl: failingFs });
    await store.put('data/unsettled.bin', Buffer.from('test'));
    failClose = true;
    const stream = await store.openReadStream('data/unsettled.bin');
    await expect((async () => {
      for await (const _chunk of stream) {}
    })()).rejects.toThrow('Restore dataset has unsettled active operations.');

    failClose = false;
    const closeOutcome = await store.close();
    expect(closeOutcome.quiescent).toBe(false);
    expect(closeOutcome.cleanupComplete).toBe(false);
  });
});

describe('restoredFileMatches with preparedEntry descriptor', () => {
  let scratch;

  beforeEach(() => {
    scratch = makeTempDir();
  });

  afterEach(() => {
    scratch.cleanup();
  });

  test('restoredFileMatches compares via openReadStream and 64KiB chunks without readFileSync', async () => {
    const notesDir = path.join(scratch.dir, 'notes');
    fs.mkdirSync(path.join(notesDir, 'habitat', 'photos'), { recursive: true });

    const content = crypto.randomBytes(128 * 1024);
    const targetPath = path.join(notesDir, 'habitat', 'photos', 'photo.jpg');
    fs.writeFileSync(targetPath, content);

    const store = await createPreparedRestoreDataset({ scratchParent: scratch.dir });
    const entry = await store.put('notes/habitat/photos/photo.jpg', content);
    entry.targetPath = targetPath;

    let readFileSyncCalled = false;
    const trackedFs = {
      ...fs,
      readFileSync(...args) {
        readFileSyncCalled = true;
        return fs.readFileSync(...args);
      }
    };

    const engine = createRestoreApplyEngine({
      fs: trackedFs,
      path,
      fileTargetPath: (nd, p) => path.join(nd, p),
      assertNoSymlinkPathComponents: () => {},
      assertNotAuthProtectedPath: () => {},
      writeFileAtomic: () => {},
      writeFileAtomicFromStream: () => {},
      getRegistryTerrariums: () => []
    });

    const matches = await engine.restoredFileMatches({
      buffer: scratch.dir,
      notesDir,
      manifestPath: 'notes/habitat/photos/photo.jpg',
      preparedEntry: entry
    });

    expect(matches).toBe(true);
    expect(readFileSyncCalled).toBe(false);

    // Now test conflict (target content changed)
    fs.writeFileSync(targetPath, crypto.randomBytes(128 * 1024));
    const conflict = await engine.restoredFileMatches({
      buffer: scratch.dir,
      notesDir,
      manifestPath: 'notes/habitat/photos/photo.jpg',
      preparedEntry: entry
    });
    expect(conflict).toBe(false);

    // Target missing (ENOENT) returns false
    fs.unlinkSync(targetPath);
    const missing = await engine.restoredFileMatches({
      buffer: scratch.dir,
      notesDir,
      manifestPath: 'notes/habitat/photos/photo.jpg',
      preparedEntry: entry
    });
    expect(missing).toBe(false);

    await store.close();
  });

  test('restoredFileMatches target size mismatch or symlink returns false', async () => {
    const notesDir = path.join(scratch.dir, 'notes');
    fs.mkdirSync(path.join(notesDir, 'habitat'), { recursive: true });

    const store = await createPreparedRestoreDataset({ scratchParent: scratch.dir });
    const entry = await store.put('notes/habitat/photo.jpg', Buffer.from('expected bytes'));

    const targetPath = path.join(notesDir, 'habitat', 'photo.jpg');
    fs.writeFileSync(targetPath, Buffer.from('different size'));

    const engine = createRestoreApplyEngine({
      fs,
      path,
      fileTargetPath: (nd, p) => path.join(nd, p),
      assertNoSymlinkPathComponents: () => {},
      assertNotAuthProtectedPath: () => {},
      writeFileAtomic: () => {},
      writeFileAtomicFromStream: () => {},
      getRegistryTerrariums: () => []
    });

    const matches = await engine.restoredFileMatches({
      buffer: scratch.dir,
      notesDir,
      manifestPath: 'notes/habitat/photo.jpg',
      preparedEntry: entry
    });
    expect(matches).toBe(false);

    await store.close();
  });
});
