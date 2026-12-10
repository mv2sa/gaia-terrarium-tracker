'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { DIAGNOSTIC_MODES, DIAGNOSTIC_MODE_FILES, DIAGNOSTIC_MODE_CRITICAL_POSITIVE,
  BROWSER_NODE_DIAGNOSTIC_MODE } = require('./native-qualification-profile');
const { SELECTED_NODE_INVENTORY_MODE } = require('./delivery-preflight-profile');
const { exactNativeStartupDiagnostic, parseDiagnosticNativeStartup, unavailableNativeStartup,
  parseDiagnosticFailureBoundary } = require('./recurrence-jest');

const BROWSER_NODE_FILES = DIAGNOSTIC_MODE_FILES[BROWSER_NODE_DIAGNOSTIC_MODE];
const MAX_BROWSER_NODE_CASES = 900;
const MAX_BROWSER_NODE_SOURCE_BYTES = 64 * 1024 ** 2;
const MAX_SELECTED_NODE_FILES = 123;
const MAX_SELECTED_NODE_CASES = 900;
const TEST_MODIFIERS = new Set(['concurrent', 'each', 'failing', 'only', 'skip', 'todo']);

const STATUS = new Set(['passed', 'failed', 'skipped', 'pending', 'todo', 'unknown']);
const MAX_REPORT_BYTES = 96 * 1024;
const BROWSER_NODE_REPORT_BYTES = 128 * 1024;
// Reuse the already-qualified source-bound envelope without increasing any transport budget.
const SELECTED_NODE_REPORT_BYTES = BROWSER_NODE_REPORT_BYTES;
// One bounded native report plus the pre-existing 64-KiB command/frame envelope.
const PREFLIGHT_RESULT_BYTES = MAX_REPORT_BYTES + 64 * 1024;
const MAX_REPRO_BYTES = 65536;
const MAX_CASES = 500;
const MAX_FILES = 100;
const FAILURE_CATEGORIES = new Set(['native-inventory-invalid', 'source-drift', 'coverage-map-inventory',
  'report-budget', 'child-failed', 'cancelled', 'unknown-infrastructure']);

function exactBrowserNodeFiles(files) {
  return Array.isArray(files) && JSON.stringify(files) === JSON.stringify(BROWSER_NODE_FILES);
}

function testChain(node, table = false) {
  if (!node) return null;
  if (node.type === 'Identifier' && ['fit', 'it', 'test', 'xit', 'xtest'].includes(node.name)) return { table };
  if (node.type === 'TaggedTemplateExpression') return testChain(node.tag, table);
  if (node.type === 'MemberExpression') {
    const property = node.computed ? node.property?.value : node.property?.name;
    if (typeof property !== 'string' || !TEST_MODIFIERS.has(property)) return null;
    return testChain(node.object, table || property === 'each');
  }
  if (node.type === 'CallExpression') return testChain(node.callee, table);
  return null;
}

function isTestDeclaration(node) {
  if (node.type !== 'CallExpression' || node.arguments.length < 2) return false;
  return testChain(node.callee);
}

function tableDeclaration(node) {
  if (!node || typeof node !== 'object') return null;
  if (node.type === 'TaggedTemplateExpression') return node;
  if (node.type === 'MemberExpression') return tableDeclaration(node.object);
  if (node.type !== 'CallExpression') return null;
  const property = node.callee?.type === 'MemberExpression'
    ? node.callee.computed ? node.callee.property?.value : node.callee.property?.name : null;
  if (property === 'each' && testChain(node.callee.object)) return node;
  return tableDeclaration(node.callee);
}

function loadAcorn() {
  try { return require('acorn'); }
  catch (error) {
    if (error.code !== 'MODULE_NOT_FOUND' || !error.message.startsWith("Cannot find module 'acorn'")) throw error;
    throw Object.assign(new Error('Required parser dependency "acorn" is unavailable; run from a checkout with installed dependencies or inside the prepared private toolset.'),
      { code: 'PREREQUISITE_ACORN_UNAVAILABLE' });
  }
}

