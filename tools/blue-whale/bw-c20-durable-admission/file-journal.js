'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { writeFileAtomicDurable } = require('../../../lib/atomic-write');
const {
  FilePublisherError,
  IncarnationMismatchError,
  IntegrityViolationError
} = require('./file-errors');
const { sha256 } = require('./file-jsonl');

const ZERO_DIGEST = '0'.repeat(64);

function canonicalJson(obj) {
  if (obj === null || typeof obj !== 'object') {
    return JSON.stringify(obj);
  }
  if (Array.isArray(obj)) {
    return '[' + obj.map(item => canonicalJson(item)).join(',') + ']';
  }
  const keys = Object.keys(obj).sort();
  const pairs = keys.map(key => JSON.stringify(key) + ':' + canonicalJson(obj[key]));
  return '{' + pairs.join(',') + '}';
}

function syncFileAndDirectory(filePath) {
  let fd;
  try {
    fd = fs.openSync(filePath, 'r');
    fs.fsyncSync(fd);
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
  const dirPath = path.dirname(filePath);
  let dirFd;
  try {
    dirFd = fs.openSync(dirPath, 'r');
    fs.fsyncSync(dirFd);
  } finally {
    if (dirFd !== undefined) fs.closeSync(dirFd);
  }
}

function syncDirectory(dirPath) {
  let dirFd;
  try {
    dirFd = fs.openSync(dirPath, 'r');
    fs.fsyncSync(dirFd);
  } finally {
    if (dirFd !== undefined) fs.closeSync(dirFd);
  }
}

function encodeStateKey(root, relPath) {
  return `${root}_${Buffer.from(relPath).toString('hex')}`;
}

function acquirePublisherLock(journalRoot, { fileName = '.publisher.lock', requireKnownDeadOwner = false } = {}) {
  if (!['.publisher.lock', '.publication.lock'].includes(fileName)) throw new IntegrityViolationError('Unsupported owner lock namespace');
  const lockFile = path.join(journalRoot, fileName);
  let lockFd;
  const token = crypto.randomUUID();
  const bootId = require('./pilot-component-authority-process').currentProcessIdentity().bootId;
  const startTicks = pid => {
    const raw = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    return raw.slice(raw.lastIndexOf(')') + 2).split(' ')[19];
  };

  function tryOpen() {
    try {
      lockFd = fs.openSync(lockFile, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_RDWR, 0o600);
      fs.writeFileSync(lockFd, JSON.stringify({ version: 1, pid: process.pid, startTicks: startTicks(process.pid), bootId, token }) + '\n');
      fs.fsyncSync(lockFd);
      syncDirectory(journalRoot);
      return true;
    } catch (err) {
      if (err.code === 'EEXIST') {
        return false;
      }
      throw err;
    }
  }

  if (!tryOpen()) {
    const previousBytes = fs.readFileSync(lockFile);
    const lockData = JSON.parse(previousBytes.toString('utf8'));
    if (lockData.version !== 1 || !Number.isSafeInteger(lockData.pid) || lockData.pid <= 0 ||
        !/^\d+$/.test(lockData.startTicks) || !/^[0-9a-f-]{36}$/.test(lockData.token)) {
      throw new IntegrityViolationError('Unknown publisher lock owner requires explicit resolution');
    }
    let stale = false;
    if (requireKnownDeadOwner) {
      if (!/^[0-9a-f-]{36}$/.test(lockData.bootId || '')) throw new IntegrityViolationError('Unknown publisher boot identity requires explicit resolution');
      stale = require('./pilot-component-authority-process').isKnownDeadOwner({ pid: lockData.pid,
        owner_start_ticks: lockData.startTicks, owner_boot_id: lockData.bootId });
    } else {
      try { stale = startTicks(lockData.pid) !== lockData.startTicks; }
      catch (error) { if (error.code === 'ENOENT' || error.code === 'ESRCH') stale = true; else throw error; }
    }

    if (stale) {
      const claimFile = path.join(journalRoot, `.recovery-claim-${lockData.token}`);
      // Exactly one recoverer may act on this dead owner. Claims are retained;
      // an interrupted or unknown claim requires explicit resolution, never theft.
      let claimFd;
      try { claimFd = fs.openSync(claimFile, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY, 0o600); }
      catch (error) {
        if (error.code !== 'EEXIST') throw error;
        const prior = require('./pilot-file-security').readPrivateFile(claimFile);
        const claimant = require('./core-artifacts').parseStrict(prior);
        if (!require('./pilot-component-authority-process').isKnownDeadOwner({ pid: claimant.pid,
          owner_start_ticks: claimant.startTicks, owner_boot_id: claimant.bootId })) throw new IntegrityViolationError('Another recoverer owns the dead-token claim');
        const retainedClaim = `${claimFile}.retained-${claimant.token}`;
        fs.linkSync(claimFile, retainedClaim);
        if (!fs.readFileSync(claimFile).equals(prior)) throw new IntegrityViolationError('Dead claimant identity changed');
        fs.unlinkSync(claimFile);
        syncDirectory(journalRoot);
        claimFd = fs.openSync(claimFile, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY, 0o600);
      }
      try {
        fs.writeFileSync(claimFd, JSON.stringify({ pid: process.pid, startTicks: startTicks(process.pid), bootId, token, recoveredToken: lockData.token }));
        fs.fsyncSync(claimFd);
      } finally { fs.closeSync(claimFd); }
      syncDirectory(journalRoot);
      if (!fs.readFileSync(lockFile).equals(previousBytes)) throw new IntegrityViolationError('Publisher recovery ownership changed');
      // Retain the positively dead, known owner record instead of deleting residues.
      const recoveredFile = path.join(journalRoot, `.publisher-recovered-${lockData.token}`);
      fs.linkSync(lockFile, recoveredFile);
      const original = fs.lstatSync(lockFile), recovered = fs.lstatSync(recoveredFile);
      if (original.ino !== recovered.ino || original.dev !== recovered.dev || !fs.readFileSync(lockFile).equals(previousBytes)) throw new IntegrityViolationError('Recovery lock identity changed');
      fs.unlinkSync(lockFile);
      syncDirectory(journalRoot);
      if (!tryOpen()) {
        throw new FilePublisherError(
          'PUBLISHER_LOCKED',
          `Journal root is locked: ${lockFile}`,
          { lockFile }
        );
      }
    } else {
      throw new FilePublisherError(
        'PUBLISHER_LOCKED',
        `Journal root is already locked by active process: ${lockFile}`,
        { lockFile }
      );
    }
  }

  return {
    lockFile,
    lockFd,
    release() {
      if (lockFd !== undefined) {
        const owner = JSON.parse(fs.readFileSync(lockFile, 'utf8'));
        if (owner.token !== token) throw new IntegrityViolationError('Publisher lock ownership changed');
        if (lockFd !== undefined) {
          fs.closeSync(lockFd);
          lockFd = undefined;
        }
        fs.unlinkSync(lockFile);
        syncDirectory(journalRoot);
      }
    }
  };
}

function verifyOrPersistBinding(journalRoot, roots, incarnations) {
  const bindingFile = path.join(journalRoot, 'binding.json');
  if (!incarnations || Object.keys(incarnations).sort().join(',') !== 'N,R,T' ||
      Object.values(incarnations).some(value => typeof value !== 'string' || !value)) {
    throw new IncarnationMismatchError('Exact N/T/R incarnation binding is required');
  }
  for (const root of ['N', 'T', 'R']) {
    const marker = path.join(roots[root], '.bw-research-incarnation');
    if (!fs.existsSync(marker)) {
      if (fs.existsSync(bindingFile)) throw new IncarnationMismatchError('Bound root incarnation marker is missing');
      fs.writeFileSync(marker, incarnations[root], { flag: 'wx', mode: 0o600 });
      syncFileAndDirectory(marker);
    }
    const stat = fs.lstatSync(marker);
    if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid() || (stat.mode & 0o077) ||
        fs.readFileSync(marker, 'utf8') !== incarnations[root]) throw new IncarnationMismatchError('Root incarnation marker mismatch');
  }

  if (fs.existsSync(bindingFile)) {
    const raw = fs.readFileSync(bindingFile, 'utf8');
    let binding;
    try {
      binding = JSON.parse(raw);
    } catch (err) {
      throw new IntegrityViolationError(`Corrupt binding file in journal: ${err.message}`, { path: bindingFile });
    }

    // Verify roots
    for (const r of ['N', 'T', 'R']) {
      const expectedRoot = path.resolve(roots[r]);
      const storedRoot = binding.roots ? path.resolve(binding.roots[r]) : null;
      if (expectedRoot !== storedRoot) {
        throw new FilePublisherError(
          'ROOT_BINDING_MISMATCH',
          `Root ${r} path mismatch on reopen: expected ${expectedRoot}, stored was ${storedRoot}`,
          { root: r, expected: expectedRoot, stored: storedRoot }
        );
      }

      const expectedInc = incarnations[r];
      const storedInc = binding.incarnations ? binding.incarnations[r] : null;
      if (!storedInc || expectedInc !== storedInc) {
        throw new IncarnationMismatchError(
          `Root ${r} incarnation mismatch on reopen: current is ${expectedInc}, bound was ${storedInc}`,
          { root: r, current: expectedInc, stored: storedInc }
        );
      }
    }
  } else {
    if (fs.readdirSync(path.join(journalRoot, 'publications')).length ||
        fs.readdirSync(path.join(journalRoot, 'intents')).length || fs.readdirSync(path.join(journalRoot, 'state')).length) {
      throw new IntegrityViolationError('Lost source binding cannot be silently reseeded');
    }
    // Write new binding file
    const bindingData = {
      roots: {
        N: path.resolve(roots.N),
        T: path.resolve(roots.T),
        R: path.resolve(roots.R)
      },
      incarnations: { ...incarnations },
      boundAt: new Date().toISOString()
    };
    writeFileAtomicDurable(fs, bindingFile, JSON.stringify(bindingData, null, 2) + '\n', { mode: 0o600 });
  }
}

