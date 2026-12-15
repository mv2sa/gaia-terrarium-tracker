'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const { ensureFullGate: ensureGate } = require('../scripts/local-ci/full-gate');
const { captureCandidate, gateEnvironment, digest } = require('../scripts/local-ci/candidate-inputs');
const { createCandidateSnapshot: createSnapshot, dependencyFingerprint } = require('../scripts/local-ci/candidate-snapshot');
const { snapshotEnvironment } = require('../scripts/local-ci/snapshot-process');
const { pythonLauncher } = require('../scripts/local-ci/toolset-prepare');
const { createRequire } = require('module');
const { receiptStore } = require('../scripts/local-ci/gate-receipt');
const { gateStatus } = require('../scripts/local-ci/gate-status');
const { snapshotFixtureDirectory, installedNpmCli } = require('./helpers/local-ci-snapshot-fixture');
// Composite real-Git/process/fsync work needs scheduling headroom; this Jest budget is not a product latency contract.
jest.setTimeout(30000);

let root, toolRoot, dependencyRoot, scratch;
const snapshotResourceObservers = {
  capacity: target => {
    const space = fs.statfsSync(target);
    return { disk: { freeBytes: space.bavail * space.bsize }, inodes: { freeInodes: space.favail ?? space.ffree } };
  },
  storage: () => ({ status: 'available', performanceClass: 'solid-state' }),
  quota: () => ({ visibility: 'mount-options', status: 'within-limit' }),
  admission: () => ({ status: 'clear' }),
  processObserver: () => ({ status: 'clear' })
};
const leasePath = () => path.join(scratch.directory, 'candidate-lease');
const ensureFullGate = options => ensureGate({ scratchParent: scratch.directory, leasePath: leasePath(),
  resourceObservers: snapshotResourceObservers, ...options });
const createCandidateSnapshot = options => createSnapshot({ scratchParent: scratch.directory,
  leasePath: leasePath(), resourceObservers: snapshotResourceObservers, ...options });
function git(...args) { return execFileSync('git', args, { cwd: root, encoding: 'utf8' }); }
beforeEach(() => {
  scratch = snapshotFixtureDirectory();
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'full-gate-')); git('init', '-q');
  fs.writeFileSync(path.join(root, '.gitignore'), 'node_modules/\n.local-ci-tmp/\n');
  fs.writeFileSync(path.join(root, 'source.js'), 'original'); git('add', '.');
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'fixture');
  git('update-ref', 'refs/remotes/origin/master', 'HEAD');
  fs.mkdirSync(path.join(root, 'node_modules')); fs.writeFileSync(path.join(root, 'node_modules', 'module'), 'installed');
  toolRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'gate-tools-'));
  dependencyRoot = path.join(toolRoot, 'dependencies/node_modules');
  fs.mkdirSync(dependencyRoot, { recursive: true }); fs.writeFileSync(path.join(dependencyRoot, 'module'), 'controlled');
  fs.mkdirSync(path.join(toolRoot, 'bin')); fs.mkdirSync(path.join(toolRoot, 'browsers'));
  // A controlled fake launcher proves own-node spawning, without provisioning.
  fs.writeFileSync(path.join(toolRoot, 'bin/node'), `#!/bin/sh\nexec "${process.execPath}" "$@"\n`, { mode: 0o755 });
  fs.writeFileSync(path.join(toolRoot, 'bin/npm'), `#!${process.execPath}\nrequire(${JSON.stringify(installedNpmCli())});\n`, { mode: 0o755 });
});
afterEach(() => {
  try { for (const dir of [root, toolRoot].filter(Boolean)) fs.rmSync(dir, { recursive: true, force: true }); }
  finally { scratch?.cleanup(); }
});
const capture = options => captureCandidate({ ...options, resolveToolset: () => ({
  toolchainDigest: digest(Buffer.concat(['node', 'npm'].map(name => fs.readFileSync(path.join(toolRoot, 'bin', name))))), dependencyDigest: dependencyFingerprint(dependencyRoot), dependencyRoot,
  execution: { node: path.join(toolRoot, 'bin/node'), npm: path.join(toolRoot, 'bin/npm'), python: '/usr/bin/python3', launcherDir: path.join(toolRoot, 'bin'), browserRoot: path.join(toolRoot, 'browsers') },
  environment: gateEnvironment({ PATH: `${toolRoot}/bin:/usr/bin:/bin` })
}) });
function options(extra = {}) {
  return { cwd: root, capture, commands: ['test', 'visual'],
    run: jest.fn(async () => [{ id: 'test', status: 'pass' }, { id: 'visual', status: 'pass' }]), ...extra };
}

const SAFE_DRIFT_FIELDS = new Set(['source-tree', 'source-bytes', 'gate-policy', 'dependencies', 'toolchain',
  'environment-policy', 'comparison-base', 'missing-identity', 'aggregate-identity']);
const SAFE_COMMAND_STATUSES = new Set(['pass', 'fail', 'error', 'warn', 'skipped-by-fail-fast', 'not-started']);
const SAFE_SIGNALS = new Set(['SIGABRT', 'SIGBUS', 'SIGFPE', 'SIGHUP', 'SIGILL', 'SIGINT', 'SIGKILL',
  'SIGPIPE', 'SIGQUIT', 'SIGSEGV', 'SIGTERM']);
const SAFE_FAILURE_OUTCOMES = new Set(['passed', 'failed', 'not-started', 'infrastructure-unknown', 'retention-unknown']);
const KNOWN_GATE_ERROR_CATEGORIES = new Map([
  ['Full gate cleanup unconfirmed.', 'cleanup-unconfirmed'],
  ['Full gate interrupted.', 'interrupted'],
  ['Full gate interrupted or clock changed.', 'interrupted-or-clock-changed']
]);

function safeDriftFields(value) {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.filter(field => typeof field === 'string' && SAFE_DRIFT_FIELDS.has(field)))];
}

function projectPythonFailureDiagnostic(result) {
  const rawError = result?.error;
  const summary = result?.failureSummary;
  const python = Array.isArray(summary?.commands)
    ? summary.commands.find(command => command?.id === 'vision-import')
    : null;
  return {
    success: result?.success === true,
    errorPresent: rawError !== undefined && rawError !== null,
    errorCategory: typeof rawError === 'string' ? (KNOWN_GATE_ERROR_CATEGORIES.get(rawError) || 'unknown')
      : rawError == null ? 'none' : 'unknown',
    errorSha256: typeof rawError === 'string' ? crypto.createHash('sha256').update(rawError, 'utf8').digest('hex') : null,
    drift: safeDriftFields(result?.drift),
    receiptDrift: safeDriftFields(result?.receiptDrift),
    cleanupUnknown: result?.cleanupUnknown === true,
    failureOutcome: SAFE_FAILURE_OUTCOMES.has(summary?.outcome) ? summary.outcome : 'unknown',
    pythonCommand: python ? {
      id: 'vision-import',
      status: SAFE_COMMAND_STATUSES.has(python.status) ? python.status : 'unknown',
      exitCode: Number.isSafeInteger(python.exitCode) && python.exitCode >= 0 && python.exitCode <= 255 ? python.exitCode : null,
      signal: SAFE_SIGNALS.has(python.signal) ? python.signal : null
    } : { id: 'unknown', status: 'unknown', exitCode: null, signal: null }
  };
}

test('review: unchanged candidate context refusal preserves historical receipt without acceptance', async () => {
  const deps = options();
  expect((await ensureFullGate(deps)).success).toBe(true);
  const before = receiptStore(root).read();
  const result = await ensureFullGate({ ...deps, validateCandidate: async () => {
    throw new Error('outgoing context refused');
  } });
  expect(result.success).toBe(false);
  expect(receiptStore(root).read()).toEqual(before);
});

test('cleanupUnknown does not inspect, retain, or delete an uncertain snapshot and keeps receipt exclusion metadata', async () => {
  const disposable = { cwd: path.join(root, 'uncertain-snapshot'), verify: jest.fn(), cleanup: jest.fn() };
  const preserve = jest.fn();
  const error = Object.assign(new Error('/private/child/output'), { cleanupUnknown: true });
  const result = await ensureFullGate(options({ snapshot: jest.fn(() => disposable),
    evidenceFactory: () => ({ preserve }), run: async () => { throw error; } }));

  expect(result).toMatchObject({ success: false, cleanupUnknown: true });
  expect(result.error).not.toContain('/private');
  expect(disposable.verify).toHaveBeenCalledTimes(1); // before execution only
  expect(disposable.cleanup).not.toHaveBeenCalled();
  expect(preserve).not.toHaveBeenCalled();
  expect(receiptStore(root).readRun()).toMatchObject({ status: 'failed', cleanupState: 'unknown', terminal: true });
  expect(fs.existsSync(path.join(receiptStore(root).directory, 'lock'))).toBe(true);
});

