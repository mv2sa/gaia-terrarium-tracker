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
  executeProjectCloseoutProfile,
  buildProjectCloseoutBinding,
  PROFILE_COMMANDS,
  PROFILE_COMMAND_IDS,
  PROFILE_FAILURE_RECORD_NAME
} = require('../scripts/delivery/project-closeout-profile');

const roots = [];
afterEach(() => roots.splice(0).forEach(root => fs.rmSync(root, { recursive: true, force: true })));
const digest = value => crypto.createHash('sha256').update(value).digest('hex');

test('v2 profile uses the shared signal-bound spawn factory without altering caller options', async () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'delivery-closeout-v2-profile-'));
  roots.push(cwd); fs.chmodSync(cwd, 0o700);
  const candidate = {
    head: 'a'.repeat(40), candidateTree: 'b'.repeat(40), comparisonBase: 'c'.repeat(40), fingerprint: digest('fingerprint'),
    sourceDigest: digest('source'), policyDigest: digest('policy'), checkerDigest: digest('checker'),
    dependencyDigest: digest('dependency'), toolchainDigest: digest('toolchain'), environmentDigest: digest('environment')
  };
  const binding = buildProjectCloseoutBinding({
    validationRunId: '11111111-1111-4111-8111-111111111111', qualificationId: digest('qualification'),
    repository: 'owner/repo', boot: '22222222-2222-4222-8222-222222222222', startedAt: 1,
    baseTree: 'd'.repeat(40), candidate, checkerDigest: candidate.checkerDigest
  });
  const controlledSignal = new AbortController().signal, callerSignal = new AbortController().signal;
  const callerOptions = { cwd: '/synthetic/closeout', env: { PATH: '/usr/bin:/bin' }, signal: callerSignal, stdio: 'pipe' };
  const spawnArgs = ['--fixed-profile-command'];
  const spawnedChild = { syntheticChild: true };
  spawn.mockReset(); spawn.mockReturnValue(spawnedChild);
  const spawnResults = [];
  const runCommandImpl = async (command, options) => {
    spawnResults.push(options.spawnImpl('/synthetic/closeout-bin', spawnArgs, callerOptions));
    return { id: command.id, status: 'pass', exitCode: 0, signal: null, durationMs: 1 };
  };

  const report = await executeProjectCloseoutProfile({ binding, cwd, baseEnv: { PATH: '/usr/bin:/bin' },
    signal: controlledSignal, runCommandImpl, now: () => 10 });

  expect(report.commands).toEqual([...PROFILE_COMMANDS]);
  expect(report.results).toHaveLength(PROFILE_COMMANDS.length);
  expect(spawnResults).toEqual(Array(PROFILE_COMMANDS.length).fill(spawnedChild));
  expect(spawn).toHaveBeenCalledTimes(PROFILE_COMMANDS.length);
  expect(spawn.mock.calls[0]).toEqual(['/synthetic/closeout-bin', spawnArgs, { ...callerOptions, signal: controlledSignal }]);
  expect(spawn.mock.calls[0][2].signal).toBe(controlledSignal);
  expect(spawn.mock.calls[0][2].env).toBe(callerOptions.env);
  expect(callerOptions.signal).toBe(callerSignal);
  expect(callerOptions).toEqual({ cwd: '/synthetic/closeout', env: { PATH: '/usr/bin:/bin' }, signal: callerSignal, stdio: 'pipe' });
});

