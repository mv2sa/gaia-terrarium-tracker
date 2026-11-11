'use strict';

const path = require('path');
const { ALL_STAGE_COMMANDS, commandsForStage, commandIdentity } = require('./command-manifest');
const { PREFLIGHT_TEST_FILES } = require('./delivery-preflight-profile');
const { git } = require('./candidate-inputs');
const { runLanes, laneTmpDir } = require('./lane-runner');
const { prepareScratch, buildCommandEnv, tmpScratchDir } = require('./scratch-env');
const fs = require('fs');
const crypto = require('crypto');
const { DIAGNOSTIC_MODE_FILES, BROWSER_NODE_DIAGNOSTIC_MODE } = require('./native-qualification-profile');
const { loadRegistry, validateComparisonExecutions, VISUAL_REPORT_ROLES } = require('./visual-comparison-results');
const browserCohort = require('./browser-cohort');
const { SELECTED_NODE_INVENTORY_MODE } = require('./delivery-preflight-profile');
const { MAX_SELECTED_TEST_FILES, NODE_TEST, safeChangedPath, parseNameStatusDiff, selectDependentTests } =
  require('./delivery-test-selection');

const MAX_CHANGED_TESTS = 100;
const READY_COHORTS = Object.freeze(['native', 'browser']);
const NATIVE_COHORT_MODE = 'diagnostic-native-cohort-v1';
const BARRIER_STAGES = Object.freeze(['structure', 'lint']);
function selectionError(code) { return Object.assign(new Error(code), { code }); }
const UI_PATH = /^(?:public\/|playwright(?:\.[^/]+)?\.js$|tests\/(?:visual|smoke|arcadia-browser|evergreen-browser)\/|tests\/.*(?:visual|browser).*\.spec\.js$|DESIGN\.md$)/;
const PYTHON_PATH = /^(?:vision\/|sensors\/|tests\/.*(?:vision|python|sensor).*\.py$)/;
const DELIVERY_PATH = /^(?:scripts\/(?:local-ci|delivery|test-hygiene)\/|scripts\/(?:detect-flaky-tests|check-test-hygiene|local-ci)\.js$|tests\/(?:delivery|local-ci)-)/;
const PIN_CATALOG = 'tools/blue-whale/bw-c20-durable-admission/pilot-writer-dispositions-data.js';
const VISUAL_REPORTER = 'tests/visual-comparison-reporter.js';
const DOC_PATH = /^(?:docs\/|README(?:\.md)?$)/;

function classifyFiles(files, ownedPaths = new Set()) {
  if (!Array.isArray(files) || files.length > 20000 || files.some(file => !safeChangedPath(file))) return { profile: 'mixed', impactAssessed: false, categories: [] };
  const categories = new Set();
  let unknownProduction = false;
  for (const file of files) {
    if (UI_PATH.test(file)) categories.add('ui');
    else if (PYTHON_PATH.test(file)) categories.add('python');
    else if (DELIVERY_PATH.test(file) || NODE_TEST.test(file) || file === PIN_CATALOG || file === VISUAL_REPORTER || ownedPaths.has(file)) categories.add('delivery');
    else if (DOC_PATH.test(file)) categories.add('docs');
    else unknownProduction = true;
  }
  if (unknownProduction || categories.size > 1) return { profile: 'mixed', impactAssessed: !unknownProduction, categories: [...categories].sort() };
  if (categories.size === 0) return { profile: 'mixed', impactAssessed: false, categories: [] };
  return { profile: [...categories][0], impactAssessed: true, categories: [...categories] };
}

function changedEntriesForCandidate({ cwd, candidate, gitImpl = git } = {}) {
  if (!candidate || !/^[a-f0-9]{40,64}$/.test(candidate.comparisonBase || '') || !/^[a-f0-9]{40,64}$/.test(candidate.candidateTree || '')) {
    throw selectionError('READY_CANDIDATE_BINDING_INVALID');
  }
  const raw = gitImpl(cwd, ['diff', '--name-status', '-z', '--no-ext-diff', '--no-textconv', '--find-renames',
    candidate.comparisonBase, candidate.candidateTree]);
  try { return parseNameStatusDiff(String(raw)); }
  catch (error) { throw selectionError(error?.code === 'READY_CHANGED_PATH_LIMIT' ? error.code : 'READY_CHANGED_PATH_INVALID'); }
}

