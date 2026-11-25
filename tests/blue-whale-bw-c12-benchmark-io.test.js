'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const source = require('../tools/blue-whale/bw-c20-synthetic-evaluation/c12-source');
const { CALIBRATION } = require('./helpers/blue-whale-c12-benchmark');
const { createC12Infrastructure, canonicalParent, captureCodeInputs } = require('./helpers/blue-whale-c12-benchmark-io');
const { toolBindingPorts } = require('./helpers/blue-whale-c12-benchmark-fixture');
const { RESTIC_PINNED_SHA256 } = require('../lib/backup-engine-restic');
const { assessFutureAllocations } = require('../lib/backup-capacity-preflight');
const { takeCapacityReason } = require('./helpers/blue-whale-c12-benchmark-errors');

let root, plan, io;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'c12-benchmark-io-')); fs.chmodSync(root, 0o700);
  const archiveParent = path.join(root, 'archive'), ssdParent = path.join(root, 'ssd');
  fs.mkdirSync(archiveParent, { mode: 0o700 }); fs.mkdirSync(ssdParent, { mode: 0o700 });
  plan = { version: 1, runId: '123e4567-e89b-42d3-a456-426614174000',
    archiveParent, ssdParent, binaryPath: path.join(root, 'fixture-binary') };
  fs.writeFileSync(plan.binaryPath, 'binding fixture only', { mode: 0o700 });
});
afterEach(() => { jest.restoreAllMocks(); if (io) { try { io.close(); } catch (_) {} } io = null; fs.rmSync(root, { recursive: true, force: true }); });
function make(dependencies = {}, limits = CALIBRATION) {
  io = createC12Infrastructure({ plan, limits, source }, dependencies); return io;
}

test('creates only fresh, private run roots and refuses old IDs', () => {
  const resources = make(); const locations = resources.createRoots();
  expect(fs.statSync(locations.archiveRoot).mode & 0o7777).toBe(0o700);
  expect(fs.statSync(locations.ssdRoot).mode & 0o7777).toBe(0o700);
  expect(() => resources.createRoots()).toThrow();
  expect(() => resources.mkdir(plan.archiveParent)).toThrow('C12_ROOT_CHANGED');
});

test('password material is exclusive, private, unpredictable and outside the corpus', () => {
  const resources = make(); const locations = resources.createRoots();
  const file = path.join(locations.ssdRoot, 'password'); resources.password(file);
  expect(fs.statSync(file).mode & 0o7777).toBe(0o600);
  expect(fs.readFileSync(file, 'utf8')).toMatch(/^[a-f0-9]{64}$/);
  expect(() => resources.password(file)).toThrow();
  expect(() => resources.password(path.join(locations.archiveRoot, 'bad'))).toThrow('C12_ROOT_CHANGED');
});

test('atomic report publication is create-only and independently readable', () => {
  const resources = make(); const locations = resources.createRoots();
  expect(resources.publish('report.json', { version: 1, count: 3 })).toBe(true);
  const file = path.join(locations.archiveRoot, 'report.json');
  expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual({ version: 1, count: 3 });
  expect(fs.statSync(file).nlink).toBe(1);
  expect(fs.statSync(file).mode & 0o7777).toBe(0o600);
  expect(() => resources.publish('report.json', { overwritten: true })).toThrow();
  expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual({ version: 1, count: 3 });
});

test.each(['../escape', '/absolute', '', 'space name'])('refuses unsafe evidence leaf %p', leaf => {
  const resources = make(); resources.createRoots();
  expect(() => resources.publish(leaf, {})).toThrow('C12_REPORT_FAILED');
});

test('bounds evidence bytes before creating a report file', () => {
  const resources = make(); const locations = resources.createRoots();
  expect(() => resources.publish('huge.json', { data: 'x'.repeat(1024 * 1024) })).toThrow('C12_REPORT_FAILED');
  expect(fs.readdirSync(locations.archiveRoot)).toEqual([]);
});

test('published bytes are checked independently, not inferred from a successful write', () => {
  const resources = make(); resources.createRoots();
  const read = fs.readSync.bind(fs);
  jest.spyOn(fs, 'readSync').mockImplementation((fd, buffer, ...args) => {
    const count = read(fd, buffer, ...args); if (count) buffer[0] ^= 1; return count;
  });
  expect(() => resources.publish('corrupt.json', { value: 1 })).toThrow('C12_REPORT_FAILED');
});

test.each(['writeSync', 'readSync'])('zero-progress %s fails rather than looping forever', method => {
  const resources = make(); resources.createRoots();
  jest.spyOn(fs, method).mockReturnValue(0);
  expect(() => resources.publish('stalled.json', { value: 1 })).toThrow('C12_REPORT_FAILED');
});

