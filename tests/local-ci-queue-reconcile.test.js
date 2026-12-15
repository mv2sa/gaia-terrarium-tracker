'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const q = require('../scripts/local-ci/queue/reconcile');
const { CANDIDATE_PIN_KEYS } = require('../scripts/local-ci/queue/state');
const { createQueueStore } = require('../scripts/local-ci/queue/store');

let dir;
const sha = 'a'.repeat(40);
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'queue-reconcile-')); });
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

function submissionDeps() {
  return { resolveCommonDir: () => '/common', checkCoordinatorParity: () => ({ ok: true }),
    readLocalBase: () => sha, readRemoteMaster: async () => ({ ok: true, sha }),
    observeCommittedCandidate: () => Object.fromEntries(CANDIDATE_PIN_KEYS.map(key => [key, key])),
    readSourcePin: () => ({ source: true }), defaultToolRoot: () => path.join(dir, 'tools'),
    hashFile: file => `hash:${file}`, systemTool: name => {
      if (name === 'shellcheck') throw Object.assign(new Error('unavailable'), { code: 'TOOL_UNAVAILABLE' });
      return `/usr/bin/${name}`;
    } };
}
function fixture(worker = null) {
  const store = { status: () => ({ blocked: { requestId: 'target' }, queueHealth: 'blocked' }),
    getRequest: () => ({ checkout: dir, worker }), applyReconcile: jest.fn((id, { beforeCommit }) => {
      beforeCommit({ request: { checkout: dir, worker } }); return 'updated';
    }) };
  const deps = { bootId: () => 'boot', gitDir: () => dir, leasePath: path.join(dir, 'lease'),
    processAlive: () => false, groupAlive: () => false, scanHeavyProcesses: () => ({ status: 'clear' }) };
  return { store, deps };
}

test('coordinator parity compares all files and reports missing or changed files', () => {
  const a = path.join(dir, 'a'), b = path.join(dir, 'b');
  const roots = ['scripts/local-ci/full-gate.js', 'scripts/local-ci/snapshot-runner.js',
    'scripts/local-ci/toolset-prepare.js', 'scripts/local-ci/gate-status.js'];
  const files = [...roots, '.github/local-merge-policy.json', 'scripts/local-ci/lane-runner.js'];
  for (const rel of files) {
    for (const root of [a, b]) {
      fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
      fs.writeFileSync(path.join(root, rel), rel === roots[0] ? "require('./lane-runner')" : 'same');
    }
  }
  expect(q.checkCoordinatorParity({ serviceCheckout: a, checkout: b }).ok).toBe(true);
  fs.writeFileSync(path.join(b, 'scripts/local-ci/lane-runner.js'), 'different');
  expect(q.checkCoordinatorParity({ serviceCheckout: a, checkout: b }).mismatched).toEqual(['scripts/local-ci/lane-runner.js']);
  fs.writeFileSync(path.join(b, 'scripts/local-ci/lane-runner.js'), 'same');
  fs.writeFileSync(path.join(b, 'scripts/local-ci/lane-runner'), 'shadow');
  expect(q.checkCoordinatorParity({ serviceCheckout: a, checkout: b })).toEqual({ ok: false,
    mismatched: ['scripts/local-ci/lane-runner', 'scripts/local-ci/lane-runner.js'] });
  fs.unlinkSync(path.join(b, 'scripts/local-ci/lane-runner'));
  fs.symlinkSync(path.join(b, 'scripts/local-ci/lane-runner.js'), path.join(b, 'scripts/local-ci/lane-runner'));
  expect(q.checkCoordinatorParity({ serviceCheckout: a, checkout: b })).toEqual({ ok: false,
    mismatched: ['scripts/local-ci/lane-runner'] });
  fs.unlinkSync(path.join(b, 'scripts/local-ci/lane-runner'));
  // Same-byte symlinked fixed root, policy file, and intermediate directory all fail closed.
  const external = path.join(dir, 'external-same');
  fs.writeFileSync(external, "require('./lane-runner')");
  fs.unlinkSync(path.join(b, roots[0]));
  fs.symlinkSync(external, path.join(b, roots[0]));
  expect(q.checkCoordinatorParity({ serviceCheckout: a, checkout: b })).toEqual({ ok: false, mismatched: [roots[0]] });
  fs.unlinkSync(path.join(b, roots[0]));
  fs.writeFileSync(path.join(b, roots[0]), "require('./lane-runner')");
  const externalPolicy = path.join(dir, 'external-policy');
  fs.writeFileSync(externalPolicy, 'same');
  fs.unlinkSync(path.join(b, '.github/local-merge-policy.json'));
  fs.symlinkSync(externalPolicy, path.join(b, '.github/local-merge-policy.json'));
  expect(q.checkCoordinatorParity({ serviceCheckout: a, checkout: b })).toEqual({ ok: false,
    mismatched: ['.github/local-merge-policy.json'] });
  fs.unlinkSync(path.join(b, '.github/local-merge-policy.json'));
  fs.writeFileSync(path.join(b, '.github/local-merge-policy.json'), 'same');
  const realDir = path.join(dir, 'real-local-ci');
  fs.renameSync(path.join(b, 'scripts/local-ci'), realDir);
  fs.symlinkSync(realDir, path.join(b, 'scripts/local-ci'));
  expect(q.checkCoordinatorParity({ serviceCheckout: a, checkout: b })).toEqual({ ok: false,
    mismatched: ['scripts/local-ci'] });
  fs.unlinkSync(path.join(b, 'scripts/local-ci'));
  fs.renameSync(realDir, path.join(b, 'scripts/local-ci'));
  fs.unlinkSync(path.join(a, 'scripts/local-ci/lane-runner.js'));
  expect(q.checkCoordinatorParity({ serviceCheckout: a, checkout: b })).toEqual({ ok: false, mismatched: ['scripts/local-ci/lane-runner.js'] });
  for (const rel of ['scripts/local-ci/resource-readiness.js', 'scripts/local-ci/gate-status.js',
    'scripts/local-ci/snapshot-runner.js', 'scripts/local-ci/lane-runner.js', 'scripts/local-ci/toolset-native.js',
    'scripts/local-ci/input-fingerprint.js', '.github/local-merge-policy.json']) expect(q.COORDINATOR_FILES).toContain(rel);
});

