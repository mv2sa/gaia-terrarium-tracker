'use strict';

const fs = require('fs');
const path = require('path');
const { createHash } = require('crypto');
const { TextDecoder } = require('util');
const { constants: { signals } } = require('os');
const { DEFAULT_DIAGNOSTIC_MODE } = require('./native-qualification-profile');

const MAX_CASES = 40000;
const MAX_BYTES = 8 * 1024 * 1024;
const NATIVE_FILE = 'tests/delivery-project-closeout-v2-native.test.js';
const ADVISORY = 'Native startup observation available.';
const NATIVE_FIELD = 'gaiaNativeObservation';
const NATIVE_CASES = Object.freeze({
  'public-cli-hook': 'public CLI/worker runs the real six-command snapshot, then a witnessed Git hook admits local-bare transport',
  'closeout-reconnect': 'reconnects after both interruption cuts and authorizes one typed successor'
});
const HASH = /^[a-f0-9]{64}$/;
const TREE = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const MARKER_STAGES = ['admission', 'bridge', 'connect', 'activate', 'client-run'];
const MARKER_CATEGORIES = ['filesystem-enoent', 'filesystem-eacces', 'filesystem-enospc', 'module-not-found', 'assertion', 'unknown'];
const BODY_PHASES = ['fixture', 'publicvalidation', 'Husky', 'transport-review'];
const NATIVE_BOUNDARY_KEYS = ['scenario', 'startup', 'stage', 'category', 'root', 'termination', 'witness', 'settlement'];
const keys = (value, expected) => value && typeof value === 'object' && !Array.isArray(value) &&
  Reflect.ownKeys(value).length === expected.length && expected.every(key => {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    return descriptor?.enumerable && Object.hasOwn(descriptor, 'value');
  });
const snapshotDigest = root => createHash('sha256').update(root).digest('hex');
const nativeCaseName = scenario => `project-closeout-v2 native public and hook composition ${NATIVE_CASES[scenario]}`;
const exactNativeStartupDiagnostic = (mode, files) =>
  mode === DEFAULT_DIAGNOSTIC_MODE && Array.isArray(files) && files.length === 1 && files[0] === NATIVE_FILE;
const unavailableNativeStartup = Object.freeze({ status: 'unavailable', authority: false });
const BOUNDARY_REASONS = Object.freeze({
  'did-not-qualify': 'other', 'recursion-refused': 'preparation', 'admission-validation-failed': 'preparation',
  'entry-budget-expired-during-admission': 'timeout', 'entry-work-budget-expired-before-launch': 'timeout',
  'owned-watchdog-expired': 'timeout', 'hard-envelope-expired': 'timeout',
  'supervisor-creation-failed': 'supervision', 'bounded-child-protocol-failed': 'protocol',
  'owned-groups-or-supervisor-unknown': 'settlement-unknown', 'owned-child-close-unknown': 'settlement-unknown',
  'native-case-result-invalid': 'result', 'admission-or-result-validation-failed': 'other',
  'validated-run-retained-after-cleanup-failure': 'settlement-unknown'
});
const VALIDATION_FAILURES = Object.freeze({
  settlement: ['settlement'], 'json-decode': ['oversize', 'invalid-utf8', 'invalid-json', 'trailing-data'],
  'summary-validation': ['malformed-summary', 'file-identity', 'raw-fields', 'exact-case'],
  'child-witness': ['child-witness'], 'source-identity': ['source-identity'],
  'prepare-root': ['preparation'], 'prepare-source': ['preparation'], 'prepare-runtime': ['preparation'],
  'prepare-directories': ['preparation'], 'prepare-jest-config': ['preparation'],
  'prepare-coverage-provider': ['preparation'], 'prepare-admission': ['preparation'],
  'source-config': ['source-config'], 'eligible-manifest': ['eligible-manifest'], 'loaded-manifest': ['loaded-manifest'],
  'map-read': ['map-read'], 'merge-map-compatibility': ['map-compatibility'],
  'final-source-config': ['source-config'], 'result-boundary': ['evidence-write'], 'final-envelope': ['final-envelope']
});

