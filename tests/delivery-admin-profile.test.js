'use strict';

jest.mock('child_process', () => {
  const actual = jest.requireActual('child_process');
  return { ...actual, spawn: jest.fn() };
});

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const {
  ADMIN_CLASSES,
  ADMIN_SNAPSHOT_MODES,
  RELEASE_TEST_FILES,
  adminProfileCommands,
  adminProfileCommandTokens,
  adminSnapshotMode,
  buildAdminProfileBinding,
  validateAdminProfileBinding,
  validateAdminProfileReport,
  executeAdminProfile,
  signalBoundSpawn
} = require('../scripts/local-ci/admin-profile');

const digest = value => crypto.createHash('sha256').update(value).digest('hex');
const candidate = {
  head: '1'.repeat(40), candidateTree: '2'.repeat(40), comparisonBase: '3'.repeat(40),
  fingerprint: digest('fingerprint'), sourceDigest: digest('source'), policyDigest: digest('policy'),
  dependencyDigest: digest('dependencies'), toolchainDigest: digest('toolchain'),
  environmentDigest: digest('environment')
};

function bindingFor(acceptanceClass = 'project-closeout-v1') {
  return buildAdminProfileBinding({
    acceptanceClass,
    anchorId: 'a'.repeat(64),
    validationRunId: crypto.randomUUID(),
    rootReceiptSha256: 'b'.repeat(64),
    boot: crypto.randomUUID(),
    startedAt: Date.now(),
    candidate
  });
}

function successfulReport(binding) {
  const tokens = adminProfileCommandTokens(binding.acceptanceClass);
  return {
    acceptanceClass: binding.acceptanceClass,
    commands: [...tokens],
    results: tokens.map(id => ({ id, status: 'pass', exitCode: 0, signal: null, durationMs: 15 })),
    wallTimeMs: tokens.length * 15,
    fullRun: false,
    receiptPublished: false,
    authority: false
  };
}