test('coordinator parity validates independent musl data without requiring matching pins', () => {
  const a = path.join(dir, 'a'), b = path.join(dir, 'b');
  const native = 'scripts/local-ci/toolset-native.js', pins = 'scripts/local-ci/toolset-native-musl-pins.json';
  const roots = ['scripts/local-ci/full-gate.js', 'scripts/local-ci/snapshot-runner.js',
    'scripts/local-ci/toolset-prepare.js', 'scripts/local-ci/gate-status.js', native, '.github/local-merge-policy.json'];
  const original = fs.readFileSync(path.resolve(__dirname, '..', pins), 'utf8');
  for (const root of [a, b]) {
    for (const rel of roots) {
      fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
      fs.writeFileSync(path.join(root, rel), rel.endsWith('full-gate.js') ? "require('./toolset-native')" : 'same');
    }
    fs.writeFileSync(path.join(root, pins), original, { mode: 0o644 });
    fs.chmodSync(path.join(root, pins), 0o644);
  }
  expect(q.COORDINATOR_FILES).toContain(native);
  expect(q.COORDINATOR_FILES).not.toContain(pins);
  const check = () => q.checkCoordinatorParity({ serviceCheckout: a, checkout: b });
  const target = path.join(b, pins), changed = JSON.parse(original);
  changed.payloads[0].version = '9.9.9';
  fs.writeFileSync(target, JSON.stringify(changed));
  expect(check()).toEqual({ ok: true, mismatched: [] });
  fs.unlinkSync(target);
  expect(check()).toEqual({ ok: false, mismatched: [pins] });
  fs.symlinkSync(path.join(a, pins), target);
  expect(check()).toEqual({ ok: false, mismatched: [pins] });
  fs.unlinkSync(target);
  for (const invalid of ['{', '{}']) {
    fs.writeFileSync(target, invalid, { mode: 0o644 }); fs.chmodSync(target, 0o644);
    expect(check()).toEqual({ ok: false, mismatched: [pins] });
  }
  fs.writeFileSync(target, original); fs.chmodSync(target, 0o664);
  expect(check()).toEqual({ ok: false, mismatched: [pins] });
  fs.chmodSync(target, 0o644);
  fs.writeFileSync(path.join(b, native), 'different');
  expect(check()).toEqual({ ok: false, mismatched: [native] });
});

test('checkout validates permissions and common scope', () => {
  fs.chmodSync(dir, 0o755);
  expect(q.checkCheckout({ checkout: dir, commonDir: '/common', resolveCommonDir: () => '/common' })).toBe(dir);
  expect(() => q.checkCheckout({ checkout: dir, commonDir: '/other', resolveCommonDir: () => '/common' })).toThrow('GAIA_QUEUE_CHECKOUT_SCOPE');
  fs.chmodSync(dir, 0o775);
  expect(() => q.checkCheckout({ checkout: dir, commonDir: '/common' })).toThrow('GAIA_QUEUE_CHECKOUT_UNSAFE');
});

test('remote reads are bound and fail closed', async () => {
  const remote = jest.fn(async () => ({ ref: 'refs/heads/master', object: { type: 'commit', sha } }));
  const factory = jest.fn(() => remote);
  expect(await q.readRemoteMaster({ cwd: dir }, { createReadonlyRemote: factory, home: '/home/test', repository: 'owner/example-repo' })).toEqual({ ok: true, sha });
  expect(factory.mock.calls[0][0]).toMatchObject({ cwd: dir, repository: 'owner/example-repo', allowHistorical: true, home: '/home/test' });
  expect(remote).toHaveBeenCalledWith({ endpoint: 'repos/owner/example-repo/git/ref/heads/master' });
  expect(await q.readRemoteMaster({ cwd: dir }, { createReadonlyRemote: () => async () => ({}), repository: 'owner/example-repo' })).toEqual({ ok: false, code: 'LIVE_BASE_UNAVAILABLE' });
  expect(await q.readRemoteMaster({ cwd: dir }, { createReadonlyRemote: () => { throw new Error('offline'); }, repository: 'owner/example-repo' })).toEqual({ ok: false, code: 'LIVE_BASE_UNAVAILABLE' });
});

test('remote reads use service policy rather than checkout origin', async () => {
  const serviceCheckout = path.join(dir, 'service'), checkout = path.join(dir, 'fork');
  fs.mkdirSync(path.join(serviceCheckout, '.github'), { recursive: true });
  fs.mkdirSync(path.join(checkout, '.git'), { recursive: true });
  fs.writeFileSync(path.join(checkout, '.git', 'config'), '[remote "origin"]\n url = https://example.com/fork/repo\n');
  fs.writeFileSync(path.join(serviceCheckout, '.github', 'local-merge-policy.json'),
    JSON.stringify({ version: 1, repo: 'canonical/project', base: 'master' }));
  const remote = jest.fn(async () => ({ ref: 'refs/heads/master', object: { type: 'commit', sha } }));
  const factory = jest.fn(() => remote);
  expect(await q.readRemoteMaster({ cwd: checkout, serviceCheckout }, { createReadonlyRemote: factory })).toEqual({ ok: true, sha });
  expect(factory.mock.calls[0][0].repository).toBe('canonical/project');
  expect(remote).toHaveBeenCalledWith({ endpoint: 'repos/canonical/project/git/ref/heads/master' });
});

test('worker identity maps process fields', () => {
  expect(q.currentWorkerIdentity({ pid: 42, identity: () => ({ pid: 42, group: 43, start: '5' }), bootId: () => 'boot' }))
    .toEqual({ pid: 42, pgid: 43, startTicks: '5', bootId: 'boot' });
});

test('submission projects pins and checks live and pinned bases', async () => {
  const deps = submissionDeps(), options = { checkout: dir, commonDir: '/common', serviceCheckout: dir };
  const result = await q.inspectCandidateForSubmit({ ...options, designReviewed: true }, deps);
  expect(Object.keys(result.candidatePin)).toEqual(CANDIDATE_PIN_KEYS);
  expect(result.expectedBase).toBe(sha);
  await expect(q.inspectCandidateForSubmit({ ...options, baseMode: 'pinned-base', expectedBase: 'bad' }, deps)).rejects.toThrow('GAIA_QUEUE_BASE_MISMATCH');
  await expect(q.inspectCandidateForSubmit(options, { ...deps, readRemoteMaster: async () => ({ ok: true, sha: 'b'.repeat(40) }) }))
    .rejects.toMatchObject({ code: 'GAIA_QUEUE_LIVE_BASE_STALE' });
  await expect(q.inspectCandidateForSubmit(options, { ...deps, checkCoordinatorParity: () => ({ ok: false, mismatched: ['x'] }) }))
    .rejects.toMatchObject({ code: 'GAIA_QUEUE_COORDINATOR_SKEW', mismatched: ['x'] });
});

