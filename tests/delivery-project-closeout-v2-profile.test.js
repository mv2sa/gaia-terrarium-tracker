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
const { executeProjectCloseoutProfile, buildProjectCloseoutBinding, PROFILE_COMMANDS } = require('../scripts/delivery/project-closeout-profile');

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