describe('delivery-admin-profile', () => {
  test('exposes the two closed snapshot modes and exact check inventories', () => {
    expect(ADMIN_CLASSES).toEqual(['release-reservation-v1', 'project-closeout-v1']);
    expect(ADMIN_SNAPSHOT_MODES).toEqual({
      'release-reservation-v1': 'admin-release-reservation-v1',
      'project-closeout-v1': 'admin-project-closeout-v1'
    });
    expect(adminSnapshotMode('release-reservation-v1')).toBe('admin-release-reservation-v1');
    expect(adminSnapshotMode('project-closeout-v1')).toBe('admin-project-closeout-v1');
    expect(() => adminSnapshotMode('all')).toThrow(/Unknown administrative acceptance class/);

    expect(adminProfileCommands('release-reservation-v1').map(item => item.id)).toEqual([
      'check-whitespace', 'check-commit-context', 'check-schema-versions',
      'check-release-dry-run-parity', 'check-evergreen-rename', 'check-project-docs',
      'check-docs-size', 'admin-release-tests'
    ]);
    expect(RELEASE_TEST_FILES).toEqual([
      'tests/release-ledger.test.js', 'tests/release-ledger-formatting.test.js',
      'tests/reserve-release-id.test.js', 'tests/release-source.test.js',
      'tests/delivery-release.test.js', 'tests/delivery-cli-release.test.js'
    ]);
    expect(adminProfileCommands('project-closeout-v1').map(item => item.id)).toEqual([
      'check-whitespace', 'check-commit-context', 'check-project-docs',
      'check-docs-size', 'check-evergreen-rename', 'lint-md'
    ]);
    for (const commands of [adminProfileCommands('release-reservation-v1'), adminProfileCommands('project-closeout-v1')]) {
      expect(commands.map(item => item.id)).not.toContain('test');
      expect(commands.map(item => item.id)).not.toContain('test-smoke');
      expect(commands.map(item => item.id)).not.toContain('test-visual');
    }
  });

  test('builds a candidate-bound profile token and rejects changes to class, mode or components', () => {
    const binding = bindingFor('release-reservation-v1');
    expect(binding.mode).toBe('admin-release-reservation-v1');
    expect(binding.commands).toEqual(adminProfileCommandTokens('release-reservation-v1'));
    expect(validateAdminProfileBinding(binding, { acceptanceClass: 'release-reservation-v1', candidate })).toBe(true);
    expect(() => validateAdminProfileBinding({ ...binding, mode: 'run' }, {
      acceptanceClass: 'release-reservation-v1', candidate
    })).toThrow(/does not match/);
    expect(() => validateAdminProfileBinding({ ...binding,
      componentDigests: { ...binding.componentDigests, toolchainDigest: 'f'.repeat(64) }
    }, { acceptanceClass: 'release-reservation-v1', candidate })).toThrow(/component binding/);
  });

  test('signalBoundSpawn preserves executable, args, and caller options while replacing untrusted signal', () => {
    spawn.mockReset();
    const controlledSignal = new AbortController().signal;
    const untrustedSignal = new AbortController().signal;
    const child = { syntheticChild: true };
    const args = ['--fixed-argument', 'value'];
    const options = { cwd: '/synthetic/worktree', env: { PATH: '/usr/bin:/bin' }, signal: untrustedSignal, stdio: 'pipe' };
    const original = { ...options, env: options.env };
    spawn.mockReturnValue(child);

    expect(signalBoundSpawn(controlledSignal)('/synthetic/node', args, options)).toBe(child);
    expect(spawn).toHaveBeenCalledTimes(1);
    expect(spawn).toHaveBeenCalledWith('/synthetic/node', args, { ...options, signal: controlledSignal });
    const received = spawn.mock.calls[0][2];
    expect(received.signal).toBe(controlledSignal);
    expect(received.env).toBe(options.env);
    expect(options).toEqual(original);
    expect(options.signal).toBe(untrustedSignal);
  });

  test('validates every successful ordered outcome and refuses incomplete or failed profiles', () => {
    const binding = bindingFor();
    const report = successfulReport(binding);
    expect(validateAdminProfileReport(report, binding)).toBe(true);
    const cases = [
      value => { value.results.pop(); },
      value => { value.results.reverse(); },
      value => { value.results[1].id = value.results[0].id; },
      value => { value.results[0].status = 'fail'; },
      value => { value.results[0].signal = 'SIGTERM'; },
      value => { value.results[0].exitCode = 1; },
      value => { value.results[0].durationMs = -1; }
    ];
    for (const mutate of cases) {
      const bad = structuredClone(report);
      mutate(bad);
      expect(() => validateAdminProfileReport(bad, binding)).toThrow(/incomplete|outcome|result|successful/);
    }
  });

  describe('executeAdminProfile (runner-only API)', () => {
    let cwd;
    beforeEach(() => {
      cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'admin-profile-test-'));
      fs.chmodSync(cwd, 0o700);
    });
    afterEach(() => { if (cwd) fs.rmSync(cwd, { recursive: true, force: true }); });

    test('executes only bound fixed commands and retains ordered exit outcomes', async () => {
      const binding = bindingFor();
      const executed = [];
      const controlledSignal = new AbortController().signal, callerSignal = new AbortController().signal;
      const callerOptions = { cwd: '/synthetic/admin', env: { PATH: '/usr/bin:/bin' }, signal: callerSignal, stdio: 'pipe' };
      const spawnedChild = { syntheticChild: true };
      spawn.mockReset(); spawn.mockReturnValue(spawnedChild);
      const spawnResults = [];
      const runCommandImpl = async (command, options) => {
        executed.push(command.id);
        spawnResults.push(options.spawnImpl('/synthetic/admin-bin', ['--command', command.id], callerOptions));
        return { id: command.id, status: 'pass', exitCode: 0, signal: null, durationMs: 9 };
      };
      const report = await executeAdminProfile({ binding, cwd, baseEnv: { PATH: '/usr/bin:/bin' }, signal: controlledSignal, runCommandImpl });
      expect(executed).toEqual(adminProfileCommands(binding.acceptanceClass).map(command => command.id));
      expect(spawnResults).toEqual(Array(executed.length).fill(spawnedChild));
      expect(spawn).toHaveBeenCalledTimes(executed.length);
      expect(spawn.mock.calls[0]).toEqual(['/synthetic/admin-bin', ['--command', executed[0]], { ...callerOptions, signal: controlledSignal }]);
      expect(callerOptions.signal).not.toBe(controlledSignal);
      expect(callerOptions.env).toEqual({ PATH: '/usr/bin:/bin' });
      expect(report.results).toEqual(successfulReport(binding).results.map(result => ({ ...result, durationMs: 9 })));
      expect(report.fullRun).toBe(false);
      expect(report.receiptPublished).toBe(false);
      expect(report.authority).toBe(false);
    });

    test('refuses direct unbound execution and stops on a failed or signalled command', async () => {
      await expect(executeAdminProfile({ acceptanceClass: 'project-closeout-v1', cwd,
        runCommandImpl: async () => ({}) })).rejects.toThrow(/binding|Unknown administrative acceptance class/);
      const binding = bindingFor();
      const runCommandImpl = async command => command.id === 'check-project-docs'
        ? { id: command.id, status: 'fail', exitCode: 1, signal: null, durationMs: 10 }
        : { id: command.id, status: 'pass', exitCode: 0, signal: null, durationMs: 10 };
      await expect(executeAdminProfile({ binding, cwd, baseEnv: { PATH: '/usr/bin:/bin' }, runCommandImpl }))
        .rejects.toThrow(/ADMIN_COMMAND_FAILED: check-project-docs/);
    });
  });
});
