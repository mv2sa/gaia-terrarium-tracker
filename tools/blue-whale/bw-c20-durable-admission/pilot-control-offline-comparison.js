'use strict';

const fs = require('fs');
const path = require('path');
const { INCLUDED_TABLES } = require('../../../lib/sensor-authority-dla/source-spec');
const { canonicalJson, sha256Hex } = require('./contracts');
const { assessControlViewBinding, captureControlViewExecution, assertControlViewUnchanged } = require('./pilot-control-binding');
const { createTransportManager, isVerifiedTransportReadbacks } = require('./transport');
const { createPilotControlMeter } = require('./pilot-control-meter');
const runner = require('./pilot-control-runner');
const comparisonBinding = require('./pilot-control-comparison-binding');
const { getSourceOracleOrigin, assertRegisteredMaterializedSourceOracle } = require('./oracle');
const recordFiles = require('./pilot-control-comparison-record');
const { getRegisteredRawSourceEvidence, compareIndependentExpectations } = require('./oracle-restoration-compare');
const { readPinnedComponentComparisonProof } = require('./pilot-component-comparison-proof');
const {
  runChildReconstruction, runV11QualifiedChildReconstruction,
  assertReconstructionOriginMatches, isBwrapAvailable
} = require('./restore-child');
const { DOMAIN_ENROLLMENT, computeAttestationSha256 } = require('./pilot-component-authority-crypto');
const { privateDirectory } = require('./pilot-file-security');

function refusal(reason) {
  throw Object.assign(new Error(`Authenticated offline comparison refused: ${reason}`), {
    code: 'OFFLINE_COMPARISON_REFUSED', reason
  });
}

function validateEngineOptIn(toolsDir) {
  const declared = process.env.BW_C20_TEST_ENGINE_DIR;
  if (declared === undefined || !declared || !path.isAbsolute(declared) || path.resolve(declared) !== declared ||
      !toolsDir || path.resolve(toolsDir) !== declared) refusal('NATIVE_ENGINE_OPT_IN_REQUIRED');
  try { if (fs.realpathSync(declared) !== declared) refusal('NATIVE_ENGINE_PATH_NOT_CANONICAL'); }
  catch (error) {
    if (error.code === 'OFFLINE_COMPARISON_REFUSED') throw error;
    refusal('NATIVE_ENGINE_PATH_INVALID');
  }
  return declared;
}

function safeIdentity(identity) {
  return Boolean(identity && Number.isSafeInteger(identity.pid) && identity.pid > 0 &&
    /^[0-9a-f-]{36}$/.test(identity.bootId || '') && /^\d+$/.test(identity.startTicks || ''));
}

function isPathDenied(file, denies) {
  const target = path.resolve(file);
  return denies.some(deny => {
    const parent = path.resolve(deny);
    const relative = path.relative(parent, target);
    return relative === '' || !relative.startsWith('..') && !path.isAbsolute(relative);
  });
}

function captureRegisteredControlExpectations({ view, outputRoot, ordinal } = {}) {
  const assessed = assessControlViewBinding(view);
  if (!assessed.genuine) refusal('RAW_EXPECTATION_REQUIRES_GENUINE_REGISTERED_VIEW');
  const exec = captureControlViewExecution(view, assessed);
  assertControlViewUnchanged(view, exec);
  const oracle = exec.oracleSnapshot;
  const origin = getSourceOracleOrigin(oracle);
  if (!oracle?.isMaterialized || !origin || origin.sealCanonical !== exec.sealCanonical ||
      origin.dbPath !== exec.proof.enrolledSource.dbPath ||
      canonicalJson(origin.roots) !== canonicalJson(exec.proof.enrolledSource.roots) ||
      origin.journalRoot !== exec.proof.enrolledSource.journalRoot) {
    refusal('RAW_EXPECTATION_ORACLE_BINDING_MISMATCH');
  }
  assertRegisteredMaterializedSourceOracle(oracle);
  const rawEvidence = getRegisteredRawSourceEvidence(oracle);
  const tableRoot = path.join(outputRoot, 'offline-expectations', `cut-${ordinal}`);
  let byteCount = 0;
  const tables = INCLUDED_TABLES.map(name => {
    const item = oracle.dbState[name];
    if (!item || !Buffer.isBuffer(item.bytes) || item.bytes.length !== item.size) refusal('RAW_TABLE_EXPECTATION_MISSING');
    byteCount += item.bytes.length;
    if (byteCount > 512 * 1024 * 1024) refusal('RAW_EXPECTATION_QUOTA');
    const ref = recordFiles.writeControlArtifactRef(tableRoot, `tables/${name}.jsonl`, item.bytes);
    if (ref.sha256 !== item.sha256 || ref.size !== item.size) refusal('RAW_TABLE_EXPECTATION_CHANGED');
    return { name, rowCount: item.rowCount, size: item.size, sha256: item.sha256, tableRoot: item.tableRoot, ref };
  });
  const files = Object.entries(oracle.filesState).sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => {
    const raw = rawEvidence[key];
    if (!raw || !Buffer.isBuffer(item.bytes) || item.bytes.length !== item.size) refusal('RAW_FILE_EXPECTATION_MISSING');
    byteCount += item.bytes.length;
    if (byteCount > 512 * 1024 * 1024) refusal('RAW_EXPECTATION_QUOTA');
    const ref = recordFiles.writeControlArtifactRef(tableRoot, `files/${item.root}/${item.relPath}`, item.bytes);
    if (ref.sha256 !== item.sha256 || ref.size !== item.size) refusal('RAW_FILE_EXPECTATION_CHANGED');
    return { root: item.root, path: item.relPath, size: item.size, sha256: item.sha256,
      mtimeMs: item.mtimeMs, sourceSize: raw.size, sourceSha256: raw.sha256, ref };
  });
  assertControlViewUnchanged(view, exec);
  return Object.freeze({ tables: Object.freeze(tables), files: Object.freeze(files) });
}

