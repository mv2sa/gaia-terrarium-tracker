'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, fork, spawnSync } = require('child_process');
const { captureCandidate, observeCommittedCandidate, captureCandidateAtAcceptedBase, compareCandidate, candidateDrift, gateEnvironment, digest, git: candidateGit,
  EXECUTION_POLICY_ID, isDesignReviewedOnlyEnvironmentDrift } = require('../scripts/local-ci/candidate-inputs');
const { createCandidateSnapshot: createSnapshot, dependencyFingerprint } = require('../scripts/local-ci/candidate-snapshot');
const { resolveGateToolset, pythonInputs } = require('../scripts/local-ci/toolchain-inputs');
const { fingerprintInputs } = require('../scripts/local-ci/input-fingerprint');
const { controlledEnvironment, sourceInputs, MANIFESTS, NODE_VERSION } = require('../scripts/local-ci/toolset-profile');
const { snapshotFixtureDirectory } = require('./helpers/local-ci-snapshot-fixture');
let root, toolRoot, dependencyRoot, pythonToolRoot, scratch;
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
const createCandidateSnapshot = options => createSnapshot({ scratchParent: scratch.directory,
  leasePath: path.join(scratch.directory, 'candidate-lease'), resourceObservers, ...options });
const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
beforeEach(() => {
  scratch = snapshotFixtureDirectory();
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'candidate-input-'));
  git('init', '-q');
  fs.writeFileSync(path.join(root, '.gitignore'), 'node_modules/\n.local-ci-tmp/\n');
  fs.writeFileSync(path.join(root, 'source.js'), 'original');
  git('add', '.');
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'fixture');
  git('update-ref', 'refs/remotes/origin/master', 'HEAD');
  fs.mkdirSync(path.join(root, 'node_modules')); fs.writeFileSync(path.join(root, 'node_modules', 'installed.js'), 'installed');
  toolRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'candidate-tools-'));
  dependencyRoot = path.join(toolRoot, 'dependencies/node_modules');
  fs.mkdirSync(dependencyRoot, { recursive: true }); fs.writeFileSync(path.join(dependencyRoot, 'installed.js'), 'controlled');
  fs.writeFileSync(path.join(toolRoot, 'node'), 'node bytes');
});
afterEach(() => {
  try { for (const dir of [root, toolRoot, pythonToolRoot].filter(Boolean)) fs.rmSync(dir, { recursive: true, force: true }); }
  finally { scratch?.cleanup(); }
});
const toolset = () => ({ toolchainDigest: digest(fs.readFileSync(path.join(toolRoot, 'node'))),
  dependencyDigest: dependencyFingerprint(dependencyRoot), dependencyRoot, environment: gateEnvironment({ PATH: '/usr/bin:/bin' }) });
const capture = extra => captureCandidate({ cwd: root, resolveToolset: toolset, ...extra });

test('ordinary capture ignores caller-supplied historical bases', () => {
  const current = capture();
  expect(capture({ comparisonBase: 'f'.repeat(40), acceptedBase: 'e'.repeat(40) }).fingerprint).toBe(current.fingerprint);
});

test('inert committed capture matches normal identity without writing the index or objects', () => {
  const expected = capture();
  const index = path.join(root, '.git', 'index');
  const bytes = fs.readFileSync(index);
  const before = fs.statSync(index, { bigint: true });
  const objects = git('count-objects', '-v');
  const monitor = path.join(scratch.directory, 'unexpected-monitor');
  const sentinel = path.join(scratch.directory, 'monitor-ran');
  fs.writeFileSync(monitor, `#!/bin/sh\n/usr/bin/touch '${sentinel}'\nexit 1\n`, { mode: 0o700 });
  git('config', 'core.fsmonitor', monitor);
  const observed = observeCommittedCandidate({ cwd: root, resolveToolset: toolset });
  expect(observed.fingerprint).toBe(expected.fingerprint);
  expect(fs.readFileSync(index)).toEqual(bytes);
  expect(fs.statSync(index, { bigint: true }).ctimeNs).toBe(before.ctimeNs);
  expect(git('count-objects', '-v')).toBe(objects);
  expect(fs.existsSync(sentinel)).toBe(false);
  git('config', '--unset', 'core.fsmonitor');
  fs.writeFileSync(path.join(root, 'source.js'), 'staged candidate');
  git('add', 'source.js');
  expect(() => observeCommittedCandidate({ cwd: root, resolveToolset: toolset })).toThrow(/diff-index/);
});

