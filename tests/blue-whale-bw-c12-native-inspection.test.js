'use strict';

const { inspectC12Snapshot } = require('../tools/blue-whale/bw-c20-synthetic-evaluation/c12-native-inspection');

const nativeId = 'a'.repeat(64);
const limits = {
  maxPayloadEntries: 6000, maxFileBytes: 10, maxTotalBytes: 60000,
  maxOutputBytes: 2_000_000, maxRecordBytes: 1000
};
const path = 'timelapse/2026/10/16/cam_20261016120000.jpg';
const expected = [{ path, size: 2, sha256: 'b'.repeat(64), mtimeMs: Date.parse('2026-10-16T12:00:00Z') }];

function header(id = nativeId, extra = {}) {
  return JSON.stringify({
    message_type: 'snapshot', struct_type: 'snapshot', id, short_id: id.slice(0, 8),
    time: '2026-10-16T12:00:00Z', tree: 'b'.repeat(64), paths: ['/data'], hostname: 'host',
    username: 'keeper', uid: 1000, gid: 1000, excludes: ['*.tmp'], tags: [], original: null,
    program_version: 'restic 0.19.1', summary: { backup_start: '2026-10-16T12:00:00Z' }, ...extra
  });
}

function node(overrides = {}) {
  return JSON.stringify({
    message_type: 'node', struct_type: 'node', name: path.split('/').pop(), type: 'file',
    path: `/${path}`, size: 2, mtime: '2026-10-16T12:00:00.000Z', inode: 123, ...overrides
  });
}

function dir(name, inode) {
  return JSON.stringify({
    message_type: 'node', struct_type: 'node', name: name.split('/').pop(), type: 'dir',
    path: `/${name}`, mtime: '2026-10-16T12:00:00Z', inode, permissions: 'drwxr-xr-x'
  });
}

function lines(records) {
  return Buffer.from(`${records.join('\n')}\n`);
}

async function inspect(records, options = {}) {
  const bytes = lines(records);
  return inspectC12Snapshot({
    chunks: (async function* () { yield bytes; }()),
    nativeId, expectedFiles: expected, limits, ...options
  });
}

async function rejects(records, code, options = {}) {
  await expect(inspect(records, options)).rejects.toMatchObject({ code: `C12_INSPECTION_${code}` });
}

