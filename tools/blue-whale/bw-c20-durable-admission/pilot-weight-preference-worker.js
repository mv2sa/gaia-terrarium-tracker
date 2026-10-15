'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const Database = require('better-sqlite3');
const policy = require('./pilot-weight-preference-policy');
const processFaults = require('./pilot-length-preference-process-faults');

const PREFERENCE_PATH = terrariumId => `${terrariumId}/care/resident-weight-preferences.json`;
const C1_UNIT = 'kg';
const C2_UNITS = Object.freeze(['oz', 'oz', 'lb', 'g']);

function sha256(bytes) { return crypto.createHash('sha256').update(bytes).digest('hex'); }

function preferenceRequest({ terrariumId, residentId, contextEpoch, unit, operationId = crypto.randomUUID() }) {
  return require('./pilot-file-weight-preference').snapshotRequest({
    workflow: 'weight_unit_preference', terrariumId, residentId, operationId,
    body: { context_epoch: contextEpoch, unit }
  });
}

async function generateInitialPreferenceForPhase1(fileFixture, config) {
  if (config.weightPreference !== true) return null;
  const contextEpoch = fileFixture.registry.contexts[config.terrariumId];
  const residents = [...new Set([fileFixture.residentActive, fileFixture.residentArchived].filter(Boolean))];
  for (const residentId of residents) {
    const result = await require('./pilot-file-weight-preference').generateInitialNativeWeightPreference({
      roots: fileFixture.roots, terrariumId: config.terrariumId, residentId, unit: 'g'
    });
    if (result.context_epoch !== contextEpoch || result.preferred_unit !== 'g') {
      throw Object.assign(new Error('P1 v11 native weight preference genesis differs from its enrolled context/unit'), {
        code: 'WEIGHT_EPOCH_CONFLICT', reason: 'NATIVE_CONTEXT_EPOCH_MISMATCH'
      });
    }
  }
  const prefPath = path.join(fileFixture.roots.N, config.terrariumId, 'care', 'resident-weight-preferences.json');
  if (fs.existsSync(prefPath)) {
    const doc = JSON.parse(fs.readFileSync(prefPath, 'utf8'));
    doc.unrelated_top_level = { tag: 'safekeeping', active: true };
    if (fileFixture.residentActive && doc.residents[fileFixture.residentActive]) {
      doc.residents[fileFixture.residentActive].target = { lower: '200', unit: 'g', upper: '400' };
      doc.residents[fileFixture.residentActive].note = 'target-monitored';
    }
    if (fileFixture.residentArchived && doc.residents[fileFixture.residentArchived]) {
      doc.residents[fileFixture.residentArchived].target = { lower: '10', unit: 'g', upper: '20' };
    }
    fs.writeFileSync(prefPath, JSON.stringify(doc, null, 2) + '\n');
  }
  return Object.freeze({ status: 'NATIVE_GENERATED', context_epoch: contextEpoch, preferred_unit: 'g',
    residentCount: residents.length });
}

async function replaceC1PreferenceForPhase1(fileFixture, config) {
  if (config.weightPreference !== true) return null;
  const contextEpoch = fileFixture.registry.contexts[config.terrariumId];
  const request = preferenceRequest({ terrariumId: config.terrariumId,
    residentId: fileFixture.residentActive, contextEpoch, unit: C1_UNIT });
  const result = await fileFixture.cohort.replaceWeightUnitPreference(request);
  if (result.status !== 'NATIVE_COMMITTED' || result.context_epoch !== contextEpoch ||
      result.preferred_unit !== C1_UNIT || result.preferenceVersion !== '2') {
    throw new Error('P1 v11 native weight preference replacement did not commit the requested C1 unit');
  }
  return Object.freeze({ status: result.status, operationId: request.operationId,
    preferenceVersion: result.preferenceVersion, context_epoch: result.context_epoch,
    preferred_unit: result.preferred_unit });
}