test('toolset preparation rejects partial and ready states and hashes inputs', async () => {
  const deps = submissionDeps(), options = { checkout: dir, commonDir: '/common', kind: 'toolset-prepare',
    toolset: { nodeDistribution: '/node.tar', shellcheck: '/shellcheck' } };
  const result = await q.inspectCandidateForSubmit(options, deps);
  expect(result.toolset).toEqual({ nodeDistribution: '/node.tar', nodeDistributionSha256: 'hash:/node.tar',
    shellcheck: { path: '/shellcheck', sha256: 'hash:/shellcheck' }, hadolint: null });
  fs.mkdirSync(path.join(dir, 'tools'));
  fs.mkdirSync(path.join(dir, 'tools', 'node'));
  await expect(q.inspectCandidateForSubmit(options, deps)).rejects.toThrow('GAIA_QUEUE_TOOLSET_RETIRE_REQUIRED');
  fs.writeFileSync(path.join(dir, 'tools', 'ready.json'), '{}');
  deps.resolveGateToolset = jest.fn();
  await expect(q.inspectCandidateForSubmit(options, deps)).rejects.toThrow('GAIA_QUEUE_TOOLSET_ALREADY_READY');
  const ready = await q.inspectCandidateForSubmit({ ...options, kind: 'prepare-and-validate', toolset: null }, deps);
  expect(ready.toolset).toBeNull();
  // Ready-at-submit prepare-and-validate must verify explicitly supplied toolset inputs against ready.json.
  deps.readPrivateJson = () => ({ distribution: { sha256: 'hash:/node.tar' },
    tools: { shellcheck: { sha256: 'hash:/shellcheck' } } });
  const matched = await q.inspectCandidateForSubmit({ ...options, kind: 'prepare-and-validate',
    toolset: { nodeDistribution: '/node.tar', shellcheck: '/shellcheck' } }, deps);
  expect(matched.candidatePin).not.toBeNull();
  expect(matched.toolset).toEqual({ nodeDistribution: '/node.tar', nodeDistributionSha256: 'hash:/node.tar',
    shellcheck: { path: '/shellcheck', sha256: 'hash:/shellcheck' }, hadolint: null });
  // Replacing ready.json between verification and capture fails closed.
  let manifestCalls = 0;
  await expect(q.inspectCandidateForSubmit({ ...options, kind: 'prepare-and-validate',
    toolset: { nodeDistribution: '/node.tar', shellcheck: '/shellcheck' } }, {
    ...deps,
    readPrivateJson: () => {
      manifestCalls++;
      return { distribution: { sha256: manifestCalls === 1 ? 'hash:/node.tar' : 'hash:/replaced.tar' },
        tools: { shellcheck: { sha256: 'hash:/shellcheck' } } };
    }
  })).rejects.toThrow('GAIA_QUEUE_TOOLSET_MANIFEST_MISMATCH');
  await expect(q.inspectCandidateForSubmit({ ...options, kind: 'prepare-and-validate',
    toolset: { nodeDistribution: '/other-node.tar', shellcheck: '/shellcheck' } }, deps))
    .rejects.toThrow('GAIA_QUEUE_TOOLSET_MANIFEST_MISMATCH');
  await expect(q.inspectCandidateForSubmit({ ...options, kind: 'prepare-and-validate',
    toolset: { nodeDistribution: '/node.tar' } }, deps))
    .rejects.toThrow('GAIA_QUEUE_TOOLSET_MANIFEST_MISMATCH');
  await expect(q.inspectCandidateForSubmit({ ...options, kind: 'prepare-and-validate',
    toolset: { shellcheck: '/shellcheck' } }, deps))
    .rejects.toThrow('GAIA_QUEUE_TOOLSET_DISTRIBUTION_REQUIRED');
  expect(Object.keys(ready.candidatePin)).toEqual(CANDIDATE_PIN_KEYS);
});

test.each(['hadolint', 'shellcheck', 'docker'])('submission rejects missing system %s', async name => {
  const deps = submissionDeps(), options = { checkout: dir, commonDir: '/common', kind: 'toolset-prepare',
    toolset: { nodeDistribution: '/node.tar' } };
  deps.systemTool = tool => {
    if (tool === name) throw Object.assign(new Error('missing'), { code: 'TOOL_UNAVAILABLE' });
    return `/usr/bin/${tool}`;
  };
  await expect(q.inspectCandidateForSubmit(options, deps)).rejects.toMatchObject({
    message: 'GAIA_QUEUE_TOOLSET_PREREQUISITE_MISSING', code: 'GAIA_QUEUE_TOOLSET_PREREQUISITE_MISSING', missingTools: [name] });
});

test('explicit tool submission checks trusted system availability', async () => {
  const deps = submissionDeps(), options = { checkout: dir, commonDir: '/common', kind: 'toolset-prepare',
    toolset: { nodeDistribution: '/node.tar', shellcheck: '/shellcheck' } };
  await expect(q.inspectCandidateForSubmit(options, deps)).resolves.toMatchObject({ toolset: { shellcheck: { path: '/shellcheck' } } });
  await expect(q.inspectCandidateForSubmit(options, { ...deps, systemTool: name => `/usr/bin/${name}` }))
    .rejects.toMatchObject({ message: 'GAIA_QUEUE_TOOLSET_EXPLICIT_CONFLICT', code: 'GAIA_QUEUE_TOOLSET_EXPLICIT_CONFLICT', tool: 'shellcheck' });
  await expect(q.inspectCandidateForSubmit(options, { ...deps, systemTool: name => {
    if (name === 'shellcheck') throw Object.assign(new Error('untrusted'), { code: 'UNTRUSTED' });
    return `/usr/bin/${name}`;
  } })).rejects.toMatchObject({ message: 'GAIA_QUEUE_TOOLSET_PREREQUISITE_MISSING', missingTools: ['shellcheck'] });
  await expect(q.inspectCandidateForSubmit({ ...options, toolset: null }, deps))
    .rejects.toThrow('GAIA_QUEUE_TOOLSET_DISTRIBUTION_REQUIRED');
});

test('reconcile checks safety, refuses live worker, and applies dead worker result', () => {
  const worker = { pid: 42, pgid: 43, startTicks: '1', bootId: 'boot' };
  const { store, deps } = fixture(worker);
  expect(q.reconcileQueue({ store }, deps)).toMatchObject({ canReconcile: true, dryRun: true });
  expect(() => q.reconcileQueue({ store, apply: true }, { ...deps, groupAlive: () => true })).toThrow('GAIA_QUEUE_RECONCILE_REFUSED');
  expect(q.reconcileQueue({ store, apply: true }, deps)).toMatchObject({ reconciled: true, status: 'updated', quarantinedTo: null });
  expect(store.applyReconcile).toHaveBeenCalledWith('target', expect.objectContaining({ result: expect.objectContaining({ cleanup: 'confirmed' }) }));
});