function captureEngineRecord(engine, context) {
  if (!context?.binPath || !context.appRepo || !context.mediaRepo) refusal('ENGINE_CONTEXT_INCOMPLETE');
  privateDirectory(context.keysDir);
  const recoveryRefs = {
    appKeyHolder: recordFiles.captureControlArtifactRef(context.appKeyHolder),
    mediaKeyHolder: recordFiles.captureControlArtifactRef(context.mediaKeyHolder)
  };
  if (engine === 'borg') {
    recoveryRefs.appExportKeyHolder = recordFiles.captureOwnedBorgExportKeyRef(
      context.appExportKeyHolder, context.keysDir);
    recoveryRefs.mediaExportKeyHolder = recordFiles.captureOwnedBorgExportKeyRef(
      context.mediaExportKeyHolder, context.keysDir);
  }
  return { engine, binPath: path.resolve(context.binPath), appRepo: path.resolve(context.appRepo),
    mediaRepo: path.resolve(context.mediaRepo), keyRoot: path.resolve(context.keysDir),
    cacheDir: path.resolve(context.cacheDir), recoveryRefs };
}

async function preparePilotControlArchivePair({ cuts, expectedCuts, component, p1ProcessIdentity,
  outputRoot, toolsDir, denyPaths, controlRoot, stagingRoot, rawExpectations,
  enrollment, candidates, trustedPin, expectedDirectories, requiredSourcePaths } = {}) {
  validateEngineOptIn(toolsDir);
  if (!isBwrapAvailable()) refusal('BWRAP_REQUIRED');
  if (!Array.isArray(cuts) || cuts.length !== 2 || !Array.isArray(expectedCuts) || expectedCuts.length !== 2 ||
      !component || !safeIdentity(p1ProcessIdentity) || !Array.isArray(candidates) || candidates.length !== 2 ||
      !Array.isArray(rawExpectations) || rawExpectations.length !== 2) {
    refusal('P2_PREPARATION_INPUT_INVALID');
  }
  const v11WeightPreference = enrollment?.contractVersion === 11 &&
    require('./pilot-weight-preference-contract').isWeightPreferenceEnrollment(enrollment);
  const derivedRequiredPaths = v11WeightPreference
    ? deriveRequiredV11SourcePaths({ enrollment, trustedPin, expectedDirectories })
    : comparisonBinding.deriveRequiredSourcePaths({ enrollment, trustedPin, expectedDirectories });
  comparisonBinding.validateRequiredSourcePaths({ recorded: requiredSourcePaths, expected: derivedRequiredPaths,
    commitment: comparisonBinding.requiredSourcePathsDigest(derivedRequiredPaths) });
  if (path.resolve(controlRoot) !== derivedRequiredPaths.controlRoot ||
      path.resolve(stagingRoot) !== derivedRequiredPaths.stagingRoot) refusal('P2_CONTROL_SCOPE_MISMATCH');
  if (typeof outputRoot !== 'string' || !outputRoot) refusal('P2_PREPARATION_ROOT_REQUIRED');
  const root = privateDirectory(path.resolve(outputRoot), true);
  comparisonBinding.assertStorageDisjoint([root], comparisonBinding.requiredSourcePathList(derivedRequiredPaths));
  const expectedCaches = comparisonBinding.assertEngineCachePaths({ repoRoot: root,
    cachePaths: comparisonBinding.expectedEngineCachePaths(root), requiredSourcePaths: derivedRequiredPaths });
  for (const cacheDir of Object.values(expectedCaches)) fs.mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
  runner.validateRunnerTools(toolsDir, false);
  const checkedDenyPaths = runner.validateDenyPaths([
    ...comparisonBinding.requiredSourcePathList(derivedRequiredPaths), ...(denyPaths || [])
  ]);
  const assessment = runner.inspectComponentCapabilities({ cut1: cuts[0], cut2: cuts[1], simulated: false });
  if (!assessment.componentCapsGenuine || !assessment.sourceBoundVerified) refusal('GENUINE_SOURCE_BOUND_CUTS_REQUIRED');
  const views = cuts;
  const execs = [assessment.exec1, assessment.exec2];
  for (let index = 0; index < 2; index += 1) {
    assertControlViewUnchanged(views[index], execs[index]);
    if (!execs[index].oracleSnapshot?.isMaterialized) refusal('REGISTERED_RAW_ORACLE_NOT_MATERIALIZED');
    if (execs[index].verifiedCut?.sha256 !== expectedCuts[index].cutSha256) refusal('EXPECTED_COMPONENT_CUT_MISMATCH');
  }
  const scratchDir = path.join(root, 'transport');
  const originalUmask = process.umask(0o077);
  let transport;
  try { transport = await createTransportManager({ toolsDir, scratchDir, engines: ['restic', 'borg'], simulated: false }); }
  finally { process.umask(originalUmask); }
  const activeMeter = createPilotControlMeter();
  const ingested1 = await runner.ingestControlCut({ view: views[0], exec: execs[0], ordinal: 1, transport,
    parentPubRecord: null, activeMeter, accounting: null });
  const ingested2 = await runner.ingestControlCut({ view: views[1], exec: execs[1], ordinal: 2, transport,
    parentPubRecord: ingested1.pubRecord, activeMeter, accounting: null });
  const captureFor = exec => Object.freeze({ ...exec.capture, seal: exec.seal });
  if (!isVerifiedTransportReadbacks(ingested1.readbacks, captureFor(execs[0])) ||
      !isVerifiedTransportReadbacks(ingested2.readbacks, captureFor(execs[1]))) refusal('NATIVE_TRANSPORT_READBACK_UNVERIFIED');
  const publications = [ingested1.pubRecord, ingested2.pubRecord];
  const cutRecords = views.map((view, index) => ({
    ...comparisonBinding.createControlCutRecord({ view, exec: execs[index], candidate: candidates[index],
      expected: expectedCuts[index], enrollment, publication: publications[index] }).record,
    expectations: rawExpectations[index]
  }));
  const engineRecords = ['restic', 'borg'].map(engine => captureEngineRecord(engine, transport.engineContexts[engine]));
  comparisonBinding.assertEngineCachePaths({ repoRoot: root,
    cachePaths: Object.fromEntries(engineRecords.map(engine => [engine.engine, engine.cacheDir])),
    requiredSourcePaths: derivedRequiredPaths });
  const prepPath = path.join(root, 'p2-preparation', 'preparation.json');
  privateDirectory(path.dirname(prepPath), true);
  const allPlaintext = new Set([...checkedDenyPaths,
    controlRoot && path.resolve(controlRoot), stagingRoot && path.resolve(stagingRoot),
    ...comparisonBinding.requiredPreparationPlaintextPaths(root),
    ...execs.flatMap(exec => [exec.appViewDir, exec.mediaViewDir]),
    ...Object.values(transport.engineContexts).map(context => context.cacheDir),
    ...cutRecords.flatMap(cut => cut.expectations.files.flatMap(file => [file.ref.path, path.dirname(file.ref.path)])),
    ...cutRecords.flatMap(cut => cut.expectations.tables.flatMap(table =>
      [table.ref.path, path.dirname(table.ref.path)])),
    ...[ingested1, ingested2].flatMap(item => Object.values(item.readbacks.readbacks).flatMap(readback =>
      [readback.appReadbackDir, readback.mediaReadbackDir]))
  ].filter(Boolean));
  const validatedPlaintextPaths = runner.validateDenyPaths([...allPlaintext]);
  const ciphertextPaths = engineRecords.flatMap(engine => [engine.appRepo, engine.mediaRepo, engine.keyRoot]);
  comparisonBinding.assertStorageDisjoint(ciphertextPaths, validatedPlaintextPaths);
  allPlaintext.add(prepPath);
  const authorityId = component.authorityId;
  const record = {
    format: 'bw-c20-v10-offline-comparison-preparation', version: 1, simulated: false,
    producerIdentity: require('./pilot-component-authority-process').currentProcessIdentity(),
    phase1Identity: { ...p1ProcessIdentity },
    component: { ...component }, expectedCuts: expectedCuts.map(cut => ({ ...cut })), cuts: cutRecords,
    requiredSourcePaths: derivedRequiredPaths,
    scopeCommitmentSha256: comparisonBinding.requiredSourcePathsDigest(derivedRequiredPaths),
    engines: engineRecords, plaintextPaths: [...allPlaintext].map(item => path.resolve(item)).sort()
  };
  if (!authorityId || cutRecords.some(cut => !cut.publication.engine_receipts?.length)) refusal('P2_PREPARATION_RECEIPTS_MISSING');
  const recordRef = recordFiles.writePreparationRecord(root, record);
  return Object.freeze({ status: 'PREPARED_NOT_COMPARED', recordRef });
}

