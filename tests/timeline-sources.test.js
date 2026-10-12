'use strict';

const path = require('path');
const { createHash } = require('crypto');
const { createTimelineSources } = require('../lib/timeline-sources');
const { projectDateView } = require('../lib/resident-note-ledger');

const scope = { key: 'synthetic:owner', generation: 7, terrariumId: 'arbitrary-fern',
  tPaths: { photosDir: '/synthetic/arbitrary-fern/photos', observationsDir: '/synthetic/arbitrary-fern/observations',
    terrarium: { id: 'arbitrary-fern' }, demo: false } };
const logName = '2024-02-29-observations.jsonl';
const note = (text, timestamp = '2026-09-01T02:03:04Z') => ({ type: 'caretaker_note', note: text, timestamp });
const encode = rows => Buffer.from(rows.map(row => JSON.stringify(row)).join('\n'));
const failure = code => Object.assign(new Error(code), { code });
async function collect(iterable) { const result = []; for await (const item of iterable) result.push(item); return result; }

function fixture({ logs = {}, photos = {}, frames = [], demoFrames = [], limits, now, chunks = 13, resolveResidents } = {}) {
  const entries = new Map();
  let ino = 0;
  function insert(root, name, value) {
    const options = Buffer.isBuffer(value) ? { bytes: value } : value;
    const bytes = options.bytes || Buffer.from('image');
    entries.set(path.join(root, name), { bytes, stat: { dev: 1, ino: ++ino, size: bytes.length,
      mtimeMs: Date.parse('2026-09-01T00:00:00Z'), ctimeMs: 8, birthtimeMs: Date.parse('2026-09-07T00:00:00Z'),
      isSymbolicLink: () => !!options.symlink, isFile: () => !options.directory, ...options.stat } });
  }
  for (const [name, value] of Object.entries(logs)) insert(scope.tPaths.observationsDir, name, value);
  for (const [name, value] of Object.entries(photos)) insert(scope.tPaths.photosDir, name, value);
  const fs = { promises: {
    lstat: jest.fn(async full => entries.get(full)?.stat || { isSymbolicLink: () => false }),
    opendir: jest.fn(async root => (async function* () {
      for (const full of entries.keys()) if (path.dirname(full) === root) yield { name: path.basename(full) };
    })()),
  } };
  const handles = [];
  const openOriginal = { open: jest.fn(async ({ root, relativePath, expectedIdentity }) => {
    const entry = entries.get(path.join(root, relativePath));
    if (!entry) throw failure('ENOENT');
    const identity = Object.fromEntries(['dev', 'ino', 'size', 'mtimeMs', 'ctimeMs'].map(key => [key, entry.stat[key]]));
    if (Object.keys(identity).some(key => identity[key] !== expectedIdentity[key])) throw failure('MEDIA_CHANGED');
    const bytes = Buffer.from(entry.bytes);
    const handle = { fd: handles.length + 1, size: bytes.length, identity, close: jest.fn(),
      stream: (async function* () {
        for (let offset = 0; offset < bytes.length; offset += chunks) yield bytes.subarray(offset, offset + chunks);
      })() };
    handles.push(handle);
    return handle;
  }) };
  const readCameraFrames = jest.fn(async function* () { yield* frames; });
  const readDemoFrames = jest.fn(async function* () { yield* demoFrames; });
  const makeMedia = jest.fn(async (_scope, ref) => ({ id: `opaque-${ref.kind}`, original_url: '/original/opaque', thumbnail_url: '/thumbnail/opaque' }));
  const deps = { fs, path, openOriginal, readCameraFrames, readDemoFrames, makeMedia, timezone: 'America/New_York', limits, now, resolveResidents };
  return { sources: createTimelineSources(deps), deps, entries, handles, openOriginal, fs, readCameraFrames, readDemoFrames, makeMedia };
}

function cameraFrame(filename = 'fern_20241103013000.jpg', extra = {}) {
  return { filename, relativePath: `2024/11/03/${filename}`, identity: { ino: 3, size: 4 }, mtimeMs: 0, ...extra };
}

test.each([
  ['malformed JSON', Buffer.from('{"type":"caretaker_note","note":')],
  ['invalid UTF-8', Buffer.concat([Buffer.from('{"type":"caretaker_note","note":"'),
    Buffer.from([0xff]), Buffer.from('"}')])],
])('unterminated final line with %s is ignored without losing the latest valid revision', async (_label, suffix) => {
  const bytes = Buffer.concat([encode([note('last valid revision')]), Buffer.from('\n'), suffix]);
  const hash = value => createHash('sha256').update(value).digest('hex');
  const before = hash(bytes);
  const f = fixture({ logs: { [logName]: bytes }, chunks: 7 });

  const rows = await collect(f.sources.note(scope));

  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ note: 'last valid revision', revision: { number: 1, current: true } });
  expect(f.openOriginal.open).toHaveBeenCalledTimes(2);
  expect(f.openOriginal.open.mock.calls[1][0]).toMatchObject({
    root: scope.tPaths.observationsDir, relativePath: logName, expectedIdentity: f.handles[0].identity,
  });
  expect(f.handles.every(handle => handle.close.mock.calls.length === 1)).toBe(true);
  expect(hash(f.entries.get(path.join(scope.tPaths.observationsDir, logName)).bytes)).toBe(before);
});

