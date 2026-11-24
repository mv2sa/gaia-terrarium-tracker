'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { openEncryptedRestoreDataset, isEncryptedRestoreDataset } = require('../lib/restore-encrypted-dataset');
const { createEncryptedFixture, rewriteSmallFixture, sha256 } = require('./helpers/blue-whale-c06b-fixture');
const { loadPinnedNativeZip } = require('../lib/backup-encrypted-zip');
const { validateSelectiveManifest } = require('../lib/backup-manifest-v2-validation');
const { createQuarantine, datasetLimits, checkDatasetSignal, privateDirectory, hashDescriptor,
  projectDatasetFailure } = require('../lib/restore-encrypted-dataset-io');

let root, fixture;
beforeEach(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'c06b-reader-')); fs.chmodSync(root, 0o700);
  fixture = await createEncryptedFixture(root);
});
afterEach(() => { jest.restoreAllMocks(); fs.rmSync(root, { recursive: true, force: true }); });

test('real API archive authenticates all entries and recovers independently known bytes', async () => {
  const source = await openEncryptedRestoreDataset(fixture.options);
  expect(isEncryptedRestoreDataset(source)).toBe(true);
  expect(isEncryptedRestoreDataset({ ...source })).toBe(false);
  for (const [name, bytes] of fixture.known) expect(await source.readEntryBuffer(name)).toEqual(bytes);
  expect(source.entries.length).toBe(fixture.known.size + 1);
  expect(source.totalBytes).toBe(source.entries.reduce((sum, item) => sum + item.uncompressedSize, 0));
  expect(sha256(await source.readEntryBuffer('backup-manifest.json'))).toBe(source.manifestSha256);
  expect(source.archiveSha256).toBe(fixture.options.expectedSha256);
  expect(JSON.stringify(source)).not.toContain(fixture.passphrase);
  const stream = await source.openEntryReadStream('notes/habitat/config.json');
  const chunks = []; for await (const bytes of stream) chunks.push(bytes);
  expect(Buffer.concat(chunks)).toEqual(fixture.known.get('notes/habitat/config.json'));
  await expect(source.close()).resolves.toEqual({ quiescent: true, cleanupComplete: true, retainedPaths: [] });
  await expect(source.close()).resolves.toHaveProperty('cleanupComplete', true);
  await expect(source.readEntryBuffer('notes/habitat/config.json')).rejects.toHaveProperty('code', 'RESTORE_DATASET_IO_FAILED');
  expect(fs.readdirSync(fixture.scratchParent)).toEqual([]);
});

test.each([undefined, null, '', 'short', 'x'.repeat(1025), 'x'.repeat(16) + '\n', 42])('rejects missing/invalid material without allocation: %#', async passphrase => {
  await expect(openEncryptedRestoreDataset({ ...fixture.options, passphrase })).rejects.toHaveProperty('code',
    passphrase == null || passphrase === '' ? 'RESTORE_PASSPHRASE_REQUIRED' : 'RESTORE_PASSPHRASE_INVALID');
  expect(fs.readdirSync(fixture.scratchParent)).toEqual([]);
});

test('wrong-key refusal has a same-archive right-key control and no plaintext leftovers', async () => {
  const error = await openEncryptedRestoreDataset({ ...fixture.options, passphrase: 'wrong independent material' }).catch(error => error);
  expect(error.code).toBe('RESTORE_AUTHENTICATION_FAILED');
  expect(error.cleanup).toMatchObject({ quiescent: true, cleanupComplete: true });
  expect(JSON.stringify(error)).not.toContain(fixture.passphrase);
  const source = await openEncryptedRestoreDataset(fixture.options); await source.close();
  expect(fs.readdirSync(fixture.scratchParent)).toEqual([]);
});

