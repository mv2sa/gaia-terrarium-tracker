'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const source = require('../tools/blue-whale/bw-c20-synthetic-evaluation/c12-source');

let root;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-c12-'));
  fs.chmodSync(root, 0o700);
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

test('generates and verifies bounded calibration source and frozen append', async () => {
  const generated = await source.generateC12Corpus({ runRoot: root, initialDays: 2, framesPerDay: 1,
    appendDays: 1, startDate: '2024-01-01', calibration: true });
  expect(generated.generation.status).toBe('CALIBRATION_ONLY');
  expect(generated.generation.totalFiles).toBe(3);
  expect(Array.isArray(generated.initial)).toBe(true);
  expect(generated.initial).toHaveLength(2);
  expect(generated.append).toHaveLength(1);
  expect(await source.verifyC12Tree({ root: generated.sourceRoot, expectedFiles: generated.initial }))
    .toMatchObject({ fileCount: 2 });
  const before = fs.readFileSync(path.join(generated.sourceRoot, generated.initial[0].path));
  const args = { sourceRoot: generated.sourceRoot, appendRoot: generated.appendRoot, expectedFiles: generated.append };
  const copied = await source.applyC12Append(args);
  expect(copied.fileCount).toBe(1);
  expect(await source.verifyC12Tree({ root: generated.sourceRoot,
    expectedFiles: [...generated.initial, ...generated.append] })).toMatchObject({ fileCount: 3 });
  await source.resetC12Append(args);
  expect(await source.verifyC12Tree({ root: generated.sourceRoot, expectedFiles: generated.initial }))
    .toMatchObject({ fileCount: 2 });
  expect(fs.readFileSync(path.join(generated.sourceRoot, generated.initial[0].path))).toEqual(before);
});

test('rejects invalid bounds and preserves an exclusive append collision', async () => {
  await expect(source.generateC12Corpus({ runRoot: root, initialDays: 366, framesPerDay: 1,
    appendDays: 1, startDate: '2024-01-01', calibration: false })).rejects.toMatchObject({ code: 'C12_SOURCE_INVALID_DAYS' });
  const g = await source.generateC12Corpus({ runRoot: root, initialDays: 2, framesPerDay: 1,
    appendDays: 1, startDate: '2024-01-01', calibration: true });
  const append = g.append[0];
  const collision = path.join(g.sourceRoot, append.path);
  fs.mkdirSync(path.dirname(collision), { recursive: true, mode: 0o700 });
  fs.writeFileSync(collision, Buffer.from('keep'));
  await expect(source.applyC12Append({ sourceRoot: g.sourceRoot, appendRoot: g.appendRoot,
    expectedFiles: g.append })).rejects.toBeTruthy();
  expect(fs.readFileSync(collision)).toEqual(Buffer.from('keep'));
  expect((await source.measureC12Allocation({ root: g.sourceRoot })).logicalBytes).toBeGreaterThan(0);
});

test('independent streamed digest detects changed bytes', async () => {
  const g = await source.generateC12Corpus({ runRoot: root, initialDays: 2, framesPerDay: 1,
    appendDays: 1, startDate: '2024-01-01', calibration: true });
  const target = path.join(g.sourceRoot, g.initial[0].path);
  const bytes = fs.readFileSync(target);
  expect(crypto.createHash('sha256').update(bytes).digest('hex')).toMatch(/^[0-9a-f]{64}$/);
  fs.appendFileSync(target, Buffer.from([0]));
  await expect(source.verifyC12Tree({ root: g.sourceRoot, expectedFiles: g.initial }))
    .rejects.toMatchObject({ code: 'C12_SOURCE_CONTENT_MISMATCH' });
});

test('rejects accessor-bearing specifications without invoking getters', async () => {
  let invoked = false;
  const input = { initialDays: 2, framesPerDay: 1, appendDays: 1, startDate: '2024-01-01',
    calibration: true, runRoot: root };
  Object.defineProperty(input, 'limits', { enumerable: true, get() { invoked = true; return {}; } });
  await expect(source.generateC12Corpus(input)).rejects.toMatchObject({ code: 'C12_SOURCE_INVALID_SPEC' });
  expect(invoked).toBe(false);
});

