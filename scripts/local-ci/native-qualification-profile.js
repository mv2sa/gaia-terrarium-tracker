'use strict';

const fs = require('fs');
const path = require('path');
const { performance } = require('perf_hooks');
const { spawn } = require('child_process');
const { commandIdentity } = require('./command-manifest');
const { spawnCommand, laneTmpDir, validResult } = require('./lane-runner');
const { prepareScratch, buildCommandEnv, tmpScratchDir } = require('./scratch-env');
const { PREFLIGHT_TEST_FILES } = require('./delivery-preflight-profile');

const DEFAULT_DIAGNOSTIC_MODE = 'diagnostic-native-closeout-v2';
const BROWSER_NODE_DIAGNOSTIC_MODE = 'diagnostic-browser-node-v1';
// Internal wrapper protocol only; never a Jest or snapshot exit status.
const HANDLED_NATIVE_FAILURE_EXIT = 86;

const DIAGNOSTIC_MODES = Object.freeze([
  'diagnostic-native-closeout-v2',
  'diagnostic-native-cohort-v1',
  'diagnostic-native-companions-v1'
]);

const DIAGNOSTIC_MODE_FILES = Object.freeze({
  'diagnostic-native-closeout-v2': Object.freeze([
    'tests/delivery-project-closeout-v2-native.test.js'
  ]),
  'diagnostic-native-cohort-v1': Object.freeze([
    'tests/delivery-project-closeout-v2-native.test.js',
    'tests/observation-lock-multiprocess.test.js',
    'tests/restore-atomic-publication.test.js',
    'tests/keeper-ai-owner-acceptance.test.js'
  ]),
  'diagnostic-native-companions-v1': Object.freeze([
    'tests/observation-lock-multiprocess.test.js',
    'tests/restore-atomic-publication.test.js',
    'tests/keeper-ai-owner-acceptance.test.js'
  ]),
  [BROWSER_NODE_DIAGNOSTIC_MODE]: Object.freeze([...PREFLIGHT_TEST_FILES].sort())
});

const REGISTERED_JEST_DIAGNOSTIC_MODES = Object.freeze([...DIAGNOSTIC_MODES, BROWSER_NODE_DIAGNOSTIC_MODE]);

function isRegisteredJestDiagnosticMode(mode) {
  return REGISTERED_JEST_DIAGNOSTIC_MODES.includes(mode) && Array.isArray(DIAGNOSTIC_MODE_FILES[mode]);
}

const DIAGNOSTIC_MODE_CRITICAL_POSITIVE = Object.freeze({
  'diagnostic-native-cohort-v1': Object.freeze({
    file: 'tests/delivery-project-closeout-v2-native.test.js',
    fullName: 'project-closeout-v2 native public and hook composition public CLI/worker runs the real six-command snapshot, then a witnessed Git hook admits local-bare transport'
  })
});

function buildDiagnosticCommand(mode) {
  if (!DIAGNOSTIC_MODES.includes(mode)) throw new Error('INVALID_DIAGNOSTIC_MODE');
  const files = DIAGNOSTIC_MODE_FILES[mode];
  if (!files) {
    throw new Error('INVALID_DIAGNOSTIC_MODE');
  }
  const entry = mode === DEFAULT_DIAGNOSTIC_MODE
    ? "const n=require('./scripts/local-ci/node-tests');n.runInstrumentedDiagnostic({rootDir:process.cwd(),files:" +
      JSON.stringify(files) + `,nativeMode:${JSON.stringify(mode)}}).then(r=>{process.exitCode=r.exitCode},e=>{process.exitCode=n.isHandledNativeFailure(e)?n.HANDLED_NATIVE_FAILURE_EXIT:1})`
    : "require('./scripts/local-ci/node-tests').runInstrumentedDiagnostic({rootDir:process.cwd(),files:" +
      JSON.stringify(files) + `,nativeMode:${JSON.stringify(mode)}}).then(r=>{process.exitCode=r.exitCode},()=>{process.exitCode=1})`;
  return Object.freeze({
    id: mode,
    stage: 'node',
    run: Object.freeze({ cmd: 'node', args: Object.freeze(['-e', entry]) })
  });
}

const DIAGNOSTIC_COMMANDS = Object.freeze(
  Object.fromEntries(DIAGNOSTIC_MODES.map(mode => [mode, Object.freeze([commandIdentity(buildDiagnosticCommand(mode))])]))
);