function writeExpectation(stagingRoot, bytes) {
  const root = path.resolve(stagingRoot);
  const rootStat = fs.lstatSync(root, { bigint: true });
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink() || rootStat.uid !== BigInt(process.getuid()) ||
      (rootStat.mode & 0o777n) !== 0o700n) throw new Error('Weight preference expectation staging root is unsafe');
  const directory = path.join(root, 'c1-weight-preference-expected');
  fs.mkdirSync(directory, { mode: 0o700 });
  const directoryStat = fs.lstatSync(directory, { bigint: true });
  if (!directoryStat.isDirectory() || directoryStat.isSymbolicLink() || directoryStat.uid !== BigInt(process.getuid()) ||
      (directoryStat.mode & 0o777n) !== 0o700n) throw new Error('Weight preference expectation directory is unsafe');
  const file = path.join(directory, 'resident-weight-preferences.json');
  const fd = fs.openSync(file, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY | fs.constants.O_NOFOLLOW, 0o600);
  let primary = null;
  try {
    let offset = 0;
    while (offset < bytes.length) {
      const count = fs.writeSync(fd, bytes, offset, bytes.length - offset, null);
      if (!Number.isSafeInteger(count) || count <= 0) throw new Error('Weight preference expectation write made no progress');
      offset += count;
    }
    fs.fsyncSync(fd);
  } catch (error) { primary = error; }
  try { fs.closeSync(fd); } catch (error) { if (!primary) primary = error; }
  if (primary) throw primary;
  require('../../../lib/atomic-write').fsyncDirectory(fs, directory);
  const observed = fs.readFileSync(file);
  const stat = fs.lstatSync(file, { bigint: true });
  if (!observed.equals(bytes) || !stat.isFile() || stat.isSymbolicLink() || stat.uid !== BigInt(process.getuid()) ||
      (stat.mode & 0o777n) !== 0o600n || stat.nlink !== 1n || stat.size !== BigInt(bytes.length)) {
    throw new Error('Weight preference C1 expectation readback differs from captured native bytes');
  }
  return Object.freeze({ file, size: bytes.length, sha256: sha256(bytes), dev: String(stat.dev), ino: String(stat.ino) });
}

function materializeC1PreferenceExpectation({ bootstrap, controlView, config } = {}) {
  const relative = PREFERENCE_PATH(config.terrariumId);
  const oracleFile = controlView?.oracleSnapshot?.filesState?.[`N/${relative}`];
  const controlState = controlView?.fileState?.get(`N:${relative}`);
  if (!controlView?.oracleSnapshot?.isMaterialized || !Buffer.isBuffer(oracleFile?.bytes) || !controlState ||
      !Buffer.isBuffer(controlState.bytes) || controlState.root !== 'N' || controlState.path !== relative ||
      controlState.preferenceVersion !== String(config.c1PreferenceVersion || '')) {
    throw new Error('Verified C1 care read scope lacks its full native weight-preference projection');
  }
  const bytes = Buffer.from(oracleFile.bytes);
  policy.assertNativeWeightPreferenceBytes(bytes);
  if (!bytes.equals(controlState.bytes) || String(controlState.rawSize) !== String(bytes.length)) {
    throw new Error('Independent v11 C1 weight-preference bytes differ from the full-version projection');
  }
  const filePath = path.join(bootstrap.state.roots.N, relative);
  const signed = require('./pilot-component-authority').readWeightPreferenceEvidence({
    authority: bootstrap.authority, enrollmentOrState: bootstrap.enrollment, filePath
  });
  if (!signed.bytes.equals(bytes) || signed.preferenceVersion !== controlState.preferenceVersion) {
    throw new Error('Signed cold C1 resolver differs from the cadence-pinned weight-preference bytes');
  }
  return Object.freeze({ ...writeExpectation(config.stagingRoot, bytes), terrariumId: config.terrariumId,
    root: 'N', path: relative, preferenceVersion: controlState.preferenceVersion,
    nativeDocumentVersion: 1, context_epoch: bootstrap.source.fileCohort.contextEvidence.contextEpoch,
    capture: 'materialized-source-oracle-under-care-read-cadence' });
}

