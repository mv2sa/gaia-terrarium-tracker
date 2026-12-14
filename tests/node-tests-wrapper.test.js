'use strict';
const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawnSync } = require('child_process');
const { runNodeTests, runInstrumentedDiagnostic } = require('../scripts/local-ci/node-tests');
const FullSequencer = require('../scripts/local-ci/jest-full-sequencer');
let root;
const logger = { log: jest.fn(), error: jest.fn() };
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'node-tests-wrapper-'));
  for (const dir of ['lib', 'routes', 'scripts']) fs.mkdirSync(path.join(root, dir));
  fs.writeFileSync(path.join(root, 'server.js'), 'module.exports = 1;');
  fs.writeFileSync(path.join(root, 'lib/a.js'), 'module.exports = 1;');
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));
function coverage(file, hit = 1) {
  const loc = { start: { line: 1, column: 0 }, end: { line: 1, column: 19 } };
  return { path: file, s: { 0: hit }, f: {}, b: {}, statementMap: { 0: loc }, fnMap: {}, branchMap: {} };
}
function configResult(overrides = {}) {
  return { status: 0, stdout: JSON.stringify({ globalConfig: { collectCoverage: true, coverageProvider: 'babel',
    collectCoverageFrom: ['server.js', 'lib/**/*.js', 'routes/**/*.js', 'scripts/**/*.js'] },
  configs: [{ rootDir: root, roots: [root], testMatch: ['**/*.test.js'], testRegex: [], testPathIgnorePatterns: [],
    coveragePathIgnorePatterns: ['/node_modules/'], setupFiles: [], setupFilesAfterEnv: [], forceCoverageMatch: [], modulePathIgnorePatterns: [], ...overrides }] }) };
}
function fakeJest({ status = 0, map = 'valid', jestReport } = {}) {
  return jest.fn((_node, args) => {
    if (args.includes('--showConfig')) return configResult();
    const dir = args.find(arg => arg.startsWith('--coverageDirectory=')).split('=')[1];
    if (jestReport) fs.writeFileSync(path.join(dir, 'native-jest-report.json'), JSON.stringify(jestReport));
    if (map !== 'missing') {
      const value = { [path.join(root, 'server.js')]: coverage(path.join(root, 'server.js')),
        [path.join(root, 'lib/a.js')]: coverage(path.join(root, 'lib/a.js'), map === 'uncovered' ? 0 : 1) };
      fs.writeFileSync(path.join(dir, 'coverage-final.json'), map === 'corrupt' ? '{bad' : JSON.stringify(value));
      fs.writeFileSync(path.join(dir, 'lcov.info'), 'report');
    }
    return { status };
  });
}
test('native suite timing projection retains only bounded pseudonyms and durations, and deletes raw report on failure', () => {
  const secret = 'SENTINEL_SUITE_PATH_AND_TITLE';
  const jestReport = { testResults: [{ name: `${root}/private/${secret}.test.js`, startTime: 10, endTime: 25,
    assertionResults: [{ fullName: secret, failureMessages: [secret] }] }] };
  const failed = runNodeTests({ rootDir: root, spawn: fakeJest({ status: 1, jestReport }), logger });
  const retained = fs.readFileSync(path.join(failed.runDir, 'native-jest-outcomes.json'), 'utf8');
  expect(retained).not.toContain(secret);
  expect(retained).not.toContain('/private/');
  const timing = JSON.parse(fs.readFileSync(path.join(failed.runDir, 'native-jest-suite-timings.json'), 'utf8')).timings;
  expect(timing).toMatchObject({ version: 1, unit: 'ms',
    suites: [{ suiteId: expect.stringMatching(/^jest-suite:[a-f0-9]{64}$/), durationMs: 15 }] });
  expect(fs.existsSync(path.join(failed.runDir, 'native-jest-report.json'))).toBe(false);
});
test('real Jest JSON emits a non-null suite duration in the retained timing sibling', () => {
  realFixture('backend');
  const spawn = (node, args, options) => spawnSync(node, args, { ...options, stdio: 'pipe', timeout: 30000 });
  const result = runNodeTests({ rootDir: root, spawn, logger });
  const timingPath = path.join(result.runDir, 'native-jest-suite-timings.json');
  const raw = fs.readFileSync(timingPath, 'utf8');
  const timings = JSON.parse(raw).timings;
  expect(timings.unit).toBe('ms');
  expect(timings.suites.length).toBeGreaterThan(0);
  expect(timings.suites.some(suite => Number.isSafeInteger(suite.durationMs) && suite.durationMs >= 0)).toBe(true);
  expect(raw).not.toContain(root);
}, 40000);
test.each([0, 1])('optional timing write failure preserves cases, pointer, cleanup and verdict %s', status => {
  const report = { testResults: [{ name: path.join(root, 'sample.test.js'), startTime: 10, endTime: 25,
    assertionResults: [{ fullName: 'case evidence', status: status ? 'failed' : 'passed', duration: 15 }] }] };
  const io = { ...fs, writeFileSync(file, ...args) {
    if (file.endsWith('/native-jest-suite-timings.json')) throw new Error('Optional telemetry unavailable.');
    return fs.writeFileSync(file, ...args);
  } };
  const result = runNodeTests({ rootDir: root, spawn: fakeJest({ status, jestReport: report }), fsImpl: io, logger });
  expect(result.exitCode).toBe(status);
  expect(result.fullRun).toBe(status === 0);
  const pointer = JSON.parse(fs.readFileSync(path.join(root, '.local-ci-tmp/gate-native-jest.json')));
  expect(pointer.directory).toBe(path.basename(result.runDir));
  const cases = JSON.parse(fs.readFileSync(path.join(result.runDir, 'native-jest-outcomes.json'))).testCases;
  expect(cases).toHaveLength(1);
  expect(cases[0].status).toBe(status ? 'failed' : 'passed');
  expect(fs.existsSync(path.join(result.runDir, 'native-jest-report.json'))).toBe(false);
  expect(fs.existsSync(path.join(root, 'coverage/node-policy.json'))).toBe(status === 0);
  const summaryPath = path.join(root, 'coverage/coverage-summary.json');
  const summary = fs.existsSync(summaryPath) ? JSON.parse(fs.readFileSync(summaryPath)) : null;
  expect(summary?.total.statements).toEqual(status === 0 ? expect.objectContaining({ total: 2, covered: 2 }) : undefined);
});
test('optional projection failure cannot discard parsed case or infrastructure evidence', () => {
  const { parseTestReport } = require('../scripts/detect-flaky-tests');
  const reportPath = path.join(root, 'report.json');
  fs.writeFileSync(reportPath, JSON.stringify({ testResults: [{ name: path.join(root, 'sample.test.js'),
    assertionResults: [{ fullName: 'original case', status: 'failed', duration: 4 }] }] }));
  const baseline = parseTestReport(reportPath, 'jest', [], { root });
  const result = parseTestReport(reportPath, 'jest', [], { root,
    projectSuiteTimings: () => { throw new Error('Optional projection failed.'); } });
  expect(result).toEqual(baseline);
  expect(result.testCases).toHaveLength(1);
  expect(result.testCases[0].status).toBe('failed');
});
test('full scheduling promotes exact process suites and deterministically orders every other discovered path', () => {
  const context = { config: { rootDir: root }, hasteFS: { getSize: file => file.endsWith('large.test.js') ? 2000 : 10 } };
  const files = ['tests/delivery-release-reservation-v2-native.test.js', 'tests/delivery-project-closeout-v2-native.test.js',
    'tests/large.test.js', 'other/delivery-release-reservation-v2-native.test.js', 'tests/a.test.js', 'tests/b.test.js'];
  const tests = files.map(file => ({ context, path: path.join(root, file) }));
  const reversed = [...tests].reverse();
  const sequencer = new FullSequencer();
  expect(sequencer.sort(reversed)).toEqual(tests);
  expect(sequencer.sort(tests.slice(2))).toEqual(tests.slice(2));
  expect(sequencer.sort([])).toEqual([]);
});
test('one expanded Jest invocation enforces both policies and publishes conventional summaries only on success', () => {
  const spawn = fakeJest(); const result = runNodeTests({ rootDir: root, spawn, logger });
  expect(result.exitCode).toBe(0); expect(result.fullRun).toBe(true); expect(spawn).toHaveBeenCalledTimes(2);
  expect(spawn.mock.calls.filter(([, args]) => !args.includes('--showConfig'))).toHaveLength(1);
  const args = spawn.mock.calls[0][1];
  expect(args).toContain('--maxWorkers=6'); expect(args).toContain('--coverageThreshold={}');
  expect(args).toContain(`--testSequencer=${require.resolve('../scripts/local-ci/jest-full-sequencer')}`);
  expect(args).toEqual([...spawn.mock.calls[1][1], '--showConfig']);
  expect(args).toContain('--collectCoverageFrom=["server.js","lib/**/*.js","routes/**/*.js","scripts/**/*.js"]');
  expect(JSON.parse(fs.readFileSync(path.join(root, 'coverage/coverage-summary.json'))).total.statements).toMatchObject({ total: 2, covered: 2 });
  expect(JSON.parse(fs.readFileSync(path.join(root, 'coverage/node-policy.json'))).fullRun).toBe(true);
  expect(fs.readFileSync(path.join(root, 'coverage/lcov.info'), 'utf8')).toBe('report');
});
test.each([{ status: 1 }, { map: 'missing' }, { map: 'corrupt' }, { map: 'uncovered' }])('failed runs never accept or retain stale maps: %j', options => {
  fs.mkdirSync(path.join(root, 'coverage'));
  for (const name of ['coverage-final.json', 'coverage-summary.json', 'node-policy.json']) fs.writeFileSync(path.join(root, 'coverage', name), '{"pass":true}');
  const result = runNodeTests({ rootDir: root, spawn: fakeJest(options), logger });
  expect(result.exitCode).toBe(1); expect(result.fullRun).toBe(false);
  for (const name of ['coverage-final.json', 'coverage-summary.json', 'node-policy.json']) expect(fs.existsSync(path.join(root, 'coverage', name))).toBe(false);
});
test.each([['--runTestsByPath', 'a.test.js'], ['-t', 'one'], ['--testNamePattern=one'], ['a.test.js'], ['--testPathPatterns', 'one']].map(args => [args]))('safe focused arguments cannot publish full assurance: %j', args => {
  const spawn = fakeJest();
  const result = runNodeTests({ rootDir: root, args, spawn, logger });
  expect(spawn.mock.calls[0][1]).toContain('--maxWorkers=4');
  expect(spawn.mock.calls[0][1]).not.toContainEqual(expect.stringMatching(/^--testSequencer=/));
  expect(result.exitCode).toBe(0); expect(result.fullRun).toBe(false);
  expect(fs.existsSync(path.join(root, 'coverage/node-policy.json'))).toBe(false);
  expect(result.evaluation.fullRun).toBe(false);
  expect(result.cleanup.removed).toBe(true);
  expect(fs.existsSync(path.join(result.runDir, 'node-policy.json'))).toBe(false);
});
test.each([['--coverage=false'], ['--config', 'evil'], ['--watch'], ['--passWithNoTests'], ['--testNamePattern'], ['--testNamePattern='], ['']].map(args => [args]))('rejects unsafe or incomplete arguments: %j', args => {
  const spawn = fakeJest(); expect(runNodeTests({ rootDir: root, args, spawn, logger }).exitCode).toBe(1); expect(spawn).not.toHaveBeenCalled();
});
test('accounts for missing unexecuted sources and detects source inventory changes', () => {
  fs.writeFileSync(path.join(root, 'scripts/unexecuted.js'), 'module.exports = 2;');
  expect(runNodeTests({ rootDir: root, spawn: fakeJest(), logger }).evaluation.errors).toContain('MISSING_COVERAGE_SOURCE: scripts/unexecuted.js');
  fs.unlinkSync(path.join(root, 'scripts/unexecuted.js'));
  const child = fakeJest();
  expect(runNodeTests({ rootDir: root, spawn: (...args) => { const result = child(...args); fs.writeFileSync(path.join(root, 'scripts/new.js'), ''); return result; }, logger }).exitCode).toBe(1);
});
test('rejects unsafe source/report paths and child process errors', () => {
  fs.symlinkSync(path.join(root, 'server.js'), path.join(root, 'lib/link.js'));
  expect(runNodeTests({ rootDir: root, spawn: fakeJest(), logger }).exitCode).toBe(1);
  fs.unlinkSync(path.join(root, 'lib/link.js'));
  expect(runNodeTests({ rootDir: root, spawn: () => ({ error: new Error('spawn') }), logger }).exitCode).toBe(1);
  fs.rmSync(path.join(root, 'coverage'), { recursive: true });
  fs.symlinkSync(path.join(root, 'lib'), path.join(root, 'coverage'));
  expect(runNodeTests({ rootDir: root, spawn: fakeJest(), logger }).exitCode).toBe(1);
  expect(fs.existsSync(path.join(root, 'lib/a.js'))).toBe(true);
});

