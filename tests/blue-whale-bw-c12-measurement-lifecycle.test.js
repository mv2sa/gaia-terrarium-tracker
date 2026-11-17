'use strict';

const { PassThrough } = require('node:stream');
const { fixture, stat, BIN, SOURCE, SPOOL, REPO, PID, NATIVE_PID } = require('./helpers/blue-whale-c12-measurement-fixture');
const { boundedFrame } = require('./helpers/blue-whale-c12-measurement');

const nativeId = 'a'.repeat(64);
const environment = Object.freeze({ PATH: '/usr/bin:/bin', LANG: 'C', LC_ALL: 'C' });
const commandArgs = ['check', '--repo', REPO];

function launch(state, change = {}, options = {}) {
  const lane = state.make(change);
  const child = lane.spawn(BIN, commandArgs, { cwd: SOURCE, env: environment, ...options });
  child.stdout.resume(); child.stderr.resume();
  const close = new Promise(resolve => child.once('close', (code, signal) => resolve({ code, signal })));
  return { lane, child, close };
}

function frames(change = {}, start = {}) {
  return Buffer.from(`${JSON.stringify({ type: 'started', pid: NATIVE_PID, ...start })}\n` +
    `${JSON.stringify({ type: 'completed', pid: NATIVE_PID, exitCode: 0, signal: null,
      rssBytes: 64 * 1024 * 1024, userCpuUs: 100, systemCpuUs: 20, ...change })}\n`);
}

