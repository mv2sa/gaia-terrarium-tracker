'use strict';

const fs = require('fs');
const path = require('path');
const { performance } = require('perf_hooks');
const { spawn } = require('child_process');
const { commandIdentity, ALL_STAGE_COMMANDS } = require('./command-manifest');
const { spawnCommand, laneTmpDir, validResult } = require('./lane-runner');
const { prepareScratch, buildCommandEnv, tmpScratchDir } = require('./scratch-env');

const ADMIN_CLASSES = Object.freeze(['release-reservation-v1', 'project-closeout-v1']);
const ADMIN_SNAPSHOT_MODES = Object.freeze({
  'release-reservation-v1': 'admin-release-reservation-v1',
  'project-closeout-v1': 'admin-project-closeout-v1'
});

const RELEASE_TEST_FILES = Object.freeze([
  'tests/release-ledger.test.js',
  'tests/release-ledger-formatting.test.js',
  'tests/reserve-release-id.test.js',
  'tests/release-source.test.js',
  'tests/delivery-release.test.js',
  'tests/delivery-cli-release.test.js'
]);

function findManifestCommand(id) {
  const found = ALL_STAGE_COMMANDS.find(cmd => cmd.id === id);
  if (!found) throw new Error(`Manifest command '${id}' not found in ALL_STAGE_COMMANDS.`);
  return found;
}

const CHECK_WHITESPACE = Object.freeze({
  id: 'check-whitespace',
  stage: 'structure',
  run: Object.freeze({ cmd: 'git', args: Object.freeze(['diff', '--check']) }),
  ciText: 'git diff --check',
  blocking: true
});

const CHECK_COMMIT_CONTEXT = Object.freeze({
  id: 'check-commit-context',
  stage: 'structure',
  run: Object.freeze({ cmd: 'node', args: Object.freeze(['scripts/local-ci/commit-checks.js']) }),
  ciText: 'node scripts/local-ci/commit-checks.js',
  blocking: true
});

const RELEASE_TEST_COMMAND = Object.freeze({
  id: 'admin-release-tests',
  stage: 'node',
  run: Object.freeze({ cmd: 'npm', args: Object.freeze(['test', '--', ...RELEASE_TEST_FILES]) }),
  ciText: `npm test -- ${RELEASE_TEST_FILES.join(' ')}`,
  blocking: true
});

const RELEASE_RESERVATION_COMMANDS = Object.freeze([
  CHECK_WHITESPACE,
  CHECK_COMMIT_CONTEXT,
  findManifestCommand('check-schema-versions'),
  findManifestCommand('check-release-dry-run-parity'),
  findManifestCommand('check-evergreen-rename'),
  findManifestCommand('check-project-docs'),
  findManifestCommand('check-docs-size'),
  RELEASE_TEST_COMMAND
]);

const PROJECT_CLOSEOUT_COMMANDS = Object.freeze([
  CHECK_WHITESPACE,
  CHECK_COMMIT_CONTEXT,
  findManifestCommand('check-project-docs'),
  findManifestCommand('check-docs-size'),
  findManifestCommand('check-evergreen-rename'),
  findManifestCommand('lint-md')
]);

const PROFILE_COMMANDS_MAP = Object.freeze({
  'release-reservation-v1': RELEASE_RESERVATION_COMMANDS,
  'project-closeout-v1': PROJECT_CLOSEOUT_COMMANDS
});

function adminProfileCommands(acceptanceClass) {
  const commands = PROFILE_COMMANDS_MAP[acceptanceClass];
  if (!commands) {
    throw new Error(`Unknown administrative acceptance class: '${acceptanceClass}'`);
  }
  return commands;
}

function adminProfileCommandTokens(acceptanceClass) {
  return Object.freeze(adminProfileCommands(acceptanceClass).map(commandIdentity));
}

function signalBoundSpawn(signal) {
  return (cmd, args, options) => spawn(cmd, args, { ...options, signal });
}

function adminSnapshotMode(acceptanceClass) {
  const mode = ADMIN_SNAPSHOT_MODES[acceptanceClass];
  if (!mode) throw new Error(`Unknown administrative acceptance class: '${acceptanceClass}'`);
  return mode;
}

