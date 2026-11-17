'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { fsyncDirectory } = require('../../lib/atomic-write');
const { DUAL_IMAGE_REPOSITORIES, isStrictSemver, isFullRevision } = require('../../lib/services/release-ledger');
const { assertReleasePublishable } = require('../release-ci/quarantined-releases');
const {
  trustedDirectory,
  ensurePrivateDirectory,
  readPrivateRegularFile,
  writeExclusivePrivateFile
} = require('./admin-store-private');
const { PROFILE_TOKENS, reservationClosureDigest, canonicalJsonString } = require('./release-reservation-v2-dependencies');
const { HASH_64, OID_40, UUID, refuse } = require('./release-reservation-v2-provenance');
const { makeGit } = require('./admin-acceptance-private');

const ACCEPTANCE_CLASS = 'release-reservation-v2';
const REGISTRY_NAME = 'release-reservation-v2';
const SOURCE_ID = /^[a-f0-9]{32}$/;
const REPOSITORY = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const MAX_RECORD_BYTES = 512 * 1024;
const MAX_MARKER_BYTES = 4096;
const MAX_RECORDS = 512;
const MAX_STORE_BYTES = 32 * 1024 * 1024;
const MAX_LIFETIME_MS = 3600000;
const COMPONENT_KEYS = Object.freeze([
  'sourceDigest', 'policyDigest', 'dependencyDigest', 'toolchainDigest', 'environmentDigest', 'checkerDigest'
]);
const CLOSURE_KEYS = Object.freeze(['version', 'digest', 'entries', 'optionalConfig', 'executionProfileTokens']);
const CLOSURE_ENTRY_KEYS = Object.freeze(['path', 'mode', 'type', 'oid']);
const QUALIFICATION_KEYS = Object.freeze([
  'version', 'kind', 'qualificationId', 'acceptanceClass', 'sourceAnchorId', 'sourceOperationId',
  'repository', 'sourceCommit', 'sourceTree', 'baseOid', 'sourceHead', 'sourceCandidateTree',
  'sourceComparisonBase', 'sourceRunId', 'sourceFingerprint', 'receiptSha256',
  'reviewArtifactSha256', 'checkerClosureDigest', 'checkerClosure'
]);
const CLASSIFICATION_KEYS = Object.freeze([
  'version', 'acceptanceClass', 'baseTree', 'candidateTree', 'changedPaths', 'releaseVersion', 'releaseRevision'
]);
const EXECUTION_PROFILE_KEYS = Object.freeze(['acceptanceClass', 'mode', 'bindingSha256']);
const OUTCOME_KEYS = Object.freeze(['id', 'status', 'exitCode', 'signal', 'durationMs']);
const AVAILABILITY_KEYS = Object.freeze([
  'version', 'releaseVersion', 'releaseRevision', 'checkedAt', 'boot', 'gitTagExists', 'imageResults'
]);
const EVIDENCE_KEYS = Object.freeze([
  'version', 'kind', 'evidenceId', 'acceptanceClass', 'qualificationId', 'sourceAnchorId', 'sourceOperationId',
  'repository', 'sourceCommit', 'sourceTree', 'baseOid', 'sourceRunId', 'sourceFingerprint', 'validationRunId',
  'head', 'tree', 'comparisonBase', 'baseTree', 'fingerprint', 'componentDigests', 'checkerClosureDigest',
  'classification', 'executionProfile', 'commands', 'outcomes', 'availability', 'status', 'times', 'boot',
  'fullRun', 'receiptPublished', 'authority', 'admissionEnabled'
]);
const TIMES_KEYS = Object.freeze(['startedAt', 'endedAt', 'durationMs', 'expiresAt']);
const MARKER_KEYS = Object.freeze([
  'version', 'kind', 'recordKind', 'recordId', 'recordSha256', 'markerSha256'
]);

function fail(message) {
  refuse('evidence-unavailable', message || 'Private inactive reservation evidence is unavailable.');
}

function exactKeys(value, expected) {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).sort().join('\0') !== [...expected].sort().join('\0')) {
    fail('Release-reservation-v2 record has an invalid field set.');
  }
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

function validPath(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 1024 &&
    !path.posix.isAbsolute(value) && !value.includes('\\') &&
    value.split('/').every(part => part && part !== '.' && part !== '..' && part !== '.git');
}

