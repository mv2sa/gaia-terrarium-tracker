'use strict';

// v10-only ordinary-data bindings for worker views, enrolled source paths and
// post-process participant evidence. No capability is created or serialized.

const fs = require('fs');
const path = require('path');
const { canonicalJson, sha256Hex, validateSealWire, validateCaptureManifest,
  validatePublicationWire, validateFileCursor, FORMAT_PUBLICATION } = require('./contracts');
const { INCLUDED_TABLES } = require('../../../lib/sensor-authority-dla/source-spec');
const { normalizeDbCursor } = require('./pilot-comparison-bridge');
const { assessControlViewBinding, captureControlViewExecution, assertControlViewUnchanged } = require('./pilot-control-binding');
const runner = require('./pilot-control-runner');

function refuse(reason) {
  throw Object.assign(new Error(`v10 comparison binding refused: ${reason}`), {
    code: 'COMPARISON_BINDING_REFUSED', reason
  });
}

function exactKeys(value, keys) {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).sort().join('\0') === [...keys].sort().join('\0'));
}

function strictPath(value, type) {
  if (typeof value !== 'string' || !path.isAbsolute(value) || path.resolve(value) !== value) refuse('PATH_NOT_CANONICAL');
  let stat;
  try { stat = fs.lstatSync(value, { bigint: true }); }
  catch (_) { refuse('MANDATORY_PATH_MISSING'); }
  if (stat.isSymbolicLink() || fs.realpathSync(value) !== value ||
      (type === 'directory' ? !stat.isDirectory() : !stat.isFile()) ||
      stat.uid !== BigInt(process.getuid())) refuse('MANDATORY_PATH_UNSAFE');
  return value;
}

function deriveRequiredSourcePaths({ enrollment, trustedPin, expectedDirectories } = {}) {
  if (!enrollment || enrollment.contractVersion !== 10 ||
      !require('./pilot-care-continuity-contract').isCareContinuityEnrollment(enrollment) ||
      trustedPin?.format !== 'bw-c20-authority-pin-v1' ||
      !exactKeys(enrollment.roots, ['N', 'R', 'T']) ||
      !exactKeys(expectedDirectories, ['controlRoot', 'stagingRoot', 'sourceCacheRoot', 'sourceCacheSentinel'])) {
    refuse('TRUSTED_SCOPE_INPUT_INVALID');
  }
  const roots = Object.fromEntries(['N', 'T', 'R'].map(root => [root, strictPath(enrollment.roots[root], 'directory')]));
  const result = {
    authorityRoot: strictPath(trustedPin.authorityRoot, 'directory'),
    dbPath: strictPath(enrollment.dbPath, 'file'),
    roots: Object.freeze(roots),
    journalRoot: strictPath(enrollment.journalRoot, 'directory'),
    controlRoot: strictPath(expectedDirectories.controlRoot, 'directory'),
    stagingRoot: strictPath(expectedDirectories.stagingRoot, 'directory'),
    sourceCacheRoot: strictPath(expectedDirectories.sourceCacheRoot, 'directory'),
    sourceCacheSentinel: strictPath(expectedDirectories.sourceCacheSentinel, 'file')
  };
  if (!expectedDirectories.sourceCacheSentinel.startsWith(`${result.sourceCacheRoot}${path.sep}`)) {
    refuse('SOURCE_CACHE_SENTINEL_SCOPE_INVALID');
  }
  const sourceInputs = [result.dbPath, ...Object.values(result.roots), result.journalRoot,
    result.authorityRoot, result.controlRoot, result.stagingRoot, result.sourceCacheRoot];
  for (let index = 0; index < sourceInputs.length; index += 1) {
    if (sourceInputs.slice(index + 1).some(other => pathsOverlap(sourceInputs[index], other))) {
      refuse('REQUIRED_SOURCE_PATHS_OVERLAP');
    }
  }
  const sentinel = fs.lstatSync(result.sourceCacheSentinel, { bigint: true });
  if ((sentinel.mode & 0o777n) !== 0o600n || sentinel.nlink !== 1n) refuse('SOURCE_CACHE_SENTINEL_UNSAFE');
  return Object.freeze(result);
}

function requiredSourcePathsDigest(requiredSourcePaths) {
  return sha256Hex(canonicalJson(requiredSourcePaths));
}