function engineDetails(record, engine, receipt) {
  const meta = record.engines.find(item => item.engine === engine);
  if (!meta || !receipt || receipt.receipt_status !== 'VERIFIED_NATIVE' || receipt.simulated === true) {
    refusal('VERIFIED_NATIVE_ENGINE_RECEIPT_REQUIRED');
  }
  return { engineName: engine, binPath: meta.binPath, appRepo: meta.appRepo, mediaRepo: meta.mediaRepo,
    appNativeId: receipt.app?.native_id, appSnapshotTag: receipt.app?.snapshot_tag,
    mediaNativeId: receipt.media?.native_id, mediaSnapshotTag: receipt.media?.snapshot_tag,
    appKeyHolder: meta.recoveryRefs.appKeyHolder.path, mediaKeyHolder: meta.recoveryRefs.mediaKeyHolder.path,
    appExportKeyHolder: meta.recoveryRefs.appExportKeyHolder?.path,
    mediaExportKeyHolder: meta.recoveryRefs.mediaExportKeyHolder?.path };
}

function expectationsSha256(expectations) {
  return sha256Hex(canonicalJson({
    tables: expectations.tables.map(item => ({ name: item.name, rowCount: item.rowCount,
      size: item.size, sha256: item.sha256, tableRoot: item.tableRoot })),
    files: expectations.files.map(item => ({ root: item.root, path: item.path, size: item.size,
      sha256: item.sha256, mtimeMs: item.mtimeMs, sourceSize: item.sourceSize, sourceSha256: item.sourceSha256 }))
  }));
}

