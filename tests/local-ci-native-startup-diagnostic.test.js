'use strict';

jest.mock('../scripts/local-ci/candidate-inputs', () => ({ sourceIdentity: jest.fn() }));

const fs = require('fs');
const path = require('path');
const os = require('os');
const { EventEmitter } = require('events');
const { createHash } = require('crypto');
const { sourceIdentity } = require('../scripts/local-ci/candidate-inputs');
const { runInstrumentedDiagnostic, isHandledNativeFailure } = require('../scripts/local-ci/node-tests');
const { parseTestReport } = require('../scripts/detect-flaky-tests');
const { diagnosticReproduction, safeTestReport, MAX_REPORT_BYTES } = require('../scripts/local-ci/diagnostic-report');
const { DEFAULT_DIAGNOSTIC_MODE: mode } = require('../scripts/local-ci/native-qualification-profile');
const { ADVISORY, NATIVE_FILE, nativeCaseName, snapshotDigest } = require('../scripts/local-ci/recurrence-jest');

const files = [NATIVE_FILE];
const knownSource = '// Injected test bytes; never executed.\n';
const testSha256 = createHash('sha256').update(knownSource).digest('hex');
const candidateTree = 'a'.repeat(40), sourceDigest = 'b'.repeat(64);
const boundary = { scenario: 'public-cli-hook', startup: 'marker', stage: 'connect', category: 'filesystem-enoent',
  root: 'observed', termination: 'called', witness: 'closed', settlement: 'confirmed' };
const unavailable = { status: 'unavailable', authority: false };
const observed = { status: 'observed', authority: false, observations: [boundary] };
const privateText = 'SENTINEL_PRIVATE_TITLE_AND_STACK at /private/location pid 573225';
let parent, root, bindingPath, binding, env;

beforeEach(() => {
  parent = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'native-startup-diagnostic-')));
  root = path.join(parent, 'checkout');
  fs.mkdirSync(root, { mode: 0o700 });
  for (const dir of ['lib', 'routes', 'scripts', 'tests']) fs.mkdirSync(path.join(root, dir));
  fs.writeFileSync(path.join(root, 'server.js'), 'module.exports = 1;');
  fs.writeFileSync(path.join(root, NATIVE_FILE), knownSource);
  bindingPath = path.join(parent, 'python-source.json');
  binding = { version: 1, root, origin: path.join(parent, 'origin'), tree: candidateTree };
  fs.writeFileSync(bindingPath, JSON.stringify(binding), { mode: 0o600 });
  env = { EX02_PYTHON_SNAPSHOT: bindingPath };
  sourceIdentity.mockReset().mockReturnValue({ candidateTree, sourceDigest, entries: [{ path: NATIVE_FILE, sha256: testSha256 }] });
});
afterEach(() => {
  jest.restoreAllMocks();
  fs.rmSync(parent, { recursive: true, force: true });
});

function rawReport() {
  const attachment = { ...boundary, version: 1, candidateTree, sourceDigest, testSha256, snapshotDigest: snapshotDigest(root) };
  return { success: false, wasInterrupted: false, numTotalTests: 2, numFailedTests: 1, numRuntimeErrorTestSuites: 0,
    testResults: [{ name: path.join(root, NATIVE_FILE), status: 'failed', assertionResults: [{
      fullName: nativeCaseName(boundary.scenario), status: 'failed',
      failureMessages: [privateText, ADVISORY],
      failureDetails: [{ stack: privateText }, { message: ADVISORY, gaiaNativeObservation: attachment }]
    }, { fullName: nativeCaseName('closeout-reconnect'), status: 'passed', failureMessages: [], failureDetails: [] }] }] };
}
const rows = report => report.testResults[0].assertionResults;
const payload = report => rows(report)[0].failureDetails[1].gaiaNativeObservation;
const rawWrite = (file, report) => fs.writeFileSync(file, JSON.stringify(report), { mode: 0o644 });