describe('C12 measured spawn public lifecycle', () => {
  test('settles survivors even when the completion protocol is malformed', async () => {
    const state = fixture();
    state.groups.settleOwnedGroup.mockResolvedValue({ quiescent: false, hadSurvivors: true });
    const { child, close } = launch(state);
    await state.complete({ frame: Buffer.from('{"type":"started","pid":1201}\n') });
    await expect(child.measurement).rejects.toMatchObject({ code: 'C12_MEASUREMENT_PROTOCOL_INVALID' });
    await close;
    expect(state.groups.settleOwnedGroup).toHaveBeenCalled();
  });

  test('cancellation completes as failure within a bound even without a real close event', async () => {
    jest.useFakeTimers();
    try {
      const state = fixture();
      const { child, close } = launch(state);
      state.start();
      child.kill('SIGTERM');
      let observed;
      child.measurement.then(() => { observed = 'unexpected success'; }, error => {
        observed = { code: error.code, actualCloseObserved: error.actualCloseObserved,
          cleanupSettled: error.cleanupSettled };
      });
      await jest.advanceTimersByTimeAsync(3 * state.config.limits.settlementMs);
      expect(observed).toMatchObject({ actualCloseObserved: false, cleanupSettled: false });
      expect((await close).code).not.toBe(0);
    } finally { jest.useRealTimers(); }
  });

  test('the independent command deadline also finishes an otherwise silent wrapper as failure', async () => {
    const state = fixture();
    const { child, close } = launch(state, { limits: { ...state.config.limits, commandMs: 200 } });
    state.start();
    await expect(child.measurement).rejects.toMatchObject({ code: 'C12_MEASUREMENT_TIMEOUT',
      actualCloseObserved: false, cleanupSettled: false });
    expect((await close).code).not.toBe(0);
    expect(state.signal).toHaveBeenCalledWith(expect.objectContaining({ pid: PID }), 'SIGTERM');
  });

  test('late timer delivery cannot turn an over-budget completed command into success', async () => {
    let samples = 0;
    const state = fixture({ now: () => samples++ ? 300001 : 0 });
    const { child, close } = launch(state);
    await state.complete();
    await expect(child.measurement).rejects.toMatchObject({ code: 'C12_MEASUREMENT_TIMEOUT' });
    await close;
  });

  test('failed group admission terminates only through the directly owned handle', async () => {
    const state = fixture();
    state.groups.readLeaderIdentity.mockImplementation(() => { throw Error('unavailable witness'); });
    const { child, close } = launch(state);
    await state.complete();
    await child.measurement.catch(() => {});
    await close;
    expect(state.processes[0].kill).toHaveBeenCalledWith('SIGKILL');
    expect(state.signal).not.toHaveBeenCalled();
  });

  test.each([
    ['init', ['init', '--repo', REPO, '--json']],
    ['backup', ['backup', '--repo', REPO, '--tag', 'c12-initial', '--json', '--force', '.']],
    ['restore', ['restore', nativeId, '--repo', REPO, '--target', '/fixture/readback']],
    ['check', commandArgs],
    ['snapshots', ['snapshots', '--json', '--repo', REPO, '--tag', 'c12-initial']],
    ['ls', ['ls', '--json', '--long', '--repo', REPO, nativeId]]
  ])('preserves the fixed %s arguments, closed environment and exact completed metrics', async (_name, args) => {
    const state = fixture();
    const lane = state.make();
    const child = lane.spawn(BIN, args, { cwd: SOURCE, env: environment, stdio: ['ignore', 'pipe', 'pipe'] });
    child.stdout.resume(); child.stderr.resume();
    const closed = new Promise(resolve => child.once('close', (code, signal) => resolve({ code, signal })));
    await expect(lane.finish()).rejects.toMatchObject({ code: 'C12_MEASUREMENT_PENDING' });
    await state.complete();
    await expect(child.measurement).resolves.toMatchObject({ nativeRssBytes: 67108864,
      nativeCpuUserUs: 100, nativeCpuSystemUs: 20, groupQuiescent: true,
      trace: { status: 'COMPLETE', sourceReadBytes: 12 } });
    await expect(closed).resolves.toEqual({ code: 0, signal: null });
    const invocation = state.commands[0];
    expect(invocation.command).toBe('/usr/bin/prlimit');
    expect(invocation.args.slice(-args.length)).toEqual(args);
    expect(invocation.args).toContain('-q');
    expect(invocation.args).not.toContain('-qq');
    expect(invocation.options.env).toEqual(environment);
    expect(invocation.options.detached).toBe(true);
    expect(state.groups.settleOwnedGroup).toHaveBeenCalledTimes(1);
    expect(state.fds.size).toBe(0);
    expect(Object.isFrozen(await lane.finish())).toBe(true);
    expect(Object.isFrozen(lane.measurements)).toBe(true);
  });

  test('untraced completion labels source reads unavailable and never opens a trace file', async () => {
    const state = fixture();
    const { lane, child, close } = launch(state, { traced: false });
    await state.complete();
    await expect(child.measurement).resolves.toMatchObject({ trace: { status: 'UNAVAILABLE', sourceReadBytes: null } });
    await close;
    expect(state.commands[0].args).not.toContain('/usr/bin/strace');
    expect(state.fs.openSync).not.toHaveBeenCalled();
    expect((await lane.finish()).length).toBe(1);
  });

  test('does not publish a successful close before group settlement completes', async () => {
    const state = fixture();
    let release;
    let started;
    const settlementStarted = new Promise(resolve => { started = resolve; });
    state.groups.settleOwnedGroup.mockImplementation(() => new Promise(resolve => { release = resolve; started(); }));
    const { child, close } = launch(state);
    let closed = false;
    child.on('close', () => { closed = true; });
    await state.complete();
    await settlementStarted;
    expect(closed).toBe(false);
    release({ quiescent: true, hadSurvivors: false });
    await child.measurement;
    await close;
    expect(closed).toBe(true);
  });

  test.each([
    ['incomplete trace', 'C12_MEASUREMENT_TRACE_INCOMPLETE', state => {
      state.dependencies.collectTrace.mockImplementation(async ({ chunks }) => {
        for await (const _chunk of chunks) { /* Required stream drain. */ }
        return { status: 'INCOMPLETE', sourceReadBytes: null };
      });
    }],
    ['surviving group', 'C12_MEASUREMENT_GROUP_UNSETTLED', state => {
      state.groups.settleOwnedGroup.mockResolvedValue({ quiescent: true, hadSurvivors: true });
    }],
    ['unknown group', 'C12_MEASUREMENT_GROUP_UNSETTLED', state => {
      state.groups.settleOwnedGroup.mockResolvedValue({ quiescent: false, hadSurvivors: false });
    }],
    ['missing group identity', 'C12_MEASUREMENT_PROCESS_INVALID', state => {
      state.groups.readLeaderIdentity.mockImplementation(() => { throw Error('private identity'); });
    }]
  ])('fences the lane and emits no success for %s', async (_name, code, configure) => {
    const state = fixture(); configure(state);
    const { lane, child, close } = launch(state);
    await state.complete();
    await expect(child.measurement).rejects.toMatchObject({ code });
    expect((await close).code).not.toBe(0);
    await expect(lane.finish()).rejects.toMatchObject({ code: 'C12_MEASUREMENT_INVALID' });
    expect(() => lane.spawn(BIN, commandArgs, { cwd: SOURCE, env: environment }))
      .toThrow('C12_MEASUREMENT_FENCED');
  });

  test.each([
    ['native failure', { code: 7 }, 'C12_MEASUREMENT_NATIVE_FAILED'],
    ['exit mismatch', { frame: frames({ exitCode: 7 }) }, 'C12_MEASUREMENT_EXIT_MISMATCH'],
    ['wrapper signal', { signal: 'SIGTERM' }, 'C12_MEASUREMENT_SIGNAL_INVALID'],
    ['native RSS limit', { rssBytes: 256 * 1024 * 1024 }, 'C12_MEASUREMENT_RSS_LIMIT'],
    ['missing completed frame', { frame: Buffer.from('{"type":"started","pid":1201}\n') }, 'C12_MEASUREMENT_PROTOCOL_INVALID'],
    ['malformed frame', { frame: Buffer.from('not a metric frame\n') }, 'C12_MEASUREMENT_PROTOCOL_INVALID'],
    ['oversized frame', { frame: Buffer.alloc(4097, 65) }, 'C12_MEASUREMENT_PROTOCOL_INVALID']
  ])('rejects %s without claiming measurement success', async (_name, outcome, code) => {
    const state = fixture();
    const { child, close } = launch(state);
    await state.complete(outcome);
    await expect(child.measurement).rejects.toMatchObject({ code });
    expect((await close).code).not.toBe(0);
  });

  test('routes cancellation received before spawn to the witnessed owned group', async () => {
    const state = fixture();
    const { child, close } = launch(state);
    expect(child.kill('SIGTERM')).toBe(false);
    await state.complete();
    await expect(child.measurement).rejects.toMatchObject({ code: 'C12_MEASUREMENT_INVALID' });
    await close;
    expect(state.signal).toHaveBeenCalledWith(expect.objectContaining({ pid: PID }), 'SIGTERM');
  });

  test('starts the RSS safety guard from the started frame, not from end-of-stream', async () => {
    const state = fixture();
    state.rss.mockReturnValue(256 * 1024 * 1024);
    const { child, close } = launch(state);
    state.start();
    state.processes[0].stdio[4].write(Buffer.from('{"type":"started","pid":1201}\n'));
    expect(state.signal).toHaveBeenCalledWith(expect.objectContaining({ pid: PID }), 'SIGTERM');
    await state.complete({ spawn: false, frame: Buffer.from(JSON.stringify({ type: 'completed', pid: NATIVE_PID,
      exitCode: 0, signal: null, rssBytes: 64 * 1024 * 1024, userCpuUs: 100, systemCpuUs: 20 }) + '\n') });
    await expect(child.measurement).rejects.toMatchObject({ code: 'C12_MEASUREMENT_RSS_LIMIT' });
    await close;
  });

  test('refuses concurrent commands before either can share the approved envelope', async () => {
    const state = fixture();
    const { lane, child, close } = launch(state);
    expect(() => lane.spawn(BIN, commandArgs, { cwd: SOURCE, env: environment })).toThrow('C12_MEASUREMENT_PENDING');
    await state.complete(); await child.measurement; await close;
  });

  test('closes its exclusive trace descriptor on a synchronous spawn failure', () => {
    const state = fixture({ spawn: () => { throw Error('private command'); } });
    expect(() => launch(state)).toThrow('C12_MEASUREMENT_SPAWN_FAILED');
    expect(state.fds.size).toBe(0);
  });

  test('escalates an unsettled cancellation to the same owned group', async () => {
    jest.useFakeTimers();
    try {
      const state = fixture();
      const { child, close } = launch(state);
      state.start();
      child.kill('SIGTERM');
      await jest.advanceTimersByTimeAsync(state.config.limits.settlementMs + 1);
      expect(state.signal).toHaveBeenCalledWith(expect.objectContaining({ pid: PID }), 'SIGKILL');
      const completion = state.complete({ spawn: false });
      await jest.advanceTimersByTimeAsync(0);
      await completion;
      await expect(child.measurement).rejects.toMatchObject({ code: 'C12_MEASUREMENT_INVALID' });
      await close;
    } finally { jest.useRealTimers(); }
  });

  test('bounds a missing metric-stream completion after wrapper closure', async () => {
    const state = fixture();
    const { child, close } = launch(state);
    state.start();
    state.processes[0].emit('close', 0, null);
    await expect(child.measurement).rejects.toMatchObject({ code: 'C12_MEASUREMENT_PROTOCOL_INVALID' });
    await close;
    state.processes[0].stdio[4].destroy();
  });

  test.each([['error', 'C12_MEASUREMENT_SPAWN_FAILED'], ['metric error', 'C12_MEASUREMENT_PROTOCOL_INVALID']])
  ('fences a %s event without forwarding native/private errors', async (kind, code) => {
    const state = fixture();
    const { child, close } = launch(state);
    state.start();
    const target = kind === 'error' ? state.processes[0] : state.processes[0].stdio[4];
    target.emit('error', Error('C12_FAKE_SECRET_SENTINEL'));
    await state.complete({ spawn: false, frame: Buffer.alloc(0) });
    await expect(child.measurement).rejects.toMatchObject({ code });
    expect((await close).code).not.toBe(0);
  });

  test.each([
    ['missing native', state => state.groups.listOwnedGroup.mockReturnValue([])],
    ['unknown membership', state => state.groups.listOwnedGroup.mockImplementation(() => { throw Error('private'); })],
    ['vanished stat', state => state.groups.readProcStat.mockReturnValue(null)],
    ['unreadable stat', state => state.groups.readProcStat.mockImplementation(() => { throw Error('private'); })],
    ['different group', state => state.groups.readProcStat.mockReturnValue({ processGroup: PID + 1, session: PID })],
    ['unavailable sampled RSS', state => state.rss.mockReturnValue(null)]
  ])('does not replace exact completed metrics with the sampled guard: %s', async (_label, configure) => {
    const state = fixture(); configure(state);
    const { child, close } = launch(state);
    await state.complete();
    await expect(child.measurement).resolves.toMatchObject({ nativeRssBytes: 67108864 });
    await close;
  });

  test.each([
    ['replaced inode', info => ({ ...info, ino: info.ino + 1 })],
    ['hardlinked spool', info => ({ ...info, nlink: 2 })],
    ['changed owner', info => ({ ...info, uid: info.uid + 1 })],
    ['changed mode', info => ({ ...info, mode: 0o100644 })]
  ])('refuses %s and closes its read descriptor', async (_label, change) => {
    const state = fixture();
    const original = state.fs.fstatSync.getMockImplementation();
    let reads = 0;
    state.fs.fstatSync.mockImplementation(fd => {
      const info = original(fd);
      return ++reads > 1 ? change(info) : info;
    });
    const { child, close } = launch(state);
    await state.complete();
    await expect(child.measurement).rejects.toMatchObject({ code: 'C12_MEASUREMENT_INVALID' });
    await close;
    expect(state.fds.size).toBe(0);
    expect(state.files.size).toBe(1);
  });

  test('checks the actual spool size against the kernel-declared cap', async () => {
    const state = fixture();
    const original = state.fs.fstatSync.getMockImplementation();
    let reads = 0;
    state.fs.fstatSync.mockImplementation(fd => {
      const info = original(fd);
      return ++reads === 2 ? { ...info, size: state.config.limits.maxTraceBytes + 1 } : info;
    });
    const { child, close } = launch(state);
    await state.complete();
    await expect(child.measurement).rejects.toMatchObject({ code: 'C12_MEASUREMENT_INVALID' });
    await close;
    expect(state.fds.size).toBe(0);
  });

  test('closes an exclusively created descriptor if its initial stat fails', () => {
    const state = fixture();
    state.fs.fstatSync.mockImplementation(() => { throw Error('private stat'); });
    expect(() => launch(state)).toThrow('C12_MEASUREMENT_INVALID');
    expect(state.fds.size).toBe(0);
  });

  test('awaits failed trace-stream closure and refuses its measurement', async () => {
    const state = fixture();
    state.fs.createReadStream.mockImplementation((_name, options) => {
      const stream = new PassThrough();
      stream.once('close', () => state.fs.closeSync(options.fd));
      process.nextTick(() => stream.destroy(Error('private trace read')));
      return stream;
    });
    const { child, close } = launch(state);
    await state.complete();
    await expect(child.measurement).rejects.toMatchObject({ code: 'C12_MEASUREMENT_TRACE_INCOMPLETE' });
    await close;
    expect(state.fds.size).toBe(0);
  });

  test('retains the failure fence when an initial close is uncertain', async () => {
    const state = fixture();
    const closeFd = state.fs.closeSync.getMockImplementation();
    state.fs.closeSync.mockImplementationOnce(fd => { closeFd(fd); throw Error('uncertain close'); });
    const { child, close } = launch(state);
    await state.complete();
    await expect(child.measurement).rejects.toMatchObject({ code: 'C12_MEASUREMENT_INVALID' });
    await close;
    expect(state.signal).toHaveBeenCalledWith(expect.objectContaining({ pid: PID }), 'SIGTERM');
  });
});