test('review: receipt expiry during complete reverification never grants acceptance', async () => {
  const deps = options();
  expect((await ensureFullGate(deps)).success).toBe(true);
  const before = receiptStore(root).read();
  let time = before.startedAt + 86400000 - 1000;
  let captures = 0;
  const result = await ensureFullGate({ ...deps, now: () => time, capture: opts => {
    const candidate = deps.capture(opts);
    if (++captures === 2) time += 2000;
    return candidate;
  } });
  expect(result.success).toBe(false);
  expect(result.error).toContain('expired');
  expect(receiptStore(root).read()).toEqual(before);
});

test('review: directly killed inspect child preserves historical receipt and failed cleanup stays unknown', async () => {
  const deps = options();
  expect((await ensureFullGate(deps)).success).toBe(true);
  const before = receiptStore(root).read();
  const inspectRoot = path.join(scratch.directory, 'killed-inspector');
  fs.mkdirSync(path.join(inspectRoot, 'scripts/local-ci'), { recursive: true });
  fs.writeFileSync(path.join(inspectRoot, 'scripts/local-ci/snapshot-runner.js'),
    "require('fs').readFileSync(4,'utf8');process.kill(process.pid,'SIGKILL');");
  const { commands: ignored, ...withoutCommands } = deps;
  expect(ignored).toEqual(['test', 'visual']);
  const result = await ensureFullGate({ ...withoutCommands, inspector: () => ({
    cwd: inspectRoot, verify() {}, cleanup() { throw new Error('cleanup unavailable'); }
  }) });
  expect(result.success).toBe(false);
  expect(receiptStore(root).read()).toEqual(before);
  expect(receiptStore(root).readRun().cleanupState).toBe('unknown');
});

test('host npm selection validates npm/npx identity without project package resolution', () => {
  const packageRoot = path.join(toolRoot, 'host/lib/node_modules/npm');
  fs.mkdirSync(path.join(packageRoot, 'bin'), { recursive: true });
  const manifest = path.join(packageRoot, 'package.json');
  fs.writeFileSync(manifest, JSON.stringify({ name: 'npm', bin: { npm: 'bin/npm-cli.js', npx: 'bin/npx-cli.js' } }));
  const npm = path.join(packageRoot, 'bin/npm-cli.js'), npx = path.join(packageRoot, 'bin/npx-cli.js');
  fs.writeFileSync(npm, '// npm fixture'); fs.writeFileSync(npx, '// npx fixture');
  expect(installedNpmCli({ selected: npm })).toBe(npm);
  expect(installedNpmCli({ selected: npx })).toBe(npm);
  expect(() => installedNpmCli({ selected: 'relative/npm' })).toThrow(/absolute/);
  expect(() => installedNpmCli({ selected: path.join(toolRoot, 'absent') })).toThrow();
  const previous = process.env.npm_execpath;
  delete process.env.npm_execpath;
  try {
    expect(installedNpmCli({ node: path.join(toolRoot, 'host/bin/node') })).toBe(npm);
    expect(() => installedNpmCli({ node: path.join(toolRoot, 'missing/bin/node') })).toThrow(/unavailable/);
  } finally { if (previous !== undefined) process.env.npm_execpath = previous; }
  fs.writeFileSync(manifest, JSON.stringify({ name: 'not-npm', bin: { npm: 'bin/npm-cli.js', npx: 'bin/npx-cli.js' } }));
  expect(() => installedNpmCli({ selected: npx })).toThrow(/not the installed/);
});

test('full pass publishes after snapshot cleanup; unchanged exact candidate reuses; forced run executes', async () => {
  const deps = options();
  const first = await ensureFullGate(deps);
  expect(first).toMatchObject({ success: true, reused: false });
  expect(first.verifiedCandidate).toBeDefined();
  expect(first.verifiedCandidate.fingerprint).toBe(first.fingerprint);
  expect(first.verifiedCandidate.candidateTree).toBe(first.candidateTree);
  expect(fs.existsSync(path.join(root, '.local-ci-tmp'))).toBe(false);
  const second = await ensureFullGate(deps);
  expect(second).toMatchObject({ success: true, reused: true });
  expect(second.verifiedCandidate).toBeDefined();
  expect(second.verifiedCandidate.fingerprint).toBe(second.fingerprint);
  expect(deps.run).toHaveBeenCalledTimes(1);
  expect(await ensureFullGate({ ...deps, force: true })).toMatchObject({ success: true, reused: false });
  expect(deps.run).toHaveBeenCalledTimes(2);
});

test('valid receipt reuses after fresh verification on non-SSD temp, but a cache miss is refused before work', async () => {
  const captureSpy = jest.fn(capture);
  const snapshotSpy = jest.fn(createCandidateSnapshot);
  const runSpy = jest.fn(async () => [{ id: 'test', status: 'pass' }, { id: 'visual', status: 'pass' }]);
  const verified = await ensureFullGate(options({ capture: captureSpy, snapshot: snapshotSpy, run: runSpy }));
  expect(verified.success).toBe(true);
  const receipt = receiptStore(root).read();
  const snapshotsBeforeReuse = snapshotSpy.mock.calls.length;
  const capturesBeforeReuse = captureSpy.mock.calls.length;
  const unqualifiedObservers = { ...snapshotResourceObservers,
    storage: () => ({ status: 'unavailable', performanceClass: 'unknown' }) };
  const validateCandidate = jest.fn(async () => {});
  const reuseSnapshot = jest.fn();
  const reuseRun = jest.fn();

  const reused = await ensureFullGate(options({ capture: captureSpy, snapshot: reuseSnapshot, run: reuseRun,
    resourceObservers: unqualifiedObservers, validateCandidate }));
  expect(reused).toMatchObject({ success: true, reused: true,
    resourceReadiness: { status: 'conditional', storage: { performanceClass: 'unknown' } } });
  expect(validateCandidate).toHaveBeenCalledTimes(1);
  expect(captureSpy).toHaveBeenCalledTimes(capturesBeforeReuse + 2);
  expect(reuseSnapshot).not.toHaveBeenCalled();
  expect(reuseRun).not.toHaveBeenCalled();
  expect(receiptStore(root).read()).toEqual(receipt);

  receiptStore(root).invalidate(); // test-owned receipt: model a genuine cache miss without force
  const refusedSnapshot = jest.fn();
  const refusedEvidence = jest.fn();
  const refusedRun = jest.fn();
  const refused = await ensureFullGate(options({ resourceObservers: unqualifiedObservers,
    snapshot: refusedSnapshot, evidenceFactory: refusedEvidence, run: refusedRun }));
  expect(refused).toMatchObject({ success: false, error: expect.stringContaining('not verified solid-state storage') });
  expect(refusedSnapshot).not.toHaveBeenCalled();
  expect(refusedEvidence).not.toHaveBeenCalled();
  expect(refusedRun).not.toHaveBeenCalled();
  expect(receiptStore(root).read()).toBeNull();
  expect(snapshotSpy).toHaveBeenCalledTimes(snapshotsBeforeReuse);
});

test('forced unqualified-scratch execution revokes a valid receipt before refusing work', async () => {
  const deps = options();
  expect((await ensureFullGate(deps)).success).toBe(true);
  expect(receiptStore(root).read()).not.toBeNull();
  const unqualifiedObservers = { ...snapshotResourceObservers,
    storage: () => ({ status: 'unavailable', performanceClass: 'unknown' }) };
  const snapshot = jest.fn();
  const evidence = jest.fn();
  const run = jest.fn();

  const refused = await ensureFullGate({ ...options({ snapshot, evidenceFactory: evidence, run,
    resourceObservers: unqualifiedObservers }), force: true });
  expect(refused).toMatchObject({ success: false, error: expect.stringContaining('not verified solid-state storage') });
  expect(snapshot).not.toHaveBeenCalled();
  expect(evidence).not.toHaveBeenCalled();
  expect(run).not.toHaveBeenCalled();
  expect(receiptStore(root).read()).toBeNull();
});