function fakeSpawn({ report, write = rawWrite, begin = true, signal = null, error, abort, closeCode = 1 } = {}) {
  return jest.fn((_node, args) => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    queueMicrotask(() => {
      if (args.includes('--showConfig')) {
        child.emit('spawn');
        child.stdout.emit('data', JSON.stringify({
          globalConfig: { collectCoverage: true, coverageProvider: 'babel', maxWorkers: 4, collectCoverageFrom: ['server.js'] },
          configs: [{ rootDir: root, roots: [root], testMatch: ['**/*.test.js'], testRegex: [], testPathIgnorePatterns: [],
            coveragePathIgnorePatterns: [], setupFiles: [], setupFilesAfterEnv: [], forceCoverageMatch: [], modulePathIgnorePatterns: [] }]
        }));
        child.emit('close', 0, null);
        return;
      }
      const raw = args.find(arg => arg.startsWith('--outputFile=')).slice('--outputFile='.length);
      if (begin) child.emit('spawn');
      write(raw, report);
      if (error) child.emit('error', Object.assign(new Error(privateText), { code: error }));
      if (abort) abort();
      child.emit('close', closeCode, signal);
    });
    return child;
  });
}

async function failure({ exactMode = true, runnerSignal, bindingEnv = env, ...options } = {}) {
  const spawn = fakeSpawn({ report: rawReport(), ...options });
  const result = await runInstrumentedDiagnostic({ rootDir: root, files, nativeMode: exactMode ? mode : undefined,
    signal: runnerSignal, env: bindingEnv, spawn })
    .catch(error => error);
  expect(result).toBeInstanceOf(Error);
  expect(result.name).toBe('Error');
  expect(result.message).toBe('DIAGNOSTIC_FAILED');
  const scratch = path.join(root, '.local-ci-tmp');
  expect(fs.readdirSync(scratch)).toEqual(['delivery-diagnostic-report.json']);
  const file = path.join(scratch, 'delivery-diagnostic-report.json');
  expect(fs.statSync(file).mode & 0o777).toBe(0o600);
  const bytes = fs.readFileSync(file, 'utf8');
  expect(bytes).not.toContain(root);
  expect(bytes).not.toContain(privateText);
  expect(bytes).not.toContain(nativeCaseName(boundary.scenario));
  expect(bytes).not.toContain(candidateTree);
  expect(bytes).not.toContain(testSha256);
  expect(bytes).not.toContain(sourceDigest);
  expect(bytes).not.toContain(snapshotDigest(root));
  expect(bytes).not.toMatch(/gaiaNativeObservation|failureDetails|573225|recurrence|receiptPublished/);
  expect(Buffer.byteLength(bytes)).toBeLessThanOrEqual(128 * 1024);
  const summary = JSON.parse(bytes);
  expect(result.diagnosticReport).toEqual(summary);
  return { result, summary, spawn };
}

test('exact spawned failure preserves the verified, bounded observations and the unmodified failure contract', async () => {
  const report = rawReport();
  const second = rows(report)[1];
  const first = rows(report)[0];
  Object.assign(second, { status: 'failed', failureMessages: first.failureMessages,
    failureDetails: [first.failureDetails[0], { message: ADVISORY,
      gaiaNativeObservation: { ...payload(report), scenario: 'closeout-reconnect' } }] });
  report.numFailedTests++;
  const { result, spawn, summary } = await failure({ report });
  expect(result).toMatchObject({ exitCode: 1, signal: null, cancelled: false });
  expect(isHandledNativeFailure(result)).toBe(true);
  expect(summary).toMatchObject({ outcome: 'failed', failureCategory: 'child-failed', exitCode: 1,
    reportRefs: [{ role: 'jest-json', name: 'native-jest-report.json', retained: false }],
    nativeStartup: { ...observed, observations: [{ ...boundary, scenario: 'closeout-reconnect' }, boundary] } });
  expect(sourceIdentity).toHaveBeenCalledTimes(1);
  expect(sourceIdentity).toHaveBeenCalledWith(root);
  expect(spawn.mock.calls[1][1]).toEqual(expect.arrayContaining(['--runTestsByPath', NATIVE_FILE, '--seed=42', '--maxWorkers=4']));
  expect(spawn.mock.calls[1][2].stdio).toEqual(['ignore', 'ignore', 'ignore']);
});

test('not-observed requires both pinned cases to have passed in an otherwise failing exact report', async () => {
  const report = rawReport(), cases = rows(report);
  cases.push({ ...cases[0], fullName: privateText, failureDetails: [{ stack: privateText }], failureMessages: [privateText] });
  Object.assign(cases[0], { status: 'passed', failureDetails: [], failureMessages: [] });
  report.numTotalTests++;
  expect((await failure({ report })).summary.nativeStartup).toEqual({ status: 'not-observed', authority: false });
});

test('unavailable advisory does not prevent a complete source-bound handled failure', async () => {
  const report = rawReport();
  rows(report)[0].failureDetails.pop();
  rows(report)[0].failureMessages.pop();
  const { result, summary } = await failure({ report });
  expect(summary.nativeStartup).toEqual(unavailable);
  expect(isHandledNativeFailure(result)).toBe(true);
});

