'use strict';

const { ALL_STAGE_COMMANDS, commandIdentity } = require('./command-manifest');
const { safeRelative, safeNativeModeSummary, safeExecution, diagnosticReproduction, FAILURE_CATEGORIES,
  MAX_BROWSER_NODE_CASES, MAX_SELECTED_NODE_CASES, MAX_REPORT_BYTES, BROWSER_NODE_REPORT_BYTES,
  SELECTED_NODE_REPORT_BYTES, SELECTED_NODE_INVENTORY_MODE, validSelectedNodeFiles, MAX_REPRO_BYTES } = require('./diagnostic-report');
const { BROWSER_NODE_DIAGNOSTIC_MODE, DIAGNOSTIC_MODE_FILES } = require('./native-qualification-profile');
const BROWSER_NODE_FILES = DIAGNOSTIC_MODE_FILES[BROWSER_NODE_DIAGNOSTIC_MODE];

const STATUSES = new Set(['pass', 'fail', 'error', 'warn', 'skipped-by-fail-fast']);
const SIGNALS = new Set(['SIGABRT', 'SIGBUS', 'SIGFPE', 'SIGHUP', 'SIGILL', 'SIGINT', 'SIGKILL', 'SIGPIPE', 'SIGQUIT', 'SIGSEGV', 'SIGTERM']);

function commandTable(commands, trustedCommands = ALL_STAGE_COMMANDS) {
  const table = new Map(trustedCommands.map(command => [command.id, command]));
  if (!Array.isArray(commands) || commands.length > trustedCommands.length) throw new Error('Invalid failure command selection.');
  const selected = [];
  for (const id of commands) {
    if (typeof id !== 'string' || !table.has(id) || selected.some(command => command.id === id)) throw new Error('Untrusted failure command selection.');
    selected.push(table.get(id));
  }
  return selected;
}

function resultFor(command, result) {
  if (!result) return { id: command.id, command: commandIdentity(command), cmd: command.run.cmd, argv: [...command.run.args],
    stage: command.stage, status: 'not-started', exitCode: null, signal: null, durationMs: null };
  if (result.id !== command.id || !STATUSES.has(result.status)) throw new Error('Invalid diagnostic command result.');
  const exitCode = Number.isSafeInteger(result.exitCode) && result.exitCode >= 0 && result.exitCode <= 255 ? result.exitCode : null;
  const signal = SIGNALS.has(result.signal) ? result.signal : null;
  const durationMs = Number.isFinite(result.durationMs) && result.durationMs >= 0 && result.durationMs <= 86400000 ? result.durationMs : null;
  return { id: command.id, command: commandIdentity(command), cmd: command.run.cmd, argv: [...command.run.args],
    stage: command.stage, status: result.status, exitCode, signal, durationMs };
}

function parseDiagnosticReproduction(repro) {
  let reproFiles = null;
  let reproNativeMode;
  let reproInventoryMode;
  if (repro) {
    if (repro.cmd !== 'node' || !Array.isArray(repro.args) || repro.args.length !== 2 || repro.args[0] !== '-e' ||
        repro.args.some(arg => typeof arg !== 'string' || arg.includes('\0')) || Buffer.byteLength(repro.args[1]) > MAX_REPRO_BYTES) {
      throw new Error('Invalid diagnostic repro command.');
    }
    const match = /^require\('\.\/scripts\/local-ci\/node-tests'\)\.runInstrumentedDiagnostic\(\{rootDir:process\.cwd\(\),files:(\[[\s\S]*?\])(?:,nativeMode:("[a-z0-9-]+"))?(?:,inventoryMode:("[a-z0-9-]+"))?\}\)\.then\(r=>\{process\.exitCode=r\.exitCode\},\(\)=>\{process\.exitCode=2\}\)$/.exec(repro.args[1]);
    if (!match) throw new Error('Invalid diagnostic repro command.');
    try { reproFiles = JSON.parse(match[1]); } catch (_) { throw new Error('Invalid diagnostic repro files.'); }
    try { if (match[2]) reproNativeMode = JSON.parse(match[2]); } catch (_) { throw new Error('Invalid diagnostic native mode.'); }
    try { if (match[3]) reproInventoryMode = JSON.parse(match[3]); } catch (_) { throw new Error('Invalid diagnostic inventory mode.'); }
    if (!Array.isArray(reproFiles) || !reproFiles.length || reproFiles.some(file => !safeRelative(file) || !file.endsWith('.test.js')) ||
        new Set(reproFiles).size !== reproFiles.length) throw new Error('Invalid diagnostic repro files.');
    try {
      if (JSON.stringify(diagnosticReproduction(reproFiles, reproNativeMode, reproInventoryMode)) !== JSON.stringify(repro)) {
        throw new Error('invalid');
      }
    } catch (_) { throw new Error('Invalid diagnostic repro policy.'); }
  }
  return { reproFiles, reproNativeMode, reproInventoryMode };
}

