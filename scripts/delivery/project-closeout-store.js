'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const { fsyncDirectory } = require('../../lib/atomic-write');
const { commandIdentity } = require('../local-ci/command-manifest');
const { PROJECT_CLOSEOUT_COMMANDS } = require('../local-ci/admin-profile');
const {
  trustedDirectory,
  ensurePrivateDirectory,
  readPrivateRegularFile,
  writeExclusivePrivateFile
} = require('./admin-store-private');

const ACCEPTANCE_CLASS = 'project-closeout-v2';
const REGISTRY_NAME = 'project-closeout-v2';
const HASH_64 = /^[a-f0-9]{64}$/;
const OID_40 = /^[a-f0-9]{40}$/;
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const SOURCE_ID = /^[a-f0-9]{32}$/;
const REPOSITORY = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const MAX_RECORD_BYTES = 512 * 1024;
const MAX_MARKER_BYTES = 4096;
const MAX_RECORDS = 512;
const MAX_STORE_BYTES = 32 * 1024 * 1024;
const COMMANDS = Object.freeze(PROJECT_CLOSEOUT_COMMANDS.map(commandIdentity));
const COMPONENT_KEYS = Object.freeze([
  'sourceDigest', 'policyDigest', 'checkerDigest', 'dependencyDigest', 'toolchainDigest', 'environmentDigest'
]);
const CLOSURE_ENTRY_KEYS = Object.freeze(['path', 'mode', 'type', 'oid']);
const QUALIFICATION_KEYS = Object.freeze([
  'version', 'kind', 'qualificationId', 'acceptanceClass', 'sourceAnchorId', 'sourceOperationId',
  'repository', 'sourceCommit', 'sourceTree', 'baseOid', 'sourceHead', 'sourceCandidateTree',
  'sourceComparisonBase', 'sourceRunId', 'sourceFingerprint', 'receiptSha256',
  'reviewArtifactSha256', 'checkerClosureDigest', 'checkerClosure'
]);
const QUALIFICATION_CLOSURE_KEYS = Object.freeze(['version', 'digest', 'entries', 'optionalConfig']);
const OPTIONAL_CONFIG_ABSENT_KEYS = Object.freeze(['path', 'present']);
const OPTIONAL_CONFIG_PRESENT_KEYS = Object.freeze(['path', 'present', 'mode', 'type', 'oid']);
const EVIDENCE_KEYS = Object.freeze([
  'version', 'kind', 'evidenceId', 'acceptanceClass', 'qualificationId', 'validationRunId',
  'repository', 'head', 'tree', 'comparisonBase', 'baseTree', 'fingerprint', 'componentDigests',
  'checkerClosureDigest', 'classification', 'commands', 'outcomes', 'status', 'times', 'boot',
  'fullRun', 'receiptPublished', 'authority'
]);
const CLASSIFICATION_KEYS = Object.freeze([
  'version', 'acceptanceClass', 'baseTree', 'candidateTree', 'changedPaths', 'trackerPath'
]);
const OUTCOME_KEYS = Object.freeze(['id', 'status', 'exitCode', 'signal', 'durationMs']);
const TIMES_KEYS = Object.freeze(['startedAt', 'endedAt', 'durationMs', 'expiresAt']);
const MARKER_KEYS = Object.freeze([
  'version', 'kind', 'recordKind', 'recordId', 'recordSha256', 'markerSha256'
]);

function fail(message) {
  throw new Error(message || 'Project closeout v2 evidence is unavailable.');
}