test('fresh and renamed source trees verify only against explicit expectations', async () => {
  const g = await source.generateC12Corpus({ runRoot: root, initialDays: 2, framesPerDay: 1,
    appendDays: 1, startDate: '2024-01-01', calibration: true });
  const fresh = path.join(root, 'fresh');
  fs.cpSync(g.sourceRoot, fresh, { recursive: true });
  function privateFixtureDirectories(directory) {
    fs.chmodSync(directory, 0o700);
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      if (entry.isDirectory()) privateFixtureDirectories(path.join(directory, entry.name));
    }
  }
  privateFixtureDirectories(fresh);
  for (const item of g.initial) {
    fs.utimesSync(path.join(fresh, item.path), item.mtimeMs / 1000, item.mtimeMs / 1000);
  }
  expect(await source.verifyC12Tree({ root: fresh, expectedFiles: g.initial })).toMatchObject({ fileCount: 2 });
  await expect(source.verifyC12Tree({ root: fresh })).rejects.toMatchObject({ code: 'C12_SOURCE_INVALID_EXPECTATIONS' });
  await expect(source.verifyC12Tree({ root: fresh, expectedFiles: [{ ...g.initial[0], path: '../escape.jpg' }] }))
    .rejects.toMatchObject({ code: 'C12_SOURCE_INVALID_EXPECTATIONS' });
});

test('rejects root identity drift, symlinks, and hardlinks', async () => {
  const g = await source.generateC12Corpus({ runRoot: root, initialDays: 2, framesPerDay: 1,
    appendDays: 1, startDate: '2024-01-01', calibration: true });
  const file = path.join(g.sourceRoot, g.initial[0].path);
  const linked = `${file}.link`;
  fs.linkSync(file, linked);
  await expect(source.verifyC12Tree({ root: g.sourceRoot, expectedFiles: g.initial }))
    .rejects.toMatchObject({ code: 'C12_SOURCE_FILE_INVALID' });
  fs.unlinkSync(linked);
  const symlink = path.join(root, 'link');
  fs.symlinkSync(g.sourceRoot, symlink);
  await expect(source.verifyC12Tree({ root: symlink, expectedFiles: g.initial })).rejects.toBeTruthy();
  const renamed = path.join(root, 'renamed');
  fs.renameSync(g.sourceRoot, renamed);
  fs.mkdirSync(g.sourceRoot);
  fs.chmodSync(g.sourceRoot, 0o700);
  await expect(source.verifyC12Tree({ root: g.sourceRoot, expectedFiles: g.initial }))
    .rejects.toMatchObject({ code: 'C12_SOURCE_MEMBERSHIP_MISMATCH' });
});

test('rejects invalid metadata and enforces allocation walker entry bound', async () => {
  const empty = path.join(root, 'empty');
  fs.mkdirSync(empty, { mode: 0o700 });
  await expect(source.verifyC12Tree({ root: empty, expectedFiles: [] }))
    .resolves.toMatchObject({ fileCount: 0 });
  await expect(source.measureC12Allocation({ root: empty, maxEntries: 0 }))
    .rejects.toMatchObject({ code: 'C12_SOURCE_INVALID_LIMITS' });
  fs.writeFileSync(path.join(empty, 'extra'), 'x');
  await expect(source.measureC12Allocation({ root: empty, maxEntries: 1 }))
    .resolves.toMatchObject({ fileCount: 1, logicalBytes: 1 });
  fs.writeFileSync(path.join(empty, 'second'), 'y');
  await expect(source.measureC12Allocation({ root: empty, maxEntries: 1 }))
    .rejects.toMatchObject({ code: 'C12_SOURCE_ENTRY_QUOTA' });
  await expect(source.measureC12Allocation({ root: empty, maxEntries: 0 }))
    .rejects.toMatchObject({ code: 'C12_SOURCE_INVALID_LIMITS' });
});