test('unknown lock blocks and owned lease requires explicit quarantine', () => {
  const worker = { pid: 42, pgid: 43, startTicks: '1', bootId: 'boot' };
  const { store, deps } = fixture(worker);
  const lock = path.join(dir, 'ex02-full-gate', 'lock');
  fs.mkdirSync(lock, { recursive: true });
  expect(q.reconcileQueue({ store }, deps).canReconcile).toBe(false);
  fs.rmSync(lock, { recursive: true });
  fs.mkdirSync(deps.leasePath, { mode: 0o700 });
  fs.writeFileSync(path.join(deps.leasePath, 'owner.json'), JSON.stringify(leaseOwner(worker)), { mode: 0o600 });
  expect(q.reconcileQueue({ store }, deps)).toMatchObject({ canReconcile: true, needsQuarantineLease: true });
  expect(() => q.reconcileQueue({ store, apply: true }, deps)).toThrow('GAIA_QUEUE_RECONCILE_REFUSED');
  const result = q.reconcileQueue({ store, apply: true, quarantineLease: true },
    { ...deps, inspectHeavyRunAdmission: () => ({ status: 'clear', lease: 'none' }) });
  expect(fs.existsSync(path.join(result.quarantinedTo, 'archived-lease', 'owner.json'))).toBe(true);
});