function declarationsIn(source) {
  const acorn = loadAcorn();
  const ast = acorn.parse(source, { ecmaVersion: 'latest', sourceType: 'module', locations: true, allowHashBang: true });
  const locations = new Set();
  function visit(value) {
    if (!value || typeof value !== 'object') return;
    if (Array.isArray(value)) { value.forEach(visit); return; }
    if (typeof value.type === 'string') {
      const declaration = isTestDeclaration(value);
      if (declaration) {
        locations.add(`${value.loc.start.line}:${value.loc.start.column + 1}`);
        if (declaration.table) {
          const table = tableDeclaration(value.callee);
          if (table) locations.add(`${table.loc.end.line}:${table.loc.end.column + 1}`);
        }
      }
      for (const [key, child] of Object.entries(value)) if (!['loc', 'start', 'end'].includes(key)) visit(child);
    }
  }
  visit(ast);
  return locations;
}

function computeSelectedSourceIdentity(root, files, { fsImpl = fs } = {}) {
  let totalBytes = 0;
  const entries = [];
  const declarations = new Map();
  for (const file of files) {
    if (typeof file !== 'string' || path.isAbsolute(file) || file.split('/').some(part => !part || part === '.' || part === '..')) {
      return { error: 'NATIVE_INVENTORY_SOURCE_INVALID' };
    }
    const fullPath = path.resolve(root, file);
    const relative = path.relative(root, fullPath);
    if (!relative || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) return { error: 'NATIVE_INVENTORY_SOURCE_INVALID' };
    try {
      const stat = fsImpl.lstatSync(fullPath);
      if (!stat.isFile() || stat.isSymbolicLink() || fsImpl.realpathSync(fullPath) !== fullPath) {
        return { error: 'NATIVE_INVENTORY_SOURCE_INVALID' };
      }
      const bytes = fsImpl.readFileSync(fullPath);
      totalBytes += bytes.length;
      if (totalBytes > MAX_BROWSER_NODE_SOURCE_BYTES) return { error: 'NATIVE_INVENTORY_SOURCE_LIMIT' };
      entries.push([file, stat.mode & 0o7777, bytes.length,
        crypto.createHash('sha256').update(bytes).digest('hex')]);
      try { declarations.set(file, declarationsIn(bytes.toString('utf8'))); }
      catch (error) {
        return { error: error?.code === 'PREREQUISITE_ACORN_UNAVAILABLE' ? error.code : 'NATIVE_INVENTORY_SOURCE_PARSE_INVALID' };
      }
    } catch (_) { return { error: 'NATIVE_INVENTORY_SOURCE_INVALID' }; }
  }
  return { sourceIdentity: crypto.createHash('sha256').update(JSON.stringify(entries)).digest('hex'), declarations };
}

function buildBrowserNodeInventory({ root, files, sourceIdentity, testCases, fsImpl = fs } = {}) {
  if (!exactBrowserNodeFiles(files)) return { error: 'NATIVE_INVENTORY_SELECTION_INVALID', testCases };
  if (!/^[a-f0-9]{64}$/.test(sourceIdentity || '') || !Array.isArray(testCases)) {
    return { error: 'NATIVE_INVENTORY_SOURCE_INVALID', testCases };
  }
  const inspected = computeSelectedSourceIdentity(root, files, { fsImpl });
  if (inspected.error) return { error: inspected.error, testCases };
  if (inspected.sourceIdentity !== sourceIdentity) return { error: 'NATIVE_INVENTORY_SOURCE_DRIFT', testCases };
  if (testCases.length > MAX_BROWSER_NODE_CASES) return { error: 'BROWSER_NODE_CASE_LIMIT', testCases };

  const counts = new Map();
  const prepared = testCases.map(test => {
    const separator = typeof test?.testId === 'string' ? test.testId.indexOf('::') : -1;
    const file = separator > 0 ? test.testId.slice(0, separator) : null;
    const fullName = separator > 0 ? test.testId.slice(separator + 2) : null;
    const location = test?.nativeLocation;
    const line = Number.isSafeInteger(location?.line) && location.line > 0 ? location.line : null;
    const column = Number.isSafeInteger(location?.column) && location.column > 0 ? location.column : null;
    const valid = files.includes(file) && typeof fullName === 'string' && fullName.trim().length > 0 && fullName.length <= 4096 &&
      line !== null && column !== null && inspected.declarations.get(file)?.has(`${line}:${column}`);
    if (!valid) return { ...test, inventoryValid: false };
    const key = JSON.stringify([sourceIdentity, file, line, column, fullName]);
    const occurrence = (counts.get(key) || 0) + 1;
    counts.set(key, occurrence);
    const inventoryId = crypto.createHash('sha256').update(JSON.stringify([
      BROWSER_NODE_DIAGNOSTIC_MODE, sourceIdentity, file, line, column, fullName, occurrence
    ])).digest('hex');
    return { ...test, inventoryId, inventoryValid: true };
  });
  const error = prepared.some(test => test.inventoryValid !== true) ? 'NATIVE_INVENTORY_INVALID' : null;
  return { ...(error ? { error } : {}), testCases: prepared };
}

