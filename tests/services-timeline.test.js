'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const Database = require('better-sqlite3');
const { createTimelineIndex } = require('../lib/timeline-index');
const { createTimelineService } = require('../lib/services/timeline');

const scope = { key: 'opaque-installation', generation: 7, terrariumId: 'arbitrary-east', tPaths: { photosDir: '/private/photos' } };
const clock = Date.parse('2026-03-09T02:00:00Z');
const cursor = `YWJj.${'a'.repeat(43)}`;
const ready = () => ({ status: 200, body: { items: [], snapshot_at: new Date(clock).toISOString(), next_cursor: null,
  sources: { camera: { state: 'complete' }, upload: { state: 'excluded' }, note: { state: 'unavailable', code: '/private' } } } });
function setup(overrides = {}) {
  const index = { ensureSnapshot: jest.fn(ready), readPage: jest.fn(ready),
    invalidateScope: jest.fn(() => ({ status: 200, body: { state: 'invalidated' } })) };
  const deps = { index, now: () => clock, timezone: 'America/New_York', ...overrides };
  return { service: createTimelineService(deps), index, deps };
}

test('default installation-local today, scope identity and public source DTO', async () => {
  const { service, index } = setup();
  const result = await service.list(scope);
  expect(index.ensureSnapshot).toHaveBeenCalledWith(scope, { start: '2026-03-08', end: '2026-03-08', types: ['camera', 'upload', 'note'], undated: true, limit: 50 });
  expect(index.ensureSnapshot.mock.calls[0][0]).toBe(scope);
  expect(result).toEqual({ status: 200, body: { terrarium_id: 'arbitrary-east', timezone: 'America/New_York',
    window: { start_date: '2026-03-08', end_date: '2026-03-08' }, snapshot_at: new Date(clock).toISOString(), items: [], next_cursor: null,
    sources: { camera: { status: 'available' }, upload: { status: 'excluded' }, note: { status: 'unavailable', code: 'TIMELINE_SOURCE_UNAVAILABLE' } } } });
  expect(JSON.stringify(result)).not.toContain('/private');
});

test.each([
  [{ start: '0001-01-01' }, '0001-01-01', '0001-01-01'],
  [{ start: '0004-02-29' }, '0004-02-29', '0004-02-29'],
  [{ end: '2400-02-29' }, '2400-02-29', '2400-02-29'],
  [{ start: '1900-01-01', end: '1900-01-31' }, '1900-01-01', '1900-01-31'],
  [{ start: '2026-03-01', end: '2026-03-31' }, '2026-03-01', '2026-03-31'],
  [{ start: '2026-10-15', end: '2026-11-14' }, '2026-10-15', '2026-11-14'],
  [{ start: '9999-12-31' }, '9999-12-31', '9999-12-31']
])('valid calendar boundaries without historical cutoff: %p', async (query, start, end) => {
  const { service, index } = setup();
  expect((await service.list(scope, query)).status).toBe(200);
  expect(index.ensureSnapshot.mock.calls[0][1]).toMatchObject({ start, end });
});

test.each([null, [], 'invalid', { unknown: 'x' }, { terrarium: 'other' },
  { start: '0000-02-29' }, { end: '0000-01-01' },
  { start: '1900-02-29' }, { start: '2026-02-30' }, { start: '2026-2-01' }, { start: '' }, { start: [] },
  { start: '2026-03-01', end: '2026-04-01' }, { start: '2026-03-02', end: '2026-03-01' },
  { types: [] }, { types: 'alien' }, { types: 'camera,camera' }, { types: 'camera, upload' }, { types: ',' },
  { undated: true }, { undated: '1' }, { refresh: [] }, { limit: NaN }, { limit: [] }, { limit: '1.5' },
  { limit: '1e2' }, { limit: ' 2' }, { limit: '0' }, { limit: '101' }, { limit: '9'.repeat(400) },
  { refresh: 'true', cursor }])('rejects invalid query before index operations: %p', async query => {
  const { service, index } = setup();
  expect(await service.list(scope, query)).toEqual({ status: 400, body: { state: 'unavailable', code: 'TIMELINE_INVALID_QUERY' } });
  expect(index.ensureSnapshot).not.toHaveBeenCalled();
});

