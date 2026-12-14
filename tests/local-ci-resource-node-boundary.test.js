'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync, execFileSync } = require('child_process');
const { acquireHeavyRunLease, assertHeavyRunAdmission } = require('../scripts/local-ci/resource-readiness');
const { captureCandidate, digest, gateEnvironment } = require('../scripts/local-ci/candidate-inputs');
const { createCandidateSnapshot, dependencyFingerprint } = require('../scripts/local-ci/candidate-snapshot');
const { readJestRecurrence } = require('../scripts/local-ci/recurrence-jest');
const { snapshotFixtureDirectory } = require('./helpers/local-ci-snapshot-fixture');

const repo = path.resolve(__dirname, '..');

function initializeFixtureGit(root) {
  execFileSync('git', ['init', '-q'], { cwd: root, stdio: 'ignore' });
  execFileSync('git', ['config', 'core.hooksPath', '/dev/null'], { cwd: root, stdio: 'ignore' });
}

function commitFixtureGit(root) {
  execFileSync('git', ['add', '.'], { cwd: root, stdio: 'ignore' });
  execFileSync('git', ['commit', '-qm', 'tiny fixture'], { cwd: root, stdio: 'ignore', env: { ...process.env,
    GIT_AUTHOR_NAME: 'Marcos Santanna', GIT_COMMITTER_NAME: 'Marcos Santanna',
    GIT_AUTHOR_EMAIL: '2573094+mv2sa@users.noreply.github.com',
    GIT_COMMITTER_EMAIL: '2573094+mv2sa@users.noreply.github.com' } });
  const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
  execFileSync('git', ['update-ref', 'refs/remotes/origin/master', head], { cwd: root, stdio: 'ignore' });
}

function resourceObservers() {
  return {
    capacity: target => {
      const stat = fs.statfsSync(target);
      return { disk: { freeBytes: stat.bavail * stat.bsize }, inodes: { freeInodes: stat.favail ?? stat.ffree } };
    },
    storage: () => ({ status: 'available', performanceClass: 'solid-state' }),
    quota: () => ({ visibility: 'unavailable', status: 'unknown' }),
    admission: jest.fn(() => ({ status: 'clear' }))
  };
}

function writeActualNodeTestEntry(root) {
  const localCi = path.join(root, 'scripts/local-ci');
  fs.mkdirSync(localCi, { recursive: true, mode: 0o700 });
  for (const file of ['node-tests.js', 'node-coverage.js', 'node-coverage-inventory.js', 'jest-full-sequencer.js',
    'jest-suite-timings.js', 'recurrence-jest.js']) {
    fs.copyFileSync(path.join(repo, 'scripts/local-ci', file), path.join(localCi, file));
  }
  // The actual CLI path below uses the real coverage policy/inventory and Jest. These
  // neighboring modules are only import-time seams for diagnostic paths not exercised by
  // a no-argument full Node run.
  fs.writeFileSync(path.join(localCi, 'diagnostic-retention.js'),
    "'use strict'; exports.createDiagnosticRetention = () => { throw new Error('unused diagnostic path'); };\n");
  fs.writeFileSync(path.join(localCi, 'diagnostic-report.js'),
    "'use strict'; exports.safeTestReport = () => ({}); exports.diagnosticReproduction = () => ({});\n");
  fs.writeFileSync(path.join(localCi, 'native-qualification-profile.js'),
    "'use strict'; exports.DIAGNOSTIC_MODES = []; exports.DIAGNOSTIC_MODE_FILES = {}; exports.DIAGNOSTIC_MODE_CRITICAL_POSITIVE = {};\n");
  fs.writeFileSync(path.join(root, 'scripts/detect-flaky-tests.js'), `
'use strict';
const fs = require('fs');
const path = require('path');
exports.parseTestReport = file => {
  const report = JSON.parse(fs.readFileSync(file, 'utf8'));
  const testCases = [];
  for (const result of report.testResults || []) for (const assertion of result.assertionResults || []) {
    const relative = path.relative(process.cwd(), result.name).split(path.sep).join('/');
    testCases.push({ testId: relative + '::' + assertion.fullName, status: assertion.status });
  }
  return { testCases, error: null, infrastructureFailure: false };
};
`);
}

