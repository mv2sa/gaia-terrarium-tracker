'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { recordGateRecurrence, readGateRecurrence, validateRecurrenceHistory } = require('../scripts/local-ci/gate-recurrence');

let root, first, second, common, directory;
const git = (cwd, ...args) => execFileSync('/usr/bin/git', args, { cwd, stdio: 'ignore' });
const hash = digit => digit.repeat(64);
const uuid = number => `00000000-0000-0000-0000-${String(number).padStart(12, '0')}`;
const entry = (cwd, number, cases = []) => ({
  cwd, runId: uuid(number), candidate: { candidateTree: (number % 10).toString().repeat(40), comparisonBase: 'b'.repeat(40),
    sourceDigest: hash('c'), dependencyDigest: hash('d'), policyDigest: hash('e'),
    toolchainDigest: hash('a'), environmentDigest: hash('b') },
  startedAt: number, endedAt: number + 1, outcome: cases.some(item => item.status === 'failed') ? 'failed' : 'passed',
  commands: [], jest: { version: 1, seed: '42', observed: cases.length, omitted: 0, cases }
});
const testCase = (id, status) => ({ id: hash(id), file: 'tests/example.test.js', status });

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'recurrence-'));
  first = path.join(root, 'first'); second = path.join(root, 'second');
  fs.mkdirSync(first);
  fs.chmodSync(first, 0o700);
  git(first, 'init', '-q');
  fs.chmodSync(path.join(first, '.git'), 0o700);
  git(first, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '--allow-empty', '-qm', 'initial');
  git(first, 'worktree', 'add', '-q', '-b', 'second', second);
  common = path.join(first, '.git');
  directory = path.join(common, 'gate-recurrence-v1');
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

test('linked worktrees share bounded history, retain watched passes, and deduplicate', () => {
  expect(readGateRecurrence({ cwd: first })).toEqual({ status: 'no-history' });
  expect(fs.existsSync(directory)).toBe(false);
  const failure = entry(first, 1, [testCase('c', 'failed')]);
  const pass = entry(second, 2, [testCase('c', 'passed'), testCase('d', 'passed')]);
  expect(recordGateRecurrence(failure)).toBe(true);
  expect(recordGateRecurrence(pass)).toBe(true);
  expect(recordGateRecurrence(failure)).toBe(true);
  expect(recordGateRecurrence({ ...failure, outcome: 'passed' })).toBe(false);
  let history = readGateRecurrence({ cwd: second }).history;
  expect(history.runs).toHaveLength(2);
  expect(history.runs[0].jest.cases).toEqual([testCase('c', 'failed')]);
  expect(history.runs[1].jest.cases).toEqual([testCase('c', 'passed')]);
  expect(fs.statSync(directory).mode & 0o777).toBe(0o700);
  expect(fs.statSync(path.join(directory, 'history.json')).mode & 0o777).toBe(0o600);
  for (let i = 3; i <= 31; i++) expect(recordGateRecurrence(entry(first, i))).toBe(true);
  history = readGateRecurrence({ cwd: first }).history;
  expect(history.runs).toHaveLength(30);
  expect(history.runs[0].runId).toBe(uuid(2));
  expect(recordGateRecurrence(entry(second, 32, [testCase('c', 'passed')]))).toBe(true);
  expect(readGateRecurrence({ cwd: first }).history.runs.at(-1).jest.cases).toEqual([]);
});

test('public gate status reports one cross-worktree recurrence without acceptance authority', () => {
  const status = cwd => JSON.parse(execFileSync(process.execPath, [
    path.resolve(__dirname, '../scripts/delivery.js'), 'gate', 'status'
  ], { cwd, encoding: 'utf8' }));
  expect(status(second)).toMatchObject({ authority: false, readOnly: true, run: null, recurrence: { status: 'no-history' } });
  expect(fs.existsSync(directory)).toBe(false);
  const failing = testCase('c', 'failed');
  expect(recordGateRecurrence(entry(first, 1, [failing]))).toBe(true);
  expect(recordGateRecurrence(entry(second, 2, [failing]))).toBe(true);
  const report = status(second);
  expect(report).toEqual(status(first));
  expect(report).not.toHaveProperty('receipt');
  expect(report.recurrence.counts.recurringCases).toBe(1);
  expect(report.recurrence.cases).toMatchObject([{ id: failing.id, recurring: true, passFailSuspicion: false,
    history: [{ runId: uuid(1), status: 'failed' }, { runId: uuid(2), status: 'failed' }] }]);
});

test('refuses corrupt and symlink storage without overwriting', () => {
  expect(recordGateRecurrence(entry(first, 1))).toBe(true);
  const file = path.join(directory, 'history.json');
  fs.writeFileSync(file, 'corrupt');
  expect(readGateRecurrence({ cwd: second })).toEqual({ status: 'unavailable' });
  expect(recordGateRecurrence(entry(second, 2))).toBe(false);
  expect(fs.readFileSync(file, 'utf8')).toBe('corrupt');
  fs.unlinkSync(file);
  fs.symlinkSync('/nonexistent', file);
  expect(readGateRecurrence({ cwd: first })).toEqual({ status: 'unavailable' });
  expect(recordGateRecurrence(entry(first, 3))).toBe(false);
  expect(fs.lstatSync(file).isSymbolicLink()).toBe(true);
});

