'use strict';

const { randomBytes, randomUUID, createHmac, timingSafeEqual } = require('crypto');
const { TYPES, fault, response, normalize, normalizeLimits } = require('./timeline-index-contract');
const { createTimelineStorage } = require('./timeline-index-storage');
const { createTimelineBuilder } = require('./timeline-index-build');

const FIRST = `SELECT * FROM items ORDER BY undated, day, unknown, time, rank, id LIMIT ?`;
const AFTER = `SELECT * FROM items WHERE (undated, day, unknown, time, rank, id) > (?, ?, ?, ?, ?, ?)
  ORDER BY undated, day, unknown, time, rank, id LIMIT ?`;
const preparing = () => ({ status: 202, retryAfter: 1, headers: { 'Retry-After': '1' }, body: { state: 'preparing' } });

/** Disposable metadata only; cacheRoot must already be private, absolute, symlink-free,
 * and outside source/backup roots (composition must prove that separation).
 *
 * ensureSnapshot(scope, normalizedQuery) and readPage(scope, cursor, normalizedQuery)
 * are synchronous, also safe to await. Cold ensure returns:
 * {status:202,retryAfter:1,headers:{'Retry-After':'1'},body:{state:'preparing'}}.
 * Poll ensure; ready returns {status:200,body:{state:'ready',items,sources,
 * snapshot_at:ISO,next_cursor:string|null}}. sources has camera/upload/note keys,
 * each {state:'complete'|'excluded'} or {state:'unavailable',code:...}.
 * Errors return {status:400|409|503,body:{state:'unavailable',code:...}}; no raw errors.
 * Source readers are async-iterable factories(scope, {query,signal,maxItemBytes});
 * sortTime is finite numeric (e.g. epoch ms) or null. IDs must be unique per type,
 * including distinct IDs for every valid note revision. Only public fields may be yielded.
 * Source adapters must enforce line bytes before parsing; this layer bounds JSON item bytes.
 * invalidateScope(scope, {hard:false}) refreshes first pages but preserves published
 * cursors; {hard:true} revokes all generations for that key/terrarium. Observing a new
 * trusted generation also revokes older snapshots. The caller owns monotonic generations.
 * close() synchronously cancels; returns {status:200,body:{state:'closed'}} only after
 * readers settle, or sanitized 503 while pending/on cleanup failure (repeat close retries).
 * Readers should honor signal;
 * uncooperative pending readers retain their concurrency slot until they actually settle.
 * Limits may LOWER defaults only: maxRecords=100000 (all yielded rows), maxBytes=256MiB
 * (conservative aggregate disk reservation), maxItemBytes=1MiB, maxSnapshots=16
 * (including builds/failures), concurrency=2, ttlMs=900000. Busy admission returns 202;
 * exhausted retention/byte/record budgets return TIMELINE_CAPACITY 503, never truncation.
 */
