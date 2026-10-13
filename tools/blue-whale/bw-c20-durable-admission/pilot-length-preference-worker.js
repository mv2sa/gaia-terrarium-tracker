'use strict';

// Phase helpers for the EXISTING p1/p2/p3 component worker. They call the genuine
// native preference service and current private authority/cohort seams; this is
// not a separate executable, issuer, or process harness.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { fsyncDirectory } = require('../../../lib/atomic-write');
const policy = require('./pilot-length-preference-policy');
const preferenceFaults = require('./pilot-length-preference-process-faults');

const PREFERENCE_RELATIVE_PATH = terrariumId => `${terrariumId}/care/resident-length-preferences.json`;
const C1_UNIT = 'cm';
const C2_UNIT = 'mm';

function sha256(bytes) { return crypto.createHash('sha256').update(bytes).digest('hex'); }

function preferenceRequest({ terrariumId, residentId, contextEpoch, unit, operationId = crypto.randomUUID() }) {
  const request = {
    workflow: 'length_preference', terrariumId, residentId, operationId,
    body: { context_epoch: contextEpoch, unit }
  };
  policy.validateLengthPreferenceRequest(request);
  return Object.freeze({ ...request, body: Object.freeze({ ...request.body }) });
}

function writeExpectation(stagingRoot, bytes) {
  const root = path.resolve(stagingRoot);
  const rootStat = fs.lstatSync(root, { bigint: true });
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink() || rootStat.uid !== BigInt(process.getuid()) ||
      (rootStat.mode & 0o777n) !== 0o700n) throw new Error('Preference expectation staging root is unsafe');
  const directory = path.join(root, 'c1-preference-expected');
  fs.mkdirSync(directory, { mode: 0o700 });
  const directoryStat = fs.lstatSync(directory, { bigint: true });
  if (!directoryStat.isDirectory() || directoryStat.isSymbolicLink() || directoryStat.uid !== BigInt(process.getuid()) ||
      (directoryStat.mode & 0o777n) !== 0o700n) throw new Error('Preference expectation directory is unsafe');
  const file = path.join(directory, 'resident-length-preferences.json');
  const fd = fs.openSync(file, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY | fs.constants.O_NOFOLLOW, 0o600);
  let first = null;
  try {
    let offset = 0;
    while (offset < bytes.length) {
      const count = fs.writeSync(fd, bytes, offset, bytes.length - offset, null);
      if (!Number.isSafeInteger(count) || count <= 0) throw new Error('Preference C1 expectation write made no progress');
      offset += count;
    }
    fs.fsyncSync(fd);
  } catch (error) { first = error; }
  try { fs.closeSync(fd); } catch (error) { if (!first) first = error; }
  if (first) throw first;
  fsyncDirectory(fs, directory);
  const observed = fs.readFileSync(file);
  const stat = fs.lstatSync(file, { bigint: true });
  if (!observed.equals(bytes) || !stat.isFile() || stat.isSymbolicLink() || stat.uid !== BigInt(process.getuid()) ||
      (stat.mode & 0o777n) !== 0o600n || stat.nlink !== 1n || stat.size !== BigInt(bytes.length)) {
    throw new Error('Preference C1 expectation readback differs from captured native bytes');
  }
  return Object.freeze({ file, size: bytes.length, sha256: sha256(bytes), dev: String(stat.dev), ino: String(stat.ino) });
}

async function generateInitialPreference({ roots, terrariumId, residentId, contextEpoch, unit = 'mm', timezone = 'Etc/UTC' }) {
  const result = await require('./pilot-file-length-preference').generateInitialNativePreference({
    roots, terrariumId, residentId, unit, timezone
  });
  if (result.context_epoch !== contextEpoch || result.preferred_unit !== unit) {
    throw Object.assign(new Error('Generated native preference differs from the enrolled context/unit'), {
      code: 'LENGTH_EPOCH_CONFLICT', reason: 'NATIVE_CONTEXT_EPOCH_MISMATCH'
    });
  }
  return Object.freeze({ status: 'NATIVE_GENERATED', context_epoch: result.context_epoch, preferred_unit: result.preferred_unit });
}

async function generateInitialPreferenceForPhase1(fileFixture, config) {
  if (config.lengthPreference !== true) return null;
  return generateInitialPreference({ roots: fileFixture.roots, terrariumId: config.terrariumId,
    residentId: fileFixture.residentActive, contextEpoch: fileFixture.registry.contexts[config.terrariumId], unit: 'mm' });
}

