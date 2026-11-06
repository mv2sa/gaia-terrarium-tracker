'use strict';

const nodeFs = require('fs');
const nativeWriteFileSync = nodeFs.writeFileSync;

function createAtomicWriter({
  fs,
  processId = process.pid,
  nowMs = () => Date.now(),
  random = () => Math.random()
}) {
  function writeFileAtomic(file, content) {
    const tmp = `${file}.${processId}.${nowMs()}.${random().toString(36).slice(2)}.tmp`;
    fs.writeFileSync(tmp, content);
    fs.renameSync(tmp, file);
  }

  return { writeFileAtomic };
}

function writeFileAndSync(fs, file, content, mode = 0o600) {
  const descriptor = fs.openSync(file, 'w', mode);
  try {
    if (typeof fs.writeSync === 'function' && fs.writeFileSync === nativeWriteFileSync) {
      writeAll(fs, descriptor, Buffer.isBuffer(content) ? content : Buffer.from(String(content), 'utf8'));
    } else {
      fs.writeFileSync(descriptor, content, Buffer.isBuffer(content) ? undefined : 'utf8');
    }
    fs.fsyncSync(descriptor);
  } finally {
    fs.closeSync(descriptor);
  }
}

function writeAll(fs, descriptor, bytes) {
  let offset = 0;
  while (offset < bytes.length) {
    const written = fs.writeSync(descriptor, bytes, offset, bytes.length - offset, null);
    if (!Number.isInteger(written) || written <= 0) throw new Error('Short write while writing durable file.');
    offset += written;
  }
}

// Secure, durable replacement primitive used by small filesystem transactions.  Unlike the
// historical helper above this never follows a pre-created temporary symlink and commits the
// parent directory entry before returning.
function writeFileAtomicDurable(fs, file, content, options = {}) {
  const path = require('path');
  const crypto = require('crypto');
  const directory = path.dirname(file);
  const temporary = `${file}.${process.pid}.${Date.now()}.${crypto.randomBytes(8).toString('hex')}.tmp`;
  const flags = (fs.constants.O_CREAT || 64) | (fs.constants.O_EXCL || 128) | (fs.constants.O_WRONLY || 1) | (fs.constants.O_NOFOLLOW || 0);
  let fd;
  try {
    fd = fs.openSync(temporary, flags, options.mode || 0o600);
    const bytes = Buffer.isBuffer(content) ? content : Buffer.from(String(content), options.encoding || 'utf8');
    writeAll(fs, fd, bytes);
    fs.fsyncSync(fd);
    fs.closeSync(fd); fd = undefined;
    fs.renameSync(temporary, file);
    fsyncDirectory(fs, directory);
  } catch (error) {
    if (fd !== undefined) { try { fs.closeSync(fd); } catch (_) {} }
    try { fs.unlinkSync(temporary); } catch (_) {}
    throw error;
  }
}

function fsyncDirectory(fs, directory) {
  const descriptor = fs.openSync(directory, 'r');
  try {
    fs.fsyncSync(descriptor);
  } finally {
    fs.closeSync(descriptor);
  }
}

const { writeFileAtomicFromStream, getAtomicStreamCleanup } = require('./atomic-write-stream');

module.exports = {
  createAtomicWriter,
  writeFileAndSync,
  writeFileAtomicDurable,
  fsyncDirectory,
  writeFileAtomicFromStream,
  getAtomicStreamCleanup
};
