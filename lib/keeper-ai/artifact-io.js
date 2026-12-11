'use strict';

const { withAnchoredDirs, assertProcFdPath } = require('../resident-care-anchor');
const { tryLockReportDirectory } = require('../report-directory-lock');

const RETENTION_MS = 12 * 7 * 86400000;
const MAX_AI_ARTIFACT_BYTES = 4 * 1024 * 1024;
const ANCHOR_PREFIX = 'KEEPER_AI_ARTIFACT';
const ORPHAN_TEMP_PATTERN = /^\.ai-tmp-[0-9a-f-]+\.tmp$/;
const fail = (code, status = 503, cause) => Object.assign(new Error(code), { code, status, cause });

function anchored(fs, path, root, segments, create, work) {
  try { return withAnchoredDirs(fs, path, root, segments, create, work, ANCHOR_PREFIX); }
  catch (error) {
    if (error.code === `${ANCHOR_PREFIX}_PATH_UNSAFE`) throw fail('ARTIFACT_PATH_UNSAFE', 503, error);
    throw error;
  }
}

function scopeSegments(scope) {
  if (!scope || typeof scope.id !== 'string' || !scope.id.trim() || scope.id !== scope.id.trim() ||
      /[\\/\0]/.test(scope.id) || ['.', '..'].includes(scope.id) ||
      !['enclosure', 'reference'].includes(scope.kind)) throw fail('ARTIFACT_SCOPE_INVALID', 400);
  return [scope.id, '.keeper-reports'];
}

function isDiskFullError(error) {
  return ['ENOSPC', 'EDQUOT'].includes(error?.code) || ['ENOSPC', 'EDQUOT'].includes(error?.cause?.code);
}

function assertName(name) {
  if (typeof name !== 'string' || !name || /[\\/\0]/.test(name) || ['.', '..'].includes(name)) {
    throw fail('ARTIFACT_PATH_UNSAFE');
  }
}

function assertDirectory(fs, ctx) {
  const stat = fs.fstatSync(ctx.dirFd);
  if (!stat.isDirectory() || stat.uid !== process.getuid() || (stat.mode & 0o077)) throw fail('ARTIFACT_PATH_UNSAFE');
}

function assertFile(stat) {
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 ||
      stat.uid !== process.getuid() || (stat.mode & 0o077)) throw fail('ARTIFACT_PATH_UNSAFE');
}

function missingSegments(fs, path, notesDir, scope) {
  let current = notesDir;
  for (const part of scopeSegments(scope)) {
    current = path.join(current, part);
    try {
      const stat = fs.lstatSync(current);
      if (stat.isSymbolicLink() || !stat.isDirectory()) throw fail('ARTIFACT_PATH_UNSAFE');
    } catch (error) {
      if (error.code === 'ENOENT') return;
      throw error;
    }
  }
}

function acquireKernelDirLock(dirFd, lockFd) {
  let locked;
  try { locked = lockFd(dirFd); }
  catch (error) { throw fail('ARTIFACT_LOCK_BUSY', 409, error); }
  if (!locked) throw fail('ARTIFACT_LOCK_BUSY', 409);
}