function savePrivateJsonlState(stateDir, root, relPath, state) {
  const key = encodeStateKey(root, relPath);
  const stateFile = path.join(stateDir, `${key}.json`);

  const serialized = {
    ...state,
    root,
    path: relPath,
    category: state.category,
    capturedRawSize: state.capturedRawSize,
    completedLfOffset: state.completedLfOffset,
    rawCarryHex: state.rawCarry ? Buffer.from(state.rawCarry).toString('hex') : '',
    lastEofFragmentHash: state.lastEofFragmentHash || null,
    publicationSequence: state.publicationSequence,
    publicationDigest: state.publicationDigest,
    updatedAt: new Date().toISOString()
  };
  delete serialized.rawCarry;

  writeFileAtomicDurable(fs, stateFile, JSON.stringify(serialized, null, 2) + '\n', { mode: 0o600 });
}

function loadPrivateJsonlState(stateDir, root, relPath) {
  const key = encodeStateKey(root, relPath);
  const stateFile = path.join(stateDir, `${key}.json`);

  if (!fs.existsSync(stateFile)) {
    return null;
  }

  const raw = fs.readFileSync(stateFile, 'utf8');
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new IntegrityViolationError(`Corrupt private state file ${stateFile}: ${err.message}`, { path: stateFile });
  }
  if (parsed.root !== root || parsed.path !== relPath || !/^\d+$/.test(parsed.publicationSequence || '') ||
      !/^[0-9a-f]{64}$/.test(parsed.publicationDigest || '') || !/^(?:[0-9a-f]{2})*$/.test(parsed.rawCarryHex || '')) {
    throw new IntegrityViolationError('Invalid private publication-state binding');
  }
  if (parsed.category !== 'continuity' && (!Number.isSafeInteger(parsed.capturedRawSize) || parsed.capturedRawSize < 0 ||
      !Number.isSafeInteger(parsed.completedLfOffset) || parsed.completedLfOffset !== parsed.capturedRawSize - (parsed.rawCarryHex || '').length / 2)) {
    throw new IntegrityViolationError('Private JSONL offsets or carry are inconsistent');
  }

  return {
    category: parsed.category,
    ...parsed,
    capturedRawSize: parsed.capturedRawSize,
    completedLfOffset: parsed.completedLfOffset,
    rawCarry: parsed.rawCarryHex ? Buffer.from(parsed.rawCarryHex, 'hex') : Buffer.alloc(0),
    lastEofFragmentHash: parsed.lastEofFragmentHash || null,
    publicationSequence: parsed.publicationSequence,
    publicationDigest: parsed.publicationDigest
  };
}