test('harmless reporting flags remain full, while signal failure and partial publication cannot leave a receipt', () => {
  expect(runNodeTests({ rootDir: root, args: ['--verbose', '--silent', '--no-cache', '--detectOpenHandles'], spawn: fakeJest(), logger }).fullRun).toBe(true);
  expect(runNodeTests({ rootDir: root, spawn: () => ({ signal: 'SIGTERM', status: null }), logger }).exitCode).toBe(1);
  const io = { ...fs, cpSync: () => { throw new Error('publish failed'); } };
  expect(runNodeTests({ rootDir: root, fsImpl: io, spawn: fakeJest(), logger }).exitCode).toBe(1);
  expect(fs.existsSync(path.join(root, 'coverage/node-policy.json'))).toBe(false);
});

test('fresh map must be a regular run-owned file and source paths must remain local', () => {
  const spawn = jest.fn((_node, args) => {
    if (args.includes('--showConfig')) return configResult();
    const dir = args.find(arg => arg.startsWith('--coverageDirectory=')).slice('--coverageDirectory='.length);
    fs.symlinkSync(path.join(root, 'server.js'), path.join(dir, 'coverage-final.json'));
    return { status: 0 };
  });
  expect(runNodeTests({ rootDir: root, spawn, logger }).exitCode).toBe(1);
  fs.unlinkSync(path.join(root, 'server.js')); fs.mkdirSync(path.join(root, 'server.js'));
  expect(runNodeTests({ rootDir: root, spawn: fakeJest(), logger }).exitCode).toBe(1);
});