function settlementDetail(witness) {
  let exitClass = 'unavailable';
  if (witness.closeSeen && witness.signal === null && Number.isSafeInteger(witness.exitCode)) {
    exitClass = witness.exitCode === 0 ? 'zero' : witness.exitCode === 1 ? 'exit-1' : 'other-nonzero';
  } else if (witness.closeSeen && witness.exitCode === null && typeof witness.signal === 'string' &&
      Object.hasOwn(signals, witness.signal)) exitClass = 'signalled';
  const progress = witness.scenarioComplete ? 'scenario-complete' : witness.bodyComplete ? 'body-complete-only' :
    witness.phaseWitness.some(event => BODY_PHASES.includes(event.phase)) ? 'body-phase-incomplete' : 'no-body-phase-recorded';
  const bodyFailure = witness.bodyFailure === undefined ? { status: 'not-recorded' } :
    { status: 'reported', phase: witness.bodyFailure.phase, category: witness.bodyFailure.category };
  return { exitClass, progress, bodyFailure, fatalCategory: witness.fatalCategory ?? 'not-recorded',
    terminalDeadlineFlags: { watchdogFired: witness.watchdogFired, hardExpired: witness.hardExpired } };
}

function parseSettlementDetail(value) {
  if (!keys(value, ['exitClass', 'progress', 'bodyFailure', 'fatalCategory', 'terminalDeadlineFlags']) ||
      !['zero', 'exit-1', 'other-nonzero', 'signalled', 'unavailable'].includes(value.exitClass) ||
      !['no-body-phase-recorded', 'body-phase-incomplete', 'body-complete-only', 'scenario-complete'].includes(value.progress) ||
      !['heap-fatal', 'native-fatal', 'unknown-abort', 'not-recorded'].includes(value.fatalCategory) ||
      !keys(value.terminalDeadlineFlags, ['watchdogFired', 'hardExpired']) ||
      typeof value.terminalDeadlineFlags.watchdogFired !== 'boolean' ||
      typeof value.terminalDeadlineFlags.hardExpired !== 'boolean') return null;
  const body = value.bodyFailure;
  let bodyFailure;
  if (keys(body, ['status']) && body.status === 'not-recorded') bodyFailure = { status: 'not-recorded' };
  else if (keys(body, ['status', 'phase', 'category']) && body.status === 'reported' &&
      value.progress === 'body-phase-incomplete' && BODY_PHASES.includes(body.phase) &&
      MARKER_CATEGORIES.includes(body.category)) {
    bodyFailure = { status: 'reported', phase: body.phase, category: body.category };
  } else return null;
  return { exitClass: value.exitClass, progress: value.progress, bodyFailure, fatalCategory: value.fatalCategory,
    terminalDeadlineFlags: { watchdogFired: value.terminalDeadlineFlags.watchdogFired,
      hardExpired: value.terminalDeadlineFlags.hardExpired } };
}