function validateRequiredSourcePaths({ recorded, expected, commitment } = {}) {
  if (!exactKeys(recorded, ['authorityRoot', 'dbPath', 'roots', 'journalRoot', 'controlRoot',
      'stagingRoot', 'sourceCacheRoot', 'sourceCacheSentinel']) ||
      !exactKeys(recorded.roots, ['N', 'R', 'T']) || canonicalJson(recorded) !== canonicalJson(expected) ||
      commitment !== requiredSourcePathsDigest(expected)) refuse('REQUIRED_SOURCE_SCOPE_MISMATCH');
  return true;
}

function requiredSourcePathList(requiredSourcePaths) {
  return Object.freeze([requiredSourcePaths.dbPath, requiredSourcePaths.roots.N,
    requiredSourcePaths.roots.T, requiredSourcePaths.roots.R, requiredSourcePaths.journalRoot,
    requiredSourcePaths.authorityRoot, requiredSourcePaths.stagingRoot, requiredSourcePaths.controlRoot,
    requiredSourcePaths.sourceCacheRoot, requiredSourcePaths.sourceCacheSentinel]);
}

function isWithin(file, parent) {
  const relative = path.relative(path.resolve(parent), path.resolve(file));
  return relative === '' || !relative.startsWith('..') && !path.isAbsolute(relative);
}

function assertMandatoryPathsDenied(requiredSourcePaths, denyPaths) {
  if (!Array.isArray(denyPaths) || !denyPaths.length) refuse('DENY_PATHS_REQUIRED');
  const canonical = denyPaths.map(item => {
    if (typeof item !== 'string' || !path.isAbsolute(item) || path.resolve(item) !== item || !fs.existsSync(item)) {
      refuse('DENY_PATH_NOT_POSITIVELY_PRESENT');
    }
    return fs.realpathSync(item);
  });
  const missing = requiredSourcePathList(requiredSourcePaths)
    .filter(required => !canonical.some(deny => isWithin(required, deny)));
  if (!canonical.includes(requiredSourcePaths.sourceCacheSentinel)) missing.push(requiredSourcePaths.sourceCacheSentinel);
  if (missing.length) refuse(`MANDATORY_SOURCE_PATHS_NOT_DENIED:${missing.join(',')}`);
  return Object.freeze(canonical);
}

function assertPlaintextReferencesDenied({ recordPath, expectationRefs, denyPaths } = {}) {
  if (typeof recordPath !== 'string' || !Array.isArray(expectationRefs) || !Array.isArray(denyPaths)) {
    refuse('PLAINTEXT_REFERENCE_INPUT_INVALID');
  }
  for (const file of [recordPath, ...expectationRefs]) {
    if (typeof file !== 'string' || !denyPaths.some(deny => isWithin(file, deny))) {
      refuse('PLAINTEXT_EXPECTATION_NOT_DENIED');
    }
  }
  return true;
}

function pathsOverlap(left, right) {
  return isWithin(left, right) || isWithin(right, left);
}

function assertStorageDisjoint(storagePaths, denyPaths) {
  const storage = storagePaths.map(item => path.resolve(item));
  for (let index = 0; index < storage.length; index += 1) {
    if (denyPaths.some(denied => pathsOverlap(storage[index], denied)) ||
        storage.slice(index + 1).some(other => pathsOverlap(storage[index], other))) {
      refuse('CIPHERTEXT_RECOVERY_PLAINTEXT_OVERLAP');
    }
  }
}

function requiredPreparationPlaintextPaths(repoRoot) {
  const root = strictPath(path.resolve(repoRoot), 'directory');
  const required = [path.join(root, 'offline-expectations'), path.join(root, 'p2-preparation'),
    path.join(root, 'transport', 'readback'), path.join(root, 'transport', 'caches')];
  for (const engine of ['restic', 'borg']) {
    required.push(path.join(root, 'transport', 'caches', engine));
    for (const ordinal of [1, 2]) for (const modality of ['app', 'media']) {
      required.push(path.join(root, 'transport', 'readback', engine, modality, `cut-${ordinal}-pilot`));
    }
  }
  return Object.freeze(required.map(directory => strictPath(directory, 'directory')));
}

function expectedEngineCachePaths(repoRoot) {
  const root = path.resolve(repoRoot);
  return Object.freeze({ restic: path.join(root, 'transport', 'caches', 'restic'),
    borg: path.join(root, 'transport', 'caches', 'borg') });
}