test('reset refuses unknown ownership and retains modified append member', async () => {
  const g = await source.generateC12Corpus({ runRoot: root, initialDays: 2, framesPerDay: 1,
    appendDays: 1, startDate: '2024-01-01', calibration: true });
  const args = { sourceRoot: g.sourceRoot, appendRoot: g.appendRoot, expectedFiles: g.append };
  await expect(source.resetC12Append(args)).rejects.toMatchObject({ code: 'C12_SOURCE_OWNERSHIP_UNKNOWN' });
  await source.applyC12Append({ sourceRoot: g.sourceRoot, appendRoot: g.appendRoot, expectedFiles: g.append });
  const target = path.join(g.sourceRoot, g.append[0].path);
  fs.appendFileSync(target, 'drift');
  await expect(source.resetC12Append(args))
    .rejects.toMatchObject({ code: 'C12_SOURCE_RESET_OWNERSHIP_MISMATCH' });
  expect(fs.existsSync(target)).toBe(true);
});

test('reset refuses foreign contents in directories it created', async () => {
  const g = await source.generateC12Corpus({ runRoot: root, initialDays: 2, framesPerDay: 1,
    appendDays: 1, startDate: '2024-01-01', calibration: true });
  const args = { sourceRoot: g.sourceRoot, appendRoot: g.appendRoot, expectedFiles: g.append };
  await source.applyC12Append(args);
  const member = path.join(g.sourceRoot, g.append[0].path);
  const extra = path.join(path.dirname(member), 'foreign');
  fs.writeFileSync(extra, 'retain', { mode: 0o600 });
  await expect(source.resetC12Append(args)).rejects.toMatchObject({ code: 'C12_SOURCE_RESET_OWNERSHIP_MISMATCH' });
  expect(fs.existsSync(member)).toBe(true);
  expect(fs.existsSync(extra)).toBe(true);
});

test('failed empty-directory removal retains the reset witness', async () => {
  const g = await source.generateC12Corpus({ runRoot: root, initialDays: 2, framesPerDay: 1,
    appendDays: 1, startDate: '2024-01-01', calibration: true });
  const args = { sourceRoot: g.sourceRoot, appendRoot: g.appendRoot, expectedFiles: g.append };
  await source.applyC12Append(args);
  const remove = jest.spyOn(fs.promises, 'rmdir').mockRejectedValue(Object.assign(new Error('injected'), { code: 'EIO' }));
  try {
    await expect(source.resetC12Append(args)).rejects.toMatchObject({ code: 'C12_SOURCE_RESET_FAILED' });
  } finally {
    remove.mockRestore();
  }
});

test('reset fences a source-root identity and permission drift before deletion', async () => {
  const g = await source.generateC12Corpus({ runRoot: root, initialDays: 2, framesPerDay: 1,
    appendDays: 1, startDate: '2024-01-01', calibration: true });
  const args = { sourceRoot: g.sourceRoot, appendRoot: g.appendRoot, expectedFiles: g.append };
  await source.applyC12Append(args);
  const appended = path.join(g.sourceRoot, g.append[0].path);
  fs.chmodSync(g.sourceRoot, 0o755);
  await expect(source.resetC12Append(args)).rejects.toMatchObject({ code: 'C12_SOURCE_ROOT_INVALID' });
  expect(fs.existsSync(appended)).toBe(true);
  fs.chmodSync(g.sourceRoot, 0o700);
  await source.resetC12Append(args);
});

