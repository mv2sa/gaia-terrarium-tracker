'use strict';

jest.mock('../scripts/local-ci/gate-status', () => ({ gateStatus: jest.fn() }));
jest.mock('../scripts/local-ci/gate-receipt', () => {
  const actual = jest.requireActual('../scripts/local-ci/gate-receipt');
  return { ...actual, readOnlyReceiptStore: jest.fn() };
});
jest.mock('../scripts/local-ci/resource-readiness', () => ({ inspectHeavyRunAdmission: jest.fn() }));

const fs = require('fs');
const os = require('os');
const path = require('path');
const { gateStatus } = require('../scripts/local-ci/gate-status');
const { readOnlyReceiptStore } = require('../scripts/local-ci/gate-receipt');
const { inspectHeavyRunAdmission } = require('../scripts/local-ci/resource-readiness');
const { observeNative, classifyNative } = require('../scripts/local-ci/ae03/native-evidence');

const emptyGate = () => ({ run: null, lastPhase: 'none', terminal: false, ownerLiveness: 'none', cleanupUnknown: false });
const admission = () => ({ status: 'clear', lease: 'none' });
const pin = () => Object.fromEntries(['head', 'candidateTree', 'comparisonBase', 'sourceDigest', 'policyDigest',
  'dependencyDigest', 'toolchainDigest', 'environmentDigest', 'fingerprint'].map(key => [key, key]));
function fixture() {
  const candidate = pin(), commands = ['one', 'two'];
  const run = { runId: 'new-run', phase: 'terminal', status: 'passed', startedAt: 110, endedAt: 123, terminal: true };
  const receipt = { ...candidate, version: 1, status: 'passed', runId: run.runId, bootId: 'boot',
    startedAt: 110, endedAt: 120, commands: commands.map(id => ({ id, status: 'pass' })) };
  return {
    before: { gate: emptyGate(), receipt: null, admission: admission(), pristine: true },
    after: { gate: { run, lastPhase: 'terminal', terminal: true, ownerLiveness: 'none', cleanupUnknown: false,
      receipt: { runId: run.runId, startedAt: 110, endedAt: 120 } }, receipt, admission: admission(), pristine: false },
    pin: candidate, current: { ...candidate }, child: { startedAt: 100, exitedAt: 125, exitCode: 0, signal: null,
      settled: true, groupGone: true, timedOut: false, aborted: false }, commands, now: 130, boot: 'boot'
  };
}

describe('read-only native observation', () => {
  let parent, directory;
  beforeEach(() => {
    parent = fs.mkdtempSync(path.join(os.tmpdir(), 'ae03-evidence-'));
    directory = path.join(parent, 'gate');
    gateStatus.mockReturnValue(emptyGate());
    readOnlyReceiptStore.mockReturnValue({ directory, read: () => null });
    inspectHeavyRunAdmission.mockReturnValue(admission());
  });
  afterEach(() => { fs.rmSync(parent, { recursive: true, force: true }); jest.resetAllMocks(); });

  test('absence is pristine and creates no state', () => {
    expect(observeNative({ cwd: parent }).pristine).toBe(true);
    expect(fs.existsSync(directory)).toBe(false);
  });
  test.each(['run.json', 'current.json', 'lock'])('present %s is never pristine, even if reader says null', name => {
    fs.mkdirSync(directory);
    fs.writeFileSync(path.join(directory, name), '');
    expect(observeNative({ cwd: parent }).pristine).toBe(false);
  });
  test('unsafe projection and read failures are not pristine', () => {
    gateStatus.mockReturnValue({ status: 'refused', ...emptyGate(), cleanupUnknown: true });
    expect(observeNative({ cwd: parent }).pristine).toBe(false);
    readOnlyReceiptStore.mockImplementation(() => { throw new Error('unavailable'); });
    expect(observeNative({ cwd: parent }).pristine).toBe(false);
  });
  test('unreadable receipt and orphan lock do not masquerade as absent', () => {
    fs.mkdirSync(directory, { mode: 0o700 });
    fs.writeFileSync(path.join(directory, 'current.json'), '{}', { mode: 0o600 });
    expect(observeNative({ cwd: parent }).gate).toBeNull();
    fs.unlinkSync(path.join(directory, 'current.json'));
    fs.mkdirSync(path.join(directory, 'lock'), { mode: 0o700 });
    expect(observeNative({ cwd: parent }).gate).toBeNull();
  });
});

describe('native classification', () => {
  test('accepts only a fresh matching terminal receipt and settled child', () => {
    expect(classifyNative(fixture())).toEqual({ outcome: 'passed', nativeRunId: 'new-run', cleanup: 'confirmed' });
  });
  test.each([
    ['historical state', x => { x.before.pristine = false; }],
    ['prior run', x => { x.before.gate.run = { runId: 'old' }; }],
    ['missing run', x => { x.after.gate.run = null; }],
    ['run before child', x => { x.after.gate.run.startedAt = 99; }],
    ['receipt run mismatch', x => { x.after.receipt.runId = 'other'; }],
    ['receipt timestamps mismatch', x => { x.after.receipt.endedAt = 119; }],
    ['receipt projection mismatch', x => { x.after.gate.receipt.endedAt = 119; }],
    ['receipt ends after terminal run', x => { x.after.gate.run.endedAt = 119; }],
    ['future receipt', x => { x.now = 119; }],
    ['expired receipt', x => { x.now = 86400111; }],
    ['commands mismatch', x => { x.commands = ['other']; }],
    ['boot mismatch', x => { x.boot = 'other'; }],
    ['candidate drift', x => { x.current.head = 'other'; }],
    ['lock', x => { x.after.gate.ownerLiveness = 'alive'; }],
    ['uncertain cleanup', x => { x.after.gate.cleanupUnknown = true; }],
    ['lease', x => { x.after.admission = { status: 'clear', lease: 'owned-by-this-run' }; }],
    ['group', x => { x.child.groupGone = false; }],
    ['timeout', x => { x.child.timedOut = true; }],
    ['late stop', x => { x.child.aborted = true; }],
    ['nonzero exit', x => { x.child.exitCode = 1; }]
  ])('%s cannot pass', (_, mutate) => {
    const value = fixture(); mutate(value);
    expect(classifyNative(value)).toEqual({ outcome: 'unknown', nativeRunId: null, cleanup: 'unknown' });
  });
  test.each(['failed', 'aborted'])('accepts positively bound clean %s only', status => {
    const value = fixture();
    value.after.gate.run.status = status;
    delete value.after.gate.receipt;
    value.after.receipt = null;
    value.after.gate.failureSummary = { runId: 'new-run', candidate: { fingerprint: value.pin.fingerprint,
      candidateTree: value.pin.candidateTree }, cleanupCertain: true };
    value.child.exitCode = 1;
    expect(classifyNative(value)).toEqual({ outcome: status, nativeRunId: 'new-run', cleanup: 'confirmed' });
    value.after.gate.failureSummary.candidate.fingerprint = 'mismatch';
    expect(classifyNative(value).outcome).toBe('unknown');
  });
});