function buildSelectedNodeInventory({ root, files, sourceIdentity, testCases, fsImpl = fs } = {}) {
  if (!validSelectedNodeFiles(files)) return { error: 'SELECTED_NODE_SELECTION_INVALID', testCases };
  if (!/^[a-f0-9]{64}$/.test(sourceIdentity || '') || !Array.isArray(testCases)) {
    return { error: 'NATIVE_INVENTORY_SOURCE_INVALID', testCases };
  }
  const inspected = computeSelectedSourceIdentity(root, files, { fsImpl });
  if (inspected.error) return { error: inspected.error, testCases };
  if (inspected.sourceIdentity !== sourceIdentity) return { error: 'NATIVE_INVENTORY_SOURCE_DRIFT', testCases };
  if (testCases.length > MAX_SELECTED_NODE_CASES) return { error: 'SELECTED_NODE_CASE_LIMIT', testCases };

  const counts = new Map();
  const prepared = testCases.map(test => {
    const separator = typeof test?.testId === 'string' ? test.testId.indexOf('::') : -1;
    const file = separator > 0 ? test.testId.slice(0, separator) : null;
    const fullName = separator > 0 ? test.testId.slice(separator + 2) : null;
    const location = test?.nativeLocation;
    const line = Number.isSafeInteger(location?.line) && location.line > 0 ? location.line : null;
    const column = Number.isSafeInteger(location?.column) && location.column > 0 ? location.column : null;
    const valid = files.includes(file) && typeof fullName === 'string' && fullName.trim().length > 0 && fullName.length <= 4096 &&
      line !== null && column !== null && inspected.declarations.get(file)?.has(`${line}:${column}`);
    if (!valid) return { ...test, inventoryValid: false };
    const key = JSON.stringify([file, line, column, fullName]);
    const occurrence = (counts.get(key) || 0) + 1;
    counts.set(key, occurrence);
    const inventoryId = crypto.createHash('sha256').update(JSON.stringify([
      SELECTED_NODE_INVENTORY_MODE, sourceIdentity, file, line, column, fullName, occurrence
    ])).digest('hex');
    return { ...test, inventoryId, inventoryValid: true };
  });
  const error = prepared.some(test => test.inventoryValid !== true) ? 'SELECTED_NODE_INVENTORY_INVALID' : null;
  return { ...(error ? { error } : {}), testCases: prepared };
}

function safeRelative(value) {
  if (typeof value !== 'string' || value.length > 512 || path.isAbsolute(value) || value.includes('\\') ||
      value.split('/').some(part => !part || part === '.' || part === '..' || part === '.git') ||
      !/^[A-Za-z0-9_./-]+$/.test(value)) return null;
  return value;
}

function validSelectedNodeFiles(files) {
  return Array.isArray(files) && files.length > 0 && files.length <= MAX_SELECTED_NODE_FILES &&
    new Set(files).size === files.length && files.every(file => safeRelative(file) &&
      /^tests\/[A-Za-z0-9_./-]+\.test\.js$/.test(file));
}

