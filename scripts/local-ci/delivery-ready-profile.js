'use strict';

const path = require('path');
const { ALL_STAGE_COMMANDS, commandsForStage, commandIdentity } = require('./command-manifest');
const { PREFLIGHT_TEST_FILES } = require('./delivery-preflight-profile');
const { git } = require('./candidate-inputs');
const { runLanes, laneTmpDir } = require('./lane-runner');
const { prepareScratch, buildCommandEnv, tmpScratchDir } = require('./scratch-env');
const fs = require('fs');

const MAX_CHANGED_TESTS = 100;
const BARRIER_STAGES = Object.freeze(['structure', 'lint']);
const UI_PATH = /^(?:public\/|playwright(?:\.[^/]+)?\.js$|tests\/(?:visual|smoke|arcadia-browser|evergreen-browser)\/|tests\/.*(?:visual|browser).*\.spec\.js$|DESIGN\.md$)/;
const PYTHON_PATH = /^(?:vision\/|sensors\/|tests\/.*(?:vision|python|sensor).*\.py$)/;
const DELIVERY_PATH = /^(?:scripts\/(?:local-ci|delivery)\/|tests\/(?:delivery|local-ci)-)/;
const DOC_PATH = /^(?:docs\/|README(?:\.md)?$)/;
const NODE_TEST = /^tests\/[A-Za-z0-9_./-]+\.test\.js$/;

function safeChangedPath(file) {
  return typeof file === 'string' && file.length <= 512 && !path.isAbsolute(file) && !file.includes('\\') &&
    /^[A-Za-z0-9_./-]+$/.test(file) && file.split('/').every(part => part && part !== '.' && part !== '..' && part !== '.git');
}

function classifyFiles(files) {
  if (!Array.isArray(files) || files.length > 20000 || files.some(file => !safeChangedPath(file))) return { profile: 'mixed', impactAssessed: false, categories: [] };
  const categories = new Set();
  let unknownProduction = false;
  for (const file of files) {
    if (UI_PATH.test(file)) categories.add('ui');
    else if (PYTHON_PATH.test(file)) categories.add('python');
    else if (DELIVERY_PATH.test(file) || NODE_TEST.test(file)) categories.add('delivery');
    else if (DOC_PATH.test(file)) categories.add('docs');
    else unknownProduction = true;
  }
  if (unknownProduction || categories.size > 1) return { profile: 'mixed', impactAssessed: !unknownProduction, categories: [...categories].sort() };
  if (categories.size === 0) return { profile: 'mixed', impactAssessed: false, categories: [] };
  return { profile: [...categories][0], impactAssessed: true, categories: [...categories] };
}

function changedFilesForCandidate({ cwd, candidate, gitImpl }) {
  if (!candidate || !/^[a-f0-9]{40,64}$/.test(candidate.comparisonBase || '') || !/^[a-f0-9]{40,64}$/.test(candidate.candidateTree || '')) {
    throw new Error('READY_CANDIDATE_BINDING_INVALID');
  }
  const raw = gitImpl(cwd, ['diff', '--name-only', '-z', '--no-ext-diff', '--no-textconv', candidate.comparisonBase, candidate.candidateTree]);
  const files = String(raw).split('\0').filter(Boolean);
  if (files.some(file => !safeChangedPath(file))) throw new Error('READY_CHANGED_PATH_INVALID');
  return files;
}

function nodeCommand(files) {
  const entry = "const {runInstrumentedDiagnostic}=require('./scripts/local-ci/node-tests');" +
    `runInstrumentedDiagnostic({rootDir:process.cwd(),files:${JSON.stringify(files)}}).then(r=>{process.exitCode=r.exitCode},()=>{process.exitCode=2});`;
  return Object.freeze({ id: 'delivery-ready-node', stage: 'node', run: Object.freeze({ cmd: 'node', args: Object.freeze(['-e', entry]) }) });
}