function nativeFailureCase(row, scenario, source) {
  const unavailable = { scenario, status: 'unavailable' };
  if (!row || row.status !== 'failed' || typeof row.failureMessages?.[0] !== 'string') return unavailable;
  try {
    const message = row.failureMessages[0];
    if (Buffer.byteLength(message) > 32768) return unavailable;
    const lines = message.split('\n').filter(line => /^[ \t]*(?:Error: )?Owned native scenario /.test(line));
    if (lines.length !== 1 || Buffer.byteLength(lines[0]) > 8192) return unavailable;
    const match = /^[ \t]*(?:Error: )?Owned native scenario ([a-z-]+); safe isolation witness=(\{.*\})$/.exec(lines[0]);
    if (!match || !Object.hasOwn(BOUNDARY_REASONS, match[1])) return unavailable;
    const witness = JSON.parse(match[2]);
    if (JSON.stringify(witness) !== match[2] || !witness || witness.version !== 1 ||
        witness.scenarioId !== scenario || witness.sourceSha256 !== source.testSha256 ||
        !keys(witness.sourceIdentity, ['candidateTree', 'sourceDigest']) ||
        witness.sourceIdentity.candidateTree !== source.candidateTree || witness.sourceIdentity.sourceDigest !== source.sourceDigest ||
        !['confirmed', 'unknown', 'unstarted'].includes(witness.cleanup) ||
        !['watchdogFired', 'hardExpired', 'closeSeen', 'bodyComplete', 'scenarioComplete'].every(k => typeof witness[k] === 'boolean') ||
        !Number.isSafeInteger(witness.registeredGroupCount) || witness.registeredGroupCount < 0 ||
        !Array.isArray(witness.phaseWitness) || witness.phaseWitness.length > 32) return unavailable;
    const allowed = new Set(['version', 'scenarioId', 'sourceSha256', 'sourceIdentity', 'validationFailure',
      'watchdogFired', 'hardExpired', 'closeSeen', 'bodyComplete', 'scenarioComplete', 'exitCode', 'signal',
      'cleanup', 'bodyFailure', 'startupDiagnostic', 'fatalCategory', 'loadedBoundary',
      'phaseWitness', 'maskWrites', 'registeredGroupCount']);
    if (Object.keys(witness).some(key => !allowed.has(key)) || !Array.isArray(witness.maskWrites) ||
        witness.maskWrites.length > 8 ||
        witness.exitCode !== null && (!Number.isSafeInteger(witness.exitCode) || witness.exitCode < 0 || witness.exitCode > 255) ||
        witness.signal !== null && (typeof witness.signal !== 'string' || !/^SIG[A-Z0-9]+$/.test(witness.signal))) return unavailable;
    if (witness.maskWrites.some(item => !keys(item, ['name', 'oldMask', 'newMask', 'pid', 'monotonicNs']) ||
        !['public-set-077', 'public-restore-original', 'owned-snapshot-set-002', 'owned-snapshot-restore-parent'].includes(item.name) ||
        !/^[0-7]{3}$/.test(item.oldMask) || !/^[0-7]{3}$/.test(item.newMask) ||
        !Number.isSafeInteger(item.pid) || item.pid < 2 || !/^\d{1,20}$/.test(item.monotonicNs))) return unavailable;
    if (witness.fatalCategory !== undefined && !['heap-fatal', 'native-fatal', 'unknown-abort'].includes(witness.fatalCategory)) return unavailable;
    if (witness.loadedBoundary !== undefined && (!keys(witness.loadedBoundary, ['count', 'sha256']) ||
        !Number.isSafeInteger(witness.loadedBoundary.count) || witness.loadedBoundary.count < 0 ||
        !(witness.loadedBoundary.sha256 === '-' || HASH.test(witness.loadedBoundary.sha256 || '')))) return unavailable;
    const bodyPhases = BODY_PHASES;
    if (witness.phaseWitness.some(event => !keys(event, ['phase', 'monotonicNs']) ||
        !['childstartup', ...bodyPhases, 'closing'].includes(event.phase) ||
        typeof event.monotonicNs !== 'string' || !/^\d{1,20}$/.test(event.monotonicNs))) return unavailable;
    if (witness.phaseWitness.length && witness.phaseWitness[0].phase !== 'childstartup' ||
        witness.scenarioComplete && !witness.bodyComplete || witness.bodyFailure && witness.bodyComplete) return unavailable;
    if (witness.bodyFailure !== undefined) {
      const item = witness.bodyFailure;
      if (!keys(item, ['pid', 'scenarioId', 'phase', 'category']) || !Number.isSafeInteger(item.pid) ||
          item.pid < 2 || item.scenarioId !== scenario || !bodyPhases.includes(item.phase) ||
          !MARKER_CATEGORIES.includes(item.category) ||
          !witness.phaseWitness.some(event => event.phase === item.phase)) return unavailable;
    }
    let startup = 'unavailable';
    if (witness.startupDiagnostic !== undefined) {
      const item = witness.startupDiagnostic;
      if (!keys(item, ['pid', 'scenarioId', 'phase', 'stage', 'category']) ||
          !Number.isSafeInteger(item.pid) || item.pid < 2 || item.scenarioId !== scenario || item.phase !== 'childstartup' ||
          !witness.closeSeen || !witness.phaseWitness.some(event => event.phase === 'childstartup') ||
          witness.phaseWitness.some(event => bodyPhases.includes(event.phase)) ||
          witness.maskWrites.length || witness.bodyFailure || witness.bodyComplete || witness.scenarioComplete) return unavailable;
      if (MARKER_STAGES.includes(item.stage) && MARKER_CATEGORIES.includes(item.category)) startup = 'typed-marker';
      else if (item.stage === 'suite-load' && item.category === 'unknown') startup = 'qualifying-suite-load';
      else if (item.stage === 'unknown' && item.category === 'unknown') startup = 'unattributed';
      else return unavailable;
    }
    let stage = 'unknown';
    if (witness.validationFailure !== undefined) {
      const item = witness.validationFailure;
      if (!keys(item, ['stage', 'classification']) || !Object.hasOwn(VALIDATION_FAILURES, item.stage) ||
          !VALIDATION_FAILURES[item.stage].includes(item.classification)) return unavailable;
      stage = item.stage.startsWith('prepare-') ? 'preparation' : item.stage === 'settlement' ? 'settlement' : 'result';
    } else if (witness.bodyFailure !== undefined) {
      stage = 'body';
    } else if (witness.bodyComplete || witness.scenarioComplete) stage = 'result';
    else if (witness.phaseWitness.some(event => bodyPhases.includes(event.phase))) stage = 'body';
    else if (witness.phaseWitness.some(event => event.phase === 'childstartup')) stage = 'childstartup';
    else if (BOUNDARY_REASONS[match[1]] === 'preparation') stage = 'preparation';
    return { scenario, status: 'observed', stage, startup,
      cleanup: witness.cleanup === 'confirmed' ? 'confirmed' : 'unknown',
      recordedGroups: witness.registeredGroupCount === 0 ? 'none-recorded' : 'some-recorded',
      reason: BOUNDARY_REASONS[match[1]],
      ...(stage === 'settlement' ? { settlementDetail: settlementDetail(witness) } : {}) };
  } catch (_) { return unavailable; }
}