function assertEngineCachePaths({ repoRoot, cachePaths, requiredSourcePaths } = {}) {
  const expected = expectedEngineCachePaths(repoRoot);
  if (!exactKeys(cachePaths, ['borg', 'restic']) ||
      canonicalJson(cachePaths) !== canonicalJson(expected)) refuse('ENGINE_CACHE_SCOPE_MISMATCH');
  const allSources = requiredSourcePathList(requiredSourcePaths);
  const paths = Object.values(cachePaths);
  for (let index = 0; index < paths.length; index += 1) {
    if (allSources.some(source => pathsOverlap(paths[index], source)) ||
        paths.slice(index + 1).some(other => pathsOverlap(paths[index], other))) {
      refuse('ENGINE_CACHE_OVERLAPS_PROTECTED_STORAGE');
    }
  }
  return expected;
}

function assertPreparationPathsDenied(repoRoot, denyPaths) {
  const required = requiredPreparationPlaintextPaths(repoRoot);
  const canonical = denyPaths.map(item => fs.realpathSync(item));
  const missing = required.filter(directory => !canonical.some(deny => isWithin(directory, deny)));
  if (missing.length) refuse(`CONTROL_READBACK_CACHE_EXPECTATION_PATHS_NOT_DENIED:${missing.join(',')}`);
  return required;
}

function normalizedFileCursor(cursor) {
  validateFileCursor(cursor);
  return { sequence: String(cursor.sequence), digest: String(cursor.digest),
    rootIncarnations: { ...cursor.rootIncarnations } };
}

function cursorFromExecution(value, name) {
  if (typeof value !== 'string' || !value || value === 'null') refuse(`CONTROL_${name.toUpperCase()}_CURSOR_MISSING`);
  try { return JSON.parse(value); } catch (_) { refuse(`CONTROL_${name.toUpperCase()}_CURSOR_INVALID`); }
}

function exactRootIncarnations(seal, enrollment) {
  const actual = seal.root_incarnations;
  if (!exactKeys(actual, ['A', 'N', 'R', 'T']) || !enrollment.rootIncarnations ||
      ['N', 'T', 'R'].some(name => actual[name] !== enrollment.rootIncarnations[name]) ||
      actual.A !== enrollment.epoch) refuse('ROOT_INCARNATION_BINDING_MISMATCH');
}

function validateControlCutBinding({ record, candidate, enrollment, expected } = {}) {
  if (!record || !candidate || !enrollment || !expected ||
      !exactKeys(record, ['ordinal', 'cutSha256', 'headSha256', 'componentDescriptorSha256',
        'sourceAuthorityCursor', 'sourceFileCursor', 'controlFileCursor', 'seal', 'manifest', 'publication']) ||
      record.ordinal !== expected.ordinal || record.cutSha256 !== expected.cutSha256 ||
      record.headSha256 !== expected.headSha256 || candidate.ordinal !== expected.ordinal ||
      candidate.sha256 !== expected.cutSha256) refuse('CONTROL_CUT_IDENTITY_MISMATCH');
  validateSealWire(record.seal);
  validateCaptureManifest(record.manifest);
  validatePublicationWire(record.publication);
  const descriptor = candidate.new_objects.find(item => item.role === 'descriptor');
  if (!descriptor || descriptor.sha256 !== record.componentDescriptorSha256) refuse('COMPONENT_DESCRIPTOR_MISMATCH');
  const sourceDb = normalizeDbCursor(record.sourceAuthorityCursor);
  const candidateDb = normalizeDbCursor(candidate.authority.through);
  const sealDb = normalizeDbCursor(record.seal.authority);
  const publicationDb = normalizeDbCursor(record.publication.authority);
  if (canonicalJson(sourceDb) !== canonicalJson(candidateDb) || canonicalJson(sealDb) !== canonicalJson(candidateDb) ||
      canonicalJson(publicationDb) !== canonicalJson(candidateDb) ||
      sourceDb.incarnation !== enrollment.epoch || sourceDb.schemaDigest !== enrollment.schemaDigest ||
      sourceDb.specDigest !== enrollment.specDigest) refuse('DATABASE_CURSOR_BINDING_MISMATCH');
  const sourceFiles = normalizedFileCursor(record.sourceFileCursor);
  const candidateFiles = normalizedFileCursor(candidate.files.through);
  const controlFiles = normalizedFileCursor(record.controlFileCursor);
  const sealFiles = normalizedFileCursor(record.seal.files);
  const manifestFiles = normalizedFileCursor(record.manifest.files);
  const publicationFiles = normalizedFileCursor(record.publication.files);
  if (canonicalJson(sourceFiles) !== canonicalJson(candidateFiles) ||
      canonicalJson(controlFiles) !== canonicalJson(sealFiles) ||
      canonicalJson(manifestFiles) !== canonicalJson(sealFiles) ||
      canonicalJson(publicationFiles) !== canonicalJson(sealFiles)) refuse('FILE_CURSOR_BINDING_MISMATCH');
  exactRootIncarnations(record.seal, enrollment);
  if (record.seal.epoch_sha256 !== sha256Hex(String(enrollment.epoch)) ||
      record.seal.registry_version !== enrollment.registry.version ||
      record.manifest.seal_sha256 !== record.seal.sha256 ||
      record.publication.seal_sha256 !== record.seal.sha256 ||
      record.publication.descriptor_sha256 !== record.manifest.sha256 ||
      record.manifest.authority && canonicalJson(normalizeDbCursor(record.manifest.authority)) !== canonicalJson(candidateDb)) {
    refuse('CONTROL_WIRE_BINDING_MISMATCH');
  }
  return sha256Hex(canonicalJson({ ordinal: record.ordinal, cutSha256: record.cutSha256,
    headSha256: record.headSha256, componentDescriptorSha256: record.componentDescriptorSha256,
    sourceAuthorityCursor: sourceDb, sourceFileCursor: sourceFiles, controlFileCursor: controlFiles,
    sealSha256: record.seal.sha256, manifestSha256: record.manifest.sha256,
    publicationSha256: record.publication.sha256 }));
}