test('late payload damage with its own upload hash reaches authentication, not upload mismatch', async () => {
  const bytes = fs.readFileSync(fixture.options.archivePath);
  const signature = Buffer.from([0x50, 0x4b, 0x03, 0x04]);
  let offset = bytes.indexOf(signature), last = offset;
  while (offset >= 0) { last = offset; offset = bytes.indexOf(signature, offset + 4); }
  const payload = last + 30 + bytes.readUInt16LE(last + 26) + bytes.readUInt16LE(last + 28);
  bytes[payload + 18] ^= 1;
  const archivePath = path.join(root, 'damaged.zip'); fs.writeFileSync(archivePath, bytes, { mode: 0o600 });
  const options = { ...fixture.options, archivePath, expectedSha256: sha256(bytes), expectedSize: bytes.length };
  await expect(openEncryptedRestoreDataset(options)).rejects.toMatchObject({ code: 'RESTORE_AUTHENTICATION_FAILED',
    cleanup: { cleanupComplete: true } });
  expect(fs.readdirSync(fixture.scratchParent)).toEqual([]);
});

test.each(['missing', 'extra', 'wrong-hash', 'mixed', 'zipcrypto', 'aes128'])('rejects complete-set/encryption violation: %s', async mode => {
  const options = await rewriteSmallFixture(fixture, rows => {
    if (mode === 'missing') return rows.filter(row => row.name !== 'notes/habitat/config.json');
    if (mode === 'extra') return [...rows, { name: 'unmanifested.txt', bytes: Buffer.from('not authorized') }];
    if (mode === 'wrong-hash') return rows.map(row => row.name === 'notes/habitat/config.json' ? { ...row, bytes: Buffer.from('{"temperature":99}') } : row);
    return rows;
  }, mode === 'mixed' ? { password: undefined } : mode === 'zipcrypto' ? { zipCrypto: true } : mode === 'aes128' ? { encryptionStrength: 1 } : {});
  await expect(openEncryptedRestoreDataset(options)).rejects.toHaveProperty('code',
    ['mixed', 'zipcrypto', 'aes128'].includes(mode) ? 'RESTORE_ENCRYPTION_UNSUPPORTED' : 'RESTORE_ARCHIVE_INVALID');
  expect(fs.readdirSync(fixture.scratchParent)).toEqual([]);
});

test.each([{ maxEntries: 1 }, { maxEntryBytes: 1 }, { maxTotalBytes: 1 }, { maxCipherBytes: 1 },
  { maxEntries: 5001 }, { maxTotalBytes: -1 }, { maxEntryBytes: 0.1 }])('enforces only-lower limits %#', async limits => {
  await expect(openEncryptedRestoreDataset({ ...fixture.options, limits })).rejects.toHaveProperty('code', 'RESTORE_LIMIT_EXCEEDED');
  expect(fs.readdirSync(fixture.scratchParent)).toEqual([]);
});

test('pre-abort does not leak its reason or allocate a dataset', async () => {
  const controller = new AbortController(); controller.abort(fixture.passphrase);
  await expect(openEncryptedRestoreDataset({ ...fixture.options, signal: controller.signal })).rejects.toHaveProperty('code', 'RESTORE_CANCELLED');
  expect(fs.readdirSync(fixture.scratchParent)).toEqual([]);
});

test('all authority payloads are authenticated and inventoried without SQLite or activation', async () => {
  const child = path.join(root, 'authority'); fs.mkdirSync(child, { mode: 0o700 });
  const authority = await createEncryptedFixture(child, { authority: true });
  const source = await openEncryptedRestoreDataset(authority.options);
  for (const [name, expected] of authority.prepared.expected) {
    const bytes = await source.readEntryBuffer(name);
    expect({ size: bytes.length, sha256: sha256(bytes) }).toEqual(expected);
  }
  await source.close();
});

test('close cancels a held consumer and observes close before deleting its payload', async () => {
  const source = await openEncryptedRestoreDataset(fixture.options);
  const stream = await source.openEntryReadStream('notes/habitat/config.json');
  const errors = []; stream.on('error', error => errors.push(error));
  await expect(source.close()).resolves.toHaveProperty('quiescent', true);
  expect(stream.closed).toBe(true);
  expect(errors[0]).toHaveProperty('code', 'RESTORE_CANCELLED');
  expect(fs.readdirSync(fixture.scratchParent)).toEqual([]);
});

