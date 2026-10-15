'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { writeFileAtomicDurable } = require('../../../lib/atomic-write');
const {
  acquirePublisherLock,
  verifyOrPersistBinding,
  savePrivateJsonlState: saveRawPrivateState,
  loadPrivateJsonlState: loadRawPrivateState,
  syncDirectory,
  syncFileAndDirectory
} = require('./file-journal');
const {
  FilePublisherError,
  BlockedStateError,
  IntegrityViolationError
} = require('./file-errors');

const ZERO_DIGEST = '0'.repeat(64);
const { privateDirectory, privateFile, readPrivateFile } = require('./pilot-file-security');
const { validatePublication } = require('./pilot-file-records');
const { writeTip } = require('./pilot-file-checkpoints');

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

function sha256(bufOrStr) {
  const buf = Buffer.isBuffer(bufOrStr) ? bufOrStr : Buffer.from(String(bufOrStr), 'utf8');
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function acquirePilotJournalLock(journalRoot) {
  return acquirePublisherLock(journalRoot, { fileName: '.publisher.lock' });
}

function initPilotJournalDirectories(journalRoot) {
  privateDirectory(journalRoot, true);
  const intentsDir = path.join(journalRoot, 'intents');
  const pubsDir = path.join(journalRoot, 'publications');
  const retainedDir = path.join(journalRoot, 'retained');
  const stateDir = path.join(journalRoot, 'state');

  for (const directory of [intentsDir, pubsDir, retainedDir, stateDir]) privateDirectory(directory, true);

  return { intentsDir, pubsDir, retainedDir, stateDir };
}

function writePreparedIntent(intentsDir, opId, intent) {
  if (!/^[a-zA-Z0-9_-]{1,128}$/.test(opId)) throw new BlockedStateError('Unsafe intent id');
  privateDirectory(intentsDir);
  const filePath = path.join(intentsDir, `${opId}.json`);
  privateFile(filePath, true);
  writeFileAtomicDurable(fs, filePath, JSON.stringify(intent, null, 2) + '\n', { mode: 0o600 });
}

function removePreparedIntent(intentsDir, opId) {
  if (!/^[a-zA-Z0-9_-]{1,128}$/.test(opId)) throw new BlockedStateError('Unsafe intent id');
  privateDirectory(intentsDir);
  const filePath = path.join(intentsDir, `${opId}.json`);
  if (privateFile(filePath, true)) {
    fs.unlinkSync(filePath);
    syncDirectory(intentsDir);
  }
}

function listPreparedIntents(intentsDir) {
  privateDirectory(intentsDir);
  const entries = fs.readdirSync(intentsDir);
  const results = [];
  for (const f of entries) {
    const full = path.join(intentsDir, f);
    if (!/^[a-zA-Z0-9_-]{1,128}\.json$/.test(f)) {
      results.push({ file: f, corrupt: true, reason: 'Invalid intent filename' });
      continue;
    }
    try {
      privateFile(full);
      const data = JSON.parse(readPrivateFile(full, 'utf8'));
      results.push({ file: f, intent: data });
    } catch (err) {
      results.push({ file: f, corrupt: true, reason: `Unparseable intent JSON: ${err.message}` });
    }
  }
  return results;
}

function appendPublicationRecord(pubsDir, pubRecord) {
  privateDirectory(pubsDir);
  const logFile = path.join(pubsDir, 'publications.jsonl');
  privateFile(logFile, true);
  const dir = path.dirname(logFile);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });

  const line = canonicalJson(pubRecord) + '\n';
  const buf = Buffer.from(line, 'utf8');
  const fd = fs.openSync(logFile, 'a', 0o600);
  try {
    let written = 0;
    while (written < buf.length) {
      const n = fs.writeSync(fd, buf, written, buf.length - written, null);
      if (!Number.isInteger(n) || n <= 0) {
        throw new Error(`Short write to publications log: ${written}/${buf.length}`);
      }
      written += n;
    }
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  syncDirectory(dir);
  writeTip(pubsDir, pubRecord.sequence, pubRecord.digest);
}

