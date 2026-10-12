'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { parseStrict } = require('./core-artifacts');
const { canonicalJson } = require('./db-projection');

const CURRENT = 'continuity-current-v1';
const PENDING = 'continuity-pending-v1';
const hash = bytes => crypto.createHash('sha256').update(bytes).digest('hex');

function readMeta(db, key) {
  const row = db.prepare('SELECT value FROM authority_meta WHERE key=?').get(key);
  return row ? parseStrict(Buffer.from(row.value, 'utf8')) : null;
}

function putMeta(db, key, value) {
  db.prepare('INSERT INTO authority_meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
    .run(key, canonicalJson(value));
}

function readSource(file, expectedLinks) {
  const before = fs.lstatSync(file, { bigint: true });
  if (!before.isFile() || before.uid !== BigInt(process.getuid()) || (before.mode & 0o777n) !== 0o600n ||
      before.nlink !== BigInt(expectedLinks) || before.size > 50n * 1024n * 1024n) throw new Error('Unsafe continuity version allocation');
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const pinned = fs.fstatSync(fd, { bigint: true });
    if (pinned.dev !== before.dev || pinned.ino !== before.ino) throw new Error('Continuity allocation changed before pin');
    const bytes = fs.readFileSync(fd);
    const after = fs.fstatSync(fd, { bigint: true });
    if (after.size !== before.size || after.mtimeNs !== before.mtimeNs || after.ctimeNs !== before.ctimeNs) {
      throw new Error('Continuity version changed during verification');
    }
    return { bytes, dev: String(before.dev), ino: String(before.ino), size: bytes.length };
  } finally { fs.closeSync(fd); }
}