test.each(['warn', 'fail', 'missing', 'signal', 'throw'])('forced %s invalidates prior pass', async outcome => {
  const deps = options(); await ensureFullGate(deps);
  deps.run.mockImplementation(async () => {
    if (outcome === 'throw') throw new Error('failed');
    if (outcome === 'missing') return [];
    return [{ id: 'test', status: 'pass' }, { id: 'visual', status: outcome === 'signal' ? 'pass' : outcome, signal: outcome === 'signal' ? 'SIGTERM' : null }];
  });
  expect(await ensureFullGate({ ...deps, force: true })).toMatchObject({ success: false, reused: false });
  expect(receiptStore(root).read()).toBeNull();
});

test('source mutation mid-run fails and never modifies the isolated candidate', async () => {
  const deps = options({ run: async ({ cwd }) => {
    fs.writeFileSync(path.join(root, 'source.js'), 'mutation');
    expect(fs.readFileSync(path.join(cwd, 'source.js'), 'utf8')).toBe('original');
    return [{ id: 'test', status: 'pass' }, { id: 'visual', status: 'pass' }];
  } });
  expect(await ensureFullGate(deps)).toMatchObject({ success: false });
  expect(receiptStore(root).read()).toBeNull();
});

test('concurrent full gate rejects without deleting the active owner evidence; abort never publishes', async () => {
  let release;
  const waiting = new Promise(resolve => { release = resolve; });
  const controller = new AbortController();
  const deps = options({ signal: controller.signal, run: async () => { await waiting; return [{ id: 'test', status: 'pass' }, { id: 'visual', status: 'pass' }]; } });
  const first = ensureFullGate(deps);
  try { expect(await ensureFullGate(options())).toMatchObject({ success: false, error: expect.stringContaining('already running') }); }
  finally { controller.abort(); release(); await first; }
  expect(await first).toMatchObject({ success: false });
  expect(receiptStore(root).read()).toBeNull();
});

test('shared admission blocks a same-process coordinator on another worktree and stays held through gate unlock', async () => {
  const otherRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'full-gate-other-worktree-'));
  execFileSync('git', ['init', '-q'], { cwd: otherRoot });
  let continueRun;
  let startedRun;
  const readinessReported = jest.fn();
  const runStarted = new Promise(resolve => { startedRun = resolve; });
  const waiting = new Promise(resolve => { continueRun = resolve; });
  const storeFactory = cwd => {
    const store = receiptStore(cwd), lock = store.lock.bind(store);
    store.lock = (...args) => {
      const unlock = lock(...args);
      const wrapped = () => {
        expect(fs.existsSync(leasePath())).toBe(true);
        return unlock();
      };
      Object.defineProperty(wrapped, 'token', { value: unlock.token });
      return wrapped;
    };
    return store;
  };
  const first = ensureFullGate(options({ storeFactory, snapshot: createCandidateSnapshot, onResourceReadiness: readinessReported, run: async () => {
    expect(readinessReported).toHaveBeenCalledWith(expect.objectContaining({ status: 'conditional',
      inodes: expect.objectContaining({ estimate: 'lower-bound' }) }));
    startedRun(); await waiting;
    return [{ id: 'test', status: 'pass' }, { id: 'visual', status: 'pass' }];
  } }));
  let firstResult;
  try {
    await runStarted;
    expect(fs.existsSync(leasePath())).toBe(true);
    const secondCapture = jest.fn(() => { throw new Error('second worktree capture must not start'); });
    const secondRun = jest.fn();
    const second = await ensureFullGate({ cwd: otherRoot, capture: secondCapture, run: secondRun });
    expect(second.success).toBe(false);
    expect(secondCapture).not.toHaveBeenCalled();
    expect(secondRun).not.toHaveBeenCalled();
    expect(fs.existsSync(leasePath())).toBe(true);
  } finally {
    continueRun(); firstResult = await first;
  }
  expect(firstResult).toMatchObject({ success: true });
  expect(readinessReported).toHaveBeenCalledTimes(1);
  expect(fs.existsSync(leasePath())).toBe(false);
  fs.rmSync(otherRoot, { recursive: true, force: true });
});

test('shared admission remains held when coordinator unlock cleanup is unconfirmed', async () => {
  const storeFactory = cwd => {
    const store = receiptStore(cwd), lock = store.lock.bind(store);
    store.lock = (...args) => {
      const unlock = lock(...args);
      const wrapped = () => {
        expect(fs.existsSync(leasePath())).toBe(true);
        throw new Error('coordinator unlock unknown');
      };
      Object.defineProperty(wrapped, 'token', { value: unlock.token });
      return wrapped;
    };
    return store;
  };
  const result = await ensureFullGate(options({ storeFactory, snapshot: createCandidateSnapshot }));
  expect(result).toMatchObject({ success: false, cleanupUnknown: true, error: 'Full gate cleanup unconfirmed.' });
  expect(fs.existsSync(leasePath())).toBe(true);
});

test('dependency changes and changed comparison base invalidate reuse', async () => {
  const deps = options(); await ensureFullGate(deps);
  fs.writeFileSync(path.join(dependencyRoot, 'module'), 'new dependency');
  expect(await ensureFullGate(deps)).toMatchObject({ success: true, reused: false });
  fs.writeFileSync(path.join(root, 'source.js'), 'committed'); git('add', '.');
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'next');
  git('update-ref', 'refs/remotes/origin/master', 'HEAD');
  expect(await ensureFullGate(deps)).toMatchObject({ success: true, reused: false });
});

test('cleanup failure refuses receipts and retains uncertain ownership', async () => {
  const deps = options({ snapshot: () => ({ cwd: root, verify: () => {}, cleanup: () => { throw new Error('cleanup failed'); } }) });
  expect(await ensureFullGate(deps)).toMatchObject({ success: false, cleanupUnknown: true, error: 'Full gate cleanup unconfirmed.' });
  expect(receiptStore(root).read()).toBeNull();
  expect(fs.existsSync(path.join(receiptStore(root).directory, 'lock'))).toBe(true);
});

test('reversed clock independently refuses receipts', async () => {
  let calls = 0;
  expect(await ensureFullGate(options({ now: () => ++calls === 1 ? 1000 : 999 }))).toMatchObject({ success: false });
});

test('staged source mutation reverted during execution never affects snapshot evidence', async () => {
  const deps = options({ run: async ({ cwd }) => {
    fs.writeFileSync(path.join(root, 'source.js'), 'temporary'); git('add', '.');
    expect(fs.readFileSync(path.join(cwd, 'source.js'), 'utf8')).toBe('original');
    fs.writeFileSync(path.join(root, 'source.js'), 'original'); git('add', '.');
    return [{ id: 'test', status: 'pass' }, { id: 'visual', status: 'pass' }];
  } });
  expect(await ensureFullGate(deps)).toMatchObject({ success: true });
});

test('SIGTERM during execution settles the snapshot and releases both owned locks without a receipt', async () => {
  const store = receiptStore(root);
  const gateLock = path.join(store.directory, 'lock');
  let snapshotPath;
  const deps = options({ run: async ({ cwd, signal }) => {
    snapshotPath = cwd;
    expect(fs.existsSync(gateLock) && fs.existsSync(leasePath())).toBe(true);
    process.emit('SIGTERM');
    expect(signal.aborted).toBe(true);
    return [{ id: 'test', status: 'pass' }, { id: 'visual', status: 'pass' }];
  } });
  expect(await ensureFullGate(deps)).toMatchObject({ success: false });
  expect(gateStatus({ cwd: root })).toMatchObject({
    terminal: true, ownerLiveness: 'none', cleanupUnknown: false, run: { status: 'aborted' }
  });
  expect(store.read()).toBeNull();
  expect([snapshotPath, gateLock, leasePath()].map(file => fs.existsSync(file))).toEqual([false, false, false]);
});

test('dirty tracked candidate invalidates earlier receipt without constructing a new snapshot', async () => {
  const deps = options(); await ensureFullGate(deps);
  fs.writeFileSync(path.join(root, 'source.js'), 'dirty');
  deps.run.mockClear();
  expect(await ensureFullGate(deps)).toMatchObject({ success: false });
  expect(deps.run).not.toHaveBeenCalled();
  expect(receiptStore(root).read()).toBeNull();
});

test('origin ref or dependency mutation during execution prevents publication', async () => {
  for (const change of ['dependencies', 'base']) {
    const deps = options({ run: async () => {
      if (change === 'dependencies') fs.writeFileSync(path.join(dependencyRoot, 'module'), 'mutated');
      else git('update-ref', '-d', 'refs/remotes/origin/master');
      return [{ id: 'test', status: 'pass' }, { id: 'visual', status: 'pass' }];
    } });
    expect(await ensureFullGate(deps)).toMatchObject({ success: false });
    expect(receiptStore(root).read()).toBeNull();
  }
});

