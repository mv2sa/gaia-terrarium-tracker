'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { types } = require('node:util');

const O_DIRECTORY = fs.constants.O_DIRECTORY;
const O_NOFOLLOW = fs.constants.O_NOFOLLOW;
const O_CLOEXEC = fs.constants.O_CLOEXEC;
const O_NONBLOCK = fs.constants.O_NONBLOCK;
const failures = new WeakMap();
const typedArrayLength = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(Uint8Array.prototype), 'length').get;

function outcome(published = false, durable = false, quiescent = true, cleanupComplete = true) {
  return { published, durable, quiescent, cleanupComplete };
}

function publicationError(code, status = outcome()) {
  const error = new Error(code);
  error.code = code;
  failures.set(error, Object.freeze({ code, outcome: Object.freeze({ ...status }) }));
  return error;
}

function getPublicationFailure(error) { return failures.get(error); }

function rawCode(error) {
  if (types.isProxy(error) || error === null || (typeof error !== 'object' && typeof error !== 'function')) return '';
  const descriptor = Object.getOwnPropertyDescriptor(error, 'code');
  return descriptor && Object.hasOwn(descriptor, 'value') && typeof descriptor.value === 'string'
    ? descriptor.value : '';
}

function codeForFs(error, stage) {
  const code = rawCode(error);
  if (code === 'ENOSPC') return 'C07B_DISK_FULL';
  if (code === 'EEXIST' && stage === 'noreplace') return 'C07B_CONFLICT';
  if (stage === 'root' && ['ENOENT', 'ELOOP', 'ENOTDIR', 'EACCES', 'EPERM'].includes(code)) {
    return 'C07B_UNSAFE_PATH';
  }
  if (stage === 'read' && code === 'ENOENT') return 'C07B_KEY_UNAVAILABLE';
  if (stage === 'read' && ['ELOOP', 'ENOTDIR', 'EACCES', 'EPERM'].includes(code)) return 'C07B_UNSAFE_PATH';
  return 'C07B_IO_FAILED';
}

function statIdentity(stat) { return { dev: stat.dev, ino: stat.ino, uid: stat.uid, mode: stat.mode & 0o7777 }; }

function sameIdentity(left, right) {
  return left.dev === right.dev && left.ino === right.ino && left.uid === right.uid && left.mode === right.mode;
}

function sameFileState(left, right) {
  return left.dev === right.dev && left.ino === right.ino && left.size === right.size &&
    left.nlink === right.nlink && left.uid === right.uid && left.mode === right.mode &&
    left.mtimeMs === right.mtimeMs && left.ctimeMs === right.ctimeMs;
}

function safeDirectoryStat(stat) {
  const uid = process.getuid();
  const ownerTrusted = stat.uid === 0 || stat.uid === uid;
  const writableByGroupOrWorld = (stat.mode & 0o022) !== 0;
  const sticky = (stat.mode & 0o1000) !== 0;
  return stat.isDirectory() && ownerTrusted && (!writableByGroupOrWorld || sticky);
}

function assertNoKnownAlias(leftTree, rightTree) {
  for (const left of leftTree.nodes) {
    for (const right of rightTree.nodes) {
      if (left.dev === right.dev && left.ino === right.ino && left.path !== right.path) {
        throw publicationError('C07B_UNSAFE_PATH');
      }
    }
  }
}

function closeFd(fsImpl, fd, status) {
  try { fsImpl.closeSync(fd); }
  catch (_) {
    status.quiescent = false;
    throw publicationError('C07B_UNSETTLED', status);
  }
}

