'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const { createResidentWeightSnapshotCache } = require('../lib/resident-weight-snapshot-cache');
const { createResidentWeightStorage } = require('../lib/resident-weight-storage');
const { readWeightEvents } = require('../lib/resident-weight-ledger');

test('cache freezes snapshots and projections, loads once, replaces revisions and invalidates', () => {
  const cache = createResidentWeightSnapshotCache({ nowMs: () => 1 });
  const load = jest.fn(() => ({ events: [{ id: 'one', extra: null }], skippedLines: 0 }));
  const build = jest.fn(() => ({ items: [{ nested: { text: 'one' } }] }));
  const first = cache.snapshot('root', 'hash', load);
  expect(cache.snapshot('root', 'hash', load)).toBe(first);
  expect(Object.isFrozen(first.events[0])).toBe(true);
  expect(() => { first.events[0].id = 'changed'; }).toThrow();
  const projected = cache.projection('root', 'hash', 'resident', build);
  expect(cache.projection('root', 'hash', 'resident', build)).toBe(projected);
  expect(Object.isFrozen(projected.items[0].nested)).toBe(true);
  expect(load).toHaveBeenCalledTimes(1); expect(build).toHaveBeenCalledTimes(1);
  cache.projection('root', 'other-hash', 'resident', build);
  cache.snapshot('root', 'new-hash', load);
  expect(load).toHaveBeenCalledTimes(2);
  cache.invalidate('root'); cache.invalidate('missing');
  cache.snapshot('root', 'new-hash', load); expect(load).toHaveBeenCalledTimes(3);
});

test('absolute TTL never refreshes on hits; rollback and nonfinite clocks discard retention', () => {
  let now = 0;
  const cache = createResidentWeightSnapshotCache({ nowMs: () => now });
  const load = jest.fn(() => ({ value: 'ok' }));
  cache.snapshot('root', 'hash', load);
  now = 299999; cache.snapshot('root', 'hash', load); expect(load).toHaveBeenCalledTimes(1);
  now = 300000; cache.snapshot('root', 'hash', load); expect(load).toHaveBeenCalledTimes(2);
  now = 299999; cache.snapshot('root', 'hash', load); expect(load).toHaveBeenCalledTimes(3);
  cache.snapshot('root', 'hash', load); expect(load).toHaveBeenCalledTimes(4);
  now = NaN; cache.snapshot('root', 'hash', load); cache.snapshot('root', 'hash', load);
  expect(load).toHaveBeenCalledTimes(6);
  now = 500; cache.snapshot('root', 'hash', load);
  now = Infinity; expect(cache.projection('root', 'hash', 'r', () => 'uncached')).toBe('uncached');
});

test('eight namespace LRU and eight per-namespace projection LRU are bounded', () => {
  const cache = createResidentWeightSnapshotCache({ nowMs: () => 1 });
  const load = jest.fn(() => ({ events: [] }));
  for (let n = 0; n < 8; n++) cache.snapshot(`root${n}`, 'hash', load);
  cache.snapshot('root0', 'hash', load); cache.snapshot('root8', 'hash', load);
  cache.snapshot('root0', 'hash', load); expect(load).toHaveBeenCalledTimes(9);
  cache.snapshot('root1', 'hash', load); expect(load).toHaveBeenCalledTimes(10);
  const build = jest.fn(() => ({ items: [] }));
  for (let n = 0; n < 8; n++) cache.projection('root1', 'hash', `r${n}`, build);
  cache.projection('root1', 'hash', 'r0', build);
  cache.projection('root1', 'hash', 'r8', build);
  cache.projection('root1', 'hash', 'r0', build); expect(build).toHaveBeenCalledTimes(9);
  cache.projection('root1', 'hash', 'r1', build); expect(build).toHaveBeenCalledTimes(10);
});

