'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { AbortController } = globalThis;
const main = require('./helpers/blue-whale-c12-benchmark');
const { inspectPoint } = require('./helpers/blue-whale-c12-benchmark-run');
const { profileFixture } = require('./helpers/blue-whale-c12-benchmark-fixture');
const { safeCode, reconstruct } = require('./helpers/blue-whale-c12-benchmark-errors');

let root, plan;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'c12-profile-guards-')); fs.chmodSync(root, 0o700);
  const archiveParent = path.join(root, 'archive'), ssdParent = path.join(root, 'ssd');
  fs.mkdirSync(archiveParent, { mode: 0o700 }); fs.mkdirSync(ssdParent, { mode: 0o700 });
  plan = { version: 1, runId: '123e4567-e89b-42d3-a456-426614174000',
    archiveParent, ssdParent, binaryPath: '/fixture/pinned-restic' };
});
afterEach(() => { jest.restoreAllMocks(); jest.useRealTimers(); fs.rmSync(root, { recursive: true, force: true }); });
const run = f => main.runC12Benchmark({ plan, execute: true, calibration: true }, f);

test('default runtime ports are lazy and cannot execute when the binding preflight refuses', async () => {
  const f = profileFixture(plan);
  f.io.captureBindings.mockRejectedValue(Object.assign(Error('stop before source'), { code: 'C12_IDENTITY_UNKNOWN' }));
  await expect(run({ io: f.io })).rejects.toMatchObject({ code: 'C12_IDENTITY_UNKNOWN' });
  expect(f.io.retire).not.toHaveBeenCalled();
});

test.each([
  { groupQuiescent: false }, { elapsedMs: -1 }, { elapsedMs: 60001 }, { nativeRssBytes: 0 },
  { nativeCpuUserUs: null }, { nativeCpuSystemUs: -1 }
])('incomplete native command metrics cannot become a negative qualification %#', async change => {
  const f = profileFixture(plan);
  const factory = f.ports.measurement.createC12MeasuredSpawn.getMockImplementation();
  f.ports.measurement.createC12MeasuredSpawn.mockImplementation(options => {
    const measured = factory(options); const finish = measured.finish.getMockImplementation();
    measured.finish.mockImplementation(async () => (await finish()).map(value => ({ ...value, ...change })));
    return measured;
  });
  await expect(run(f)).rejects.toMatchObject({ code: 'C12_MEASUREMENT_INVALID' });
  expect(f.io.retire).not.toHaveBeenCalled();
});

test('missing fresh metrics are unavailable, never a zero-command success', async () => {
  const f = profileFixture(plan);
  const factory = f.ports.measurement.createC12MeasuredSpawn.getMockImplementation();
  f.ports.measurement.createC12MeasuredSpawn.mockImplementation(options => {
    const measured = factory(options); measured.finish.mockResolvedValue([]); return measured;
  });
  await expect(run(f)).rejects.toMatchObject({ code: 'C12_MEASUREMENT_INVALID' });
});

test.each([{ status: 'INCOMPLETE', sourceReadBytes: null }, { status: 'COMPLETE', sourceReadBytes: -1 }])
('traced byte attribution must be complete and nonnegative %#', async trace => {
  const f = profileFixture(plan);
  const factory = f.ports.measurement.createC12MeasuredSpawn.getMockImplementation();
  f.ports.measurement.createC12MeasuredSpawn.mockImplementation(options => {
    const measured = factory(options); const finish = measured.finish.getMockImplementation();
    measured.finish.mockImplementation(async () => (await finish()).map(value => options.traced ? { ...value, trace } : value));
    return measured;
  });
  await expect(run(f)).rejects.toMatchObject({ code: 'C12_MEASUREMENT_INVALID' });
  expect(f.io.retire).toHaveBeenCalledTimes(1);
});

test('missing harness counters are not projected as measured zero', async () => {
  const f = profileFixture(plan);
  const verify = f.ports.source.verifyC12Tree.getMockImplementation();
  f.ports.source.verifyC12Tree.mockImplementation(async options => ({ ...await verify(options), sourceReadBytes: null }));
  await expect(run(f)).rejects.toMatchObject({ code: 'C12_MEASUREMENT_INVALID' });
  expect(f.ports.createResticRepository).not.toHaveBeenCalled();
});

test('readback count and payload must agree with the independent point inventory', async () => {
  const f = profileFixture(plan);
  const verify = f.ports.source.verifyC12Tree.getMockImplementation();
  f.ports.source.verifyC12Tree.mockImplementation(async options => {
    const value = await verify(options);
    return options.root.includes('read-initial-') ? { ...value, fileCount: 0 } : value;
  });
  await expect(run(f)).rejects.toMatchObject({ code: 'C12_READBACK_MISMATCH' });
  expect(f.io.restoreSource).not.toHaveBeenCalled();
  expect(f.state.reports.get('failure.json').sourceWithheld).toBe(true);
});

