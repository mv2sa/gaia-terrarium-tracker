'use strict';

const { EventEmitter } = require('events');
const childProcess = require('child_process');
const { setup, validate, sourceFactory } = require('../scripts/delivery/cli-process');

describe('delivery fixed child boundaries', () => {
  afterEach(() => jest.restoreAllMocks());
  it('setup applies restrictive umask only inside a fixed child, suppressing all output', () => {
    const spawn = jest.spyOn(childProcess, 'spawnSync').mockReturnValue({ status: 0 });
    const umask = jest.spyOn(process, 'umask');
    expect(setup({ cwd: '/checkout', 'node-distribution': '/node archive', shellcheck: '/lint' })).toEqual({ ok: true });
    expect(spawn).toHaveBeenCalledWith('/bin/sh', ['-c', 'umask 077; exec "$@"', 'delivery-setup', process.execPath,
      expect.stringContaining('toolset-prepare.js'), '--node-distribution', '/node archive', '--shellcheck', '/lint'],
    expect.objectContaining({ cwd: '/checkout', stdio: 'ignore', shell: false }));
    expect(umask).not.toHaveBeenCalled();
    const env = spawn.mock.calls[0][2].env;
    expect(env).not.toHaveProperty('NODE_OPTIONS'); expect(env).not.toHaveProperty('TOKEN');
  });
  it.each([{ status: 2 }, { status: null, signal: 'SIGTERM' }, { status: 0, error: new Error('SECRET') }])('setup does not claim success for child failure', result => {
    jest.spyOn(childProcess, 'spawnSync').mockReturnValue(result);
    expect(setup({ cwd: '/checkout', 'node-distribution': '/node' })).toEqual({ ok: false });
  });
  it('drains a buffered worker result after exit before deciding at close', async () => {
    const child = new EventEmitter(); child.send = jest.fn();
    jest.spyOn(childProcess, 'fork').mockReturnValue(child);
    let settled = false;
    const pending = validate({ cwd: '/checkout' }).then(value => { settled = true; return value; });
    child.emit('exit', 0, null);
    await Promise.resolve();
    expect(settled).toBe(false);
    child.emit('message', { ok: true, runId: 'retained-run' });
    child.emit('close', 0, null);
    expect(await pending).toEqual({ ok: true, runId: 'retained-run' });
  });
  it('validation waits for drained terminal close even after an IPC success message', async () => {
    const child = new EventEmitter(); child.send = jest.fn();
    const fork = jest.spyOn(childProcess, 'fork').mockReturnValue(child);
    let settled = false;
    const pending = validate({ cwd: '/checkout', force: true, scratchParent: '/scratch' }).then(value => { settled = true; return value; });
    child.emit('message', { ok: true, candidateTree: 'tree' });
    await Promise.resolve(); expect(settled).toBe(false);
    child.emit('exit', 0, null);
    await Promise.resolve(); expect(settled).toBe(false);
    child.emit('close', 0, null);
    expect(await pending).toEqual({ ok: true, candidateTree: 'tree' });
    expect(child.send).toHaveBeenCalledWith({ action: 'validate', options: { cwd: '/checkout', force: true, scratchParent: '/scratch' }, method: undefined });
    expect(fork).toHaveBeenCalledWith(expect.stringContaining('cli-worker.js'), [], expect.objectContaining({ execArgv: [], stdio: ['ignore', 'ignore', 'ignore', 'ipc'] }));
  });
  it.each(['nonzero', 'signal', 'missing', 'duplicate', 'error'])('validation fails safely on %s terminal protocol', async kind => {
    const child = new EventEmitter(); child.send = jest.fn();
    jest.spyOn(childProcess, 'fork').mockReturnValue(child);
    const pending = validate({ cwd: '/checkout' });
    if (kind !== 'missing') child.emit('message', { ok: true });
    if (kind === 'duplicate') child.emit('message', { ok: true });
    if (kind === 'error') child.emit('error', new Error('SECRET'));
    else child.emit('close', kind === 'nonzero' ? 1 : 0, kind === 'signal' ? 'SIGTERM' : null);
    expect(await pending).toEqual({ ok: false });
  });
  it('source operations use the fixed worker so coordinator child logs never pollute JSON', async () => {
    const child = new EventEmitter(); child.send = jest.fn();
    jest.spyOn(childProcess, 'fork').mockReturnValue(child);
    const pending = sourceFactory({ cwd: '/checkout' }).push({ pin: { head: 'head' } });
    expect(child.send).toHaveBeenCalledWith({ action: 'source', method: 'push', options: { cwd: '/checkout', pin: { head: 'head' } } });
    child.emit('message', { ok: true, pushed: true }); child.emit('close', 0, null);
    expect(await pending).toEqual({ ok: true, pushed: true });
  });
  it('retains a terminal failed source result for fixed-category sanitization by the CLI', async () => {
    const child = new EventEmitter(); child.send = jest.fn();
    jest.spyOn(childProcess, 'fork').mockReturnValue(child);
    const pending = sourceFactory({ cwd: '/checkout' }).merge({ pin: { head: 'head' } });
    child.emit('message', { ok: false, error: { category: 'review' } }); child.emit('close', 1, null);
    expect(await pending).toEqual({ ok: false, error: { category: 'review' } });
  });
  it('actual worker strips raw failed gate diagnostics before IPC publication', async () => {
    let listener;
    const once = process.once, priorSend = process.send, priorDisconnect = process.disconnect, priorExit = process.exitCode;
    const ensureFullGate = jest.fn(async () => ({ success: false, error: 'SECRET gate stack', stdout: 'SECRET',
      drift: ['toolchain', 'SECRET'], receiptDrift: ['environment-policy', 'PRIVATE TOKEN'] }));
    jest.spyOn(process, 'once').mockImplementation(function (event, callback) {
      if (event === 'message') { listener = callback; return this; }
      return once.call(this, event, callback);
    });
    process.send = jest.fn((value, callback) => { callback(); return true; });
    process.disconnect = jest.fn();
    try {
      jest.isolateModules(() => {
        jest.doMock('../scripts/local-ci/full-gate', () => ({ ensureFullGate }));
        require('../scripts/delivery/cli-worker');
      });
      const options = { cwd: '/checkout', force: false };
      await listener({ action: 'validate', options });
      expect(ensureFullGate).toHaveBeenCalledWith(options);
      expect(process.send).toHaveBeenCalledWith({ ok: false,
        coordinatorStatus: 'failed', drift: ['toolchain'], receiptDrift: ['environment-policy'] }, expect.any(Function));
      expect(JSON.stringify(process.send.mock.calls)).not.toContain('SECRET');
      expect(process.exitCode).toBe(1);
    } finally {
      jest.dontMock('../scripts/local-ci/full-gate');
      if (priorSend === undefined) delete process.send; else process.send = priorSend;
      if (priorDisconnect === undefined) delete process.disconnect; else process.disconnect = priorDisconnect;
      process.exitCode = priorExit;
    }
  });
});
