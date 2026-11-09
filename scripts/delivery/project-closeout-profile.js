'use strict';

const fs = require('fs');
const path = require('path');
const { performance } = require('perf_hooks');
const { commandIdentity } = require('../local-ci/command-manifest');
const { PROJECT_CLOSEOUT_COMMANDS, signalBoundSpawn } = require('../local-ci/admin-profile');
const { spawnCommand, laneTmpDir, validResult } = require('../local-ci/lane-runner');
const { prepareScratch, buildCommandEnv, tmpScratchDir } = require('../local-ci/scratch-env');
const { readPrivateRegularFile, writeExclusivePrivateFile } = require('./admin-store-private');
const { ACCEPTANCE_CLASS, COMMANDS, canonicalJsonString } = require('./project-closeout-store');
const { attachFailureDiagnostic, createFailureDiagnostic } = require('./failure-diagnostic');

const MODE = 'admin-project-closeout-v2';
const BINDING_KIND = 'project-closeout-v2-profile-binding';
const PROFILE_FAILURE_RECORD_NAME = 'project-closeout-v2-failure.json';
const MAX_PROFILE_FAILURE_RECORD_BYTES = 4096;
const SNAPSHOT_CHILD_UMASK = 0o022;
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const HASH_64 = /^[a-f0-9]{64}$/;
const OID_40 = /^[a-f0-9]{40}$/;
const COMPONENTS = Object.freeze([
  'sourceDigest', 'policyDigest', 'checkerDigest', 'dependencyDigest', 'toolchainDigest', 'environmentDigest'
]);
const PROFILE_COMMAND_IDS = Object.freeze(PROJECT_CLOSEOUT_COMMANDS.map(command => command.id));
const PROFILE_COMMANDS = Object.freeze(PROJECT_CLOSEOUT_COMMANDS.map(commandIdentity));
const BINDING_KEYS = Object.freeze([
  'version', 'kind', 'acceptanceClass', 'mode', 'validationRunId', 'qualificationId', 'repository',
  'boot', 'startedAt', 'head', 'tree', 'comparisonBase', 'baseTree', 'fingerprint',
  'componentDigests', 'commands'
]);

function fail(message) {
  throw new Error(message || 'Project closeout v2 profile binding is invalid.');
}

function exactKeys(value, expected) {
  return value && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).sort().join('\0') === [...expected].sort().join('\0');
}

function candidateSummary(candidate) {
  if (!candidate) fail('Project closeout v2 profile candidate is missing.');
  const values = {
    sourceDigest: candidate.sourceDigest,
    policyDigest: candidate.policyDigest,
    checkerDigest: candidate.checkerDigest,
    dependencyDigest: candidate.dependencyDigest,
    toolchainDigest: candidate.toolchainDigest,
    environmentDigest: candidate.environmentDigest
  };
  if (Object.values(values).some(value => !HASH_64.test(value || ''))) fail('Project closeout v2 profile component identity is malformed.');
  return values;
}

function profileCommands() {
  if (JSON.stringify(PROFILE_COMMANDS) !== JSON.stringify(COMMANDS)) fail('Project closeout v2 fixed profile identity changed.');
  return PROFILE_COMMANDS;
}

function buildProjectCloseoutBinding({
  validationRunId,
  qualificationId,
  repository,
  boot,
  startedAt,
  baseTree,
  candidate,
  checkerDigest
} = {}) {
  if (!UUID.test(validationRunId || '') || !HASH_64.test(qualificationId || '') ||
      !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository || '') || !UUID.test(boot || '') ||
      !Number.isSafeInteger(startedAt) || startedAt < 0 || !OID_40.test(baseTree || '') ||
      !HASH_64.test(checkerDigest || '') || !candidate || !OID_40.test(candidate.head || '') ||
      !OID_40.test(candidate.candidateTree || '') || !OID_40.test(candidate.comparisonBase || '') ||
      !HASH_64.test(candidate.fingerprint || '')) fail('Project closeout v2 binding inputs are incomplete.');
  return Object.freeze({
    version: 2,
    kind: BINDING_KIND,
    acceptanceClass: ACCEPTANCE_CLASS,
    mode: MODE,
    validationRunId,
    qualificationId,
    repository,
    boot,
    startedAt,
    head: candidate.head,
    tree: candidate.candidateTree,
    comparisonBase: candidate.comparisonBase,
    baseTree,
    fingerprint: candidate.fingerprint,
    componentDigests: Object.freeze({ ...candidateSummary({ ...candidate, checkerDigest }) }),
    commands: profileCommands()
  });
}