test('camera local clock is not a UTC instant, DST offsets remain unresolved and mtime is separate', async () => {
  const frame = cameraFrame();
  const f = fixture({ frames: [frame] });
  const [event] = await collect(f.sources.camera(scope));
  expect(event).toMatchObject({ type: 'camera', date: '2024-11-03', sortTime: 5400,
    time: { at: null, basis: 'filename', precision: 'local_clock', localTime: '01:30:00', timezone: 'America/New_York', offset: null, ambiguity: 'unresolved' },
    storage_time: { at: '1970-01-01T00:00:00.000Z', basis: 'filesystem_mtime' } });
  expect(f.readCameraFrames).toHaveBeenCalledWith(scope);
  expect(f.makeMedia).toHaveBeenCalledWith(scope, { kind: 'camera', relativePath: frame.relativePath, identity: frame.identity });
  expect(JSON.stringify(event)).not.toContain('/synthetic');
  expect(event).not.toHaveProperty('relativePath');
  expect(f.readDemoFrames).not.toHaveBeenCalled();
});

test('camera rejects invalid clocks and expected directory dates without invented events', async () => {
  const f = fixture({ frames: [cameraFrame('uploaded_x.jpg'), cameraFrame('fern_20240230013000.jpg'),
    cameraFrame('fern_20241102013000.jpg'), cameraFrame(undefined, { expectedDate: '2024-11-04' }),
    cameraFrame(undefined, { expectedDate: '2024-11-03', relativePath: 'fern_20241103013000.jpg' })] });
  expect(await collect(f.sources.camera(scope))).toHaveLength(1);
});

test('demo uses only its injected alternative and fails closed when unavailable', async () => {
  const demo = { ...scope, tPaths: { ...scope.tPaths, demo: true } };
  const f = fixture({ demoFrames: [cameraFrame('asset.jpg', { relativePath: 'asset.jpg', at: '2024-01-02T05:00:00Z', mtimeMs: undefined })] });
  const [event] = await collect(f.sources.camera(demo));
  expect(event).toMatchObject({ date: '2024-01-02', sortTime: 0, time: { basis: 'demo_asset' }, storage_time: { at: null } });
  expect(f.makeMedia.mock.calls[0][1].kind).toBe('demo_asset');
  expect(f.readDemoFrames).toHaveBeenCalledWith(demo);
  expect(f.readCameraFrames).not.toHaveBeenCalled();
  const absent = createTimelineSources({ ...f.deps, readDemoFrames: undefined });
  await expect(collect(absent.camera(demo))).rejects.toMatchObject({ code: 'TIMELINE_SOURCE_UNAVAILABLE' });
  expect(f.readCameraFrames).not.toHaveBeenCalled();
});

test('stable tied-time camera identities are scope and generation bound, independent of enumeration order', async () => {
  const frames = [cameraFrame(), cameraFrame('other_20241103013000.jpg')];
  const first = await collect(fixture({ frames }).sources.camera(scope));
  const reversed = await collect(fixture({ frames: [...frames].reverse() }).sources.camera(scope));
  expect(first.map(row => row.id)).toEqual(reversed.map(row => row.id).reverse());
  expect(new Set(first.map(row => row.id)).size).toBe(2);
  const other = await collect(fixture({ frames }).sources.camera({ ...scope, generation: 8 }));
  expect(other[0].id).not.toBe(first[0].id);
});

test('upload precedence is historical image time, observation datetime, filename; only storage mtime stays undated', async () => {
  const image = 'uploaded_2020-01-01T01-02-03-000Z-2.jpg';
  const observation = 'uploaded_observation.jpg';
  const filename = 'uploaded_2021-01-01T01-02-03-000Z.jpg';
  const unknown = 'uploaded_unknown.jpg';
  const f = fixture({ photos: Object.fromEntries([image, observation, filename, unknown].map(name => [name, Buffer.from('original')])),
    logs: { [logName]: encode([
      { image, image_time: '2024-01-02T10:00:00Z', observation: { datetime: '2023-01-01T00:00:00Z' } },
      { image, image_time: 'invalid', observation: { datetime: '2025-01-01T00:00:00Z' } },
      { image: `/former/root/arbitrary-fern/photos/${observation}`, image_time: 'invalid', observation: { datetime: '2024-01-03T10:00:00+01:00' } },
      { image: `/former/root/another/photos/${unknown}`, image_time: '2024-01-01T00:00:00Z' },
      { image: unknown, image_time: '2024-01-01T00:00:00' },
      { image: 'uploaded_not_present.jpg', image_time: '2024-01-01T00:00:00Z' },
    ]) } });
  const rows = await collect(f.sources.upload(scope));
  expect(rows.map(row => row.time.basis)).toEqual(['historical_image_time', 'historical_observation_datetime', 'filename', 'unknown']);
  expect(rows[0]).toMatchObject({ date: '2024-01-02', sortTime: 18000, time: { at: '2024-01-02T10:00:00.000Z' } });
  expect(rows[1].time.at).toBe('2024-01-03T09:00:00.000Z');
  expect(rows[3]).toMatchObject({ date: null, sortTime: null, time: { at: null }, uploaded_at: null,
    storage_time: { at: '2026-09-01T00:00:00.000Z', basis: 'filesystem_mtime' } });
  expect(rows.every(row => row.uploaded_at === null)).toBe(true);
  expect(f.openOriginal.open).toHaveBeenCalledTimes(2); // one stream, then identity verification
  expect(f.handles.every(handle => handle.close.mock.calls.length === 1)).toBe(true);
  expect(JSON.stringify(rows)).not.toContain('/former');
});