function realFixture(kind) {
  // A separate tiny checkout with no repository config/setup; this never runs the root suite.
  const backend = kind === 'backend'
    ? `module.exports = x => {
  let s = 0;
  if (x > 0) s++; else s--;
  if (x > 1) s++; else s--;
  if (x > 2) s++; else s--;
  if (x > 3) s++; else s--;
  if (x > 4) s++; else s--;
  if (x > 5) s++; else s--;
  if (x > 6) s++; else s--;
  if (x > 7) s++; else s--;
  if (x > 8) s++; else s--;
  if (x === 42) s++; else s--;
  if (x === 43) s++; else s--;
  return s;
};`
    : 'module.exports = () => 1;';
  fs.writeFileSync(path.join(root, 'lib/a.js'), backend);
  const extra = Array.from({ length: 20 }, (_, i) => `exports.f${i} = () => ${i};`).join('\n');
  fs.writeFileSync(path.join(root, 'scripts/extra.js'), extra);
  fs.writeFileSync(path.join(root, 'sample.test.js'), `test('tiny', () => {
    const f = require('./lib/a');
    ${kind === 'backend' ? "f(10); f(-1); Object.values(require('./scripts/extra')).forEach(fn => fn()); require('./server');" : 'expect(f()).toBe(1);'}
  });`);
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ jest: { testEnvironment: 'node', testMatch: ['**/sample.test.js'] } }));
}
test.each(['backend', 'expanded'])('tiny real Jest proves independent %s failure with fresh unexecuted instrumentation', kind => {
  realFixture(kind);
  const spawn = jest.fn((node, args, options) => spawnSync(node, args, { ...options, stdio: 'pipe', timeout: 30000 }));
  const result = runNodeTests({ rootDir: root, spawn, logger });
  expect(spawn).toHaveBeenCalledTimes(2); expect(result.exitCode).toBe(1);
  expect(result.evaluation.groups[kind].pass).toBe(false);
  expect(result.evaluation.groups[kind === 'backend' ? 'expanded' : 'backend'].pass).toBe(true);
  expect(result.evaluation.groups.expanded.files).toBe(3);
  expect(fs.existsSync(path.join(root, 'coverage/node-policy.json'))).toBe(false);
}, 40000);