test('rejects malformed specifications, dates, limits, quotas, and reused output roots', async () => {
  const base = { runRoot: root, initialDays: 2, framesPerDay: 1, appendDays: 1,
    startDate: '2024-01-01', calibration: true };
  await expect(source.generateC12Corpus(null)).rejects.toMatchObject({ code: 'C12_SOURCE_INVALID_SPEC' });
  await expect(source.generateC12Corpus({ ...base, startDate: '2024-02-30' }))
    .rejects.toMatchObject({ code: 'C12_SOURCE_INVALID_SPEC' });
  await expect(source.generateC12Corpus({ ...base, runRoot: 42 }))
    .rejects.toMatchObject({ code: 'C12_SOURCE_INVALID_SPEC' });
  await expect(source.generateC12Corpus({ ...base, runRoot: path.join(root, 'missing') }))
    .rejects.toMatchObject({ code: 'C12_SOURCE_RUNROOT_INVALID' });
  await expect(source.generateC12Corpus({ ...base, limits: { maxEntries: 2 } }))
    .rejects.toMatchObject({ code: 'C12_SOURCE_INVALID_LIMITS' });
  for (const limits of [
    { maxPayloadEntries: 0, maxFileBytes: 10, maxTotalBytes: 10 },
    { maxPayloadEntries: 17001, maxFileBytes: 10, maxTotalBytes: 10 },
    { maxPayloadEntries: 2, maxFileBytes: 0, maxTotalBytes: 10 },
    { maxPayloadEntries: 2, maxFileBytes: 2097153, maxTotalBytes: 10 },
    { maxPayloadEntries: 2, maxFileBytes: 10, maxTotalBytes: 0 },
    { maxPayloadEntries: 2, maxFileBytes: 10, maxTotalBytes: 21474836481 }
  ]) {
    await expect(source.generateC12Corpus({ ...base, limits }))
      .rejects.toMatchObject({ code: 'C12_SOURCE_INVALID_LIMITS' });
  }
  await expect(source.generateC12Corpus({ ...base, limits: {
    maxPayloadEntries: 1, maxFileBytes: 1000, maxTotalBytes: 1000
  } })).rejects.toMatchObject({ code: 'C12_SOURCE_ENTRY_QUOTA' });
  await source.generateC12Corpus(base);
  await expect(source.generateC12Corpus(base)).rejects.toMatchObject({ code: 'C12_SOURCE_ROOT_COLLISION' });
});

test('expected-frame validation refuses every malformed metadata field', async () => {
  const g = await source.generateC12Corpus({ runRoot: root, initialDays: 2, framesPerDay: 1,
    appendDays: 1, startDate: '2024-01-01', calibration: true });
  const valid = g.initial[0];
  const malformed = [
    null,
    { ...valid, path: 'timelapse/2024/99/01/x_20249901000000.jpg' },
    { ...valid, size: 0 },
    { ...valid, size: 2097153 },
    { ...valid, sha256: 'BAD' },
    { ...valid, mtimeMs: -1 },
    { ...valid, extra: true }
  ];
  for (const entry of malformed) {
    await expect(source.verifyC12Tree({ root: g.sourceRoot, expectedFiles: [entry] }))
      .rejects.toMatchObject({ code: 'C12_SOURCE_INVALID_EXPECTATIONS' });
  }
});

test('tree scan refuses invalid paths and files without private permissions', async () => {
  const g = await source.generateC12Corpus({ runRoot: root, initialDays: 2, framesPerDay: 1,
    appendDays: 1, startDate: '2024-01-01', calibration: true });
  const invalid = path.join(g.sourceRoot, 'timelapse/2024/01/01/not-a-frame.jpg');
  fs.writeFileSync(invalid, 'x', { mode: 0o600 });
  await expect(source.verifyC12Tree({ root: g.sourceRoot, expectedFiles: g.initial }))
    .rejects.toMatchObject({ code: 'C12_SOURCE_INVALID_PATH' });
  fs.rmSync(invalid);
  const target = path.join(g.sourceRoot, g.initial[0].path);
  fs.chmodSync(target, 0o644);
  await expect(source.verifyC12Tree({ root: g.sourceRoot, expectedFiles: g.initial }))
    .rejects.toMatchObject({ code: 'C12_SOURCE_FILE_INVALID' });
});

test('rejects sparse and duplicate expected inventories and finds unexpected entries', async () => {
  const g = await source.generateC12Corpus({ runRoot: root, initialDays: 2, framesPerDay: 1,
    appendDays: 1, startDate: '2024-01-01', calibration: true });
  const sparse = [];
  sparse.length = 1;
  await expect(source.verifyC12Tree({ root: g.sourceRoot, expectedFiles: sparse }))
    .rejects.toMatchObject({ code: 'C12_SOURCE_INVALID_EXPECTATIONS' });
  await expect(source.verifyC12Tree({ root: g.sourceRoot, expectedFiles: [g.initial[0], g.initial[0]] }))
    .rejects.toMatchObject({ code: 'C12_SOURCE_INVALID_EXPECTATIONS' });
  const unexpected = path.join(g.sourceRoot, 'unexpected');
  fs.writeFileSync(unexpected, 'x', { mode: 0o600 });
  await expect(source.verifyC12Tree({ root: g.sourceRoot, expectedFiles: g.initial }))
    .rejects.toMatchObject({ code: 'C12_SOURCE_EXTRA_ENTRY' });
  fs.rmSync(unexpected);
  fs.mkdirSync(path.join(g.sourceRoot, 'timelapse/9999/01/01'), { recursive: true, mode: 0o700 });
  await expect(source.verifyC12Tree({ root: g.sourceRoot, expectedFiles: g.initial }))
    .rejects.toMatchObject({ code: 'C12_SOURCE_MEMBERSHIP_MISMATCH' });
});

