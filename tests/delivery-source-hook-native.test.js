'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');
const { createSourceDelivery } = require('../scripts/delivery/source-operations');
const { preparePrivateHook } = require('../scripts/delivery/source-hook');
const { runDeliveryHookEntry } = require('../scripts/delivery/delivery-hook-entry');
const { createSourceJournal } = require('../scripts/delivery/source-journal');
const { receiptStore, reusableReceipt, bootId } = require('../scripts/local-ci/gate-receipt');
const { ALL_STAGE_COMMANDS, commandIdentity } = require('../scripts/local-ci/command-manifest');
const { boundedCommand } = require('../scripts/delivery/source-command');

const identity = {
  ...process.env,
  GIT_AUTHOR_NAME: 'Marcos Santanna',
  GIT_COMMITTER_NAME: 'Marcos Santanna',
  GIT_AUTHOR_EMAIL: '2573094+mv2sa@users.noreply.github.com',
  GIT_COMMITTER_EMAIL: '2573094+mv2sa@users.noreply.github.com',
  LC_ALL: 'C'
};

const head = 'a'.repeat(40), tree = 'b'.repeat(40), base = 'c'.repeat(40);
const fp = 'f'.repeat(64);
const pin = { repo: 'owner/repo', head, tree, branch: 'topic', base: 'master', baseOid: base };

function createTestHookEntryRunner(worktreeDir, injectedGate, injectedError, expectedBarePath) {
  const runnerScriptPath = path.join(worktreeDir, `test-hook-runner-${Date.now()}-${Math.random().toString(36).slice(2)}.js`);
  const fixturePath = path.join(worktreeDir, `test-gate-fixture-${Date.now()}-${Math.random().toString(36).slice(2)}.json`);
  fs.writeFileSync(fixturePath, JSON.stringify({ gate: injectedGate, error: injectedError,
    hasError: injectedError !== null, expectedBarePath }), { mode: 0o600 });

  const hookEntryModule = path.resolve(__dirname, '../scripts/delivery/delivery-hook-entry.js');
  const gateReceiptModule = path.resolve(__dirname, '../scripts/local-ci/gate-receipt.js');

  const code = `'use strict';
const fs = require('fs');
const { runDeliveryHookEntry } = require(${JSON.stringify(hookEntryModule)});
const { receiptStore, reusableReceipt } = require(${JSON.stringify(gateReceiptModule)});

async function main() {
  let descriptorPath;
  const args = process.argv.slice(2);
  const remainingArgv = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i].startsWith('--descriptor=')) {
      descriptorPath = args[i].slice('--descriptor='.length);
    } else if (args[i] === '--descriptor' && args[i + 1]) {
      descriptorPath = args[++i];
    } else {
      remainingArgv.push(args[i]);
    }
  }
  if (!descriptorPath && process.env.DELIVERY_HOOK_DESCRIPTOR) {
    descriptorPath = process.env.DELIVERY_HOOK_DESCRIPTOR;
  }
  let input = '';
  try {
    input = fs.readFileSync(0, 'utf8');
  } catch (_) {}

  const fixture = JSON.parse(fs.readFileSync(${JSON.stringify(fixturePath)}, 'utf8'));

  if (fixture.expectedBarePath) {
    if (remainingArgv.length !== 2 || remainingArgv[0] !== fixture.expectedBarePath || remainingArgv[1] !== fixture.expectedBarePath) {
      console.error('Raw Git pre-push argv mismatch:', remainingArgv);
      process.exit(1);
    }
  }

  const runPrePushImpl = async () => {
    if (fixture.hasError) throw fixture.error;
    return { ok: true, tree: fixture.gate.candidateTree, gate: fixture.gate };
  };

  await runDeliveryHookEntry({
    cwd: process.cwd(),
    descriptorPath,
    input,
    argv: fixture.expectedBarePath ? ['origin', fixture.expectedBarePath] : remainingArgv,
    runPrePushImpl,
    receiptStoreImpl: receiptStore,
    reusableReceiptImpl: reusableReceipt,
    ...(fixture.expectedBarePath ? {
      repositoryImpl: url => {
        if (url !== fixture.expectedBarePath) throw new Error(\`Repository URL mismatch: \${url} !== \${fixture.expectedBarePath}\`);
        return 'owner/repo';
      }
    } : {})
  });
}

main().then(() => process.exit(0)).catch(err => {
  console.error('Test runner hook failure:', err.message);
  process.exit(1);
});
`;
  fs.writeFileSync(runnerScriptPath, code, { mode: 0o700 });
  return runnerScriptPath;
}