function buildAdminProfileBinding({ acceptanceClass, anchorId, validationRunId,
  predecessorOperationId = null, predecessorEvidenceId = null, rootReceiptSha256,
  boot, startedAt, candidate } = {}) {
  adminSnapshotMode(acceptanceClass);
  if (!/^[a-f0-9]{64}$/.test(anchorId || '') ||
      !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(validationRunId || '') ||
      (predecessorOperationId !== null && !/^[a-f0-9]{32}$/.test(predecessorOperationId)) ||
      (predecessorEvidenceId !== null && !/^[a-f0-9]{64}$/.test(predecessorEvidenceId)) ||
      (predecessorOperationId === null) !== (predecessorEvidenceId === null) ||
      (acceptanceClass === 'release-reservation-v1' && predecessorOperationId !== null) ||
      !/^[a-f0-9]{64}$/.test(rootReceiptSha256 || '') ||
      !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(boot || '') ||
      !Number.isSafeInteger(startedAt) || !candidate) {
    throw new Error('Invalid administrative snapshot run binding.');
  }
  return Object.freeze({
    version: 1,
    kind: 'delivery-admin-run-binding',
    acceptanceClass,
    mode: adminSnapshotMode(acceptanceClass),
    anchorId,
    validationRunId,
    predecessorOperationId,
    predecessorEvidenceId,
    rootReceiptSha256,
    boot,
    startedAt,
    head: candidate.head,
    tree: candidate.candidateTree,
    comparisonBase: candidate.comparisonBase,
    fingerprint: candidate.fingerprint,
    componentDigests: Object.freeze({
      sourceDigest: candidate.sourceDigest,
      policyDigest: candidate.policyDigest,
      dependencyDigest: candidate.dependencyDigest,
      toolchainDigest: candidate.toolchainDigest,
      environmentDigest: candidate.environmentDigest
    }),
    commands: adminProfileCommandTokens(acceptanceClass)
  });
}

function validateAdminProfileBinding(binding, { acceptanceClass, candidate } = {}) {
  const keys = [
    'version', 'kind', 'acceptanceClass', 'mode', 'anchorId', 'validationRunId',
    'predecessorOperationId', 'predecessorEvidenceId', 'rootReceiptSha256',
    'boot', 'startedAt', 'head', 'tree', 'comparisonBase', 'fingerprint', 'componentDigests', 'commands'
  ];
  if (!binding || typeof binding !== 'object' || Array.isArray(binding) ||
      Object.keys(binding).sort().join('\0') !== keys.sort().join('\0') || binding.version !== 1 ||
      binding.kind !== 'delivery-admin-run-binding' || binding.acceptanceClass !== acceptanceClass ||
      binding.mode !== adminSnapshotMode(acceptanceClass) ||
      JSON.stringify(binding.commands) !== JSON.stringify(adminProfileCommandTokens(acceptanceClass)) ||
      !candidate || binding.head !== candidate.head || binding.tree !== candidate.candidateTree ||
      binding.comparisonBase !== candidate.comparisonBase || binding.fingerprint !== candidate.fingerprint) {
    throw new Error('Administrative snapshot binding does not match the fixed profile and candidate.');
  }
  if (!/^[a-f0-9]{64}$/.test(binding.anchorId || '') ||
      !/^[a-f0-9]{40}$/.test(binding.head || '') || !/^[a-f0-9]{40}$/.test(binding.tree || '') ||
      !/^[a-f0-9]{40}$/.test(binding.comparisonBase || '') || !/^[a-f0-9]{64}$/.test(binding.fingerprint || '') ||
      !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(binding.validationRunId || '') ||
      (binding.predecessorOperationId !== null && !/^[a-f0-9]{32}$/.test(binding.predecessorOperationId || '')) ||
      (binding.predecessorEvidenceId !== null && !/^[a-f0-9]{64}$/.test(binding.predecessorEvidenceId || '')) ||
      (binding.predecessorOperationId === null) !== (binding.predecessorEvidenceId === null) ||
      (acceptanceClass === 'release-reservation-v1' && binding.predecessorOperationId !== null) ||
      !/^[a-f0-9]{64}$/.test(binding.rootReceiptSha256 || '') ||
      !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(binding.boot || '') ||
      !Number.isSafeInteger(binding.startedAt)) {
    throw new Error('Administrative snapshot binding lineage is malformed.');
  }
  const componentKeys = ['sourceDigest', 'policyDigest', 'dependencyDigest', 'toolchainDigest', 'environmentDigest'];
  if (!binding.componentDigests || Object.keys(binding.componentDigests).sort().join('\0') !== componentKeys.sort().join('\0')) {
    throw new Error('Administrative snapshot component binding is malformed.');
  }
  for (const key of componentKeys) {
    if (!/^[a-f0-9]{64}$/.test(binding.componentDigests[key] || '') || binding.componentDigests[key] !== candidate[key]) {
      throw new Error('Administrative snapshot component binding mismatch.');
    }
  }
  return true;
}

function readAdminProfileBinding({ cwd, mode, file = path.join(path.dirname(cwd), 'admin-profile-binding.json'), candidate } = {}) {
  if (file !== path.join(path.dirname(cwd), 'admin-profile-binding.json')) throw new Error('Invalid administrative binding location.');
  const { readPrivateRegularFile } = require('../delivery/admin-store-private');
  const record = readPrivateRegularFile(file, { maxBytes: 65536 });
  const binding = JSON.parse(record.bytes.toString('utf8'));
  const acceptanceClass = ADMIN_CLASSES.find(value => ADMIN_SNAPSHOT_MODES[value] === mode);
  if (!acceptanceClass || binding.mode !== mode) throw new Error('Administrative snapshot mode binding differs.');
  validateAdminProfileBinding(binding, { acceptanceClass, candidate: candidate || {
    head: binding.head, candidateTree: binding.tree, comparisonBase: binding.comparisonBase,
    fingerprint: binding.fingerprint, ...binding.componentDigests
  } });
  return binding;
}

