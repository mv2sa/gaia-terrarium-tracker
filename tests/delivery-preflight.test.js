'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { sourceIdentity } = require('../scripts/local-ci/candidate-inputs');
const { runSnapshotProcess } = require('../scripts/local-ci/snapshot-process');
const { runDeliveryPreflight } = require('../scripts/local-ci/delivery-preflight');
const { PREFLIGHT_TEST_FILES, PREFLIGHT_COMMANDS, PROFILE_COMMAND, executeDeliveryPreflight,
  SELECTED_NODE_INVENTORY_MODE } = require('../scripts/local-ci/delivery-preflight-profile');
const { safeTestReport, diagnosticReproduction } = require('../scripts/local-ci/diagnostic-report');

let root;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'delivery-preflight-'));
  fs.chmodSync(root, 0o700);
  execFileSync('/usr/bin/git', ['init', '-q'], { cwd: root });
  fs.chmodSync(path.join(root, '.git'), 0o700);
});
afterEach(() => { fs.rmSync(root, { recursive: true, force: true }); });

function fixture() {
  const events = [];
  const candidate = { fingerprint: 'a'.repeat(64), candidateTree: 'b'.repeat(40), comparisonBase: 'c'.repeat(40) };
  const capture = jest.fn(() => { events.push('capture'); return candidate; });
  const disposable = { cwd: root, verify: jest.fn(() => events.push('verify')), cleanup: jest.fn(() => events.push('cleanup')) };
  const snapshot = jest.fn(() => { events.push('snapshot'); return disposable; });
  const unlock = jest.fn(() => events.push('unlock'));
  unlock.registerConsumer = jest.fn(() => () => events.push('consumer-released'));
  const receiptStoreImpl = jest.fn(() => ({ lock: options => { expect(options).toEqual({ reclaim: false }); events.push('lock'); return unlock; } }));
  const resourceObservers = {
    capacity: () => ({ disk: { freeBytes: 8 * 1024 ** 3 }, inodes: { freeInodes: 100000 } }),
    storage: () => ({ status: 'available', performanceClass: 'solid-state' }),
    quota: () => ({ visibility: 'mount-options', status: 'within-limit' }),
    admission: () => ({ status: 'clear' }),
    processObserver: () => ({ status: 'clear' })
  };
  const acquireLease = jest.fn(() => { events.push('heavy-lease'); return () => events.push('heavy-release'); });
  const run = jest.fn(async ({ registerConsumer }) => {
    events.push('run');
    registerConsumer({ pid: 123 })();
    return { commands: [...PREFLIGHT_COMMANDS], results: [{ id: PROFILE_COMMAND.id, status: 'pass', exitCode: 0, signal: null, durationMs: 1 }],
      diagnosticReport: safeTestReport({ parsed: { testCases: PREFLIGHT_TEST_FILES.map(file => ({
        testId: `${file}::fixture`, status: 'passed', inventoryValid: true,
        inventoryId: require('crypto').createHash('sha256').update(file).digest('hex')
      })) }, files: PREFLIGHT_TEST_FILES, outcome: 'passed', exitCode: 0, signal: null,
      repro: diagnosticReproduction(PREFLIGHT_TEST_FILES, undefined, SELECTED_NODE_INVENTORY_MODE),
      diagnosticMode: SELECTED_NODE_INVENTORY_MODE, inventoryMode: SELECTED_NODE_INVENTORY_MODE,
      sourceIdentity: 'a'.repeat(64), sourceStable: true,
      execution: { coverageProvider: 'babel', maxWorkers: 4, observedWorkers: null, seed: 42,
        eligibleSources: 1, coverageEntries: 1, inventorySha256: 'b'.repeat(64) } }) };
  });
  return { cwd: root, capture, snapshot, run, events, disposable, receiptStoreImpl, resourceObservers, acquireLease };
}

