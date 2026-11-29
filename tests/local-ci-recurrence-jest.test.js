'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { createHash } = require('crypto');
const { runNodeTests } = require('../scripts/local-ci/node-tests');
const { parseJestRecurrence, readJestRecurrence, projectJestRecurrence, readJestEvidence, projectNativeStartup,
  ADVISORY, NATIVE_FILE, nativeCaseName, snapshotDigest } = require('../scripts/local-ci/recurrence-jest');

let root;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'recurrence-jest-'));
  for (const dir of ['lib', 'routes', 'scripts', 'tests']) fs.mkdirSync(path.join(root, dir));
  fs.writeFileSync(path.join(root, 'server.js'), 'module.exports = 1;');
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

function run(report, result = { status: 1 }, io = fs, write = (file, value) => fs.writeFileSync(file, JSON.stringify(value))) {
  const spawn = (_node, args) => {
    if (args.includes('--showConfig')) return { status: 0, stdout: JSON.stringify({
      globalConfig: { collectCoverage: true, coverageProvider: 'babel', collectCoverageFrom: ['server.js'] },
      configs: [{ rootDir: root, roots: [root], testMatch: ['**/*.test.js'], testRegex: [],
        testPathIgnorePatterns: [], coveragePathIgnorePatterns: ['/node_modules/'], setupFiles: [],
        setupFilesAfterEnv: [], forceCoverageMatch: [], modulePathIgnorePatterns: [] }]
    }) };
    const dir = args.find(arg => arg.startsWith('--coverageDirectory=')).split('=')[1];
    if (report) write(path.join(dir, 'native-jest-report.json'), report);
    return result;
  };
  return runNodeTests({ rootDir: root, spawn, fsImpl: io, logger: { log() {}, error() {} } });
}

test('full producer retains early failure ahead of hundreds of passes without raw titles', () => {
  const secret = 'private case title';
  const assertions = [{ fullName: secret, status: 'failed' },
    ...Array.from({ length: 250 }, (_, i) => ({ fullName: `passing ${i}`, status: 'passed' }))];
  const result = run({ testResults: [{ name: path.join(root, 'tests/a.test.js'), assertionResults: assertions }] });
  expect(result.exitCode).toBe(1);
  const evidence = readJestRecurrence(root);
  expect(evidence).toMatchObject({ observed: 251, omitted: 0 });
  expect(evidence.cases[0]).toEqual({ id: createHash('sha256').update(`tests/a.test.js::${secret}`).digest('hex'),
    file: 'tests/a.test.js', status: 'failed' });
  const raw = fs.readFileSync(path.join(result.runDir, 'native-jest-recurrence.json'), 'utf8');
  expect(raw).not.toContain(secret);
  expect(fs.statSync(path.join(result.runDir, 'native-jest-recurrence.json')).mode & 0o777).toBe(0o600);
  expect(fs.existsSync(path.join(result.runDir, 'native-jest-report.json'))).toBe(false);
});

test('duplicates, incomplete identities, unsupported paths and skipped cases are omitted', () => {
  const report = { testCases: [
    { testId: 'tests/a.test.js::duplicate', status: 'passed' },
    { testId: 'tests/a.test.js::duplicate', status: 'failed' },
    { testId: 'tests/a.test.js::missing', status: 'passed', incompleteIdentity: true },
    { testId: 'tests/a.test.js::skipped', status: 'skipped' },
    { testId: 'other/a.test.js::unsupported', status: 'passed' },
    { testId: 'tests/a.test.js::ok', status: 'failed' }
  ] };
  expect(projectJestRecurrence(report)).toMatchObject({ observed: 6, omitted: 5, cases: [{ status: 'failed' }] });
});

test.each([
  [{ testResults: [{ name: 'tests/a.test.js', assertionResults: [{ fullName: 'a', status: 'passed' }] }], wasInterrupted: true }, { status: 0 }],
  [null, { status: 0 }],
  [{ testResults: [{ name: 'tests/a.test.js', assertionResults: [{ fullName: 'a', status: 'failed' }] }] }, { status: 0 }],
  [{ testResults: [{ name: 'tests/a.test.js', assertionResults: [{ fullName: 'a', status: 'passed' }] }] }, { status: null, signal: 'SIGTERM' }]
])('incomplete native process emits no recurrence', (report, result) => {
  run(report, result);
  expect(readJestRecurrence(root)).toBeNull();
});

test('private reader refuses symlink, oversize, invalid schema and unsafe paths', () => {
  const scratch = path.join(root, '.local-ci-tmp');
  const dir = path.join(scratch, 'node-coverage-fixture');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const pointer = path.join(scratch, 'gate-native-jest.json');
  const file = path.join(dir, 'native-jest-recurrence.json');
  fs.writeFileSync(pointer, JSON.stringify({ version: 1, directory: path.basename(dir) }), { mode: 0o600 });
  const value = { version: 1, seed: '42', observed: 1, omitted: 0,
    cases: [{ id: 'a'.repeat(64), file: 'tests/a.test.js', status: 'passed' }] };
  fs.writeFileSync(file, JSON.stringify(value), { mode: 0o600 });
  expect(readJestRecurrence(root)).toEqual(value);
  expect(parseJestRecurrence({ ...value, extra: true })).toBeNull();
  expect(parseJestRecurrence({ ...value, cases: [{ ...value.cases[0], file: 'tests/../secret' }] })).toBeNull();
  fs.writeFileSync(file, JSON.stringify({ ...value, omitted: 1 }));
  expect(readJestRecurrence(root)).toBeNull();
  fs.writeFileSync(file, Buffer.alloc(8 * 1024 * 1024 + 1));
  expect(readJestRecurrence(root)).toBeNull();
  fs.unlinkSync(file);
  fs.symlinkSync(pointer, file);
  expect(readJestRecurrence(root)).toBeNull();
  fs.unlinkSync(file);
  fs.rmSync(dir, { recursive: true });
  fs.symlinkSync(root, dir);
  expect(readJestRecurrence(root)).toBeNull();
});