function createControlCutRecord({ view, exec, candidate, expected, enrollment, publication } = {}) {
  if (!exec?.genuine || !view || !publication) refuse('GENUINE_VIEW_EXECUTION_REQUIRED');
  assertControlViewUnchanged(view, exec);
  const descriptor = exec.verifiedCut?.descriptor;
  const record = Object.freeze({ ordinal: expected.ordinal, cutSha256: expected.cutSha256,
    headSha256: expected.headSha256, componentDescriptorSha256: descriptor?.sha256,
    sourceAuthorityCursor: cursorFromExecution(exec.sourceDbCursorCanonical, 'authority'),
    sourceFileCursor: cursorFromExecution(exec.sourceFileCursorCanonical, 'source-file'),
    controlFileCursor: cursorFromExecution(exec.controlFileCursorCanonical, 'control-file'),
    seal: exec.seal, manifest: exec.manifest, publication });
  const bindingSha256 = validateControlCutBinding({ record, candidate, enrollment, expected });
  assertControlViewUnchanged(view, exec);
  return Object.freeze({ record, bindingSha256 });
}

function makeBindingOnlyPublication({ seal, manifest, ordinal, parentPublication = null }) {
  const publication = {
    format: FORMAT_PUBLICATION, version: 1, ordinal: String(ordinal),
    publication_id: `pub-control-binding-${ordinal}-${seal.sha256.slice(0, 16)}`,
    parent: parentPublication ? { publication_id: parentPublication.publication_id,
      sha256: parentPublication.sha256 } : null,
    seal_sha256: seal.sha256, authority: seal.authority, files: seal.files,
    descriptor_sha256: manifest.sha256, closure_sha256: seal.dependency_index_sha256,
    coverage_sha256: sha256Hex(canonicalJson({ tables: INCLUDED_TABLES })), engine_receipts: [],
    verification_scope: { new_payload_readback: 'not_performed', required_metadata: 'complete',
      unread_ancestor_payload: 'not-scrubbed' }
  };
  publication.sha256 = sha256Hex(canonicalJson(publication));
  validatePublicationWire(publication);
  return Object.freeze(publication);
}