test.each(['validate', 'stat', 'validate-and-cleanup'])('setup failure preserves exact owned allocation evidence: %s', async mode => {
  const foreign = path.join(fixture.scratchParent, 'foreign'); fs.mkdirSync(foreign, { mode: 0o700 });
  let first = true;
  const fsImpl = { ...fs,
    realpathSync(file) {
      if (mode.startsWith('validate') && first && path.basename(file).startsWith('encrypted-restore-')) {
        first = false; throw new Error(fixture.passphrase);
      }
      return fs.realpathSync(file);
    },
    lstatSync(file) {
      if (mode === 'stat' && first && path.basename(file).startsWith('encrypted-restore-')) {
        first = false; throw new Error(fixture.passphrase);
      }
      return fs.lstatSync(file);
    },
    rmdirSync(file) { if (mode === 'validate-and-cleanup') throw new Error(fixture.passphrase); return fs.rmdirSync(file); }
  };
  const error = await openEncryptedRestoreDataset({ ...fixture.options, fsImpl }).catch(error => error);
  expect(error.code).toBe('RESTORE_DATASET_IO_FAILED');
  expect(error.cleanup).toMatchObject({ quiescent: true, cleanupComplete: mode === 'validate' });
  expect(error.cleanup.retainedPaths).toEqual(mode === 'validate' ? [] : [
    path.join(fixture.scratchParent, fs.readdirSync(fixture.scratchParent).find(name => name.startsWith('encrypted-restore-')))
  ]);
  expect(fs.statSync(foreign).isDirectory()).toBe(true); expect(JSON.stringify(error)).not.toContain(fixture.passphrase);
});

test('ENOSPC plus owned payload close uncertainty preserves disk-full classification', async () => {
  const owned = new Set();
  const fsImpl = { ...fs,
    openSync(file, ...args) { const fd = fs.openSync(file, ...args); if (file.includes('encrypted-restore-')) owned.add(fd); return fd; },
    writeSync(fd, ...args) { if (owned.has(fd)) throw Object.assign(new Error(fixture.passphrase), { code: 'ENOSPC' }); return fs.writeSync(fd, ...args); },
    closeSync(fd) { fs.closeSync(fd); if (owned.delete(fd)) throw new Error(fixture.passphrase); }
  };
  const error = await openEncryptedRestoreDataset({ ...fixture.options, fsImpl }).catch(error => error);
  expect(error.code).toBe('RESTORE_DISK_FULL'); expect(error.cleanup).toMatchObject({ quiescent: false, cleanupComplete: false });
  expect(error.cleanup.retainedPaths).toHaveLength(1); expect(error.cause).toBeUndefined(); expect(error.errors).toBeUndefined();
  expect(JSON.stringify(error)).not.toContain(fixture.passphrase);
});

test('authentication failure plus SDK-close uncertainty preserves authentication as primary', async () => {
  const zip = loadPinnedNativeZip();
  const loadZip = () => ({ ...zip, ZipReader: class extends zip.ZipReader {
    async close() { await super.close(); throw new Error(fixture.passphrase); }
  } });
  const error = await openEncryptedRestoreDataset({ ...fixture.options, passphrase: 'wrong independent material', loadZip }).catch(error => error);
  expect(error.code).toBe('RESTORE_AUTHENTICATION_FAILED');
  expect(error.cleanup).toMatchObject({ quiescent: false, cleanupComplete: false });
  expect(JSON.stringify(error)).not.toContain(fixture.passphrase);
});

test.each([false, true])('rejects matching encrypted file/ancestor inventories in either physical order: %s', async reverse => {
  const names = ['notes/habitat/photos/item.jpg', 'notes/habitat/photos/item.jpg/child.jpg'];
  if (reverse) names.reverse();
  const options = await rewriteSmallFixture(fixture, rows => {
    const manifestRow = rows.find(row => row.name === 'backup-manifest.json');
    const manifest = JSON.parse(manifestRow.bytes);
    const added = names.map(name => ({ name, bytes: Buffer.from('generated known payload') }));
    for (const row of added) manifest.files.push({ path: row.name, category: 'uploads', terrarium_id: 'habitat',
      size: row.bytes.length, sha256: sha256(row.bytes), transform: 'verbatim' });
    manifestRow.bytes = Buffer.from(JSON.stringify(manifest));
    return [...rows, ...added];
  });
  await expect(openEncryptedRestoreDataset(options)).rejects.toMatchObject({ code: 'RESTORE_ARCHIVE_INVALID', cleanup: { cleanupComplete: true } });
  expect(fs.readdirSync(fixture.scratchParent)).toEqual([]);
});

