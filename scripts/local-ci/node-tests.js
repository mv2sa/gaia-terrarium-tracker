#!/usr/bin/env node
'use strict';

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { randomUUID, createHash } = require('crypto');
const { createCoverageMap } = require('istanbul-lib-coverage');
const { createDiagnosticRetention } = require('./diagnostic-retention');
const { COVERAGE_POLICY, EXPANDED_COVERAGE_GLOBS, evaluateCoverage } = require('./node-coverage');
const { coverageInventory } = require('./node-coverage-inventory');
const { parseTestReport } = require('../detect-flaky-tests');
const { projectJestSuiteTimings, suiteTimingEnvelope } = require('./jest-suite-timings');
const { NATIVE_FILE, projectJestRecurrence, projectNativeStartup, serializeJestEvidence, exactNativeStartupDiagnostic,
  nativeDiagnosticBinding, projectDiagnosticNativeStartup, unavailableNativeStartup,
  projectDiagnosticFailureBoundary } = require('./recurrence-jest');
const { safeTestReport, diagnosticReproduction, FAILURE_CATEGORIES, SELECTED_NODE_INVENTORY_MODE } = require('./diagnostic-report');
const { DIAGNOSTIC_MODE_FILES, DIAGNOSTIC_MODE_CRITICAL_POSITIVE, BROWSER_NODE_DIAGNOSTIC_MODE,
  HANDLED_NATIVE_FAILURE_EXIT, isRegisteredJestDiagnosticMode } = require('./native-qualification-profile');

const FULL_JEST_WORKERS = 6;
const DIAGNOSTIC_JEST_WORKERS = 4;
const NATIVE_SEED = 42;
const handledNativeFailures = new WeakSet();
const isHandledNativeFailure = error => error instanceof Error && handledNativeFailures.has(error);

function completeFailedNativeReport(raw, root) {
  const suites = raw?.testResults;
  if (raw?.success !== false || raw.wasInterrupted !== false || raw.numRuntimeErrorTestSuites !== 0 ||
      !Array.isArray(suites) || suites.length !== 1 || suites[0]?.name !== path.join(root, NATIVE_FILE) ||
      suites[0].status !== 'failed' || !Array.isArray(suites[0].assertionResults)) return false;
  const rows = suites[0].assertionResults, names = new Set();
  for (const row of rows) {
    if (typeof row?.fullName !== 'string' || !row.fullName || names.has(row.fullName) ||
        !['passed', 'failed'].includes(row.status) || !Array.isArray(row.failureMessages) ||
        !Array.isArray(row.failureDetails) || row.failureMessages.length !== row.failureDetails.length ||
        (row.status === 'passed') !== (row.failureMessages.length === 0) ||
        row.failureMessages.some(message => typeof message !== 'string' || !message)) return false;
    names.add(row.fullName);
  }
  const failed = rows.filter(row => row.status === 'failed').length;
  return failed > 0 && raw.numTotalTests === rows.length && raw.numFailedTests === failed;
}

// Share instrumentation; only a complete corpus uses the full scheduling policy.
function instrumentedArguments(jestBin, args, runDir, { full = false, testLocationInResults = false } = {}) {
  const scheduling = full
    ? [`--maxWorkers=${FULL_JEST_WORKERS}`, `--testSequencer=${require.resolve('./jest-full-sequencer')}`]
    : [`--maxWorkers=${DIAGNOSTIC_JEST_WORKERS}`];
  return [jestBin, ...args, ...scheduling, '--coverage', '--coverageProvider=babel',
    `--collectCoverageFrom=${JSON.stringify(EXPANDED_COVERAGE_GLOBS)}`, '--coverageThreshold={}',
    `--coverageDirectory=${runDir}`, '--coverageReporters=json', '--coverageReporters=text',
    '--coverageReporters=lcov', '--coverageReporters=clover', '--json',
    `--outputFile=${path.join(runDir, 'native-jest-report.json')}`, `--seed=${NATIVE_SEED}`, '--showSeed',
    ...(testLocationInResults ? ['--testLocationInResults'] : [])];
}