test.each(['source', 'test', 'config', 'dependency', 'mode', 'index'])('snapshot %s mutation rejects all-pass results', async kind => {
  const deps = options({ run: async ({ cwd }) => {
    if (kind === 'mode') fs.chmodSync(path.join(cwd, 'source.js'), 0o755);
    else {
      const name = { source: 'source.js', test: 'test.js', config: 'project.config.js', dependency: 'node_modules/module', index: 'source.js' }[kind];
      fs.writeFileSync(path.join(cwd, name), 'changed');
      if (kind === 'index') execFileSync('git', ['add', '.'], { cwd });
    }
    return [{ id: 'test', status: 'pass' }, { id: 'visual', status: 'pass' }];
  } });
  expect(await ensureFullGate(deps)).toMatchObject({ success: false });
  expect(receiptStore(root).read()).toBeNull();
});

test('staged pass is reusable after committing identical tree without moving comparison base', async () => {
  fs.writeFileSync(path.join(root, 'source.js'), 'candidate'); git('add', '.');
  const deps = options();
  const first = await ensureFullGate(deps);
  expect(first.success).toBe(true);
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'candidate');
  expect(await ensureFullGate(deps)).toMatchObject({ success: true, reused: true, candidateTree: first.candidateTree });
  expect(deps.run).toHaveBeenCalledTimes(1);
});

test('transient original base/config changes cannot affect isolated comparison policy or run checkout hooks', async () => {
  const sentinel = path.join(root, '.local-ci-tmp', 'hook-ran');
  fs.mkdirSync(path.dirname(sentinel));
  const hooks = path.join(root, '.git', 'custom-hooks'); fs.mkdirSync(hooks);
  fs.writeFileSync(path.join(hooks, 'post-checkout'), `#!/bin/sh\ntouch '${sentinel}'\n`, { mode: 0o755 });
  git('config', 'core.hooksPath', hooks);
  fs.writeFileSync(path.join(root, 'source.js'), 'new'); git('add', '.');
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'new');
  const originalBase = git('rev-parse', 'origin/master').trim();
  const deps = options({ run: async ({ cwd, candidate }) => {
    git('update-ref', 'refs/remotes/origin/master', 'HEAD');
    expect(execFileSync('git', ['rev-parse', 'origin/master'], { cwd, encoding: 'utf8' }).trim()).toBe(candidate.comparisonBase);
    expect(fs.lstatSync(path.join(cwd, '.git')).isDirectory()).toBe(true);
    expect(execFileSync('git', ['config', 'core.hooksPath'], { cwd, encoding: 'utf8' }).trim()).toBe('/dev/null');
    expect(fs.existsSync(sentinel)).toBe(false);
    git('update-ref', 'refs/remotes/origin/master', originalBase);
    return [{ id: 'test', status: 'pass' }, { id: 'visual', status: 'pass' }];
  } });
  expect(await ensureFullGate(deps)).toMatchObject({ success: true });
  expect(fs.existsSync(sentinel)).toBe(false);
});

// Only a tiny synthetic stage is executed: never recurse into repository CI.
function installSnapshotRunnerFixture(commandOrCommands) {
  const directory = path.join(root, 'scripts', 'local-ci'); fs.mkdirSync(directory, { recursive: true });
  for (const name of ['snapshot-runner.js', 'lane-runner.js', 'stage-runner.js', 'process-runner.js', 'scratch-env.js', 'gate-evidence.js', 'flake-ledger.js', 'jest-suite-timings.js']) {
    fs.copyFileSync(path.join(__dirname, '../scripts/local-ci', name), path.join(directory, name));
  }
  fs.writeFileSync(path.join(directory, 'preflight.js'), 'module.exports = {runTier1Checks: () => ({ok:true}), describeTier1Failure: () => "failed"};');
  writeFixtureManifest(commandOrCommands);
  git('add', '.');
}
function writeFixtureManifest(commandOrCommands) {
  const commands = Array.isArray(commandOrCommands) ? commandOrCommands : [commandOrCommands];
  const stageOrder = [...new Set(commands.map(command => command.stage))];
  // Runtime function strings may contain coverage instrumentation and its private
  // closures. Copy pristine repository source, then select only the tiny fixture.
  const source = fs.readFileSync(path.join(__dirname, '../scripts/local-ci/command-manifest.js'), 'utf8');
  fs.writeFileSync(path.join(root, 'scripts/local-ci/command-manifest.js'), source + `
const fixtureCommands = ${JSON.stringify(commands)};
module.exports = { ...module.exports, STAGE_ORDER: ${JSON.stringify(stageOrder)}, ALL_STAGE_COMMANDS: fixtureCommands,
commandsForStage: stage => fixtureCommands.filter(command => command.stage === stage), isBlocking: () => true };
`);
}

test('already-loaded coordinator executes newly staged manifest and runner modules from private snapshot', async () => {
  const oldCommand = { id: 'old-policy', stage: 'fixture', run: { cmd: 'node', args: ['-e', 'process.exit(1)'] } };
  installSnapshotRunnerFixture(oldCommand);
  // Simulate an origin module cached before the caller stages a policy change.
  require(path.join(root, 'scripts/local-ci/command-manifest.js'));
  // A stale origin stage module must not run either: the snapshot module is
  // staged only after coordinator load and is required by the fresh child.
  require(path.join(root, 'scripts/local-ci/stage-runner.js'));
  const newCommand = { id: 'new-policy', stage: 'fixture', run: { cmd: 'node', args: ['-e', 'process.exit(0)'] } };
  writeFixtureManifest(newCommand); git('add', '.');
  const result = await ensureFullGate({ cwd: root, capture });
  expect(result).toMatchObject({ success: true, reused: false });
  const receipt = receiptStore(root).read();
  expect(receipt.commands).toHaveLength(1);
  expect(JSON.parse(receipt.commands[0].id)).toMatchObject(newCommand);
  const snapshot = jest.fn(createCandidateSnapshot);
  expect(await ensureFullGate({ cwd: root, capture, snapshot })).toMatchObject({ success: true, reused: true });
  expect(snapshot).not.toHaveBeenCalled();
});

test('origin PATH cannot replace the controlled own-node subprocess', async () => {
  installSnapshotRunnerFixture({ id: 'proof', stage: 'fixture', run: { cmd: 'node', args: ['-e', 'process.exit(0)'] } });
  const bin = path.join(root, '.local-ci-tmp', 'node_modules', '.bin'); fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(bin, 'node'), '#!/bin/sh\nexit 99\n', { mode: 0o755 });
  const result = await ensureFullGate({ cwd: root, capture, env: { PATH: bin + path.delimiter + process.env.PATH } });
  expect(result).toMatchObject({ success: true });
  fs.writeFileSync(path.join(toolRoot, 'bin/node'), '#!/bin/sh\nexit 98\n', { mode: 0o755 });
  expect(await ensureFullGate({ cwd: root, capture })).toMatchObject({ success: false });
});

