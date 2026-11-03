'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { runDelivery } = require('../scripts/delivery/cli');
const { operation, sourceFactory } = require('../scripts/delivery/cli-process');
const { verifyInstalledRepositoryHook, normalizeReviewAssertions, reviewAssertionsToEnv } = require('../scripts/delivery/source-hook');
const { HOOK_CODES } = require('../scripts/delivery/hook-readiness');

function setupCompleteRepositoryHookFixture(directory) {
  const gitEnv = {
    PATH: '/usr/bin:/bin',
    GIT_OPTIONAL_LOCKS: '0',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    LC_ALL: 'C'
  };
  execFileSync('/usr/bin/git', ['config', '--local', 'core.hooksPath', '.husky/_'], {
    cwd: directory,
    env: gitEnv,
    stdio: ['ignore', 'pipe', 'pipe']
  });

  const huskyDir = path.join(directory, '.husky');
  const generatedDir = path.join(huskyDir, '_');
  fs.mkdirSync(generatedDir, { recursive: true, mode: 0o700 });
  fs.chmodSync(huskyDir, 0o700);
  fs.chmodSync(generatedDir, 0o700);

  const installedBridge = path.join(path.dirname(require.resolve('husky')), 'husky');
  fs.copyFileSync(installedBridge, path.join(generatedDir, 'h'));
  fs.chmodSync(path.join(generatedDir, 'h'), 0o600);
  const shim = '#!/usr/bin/env sh\n. "$(dirname "$0")/h"\n';
  for (const name of ['pre-commit', 'pre-push']) {
    fs.writeFileSync(path.join(generatedDir, name), shim, { mode: 0o700 });
    fs.chmodSync(path.join(generatedDir, name), 0o700);
  }

  const localCiDir = path.join(directory, 'scripts/local-ci');
  const deliveryDir = path.join(directory, 'scripts/delivery');
  fs.mkdirSync(localCiDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(deliveryDir, { recursive: true, mode: 0o700 });
  fs.chmodSync(path.join(directory, 'scripts'), 0o700);
  fs.chmodSync(localCiDir, 0o700);
  fs.chmodSync(deliveryDir, 0o700);

  fs.writeFileSync(path.join(huskyDir, 'pre-commit'), '#!/bin/sh\nnode scripts/local-ci/commit-checks.js "$@"\n', { mode: 0o644 });
  fs.chmodSync(path.join(huskyDir, 'pre-commit'), 0o644);
  fs.writeFileSync(path.join(huskyDir, 'pre-push'), '#!/bin/sh\nnode scripts/local-ci/pre-push.js "$@"\n', { mode: 0o644 });
  fs.chmodSync(path.join(huskyDir, 'pre-push'), 0o644);

  fs.writeFileSync(path.join(localCiDir, 'commit-checks.js'), 'module.exports = {};\n', { mode: 0o644 });
  fs.writeFileSync(path.join(localCiDir, 'pre-push.js'), 'function runPrePush() {}\nmodule.exports = { runPrePush };\n', { mode: 0o644 });
  fs.writeFileSync(path.join(deliveryDir, 'delivery-hook-entry.js'), 'module.exports = {};\n', { mode: 0o644 });
  for (const modulePath of [
    path.join(localCiDir, 'commit-checks.js'),
    path.join(localCiDir, 'pre-push.js'),
    path.join(deliveryDir, 'delivery-hook-entry.js')
  ]) {
    fs.chmodSync(modulePath, 0o644);
  }
}

function expectHookFailureCode(verify, expectedCode) {
  let caught;
  try {
    verify();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(Error);
  expect(caught.code).toBe(expectedCode);
}

describe('delivery public pipeline integration', () => {
  let root;
  let stateDir;
  let pin;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'delivery-public-pipeline-'));
    fs.chmodSync(root, 0o700);
    stateDir = path.join(root, 'state');
    fs.mkdirSync(stateDir, { mode: 0o700 });

    execFileSync('/usr/bin/git', ['init', '-q'], { cwd: root });
    fs.chmodSync(path.join(root, '.git'), 0o700);

    pin = {
      repo: 'owner/repo',
      head: 'a'.repeat(40),
      tree: 'b'.repeat(40),
      branch: 'feature/pipeline-test',
      base: 'master',
      baseOid: 'c'.repeat(40)
    };
  });

  afterEach(() => {
    jest.restoreAllMocks();
    fs.rmSync(root, { recursive: true, force: true });
  });

  describe('actual CLI worker integration and review assertion continuity (F01)', () => {
    it('spawns actual cli-worker child and carries typed review assertion to source factory', async () => {
      const markerFile = path.join(root, 'worker-observed-env.json');
      const customWorker = path.join(root, 'custom-worker.js');

      // Wraps cli-worker with an environment & assertions observer before delegating
      fs.writeFileSync(customWorker, `
        const fs = require('fs');
        const { installWorker } = require(${JSON.stringify(path.resolve(__dirname, '../scripts/delivery/cli-worker'))});
        installWorker(process, {
          createSourceDelivery: deps => ({
            inspect: async () => {
              fs.writeFileSync(${JSON.stringify(markerFile)}, JSON.stringify({
                envDesignReviewed: process.env.DESIGN_REVIEWED || null,
                hasNodeOptions: Object.hasOwn(process.env, 'NODE_OPTIONS'),
                hasGitUser: Object.hasOwn(process.env, 'GIT_AUTHOR_NAME'),
                reviewAssertions: deps.reviewAssertions || null
              }));
              return { ok: true, pin: ${JSON.stringify(pin)} };
            }
          })
        });
      `);

      const customFork = (_modulePath, args, options) => {
        const { fork } = require('child_process');
        return fork(customWorker, args, options);
      };

      const result = await operation('source', {
        cwd: root,
        reviewAssertions: { designReviewed: true }
      }, 'inspect', { fork: customFork });

      expect(result).toMatchObject({ ok: true, pin });
      expect(fs.existsSync(markerFile)).toBe(true);

      const observed = JSON.parse(fs.readFileSync(markerFile, 'utf8'));
      // F01: DESIGN_REVIEWED='1' carried to closed child env and worker
      expect(observed.envDesignReviewed).toBe('1');
      // No arbitrary inherited node or git vars in closed child env
      expect(observed.hasNodeOptions).toBe(false);
      expect(observed.hasGitUser).toBe(false);
      // Typed review assertion carried to source factory
      expect(observed.reviewAssertions).toEqual({ designReviewed: true });
    });

    it('refuses invalid review assertion before child worker fork or capture', async () => {
      const forkSpy = jest.fn();
      const result = await operation('source', {
        cwd: root,
        reviewAssertions: { designReviewed: 'not-a-boolean' }
      }, 'inspect', { fork: forkSpy });
      expect(result).toMatchObject({ ok: false });
      expect(forkSpy).not.toHaveBeenCalled();

      // Also verify through CLI boundary
      const cliResult = await runDelivery(['source', 'inspect', '--cwd', root], {
        reviewAssertions: { designReviewed: 'not-a-boolean' }
      });
      expect(cliResult.exitCode).toBe(2);
      expect(cliResult.result).toMatchObject({
        ok: false,
        code: 'DELIVERY_INVALID_INPUT',
        inputIssue: 'assertion'
      });
    });
  });

  describe('real repository Git hook verification fixtures', () => {
    const safeFs = {
      ...fs,
      lstatSync: (file, ...args) => {
        const s = fs.lstatSync(file, ...args);
        return s.uid === 0 ? Object.assign(Object.create(s), { uid: process.getuid() }) : s;
      }
    };

    it('refuses a missing repository hook before mutation', () => {
      setupCompleteRepositoryHookFixture(root);
      const hookPath = path.join(root, '.husky/pre-push');
      fs.unlinkSync(hookPath);
      const preCommitBefore = fs.readFileSync(path.join(root, '.husky/pre-commit'));
      const shimBefore = fs.readFileSync(path.join(root, '.husky/_/pre-push'));

      expectHookFailureCode(
        () => verifyInstalledRepositoryHook({ cwd: root, fsImpl: safeFs }),
        HOOK_CODES.MISSING
      );

      expect(fs.existsSync(hookPath)).toBe(false);
      expect(fs.readFileSync(path.join(root, '.husky/pre-commit'))).toEqual(preCommitBefore);
      expect(fs.readFileSync(path.join(root, '.husky/_/pre-push'))).toEqual(shimBefore);
    });

    it('refuses an otherwise valid hook body with world-writable permissions', () => {
      setupCompleteRepositoryHookFixture(root);
      const hookPath = path.join(root, '.husky/pre-push');
      const bodyBefore = fs.readFileSync(hookPath);
      fs.chmodSync(hookPath, 0o666);

      expectHookFailureCode(
        () => verifyInstalledRepositoryHook({ cwd: root, fsImpl: safeFs }),
        HOOK_CODES.MODE_UNSAFE
      );
      expect(fs.readFileSync(hookPath)).toEqual(bodyBefore);
      expect(fs.statSync(hookPath).mode & 0o777).toBe(0o666);
    });

    it('refuses disabled hook containing exit 0 stub', () => {
      setupCompleteRepositoryHookFixture(root);
      const hookPath = path.join(root, '.husky/pre-push');
      const stub = '#!/bin/sh\nexit 0\n';
      fs.writeFileSync(hookPath, stub, { mode: 0o644 });
      fs.chmodSync(hookPath, 0o644);

      expectHookFailureCode(
        () => verifyInstalledRepositoryHook({ cwd: root, fsImpl: safeFs }),
        HOOK_CODES.WIRING_INVALID
      );
      expect(fs.readFileSync(hookPath, 'utf8')).toBe(stub);
      expect(fs.statSync(hookPath).mode & 0o777).toBe(0o644);
    });

    it('verifies valid installed hook and normalizes design assertion', () => {
      setupCompleteRepositoryHookFixture(root);
      const hookDir = path.join(root, '.husky');
      const shimDir = path.join(hookDir, '_');
      const hookPath = path.join(hookDir, 'pre-push');

      expect(fs.statSync(path.join(shimDir, 'h')).mode & 0o777).toBe(0o600);
      expect(fs.statSync(path.join(shimDir, 'pre-push')).mode & 0o777).toBe(0o700);
      expect(fs.statSync(hookPath).mode & 0o777).toBe(0o644);
      expect(fs.statSync(path.join(hookDir, 'pre-commit')).mode & 0o777).toBe(0o644);
      expect(fs.existsSync(path.join(root, 'scripts/local-ci/commit-checks.js'))).toBe(true);
      expect(fs.existsSync(path.join(root, 'scripts/local-ci/pre-push.js'))).toBe(true);
      expect(fs.existsSync(path.join(root, 'scripts/delivery/delivery-hook-entry.js'))).toBe(true);

      const verified = verifyInstalledRepositoryHook({ cwd: root, fsImpl: safeFs });
      expect(verified).toMatchObject({ hookPath: path.resolve(hookPath), verified: true });

      // Hook assertion continuity
      expect(normalizeReviewAssertions({ designReviewed: true })).toEqual({ designReviewed: true });
      expect(normalizeReviewAssertions({ designReviewed: false })).toBeUndefined();
      expect(normalizeReviewAssertions(undefined, { DESIGN_REVIEWED: '1' })).toEqual({ designReviewed: true });
      expect(normalizeReviewAssertions(undefined, { DESIGN_REVIEWED: '0' })).toBeUndefined();
      expect(reviewAssertionsToEnv({ designReviewed: true })).toEqual({ DESIGN_REVIEWED: '1' });
    });
  });

  describe('focused privacy boundaries', () => {
    it('never leaks private file paths, modes or errors on invalid inputs', async () => {
      const sensitiveDir = path.join(root, 'secret-vault-path');
      fs.mkdirSync(sensitiveDir, { mode: 0o700 });
      const sensitiveFile = path.join(sensitiveDir, 'credentials.json');
      fs.writeFileSync(sensitiveFile, JSON.stringify({ token: 'super-secret-123' }), { mode: 0o666 });

      const outcome = await runDelivery(['source', 'push', '--pin', sensitiveFile]);
      expect(outcome.exitCode).toBe(2);
      expect(outcome.result.ok).toBe(false);
      expect(outcome.result.code).toBe('DELIVERY_INVALID_INPUT');

      const serialized = JSON.stringify(outcome);
      expect(serialized).not.toContain('secret-vault-path');
      expect(serialized).not.toContain('credentials.json');
      expect(serialized).not.toContain('super-secret-123');
      expect(serialized).not.toContain('0666');
    });

    it('doctor and setup suppress thrown operational error messages and child output', async () => {
      const secretError = new Error('LEAK_INTERNAL_STORAGE_KEY_98765');
      secretError.stdout = 'SECRET_STDOUT_LEAK';
      secretError.env = { PRIVATE_KEY: 'SECRET_ENV_LEAK' };

      const deps = {
        inspectDoctor: jest.fn(() => { throw secretError; }),
        setup: jest.fn(() => { throw secretError; })
      };

      const doctorRes = await runDelivery(['doctor', '--cwd', root], deps);
      expect(doctorRes.exitCode).toBe(1);
      const doctorStr = JSON.stringify(doctorRes);
      expect(doctorStr).not.toContain('LEAK_INTERNAL_STORAGE_KEY_98765');
      expect(doctorStr).not.toContain('SECRET_STDOUT_LEAK');
      expect(doctorStr).not.toContain('SECRET_ENV_LEAK');

      const archive = path.join(root, 'node.tar.xz');
      fs.writeFileSync(archive, 'binary', { mode: 0o600 });
      const setupRes = await runDelivery(['setup', '--cwd', root, '--node-distribution', archive], deps);
      expect(setupRes.exitCode).toBe(1);
      const setupStr = JSON.stringify(setupRes);
      expect(setupStr).not.toContain('LEAK_INTERNAL_STORAGE_KEY_98765');
      expect(setupStr).not.toContain('SECRET_STDOUT_LEAK');
      expect(setupStr).not.toContain('SECRET_ENV_LEAK');
    });
  });

  describe('zero-effect guarantees for observational commands', () => {
    function snapshotDir(dir) {
      const entries = {};
      for (const name of fs.readdirSync(dir, { recursive: true })) {
        const full = path.join(dir, name);
        try {
          const stat = fs.lstatSync(full);
          entries[name] = {
            mode: stat.mode,
            size: stat.size,
            isDir: stat.isDirectory()
          };
        } catch (_) { /* ignore */ }
      }
      return entries;
    }

    it('source status and source reconcile never write, allocate sockets, or mutate repository', async () => {
      const beforeRoot = snapshotDir(root);
      const beforeState = snapshotDir(stateDir);

      const opId = '1234567890abcdef1234567890abcdef';
      const statusRes = await runDelivery(['source', 'status', '--cwd', root, '--state-dir', stateDir]);
      expect(statusRes.result.readOnly).toBe(true);
      expect(statusRes.result.authority).toBe(false);

      const reconcileRes = await runDelivery(['source', 'reconcile', '--cwd', root, '--state-dir', stateDir, '--operation-id', opId]);
      expect(reconcileRes.result.readOnly).toBe(true);
      expect(reconcileRes.result.authority).toBe(false);

      expect(snapshotDir(root)).toEqual(beforeRoot);
      expect(snapshotDir(stateDir)).toEqual(beforeState);

      // Verify no socket files were allocated in stateDir or root
      for (const file of fs.readdirSync(stateDir)) {
        const stat = fs.lstatSync(path.join(stateDir, file));
        expect(stat.isSocket()).toBe(false);
      }
    });

    it('help performs zero filesystem interaction and leaves checkout unchanged', async () => {
      const before = snapshotDir(root);
      const help = await runDelivery(['--help']);
      expect(help.exitCode).toBe(0);
      expect(help.result.ok).toBe(true);
      expect(snapshotDir(root)).toEqual(before);
    });
  });

  describe('new autonomous command pipeline integration', () => {
    it('gate status executes direct noncreating inspection with safe token-omitting projection', async () => {
      const res = await runDelivery(['gate', 'status', '--cwd', root]);
      expect(res.exitCode).toBe(0);
      expect(res.result).toMatchObject({
        ok: true,
        authority: false,
        readOnly: true,
        lastPhase: 'none',
        terminal: false,
        ownerLiveness: 'none',
        cleanupUnknown: false
      });
      // Never project ownerToken or any private token
      const str = JSON.stringify(res);
      expect(str).not.toContain('ownerToken');
      expect(str).not.toContain('token');
    });

    it('deploy readiness parses request and returns passive assessment with blockers count', async () => {
      const composeFile = path.join(root, 'docker-compose.yml');
      const composeInternal = path.join(root, 'docker-compose.internal.yml');
      fs.writeFileSync(composeFile, 'services:\n  app:\n    image: ghcr.io/owner/repo:1.0.0\n', { mode: 0o600 });
      fs.writeFileSync(composeInternal, 'services:\n  app:\n    image: ghcr.io/owner/repo:1.0.0\n', { mode: 0o600 });

      const requestPayload = {
        installation: root,
        stateDir,
        context: 'default',
        projectName: 'terrarium',
        composeFiles: ['docker-compose.yml', 'docker-compose.internal.yml'],
        healthUrl: 'http://127.0.0.1/api/version',
        target: {
          ref: `ghcr.io/owner/repo@sha256:${'a'.repeat(64)}`,
          platform: 'linux/amd64',
          version: '1.0.0',
          revision: 'b'.repeat(40),
          dataFormat: 2
        }
      };
      const reqFile = path.join(stateDir, 'deploy-request.json');
      fs.writeFileSync(reqFile, JSON.stringify(requestPayload), { mode: 0o600 });

      const res = await runDelivery(['deploy', 'readiness', '--request', reqFile, '--cwd', root]);
      // Exits nonzero (1) when known blockers exist (e.g. missing .env or unconfigured mutable roots), but assessmentComplete is true
      expect(res.result).toMatchObject({
        ok: true,
        assessmentComplete: true,
        ready: false,
        authority: false,
        readOnly: true,
        blockerCount: expect.any(Number),
        unknownCount: expect.any(Number),
        blockers: expect.arrayContaining([
          expect.objectContaining({
            code: expect.any(String),
            reason: expect.any(String),
            action: expect.any(String)
          })
        ]),
        unknown: expect.arrayContaining([
          expect.objectContaining({
            code: 'CONTAINER_ROOTS_UNASSESSED',
            reason: 'CONTAINER_ROOTS_UNASSESSED'
          }),
          expect.objectContaining({
            code: 'STARTUP_COMPATIBILITY_UNASSESSED',
            reason: 'STARTUP_COMPATIBILITY_UNASSESSED'
          })
        ])
      });
      expect(res.result.components).toBeDefined();
    });

    it('deploy readiness asserts specific TZ_MISMATCH blocker when configured timezone diverges', async () => {
      const deps = {
        checkDeployReadiness: jest.fn(async () => ({
          ready: false,
          blockers: [{ component: 'runtimeTzEnvelope', code: 'TZ_MISMATCH', action: 'SYNCHRONIZE_TIMEZONE_ENVELOPE' }],
          unknown: [
            { component: 'mutableRoots', code: 'CONTAINER_ROOTS_UNASSESSED', detail: 'secret container info' },
            { component: 'selectedPluginMode', code: 'PLUGIN_METADATA_UNASSESSED', detail: 'secret plugin info' }
          ],
          components: { runtimeTzEnvelope: { status: 'blocked' } },
          limitations: ['passive-tier-only']
        }))
      };
      const requestPayload = {
        installation: root,
        stateDir,
        context: 'default',
        projectName: 'terrarium',
        composeFiles: ['docker-compose.yml', 'docker-compose.internal.yml'],
        healthUrl: 'http://127.0.0.1/api/version',
        target: {
          ref: `ghcr.io/owner/repo@sha256:${'a'.repeat(64)}`,
          platform: 'linux/amd64',
          version: '1.0.0',
          revision: 'b'.repeat(40),
          dataFormat: 2
        }
      };
      const reqFile = path.join(stateDir, 'tz-deploy-request.json');
      fs.writeFileSync(reqFile, JSON.stringify(requestPayload), { mode: 0o600 });

      const res = await runDelivery(['deploy', 'readiness', '--request', reqFile, '--cwd', root], deps);
      expect(res.exitCode).toBe(1);
      expect(res.result.blockers).toEqual([
        { component: 'runtimeTzEnvelope', code: 'TZ_MISMATCH', reason: 'TZ_MISMATCH', action: 'SYNCHRONIZE_TIMEZONE_ENVELOPE' }
      ]);
      expect(res.result.unknown).toEqual([
        { component: 'mutableRoots', code: 'CONTAINER_ROOTS_UNASSESSED', reason: 'CONTAINER_ROOTS_UNASSESSED' },
        { component: 'selectedPluginMode', code: 'PLUGIN_METADATA_UNASSESSED', reason: 'PLUGIN_METADATA_UNASSESSED' }
      ]);
      const serialized = JSON.stringify(res);
      expect(serialized).not.toContain('secret container info');
      expect(serialized).not.toContain('secret plugin info');
    });

    it('change impact resolves and pins commit OIDs without granting gate waiver', async () => {
      // Create initial commit with existing package.json
      fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: 'test-app', version: '1.0.0' }));
      execFileSync('/usr/bin/git', ['add', '.'], { cwd: root });
      execFileSync('/usr/bin/git', ['-c', 'user.name=Test', '-c', 'user.email=test@test.local', 'commit', '-m', 'initial'], { cwd: root });
      const baseOid = execFileSync('/usr/bin/git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();

      // Create second commit: updates package.json and adds a new care file
      fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: 'test-app', version: '1.0.1' }));
      const careDir = path.join(root, 'lib');
      fs.mkdirSync(careDir, { recursive: true });
      fs.writeFileSync(path.join(careDir, 'resident-care-feed.js'), 'module.exports = {};\n');
      execFileSync('/usr/bin/git', ['add', '.'], { cwd: root });
      execFileSync('/usr/bin/git', ['-c', 'user.name=Test', '-c', 'user.email=test@test.local', 'commit', '-m', 'update'], { cwd: root });
      const headOid = execFileSync('/usr/bin/git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();

      const res = await runDelivery(['change', 'impact', '--base', baseOid, '--commit', headOid, '--cwd', root]);
      expect(res.exitCode).toBe(0);
      expect(res.result).toMatchObject({
        ok: true,
        authority: false,
        readOnly: true,
        base: baseOid,
        commit: headOid,
        requiresFullGate: true,
        waivesFullGate: false,
        priorPreimageComparisonRequired: true,
        preimageAvailability: {
          comparisonRequired: true,
          counts: {
            verified: expect.any(Number),
            unavailable: expect.any(Number),
            total: expect.any(Number)
          },
          entries: expect.arrayContaining([
            {
              relativeRepoPath: 'lib/resident-care-feed.js',
              availability: 'unavailable',
              canProposeBinding: false,
              needsReview: true
            },
            {
              relativeRepoPath: 'package.json',
              availability: 'verified',
              canProposeBinding: false,
              needsReview: true
            }
          ])
        }
      });
      expect(res.result.preimageAvailability.counts.unavailable).toBeGreaterThanOrEqual(1);
      expect(res.result.preimageAvailability.counts.verified).toBeGreaterThanOrEqual(1);
    });

    it('artifact scaffold produces inert templates without raw workspace path leakage', async () => {
      const scaffoldDir = path.join(stateDir, 'scaffold-target');
      const res = await runDelivery(['artifact', 'scaffold', '--workspace', scaffoldDir, '--cwd', root]);
      expect(res.exitCode).toBe(0);
      expect(res.result).toMatchObject({
        ok: true,
        status: 'completed',
        authority: false,
        counts: {
          written: expect.any(Number),
          preserved: 0,
          total: expect.any(Number)
        },
        artifacts: expect.arrayContaining(['deploy-request.template.json', 'deploy-binding.template.json'])
      });
      // Raw workspace path is not leaked in output
      expect(JSON.stringify(res.result)).not.toContain(scaffoldDir);
    });
  });

  describe('real candidate and receipt continuity across actual worker execution', () => {
    it('same-environment assertion satisfies receipt acceptance, missing assertion refuses', async () => {
      // Set up git repo with a commit and remote origin
      execFileSync('/usr/bin/git', ['remote', 'add', 'origin', 'https://github.com/owner/repo.git'], { cwd: root });
      fs.writeFileSync(path.join(root, 'code.js'), 'console.log("hello");\n');
      execFileSync('/usr/bin/git', ['add', '.'], { cwd: root });
      execFileSync('/usr/bin/git', ['-c', 'user.name=Test', '-c', 'user.email=test@test.local', 'commit', '-m', 'code'], { cwd: root });
      const currentHead = execFileSync('/usr/bin/git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
      const currentTree = execFileSync('/usr/bin/git', ['rev-parse', 'HEAD^{tree}'], { cwd: root, encoding: 'utf8' }).trim();
      execFileSync('/usr/bin/git', ['update-ref', 'refs/remotes/origin/master', currentHead], { cwd: root });

      const candidatePin = {
        repo: 'owner/repo',
        head: currentHead,
        tree: currentTree,
        branch: 'master',
        base: 'master',
        baseOid: currentHead
      };

      // Mock receipt store with matching candidate and DESIGN_REVIEWED='1'
      const { captureCandidate } = require('../scripts/local-ci/candidate-inputs');
      const { receiptStore, bootId } = require('../scripts/local-ci/gate-receipt');
      const { ALL_STAGE_COMMANDS, commandIdentity } = require('../scripts/local-ci/command-manifest');

      const toolSeam = {
        toolchain: () => ({ digest: 'fixed-toolchain' }),
        dependencies: () => 'fixed-deps'
      };

      const captured = captureCandidate({
        cwd: root,
        env: { PATH: '/usr/bin:/bin', DESIGN_REVIEWED: '1' },
        ...toolSeam
      });
      const store = receiptStore(root);
      const commands = ALL_STAGE_COMMANDS.map(commandIdentity);
      const nowMs = Date.now();
      const passedReceipt = {
        version: 1,
        status: 'passed',
        runId: 'run-continuity-test',
        bootId: bootId(),
        startedAt: nowMs - 1000,
        endedAt: nowMs - 500,
        commands: commands.map(id => ({ id, status: 'pass' })),
        fingerprint: captured.fingerprint,
        candidateTree: captured.candidateTree,
        sourceDigest: captured.sourceDigest,
        policyDigest: captured.policyDigest,
        dependencyDigest: captured.dependencyDigest,
        toolchainDigest: captured.toolchainDigest,
        environmentDigest: captured.environmentDigest,
        comparisonBase: captured.comparisonBase
      };
      store.publish(passedReceipt);

      // Programmatic operation through worker with actual createSourceDelivery and controlled toolset seam
      // Keep worker script in outside directory so the git candidate checkout remains clean
      const workerDir = fs.mkdtempSync(path.join(os.tmpdir(), 'delivery-worker-'));
      const customWorker = path.join(workerDir, 'source-continuity-worker.js');
      fs.writeFileSync(customWorker, `
        const { execFileSync } = require('child_process');
        const { installWorker } = require(${JSON.stringify(path.resolve(__dirname, '../scripts/delivery/cli-worker'))});
        const { createSourceDelivery } = require(${JSON.stringify(path.resolve(__dirname, '../scripts/delivery/source-operations'))});
        const { captureCandidate } = require(${JSON.stringify(path.resolve(__dirname, '../scripts/local-ci/candidate-inputs'))});
        installWorker(process, {
          createSourceDelivery: deps => createSourceDelivery({
            ...deps,
            remote: async request => ({
              object: { sha: execFileSync('/usr/bin/git', ['rev-parse', 'HEAD'], { cwd: deps.cwd, encoding: 'utf8' }).trim() }
            }),
            captureCandidateImpl: opts => captureCandidate({
              ...opts,
              env: { PATH: '/usr/bin:/bin', ...(process.env.DESIGN_REVIEWED === '1' ? { DESIGN_REVIEWED: '1' } : {}) },
              toolchain: () => ({ digest: 'fixed-toolchain' }),
              dependencies: () => 'fixed-deps'
            })
          })
        });
      `);

      const customFork = (_modulePath, args, options) => {
        const { fork } = require('child_process');
        return fork(customWorker, args, options);
      };

      try {
        const acceptedResult = await operation('source', {
          cwd: root,
          base: 'master',
          repo: 'owner/repo',
          reviewAssertions: { designReviewed: true }
        }, 'inspect', { fork: customFork });

        expect(acceptedResult.ok).toBe(true);
        expect(acceptedResult.pin.tree).toBe(currentTree);
        expect(acceptedResult.acceptance.runId).toBe('run-continuity-test');

        // Now with missing review assertion: environment fingerprint differs, receipt refuses
        const refusedResult = await operation('source', {
          cwd: root,
          base: 'master',
          repo: 'owner/repo',
          reviewAssertions: { designReviewed: false }
        }, 'inspect', { fork: customFork });

        expect(refusedResult.ok).toBe(true);
        expect(refusedResult.acceptance).toEqual({ reusable: false });
      } finally {
        fs.rmSync(workerDir, { recursive: true, force: true });
      }
    });
  });
});
