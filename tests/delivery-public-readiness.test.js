'use strict';

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');
const { runDelivery } = require('../scripts/delivery/cli');
const { safeResult } = require('../scripts/delivery/cli-results');
const { installWorker } = require('../scripts/delivery/cli-worker');
const { runDeliveryReady } = require('../scripts/local-ci/delivery-ready');
const { selectProfile, describeProfile, buildBrowserCohortReport } = require('../scripts/local-ci/delivery-ready-profile');
const { createFailureSummary } = require('../scripts/local-ci/failure-summary');
const { safeTestReport, diagnosticReproduction, SELECTED_NODE_INVENTORY_MODE } = require('../scripts/local-ci/diagnostic-report');
const { BROWSER_NODE_DIAGNOSTIC_MODE } = require('../scripts/local-ci/native-qualification-profile');
const { PROFILE_COMMAND, PREFLIGHT_TEST_FILES } = require('../scripts/local-ci/delivery-preflight-profile');
const { parseDeliveryArgs, prepareInputs } = require('../scripts/delivery/cli-args');

const candidate = { fingerprint: 'a'.repeat(64), candidateTree: 'b'.repeat(40), comparisonBase: 'c'.repeat(40) };
const flags = { fullRun: false, receiptPublished: false, authority: false, fullGateRequired: true, selectedCoverageOnly: true };

function readyReport() {
  const selected = selectProfile({ cwd: '/fixture', candidate, gitImpl: () => 'M\0scripts/delivery/cli.js\0' });
  const files = selected.selectedTestFiles;
  const diagnosticReport = safeTestReport({ parsed: { testCases: files.map((file, index) => ({
    testId: `${file}::fixture`, status: 'passed', inventoryValid: true,
    inventoryId: crypto.createHash('sha256').update(String(index)).digest('hex')
  })) }, files, outcome: 'passed', exitCode: 0, signal: null,
    repro: diagnosticReproduction(files, undefined, SELECTED_NODE_INVENTORY_MODE),
    diagnosticMode: SELECTED_NODE_INVENTORY_MODE, inventoryMode: SELECTED_NODE_INVENTORY_MODE,
    sourceIdentity: 'c'.repeat(64), sourceStable: true,
    execution: { coverageProvider: 'babel', maxWorkers: 4, observedWorkers: null, seed: 42,
      eligibleSources: 1, coverageEntries: 1, inventorySha256: 'd'.repeat(64) } });
  return { ok: true, success: true, ...flags, mode: 'ready', candidateTree: candidate.candidateTree, diagnosticReport, timings: [], profile: {
    name: selected.profile, categories: selected.categories, impactAssessed: selected.impactAssessed,
    selectedTestFiles: selected.selectedTestFiles, selectedCommandIds: selected.selectedCommandIds,
    omittedStages: selected.omittedStages, fullGateRequired: true, ready: false, selectedChecksPassed: true
  } };
}