const ALLOWED_RESULT_KEYS = Object.freeze(new Set([
  'commands',
  'results',
  'wallTimeMs',
  'fullRun',
  'receiptPublished',
  'authority',
  'selectedCoverageOnly'
]));

const ALLOWED_ITEM_KEYS = Object.freeze(new Set([
  'id',
  'status',
  'exitCode',
  'signal',
  'durationMs'
]));

const ALLOWED_MEASUREMENT_KEYS = Object.freeze(new Set([
  'version',
  'mode',
  'monotonicStartMs',
  'endMs',
  'durationMs',
  'status',
  'exitCode',
  'signal',
  'hostIoPressure',
  'coordinatorCpu'
]));

function readIoPressure() {
  try {
    const text = fs.readFileSync('/proc/pressure/io', 'utf8');
    const someMatch = text.match(/some\s+.*?total=(\d+)/);
    const fullMatch = text.match(/full\s+.*?total=(\d+)/);
    const someTotal = someMatch ? Number(someMatch[1]) : null;
    const fullTotal = fullMatch ? Number(fullMatch[1]) : null;
    return {
      someTotal: Number.isFinite(someTotal) ? someTotal : null,
      fullTotal: Number.isFinite(fullTotal) ? fullTotal : null
    };
  } catch (_) {
    return { someTotal: null, fullTotal: null };
  }
}

function readCoordinatorCpu() {
  try {
    const usage = process.resourceUsage();
    return {
      userCpu: Number.isFinite(usage.userCPUTime) ? usage.userCPUTime : null,
      systemCpu: Number.isFinite(usage.systemCPUTime) ? usage.systemCPUTime : null
    };
  } catch (_) {
    return { userCpu: null, systemCpu: null };
  }
}

function validateNativeDiagnosticResult(result, mode = DEFAULT_DIAGNOSTIC_MODE) {
  if (!result || typeof result !== 'object' || Array.isArray(result)) {
    throw new Error('Invalid diagnostic result: expected object.');
  }
  for (const key of Object.keys(result)) {
    if (!ALLOWED_RESULT_KEYS.has(key)) {
      throw new Error('Invalid diagnostic result: unexpected key.');
    }
  }
  if (
    result.fullRun !== false ||
    result.receiptPublished !== false ||
    result.authority !== false ||
    result.selectedCoverageOnly !== true
  ) {
    throw new Error('Invalid diagnostic result: flag mismatch.');
  }
  if (!Number.isFinite(result.wallTimeMs) || result.wallTimeMs < 0) {
    throw new Error('Invalid diagnostic result: invalid wallTimeMs.');
  }
  const expectedCommands = DIAGNOSTIC_COMMANDS[mode];
  if (!expectedCommands) {
    throw new Error('Invalid diagnostic result: unrecognized mode.');
  }
  if (!Array.isArray(result.commands) || result.commands.length !== 1 || result.commands[0] !== expectedCommands[0]) {
    throw new Error('Invalid diagnostic result: commands mismatch.');
  }
  if (!Array.isArray(result.results) || result.results.length !== 1) {
    throw new Error('Invalid diagnostic result: results array must contain exactly 1 entry.');
  }
  const item = result.results[0];
  if (!item || typeof item !== 'object' || Array.isArray(item)) {
    throw new Error('Invalid diagnostic result: item must be object.');
  }
  for (const key of Object.keys(item)) {
    if (!ALLOWED_ITEM_KEYS.has(key)) {
      throw new Error('Invalid diagnostic result: unexpected item key.');
    }
  }
  if (
    item.id !== mode ||
    item.status !== 'pass' ||
    item.exitCode !== 0 ||
    item.signal !== null ||
    !Number.isFinite(item.durationMs) ||
    item.durationMs < 0
  ) {
    throw new Error('Invalid diagnostic result: item attributes mismatch.');
  }
  return true;
}

