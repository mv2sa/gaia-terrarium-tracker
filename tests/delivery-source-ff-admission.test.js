'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { createSourceDelivery } = require('../scripts/delivery/source-operations');
const { createSourceJournal } = require('../scripts/delivery/source-journal');

const identity = {
  PATH: '/usr/bin:/bin',
  LC_ALL: 'C',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_ATTR_NOSYSTEM: '1',
  GIT_AUTHOR_NAME: 'Marcos Santanna',
  GIT_AUTHOR_EMAIL: '2573094+mv2sa@users.noreply.github.com',
  GIT_COMMITTER_NAME: 'Marcos Santanna',
  GIT_COMMITTER_EMAIL: '2573094+mv2sa@users.noreply.github.com',
};
const fingerprint = 'f'.repeat(64);

describe('ordinary push early destination admission', () => {
  let root, worktreeDir, bareRemoteDir, commonDir, realBase, realTree, realHead;
  const git = (args, cwd = worktreeDir) => execFileSync('/usr/bin/git', args, {
    cwd,
    env: identity,
    encoding: 'utf8',
    stdio: ['pipe', 'pipe', 'pipe']
  }).trim();

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'source-push-admission-'));
    worktreeDir = path.join(root, 'repo');
    bareRemoteDir = path.join(root, 'remote.git');
    commonDir = path.join(root, 'journal');
    fs.mkdirSync(worktreeDir, { mode: 0o700 });
    fs.mkdirSync(bareRemoteDir, { mode: 0o700 });
    fs.mkdirSync(commonDir, { mode: 0o700 });
    fs.chmodSync(root, 0o700);

    execFileSync('/usr/bin/git', ['init', '--bare', '-q'], { cwd: bareRemoteDir, env: identity });
    git(['init', '-q']);
    git(['remote', 'add', 'origin', 'https://github.com/owner/repo.git']);
    fs.writeFileSync(path.join(worktreeDir, 'README.md'), '# Initial\n');
    git(['add', 'README.md']);
    realBase = git(['commit-tree', git(['write-tree']), '-m', 'Initial master']);
    git(['update-ref', 'refs/heads/master', realBase]);
    git(['symbolic-ref', 'HEAD', 'refs/heads/master']);
    git(['push', '-q', bareRemoteDir, 'refs/heads/master:refs/heads/master']);

    git(['checkout', '-q', '-b', 'topic']);
    fs.writeFileSync(path.join(worktreeDir, 'feature.txt'), 'feature content\n');
    git(['add', 'feature.txt']);
    realTree = git(['write-tree']);
    realHead = git(['commit-tree', realTree, '-p', realBase, '-m', 'Feature commit']);
    git(['update-ref', 'refs/heads/topic', realHead]);
  });

  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  function makePin() {
    return { repo: 'owner/repo', head: realHead, tree: realTree, branch: 'topic', base: 'master', baseOid: realBase };
  }

  function makeRemoteOnlyCommit({ name = 'peer', promisorDir } = {}) {
    const peerDir = path.join(root, name);
    fs.mkdirSync(peerDir, { mode: 0o700 });
    execFileSync('/usr/bin/git', ['init', '-q', '--initial-branch=peer'], { cwd: peerDir, env: identity });
    git(['remote', 'add', 'origin', bareRemoteDir], peerDir);
    git(['fetch', '-q', 'origin', 'refs/heads/master:refs/remotes/origin/master'], peerDir);
    git(['checkout', '-q', '-b', 'master', '--track', 'origin/master'], peerDir);
    fs.writeFileSync(path.join(peerDir, 'remote-only.txt'), 'not present in the source checkout\n');
    git(['add', 'remote-only.txt'], peerDir);
    git(['commit', '-q', '-m', 'Remote-only commit'], peerDir);
    const oid = git(['rev-parse', 'HEAD'], peerDir);
    git(['push', '-q', 'origin', `${oid}:refs/heads/topic`], peerDir);
    if (promisorDir) git(['push', '-q', promisorDir, `${oid}:refs/heads/topic`], peerDir);
    return { peerDir, oid };
  }

  function makeUploadPackSentinel(name) {
    const logPath = path.join(root, `${name}.log`);
    const scriptPath = path.join(root, `${name}-upload-pack`);
    const shellQuote = value => `'${String(value).replace(/'/g, "'\\''")}'`;
    const script = `#!/bin/sh\nprintf '%s\\n' "$*" >> ${shellQuote(logPath)}\nexec /usr/bin/git-upload-pack "$@"\n`;
    fs.writeFileSync(scriptPath, script, { mode: 0o700 });
    fs.chmodSync(scriptPath, 0o700);
    return { logPath, scriptPath };
  }

  function configurePromisor(repositoryDir, promisorDir, uploadPackPath) {
    git(['config', 'extensions.partialClone', 'promisor'], repositoryDir);
    git(['config', 'remote.promisor.url', promisorDir], repositoryDir);
    git(['config', 'remote.promisor.promisor', 'true'], repositoryDir);
    git(['config', 'remote.promisor.partialclonefilter', 'blob:none'], repositoryDir);
    git(['config', 'remote.promisor.uploadpack', uploadPackPath], repositoryDir);
  }

  function createHarness({ commandGitImpl, execFileSyncImpl, verifyInstalledRepositoryHookImpl, preparePrivateHookImpl } = {}) {
    const candidate = {
      fingerprint,
      candidateTree: realTree,
      sourceDigest: 'source',
      policyDigest: 'policy',
      dependencyDigest: 'dependencies',
      toolchainDigest: 'toolchain',
      environmentDigest: 'environment',
      comparisonBase: realBase
    };
    const receipt = { runId: 'run-admission', comparisonBase: realBase };
    const captureCandidateImpl = jest.fn(() => candidate);
    const remote = jest.fn(async ({ endpoint }) => {
      if (endpoint === 'repos/owner/repo/git/ref/heads/master') return { object: { sha: realBase } };
      throw new Error('Unexpected remote read.');
    });
    const gitCalls = [];
    const localGitCalls = [];
    const localGitEnvironments = [];
    const actualNetworkGit = args => execFileSync('/usr/bin/git', args.map(arg => arg === 'origin' ? bareRemoteDir : arg), {
      cwd: worktreeDir,
      env: identity,
      encoding: 'utf8',
      stdio: ['pipe', 'pipe', 'pipe']
    }).trim();
    const commandImpl = {
      git: async args => {
        gitCalls.push([...args]);
        return commandGitImpl ? commandGitImpl(args, actualNetworkGit) : actualNetworkGit(args);
      },
      gh: async () => '{}'
    };
    const journalFactory = jest.fn(options => createSourceJournal({ ...options, commonDir }));
    const onOperationBinding = jest.fn(async () => {});
    const verifyHook = verifyInstalledRepositoryHookImpl || jest.fn();
    const prepareHook = preparePrivateHookImpl || jest.fn();
    const runLocalGit = (binary, args, options) => {
      localGitCalls.push([...args]);
      localGitEnvironments.push(options.env);
      const boundedOptions = { ...options, env: { ...options.env, ...identity } };
      return execFileSyncImpl ? execFileSyncImpl(binary, args, boundedOptions) : execFileSync(binary, args, boundedOptions);
    };
    const api = createSourceDelivery({
      cwd: worktreeDir,
      remote,
      commandImpl,
      env: identity,
      execFileSyncImpl: runLocalGit,
      createSourceJournalImpl: journalFactory,
      captureCandidateImpl,
      receiptStoreImpl: () => ({ read: () => receipt }),
      reusableReceiptImpl: () => true,
      bootIdImpl: () => 'boot',
      onOperationBinding,
      verifyInstalledRepositoryHookImpl: verifyHook,
      preparePrivateHookImpl: prepareHook
    });
    return { api, captureCandidateImpl, remote, gitCalls, localGitCalls, journalFactory,
      localGitEnvironments, onOperationBinding, verifyHook, prepareHook };
  }

  function expectNoEarlySideEffects(harness, expectedCategory) {
    expect(harness.apiResult).toMatchObject({ ok: false, error: { category: expectedCategory } });
    expect(harness.captureCandidateImpl).not.toHaveBeenCalled();
    expect(harness.journalFactory).not.toHaveBeenCalled();
    expect(harness.onOperationBinding).not.toHaveBeenCalled();
    expect(harness.verifyHook).not.toHaveBeenCalled();
    expect(harness.prepareHook).not.toHaveBeenCalled();
    expect(harness.gitCalls.some(args => args[0] === 'fetch' || args[0] === 'push'
      || args[0] === '-c' && args[2] === 'push')).toBe(false);
    expect(harness.localGitCalls.some(args => args[0] === 'fetch' || args[0] === 'push')).toBe(false);
  }

  function expectAncestryCommandsCannotLazyFetch(harness) {
    const values = harness.localGitCalls.flatMap((args, index) => ['cat-file', 'merge-base'].includes(args[0])
      ? [harness.localGitEnvironments[index]?.GIT_NO_LAZY_FETCH]
      : []);
    expect(values.length).toBeGreaterThan(0);
    expect(values.every(value => value === '1')).toBe(true);
  }

  test('a locally available divergent destination refuses before capture, journal, hooks, or push', async () => {
    const divergent = git(['commit-tree', realTree, '-p', realBase, '-m', 'Remote sibling']);
    git(['push', '-q', bareRemoteDir, `${divergent}:refs/heads/topic`]);
    const beforeJournal = fs.readdirSync(commonDir);
    const harness = createHarness();

    // A fake successor ID ensures refusal happens before any predecessor lookup or journal write.
    harness.apiResult = await harness.api.push({ pin: makePin(), afterOperationId: 'e'.repeat(32) });

    expectNoEarlySideEffects(harness, 'head');
    expect(harness.localGitCalls.some(args => args[0] === 'cat-file' && args[1] === '-t')).toBe(true);
    expect(harness.localGitCalls.some(args => args[0] === 'merge-base' && args[1] === '--is-ancestor')).toBe(true);
    expectAncestryCommandsCannotLazyFetch(harness);
    expect(git(['rev-parse', '--verify', 'refs/heads/topic'], bareRemoteDir)).toBe(divergent);
    expect(fs.readdirSync(commonDir)).toEqual(beforeJournal);
  });

  test('a fast-forward destination passes the early ancestry gate', async () => {
    git(['push', '-q', bareRemoteDir, `${realBase}:refs/heads/topic`]);
    const verifyHook = jest.fn(() => { throw Object.assign(new Error('Stop after admission.'), { sourceCategory: 'local-state' }); });
    const harness = createHarness({ verifyInstalledRepositoryHookImpl: verifyHook });

    const result = await harness.api.push({ pin: makePin() });

    expect(result).toMatchObject({ ok: false, error: { category: 'local-state' } });
    expect(harness.localGitCalls.some(args => args[0] === 'cat-file' && args[1] === '-t')).toBe(true);
    expect(harness.localGitCalls.some(args => args[0] === 'merge-base' && args[1] === '--is-ancestor')).toBe(true);
    expect(harness.captureCandidateImpl).toHaveBeenCalledTimes(1);
    expect(verifyHook).toHaveBeenCalledTimes(1);
    expect(harness.journalFactory).not.toHaveBeenCalled();
    expect(git(['rev-parse', '--verify', 'refs/heads/topic'], bareRemoteDir)).toBe(realBase);
  });

  test('a remote-only destination commit is refused before capture and journal allocation', async () => {
    const { oid: remoteOnly } = makeRemoteOnlyCommit();
    expect(() => git(['cat-file', '-t', remoteOnly])).toThrow();
    const harness = createHarness();

    harness.apiResult = await harness.api.push({ pin: makePin() });

    expectNoEarlySideEffects(harness, 'head');
    expect(harness.localGitCalls.some(args => args[0] === 'cat-file' && args[1] === '-t')).toBe(true);
    expect(harness.localGitCalls.some(args => args[0] === 'merge-base')).toBe(false);
    expectAncestryCommandsCannotLazyFetch(harness);
    expect(git(['rev-parse', '--verify', 'refs/heads/topic'], bareRemoteDir)).toBe(remoteOnly);
  });

  test('production ancestry lookup refuses a promisor object without attempting lazy fetch', async () => {
    const promisorDir = path.join(root, 'promisor.git');
    fs.mkdirSync(promisorDir, { mode: 0o700 });
    execFileSync('/usr/bin/git', ['init', '--bare', '-q'], { cwd: promisorDir, env: identity });
    const { oid: remoteOnly } = makeRemoteOnlyCommit({ name: 'promisor-peer', promisorDir });

    const controlDir = path.join(root, 'control');
    execFileSync('/usr/bin/git', ['clone', '-q', '--no-hardlinks', worktreeDir, controlDir], { env: identity });
    git(['remote', 'set-url', 'origin', 'https://github.com/owner/repo.git'], controlDir);
    const control = makeUploadPackSentinel('control-upload-pack');
    configurePromisor(controlDir, promisorDir, control.scriptPath);
    expect(git(['cat-file', '-t', remoteOnly], controlDir)).toBe('commit');
    expect(fs.readFileSync(control.logPath, 'utf8').trim()).not.toBe('');

    const production = makeUploadPackSentinel('production-upload-pack');
    configurePromisor(worktreeDir, promisorDir, production.scriptPath);
    expect(git(['remote', 'get-url', 'origin'])).toBe('https://github.com/owner/repo.git');
    expect(() => execFileSync('/usr/bin/git', ['cat-file', '-t', remoteOnly], {
      cwd: worktreeDir,
      env: { ...identity, GIT_NO_LAZY_FETCH: '1' },
      encoding: 'utf8',
      stdio: ['pipe', 'pipe', 'pipe']
    })).toThrow();
    expect(fs.existsSync(production.logPath)).toBe(false);

    const harness = createHarness();
    harness.apiResult = await harness.api.push({ pin: makePin() });

    expectNoEarlySideEffects(harness, 'head');
    expect(harness.localGitCalls.some(args => args[0] === 'cat-file' && args[1] === '-t')).toBe(true);
    expect(harness.localGitCalls.some(args => args[0] === 'merge-base')).toBe(false);
    expectAncestryCommandsCannotLazyFetch(harness);
    expect(fs.existsSync(production.logPath)).toBe(false);
    expect(git(['rev-parse', '--verify', 'refs/heads/topic'], bareRemoteDir)).toBe(remoteOnly);
  });

  test('an ancestry command failure refuses without treating the destination as absent', async () => {
    git(['push', '-q', bareRemoteDir, `${realBase}:refs/heads/topic`]);
    const harness = createHarness({
      execFileSyncImpl: (binary, args, options) => {
        if (args[0] === 'merge-base') throw Object.assign(new Error('Injected local command failure.'), { status: 128 });
        return execFileSync(binary, args, options);
      }
    });

    harness.apiResult = await harness.api.push({ pin: makePin() });

    expectNoEarlySideEffects(harness, 'local-state');
    expect(harness.localGitCalls.some(args => args[0] === 'merge-base')).toBe(true);
    expectAncestryCommandsCannotLazyFetch(harness);
    expect(git(['rev-parse', '--verify', 'refs/heads/topic'], bareRemoteDir)).toBe(realBase);
  });

  test('a destination advance after admission is caught by the later fresh comparison', async () => {
    git(['push', '-q', bareRemoteDir, `${realBase}:refs/heads/topic`]);
    let remoteReads = 0;
    const harness = createHarness({
      commandGitImpl: (args, actualNetworkGit) => {
        const output = actualNetworkGit(args);
        if (args[0] === 'ls-remote' && ++remoteReads === 1) {
          git(['push', '-q', bareRemoteDir, `${realHead}:refs/heads/topic`]);
        }
        return output;
      }
    });

    const result = await harness.api.push({ pin: makePin() });

    expect(result).toMatchObject({ ok: false, error: { category: 'concurrent' } });
    expect(harness.captureCandidateImpl).toHaveBeenCalledTimes(1);
    expect(harness.journalFactory).toHaveBeenCalledTimes(1);
    expect(harness.verifyHook).toHaveBeenCalledTimes(1);
    expect(harness.prepareHook).not.toHaveBeenCalled();
    expect(harness.gitCalls.filter(args => args[0] === 'ls-remote')).toHaveLength(2);
    expect(harness.gitCalls.some(args => args[0] === 'push' || args[0] === '-c' && args[2] === 'push')).toBe(false);
    expect(git(['rev-parse', '--verify', 'refs/heads/topic'], bareRemoteDir)).toBe(realHead);
  });

  test('a non-exact ls-remote record is not interpreted as an absent destination', async () => {
    const harness = createHarness({
      commandGitImpl: (args, actualNetworkGit) => args[0] === 'ls-remote'
        ? `${realBase}\trefs/heads/topic-extra`
        : actualNetworkGit(args)
    });

    harness.apiResult = await harness.api.push({ pin: makePin() });

    expectNoEarlySideEffects(harness, 'remote');
    expect(harness.localGitCalls.some(args => args[0] === 'cat-file')).toBe(false);
    expect(() => git(['show-ref', '--verify', 'refs/heads/topic'], bareRemoteDir)).toThrow();
  });
});