test.each(['success', 'failure', 'cancel', 'drift', 'reject', 'cleanup'])('coordinator preserves existing receipt, coverage and lock bytes on %s', async kind => {
  for (const name of ['receipt.json', 'coverage', '.node-coverage.lock']) fs.mkdirSync(path.join(root, name));
  const files = ['receipt.json/value', 'coverage/node-policy.json', '.node-coverage.lock/owner.json'];
  for (const file of files) fs.writeFileSync(path.join(root, file), Buffer.from([0, 7, 255, 10]));
  const before = files.map(file => fs.readFileSync(path.join(root, file)));
  const options = fixture();
  const controller = new AbortController();
  options.signal = controller.signal;
  if (kind === 'failure') options.run.mockImplementation(async ({ registerConsumer }) => {
    registerConsumer({ pid: 123 })(); return { commands: [], results: [] };
  });
  if (kind === 'reject') options.run.mockImplementation(async ({ registerConsumer }) => {
    registerConsumer({ pid: 123 })(); throw new Error('/private/secret');
  });
  if (kind === 'cancel') options.run.mockImplementation(async ({ registerConsumer }) => {
    registerConsumer({ pid: 123 })(); controller.abort(); throw new Error('/private/secret');
  });
  if (kind === 'drift') options.capture.mockReturnValueOnce({ fingerprint: 'fixed' }).mockReturnValue({ fingerprint: 'changed' });
  if (kind === 'cleanup') options.disposable.cleanup.mockImplementation(() => { throw new Error('/private/secret'); });
  const forbidden = jest.fn(() => { throw new Error('must not call'); });
  const result = await runDeliveryPreflight({ ...options, ensureFullGate: forbidden, receiptStore: forbidden,
    install: forbidden, publish: forbidden, mutate: forbidden });
  expect(result).toMatchObject({ success: kind === 'success', fullRun: false, receiptPublished: false, authority: false, selectedCoverageOnly: true });
  expect(forbidden).not.toHaveBeenCalled();
  expect(options.run).toHaveBeenCalledWith(expect.objectContaining({ mode: 'delivery-preflight', signal: expect.any(AbortSignal) }));
  expect(options.run.mock.calls[0][0].signal.aborted).toBe(controller.signal.aborted);
  expect(options.disposable.verify).toHaveBeenCalledTimes(2);
  expect(options.capture).toHaveBeenCalledTimes(2);
  expect(options.disposable.cleanup).toHaveBeenCalledTimes(1);
  expect(files.map(file => fs.readFileSync(path.join(root, file)))).toEqual(before);
  expect(JSON.stringify(result)).not.toContain('/private');
  expect(result.timings.every(t => Number.isFinite(t.durationMs) && t.durationMs >= 0)).toBe(true);
});

test('coordinator verifies execution order and refuses pre-cancel without snapshot allocation', async () => {
  const options = fixture();
  expect((await runDeliveryPreflight(options)).success).toBe(true);
  expect(options.events).toEqual(['heavy-lease', 'lock', 'capture', 'snapshot', 'verify', 'run', 'consumer-released', 'verify', 'capture', 'cleanup', 'unlock', 'heavy-release']);
  const cancelled = fixture();
  const controller = new AbortController(); controller.abort();
  expect((await runDeliveryPreflight({ ...cancelled, signal: controller.signal })).error).toBe('PREFLIGHT_CANCELLED');
  expect(cancelled.snapshot).not.toHaveBeenCalled();
});

test.each([
  ['disk', { freeBytes: 512 * 1024 ** 2 - 1, freeInodes: 100 }, 'disk-capacity-insufficient'],
  ['inodes', { freeBytes: 4 * 1024 ** 3, freeInodes: 0 }, 'inode-capacity-insufficient']
])('resource refusal preserves sanitized %s readiness before acquiring any lease or candidate state', async (_label, capacity, category) => {
  const options = fixture();
  options.resourceObservers = { ...options.resourceObservers,
    capacity: () => ({ disk: { freeBytes: capacity.freeBytes }, inodes: { freeInodes: capacity.freeInodes } }) };
  const result = await runDeliveryPreflight(options);
  expect(result).toMatchObject({ success: false, error: 'DIAGNOSTIC_RESOURCE_PREREQUISITE_FAILED',
    resourceReadiness: { status: 'blocked' }, resourceRefusal: { category } });
  expect(options.acquireLease).not.toHaveBeenCalled();
  expect(options.receiptStoreImpl).not.toHaveBeenCalled();
  expect(options.capture).not.toHaveBeenCalled();
  expect(options.snapshot).not.toHaveBeenCalled();
  expect(options.run).not.toHaveBeenCalled();
  expect(result).not.toHaveProperty('evidenceId');
  expect(result).not.toHaveProperty('failureSummary');
  expect(JSON.stringify(result)).not.toContain(root);
});

test('preflight refuses a passing command result when the complete selected-test report is missing', async () => {
  const options = fixture();
  options.run.mockImplementation(async ({ registerConsumer }) => {
    registerConsumer({ pid: 123 })();
    return { commands: [...PREFLIGHT_COMMANDS], results: [{ id: PROFILE_COMMAND.id, status: 'pass', exitCode: 0, signal: null, durationMs: 1 }] };
  });
  const result = await runDeliveryPreflight(options);
  expect(result).toMatchObject({ success: false, error: 'DIAGNOSTIC_REPORT_INVALID', fullRun: false,
    receiptPublished: false, authority: false, fullGateRequired: true });
  expect(options.snapshot).toHaveBeenCalledTimes(1);
  expect(result.failureSummary).toMatchObject({ outcome: 'infrastructure-unknown', cleanupCertain: true });
  expect(result.failureSummary.diagnostic).toBeUndefined();
});

