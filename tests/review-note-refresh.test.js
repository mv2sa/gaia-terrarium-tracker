'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

const DATE = '2026-02-03';
const SAVED_AT = `${DATE}T18:00:00.000Z`;
const TIMEZONE = 'America/New_York';
const TERRARIUM = 'captured-east';
const tick = () => new Promise(resolve => setImmediate(resolve));

describe('caretaker save followed by real HTTP Timeline refresh', () => {
  let app, server, root, notes, previous, cookie, index, events, releaseBuild;
  let holdBuild, endMode, failAppend, reads, clock;

  function send(method, pathname, body) {
    return new Promise((resolve, reject) => {
      const data = body === undefined ? null : JSON.stringify(body);
      const req = http.request({ host: '127.0.0.1', port: server.address().port, path: pathname, method,
        headers: { ...(cookie ? { Cookie: cookie } : {}), ...(data ? {
          'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data)
        } : {}) } }, res => {
        const chunks = [];
        res.on('data', chunk => chunks.push(chunk));
        res.on('end', () => {
          if (method === 'POST' && pathname.startsWith('/api/caretaker-note')) events.push('client-save-response');
          try { resolve({ status: res.statusCode, headers: res.headers, body: JSON.parse(Buffer.concat(chunks).toString()) }); }
          catch (error) { reject(error); }
        });
      });
      req.setTimeout(5000, () => req.destroy(new Error('HTTP request timed out')));
      req.on('error', reject);
      req.end(data);
    });
  }

  const url = query => `/api/timeline?${new URLSearchParams(query)}`;
  async function ready(query) {
    expect(query.refresh).toBeUndefined();
    for (let attempt = 0; attempt < 100; attempt++) {
      const result = await send('GET', url(query));
      if (result.status !== 202) return result;
      expect(result.headers['retry-after']).toBe('1');
      await tick();
    }
    throw new Error('Timeline did not settle after releasing the source reader');
  }

  beforeEach(async () => {
    jest.resetModules();
    previous = { ...process.env };
    clock = Date.parse(SAVED_AT);
    events = []; reads = []; cookie = null; holdBuild = null; releaseBuild = null; failAppend = false; endMode = 'immediate';
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'review-note-refresh-'));
    notes = path.join(root, 'notes');
    for (const id of ['default-west', TERRARIUM]) {
      for (const dir of ['observations', 'photos']) fs.mkdirSync(path.join(notes, id, dir), { recursive: true });
    }
    for (const dir of ['camera', 'public', 'demo']) fs.mkdirSync(path.join(root, dir));
    fs.writeFileSync(path.join(notes, 'terrariums.json'), JSON.stringify({ default_terrarium: 'default-west',
      terrariums: ['default-west', TERRARIUM].map(id => ({ id, name: id, has_camera: false, has_sensors: false })) }));
    Object.assign(process.env, { NOTES_DIR: notes, DEMO_NOTES_DIR: path.join(root, 'demo'),
      TIMELAPSE_DIR: path.join(root, 'camera'), PUBLIC_DIR: path.join(root, 'public'),
      LOCAL_AUTH_ENABLED: '1', TERRARIUM_HELPERS_ONLY: '1', PI_API_URL: '', TZ: TIMEZONE });
    // Timeline uses installation-local clock seconds inside the selected log date,
    // not the timestamp's absolute day. A wall-clock save before fixture noon can
    // legitimately sort below the fixture. Inject clocks, never fake HTTP timers.
    jest.doMock('../lib/services/caretaker-note', () => {
      const actual = jest.requireActual('../lib/services/caretaker-note');
      return { ...actual, createCaretakerNoteService: deps => actual.createCaretakerNoteService({
        ...deps, dateFactory: () => new Date(clock)
      }) };
    });
    jest.doMock('../lib/timeline-sources', () => {
      const actual = jest.requireActual('../lib/timeline-sources');
      return { ...actual, createTimelineSources: deps => actual.createTimelineSources({
        ...deps, now: () => clock, timezone: TIMEZONE
      }) };
    });
    jest.doMock('../lib/services/timeline', () => {
      const actual = jest.requireActual('../lib/services/timeline');
      return { ...actual, createTimelineService: deps => actual.createTimelineService({
        ...deps, now: () => clock, timezone: TIMEZONE
      }) };
    });
    // Hold only the real source reader's asynchronous start; source parsing, SQLite,
    // production invalidation, and HTTP finish emission remain the actual implementations.
    jest.doMock('../lib/timeline-index', () => {
      const actual = jest.requireActual('../lib/timeline-index');
      return { createTimelineIndex(deps) {
        const note = deps.sourceReaders.note;
        index = actual.createTimelineIndex({ ...deps, now: () => clock, sourceReaders: { ...deps.sourceReaders,
          note: async function* (scope, options) {
            reads.push({ scope, query: options.query, signal: options.signal });
            if (holdBuild) await holdBuild;
            yield* note(scope, options);
          } } });
        const invalidate = index.invalidateScope;
        index.invalidateScope = jest.fn((...args) => { events.push('invalidate'); return invalidate(...args); });
        return index;
      } };
    });
    jest.doMock('../lib/observation-log-store', () => {
      const actual = jest.requireActual('../lib/observation-log-store');
      return { ...actual, createObservationLogStore(deps) {
        const store = actual.createObservationLogStore(deps);
        const append = store.appendObservationEntry;
        return { ...store, appendObservationEntry(...args) {
          if (failAppend) return Promise.reject(new Error('Synthetic append failure'));
          return append(...args);
        } };
      } };
    });
    app = require('../server');
    server = http.createServer((req, res) => {
      if (req.method === 'POST' && req.url.startsWith('/api/caretaker-note')) {
        const end = res.end;
        res.end = function (...args) {
          events.push('save-end-requested');
          const finish = () => end.apply(this, args);
          // Delay actual socket completion, not emit('finish') or its listeners.
          if (endMode === 'timer') setTimeout(finish, 10);
          else setImmediate(finish);
          return this;
        };
        res.once('finish', () => events.push('server-finish'));
      }
      app(req, res);
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    await send('GET', '/api/auth/status');
    const setupToken = fs.readFileSync(path.join(notes, 'setup-token.txt'), 'utf8').trim();
    const login = await send('POST', '/api/auth/setup', { setupToken, username: 'Owner', email: 'owner@example.com',
      password: 'long-enough-password', confirmPassword: 'long-enough-password' });
    expect(login.status).toBe(200);
    cookie = login.headers['set-cookie'][0].split(';')[0];
    events.length = 0;
  });

  afterEach(async () => {
    releaseBuild?.();
    if (server) await new Promise(resolve => server.close(resolve));
    await app?.locals.overviewTimeline?.close();
    jest.dontMock('../lib/timeline-index');
    jest.dontMock('../lib/observation-log-store');
    jest.dontMock('../lib/services/caretaker-note');
    jest.dontMock('../lib/timeline-sources');
    jest.dontMock('../lib/services/timeline');
    jest.restoreAllMocks();
    fs.rmSync(root, { recursive: true, force: true });
    process.env = previous;
  });

  test.each([
    ['immediate', 'note'], ['timer', 'note'],
    ['immediate', 'camera,upload,note'], ['timer', 'camera,upload,note']
  ])('%s response completion: POST 200 → one refresh → cold 202 polls → saved note (%s)', async (timing, types) => {
    endMode = timing;
    const captured = Object.freeze({ terrarium: TERRARIUM, start: DATE, end: DATE, types, undated: 'true', limit: '50' });
    const log = path.join(notes, TERRARIUM, 'observations', `${DATE}-observations.jsonl`);
    const prefix = '\nnot-json\n' + JSON.stringify({ type: 'other', untouched: { value: 'preserve' } }) + '\n' +
      JSON.stringify({ type: 'caretaker_note', timestamp: `${DATE}T12:00:00Z`, note: 'previous revision' }) + '\n';
    fs.writeFileSync(log, prefix);
    holdBuild = new Promise(resolve => { releaseBuild = resolve; });
    const saved = await send('POST', `/api/caretaker-note?terrarium=${captured.terrarium}`, { date: captured.start, note: 'new captured note' });
    expect(saved.status).toBe(200);
    expect(saved.body.success).toBe(true);
    expect(saved.body.entry.timestamp).toBe(SAVED_AT);
    expect(events).toEqual(['save-end-requested', 'server-finish', 'invalidate', 'client-save-response']);
    expect(index.invalidateScope).toHaveBeenCalledTimes(1);
    expect(fs.readFileSync(log, 'utf8')).toBe(prefix + JSON.stringify(saved.body.entry) + '\n');
    expect(fs.readdirSync(path.join(notes, 'default-west', 'observations'))).toEqual([]);
    const first = await send('GET', url({ ...captured, refresh: 'true' }));
    expect(first.status).toBe(202);
    expect(first.body).toMatchObject({ code: 'TIMELINE_PREPARING', terrarium_id: TERRARIUM,
      window: { start_date: DATE, end_date: DATE } });
    // A cold/slow source may legitimately outlast a bounded UI polling budget.
    // Keeping polling without refresh must not cancel/restart that same build.
    for (let attempt = 0; attempt < 4; attempt++) expect((await send('GET', url(captured))).status).toBe(202);
    // Mixed filters scan camera/uploads before notes. Synchronize with the gated
    // reader rather than assuming four HTTP round trips are enough to reach it.
    for (let attempt = 0; !reads.length && attempt < 100; attempt++) {
      expect((await send('GET', url(captured))).status).toBe(202);
      await tick();
    }
    expect(index.invalidateScope).toHaveBeenCalledTimes(2);
    expect(reads).toHaveLength(1);
    expect(reads[0].signal.aborted).toBe(false);
    expect(reads[0]).toMatchObject({ scope: { terrariumId: TERRARIUM },
      query: { start: DATE, end: DATE, types: types.split(','), undated: true, limit: 50 } });
    releaseBuild(); holdBuild = null;
    const result = await ready(captured);
    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({ timezone: TIMEZONE, snapshot_at: SAVED_AT });
    expect(result.body.items.filter(item => item.type === 'note').map(item => item.note)).toEqual(['new captured note', 'previous revision']);
    expect(result.body.items.find(item => item.note === 'new captured note')).toMatchObject({ date: DATE, revision: { current: true } });
    for (const type of ['camera', 'upload', 'note']) expect(result.body.sources[type].status).toBe(types.split(',').includes(type) ? 'available' : 'excluded');
    expect(index.invalidateScope).toHaveBeenCalledTimes(2);
    expect(reads).toHaveLength(1);
    expect(captured.types).toBe(types);
  });

  test('saving a note does not override an active source filter excluding notes', async () => {
    const captured = Object.freeze({ terrarium: TERRARIUM, start: DATE, end: DATE, types: 'upload', limit: '50' });
    const saved = await send('POST', `/api/caretaker-note?terrarium=${TERRARIUM}`, { date: DATE, note: 'stored but filtered' });
    expect(saved.status).toBe(200);
    expect((await send('GET', url({ ...captured, refresh: 'true' }))).status).toBe(202);
    const result = await ready(captured);
    expect(result.status).toBe(200);
    expect(result.body.items).toEqual([]);
    expect(result.body.sources.note.status).toBe('excluded');
    expect(reads).toEqual([]);
    expect((await send('GET', `/api/caretaker-note?terrarium=${TERRARIUM}&date=${DATE}`)).body.note).toBe('stored but filtered');
  });

  test('a save after installation-local midnight keeps the captured date and deterministic clock ordering', async () => {
    const afterMidnight = '2026-02-04T05:01:00.000Z'; // Feb 4, 00:01 in New York.
    clock = Date.parse(afterMidnight);
    const log = path.join(notes, TERRARIUM, 'observations', `${DATE}-observations.jsonl`);
    const original = JSON.stringify({ type: 'caretaker_note', timestamp: `${DATE}T05:00:00.000Z`, note: 'previous midnight' }) + '\n';
    fs.writeFileSync(log, original);
    const captured = Object.freeze({ terrarium: TERRARIUM, start: DATE, end: DATE, types: 'note', limit: '50' });
    const saved = await send('POST', `/api/caretaker-note?terrarium=${TERRARIUM}`, { date: DATE, note: 'after midnight' });
    expect(saved.status).toBe(200);
    expect(saved.body.entry.timestamp).toBe(afterMidnight);
    expect(fs.readFileSync(log, 'utf8')).toBe(original + JSON.stringify(saved.body.entry) + '\n');
    expect(fs.existsSync(path.join(notes, TERRARIUM, 'observations', '2026-02-04-observations.jsonl'))).toBe(false);
    expect((await send('GET', url({ ...captured, refresh: 'true' }))).status).toBe(202);
    const result = await ready(captured);
    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({ terrarium_id: TERRARIUM, timezone: TIMEZONE,
      snapshot_at: afterMidnight, window: { start_date: DATE, end_date: DATE } });
    expect(result.body.items.map(item => item.note)).toEqual(['after midnight', 'previous midnight']);
    expect(result.body.items[0]).toMatchObject({ date: DATE, time: { at: afterMidnight }, revision: { current: true } });
    expect(result.body.items[1]).toMatchObject({ date: DATE, revision: { current: false } });
  });

  test('validation/storage failures do not invalidate; committed saves soft-invalidate without revoking ready cursors', async () => {
    const log = path.join(notes, TERRARIUM, 'observations', `${DATE}-observations.jsonl`);
    const original = [1, 2, 3].map(n => JSON.stringify({ type: 'caretaker_note', timestamp: `${DATE}T12:00:00Z`, note: `old-${n}` })).join('\n') + '\n';
    fs.writeFileSync(log, original);
    const query = { terrarium: TERRARIUM, start: DATE, end: DATE, types: 'note', limit: '1' };
    const first = await ready(query);
    expect(first.status).toBe(200);
    expect(first.body.next_cursor).toBeTruthy();
    for (const body of [{ date: 'invalid', note: 'bad' }, { date: DATE, note: {} }]) {
      expect((await send('POST', `/api/caretaker-note?terrarium=${TERRARIUM}`, body)).status).toBe(400);
    }
    failAppend = true;
    const logging = jest.spyOn(console, 'error').mockImplementation(() => {});
    expect((await send('POST', `/api/caretaker-note?terrarium=${TERRARIUM}`, { date: DATE, note: 'not committed' })).status).toBe(500);
    failAppend = false; logging.mockRestore();
    expect(index.invalidateScope).not.toHaveBeenCalled();
    expect(fs.readFileSync(log, 'utf8')).toBe(original);
    expect((await send('GET', url(query))).status).toBe(200);
    const cursorQuery = { ...query, cursor: first.body.next_cursor };
    const oldPage = await send('GET', url(cursorQuery));
    expect(oldPage.status).toBe(200);
    const saved = await send('POST', `/api/caretaker-note?terrarium=${TERRARIUM}`, { date: DATE, note: 'committed' });
    expect(saved.status).toBe(200);
    expect(saved.body.entry.timestamp).toBe(SAVED_AT);
    expect(index.invalidateScope).toHaveBeenCalledTimes(1);
    expect(index.invalidateScope).toHaveBeenLastCalledWith(expect.objectContaining({ terrariumId: TERRARIUM }), { hard: false });
    expect((await send('GET', url(cursorQuery))).body).toEqual(oldPage.body);
    expect((await send('GET', url(query))).status).toBe(202);
    expect((await ready(query)).body.items[0].note).toBe('committed');
    expect(fs.readFileSync(log, 'utf8')).toBe(original + JSON.stringify(saved.body.entry) + '\n');
  });
});