test('evidence publication failure cannot authorize deletion of its trial', async () => {
  const f = profileFixture(plan);
  const publish = f.io.publish.getMockImplementation();
  f.io.publish.mockImplementation((leaf, value) => {
    if (leaf === 'trial-1.json') throw Object.assign(Error('private'), { code: 'C12_REPORT_FAILED' });
    return publish(leaf, value);
  });
  await expect(run(f)).rejects.toMatchObject({ code: 'C12_REPORT_FAILED' });
  expect(f.io.retire).not.toHaveBeenCalled();
});

test('closing uncertainty after a successful observation prevents a successful profile result', async () => {
  const f = profileFixture(plan); f.io.close.mockImplementation(() => { throw Error('uncertain'); });
  await expect(run(f)).rejects.toMatchObject({ code: 'C12_CLEANUP_UNCERTAIN' });
});

test('a report can never claim exact Node memory when its HWM observation is missing', async () => {
  const f = profileFixture(plan); f.nodeHwm = () => null;
  await expect(run(f)).rejects.toMatchObject({ code: 'C12_MEASUREMENT_INVALID' });
});

test('oversized native listing stderr stops inspection without retaining or exposing it', async () => {
  const f = profileFixture(plan, { stderrBytes: 1024 * 1024 + 1 });
  await expect(run(f)).rejects.toMatchObject({ code: 'C12_LISTING_FAILED' });
  expect(f.io.retire).not.toHaveBeenCalled();
});

test('an aborted read-only inspection refuses even when a native fake closes successfully', async () => {
  const f = profileFixture(plan); const controller = new AbortController(); controller.abort();
  const measured = f.ports.measurement.createC12MeasuredSpawn({ traced: false });
  const id = 'a'.repeat(64), expectedFiles = [{ size: 1 }];
  await expect(inspectPoint({ measured, binaryPath: plan.binaryPath, repositoryDir: '/fixture/repository',
    scratchDir: '/fixture/scratch', passwordFile: '/fixture/password', id, expectedFiles,
    sourceLimits: { maxPayloadEntries: 1, maxFileBytes: 1, maxTotalBytes: 1 }, commandMs: 60000,
    signal: controller.signal, inspector: async ({ chunks }) => {
      for await (const _chunk of chunks) { /* Observe native output completion. */ }
      return { nativeId: id, fileCount: 1, payloadBytes: 1 };
    } })).rejects.toMatchObject({ code: 'C12_LISTING_FAILED' });
});

test('a failed diagnostic publication does not mask the original source failure', async () => {
  const f = profileFixture(plan);
  f.ports.source.generateC12Corpus.mockRejectedValue(Object.assign(Error('private'), { code: 'C12_SOURCE_IO_FAILED' }));
  const publish = f.io.publish.getMockImplementation();
  f.io.publish.mockImplementation((leaf, value) => {
    if (leaf === 'failure.json') throw Error('private diagnostic');
    return publish(leaf, value);
  });
  await expect(run(f)).rejects.toMatchObject({ code: 'C12_SOURCE_FAILED' });
});

test('the independent overall timer aborts a blocked phase without a timing bypass', async () => {
  jest.useFakeTimers();
  const f = profileFixture(plan); const generate = f.ports.source.generateC12Corpus.getMockImplementation();
  let release;
  f.ports.source.generateC12Corpus.mockImplementation(async options => {
    const value = await generate(options); await new Promise(resolve => { release = resolve; }); return value;
  });
  const pending = run(f); pending.catch(() => {});
  await jest.advanceTimersByTimeAsync(main.CALIBRATION.overallMs - 5000);
  release();
  await expect(pending).rejects.toMatchObject({ code: 'C12_OVERALL_DEADLINE' });
  expect(f.ports.createResticRepository).not.toHaveBeenCalled();
});

test('fixed error reconstruction ignores proxies that throw from descriptor inspection', () => {
  const error = new Proxy({}, { getOwnPropertyDescriptor() { throw Error('C12_FAKE_SECRET_SENTINEL'); } });
  expect(safeCode(error)).toBe('C12_PROFILE_FAILED');
  expect(reconstruct(error).message).toBe('C12_PROFILE_FAILED');
});

test('default dry-run options never create roots or call native ports', async () => {
  const f = profileFixture(plan);
  const value = await main.runC12Benchmark({ plan }, f);
  expect(value).toMatchObject({ status: 'PREPARATION_ONLY', qualification: 'NOT_RUN' });
  expect(f.io.createRoots).not.toHaveBeenCalled();
});

test.each([{ execute: 'yes' }, { calibration: 1 }, { extra: true }])('invalid option fields refuse %#', async extra => {
  await expect(main.runC12Benchmark({ plan, ...extra })).rejects.toMatchObject({ code: 'C12_OPTIONS_INVALID' });
});

test('symbols, non-data fields and invalid exact plans are not normalized into execution', () => {
  let calls = 0;
  const hidden = Object.defineProperty({ ...plan }, 'binaryPath', { enumerable: true, get() { calls++; return 'secret'; } });
  expect(() => main.validatePlan(hidden)).toThrow('C12_PLAN_INVALID');
  expect(() => main.validatePlan({ ...plan, version: 2 })).toThrow('C12_PLAN_INVALID');
  expect(() => main.validatePlan({ ...plan, runId: 7 })).toThrow('C12_PLAN_INVALID');
  expect(() => main.validatePlan({ ...plan, ssdParent: plan.archiveParent })).toThrow('C12_PLAN_INVALID');
  expect(() => main.validatePlan({ ...plan, [Symbol('hidden')]: true })).toThrow('C12_PLAN_INVALID');
  expect(calls).toBe(0);
});