// Cooperative witness projection only: recorded groups and cleanup do not prove
// root presence, descendant settlement, common cause, or receipt authority.
function projectDiagnosticFailureBoundary(report, root, source) {
  try {
    if (!source || typeof source.candidateTree !== 'string' || !TREE.test(source.candidateTree) ||
        typeof source.sourceDigest !== 'string' || !HASH.test(source.sourceDigest) ||
        typeof source.testSha256 !== 'string' || !HASH.test(source.testSha256)) return null;
    const cases = nativeDiagnosticCases(report, root);
    if (!cases) return null;
    return { version: 1, authority: false, cases: Object.keys(NATIVE_CASES)
      .map(scenario => nativeFailureCase(cases.get(nativeCaseName(scenario)), scenario, source)) };
  } catch (_) { return null; }
}

function parseDiagnosticFailureBoundary(value) {
  try {
    const scenarios = Object.keys(NATIVE_CASES);
    if (!keys(value, ['version', 'authority', 'cases']) || value.version !== 1 || value.authority !== false ||
        !Array.isArray(value.cases) || value.cases.length !== 2 ||
        Reflect.ownKeys(value.cases).sort().join(',') !== '0,1,length' ||
        ![0, 1].every(index => { const d = Object.getOwnPropertyDescriptor(value.cases, String(index)); return d?.enumerable && Object.hasOwn(d, 'value'); })) return null;
    const cases = value.cases.map((item, index) => {
      const scenario = scenarios[index];
      if (keys(item, ['scenario', 'status']) && item.scenario === scenario && item.status === 'unavailable') return { scenario, status: 'unavailable' };
      const baseKeys = ['scenario', 'status', 'stage', 'startup', 'cleanup', 'recordedGroups', 'reason'];
      const hasDetail = keys(item, [...baseKeys, 'settlementDetail']);
      if (!(hasDetail || keys(item, baseKeys)) ||
          item.scenario !== scenario || item.status !== 'observed' ||
          !['preparation', 'childstartup', 'body', 'settlement', 'result', 'unknown'].includes(item.stage) ||
          !['typed-marker', 'qualifying-suite-load', 'unattributed', 'unavailable'].includes(item.startup) ||
          !['confirmed', 'unknown'].includes(item.cleanup) || !['none-recorded', 'some-recorded'].includes(item.recordedGroups) ||
          !Object.values(BOUNDARY_REASONS).includes(item.reason)) return null;
      const detail = hasDetail && item.stage === 'settlement' ? parseSettlementDetail(item.settlementDetail) : null;
      if (hasDetail && !detail) return null;
      return { scenario, status: 'observed', stage: item.stage, startup: item.startup, cleanup: item.cleanup,
        recordedGroups: item.recordedGroups, reason: item.reason, ...(detail ? { settlementDetail: detail } : {}) };
    });
    return cases.some(item => !item) ? null : { version: 1, authority: false, cases };
  } catch (_) { return null; }
}