function validateClosure(record) {
  exactKeys(record, CLOSURE_KEYS);
  if (record.version !== 2 || !HASH_64.test(record.digest || '') || !Array.isArray(record.entries) ||
      record.entries.length < 1 || record.entries.length > 1024 ||
      JSON.stringify(record.executionProfileTokens) !== JSON.stringify(PROFILE_TOKENS)) {
    fail('Release-reservation-v2 checker closure is malformed.');
  }
  let previous = '';
  const normalized = [];
  for (const entry of record.entries) {
    exactKeys(entry, CLOSURE_ENTRY_KEYS);
    if (!validPath(entry.path) || !['100644', '100755'].includes(entry.mode) || entry.type !== 'blob' ||
        !OID_40.test(entry.oid || '') || entry.path <= previous) {
      fail('Release-reservation-v2 closure entries are unsafe or unordered.');
    }
    previous = entry.path;
    normalized.push({ path: entry.path, mode: entry.mode, type: entry.type, oid: entry.oid });
  }
  const config = record.optionalConfig;
  if (!config || typeof config !== 'object' || Array.isArray(config) ||
      config.path !== '.npmrc' || typeof config.present !== 'boolean') {
    fail('Optional reservation checker configuration is malformed.');
  }
  if (config.present) {
    exactKeys(config, ['path', 'present', 'mode', 'type', 'oid']);
    if (!['100644', '100755'].includes(config.mode) || config.type !== 'blob' || !OID_40.test(config.oid || '')) {
      fail('Optional reservation checker configuration is unsafe.');
    }
  } else {
    exactKeys(config, ['path', 'present']);
  }
  const expected = reservationClosureDigest(normalized, config, record.executionProfileTokens);
  if (expected !== record.digest) fail('Release-reservation-v2 checker closure digest mismatch.');
}

function validateQualificationSchema(record) {
  exactKeys(record, QUALIFICATION_KEYS);
  if (record.version !== 2 || record.kind !== 'release-reservation-v2-checker-qualification' ||
      !HASH_64.test(record.qualificationId || '') || record.acceptanceClass !== ACCEPTANCE_CLASS ||
      !HASH_64.test(record.sourceAnchorId || '') || !SOURCE_ID.test(record.sourceOperationId || '') ||
      !REPOSITORY.test(record.repository || '') || !OID_40.test(record.sourceCommit || '') ||
      !OID_40.test(record.sourceTree || '') || !OID_40.test(record.baseOid || '') ||
      !OID_40.test(record.sourceHead || '') || !OID_40.test(record.sourceCandidateTree || '') ||
      !OID_40.test(record.sourceComparisonBase || '') || !UUID.test(record.sourceRunId || '') ||
      !HASH_64.test(record.sourceFingerprint || '') || !HASH_64.test(record.receiptSha256 || '') ||
      !HASH_64.test(record.reviewArtifactSha256 || '') || !HASH_64.test(record.checkerClosureDigest || '')) {
    fail('Release-reservation-v2 checker qualification identity is malformed.');
  }
  validateClosure(record.checkerClosure);
  if (record.checkerClosure.digest !== record.checkerClosureDigest ||
      domainHash('qualification', record, 'qualificationId') !== record.qualificationId) {
    fail('Release-reservation-v2 checker qualification binding mismatch.');
  }
  return record;
}

function validateOutcomes(outcomes) {
  if (!Array.isArray(outcomes) || outcomes.length !== PROFILE_TOKENS.length) {
    fail('Release-reservation-v2 executed profile outcomes are incomplete.');
  }
  outcomes.forEach((outcome, index) => {
    exactKeys(outcome, OUTCOME_KEYS);
    if (outcome.id !== PROFILE_TOKENS[index] || outcome.status !== 'pass' || outcome.exitCode !== 0 ||
        outcome.signal !== null || !Number.isFinite(outcome.durationMs) || outcome.durationMs < 0 ||
        outcome.durationMs > MAX_LIFETIME_MS) fail('Release-reservation-v2 profile outcome is invalid.');
  });
}

function validateAvailability(value, record) {
  exactKeys(value, AVAILABILITY_KEYS);
  if (value.version !== 1 || value.releaseVersion !== record.classification.releaseVersion ||
      value.releaseRevision !== record.sourceCommit || value.boot !== record.boot || value.gitTagExists !== false ||
      !Number.isSafeInteger(value.checkedAt) || value.checkedAt < record.times.startedAt ||
      value.checkedAt > record.times.endedAt || !Array.isArray(value.imageResults) ||
      value.imageResults.length !== DUAL_IMAGE_REPOSITORIES.length) {
    fail('Release-reservation-v2 availability observation is incomplete or collided.');
  }
  try { assertReleasePublishable(value.releaseVersion); }
  catch (_) { fail('Quarantined release versions cannot be reserved.'); }
  value.imageResults.forEach((image, index) => {
    exactKeys(image, ['repository', 'exists']);
    if (image.repository !== DUAL_IMAGE_REPOSITORIES[index] || image.exists !== false) {
      fail('Release-reservation-v2 image availability is unknown or collided.');
    }
  });
}