const candidate = { candidateTree: 'a'.repeat(40), sourceDigest: 'b'.repeat(64),
  entries: [{ path: NATIVE_FILE, sha256: 'c'.repeat(64) }] };
const boundary = { scenario: 'closeout-reconnect', startup: 'marker', stage: 'connect', category: 'filesystem-enoent',
  root: 'registered', termination: 'called', witness: 'closed', settlement: 'confirmed' };

function startupReport() {
  const attachment = { ...boundary, version: 1, candidateTree: candidate.candidateTree, sourceDigest: candidate.sourceDigest,
    testSha256: candidate.entries[0].sha256, snapshotDigest: snapshotDigest(root) };
  return { success: false, wasInterrupted: false, numTotalTests: 1, numFailedTests: 1, numRuntimeErrorTestSuites: 1,
    testResults: [{ name: path.join(root, NATIVE_FILE), status: 'failed', assertionResults: [{
      status: 'failed', fullName: nativeCaseName(boundary.scenario),
      failureMessages: ['private stack with /some/absolute/path and PID 54321', ADVISORY],
      failureDetails: [{ stack: 'private stack' }, { message: ADVISORY, gaiaNativeObservation: attachment }]
    }] }] };
}

test('keeps separate, source-bound native evidence when the ordinary projection is unavailable', () => {
  const result = run(startupReport());
  expect(result.exitCode).toBe(1);
  expect(readJestEvidence(root, candidate)).toEqual({ jest: null, native: [boundary] });
  expect(readJestEvidence(root, { ...candidate, sourceDigest: 'e'.repeat(64) })).toEqual({ jest: null, native: null });
  expect(readJestEvidence(root, { ...candidate, entries: [] })).toEqual({ jest: null, native: null });
  const sidecar = fs.readFileSync(path.join(result.runDir, 'native-jest-recurrence.json'), 'utf8');
  expect(sidecar).not.toMatch(/54321|private stack|absolute\/path|reconnects after|Native startup observation/);
  expect(sidecar).not.toContain(root);
  expect(fs.existsSync(path.join(result.runDir, 'native-jest-report.json'))).toBe(false);
});

test.each([
  ['wrong case', (_r, suite) => { suite.assertionResults[0].fullName = 'same scenario in another case'; }],
  ['wrong suite', (_r, suite) => { suite.name += '.foreign'; }],
  ['duplicate assertion', (_r, suite) => { suite.assertionResults.push(suite.assertionResults[0]); }],
  ['duplicate suite', (r, suite) => { r.testResults.push(suite); }],
  ['nonfailed assertion', (_r, suite) => { suite.assertionResults[0].status = 'passed'; }],
  ['foreign duplicate envelope', (r, suite) => { r.testResults.push({ ...suite, name: `${suite.name}.foreign` }); }],
  ['extra raw payload field', (_r, suite) => { suite.assertionResults[0].failureDetails[1].gaiaNativeObservation.private = 'raw'; }],
  ['unknown nested settlement', (_r, suite) => { suite.assertionResults[0].failureDetails[1].gaiaNativeObservation.settlement = 'unknown'; }],
  ['refused termination', (_r, suite) => { suite.assertionResults[0].failureDetails[1].gaiaNativeObservation.termination = 'refused'; }],
  ['saturated witness', (_r, suite) => { suite.assertionResults[0].failureDetails[1].gaiaNativeObservation.witness = 'saturated'; }],
  ['unbound root', (_r, suite) => { suite.assertionResults[0].failureDetails[1].gaiaNativeObservation.root = 'unknown'; }],
  ['stale run', (_r, suite) => { suite.assertionResults[0].failureDetails[1].gaiaNativeObservation.snapshotDigest = 'd'.repeat(64); }],
  ['diagnostic mislabel', (_r, suite) => { suite.assertionResults[0].failureMessages[1] = `${ADVISORY} raw`; }],
  ['aborted report', r => { r.wasInterrupted = true; }]
])('native projection refuses %s', (_name, corrupt) => {
  const report = startupReport();
  corrupt(report, report.testResults[0]);
  expect(projectNativeStartup(report, root)).toBeNull();
});

test.each([
  ['missing', () => {}],
  ['invalid JSON', file => fs.writeFileSync(file, '{invalid')],
  ['invalid UTF-8', (file, value) => {
    const bytes = Buffer.from(JSON.stringify(value));
    bytes[bytes.indexOf('private stack')] = 0xff;
    fs.writeFileSync(file, bytes);
  }],
  ['unsafe permissions', (file, value) => fs.writeFileSync(file, JSON.stringify(value), { mode: 0o666 })],
  ['symlink', (file, value) => {
    const target = path.join(root, 'not-a-report.json');
    fs.writeFileSync(target, JSON.stringify(value));
    fs.symlinkSync(target, file);
  }]
])('native projection refuses %s raw report without changing primary failure', (_name, write) => {
  // chmod is needed to test unsafe permissions independently of the caller's umask.
  const result = run(startupReport(), { status: 1 }, fs, (file, value) => {
    write(file, value);
    if (_name === 'unsafe permissions') fs.chmodSync(file, 0o666);
  });
  expect(result.exitCode).toBe(1);
  expect(readJestEvidence(root, candidate)?.native ?? null).toBeNull();
});
