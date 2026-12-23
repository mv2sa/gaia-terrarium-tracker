'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { createQueueStore } = require('../scripts/local-ci/queue/store');
const { runWorker } = require('../scripts/local-ci/queue/worker');
const { inspectHeavyRunAdmission } = require('../scripts/local-ci/resource-readiness');

const sha = 'a'.repeat(40), other = 'b'.repeat(40), id = '1'.repeat(32);
const runId = '12345678-1234-4234-8234-123456789abc';
const sourcePin = { head: sha, candidateTree: sha, comparisonBase: sha, sourceDigest: sha, policyDigest: sha };
const candidatePin = { ...sourcePin, dependencyDigest: sha, toolchainDigest: sha, environmentDigest: sha, fingerprint: sha };
const identity = { pid: 2, pgid: 2, startTicks: '1', bootId: 'boot-1' };
let dir, store, deps, gateCalls, remote;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'queue-worker-'));
  store = createQueueStore({ commonDir: dir, clock: () => ({ boot: 'boot-1', monotonic: 100, wall: 1000 }) });
  gateCalls = 0; remote = sha;
  deps = {
    currentWorkerIdentity: () => identity, checkCheckout: () => dir, checkCoordinatorParity: () => ({ ok: true }),
    readLocalBase: () => sha, readSourcePin: () => sourcePin, observeCommittedCandidate: () => candidatePin,
    readRemoteMaster: jest.fn(async () => ({ ok: true, sha: remote })),
    gateStatus: () => ({ ownerLiveness: 'none', cleanupUnknown: false, run: { runId: gateCalls ? 'new' : 'old', status: 'passed' } }),
    inspectHeavyRunAdmission: () => ({ status: 'clear', lease: 'none' }),
    inspectWorktreeLock: () => ({ present: false, reclaimable: true }),
    ensureFullGate: jest.fn(async () => { gateCalls++; return { success: true, reused: false, runId: 'new' }; }),
    readOnlyReceiptStore: () => ({ read: () => ({ runId: 'new' }) }), reusableReceipt: () => true,
    defaultToolRoot: () => path.join(dir, 'tools'), hashFile: () => 'c'.repeat(64),
    acquireHeavyRunLease: jest.fn(() => jest.fn()), prepareToolset: jest.fn(async () => {}),
    umask: jest.fn(() => 0o022), baseEnv: {}
  };
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

function reserve(overrides = {}) {
  store.reserve({ id, kind: 'validate', checkout: dir, expectedBase: sha, sourcePin, candidatePin, ...overrides });
  store.confirm(id);
}
async function work(options = {}) {
  return runWorker({ id, store, profile: { serviceCheckout: dir, scratchParent: dir }, monotonic: () => 100,
    log: () => {}, errorLog: () => {}, ...options }, deps);
}
const request = result => result.status.requests[0];
const toolset = { nodeDistribution: '/archive', nodeDistributionSha256: 'c'.repeat(64), shellcheck: null, hadolint: null };

test('successful worker emits no terminal stderr diagnostic', async () => {
  reserve();
  const errorLog = jest.fn();
  expect((await work({ errorLog })).exitCode).toBe(0);
  expect(errorLog).not.toHaveBeenCalled();
});

test.each([
  ['unrelated', 'other\0', 'completed', 'confirmed'],
  ['competing', 'scripts/local-ci/full-gate.js\0', 'unknown', 'unknown'],
  ['incomplete', 'partial', 'unknown', 'unknown']
])('worker rechecks a long %s command before confirming cleanup', async (_case, suffix, phase, cleanup) => {
  const procRoot = path.join(dir, 'synthetic-proc');
  for (const pid of ['10', '11']) fs.mkdirSync(path.join(procRoot, pid), { recursive: true });
  fs.writeFileSync(path.join(procRoot, '10/stat'), '10 (worker) S 0 0 0');
  const cmdline = path.join(procRoot, '11/cmdline');
  const prefix = `node\0private-synthetic-marker${'x'.repeat(15000)}\0`;
  fs.writeFileSync(cmdline, prefix);
  deps.inspectHeavyRunAdmission = () => inspectHeavyRunAdmission({ procRoot, currentPid: 10, leasePath: path.join(dir, 'lease') });
  const gate = deps.ensureFullGate;
  deps.ensureFullGate = async options => {
    const result = await gate(options);
    fs.writeFileSync(cmdline, prefix + suffix);
    return result;
  };
  reserve();
  const log = jest.fn(), errorLog = jest.fn();
  const result = await work({ log, errorLog });
  expect(gate).toHaveBeenCalledTimes(1);
  expect(request(result)).toMatchObject({ phase, result: { cleanup } });
  expect(store.getRequest(id).result.cleanup).toBe(cleanup);
  expect(store.status().blocked?.requestId).toBe(cleanup === 'confirmed' ? undefined : id);
  expect(JSON.stringify([log.mock.calls, errorLog.mock.calls, store.status()])).not.toContain('private-synthetic-marker');
});