test('tiny real Jest implicit else map validates its counters instead of rejecting legitimate synthetic positions', () => {
  realFixture('backend');
  fs.writeFileSync(path.join(root, 'lib/a.js'), 'module.exports = x => { if (x) return 1; return 2; };');
  const spawn = jest.fn((node, args, options) => spawnSync(node, args, { ...options, stdio: 'pipe', timeout: 30000 }));
  const result = runNodeTests({ rootDir: root, spawn, logger });
  expect(result.exitCode).toBe(1);
  expect(result.evaluation.errors.some(error => error.startsWith('INVALID_BRANCH_LOCATION'))).toBe(false);
  expect(result.evaluation.groups.backend.summary.branches).toMatchObject({ total: 2, covered: 1 });
  const testFile = path.join(root, 'sample.test.js');
  fs.appendFileSync(testFile, "\ntest('implicit else', () => expect(require('./lib/a')(false)).toBe(2));");
  const passed = runNodeTests({ rootDir: root, spawn, logger });
  expect(passed.exitCode).toBe(0);
  expect(passed.evaluation.groups.backend.summary.branches).toMatchObject({ total: 2, covered: 2 });
}, 40000);

test('real Jest ignored consequent leaves one synthetic else counter: uncovered fails strict and covered passes', () => {
  realFixture('backend');
  fs.writeFileSync(path.join(root, 'lib/a.js'), `module.exports = x => {
    /* istanbul ignore if -- fixture characterizes an existing producer hint, not a policy exclusion */
    if (x) return 1;
    return 1;
  };`);
  const spawn = jest.fn((node, args, options) => spawnSync(node, args, { ...options, stdio: 'pipe', timeout: 30000 }));
  const failed = runNodeTests({ rootDir: root, spawn, logger });
  const raw = JSON.parse(fs.readFileSync(path.join(failed.runDir, 'coverage-final.json')));
  const data = raw[path.join(root, 'lib/a.js')];
  expect(Object.values(data.branchMap)).toEqual([expect.objectContaining({
    type: 'if', line: 3, locations: [{ start: {}, end: {} }]
  })]);
  expect(Object.values(data.b)).toEqual([[0]]);
  expect(failed.exitCode).toBe(1);
  expect(failed.evaluation.errors).toContain('COVERAGE_THRESHOLD: backend.branches 0 < 95');
  expect(failed.evaluation.groups.backend.summary.branches).toMatchObject({ total: 1, covered: 0 });
  expect(failed.evaluation.groups.expanded.pass).toBe(false);
  expect(fs.existsSync(path.join(root, 'coverage/node-policy.json'))).toBe(false);
  fs.appendFileSync(path.join(root, 'sample.test.js'), "\ntest('remaining implicit else', () => expect(require('./lib/a')(false)).toBe(1));");
  const passed = runNodeTests({ rootDir: root, spawn, logger });
  expect(passed.exitCode).toBe(0);
  expect(passed.evaluation.groups.backend.summary.branches).toMatchObject({ total: 1, covered: 1 });
  expect(passed.evaluation.groups.expanded.pass).toBe(true);
  expect(spawn).toHaveBeenCalledTimes(4); // Two config queries, two tiny test children.
}, 40000);