describe('shared parent inventory fixture', () => {
  let options;
  let added;

  beforeEach(async () => {
    const names = ['notes/habitat/photos/item.jpg', 'notes/habitat/photos/item.jpg-other/child.jpg',
      ...Array.from({ length: 128 }, (_, i) => `notes/habitat/photos/shared/generated-${i}.jpg`)];
    const photos = names.map((name, i) => ({ name, bytes: Buffer.from(`independent payload ${i}`) }));
    const [file, nearPrefixChild, ...siblings] = photos;
    added = [file, nearPrefixChild, siblings[0], siblings[1], siblings[64], siblings.at(-1)];
    options = await rewriteSmallFixture(fixture, rows => {
      const manifestRow = rows.find(row => row.name === 'backup-manifest.json');
      const manifest = JSON.parse(manifestRow.bytes);
      const withPhotos = entries => ({ ...manifest, files: [...manifest.files, ...entries.map(row => ({
        path: row.name, category: 'uploads', terrarium_id: 'habitat',
        size: row.bytes.length, sha256: sha256(row.bytes), transform: 'verbatim'
      }))] });
      // Check the full 128-sibling manifest, then authenticate each distinct path relationship in the real ZIP.
      expect(validateSelectiveManifest(withPhotos(photos), [...rows.map(row => row.name), ...names])).toMatchObject({ valid: true });
      manifestRow.bytes = Buffer.from(JSON.stringify(withPhotos(added)));
      return [...rows, ...added];
    });
  });

  test('shared parent directories and textual filename prefixes are not file/ancestor collisions', async () => {
    const source = await openEncryptedRestoreDataset(options);
    try { for (const row of added) expect(await source.readEntryBuffer(row.name)).toEqual(row.bytes); }
    finally { expect((await source.close()).cleanupComplete).toBe(true); }
    expect(fs.readdirSync(fixture.scratchParent)).toEqual([]);
  });
});

test('corruption injected after descriptor admission is rejected before a stream is handed out', async () => {
  let mutate = false, target;
  const fsImpl = { ...fs, fstatSync(fd) {
    const stat = fs.fstatSync(fd);
    if (mutate && fs.realpathSync(`/proc/self/fd/${fd}`) === target) {
      mutate = false; fs.writeFileSync(target, Buffer.alloc(stat.size, 0x78));
    }
    return stat;
  } };
  const source = await openEncryptedRestoreDataset({ ...fixture.options, fsImpl });
  const directory = path.join(fixture.scratchParent, fs.readdirSync(fixture.scratchParent)[0]);
  target = path.join(directory, String(source.entries.findIndex(entry => entry.name === 'notes/habitat/config.json')).padStart(6, '0'));
  mutate = true;
  await expect(source.openEntryReadStream('notes/habitat/config.json')).rejects.toHaveProperty('code', 'RESTORE_DATASET_IO_FAILED');
  await expect(source.close()).resolves.toHaveProperty('cleanupComplete', true);
});

test('mutation after streaming admission cannot produce a committed downstream destination', async () => {
  const source = await openEncryptedRestoreDataset(fixture.options);
  const stream = await source.openEntryReadStream('notes/habitat/config.json');
  const directory = path.join(fixture.scratchParent, fs.readdirSync(fixture.scratchParent)[0]);
  const target = path.join(directory, String(source.entries.findIndex(entry => entry.name === 'notes/habitat/config.json')).padStart(6, '0'));
  fs.writeFileSync(target, Buffer.alloc(fs.statSync(target).size, 0x78));
  const destination = path.join(root, 'published'), temporary = `${destination}.tmp`;
  const operation = (async () => {
    const fd = fs.openSync(temporary, 'wx', 0o600);
    try { for await (const bytes of stream) fs.writeSync(fd, bytes); }
    finally { fs.closeSync(fd); }
    fs.renameSync(temporary, destination);
  })();
  await expect(operation).rejects.toHaveProperty('code', 'RESTORE_DATASET_IO_FAILED');
  expect(fs.existsSync(destination)).toBe(false); await source.close();
});