function nativeBoundary(value) {
  const { scenario, startup, stage, category, root, termination, witness, settlement } = value;
  if (typeof scenario !== 'string' || !Object.hasOwn(NATIVE_CASES, scenario) || !['registered', 'observed'].includes(root) ||
      termination !== 'called' || witness !== 'closed' || settlement !== 'confirmed') return null;
  const validStartup = startup === 'marker' ? MARKER_STAGES.includes(stage) && MARKER_CATEGORIES.includes(category)
    : category === 'unknown' && (startup === 'suite-load' && stage === 'suite-load' ||
      startup === 'unattributed' && stage === 'unknown');
  if (!validStartup) return null;
  return { scenario, startup, stage, category, root, termination, witness, settlement };
}

function parseNativeBoundary(value) {
  return keys(value, NATIVE_BOUNDARY_KEYS) ? nativeBoundary(value) : null;
}

function parseNativeAttachment(value, root) {
  if (!keys(value, [...NATIVE_BOUNDARY_KEYS, 'version', 'snapshotDigest', 'candidateTree', 'sourceDigest', 'testSha256']) ||
      value.version !== 1 || value.snapshotDigest !== snapshotDigest(root) ||
      typeof value.candidateTree !== 'string' || !TREE.test(value.candidateTree) ||
      ![value.sourceDigest, value.testSha256].every(hash => typeof hash === 'string' && HASH.test(hash))) return null;
  const boundary = nativeBoundary(value);
  return boundary && { ...boundary, version: 1, snapshotDigest: value.snapshotDigest,
    candidateTree: value.candidateTree, sourceDigest: value.sourceDigest, testSha256: value.testSha256 };
}

function parseNativeList(value, parse) {
  if (!Array.isArray(value) || value.length < 1 || value.length > 2 ||
      Reflect.ownKeys(value).length !== value.length + 1) return null;
  const parsed = [];
  for (let i = 0; i < value.length; i++) {
    const descriptor = Object.getOwnPropertyDescriptor(value, String(i));
    const item = descriptor?.enumerable && Object.hasOwn(descriptor, 'value') ? parse(descriptor.value) : null;
    if (!item || parsed.some(previous => previous.scenario === item.scenario)) return null;
    parsed.push(item);
  }
  return parsed.sort((a, b) => a.scenario.localeCompare(b.scenario));
}

