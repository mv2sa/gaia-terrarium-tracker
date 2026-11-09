'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { fingerprintInputs } = require('../scripts/local-ci/input-fingerprint');
let root, a, b;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'input-fingerprint-'));
  a = path.join(root, 'a'); b = path.join(root, 'b'); fs.mkdirSync(a); fs.mkdirSync(b);
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));
const input = (id, file, kind = 'file', exclusions) => ({ id, path: file, kind, ...(exclusions ? { exclusions } : {}) });
const capture = (inputs, options = {}) => fingerprintInputs({ inputs, allowedRoots: [a, b], ...options });
test('stable order, logical identities, content and modes determine digest, not capture timestamps', () => {
  fs.writeFileSync(path.join(a, 'z'), 'z'); fs.writeFileSync(path.join(a, 'x'), 'x');
  fs.chmodSync(path.join(a, 'x'), 0o644);
  expect(fs.statSync(path.join(a, 'x')).mode & 0o777).toBe(0o644);
  const inputs = [input('tree', a, 'tree'), input('alias', path.join(a, 'x'))];
  const one = capture(inputs);
  expect(capture([...inputs].reverse())).toEqual(one);
  fs.utimesSync(path.join(a, 'x'), new Date(0), new Date(0)); expect(capture(inputs)).toEqual(one);
  expect(capture([input('renamed', a, 'tree')]).digest).not.toBe(one.digest);
  fs.chmodSync(path.join(a, 'x'), 0o600);
  expect(fs.statSync(path.join(a, 'x')).mode & 0o777).toBe(0o600);
  expect(capture(inputs).digest).not.toBe(one.digest);
});
test('same-sized changed bytes are re-read when mtime and reported file identity are restored', () => {
  const file = path.join(a, 'same-size');
  fs.writeFileSync(file, 'first');
  const stableTime = new Date('2020-01-02T03:04:05.000Z');
  fs.utimesSync(file, stableTime, stableTime);
  const original = fs.statSync(file), opened = new Map(), readSync = jest.fn(fs.readSync);
  const stableStat = stat => ({
    dev: original.dev, ino: original.ino, mode: original.mode, size: original.size,
    mtimeMs: original.mtimeMs, ctimeMs: original.ctimeMs,
    isFile: () => stat.isFile(), isDirectory: () => stat.isDirectory(), isSymbolicLink: () => stat.isSymbolicLink()
  });
  const io = {
    ...fs,
    lstatSync(target, ...args) {
      const stat = fs.lstatSync(target, ...args);
      return target === file ? stableStat(stat) : stat;
    },
    openSync(target, ...args) {
      const fd = fs.openSync(target, ...args);
      if (target === file) opened.set(fd, target);
      return fd;
    },
    fstatSync(fd, ...args) {
      const stat = fs.fstatSync(fd, ...args);
      return opened.has(fd) ? stableStat(stat) : stat;
    },
    readSync(...args) { return readSync(...args); },
    closeSync(fd, ...args) {
      const result = fs.closeSync(fd, ...args);
      opened.delete(fd);
      return result;
    }
  };
  const manifest = [input('same-size', file)];
  const before = fingerprintInputs({ inputs: manifest, allowedRoots: [a, b], fsImpl: io });
  fs.writeFileSync(file, 'other');
  fs.utimesSync(file, stableTime, stableTime);
  const restored = fs.statSync(file);
  expect(restored.size).toBe(original.size);
  expect(restored.mtimeMs).toBe(original.mtimeMs);
  expect(restored.ino).toBe(original.ino);

  const readsBeforeSecondCapture = readSync.mock.calls.length;
  const after = fingerprintInputs({ inputs: manifest, allowedRoots: [a, b], fsImpl: io });
  expect(after.digest).not.toBe(before.digest);
  expect(readSync.mock.calls.length).toBeGreaterThan(readsBeforeSecondCapture);
});
test('synthetic writer, reader, and effect trace volatility without dropping qualified inputs', () => {
  const policy = path.join(a, 'nss-policy.json'), writer = path.join(a, 'writer.js');
  const reader = path.join(a, 'reader.js'), effect = path.join(b, 'effect.json');
  fs.writeFileSync(policy, '{"resolver":"before"}\n');
  fs.writeFileSync(writer, `const fs=require('fs'); fs.writeFileSync(process.argv[2], '{"resolver":"after"}\\n');\n`);
  fs.writeFileSync(reader, `const fs=require('fs'); const policy=JSON.parse(fs.readFileSync(process.argv[2]));
    if(policy.resolver==='after') fs.writeFileSync(process.argv[3], JSON.stringify({effect:'observed-after'}));
    process.stdout.write(policy.resolver);\n`);
  const inputs = [input('nss-policy', policy), input('fixture-reader', reader), input('fixture-writer', writer)];
  expect(inputs.map(({ id }) => id)).toEqual(['nss-policy', 'fixture-reader', 'fixture-writer']);
  expect(inputs.every(({ exclusions }) => exclusions === undefined)).toBe(true);
  const manifestBefore = JSON.stringify(inputs);
  const before = capture(inputs);

  execFileSync(process.execPath, [writer, policy], { cwd: root, stdio: 'pipe' });
  expect(execFileSync(process.execPath, [reader, policy, effect], { cwd: root, encoding: 'utf8' })).toBe('after');

  expect(JSON.parse(fs.readFileSync(effect, 'utf8'))).toEqual({ effect: 'observed-after' });
  expect(JSON.stringify(inputs)).toBe(manifestBefore);
  expect(capture(inputs).digest).not.toBe(before.digest);
});
test('cross-root links record link text and content, deduplicating canonical reads but accounting for aliases', () => {
  const target = path.join(b, 'target'); fs.writeFileSync(target, 'first');
  fs.symlinkSync(target, path.join(a, 'one')); fs.symlinkSync(target, path.join(a, 'two'));
  const readSync = jest.fn(fs.readSync);
  const one = capture([input('tree', a, 'tree')], { fsImpl: { ...fs, readSync } });
  expect(one.files).toBe(2); expect(one.bytes).toBe(5); expect(readSync).toHaveBeenCalledTimes(2);
  fs.writeFileSync(target, 'other'); expect(capture([input('tree', a, 'tree')]).digest).not.toBe(one.digest);
  fs.writeFileSync(path.join(b, 'second'), 'other'); fs.unlinkSync(path.join(a, 'one')); fs.symlinkSync(path.join(b, 'second'), path.join(a, 'one'));
  const changed = capture([input('tree', a, 'tree')]); expect(changed.bytes).toBe(10);
  fs.unlinkSync(path.join(a, 'two')); expect(capture([input('tree', a, 'tree')]).digest).not.toBe(changed.digest);
});
test('rejects escapes at intermediate link targets, dangling links and symlink-only cycles', () => {
  const outside = path.join(root, 'outside'); fs.symlinkSync(b, outside);
  fs.symlinkSync(outside, path.join(a, 'escape'));
  expect(() => capture([input('escape', path.join(a, 'escape'), 'tree')])).toThrow('ROOT_ESCAPE');
  fs.symlinkSync(path.join(b, 'missing'), path.join(a, 'dangling'));
  for (const kind of ['file', 'optional-file']) expect(() => capture([input('dangling', path.join(a, 'dangling'), kind)])).toThrow('ENOENT');
  fs.symlinkSync('cycle', path.join(a, 'cycle'));
  expect(() => capture([input('cycle', path.join(a, 'cycle'))])).toThrow('SYMLINK_CYCLE_OR_LIMIT');
});
test('directory cycles record edges and terminate; links in path components stay within union', () => {
  fs.writeFileSync(path.join(b, 'file'), 'data'); fs.symlinkSync(b, path.join(a, 'to-b')); fs.symlinkSync(a, path.join(b, 'to-a'));
  const one = capture([input('tree', a, 'tree')]); expect(one.files).toBe(1); expect(one.bytes).toBe(4);
  expect(capture([input('tree', a, 'tree')])).toEqual(one);
  expect(capture([input('component', path.join(a, 'to-b/file'))]).bytes).toBe(4);
  expect(() => capture([input('component', path.join(a, 'to-b/file'))], { limits: { symlinks: 0 } })).toThrow('SYMLINK_CYCLE_OR_LIMIT');
});
test.each(['manifest', 'link-target'])('%s resolves symlink components before parent traversal and hashes runtime bytes', source => {
  fs.mkdirSync(path.join(b, 'sub'));
  fs.symlinkSync(path.join(b, 'sub'), path.join(a, 'jump'));
  fs.writeFileSync(path.join(a, 'config'), 'wrong lexical file');
  fs.writeFileSync(path.join(b, 'config'), 'runtime');
  // Do not path.join this value: it would erase the traversal under test.
  const traversal = a + '/jump/../config';
  const file = source === 'manifest' ? traversal : path.join(a, 'link');
  if (source === 'link-target') fs.symlinkSync('jump/../config', file);
  const manifest = [input('config', file)];
  const one = capture(manifest);
  expect(fs.readFileSync(file, 'utf8')).toBe('runtime');
  expect(one).toMatchObject({ files: 1, bytes: 7 });
  expect(capture(manifest)).toEqual(one);
  fs.writeFileSync(path.join(a, 'config'), 'irrelevant');
  expect(capture(manifest)).toEqual(one);
  fs.writeFileSync(path.join(b, 'config'), 'changed runtime');
  expect(capture(manifest).digest).not.toBe(one.digest);
  expect(() => capture(manifest, { limits: { bytes: 14 } })).toThrow('BYTE_LIMIT');
  expect(() => capture(manifest, { limits: { entries: source === 'manifest' ? 1 : 2 } })).toThrow('ENTRY_LIMIT');
  expect(() => capture(manifest, { limits: { symlinks: source === 'manifest' ? 0 : 1 } })).toThrow('SYMLINK_CYCLE_OR_LIMIT');
  // Changing an intermediate edge matters even when the final content is identical.
  const before = capture(manifest);
  fs.mkdirSync(path.join(b, 'other')); fs.unlinkSync(path.join(a, 'jump'));
  fs.symlinkSync(path.join(b, 'other'), path.join(a, 'jump'));
  expect(capture(manifest).digest).not.toBe(before.digest);
});
test('simple relative parent links are supported, but traversal outside the root union fails closed', () => {
  fs.mkdirSync(path.join(a, 'bin')); fs.mkdirSync(path.join(a, 'lib'));
  fs.writeFileSync(path.join(a, 'lib/tool'), 'tool');
  const link = path.join(a, 'bin/tool'); fs.symlinkSync('../lib/tool', link);
  expect(capture([input('tool', link)])).toMatchObject({ files: 1, bytes: 4 });
  fs.symlinkSync(b, path.join(a, 'jump')); fs.writeFileSync(path.join(b, 'config'), 'data');
  const openSync = jest.fn(fs.openSync);
  const escaped = a + '/jump/../b/config';
  expect(() => capture([input('escape', escaped)], { fsImpl: { ...fs, openSync } })).toThrow('ROOT_ESCAPE');
  fs.symlinkSync('jump/../b/config', path.join(a, 'escape'));
  expect(() => capture([input('escape', path.join(a, 'escape'))], { fsImpl: { ...fs, openSync } })).toThrow('ROOT_ESCAPE');
  expect(openSync).not.toHaveBeenCalled();
});
test('only ENOENT optional absence is allowed, and appearance changes the digest', () => {
  const file = path.join(a, 'missing'); const manifest = [input('optional', file, 'optional-file')];
  const one = capture(manifest); expect(one).toMatchObject({ files: 0, bytes: 0 });
  expect(() => capture([input('required', file)])).toThrow('ENOENT');
  expect(() => capture(manifest, { fsImpl: { ...fs, lstatSync: target => { if (target === file) throw Object.assign(new Error('private'), { code: 'EACCES' }); return fs.lstatSync(target); } } })).toThrow('EACCES');
  fs.writeFileSync(file, ''); expect(capture(manifest).digest).not.toBe(one.digest);
});
test('exact relative exclusions omit only the explicit subtree; wildcard and traversal exclusions fail', () => {
  fs.mkdirSync(path.join(a, 'skip')); fs.writeFileSync(path.join(a, 'skip/data'), 'ignored'); fs.writeFileSync(path.join(a, 'keep.test.js'), 'kept');
  const manifest = [input('tree', a, 'tree', ['skip'])]; const one = capture(manifest);
  fs.writeFileSync(path.join(a, 'skip/data'), 'changed'); expect(capture(manifest)).toEqual(one); expect(one.files).toBe(1);
  for (const value of ['**/*.test.js', '../skip', '/skip', 'skip/../x', './skip', 'skip\\x', '']) expect(() => capture([input('tree', a, 'tree', [value])])).toThrow('MANIFEST_INVALID');
});
test('streaming is bounded to 64KiB and byte/entry limits reject instead of truncate', () => {
  const file = path.join(a, 'large'); fs.writeFileSync(file, Buffer.alloc(130000, 7));
  const readSync = jest.fn(fs.readSync); expect(capture([input('file', file)], { fsImpl: { ...fs, readSync } }).bytes).toBe(130000);
  expect(readSync.mock.calls.every(args => args[3] === 65536)).toBe(true);
  expect(() => capture([input('file', file)], { limits: { bytes: 129999 } })).toThrow('BYTE_LIMIT');
  expect(() => capture([input('tree', a, 'tree')], { limits: { entries: 1 } })).toThrow('ENTRY_LIMIT');
  expect(() => capture([input('file', file)], { limits: { bytes: -1 } })).toThrow('LIMITS_INVALID');
});
test('mutation during read or alias reuse fails closed and closes descriptors', () => {
  const file = path.join(a, 'data'); fs.writeFileSync(file, 'original'); let changed = false;
  const closeSync = jest.fn(fs.closeSync);
  const io = { ...fs, closeSync, readSync(...args) { const size = fs.readSync(...args); if (!changed) { changed = true; fs.writeFileSync(file, 'modified content'); } return size; } };
  expect(() => capture([input('file', file)], { fsImpl: io })).toThrow('UNSTABLE'); expect(closeSync).toHaveBeenCalledTimes(1);
  const error = Object.assign(new Error('private filesystem detail'), { code: 'EPERM' });
  expect(() => capture([input('file', file)], { fsImpl: { ...fs, readSync: () => { throw error; } } })).toThrow('EPERM');
});
test('special nodes, invalid root declarations and escaping manifest paths fail without private paths', () => {
  const file = path.join(a, 'device'); fs.writeFileSync(file, 'x');
  const io = { ...fs, lstatSync: target => target === file ? { ...fs.lstatSync(target), isSymbolicLink: () => false, isFile: () => false, isDirectory: () => false } : fs.lstatSync(target) };
  expect(() => capture([input('tree', a, 'tree')], { fsImpl: io })).toThrow('TYPE_INVALID');
  expect(() => capture([input('x', root, 'tree')])).toThrow('ROOT_ESCAPE');
  expect(() => capture([input('x', a, 'tree')], { allowedRoots: [] })).toThrow('ROOTS_INVALID');
  expect(() => capture([input('same', file), input('same', file)])).toThrow('MANIFEST_INVALID');
});