async function replaceC1PreferenceForPhase1(fileFixture, config) {
  if (config.lengthPreference !== true) return null;
  return replaceC1Preference({ cohort: fileFixture.cohort, terrariumId: config.terrariumId,
    residentId: fileFixture.residentActive, contextEpoch: fileFixture.registry.contexts[config.terrariumId] });
}

async function replaceC1Preference({ cohort, terrariumId, residentId, contextEpoch }) {
  const request = preferenceRequest({ terrariumId, residentId, contextEpoch, unit: C1_UNIT });
  const result = await cohort.replaceLengthPreference(request);
  if (result.status !== 'NATIVE_COMMITTED' || result.context_epoch !== contextEpoch || result.preferred_unit !== C1_UNIT) {
    throw new Error('C1 native preference replacement did not commit the requested unit/context');
  }
  return Object.freeze({ operationId: request.operationId, status: result.status,
    preferenceVersion: result.preferenceVersion, context_epoch: result.context_epoch,
    preferred_unit: result.preferred_unit });
}

function materializeC1PreferenceExpectation({ bootstrap, controlView, config }) {
  const relative = PREFERENCE_RELATIVE_PATH(config.terrariumId);
  const oracle = controlView?.oracleSnapshot;
  const oracleFile = oracle?.filesState?.[`N/${relative}`];
  const controlState = controlView?.fileState?.get(`N:${relative}`);
  if (!oracle?.isMaterialized || !Buffer.isBuffer(oracleFile?.bytes) || !controlState ||
      !Buffer.isBuffer(controlState.bytes) || controlState.root !== 'N' || controlState.path !== relative ||
      controlState.preferenceVersion !== String(config.c1PreferenceVersion || '')) {
    throw new Error('Verified C1 care read scope lacks its full native preference projection');
  }
  const bytes = Buffer.from(oracleFile.bytes);
  policy.assertNativePreferenceBytes(bytes);
  if (!bytes.equals(controlState.bytes) || String(controlState.rawSize) !== String(bytes.length)) {
    throw new Error('Independently captured native C1 preference bytes differ from the verified C1 full-version projection');
  }
  const pathToSource = path.join(bootstrap.state.roots.N, relative);
  const signed = require('./pilot-component-authority').readLengthPreferenceEvidence({
    authority: bootstrap.authority, enrollmentOrState: bootstrap.enrollment, filePath: pathToSource
  });
  if (!signed.bytes.equals(bytes) || signed.preferenceVersion !== controlState.preferenceVersion) {
    throw new Error('Signed cold C1 resolver differs from the independent cadence-pinned preference bytes');
  }
  const artifact = writeExpectation(config.stagingRoot, bytes);
  return Object.freeze({ ...artifact, terrariumId: config.terrariumId, root: 'N', path: relative,
    preferenceVersion: controlState.preferenceVersion, nativeDocumentVersion: 1,
    context_epoch: bootstrap.source.fileCohort.contextEvidence.contextEpoch,
    capture: 'materialized-source-oracle-under-care-read-cadence' });
}

function preferenceCounters(bootstrap) {
  const costs = bootstrap.careCustodyCosts.preference;
  return Object.freeze({
    setterCalls: costs.setterCalls,
    nativeIO: costs.nativeIO ? Object.freeze({ ...costs.nativeIO }) : null,
    nativeScopeSourceReads: Object.freeze({ ...costs.nativeScopeSourceReads }),
    historyManifestReads: Object.freeze({ ...costs.historyManifestReads }),
    historyObjectReads: Object.freeze({ ...costs.historyObjectReads }),
    historyObjectWrites: Object.freeze({ ...costs.historyObjectWrites }),
    hashes: Object.freeze({ ...costs.hashes }),
    chainVerifications: costs.chainVerifications.count
  });
}

function armProcessFault(point, operationId = null, metricsProvider = null) {
  if (process.env.NODE_ENV !== 'test' || typeof preferenceFaults.arm !== 'function') {
    throw new Error('Preference process fault injection is test-only');
  }
  const crash = (actual, details = {}) => require('./pilot-care-worker').crashAtCarePoint(actual,
    { ...(operationId ? { operationId } : {}), ...details,
      ...(typeof metricsProvider === 'function' ? { preferenceMetrics: metricsProvider() } : {}) });
  preferenceFaults.arm(point, crash);
  const nativeIo = require('./pilot-length-preference-native-io');
  if (nativeIo.FAULT_POINTS.includes(point)) {
    nativeIo.setNativePreferenceIoTestFault({ point, onCrash: (actual, details) => preferenceFaults.trip(actual, details) });
  }
}