function validateEvidenceSchema(record) {
  exactKeys(record, EVIDENCE_KEYS);
  if (record.version !== 2 || record.kind !== 'release-reservation-v2-evidence' ||
      !HASH_64.test(record.evidenceId || '') || record.acceptanceClass !== ACCEPTANCE_CLASS ||
      !HASH_64.test(record.qualificationId || '') || !HASH_64.test(record.sourceAnchorId || '') ||
      !SOURCE_ID.test(record.sourceOperationId || '') || !REPOSITORY.test(record.repository || '') ||
      !OID_40.test(record.sourceCommit || '') || !OID_40.test(record.sourceTree || '') ||
      !OID_40.test(record.baseOid || '') || !UUID.test(record.sourceRunId || '') ||
      !HASH_64.test(record.sourceFingerprint || '') || !UUID.test(record.validationRunId || '') ||
      !OID_40.test(record.head || '') || !OID_40.test(record.tree || '') ||
      !OID_40.test(record.comparisonBase || '') || !OID_40.test(record.baseTree || '') ||
      !HASH_64.test(record.fingerprint || '') || !HASH_64.test(record.checkerClosureDigest || '') ||
      record.status !== 'passed' || !UUID.test(record.boot || '') || record.fullRun !== false ||
      record.receiptPublished !== false || record.authority !== false || record.admissionEnabled !== false ||
      JSON.stringify(record.commands) !== JSON.stringify(PROFILE_TOKENS)) {
    fail('Release-reservation-v2 evidence identity is malformed.');
  }
  exactKeys(record.componentDigests, COMPONENT_KEYS);
  if (Object.values(record.componentDigests).some(value => !HASH_64.test(value || '')) ||
      record.componentDigests.checkerDigest !== record.checkerClosureDigest) {
    fail('Release-reservation-v2 component identities are malformed.');
  }
  exactKeys(record.classification, CLASSIFICATION_KEYS);
  if (record.classification.version !== 2 || record.classification.acceptanceClass !== ACCEPTANCE_CLASS ||
      !OID_40.test(record.classification.baseTree || '') || record.classification.baseTree !== record.baseTree ||
      record.classification.candidateTree !== record.tree ||
      JSON.stringify(record.classification.changedPaths) !== JSON.stringify(['release-ledger.jsonl']) ||
      !isStrictSemver(record.classification.releaseVersion) ||
      !isFullRevision(record.classification.releaseRevision) || record.classification.releaseRevision !== record.sourceCommit ||
      record.comparisonBase !== record.sourceCommit) {
    fail('Release-reservation-v2 structural classification is malformed.');
  }
  exactKeys(record.executionProfile, EXECUTION_PROFILE_KEYS);
  if (record.executionProfile.acceptanceClass !== 'release-reservation-v1' ||
      record.executionProfile.mode !== 'admin-release-reservation-v1' ||
      !HASH_64.test(record.executionProfile.bindingSha256 || '')) {
    fail('Release-reservation-v2 executed v1 adapter identity is malformed.');
  }
  validateOutcomes(record.outcomes);
  exactKeys(record.times, TIMES_KEYS);
  const { startedAt, endedAt, durationMs, expiresAt } = record.times;
  if (![startedAt, endedAt, durationMs, expiresAt].every(Number.isSafeInteger) ||
      startedAt < 0 || startedAt > endedAt || durationMs !== endedAt - startedAt ||
      expiresAt !== startedAt + MAX_LIFETIME_MS || endedAt > expiresAt) {
    fail('Release-reservation-v2 evidence lifetime is invalid.');
  }
  validateAvailability(record.availability, record);
  if (domainHash('evidence', record, 'evidenceId') !== record.evidenceId) {
    fail('Release-reservation-v2 evidence ID mismatch.');
  }
  return record;
}

function resolveCommonDir(cwd, gitImpl) {
  if (typeof cwd !== 'string' || !path.isAbsolute(cwd)) fail('Git common directory is unavailable.');
  return path.resolve(makeGit(cwd, gitImpl).text(['rev-parse', '--path-format=absolute', '--git-common-dir']));
}

function safeReadJson(file, maxBytes, disk, uid, inodeMap) {
  const { text } = readPrivateRegularFile(file, { fsImpl: disk, uid, maxBytes, inodeMap });
  let value;
  try { value = JSON.parse(text); }
  catch (_) { fail('Release-reservation-v2 private record is not valid JSON.'); }
  if (canonicalJsonString(value) !== text) fail('Release-reservation-v2 private record is not canonical JSON.');
  return { value, bytes: Buffer.from(text, 'utf8') };
}