function makePreparePrivateHook(runnerScriptPath, onSetup = () => {}) {
  return function preparePrivateHookImpl(opts) {
    const setup = preparePrivateHook(opts);
    const nodeBin = opts.fsImpl?.realpathSync(process.execPath) || process.execPath;
    const launcherScript = [
      '#!/bin/sh',
      'set -e',
      'unset NODE_OPTIONS NODE_PATH',
      `exec '${nodeBin}' '${runnerScriptPath}' --descriptor '${setup.descriptorPath}' "$@"\n`
    ].join('\n');
    fs.writeFileSync(path.join(setup.hooksPath, 'pre-push'), launcherScript, { mode: 0o700 });
    onSetup(setup);
    return setup;
  };
}

describe('real Git push execution against bare remote with verified hook', () => {
  let worktreeDir, bareRemoteDir, originUrl, realHead, realTree, realBase;
  const git = (args, cwd = worktreeDir) => execFileSync('/usr/bin/git', args, {
    cwd,
    env: identity,
    encoding: 'utf8',
    stdio: ['pipe', 'pipe', 'pipe']
  }).trim();

  beforeEach(() => {
    worktreeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'source-git-worktree-'));
    bareRemoteDir = fs.mkdtempSync(path.join(os.tmpdir(), 'source-git-remote-'));
    originUrl = bareRemoteDir;

    execFileSync('/usr/bin/git', ['init', '--bare', '-q'], { cwd: bareRemoteDir, env: identity });
    fs.chmodSync(bareRemoteDir, 0o700);

    git(['init', '-q']);
    git(['remote', 'add', 'origin', 'https://github.com/owner/repo.git']);
    git(['config', 'user.name', 'Marcos Santanna']);
    git(['config', 'user.email', '2573094+mv2sa@users.noreply.github.com']);
    git(['config', 'core.hooksPath', '.husky/_']);
    fs.chmodSync(worktreeDir, 0o700);
    fs.chmodSync(path.join(worktreeDir, '.git'), 0o700);

    fs.writeFileSync(path.join(worktreeDir, 'README.md'), '# Initial\n');
    git(['add', 'README.md']);
    realBase = git(['commit-tree', git(['write-tree']), '-m', 'Initial master']);
    git(['update-ref', 'refs/heads/master', realBase]);
    git(['symbolic-ref', 'HEAD', 'refs/heads/master']);

    execFileSync('/usr/bin/git', ['push', '-q', bareRemoteDir, 'refs/heads/master:refs/heads/master'], { cwd: worktreeDir, env: identity });

    git(['checkout', '-q', '-b', 'topic']);
    fs.writeFileSync(path.join(worktreeDir, 'feature.txt'), 'feature content\n');
    git(['add', 'feature.txt']);
    realTree = git(['write-tree']);
    realHead = git(['commit-tree', realTree, '-p', realBase, '-m', 'Feature commit']);
    git(['update-ref', 'refs/heads/topic', realHead]);

    fs.mkdirSync(path.join(worktreeDir, '.husky/_'), { recursive: true, mode: 0o700 });
    fs.chmodSync(path.join(worktreeDir, '.husky'), 0o700);
    fs.chmodSync(path.join(worktreeDir, '.husky/_'), 0o700);
    fs.writeFileSync(path.join(worktreeDir, '.husky/_/h'), fs.readFileSync(path.join(path.dirname(require.resolve('husky')), 'husky')), { mode: 0o755 });
    fs.chmodSync(path.join(worktreeDir, '.husky/_/h'), 0o755);
    fs.writeFileSync(path.join(worktreeDir, '.husky/_/pre-push'), '#!/usr/bin/env sh\n. "$(dirname "$0")/h"\n', { mode: 0o755 });
    fs.chmodSync(path.join(worktreeDir, '.husky/_/pre-push'), 0o755);
    fs.writeFileSync(path.join(worktreeDir, '.husky/pre-push'), '#!/bin/sh\nset -e\nnode scripts/local-ci/pre-push.js "$@"\n', { mode: 0o755 });
    fs.chmodSync(path.join(worktreeDir, '.husky/pre-push'), 0o755);
    fs.writeFileSync(path.join(worktreeDir, '.husky/_/pre-commit'), '#!/usr/bin/env sh\n. "$(dirname "$0")/h"\n', { mode: 0o700 });
    fs.writeFileSync(path.join(worktreeDir, '.husky/pre-commit'), '#!/bin/sh\nnode scripts/local-ci/commit-checks.js\n', { mode: 0o600 });
    fs.mkdirSync(path.join(worktreeDir, 'scripts/local-ci'), { recursive: true, mode: 0o700 });
    fs.chmodSync(path.join(worktreeDir, 'scripts'), 0o700);
    fs.chmodSync(path.join(worktreeDir, 'scripts/local-ci'), 0o700);
    fs.writeFileSync(path.join(worktreeDir, 'scripts/local-ci/pre-push.js'), 'module.exports = { runPrePush: async () => ({ ok: true, tree: "' + realTree + '" }) };\n', { mode: 0o644 });
    fs.chmodSync(path.join(worktreeDir, 'scripts/local-ci/pre-push.js'), 0o644);
    fs.writeFileSync(path.join(worktreeDir, 'scripts/local-ci/commit-checks.js'), 'module.exports = {};\n', { mode: 0o600 });
    fs.mkdirSync(path.join(worktreeDir, 'scripts/delivery'), { mode: 0o700 });
    fs.writeFileSync(path.join(worktreeDir, 'scripts/delivery/delivery-hook-entry.js'), 'module.exports = {};\n', { mode: 0o600 });
  });

  afterEach(() => {
    fs.rmSync(worktreeDir, { recursive: true, force: true });
    fs.rmSync(bareRemoteDir, { recursive: true, force: true });
  });

  // These exercise isolated real Git hooks/bare remotes, so use the established 15s
  // process-integration allowance rather than the 5s unit default or the native-engine class.
  test('ordinary Git push reaches the installed rejecting checker and cannot update the remote', () => {
    fs.writeFileSync(path.join(worktreeDir, 'scripts/local-ci/pre-push.js'),
      'process.stderr.write("CHECKER_REJECTED\\n"); process.exit(1);\n', { mode: 0o600 });
    const env = { ...identity, HUSKY: '1', HOME: path.join(worktreeDir, 'private-home'),
      XDG_CONFIG_HOME: path.join(worktreeDir, 'private-config'), NODE_OPTIONS: '', NODE_PATH: '' };
    const result = spawnSync('/usr/bin/git', ['push', bareRemoteDir, 'refs/heads/topic:refs/heads/topic'], {
      cwd: worktreeDir, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 10000
    });
    expect(result.error).toBeUndefined();
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('CHECKER_REJECTED');
    const remote = spawnSync('/usr/bin/git', ['show-ref', '--verify', 'refs/heads/topic'], {
      cwd: bareRemoteDir, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe']
    });
    expect(remote.status).not.toBe(0);
  }, 15000);

  test('real Git push executes pinned launcher, writes witness and updates bare remote', async () => {
    const realPin = {
      repo: 'owner/repo',
      head: realHead,
      tree: realTree,
      branch: 'topic',
      base: 'master',
      baseOid: realBase
    };

    const commonDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hook-journal-'));
    fs.chmodSync(commonDir, 0o700);

    const candidate = {
      fingerprint: fp,
      candidateTree: realTree,
      sourceDigest: 'source',
      policyDigest: 'policy',
      dependencyDigest: 'deps',
      toolchainDigest: 'tools',
      environmentDigest: 'env',
      comparisonBase: realBase
    };
    const now = Date.now();
    const commands = ALL_STAGE_COMMANDS.map(commandIdentity);
    const receipt = {
      ...candidate,
      version: 1,
      status: 'passed',
      runId: 'run-real',
      bootId: bootId(),
      startedAt: now - 1000,
      endedAt: now - 500,
      commands: commands.map(id => ({ id, status: 'pass' }))
    };

    receiptStore(worktreeDir).publish(receipt);

    const injectedGate = {
      success: true,
      candidateTree: realTree,
      runId: 'run-real',
      fingerprint: fp,
      verifiedCandidate: candidate
    };
    const runnerScript = createTestHookEntryRunner(worktreeDir, injectedGate, null, bareRemoteDir);
    const preparePrivateHookImpl = makePreparePrivateHook(runnerScript);

    const remoteMock = jest.fn(async ({ endpoint }) => {
      if (endpoint.includes('/git/ref/heads/master')) return { object: { sha: realBase } };
      throw new Error(`Unexpected endpoint: ${endpoint}`);
    });

    const commandWrap = {
      git: async args => {
        const adapted = args.map(arg => arg === 'origin' ? originUrl : arg);
        return boundedCommand('/usr/bin/git', adapted, { cwd: worktreeDir, env: identity });
      },
      gh: async () => '{}'
    };

    const api = createSourceDelivery({
      cwd: worktreeDir,
      remote: remoteMock,
      commandImpl: commandWrap,
      createSourceJournalImpl: opts => createSourceJournal({ ...opts, commonDir }),
      captureCandidateImpl: () => candidate,
      receiptStoreImpl: () => ({ read: () => receipt }),
      reusableReceiptImpl: reusableReceipt,
      bootIdImpl: () => bootId(),
      onOperationBinding: async () => {},
      preparePrivateHookImpl
    });

    const result = await api.push({ pin: realPin });
    expect(result).toMatchObject({ ok: true, pushed: true, upToDate: false, mutated: true });

    const remoteRef = execFileSync('/usr/bin/git', ['rev-parse', '--verify', 'refs/heads/topic'], {
      cwd: bareRemoteDir,
      env: identity,
      encoding: 'utf8'
    }).trim();
    expect(remoteRef).toBe(realHead);

    fs.rmSync(commonDir, { recursive: true, force: true });
  }, 15000);

  test('on hook failure, real bare remote ref remains unchanged and push fails closed', async () => {
    const realPin = {
      repo: 'owner/repo',
      head: realHead,
      tree: realTree,
      branch: 'topic',
      base: 'master',
      baseOid: realBase
    };

    const commonDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hook-journal-fail-'));
    fs.chmodSync(commonDir, 0o700);

    const candidate = {
      fingerprint: fp,
      candidateTree: realTree,
      sourceDigest: 'source',
      policyDigest: 'policy',
      dependencyDigest: 'deps',
      toolchainDigest: 'tools',
      environmentDigest: 'env',
      comparisonBase: realBase
    };
    const now = Date.now();
    const commands = ALL_STAGE_COMMANDS.map(commandIdentity);
    const receipt = {
      ...candidate,
      version: 1,
      status: 'passed',
      runId: 'run-real',
      bootId: bootId(),
      startedAt: now - 1000,
      endedAt: now - 500,
      commands: commands.map(id => ({ id, status: 'pass' }))
    };

    receiptStore(worktreeDir).publish(receipt);

    const runnerScript = createTestHookEntryRunner(worktreeDir, null, false, bareRemoteDir);
    let privateHook;
    const preparePrivateHookImpl = makePreparePrivateHook(runnerScript, setup => { privateHook = setup; });

    const remoteMock = jest.fn(async ({ endpoint }) => {
      if (endpoint.includes('/git/ref/heads/master')) return { object: { sha: realBase } };
      throw new Error(`Unexpected endpoint: ${endpoint}`);
    });

    const commandWrap = {
      git: async args => {
        const adapted = args.map(arg => arg === 'origin' ? originUrl : arg);
        return boundedCommand('/usr/bin/git', adapted, { cwd: worktreeDir, env: identity });
      },
      gh: async () => '{}'
    };

    const api = createSourceDelivery({
      cwd: worktreeDir,
      remote: remoteMock,
      commandImpl: commandWrap,
      createSourceJournalImpl: opts => createSourceJournal({ ...opts, commonDir }),
      captureCandidateImpl: () => candidate,
      receiptStoreImpl: () => ({ read: () => receipt }),
      reusableReceiptImpl: reusableReceipt,
      bootIdImpl: () => bootId(),
      onOperationBinding: async () => {},
      preparePrivateHookImpl
    });

    const result = await api.push({ pin: realPin });
    expect(result.ok).toBe(false);
    expect(result).toMatchObject({ outcome: 'unknown', lockState: 'retained', cleanupUncertain: false });
    const operation = createSourceJournal({ commonDir }).read(result.operationId);
    expect(operation.phases.at(-1)).toMatchObject({
      phase: 'terminal',
      data: { diagnosticVersion: 1, failureBoundary: 'effect', hookStage: 'pre-push',
        commandStop: 'none', commandClose: 'seen', commandExitCode: expect.any(Number) }
    });
    expect(operation.phases.at(-1).data.commandExitCode).toBeGreaterThan(0);
    expect(JSON.stringify(operation)).not.toContain('Test runner hook failure');
    expect(fs.existsSync(privateHook.hooksPath)).toBe(false);

    const checkRemote = spawnSync('/usr/bin/git', ['rev-parse', '--verify', 'refs/heads/topic'], {
      cwd: bareRemoteDir,
      env: identity
    });
    expect(checkRemote.status).not.toBe(0);

    fs.rmSync(commonDir, { recursive: true, force: true });
  }, 15000);

  test('true noop observed before intent returns explicit upToDate and mutated: false without effect', async () => {
    execFileSync('/usr/bin/git', ['push', '-q', bareRemoteDir, 'refs/heads/topic:refs/heads/topic'], { cwd: worktreeDir, env: identity });

    const realPin = {
      repo: 'owner/repo',
      head: realHead,
      tree: realTree,
      branch: 'topic',
      base: 'master',
      baseOid: realBase
    };

    const candidate = {
      fingerprint: fp,
      candidateTree: realTree,
      sourceDigest: 'source',
      policyDigest: 'policy',
      dependencyDigest: 'deps',
      toolchainDigest: 'tools',
      environmentDigest: 'env',
      comparisonBase: realBase
    };

    const commandWrap = {
      git: async args => {
        const adapted = args.map(arg => arg === 'origin' ? bareRemoteDir : arg);
        return execFileSync('/usr/bin/git', adapted, {
          cwd: worktreeDir,
          env: identity,
          encoding: 'utf8',
          stdio: ['pipe', 'pipe', 'pipe']
        }).trim();
      },
      gh: async () => '{}'
    };

    const remoteMock = jest.fn(async ({ endpoint }) => {
      if (endpoint.includes('/git/ref/heads/master')) return { object: { sha: realBase } };
      throw new Error(`Unexpected endpoint: ${endpoint}`);
    });

    const api = createSourceDelivery({
      cwd: worktreeDir,
      remote: remoteMock,
      commandImpl: commandWrap,
      captureCandidateImpl: () => candidate,
      receiptStoreImpl: () => ({ read: () => ({ ...candidate, runId: 'r', version: 1, status: 'passed' }) }),
      reusableReceiptImpl: () => true,
      bootIdImpl: () => 'boot'
    });

    const result = await api.push({ pin: realPin });
    expect(result).toMatchObject({
      ok: true,
      pushed: false,
      upToDate: true,
      mutated: false,
      pin: realPin
    });
  }, 15000);

  test('positive noop with afterOperationId explicitly refuses successor', async () => {
    execFileSync('/usr/bin/git', ['push', '-q', bareRemoteDir, 'refs/heads/topic:refs/heads/topic'], { cwd: worktreeDir, env: identity });

    const realPin = {
      repo: 'owner/repo',
      head: realHead,
      tree: realTree,
      branch: 'topic',
      base: 'master',
      baseOid: realBase
    };

    const candidate = {
      fingerprint: fp,
      candidateTree: realTree,
      sourceDigest: 'source',
      policyDigest: 'policy',
      dependencyDigest: 'deps',
      toolchainDigest: 'tools',
      environmentDigest: 'env',
      comparisonBase: realBase
    };

    const commandWrap = {
      git: async args => {
        const adapted = args.map(arg => arg === 'origin' ? bareRemoteDir : arg);
        return execFileSync('/usr/bin/git', adapted, {
          cwd: worktreeDir,
          env: identity,
          encoding: 'utf8',
          stdio: ['pipe', 'pipe', 'pipe']
        }).trim();
      },
      gh: async () => '{}'
    };

    const remoteMock = jest.fn(async ({ endpoint }) => {
      if (endpoint.includes('/git/ref/heads/master')) return { object: { sha: realBase } };
      throw new Error(`Unexpected endpoint: ${endpoint}`);
    });

    const api = createSourceDelivery({
      cwd: worktreeDir,
      remote: remoteMock,
      commandImpl: commandWrap,
      captureCandidateImpl: () => candidate,
      receiptStoreImpl: () => ({ read: () => ({ ...candidate, runId: 'r', version: 1, status: 'passed' }) }),
      reusableReceiptImpl: () => true,
      bootIdImpl: () => 'boot'
    });

    const result = await api.push({ pin: realPin, afterOperationId: 'e'.repeat(32) });
    expect(result).toMatchObject({
      ok: false,
      error: { category: 'push' }
    });
  }, 15000);

  test('positive noop refuses if repository hook is missing', async () => {
    execFileSync('/usr/bin/git', ['push', '-q', bareRemoteDir, 'refs/heads/topic:refs/heads/topic'], { cwd: worktreeDir, env: identity });
    fs.rmSync(path.join(worktreeDir, '.husky/pre-push'), { force: true });

    const realPin = {
      repo: 'owner/repo',
      head: realHead,
      tree: realTree,
      branch: 'topic',
      base: 'master',
      baseOid: realBase
    };

    const candidate = {
      fingerprint: fp,
      candidateTree: realTree,
      sourceDigest: 'source',
      policyDigest: 'policy',
      dependencyDigest: 'deps',
      toolchainDigest: 'tools',
      environmentDigest: 'env',
      comparisonBase: realBase
    };

    const commandWrap = {
      git: async args => {
        const adapted = args.map(arg => arg === 'origin' ? bareRemoteDir : arg);
        return execFileSync('/usr/bin/git', adapted, {
          cwd: worktreeDir,
          env: identity,
          encoding: 'utf8',
          stdio: ['pipe', 'pipe', 'pipe']
        }).trim();
      },
      gh: async () => '{}'
    };

    const remoteMock = jest.fn(async ({ endpoint }) => {
      if (endpoint.includes('/git/ref/heads/master')) return { object: { sha: realBase } };
      throw new Error(`Unexpected endpoint: ${endpoint}`);
    });

    const api = createSourceDelivery({
      cwd: worktreeDir,
      remote: remoteMock,
      commandImpl: commandWrap,
      captureCandidateImpl: () => candidate,
      receiptStoreImpl: () => ({ read: () => ({ ...candidate, runId: 'r', version: 1, status: 'passed' }) }),
      reusableReceiptImpl: () => true,
      bootIdImpl: () => 'boot'
    });

    const result = await api.push({ pin: realPin });
    expect(result).toMatchObject({
      ok: false,
      error: { category: 'local-state' }
    });
  }, 15000);

  test('delivery-hook-entry connects supervision and handles cancellation', async () => {
    const tmpSub = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'source-hook-supervision-')));
    fs.chmodSync(tmpSub, 0o700);
    try {
      const descriptor = {
        version: 1,
        operationId: 'c'.repeat(32),
        requestIdentity: 'd'.repeat(64),
        destination: 'owner/repo:refs/heads/topic',
        branch: 'topic',
        head,
        tree,
        base: 'master',
        baseOid: base,
        runId: 'run-1',
        fingerprint: fp,
        expectedRemoteOid: base,
        designReviewed: false,
        witnessPath: path.join(tmpSub, 'witness.json')
      };
      const descPath = path.join(tmpSub, 'descriptor.json');
      fs.writeFileSync(descPath, JSON.stringify(descriptor), { mode: 0o600 });
      const fullCandidate = {
        fingerprint: fp,
        candidateTree: tree,
        sourceDigest: 'source',
        policyDigest: 'policy',
        dependencyDigest: 'deps',
        toolchainDigest: 'tools',
        environmentDigest: 'env',
        comparisonBase: base
      };
      const store = () => ({
        read: () => ({ ...fullCandidate, version: 1, runId: 'run-1', bootId: 'boot', status: 'passed' })
      });

      const controller = new AbortController();
      controller.abort();
      const input = `refs/heads/topic ${head} refs/heads/topic ${base}\n`;
      const runPrePushImpl = jest.fn(async ({ signal }) => {
        if (signal?.aborted) throw new Error('Aborted');
        return { ok: true, tree, gate: { success: true, candidateTree: tree, runId: 'run-1', fingerprint: fp, verifiedCandidate: fullCandidate } };
      });

      await expect(runDeliveryHookEntry({
        cwd: tmpSub,
        descriptorPath: descPath,
        input,
        argv: ['origin', 'https://github.com/owner/repo.git'],
        runPrePushImpl,
        receiptStoreImpl: store,
        signal: controller.signal
      })).rejects.toThrow();
      expect(fs.existsSync(descriptor.witnessPath)).toBe(false);
    } finally {
      fs.rmSync(tmpSub, { recursive: true, force: true });
    }
  });
});