function preferenceCounters(bootstrap) {
  const costs = bootstrap.careCustodyCosts.preference;
  return Object.freeze({ setterCalls: costs.setterCalls,
    nativeIO: costs.nativeIO ? Object.freeze({ ...costs.nativeIO }) : null,
    nativeScopeSourceReads: Object.freeze({ ...costs.nativeScopeSourceReads }),
    historyManifestReads: Object.freeze({ ...costs.historyManifestReads }),
    historyObjectReads: Object.freeze({ ...costs.historyObjectReads }),
    historyObjectWrites: Object.freeze({ ...costs.historyObjectWrites }),
    hashes: Object.freeze({ ...costs.hashes }), chainVerifications: costs.chainVerifications.count });
}

function assertNoPendingPreference(authorityRoot) {
  if (typeof authorityRoot !== 'string' || !path.isAbsolute(authorityRoot) || path.resolve(authorityRoot) !== authorityRoot) {
    throw Object.assign(new Error('V11 pending preflight requires the canonical authority root'), {
      code: 'CARE_AUTHORITY_REFUSED', reason: 'PENDING_PREFLIGHT_SCOPE_INVALID'
    });
  }
  require('./pilot-file-security').assertStrictAncestors(authorityRoot);
  const db = new Database(path.join(authorityRoot, 'authority.db'), { readonly: true, fileMustExist: true });
  try {
    db.pragma('query_only = ON');
    if (db.prepare('SELECT value FROM authority_meta WHERE key=?').get('care-custody-pending-v1')) {
      throw Object.assign(new Error('CARE_AUTHORITY: PENDING_UNCERTAIN_APPEND'), {
        code: 'CARE_AUTHORITY_REFUSED', reason: 'PENDING_UNCERTAIN_APPEND'
      });
    }
    return false;
  } finally { db.close(); }
}

function assertExpectedPhaseProof(config, phase) {
  const expectedCuts = phase === 'p2'
    ? [{ ordinal: '1', cutSha256: config.expectedBaseSha256, headSha256: config.expectedHeadSha256 }]
    : phase === 'p3' ? [{ ordinal: '1', cutSha256: config.c1CutSha256, headSha256: config.c1HeadSha256 },
      { ordinal: '2', cutSha256: config.expectedBaseSha256, headSha256: config.expectedHeadSha256 }] : null;
  if (!expectedCuts || expectedCuts.some(cut => !/^[0-9a-f]{64}$/.test(cut.cutSha256 || '') ||
      !/^[0-9a-f]{64}$/.test(cut.headSha256 || ''))) {
    throw Object.assign(new Error(`V11 ${String(phase).toUpperCase()} expected signed cut/head identity is missing`), {
      code: 'WEIGHT_PREFERENCE_MODE_INVALID', reason: 'EXPECTED_SIGNED_CUT_HEAD_MISSING'
    });
  }
  return require('./pilot-component-comparison-proof').readPinnedComponentComparisonProof({
    authorityRoot: config.authorityRoot, trustedPin: config.trustedPin,
    expectedTerrariumId: config.terrariumId, expectedHeadSha256: expectedCuts.at(-1).headSha256, expectedCuts
  });
}

function assertNativeWriteMetrics(metrics, bytes) {
  if (!metrics || metrics.operation !== 'weight_unit_preference' || metrics.writeFileCalls !== 1 ||
      metrics.renameCalls !== 1 || metrics.tempFsyncCount !== 1 || metrics.parentFsyncCount !== 1 ||
      metrics.writeFileBytes !== bytes.length || metrics.nativeBufferBytes !== bytes.length) {
    throw new Error('v11 preference counters do not describe one actual delegated native replacement');
  }
  return Object.freeze({ ...metrics });
}

