'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { PassThrough, Readable } = require('stream');
const { createBackupArchiveToFile } = require('../lib/backup-export');
const { createRestoreApplyEngine } = require('../lib/restore-apply');
const { openEncryptedRestoreDataset } = require('../lib/restore-encrypted-dataset');
const { createPreparedRestoreDataset } = require('../lib/restore-prepared-dataset');
const { createEncryptedFixture, sha256 } = require('./helpers/blue-whale-c06b-fixture');

let root;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'restore-prepared-stream-'));
  fs.chmodSync(root, 0o700);
});
afterEach(() => {
  jest.restoreAllMocks();
  fs.rmSync(root, { recursive: true, force: true });
});

const scratch = () => {
  const dir = path.join(root, 'prepared-parent');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
};
const createStore = (options = {}) => createPreparedRestoreDataset({ scratchParent: scratch(), ...options });
const expected = bytes => ({ expectedSize: bytes.length, expectedSha256: sha256(bytes) });
const errorCode = (promise, code) => expect(promise).rejects.toHaveProperty('code', code);

test('putStream writes bounded chunks and publishes exact read-only metadata only after success', async () => {
  const fsImpl = { ...fs };
  const requestedWrites = [];
  const baseWrite = fs.writeSync.bind(fs);
  fsImpl.writeSync = (fd, bytes, offset, length, position) => {
    requestedWrites.push(length);
    return baseWrite(fd, bytes, offset, Math.min(length, 8192), position);
  };
  const store = await createStore({ fsImpl });
  const bytes = Buffer.alloc(140000);
  for (let i = 0; i < bytes.length; i++) bytes[i] = i % 251;
  const entry = await store.putStream('notes/habitat/photos/generated.jpg', Readable.from([bytes]), expected(bytes));

  expect(entry).toMatchObject({ name: 'notes/habitat/photos/generated.jpg', size: bytes.length, sha256: sha256(bytes) });
  expect(Object.keys(entry)).toEqual(['name', 'size', 'sha256']);
  expect(Object.getOwnPropertyDescriptor(entry, 'buffer')).toMatchObject({ enumerable: false, configurable: true });
  expect(entry.buffer).toEqual(bytes);
  expect(requestedWrites.length).toBeGreaterThan(1);
  expect(requestedWrites.every(length => length > 0 && length <= 65536)).toBe(true);
  expect((await store.close()).cleanupComplete).toBe(true);
});

test('empty streams publish the empty digest and store getters remain uncached', async () => {
  const store = await createStore();
  const entry = await store.putStream('notes/habitat/photos/empty.jpg', Readable.from([]), expected(Buffer.alloc(0)));
  expect(entry.size).toBe(0);
  expect(entry.sha256).toBe(crypto.createHash('sha256').digest('hex'));
  const first = entry.buffer;
  const second = entry.buffer;
  expect(first).not.toBe(second);
  expect(first).toEqual(Buffer.alloc(0));
  expect((await store.close()).cleanupComplete).toBe(true);
});

test('typed-array chunks and already-closed readable inputs retain the same streaming contract', async () => {
  const store = await createStore();
  const bytes = new Uint8Array([0, 255, 17, 42]);
  const typed = await store.putStream('typed-array', Readable.from([bytes]), expected(Buffer.from(bytes)));
  expect(typed.buffer).toEqual(Buffer.from(bytes));

  const ended = Readable.from([]);
  for await (const chunk of ended) expect(chunk).toBeDefined();
  expect(ended.closed).toBe(true);
  const empty = await store.putStream('already-ended', ended, expected(Buffer.alloc(0)));
  expect(empty.size).toBe(0);
  expect((await store.close()).cleanupComplete).toBe(true);
});

test('invalid readable and metadata shapes are rejected without retaining an input stream', async () => {
  const store = await createStore();
  const invalidDestroy = jest.fn();
  await errorCode(store.putStream('invalid', { destroy: invalidDestroy }), 'RESTORE_DATASET_IO_FAILED');
  expect(invalidDestroy).toHaveBeenCalled();
  await errorCode(store.putStream('invalid-null', null), 'RESTORE_DATASET_IO_FAILED');
  await errorCode(store.putStream('invalid-options', Readable.from([]), null), 'RESTORE_ARCHIVE_INVALID');
  await errorCode(store.putStream('invalid-options-array', Readable.from([]), []), 'RESTORE_ARCHIVE_INVALID');
  expect((await store.close()).cleanupComplete).toBe(true);
});