function storedPayload(fsImpl = fs) {
  const quarantine = createQuarantine(fixture.scratchParent, fsImpl);
  const { item, fd } = quarantine.createFile(), bytes = Buffer.from('known private bytes');
  fs.writeSync(fd, bytes); quarantine.capture(item, fd, bytes.length, sha256(bytes)); quarantine.closeFd(fd);
  return { quarantine, item, bytes };
}

test('utility contracts reject invalid signals/parents and ignore untrusted cleanup authority', async () => {
  for (const signal of [null, {}, { aborted: false }, { aborted: false, addEventListener() {} }]) {
    expect(() => checkDatasetSignal(signal)).toThrow(expect.objectContaining({ code: 'RESTORE_ARCHIVE_INVALID' }));
  }
  expect(privateDirectory(root).isDirectory()).toBe(true);
  fs.chmodSync(root, 0o755);
  expect(() => privateDirectory(root)).toThrow(); fs.chmodSync(root, 0o700);
  expect(datasetLimits()).toHaveProperty('maxEntries', 5000);
  expect(projectDatasetFailure({ cleanup: { quiescent: false }, code: 'other' }).cleanup).toBeUndefined();
  await expect(openEncryptedRestoreDataset()).rejects.toHaveProperty('code', 'RESTORE_PASSPHRASE_REQUIRED');
  const fd = fs.openSync(fixture.options.archivePath, 'r');
  try { expect(() => hashDescriptor(fd, 1, { ...fs, readSync: () => 0 })).toThrow(); }
  finally { fs.closeSync(fd); }
});

test.each(['foreign-file', 'missing-file', 'unlink-failure', 'extra-file', 'root-swap'])('quarantine cleanup is ownership-bound: %s', async mode => {
  const fsImpl = mode === 'unlink-failure' ? { ...fs, unlinkSync() { throw new Error(fixture.passphrase); } } : fs;
  const { quarantine, item, bytes } = storedPayload(fsImpl);
  if (mode === 'foreign-file') {
    fs.renameSync(item.file, `${item.file}.owned`); fs.writeFileSync(item.file, 'foreign', { mode: 0o600 });
  }
  if (mode === 'missing-file') fs.unlinkSync(item.file);
  if (mode === 'extra-file') fs.writeFileSync(path.join(quarantine.root, 'foreign'), 'foreign', { mode: 0o600 });
  if (mode === 'root-swap') {
    fs.renameSync(quarantine.root, `${quarantine.root}.owned`); fs.mkdirSync(quarantine.root, { mode: 0o700 });
  }
  const outcome = await quarantine.close();
  expect(outcome).toMatchObject({ quiescent: true, cleanupComplete: mode === 'missing-file' });
  const remaining = fs.existsSync(item.file) ? fs.readFileSync(item.file) : null;
  const expected = { 'foreign-file': Buffer.from('foreign'), 'unlink-failure': bytes };
  expect(remaining).toEqual(expected[mode] ?? null);
});

test.each(['short-read', 'read-error', 'bad-hash', 'bad-size', 'close-error'])('private buffer reads fail closed and settle: %s', async mode => {
  let armed = false;
  const fsImpl = { ...fs,
    readSync(...args) {
      if (armed && mode === 'short-read') return 0;
      if (armed && mode === 'read-error') throw new Error(fixture.passphrase);
      return fs.readSync(...args);
    },
    closeSync(fd) { fs.closeSync(fd); if (armed && mode === 'close-error') throw new Error(fixture.passphrase); }
  };
  const { quarantine, item } = storedPayload(fsImpl); armed = true;
  if (mode === 'bad-hash') item.sha256 = 'a'.repeat(64);
  if (mode === 'bad-size') fs.appendFileSync(item.file, 'changed');
  expect(() => quarantine.readBuffer(item)).toThrow();
  const outcome = await quarantine.close();
  expect(outcome.quiescent).toBe(mode !== 'close-error');
});