// Under an exclusive kernel directory flock, no writer is active in ctx.dirFd, so any remaining
// `.ai-tmp-*.tmp` entry is strictly a crashed writer's orphan (including a SIGKILL between
// linkSync and unlinkSync, which drops the published target back to nlink === 1).
function recoverOrphanTempsLocked(fs, ctx) {
  let unlinked = false;
  for (const name of fs.readdirSync(`/proc/self/fd/${ctx.dirFd}`)) {
    if (!ORPHAN_TEMP_PATTERN.test(name)) continue;
    const target = `/proc/self/fd/${ctx.dirFd}/${name}`;
    try {
      const stat = fs.lstatSync(target);
      if (stat.isFile() && !stat.isSymbolicLink() && stat.uid === process.getuid() && !(stat.mode & 0o077)) {
        fs.unlinkSync(target);
        unlinked = true;
      }
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
  if (unlinked) fs.fsyncSync(ctx.dirFd);
}

// Recover a file stuck at nlink === 2 ONLY if a matching `.ai-tmp-*.tmp` in the same anchored
// directory shares the exact (dev, ino) AND an exclusive non-blocking flock confirms no live
// writer owns the directory. Real external hardlinks fail closed as ARTIFACT_PATH_UNSAFE.
function tryRecoverLinkedTempInode(fs, ctx, stat, lockFd = tryLockReportDirectory) {
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 2 ||
      stat.uid !== process.getuid() || (stat.mode & 0o077)) return false;
  const temps = fs.readdirSync(`/proc/self/fd/${ctx.dirFd}`).filter(name => ORPHAN_TEMP_PATTERN.test(name));
  if (!temps.length) return false;
  let matched = false;
  for (const name of temps) {
    try {
      const tStat = fs.lstatSync(`/proc/self/fd/${ctx.dirFd}/${name}`);
      if (tStat.isFile() && !tStat.isSymbolicLink() && tStat.dev === stat.dev && tStat.ino === stat.ino) {
        matched = true;
        break;
      }
    } catch (_) {}
  }
  if (!matched) return false;
  // Open a separate directory fd so we do not disturb any outer lock, and attempt non-blocking flock.
  let lockDirFd;
  try {
    lockDirFd = fs.openSync(ctx.dirWant, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
    const lockStat = fs.fstatSync(lockDirFd);
    const curStat = fs.fstatSync(ctx.dirFd);
    if (lockStat.dev !== curStat.dev || lockStat.ino !== curStat.ino) return false;
    if (!lockFd(lockDirFd)) return false;
    recoverOrphanTempsLocked(fs, ctx);
    return true;
  } catch (_) {
    return false;
  } finally {
    if (lockDirFd !== undefined) { try { fs.closeSync(lockDirFd); } catch (_) {} }
  }
}

// Uses a kernel-managed flock on the anchored directory fd (automatically released on fd close
// or process crash/SIGKILL, with zero disk allocation so ENOSPC cannot leave an orphaned lock).
function withScopeArtifactLock({ fs, path, notesDir, scope, work, lockFd = tryLockReportDirectory }) {
  return anchored(fs, path, notesDir, scopeSegments(scope), true, ctx => {
    fs.fchmodSync(ctx.dirFd, 0o700);
    assertDirectory(fs, ctx);
    acquireKernelDirLock(ctx.dirFd, lockFd);
    ctx.recheck();
    recoverOrphanTempsLocked(fs, ctx);
    let committed = false;
    const wrapped = {
      dirFd: ctx.dirFd,
      dirWant: ctx.dirWant,
      recheck: () => ctx.recheck(),
      markCommitted: () => { committed = true; ctx.markCommitted(); }
    };
    const result = work(wrapped);
    try { ctx.recheck(); }
    catch (error) {
      if (committed) throw fail('ARTIFACT_SAVE_UNCERTAIN', 503, error);
      throw error;
    }
    return result;
  });
}

function readAnchoredJsonFile({ fs, path, notesDir, scope, filename, limit = MAX_AI_ARTIFACT_BYTES }) {
  assertName(filename);
  return anchored(fs, path, notesDir, scopeSegments(scope), false, ctx => {
    if (!ctx) { missingSegments(fs, path, notesDir, scope); return null; }
    assertDirectory(fs, ctx);
    let fd;
    try {
      fd = fs.openSync(`/proc/self/fd/${ctx.dirFd}/${filename}`,
        fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    } catch (error) {
      if (error.code === 'ENOENT') { ctx.recheck(); return null; }
      if (['ELOOP', 'EISDIR', 'ENXIO'].includes(error.code)) throw fail('ARTIFACT_PATH_UNSAFE', 503, error);
      throw error;
    }
    try {
      let stat = fs.fstatSync(fd);
      if (stat.nlink === 2 && tryRecoverLinkedTempInode(fs, ctx, stat)) {
        stat = fs.fstatSync(fd);
      }
      assertFile(stat);
      if (!Number.isSafeInteger(stat.size) || stat.size < 0) throw fail('ARTIFACT_PATH_UNSAFE');
      if (stat.size > limit) throw fail('ARTIFACT_TOO_LARGE');
      assertProcFdPath(fs, fd, path.join(ctx.dirWant, filename), ANCHOR_PREFIX);
      const bytes = Buffer.alloc(stat.size);
      let offset = 0;
      while (offset < bytes.length) {
        const count = fs.readSync(fd, bytes, offset, bytes.length - offset, offset);
        if (!Number.isSafeInteger(count) || count <= 0 || count > bytes.length - offset) throw fail('ARTIFACT_CORRUPT');
        offset += count;
      }
      if (fs.readSync(fd, Buffer.alloc(1), 0, 1, offset) || fs.fstatSync(fd).size !== stat.size) throw fail('ARTIFACT_CORRUPT');
      ctx.recheck();
      let parsed;
      try { parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); }
      catch (error) { throw fail('ARTIFACT_CORRUPT', 503, error); }
      // Never let a persisted JSON `null`, array, or primitive masquerade as ENOENT absence.
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw fail('ARTIFACT_CORRUPT');
      return parsed;
    } finally { fs.closeSync(fd); }
  });
}

function inspect(fs, ctx, filename) {
  try {
    let stat = fs.lstatSync(`/proc/self/fd/${ctx.dirFd}/${filename}`);
    if (stat.nlink === 2 && tryRecoverLinkedTempInode(fs, ctx, stat)) {
      stat = fs.lstatSync(`/proc/self/fd/${ctx.dirFd}/${filename}`);
    }
    assertFile(stat);
    return stat;
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

function cleanupOwnedTemp(fs, temp, identity) {
  try {
    const stat = fs.lstatSync(temp);
    if (stat.isFile() && !stat.isSymbolicLink() && stat.dev === identity.dev && stat.ino === identity.ino) {
      fs.unlinkSync(temp);
    }
  } catch (_) {}
}

function writeInContext({ fs, path, crypto, filename, bytes, noOverwrite, ctx }) {
  fs.fchmodSync(ctx.dirFd, 0o700);
  assertDirectory(fs, ctx);
  const original = inspect(fs, ctx, filename);
  if (original && noOverwrite) throw fail('ARTIFACT_EXISTS', 409);
  const name = `.ai-tmp-${crypto.randomUUID()}.tmp`;
  const temp = `/proc/self/fd/${ctx.dirFd}/${name}`;
  const destination = `/proc/self/fd/${ctx.dirFd}/${filename}`;
  let fd, identity, visible = false, tempRemoved = false;
  try {
    fd = fs.openSync(temp, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY |
      fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK, 0o600);
    identity = fs.fstatSync(fd);
    assertFile(identity);
    assertProcFdPath(fs, fd, path.join(ctx.dirWant, name), ANCHOR_PREFIX);
    let offset = 0;
    while (offset < bytes.length) {
      const n = fs.writeSync(fd, bytes, offset, bytes.length - offset);
      if (!Number.isSafeInteger(n) || n <= 0 || n > bytes.length - offset) throw fail('ARTIFACT_SAVE_FAILED');
      offset += n;
    }
    fs.fsyncSync(fd);
    const closing = fd; fd = undefined; fs.closeSync(closing);
    ctx.recheck();
    if (noOverwrite) {
      // Atomic kernel link(2) fails with EEXIST if a competing destination appeared concurrently.
      try { fs.linkSync(temp, destination); }
      catch (linkErr) {
        if (linkErr.code === 'EEXIST') throw fail('ARTIFACT_EXISTS', 409, linkErr);
        throw linkErr;
      }
      visible = true;
      ctx.markCommitted();
      fs.unlinkSync(temp);
      tempRemoved = true;
    } else {
      const current = inspect(fs, ctx, filename);
      if (original ? !current || current.dev !== original.dev || current.ino !== original.ino : current) {
        throw fail('ARTIFACT_CONFLICT', 409);
      }
      fs.renameSync(temp, destination);
      visible = true;
      tempRemoved = true;
      ctx.markCommitted();
    }
    fs.fsyncSync(ctx.dirFd);
    ctx.recheck();
  } catch (error) {
    if (visible) throw fail('ARTIFACT_SAVE_UNCERTAIN', 503, error);
    if (isDiskFullError(error)) throw fail('ARTIFACT_DISK_FULL', 503, error);
    if (error.code === `${ANCHOR_PREFIX}_PATH_UNSAFE`) throw fail('ARTIFACT_PATH_UNSAFE', 503, error);
    if (error.code?.startsWith('ARTIFACT_')) throw error;
    throw fail('ARTIFACT_SAVE_FAILED', 503, error);
  } finally {
    if (fd !== undefined) { try { fs.closeSync(fd); } catch (_) {} }
    if (identity && !tempRemoved) cleanupOwnedTemp(fs, temp, identity);
  }
}

function writeAnchoredJsonFile({ fs, path, crypto, notesDir, scope, filename, value,
  limit = MAX_AI_ARTIFACT_BYTES, noOverwrite = false, ctx = null, lockFd }) {
  assertName(filename);
  const bytes = Buffer.from(JSON.stringify(value), 'utf8');
  if (bytes.length > limit) throw fail('ARTIFACT_TOO_LARGE');
  const write = context => writeInContext({ fs, path, crypto, filename, bytes, noOverwrite, ctx: context });
  if (ctx) return write(ctx);
  return withScopeArtifactLock({ fs, path, notesDir, scope, work: write, ...(lockFd ? { lockFd } : {}) });
}

function listAnchoredFilenames({ fs, path, notesDir, scope, prefix, suffix = '.json' }) {
  return anchored(fs, path, notesDir, scopeSegments(scope), false, ctx => {
    if (!ctx) { missingSegments(fs, path, notesDir, scope); return []; }
    assertDirectory(fs, ctx);
    const names = fs.readdirSync(`/proc/self/fd/${ctx.dirFd}`).filter(name => name.startsWith(prefix) && name.endsWith(suffix));
    for (const name of names) inspect(fs, ctx, name);
    ctx.recheck();
    return names;
  });
}

function unlinkAnchoredFileInCtx({ fs, ctx, filename }) {
  assertName(filename);
  if (!inspect(fs, ctx, filename)) return;
  ctx.recheck();
  try { fs.unlinkSync(`/proc/self/fd/${ctx.dirFd}/${filename}`); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
}

module.exports = { RETENTION_MS, scopeSegments, isDiskFullError,
  withScopeArtifactLock, readAnchoredJsonFile, writeAnchoredJsonFile, listAnchoredFilenames, unlinkAnchoredFileInCtx };