test('a dangling parent link is not optional absence and changed link targets invalidate capture', () => {
  fs.symlinkSync(path.join(b, 'missing-dir'), path.join(a, 'parent'));
  expect(() => capture([input('optional', path.join(a, 'parent/file'), 'optional-file')])).toThrow('ENOENT');
  fs.writeFileSync(path.join(b, 'first'), 'same'); fs.writeFileSync(path.join(b, 'second'), 'same');
  const link = path.join(a, 'link'); fs.symlinkSync(path.join(b, 'first'), link);
  const before = capture([input('file', link)]);
  fs.unlinkSync(link); fs.symlinkSync(path.join(b, 'second'), link);
  expect(capture([input('file', link)]).digest).not.toBe(before.digest);
});

test('optional appearance during capture and same-file path replacement fail closed', () => {
  const missing = path.join(a, 'missing'), file = path.join(a, 'file'); fs.writeFileSync(file, 'data');
  let changed = false;
  expect(() => capture([input('a-optional', missing, 'optional-file'), input('b-file', file)], { fsImpl: { ...fs,
    readSync(...args) { const size = fs.readSync(...args); if (!changed) { changed = true; fs.writeFileSync(missing, 'new'); } return size; }
  } })).toThrow('UNSTABLE');
  changed = false;
  expect(() => capture([input('file', file)], { fsImpl: { ...fs,
    readSync(...args) { const size = fs.readSync(...args); if (!changed) { changed = true; fs.renameSync(file, file + '.old'); fs.writeFileSync(file, 'data'); } return size; }
  } })).toThrow('UNSTABLE');
});

