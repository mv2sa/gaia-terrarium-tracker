'use strict';

const fs = require('node:fs');
const childProcess = require('node:child_process');
const { prepareC12JpegBenchmark } = require('../tools/blue-whale/bw-c20-synthetic-evaluation/c12-preparation');
const { MAX_PAYLOAD_ENTRIES, MAX_FILE_BYTES, MAX_TOTAL_BYTES } = require('../lib/backup-recovery/resources');

const HASH = 'a'.repeat(64);
const frame = (id = 0, overrides = {}) => ({
  path: `timelapse/2026/11/14/camera${id}_20261114120000.jpg`,
  size: 10, sha256: HASH, mtimeMs: Date.UTC(2026, 10, 14, 12), ...overrides
});
const spec = (overrides = {}) => ({ initial: [frame()], append: [frame(1)], ...overrides });
const refusal = input => prepareC12JpegBenchmark(input).workload.refusal_code;

afterEach(() => jest.restoreAllMocks());

test('valid declared workload yields only immutable preparation, never execution or qualification', () => {
  const report = prepareC12JpegBenchmark(spec());
  expect(report).toMatchObject({ milestone: 'BW-C12-a', status: 'PREPARATION_ONLY',
    execution_allowed: false, decision: 'INCOMPLETE', benchmark: { status: 'NOT_RUN' },
    workload: { status: 'metadata-admissible', refusal_code: null,
      totals: { initial: { files: 1, bytes: 10 }, append: { files: 1, bytes: 10 },
        combined: { files: 2, bytes: 20 } },
      payload_limits: { maxEntries: MAX_PAYLOAD_ENTRIES, maxFileBytes: MAX_FILE_BYTES, maxTotalBytes: MAX_TOTAL_BYTES } } });
  expect(report.missing_prerequisites).toEqual(['parent-delivery-reconciliation', 'approved-target-topology',
    'execution-safety-envelope', 'target-measurement-method', 'performance-acceptance-criteria']);
  expect(report.benchmark.phases.map(phase => phase.id)).toEqual([
    'initialize', 'initial', 'no-change', 'append', 'verify', 'readback'
  ]);
  for (const phase of report.benchmark.phases) {
    expect(phase).toEqual({ id: phase.id, elapsed_ms: null, node_peak_rss_bytes: null,
      restic_peak_rss_bytes: null, repository_allocated_delta_bytes: null, source_content_read_bytes: null });
    expect(Object.isFrozen(phase)).toBe(true);
  }
  expect(report.limitations).toContain('declared-metadata-only-not-jpeg-byte-validation');
  expect(report.limitations).toContain('delivered-adapter-force-does-not-prove-source-read-savings');
  for (const value of [report, report.workload, report.workload.totals, report.workload.totals.initial,
    report.workload.totals.append, report.workload.totals.combined, report.workload.payload_limits,
    report.benchmark, report.benchmark.phases, report.missing_prerequisites, report.limitations]) {
    expect(Object.isFrozen(value)).toBe(true);
  }
});

test('input remains byte-identical and frozen caller data is supported', () => {
  const input = spec();
  const before = JSON.stringify(input);
  for (const item of [...input.initial, ...input.append]) Object.freeze(item);
  Object.freeze(input.initial); Object.freeze(input.append); Object.freeze(input);
  expect(refusal(input)).toBeNull();
  expect(JSON.stringify(input)).toBe(before);
  expect(prepareC12JpegBenchmark(input)).toEqual(prepareC12JpegBenchmark(input));
});

test.each([undefined, null, false, 1, '', [], new Date(), {}, { initial: [] },
  { ...spec(), execute: true }, { ...spec(), target: { approved: true } },
  { ...spec(), metrics: { elapsed_ms: 0 } }])('invalid/authority-shaped spec is refused: %#', input => {
  const report = prepareC12JpegBenchmark(input);
  expect(report.workload).toMatchObject({ status: 'refused', refusal_code: 'INVALID_SPEC', totals: null });
  expect(report.execution_allowed).toBe(false);
  expect(report.decision).toBe('INCOMPLETE');
});

