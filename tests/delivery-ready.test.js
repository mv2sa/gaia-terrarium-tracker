'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { selectProfile, describeProfile } = require('../scripts/local-ci/delivery-ready-profile');
const { executeDeliveryReady } = require('../scripts/local-ci/delivery-ready-profile');
const { runLanes } = require('../scripts/local-ci/lane-runner');
const { runDeliveryReady: runReady } = require('../scripts/local-ci/delivery-ready');
const { DIAGNOSTIC_MODE_FILES, DIAGNOSTIC_MODE_CRITICAL_POSITIVE } = require('../scripts/local-ci/native-qualification-profile');
const { safeTestReport, diagnosticReproduction, SELECTED_NODE_INVENTORY_MODE } = require('../scripts/local-ci/diagnostic-report');

// These tests isolate diagnostic coordination. Native prerequisite refusal and
// public worker composition are exercised by delivery-public-readiness.test.js.
function runDeliveryReady(options) {
  return runReady({ ...options, validateHookReadinessImpl: () => ({ verified: true }),
    resolveGithubCliImpl: () => ({ verify: () => {} }), resourceObservers: options.resourceObservers || {
      capacity: () => ({ disk: { freeBytes: 16 * 1024 ** 3 }, inodes: { freeInodes: 100000 } }),
      storage: () => ({ status: 'available', performanceClass: 'solid-state' }),
      quota: () => ({ visibility: 'mount-options', status: 'within-limit' }),
      admission: () => ({ status: 'clear' }), processObserver: () => ({ status: 'clear' })
    }, acquireLease: options.acquireLease || (() => jest.fn()) });
}

const pinned = { fingerprint: 'a'.repeat(64), candidateTree: 'b'.repeat(40), comparisonBase: 'c'.repeat(40) };

const changed = (...files) => files.map(file => `M\0${file}\0`).join('');

function nodeReport(files) {
  return safeTestReport({ parsed: { testCases: files.map(file => ({ testId: `${file}::fixture`, status: 'passed',
    inventoryValid: true, inventoryId: require('crypto').createHash('sha256').update(file).digest('hex') })) },
    files, outcome: 'passed', exitCode: 0, signal: null,
    repro: diagnosticReproduction(files, undefined, SELECTED_NODE_INVENTORY_MODE),
    diagnosticMode: SELECTED_NODE_INVENTORY_MODE, inventoryMode: SELECTED_NODE_INVENTORY_MODE,
    sourceIdentity: 'd'.repeat(64), sourceStable: true, execution: { coverageProvider: 'babel', maxWorkers: 4, observedWorkers: null,
      seed: 42, eligibleSources: 1, coverageEntries: 1, inventorySha256: 'e'.repeat(64) } });
}