test('preflight transports its native inventory once inside the bounded command summary', async () => {
  const options = fixture();
  const diagnosticReport = safeTestReport({ parsed: { testCases: PREFLIGHT_TEST_FILES.map(file => ({
    testId: `${file}::fixture`, status: 'passed', inventoryValid: true,
    inventoryId: require('crypto').createHash('sha256').update(file).digest('hex')
  })) }, files: PREFLIGHT_TEST_FILES, outcome: 'passed', exitCode: 0, signal: null,
  repro: diagnosticReproduction(PREFLIGHT_TEST_FILES, undefined, SELECTED_NODE_INVENTORY_MODE),
  diagnosticMode: SELECTED_NODE_INVENTORY_MODE, inventoryMode: SELECTED_NODE_INVENTORY_MODE,
  sourceIdentity: 'a'.repeat(64), sourceStable: true,
  execution: { coverageProvider: 'babel', maxWorkers: 4, observedWorkers: null, seed: 42,
    eligibleSources: 1, coverageEntries: 1, inventorySha256: 'b'.repeat(64) } });
  options.run.mockImplementation(async ({ registerConsumer }) => {
    registerConsumer({ pid: 123 })();
    return { commands: [...PREFLIGHT_COMMANDS], results: [{ id: PROFILE_COMMAND.id, status: 'pass', exitCode: 0, signal: null, durationMs: 1 }],
      diagnosticReport };
  });
  const result = await runDeliveryPreflight(options);
  expect(result.success).toBe(true);
  expect(result).not.toHaveProperty('diagnosticReport');
  expect(result.failureSummary.diagnostic).toEqual(diagnosticReport);
  expect(JSON.stringify(result).split(diagnosticReport.testCases[0].testId)).toHaveLength(2);
});

test('snapshot verification failures still recapture and clean up, without returning raw paths', async () => {
  const options = fixture();
  options.disposable.verify.mockImplementation(() => { throw new Error('/private/path'); });
  const result = await runDeliveryPreflight(options);
  expect(result.error).toBe('PREFLIGHT_SNAPSHOT_DRIFT');
  expect(options.run).not.toHaveBeenCalled();
  expect(options.capture).toHaveBeenCalledTimes(2);
  expect(options.disposable.cleanup).toHaveBeenCalledTimes(1);
});

test('fixed nonrecursive profile reuses lane execution and checkout-local scratch env', async () => {
  const runCommandImpl = jest.fn(async command => ({ id: command.id, status: 'pass', exitCode: 0, durationMs: 1 }));
  const controller = new AbortController();
  const result = await executeDeliveryPreflight({ cwd: root, baseEnv: { HOME: path.join(root, 'home'), FIXED: 'yes' }, signal: controller.signal, runCommandImpl });
  expect(result).toMatchObject({ commands: [...PREFLIGHT_COMMANDS], fullRun: false, receiptPublished: false, authority: false });
  const [command, options] = runCommandImpl.mock.calls[0];
  expect(command.run.cmd).toBe('node');
  expect(options).toMatchObject({ cwd: root, signal: controller.signal, inherit: false,
    env: { FIXED: 'yes', TMPDIR: path.join(root, '.local-ci-tmp/tmp/delivery-preflight') } });
  expect(options.out.write('private')).toBe(true);
  expect(PREFLIGHT_TEST_FILES).toHaveLength(23);
  expect(PREFLIGHT_TEST_FILES.some(file => /delivery-preflight|deploy-|engine|release/.test(file))).toBe(false);
});

test('profile propagates rejection, invalid results and cancellation', async () => {
  await expect(executeDeliveryPreflight({ cwd: root, runCommandImpl: async () => { throw new Error('rejected'); } })).rejects.toThrow('rejected');
  await expect(executeDeliveryPreflight({ cwd: root, runCommandImpl: async () => ({}) })).rejects.toThrow('PREFLIGHT_RESULT_INVALID');
  const controller = new AbortController();
  await expect(executeDeliveryPreflight({ cwd: root, signal: controller.signal,
    runCommandImpl: async () => { controller.abort(); return {}; } })).rejects.toThrow('PREFLIGHT_CANCELLED');
});

