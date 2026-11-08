'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { openEncryptedRestoreDataset } = require('../lib/restore-encrypted-dataset');
const { createQuarantine } = require('../lib/restore-encrypted-dataset-io');
const { createEncryptedFixture, sha256 } = require('./helpers/blue-whale-c06b-fixture');
const { loadPinnedNativeZip } = require('../lib/backup-encrypted-zip');

let root;
let fixture;

beforeEach(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'c06b-deferred-flush-'));
  fs.chmodSync(root, 0o700);
  fixture = await createEncryptedFixture(root, { photoBytes: 512 });
});

afterEach(() => {
  jest.restoreAllMocks();
  fs.rmSync(root, { recursive: true, force: true });
});

function payloadPath(file) {
  return typeof file === 'string' && /^\d{6}$/.test(path.basename(file)) &&
    path.basename(path.dirname(file)).startsWith('encrypted-restore-');
}

function measuredFs(archivePath, hooks = {}) {
  const state = {
    sourceFd: undefined,
    sourceClosed: false,
    payloadFiles: new Set(),
    flushFds: new Set(),
    maxFlushFds: 0,
    fsyncEvents: []
  };
  const fsImpl = {
    ...fs,
    openSync(file, flags, ...rest) {
      const fd = fs.openSync(file, flags, ...rest);
      if (archivePath && file === archivePath) state.sourceFd = fd;
      if (payloadPath(file)) {
        state.payloadFiles.add(file);
        if (Number.isInteger(flags) && (flags & fs.constants.O_WRONLY) === 0) {
          state.flushFds.add(fd);
          state.maxFlushFds = Math.max(state.maxFlushFds, state.flushFds.size);
        }
      }
      return fd;
    },
    closeSync(fd) {
      const wasFlushFd = state.flushFds.has(fd);
      const result = fs.closeSync(fd);
      state.flushFds.delete(fd);
      if (fd === state.sourceFd) state.sourceClosed = true;
      if (wasFlushFd && hooks.throwAfterFlushClose) {
        throw Object.assign(new Error('flush descriptor close failure'), { code: 'EIO' });
      }
      return result;
    },
    readSync(fd, buffer, offset, length, position) {
      const count = fs.readSync(fd, buffer, offset, length, position);
      if (hooks.corruptFlushRead && state.flushFds.has(fd) && count > 0) {
        hooks.corruptFlushRead(buffer, offset, count, state);
      }
      return count;
    },
    fsyncSync(fd) {
      state.fsyncEvents.push({ decodedEntries: hooks.decodedEntries?.() || 0, sourceClosed: state.sourceClosed });
      if (hooks.fsyncSync) return hooks.fsyncSync(fd, state);
      return fs.fsyncSync(fd);
    }
  };
  return { fsImpl, state };
}

function decoderHook(onDecoded) {
  const zip = loadPinnedNativeZip();
  let decodedEntries = 0;
  return {
    decodedCount: () => decodedEntries,
    loadZip: () => ({
      ...zip,
      ZipReader: class extends zip.ZipReader {
        async *getEntriesGenerator(...args) {
          for await (const entry of super.getEntriesGenerator(...args)) {
            const getData = entry.getData.bind(entry);
            entry.getData = async (...getArgs) => {
              const result = await getData(...getArgs);
              decodedEntries++;
              onDecoded?.({ entryCount: decodedEntries, entryName: entry.filename });
              return result;
            };
            yield entry;
          }
        }
      }
    })
  };
}

function writeQuarantinePayload(quarantine, bytes) {
  const { item, fd } = quarantine.createFile();
  let offset = 0;
  while (offset < bytes.length) {
    const written = fs.writeSync(fd, bytes, offset, bytes.length - offset, offset);
    if (!Number.isInteger(written) || written <= 0) throw new Error('test setup short write');
    offset += written;
  }
  const digest = crypto.createHash('sha256').update(bytes).digest('hex');
  quarantine.capture(item, fd, bytes.length, digest);
  quarantine.closeFd(fd);
  return item;
}

test('all encrypted entries and source descriptors settle before per-file fsync and handle return', async () => {
  const decoded = decoderHook();
  const observed = measuredFs(fixture.options.archivePath, { decodedEntries: decoded.decodedCount });
  const source = await openEncryptedRestoreDataset({
    ...fixture.options,
    fsImpl: observed.fsImpl,
    loadZip: decoded.loadZip
  });

  expect(decoded.decodedCount()).toBe(source.entries.length);
  expect(observed.state.fsyncEvents).toHaveLength(source.entries.length);
  expect(observed.state.fsyncEvents.every(event =>
    event.decodedEntries === source.entries.length && event.sourceClosed === true
  )).toBe(true);
  expect(observed.state.maxFlushFds).toBeLessThanOrEqual(1);
  for (const [name, bytes] of fixture.known) expect(await source.readEntryBuffer(name)).toEqual(bytes);
  await expect(source.close()).resolves.toMatchObject({ quiescent: true, cleanupComplete: true });
  expect(fs.readdirSync(fixture.scratchParent)).toEqual([]);
});

