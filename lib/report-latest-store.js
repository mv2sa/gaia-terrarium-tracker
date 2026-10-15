'use strict';

const crypto = require('crypto');
const {
  withAnchoredDirs,
  assertProcFdPath
} = require('./resident-care-anchor');
const { validateReport, validateLatestRecord } = require('./report-response-validation');

const LATEST_LIMIT = 32 * 1024 * 1024;
const ANCHOR_PREFIX = 'KEEPER_REPORT';

function storeError(code, cause) {
  return Object.assign(new Error(code), { code, cause });
}

function sameIdentity(left, right) {
  return left === null ? right === null : Boolean(right && left.dev === right.dev && left.ino === right.ino);
}

function inspectDestination(fs, path, dirFd, name) {
  const target = `/proc/self/fd/${dirFd}/${name}`;
  try {
    const stat = fs.lstatSync(target);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || (stat.mode & 0o077) !== 0) {
      throw storeError('REPORT_PATH_UNSAFE');
    }
    return stat;
  } catch (error) {
    if (error && error.code === 'ENOENT') return null;
    throw error;
  }
}

function readBytes(fs, path, dirWant, dirFd, name) {
  const target = `/proc/self/fd/${dirFd}/${name}`;
  let fd;
  try {
    fd = fs.openSync(target, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  } catch (error) {
    if (error && error.code === 'ENOENT') return null;
    throw error;
  }
  let operationError = null;
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || (stat.mode & 0o077) !== 0 || !Number.isSafeInteger(stat.size) || stat.size < 0) {
      throw storeError('REPORT_PATH_UNSAFE');
    }
    assertProcFdPath(fs, fd, path.join(dirWant, name), ANCHOR_PREFIX);
    if (stat.size > LATEST_LIMIT) throw storeError('REPORT_LATEST_TOO_LARGE');
    const bytes = Buffer.alloc(stat.size);
    let offset = 0;
    while (offset < bytes.length) {
      const count = fs.readSync(fd, bytes, offset, Math.min(64 * 1024, bytes.length - offset), offset);
      if (!Number.isSafeInteger(count) || count <= 0) throw storeError('REPORT_LATEST_CHANGED');
      offset += count;
    }
    const probe = Buffer.alloc(1);
    if (fs.readSync(fd, probe, 0, 1, offset) !== 0 || fs.fstatSync(fd).size !== stat.size) {
      throw storeError('REPORT_LATEST_CHANGED');
    }
    return bytes;
  } catch (error) {
    operationError = error;
    throw error;
  } finally {
    try { fs.closeSync(fd); } catch (error) { if (!operationError) throw error; }
  }
}

function writeAll(fs, fd, bytes) {
  let offset = 0;
  while (offset < bytes.length) {
    const remaining = bytes.length - offset;
    const count = fs.writeSync(fd, bytes, offset, remaining);
    if (!Number.isSafeInteger(count) || count <= 0 || count > remaining) throw storeError('REPORT_WRITE_FAILED');
    offset += count;
  }
}