function tinyExecutingSnapshot({ profile = true, failing = false } = {}) {
  const cwd = path.join(root, 'work/snapshot'), origin = path.join(root, 'origin');
  const directory = path.join(cwd, 'scripts/local-ci');
  fs.mkdirSync(directory, { recursive: true }); fs.mkdirSync(origin);
  fs.copyFileSync(path.resolve(__dirname, '../scripts/local-ci/snapshot-runner.js'), path.join(directory, 'snapshot-runner.js'));
  fs.writeFileSync(path.join(directory, 'command-manifest.js'), `module.exports = {
    STAGE_ORDER: ['node'], ALL_STAGE_COMMANDS: [{id:'tiny-full-gate'}], commandIdentity: c => c.id
  };`);
  const marker = path.join(root, 'profile-started'), pidFile = path.join(root, 'native-child');
  if (profile) fs.writeFileSync(path.join(directory, 'delivery-preflight-profile.js'), `
    const fs = require('fs');
    fs.writeFileSync(${JSON.stringify(marker)}, 'loaded');
    exports.executeDeliveryPreflight = async ({cwd, baseEnv}) => {
      if (cwd !== process.cwd() || !baseEnv.EX02_PYTHON_SNAPSHOT) throw new Error('Missing binding');
      ${failing ? `
      const child = require('child_process').spawn('/bin/sleep', ['300'], {stdio:'ignore'});
      fs.writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));
      throw new Error('Synthetic diagnostic failure');
      ` : `
      require('child_process').execFileSync('/bin/true', [], {env:baseEnv});
      return {commands:['tiny-diagnostic'], results:[{id:'tiny-diagnostic',status:'pass'}],
        fullRun:false, receiptPublished:false, authority:false, selectedCoverageOnly:true};
      `}
    };
  `);
  execFileSync('/usr/bin/git', ['init', '-q'], { cwd });
  execFileSync('/usr/bin/git', ['add', '.'], { cwd });
  const source = sourceIdentity(cwd);
  const bindingPath = path.join(path.dirname(cwd), 'python-source.json');
  fs.writeFileSync(bindingPath, JSON.stringify({ version: 1, root: cwd, origin, tree: source.candidateTree }));
  return { cwd, origin, marker, pidFile, bindingPath, signal: new AbortController().signal,
    candidate: { ...source, execution: { node: process.execPath, browserRoot: root }, environment: { PATH: '/usr/bin:/bin' } } };
}

test('real staged tiny snapshot dispatches delivery-preflight only after source binding and admission', async () => {
  const options = tinyExecutingSnapshot();
  const result = await runSnapshotProcess({ ...options, mode: 'delivery-preflight' });
  expect(result).toEqual({ commands: ['tiny-diagnostic'], results: [{ id: 'tiny-diagnostic', status: 'pass' }],
    fullRun: false, receiptPublished: false, authority: false, selectedCoverageOnly: true });
  expect(fs.readFileSync(options.marker, 'utf8')).toBe('loaded');
});

test('real lightweight inspection needs only runner and manifest, without loading the diagnostic profile', async () => {
  const options = tinyExecutingSnapshot({ profile: false });
  fs.unlinkSync(options.bindingPath);
  expect(await runSnapshotProcess({ ...options, mode: 'inspect' })).toEqual({ commands: ['tiny-full-gate'] });
  expect(fs.existsSync(options.marker)).toBe(false);
});

test('invalid modes and mismatched source bindings refuse before profile loading or execution', async () => {
  const options = tinyExecutingSnapshot();
  expect(() => runSnapshotProcess({ ...options, mode: 'unregistered-profile' })).toThrow('Invalid snapshot runner mode');
  const { execute } = require('../scripts/local-ci/snapshot-runner');
  await expect(execute('unregistered-profile')).rejects.toThrow('Invalid snapshot runner mode');
  fs.writeFileSync(options.bindingPath, JSON.stringify({ version: 1, root: '/different', origin: options.origin }));
  expect(() => runSnapshotProcess({ ...options, mode: 'delivery-preflight' })).toThrow('Python snapshot source binding differs');
  expect(fs.existsSync(options.marker)).toBe(false);
});

test('diagnostic snapshot failure kills its actual native group descendant', async () => {
  const options = tinyExecutingSnapshot({ failing: true });
  await expect(runSnapshotProcess({ ...options, mode: 'delivery-preflight' })).rejects.toThrow('Snapshot runner failed');
  const pid = Number(fs.readFileSync(options.pidFile, 'utf8'));
  let running = false;
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    running = !['Z', 'X'].includes(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[0]);
  } catch (_) { /* Reaped. */ }
  expect(running).toBe(false);
});