function validateProjectCloseoutBinding(binding, { candidate, mode = MODE } = {}) {
  if (!exactKeys(binding, BINDING_KEYS) || binding.version !== 2 || binding.kind !== BINDING_KIND ||
      binding.acceptanceClass !== ACCEPTANCE_CLASS || binding.mode !== MODE || mode !== MODE ||
      !UUID.test(binding.validationRunId || '') || !HASH_64.test(binding.qualificationId || '') ||
      !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(binding.repository || '') || !UUID.test(binding.boot || '') ||
      !Number.isSafeInteger(binding.startedAt) || binding.startedAt < 0 ||
      ![binding.head, binding.tree, binding.comparisonBase, binding.baseTree].every(value => OID_40.test(value || '')) ||
      !HASH_64.test(binding.fingerprint || '') || JSON.stringify(binding.commands) !== JSON.stringify(profileCommands()) ||
      !candidate || binding.head !== candidate.head || binding.tree !== candidate.candidateTree ||
      binding.comparisonBase !== candidate.comparisonBase || binding.fingerprint !== candidate.fingerprint) {
    fail('Project closeout v2 snapshot binding does not match the fixed profile and candidate.');
  }
  if (!exactKeys(binding.componentDigests, COMPONENTS)) fail('Project closeout v2 component binding is malformed.');
  const actual = candidateSummary(candidate);
  for (const key of COMPONENTS) {
    if (!HASH_64.test(binding.componentDigests[key] || '') || binding.componentDigests[key] !== actual[key]) {
      fail('Project closeout v2 component binding differs from the current candidate.');
    }
  }
  return true;
}

function readProjectCloseoutBinding({
  cwd,
  mode,
  file = path.join(path.dirname(cwd), 'project-closeout-v2-binding.json'),
  candidate
} = {}) {
  const expected = path.join(path.dirname(cwd), 'project-closeout-v2-binding.json');
  if (file !== expected || mode !== MODE) fail('Project closeout v2 binding location or mode differs.');
  const { text } = readPrivateRegularFile(file, { maxBytes: 65536 });
  let binding;
  try { binding = JSON.parse(text); } catch (_) { fail('Project closeout v2 binding is not valid JSON.'); }
  if (canonicalJsonString(binding) !== text) fail('Project closeout v2 binding is not canonical JSON.');
  validateProjectCloseoutBinding(binding, { candidate: candidate || {
    head: binding.head, candidateTree: binding.tree, comparisonBase: binding.comparisonBase,
    fingerprint: binding.fingerprint, ...binding.componentDigests
  }, mode });
  return binding;
}

function validateProjectCloseoutReport(report, binding) {
  validateProjectCloseoutBinding(binding, { candidate: {
    head: binding.head, candidateTree: binding.tree, comparisonBase: binding.comparisonBase,
    fingerprint: binding.fingerprint, ...binding.componentDigests
  } });
  const reportKeys = ['acceptanceClass', 'commands', 'results', 'wallTimeMs', 'fullRun', 'receiptPublished', 'authority'];
  if (!exactKeys(report, reportKeys) || report.acceptanceClass !== ACCEPTANCE_CLASS ||
      JSON.stringify(report.commands) !== JSON.stringify(profileCommands()) ||
      !Array.isArray(report.results) || report.results.length !== PROFILE_COMMANDS.length ||
      !Number.isFinite(report.wallTimeMs) || report.wallTimeMs < 0 || report.wallTimeMs > 3600000 ||
      report.fullRun !== false || report.receiptPublished !== false || report.authority !== false) {
    fail('Project closeout v2 snapshot report is incomplete or noncanonical.');
  }
  const outcomeKeys = ['id', 'status', 'exitCode', 'signal', 'durationMs'];
  report.results.forEach((result, index) => {
    if (!exactKeys(result, outcomeKeys) || result.id !== PROFILE_COMMANDS[index] || result.status !== 'pass' ||
        result.exitCode !== 0 || result.signal !== null || !Number.isFinite(result.durationMs) ||
        result.durationMs < 0 || result.durationMs > 3600000) fail('Project closeout v2 command outcome is invalid.');
  });
  return true;
}

function ownDataValue(value, key) {
  try {
    const descriptor = value && Object.getOwnPropertyDescriptor(value, key);
    return descriptor && Object.hasOwn(descriptor, 'value') ? descriptor.value : undefined;
  } catch (_) {
    return undefined;
  }
}

function commandFailureDiagnostic(binding, commandId, result, cause) {
  const exitCode = ownDataValue(result, 'exitCode');
  const signal = ownDataValue(result, 'signal');
  const common = { domain: 'project-closeout-v2', stage: 'profile-command',
    cause, runId: binding.validationRunId, commandId, cleanupCertain: false };
  if (typeof signal === 'string' && (exitCode === null || exitCode === undefined)) {
    const signaled = createFailureDiagnostic({ ...common, outcome: 'signaled', exitCode: null, signal }, {
      expectedDomain: 'project-closeout-v2', expectedStage: 'profile-command',
      expectedRunId: binding.validationRunId, commandIds: PROFILE_COMMAND_IDS
    });
    if (signaled) return signaled;
  }
  if (Number.isSafeInteger(exitCode) && exitCode > 0 && exitCode <= 255 && (signal === null || signal === undefined)) {
    return createFailureDiagnostic({ ...common, outcome: 'nonzero', exitCode, signal: null }, {
      expectedDomain: 'project-closeout-v2', expectedStage: 'profile-command',
      expectedRunId: binding.validationRunId, commandIds: PROFILE_COMMAND_IDS
    });
  }
  return createFailureDiagnostic({ ...common, outcome: 'failed', exitCode: null, signal: null }, {
    expectedDomain: 'project-closeout-v2', expectedStage: 'profile-command',
    expectedRunId: binding.validationRunId, commandIds: PROFILE_COMMAND_IDS
  });
}