function parsePublicationsLogStrict(publicationsLogPath) {
  const publicationsMap = new Map();
  let lastSequence = '0';
  let lastDigest = ZERO_DIGEST;

  if (!fs.existsSync(publicationsLogPath)) {
    return { publicationsMap, lastSequence, lastDigest };
  }

  const content = fs.readFileSync(publicationsLogPath, 'utf8');
  if (content.length === 0) {
    return { publicationsMap, lastSequence, lastDigest };
  }

  // Must end in newline
  if (!content.endsWith('\n')) {
    throw new IntegrityViolationError('Publications log is torn: does not terminate with newline');
  }

  const lines = content.slice(0, -1).split('\n');
  let expectedParent = ZERO_DIGEST;
  let expectedSeq = 1n;

  for (let idx = 0; idx < lines.length; idx++) {
    const line = lines[idx];
    if (line.length === 0) {
      throw new IntegrityViolationError(`Unexpected blank line in publications log at index ${idx}`);
    }

    let pub;
    try {
      pub = JSON.parse(line);
    } catch (err) {
      throw new IntegrityViolationError(`Malformed JSON at line ${idx + 1} in publications log: ${err.message}`);
    }

    const seqBig = BigInt(pub.sequence);
    if (seqBig !== expectedSeq) {
      throw new IntegrityViolationError(
        `Sequence gap or ordering violation at line ${idx + 1}: expected ${expectedSeq}, got ${pub.sequence}`,
        { expectedSeq: String(expectedSeq), actualSeq: pub.sequence }
      );
    }

    if (pub.parentDigest !== expectedParent) {
      throw new IntegrityViolationError(
        `Cryptographic chain broken at sequence ${pub.sequence}: parentDigest mismatch`,
        { sequence: pub.sequence, expectedParent, actualParent: pub.parentDigest }
      );
    }

    const pubWithoutDigest = { ...pub };
    delete pubWithoutDigest.digest;
    const expectedDigest = sha256(canonicalJson(pubWithoutDigest));
    if (pub.digest !== expectedDigest) {
      throw new IntegrityViolationError(
        `Digest corruption in publication at sequence ${pub.sequence}`,
        { sequence: pub.sequence, expectedDigest, actualDigest: pub.digest }
      );
    }

    publicationsMap.set(pub.sequence, pub);
    lastSequence = pub.sequence;
    lastDigest = pub.digest;
    expectedParent = pub.digest;
    expectedSeq += 1n;
  }

  return { publicationsMap, lastSequence, lastDigest };
}

module.exports = {
  ZERO_DIGEST,
  canonicalJson,
  syncFileAndDirectory,
  syncDirectory,
  acquirePublisherLock,
  verifyOrPersistBinding,
  savePrivateJsonlState,
  loadPrivateJsonlState,
  parsePublicationsLogStrict
};