test('internal accepted-base capture observes both boundaries and preserves the accepted fingerprint', () => {
  const current = capture();
  const descendant = execFileSync('/usr/bin/git',
    ['commit-tree', current.candidateTree, '-p', current.head, '-m', 'later shared base'], {
      cwd: root, encoding: 'utf8', env: { ...process.env,
        GIT_AUTHOR_NAME: 'Marcos Santanna', GIT_COMMITTER_NAME: 'Marcos Santanna',
        GIT_AUTHOR_EMAIL: '2573094+mv2sa@users.noreply.github.com',
        GIT_COMMITTER_EMAIL: '2573094+mv2sa@users.noreply.github.com' }
    }).trim();
  git('update-ref', 'refs/remotes/origin/master', descendant);
  expect(capture().fingerprint).not.toBe(current.fingerprint);
  const observeSharedBase = jest.fn();
  const accepted = captureCandidateAtAcceptedBase({ cwd: root, resolveToolset: toolset },
    { acceptedBase: current.comparisonBase, observeSharedBase });
  expect(accepted.fingerprint).toBe(current.fingerprint);
  expect(observeSharedBase).toHaveBeenCalledTimes(2);
  for (const options of [{ toolchain: {} }, { dependencies: {} }]) {
    expect(() => captureCandidateAtAcceptedBase({ cwd: root, ...options },
      { acceptedBase: current.comparisonBase, observeSharedBase })).toThrow();
  }
  expect(() => captureCandidateAtAcceptedBase({ cwd: root }, { acceptedBase: current.comparisonBase })).toThrow();
  expect(() => captureCandidateAtAcceptedBase({ cwd: root, resolveToolset: toolset },
    { acceptedBase: current.comparisonBase, observeSharedBase: () => { throw new Error('Shared base diverged.'); } }))
    .toThrow('Shared base diverged.');
  expect(() => captureCandidateAtAcceptedBase({ cwd: root, resolveToolset: toolset },
    { acceptedBase: 'not-an-oid', observeSharedBase })).toThrow();
});

test('Vite-style cache writes remain integrity failures with retained logical before/after diagnostics', () => {
  const candidate = capture(), snapshot = createCandidateSnapshot({ cwd: root, candidate });
  try {
    const cache = path.join(snapshot.cwd, 'node_modules/.vite/vitest/project');
    fs.mkdirSync(cache, { recursive: true }); fs.writeFileSync(path.join(cache, 'results.json'), '{"fixture":true}');
    fs.mkdirSync(path.join(snapshot.cwd, 'node_modules/.vite-temp'));
    fs.chmodSync(path.join(snapshot.cwd, 'node_modules/installed.js'), 0o700);
    expect(() => snapshot.verify()).toThrow('dependencies; 6 paths');
    const raw = fs.readFileSync(path.join(snapshot.cwd, '.local-ci-tmp/snapshot-integrity.json'), 'utf8');
    const report = JSON.parse(raw);
    expect(report.changes).toContainEqual(expect.objectContaining({ path: 'node_modules/.vite/vitest/project/results.json', category: 'added' }));
    expect(report.changes).toContainEqual(expect.objectContaining({ path: 'node_modules/installed.js', category: 'changed',
      before: expect.objectContaining({ type: 'file' }), after: expect.objectContaining({ mode: 0o700 }) }));
    expect(raw).not.toContain(snapshot.cwd); expect(raw).not.toContain('fixture');
    expect(dependencyFingerprint(dependencyRoot)).toBe(candidate.dependencyDigest);
  } finally { snapshot.cleanup(); }
});

test('only exact explicit DESIGN_REVIEWED=1 enters the controlled environment and candidate identity', () => {
  const absent = capture({ env: {} });
  for (const value of ['true', '0', '', 1]) {
    const candidate = capture({ env: { DESIGN_REVIEWED: value, SECRET: 'hidden' } });
    expect(candidate.environment).not.toHaveProperty('DESIGN_REVIEWED');
    expect(candidate.fingerprint).toBe(absent.fingerprint);
  }
  const reviewed = capture({ env: { DESIGN_REVIEWED: '1', SECRET: 'hidden' } });
  expect(reviewed.environment.DESIGN_REVIEWED).toBe('1');
  expect(reviewed.environment).not.toHaveProperty('SECRET');
  expect(reviewed.fingerprint).not.toBe(absent.fingerprint);
  expect(isDesignReviewedOnlyEnvironmentDrift(absent, reviewed)).toBe(true);
  expect(isDesignReviewedOnlyEnvironmentDrift(reviewed, absent)).toBe(true);
  expect(isDesignReviewedOnlyEnvironmentDrift(absent, absent)).toBe(false);
  expect(isDesignReviewedOnlyEnvironmentDrift(absent, { ...reviewed, environment: { ...reviewed.environment, OTHER: '1' } })).toBe(false);
});