function openDirectoryTree(fsImpl, absolutePath) {
  const descriptors = [];
  const nodes = [];
  const directoryFlags = fs.constants.O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC;
  let currentFd;
  let cursor = '/';
  try {
    currentFd = fsImpl.openSync('/', directoryFlags);
    descriptors.push(currentFd);
    let stat = fsImpl.fstatSync(currentFd);
    if (!safeDirectoryStat(stat)) throw publicationError('C07B_UNSAFE_PATH');
    nodes.push({ fd: currentFd, path: '/', dev: stat.dev, ino: stat.ino, identity: statIdentity(stat) });
    for (const segment of absolutePath.split(path.sep).filter(Boolean)) {
      const nextPath = `/proc/self/fd/${currentFd}/${segment}`;
      const nextFd = fsImpl.openSync(nextPath, directoryFlags);
      descriptors.push(nextFd);
      currentFd = nextFd;
      cursor = path.join(cursor, segment);
      stat = fsImpl.fstatSync(currentFd);
      if (!safeDirectoryStat(stat) || fsImpl.realpathSync(`/proc/self/fd/${currentFd}`) !== cursor) {
        throw publicationError('C07B_UNSAFE_PATH');
      }
      nodes.push({ fd: currentFd, path: cursor, dev: stat.dev, ino: stat.ino, identity: statIdentity(stat) });
    }
    return { path: absolutePath, fd: currentFd, descriptors, nodes, stat };
  } catch (error) {
    const status = outcome(false, false, true, true);
    let closeFailed = false;
    for (let index = descriptors.length - 1; index >= 0; index--) {
      try { fsImpl.closeSync(descriptors[index]); }
      catch (_) { closeFailed = true; }
    }
    if (closeFailed) {
      status.quiescent = false;
      throw publicationError('C07B_UNSETTLED', status);
    }
    const safe = getPublicationFailure(error);
    if (safe) throw error;
    throw publicationError(codeForFs(error, 'root'), status);
  }
}

function comparePin(existing, actual) {
  return !existing || sameIdentity(existing, actual);
}

function createRootSession({ fsImpl, notesDir, protectedRoot, recoveryRoot, dataRoots, pins }) {
  const directories = new Map();
  const status = outcome();

  function assertAliases() {
    const recoveryTree = directories.get(recoveryRoot);
    const protectedTree = directories.get(protectedRoot);
    assertNoKnownAlias(recoveryTree, protectedTree);
    for (const sourceRoot of dataRoots) {
      assertNoKnownAlias(recoveryTree, directories.get(sourceRoot));
      if (sourceRoot !== notesDir) assertNoKnownAlias(protectedTree, directories.get(sourceRoot));
    }
    assertNoKnownAlias(recoveryTree, protectedTree);
  }

  function assertPlacement() {
    try {
      for (const tree of directories.values()) {
        for (const node of tree.nodes) {
          const descriptorStat = fsImpl.fstatSync(node.fd);
          const pathStat = fsImpl.lstatSync(node.path);
          if (!safeDirectoryStat(descriptorStat) || !sameIdentity(statIdentity(descriptorStat), node.identity) ||
              !safeDirectoryStat(pathStat) || !sameIdentity(statIdentity(pathStat), node.identity) ||
              fsImpl.realpathSync(`/proc/self/fd/${node.fd}`) !== node.path) {
            throw publicationError('C07B_UNSAFE_PATH');
          }
        }
      }
      for (const [name, root] of [['protectedRoot', protectedRoot], ['recoveryRoot', recoveryRoot]]) {
        const tree = directories.get(root);
        const actual = statIdentity(fsImpl.fstatSync(tree.fd));
        if (actual.uid !== process.getuid() || actual.mode !== 0o700 || !sameIdentity(pins[name], actual)) {
          throw publicationError('C07B_UNSAFE_PATH');
        }
      }
      assertAliases();
      return true;
    } catch (_) { throw publicationError('C07B_UNSAFE_PATH'); }
  }

  try {
    const paths = [...new Set([notesDir, protectedRoot, recoveryRoot, ...dataRoots])];
    for (const target of paths) directories.set(target, openDirectoryTree(fsImpl, target));
    const uid = process.getuid();
    for (const [name, target] of [['protectedRoot', protectedRoot], ['recoveryRoot', recoveryRoot]]) {
      const tree = directories.get(target);
      const stat = tree.stat;
      if (stat.uid !== uid || (stat.mode & 0o7777) !== 0o700) {
        throw publicationError('C07B_UNSAFE_PATH', status);
      }
      const actual = statIdentity(stat);
      if (!comparePin(pins[name], actual)) throw publicationError('C07B_UNSAFE_PATH', status);
      if (!pins[name]) pins[name] = Object.freeze(actual);
    }
    assertAliases();
    const recoveryTree = directories.get(recoveryRoot);
    return Object.freeze({
      protectedFd: directories.get(protectedRoot).fd,
      recoveryFd: recoveryTree.fd,
      assertPlacement,
      close() {
        let closeFailed = false;
        for (const tree of [...directories.values()].reverse()) {
          for (let index = tree.descriptors.length - 1; index >= 0; index--) {
            try { fsImpl.closeSync(tree.descriptors[index]); }
            catch (_) { closeFailed = true; }
          }
        }
        if (closeFailed) {
          status.quiescent = false;
          throw publicationError('C07B_UNSETTLED', status);
        }
      }
    });
  } catch (error) {
    let closeFailed = false;
    for (const tree of [...directories.values()].reverse()) {
      for (let index = tree.descriptors.length - 1; index >= 0; index--) {
        try { fsImpl.closeSync(tree.descriptors[index]); }
        catch (_) { closeFailed = true; }
      }
    }
    if (closeFailed) {
      status.quiescent = false;
      throw publicationError('C07B_UNSETTLED', status);
    }
    throw error;
  }
}