function canonicalJsonString(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJsonString).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map(key => `${JSON.stringify(key)}:${canonicalJsonString(value[key])}`).join(',')}}`;
}

function sha256(bytes) {
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

function domainHash(kind, record, idKey) {
  const body = { ...record };
  delete body[idKey];
  return sha256(Buffer.concat([
    Buffer.from(`gaia-terrarium:${ACCEPTANCE_CLASS}:${kind}:v2\0`, 'utf8'),
    Buffer.from(canonicalJsonString(body), 'utf8')
  ]));
}

function exactKeys(value, expected) {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).sort().join('\0') !== [...expected].sort().join('\0')) {
    fail('Project closeout v2 record has an invalid field set.');
  }
}

function validPath(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 1024 &&
    !path.isAbsolute(value) && !value.includes('\\') &&
    value.split('/').every(part => part && part !== '.' && part !== '..' && part !== '.git');
}

function validateClosure(record) {
  exactKeys(record, QUALIFICATION_CLOSURE_KEYS);
  if (record.version !== 2 || !HASH_64.test(record.digest || '') || !Array.isArray(record.entries) ||
      record.entries.length < 1 || record.entries.length > 1024) fail('Checker closure is malformed.');
  let previous = '';
  const normalized = [];
  for (const entry of record.entries) {
    exactKeys(entry, CLOSURE_ENTRY_KEYS);
    if (!validPath(entry.path) || !['100644', '100755'].includes(entry.mode) || entry.type !== 'blob' ||
        !OID_40.test(entry.oid || '') || entry.path <= previous) fail('Checker closure entries are unsafe or unordered.');
    previous = entry.path;
    normalized.push({ path: entry.path, mode: entry.mode, type: entry.type, oid: entry.oid });
  }
  const optionalConfig = record.optionalConfig;
  if (!optionalConfig || typeof optionalConfig !== 'object' || Array.isArray(optionalConfig) ||
      optionalConfig.path !== '.npmrc' || typeof optionalConfig.present !== 'boolean') {
    fail('Optional checker configuration marker is malformed.');
  }
  if (optionalConfig.present === false) {
    exactKeys(optionalConfig, OPTIONAL_CONFIG_ABSENT_KEYS);
  } else {
    exactKeys(optionalConfig, OPTIONAL_CONFIG_PRESENT_KEYS);
    if (!['100644', '100755'].includes(optionalConfig.mode) || optionalConfig.type !== 'blob' ||
        !OID_40.test(optionalConfig.oid || '')) fail('Optional checker configuration identity is unsafe.');
  }
  const normalizedOptionalConfig = optionalConfig.present
    ? { path: optionalConfig.path, present: true, mode: optionalConfig.mode,
      type: optionalConfig.type, oid: optionalConfig.oid }
    : { path: optionalConfig.path, present: false };
  const expected = sha256(Buffer.concat([
    Buffer.from(`gaia-terrarium:${ACCEPTANCE_CLASS}:checker-closure:v2\0`, 'utf8'),
    Buffer.from(canonicalJsonString({ entries: normalized, optionalConfig: normalizedOptionalConfig }), 'utf8')
  ]));
  if (expected !== record.digest) fail('Checker closure digest mismatch.');
}

function validateQualificationSchema(record) {
  exactKeys(record, QUALIFICATION_KEYS);
  if (record.version !== 2 || record.kind !== 'project-closeout-v2-checker-qualification' ||
      !HASH_64.test(record.qualificationId || '') || record.acceptanceClass !== ACCEPTANCE_CLASS ||
      !HASH_64.test(record.sourceAnchorId || '') || !SOURCE_ID.test(record.sourceOperationId || '') ||
      !REPOSITORY.test(record.repository || '') || !OID_40.test(record.sourceCommit || '') ||
      !OID_40.test(record.sourceTree || '') || !OID_40.test(record.baseOid || '') ||
      !OID_40.test(record.sourceHead || '') || !OID_40.test(record.sourceCandidateTree || '') ||
      !OID_40.test(record.sourceComparisonBase || '') || !UUID.test(record.sourceRunId || '') ||
      !HASH_64.test(record.sourceFingerprint || '') || !HASH_64.test(record.receiptSha256 || '') ||
      !HASH_64.test(record.reviewArtifactSha256 || '') || !HASH_64.test(record.checkerClosureDigest || '')) {
    fail('Checker qualification identity is malformed.');
  }
  validateClosure(record.checkerClosure);
  if (record.checkerClosure.digest !== record.checkerClosureDigest ||
      domainHash('qualification', record, 'qualificationId') !== record.qualificationId) {
    fail('Checker qualification identity binding mismatch.');
  }
  return record;
}

function isProjectTracker(file) {
  return /^docs\/projects\/project-[a-z0-9-]+\.md$/.test(file);
}

function validateClassification(classification, tree) {
  exactKeys(classification, CLASSIFICATION_KEYS);
  const paths = classification.changedPaths;
  if (classification.version !== 2 || classification.acceptanceClass !== ACCEPTANCE_CLASS ||
      !OID_40.test(classification.baseTree || '') || classification.candidateTree !== tree ||
      !Array.isArray(paths) || paths.length < 1 || paths.length > 2 ||
      paths.some((file, index) => !validPath(file) || (index > 0 && paths[index - 1] >= file)) ||
      !isProjectTracker(classification.trackerPath) || !paths.includes(classification.trackerPath) ||
      paths.some(file => file !== classification.trackerPath && file !== 'docs/projects/README.md')) {
    fail('Documentation classification is malformed or contains an unauthorized path.');
  }
}

function validateOutcomes(outcomes) {
  if (!Array.isArray(outcomes) || outcomes.length !== COMMANDS.length) fail('Documentation profile outcomes are incomplete.');
  outcomes.forEach((outcome, index) => {
    exactKeys(outcome, OUTCOME_KEYS);
    if (outcome.id !== COMMANDS[index] || outcome.status !== 'pass' || outcome.exitCode !== 0 ||
        outcome.signal !== null || !Number.isFinite(outcome.durationMs) ||
        outcome.durationMs < 0 || outcome.durationMs > 3600000) fail('Documentation profile outcome is invalid.');
  });
}

function validateEvidenceSchema(record) {
  exactKeys(record, EVIDENCE_KEYS);
  if (record.version !== 2 || record.kind !== 'project-closeout-v2-evidence' ||
      !HASH_64.test(record.evidenceId || '') || record.acceptanceClass !== ACCEPTANCE_CLASS ||
      !HASH_64.test(record.qualificationId || '') || !UUID.test(record.validationRunId || '') ||
      !REPOSITORY.test(record.repository || '') || !OID_40.test(record.head || '') ||
      !OID_40.test(record.tree || '') || !OID_40.test(record.comparisonBase || '') ||
      !OID_40.test(record.baseTree || '') || !HASH_64.test(record.fingerprint || '') ||
      !HASH_64.test(record.checkerClosureDigest || '') || record.status !== 'passed' ||
      !UUID.test(record.boot || '') || record.fullRun !== false || record.receiptPublished !== false ||
      record.authority !== false || JSON.stringify(record.commands) !== JSON.stringify(COMMANDS)) {
    fail('Project closeout v2 evidence identity is malformed.');
  }
  exactKeys(record.componentDigests, COMPONENT_KEYS);
  if (Object.values(record.componentDigests).some(value => !HASH_64.test(value || '')) ||
      record.componentDigests.checkerDigest !== record.checkerClosureDigest) {
    fail('Project closeout v2 component identities are malformed.');
  }
  validateClassification(record.classification, record.tree);
  if (record.classification.baseTree !== record.baseTree ||
      record.classification.candidateTree !== record.tree) fail('Project closeout v2 classification tree binding differs.');
  validateOutcomes(record.outcomes);
  exactKeys(record.times, TIMES_KEYS);
  const { startedAt, endedAt, durationMs, expiresAt } = record.times;
  if (![startedAt, endedAt, durationMs, expiresAt].every(Number.isSafeInteger) ||
      startedAt < 0 || startedAt > endedAt || durationMs !== endedAt - startedAt ||
      expiresAt < endedAt || expiresAt > startedAt + 3600000) fail('Project closeout v2 evidence lifetime is invalid.');
  if (domainHash('evidence', record, 'evidenceId') !== record.evidenceId) fail('Project closeout v2 evidence ID mismatch.');
  return record;
}

function resolveCommonDir(cwd, gitImpl = execFileSync) {
  if (typeof cwd !== 'string' || !path.isAbsolute(cwd)) fail('Git common directory is unavailable.');
  const value = gitImpl('/usr/bin/git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], {
    cwd, encoding: 'utf8', env: { PATH: '/usr/bin:/bin', GIT_OPTIONAL_LOCKS: '0',
      GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_ATTR_NOSYSTEM: '1' }
  });
  return String(value).trim();
}

function safeReadJson(file, maxBytes, disk, uid, inodeMap) {
  const { text } = readPrivateRegularFile(file, { fsImpl: disk, uid, maxBytes, inodeMap });
  let value;
  try { value = JSON.parse(text); } catch (_) { fail('Project closeout v2 record is not valid JSON.'); }
  if (canonicalJsonString(value) !== text) fail('Project closeout v2 record is not canonical JSON.');
  return { value, bytes: Buffer.from(text, 'utf8') };
}

function markerFor(recordKind, recordId, recordBytes) {
  const body = { version: 2, kind: 'project-closeout-v2-completion', recordKind,
    recordId, recordSha256: sha256(recordBytes) };
  const markerSha256 = sha256(Buffer.concat([
    Buffer.from(`gaia-terrarium:${ACCEPTANCE_CLASS}:completion:v2\0`, 'utf8'),
    Buffer.from(canonicalJsonString(body), 'utf8')
  ]));
  return { ...body, markerSha256 };
}

function validateMarker(marker, recordKind, recordId, recordBytes) {
  exactKeys(marker, MARKER_KEYS);
  const expected = markerFor(recordKind, recordId, recordBytes);
  if (canonicalJsonString(marker) !== canonicalJsonString(expected)) fail('Project closeout v2 completion marker mismatch.');
}

function parseIdFiles(entries) {
  const ids = new Set();
  for (const entry of entries) {
    const match = /^([a-f0-9]{64})\.(json|complete)$/.exec(entry);
    if (!match) fail('Project closeout v2 store contains an unknown filename.');
    ids.add(match[1]);
  }
  for (const id of ids) {
    if (!entries.includes(`${id}.json`) || !entries.includes(`${id}.complete`)) {
      fail('Project closeout v2 store contains an incomplete record.');
    }
  }
  return [...ids].sort();
}

function createProjectCloseoutStore(options = {}) {
  const disk = options.fsImpl || fs;
  const uid = options.uid === undefined ? process.getuid() : options.uid;
  const commonRaw = options.commonDir || resolveCommonDir(options.cwd, options.gitImpl);
  const common = path.resolve(commonRaw);
  const inodes = new Map();
  trustedDirectory(common, { fsImpl: disk, uid, inodeMap: inodes });
  const registryDir = path.join(common, REGISTRY_NAME);
  const qualificationsDir = path.join(registryDir, 'qualifications');
  const evidenceDir = path.join(registryDir, 'evidence');
  const publisherLock = path.join(registryDir, 'publisher.lock');

  function existingDirectory(directory) {
    try {
      trustedDirectory(directory, { fsImpl: disk, uid, privateMode: true, inodeMap: inodes });
      return true;
    } catch (error) {
      if (error.code === 'ENOENT') return false;
      throw error;
    }
  }

  function recordDirectory(recordKind) {
    if (recordKind === 'qualification') return qualificationsDir;
    if (recordKind === 'evidence') return evidenceDir;
    fail('Unknown project closeout v2 record kind.');
  }

  function validator(recordKind) {
    if (recordKind === 'qualification') return validateQualificationSchema;
    if (recordKind === 'evidence') return validateEvidenceSchema;
    fail('Unknown project closeout v2 record kind.');
  }

  function recordIdKey(recordKind) {
    return recordKind === 'qualification' ? 'qualificationId' : 'evidenceId';
  }

  function readRecord(recordKind, id, allowedToken) {
    if (!HASH_64.test(id || '')) fail('Invalid project closeout v2 record ID.');
    if (disk.existsSync(publisherLock)) {
      if (!allowedToken) fail('Project closeout v2 publisher is active or interrupted.');
      const { value: owner } = safeReadJson(path.join(publisherLock, 'owner.json'), MAX_MARKER_BYTES, disk, uid, inodes);
      exactKeys(owner, ['version', 'token']);
      if (owner.version !== 2 || owner.token !== allowedToken) fail('Project closeout v2 publisher lock ownership lost.');
    }
    const directory = recordDirectory(recordKind);
    const jsonFile = path.join(directory, `${id}.json`);
    const markerFile = path.join(directory, `${id}.complete`);
    const { value, bytes } = safeReadJson(jsonFile, MAX_RECORD_BYTES, disk, uid, inodes);
    const { value: marker } = safeReadJson(markerFile, MAX_MARKER_BYTES, disk, uid, inodes);
    validateMarker(marker, recordKind, id, bytes);
    validator(recordKind)(value);
    if (value[recordIdKey(recordKind)] !== id) fail('Project closeout v2 filename and record ID differ.');
    return value;
  }

  function inventory(allowedToken) {
    if (!existingDirectory(registryDir)) return { records: [], bytes: 0 };
    const top = disk.readdirSync(registryDir);
    if (top.some(name => !['qualifications', 'evidence', 'publisher.lock'].includes(name))) {
      fail('Project closeout v2 store contains an unknown entry.');
    }
    if (top.includes('publisher.lock')) {
      if (!allowedToken) fail('Project closeout v2 publisher is active or interrupted.');
      const { value } = safeReadJson(path.join(publisherLock, 'owner.json'), MAX_MARKER_BYTES, disk, uid, inodes);
      exactKeys(value, ['version', 'token']);
      if (value.version !== 2 || value.token !== allowedToken) fail('Project closeout v2 publisher lock ownership lost.');
    }
    const records = [];
    let bytes = 0;
    for (const [directory, kind] of [[qualificationsDir, 'qualification'], [evidenceDir, 'evidence']]) {
      if (!existingDirectory(directory)) continue;
      for (const id of parseIdFiles(disk.readdirSync(directory))) {
        const record = readRecord(kind, id, allowedToken);
        for (const extension of ['json', 'complete']) {
          bytes += disk.lstatSync(path.join(directory, `${id}.${extension}`)).size;
        }
        records.push({ id, kind, record });
      }
    }
    for (const item of records) {
      if (item.kind === 'evidence') {
        const qualification = records.find(value => value.kind === 'qualification' && value.id === item.record.qualificationId)?.record;
        if (!qualification || qualification.checkerClosureDigest !== item.record.checkerClosureDigest ||
            qualification.repository !== item.record.repository) {
          fail('Project closeout v2 evidence checker qualification is missing or mismatched.');
        }
      }
    }
    if (records.length > MAX_RECORDS || bytes > MAX_STORE_BYTES) fail('Project closeout v2 store exceeds persistent bounds.');
    return { records, bytes };
  }

  function acquirePublisher() {
    ensurePrivateDirectory(registryDir, { fsImpl: disk, uid, inodeMap: inodes });
    disk.mkdirSync(publisherLock, { mode: 0o700 });
    fsyncDirectory(disk, registryDir);
    const stat = trustedDirectory(publisherLock, { fsImpl: disk, uid, privateMode: true, inodeMap: inodes });
    const token = crypto.randomBytes(32).toString('hex');
    writeExclusivePrivateFile(path.join(publisherLock, 'owner.json'), canonicalJsonString({ version: 2, token }), {
      fsImpl: disk, uid, maxBytes: MAX_MARKER_BYTES, inodeMap: inodes
    });
    return { path: publisherLock, stat, token };
  }

  function releasePublisher(lock) {
    const current = trustedDirectory(lock.path, { fsImpl: disk, uid, privateMode: true, inodeMap: inodes });
    if (current.dev !== lock.stat.dev || current.ino !== lock.stat.ino) fail('Project closeout v2 publisher lock changed.');
    const { value } = safeReadJson(path.join(lock.path, 'owner.json'), MAX_MARKER_BYTES, disk, uid, inodes);
    if (value.version !== 2 || value.token !== lock.token) fail('Project closeout v2 publisher owner changed.');
    disk.unlinkSync(path.join(lock.path, 'owner.json'));
    disk.rmdirSync(lock.path);
    inodes.delete(lock.path);
    fsyncDirectory(disk, registryDir);
  }

  function writeRecord(recordKind, record) {
    const validate = validator(recordKind);
    validate(record);
    const idKey = recordIdKey(recordKind);
    const id = record[idKey];
    const directory = recordDirectory(recordKind);
    const recordBytes = Buffer.from(canonicalJsonString(record), 'utf8');
    const markerBytes = Buffer.from(canonicalJsonString(markerFor(recordKind, id, recordBytes)), 'utf8');
    if (recordBytes.length > MAX_RECORD_BYTES || markerBytes.length > MAX_MARKER_BYTES) {
      fail('Project closeout v2 record exceeds its byte limit.');
    }
    const lock = acquirePublisher();
    let safeRelease = false;
    try {
      const current = inventory(lock.token);
      safeRelease = true;
      const prior = current.records.find(item => item.kind === recordKind && item.id === id);
      if (prior) {
        if (canonicalJsonString(prior.record) !== recordBytes.toString('utf8')) {
          fail('Conflicting project closeout v2 record already exists.');
        }
        return { id, existing: true };
      }
      if (current.records.length + 1 > MAX_RECORDS ||
          current.bytes + recordBytes.length + markerBytes.length > MAX_STORE_BYTES) {
        fail('Project closeout v2 store capacity exceeded.');
      }
      ensurePrivateDirectory(directory, { fsImpl: disk, uid, inodeMap: inodes });
      safeRelease = false;
      writeExclusivePrivateFile(path.join(directory, `${id}.json`), recordBytes, {
        fsImpl: disk, uid, maxBytes: MAX_RECORD_BYTES, inodeMap: inodes
      });
      writeExclusivePrivateFile(path.join(directory, `${id}.complete`), markerBytes, {
        fsImpl: disk, uid, maxBytes: MAX_MARKER_BYTES, inodeMap: inodes
      });
      readRecord(recordKind, id, lock.token);
      safeRelease = true;
      return { id, existing: false };
    } finally {
      if (safeRelease) releasePublisher(lock);
    }
  }

  function listRecords(recordKind) {
    if (!existingDirectory(registryDir)) return [];
    if (disk.existsSync(publisherLock)) fail('Project closeout v2 publisher is active or interrupted.');
    const directory = recordDirectory(recordKind);
    if (!existingDirectory(directory)) return [];
    const ids = parseIdFiles(disk.readdirSync(directory));
    ids.forEach(id => readRecord(recordKind, id));
    inventory();
    return ids;
  }

  function readEvidence(evidenceId) {
    const value = readRecord('evidence', evidenceId);
    inventory();
    return value;
  }

  function readQualification(qualificationId) {
    const value = readRecord('qualification', qualificationId);
    inventory();
    return value;
  }

  function writeEvidence(record) {
    validateEvidenceSchema(record);
    const qualification = readQualification(record.qualificationId);
    if (qualification.checkerClosureDigest !== record.checkerClosureDigest ||
        qualification.repository !== record.repository) fail('Project closeout v2 evidence qualification binding differs.');
    return writeRecord('evidence', record);
  }

  return {
    registryDir,
    qualificationsDir,
    evidenceDir,
    commonDir: common,
    readQualification,
    hasQualification: id => {
      try { readQualification(id); return true; } catch (error) { if (error.code === 'ENOENT') return false; throw error; }
    },
    listQualifications: () => listRecords('qualification'),
    writeQualification: record => writeRecord('qualification', record),
    readEvidence,
    hasEvidence: id => {
      try { readEvidence(id); return true; } catch (error) { if (error.code === 'ENOENT') return false; throw error; }
    },
    listEvidence: () => listRecords('evidence'),
    writeEvidence,
    validateEvidenceSchema,
    validateQualificationSchema,
    assertPrivatePath: directory => trustedDirectory(directory, { fsImpl: disk, uid, privateMode: true, inodeMap: inodes }),
    writeExclusiveFile: (file, bytes, maxBytes) => writeExclusivePrivateFile(file, bytes,
      { fsImpl: disk, uid, maxBytes, inodeMap: inodes })
  };
}

module.exports = {
  ACCEPTANCE_CLASS,
  REGISTRY_NAME,
  COMMANDS,
  COMPONENT_KEYS,
  canonicalJsonString,
  domainHash,
  validateQualificationSchema,
  validateEvidenceSchema,
  createProjectCloseoutStore,
  MAX_RECORD_BYTES,
  MAX_RECORDS,
  MAX_STORE_BYTES
};