function changedFilesForCandidate(options = {}) {
  return [...new Set(changedEntriesForCandidate(options).flatMap(entry => entry.paths))].sort();
}

function nodeCommand(files, nativeMode, inventoryMode) {
  const entry = "const {runInstrumentedDiagnostic}=require('./scripts/local-ci/node-tests');" +
    `runInstrumentedDiagnostic({rootDir:process.cwd(),files:${JSON.stringify(files)}` +
    `${nativeMode ? `,nativeMode:${JSON.stringify(nativeMode)}` : ''}` +
    `${inventoryMode ? `,inventoryMode:${JSON.stringify(inventoryMode)}` : ''}}).then(r=>{process.exitCode=r.exitCode},()=>{process.exitCode=2});`;
  return Object.freeze({ id: 'delivery-ready-node', stage: 'node', run: Object.freeze({ cmd: 'node', args: Object.freeze(['-e', entry]) }) });
}

function testSourceLintCommand(files) {
  const entry = "require('./scripts/local-ci/test-source-lint').lintSelectedTestSources(JSON.parse(process.argv[1]))" +
    '.then(r=>{process.exitCode=r.ok?0:1},()=>{process.exitCode=2})';
  return Object.freeze({ id: 'delivery-ready-test-source-lint', stage: 'lint',
    run: Object.freeze({ cmd: 'node', args: Object.freeze(['-e', entry, JSON.stringify(files)]) }) });
}

