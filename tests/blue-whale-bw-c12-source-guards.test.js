'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const source = require('../tools/blue-whale/bw-c20-synthetic-evaluation/c12-source');
const { runBoundedCommand } = require('../tools/blue-whale/bw-c20-synthetic-evaluation/safety');

let root;
beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'c12-source-guards-')); fs.chmodSync(root, 0o700); });
afterEach(() => { jest.restoreAllMocks(); fs.rmSync(root, { recursive: true, force: true }); });
function spec(extra = {}) {
  return { runRoot: root, initialDays: 2, framesPerDay: 1, appendDays: 1,
    startDate: '2024-01-01', calibration: true, ...extra };
}
const limits = Object.freeze({ maxPayloadEntries: 17000, maxFileBytes: 2097152, maxTotalBytes: 20 * 1024 ** 3 });
function args(g, extra = {}) {
  return { sourceRoot: g.sourceRoot, appendRoot: g.appendRoot, expectedFiles: g.append, ...extra };
}

test.each([null, [], Object.create({}), { extra: true }, { commandRunner: 'bad' }, { checkBudget: 1 }])
('rejects invalid execution dependency records %#', async dependencies => {
  await expect(source.generateC12Corpus(spec(), dependencies))
    .rejects.toMatchObject({ code: 'C12_SOURCE_INVALID_DEPENDENCY' });
  expect(fs.readdirSync(root)).toEqual([]);
});

test.each([
  { calibration: 'yes' }, { framesPerDay: 0 }, { framesPerDay: 47 }, { startDate: 1 },
  { startDate: '9999-12-31' }, { initialDays: 1 }, { appendDays: 2 }, { extra: true }
])('rejects invalid calendar/count specifications %# before output', async extra => {
  await expect(source.generateC12Corpus(spec(extra))).rejects.toMatchObject({ code: expect.stringMatching(/^C12_SOURCE_/) });
  expect(fs.readdirSync(root)).toEqual([]);
});

test.each([undefined, null, [], {}, { root: 1 }, { root: '/unknown', extra: true }])
('rejects malformed read-only API records %#', async options => {
  await expect(source.measureC12Allocation(options)).rejects.toMatchObject({ code: 'C12_SOURCE_INVALID_SPEC' });
});

test('budget errors are fixed failures without invoking an unbounded generator', async () => {
  const commandRunner = jest.fn();
  await expect(source.generateC12Corpus(spec(), { commandRunner, checkBudget: () => { throw Error('private'); } }))
    .rejects.toMatchObject({ code: 'C12_SOURCE_BUDGET_EXCEEDED', message: 'C12_SOURCE_BUDGET_EXCEEDED' });
  expect(commandRunner).not.toHaveBeenCalled();
});

test('declared helper success without independently present files cannot pass generation', async () => {
  const commandRunner = jest.fn(async () => ({ code: 0, signal: null, truncated: false,
    stdout: '{"count":1,"bytes":1}', stderr: '' }));
  await expect(source.generateC12Corpus(spec(), { commandRunner }))
    .rejects.toMatchObject({ code: 'C12_SOURCE_GENERATOR_FAILED' });
  expect(commandRunner).toHaveBeenCalledTimes(3);
});

test('two standalone full-preset frames exercise non-calibration generation without qualifying C12', async () => {
  const generated = await source.generateC12Corpus(spec({ calibration: false, initialDays: 1, appendDays: 1 }));
  expect(generated.generation.status).toBe('GENERATED');
  expect(generated.generation.totalFiles).toBe(2);
  expect(generated.generation.totalBytes).toBeLessThanOrEqual(2 * limits.maxFileBytes);
  expect(generated.generation.totalFiles).not.toBe(16836);
});

test('standalone medium presets preserve the independently predicted size groups', async () => {
  const generated = await source.generateC12Corpus(spec({ calibration: false, initialDays: 1,
    appendDays: 1, startDate: '2020-03-30' }));
  expect(generated.generation.sizeBuckets).toEqual([0, 1, 1, 0]);
  expect(generated.generation.totalFiles).toBe(2);
});