test.each([
  ['stale', 'phase=stale-base reason=LIVE_BASE_STALE cleanup=not-started observedRemoteMaster=bbbbbbbbbbbb', null, []],
  ['gate', `phase=failed reason=GATE_FAILED cleanup=confirmed nativeRunId=${runId}`, runId, []],
  ['cleanup', 'phase=unknown reason=CLEANUP_UNKNOWN cleanup=unknown blocked=true', null, []],
  ['stop', 'phase=aborted reason=STOPPED cleanup=confirmed', null, []],
  ['drift', 'phase=failed reason=ORIGIN_MASTER_FETCHED_MID_RUN cleanup=confirmed drift=comparison-base', 'private-run-slug', ['comparison-base']]
])('terminal %s emits exactly one safe diagnostic', async (scenario, expected, expectedNativeRunId, expectedDrift) => {
  reserve();
  deps.baseEnv = { SECRET: 'private-env-value' };
  if (scenario === 'stale') remote = other;
  if (scenario === 'gate') deps.ensureFullGate = async () => ({ success: false, runId });
  if (scenario === 'cleanup') deps.ensureFullGate = async () => ({ success: false, cleanupUnknown: true });
  if (scenario === 'stop') deps.ensureFullGate = async () => { store.requestStop(id); return { success: false }; };
  if (scenario === 'drift') deps.ensureFullGate = async () => ({ success: false, runId: 'private-run-slug',
    drift: ['comparison-base', 'comparison-base', dir, 'private-env-value'] });
  const errorLog = jest.fn();
  const result = await work({ errorLog });
  expect(result.exitCode).toBe(1);
  expect(request(result).result.nativeRunId).toBe(expectedNativeRunId);
  expect(request(result).result.drift).toEqual(expectedDrift);
  expect(errorLog).toHaveBeenCalledTimes(1);
  expect(errorLog).toHaveBeenCalledWith(`gaia-ci-queue terminal: id=${id} ${expected}`);
  expect(errorLog.mock.calls[0][0]).not.toContain(dir);
  expect(errorLog.mock.calls[0][0]).not.toContain('private-env-value');
  expect(errorLog.mock.calls[0][0]).not.toContain('private-run-slug');
});

test('failed gate without an invocation-bound runId does not adopt another caller run from gateStatus', async () => {
  reserve();
  const foreignRunId = '22222222-3333-4444-8555-666666666666';
  deps.ensureFullGate = async () => { gateCalls++; return { success: false }; };
  deps.gateStatus = () => ({ ownerLiveness: 'none', cleanupUnknown: false,
    run: { runId: gateCalls ? foreignRunId : 'old', status: 'failed' } });
  const errorLog = jest.fn();
  const result = await work({ errorLog });
  expect(request(result).result.nativeRunId).toBeNull();
  expect(errorLog).toHaveBeenCalledWith(`gaia-ci-queue terminal: id=${id} phase=failed reason=GATE_FAILED cleanup=confirmed`);
  expect(errorLog.mock.calls[0][0]).not.toContain(foreignRunId);
});

