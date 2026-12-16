'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const { execFileSync, fork, spawnSync } = require('child_process');
const { runDelivery } = require('../scripts/delivery/cli');
const { prepareCheckout } = require('../scripts/delivery/checkout-prepare');
const { safeHookPath, validateHookReadiness } = require('../scripts/delivery/hook-readiness');
const { preparePrivateHook, readPrivate, verifyHookWitness, posixQuote } = require('../scripts/delivery/source-hook');
const { runPrePush } = require('../scripts/local-ci/pre-push');
const { createSourceDelivery } = require('../scripts/delivery/source-operations');
const { createSourceJournal } = require('../scripts/delivery/source-journal');
const { packageReview } = require('../scripts/delivery/review-package');
const {
  buildProjectCloseoutBinding,
  validateProjectCloseoutBinding,
  validateProjectCloseoutReport,
  MODE
} =
  require('../scripts/delivery/project-closeout-profile');
const { createProjectCloseoutStore, COMMANDS, canonicalJsonString } = require('../scripts/delivery/project-closeout-store');
const { createCandidateSnapshot, dependencyFingerprint } = require('../scripts/local-ci/candidate-snapshot');
const { runSnapshotProcess } = require('../scripts/local-ci/snapshot-process');
const { receiptStore } = require('../scripts/local-ci/gate-receipt');
const { captureCandidate, sourceIdentity } = require('../scripts/local-ci/candidate-inputs');
const { makeGit } = require('../scripts/delivery/admin-acceptance-private');
const { deriveCheckerClosure } = require('../scripts/delivery/project-closeout-qualification');
const { resolveGateToolset } = require('../scripts/local-ci/toolchain-inputs');
const { assertPrivateRoot, defaultToolRoot, executionPaths } = require('../scripts/local-ci/toolset-profile');
const { makeEvidenceBoundCapture, createProjectCloseoutFixture, sha256 } =
  require('./helpers/delivery-project-closeout-v2');
const { closeoutFixtureSourceFiles } = require('./helpers/delivery-project-closeout-v2-source');
const { runScenario: runOwnedScenario } = require('./helpers/delivery-project-closeout-v2-isolation');
const { exerciseDisconnectedCloseout, packageFixtureReview } = require('./helpers/delivery-project-closeout-v2-reconnect');

jest.setTimeout(300000);

const ACCEPTANCE_CLASS = 'project-closeout-v2';
const GIT_ENV = Object.freeze({
  PATH: '/usr/bin:/bin', LC_ALL: 'C', GIT_OPTIONAL_LOCKS: '0',
  GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_ATTR_NOSYSTEM: '1',
  GIT_AUTHOR_NAME: 'Marcos Santanna', GIT_AUTHOR_EMAIL: '2573094+mv2sa@users.noreply.github.com',
  GIT_COMMITTER_NAME: 'Marcos Santanna', GIT_COMMITTER_EMAIL: '2573094+mv2sa@users.noreply.github.com'
});

function runGit(cwd, args, encoding = 'utf8') {
  return execFileSync('/usr/bin/git', args, { cwd, env: GIT_ENV, encoding,
    stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 256 * 1024 * 1024 });
}

function writeRemoteFixture(file, base) {
  fs.writeFileSync(file, JSON.stringify({ version: 1, base }), { flag: 'wx', mode: 0o600 });
}

