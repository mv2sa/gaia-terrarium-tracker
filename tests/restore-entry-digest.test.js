'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { createHash } = require('crypto');
const { createZipBuffer } = require('../lib/archive-helper');
const { hashRestoreEntry, listRestoreEntries } = require('../lib/restore-archive-source');
const { openEncryptedRestoreDataset } = require('../lib/restore-encrypted-dataset');
const { createEncryptedFixture, sha256 } = require('./helpers/blue-whale-c06b-fixture');

let root;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'restore-entry-digest-'));
  fs.chmodSync(root, 0o700);
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

test('plain sources use the injected reader with unchanged arguments and return its byte digest', async () => {
  const source = { kind: 'ordinary-archive' };
  const bytes = Buffer.from('known plain archive bytes');
  const options = { limits: { maxEntryBytes: 1234 }, marker: 'same-options' };
  const fallback = jest.fn(async () => bytes);

  await expect(hashRestoreEntry(source, 'notes/habitat/config.json', options, fallback)).resolves.toEqual({
    size: bytes.length,
    sha256: createHash('sha256').update(bytes).digest('hex')
  });
  expect(fallback).toHaveBeenCalledWith(source, 'notes/habitat/config.json', options);
});

test('default entry listing preserves plain ZIP fallback and verified encrypted inventory behavior', async () => {
  const zip = await createZipBuffer([{ name: 'known.txt', buffer: Buffer.from('plain listing') }]);
  await expect(listRestoreEntries(zip.buffer)).resolves.toEqual(expect.arrayContaining([
    expect.objectContaining({ name: 'known.txt' })
  ]));

  const fixture = await createEncryptedFixture(root);
  const source = await openEncryptedRestoreDataset(fixture.options);
  await expect(listRestoreEntries(source)).resolves.toBe(source.entries);
  await expect(source.close()).resolves.toMatchObject({ quiescent: true, cleanupComplete: true, retainedPaths: [] });
});

test('verified encrypted entries are hashed incrementally without an entry-sized Buffer allocation', async () => {
  const fixture = await createEncryptedFixture(root, { photoBytes: 1024 * 1024 });
  const source = await openEncryptedRestoreDataset(fixture.options);
  const name = 'notes/habitat/photos/generated.jpg';
  const knownBytes = fixture.known.get(name);
  expect(source.entries.some(entry => entry.name === name)).toBe(true);

  const originalAlloc = Buffer.alloc;
  const allocationSpy = jest.spyOn(Buffer, 'alloc');
  try {
    const digest = await hashRestoreEntry(source, name);
    expect(digest).toEqual({ size: knownBytes.length, sha256: sha256(knownBytes) });
    expect(allocationSpy).toHaveBeenCalled();
    expect(allocationSpy.mock.calls.every(([size]) => size < knownBytes.length)).toBe(true);
  } finally {
    allocationSpy.mockRestore();
    await source.close();
  }
});

test('corrupt stored content and a closed dataset both refuse a digest', async () => {
  const fixture = await createEncryptedFixture(root);
  const source = await openEncryptedRestoreDataset(fixture.options);
  const name = 'notes/habitat/config.json';
  const index = source.entries.findIndex(entry => entry.name === name);
  const quarantine = fs.readdirSync(fixture.scratchParent).find(entry => entry.startsWith('encrypted-restore-'));
  const payloadPath = path.join(fixture.scratchParent, quarantine, String(index).padStart(6, '0'));
  fs.writeFileSync(payloadPath, Buffer.alloc(fixture.known.get(name).length, 0x78));

  await expect(hashRestoreEntry(source, name)).rejects.toHaveProperty('code', 'RESTORE_DATASET_IO_FAILED');
  await expect(source.close()).resolves.toMatchObject({ quiescent: true, cleanupComplete: true, retainedPaths: [] });
  await expect(hashRestoreEntry(source, name)).rejects.toHaveProperty('code', 'RESTORE_DATASET_IO_FAILED');
});

test('pre-aborted stream digest fails closed without exposing the abort reason', async () => {
  const fixture = await createEncryptedFixture(root);
  const source = await openEncryptedRestoreDataset(fixture.options);
  const controller = new AbortController();
  const secretReason = fixture.passphrase;
  controller.abort(secretReason);

  const error = await hashRestoreEntry(source, 'notes/habitat/config.json', { signal: controller.signal })
    .catch(caught => caught);
  expect(error).toMatchObject({ code: 'RESTORE_CANCELLED' });
  expect(JSON.stringify(error)).not.toContain(secretReason);
  await expect(source.close()).resolves.toMatchObject({ quiescent: true, cleanupComplete: true, retainedPaths: [] });
});

test('hash initialization failure destroys and settles the opened entry stream before preserving the error', async () => {
  const fixture = await createEncryptedFixture(root);
  const source = await openEncryptedRestoreDataset(fixture.options);
  const hashSetupError = new Error('injected digest initialization failure');
  const originalCreateHash = crypto.createHash;
  let calls = 0;
  jest.spyOn(crypto, 'createHash').mockImplementation((...args) => {
    calls += 1;
    if (calls === 3) throw hashSetupError;
    return originalCreateHash(...args);
  });

  try {
    await expect(hashRestoreEntry(source, 'notes/habitat/config.json')).rejects.toBe(hashSetupError);
    expect(calls).toBe(3);
    await expect(source.close()).resolves.toMatchObject({ quiescent: true, cleanupComplete: true, retainedPaths: [] });
  } finally {
    crypto.createHash.mockRestore();
  }
});

test('a stream close failure after EOF rejects the digest and retains the unsettled source allocation', async () => {
  const fixture = await createEncryptedFixture(root, { photoBytes: 1024 * 1024 });
  const secretSentinel = fixture.passphrase;
  let targetPath;
  let armed = false;
  let injectedCloseFailure = false;
  const fsImpl = {
    ...fs,
    closeSync(fd) {
      let descriptorPath;
      try { descriptorPath = fs.readlinkSync(`/proc/self/fd/${fd}`); } catch (_) {}
      const inject = armed && descriptorPath === targetPath;
      fs.closeSync(fd);
      if (inject) {
        armed = false;
        injectedCloseFailure = true;
        throw new Error(secretSentinel);
      }
    }
  };
  const source = await openEncryptedRestoreDataset({ ...fixture.options, fsImpl });
  const name = 'notes/habitat/photos/generated.jpg';
  const index = source.entries.findIndex(entry => entry.name === name);
  const quarantine = fs.readdirSync(fixture.scratchParent).find(entry => entry.startsWith('encrypted-restore-'));
  targetPath = path.join(fixture.scratchParent, quarantine, String(index).padStart(6, '0'));
  armed = true;

  const error = await hashRestoreEntry(source, name).catch(caught => caught);
  expect(injectedCloseFailure).toBe(true);
  expect(error).toMatchObject({ code: 'RESTORE_DATASET_UNSETTLED' });
  expect(error.cause).toBeUndefined();
  expect(error.errors).toBeUndefined();
  expect(JSON.stringify(error)).not.toContain(secretSentinel);
  await expect(source.close()).resolves.toMatchObject({
    quiescent: false,
    cleanupComplete: false,
    retainedPaths: [quarantine && path.join(fixture.scratchParent, quarantine)]
  });
});