function captureGenuineControlBinding({ cuts, expectedCuts, candidates = null, enrollment } = {}) {
  if (!Array.isArray(cuts) || cuts.length !== 2 || !Array.isArray(expectedCuts) || expectedCuts.length !== 2) {
    refuse('CONTROL_PAIR_REQUIRED');
  }
  const assessment = runner.inspectComponentCapabilities({ cut1: cuts[0], cut2: cuts[1], simulated: false });
  if (!assessment.componentCapsGenuine || !assessment.sourceBoundVerified) refuse('GENUINE_SOURCE_BOUND_CUTS_REQUIRED');
  const execs = [assessment.exec1, assessment.exec2];
  const publications = [];
  const results = [];
  for (let index = 0; index < 2; index += 1) {
    const parentPublication = index ? publications[0] : null;
    const publication = makeBindingOnlyPublication({ seal: execs[index].seal,
      manifest: execs[index].manifest, ordinal: index + 1, parentPublication });
    publications.push(publication);
    const candidate = candidates?.[index] || execs[index].verifiedCut;
    results.push(createControlCutRecord({ view: cuts[index], exec: execs[index],
      candidate, expected: expectedCuts[index], enrollment, publication }));
  }
  assertPublicationPair(publications);
  const records = results.map(item => item.record);
  return Object.freeze({ status: 'GENUINE_SOURCE_BOUND_CONTROL_BINDING_ONLY',
    sha256: sha256Hex(canonicalJson(results.map(item => item.bindingSha256))), cuts: records });
}

function assertPublicationPair(publications) {
  if (!Array.isArray(publications) || publications.length !== 2 || publications[0].parent !== null ||
      publications[1].parent?.publication_id !== publications[0].publication_id ||
      publications[1].parent?.sha256 !== publications[0].sha256) refuse('CONTROL_PUBLICATION_ANCESTRY_MISMATCH');
  return true;
}

function incarnationKey(identity) {
  return `${identity.bootId}:${identity.pid}:${identity.startTicks}`;
}