function crashCompletePreseal(details) {
  preferenceFaults.trip('complete_preseal', details);
}

async function runC2Preferences({ bootstrap, config }) {
  const cohort = bootstrap.source.fileCohort;
  const terrariumId = config.terrariumId;
  const residentId = require('./pilot-care-worker').residentFor(bootstrap.state.roots, terrariumId);
  const contextEpoch = cohort.contextEvidence.contextEpoch;
  const filePath = path.join(bootstrap.state.roots.N, PREFERENCE_RELATIVE_PATH(terrariumId));
  const beforeSetters = bootstrap.careCustodyCosts.preference.setterCalls;
  const beforeC2 = require('./pilot-component-authority').readLengthPreferenceEvidence({
    authority: bootstrap.authority, enrollmentOrState: bootstrap.enrollment, filePath
  });
  const firstRequest = preferenceRequest({ terrariumId, residentId, contextEpoch, unit: C2_UNIT,
    operationId: config.preferenceOperationId || crypto.randomUUID() });
  const first = await cohort.replaceLengthPreference(firstRequest);
  if (first.status !== 'NATIVE_COMMITTED' || first.context_epoch !== contextEpoch || first.preferred_unit !== C2_UNIT) {
    throw new Error('C2 native preference replacement did not commit');
  }
  const afterFirst = require('./pilot-component-authority').readLengthPreferenceEvidence({
    authority: bootstrap.authority, enrollmentOrState: bootstrap.enrollment, filePath
  });
  const cursorBeforeNoop = cohort.cursor();
  const settersBeforeNoop = bootstrap.careCustodyCosts.preference.setterCalls;
  const nativeIoAfterFirst = Object.freeze({ ...bootstrap.careCustodyCosts.preference.nativeIO });
  const noop = await cohort.replaceLengthPreference(firstRequest);
  const afterNoop = require('./pilot-component-authority').readLengthPreferenceEvidence({
    authority: bootstrap.authority, enrollmentOrState: bootstrap.enrollment, filePath
  });
  const cursorAfterNoop = cohort.cursor();
  const settersAfterNoop = bootstrap.careCustodyCosts.preference.setterCalls;
  if (noop.status !== 'TOOLS_NOOP' || noop.replayed !== true || noop.preferenceVersion !== first.preferenceVersion ||
      noop.context_epoch !== contextEpoch ||
      settersAfterNoop !== settersBeforeNoop || JSON.stringify(cursorBeforeNoop) !== JSON.stringify(cursorAfterNoop) ||
      !afterFirst.bytes.equals(afterNoop.bytes) || afterFirst.preferenceVersion !== afterNoop.preferenceVersion) {
    throw new Error('Exact C2 native preference replay was not a zero-setter/no-cursor-advance NOOP');
  }

  const sameUnitRequest = preferenceRequest({ terrariumId, residentId, contextEpoch, unit: C2_UNIT });
  const replacement = await cohort.replaceLengthPreference(sameUnitRequest);
  if (replacement.status !== 'NATIVE_COMMITTED' || replacement.replayed !== false ||
      replacement.preferenceVersion !== String(BigInt(first.preferenceVersion) + 1n) ||
      replacement.context_epoch !== contextEpoch || replacement.preferred_unit !== C2_UNIT) {
    throw new Error('New same-unit C2 UUID did not perform a genuine native preference replacement');
  }
  const afterReplacement = require('./pilot-component-authority').readLengthPreferenceEvidence({
    authority: bootstrap.authority, enrollmentOrState: bootstrap.enrollment, filePath
  });
  const counters = preferenceCounters(bootstrap);
  const nativeIoAfterReplacement = Object.freeze({ ...bootstrap.careCustodyCosts.preference.nativeIO });
  if (counters.setterCalls - beforeSetters !== 2 || counters.setterCalls - settersBeforeNoop !== 1 ||
      !counters.nativeIO || counters.nativeIO.writeFileCalls !== 1 || counters.nativeIO.renameCalls !== 1 ||
      counters.nativeIO.tempFsyncCount !== 1 || counters.nativeIO.parentFsyncCount !== 1 ||
      counters.nativeIO.writeFileBytes !== counters.nativeIO.nativeBufferBytes) {
    throw new Error('Preference writer counters do not reflect the two actual replacements and zero-setter replay');
  }
  return Object.freeze({
    c1PreferenceVersion: beforeC2.preferenceVersion,
    replacement: Object.freeze({ status: first.status, preferenceVersion: first.preferenceVersion,
      operationId: firstRequest.operationId, context_epoch: first.context_epoch, unit: first.preferred_unit }),
    noop: Object.freeze({ status: noop.status, replayed: noop.replayed,
      preferenceVersion: noop.preferenceVersion, setterDelta: settersAfterNoop - settersBeforeNoop,
      cursorUnchanged: true, bytesUnchanged: true }),
    sameUnitReplacement: Object.freeze({ status: replacement.status,
      preferenceVersion: replacement.preferenceVersion, operationId: sameUnitRequest.operationId,
      context_epoch: replacement.context_epoch, unit: replacement.preferred_unit }),
    nativeIoByWrite: Object.freeze([nativeIoAfterFirst, nativeIoAfterReplacement]),
    finalBytes: Object.freeze({ size: afterReplacement.bytes.length, sha256: sha256(afterReplacement.bytes),
      preferenceVersion: afterReplacement.preferenceVersion }),
    counters
  });
}

