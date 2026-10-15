'use strict';

// Concrete, private filesystem custody for preference version objects and anchor links.
// The caller supplies authenticated paths and ordinals; this module never grants source authority.

const nodeFs = require('fs');
const nodePath = require('path');
const { fsyncDirectory } = require('../../../lib/atomic-write');
const { createCarePreferenceHistoryStore } = require('./pilot-care-preference-history');
const processFaults = require('./pilot-length-preference-process-faults');
const { privateDirectory, privateFile, readPrivateFile } = require('./pilot-file-security');
const { sha256Hex } = require('./pilot-component-cut');
const { canonicalJson } = require('./db-projection');

const FILE_MODE = 0o600;
const DIR_MODE = 0o700;

function refuse(reason, detail) {
  const error = new Error(`CARE_PREFERENCE_CUSTODY: ${reason}${detail === undefined ? '' : ` (${detail})`}`);
  error.code = 'CARE_PREFERENCE_CUSTODY_REFUSED';
  error.reason = reason;
  return error;
}

function createCarePreferenceCustody({ authorityRoot, family = 'length', fsImpl = nodeFs, pathImpl = nodePath, preferenceCosts = null } = {}) {
  if (typeof authorityRoot !== 'string' || !pathImpl.isAbsolute(authorityRoot) ||
      pathImpl.resolve(authorityRoot) !== authorityRoot) throw new TypeError('Canonical authorityRoot is required');
  const isWeight = family === 'weight-unit';
  const allocationRoot = pathImpl.join(authorityRoot, 'allocations', isWeight ? 'weight-preference' : 'length-preference');
  const historyRoot = pathImpl.join(authorityRoot, isWeight ? 'care-weight-preference-history' : 'care-preference-history');
  const checkpointRoot = pathImpl.join(authorityRoot, isWeight ? 'care-weight-preference-checkpoints' : 'care-preference-checkpoints');
  const manifestFormat = isWeight ? 'bw-c20-weight-unit-preference-history' : 'bw-c20-length-preference-history';
  const histories = new Map();
  let attachedCosts = preferenceCosts;

  function stat(filePath) {
    try { return fsImpl.lstatSync(filePath, { bigint: true }); }
    catch (error) {
      if (error?.code === 'ENOENT') throw refuse('PATH_MISSING', filePath);
      throw error;
    }
  }

  function parentAllocation(directory) {
    const info = stat(directory);
    if (!info.isDirectory() || info.isSymbolicLink() || info.uid !== BigInt(process.getuid()) ||
        (info.mode & 0o777n) !== BigInt(DIR_MODE)) throw refuse('PARENT_UNSAFE', directory);
    return Object.freeze({ path: directory, dev: String(info.dev), ino: String(info.ino) });
  }

  function assertParentsUnchanged(expected) {
    const observed = parentAllocation(expected.path);
    if (observed.dev !== expected.dev || observed.ino !== expected.ino) throw refuse('PARENT_REPLACED', expected.path);
  }

  function assertPrivateFile(filePath, expectedNlink = null) {
    const info = stat(filePath);
    if (!info.isFile() || info.isSymbolicLink() || info.uid !== BigInt(process.getuid()) ||
        (info.mode & 0o777n) !== BigInt(FILE_MODE) || (expectedNlink !== null && info.nlink !== BigInt(expectedNlink))) {
      throw refuse('FILE_UNSAFE', filePath);
    }
    return info;
  }

  function checkPair({ sourcePath, retainedPath, dev, ino, sourceNlink = 2, retainedNlink = 2 } = {}) {
    const source = assertPrivateFile(sourcePath, sourceNlink);
    const retained = assertPrivateFile(retainedPath, retainedNlink);
    if (String(source.dev) !== dev || String(source.ino) !== ino || source.dev !== retained.dev || source.ino !== retained.ino) {
      throw refuse('PAIR_IDENTITY', sourcePath);
    }
    return Object.freeze({ source, retained });
  }

  function readAnchorBytes({ sourcePath, retainedPath, dev, ino } = {}, expectedNlink = 1) {
    const before = assertPrivateFile(retainedPath, expectedNlink);
    if (String(before.dev) !== dev || String(before.ino) !== ino) throw refuse('ANCHOR_IDENTITY', retainedPath);
    const fd = fsImpl.openSync(retainedPath, fsImpl.constants.O_RDONLY | fsImpl.constants.O_NOFOLLOW);
    let primary = null;
    try {
      const pinned = fsImpl.fstatSync(fd, { bigint: true });
      if (pinned.dev !== before.dev || pinned.ino !== before.ino || pinned.nlink !== before.nlink) throw refuse('ANCHOR_FD_IDENTITY', retainedPath);
      const bytes = Buffer.from(fsImpl.readFileSync(fd));
      const after = fsImpl.fstatSync(fd, { bigint: true });
      const named = fsImpl.lstatSync(retainedPath, { bigint: true });
      if (after.dev !== before.dev || after.ino !== before.ino || after.nlink !== before.nlink ||
          after.size !== before.size || after.ctimeNs !== before.ctimeNs || after.mtimeNs !== before.mtimeNs ||
          named.dev !== before.dev || named.ino !== before.ino || named.nlink !== before.nlink || bytes.length !== Number(before.size)) {
        throw refuse('ANCHOR_CHANGED_DURING_READ', retainedPath);
      }
      return bytes;
    } catch (error) { primary = error; throw error; }
    finally { try { fsImpl.closeSync(fd); } catch (error) { if (!primary) throw error; } }
  }

  function makePrivateDir(directory) {
    privateDirectory(directory, true);
    return parentAllocation(directory);
  }

  function createAnchor({ scopeKey, version, sourcePath, sourceDev, sourceIno, previousAnchor = null,
    expectedSourceParent = null, createScopeDirectory = false } = {}) {
    if (!/^[a-zA-Z0-9_-]+__[a-f0-9]{64}$/.test(scopeKey || '') || !/^[1-9][0-9]*$/.test(version || '')) {
      throw refuse('ANCHOR_SCOPE_OR_VERSION');
    }
    const scopeDir = pathImpl.join(allocationRoot, scopeKey);
    if (createScopeDirectory) {
      try { fsImpl.lstatSync(scopeDir); throw refuse('ANCHOR_DIRECTORY_EXISTS', scopeDir); }
      catch (error) { if (error?.code !== 'ENOENT') throw error; }
    }
    const allocationParent = makePrivateDir(scopeDir);
    const target = pathImpl.join(scopeDir, `${version}.allocation`);
    if (previousAnchor) {
      const old = assertPrivateFile(previousAnchor.retainedPath, 1);
      if (String(old.dev) !== previousAnchor.dev || String(old.ino) !== previousAnchor.ino ||
          (previousAnchor.bytes && !readAnchorBytes(previousAnchor, 1).equals(previousAnchor.bytes))) {
        throw refuse('PREVIOUS_ANCHOR_CHANGED', previousAnchor.retainedPath);
      }
    }
    const parent = parentAllocation(pathImpl.dirname(sourcePath));
    if (expectedSourceParent && canonicalJson(parent) !== canonicalJson(expectedSourceParent)) {
      throw refuse('SOURCE_PARENT_CHANGED', parent.path);
    }
    const sourceBefore = assertPrivateFile(sourcePath, 1);
    if (String(sourceBefore.dev) !== sourceDev || String(sourceBefore.ino) !== sourceIno) {
      throw refuse('SUCCESSOR_SOURCE_IDENTITY', sourcePath);
    }
    assertParentsUnchanged(parent);
    assertParentsUnchanged(allocationParent);
    try { fsImpl.linkSync(sourcePath, target); }
    catch (error) { throw refuse(error?.code === 'EEXIST' ? 'ANCHOR_EXISTS' : 'ANCHOR_LINK_FAILED', error?.code || target); }
    fsyncDirectory(fsImpl, scopeDir);
    assertParentsUnchanged(parent);
    assertParentsUnchanged(allocationParent);
    const linked = checkPair({ sourcePath, retainedPath: target, dev: sourceDev, ino: sourceIno });
    return Object.freeze({
      pair: Object.freeze({ sourcePath, retainedPath: target, dev: sourceDev, ino: sourceIno }),
      parentAllocation: parent,
      retainedParentAllocation: allocationParent,
      sourceStat: linked.source,
      retainedStat: linked.retained
    });
  }

  function history(scopeKey) {
    let entry = histories.get(scopeKey);
    if (!entry || entry.costs !== attachedCosts) {
      entry = {
        costs: attachedCosts,
        store: createCarePreferenceHistoryStore({ root: historyRoot, preferenceCosts: attachedCosts,
          manifestFormat,
          fsImpl: processFaults.observeHistoryFs(fsImpl) })
      };
      histories.set(scopeKey, entry);
    }
    return entry.store;
  }

  function attachCosts(costs) {
    if (!costs || typeof costs !== 'object' || Array.isArray(costs)) throw new TypeError('Private preference cost record is required');
    attachedCosts = costs;
  }

  function ensureGenesisHistory({ scopeKey, bytes } = {}) {
    const scopeDir = pathImpl.join(historyRoot, scopeKey);
    try {
      fsImpl.lstatSync(scopeDir);
      throw refuse('HISTORY_GENESIS_EXISTS', scopeKey);
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
    }
    return history(scopeKey).ensureInitial({ scopeKey, bytes: Buffer.from(bytes) });
  }

  function retainHistoryVersion({ scopeKey, version, predecessorDigest, bytes } = {}) {
    try {
      const existing = history(scopeKey).readVersion({ scopeKey, version });
      if (existing) throw refuse('HISTORY_VERSION_EXISTS', version);
    } catch (error) {
      if (error?.code !== 'CARE_PREFERENCE_HISTORY_REFUSED' || error.reason !== 'VERSION_MISSING') throw error;
    }
    return history(scopeKey).retainVersion({ scopeKey, version, predecessorDigest, bytes: Buffer.from(bytes) });
  }

  function verifyHistory({ scopeKey, expectedTipVersion, expectedTipDigest } = {}) {
    return history(scopeKey).verifyChain({ scopeKey, expectedTipVersion, expectedTipDigest });
  }

  function writeImmutableCheckpoint({ scopeKey, version, bytes } = {}) {
    const scopeDir = pathImpl.join(checkpointRoot, scopeKey);
    makePrivateDir(scopeDir);
    const target = pathImpl.join(scopeDir, `${version}.json`);
    const buffer = Buffer.from(bytes);
    let fd;
    try { fd = fsImpl.openSync(target, fsImpl.constants.O_CREAT | fsImpl.constants.O_EXCL | fsImpl.constants.O_WRONLY | fsImpl.constants.O_NOFOLLOW, FILE_MODE); }
    catch (error) { throw refuse(error?.code === 'EEXIST' ? 'CHECKPOINT_EXISTS' : 'CHECKPOINT_CREATE_FAILED', error?.code || target); }
    let firstError = null;
    try {
      let written = 0;
      while (written < buffer.length) {
        const count = fsImpl.writeSync(fd, buffer, written, buffer.length - written, null);
        if (!Number.isInteger(count) || count <= 0) throw refuse('CHECKPOINT_SHORT_WRITE');
        written += count;
      }
      fsImpl.fsyncSync(fd);
    } catch (error) { firstError = error; }
    try { fsImpl.closeSync(fd); } catch (error) { if (!firstError) firstError = error; }
    if (firstError) throw firstError;
    fsyncDirectory(fsImpl, scopeDir);
    const check = assertPrivateFile(target, 1);
    const readback = readPrivateFile(target);
    if (readback.length !== buffer.length || !readback.equals(buffer)) {
      throw refuse('CHECKPOINT_READBACK', target);
    }
    return Object.freeze({ path: target, bytes: Buffer.from(readback), sha256: sha256Hex(readback) });
  }

  function readCheckpoint({ scopeKey, version, expectedHash } = {}) {
    const target = pathImpl.join(checkpointRoot, scopeKey, `${version}.json`);
    assertPrivateFile(target, 1);
    const bytes = readPrivateFile(target);
    if (expectedHash !== undefined && sha256Hex(bytes) !== expectedHash) throw refuse('CHECKPOINT_HASH', target);
    return Buffer.from(bytes);
  }

  return Object.freeze({
    roots: Object.freeze({ allocationRoot, historyRoot, checkpointRoot }), parentAllocation,
    attachCosts,
    assertPrivateFile, checkPair, readAnchorBytes, createAnchor, ensureGenesisHistory, retainHistoryVersion,
    verifyHistory, writeImmutableCheckpoint, readCheckpoint
  });
}

module.exports = { createCarePreferenceCustody, refuse };