test.each([
  ['ENOSPC', 'RESTORE_DISK_FULL'],
  ['EIO', 'RESTORE_DATASET_IO_FAILED']
])('late flush failure after authentication is projected safely: %s', async (systemCode, expectedCode) => {
  const decoded = decoderHook();
  const observed = measuredFs(fixture.options.archivePath, {
    decodedEntries: decoded.decodedCount,
    fsyncSync() { throw Object.assign(new Error('private flush failure'), { code: systemCode }); }
  });
  const sentinel = path.join(root, 'target-sentinel.bin');
  fs.writeFileSync(sentinel, 'unchanged target');
  const error = await openEncryptedRestoreDataset({
    ...fixture.options,
    fsImpl: observed.fsImpl,
    loadZip: decoded.loadZip
  }).catch(value => value);

  expect(error.code).toBe(expectedCode);
  expect(error.message).not.toContain('private flush failure');
  expect(decoded.decodedCount()).toBe(fixture.known.size + 1);
  expect(observed.state.fsyncEvents).toHaveLength(1);
  expect(observed.state.fsyncEvents[0]).toEqual({ decodedEntries: fixture.known.size + 1, sourceClosed: true });
  expect(error.cleanup).toMatchObject({ quiescent: true, cleanupComplete: true });
  expect(fs.readFileSync(sentinel, 'utf8')).toBe('unchanged target');
  expect(fs.readdirSync(fixture.scratchParent)).toEqual([]);
});

test.each(['wrong-key', 'damaged-authentication'])('authentication failure never reaches deferred flush: %s', async mode => {
  let options = { ...fixture.options };
  if (mode === 'wrong-key') options.passphrase = 'wrong independent material';
  else {
    const bytes = fs.readFileSync(fixture.options.archivePath);
    const signature = Buffer.from([0x50, 0x4b, 0x03, 0x04]);
    let offset = bytes.indexOf(signature), last = offset;
    while (offset >= 0) { last = offset; offset = bytes.indexOf(signature, offset + 4); }
    const payload = last + 30 + bytes.readUInt16LE(last + 26) + bytes.readUInt16LE(last + 28);
    bytes[payload + 18] ^= 1;
    const archivePath = path.join(root, 'late-damaged-ciphertext.zip');
    fs.writeFileSync(archivePath, bytes, { mode: 0o600 });
    options = { ...options, archivePath, expectedSha256: sha256(bytes), expectedSize: bytes.length };
  }
  let fsyncCalls = 0;
  const fsImpl = { ...fs, fsyncSync() { fsyncCalls++; } };
  const error = await openEncryptedRestoreDataset({ ...options, fsImpl }).catch(value => value);
  expect(error.code).toBe('RESTORE_AUTHENTICATION_FAILED');
  expect(fsyncCalls).toBe(0);
  expect(fs.readdirSync(fixture.scratchParent)).toEqual([]);
  const rightKeyControl = await openEncryptedRestoreDataset({ ...fixture.options, fsImpl: { ...fs, fsyncSync() {} } });
  await rightKeyControl.close();
});

test('flush descriptor close-then-throw fences cleanup and preserves primary ENOSPC', async () => {
  const decoded = decoderHook();
  const observed = measuredFs(fixture.options.archivePath, {
    decodedEntries: decoded.decodedCount,
    fsyncSync() { throw Object.assign(new Error('primary disk fault'), { code: 'ENOSPC' }); },
    throwAfterFlushClose: true
  });
  const error = await openEncryptedRestoreDataset({
    ...fixture.options,
    fsImpl: observed.fsImpl,
    loadZip: decoded.loadZip
  }).catch(value => value);

  expect(error.code).toBe('RESTORE_DISK_FULL');
  expect(error.message).not.toContain('primary disk fault');
  expect(error.cleanup).toMatchObject({ quiescent: false, cleanupComplete: false });
  expect(error.cleanup.retainedPaths).toHaveLength(1);
  expect(fs.existsSync(error.cleanup.retainedPaths[0])).toBe(true);
  expect(observed.state.maxFlushFds).toBe(1);
  expect(observed.state.flushFds.size).toBe(0);
});

test('flush digest mismatch with unchanged metadata fails before fsync and cleans owned files', async () => {
  let corrupted = false;
  const observed = measuredFs(fixture.options.archivePath, {
    corruptFlushRead(buffer, offset, count) {
      if (!corrupted) { buffer[offset] ^= 0x1; corrupted = true; }
    }
  });
  const error = await openEncryptedRestoreDataset({ ...fixture.options, fsImpl: observed.fsImpl }).catch(value => value);
  expect(corrupted).toBe(true);
  expect(error.code).toBe('RESTORE_DATASET_IO_FAILED');
  expect(observed.state.fsyncEvents).toHaveLength(0);
  expect(error.cleanup).toMatchObject({ quiescent: true, cleanupComplete: true });
  expect(fs.readdirSync(fixture.scratchParent)).toEqual([]);
});

