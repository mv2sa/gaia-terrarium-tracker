'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { runC12Benchmark, runProfileCli, REPRESENTATIVE } = require('./helpers/blue-whale-c12-benchmark');
const { profileFixture } = require('./helpers/blue-whale-c12-benchmark-fixture');
const { safeCode, reconstruct } = require('./helpers/blue-whale-c12-benchmark-errors');
const { createC12Infrastructure } = require('./helpers/blue-whale-c12-benchmark-io');
const { assessFutureAllocations } = require('../lib/backup-capacity-preflight');

let root, plan;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'c12-composition-')); fs.chmodSync(root, 0o700);
  const archiveParent = path.join(root, 'archive'), ssdParent = path.join(root, 'ssd');
  fs.mkdirSync(archiveParent, { mode: 0o700 }); fs.mkdirSync(ssdParent, { mode: 0o700 });
  plan = { version: 1, runId: '123e4567-e89b-42d3-a456-426614174000',
    archiveParent, ssdParent, binaryPath: '/fixture/pinned-restic' };
});
afterEach(() => { jest.useRealTimers(); fs.rmSync(root, { recursive: true, force: true }); });
const execute = (fixture, calibration = true) => runC12Benchmark({ plan, execute: true, calibration }, fixture);

test('composes all fixed phases, exact old-point restoration and independent trials through public ports', async () => {
  const f = profileFixture(plan);
  const result = await execute(f);
  expect(result).toMatchObject({ status: 'CALIBRATION_ONLY', qualification: 'DOES_NOT_QUALIFY_C12',
    routineCaptureQualified: false, summary: { nativeCommands: 18 } });
  const report = f.state.reports.get('report.json');
  expect(report.commands).toHaveLength(18);
  expect(report.commands.filter(record => record.traced)).toHaveLength(9);
  expect(report.commands.filter(record => record.phase === 'readback')).toHaveLength(4);
  expect(report.commands.filter(record => record.traced && record.phase === 'readback')
    .map(record => record.sourceReadBytes)).toEqual([0, 0]);
  expect(report.performanceTrial.initialNativeId).not.toBe(report.performanceTrial.appendedNativeId);
  expect(f.state.actions.filter(([name]) => name === 'backup').map(([, , count]) => count)).toEqual([2, 2, 3, 2, 2, 3]);
  expect(f.io.withholdSource).toHaveBeenCalledTimes(2);
  expect(f.io.restoreSource).toHaveBeenCalledTimes(2);
  expect(f.ports.source.resetC12Append).toHaveBeenCalledTimes(1);
  expect(f.io.retire).toHaveBeenCalledTimes(2);
  expect(f.io.close).toHaveBeenCalledTimes(1);
  expect(f.ports.source.verifyC12Tree).toHaveBeenCalledTimes(12);
});

test.each([
  ['native memory', { rss: 1536 * 1024 ** 2 }],
  ['Node high-water', { nodeHwm: 600 * 1024 ** 2 }],
  ['no-change growth', { noChangeGrowth: 17 * 1024 ** 2 }]
])('a complete representative negative %s result remains distinct from incomplete evidence', async (_label, control) => {
  const f = profileFixture(plan, control);
  await expect(execute(f, false)).resolves.toMatchObject({ status: 'RESTIC_REPOSITORY_NEGATIVE',
    decision: 'RESTIC_REPOSITORY_NEGATIVE', qualification: 'COMPLETED', routineCaptureQualified: false });
  expect(f.io.retire).toHaveBeenCalledTimes(2);
});

test('calibration cannot pass its admission gate when the same criteria fail', async () => {
  const f = profileFixture(plan, { rss: 1536 * 1024 ** 2 });
  await expect(execute(f)).rejects.toMatchObject({ code: 'C12_CALIBRATION_FAILED' });
  expect(f.state.reports.has('report.json')).toBe(false);
});