test('real Jest inventory honors normalized test/mock/dependency/setup/coverage exclusions while retaining eligible unexecuted sources', () => {
  realFixture('backend');
  fs.writeFileSync(path.join(root, 'lib/a.js'), 'module.exports = () => 1;');
  fs.writeFileSync(path.join(root, 'lib/example.test.js'), "test('legitimate test', () => expect(1).toBe(1));");
  for (const dir of ['scripts/__mocks__', 'lib/node_modules/fixture', 'scripts/ignored']) fs.mkdirSync(path.join(root, dir), { recursive: true });
  for (const file of ['scripts/__mocks__/example.js', 'lib/node_modules/fixture/example.js', 'scripts/ignored/example.js', 'scripts/setup.js', 'scripts/unexecuted.js']) {
    fs.writeFileSync(path.join(root, file), 'module.exports = () => 123;');
  }
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ jest: { testEnvironment: 'node',
    setupFiles: ['<rootDir>/scripts/setup.js'], coveragePathIgnorePatterns: ['/node_modules/', '/scripts/ignored/'] } }));
  const spawn = jest.fn((node, args, options) => spawnSync(node, args, { ...options, stdio: 'pipe', timeout: 30000 }));
  const result = runNodeTests({ rootDir: root, spawn, logger });
  expect(result.exitCode).toBe(0);
  expect(JSON.parse(fs.readFileSync(path.join(result.runDir, 'eligible-sources.json')))).toEqual(['lib/a.js', 'scripts/extra.js', 'scripts/unexecuted.js', 'server.js']);
  const map = JSON.parse(fs.readFileSync(path.join(result.runDir, 'coverage-final.json')));
  expect(Object.values(map[path.join(root, 'scripts/unexecuted.js')].f)).toEqual([0]);
  expect(result.evaluation.errors).toEqual([]);
}, 40000);

test('unsupported effective config fails explicitly before Jest tests, not by dropping missing files', () => {
  const spawn = jest.fn(() => configResult({ roots: [path.join(root, 'lib')] }));
  const result = runNodeTests({ rootDir: root, spawn, logger });
  expect(result.exitCode).toBe(1); expect(spawn).toHaveBeenCalledTimes(1);
  expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('UNSUPPORTED_JEST_COVERAGE_CONFIG'));
});

test('transform omission of an eligible file remains an explicit missing-source failure', () => {
  fs.writeFileSync(path.join(root, 'scripts/omitted.js'), 'module.exports = () => 1;');
  const result = runNodeTests({ rootDir: root, spawn: fakeJest(), logger });
  expect(result.exitCode).toBe(1);
  expect(result.evaluation.errors).toContain('MISSING_COVERAGE_SOURCE: scripts/omitted.js');
  expect(JSON.parse(fs.readFileSync(path.join(result.runDir, 'eligible-sources.json')))).toContain('scripts/omitted.js');
  expect(fs.existsSync(path.join(root, 'coverage/node-policy.json'))).toBe(false);
});