test('execution identity binds fixed child umask policy, independent of caller umask', () => {
  const script = `
    const { captureCandidate, gateEnvironment, EXECUTION_POLICY_ID } = require(process.argv[3]);
    process.umask(Number(process.argv[1]));
    const callerUmask = process.umask();
    const result = captureCandidate({ cwd: process.argv[2], resolveToolset: options => {
      if (options.readOnly !== true) throw new Error('Resolver was not read-only.');
      return { toolchainDigest: 'a'.repeat(64), dependencyDigest: 'b'.repeat(64),
        environment: gateEnvironment({ PATH: '/usr/bin:/bin' }) };
    } });
    process.stdout.write(JSON.stringify({ fingerprint: result.fingerprint,
      environmentDigest: result.environmentDigest, executionPolicy: EXECUTION_POLICY_ID,
      callerUmask, finalUmask: process.umask() }));
  `;
  const outcomes = [0o002, 0o077].map(mask => {
    const child = spawnSync(process.execPath, ['-e', script, String(mask), root,
      require.resolve('../scripts/local-ci/candidate-inputs')], {
      cwd: root, encoding: 'utf8', env: { PATH: '/usr/bin:/bin' }
    });
    expect(child.error).toBeUndefined();
    expect(child.status).toBe(0);
    return JSON.parse(child.stdout);
  });
  expect(outcomes.map(({ fingerprint, environmentDigest, executionPolicy }) => ({ fingerprint, environmentDigest, executionPolicy })))
    .toEqual(Array(2).fill({ fingerprint: outcomes[0].fingerprint, environmentDigest: outcomes[0].environmentDigest,
      executionPolicy: EXECUTION_POLICY_ID }));
  expect(outcomes.map(({ callerUmask, finalUmask }) => [callerUmask, finalUmask])).toEqual([[0o002, 0o002], [0o077, 0o077]]);
});