test.each(['terminal', 'signal', 'timeout', 'transition', 'unexpected', 'claim'])(
  'early %s exit emits one safe diagnostic', async scenario => {
    if (scenario === 'timeout') store.reserve({ id, kind: 'validate', checkout: dir, expectedBase: sha, sourcePin, candidatePin });
    else reserve();
    const controller = new AbortController();
    let expected;
    if (scenario === 'terminal') {
      await work();
      expected = 'phase=completed reason=ALREADY_TERMINAL';
    } else if (scenario === 'signal') {
      controller.abort(); expected = 'phase=queued reason=SIGNAL_ABORTED';
    } else if (scenario === 'timeout') expected = 'phase=submitting reason=SUBMIT_WAIT_TIMEOUT';
    else if (scenario === 'transition') {
      deps.checkCoordinatorParity = () => { store.beginExecution(id, { worker: identity }); return { ok: false }; };
      expected = 'phase=running reason=INVALID_TRANSITION';
    } else if (scenario === 'unexpected') {
      store.beginExecution(id, { worker: identity }); expected = 'phase=running reason=UNEXPECTED_PHASE';
    } else {
      deps.checkCoordinatorParity = () => { store.beginExecution(id, { worker: identity }); return { ok: true }; };
      expected = 'phase=running reason=CLAIM_SKIPPED';
    }
    const errorLog = jest.fn();
    expect((await work({ errorLog, signal: controller.signal, submitWaitMs: 0 })).exitCode).toBe(1);
    expect(errorLog).toHaveBeenCalledTimes(1);
    expect(errorLog).toHaveBeenCalledWith(`gaia-ci-queue terminal: id=${id} ${expected}`);
    expect(errorLog.mock.calls[0][0]).not.toContain(dir);
  }
);

test('default terminal diagnostic writes to stderr', async () => {
  reserve(); remote = other;
  const stderr = jest.spyOn(process.stderr, 'write').mockImplementation(() => true);
  try {
    await work({ errorLog: undefined });
    expect(stderr).toHaveBeenCalledWith(`gaia-ci-queue terminal: id=${id} phase=stale-base reason=LIVE_BASE_STALE cleanup=not-started observedRemoteMaster=bbbbbbbbbbbb\n`);
  } finally { stderr.mockRestore(); }
});

test('worker is not a coordinator parity file', () => {
  expect(require('../scripts/local-ci/queue/reconcile').COORDINATOR_FILES).not.toContain('scripts/local-ci/queue/worker.js');
});

test('fresh force run verifies new receipt and live base', async () => {
  reserve();
  expect(request(await work())).toMatchObject({ phase: 'completed', result: {
    nativeRunId: 'new', deliveryAuthoritative: true, liveBaseMatchedAtEnd: true } });
  expect(deps.readRemoteMaster).toHaveBeenCalledTimes(2);
});

test('force rejects reuse even with a valid receipt', async () => {
  reserve();
  deps.ensureFullGate = async () => ({ success: true, reused: true, runId: 'new' });
  expect(request(await work())).toMatchObject({ phase: 'failed', reason: 'RECEIPT_VERIFICATION_FAILED' });
});

test('allow reuse accepts receipt', async () => {
  reserve({ force: false });
  deps.ensureFullGate = async () => ({ success: true, reused: true, runId: 'new' });
  expect(request(await work())).toMatchObject({ phase: 'completed', result: { reused: true } });
});

test('comparison-base drift reports the fetch', async () => {
  reserve();
  deps.ensureFullGate = async () => ({ success: false, drift: ['comparison-base'] });
  expect(request(await work())).toMatchObject({ phase: 'failed', reason: 'ORIGIN_MASTER_FETCHED_MID_RUN' });
});

test('pinned base skips remote and is not authoritative', async () => {
  reserve({ baseMode: 'pinned-base' });
  expect(request(await work())).toMatchObject({ phase: 'completed', result: { deliveryAuthoritative: false } });
  expect(deps.readRemoteMaster).not.toHaveBeenCalled();
});

test('stale live base stops before launch', async () => {
  reserve(); remote = other;
  expect(request(await work())).toMatchObject({ phase: 'stale-base', result: { observedRemoteMaster: other } });
  expect(deps.ensureFullGate).not.toHaveBeenCalled();
});

test.each(['toolset-prepare', 'prepare-and-validate'])('%s scopes mask and lease', async kind => {
  reserve({ kind, candidatePin: null, toolset });
  const release = jest.fn(); deps.acquireHeavyRunLease = jest.fn(() => release);
  deps.prepareToolset = jest.fn(async () => { expect(store.getRequest(id).phase).toBe('preparing-toolset'); });
  expect(request(await work())).toMatchObject({ phase: 'completed', result: { toolsetPrepared: true } });
  expect(deps.umask.mock.calls).toEqual([[0o077], [0o022]]);
  expect(release).toHaveBeenCalledTimes(1);
  expect(deps.readRemoteMaster).toHaveBeenCalledTimes(kind === 'toolset-prepare' ? 1 : 3);
});

