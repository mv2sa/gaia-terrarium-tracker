'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const source = require('../tools/blue-whale/bw-c20-synthetic-evaluation/c12-source');
const { CALIBRATION } = require('./helpers/blue-whale-c12-benchmark');
const { createC12Infrastructure, canonicalParent } = require('./helpers/blue-whale-c12-benchmark-io');
const { toolBindingPorts } = require('./helpers/blue-whale-c12-benchmark-fixture');

let root, plan, io;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'c12-io-guards-')); fs.chmodSync(root, 0o700);
  const archiveParent = path.join(root, 'archive'), ssdParent = path.join(root, 'ssd');
  fs.mkdirSync(archiveParent, { mode: 0o700 }); fs.mkdirSync(ssdParent, { mode: 0o700 });
  plan = { version: 1, runId: '123e4567-e89b-42d3-a456-426614174000',
    archiveParent, ssdParent, binaryPath: path.join(root, 'binary-fixture') };
  fs.writeFileSync(plan.binaryPath, 'binding fixture', { mode: 0o700 });
});
afterEach(() => { jest.restoreAllMocks(); if (io) { try { io.close(); } catch (_) {} } io = null; fs.rmSync(root, { recursive: true, force: true }); });
function make(dependencies = {}) {
  io = createC12Infrastructure({ plan, limits: CALIBRATION, source }, dependencies); return io;
}
function bindingPorts(result) {
  return { ...toolBindingPorts('binding fixture', '/usr/lib/fixture/_imaging.fixture.so'),
  commandRunner: jest.fn(async () => result) };
}

test.each([
  { code: 1, truncated: false, stdout: '{}' },
  { code: 0, truncated: true, stdout: '{}' },
  { code: 0, truncated: false, stdout: 'malformed' },
  { code: 0, truncated: false, stdout: '{"version":1,"imaging":null}' },
  { code: 0, truncated: false, stdout: '{"version":"12.1.1","imaging":"/usr/lib/fixture/not-imaging.so"}' },
  { code: 0, truncated: false, stdout: '{"version":"12.1.1","imaging":"/private/unknown.so"}' }
])('incomplete resolved dependency metadata refuses qualification %#', async result => {
  const resources = make(bindingPorts(result)); resources.createRoots();
  await expect(resources.captureBindings()).rejects.toMatchObject({ code: 'C12_IDENTITY_UNKNOWN', message: 'C12_IDENTITY_UNKNOWN' });
});

test('a newly created root must still have its expected private directory type', () => {
  const port = { ...fs, lstatSync: filename => {
    const stat = fs.lstatSync(filename);
    return filename.includes('bw-c12-') ? Object.assign(Object.create(stat), { uid: stat.uid + 1 }) : stat;
  } };
  expect(() => make({ fs: port }).createRoots()).toThrow('C12_ROOT_CHANGED');
});

test('a trusted root-owned ancestor does not make a root-owned selected parent caller-owned', () => {
  const port = { ...fs, lstatSync: filename => {
    const stat = fs.lstatSync(filename);
    return filename === plan.archiveParent ? Object.assign(Object.create(stat), { uid: 0 }) : stat;
  } };
  expect(() => canonicalParent(plan.archiveParent, port)).toThrow('C12_PARENT_UNTRUSTED');
});

test('published output identity is verified through its descriptor', () => {
  const resources = make(); resources.createRoots();
  const stat = fs.fstatSync.bind(fs);
  jest.spyOn(fs, 'fstatSync').mockImplementation(fd => {
    const value = stat(fd);
    return value.isFile() && value.nlink === 2 ? Object.assign(Object.create(value), { uid: value.uid + 1 }) : value;
  });
  expect(() => resources.publish('identity.json', { value: 1 })).toThrow('C12_REPORT_FAILED');
});

test('temporary cleanup never unlinks a replaced publication pathname', () => {
  const resources = make(); resources.createRoots();
  const stat = fs.lstatSync.bind(fs);
  jest.spyOn(fs, 'lstatSync').mockImplementation(filename => {
    const value = stat(filename);
    return filename.startsWith('/proc/self/fd/') && path.basename(filename).startsWith('.')
      ? Object.assign(Object.create(value), { ino: value.ino + 1 }) : value;
  });
  expect(() => resources.publish('retained.json', { value: 1 })).toThrow('C12_REPORT_FAILED');
});

test('report EOF and write overflow cannot pass independent byte verification', () => {
  const resources = make(); resources.createRoots();
  const read = jest.spyOn(fs, 'readSync').mockReturnValue(0);
  expect(() => resources.publish('eof.json', { value: 1 })).toThrow('C12_REPORT_FAILED');
  read.mockRestore();
  jest.spyOn(fs, 'writeSync').mockImplementation((_fd, _buffer, _offset, length) => length + 1);
  expect(() => resources.publish('overflow.json', { value: 1 })).toThrow('C12_REPORT_FAILED');
});

