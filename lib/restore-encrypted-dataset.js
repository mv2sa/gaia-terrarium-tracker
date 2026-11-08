'use strict';

const fs = require('fs');
const crypto = require('crypto');
const { assertSafeEntryName } = require('./archive-helper');
const { loadPinnedNativeZip } = require('./backup-encrypted-zip');
const { parseSelectiveManifestBytes, validateSelectiveManifest, getAuthorityManifestInventory } = require('./backup-manifest-v2-validation');
const { manifestBytes, validateDlaManifest } = require('./sensor-authority-dla/archive-manifest');
const { CHUNK_BYTES, datasetFailure, projectDatasetFailure, checkDatasetSignal, datasetLimits,
  sameFile, hashDescriptor, createQuarantine, attachDatasetCleanup } = require('./restore-encrypted-dataset-io');

const handles = new WeakSet();
const MANIFEST = 'backup-manifest.json';
const METADATA_BYTES = 8 * 1024 * 1024;

function isEncryptedRestoreDataset(value) { return handles.has(value); }

function assertMaterial(passphrase) {
  if (passphrase === undefined || passphrase === null || passphrase === '') throw datasetFailure('RESTORE_PASSPHRASE_REQUIRED');
  if (typeof passphrase !== 'string' || Buffer.byteLength(passphrase, 'utf8') < 16 ||
      Buffer.byteLength(passphrase, 'utf8') > 1024 || /[\0\r\n]/.test(passphrase)) throw datasetFailure('RESTORE_PASSPHRASE_INVALID');
}

function boundedReader(zip, fd, stat, fsImpl, signal) {
  return new class extends zip.Reader {
    async init() { await super.init(); this.size = stat.size; }
    createReadable(options) { return super.createReadable({ ...options, chunkSize: CHUNK_BYTES }); }
    async readUint8Array(index, length) {
      checkDatasetSignal(signal);
      if (!Number.isSafeInteger(index) || !Number.isSafeInteger(length) || index < 0 || length < 0 ||
          index > stat.size || length > METADATA_BYTES) throw datasetFailure('RESTORE_LIMIT_EXCEEDED');
      const bytes = Buffer.alloc(Math.min(length, stat.size - index));
      for (let offset = 0; offset < bytes.length;) {
        const wanted = Math.min(CHUNK_BYTES, bytes.length - offset);
        const count = fsImpl.readSync(fd, bytes, offset, wanted, index + offset);
        if (count !== wanted) throw datasetFailure('RESTORE_ARCHIVE_INVALID');
        offset += count;
      }
      return bytes;
    }
  }();
}

function admitEntry(entry, seen, parentPaths, limits, total) {
  const name = assertSafeEntryName(entry.filename);
  if (name !== entry.filename || name.split('/').some(part => !part || part === '.') ||
      seen.has(name) || entry.directory || entry.symlink) throw datasetFailure('RESTORE_ARCHIVE_INVALID');
  if (parentPaths.has(name)) throw datasetFailure('RESTORE_ARCHIVE_INVALID');
  const parents = [];
  for (let slash = name.indexOf('/'); slash !== -1; slash = name.indexOf('/', slash + 1)) {
    const parent = name.slice(0, slash);
    if (seen.has(parent)) throw datasetFailure('RESTORE_ARCHIVE_INVALID');
    parents.push(parent);
  }
  if (!entry.encrypted || entry.zipCrypto || entry.extraFieldAES?.strength !== 3 ||
      entry.extraFieldAES?.vendorVersion !== 2) throw datasetFailure('RESTORE_ENCRYPTION_UNSUPPORTED');
  const size = entry.uncompressedSize;
  if (!Number.isSafeInteger(size) || size < 0 || size > limits.maxEntryBytes ||
      seen.size >= limits.maxEntries || total + size > limits.maxTotalBytes) throw datasetFailure('RESTORE_LIMIT_EXCEEDED');
  seen.add(name);
  for (const parent of parents) parentPaths.add(parent);
  return name;
}