test.each(['same-inode', 'foreign-file', 'replacement-root'])('flush revalidates quarantine ownership: %s', async mode => {
  const decoded = decoderHook(({ entryCount }) => {
    if (entryCount !== fixture.known.size + 1) return;
    const payloads = [...observed.state.payloadFiles];
    const first = payloads[0];
    if (mode === 'same-inode') {
      const bytes = fs.readFileSync(first);
      bytes[0] ^= 0x1;
      fs.writeFileSync(first, bytes);
      const future = new Date(Date.now() + 5000);
      fs.utimesSync(first, future, future);
    } else if (mode === 'foreign-file') {
      fs.renameSync(first, `${first}.owned`);
      fs.writeFileSync(first, 'foreign payload', { mode: 0o600 });
    } else {
      const originalRoot = path.dirname(first);
      fs.renameSync(originalRoot, `${originalRoot}.original`);
      fs.mkdirSync(originalRoot, { mode: 0o700 });
      fs.chmodSync(originalRoot, 0o700);
    }
  });
  const observed = measuredFs(fixture.options.archivePath, { decodedEntries: decoded.decodedCount });
  // The decoder hook observes `observed` only after it is initialized.
  const error = await openEncryptedRestoreDataset({
    ...fixture.options,
    fsImpl: observed.fsImpl,
    loadZip: decoded.loadZip
  }).catch(value => value);

  expect(error.code).toBe('RESTORE_DATASET_IO_FAILED');
  expect(observed.state.fsyncEvents).toHaveLength(0);
  if (mode === 'foreign-file') {
    const foreign = [...observed.state.payloadFiles].find(file => fs.existsSync(file) &&
      fs.readFileSync(file, 'utf8') === 'foreign payload');
    expect(foreign).toBeDefined();
    expect(fs.statSync(foreign).mode & 0o777).toBe(0o600);
    expect(error.cleanup.cleanupComplete).toBe(false);
  } else if (mode === 'replacement-root') {
    const rootPath = [...observed.state.payloadFiles].map(file => path.dirname(file))[0];
    expect(fs.existsSync(rootPath)).toBe(true);
    expect(fs.existsSync(`${rootPath}.original`)).toBe(true);
    expect(error.cleanup.cleanupComplete).toBe(false);
  } else {
    expect(error.cleanup.cleanupComplete).toBe(true);
  }
});

test('abort during yielded per-file pass stops remaining flushes and cleans owned files', async () => {
  const controller = new AbortController();
  const decoded = decoderHook();
  const observed = measuredFs(fixture.options.archivePath, {
    decodedEntries: decoded.decodedCount,
    fsyncSync(fd) {
      fs.fsyncSync(fd);
      if (observed.state.fsyncEvents.length === 1) {
        setImmediate(() => controller.abort('private abort reason'));
      }
    }
  });
  const error = await openEncryptedRestoreDataset({
    ...fixture.options,
    signal: controller.signal,
    fsImpl: observed.fsImpl,
    loadZip: decoded.loadZip
  }).catch(value => value);
  expect(error.code).toBe('RESTORE_CANCELLED');
  expect(error.message).not.toContain('private abort reason');
  expect(observed.state.fsyncEvents).toHaveLength(1);
  expect(error.cleanup).toMatchObject({ quiescent: true, cleanupComplete: true });
  expect(fs.readdirSync(fixture.scratchParent)).toEqual([]);
});

test('concurrent quarantine close waits for the owned flush and then removes files', async () => {
  let releaseFirstFlush;
  const firstFlush = new Promise(resolve => { releaseFirstFlush = resolve; });
  let fsyncCalls = 0;
  const fsImpl = {
    ...fs,
    fsyncSync(fd) {
      fsyncCalls++;
      fs.fsyncSync(fd);
      if (fsyncCalls === 1) releaseFirstFlush();
    }
  };
  const quarantine = createQuarantine(fixture.scratchParent, fsImpl);
  writeQuarantinePayload(quarantine, Buffer.from('first payload'));
  writeQuarantinePayload(quarantine, Buffer.from('second payload'));
  expect(fsyncCalls).toBe(0);

  const flushing = quarantine.flushAll();
  expect(quarantine.flushAll()).toBe(flushing);
  await firstFlush;
  const closing = quarantine.close();
  const flushError = await flushing.catch(error => error);
  const closeOutcome = await closing;

  expect(flushError.code).toBe('RESTORE_CANCELLED');
  expect(fsyncCalls).toBe(1);
  expect(closeOutcome).toMatchObject({ quiescent: true, cleanupComplete: true });
  expect(fs.existsSync(quarantine.root)).toBe(false);
});

test('a closed quarantine refuses a later flush pass safely', async () => {
  const quarantine = createQuarantine(fixture.scratchParent, fs);
  expect(await quarantine.close()).toMatchObject({ quiescent: true, cleanupComplete: true });
  await expect(quarantine.flushAll()).rejects.toHaveProperty('code', 'RESTORE_CANCELLED');
});