function selectProfile({ cwd, candidate, gitImpl = git, cohort } = {}) {
  if (cohort !== undefined && !READY_COHORTS.includes(cohort)) throw new Error('READY_COHORT_INVALID');
  const changedEntries = changedEntriesForCandidate({ cwd, candidate, gitImpl });
  const changedFiles = [...new Set(changedEntries.flatMap(entry => entry.paths))].sort();
  const dependencies = selectDependentTests(changedEntries);
  const classification = classifyFiles(changedFiles, new Set(dependencies.matchedPaths));
  const changedTests = [...new Set(changedEntries.flatMap(entry => entry.candidatePaths).filter(file => NODE_TEST.test(file)))].sort();
  if (cohort === undefined && changedTests.length > MAX_CHANGED_TESTS) throw selectionError('READY_TEST_SELECTION_LIMIT');
  if (cohort === undefined && PREFLIGHT_TEST_FILES.some(file => changedEntries.some(entry =>
    entry.status === 'D' && entry.paths[0] === file || entry.status.startsWith('R') && entry.paths[0] === file))) {
    throw selectionError('READY_REQUIRED_TEST_MISSING');
  }
  const impactAssessed = classification.impactAssessed && dependencies.unsupportedPaths.length === 0;
  const diagnosticMode = cohort === 'native' ? NATIVE_COHORT_MODE
    : cohort === 'browser' ? BROWSER_NODE_DIAGNOSTIC_MODE : undefined;
  const inventoryMode = cohort === undefined ? SELECTED_NODE_INVENTORY_MODE : undefined;
  const nodeFiles = cohort === 'native' ? [...DIAGNOSTIC_MODE_FILES[NATIVE_COHORT_MODE]]
    : cohort === 'browser' ? [...DIAGNOSTIC_MODE_FILES[BROWSER_NODE_DIAGNOSTIC_MODE]]
      : [...new Set([...PREFLIGHT_TEST_FILES, ...changedTests, ...dependencies.tests])].sort();
  if (cohort === undefined && nodeFiles.length > MAX_SELECTED_TEST_FILES) throw selectionError('READY_TEST_SELECTION_LIMIT');
  const selected = new Map();
  for (const stage of BARRIER_STAGES) for (const command of commandsForStage(stage)) selected.set(command.id, command);
  const lintCommand = testSourceLintCommand(nodeFiles);
  const dynamicNode = nodeCommand(nodeFiles, diagnosticMode, inventoryMode);
  if ([lintCommand, dynamicNode].some(command => commandIdentity(command).length > 8192)) {
    throw selectionError('READY_TEST_SELECTION_LIMIT');
  }
  selected.set(lintCommand.id, lintCommand);
  selected.set(dynamicNode.id, dynamicNode);
  const stages = [...BARRIER_STAGES, 'node'];

  if (cohort === 'browser') {
    for (const command of commandsForStage('frontend')) selected.set(command.id, command);
    selected.set(browserCohort.command.id, browserCohort.command);
    for (const command of commandsForStage('visual')) selected.set(command.id, command);
    stages.push('frontend', 'browser', 'visual');
  } else if (cohort === undefined && classification.categories.includes('ui')) {
    for (const stage of ['frontend', 'browser', 'visual']) {
      for (const command of commandsForStage(stage)) selected.set(command.id, command);
      stages.push(stage);
    }
  }
  if (cohort === undefined && classification.categories.includes('python')) {
    for (const command of commandsForStage('python')) selected.set(command.id, command);
    stages.push('python');
  }
  if (classification.categories.includes('delivery') && !stages.includes('node')) stages.push('node');

  // Keep the command list in canonical gate order and bind each exact command identity.
  const commands = ALL_STAGE_COMMANDS.filter(command => selected.has(command.id));
  const firstHeavy = commands.findIndex(command => !BARRIER_STAGES.includes(command.stage));
  commands.splice(firstHeavy < 0 ? commands.length : firstHeavy, 0, lintCommand, dynamicNode);
  if (cohort === 'browser') commands.splice(commands.findIndex(command => command.stage === 'visual'), 0, browserCohort.command);
  const stageOrder = BARRIER_STAGES.concat(['node', 'frontend', 'python', 'browser', 'visual'].filter(stage => stages.includes(stage)));
  return {
    profile: classification.profile,
    ...(cohort ? { cohort } : {}),
    impactAssessed,
    categories: classification.categories,
    changedFiles,
    selectedTestFiles: nodeFiles,
    selectedCommandIds: commands.map(command => command.id),
    expectedCommands: commands.map(commandIdentity),
    trustedCommands: commands,
    stages: [...new Set(stageOrder)],
    omittedStages: ['structure', 'lint', 'node', 'frontend', 'python', 'browser', 'visual'].filter(stage => !stageOrder.includes(stage)),
    fullGateRequired: true,
    readyAdvisory: impactAssessed
  };
}

function describeProfile(profile, selectedChecksPassed) {
  return { name: profile.profile, impactAssessed: profile.impactAssessed, categories: profile.categories,
    ...(profile.cohort ? { cohort: profile.cohort } : {}),
    selectedTestFiles: profile.selectedTestFiles, selectedCommandIds: profile.selectedCommandIds,
    omittedStages: profile.omittedStages, fullGateRequired: true, ready: false,
    selectedChecksPassed: selectedChecksPassed === true };
}

