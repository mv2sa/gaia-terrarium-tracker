'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn: realSpawn, execFileSync } = require('child_process');
const { captureCandidate, digest } = require('../scripts/local-ci/candidate-inputs');
const { verifyDiagnosticExecutionEnvelope } = require('../scripts/local-ci/diagnostic-envelope');
const { runInstrumentedDiagnostic } = require('../scripts/local-ci/node-tests');
const { executionPaths } = require('../scripts/local-ci/toolset-profile');

const PHASE_HELPERS = [
  ['local-ci-diagnostic-phase-reporter.js', require.resolve('./helpers/local-ci-diagnostic-phase-reporter')],
  ['local-ci-diagnostic-phase-processor.js', require.resolve('./helpers/local-ci-diagnostic-phase-processor')]
];
const roots = new Set();
const UNOBSERVED_PHASES = Object.freeze({ pureCoverageTransform: 'unobserved', nativeJsonReportWriter: 'unobserved' });

afterEach(() => {
  for (const root of roots) fs.rmSync(root, { recursive: true, force: true });
  roots.clear();
});

function git(cwd, args) {
  return execFileSync('/usr/bin/git', ['-c', 'core.hooksPath=/dev/null', ...args], {
    cwd,
    env: { PATH: '/usr/bin:/bin', LC_ALL: 'C', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_ATTR_NOSYSTEM: '1', HOME: cwd, GIT_AUTHOR_NAME: 'Marcos Santanna',
      GIT_AUTHOR_EMAIL: '2573094+mv2sa@users.noreply.github.com', GIT_COMMITTER_NAME: 'Marcos Santanna',
      GIT_COMMITTER_EMAIL: '2573094+mv2sa@users.noreply.github.com' },
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe']
  }).trim();
}

function shellQuote(value) { return `'${value.replace(/'/g, "'\\''")}'`; }

function createToolset(parent) {
  const toolRoot = path.join(parent, 'toolset');
  fs.mkdirSync(toolRoot, { mode: 0o700 });
  for (const relative of ['node/bin', 'node/lib/node_modules/npm/bin', 'launchers', 'venv/bin', 'browsers']) {
    fs.mkdirSync(path.join(toolRoot, relative), { recursive: true, mode: 0o755 });
  }
  const realNode = fs.realpathSync(process.execPath);
  const system = { git: fs.realpathSync('/usr/bin/git'), shellcheck: fs.realpathSync('/usr/bin/true'),
    hadolint: fs.realpathSync('/usr/bin/true'), docker: fs.realpathSync('/usr/bin/true') };
  const execution = executionPaths(toolRoot, system);
  fs.writeFileSync(execution.node, `#!/bin/sh\nexec ${shellQuote(realNode)} "$@"\n`, { mode: 0o700 });
  fs.writeFileSync(path.join(toolRoot, 'node/lib/node_modules/npm/bin/npm-cli.js'), '#!/bin/sh\nexit 0\n', { mode: 0o700 });
  fs.writeFileSync(path.join(toolRoot, 'node/lib/node_modules/npm/bin/npx-cli.js'), '#!/bin/sh\nexit 0\n', { mode: 0o700 });
  fs.symlinkSync('../lib/node_modules/npm/bin/npm-cli.js', execution.npm);
  fs.symlinkSync('../lib/node_modules/npm/bin/npx-cli.js', execution.npx);
  for (const file of [execution.python, execution.yamllint, execution.ruff]) {
    fs.writeFileSync(file, '#!/bin/sh\nexit 0\n', { mode: 0o700 });
  }
  const environment = { PATH: [execution.launcherDir, path.dirname(execution.node), path.dirname(execution.ruff),
    '/usr/bin', '/bin'].join(path.delimiter) };
  return { execution, environment };
}