test('root placement drift fences publication and fixture cleanup', () => {
  const resources = make(); const locations = resources.createRoots();
  const child = resources.mkdir(path.join(locations.ssdRoot, 'repository'));
  fs.chmodSync(locations.archiveRoot, 0o755);
  expect(() => resources.publish('no.json', {})).toThrow('C12_ROOT_CHANGED');
  expect(() => resources.retire([child])).toThrow('C12_ROOT_CHANGED');
  expect(fs.existsSync(child)).toBe(true);
});

test('only registered, unchanged generated children can be retired', () => {
  const resources = make(); const locations = resources.createRoots();
  const child = resources.mkdir(path.join(locations.ssdRoot, 'repository'));
  fs.writeFileSync(path.join(child, 'generated-pack'), 'fixture', { mode: 0o600 });
  expect(() => resources.retire([plan.archiveParent])).toThrow('C12_CLEANUP_UNCERTAIN');
  resources.retire([child]);
  expect(fs.existsSync(child)).toBe(false);
  expect(fs.existsSync(locations.archiveRoot)).toBe(true);
});

test('changed generated secret contents are retained, never treated as old scratch', () => {
  const resources = make(); const locations = resources.createRoots();
  const secret = path.join(locations.ssdRoot, 'password'); resources.password(secret);
  fs.appendFileSync(secret, 'drift');
  expect(() => resources.retire([secret])).toThrow('C12_CLEANUP_UNCERTAIN');
  expect(fs.existsSync(secret)).toBe(true);
});

test('withheld generated source is unavailable at the original name and restored by identity', () => {
  const resources = make(); const locations = resources.createRoots();
  const original = path.join(locations.archiveRoot, 'source'); fs.mkdirSync(original, { mode: 0o700 });
  const token = resources.withholdSource(original, 1);
  expect(fs.existsSync(original)).toBe(false);
  expect(fs.existsSync(token.hidden)).toBe(true);
  resources.restoreSource(token);
  expect(fs.existsSync(original)).toBe(true);
  expect(() => resources.restoreSource(token)).toThrow('C12_ROOT_CHANGED');
});

test('restoring source never replaces an unexpected path', () => {
  const resources = make(); const locations = resources.createRoots();
  const original = path.join(locations.archiveRoot, 'source'); fs.mkdirSync(original, { mode: 0o700 });
  const token = resources.withholdSource(original, 2);
  fs.mkdirSync(original, { mode: 0o700 });
  expect(() => resources.restoreSource(token)).toThrow('C12_ROOT_CHANGED');
  expect(fs.existsSync(token.hidden)).toBe(true);
});

test.each(['relative', '/missing/c12-parent'])('parent inspection refuses %p with fixed diagnostics', value => {
  expect(() => canonicalParent(value, fs)).toThrow('C12_PARENT_UNTRUSTED');
});

test('writable or aliased parent directories are not trusted', () => {
  fs.chmodSync(plan.archiveParent, 0o777);
  expect(() => canonicalParent(plan.archiveParent, fs)).toThrow('C12_PARENT_UNTRUSTED');
  fs.chmodSync(plan.archiveParent, 0o700);
  const alias = path.join(root, 'alias'); fs.symlinkSync(plan.archiveParent, alias);
  expect(() => canonicalParent(alias, fs)).toThrow('C12_PARENT_UNTRUSTED');
});

test('capacity reuses C08 future demand, subtracts existing allocation and groups the shared pool', async () => {
  const assess = jest.fn(() => ({ status: 'sufficient', pools: [{}] }));
  // This fixture tests the capacity arithmetic, not the current gate runner's load.
  let availableKiB = 8 * 1024 ** 2;
  const read = fs.readFileSync.bind(fs);
  jest.spyOn(fs, 'readFileSync').mockImplementation((name, ...args) =>
    name === '/proc/meminfo' ? `MemAvailable: ${availableKiB} kB\n` : read(name, ...args));
  const resources = make({ assess }); const locations = resources.createRoots();
  const child = resources.mkdir(path.join(locations.ssdRoot, 'one'));
  fs.writeFileSync(path.join(child, 'data'), Buffer.alloc(8192), { mode: 0o600 });
  const value = await resources.capacity(() => 10000);
  const [allocations] = assess.mock.calls[0];
  expect(allocations[0].phases.remaining.bytes).toBe(CALIBRATION.ssdBytes - value.ssdAllocatedBytes);
  expect(allocations[1].phases.remaining.bytes).toBe(CALIBRATION.archiveBytes - value.archiveAllocatedBytes + 32 * 1024 ** 3);
  expect(value.devicePools).toBe(1);
  availableKiB--;
  await expect(resources.capacity(() => 10000)).rejects.toMatchObject({ code: 'C12_MEMORY_RESERVE' });
});

