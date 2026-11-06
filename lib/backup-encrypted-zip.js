'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { PassThrough, Writable } = require('stream');
const { assertSafeEntryName } = require('./archive-helper');
const { MAX_TOTAL_ENTRIES, MAX_FILE_BYTES, MAX_TOTAL_BYTES, getAuthorityManifestInventory } = require('./backup-manifest-v2-validation');
const { assertExportStagingDirSafe, getExportCleanupCompletion } = require('./backup-export-jobs');

const ENCRYPTION_MODE = 'aes-256-zip';
const CHUNK_BYTES = 65536;
const SAFE_CODES = new Set(['BACKUP_EXPORT_CANCELLED', 'BACKUP_EXPORT_DISK_FULL', 'BACKUP_V2_LIMIT_EXCEEDED',
  'BACKUP_EXPORT_SOURCE_UNSAFE', 'BACKUP_EXPORT_STAGING_UNSAFE', 'OBSERVATION_SOURCE_CHANGED', 'BACKUP_ENCRYPTION_INVALID',
  'BACKUP_ENCRYPTION_UNAVAILABLE', 'BACKUP_ENCRYPTION_UNSETTLED', 'EEXIST', 'EACCES', 'EIO', 'EXDEV']);

function encryptionError(code) {
  return Object.assign(new Error(`Encrypted backup export failed (${code}).`), { code });
}

function projectEncryptionFailure(error) {
  const code = error?.code === 'ENOSPC' ? 'BACKUP_EXPORT_DISK_FULL'
    : error?.name === 'AbortError' ? 'BACKUP_EXPORT_CANCELLED'
      : SAFE_CODES.has(error?.code) ? error.code : 'BACKUP_ENCRYPTION_FAILED';
  const safe = encryptionError(code);
  if (error?.resourceUnsettled) safe.resourceUnsettled = true;
  if (error?.publicationPending) safe.publicationPending = true;
  if (error instanceof AggregateError || error?.cleanupFailed) safe.cleanupFailed = true;
  for (const key of ['backupExportOwnedScratchDir', 'backupExportOwnedTempPath', 'backupExportOwnedArchivePath']) {
    if (typeof error?.[key] === 'string') safe[key] = error[key];
  }
  const cleanupCompletion = getExportCleanupCompletion(error);
  if (cleanupCompletion) safe.cleanupCompletion = cleanupCompletion;
  return safe;
}

function checkExportSignal(signal) {
  if (signal !== undefined && (!signal || typeof signal.aborted !== 'boolean' ||
      typeof signal.addEventListener !== 'function' || typeof signal.removeEventListener !== 'function')) {
    throw encryptionError('BACKUP_ENCRYPTION_INVALID');
  }
  if (signal?.aborted) throw encryptionError('BACKUP_EXPORT_CANCELLED');
}

function assertPassphrase(value) {
  if (typeof value !== 'string' || Buffer.byteLength(value, 'utf8') < 16 ||
      Buffer.byteLength(value, 'utf8') > 1024 || /[\0\r\n]/.test(value)) throw encryptionError('BACKUP_ENCRYPTION_INVALID');
}

function loadPinnedNativeZip(loadPackage = require, resolvePackage = require.resolve) {
  try {
    const metadata = loadPackage('@zip.js/zip.js/package.json');
    if (metadata.name !== '@zip.js/zip.js' || metadata.version !== '2.23.0' ||
        metadata.exports['.']['react-native'].default !== './index-native.cjs') throw encryptionError('BACKUP_ENCRYPTION_UNAVAILABLE');
    // Deliberate exact-pin selection of a publisher-declared conditional artifact,
    // NOT a public Node-native subpath, private cache lookup or global condition override.
    return loadPackage(path.join(path.dirname(resolvePackage('@zip.js/zip.js/package.json')), 'index-native.cjs'));
  } catch (_) { throw encryptionError('BACKUP_ENCRYPTION_UNAVAILABLE'); }
}

function prepareEncryption(encryption, signal) {
  checkExportSignal(signal);
  if (encryption === undefined) return null;
  if (!encryption || typeof encryption !== 'object' || Array.isArray(encryption) ||
      Object.keys(encryption).some(key => !['mode', 'passphrase'].includes(key)) || encryption.mode !== ENCRYPTION_MODE) {
    throw encryptionError('BACKUP_ENCRYPTION_INVALID');
  }
  assertPassphrase(encryption.passphrase);
  let secret = encryption.passphrase;
  return { mode: ENCRYPTION_MODE,
    createStream(entries, options) { return createEncryptedZipStream(entries, { ...options, passphrase: secret }); },
    release() { secret = undefined; }
  };
}