describe('C12 read-only native snapshot inventory inspection', () => {
  const valid = [header(), dir('timelapse', 2), dir('timelapse/2026', 3),
    dir('timelapse/2026/10', 4), dir('timelapse/2026/10/16', 5), node()];

  test('accepts exact complete inventory and freezes only its aggregate report', async () => {
    const result = await inspect(valid);
    expect(result).toEqual({ nativeId, fileCount: 1, payloadBytes: 2, directoryCount: 4 });
    expect(Object.isFrozen(result)).toBe(true);
    expect(JSON.stringify(result)).not.toContain(path);
  });

  test('handles chunk boundaries inside UTF-8 and record framing', async () => {
    const bytes = lines([header(nativeId, { hostname: 'terrarium 🦎' }), ...valid.slice(1)]);
    const chunks = (async function* () {
      for (let i = 0; i < bytes.length; i += 3) yield bytes.subarray(i, i + 3);
    }());
    await expect(inspectC12Snapshot({ chunks, nativeId, expectedFiles: expected, limits }))
      .resolves.toMatchObject({ fileCount: 1 });
  });

  test('accepts Restic 0.19.1 header and permissions and does not invent a root node', async () => {
    await expect(inspect(valid)).resolves.toMatchObject({ directoryCount: 4 });
    await rejects([...valid, dir('', 9)], 'UNSAFE_PATH');
  });

  test('accepts exact output and record byte limits, including CRLF split between chunks', async () => {
    const bytes = lines(valid);
    const exactOutput = { ...limits, maxOutputBytes: bytes.length };
    const recordLimit = Math.max(...lines(valid).toString().trimEnd().split('\n').map((line) => Buffer.byteLength(line)));
    const exactRecord = { ...limits, maxRecordBytes: recordLimit };
    const crlf = Buffer.from(`${valid.join('\r\n')}\r\n`);
    const chunks = (async function* () {
      const split = crlf.indexOf(13) + 1;
      yield crlf.subarray(0, split);
      yield crlf.subarray(split);
    }());
    await expect(inspectC12Snapshot({
      chunks: (async function* () { yield bytes; }()), nativeId, expectedFiles: expected, limits: exactOutput
    })).resolves.toMatchObject({ fileCount: 1 });
    await expect(inspectC12Snapshot({
      chunks: (async function* () { yield bytes; }()), nativeId, expectedFiles: expected, limits: exactRecord
    })).resolves.toMatchObject({ fileCount: 1 });
    await expect(inspectC12Snapshot({ chunks, nativeId, expectedFiles: expected, limits }))
      .resolves.toMatchObject({ fileCount: 1 });
    await expect(inspectC12Snapshot({
      chunks: (async function* () { yield bytes; }()), nativeId, expectedFiles: expected,
      limits: { ...exactOutput, maxOutputBytes: bytes.length - 1 }
    })).rejects.toMatchObject({ code: 'C12_INSPECTION_OUTPUT_LIMIT' });
  });

  test('rejects malformed caller shapes and iterator failures without leaking their messages', async () => {
    await expect(inspectC12Snapshot()).rejects.toMatchObject({ code: 'C12_INSPECTION_INVALID_OPTIONS' });
    await expect(inspectC12Snapshot(null)).rejects.toMatchObject({ code: 'C12_INSPECTION_INVALID_OPTIONS' });
    await expect(inspectC12Snapshot({
      chunks: (async function* () { yield lines(valid); }()), nativeId: 'latest', expectedFiles: expected, limits
    })).rejects.toMatchObject({ code: 'C12_INSPECTION_INVALID_NATIVE_ID' });
    await expect(inspectC12Snapshot({
      chunks: (async function* () { yield lines(valid); }()), nativeId, expectedFiles: expected,
      limits: { ...limits, unknown: true }
    })).rejects.toMatchObject({ code: 'C12_INSPECTION_INVALID_LIMITS' });
    const chunks = { async *[Symbol.asyncIterator]() { throw new Error('secret iterator error'); } };
    await expect(inspectC12Snapshot({ chunks, nativeId, expectedFiles: expected, limits }))
      .rejects.toMatchObject({ code: 'C12_INSPECTION_MALFORMED_INPUT', message: 'C12 inspection refused (MALFORMED_INPUT)' });
    await expect(inspectC12Snapshot({
      chunks: (async function* () { yield lines([header(nativeId, { unknown: 'secret' })]); }()),
      nativeId, expectedFiles: expected, limits
    })).rejects.toMatchObject({ code: 'C12_INSPECTION_INVALID_HEADER' });
    await expect(inspectC12Snapshot({
      chunks: (async function* () {
        yield lines([header(), '{"struct_type":"node","message_type":"node","unknown":1}']);
      }()), nativeId, expectedFiles: expected, limits
    })).rejects.toMatchObject({ code: 'C12_INSPECTION_INVALID_NODE' });
    await expect(inspectC12Snapshot({
      chunks: (async function* () { yield lines([header(nativeId, { tags: ['same', 'same'] })]); }()),
      nativeId, expectedFiles: expected, limits
    })).rejects.toMatchObject({ code: 'C12_INSPECTION_INVALID_TAGS' });
    await expect(inspectC12Snapshot({
      chunks: (async function* () { yield lines([header(nativeId, { tags: ['gaia-b-invalid'] })]); }()),
      nativeId, expectedFiles: expected, limits
    })).rejects.toMatchObject({ code: 'C12_INSPECTION_INVALID_TAGS' });
    await expect(inspectC12Snapshot({
      chunks: (async function* () {
        yield lines([header(nativeId, { tags: ['gaia-b-a1b2c3d4-e5f6-4a1b-8c2d-3e4f5a6b7c8d-01'] })]);
      }()), nativeId, expectedFiles: expected, limits
    })).rejects.toMatchObject({ code: 'C12_INSPECTION_INVALID_TAGS' });
    await expect(inspectC12Snapshot({
      chunks: (async function* () { yield lines([header(nativeId, { tags: null }), ...valid.slice(1)]); }()),
      nativeId, expectedFiles: expected, limits
    })).resolves.toMatchObject({ fileCount: 1 });
    for (const field of [
      { short_id: 7 }, { parent: 7 }, { tree: 7 }, { hostname: 7 }, { username: 7 },
      { uid: '1000' }, { gid: '1000' }, { excludes: ['ok', 7] }, { original: 7 },
      { program_version: 7 }, { summary: [] }, { paths: [7] }, { tags: 'tag' }
    ]) {
      await expect(inspectC12Snapshot({
        chunks: (async function* () { yield lines([header(nativeId, field)]); }()),
        nativeId, expectedFiles: expected, limits
      })).rejects.toMatchObject({ code: 'C12_INSPECTION_INVALID_HEADER' });
    }
    await expect(inspectC12Snapshot({
      chunks: (async function* () { yield Buffer.from('\n'); }()), nativeId, expectedFiles: expected, limits
    })).rejects.toMatchObject({ code: 'C12_INSPECTION_MALFORMED_JSON' });
  });

  test('rejects malformed, truncated, duplicate-key, and invalid UTF-8 streams with fixed codes', async () => {
    await rejects(['{"message_type":"snapshot"'], 'MALFORMED_JSON');
    await rejects([header(), node().slice(0, -1)], 'MALFORMED_JSON');
    await rejects(['{"message_type":"snapshot","message_type":"snapshot"}'], 'DUPLICATE_JSON_KEY');
    const chunks = (async function* () { yield Buffer.from([0xff]); }());
    await expect(inspectC12Snapshot({ chunks, nativeId, expectedFiles: expected, limits }))
      .rejects.toMatchObject({ code: 'C12_INSPECTION_INVALID_UTF8' });
    const truncatedUtf8 = (async function* () { yield Buffer.from([0xe2, 0x82]); }());
    await expect(inspectC12Snapshot({ chunks: truncatedUtf8, nativeId, expectedFiles: expected, limits }))
      .rejects.toMatchObject({ code: 'C12_INSPECTION_INVALID_UTF8' });
  });

  test('requires matching header, complete membership and exact directory closure', async () => {
    await rejects([header('b'.repeat(64))], 'INVALID_HEADER');
    await rejects([header()], 'MEMBERSHIP_MISMATCH');
    await rejects([...valid, dir('extra', 99)], 'MEMBERSHIP_MISMATCH');
    await rejects(valid.filter((record) => {
      try { return JSON.parse(record).path !== '/timelapse/2026/10/16'; } catch (_) { return true; }
    }), 'MEMBERSHIP_MISMATCH');
    await rejects([...valid, node({ name: 'unexpected.jpg', path: '/unexpected.jpg', inode: 999 })], 'MEMBERSHIP_MISMATCH');
  });

  test('rejects unsafe node types, paths, duplicate names, inode aliases and bad identity', async () => {
    await rejects([...valid.slice(0, -1), node({ type: 'symlink' })], 'UNSAFE_NODE_TYPE');
    await rejects([...valid.slice(0, -1), node({ path: '/timelapse/../x' })], 'UNSAFE_PATH');
    for (const unsafe of ['/x//y', '/x/./y', '/x/../y', '/x/', '//x', '/x\\y', '/x\u0001y']) {
      await rejects([...valid.slice(0, -1), node({ name: unsafe.split('/').pop(), path: unsafe })], 'UNSAFE_PATH');
    }
    await rejects([...valid.slice(0, -1), node({ name: 'different.jpg' })], 'INVALID_NODE');
    await rejects([...valid.slice(0, -1), node({ inode: 1.5 })], 'INVALID_INODE');
    await rejects([...valid.slice(0, -1), node().replace(',"inode":123', '')], 'INVALID_INODE');
    await rejects([...valid.slice(0, -1), node({ mtime: 'not-a-date' })], 'INVALID_MTIME');
    await rejects([...valid.slice(0, -1), node({ size: -1 })], 'INVALID_SIZE');
    const secondPath = 'timelapse/2026/10/16/other_20261016120000.jpg';
    const secondExpected = [...expected, { ...expected[0], path: secondPath }];
    const withTwoFiles = [...valid, node({ name: secondPath.split('/').pop(), path: `/${secondPath}`, inode: 123 })];
    await expect(inspectC12Snapshot({
      chunks: (async function* () { yield lines(withTwoFiles); }()),
      nativeId, expectedFiles: secondExpected, limits
    })).rejects.toMatchObject({ code: 'C12_INSPECTION_HARDLINK' });
    await rejects([...valid, node({ inode: 999 })], 'DUPLICATE_PATH');
    await rejects([...valid.slice(0, -1), node({ size: 3 })], 'IDENTITY_MISMATCH');
    await rejects([...valid.slice(0, -1), node({ mtime: '2026-10-16T12:00:01Z' })], 'IDENTITY_MISMATCH');
  });

  test('preserves large inode integer literal identity rather than rounded JSON number', async () => {
    const second = 'timelapse/2026/10/16/second_20261016120000.jpg';
    const expectations = [...expected, { ...expected[0], path: second }];
    const firstRecord = node().replace('"inode":123', '"inode":9007199254740992');
    const secondRecord = node({ path: `/${second}`, name: second.split('/').pop() })
      .replace('"inode":123', '"inode":9007199254740993');
    await expect(inspectC12Snapshot({
      chunks: (async function* () { yield lines([...valid.slice(0, -1), firstRecord, secondRecord]); }()),
      nativeId, expectedFiles: expectations, limits
    })).resolves.toMatchObject({ fileCount: 2 });
    const bad = node().replace('"inode":123', '"inode":18446744073709551616');
    await rejects([...valid.slice(0, -1), bad], 'INVALID_INODE');
  });

  test('enforces exact per-file, total, output, record and entry bounds', async () => {
    const byteLimit = { ...limits, maxFileBytes: 2, maxTotalBytes: 2 };
    await expect(inspectC12Snapshot({
      chunks: (async function* () { yield lines(valid); }()),
      nativeId, expectedFiles: expected, limits: byteLimit
    })).resolves.toMatchObject({ payloadBytes: 2 });
    await expect(inspectC12Snapshot({
      chunks: (async function* () { yield lines(valid); }()),
      nativeId, expectedFiles: expected, limits: { ...limits, maxOutputBytes: 1 }
    })).rejects.toMatchObject({ code: 'C12_INSPECTION_OUTPUT_LIMIT' });
    await expect(inspectC12Snapshot({
      chunks: (async function* () { yield lines(valid); }()),
      nativeId, expectedFiles: expected, limits: { ...limits, maxRecordBytes: 10 }
    })).rejects.toMatchObject({ code: 'C12_INSPECTION_RECORD_LIMIT' });
    await rejects(valid, 'INVALID_LIMITS', { limits: { ...limits, maxPayloadEntries: 0 } });
    await expect(inspectC12Snapshot({
      chunks: (async function* () { yield lines(valid); }()),
      nativeId, expectedFiles: [expected[0], { ...expected[0], path: 'timelapse/2026/10/16/second_20261016120000.jpg' }],
      limits: { ...limits, maxPayloadEntries: 1 }
    })).rejects.toMatchObject({ code: 'C12_INSPECTION_ENTRY_LIMIT' });
    const getterLimits = { ...limits };
    Object.defineProperty(getterLimits, 'maxOutputBytes', { enumerable: true, get() { throw Error('secret'); } });
    await rejects(valid, 'INVALID_LIMITS', { limits: getterLimits });
    await rejects(valid, 'INVALID_LIMITS', { limits: { ...limits, [Symbol('private')]: 1 } });
    await expect(inspectC12Snapshot({ chunks: [], nativeId, expectedFiles: expected, limits }))
      .rejects.toMatchObject({ code: 'C12_INSPECTION_INVALID_CHUNKS' });
    await expect(inspectC12Snapshot({
      chunks: (async function* () { yield 'text'; }()), nativeId, expectedFiles: expected, limits
    })).rejects.toMatchObject({ code: 'C12_INSPECTION_INVALID_CHUNK' });
    const forged = Object.assign(new Error('secret sentinel'), { code: 'C12_INSPECTION_INVALID_NODE' });
    await expect(inspectC12Snapshot({
      chunks: { async *[Symbol.asyncIterator]() { throw forged; } }, nativeId, expectedFiles: expected, limits
    })).rejects.toMatchObject({
      code: 'C12_INSPECTION_INVALID_NODE', message: 'C12 inspection refused (INVALID_NODE)'
    });
    const forgedUnknown = Object.assign(new Error('private'), { code: 'C12_INSPECTION_PRIVATE_SECRET' });
    await expect(inspectC12Snapshot({
      chunks: { async *[Symbol.asyncIterator]() { throw forgedUnknown; } }, nativeId, expectedFiles: expected, limits
    })).rejects.toMatchObject({ code: 'C12_INSPECTION_MALFORMED_INPUT' });
  });

  test('accepts explicitly bounded inventories above portable 5,000-file quota', async () => {
    const many = [];
    const expectedMany = [];
    const base = 'timelapse/2026/10/16/';
    many.push(header(), dir('timelapse', 2), dir('timelapse/2026', 3),
      dir('timelapse/2026/10', 4), dir('timelapse/2026/10/16', 5));
    for (let i = 0; i < 5001; i++) {
      const name = `cam${String(i).padStart(4, '0')}_20261016120000.jpg`;
      expectedMany.push({ path: `${base}${name}`, size: 1, sha256: 'c'.repeat(64), mtimeMs: expected[0].mtimeMs });
      many.push(node({ name, path: `/${base}${name}`, size: 1, inode: i + 100 }));
    }
    const bytes = lines(many);
    const largeLimits = { ...limits, maxPayloadEntries: 6000, maxTotalBytes: 6000, maxOutputBytes: 2_000_000 };
    const result = await inspectC12Snapshot({
      chunks: (async function* () { yield bytes; }()), nativeId, expectedFiles: expectedMany, limits: largeLimits
    });
    expect(result).toMatchObject({ fileCount: 5001, payloadBytes: 5001 });
  });

  test('does not leak caller data or parser details in errors', async () => {
    const secret = '/private/terrarium/secret';
    const bad = node({ name: 'secret', path: secret });
    try {
      await inspect([header(), ...valid.slice(1, -1), bad]);
      throw new Error('expected rejection');
    } catch (error) {
      expect(error.code).toBe('C12_INSPECTION_MEMBERSHIP_MISMATCH');
      expect(error.message).not.toContain(secret);
      expect(error.message).not.toContain('terrarium');
    }
  });

  test('rejects invalid expectations and incomplete member shapes without exposing details', async () => {
    await rejects(valid, 'DUPLICATE_PATH', { expectedFiles: [expected[0], expected[0]] });
    const sparse = new Array(1);
    await rejects(valid, 'INVALID_EXPECTATION', { expectedFiles: sparse });
    const accessor = [{ ...expected[0] }];
    Object.defineProperty(accessor[0], 'path', { enumerable: true, get() { throw Error('secret'); } });
    await rejects(valid, 'INVALID_EXPECTATION', { expectedFiles: accessor });
    await rejects(valid, 'INVALID_EXPECTATION', {
      expectedFiles: [{ ...expected[0], sha256: 'not-a-digest' }]
    });
    await rejects(valid, 'INVALID_EXPECTATION', {
      expectedFiles: [{ ...expected[0], path: 'timelapse/2026/02/30/cam_20260230000000.jpg' }]
    });
    await rejects(valid, 'INVALID_EXPECTATION', {
      expectedFiles: [{ ...expected[0], path: 'timelapse/2026/10/16/cam_20261016240000.jpg' }]
    });
    await rejects(valid, 'FILE_LIMIT', {
      limits: { ...limits, maxFileBytes: 1 }
    });
    await rejects(valid, 'TOTAL_LIMIT', {
      limits: { ...limits, maxTotalBytes: 1 }
    });
    await rejects(valid, 'INVALID_NODE', {
      expectedFiles: expected,
      chunks: (async function* () { yield lines([header(), '{"message_type":"node"}']); }())
    });
    await rejects(valid.slice(1), 'INVALID_HEADER');
    await expect(inspectC12Snapshot({
      chunks: (async function* () {})(), nativeId, expectedFiles: expected, limits
    })).rejects.toMatchObject({ code: 'C12_INSPECTION_MISSING_HEADER' });
  });

  test('does not inspect length on a rejected non-array expectation', async () => {
    let calls = 0;
    const invalid = Object.defineProperty({}, 'length', { get() { calls++; return 1; } });
    await rejects(valid, 'INVALID_EXPECTATION', { expectedFiles: invalid });
    expect(calls).toBe(0);
  });

  test('never invokes a foreign error code getter while sanitizing rejection', async () => {
    let calls = 0;
    const foreign = Object.defineProperty({}, 'code', {
      get() { calls++; throw new Error('C12_FAKE_SECRET_SENTINEL'); }
    });
    const chunks = { async *[Symbol.asyncIterator]() { throw foreign; } };
    await expect(inspectC12Snapshot({ chunks, nativeId, expectedFiles: expected, limits }))
      .rejects.toMatchObject({
        code: 'C12_INSPECTION_MALFORMED_INPUT', message: 'C12 inspection refused (MALFORMED_INPUT)'
      });
    expect(calls).toBe(0);
  });

  test('rejects an async-iterator accessor without invoking it', async () => {
    let calls = 0;
    const chunks = Object.defineProperty({}, Symbol.asyncIterator, {
      get() { calls++; throw new Error('C12_FAKE_SECRET_SENTINEL'); }
    });
    await expect(inspectC12Snapshot({ chunks, nativeId, expectedFiles: expected, limits }))
      .rejects.toMatchObject({ code: 'C12_INSPECTION_INVALID_CHUNKS' });
    expect(calls).toBe(0);
  });

  test('snapshots expected metadata and limits before awaiting the chunk iterator', async () => {
    const mutableExpected = expected.map((entry) => ({ ...entry }));
    const mutableLimits = { ...limits };
    async function* delayed() {
      mutableExpected[0].size = 99;
      mutableLimits.maxFileBytes = 1;
      yield lines(valid);
    }
    await expect(inspectC12Snapshot({
      chunks: delayed(), nativeId, expectedFiles: mutableExpected, limits: mutableLimits
    })).resolves.toMatchObject({ payloadBytes: 2 });
  });
});