test('source-bound primary witness contributes an independent enum boundary without changing the error', async () => {
  const report = rawReport();
  const witness = { version: 1, scenarioId: 'public-cli-hook', sourceSha256: testSha256,
    sourceIdentity: { candidateTree, sourceDigest }, watchdogFired: false, hardExpired: false,
    closeSeen: true, bodyComplete: false, scenarioComplete: false, exitCode: 1, signal: null,
    cleanup: 'unknown', startupDiagnostic: { pid: 42, scenarioId: 'public-cli-hook',
      phase: 'childstartup', stage: 'unknown', category: 'unknown' },
    phaseWitness: [{ phase: 'childstartup', monotonicNs: '123' }], maskWrites: [], registeredGroupCount: 0 };
  rows(report)[0].failureMessages = [`Error: Owned native scenario owned-groups-or-supervisor-unknown; safe isolation witness=${JSON.stringify(witness)}\n${privateText}`];
  rows(report)[0].failureDetails = [{ stack: privateText }];
  const { result, summary } = await failure({ report });
  expect(result).toMatchObject({ message: 'DIAGNOSTIC_FAILED', exitCode: 1, signal: null, cancelled: false });
  expect(isHandledNativeFailure(result)).toBe(true);
  expect(summary.nativeStartup).toEqual(unavailable);
  expect(summary.nativeFailureBoundary).toEqual({ version: 1, authority: false, cases: [
    { scenario: 'public-cli-hook', status: 'observed', stage: 'childstartup', startup: 'unattributed',
      cleanup: 'unknown', recordedGroups: 'none-recorded', reason: 'settlement-unknown' },
    { scenario: 'closeout-reconnect', status: 'unavailable' }
  ] });
});

test('handled failure saves settlement detail before raw purge without changing startup or verdict', async () => {
  const report = rawReport();
  const witness = { version: 1, scenarioId: 'public-cli-hook', sourceSha256: testSha256,
    sourceIdentity: { candidateTree, sourceDigest }, watchdogFired: false, hardExpired: false,
    closeSeen: true, bodyComplete: true, scenarioComplete: false, exitCode: 42, signal: null,
    cleanup: 'confirmed', validationFailure: { stage: 'settlement', classification: 'settlement' },
    phaseWitness: [{ phase: 'childstartup', monotonicNs: '57322500' }, { phase: 'fixture', monotonicNs: '57322501' },
      { phase: 'closing', monotonicNs: '57322502' }], maskWrites: [], registeredGroupCount: 2 };
  rows(report)[0].failureMessages = [`Error: Owned native scenario did-not-qualify; safe isolation witness=${JSON.stringify(witness)}\n${privateText}`];
  rows(report)[0].failureDetails = [{ stack: privateText }];
  const original = JSON.stringify(report);
  const { result, summary } = await failure({ report });
  expect(JSON.stringify(report)).toBe(original);
  expect(result).toMatchObject({ message: 'DIAGNOSTIC_FAILED', exitCode: 1, signal: null, cancelled: false });
  expect(isHandledNativeFailure(result)).toBe(true);
  expect(summary).toMatchObject({ outcome: 'failed', exitCode: 1, nativeStartup: unavailable });
  expect(summary.nativeFailureBoundary).toEqual({ version: 1, authority: false, cases: [
    { scenario: 'public-cli-hook', status: 'observed', stage: 'settlement', startup: 'unavailable',
      cleanup: 'confirmed', recordedGroups: 'some-recorded', reason: 'other',
      settlementDetail: { exitClass: 'other-nonzero', progress: 'body-complete-only', bodyFailure: { status: 'not-recorded' },
        fatalCategory: 'not-recorded', terminalDeadlineFlags: { watchdogFired: false, hardExpired: false } } },
    { scenario: 'closeout-reconnect', status: 'unavailable' }
  ] });
  expect(JSON.stringify(summary.nativeFailureBoundary)).not.toMatch(/exitCode|signal|phaseWitness|root/);
});