test('historical capture selection is deterministic across log order, keeps latest same-rank row and permits stronger older provenance', async () => {
  const image = 'uploaded_legacy.jpg';
  const old = '2024-01-01-observations.jsonl';
  const newer = '2024-01-02-observations.jsonl';
  const value = (at, imageTime = true) => ({ image, ...(imageTime ? { image_time: at } : { observation: { datetime: at } }) });
  const logs = { [newer]: encode([value('2022-01-01T00:00:00Z', false), value('2023-01-01T00:00:00Z'), value('2023-02-01T00:00:00Z')]),
    [old]: encode([value('2024-01-01T00:00:00Z')]) };
  const a = await collect(fixture({ logs, photos: { [image]: Buffer.from('x') } }).sources.upload(scope));
  const b = await collect(fixture({ logs: Object.fromEntries(Object.entries(logs).reverse()), photos: { [image]: Buffer.from('x') } }).sources.upload(scope));
  expect(a[0].time).toEqual(b[0].time);
  expect(a[0].time.at).toBe('2023-02-01T00:00:00.000Z');
});

test('notes retain all valid revisions including empty latest; selected date is log date, clock is recorded time', async () => {
  const f = fixture({ logs: { [logName]: encode([note('first'), { type: 'caretaker_note', note: 7 },
    { type: 'observation', note: 'unrelated' }, note('second'), note('')]),
  '2024-03-01-observations.jsonl': encode([note('unknown recorded clock', 'bad')]),
  '2024-03-02-observations.jsonl': encode([{ unrelated: true }]) } });
  const rows = await collect(f.sources.note(scope));
  expect(rows.map(row => row.note)).toEqual(['first', 'second', '', 'unknown recorded clock']);
  expect(rows.slice(0, 3).map(row => row.revision)).toEqual([
    { number: 1, current: false }, { number: 2, current: false }, { number: 3, current: true }]);
  expect(rows[0]).toMatchObject({ date: '2024-02-29', sortTime: 79384,
    time: { at: '2026-09-01T02:03:04.000Z', basis: 'recorded_timestamp' } });
  expect(rows[3]).toMatchObject({ date: '2024-03-01', sortTime: null, time: { at: null }, revision: { current: true } });
});

test('malformed, blank, CRLF, invalid UTF8 and unrelated original bytes stay byte-identical; line identities distinguish repeats', async () => {
  const valid = Buffer.from(JSON.stringify(note('é漢')));
  const invalid = Buffer.concat([Buffer.from('{"type":"caretaker_note","note":"'), Buffer.from([0xff]), Buffer.from('"}\n')]);
  const bytes = Buffer.concat([Buffer.from('\n \r\n{bad\nnull\n[]\n7\n'), invalid, valid, Buffer.from('\r\n'), valid]);
  const hash = data => createHash('sha256').update(data).digest('hex');
  const before = hash(bytes);
  const f = fixture({ logs: { [logName]: bytes }, chunks: 1 });
  const rows = await collect(f.sources.note(scope));
  expect(rows.map(row => row.note)).toEqual(['é漢', 'é漢']);
  expect(rows[0].id).not.toBe(rows[1].id);
  expect((await collect(f.sources.note(scope))).map(row => row.id)).toEqual(rows.map(row => row.id));
  expect(hash(f.entries.get(path.join(scope.tPaths.observationsDir, logName)).bytes)).toBe(before);
});

test.each(['camera', 'upload', 'note'])('%s refuses absent/unknown explicit scope without touching any data', async type => {
  const f = fixture();
  for (const invalid of [undefined, {}, { ...scope, key: '' }, { ...scope, generation: null },
    { ...scope, terrariumId: '../unknown' }, { ...scope, terrariumId: 'unknown' },
    { ...scope, tPaths: undefined }, { ...scope, tPaths: { ...scope.tPaths, photosDir: 'relative' } }]) {
    await expect(collect(f.sources[type](invalid))).rejects.toMatchObject({ code: 'TIMELINE_SOURCE_INVALID_SCOPE' });
  }
  expect(f.fs.promises.opendir).not.toHaveBeenCalled();
  expect(f.readCameraFrames).not.toHaveBeenCalled();
});

test.each(['../bad.jpg', '/bad.jpg', 'bad\\file.jpg', 'a//b.jpg', './bad.jpg', 'bad\0.jpg', null])('camera traversal is rejected: %p', async relativePath => {
  const f = fixture({ frames: [cameraFrame(undefined, { relativePath })] });
  await expect(collect(f.sources.camera(scope))).rejects.toMatchObject({ code: 'TIMELINE_SOURCE_INVALID_PATH' });
  expect(f.makeMedia).not.toHaveBeenCalled();
});

test('camera basename disagreement is rejected', async () => {
  const f = fixture({ frames: [cameraFrame(undefined, { filename: 'another.jpg' })] });
  await expect(collect(f.sources.camera(scope))).rejects.toMatchObject({ code: 'TIMELINE_SOURCE_INVALID_PATH' });
});

