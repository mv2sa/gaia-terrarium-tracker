'use strict';

const fs = require('fs');
const { samplePressure, createPressureGuard } = require('../scripts/local-ci/ae05/pressure');

const GIB = 1024 ** 3;
const requiredBytes = 3 * GIB;
const good = {
  memAvailableBytes: 7 * GIB,
  swapTotalBytes: 4 * GIB,
  swapFreeBytes: 2 * GIB,
  swapOutPages: 10,
  memorySomeAvg10: 5,
  memoryFullAvg10: 0.5,
  storageReady: true,
};

function qualify(guard, sample = good, start = 0) {
  for (let time = start; time < start + 60_000; time += 5_000) {
    expect(guard.observe(sample, time)).toBe(false);
  }
  return guard.observe(sample, start + 60_000);
}

describe('pressure sampling', () => {
  const valid = {
    '/proc/meminfo': 'MemAvailable: 7340032 kB\nSwapTotal: 4194304 kB\nSwapFree: 2097152 kB\n',
    '/proc/vmstat': 'pswpout 10\n',
    '/proc/pressure/memory': 'some avg10=5.00 avg60=0.00 total=0\nfull avg10=0.50 avg60=0.00 total=0\n',
  };
  function mockProc(files) {
    let nextFd = 0;
    const handles = new Map();
    jest.spyOn(fs, 'openSync').mockImplementation((path) => {
      if (!(path in files)) throw new Error('unavailable');
      const fd = ++nextFd;
      handles.set(fd, { data: Buffer.from(files[path]), offset: 0 });
      return fd;
    });
    jest.spyOn(fs, 'readSync').mockImplementation((fd, buffer, offset, length) => {
      const handle = handles.get(fd);
      const count = Math.min(length, handle.data.length - handle.offset);
      handle.data.copy(buffer, offset, handle.offset, handle.offset + count);
      handle.offset += count;
      return count;
    });
    jest.spyOn(fs, 'closeSync').mockImplementation(() => {});
  }
  afterEach(() => jest.restoreAllMocks());

  test('parses bounded proc files into bytes and pressure values', () => {
    mockProc(valid);
    const { storageReady, ...expected } = good;
    expect(samplePressure()).toEqual(expected);
  });

  test.each([
    ['oversized', { ...valid, '/proc/meminfo': 'x'.repeat(65537) }],
    ['missing', { ...valid, '/proc/vmstat': '' }],
    ['duplicate', { ...valid, '/proc/vmstat': 'pswpout 10\npswpout 11\n' }],
    ['bad units', { ...valid, '/proc/meminfo': valid['/proc/meminfo'].replace('kB', 'MB') }],
    ['unsafe integer', { ...valid, '/proc/vmstat': 'pswpout 9007199254740992\n' }],
    ['malformed psi', { ...valid, '/proc/pressure/memory': 'some avg10=NaN\nfull avg10=0\n' }],
    ['unavailable', {}],
  ])('fails closed on %s', (_name, files) => {
    mockProc(files);
    expect(samplePressure()).toBeNull();
  });
});

describe('pressure guard', () => {
  test('requires full continuous minute at inclusive thresholds', () => {
    expect(qualify(createPressureGuard({ requiredBytes }))).toBe(true);
  });
  test('accepts disabled swap', () => {
    expect(qualify(createPressureGuard({ requiredBytes }), {
      ...good, swapTotalBytes: 0, swapFreeBytes: 0,
    })).toBe(true);
  });
  test.each([
    ['measured RAM bound', { memAvailableBytes: 7 * GIB - 1 }],
    ['free swap', { swapFreeBytes: 2 * GIB - 1 }],
    ['some pressure', { memorySomeAvg10: 5.01 }],
    ['full pressure', { memoryFullAvg10: 0.51 }],
    ['missing storage admission', { storageReady: undefined }],
    ['negative counter', { swapOutPages: -1 }],
    ['malformed PSI', { memoryFullAvg10: NaN }],
    ['invalid swap', { swapFreeBytes: 5 * GIB }],
  ])('rejects %s and resets the interval', (_name, override) => {
    const guard = createPressureGuard({ requiredBytes });
    expect(guard.observe(good, 0)).toBe(false);
    expect(guard.observe({ ...good, ...override }, 5_000)).toBe(false);
    expect(qualify(guard, good, 10_000)).toBe(true);
  });
  test.each([
    ['backwards clock', 4_999, good],
    ['sampling gap', 10_001, good],
    ['swap out', 10_000, { ...good, swapOutPages: 11 }],
    ['counter rollback', 10_000, { ...good, swapOutPages: 9 }],
  ])('%s restarts the window', (_name, time, next) => {
    const guard = createPressureGuard({ requiredBytes });
    guard.observe(good, 0);
    guard.observe(good, 5_000);
    expect(guard.observe(next, time)).toBe(false);
    expect(qualify(guard, next, time)).toBe(true);
  });
  test('explicit reset and invalid timestamps fail closed', () => {
    const guard = createPressureGuard({ requiredBytes });
    guard.observe(good, 0);
    guard.reset();
    expect(guard.observe(good, NaN)).toBe(false);
    expect(qualify(guard, good, 5_000)).toBe(true);
  });
  test.each([0, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER, undefined])(
    'rejects invalid requiredBytes %s', (value) => {
      expect(() => createPressureGuard({ requiredBytes: value })).toThrow(TypeError);
    },
  );
});