function createFixture({ failing = false } = {}) {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'local-ci-native-phases-'));
  roots.add(parent);
  fs.chmodSync(parent, 0o700);
  const cwd = path.join(parent, 'snapshot'), origin = path.join(parent, 'origin');
  fs.mkdirSync(cwd, { mode: 0o700 });
  fs.mkdirSync(origin, { mode: 0o700 });
  fs.mkdirSync(path.join(cwd, 'lib'), { mode: 0o700 });
  fs.mkdirSync(path.join(cwd, 'routes'), { mode: 0o700 });
  fs.mkdirSync(path.join(cwd, 'scripts/local-ci'), { recursive: true, mode: 0o700 });
  fs.mkdirSync(path.join(cwd, 'tests'), { mode: 0o700 });
  const scratch = path.join(cwd, '.local-ci-tmp');
  fs.mkdirSync(scratch, { mode: 0o700 });
  const eventFile = path.join(scratch, 'diagnostic-phase-events.jsonl');
  fs.writeFileSync(eventFile, '', { flag: 'wx', mode: 0o600 });
  for (const [name, source] of PHASE_HELPERS) {
    fs.writeFileSync(path.join(scratch, name), fs.readFileSync(source), { flag: 'wx', mode: 0o600 });
  }

  const reporter = path.join(scratch, PHASE_HELPERS[0][0]);
  const processor = path.join(scratch, PHASE_HELPERS[1][0]);
  fs.writeFileSync(path.join(cwd, '.gitignore'), '.local-ci-tmp/\ncoverage/\n');
  fs.writeFileSync(path.join(cwd, 'server.js'), 'module.exports = 1;\n');
  fs.writeFileSync(path.join(cwd, 'lib/probe.js'), "module.exports = value => value ? 'observed' : 'other';\n");
  fs.writeFileSync(path.join(cwd, 'scripts/local-ci/fixture.js'), 'module.exports = 1;\n');
  fs.writeFileSync(path.join(cwd, 'package.json'), JSON.stringify({
    name: 'native-diagnostic-phase-fixture',
    private: true,
    jest: {
      rootDir: '.',
      roots: ['<rootDir>'],
      testEnvironment: 'node',
      testMatch: ['**/diagnostic.test.js'],
      reporters: ['default', reporter],
      testResultsProcessor: processor
    }
  }));
  fs.writeFileSync(path.join(cwd, 'tests/diagnostic.test.js'), failing
    ? "test('body fixture', () => expect(require('../lib/probe')(true)).toBe('refused'));\n"
    : "test('body fixture', () => expect(require('../lib/probe')(true)).toBe('observed'));\n");

  git(cwd, ['init', '-q', '-b', 'master']);
  git(cwd, ['add', '--all']);
  git(cwd, ['commit', '-qm', 'fixture']);
  const head = git(cwd, ['rev-parse', 'HEAD']);
  git(cwd, ['update-ref', 'refs/remotes/origin/master', head]);

  const { execution, environment } = createToolset(parent);
  const candidate = captureCandidate({ cwd, env: { PATH: '/usr/bin:/bin' }, resolveToolset: () => ({
    toolchainDigest: digest('native phase fixture toolchain'),
    dependencyDigest: digest('native phase fixture dependencies'), execution, environment
  }) });
  const bindingPath = path.join(parent, 'python-source.json');
  fs.writeFileSync(bindingPath, JSON.stringify({ version: 1, root: cwd, origin, tree: candidate.candidateTree }),
    { flag: 'wx', mode: 0o600 });
  const env = { PATH: '/usr/bin:/bin', HOME: parent, CI: '1', LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8',
    EX02_PYTHON_SNAPSHOT: bindingPath };
  return { parent, cwd, origin, candidate, bindingPath, env, eventFile, scratch };
}