describe('C12 immutable admission and fixed protocol', () => {
  test.each([
    [], ['unlock'], ['init'], ['init', 'wrong', REPO, '--json'], ['init', '--repo', 'relative', '--json'],
    ['backup', '--repo', REPO, '--tag', '', '--json', '--force', '.'],
    ['backup', '--repo', REPO, '--tag', 'tag', '--json', '--force', '..'],
    ['restore', 'latest', '--repo', REPO, '--target', '/fixture/readback'],
    ['check', '--repo', 'relative'], ['check', '--repo', REPO, '--no-lock'],
    ['snapshots', '--json', '--repo', REPO, '--tag', ''],
    ['ls', '--json', '--repo', REPO], ['ls', '--json', '--long', '--repo', REPO, 'latest']
  ])('refuses unapproved argument shape %#', (...args) => {
    const state = fixture();
    const lane = state.make();
    expect(() => lane.spawn(BIN, args, { cwd: SOURCE, env: environment })).toThrow('C12_MEASUREMENT_INVALID');
    expect(state.dependencies.spawn).not.toHaveBeenCalled();
  });

  test.each([
    { traced: 1 }, { sourceRoot: SPOOL }, { spoolRoot: `${SOURCE}/nested` },
    { sourceRoot: '/relative/../source' }, { binaryPath: 'relative' },
    { limits: {} }, { unknown: true }
  ])('refuses invalid immutable configuration %#', change => {
    const state = fixture();
    expect(() => state.make(change)).toThrow('C12_MEASUREMENT_INVALID');
    expect(state.dependencies.spawn).not.toHaveBeenCalled();
  });

  test.each([
    { RESTIC_PASSWORD_COMMAND: 'private value' }, { PATH: '/untrusted/bin' }, { LANG: 'other' },
    { HOME: 7 }, { HOME: 'x'.repeat(4097) }, { HOME: 'bad\0path' }
  ])('refuses environment override %# without launching a process', env => {
    const state = fixture();
    const lane = state.make();
    expect(() => lane.spawn(BIN, commandArgs, { cwd: SOURCE, env })).toThrow('C12_MEASUREMENT_INVALID');
    expect(state.dependencies.spawn).not.toHaveBeenCalled();
  });

  test('does not invoke caller metadata accessors and never forwards their errors', () => {
    let calls = 0;
    const state = fixture();
    const config = Object.defineProperty({ ...state.config }, 'traced', { enumerable: true, get() { calls++; return true; } });
    expect(() => require('./helpers/blue-whale-c12-measurement').createC12MeasuredSpawn(config, state.dependencies))
      .toThrow('C12_MEASUREMENT_INVALID');
    const lane = state.make();
    const args = [...commandArgs];
    Object.defineProperty(args, '0', { enumerable: true, get() { calls++; return 'check'; } });
    expect(() => lane.spawn(BIN, args, { cwd: SOURCE, env: environment })).toThrow('C12_MEASUREMENT_INVALID');
    const options = Object.defineProperty({ cwd: SOURCE }, 'env', { enumerable: true, get() { calls++; return {}; } });
    expect(() => lane.spawn(BIN, commandArgs, options)).toThrow('C12_MEASUREMENT_INVALID');
    expect(calls).toBe(0);
  });

  test('rejects null, prototype-bearing and non-enumerable admission records', () => {
    const state = fixture();
    const { createC12MeasuredSpawn } = require('./helpers/blue-whale-c12-measurement');
    expect(() => createC12MeasuredSpawn(null, state.dependencies)).toThrow('C12_MEASUREMENT_INVALID');
    const inherited = Object.assign(Object.create({ extra: true }), state.config);
    expect(() => createC12MeasuredSpawn(inherited, state.dependencies)).toThrow('C12_MEASUREMENT_INVALID');
    const lane = state.make();
    const hidden = { cwd: SOURCE, env: environment };
    Object.defineProperty(hidden, 'stdio', { value: ['ignore', 'pipe', 'pipe'], enumerable: false });
    expect(() => lane.spawn(BIN, commandArgs, hidden)).toThrow('C12_MEASUREMENT_INVALID');
    expect(() => state.make({ limits: { ...state.config.limits, maxTraceBytes: 0 } })).toThrow();
    expect(() => lane.spawn('/fixture/other', commandArgs, { cwd: SOURCE, env: environment })).toThrow();
  });

  test.each([
    { exitCode: null, signal: null }, { exitCode: 0, signal: 15 }, { exitCode: -1 }, { exitCode: 256 },
    { signal: 65, exitCode: null }, { signal: -1, exitCode: null }, { pid: 0 }, { rssBytes: 0 },
    { userCpuUs: -1 }, { systemCpuUs: -1 }, { type: 'unknown' }, { extra: 'private' }
  ])('rejects malformed completed metric frame %#', change => {
    expect(() => boundedFrame(frames(change))).toThrow('C12_MEASUREMENT_PROTOCOL_INVALID');
  });

  test.each([
    Buffer.alloc(4097), Buffer.from([255]), Buffer.from('[]\n{}\n'), Buffer.from('{}\n{}'),
    Buffer.from('{}\n\n{}\n'), Buffer.from('{"type":"started","pid":1201,"pid":1201}\n{}\n'),
    Buffer.from('{"type":"started","pid":1201,"\\u0070id":1201}\n{}\n')
  ])('rejects malformed protocol transport %#', value => {
    expect(() => boundedFrame(value)).toThrow('C12_MEASUREMENT_PROTOCOL_INVALID');
  });

  test('rejects a replaced or aliased pinned binary without a native spawn', () => {
    const state = fixture();
    const original = state.fs.lstatSync.getMockImplementation();
    state.fs.lstatSync.mockImplementation(name => name === BIN ? stat(false, { nlink: 2 }) : original(name));
    expect(() => state.make()).toThrow('C12_MEASUREMENT_INVALID');
    expect(state.dependencies.spawn).not.toHaveBeenCalled();
  });

  test.each([
    { isDirectory: () => false }, { isSymbolicLink: () => true },
    { uid: process.getuid() + 1 }, { mode: 0o40755 }
  ])('refuses an unsafe private directory %#', change => {
    const state = fixture();
    const original = state.fs.lstatSync.getMockImplementation();
    state.fs.lstatSync.mockImplementation(name => name === SOURCE ? stat(true, change) : original(name));
    expect(() => state.make()).toThrow('C12_MEASUREMENT_INVALID');
  });

  test('refuses sparse, symbolic, oversized and accessor argument arrays', () => {
    const state = fixture(); const lane = state.make();
    const sparse = new Array(3);
    const symbolic = Object.assign([...commandArgs], { [Symbol('extra')]: true });
    expect(() => lane.spawn(BIN, sparse, { cwd: SOURCE, env: environment })).toThrow();
    expect(() => lane.spawn(BIN, symbolic, { cwd: SOURCE, env: environment })).toThrow();
    expect(() => lane.spawn(BIN, Array(9).fill('x'), { cwd: SOURCE, env: environment })).toThrow();
    expect(() => lane.spawn(BIN, ['check', '--repo', 'bad\0path'], { cwd: SOURCE, env: environment })).toThrow();
    expect(() => lane.spawn(BIN, commandArgs, { cwd: SOURCE, env: environment, stdio: 'inherit' })).toThrow();
    expect(() => lane.spawn(BIN, commandArgs, { cwd: SOURCE, env: environment, stdio: ['ignore', 'pipe', 'inherit'] })).toThrow();
  });

  test('sanitizes foreign code accessors and proxy traps without executing getters', () => {
    let calls = 0;
    const state = fixture(); const lane = state.make();
    const foreign = Object.defineProperty({}, 'code', { get() { calls++; throw Error('private'); } });
    state.fs.openSync.mockImplementation(() => { throw foreign; });
    expect(() => lane.spawn(BIN, commandArgs, { cwd: SOURCE, env: environment })).toThrow('C12_MEASUREMENT_INVALID');
    const proxy = new Proxy({}, { getOwnPropertyDescriptor() { throw Error('private'); } });
    state.fs.openSync.mockImplementation(() => { throw proxy; });
    expect(() => lane.spawn(BIN, commandArgs, { cwd: SOURCE, env: environment })).toThrow('C12_MEASUREMENT_INVALID');
    state.fs.openSync.mockImplementation(() => {
      throw Object.assign(Error('private'), { code: 'C12_MEASUREMENT_PRIVATE_SECRET' });
    });
    expect(() => lane.spawn(BIN, commandArgs, { cwd: SOURCE, env: environment })).toThrow('C12_MEASUREMENT_INVALID');
    expect(calls).toBe(0);
  });
});