function projectDiagnosticCases(value, reproFiles) {
  if (value.failureCategory !== undefined && (!FAILURE_CATEGORIES.has(value.failureCategory) || value.outcome === 'passed')) {
    throw new Error('Invalid diagnostic failure category.');
  }
  const failedFiles = [];
  const seenFiles = new Set();
  for (const file of value.failedFiles) {
    if (!safeRelative(file) || seenFiles.has(file) || reproFiles && !reproFiles.includes(file)) throw new Error('Invalid failed diagnostic file.');
    seenFiles.add(file);
    failedFiles.push(file);
  }
  failedFiles.sort();
  const seenCases = new Set();
  const testCases = value.testCases.map(test => {
    if (typeof test?.testId !== 'string' || !/^jest:[a-f0-9]{64}$/.test(test.testId) ||
        seenCases.has(test.testId) || !['passed', 'failed', 'skipped', 'pending', 'todo', 'unknown'].includes(test.status)) {
      throw new Error('Invalid pseudonymous test identity.');
    }
    seenCases.add(test.testId);
    if (test.durationMs !== undefined && (!Number.isFinite(test.durationMs) || test.durationMs < 0 || test.durationMs > 86400000)) {
      throw new Error('Invalid diagnostic case duration.');
    }
    return { testId: test.testId, status: test.status, ...(test.durationMs !== undefined ? { durationMs: test.durationMs } : {}) };
  });
  return { failedFiles, testCases };
}