test('a finite profile budget is forwarded to each fixed generation batch', async () => {
  const checkBudget = jest.fn(() => 5000);
  const runner = jest.fn(runBoundedCommand);
  const generated = await source.generateC12Corpus(spec(), { checkBudget, commandRunner: runner });
  expect(generated.generation.totalFiles).toBe(3);
  expect(runner).toHaveBeenCalledTimes(3);
  expect(runner.mock.calls.map(([options]) => options.timeoutMs)).toEqual([2500, 2500, 2500]);
  expect(checkBudget.mock.calls.length).toBeGreaterThan(3);
});

test('read-only hashing obeys the remaining profile budget', async () => {
  const generated = await source.generateC12Corpus(spec());
  let remaining = 10000;
  await expect(source.verifyC12Tree({ root: generated.sourceRoot, expectedFiles: generated.initial },
    { checkBudget: () => (remaining -= 1000) }))
    .rejects.toMatchObject({ code: 'C12_SOURCE_BUDGET_EXCEEDED' });
});

test('metadata publication failure closes its exclusively created file handle', async () => {
  const open = fs.promises.open.bind(fs.promises);
  let published;
  jest.spyOn(fs.promises, 'open').mockImplementation(async (name, flags, mode) => {
    const handle = await open(name, flags, mode);
    if (name.endsWith('/expected.json')) {
      published = handle; handle.writeFile = jest.fn(async () => { throw Error('private publication'); });
    }
    return handle;
  });
  await expect(source.generateC12Corpus(spec())).rejects.toMatchObject({ code: 'C12_SOURCE_IO_FAILED' });
  expect(published.fd).toBe(-1);
});

test('accessor, prototype and hidden quota fields are rejected without evaluation', async () => {
  let calls = 0;
  const allocation = Object.defineProperty({ root }, 'maxEntries', {
    enumerable: true, get() { calls++; return 200000; }
  });
  await expect(source.measureC12Allocation(allocation)).rejects.toMatchObject({ code: 'C12_SOURCE_INVALID_SPEC' });
  const inherited = Object.assign(Object.create({ inherited: true }), limits);
  await expect(source.generateC12Corpus(spec({ limits: inherited })))
    .rejects.toMatchObject({ code: 'C12_SOURCE_INVALID_LIMITS' });
  const hidden = Object.defineProperty({ ...limits }, 'maxTotalBytes', {
    enumerable: false, value: limits.maxTotalBytes
  });
  await expect(source.generateC12Corpus(spec({ limits: hidden })))
    .rejects.toMatchObject({ code: 'C12_SOURCE_INVALID_LIMITS' });
  expect(calls).toBe(0);
});

test('hostile foreign error descriptors cannot escape redaction', async () => {
  const foreign = new Proxy({}, { getOwnPropertyDescriptor() { throw Error('C12_FAKE_SECRET_SENTINEL'); } });
  await expect(source.generateC12Corpus(new Proxy({}, { getPrototypeOf() { throw foreign; } })))
    .rejects.toMatchObject({ code: 'C12_SOURCE_IO_FAILED', message: 'C12_SOURCE_IO_FAILED' });
});

test.each([
  { maxPayloadEntries: 1 }, { maxTotalBytes: 1 }, { maxFileBytes: 1 }
])('scan limits apply before building an oversized inventory %#', async change => {
  const generated = await source.generateC12Corpus(spec());
  await expect(source.verifyC12Tree({ root: generated.sourceRoot, expectedFiles: [], limits: { ...limits, ...change } }))
    .rejects.toMatchObject({ code: expect.stringMatching(/^C12_SOURCE_(?:QUOTA_EXCEEDED|FILE_INVALID)$/) });
});

test('private directory identity is checked again after traversal', async () => {
  const generated = await source.generateC12Corpus(spec());
  const original = path.join(generated.sourceRoot, 'timelapse');
  const open = fs.promises.open.bind(fs.promises);
  let changed = false;
  jest.spyOn(fs.promises, 'open').mockImplementation(async (name, flags, mode) => {
    const handle = await open(name, flags, mode);
    if (!changed && (flags & fs.constants.O_DIRECTORY) && name.endsWith('/timelapse')) {
      fs.renameSync(original, path.join(root, 'retained-tree'));
      fs.mkdirSync(original, { mode: 0o700 }); changed = true;
    }
    return handle;
  });
  await expect(source.verifyC12Tree({ root: generated.sourceRoot, expectedFiles: generated.initial }))
    .rejects.toMatchObject({ code: 'C12_SOURCE_IDENTITY_DRIFT' });
  expect(changed).toBe(true);
});