test('owner-file creation failure retains the crash lock and cannot clear prior reports', () => {
  fs.mkdirSync(path.join(root, 'coverage')); fs.writeFileSync(path.join(root, 'coverage/node-policy.json'), 'prior');
  const io = { ...fs, writeFileSync(file, ...args) {
    if (file.endsWith('/.node-coverage.lock/owner.json')) throw new Error('owner write failed');
    return fs.writeFileSync(file, ...args);
  } };
  expect(runNodeTests({ rootDir: root, fsImpl: io, spawn: fakeJest(), logger }).exitCode).toBe(1);
  expect(fs.existsSync(path.join(root, '.node-coverage.lock'))).toBe(true);
  expect(fs.readFileSync(path.join(root, 'coverage/node-policy.json'), 'utf8')).toBe('prior');
});

test('contending run cannot clear reports or launch Jest while the owner is testing or publishing', () => {
  const contender = jest.fn();
  const child = fakeJest();
  const during = [];
  const spawn = (node, args, options) => {
    if (!args.includes('--showConfig')) during.push(runNodeTests({ rootDir: root, spawn: contender, logger }));
    return child(node, args, options);
  };
  let publishedMap;
  let copiedMap;
  const io = { ...fs, copyFileSync(source, target) {
    if (target.endsWith('node-policy.json')) {
      copiedMap = fs.readFileSync(path.join(root, 'coverage/coverage-final.json'));
      during.push(runNodeTests({ rootDir: root, spawn: contender, logger }));
      publishedMap = fs.readFileSync(path.join(root, 'coverage/coverage-final.json'));
    }
    return fs.copyFileSync(source, target);
  } };
  const owner = runNodeTests({ rootDir: root, spawn, fsImpl: io, logger });
  expect(publishedMap).toEqual(copiedMap);
  expect(owner.exitCode).toBe(0); expect(during.map(r => r.exitCode)).toEqual([1, 1]); expect(contender).not.toHaveBeenCalled();
  expect(JSON.parse(fs.readFileSync(path.join(root, 'coverage/node-policy.json'))).runId).toBe(path.basename(owner.runDir));
  expect(fs.existsSync(path.join(root, '.node-coverage.lock'))).toBe(false);
  expect(runNodeTests({ rootDir: root, spawn: fakeJest(), logger }).exitCode).toBe(0);
});

test.each([null, '{bad', JSON.stringify({ pid: 99999999, token: 'crashed' })])('missing/corrupt/crashed lock ownership never authorizes automatic deletion: %s', owner => {
  const lock = path.join(root, '.node-coverage.lock'); fs.mkdirSync(lock);
  if (owner !== null) fs.writeFileSync(path.join(lock, 'owner.json'), owner);
  fs.mkdirSync(path.join(root, 'coverage')); fs.writeFileSync(path.join(root, 'coverage/node-policy.json'), 'prior evidence');
  const spawn = fakeJest(); expect(runNodeTests({ rootDir: root, spawn, logger }).exitCode).toBe(1);
  expect(spawn).not.toHaveBeenCalled(); expect(fs.existsSync(lock)).toBe(true);
  expect(fs.readFileSync(path.join(root, 'coverage/node-policy.json'), 'utf8')).toBe('prior evidence');
});

test('lost lock ownership cannot clean up another run reports or lock', () => {
  const child = fakeJest();
  const result = runNodeTests({ rootDir: root, logger, spawn: (node, args, options) => {
    const result = child(node, args, options);
    if (!args.includes('--showConfig')) {
      fs.writeFileSync(path.join(root, '.node-coverage.lock/owner.json'), JSON.stringify({ token: 'different-owner' }));
      fs.writeFileSync(path.join(root, 'coverage/node-policy.json'), 'other run');
    }
    return result;
  } });
  expect(result.exitCode).toBe(1);
  expect(fs.readFileSync(path.join(root, 'coverage/node-policy.json'), 'utf8')).toBe('other run');
  expect(JSON.parse(fs.readFileSync(path.join(root, '.node-coverage.lock/owner.json'))).token).toBe('different-owner');
});

