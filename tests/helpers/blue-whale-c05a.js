'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { assertNoSymlinkPathComponents } = require('../../lib/archive-helper');
const { CHUNK_BYTES, MAX_READ_BYTES, C05ProbeError, fail, safeFailure,
  privateDirectory, createAdmission, cleanupOwned } = require('./blue-whale-c05a-policy');

function fileReader(zip, file, onRead = () => {}) {
  const parent = path.dirname(file);
  privateDirectory(parent);
  class ProbeFileReader extends zip.Reader {
    constructor() {
      super();
      this.fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
      try {
        const stat = fs.fstatSync(this.fd);
        if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid() || !Number.isSafeInteger(stat.size)) fail('C05_UNSAFE_ENTRY');
        this.size = stat.size; this.maximumRequest = 0; this.bytesRead = 0;
      } catch (error) {
        const primary = safeFailure(error);
        try { fs.closeSync(this.fd); } catch (_) { primary.cleanupCode = 'C05_CLEANUP_FAILED'; }
        throw primary;
      }
    }
    async readUint8Array(index, length) {
      if (!Number.isSafeInteger(index) || index < 0 || !Number.isSafeInteger(length) || length < 0 || length > MAX_READ_BYTES) fail('C05_READ_LIMIT');
      this.maximumRequest = Math.max(this.maximumRequest, length);
      const bytes = Buffer.alloc(Math.max(0, Math.min(length, this.size - index)));
      const count = fs.readSync(this.fd, bytes, 0, bytes.length, index);
      this.bytesRead += count; onRead({ bytes: count, totalRead: this.bytesRead, size: this.size });
      return bytes.subarray(0, count);
    }
    unchanged() { return fs.fstatSync(this.fd).size === this.size; }
    close() { fs.closeSync(this.fd); }
  }
  return new ProbeFileReader();
}

function writeAll(fd, chunk) {
  let offset = 0;
  while (offset < chunk.length) {
    const written = fs.writeSync(fd, chunk, offset, chunk.length - offset);
    if (!Number.isInteger(written) || written <= 0) fail('C05_IO_FAILED');
    offset += written;
  }
}

function checkedSource(root, name) {
  const file = path.resolve(root, name);
  const relative = path.relative(root, file);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) fail('C05_UNSAFE_ENTRY');
  try { assertNoSymlinkPathComponents(root, file); }
  catch (_) { fail('C05_UNSAFE_ENTRY'); }
  return file;
}

async function createArchive({ zip, sourceRoot, names, outputPath, password, limits,
  signal, onSourceRead = () => {}, onOutput = () => {} }) {
  const admission = createAdmission(limits), sources = [];
  let fd, activeReader, owned = false, writer, closed = false, primary = null, result;
  let cipherBytes = 0, outputChunks = 0, maximumOutputChunk = 0;
  let sourceBytesRead = 0, maximumSourceRequest = 0, peakSourceReaders = 0, sourceReadersOpen = 0;
  const hash = crypto.createHash('sha256');
  try {
    privateDirectory(sourceRoot); privateDirectory(path.dirname(outputPath));
    if (signal?.aborted) fail('C05_CANCELLED');
    if (typeof password !== 'string' || password.length < 16 || /[\r\n\0]/.test(password)) fail('C05_INVALID_PASSWORD_CHANNEL');
    for (const name of names) {
      const file = checkedSource(sourceRoot, name);
      const stat = fs.lstatSync(file);
      if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid()) fail('C05_UNSAFE_ENTRY');
      admission.admit({ filename: name, uncompressedSize: stat.size, directory: false, symlink: false }, false);
      sources.push({ name, file, size: stat.size });
    }
    try { fd = fs.openSync(outputPath, 'wx', 0o600); owned = true; }
    catch (error) { if (error.code === 'EEXIST') fail('C05_OWNERSHIP_CONFLICT'); throw error; }
    const output = new WritableStream({ async write(chunk) {
      cipherBytes += chunk.length; outputChunks += 1; maximumOutputChunk = Math.max(maximumOutputChunk, chunk.length);
      if (cipherBytes > admission.limits.maxArchiveBytes) fail('C05_QUOTA_EXCEEDED');
      writeAll(fd, chunk); hash.update(chunk);
      await onOutput({ bytes: chunk.length, totalWritten: cipherBytes });
    } });
    writer = new zip.ZipWriter(output, { password, encryptionStrength: 3, zipCrypto: false,
      useWebWorkers: false, bufferedWrite: false, dataDescriptor: true });
    for (const { name, file, size } of sources) {
      activeReader = fileReader(zip, file, detail => onSourceRead({ name, ...detail }));
      sourceReadersOpen += 1; peakSourceReaders = Math.max(peakSourceReaders, sourceReadersOpen);
      try {
        if (activeReader.size !== size) fail('C05_SOURCE_CHANGED');
        await writer.add(name, activeReader, { signal, lastModDate: new Date('2026-01-01T00:00:00.000Z') });
        if (!activeReader.unchanged()) fail('C05_SOURCE_CHANGED');
      } catch (error) {
        primary = safeFailure(error, signal); throw primary;
      } finally {
        sourceBytesRead += activeReader.bytesRead;
        maximumSourceRequest = Math.max(maximumSourceRequest, activeReader.maximumRequest);
        const reader = activeReader; activeReader = undefined; sourceReadersOpen -= 1;
        try { reader.close(); }
        catch (_) {
          if (primary) primary.cleanupCode = 'C05_CLEANUP_FAILED';
          else fail('C05_IO_FAILED');
        }
      }
    }
    await writer.close(); closed = true;
    fs.fsyncSync(fd);
    result = { ciphertextBytes: cipherBytes, sha256: hash.digest('hex'), outputChunks, maximumOutputChunk,
      sourceBytesRead, maximumSourceRequest, peakSourceReaders,
      chunkPolicyBytes: CHUNK_BYTES, encryption: 'AES-256 requested; content only' };
  } catch (error) { primary = safeFailure(error, signal); }
  if (writer && !closed) { try { await writer.close(); } catch (_) {} }
  if (activeReader) { try { activeReader.close(); } catch (_) { primary ||= new C05ProbeError('C05_IO_FAILED'); } }
  if (fd !== undefined) { try { fs.closeSync(fd); } catch (_) { primary ||= new C05ProbeError('C05_IO_FAILED'); } }
  if (primary && owned) {
    try { fs.unlinkSync(outputPath); }
    catch (error) { if (error.code !== 'ENOENT') primary.cleanupCode = 'C05_CLEANUP_FAILED'; }
  }
  if (primary) throw primary;
  return result;
}

