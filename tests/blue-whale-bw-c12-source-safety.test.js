'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const source = require('../tools/blue-whale/bw-c20-synthetic-evaluation/c12-source');

let root;
beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'c12-source-safety-')); fs.chmodSync(root, 0o700); });
afterEach(() => { jest.restoreAllMocks(); fs.rmSync(root, { recursive: true, force: true }); });

async function corpus(name = 'generated', extra = {}) {
  const runRoot = path.join(root, name); fs.mkdirSync(runRoot, { mode: 0o700 });
  return source.generateC12Corpus({ runRoot, initialDays: 2, framesPerDay: 1, appendDays: 1,
    startDate: '2024-01-01', calibration: true, ...extra });
}
function appendArguments(generated, extra = {}) {
  return { sourceRoot: generated.sourceRoot, appendRoot: generated.appendRoot,
    expectedFiles: generated.append, ...extra };
}
function jpegFiles(directory) {
  let count = 0;
  for (const item of fs.readdirSync(directory, { withFileTypes: true })) {
    const child = path.join(directory, item.name);
    if (item.isDirectory()) count += jpegFiles(child);
    else if (item.name.endsWith('.jpg')) count++;
  }
  return count;
}
function makePrivateFixtureDirectories(directory) {
  fs.chmodSync(directory, 0o700);
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    if (entry.isDirectory()) makePrivateFixtureDirectories(path.join(directory, entry.name));
  }
}

test('all generated directories are private even under a permissive inherited umask', async () => {
  const previous = process.umask(0o022);
  let generated;
  try { generated = await corpus(); } finally { process.umask(previous); }
  function check(directory) {
    expect(fs.statSync(directory).mode & 0o777).toBe(0o700);
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      if (entry.isDirectory()) check(path.join(directory, entry.name));
    }
  }
  check(generated.sourceRoot); check(generated.appendRoot);
  fs.chmodSync(path.join(generated.sourceRoot, 'timelapse'), 0o755);
  await expect(source.verifyC12Tree({ root: generated.sourceRoot, expectedFiles: generated.initial }))
    .rejects.toMatchObject({ code: 'C12_SOURCE_DIRECTORY_INVALID' });
});

test('append refuses an ancestor symlink instead of reading an outside copy', async () => {
  const generated = await corpus();
  const inside = path.join(generated.appendRoot, 'timelapse');
  const parked = path.join(root, 'parked');
  const outside = path.join(root, 'outside');
  fs.cpSync(inside, outside, { recursive: true, preserveTimestamps: true });
  makePrivateFixtureDirectories(outside);
  fs.renameSync(inside, parked); fs.symlinkSync(outside, inside);
  const target = path.join(generated.sourceRoot, generated.append[0].path);
  await expect(source.applyC12Append(appendArguments(generated))).rejects.toMatchObject({ code: 'C12_SOURCE_IO_FAILED' });
  expect(fs.existsSync(target)).toBe(false);
  expect(jpegFiles(outside)).toBe(1);
});

test('an output-path swap cannot redirect descriptor-bound timestamp updates', async () => {
  const generated = await corpus();
  const item = generated.append[0];
  const target = path.join(generated.sourceRoot, item.path);
  const outside = path.join(root, 'victim');
  fs.writeFileSync(outside, 'retain outside fixture', { mode: 0o600 });
  fs.utimesSync(outside, 946684800, 946684800);
  const before = fs.statSync(outside).mtimeMs;
  const open = fs.promises.open.bind(fs.promises);
  let swapped = false;
  jest.spyOn(fs.promises, 'open').mockImplementation(async (name, flags, mode) => {
    const handle = await open(name, flags, mode);
    if ((flags & fs.constants.O_CREAT) && name.endsWith(path.basename(item.path))) {
      const chmod = handle.chmod.bind(handle);
      handle.chmod = async value => {
        await chmod(value);
        fs.renameSync(target, path.join(root, 'retained-owned-file'));
        fs.symlinkSync(outside, target); swapped = true;
      };
    }
    return handle;
  });
  await expect(source.applyC12Append(appendArguments(generated)))
    .rejects.toMatchObject({ code: 'C12_SOURCE_TARGET_DRIFT' });
  expect(swapped).toBe(true);
  expect(fs.statSync(outside).mtimeMs).toBe(before);
  expect(fs.readFileSync(outside, 'utf8')).toBe('retain outside fixture');
  expect(fs.lstatSync(target).isSymbolicLink()).toBe(true);
});

test('aggregate append quotas refuse before creating directories or payload files', async () => {
  const generated = await corpus();
  const target = path.join(generated.sourceRoot, generated.append[0].path);
  await expect(source.applyC12Append(appendArguments(generated, {
    limits: { maxPayloadEntries: 17000, maxFileBytes: 2097152, maxTotalBytes: 1 }
  }))).rejects.toMatchObject({ code: 'C12_SOURCE_QUOTA_EXCEEDED' });
  expect(fs.existsSync(path.dirname(target))).toBe(false);
  expect(jpegFiles(generated.sourceRoot)).toBe(2);
});