test('data-only null-prototype records are supported; symbols and accessors are rejected without evaluation', () => {
  expect(refusal(Object.assign(Object.create(null), spec()))).toBeNull();
  expect(refusal({ ...spec(), [Symbol('secret')]: true })).toBe('INVALID_SPEC');
  const getter = jest.fn(() => { throw new Error('must not evaluate'); });
  const accessor = Object.defineProperty({ append: [frame(1)] }, 'initial', { get: getter, enumerable: true });
  expect(refusal(accessor)).toBe('INVALID_SPEC');
  const hidden = Object.defineProperty({ append: [frame(1)] }, 'initial', { value: [frame()] });
  expect(refusal(hidden)).toBe('INVALID_SPEC');
  expect(getter).not.toHaveBeenCalled();
});

test.each([null, undefined, [], 0, { extra: 1 }, { maxEntries: 0 }, { maxEntries: 1.5 },
  { maxEntries: Infinity }, { maxEntries: '2' }, { maxEntries: MAX_PAYLOAD_ENTRIES + 1 },
  { maxFileBytes: MAX_FILE_BYTES + 1 }, { maxTotalBytes: MAX_TOTAL_BYTES + 1 }])(
  'malformed or increased limits are refused, not silently clamped: %#', limits => {
    expect(refusal(spec({ limits }))).toBe('INVALID_LIMITS');
  }
);

test('all supplied lowerings apply to the combined workload and exact maxima remain accepted', () => {
  const lowerings = { maxEntries: 2, maxFileBytes: 10, maxTotalBytes: 20 };
  expect(prepareC12JpegBenchmark(spec({ limits: lowerings })).workload.payload_limits).toEqual(lowerings);
  expect(refusal(spec({ limits: { maxEntries: 1 } }))).toBe('ENTRY_QUOTA_EXCEEDED');
  expect(refusal(spec({ limits: { maxFileBytes: 9 } }))).toBe('FILE_QUOTA_EXCEEDED');
  expect(refusal(spec({ limits: { maxTotalBytes: 19 } }))).toBe('PAYLOAD_QUOTA_EXCEEDED');
  const limits = { maxEntries: MAX_PAYLOAD_ENTRIES, maxFileBytes: MAX_FILE_BYTES, maxTotalBytes: MAX_TOTAL_BYTES };
  expect(refusal(spec({ limits }))).toBeNull();
  expect(refusal(spec({ limits: {} }))).toBeNull();
});

test.each([{ initial: null }, { append: null }, { initial: [] }, { append: [] },
  { initial: {} }, { append: {} }])('both nonempty frame arrays are required: %#', overrides => {
  expect(refusal(spec(overrides))).toBe('INVALID_WORKLOAD');
});

test('entry count is checked before reading any potentially oversized inventory', () => {
  const oversized = new Array(MAX_PAYLOAD_ENTRIES);
  const getter = jest.fn(() => { throw new Error('must not enumerate'); });
  Object.defineProperty(oversized, 0, { get: getter });
  expect(refusal(spec({ initial: oversized }))).toBe('ENTRY_QUOTA_EXCEEDED');
  expect(getter).not.toHaveBeenCalled();
  const initial = Array.from({ length: MAX_PAYLOAD_ENTRIES - 1 }, (_, index) => frame(index, { size: 1 }));
  const report = prepareC12JpegBenchmark({ initial, append: [frame(MAX_PAYLOAD_ENTRIES, { size: 1 })] });
  expect(report.workload.totals.combined).toEqual({ files: MAX_PAYLOAD_ENTRIES, bytes: MAX_PAYLOAD_ENTRIES });
});

