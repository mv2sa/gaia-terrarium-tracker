'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const { runNodeTests } = require('../scripts/local-ci/node-tests');
const { gateEvidence } = require('../scripts/local-ci/gate-evidence');
const { ensureFullGate } = require('../scripts/local-ci/full-gate');

describe('normal full Node runner native cases reach passive ledger', () => {
  let root, snapshot, candidate;
  const logger = { log: jest.fn(), error: jest.fn() };
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'native-integration-'));
    execFileSync('git', ['init', '-q', '--template='], { cwd: root });
    snapshot = path.join(root, 'snapshot');
    for (const dir of ['lib', 'routes', 'scripts', 'tests']) fs.mkdirSync(path.join(snapshot, dir), { recursive: true });
    fs.writeFileSync(path.join(snapshot, 'server.js'), 'module.exports = () => 1;');
    fs.writeFileSync(path.join(snapshot, 'lib/core.js'), 'module.exports = () => 2;');
    fs.writeFileSync(path.join(snapshot, 'package.json'), JSON.stringify({ jest: { testEnvironment: 'node' } }));
    fs.writeFileSync(path.join(snapshot, 'tests/case.test.js'), `
      const fs = require('fs'); const path = require('path');
      test('stable neighbor', () => { expect(require('../server')()).toBe(1); expect(require('../lib/core')()).toBe(2); });
      test('flipping neighbor', () => { expect(fs.existsSync(path.join(__dirname, '../.local-ci-tmp/fail'))).toBe(false); });
      test.skip('not executed', () => {});
    `);
    fs.writeFileSync(path.join(snapshot, 'tests/runtime.test.js'), `
      const fs = require('fs'); const path = require('path');
      if (fs.existsSync(path.join(__dirname, '../.local-ci-tmp/runtime-error'))) throw new Error('private fixture runtime details');
      test('runtime neighbor', () => { expect(1).toBe(1); });
    `);
    execFileSync('git', ['add', '.'], { cwd: root });
    const tree = execFileSync('git', ['write-tree'], { cwd: root, encoding: 'utf8' }).trim();
    candidate = { sourceDigest: tree, candidateTree: tree, fingerprint: tree,
      toolchainDigest: 'fixture-real-jest', environmentDigest: 'fixture-fixed-env' };
  });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));
  const id = title => `jest:${crypto.createHash('sha256').update(`tests/case.test.js::${title}`).digest('hex')}`;
  function preserve(store, status, results = [{ id: 'test', status }]) {
    return store.preserve({ snapshot, candidate, status: status === 'pass' ? 'passed' : 'failed',
      results, runId: crypto.randomUUID(), startedAt: 1, endedAt: 2 });
  }

  test('real native pass/fail cases are separate, private and not fabricated from command status', async () => {
    const store = gateEvidence(root);
    const runs = [];
    const resourceObservers = {
      capacity: target => {
        const space = fs.statfsSync(target);
        return { disk: { freeBytes: space.bavail * space.bsize }, inodes: { freeInodes: space.favail ?? space.ffree } };
      },
      storage: () => ({ status: 'available', performanceClass: 'solid-state' }),
      quota: () => ({ visibility: 'mount-options', status: 'within-limit' }),
      admission: () => ({ status: 'clear' }),
      processObserver: () => ({ status: 'clear' })
    };
    const gate = () => ensureFullGate({ cwd: root, force: true, capture: () => candidate, commands: ['test'],
      leasePath: path.join(root, 'heavy-run-lease'), resourceObservers,
      snapshot: () => ({ cwd: snapshot, verify() {}, cleanup() {} }),
      run: async () => {
        const result = runNodeTests({ rootDir: snapshot, logger });
        runs.push(result);
        return [{ id: 'test', status: result.exitCode === 0 ? 'pass' : 'fail' }];
      } });
    expect(await gate()).toMatchObject({ success: true, reused: false });
    const first = runs[0];
    expect(first.exitCode).toBe(0);
    expect(first.fullRun).toBe(true);
    fs.writeFileSync(path.join(snapshot, '.local-ci-tmp/fail'), 'fixture');
    expect(await gate()).toMatchObject({ success: false, reused: false });
    const second = runs[1];
    expect(second.exitCode).toBe(1);
    const ledger = store.getLedger();
    const cases = ledger.getEntries().filter(entry => !entry.isCommand);
    expect(cases.filter(entry => entry.testId === id('stable neighbor')).map(entry => entry.status)).toEqual(['passed', 'passed']);
    expect(cases.filter(entry => entry.testId === id('flipping neighbor')).map(entry => entry.status)).toEqual(['passed', 'failed']);
    expect(cases.filter(entry => entry.testId === id('not executed')).every(entry => entry.status === 'skipped')).toBe(true);
    expect(ledger.getSuspectedFlakes().filter(entry => entry.suspectedFlake).map(entry => entry.testId)).toEqual([id('flipping neighbor')]);
    expect(fs.existsSync(path.join(second.runDir, 'native-jest-report.json'))).toBe(false);
    expect(fs.existsSync(path.join(snapshot, 'coverage/native-jest-outcomes.json'))).toBe(false);
    const disk = fs.readFileSync(path.join(root, '.git/flake-ledger/flake-ledger.json'), 'utf8');
    expect(disk).not.toContain('flipping neighbor');
    expect(disk).not.toContain(snapshot);
    // Missing native report cannot fabricate cases from a successful command.
    const count = cases.length;
    preserve(store, 'pass');
    expect(store.getLedger().getEntries().filter(entry => !entry.isCommand)).toHaveLength(count);
    // A real Jest runtime-suite error makes every partial case incomparable.
    fs.writeFileSync(path.join(snapshot, '.local-ci-tmp/runtime-error'), 'fixture');
    expect(await gate()).toMatchObject({ success: false });
    const partial = store.getLedger().getEntries().filter(entry => !entry.isCommand).slice(count);
    expect(partial.length).toBeGreaterThan(0);
    expect(partial.every(entry => entry.incompleteIdentity)).toBe(true);
    const suspicion = store.getLedger().getSuspectedFlakes().find(entry => entry.testId === id('flipping neighbor'));
    expect(suspicion.failures).toBe(1);
    expect(fs.readFileSync(path.join(root, '.git/flake-ledger/flake-ledger.json'), 'utf8')).not.toContain('private fixture runtime details');
  }, 60000);

  test('real Jest duplicate titles with deterministic pass/fail never create case flake suspicion across runs', () => {
    fs.writeFileSync(path.join(snapshot, 'tests/duplicates.test.js'), `
      test('same', () => { expect(1).toBe(1); });
      test('same', () => { expect(1).toBe(2); });
    `);
    const store = gateEvidence(root);
    const duplicateId = `jest:${crypto.createHash('sha256').update('tests/duplicates.test.js::same').digest('hex')}`;
    for (let attempt = 0; attempt < 2; attempt++) {
      const result = runNodeTests({ rootDir: snapshot, logger });
      expect(result.exitCode).toBe(1);
      const native = JSON.parse(fs.readFileSync(path.join(result.runDir, 'native-jest-outcomes.json'), 'utf8'));
      expect(native.testCases.filter(entry => entry.testId === duplicateId).map(entry => entry.identityReason))
        .toEqual(['DUPLICATE_CASE_IDENTITY', 'DUPLICATE_CASE_IDENTITY']);
      preserve(store, 'fail');
    }
    const ledger = store.getLedger();
    const duplicates = ledger.getEntries().filter(entry => entry.testId === duplicateId);
    expect(duplicates).toHaveLength(4);
    expect(duplicates.every(entry => entry.incompleteIdentity)).toBe(true);
    expect(new Set(duplicates.map(entry => entry.status))).toEqual(new Set(['passed', 'failed']));
    expect(ledger.getSuspectedFlakes().filter(entry => entry.suspectedFlake)).toEqual([]);
  }, 60000);

  test('unsafe or interrupted native reports cannot produce comparable test failures', () => {
    const scratch = path.join(snapshot, '.local-ci-tmp');
    const run = path.join(scratch, 'node-coverage-fixture');
    fs.mkdirSync(run, { recursive: true });
    fs.writeFileSync(path.join(scratch, 'gate-native-jest.json'), JSON.stringify({ version: 1, directory: 'node-coverage-fixture' }), { mode: 0o600 });
    const report = path.join(run, 'native-jest-outcomes.json');
    fs.writeFileSync(report, JSON.stringify({ version: 1, testCases: [{ testId: id('case'), status: 'failed', seed: '42', incompleteIdentity: true }] }), { mode: 0o600 });
    const store = gateEvidence(root);
    preserve(store, 'fail');
    expect(store.getLedger().getEntries().find(entry => entry.testId === id('case')).incompleteIdentity).toBe(true);
    fs.writeFileSync(path.join(scratch, 'gate-native-jest.json'), JSON.stringify({ version: 1, directory: '../escape' }), { mode: 0o600 });
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    preserve(store, 'pass');
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
    expect(store.getLedger().getSuspectedFlakes().filter(entry => entry.suspectedFlake)).toEqual([]);
  });
});