test.each([
  ['missing envelope', report => { rows(report)[0].failureDetails.pop(); rows(report)[0].failureMessages.pop(); }],
  ['wrong suite', report => { report.testResults[0].name += '.wrong'; }],
  ['replayed snapshot', report => { payload(report).snapshotDigest = 'e'.repeat(64); }],
  ['wrong tree', report => { payload(report).candidateTree = 'e'.repeat(40); }],
  ['wrong source', report => { payload(report).sourceDigest = 'e'.repeat(64); }],
  ['wrong test hash', report => { payload(report).testSha256 = 'e'.repeat(64); }],
  ['extra payload data', report => { payload(report).text = privateText; }],
  ['duplicate assertion', report => { rows(report).push(rows(report)[1]); report.numTotalTests++; }],
  ['duplicate suite', report => { report.testResults.push(report.testResults[0]); }],
  ['unknown nested settlement', report => { payload(report).settlement = 'unknown'; }],
  ['saturated witness', report => { payload(report).witness = 'saturated'; }],
  ['interrupted run', report => { report.wasInterrupted = true; }]
])('%s is unavailable rather than clean absence', async (_name, modify) => {
  const report = rawReport();
  modify(report);
  const { result, summary } = await failure({ report });
  expect(result.exitCode).toBe(1);
  expect(summary.nativeStartup).toEqual(unavailable);
});

test.each([
  ['missing report', () => {}],
  ['wrong slot name', (file, report) => rawWrite(`${file}.wrong`, report)],
  ['invalid JSON', file => fs.writeFileSync(file, '{bad')],
  ['unsafe file mode', (file, report) => { rawWrite(file, report); fs.chmodSync(file, 0o666); }],
  ['unsafe run directory', (file, report) => { rawWrite(file, report); fs.chmodSync(path.dirname(file), 0o755); }],
  ['report symlink', (file, report) => { rawWrite(`${file}.target`, report); fs.symlinkSync(`${file}.target`, file); }],
  ['report hardlink', (file, report) => { rawWrite(`${file}.target`, report); fs.linkSync(`${file}.target`, file); }],
  ['source drift', (file, report) => { rawWrite(file, report); fs.appendFileSync(path.join(root, NATIVE_FILE), '// Changed'); }],
  ['binding drift', (file, report) => { rawWrite(file, report); fs.writeFileSync(bindingPath, JSON.stringify({ ...binding, tree: 'f'.repeat(40) })); }]
])('%s fails closed with the same primary diagnostic', async (_name, write) => {
  const { result, summary } = await failure({ write });
  expect(result).toMatchObject({ exitCode: 1, signal: null, cancelled: false });
  expect(summary.nativeStartup).toEqual(unavailable);
  expect(isHandledNativeFailure(result)).toBe(false);
  expect(summary).not.toHaveProperty('nativeFailureBoundary');
});

test('changing the raw pathname after its descriptor was opened drops only the observation', async () => {
  const originalRead = fs.readSync;
  const write = (file, report) => {
    rawWrite(file, report);
    const ino = fs.statSync(file).ino;
    let swapped = false;
    jest.spyOn(fs, 'readSync').mockImplementation((fd, ...args) => {
      const count = originalRead(fd, ...args);
      if (!swapped && fs.fstatSync(fd).ino === ino) {
        swapped = true;
        fs.renameSync(file, `${file}.stale`);
        rawWrite(file, report);
      }
      return count;
    });
  };
  expect((await failure({ write })).summary.nativeStartup).toEqual(unavailable);
  expect(sourceIdentity).not.toHaveBeenCalled();
});

test('other diagnostic mode and mismatched slot identity cannot activate the observer', async () => {
  const report = rawReport();
  const { summary } = await failure({ exactMode: false });
  expect(summary).not.toHaveProperty('nativeStartup');
  expect(sourceIdentity).not.toHaveBeenCalled();
  fs.unlinkSync(path.join(root, '.local-ci-tmp/delivery-diagnostic-report.json'));
  const scratch = path.join(root, '.local-ci-tmp');
  const dir = fs.mkdtempSync(path.join(scratch, 'instrumented-diagnostic-'));
  const other = fs.mkdtempSync(path.join(scratch, 'instrumented-diagnostic-'));
  const file = path.join(dir, 'native-jest-report.json');
  rawWrite(file, report);
  const observeNativeReport = jest.fn();
  const slot = { mode, directory: dir, runIdentity: fs.statSync(other), scratchIdentity: fs.statSync(scratch) };
  const parse = extra => parseTestReport(file, 'jest', files, { root, requireComplete: true, observeNativeReport, ...extra });
  parse();
  parse({ nativeDiagnosticSlot: slot });
  const current = { ...slot, runIdentity: fs.statSync(dir) };
  parse({ nativeDiagnosticSlot: { ...current, mode: 'diagnostic-native-cohort-v1' } });
  parse({ nativeDiagnosticSlot: { ...current, scratchIdentity: fs.statSync(other) } });
  expect(observeNativeReport).not.toHaveBeenCalled();
  parse({ nativeDiagnosticSlot: current });
  expect(observeNativeReport).toHaveBeenCalledTimes(1);
});