test.each(['', [], null, 'bad', 'a.b', 'a.'.repeat(3000)])('malformed cursor %p is 400, not index expiry', async bad => {
  const { service, index } = setup();
  expect((await service.list(scope, { cursor: bad })).body.code).toBe('TIMELINE_CURSOR_INVALID');
  expect(index.readPage).not.toHaveBeenCalled();
});

test('canonical filter order, empty types, boolean false, maximum limit and cursor forwarding', async () => {
  const { service, index } = setup();
  await service.list(scope, { types: 'note,camera,upload', undated: 'false', limit: '100', cursor, refresh: 'false' });
  expect(index.readPage).toHaveBeenCalledWith(scope, cursor, expect.objectContaining({ types: ['camera', 'upload', 'note'], undated: false, limit: 100 }));
  await service.list(scope, { types: '', undated: 'true' });
  expect(index.ensureSnapshot).toHaveBeenCalledWith(scope, expect.objectContaining({ types: [], undated: true }));
});

test('refresh is one-shot soft invalidation; ordinary preparing polls do not invalidate', async () => {
  const { service, index } = setup();
  index.ensureSnapshot.mockReturnValue({ status: 202, body: { state: 'preparing' } });
  const result = await service.list(scope, { refresh: 'true' });
  expect(index.invalidateScope).toHaveBeenCalledWith(scope, { hard: false });
  expect(index.invalidateScope.mock.invocationCallOrder[0]).toBeLessThan(index.ensureSnapshot.mock.invocationCallOrder[0]);
  expect(result).toEqual({ status: 202, retryAfter: 1, body: { code: 'TIMELINE_PREPARING', state: 'preparing',
    terrarium_id: scope.terrariumId, timezone: 'America/New_York', window: { start_date: '2026-03-08', end_date: '2026-03-08' } } });
  await service.list(scope);
  expect(index.invalidateScope).toHaveBeenCalledTimes(1);
});

test.each(['TIMELINE_INVALID_QUERY', 'TIMELINE_INVALID_SCOPE', 'TIMELINE_CURSOR_EXPIRED', 'TIMELINE_CAPACITY',
  'TIMELINE_CACHE_UNAVAILABLE', 'TIMELINE_CACHE_UNSAFE', 'TIMELINE_CLOSED'])('preserves typed index code %s without private fields', async code => {
  const { service, index } = setup();
  index.ensureSnapshot.mockReturnValue({ status: 503, body: { code, path: '/private', error: '/private' } });
  const result = await service.list(scope);
  expect(result.body).toEqual({ state: 'unavailable', code });
  expect(result.status).toBe(code === 'TIMELINE_CURSOR_EXPIRED' ? 409 : code.startsWith('TIMELINE_INVALID') ? 400 : 503);
});

test.each([undefined, {}, { status: 500, body: { code: '/private' } }, { status: 200, body: {} },
  { status: 200, body: { sources: { camera: { state: 'unknown' } } } }])('invalid index results are sanitized: %p', async result => {
  const { service, index } = setup();
  index.ensureSnapshot.mockReturnValue(result);
  expect(await service.list(scope)).toEqual({ status: 503, body: { state: 'unavailable', code: 'TIMELINE_UNAVAILABLE' } });
});

test.each([NaN, Infinity, -1, 8640000000000001])('invalid clock %p fails safely', async at => {
  expect((await setup({ now: () => at }).service.list(scope)).body.code).toBe('TIMELINE_UNAVAILABLE');
});

test.each([null, {}, { ...scope, generation: {} }])('invalid scope %p fails closed', async bad => {
  expect((await setup().service.list(bad)).body.code).toBe('TIMELINE_SCOPE_UNAVAILABLE');
});

test('scope lifecycle checks fence before and after awaits including rejected index calls', async () => {
  const validateScope = jest.fn().mockResolvedValue(true);
  const { service, index } = setup({ validateScope });
  validateScope.mockResolvedValueOnce(false);
  expect((await service.list(scope)).body.code).toBe('TIMELINE_SCOPE_CHANGED');
  expect(index.ensureSnapshot).not.toHaveBeenCalled();
  validateScope.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
  expect((await service.list(scope)).status).toBe(409);
  index.ensureSnapshot.mockRejectedValue(new Error('/private'));
  expect((await service.list(scope)).body.code).toBe('TIMELINE_UNAVAILABLE');
  expect(validateScope).toHaveBeenLastCalledWith(scope);
  validateScope.mockRejectedValue(new Error('/private/reset'));
  expect((await service.list(scope)).body.code).toBe('TIMELINE_UNAVAILABLE');
});

