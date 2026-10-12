'use strict';

const { runCommand } = require('../scripts/local-ci/process-runner');

function makeCommand(id = 'demo') {
  return { id, run: { cmd: 'echo', args: ['hi'] } };
}

describe('local-ci process-runner', () => {
  it('spawns with stdio: inherit and the given cwd/env, never a shell string', () => {
    const spawnImpl = jest.fn(() => ({ status: 0, signal: null }));
    runCommand(makeCommand(), { env: { FOO: 'bar' }, cwd: '/repo', spawnImpl, nowImpl: () => 0 });
    expect(spawnImpl).toHaveBeenCalledWith('echo', ['hi'], { cwd: '/repo', env: { FOO: 'bar' }, stdio: 'inherit' });
  });

  it('reports status "pass" for a zero exit code', () => {
    const spawnImpl = () => ({ status: 0, signal: null });
    const result = runCommand(makeCommand('a'), { spawnImpl, nowImpl: () => 0 });
    expect(result).toMatchObject({ id: 'a', status: 'pass', exitCode: 0, signal: null });
  });

  it('reports status "fail" for a non-zero exit code', () => {
    const spawnImpl = () => ({ status: 1, signal: null });
    const result = runCommand(makeCommand('b'), { spawnImpl, nowImpl: () => 0 });
    expect(result).toMatchObject({ id: 'b', status: 'fail', exitCode: 1 });
  });

  it('reports status "error" (and preserves the error) when the process could not be spawned', () => {
    const err = new Error('ENOENT');
    const spawnImpl = () => ({ error: err, status: null, signal: null });
    const result = runCommand(makeCommand('c'), { spawnImpl, nowImpl: () => 0 });
    expect(result.status).toBe('error');
    expect(result.error).toBe(err);
  });

  it('computes durationMs from the injected clock', () => {
    let call = 0;
    const nowImpl = () => (call++ === 0 ? 1000 : 1250);
    const spawnImpl = () => ({ status: 0, signal: null });
    const result = runCommand(makeCommand(), { spawnImpl, nowImpl });
    expect(result.durationMs).toBe(250);
  });

  it('passes through a non-null signal when the process was killed', () => {
    const spawnImpl = () => ({ status: null, signal: 'SIGTERM' });
    const result = runCommand(makeCommand(), { spawnImpl, nowImpl: () => 0 });
    expect(result.signal).toBe('SIGTERM');
  });
});