function testDigest(value) {
  return `jest:${crypto.createHash('sha256').update(String(value)).digest('hex')}`;
}

function cohortReproduction(cohort) {
  if (!['native', 'browser'].includes(cohort)) throw new Error('Invalid diagnostic cohort.');
  return { cmd: 'npm', args: ['run', 'delivery', '--', 'delivery', 'ready', '--cohort', cohort,
    '--scratch-parent', '<private-ssd-scratch-parent>'], replaceScratchParent: true };
}

function diagnosticReproduction(files, nativeMode, inventoryMode) {
  if (!Array.isArray(files) || !files.length || files.some(file => !safeRelative(file) || !file.endsWith('.test.js')) ||
      new Set(files).size !== files.length) throw new Error('Invalid diagnostic repro.');
  if (nativeMode !== undefined && (!DIAGNOSTIC_MODES.includes(nativeMode) && nativeMode !== BROWSER_NODE_DIAGNOSTIC_MODE ||
      JSON.stringify(files) !== JSON.stringify(DIAGNOSTIC_MODE_FILES[nativeMode]))) throw new Error('Invalid diagnostic native mode.');
  if (inventoryMode !== undefined && inventoryMode !== SELECTED_NODE_INVENTORY_MODE ||
      inventoryMode === SELECTED_NODE_INVENTORY_MODE && (nativeMode !== undefined || !validSelectedNodeFiles(files))) {
    throw new Error('Invalid selected-node inventory mode.');
  }
  const entry = "require('./scripts/local-ci/node-tests').runInstrumentedDiagnostic({rootDir:process.cwd(),files:" +
    JSON.stringify(files) + (nativeMode === undefined ? '' : `,nativeMode:${JSON.stringify(nativeMode)}`) +
    (inventoryMode === undefined ? '' : `,inventoryMode:${JSON.stringify(inventoryMode)}`) +
    '}).then(r=>{process.exitCode=r.exitCode},()=>{process.exitCode=2})';
  if (Buffer.byteLength(entry) > MAX_REPRO_BYTES) throw new Error('Invalid diagnostic repro.');
  return { cmd: 'node', args: ['-e', entry] };
}

function boundReport(report, maxBytes = MAX_REPORT_BYTES) {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || Buffer.byteLength(JSON.stringify(report)) > maxBytes) {
    throw Object.assign(new Error('Diagnostic report budget exceeded.'), { code: 'DIAGNOSTIC_REPORT_LIMIT' });
  }
  return report;
}

function withNativeStartup(report, input, budget) {
  const { nativeMode, files, outcome, exitCode, signal, sourceStable, failureCategory, nativeStartup } = input;
  if (nativeStartup === undefined || !exactNativeStartupDiagnostic(nativeMode, files)) return report;
  const boundary = outcome === 'failed' && exitCode === 1 && !signal && sourceStable === true && failureCategory === 'child-failed'
    ? parseDiagnosticNativeStartup(nativeStartup) : unavailableNativeStartup;
  for (const projection of [boundary, unavailableNativeStartup]) {
    const extended = { ...report, nativeStartup: projection };
    if (Buffer.byteLength(JSON.stringify(extended)) <= budget) return extended;
  }
  // Optional evidence may not turn a previously retainable summary into a budget failure.
  return report;
}

function safeNativeModeSummary(nativeMode, criticalPositiveStatus) {
  if (nativeMode === undefined) return null;
  if (nativeMode === BROWSER_NODE_DIAGNOSTIC_MODE) return null;
  if (!DIAGNOSTIC_MODES.includes(nativeMode)) throw new Error('Invalid diagnostic native mode.');
  const control = DIAGNOSTIC_MODE_CRITICAL_POSITIVE[nativeMode];
  if (!control) return { mode: nativeMode, criticalPositive: null };
  if (!['passed', 'failed', 'skipped', 'missing'].includes(criticalPositiveStatus)) throw new Error('Invalid diagnostic positive control.');
  return { mode: nativeMode,
    criticalPositive: { file: control.file, testId: testDigest(`${control.file}::${control.fullName}`), status: criticalPositiveStatus } };
}