test('invalidate forwards trusted scope and hard flag with lifecycle fencing', async () => {
  const { service, index } = setup();
  expect(await service.invalidate(scope)).toEqual({ status: 200, body: { state: 'invalidated' } });
  await service.invalidate(scope, { hard: true });
  expect(index.invalidateScope).toHaveBeenLastCalledWith(scope, { hard: true });
  expect((await service.invalidate(scope, { hard: 'true' })).status).toBe(400);
  index.invalidateScope.mockReturnValue({ status: 503, body: { code: 'TIMELINE_CACHE_UNAVAILABLE' } });
  expect((await service.invalidate(scope)).status).toBe(503);
  expect((await service.list(scope, { refresh: 'true' })).status).toBe(503);
  expect(index.ensureSnapshot).not.toHaveBeenCalled();
});

test('constructor requires explicit valid dependencies and installation timezone', () => {
  expect(() => createTimelineService()).toThrow(TypeError);
  const { deps } = setup();
  for (const overrides of [{ index: {} }, { now: null }, { validateScope: null }, { timezone: '' }, { timezone: null }, { timezone: 'not/a-zone' }]) {
    expect(() => createTimelineService({ ...deps, ...overrides })).toThrow();
  }
});

describe('real SQLite snapshot integration', () => {
  let root, index, service, readers;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'timeline-service-'));
    readers = { camera: jest.fn(async function* () {
      yield { id: 'camera-a', type: 'camera', date: '2026-03-08', sortTime: 3 };
      yield { id: 'camera-b', type: 'camera', date: '2026-03-08', sortTime: 2 };
    }), upload: jest.fn(async function* () { yield { id: 'undated', type: 'upload', date: null, sortTime: null }; }),
    note: jest.fn(async function* () { throw new Error('/private/notes'); }) };
    index = createTimelineIndex({ fs, path, Database, cacheRoot: root, sourceReaders: readers, now: () => clock });
    service = createTimelineService({ index, now: () => clock, timezone: 'America/New_York' });
  });
  afterEach(() => { index.close(); fs.rmSync(root, { recursive: true, force: true }); });
  async function settled(query) {
    for (let attempt = 0; attempt < 50; attempt++) {
      const result = await service.list(scope, query);
      if (result.status !== 202) return result;
      await new Promise(resolve => setImmediate(resolve));
    }
    throw new Error('did not settle');
  }
  test('preparing, ready sources, immutable pages, expiry and source identity resolution contract', async () => {
    const query = { limit: '1' };
    expect((await service.list(scope, query)).status).toBe(202);
    const first = await settled(query);
    expect(first.status).toBe(200);
    expect(first.body.items[0].id).toBe('camera-a');
    expect(first.body.sources).toEqual({ camera: { status: 'available' }, upload: { status: 'available' },
      note: { status: 'unavailable', code: 'TIMELINE_SOURCE_UNAVAILABLE' } });
    expect(readers.camera.mock.calls[0][0]).toEqual({ key: scope.key, generation: scope.generation, terrariumId: scope.terrariumId });
    const next = await service.list(scope, { ...query, cursor: first.body.next_cursor });
    expect(next.body.items[0].id).toBe('camera-b');
    expect((await service.list(scope, { ...query, cursor: next.body.next_cursor })).body.items[0].id).toBe('undated');
    await service.invalidate(scope, { hard: true });
    expect((await service.list(scope, { ...query, cursor: first.body.next_cursor })).status).toBe(409);
    expect(readers.camera).toHaveBeenCalledTimes(1);
  });
  test('zero types excludes every source without reading; undated filtering is independent', async () => {
    const empty = await settled({ types: '' });
    expect(empty.body.items).toEqual([]);
    expect(Object.values(empty.body.sources)).toEqual(Array(3).fill({ status: 'excluded' }));
    for (const reader of Object.values(readers)) expect(reader).not.toHaveBeenCalled();
    const dated = await settled({ types: 'upload', undated: 'false' });
    expect(dated.body.items).toEqual([]);
    expect(dated.body.sources.upload.status).toBe('available');
  });
});