test('invalid object-mode chunks and setup failures cancel their input before rejecting', async () => {
  const store = await createStore();
  await errorCode(store.putStream('object-chunk', Readable.from([{ not: 'bytes' }]), {
    expectedSize: 0,
    expectedSha256: sha256(Buffer.alloc(0))
  }), 'RESTORE_ARCHIVE_INVALID');

  const parent = scratch();
  const privateError = Object.assign(new Error('private open failure'), { code: 'EACCES' });
  const fsImpl = { ...fs, openSync(file, ...args) {
    if (file.endsWith('.bin')) throw privateError;
    return fs.openSync(file, ...args);
  } };
  const setupStore = await createPreparedRestoreDataset({ scratchParent: parent, fsImpl });
  const input = Readable.from([Buffer.from('x')]);
  const setupError = await setupStore.putStream('open-failure', input, expected(Buffer.from('x'))).catch(caught => caught);
  expect(setupError.code).toBe('RESTORE_DATASET_IO_FAILED');
  expect(setupError.message).not.toContain('private open failure');
  expect(input.closed).toBe(true);
  expect((await setupStore.close()).cleanupComplete).toBe(true);
  expect((await store.close()).cleanupComplete).toBe(true);
});

test('real verified encrypted preflight streams opaque photos but buffers JSON rewrites, baseline, registry and care', async () => {
  const fixture = await createEncryptedFixture(root, { photoBytes: 1024 * 1024, baseline: true });
  const configPath = path.join(fixture.notesDir, 'habitat/config.json');
  const configBytes = Buffer.from('{"asset":"/old/generated.jpg","temperature":23.5}');
  fs.writeFileSync(configPath, configBytes);
  const carePath = path.join(fixture.notesDir, 'habitat/care/resident-weights.jsonl');
  fs.mkdirSync(path.dirname(carePath), { mode: 0o700 });
  fs.writeFileSync(carePath, Buffer.alloc(0), { mode: 0o600 });

  const destPath = path.join(root, 'streamed-source.zip');
  const exportResult = await createBackupArchiveToFile({
    notesDir: fixture.notesDir,
    registry: fixture.registry,
    generatedAt: '2026-01-01T00:00:00.000Z',
    tmpPath: path.join(root, 'streamed-source.tmp'),
    destPath,
    scratchDir: path.join(root, 'streamed-export-scratch'),
    encryption: { mode: 'aes-256-zip', passphrase: fixture.passphrase }
  });
  const ciphertext = fs.readFileSync(exportResult.path);
  const source = await openEncryptedRestoreDataset({
    archivePath: exportResult.path,
    expectedSha256: sha256(ciphertext),
    expectedSize: ciphertext.length,
    passphrase: fixture.passphrase,
    scratchParent: fixture.scratchParent
  });
  const store = await createPreparedRestoreDataset({ scratchParent: fixture.scratchParent });
  const streamPut = jest.spyOn(store, 'putStream');
  const bufferPut = jest.spyOn(store, 'put');
  const allocationSpy = jest.spyOn(Buffer, 'alloc');
  const correction = { from: '/old', to: '/new' };
  const engine = createRestoreApplyEngine({
    readZipEntryBuffer: (dataset, name, options) => dataset.readEntryBuffer(name, options),
    correctLegacyJsonPaths: text => ({
      text: text.replaceAll(correction.from, correction.to),
      corrections: text.includes(correction.from) ? [correction] : []
    }),
    getRegistryTerrariums: registry => registry.terrariums,
    isValidTrendDate: value => /^\d{4}-\d{2}-\d{2}$/.test(String(value || '')),
    getLocalDateStr: () => '2026-01-01',
    RestorePreviewError: class RestorePreviewError extends Error {},
    fileTargetPath: (notesDir, name) => path.join(notesDir, name.slice('notes/'.length)),
    assertNoSymlinkPathComponents: jest.fn(),
    assertNotAuthProtectedPath: jest.fn(),
    writeFileAtomic: jest.fn(),
    fs,
    path
  });

  try {
    const writes = source.manifest.files.map(file => ({ path: file.path }));
    const plan = await engine.preflightRestoreFiles({
      buffer: source,
      notesDir: fixture.notesDir,
      writes,
      legacyPathRewrites: [correction],
      preparedStore: store
    });
    const photoPath = 'notes/habitat/photos/generated.jpg';
    const photoMetadata = source.entries.find(entry => entry.name === photoPath);
    expect(streamPut).toHaveBeenCalledTimes(1);
    expect(streamPut).toHaveBeenCalledWith(photoPath, expect.any(Readable), {
      expectedSize: photoMetadata.uncompressedSize,
      expectedSha256: photoMetadata.sha256
    });
    expect(bufferPut.mock.calls.map(call => call[0])).not.toContain(photoPath);
    expect(bufferPut.mock.calls.map(call => call[0])).toEqual(expect.arrayContaining([
      'notes/terrariums.json',
      'notes/habitat/config.json',
      'notes/habitat/enclosure_baseline.json',
      'notes/habitat/care/resident-weights.jsonl'
    ]));

    expect(plan.entries[photoPath]).toMatchObject({
      name: photoPath,
      size: photoMetadata.uncompressedSize,
      sha256: photoMetadata.sha256,
      targetPath: path.join(fixture.notesDir, 'habitat/photos/generated.jpg'),
      corrections: []
    });
    const rewrittenConfig = plan.entries['notes/habitat/config.json'];
    expect(rewrittenConfig.buffer).toEqual(Buffer.from('{"asset":"/new/generated.jpg","temperature":23.5}'));
    expect(rewrittenConfig.corrections).toEqual([{ ...correction, file: 'notes/habitat/config.json' }]);
    expect(plan.entries['notes/habitat/enclosure_baseline.json'].buffer)
      .toEqual(fixture.known.get('notes/habitat/enclosure_baseline.json'));
    expect(plan.entries['notes/habitat/care/resident-weights.jsonl'].buffer).toEqual(Buffer.alloc(0));
    expect(allocationSpy.mock.calls.every(([size]) => size < 1024 * 1024)).toBe(true);
  } finally {
    allocationSpy.mockRestore();
    await store.close();
    await source.close();
  }
});