function projectNativeStartup(report, root) {
  if (report?.success !== false || report.wasInterrupted !== false || !Array.isArray(report.testResults) ||
      !Number.isSafeInteger(report.numTotalTests) || !Number.isSafeInteger(report.numFailedTests) ||
      report.numFailedTests < 1 || report.numTotalTests < report.numFailedTests) return null;
  const suiteName = path.join(root, NATIVE_FILE);
  const seen = new Set();
  const observed = [];
  let nativeSuite = false;
  for (const suite of report.testResults) {
    const exactSuite = suite?.name === suiteName;
    if (exactSuite) {
      if (nativeSuite || suite.status !== 'failed' || !Array.isArray(suite.assertionResults)) return null;
      nativeSuite = true;
    }
    for (const row of Array.isArray(suite?.assertionResults) ? suite.assertionResults : []) {
      const details = row?.failureDetails;
      if (exactSuite && typeof row?.fullName === 'string') {
        if (seen.has(row.fullName)) return null;
        seen.add(row.fullName);
      }
      if (!Array.isArray(details) || !details.some(item => item && Object.hasOwn(item, NATIVE_FIELD))) continue;
      if (!exactSuite || row.status !== 'failed' || details.length !== 2 || !details[0] ||
          typeof details[0] !== 'object' || Array.isArray(details[0]) || Object.hasOwn(details[0], NATIVE_FIELD) ||
          !keys(details[1], ['message', NATIVE_FIELD]) || details[1].message !== ADVISORY ||
          !Array.isArray(row.failureMessages) || row.failureMessages.length !== 2 ||
          typeof row.failureMessages[0] !== 'string' || !row.failureMessages[0] || row.failureMessages[1] !== ADVISORY) return null;
      const observation = parseNativeAttachment(details[1][NATIVE_FIELD], root);
      if (!observation || row.fullName !== nativeCaseName(observation.scenario) || observed.length >= 2) return null;
      observed.push(observation);
    }
  }
  return observed.length <= report.numFailedTests ? parseNativeList(observed, item => item) : null;
}

function nativeDiagnosticCases(report, root) {
  const suites = report?.testResults;
  if (!Array.isArray(suites) || suites.length !== 1) return null;
  const [suite] = suites;
  const rows = suite?.assertionResults;
  if (suite?.name !== path.join(root, NATIVE_FILE) ||
      suite.status !== 'failed' || report.success !== false || report.wasInterrupted !== false ||
      report.numRuntimeErrorTestSuites !== 0 || !Array.isArray(rows) || rows.length !== report.numTotalTests) return null;
  const cases = new Map();
  let failed = 0;
  for (const row of rows) {
    if (typeof row?.fullName !== 'string' || !row.fullName || cases.has(row.fullName) ||
        !['passed', 'failed'].includes(row.status) || !Array.isArray(row.failureDetails) ||
        !Array.isArray(row.failureMessages) || row.failureDetails.length !== row.failureMessages.length ||
        (row.status === 'passed') !== (row.failureMessages.length === 0) ||
        row.failureMessages.some(message => typeof message !== 'string' || !message)) return null;
    cases.set(row.fullName, row);
    if (row.status === 'failed') failed++;
  }
  return failed > 0 && failed === report.numFailedTests ? cases : null;
}

function hasNativeAdvisory(row) {
  return row.failureMessages.includes(ADVISORY) ||
    row.failureDetails.some(item => item && (Object.hasOwn(item, NATIVE_FIELD) || item.message === ADVISORY));
}

function projectDiagnosticNativeStartup(report, root, source) {
  const cases = nativeDiagnosticCases(report, root);
  if (!cases || !source) return unavailableNativeStartup;
  const native = projectNativeStartup(report, root);
  const advisoryRows = [...cases.values()].filter(hasNativeAdvisory).length;
  if (native && native.length === advisoryRows) {
    const bound = native.every(item => item.candidateTree === source.candidateTree &&
      item.sourceDigest === source.sourceDigest && item.testSha256 === source.testSha256);
    return bound ? { status: 'observed', authority: false, observations: native.map(nativeBoundary) } : unavailableNativeStartup;
  }
  // No second line on a failed pinned case cannot distinguish ordinary failure
  // from unavailable witness, saturation, or unknown nested settlement.
  return advisoryRows === 0 && Object.keys(NATIVE_CASES).every(scenario => cases.get(nativeCaseName(scenario))?.status === 'passed')
    ? { status: 'not-observed', authority: false } : unavailableNativeStartup;
}