function fixedSnapshotFailurePath(cwd) {
  if (typeof cwd !== 'string' || !path.isAbsolute(cwd) || path.resolve(cwd) !== cwd) return null;
  const parent = path.dirname(cwd);
  const bindingPath = path.join(parent, 'project-closeout-v2-binding.json');
  if (process.env.EX02_PROJECT_CLOSEOUT_V2_BINDING !== bindingPath) return null;
  return path.join(parent, PROFILE_FAILURE_RECORD_NAME);
}

function retainFailureDiagnostic(cwd, diagnostic) {
  if (!diagnostic) return;
  try {
    const file = fixedSnapshotFailurePath(cwd);
    if (!file) return;
    writeExclusivePrivateFile(file, canonicalJsonString(diagnostic), { maxBytes: MAX_PROFILE_FAILURE_RECORD_BYTES });
  } catch (_) {
    // Retention is best-effort; never replace the failed fixed command.
  }
}

function commandFailureError(commandId, diagnostic) {
  const error = new Error(`PROJECT_CLOSEOUT_V2_COMMAND_FAILED:${commandId}`);
  attachFailureDiagnostic(error, diagnostic, {
    expectedDomain: 'project-closeout-v2', expectedStage: 'profile-command',
    expectedRunId: diagnostic?.runId, commandIds: PROFILE_COMMAND_IDS
  });
  return error;
}

async function executeProjectCloseoutProfile({
  binding,
  cwd = process.cwd(),
  baseEnv = process.env,
  signal,
  runCommandImpl = spawnCommand,
  now = () => performance.now()
} = {}) {
  validateProjectCloseoutBinding(binding, { candidate: {
    head: binding?.head, candidateTree: binding?.tree, comparisonBase: binding?.comparisonBase,
    fingerprint: binding?.fingerprint, ...binding?.componentDigests
  } });
  if (process.umask() !== SNAPSHOT_CHILD_UMASK) fail('Snapshot child umask does not match the fixed private scratch policy.');
  const start = now();
  const check = () => { if (signal?.aborted) fail('PROJECT_CLOSEOUT_V2_PROFILE_CANCELLED'); };
  check();
  prepareScratch({ opts: { root: cwd } });
  const results = [];
  const commands = PROJECT_CLOSEOUT_COMMANDS;
  for (let index = 0; index < commands.length; index++) {
    check();
    const command = commands[index];
    const env = buildCommandEnv(command, { baseEnv, opts: { root: cwd } });
    env.TMPDIR = laneTmpDir(tmpScratchDir({ root: cwd }), 'project-closeout-v2');
    fs.mkdirSync(env.TMPDIR, { recursive: true, mode: 0o700 });
    if (env.HOME) fs.mkdirSync(env.HOME, { recursive: true, mode: 0o700 });
    check();
    let result;
    try {
      result = await runCommandImpl(command, {
        cwd: path.resolve(cwd), env, out: { write: () => true }, inherit: false, nowImpl: now,
        signal, spawnImpl: signalBoundSpawn(signal)
      });
    } catch (error) {
      const diagnostic = commandFailureDiagnostic(binding, PROFILE_COMMAND_IDS[index], null, 'unknown');
      retainFailureDiagnostic(cwd, diagnostic);
      attachFailureDiagnostic(error, diagnostic, {
        expectedDomain: 'project-closeout-v2', expectedStage: 'profile-command',
        expectedRunId: binding.validationRunId, commandIds: PROFILE_COMMAND_IDS
      });
      throw error;
    }
    check();
    const valid = validResult(command, result);
    if (!valid || result.status !== 'pass') {
      const diagnostic = commandFailureDiagnostic(binding, PROFILE_COMMAND_IDS[index], result,
        valid && ['fail', 'error'].includes(result.status) ? 'fixed-command-failed' : 'unknown');
      retainFailureDiagnostic(cwd, diagnostic);
      throw commandFailureError(PROFILE_COMMAND_IDS[index], diagnostic);
    }
    results.push({ id: PROFILE_COMMANDS[index], status: result.status, exitCode: result.exitCode,
      signal: result.signal || null, durationMs: result.durationMs });
  }
  const report = {
    acceptanceClass: ACCEPTANCE_CLASS,
    commands: [...PROFILE_COMMANDS],
    results,
    wallTimeMs: Math.max(0, now() - start),
    fullRun: false,
    receiptPublished: false,
    authority: false
  };
  validateProjectCloseoutReport(report, binding);
  return report;
}

module.exports = {
  MODE,
  BINDING_KIND,
  PROFILE_FAILURE_RECORD_NAME,
  SNAPSHOT_CHILD_UMASK,
  PROFILE_COMMANDS,
  PROFILE_COMMAND_IDS,
  buildProjectCloseoutBinding,
  validateProjectCloseoutBinding,
  readProjectCloseoutBinding,
  validateProjectCloseoutReport,
  executeProjectCloseoutProfile
};