test('preflight leaves invalid, over-limit, duplicate and concurrent stream inputs settled without quota publication', async () => {
  const parent = scratch();
  const store = await createPreparedRestoreDataset({ scratchParent: parent, limits: { maxEntries: 1, maxFileBytes: 4, maxTotalBytes: 4 } });

  await errorCode(store.putStream('missing-options', Readable.from([Buffer.from('x')])), 'RESTORE_ARCHIVE_INVALID');
  await errorCode(store.putStream('invalid-size', Readable.from([Buffer.from('x')]), {
    expectedSize: 1.5, expectedSha256: sha256(Buffer.from('x'))
  }), 'RESTORE_ARCHIVE_INVALID');
  await errorCode(store.putStream('invalid-hash', Readable.from([Buffer.from('x')]), {
    expectedSize: 1, expectedSha256: 'A'.repeat(64)
  }), 'RESTORE_ARCHIVE_INVALID');
  const overLimitInput = Readable.from([]);
  await errorCode(store.putStream('too-large', overLimitInput, {
    expectedSize: 5, expectedSha256: sha256(Buffer.alloc(5))
  }), 'RESTORE_LIMIT_EXCEEDED');
  expect(overLimitInput.closed).toBe(true);

  const bytes = Buffer.from('four');
  const entry = await store.putStream('first', Readable.from([bytes]), expected(bytes));
  const duplicateInput = Readable.from([bytes]);
  await errorCode(store.putStream('first', duplicateInput, expected(bytes)), 'RESTORE_DATASET_IO_FAILED');
  expect(duplicateInput.closed).toBe(true);
  const countLimitedInput = Readable.from([Buffer.from('x')]);
  await errorCode(store.putStream('second', countLimitedInput, expected(Buffer.from('x'))), 'RESTORE_LIMIT_EXCEEDED');
  expect(countLimitedInput.closed).toBe(true);
  expect(store.get('first')).toBe(entry);
  expect(store.readBuffer('first')).toEqual(bytes);
  expect((await store.close()).cleanupComplete).toBe(true);
});