function validateAdminProfileReport(report, binding) {
  validateAdminProfileBinding(binding, { acceptanceClass: binding?.acceptanceClass, candidate: {
    head: binding?.head, candidateTree: binding?.tree, comparisonBase: binding?.comparisonBase,
    fingerprint: binding?.fingerprint, ...binding?.componentDigests
  } });
  const tokens = adminProfileCommandTokens(binding.acceptanceClass);
  const reportKeys = ['acceptanceClass', 'commands', 'results', 'wallTimeMs', 'fullRun', 'receiptPublished', 'authority'];
  if (!report || typeof report !== 'object' || Array.isArray(report) ||
      Object.keys(report).sort().join('\0') !== reportKeys.sort().join('\0') ||
      report.acceptanceClass !== binding.acceptanceClass || JSON.stringify(report.commands) !== JSON.stringify(tokens) ||
      !Array.isArray(report.results) || report.results.length !== tokens.length ||
      !Number.isFinite(report.wallTimeMs) || report.wallTimeMs < 0 || report.wallTimeMs > 3600000 ||
      report.fullRun !== false || report.receiptPublished !== false || report.authority !== false) {
    throw new Error('Administrative snapshot profile report is incomplete or noncanonical.');
  }
  const keys = ['id', 'status', 'exitCode', 'signal', 'durationMs'];
  report.results.forEach((result, index) => {
    if (!result || typeof result !== 'object' || Object.keys(result).sort().join('\0') !== keys.sort().join('\0') ||
        result.id !== tokens[index] || result.status !== 'pass' || result.exitCode !== 0 || result.signal !== null ||
        !Number.isFinite(result.durationMs) || result.durationMs < 0 || result.durationMs > 3600000) {
      throw new Error(`Administrative profile outcome ${index} is not a successful command result.`);
    }
  });
  return true;
}

async function executeAdminProfile({
  binding,
  cwd = process.cwd(),
  baseEnv = process.env,
  signal,
  runCommandImpl = spawnCommand,
  now = () => performance.now()
} = {}) {
  const acceptanceClass = binding?.acceptanceClass;
  validateAdminProfileBinding(binding, { acceptanceClass, candidate: {
    head: binding?.head, candidateTree: binding?.tree, comparisonBase: binding?.comparisonBase,
    fingerprint: binding?.fingerprint, ...binding?.componentDigests
  } });
  const start = now();
  const check = () => {
    if (signal?.aborted) throw new Error('ADMIN_PROFILE_CANCELLED');
  };
  check();

  const commands = adminProfileCommands(acceptanceClass);
  const commandTokens = adminProfileCommandTokens(acceptanceClass);

  prepareScratch({ opts: { root: cwd } });

  const results = [];
  for (let i = 0; i < commands.length; i++) {
    check();
    const command = commands[i];
    const env = buildCommandEnv(command, { baseEnv, opts: { root: cwd } });
    env.TMPDIR = laneTmpDir(tmpScratchDir({ root: cwd }), `admin-${acceptanceClass}`);
    fs.mkdirSync(env.TMPDIR, { recursive: true, mode: 0o700 });
    if (env.HOME) fs.mkdirSync(env.HOME, { recursive: true, mode: 0o700 });
    check();

    const result = await runCommandImpl(command, {
      cwd: path.resolve(cwd),
      env,
      out: { write: () => true },
      inherit: false,
      nowImpl: now,
      signal,
      spawnImpl: signalBoundSpawn(signal)
    });
    check();

    if (!validResult(command, result) || result.status !== 'pass') {
      throw new Error(`ADMIN_COMMAND_FAILED: ${command.id}`);
    }

    results.push({
      id: commandTokens[i],
      status: result.status,
      exitCode: result.exitCode,
      signal: result.signal || null,
      durationMs: result.durationMs
    });
  }

  const report = {
    acceptanceClass,
    commands: [...commandTokens],
    results,
    wallTimeMs: Math.max(0, now() - start),
    fullRun: false,
    receiptPublished: false,
    authority: false
  };
  validateAdminProfileReport(report, binding);
  return report;
}

module.exports = {
  ADMIN_CLASSES,
  ADMIN_SNAPSHOT_MODES,
  RELEASE_TEST_FILES,
  CHECK_WHITESPACE,
  CHECK_COMMIT_CONTEXT,
  RELEASE_TEST_COMMAND,
  PROJECT_CLOSEOUT_COMMANDS,
  adminProfileCommands,
  adminProfileCommandTokens,
  signalBoundSpawn,
  adminSnapshotMode,
  buildAdminProfileBinding,
  validateAdminProfileBinding,
  readAdminProfileBinding,
  validateAdminProfileReport,
  executeAdminProfile
};
