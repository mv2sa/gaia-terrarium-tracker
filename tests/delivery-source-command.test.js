'use strict';

const { EventEmitter, getEventListeners } = require('events');
const { PassThrough } = require('stream');
const { spawn, execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { boundedCommand, createSourceCommand, sourceEnvironment, MAX_INPUT_BYTES } = require('../scripts/delivery/source-command');
const { POLICY } = require('../scripts/local-ci/delivery-supervision');
const { terminalFailureData, attachCommandDiagnostic } = require('../scripts/delivery/source-failure-diagnostic');
function fakeChild() { const child = new EventEmitter(); child.stdin = new PassThrough(); child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.kill = jest.fn(); return child; }
const apiArgs = ['api', '--hostname', 'github.com', '--method', 'POST', 'repos/owner/repo/pulls', '--input', '-'];
const secret = 'PRIVATE title/body $(touch /NEVER)';
const input = JSON.stringify({ title: secret, body: secret, head: 'topic', base: 'master' });

describe('bounded async source transport', () => {
  it('rejects hostile diagnostic input without invoking getters, proxies, or toJSON', () => {
    const error = new Error('public fallback');
    let accesses = 0;
    const hostile = Object.defineProperty({}, 'commandStop', { get() { accesses++; throw new Error('CANARY'); } });
    attachCommandDiagnostic(error, hostile);
    attachCommandDiagnostic(error, new Proxy({}, { ownKeys() { accesses++; throw new Error('CANARY'); } }));
    const poisoned = { commandStop: 'timeout', commandClose: 'seen', toJSON() { accesses++; throw new Error('CANARY'); } };
    attachCommandDiagnostic(error, poisoned);
    expect(terminalFailureData(error, 'effect')).toMatchObject({
      diagnosticVersion: 1, failureBoundary: 'effect'
    });
    expect(accesses).toBe(0);
  });
  it('keeps only the first stop trigger and projects closed primitive diagnostics', async () => {
    const child = fakeChild();
    const promise = boundedCommand('/usr/bin/test', [], { spawnImpl: () => child, timeoutMs: 1000, termMs: 5, killMs: 5, maxBytes: 10 });
    child.stdout.emit('data', Buffer.alloc(11));
    child.emit('close', 0, null);
    await expect(promise).rejects.toMatchObject({ stdout: '' });
    await promise.catch(error => {
      expect(terminalFailureData(error, 'effect')).toMatchObject({
        diagnosticVersion: 1, failureBoundary: 'effect', commandStop: 'stdout-limit',
        commandClose: 'seen', commandExitCode: 0
      });
      expect(JSON.stringify(terminalFailureData(error, 'effect'))).not.toContain(secret);
    });
  });
  it.each(['coalesced', 'split'])('classifies stderr byte limit independently without retaining canaries: %s', async mode => {
    const child = fakeChild();
    const canary = 'PRIVATE_STDERR', bytes = Buffer.from(canary);
    const chunks = mode === 'split' ? [3, 4, bytes.length - 7] : [bytes.length];
    const pending = boundedCommand('/usr/bin/test', [], { spawnImpl: () => child, timeoutMs: 1000,
      termMs: 5, killMs: 5, maxBytes: 10 }).catch(value => value);
    let offset = 0;
    for (const size of chunks) {
      child.stderr.emit('data', bytes.subarray(offset, offset + size));
      offset += size;
    }
    child.emit('close', 0, null);
    const error = await pending;
    expect(terminalFailureData(error, 'effect')).toMatchObject({
      commandStop: 'stderr-limit', commandClose: 'seen', commandExitCode: 0
    });
    expect(JSON.stringify(terminalFailureData(error, 'effect'))).not.toContain('PRIVATE');
    expect(JSON.stringify(error)).not.toContain('PRIVATE');
  });
  it('awaits drained close, not exit, and accepts buffered stdout', async () => {
    const child = fakeChild(), spawnImpl = jest.fn(() => child), controller = new AbortController();
    let settled = false;
    const pending = boundedCommand('/usr/bin/git', ['ls-remote', 'origin'], {
      spawnImpl, cwd: '/repo', env: sourceEnvironment(), signal: controller.signal
    })
      .then(value => { settled = true; return value; });
    child.emit('exit', 0); await Promise.resolve(); expect(settled).toBe(false);
    child.stdout.write('head\n'); child.emit('close', 0, null);
    expect(await pending).toBe('head');
    const killsAfterClose = child.kill.mock.calls.length;
    expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
    controller.abort();
    expect(child.kill).toHaveBeenCalledTimes(killsAfterClose);
    expect(spawnImpl.mock.calls[0][2]).toMatchObject({ shell: false, stdio: ['ignore', 'pipe', 'pipe'] });
  });
  it.each(['timeout', 'abort', 'output', 'error'])('rejects late success after %s and escalates TERM/KILL', async kind => {
    jest.useFakeTimers();
    const child = fakeChild(), controller = new AbortController();
    const pending = boundedCommand('/usr/bin/git', ['push'], { spawnImpl: () => child, signal: controller.signal,
      timeoutMs: 10, termMs: 5, killMs: 5, maxBytes: 4 });
    const rejected = pending.catch(error => error);
    if (kind === 'timeout') jest.advanceTimersByTime(10);
    if (kind === 'abort') controller.abort();
    if (kind === 'output') child.stdout.write('12345');
    if (kind === 'error') child.emit('error', new Error('private'));
    expect(child.kill).toHaveBeenCalledWith('SIGTERM');
    jest.advanceTimersByTime(5); expect(child.kill).toHaveBeenCalledWith('SIGKILL');
    child.emit('close', 0, null);
    const error = await rejected;
    const facts = terminalFailureData(error, 'effect');
    expect(facts.commandStop).toBe(({ timeout: 'timeout', abort: 'abort', output: 'stdout-limit', error: 'spawn-error' })[kind]);
    expect(facts).toMatchObject({ commandClose: 'seen', commandExitCode: 0 });
    jest.useRealTimers();
  });
  it('reports unknown when no close follows escalation', async () => {
    jest.useFakeTimers(); const child = fakeChild();
    const pending = boundedCommand('/usr/bin/git', ['push'], { spawnImpl: () => child, timeoutMs: 1, termMs: 1, killMs: 1 });
    const rejected = pending.catch(error => error);
    jest.advanceTimersByTime(3);
    const error = await rejected;
    expect(terminalFailureData(error, 'effect')).toMatchObject({ commandStop: 'timeout', commandClose: 'unconfirmed' });
    jest.useRealTimers();
  });
  it('records a native allowlisted signal only when child close observes it', async () => {
    const child = fakeChild();
    const pending = boundedCommand('/usr/bin/test', [], { spawnImpl: () => child });
    child.emit('close', null, 'SIGTERM');
    const error = await pending.catch(value => value);
    expect(terminalFailureData(error, 'effect')).toMatchObject({
      commandStop: 'none', commandClose: 'seen', commandSignal: 'SIGTERM'
    });
  });
  it.each(['stdout', 'stderr'])('records the %s stream error without retaining its message', async stream => {
    const child = fakeChild();
    const pending = boundedCommand('/usr/bin/test', [], { spawnImpl: () => child, termMs: 5, killMs: 5 });
    child[stream].emit('error', new Error('STREAM_CANARY'));
    child.emit('close', 0, null);
    const error = await pending.catch(value => value);
    expect(terminalFailureData(error, 'effect')).toMatchObject({
      commandStop: `${stream}-error`, commandClose: 'seen', commandExitCode: 0
    });
    expect(JSON.stringify(error)).not.toContain('STREAM_CANARY');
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
  it('fetches only an exact immutable SHA with ref and FETCH_HEAD side effects disabled', async () => {
    const runImpl = jest.fn(async () => 'ok');
    const adapter = createSourceCommand({ cwd: '/repo', home: '/home', runImpl });
    const sha = 'a'.repeat(40);
    await adapter.fetchObject(sha);
    expect(runImpl).toHaveBeenCalledWith('/usr/bin/git', [
      '-c', 'core.hooksPath=/dev/null', '-c', 'gc.auto=0', 'fetch', '--no-tags', '--no-prune',
      '--no-write-fetch-head', '--no-recurse-submodules', '--no-auto-maintenance', '--refmap=', 'origin', sha
    ], expect.objectContaining({ timeoutMs: POLICY.networkMs, env: expect.objectContaining({ HOME: '/home' }) }));
    for (const bad of ['refs/heads/main', `${sha}:refs/heads/x`, 'A'.repeat(40), 'a'.repeat(39)]) {
      await expect(adapter.fetchObject(bad)).rejects.toThrow();
    }
    expect(runImpl).toHaveBeenCalledTimes(1);
  });
  it('retrieves a bare-remote object without pruning tracking refs, fetching tags or changing FETCH_HEAD', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'source-object-fetch-'));
    fs.chmodSync(root, 0o700);
    const seed = path.join(root, 'seed'), remote = path.join(root, 'remote.git'), local = path.join(root, 'local');
    const env = { PATH: '/usr/bin:/bin', HOME: root, LC_ALL: 'C', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_AUTHOR_NAME: 'Marcos Santanna', GIT_COMMITTER_NAME: 'Marcos Santanna',
      GIT_AUTHOR_EMAIL: '2573094+mv2sa@users.noreply.github.com', GIT_COMMITTER_EMAIL: '2573094+mv2sa@users.noreply.github.com' };
    const git = (cwd, ...args) => execFileSync('/usr/bin/git', ['-c', 'core.hooksPath=/dev/null', ...args],
      { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
    try {
      fs.mkdirSync(seed, { mode: 0o700 });
      git(seed, 'init', '-b', 'master');
      fs.writeFileSync(path.join(seed, 'source.txt'), 'base\n');
      git(seed, 'add', 'source.txt'); git(seed, 'commit', '-m', 'base');
      git(root, 'clone', '--bare', seed, remote);
      git(root, 'clone', `file://${remote}`, local);
      const base = git(local, 'rev-parse', 'HEAD');
      git(local, 'update-ref', 'refs/remotes/origin/keep', base);
      git(local, 'config', 'fetch.prune', 'true');
      git(local, 'config', 'remote.origin.tagOpt', '--tags');
      fs.writeFileSync(path.join(seed, 'source.txt'), 'next\n');
      git(seed, 'commit', '-am', 'next');
      const sha = git(seed, 'rev-parse', 'HEAD');
      git(seed, 'push', remote, 'HEAD:refs/heads/master');
      git(remote, 'tag', 'must-not-fetch', sha);
      const tracking = git(local, 'for-each-ref', '--format=%(refname) %(objectname)', 'refs/remotes/');
      const fetchHead = path.join(local, '.git/FETCH_HEAD');
      fs.writeFileSync(fetchHead, 'preserve-fetch-head\n');
      await createSourceCommand({ cwd: local, home: root }).fetchObject(sha);
      expect(git(local, 'cat-file', '-t', sha)).toBe('commit');
      expect(git(local, 'for-each-ref', '--format=%(refname) %(objectname)', 'refs/remotes/')).toBe(tracking);
      expect(git(local, 'for-each-ref', 'refs/tags/')).toBe('');
      expect(fs.readFileSync(fetchHead, 'utf8')).toBe('preserve-fetch-head\n');
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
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
    expect(terminalFailureData(error, 'effect').commandStop).toBe(
      kind === 'premature-close' ? 'input-incomplete' : 'input-error'
    );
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