function safeLeaf(leaf) {
  return typeof leaf === 'string' && leaf.length > 0 && leaf.length <= 64 &&
    path.basename(leaf) === leaf && !/[\\/\0]/.test(leaf) && leaf !== '.' && leaf !== '..';
}

function assertLeafAbsent(fsImpl, directoryFd, leaf) {
  if (!safeLeaf(leaf)) throw publicationError('C07B_INVALID_INPUT');
  const target = `/proc/self/fd/${directoryFd}/${leaf}`;
  try { fsImpl.lstatSync(target); throw publicationError('C07B_CONFLICT'); }
  catch (error) {
    if (getPublicationFailure(error)) throw error;
    if (rawCode(error) === 'ENOENT') return;
    throw publicationError(codeForFs(error, 'write'));
  }
}

function validPrivateStat(stat, requiredLinks) {
  const uid = process.getuid();
  return stat.isFile() && stat.uid === uid && (stat.mode & 0o7777) === 0o600 &&
    stat.nlink === requiredLinks;
}

function readPrivateFile(fsImpl, directoryFd, leaf, maxBytes) {
  if (!safeLeaf(leaf)) throw publicationError('C07B_INVALID_INPUT');
  const target = `/proc/self/fd/${directoryFd}/${leaf}`;
  let fd;
  let bytes;
  try {
    fd = fsImpl.openSync(target, fs.constants.O_RDONLY | O_NOFOLLOW | O_CLOEXEC | O_NONBLOCK);
    const initial = fsImpl.fstatSync(fd);
    if (!validPrivateStat(initial, 1) || initial.size < 0 || initial.size > maxBytes) {
      throw publicationError('C07B_UNSAFE_PATH');
    }
    bytes = Buffer.alloc(initial.size);
    let offset = 0;
    while (offset < bytes.length) {
      const count = fsImpl.readSync(fd, bytes, offset, bytes.length - offset, offset);
      if (!Number.isInteger(count) || count <= 0 || count > bytes.length - offset) {
        throw publicationError('C07B_IO_FAILED');
      }
      offset += count;
    }
    const final = fsImpl.fstatSync(fd);
    const pathStat = fsImpl.lstatSync(target);
    if (!sameFileState(initial, final) || !validPrivateStat(pathStat, 1) ||
        pathStat.dev !== initial.dev || pathStat.ino !== initial.ino || pathStat.size !== initial.size) {
      throw publicationError('C07B_UNSAFE_PATH');
    }
    const closing = fd;
    fd = undefined;
    closeFd(fsImpl, closing, outcome(false, false, true, true));
    return bytes;
  } catch (error) {
    if (bytes) bytes.fill(0);
    if (fd !== undefined) {
      const closing = fd;
      fd = undefined;
      try { fsImpl.closeSync(closing); }
      catch (_) { throw publicationError('C07B_UNSETTLED', outcome(false, false, false, true)); }
    }
    if (getPublicationFailure(error)) throw error;
    const code = codeForFs(error, 'read');
    throw publicationError(code);
  }
}

function inspectIdentity(fsImpl, directoryFd, leaf, identity) {
  try {
    const stat = fsImpl.lstatSync(`/proc/self/fd/${directoryFd}/${leaf}`);
    return stat.dev === identity.dev && stat.ino === identity.ino;
  } catch (error) {
    if (rawCode(error) === 'ENOENT') return false;
    throw error;
  }
}

function cleanupOwnedTemp(fsImpl, directoryFd, tempLeaf, identity, status) {
  try {
    if (!inspectIdentity(fsImpl, directoryFd, tempLeaf, identity)) {
      try {
        fsImpl.lstatSync(`/proc/self/fd/${directoryFd}/${tempLeaf}`);
        status.cleanupComplete = false;
      } catch (error) {
        if (rawCode(error) === 'ENOENT') { status.cleanupComplete = true; return; }
        status.cleanupComplete = false;
      }
      return;
    }
    fsImpl.unlinkSync(`/proc/self/fd/${directoryFd}/${tempLeaf}`);
    try { fsImpl.lstatSync(`/proc/self/fd/${directoryFd}/${tempLeaf}`); status.cleanupComplete = false; }
    catch (error) { status.cleanupComplete = rawCode(error) === 'ENOENT'; }
  } catch (_) { status.cleanupComplete = false; }
}

