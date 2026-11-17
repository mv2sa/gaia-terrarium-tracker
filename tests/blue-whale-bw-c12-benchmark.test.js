'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { profileFixture } = require('./helpers/blue-whale-c12-benchmark-fixture');
const {
  CALIBRATION,
  REPRESENTATIVE,
  assertFreshRun,
  parseArgs,
  parseJsonStrict,
  readPrivatePlan,
  runC12Benchmark,
  runProfileCli,
  validatePlan
} = require('./helpers/blue-whale-c12-benchmark');

const RUN_ID = '123e4567-e89b-42d3-a456-426614174000';
let tmp;
let archive;
let ssd;
let plan;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'c12-benchmark-test-'));
  archive = path.join(tmp, 'archive');
  ssd = path.join(tmp, 'ssd');
  fs.mkdirSync(archive);
  fs.mkdirSync(ssd);
  fs.chmodSync(archive, 0o700);
  fs.chmodSync(ssd, 0o700);
  plan = { version: 1, binaryPath: '/usr/bin/restic', archiveParent: archive, ssdParent: ssd, runId: RUN_ID };
});

afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

describe('C12 plan boundary', () => {
  test('rejects duplicate JSON keys and malformed input', () => {
    expect(() => parseJsonStrict('{"a":1,"a":2}')).toThrow('C12_PLAN_INVALID');
    expect(() => parseJsonStrict('{"a":')).toThrow('C12_PLAN_INVALID');
    expect(() => parseJsonStrict('{"a":1} trailing')).toThrow('C12_PLAN_INVALID');
  });

  test('accepts only the exact plan shape and UUIDv4', () => {
    expect(validatePlan(plan)).toMatchObject({ runId: RUN_ID });
    expect(() => validatePlan({ ...plan, arbitrary: true })).toThrow('C12_PLAN_INVALID');
    expect(() => validatePlan({ ...plan, runId: 'not-a-uuid' })).toThrow('C12_PLAN_INVALID');
    expect(() => validatePlan({ ...plan, binaryPath: 'relative' })).toThrow('C12_PLAN_INVALID');
    expect(() => validatePlan(null)).toThrow('C12_PLAN_INVALID');
  });

  test('parses only known flags and requires one plan', () => {
    expect(parseArgs(['--plan', 'p.json'])).toMatchObject({ execute: false, calibration: false });
    expect(parseArgs(['--plan', 'p.json', '--execute']).execute).toBe(true);
    expect(parseArgs(['--plan', 'p.json', '--calibrate']).calibration).toBe(true);
    for (const args of [[], ['--other'], ['--plan'], ['--plan', 'x', '--plan', 'y'],
      ['--plan', 'x', '--execute', '--execute']]) {
      expect(() => parseArgs(args)).toThrow('C12_FLAGS_INVALID');
    }
    expect(() => parseArgs(null)).toThrow('C12_FLAGS_INVALID');
  });

  test('reads private regular plans without following links', () => {
    const file = path.join(tmp, 'plan.json');
    fs.writeFileSync(file, JSON.stringify(plan), { mode: 0o600 });
    expect(readPrivatePlan(file)).toMatchObject(plan);
    const link = path.join(tmp, 'plan-link');
    fs.symlinkSync(file, link);
    expect(() => readPrivatePlan(link)).toThrow('C12_PLAN_PRIVATE_FILE_REQUIRED');
    fs.chmodSync(file, 0o644);
    expect(() => readPrivatePlan(file)).toThrow('C12_PLAN_PRIVATE_FILE_REQUIRED');
  });

  test('rejects unsafe parents and existing roots', () => {
    expect(assertFreshRun(plan)).toMatchObject({ runName: `bw-c12-${RUN_ID}` });
    fs.mkdirSync(path.join(archive, `bw-c12-${RUN_ID}`));
    expect(() => assertFreshRun(plan)).toThrow('C12_RUN_ROOT_EXISTS');
    expect(() => assertFreshRun({ ...plan, archiveParent: '/missing/c12-parent' })).toThrow('C12_PARENT_UNTRUSTED');
  });
});

describe('C12 benchmark public flow', () => {
  test('dry run stays preparation-only and does not create run roots', async () => {
    const result = await runC12Benchmark({ plan, execute: false, calibration: false });
    expect(result).toMatchObject({
      status: 'PREPARATION_ONLY',
      decision: 'INCOMPLETE',
      qualification: 'NOT_RUN',
      routineCaptureQualified: false,
      profile: 'representative'
    });
    expect(fs.existsSync(path.join(archive, `bw-c12-${RUN_ID}`))).toBe(false);
  });

  test('calibration uses fixed tiny bounds and can never qualify', async () => {
    const result = await runC12Benchmark({ plan, execute: false, calibration: true });
    expect(CALIBRATION).toMatchObject({ initialDays: 2, framesPerDay: 1, appendDays: 1, maxPayloadBytes: 65536 });
    expect(result).toMatchObject({ status: 'PREPARATION_ONLY', profile: 'calibration' });
    const simulated = profileFixture(plan);
    const completed = await runC12Benchmark({ plan, execute: true, calibration: true }, simulated);
    expect(completed).toMatchObject({ status: 'CALIBRATION_ONLY', decision: 'INCOMPLETE_CALIBRATION',
      qualification: 'DOES_NOT_QUALIFY_C12', routineCaptureQualified: false });
  });

  test('representative bounds are fixed and the composed fake flow does not qualify routine capture', async () => {
    expect(REPRESENTATIVE).toMatchObject({
      initialFiles: 16790, combinedFiles: 16836, maxEntries: 17000,
      maxFileBytes: 2097152, maxPayloadBytes: 20 * 1024 ** 3, commandMs: 300000
    });
    const simulated = profileFixture(plan);
    const completed = await runC12Benchmark({ plan, execute: true, calibration: false }, simulated);
    expect(completed).toMatchObject({ status: 'RESTIC_REPOSITORY_VIABLE', qualification: 'COMPLETED',
      routineCaptureQualified: false, summary: { nativeCommands: 18 } });
    expect(simulated.ports.source.generateC12Corpus).toHaveBeenCalledWith(
      expect.objectContaining({ initialDays: 365, framesPerDay: 46, appendDays: 1 }), expect.any(Object));
  });

  test('invalid options refuse before evaluating execution ports', async () => {
    await expect(runC12Benchmark({ plan, execute: true, calibration: true, surprise: true }))
      .rejects.toThrow('C12_OPTIONS_INVALID');
  });

  test('CLI returns fixed failure codes and emits no private path', async () => {
    const result = await runProfileCli(['--unexpected']);
    expect(result).toMatchObject({ status: 'INCOMPLETE', failureCode: 'C12_FLAGS_INVALID' });
    expect(JSON.stringify(result)).not.toContain(tmp);
  });
});