test('unknown cleanup blocks queue', async () => {
  reserve();
  deps.ensureFullGate = async () => ({ success: false, cleanupUnknown: true });
  const result = await work();
  expect(request(result)).toMatchObject({ phase: 'unknown', reason: 'CLEANUP_UNKNOWN' });
  expect(result.status.blocked.requestId).toBe(id);
});

test('dead worker blocks until reconciled then successor runs', async () => {
  const first = '2'.repeat(32);
  store.reserve({ id: first, kind: 'validate', checkout: dir, expectedBase: sha, sourcePin, candidatePin });
  store.confirm(first); store.beginExecution(first, { worker: identity }); reserve();
  deps.processAlive = () => false;
  const sleep = async () => {
    expect(store.status().blocked.requestId).toBe(first);
    store.applyReconcile(first, { result: { outcome: 'aborted', nativeRunId: null, reused: false, cleanup: 'confirmed',
      deliveryAuthoritative: false, liveBaseMatchedAtEnd: null, observedRemoteMaster: null,
      toolsetPrepared: false, toolsetPartial: false, drift: [] } });
  };
  expect(request(await work({ sleep })).phase).toBe('completed');
});

test('prepare-and-validate projects extra candidate keys and preserves lifecycle lock', async () => {
  reserve({ kind: 'prepare-and-validate', candidatePin: null, toolset });
  deps.observeCommittedCandidate = () => ({ ...candidatePin, entries: [], environment: {}, execution: {} });
  expect(request(await work())).toMatchObject({ phase: 'completed', result: { toolsetPrepared: true } });
  expect(deps.prepareToolset).toHaveBeenCalledWith({ cwd: dir, nodeDistribution: '/archive',
    shellcheck: undefined, hadolint: undefined, fsImpl: expect.anything(), run: expect.any(Function),
    verify: expect.any(Function), install: expect.any(Function), validate: expect.any(Function) });
});

test('prepare-and-validate skips prepare cleanly when toolset is already ready', async () => {
  const toolsDir = path.join(dir, 'tools');
  fs.mkdirSync(toolsDir, { recursive: true });
  fs.writeFileSync(path.join(toolsDir, 'ready.json'), '{}');
  deps.resolveGateToolset = jest.fn();
  deps.observeCommittedCandidate = () => ({ ...candidatePin, entries: [] });
  reserve({ kind: 'prepare-and-validate', candidatePin: null, toolset: null });
  expect(request(await work())).toMatchObject({ phase: 'completed', result: { toolsetPrepared: false, nativeRunId: 'new' } });
  expect(deps.prepareToolset).not.toHaveBeenCalled();
});

test.each([
  ['comparisonBase', 'ORIGIN_MASTER_FETCHED_MID_RUN'],
  ['sourceDigest', 'CANDIDATE_DRIFT']
])('native capture rejects %s drift before execution', async (field, reason) => {
  reserve(); let launched = false;
  deps.ensureFullGate = async ({ validateCandidate }) => {
    validateCandidate({ ...candidatePin, [field]: other });
    launched = true;
  };
  expect(request(await work())).toMatchObject({ phase: 'failed', reason });
  expect(launched).toBe(false);
});