test.each([
  ['wrong restored point', { wrongReadback: true }, 'C12_SOURCE_MISMATCH'],
  ['restore consulted source', { restoreReadsSource: true }, 'C12_RESTORE_SOURCE_READ'],
  ['unsettled listing', { listingExit: 1 }, 'C12_LISTING_FAILED'],
  ['invalid native ID', { invalidId: true }, 'C12_NATIVE_ID_INVALID'],
  ['unsafe native memory', { rss: 3 * 1024 ** 3 }, 'C12_MEASUREMENT_INVALID']
])('refuses %s without qualified completion or failed-trial deletion', async (_label, control, code) => {
  const f = profileFixture(plan, control);
  await expect(execute(f)).rejects.toMatchObject({ code });
  expect(f.io.retire.mock.calls.length).toBeLessThan(2);
  expect(f.state.reports.has('report.json')).toBe(false);
  expect(f.state.reports.has('failure.json')).toBe(true);
  expect(f.io.close).toHaveBeenCalledTimes(1);
});

test('post-capture source/tool drift is detected before cleanup of the affected trial', async () => {
  const f = profileFixture(plan);
  f.io.captureBindings.mockResolvedValueOnce({ sha256: 'a'.repeat(64) })
    .mockResolvedValue({ sha256: 'b'.repeat(64) });
  await expect(execute(f)).rejects.toMatchObject({ code: 'C12_IDENTITY_CHANGED' });
  expect(f.io.retire).not.toHaveBeenCalled();
  expect(f.io.close).toHaveBeenCalledTimes(1);
});

test('source generation must match independently frozen exact counts before any engine starts', async () => {
  const f = profileFixture(plan);
  const generate = f.ports.source.generateC12Corpus.getMockImplementation();
  f.ports.source.generateC12Corpus.mockImplementation(async options => {
    const value = await generate(options); return { ...value, initial: value.initial.slice(1) };
  });
  await expect(execute(f)).rejects.toMatchObject({ code: 'C12_SOURCE_ENVELOPE' });
  expect(f.ports.createResticRepository).not.toHaveBeenCalled();
  expect(f.io.retire).not.toHaveBeenCalled();
});

test('payload bounds refuse before capture rather than clipping the declared files', async () => {
  const f = profileFixture(plan);
  const generate = f.ports.source.generateC12Corpus.getMockImplementation();
  f.ports.source.generateC12Corpus.mockImplementation(async options => {
    const value = await generate(options); value.initial[0].size = 65537; return value;
  });
  await expect(execute(f)).rejects.toMatchObject({ code: 'C12_SOURCE_ENVELOPE' });
  expect(f.ports.createResticRepository).not.toHaveBeenCalled();
});

test('capacity refusal starts no corpus or native workload', async () => {
  const f = profileFixture(plan);
  f.io.capacity.mockRejectedValue(Object.assign(Error('private'), { code: 'C12_CAPACITY_INSUFFICIENT' }));
  await expect(execute(f)).rejects.toMatchObject({ code: 'C12_CAPACITY_INSUFFICIENT', message: 'C12_CAPACITY_INSUFFICIENT' });
  expect(f.ports.source.generateC12Corpus).not.toHaveBeenCalled();
  expect(f.ports.createResticRepository).not.toHaveBeenCalled();
});