function selectProfile({ cwd, candidate, gitImpl = git }) {
  const changedFiles = changedFilesForCandidate({ cwd, candidate, gitImpl });
  const classification = classifyFiles(changedFiles);
  const changedTests = changedFiles.filter(file => NODE_TEST.test(file));
  if (changedTests.length > MAX_CHANGED_TESTS) throw new Error('READY_TEST_SELECTION_LIMIT');
  const nodeFiles = [...new Set([...PREFLIGHT_TEST_FILES, ...changedTests])].sort();
  const selected = new Map();
  for (const stage of BARRIER_STAGES) for (const command of commandsForStage(stage)) selected.set(command.id, command);
  const dynamicNode = nodeCommand(nodeFiles);
  selected.set(dynamicNode.id, dynamicNode);
  const stages = [...BARRIER_STAGES, 'node'];

  if (classification.categories.includes('ui')) {
    for (const stage of ['frontend', 'browser', 'visual']) {
      for (const command of commandsForStage(stage)) selected.set(command.id, command);
      stages.push(stage);
    }
  }
  if (classification.categories.includes('python')) {
    for (const command of commandsForStage('python')) selected.set(command.id, command);
    stages.push('python');
  }
  if (classification.categories.includes('delivery') && !stages.includes('node')) stages.push('node');

  // Keep the command list in canonical gate order and bind each exact command identity.
  const commands = ALL_STAGE_COMMANDS.filter(command => selected.has(command.id));
  const firstHeavy = commands.findIndex(command => !BARRIER_STAGES.includes(command.stage));
  commands.splice(firstHeavy < 0 ? commands.length : firstHeavy, 0, dynamicNode);
  const stageOrder = BARRIER_STAGES.concat(['node', 'frontend', 'python', 'browser', 'visual'].filter(stage => stages.includes(stage)));
  return {
    profile: classification.profile,
    impactAssessed: classification.impactAssessed,
    categories: classification.categories,
    changedFiles,
    selectedTestFiles: nodeFiles,
    selectedCommandIds: commands.map(command => command.id),
    expectedCommands: commands.map(commandIdentity),
    trustedCommands: commands,
    stages: [...new Set(stageOrder)],
    omittedStages: ['structure', 'lint', 'node', 'frontend', 'python', 'browser', 'visual'].filter(stage => !stageOrder.includes(stage)),
    fullGateRequired: true,
    readyAdvisory: classification.impactAssessed
  };
}

function describeProfile(profile, selectedChecksPassed) {
  return { name: profile.profile, impactAssessed: profile.impactAssessed, categories: profile.categories,
    selectedTestFiles: profile.selectedTestFiles, selectedCommandIds: profile.selectedCommandIds,
    omittedStages: profile.omittedStages, fullGateRequired: true, ready: false,
    selectedChecksPassed: selectedChecksPassed === true };
}

async function executeDeliveryReady({ cwd = process.cwd(), baseEnv = process.env, signal,
  bindingPath = path.join(cwd, '.local-ci-tmp/delivery-ready-binding.json'),
  runLanesImpl = runLanes, gitImpl = git } = {}) {
  if (fs.existsSync(path.join(cwd, '.local-ci-tmp/delivery-diagnostic-report.json'))) throw new Error('READY_DIAGNOSTIC_REPORT_SLOT_OCCUPIED');
  const binding = JSON.parse(fs.readFileSync(bindingPath, 'utf8'));
  if (binding.version !== 1 || binding.root !== cwd || typeof binding.origin !== 'string' ||
      !/^[a-f0-9]{40,64}$/.test(binding.candidateTree || '') || !/^[a-f0-9]{40,64}$/.test(binding.comparisonBase || '')) {
    throw new Error('READY_BINDING_INVALID');
  }
  const candidate = { candidateTree: binding.candidateTree, comparisonBase: binding.comparisonBase };
  const profile = selectProfile({ cwd, candidate, gitImpl });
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
  return {
    commands: profile.expectedCommands,
    wallTimeMs: run.wallTimeMs,
    profile: describeProfile(profile, run.success && profile.readyAdvisory),
    ...(diagnosticReport ? { diagnosticReport } : {}),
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
    if (value.version !== 1 || !['failed', 'not-started', 'infrastructure-unknown'].includes(value.outcome)) throw new Error('READY_DIAGNOSTIC_REPORT_INVALID');
    return value;
  } finally { fs.closeSync(fd); }
}

module.exports = { selectProfile, describeProfile, classifyFiles, changedFilesForCandidate, nodeCommand, executeDeliveryReady, readDiagnosticReport, MAX_CHANGED_TESTS };