function exactKeys(value, keys) {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).sort().join('\0') === [...keys].sort().join('\0'));
}

function strictOwnedPath(value, type) {
  if (typeof value !== 'string' || !path.isAbsolute(value) || path.resolve(value) !== value) {
    refusal('V11_SOURCE_PATH_NOT_CANONICAL');
  }
  let stat;
  try { stat = fs.lstatSync(value, { bigint: true }); }
  catch (_) { refusal('V11_MANDATORY_SOURCE_PATH_MISSING'); }
  if (stat.isSymbolicLink() || fs.realpathSync(value) !== value ||
      (type === 'directory' ? !stat.isDirectory() : !stat.isFile()) || stat.uid !== BigInt(process.getuid())) {
    refusal('V11_MANDATORY_SOURCE_PATH_UNSAFE');
  }
  return value;
}

function overlaps(left, right) {
  const a = path.resolve(left), b = path.resolve(right);
  const rel = path.relative(a, b), reverse = path.relative(b, a);
  return rel === '' || !rel.startsWith('..') && !path.isAbsolute(rel) ||
    reverse === '' || !reverse.startsWith('..') && !path.isAbsolute(reverse);
}

function deriveRequiredV11SourcePaths({ enrollment, trustedPin, expectedDirectories } = {}) {
  if (!enrollment || enrollment.contractVersion !== 11 ||
      !require('./pilot-weight-preference-contract').isWeightPreferenceEnrollment(enrollment) ||
      trustedPin?.format !== 'bw-c20-authority-pin-v1' || !exactKeys(enrollment.roots, ['N', 'R', 'T']) ||
      !exactKeys(expectedDirectories, ['controlRoot', 'stagingRoot', 'sourceCacheRoot', 'sourceCacheSentinel'])) {
    refusal('V11_TRUSTED_SCOPE_INPUT_INVALID');
  }
  const roots = Object.fromEntries(['N', 'T', 'R'].map(root =>
    [root, strictOwnedPath(enrollment.roots[root], 'directory')]));
  const sourcePaths = Object.freeze({
    authorityRoot: strictOwnedPath(trustedPin.authorityRoot, 'directory'),
    dbPath: strictOwnedPath(enrollment.dbPath, 'file'),
    roots: Object.freeze(roots),
    journalRoot: strictOwnedPath(enrollment.journalRoot, 'directory'),
    controlRoot: strictOwnedPath(expectedDirectories.controlRoot, 'directory'),
    stagingRoot: strictOwnedPath(expectedDirectories.stagingRoot, 'directory'),
    sourceCacheRoot: strictOwnedPath(expectedDirectories.sourceCacheRoot, 'directory'),
    sourceCacheSentinel: strictOwnedPath(expectedDirectories.sourceCacheSentinel, 'file')
  });
  if (!sourcePaths.sourceCacheSentinel.startsWith(`${sourcePaths.sourceCacheRoot}${path.sep}`)) {
    refusal('V11_SOURCE_CACHE_SENTINEL_SCOPE_INVALID');
  }
  const disjoint = [sourcePaths.dbPath, ...Object.values(sourcePaths.roots), sourcePaths.journalRoot,
    sourcePaths.authorityRoot, sourcePaths.controlRoot, sourcePaths.stagingRoot, sourcePaths.sourceCacheRoot];
  for (let index = 0; index < disjoint.length; index += 1) {
    if (disjoint.slice(index + 1).some(other => overlaps(disjoint[index], other))) {
      refusal('V11_REQUIRED_SOURCE_PATHS_OVERLAP');
    }
  }
  const sentinel = fs.lstatSync(sourcePaths.sourceCacheSentinel, { bigint: true });
  if ((sentinel.mode & 0o777n) !== 0o600n || sentinel.nlink !== 1n) refusal('V11_SOURCE_CACHE_SENTINEL_UNSAFE');
  return sourcePaths;
}

