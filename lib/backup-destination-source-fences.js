'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { exportJobFilePaths } = require('./backup-export-jobs');
const { managedExportJobFilePaths, assertRootPlacement, readPrivateFileAtRoot, RECEIPT_LIMIT } =
  require('./backup-managed-export-staging');

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const READ_FLAGS = fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW |
  fs.constants.O_CLOEXEC | fs.constants.O_NONBLOCK;

function sourceFamilyLeaves(stagingDir, attempt, pathImpl = path) {
  if (!attempt || !UUID.test(attempt.sourceJobId || '') || !['plain', 'managed'].includes(attempt.sourceKind)) return null;
  if (attempt.sourceKind === 'plain') {
    const files = exportJobFilePaths(stagingDir, attempt.sourceJobId);
    return Object.freeze({ source: pathImpl.basename(files.readyPath),
      family: Object.freeze([pathImpl.basename(files.tmpPath), pathImpl.basename(files.readyPath),
        pathImpl.basename(files.scratchDir)]), auxiliary: Object.freeze([pathImpl.basename(files.tmpPath),
        pathImpl.basename(files.scratchDir)]) });
  }
  const files = managedExportJobFilePaths(stagingDir, attempt.sourceJobId);
  return Object.freeze({ source: files.archiveLeaf,
    family: Object.freeze([files.archiveLeaf, files.receiptLeaf, files.tmpLeaf, files.scratchLeaf]),
    auxiliary: Object.freeze([files.receiptLeaf, files.tmpLeaf, files.scratchLeaf]) });
}

function sourceReleaseFamilyKey(attempt) {
  return JSON.stringify([attempt.sourceJobId, attempt.sourceKind, attempt.sourceIdentity, attempt.sourceSelection]);
}

function verifyBoundPrivateReceipt({ fs: fsImpl = fs, root, leaf, expectedIdentity, expectedDigest } = {}) {
  let receipt;
  try {
    const identityFields = ['dev', 'ino', 'uid', 'mode', 'nlink', 'size'];
    if (!root || !Number.isSafeInteger(root.fd) || typeof leaf !== 'string' || path.basename(leaf) !== leaf ||
        !expectedIdentity || !/^[0-9a-f]{64}$/.test(expectedDigest || '')) return false;
    receipt = readPrivateFileAtRoot(fsImpl, root, leaf, RECEIPT_LIMIT);
    return identityFields.every(field => receipt.identity[field] === expectedIdentity[field]) &&
      crypto.createHash('sha256').update(receipt.bytes).digest('hex') === expectedDigest;
  } catch (_) { return false; }
  finally { receipt?.bytes.fill(0); }
}

function sourceStatMatches(stat, expected) {
  return Boolean(stat?.isFile() && expected && stat.dev === expected.dev && stat.ino === expected.ino &&
    stat.uid === expected.uid && (stat.mode & 0o7777) === expected.mode && stat.nlink === expected.nlink &&
    stat.size === expected.size && stat.mtimeMs === expected.mtimeMs && stat.ctimeMs === expected.ctimeMs &&
    stat.uid === process.getuid() && expected.mode === 0o600 && expected.nlink === 1 && stat.size > 0);
}

function anchoredLeaf(root, leaf) { return `/proc/self/fd/${root.fd}/${leaf}`; }

function inspectSourceFamily({ fs: fsImpl = fs, path: pathImpl = path, stagingDir, root, attempt } = {}) {
  const leaves = sourceFamilyLeaves(stagingDir, attempt, pathImpl);
  if (!leaves || !root || !Number.isSafeInteger(root.fd)) return Object.freeze({ present: true, unknown: true });
  assertRootPlacement(fsImpl, root);
  let present = false;
  let unknown = false;
  for (const leaf of leaves.family) {
    try { fsImpl.lstatSync(anchoredLeaf(root, leaf)); present = true; }
    catch (error) { if (error?.code !== 'ENOENT') unknown = true; }
  }
  assertRootPlacement(fsImpl, root);
  return Object.freeze({ present, unknown });
}