function boundedBrowserReport(report, observedCaseCount) {
  const retained = report.testCases.filter(test => ['failed', 'unknown'].includes(test.status)).slice(0, 32);
  const observed = Math.max(observedCaseCount, report.truncation.observedCases);
  return boundReport({ ...report, outcome: 'infrastructure-unknown', failureCategory: 'report-budget',
    testCases: retained, truncation: { observedCases: observed, omittedCases: Math.max(0, observed - retained.length),
      omittedFailedFiles: report.truncation.omittedFailedFiles },
    caseInventory: { ...report.caseInventory, complete: false } }, BROWSER_NODE_REPORT_BYTES);
}

function boundedSelectedNodeReport(report, observedCaseCount) {
  const retained = report.testCases.filter(test => ['failed', 'unknown'].includes(test.status)).slice(0, 32);
  const observed = Math.max(observedCaseCount, report.truncation.observedCases);
  return boundReport({ ...report, outcome: 'infrastructure-unknown', failureCategory: 'report-budget',
    testCases: retained, truncation: { observedCases: observed, omittedCases: Math.max(0, observed - retained.length),
      omittedFailedFiles: report.truncation.omittedFailedFiles },
    caseInventory: { ...report.caseInventory, complete: false } }, SELECTED_NODE_REPORT_BYTES);
}

function safeExecution(value) {
  if (value === undefined) return undefined;
  if (!value || Object.keys(value).sort().join(',') !==
      'coverageEntries,coverageProvider,eligibleSources,inventorySha256,maxWorkers,observedWorkers,seed' ||
      value.coverageProvider !== 'babel' || value.maxWorkers !== 4 || value.observedWorkers !== null || value.seed !== 42 ||
      !Number.isSafeInteger(value.eligibleSources) || value.eligibleSources < 1 ||
      value.coverageEntries !== null && (!Number.isSafeInteger(value.coverageEntries) || value.coverageEntries < 0) ||
      !/^[a-f0-9]{64}$/.test(value.inventorySha256 || '')) throw new Error('Invalid diagnostic execution policy.');
  return { coverageProvider: 'babel', maxWorkers: 4, observedWorkers: null, seed: 42,
    eligibleSources: value.eligibleSources, coverageEntries: value.coverageEntries, inventorySha256: value.inventorySha256 };
}