test('lower-only ceilings reject actual overrun, while underrun and digest mismatch do not publish', async () => {
  const limited = await createStore({ limits: { maxFileBytes: 5, maxTotalBytes: 100 } });
  const tooMuch = Buffer.alloc(6, 0x31);
  await errorCode(limited.putStream('actual-over-limit', Readable.from([tooMuch]), {
    expectedSize: 4,
    expectedSha256: sha256(Buffer.alloc(4, 0x31))
  }), 'RESTORE_LIMIT_EXCEEDED');
  expect((await limited.close()).cleanupComplete).toBe(true);

  const raisedLimit = await createStore({ limits: { maxFileBytes: 100 * 1024 * 1024 } });
  await errorCode(raisedLimit.putStream('ceiling', Readable.from([]), {
    expectedSize: 50 * 1024 * 1024 + 1,
    expectedSha256: 'a'.repeat(64)
  }), 'RESTORE_LIMIT_EXCEEDED');
  expect((await raisedLimit.close()).cleanupComplete).toBe(true);

  const store = await createStore();
  const four = Buffer.from('four');
  await errorCode(store.putStream('actual-overrun', Readable.from([Buffer.from('fives')]), {
    expectedSize: 4,
    expectedSha256: sha256(four)
  }), 'RESTORE_ARCHIVE_INVALID');
  await errorCode(store.putStream('actual-underrun', Readable.from([four]), {
    expectedSize: 5,
    expectedSha256: sha256(Buffer.from('fives'))
  }), 'RESTORE_ARCHIVE_INVALID');
  await errorCode(store.putStream('digest-mismatch', Readable.from([four]), {
    expectedSize: 4,
    expectedSha256: '0'.repeat(64)
  }), 'RESTORE_ARCHIVE_INVALID');
  expect(() => store.get('actual-overrun')).toThrow(expect.objectContaining({ code: 'RESTORE_DATASET_IO_FAILED' }));
  expect(() => store.get('actual-underrun')).toThrow(expect.objectContaining({ code: 'RESTORE_DATASET_IO_FAILED' }));
  expect(() => store.get('digest-mismatch')).toThrow(expect.objectContaining({ code: 'RESTORE_DATASET_IO_FAILED' }));
  const valid = await store.putStream('quota-control', Readable.from([four]), expected(four));
  expect(valid.size).toBe(4);
  expect((await store.close()).cleanupComplete).toBe(true);
});

test('concurrent put, replace and putStream are refused while an async writer holds admission', async () => {
  const store = await createStore();
  const previous = await store.put('existing', Buffer.from('old'));
  const incoming = new PassThrough();
  const activeBytes = Buffer.from('streamed');
  const active = store.putStream('active', incoming, expected(activeBytes));
  await Promise.resolve();

  await errorCode(store.put('other', Buffer.from('x')), 'RESTORE_DATASET_IO_FAILED');
  await errorCode(store.replace('existing', Buffer.from('new')), 'RESTORE_DATASET_IO_FAILED');
  const refusedInput = Readable.from([Buffer.from('refused')]);
  await errorCode(store.putStream('refused', refusedInput, expected(Buffer.from('refused'))), 'RESTORE_DATASET_IO_FAILED');
  expect(refusedInput.closed).toBe(true);
  expect(store.get('existing')).toBe(previous);

  incoming.end(activeBytes);
  await expect(active).resolves.toMatchObject({ name: 'active', size: activeBytes.length, sha256: sha256(activeBytes) });
  expect(() => store.get('refused')).toThrow(expect.objectContaining({ code: 'RESTORE_DATASET_IO_FAILED' }));
  expect((await store.close()).cleanupComplete).toBe(true);
});

test('close cancels a held input stream and waits before deleting its prepared subroot', async () => {
  const parent = scratch();
  const store = await createPreparedRestoreDataset({ scratchParent: parent });
  const incoming = new PassThrough();
  const pending = store.putStream('held', incoming, expected(Buffer.from('never supplied')));
  const rejection = errorCode(pending, 'RESTORE_CANCELLED');
  await Promise.resolve();
  expect(fs.readdirSync(parent)).toHaveLength(1);

  const close = await store.close();
  await rejection;
  expect(close).toMatchObject({ quiescent: true, cleanupComplete: true, retainedPaths: [] });
  expect(incoming.closed).toBe(true);
  expect(fs.readdirSync(parent)).toEqual([]);
});