test('allocation rejects nonregular entries and unknown roots', async () => {
  const file = path.join(root, 'target');
  fs.writeFileSync(file, 'x');
  await expect(source.measureC12Allocation({ root: file })).rejects.toBeTruthy();
  const tree = path.join(root, 'tree');
  fs.mkdirSync(tree, { mode: 0o700 });
  fs.symlinkSync(file, path.join(tree, 'link'));
  await expect(source.measureC12Allocation({ root: tree })).rejects.toMatchObject({ code: 'C12_SOURCE_NONREGULAR' });
});

test('fixed generator failures and malformed bounded output are redacted', async () => {
  const common = { initialDays: 2, framesPerDay: 1, appendDays: 1,
    startDate: '2024-01-01', calibration: true };
  const run = name => {
    const dir = path.join(root, name);
    fs.mkdirSync(dir, { mode: 0o700 });
    return dir;
  };
  await expect(source.generateC12Corpus({ ...common, runRoot: run('failed') }, {
    commandRunner: async () => ({ code: 1, signal: null, stdout: '/private/name\n', stderr: 'secret', truncated: false })
  })).rejects.toMatchObject({ code: 'C12_SOURCE_GENERATOR_FAILED' });
  await expect(source.generateC12Corpus({ ...common, runRoot: run('truncated') }, {
    commandRunner: async () => ({ code: 0, stdout: '{}', stderr: '', truncated: true })
  })).rejects.toMatchObject({ code: 'C12_SOURCE_GENERATOR_FAILED' });
  await expect(source.generateC12Corpus({ ...common, runRoot: run('malformed') }, {
    commandRunner: async () => ({ code: 0, stdout: 'not-json', stderr: '', truncated: false })
  })).rejects.toMatchObject({ code: 'C12_SOURCE_GENERATOR_FAILED' });
  await expect(source.generateC12Corpus({ ...common, runRoot: run('rejected') }, {
    commandRunner: async () => { throw new Error('private diagnostic'); }
  })).rejects.toMatchObject({ code: 'C12_SOURCE_GENERATOR_FAILED' });
  await expect(source.generateC12Corpus({ ...common, runRoot: run('empty-result') }, {
    commandRunner: async () => ({})
  })).rejects.toMatchObject({ code: 'C12_SOURCE_GENERATOR_FAILED' });
  await expect(source.generateC12Corpus({ ...common, runRoot: run('wrong-count') }, {
    commandRunner: async () => ({ code: 0, signal: null, stdout: '{}', stderr: '', truncated: false })
  })).rejects.toMatchObject({ code: 'C12_SOURCE_GENERATOR_FAILED' });
  const publicRoot = path.join(root, 'public');
  fs.mkdirSync(publicRoot, { mode: 0o755 });
  await expect(source.generateC12Corpus({ ...common, runRoot: publicRoot }))
    .rejects.toMatchObject({ code: 'C12_SOURCE_RUNROOT_INVALID' });
});

test('read-only allocation separates sparse-file logical and allocated bytes', async () => {
  const tree = path.join(root, 'sparse');
  fs.mkdirSync(tree, { mode: 0o700 });
  const fd = fs.openSync(path.join(tree, 'sparse.bin'), 'w', 0o600);
  fs.ftruncateSync(fd, 1024 * 1024);
  fs.closeSync(fd);
  const result = await source.measureC12Allocation({ root: tree });
  expect(result.logicalBytes).toBe(1024 * 1024);
  expect(result.allocatedBytes).toBeLessThan(result.logicalBytes);
});