test('origin-only npm bin cannot satisfy a missing snapshot tool; snapshot-local package bin can', async () => {
  // No system npm search directories: the explicit launcher must actually run npm.
  expect(execFileSync(path.join(toolRoot, 'bin/npm'), ['--version'], {
    env: { PATH: path.join(toolRoot, 'bin') }, encoding: 'utf8'
  }).trim()).toMatch(/^\d+\.\d+\.\d+/);
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ scripts: { proof: 'snapshot-proof-tool' } }));
  installSnapshotRunnerFixture({ id: 'npm-proof', stage: 'fixture', run: { cmd: 'npm', args: ['run', 'proof'] } });
  const originBin = path.join(root, '.local-ci-tmp', 'origin-tools', 'node_modules', '.bin');
  fs.mkdirSync(originBin, { recursive: true });
  fs.writeFileSync(path.join(originBin, 'snapshot-proof-tool'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  const env = { PATH: originBin + path.delimiter + process.env.PATH };
  const missing = await ensureFullGate({ cwd: root, capture, env });
  expect(missing).toMatchObject({ success: false });
  const evidence = JSON.parse(fs.readFileSync(path.join(missing.evidencePath, 'summary.json'), 'utf8'));
  expect(evidence.commands).toEqual([expect.objectContaining({ status: 'fail' })]); // A real npm exit, not spawn error.
  expect(receiptStore(root).read()).toBeNull();
  const localBin = path.join(dependencyRoot, '.bin'); fs.mkdirSync(localBin);
  fs.writeFileSync(path.join(localBin, 'snapshot-proof-tool'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  expect(await ensureFullGate({ cwd: root, capture, env })).toMatchObject({ success: true });
});

test('snapshot execution has no origin ancestry and no inherited Node injection or external HOME', async () => {
  const command = { id: 'environment-proof', stage: 'fixture', run: { cmd: 'node', args: ['-e', `
const path = require('path');
if (process.cwd().startsWith(${JSON.stringify(root)} + path.sep)) process.exit(1);
if (process.env.NODE_OPTIONS || process.env.NODE_PATH || process.env.CI !== '1') process.exit(2);
if (!process.env.HOME.startsWith(path.dirname(process.cwd()) + path.sep) || process.env.HOME.startsWith(process.cwd() + path.sep)) process.exit(3);
for (const key of ['XDG_CONFIG_HOME', 'XDG_CACHE_HOME', 'XDG_DATA_HOME', 'npm_config_cache', 'PYTHONPYCACHEPREFIX']) {
  if (!process.env[key].startsWith(process.env.HOME + path.sep)) process.exit(4);
}
for (const key of ['npm_config_userconfig', 'npm_config_globalconfig']) {
  if (!process.env[key].startsWith(process.env.HOME + path.sep) || require('fs').readFileSync(process.env[key], 'utf8')) process.exit(5);
}
if (process.env.npm_config_userconfig === process.env.npm_config_globalconfig) process.exit(5);
if (process.env.PLAYWRIGHT_BROWSERS_PATH !== ${JSON.stringify(path.join(toolRoot, 'browsers'))}) process.exit(6);
`] } };
  installSnapshotRunnerFixture(command);
  expect(await ensureFullGate({ cwd: root, capture, env: { PATH: process.env.PATH, NODE_OPTIONS: '--require=/private' } }))
    .toMatchObject({ success: true });
});

test('origin dependency changes are irrelevant; controlled tool bytes miss and toolset mutation during a run rejects publication', async () => {
  const deps = options();
  expect(await ensureFullGate(deps)).toMatchObject({ success: true, reused: false });
  fs.writeFileSync(path.join(root, 'node_modules/module'), 'origin changed');
  expect(await ensureFullGate(deps)).toMatchObject({ success: true, reused: true });
  fs.appendFileSync(path.join(toolRoot, 'bin/node'), '# changed\n');
  expect(await ensureFullGate(deps)).toMatchObject({ success: true, reused: false, receiptDrift: ['toolchain'] });
  deps.run.mockImplementation(async () => {
    fs.appendFileSync(path.join(toolRoot, 'bin/node'), '# during run\n');
    return [{ id: 'test', status: 'pass' }, { id: 'visual', status: 'pass' }];
  });
  expect(await ensureFullGate({ ...deps, force: true })).toMatchObject({ success: false, drift: ['toolchain'], error: expect.stringContaining('Changed components: toolchain') });
  expect(receiptStore(root).read()).toBeNull();
});

test('real mini-stage staged-to-commit hit retains fingerprint and does not copy dependencies', async () => {
  installSnapshotRunnerFixture({ id: 'tiny', stage: 'fixture', run: { cmd: 'node', args: ['-e', 'process.exit(0)'] } });
  const snapshot = jest.fn(createCandidateSnapshot), deps = { cwd: root, capture, snapshot };
  const first = await ensureFullGate(deps);
  expect(first).toMatchObject({ success: true, reused: false, fingerprint: expect.any(String) });
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'candidate');
  const cp = jest.spyOn(fs, 'cpSync');
  try {
    expect(await ensureFullGate(deps)).toMatchObject({ success: true, reused: true, fingerprint: first.fingerprint, candidateTree: first.candidateTree });
    expect(cp).not.toHaveBeenCalled();
    expect(snapshot).toHaveBeenCalledTimes(1);
  } finally { cp.mockRestore(); }
});

test('snapshot CI environment disables existing-server reuse in authoritative Playwright config', async () => {
  fs.copyFileSync(path.join(__dirname, '../playwright.config.js'), path.join(root, 'playwright.config.js'));
  const fixture = path.join(dependencyRoot, '@playwright/test'); fs.mkdirSync(fixture, { recursive: true });
  fs.writeFileSync(path.join(fixture, 'index.js'), 'exports.defineConfig = value => value; exports.devices = { "Desktop Chrome": {} };');
  installSnapshotRunnerFixture({ id: 'server-policy', stage: 'fixture', run: { cmd: 'node', args: ['-e', `
const config = require('./playwright.config');
if (process.env.CI !== '1' || config.webServer.reuseExistingServer !== false) process.exit(1);
if (!config.webServer.command.includes(process.cwd()) || config.webServer.command.includes(${JSON.stringify(root)})) process.exit(2);
`] } });
  expect(await ensureFullGate({ cwd: root, capture, env: { CI: '', PATH: process.env.PATH } })).toMatchObject({ success: true });
});

test('Python stage uses snapshot imports and private pycache rather than inherited Python paths', async () => {
  installSnapshotRunnerFixture({ id: 'python-environment', stage: 'python', run: { cmd: 'node', args: ['-e', `
if (process.env.PYTHONPATH !== process.cwd()) process.exit(1);
if (!process.env.PYTHONPYCACHEPREFIX.startsWith(process.env.HOME + '/')) process.exit(2);
if (process.env.PYTHONNOUSERSITE !== '1' || process.env.PYTHONDONTWRITEBYTECODE !== '1') process.exit(3);
`] } });
  expect(await ensureFullGate({ cwd: root, capture, env: { PATH: process.env.PATH, PYTHONPATH: root } })).toMatchObject({ success: true });
});

test('captured ruff directory admits private venv bin without admitting arbitrary PATH additions', () => {
  const candidate = capture({ cwd: root });
  candidate.execution.python = path.join(toolRoot, 'bin/python');
  candidate.execution.ruff = path.join(toolRoot, 'venv/bin/ruff');
  candidate.environment.PATH = `${toolRoot}/bin:${toolRoot}/venv/bin:/usr/bin:/bin`;
  const snapshot = createCandidateSnapshot({ cwd: root, candidate });
  try {
    expect(snapshotEnvironment(candidate, root, snapshot.cwd).PATH).toBe(candidate.environment.PATH);
    candidate.environment.PATH += ':' + root;
    expect(() => snapshotEnvironment(candidate, root, snapshot.cwd)).toThrow('Uncaptured');
  } finally { snapshot.cleanup(); }
});

test('actual Jiti config loading disables only disk cache, ignores hostile overrides and leaves dependencies unchanged', () => {
  const candidate = capture({ cwd: root });
  const hostile = path.join(root, '.local-ci-tmp/hostile-cache');
  Object.assign(candidate.environment, { JITI_FS_CACHE: hostile, JITI_CACHE: hostile, JITI_MODULE_CACHE: 'false', JITI_DEBUG: '1' });
  const snapshot = createCandidateSnapshot({ cwd: root, candidate });
  try {
    const env = snapshotEnvironment(candidate, root, snapshot.cwd);
    expect(Object.keys(env).filter(key => key.startsWith('JITI_'))).toEqual(['JITI_FS_CACHE']);
    expect(env.JITI_FS_CACHE).toBe('false');
    const config = path.join(snapshot.cwd, '.local-ci-tmp/fixture.config.ts');
    fs.mkdirSync(path.dirname(config), { recursive: true });
    const contents = 'const value: number = 42; export default { value };';
    fs.writeFileSync(config, contents);
    // Jiti is a declared Knip dependency, not a new direct project dependency.
    const knipRequire = createRequire(require.resolve('knip'));
    const jiti = knipRequire.resolve('jiti');
    const before = dependencyFingerprint(path.join(snapshot.cwd, 'node_modules'));
    const result = execFileSync(candidate.execution.node, ['-e',
      'const {createJiti}=require(process.argv[1]); const jiti=createJiti(process.cwd(),{tryNative:false}); jiti.import(process.argv[2],{default:true}).then(config=>console.log(JSON.stringify(config)));',
      jiti, config], { cwd: snapshot.cwd, env, encoding: 'utf8' });
    expect(JSON.parse(result)).toEqual({ value: 42 });
    expect(fs.readFileSync(config, 'utf8')).toBe(contents);
    expect(fs.existsSync(hostile)).toBe(false);
    expect(fs.existsSync(path.join(snapshot.cwd, 'node_modules/.cache'))).toBe(false);
    expect(dependencyFingerprint(path.join(snapshot.cwd, 'node_modules'))).toBe(before);
    snapshot.verify();
  } finally { snapshot.cleanup(); }
});

test('coordinator-bound real generated Python launcher imports tiny candidate vision rather than origin-only code', async () => {
  const launcher = path.join(toolRoot, 'bin/python3');
  fs.writeFileSync(launcher, pythonLauncher('/usr/bin/python3', 'python3'), { mode: 0o700 });
  fs.mkdirSync(path.join(root, 'vision')); fs.writeFileSync(path.join(root, 'vision/__init__.py'), 'VALUE = "snapshot"\n');
  fs.writeFileSync(path.join(root, 'node_modules/origin_only.py'), 'VALUE = "origin"\n');
  installSnapshotRunnerFixture({ id: 'vision-import', stage: 'python', run: { cmd: 'python3', args: ['-B', '-c',
    'import vision,os,sys,importlib.util; assert vision.VALUE=="snapshot"; assert sys.flags.isolated; assert importlib.util.find_spec("origin_only") is None; assert "PYTHONPATH" not in os.environ'] } });
  const result = await ensureFullGate({ cwd: root, capture, env: { PATH: process.env.PATH, PYTHONPATH: path.join(root, 'node_modules'), EX02_PYTHON_SNAPSHOT: '/untrusted' } });
  if (!result.success) console.log(`LOCAL_CI_PYTHON_VISION_FAILURE ${JSON.stringify(projectPythonFailureDiagnostic(result))}`);
  expect(result).toMatchObject({ success: true });
});

test('Python failure diagnostic projection excludes raw errors, paths, tokens, and untrusted command identities', () => {
  const privatePath = '/private/fixture/secret-path';
  const token = 'credential-token-sentinel';
  const serializedCommand = JSON.stringify({ cmd: 'python3', args: ['-c', token, privatePath] });
  const projection = projectPythonFailureDiagnostic({
    success: false,
    error: `Unexpected Python error ${privatePath} ${token} ${serializedCommand}`,
    drift: ['source-bytes', privatePath, serializedCommand],
    receiptDrift: ['toolchain', serializedCommand],
    cleanupUnknown: true,
    evidencePath: `${privatePath}/evidence`,
    runId: token,
    failureSummary: {
      outcome: 'failed', command: serializedCommand, candidate: privatePath, artifacts: [privatePath],
      commands: [
        { id: 'vision-import', status: 'fail', exitCode: 17, signal: 'SIGTERM', argv: [token, privatePath] },
        { id: serializedCommand, status: 'error', exitCode: 99, signal: 'SIGKILL', command: token }
      ]
    }
  });
  expect(projection).toEqual({
    success: false,
    errorPresent: true,
    errorCategory: 'unknown',
    errorSha256: expect.stringMatching(/^[a-f0-9]{64}$/),
    drift: ['source-bytes'],
    receiptDrift: ['toolchain'],
    cleanupUnknown: true,
    failureOutcome: 'failed',
    pythonCommand: { id: 'vision-import', status: 'fail', exitCode: 17, signal: 'SIGTERM' }
  });
  const encoded = JSON.stringify(projection);
  for (const sentinel of [privatePath, token, serializedCommand, 'argv', 'evidencePath', 'runId', 'candidate']) {
    expect(encoded).not.toContain(sentinel);
  }
  expect(projectPythonFailureDiagnostic({ error: 'Full gate cleanup unconfirmed.' }).errorCategory)
    .toBe('cleanup-unconfirmed');
  expect(projectPythonFailureDiagnostic({ failureSummary: { commands: [
    { id: serializedCommand, status: 'error', exitCode: 99, signal: 'SIGKILL' }
  ] } }).pythonCommand).toEqual({ id: 'unknown', status: 'unknown', exitCode: null, signal: null });
});

test('failed browser evidence is retained before snapshot removal without publishing acceptance', async () => {
  let checkout;
  const deps = options({ run: async ({ cwd }) => {
    checkout = cwd;
    fs.mkdirSync(path.join(cwd, 'test-results/case'), { recursive: true });
    fs.writeFileSync(path.join(cwd, 'test-results/case/test-failed-1.png'), 'fixture image');
    return [{ id: 'test', status: 'pass', durationMs: 4 }, { id: 'visual', status: 'fail', durationMs: 9 }];
  } });
  const result = await ensureFullGate(deps);
  expect(result.success).toBe(false);
  expect(fs.existsSync(checkout)).toBe(false);
  expect(fs.readFileSync(path.join(result.evidencePath, 'test-results/case/test-failed-1.png'), 'utf8')).toBe('fixture image');
  expect(JSON.parse(fs.readFileSync(path.join(result.evidencePath, 'summary.json'))).commands[1].durationMs).toBe(9);
  expect(receiptStore(root).read()).toBeNull();
});

test.each([
  ['browser', ['test-arcadia-browser', 'test-evergreen-browser', 'test-evergreen-owner-browser'], 'trace.zip', 1],
  ['visual', ['test-visual', 'test-arcadia-visual', 'test-evergreen-visual', 'test-settings-visual'], 'panel-diff.png', 2]
])('real %s siblings overlap, isolate TMPDIR and same-named artifacts, and block acceptance on failure', async (stage, ids, artifact, failIndex) => {
  const handshakeDir = fs.mkdtempSync(path.join(os.tmpdir(), `gate-${stage}-handshake-`));
  try {
    fs.appendFileSync(path.join(root, '.gitignore'), 'test-results/\n');
    installSnapshotRunnerFixture(ids.map((id, index) => ({ id, stage, run: { cmd: 'node', args: ['-e', `
      const fs = require('fs'), path = require('path');
      const handshake = ${JSON.stringify(handshakeDir)}, expected = ${JSON.stringify(ids)}, id = ${JSON.stringify(id)};
      fs.writeFileSync(path.join(handshake, id + '.started'), '1');
      const start = Date.now();
      while (!expected.every(name => fs.existsSync(path.join(handshake, name + '.started')))) {
        if (Date.now() - start > 10000) process.exit(2);
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
      }
      const dir = process.argv[1].slice('--output='.length);
      fs.mkdirSync(dir + '/case', { recursive: true });
      fs.writeFileSync(dir + '/case/' + ${JSON.stringify(artifact)}, path.basename(process.env.TMPDIR));
      process.exitCode = ${index === failIndex ? 1 : 0};
    `, '--', '--output=test-results/' + id] } })));
    const result = await ensureFullGate({ cwd: root, capture });
    expect(result.success).toBe(false);
    expect(receiptStore(root).read()).toBeNull();
    const evidence = path.join(result.evidencePath, '.local-ci-tmp/gate-browser-evidence');
    expect(ids.map(id => fs.readFileSync(path.join(evidence, id, 'test-results/case', artifact), 'utf8'))).toEqual(ids);
    const summary = JSON.parse(fs.readFileSync(path.join(result.evidencePath, 'summary.json')));
    expect(summary.commands.map(item => JSON.parse(item.id).id)).toEqual(ids);
    expect(summary.commands.map(item => item.status)).toEqual(ids.map((_, index) => index === failIndex ? 'fail' : 'pass'));
  } finally { fs.rmSync(handshakeDir, { recursive: true, force: true }); }
});

test('same visual stage preserves failed A artifacts before passing B replaces shared output', async () => {
  installSnapshotRunnerFixture({ id: 'visual-a', stage: 'visual', run: { cmd: 'node', args: ['-e',
    'const fs=require("fs");fs.mkdirSync("test-results/a",{recursive:true});fs.writeFileSync("test-results/a/test-failed-1.png","A screenshot");fs.writeFileSync("test-results/a/trace.zip","A trace");process.exit(1);'] } });
  fs.appendFileSync(path.join(root, '.gitignore'), 'test-results/\n');
  fs.appendFileSync(path.join(root, 'scripts/local-ci/command-manifest.js'), `
module.exports.ALL_STAGE_COMMANDS.push({id:'visual-b',stage:'visual',run:{cmd:'node',args:['-e',
'const fs=require("fs");fs.rmSync("test-results",{recursive:true});fs.mkdirSync("test-results/b",{recursive:true});fs.writeFileSync("test-results/b/trace.zip","B trace");']}});
`);
  git('add', '.');
  let checkout;
  const snapshot = options => { const value = createCandidateSnapshot(options); checkout = value.cwd; return value; };
  const result = await ensureFullGate({ cwd: root, capture, snapshot });
  expect(result.success).toBe(false);
  expect(fs.existsSync(checkout)).toBe(false);
  expect(receiptStore(root).read()).toBeNull();
  const artifact = relative => fs.readFileSync(path.join(result.evidencePath, '.local-ci-tmp/gate-browser-evidence', relative), 'utf8');
  expect(artifact('visual-a/test-results/a/test-failed-1.png')).toBe('A screenshot');
  expect(artifact('visual-a/test-results/a/trace.zip')).toBe('A trace');
  expect(artifact('visual-b/test-results/b/trace.zip')).toBe('B trace');
  const summary = JSON.parse(fs.readFileSync(path.join(result.evidencePath, 'summary.json')));
  expect(summary.commands.map(command => [JSON.parse(command.id).id, command.status])).toEqual([['visual-a', 'fail'], ['visual-b', 'pass']]);
  expect(summary.commands.every(command => Number.isSafeInteger(command.durationMs) && command.durationMs >= 0)).toBe(true);
});

test('real runner retains Node map before later coverage overwrite and reports measured command durations', async () => {
  fs.appendFileSync(path.join(root, '.gitignore'), 'coverage/\n');
  installSnapshotRunnerFixture({ id: 'test', stage: 'fixture', run: { cmd: 'node', args: ['-e',
    'const fs=require("fs");fs.mkdirSync("coverage");fs.writeFileSync("coverage/coverage-final.json",JSON.stringify({node:true}));fs.writeFileSync("coverage/node-policy.json",JSON.stringify({pass:true}));'] } });
  const manifest = path.join(root, 'scripts/local-ci/command-manifest.js');
  fs.appendFileSync(manifest, '\nmodule.exports.ALL_STAGE_COMMANDS.push({id:"frontend",stage:"fixture",run:{cmd:"node",args:["-e",\'require("fs").writeFileSync("coverage/coverage-final.json", JSON.stringify({frontend:true}))\']}});');
  git('add', '.');
  const result = await ensureFullGate({ cwd: root, capture });
  expect(result.success).toBe(true);
  const saved = name => JSON.parse(fs.readFileSync(path.join(result.evidencePath, name)));
  expect(saved('.local-ci-tmp/gate-node-evidence/coverage-final.json')).toEqual({ node: true });
  expect(saved('coverage/coverage-final.json')).toEqual({ frontend: true });
  const summary = saved('summary.json');
  expect(summary.commands).toHaveLength(2);
  expect(summary.commands.every(command => Number.isSafeInteger(command.durationMs) && command.durationMs >= 0)).toBe(true);
});

test('artifact retention failure blocks an all-pass receipt and records fallback failure summary', async () => {
  const result = await ensureFullGate(options({ run: async ({ cwd }) => {
    fs.mkdirSync(path.join(cwd, 'test-results'));
    fs.symlinkSync(path.join(root, 'source.js'), path.join(cwd, 'test-results/trace.zip'));
    return [{ id: 'test', status: 'pass' }, { id: 'visual', status: 'pass' }];
  } }));
  expect(result.success).toBe(false);
  expect(receiptStore(root).read()).toBeNull();
  expect(JSON.parse(fs.readFileSync(path.join(result.evidencePath, 'summary.json')))).toMatchObject({ status: 'failed', retentionFailed: true });
});

test('real snapshot design check requires explicit assertion but still rejects inline controls', async () => {
  installSnapshotRunnerFixture({ id: 'design', stage: 'fixture', run: { cmd: 'node', args: ['scripts/check-design-drift.js'] } });
  fs.copyFileSync(path.join(__dirname, '../scripts/check-design-drift.js'), path.join(root, 'scripts/check-design-drift.js'));
  fs.writeFileSync(path.join(root, 'scripts/build-html.js'), 'exports.HTML_DIR = "public/html";');
  fs.mkdirSync(path.join(root, 'public'), { recursive: true });
  fs.writeFileSync(path.join(root, 'public/example.css'), '.fixture { color: red; }\n');
  git('add', '.');
  expect(await ensureFullGate({ cwd: root, capture, env: {} })).toMatchObject({ success: false });
  expect(await ensureFullGate({ cwd: root, capture, env: { DESIGN_REVIEWED: '1' } })).toMatchObject({ success: true });
  fs.mkdirSync(path.join(root, 'public/html'), { recursive: true });
  fs.writeFileSync(path.join(root, 'public/html/control.html'), '<input style="padding: 2px">'); git('add', '.');
  expect(await ensureFullGate({ cwd: root, capture, env: { DESIGN_REVIEWED: '1' } })).toMatchObject({ success: false });
});

test('two early-lane fixture commands run concurrently in real snapshot and publish receipt in canonical order', async () => {
  const handshakeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gate-handshake-'));
  const cmdNode = {
    id: 'cmd-node',
    stage: 'node',
    run: {
      cmd: 'node',
      args: ['-e', `
const fs = require('fs');
const path = require('path');
const dir = ${JSON.stringify(handshakeDir)};
fs.writeFileSync(path.join(dir, 'node.started'), '1');
const start = Date.now();
while (!fs.existsSync(path.join(dir, 'frontend.started'))) {
  if (Date.now() - start > 10000) process.exit(1);
  const buf = new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(buf, 0, 0, 10);
}
fs.writeFileSync(path.join(dir, 'node.overlap'), '1');
process.exit(0);
`]
    }
  };
  const cmdFrontend = {
    id: 'cmd-frontend',
    stage: 'frontend',
    run: {
      cmd: 'node',
      args: ['-e', `
const fs = require('fs');
const path = require('path');
const dir = ${JSON.stringify(handshakeDir)};
fs.writeFileSync(path.join(dir, 'frontend.started'), '1');
const start = Date.now();
while (!fs.existsSync(path.join(dir, 'node.started'))) {
  if (Date.now() - start > 10000) process.exit(1);
  const buf = new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(buf, 0, 0, 10);
}
fs.writeFileSync(path.join(dir, 'frontend.overlap'), '1');
process.exit(0);
`]
    }
  };
  try {
    installSnapshotRunnerFixture([cmdNode, cmdFrontend]);
    const result = await ensureFullGate({ cwd: root, capture });
    expect(result).toMatchObject({ success: true, reused: false });
    expect(fs.existsSync(path.join(handshakeDir, 'node.overlap'))).toBe(true);
    expect(fs.existsSync(path.join(handshakeDir, 'frontend.overlap'))).toBe(true);
    const receipt = receiptStore(root).read();
    expect(receipt).not.toBeNull();
    expect(receipt.commands.map(c => JSON.parse(c.id).id)).toEqual(['cmd-node', 'cmd-frontend']);
  } finally {
    fs.rmSync(handshakeDir, { recursive: true, force: true });
  }
});

test('failure in one early lane while another is running fails gate without receipt and retains failure summary', async () => {
  const handshakeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gate-handshake-'));
  const cmdFailing = {
    id: 'cmd-failing',
    stage: 'node',
    run: {
      cmd: 'node',
      args: ['-e', `
const fs = require('fs');
const path = require('path');
const dir = ${JSON.stringify(handshakeDir)};
const start = Date.now();
while (!fs.existsSync(path.join(dir, 'running.started'))) {
  if (Date.now() - start > 10000) process.exit(2);
  const buf = new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(buf, 0, 0, 10);
}
fs.writeFileSync(path.join(dir, 'failing.exiting'), '1');
process.exit(1);
`]
    }
  };
  const cmdRunning = {
    id: 'cmd-running',
    stage: 'frontend',
    run: {
      cmd: 'node',
      args: ['-e', `
const fs = require('fs');
const path = require('path');
const dir = ${JSON.stringify(handshakeDir)};
fs.writeFileSync(path.join(dir, 'running.started'), '1');
const start = Date.now();
while (!fs.existsSync(path.join(dir, 'failing.exiting'))) {
  if (Date.now() - start > 10000) process.exit(2);
  const buf = new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(buf, 0, 0, 10);
}
process.exit(0);
`]
    }
  };
  try {
    installSnapshotRunnerFixture([cmdFailing, cmdRunning]);
    const result = await ensureFullGate({ cwd: root, capture });
    expect(result.success).toBe(false);
    expect(receiptStore(root).read()).toBeNull();
    const summary = JSON.parse(fs.readFileSync(path.join(result.evidencePath, 'summary.json'), 'utf8'));
    expect(summary.commands.map(c => [JSON.parse(c.id).id, c.status])).toEqual([['cmd-failing', 'fail'], ['cmd-running', 'pass']]);
    expect(summary.status).toBe('failed');
  } finally {
    fs.rmSync(handshakeDir, { recursive: true, force: true });
  }
});

test('runner kills its process group on onCommandEnd progress failure terminating running sibling process', async () => {
  const handshakeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gate-handshake-'));
  const pidFile = path.join(handshakeDir, 'sleeper.pid');
  const siblingCommand = {
    id: 'sibling-sleeper',
    stage: 'frontend',
    run: {
      cmd: 'node',
      args: ['-e', `
const fs = require('fs');
fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
const buf = new Int32Array(new SharedArrayBuffer(4));
Atomics.wait(buf, 0, 0, 60000);
process.exit(0);
`]
    }
  };
  const triggerCommand = {
    id: 'trigger-command',
    stage: 'node',
    run: {
      cmd: 'node',
      args: ['-e', `
const fs = require('fs');
const start = Date.now();
while (!fs.existsSync(${JSON.stringify(pidFile)})) {
  if (Date.now() - start > 10000) process.exit(1);
  const buf = new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(buf, 0, 0, 10);
}
process.exit(0);
`]
    }
  };
  installSnapshotRunnerFixture([triggerCommand, siblingCommand]);
  const snapshot = options => {
    const value = createCandidateSnapshot(options);
    fs.mkdirSync(path.join(value.cwd, '.local-ci-tmp/gate-progress.json'), { recursive: true });
    return value;
  };
  let pid;
  try {
    const result = await ensureFullGate({ cwd: root, capture, snapshot });
    expect(result.success).toBe(false);
    expect(receiptStore(root).read()).toBeNull();
    expect(fs.existsSync(pidFile)).toBe(true);
    pid = Number(fs.readFileSync(pidFile, 'utf8'));
    expect(pid).toBeGreaterThan(0);
    let dead = false;
    try {
      process.kill(pid, 0);
    } catch (err) {
      if (err.code === 'ESRCH') dead = true;
    }
    expect(dead).toBe(true);
  } finally {
    if (pid) {
      try { process.kill(pid, 'SIGKILL'); } catch (_) {}
    }
    fs.rmSync(handshakeDir, { recursive: true, force: true });
  }
});

test('real SIGKILL reuse-verification child preserves existing receipt bytes and returns failure', async () => {
  const deps = options();
  const first = await ensureFullGate(deps);
  expect(first).toMatchObject({ success: true, reused: false });
  const publishedReceipt = receiptStore(root).read();
  expect(publishedReceipt).not.toBeNull();

  const { spawn } = require('child_process');
  let killed = false;
  let verificationChild;
  const abortController = new AbortController();

  const customCapture = jest.fn(opts => {
    const candidate = capture(opts);
    if (customCapture.mock.calls.length === 2) {
      // During reuse candidate verification, spawn a real child and SIGKILL it
      verificationChild = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000);'], { stdio: 'ignore' });
      verificationChild.kill('SIGKILL');
      killed = true;
      abortController.abort();
    }
    return candidate;
  });

  const second = await ensureFullGate({
    ...deps,
    capture: customCapture,
    signal: abortController.signal
  });

  expect(killed).toBe(true);
  expect(second.success).toBe(false);
  // Interrupted verification preserves current receipt bytes
  expect(receiptStore(root).read()).toEqual(publishedReceipt);
  if (verificationChild) {
    try { verificationChild.kill('SIGKILL'); } catch (_) {}
  }
});