describe('public readiness and diagnostic result composition', () => {
  let root;
  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'public-readiness-')));
    fs.chmodSync(root, 0o700);
  });
  afterEach(() => fs.rmSync(root, { recursive: true }));

  test('the CLI dispatches only the fixed diagnostic action and exposes selected and omitted work', async () => {
    const ready = jest.fn(async () => readyReport());
    const result = await runDelivery(['delivery', 'ready', '--cwd', root], { ready });
    expect(ready).toHaveBeenCalledTimes(1);
    expect(ready.mock.calls[0][0]).toMatchObject({ cwd: root });
    expect(result.exitCode).toBe(0);
    expect(result.result).toMatchObject({ ok: true, success: true, mode: 'ready', ready: false, ...flags,
      profile: { name: 'delivery', impactAssessed: true, selectedChecksPassed: true, ready: false, fullGateRequired: true } });
    expect(result.result.profile.selectedTestFiles).toEqual(expect.arrayContaining(PREFLIGHT_TEST_FILES));
    expect(result.result.profile.omittedStages).toContain('visual');
    expect(fs.readdirSync(root)).toEqual([]);
  });

  test('delivery-ready cohort selector is narrowly typed and forwarded as a registered option', () => {
    for (const cohort of ['native', 'browser']) {
      const parsed = prepareInputs(parseDeliveryArgs(['delivery', 'ready', '--cwd', root, '--cohort', cohort]));
      expect(parsed).toMatchObject({ action: 'delivery ready', options: { cwd: root, cohort } });
    }
    expect(() => parseDeliveryArgs(['delivery', 'ready', '--cwd', root, '--cohort', 'custom'])).toThrow();
    expect(() => parseDeliveryArgs(['preflight', '--cwd', root, '--cohort', 'native'])).toThrow();
  });

  test.each(['--command', '--skip-hooks', '--receipt'])('rejects unauthorized readiness option %s before dispatch', async flag => {
    const ready = jest.fn();
    expect((await runDelivery(['delivery', 'ready', '--cwd', root, flag, 'PRIVATE_SENTINEL'], { ready })).exitCode).toBe(2);
    expect(ready).not.toHaveBeenCalled();
  });

  test('disabled native hooks refuse before GH discovery, qualification, snapshot creation or repair', async () => {
    const discover = jest.fn(), coordinate = jest.fn();
    const report = await runDeliveryReady({ cwd: root, env: { HUSKY: '0' }, resolveGithubCliImpl: discover,
      runCandidateDiagnosticImpl: coordinate });
    expect(report).toMatchObject({ success: false, error: 'HOOK_DISABLED', mode: 'ready', ...flags });
    expect(discover).not.toHaveBeenCalled();
    expect(coordinate).not.toHaveBeenCalled();
    expect(fs.readdirSync(root)).toEqual([]);
  });

  test('untrusted GH discovery refuses before expensive coordination and omits raw errors', async () => {
    const coordinate = jest.fn();
    const report = await runDeliveryReady({ cwd: root, validateHookReadinessImpl: () => ({ verified: true }),
      resolveGithubCliImpl: () => { throw Object.assign(new Error('PRIVATE_GH_SENTINEL'), { code: 'TOOL_UNTRUSTED' }); },
      runCandidateDiagnosticImpl: coordinate });
    expect(report).toMatchObject({ success: false, error: 'PREREQUISITE_GH_CLI_UNTRUSTED', ...flags });
    expect(JSON.stringify(report)).not.toContain('PRIVATE_GH_SENTINEL');
    expect(coordinate).not.toHaveBeenCalled();
  });

  test('unknown impact or malformed profile can never project a successful ready result', () => {
    for (const change of [{ impactAssessed: false }, { selectedChecksPassed: false }, { ready: true },
      { selectedCommandIds: ['PRIVATE_COMMAND_SENTINEL'] }]) {
      const report = readyReport();
      Object.assign(report.profile, change);
      const result = safeResult(report, 'delivery ready');
      expect(result).toMatchObject({ ok: false, ready: false, ...flags });
      expect(JSON.stringify(result)).not.toContain('PRIVATE_COMMAND_SENTINEL');
    }
  });

  test.each(['missing-report', 'missing-policy', 'wrong-workers', 'missing-map-entry', 'incomplete-inventory'])
  ('default readiness refuses %s rather than trusting a success flag', mutation => {
    const report = readyReport();
    if (mutation === 'missing-report') delete report.diagnosticReport;
    if (mutation === 'missing-policy') delete report.diagnosticReport.execution;
    if (mutation === 'wrong-workers') report.diagnosticReport.execution.maxWorkers = 1;
    if (mutation === 'missing-map-entry') report.diagnosticReport.execution.coverageEntries = 0;
    if (mutation === 'incomplete-inventory') report.diagnosticReport.caseInventory.complete = false;
    expect(safeResult(report, 'delivery ready')).toMatchObject({ ok: false, success: false, authority: false, fullRun: false });
  });

  test('browser report source is bound to the coordinator and failure summary, never to itself', () => {
    const profile = selectProfile({ cwd: root, candidate, cohort: 'browser', gitImpl: () => 'M\0public/index.css\0' });
    const summary = createFailureSummary({ runId: 'bound-browser-proof', candidate,
      commands: profile.selectedCommandIds, trustedCommands: profile.trustedCommands, results: [], outcome: 'not-started' });
    const baseline = readyReport();
    const files = profile.selectedTestFiles;
    const diagnosticReport = safeTestReport({ parsed: { testCases: files.map((file, index) => ({
      testId: `${file}::fixture-${index}`, status: 'passed', inventoryValid: true,
      inventoryId: crypto.createHash('sha256').update(String(index)).digest('hex')
    })) }, files, outcome: 'passed', exitCode: 0, signal: null,
    repro: diagnosticReproduction(files, BROWSER_NODE_DIAGNOSTIC_MODE), sourceIdentity: 'c'.repeat(64), sourceStable: true,
    diagnosticMode: BROWSER_NODE_DIAGNOSTIC_MODE, inventoryMode: BROWSER_NODE_DIAGNOSTIC_MODE,
    execution: baseline.diagnosticReport.execution });
    const report = { ...baseline, ok: false, success: false, diagnosticReport,
      profile: describeProfile(profile, false), failureSummary: summary,
      cohortReport: buildBrowserCohortReport({ cwd: root, profile, candidateTree: candidate.candidateTree }) };
    expect(safeResult(report, 'delivery ready').cohortReport.candidateTree).toBe(candidate.candidateTree);
    for (const tree of ['PRIVATE_INVALID_TREE', 'f'.repeat(40)]) {
      const poisoned = { ...report, cohortReport: { ...report.cohortReport, candidateTree: tree } };
      const projected = safeResult(poisoned, 'delivery ready');
      expect(projected).toMatchObject({ ok: false, code: 'DELIVERY_OPERATION_REFUSED' });
      expect(projected).not.toHaveProperty('cohortReport');
      expect(JSON.stringify(projected)).not.toContain('PRIVATE_INVALID_TREE');
    }
    expect(safeResult({ ...report, candidateTree: 'f'.repeat(40) }, 'delivery ready')).toMatchObject({ code: 'DELIVERY_OPERATION_REFUSED' });
  });

  test('the supervised worker preserves a real diagnostic-shaped result without authority', async () => {
    const channel = new EventEmitter(); channel.connected = true;
    channel.send = jest.fn((value, callback) => callback?.());
    const closed = new Promise(resolve => { channel.disconnect = () => { channel.connected = false; resolve(); }; });
    const report = readyReport();
    const run = jest.fn(async () => report);
    installWorker(channel, { runDeliveryReady: run,
      connectSupervision: async (_control, { signal }) => ({ signal, run: action => action(), close: jest.fn() }) });
    channel.emit('message', { version: 1, requestId: 'd'.repeat(32), type: 'start', action: 'ready', method: null,
      options: { cwd: root }, control: {} });
    await closed;
    expect(run).toHaveBeenCalledWith({ cwd: root, signal: expect.any(AbortSignal) });
    const value = channel.send.mock.calls.find(([message]) => message.type === 'result')[0].value;
    expect(safeResult(value, 'delivery ready')).toMatchObject({ ok: true, ready: false, ...flags });
    expect(channel.exitCode).toBe(0);
  });

  test('worker forwards only the registered delivery-ready cohort selector', async () => {
    const channel = new EventEmitter(); channel.connected = true;
    channel.send = jest.fn((value, callback) => callback?.());
    const closed = new Promise(resolve => { channel.disconnect = () => { channel.connected = false; resolve(); }; });
    const report = { ok: false, success: false, fullRun: false, receiptPublished: false, authority: false,
      fullGateRequired: true, mode: 'ready', selectedCoverageOnly: true, error: 'DIAGNOSTIC_CHECKS_FAILED', timings: [] };
    const run = jest.fn(async options => { expect(options.cohort).toBe('native'); return report; });
    installWorker(channel, { runDeliveryReady: run,
      connectSupervision: async (_control, { signal }) => ({ signal, run: action => action(), close: jest.fn() }) });
    channel.emit('message', { version: 1, requestId: 'e'.repeat(32), type: 'start', action: 'ready', method: null,
      options: { cwd: root, cohort: 'native' }, control: {} });
    await closed;
    expect(run).toHaveBeenCalledWith({ cwd: root, cohort: 'native', signal: expect.any(AbortSignal) });
    expect(channel.exitCode).toBe(1);
  });

  test('preflight exposes bounded failed commands, durable evidence identity and cleanup uncertainty', () => {
    const summary = createFailureSummary({ runId: 'diagnostic-public-proof', candidate,
      commands: [PROFILE_COMMAND.id], trustedCommands: [PROFILE_COMMAND],
      results: [{ id: PROFILE_COMMAND.id, status: 'fail', exitCode: 1, signal: null, durationMs: 1.25 }],
      cleanupUnknown: true, outcome: 'retention-unknown' });
    const result = safeResult({ ok: false, success: false, ...flags, mode: 'preflight', error: 'DIAGNOSTIC_CHECKS_FAILED',
      timings: [], failureSummary: summary, evidenceId: 'e'.repeat(64), cleanupUnknown: true, stderr: 'PRIVATE_SENTINEL' }, 'preflight');
    expect(result).toMatchObject({ ok: false, ...flags, mode: 'preflight', evidenceId: 'e'.repeat(64), cleanupUnknown: true,
      failureSummary: { failedCount: 1, cleanupCertain: false, failed: [{ id: PROFILE_COMMAND.id, durationMs: 1.25 }] } });
    expect(JSON.stringify(result)).not.toContain('PRIVATE_SENTINEL');
  });
});