test('internal tiny diagnostic uses pristine Babel producer and expanded instrumentation, never full acceptance', async () => {
  realFixture('backend');
  // An ordinary pristine source producer, not Function.toString() of an instrumented function.
  fs.writeFileSync(path.join(root, 'lib/a.js'), 'module.exports = x => x ? 1 : 2;');
  fs.writeFileSync(path.join(root, 'sample.test.js'), "test('tiny', () => expect(require('./lib/a')(true)).toBe(1));");
  fs.mkdirSync(path.join(root, 'coverage'));
  fs.writeFileSync(path.join(root, 'coverage/node-policy.json'), 'existing full receipt');
  fs.mkdirSync(path.join(root, '.node-coverage.lock'));
  fs.writeFileSync(path.join(root, '.node-coverage.lock/owner.json'), 'existing owner');
  const inspect = jest.fn(({ normalized, expectedFiles, coverageMap }) => {
    expect(normalized.globalConfig.coverageProvider).toBe('babel');
    expect(normalized.globalConfig.collectCoverageFrom).toEqual(['server.js', 'lib/**/*.js', 'routes/**/*.js', 'scripts/**/*.js']);
    expect(expectedFiles).toEqual(['lib/a.js', 'scripts/extra.js', 'server.js']);
    expect(Object.values(coverageMap[path.join(root, 'lib/a.js')].b)).toEqual([[1, 0]]);
    expect(Object.values(coverageMap[path.join(root, 'scripts/extra.js')].f)).toEqual(Array(20).fill(0));
    expect(fs.readFileSync(path.join(root, 'lib/a.js'), 'utf8')).toBe('module.exports = x => x ? 1 : 2;');
  });
  const result = await runInstrumentedDiagnostic({ rootDir: root, files: ['sample.test.js'], inspect });
  expect(result).toMatchObject({ exitCode: 0, fullRun: false, receiptPublished: false, authority: false, selectedCoverageOnly: true,
    diagnosticReport: { outcome: 'passed', source: { stable: true }, caseInventory: { complete: true } } });
  expect(inspect).toHaveBeenCalledTimes(1);
  expect(fs.readFileSync(path.join(root, 'coverage/node-policy.json'), 'utf8')).toBe('existing full receipt');
  expect(fs.readFileSync(path.join(root, '.node-coverage.lock/owner.json'), 'utf8')).toBe('existing owner');
  expect(fs.readdirSync(path.join(root, '.local-ci-tmp'))).toEqual(['delivery-diagnostic-report.json']);
  expect(JSON.parse(fs.readFileSync(path.join(root, '.local-ci-tmp/delivery-diagnostic-report.json'), 'utf8'))).toEqual(result.diagnosticReport);
}, 40000);

test('instrumented diagnostic detects selected test source drift and retains only a safe unknown summary', async () => {
  realFixture('backend');
  const spawn = jest.fn((node, args, options) => {
    const child = require('child_process').spawn(node, args, options);
    if (!args.includes('--showConfig')) child.once('close', () => {
      fs.writeFileSync(path.join(root, 'sample.test.js'), "test('changed after execution', () => {});");
    });
    return child;
  });
  await expect(runInstrumentedDiagnostic({ rootDir: root, files: ['sample.test.js'], spawn })).rejects.toThrow('DIAGNOSTIC_FAILED');
  const reportPath = path.join(root, '.local-ci-tmp/delivery-diagnostic-report.json');
  const report = JSON.parse(fs.readFileSync(reportPath, 'utf8'));
  expect(report).toMatchObject({ outcome: 'infrastructure-unknown', source: { stable: false, identity: expect.stringMatching(/^[a-f0-9]{64}$/) },
    reportRefs: [{ role: 'jest-json', name: 'native-jest-report.json', retained: false }] });
  expect(fs.readdirSync(path.join(root, '.local-ci-tmp'))).toEqual(['delivery-diagnostic-report.json']);
  expect(fs.existsSync(path.join(root, 'coverage/node-policy.json'))).toBe(false);
  expect(report.authority).toBeUndefined();
}, 40000);

test.each(['failure', 'cancel', 'running-cancel'])('instrumented diagnostic preserves reports and lock on %s and removes private output', async kind => {
  realFixture('backend');
  fs.mkdirSync(path.join(root, 'coverage'));
  fs.writeFileSync(path.join(root, 'coverage/node-policy.json'), 'prior');
  fs.mkdirSync(path.join(root, '.node-coverage.lock'));
  fs.writeFileSync(path.join(root, '.node-coverage.lock/owner.json'), 'prior owner');
  fs.writeFileSync(path.join(root, 'sample.test.js'), "test('fails', () => expect(1).toBe(2));");
  const controller = new AbortController();
  if (kind === 'cancel') controller.abort();
  const spawn = jest.fn((node, args, options) => {
    const child = require('child_process').spawn(node, args, options);
    if (kind === 'running-cancel' && !args.includes('--showConfig')) child.once('spawn', () => controller.abort());
    return child;
  });
  await expect(runInstrumentedDiagnostic({ rootDir: root, files: ['sample.test.js'], signal: controller.signal, spawn })).rejects.toThrow();
  if (kind === 'running-cancel') {
    expect(spawn).toHaveBeenCalledTimes(2);
    expect(controller.signal.aborted).toBe(true);
  }
  expect(fs.readFileSync(path.join(root, 'coverage/node-policy.json'), 'utf8')).toBe('prior');
  expect(fs.readFileSync(path.join(root, '.node-coverage.lock/owner.json'), 'utf8')).toBe('prior owner');
  const retained = fs.readdirSync(path.join(root, '.local-ci-tmp'));
  expect(retained).toEqual(['delivery-diagnostic-report.json']);
  const safe = fs.readFileSync(path.join(root, '.local-ci-tmp/delivery-diagnostic-report.json'), 'utf8');
  expect(safe).not.toContain('fails');
  expect(safe).not.toContain('toBe');
  expect(safe).not.toContain('AssertionError');
  expect(fs.statSync(path.join(root, '.local-ci-tmp/delivery-diagnostic-report.json')).mode & 0o777).toBe(0o600);
}, 40000);

