'use strict';

const { collectC12Trace } = require('../tools/blue-whale/bw-c20-synthetic-evaluation/c12-native-trace');

const root = '/tmp/generated/source';
const base = {
  sourceRoot: root,
  nativeExecutable: '/tmp/generated/bin/native',
  helperExecutable: '/tmp/generated/bin/helper',
  nativePid: 41,
  limits: { maxTraceBytes: 10000, maxLineBytes: 1000, maxPendingCalls: 10, maxSourceReadBytes: 1000 }
};

async function trace(text, overrides = {}) {
  const input = overrides.chunks || [Buffer.from(text)];
  const chunks = (async function* () { yield* input; })();
  return collectC12Trace({ ...base, ...overrides, chunks });
}

async function complete(lines, overrides = {}) {
  return trace([
    '40 execve("/tmp/generated/bin/helper", [], 0) = 0',
    '41 execve("/tmp/generated/bin/native", [], 0) = 0',
    ...lines,
    '41 +++ exited with 0 +++',
    ''
  ].join('\n'), overrides);
}

describe('collectC12Trace', () => {
  test('accepts an own data-method async iterator', async () => {
    const text = '40 execve("/tmp/generated/bin/helper", [], 0) = 0\n' +
      '41 execve("/tmp/generated/bin/native", [], 0) = 0\n41 +++ exited with 0 +++\n';
    const chunks = { async *[Symbol.asyncIterator]() { yield Buffer.from(text); } };
    await expect(collectC12Trace({ ...base, chunks })).resolves.toMatchObject({ status: 'COMPLETE' });
  });

  test('never invokes a foreign error code accessor', async () => {
    let calls = 0;
    const foreign = Object.defineProperty({}, 'code', {
      get() { calls++; throw Error('C12_FAKE_SECRET_SENTINEL'); }
    });
    const chunks = (async function* () { throw foreign; }());
    await expect(collectC12Trace({ ...base, chunks }))
      .rejects.toMatchObject({ code: 'C12_TRACE_MALFORMED', message: 'C12_TRACE_MALFORMED' });
    expect(calls).toBe(0);
  });

  test('closes the supplied iterator when a source-read budget stops collection', async () => {
    let closed = false;
    const chunks = (async function* () {
      try {
        yield Buffer.from('40 execve("/tmp/generated/bin/helper", [], 0) = 0\n' +
          '41 execve("/tmp/generated/bin/native", [], 0) = 0\n' +
          '41 read(3</tmp/generated/source/a>, "", 5) = 5\n');
        yield Buffer.from('41 +++ exited with 0 +++\n');
      } finally { closed = true; }
    }());
    await expect(collectC12Trace({ ...base, chunks,
      limits: { ...base.limits, maxSourceReadBytes: 2 } }))
      .resolves.toMatchObject({ status: 'INCOMPLETE', sourceReadBytes: null });
    expect(closed).toBe(true);
  });

  test('attributes only source-boundary reads and reports aggregate counts', async () => {
    const result = await complete([
      '41 read(3</tmp/generated/source/file>, "", 8) = 8',
      '42 clone(child_stack=NULL, flags=CLONE_THREAD) = 42',
      '42 read(3</tmp/generated/source/file>, "", 2) = 2',
      '41 read(3</tmp/generated/source-extra/file>, "", 7) = 7'
    ]);
    expect(result).toMatchObject({ status: 'COMPLETE', sourceReadBytes: 10, sourceReadCalls: 2, nativeExecObserved: true });
    expect(Object.isFrozen(result)).toBe(true);
  });

  test('joins matching per-PID unfinished calls across chunks', async () => {
    const result = await complete([
      '41 read(3</tmp/generated/source/file>,  <unfinished ...>',
      '[pid 41] <... read resumed>"", 5) = 5'
    ], { chunks: [
      Buffer.from('40 execve("/tmp/generated/bin/helper", [], 0) = 0\n41 execve("/tmp/generated/bin/native", [], 0) = 0\n41 read(3</tmp/generated/source/file>,  <unfinished ...>\n'),
      Buffer.from('[pid 41] <... read resumed>"", 5) = 5\n41 +++ exited with 0 +++\n')
    ] });
    expect(result.status).toBe('COMPLETE');
    expect(result.sourceReadBytes).toBe(5);
  });

  test('returns incomplete for incomplete mechanisms, dangling calls, and execution failures', async () => {
    for (const lines of [
      ['41 mmap(NULL, 1, 1, 1, 3</tmp/generated/source/file>, 0) = 0x1'],
      ['41 io_uring_enter(3, 1, 1, 0, NULL, 0) = 1'],
      ['41 mystery(3</tmp/generated/source/file>) = 1'],
      ['41 read(3</tmp/generated/source/file>,  <unfinished ...>']
    ]) {
      const result = await complete(lines);
      expect(result.status).toBe('INCOMPLETE');
      expect(result.sourceReadBytes).toBeNull();
    }
    const failed = await trace('40 execve("/tmp/generated/bin/helper", [], 0) = 0\n41 execve("/tmp/generated/bin/native", [], 0) = 0\n');
    expect(failed.status).toBe('INCOMPLETE');
    expect(failed.sourceReadBytes).toBeNull();
  });

  test('does not complete successful io_uring but tolerates a failed attempt', async () => {
    expect((await complete(['41 io_uring_enter(3, 1, 1, 0, NULL, 0) = -1'])).status).toBe('COMPLETE');
    expect((await complete(['41 io_uring_enter(3, 1, 1, 0, NULL, 0) = 1'])).status).toBe('INCOMPLETE');
  });

  test('rejects limits before consuming unbounded input and redacts errors', async () => {
    await expect(trace('xx', { limits: { ...base.limits, maxLineBytes: 1 } }))
      .rejects.toMatchObject({ code: 'C12_TRACE_TRUNCATED', message: 'C12_TRACE_TRUNCATED' });
    await expect(trace('x'.repeat(20), { limits: { ...base.limits, maxTraceBytes: 1 } }))
      .rejects.toMatchObject({ code: 'C12_TRACE_TRUNCATED' });
    await expect(trace('41 read(3</tmp/private/file>, "", 1) = 1', { chunks: [Buffer.from([0xff])] }))
      .resolves.toMatchObject({ status: 'INCOMPLETE' });
  });

  test('handles empty traces and refuses forged caller errors without exposing inputs', async () => {
    const empty = await collectC12Trace({ ...base, chunks: (async function* () {})() });
    expect(empty).toMatchObject({ status: 'UNAVAILABLE', sourceReadBytes: null, reasonCodes: ['C12_TRACE_EMPTY'] });
    const forged = { ...base, chunks: (async function* () { throw new Error('/private/path secret'); })() };
    await expect(collectC12Trace(forged)).rejects.toMatchObject({
      code: 'C12_TRACE_MALFORMED', message: 'C12_TRACE_MALFORMED'
    });
  });

  test('rejects accessor/symbol option records and non-buffer chunks', async () => {
    const getterOptions = { ...base, chunks: (async function* () {})() };
    Object.defineProperty(getterOptions, 'nativePid', { get() { throw new Error('private'); } });
    await expect(collectC12Trace(getterOptions)).rejects.toMatchObject({ code: 'C12_TRACE_MALFORMED' });
    const symbolOptions = { ...base, chunks: (async function* () {})(), [Symbol('hidden')]: true };
    await expect(collectC12Trace(symbolOptions)).rejects.toMatchObject({ code: 'C12_TRACE_MALFORMED' });
    const badChunks = { ...base, chunks: (async function* () { yield 'text'; })() };
    await expect(collectC12Trace(badChunks)).rejects.toMatchObject({ code: 'C12_TRACE_MALFORMED' });
    const badLimit = { ...base, chunks: (async function* () {})(), limits: Object.assign(Object.create({}), base.limits) };
    await expect(collectC12Trace(badLimit)).rejects.toMatchObject({ code: 'C12_TRACE_MALFORMED' });
    const missing = { ...base, chunks: (async function* () {})() };
    delete missing.nativePid;
    await expect(collectC12Trace(missing)).rejects.toMatchObject({ code: 'C12_TRACE_MALFORMED' });
    await expect(collectC12Trace({ ...base, chunks: [], sourceRoot: '/tmp/unsafe root' }))
      .rejects.toMatchObject({ code: 'C12_TRACE_MALFORMED' });
  });

  test('refuses caps, malformed encoding, bad exec identity, and mismatched resumes', async () => {
    await expect(trace('xx', { limits: { ...base.limits, maxTraceBytes: 1 } }))
      .rejects.toMatchObject({ code: 'C12_TRACE_TRUNCATED' });
    const invalidUtf8 = await complete([], { chunks: [
      Buffer.from('40 execve("/tmp/generated/bin/helper", [], 0) = 0\n41 execve("/tmp/generated/bin/native", [], 0) = 0\n'),
      Buffer.from([0xff, 0x0a])
    ] });
    expect(invalidUtf8.status).toBe('INCOMPLETE');
    const wrongExec = await trace('40 execve("/private/secret", [], 0) = 0\n41 +++ exited with 0 +++\n');
    expect(wrongExec.reasonCodes).toContain('C12_TRACE_EXEC');
    const foreignExec = await trace('42 execve("/tmp/generated/bin/native", [], 0) = 0\n41 +++ killed by SIGTERM +++\n');
    expect(foreignExec.reasonCodes).toContain('C12_TRACE_TERMINATION');
    const mismatch = await complete([
      '41 read(3</tmp/generated/source/a>,  <unfinished ...>',
      '[pid 41] <... write resumed>"", 5) = 5'
    ]);
    expect(mismatch.reasonCodes).toContain('C12_TRACE_UNRESOLVED');
  });

  test('keeps metadata separate and applies source byte budgets', async () => {
    const result = await complete([
      '41 openat(AT_FDCWD, "/tmp/generated/source/a", O_RDONLY) = 3',
      '41 read(3</tmp/generated/source/a>, "", 8) = 8'
    ], { limits: { ...base.limits, maxSourceReadBytes: 4 } });
    expect(result.status).toBe('INCOMPLETE');
    expect(result.sourceReadBytes).toBeNull();
    expect(result.sourceMetadataCalls).toBe(1);
    expect(result.reasonCodes).toContain('C12_TRACE_SOURCE_BUDGET');
    expect(JSON.stringify(result)).not.toContain('/tmp/');
  });

  test('handles resumed exec identity and transfer-read direction', async () => {
    const records = [
      '40 execve("/tmp/generated/bin/helper", [], 0) = 0',
      '41 execve("/tmp/generated/bin/native", [], 0 <unfinished ...>',
      '[pid 41] <... execve resumed>) = 0',
      '41 sendfile(8</tmp/out>, 3</tmp/generated/source/a>, [0], 4) = 4',
      '41 copy_file_range(3</tmp/generated/source/a>, NULL, 8</tmp/out>, NULL, 6, 0) = 6',
      '41 +++ exited with 0 +++'
    ].join('\n') + '\n';
    const value = await trace(records);
    expect(value.status).toBe('COMPLETE');
    expect(value.sourceReadBytes).toBe(10);
  });

  test('refuses duplicate pending calls, unknown FD attribution, and source budget overflow', async () => {
    const duplicate = await complete([
      '41 read(3</tmp/generated/source/a>, <unfinished ...>',
      '41 read(3</tmp/generated/source/b>, <unfinished ...>'
    ]);
    expect(duplicate.reasonCodes).toContain('C12_TRACE_PENDING');
    const unknownFd = await complete(['41 read(3, "", 4) = 4']);
    expect(unknownFd.reasonCodes).toContain('C12_TRACE_UNKNOWN_SOURCE');
    const budget = await complete(['41 read(3</tmp/generated/source/a>, "", 5) = 5'],
      { limits: { ...base.limits, maxSourceReadBytes: 2 } });
    expect(budget.reasonCodes).toContain('C12_TRACE_SOURCE_BUDGET');
    expect(budget.sourceReadBytes).toBeNull();
  });

  test('rejects hostile iterator access with a fixed error and exact trace boundaries', async () => {
    const hostileChunks = {};
    Object.defineProperty(hostileChunks, Symbol.asyncIterator, { get() { throw new Error('/secret'); } });
    await expect(collectC12Trace({ ...base, chunks: hostileChunks }))
      .rejects.toMatchObject({ code: 'C12_TRACE_MALFORMED', message: 'C12_TRACE_MALFORMED' });
    const exact = await complete([], {
      limits: { ...base.limits, maxTraceBytes: Buffer.byteLength(
        '40 execve("/tmp/generated/bin/helper", [], 0) = 0\n41 execve("/tmp/generated/bin/native", [], 0) = 0\n41 +++ exited with 0 +++\n'
      ) }
    });
    expect(exact.status).toBe('COMPLETE');
  });

  test('refuses malformed PID prefixes and repeated execs while tolerating failed exec attempts', async () => {
    const malformed = await trace('execve("/tmp/generated/bin/native", [], 0) = 0\n');
    expect(malformed.reasonCodes).toContain('C12_TRACE_MALFORMED');
    const repeated = await complete(['41 execve("/tmp/generated/bin/native", [], 0) = 0']);
    expect(repeated.reasonCodes).toContain('C12_TRACE_EXEC');
    const failed = await complete(['41 execve("/tmp/generated/bin/other", [], 0) = -1']);
    expect(failed.status).toBe('COMPLETE');
  });
});