function diagnosticFailureCategory(error, { parsed, signal, mode } = {}) {
  if (FAILURE_CATEGORIES.has(error?.failureCategory)) return error.failureCategory;
  if (signal?.aborted || error?.cancelled) return 'cancelled';
  if (['DIAGNOSTIC_SOURCE_DRIFT', 'DIAGNOSTIC_ORIGIN_DRIFT', 'NATIVE_INVENTORY_SOURCE_DRIFT'].includes(error?.code) ||
      parsed?.error === 'NATIVE_INVENTORY_SOURCE_DRIFT') return 'source-drift';
  if (error?.code === 'DIAGNOSTIC_CHILD_FAILED' || Number.isSafeInteger(error?.exitCode) && error.exitCode !== 0) return 'child-failed';
  if (['DIAGNOSTIC_MAP_INVALID', 'DIAGNOSTIC_MAP_EMPTY', 'DIAGNOSTIC_MAP_INVENTORY_MISMATCH'].includes(error?.code)) return 'coverage-map-inventory';
  if (['DIAGNOSTIC_REPORT_LIMIT', 'BROWSER_NODE_CASE_LIMIT', 'SELECTED_NODE_CASE_LIMIT'].includes(error?.code) ||
      ['BROWSER_NODE_CASE_LIMIT', 'SELECTED_NODE_CASE_LIMIT'].includes(parsed?.error)) return 'report-budget';
  if (parsed?.error || error?.code === 'DIAGNOSTIC_CASE_INVENTORY_INVALID') {
    return [BROWSER_NODE_DIAGNOSTIC_MODE, SELECTED_NODE_INVENTORY_MODE].includes(mode)
      ? 'native-inventory-invalid' : 'unknown-infrastructure';
  }
  return 'unknown-infrastructure';
}

function verifyDiagnosticScratch(root, scratch) {
  const uid = process.getuid();
  let scratchIdentity;
  for (const [directory, privateMode] of [[root, false], [scratch, true]]) {
    const stat = fs.lstatSync(directory);
    if (!stat.isDirectory() || stat.isSymbolicLink() || stat.uid !== uid || fs.realpathSync(directory) !== directory ||
        privateMode && (stat.mode & 0o077)) throw new Error('DIAGNOSTIC_SCRATCH_UNSAFE');
    if (privateMode) scratchIdentity = stat;
  }
  for (let current = root; ; current = path.dirname(current)) {
    const stat = fs.lstatSync(current);
    const stickyTemp = ['/tmp', '/var/tmp'].includes(current) && stat.uid === 0 && (stat.mode & 0o1000);
    if (!stat.isDirectory() || stat.isSymbolicLink() || ![0, uid].includes(stat.uid) ||
        (stat.mode & 0o022) && !stickyTemp || fs.realpathSync(current) !== current) throw new Error('DIAGNOSTIC_SCRATCH_ANCESTRY_UNSAFE');
    if (current === path.dirname(current)) break;
  }
  return scratchIdentity;
}

function saveSafeDiagnosticReport(file, report) {
  const bytes = Buffer.from(JSON.stringify(report));
  if (bytes.length > 128 * 1024) throw new Error('DIAGNOSTIC_REPORT_LIMIT');
  const fd = fs.openSync(file, 'wx', 0o600);
  let identity;
  try {
    const before = fs.fstatSync(fd);
    if (!before.isFile() || before.uid !== process.getuid() || (before.mode & 0o077) || before.nlink !== 1) throw new Error('DIAGNOSTIC_REPORT_UNSAFE');
    identity = { dev: before.dev, ino: before.ino };
    fs.writeFileSync(fd, bytes);
    fs.fsyncSync(fd);
    const after = fs.fstatSync(fd);
    if (after.dev !== before.dev || after.ino !== before.ino || after.size !== bytes.length || after.nlink !== 1) throw new Error('DIAGNOSTIC_REPORT_CHANGED');
  } catch (error) {
    if (identity) {
      try {
        const current = fs.lstatSync(file);
        if (current.dev === identity.dev && current.ino === identity.ino && current.nlink === 1) fs.unlinkSync(file);
      } catch (_) { /* never remove a substituted report */ }
    }
    throw error;
  } finally { fs.closeSync(fd); }
}

function selectedSourceIdentity(root, files) {
  const entries = files.map(file => {
    const fullPath = path.resolve(root, file);
    const relative = path.relative(root, fullPath);
    if (!relative || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) throw new Error('DIAGNOSTIC_SOURCE_PATH_INVALID');
    const stat = fs.lstatSync(fullPath);
    if (!stat.isFile() || stat.isSymbolicLink() || fs.realpathSync(fullPath) !== fullPath) throw new Error('DIAGNOSTIC_SOURCE_INVALID');
    const bytes = fs.readFileSync(fullPath);
    return [file, stat.mode & 0o7777, bytes.length, createHash('sha256').update(bytes).digest('hex')];
  });
  return { identity: createHash('sha256').update(JSON.stringify(entries)).digest('hex'),
    testSha256: entries.length === 1 && entries[0][0] === NATIVE_FILE ? entries[0][3] : null };
}

function diagnosticNativeSource(root, env, before, after, binding) {
  if (!binding || !before?.testSha256 || before.identity !== after?.identity || before.testSha256 !== after.testSha256) return null;
  const current = nativeDiagnosticBinding(root, env);
  if (binding.tree !== current?.tree || binding.origin !== current.origin) return null;
  // The stock binding pins the expected tree. Use the same source observation
  // as the native fixture to verify that tree, the complete source digest, and
  // the selected file bytes (without treating the attachment as a verifier).
  const actual = require('./candidate-inputs').sourceIdentity(root);
  const testSha256 = actual.entries.find(entry => entry.path === NATIVE_FILE)?.sha256;
  return actual.candidateTree === binding.tree && testSha256 === before.testSha256
    ? { candidateTree: actual.candidateTree, sourceDigest: actual.sourceDigest, testSha256 } : null;
}