test('payload read plus close faults preserve the original safe classification', async () => {
  let armed = false;
  const fsImpl = { ...fs,
    readSync(...args) { if (armed) throw Object.assign(new Error(fixture.passphrase), { code: 'ENOSPC' }); return fs.readSync(...args); },
    closeSync(fd) { fs.closeSync(fd); if (armed) throw new Error(fixture.passphrase); }
  };
  const { quarantine, item } = storedPayload(fsImpl); armed = true;
  const error = (() => { try { quarantine.readBuffer(item); } catch (error) { return error; } })();
  expect(error.code).toBe('RESTORE_DISK_FULL'); expect(error.cleanup.quiescent).toBe(false);
  await quarantine.close();
});

test.each(['stat-failure', 'capture-size'])('setup failures leave only known owned file evidence: %s', async mode => {
  let armed = false;
  const fsImpl = { ...fs, fstatSync(fd) {
    if (armed && mode === 'stat-failure') throw new Error(fixture.passphrase);
    return fs.fstatSync(fd);
  } };
  const quarantine = createQuarantine(fixture.scratchParent, fsImpl); armed = true;
  if (mode === 'stat-failure') expect(() => quarantine.createFile()).toThrow();
  else {
    const { item, fd } = quarantine.createFile();
    expect(() => quarantine.capture(item, fd, 20, 'a'.repeat(64))).toThrow(); quarantine.closeFd(fd);
  }
  expect((await quarantine.close()).cleanupComplete).toBe(mode !== 'stat-failure');
});

test.each(['cancel', 'short-read', 'read-error', 'close-error'])('stream closure settles active consumers on faults: %s', async mode => {
  let armed = false;
  const fsImpl = { ...fs,
    readSync(...args) {
      if (armed && mode === 'short-read') return 0;
      if (armed && mode === 'read-error') throw new Error(fixture.passphrase);
      return fs.readSync(...args);
    },
    closeSync(fd) { fs.closeSync(fd); if (armed && mode === 'close-error') throw new Error(fixture.passphrase); }
  };
  const { quarantine, item } = storedPayload(fsImpl), controller = new AbortController();
  const stream = quarantine.openStream(item, controller.signal); armed = true;
  if (mode === 'cancel') controller.abort(fixture.passphrase);
  const consume = (async () => { for await (const _chunk of stream) { /* discard generated bytes */ } })();
  await expect(consume).rejects.toBeInstanceOf(Error);
  expect(stream.closed).toBe(true);
  expect((await quarantine.close()).quiescent).toBe(mode !== 'close-error');
});

function injectedReader(transform, beforeEntries) {
  const zip = loadPinnedNativeZip();
  return () => ({ ...zip, ZipReader: class extends zip.ZipReader {
    constructor(input, options) { super(input, options); this.input = input; }
    async *getEntriesGenerator() {
      if (beforeEntries) await beforeEntries(this.input);
      for await (const entry of super.getEntriesGenerator()) yield transform ? transform(entry) : entry;
    }
  } });
}

test.each(['unsafe-name', 'directory', 'symlink', 'warnings', 'actual-size', 'raw-sdk-fault', 'zero-write'])('reader entry and sink faults fail closed: %s', async mode => {
  const loadZip = injectedReader(entry => {
    if (mode === 'unsafe-name') entry.filename = 'notes//alias';
    if (mode === 'directory') entry.directory = true;
    if (mode === 'symlink') entry.symlink = true;
    if (['warnings', 'actual-size', 'raw-sdk-fault'].includes(mode)) {
      const read = entry.getData.bind(entry);
      entry.getData = async (...args) => {
        if (mode === 'raw-sdk-fault') throw new Error(fixture.passphrase);
        const result = await read(...args);
        if (mode === 'warnings') entry.warnings = ['untrusted']; else entry.uncompressedSize += 1;
        return result;
      };
    }
    return entry;
  });
  const fsImpl = mode === 'zero-write' ? { ...fs, writeSync: () => 0 } : fs;
  await expect(openEncryptedRestoreDataset({ ...fixture.options, loadZip, fsImpl })).rejects.toHaveProperty('code',
    mode === 'zero-write' ? 'RESTORE_DATASET_IO_FAILED' : 'RESTORE_ARCHIVE_INVALID');
  expect(fs.readdirSync(fixture.scratchParent)).toEqual([]);
});