test('abort signal received right before return refuses acceptance and preserves receipt bytes', async () => {
  const deps = options();
  const first = await ensureFullGate(deps);
  expect(first).toMatchObject({ success: true, reused: false });
  const publishedReceipt = receiptStore(root).read();
  expect(publishedReceipt).not.toBeNull();

  const abortController = new AbortController();
  const customCapture = jest.fn(opts => {
    const candidate = capture(opts);
    if (customCapture.mock.calls.length === 2) {
      // Abort right during reverification before return
      abortController.abort();
    }
    return candidate;
  });

  const second = await ensureFullGate({
    ...deps,
    capture: customCapture,
    signal: abortController.signal
  });

  expect(second.success).toBe(false);
  expect(receiptStore(root).read()).toEqual(publishedReceipt);
});

test('validateCandidate callback is invoked after initial capture and callback failure refuses full gate', async () => {
  const deps = options();
  let callbackCandidate = null;
  const validateCandidate = jest.fn(async candidate => {
    callbackCandidate = candidate;
    throw new Error('validateCandidate refused candidate');
  });

  const result = await ensureFullGate({
    ...deps,
    validateCandidate
  });

  expect(validateCandidate).toHaveBeenCalledTimes(1);
  expect(callbackCandidate).not.toBeNull();
  expect(result.success).toBe(false);
  expect(result.error).toContain('validateCandidate refused candidate');
  expect(deps.run).not.toHaveBeenCalled();
});