function assertNativePreferenceDelta(beforeBytes, afterBytes, residentId, unit) {
  const before = JSON.parse(beforeBytes.toString('utf8'));
  const after = JSON.parse(afterBytes.toString('utf8'));
  const expected = { ...before, residents: { ...before.residents,
    [residentId]: { ...(before.residents[residentId] || {}), unit } } };
  if (require('./db-projection').canonicalJson(after) !== require('./db-projection').canonicalJson(expected)) {
    throw new Error('v11 weight preference write changed fields outside the selected resident unit');
  }
}

async function readCurrent(bootstrap, filePath) {
  return require('./pilot-component-authority').readWeightPreferenceEvidence({
    authority: bootstrap.authority, enrollmentOrState: bootstrap.enrollment, filePath
  });
}

async function runC2Preferences({ bootstrap, config } = {}) {
  const cohort = bootstrap.source.fileCohort;
  const terrariumId = config.terrariumId;
  const residentId = require('./pilot-care-worker').residentFor(bootstrap.state.roots, terrariumId);
  const contextEpoch = cohort.contextEvidence.contextEpoch;
  const filePath = path.join(bootstrap.state.roots.N, PREFERENCE_PATH(terrariumId));
  const weightPath = path.join(bootstrap.state.roots.N, terrariumId, 'care', 'resident-weights.jsonl');
  const initial = await readCurrent(bootstrap, filePath);
  const ledgerBefore = fs.readFileSync(weightPath);
  const originalDoc = JSON.parse(initial.bytes.toString('utf8'));
  const writes = [];
  const setterStart = bootstrap.careCustodyCosts.preference.setterCalls;

  async function replace(unit, operationId = crypto.randomUUID()) {
    const before = await readCurrent(bootstrap, filePath);
    const ledger = fs.readFileSync(weightPath);
    const request = preferenceRequest({ terrariumId, residentId, contextEpoch, unit, operationId });
    const setterBefore = bootstrap.careCustodyCosts.preference.setterCalls;
    const result = await cohort.replaceWeightUnitPreference(request);
    const after = await readCurrent(bootstrap, filePath);
    if (result.status !== 'NATIVE_COMMITTED' || result.replayed !== false || result.context_epoch !== contextEpoch ||
        result.preferred_unit !== unit || result.preferenceVersion !== String(BigInt(before.preferenceVersion) + 1n) ||
        after.preferenceVersion !== result.preferenceVersion || bootstrap.careCustodyCosts.preference.setterCalls !== setterBefore + 1) {
      throw new Error(`v11 ${unit} preference replacement did not perform one genuine native version advance`);
    }
    assertNativePreferenceDelta(before.bytes, after.bytes, residentId, unit);
    for (const other of Object.keys(originalDoc.residents).filter(id => id !== residentId)) {
      if (require('./db-projection').canonicalJson(JSON.parse(after.bytes.toString('utf8')).residents[other]) !==
          require('./db-projection').canonicalJson(originalDoc.residents[other])) {
        throw new Error('v11 preference replacement changed another resident preference');
      }
    }
    if (!fs.readFileSync(weightPath).equals(ledger)) throw new Error('Weight preference write changed measurement bytes');
    const nativeIO = assertNativeWriteMetrics(bootstrap.careCustodyCosts.preference.nativeIO, after.bytes);
    writes.push(Object.freeze({ unit, operationId, status: result.status, preferenceVersion: result.preferenceVersion,
      setterDelta: 1, preimageSha256: sha256(before.bytes), postimageSha256: sha256(after.bytes), nativeIO }));
    return { request, result, evidence: after };
  }

  const first = await replace(C2_UNITS[0], config.preferenceOperationId || crypto.randomUUID());
  const bytesAfterFirst = Buffer.from(first.evidence.bytes);
  const cursorBeforeReplay = cohort.cursor();
  const settersBeforeReplay = bootstrap.careCustodyCosts.preference.setterCalls;
  const ioBeforeReplay = Object.freeze({ ...bootstrap.careCustodyCosts.preference.nativeIO });
  const evidence = require('./pilot-weight-preference-process-evidence');
  const prefBeforeReplay = evidence.preferenceStateSnapshot(config);
  const histBeforeReplay = evidence.authorityHistorySnapshot(config);
  const replay = await cohort.replaceWeightUnitPreference(first.request);
  const afterReplay = await readCurrent(bootstrap, filePath);
  const cursorAfterReplay = cohort.cursor();
  const prefAfterReplay = evidence.preferenceStateSnapshot(config);
  const histAfterReplay = evidence.authorityHistorySnapshot(config);
  if (replay.status !== 'TOOLS_NOOP' || replay.replayed !== true ||
      replay.preferenceVersion !== first.result.preferenceVersion || replay.preferred_unit !== C2_UNITS[0] ||
      bootstrap.careCustodyCosts.preference.setterCalls !== settersBeforeReplay ||
      JSON.stringify(cursorAfterReplay) !== JSON.stringify(cursorBeforeReplay) ||
      !afterReplay.bytes.equals(bytesAfterFirst) ||
      require('./db-projection').canonicalJson(bootstrap.careCustodyCosts.preference.nativeIO) !==
      require('./db-projection').canonicalJson(ioBeforeReplay) || !fs.readFileSync(weightPath).equals(ledgerBefore) ||
      prefAfterReplay.authority.current !== prefBeforeReplay.authority.current ||
      require('./db-projection').canonicalJson(prefAfterReplay.authority.catalogue) !==
      require('./db-projection').canonicalJson(prefBeforeReplay.authority.catalogue) ||
      require('./db-projection').canonicalJson(prefAfterReplay.history) !==
      require('./db-projection').canonicalJson(prefBeforeReplay.history) ||
      require('./db-projection').canonicalJson(prefAfterReplay.checkpoints) !==
      require('./db-projection').canonicalJson(prefBeforeReplay.checkpoints) ||
      require('./db-projection').canonicalJson(histAfterReplay) !==
      require('./db-projection').canonicalJson(histBeforeReplay)) {
    throw new Error('v11 exact UUID replay was not a zero-setter/no-cursor/no-byte-change NOOP');
  }

  const afterSameUnit = await replace(C2_UNITS[1]);
  const afterLb = await replace(C2_UNITS[2]);
  const afterG = await replace(C2_UNITS[3]);
  const counters = preferenceCounters(bootstrap);
  if (counters.setterCalls - setterStart !== 4 || writes.length !== 4 ||
      afterSameUnit.result.preferenceVersion !== String(BigInt(first.result.preferenceVersion) + 1n) ||
      afterLb.result.preferenceVersion !== String(BigInt(afterSameUnit.result.preferenceVersion) + 1n) ||
      afterG.result.preferenceVersion !== String(BigInt(afterLb.result.preferenceVersion) + 1n)) {
    throw new Error('v11 preference unit cycle did not produce the expected four commits and one replay');
  }
  return Object.freeze({ c1PreferenceVersion: initial.preferenceVersion,
    first: Object.freeze({ operationId: first.request.operationId, status: first.result.status,
      preferenceVersion: first.result.preferenceVersion, unit: first.result.preferred_unit }),
    replay: Object.freeze({ operationId: first.request.operationId, status: replay.status, replayed: replay.replayed,
      preferenceVersion: replay.preferenceVersion, setterDelta: 0, cursorUnchanged: true, bytesUnchanged: true,
      stateBeforeSha256: sha256(Buffer.from(JSON.stringify({ preference: prefBeforeReplay, history: histBeforeReplay }))),
      stateAfterSha256: sha256(Buffer.from(JSON.stringify({ preference: prefAfterReplay, history: histAfterReplay }))) }),
    sameUnitNewId: Object.freeze({ operationId: afterSameUnit.request.operationId,
      preferenceVersion: afterSameUnit.result.preferenceVersion, unit: afterSameUnit.result.preferred_unit,
      setterDelta: writes[1].setterDelta }),
    writes: Object.freeze(writes), final: Object.freeze({ preferenceVersion: afterG.evidence.preferenceVersion,
      size: afterG.evidence.bytes.length, sha256: sha256(afterG.evidence.bytes) }), counters });
}