function markerFor(recordKind, recordId, recordBytes) {
  const body = { version: 2, kind: 'release-reservation-v2-completion', recordKind,
    recordId, recordSha256: sha256(recordBytes) };
  const markerSha256 = sha256(Buffer.concat([
    Buffer.from(`gaia-terrarium:${ACCEPTANCE_CLASS}:completion:v2\0`, 'utf8'),
    Buffer.from(canonicalJsonString(body), 'utf8')
  ]));
  return { ...body, markerSha256 };
}

function validateMarker(marker, recordKind, recordId, recordBytes) {
  exactKeys(marker, MARKER_KEYS);
  if (canonicalJsonString(marker) !== canonicalJsonString(markerFor(recordKind, recordId, recordBytes))) {
    fail('Release-reservation-v2 completion marker does not bind to its record.');
  }
}

function parseIdFiles(entries) {
  const ids = new Set();
  for (const entry of entries) {
    const match = /^([a-f0-9]{64})\.(json|complete)$/.exec(entry);
    if (!match) fail('Release-reservation-v2 store contains an unknown filename.');
    ids.add(match[1]);
  }
  for (const id of ids) {
    if (!entries.includes(`${id}.json`) || !entries.includes(`${id}.complete`)) {
      fail('Release-reservation-v2 store contains an incomplete record.');
    }
  }
  return [...ids].sort();
}