test('generation gives later batches only the remaining combined allowance', async () => {
  const known = await corpus('known');
  const maximumOne = known.initial[0].size + 1;
  const runRoot = path.join(root, 'limited'); fs.mkdirSync(runRoot, { mode: 0o700 });
  await expect(source.generateC12Corpus({ runRoot, initialDays: 2, framesPerDay: 1, appendDays: 1,
    startDate: '2024-01-01', calibration: true,
    limits: { maxPayloadEntries: 17000, maxFileBytes: 2097152, maxTotalBytes: maximumOne } }))
    .rejects.toMatchObject({ code: 'C12_SOURCE_GENERATOR_FAILED' });
  expect(jpegFiles(path.join(runRoot, 'source'))).toBe(1);
});

test('copying a growing append input never reads or writes past its frozen size', async () => {
  const generated = await corpus();
  const item = generated.append[0];
  const inputPath = path.join(generated.appendRoot, item.path);
  const target = path.join(generated.sourceRoot, item.path);
  const open = fs.promises.open.bind(fs.promises);
  let changed = false, readBytes = 0;
  jest.spyOn(fs.promises, 'open').mockImplementation(async (name, flags, mode) => {
    const handle = await open(name, flags, mode);
    if (!(flags & fs.constants.O_CREAT) && !(flags & fs.constants.O_DIRECTORY) && name.endsWith(path.basename(item.path))) {
      const read = handle.read.bind(handle);
      handle.read = async (...args) => {
        if (!changed) { fs.appendFileSync(inputPath, Buffer.alloc(65536)); changed = true; }
        const result = await read(...args); readBytes += result.bytesRead; return result;
      };
    }
    return handle;
  });
  await expect(source.applyC12Append(appendArguments(generated)))
    .rejects.toMatchObject({ code: 'C12_SOURCE_CONTENT_MISMATCH' });
  expect(changed).toBe(true);
  expect(readBytes).toBe(item.size);
  expect(fs.statSync(target).size).toBeLessThanOrEqual(item.size);
});

test('an opened replacement is rejected before any of its content is read', async () => {
  const generated = await corpus();
  const item = generated.initial[0];
  const outside = path.join(root, 'larger.bin');
  fs.writeFileSync(outside, Buffer.alloc(item.size + 1), { mode: 0o600 });
  const open = fs.promises.open.bind(fs.promises);
  let replacement, reads;
  jest.spyOn(fs.promises, 'open').mockImplementation(async (name, flags, mode) => {
    if (!(flags & fs.constants.O_DIRECTORY) && name.endsWith(path.basename(item.path))) {
      replacement = await open(outside, flags, mode);
      reads = jest.spyOn(replacement, 'read'); return replacement;
    }
    return open(name, flags, mode);
  });
  await expect(source.verifyC12Tree({ root: generated.sourceRoot, expectedFiles: generated.initial }))
    .rejects.toMatchObject({ code: 'C12_SOURCE_FILE_DRIFT' });
  expect(reads).not.toHaveBeenCalled();
  expect(replacement.fd).toBe(-1);
});

test('foreign C12-looking errors are reconstructed without message, cause or getter leakage', async () => {
  const foreign = Object.assign(Error('C12_FAKE_SECRET_SENTINEL'), {
    code: 'C12_SOURCE_INVALID_SPEC', cause: Error('C12_FAKE_SECRET_CAUSE')
  });
  const input = new Proxy({}, { getPrototypeOf() { throw foreign; } });
  await expect(source.generateC12Corpus(input)).rejects.toMatchObject({
    code: 'C12_SOURCE_INVALID_SPEC', message: 'C12_SOURCE_INVALID_SPEC'
  });
  let calls = 0;
  const accessor = Object.defineProperty({}, 'code', { get() { calls++; throw Error('private'); } });
  await expect(source.generateC12Corpus(new Proxy({}, { getPrototypeOf() { throw accessor; } })))
    .rejects.toMatchObject({ code: 'C12_SOURCE_IO_FAILED', message: 'C12_SOURCE_IO_FAILED' });
  expect(calls).toBe(0);
});

test('the profile budget can stop generation before any output directories exist', async () => {
  const runRoot = path.join(root, 'budget'); fs.mkdirSync(runRoot, { mode: 0o700 });
  await expect(source.generateC12Corpus({ runRoot, initialDays: 2, framesPerDay: 1, appendDays: 1,
    startDate: '2024-01-01', calibration: true }, { checkBudget: () => 10 }))
    .rejects.toMatchObject({ code: 'C12_SOURCE_BUDGET_EXCEEDED' });
  expect(fs.readdirSync(runRoot)).toEqual([]);
});