test('conservative nested-object/string accounting enforces namespace and global retention charges', () => {
  const load = jest.fn(() => ({ text: 'x'.repeat(100) }));
  const tiny = createResidentWeightSnapshotCache({ nowMs: () => 1, maxNamespaceBytes: 500 });
  tiny.snapshot('a', 'hash', load); tiny.snapshot('a', 'hash', load); expect(load).toHaveBeenCalledTimes(2);
  const globalTiny = createResidentWeightSnapshotCache({ nowMs: () => 1, maxBytes: 500 });
  globalTiny.snapshot('a', 'hash', load); globalTiny.snapshot('a', 'hash', load); expect(load).toHaveBeenCalledTimes(4);
  const cache = createResidentWeightSnapshotCache({ nowMs: () => 1, maxBytes: 2000, maxNamespaceBytes: 2000 });
  cache.snapshot('a', 'hash', load); cache.snapshot('b', 'hash', load); cache.snapshot('c', 'hash', load);
  cache.snapshot('a', 'hash', load); expect(load).toHaveBeenCalledTimes(8);
  const build = jest.fn(() => ({ text: 'x'.repeat(1000) }));
  cache.projection('a', 'hash', 'r', build); cache.projection('a', 'hash', 'r', build);
  expect(build).toHaveBeenCalledTimes(2);
  const projectionLimit = createResidentWeightSnapshotCache({ nowMs: () => 1, maxBytes: 1000, maxNamespaceBytes: 10000 });
  projectionLimit.snapshot('a', 'hash', () => null);
  projectionLimit.projection('a', 'hash', 'r', build);
  projectionLimit.projection('a', 'hash', 'r', build); expect(build).toHaveBeenCalledTimes(4);
  // Each component fits individually; retaining both exceeds the global cap.
  projectionLimit.projection('a', 'hash', 'small', () => ({ text: 'xx' }));
  const reload = jest.fn(() => null);
  projectionLimit.snapshot('a', 'hash', reload); expect(reload).toHaveBeenCalledTimes(1);
});