function candidateFailure(zip, error, signal) {
  if (error instanceof C05ProbeError) return safeFailure(error, signal);
  if (typeof error?.message === 'string') {
    if (error.message === zip.ERR_UNSAFE_FILENAME) return new C05ProbeError('C05_UNSAFE_ENTRY');
    if ([zip.ERR_INVALID_PASSWORD, zip.ERR_INVALID_AUTHENTICATION_CODE].includes(error.message)) return new C05ProbeError('C05_AUTHENTICATION_FAILED');
  }
  return safeFailure(error, signal);
}

async function readArchive({ zip, archivePath, outputParent, password, expected, limits,
  signal, onOutput = () => {}, onEntry = () => {}, onVerified = () => {}, remove = fs.rmSync }) {
  const admission = createAdmission(limits), verified = [];
  let input, reader, outputDir, primary = null;
  try {
    privateDirectory(outputParent);
    if (signal?.aborted) fail('C05_CANCELLED');
    if (!(expected instanceof Map)) fail('C05_INVALID_EXPECTATION');
    input = fileReader(zip, archivePath);
    if (input.size > admission.limits.maxArchiveBytes) fail('C05_QUOTA_EXCEEDED');
    reader = new zip.ZipReader(input, { password, useWebWorkers: false, checkAuthenticationCode: true,
      checkCrc32: true, strictness: 'strict', checkLocalFilename: true });
    outputDir = fs.mkdtempSync(path.join(outputParent, 'c05-unverified-')); fs.chmodSync(outputDir, 0o700);
    for await (const entry of reader.getEntriesGenerator()) {
      onEntry();
      const accepted = admission.admit(entry);
      if (entry.directory) continue;
      const wanted = expected.get(accepted.name);
      if (!wanted || wanted.size !== accepted.size || !/^[a-f0-9]{64}$/.test(wanted.sha256)) fail('C05_FIDELITY_FAILED');
      const file = path.join(outputDir, `entry-${verified.length}.unverified`);
      const fd = fs.openSync(file, 'wx', 0o600), hash = crypto.createHash('sha256');
      try {
        await entry.getData(new WritableStream({ async write(chunk) {
          accepted.account(chunk); writeAll(fd, chunk); hash.update(chunk);
          await onOutput({ name: accepted.name, bytes: chunk.length });
        } }), { password, signal, checkAuthenticationCode: true, checkCrc32: true });
        accepted.finish(); fs.fsyncSync(fd);
      } finally { fs.closeSync(fd); }
      const sha256 = hash.digest('hex');
      if (sha256 !== wanted.sha256) fail('C05_FIDELITY_FAILED');
      verified.push({ name: accepted.name, size: accepted.size, sha256, authenticated: true });
      onVerified();
    }
    if (!verified.length) fail('C05_UNSUPPORTED_ENCRYPTION');
    if (verified.length !== expected.size || !input.unchanged()) fail('C05_FIDELITY_FAILED');
  } catch (error) {
    primary = candidateFailure(zip, error, signal);
  }
  if (reader) { try { await reader.close(); } catch (_) { primary ||= new C05ProbeError('C05_CANDIDATE_REJECTED'); } }
  if (input) { try { input.close(); } catch (_) { primary ||= new C05ProbeError('C05_IO_FAILED'); } }
  if (outputDir) primary = cleanupOwned(outputDir, primary, remove);
  if (primary) throw primary;
  return { verified: true, entries: verified, maximumArchiveRead: input.maximumRequest,
    plaintextRetained: false, metadataConfidentiality: false };
}

module.exports = { createArchive, readArchive, candidateFailure };