test('capture entrypoint selects no-scratch Python probes and leaves no qualified-input residue when killed', async () => {
  const testGit = args => execFileSync('/usr/bin/git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    env: { PATH: '/usr/bin:/bin', LC_ALL: 'C', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_ATTR_NOSYSTEM: '1', GIT_AUTHOR_NAME: 'Marcos Santanna', GIT_COMMITTER_NAME: 'Marcos Santanna',
      GIT_AUTHOR_EMAIL: '2573094+mv2sa@users.noreply.github.com',
      GIT_COMMITTER_EMAIL: '2573094+mv2sa@users.noreply.github.com' } });
  for (const name of MANIFESTS) {
    const file = path.join(root, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '{}\n');
  }
  git('add', '.');
  testGit(['commit', '-qm', 'toolset manifest fixture']);
  git('update-ref', 'refs/remotes/origin/master', 'HEAD');

  pythonToolRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'candidate-readonly-tools-'));
  fs.chmodSync(pythonToolRoot, 0o700);
  const homeCache = path.join(pythonToolRoot, 'home/cache');
  for (const directory of ['dependencies/node_modules', 'home/config', 'home/cache', 'home/data',
    'browsers', 'launchers']) fs.mkdirSync(path.join(pythonToolRoot, directory), { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(pythonToolRoot, 'dependencies/node_modules/fixture.js'), 'module.exports = true;\n', { mode: 0o600 });
  const python = '/usr/bin/python3';
  const env = controlledEnvironment({ root: pythonToolRoot });
  execFileSync(python, ['-B', '-I', '-S', '-m', 'venv', '--without-pip', '--copies', path.join(pythonToolRoot, 'venv')], { env });
  const sourceDigest = fingerprintInputs({ inputs: sourceInputs(root), allowedRoots: [root] }).digest;
  fs.writeFileSync(path.join(pythonToolRoot, 'ready.json'), JSON.stringify({ version: 1, nodeVersion: NODE_VERSION,
    sourceDigest, tools: {} }), { mode: 0o600 });

  const qualifiedInputs = [
    { id: 'python-venv', kind: 'tree', path: path.join(pythonToolRoot, 'venv') },
    { id: 'home-cache', kind: 'tree', path: homeCache },
    { id: 'node-dependencies', kind: 'tree', path: path.join(pythonToolRoot, 'dependencies/node_modules') }
  ];
  const captureQualified = () => fingerprintInputs({ inputs: qualifiedInputs, allowedRoots: [pythonToolRoot] }).digest;
  const before = captureQualified();
  const workerPath = path.join(pythonToolRoot, 'capture-worker.js');
  const config = { cwd: root, toolRoot: pythonToolRoot,
    candidateInputs: require.resolve('../scripts/local-ci/candidate-inputs'),
    toolchainInputs: require.resolve('../scripts/local-ci/toolchain-inputs'),
    profile: require.resolve('../scripts/local-ci/toolset-profile') };
  fs.writeFileSync(workerPath, `
    'use strict';
    const path = require('path');
    const config = ${JSON.stringify(config)};
    const { captureCandidate } = require(config.candidateInputs);
    const { resolveGateToolset, pythonInputs } = require(config.toolchainInputs);
    const { controlledEnvironment } = require(config.profile);
    const env = controlledEnvironment({ root: config.toolRoot });
    const discover = ({ root, readOnly, fsImpl }) => ({
      execution: { python: path.join(root, 'venv/bin/python') },
      inputs: [...pythonInputs(root, { env, readOnly, fsImpl, run(command, args) {
        if (typeof process.send === 'function') process.send({ type: 'probe', args });
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
      } }), { id: 'home-cache', kind: 'tree', path: path.join(root, 'home/cache') }],
      env
    });
    const resolveToolset = options => resolveGateToolset({ ...options, toolRoot: config.toolRoot,
      discover, seeds: () => [], native: () => [] });
    captureCandidate({ cwd: config.cwd, resolveToolset });
  `, { mode: 0o600 });

  const child = fork(workerPath, [], { cwd: root, execArgv: [], env: { PATH: '/usr/bin:/bin', HOME: pythonToolRoot },
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
  const exited = new Promise(resolve => child.once('exit', (code, signal) => resolve({ code, signal })));
  const probe = new Promise((resolve, reject) => {
    const onMessage = message => {
      if (message?.type !== 'probe') return;
      child.off('message', onMessage); child.off('exit', onExit); resolve(message);
    };
    const onExit = (code, signal) => {
      child.off('message', onMessage); reject(new Error(`Capture exited before its Python probe (${signal || code}).`));
    };
    child.on('message', onMessage); child.once('exit', onExit);
  });
  let exit;
  try {
    const message = await probe;
    expect(message.args[0]).toBe('-B');
    expect(message.args.some((arg, index) => arg === '-X' && String(message.args[index + 1]).startsWith('pycache_prefix='))).toBe(false);
    expect(fs.readdirSync(homeCache)).toEqual([]);
    expect(captureQualified()).toBe(before);
    child.kill('SIGKILL');
    exit = await exited;
    expect(exit).toEqual({ code: null, signal: 'SIGKILL' });
    expect(fs.readdirSync(homeCache)).toEqual([]);
    expect(captureQualified()).toBe(before);
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await exited;
  }
});

test.each([0o002, 0o077])('dependency copy preserves exact directory/file modes and relative links under umask %i', mask => {
  const modes = [['', 0o700], ['.bin', 0o750], ['pkg', 0o755], ['pkg/lib', 0o710]];
  for (const [relative, mode] of modes) {
    const file = path.join(dependencyRoot, relative);
    if (relative) fs.mkdirSync(file);
    fs.chmodSync(file, mode);
  }
  fs.writeFileSync(path.join(dependencyRoot, 'pkg/lib/tool.js'), 'runtime bytes');
  fs.chmodSync(path.join(dependencyRoot, 'pkg/lib/tool.js'), 0o751);
  fs.chmodSync(path.join(dependencyRoot, 'installed.js'), 0o640);
  fs.symlinkSync('../pkg/lib/tool.js', path.join(dependencyRoot, '.bin/tool'));
  fs.symlinkSync('pkg', path.join(dependencyRoot, 'alias'));
  const candidate = capture(), prior = process.umask(mask);
  let snapshot;
  try {
    snapshot = createCandidateSnapshot({ cwd: root, candidate });
    const copied = path.join(snapshot.cwd, 'node_modules');
    for (const [relative, mode] of [...modes, ['pkg/lib/tool.js', 0o751], ['installed.js', 0o640]]) {
      expect(fs.statSync(path.join(copied, relative)).mode & 0o7777).toBe(mode);
      expect(fs.statSync(path.join(dependencyRoot, relative)).mode & 0o7777).toBe(mode);
    }
    expect(fs.readlinkSync(path.join(copied, '.bin/tool'))).toBe('../pkg/lib/tool.js');
    expect(fs.readlinkSync(path.join(copied, 'alias'))).toBe('pkg');
    expect(fs.readFileSync(path.join(copied, '.bin/tool'), 'utf8')).toBe('runtime bytes');
    expect(dependencyFingerprint(copied)).toBe(candidate.dependencyDigest);
    expect(dependencyFingerprint(dependencyRoot)).toBe(candidate.dependencyDigest);
    expect(process.umask()).toBe(mask);
    snapshot.verify();
  } finally { process.umask(prior); snapshot?.cleanup(); }
});

test.each(['absolute', 'outside-tree'])('rejects nonportable %s dependency link without rewriting source', kind => {
  const text = kind === 'absolute' ? path.join(dependencyRoot, 'installed.js') : '../../node';
  const link = path.join(dependencyRoot, 'bad'); fs.symlinkSync(text, link);
  const candidate = capture();
  expect(() => createCandidateSnapshot({ cwd: root, candidate })).toThrow('Nonportable dependency symlink');
  expect(fs.readlinkSync(link)).toBe(text);
  expect(dependencyFingerprint(dependencyRoot)).toBe(candidate.dependencyDigest);
});

test('persistent source mutation during copy rejects a matching pre-mutation copied tree', () => {
  const candidate = capture(), copy = fs.cpSync;
  const spy = jest.spyOn(fs, 'cpSync').mockImplementation((...args) => {
    copy(...args);
    fs.writeFileSync(path.join(dependencyRoot, 'installed.js'), 'changed during copy');
  });
  try { expect(() => createCandidateSnapshot({ cwd: root, candidate })).toThrow('Prepared dependencies changed during copy'); }
  finally { spy.mockRestore(); }
});

test('component drift diagnostics contain only fixed labels, never input values', () => {
  const first = capture();
  const changed = { ...first, environmentDigest: 'SECRET VALUE', comparisonBase: 'PRIVATE REF', fingerprint: 'changed' };
  expect(candidateDrift(first, changed)).toEqual(['environment-policy', 'comparison-base']);
  expect(candidateDrift(first, { ...first, head: 'changed-head' })).toEqual([]);
  expect(candidateDrift(null, changed)).toEqual(['missing-identity']);
  expect(candidateDrift(first, { ...first, fingerprint: 'only-aggregate' })).toEqual(['aggregate-identity']);
});

test('staged tree, not HEAD, identifies exact source and isolated snapshot bytes', () => {
  const before = capture();
  fs.writeFileSync(path.join(root, 'source.js'), 'staged'); git('add', '.');
  const candidate = capture();
  expect(compareCandidate(before, candidate)).toBe(false);
  const snapshot = createCandidateSnapshot({ cwd: root, candidate });
  try {
    expect(snapshot.resourceReadiness).toMatchObject({ status: 'conditional',
      inodes: { estimate: 'lower-bound', basis: expect.stringContaining('excludes Git metadata') } });
    expect(snapshot.cwd.startsWith(root + path.sep)).toBe(false);
    expect(fs.readFileSync(path.join(snapshot.cwd, 'source.js'), 'utf8')).toBe('staged');
    expect(fs.existsSync(path.join(snapshot.cwd, '.env'))).toBe(false);
    expect(fs.readFileSync(path.join(snapshot.cwd, 'node_modules/installed.js'), 'utf8')).toBe('controlled');
    snapshot.verify();
    fs.writeFileSync(path.join(root, 'source.js'), 'outside mutation');
    expect(fs.readFileSync(path.join(snapshot.cwd, 'source.js'), 'utf8')).toBe('staged');
  } finally { snapshot.cleanup(); }
  expect(git('worktree', 'list', '--porcelain').match(/worktree /g)).toHaveLength(1);
});

test('partial staging, tracked ignored edits, untracked input and intent-to-add fail closed', () => {
  fs.writeFileSync(path.join(root, 'source.js'), 'unstaged');
  expect(capture).toThrow('Index and working');
  git('checkout', '--', 'source.js');
  fs.writeFileSync(path.join(root, 'test.js'), 'untracked');
  expect(capture).toThrow('Untracked');
  git('add', '-N', 'test.js'); expect(capture).toThrow();
  git('reset', '--', 'test.js'); fs.unlinkSync(path.join(root, 'test.js'));
  fs.mkdirSync(path.join(root, '.opencode')); fs.writeFileSync(path.join(root, '.opencode', '.gitignore'), 'a');
  git('add', '.'); fs.appendFileSync(path.join(root, '.opencode', '.gitignore'), 'dirty');
  expect(capture).toThrow('Index and working');
});

test('content, mode, link, controlled dependencies/tools/environment and comparison base change fingerprint', () => {
  let first = capture();
  fs.chmodSync(path.join(root, 'source.js'), 0o755); git('add', '.');
  expect(compareCandidate(first, capture())).toBe(false);
  fs.symlinkSync('source.js', path.join(root, 'alias')); git('add', '.');
  first = capture();
  fs.writeFileSync(path.join(root, 'node_modules', 'installed.js'), 'different');
  expect(compareCandidate(first, capture())).toBe(true);
  fs.writeFileSync(path.join(dependencyRoot, 'installed.js'), 'different');
  expect(compareCandidate(first, capture())).toBe(false);
  first = capture();
  fs.writeFileSync(path.join(toolRoot, 'node'), 'changed tool bytes');
  expect(compareCandidate(first, capture())).toBe(false);
  first = capture();
  expect(compareCandidate(first, capture({ env: { ...process.env, PATH: '/untrusted' } }))).toBe(true);
  expect(compareCandidate(first, capture({ resolveToolset: () => ({ ...toolset(), environment: gateEnvironment({ PATH: '/bin' }) }) }))).toBe(false);
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'second');
  git('update-ref', 'refs/remotes/origin/master', 'HEAD');
  expect(compareCandidate(first, capture())).toBe(false);
});