test.each([false, true])('real C08 divergent pool preserves trial 1 when failure publication refused: %s', async refusePublication => {
  const f = profileFixture(plan);
  const assess = jest.fn(allocations => {
    const divergent = f.state.repositories.size === 2 && f.state.measured.at(-1).measurements.length === 1;
    const io = {
      lstatSync: () => ({ isSymbolicLink: () => false, isDirectory: () => true }),
      statSync: target => ({ dev: 1n, ino: target === allocations[0].targetPath ? 1n : 2n, isDirectory: () => true }),
      statfsSync: target => ({ bsize: 4096n, blocks: 200000000n,
        bavail: 680n * 1024n ** 3n / 4096n - (divergent && target === allocations[1].targetPath ? 1n : 0n) })
    };
    const result = assessFutureAllocations(allocations, { fs: io, effectiveUid: () => 10001 });
    result.SECRET_SENTINEL_KEY = 'SECRET_SENTINEL_VALUE';
    return result;
  });
  const capacityIo = createC12Infrastructure({ plan, limits: REPRESENTATIVE,
    source: { measureC12Allocation: async () => ({ allocatedBytes: 0 }) } }, { assess });
  const createRoots = f.io.createRoots.getMockImplementation();
  f.io.createRoots.mockImplementation(() => { capacityIo.createRoots(); return createRoots(); });
  f.io.capacity.mockImplementation(check => capacityIo.capacity(check));
  f.io.availableMemory.mockReturnValue(32 * 1024 ** 3);
  const publish = f.io.publish.getMockImplementation();
  f.io.publish.mockImplementation((leaf, value) => {
    if (leaf === 'failure.json' && refusePublication) throw Error('SECRET_SENTINEL_VALUE');
    capacityIo.publish(leaf, value); return publish(leaf, value);
  });
  const close = f.io.close.getMockImplementation();
  f.io.close.mockImplementation(() => { capacityIo.close(); close(); });
  // The fake C08 observations are independent of the host's available memory.
  const read = fs.readFileSync.bind(fs);
  jest.spyOn(fs, 'readFileSync').mockImplementation((name, ...args) =>
    name === '/proc/meminfo' ? `MemAvailable: ${16 * 1024 ** 2} kB\n` : read(name, ...args));
  try {
    await expect(execute(f, false)).rejects.toMatchObject({ code: 'C12_CAPACITY_UNKNOWN', message: 'C12_CAPACITY_UNKNOWN' });
    const archiveRoot = path.join(plan.archiveParent, `bw-c12-${plan.runId}`);
    const failurePath = path.join(archiveRoot, 'failure.json');
    if (refusePublication) expect(fs.existsSync(failurePath)).toBe(false);
    else {
      const failure = JSON.parse(read(failurePath, 'utf8'));
      expect(failure).toEqual({ version: 1, runId: plan.runId, status: 'INCOMPLETE', authority: false,
        phase: '2-initial', sourceWithheld: false, requiresSuccessfulProfileExit: true,
        capacityReason: 'DIVERGENT_POOL_READS' });
      expect(JSON.stringify(failure)).not.toContain('SECRET_SENTINEL');
    }
    const retained = JSON.parse(read(path.join(archiveRoot, 'trial-1.json'), 'utf8'));
    expect(retained).toMatchObject({ authority: false, requiresSuccessfulProfileExit: true });
    expect(fs.existsSync(path.join(archiveRoot, 'trial-2.json'))).toBe(false);
    expect(fs.existsSync(path.join(archiveRoot, 'report.json'))).toBe(false);
    expect(f.state.measured.at(-1).measurements).toHaveLength(1);
    expect(f.state.actions.filter(([name]) => name === 'backup')).toHaveLength(3);
    expect(f.state.reports.get('trial-1.json')).toMatchObject({ authority: false, requiresSuccessfulProfileExit: true });
    expect(f.state.reports.has('trial-2.json')).toBe(false);
    expect(f.state.reports.has('report.json')).toBe(false);
    expect(f.io.retire).toHaveBeenCalledTimes(1);
    expect(f.io.close).toHaveBeenCalledTimes(1);
  } finally { jest.restoreAllMocks(); }
});

test('unknown initial bindings cannot be described as source-bound execution', async () => {
  const f = profileFixture(plan); f.io.captureBindings.mockResolvedValue(null);
  await expect(execute(f)).rejects.toMatchObject({ code: 'C12_IDENTITY_UNKNOWN' });
  expect(f.ports.source.generateC12Corpus).not.toHaveBeenCalled();
});