function nativePositiveStatus(parsed, nativeMode) {
  if (nativeMode === undefined) return undefined;
  const control = DIAGNOSTIC_MODE_CRITICAL_POSITIVE[nativeMode];
  if (!control) return undefined;
  const identity = `${control.file}::${control.fullName}`;
  const matches = (parsed?.testCases || []).filter(test => test?.testId === identity);
  if (matches.length !== 1) return 'missing';
  return matches[0].status === 'passed' ? 'passed'
    : ['failed', 'skipped', 'pending', 'todo'].includes(matches[0].status) ? 'failed' : 'missing';
}

// Internal API only: no wrapper CLI selector enables instrumented partial assurance.
// Output lives in a unique private directory, never conventional reports or receipts.
async function runInstrumentedDiagnostic({ rootDir, files, signal, env = process.env,
  spawn = require('child_process').spawn, jestBin = require.resolve('jest/bin/jest'),
  inspect = () => {}, nativeMode, inventoryMode } = {}) {
  const root = fs.realpathSync(rootDir);
  if (!Array.isArray(files) || !files.length || files.some(file => typeof file !== 'string' ||
    !/^[a-zA-Z0-9_./-]+\.test\.js$/.test(file) || path.isAbsolute(file) || file.split('/').includes('..'))) {
    throw new Error('INVALID_DIAGNOSTIC_FILES');
  }
  if (nativeMode !== undefined && (!isRegisteredJestDiagnosticMode(nativeMode) ||
      JSON.stringify(files) !== JSON.stringify(DIAGNOSTIC_MODE_FILES[nativeMode]))) throw new Error('INVALID_DIAGNOSTIC_NATIVE_MODE');
  const browserNode = nativeMode === BROWSER_NODE_DIAGNOSTIC_MODE;
  if (inventoryMode !== undefined && inventoryMode !== SELECTED_NODE_INVENTORY_MODE ||
      inventoryMode === SELECTED_NODE_INVENTORY_MODE && nativeMode !== undefined) throw new Error('INVALID_DIAGNOSTIC_INVENTORY_MODE');
  const sourceBoundInventoryMode = browserNode ? BROWSER_NODE_DIAGNOSTIC_MODE : inventoryMode;
  const sourceBoundInventory = sourceBoundInventoryMode !== undefined;
  const selectedNode = sourceBoundInventoryMode === SELECTED_NODE_INVENTORY_MODE;
  const repro = diagnosticReproduction(files, nativeMode, selectedNode ? SELECTED_NODE_INVENTORY_MODE : undefined);
  const scratch = safeDirectory(root, '.local-ci-tmp', fs);
  const scratchIdentity = verifyDiagnosticScratch(root, scratch);
  const reportSlot = path.join(scratch, 'delivery-diagnostic-report.json');
  try { fs.lstatSync(reportSlot); throw new Error('DIAGNOSTIC_REPORT_SLOT_OCCUPIED'); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  const runDir = fs.mkdtempSync(path.join(scratch, 'instrumented-diagnostic-'));
  fs.chmodSync(runDir, 0o700);
  const identity = fs.lstatSync(runDir);
  const nativeStartupDiagnostic = exactNativeStartupDiagnostic(nativeMode, files);
  const nativeDiagnosticSlot = nativeStartupDiagnostic ? { mode: nativeMode, directory: runDir,
    runIdentity: identity, scratchIdentity } : undefined;
  const checkAbort = () => { if (signal?.aborted) throw new Error('DIAGNOSTIC_CANCELLED'); };
  let commandStarted = false;
  let sourceBefore = null;
  let sourceAfter = null;
  let expectedBinding = null;
  let failedJest = false;
  let handledFailure = false;
  let execution;
  function persistSafeFailure(error) {
    let parsed = { error: 'MISSING_REPORT', testCases: [] };
    let rawForNative;
    const observe = nativeStartupDiagnostic && failedJest && !signal?.aborted;
    try { parsed = parseTestReport(path.join(runDir, 'native-jest-report.json'), 'jest', files, { root, requireComplete: true,
      ...(sourceBoundInventory ? { inventoryMode: sourceBoundInventoryMode, sourceIdentity: sourceBefore?.identity } : {}),
      ...(observe ? { nativeDiagnosticSlot, observeNativeReport: raw => { rawForNative = raw; } } : {}) }); }
    catch (_) { parsed = { error: 'INVALID_REPORT', testCases: [] }; }
    let after = sourceAfter;
    try { after ||= selectedSourceIdentity(root, files); } catch (_) { after = null; }
    let nativeStartup = nativeStartupDiagnostic ? unavailableNativeStartup : undefined;
    let source = null;
    if (rawForNative && !signal?.aborted) {
      try {
        source = diagnosticNativeSource(root, env, sourceBefore, after, expectedBinding);
        nativeStartup = projectDiagnosticNativeStartup(rawForNative, root, source);
      } catch (_) { /* Advisory source/projection errors do not replace the original diagnostic. */ }
    }
    let nativeFailureBoundary;
    if (source && rawForNative && failedJest && !signal?.aborted && !parsed.error && !parsed.infrastructureFailure &&
        completeFailedNativeReport(rawForNative, root)) {
      try { nativeFailureBoundary = projectDiagnosticFailureBoundary(rawForNative, root, source); }
      catch (_) { /* Optional projection never changes the primary diagnostic. */ }
    }
    const outcome = !commandStarted ? 'not-started' : Number.isSafeInteger(error?.exitCode) ? 'failed' : 'infrastructure-unknown';
    const category = diagnosticFailureCategory(error, { parsed, signal,
      mode: sourceBoundInventoryMode || nativeMode });
    const summary = safeTestReport({ parsed, files, outcome, exitCode: error?.exitCode, signal: error?.signal, repro,
      sourceIdentity: sourceBefore?.identity ?? null, sourceStable: Boolean(sourceBefore && after && sourceBefore.identity === after.identity),
      nativeMode: browserNode ? undefined : nativeMode,
      diagnosticMode: sourceBoundInventoryMode || nativeMode,
      ...(sourceBoundInventory ? { inventoryMode: sourceBoundInventoryMode } : {}),
      criticalPositiveStatus: nativePositiveStatus(parsed, browserNode ? undefined : nativeMode), execution, failureCategory: category,
      nativeStartup: signal?.aborted && nativeStartupDiagnostic ? unavailableNativeStartup : nativeStartup,
      nativeFailureBoundary });
    verifyDiagnosticScratch(root, scratch);
    saveSafeDiagnosticReport(reportSlot, summary);
    handledFailure = Boolean(nativeStartupDiagnostic && failedJest && !signal?.aborted && source &&
      rawForNative && completeFailedNativeReport(rawForNative, root) && !parsed.error && !parsed.infrastructureFailure &&
      summary.outcome === 'failed' && summary.exitCode === 1 && summary.signal === null &&
      summary.failureCategory === 'child-failed' && summary.source?.stable === true &&
      summary.caseInventory?.complete === true && summary.testCases.some(item => item.status === 'failed'));
    return summary;
  }
  const execute = (args, showConfig = false) => new Promise((resolve, reject) => {
    checkAbort();
    const child = spawn(process.execPath, args, { cwd: root, env, signal, stdio: ['ignore', showConfig ? 'pipe' : 'ignore', 'ignore'] });
    let output = '', failure, spawned = false;
    if (nativeStartupDiagnostic && !showConfig) child.once('spawn', () => { spawned = true; });
    child.on('error', () => { failure = new Error('DIAGNOSTIC_CHILD_FAILED'); });
    if (showConfig) child.stdout.on('data', data => {
      output += data;
      if (output.length > 4 * 1024 * 1024) { failure = new Error('DIAGNOSTIC_CONFIG_LIMIT'); child.kill(); }
    });
    child.on('close', (code, childSignal) => {
      if (spawned && !failure && code === 1 && childSignal === null && !signal?.aborted) failedJest = true;
      if (failure || code !== 0 || childSignal) {
        const error = failure || new Error('DIAGNOSTIC_CHILD_FAILED');
        error.exitCode = Number.isSafeInteger(code) ? code : null;
        error.signal = childSignal || null;
        reject(error);
      }
      else resolve(output);
    });
  });
  try {
    checkAbort();
    sourceBefore = selectedSourceIdentity(root, files);
    if (nativeStartupDiagnostic) expectedBinding = nativeDiagnosticBinding(root, env);
    const command = instrumentedArguments(jestBin, ['--runTestsByPath', ...files], runDir,
      { testLocationInResults: sourceBoundInventory });
    const normalized = JSON.parse(await execute([...command, '--showConfig'], true));
    const expectedFiles = coverageInventory(root, fs, normalized, jestBin);
    execution = { maxWorkers: normalized.globalConfig.maxWorkers, observedWorkers: null,
      coverageProvider: normalized.globalConfig.coverageProvider, seed: NATIVE_SEED,
      eligibleSources: expectedFiles.length, coverageEntries: null,
      inventorySha256: createHash('sha256').update(JSON.stringify(expectedFiles)).digest('hex') };
    fs.writeFileSync(path.join(runDir, 'jest-config.json'), JSON.stringify(normalized), { mode: 0o600 });
    fs.writeFileSync(path.join(runDir, 'eligible-sources.json'), JSON.stringify(expectedFiles), { mode: 0o600 });
    commandStarted = true;
    await execute(command);
    checkAbort();
    const parsedReport = parseTestReport(path.join(runDir, 'native-jest-report.json'), 'jest', files, { root, requireComplete: true,
      ...(sourceBoundInventory ? { inventoryMode: sourceBoundInventoryMode, sourceIdentity: sourceBefore.identity } : {}) });
    if (parsedReport.error) {
      const failureCategory = ['BROWSER_NODE_CASE_LIMIT', 'SELECTED_NODE_CASE_LIMIT'].includes(parsedReport.error) ? 'report-budget'
        : parsedReport.error === 'NATIVE_INVENTORY_SOURCE_DRIFT' ? 'source-drift' : 'native-inventory-invalid';
      throw Object.assign(new Error('DIAGNOSTIC_CASE_INVENTORY_INVALID'), { code: parsedReport.error, failureCategory });
    }
    sourceAfter = selectedSourceIdentity(root, files);
    if (sourceBefore.identity !== sourceAfter.identity) throw Object.assign(new Error('DIAGNOSTIC_SOURCE_DRIFT'), {
      code: 'DIAGNOSTIC_SOURCE_DRIFT', failureCategory: 'source-drift' });
    const criticalPositiveStatus = nativePositiveStatus(parsedReport, browserNode ? undefined : nativeMode);
    if (DIAGNOSTIC_MODE_CRITICAL_POSITIVE[nativeMode] && criticalPositiveStatus !== 'passed') throw new Error('DIAGNOSTIC_CRITICAL_POSITIVE_INVALID');
    if (JSON.stringify(expectedFiles) !== JSON.stringify(coverageInventory(root, fs, normalized, jestBin))) {
      throw Object.assign(new Error('DIAGNOSTIC_SOURCE_DRIFT'), {
        code: 'DIAGNOSTIC_SOURCE_DRIFT', failureCategory: 'source-drift' });
    }
    const mapPath = path.join(runDir, 'coverage-final.json');
    let coverageMap;
    try {
      if (!fs.lstatSync(mapPath).isFile() || fs.realpathSync(mapPath) !== mapPath) throw new Error('invalid map path');
      coverageMap = JSON.parse(fs.readFileSync(mapPath, 'utf8'));
    } catch (_) {
      throw Object.assign(new Error('DIAGNOSTIC_MAP_INVALID'), { code: 'DIAGNOSTIC_MAP_INVALID', failureCategory: 'coverage-map-inventory' });
    }
    if (!Object.keys(coverageMap).length) {
      throw Object.assign(new Error('DIAGNOSTIC_MAP_EMPTY'), { code: 'DIAGNOSTIC_MAP_EMPTY', failureCategory: 'coverage-map-inventory' });
    }
    const observedFiles = Object.keys(coverageMap).map(file => path.relative(root, path.resolve(root, file)).split(path.sep).join('/')).sort();
    execution.coverageEntries = observedFiles.length;
    if (JSON.stringify(observedFiles) !== JSON.stringify([...expectedFiles].sort())) {
      throw Object.assign(new Error('DIAGNOSTIC_MAP_INVENTORY_MISMATCH'), {
        code: 'DIAGNOSTIC_MAP_INVENTORY_MISMATCH', failureCategory: 'coverage-map-inventory' });
    }
    // A private inspection callback supports isolated producer proofs, not acceptance.
    await inspect({ normalized, expectedFiles, coverageMap });
    checkAbort();
    const diagnosticReport = safeTestReport({ parsed: parsedReport, files, outcome: 'passed', exitCode: 0, signal: null, repro,
      sourceIdentity: sourceBefore.identity, sourceStable: sourceBefore.identity === sourceAfter.identity,
      nativeMode: browserNode ? undefined : nativeMode,
      diagnosticMode: sourceBoundInventoryMode || nativeMode,
      ...(sourceBoundInventory ? { inventoryMode: sourceBoundInventoryMode } : {}), criticalPositiveStatus, execution });
    if (diagnosticReport.outcome !== 'passed') throw new Error('DIAGNOSTIC_CASE_INVENTORY_INVALID');
    verifyDiagnosticScratch(root, scratch);
    saveSafeDiagnosticReport(reportSlot, diagnosticReport);
    return { exitCode: 0, fullRun: false, receiptPublished: false, authority: false, selectedCoverageOnly: true, diagnosticReport };
  } catch (error) {
    let diagnosticReport = null;
    try { diagnosticReport = persistSafeFailure(error); } catch (_) { /* report retention is unknown; never copy raw Jest output */ }
    const safeError = new Error('DIAGNOSTIC_FAILED');
    safeError.exitCode = Number.isSafeInteger(error?.exitCode) ? error.exitCode : null;
    safeError.signal = typeof error?.signal === 'string' ? error.signal : null;
    safeError.diagnosticReport = diagnosticReport;
    safeError.cancelled = signal?.aborted === true;
    if (handledFailure && !safeError.cancelled) handledNativeFailures.add(safeError);
    throw safeError;
  } finally {
    try { verifyDiagnosticScratch(root, scratch); }
    catch (_) { const error = new Error('DIAGNOSTIC_CLEANUP_OWNERSHIP_LOST'); error.cleanupUnknown = true; throw error; }
    const current = fs.lstatSync(runDir);
    if (!current.isDirectory() || current.isSymbolicLink() || current.dev !== identity.dev || current.ino !== identity.ino) {
      const error = new Error('DIAGNOSTIC_CLEANUP_OWNERSHIP_LOST'); error.cleanupUnknown = true; throw error;
    }
    // Raw Jest JSON and coverage output are temporary only. The outer snapshot
    // coordinator independently supervises its process group before snapshot cleanup.
    fs.rmSync(runDir, { recursive: true, force: true });
  }
}

// Keep only bounded, pseudonymous outcomes. Raw Jest JSON can contain failure
// messages, source excerpts and fixture data and must never be published/retained.
function captureNativeReport({ root, runDir, result, io, logger }) {
  const raw = path.join(runDir, 'native-jest-report.json');
  try {
    let native = null;
    const report = parseTestReport(raw, 'jest', [], { root, projectSuiteTimings: projectJestSuiteTimings,
      observeNativeReport: result.status === 1 && !result.signal && !result.error
        ? parsed => { native = projectNativeStartup(parsed, root); } : undefined });
    const suiteTimings = report.suiteTimings;
    const failed = report.testCases.some(test => test.status === 'failed');
    const incomplete = Boolean(result.error || result.signal || ![0, 1].includes(result.status) || report.error ||
      report.infrastructureFailure || (result.status !== 0 && !failed) || (result.status === 0 && failed));
    // The passive flake ledger has its own existing 200-row/64-KiB projection
    // contract. It is not the selected cohort inventory or acceptance evidence.
    const testCases = report.testCases.slice(-200).map(test => ({
      testId: `jest:${createHash('sha256').update(test.testId).digest('hex')}`,
      status: test.status, durationMs: test.durationMs, seed: String(NATIVE_SEED),
      incompleteIdentity: incomplete || test.incompleteIdentity === true,
      ...(test.identityReason ? { identityReason: test.identityReason } : {})
    }));
    const safeBytes = Buffer.from(JSON.stringify({ version: 1, testCases,
      truncation: { observedCases: report.testCases.length, omittedCases: report.testCases.length - testCases.length } }));
    if (safeBytes.length > 64 * 1024) throw new Error('NATIVE_JEST_OUTCOMES_LIMIT');
    io.writeFileSync(path.join(runDir, 'native-jest-outcomes.json'), safeBytes, { flag: 'wx', mode: 0o600 });
    io.writeFileSync(path.join(root, '.local-ci-tmp/gate-native-jest.json'),
      JSON.stringify({ version: 1, directory: path.basename(runDir) }), { flag: 'wx', mode: 0o600 });
    if (!incomplete || native) {
      try {
        const recurrence = serializeJestEvidence(incomplete ? null : projectJestRecurrence(report), native);
        if (recurrence) io.writeFileSync(path.join(runDir, 'native-jest-recurrence.json'),
          recurrence, { flag: 'wx', mode: 0o600 });
      } catch (_) { /* Optional recurrence evidence cannot affect the gate or existing evidence. */ }
    }
    if (suiteTimings) {
      try {
        io.writeFileSync(path.join(runDir, 'native-jest-suite-timings.json'),
          JSON.stringify(suiteTimingEnvelope(suiteTimings)), { flag: 'wx', mode: 0o600 });
      } catch (_) { /* Optional timing persistence cannot suppress existing case evidence. */ }
    }
    if (report.error) logger.error('Native Jest diagnostic unavailable (missing, unsafe or invalid report).');
  } catch (_) { logger.error('Native Jest diagnostic persistence unavailable. Gate result unchanged.'); }
  finally {
    try { io.rmSync(raw, { force: true }); }
    catch (_) { logger.error('Native Jest diagnostic cleanup unavailable.'); }
  }
}

function testArguments(args) {
  if (!Array.isArray(args)) throw new Error('INVALID_TEST_ARGUMENTS');
  const valued = new Set(['--testNamePattern', '-t', '--testPathPatterns']);
  const switches = new Set(['--runTestsByPath', '--verbose', '--silent', '--no-cache', '--detectOpenHandles']);
  let focused = false;
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (typeof arg !== 'string' || !arg || arg.includes('\0')) throw new Error('INVALID_TEST_ARGUMENT');
    const [flag, ...value] = arg.split('=');
    if (valued.has(flag)) {
      if (!value.length && (typeof args[++index] !== 'string' || !args[index] || args[index].startsWith('-') || args[index].includes('\0'))) throw new Error('MISSING_TEST_ARGUMENT');
      if (value.length && !value.join('=')) throw new Error('MISSING_TEST_ARGUMENT');
      focused = true;
    } else if (switches.has(arg)) {
      if (arg === '--runTestsByPath') focused = true;
    } else if (arg.startsWith('-')) throw new Error('UNSUPPORTED_TEST_ARGUMENT');
    else focused = true;
  }
  return focused;
}