function validateSchedulingMeasurement(measurement, expectedMode) {
  if (!measurement || typeof measurement !== 'object' || Array.isArray(measurement)) {
    throw new Error('Invalid measurement: expected object.');
  }
  for (const key of Object.keys(measurement)) {
    if (!ALLOWED_MEASUREMENT_KEYS.has(key)) {
      throw new Error('Invalid measurement: unexpected key.');
    }
  }
  if (measurement.version !== 1) {
    throw new Error('Invalid measurement: version mismatch.');
  }
  if (!DIAGNOSTIC_MODES.includes(measurement.mode)) {
    throw new Error('Invalid measurement: mode unrecognized.');
  }
  if (expectedMode !== undefined && measurement.mode !== expectedMode) throw new Error('Invalid measurement: mode mismatch.');
  if (!Number.isFinite(measurement.monotonicStartMs) || measurement.monotonicStartMs < 0) {
    throw new Error('Invalid measurement: invalid monotonicStartMs.');
  }
  if (!Number.isFinite(measurement.endMs) || measurement.endMs < measurement.monotonicStartMs) {
    throw new Error('Invalid measurement: invalid endMs.');
  }
  if (!Number.isFinite(measurement.durationMs) || measurement.durationMs < 0) {
    throw new Error('Invalid measurement: invalid durationMs.');
  }
  if (Math.abs(measurement.durationMs - (measurement.endMs - measurement.monotonicStartMs)) > 0.001) {
    throw new Error('Invalid measurement: duration mismatch.');
  }
  if (!['pass', 'fail', 'failed', 'warn', 'error'].includes(measurement.status)) {
    throw new Error('Invalid measurement: invalid status.');
  }
  if (measurement.exitCode !== null && (!Number.isSafeInteger(measurement.exitCode) || measurement.exitCode < 0 || measurement.exitCode > 255)) {
    throw new Error('Invalid measurement: invalid exitCode.');
  }
  if (measurement.signal !== null && (typeof measurement.signal !== 'string' ||
      !Object.hasOwn(require('os').constants.signals, measurement.signal))) {
    throw new Error('Invalid measurement: invalid signal.');
  }
  if (measurement.status === 'pass' && (measurement.exitCode !== 0 || measurement.signal !== null)) {
    throw new Error('Invalid measurement: outcome mismatch.');
  }
  for (const group of ['hostIoPressure', 'coordinatorCpu']) {
    const val = measurement[group];
    if (!val || typeof val !== 'object' || Array.isArray(val) || Object.keys(val).sort().join(',') !== 'after,before') {
      throw new Error(`Invalid measurement: invalid ${group}.`);
    }
    for (const phase of ['before', 'after']) {
      const pVal = val[phase];
      const keys = group === 'hostIoPressure' ? ['someTotal', 'fullTotal'] : ['userCpu', 'systemCpu'];
      if (!pVal || typeof pVal !== 'object' || Array.isArray(pVal) ||
          Object.keys(pVal).sort().join(',') !== [...keys].sort().join(',')) {
        throw new Error(`Invalid measurement: invalid ${group} ${phase}.`);
      }
      for (const key of keys) {
        if (pVal[key] !== null && (!Number.isFinite(pVal[key]) || pVal[key] < 0)) {
          throw new Error('Invalid measurement: invalid counter.');
        }
        if (phase === 'after' && pVal[key] !== null && val.before[key] !== null && pVal[key] < val.before[key]) {
          throw new Error('Invalid measurement: counter regression.');
        }
      }
    }
  }
  return true;
}