test('fixed command failure retains its original error and adds only a closed diagnostic', async () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'delivery-closeout-v2-profile-failure-'));
  roots.push(cwd); fs.chmodSync(cwd, 0o700);
  const candidate = {
    head: 'a'.repeat(40), candidateTree: 'b'.repeat(40), comparisonBase: 'c'.repeat(40), fingerprint: digest('fingerprint'),
    sourceDigest: digest('source'), policyDigest: digest('policy'), checkerDigest: digest('checker'),
    dependencyDigest: digest('dependency'), toolchainDigest: digest('toolchain'), environmentDigest: digest('environment')
  };
  const binding = buildProjectCloseoutBinding({
    validationRunId: '33333333-3333-4333-8333-333333333333', qualificationId: digest('qualification'),
    repository: 'owner/repo', boot: '44444444-4444-4444-8444-444444444444', startedAt: 1,
    baseTree: 'd'.repeat(40), candidate, checkerDigest: candidate.checkerDigest
  });
  const originalBinding = process.env.EX02_PROJECT_CLOSEOUT_V2_BINDING;
  delete process.env.EX02_PROJECT_CLOSEOUT_V2_BINDING;
  try {
    let failure;
    await executeProjectCloseoutProfile({ binding, cwd, baseEnv: { PATH: '/usr/bin:/bin' }, now: () => 10,
      runCommandImpl: async command => command.id === 'check-project-docs'
        ? { id: command.id, status: 'fail', exitCode: 1, signal: null, durationMs: 10 }
        : { id: command.id, status: 'pass', exitCode: 0, signal: null, durationMs: 10 }
    }).catch(error => { failure = error; });
    expect(failure).toBeInstanceOf(Error);
    expect(failure.message).toMatch(/PROJECT_CLOSEOUT_V2_COMMAND_FAILED:check-project-docs/);
    expect(failure.failureDiagnostic).toMatchObject({
      version: 1,
      domain: 'project-closeout-v2',
      stage: 'profile-command',
      cause: 'fixed-command-failed',
      runId: binding.validationRunId,
      commandId: 'check-project-docs',
      outcome: 'nonzero',
      exitCode: 1,
      signal: null,
      cleanupCertain: false
    });
    expect(PROFILE_COMMAND_IDS).toContain(failure.failureDiagnostic.commandId);
    expect(JSON.stringify(failure)).not.toContain('failureDiagnostic');
  } finally {
    if (originalBinding === undefined) delete process.env.EX02_PROJECT_CLOSEOUT_V2_BINDING;
    else process.env.EX02_PROJECT_CLOSEOUT_V2_BINDING = originalBinding;
  }
});

test('fixed snapshot failure rejects with its original command error and retains one exclusive private record', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'delivery-closeout-v2-profile-record-'));
  roots.push(root); fs.chmodSync(root, 0o700);
  const cwd = path.join(root, 'snapshot');
  fs.mkdirSync(cwd, { mode: 0o700 });
  const candidate = {
    head: 'a'.repeat(40), candidateTree: 'b'.repeat(40), comparisonBase: 'c'.repeat(40), fingerprint: digest('fingerprint'),
    sourceDigest: digest('source'), policyDigest: digest('policy'), checkerDigest: digest('checker'),
    dependencyDigest: digest('dependency'), toolchainDigest: digest('toolchain'), environmentDigest: digest('environment')
  };
  const binding = buildProjectCloseoutBinding({
    validationRunId: '55555555-5555-4555-8555-555555555555', qualificationId: digest('qualification'),
    repository: 'owner/repo', boot: '66666666-6666-4666-8666-666666666666', startedAt: 1,
    baseTree: 'd'.repeat(40), candidate, checkerDigest: candidate.checkerDigest
  });
  const originalBinding = process.env.EX02_PROJECT_CLOSEOUT_V2_BINDING;
  const bindingPath = path.join(root, 'project-closeout-v2-binding.json');
  fs.writeFileSync(bindingPath, '{}', { flag: 'wx', mode: 0o600 });
  process.env.EX02_PROJECT_CLOSEOUT_V2_BINDING = bindingPath;
  const failurePath = path.join(root, PROFILE_FAILURE_RECORD_NAME);
  try {
    const failingRun = () => executeProjectCloseoutProfile({ binding, cwd, baseEnv: { PATH: '/usr/bin:/bin' }, now: () => 10,
      runCommandImpl: async command => command.id === 'check-project-docs'
        ? { id: command.id, status: 'fail', exitCode: 17, signal: null, durationMs: 10 }
        : { id: command.id, status: 'pass', exitCode: 0, signal: null, durationMs: 10 }
    });
    let failure;
    try { await failingRun(); } catch (error) { failure = error; }
    expect(failure).toBeInstanceOf(Error);
    expect(failure.message).toMatch(/PROJECT_CLOSEOUT_V2_COMMAND_FAILED:check-project-docs/);
    expect(failure.failureDiagnostic).toMatchObject({
      commandId: 'check-project-docs', outcome: 'nonzero', exitCode: 17, signal: null,
      runId: binding.validationRunId, cleanupCertain: false
    });
    const firstBytes = fs.readFileSync(failurePath);
    const record = JSON.parse(firstBytes.toString('utf8'));
    expect(record).toEqual(failure.failureDiagnostic);
    expect(fs.statSync(root).mode & 0o777).toBe(0o700);
    expect(fs.statSync(failurePath).mode & 0o777).toBe(0o600);
    expect(fs.statSync(failurePath).nlink).toBe(1);

    let collisionFailure;
    try { await failingRun(); } catch (error) { collisionFailure = error; }
    expect(collisionFailure).toBeInstanceOf(Error);
    expect(collisionFailure.message).toMatch(/PROJECT_CLOSEOUT_V2_COMMAND_FAILED:check-project-docs/);
    expect(fs.readFileSync(failurePath)).toEqual(firstBytes);
  } finally {
    if (originalBinding === undefined) delete process.env.EX02_PROJECT_CLOSEOUT_V2_BINDING;
    else process.env.EX02_PROJECT_CLOSEOUT_V2_BINDING = originalBinding;
  }
});