test('escape links and submodule entries are rejected', () => {
  fs.symlinkSync('/private', path.join(root, 'escape')); git('add', '.'); expect(capture).toThrow('escapes');
  git('rm', '--cached', 'escape'); fs.unlinkSync(path.join(root, 'escape'));
  git('update-index', '--add', '--cacheinfo', `160000,${git('rev-parse', 'HEAD').trim()},submodule`);
  expect(capture).toThrow('submodules');
});

test('prepared dependency fingerprint preserves modes and relative bin links through copy; escapes fail closed', () => {
  const directory = dependencyRoot;
  const first = dependencyFingerprint(directory);
  fs.chmodSync(path.join(directory, 'installed.js'), 0o755);
  expect(dependencyFingerprint(directory)).not.toBe(first);
  fs.symlinkSync('installed.js', path.join(directory, 'alias'));
  fs.mkdirSync(path.join(directory, '.bin')); fs.symlinkSync('../installed.js', path.join(directory, '.bin/tool'));
  expect(dependencyFingerprint(directory)).toMatch(/^[a-f0-9]{64}$/);
  const candidate = capture(), snapshot = createCandidateSnapshot({ cwd: root, candidate });
  try { snapshot.verify(); expect(dependencyFingerprint(path.join(snapshot.cwd, 'node_modules'))).toBe(candidate.dependencyDigest); }
  finally { snapshot.cleanup(); }
  fs.symlinkSync(root, path.join(directory, 'outside'));
  expect(() => dependencyFingerprint(directory)).toThrow('ROOT_ESCAPE');
});

