'use strict';

// Native path, inode and descriptor pins shared by the preference adapter. These helpers do
// not carry workflow authority; callers supply the operation's refusal/latching functions.

const path = require('path');

const PRIVATE_FILE_MODE = 0o600n;
const PRIVATE_DIR_MODE = 0o700n;
const PAIR_NLINK = 2n;
const SINGLE_NLINK = 1n;
const OWNER_UID = typeof process.getuid === 'function' ? BigInt(process.getuid()) : null;

const sameId = (stat, id) => stat.dev === id.dev && stat.ino === id.ino;
const isSymlink = stat => typeof stat.isSymbolicLink === 'function' && stat.isSymbolicLink();
const isRegular = stat => typeof stat.isFile === 'function' && stat.isFile() && !isSymlink(stat);
const isRealDirectory = stat => typeof stat.isDirectory === 'function' && stat.isDirectory() && !isSymlink(stat);
const toId = stat => Object.freeze({ dev: stat.dev, ino: stat.ino });

function assertIdentityString(value, label, mismatch) {
  if (typeof value !== 'string' || !/^\d+$/.test(value)) {
    throw mismatch('EXPECTED_IDENTITY_INVALID', `${label} must be a non-negative integer string`);
  }
}

function privateFile(stat, label, mismatch) {
  if (!isRegular(stat)) throw mismatch('NOT_REGULAR_FILE', label);
  if ((stat.mode & 0o777n) !== PRIVATE_FILE_MODE) throw mismatch('MODE_MISMATCH', label);
  if (OWNER_UID !== null && stat.uid !== OWNER_UID) throw mismatch('OWNER_MISMATCH', label);
}

function expectFile(stat, id, nlink, label, mismatch) {
  privateFile(stat, label, mismatch);
  if (!sameId(stat, id)) throw mismatch('IDENTITY_MISMATCH', label);
  if (stat.nlink !== nlink) throw mismatch('NLINK_MISMATCH', `${label} nlink=${stat.nlink}`);
}

function privateDirectory(stat, label, mismatch) {
  if (!isRealDirectory(stat)) throw mismatch('DIR_NOT_DIRECTORY', label);
  if ((stat.mode & 0o777n) !== PRIVATE_DIR_MODE) throw mismatch('DIR_MODE_MISMATCH', label);
  if (OWNER_UID !== null && stat.uid !== OWNER_UID) throw mismatch('DIR_OWNER_MISMATCH', label);
}

function assertNoSymlinkAncestors(fsImpl, target, mismatch) {
  const root = path.parse(target).root;
  let current = root;
  for (const part of target.slice(root.length).split(path.sep).filter(Boolean)) {
    current = path.join(current, part);
    let stat;
    try { stat = fsImpl.lstatSync(current); } catch (err) {
      if (err && err.code === 'ENOENT') continue;
      throw err;
    }
    if (isSymlink(stat)) throw mismatch('SYMLINK_ANCESTOR', current);
  }
}

function ancestorChain(dir) {
  const chain = [];
  for (let current = dir; ; current = path.dirname(current)) {
    chain.unshift(current);
    if (path.dirname(current) === current) return chain;
  }
}

function normalizeSourceStat(real) {
  const clone = Object.create(Object.getPrototypeOf(real));
  Object.assign(clone, real);
  clone.nlink = typeof real.nlink === 'bigint' ? 1n : 1;
  return clone;
}

function createLengthPreferenceFsPins({ fsImpl, cfg, mismatch, host }) {
  const { sourcePath, retainedPath, parentPath } = cfg;

  function stat(target) {
    return host(() => {
      try { return fsImpl.lstatSync(target, { bigint: true }); } catch (err) {
        if (err && err.code === 'ENOENT') throw mismatch('FILE_MISSING', target);
        throw err;
      }
    });
  }

  function verifyParent() {
    const parent = stat(parentPath);
    privateDirectory(parent, parentPath, mismatch);
    if (!sameId(parent, parentId)) throw mismatch('PARENT_IDENTITY_MISMATCH', parentPath);
    return parent;
  }

  function verifyPair(sourceId, sourceNlink, retainedNlink) {
    const source = stat(sourcePath);
    const retained = stat(retainedPath);
    expectFile(source, sourceId, sourceNlink, 'source', mismatch);
    expectFile(retained, pairId, retainedNlink, 'retained', mismatch);
    return { source, retained };
  }

  host(() => assertNoSymlinkAncestors(fsImpl, sourcePath, mismatch));
  host(() => assertNoSymlinkAncestors(fsImpl, retainedPath, mismatch));
  const source = stat(sourcePath);
  const retained = stat(retainedPath);
  privateFile(source, 'source', mismatch);
  privateFile(retained, 'retained', mismatch);
  if (!sameId(source, retained)) throw mismatch('PAIR_INODE_MISMATCH', sourcePath);
  if (String(source.dev) !== cfg.expectedDev || String(source.ino) !== cfg.expectedIno) {
    throw mismatch('PAIR_IDENTITY_MISMATCH', sourcePath);
  }
  if (source.nlink !== PAIR_NLINK || retained.nlink !== PAIR_NLINK) {
    throw mismatch('PAIR_NLINK_MISMATCH', `nlink=${source.nlink}`);
  }
  const parent = stat(parentPath);
  privateDirectory(parent, parentPath, mismatch);
  if (cfg.expectedParentDev !== undefined &&
      (String(parent.dev) !== cfg.expectedParentDev || String(parent.ino) !== cfg.expectedParentIno)) {
    throw mismatch('PARENT_IDENTITY_MISMATCH', parentPath);
  }
  const pairId = toId(source);
  const parentId = toId(parent);
  const ancestors = new Map();
  for (const dir of ancestorChain(parentPath)) {
    const current = stat(dir);
    if (!isRealDirectory(current)) throw mismatch('ANCESTOR_NOT_DIRECTORY', dir);
    if (OWNER_UID !== null && current.uid !== OWNER_UID && current.uid !== 0n) {
      throw mismatch('ANCESTOR_UNSAFE_OWNER', dir);
    }
    ancestors.set(dir, toId(current));
  }

  function verifyAncestors() {
    for (const [dir, id] of ancestors) {
      const current = stat(dir);
      if (!isRealDirectory(current) || !sameId(current, id)) throw mismatch('ANCESTOR_CHANGED', dir);
    }
    host(() => assertNoSymlinkAncestors(fsImpl, sourcePath, mismatch));
    host(() => assertNoSymlinkAncestors(fsImpl, retainedPath, mismatch));
  }

  return Object.freeze({
    pairId, parentId, ancestors, stat, verifyParent, verifyPair, verifyAncestors
  });
}

module.exports = {
  createLengthPreferenceFsPins, assertIdentityString, expectFile, isRegular, isRealDirectory,
  normalizeSourceStat, sameId, toId, PRIVATE_FILE_MODE, PRIVATE_DIR_MODE, PAIR_NLINK, SINGLE_NLINK
};