test('store abort alone wakes a held ingestion, settles descriptors and removes the signal listener', async () => {
  const { getEventListeners } = require('events');
  const controller = new AbortController(), parent = scratch(), descriptors = new Set();
  const fsImpl = { ...fs,
    openSync(...args) { const fd = fs.openSync(...args); descriptors.add(fd); return fd; },
    closeSync(fd) { fs.closeSync(fd); descriptors.delete(fd); }
  };
  const store = await createPreparedRestoreDataset({ scratchParent: parent, signal: controller.signal, fsImpl });
  const incoming = new PassThrough();
  const pending = store.putStream('held-abort', incoming, expected(Buffer.from('not supplied')));
  const rejected = pending.catch(error => error);
  await Promise.resolve();
  expect(descriptors.size).toBe(1);
  expect(getEventListeners(controller.signal, 'abort').length).toBeGreaterThan(0);
  controller.abort('private held-input abort reason');
  // Do not write/end/destroy the input or call close to wake this ingestion.
  const error = await rejected;
  expect(error.code).toBe('RESTORE_CANCELLED'); expect(error.message).not.toContain('private');
  expect(error.cause).toBeUndefined(); expect(incoming.closed).toBe(true);
  expect(descriptors.size).toBe(0); expect(getEventListeners(controller.signal, 'abort')).toEqual([]);
  expect(() => store.get('held-abort')).toThrow();
  expect((await store.close()).cleanupComplete).toBe(true); expect(fs.readdirSync(parent)).toEqual([]);
});

test('close on input EOF fences publication before and after the output descriptor closes', async () => {
  const firstStore = await createStore();
  const firstBytes = Buffer.from('close during source EOF');
  const firstInput = Readable.from([firstBytes]);
  let firstClose;
  firstInput.once('close', () => { firstClose = firstStore.close(); });
  await errorCode(firstStore.putStream('closed-before-output-close', firstInput, expected(firstBytes)), 'RESTORE_CANCELLED');
  expect((await firstClose).cleanupComplete).toBe(true);

  const parent = scratch();
  let secondStore;
  let secondClose;
  const fsImpl = { ...fs, lstatSync(file) {
    const stat = fs.lstatSync(file);
    if (!secondClose && file.endsWith('.bin')) secondClose = secondStore.close();
    return stat;
  } };
  secondStore = await createPreparedRestoreDataset({ scratchParent: parent, fsImpl });
  const secondBytes = Buffer.from('close after output descriptor closes');
  await errorCode(secondStore.putStream('closed-after-output-close', Readable.from([secondBytes]), expected(secondBytes)), 'RESTORE_CANCELLED');
  expect((await secondClose).cleanupComplete).toBe(true);
});

test('uncooperative readable settlement times out conservatively and a late close permits retry cleanup', async () => {
  const parent = scratch();
  const store = await createPreparedRestoreDataset({ scratchParent: parent });
  let releaseDestroy;
  class HeldDestroyReadable extends Readable {
    _read() {}
    _destroy(error, callback) { releaseDestroy = () => callback(error); }
  }
  const incoming = new HeldDestroyReadable();
  const pending = store.putStream('uncooperative', incoming, expected(Buffer.from('not produced')));
  const rejection = errorCode(pending, 'RESTORE_CANCELLED');
  await Promise.resolve();
  const firstClose = await store.close();
  expect(firstClose).toMatchObject({ quiescent: false, cleanupComplete: false });
  const retainedRoot = firstClose.retainedPaths.find(candidate => candidate !== undefined);
  expect(retainedRoot).toBeTruthy();
  expect(fs.existsSync(retainedRoot)).toBe(true);

  releaseDestroy();
  await rejection;
  expect((await store.close()).cleanupComplete).toBe(true);
  expect(fs.readdirSync(parent)).toEqual([]);
});

test('a late rejected input registered during close keeps cleanup fenced until its close arrives', async () => {
  const store = await createStore();
  const activeInput = new PassThrough();
  const active = store.putStream('active', activeInput, expected(Buffer.from('active bytes')));
  await Promise.resolve();
  const firstClose = store.close();

  let releaseDestroy;
  class LateHeldReadable extends Readable {
    _read() {}
    _destroy(error, callback) { releaseDestroy = () => callback(error); }
  }
  const lateInput = new LateHeldReadable();
  const late = store.putStream('late', lateInput, expected(Buffer.from('late bytes')));
  const activeError = await active.catch(error => error);
  expect(activeError.code).toBe('RESTORE_CANCELLED');
  const firstOutcome = await firstClose;
  expect(firstOutcome).toMatchObject({ quiescent: false, cleanupComplete: false });

  releaseDestroy();
  expect((await late.catch(error => error)).code).toBe('RESTORE_CANCELLED');
  expect((await store.close()).cleanupComplete).toBe(true);
});