test('validates closed records and failure-first cap', () => {
  const cases = Array.from({ length: 105 }, (_, i) => ({
    id: i.toString(16).padStart(64, '0'), file: 'tests/a.test.js', status: 'failed'
  }));
  expect(recordGateRecurrence(entry(first, 1, cases))).toBe(true);
  const history = readGateRecurrence({ cwd: first }).history;
  expect(history.runs[0].jest.cases).toHaveLength(100);
  expect(history.runs[0].jest.omittedFailures).toBe(5);
  expect(() => validateRecurrenceHistory({ ...history, extra: 'private' })).toThrow();
  const bad = { version: 1 };
  Object.defineProperty(bad, 'runs', { enumerable: true, get: () => { throw Error('accessed'); } });
  expect(() => validateRecurrenceHistory(bad)).toThrow('Invalid recurrence history.');
});

test('rejects contradictory counts, aborted case evidence and conflicting retries', () => {
  const input = entry(first, 1, [testCase('c', 'failed')]);
  expect(recordGateRecurrence({ ...input, jest: { ...input.jest, observed: 0 } })).toBe(false);
  expect(recordGateRecurrence({ ...input, outcome: 'aborted' })).toBe(false);
  expect(recordGateRecurrence(input)).toBe(true);
  expect(recordGateRecurrence(input)).toBe(true);
  const command = require('../scripts/local-ci/command-manifest').ALL_STAGE_COMMANDS[0].id;
  expect(recordGateRecurrence({ ...input, commands: [{ id: command, status: 'fail', signal: null }] })).toBe(false);
  expect(recordGateRecurrence({ ...input, jest: { ...input.jest, cases: [testCase('d', 'failed')] } })).toBe(false);
  const history = readGateRecurrence({ cwd: first }).history;
  const bad = structuredClone(history);
  bad.runs[0].jest.observed = 0;
  expect(() => validateRecurrenceHistory(bad)).toThrow();
  bad.runs[0].jest.observed = 1;
  bad.runs[0].outcome = 'aborted';
  expect(() => validateRecurrenceHistory(bad)).toThrow();
  expect(() => validateRecurrenceHistory({ version: 1, runs: [] })).toThrow();
});

test('keeps exact legacy v1 history and counts distinct native full-gate failures separately', () => {
  expect(recordGateRecurrence(entry(first, 1))).toBe(true);
  const legacy = JSON.parse(fs.readFileSync(path.join(directory, 'history.json'), 'utf8'));
  expect(validateRecurrenceHistory(legacy)).toEqual(legacy);
  expect(legacy.version).toBe(1);
  expect(legacy.runs[0]).not.toHaveProperty('native');
  const signal = { scenario: 'public-cli-hook', startup: 'marker', stage: 'bridge', category: 'module-not-found',
    root: 'observed', termination: 'called', witness: 'closed', settlement: 'confirmed' };
  const nativeRun = (cwd, n) => ({ ...entry(cwd, n), outcome: 'failed',
    jest: null, commands: [{ id: 'test', status: 'fail', signal: null }], native: [signal] });
  const left = nativeRun(first, 2);
  const right = nativeRun(second, 3);
  expect(recordGateRecurrence(left)).toBe(true);
  expect(recordGateRecurrence(left)).toBe(true);
  expect(recordGateRecurrence({ ...right, runId: 'diagnostic-3' })).toBe(false);
  expect(recordGateRecurrence({ ...right, fullRun: false })).toBe(false);
  expect(recordGateRecurrence({ ...right, native: [{ ...signal, settlement: 'unknown' }] })).toBe(false);
  expect(recordGateRecurrence({ ...right, native: [signal, signal] })).toBe(false);
  expect(recordGateRecurrence({ ...right, commands: [] })).toBe(false);
  expect(recordGateRecurrence({ ...right, outcome: 'aborted' })).toBe(false);
  expect(recordGateRecurrence(right)).toBe(true);
  const evidence = readGateRecurrence({ cwd: second });
  expect(evidence.history.runs[0]).toEqual(legacy.runs[0]);
  const status = require('../scripts/local-ci/gate-recurrence-view').projectGateRecurrence(evidence);
  expect(status.nativeStartup).toEqual({ authority: false, observedRuns: 2, unavailableRuns: 1, repeated: [
    { scenario: signal.scenario, startup: signal.startup, stage: signal.stage, category: signal.category,
      root: signal.root, runs: [uuid(2), uuid(3)] }
  ] });
  expect(status.cases).toEqual([]);
  expect(status.commands).toEqual([{ id: 'test', status: 'failed', runs: [uuid(2), uuid(3)] }]);
});