test.each(['empty', 'extra'])('caller-controlled %s iterator is rejected without invocation', mode => {
  const initial = [frame()];
  const iterator = jest.fn(function* () {
    if (mode === 'extra') { yield frame(); yield frame(2); }
  });
  initial[Symbol.iterator] = iterator;
  expect(refusal(spec({ initial, limits: { maxEntries: 2 } }))).toBe('INVALID_WORKLOAD');
  expect(iterator).not.toHaveBeenCalled();
});

test('within-limit accessor index is rejected without evaluation', () => {
  const initial = [frame()];
  const getter = jest.fn(() => frame());
  Object.defineProperty(initial, '0', { get: getter, enumerable: true });
  expect(refusal(spec({ initial }))).toBe('INVALID_WORKLOAD');
  expect(getter).not.toHaveBeenCalled();
});

test('sparse arrays, extra properties and non-enumerable frame indexes are refused', () => {
  const sparse = new Array(1);
  expect(refusal(spec({ initial: sparse }))).toBe('INVALID_WORKLOAD');
  sparse.extra = frame();
  expect(refusal(spec({ initial: sparse }))).toBe('INVALID_WORKLOAD');
  const extra = [frame()];
  extra.extra = true;
  expect(refusal(spec({ initial: extra }))).toBe('INVALID_WORKLOAD');
  expect(refusal(spec({ append: extra }))).toBe('INVALID_WORKLOAD');
  const hidden = [frame()];
  Object.defineProperty(hidden, '0', { enumerable: false });
  expect(refusal(spec({ initial: hidden }))).toBe('INVALID_WORKLOAD');
});

test('array subclasses and unsupported prototypes are refused; frozen ordinary arrays remain accepted', () => {
  class FrameArray extends Array {}
  expect(refusal(spec({ initial: new FrameArray(frame()) }))).toBe('INVALID_WORKLOAD');
  expect(refusal(spec({ initial: Object.setPrototypeOf([frame()], null) }))).toBe('INVALID_WORKLOAD');
  const ordinary = Object.freeze([Object.freeze(frame())]);
  expect(refusal(spec({ initial: ordinary }))).toBeNull();
});

test.each([undefined, null, [], {}, new Date(), { ...frame(), mode: 0o600 },
  { ...frame(), symlink: false }, { path: frame().path, size: 10, sha256: HASH }])(
  'incomplete or extended frame declarations are refused: %#', item => {
    expect(refusal(spec({ initial: [item] }))).toBe('INVALID_FRAME');
  }
);

test.each([null, 1, 'x'.repeat(4097), '/private/camera.jpg', '../camera.jpg',
  'timelapse/2026/11/14/../camera_20261114120000.jpg',
  'timelapse\\2026\\11\\14\\camera_20261114120000.jpg',
  'timelapse/2026/11/14/camera\n_20261114120000.jpg',
  'timelapse/2026/11/14/camera\u007f_20261114120000.jpg',
  'timelapse/2026/11/14/camera_20261114120000.jpeg',
  'timelapse/2026/11/14/camera_20261114120000.mp4',
  'timelapse/2026/11/14/camera_20261114120000.JPG',
  'timelapse/2026/11/14/_20261114120000.jpg',
  'timelapse/2026/11/14/camera_20261115120000.jpg',
  'timelapse/2026/13/14/camera_20261314120000.jpg',
  'timelapse/2026/02/30/camera_20260230120000.jpg',
  'timelapse/2026/11/14/camera_20261114240000.jpg',
  'timelapse/2026/11/14/camera_20261114126000.jpg',
  'timelapse/2026/11/14/camera_20261114120060.jpg'])('unsafe/non-camera date path is refused: %#', path => {
  expect(refusal(spec({ initial: [frame(0, { path })] }))).toBe('INVALID_FRAME_PATH');
});

test('leap-day filenames are checked as calendar dates, independently of meaningful mtimes', () => {
  expect(refusal(spec({ initial: [frame(0, {
    path: 'timelapse/2024/02/29/any-prefix_20240229000000.jpg', mtimeMs: 0
  })] }))).toBeNull();
  expect(refusal(spec({ initial: [frame(0, {
    path: 'timelapse/2025/02/29/any-prefix_20250229000000.jpg'
  })] }))).toBe('INVALID_FRAME_PATH');
});