test('missing filesystem allocation is incomplete measurement, not a negative performance result', async () => {
  const f = profileFixture(plan);
  f.ports.source.measureC12Allocation.mockResolvedValue({ allocatedBytes: null, logicalBytes: 1 });
  await expect(execute(f)).rejects.toMatchObject({ code: 'C12_MEASUREMENT_INVALID' });
  expect(f.state.reports.has('report.json')).toBe(false);
});

test('a late source-binding operation cannot start generation beyond the overall deadline', async () => {
  const f = profileFixture(plan); let clock = 0;
  f.now = () => clock;
  f.io.captureBindings.mockImplementation(async () => { clock = 300001; return { sha256: 'a'.repeat(64) }; });
  await expect(execute(f)).rejects.toMatchObject({ code: 'C12_OVERALL_DEADLINE' });
  expect(f.ports.source.generateC12Corpus).not.toHaveBeenCalled();
});

test('sampled low host memory aborts before starting another workload', async () => {
  jest.useFakeTimers();
  const f = profileFixture(plan); f.io.availableMemory.mockReturnValue(1);
  const generate = f.ports.source.generateC12Corpus.getMockImplementation();
  let release;
  f.ports.source.generateC12Corpus.mockImplementation(async options => {
    const value = await generate(options);
    await new Promise(resolve => { release = resolve; }); return value;
  });
  const pending = execute(f); pending.catch(() => {});
  await jest.advanceTimersByTimeAsync(250);
  release();
  await expect(pending).rejects.toMatchObject({ code: 'C12_MEMORY_RESERVE' });
  expect(f.ports.createResticRepository).not.toHaveBeenCalled();
});

test('a failed source outcome keeps its primary classification when closing resources also fails', async () => {
  const f = profileFixture(plan);
  f.ports.source.generateC12Corpus.mockRejectedValue(Object.assign(Error('private source'), { code: 'C12_SOURCE_IO_FAILED' }));
  f.io.close.mockImplementation(() => { throw Error('private close'); });
  await expect(execute(f)).rejects.toMatchObject({ code: 'C12_SOURCE_FAILED', cleanupUncertain: true });
  expect(f.io.retire).not.toHaveBeenCalled();
});

test('CLI failure output never forwards foreign messages, causes or code accessors', async () => {
  const file = path.join(root, 'plan.json'); fs.writeFileSync(file, JSON.stringify(plan), { mode: 0o600 });
  const f = profileFixture(plan); let getters = 0;
  const foreign = Object.defineProperty(Error('C12_FAKE_SECRET_SENTINEL'), 'code', {
    get() { getters++; throw Error('C12_FAKE_SECRET_SENTINEL'); }
  });
  f.ports.source.generateC12Corpus.mockRejectedValue(foreign);
  const result = await runProfileCli(['--plan', file, '--execute', '--calibrate'], f);
  expect(result).toMatchObject({ status: 'INCOMPLETE', failureCode: 'C12_PROFILE_FAILED' });
  expect(JSON.stringify(result)).not.toContain('C12_FAKE_SECRET_SENTINEL');
  expect(JSON.stringify(result)).not.toContain(root);
  expect(getters).toBe(0);
});

test.each(['SOURCE', 'MEASUREMENT', 'INSPECTION', 'TRACE'])('foreign %s-looking codes map only to fixed categories', prefix => {
  expect(safeCode({ code: `C12_${prefix}_FAKE_SECRET` })).toBe(`C12_${prefix}_FAILED`);
});

test('error reconstruction ignores hostile cleanup accessors as well as messages', () => {
  let calls = 0;
  const foreign = Object.defineProperty({ code: 'C12_REPORT_FAILED' }, 'cleanupUncertain', {
    get() { calls++; throw Error('private'); }
  });
  expect(reconstruct(foreign).code).toBe('C12_REPORT_FAILED');
  expect(reconstruct(foreign).cleanupUncertain).toBeUndefined();
  expect(calls).toBe(0);
});