test.each([
  ['spawn not confirmed', { begin: false }],
  ['spawn timeout', { error: 'ETIMEDOUT' }],
  ['child signal', { signal: 'SIGKILL', closeCode: null }],
  ['nonstandard exit', { closeCode: 2 }],
  ['missing snapshot binding', { bindingEnv: {} }]
])('%s cannot contribute even when valid report bytes exist', async (_name, options) => {
  const { summary, result } = await failure(options);
  expect(summary.nativeStartup).toEqual(unavailable);
  expect(isHandledNativeFailure(result)).toBe(false);
  expect(sourceIdentity).not.toHaveBeenCalled();
  expect(summary).not.toHaveProperty('nativeFailureBoundary');
});

test('abort before close suppresses projection and preserves cancelled result', async () => {
  const controller = new AbortController();
  const { result, summary } = await failure({ runnerSignal: controller.signal, abort: () => controller.abort() });
  expect(result).toMatchObject({ exitCode: 1, cancelled: true });
  expect(isHandledNativeFailure(result)).toBe(false);
  expect(summary).toMatchObject({ failureCategory: 'cancelled', nativeStartup: unavailable });
  expect(summary).not.toHaveProperty('nativeFailureBoundary');
});

test('cleanup failure replaces rather than exposes the marked diagnostic error', async () => {
  const original = fs.rmSync;
  jest.spyOn(fs, 'rmSync').mockImplementation((target, options) => {
    if (String(target).includes('instrumented-diagnostic-')) throw new Error('injected cleanup failure');
    return original(target, options);
  });
  const error = await runInstrumentedDiagnostic({ rootDir: root, files, nativeMode: mode, env,
    spawn: fakeSpawn({ report: rawReport() }) }).catch(value => value);
  expect(error.message).toBe('injected cleanup failure');
  expect(isHandledNativeFailure(error)).toBe(false);
});

test('a clean exact diagnostic keeps its non-authorizing success contract and cannot emit observations', async () => {
  const report = rawReport();
  Object.assign(report, { success: true, numFailedTests: 0 });
  report.testResults[0].status = 'passed';
  for (const row of rows(report)) Object.assign(row, { status: 'passed', failureDetails: [], failureMessages: [] });
  const spawn = fakeSpawn({ report, closeCode: 0, write(file, value) {
    rawWrite(file, value);
    fs.writeFileSync(path.join(path.dirname(file), 'coverage-final.json'), JSON.stringify({ [path.join(root, 'server.js')]: {} }));
  } });
  const result = await runInstrumentedDiagnostic({ rootDir: root, files, nativeMode: mode, env, spawn });
  expect(result).toMatchObject({ exitCode: 0, fullRun: false, authority: false, receiptPublished: false, selectedCoverageOnly: true });
  expect(result.diagnosticReport.outcome).toBe('passed');
  expect(result.diagnosticReport).not.toHaveProperty('nativeStartup');
  expect(sourceIdentity).not.toHaveBeenCalled();
  expect(fs.readdirSync(path.join(root, '.local-ci-tmp'))).toEqual(['delivery-diagnostic-report.json']);
});

test('near the unchanged budget, drops the observation rather than the original safe report', () => {
  const input = { files, outcome: 'failed', exitCode: 1, signal: null, repro: diagnosticReproduction(files, mode),
    nativeMode: mode, sourceIdentity: sourceDigest, sourceStable: true, failureCategory: 'child-failed' };
  const project = (count, extra) => safeTestReport({ ...input, ...extra, parsed: { testCases: Array.from({ length: count },
    (_, n) => ({ testId: `${NATIVE_FILE}::${n}`, status: 'failed' })) } });
  const size = value => Buffer.byteLength(JSON.stringify(value));
  const rowSize = size(project(2)) - size(project(1));
  const count = 1 + Math.floor((MAX_REPORT_BYTES - size(project(1)) - 90) / rowSize);
  const baseline = project(count);
  const projected = project(count, { nativeStartup: { ...observed,
    observations: [boundary, { ...boundary, scenario: 'closeout-reconnect' }] } });
  expect(projected).toEqual({ ...baseline, nativeStartup: unavailable });
  expect(size(projected)).toBeLessThanOrEqual(MAX_REPORT_BYTES);
});