function createReportLatestStore({
  fs,
  path,
  notesDir,
  dateFactory = () => new Date(),
  processId = process.pid,
  nowMs = Date.now,
  randomBytes = crypto.randomBytes
}) {
  const activeGenerations = new Set();

  function scopeSegments(scope) {
    if (!scope || typeof scope.id !== 'string' || !scope.id.trim() ||
        scope.id === '.' || scope.id === '..' || /[\\/\0]/.test(scope.id) ||
        !['enclosure', 'reference'].includes(scope.kind)) throw storeError('REPORT_SCOPE_INVALID');
    return [scope.id, '.keeper-reports'];
  }

  function unavailable(error) {
    if (error && error.code === 'REPORT_LATEST_UNAVAILABLE') return error;
    return storeError('REPORT_LATEST_UNAVAILABLE', error);
  }

  function assertMissingSegmentsAreAbsent(scope) {
    let current = notesDir;
    for (const segment of scopeSegments(scope)) {
      current = path.join(current, segment);
      let stat;
      try { stat = fs.lstatSync(current); } catch (error) {
        if (error && error.code === 'ENOENT') return;
        throw error;
      }
      if (stat.isSymbolicLink() || !stat.isDirectory()) throw storeError('REPORT_PATH_UNSAFE');
    }
  }

  function read(scope) {
    const segments = scopeSegments(scope);
    try {
      const bytes = withAnchoredDirs(fs, path, notesDir, segments, false, context => {
        if (!context) {
          assertMissingSegmentsAreAbsent(scope);
          return null;
        }
        const directoryStat = fs.fstatSync(context.dirFd);
        if ((directoryStat.mode & 0o077) !== 0) throw storeError('REPORT_PATH_UNSAFE');
        const contents = readBytes(fs, path, context.dirWant, context.dirFd, 'latest.json');
        context.recheck();
        return contents;
      }, ANCHOR_PREFIX);
      if (bytes === null) return validateLatestRecord({
        contract_version: 'keeper-report-latest-v1', scope: { id: scope.id, kind: scope.kind },
        status: 'absent', saved_at: null, report: null
      }, scope);
      let record;
      try {
        const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
        record = JSON.parse(text);
      } catch (error) {
        throw storeError('REPORT_LATEST_CORRUPT', error);
      }
      if (record?.status !== 'saved') throw storeError('REPORT_LATEST_CORRUPT');
      return validateLatestRecord(record, scope);
    } catch (error) {
      if (error && error.code === 'ENOENT') throw unavailable(error);
      throw unavailable(error);
    }
  }

  function publish(scope, report) {
    const segments = scopeSegments(scope);
    let record;
    let content;
    try {
      validateReport(report, scope);
      const now = dateFactory();
      const savedAt = now instanceof Date ? now.toISOString() : new Date(now).toISOString();
      record = validateLatestRecord({
        contract_version: 'keeper-report-latest-v1', scope: { id: scope.id, kind: scope.kind },
        status: 'saved', saved_at: savedAt, report
      }, scope);
      content = Buffer.from(JSON.stringify(record), 'utf8');
      if (content.length > LATEST_LIMIT) throw storeError('REPORT_SAVE_TOO_LARGE');
    } catch (error) {
      if (error && error.code === 'REPORT_SAVE_TOO_LARGE') throw error;
      throw storeError('REPORT_SAVE_FAILED', error);
    }

    try {
      return withAnchoredDirs(fs, path, notesDir, segments, true, context => {
        fs.fchmodSync(context.dirFd, 0o700);
        const dirStat = fs.fstatSync(context.dirFd);
        if (!dirStat.isDirectory() || (dirStat.mode & 0o077) !== 0) throw storeError('REPORT_PATH_UNSAFE');
        const original = inspectDestination(fs, path, context.dirFd, 'latest.json');
        const temporaryName = `.latest.${processId}.${nowMs()}.${randomBytes(16).toString('hex')}.tmp`;
        const temporaryPath = `/proc/self/fd/${context.dirFd}/${temporaryName}`;
        const destinationPath = `/proc/self/fd/${context.dirFd}/latest.json`;
        let fd;
        let createdIdentity = null;
        let replacementVisible = false;
        try {
          fd = fs.openSync(temporaryPath,
            fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY |
            fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK, 0o600);
          const tempStat = fs.fstatSync(fd);
          if (Number.isSafeInteger(tempStat.dev) && Number.isSafeInteger(tempStat.ino)) {
            createdIdentity = { dev: tempStat.dev, ino: tempStat.ino };
          }
          if (!tempStat.isFile() || tempStat.nlink !== 1) throw storeError('REPORT_PATH_UNSAFE');
          assertProcFdPath(fs, fd, path.join(context.dirWant, temporaryName), ANCHOR_PREFIX);
          writeAll(fs, fd, content);
          fs.fsyncSync(fd);
          const closedFd = fd;
          fd = undefined;
          fs.closeSync(closedFd);
          context.recheck();
          const current = inspectDestination(fs, path, context.dirFd, 'latest.json');
          if (!sameIdentity(original, current)) throw storeError('REPORT_DESTINATION_CHANGED');
          fs.renameSync(temporaryPath, destinationPath);
          replacementVisible = true;
          fs.fsyncSync(context.dirFd);
          context.markCommitted();
          return record;
        } catch (error) {
          if (replacementVisible) throw storeError('REPORT_SAVE_UNCERTAIN', error);
          throw error;
        } finally {
          if (fd !== undefined) {
            const cleanupFd = fd;
            fd = undefined;
            try { fs.closeSync(cleanupFd); } catch (_) { /* Preserve the primary operation outcome. */ }
          }
          if (createdIdentity && !replacementVisible) {
            try {
              const named = fs.lstatSync(temporaryPath);
              if (named.isFile() && !named.isSymbolicLink() && named.nlink === 1 &&
                  named.dev === createdIdentity.dev && named.ino === createdIdentity.ino) fs.unlinkSync(temporaryPath);
            } catch (_) { /* Cleanup is limited to our inode; publication result remains authoritative. */ }
          }
        }
      }, ANCHOR_PREFIX);
    } catch (error) {
      if (error && error.code === 'REPORT_SAVE_UNCERTAIN') throw error;
      throw storeError('REPORT_SAVE_FAILED', error);
    }
  }

  async function withGeneration(scopeId, operation) {
    if (activeGenerations.has(scopeId)) throw storeError('REPORT_GENERATION_IN_PROGRESS');
    activeGenerations.add(scopeId);
    try {
      return await operation();
    } finally {
      activeGenerations.delete(scopeId);
    }
  }

  return { read, publish, withGeneration };
}

module.exports = { createReportLatestStore, LATEST_LIMIT };