function appendStartupEvent(file) {
  const stat = fs.lstatSync(file);
  const timestampNs = process.hrtime.bigint().toString();
  const bytes = Buffer.from(`${JSON.stringify({ version: 1, phase: 'native-startup-boundary', timestampNs, status: 'started' })}\n`);
  if (!/^\d{1,20}$/.test(timestampNs) || !stat.isFile() || stat.isSymbolicLink() ||
      stat.uid !== process.getuid() || (stat.mode & 0o077) || stat.nlink !== 1 || stat.size + bytes.length > 4096 ||
      fs.realpathSync(file) !== file) throw new Error('FIXTURE_STARTUP_OBSERVATION_INVALID');
  fs.appendFileSync(file, bytes);
}

function measuredSpawn(fixture) {
  const state = { startupWriteFailed: false, instrumentationPolicyMatches: true, nativeSpawnCount: 0 };
  const spawn = jest.fn((command, args, options) => {
    const child = realSpawn(command, args, options);
    if (!args.includes('--showConfig')) {
      state.nativeSpawnCount++;
      const expectedReporters = ['--coverageReporters=json', '--coverageReporters=text',
        '--coverageReporters=lcov', '--coverageReporters=clover'];
      state.instrumentationPolicyMatches = state.instrumentationPolicyMatches &&
        args.includes('--maxWorkers=4') && args.includes('--coverage') && args.includes('--coverageProvider=babel') &&
        args.includes('--coverageThreshold={}') && args.includes('--seed=42') && args.includes('--showSeed') &&
        args.includes('--json') && expectedReporters.every(flag => args.includes(flag)) &&
        args.some(argument => argument.startsWith('--collectCoverageFrom=')) &&
        args.some(argument => argument.startsWith('--outputFile='));
      child.once('spawn', () => {
        try { appendStartupEvent(fixture.eventFile); }
        catch (_) { state.startupWriteFailed = true; }
      });
    }
    return child;
  });
  return { spawn, state };
}

function readPhaseEvents(file) {
  const text = fs.readFileSync(file, 'utf8');
  if (!text || Buffer.byteLength(text) > 4096 || !text.endsWith('\n')) throw new Error('FIXTURE_PHASE_LOG_INVALID');
  const events = text.trimEnd().split('\n').map(line => JSON.parse(line));
  if (events.some(event => Object.keys(event).sort().join(',') !== 'phase,status,timestampNs,version' ||
      event.version !== 1 || typeof event.phase !== 'string' || typeof event.status !== 'string' ||
      typeof event.timestampNs !== 'string' || !/^\d{1,20}$/.test(event.timestampNs))) throw new Error('FIXTURE_PHASE_LOG_INVALID');
  return events;
}

function assertMeasuredOrdering(fixture) {
  const events = readPhaseEvents(fixture.eventFile);
  expect(events.map(({ phase, status }) => ({ phase, status }))).toEqual([
    { phase: 'native-startup-boundary', status: 'started' },
    { phase: 'test-body-boundary', status: 'completed' },
    { phase: 'coverage-report-boundary', status: 'present' }
  ]);
  expect(BigInt(events[0].timestampNs)).toBeLessThan(BigInt(events[1].timestampNs));
  expect(BigInt(events[1].timestampNs)).toBeLessThan(BigInt(events[2].timestampNs));
  expect(UNOBSERVED_PHASES).toEqual({ pureCoverageTransform: 'unobserved', nativeJsonReportWriter: 'unobserved' });
  return events;
}