test('close during ingestion permanently fences deletion after output descriptor close uncertainty', async () => {
  const parent = scratch();
  let armed = false;
  const fsImpl = { ...fs, closeSync(fd) {
    fs.closeSync(fd);
    if (armed) throw new Error('private output close failure');
  } };
  const store = await createPreparedRestoreDataset({ scratchParent: parent, fsImpl });
  const incoming = new PassThrough();
  const pending = store.putStream('uncertain-close', incoming, expected(Buffer.from('never supplied')));
  await Promise.resolve();
  armed = true;
  const outcome = await store.close();
  expect(outcome).toMatchObject({ quiescent: false, cleanupComplete: false });
  expect(outcome.retainedPaths.length).toBeGreaterThan(0);
  const error = await pending.catch(caught => caught);
  expect(error.code).toBe('RESTORE_CANCELLED');
  expect(error.message).not.toContain('private output close failure');
  expect((await store.close()).quiescent).toBe(false);
  expect(fs.readdirSync(parent)).toHaveLength(1);
});

test('source errors are projected without raw causes and a close-after-EOF failure cannot publish', async () => {
  const store = await createStore();
  const sourceSecret = 'synthetic private source detail';
  const rawSourceError = Object.assign(new Error(sourceSecret), {
    code: 'RESTORE_DATASET_IO_FAILED',
    cause: new Error('nested private cause'),
    errors: ['private nested error'],
    cleanup: { quiescent: false, cleanupComplete: true, retainedPaths: ['/forged'] }
  });
  const failing = new Readable({
    read() { this.destroy(rawSourceError); }
  });
  const failure = await store.putStream('source-error', failing, expected(Buffer.from('x'))).catch(error => error);
  expect(failure).not.toBe(rawSourceError);
  expect(failure.code).toBe('RESTORE_DATASET_IO_FAILED');
  expect(failure.message).not.toContain(sourceSecret);
  expect(failure.cause).toBeUndefined();
  expect(failure.errors).toBeUndefined();
  expect(failure.cleanup).toBeUndefined();

  class CloseFailureReadable extends Readable {
    _read() { this.push(Buffer.from('x')); this.push(null); }
    _destroy(error, callback) {
      const closeError = Object.assign(new Error(sourceSecret), {
        code: 'RESTORE_DATASET_UNSETTLED', cause: new Error('private close cause')
      });
      callback(error || closeError);
    }
  }
  const closeFailure = await store.putStream('close-failure', new CloseFailureReadable(), expected(Buffer.from('x')))
    .catch(error => error);
  expect(closeFailure.code).toBe('RESTORE_DATASET_UNSETTLED');
  expect(closeFailure.message).not.toContain(sourceSecret);
  expect(closeFailure.cause).toBeUndefined();
  expect(closeFailure.errors).toBeUndefined();
  expect(() => store.get('close-failure')).toThrow(expect.objectContaining({ code: 'RESTORE_DATASET_IO_FAILED' }));
  expect((await store.close()).cleanupComplete).toBe(true);
});

test('ENOSPC remains primary when the prepared-file descriptor close is uncertain', async () => {
  const parent = scratch();
  const fsImpl = { ...fs,
    writeSync() { throw Object.assign(new Error('private full disk'), { code: 'ENOSPC' }); },
    closeSync(fd) { fs.closeSync(fd); throw new Error('private close uncertainty'); }
  };
  const store = await createPreparedRestoreDataset({ scratchParent: parent, fsImpl });
  const error = await store.putStream('full', Readable.from([Buffer.from('bytes')]), expected(Buffer.from('bytes')))
    .catch(caught => caught);
  expect(error.code).toBe('RESTORE_DISK_FULL');
  expect(error.message).toBe('Restore dataset storage disk is full.');
  expect(error.cause).toBeUndefined();
  expect(error.errors).toBeUndefined();
  expect(error.cleanup).toMatchObject({ quiescent: false, cleanupComplete: false });
  expect((await store.close()).quiescent).toBe(false);
  expect(fs.readdirSync(parent)).toHaveLength(1);
});