function anchor(inst, sourcePath, version) {
  const currentStat = fs.lstatSync(sourcePath, { bigint: true });
  const preRetainedLink = path.join(inst.authorityRoot, 'allocations', `continuity-${version}-${currentStat.dev}-${currentStat.ino}.allocation`);
  if (currentStat.nlink === 2n && fs.existsSync(preRetainedLink)) {
    const linked = fs.lstatSync(preRetainedLink, { bigint: true });
    if (linked.dev === currentStat.dev && linked.ino === currentStat.ino) {
      const source = readSource(sourcePath, 2);
      return { sourcePath, linkPath: preRetainedLink, dev: String(source.dev), ino: String(source.ino), size: source.size, sha256: hash(source.bytes) };
    }
  }
  const witness = readMeta(inst.db, 'continuity-reserved-witness-v1') || readMeta(inst.db, PENDING)?.witness;
  if (witness && witness.linkPath && fs.existsSync(witness.linkPath) && currentStat.nlink === 2n) {
    const linked = fs.lstatSync(witness.linkPath, { bigint: true });
    if (linked.dev === currentStat.dev && linked.ino === currentStat.ino) {
      if (witness.linkPath !== preRetainedLink && !fs.existsSync(preRetainedLink)) {
        fs.renameSync(witness.linkPath, preRetainedLink);
      }
      const source = readSource(sourcePath, 2);
      return { sourcePath, linkPath: preRetainedLink, dev: String(source.dev), ino: String(source.ino), size: source.size, sha256: hash(source.bytes) };
    }
  }
  const original = readSource(sourcePath, 1);
  const linkPath = path.join(inst.authorityRoot, 'allocations', `continuity-${version}-${original.dev}-${original.ino}.allocation`);
  fs.linkSync(sourcePath, linkPath);
  const source = readSource(sourcePath, 2);
  const linked = fs.lstatSync(linkPath, { bigint: true });
  if (source.dev !== original.dev || source.ino !== original.ino ||
      String(linked.dev) !== original.dev || String(linked.ino) !== original.ino || linked.nlink !== 2n) {
    throw new Error('Continuity native version changed before allocation retention');
  }
  const directory = fs.openSync(path.dirname(linkPath), fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
  try { fs.fsyncSync(directory); } finally { fs.closeSync(directory); }
  return { sourcePath, linkPath, dev: source.dev, ino: source.ino, size: source.size, sha256: hash(source.bytes) };
}

function initializeContinuityCustody(inst, roots) {
  const sourcePath = path.join(roots.N, 'keeper-continuity', 'events.json');
  if (readMeta(inst.db, CURRENT) || readMeta(inst.db, PENDING)) throw new Error('Continuity custody already exists');
  let present = true;
  try { fs.lstatSync(sourcePath); } catch (error) { if (error.code !== 'ENOENT') throw error; present = false; }
  const state = { format: 'bw-c20-continuity-custody', version: '0', present,
    sourcePath, allocation: present ? anchor(inst, sourcePath, '0') : null, publicationDigest: null };
  putMeta(inst.db, CURRENT, state);
  return state;
}

function validateContinuityCustody(inst, expectedDigest = null, allowedTail = null) {
  if (readMeta(inst.db, PENDING)) throw new Error('Protected continuity operation is pending; positive capture remains blocked');
  if (readMeta(inst.db, 'continuity-reserved-pending-v1')) {
    const err = new Error('Protected continuity reservation operation is pending; positive capture remains blocked');
    err.code = 'PROTECTED_RESERVATION_PENDING';
    throw err;
  }
  const state = readMeta(inst.db, CURRENT);
  if (!state) throw new Error('Protected continuity custody is missing');
  const currentDigest = hash(Buffer.from(canonicalJson(state)));
  if (expectedDigest && currentDigest !== expectedDigest) {
    const isAllowedTailMatch = allowedTail && (
      state.operationId === allowedTail ||
      state.predecessorDigest === expectedDigest ||
      (state.predecessor && hash(Buffer.from(canonicalJson(state.predecessor))) === expectedDigest)
    );
    if (!isAllowedTailMatch) {
      throw new Error('Continuity custody differs from the signed head');
    }
  }
  if (!state.present) {
    try { fs.lstatSync(state.sourcePath); throw new Error('Unexpected continuity authority appeared after absent enrollment'); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
  } else {
    const source = readSource(state.sourcePath, 2);
    const link = fs.lstatSync(state.allocation.linkPath, { bigint: true });
    if (source.dev !== state.allocation.dev || source.ino !== state.allocation.ino ||
        String(link.dev) !== source.dev || String(link.ino) !== source.ino || link.nlink !== 2n ||
        source.size !== state.allocation.size || hash(source.bytes) !== state.allocation.sha256) {
      throw new Error('Continuity current version was cloned, replaced or changed');
    }
  }
  return state;
}

function beginContinuityCustody(inst, proof) {
  const state = validateContinuityCustody(inst);
  putMeta(inst.db, PENDING, { operationId: proof.transactionId, requestDigest: proof.requestDigest,
    predecessor: state.version, predecessorDigest: hash(Buffer.from(canonicalJson(state))), plannedHash: proof.plannedHash });
}

function completeContinuityCustody(inst, proof) {
  const pending = readMeta(inst.db, PENDING);
  const predecessor = readMeta(inst.db, CURRENT);
  if (!pending || pending.operationId !== proof.transactionId || pending.requestDigest !== proof.requestDigest ||
      pending.plannedHash !== hash(proof.bytes)) throw new Error('Continuity native completion lacks protected operation ownership');
  const version = String(BigInt(predecessor.version) + 1n);
  const allocation = anchor(inst, predecessor.sourcePath, version);
  if (allocation.sha256 !== pending.plannedHash) throw new Error('Native continuity completion differs from its protected plan');
  putMeta(inst.db, CURRENT, { ...predecessor, present: true, version, allocation,
    predecessorDigest: pending.predecessorDigest, operationId: proof.transactionId,
    publicationDigest: proof.publication.digest });
}

function finishContinuityCustody(inst, proof) {
  const pending = readMeta(inst.db, PENDING);
  const state = readMeta(inst.db, CURRENT);
  if (!pending || pending.operationId !== proof.transactionId || state.publicationDigest !== proof.publication.digest) {
    throw new Error('Continuity checkpoint completion differs from protected operation');
  }
  inst.db.prepare('DELETE FROM authority_meta WHERE key=?').run(PENDING);
  validateContinuityCustody(inst);
}

function readContinuityAllocation(inst, filePath) {
  const state = readMeta(inst.db, CURRENT);
  if (!state?.present || path.resolve(filePath) !== state.sourcePath) return null;
  const source = fs.lstatSync(state.sourcePath, { bigint: true });
  if (!source.isFile() || source.nlink !== 2n ||
      String(source.dev) !== state.allocation.dev || String(source.ino) !== state.allocation.ino) {
    return null;
  }
  const retained = fs.lstatSync(state.allocation.linkPath, { bigint: true });
  if (!retained.isFile() || retained.nlink !== 2n ||
      source.dev !== retained.dev || source.ino !== retained.ino) throw new Error('Continuity current allocation pair changed');
  return Object.freeze({ authenticated: true, role: 'continuity-current', filePath: state.sourcePath, linkPath: state.allocation.linkPath });
}

module.exports = { initializeContinuityCustody, validateContinuityCustody,
  beginContinuityCustody, completeContinuityCustody, finishContinuityCustody, readContinuityAllocation, anchor };