function parsePilotPublicationsLogStrict(publicationsLogPath, { allowWeightPreference = false } = {}) {
  const publicationsMap = new Map();
  const txMap = new Map();
  const processedTxIds = new Set();
  let lastSequence = '0';
  let lastDigest = ZERO_DIGEST;

  if (!privateFile(publicationsLogPath, true)) {
    return { publicationsMap, txMap, processedTxIds, lastSequence, lastDigest };
  }

  const content = readPrivateFile(publicationsLogPath, 'utf8');
  if (content.length === 0) {
    return { publicationsMap, txMap, processedTxIds, lastSequence, lastDigest };
  }

  if (!content.endsWith('\n')) {
    throw new IntegrityViolationError('Publications log is torn: missing trailing newline');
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

    validatePublication(pub, { allowLengthAppend: true, allowLengthPreference: true, allowWeightPreference });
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
    const computedDigest = sha256(canonicalJson(pubWithoutDigest));
    if (pub.digest !== computedDigest) {
      throw new IntegrityViolationError(
        `Digest corruption in publication at sequence ${pub.sequence}`,
        { sequence: pub.sequence, expectedDigest: computedDigest, actualDigest: pub.digest }
      );
    }

    if (pub.transactionId) {
      if (processedTxIds.has(pub.transactionId)) {
        throw new IntegrityViolationError(`Duplicate transactionId in publication log: ${pub.transactionId}`);
      }
      processedTxIds.add(pub.transactionId);
      txMap.set(pub.transactionId, pub);
    }

    publicationsMap.set(pub.sequence, pub);
    lastSequence = pub.sequence;
    lastDigest = pub.digest;
    expectedParent = pub.digest;
    expectedSeq += 1n;
  }

  return { publicationsMap, txMap, processedTxIds, lastSequence, lastDigest };
}

function buildPublicationRecord({
  sequence,
  parentDigest,
  transactionId,
  kind,
  root,
  path: relPath,
  sourceIncarnation,
  sourceRange = null,
  projectedOperation = null,
  requestDigest = null,
  projectedBytes = null,
  hash = null,
  postimage = null,
  tombstone = false,
  version = undefined,
  birth = undefined,
  birthCommitment = undefined,
  timestamp = new Date().toISOString()
}) {
  const record = {
    sequence: String(sequence),
    parentDigest,
    transactionId,
    kind,
    root,
    path: relPath,
    relativePath: relPath,
    sourceIncarnation,
    sourceRange,
    projectedOperation,
    requestDigest,
    projectedBytes: projectedBytes !== null ? projectedBytes : null,
    hash,
    postimage,
    tombstone: Boolean(tombstone),
    timestamp
  };
  if (birthCommitment !== undefined) record.birthCommitment = birthCommitment;
  if (birth !== undefined) record.birth = birth;
  if (version !== undefined) record.version = version;
  const recordWithoutDigest = { ...record };
  record.digest = sha256(canonicalJson(recordWithoutDigest));
  return record;
}

function privateStatePath(stateDir, root, relative) {
  privateDirectory(stateDir);
  const file = path.join(stateDir, `${root}_${Buffer.from(relative).toString('hex')}.json`);
  privateFile(file, true);
  return file;
}

function savePrivateJsonlState(stateDir, root, relative, state) {
  privateStatePath(stateDir, root, relative);
  return saveRawPrivateState(stateDir, root, relative, state);
}

function loadPrivateJsonlState(stateDir, root, relative) {
  privateStatePath(stateDir, root, relative);
  return loadRawPrivateState(stateDir, root, relative);
}

module.exports = {
  ZERO_DIGEST,
  canonicalJson,
  sha256,
  syncFileAndDirectory,
  syncDirectory,
  acquirePilotJournalLock,
  initPilotJournalDirectories,
  verifyOrPersistBinding,
  savePrivateJsonlState,
  loadPrivateJsonlState,
  writePreparedIntent,
  removePreparedIntent,
  listPreparedIntents,
  appendPublicationRecord,
  parsePilotPublicationsLogStrict,
  buildPublicationRecord
};