function verifyFinalFile(fsImpl, directoryFd, leaf, identity, expectedBytes, status) {
  const target = `/proc/self/fd/${directoryFd}/${leaf}`;
  let fd;
  let bytes;
  try {
    fd = fsImpl.openSync(target, fs.constants.O_RDONLY | O_NOFOLLOW | O_CLOEXEC | O_NONBLOCK);
    const initial = fsImpl.fstatSync(fd);
    if (!validPrivateStat(initial, 1) || initial.dev !== identity.dev || initial.ino !== identity.ino ||
        initial.size !== expectedBytes.length) throw publicationError('C07B_UNSETTLED', status);
    bytes = Buffer.alloc(initial.size);
    let offset = 0;
    while (offset < bytes.length) {
        const count = fsImpl.readSync(fd, bytes, offset, bytes.length - offset, offset);
        if (!Number.isInteger(count) || count <= 0 || count > bytes.length - offset) {
          throw publicationError('C07B_IO_FAILED', status);
      }
      offset += count;
    }
    const final = fsImpl.fstatSync(fd);
    const pathStat = fsImpl.lstatSync(target);
    if (!sameFileState(initial, final) || !validPrivateStat(pathStat, 1) || pathStat.dev !== identity.dev ||
        pathStat.ino !== identity.ino || !bytes.equals(expectedBytes)) throw publicationError('C07B_UNSETTLED', status);
    const closing = fd;
    fd = undefined;
    closeFd(fsImpl, closing, status);
  } finally {
    bytes?.fill(0);
    if (fd !== undefined) {
      const closing = fd;
      fd = undefined;
      closeFd(fsImpl, closing, status);
    }
  }
}

function inspectLink(fsImpl, directoryFd, finalLeaf, identity, linkCode) {
  try {
    const finalStat = fsImpl.lstatSync(`/proc/self/fd/${directoryFd}/${finalLeaf}`);
    if (finalStat.dev === identity.dev && finalStat.ino === identity.ino) return true;
    if (linkCode === 'EEXIST') return false;
    return null;
  } catch (error) {
    if (rawCode(error) === 'ENOENT' && linkCode === 'EEXIST') return false;
    return null;
  }
}

function verifyPlacement(assertPlacement, status) {
  try { if (assertPlacement() === true) return; }
  catch (_) {}
  throw publicationError('C07B_UNSAFE_PATH', status);
}

