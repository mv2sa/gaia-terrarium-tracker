'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const {
  verifyInstalledRepositoryHook,
  preparePrivateHook,
  writeHookWitness,
  verifyHookWitness,
  writeHookFailureDiagnostic,
  readHookFailureDiagnostic
} = require('../scripts/delivery/source-hook');
const {
  HOOK_CODES,
  validateHookReadiness,
  inspectHookReadiness
} = require('../scripts/delivery/hook-readiness');
const { runDeliveryHookEntry } = require('../scripts/delivery/delivery-hook-entry');
const { receiptStore, reusableReceipt, bootId } = require('../scripts/local-ci/gate-receipt');
const { ALL_STAGE_COMMANDS, commandIdentity } = require('../scripts/local-ci/command-manifest');
const { validateHookFailureDocument } = require('../scripts/delivery/source-failure-diagnostic');

test('operation-bound private failure document is closed, bounded and rejects unsafe artifacts', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'hook-failure-'));
  fs.chmodSync(directory, 0o700);
  const descriptor = { version: 1, operationId: 'a'.repeat(32), requestIdentity: 'b'.repeat(64),
    destination: 'owner/repo:refs/heads/topic', branch: 'topic', head: 'c'.repeat(40),
    tree: 'd'.repeat(40), base: 'master', baseOid: 'e'.repeat(40), runId: 'run',
    fingerprint: 'f'.repeat(64), expectedRemoteOid: '0'.repeat(40), designReviewed: false,
    witnessPath: path.join(directory, 'witness.json') };
  const descriptorPath = path.join(directory, 'descriptor.json');
  try {
    expect(() => writeHookFailureDiagnostic({ descriptor, descriptorPath: path.join(os.tmpdir(), 'foreign', 'descriptor.json'),
      hookStage: 'pre-push' })).toThrow();
    expect(fs.existsSync(path.join(directory, 'failure.json'))).toBe(false);
    writeHookFailureDiagnostic({ descriptor, descriptorPath, hookStage: 'pre-push' });
    expect(readHookFailureDiagnostic({ descriptor, descriptorPath })).toMatchObject({ hookStage: 'pre-push' });
    expect(readHookFailureDiagnostic({ descriptor: { ...descriptor, operationId: '9'.repeat(32) }, descriptorPath })).toBeNull();
    expect(validateHookFailureDocument(new Proxy({}, { ownKeys() { throw new Error('CANARY'); } }), descriptor)).toBeNull();
    fs.chmodSync(path.join(directory, 'failure.json'), 0o640);
    expect(readHookFailureDiagnostic({ descriptor, descriptorPath })).toBeNull();
    fs.chmodSync(path.join(directory, 'failure.json'), 0o600);
    fs.writeFileSync(path.join(directory, 'failure.json'), 'x'.repeat(2049), { mode: 0o600 });
    expect(readHookFailureDiagnostic({ descriptor, descriptorPath })).toBeNull();
    fs.unlinkSync(path.join(directory, 'failure.json'));
    fs.writeFileSync(path.join(directory, 'target'), '{}', { mode: 0o600 });
    fs.symlinkSync(path.join(directory, 'target'), path.join(directory, 'failure.json'));
    expect(readHookFailureDiagnostic({ descriptor, descriptorPath })).toBeNull();
    fs.unlinkSync(path.join(directory, 'failure.json'));
    fs.writeFileSync(path.join(directory, 'failure.json'), Buffer.from([0xff]), { mode: 0o600 });
    expect(readHookFailureDiagnostic({ descriptor, descriptorPath })).toBeNull();
    fs.writeFileSync(path.join(directory, 'failure.json'), '{}', { mode: 0o600 });
    fs.linkSync(path.join(directory, 'failure.json'), path.join(directory, 'second-link'));
    expect(readHookFailureDiagnostic({ descriptor, descriptorPath })).toBeNull();
    fs.unlinkSync(path.join(directory, 'failure.json'));
    fs.unlinkSync(path.join(directory, 'second-link'));
    const fifo = path.join(directory, 'failure.json');
    execFileSync('/usr/bin/mkfifo', [fifo]);
    expect(readHookFailureDiagnostic({ descriptor, descriptorPath })).toBeNull();
    fs.unlinkSync(fifo);
    fs.writeFileSync(fifo, JSON.stringify({ version: 1, kind: 'hook-failure', operationId: descriptor.operationId,
      requestIdentity: descriptor.requestIdentity, hookStage: 'pre-push' }), { mode: 0o600 });
    const raceFs = new Proxy(fs, { get(target, key) {
      if (key === 'readSync') return (...args) => {
        fs.appendFileSync(fifo, 'GROWTH_CANARY');
        return fs.readSync(...args);
      };
      const value = Reflect.get(target, key, target);
      return typeof value === 'function' ? value.bind(target) : value;
    } });
    expect(readHookFailureDiagnostic({ descriptor, descriptorPath, fsImpl: raceFs })).toBeNull();
    fs.writeFileSync(fifo, JSON.stringify({ version: 1, kind: 'hook-failure', operationId: descriptor.operationId,
      requestIdentity: descriptor.requestIdentity, hookStage: 'pre-push' }), { mode: 0o600 });
    const replaceFs = new Proxy(fs, { get(target, key) {
      if (key === 'readSync') return (...args) => {
        const displaced = `${fifo}.displaced`;
        fs.renameSync(fifo, displaced);
        fs.writeFileSync(fifo, '{}', { mode: 0o600 });
        return fs.readSync(...args);
      };
      const value = Reflect.get(target, key, target);
      return typeof value === 'function' ? value.bind(target) : value;
    } });
    expect(readHookFailureDiagnostic({ descriptor, descriptorPath, fsImpl: replaceFs })).toBeNull();
    const foreignFs = new Proxy(fs, { get(target, key) {
      if (key === 'lstatSync') return file => {
        const stat = fs.lstatSync(file);
        return { ...stat, uid: process.getuid() + 1,
          isSymbolicLink: () => stat.isSymbolicLink(), isFile: () => stat.isFile() };
      };
      const value = Reflect.get(target, key, target);
      return typeof value === 'function' ? value.bind(target) : value;
    } });
    expect(readHookFailureDiagnostic({ descriptor, descriptorPath, fsImpl: foreignFs })).toBeNull();
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});

const IDENTITIES = [
  'fingerprint',
  'candidateTree',
  'sourceDigest',
  'policyDigest',
  'dependencyDigest',
  'toolchainDigest',
  'environmentDigest',
  'comparisonBase'
];