test('a changing opened input is rejected without reading its appended tail', async () => {
  const generated = await source.generateC12Corpus(spec());
  const item = generated.initial[0]; const filename = path.join(generated.sourceRoot, item.path);
  const open = fs.promises.open.bind(fs.promises);
  let changed = false, consumed = 0;
  jest.spyOn(fs.promises, 'open').mockImplementation(async (name, flags, mode) => {
    const handle = await open(name, flags, mode);
    if (!(flags & fs.constants.O_DIRECTORY) && name.endsWith(path.basename(item.path))) {
      const read = handle.read.bind(handle);
      handle.read = async (...input) => {
        const result = await read(...input); consumed += result.bytesRead;
        if (!changed) { fs.appendFileSync(filename, 'x'); changed = true; }
        return result;
      };
    }
    return handle;
  });
  await expect(source.verifyC12Tree({ root: generated.sourceRoot, expectedFiles: generated.initial }))
    .rejects.toMatchObject({ code: 'C12_SOURCE_FILE_DRIFT' });
  expect(consumed).toBe(item.size);
});

test('source-root incarnation changes fence append cleanup without deleting the retained original', async () => {
  const generated = await source.generateC12Corpus(spec());
  await source.applyC12Append(args(generated));
  const retained = path.join(root, 'retained-root');
  fs.renameSync(generated.sourceRoot, retained);
  fs.mkdirSync(generated.sourceRoot, { mode: 0o700 });
  await expect(source.resetC12Append(args(generated))).rejects.toMatchObject({ code: 'C12_SOURCE_IDENTITY_DRIFT' });
  expect(fs.existsSync(path.join(retained, generated.append[0].path))).toBe(true);
});

test('a renamed root ancestor cannot turn an alias into cleanup authority', async () => {
  const nested = path.join(root, 'nested'); fs.mkdirSync(nested, { mode: 0o700 });
  const generated = await source.generateC12Corpus(spec({ runRoot: nested }));
  await source.applyC12Append(args(generated));
  const retained = path.join(root, 'retained');
  fs.renameSync(nested, retained); fs.symlinkSync(retained, nested);
  await expect(source.resetC12Append(args(generated))).rejects.toMatchObject({ code: 'C12_SOURCE_ROOT_INVALID' });
  expect(fs.existsSync(path.join(retained, 'source', generated.append[0].path))).toBe(true);
});

test('append refuses unowned, aliased, badly typed and combined-overquota roots', async () => {
  const generated = await source.generateC12Corpus(spec());
  await expect(source.applyC12Append(args(generated, { sourceRoot: 1 })))
    .rejects.toMatchObject({ code: 'C12_SOURCE_INVALID_SPEC' });
  await expect(source.applyC12Append(args(generated, { sourceRoot: root })))
    .rejects.toMatchObject({ code: 'C12_SOURCE_OWNERSHIP_UNKNOWN' });
  await expect(source.applyC12Append(args(generated, { sourceRoot: generated.appendRoot })))
    .rejects.toMatchObject({ code: 'C12_SOURCE_OWNERSHIP_UNKNOWN' });
  await expect(source.applyC12Append(args(generated, { appendRoot: generated.sourceRoot })))
    .rejects.toMatchObject({ code: 'C12_SOURCE_OWNERSHIP_UNKNOWN' });
  await expect(source.applyC12Append(args(generated, { limits: { ...limits, maxPayloadEntries: 2 } })))
    .rejects.toMatchObject({ code: 'C12_SOURCE_QUOTA_EXCEEDED' });
  expect(fs.existsSync(path.join(generated.sourceRoot, generated.append[0].path))).toBe(false);
});

test('every public I/O path rejects non-function budget ports', async () => {
  const generated = await source.generateC12Corpus(spec());
  await expect(source.verifyC12Tree({ root: generated.sourceRoot, expectedFiles: generated.initial }, { checkBudget: 1 }))
    .rejects.toMatchObject({ code: 'C12_SOURCE_INVALID_DEPENDENCY' });
  await expect(source.applyC12Append(args(generated), { checkBudget: 1 }))
    .rejects.toMatchObject({ code: 'C12_SOURCE_INVALID_DEPENDENCY' });
  await expect(source.measureC12Allocation({ root }, { checkBudget: 1 }))
    .rejects.toMatchObject({ code: 'C12_SOURCE_INVALID_DEPENDENCY' });
});

