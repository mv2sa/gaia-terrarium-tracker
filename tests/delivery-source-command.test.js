'use strict';

const { EventEmitter } = require('events');
const { PassThrough } = require('stream');
const { spawn } = require('child_process');
const crypto = require('crypto');
const { boundedCommand, createSourceCommand, sourceEnvironment, MAX_INPUT_BYTES } = require('../scripts/delivery/source-command');
const { POLICY } = require('../scripts/local-ci/delivery-supervision');
function fakeChild() { const child = new EventEmitter(); child.stdin = new PassThrough(); child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.kill = jest.fn(); return child; }
const apiArgs = ['api', '--hostname', 'github.com', '--method', 'POST', 'repos/owner/repo/pulls', '--input', '-'];
const secret = 'PRIVATE title/body $(touch /NEVER)';
const input = JSON.stringify({ title: secret, body: secret, head: 'topic', base: 'master' });

describe('bounded async source transport', () => {
  it('awaits drained close, not exit, and accepts buffered stdout', async () => {
    const child = fakeChild(), spawnImpl = jest.fn(() => child);
    let settled = false;
    const pending = boundedCommand('/usr/bin/git', ['ls-remote', 'origin'], { spawnImpl, cwd: '/repo', env: sourceEnvironment() })
      .then(value => { settled = true; return value; });
    child.emit('exit', 0); await Promise.resolve(); expect(settled).toBe(false);
    child.stdout.write('head\n'); child.emit('close', 0, null);
    expect(await pending).toBe('head');
    expect(spawnImpl.mock.calls[0][2]).toMatchObject({ shell: false, stdio: ['ignore', 'pipe', 'pipe'] });
  });
  it.each(['timeout', 'abort', 'output', 'error'])('rejects late success after %s and escalates TERM/KILL', async kind => {
    jest.useFakeTimers();
    const child = fakeChild(), controller = new AbortController();
    const pending = boundedCommand('/usr/bin/git', ['push'], { spawnImpl: () => child, signal: controller.signal,
      timeoutMs: 10, termMs: 5, killMs: 5, maxBytes: 4 });
    const rejected = expect(pending).rejects.toMatchObject({ cleanup: 'unknown' });
    if (kind === 'timeout') jest.advanceTimersByTime(10);
    if (kind === 'abort') controller.abort();
    if (kind === 'output') child.stdout.write('12345');
    if (kind === 'error') child.emit('error', new Error('private'));
    expect(child.kill).toHaveBeenCalledWith('SIGTERM');
    jest.advanceTimersByTime(5); expect(child.kill).toHaveBeenCalledWith('SIGKILL');
    child.emit('close', 0, null); await rejected; jest.useRealTimers();
  });
  it('reports unknown when no close follows escalation', async () => {
    jest.useFakeTimers(); const child = fakeChild();
    const pending = boundedCommand('/usr/bin/git', ['push'], { spawnImpl: () => child, timeoutMs: 1, termMs: 1, killMs: 1 });
    const rejected = expect(pending).rejects.toMatchObject({ cleanup: 'unknown' });
    jest.advanceTimersByTime(3); await rejected; jest.useRealTimers();
  });
  it('uses fixed verified tools and separate push/runtime budgets, never arbitrary environment', async () => {
    const runImpl = jest.fn(async () => 'ok'), verify = jest.fn(() => '/trusted/gh');
    const control = { socket: '/private/control.sock', token: 'a'.repeat(64) };
    const adapter = createSourceCommand({ cwd: '/repo', home: '/home', control, designReviewed: '1', runImpl, resolveGithubCliImpl: () => ({ verify }) });
    await adapter.git(['push', 'origin']); await adapter.git(['ls-remote', 'origin']); await adapter.gh(['api', '/endpoint']);
    expect(runImpl.mock.calls[0]).toEqual(['/usr/bin/git', ['push', 'origin'], expect.objectContaining({ timeoutMs: POLICY.pushMs,
      env: expect.objectContaining({ DELIVERY_CONTROL_TOKEN: control.token, DESIGN_REVIEWED: '1' }) })]);
    expect(runImpl.mock.calls[1][2].timeoutMs).toBe(POLICY.networkMs);
    expect(runImpl.mock.calls[2][0]).toBe('/trusted/gh');
    expect(runImpl.mock.calls[2][2].env).not.toHaveProperty('DELIVERY_CONTROL_TOKEN');
    expect(sourceEnvironment()).not.toHaveProperty('NODE_OPTIONS');
    expect(sourceEnvironment({ designReviewed: true })).toMatchObject({ DESIGN_REVIEWED: '1' });
    expect(sourceEnvironment()).not.toHaveProperty('DESIGN_REVIEWED');
    await expect(adapter.git(['config', '--global'])).rejects.toThrow();
    expect(POLICY.validateMs).toBeGreaterThan(50 * 60000);
  });
  it('accepts command-scoped core.hooksPath only for push, rejecting other options or commands', async () => {
    const runImpl = jest.fn(async () => 'ok');
    const adapter = createSourceCommand({ cwd: '/repo', home: '/home', runImpl });
    await expect(adapter.git(['-c', 'core.hooksPath=/private/hooks', 'push', 'origin', 'HEAD:refs/heads/topic'])).resolves.toBe('ok');
    expect(runImpl).toHaveBeenCalledWith('/usr/bin/git', ['-c', 'core.hooksPath=/private/hooks', 'push', 'origin', 'HEAD:refs/heads/topic'],
      expect.objectContaining({ timeoutMs: POLICY.pushMs }));
    await expect(adapter.git(['-c', 'core.hooksPath=/private/hooks', 'checkout', 'master'])).rejects.toThrow();
    await expect(adapter.git(['-c', 'user.name=evil', 'push', 'origin'])).rejects.toThrow();
    await expect(adapter.git(['-c', 'core.hooksPath=', 'push', 'origin'])).rejects.toThrow();
    await expect(adapter.git(['-c', 'core.hooksPath=/private\0/hooks', 'push', 'origin'])).rejects.toThrow();
  });
  it('does not invoke a command for an already aborted signal', async () => {
    const controller = new AbortController(); controller.abort(); const spawnImpl = jest.fn();
    await expect(boundedCommand('/usr/bin/git', ['push'], { signal: controller.signal, spawnImpl })).rejects.toThrow();
    expect(spawnImpl).not.toHaveBeenCalled();
  });

  it('sends private JSON only through piped stdin, closes it and waits for drained child close', async () => {
    const child = fakeChild(), chunks = [], spawnImpl = jest.fn(() => child);
    child.stdin.on('data', chunk => chunks.push(chunk));
    const pending = boundedCommand('/trusted/gh', apiArgs, { input, spawnImpl, env: sourceEnvironment() });
    await new Promise(resolve => child.stdin.writableFinished ? resolve() : child.stdin.once('finish', resolve));
    expect(Buffer.concat(chunks).toString()).toBe(input); expect(child.stdin.writableEnded).toBe(true);
    expect(spawnImpl.mock.calls[0][2].stdio).toEqual(['pipe', 'pipe', 'pipe']);
    expect(JSON.stringify(spawnImpl.mock.calls[0])).not.toContain(secret);
    child.stdout.write('{"number":4}'); child.emit('close', 0, null);
    expect(await pending).toBe('{"number":4}');
    child.stdin.emit('error', new Error(secret)); expect(child.kill).not.toHaveBeenCalled();
  });

  it.each(['epipe', 'end-throw', 'end-callback', 'premature-close'])('rejects late success after stdin %s without exposing input or errors', async kind => {
    const child = fakeChild();
    if (kind === 'end-throw') child.stdin.end = () => { throw new Error(secret); };
    if (kind === 'end-callback') child.stdin.end = (bytes, encoding, callback) => callback(new Error(secret));
    const pending = boundedCommand('/trusted/gh', apiArgs, { input, spawnImpl: () => child });
    const rejected = pending.catch(error => error);
    child.stdout.write(JSON.stringify({ status: 403, message: secret, body: secret }));
    if (kind === 'epipe') child.stdin.emit('error', Object.assign(new Error(secret), { code: 'EPIPE' }));
    if (kind === 'premature-close') child.stdin.emit('close');
    expect(child.kill).toHaveBeenCalledWith('SIGTERM');
    child.emit('close', 0, null); const error = await rejected;
    expect(error).toMatchObject({ cleanup: 'unknown', stdout: '{"status":403}' });
    expect(error.message).not.toContain(secret); expect(JSON.stringify(error)).not.toContain(secret);
    expect(child.stdin.destroyed).toBe(true);
  });

  it.each(['abort', 'timeout'])('bounds %s while stdin is backpressured and waits for actual close', async kind => {
    jest.useFakeTimers();
    try {
      const child = fakeChild(), controller = new AbortController(); child.stdin.end = jest.fn();
      const pending = boundedCommand('/trusted/gh', apiArgs, { input, spawnImpl: () => child,
        signal: controller.signal, timeoutMs: 10, termMs: 5, killMs: 5 });
      const rejected = expect(pending).rejects.toMatchObject({ cleanup: 'unknown', stdout: '' });
      if (kind === 'abort') controller.abort(); else jest.advanceTimersByTime(10);
      expect(child.stdin.destroyed).toBe(true); expect(child.kill).toHaveBeenCalledWith('SIGTERM');
      jest.advanceTimersByTime(5); expect(child.kill).toHaveBeenCalledWith('SIGKILL');
      child.emit('close', 0, null); await rejected;
    } finally { jest.useRealTimers(); }
  });

  it('never accepts child success before the input pipe has finished', async () => {
    const child = fakeChild(); child.stdin.end = jest.fn();
    const pending = boundedCommand('/trusted/gh', apiArgs, { input, spawnImpl: () => child });
    const rejected = expect(pending).rejects.toMatchObject({ cleanup: 'unknown' });
    child.emit('close', 0, null); await rejected; expect(child.stdin.destroyed).toBe(true);
  });

  it.each(['SIGTERM', 'SIGKILL'])('does not leave escalation timers behind synchronous %s close', async closingSignal => {
    jest.useFakeTimers();
    try {
      const child = fakeChild(), controller = new AbortController(); child.stdin.end = jest.fn();
      child.kill.mockImplementation(sent => { if (sent === closingSignal) child.emit('close', 0, null); });
      const pending = boundedCommand('/trusted/gh', apiArgs, { input, spawnImpl: () => child, signal: controller.signal,
        timeoutMs: 100, termMs: 5, killMs: 5 });
      const rejected = expect(pending).rejects.toMatchObject({ cleanup: 'unknown' });
      controller.abort(); if (closingSignal === 'SIGKILL') jest.advanceTimersByTime(5);
      await rejected; expect(jest.getTimerCount()).toBe(0);
    } finally { jest.useRealTimers(); }
  });

  it('does not write stdin when cancellation occurs during child creation', async () => {
    const child = fakeChild(), controller = new AbortController(); child.stdin.end = jest.fn();
    const pending = boundedCommand('/trusted/gh', apiArgs, { input, signal: controller.signal,
      spawnImpl: () => { controller.abort(); return child; } });
    const rejected = expect(pending).rejects.toMatchObject({ cleanup: 'unknown' });
    expect(child.stdin.end).not.toHaveBeenCalled(); expect(child.kill).toHaveBeenCalledWith('SIGTERM');
    child.emit('close', 0, null); await rejected;
  });

  it.each(['non-string', 'malformed', 'array', 'null', 'scalar', 'nested', 'oversize', 'infinite'])('refuses %s JSON input before any spawn or adapter execution', async kind => {
    const invalid = { 'non-string': Buffer.from(input), malformed: '{PRIVATE', array: '[]', null: 'null',
      scalar: 'true', nested: '{"body":{}}', infinite: '{"number":1e999}' };
    const bad = kind === 'oversize' ? JSON.stringify({ body: 'x'.repeat(MAX_INPUT_BYTES) }) : invalid[kind];
    const spawnImpl = jest.fn(), runImpl = jest.fn(), verify = jest.fn(() => '/trusted/gh');
    await expect(boundedCommand('/trusted/gh', apiArgs, { input: bad, spawnImpl })).rejects.toThrow('Invalid source command.');
    const adapter = createSourceCommand({ runImpl, resolveGithubCliImpl: () => ({ verify }) });
    await expect(adapter.gh(apiArgs, { input: bad })).rejects.toThrow('Invalid source API input.');
    expect(spawnImpl).not.toHaveBeenCalled(); expect(runImpl).not.toHaveBeenCalled(); expect(verify).not.toHaveBeenCalled();
  });

  it.each(['missing-input', 'missing-flag', 'file-input', 'raw-field', 'typed-field', 'get-input', 'duplicate-method'])('refuses API %s instead of exposing fields or changing input authority', async kind => {
    const args = [...apiArgs], options = { input };
    if (kind === 'missing-input') delete options.input;
    if (kind === 'missing-flag') args.splice(-2);
    if (kind === 'file-input') args[args.length - 1] = '/private/body';
    if (kind === 'raw-field') args.push('-f', `body=${secret}`);
    if (kind === 'typed-field') args.push('--field=body=PRIVATE');
    if (kind === 'get-input') args[4] = 'GET';
    if (kind === 'duplicate-method') args.push('--method', 'GET');
    const runImpl = jest.fn(), adapter = createSourceCommand({ runImpl, resolveGithubCliImpl: () => ({ verify: () => '/trusted/gh' }) });
    await expect(adapter.gh(args, options)).rejects.toThrow(); expect(runImpl).not.toHaveBeenCalled();
  });

  it('passes JSON input separately to the verified production adapter and leaves GET unchanged', async () => {
    const runImpl = jest.fn(async () => '{"number":4}'), adapter = createSourceCommand({ runImpl,
      resolveGithubCliImpl: () => ({ verify: () => '/trusted/gh' }) });
    await adapter.gh(apiArgs, { input });
    expect(runImpl.mock.calls[0]).toEqual(['/trusted/gh', apiArgs, expect.objectContaining({ input })]);
    expect(JSON.stringify(runImpl.mock.calls[0].slice(0, 2))).not.toContain(secret);
    expect(JSON.stringify(runImpl.mock.calls[0][2].env)).not.toContain(secret);
    await adapter.gh(['api', '--method', 'GET', 'repos/owner/repo']);
    expect(runImpl.mock.calls[1][2]).not.toHaveProperty('input');
  });

  it('transports a full 1 MiB body with worst-case JSON escaping through a native pipe, never argv or environment', async () => {
    const body = secret + '\0'.repeat(1024 * 1024 - Buffer.byteLength(secret));
    const payload = JSON.stringify({ title: secret, body, head: 'topic', base: 'master' });
    expect(Buffer.byteLength(body)).toBe(1024 * 1024); expect(Buffer.byteLength(payload)).toBeLessThanOrEqual(MAX_INPUT_BYTES);
    const observed = [];
    const script = `const chunks=[]; process.stdin.on('data', c=>chunks.push(c)); process.stdin.on('end',()=>{
      const bytes=Buffer.concat(chunks); const fields=JSON.parse(bytes.toString());
      process.stdout.write(JSON.stringify({bytes:Buffer.byteLength(fields.body),digest:require('crypto').createHash('sha256').update(bytes).digest('hex')}));
    });`;
    const adapter = createSourceCommand({ resolveGithubCliImpl: () => ({ verify: () => process.execPath }),
      runImpl: (binary, args, options) => boundedCommand(binary, args, { ...options,
        spawnImpl: (executable, argv, settings) => {
          observed.push({ executable, argv, settings });
          return spawn(process.execPath, ['-e', script], settings);
        } }) });
    const result = JSON.parse(await adapter.gh(apiArgs, { input: payload }));
    expect(result).toEqual({ bytes: 1024 * 1024, digest: crypto.createHash('sha256').update(payload).digest('hex') });
    expect(observed).toHaveLength(1); expect(observed[0].argv).toEqual(apiArgs);
    expect(JSON.stringify(observed)).not.toContain(secret); expect(JSON.stringify(observed)).not.toContain('\\u0000');
    expect(observed[0].settings.stdio).toEqual(['pipe', 'pipe', 'pipe']);
  });
});