test('only regular scoped images and valid date logs are inspected, symlink sources never opened', async () => {
  const f = fixture({ photos: { 'uploaded_link.jpg': { symlink: true }, 'folder.jpg': { directory: true },
    '.hidden.jpg': Buffer.from('x'), 'other.txt': Buffer.from('x'), 'restored.jpg': Buffer.from('x') },
  logs: { [logName]: { symlink: true }, '2024-03-01-observations.jsonl': { directory: true },
    '2024-02-30-observations.jsonl': encode([note('impossible date')]), 'notes.txt': encode([note('not a log')]) } });
  expect(await collect(f.sources.upload(scope))).toHaveLength(1);
  expect(await collect(f.sources.note(scope))).toEqual([]);
  expect(f.openOriginal.open).not.toHaveBeenCalled();
});

test.each(['camera', 'upload', 'note'])('%s limits invalid options are rejected', type => {
  expect(type).toBeTruthy();
  for (const limits of [{ maxRecords: 100001 }, { maxLineBytes: 0 }, { batchSize: 1.5 }, { nope: 1 }]) {
    expect(() => fixture({ limits })).toThrow(expect.objectContaining({ code: 'TIMELINE_SOURCE_INVALID_LIMITS' }));
  }
});

test.each([
  ['maxRecords', { maxRecords: 1 }, { logs: { [logName]: encode([note('one'), note('two')]) } }, 'note'],
  ['maxLineBytes', { maxLineBytes: 2 }, { logs: { [logName]: encode([note('large')]) } }, 'note'],
  ['maxLogBytes', { maxLogBytes: 1 }, { logs: { [logName]: encode([note('large')]) } }, 'note'],
  ['maxEntries', { maxEntries: 1 }, { photos: { 'a.txt': Buffer.from('a'), 'b.txt': Buffer.from('b') } }, 'upload'],
  ['maxMapEntries', { maxMapEntries: 1 }, { photos: { 'a.jpg': Buffer.from('a'), 'b.jpg': Buffer.from('b') } }, 'upload'],
  ['maxMapBytes', { maxMapBytes: 1 }, { photos: { 'a.jpg': Buffer.from('a') } }, 'upload'],
  ['camera records', { maxRecords: 1 }, { frames: [cameraFrame(), cameraFrame()] }, 'camera'],
])('budget %s fails explicitly, never silently completes', async (_name, limits, data, type) => {
  const f = fixture({ ...data, limits });
  await expect(collect(f.sources[type](scope))).rejects.toMatchObject({ code: 'TIMELINE_SOURCE_LIMIT' });
  expect(f.handles.every(handle => handle.close.mock.calls.length === 1)).toBe(true);
});

test('capture map bytes count metadata as well as known-owned filenames', async () => {
  const image = 'uploaded_legacy.jpg';
  const f = fixture({ photos: { [image]: Buffer.from('x') }, logs: { [logName]: encode([{ image, image_time: '2024-01-01T00:00:00Z' }]) },
    limits: { maxMapBytes: 800 } });
  await expect(collect(f.sources.upload(scope))).rejects.toMatchObject({ code: 'TIMELINE_SOURCE_LIMIT' });
});

test('scan deadline fails explicitly and batch iteration yields to event loop', async () => {
  let tick = 0;
  const slow = fixture({ frames: [cameraFrame()], limits: { maxScanMs: 1 }, now: () => tick++ * 2 });
  await expect(collect(slow.sources.camera(scope))).rejects.toMatchObject({ code: 'TIMELINE_SOURCE_LIMIT' });
  const f = fixture({ frames: [cameraFrame()], limits: { batchSize: 1 } });
  let turn = false;
  setImmediate(() => { turn = true; });
  await collect(f.sources.camera(scope));
  expect(turn).toBe(true);
});

test.each(['ctimeMs', 'mtimeMs', 'size', 'ino'])('log %s change during stream rejects snapshot even without a pathname rename', async field => {
  const f = fixture({ logs: { [logName]: encode([note('one'), note('two')]) } });
  const original = f.openOriginal.open.getMockImplementation();
  f.openOriginal.open.mockImplementation(async args => {
    const handle = await original(args);
    const stream = handle.stream;
    handle.stream = (async function* () {
      yield* stream;
      f.entries.get(path.join(scope.tPaths.observationsDir, logName)).stat[field] += 1;
    })();
    return handle;
  });
  await expect(collect(f.sources.note(scope))).rejects.toMatchObject({ code: 'TIMELINE_SOURCE_CHANGED' });
  expect(f.handles[0].close).toHaveBeenCalled();
});

test.each(['ENOENT', 'MEDIA_SHORT_READ', 'EIO'])('stream failure %s is typed without rewriting originals', async code => {
  const f = fixture({ logs: { [logName]: encode([note('one')]) } });
  const original = f.openOriginal.open.getMockImplementation();
  f.openOriginal.open.mockImplementation(async args => {
    const handle = await original(args);
    handle.stream = (async function* () { throw failure(code); })();
    return handle;
  });
  await expect(collect(f.sources.note(scope))).rejects.toMatchObject({ code: code === 'EIO' ? code : 'TIMELINE_SOURCE_CHANGED' });
  expect(f.handles[0].close).toHaveBeenCalled();
});

test.each([-1, 1])('stream byte count mismatch %p fails changed', async delta => {
  const f = fixture({ logs: { [logName]: encode([note('one')]) } });
  const original = f.openOriginal.open.getMockImplementation();
  f.openOriginal.open.mockImplementation(async args => {
    const handle = await original(args);
    handle.size += delta;
    return handle;
  });
  await expect(collect(f.sources.note(scope))).rejects.toMatchObject({ code: 'TIMELINE_SOURCE_CHANGED' });
});