function createReleaseReservationV2Store(options = {}) {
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

  function recordDirectory(kind) {
    if (kind === 'qualification') return qualificationsDir;
    if (kind === 'evidence') return evidenceDir;
    fail('Unknown release-reservation-v2 record kind.');
  }

  function validator(kind) {
    if (kind === 'qualification') return validateQualificationSchema;
    if (kind === 'evidence') return validateEvidenceSchema;
    fail('Unknown release-reservation-v2 record kind.');
  }

  function idKey(kind) {
    return kind === 'qualification' ? 'qualificationId' : 'evidenceId';
  }

  function readRecord(kind, id, allowedToken) {
    if (!HASH_64.test(id || '')) fail('Invalid release-reservation-v2 record ID.');
    if (disk.existsSync(publisherLock)) {
      if (!allowedToken) fail('Release-reservation-v2 publisher is active or interrupted.');
      const { value: owner } = safeReadJson(path.join(publisherLock, 'owner.json'), MAX_MARKER_BYTES, disk, uid, inodes);
      exactKeys(owner, ['version', 'token']);
      if (owner.version !== 2 || owner.token !== allowedToken) fail('Release-reservation-v2 publisher lock ownership lost.');
    }
    const directory = recordDirectory(kind);
    const jsonFile = path.join(directory, `${id}.json`);
    const markerFile = path.join(directory, `${id}.complete`);
    const { value, bytes } = safeReadJson(jsonFile, MAX_RECORD_BYTES, disk, uid, inodes);
    const { value: marker } = safeReadJson(markerFile, MAX_MARKER_BYTES, disk, uid, inodes);
    validateMarker(marker, kind, id, bytes);
    validator(kind)(value);
    if (value[idKey(kind)] !== id) fail('Release-reservation-v2 filename and record ID differ.');
    return value;
  }

  function inventory(allowedToken) {
    if (!existingDirectory(registryDir)) return { records: [], bytes: 0 };
    const top = disk.readdirSync(registryDir);
    if (top.some(name => !['qualifications', 'evidence', 'publisher.lock'].includes(name))) {
      fail('Release-reservation-v2 store contains an unknown entry.');
    }
    if (top.includes('publisher.lock')) {
      if (!allowedToken) fail('Release-reservation-v2 publisher is active or interrupted.');
      const { value } = safeReadJson(path.join(publisherLock, 'owner.json'), MAX_MARKER_BYTES, disk, uid, inodes);
      exactKeys(value, ['version', 'token']);
      if (value.version !== 2 || value.token !== allowedToken) fail('Release-reservation-v2 publisher ownership changed.');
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
    const qualifications = new Map(records.filter(item => item.kind === 'qualification').map(item => [item.id, item.record]));
    for (const item of records.filter(value => value.kind === 'evidence')) {
      const qualification = qualifications.get(item.record.qualificationId);
      if (!qualification || qualification.checkerClosureDigest !== item.record.checkerClosureDigest ||
          qualification.repository !== item.record.repository) {
        fail('Release-reservation-v2 evidence checker qualification is missing or mismatched.');
      }
    }
    if (records.length > MAX_RECORDS || bytes > MAX_STORE_BYTES) fail('Release-reservation-v2 store exceeds persistent bounds.');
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
    if (current.dev !== lock.stat.dev || current.ino !== lock.stat.ino) fail('Release-reservation-v2 publisher directory changed.');
    const { value } = safeReadJson(path.join(lock.path, 'owner.json'), MAX_MARKER_BYTES, disk, uid, inodes);
    if (value.version !== 2 || value.token !== lock.token) fail('Release-reservation-v2 publisher owner changed.');
    disk.unlinkSync(path.join(lock.path, 'owner.json'));
    disk.rmdirSync(lock.path);
    inodes.delete(lock.path);
    fsyncDirectory(disk, registryDir);
  }

  function writeRecord(kind, record) {
    const validate = validator(kind);
    validate(record);
    const key = idKey(kind), id = record[key], directory = recordDirectory(kind);
    const recordBytes = Buffer.from(canonicalJsonString(record), 'utf8');
    const markerBytes = Buffer.from(canonicalJsonString(markerFor(kind, id, recordBytes)), 'utf8');
    if (recordBytes.length > MAX_RECORD_BYTES || markerBytes.length > MAX_MARKER_BYTES) {
      fail('Release-reservation-v2 record exceeds its byte limit.');
    }
    const lock = acquirePublisher();
    let safeRelease = false;
    try {
      const current = inventory(lock.token);
      safeRelease = true;
      const prior = current.records.find(item => item.kind === kind && item.id === id);
      if (prior) {
        if (canonicalJsonString(prior.record) !== recordBytes.toString('utf8')) {
          fail('Conflicting release-reservation-v2 record already exists.');
        }
        return { id, existing: true };
      }
      if (current.records.length + 1 > MAX_RECORDS ||
          current.bytes + recordBytes.length + markerBytes.length > MAX_STORE_BYTES) {
        fail('Release-reservation-v2 store capacity exceeded.');
      }
      ensurePrivateDirectory(directory, { fsImpl: disk, uid, inodeMap: inodes });
      safeRelease = false;
      writeExclusivePrivateFile(path.join(directory, `${id}.json`), recordBytes, {
        fsImpl: disk, uid, maxBytes: MAX_RECORD_BYTES, inodeMap: inodes
      });
      writeExclusivePrivateFile(path.join(directory, `${id}.complete`), markerBytes, {
        fsImpl: disk, uid, maxBytes: MAX_MARKER_BYTES, inodeMap: inodes
      });
      readRecord(kind, id, lock.token);
      safeRelease = true;
      return { id, existing: false };
    } finally {
      if (safeRelease) releasePublisher(lock);
    }
  }

  function listRecords(kind) {
    if (!existingDirectory(registryDir)) return [];
    if (disk.existsSync(publisherLock)) fail('Release-reservation-v2 publisher is active or interrupted.');
    const directory = recordDirectory(kind);
    if (!existingDirectory(directory)) return [];
    const ids = parseIdFiles(disk.readdirSync(directory));
    ids.forEach(id => readRecord(kind, id));
    inventory();
    return ids;
  }

  function readQualification(id) {
    const record = readRecord('qualification', id);
    inventory();
    return record;
  }

  function readEvidence(id) {
    const record = readRecord('evidence', id);
    inventory();
    return record;
  }

  function hasEvidence(id) {
    try { readEvidence(id); return true; }
    catch (error) { if (error.code === 'ENOENT') return false; throw error; }
  }

  function writeEvidence(record) {
    validateEvidenceSchema(record);
    const qualification = readQualification(record.qualificationId);
    if (qualification.checkerClosureDigest !== record.checkerClosureDigest ||
        qualification.repository !== record.repository) {
      fail('Release-reservation-v2 evidence differs from its checker qualification.');
    }
    return writeRecord('evidence', record);
  }

  return {
    registryDir,
    qualificationsDir,
    evidenceDir,
    commonDir: common,
    readQualification,
    listQualifications: () => listRecords('qualification'),
    writeQualification: record => writeRecord('qualification', record),
    readEvidence,
    hasEvidence,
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
  MAX_LIFETIME_MS,
  MAX_RECORD_BYTES,
  MAX_RECORDS,
  MAX_STORE_BYTES,
  COMPONENT_KEYS,
  PROFILE_TOKENS,
  canonicalJsonString,
  domainHash,
  validateClosure,
  validateQualificationSchema,
  validateEvidenceSchema,
  createReleaseReservationV2Store
};