function readVisualReport(cwd, command, registry, expectedRole = VISUAL_REPORT_ROLES.full) {
  const name = `.local-ci-tmp/visual-comparisons/${command.id}.json`;
  const file = path.join(cwd, name);
  const directory = path.dirname(file);
  const dirStat = fs.lstatSync(directory);
  const stat = fs.lstatSync(file);
  if (!dirStat.isDirectory() || dirStat.isSymbolicLink() || dirStat.uid !== process.getuid() || (dirStat.mode & 0o077) ||
      !stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.uid !== process.getuid() ||
      (stat.mode & 0o077) || stat.size > 1024 * 1024 || fs.realpathSync(file) !== file) throw new Error('READY_VISUAL_REPORT_UNSAFE');
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  let bytes;
  try {
    const opened = fs.fstatSync(fd);
    if (opened.dev !== stat.dev || opened.ino !== stat.ino || opened.size !== stat.size || opened.nlink !== 1) throw new Error('READY_VISUAL_REPORT_CHANGED');
    const buffer = Buffer.alloc(stat.size + 1);
    let length = 0, count;
    while (length < buffer.length && (count = fs.readSync(fd, buffer, length, buffer.length - length, null))) length += count;
    const after = fs.fstatSync(fd);
    if (length !== stat.size || after.mtimeMs !== stat.mtimeMs || after.ctimeMs !== stat.ctimeMs) throw new Error('READY_VISUAL_REPORT_CHANGED');
    bytes = buffer.subarray(0, length);
  } finally { fs.closeSync(fd); }
  const report = JSON.parse(bytes.toString('utf8'));
  const reportKeys = 'authority,commandId,completeInventory,executions,ok,role,summary,timestamp,version';
  const summaryKeys = 'completeInventory,executedCases,failedComparisons,passed,registeredCases,totalExecutions';
  if (!report || Object.keys(report).sort().join(',') !== reportKeys || report.authority !== false || report.version !== 1 ||
      report.commandId !== command.id || report.role !== expectedRole ||
      typeof report.ok !== 'boolean' || typeof report.timestamp !== 'string' || !Number.isFinite(Date.parse(report.timestamp)) ||
      !report.summary || Object.keys(report.summary).sort().join(',') !== summaryKeys ||
      !Array.isArray(report.executions)) throw new Error('READY_VISUAL_REPORT_INVALID');
  const browserRole = expectedRole === VISUAL_REPORT_ROLES.browser;
  if (report.completeInventory !== !browserRole || report.summary.completeInventory !== report.completeInventory ||
      report.summary.passed !== report.ok) throw new Error('READY_VISUAL_REPORT_INVALID');
  const validated = validateComparisonExecutions({ commandId: command.id, executions: report.executions,
    registry, requireComplete: !browserRole, mode: browserRole ? 'browser' : 'visual' });
  if (validated.unknownCount !== 0 || validated.malformedCount !== 0 || validated.duplicates.length !== 0) {
    throw new Error('READY_VISUAL_REPORT_INVALID');
  }
  const summary = validated.summary;
  if (report.summary.registeredCases !== summary.registeredCases || report.summary.executedCases !== summary.executedCases ||
      report.summary.totalExecutions !== summary.totalExecutions || report.summary.failedComparisons !== summary.failedComparisons ||
      report.completeInventory !== summary.completeInventory || report.ok && !validated.ok) throw new Error('READY_VISUAL_REPORT_MISMATCH');
  if (browserRole && report.executions.length !== 0) throw new Error('READY_BROWSER_VISUAL_COMPARISON_PRESENT');
  const caseIds = registry.filter(entry => entry.commandId === command.id).map(entry => entry.caseId).sort();
  return { commandId: command.id, role: expectedRole, name, retained: false,
    sha256: crypto.createHash('sha256').update(bytes).digest('hex'), completeInventory: report.completeInventory,
    passed: report.ok, caseIds: browserRole ? [] : caseIds,
    caseInventory: report.executions.map(({ version, caseId, snapshotName, project, testId, status, soft }) =>
      ({ version, caseId, snapshotName, project, testId, status, soft })),
    summary: { registeredCases: summary.registeredCases, executedCases: summary.executedCases,
      totalExecutions: summary.totalExecutions, failedComparisons: summary.failedComparisons,
      completeInventory: summary.completeInventory, passed: report.ok } };
}

