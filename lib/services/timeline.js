'use strict';

const { TYPES, normalize } = require('../timeline-index-contract');

class TimelineError extends Error {
  constructor(status, code) { super(code); this.status = status; this.code = code; }
}
const reject = (status, code) => { throw new TimelineError(status, code); };
const INDEX_ERRORS = {
  TIMELINE_INVALID_QUERY: 400, TIMELINE_INVALID_SCOPE: 400, TIMELINE_CURSOR_EXPIRED: 409,
  TIMELINE_CAPACITY: 503, TIMELINE_CACHE_UNAVAILABLE: 503, TIMELINE_CACHE_UNSAFE: 503, TIMELINE_CLOSED: 503
};

function indexResult(result) {
  if ([200, 202].includes(result?.status)) return result;
  const code = result?.body?.code;
  if (Object.hasOwn(INDEX_ERRORS, code)) reject(INDEX_ERRORS[code], code);
  reject(503, 'TIMELINE_UNAVAILABLE');
}

// Scope is passed unchanged to the index. Its normalizer intentionally retains only
// {key,generation,terrariumId}: source adapters MUST resolve current trusted paths
// from that opaque identity on every invocation, never rely on tPaths surviving.
// Composition owns lifecycle invalidation and should inject validateScope to fence
// resets before/after async boundaries. No scope path or key enters the public DTO.
function createTimelineService({ index, now, timezone, validateScope = () => true, runtimeLifecycle } = {}) {
  for (const dependency of [index?.ensureSnapshot, index?.readPage, index?.invalidateScope, now, validateScope]) {
    if (typeof dependency !== 'function') throw new TypeError('Timeline dependencies must be explicit functions');
  }
  if (typeof timezone !== 'string' || !timezone) throw new TypeError('Timeline timezone is required');
  const calendar = new Intl.DateTimeFormat('en', { timeZone: timezone, calendar: 'iso8601',
    numberingSystem: 'latn', year: 'numeric', month: '2-digit', day: '2-digit' });

  function normalizedQuery(scope, query) {
    if (!query || typeof query !== 'object' || Array.isArray(query) ||
        Object.keys(query).some(key => !['start', 'end', 'types', 'undated', 'limit', 'cursor', 'refresh'].includes(key))) {
      reject(400, 'TIMELINE_INVALID_QUERY');
    }
    let start = query.start, end = query.end;
    if (start === undefined && end === undefined) {
      const at = now();
      if (!Number.isFinite(at) || at < 0 || at > 8640000000000000) reject(503, 'TIMELINE_UNAVAILABLE');
      const parts = Object.fromEntries(calendar.formatToParts(at).map(part => [part.type, part.value]));
      start = end = `${parts.year.padStart(4, '0')}-${parts.month}-${parts.day}`;
    } else {
      start = start === undefined ? end : start;
      end = end === undefined ? start : end;
    }
    let types = TYPES;
    if (query.types !== undefined) {
      if (typeof query.types !== 'string') reject(400, 'TIMELINE_INVALID_QUERY');
      types = query.types === '' ? [] : query.types.split(',');
    }
    const boolean = (value, fallback) => {
      if (value === undefined) return fallback;
      if (value !== 'true' && value !== 'false') reject(400, 'TIMELINE_INVALID_QUERY');
      return value === 'true';
    };
    const undated = boolean(query.undated, true), refresh = boolean(query.refresh, false);
    let limit = 50;
    if (query.limit !== undefined) {
      if (typeof query.limit !== 'string' || !/^\d+$/.test(query.limit)) reject(400, 'TIMELINE_INVALID_QUERY');
      limit = Number(query.limit);
    }
    const cursor = query.cursor;
    if (cursor !== undefined && (typeof cursor !== 'string' || cursor.length > 4096 ||
        !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{43}$/.test(cursor))) reject(400, 'TIMELINE_CURSOR_INVALID');
    if (refresh && cursor !== undefined) reject(400, 'TIMELINE_INVALID_QUERY');
    let normalized;
    try { normalized = normalize(scope, { start, end, types, undated, limit }).query; }
    catch (error) {
      if (error.code === 'TIMELINE_INVALID_SCOPE') reject(503, 'TIMELINE_SCOPE_UNAVAILABLE');
      reject(400, 'TIMELINE_INVALID_QUERY');
    }
    return { normalized, cursor, refresh };
  }

  async function check(scope) {
    if (await validateScope(scope) !== true) reject(409, 'TIMELINE_SCOPE_CHANGED');
  }
  async function fenced(scope, operation) {
    await check(scope);
    try { return indexResult(await operation()); }
    finally { await check(scope); }
  }
  function failure(error) {
    return { status: error instanceof TimelineError ? error.status : 503,
      body: { state: 'unavailable', code: error instanceof TimelineError ? error.code : 'TIMELINE_UNAVAILABLE' } };
  }

  async function list(scope, query = {}) {
    try {
      const { normalized, cursor, refresh } = normalizedQuery(scope, query);
      // Refresh is an explicit one-shot action. Clients MUST omit refresh from
      // subsequent 202 polls; soft invalidation preserves already published cursors.
      if (refresh) await fenced(scope, () => index.invalidateScope(scope, { hard: false }));
      const result = await fenced(scope, () => cursor === undefined
        ? index.ensureSnapshot(scope, normalized) : index.readPage(scope, cursor, normalized));
      const context = { terrarium_id: scope.terrariumId, timezone,
        window: { start_date: normalized.start, end_date: normalized.end } };
      if (result.status === 202) return { status: 202, retryAfter: 1,
        body: { code: 'TIMELINE_PREPARING', state: 'preparing', ...context } };
      const sources = Object.fromEntries(TYPES.map(type => {
        const source = result.body.sources[type];
        if (!['complete', 'excluded', 'unavailable'].includes(source.state)) reject(503, 'TIMELINE_UNAVAILABLE');
        return [type, source.state === 'unavailable'
          ? { status: 'unavailable', code: 'TIMELINE_SOURCE_UNAVAILABLE' }
          : { status: source.state === 'complete' ? 'available' : 'excluded' }];
      }));
      return { status: 200, body: { ...context, snapshot_at: result.body.snapshot_at,
        items: result.body.items, next_cursor: result.body.next_cursor, sources } };
    } catch (error) { return failure(error); }
  }

  async function invalidate(scope, { hard = false } = {}) {
    try {
      if (typeof hard !== 'boolean') reject(400, 'TIMELINE_INVALID_QUERY');
      normalizedQuery(scope, { start: '2000-01-01' });
      return await fenced(scope, () => index.invalidateScope(scope, { hard }));
    } catch (error) { return failure(error); }
  }
  const owned = operation => async (...args) => {
    try { return await runtimeLifecycle.run('timeline-reader', () => operation(...args)); }
    catch (error) { return failure(error); }
  };
  return runtimeLifecycle ? { list: owned(list), invalidate: owned(invalidate) } : { list, invalidate };
}

module.exports = { createTimelineService };