test('bounded named groups produce exact subdigests matching independent capture on subset', () => {
  const f1 = path.join(a, 'f1'); fs.writeFileSync(f1, 'content 1');
  const f2 = path.join(a, 'f2'); fs.writeFileSync(f2, 'content 2');
  const f3 = path.join(b, 'f3'); fs.writeFileSync(f3, 'content 3');
  const manifest = [input('in1', f1), input('in2', f2), input('in3', f3)];

  const ind12 = capture([manifest[0], manifest[1]]);
  const ind3 = capture([manifest[2]]);
  const grouped = capture(manifest, {
    groups: {
      firstTwo: ['in1', 'in2'],
      lastOne: ['in3']
    }
  });

  expect(grouped.groups.firstTwo.digest).toBe(ind12.digest);
  expect(grouped.groups.lastOne.digest).toBe(ind3.digest);
  expect(grouped.groups.firstTwo.files).toBe(ind12.files);
  expect(grouped.groups.firstTwo.bytes).toBe(ind12.bytes);
  expect(grouped.groups.lastOne.files).toBe(ind3.files);
  expect(grouped.groups.lastOne.bytes).toBe(ind3.bytes);

  // Group validation failures
  expect(() => capture(manifest, { groups: null })).toThrow('GROUPS_INVALID');
  expect(() => capture(manifest, { groups: {} })).toThrow('GROUPS_INVALID');
  expect(() => capture(manifest, { groups: { g: [] } })).toThrow('GROUPS_INVALID');
  expect(() => capture(manifest, { groups: { g: ['unknown'] } })).toThrow('GROUPS_INVALID');
  expect(() => capture(manifest, { groups: { g: ['in1', 'in1'] } })).toThrow('GROUPS_INVALID');
  expect(() => capture(manifest, { groups: { 'invalid/name': ['in1'] } })).toThrow('GROUPS_INVALID');

  const tooMany = {};
  for (let i = 0; i < 17; i++) tooMany[`g${i}`] = ['in1'];
  expect(() => capture(manifest, { groups: tooMany })).toThrow('GROUPS_INVALID');
});