test('parent placement is checked before each destructive child retirement', () => {
  const resources = make(); const roots = resources.createRoots();
  const first = resources.mkdir(path.join(roots.ssdRoot, 'first'));
  const second = resources.mkdir(path.join(roots.ssdRoot, 'second'));
  const remove = fs.rmSync.bind(fs);
  jest.spyOn(fs, 'rmSync').mockImplementation((filename, options) => {
    remove(filename, options);
    if (filename === first) {
      fs.renameSync(second, path.join(roots.ssdRoot, 'retained-second'));
      fs.mkdirSync(second, { mode: 0o700 });
    }
  });
  expect(() => resources.retire([first, second])).toThrow('C12_CLEANUP_UNCERTAIN');
  expect(fs.existsSync(second)).toBe(true);
});

test('unknown, missing and changed source-withholding handles never authorize a rename', () => {
  const resources = make(); const roots = resources.createRoots();
  expect(() => resources.withholdSource(path.join(roots.archiveRoot, 'unknown'), 0)).toThrow('C12_ROOT_CHANGED');
  expect(() => resources.restoreSource({})).toThrow('C12_ROOT_CHANGED');
  const original = path.join(roots.archiveRoot, 'source'); fs.mkdirSync(original, { mode: 0o700 });
  const token = resources.withholdSource(original, 1);
  fs.renameSync(token.hidden, path.join(root, 'retained-source'));
  fs.mkdirSync(token.hidden, { mode: 0o700 });
  expect(() => resources.restoreSource(token)).toThrow('C12_ROOT_CHANGED');
});

test('closing errors are reported once and released descriptor numbers are never retried', () => {
  const resources = make(); resources.createRoots();
  const close = fs.closeSync.bind(fs);
  const spy = jest.spyOn(fs, 'closeSync').mockImplementationOnce(fd => { close(fd); throw Error('uncertain release'); });
  expect(() => resources.close()).toThrow('C12_CLEANUP_UNCERTAIN');
  const count = spy.mock.calls.length;
  resources.close();
  expect(spy.mock.calls.length).toBe(count);
});

test('host memory insufficiency refuses before the next phase', async () => {
  const read = fs.readFileSync.bind(fs);
  const port = { ...fs, readFileSync: (filename, ...args) => filename === '/proc/meminfo'
    ? 'MemAvailable: 1 kB\n' : read(filename, ...args) };
  const resources = make({ fs: port, assess: () => ({ status: 'sufficient', pools: [] }) }); resources.createRoots();
  await expect(resources.capacity(() => 10000)).rejects.toMatchObject({ code: 'C12_MEMORY_RESERVE' });
});

test.each(['nonregular', 'oversized'])('tool admission refuses a %s Restic target before any content read', async kind => {
  const stat = fs.lstatSync.bind(fs);
  const port = { ...fs, lstatSync: filename => {
    const value = stat(filename);
    if (filename !== plan.binaryPath) return value;
    return kind === 'nonregular' ? Object.assign(Object.create(value), { isFile: () => false })
      : Object.assign(Object.create(value), { size: 101 * 1024 ** 2 });
  } };
  const readFileSync = jest.spyOn(port, 'readFileSync');
  const openSync = jest.spyOn(port, 'openSync');
  const resources = make({ fs: port }); resources.createRoots();
  await expect(resources.captureBindings()).rejects.toMatchObject({ code: 'C12_IDENTITY_UNKNOWN' });
  expect(readFileSync.mock.calls.some(([filename]) => filename === plan.binaryPath)).toBe(false);
  expect(openSync.mock.calls.some(([filename]) => filename === plan.binaryPath)).toBe(false);
});

test('a wrong regular Restic binary is refused during admission before Python or generation', async () => {
  const commandRunner = jest.fn();
  const resources = make({ commandRunner }); resources.createRoots();
  await expect(resources.captureBindings()).rejects.toMatchObject({ code: 'C12_IDENTITY_UNKNOWN' });
  expect(commandRunner).not.toHaveBeenCalled();
});

test('the official Node role has its own finite ceiling without relaxing Restic admission', async () => {
  const dependencies = bindingPorts({ code: 0, truncated: false, stdout: '{}' });
  const lstat = dependencies.fs.lstatSync;
  const node = fs.realpathSync(process.execPath);
  dependencies.fs.lstatSync = filename => {
    const value = lstat(filename);
    return filename === node ? Object.assign(Object.create(value), { size: 161 * 1024 ** 2 }) : value;
  };
  const opened = jest.spyOn(dependencies.fs, 'openSync');
  const resources = make(dependencies); resources.createRoots();
  await expect(resources.captureBindings()).rejects.toMatchObject({ code: 'C12_IDENTITY_UNKNOWN' });
  expect(opened.mock.calls.some(([filename]) => filename === node)).toBe(false);
  expect(dependencies.commandRunner).not.toHaveBeenCalled();
});

test('parent mode drift after one deletion retains every remaining child', () => {
  const resources = make(); const roots = resources.createRoots();
  const first = resources.mkdir(path.join(roots.ssdRoot, 'first'));
  const second = resources.mkdir(path.join(roots.ssdRoot, 'second'));
  const remove = fs.rmSync.bind(fs);
  jest.spyOn(fs, 'rmSync').mockImplementation((filename, options) => {
    remove(filename, options);
    if (filename === first) fs.chmodSync(roots.ssdRoot, 0o755);
  });
  expect(() => resources.retire([first, second])).toThrow('C12_ROOT_CHANGED');
  expect(fs.existsSync(second)).toBe(true);
});