test('empty log verifies identity and completes; empty photos avoid unrelated history scan', async () => {
  const f = fixture({ logs: { [logName]: Buffer.alloc(0) } });
  expect(await collect(f.sources.note(scope))).toEqual([]);
  expect(f.openOriginal.open).toHaveBeenCalledTimes(2);
  f.openOriginal.open.mockClear();
  expect(await collect(f.sources.upload(scope))).toEqual([]);
  expect(f.openOriginal.open).not.toHaveBeenCalled();
});

test.each(['ENOENT', 'EACCES', 'ENOTDIR'])('directory error %s distinguishes absence from unavailable', async code => {
  const f = fixture();
  f.fs.promises.opendir.mockRejectedValue(failure(code));
  if (code === 'ENOENT') expect(await collect(f.sources.note(scope))).toEqual([]);
  else await expect(collect(f.sources.note(scope))).rejects.toMatchObject({ code });
});

test('symlinked root or ancestor is rejected before directory enumeration', async () => {
  const f = fixture();
  f.fs.promises.lstat.mockResolvedValue({ isSymbolicLink: () => true });
  await expect(collect(f.sources.note(scope))).rejects.toMatchObject({ code: 'TIMELINE_SOURCE_INVALID_PATH' });
  expect(f.fs.promises.opendir).not.toHaveBeenCalled();
});

test.each(['../escape', '.', '..', 'a\\b', 'a\0b', null])('malicious directory entry %p is rejected', async name => {
  const f = fixture();
  f.fs.promises.opendir.mockResolvedValue((async function* () { yield { name }; })());
  await expect(collect(f.sources.upload(scope))).rejects.toMatchObject({ code: 'TIMELINE_SOURCE_INVALID_PATH' });
});

test('cancelling note enumeration closes the source descriptor', async () => {
  const f = fixture({ logs: { [logName]: encode([note('one'), note('two'), note('three')]) } });
  const iterator = f.sources.note(scope);
  expect((await iterator.next()).value.note).toBe('one');
  await iterator.return();
  expect(f.handles[0].close).toHaveBeenCalled();
});

test.each(['camera', 'upload', 'note'])('%s accepts the index options bag and honors cancellation before I/O', async type => {
  const f = fixture();
  const controller = new AbortController();
  controller.abort();
  await expect(collect(f.sources[type](scope, { query: { start: '2026-09-01' }, signal: controller.signal,
    maxItemBytes: 1024 }))).rejects.toMatchObject({ code: 'TIMELINE_SOURCE_CANCELLED' });
  expect(f.fs.promises.opendir).not.toHaveBeenCalled();
  expect(f.readCameraFrames).not.toHaveBeenCalled();
});

test('malformed and out-of-window lines still consume raw scan budgets', async () => {
  const f = fixture({ logs: { [logName]: Buffer.from('\n{bad\n\n') }, limits: { maxRecords: 2 } });
  await expect(collect(f.sources.note(scope, { query: { start: '2026-09-01', end: '2026-09-01' } })))
    .rejects.toMatchObject({ code: 'TIMELINE_SOURCE_LIMIT' });
});

test('an original changed between lstat and first open is a typed changed source', async () => {
  const f = fixture({ logs: { [logName]: encode([note('one')]) } });
  f.openOriginal.open.mockRejectedValue(failure('MEDIA_CHANGED'));
  await expect(collect(f.sources.note(scope))).rejects.toMatchObject({ code: 'TIMELINE_SOURCE_CHANGED' });
});

test.each([undefined, '', 'not/a-timezone', 7])('installation timezone must be explicit and valid: %p', timezone => {
  const f = fixture();
  expect(() => createTimelineSources({ ...f.deps, timezone }))
    .toThrow(expect.objectContaining({ code: 'TIMELINE_SOURCE_INVALID_TIMEZONE' }));
});

test('default original opener can be constructed with an injected filesystem without touching any originals', async () => {
  const f = fixture();
  const sources = createTimelineSources({ ...f.deps, openOriginal: undefined, fs: { ...f.fs,
    constants: { O_RDONLY: 0, O_NOFOLLOW: 1, O_DIRECTORY: 2, O_NONBLOCK: 4 } } });
  expect(await collect(sources.note(scope))).toEqual([]);
});

test('demo absent capture time and invalid filesystem mtime remain unknown without real fallbacks', async () => {
  const f = fixture({ demoFrames: [cameraFrame('asset.jpg', { relativePath: 'asset.jpg', mtimeMs: Infinity })] });
  const [event] = await collect(f.sources.camera({ ...scope, tPaths: { ...scope.tPaths, demo: true } }));
  expect(event).toMatchObject({ date: null, sortTime: null, time: { at: null }, storage_time: { at: null } });
  expect(f.readCameraFrames).not.toHaveBeenCalled();
});

test('higher-ranked image provenance supersedes an earlier observation timestamp in another file', async () => {
  const image = 'uploaded_legacy.jpg';
  const f = fixture({ photos: { [image]: Buffer.from('x') }, logs: {
    '2024-03-01-observations.jsonl': encode([{ image, observation: { datetime: '2024-01-01T00:00:00Z' } }]),
    [logName]: encode([{ image, image_time: '2023-01-01T00:00:00Z' }]),
  } });
  expect((await collect(f.sources.upload(scope)))[0].time).toMatchObject({ at: '2023-01-01T00:00:00.000Z', basis: 'historical_image_time' });
});