test('environment strips secrets, live roots and runtime injection; CI owns browser server', () => {
  const env = gateEnvironment({ PATH: '/bin', NODE_OPTIONS: '--require=evil', PYTHONPATH: '/live', NOTES_DIR: '/live', UPDATE_SNAPSHOTS: '1', SECRET: 'value' });
  expect(env.CI).toBe('1');
  for (const key of ['NODE_OPTIONS', 'PYTHONPATH', 'NOTES_DIR', 'UPDATE_SNAPSHOTS', 'SECRET']) expect(env).not.toHaveProperty(key);
  expect(() => gateEnvironment({ PATH: '.:/bin' })).toThrow();
});

test('candidate Git forwards shell metacharacters as literal argv without injection', () => {
  const marker = path.join(root, 'shell injection marker');
  const literal = `spaces ; touch "${marker}"; $(touch "${marker}")`;

  candidateGit(root, ['config', '--local', 'candidate.literal-argv', literal]);

  expect(candidateGit(root, ['config', '--local', '--get', 'candidate.literal-argv']).trim()).toBe(literal);
  expect(fs.existsSync(marker)).toBe(false);
});

test('test/config/lock changes and revert are bound by actual staged bytes', () => {
  const first = capture();
  for (const name of ['test.js', 'project.config.js', 'package-lock.json']) {
    fs.writeFileSync(path.join(root, name), '{}'); git('add', name);
    expect(compareCandidate(first, capture())).toBe(false);
    git('rm', '--cached', name); fs.unlinkSync(path.join(root, name));
  }
  expect(compareCandidate(first, capture())).toBe(true);
});

test('conflicted index cannot be captured', () => {
  const oid = git('rev-parse', 'HEAD:source.js').trim();
  git('update-index', '--force-remove', 'source.js');
  execFileSync('git', ['update-index', '--index-info'], { cwd: root, input: `100644 ${oid} 1\tsource.js\n100644 ${oid} 2\tsource.js\n` });
  expect(capture).toThrow('Conflicts');
});