function inventoryCases({ parsed, cases, expected, browserInventory, selectedNodeInventory, sourceIdentity, sourceStable,
  outcome, exitCode, signal }) {
  const observedCaseCount = Number.isSafeInteger(parsed?.observedCases) && parsed.observedCases >= cases.length
    ? parsed.observedCases : cases.length;
  const observedCases = [];
  const failedFiles = new Set();
  const observedFiles = new Set();
  const occurrences = new Map();
  let unassignedCases = 0;
  const hasFailedCase = cases.some(test => test?.status === 'failed');
  const caseCounts = new Map([...expected].sort().map(file => [file, 0]));
  if ((browserInventory || selectedNodeInventory) && Array.isArray(parsed?.failedFiles)) {
    for (const file of parsed.failedFiles) if (expected.has(file)) failedFiles.add(file);
  }
  const suppliedFileCounts = (browserInventory || selectedNodeInventory) && Array.isArray(parsed?.fileCaseCounts);
  if (suppliedFileCounts) for (const item of parsed.fileCaseCounts) {
    if (item && caseCounts.has(item.file) && Number.isSafeInteger(item.count) && item.count >= 0) {
      caseCounts.set(item.file, item.count);
      if (item.count > 0) observedFiles.add(item.file);
    }
  }
  const runInvalid = Boolean(parsed?.error && parsed.error !== 'INCOMPLETE_CASE_INVENTORY' ||
    parsed?.infrastructureFailure || signal || sourceStable === false || cases.length === 0 ||
    outcome === 'failed' && (!hasFailedCase || exitCode !== 1));
  let incomplete = Boolean(runInvalid ||
    outcome === 'passed' && (!/^[a-f0-9]{64}$/.test(sourceIdentity || '') || sourceStable !== true || cases.some(test => test?.status !== 'passed')) ||
    outcome === 'failed' && cases.length > 0 && !hasFailedCase);
  const reportOccurrenceSalt = browserInventory || selectedNodeInventory ? crypto.randomBytes(16).toString('hex') : null;
  for (let index = 0; index < cases.length; index++) {
    const test = cases[index];
    const baseId = typeof test?.testId === 'string' ? test.testId : '';
    const count = (occurrences.get(baseId) || 0) + 1;
    occurrences.set(baseId, count);
    const rawId = typeof test?.occurrenceId === 'string' ? test.occurrenceId
      : baseId ? `${baseId}${count > 1 ? `#occurrence:${count}` : ''}` : `invalid-case-identity:${index}`;
    const file = safeRelative(rawId.split('::', 1)[0]);
    const status = STATUS.has(test?.status) ? test.status : 'unknown';
    const inventoryValid = (browserInventory || selectedNodeInventory) && test?.inventoryValid === true &&
      /^[a-f0-9]{64}$/.test(test?.inventoryId || '');
    const identityInvalid = browserInventory || selectedNodeInventory
      ? !inventoryValid : count > 1 || test?.incompleteIdentity === true;
    if (!baseId || identityInvalid || status === 'unknown' || status === 'skipped' || status === 'pending' || status === 'todo' ||
        !file || !expected.has(file)) incomplete = true;
    if (file && expected.has(file)) observedFiles.add(file);
    if (!suppliedFileCounts) {
      if (file && caseCounts.has(file)) caseCounts.set(file, caseCounts.get(file) + 1);
      else unassignedCases++;
    }
    if (file && expected.has(file) && status === 'failed') failedFiles.add(file);
    const durationMs = test?.durationMs;
    if (durationMs !== undefined && durationMs !== null && (!Number.isFinite(durationMs) || durationMs < 0 || durationMs > 86400000)) incomplete = true;
    const publicIdentity = browserInventory && inventoryValid ? `browser-node:${reportOccurrenceSalt}:${test.inventoryId}`
      : selectedNodeInventory && inventoryValid && test.incompleteIdentity === true
        ? `selected-node:${reportOccurrenceSalt}:${test.inventoryId}` : rawId;
    observedCases.push({ testId: testDigest(publicIdentity), status: status === 'unknown' ? 'unknown' : status,
      ...(Number.isFinite(durationMs) && durationMs >= 0 && durationMs <= 86400000 ? { durationMs } : {}),
      priority: status === 'failed' || status === 'unknown' });
  }
  if (suppliedFileCounts) {
    const assigned = [...caseCounts.values()].reduce((sum, count) => sum + count, 0);
    unassignedCases = Math.max(0, observedCaseCount - assigned);
  }
  if (outcome !== 'not-started' && [...expected].some(file => !observedFiles.has(file))) incomplete = true;
  return { observedCaseCount, observedCases, failedFiles, caseCounts, unassignedCases, hasFailedCase, runInvalid, incomplete };
}