describe('resident notes in timeline note source', () => {
  const uuid = n => `123e4567-e89b-42d3-a456-${String(n).padStart(12, '0')}`;
  const resNote = (noteId, revId, revises, resId, date, text, source = null, extra = {}) => ({
    type: 'resident_note', version: 1, note_id: noteId, revision_id: revId, revises,
    terrarium_id: 'arbitrary-fern', resident_id: resId, date, note: text, source,
    context_epoch: 'epoch-1', entered_at: `${date}T12:00:00.000Z`,
    actor: { kind: 'keeper', label: 'Keeper' }, request_hash: 'a'.repeat(64), ...extra
  });

  test('mixed day files: general notes and resident notes yield exact items and order', async () => {
    const residents = [
      { id: 'res-active', name: 'Active Resident', active: true },
      { id: 'res-archived', name: 'Archived Resident', active: false }
    ];
    const resolveResidents = () => id => {
      const r = residents.find(res => res.id === id);
      if (r) return { id: r.id, name: r.name, archived: r.active === false };
      return { id, name: null, archived: false };
    };

    const linkedSource = {
      type: 'caretaker_note',
      date: '2024-03-01',
      timestamp: '2024-03-01T09:00:00.000Z',
      line_sha256: 'b'.repeat(64)
    };

    const longLinkedNote = 'x'.repeat(5000);

    const f = fixture({
      logs: {
        '2024-02-29-observations.jsonl': encode([
          note('General note on leap day', '2024-02-29T10:00:00Z'),
          resNote(uuid(1), uuid(1), null, 'res-active', '2024-02-29', 'Initial active note', null, { entered_at: '2024-02-29T14:00:00.000Z' }),
          resNote(uuid(1), uuid(2), uuid(1), 'res-active', '2024-02-29', 'Edited active note', null, { entered_at: '2024-02-29T14:30:00.000Z' }),
          resNote(uuid(3), uuid(3), null, 'res-archived', '2024-02-29', 'Archived note', null, { entered_at: '2024-02-29T12:00:00.000Z' }),
          resNote(uuid(4), uuid(4), null, 'res-unknown', '2024-02-29', 'Unknown resident note', null, { entered_at: '2024-02-29T10:00:00.000Z' })
        ]),
        '2024-03-01-observations.jsonl': encode([
          resNote(uuid(5), uuid(5), null, 'res-active', '2024-03-01', longLinkedNote, linkedSource, { entered_at: '2024-03-01T15:00:00.000Z' }),
          resNote(uuid(6), uuid(6), null, 'res-active', '2024-03-01', 'Corrupted note', null, { version: 99, entered_at: '2024-03-01T11:00:00.000Z' })
        ])
      },
      resolveResidents
    });

    const rows = await collect(f.sources.note(scope));
    expect(rows).toHaveLength(6);

    // 1. Caretaker note for 2024-02-29: byte-identical to before (no 'kind' property)
    expect(rows[0]).toMatchObject({
      type: 'note',
      date: '2024-02-29',
      note: 'General note on leap day',
      revision: { number: 1, current: true }
    });
    expect(rows[0].kind).toBeUndefined();

    // 2. Resident note 1 on 2024-02-29 (edited chain, active resident)
    expect(rows[1]).toMatchObject({
      type: 'note',
      kind: 'resident',
      date: '2024-02-29',
      note_id: uuid(1),
      resident: { id: 'res-active', name: 'Active Resident', archived: false },
      note: 'Edited active note',
      edited: true,
      unavailable: false,
      source: null
    });
    const { stableId } = require('../lib/timeline-source-common');
    expect(rows[1].id).toBe(stableId(scope, 'note', ['2024-02-29', uuid(1)], ['2024-02-29', uuid(1)]));

    // 3. Resident note 2 on 2024-02-29 (archived resident)
    expect(rows[2]).toMatchObject({
      type: 'note',
      kind: 'resident',
      date: '2024-02-29',
      note_id: uuid(3),
      resident: { id: 'res-archived', name: 'Archived Resident', archived: true },
      note: 'Archived note',
      edited: false,
      unavailable: false,
      source: null
    });

    // 4. Resident note 3 on 2024-02-29 (unknown resident ID)
    expect(rows[3]).toMatchObject({
      type: 'note',
      kind: 'resident',
      date: '2024-02-29',
      note_id: uuid(4),
      resident: { id: 'res-unknown', name: null, archived: false },
      note: 'Unknown resident note',
      edited: false,
      unavailable: false,
      source: null
    });

    // 5. Resident note 4 on 2024-03-01 (linked root with long text)
    expect(rows[4]).toMatchObject({
      type: 'note',
      kind: 'resident',
      date: '2024-03-01',
      note_id: uuid(5),
      resident: { id: 'res-active', name: 'Active Resident', archived: false },
      note: longLinkedNote,
      edited: false,
      unavailable: false,
      source: linkedSource
    });

    // 6. Resident note 5 on 2024-03-01 (quarantined chain: unavailable: true, note: null)
    expect(rows[5]).toMatchObject({
      type: 'note',
      kind: 'resident',
      date: '2024-03-01',
      note_id: uuid(6),
      resident: { id: 'res-active', name: 'Active Resident', archived: false },
      note: null,
      edited: false,
      unavailable: true,
      source: null
    });

    // All items pass serializeItem
    const { serializeItem } = require('../lib/timeline-index-contract');
    for (const item of rows) {
      const serialized = serializeItem(item, 'note', { start: '2024-02-01', end: '2024-03-05' }, 1024 * 1024);
      expect(serialized).not.toBeNull();
    }
  });

  test('authority load failure fails the note source with 503', async () => {
    const f = fixture({
      logs: { [logName]: encode([note('one'), resNote(uuid(1), uuid(1), null, 'res-1', '2024-02-29', 'resident note')]) },
      resolveResidents: () => { throw new Error('Authority corrupt'); }
    });
    await expect(collect(f.sources.note(scope)))
      .rejects.toMatchObject({ code: 'TIMELINE_SOURCE_UNAVAILABLE', status: 503 });
  });

  test('resident notes with identical entered_at on same date break ties by note_id', async () => {
    const f = fixture({
      logs: {
        '2024-02-29-observations.jsonl': encode([
          resNote(uuid(1), uuid(1), null, 'res-1', '2024-02-29', 'note 1', null, { entered_at: '2024-02-29T12:00:00.000Z' }),
          resNote(uuid(2), uuid(2), null, 'res-1', '2024-02-29', 'note 2', null, { entered_at: '2024-02-29T12:00:00.000Z' })
        ])
      }
    });
    const rows = await collect(f.sources.note(scope));
    expect(rows).toHaveLength(2);
    // uuid(2) > uuid(1) in localeCompare, so uuid(2) is first
    expect(rows[0].note_id).toBe(uuid(2));
    expect(rows[1].note_id).toBe(uuid(1));
  });

  test('resident note with up to 16000 bytes fits in serializeItem maxItemBytes', async () => {
    const { serializeItem } = require('../lib/timeline-index-contract');
    const longText = 'y'.repeat(16000);
    const f = fixture({
      logs: {
        '2024-03-01-observations.jsonl': encode([
          resNote(uuid(10), uuid(10), null, 'res-1', '2024-03-01', longText, {
            type: 'caretaker_note', date: '2024-03-01', timestamp: '2024-03-01T00:00:00Z', line_sha256: 'c'.repeat(64)
          })
        ])
      }
    });
    const rows = await collect(f.sources.note(scope));
    expect(rows).toHaveLength(1);
    expect(rows[0].note).toBe(longText);
    const serialized = serializeItem(rows[0], 'note', { start: '2024-03-01', end: '2024-03-01' }, 1024 * 1024);
    expect(serialized).not.toBeNull();
  });

  test('resident notes respect maxMapBytes and maxMapEntries limit', async () => {
    const fBytes = fixture({
      logs: {
        '2024-03-01-observations.jsonl': encode([
          resNote(uuid(11), uuid(11), null, 'res-1', '2024-03-01', 'a'.repeat(200))
        ])
      },
      limits: { maxMapBytes: 100 }
    });
    await expect(collect(fBytes.sources.note(scope))).rejects.toMatchObject({ code: 'TIMELINE_SOURCE_LIMIT' });

    const fEntries = fixture({
      logs: {
        '2024-03-01-observations.jsonl': encode([
          resNote(uuid(12), uuid(12), null, 'res-1', '2024-03-01', 'text'),
          resNote(uuid(13), uuid(13), null, 'res-1', '2024-03-01', 'text')
        ])
      },
      limits: { maxMapEntries: 1 }
    });
    await expect(collect(fEntries.sources.note(scope))).rejects.toMatchObject({ code: 'TIMELINE_SOURCE_LIMIT' });

    // Caretaker note maxMapBytes limit
    const fCaretakerBytes = fixture({
      logs: {
        '2024-03-01-observations.jsonl': encode([note('c'.repeat(200))])
      },
      limits: { maxMapBytes: 100 }
    });
    await expect(collect(fCaretakerBytes.sources.note(scope))).rejects.toMatchObject({ code: 'TIMELINE_SOURCE_LIMIT' });
  });

  test('handles resident note edge cases: omitted resolveResidents, non-string note, null resident_id, empty root entered_at', async () => {
    const f = fixture({
      logs: {
        '2024-03-01-observations.jsonl': encode([
          resNote(uuid(20), uuid(20), null, null, '2024-03-01', null, null, { entered_at: '' }),
          resNote(uuid(21), uuid(21), null, 'res-1', '2024-03-01', 'valid note')
        ])
      },
      resolveResidents: undefined
    });
    const rows = await collect(f.sources.note(scope));
    expect(rows).toHaveLength(2);
    const itemWithoutRes = rows.find(r => r.note_id === uuid(20));
    expect(itemWithoutRes).toBeDefined();
    expect(itemWithoutRes.resident.id).toBeNull();
    expect(itemWithoutRes.time.at).toBeNull();
    const itemWithRes = rows.find(r => r.note_id === uuid(21));
    expect(itemWithRes).toBeDefined();
    expect(itemWithRes.resident.id).toBe('res-1');
    expect(itemWithRes.resident.name).toBeNull();
    expect(itemWithRes.resident.archived).toBe(false);
  });

  test('resident notes without entered_at sort deterministically by note_id', async () => {
    const r1 = resNote(uuid(30), uuid(30), null, 'res-1', '2024-03-01', 'n1');
    delete r1.entered_at;
    const r2 = resNote(uuid(31), uuid(31), null, 'res-1', '2024-03-01', 'n2');
    delete r2.entered_at;
    const f = fixture({
      logs: {
        '2024-03-01-observations.jsonl': encode([r1, r2])
      }
    });
    const rows = await collect(f.sources.note(scope));
    expect(rows).toHaveLength(2);
    expect(rows[0].note_id).toBe(uuid(31));
    expect(rows[1].note_id).toBe(uuid(30));
  });

  test('quarantined chains whose date has no day file are still emitted, and unusable dates use first file date', async () => {
    // Root dated 2024-02-28 stored in 2024-02-29 file (no Feb 28 file)
    const rootMismatchDate = resNote(uuid(40), uuid(40), null, 'res-1', '2024-02-28', 'mismatched date');
    // Chain with unusable/impossible date stored in 2024-02-29 file
    const rootUnusableDate = resNote(uuid(41), uuid(41), null, 'res-1', '2026-02-30', 'unusable date');

    const f = fixture({
      logs: {
        '2024-02-29-observations.jsonl': encode([rootMismatchDate, rootUnusableDate])
      }
    });

    const rows = await collect(f.sources.note(scope));
    expect(rows).toHaveLength(2);

    const item40 = rows.find(r => r.note_id === uuid(40));
    expect(item40).toBeDefined();
    expect(item40.date).toBe('2024-02-28');
    expect(item40.unavailable).toBe(true);
    expect(item40.note).toBeNull();

    const item41 = rows.find(r => r.note_id === uuid(41));
    expect(item41).toBeDefined();
    // Unusable date falls back to firstFileDate (2024-02-29)
    expect(item41.date).toBe('2024-02-29');
    expect(item41.unavailable).toBe(true);
    expect(item41.note).toBeNull();
  });

  test('projection is independent of directory enumeration order and matches date view in both orders', async () => {
    const root = resNote(uuid(50), uuid(50), null, 'res-1', '2024-02-29', 'root note');
    const editCrossDate = resNote(uuid(50), uuid(51), uuid(50), 'res-1', '2024-03-01', 'cross-date edit');

    const fForward = fixture({
      logs: {
        '2024-02-29-observations.jsonl': encode([root]),
        '2024-03-01-observations.jsonl': encode([editCrossDate])
      }
    });

    const fReverse = fixture({
      logs: {
        '2024-03-01-observations.jsonl': encode([editCrossDate]),
        '2024-02-29-observations.jsonl': encode([root])
      }
    });

    const rowsForward = await collect(fForward.sources.note(scope));
    const rowsReverse = await collect(fReverse.sources.note(scope));

    expect(rowsForward).toHaveLength(1);
    expect(rowsReverse).toHaveLength(1);
    expect(rowsForward[0].id).toBe(rowsReverse[0].id);
    expect(rowsForward[0].date).toBe(rowsReverse[0].date);
    expect(rowsForward[0].unavailable).toBe(true);

    const allRows = [
      { ...root, _fileDate: '2024-02-29' },
      { ...editCrossDate, _fileDate: '2024-03-01' }
    ];
    const dateView = projectDateView(allRows, { terrariumId: 'arbitrary-fern', date: '2024-02-29' });
    expect(dateView.unavailable).toEqual([{
      note_id: uuid(50),
      date: '2024-02-29',
      resident_id: 'res-1'
    }]);
    expect(rowsForward[0].date).toBe(dateView.unavailable[0].date);
  });

  test('damaged chain with non-string entered_at yields unavailable item without failing note source', async () => {
    const badTimestampRow = resNote(uuid(60), uuid(60), null, 'res-1', '2024-02-29', 'damaged timestamp', null, {
      entered_at: 1234567890
    });
    const validRow = resNote(uuid(61), uuid(61), null, 'res-1', '2024-02-29', 'valid note text', null, {
      entered_at: '2024-02-29T14:00:00.000Z'
    });

    const f = fixture({
      logs: {
        '2024-02-29-observations.jsonl': encode([note('caretaker note'), badTimestampRow, validRow])
      }
    });

    const rows = await collect(f.sources.note(scope));
    expect(rows).toHaveLength(3);

    expect(rows[0].note).toBe('caretaker note');

    const validItem = rows.find(r => r.note_id === uuid(61));
    expect(validItem).toBeDefined();
    expect(validItem.note).toBe('valid note text');
    expect(validItem.unavailable).toBe(false);

    const badItem = rows.find(r => r.note_id === uuid(60));
    expect(badItem).toBeDefined();
    expect(badItem.unavailable).toBe(true);
    expect(badItem.note).toBeNull();
  });

  test('charges full retained row representation conservatively before pushing and enforces maxMapBytes', async () => {
    const largeMetaRow = resNote(uuid(70), uuid(70), null, 'res-1', '2024-02-29', 'short note', null, {
      extra_data: 'x'.repeat(5000)
    });

    const f = fixture({
      logs: {
        '2024-02-29-observations.jsonl': encode([largeMetaRow])
      },
      limits: { maxMapBytes: 1000 }
    });

    await expect(collect(f.sources.note(scope))).rejects.toMatchObject({ code: 'TIMELINE_SOURCE_LIMIT' });
  });

  test('resident records are not double-charged against maxRecords', async () => {
    const r1 = resNote(uuid(80), uuid(80), null, 'res-1', '2024-02-29', 'root 1');
    const r2 = resNote(uuid(81), uuid(81), null, 'res-1', '2024-02-29', 'root 2');

    const f = fixture({
      logs: {
        '2024-02-29-observations.jsonl': encode([r1, r2])
      },
      limits: { maxRecords: 2 }
    });

    const rows = await collect(f.sources.note(scope));
    expect(rows).toHaveLength(2);
  });
});