async function decodeEntry(entry, quarantine, fsImpl, signal, limits, total) {
  const { item, fd } = quarantine.createFile();
  const hash = crypto.createHash('sha256'); let size = 0, failure;
  try {
    const sink = new WritableStream({ write(chunk) {
      checkDatasetSignal(signal);
      if (size + chunk.length > limits.maxEntryBytes || total + size + chunk.length > limits.maxTotalBytes) {
        throw datasetFailure('RESTORE_LIMIT_EXCEEDED');
      }
      try {
        for (let offset = 0; offset < chunk.length;) {
          const wanted = Math.min(CHUNK_BYTES, chunk.length - offset);
          const count = fsImpl.writeSync(fd, chunk, offset, wanted);
          if (!Number.isInteger(count) || count <= 0 || count > wanted) throw datasetFailure('RESTORE_DATASET_IO_FAILED');
          offset += count;
        }
      } catch (error) { throw projectDatasetFailure(error); }
      hash.update(chunk); size += chunk.length;
    } });
    try {
      await entry.getData(sink, { signal, useWebWorkers: false, useCompressionStream: true,
        checkAuthenticationCode: true, checkCrc32: true, strictness: 'strict', checkLocalFilename: true,
        checkOverlappingEntry: true, chunkSize: CHUNK_BYTES });
    } catch (error) {
      if (signal?.aborted) throw datasetFailure('RESTORE_CANCELLED');
      if (['Invalid password', 'Invalid authentication code'].includes(error?.message)) throw datasetFailure('RESTORE_AUTHENTICATION_FAILED');
      if (error?.code) throw projectDatasetFailure(error);
      throw datasetFailure('RESTORE_ARCHIVE_INVALID');
    }
    if (size !== entry.uncompressedSize || entry.warnings?.length) throw datasetFailure('RESTORE_ARCHIVE_INVALID');
    quarantine.capture(item, fd, size, hash.digest('hex'));
  } catch (error) { failure = projectDatasetFailure(error); }
  try { quarantine.closeFd(fd); } catch (error) { failure ||= error; }
  if (failure) throw failure;
  return item;
}

function validateInventory(manifestRaw, entries, files, manifestOptions) {
  let manifest;
  try { manifest = parseSelectiveManifestBytes(manifestRaw); }
  catch (_) { throw datasetFailure('RESTORE_ARCHIVE_INVALID'); }
  const result = validateSelectiveManifest(manifest, entries.map(item => item.name), manifestRaw.length, manifestOptions);
  if (!result.valid) throw datasetFailure('RESTORE_ARCHIVE_INVALID');
  for (const file of manifest.files) {
    const actual = files.get(file.path);
    if (!actual || actual.size !== file.size || actual.sha256 !== file.sha256) throw datasetFailure('RESTORE_ARCHIVE_INVALID');
  }
  const authority = getAuthorityManifestInventory(manifest.sensor_authority);
  if (authority.paths.size) {
    const expected = manifestBytes(manifest.sensor_authority);
    const actual = files.get('sensor-authority/manifest.json');
    if (!actual || actual.size !== expected.length || actual.sha256 !== crypto.createHash('sha256').update(expected).digest('hex')) {
      throw datasetFailure('RESTORE_ARCHIVE_INVALID');
    }
    const inventory = [...authority.paths].map(name => {
      const item = files.get(name);
      return { path: name, size: item.size, sha256: item.sha256 };
    });
    try { validateDlaManifest(manifest.sensor_authority, { entries: inventory }); }
    catch (_) { throw datasetFailure('RESTORE_ARCHIVE_INVALID'); }
  }
  return manifest;
}