describe('delivery-ready bounded profile selection', () => {
  test.each(['scripts/delivery/cli.js', 'public/index.css', 'vision/profile.py'])('places selected diagnostics after the complete cheap barrier for %s', file => {
    const profile = selectProfile({ cwd: '/repo', candidate: pinned, gitImpl: () => changed(file) });
    const commands = profile.trustedCommands;
    const nodeIndex = commands.findIndex(command => command.id === 'delivery-ready-node');
    expect(nodeIndex).toBeGreaterThan(0);
    expect(commands.slice(0, nodeIndex).every(command => ['structure', 'lint'].includes(command.stage))).toBe(true);
    expect(commands.slice(nodeIndex + 1).some(command => ['structure', 'lint'].includes(command.stage))).toBe(false);
  });
  test('UI profile selects full cheap barrier, delivery node diagnostic, frontend build/bundle/tests, all canonical browsers and visuals', () => {
    const profile = selectProfile({ cwd: '/repo', candidate: pinned,
      gitImpl: (_cwd, args) => { expect(args.slice(0, 3)).toEqual(['diff', '--name-status', '-z']);
        return changed('public/index.css', 'tests/visual/style-guide.spec.js'); } });
    expect(profile.profile).toBe('ui');
    expect(profile.impactAssessed).toBe(true);
    expect(profile.stages).toEqual(['structure', 'lint', 'node', 'frontend', 'browser', 'visual']);
    expect(profile.selectedCommandIds).toEqual(expect.arrayContaining([
      'check-design', 'check-complexity', 'lint-js', 'delivery-ready-node', 'build-frontend', 'check-bundle', 'test-coverage-frontend',
      'test-smoke', 'test-arcadia-browser', 'test-evergreen-browser', 'test-evergreen-owner-browser',
      'test-visual', 'test-arcadia-visual', 'test-evergreen-visual', 'test-settings-visual'
    ]));
    expect(profile.selectedTestFiles).toContain('tests/delivery-change-impact.test.js');
    expect(profile.fullGateRequired).toBe(true);
    expect(profile.readyAdvisory).toBe(true);
  });

  test('registered native cohort uses only the exact existing four-file native profile and remains non-authorizing', () => {
    const profile = selectProfile({ cwd: '/repo', candidate: pinned, cohort: 'native', gitImpl: () => changed('tests/other.test.js') });
    expect(profile.cohort).toBe('native');
    expect(profile.selectedTestFiles).toEqual(require('../scripts/local-ci/native-qualification-profile').DIAGNOSTIC_MODE_FILES['diagnostic-native-cohort-v1']);
    const node = profile.trustedCommands.find(command => command.id === 'delivery-ready-node');
    expect(node.run.args[1]).toContain(`nativeMode:"diagnostic-native-cohort-v1"`);
    expect(profile.fullGateRequired).toBe(true);
    expect(profile.trustedCommands.some(command => command.id === 'test')).toBe(false);
  });

  test('browser cohort selects the bounded browser command and all existing canonical visual contracts', () => {
    const profile = selectProfile({ cwd: '/repo', candidate: pinned, cohort: 'browser', gitImpl: () => changed('tests/smoke/login.spec.js') });
    expect(profile.cohort).toBe('browser');
    expect(profile.selectedCommandIds).toEqual(expect.arrayContaining([
      'delivery-ready-browser',
      'test-visual', 'test-arcadia-visual', 'test-evergreen-visual', 'test-settings-visual'
    ]));
    expect(profile.trustedCommands.filter(command => command.stage === 'visual').map(command => command.id)).toEqual([
      'test-visual', 'test-arcadia-visual', 'test-evergreen-visual', 'test-settings-visual'
    ]);
    expect(profile.selectedCommandIds).not.toContain('test-smoke');
    expect(profile.selectedTestFiles).toEqual([...require('../scripts/local-ci/delivery-preflight-profile').PREFLIGHT_TEST_FILES].sort());
  });

  test('the known static pin catalog is tooling, without treating arbitrary pilot implementation as assessed', () => {
    const catalog = selectProfile({ cwd: '/repo', candidate: pinned,
      gitImpl: () => changed('tools/blue-whale/bw-c20-durable-admission/pilot-writer-dispositions-data.js') });
    expect(catalog).toMatchObject({ profile: 'delivery', impactAssessed: true, fullGateRequired: true });
    const engine = selectProfile({ cwd: '/repo', candidate: pinned,
      gitImpl: () => changed('tools/blue-whale/bw-c20-durable-admission/pilot-ledger.js') });
    expect(engine.impactAssessed).toBe(false);
    const reporter = selectProfile({ cwd: '/repo', candidate: pinned, gitImpl: () => changed('tests/visual-comparison-reporter.js') });
    expect(reporter).toMatchObject({ profile: 'delivery', impactAssessed: true, fullGateRequired: true });
  });

  test('explicit cohorts keep their declared selection and disclose unrelated omitted stages', () => {
    const native = selectProfile({ cwd: '/repo', candidate: pinned, cohort: 'native',
      gitImpl: () => changed('public/index.css', 'vision/profile.py') });
    expect(native.stages).toEqual(['structure', 'lint', 'node']);
    expect(native.omittedStages).toEqual(['frontend', 'python', 'browser', 'visual']);
    const browser = selectProfile({ cwd: '/repo', candidate: pinned, cohort: 'browser', gitImpl: () => changed('vision/profile.py') });
    expect(browser.omittedStages).toContain('python');
    expect(browser.fullGateRequired).toBe(true);
  });

  test('profile selection is closed for Python/docs and marks unmapped production impact unassessed', () => {
    const run = file => selectProfile({ cwd: '/repo', candidate: pinned, gitImpl: () => changed(file) });
    const python = run('vision/profile.py');
    expect(python.profile).toBe('python');
    expect(python.stages).toContain('python');
    expect(python.selectedCommandIds).toEqual(expect.arrayContaining(['vision-import-check', 'test-coverage-python', 'test-vision-pytest']));

    const docs = run('docs/agent/validation-evidence.md');
    expect(docs.profile).toBe('docs');
    expect(docs.stages).toEqual(['structure', 'lint', 'node']);

    const unknown = run('lib/new-domain.js');
    expect(unknown.profile).toBe('mixed');
    expect(unknown.impactAssessed).toBe(false);
    expect(unknown.readyAdvisory).toBe(false);
    expect(unknown.fullGateRequired).toBe(true);
  });

  test('readiness adapter calls same diagnostic coordinator with pinned candidate profile and never publishes receipt', async () => {
    const events = [];
    const unlock = jest.fn(() => events.push('unlock'));
    unlock.registerConsumer = jest.fn(() => () => events.push('consumer-released'));
    const capture = jest.fn(() => pinned);
    const snapshot = jest.fn(() => ({ cwd: '/tmp/snapshot', verify: jest.fn(), cleanup: jest.fn(() => events.push('cleanup')) }));
    const run = jest.fn(async options => {
      expect(options.mode).toBe('delivery-ready');
      expect(typeof options.registerConsumer).toBe('function');
      options.registerConsumer({ pid: process.pid })();
       const profile = selectProfile({ cwd: '/repo', candidate: pinned, gitImpl: () => changed('tests/delivery-cli.test.js') });
      options.profile = profile;
      return {
        commands: profile.expectedCommands,
        results: profile.trustedCommands.map(command => ({ id: command.id, status: 'pass', exitCode: 0, signal: null, durationMs: 1 })),
        profile: describeProfile(profile, true), diagnosticReport: nodeReport(profile.selectedTestFiles)
      };
    });
    const result = await runDeliveryReady({ cwd: process.cwd(), env: {}, capture, snapshot, run,
       gitImpl: () => changed('tests/delivery-cli.test.js'),
      receiptStoreImpl: () => ({ lock: options => { expect(options).toEqual({ reclaim: false }); return unlock; } }),
      evidenceFactory: () => ({ publish: jest.fn() })
    });

    expect(capture).toHaveBeenCalledTimes(2);
    expect(snapshot).toHaveBeenCalledTimes(1);
    expect(run).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ success: true, mode: 'ready', fullRun: false, authority: false,
      receiptPublished: false, fullGateRequired: true,
      profile: { name: 'delivery', impactAssessed: true, ready: false, selectedChecksPassed: true } });
    expect(result.profile.selectedCommandIds).toContain('delivery-ready-node');
    expect(events).toContain('cleanup');
    expect(events.at(-1)).toBe('unlock');
    expect(result).not.toHaveProperty('commands');
  });

  test('native cohort passes the current fixed profile and exact critical positive through delivery ready without authority', async () => {
    const nativeMode = 'diagnostic-native-cohort-v1';
    const files = DIAGNOSTIC_MODE_FILES[nativeMode];
    const positive = DIAGNOSTIC_MODE_CRITICAL_POSITIVE[nativeMode];
    const parsed = { testCases: files.map(file => ({ testId: file === positive.file
      ? `${file}::${positive.fullName}` : `${file}::fixture case`, status: 'passed' })) };
    const diagnosticReport = safeTestReport({ parsed, files, outcome: 'passed', exitCode: 0, signal: null,
      repro: diagnosticReproduction(files, nativeMode), sourceIdentity: 'd'.repeat(64), sourceStable: true,
      nativeMode, criticalPositiveStatus: 'passed', execution: { coverageProvider: 'babel', maxWorkers: 4, observedWorkers: null,
        seed: 42, eligibleSources: 1, coverageEntries: 1, inventorySha256: 'e'.repeat(64) } });
    const profile = selectProfile({ cwd: '/repo', candidate: pinned, cohort: 'native', gitImpl: () => changed('tests/unused.test.js') });
    const unlock = jest.fn(); unlock.registerConsumer = jest.fn(() => jest.fn());
    const result = await runDeliveryReady({ cwd: process.cwd(), env: {}, cohort: 'native', capture: () => pinned,
      snapshot: () => ({ cwd: '/tmp/snapshot', verify: jest.fn(), cleanup: jest.fn() }),
       gitImpl: () => changed('tests/unused.test.js'),
      receiptStoreImpl: () => ({ lock: () => unlock }), evidenceFactory: () => ({ publish: jest.fn() }),
      run: async ({ registerConsumer }) => {
        registerConsumer({ pid: process.pid })();
        return { commands: profile.expectedCommands,
          results: profile.trustedCommands.map(command => ({ id: command.id, status: 'pass', exitCode: 0, signal: null, durationMs: 1 })),
          profile: describeProfile(profile, true), diagnosticReport };
      }
    });
    expect(result).toMatchObject({ success: true, mode: 'ready', fullRun: false, receiptPublished: false, authority: false,
      profile: { cohort: 'native', selectedChecksPassed: true, fullGateRequired: true, ready: false },
      diagnosticReport: { outcome: 'passed', native: { mode: nativeMode, criticalPositive: { status: 'passed' } } } });
    expect(result.profile.selectedTestFiles).toEqual(files);
    expect(result).not.toHaveProperty('commands');
    expect(result.failureSummary).not.toHaveProperty('diagnostic');
    expect(result.diagnosticReport).toEqual(diagnosticReport);
  });

  test('native cohort early barrier without a report preserves structured results and fails closed', async () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'ready-native-early-barrier-'));
    fs.chmodSync(cwd, 0o700);
    const scratch = path.join(cwd, '.local-ci-tmp');
    fs.mkdirSync(scratch, { mode: 0o700 });
    const bindingPath = path.join(scratch, 'delivery-ready-binding.json');
    fs.writeFileSync(bindingPath, JSON.stringify({ version: 1, root: cwd, origin: '/trusted-origin',
      candidateTree: pinned.candidateTree, comparisonBase: pinned.comparisonBase, cohort: 'native' }), { mode: 0o600 });
    const commandIds = [];
    try {
      const result = await executeDeliveryReady({ cwd, baseEnv: { PATH: '/usr/bin:/bin', HOME: path.join(cwd, 'home') },
        bindingPath, gitImpl: () => changed('tests/unused.test.js'),
        runLanesImpl: options => runLanes({ ...options, runCommandImpl: async command => {
          const fail = commandIds.length === 0;
          commandIds.push(command.id);
          return { id: command.id, status: fail ? 'fail' : 'pass', exitCode: fail ? 1 : 0,
            signal: null, durationMs: 1 };
        } }) });

      expect(commandIds.length).toBeGreaterThan(0);
      expect(commandIds).not.toContain('delivery-ready-node');
      expect(result.profile).toMatchObject({ cohort: 'native', selectedChecksPassed: false, fullGateRequired: true,
        ready: false });
      expect(result.profile.selectedCommandIds).toContain('delivery-ready-node');
      expect(result.results.map(item => item.id)).toEqual(commandIds);
      expect(result.results[0]).toMatchObject({ status: 'fail', exitCode: 1, durationMs: 1 });
      expect(result.results.every(item => Number.isFinite(item.durationMs) && item.durationMs >= 0)).toBe(true);
      expect(result).not.toHaveProperty('diagnosticReport');
      expect(result).toMatchObject({ fullRun: false, receiptPublished: false, authority: false });
    } finally { fs.rmSync(cwd, { recursive: true, force: true }); }
  });

  test.each(['fake-id', 'missing', 'reordered'])('refuses %s selected-command result evidence', async mutation => {
    const unlock = jest.fn();
    unlock.registerConsumer = jest.fn(() => jest.fn());
    const result = await runDeliveryReady({ cwd: process.cwd(), env: {}, capture: () => pinned,
      snapshot: () => ({ cwd: '/tmp/snapshot', verify: jest.fn(), cleanup: jest.fn() }),
       gitImpl: () => changed('tests/delivery-cli.test.js'),
      receiptStoreImpl: () => ({ lock: () => unlock }),
      evidenceFactory: () => ({ publish: jest.fn() }),
      run: async ({ profile, registerConsumer }) => {
        // Pair each synthetic child registration with its positive termination signal.
        // The helper is an injected test seam, not a bypass around production ownership.
        registerConsumer({ pid: process.pid })();
        const results = profile.trustedCommands.map(command => ({ id: command.id, status: 'pass', exitCode: 0, signal: null, durationMs: 1 }));
        if (mutation === 'fake-id') results[0] = { ...results[0], id: 'untrusted-command-id' };
        if (mutation === 'missing') results.pop();
        if (mutation === 'reordered') results.reverse();
        return { commands: profile.expectedCommands, results, profile: describeProfile(profile, true) };
      }
    });
    expect(result.success).toBe(false);
    expect(result.fullRun).toBe(false);
    expect(result.receiptPublished).toBe(false);
    expect(result.authority).toBe(false);
    expect(result.fullGateRequired).toBe(true);
  });

  test('real profile lane selection preserves barrier, concurrent heavy workers, and sequential browser/visual stages', async () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'ready-lanes-'));
    fs.chmodSync(cwd, 0o700);
    const scratch = path.join(cwd, '.local-ci-tmp');
    fs.mkdirSync(scratch, { mode: 0o700 });
    fs.writeFileSync(path.join(scratch, 'delivery-ready-binding.json'), JSON.stringify({ version: 1, root: cwd,
      origin: '/trusted-origin', candidateTree: pinned.candidateTree, comparisonBase: pinned.comparisonBase }), { mode: 0o600 });
    let activeWorkers = 0, maxWorkers = 0, starts = 0, releaseWorkers;
    const workerBarrier = new Promise(resolve => { releaseWorkers = resolve; });
    const stageOrder = [];
    try {
      const result = await executeDeliveryReady({ cwd, baseEnv: { PATH: '/usr/bin:/bin', HOME: path.join(cwd, 'home') },
        bindingPath: path.join(scratch, 'delivery-ready-binding.json'),
        gitImpl: () => changed('public/index.css', 'vision/profile.py'),
        runLanesImpl: options => runLanes({ ...options, runCommandImpl: async command => {
          const stage = command.stage;
          stageOrder.push(stage);
          if (['node', 'frontend', 'python'].includes(stage)) {
            activeWorkers++;
            maxWorkers = Math.max(maxWorkers, activeWorkers);
            if (++starts === 3) releaseWorkers();
            await workerBarrier;
            activeWorkers--;
          }
          if (command.id === 'delivery-ready-node') {
             const profile = selectProfile({ cwd, candidate: pinned, gitImpl: () => changed('public/index.css', 'vision/profile.py') });
            fs.writeFileSync(path.join(scratch, 'delivery-diagnostic-report.json'), JSON.stringify(nodeReport(profile.selectedTestFiles)), { mode: 0o600 });
          }
          return { id: command.id, status: 'pass', exitCode: 0, signal: null, durationMs: 1 };
        } })
      });

      expect(result.profile).toMatchObject({ name: 'mixed', impactAssessed: true, ready: false,
        selectedChecksPassed: true, fullGateRequired: true });
      expect(result.fullRun).toBe(false);
      expect(result.authority).toBe(false);
      expect(result.receiptPublished).toBe(false);
      expect(result.profile.selectedCommandIds).toEqual(expect.arrayContaining([
        'build-frontend', 'check-bundle', 'test-coverage-frontend', 'vision-import-check',
        'test-coverage-python', 'test-vision-pytest', 'test-smoke', 'test-visual'
      ]));
      expect(maxWorkers).toBeGreaterThanOrEqual(3);
      expect(stageOrder.slice(0, 27).every(stage => ['structure', 'lint'].includes(stage))).toBe(true);
      const browserStart = stageOrder.findIndex(stage => stage === 'browser');
      const visualStart = stageOrder.findIndex(stage => stage === 'visual');
      expect(browserStart).toBeGreaterThan(-1);
      expect(visualStart).toBeGreaterThan(browserStart);
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });
});
