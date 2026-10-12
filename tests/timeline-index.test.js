'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const Database = require('better-sqlite3');
const { createTimelineIndex } = require('../lib/timeline-index');

const SCOPE = { key: 'installation', generation: 1, terrariumId: 'arbitrary-enclosure' };
const QUERY = { start: '2026-03-01', end: '2026-03-31', types: ['camera', 'upload', 'note'], undated: true, limit: 2 };
const item = (id, type = 'camera', extra = {}) => ({ id, type, date: '2026-03-08', sortTime: 100, ...extra });
const stream = items => jest.fn(async function* () { yield* items; });
const tick = () => new Promise(resolve => setImmediate(resolve));

describe('disposable timeline metadata index', () => {
  let root, managers, clock;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'timeline-index-test-'));
    managers = [];
    clock = Date.parse('2026-03-31T12:00:00Z');
  });
  afterEach(() => {
    for (const manager of managers) manager.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  function create(options = {}) {
    const sourceReaders = { camera: stream([]), upload: stream([]), note: stream([]), ...options.sourceReaders };
    const manager = createTimelineIndex({ fs, path, Database, cacheRoot: root,
      now: () => clock, ...options, sourceReaders });
    managers.push(manager);
    return { manager, sourceReaders };
  }
  async function ready(manager, scope = SCOPE, query = QUERY) {
    let result;
    for (let attempt = 0; attempt < 50; attempt++) {
      result = manager.ensureSnapshot(scope, query);
      if (result.status !== 202) return result;
      await tick();
    }
    throw new Error('Snapshot did not settle');
  }
  function files() {
    return fs.readdirSync(root, { recursive: true });
  }

  test('cold 202, real SQLite, deterministic tied keys, immutable keyset pages and no rescanning', async () => {
    const { manager, sourceReaders } = create({ sourceReaders: {
      camera: stream([item('z'), item('a'), item('earlier', 'camera', { date: '2026-03-07' }),
        item('unknown', 'camera', { sortTime: null })]),
      upload: stream([item('u', 'upload'), item('undated-z', 'upload', { date: null }),
        item('undated-a', 'upload', { date: null, sortTime: null })]),
      note: stream([item('revision-2', 'note'), item('revision-1', 'note')]),
    } });
    expect(manager.ensureSnapshot(SCOPE, QUERY)).toEqual({ status: 202, retryAfter: 1,
      headers: { 'Retry-After': '1' }, body: { state: 'preparing' } });
    expect(sourceReaders.camera).not.toHaveBeenCalled();
    const first = await ready(manager);
    expect(first.status).toBe(200);
    expect(first.body.items.map(row => row.id)).toEqual(['a', 'z']);
    expect(first.body.sources).toEqual({ camera: { state: 'complete' }, upload: { state: 'complete' }, note: { state: 'complete' } });
    expect(first.body.snapshot_at).toBe(new Date(clock).toISOString());
    const dbFile = files().find(file => file.endsWith('.db'));
    const probe = new Database(path.join(root, dbFile), { readonly: true });
    expect(probe.prepare('SELECT count(*) AS n FROM items').get().n).toBe(9);
    const plan = probe.prepare(`EXPLAIN QUERY PLAN SELECT * FROM items WHERE
      (undated, day, unknown, time, rank, id) > (?, ?, ?, ?, ?, ?)
      ORDER BY undated, day, unknown, time, rank, id LIMIT ?`).all(0, -20520, 0, -100, 0, 'z', 3);
    expect(plan.map(row => row.detail).join(' ')).toMatch(/SEARCH items USING PRIMARY KEY/u);
    probe.close();
    let page = first;
    const ids = [];
    while (page) {
      ids.push(...page.body.items.map(row => row.id));
      page = page.body.next_cursor ? manager.readPage(SCOPE, page.body.next_cursor, QUERY) : null;
    }
    expect(ids).toEqual(['a', 'z', 'u', 'revision-1', 'revision-2', 'unknown', 'earlier', 'undated-a', 'undated-z']);
    expect(manager.readPage(SCOPE, first.body.next_cursor, QUERY)).toEqual(manager.readPage(SCOPE, first.body.next_cursor, QUERY));
    first.body.sources.camera.state = 'changed-by-caller';
    expect(manager.ensureSnapshot(SCOPE, QUERY).body.sources.camera.state).toBe('complete');
    for (const reader of Object.values(sourceReaders)) expect(reader).toHaveBeenCalledTimes(1);
    expect(fs.statSync(path.join(root, dbFile)).mode & 0o777).toBe(0o600);
    expect(manager.close().status).toBe(200);
    expect(manager.close().status).toBe(200);
    expect(files()).toEqual([]);
  });

  test('date/type/undated filtering, excluded sources and empty types never scan', async () => {
    const { manager, sourceReaders } = create({ sourceReaders: {
      camera: stream([item('no')]), upload: stream([item('undated', 'upload', { date: null }),
        item('before', 'upload', { date: '2026-02-28' }), item('after', 'upload', { date: '2026-04-01' }), item('yes', 'upload')]),
      note: stream([item('not-an-undated-note', 'note', { date: null })]),
    } });
    const filtered = await ready(manager, SCOPE, { ...QUERY, types: ['upload'], undated: false });
    expect(filtered.body.items.map(row => row.id)).toEqual(['yes']);
    expect(filtered.body.sources.camera).toEqual({ state: 'excluded' });
    expect(sourceReaders.camera).not.toHaveBeenCalled();
    expect((await ready(manager, SCOPE, { ...QUERY, types: [] })).body.items).toEqual([]);
    expect(sourceReaders.upload).toHaveBeenCalledTimes(1);
    expect((await ready(manager, SCOPE, { ...QUERY, types: ['note'] })).body.items).toEqual([]);
  });

  test('cursor binds every normalized query field, trusted scope, generation, demo and process', async () => {
    const { manager } = create({ sourceReaders: { camera: stream([item('a'), item('b'), item('c')]) } });
    const cursor = (await ready(manager)).body.next_cursor;
    for (const changed of [{ start: '2026-03-02' }, { end: '2026-03-30' }, { types: ['camera'] }, { limit: 1 }, { undated: false }]) {
      expect(manager.readPage(SCOPE, cursor, { ...QUERY, ...changed }).status).toBe(409);
    }
    for (const changed of [{ key: 'demo-workspace' }, { terrariumId: 'other' }, { generation: 2 }]) {
      expect(manager.readPage({ ...SCOPE, ...changed }, cursor, QUERY).status).toBe(409);
    }
    for (const invalid of [null, '', 'x'.repeat(4097), `${cursor}x`, `${cursor}.extra`, 'a.b', `a.${'é'.repeat(43)}`,
      `${cursor.slice(0, -1)}${cursor.endsWith('a') ? 'b' : 'a'}`]) {
      expect(manager.readPage(SCOPE, invalid, QUERY)).toMatchObject({ status: 409, body: { code: 'TIMELINE_CURSOR_EXPIRED' } });
    }
    expect(manager.readPage(SCOPE, cursor, { ...QUERY, types: ['note', 'upload', 'camera'] }).status).toBe(200);
    expect(create().manager.readPage(SCOPE, cursor, QUERY).status).toBe(409);
  });

  test('source failure rolls back that entire source, preserves complete sources and sanitizes paths', async () => {
    const { manager } = create({ sourceReaders: {
      camera: async function* () { yield item('partial'); throw new Error('/private/source/camera'); },
      upload: stream([item('u', 'upload')]), note: stream([item('revision-1', 'note'), item('revision-2', 'note')]),
    } });
    const result = await ready(manager);
    expect(result.status).toBe(200);
    expect(result.body.items.map(row => row.id)).toEqual(['u', 'revision-1']);
    expect(result.body.sources.camera).toEqual({ state: 'unavailable', code: 'TIMELINE_SOURCE_UNAVAILABLE' });
    expect(JSON.stringify(result)).not.toContain('/private');
    expect(manager.readPage(SCOPE, result.body.next_cursor, QUERY).body.items[0].id).toBe('revision-2');
  });

  test.each([undefined, null, {}, item('', 'camera'), item('a', 'note'), item('a', 'camera', { date: '2026-02-30' }),
    item('a', 'camera', { date: 2 }), item('a', 'camera', { sortTime: '10:00' }),
    { toJSON: () => ({ id: 'a' }) }])('invalid source item is unavailable, not falsely complete: %p', async bad => {
    const { manager } = create({ sourceReaders: { camera: stream([item('partial'), bad]) } });
    const result = await ready(manager);
    expect(result.body.items).toEqual([]);
    expect(result.body.sources.camera.state).toBe('unavailable');
  });

  test('missing reader, thrown iterator, cyclic JSON and duplicate identity are independent source errors', async () => {
    const cyclic = item('cycle'); cyclic.self = cyclic;
    const { manager } = create({ sourceReaders: { camera: undefined,
      upload: stream([cyclic]), note: stream([item('same', 'note'), item('same', 'note')]) } });
    const result = await ready(manager);
    expect(Object.values(result.body.sources).every(source => source.state === 'unavailable')).toBe(true);
    expect(result.body.items).toEqual([]);
  });

  test.each([
    { limits: { maxRecords: 2 }, rows: [item('a'), item('b'), item('c')] },
    { limits: { maxItemBytes: 100 }, rows: [item('a', 'camera', { text: 'x'.repeat(101) })] },
    { limits: { maxBytes: 1 }, rows: [] },
    { limits: { maxBytes: 120000 }, rows: [item('a', 'camera', { text: 'x'.repeat(20000) })] },
  ])('capacity fails the whole snapshot with no partial publication or leaked DB: %p', async ({ limits, rows }) => {
    const { manager } = create({ limits, sourceReaders: { camera: stream(rows) } });
    const result = await ready(manager);
    expect(result).toEqual({ status: 503, body: { state: 'unavailable', code: 'TIMELINE_CAPACITY' } });
    expect(files().filter(file => file.includes('.db'))).toEqual([]);
    expect(manager.ensureSnapshot(SCOPE, QUERY)).toEqual(result);
  });

  test('record bound includes out-of-window scanned rows; JSON bytes use UTF-8, not character length', async () => {
    const { manager } = create({ limits: { maxRecords: 1 }, sourceReaders: {
      camera: stream([item('out', 'camera', { date: '2025-01-01' }), item('in')]),
    } });
    expect((await ready(manager)).body.code).toBe('TIMELINE_CAPACITY');
    const row = item('é', 'camera', { text: 'é'.repeat(50) });
    const other = create({ limits: { maxItemBytes: JSON.stringify(row).length }, sourceReaders: { camera: stream([row]) } });
    expect((await ready(other.manager)).body.code).toBe('TIMELINE_CAPACITY');
  });

  test('aggregate byte and retained-snapshot limits include immutable retained cursors', async () => {
    const { manager } = create({ limits: { maxSnapshots: 2 }, sourceReaders: { camera: stream([item('a'), item('b'), item('c')]) } });
    const first = await ready(manager);
    manager.invalidateScope(SCOPE);
    await ready(manager);
    manager.invalidateScope(SCOPE);
    expect(manager.ensureSnapshot(SCOPE, QUERY).body.code).toBe('TIMELINE_CAPACITY');
    expect(manager.readPage(SCOPE, first.body.next_cursor, QUERY).status).toBe(200);
    const other = create({ limits: { maxBytes: 200000 } });
    expect((await ready(other.manager)).status).toBe(200);
    expect((await ready(other.manager, { ...SCOPE, key: 'other' })).body.code).toBe('TIMELINE_CAPACITY');
  });

  test('soft refresh retains cursors; hard reset and generation ABA revoke them', async () => {
    const rows = [item('a'), item('b'), item('c')];
    const { manager } = create({ sourceReaders: { camera: stream(rows) } });
    const first = await ready(manager);
    manager.invalidateScope({ ...SCOPE, key: 'unrelated' });
    expect(manager.ensureSnapshot(SCOPE, QUERY).status).toBe(200);
    expect(manager.invalidateScope(SCOPE)).toEqual({ status: 200, body: { state: 'invalidated' } });
    rows.unshift(item('new', 'camera', { sortTime: 200 }));
    expect(manager.ensureSnapshot(SCOPE, QUERY).status).toBe(202);
    expect(manager.readPage(SCOPE, first.body.next_cursor, QUERY).body.items.map(row => row.id)).toEqual(['c']);
    const refreshed = await ready(manager);
    expect(refreshed.body.items[0].id).toBe('new');
    manager.invalidateScope(SCOPE, { hard: true });
    expect(manager.readPage(SCOPE, refreshed.body.next_cursor, QUERY).status).toBe(409);
    const a = await ready(manager);
    await ready(manager, { ...SCOPE, generation: 2 });
    await ready(manager, SCOPE);
    expect(manager.readPage(SCOPE, a.body.next_cursor, QUERY).status).toBe(409);
  });

  test('TTL and backwards clocks evict files/handles and reject cursors without refreshing on read', async () => {
    const { manager } = create({ limits: { ttlMs: 1000 }, sourceReaders: { camera: stream([item('a'), item('b'), item('c')]) } });
    const first = await ready(manager);
    clock += 999;
    expect(manager.readPage(SCOPE, first.body.next_cursor, QUERY).status).toBe(200);
    clock++;
    expect(manager.readPage(SCOPE, first.body.next_cursor, QUERY).status).toBe(409);
    expect(files().filter(file => file.endsWith('.db'))).toHaveLength(0);
    const second = await ready(manager);
    clock--;
    expect(manager.readPage(SCOPE, second.body.next_cursor, QUERY).status).toBe(409);
  });

  test('two global builds, one build per scope, cancellation holds busy slots until readers settle', async () => {
    const releases = [];
    const signals = [];
    const camera = jest.fn(async function* (scope, { signal }) {
      signals.push(signal);
      await new Promise(resolve => releases.push(resolve));
      yield item(scope.key);
    });
    const { manager } = create({ sourceReaders: { camera } });
    manager.ensureSnapshot(SCOPE, QUERY);
    manager.ensureSnapshot(SCOPE, { ...QUERY, limit: 1 });
    const secondScope = { ...SCOPE, key: 'second' }, thirdScope = { ...SCOPE, key: 'third' };
    manager.ensureSnapshot(secondScope, QUERY);
    manager.ensureSnapshot(thirdScope, QUERY);
    await tick();
    expect(camera).toHaveBeenCalledTimes(2);
    manager.invalidateScope(SCOPE, { hard: true });
    expect(signals[0].aborted).toBe(true);
    expect(manager.ensureSnapshot(thirdScope, QUERY).status).toBe(202);
    await tick();
    expect(camera).toHaveBeenCalledTimes(2);
    releases[0]();
    await tick();
    manager.ensureSnapshot(thirdScope, QUERY);
    await tick();
    expect(camera).toHaveBeenCalledTimes(3);
    releases[1](); releases[2]();
    await tick();
    expect((await ready(manager, thirdScope)).body.items[0].id).toBe('third');
    expect(manager.close().status).toBe(200);
    expect(files()).toEqual([]);
  });

  test('in-flight generation change cannot publish stale completion; scope/query copies resist caller mutation', async () => {
    let release;
    const { manager } = create({ sourceReaders: { camera: async function* (scope) {
      if (scope.generation === 1) await new Promise(resolve => { release = resolve; });
      yield item(String(scope.generation));
    } } });
    const scope = { ...SCOPE }, query = { ...QUERY, types: [...QUERY.types] };
    manager.ensureSnapshot(scope, query);
    await tick();
    scope.generation = 2; query.types.length = 0;
    expect(manager.ensureSnapshot(scope, QUERY).status).toBe(202);
    release();
    await tick();
    expect((await ready(manager, scope)).body.items.map(row => row.id)).toEqual(['2']);
  });

  test('close cancels pending and scheduled builds, prevents late DB recreation and rejects future methods', async () => {
    let release;
    const camera = async function* () { await new Promise(resolve => { release = resolve; }); throw new Error('source failed after close'); };
    const { manager } = create({ sourceReaders: { camera } });
    manager.ensureSnapshot(SCOPE, QUERY);
    await tick();
    expect(manager.close().status).toBe(503);
    release();
    await tick();
    expect(files()).toEqual([]);
    expect(manager.ensureSnapshot(SCOPE, QUERY).body.code).toBe('TIMELINE_CLOSED');
    expect(manager.readPage(SCOPE, 'cursor', QUERY).body.code).toBe('TIMELINE_CLOSED');
    expect(manager.invalidateScope(SCOPE).body.code).toBe('TIMELINE_CLOSED');
    const another = create();
    another.manager.ensureSnapshot(SCOPE, QUERY);
    another.manager.close();
    await tick();
    expect(files()).toEqual([]);
  });

  test('event-loop yield keeps large synchronous streams cancellable and closes the iterator', async () => {
    let finalized = false;
    const camera = async function* () {
      try { for (let n = 0; n < 1000; n++) yield item(String(n)); }
      finally { finalized = true; }
    };
    const { manager } = create({ sourceReaders: { camera } });
    manager.ensureSnapshot(SCOPE, QUERY);
    await tick(); await tick();
    manager.close();
    await tick();
    expect(finalized).toBe(true);
    expect(files()).toEqual([]);
  });

  test.each([null, {}, { ...SCOPE, key: '' }, { ...SCOPE, terrariumId: 'bad\n' },
    { ...SCOPE, generation: {} }, { ...SCOPE, key: 'x'.repeat(1025) }])('invalid scope never scans: %p', bad => {
    const { manager, sourceReaders } = create();
    expect(manager.ensureSnapshot(bad, QUERY).status).toBe(400);
    expect(manager.invalidateScope(bad).status).toBe(400);
    expect(sourceReaders.camera).not.toHaveBeenCalled();
  });

  test.each([null, {}, { ...QUERY, types: 'camera' }, { ...QUERY, types: ['alien'] },
    { ...QUERY, types: ['camera', 'camera'] }, { ...QUERY, types: ['camera', 'camera', 'note', 'upload'] },
    { ...QUERY, undated: 1 }, { ...QUERY, limit: 0 }, { ...QUERY, limit: 101 }, { ...QUERY, limit: 1.5 },
    { ...QUERY, start: '2026-02-30' }, { ...QUERY, start: '2026-02-01' }, { ...QUERY, start: '2026-04-01' },
    { ...QUERY, end: 'garbage' }])('invalid query rejected defensively: %p', bad => {
    const { manager } = create();
    expect(manager.ensureSnapshot(SCOPE, bad).status).toBe(400);
  });

  test.each([null, { unknown: 1 }, { concurrency: 3 }, { maxRecords: 0 }, { ttlMs: 1.5 }])('invalid limits throw sanitized typed errors: %p', limits => {
    expect(() => create({ limits })).toThrow('TIMELINE_INVALID_LIMITS');
  });

  test('constructor rejects nonprivate, relative, missing and symlink-chain cache roots without adopting foreign files', () => {
    const foreign = path.join(root, 'foreign');
    fs.writeFileSync(foreign, 'preserve');
    const link = path.join(root, 'link');
    fs.symlinkSync(root, link);
    for (const cacheRoot of ['relative', path.join(root, 'missing'), foreign, link, `${link}/child`, `${root}/../bad`]) {
      expect(() => create({ cacheRoot })).toThrow('TIMELINE_CACHE_UNSAFE');
    }
    fs.chmodSync(root, 0o755);
    expect(() => create()).toThrow('TIMELINE_CACHE_UNSAFE');
    fs.chmodSync(root, 0o700);
    expect(fs.readFileSync(foreign, 'utf8')).toBe('preserve');
  });

  test('Database constructor/read failures are typed and do not expose paths or leak descriptors/files', async () => {
    const broken = create({ Database: function () { throw new Error('/private/cache/db'); } });
    expect((await ready(broken.manager))).toEqual({ status: 503, body: { state: 'unavailable', code: 'TIMELINE_CACHE_UNAVAILABLE' } });
    expect(files().filter(file => file.endsWith('.db'))).toEqual([]);
    let db;
    const { manager } = create({ Database: function (filename) { db = new Database(filename); return db; },
      sourceReaders: { camera: stream([item('a'), item('b'), item('c')]) } });
    const first = await ready(manager);
    db.close();
    expect(manager.readPage(SCOPE, first.body.next_cursor, QUERY).body.code).toBe('TIMELINE_CACHE_UNAVAILABLE');
  });

  test('cleanup never removes unknown files and retries after transient unlink failure', async () => {
    let fail = true;
    const io = Object.create(fs);
    io.unlinkSync = filename => { if (fail) throw new Error('/private/unlink'); return fs.unlinkSync(filename); };
    const { manager } = create({ fs: io });
    await ready(manager);
    expect(manager.close().status).toBe(503);
    fail = false;
    expect(manager.close().status).toBe(200);
    const another = create();
    await ready(another.manager);
    const home = fs.readdirSync(root)[0];
    const unknown = path.join(root, home, 'unknown');
    fs.writeFileSync(unknown, 'foreign');
    expect(another.manager.close().status).toBe(503);
    expect(fs.readFileSync(unknown, 'utf8')).toBe('foreign');
    fs.unlinkSync(unknown);
    expect(another.manager.close().status).toBe(200);
  });

  test.each(['hard', 'generation'])('%s revokes every same-scope query before first cleanup failure', async operation => {
    const io = Object.create(fs);
    let blocked, fail = false;
    const attempts = [];
    io.unlinkSync = filename => {
      attempts.push(filename);
      if (fail && filename === blocked) throw new Error('first unlink failure');
      fs.unlinkSync(filename);
    };
    const { manager } = create({ fs: io, sourceReaders: { camera: stream([item('a'), item('b'), item('c')]) } });
    const first = await ready(manager);
    blocked = path.join(root, files().find(file => file.endsWith('.db')));
    const otherQuery = { ...QUERY, limit: 1 };
    const second = await ready(manager, SCOPE, otherQuery);
    fail = true;
    const result = operation === 'hard' ? manager.invalidateScope(SCOPE, { hard: true }) : manager.ensureSnapshot({ ...SCOPE, generation: 2 }, QUERY);
    expect(result.status).toBe(503);
    expect(attempts).toHaveLength(2); // A failed first unlink never prevents peer cleanup.
    expect(files().filter(file => file.endsWith('.db'))).toHaveLength(1);
    fail = false;
    expect(manager.readPage(SCOPE, first.body.next_cursor, QUERY).status).toBe(409);
    expect(manager.readPage(SCOPE, second.body.next_cursor, otherQuery).status).toBe(409);
    expect(files().filter(file => file.endsWith('.db'))).toEqual([]);
  });

  test('close aborts all pending readers before cleanup failure and retries only owned paths', async () => {
    let fail = false, blocked;
    const releases = [], signals = [];
    const io = Object.create(fs);
    io.unlinkSync = filename => {
      if (fail) expect(signals.every(signal => signal.aborted)).toBe(true);
      if (fail && filename === blocked) throw new Error('first unlink failure');
      fs.unlinkSync(filename);
    };
    const camera = async function* (scope, { signal }) {
      if (scope.key !== SCOPE.key) { signals.push(signal); await new Promise(resolve => releases.push(resolve)); }
      yield* [item('a'), item('b'), item('c')];
    };
    const { manager } = create({ fs: io, sourceReaders: { camera } });
    const first = await ready(manager);
    blocked = path.join(root, files().find(file => file.endsWith('.db')));
    manager.ensureSnapshot({ ...SCOPE, key: 'pending-one' }, QUERY);
    manager.ensureSnapshot({ ...SCOPE, key: 'pending-two' }, QUERY);
    await tick(); expect(signals).toHaveLength(2);
    const foreign = path.join(path.dirname(blocked), 'foreign.txt'); fs.writeFileSync(foreign, 'keep');
    fail = true;
    expect(manager.close().status).toBe(503);
    expect(signals.every(signal => signal.aborted)).toBe(true);
    expect(files().filter(file => file.endsWith('.db'))).toHaveLength(3);
    releases.forEach(release => release()); await tick(); await tick();
    expect(manager.readPage(SCOPE, first.body.next_cursor, QUERY).body.code).toBe('TIMELINE_CLOSED');
    fail = false;
    expect(manager.close().status).toBe(503); // Unknown child is preserved, not recursively removed.
    expect(fs.readFileSync(foreign, 'utf8')).toBe('keep');
    expect(files().filter(file => file.endsWith('.db'))).toEqual([]);
    fs.unlinkSync(foreign);
    expect(manager.close().status).toBe(200); expect(files()).toEqual([]);
  });

  test('soft invalidation retains published cursors while failed pending cleanup stays cancelled', async () => {
    let release, signal, pendingFile;
    const io = Object.create(fs);
    let fail = false, scans = 0;
    io.unlinkSync = filename => { if (fail && filename === pendingFile) throw new Error('busy'); fs.unlinkSync(filename); };
    const { manager } = create({ fs: io, sourceReaders: { camera: async function* (_, options) {
      if (++scans === 2) { signal = options.signal; await new Promise(resolve => { release = resolve; }); }
      yield* [item('a'), item('b'), item('c')];
    } } });
    const published = await ready(manager);
    const firstFile = files().find(file => file.endsWith('.db'));
    manager.ensureSnapshot(SCOPE, { ...QUERY, limit: 1 }); await tick();
    pendingFile = path.join(root, files().find(file => file.endsWith('.db') && file !== firstFile)); fail = true;
    expect(manager.invalidateScope(SCOPE).status).toBe(503); expect(signal.aborted).toBe(true);
    expect(manager.ensureSnapshot({ ...SCOPE, key: 'other' }, QUERY).status).toBe(503);
    fail = false; release(); await tick();
    expect(manager.readPage(SCOPE, published.body.next_cursor, QUERY).status).toBe(200);
    expect(files().filter(file => file.endsWith('.db'))).toHaveLength(1);
  });

  test('default clock and automatic TTL sweep release idle metadata', async () => {
    jest.useFakeTimers({ doNotFake: ['setImmediate'] });
    try {
      const { manager } = create({ now: undefined, limits: { ttlMs: 100 } });
      const first = await ready(manager);
      expect(first.body.snapshot_at).toBe(new Date(Date.now()).toISOString());
      jest.advanceTimersByTime(100);
      expect(files().filter(file => file.endsWith('.db'))).toEqual([]);
    } finally { jest.useRealTimers(); }
  });

  test('automatic sweep retries failed cleanup rather than forgetting owned entries', async () => {
    jest.useFakeTimers({ doNotFake: ['setImmediate'] });
    let blocked = true;
    const io = Object.create(fs);
    io.unlinkSync = filename => { if (blocked) throw new Error('busy'); fs.unlinkSync(filename); };
    try {
      const { manager } = create({ fs: io, limits: { ttlMs: 100 } });
      await ready(manager);
      clock += 100;
      jest.advanceTimersByTime(100);
      expect(files().filter(file => file.endsWith('.db'))).toHaveLength(1);
      blocked = false;
      jest.advanceTimersByTime(100);
      expect(files().filter(file => file.endsWith('.db'))).toEqual([]);
    } finally { jest.useRealTimers(); }
  });

  test('source SQL errors fail whole cache; write filesystem errors do not masquerade as source failures', async () => {
    const { manager } = create({ sourceReaders: { camera: async function* () {
      throw Object.assign(new Error('/private/sql'), { code: 'SQLITE_IOERR' });
    } } });
    expect((await ready(manager)).body.code).toBe('TIMELINE_CACHE_UNAVAILABLE');
    let failReads = false;
    const io = Object.create(fs);
    io.lstatSync = filename => {
      if (failReads && filename.endsWith('snapshot.db')) throw new Error('/private/cache');
      return fs.lstatSync(filename);
    };
    const second = create({ fs: io, sourceReaders: { camera: async function* () {
      failReads = true;
      yield item('a');
    } } });
    expect((await ready(second.manager)).body.code).toBe('TIMELINE_CACHE_UNAVAILABLE');
    failReads = false;
    expect(second.manager.close().status).toBe(200);
    const third = create({ sourceReaders: { camera: async function* () { throw null; } } });
    expect((await ready(third.manager)).body.sources.camera.state).toBe('unavailable');
  });

  test('aggregate reserve exhaustion during interleaved builds fails explicitly before the next write', async () => {
    let release;
    const camera = async function* (scope) {
      if (scope.key === SCOPE.key) await new Promise(resolve => { release = resolve; });
      yield item('a', 'camera', { text: 'x'.repeat(8000) });
    };
    const { manager } = create({ limits: { maxBytes: 230000 }, sourceReaders: { camera } });
    manager.ensureSnapshot(SCOPE, QUERY);
    await tick();
    expect((await ready(manager, { ...SCOPE, key: 'second' })).status).toBe(200);
    release();
    expect((await ready(manager)).body.code).toBe('TIMELINE_CAPACITY');
  });

  test('DB inode replacement and hard links fail closed; cleanup does not unlink foreign replacements', async () => {
    const { manager } = create({ sourceReaders: { camera: stream([item('a'), item('b'), item('c')]) } });
    const first = await ready(manager);
    const filename = path.join(root, files().find(file => file.endsWith('.db')));
    const saved = `${filename}.saved`;
    fs.renameSync(filename, saved);
    fs.writeFileSync(filename, 'foreign');
    expect(manager.readPage(SCOPE, first.body.next_cursor, QUERY).body.code).toBe('TIMELINE_CACHE_UNSAFE');
    expect(manager.close().status).toBe(503);
    expect(fs.readFileSync(filename, 'utf8')).toBe('foreign');
    fs.unlinkSync(filename);
    fs.renameSync(saved, filename);
    const link = path.join(root, 'hardlink');
    fs.linkSync(filename, link);
    expect(manager.close().status).toBe(503);
    fs.unlinkSync(link);
    expect(manager.close().status).toBe(200);
  });

  test('cleanup can retry a directory after owned DB removal without removing an unknown child', async () => {
    const { manager } = create();
    await ready(manager);
    const filename = path.join(root, files().find(file => file.endsWith('.db')));
    const foreign = path.join(path.dirname(filename), 'foreign');
    fs.writeFileSync(foreign, 'keep');
    expect(manager.close().status).toBe(503);
    expect(fs.existsSync(filename)).toBe(false);
    expect(fs.readFileSync(foreign, 'utf8')).toBe('keep');
    fs.unlinkSync(foreign);
    expect(manager.close().status).toBe(200);
  });
});