const identity = {
  ...process.env,
  GIT_AUTHOR_NAME: 'Marcos Santanna',
  GIT_COMMITTER_NAME: 'Marcos Santanna',
  GIT_AUTHOR_EMAIL: '2573094+mv2sa@users.noreply.github.com',
  GIT_COMMITTER_EMAIL: '2573094+mv2sa@users.noreply.github.com',
  LC_ALL: 'C'
};

const head = 'a'.repeat(40), tree = 'b'.repeat(40), base = 'c'.repeat(40), other = 'e'.repeat(40), fp = 'f'.repeat(64);
const pin = { repo: 'owner/repo', head, tree, branch: 'topic', base: 'master', baseOid: base };
const accepted = { runId: 'run-1', fingerprint: fp, candidateTree: tree, comparisonBase: base };

function setupStandardHooks(tmpDir) {
  fs.mkdirSync(path.join(tmpDir, '.husky/_'), { recursive: true });
  fs.chmodSync(path.join(tmpDir, '.husky'), 0o700);
  fs.chmodSync(path.join(tmpDir, '.husky/_'), 0o700);
  fs.writeFileSync(path.join(tmpDir, '.husky/_/h'), fs.readFileSync(path.join(path.dirname(require.resolve('husky')), 'husky')), { mode: 0o600 });
  fs.chmodSync(path.join(tmpDir, '.husky/_/h'), 0o600);
  for (const name of ['pre-commit', 'pre-push']) {
    fs.writeFileSync(path.join(tmpDir, '.husky/_', name), '#!/usr/bin/env sh\n. "$(dirname "$0")/h"\n', { mode: 0o700 });
    fs.chmodSync(path.join(tmpDir, '.husky/_', name), 0o700);
  }
  fs.mkdirSync(path.join(tmpDir, 'scripts/local-ci'), { recursive: true });
  fs.mkdirSync(path.join(tmpDir, 'scripts/delivery'), { recursive: true });
  fs.chmodSync(path.join(tmpDir, 'scripts'), 0o700);
  fs.chmodSync(path.join(tmpDir, 'scripts/local-ci'), 0o700);
  fs.chmodSync(path.join(tmpDir, 'scripts/delivery'), 0o700);
  fs.writeFileSync(path.join(tmpDir, '.husky/pre-commit'), '#!/bin/sh\nnode scripts/local-ci/commit-checks.js "$@"\n', { mode: 0o644 });
  fs.chmodSync(path.join(tmpDir, '.husky/pre-commit'), 0o644);
  fs.writeFileSync(path.join(tmpDir, '.husky/pre-push'), '#!/bin/sh\nnode scripts/local-ci/pre-push.js "$@"\n', { mode: 0o644 });
  fs.chmodSync(path.join(tmpDir, '.husky/pre-push'), 0o644);
  fs.writeFileSync(path.join(tmpDir, 'scripts/local-ci/commit-checks.js'), 'module.exports = {};\n', { mode: 0o644 });
  fs.chmodSync(path.join(tmpDir, 'scripts/local-ci/commit-checks.js'), 0o644);
  fs.writeFileSync(path.join(tmpDir, 'scripts/local-ci/pre-push.js'), 'function runPrePush() {}\nmodule.exports = { runPrePush };\n', { mode: 0o644 });
  fs.chmodSync(path.join(tmpDir, 'scripts/local-ci/pre-push.js'), 0o644);
  fs.writeFileSync(path.join(tmpDir, 'scripts/delivery/delivery-hook-entry.js'), 'module.exports = {};\n', { mode: 0o644 });
  fs.chmodSync(path.join(tmpDir, 'scripts/delivery/delivery-hook-entry.js'), 0o644);
}