function parseDiagnosticNativeStartup(value) {
  const observations = keys(value, ['status', 'authority', 'observations']) && value.status === 'observed' &&
    value.authority === false && parseNativeList(value.observations, parseNativeBoundary);
  if (observations) return { status: 'observed', authority: false, observations };
  if (keys(value, ['status', 'authority']) && value.status === 'not-observed' && value.authority === false) {
    return { status: 'not-observed', authority: false };
  }
  return unavailableNativeStartup;
}

function serializeJestEvidence(jest, native) {
  if (!native) return jest && JSON.stringify(jest);
  const bytes = JSON.stringify({ version: 2, jest, native });
  return Buffer.byteLength(bytes) <= MAX_BYTES ? bytes : jest && JSON.stringify(jest);
}

function isJestRecurrenceFile(file) {
  return typeof file === 'string' && file.length < 240 &&
    /^[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)+$/.test(file) &&
    file.split('/')[0] === 'tests' && !file.split('/').some(part => part === '.' || part === '..');
}

function parseJestRecurrence(value) {
  try {
    if (!keys(value, ['version', 'seed', 'observed', 'omitted', 'cases']) ||
        value.version !== 1 || value.seed !== '42' ||
        !Number.isSafeInteger(value.observed) || value.observed < 0 ||
        !Number.isSafeInteger(value.omitted) || value.omitted < 0 ||
        !Array.isArray(value.cases) || value.cases.length > MAX_CASES ||
        value.observed !== value.omitted + value.cases.length ||
        Buffer.byteLength(JSON.stringify(value)) > MAX_BYTES) return null;
    const seen = new Set();
    for (const item of value.cases) {
      if (!keys(item, ['id', 'file', 'status']) || typeof item.id !== 'string' ||
          !/^[a-f0-9]{64}$/.test(item.id) || seen.has(item.id) ||
          !isJestRecurrenceFile(item.file) || !['passed', 'failed'].includes(item.status)) return null;
      seen.add(item.id);
    }
    return { version: 1, seed: '42', observed: value.observed, omitted: value.omitted,
      cases: value.cases.map(({ id, file, status }) => ({ id, file, status })) };
  } catch (_) { return null; }
}

function projectJestRecurrence(report) {
  const counts = new Map();
  const candidates = report.testCases.map(test => {
    if (typeof test?.testId !== 'string') return null;
    const id = createHash('sha256').update(test.testId).digest('hex');
    counts.set(id, (counts.get(id) || 0) + 1);
    const separator = test.testId.indexOf('::');
    return { id, file: separator > 0 ? test.testId.slice(0, separator) : '', status: test.status,
      incomplete: test.incompleteIdentity === true || separator < 1 || separator + 2 === test.testId.length };
  });
  const cases = candidates.filter(item => item && !item.incomplete && counts.get(item.id) === 1 &&
    isJestRecurrenceFile(item.file) && ['failed', 'passed'].includes(item.status))
    .sort((a, b) => (a.status === 'failed' ? 0 : 1) - (b.status === 'failed' ? 0 : 1))
    .slice(0, MAX_CASES).map(({ id, file, status }) => ({ id, file, status }));
  const value = { version: 1, seed: '42', observed: report.testCases.length,
    omitted: report.testCases.length - cases.length, cases };
  let bytes = Buffer.byteLength(JSON.stringify(value));
  while (cases.length && bytes > MAX_BYTES) {
    const previousDigits = String(value.omitted).length;
    bytes -= Buffer.byteLength(JSON.stringify(cases.pop())) + (cases.length ? 1 : 0);
    value.omitted++;
    bytes += String(value.omitted).length - previousDigits;
  }
  return parseJestRecurrence(value);
}

function safeDirectory(directory, privateMode, exactMode) {
  const stat = fs.lstatSync(directory);
  return stat.isDirectory() && !stat.isSymbolicLink() && stat.uid === process.getuid() &&
    !(stat.mode & (privateMode ? 0o077 : 0o022)) && (exactMode === undefined || (stat.mode & 0o7777) === exactMode) &&
    fs.realpathSync(directory) === directory;
}