test('source checks precede toolset discovery; missing preparation is actionable and never bootstraps', () => {
  const resolveToolset = jest.fn(() => { throw new Error('not ready'); });
  fs.writeFileSync(path.join(root, 'source.js'), 'dirty');
  expect(() => capture({ resolveToolset })).toThrow('Index and working');
  expect(resolveToolset).not.toHaveBeenCalled();
  git('checkout', '--', 'source.js');
  expect(() => capture({ resolveToolset })).toThrow('toolset-prepare.js --node-distribution /absolute/path');
  expect(resolveToolset).toHaveBeenCalledWith({ cwd: root, readOnly: true });
});

test('candidate mutation during toolset resolution causes rejection', () => {
  const mutateStaged = () => {
    fs.writeFileSync(path.join(root, 'source.js'), 'staged during toolset');
    git('add', 'source.js');
    return toolset();
  };
  expect(() => capture({ resolveToolset: mutateStaged })).toThrow(
    'Candidate source, index, HEAD, or comparison base changed during toolset resolution.'
  );

  git('checkout', '--', 'source.js');
  const mutateHead = () => {
    git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--allow-empty', '-qm', 'mutation during toolset');
    return toolset();
  };
  expect(() => capture({ resolveToolset: mutateHead })).toThrow(
    'Candidate source, index, HEAD, or comparison base changed during toolset resolution.'
  );

  git('reset', '--hard', 'HEAD~1');
  const mutateBase = () => {
    const other = git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
      'commit-tree', git('write-tree').trim(), '-m', 'other base').trim();
    git('update-ref', 'refs/remotes/origin/master', other);
    return toolset();
  };
  expect(() => capture({ resolveToolset: mutateBase })).toThrow(
    'Candidate source, index, HEAD, or comparison base changed during toolset resolution.'
  );

  git('update-ref', 'refs/remotes/origin/master', git('rev-parse', 'HEAD').trim());
  const mutateWorking = () => {
    fs.writeFileSync(path.join(root, 'source.js'), 'unstaged change');
    return toolset();
  };
  expect(() => capture({ resolveToolset: mutateWorking })).toThrow('Index and working');
  git('checkout', '--', 'source.js');
});

test('coordinator ignores global Git config while private snapshot fixes HEAD and base', () => {
  const config = path.join(root, '.local-ci-tmp', 'global-config');
  fs.mkdirSync(path.dirname(config));
  fs.writeFileSync(config, '[core]\n hooksPath = /untrusted/hooks\n[init]\n templateDir = /untrusted/template\n');
  const previous = process.env.GIT_CONFIG_GLOBAL;
  process.env.GIT_CONFIG_GLOBAL = config;
  try {
    const candidate = capture();
    const snapshot = createCandidateSnapshot({ cwd: root, candidate });
    try {
      expect(execFileSync('git', ['rev-parse', 'HEAD'], { cwd: snapshot.cwd, encoding: 'utf8' }).trim()).toBe(candidate.comparisonBase);
      expect(fs.existsSync(path.join(snapshot.cwd, '.git', 'objects', 'info', 'alternates'))).toBe(false);
      snapshot.verify();
    } finally { snapshot.cleanup(); }
  } finally {
    if (previous === undefined) delete process.env.GIT_CONFIG_GLOBAL;
    else process.env.GIT_CONFIG_GLOBAL = previous;
  }
});

test('scratch parent is portable, private and external; ignored origin nesting and npm ancestors are rejected', () => {
  const candidate = capture();
  const parent = fs.mkdtempSync(path.join(scratch.directory, 'reviewed-scratch-'));
  try {
    const snapshot = createCandidateSnapshot({ cwd: root, candidate, scratchParent: parent });
    try {
      expect(snapshot.cwd.startsWith(parent + path.sep)).toBe(true);
      expect(fs.statSync(path.dirname(snapshot.cwd)).mode & 0o777).toBe(0o700);
      snapshot.verify();
    } finally { snapshot.cleanup(); }
    fs.mkdirSync(path.join(parent, 'nested'), { mode: 0o700 }); fs.mkdirSync(path.join(parent, 'node_modules'), { mode: 0o700 });
    expect(() => createCandidateSnapshot({ cwd: root, candidate, scratchParent: path.join(parent, 'nested') })).toThrow('ancestor contains');
    expect(fs.readdirSync(parent).sort()).toEqual(['nested', 'node_modules']);
    const nested = path.join(root, '.local-ci-tmp'); fs.mkdirSync(nested);
    expect(() => createCandidateSnapshot({ cwd: root, candidate, scratchParent: nested })).toThrow('Unsafe');
    expect(() => createCandidateSnapshot({ cwd: root, candidate, scratchParent: toolRoot })).toThrow('outside the prepared toolset');
  } finally { fs.rmSync(parent, { recursive: true, force: true }); }
});