function publishCreateOnly(fsImpl, directoryFd, finalLeaf, bytes, assertPlacement) {
  if (!safeLeaf(finalLeaf) || types.isProxy(bytes) || !Buffer.isBuffer(bytes) ||
      Object.getPrototypeOf(bytes) !== Buffer.prototype || typeof assertPlacement !== 'function' ||
      types.isProxy(assertPlacement)) {
    throw publicationError('C07B_INVALID_INPUT');
  }
  let byteLength;
  try { byteLength = typedArrayLength.call(bytes); }
  catch (_) { throw publicationError('C07B_INVALID_INPUT'); }
  if (!Number.isSafeInteger(byteLength) || byteLength < 0 || byteLength > 8 * 1024) {
    throw publicationError('C07B_INVALID_INPUT');
  }
  const status = outcome(false, false, true, true);
  let tempLeaf;
  let tempIdentity;
  let fd;
  let primaryCode;
  let linkFailed = false;
  let temporary;
  try {
    temporary = Buffer.alloc(byteLength);
    Uint8Array.prototype.set.call(temporary, bytes);
  } catch (_) {
    if (temporary) Uint8Array.prototype.fill.call(temporary, 0);
    throw publicationError('C07B_INVALID_INPUT');
  }
  try {
    const nonce = crypto.randomBytes(16).toString('hex');
    tempLeaf = `.${finalLeaf}.${nonce}.tmp`;
    fd = fsImpl.openSync(`/proc/self/fd/${directoryFd}/${tempLeaf}`,
      fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_RDWR | O_NOFOLLOW | O_CLOEXEC, 0o600);
    status.cleanupComplete = false;
    const initial = fsImpl.fstatSync(fd);
    if (!validPrivateStat(initial, 1) || initial.size !== 0) throw publicationError('C07B_UNSAFE_PATH', status);
    tempIdentity = { dev: initial.dev, ino: initial.ino, uid: initial.uid, mode: initial.mode & 0o7777 };
    let offset = 0;
    while (offset < temporary.length) {
      const count = fsImpl.writeSync(fd, temporary, offset, temporary.length - offset, offset);
      if (!Number.isInteger(count) || count <= 0 || count > temporary.length - offset) {
        throw publicationError('C07B_IO_FAILED', status);
      }
      offset += count;
    }
    const written = fsImpl.fstatSync(fd);
    if (!validPrivateStat(written, 1) || written.dev !== initial.dev || written.ino !== initial.ino ||
        written.size !== temporary.length) throw publicationError('C07B_UNSAFE_PATH', status);
    const readback = Buffer.alloc(temporary.length);
    let readOffset = 0;
    try {
      while (readOffset < readback.length) {
        const count = fsImpl.readSync(fd, readback, readOffset, readback.length - readOffset, readOffset);
        if (!Number.isInteger(count) || count <= 0 || count > readback.length - readOffset) {
          throw publicationError('C07B_IO_FAILED', status);
        }
        readOffset += count;
      }
      if (!readback.equals(temporary)) throw publicationError('C07B_IO_FAILED', status);
    } finally { readback.fill(0); }
    fsImpl.fsyncSync(fd);
    const closing = fd;
    fd = undefined;
    closeFd(fsImpl, closing, status);
    verifyPlacement(assertPlacement, status);
    try {
      fsImpl.linkSync(`/proc/self/fd/${directoryFd}/${tempLeaf}`,
        `/proc/self/fd/${directoryFd}/${finalLeaf}`);
      status.published = true;
    } catch (error) {
      linkFailed = true;
      status.published = inspectLink(fsImpl, directoryFd, finalLeaf, tempIdentity, rawCode(error));
      primaryCode = status.published === null ? 'C07B_UNSETTLED' : codeForFs(error, 'noreplace');
    }
    if (status.published === true) {
      cleanupOwnedTemp(fsImpl, directoryFd, tempLeaf, tempIdentity, status);
      if (status.cleanupComplete) verifyFinalFile(fsImpl, directoryFd, finalLeaf, tempIdentity, temporary, status);
      if (status.cleanupComplete) {
        fsImpl.fsyncSync(directoryFd);
        verifyPlacement(assertPlacement, status);
        status.durable = true;
      }
    }
  } catch (error) {
    const safe = getPublicationFailure(error);
    primaryCode ||= safe?.code || codeForFs(error, 'write');
    if (safe?.outcome) {
      status.published = safe.outcome.published;
      status.durable = safe.outcome.durable;
      status.quiescent = safe.outcome.quiescent;
      status.cleanupComplete = safe.outcome.cleanupComplete;
    }
  } finally {
    Uint8Array.prototype.fill.call(temporary, 0);
    if (fd !== undefined) {
      const closing = fd;
      fd = undefined;
      try { fsImpl.closeSync(closing); }
      catch (_) { status.quiescent = false; primaryCode = 'C07B_UNSETTLED'; }
    }
    if (tempLeaf && tempIdentity && status.quiescent && !status.cleanupComplete) {
      cleanupOwnedTemp(fsImpl, directoryFd, tempLeaf, tempIdentity, status);
    } else if (tempLeaf && tempIdentity && status.published === false && status.cleanupComplete) {
      cleanupOwnedTemp(fsImpl, directoryFd, tempLeaf, tempIdentity, status);
    }
  }
  if (linkFailed && status.published === null) {
    status.durable = false;
    primaryCode = 'C07B_UNSETTLED';
  }
  if (status.published !== true) status.durable = false;
  if (primaryCode || status.published !== true || !status.durable || !status.quiescent || !status.cleanupComplete) {
    const knownPlacementRefusal = primaryCode === 'C07B_UNSAFE_PATH' && status.quiescent && status.cleanupComplete;
    const code = knownPlacementRefusal ? 'C07B_UNSAFE_PATH' :
      (!status.quiescent || status.published === null || (status.published && !status.durable) ||
        !status.cleanupComplete ? 'C07B_UNSETTLED' : primaryCode);
    throw publicationError(code, status);
  }
  return Object.freeze({ published: true, durable: true });
}

module.exports = {
  createRootSession,
  assertLeafAbsent,
  readPrivateFile,
  publishCreateOnly,
  getPublicationFailure
};