function safeDiagnosticPayload(value) {
  if (!value) return null;
  if (value.version !== 1 || !['passed', 'failed', 'not-started', 'infrastructure-unknown'].includes(value.outcome) ||
      !Array.isArray(value.failedFiles) || !Array.isArray(value.testCases)) {
    throw new Error('Invalid diagnostic test report.');
  }
  const repro = value.repro;
  const { reproFiles, reproNativeMode, reproInventoryMode } = parseDiagnosticReproduction(repro);
  const { failedFiles, testCases } = projectDiagnosticCases(value, reproFiles);
  const truncation = value.truncation || { observedCases: testCases.length, omittedCases: 0, omittedFailedFiles: 0 };
  if (Object.keys(truncation).sort().join(',') !== 'observedCases,omittedCases,omittedFailedFiles' ||
      Object.values(truncation).some(count => !Number.isSafeInteger(count) || count < 0) ||
      truncation.observedCases !== testCases.length + truncation.omittedCases) throw new Error('Invalid diagnostic truncation counts.');
  let caseInventory;
  if (value.caseInventory !== undefined) {
    const inventory = value.caseInventory;
    const hasMode = inventory && Object.hasOwn(inventory, 'mode');
    const expectedInventoryKeys = hasMode ? 'complete,files,mode,unassignedCases' : 'complete,files,unassignedCases';
    if (!inventory || Object.keys(inventory).sort().join(',') !== expectedInventoryKeys ||
        typeof inventory.complete !== 'boolean' || !Number.isSafeInteger(inventory.unassignedCases) || inventory.unassignedCases < 0 ||
        !reproFiles || !Array.isArray(inventory.files) || inventory.files.length !== reproFiles.length) throw new Error('Invalid diagnostic case inventory.');
    const expectedInventoryMode = reproInventoryMode ||
      (reproNativeMode === BROWSER_NODE_DIAGNOSTIC_MODE ? BROWSER_NODE_DIAGNOSTIC_MODE : undefined);
    if (hasMode && (!expectedInventoryMode || inventory.mode !== expectedInventoryMode) ||
        expectedInventoryMode && !hasMode ||
        expectedInventoryMode === BROWSER_NODE_DIAGNOSTIC_MODE && JSON.stringify(reproFiles) !== JSON.stringify(BROWSER_NODE_FILES) ||
        expectedInventoryMode === SELECTED_NODE_INVENTORY_MODE && !validSelectedNodeFiles(reproFiles)) {
      throw new Error('Invalid named diagnostic inventory.');
    }
    const seen = new Set();
    let observedCases = 0;
    const files = inventory.files.map(item => {
      if (!item || Object.keys(item).sort().join(',') !== 'file,observedCases' || !safeRelative(item.file) ||
          seen.has(item.file) || reproFiles && !reproFiles.includes(item.file) ||
          !Number.isSafeInteger(item.observedCases) || item.observedCases < 0) throw new Error('Invalid diagnostic case inventory file.');
      seen.add(item.file);
      observedCases += item.observedCases;
      return { file: item.file, observedCases: item.observedCases };
    });
    if (reproFiles && (files.length !== reproFiles.length || reproFiles.some(file => !seen.has(file))) ||
        observedCases + inventory.unassignedCases !== truncation.observedCases || inventory.complete && (truncation.omittedCases !== 0 ||
          inventory.unassignedCases !== 0 ||
          files.some(item => item.observedCases === 0) || inventory.files.length === 0) ||
        value.outcome === 'passed' && !inventory.complete) throw new Error('Diagnostic case inventory is incomplete or inconsistent.');
    caseInventory = { complete: inventory.complete, files, unassignedCases: inventory.unassignedCases,
      ...(hasMode ? { mode: inventory.mode } : {}) };
  }
  if (reproNativeMode === BROWSER_NODE_DIAGNOSTIC_MODE && caseInventory?.mode !== BROWSER_NODE_DIAGNOSTIC_MODE) {
    throw new Error('Named diagnostic inventory is required.');
  }
  if (reproInventoryMode === SELECTED_NODE_INVENTORY_MODE && caseInventory?.mode !== SELECTED_NODE_INVENTORY_MODE) {
    throw new Error('Selected diagnostic inventory is required.');
  }
  if ([BROWSER_NODE_DIAGNOSTIC_MODE, SELECTED_NODE_INVENTORY_MODE].includes(caseInventory?.mode)) {
    const maxCases = caseInventory.mode === BROWSER_NODE_DIAGNOSTIC_MODE ? MAX_BROWSER_NODE_CASES : MAX_SELECTED_NODE_CASES;
    const overflow = truncation.observedCases > maxCases;
    if (testCases.length > maxCases || overflow &&
        (value.outcome === 'passed' || caseInventory.complete || value.failureCategory !== 'report-budget' ||
         truncation.omittedCases === 0)) throw new Error('Named diagnostic case limit exceeded.');
  }
  const reportRefs = value.reportRefs === undefined ? undefined : value.reportRefs;
  if (reportRefs && (!Array.isArray(reportRefs) || reportRefs.length !== 1 ||
      Object.keys(reportRefs[0] || {}).sort().join(',') !== 'name,retained,role' ||
      reportRefs[0].role !== 'jest-json' || reportRefs[0].name !== 'native-jest-report.json' || reportRefs[0].retained !== false)) {
    throw new Error('Invalid diagnostic report references.');
  }
  const source = value.source;
  if (source !== undefined && (!source || Object.keys(source).sort().join(',') !== 'identity,stable' ||
      source.identity !== null && (typeof source.identity !== 'string' || !/^[a-f0-9]{64}$/.test(source.identity)) ||
      typeof source.stable !== 'boolean' || value.outcome === 'passed' && (!source.stable || !/^[a-f0-9]{64}$/.test(source.identity || '')))) {
    throw new Error('Invalid diagnostic source identity.');
  }
  let native;
  if (value.native !== undefined) {
    if (!repro || !value.native || Object.keys(value.native).sort().join(',') !== 'criticalPositive,mode' ||
        value.native.mode !== reproNativeMode) throw new Error('Invalid diagnostic native profile.');
    const criticalPositiveStatus = value.native.criticalPositive?.status;
    try { native = safeNativeModeSummary(value.native.mode, criticalPositiveStatus); }
    catch (_) { throw new Error('Invalid diagnostic native profile.'); }
    if (JSON.stringify(native) !== JSON.stringify(value.native) ||
        value.outcome === 'passed' && native.criticalPositive && native.criticalPositive.status !== 'passed') {
      throw new Error('Invalid diagnostic native positive control.');
    }
    if (native.criticalPositive?.status === 'passed' &&
        !testCases.some(item => item.testId === native.criticalPositive.testId && item.status === 'passed')) {
      throw new Error('Diagnostic positive control did not execute.');
    }
  }
  if (value.outcome === 'passed' && (!source || !caseInventory?.complete ||
      testCases.some(item => item.status !== 'passed') || truncation.omittedCases || truncation.omittedFailedFiles)) {
    throw new Error('Passing diagnostic evidence is incomplete.');
  }
  const safe = {
    version: 1,
    outcome: value.outcome,
    exitCode: Number.isSafeInteger(value.exitCode) && value.exitCode >= 0 && value.exitCode <= 255 ? value.exitCode : null,
    signal: SIGNALS.has(value.signal) ? value.signal : null,
    failedFiles,
    testCases,
    truncation: { ...truncation },
    ...(caseInventory ? { caseInventory } : {}),
    ...(value.failureCategory ? { failureCategory: value.failureCategory } : {}),
    ...(reportRefs ? { reportRefs: [{ role: 'jest-json', name: 'native-jest-report.json', retained: false }] } : {}),
    ...(source !== undefined ? { source: { identity: source.identity, stable: source.stable } } : {}),
    ...(native ? { native } : {}),
    ...(value.execution !== undefined ? { execution: safeExecution(value.execution) } : {}),
    ...(repro ? { repro: { cmd: 'node', args: [...repro.args] } } : {})
  };
  const reportBudget = caseInventory?.mode === BROWSER_NODE_DIAGNOSTIC_MODE ? BROWSER_NODE_REPORT_BYTES
    : caseInventory?.mode === SELECTED_NODE_INVENTORY_MODE ? SELECTED_NODE_REPORT_BYTES : MAX_REPORT_BYTES;
  if (Buffer.byteLength(JSON.stringify(safe)) > reportBudget) throw new Error('Diagnostic report budget exceeded.');
  return safe;
}