function inspectBoundSourceFile({ fs: fsImpl = fs, path: pathImpl = path, stagingDir, root, attempt } = {}) {
  const leaves = sourceFamilyLeaves(stagingDir, attempt, pathImpl);
  if (!leaves || !root || !Number.isSafeInteger(root.fd)) return Object.freeze({ present: true, matches: false, uncertain: true });
  const file = { fd: undefined };
  let present = false;
  let matches = false;
  let uncertain = false;
  try {
    assertRootPlacement(fsImpl, root);
    const leafPath = anchoredLeaf(root, leaves.source);
    const pathStat = fsImpl.lstatSync(leafPath);
    present = true;
    if (pathStat.isFile()) {
      file.fd = fsImpl.openSync(leafPath, READ_FLAGS);
      const stat = fsImpl.fstatSync(file.fd);
      const stablePath = fsImpl.lstatSync(leafPath);
      matches = sourceStatMatches(stat, attempt.sourceIdentity) && sourceStatMatches(stablePath, attempt.sourceIdentity) &&
        fsImpl.realpathSync(`/proc/self/fd/${file.fd}`) === pathImpl.join(root.path || stagingDir, leaves.source);
      assertRootPlacement(fsImpl, root);
    }
  } catch (error) {
    if (error?.code !== 'ENOENT') uncertain = true;
  } finally {
    if (file.fd !== undefined) {
      const closing = file.fd;
      file.fd = undefined;
      try { fsImpl.closeSync(closing); } catch (_) { uncertain = true; }
    }
  }
  return Object.freeze({ present, matches, uncertain });
}

function cleanupPlainSourceFamily({ fs: fsImpl = fs, path: pathImpl = path, stagingDir, root, attempt } = {}) {
  const leaves = sourceFamilyLeaves(stagingDir, attempt, pathImpl);
  if (!leaves || attempt.sourceKind !== 'plain') return Object.freeze({ complete: false, uncertain: true });
  const before = inspectSourceFamily({ fs: fsImpl, path: pathImpl, stagingDir, root, attempt });
  if (before.unknown) return Object.freeze({ complete: false, uncertain: true });
  if (!before.present) return Object.freeze({ complete: true, uncertain: false });
  let auxiliaryPresent = false;
  for (const leaf of leaves.auxiliary) {
    try { fsImpl.lstatSync(anchoredLeaf(root, leaf)); auxiliaryPresent = true; }
    catch (error) { if (error?.code !== 'ENOENT') return Object.freeze({ complete: false, uncertain: true }); }
  }
  if (auxiliaryPresent) return Object.freeze({ complete: false, uncertain: false });
  let fd;
  let uncertain = false;
  let removed = false;
  let matches = false;
  try {
    assertRootPlacement(fsImpl, root);
    const leafPath = anchoredLeaf(root, leaves.source);
    let pathStat;
    try { pathStat = fsImpl.lstatSync(leafPath); }
    catch (error) { if (error?.code !== 'ENOENT') throw error; }
    if (pathStat) {
      if (!pathStat.isFile()) return Object.freeze({ complete: false, uncertain: false });
      fd = fsImpl.openSync(leafPath, READ_FLAGS);
      const opened = fsImpl.fstatSync(fd);
      const currentPathStat = fsImpl.lstatSync(leafPath);
      matches = sourceStatMatches(opened, attempt.sourceIdentity) &&
        sourceStatMatches(currentPathStat, attempt.sourceIdentity) &&
        fsImpl.realpathSync(`/proc/self/fd/${fd}`) === pathImpl.join(root.path || stagingDir, leaves.source);
      assertRootPlacement(fsImpl, root);
      const finalPathStat = fsImpl.lstatSync(leafPath);
      if (matches && sourceStatMatches(finalPathStat, attempt.sourceIdentity)) {
        fsImpl.unlinkSync(leafPath);
        removed = true;
        fsImpl.fsyncSync(root.fd);
      }
    }
  } catch (error) {
    if (error?.code !== 'ENOENT') uncertain = removed;
  } finally {
    if (fd !== undefined) {
      const closing = fd;
      fd = undefined;
      try { fsImpl.closeSync(closing); } catch (_) { uncertain = true; }
    }
  }
  if (uncertain) return Object.freeze({ complete: false, uncertain: true });
  const after = inspectSourceFamily({ fs: fsImpl, path: pathImpl, stagingDir, root, attempt });
  return Object.freeze({ complete: !after.present && !after.unknown, uncertain: after.unknown });
}

module.exports = Object.freeze({ sourceFamilyLeaves, inspectSourceFamily, inspectBoundSourceFile,
  cleanupPlainSourceFamily, sourceReleaseFamilyKey, verifyBoundPrivateReceipt });