async function runPhase2PreferenceLane({ bootstrap, controlView, config } = {}) {
  if (config.weightPreference !== true) return null;
  if (config.preferenceFaultPoint) armProcessFault(config, config.preferenceFaultPoint,
    config.preferenceOperationId || null, () => preferenceCounters(bootstrap));
  const preferenceC1Expectation = materializeC1PreferenceExpectation({ bootstrap, controlView, config });
  let preferenceC2Evidence;
  try { preferenceC2Evidence = await runC2Preferences({ bootstrap, config }); }
  catch (error) {
    if (error?.code === 'WEIGHT_PREFERENCE_LIVE_THROW' && config.preferenceFaultMode === 'hold-after-throw') {
      liveAfterThrowWait(config.preferenceFaultPoint, { operationId: config.preferenceOperationId || null,
        thrownCode: error.code, preferenceMetrics: preferenceCounters(bootstrap) });
    }
    throw error;
  }
  return Object.freeze({ preferenceC1Expectation,
    preferenceC2Evidence: Object.freeze({ ...preferenceC2Evidence, preferenceC1Expectation }) });
}

function tripCompletePreseal({ config, cutSha256, preferenceEvidence, careC2PrefixesMatched } = {}) {
  if (config.weightPreference !== true || config.preferenceFaultPoint !== 'complete_preseal' || !preferenceEvidence) return false;
  const counters = preferenceEvidence.preferenceC2Evidence?.counters;
  return processFaults.trip('complete_preseal', { cutSha256,
    preferenceVersion: preferenceEvidence.preferenceC2Evidence?.final?.preferenceVersion,
    setterCalls: counters?.setterCalls || 0,
    nativeWriteCalls: counters?.nativeIO?.writeFileCalls || 0,
    preferenceMetrics: counters, careC2PrefixesMatched });
}