function buildBrowserCohortReport({ cwd, profile, candidateTree } = {}) {
  const registry = loadRegistry();
  const visualCommands = profile.trustedCommands.filter(command => command.stage === 'visual');
  let browser = null;
  try {
    const raw = require('../delivery/admin-store-private').readPrivateRegularFile(path.join(cwd, browserCohort.REPORT), { maxBytes: 128 * 1024 }).text;
    browser = browserCohort.validateBrowserReport(JSON.parse(raw), candidateTree);
  } catch (_) { /* Missing or malformed native evidence stays incomplete. */ }
  const reports = visualCommands.map(command => {
    const expectedCaseIds = registry.filter(entry => entry.commandId === command.id).map(entry => entry.caseId).sort();
    try { return readVisualReport(cwd, command, registry); }
    catch (_) { return { commandId: command.id, role: 'unavailable', name: `.local-ci-tmp/visual-comparisons/${command.id}.json`,
      retained: false, sha256: null, completeInventory: false, passed: false, caseIds: expectedCaseIds,
      caseInventory: [], summary: null }; }
  });
  const completeInventory = reports.length === visualCommands.length && reports.every(report => report.completeInventory) &&
    browser?.completeInventory === true;
  return { version: 1, cohort: 'browser', candidateTree, completeInventory,
    passed: completeInventory && browser.outcome === 'passed' && reports.every(report => report.passed), browser, reports };
}

function validateBrowserCohortReport(report, { profile, candidateTree } = {}) {
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(candidateTree || '') ||
      !report || Object.keys(report).sort().join(',') !== 'browser,candidateTree,cohort,completeInventory,passed,reports,version' ||
      report.version !== 1 || report.cohort !== 'browser' || report.candidateTree !== candidateTree ||
      typeof report.completeInventory !== 'boolean' || typeof report.passed !== 'boolean' ||
      !Array.isArray(report.reports)) return null;
  const registry = loadRegistry();
  const visualCommands = profile.trustedCommands.filter(command => command.stage === 'visual');
  if (report.reports.length !== visualCommands.length) return null;
  const browser = report.browser === null ? null : browserCohort.validateBrowserReport(report.browser, candidateTree);
  if (report.browser !== null && !browser) return null;
  const reports = [];
  for (let index = 0; index < visualCommands.length; index++) {
    const command = visualCommands[index], item = report.reports[index];
    const expectedCaseIds = registry.filter(entry => entry.commandId === command.id).map(entry => entry.caseId).sort();
    if (!item || Object.keys(item).sort().join(',') !== 'caseIds,caseInventory,commandId,completeInventory,name,passed,retained,role,sha256,summary' ||
        item.commandId !== command.id || item.name !== `.local-ci-tmp/visual-comparisons/${command.id}.json` ||
        item.retained !== false || typeof item.completeInventory !== 'boolean' || typeof item.passed !== 'boolean' ||
        !Array.isArray(item.caseIds) || JSON.stringify(item.caseIds) !== JSON.stringify(expectedCaseIds) ||
        !Array.isArray(item.caseInventory)) return null;
    if (item.role === 'unavailable') {
      if (item.sha256 !== null || item.completeInventory || item.passed || item.summary !== null || item.caseInventory.length) return null;
    } else {
      if (item.role !== VISUAL_REPORT_ROLES.full || !/^[a-f0-9]{64}$/.test(item.sha256 || '') ||
          !item.summary || Object.keys(item.summary).sort().join(',') !==
            'completeInventory,executedCases,failedComparisons,passed,registeredCases,totalExecutions' ||
          typeof item.summary.passed !== 'boolean' || item.summary.passed !== item.passed ||
          item.summary.completeInventory !== item.completeInventory ||
           ![item.summary.registeredCases, item.summary.executedCases, item.summary.totalExecutions, item.summary.failedComparisons]
             .every(value => Number.isSafeInteger(value) && value >= 0) ||
           item.summary.registeredCases !== expectedCaseIds.length ||
           item.completeInventory && item.summary.executedCases !== expectedCaseIds.length) return null;
      const inventory = validateComparisonExecutions({ commandId: command.id, executions: item.caseInventory,
        registry, requireComplete: true, mode: 'visual' });
      if (inventory.unknownCount !== 0 || inventory.malformedCount !== 0 || inventory.duplicates.length !== 0 ||
          inventory.summary.registeredCases !== item.summary.registeredCases ||
          inventory.summary.executedCases !== item.summary.executedCases ||
          inventory.summary.totalExecutions !== item.summary.totalExecutions ||
          inventory.summary.failedComparisons !== item.summary.failedComparisons ||
          item.completeInventory !== inventory.summary.completeInventory || item.passed && !inventory.ok) return null;
      reports.push(item);
    }
  }
  const completeInventory = report.reports.length === visualCommands.length && report.reports.every(item => item.completeInventory) &&
    browser?.completeInventory === true;
  const passed = completeInventory && browser.outcome === 'passed' && report.reports.every(item => item.passed);
  if (report.completeInventory !== completeInventory || report.passed !== passed) return null;
  return { version: 1, cohort: 'browser', candidateTree, completeInventory, passed,
    browser, reports: report.reports };
}