const roots = [];
afterEach(() => { jest.restoreAllMocks(); for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }); });
function storage() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'weight-bounded-storage-')); roots.push(root);
  const p = { notesDir: root };
  const writePreference = jest.fn((file, value) => fs.writeFileSync(file, value));
  const store = createResidentWeightStorage({ fs, path, writePreference });
  return { root, p, store, writePreference, file: path.join(root, 'care/resident-weights.jsonl') };
}
test('bounded chunks detect growth and shrink while closing their descriptor', () => {
  const s = storage(); fs.mkdirSync(path.dirname(s.file)); fs.writeFileSync(s.file, 'abc');
  const read = fs.readSync;
  let changed = false;
  jest.spyOn(fs, 'readSync').mockImplementation((...args) => {
    if (!changed) { changed = true; fs.appendFileSync(s.file, 'growth'); }
    return read(...args);
  });
  expect(() => s.store.read(s.p, 'resident-weights.jsonl')).toThrow('WEIGHT_LEDGER_CHANGED');
  jest.restoreAllMocks(); changed = false;
  jest.spyOn(fs, 'readSync').mockImplementation((...args) => {
    if (!changed) { changed = true; fs.truncateSync(s.file, 0); }
    return read(...args);
  });
  expect(() => s.store.read(s.p, 'resident-weights.jsonl')).toThrow('WEIGHT_LEDGER_CHANGED');
});
test.each([
  { isFile: () => false, nlink: 1, size: 0 }, { isFile: () => true, nlink: 2, size: 0 },
  { isFile: () => true, nlink: 1, size: -1 }, { isFile: () => true, nlink: 1, size: NaN }
])('unsafe opened descriptor is rejected before allocation %#', stat => {
  const s = storage(); fs.mkdirSync(path.dirname(s.file)); fs.writeFileSync(s.file, '');
  const realFstat = fs.fstatSync;
  jest.spyOn(fs, 'fstatSync').mockImplementation(fd => {
    const realStat = realFstat(fd);
    if (realStat.isDirectory()) return realStat;
    return stat;
  });
  expect(() => s.store.read(s.p, 'resident-weights.jsonl')).toThrow('WEIGHT_PATH_UNSAFE');
});
test('read limits: exact 50 MiB allowed, larger ledger and oversized preference unavailable', () => {
  const s = storage(); fs.mkdirSync(path.dirname(s.file));
  const fd = fs.openSync(s.file, 'w'); fs.ftruncateSync(fd, 50 * 1024 * 1024); fs.closeSync(fd);
  expect(s.store.read(s.p, 'resident-weights.jsonl')).toHaveLength(50 * 1024 * 1024);
  fs.appendFileSync(s.file, 'x');
  expect(() => s.store.read(s.p, 'resident-weights.jsonl')).toThrow('WEIGHT_READ_LIMIT');
  fs.writeFileSync(path.join(s.root, 'care/resident-weight-preferences.json'), Buffer.alloc(1024 * 1024 + 1));
  expect(() => s.store.read(s.p, 'resident-weight-preferences.json')).toThrow('WEIGHT_READ_LIMIT');
});
test('post-read stat detects size change even after the EOF probe', () => {
  const s = storage(); fs.mkdirSync(path.dirname(s.file)); fs.writeFileSync(s.file, 'abc');
  const realFstat = fs.fstatSync;
  const realRead = fs.readSync;
  let leafStatCalls = 0;
  let eofProbeOccurred = false;

  jest.spyOn(fs, 'readSync').mockImplementation((fd, buffer, offset, length, position) => {
    const bytesRead = realRead(fd, buffer, offset, length, position);
    if (position === 3 && length === 1 && bytesRead === 0) {
      eofProbeOccurred = true;
    }
    return bytesRead;
  });

  jest.spyOn(fs, 'fstatSync').mockImplementation(fd => {
    const value = realFstat(fd);
    if (value.isFile()) {
      leafStatCalls++;
      if (leafStatCalls === 2) {
        expect(eofProbeOccurred).toBe(true);
        value.size++;
      }
    }
    return value;
  });

  expect(() => s.store.read(s.p, 'resident-weights.jsonl')).toThrow('WEIGHT_LEDGER_CHANGED');
  expect(leafStatCalls).toBe(2);
  expect(eofProbeOccurred).toBe(true);
});
test.each([true, false])('exact UTF-8 append capacity includes separator and newline: terminated=%s', terminated => {
  const s = storage(), event = { note: '🦎é' }, max = 45 * 1024 * 1024;
  const addition = Buffer.from(`${terminated ? '' : '\n'}${JSON.stringify(event)}\n`);
  const bytes = Buffer.alloc(max - addition.length, 32); if (terminated) bytes[bytes.length - 1] = 10;
  fs.mkdirSync(path.dirname(s.file)); fs.writeFileSync(s.file, bytes);
  s.store.append(s.p, bytes, event);
  expect(fs.statSync(s.file).size).toBe(max);
  expect(fs.readFileSync(s.file).subarray(-addition.length)).toEqual(addition);
  const current = fs.readFileSync(s.file);
  expect(() => s.store.append(s.p, current, event)).toThrow('WEIGHT_LEDGER_CAPACITY');
  expect(fs.readFileSync(s.file).equals(current)).toBe(true);
  const absent = storage();
  expect(() => absent.store.append(absent.p, current, event)).toThrow('WEIGHT_LEDGER_CAPACITY');
  expect(fs.existsSync(path.join(absent.root, 'care'))).toBe(false);
});
test('preference capacity is bounded independently, and oversized lines never become skipped evidence', () => {
  const s = storage();
  expect(() => s.store.preference(s.p, { note: 'x'.repeat(1024 * 1024) })).toThrow('WEIGHT_PREFERENCE_CAPACITY');
  expect(fs.existsSync(path.join(s.root, 'care'))).toBe(false);
  s.store.preference(s.p, { residents: {} }); expect(s.writePreference).toHaveBeenCalledTimes(1);
  expect(() => readWeightEvents(Buffer.alloc(64 * 1024 + 1, 32))).toThrow('WEIGHT_LINE_LIMIT');
  expect(readWeightEvents(Buffer.alloc(64 * 1024, 32))).toEqual({ events: [], skippedLines: 0 });
  expect(() => readWeightEvents(Buffer.alloc(50 * 1024 * 1024 + 1))).toThrow('WEIGHT_READ_LIMIT');
});