test('force revokes receipt under lock and new-run failure never restores receipt', async () => {
  const deps = options();
  const first = await ensureFullGate(deps);
  expect(first.success).toBe(true);
  expect(receiptStore(root).read()).not.toBeNull();

  deps.run.mockImplementationOnce(async () => {
    // Under lock, prior receipt was already revoked before run
    expect(receiptStore(root).read()).toBeNull();
    throw new Error('command failed');
  });

  const second = await ensureFullGate({ ...deps, force: true });
  expect(second.success).toBe(false);
  // New-run failure never restores previous receipt
  expect(receiptStore(root).read()).toBeNull();
});

test('SAMEBOOT SIGKILL on verifying owner reclaims and reuses receipt without fresh full run', async () => {
  const deps = options();
  const first = await ensureFullGate(deps);
  expect(first).toMatchObject({ success: true, reused: false });
  const publishedReceipt = receiptStore(root).read();
  expect(publishedReceipt).not.toBeNull();
  expect(deps.run).toHaveBeenCalledTimes(1);

  // Spawn a real child that locks in phase verifying on same boot, then kill with SIGKILL
  const { spawn } = require('child_process');
  const script = `
    const { receiptStore } = require(${JSON.stringify(path.resolve(__dirname, '../scripts/local-ci/gate-receipt'))});
    const store = receiptStore(${JSON.stringify(root)});
    const unlock = store.lock();
    process.stdout.write('locked\\n');
    setInterval(() => {}, 1000);
  `;
  const child = spawn(process.execPath, ['-e', script], { stdio: ['ignore', 'pipe', 'inherit'] });
  let output = '';
  await new Promise(resolve => {
    child.stdout.on('data', chunk => {
      output += chunk.toString('utf8');
      if (output.includes('locked\n')) resolve();
    });
  });

  const exitPromise = new Promise(resolve => child.once('exit', resolve));
  child.kill('SIGKILL');
  await exitPromise;

  // New ensureFullGate call should reclaim dead verifying lock and reuse receipt without full run
  const third = await ensureFullGate(deps);
  expect(third).toMatchObject({ success: true, reused: true });
  expect(deps.run).toHaveBeenCalledTimes(1); // No second full run executed
  expect(receiptStore(root).read()).toEqual(publishedReceipt);
});