test('unsafe inherited TMPDIR is rejected by default, while explicit external fixture scratch remains valid', () => {
  const candidate = capture();
  const nested = path.join(root, '.local-ci-tmp/tmp'); fs.mkdirSync(nested, { recursive: true, mode: 0o700 });
  // Jest virtualizes process.env; mock the OS accessor here. The separate acceptance
  // invocation sets real TMPDIR before Node starts to exercise the native accessor.
  const tmpdir = jest.spyOn(os, 'tmpdir').mockReturnValue(nested);
  let snapshot;
  try {
    expect(() => createSnapshot({ cwd: root, candidate })).toThrow('inherited TMPDIR is checkout-local; pass --scratch-parent');
    snapshot = createCandidateSnapshot({ cwd: root, candidate });
    expect(snapshot.cwd.startsWith(root + path.sep)).toBe(false);
    snapshot.verify();
    const writable = path.join(scratch.directory, 'writable'); fs.mkdirSync(writable, { mode: 0o700 });
    fs.chmodSync(writable, 0o770);
    expect(() => createCandidateSnapshot({ cwd: root, candidate, scratchParent: writable })).toThrow('without the sticky bit');
    expect(() => createCandidateSnapshot({ cwd: root, candidate, scratchParent: writable })).toThrow(`${writable}, mode 0770`);
  } finally {
    tmpdir.mockRestore();
    snapshot?.cleanup();
  }
});

test('low scratch disk space fails actionably before creating or removing any shared data', () => {
  const candidate = capture();
  const statfs = jest.spyOn(fs, 'statfsSync').mockReturnValue({ bavail: 1, bsize: 4096 });
  const mkdir = jest.spyOn(fs, 'mkdtempSync'), remove = jest.spyOn(fs, 'rmSync');
  try {
    expect(() => createCandidateSnapshot({ cwd: root, candidate })).toThrow('--scratch-parent');
    expect(mkdir).not.toHaveBeenCalled(); expect(remove).not.toHaveBeenCalled();
  } finally { statfs.mockRestore(); mkdir.mockRestore(); remove.mockRestore(); }
});

test('snapshot end verification rejects changing the pinned HEAD even when source and comparison ref remain identical', () => {
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--allow-empty', '-qm', 'metadata only');
  const candidate = capture(), snapshot = createCandidateSnapshot({ cwd: root, candidate });
  try {
    const commit = execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
      'commit-tree', candidate.candidateTree, '-p', candidate.comparisonBase, '-m', 'changed head'], { cwd: snapshot.cwd, encoding: 'utf8' }).trim();
    execFileSync('git', ['update-ref', 'HEAD', commit], { cwd: snapshot.cwd });
    expect(() => snapshot.verify()).toThrow('Snapshot inputs changed');
  } finally { snapshot.cleanup(); }
});

test('capture measurements count source rereads without changing identity or writing inputs', () => {
  const status = git('status', '--porcelain');
  const baseline = capture();
  let time = 0n;
  const metricsClock = () => { time += 1000000n; return time; };
  const measured = capture({ metricsClock });
  const sourceBytes = ['.gitignore', 'source.js'].reduce((sum, name) =>
    sum + fs.readFileSync(path.join(root, name)).length, 0);

  expect(measured.fingerprint).toBe(baseline.fingerprint);
  expect(measured.captureMetrics).toMatchObject({
    schemaVersion: 1,
    durationUnit: 'ms',
    captureCount: 1,
    phases: {
      sourceBefore: { status: 'completed', timingStatus: 'available', durationMs: 1 },
      toolset: { status: 'completed', timingStatus: 'available', durationMs: 1 },
      sourceAfter: { status: 'completed', timingStatus: 'available', durationMs: 1 }
    },
    source: {
      inspectionPassCount: 2,
      inspections: { status: 'available', files: 4, bytes: sourceBytes * 2 },
      uniqueContent: { status: 'available', files: 2, bytes: sourceBytes }
    }
  });
  expect(JSON.stringify(measured.captureMetrics)).not.toContain(root);
  expect(JSON.stringify(measured.captureMetrics)).not.toContain('source.js');
  expect(git('status', '--porcelain')).toBe(status);

  const invalidClock = capture({ metricsClock: () => { throw new Error('private clock detail'); } });
  expect(invalidClock.fingerprint).toBe(baseline.fingerprint);
  expect(invalidClock.captureMetrics.phases.sourceBefore).toMatchObject({
    status: 'completed', timingStatus: 'unknown', durationMs: null
  });
  expect(JSON.stringify(invalidClock.captureMetrics)).not.toContain('private clock detail');
  expect(git('status', '--porcelain')).toBe(status);
});