test.each(['bad-range', 'large-range', 'short-range', 'abort'])('seekable range constraints and cancellation are enforced: %s', async mode => {
  const controller = new AbortController(); let short = false;
  const fsImpl = { ...fs, readSync(...args) { return short ? 0 : fs.readSync(...args); } };
  const loadZip = injectedReader(null, async input => {
    await input.init();
    if (mode === 'abort') { controller.abort(fixture.passphrase); await input.readUint8Array(0, 1); }
    if (mode === 'bad-range') await input.readUint8Array(-1, 1);
    if (mode === 'large-range') await input.readUint8Array(0, 8 * 1024 * 1024 + 1);
    if (mode === 'short-range') { short = true; await input.readUint8Array(0, 1); }
  });
  await expect(openEncryptedRestoreDataset({ ...fixture.options, loadZip, fsImpl, signal: controller.signal })).rejects.toHaveProperty('code',
    mode === 'abort' ? 'RESTORE_CANCELLED' : mode === 'short-range' ? 'RESTORE_ARCHIVE_INVALID' : 'RESTORE_LIMIT_EXCEEDED');
});

test.each(['manifest-missing', 'manifest-invalid', 'metadata-mismatch'])('rejects invalid manifest/source closure: %s', async mode => {
  const options = mode === 'metadata-mismatch' ? { ...fixture.options, expectedSize: fixture.options.expectedSize + 1 }
    : await rewriteSmallFixture(fixture, rows => mode === 'manifest-missing' ? rows.filter(row => row.name !== 'backup-manifest.json')
      : rows.map(row => row.name === 'backup-manifest.json' ? { ...row, bytes: Buffer.from('{invalid') } : row));
  await expect(openEncryptedRestoreDataset(options)).rejects.toHaveProperty('code', 'RESTORE_ARCHIVE_INVALID');
});

test('source pathname replacement after successful extraction cannot become a verified handle', async () => {
  let replaced = false;
  const loadZip = injectedReader(entry => {
    const read = entry.getData.bind(entry);
    entry.getData = async (...args) => {
      const value = await read(...args);
      if (!replaced) { replaced = true; fs.renameSync(fixture.options.archivePath, `${fixture.options.archivePath}.original`);
        fs.writeFileSync(fixture.options.archivePath, 'foreign'); }
      return value;
    };
    return entry;
  });
  await expect(openEncryptedRestoreDataset({ ...fixture.options, loadZip })).rejects.toHaveProperty('code', 'RESTORE_ARCHIVE_INVALID');
  expect(fs.readFileSync(fixture.options.archivePath, 'utf8')).toBe('foreign');
});

test('missing entries are refused for both buffered and streamed reads', async () => {
  const source = await openEncryptedRestoreDataset(fixture.options);
  await expect(source.readEntryBuffer('absent')).rejects.toHaveProperty('code', 'RESTORE_ARCHIVE_INVALID');
  await expect(source.openEntryReadStream('absent')).rejects.toHaveProperty('code', 'RESTORE_ARCHIVE_INVALID'); await source.close();
});

test.each(['inner', 'chunk'])('complete authority digest validation refuses tampered %s bytes', async mode => {
  const child = path.join(root, 'authority'); fs.mkdirSync(child, { mode: 0o700 });
  const authority = await createEncryptedFixture(child, { authority: true });
  const options = await rewriteSmallFixture(authority, rows => rows.map(row => {
    const wanted = mode === 'inner' ? row.name === 'sensor-authority/manifest.json'
      : row.name.startsWith('sensor-authority/') && row.name !== 'sensor-authority/manifest.json';
    return wanted ? { ...row, bytes: Buffer.from('tampered known authority payload') } : row;
  }));
  await expect(openEncryptedRestoreDataset(options)).rejects.toHaveProperty('code', 'RESTORE_ARCHIVE_INVALID');
});