test('gate receives only safe ambient environment and canonical service checkout', async () => {
  reserve(); delete deps.baseEnv;
  const oldNode = process.env.NODE_OPTIONS, oldPreload = process.env.LD_PRELOAD;
  process.env.NODE_OPTIONS = 'secret'; process.env.LD_PRELOAD = 'secret';
  try {
    await work();
    const args = deps.ensureFullGate.mock.calls[0][0];
    expect(args.env).toEqual({ PATH: '/usr/bin:/bin', HOME: os.homedir(), LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8', TZ: 'Etc/UTC' });
    expect(deps.readRemoteMaster.mock.calls.every(([options]) => options.serviceCheckout === dir)).toBe(true);
  } finally {
    if (oldNode === undefined) delete process.env.NODE_OPTIONS; else process.env.NODE_OPTIONS = oldNode;
    if (oldPreload === undefined) delete process.env.LD_PRELOAD; else process.env.LD_PRELOAD = oldPreload;
  }
});

test('preclaim refusal cannot overwrite a concurrently claimed request', async () => {
  reserve();
  deps.checkCoordinatorParity = () => {
    store.beginExecution(id, { worker: identity });
    return { ok: false };
  };
  expect(request(await work()).phase).toBe('running');
});

test('durable stop interrupts gate without external signal', async () => {
  reserve();
  deps.ensureFullGate = ({ signal }) => new Promise(resolve => {
    signal.addEventListener('abort', () => resolve({ success: false }), { once: true });
    store.requestStop(id);
  });
  expect(request(await work({ stopPollMs: 1 }))).toMatchObject({ phase: 'aborted', reason: 'STOPPED' });
});

test.each(['prepare', 'gate', 'remote'])('whole-operation budget covers %s', async stage => {
  let clock = 100;
  reserve(stage === 'prepare' ? { kind: 'toolset-prepare', candidatePin: null, toolset } : {});
  if (stage === 'prepare') deps.prepareToolset = async () => { clock += 10000000; };
  if (stage === 'gate') deps.ensureFullGate = async () => { clock += 10000000; return { success: true, runId: 'new', reused: false }; };
  if (stage === 'remote') deps.readRemoteMaster = jest.fn(async () => {
    if (deps.readRemoteMaster.mock.calls.length === 2) clock += 10000000;
    return { ok: true, sha };
  });
  expect(request(await work({ monotonic: () => clock }))).toMatchObject({ phase: 'aborted', reason: 'RUNTIME_TIMEOUT' });
});

test.each(['shellcheck', 'hadolint'])('prepared %s hash must match', async tool => {
  reserve({ kind: 'toolset-prepare', candidatePin: null,
    toolset: { ...toolset, [tool]: { path: '/tool', sha256: 'c'.repeat(64) } } });
  deps.prepareToolset = async () => ({ tools: { [tool]: { sha256: 'd'.repeat(64) } } });
  expect(request(await work())).toMatchObject({ phase: 'failed', reason: 'TOOLSET_PREPARE_FAILED' });
});

test('live native lease waits until clear', async () => {
  reserve(); let busy = true;
  deps.inspectHeavyRunAdmission = () => busy ? { status: 'active' } : { status: 'clear', lease: 'none' };
  const log = jest.fn();
  expect(request(await work({ sleep: async () => { busy = false; }, log })).phase).toBe('completed');
  expect(log.mock.calls.filter(([line]) => JSON.parse(line).event === 'waiting-for-native-lease')).toHaveLength(1);
});

test('busy native lease expires queued head', async () => {
  reserve(); let clock = 100;
  deps.inspectHeavyRunAdmission = () => ({ status: 'active' });
  const result = await work({ monotonic: () => clock, sleep: async () => { clock = store.getRequest(id).deadlineMono; } });
  expect(request(result)).toMatchObject({ phase: 'expired', reason: 'deadline' });
});

test.each([
  ['validate', true, false, 'completed'],
  ['validate', false, false, 'refused'],
  ['toolset-prepare', true, true, 'refused']
])('dead lock %s reclaimable=%s preparation=%s', async (kind, reclaimable, preparing, phase) => {
  reserve(preparing ? { kind, candidatePin: null, toolset } : { kind });
  deps.gateStatus = () => ({ ownerLiveness: 'dead', cleanupUnknown: true });
  deps.inspectWorktreeLock = () => ({ present: true, reclaimable, lifecycleLock: !reclaimable });
  if (phase === 'completed') {
    deps.ensureFullGate = async () => { gateCalls++; return { success: true, runId: 'new', reused: false }; };
    deps.gateStatus = () => gateCalls ? { ownerLiveness: 'none', cleanupUnknown: false, run: { runId: 'new', status: 'passed' } } :
      { ownerLiveness: 'dead', cleanupUnknown: true };
  }
  expect(request(await work()).phase).toBe(phase);
});

test('initial expired queued request is persisted', async () => {
  reserve();
  expect(request(await work({ monotonic: () => store.getRequest(id).deadlineMono })).phase).toBe('expired');
  expect(store.getRequest(id).phase).toBe('expired');
});

test('live worktree owner waits until clear', async () => {
  reserve(); let alive = true;
  deps.gateStatus = () => alive ? { ownerLiveness: 'alive', cleanupUnknown: false } :
    { ownerLiveness: 'none', cleanupUnknown: false, run: { runId: gateCalls ? 'new' : 'old', status: 'passed' } };
  expect(request(await work({ sleep: async () => { alive = false; } })).phase).toBe('completed');
});

test.each(['match', 'distribution', 'shellcheck', 'extra-tool', 'unreadable'])('late-ready toolset %s', async scenario => {
  const root = path.join(dir, 'tools'), digest = 'c'.repeat(64);
  fs.mkdirSync(root); fs.writeFileSync(path.join(root, 'ready.json'), '{}');
  const spec = { ...toolset, shellcheck: scenario === 'extra-tool' ? null : { path: '/tool', sha256: digest } };
  reserve({ kind: 'prepare-and-validate', candidatePin: null, toolset: spec });
  deps.resolveGateToolset = () => {};
  deps.readPrivateJson = () => {
    if (scenario === 'unreadable') throw new Error('unreadable');
    return { distribution: { sha256: scenario === 'distribution' ? 'd'.repeat(64) : digest },
      tools: { shellcheck: { sha256: scenario === 'shellcheck' ? 'd'.repeat(64) : digest } } };
  };
  const result = request(await work());
  expect(result.phase).toBe(scenario === 'match' ? 'completed' : 'refused');
  expect(result.reason).toBe(scenario === 'match' ? null : 'TOOLSET_MANIFEST_MISMATCH');
});

test.each(['verify', 'node-mismatch', 'install', 'validate', 'publish', 'mismatch'])('preparation wrapper enforces checks before publication: %s', async scenario => {
  const digest = 'c'.repeat(64);
  reserve({ kind: 'toolset-prepare', candidatePin: null,
    toolset: { ...toolset, shellcheck: { path: '/tool', sha256: digest } } });
  let published = false, seenTimeout = null;
  deps.preparedTools = () => ({ shellcheck: { sha256: scenario === 'mismatch' ? 'd'.repeat(64) : digest } });
  deps.verifyDistribution = async () => {
    if (scenario === 'verify') store.requestStop(id);
    return { sha256: scenario === 'node-mismatch' ? 'd'.repeat(64) : digest };
  };
  deps.toolsetExecute = (_cmd, _args, opts) => { seenTimeout = opts.timeout; return ''; };
  deps.provision = async opts => { opts.run('/usr/bin/tar', []); if (scenario === 'install') store.requestStop(id); };
  deps.captureToolset = async () => { if (scenario === 'validate') store.requestStop(id); return {}; };
  deps.scanHeavyProcesses = () => ({ status: 'clear' });
  deps.prepareFs = { renameSync: () => { published = true; } };
  deps.prepareToolset = async ({ fsImpl, run, verify, install, validate }) => {
    await verify('/archive', {});
    await install({ root: dir, run });
    await validate({ root: dir });
    if (scenario === 'publish') store.requestStop(id);
    fsImpl.renameSync(path.join(dir, 'ready.pending'), path.join(dir, 'ready.json'));
    return { tools: { shellcheck: { sha256: digest } } };
  };
  const result = await work();
  const failed = ['mismatch', 'node-mismatch'].includes(scenario);
  const childRan = ['install', 'validate', 'publish'].includes(scenario);
  expect(request(result)).toMatchObject(failed ?
    { phase: 'failed', reason: 'TOOLSET_PREPARE_FAILED', result: { cleanup: 'confirmed' } }
    : { phase: 'aborted', reason: 'STOPPED', result: { cleanup: childRan ? 'unknown' : 'confirmed' } });
  expect(result.status.blocked ? result.status.blocked.requestId : null).toBe(childRan ? id : null);
  expect(published).toBe(false);
  expect(seenTimeout === null || seenTimeout > 0).toBe(true);
});

test('aborted preparation retains heavy lease and blocks queue when heavy descendants remain or child is unrecognized', async () => {
  reserve({ kind: 'toolset-prepare', candidatePin: null, toolset });
  const release = jest.fn();
  deps.acquireHeavyRunLease = jest.fn(() => release);
  deps.toolsetExecute = () => { throw Object.assign(new Error('ETIMEDOUT'), { code: 'ETIMEDOUT', signal: 'SIGKILL' }); };
  deps.prepareToolset = async ({ run }) => { run('/usr/bin/npm', ['ci']); };
  // Even when legacy scanHeavyProcesses() reports clear (unrecognized npm/Python/browser child), fail closed.
  deps.scanHeavyProcesses = () => ({ status: 'clear' });
  const result = await work();
  expect(release).not.toHaveBeenCalled();
  expect(request(result)).toMatchObject({ phase: 'failed', result: { cleanup: 'unknown' } });
  expect(result.status.blocked.requestId).toBe(id);
});

test('native activity starting mid-probe waits instead of terminally refusing', async () => {
  const root = path.join(dir, 'tools');
  fs.mkdirSync(path.join(root, 'prepare.lock'), { recursive: true });
  reserve({ kind: 'prepare-and-validate', candidatePin: null, toolset });
  let calls = 0, settled = false;
  deps.inspectHeavyRunAdmission = () => {
    calls++;
    if (!settled && calls >= 2) return { status: 'active' };
    return { status: 'clear', lease: 'none' };
  };
  const sleep = async () => { settled = true; fs.rmdirSync(path.join(root, 'prepare.lock')); };
  expect(request(await work({ sleep })).phase).toBe('completed');
});

test('active same-worktree preparation waits instead of refusing partial toolset', async () => {
  const root = path.join(dir, 'tools');
  fs.mkdirSync(path.join(root, 'prepare.lock'), { recursive: true });
  reserve({ kind: 'prepare-and-validate', candidatePin: null, toolset });
  let active = true;
  deps.inspectHeavyRunAdmission = () => (active ? { status: 'active' } : { status: 'clear', lease: 'none' });
  const sleep = async () => { active = false; fs.rmdirSync(path.join(root, 'prepare.lock')); };
  expect(request(await work({ sleep })).phase).toBe('completed');
});

test.each(['validate', 'toolset-prepare'])('stop wins atomic completion race for %s', async kind => {
  reserve(kind === 'validate' ? {} : { kind, candidatePin: null, toolset });
  const realStore = store;
  const racingStore = { ...store, finishExecution: (requestId, options) => {
    if (options.phase === 'completed') realStore.requestStop(requestId);
    return realStore.finishExecution(requestId, options);
  } };
  store = racingStore;
  expect(request(await work())).toMatchObject({ phase: 'aborted', reason: 'STOPPED',
    result: { cleanup: 'confirmed', toolsetPrepared: kind === 'toolset-prepare' } });
});

test('prepare-and-validate refuses re-preparation when an already-pinned toolset is retired before claim', async () => {
  reserve({ kind: 'prepare-and-validate', candidatePin, toolset });
  expect(request(await work())).toMatchObject({ phase: 'refused', reason: 'CANDIDATE_DRIFT',
    result: { cleanup: 'not-started' } });
  expect(deps.prepareToolset).not.toHaveBeenCalled();
  expect(deps.ensureFullGate).not.toHaveBeenCalled();
});

test('toolset preparation failure emits a sanitized allowlisted diagnostic without leaking paths or secrets', async () => {
  const secret = 'SENTINEL_PREPARE_SECRET_TOKEN';
  const privatePath = '/private/operator/secret-dir/node.tar.xz';
  reserve({ kind: 'toolset-prepare', candidatePin: null, toolset });
  const nested = new AggregateError([
    Object.assign(new Error(`ipv6 ${privatePath}`), { code: 'ENETUNREACH' }),
    Object.assign(new Error(`ipv4 ${secret}`), { code: 'ETIMEDOUT' }),
    Object.assign(new Error('raw custom code'), { code: `CUSTOM_${secret}` })
  ], `wheel download failed at ${privatePath} with ${secret}`);
  nested.status = 126;
  nested.signal = 'SIGKILL';
  deps.prepareToolset = jest.fn(async () => { throw nested; });
  const errorLog = jest.fn();
  const result = await work({ errorLog });
  expect(request(result)).toMatchObject({ phase: 'failed', reason: 'TOOLSET_PREPARE_FAILED' });
  expect(errorLog).toHaveBeenCalledWith(
    `gaia-ci-queue prepare-failed: id=${id} category=unknown code=ENETUNREACH,ETIMEDOUT exitCode=126 signal=SIGKILL`
  );
  const combined = errorLog.mock.calls.flat().join('\n');
  expect(combined).not.toContain(secret);
  expect(combined).not.toContain(privatePath);
  expect(combined).not.toContain(dir);
});

test('toolset preparation failure maps known fixed categories cleanly', async () => {
  reserve({ kind: 'toolset-prepare', candidatePin: null, toolset });
  deps.prepareToolset = jest.fn(async () => {
    throw Object.assign(new Error('Wheel request timed out'), { code: 'ETIMEDOUT' });
  });
  const errorLog = jest.fn();
  await work({ errorLog });
  expect(errorLog).toHaveBeenCalledWith(
    `gaia-ci-queue prepare-failed: id=${id} category=wheel-timeout code=ETIMEDOUT`
  );
});