async function executeDeliveryReady({ cwd = process.cwd(), baseEnv = process.env, signal,
  bindingPath = path.join(cwd, '.local-ci-tmp/delivery-ready-binding.json'),
  runLanesImpl = runLanes, gitImpl = git } = {}) {
  if (fs.existsSync(path.join(cwd, '.local-ci-tmp/delivery-diagnostic-report.json'))) throw new Error('READY_DIAGNOSTIC_REPORT_SLOT_OCCUPIED');
  const binding = JSON.parse(fs.readFileSync(bindingPath, 'utf8'));
  if (binding.version !== 1 || binding.root !== cwd || typeof binding.origin !== 'string' ||
      !/^[a-f0-9]{40,64}$/.test(binding.candidateTree || '') || !/^[a-f0-9]{40,64}$/.test(binding.comparisonBase || '') ||
      Object.keys(binding).sort().join(',') !== (binding.cohort === undefined
        ? 'candidateTree,comparisonBase,origin,root,version' : 'candidateTree,cohort,comparisonBase,origin,root,version') ||
      binding.cohort !== undefined && !READY_COHORTS.includes(binding.cohort)) {
    throw new Error('READY_BINDING_INVALID');
  }
  const candidate = { candidateTree: binding.candidateTree, comparisonBase: binding.comparisonBase };
  const profile = selectProfile({ cwd, candidate, gitImpl, cohort: binding.cohort });
  const selected = profile.trustedCommands;
  const out = { write: () => true };
  prepareScratch({ opts: { root: cwd } });
  const tmpRoot = tmpScratchDir({ root: cwd });
  const envFor = (command, stage, lane) => {
    const env = buildCommandEnv(command, { baseEnv, opts: { root: cwd } });
    env.TMPDIR = laneTmpDir(tmpRoot, lane);
    fs.mkdirSync(env.TMPDIR, { recursive: true, mode: 0o700 });
    return env;
  };
  const run = await runLanesImpl({
    stageOrder: profile.stages,
    allCommands: selected,
    cwd,
    envFor,
    out,
    commandsForStageImpl: stage => selected.filter(command => command.stage === stage),
    runCommandImpl: undefined
  });
  const diagnosticReport = readDiagnosticReport(cwd);
  const expectedNativeMode = profile.cohort === 'native' ? NATIVE_COHORT_MODE
    : profile.cohort === 'browser' ? BROWSER_NODE_DIAGNOSTIC_MODE : undefined;
  const expectedInventoryMode = profile.cohort === undefined ? SELECTED_NODE_INVENTORY_MODE
    : profile.cohort === 'browser' ? BROWSER_NODE_DIAGNOSTIC_MODE : undefined;
  const expectedRepro = require('./diagnostic-report').diagnosticReproduction(profile.selectedTestFiles,
    expectedNativeMode, expectedInventoryMode === SELECTED_NODE_INVENTORY_MODE ? expectedInventoryMode : undefined);
  const reportSelectionMatches = Boolean(diagnosticReport && diagnosticReport.caseInventory?.mode === expectedInventoryMode &&
    JSON.stringify(diagnosticReport.repro) === JSON.stringify(expectedRepro));
  const nodeReportComplete = diagnosticReport?.outcome === 'passed' && diagnosticReport.source?.stable === true &&
    diagnosticReport.caseInventory?.complete === true && diagnosticReport.execution?.coverageProvider === 'babel' &&
    diagnosticReport.execution.maxWorkers === 4 && diagnosticReport.execution.coverageEntries === diagnosticReport.execution.eligibleSources &&
    reportSelectionMatches && (profile.cohort !== 'browser' ||
      JSON.stringify(profile.selectedTestFiles) === JSON.stringify(DIAGNOSTIC_MODE_FILES[BROWSER_NODE_DIAGNOSTIC_MODE]));
  const nativePositivePassed = profile.cohort !== 'native' ||
    diagnosticReport?.native?.mode === NATIVE_COHORT_MODE && diagnosticReport.native.criticalPositive?.status === 'passed';
  const cohortReport = profile.cohort === 'browser'
    ? buildBrowserCohortReport({ cwd, profile, candidateTree: binding.candidateTree }) : undefined;
  const browserReportPassed = profile.cohort !== 'browser' ||
    Boolean(validateBrowserCohortReport(cohortReport, { profile, candidateTree: binding.candidateTree })?.passed);
  const selectedChecksPassed = run.success && profile.readyAdvisory && nodeReportComplete && nativePositivePassed && browserReportPassed;
  return {
    commands: profile.expectedCommands,
    wallTimeMs: run.wallTimeMs,
    profile: describeProfile(profile, selectedChecksPassed),
    ...(diagnosticReport ? { diagnosticReport } : {}),
    ...(cohortReport ? { cohortReport } : {}),
    results: run.results.map(({ id, status, exitCode, signal, durationMs }) => ({ id, status, exitCode: Number.isSafeInteger(exitCode) ? exitCode : null,
      signal: typeof signal === 'string' ? signal : null,
      durationMs: Number.isFinite(durationMs) && durationMs >= 0 && durationMs <= 86400000 ? durationMs : null })),
    fullRun: false,
    receiptPublished: false,
    authority: false
  };
}