async function runPhase2PreferenceLane({ bootstrap, controlView, config }) {
  if (config.lengthPreference !== true) return null;
  if (config.preferenceFaultPoint) armProcessFault(config.preferenceFaultPoint, config.preferenceOperationId || null);
  const preferenceC1Expectation = materializeC1PreferenceExpectation({ bootstrap, controlView, config });
  const preferenceC2Evidence = await runC2Preferences({ bootstrap, config });
  return Object.freeze({ preferenceC1Expectation, preferenceC2Evidence });
}

function tripCompletePreseal({ config, cutSha256, preferenceEvidence, careC2PrefixesMatched } = {}) {
  if (config.preferenceFaultPoint !== 'complete_preseal' || !preferenceEvidence) return false;
  return crashCompletePreseal({
    cutSha256, preferenceVersion: preferenceEvidence.preferenceC2Evidence.finalBytes.preferenceVersion,
    setterCalls: preferenceEvidence.preferenceC2Evidence.counters.setterCalls,
    nativeWriteCalls: preferenceEvidence.preferenceC2Evidence.counters.nativeIO?.writeFileCalls || 0,
    preferenceMetrics: preferenceEvidence.preferenceC2Evidence.counters,
    careC2PrefixesMatched
  });
}

async function runPreferenceFault(config) {
  require('./pilot-care-worker').assertCareLengthMode(config);
  const bootstrap = await require('./pilot-component-authority').bootstrapCareComponent({
    authorityRoot: config.authorityRoot, trustedPin: config.trustedPin, expectedTerrariumId: config.terrariumId
  });
  const cohort = bootstrap.source.fileCohort;
  const residentId = config.residentId || require('./pilot-care-worker').residentFor(bootstrap.state.roots, config.terrariumId);
  const contextEpoch = cohort.contextEvidence.contextEpoch;
  armProcessFault(config.preferenceFaultPoint, config.preferenceOperationId || null,
    () => preferenceCounters(bootstrap));
  try {
    await cohort.replaceLengthPreference(preferenceRequest({ terrariumId: config.terrariumId,
      residentId, contextEpoch, unit: config.unit || C2_UNIT,
      operationId: config.preferenceOperationId || crypto.randomUUID() }));
  } finally { bootstrap.close(); }
  throw new Error(`Preference process fault boundary was not reached: ${config.preferenceFaultPoint}`);
}

const api = {
  FAULT_POINTS: preferenceFaults.FAULT_POINTS,
  PREFERENCE_RELATIVE_PATH, assertMode: require('./pilot-care-worker').assertCareLengthMode,
  generateInitialPreference, generateInitialPreferenceForPhase1, replaceC1Preference,
  replaceC1PreferenceForPhase1, materializeC1PreferenceExpectation, runC2Preferences,
  runPhase2PreferenceLane, tripCompletePreseal, crashCompletePreseal, preferenceCounters
};
if (process.env.NODE_ENV === 'test') Object.assign(api, { runPreferenceFault, armProcessFault });

module.exports = Object.freeze(api);