function safeTestReport({ parsed, files, outcome, exitCode, signal, repro, sourceIdentity, sourceStable,
  nativeMode, diagnosticMode = nativeMode, inventoryMode, criticalPositiveStatus, execution, failureCategory, nativeStartup,
  nativeFailureBoundary }) {
  if (!['passed', 'failed', 'not-started', 'infrastructure-unknown'].includes(outcome)) throw new Error('Invalid diagnostic outcome.');
  const browserInventory = inventoryMode === BROWSER_NODE_DIAGNOSTIC_MODE;
  const selectedNodeInventory = inventoryMode === SELECTED_NODE_INVENTORY_MODE;
  if (inventoryMode !== undefined && !browserInventory && !selectedNodeInventory ||
      (diagnosticMode === BROWSER_NODE_DIAGNOSTIC_MODE) !== browserInventory ||
      browserInventory && !exactBrowserNodeFiles(files) ||
      selectedNodeInventory && (diagnosticMode !== SELECTED_NODE_INVENTORY_MODE || !validSelectedNodeFiles(files))) {
    throw new Error('Invalid source-bound diagnostic inventory selection.');
  }
  if (failureCategory !== undefined && (!FAILURE_CATEGORIES.has(failureCategory) || outcome === 'passed')) {
    throw new Error('Invalid diagnostic failure category.');
  }
  const expected = new Set(files.map(safeRelative));
  if (expected.size !== files.length || expected.has(null)) throw new Error('Invalid diagnostic files.');
  const cases = Array.isArray(parsed?.testCases) ? parsed.testCases : [];
  const inventory = inventoryCases({ parsed, cases, expected, browserInventory, selectedNodeInventory,
    sourceIdentity, sourceStable, outcome, exitCode, signal });
  const { observedCaseCount, observedCases, failedFiles, caseCounts, unassignedCases, hasFailedCase, runInvalid } = inventory;
  let { incomplete } = inventory;
  const priorityCases = observedCases.filter(test => test.priority);
  const otherCases = observedCases.filter(test => !test.priority);
  const retainedCases = !browserInventory && !selectedNodeInventory && nativeMode === undefined && outcome !== 'passed'
    ? priorityCases.slice(0, MAX_CASES).concat(otherCases.slice(0, Math.max(0, MAX_CASES - priorityCases.length)))
    : observedCases;
  const testCases = retainedCases.map(({ testId, status, durationMs }) => ({ testId, status,
    ...(durationMs !== undefined ? { durationMs } : {}) }));
  const sortedFailedFiles = [...failedFiles].sort();
  const retainedFailedFiles = nativeMode === undefined ? sortedFailedFiles.slice(0, MAX_FILES) : sortedFailedFiles;
  const omittedCases = observedCaseCount - testCases.length;
  const omittedFailedFiles = sortedFailedFiles.length - retainedFailedFiles.length;
  if (omittedCases || omittedFailedFiles) incomplete = true;
  const normalizedSignal = ['SIGABRT', 'SIGBUS', 'SIGFPE', 'SIGHUP', 'SIGILL', 'SIGINT', 'SIGKILL', 'SIGPIPE', 'SIGQUIT', 'SIGSEGV', 'SIGTERM'].includes(signal) ? signal : null;
  const normalizedExit = Number.isSafeInteger(exitCode) && exitCode >= 0 && exitCode <= 255 ? exitCode : null;
  const safeOutcome = outcome === 'not-started' ? 'not-started'
    : runInvalid ? 'infrastructure-unknown' : outcome === 'failed' && hasFailedCase ? 'failed'
      : incomplete ? 'infrastructure-unknown' : outcome;
  const reproductionNativeMode = nativeMode ?? (browserInventory ? BROWSER_NODE_DIAGNOSTIC_MODE : undefined);
  const trustedRepro = diagnosticReproduction(files, reproductionNativeMode,
    selectedNodeInventory ? SELECTED_NODE_INVENTORY_MODE : undefined);
  if (!repro || JSON.stringify(repro) !== JSON.stringify(trustedRepro)) throw new Error('Invalid diagnostic repro.');
  if (sourceIdentity !== undefined && sourceIdentity !== null &&
      (typeof sourceIdentity !== 'string' || !/^[a-f0-9]{64}$/.test(sourceIdentity))) throw new Error('Invalid diagnostic source identity.');
  if (sourceStable !== undefined && typeof sourceStable !== 'boolean') throw new Error('Invalid diagnostic source stability.');
  const nativeSummary = safeNativeModeSummary(nativeMode, criticalPositiveStatus);
  if (nativeSummary?.criticalPositive && nativeSummary.criticalPositive.status !== 'passed') incomplete = true;
  const caseInventory = { complete: !incomplete && cases.length > 0,
    files: [...caseCounts].map(([file, observedCases]) => ({ file, observedCases })), unassignedCases };
  if (browserInventory) caseInventory.mode = BROWSER_NODE_DIAGNOSTIC_MODE;
  if (selectedNodeInventory) caseInventory.mode = SELECTED_NODE_INVENTORY_MODE;
  const report = {
    version: 1,
    outcome: incomplete && outcome === 'passed' ? 'infrastructure-unknown' : safeOutcome,
    exitCode: normalizedExit,
    signal: normalizedSignal,
    failedFiles: retainedFailedFiles,
    testCases,
    truncation: { observedCases: observedCaseCount, omittedCases, omittedFailedFiles },
    caseInventory,
    reportRefs: [{ role: 'jest-json', name: 'native-jest-report.json', retained: false }],
    ...(sourceIdentity !== undefined || sourceStable !== undefined
      ? { source: { identity: sourceIdentity ?? null, stable: sourceStable === true } } : {}),
    ...(nativeSummary ? { native: nativeSummary } : {}),
    ...(execution ? { execution: safeExecution(execution) } : {}),
    ...(failureCategory ? { failureCategory } : {}),
    repro: trustedRepro
  };
  if (browserInventory && observedCaseCount > MAX_BROWSER_NODE_CASES) {
    report.failureCategory = 'report-budget';
    report.outcome = 'infrastructure-unknown';
    report.caseInventory.complete = false;
    report.testCases = [];
    report.truncation = { observedCases: observedCaseCount, omittedCases: observedCaseCount, omittedFailedFiles };
    return boundedBrowserReport(report, observedCaseCount);
  }
  if (selectedNodeInventory && observedCaseCount > MAX_SELECTED_NODE_CASES) {
    report.failureCategory = 'report-budget';
    report.outcome = 'infrastructure-unknown';
    report.caseInventory.complete = false;
    report.testCases = [];
    report.truncation = { observedCases: observedCaseCount, omittedCases: observedCaseCount, omittedFailedFiles };
    return boundedSelectedNodeReport(report, observedCaseCount);
  }
  const reportBudget = browserInventory ? BROWSER_NODE_REPORT_BYTES
    : selectedNodeInventory ? SELECTED_NODE_REPORT_BYTES : MAX_REPORT_BYTES;
  try { boundReport(report, reportBudget); }
  catch (error) {
    if ((!browserInventory && !selectedNodeInventory) || error.code !== 'DIAGNOSTIC_REPORT_LIMIT') throw error;
    report.failureCategory = 'report-budget';
    report.outcome = 'infrastructure-unknown';
    report.caseInventory.complete = false;
    return browserInventory ? boundedBrowserReport(report, observedCaseCount)
      : boundedSelectedNodeReport(report, observedCaseCount);
  }
  const result = withNativeStartup(report, { nativeMode, files, outcome, exitCode, signal, sourceStable, failureCategory, nativeStartup }, reportBudget);
  if (exactNativeStartupDiagnostic(nativeMode, files) && result.outcome === 'failed' && result.exitCode === 1 &&
      result.signal === null && result.source?.stable === true && result.failureCategory === 'child-failed' &&
      result.caseInventory.complete === true) {
    const boundary = parseDiagnosticFailureBoundary(nativeFailureBoundary);
    if (boundary) {
      const extended = { ...result, nativeFailureBoundary: boundary };
      if (Buffer.byteLength(JSON.stringify(extended)) <= reportBudget) return extended;
    }
  }
  return result;
}

module.exports = { safeRelative, safeTestReport, safeNativeModeSummary, safeExecution, testDigest, cohortReproduction,
  diagnosticReproduction, boundReport, MAX_REPORT_BYTES, BROWSER_NODE_REPORT_BYTES, SELECTED_NODE_REPORT_BYTES,
  MAX_REPRO_BYTES, PREFLIGHT_RESULT_BYTES,
  FAILURE_CATEGORIES, BROWSER_NODE_DIAGNOSTIC_MODE, BROWSER_NODE_FILES, MAX_BROWSER_NODE_CASES,
  SELECTED_NODE_INVENTORY_MODE, MAX_SELECTED_NODE_FILES, MAX_SELECTED_NODE_CASES, validSelectedNodeFiles,
  exactBrowserNodeFiles, computeSelectedSourceIdentity, buildBrowserNodeInventory, buildSelectedNodeInventory };