test('append checks the opened input private mode before creating a payload', async () => {
  const generated = await source.generateC12Corpus(spec());
  fs.chmodSync(path.join(generated.appendRoot, generated.append[0].path), 0o644);
  await expect(source.applyC12Append(args(generated))).rejects.toMatchObject({ code: 'C12_SOURCE_CONTENT_MISMATCH' });
  expect(fs.existsSync(path.join(generated.sourceRoot, generated.append[0].path))).toBe(false);
});

test('a disagreeing output descriptor identity cannot be adopted after copying', async () => {
  const generated = await source.generateC12Corpus(spec());
  const item = generated.append[0]; const open = fs.promises.open.bind(fs.promises);
  jest.spyOn(fs.promises, 'open').mockImplementation(async (name, flags, mode) => {
    const handle = await open(name, flags, mode);
    if ((flags & fs.constants.O_CREAT) && name.endsWith(path.basename(item.path))) {
      const observed = handle.stat.bind(handle); let calls = 0;
      handle.stat = async () => {
        const value = await observed();
        return ++calls === 2 ? Object.assign(Object.create(value), { ino: value.ino + 1 }) : value;
      };
    }
    return handle;
  });
  await expect(source.applyC12Append(args(generated))).rejects.toMatchObject({ code: 'C12_SOURCE_TARGET_DRIFT' });
  await expect(source.resetC12Append(args(generated))).rejects.toMatchObject({ code: 'C12_SOURCE_OWNERSHIP_UNKNOWN' });
});

test('reset rechecks each file incarnation immediately before unlink', async () => {
  const generated = await source.generateC12Corpus(spec());
  const item = generated.append[0];
  await source.applyC12Append(args(generated));
  const lstat = fs.promises.lstat.bind(fs.promises); let seen = 0;
  jest.spyOn(fs.promises, 'lstat').mockImplementation(async name => {
    const value = await lstat(name);
    if (name.endsWith(path.basename(item.path)) && ++seen === 2) {
      return Object.assign(Object.create(value), { ino: value.ino + 1 });
    }
    return value;
  });
  await expect(source.resetC12Append(args(generated))).rejects.toMatchObject({ code: 'C12_SOURCE_RESET_OWNERSHIP_MISMATCH' });
  expect(fs.existsSync(path.join(generated.sourceRoot, item.path))).toBe(true);
});

test('reset preserves a same-inode modification made after its full preflight', async () => {
  const generated = await source.generateC12Corpus(spec());
  const item = generated.append[0]; const filename = path.join(generated.sourceRoot, item.path);
  await source.applyC12Append(args(generated));
  const lstat = fs.promises.lstat.bind(fs.promises); let seen = 0;
  jest.spyOn(fs.promises, 'lstat').mockImplementation(async name => {
    if (name.endsWith(path.basename(item.path)) && ++seen === 2) fs.appendFileSync(filename, 'drift');
    return lstat(name);
  });
  await expect(source.resetC12Append(args(generated))).rejects.toMatchObject({ code: 'C12_SOURCE_RESET_OWNERSHIP_MISMATCH' });
  expect(fs.readFileSync(filename).subarray(-5).toString()).toBe('drift');
});

test('reset does not adopt a replacement empty directory after final file removal', async () => {
  const generated = await source.generateC12Corpus(spec());
  const item = generated.append[0]; const directory = path.dirname(path.join(generated.sourceRoot, item.path));
  await source.applyC12Append(args(generated));
  const retained = path.join(root, 'retained-owned-directory');
  const lstat = fs.promises.lstat.bind(fs.promises); let seen = 0;
  jest.spyOn(fs.promises, 'lstat').mockImplementation(async name => {
    const observed = await lstat(name);
    if (name.endsWith('/03') && ++seen === 3) {
      fs.renameSync(directory, retained); fs.mkdirSync(directory, { mode: 0o700 });
    }
    return observed;
  });
  await expect(source.resetC12Append(args(generated))).rejects.toMatchObject({ code: 'C12_SOURCE_RESET_OWNERSHIP_MISMATCH' });
  expect(fs.existsSync(directory)).toBe(true);
  expect(fs.existsSync(retained)).toBe(true);
});