describe('source delivery hook verification and descriptor contracts', () => {
  let tmpDir;
  beforeEach(() => {
    tmpDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'source-hook-test-')));
    fs.chmodSync(tmpDir, 0o700);
  });
  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  test('verifyInstalledRepositoryHook accepts enabled hook and checker', () => {
    setupStandardHooks(tmpDir);

    const execImpl = (cmd, args) => {
      if (args.includes('core.hooksPath')) return '.husky/_\n';
      return '';
    };

    const result = verifyInstalledRepositoryHook({ cwd: tmpDir, execFileSyncImpl: execImpl });
    expect(result.verified).toBe(true);
  });

  test.each(['bridge', 'shim'])('refuses a nonparticipating generated %s without executing it', kind => {
    setupStandardHooks(tmpDir);
    const file = path.join(tmpDir, kind === 'bridge' ? '.husky/_/h' : '.husky/_/pre-push');
    const bytes = kind === 'bridge' ? '#!/bin/sh\nexit 0\n' : '#!/usr/bin/env sh\nexit 0\n. "$(dirname "$0")/h"\n';
    fs.writeFileSync(file, bytes);
    const options = { cwd: tmpDir, execFileSyncImpl: () => '.husky/_\n', env: {} };
    expect(() => verifyInstalledRepositoryHook(options)).toThrow();
    expect(inspectHookReadiness(options)).toMatchObject({ ok: false, code: HOOK_CODES.WIRING_INVALID });
    expect(fs.readFileSync(file, 'utf8')).toBe(bytes);
  });

  test('normalizeReviewAssertions enforces strict typed schema', () => {
    const { normalizeReviewAssertions } = require('../scripts/delivery/review-assertions');
    expect(normalizeReviewAssertions({ designReviewed: true })).toEqual({ designReviewed: true });
    expect(normalizeReviewAssertions({ designReviewed: false })).toBeUndefined();
    expect(normalizeReviewAssertions(undefined, { DESIGN_REVIEWED: '1' })).toEqual({ designReviewed: true });
    expect(normalizeReviewAssertions(undefined, { DESIGN_REVIEWED: '0' })).toBeUndefined();
    expect(() => normalizeReviewAssertions({ designReviewed: '1' })).toThrow();
    expect(() => normalizeReviewAssertions({ unknownKey: true })).toThrow();
    expect(() => normalizeReviewAssertions('design-reviewed')).toThrow();
    expect(() => normalizeReviewAssertions(['design-reviewed'])).toThrow();
  });

  test.each([
    'symlink',
    'group-writable',
    'config-dev-null',
    'config-missing',
    'config-wrong',
    'missing-checker'
  ])(
    'verifyInstalledRepositoryHook refuses unsafe hook configuration %s',
    kind => {
      setupStandardHooks(tmpDir);
      const hookFile = path.join(tmpDir, '.husky/pre-push');
      const checkerFile = path.join(tmpDir, 'scripts/local-ci/pre-push.js');

      let execImpl = (cmd, args) => {
        if (args.includes('core.hooksPath')) return '.husky/_\n';
        return '';
      };

      if (kind === 'symlink') {
        const realTarget = path.join(tmpDir, 'real-hook');
        fs.writeFileSync(realTarget, '#!/bin/sh\nnode scripts/local-ci/pre-push.js\n', { mode: 0o755 });
        fs.unlinkSync(hookFile);
        fs.symlinkSync(realTarget, hookFile);
      } else if (kind === 'group-writable') {
        fs.chmodSync(hookFile, 0o775);
      } else if (kind === 'config-dev-null') {
        execImpl = (cmd, args) => {
          if (args.includes('core.hooksPath')) return '/dev/null\n';
          return '';
        };
      } else if (kind === 'config-missing') {
        execImpl = () => '';
      } else if (kind === 'config-wrong') {
        execImpl = (cmd, args) => {
          if (args.includes('core.hooksPath')) return '.git/hooks\n';
          return '';
        };
      } else if (kind === 'missing-checker') {
        fs.unlinkSync(checkerFile);
      }
      expect(() => verifyInstalledRepositoryHook({ cwd: tmpDir, execFileSyncImpl: execImpl })).toThrow();
    }
  );

  test.each([
    'shim-exists-tracked-missing',
    'shim-exists-tracked-stub-exit-zero',
    'shim-exists-tracked-empty',
    'shim-missing-h',
    'shim-missing-pre-push',
    'skip-bypass',
    'husky-zero',
    'world-writable'
  ])(
    'verifyInstalledRepositoryHook refuses %s hook',
    kind => {
      setupStandardHooks(tmpDir);
      const hookFile = path.join(tmpDir, '.husky/pre-push');

      if (kind === 'shim-missing-h') {
        fs.unlinkSync(path.join(tmpDir, '.husky/_/h'));
      } else if (kind === 'shim-missing-pre-push') {
        fs.unlinkSync(path.join(tmpDir, '.husky/_/pre-push'));
      } else if (kind === 'shim-exists-tracked-missing') {
        fs.unlinkSync(hookFile);
      } else if (kind === 'shim-exists-tracked-stub-exit-zero') {
        fs.writeFileSync(hookFile, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
      } else if (kind === 'shim-exists-tracked-empty') {
        fs.writeFileSync(hookFile, '   \n', { mode: 0o755 });
      } else if (kind === 'skip-bypass') {
        fs.writeFileSync(hookFile, '#!/bin/sh\n[ "$SKIP" = 1 ] && exit 0\nnode scripts/local-ci/pre-push.js\n', { mode: 0o755 });
      } else if (kind === 'husky-zero') {
        fs.writeFileSync(hookFile, '#!/bin/sh\nHUSKY=0 node scripts/local-ci/pre-push.js\n', { mode: 0o755 });
      } else if (kind === 'world-writable') {
        fs.writeFileSync(hookFile, '#!/bin/sh\nnode scripts/local-ci/pre-push.js\n');
        fs.chmodSync(hookFile, 0o777);
      }

      const execImpl = (cmd, args) => {
        if (args.includes('core.hooksPath')) return '.husky/_\n';
        return '';
      };

      expect(() => verifyInstalledRepositoryHook({ cwd: tmpDir, execFileSyncImpl: execImpl })).toThrow();
    }
  );

  test('preparePrivateHook generates pinned launcher with mode 0o700 and descriptor mode 0o600', () => {
    const setup = preparePrivateHook({
      cwd: tmpDir,
      stateDir: tmpDir,
      pin,
      acceptanceIdentity: accepted,
      operationId: '1'.repeat(32),
      requestIdentity: '2'.repeat(64),
      expectedRemoteOid: base,
      designReviewed: '1'
    });
    try {
      expect(fs.existsSync(setup.hooksPath)).toBe(true);
      const dirStat = fs.statSync(setup.hooksPath);
      expect(dirStat.mode & 0o777).toBe(0o700);

      const descStat = fs.statSync(setup.descriptorPath);
      expect(descStat.mode & 0o777).toBe(0o600);

      const launcherStat = fs.statSync(path.join(setup.hooksPath, 'pre-push'));
      expect(launcherStat.mode & 0o777).toBe(0o700);

      const launcherContent = fs.readFileSync(path.join(setup.hooksPath, 'pre-push'), 'utf8');
      expect(launcherContent).toContain('set -e');
      expect(launcherContent).toContain('unset NODE_OPTIONS NODE_PATH');
      expect(launcherContent).toContain('delivery-hook-entry.js');
      expect(launcherContent).toContain('--descriptor');

      expect(setup.descriptor).toMatchObject({
        operationId: '1'.repeat(32),
        requestIdentity: '2'.repeat(64),
        destination: 'owner/repo:refs/heads/topic',
        head,
        tree,
        base: 'master',
        baseOid: base,
        runId: 'run-1',
        fingerprint: fp,
        expectedRemoteOid: base,
        designReviewed: true
      });
    } finally {
      setup.cleanup();
    }
    expect(fs.existsSync(setup.hooksPath)).toBe(false);
  });

  test('preparePrivateHook refuses symlink or public stateDir and leaks no stdout debug', () => {
    const realDir = path.join(tmpDir, 'real-state');
    fs.mkdirSync(realDir, { mode: 0o700 });
    const symlinkDir = path.join(tmpDir, 'symlink-state');
    fs.symlinkSync(realDir, symlinkDir);
    expect(() => preparePrivateHook({
      cwd: tmpDir,
      stateDir: symlinkDir,
      pin,
      acceptanceIdentity: accepted,
      operationId: '1'.repeat(32),
      requestIdentity: '2'.repeat(64),
      expectedRemoteOid: base
    })).toThrow(/Noncanonical hook path|Unsafe hook path permissions|Unsafe state directory/);

    const publicDir = path.join(tmpDir, 'public-state');
    fs.mkdirSync(publicDir, { mode: 0o775 });
    expect(() => preparePrivateHook({
      cwd: tmpDir,
      stateDir: publicDir,
      pin,
      acceptanceIdentity: accepted,
      operationId: '1'.repeat(32),
      requestIdentity: '2'.repeat(64),
      expectedRemoteOid: base
    })).toThrow(/Noncanonical hook path|Unsafe hook path permissions|Unsafe state directory/);

    const logSpy = jest.spyOn(console, 'log');
    try {
      expect(() => verifyHookWitness({
        witnessPath: path.join(tmpDir, 'non-existent-witness.json'),
        operationId: '1'.repeat(32),
        requestIdentity: '2'.repeat(64),
        pin,
        acceptanceIdentity: accepted
      })).toThrow();
      expect(logSpy.mock.calls.some(([msg]) => typeof msg === 'string' && msg.includes('DEBUG'))).toBe(false);
    } finally {
      logSpy.mockRestore();
    }
  });

  test('writeHookWitness and verifyHookWitness enforce atomic mode 0o600 and digest matching', () => {
    const witnessPath = path.join(tmpDir, 'witness.json');
    const data = {
      operationId: '1'.repeat(32),
      requestIdentity: '2'.repeat(64),
      destination: 'owner/repo:refs/heads/topic',
      head,
      tree,
      baseOid: base,
      runId: 'run-1',
      fingerprint: accepted.fingerprint,
      witnessedAt: 1000
    };
    writeHookWitness(witnessPath, data);

    const stat = fs.statSync(witnessPath);
    expect(stat.mode & 0o077).toBe(0);

    expect(verifyHookWitness({
      witnessPath,
      operationId: data.operationId,
      requestIdentity: data.requestIdentity,
      pin,
      acceptanceIdentity: accepted
    })).toBe(true);

    const parsed = JSON.parse(fs.readFileSync(witnessPath, 'utf8'));
    parsed.checksum = '0'.repeat(64);
    delete parsed.digest;
    fs.writeFileSync(witnessPath, JSON.stringify(parsed), { mode: 0o600 });
    expect(() => verifyHookWitness({
      witnessPath,
      operationId: data.operationId,
      requestIdentity: data.requestIdentity,
      pin,
      acceptanceIdentity: accepted
    })).toThrow();
  });

  test('validateHookReadiness emits fixed reason codes without leaking paths or environment values', () => {
    setupStandardHooks(tmpDir);
    const execImpl = (cmd, args) => args.includes('core.hooksPath') ? '.husky/_\n' : '';

    // HOOK_DISABLED via environment
    try {
      validateHookReadiness({ cwd: tmpDir, execFileSyncImpl: execImpl, env: { HUSKY: '0', SENSITIVE_SECRET: 'SECRET_ENV_123' } });
      throw new Error('should have failed');
    } catch (err) {
      expect(err.code).toBe(HOOK_CODES.DISABLED);
      expect(err.sourceCategory).toBe('local-state');
      expect(err.message).not.toContain(tmpDir);
      expect(err.message).not.toContain('SECRET_ENV_123');
      expect(JSON.stringify(err)).not.toContain(tmpDir);
      expect(JSON.stringify(err)).not.toContain('SECRET_ENV_123');
    }

    // HOOK_WIRING_INVALID via bypass in pre-commit
    fs.writeFileSync(path.join(tmpDir, '.husky/pre-commit'), '#!/bin/sh\n[ "$SKIP" = 1 ] && exit 0\nnode scripts/local-ci/commit-checks.js\n', { mode: 0o755 });
    try {
      validateHookReadiness({ cwd: tmpDir, execFileSyncImpl: execImpl });
      throw new Error('should have failed');
    } catch (err) {
      expect(err.code).toBe(HOOK_CODES.WIRING_INVALID);
      expect(err.message).not.toContain(tmpDir);
      expect(JSON.stringify(err)).not.toContain(tmpDir);
    }
    // Restore pre-commit
    fs.writeFileSync(path.join(tmpDir, '.husky/pre-commit'), '#!/bin/sh\nnode scripts/local-ci/commit-checks.js\n', { mode: 0o755 });

    // HOOK_MISSING via missing delivery-hook-entry.js
    fs.unlinkSync(path.join(tmpDir, 'scripts/delivery/delivery-hook-entry.js'));
    try {
      validateHookReadiness({ cwd: tmpDir, execFileSyncImpl: execImpl });
      throw new Error('should have failed');
    } catch (err) {
      expect(err.code).toBe(HOOK_CODES.MISSING);
      expect(err.message).not.toContain(tmpDir);
    }
    fs.writeFileSync(path.join(tmpDir, 'scripts/delivery/delivery-hook-entry.js'), 'module.exports = {};\n', { mode: 0o644 });

    // HOOK_MODE_UNSAFE via hardlink
    const hardlinkSource = path.join(tmpDir, 'scripts/delivery/hardlink-target.js');
    fs.writeFileSync(hardlinkSource, 'module.exports = {};\n', { mode: 0o644 });
    fs.unlinkSync(path.join(tmpDir, 'scripts/delivery/delivery-hook-entry.js'));
    fs.linkSync(hardlinkSource, path.join(tmpDir, 'scripts/delivery/delivery-hook-entry.js'));
    try {
      validateHookReadiness({ cwd: tmpDir, execFileSyncImpl: execImpl });
      throw new Error('should have failed');
    } catch (err) {
      expect(err.code).toBe(HOOK_CODES.MODE_UNSAFE);
      expect(err.message).not.toContain(tmpDir);
    }
    fs.unlinkSync(path.join(tmpDir, 'scripts/delivery/delivery-hook-entry.js'));
    fs.unlinkSync(hardlinkSource);
    fs.writeFileSync(path.join(tmpDir, 'scripts/delivery/delivery-hook-entry.js'), 'module.exports = {};\n', { mode: 0o644 });

    // HOOK_MODE_UNSAFE via non-executable shim (terminal entrypoint mode)
    fs.chmodSync(path.join(tmpDir, '.husky/_/pre-commit'), 0o644);
    try {
      validateHookReadiness({ cwd: tmpDir, execFileSyncImpl: execImpl });
      throw new Error('should have failed');
    } catch (err) {
      expect(err.code).toBe(HOOK_CODES.MODE_UNSAFE);
    }
    fs.chmodSync(path.join(tmpDir, '.husky/_/pre-commit'), 0o755);

    // HOOK_ANCESTRY_UNSAFE via group-writable parent directory
    const nestedRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'nested-ancestor-'));
    fs.chmodSync(nestedRoot, 0o775); // group-writable without sticky bit!
    const nestedCwd = path.join(nestedRoot, 'repo');
    fs.mkdirSync(nestedCwd, { mode: 0o700 });
    try {
      validateHookReadiness({ cwd: nestedCwd, execFileSyncImpl: execImpl });
      throw new Error('should have failed');
    } catch (err) {
      expect(err.code).toBe(HOOK_CODES.ANCESTRY_UNSAFE);
      expect(err.message).not.toContain(nestedRoot);
    } finally {
      fs.rmSync(nestedRoot, { recursive: true, force: true });
    }

    // inspectHookReadiness non-throwing interface
    const inspected = inspectHookReadiness({ cwd: tmpDir, execFileSyncImpl: execImpl });
    expect(inspected.ok).toBe(true);
    expect(inspected.code).toBeNull();
    expect(inspected.verified).toBe(true);
  });

  test('accepts real Husky 9.1.7 fresh hooks without custom chmod (0600 bridge, 0700 shims, 0600 bodies)', () => {
    setupStandardHooks(tmpDir);
    fs.rmSync(path.join(tmpDir, '.husky/_'), { recursive: true });
    const env = { PATH: '/usr/bin:/bin', LC_ALL: 'C', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
      HOME: path.join(tmpDir, 'private-home'), XDG_CONFIG_HOME: path.join(tmpDir, 'private-config') };
    execFileSync('/usr/bin/git', ['init', '-q'], { cwd: tmpDir, env });
    const moduleUrl = require('url').pathToFileURL(require.resolve('husky')).href;
    execFileSync(process.execPath, ['--input-type=module', '-e',
      `import husky from ${JSON.stringify(moduleUrl)}; process.umask(0o077); const result=husky(); if(result) process.exit(1);`],
    { cwd: tmpDir, env, stdio: 'pipe', timeout: 10000 });
    expect(fs.statSync(path.join(tmpDir, '.husky/_/h')).mode & 0o022).toBe(0);
    expect(fs.statSync(path.join(tmpDir, '.husky/_/pre-push')).mode & 0o777).toBe(0o700);
    const result = verifyInstalledRepositoryHook({ cwd: tmpDir, env });
    expect(result.verified).toBe(true);
  });

  test('inspection respects an intentionally hook-disabled snapshot without repairing it', () => {
    setupStandardHooks(tmpDir);
    const before = fs.readFileSync(path.join(tmpDir, '.husky/_/h'));
    const inspected = inspectHookReadiness({ cwd: tmpDir, execFileSyncImpl: () => '/dev/null', env: {} });
    expect(inspected).toMatchObject({ ok: false, code: HOOK_CODES.WIRING_INVALID });
    expect(fs.readFileSync(path.join(tmpDir, '.husky/_/h'))).toEqual(before);
  });
});

