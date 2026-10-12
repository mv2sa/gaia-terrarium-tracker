'use strict';

const path = require('path');
const { constants } = require('fs');
const crypto = require('crypto');
const { requireArchive, archiveError, COMPANION_PATH, MANIFEST_PATH, chunkPath, createArchiveBudget } = require('./archive-contract');

function sameIdentity(a, b) {
  return a.dev === b.dev && a.ino === b.ino;
}

function privateStat(stat, directory) {
  requireArchive(!stat.isSymbolicLink() && stat.uid === process.getuid()
    && (stat.mode & 0o777) === (directory ? 0o700 : 0o600), 'permissions');
  requireArchive(directory ? stat.isDirectory() : stat.isFile() && stat.nlink === 1, 'file_type');
}

function inspectPaths(fs, outputDir, sourcePath) {
  for (const value of [outputDir, sourcePath]) {
    requireArchive(typeof value === 'string' && path.isAbsolute(value) && path.normalize(value) === value, 'path');
    requireArchive(!value.includes('\0') && fs.realpathSync(value) === value, 'path');
  }
  requireArchive(sourcePath !== outputDir && !sourcePath.startsWith(outputDir + path.sep)
    && !outputDir.startsWith(sourcePath + path.sep), 'source_overlap');
  const ancestors = new Map();
  let current = outputDir;
  while (true) {
    const stat = fs.lstatSync(current);
    requireArchive(stat.isDirectory() && !stat.isSymbolicLink(), 'path');
    ancestors.set(current, stat);
    if (current === path.dirname(current)) break;
    current = path.dirname(current);
  }
  privateStat(ancestors.get(outputDir), true);
  privateStat(fs.lstatSync(sourcePath), false);
  return ancestors;
}

function archivePath(relative) {
  if (relative === COMPANION_PATH || relative === MANIFEST_PATH) return;
  const match = /^sensor-authority\/(sensor_[a-z_]+)\/(\d{4})\.ndjson$/.exec(relative);
  requireArchive(match && relative === chunkPath(match[1], Number(match[2])), 'path');
}

function createExportStage({ fs, outputDir, sourcePath, limits }) {
  const ancestors = inspectPaths(fs, outputDir, sourcePath);
  const directories = new Map();
  const records = [];
  const fds = new Set();
  const budget = createArchiveBudget(limits);

  function checkDirectories() {
    for (const [name, identity] of [...ancestors, ...directories]) {
      const stat = fs.lstatSync(name);
      requireArchive(stat.isDirectory() && !stat.isSymbolicLink() && sameIdentity(stat, identity), 'identity');
    }
    privateStat(fs.lstatSync(outputDir), true);
    for (const name of directories.keys()) privateStat(fs.lstatSync(name), true);
  }

  function ensureDirectories(relative) {
    let current = outputDir;
    for (const part of relative.split('/').slice(0, -1)) {
      checkDirectories();
      current = path.join(current, part);
      if (!directories.has(current)) {
        fs.mkdirSync(current, { mode: 0o700 });
        const stat = fs.lstatSync(current);
        privateStat(stat, true);
        directories.set(current, stat);
      }
    }
  }

  function verify(record) {
    checkDirectories();
    const stat = fs.lstatSync(record.filePath);
    privateStat(stat, false);
    requireArchive(sameIdentity(stat, record.identity), 'identity');
  }

  function openRecord(relative, temporary) {
    ensureDirectories(relative);
    const filePath = path.join(outputDir, relative);
    const fd = fs.openSync(filePath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    fds.add(fd);
    const identity = fs.fstatSync(fd);
    const record = { filePath, path: relative, identity, temporary, size: 0 };
    records.push(record);
    privateStat(identity, false);
    const hash = crypto.createHash('sha256');
    let closed = false;
    return {
      write(bytes) {
        requireArchive(!closed && Buffer.isBuffer(bytes), 'write');
        verify(record);
        requireArchive(record.size + bytes.length <= limits.maxEntryBytes, 'entry_quota');
        budget.addBytes(bytes.length);
        let offset = 0;
        while (offset < bytes.length) {
          const written = fs.writeSync(fd, bytes, offset, bytes.length - offset);
          requireArchive(Number.isSafeInteger(written) && written > 0 && written <= bytes.length - offset, 'write');
          offset += written;
        }
        hash.update(bytes);
        record.size += bytes.length;
      },
      finish() {
        requireArchive(!closed, 'write');
        verify(record);
        fs.fsyncSync(fd);
        fs.closeSync(fd);
        fds.delete(fd);
        closed = true;
        record.sha256 = hash.digest('hex');
        return { path: relative, size: record.size, sha256: record.sha256 };
      }
    };
  }

  function openFile(relative) {
    archivePath(relative);
    budget.addEntry();
    return openRecord(relative, false);
  }

  function* readBlocks(relative) {
    const record = records.find(item => item.path === relative);
    requireArchive(record && !record.temporary, 'read');
    verify(record);
    const fd = fs.openSync(record.filePath, constants.O_RDONLY | constants.O_NOFOLLOW);
    fds.add(fd);
    try {
      requireArchive(sameIdentity(fs.fstatSync(fd), record.identity), 'identity');
      const buffer = Buffer.allocUnsafe(65536);
      let size;
      while ((size = fs.readSync(fd, buffer, 0, buffer.length, null)) > 0) yield Buffer.from(buffer.subarray(0, size));
      verify(record);
    } finally {
      fs.closeSync(fd);
      fds.delete(fd);
    }
  }

  function validationPath() {
    const relative = 'sensor-authority/.validation/authority.sqlite';
    openRecord(relative, true).finish();
    return path.join(outputDir, relative);
  }

  function removeValidation() {
    const record = records.find(item => item.temporary);
    verify(record);
    fs.unlinkSync(record.filePath);
    records.splice(records.indexOf(record), 1);
    const directory = path.dirname(record.filePath);
    fs.rmdirSync(directory);
    directories.delete(directory);
  }

  function finish() {
    checkDirectories();
    for (const record of records) verify(record);
    for (const directory of directories.keys()) {
      const fd = fs.openSync(directory, constants.O_RDONLY | constants.O_NOFOLLOW);
      try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    }
    return records.map(({ path: name, filePath, size, sha256 }) => ({ path: name, filePath, size, sha256 }));
  }

  function cleanup(preserveTemporary = false) {
    let failed = false;
    for (const fd of fds) {
      try { fs.closeSync(fd); } catch (_) { failed = true; }
    }
    fds.clear();
    for (const record of [...records].reverse()) {
      if (preserveTemporary && record.temporary) continue;
      try { verify(record); fs.unlinkSync(record.filePath); } catch (_) { failed = true; }
    }
    for (const [directory, identity] of [...directories].reverse()) {
      try {
        requireArchive(sameIdentity(fs.lstatSync(directory), identity), 'identity');
        fs.rmdirSync(directory);
      } catch (_) { failed = true; }
    }
    if (failed) throw archiveError('cleanup');
  }

  return { openFile, readBlocks, validationPath, removeValidation, finish, cleanup };
}

module.exports = { createExportStage };