test('actual decompressed limits cannot be bypassed by understated entry metadata', async () => {
  const loadZip = injectedReader(entry => { entry.uncompressedSize = 0; return entry; });
  await expect(openEncryptedRestoreDataset({ ...fixture.options, loadZip, limits: { maxEntryBytes: 1 } }))
    .rejects.toHaveProperty('code', 'RESTORE_LIMIT_EXCEEDED');
});

test('a source descriptor close fault retains owned evidence without a raw exception', async () => {
  const fsImpl = { ...fs, closeSync(fd) {
    const file = fs.realpathSync(`/proc/self/fd/${fd}`); fs.closeSync(fd);
    if (file === fixture.options.archivePath) throw new Error(fixture.passphrase);
  } };
  const error = await openEncryptedRestoreDataset({ ...fixture.options, fsImpl }).catch(error => error);
  expect(error.code).toBe('RESTORE_DATASET_UNSETTLED');
  expect(error.cleanup).toMatchObject({ quiescent: false, cleanupComplete: false });
  expect(JSON.stringify(error)).not.toContain(fixture.passphrase);
});

test('stream preverification plus close uncertainty preserves primary failure and ownership', async () => {
  let failClose = false;
  const fsImpl = { ...fs, closeSync(fd) { fs.closeSync(fd); if (failClose) throw new Error(fixture.passphrase); } };
  const { quarantine, item } = storedPayload(fsImpl); item.sha256 = 'a'.repeat(64); failClose = true;
  let error; try { quarantine.openStream(item); } catch (caught) { error = caught; }
  expect(error.code).toBe('RESTORE_DATASET_IO_FAILED'); expect(error.cleanup.quiescent).toBe(false);
  expect((await quarantine.close()).quiescent).toBe(false);
});

test('stream admission handles an abort racing listener installation', async () => {
  const { quarantine, item } = storedPayload(), controller = new AbortController();
  const add = controller.signal.addEventListener.bind(controller.signal);
  jest.spyOn(controller.signal, 'addEventListener').mockImplementation((...args) => { controller.abort(fixture.passphrase); return add(...args); });
  const stream = quarantine.openStream(item, controller.signal);
  await expect((async () => { for await (const _chunk of stream) {} })()).rejects.toHaveProperty('code', 'RESTORE_CANCELLED');
  expect((await quarantine.close()).quiescent).toBe(true);
});

test('default quarantine filesystem and an already-removed root cleanup remain idempotent', async () => {
  const quarantine = createQuarantine(fixture.scratchParent);
  const outcome = await quarantine.close(); expect(outcome.cleanupComplete).toBe(true);
  const fsImpl = { ...fs, rmdirSync(file) { fs.rmdirSync(file); throw Object.assign(new Error('gone'), { code: 'ENOENT' }); } };
  expect((await createQuarantine(fixture.scratchParent, fsImpl).close()).cleanupComplete).toBe(true);
});

test('cancellation while an entry codec rejects retains a fixed cancellation result', async () => {
  const controller = new AbortController();
  const loadZip = injectedReader(entry => {
    entry.getData = async () => { controller.abort(fixture.passphrase); throw new Error(fixture.passphrase); };
    return entry;
  });
  await expect(openEncryptedRestoreDataset({ ...fixture.options, loadZip, signal: controller.signal }))
    .rejects.toMatchObject({ code: 'RESTORE_CANCELLED', cleanup: { cleanupComplete: true } });
});

test('failed source admission plus descriptor-close uncertainty reports no invented scratch ownership', async () => {
  const fsImpl = { ...fs, fstatSync() { throw new Error(fixture.passphrase); },
    closeSync(fd) { fs.closeSync(fd); throw new Error(fixture.passphrase); } };
  await expect(openEncryptedRestoreDataset({ ...fixture.options, fsImpl })).rejects.toMatchObject({
    code: 'RESTORE_DATASET_IO_FAILED', cleanup: { quiescent: false, cleanupComplete: false, retainedPaths: [] }
  });
  expect(fs.readdirSync(fixture.scratchParent)).toEqual([]);
});