function leaseOwner(worker) {
  return { version: 1, pid: worker.pid, startTicks: worker.startTicks, token: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa' };
}

test('lease directory and owner schema fail closed', () => {
  const worker = { pid: 42, pgid: 43, startTicks: '1', bootId: 'boot' }, { store, deps } = fixture(worker);
  const actual = path.join(dir, 'actual');
  fs.mkdirSync(actual, { mode: 0o700 });
  fs.symlinkSync(actual, deps.leasePath);
  expect(q.reconcileQueue({ store }, deps).checks.heavyLease).toMatchObject({ unsafe: true, ownedByTarget: false });
  fs.unlinkSync(deps.leasePath);
  fs.mkdirSync(deps.leasePath, { mode: 0o700 });
  fs.chmodSync(deps.leasePath, 0o770);
  expect(q.reconcileQueue({ store }, deps).canReconcile).toBe(false);
  fs.chmodSync(deps.leasePath, 0o700);
  fs.writeFileSync(path.join(deps.leasePath, 'owner.json'), JSON.stringify(worker), { mode: 0o600 });
  expect(q.reconcileQueue({ store }, deps).checks.heavyLease).toMatchObject({ unsafe: true });
});

test('reclaim and lifecycle locks are not reclaimable', () => {
  const { deps } = fixture(), lock = path.join(dir, 'ex02-full-gate', 'lock');
  fs.mkdirSync(path.join(lock, 'reclaim'), { recursive: true });
  const owner = { version: 1, pid: 42, startTicks: '1', bootId: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
    token: 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb', consumers: [], role: 'full-gate', kind: 'full-gate', phase: 'running' };
  const readPrivateJson = () => owner;
  expect(q.inspectWorktreeLock(dir, 'boot', { ...deps, readPrivateJson })).toMatchObject({ reclaimInProgress: true, reclaimable: false });
  fs.rmdirSync(path.join(lock, 'reclaim'));
  expect(q.inspectWorktreeLock(dir, 'boot', { ...deps, readPrivateJson })).toMatchObject({ reclaimable: true });
  delete owner.token;
  expect(q.inspectWorktreeLock(dir, 'boot', { ...deps, readPrivateJson })).toMatchObject({ reclaimable: false, ownerDead: false });
  owner.role = 'lifecycle';
  expect(q.inspectWorktreeLock({ checkout: dir }, 'boot', { ...deps, readPrivateJson })).toMatchObject({ lifecycleLock: true, reclaimable: false });
});

test('current boot live replacement lease blocks reconciliation after reboot', () => {
  const worker = { pid: 42, pgid: 43, startTicks: '1', bootId: 'old' }, { store, deps } = fixture(worker);
  fs.mkdirSync(deps.leasePath, { mode: 0o700 });
  fs.writeFileSync(path.join(deps.leasePath, 'owner.json'), JSON.stringify(leaseOwner(worker)), { mode: 0o600 });
  const live = { ...deps, processAlive: () => true };
  expect(q.reconcileQueue({ store }, live)).toMatchObject({ canReconcile: false,
    checks: { workerDead: true, heavyLease: { ownerDead: false, ownedByTarget: true } } });
  expect(() => q.reconcileQueue({ store, apply: true, quarantineLease: true }, live)).toThrow('GAIA_QUEUE_RECONCILE_REFUSED');
  expect(fs.existsSync(deps.leasePath)).toBe(true);
});

test('quarantine occurs only inside the store transaction callback', () => {
  const worker = { pid: 42, pgid: 43, startTicks: '1', bootId: 'boot' }, { store, deps } = fixture(worker);
  fs.mkdirSync(deps.leasePath, { mode: 0o700 });
  fs.writeFileSync(path.join(deps.leasePath, 'owner.json'), JSON.stringify(leaseOwner(worker)), { mode: 0o600 });
  store.applyReconcile = jest.fn((id, { beforeCommit }) => {
    expect(fs.existsSync(deps.leasePath)).toBe(true);
    beforeCommit({ request: { checkout: dir, worker } });
    expect(fs.existsSync(deps.leasePath)).toBe(false);
    return 'updated';
  });
  q.reconcileQueue({ store, apply: true, quarantineLease: true },
    { ...deps, inspectHeavyRunAdmission: () => ({ status: 'clear', lease: 'none' }) });
});

test('real store reconciles reboot-fenced worker and lingering lease in one transaction', () => {
  let clock = { boot: 'old', monotonic: 1, wall: 1 };
  const worker = { pid: 42, pgid: 43, startTicks: '1', bootId: 'old' };
  const leasePath = path.join(dir, 'lease');
  const admission = () => fs.existsSync(leasePath) ? { status: 'blocked', lease: 'present' } : { status: 'clear', lease: 'none' };
  const store = createQueueStore({ commonDir: dir, clock: () => clock, inspectAdmission: admission });
  const pin = Object.fromEntries(CANDIDATE_PIN_KEYS.map(key => [key, sha]));
  const sourcePin = Object.fromEntries(['head', 'candidateTree', 'comparisonBase', 'sourceDigest', 'policyDigest'].map(key => [key, sha]));
  const id = 'a'.repeat(32);
  store.reserve({ id, checkout: dir, kind: 'validate', expectedBase: sha, sourcePin, candidatePin: pin });
  store.confirm(id);
  store.beginExecution(id, { worker });
  fs.mkdirSync(leasePath, { mode: 0o700 });
  fs.writeFileSync(path.join(leasePath, 'owner.json'), JSON.stringify(leaseOwner(worker)), { mode: 0o600 });
  clock = { boot: 'new', monotonic: 2, wall: 2 };
  const result = q.reconcileQueue({ store, apply: true, quarantineLease: true }, {
    bootId: () => 'new', gitDir: () => dir, leasePath, processAlive: () => false, groupAlive: () => false,
    scanHeavyProcesses: () => ({ status: 'clear' }), inspectHeavyRunAdmission: admission
  });
  expect(result.status.blocked).toBeNull();
  expect(store.getRequest(id).phase).toBe('aborted-crashed');
  expect(fs.existsSync(path.join(result.quarantinedTo, 'archived-lease', 'owner.json'))).toBe(true);
});

test('interrupted preparation blocks reconcile while worktree process is active and requires explicit confirmation', () => {
  const worker = { pid: 42, pgid: 43, startTicks: '1', bootId: 'boot' };
  const req = { checkout: dir, worker, boot: 'boot', kind: 'prepare-and-validate', phase: 'preparing-toolset',
    result: { cleanup: 'unknown', toolsetPrepared: false } };
  const store = { status: () => ({ blocked: { requestId: 'target' }, queueHealth: 'blocked-on-unsettled-run' }),
    getRequest: () => req, applyReconcile: jest.fn((_, { beforeCommit }) => { beforeCommit({ request: req }); return 'updated'; }) };
  const baseDeps = { bootId: () => 'boot', gitDir: () => dir, defaultToolRoot: () => path.join(dir, 'tools'),
    leasePath: path.join(dir, 'lease'), processAlive: () => false, groupAlive: () => false,
    scanHeavyProcesses: () => ({ status: 'clear' }) };
  const activeDeps = { ...baseDeps, scanWorktreeProcesses: () => ({ status: 'active', matchedPids: [99] }) };
  expect(q.reconcileQueue({ store }, activeDeps)).toMatchObject({ canReconcile: false, needsConfirmNoPrepDescendants: true });
  expect(() => q.reconcileQueue({ store, apply: true, confirmNoPrepDescendants: true }, activeDeps))
    .toThrow('GAIA_QUEUE_RECONCILE_REFUSED');
  const clearDeps = { ...baseDeps, scanWorktreeProcesses: () => ({ status: 'clear', matchedPids: [] }) };
  expect(q.reconcileQueue({ store }, clearDeps)).toMatchObject({ canReconcile: true, needsConfirmNoPrepDescendants: true });
  expect(() => q.reconcileQueue({ store, apply: true }, clearDeps)).toThrow('GAIA_QUEUE_RECONCILE_REFUSED');
  expect(q.reconcileQueue({ store, apply: true, confirmNoPrepDescendants: true }, clearDeps))
    .toMatchObject({ reconciled: true, status: 'updated' });
});

test('proc inspection errors fail closed to unknown and block reconcile even with confirmation', () => {
  const procDir = path.join(dir, 'fake-proc'), pidDir = path.join(procDir, '555');
  fs.mkdirSync(pidDir, { recursive: true });
  fs.symlinkSync('/elsewhere', path.join(pidDir, 'cwd'));
  fs.symlinkSync('/usr/bin/node', path.join(pidDir, 'exe'));
  fs.writeFileSync(path.join(pidDir, 'cmdline'), 'node\0app.js');
  const envFile = path.join(pidDir, 'environ');
  fs.writeFileSync(envFile, 'PATH=/usr/bin', { mode: 0o000 });
  const idFn = pid => ({ pid, parent: 1, group: pid, start: '99', state: 'S' });
  try {
    const scan = q.scanWorktreeProcesses(path.join(dir, 'tools'), dir, { procRoot: procDir, currentPid: 99999, identity: idFn });
    expect(scan.status).toBe('unknown');
    const worker = { pid: 42, pgid: 43, startTicks: '1', bootId: 'boot' };
    const req = { checkout: dir, worker, boot: 'boot', kind: 'prepare-and-validate', phase: 'preparing-toolset',
      result: { cleanup: 'unknown', toolsetPrepared: false } };
    const store = { status: () => ({ blocked: { requestId: 'target' }, queueHealth: 'blocked-on-unsettled-run' }),
      getRequest: () => req, applyReconcile: jest.fn((_, { beforeCommit }) => { beforeCommit({ request: req }); return 'updated'; }) };
    const deps = { bootId: () => 'boot', gitDir: () => dir, defaultToolRoot: () => path.join(dir, 'tools'),
      leasePath: path.join(dir, 'lease'), processAlive: () => false, groupAlive: () => false,
      scanHeavyProcesses: () => ({ status: 'clear' }), procRoot: procDir, currentPid: 99999, identity: idFn };
    expect(q.reconcileQueue({ store }, deps)).toMatchObject({ canReconcile: false,
      checks: { prepProcesses: { status: 'unknown' } } });
    expect(() => q.reconcileQueue({ store, apply: true, confirmNoPrepDescendants: true }, deps))
      .toThrow('GAIA_QUEUE_RECONCILE_REFUSED');
  } finally { fs.chmodSync(envFile, 0o600); }
});

describe('pre-worker inaccessible process fields', () => {
  let procDir, pidDir, req, store, deps, failures;
  beforeEach(() => {
    procDir = path.join(dir, 'proc'); pidDir = path.join(procDir, '555');
    fs.mkdirSync(pidDir, { recursive: true });
    fs.symlinkSync('/elsewhere', path.join(pidDir, 'cwd'));
    fs.symlinkSync('/usr/bin/node', path.join(pidDir, 'exe'));
    fs.writeFileSync(path.join(pidDir, 'cmdline'), 'daemon\0');
    fs.writeFileSync(path.join(pidDir, 'environ'), 'PATH=/usr/bin');
    req = { checkout: dir, worker: { pid: 42, pgid: 43, startTicks: '1000', bootId: 'boot' },
      boot: 'boot', kind: 'prepare-and-validate', phase: 'preparing-toolset' };
    store = { status: () => ({ blocked: { requestId: 'target' } }), getRequest: () => req,
      applyReconcile: (_, { beforeCommit }) => { beforeCommit({ request: req }); return 'updated'; } };
    deps = { ...fixture().deps, defaultToolRoot: () => path.join(dir, 'tools'), procRoot: procDir,
      currentPid: 99999, identity: pid => ({ pid, parent: 1, start: '10', state: 'S' }) };
    failures = {};
    for (const method of ['readlinkSync', 'readFileSync']) {
      const original = fs[method].bind(fs);
      jest.spyOn(fs, method).mockImplementation((file, ...args) => {
        if (failures[file]) throw Object.assign(new Error('denied'), { code: failures[file] });
        return original(file, ...args);
      });
    }
  });
  afterEach(() => jest.restoreAllMocks());
  function scan(workerStartTicks = '1000') {
    return q.scanWorktreeProcesses(path.join(dir, 'tools'), dir, { ...deps, workerStartTicks });
  }
  function blocked() {
    expect(() => q.reconcileQueue({ store, apply: true, confirmNoPrepDescendants: true }, deps))
      .toThrow('GAIA_QUEUE_RECONCILE_REFUSED');
  }
  test('skips EACCES but reads remaining fields and requires confirmation', () => {
    for (const field of ['cwd', 'exe', 'environ']) failures[path.join(pidDir, field)] = 'EACCES';
    expect(scan()).toEqual({ status: 'clear', matchedPids: [] });
    expect(() => q.reconcileQueue({ store, apply: true }, deps)).toThrow('GAIA_QUEUE_RECONCILE_REFUSED');
    expect(q.reconcileQueue({ store, apply: true, confirmNoPrepDescendants: true }, deps)).toMatchObject({ reconciled: true });
  });
  test.each(['checkout', 'toolRoot'])('detects %s in readable cmdline despite EACCES', root => {
    failures[path.join(pidDir, 'cwd')] = 'EACCES';
    failures[path.join(pidDir, 'environ')] = 'EACCES';
    fs.writeFileSync(path.join(pidDir, 'cmdline'), `daemon\0${root === 'checkout' ? dir : path.join(dir, 'tools')}\0`);
    expect(scan()).toEqual({ status: 'active', matchedPids: [555] });
    blocked();
  });
  test.each(['1000', '1001', '010', 'invalid'])('fails closed for process start %s', start => {
    failures[path.join(pidDir, 'cwd')] = 'EACCES';
    deps.identity = pid => ({ pid, parent: 1, start, state: 'S' });
    expect(scan()).toMatchObject({ status: 'unknown' });
    blocked();
  });
  test.each([null, '', '010', '100000000000000000000'])('fails closed for invalid worker ticks %s', ticks => {
    failures[path.join(pidDir, 'cwd')] = 'EACCES';
    expect(scan(ticks)).toMatchObject({ status: 'unknown' });
  });
  test('fails closed when worker belongs to another boot', () => {
    failures[path.join(pidDir, 'cwd')] = 'EACCES';
    req.worker.bootId = 'other';
    expect(q.reconcileQueue({ store }, deps).checks.prepProcesses.status).toBe('unknown');
    blocked();
  });
  test('fails closed on cmdline EACCES even before worker', () => {
    failures[path.join(pidDir, 'cmdline')] = 'EACCES';
    expect(scan()).toMatchObject({ status: 'unknown' });
    blocked();
  });
  test.each(['EPERM', 'EIO'])('fails closed for %s even before worker', code => {
    failures[path.join(pidDir, 'cwd')] = code;
    expect(scan()).toMatchObject({ status: 'unknown' });
    blocked();
  });
  test('fails closed if PID is recycled by a newer process before EACCES', () => {
    let calls = 0;
    failures[path.join(pidDir, 'cwd')] = 'EACCES';
    deps.identity = pid => ({ pid, parent: 1, start: pid === 555 && ++calls > 1 ? '1500' : '10', state: 'S' });
    expect(scan()).toMatchObject({ status: 'unknown' });
    expect(calls).toBe(2);
    calls = 0;
    blocked();
    expect(calls).toBe(2);
  });
});

describe('root-owned proc entries', () => {
  const uid = 12345;
  let procDir, pidDir, deps, req, store, failures, identity, reads;
  beforeEach(() => {
    procDir = path.join(dir, 'proc'); pidDir = path.join(procDir, '555');
    fs.mkdirSync(pidDir, { recursive: true });
    fs.writeFileSync(path.join(pidDir, 'status'), `Uid:\t${uid}\t${uid}\t${uid}\t${uid}\n`);
    fs.writeFileSync(path.join(pidDir, 'cmdline'), 'daemon\0');
    fs.writeFileSync(path.join(pidDir, 'environ'), 'PATH=/usr/bin');
    fs.symlinkSync('/elsewhere', path.join(pidDir, 'cwd'));
    fs.symlinkSync('/usr/bin/node', path.join(pidDir, 'exe'));
    req = { checkout: dir, worker: { pid: 42, pgid: 43, startTicks: '100', bootId: 'boot' },
      boot: 'boot', kind: 'prepare-and-validate', phase: 'preparing-toolset' };
    store = { status: () => ({ blocked: { requestId: 'target' } }), getRequest: () => req,
      applyReconcile: (_, { beforeCommit }) => { beforeCommit({ request: req }); return 'updated'; } };
    identity = jest.fn(pid => ({ pid, parent: 1, start: '100', state: 'S' }));
    deps = { ...fixture().deps, defaultToolRoot: () => path.join(dir, 'tools'), procRoot: procDir,
      uid, currentPid: 99999, identity: (...args) => identity(...args) };
    failures = {}; reads = [];
    const lstat = fs.lstatSync.bind(fs);
    jest.spyOn(fs, 'lstatSync').mockImplementation((file, ...args) => {
      if (file === pidDir) return { uid: 0 };
      return lstat(file, ...args);
    });
    for (const method of ['readlinkSync', 'readFileSync']) {
      const original = fs[method].bind(fs);
      jest.spyOn(fs, method).mockImplementation((file, ...args) => {
        if (typeof file === 'string' && file.startsWith(pidDir + path.sep)) reads.push(path.basename(file));
        if (failures[file]) throw Object.assign(new Error('proc error'), { code: failures[file] });
        return original(file, ...args);
      });
    }
  });
  afterEach(() => jest.restoreAllMocks());
  function scan(workerStartTicks = '100') {
    return q.scanWorktreeProcesses(path.join(dir, 'tools'), dir, { ...deps, workerStartTicks });
  }
  function denyFields() {
    for (const field of ['cwd', 'exe', 'environ']) failures[path.join(pidDir, field)] = 'EACCES';
  }
  function blocked() {
    expect(() => q.reconcileQueue({ store, apply: true, confirmNoPrepDescendants: true }, deps))
      .toThrow('GAIA_QUEUE_RECONCILE_REFUSED');
  }
  test.each(['100', null, '010'])('skips genuine root without inspecting fields, worker ticks %s', ticks => {
    fs.writeFileSync(path.join(pidDir, 'status'), 'Uid:\t0\t0\t0\t0\n');
    expect(scan(ticks)).toEqual({ status: 'clear', matchedPids: [] });
    expect(reads).toEqual(['status']);
  });
  test.each([`Uid:\t${uid}\t${uid}\t${uid}\t${uid}`, `Uid:\t${uid}\t0\t0\t0`])(
    'inspects caller-associated credentials %s', status => {
      fs.writeFileSync(path.join(pidDir, 'status'), status);
      fs.writeFileSync(path.join(pidDir, 'cmdline'), `daemon\0${dir}\0`);
      expect(scan()).toEqual({ status: 'active', matchedPids: [555] });
      blocked();
      fs.writeFileSync(path.join(pidDir, 'cmdline'), 'daemon\0');
      denyFields();
      expect(scan()).toEqual({ status: 'unknown', matchedPids: [] });
      blocked();
    });
  test('pre-worker inaccessible fields are skipped only with confirmation', () => {
    req.worker.startTicks = '200';
    denyFields();
    expect(scan('200')).toEqual({ status: 'clear', matchedPids: [] });
    expect(() => q.reconcileQueue({ store, apply: true }, deps)).toThrow('GAIA_QUEUE_RECONCILE_REFUSED');
    expect(q.reconcileQueue({ store, apply: true, confirmNoPrepDescendants: true }, deps).reconciled).toBe(true);
    fs.writeFileSync(path.join(pidDir, 'cmdline'), `daemon\0${dir}\0`);
    expect(scan('200')).toEqual({ status: 'active', matchedPids: [555] });
    blocked();
  });
  test.each([null, '', '010'])('invalid worker ticks %s fail closed', ticks => {
    denyFields();
    expect(scan(ticks).status).toBe('unknown');
  });
  test('cross-boot worker cannot justify skipping inaccessible fields', () => {
    req.worker.bootId = 'other';
    denyFields();
    expect(q.reconcileQueue({ store }, deps).checks.prepProcesses.status).toBe('unknown');
    blocked();
  });
  test.each(['EACCES', 'EPERM'])('unreadable status %s fails closed', code => {
    failures[path.join(pidDir, 'status')] = code;
    expect(scan().status).toBe('unknown');
  });
  test.each(['Name:\tx', 'Uid:\t0\t0\t0\t0\nUid:\t0\t0\t0\t0', 'Uid:\t010\t0\t0\t0',
    'Uid:\t4294967296\t0\t0\t0', 'Uid:\t0\t0\t0', 'Uid:0 0 0 0'])('rejects malformed status %s', status => {
    fs.writeFileSync(path.join(pidDir, 'status'), status);
    expect(scan().status).toBe('unknown');
  });
  test.each([null, '010'])('rejects invalid process start %s', start => {
    identity.mockImplementation(pid => ({ pid, parent: 1, start, state: 'S' }));
    expect(scan().status).toBe('unknown');
    expect(reads).toEqual([]);
  });
  test.each(['ENOENT', 'ESRCH'])('status disappearance %s skips exited process', code => {
    failures[path.join(pidDir, 'status')] = code;
    let calls = 0;
    identity.mockImplementation(pid => {
      if (pid === 555 && ++calls > 1) throw Object.assign(new Error('gone'), { code });
      return { pid, parent: 1, start: '100', state: 'S' };
    });
    expect(scan()).toEqual({ status: 'clear', matchedPids: [] });
  });
  test.each(['Z', 'X'])('terminal state %s after status skips process', state => {
    let calls = 0;
    identity.mockImplementation(pid => ({ pid, parent: 1, start: '100', state: pid === 555 && ++calls > 1 ? state : 'S' }));
    expect(scan()).toEqual({ status: 'clear', matchedPids: [] });
  });
  test.each(['Z', 'X'])('terminal state %s during missing status skips process', state => {
    failures[path.join(pidDir, 'status')] = 'ENOENT';
    let calls = 0;
    identity.mockImplementation(pid => ({ pid, parent: 1, start: '100', state: pid === 555 && ++calls > 1 ? state : 'S' }));
    expect(scan()).toEqual({ status: 'clear', matchedPids: [] });
  });
  test('missing status without evidence of exit fails closed', () => {
    failures[path.join(pidDir, 'status')] = 'ENOENT';
    expect(scan().status).toBe('unknown');
  });
  test.each(['ENOENT', 'ESRCH'])('missing status (%s) with PID recycling to a live process fails closed', code => {
    failures[path.join(pidDir, 'status')] = code;
    let calls = 0;
    identity.mockImplementation(pid => ({ pid, parent: 1, start: pid === 555 && ++calls > 1 ? '1500' : '100', state: 'S' }));
    expect(scan().status).toBe('unknown');
    calls = 0;
    expect(() => q.reconcileQueue({ store, apply: true, confirmNoPrepDescendants: true }, deps))
      .toThrow('GAIA_QUEUE_RECONCILE_REFUSED');
  });
  test('missing status followed by unexpected identity error fails closed', () => {
    failures[path.join(pidDir, 'status')] = 'ENOENT';
    let calls = 0;
    identity.mockImplementation(pid => {
      if (pid === 555 && ++calls > 1) throw Object.assign(new Error('io'), { code: 'EIO' });
      return { pid, parent: 1, start: '100', state: 'S' };
    });
    expect(scan().status).toBe('unknown');
  });
  test('PID recycling after status fails closed', () => {
    let calls = 0;
    identity.mockImplementation(pid => ({ pid, parent: 1, start: pid === 555 && ++calls > 1 ? '101' : '100', state: 'S' }));
    expect(scan().status).toBe('unknown');
  });
  test('post-status identity errors distinguish disappearance from uncertainty', () => {
    for (const code of ['ENOENT', 'EIO']) {
      let calls = 0;
      identity.mockImplementation(pid => {
        if (pid === 555 && ++calls > 1) throw Object.assign(new Error('identity'), { code });
        return { pid, parent: 1, start: '100', state: 'S' };
      });
      expect(scan().status).toBe(code === 'ENOENT' ? 'clear' : 'unknown');
    }
  });
  test('foreign non-root entries are skipped before identity and status', () => {
    fs.lstatSync.mockImplementation(file => file === pidDir ? { uid: uid + 1 } : fs.statSync(file));
    expect(scan()).toEqual({ status: 'clear', matchedPids: [] });
    expect(identity).not.toHaveBeenCalledWith(555);
    expect(reads).toEqual([]);
  });

  describe('verified pre-worker root-ancestor caller processes started after worker', () => {
    const listenerPid = 333, parentPid = 444;
    let listenerDir, parentDir, dirUids;
    beforeEach(() => {
      listenerDir = path.join(procDir, String(listenerPid));
      parentDir = path.join(procDir, String(parentPid));
      dirUids = { [listenerDir]: 0, [parentDir]: 0 };
      for (const d of [listenerDir, parentDir]) fs.mkdirSync(d, { recursive: true });
      fs.writeFileSync(path.join(listenerDir, 'status'), 'Uid:\t0\t0\t0\t0\n');
      fs.writeFileSync(path.join(listenerDir, 'cmdline'), 'sshd: /usr/sbin/sshd -D [listener]\0');
      fs.writeFileSync(path.join(parentDir, 'status'), 'Uid:\t0\t0\t0\t0\n');
      fs.writeFileSync(path.join(parentDir, 'cmdline'), 'sshd-session: operator [priv]\0');
      fs.writeFileSync(path.join(pidDir, 'cmdline'), 'sshd-session: operator@pts/1\0');
      identity.mockImplementation(pid => {
        if (pid === listenerPid) return { pid: listenerPid, parent: 1, start: '50', state: 'S' };
        if (pid === parentPid) return { pid: parentPid, parent: listenerPid, start: '140', state: 'S' };
        return { pid, parent: parentPid, start: '150', state: 'S' };
      });
      const origLstat = fs.lstatSync.getMockImplementation();
      fs.lstatSync.mockImplementation((file, ...args) => (
        Object.prototype.hasOwnProperty.call(dirUids, file) ? { uid: dirUids[file] } : origLstat(file, ...args)
      ));
    });

    test('skips EACCES on cwd/exe/environ for unbroken pre-worker root chain (multi-hop and single-hop) and requires confirmation', () => {
      denyFields();
      expect(scan('100')).toEqual({ status: 'clear', matchedPids: [] });
      expect(() => q.reconcileQueue({ store, apply: true }, deps)).toThrow('GAIA_QUEUE_RECONCILE_REFUSED');
      expect(q.reconcileQueue({ store, apply: true, confirmNoPrepDescendants: true }, deps).reconciled).toBe(true);
      // Single-hop pre-worker root parent also passes without needing a grandparent.
      identity.mockImplementation(pid => pid === parentPid
        ? { pid: parentPid, parent: 1, start: '90', state: 'S' }
        : { pid, parent: parentPid, start: '150', state: 'S' });
      expect(scan('100')).toEqual({ status: 'clear', matchedPids: [] });
    });

    test.each(['checkout', 'toolRoot'])('detects %s in child cmdline even with verified pre-worker root chain', rootKind => {
      denyFields();
      const refPath = rootKind === 'checkout' ? dir : path.join(dir, 'tools');
      fs.writeFileSync(path.join(pidDir, 'cmdline'), `sshd-session\0${refPath}\0`);
      expect(scan('100')).toEqual({ status: 'active', matchedPids: [555] });
      blocked();
    });

    test('fails closed when child cmdline is empty or unreadable (EACCES)', () => {
      denyFields();
      fs.writeFileSync(path.join(pidDir, 'cmdline'), '\0\0');
      expect(scan('100').status).toBe('unknown');
      blocked();
      failures[path.join(pidDir, 'cmdline')] = 'EACCES';
      expect(scan('100').status).toBe('unknown');
      blocked();
    });

    test.each([
      ['post-worker root parent spawned by non-root prep descendant', () => {
        dirUids[listenerDir] = uid;
        fs.writeFileSync(path.join(listenerDir, 'status'), `Uid:\t${uid}\t${uid}\t${uid}\t${uid}\n`);
        identity.mockImplementation(pid => {
          if (pid === listenerPid) return { pid: listenerPid, parent: 1, start: '120', state: 'S' };
          if (pid === parentPid) return { pid: parentPid, parent: listenerPid, start: '130', state: 'S' };
          return { pid, parent: parentPid, start: '150', state: 'S' };
        });
      }],
      ['post-worker root parent reparented to PID 1 after prep descendant exited', () => {
        identity.mockImplementation(pid => pid === parentPid
          ? { pid: parentPid, parent: 1, start: '130', state: 'S' }
          : { pid, parent: parentPid, start: '150', state: 'S' });
      }],
      ['root ancestor starting at workerStartTicks boundary', () => {
        identity.mockImplementation(pid => {
          if (pid === listenerPid) return { pid: listenerPid, parent: 1, start: '100', state: 'S' };
          if (pid === parentPid) return { pid: parentPid, parent: listenerPid, start: '140', state: 'S' };
          return { pid, parent: parentPid, start: '150', state: 'S' };
        });
      }],
      ['cross-boot worker without same-boot workerStartTicks', () => { req.worker.bootId = 'other'; }],
      ['caller-associated parent status', () => fs.writeFileSync(path.join(parentDir, 'status'), `Uid:\t${uid}\t0\t0\t0\n`)],
      ['caller-associated listener status', () => fs.writeFileSync(path.join(listenerDir, 'status'), `Uid:\t${uid}\t0\t0\t0\n`)],
      ['non-root parent proc dir', () => { dirUids[parentDir] = uid; }],
      ['parent cmdline referencing checkout', () => fs.writeFileSync(path.join(parentDir, 'cmdline'), `sudo\0${dir}\0`)],
      ['listener cmdline referencing checkout', () => fs.writeFileSync(path.join(listenerDir, 'cmdline'), `daemon\0${dir}\0`)],
      ['empty parent cmdline', () => fs.writeFileSync(path.join(parentDir, 'cmdline'), '')],
      ['parent newer than child', () => identity.mockImplementation(pid => pid === parentPid
        ? { pid: parentPid, parent: listenerPid, start: '200', state: 'S' }
        : pid === listenerPid ? { pid: listenerPid, parent: 1, start: '50', state: 'S' }
          : { pid, parent: parentPid, start: '150', state: 'S' })],
      ['cyclic post-worker root ancestor chain', () => identity.mockImplementation(pid => {
        if (pid === listenerPid) return { pid: listenerPid, parent: parentPid, start: '130', state: 'S' };
        if (pid === parentPid) return { pid: parentPid, parent: listenerPid, start: '140', state: 'S' };
        return { pid, parent: parentPid, start: '150', state: 'S' };
      })],
      ['non-EACCES error on cwd', () => { failures[path.join(pidDir, 'cwd')] = 'EPERM'; }]
    ])('fails closed on %s', (_label, mutate) => {
      denyFields();
      mutate();
      if (req.worker.bootId === 'other') {
        expect(q.reconcileQueue({ store }, deps).checks.prepProcesses.status).toBe('unknown');
      } else {
        expect(scan('100').status).toBe('unknown');
      }
      blocked();
    });

    test.each([null, '', '010'])('fails closed on invalid workerStartTicks %s even with pre-worker root chain', ticks => {
      denyFields();
      expect(scan(ticks).status).toBe('unknown');
    });

    test('fails closed if child is reparented or any ancestor PID is recycled before EACCES check', () => {
      denyFields();
      let listenerReads = 0;
      identity.mockImplementation(pid => {
        if (pid === listenerPid) {
          listenerReads++;
          return { pid: listenerPid, parent: 1, start: listenerReads >= 3 ? '999' : '50', state: 'S' };
        }
        if (pid === parentPid) return { pid: parentPid, parent: listenerPid, start: '140', state: 'S' };
        return { pid, parent: parentPid, start: '150', state: 'S' };
      });
      expect(scan('100').status).toBe('unknown');
      blocked();

      let parentReads = 0;
      identity.mockImplementation(pid => {
        if (pid === listenerPid) return { pid: listenerPid, parent: 1, start: '50', state: 'S' };
        if (pid === parentPid) {
          parentReads++;
          return { pid: parentPid, parent: parentReads >= 3 ? 1 : listenerPid, start: '140', state: 'S' };
        }
        return { pid, parent: parentPid, start: '150', state: 'S' };
      });
      expect(scan('100').status).toBe('unknown');
      blocked();

      let childReads = 0;
      identity.mockImplementation(pid => {
        if (pid === listenerPid) return { pid: listenerPid, parent: 1, start: '50', state: 'S' };
        if (pid === parentPid) return { pid: parentPid, parent: listenerPid, start: '140', state: 'S' };
        childReads++;
        return { pid, parent: childReads >= 3 ? 1 : parentPid, start: '150', state: 'S' };
      });
      expect(scan('100').status).toBe('unknown');
    });
  });
});