test('failed initial descriptor validation and short-write violations close and remove only owned files', async () => {
  const parent = scratch();
  const customFs = { ...fs, fstatSync(fd) {
    const stat = fs.fstatSync(fd);
    stat.nlink = 2;
    return stat;
  } };
  const store = await createPreparedRestoreDataset({ scratchParent: parent, fsImpl: customFs });
  await errorCode(store.putStream('unsafe-stat', Readable.from([Buffer.from('x')]), expected(Buffer.from('x'))), 'RESTORE_DATASET_IO_FAILED');
  expect((await store.close()).cleanupComplete).toBe(true);

  for (const result of [0, 100]) {
    const fsImpl = { ...fs, writeSync(_fd, _buffer, _offset, length) { return result === 0 ? 0 : length + 1; } };
    const failed = await createPreparedRestoreDataset({ scratchParent: parent, fsImpl });
    await errorCode(failed.putStream('bad-write', Readable.from([Buffer.from('x')]), expected(Buffer.from('x'))), 'RESTORE_DATASET_IO_FAILED');
    expect((await failed.close()).cleanupComplete).toBe(true);
  }
});

test('a stream started on a closed store is cancelled and cannot create an entry', async () => {
  const store = await createStore();
  expect((await store.close()).cleanupComplete).toBe(true);
  const incoming = Readable.from([Buffer.from('late')]);
  await errorCode(store.putStream('late', incoming, expected(Buffer.from('late'))), 'RESTORE_CANCELLED');
  expect(incoming.closed).toBe(true);
  expect(() => store.get('late')).toThrow(expect.objectContaining({ code: 'RESTORE_DATASET_IO_FAILED' }));
});

test('a reentrant close after root validation prevents allocation and publication', async () => {
  const parent = scratch();
  let store;
  let closePromise;
  let arm = false;
  const fsImpl = { ...fs, realpathSync(file) {
    const result = fs.realpathSync(file);
    if (arm && path.basename(file).startsWith('prepared-')) {
      arm = false;
      closePromise = store.close();
    }
    return result;
  } };
  store = await createPreparedRestoreDataset({ scratchParent: parent, fsImpl });
  arm = true;
  await errorCode(store.putStream('close-before-open', Readable.from([Buffer.from('x')]), expected(Buffer.from('x'))), 'RESTORE_CANCELLED');
  expect((await closePromise).cleanupComplete).toBe(true);
  expect(fs.readdirSync(parent)).toEqual([]);
});

test('failed streaming allocation preserves a foreign file replacement and never removes its payload', async () => {
  const parent = scratch();
  const foreign = path.join(root, 'foreign-stream-target');
  fs.writeFileSync(foreign, 'foreign bytes');
  let allocated;
  const fsImpl = { ...fs,
    openSync(file, ...args) {
      const fd = fs.openSync(file, ...args);
      if (file.endsWith('.bin')) allocated = file;
      return fd;
    },
    writeSync() {
      fs.unlinkSync(allocated);
      fs.symlinkSync(foreign, allocated);
      throw Object.assign(new Error('private write error'), { code: 'EIO' });
    }
  };
  const store = await createPreparedRestoreDataset({ scratchParent: parent, fsImpl });
  const error = await store.putStream('swapped', Readable.from([Buffer.from('payload')]), expected(Buffer.from('payload')))
    .catch(caught => caught);
  expect(error.code).toBe('RESTORE_DATASET_IO_FAILED');
  expect(error.cleanup).toMatchObject({ cleanupComplete: false, retainedPaths: [allocated] });
  expect(fs.lstatSync(allocated).isSymbolicLink()).toBe(true);
  expect(fs.readFileSync(foreign, 'utf8')).toBe('foreign bytes');
  await store.close();
});

test('root replacement during a streaming write is retained instead of deleting the replacement root', async () => {
  const parent = scratch();
  let subroot;
  let swapped = false;
  const fsImpl = { ...fs,
    mkdirSync(directory, ...args) {
      const result = fs.mkdirSync(directory, ...args);
      if (path.basename(directory).startsWith('prepared-')) subroot = directory;
      return result;
    },
    writeSync() {
      if (!swapped) {
        swapped = true;
        fs.renameSync(subroot, `${subroot}.owned`);
        fs.mkdirSync(subroot, { mode: 0o700 });
      }
      throw Object.assign(new Error('private write error'), { code: 'EIO' });
    }
  };
  const store = await createPreparedRestoreDataset({ scratchParent: parent, fsImpl });
  const error = await store.putStream('root-swap', Readable.from([Buffer.from('payload')]), expected(Buffer.from('payload')))
    .catch(caught => caught);
  expect(error.code).toBe('RESTORE_DATASET_IO_FAILED');
  expect(fs.lstatSync(subroot).isDirectory()).toBe(true);
  expect(fs.readdirSync(subroot)).toEqual([]);
  expect(fs.existsSync(`${subroot}.owned`)).toBe(true);
  expect((await store.close()).cleanupComplete).toBe(false);
});