function tinyCoverageFixture(root) {
  for (const directory of ['lib', 'routes', 'scripts']) fs.mkdirSync(path.join(root, directory), { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(root, 'server.js'), "module.exports = 'server';\n");
  fs.writeFileSync(path.join(root, 'lib/a.js'), "module.exports = 'backend';\n");
  fs.writeFileSync(path.join(root, 'routes/b.js'), "module.exports = 'route';\n");
  fs.writeFileSync(path.join(root, 'scripts/c.js'), "module.exports = 'script';\n");
  fs.mkdirSync(path.join(root, 'tests'), { mode: 0o700 });
  fs.writeFileSync(path.join(root, 'tests/sample.test.js'), `
test('covers the tiny complete source inventory', () => {
  expect(require('../server')).toBe('server');
  expect(require('../lib/a')).toBe('backend');
  expect(require('../routes/b')).toBe('route');
  expect(require('../scripts/c')).toBe('script');
});
`);
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({
    name: 'node-cli-boundary-fixture',
    version: '1.0.0',
    jest: {
      rootDir: '.', roots: ['<rootDir>'], testEnvironment: 'node', testMatch: ['**/sample.test.js'], testRegex: [],
      testPathIgnorePatterns: ['/node_modules/'], coveragePathIgnorePatterns: [
        '/node_modules/', '/scripts/local-ci/', '/scripts/detect-flaky-tests.js'
      ], setupFiles: [], setupFilesAfterEnv: [], forceCoverageMatch: [], modulePathIgnorePatterns: []
    }
  }));
}

test('actual node-tests.js CLI reaches real Jest/coverage under an outer private coordinator lease', () => {
  const scratch = snapshotFixtureDirectory();
  const root = path.join(scratch.directory, 'checkout');
  fs.mkdirSync(root, { mode: 0o700 });
  let release;
  try {
    tinyCoverageFixture(root);
    writeActualNodeTestEntry(root);
    const leasePath = path.join(scratch.directory, 'outer-coordinator-lease');
    release = acquireHeavyRunLease({ leasePath, admissionObserver: () => ({ status: 'clear' }) });
    const ownerFile = path.join(leasePath, 'owner.json');
    const ownerBefore = fs.readFileSync(ownerFile);

    const jestBin = require.resolve('jest/bin/jest');
    const jestNodeModules = path.resolve(path.dirname(jestBin), '../..');
    const childEnv = {
      PATH: process.env.PATH || '/usr/bin:/bin',
      HOME: root,
      TMPDIR: os.tmpdir(),
      NODE_PATH: [process.env.NODE_PATH, jestNodeModules].filter(Boolean).join(path.delimiter)
    };
    const entry = path.join(root, 'scripts/local-ci/node-tests.js');
    const result = spawnSync(process.execPath, [entry], {
      cwd: root, env: childEnv, encoding: 'utf8', timeout: 15000, maxBuffer: 2 * 1024 ** 2
    });

    expect(result.error).toBeUndefined();
    expect(result.signal).toBeNull();
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('Node coverage policy passed (backend + expanded; full run).');
    const policy = JSON.parse(fs.readFileSync(path.join(root, 'coverage/node-policy.json'), 'utf8'));
    expect(policy).toMatchObject({ pass: true, fullRun: true });
    const scratchEntries = fs.readdirSync(path.join(root, '.local-ci-tmp'));
    const runDir = path.join(root, '.local-ci-tmp', scratchEntries.find(name => name.startsWith('node-coverage-')));
    expect(fs.existsSync(path.join(runDir, 'native-jest-outcomes.json'))).toBe(true);
    expect(readJestRecurrence(root)).toEqual({
      version: 1, seed: '42', observed: 1, omitted: 0,
      cases: [{ id: expect.stringMatching(/^[a-f0-9]{64}$/), file: 'tests/sample.test.js', status: 'passed' }]
    });

    expect(assertHeavyRunAdmission(release.admission)).toBe(true);
    expect(fs.readFileSync(ownerFile)).toEqual(ownerBefore);
    expect(fs.existsSync(leasePath)).toBe(true);
  } finally {
    if (release) release();
    scratch.cleanup();
  }
}, 25000);