test.each([0, -1, 0.1, null, '10', NaN, Infinity, Number.MAX_SAFE_INTEGER + 1])('invalid byte size is refused: %#', size => {
  expect(refusal(spec({ initial: [frame(0, { size })] }))).toBe('INVALID_FRAME_SIZE');
});

test('per-file and combined payload boundaries apply before any native work', () => {
  expect(refusal(spec({ initial: [frame(0, { size: MAX_FILE_BYTES })] }))).toBeNull();
  expect(refusal(spec({ initial: [frame(0, { size: MAX_FILE_BYTES + 1 })] }))).toBe('FILE_QUOTA_EXCEEDED');
  const initial = Array.from({ length: 10 }, (_, index) => frame(index, { size: MAX_FILE_BYTES }));
  const append = [frame(10, { size: MAX_TOTAL_BYTES - MAX_FILE_BYTES * 10 })];
  expect(prepareC12JpegBenchmark({ initial, append }).workload.totals.combined.bytes).toBe(MAX_TOTAL_BYTES);
  const report = prepareC12JpegBenchmark({ initial, append: [{ ...append[0], size: append[0].size + 1 }] });
  expect(report.workload).toMatchObject({ refusal_code: 'PAYLOAD_QUOTA_EXCEEDED', totals: null });
});

test.each([undefined, 1, 'A'.repeat(64), 'a'.repeat(63), 'a'.repeat(65), 'z'.repeat(64)])('invalid digest is refused: %#', sha256 => {
  expect(refusal(spec({ initial: [frame(0, { sha256 })] }))).toBe('INVALID_FRAME_HASH');
});

test.each([undefined, null, '0', -1, 0.1, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, 8640000000000001])(
  'invalid/out-of-Date-range mtime is refused: %#', mtimeMs => {
    expect(refusal(spec({ initial: [frame(0, { mtimeMs })] }))).toBe('INVALID_FRAME_MTIME');
  }
);

test('maximum Date mtime is accepted, but duplicate paths are refused within and across states', () => {
  expect(refusal(spec({ initial: [frame(0, { mtimeMs: 8640000000000000 })] }))).toBeNull();
  expect(refusal(spec({ initial: [frame(), frame()] }))).toBe('DUPLICATE_FRAME_PATH');
  expect(refusal(spec({ append: [frame()] }))).toBe('DUPLICATE_FRAME_PATH');
  expect(refusal(spec({ append: [frame(1), frame(1)] }))).toBe('DUPLICATE_FRAME_PATH');
});

test('report excludes supplied filenames, digests, unknown fields and sensitive canaries', () => {
  const secret = 'private-care-key-canary';
  const input = spec({ initial: [frame(0, { path: `timelapse/2026/11/14/${secret}_20261114120000.jpg` })] });
  expect(JSON.stringify(prepareC12JpegBenchmark(input))).not.toContain(secret);
  expect(JSON.stringify(prepareC12JpegBenchmark(input))).not.toContain(HASH);
  expect(JSON.stringify(prepareC12JpegBenchmark({ ...input, privatePath: `/private/${secret}` }))).not.toContain(secret);
});

test('admissible, missing and refused preparation perform no filesystem or subprocess effects', () => {
  const spies = [
    ...['statSync', 'lstatSync', 'realpathSync', 'readFileSync', 'openSync', 'writeFileSync',
      'mkdirSync', 'readdirSync', 'rmSync'].map(name => jest.spyOn(fs, name)),
    ...['spawn', 'exec', 'execFile', 'fork'].map(name => jest.spyOn(childProcess, name))
  ];
  prepareC12JpegBenchmark(spec());
  prepareC12JpegBenchmark();
  prepareC12JpegBenchmark(spec({ initial: [frame(0, { size: 0 })] }));
  for (const spy of spies) expect(spy).not.toHaveBeenCalled();
});