async function openEncryptedRestoreDataset({ archivePath, expectedSha256, expectedSize, passphrase,
  scratchParent, signal, manifestOptions = {}, limits, fsImpl = fs, loadZip = loadPinnedNativeZip } = {}) {
  assertMaterial(passphrase); checkDatasetSignal(signal);
  const ceilings = datasetLimits(limits);
  let fd, stat, reader, quarantine, failure, secret = passphrase, sourceUnsettled = false;
  passphrase = undefined;
  const files = new Map(), entries = [], seen = new Set(), parentPaths = new Set(); let total = 0;
  try {
    if (!/^[a-f0-9]{64}$/.test(expectedSha256) || !Number.isSafeInteger(expectedSize) || expectedSize < 0 ||
        expectedSize > ceilings.maxCipherBytes) throw datasetFailure('RESTORE_LIMIT_EXCEEDED');
    fd = fsImpl.openSync(archivePath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    stat = fsImpl.fstatSync(fd);
    if (!stat.isFile() || stat.size !== expectedSize || stat.nlink !== 1 ||
        hashDescriptor(fd, stat.size, fsImpl, signal) !== expectedSha256) throw datasetFailure('RESTORE_ARCHIVE_INVALID');
    quarantine = createQuarantine(scratchParent, fsImpl);
    const zip = loadZip();
    reader = new zip.ZipReader(boundedReader(zip, fd, stat, fsImpl, signal), { password: secret,
      useWebWorkers: false, checkAuthenticationCode: true, checkCrc32: true, strictness: 'strict',
      filenameValidation: 'strict', checkLocalFilename: true, checkOverlappingEntry: true });
    for await (const entry of reader.getEntriesGenerator()) {
      checkDatasetSignal(signal);
      const name = admitEntry(entry, seen, parentPaths, ceilings, total);
      const item = await decodeEntry(entry, quarantine, fsImpl, signal, ceilings, total);
      // The SDK overlap index retains public entries. Drop settled extraction
      // closures, but preserve every metadata field and the overlap ranges.
      entry.getData = undefined;
      entry.arrayBuffer = undefined;
      total += item.size; files.set(name, item);
      entries.push(Object.freeze({ name, uncompressedSize: item.size, sha256: item.sha256,
        isDirectory: false, isSymlink: false, isEncrypted: true }));
    }
    if (!files.has(MANIFEST)) throw datasetFailure('RESTORE_ARCHIVE_INVALID');
    if (!sameFile(fsImpl.fstatSync(fd), stat) || hashDescriptor(fd, stat.size, fsImpl, signal) !== expectedSha256 ||
        !sameFile(fsImpl.lstatSync(archivePath), stat)) throw datasetFailure('RESTORE_ARCHIVE_INVALID');
  } catch (error) { failure = projectDatasetFailure(error); }
  if (reader) {
    try { await reader.close(); }
    catch (_) { sourceUnsettled = true; failure ||= datasetFailure('RESTORE_DATASET_UNSETTLED'); }
  }
  if (fd !== undefined) {
    try { fsImpl.closeSync(fd); }
    catch (_) { sourceUnsettled = true; failure ||= datasetFailure('RESTORE_DATASET_UNSETTLED'); }
  }
  secret = undefined; reader = undefined;
  if (sourceUnsettled) {
    throw attachDatasetCleanup(failure, { quiescent: false, cleanupComplete: false,
      retainedPaths: quarantine ? [quarantine.root] : [] });
  }
  try {
    if (failure) throw failure;
    await quarantine.flushAll(signal);
    const manifestRaw = quarantine.readBuffer(files.get(MANIFEST), signal);
    const manifest = validateInventory(manifestRaw, entries, files, manifestOptions);
    const inventory = entries.map(({ name, uncompressedSize, sha256 }) => ({ name, size: uncompressedSize, sha256 }))
      .sort((a, b) => a.name < b.name ? -1 : 1);
    const handle = Object.freeze({ kind: 'encrypted-restore-dataset', archiveSha256: expectedSha256,
      manifestSha256: crypto.createHash('sha256').update(manifestRaw).digest('hex'),
      inventorySha256: crypto.createHash('sha256').update(JSON.stringify(inventory)).digest('hex'),
      manifest, entries: Object.freeze(entries), totalBytes: total,
      async readEntryBuffer(name, options = {}) {
        try {
          if (!files.has(name)) throw datasetFailure('RESTORE_ARCHIVE_INVALID');
          return quarantine.readBuffer(files.get(name), options.signal || signal);
        } catch (error) { throw projectDatasetFailure(error); }
      },
      async openEntryReadStream(name, options = {}) {
        try {
          if (!files.has(name)) throw datasetFailure('RESTORE_ARCHIVE_INVALID');
          return quarantine.openStream(files.get(name), options.signal || signal);
        } catch (error) { throw projectDatasetFailure(error); }
      },
      close: () => quarantine.close() });
    handles.add(handle); return handle;
  } catch (error) {
    const safe = projectDatasetFailure(error);
    if (quarantine) safe.cleanup = await quarantine.close();
    throw safe;
  }
}

module.exports = { openEncryptedRestoreDataset, isEncryptedRestoreDataset };