test.each([false, true])('command rejection preserves the exact primary exception with snapshot transport=%s', async snapshotMode => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'delivery-closeout-v2-profile-primary-'));
  roots.push(root); fs.chmodSync(root, 0o700);
  const cwd = path.join(root, 'snapshot');
  fs.mkdirSync(cwd, { mode: 0o700 });
  const candidate = {
    head: 'a'.repeat(40), candidateTree: 'b'.repeat(40), comparisonBase: 'c'.repeat(40), fingerprint: digest('fingerprint'),
    sourceDigest: digest('source'), policyDigest: digest('policy'), checkerDigest: digest('checker'),
    dependencyDigest: digest('dependency'), toolchainDigest: digest('toolchain'), environmentDigest: digest('environment')
  };
  const binding = buildProjectCloseoutBinding({
    validationRunId: snapshotMode ? '77777777-7777-4777-8777-777777777777' : '88888888-8888-4888-8888-888888888888',
    qualificationId: digest('qualification'), repository: 'owner/repo',
    boot: '99999999-9999-4999-8999-999999999999', startedAt: 1,
    baseTree: 'd'.repeat(40), candidate, checkerDigest: candidate.checkerDigest
  });
  const originalBinding = process.env.EX02_PROJECT_CLOSEOUT_V2_BINDING;
  const bindingPath = path.join(root, 'project-closeout-v2-binding.json');
  if (snapshotMode) {
    fs.writeFileSync(bindingPath, '{}', { flag: 'wx', mode: 0o600 });
    process.env.EX02_PROJECT_CLOSEOUT_V2_BINDING = bindingPath;
  }
  else delete process.env.EX02_PROJECT_CLOSEOUT_V2_BINDING;
  const primary = new Error('PRIVATE_PRIMARY_EXCEPTION_SENTINEL');
  try {
    let caught;
    await executeProjectCloseoutProfile({ binding, cwd, baseEnv: { PATH: '/usr/bin:/bin' }, now: () => 10,
      runCommandImpl: async command => {
        if (command.id === 'check-project-docs') throw primary;
        return { id: command.id, status: 'pass', exitCode: 0, signal: null, durationMs: 1 };
      }
    }).catch(error => { caught = error; });
    expect(caught).toBe(primary);
    expect(caught.message).toBe('PRIVATE_PRIMARY_EXCEPTION_SENTINEL');
    expect(caught.failureDiagnostic).toMatchObject({
      domain: 'project-closeout-v2', stage: 'profile-command', cause: 'unknown',
      runId: binding.validationRunId, commandId: 'check-project-docs', outcome: 'failed', cleanupCertain: false
    });
    const record = path.join(root, PROFILE_FAILURE_RECORD_NAME);
    expect(fs.existsSync(record)).toBe(snapshotMode);
    if (snapshotMode) expect(JSON.parse(fs.readFileSync(record, 'utf8'))).toEqual(caught.failureDiagnostic);
  } finally {
    if (originalBinding === undefined) delete process.env.EX02_PROJECT_CLOSEOUT_V2_BINDING;
    else process.env.EX02_PROJECT_CLOSEOUT_V2_BINDING = originalBinding;
  }
});