test('real native startup, test body and post-coverage report boundary are separately observed', async () => {
  const fixture = createFixture();
  const native = measuredSpawn(fixture);
  const observation = verifyDiagnosticExecutionEnvelope({ cwd: fixture.cwd, origin: fixture.origin,
    candidate: fixture.candidate, mode: 'delivery-preflight', env: fixture.env });
  expect(observation).toMatchObject({ admitted: true, mode: 'delivery-preflight',
    identity: { candidateTree: fixture.candidate.candidateTree, sourceDigest: fixture.candidate.sourceDigest },
    authority: false, fullRun: false, receiptPublished: false });

  const run = runInstrumentedDiagnostic({ rootDir: fixture.cwd, files: ['tests/diagnostic.test.js'],
    env: fixture.env, spawn: native.spawn });
  const result = await run;
  const { diagnosticReport, ...legacyFlags } = result;
  expect(legacyFlags).toEqual({ exitCode: 0, fullRun: false, receiptPublished: false,
    authority: false, selectedCoverageOnly: true });
  expect(diagnosticReport).toMatchObject({ version: 1, outcome: 'passed', exitCode: 0, signal: null,
    failedFiles: [], testCases: [expect.objectContaining({ testId: expect.stringMatching(/^jest:[a-f0-9]{64}$/), status: 'passed' })],
    truncation: { observedCases: 1, omittedCases: 0, omittedFailedFiles: 0 },
    caseInventory: { complete: true, files: [{ file: 'tests/diagnostic.test.js', observedCases: 1 }], unassignedCases: 0 },
    source: { identity: expect.stringMatching(/^[a-f0-9]{64}$/), stable: true },
    execution: { coverageProvider: 'babel', maxWorkers: 4, observedWorkers: null, seed: 42,
      eligibleSources: expect.any(Number), coverageEntries: expect.any(Number), inventorySha256: expect.stringMatching(/^[a-f0-9]{64}$/) } });
  expect(diagnosticReport.execution.eligibleSources).toBeGreaterThan(0);
  expect(diagnosticReport.execution.coverageEntries).toBe(diagnosticReport.execution.eligibleSources);
  expect(diagnosticReport.testCases).toHaveLength(1);
  const events = assertMeasuredOrdering(fixture);
  expect(native.state).toMatchObject({ startupWriteFailed: false, instrumentationPolicyMatches: true, nativeSpawnCount: 1 });
  expect(events.some(event => ['pure-coverage-transform', 'native-json-report-writer'].includes(event.phase))).toBe(false);
  expect(fs.readdirSync(fixture.scratch).some(name => name.startsWith('instrumented-diagnostic-'))).toBe(false);
}, 40000);

test('real failing body is recorded as refusal and cannot become a successful diagnostic', async () => {
  const fixture = createFixture({ failing: true });
  const native = measuredSpawn(fixture);
  const observation = verifyDiagnosticExecutionEnvelope({ cwd: fixture.cwd, origin: fixture.origin,
    candidate: fixture.candidate, mode: 'delivery-preflight', env: fixture.env });
  expect(observation.identity).toMatchObject({ candidateTree: fixture.candidate.candidateTree,
    sourceDigest: fixture.candidate.sourceDigest });

  await expect(runInstrumentedDiagnostic({ rootDir: fixture.cwd, files: ['tests/diagnostic.test.js'],
    env: fixture.env, spawn: native.spawn })).rejects.toMatchObject({ message: 'DIAGNOSTIC_FAILED' });
  const events = readPhaseEvents(fixture.eventFile);
  expect(events.map(({ phase, status }) => ({ phase, status }))).toEqual([
    { phase: 'native-startup-boundary', status: 'started' },
    { phase: 'test-body-boundary', status: 'refused' },
    { phase: 'coverage-report-boundary', status: 'present' }
  ]);
  expect(BigInt(events[0].timestampNs)).toBeLessThan(BigInt(events[1].timestampNs));
  expect(BigInt(events[1].timestampNs)).toBeLessThan(BigInt(events[2].timestampNs));
  expect(native.state).toMatchObject({ startupWriteFailed: false, instrumentationPolicyMatches: true, nativeSpawnCount: 1 });
  expect(UNOBSERVED_PHASES).toEqual({ pureCoverageTransform: 'unobserved', nativeJsonReportWriter: 'unobserved' });
  expect(fs.readdirSync(fixture.scratch).some(name => name.startsWith('instrumented-diagnostic-'))).toBe(false);
}, 40000);