test('empty settlement waits immediately and active close promises coalesce', async () => {
  const { waitForPreparedOperations } = require('../lib/restore-prepared-stream');
  await expect(waitForPreparedOperations([])).resolves.toBe(true);

  const store = await createStore();
  const incoming = new PassThrough();
  const pending = store.putStream('coalesced', incoming, expected(Buffer.from('never supplied')));
  const firstClose = store.close();
  const secondClose = store.close();
  await expect(pending).rejects.toHaveProperty('code', 'RESTORE_CANCELLED');
  await expect(firstClose).resolves.toMatchObject({ quiescent: true, cleanupComplete: true });
  await expect(secondClose).resolves.toMatchObject({ quiescent: true, cleanupComplete: true });
});

test('copy admission rechecks cancellation after a readable yields but before the first output write', async () => {
  const { observePreparedReadable, copyPreparedReadableToDescriptor } = require('../lib/restore-prepared-stream');
  const bytes = Buffer.from('not published'), readable = Readable.from([bytes]);
  const observation = observePreparedReadable(readable), write = jest.fn();
  await expect(copyPreparedReadableToDescriptor({ observation, fsImpl: { writeSync: write }, fd: -1,
    ...expected(bytes), maxFileBytes: 1024, maxTotalBytes: 1024, currentTotalBytes: 0,
    shouldCancel: () => true, makeError: code => Object.assign(new Error('Safe cancellation.'), { code }) }))
    .rejects.toHaveProperty('code', 'RESTORE_CANCELLED');
  await observation.settled;
  expect(write).not.toHaveBeenCalled(); expect(readable.closed).toBe(true);
});

test('pre-aborted store signal cancels an already-open input and does not leak its reason', async () => {
  const controller = new AbortController();
  const privateReason = 'synthetic passphrase-like cancellation reason';
  const store = await createStore({ signal: controller.signal });
  const incoming = Readable.from([Buffer.from('payload')]);
  controller.abort(privateReason);
  const error = await store.putStream('aborted', incoming, expected(Buffer.from('payload'))).catch(caught => caught);
  expect(error.code).toBe('RESTORE_CANCELLED');
  expect(error.message).not.toContain(privateReason);
  expect(error.cause).toBeUndefined();
  expect(incoming.closed).toBe(true);
  expect((await store.close()).cleanupComplete).toBe(true);
});

test('abort during first source read is projected before any input byte is published', async () => {
  const controller = new AbortController();
  const reason = 'synthetic private abort reason';
  const store = await createStore({ signal: controller.signal });
  let emitted = false;
  const incoming = new Readable({
    read() {
      if (emitted) return;
      emitted = true;
      controller.abort(reason);
      this.push(Buffer.from('not published'));
      this.push(null);
    }
  });
  const error = await store.putStream('aborted-in-read', incoming, expected(Buffer.from('not published')))
    .catch(caught => caught);
  expect(error.code).toBe('RESTORE_CANCELLED');
  expect(error.message).not.toContain(reason);
  expect(error.cause).toBeUndefined();
  expect(() => store.get('aborted-in-read')).toThrow(expect.objectContaining({ code: 'RESTORE_DATASET_IO_FAILED' }));
  expect((await store.close()).cleanupComplete).toBe(true);
});

test('store-close cancellation is checked between 64 KiB writes of an oversized input chunk', async () => {
  const parent = scratch();
  let store;
  let closePromise;
  const baseWrite = fs.writeSync.bind(fs);
  const fsImpl = { ...fs, writeSync(fd, ...args) {
    const written = baseWrite(fd, ...args);
    if (!closePromise) closePromise = store.close();
    return written;
  } };
  store = await createPreparedRestoreDataset({ scratchParent: parent, fsImpl });
  const bytes = Buffer.alloc(2 * 65536, 0x72);
  await errorCode(store.putStream('close-mid-chunk', Readable.from([bytes]), expected(bytes)), 'RESTORE_CANCELLED');
  expect((await closePromise).cleanupComplete).toBe(true);
  expect(fs.readdirSync(parent)).toEqual([]);
});