async function executeNativeQualificationDiagnostic({
  cwd = process.cwd(),
  baseEnv = process.env,
  signal,
  mode = DEFAULT_DIAGNOSTIC_MODE,
  runCommandImpl = spawnCommand,
  internalTerminal = false,
  now = () => performance.now()
} = {}) {
  if (!DIAGNOSTIC_MODES.includes(mode)) {
    throw new Error('INVALID_DIAGNOSTIC_MODE');
  }

  const reportSlot = path.join(cwd, '.local-ci-tmp/delivery-diagnostic-report.json');
  if (fs.existsSync(reportSlot)) {
    throw new Error('NATIVE_DIAGNOSTIC_REPORT_SLOT_OCCUPIED');
  }

  const measurementSlot = path.join(cwd, '.local-ci-tmp/native-scheduling-measurement.json');
  if (fs.existsSync(measurementSlot)) {
    throw new Error('NATIVE_SCHEDULING_MEASUREMENT_SLOT_OCCUPIED');
  }

  const profileCommand = buildDiagnosticCommand(mode);
  const beforePressure = readIoPressure();
  const beforeCpu = readCoordinatorCpu();
  const start = now();

  const check = () => { if (signal?.aborted) throw new Error('NATIVE_DIAGNOSTIC_CANCELLED'); };
  check();
  prepareScratch({ opts: { root: cwd } });
  const env = buildCommandEnv(profileCommand, { baseEnv, opts: { root: cwd } });
  env.TMPDIR = laneTmpDir(tmpScratchDir({ root: cwd }), mode);
  fs.mkdirSync(env.TMPDIR, { recursive: true, mode: 0o700 });
  if (env.HOME) fs.mkdirSync(env.HOME, { recursive: true, mode: 0o700 });
  check();

  let commandResult = null;
  let executionError = null;

  try {
    commandResult = await runCommandImpl(profileCommand, {
      cwd: path.resolve(cwd),
      env,
      out: { write: () => true },
      inherit: false,
      nowImpl: now,
      signal,
      spawnImpl: (command, args, options) => spawn(command, args, { ...options, signal })
    });
  } catch (err) {
    executionError = err;
  }

  const end = now();
  const afterPressure = readIoPressure();
  const afterCpu = readCoordinatorCpu();

  const measurement = {
    version: 1,
    mode,
    monotonicStartMs: Math.max(0, start),
    endMs: Math.max(start, end),
    durationMs: Math.max(0, end - start),
    status: commandResult?.status || 'error',
    exitCode: Number.isSafeInteger(commandResult?.exitCode) ? commandResult.exitCode : null,
    signal: typeof commandResult?.signal === 'string' ? commandResult.signal : null,
    hostIoPressure: { before: beforePressure, after: afterPressure },
    coordinatorCpu: { before: beforeCpu, after: afterCpu }
  };

  validateSchedulingMeasurement(measurement, mode);
  fs.mkdirSync(path.dirname(measurementSlot), { recursive: true, mode: 0o700 });
  fs.writeFileSync(measurementSlot, JSON.stringify(measurement, null, 2) + '\n', { flag: 'wx', mode: 0o600 });

  if (executionError) {
    throw executionError;
  }

  check();
  if (internalTerminal === true && mode === DEFAULT_DIAGNOSTIC_MODE && runCommandImpl === spawnCommand &&
      validResult(profileCommand, commandResult) && commandResult.status === 'fail' &&
      commandResult.exitCode === HANDLED_NATIVE_FAILURE_EXIT && commandResult.signal === null &&
      !commandResult.error && !commandResult.cleanupUnknown && !commandResult.timedOut && !commandResult.cancelled) {
    const { readHandledReport, FRAME } = require('./native-diagnostic-terminal');
    readHandledReport(cwd);
    check();
    return FRAME;
  }
  if (
    !validResult(profileCommand, commandResult) ||
    commandResult.status !== 'pass' ||
    commandResult.exitCode !== 0 ||
    commandResult.signal !== null
  ) {
    throw new Error('NATIVE_DIAGNOSTIC_COMMAND_FAILED');
  }

  const diagnosticResult = {
    commands: [...DIAGNOSTIC_COMMANDS[mode]],
    results: [{
      id: mode,
      status: 'pass',
      exitCode: 0,
      signal: null,
      durationMs: Math.max(0, commandResult.durationMs)
    }],
    wallTimeMs: Math.max(0, end - start),
    fullRun: false,
    receiptPublished: false,
    authority: false,
    selectedCoverageOnly: true
  };

  validateNativeDiagnosticResult(diagnosticResult, mode);
  return diagnosticResult;
}

module.exports = {
  DEFAULT_DIAGNOSTIC_MODE,
  BROWSER_NODE_DIAGNOSTIC_MODE,
  HANDLED_NATIVE_FAILURE_EXIT,
  DIAGNOSTIC_MODES,
  REGISTERED_JEST_DIAGNOSTIC_MODES,
  isRegisteredJestDiagnosticMode,
  DIAGNOSTIC_MODE_FILES,
  DIAGNOSTIC_MODE_CRITICAL_POSITIVE,
  DIAGNOSTIC_COMMANDS,
  buildDiagnosticCommand,
  executeNativeQualificationDiagnostic,
  validateNativeDiagnosticResult,
  validateSchedulingMeasurement,
  readIoPressure,
  readCoordinatorCpu
};