function phase2EngineToolsDir(config) {
  const declared = process.env.BW_C20_TEST_ENGINE_DIR;
  if (declared === undefined) {
    if (config.toolsDir) throw new Error('V11 native comparison requires the declared BW_C20_TEST_ENGINE_DIR opt-in');
    return null;
  }
  if (config.simulated === true) throw new Error('V11 native comparison refuses simulated archive mode');
  if (!declared || !path.isAbsolute(declared) || path.resolve(declared) !== declared ||
      config.toolsDir && path.resolve(config.toolsDir) !== declared) {
    throw new Error('V11 native engine directory does not match the declared opt-in');
  }
  if (typeof config.comparisonRoot !== 'string' || !config.comparisonRoot) {
    throw new Error('V11 native comparison requires comparisonRoot');
  }
  try { if (fs.realpathSync(declared) !== declared) throw new Error(); }
  catch (_) { throw new Error('V11 native engine directory is not an existing canonical path'); }
  require('./pilot-control-runner').validateRunnerTools(declared, false);
  return declared;
}

async function prepareComparison({ bootstrap, config, toolsDir, c1Control, c2Control,
  c1Head, c2Cut, c2Head } = {}) {
  const authority = require('./pilot-component-authority');
  const proof = authority.readAuthenticatedProof({ authority: bootstrap.authority,
    expectedTerrariumId: config.terrariumId });
  const enrollment = proof.signedEnrollment.payload;
  const expectedCuts = [{ ordinal: '1', cutSha256: bootstrap.base.sha256, headSha256: c1Head },
    { ordinal: '2', cutSha256: c2Cut, headSha256: c2Head }];
  const binding = require('./pilot-control-comparison-binding');
  const controlBindingReceipt = binding.captureGenuineControlBinding({ cuts: [c1Control.controlView, c2Control.controlView],
    expectedCuts, candidates: proof.candidateChain, enrollment });
  if (!toolsDir) return Object.freeze({
    comparisonResult: Object.freeze({ archiveStatus: 'NOT_RUN_ENGINE_OPT_IN_ABSENT',
      nativeAdmissionStatus: 'BLOCKED', fullPointAdmission: false, controlBindingReceipt }),
    preparationRef: null
  });
  const expectedDirectories = Object.freeze({ controlRoot: path.resolve(config.controlRoot),
    stagingRoot: path.resolve(config.stagingRoot), sourceCacheRoot: path.resolve(config.sourceCacheRoot),
    sourceCacheSentinel: path.resolve(config.sourceCacheSentinel) });
  const offline = require('./pilot-control-offline-comparison');
  const requiredSourcePaths = offline.deriveRequiredV11SourcePaths({ enrollment, trustedPin: config.trustedPin,
    expectedDirectories });
  const rawExpectations = [c1Control, c2Control].map((control, index) =>
    offline.captureRegisteredControlExpectations({ view: control.controlView, outputRoot: config.comparisonRoot,
      ordinal: index + 1 }));
  const compute = require('./pilot-component-authority-crypto').computeAttestationSha256;
  const domain = require('./pilot-component-authority-crypto').DOMAIN_ENROLLMENT;
  const prepared = await offline.preparePilotControlArchivePair({
    cuts: [c1Control.controlView, c2Control.controlView], expectedCuts, enrollment,
    candidates: proof.candidateChain,
    trustedPin: config.trustedPin, expectedDirectories, requiredSourcePaths,
    component: { authorityId: proof.authorityId, keyId: enrollment.keyId, terrariumId: enrollment.terrariumId,
      epoch: enrollment.epoch, enrollmentSha256: compute(domain, enrollment), seedSha256: enrollment.seed.sha256 },
    p1ProcessIdentity: config.phase1ProcessIdentity, outputRoot: config.comparisonRoot, toolsDir,
    controlRoot: config.controlRoot, stagingRoot: config.stagingRoot,
    denyPaths: config.denyPaths || [bootstrap.state.dbPath, bootstrap.state.roots.N, bootstrap.state.roots.T,
      bootstrap.state.roots.R, bootstrap.state.journalRoot, config.authorityRoot, config.stagingRoot,
      config.controlRoot, config.sourceCacheRoot, config.sourceCacheSentinel],
    rawExpectations
  });
  return Object.freeze({ comparisonResult: Object.freeze({ archiveStatus: prepared.status,
    nativeAdmissionStatus: 'BLOCKED', fullPointAdmission: false, controlBindingReceipt }),
    preparationRef: prepared.recordRef });
}