test('no-handle candidate snapshot verifies real inputs without consulting or releasing an outer lease', () => {
  const scratch = snapshotFixtureDirectory();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'node-boundary-candidate-'));
  const toolRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'node-boundary-tools-'));
  const dependencyRoot = path.join(toolRoot, 'dependencies/node_modules');
  fs.mkdirSync(dependencyRoot, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(dependencyRoot, 'tiny.js'), "module.exports = 'dependency';\n");
  let release;
  let snapshot;
  let candidate;
  const observer = resourceObservers();
  try {
    initializeFixtureGit(root);
    fs.writeFileSync(path.join(root, '.gitignore'), 'node_modules/\n.local-ci-tmp/\n');
    fs.writeFileSync(path.join(root, 'source.js'), "module.exports = 'candidate';\n");
    commitFixtureGit(root);
    candidate = captureCandidate({ cwd: root, resolveToolset: () => ({
      toolchainDigest: digest('tiny-toolchain'),
      dependencyDigest: dependencyFingerprint(dependencyRoot),
      dependencyRoot,
      accounting: { depBytes: fs.statSync(path.join(dependencyRoot, 'tiny.js')).size, depFiles: 1 },
      environment: gateEnvironment({ PATH: '/usr/bin:/bin' })
    }) });
    const leasePath = path.join(scratch.directory, 'outer-coordinator-lease');
    release = acquireHeavyRunLease({ leasePath, admissionObserver: () => ({ status: 'clear' }) });
    const ownerFile = path.join(leasePath, 'owner.json');
    const ownerBefore = fs.readFileSync(ownerFile);
    snapshot = createCandidateSnapshot({ cwd: root, candidate, scratchParent: scratch.directory, resourceObservers: observer });
    expect(observer.admission).not.toHaveBeenCalled();
    expect(snapshot.resourceReadiness.admission).toEqual({ status: 'unavailable' });
    expect(snapshot.resourceReadiness.inodes).toMatchObject({ estimate: 'lower-bound', basis: expect.stringContaining('excludes Git metadata') });
    snapshot.verify();
    expect(fs.readFileSync(path.join(snapshot.cwd, 'source.js'), 'utf8')).toBe("module.exports = 'candidate';\n");
    expect(fs.readFileSync(path.join(snapshot.cwd, 'node_modules/tiny.js'), 'utf8')).toBe("module.exports = 'dependency';\n");

    snapshot.cleanup(); snapshot = null;
    expect(assertHeavyRunAdmission(release.admission)).toBe(true);
    expect(fs.readFileSync(ownerFile)).toEqual(ownerBefore);
    expect(fs.existsSync(leasePath)).toBe(true);

    release();
    expect(fs.existsSync(leasePath)).toBe(false);
  } finally {
    snapshot?.cleanup();
    if (release) release();
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(toolRoot, { recursive: true, force: true });
    scratch.cleanup();
  }
}, 25000);

test('snapshot verification refuses an opaque admission that the coordinator released', () => {
  const scratch = snapshotFixtureDirectory();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'node-boundary-admission-'));
  const toolRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'node-boundary-admission-tools-'));
  const dependencyRoot = path.join(toolRoot, 'dependencies/node_modules');
  fs.mkdirSync(dependencyRoot, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(dependencyRoot, 'tiny.js'), "module.exports = 'dependency';\n");
  const observer = resourceObservers();
  let release;
  let snapshot;
  try {
    initializeFixtureGit(root);
    fs.writeFileSync(path.join(root, '.gitignore'), 'node_modules/\n.local-ci-tmp/\n');
    fs.writeFileSync(path.join(root, 'source.js'), "module.exports = 'candidate';\n");
    commitFixtureGit(root);
    const candidate = captureCandidate({ cwd: root, resolveToolset: () => ({
      toolchainDigest: digest('tiny-toolchain'),
      dependencyDigest: dependencyFingerprint(dependencyRoot),
      dependencyRoot,
      accounting: { depBytes: fs.statSync(path.join(dependencyRoot, 'tiny.js')).size, depFiles: 1 },
      environment: gateEnvironment({ PATH: '/usr/bin:/bin' })
    }) });
    release = acquireHeavyRunLease({ leasePath: path.join(scratch.directory, 'verify-lease'),
      admissionObserver: () => ({ status: 'clear' }) });
    expect(fs.lstatSync(dependencyRoot).isDirectory()).toBe(true);
    snapshot = createCandidateSnapshot({ cwd: root, candidate, scratchParent: scratch.directory,
      admission: release.admission, resourceObservers: observer });
    snapshot.verify();
    release();
    expect(() => snapshot.verify()).toThrow('unavailable or released');
    snapshot.cleanup(); snapshot = null;
  } finally {
    snapshot?.cleanup();
    if (release) release();
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(toolRoot, { recursive: true, force: true });
    scratch.cleanup();
  }
}, 25000);