function closeoutProfileRoot(snapshotRoot) {
  const bindingPath = process.env.EX02_PYTHON_SNAPSHOT;
  if (bindingPath === undefined) return snapshotRoot;
  const expectedPath = path.join(path.dirname(snapshotRoot), 'python-source.json');
  if (bindingPath !== expectedPath || !path.isAbsolute(bindingPath) || path.normalize(bindingPath) !== bindingPath ||
      fs.realpathSync(bindingPath) !== bindingPath) throw new Error('Snapshot Python binding path is invalid.');
  const before = fs.lstatSync(bindingPath);
  if (!before.isFile() || before.isSymbolicLink() || before.uid !== process.getuid() ||
      (before.mode & 0o7777) !== 0o600 || before.nlink !== 1 || before.size > 4096) {
    throw new Error('Snapshot Python binding is unsafe.');
  }
  const fd = fs.openSync(bindingPath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  let bindingBytes;
  try {
    const opened = fs.fstatSync(fd);
    const same = stat => stat.isFile() && !stat.isSymbolicLink() && stat.uid === before.uid &&
      (stat.mode & 0o7777) === 0o600 && stat.nlink === 1 && stat.dev === before.dev && stat.ino === before.ino &&
      stat.size === before.size && stat.mtimeMs === before.mtimeMs && stat.ctimeMs === before.ctimeMs;
    if (!same(opened)) throw new Error('Snapshot Python binding changed.');
    const buffer = Buffer.alloc(before.size + 1);
    let length = 0, count;
    while ((count = fs.readSync(fd, buffer, length, buffer.length - length, null)) > 0) {
      length += count;
      if (length > before.size) throw new Error('Snapshot Python binding changed size.');
    }
    bindingBytes = Buffer.from(buffer.subarray(0, length));
    const after = fs.fstatSync(fd), pathAfter = fs.lstatSync(bindingPath);
    if (length !== before.size || !same(after) || !same(pathAfter) || fs.realpathSync(bindingPath) !== bindingPath) {
      throw new Error('Snapshot Python binding changed during read.');
    }
  } finally { fs.closeSync(fd); }
  let binding;
  try { binding = JSON.parse(bindingBytes.toString('utf8')); }
  catch (_) { throw new Error('Snapshot Python binding is malformed.'); }
  if (JSON.stringify(binding) !== bindingBytes.toString('utf8') ||
      Object.keys(binding).sort().join(',') !== 'origin,root,tree,version' || binding.version !== 1 ||
      binding.root !== snapshotRoot || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(binding.tree || '') ||
      typeof binding.origin !== 'string' || !path.isAbsolute(binding.origin) ||
      path.normalize(binding.origin) !== binding.origin || fs.realpathSync(binding.origin) !== binding.origin ||
      sourceIdentity(snapshotRoot).candidateTree !== binding.tree) {
    throw new Error('Snapshot Python binding does not match the materialized candidate.');
  }
  const top = execFileSync('/usr/bin/git', ['rev-parse', '--show-toplevel'], { cwd: binding.origin,
    encoding: 'utf8', env: { PATH: '/usr/bin:/bin', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_ATTR_NOSYSTEM: '1', GIT_OPTIONAL_LOCKS: '0' } }).trim();
  if (top !== binding.origin) throw new Error('Snapshot profile origin is not a canonical Git root.');
  return binding.origin;
}

function snapshotHuskyDependencies(snapshotRoot, expectedDigest) {
  const dependencyRoot = path.join(snapshotRoot, 'node_modules');
  if (!fs.lstatSync(dependencyRoot).isDirectory() || fs.realpathSync(dependencyRoot) !== dependencyRoot) {
    throw new Error('Snapshot Husky dependencies must be a physical directory.');
  }
  if (dependencyFingerprint(dependencyRoot) !== expectedDigest) throw new Error('Snapshot Husky dependency digest differs.');
  return dependencyRoot;
}

function fixtureHuskyToolset(profileRoot, snapshotRoot, digests) {
  const toolRoot = defaultToolRoot(profileRoot);
  if (snapshotRoot === undefined) {
    const tools = resolveGateToolset({ cwd: profileRoot, toolRoot, readOnly: true });
    if (tools.dependencyDigest !== digests.dependencyDigest || tools.toolchainDigest !== digests.toolchainDigest) {
      throw new Error('Standalone Husky toolset differs from validation evidence.');
    }
    return tools;
  }
  assertPrivateRoot(toolRoot);
  const { node } = executionPaths(toolRoot, {});
  if (process.execPath !== node || safeHookPath(node, fs, { executable: true }).uid !== process.getuid()) {
    throw new Error('Snapshot Husky installer requires the running profile Node.');
  }
  return { dependencyRoot: snapshotHuskyDependencies(snapshotRoot, digests.dependencyDigest), execution: { node } };
}

describe('project-closeout-v2 native public and hook composition', () => {
  let fixture;
  let admittedChild = false;
  const runScenario = (id, body) => runOwnedScenario(id, body, {
    onAdmitted: () => { admittedChild = true; }
  });
  afterEach(() => {
    if (!admittedChild) fixture?.cleanup();
    admittedChild = false;
    fixture = undefined;
  });

  test('fixture Husky refuses changed bytes in the materialized dependency tree', () => {
    const parent = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'husky-digest-'));
    try {
      const checkout = path.join(parent, 'checkout'), modules = path.join(checkout, 'node_modules');
      fs.mkdirSync(modules, { recursive: true, mode: 0o700 });
      const file = path.join(modules, 'fixture.js');
      fs.writeFileSync(file, '1', { flag: 'wx', mode: 0o600 });
      const digest = dependencyFingerprint(modules);
      expect(snapshotHuskyDependencies(checkout, digest)).toBe(modules);
      fs.writeFileSync(file, '2');
      expect(() => snapshotHuskyDependencies(checkout, digest)).toThrow('Snapshot Husky dependency digest differs.');
    } finally { fs.rmSync(parent, { recursive: true }); }
  });

  test('snapshot runner restores its caller mask after an owned invocation', () => {
    const runner = require.resolve('../scripts/local-ci/snapshot-runner');
    const child = spawnSync(process.execPath, ['-e',
      `process.umask(0o077);const runner=require(${JSON.stringify(runner)});` +
      `runner.execute('inspect').then(()=>process.stdout.write(String(process.umask()))).catch(()=>{process.exitCode=1})`], {
      cwd: path.resolve(__dirname, '..'), encoding: 'utf8',
      env: { PATH: '/usr/bin:/bin', HOME: os.tmpdir(), TMPDIR: os.tmpdir(), LC_ALL: 'C' }, timeout: 30000
    });
    expect(child.status).toBe(0);
    expect(child.stdout).toBe(String(0o077));
  });

  // Schedule lighter single-hash scenarios before the three-hash public CLI/hook case
  // so it runs after early frontend/Python lane contention drains, without relaxing its 280s watchdog.
  test('owned v2 snapshot child runs its fixed profile under umask 022 from a 002 parent', async () =>
    runScenario('owned-snapshot-mask', async isolation => {
    const sourceRoot = fs.realpathSync(path.resolve(__dirname, '..'));
    const profileRoot = closeoutProfileRoot(sourceRoot);
    fixture = await createProjectCloseoutFixture({ sourceRoot,
      sourceFiles: closeoutFixtureSourceFiles(sourceRoot), rootParent: isolation.rootParent });
    fixture.commitCloseout();
    const parentUmask = isolation.writeMask('owned-snapshot-set-002', 0o002);
    let disposable;
    let unlock;
    try {
      const toolRoot = defaultToolRoot(profileRoot), cache = path.join(toolRoot, 'home/cache');
      const cacheBefore = fs.readdirSync(cache).sort();
      const tools = resolveGateToolset({ cwd: profileRoot, toolRoot, readOnly: true });
      expect(tools.toolchainDigest).toMatch(/^[a-f0-9]{64}$/);
      expect(tools.dependencyDigest).toMatch(/^[a-f0-9]{64}$/);
      expect(tools.execution.node.startsWith(`${toolRoot}${path.sep}`)).toBe(true);
      expect(fs.readdirSync(cache).sort()).toEqual(cacheBefore);
      const missingToolRoot = path.join(fixture.rootDir, 'missing-toolset-root');
      expect(() => resolveGateToolset({ cwd: profileRoot, toolRoot: missingToolRoot, readOnly: true })).toThrow();
      expect(fs.existsSync(missingToolRoot)).toBe(false);
      const toolRootAlias = path.join(fixture.rootDir, 'toolset-root-alias');
      fs.symlinkSync(toolRoot, toolRootAlias);
      expect(() => resolveGateToolset({ cwd: profileRoot, toolRoot: toolRootAlias, readOnly: true })).toThrow(/non-symlink/);
      expect(fs.lstatSync(toolRootAlias).isSymbolicLink()).toBe(true);
      const candidate = captureCandidate({ cwd: fixture.repoDir, resolveToolset: options => {
        if (options?.readOnly !== true) throw new Error('Owned profile fixture toolset must be read-only.');
        return tools;
      } });
      const git = makeGit(fixture.repoDir);
      const baseTree = git.text(['rev-parse', `${candidate.comparisonBase}^{tree}`]);
      const closure = deriveCheckerClosure({ git, tree: baseTree }).closure;
      const boundCandidate = { ...candidate, checkerDigest: closure.digest };
      // This binding is execution-only; the public CLI test below exercises registered
      // checker qualification and evidence issuance through the real worker path.
      const binding = buildProjectCloseoutBinding({
        validationRunId: crypto.randomUUID(),
        qualificationId: 'a'.repeat(64),
        repository: 'owner/repo',
        boot: crypto.randomUUID(),
        startedAt: Date.now(),
        baseTree,
        candidate: boundCandidate,
        checkerDigest: closure.digest
      });
      validateProjectCloseoutBinding(binding, { candidate: boundCandidate });
      disposable = createCandidateSnapshot({ cwd: fixture.repoDir, candidate, scratchParent: fixture.rootDir });
      const bindingPath = path.join(path.dirname(disposable.cwd), 'project-closeout-v2-binding.json');
      fs.writeFileSync(bindingPath, canonicalJsonString(binding), { flag: 'wx', mode: 0o600 });
      unlock = receiptStore(fixture.repoDir).lock({ reclaim: false });
      isolation.phase('publicvalidation');
      const report = await runSnapshotProcess({
        cwd: disposable.cwd,
        origin: fixture.repoDir,
        candidate: boundCandidate,
        signal: new AbortController().signal,
        mode: MODE,
        adminBinding: binding,
        adminBindingPath: bindingPath,
        registerConsumer: record => unlock.registerConsumer(record)
      });
      validateProjectCloseoutReport(report, binding);
      disposable.verify();
      expect(report.commands).toEqual(COMMANDS);
      expect(report.results).toHaveLength(6);
      expect(report.results.every(result => result.status === 'pass' && result.exitCode === 0)).toBe(true);
      expect(process.umask()).toBe(0o002);
      expect(fs.statSync(bindingPath).mode & 0o777).toBe(0o600);
      expect(fs.statSync(path.dirname(disposable.cwd)).mode & 0o777).toBe(0o700);
      expect(fs.statSync(path.join(path.dirname(disposable.cwd), 'python-source.json')).mode & 0o777).toBe(0o600);
      disposable.cleanup();
      disposable = null;
      unlock();
      unlock = null;
    } finally {
      if (disposable) disposable.cleanup();
      if (unlock) unlock();
      isolation.writeMask('owned-snapshot-restore-parent', parentUmask);
    }
  }));

  test('reconnects after both interruption cuts and authorizes one typed successor', async () =>
    runScenario('closeout-reconnect', async isolation => {
      const sourceRoot = fs.realpathSync(path.resolve(__dirname, '..'));
      const toolRoot = closeoutProfileRoot(sourceRoot);
      const huskySnapshot = process.env.EX02_PYTHON_SNAPSHOT === undefined ? undefined : sourceRoot;
      fixture = await createProjectCloseoutFixture({ sourceRoot, sourceFiles: closeoutFixtureSourceFiles(sourceRoot),
        rootParent: isolation.rootParent });
      const candidate = fixture.commitCloseout();
      isolation.phase('publicvalidation');
      const runSnapshot = isolation.createDeliverySupervision();
      // Reuse the qualified toolset within this owned diagnostic. The real snapshot still
      // runs the exact six commands and verifies its candidate and dependency copies.
      const workerPath = require.resolve('./helpers/delivery-project-closeout-v2-worker');
      const remoteFile = path.join(fixture.rootDir, 'reconnect-base.json');
      writeRemoteFixture(remoteFile, fixture.sourceCommit);
      const issued = await runDelivery(['admin', 'validate', '--cwd', fixture.repoDir, '--class', ACCEPTANCE_CLASS,
        '--scratch-parent', fixture.rootDir], { createSupervision: runSnapshot,
        fork: (_entry, args, options) => fork(workerPath, args, { ...options, env: { ...options.env,
          PROJECT_CLOSEOUT_V2_REMOTE_FIXTURE: remoteFile, PROJECT_CLOSEOUT_V2_TOOLSET_REPO: toolRoot,
          PROJECT_CLOSEOUT_V2_RECONNECT_CAPTURE: '1' } }) });
      expect(issued).toMatchObject({ exitCode: 0, result: { commandCount: 6, fullRun: false, receiptPublished: false } });
      const evidence = createProjectCloseoutStore({ commonDir: fixture.commonDir }).readEvidence(issued.result.evidenceId);
      expect(evidence.commands).toEqual(COMMANDS);
      const tools = fixtureHuskyToolset(toolRoot, huskySnapshot, evidence.componentDigests);
      isolation.phase('Husky');
      const hookEnv = { PATH: '/usr/bin:/bin', HOME: fixture.rootDir, LC_ALL: 'C', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' };
      await prepareCheckout({ cwd: fixture.repoDir, env: hookEnv, resolveToolset: () => tools });
      const bareDir = path.join(fixture.rootDir, 'reconnect-origin.git');
      fs.mkdirSync(bareDir, { mode: 0o700 });
      runGit(bareDir, ['init', '--bare', '-b', 'master']);
      fixture.git(['remote', 'set-url', '--push', 'origin', `file://${bareDir}`]);
      const pin = { repo: evidence.repository, branch: 'master', head: candidate.head, tree: candidate.tree,
        base: 'master', baseOid: candidate.base };
      const review = packageFixtureReview({ fixture, pin, evidence });
      expect(fs.readFileSync(fixture.rootReceiptPath)).toEqual(fixture.rootReceiptBytes);
      require('./helpers/native-push-receipt').seedPushReceipt(fixture.repoDir,
        makeEvidenceBoundCapture(fixture.repoDir, evidence)());
      const pushReceiptBytes = fs.readFileSync(fixture.rootReceiptPath);
      isolation.phase('transport-review');
      await exerciseDisconnectedCloseout({ fixture, evidence, bareDir, review, dependencies: tools.dependencyRoot, pushReceiptBytes });
    }));

  test('public CLI/worker runs the real six-command snapshot, then a witnessed Git hook admits local-bare transport', async () =>
    runScenario('public-cli-hook', async isolation => {
    const sourceRoot = fs.realpathSync(path.resolve(__dirname, '..'));
    const profileRoot = closeoutProfileRoot(sourceRoot);
    const huskySnapshot = process.env.EX02_PYTHON_SNAPSHOT === undefined ? undefined : sourceRoot;
    fixture = await createProjectCloseoutFixture({ sourceRoot, advanceBeforeAnchorExport: true,
      sourceFiles: closeoutFixtureSourceFiles(sourceRoot), rootParent: isolation.rootParent });
    const candidateCommit = fixture.commitCloseout();
    const rootReceiptBefore = fs.readFileSync(fixture.rootReceiptPath);
    const remoteFixture = path.join(fixture.rootDir, 'remote-ref.json');
    writeRemoteFixture(remoteFixture, fixture.sourceCommit);
    const diagnosticFile = path.join(fixture.rootDir, 'native-refusal.json');
    const workerPath = require.resolve('./helpers/delivery-project-closeout-v2-worker');
    const forkFixtureWorker = (_worker, args, options) => fork(workerPath, args, {
      ...options,
      env: {
        ...options.env,
        PROJECT_CLOSEOUT_V2_REMOTE_FIXTURE: remoteFixture,
        PROJECT_CLOSEOUT_V2_TOOLSET_REPO: profileRoot,
        PROJECT_CLOSEOUT_V2_DIAGNOSTIC: diagnosticFile
      }
    });

    const originalUmask = isolation.writeMask('public-set-077', 0o077);
    let cli;
    try {
      isolation.phase('publicvalidation');
      cli = await runDelivery(['admin', 'validate', '--cwd', fixture.repoDir,
        '--class', ACCEPTANCE_CLASS, '--scratch-parent', fixture.rootDir], {
        fork: forkFixtureWorker,
        createSupervision: isolation.createDeliverySupervision()
      });
      expect(process.umask()).toBe(0o077);
    } finally {
      isolation.writeMask('public-restore-original', originalUmask);
    }
    if (cli.exitCode !== 0 && fs.existsSync(diagnosticFile)) {
      throw new Error(`Native project closeout refusal: ${fs.readFileSync(diagnosticFile, 'utf8')}`);
    }
    expect(cli.exitCode).toBe(0);
    expect(cli.result).toMatchObject({
      ok: true,
      acceptanceClass: ACCEPTANCE_CLASS,
      fullRun: false,
      receiptPublished: false,
      authority: false,
      outcome: 'documentation-only-validated',
      commandCount: 6,
      head: candidateCommit.head,
      tree: candidateCommit.tree,
      comparisonBase: fixture.sourceCommit
    });

    const store = createProjectCloseoutStore({ commonDir: fixture.commonDir });
    const evidence = store.readEvidence(cli.result.evidenceId);
    // The CLI/worker above exercises freshly re-resolved controlled identities. For the
    // source/hook composition below, this disclosed fixture seam recaptures real Git bytes
    // while pinning tool identity to that just-issued evidence; verifier and hook are real.
    const captureCandidateImpl = makeEvidenceBoundCapture(fixture.repoDir, evidence);
    expect(evidence.commands).toEqual(COMMANDS);
    expect(evidence.outcomes).toHaveLength(6);
    expect(evidence.outcomes.every(item => item.status === 'pass' && item.exitCode === 0)).toBe(true);
    expect(evidence.outcomes.some(item => /\btest\b|coverage|visual/.test(item.id))).toBe(false);
    expect(fs.readFileSync(fixture.rootReceiptPath)).toEqual(rootReceiptBefore);

    process.stderr.write('[native-closeout] public six-command snapshot passed\n');
    // Only the fixture installer needs these two inputs; the worker's fresh captures stay independent.
    const toolset = fixtureHuskyToolset(profileRoot, huskySnapshot, evidence.componentDigests);
    const configHome = path.join(fixture.rootDir, 'config');
    fs.mkdirSync(configHome, { mode: 0o700 });
    const hookEnv = { PATH: '/usr/bin:/bin', HOME: fixture.rootDir, XDG_CONFIG_HOME: configHome,
      LC_ALL: 'C', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' };
    isolation.phase('Husky');
    const prepared = await prepareCheckout({ cwd: fixture.repoDir, env: hookEnv, resolveToolset: options => {
      if (options?.readOnly !== true) throw new Error('Fixture Husky toolset resolution must be read-only.');
      return toolset;
    } });
    expect(prepared.hooks).toMatchObject({ status: 'ready', verified: true });
    expect(validateHookReadiness({ cwd: fixture.repoDir, env: hookEnv }).verified).toBe(true);
    process.stderr.write('[native-closeout] pinned Husky fixture is ready\n');

    const bareDir = path.join(fixture.rootDir, 'source-remote.git');
    fs.mkdirSync(bareDir, { mode: 0o700 });
    runGit(bareDir, ['init', '--bare', '-b', 'master']);
    fs.chmodSync(bareDir, 0o700);
    fixture.git(['checkout', '-b', 'fixture-closeout']);
    fixture.git(['remote', 'set-url', '--push', 'origin', `file://${bareDir}`]);
    const pin = {
      repo: 'owner/repo',
      head: candidateCommit.head,
      tree: candidateCommit.tree,
      branch: 'fixture-closeout',
      base: 'master',
      baseOid: fixture.sourceCommit
    };
    const acceptanceIdentity = {
      runId: evidence.validationRunId,
      fingerprint: evidence.fingerprint,
      candidateTree: evidence.tree,
      comparisonBase: evidence.comparisonBase,
      policy: ACCEPTANCE_CLASS,
      receiptId: evidence.evidenceId
    };
    const witnessState = {};
    const localGitExec = (binary, args, options) => {
      if (binary === '/usr/bin/git' && args.join(' ') === 'remote get-url --push --all origin') {
        return options?.encoding ? 'https://github.com/owner/repo.git\n' : Buffer.from('https://github.com/owner/repo.git\n');
      }
      return execFileSync(binary, args, options);
    };
    const commandImpl = {
      git: async args => {
        if (args[0] === 'ls-remote') {
          return runGit(fixture.repoDir, ['ls-remote', '--refs', `file://${bareDir}`, args.at(-1)]);
        }
        return execFileSync('/usr/bin/git', args, { cwd: fixture.repoDir, env: GIT_ENV,
          encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 256 * 1024 * 1024 });
      }
    };
    const wrapPrivateHook = options => {
      const hook = preparePrivateHook(options);
      const entry = require.resolve('../scripts/delivery/delivery-hook-entry');
      const prePush = require.resolve('../scripts/local-ci/pre-push');
      const helper = require.resolve('./helpers/delivery-project-closeout-v2');
      const evidenceBinding = JSON.stringify({ head: evidence.head, tree: evidence.tree,
        comparisonBase: evidence.comparisonBase, fingerprint: evidence.fingerprint,
        componentDigests: evidence.componentDigests });
      const inline = `const fs=require('fs');` +
        `const {runDeliveryHookEntry}=require(${JSON.stringify(entry)});` +
        `const {runPrePush}=require(${JSON.stringify(prePush)});` +
        `const {makeEvidenceBoundCapture}=require(${JSON.stringify(helper)});` +
        `const capture=makeEvidenceBoundCapture(process.cwd(),${evidenceBinding});` +
        `runDeliveryHookEntry({cwd:process.cwd(),descriptorPath:process.argv[1],` +
        `input:fs.readFileSync(0,'utf8'),argv:process.argv.slice(2),` +
        `repositoryImpl:()=> 'owner/repo',` +
        `runPrePushImpl:options=>runPrePush({...options,captureCandidateImpl:capture})` +
        `}).catch(()=>{process.exitCode=1});`;
      const launcher = '#!/bin/sh\nset -e\nunset NODE_OPTIONS NODE_PATH\n' +
        `exec ${posixQuote(options.nodePath || process.execPath)} -e ${posixQuote(inline)} ` +
        `${posixQuote(hook.descriptorPath)} "$@"\n`;
      fs.writeFileSync(path.join(hook.hooksPath, 'pre-push'), launcher, { mode: 0o700 });
      fs.chmodSync(path.join(hook.hooksPath, 'pre-push'), 0o700);
      witnessState.hook = hook;
      return hook;
    };
    const mergeCommit = fixture.git(['commit-tree', evidence.tree, '-p', fixture.sourceCommit,
      '-m', 'fixture v2 closeout squash']);
    const mergeState = { merged: false, mergeCalls: 0 };
    const pull = {
      state: 'open', draft: false, user: { login: 'fixture-author' },
      head: { sha: pin.head, ref: pin.branch, repo: { full_name: pin.repo } },
      base: { ref: pin.base, sha: pin.baseOid, repo: { full_name: pin.repo } },
      merged: false,
      merge_commit_sha: null
    };
    const protection = {
      required_pull_request_reviews: {
        required_approving_review_count: 0,
        require_code_owner_reviews: false,
        require_last_push_approval: false
      },
      required_status_checks: null
    };
    const remote = async request => {
      const { endpoint, method = 'GET' } = request || {};
      if (endpoint === 'repos/owner/repo/git/ref/heads/master' && method === 'GET') {
        return { object: { sha: mergeState.merged ? mergeCommit : fixture.sourceCommit } };
      }
      if (endpoint === 'repos/owner/repo/branches/master/protection' && method === 'GET') return protection;
      if (endpoint === 'repos/owner/repo/rules/branches/master?per_page=100&page=1' && method === 'GET') return [];
      if (endpoint === 'repos/owner/repo/pulls/42' && method === 'GET') {
        return mergeState.merged ? { ...pull, merged: true, merge_commit_sha: mergeCommit } : pull;
      }
      if (endpoint === 'repos/owner/repo/pulls/42/reviews?per_page=100&page=1' && method === 'GET') return [];
      if (endpoint === `repos/owner/repo/commits/${pin.head}/check-runs?per_page=100&page=1` && method === 'GET') {
        return { check_runs: [] };
      }
      if (endpoint === `repos/owner/repo/commits/${pin.head}/statuses?per_page=100&page=1` && method === 'GET') return [];
      if (endpoint === 'user' && method === 'GET') return { login: 'fixture-operator' };
      if (endpoint === 'repos/owner/repo' && method === 'GET') {
        return { owner: { login: 'fixture-operator' }, permissions: { admin: true } };
      }
      if (endpoint === 'repos/owner/repo/pulls/42/merge' && method === 'PUT') {
        mergeState.merged = true;
        mergeState.mergeCalls++;
        return { merged: true, sha: mergeCommit };
      }
      if (endpoint === `repos/owner/repo/git/commits/${mergeCommit}` && method === 'GET') {
        return { sha: mergeCommit, tree: { sha: evidence.tree }, parents: [{ sha: fixture.sourceCommit }] };
      }
      throw new Error('Local source fixture request refused.');
    };
    const source = createSourceDelivery({
      cwd: fixture.repoDir,
      env: hookEnv,
      remote,
      commandImpl,
      captureCandidateImpl,
      execFileSyncImpl: localGitExec,
      onOperationBinding: () => {},
      preparePrivateHookImpl: wrapPrivateHook,
      verifyHookWitnessImpl: options => {
        witnessState.witness = readPrivate(options.witnessPath);
        return verifyHookWitness(options);
      }
    });
    require('./helpers/native-push-receipt').seedPushReceipt(fixture.repoDir, captureCandidateImpl());
    const pushReceiptBytes = fs.readFileSync(fixture.rootReceiptPath);
    process.stderr.write('[native-closeout] starting local-bare witnessed source push\n');
    isolation.phase('transport-review');
    const pushed = await source.push({ pin, adminEvidence: evidence.evidenceId });
    process.stderr.write('[native-closeout] local-bare witnessed source push passed\n');
    expect(pushed).toMatchObject({ ok: true, pushed: true, upToDate: false, mutated: true });
    expect(witnessState.witness).toMatchObject({
      version: 3,
      acceptanceClass: ACCEPTANCE_CLASS,
      evidenceId: evidence.evidenceId,
      head: evidence.head,
      tree: evidence.tree,
      baseOid: evidence.comparisonBase
    });
    expect(runGit(bareDir, ['rev-parse', 'refs/heads/fixture-closeout']).trim()).toBe(evidence.head);
    expect(fs.existsSync(witnessState.hook.hooksPath)).toBe(false);
    const operation = createSourceJournal({ cwd: fixture.repoDir, commonDir: fixture.commonDir }).read(pushed.operationId);
    expect(operation).toMatchObject({ kind: 'push', outcome: 'verified', acceptanceIdentity: {
      policy: ACCEPTANCE_CLASS, receiptId: evidence.evidenceId, runId: evidence.validationRunId
    } });
    expect(fs.readFileSync(fixture.rootReceiptPath)).toEqual(pushReceiptBytes);

    function localReview(head) {
      const reviewDirectory = path.join(fixture.rootDir, 'local-review');
      fs.mkdirSync(reviewDirectory, { recursive: true, mode: 0o700 });
      const artifact = {
        version: 1,
        policy: 'local-independent-v1',
        status: 'terminal',
        disposition: 'approve',
        report: 'This review is bound to the exact project closeout evidence and source head.',
        repo: pin.repo,
        head,
        tree: evidence.tree,
        baseOid: evidence.comparisonBase,
        fingerprint: evidence.fingerprint,
        runId: evidence.validationRunId,
        reviewerIdentity: 'fixture-independent-reviewer',
        reviewerSession: 'fixture-independent-session',
        operatorIdentity: 'fixture-operator',
        operatorSession: 'fixture-operator-session',
        authorIdentity: 'fixture-author',
        authorSession: 'fixture-author-session'
      };
      const bytes = Buffer.from(JSON.stringify(artifact));
      const artifactPath = path.join(reviewDirectory, `${head}.json`);
      fs.writeFileSync(artifactPath, bytes, { flag: 'wx', mode: 0o600 });
      return {
        artifact,
        review: {
          artifactPath,
          artifactSha256: sha256(bytes),
          reviewerIdentity: artifact.reviewerIdentity,
          reviewerSession: artifact.reviewerSession,
          operatorSession: artifact.operatorSession,
          authorSession: artifact.authorSession
        }
      };
    }
    const operatorAcknowledgment = {
      repo: pin.repo,
      head: pin.head,
      tree: pin.tree,
      base: pin.base,
      baseOid: pin.baseOid,
      owner: 'fixture-operator',
      acknowledged: true,
      requiredChecks: [],
      session: 'fixture-operator-session',
      authorSession: 'fixture-author-session'
    };
    const reusedHead = fixture.git(['commit-tree', evidence.tree, '-p', fixture.sourceCommit,
      '-m', 'same tree with different head']);
    const oldReview = localReview(reusedHead);
    const missingReview = await source.merge({ pin, number: 42, adminEvidence: evidence.evidenceId,
      operatorAcknowledgment, reviewPolicy: 'local-independent-v1' });
    expect(missingReview).toMatchObject({ ok: false, error: { category: 'review' } });
    expect(mergeState.mergeCalls).toBe(0);
    process.stderr.write('[native-closeout] checking exact-head review refusal\n');
    const refusedMerge = await source.merge({ pin, number: 42, adminEvidence: evidence.evidenceId,
      operatorAcknowledgment, reviewPolicy: 'local-independent-v1', localReview: oldReview.review });
    expect(refusedMerge).toMatchObject({ ok: false, error: { category: 'review' } });
    expect(mergeState.mergeCalls).toBe(0);

    const reviewDirectory = path.join(fixture.rootDir, 'review-package');
    const terminalMessageFile = path.join(fixture.rootDir, 'terminal-review.json');
    fs.mkdirSync(reviewDirectory, { mode: 0o700 });
    const identities = {
      reviewerIdentity: 'fixture-independent-reviewer',
      reviewerSession: 'fixture-independent-session',
      operatorIdentity: 'fixture-operator',
      operatorSession: 'fixture-operator-session',
      authorIdentity: 'fixture-author',
      authorSession: 'fixture-author-session'
    };
    const reviewText = JSON.stringify({
      verdict: 'approve',
      head: pin.head,
      tree: pin.tree,
      baseOid: pin.baseOid,
      fingerprint: evidence.fingerprint,
      runId: evidence.validationRunId,
      findings: [],
      report: 'Reviewed the exact v2 closeout evidence, generated index, and source impact.'
    });
    fs.writeFileSync(terminalMessageFile, JSON.stringify({
      version: 1,
      kind: 'terminal-review-message',
      sessionId: identities.reviewerSession,
      messageId: 'fixture-closeout-review-message',
      role: 'assistant',
      state: 'completed',
      text: reviewText
    }), { flag: 'wx', mode: 0o600 });
    const packaged = packageReview({
      workspace: reviewDirectory,
      terminalMessageFile,
      pin,
      accepted: { fingerprint: evidence.fingerprint, runId: evidence.validationRunId },
      identities
    });
    const exactReview = {
      review: {
        artifactPath: packaged.artifactPath,
        artifactSha256: packaged.artifactSha256,
        reviewerIdentity: identities.reviewerIdentity,
        reviewerSession: identities.reviewerSession,
        operatorSession: identities.operatorSession,
        authorSession: identities.authorSession
      }
    };
    process.stderr.write('[native-closeout] starting exact-evidence review merge fixture\n');
    const merged = await source.merge({ pin, number: 42, adminEvidence: evidence.evidenceId,
      operatorAcknowledgment, reviewPolicy: 'local-independent-v1', localReview: exactReview.review });
    process.stderr.write('[native-closeout] exact-evidence review merge passed\n');
    expect(merged).toMatchObject({ ok: true, merged: true, mergedCommit: mergeCommit,
      reviewPolicy: 'local-independent-v1' });
    expect(mergeState.mergeCalls).toBe(1);
    const mergeOperation = createSourceJournal({ cwd: fixture.repoDir, commonDir: fixture.commonDir }).read(merged.operationId);
    expect(mergeOperation).toMatchObject({ kind: 'merge', outcome: 'verified',
      acceptanceIdentity: { policy: ACCEPTANCE_CLASS, receiptId: evidence.evidenceId },
      reviewIdentity: { policy: 'local-independent-v1', artifactDigest: exactReview.review.artifactSha256 } });

    const unsafeScratch = path.join(fixture.rootDir, 'group-writable-scratch');
    fs.mkdirSync(unsafeScratch, { mode: 0o700 });
    fs.chmodSync(unsafeScratch, 0o772);
    const capture = captureCandidateImpl({ cwd: fixture.repoDir });
    expect(() => require('../scripts/local-ci/candidate-snapshot').validateScratchParent(unsafeScratch, {
      cwd: fixture.repoDir, candidate: capture, requiredBytes: 0
    })).toThrow(/writable/);
    expect(fs.statSync(unsafeScratch).mode & 0o777).toBe(0o772);
  }));
});