function readLineSync() {
  let line = '';
  const byte = Buffer.allocUnsafe(1);
  while (!line.endsWith('\n')) {
    const count = fs.readSync(0, byte, 0, 1, null);
    if (count !== 1) throw new Error('Weight preference fault supervisor closed the directive pipe');
    line += byte.toString('utf8', 0, 1);
  }
  return line.slice(0, -1);
}

function liveFaultWait(config, point, details) {
  const identity = require('./pilot-component-authority-process').currentProcessIdentity();
  fs.writeSync(1, `${JSON.stringify({ status: 'LIVE_PENDING', phase: 'p2', point, ...identity, ...details })}\n`);
  const directive = readLineSync();
  if (directive === 'exit') process.exit(42);
  if (directive === 'throw' && ['hold-throw', 'hold-after-throw'].includes(config.preferenceFaultMode)) {
    throw Object.assign(new Error(`Injected live weight preference fault at ${point}`), {
      code: 'WEIGHT_PREFERENCE_LIVE_THROW', point
    });
  }
  if (directive !== 'throw') throw new Error('Weight preference fault supervisor directive is invalid');
}

function liveAfterThrowWait(point, details) {
  const identity = require('./pilot-component-authority-process').currentProcessIdentity();
  fs.writeSync(1, `${JSON.stringify({ status: 'LIVE_AFTER_THROW', phase: 'p2', point, ...identity, ...details })}\n`);
  if (readLineSync() !== 'exit') throw new Error('Weight preference post-throw supervisor directive is invalid');
}

