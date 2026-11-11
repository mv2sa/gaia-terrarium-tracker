'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { once } = require('events');
const { execFileSync, spawn } = require('child_process');
const { runCandidateDiagnostic } = require('../scripts/local-ci/delivery-preflight');
const { receiptStore } = require('../scripts/local-ci/gate-receipt');
const { selectProfile } = require('../scripts/local-ci/delivery-ready-profile');
const { PREFLIGHT_COMMANDS, PREFLIGHT_TEST_FILES, PROFILE_COMMAND, SELECTED_NODE_INVENTORY_MODE } = require('../scripts/local-ci/delivery-preflight-profile');
const { safeTestReport, testDigest, diagnosticReproduction } = require('../scripts/local-ci/diagnostic-report');
const { safeDiagnosticPayload, createFailureSummary } = require('../scripts/local-ci/failure-summary');
const { createDiagnosticEvidence } = require('../scripts/local-ci/diagnostic-evidence');

const candidate = { fingerprint: 'a'.repeat(64), candidateTree: 'b'.repeat(40), comparisonBase: 'c'.repeat(40) };

async function admittedChild(registerConsumer) {
  const child = spawn(process.execPath, ['-e', 'process.stdin.resume()'], { stdio: ['pipe', 'ignore', 'ignore'] });
  await once(child, 'spawn');
  const release = registerConsumer({ pid: child.pid });
  const closed = once(child, 'close');
  child.stdin.end();
  await closed;
  release();
}

function profileReport(profile) {
  return { name: profile.profile, impactAssessed: profile.impactAssessed, categories: profile.categories,
    selectedTestFiles: profile.selectedTestFiles, selectedCommandIds: profile.selectedCommandIds,
    omittedStages: profile.omittedStages, fullGateRequired: true, ready: false, selectedChecksPassed: true };
}

function reproduction(files, inventoryMode) { return diagnosticReproduction(files, undefined, inventoryMode); }

const isolatedResourceObservers = {
  capacity: () => ({ disk: { freeBytes: 16 * 1024 ** 3 }, inodes: { freeInodes: 100000 } }),
  storage: () => ({ status: 'available', performanceClass: 'solid-state' }),
  quota: () => ({ visibility: 'mount-options', status: 'within-limit' }),
  admission: () => ({ status: 'clear' }),
  processObserver: () => ({ status: 'clear' })
};
const isolatedLease = () => () => {};