test('native failed Jest producer exports only hashed identity and safe file/status with no title, error, or argv secret', async () => {
  realFixture('backend');
  const sentinelTitle = 'SENTINEL_TEST_TITLE_DO_NOT_RETAIN';
  const sentinelError = 'SENTINEL_ERROR_DO_NOT_RETAIN';
  fs.writeFileSync(path.join(root, 'sample.test.js'), `test(${JSON.stringify(sentinelTitle)}, () => { throw new Error(${JSON.stringify(sentinelError)}); });`);
  const previousSecret = process.env.DIAGNOSTIC_ARGV_SECRET;
  process.env.DIAGNOSTIC_ARGV_SECRET = 'SENTINEL_ARGV_SECRET_DO_NOT_RETAIN';
  try {
    await expect(runInstrumentedDiagnostic({ rootDir: root, files: ['sample.test.js'] })).rejects.toThrow('DIAGNOSTIC_FAILED');
  } finally {
    if (previousSecret === undefined) delete process.env.DIAGNOSTIC_ARGV_SECRET;
    else process.env.DIAGNOSTIC_ARGV_SECRET = previousSecret;
  }
  const file = path.join(root, '.local-ci-tmp/delivery-diagnostic-report.json');
  const raw = fs.readFileSync(file, 'utf8');
  const report = JSON.parse(raw);
  expect(report).toMatchObject({ version: 1, outcome: 'failed', failedFiles: ['sample.test.js'] });
  expect(report.testCases).toHaveLength(1);
  expect(report.testCases[0].testId).toMatch(/^jest:[a-f0-9]{64}$/);
  expect(report.testCases[0].status).toBe('failed');
  expect(report.repro.cmd).toBe('node');
  expect(report.repro.args).toEqual(expect.arrayContaining(['-e']));
  for (const sentinel of [sentinelTitle, sentinelError, 'SENTINEL_ARGV_SECRET_DO_NOT_RETAIN', 'DIAGNOSTIC_ARGV_SECRET']) {
    expect(raw).not.toContain(sentinel);
  }
  expect(fs.readdirSync(path.join(root, '.local-ci-tmp'))).toEqual(['delivery-diagnostic-report.json']);
}, 40000);

test('diagnostic report slot refusal preserves prior evidence bytes and does not run Jest', async () => {
  realFixture('backend');
  const scratch = path.join(root, '.local-ci-tmp');
  fs.mkdirSync(scratch, { mode: 0o700 });
  const reportPath = path.join(scratch, 'delivery-diagnostic-report.json');
  const before = Buffer.from('{"version":1,"operatorOwned":"preserve exact bytes"}\n');
  fs.writeFileSync(reportPath, before, { mode: 0o600 });
  const spawn = jest.fn();
  await expect(runInstrumentedDiagnostic({ rootDir: root, files: ['sample.test.js'], spawn })).rejects.toThrow('DIAGNOSTIC_REPORT_SLOT_OCCUPIED');
  expect(spawn).not.toHaveBeenCalled();
  expect(fs.readFileSync(reportPath)).toEqual(before);
  expect(fs.readdirSync(scratch)).toEqual(['delivery-diagnostic-report.json']);
});

test('diagnostic refuses aliased scratch parent before starting a process', async () => {
  realFixture('backend');
  const elsewhere = path.join(root, 'outside');
  fs.mkdirSync(elsewhere, { mode: 0o700 });
  fs.symlinkSync(elsewhere, path.join(root, '.local-ci-tmp'));
  const spawn = jest.fn();
  await expect(runInstrumentedDiagnostic({ rootDir: root, files: ['sample.test.js'], spawn })).rejects.toThrow();
  expect(spawn).not.toHaveBeenCalled();
  expect(fs.readdirSync(elsewhere)).toEqual([]);
});