function armProcessFault(config, point, operationId = null, metricsProvider = null) {
  if (process.env.NODE_ENV !== 'test' || typeof processFaults.arm !== 'function') {
    throw new Error('Weight preference process fault injection is test-only');
  }
  const crash = (actual, details = {}) => {
    if (['hold-throw', 'hold-after-throw'].includes(config.preferenceFaultMode)) {
      return liveFaultWait(config, actual, { ...(operationId ? { operationId } : {}), ...details,
        ...(typeof metricsProvider === 'function' ? { preferenceMetrics: metricsProvider() } : {}) });
    }
    return require('./pilot-care-worker').crashAtCarePoint(actual,
      { phase: 'p2', ...(operationId ? { operationId } : {}), ...details,
        ...(typeof metricsProvider === 'function' ? { preferenceMetrics: metricsProvider() } : {}) });
  };
  processFaults.arm(point, crash);
  const nativeIo = require('./pilot-length-preference-native-io');
  if (nativeIo.FAULT_POINTS.includes(point)) {
    nativeIo.setNativePreferenceIoTestFault({ point,
      onCrash: (actual, details) => processFaults.trip(actual, details) });
  }
}

async function runPreferenceFault(config) {
  if (!require('./pilot-care-worker').assertWeightPreferenceMode(config, 'p2')) {
    throw Object.assign(new Error('Weight preference fault requires exact weight preference mode'), {
      code: 'WEIGHT_PREFERENCE_MODE_INVALID'
    });
  }
  assertNoPendingPreference(config.authorityRoot);
  const bootstrap = await require('./pilot-component-authority').bootstrapCareComponent({
    authorityRoot: config.authorityRoot, trustedPin: config.trustedPin, expectedTerrariumId: config.terrariumId
  });
  const cohort = bootstrap.source.fileCohort;
  const residentId = config.residentId || require('./pilot-care-worker').residentFor(bootstrap.state.roots, config.terrariumId);
  const contextEpoch = cohort.contextEvidence.contextEpoch;
  armProcessFault(config, config.preferenceFaultPoint, config.preferenceOperationId || null,
    () => preferenceCounters(bootstrap));
  try {
    await cohort.replaceWeightUnitPreference(preferenceRequest({ terrariumId: config.terrariumId, residentId,
      contextEpoch, unit: config.unit || C2_UNITS[0], operationId: config.preferenceOperationId || crypto.randomUUID() }));
  } catch (error) {
    if (error?.code === 'WEIGHT_PREFERENCE_LIVE_THROW' && config.preferenceFaultMode === 'hold-after-throw') {
      liveAfterThrowWait(config.preferenceFaultPoint, { operationId: config.preferenceOperationId || null,
        thrownCode: error.code, preferenceMetrics: preferenceCounters(bootstrap) });
    }
    throw error;
  } finally { bootstrap.close(); }
  throw new Error(`Weight preference process fault boundary was not reached: ${config.preferenceFaultPoint}`);
}

module.exports = Object.freeze({
  PREFERENCE_PATH, C1_UNIT, C2_UNITS, generateInitialPreferenceForPhase1, replaceC1PreferenceForPhase1,
  materializeC1PreferenceExpectation, runC2Preferences, runPhase2PreferenceLane,
  tripCompletePreseal, phase2EngineToolsDir, prepareComparison, preferenceCounters, assertNoPendingPreference,
  assertExpectedPhaseProof,
  runPreferenceFault, armProcessFault
});