test.each([['insufficient', 'C12_CAPACITY_INSUFFICIENT'], ['unknown', 'C12_CAPACITY_UNKNOWN']])
('capacity %s refuses without fabricating headroom', async (status, code) => {
  const resources = make({ assess: () => ({ status, pools: [] }) }); resources.createRoots();
  await expect(resources.capacity(() => 10000)).rejects.toMatchObject({ code });
});

test.each([
  ['equal low readings', 'low', 'INSUFFICIENT_CAPACITY'],
  ['unavailable observation', 'unavailable', 'UNVERIFIED_OBSERVATION'],
  ['changed identity', 'changed', 'UNVERIFIED_OBSERVATION']
])('real C08 %s is classified without exposing readings', async (_label, mode, reason) => {
  let stats = 0;
  const assess = allocations => assessFutureAllocations(allocations, { effectiveUid: () => 10001, fs: {
    lstatSync: () => ({ isSymbolicLink: () => false, isDirectory: () => true }),
    statSync: target => ({ dev: 1n, ino: mode === 'changed' && ++stats > 1 ? 3n :
      target === allocations[0].targetPath ? 1n : 2n, isDirectory: () => true }),
    statfsSync: () => {
      if (mode === 'unavailable') throw Object.assign(Error('private'), { code: 'EACCES' });
      return { bsize: 1n, blocks: 100000000000n, bavail: mode === 'low' ? 1n : 90000000000n };
    }
  } });
  const resources = make({ assess }); resources.createRoots();
  const error = await resources.capacity(() => 10000).catch(value => value);
  expect(takeCapacityReason(error, error.code)).toBe(reason);
  expect(takeCapacityReason(error, error.code)).toBeUndefined();
});

test('malformed and hostile optional diagnostics remain inconclusive without invoking getters', async () => {
  let calls = 0;
  const assessment = { status: 'unknown' };
  Object.defineProperty(assessment, 'pools', { get() { calls++; throw Error('SECRET_SENTINEL'); } });
  assessment.members = new Proxy([], { getOwnPropertyDescriptor() { throw Error('SECRET_SENTINEL'); } });
  const resources = make({ assess: () => assessment }); resources.createRoots();
  const error = await resources.capacity(() => 10000).catch(value => value);
  expect(error.code).toBe('C12_CAPACITY_UNKNOWN');
  expect(takeCapacityReason(error, error.code)).toBe('INCONCLUSIVE');
  expect(calls).toBe(0);
});

test('allocation ceilings and missing memory measurements fail closed', async () => {
  const resources = make({ assess: () => ({ status: 'sufficient', pools: [] }) },
    { ...CALIBRATION, ssdBytes: 0 }); const locations = resources.createRoots();
  fs.writeFileSync(path.join(locations.ssdRoot, 'allocated'), Buffer.alloc(8192), { mode: 0o600 });
  await expect(resources.capacity(() => 10000)).rejects.toMatchObject({ code: 'C12_ALLOCATION_LIMIT' });
  const read = fs.readFileSync.bind(fs);
  jest.spyOn(fs, 'readFileSync').mockImplementation((name, ...args) => name === '/proc/meminfo' ? 'unknown' : read(name, ...args));
  expect(() => resources.availableMemory()).toThrow('C12_MEMORY_RESERVE');
});

test('runtime bindings hash actual resolved code and tools without projecting absolute paths', async () => {
  const imaging = '/usr/lib/python3/dist-packages/PIL/_imaging.fixture.so';
  const commandRunner = jest.fn(async () => ({ code: 0, truncated: false,
    stdout: JSON.stringify({ version: '12.1.1', imaging }), stderr: '' }));
  const resources = make({ ...toolBindingPorts('binding fixture only', imaging), commandRunner }); resources.createRoots();
  const bindings = await resources.captureBindings();
  expect(bindings.sha256).toMatch(/^[a-f0-9]{64}$/);
  expect(bindings.tools.find(tool => tool.role === 'restic').sha256)
    .toBe(RESTIC_PINNED_SHA256);
  expect(bindings.pillow.version).toBe('12.1.1');
  expect(bindings.inputs.length).toBeGreaterThan(0);
  expect(JSON.stringify(bindings)).not.toContain(root);
  expect(commandRunner.mock.calls[0][0].args).toContain('-I');
});

test('code input manifests are bounded and nonempty', () => {
  const values = captureCodeInputs();
  expect(values.length).toBeGreaterThan(0);
  expect(values.every(value => !path.isAbsolute(value.label))).toBe(true);
});