function verifyParticipantExits({ participants, expectedParticipants, p1Identity, p2Identity, expectedCuts } = {}) {
  if (!Array.isArray(participants) || participants.length !== 3 ||
      !Array.isArray(expectedParticipants) || expectedParticipants.length !== 3 ||
      !Array.isArray(expectedCuts) || expectedCuts.length !== 2) refuse('PROCESS_EXIT_EVIDENCE_REQUIRED');
  const roles = ['P1', 'P2', 'P3'];
  const idle = participants[2]?.idleReceipt;
  const isV11 = idle?.format === 'bw-c20-v11-p3-idle-receipt';
  const currentBoot = fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();

  for (let index = 0; index < roles.length; index += 1) {
    const expected = expectedParticipants[index];
    const entry = participants[index], keys = index === 2
      ? (entry.idleCandidate !== undefined ? ['role', 'identity', 'exitCode', 'idleReceipt', 'idleCandidate'] : ['role', 'identity', 'exitCode', 'idleReceipt'])
      : ['role', 'identity', 'exitCode'];
    if (!exactKeys(expected, ['role', 'identity']) || expected.role !== roles[index] ||
        !expected.identity || !Number.isSafeInteger(expected.identity.pid) ||
        !/^[0-9a-f-]{36}$/.test(expected.identity.bootId || '') || !/^\d+$/.test(expected.identity.startTicks || '')) {
      refuse('SUPERVISOR_PARTICIPANT_EXPECTATION_INVALID');
    }
    if (!exactKeys(entry, keys) || entry.role !== roles[index] || entry.exitCode !== 0 ||
        !entry.identity || !Number.isSafeInteger(entry.identity.pid) || entry.identity.pid <= 0 ||
        !/^[0-9a-f-]{36}$/.test(entry.identity.bootId || '') || !/^\d+$/.test(entry.identity.startTicks || '') ||
        canonicalJson(entry.identity) !== canonicalJson(expected.identity)) {
      refuse('PARTICIPANT_RECEIPT_INVALID');
    }
    if (isV11) {
      if (entry.identity.bootId !== currentBoot) {
        refuse('PARTICIPANT_ALIVE_OR_UNVERIFIABLE');
      }
      let dead = false;
      try { process.kill(entry.identity.pid, 0); }
      catch (e) { if (e && e.code === 'ESRCH') dead = true; }
      if (!dead) refuse('PARTICIPANT_ALIVE_OR_UNVERIFIABLE');
    }
    if (!require('./pilot-component-authority-process').isKnownDeadOwner({ pid: entry.identity.pid,
      owner_boot_id: entry.identity.bootId, owner_start_ticks: entry.identity.startTicks })) {
      refuse('PARTICIPANT_ALIVE_OR_UNVERIFIABLE');
    }
  }
  if (new Set(participants.map(item => incarnationKey(item.identity))).size !== 3 ||
      p1Identity && canonicalJson(participants[0].identity) !== canonicalJson(p1Identity) ||
      p2Identity && canonicalJson(participants[1].identity) !== canonicalJson(p2Identity)) {
    refuse('PARTICIPANT_ROLE_OR_IDENTITY_MISMATCH');
  }
  if (!idle || idle.isIdle !== true || idle.committedC3 !== false || idle.setterCalls !== 0 ||
      canonicalJson(idle.processIdentity) !== canonicalJson(participants[2].identity)) refuse('P3_IDLE_RECEIPT_SHAPE_INVALID');
  const isV10Receipt = idle.format === 'bw-c20-v10-p3-idle-receipt';
  const v11Fields = ['format', 'version', 'isIdle', 'committedC3', 'setterCalls', 'processIdentity',
    'authorityCursor', 'fileCursor', 'c2CutSha256', 'c2HeadSha256', 'candidateOrdinal', 'candidateCutSha256',
    'currentHeadSha256', 'currentHeadCutSha256', 'weightUnitPreferenceTip'];
  const isV11Receipt = idle.format === 'bw-c20-v11-p3-idle-receipt' && exactKeys(idle, v11Fields) && idle.version === 1;
  if (!isV10Receipt && !isV11Receipt) refuse('P3_IDLE_RECEIPT_FORMAT_INVALID');
  if (idle.c2CutSha256 !== expectedCuts[1].cutSha256 || idle.c2HeadSha256 !== expectedCuts[1].headSha256 ||
      idle.candidateOrdinal !== '3' || !/^[0-9a-f]{64}$/.test(idle.candidateCutSha256 || '') ||
      idle.currentHeadSha256 !== expectedCuts[1].headSha256 || idle.currentHeadCutSha256 !== expectedCuts[1].cutSha256) {
    refuse('P3_IDLE_C2_IDENTITY_MISMATCH');
  }
  if (isV11Receipt) {
    try {
      require('./pilot-care-preference-records').validateWeightCurrent(
        idle.weightUnitPreferenceTip, idle.weightUnitPreferenceTip?.scopeKey);
    } catch (_) { refuse('P3_IDLE_WEIGHT_TIP_SHAPE_INVALID'); }
  }
  try {
    normalizeDbCursor(idle.authorityCursor);
    normalizedFileCursor(idle.fileCursor);
  } catch (_) { refuse('P3_IDLE_CURSOR_SHAPE_INVALID'); }
  return Object.freeze({
    participants: Object.freeze(participants.map(item => Object.freeze({ ...item }))),
    idleReceipt: idle,
    idleCandidate: participants[2].idleCandidate || null
  });
}

function verifyP3IdleReceiptAgainstProof(participants, proof) {
  const idle = participants?.idleReceipt, signedHead = proof?.signedHead?.payload;
  if (!idle || !signedHead || idle.currentHeadSha256 !== proof.currentHead.headSha256 ||
      idle.currentHeadCutSha256 !== proof.currentHead.cutSha256 ||
      canonicalJson(idle.authorityCursor) !== canonicalJson(signedHead.authorityThrough) ||
      canonicalJson(idle.fileCursor) !== canonicalJson(signedHead.filesThrough) ||
      canonicalJson(idle.preferenceTip) !== canonicalJson(proof.protectedTips.preferenceTip) ||
      idle.continuityCustodyDigest !== signedHead.continuityCustodyDigest) refuse('P3_IDLE_PROOF_MISMATCH');
  return true;
}

module.exports = { deriveRequiredSourcePaths, requiredSourcePathsDigest, validateRequiredSourcePaths, requiredSourcePathList,
  assertMandatoryPathsDenied, assertPlaintextReferencesDenied, assertStorageDisjoint,
  requiredPreparationPlaintextPaths, assertPreparationPathsDenied, expectedEngineCachePaths, assertEngineCachePaths,
  createControlCutRecord, captureGenuineControlBinding, makeBindingOnlyPublication,
  validateControlCutBinding, assertPublicationPair, verifyParticipantExits, verifyP3IdleReceiptAgainstProof };