function createFailureSummary({ runId, candidate, commands, trustedCommands = ALL_STAGE_COMMANDS, results = [], cleanupUnknown = false, artifacts = [], outcome, diagnosticReport } = {}) {
  if (typeof runId !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(runId) || !candidate ||
      !/^[a-f0-9]{64}$/.test(candidate.fingerprint || '') || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(candidate.candidateTree || '')) {
    throw new Error('Invalid diagnostic run identity.');
  }
  if (!Array.isArray(results) || results.length > ALL_STAGE_COMMANDS.length) throw new Error('Invalid diagnostic results.');
  if (!Array.isArray(artifacts) || artifacts.length > 16 || artifacts.some(id => typeof id !== 'string' || !/^[a-z0-9-]{1,64}$/.test(id))) {
    throw new Error('Invalid diagnostic artifacts.');
  }
  const byId = new Map();
  for (const result of results) {
    if (!result || typeof result.id !== 'string' || byId.has(result.id)) throw new Error('Duplicate diagnostic result.');
    byId.set(result.id, result);
  }
  const rows = commandTable(commands, trustedCommands).map(command => resultFor(command, byId.get(command.id)));
  if ([...byId.keys()].some(id => !rows.some(row => row.id === id))) throw new Error('Unexpected diagnostic result.');
  const failed = rows.filter(row => row.status === 'fail' || row.status === 'error');
  const notStarted = rows.filter(row => row.status === 'not-started');
  const summaryOutcome = ['passed', 'failed', 'not-started', 'infrastructure-unknown', 'retention-unknown'].includes(outcome)
    ? outcome
    : failed.length ? 'failed' : notStarted.length ? 'not-started' : 'infrastructure-unknown';
  return {
    version: 1,
    runId,
    candidate: { fingerprint: candidate.fingerprint, candidateTree: candidate.candidateTree },
    outcome: summaryOutcome,
    failedCount: failed.length,
    notStartedCount: notStarted.length,
    commands: rows,
    failed: failed.map(({ id, command, status, exitCode, signal, durationMs }) => ({ id, command, status, exitCode, signal, durationMs })),
    notStarted: notStarted.map(({ id }) => id),
    artifactIds: artifacts,
    cleanupCertain: cleanupUnknown !== true,
    ...(diagnosticReport ? { diagnostic: safeDiagnosticPayload(diagnosticReport) } : {})
  };
}

module.exports = { createFailureSummary, commandTable, safeDiagnosticPayload };