test('a zero-length output write fails closed and cannot acquire reset authority', async () => {
  const generated = await source.generateC12Corpus(spec());
  const item = generated.append[0]; const open = fs.promises.open.bind(fs.promises);
  jest.spyOn(fs.promises, 'open').mockImplementation(async (name, flags, mode) => {
    const handle = await open(name, flags, mode);
    if ((flags & fs.constants.O_CREAT) && name.endsWith(path.basename(item.path))) {
      handle.write = jest.fn(async () => ({ bytesWritten: 0 }));
    }
    return handle;
  });
  await expect(source.applyC12Append(args(generated))).rejects.toMatchObject({ code: 'C12_SOURCE_WRITE_FAILED' });
  expect(fs.statSync(path.join(generated.sourceRoot, item.path)).size).toBe(0);
  await expect(source.resetC12Append(args(generated))).rejects.toMatchObject({ code: 'C12_SOURCE_OWNERSHIP_UNKNOWN' });
});

test('post-close uncertainty retains the append fence and does not retry the released descriptor', async () => {
  const generated = await source.generateC12Corpus(spec());
  const item = generated.append[0]; const open = fs.promises.open.bind(fs.promises);
  let close;
  jest.spyOn(fs.promises, 'open').mockImplementation(async (name, flags, mode) => {
    const handle = await open(name, flags, mode);
    if ((flags & fs.constants.O_CREAT) && name.endsWith(path.basename(item.path))) {
      const original = handle.close.bind(handle);
      close = jest.fn(async () => { await original(); throw Error('uncertain release'); });
      handle.close = close;
    }
    return handle;
  });
  await expect(source.applyC12Append(args(generated))).rejects.toMatchObject({ code: 'C12_SOURCE_FD_CLOSE_FAILED' });
  expect(close).toHaveBeenCalledTimes(1);
  await expect(source.applyC12Append(args(generated))).rejects.toMatchObject({ code: 'C12_SOURCE_APPEND_PENDING' });
});

test('copy readback is independent of its input-pass digest', async () => {
  const generated = await source.generateC12Corpus(spec());
  const item = generated.append[0]; const open = fs.promises.open.bind(fs.promises);
  let corrupted = false;
  jest.spyOn(fs.promises, 'open').mockImplementation(async (name, flags, mode) => {
    const handle = await open(name, flags, mode);
    if (!(flags & fs.constants.O_DIRECTORY) && !(flags & fs.constants.O_CREAT) &&
        name.endsWith(path.basename(item.path)) && fs.realpathSync(name).startsWith(`${generated.sourceRoot}/`)) {
      const read = handle.read.bind(handle);
      handle.read = async (...input) => {
        const result = await read(...input);
        if (result.bytesRead && !corrupted) { input[0][0] ^= 1; corrupted = true; }
        return result;
      };
    }
    return handle;
  });
  await expect(source.applyC12Append(args(generated))).rejects.toMatchObject({ code: 'C12_SOURCE_TARGET_DRIFT' });
  expect(corrupted).toBe(true);
});

test('allocation arithmetic refuses an unsafe block counter', async () => {
  const file = path.join(root, 'one'); fs.writeFileSync(file, 'x', { mode: 0o600 });
  const lstat = fs.promises.lstat.bind(fs.promises);
  jest.spyOn(fs.promises, 'lstat').mockImplementation(async name => {
    const value = await lstat(name);
    if (name.endsWith('/one')) return Object.assign(Object.create(value), { blocks: Number.MAX_SAFE_INTEGER });
    return value;
  });
  await expect(source.measureC12Allocation({ root })).rejects.toMatchObject({ code: 'C12_SOURCE_COUNTER_OVERFLOW' });
});

test('allocated bytes include directory blocks while logical bytes describe regular file contents', async () => {
  const child = path.join(root, 'directory'); fs.mkdirSync(child, { mode: 0o700 });
  const expected = (fs.statSync(root).blocks + fs.statSync(child).blocks) * 512;
  const value = await source.measureC12Allocation({ root });
  expect(value).toEqual({ allocatedBytes: expected, logicalBytes: 0, fileCount: 0, entryCount: 1 });
});