function safeDirectory(root, name, io) {
  const dir = path.join(root, name);
  if (io.existsSync(dir)) {
    if (!io.lstatSync(dir).isDirectory() || io.realpathSync(dir) !== dir) throw new Error('UNSAFE_COVERAGE_DIRECTORY');
  } else io.mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

function reportLock(root, io) {
  const directory = path.join(root, '.node-coverage.lock');
  try { io.mkdirSync(directory, { mode: 0o700 }); }
  catch (error) {
    if (error.code === 'EEXIST') throw new Error('NODE_COVERAGE_LOCK_HELD: active or interrupted run; verify ownership before manual recovery');
    throw error;
  }
  const identity = io.lstatSync(directory);
  const token = randomUUID();
  const owner = path.join(directory, 'owner.json');
  // A crash before the owner file is complete still leaves an exclusive lock. Never guess
  // that an absent/malformed owner or an old timestamp authorizes another run to remove it.
  io.writeFileSync(owner, JSON.stringify({ pid: process.pid, token }), { flag: 'wx', mode: 0o600 });
  function owned() {
    try {
      const current = io.lstatSync(directory);
      return current.isDirectory() && !current.isSymbolicLink() && current.dev === identity.dev && current.ino === identity.ino &&
        JSON.parse(io.readFileSync(owner, 'utf8')).token === token;
    } catch { return false; }
  }
  return {
    owned,
    assert() { if (!owned()) throw new Error('NODE_COVERAGE_LOCK_LOST'); },
    release() {
      if (!owned()) return;
      io.unlinkSync(owner);
      io.rmdirSync(directory);
    }
  };
}

function runFocusedDiagnostic({ root, scratch, args, fsImpl, spawn, logger, jestBin }) {
  const diagScratch = path.join(scratch, 'node-diagnostics');
  const retention = createDiagnosticRetention({ scratchDir: diagScratch, fsImpl, prefix: 'node-coverage-' });
  const handle = retention.allocate();
  const runDir = handle.runDir;
  const runId = handle.runId;

  logger.log(`\n================================================================================`);
  logger.log(`[focused-test] Diagnostic run (${runId}): focused test diagnostic`);
  logger.log(`[focused-test] Full-inventory coverage judgment skipped; full-run receipt not published.`);
  logger.log(`================================================================================\n`);

  const command = [
    jestBin,
    ...args,
    `--maxWorkers=${DIAGNOSTIC_JEST_WORKERS}`,
    '--coverage=false',
    '--coverageThreshold={}',
    `--coverageDirectory=${runDir}`
  ];
  const result = spawn(process.execPath, command, { cwd: root, stdio: 'inherit', env: process.env });
  if (result.error || result.signal || result.status !== 0) {
    retention.completeRun(runId, { status: 'failed', hasEvidence: true });
    logger.error(`[focused-test] Diagnostic run (${runId}) failed; evidence retained at ${runDir}`);
    return {
      exitCode: 1,
      fullRun: false,
      runDir,
      cleanup: { removed: false, runId, retained: true }
    };
  }

  const evaluation = { pass: true, fullRun: false, runId, focused: true, errors: [] };
  fsImpl.writeFileSync(path.join(runDir, 'node-policy.json'), JSON.stringify(evaluation, null, 2));

  retention.completeRun(runId, { status: 'passed', hasEvidence: false });
  const removeResult = retention.removeRun(runId);
  let cleanup;
  if (removeResult.ok) {
    cleanup = { removed: true, runId };
  } else {
    const warnFn = typeof logger.warn === 'function' ? logger.warn.bind(logger) : logger.log.bind(logger);
    warnFn(`[focused-test] Diagnostic cleanup warning: ${removeResult.reason}`);
    cleanup = { removed: false, runId, reason: removeResult.reason };
  }

  logger.log(`[focused-test] Diagnostic run (${runId}): passed (focused diagnostic, no full-run receipt).`);
  return { exitCode: 0, fullRun: false, runDir, evaluation, cleanup };
}

/** Executes Jest for node tests.
 * Focused requests run as diagnostics: full-inventory coverage judgment is skipped,
 * and no full-run receipt is published. Existing conventional coverage reports are preserved.
 * Full runs enforce fail-closed coverage across the full source inventory and publish reports.
 * spawn and fs injection support unit tests without recursively invoking the project suite.
 */
function runNodeTests({ rootDir = path.resolve(__dirname, '../..'), args = [], fsImpl = fs,
  spawn = spawnSync, logger = console, jestBin = require.resolve('jest/bin/jest') } = {}) {
  const root = fsImpl.realpathSync(rootDir);
  let runDir;
  let reportDir;
  let lock;
  let focused = false;
  try {
    focused = testArguments(args);
    const scratch = safeDirectory(root, '.local-ci-tmp', fsImpl);
    if (focused) {
      return runFocusedDiagnostic({ root, scratch, args, fsImpl, spawn, logger, jestBin });
    }

    runDir = fsImpl.mkdtempSync(path.join(scratch, 'node-coverage-'));
    const runId = path.basename(runDir);

    lock = reportLock(root, fsImpl);
    fsImpl.rmSync(path.join(root, '.local-ci-tmp/gate-native-jest.json'), { force: true });
    reportDir = safeDirectory(root, 'coverage', fsImpl);
    // A failed attempt cannot leave prior reports masquerading as current assurance. Removing
    // entries (rather than copying over them) also avoids following stale report symlinks.
    for (const name of fsImpl.readdirSync(reportDir)) fsImpl.rmSync(path.join(reportDir, name), { recursive: true, force: true });

    const command = instrumentedArguments(jestBin, args, runDir, { full: true });
    const shown = spawn(process.execPath, [...command, '--showConfig'], { cwd: root, stdio: 'pipe', encoding: 'utf8', env: process.env });
    if (shown.error || shown.signal || shown.status !== 0) throw new Error('JEST_CONFIG_FAILED');
    const normalized = JSON.parse(shown.stdout);
    const expectedFiles = coverageInventory(root, fsImpl, normalized, jestBin);
    // Babel/plugin omissions remain missing-source failures, not inferred exclusions.
    fsImpl.writeFileSync(path.join(runDir, 'jest-config.json'), JSON.stringify(normalized, null, 2));
    fsImpl.writeFileSync(path.join(runDir, 'eligible-sources.json'), JSON.stringify(expectedFiles, null, 2));
    lock.assert();
    const result = spawn(process.execPath, command, { cwd: root, stdio: 'inherit', env: process.env });
    captureNativeReport({ root, runDir, result, io: fsImpl, logger });
    lock.assert();
    if (result.error || result.signal || result.status !== 0) throw new Error('JEST_FAILED');
    const file = path.join(runDir, 'coverage-final.json');
    if (!fsImpl.lstatSync(file).isFile() || fsImpl.realpathSync(file) !== file) throw new Error('INVALID_FRESH_COVERAGE_MAP');
    const coverageMap = JSON.parse(fsImpl.readFileSync(file, 'utf8'));
    if (JSON.stringify(expectedFiles) !== JSON.stringify(coverageInventory(root, fsImpl, normalized, jestBin))) throw new Error('SOURCE_INVENTORY_CHANGED');
    const evaluation = evaluateCoverage({ coverageMap, expectedFiles, policy: { ...COVERAGE_POLICY, rootDir: root } });
    fsImpl.writeFileSync(path.join(runDir, 'node-policy.json'), JSON.stringify({ ...evaluation, fullRun: true, runId }, null, 2));
    if (!evaluation.pass) {
      logger.error(evaluation.errors.join('\n'));
      return { exitCode: 1, fullRun: false, runDir, evaluation };
    }
    const map = createCoverageMap(coverageMap);
    const summary = { total: evaluation.groups.expanded.summary };
    for (const filePath of map.files()) {
      if (expectedFiles.includes(path.relative(root, path.resolve(root, filePath)).split(path.sep).join('/'))) {
        summary[filePath] = map.fileCoverageFor(filePath).toSummary().toJSON();
      }
    }
    fsImpl.writeFileSync(path.join(runDir, 'coverage-summary.json'), JSON.stringify(summary));
    // Publish the receipt last; incomplete publication can never announce a successful full run.
    for (const entry of fsImpl.readdirSync(runDir).filter(name => name !== 'node-policy.json' && name !== 'owner.json' && !name.startsWith('native-jest-'))) {
      lock.assert();
      fsImpl.cpSync(path.join(runDir, entry), path.join(reportDir, entry), { recursive: true });
    }
    lock.assert();
    fsImpl.copyFileSync(path.join(runDir, 'node-policy.json'), path.join(reportDir, 'node-policy.json'));
    logger.log('Node coverage policy passed (backend + expanded; full run).');
    return { exitCode: 0, fullRun: true, runDir, evaluation };
  } catch (error) {
    logger.error(`Node test validation failed: ${error.code || error.message}`);
    if (!focused && reportDir && lock?.owned()) for (const name of ['coverage-final.json', 'coverage-summary.json', 'node-policy.json']) {
      fsImpl.rmSync(path.join(reportDir, name), { force: true });
    }
    return { exitCode: 1, fullRun: false, runDir };
  } finally {
    if (lock) lock.release();
  }
}

// Execution exclusion belongs to ci:node/ci:all and controlled diagnostic
// coordinators. This selected executor must not reacquire its parent's lease.
if (require.main === module) process.exitCode = runNodeTests({ args: process.argv.slice(2) }).exitCode;
module.exports = { runNodeTests, runInstrumentedDiagnostic, isHandledNativeFailure, HANDLED_NATIVE_FAILURE_EXIT };