function readPrivate(file, limit, exactMode) {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.uid !== process.getuid() || (stat.mode & 0o077) ||
        stat.nlink !== 1 || stat.size > limit || exactMode !== undefined && (stat.mode & 0o7777) !== exactMode) return null;
    const buffer = Buffer.alloc(stat.size + 1);
    let length = 0, count;
    while (length < buffer.length && (count = fs.readSync(fd, buffer, length, buffer.length - length, null)) > 0) length += count;
    const matches = other => ['dev', 'ino', 'size', 'mode', 'uid', 'nlink', 'mtimeMs', 'ctimeMs'].every(key => other[key] === stat[key]);
    if (length !== stat.size || !matches(fs.fstatSync(fd)) || !matches(fs.lstatSync(file))) return null;
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, length)));
  } finally { fs.closeSync(fd); }
}

function nativeDiagnosticBinding(root, env) {
  try {
    const parent = path.dirname(root), file = path.join(parent, 'python-source.json');
    if (path.basename(root) !== 'checkout' || env.EX02_PYTHON_SNAPSHOT !== file ||
        !safeDirectory(root, true, 0o700) || !safeDirectory(parent, true, 0o700)) return null;
    const value = readPrivate(file, 4096, 0o600);
    return keys(value, ['version', 'root', 'origin', 'tree']) && value.version === 1 && value.root === root &&
      typeof value.origin === 'string' && path.isAbsolute(value.origin) && path.resolve(value.origin) === value.origin &&
      value.origin !== root && typeof value.tree === 'string' && TREE.test(value.tree)
      ? { tree: value.tree, origin: value.origin } : null;
  } catch (_) { return null; }
}

function readJestEvidence(snapshot, candidate) {
  try {
    if (typeof snapshot !== 'string' || !path.isAbsolute(snapshot) || path.resolve(snapshot) !== snapshot ||
        !safeDirectory(snapshot, false)) return null;
    const scratch = path.join(snapshot, '.local-ci-tmp');
    if (!safeDirectory(scratch, true)) return null;
    const pointer = readPrivate(path.join(scratch, 'gate-native-jest.json'), 4096);
    if (!keys(pointer, ['version', 'directory']) || pointer.version !== 1 ||
        typeof pointer.directory !== 'string' || !/^node-coverage-[A-Za-z0-9_-]+$/.test(pointer.directory)) return null;
    const directory = path.join(scratch, pointer.directory);
    if (!safeDirectory(directory, true)) return null;
    const value = readPrivate(path.join(directory, 'native-jest-recurrence.json'), MAX_BYTES);
    if (!keys(value, ['version', 'jest', 'native']) || value.version !== 2) return { jest: parseJestRecurrence(value), native: null };
    const native = parseNativeList(value.native, item => parseNativeAttachment(item, snapshot));
    const expected = candidate?.entries?.find(entry => entry.path === NATIVE_FILE)?.sha256;
    const bound = native?.every(item => item.candidateTree === candidate?.candidateTree &&
      item.sourceDigest === candidate?.sourceDigest && item.testSha256 === expected);
    return { jest: parseJestRecurrence(value.jest), native: bound ? native.map(nativeBoundary) : null };
  } catch (_) { return null; }
}

function readJestRecurrence(snapshot) { return readJestEvidence(snapshot)?.jest ?? null; }

module.exports = { parseJestRecurrence, readJestRecurrence, projectJestRecurrence, isJestRecurrenceFile,
  NATIVE_FILE, ADVISORY, NATIVE_FIELD, NATIVE_CASES, nativeCaseName, snapshotDigest, parseNativeAttachment,
   parseNativeBoundary, parseNativeList, projectNativeStartup, serializeJestEvidence, readJestEvidence,
   exactNativeStartupDiagnostic, nativeDiagnosticBinding, unavailableNativeStartup, projectDiagnosticNativeStartup,
   parseDiagnosticNativeStartup, projectDiagnosticFailureBoundary, parseDiagnosticFailureBoundary };