function verifyV11IdleReceiptAgainstProof(participants, proof, { stagingRoot = null } = {}) {
  const idle = participants?.idleReceipt, signedHead = proof?.signedHead?.payload;
  const fields = ['format', 'version', 'isIdle', 'committedC3', 'setterCalls', 'processIdentity',
    'authorityCursor', 'fileCursor', 'c2CutSha256', 'c2HeadSha256', 'candidateOrdinal', 'candidateCutSha256',
    'currentHeadSha256', 'currentHeadCutSha256', 'weightUnitPreferenceTip'];
  if (!idle || Object.keys(idle).sort().join('\0') !== [...fields].sort().join('\0') ||
      idle.format !== 'bw-c20-v11-p3-idle-receipt' || idle.version !== 1 ||
      !signedHead || idle.currentHeadSha256 !== proof.currentHead.headSha256 ||
      idle.currentHeadCutSha256 !== proof.currentHead.cutSha256 ||
      canonicalJson(idle.authorityCursor) !== canonicalJson(signedHead.authorityThrough) ||
      canonicalJson(idle.fileCursor) !== canonicalJson(signedHead.filesThrough) ||
      canonicalJson(idle.weightUnitPreferenceTip) !== canonicalJson(proof.protectedTips.weightPreferenceTip) ||
      canonicalJson(idle.weightUnitPreferenceTip) !== canonicalJson(signedHead.weightUnitPreferenceTip)) {
    refusal('V11_P3_IDLE_PROOF_MISMATCH');
  }
  require('./pilot-component-comparison-proof').assertAuthenticatedWeightPreferenceComparisonProof(proof);
  require('./pilot-care-preference-records').validateWeightCurrent(
    idle.weightUnitPreferenceTip, proof.protectedTips.weightPreferenceTip.scopeKey);

  const candidate = participants?.idleCandidate;
  if (!candidate || typeof candidate !== 'object') refusal('V11_P3_IDLE_PROOF_MISMATCH');

  try {
    require('./pilot-component-cut').validateCandidateShape(candidate);
  } catch (_) {
    refusal('V11_P3_IDLE_PROOF_MISMATCH');
  }

  const c2Candidate = proof.candidateChain?.[1];
  if (!c2Candidate) refusal('V11_P3_IDLE_PROOF_MISMATCH');
  const c2Desc = c2Candidate.new_objects?.find(o => o.role === 'descriptor');
  if (!c2Desc) refusal('V11_P3_IDLE_PROOF_MISMATCH');

  const expectedParentReceipt = sha256Hex(`receipt:${c2Candidate.sha256}:${c2Desc.sha256}:${c2Candidate.ordinal}`);

  if (candidate.ordinal !== '3' || candidate.sha256 !== idle.candidateCutSha256 ||
      candidate.authority?.fragment !== null || candidate.files?.fragment !== null ||
      canonicalJson(candidate.authority?.after) !== canonicalJson(signedHead.authorityThrough) ||
      canonicalJson(candidate.authority?.through) !== canonicalJson(signedHead.authorityThrough) ||
      canonicalJson(candidate.files?.after) !== canonicalJson(signedHead.filesThrough) ||
      canonicalJson(candidate.files?.through) !== canonicalJson(signedHead.filesThrough) ||
      candidate.scope_sha256 !== c2Candidate.scope_sha256 ||
      candidate.basis_sha256 !== c2Candidate.basis_sha256 ||
      canonicalJson(candidate.seed) !== canonicalJson(c2Candidate.seed) ||
      candidate.parent?.cut_sha256 !== c2Candidate.sha256 ||
      canonicalJson(candidate.parent?.descriptor) !== canonicalJson(c2Desc) ||
      candidate.parent?.verification_receipt_sha256 !== expectedParentReceipt ||
      !Array.isArray(candidate.new_objects) || candidate.new_objects.length !== 1 ||
      candidate.new_objects[0].role !== 'descriptor' ||
      candidate.new_objects[0].rel_path !== 'descriptors/descriptor-3.json') {
    refusal('V11_P3_IDLE_PROOF_MISMATCH');
  }

  const descRef = candidate.new_objects[0];
  try {
    require('./pilot-component-cut').validateObjectRef(descRef);
  } catch (_) {
    refusal('V11_P3_IDLE_PROOF_MISMATCH');
  }

  if (!stagingRoot) refusal('V11_P3_IDLE_PROOF_MISMATCH');
  const descRel = 'descriptors/descriptor-3.json';
  const descPath = path.join(path.resolve(stagingRoot), 'cut-3', descRel);
  try {
    require('./pilot-file-security').assertStrictAncestors(descPath);
    privateDirectory(path.dirname(descPath));
    const st = fs.lstatSync(descPath, { bigint: true });
    if (!st.isFile() || st.isSymbolicLink() || st.uid !== BigInt(process.getuid()) ||
        (st.mode & 0o777n) !== 0o600n || st.nlink !== 1n || st.size > 10 * 1024 * 1024) {
      refusal('V11_P3_IDLE_PROOF_MISMATCH');
    }
    const fd = fs.openSync(descPath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    let descBytes;
    try {
      const stFd = fs.fstatSync(fd, { bigint: true });
      if (stFd.dev !== st.dev || stFd.ino !== st.ino || stFd.size !== st.size) refusal('V11_P3_IDLE_PROOF_MISMATCH');
      descBytes = Buffer.alloc(Number(st.size));
      let readBytes = 0;
      while (readBytes < descBytes.length) {
        const n = fs.readSync(fd, descBytes, readBytes, descBytes.length - readBytes, readBytes);
        if (n <= 0) refusal('V11_P3_IDLE_PROOF_MISMATCH');
        readBytes += n;
      }
      const stAfter = fs.fstatSync(fd, { bigint: true });
      if (stAfter.size !== st.size) refusal('V11_P3_IDLE_PROOF_MISMATCH');
    } finally { fs.closeSync(fd); }

    const descSha = sha256Hex(descBytes);
    if (descSha !== descRef.sha256 || descBytes.length !== descRef.size) refusal('V11_P3_IDLE_PROOF_MISMATCH');

    const descObj = require('./core-artifacts').parseStrict(descBytes);
    const expectedDescFields = [
      'format', 'version', 'ordinal', 'isIdle', 'authorityRangeCount', 'fileRangeCount',
      'authorityAfter', 'authorityThrough', 'filesAfter', 'filesThrough', 'timestampMs',
      'scope_sha256', 'basis_sha256', 'seed_sha256', 'parent_cut_sha256', 'parent_descriptor_sha256',
      'authorityFragment_sha256', 'fileFragment_sha256'
    ];
    if (Object.keys(descObj).sort().join('\0') !== [...expectedDescFields].sort().join('\0') ||
        descObj.format !== 'bw-c20-component-descriptor' || descObj.version !== 1 ||
        descObj.ordinal !== '3' || descObj.isIdle !== true ||
        descObj.authorityRangeCount !== 0 || descObj.fileRangeCount !== 0 ||
        canonicalJson(descObj.authorityAfter) !== canonicalJson(signedHead.authorityThrough) ||
        canonicalJson(descObj.authorityThrough) !== canonicalJson(signedHead.authorityThrough) ||
        canonicalJson(descObj.filesAfter) !== canonicalJson(signedHead.filesThrough) ||
        canonicalJson(descObj.filesThrough) !== canonicalJson(signedHead.filesThrough) ||
        descObj.scope_sha256 !== c2Candidate.scope_sha256 ||
        descObj.basis_sha256 !== c2Candidate.basis_sha256 ||
        descObj.seed_sha256 !== c2Candidate.seed.sha256 ||
        descObj.parent_cut_sha256 !== c2Candidate.sha256 ||
        descObj.parent_descriptor_sha256 !== c2Desc.sha256 ||
        descObj.authorityFragment_sha256 !== null ||
        descObj.fileFragment_sha256 !== null) {
      refusal('V11_P3_IDLE_PROOF_MISMATCH');
    }
  } catch (error) {
    if (error.code === 'OFFLINE_COMPARISON_REFUSED') throw error;
    refusal('V11_P3_IDLE_PROOF_MISMATCH');
  }

  return true;
}

async function runPreparedPilotControlComparison({ recordRef, trustedPin, expectedTerrariumId,
  expectedCuts, participantExits, expectedParticipantIdentities, expectedDirectories, toolsDir, outputRoot } = {}) {
  if (!Array.isArray(expectedCuts) || expectedCuts.length !== 2 ||
      expectedCuts.some((cut, index) => !cut || cut.ordinal !== String(index + 1) ||
        !/^[0-9a-f]{64}$/.test(cut.cutSha256 || '') || !/^[0-9a-f]{64}$/.test(cut.headSha256 || ''))) {
    refusal('EXPECTED_CUT_SET_INVALID');
  }
  const participants = comparisonBinding.verifyParticipantExits({ participants: participantExits,
    expectedParticipants: expectedParticipantIdentities, expectedCuts });
  const record = recordFiles.readPreparationRecordMetadata(recordRef);
  if (canonicalJson(expectedCuts) !== canonicalJson(record.expectedCuts) ||
      canonicalJson(record.phase1Identity) !== canonicalJson(expectedParticipantIdentities[0].identity) ||
      canonicalJson(record.producerIdentity) !== canonicalJson(expectedParticipantIdentities[1].identity)) {
    refusal('EXPECTED_CUT_OR_PARTICIPANT_SET_MISMATCH');
  }
  if (path.basename(recordRef.path) !== 'preparation.json' ||
      path.basename(path.dirname(recordRef.path)) !== 'p2-preparation') refusal('PREPARATION_RECORD_LOCATION_INVALID');
  const repoRoot = path.dirname(path.dirname(recordRef.path));
  const proof = readPinnedComponentComparisonProof({ authorityRoot: trustedPin.authorityRoot, trustedPin,
    expectedTerrariumId, expectedHeadSha256: expectedCuts[1].headSha256, expectedCuts });
  const isV11 = proof.enrollment.contractVersion === 11 &&
    require('./pilot-weight-preference-contract').isWeightPreferenceEnrollment(proof.enrollment);
  const isV10 = require('./pilot-care-continuity-contract').isCareContinuityEnrollment(proof.enrollment);
  if (!isV11 && !isV10) refusal('SIGNED_COMPARISON_CONTRACT_UNSUPPORTED');

  const currentBoot = fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
  if (isV11) {
    for (const p of participants.participants) {
      if (p.identity.bootId !== currentBoot) refusal('PARTICIPANT_ALIVE_OR_UNVERIFIABLE');
      let dead = false;
      try { process.kill(p.identity.pid, 0); }
      catch (e) { if (e && e.code === 'ESRCH') dead = true; }
      if (!dead) refusal('PARTICIPANT_ALIVE_OR_UNVERIFIABLE');
    }
  }
  const requiredSourcePaths = isV11
    ? deriveRequiredV11SourcePaths({ enrollment: proof.enrollment, trustedPin, expectedDirectories })
    : comparisonBinding.deriveRequiredSourcePaths({ enrollment: proof.enrollment, trustedPin, expectedDirectories });
  comparisonBinding.validateRequiredSourcePaths({ recorded: record.requiredSourcePaths, expected: requiredSourcePaths,
    commitment: record.scopeCommitmentSha256 });
  comparisonBinding.assertPreparationPathsDenied(repoRoot, record.plaintextPaths);
  const denyPaths = comparisonBinding.assertMandatoryPathsDenied(requiredSourcePaths, record.plaintextPaths);
  comparisonBinding.assertEngineCachePaths({ repoRoot,
    cachePaths: Object.fromEntries(record.engines.map(engine => [engine.engine, engine.cacheDir])),
    requiredSourcePaths });
  if (isV11) verifyV11IdleReceiptAgainstProof(participants, proof, { stagingRoot: expectedDirectories?.stagingRoot });
  else comparisonBinding.verifyP3IdleReceiptAgainstProof(participants, proof);
  if (record.component.authorityId !== proof.authorityId || record.component.keyId !== trustedPin.keyId ||
      record.component.terrariumId !== proof.terrariumId ||
      record.component.epoch !== proof.enrollment.epoch || record.component.seedSha256 !== proof.enrollment.seed.sha256 ||
      record.component.enrollmentSha256 !== computeAttestationSha256(DOMAIN_ENROLLMENT, proof.enrollment)) {
    refusal('PREPARED_COMPONENT_PROOF_MISMATCH');
  }
  if (proof.candidateChain.length < 2 || proof.candidateChain[0].sha256 !== expectedCuts[0].cutSha256 ||
      proof.candidateChain[1].sha256 !== expectedCuts[1].cutSha256) refusal('SIGNED_C1_C2_CHAIN_MISMATCH');
  const [c1Publication, c2Publication] = record.cuts.map(cut => cut.publication);
  comparisonBinding.assertPublicationPair([c1Publication, c2Publication]);
  record.cuts.forEach((cut, index) => {
    const { expectations: _expectations, ...bindingRecord } = cut;
    comparisonBinding.validateControlCutBinding({ record: bindingRecord,
      candidate: proof.candidateChain[index], enrollment: proof.enrollment, expected: expectedCuts[index] });
  });
  const expectationRefs = record.cuts.flatMap(cut => [
    ...cut.expectations.tables.map(table => table.ref.path),
    ...cut.expectations.files.map(file => file.ref.path)
  ]);
  comparisonBinding.assertPlaintextReferencesDenied({ recordPath: recordRef.path,
    expectationRefs, denyPaths: record.plaintextPaths });
  const storagePaths = record.engines.flatMap(engine => [engine.appRepo, engine.mediaRepo, engine.keyRoot]);
  comparisonBinding.assertStorageDisjoint(storagePaths, record.plaintextPaths);
  for (const engine of record.engines) {
    privateDirectory(engine.keyRoot);
    const expectedBinary = path.join(path.resolve(toolsDir), engine.engine);
    if (path.resolve(engine.binPath) !== expectedBinary || !engine.appRepo.startsWith(`${repoRoot}${path.sep}`) ||
        !engine.mediaRepo.startsWith(`${repoRoot}${path.sep}`) ||
        path.resolve(engine.cacheDir) !== path.join(repoRoot, 'transport', 'caches', engine.engine) ||
        !isPathDenied(engine.cacheDir, record.plaintextPaths) ||
        engine.keyRoot !== path.join(repoRoot, 'transport', 'keys', engine.engine) ||
        Object.values(engine.recoveryRefs).some(ref => !ref.path.startsWith(`${engine.keyRoot}${path.sep}`))) {
      refusal('ENGINE_PREPARATION_SCOPE_MISMATCH');
    }
  }

  recordFiles.validateRecordArtifacts(record);

  validateEngineOptIn(toolsDir);
  runner.validateRunnerTools(toolsDir, false);

  const output = path.resolve(outputRoot || path.join(repoRoot, 'post-p3-comparison'));
  const results = {};
  for (const engine of record.engines) {
    const engineResult = {};
    for (const index of [0, 1, 0]) {
      const cut = record.cuts[index], receipt = cut.publication.engine_receipts.find(item => item.engine === engine.engine);
      const targetDir = path.join(output, `${engine.engine}-cut-${cut.ordinal}-${Object.keys(engineResult).length}`);
      const reconstructionOptions = { publicationRecord: cut.publication, freshTarget: targetDir,
        engineDetails: engineDetails(record, engine.engine, receipt), restoredAppArtifacts: null,
        restoredMediaArtifacts: null, denyPaths, simulated: false };
      const recon = isV11
        ? await runV11QualifiedChildReconstruction({ ...reconstructionOptions, comparisonProof: proof,
          controlCutRecord: (({ expectations: _expectations, ...bindingRecord }) => bindingRecord)(cut),
          expectedCut: expectedCuts[index] })
        : await runChildReconstruction(reconstructionOptions);
      assertReconstructionOriginMatches({ childReconstruction: recon, engine: engine.engine, restoredTarget: targetDir,
        seal: cut.seal, capture: { manifest: cut.manifest }, requiredDenialPaths: denyPaths });
      const comparison = compareIndependentExpectations({ expectations: cut.expectations, restoredTarget: targetDir });
      if (!comparison.matched || comparison.tablesChecked !== 41) refusal('OFFLINE_ORACLE_COMPARISON_FAILED');
      engineResult[index === 0 ? (Object.keys(engineResult).length === 2 ? 'C1_after_C2' : 'C1') : 'C2'] = {
        appNativeId: receipt.app.native_id, mediaNativeId: receipt.media.native_id,
        tableCount: comparison.tablesChecked, fileCount: comparison.filesChecked, matched: comparison.matched,
        expectationsSha256: expectationsSha256(cut.expectations),
        reconstructionOrigin: { engine: engine.engine, namespaceType: recon.namespaceType, simulated: recon.simulated === true }
      };
    }
    results[engine.engine] = engineResult;
  }
  return Object.freeze({ format: 'bw-c20-authenticated-offline-comparison', status: 'COMPLETED',
    comparisonType: 'PUBLIC_KEY_AUTHENTICATED_OFFLINE_CONTROL_COMPARISON', simulated: false,
    nativeAdmissionStatus: 'BLOCKED', fullPointAdmission: false, expectedCuts,
    preparation: { size: recordRef.size, sha256: recordRef.sha256 }, engines: results,
    proof: { authorityId: proof.authorityId, currentHead: proof.currentHead.headSha256,
      ancestryOrdinals: proof.candidateChain.map(candidate => candidate.ordinal) } });
}

module.exports = { captureRegisteredControlExpectations, preparePilotControlArchivePair,
  runPreparedPilotControlComparison, deriveRequiredV11SourcePaths };