function assertEncryptedExportPaths({ notesDir, tmpPath, destPath, scratchDir }) {
  const paths = [tmpPath, destPath, scratchDir];
  if (new Set(paths).size !== 3) throw encryptionError('BACKUP_ENCRYPTION_INVALID');
  for (const file of paths) {
    if (typeof file !== 'string' || !path.isAbsolute(file) || path.resolve(file) !== file) throw encryptionError('BACKUP_ENCRYPTION_INVALID');
    const parent = path.dirname(file), stat = fs.lstatSync(parent);
    assertExportStagingDirSafe(parent, notesDir);
    if (!stat.isDirectory() || stat.uid !== process.getuid() || (stat.mode & 0o077) || fs.realpathSync(parent) !== parent) {
      throw encryptionError('BACKUP_EXPORT_STAGING_UNSAFE');
    }
    try { fs.lstatSync(file); }
    catch (error) { if (error.code === 'ENOENT') continue; throw error; }
    throw encryptionError('EEXIST');
  }
}

function entryReader(zip, entry, expected, scratchDir, signal, fsImpl) {
  const name = assertSafeEntryName(entry.name), wanted = expected.get(name);
  if (!wanted || !Number.isSafeInteger(wanted.size) || wanted.size < 0 || wanted.size > MAX_FILE_BYTES) {
    throw encryptionError('BACKUP_EXPORT_SOURCE_UNSAFE');
  }
  if (entry.content !== undefined) {
    const bytes = Buffer.from(entry.content);
    if (bytes.length !== wanted.size || crypto.createHash('sha256').update(bytes).digest('hex') !== wanted.sha256) {
      throw encryptionError('OBSERVATION_SOURCE_CHANGED');
    }
    return { reader: new zip.Uint8ArrayReader(bytes), verify() {}, close() {} };
  }
  const fd = fsImpl.openSync(entry.filePath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  let initial;
  try {
    initial = fsImpl.fstatSync(fd);
    const actual = fsImpl.realpathSync(`/proc/self/fd/${fd}`), root = fsImpl.realpathSync(scratchDir);
    if (!initial.isFile() || initial.nlink !== 1 || initial.uid !== process.getuid() || initial.size !== wanted.size ||
        !actual.startsWith(`${root}${path.sep}`)) throw encryptionError('BACKUP_EXPORT_SOURCE_UNSAFE');
  } catch (error) {
    const safe = projectEncryptionFailure(error);
    try { fsImpl.closeSync(fd); } catch (_) { safe.resourceUnsettled = true; }
    throw safe;
  }
  const hash = crypto.createHash('sha256'); let offset = 0;
  class StagedReader extends zip.Reader {
    constructor() { super(); this.size = initial.size; }
    createReadable(options) { return super.createReadable({ ...options, chunkSize: CHUNK_BYTES }); }
    async readUint8Array(index, length) {
      checkExportSignal(signal);
      if (index !== offset || length < 0 || length > CHUNK_BYTES) throw encryptionError('BACKUP_EXPORT_SOURCE_UNSAFE');
      const bytes = Buffer.alloc(Math.min(length, initial.size - index));
      const count = fsImpl.readSync(fd, bytes, 0, bytes.length, index);
      if (count !== bytes.length) throw encryptionError('OBSERVATION_SOURCE_CHANGED');
      offset += count; hash.update(bytes); return bytes;
    }
  }
  return { reader: new StagedReader(), verify() {
    const final = fsImpl.fstatSync(fd);
    if (['dev', 'ino', 'size', 'nlink', 'uid', 'mtimeMs', 'ctimeMs'].some(key => final[key] !== initial[key]) ||
        offset !== wanted.size || hash.digest('hex') !== wanted.sha256) throw encryptionError('OBSERVATION_SOURCE_CHANGED');
  }, close() { fsImpl.closeSync(fd); } };
}

async function addEncryptedEntry(writer, zip, entry, expected, options) {
  let source, failure;
  try {
    source = entryReader(zip, entry, expected, options.scratchDir, options.signal, options.fsImpl);
    await writer.add(entry.name, source.reader, { signal: options.signal, lastModDate: entry.date,
      useCompressionStream: true, useWebWorkers: false, level: 6, chunkSize: CHUNK_BYTES });
    source.verify();
    if (writer.warnings?.length) throw encryptionError('BACKUP_ENCRYPTION_UNAVAILABLE');
  } catch (error) { failure = projectEncryptionFailure(error); }
  if (source) {
    try { source.close(); }
    catch (_) { failure ||= encryptionError('BACKUP_ENCRYPTION_UNSETTLED'); failure.resourceUnsettled = true; }
  }
  if (failure) throw failure;
}

function createEncryptedZipStream(entries, { passphrase, signal, scratchDir, manifest,
  loadZip = loadPinnedNativeZip, fsImpl = fs } = {}) {
  assertPassphrase(passphrase); checkExportSignal(signal);
  const output = new PassThrough({ highWaterMark: CHUNK_BYTES });
  const controller = new AbortController(); let writer, complete = false, secret = passphrase;
  passphrase = undefined;
  const abort = () => controller.abort();
  signal?.addEventListener('abort', abort, { once: true });
  output.on('error', () => {});
  output.once('close', () => { if (!complete && !output.writableFinished) abort(); });
  output.abort = () => { abort(); output.destroy(); };
  output.completion = Promise.resolve().then(async () => {
    try {
      checkExportSignal(controller.signal);
      const zip = loadZip(), expected = new Map(manifest.files.map(file => [file.path, file]));
      const authorityPaths = getAuthorityManifestInventory(manifest.sensor_authority).paths;
      const names = new Set(); let total = 0;
      if (entries.length > MAX_TOTAL_ENTRIES) throw encryptionError('BACKUP_V2_LIMIT_EXCEEDED');
      for (const entry of entries) {
        const name = assertSafeEntryName(entry.name);
        if (names.has(name)) throw encryptionError('BACKUP_EXPORT_SOURCE_UNSAFE');
        names.add(name);
        // Authority entries have an independent validated manifest inventory;
        // their exact staged descriptors carry the hashes/lengths to verify.
        if (authorityPaths.has(name)) expected.set(name, { size: entry.size, sha256: entry.sha256 });
        if (entry.content !== undefined) {
          if (name !== 'backup-manifest.json') throw encryptionError('BACKUP_EXPORT_SOURCE_UNSAFE');
          expected.set(name, { size: Buffer.byteLength(entry.content),
            sha256: crypto.createHash('sha256').update(entry.content).digest('hex') });
        }
        total += expected.get(name)?.size || 0;
      }
      if (total > MAX_TOTAL_BYTES) throw encryptionError('BACKUP_V2_LIMIT_EXCEEDED');
      const bridge = Writable.toWeb(output).getWriter();
      // Node's Web adapter inherits the numeric byte HWM with a count strategy.
      // Bound the outer Web queue to ONE chunk so a held downstream consumer
      // cannot cause pipeTo() to enqueue an entire archive behind that adapter.
      const sink = new WritableStream({
        write(chunk) { return bridge.write(chunk); },
        close() { return bridge.close(); },
        abort(error) { return bridge.abort(projectEncryptionFailure(error)); }
      }, { highWaterMark: 1 });
      writer = new zip.ZipWriter(sink, { password: secret, encryptionStrength: 3,
        zipCrypto: false, useWebWorkers: false, useCompressionStream: true, level: 6,
        bufferedWrite: false, dataDescriptor: true, keepOrder: true, chunkSize: CHUNK_BYTES });
      for (const entry of entries) await addEncryptedEntry(writer, zip, entry, expected,
        { scratchDir, signal: controller.signal, fsImpl });
      await writer.close();
      if (writer.warnings?.length) throw encryptionError('BACKUP_ENCRYPTION_UNAVAILABLE');
      checkExportSignal(controller.signal);
    } catch (error) {
      const safe = projectEncryptionFailure(error);
      abort(); output.destroy(safe);
      if (writer) { try { await writer.close(); } catch (_) {} }
      throw safe;
    } finally { complete = true; secret = undefined; writer = null; signal?.removeEventListener('abort', abort); }
  });
  // The shared writer consumes this promise; suppress a transient unhandled
  // rejection if output allocation fails before it can attach its handler.
  output.completion.catch(() => {});
  return output;
}

module.exports = { ENCRYPTION_MODE, projectEncryptionFailure, checkExportSignal,
  loadPinnedNativeZip, prepareEncryption, assertEncryptedExportPaths, createEncryptedZipStream };