describe('diagnostic finalization and bounded failure evidence regressions', () => {
  let root;
  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'diagnostic-finalization-')));
    fs.chmodSync(root, 0o700);
    execFileSync('/usr/bin/git', ['init', '-q'], { cwd: root, stdio: 'pipe' });
  });
  afterEach(() => fs.rmSync(root, { recursive: true }));

  test('late cancellation during final capture cannot return success or alter historical receipt/run bytes', async () => {
    const store = receiptStore(root);
    store.publish({ version: 1, status: 'passed', runId: 'historical-receipt', startedAt: 1, endedAt: 2 });
    const current = path.join(store.directory, 'current.json');
    const runRecord = path.join(store.directory, 'run.json');
    fs.writeFileSync(runRecord, '{"historicalObservation":true}\n', { mode: 0o600 });
    const before = [fs.readFileSync(current), fs.readFileSync(runRecord)];
    const controller = new AbortController();
    const capture = jest.fn().mockReturnValueOnce(candidate).mockImplementationOnce(() => { controller.abort(); return candidate; });
    const cleanup = jest.fn();
    const result = await runCandidateDiagnostic({ cwd: root, signal: controller.signal, capture,
      resourceObservers: isolatedResourceObservers, acquireLease: isolatedLease,
      snapshot: () => ({ cwd: path.join(root, 'disposable'), verify() {}, cleanup }),
      run: async ({ registerConsumer }) => {
        await admittedChild(registerConsumer);
        return { commands: [...PREFLIGHT_COMMANDS], results: [{ id: PROFILE_COMMAND.id,
          status: 'pass', exitCode: 0, signal: null, durationMs: 1.25 }] };
      } });
    expect(result).toMatchObject({ success: false, error: 'PREFLIGHT_CANCELLED', authority: false, receiptPublished: false });
    expect(controller.signal.aborted).toBe(true);
    expect(cleanup).toHaveBeenCalledTimes(1);
    expect(fs.existsSync(path.join(store.directory, 'lock'))).toBe(false);
    expect([fs.readFileSync(current), fs.readFileSync(runRecord)]).toEqual(before);
  });

  test.each(['missing-profile', 'false-green-profile'])('unassessed parent impact refuses %s worker evidence', async kind => {
    const gitImpl = () => 'M\0lib/new-domain.js\0';
    const profile = selectProfile({ cwd: root, candidate, gitImpl });
    const result = await runCandidateDiagnostic({ cwd: root, mode: 'ready', capture: () => candidate, gitImpl,
      resourceObservers: isolatedResourceObservers, acquireLease: isolatedLease,
      snapshot: () => ({ cwd: path.join(root, 'disposable'), verify() {}, cleanup() {} }),
      run: async ({ registerConsumer }) => {
        await admittedChild(registerConsumer);
        return { commands: profile.expectedCommands,
          results: profile.trustedCommands.map(command => ({ id: command.id, status: 'pass', exitCode: 0, signal: null, durationMs: 1.25 })),
          ...(kind === 'false-green-profile' ? { profile: profileReport(profile) } : {}) };
      } });
    expect(result.success).toBe(false);
    expect(result.profile).toMatchObject({ impactAssessed: false, selectedChecksPassed: false, ready: false, fullGateRequired: true });
    expect(result.receiptPublished).toBe(false);
  });

  test('the actual default preflight file list fits retained reproduction policy', () => {
    const file = PREFLIGHT_TEST_FILES[0];
    const report = safeTestReport({ parsed: { testCases: [{ testId: `${file}::PRIVATE_TITLE_SENTINEL`, status: 'failed' }] },
      files: PREFLIGHT_TEST_FILES, outcome: 'failed', exitCode: 1, signal: null,
      repro: reproduction(PREFLIGHT_TEST_FILES, SELECTED_NODE_INVENTORY_MODE),
      diagnosticMode: SELECTED_NODE_INVENTORY_MODE, inventoryMode: SELECTED_NODE_INVENTORY_MODE });
    expect(report.failedFiles).toEqual([file]);
    expect(report.testCases).toEqual([{ testId: testDigest(`${file}::PRIVATE_TITLE_SENTINEL`), status: 'failed' }]);
    expect(safeDiagnosticPayload(report).repro).toEqual(reproduction(PREFLIGHT_TEST_FILES, SELECTED_NODE_INVENTORY_MODE));
    expect(JSON.stringify(report)).not.toContain('PRIVATE_TITLE_SENTINEL');
  });

  test('broad legacy diagnostic bounds retain a late failure and disclose bounded truncation', () => {
    const file = PREFLIGHT_TEST_FILES[0];
    const testCases = Array.from({ length: 501 }, (_, index) => ({ testId: `${file}::PRIVATE_TITLE_${index}`,
      status: index === 500 ? 'failed' : 'passed' }));
    const report = safeTestReport({ parsed: { testCases }, files: PREFLIGHT_TEST_FILES, outcome: 'failed',
      exitCode: 1, signal: null, repro: reproduction(PREFLIGHT_TEST_FILES) });
    expect(report.failedFiles).toEqual([file]);
    expect(report.testCases).toHaveLength(500);
    expect(report.outcome).toBe('failed');
    expect(report.testCases).toContainEqual({ testId: testDigest(`${file}::PRIVATE_TITLE_500`), status: 'failed' });
    expect(report.truncation).toMatchObject({ observedCases: 501, omittedCases: 1, omittedFailedFiles: 0 });
    expect(safeDiagnosticPayload(report).testCases).toHaveLength(500);
    expect(safeDiagnosticPayload(report).truncation).toEqual(report.truncation);
    expect(JSON.stringify(report)).not.toContain('PRIVATE_TITLE_');
  });

  test.each(['skipped', 'duplicate'])('a genuine failure remains failed with an incomplete %s neighbor', kind => {
    const file = 'tests/failure-neighbor.test.js';
    const testCases = [{ testId: `${file}::failed`, status: 'failed' },
      { testId: `${file}::${kind === 'duplicate' ? 'failed' : 'neighbor'}`, status: kind === 'skipped' ? 'skipped' : 'passed' }];
    const report = safeTestReport({ parsed: { error: 'INCOMPLETE_CASE_INVENTORY', testCases, infrastructureFailure: false },
      files: [file], outcome: 'failed', exitCode: 1, signal: null, repro: reproduction([file]),
      sourceIdentity: 'b'.repeat(64), sourceStable: true });
    expect(report.outcome).toBe('failed');
    expect(report.caseInventory.complete).toBe(false);
    expect(report.testCases.some(test => test.status === 'failed')).toBe(true);
    const drift = safeTestReport({ parsed: { testCases }, files: [file], outcome: 'failed', exitCode: 1, signal: null,
      repro: reproduction([file]), sourceIdentity: 'b'.repeat(64), sourceStable: false });
    expect(drift.outcome).toBe('infrastructure-unknown');
  });

  test('existing diagnostic storage refuses writable ancestry without changing retained pointer/report bytes', () => {
    const directory = path.join(root, 'evidence');
    const evidence = createDiagnosticEvidence({ directory });
    const summary = createFailureSummary({ runId: 'ancestry-proof', candidate, commands: ['check-design'],
      results: [{ id: 'check-design', status: 'fail', exitCode: 1, signal: null, durationMs: 1.25 }], outcome: 'failed' });
    evidence.publish(summary);
    const files = fs.readdirSync(directory).sort();
    const before = files.map(file => fs.readFileSync(path.join(directory, file)));
    fs.chmodSync(root, 0o775);
    expect(() => createDiagnosticEvidence({ directory })).toThrow();
    expect(() => evidence.read()).toThrow();
    expect(() => evidence.publish(summary)).toThrow();
    expect(files.map(file => fs.readFileSync(path.join(directory, file)))).toEqual(before);
  });
});
