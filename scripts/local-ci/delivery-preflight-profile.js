'use strict';

const fs = require('fs');
const path = require('path');
const { performance } = require('perf_hooks');
const { spawn } = require('child_process');
const { commandIdentity } = require('./command-manifest');
const { spawnCommand, laneTmpDir, validResult } = require('./lane-runner');
const { prepareScratch, buildCommandEnv, tmpScratchDir } = require('./scratch-env');

const SELECTED_NODE_INVENTORY_MODE = 'diagnostic-selected-node-v1';

const PREFLIGHT_TEST_FILES = Object.freeze([
  'tests/delivery-cli.test.js', 'tests/delivery-cli-process.test.js', 'tests/delivery-lifecycle-args.test.js',
  'tests/delivery-lifecycle-dispatch.test.js', 'tests/delivery-source.test.js',
  'tests/local-ci-doctor.test.js', 'tests/local-ci-full-gate.test.js', 'tests/local-ci-pre-push.test.js',
  'tests/local-ci-command-manifest.test.js', 'tests/local-ci-candidate-inputs.test.js',
  'tests/local-ci-scratch-env.test.js', 'tests/node-tests-wrapper.test.js', 'tests/node-coverage-policy.test.js',
  'tests/delivery-public-pipeline.test.js', 'tests/delivery-readiness.test.js',
  'tests/delivery-artifact-scaffold.test.js', 'tests/delivery-change-impact.test.js',
  'tests/local-ci-gate-status.test.js', 'tests/local-ci-receipt-review-regressions.test.js',
  'tests/delivery-source-hook.test.js', 'tests/delivery-source-hook-native.test.js',
  'tests/delivery-readiness-docker.test.js', 'tests/delivery-public-noop.test.js'
]);
const ENTRY = "require('./scripts/local-ci/node-tests').runInstrumentedDiagnostic({rootDir:process.cwd(),files:" +
  JSON.stringify(PREFLIGHT_TEST_FILES) + `,inventoryMode:${JSON.stringify(SELECTED_NODE_INVENTORY_MODE)}` +
  "}).then(r=>{process.exitCode=r.exitCode},()=>{process.exitCode=1})";
const PROFILE_COMMAND = Object.freeze({ id: 'delivery-preflight-node', stage: 'node',
  run: Object.freeze({ cmd: 'node', args: Object.freeze(['-e', ENTRY]) }) });
const PREFLIGHT_COMMANDS = Object.freeze([commandIdentity(PROFILE_COMMAND)]);

// Called only inside a verified executing snapshot. Parent owns group admission,
// Python/source binding, cancellation and group-wide failure termination.
async function executeDeliveryPreflight({ cwd = process.cwd(), baseEnv = process.env, signal,
  runCommandImpl = spawnCommand, now = () => performance.now() } = {}) {
  if (fs.existsSync(path.join(cwd, '.local-ci-tmp/delivery-diagnostic-report.json'))) throw new Error('PREFLIGHT_DIAGNOSTIC_REPORT_SLOT_OCCUPIED');
  const start = now();
  const check = () => { if (signal?.aborted) throw new Error('PREFLIGHT_CANCELLED'); };
  check();
  prepareScratch({ opts: { root: cwd } });
  const env = buildCommandEnv(PROFILE_COMMAND, { baseEnv, opts: { root: cwd } });
  env.TMPDIR = laneTmpDir(tmpScratchDir({ root: cwd }), 'delivery-preflight');
  fs.mkdirSync(env.TMPDIR, { recursive: true, mode: 0o700 });
  if (env.HOME) fs.mkdirSync(env.HOME, { recursive: true, mode: 0o700 });
  check();
  // Suppress arbitrary child output: the coordinator emits only bounded safe results.
  const result = await runCommandImpl(PROFILE_COMMAND, { cwd: path.resolve(cwd), env,
    out: { write: () => true }, inherit: false, nowImpl: now, signal,
    spawnImpl: (command, args, options) => spawn(command, args, { ...options, signal }) });
  check();
  if (!validResult(PROFILE_COMMAND, result)) throw new Error('PREFLIGHT_RESULT_INVALID');
  const { readDiagnosticReport } = require('./delivery-ready-profile');
  const diagnosticReport = readDiagnosticReport(cwd);
  return { commands: [...PREFLIGHT_COMMANDS], results: [{ id: PROFILE_COMMAND.id, status: result.status,
    exitCode: Number.isSafeInteger(result.exitCode) ? result.exitCode : null,
    signal: result.signal || null, durationMs: result.durationMs }], wallTimeMs: Math.max(0, now() - start),
  ...(diagnosticReport ? { diagnosticReport } : {}),
  fullRun: false, receiptPublished: false, authority: false, selectedCoverageOnly: true };
}

module.exports = { PREFLIGHT_TEST_FILES, PREFLIGHT_COMMANDS, PROFILE_COMMAND, executeDeliveryPreflight,
  SELECTED_NODE_INVENTORY_MODE };