function createTimelineIndex({ fs, path, Database, cacheRoot, sourceReaders, now = Date.now, limits, runtimeLifecycle }) {
  const bounds = normalizeLimits(limits);
  let storage;
  try { storage = createTimelineStorage({ fs, path, Database, cacheRoot }); }
  catch { throw fault('TIMELINE_CACHE_UNSAFE'); }
  const entries = new Map();
  const secret = randomBytes(32);
  const { build } = createTimelineBuilder({ storage, entries, sourceReaders, limits: bounds, now });
  let running = 0, closed = false, homeClosed = false;

  function revoke(affected) {
    // Fence the entire set before abort callbacks or filesystem cleanup can run/fail.
    for (const entry of affected) entry.cancelled = true;
    for (const entry of affected) entry.controller.abort();
    let firstError;
    for (const entry of affected) {
      // A reader may ignore abort. Its database and slot remain owned until build's finally.
      if (entry.running && (closed || runtimeLifecycle)) continue;
      try {
        storage.dispose(entry);
        entry.bytes = 0;
        if (!entry.running) entries.delete(entry.id);
      } catch (error) { firstError ??= error; }
    }
    if (firstError) throw firstError;
  }
  function sweep() {
    const clock = now();
    const affected = [...entries.values()].filter(entry => {
      const origin = entry.published === null ? entry.created : entry.published;
      return entry.cancelled || clock < origin || clock - origin >= bounds.ttlMs;
    });
    revoke(affected);
  }
  const timer = setInterval(() => { try { sweep(); } catch { /* Retry owned cleanup on next sweep. */ } }, Math.min(bounds.ttlMs, 30000));
  timer.unref();
  runtimeLifecycle?.registerProducer('timeline-sweep', () => clearInterval(timer));
  runtimeLifecycle?.registerCancellation('timeline-builds', () => revoke([...entries.values()]));

  function sign(text) { return createHmac('sha256', secret).update(text).digest('base64url'); }
  function cursorFor(entry, row) {
    const payload = Buffer.from(JSON.stringify([entry.id, row.undated, row.day, row.unknown, row.time, row.rank, row.id])).toString('base64url');
    return `${payload}.${sign(payload)}`;
  }
  function decode(cursor) {
    if (typeof cursor !== 'string' || cursor.length > 4096) throw fault('TIMELINE_CURSOR_EXPIRED', 409);
    const [payload, mac, extra] = cursor.split('.');
    if (!payload || !mac || extra !== undefined || !/^[A-Za-z0-9_-]{43}$/u.test(mac) ||
        !timingSafeEqual(Buffer.from(mac), Buffer.from(sign(payload)))) throw fault('TIMELINE_CURSOR_EXPIRED', 409);
    return JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
  }
  function page(entry, key) {
    storage.verify(entry);
    const rows = key ? entry.db.prepare(AFTER).all(...key, entry.query.limit + 1) : entry.db.prepare(FIRST).all(entry.query.limit + 1);
    const more = rows.length > entry.query.limit;
    if (more) rows.pop();
    return { status: 200, body: { state: 'ready', items: rows.map(row => JSON.parse(row.json)),
      sources: structuredClone(entry.sources), snapshot_at: new Date(entry.published).toISOString(),
      next_cursor: more ? cursorFor(entry, rows[rows.length - 1]) : null } };
  }
  function checkOpen() { if (closed) throw fault('TIMELINE_CLOSED'); }
  function observeGeneration(input) {
    revoke([...entries.values()].filter(entry => entry.family === input.family && entry.scope.generation !== input.scope.generation));
  }
  function start(input) {
    const entry = { ...input, id: randomUUID(), state: 'preparing', created: now(), published: null,
      bytes: 0, scanned: 0, running: true, cancelled: false, invalidated: false,
      controller: new AbortController(), sources: Object.fromEntries(TYPES.map(type => [type, { state: 'excluded' }])) };
    entries.set(entry.id, entry);
    running++;
    // Deferral guarantees the first request is bounded and always reports preparing.
    const execute = async () => {
      try { await build(entry); }
      catch (error) {
        entry.failure = response(error);
        entry.state = 'failed';
        try { storage.dispose(entry); entry.bytes = 0; }
        catch { entry.failure = response(null); }
      } finally {
        entry.running = false;
        running--;
        if (entry.cancelled) { try { sweep(); } catch { /* Retain ownership for retry. */ } }
        if (closed && !running) close();
      }
    };
    try {
      if (runtimeLifecycle) runtimeLifecycle.defer('timeline-build', setImmediate, execute).catch(error => {
        entry.running = false; running--;
        entry.failure = response(error); entry.state = 'failed';
      });
      else setImmediate(execute);
    } catch (error) {
      entries.delete(entry.id); running--;
      throw error;
    }
  }
  function ensureSnapshot(scope, query) {
    try {
      checkOpen();
      const input = normalize(scope, query);
      observeGeneration(input);
      sweep();
      for (const entry of entries.values()) {
        if (entry.scopeId === input.scopeId && entry.queryId === input.queryId && !entry.invalidated && !entry.cancelled) {
          if (entry.state === 'ready') return page(entry);
          return entry.state === 'failed' ? structuredClone(entry.failure) : preparing();
        }
      }
      if (running >= bounds.concurrency || [...entries.values()].some(entry => entry.family === input.family && entry.running)) return preparing();
      if (entries.size >= bounds.maxSnapshots) throw fault('TIMELINE_CAPACITY');
      start(input);
      return preparing();
    } catch (error) { return response(error); }
  }
  function readPage(scope, cursor, query) {
    try {
      checkOpen();
      const input = normalize(scope, query);
      sweep();
      const [id, ...key] = decode(cursor);
      const entry = entries.get(id);
      if (!entry || entry.cancelled || entry.state !== 'ready' || entry.scopeId !== input.scopeId || entry.queryId !== input.queryId) {
        throw fault('TIMELINE_CURSOR_EXPIRED', 409);
      }
      return page(entry, key);
    } catch (error) { return response(error); }
  }
  function invalidateScope(scope, { hard = false } = {}) {
    try {
      checkOpen();
      const input = normalize(scope, { start: '2000-01-01', end: '2000-01-01', types: [], undated: false, limit: 1 });
      const affected = [...entries.values()].filter(entry => entry.family === input.family);
      for (const entry of affected) entry.invalidated = true;
      revoke(affected.filter(entry => hard || entry.state !== 'ready'));
      sweep();
      return { status: 200, body: { state: 'invalidated' } };
    } catch (error) { return response(error); }
  }
  function close() {
    closed = true;
    clearInterval(timer);
    try {
      revoke([...entries.values()]);
      if (running) throw fault('TIMELINE_CLOSED');
      if (!homeClosed) { storage.close(); homeClosed = true; }
      return { status: 200, body: { state: 'closed' } };
    } catch (error) { return response(error); }
  }
  return { ensureSnapshot, readPage, invalidateScope, close };
}

module.exports = { createTimelineIndex };