test('non-owner failure during lock collision does not mutate receipt or run record', async () => {
  const store = receiptStore(root);
  const unlock = store.lock();
  store.setPhase('running');
  const originalRun = {
    version: 1,
    runId: 'c8b4f2c0-1234-4567-89ab-cdef01234567',
    phase: 'running',
    status: 'running',
    startedAt: 1000,
    endedAt: null,
    terminal: false,
    cleanupState: 'running'
  };
  store.recordRun(originalRun, unlock.token);
  store.publish({
    version: 1,
    status: 'passed',
    runId: 'c8b4f2c0-1234-4567-89ab-cdef01234567',
    startedAt: 1000,
    endedAt: 2000,
    bootId: require('../scripts/local-ci/gate-receipt').bootId(),
    commands: [{ id: 'test', status: 'pass' }]
  });

  try {
    // Concurrent non-owner call fails to acquire lock
    const failed = await ensureFullGate(options());
    expect(failed.success).toBe(false);
    expect(failed.error).toContain('already running');

    // Store receipt and run records remain completely unmodified
    expect(store.readRun()).toMatchObject({
      runId: 'c8b4f2c0-1234-4567-89ab-cdef01234567',
      phase: 'running',
      status: 'running',
      terminal: false
    });
    expect(store.read()).not.toBeNull();
  } finally {
    unlock();
  }
});