test('an empty object may parse as JSON but is never a valid execution plan', () => {
  expect(main.parseJsonStrict('{}')).toEqual({});
  expect(() => main.validatePlan(main.parseJsonStrict('{}'))).toThrow('C12_PLAN_INVALID');
  expect(() => main.parseJsonStrict('[]')).toThrow('C12_PLAN_INVALID');
  expect(() => main.parseJsonStrict('{"version":1,"\\u0076ersion":1}')).toThrow('C12_PLAN_INVALID');
});

test('plan descriptor mismatch and short reads refuse without trusting pathname metadata', () => {
  const file = path.join(root, 'plan.json'); fs.writeFileSync(file, JSON.stringify(plan), { mode: 0o600 });
  const changed = { ...fs, fstatSync: fd => {
    const stat = fs.fstatSync(fd); return Object.assign(Object.create(stat), { ino: stat.ino + 1 });
  } };
  expect(() => main.readPrivatePlan(file, changed)).toThrow('C12_PLAN_PRIVATE_FILE_REQUIRED');
  expect(() => main.readPrivatePlan(file, { ...fs, readSync: () => 0 })).toThrow('C12_PLAN_UNREADABLE');
});

test('plan input has a hard byte ceiling and fatal UTF-8 rather than replacement decoding', () => {
  const file = path.join(root, 'plan.json'); fs.writeFileSync(file, Buffer.alloc(16385), { mode: 0o600 });
  expect(() => main.readPrivatePlan(file)).toThrow('C12_PLAN_INVALID');
  fs.writeFileSync(file, Buffer.from([255]));
  expect(() => main.readPrivatePlan(file)).toThrow('C12_PLAN_UNREADABLE');
});

test('a changing opened plan and permission-denied fresh-root probe cannot look absent', () => {
  const file = path.join(root, 'plan.json'); fs.writeFileSync(file, JSON.stringify(plan), { mode: 0o600 });
  let reads = 0;
  const port = { ...fs, fstatSync: fd => {
    const stat = fs.fstatSync(fd);
    return ++reads === 2 ? Object.assign(Object.create(stat), { mtimeMs: stat.mtimeMs + 1 }) : stat;
  } };
  expect(() => main.readPrivatePlan(file, port)).toThrow('C12_PLAN_UNREADABLE');
  const lstatSync = filename => {
    if (filename.includes('bw-c12-')) throw Object.assign(Error('private'), { code: 'EACCES' });
    return fs.lstatSync(filename);
  };
  expect(() => main.assertFreshRun(plan, { ...fs, lstatSync })).toThrow('C12_PARENT_UNTRUSTED');
});

test('a broken result at the executor boundary cannot be promoted to completed qualification', async () => {
  const module = require('./helpers/blue-whale-c12-benchmark-run');
  jest.spyOn(module, 'executeC12Profile').mockResolvedValue(null);
  await expect(run(profileFixture(plan))).rejects.toMatchObject({ code: 'C12_EXECUTION_INCOMPLETE' });
});

test('the default Node HWM observation is used when no test clock/metric port is supplied', async () => {
  const f = profileFixture(plan); delete f.nodeHwm;
  jest.spyOn(process, 'resourceUsage').mockReturnValue({ maxRSS: 1024 });
  await expect(run(f)).resolves.toMatchObject({ status: 'CALIBRATION_ONLY', summary: { nodeHwmBytes: 1048576 } });
});

test('an interrupted withholding transition is reported unknown, not as a fabricated source location', async () => {
  const f = profileFixture(plan);
  f.io.withholdSource.mockImplementation(() => { throw Object.assign(Error('private'), { code: 'C12_ROOT_CHANGED' }); });
  await expect(run(f)).rejects.toMatchObject({ code: 'C12_ROOT_CHANGED' });
  expect(f.state.reports.get('failure.json').sourceWithheld).toBeNull();
});

test('test doubles also enforce report-before-retirement and withheld-source restoration', async () => {
  const f = profileFixture(plan);
  expect(() => f.io.retire([])).toThrow('C12_REPORT_FAILED');
  const measured = f.ports.measurement.createC12MeasuredSpawn({ traced: false });
  const repo = f.ports.createResticRepository({ spawn: measured.spawn, repositoryDir: '/fixture/repository' });
  await expect(repo.restore({ nativeId: 'a'.repeat(64), targetDir: '/fixture/readback' }))
    .rejects.toMatchObject({ code: 'C12_RESTORE_SOURCE_READ' });
  await expect(f.ports.inspectC12Snapshot({ nativeId: 'a'.repeat(64), expectedFiles: [],
    chunks: (async function* () {})() })).rejects.toMatchObject({ code: 'C12_READBACK_MISMATCH' });
});