function readDiagnosticReport(cwd) {
  const file = path.join(cwd, '.local-ci-tmp/delivery-diagnostic-report.json');
  if (!fs.existsSync(file)) return null;
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.uid !== process.getuid() ||
      (stat.mode & 0o077) || stat.size > 128 * 1024 || fs.realpathSync(file) !== file) throw new Error('READY_DIAGNOSTIC_REPORT_UNSAFE');
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const opened = fs.fstatSync(fd);
    if (opened.ino !== stat.ino || opened.dev !== stat.dev || opened.nlink !== 1 || opened.size !== stat.size) throw new Error('READY_DIAGNOSTIC_REPORT_CHANGED');
    const bytes = fs.readFileSync(fd);
    const after = fs.fstatSync(fd);
    if (bytes.length !== stat.size || after.mtimeMs !== stat.mtimeMs || after.ctimeMs !== stat.ctimeMs) throw new Error('READY_DIAGNOSTIC_REPORT_CHANGED');
    const value = JSON.parse(bytes.toString('utf8'));
    if (!['passed', 'failed', 'not-started', 'infrastructure-unknown'].includes(value.outcome)) throw new Error('READY_DIAGNOSTIC_REPORT_INVALID');
    return require('./failure-summary').safeDiagnosticPayload(value);
  } finally { fs.closeSync(fd); }
}

module.exports = { selectProfile, describeProfile, classifyFiles, changedEntriesForCandidate, changedFilesForCandidate,
  nodeCommand, testSourceLintCommand, executeDeliveryReady, readDiagnosticReport, buildBrowserCohortReport,
  validateBrowserCohortReport, READY_COHORTS, NATIVE_COHORT_MODE, MAX_CHANGED_TESTS, MAX_SELECTED_TEST_FILES };