describe('runDeliveryHookEntry stdin tuples and scope validation', () => {
  let tmpDir, descriptorPath, descriptor, fullCandidate, fullReceipt, store;
  beforeEach(() => {
    tmpDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'source-hook-tuples-')));
    fs.chmodSync(tmpDir, 0o700);
    descriptor = {
      version: 1,
      operationId: 'a'.repeat(32),
      requestIdentity: 'b'.repeat(64),
      destination: 'owner/repo:refs/heads/topic',
      branch: 'topic',
      head,
      tree,
      base: 'master',
      baseOid: base,
      runId: 'run-1',
      fingerprint: fp,
      expectedRemoteOid: base,
      designReviewed: true,
      witnessPath: path.join(tmpDir, 'witness.json')
    };
    descriptorPath = path.join(tmpDir, 'descriptor.json');
    fs.writeFileSync(descriptorPath, JSON.stringify(descriptor), { mode: 0o600 });

    fullCandidate = {
      fingerprint: fp,
      candidateTree: tree,
      sourceDigest: 'source',
      policyDigest: 'policy',
      dependencyDigest: 'deps',
      toolchainDigest: 'tools',
      environmentDigest: 'env',
      comparisonBase: base
    };

    const commands = ALL_STAGE_COMMANDS.map(commandIdentity);
    const now = Date.now();
    fullReceipt = {
      ...fullCandidate,
      version: 1,
      status: 'passed',
      runId: 'run-1',
      bootId: bootId(),
      startedAt: now - 1000,
      endedAt: now - 500,
      commands: commands.map(id => ({ id, status: 'pass' }))
    };

    store = () => ({
      read: () => fullReceipt
    });
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  test('version 4 maps exact typed reservation selection and registered operation ID', async () => {
    const { RELEASE_RESERVATION_V2_CLASS } = require('../scripts/delivery/admin-change-policy');
    const v4 = { ...descriptor, version: 4, acceptanceClass: RELEASE_RESERVATION_V2_CLASS, evidenceId: 'd'.repeat(64) };
    const v4Path = path.join(tmpDir, 'v4-descriptor.json');
    fs.writeFileSync(v4Path, JSON.stringify(v4), { mode: 0o600 });
    const runPrePushImpl = jest.fn(async options => {
      expect(options.acceptanceSelection).toEqual({ kind: 'release-reservation-v2',
        acceptanceClass: RELEASE_RESERVATION_V2_CLASS, evidenceId: v4.evidenceId });
      expect(options.operationId).toBe(v4.operationId);
      return { ok: true, tree, gate: { success: true, candidateTree: tree, runId: 'run-1', fingerprint: fp,
        verifiedCandidate: { ...fullCandidate, head }, fullRun: false, receiptPublished: false,
        acceptanceClass: RELEASE_RESERVATION_V2_CLASS, evidenceId: v4.evidenceId } };
    });
    await runDeliveryHookEntry({ cwd: tmpDir, descriptorPath: v4Path,
      input: `refs/heads/topic ${head} refs/heads/topic ${base}\n`,
      argv: ['origin', 'https://github.com/owner/repo.git'], runPrePushImpl });
    expect(runPrePushImpl).toHaveBeenCalledTimes(1);
  });

  test.each([['current', 1010, 1010], ['expired', 1100, 1100], ['rollback', 1002, 1002], ['close-expired', 1010, 1100]])(
    'typed closeout recovery checks %s approval after the outgoing-context fence', async (kind, witnessedAt, finalAt) => {
      const evidenceId = 'c'.repeat(64), recoveryWindow = { issuedAt: 1000, expiresAt: 1100 };
      const v5 = { ...descriptor, version: 5, expectedRemoteOid: '0'.repeat(40), recoveryWindow,
        acceptanceClass: 'project-closeout-v2', evidenceId };
      const now = jest.fn().mockReturnValueOnce(1005).mockReturnValueOnce(witnessedAt).mockReturnValue(finalAt);
      const runPrePushImpl = jest.fn(async () => ({ ok: true, tree, gate: { success: true,
        candidateTree: tree, runId: 'run-1', fingerprint: fp, verifiedCandidate: { ...fullCandidate, head },
        fullRun: false, receiptPublished: false, acceptanceClass: v5.acceptanceClass, evidenceId } }));
      const returned = runDeliveryHookEntry({ cwd: tmpDir, descriptor: v5, now, runPrePushImpl,
        input: `refs/heads/topic ${head} refs/heads/topic ${v5.expectedRemoteOid}\n`,
        argv: ['origin', 'https://github.com/owner/repo.git'] });
      if (kind === 'current') {
        await expect(returned).resolves.toEqual({ ok: true });
        expect(verifyHookWitness({ witnessPath: v5.witnessPath, operationId: v5.operationId, requestIdentity: v5.requestIdentity,
          pin: { repo: 'owner/repo', branch: 'topic', head, tree, baseOid: base }, recoveryWindow,
          acceptanceIdentity: { runId: v5.runId, fingerprint: fp, policy: v5.acceptanceClass, receiptId: evidenceId } })).toBe(true);
      } else {
        await expect(returned).rejects.toThrow(/expired before the push hook/);
        expect(fs.existsSync(v5.witnessPath)).toBe(kind === 'close-expired');
      }
      expect(runPrePushImpl).toHaveBeenCalledTimes(1);
    });

  test('typed closeout recovery descriptor allows up to 1-hour closeout evidence window and rejects longer windows', () => {
    const { validateDescriptor } = require('../scripts/delivery/source-hook');
    const evidenceId = 'c'.repeat(64);
    const fortyFiveMinutes = { ...descriptor, version: 5, expectedRemoteOid: '0'.repeat(40),
      recoveryWindow: { issuedAt: 1000, expiresAt: 1000 + 2700000 },
      acceptanceClass: 'project-closeout-v2', evidenceId };
    expect(validateDescriptor(fortyFiveMinutes).recoveryWindow.expiresAt).toBe(2701000);
    const overOneHour = { ...fortyFiveMinutes, recoveryWindow: { issuedAt: 1000, expiresAt: 1000 + 3600001 } };
    expect(() => validateDescriptor(overOneHour)).toThrow(/Invalid closeout recovery hook authority/);
  });

  test('accepts standard ref push tuple and writes witness before success', async () => {
    const input = `refs/heads/topic ${head} refs/heads/topic ${base}\n`;
    let seenDesignReviewed;
    const runPrePushImpl = jest.fn(async () => {
      seenDesignReviewed = process.env.DESIGN_REVIEWED;
      return {
        ok: true,
        tree,
        gate: { success: true, candidateTree: tree, runId: 'run-1', fingerprint: fp, verifiedCandidate: fullCandidate }
      };
    });
    const originalDesignReviewed = process.env.DESIGN_REVIEWED;
    const result = await runDeliveryHookEntry({
      cwd: tmpDir,
      descriptorPath,
      input,
      argv: ['origin', 'https://github.com/owner/repo.git'],
      runPrePushImpl,
      receiptStoreImpl: store,
      reusableReceiptImpl: reusableReceipt
    });
    expect(result.ok).toBe(true);
    expect(fs.existsSync(descriptor.witnessPath)).toBe(true);
    expect(runPrePushImpl).toHaveBeenCalledTimes(1);
    expect(seenDesignReviewed).toBe('1');
    expect(process.env.DESIGN_REVIEWED).toBe(originalDesignReviewed);
  });

  test.each([undefined, null, false, 0, ''])('preserves falsy hook rejection %p and publishes stage best-effort', async value => {
    let caught = Symbol('none');
    try {
      await runDeliveryHookEntry({ cwd: tmpDir, descriptorPath,
        input: `refs/heads/topic ${head} refs/heads/topic ${base}\n`,
        argv: ['origin', 'https://github.com/owner/repo.git'],
        runPrePushImpl: () => Promise.reject(value), receiptStoreImpl: store,
        reusableReceiptImpl: reusableReceipt });
    } catch (error) { caught = error; }
    expect(caught).toBe(value);
    expect(JSON.parse(fs.readFileSync(path.join(tmpDir, 'failure.json'), 'utf8'))).toMatchObject({
      operationId: descriptor.operationId, requestIdentity: descriptor.requestIdentity, hookStage: 'pre-push'
    });
    expect(fs.existsSync(descriptor.witnessPath)).toBe(false);
  });

  test.each(['outgoing-context', 'result', 'acceptance', 'witness'])(
    'publishes only the fixed local hook stage for %s failure', async stage => {
      const input = stage === 'outgoing-context' ? 'invalid tuple\n' : `refs/heads/topic ${head} refs/heads/topic ${base}\n`;
      const validGate = { success: true, candidateTree: tree, runId: 'run-1', fingerprint: fp, verifiedCandidate: fullCandidate };
      if (stage === 'witness') fs.writeFileSync(descriptor.witnessPath, 'already exists', { mode: 0o600 });
      let caught = false;
      try {
        await runDeliveryHookEntry({ cwd: tmpDir, descriptorPath, input,
          argv: ['origin', 'https://github.com/owner/repo.git'],
          runPrePushImpl: async () => stage === 'result' ? { ok: false } : { ok: true, tree, gate: validGate },
          receiptStoreImpl: stage === 'acceptance' ? () => ({ read: () => null }) : store,
          reusableReceiptImpl: reusableReceipt });
      } catch (_) { caught = true; }
      expect(caught).toBe(true);
      expect(JSON.parse(fs.readFileSync(path.join(tmpDir, 'failure.json'), 'utf8')).hookStage).toBe(stage);
    }
  );

  test('accepts OID source push tuple with matching destination ref and writes witness', async () => {
    const input = `${head} ${head} refs/heads/topic ${base}\n`;
    const runPrePushImpl = jest.fn(async () => ({
      ok: true,
      tree,
      gate: { success: true, candidateTree: tree, runId: 'run-1', fingerprint: fp, verifiedCandidate: fullCandidate }
    }));
    const result = await runDeliveryHookEntry({
      cwd: tmpDir,
      descriptorPath,
      input,
      argv: ['origin', 'https://github.com/owner/repo.git'],
      runPrePushImpl,
      receiptStoreImpl: store,
      reusableReceiptImpl: reusableReceipt
    });
    expect(result.ok).toBe(true);
    expect(fs.existsSync(descriptor.witnessPath)).toBe(true);
  });

  test('accepts HEAD source push tuple with matching destination ref and writes witness', async () => {
    const input = `HEAD ${head} refs/heads/topic ${base}\n`;
    const runPrePushImpl = jest.fn(async () => ({
      ok: true,
      tree,
      gate: { success: true, candidateTree: tree, runId: 'run-1', fingerprint: fp, verifiedCandidate: fullCandidate }
    }));
    const result = await runDeliveryHookEntry({
      cwd: tmpDir,
      descriptorPath,
      input,
      argv: ['origin', 'https://github.com/owner/repo.git'],
      runPrePushImpl,
      receiptStoreImpl: store,
      reusableReceiptImpl: reusableReceipt
    });
    expect(result.ok).toBe(true);
    expect(fs.existsSync(descriptor.witnessPath)).toBe(true);
  });

  test('refuses invalid localRef that is neither headOID, branchRef nor HEAD', async () => {
    const input = `refs/heads/other ${head} refs/heads/topic ${base}\n`;
    const runPrePushImpl = jest.fn(async () => ({
      ok: true,
      tree,
      gate: { success: true, candidateTree: tree, runId: 'run-1', fingerprint: fp, verifiedCandidate: fullCandidate }
    }));
    await expect(runDeliveryHookEntry({
      cwd: tmpDir,
      descriptorPath,
      input,
      argv: ['origin', 'https://github.com/owner/repo.git'],
      runPrePushImpl,
      receiptStoreImpl: store
    })).rejects.toThrow(/Scope mismatch/);
    expect(fs.existsSync(descriptor.witnessPath)).toBe(false);
    expect(runPrePushImpl).not.toHaveBeenCalled();
  });

  test('refuses scope mismatch (different remote branch)', async () => {
    const input = `refs/heads/other ${head} refs/heads/other ${base}\n`;
    const runPrePushImpl = jest.fn(async () => ({ ok: true, tree }));
    await expect(runDeliveryHookEntry({
      cwd: tmpDir,
      descriptorPath,
      input,
      argv: ['origin', 'https://github.com/owner/repo.git'],
      runPrePushImpl,
      receiptStoreImpl: store
    })).rejects.toThrow(/Scope mismatch/);
    expect(fs.existsSync(descriptor.witnessPath)).toBe(false);
    expect(runPrePushImpl).not.toHaveBeenCalled();
  });

  test('refuses head mismatch (wrong outgoing commit)', async () => {
    const input = `refs/heads/topic ${other} refs/heads/topic ${base}\n`;
    const runPrePushImpl = jest.fn(async () => ({ ok: true, tree }));
    await expect(runDeliveryHookEntry({
      cwd: tmpDir,
      descriptorPath,
      input,
      argv: ['origin', 'https://github.com/owner/repo.git'],
      runPrePushImpl,
      receiptStoreImpl: store
    })).rejects.toThrow(/Outgoing head mismatch/);
    expect(fs.existsSync(descriptor.witnessPath)).toBe(false);
    expect(runPrePushImpl).not.toHaveBeenCalled();
  });

  test('refuses remote old mismatch (wrong expected remote old oid)', async () => {
    const input = `refs/heads/topic ${head} refs/heads/topic ${other}\n`;
    const runPrePushImpl = jest.fn(async () => ({ ok: true, tree }));
    await expect(runDeliveryHookEntry({
      cwd: tmpDir,
      descriptorPath,
      input,
      argv: ['origin', 'https://github.com/owner/repo.git'],
      runPrePushImpl,
      receiptStoreImpl: store
    })).rejects.toThrow(/Remote old OID mismatch/);
    expect(fs.existsSync(descriptor.witnessPath)).toBe(false);
    expect(runPrePushImpl).not.toHaveBeenCalled();
  });

  test('accepts exact zero remote old OID when zero is expected', async () => {
    const zeroDesc = {
      ...descriptor,
      expectedRemoteOid: '0'.repeat(40),
      witnessPath: path.join(tmpDir, 'witness.json')
    };
    const zeroDescPath = path.join(tmpDir, 'zero-desc.json');
    fs.writeFileSync(zeroDescPath, JSON.stringify(zeroDesc), { mode: 0o600 });
    const input = `refs/heads/topic ${head} refs/heads/topic ${'0'.repeat(40)}\n`;
    const runPrePushImpl = jest.fn(async () => ({
      ok: true,
      tree,
      gate: { success: true, candidateTree: tree, runId: 'run-1', fingerprint: fp, verifiedCandidate: fullCandidate }
    }));
    const result = await runDeliveryHookEntry({
      cwd: tmpDir,
      descriptorPath: zeroDescPath,
      input,
      argv: ['origin', 'https://github.com/owner/repo.git'],
      runPrePushImpl,
      receiptStoreImpl: store,
      reusableReceiptImpl: reusableReceipt
    });
    expect(result.ok).toBe(true);
    expect(fs.existsSync(zeroDesc.witnessPath)).toBe(true);
  });

  test.each(['runId', 'fingerprint', 'tree', 'baseOid'])(
    'receipt %s mismatch prevents witness writing and throws before exit',
    async field => {
      const badReceipt = { ...fullReceipt };
      if (field === 'runId') badReceipt.runId = 'wrong-run';
      if (field === 'fingerprint') badReceipt.fingerprint = 'wrong-fp';
      if (field === 'tree') badReceipt.candidateTree = other;
      if (field === 'baseOid') badReceipt.comparisonBase = other;

      const input = `refs/heads/topic ${head} refs/heads/topic ${base}\n`;
      const runPrePushImpl = jest.fn(async () => ({
        ok: true,
        tree,
        gate: { success: true, candidateTree: tree, runId: 'run-1', fingerprint: fp, verifiedCandidate: fullCandidate }
      }));
      await expect(runDeliveryHookEntry({
        cwd: tmpDir,
        descriptorPath,
        input,
        argv: ['origin', 'https://github.com/owner/repo.git'],
        runPrePushImpl,
        receiptStoreImpl: () => ({ read: () => badReceipt })
      })).rejects.toThrow(/Gate receipt.*not reusable|mismatch/);
      expect(fs.existsSync(descriptor.witnessPath)).toBe(false);
    }
  );

  test('refuses descriptor with extra unknown keys or version mismatch', async () => {
    const input = `refs/heads/topic ${head} refs/heads/topic ${base}\n`;
    const badDescriptor = { ...descriptor, extraKey: 'forbidden' };
    const badPath = path.join(tmpDir, 'bad-descriptor.json');
    fs.writeFileSync(badPath, JSON.stringify(badDescriptor), { mode: 0o600 });
    await expect(runDeliveryHookEntry({
      cwd: tmpDir,
      descriptorPath: badPath,
      input,
      argv: ['origin', 'https://github.com/owner/repo.git'],
      receiptStoreImpl: store
    })).rejects.toThrow(/Descriptor key schema or identity mismatch/);

    const badVersion = { ...descriptor, version: 2 };
    fs.writeFileSync(badPath, JSON.stringify(badVersion), { mode: 0o600 });
    await expect(runDeliveryHookEntry({
      cwd: tmpDir,
      descriptorPath: badPath,
      input,
      argv: ['origin', 'https://github.com/owner/repo.git'],
      receiptStoreImpl: store
    })).rejects.toThrow(/Descriptor key schema or identity mismatch/);
  });

  test('refuses when argv is empty or URL mismatches even if repository git config has matching origin', async () => {
    execFileSync('/usr/bin/git', ['init', '-q'], { cwd: tmpDir, env: identity });
    execFileSync('/usr/bin/git', ['remote', 'add', 'origin', 'https://github.com/owner/repo.git'], { cwd: tmpDir, env: identity });

    const input = `refs/heads/topic ${head} refs/heads/topic ${base}\n`;
    const runPrePushImpl = jest.fn(async () => ({
      ok: true,
      tree,
      gate: { success: true, candidateTree: tree, runId: 'run-1', fingerprint: fp, verifiedCandidate: fullCandidate }
    }));

    await expect(runDeliveryHookEntry({
      cwd: tmpDir,
      descriptorPath,
      input,
      argv: [],
      runPrePushImpl,
      receiptStoreImpl: store
    })).rejects.toThrow(/Git remote arguments missing or invalid/);
    expect(runPrePushImpl).not.toHaveBeenCalled();

    await expect(runDeliveryHookEntry({
      cwd: tmpDir,
      descriptorPath,
      input,
      argv: ['origin', 'https://github.com/mismatch/wrong-repo.git'],
      runPrePushImpl,
      receiptStoreImpl: store
    })).rejects.toThrow(/Git remote URL mismatch/);
    expect(runPrePushImpl).not.toHaveBeenCalled();

    await expect(runDeliveryHookEntry({
      cwd: tmpDir,
      descriptorPath,
      input,
      argv: ['upstream', 'https://github.com/owner/repo.git'],
      runPrePushImpl,
      receiptStoreImpl: store
    })).rejects.toThrow(/Git remote arguments missing or invalid/);
    expect(runPrePushImpl).not.toHaveBeenCalled();
  });

  test('refuses when gate result is missing or gate check failed', async () => {
    const input = `refs/heads/topic ${head} refs/heads/topic ${base}\n`;

    await expect(runDeliveryHookEntry({
      cwd: tmpDir,
      descriptorPath,
      input,
      argv: ['origin', 'https://github.com/owner/repo.git'],
      runPrePushImpl: async () => ({ ok: true, tree }),
      receiptStoreImpl: store
    })).rejects.toThrow(/Pre-push gate result verification failed/);

    await expect(runDeliveryHookEntry({
      cwd: tmpDir,
      descriptorPath,
      input,
      argv: ['origin', 'https://github.com/owner/repo.git'],
      runPrePushImpl: async () => ({
        ok: true,
        tree,
        gate: { success: false, candidateTree: tree, runId: 'run-1', fingerprint: fp, verifiedCandidate: fullCandidate }
      }),
      receiptStoreImpl: store
    })).rejects.toThrow(/Pre-push gate result verification failed/);

    await expect(runDeliveryHookEntry({
      cwd: tmpDir,
      descriptorPath,
      input,
      argv: ['origin', 'https://github.com/owner/repo.git'],
      runPrePushImpl: async () => ({
        ok: true,
        tree,
        gate: { success: true, candidateTree: other, runId: 'run-1', fingerprint: fp, verifiedCandidate: fullCandidate }
      }),
      receiptStoreImpl: store
    })).rejects.toThrow(/Pre-push gate result verification failed/);

    await expect(runDeliveryHookEntry({
      cwd: tmpDir,
      descriptorPath,
      input,
      argv: ['origin', 'https://github.com/owner/repo.git'],
      runPrePushImpl: async () => ({
        ok: true,
        tree,
        gate: { success: true, candidateTree: tree, runId: 'wrong-run', fingerprint: fp, verifiedCandidate: fullCandidate }
      }),
      receiptStoreImpl: store
    })).rejects.toThrow(/Pre-push gate result verification failed/);

    await expect(runDeliveryHookEntry({
      cwd: tmpDir,
      descriptorPath,
      input,
      argv: ['origin', 'https://github.com/owner/repo.git'],
      runPrePushImpl: async () => ({
        ok: true,
        tree,
        gate: { success: true, candidateTree: tree, runId: 'run-1', fingerprint: '0'.repeat(64), verifiedCandidate: fullCandidate }
      }),
      receiptStoreImpl: store
    })).rejects.toThrow(/Pre-push gate result verification failed/);

    await expect(runDeliveryHookEntry({
      cwd: tmpDir,
      descriptorPath,
      input,
      argv: ['origin', 'https://github.com/owner/repo.git'],
      runPrePushImpl: async () => ({
        ok: true,
        tree,
        gate: { success: true, candidateTree: tree, runId: 'run-1', fingerprint: fp }
      }),
      receiptStoreImpl: store
    })).rejects.toThrow(/Pre-push gate result verification failed/);
  });

  test.each(IDENTITIES)(
    'verifiedCandidate missing %s identity field must fail',
    async field => {
      const input = `refs/heads/topic ${head} refs/heads/topic ${base}\n`;
      const brokenCandidate = { ...fullCandidate };
      delete brokenCandidate[field];

      await expect(runDeliveryHookEntry({
        cwd: tmpDir,
        descriptorPath,
        input,
        argv: ['origin', 'https://github.com/owner/repo.git'],
        runPrePushImpl: async () => ({
          ok: true,
          tree,
          gate: { success: true, candidateTree: tree, runId: 'run-1', fingerprint: fp, verifiedCandidate: brokenCandidate }
        }),
        receiptStoreImpl: store,
        reusableReceiptImpl: reusableReceipt
      })).rejects.toThrow();
      expect(fs.existsSync(descriptor.witnessPath)).toBe(false);
    }
  );

  test('refuses multiple ref updates (exact one required)', async () => {
    const input = `refs/heads/topic ${head} refs/heads/topic ${base}\nrefs/heads/topic2 ${head} refs/heads/topic2 ${base}\n`;
    await expect(runDeliveryHookEntry({
      cwd: tmpDir,
      descriptorPath,
      input,
      argv: ['origin', 'https://github.com/owner/repo.git'],
      receiptStoreImpl: store
    })).rejects.toThrow(/Expected exactly one Git pre-push ref update/);
  });

  test('refuses zero ref updates', async () => {
    await expect(runDeliveryHookEntry({
      cwd: tmpDir,
      descriptorPath,
      input: '',
      argv: ['origin', 'https://github.com/owner/repo.git'],
      receiptStoreImpl: store
    })).rejects.toThrow();
  });

  test('refuses zero remote old update when non-zero old is expected', async () => {
    const input = `refs/heads/topic ${head} refs/heads/topic ${'0'.repeat(40)}\n`;
    await expect(runDeliveryHookEntry({
      cwd: tmpDir,
      descriptorPath,
      input,
      argv: ['origin', 'https://github.com/owner/repo.git'],
      receiptStoreImpl: store
    })).rejects.toThrow(/Remote old OID mismatch/);
  });
});
