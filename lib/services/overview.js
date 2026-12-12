'use strict';

const crypto = require('crypto');
const { sensorChannel, targetChannel, cameraChannel, mediaChannel } = require('../overview-channels');
const { overviewSensorSelection, validateOverviewSensor, overviewSensorSummaryKey } = require('../overview-sensor-selection');
const { buildOverviewSensorSummary, DAY_MS } = require('../overview-sensor-summary');

class OverviewError extends Error {
  constructor(status, code) { super(code); this.status = status; this.code = code; }
}
function reject(status, code) { throw new OverviewError(status, code); }

// Adapter contract: authorized registry rows retain role:'reference'. Reserved reference IDs
// must be projected to that role by listTerrariums; no closed enclosure/ID list lives here.
// readSensors(scope,id): fetchLatest(id,{format:'v2'}) result, not a history envelope.
// readTargets(scope,id): sanitized environment_targets object, or null when absent.
// readCameras(scope,ids): one id-keyed object of {status,mtimeMs,...privateMediaMetadata};
// omit/malformed entries mean unavailable, never missing. Errors belong to individual entries.
// resolveMedia(scope,id,camera): {originalUrl,thumbnailUrl}, each nullable scoped /api/ URL.
// Only allowlisted public fields leave these adapters; camera metadata never leaves this service.
function registryRows(raw, max) {
  if (!Array.isArray(raw) || raw.length > max) reject(503, 'OVERVIEW_REGISTRY_UNAVAILABLE');
  const ids = new Set();
  return raw.map(row => {
    if (!row || typeof row.id !== 'string' || !row.id || row.id.length > 200 || ids.has(row.id) || typeof row.name !== 'string' ||
        typeof row.has_sensors !== 'boolean' || typeof row.has_camera !== 'boolean' || typeof row.has_live_camera !== 'boolean') reject(503, 'OVERVIEW_REGISTRY_UNAVAILABLE');
    ids.add(row.id);
    const appearance = {};
    for (const key of ['icon', 'theme']) {
      if (row[key] != null && (typeof row[key] !== 'string' || row[key].length > 256 || /[\u0000-\u001f]/.test(row[key]))) reject(503, 'OVERVIEW_REGISTRY_UNAVAILABLE');
      appearance[key] = row[key] ?? null;
    }
    return { id: row.id, name: row.name, ...appearance, role: row.role === 'reference' ? 'reference' : 'enclosure', has_sensors: row.has_sensors, has_camera: row.has_camera, has_live_camera: row.has_live_camera };
  }).filter(row => row.role !== 'reference');
}

function createOverviewService({ listTerrariums, readSensors, readTargets, readCameras, resolveMedia, readConfig = () => ({}),
  readBaskingProbes = () => [], readSensorHistory, historySource = 'unavailable', now, timezone, limits = {}, validateScope = () => true } = {}) {
  for (const dependency of [listTerrariums, readSensors, readTargets, readCameras, resolveMedia, readConfig, readBaskingProbes, now]) {
    if (typeof dependency !== 'function') throw new TypeError('Overview dependencies must be explicit functions');
  }
  if (typeof timezone !== 'string' || !timezone) throw new TypeError('Overview timezone is required');
  new Intl.DateTimeFormat('en', { timeZone: timezone });
  const maxRegistry = limits.maxRegistry ?? 10000, timeoutMs = limits.timeoutMs ?? 5000, summaryDeadlineMs = limits.summaryDeadlineMs ?? 15000;
  if (!Number.isInteger(maxRegistry) || maxRegistry < 1 || maxRegistry > 10000 || !Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 5000 ||
      !Number.isInteger(summaryDeadlineMs) || summaryDeadlineMs < 1 || summaryDeadlineMs > 30000 ||
      typeof validateScope !== 'function' || (readSensorHistory !== undefined && typeof readSensorHistory !== 'function') ||
      typeof historySource !== 'string' || Object.keys(limits).some(key => !['maxRegistry', 'timeoutMs', 'summaryDeadlineMs'].includes(key))) throw new TypeError('Invalid overview limits');
  const secret = crypto.randomBytes(32), snapshots = new Map();
  let active = 0, activeHistory = 0, requests = 0, summaryRequests = 0;
  const queue = [];
  function pump() {
    while (active < 4) {
      const index = queue.findIndex(task => task.kind !== 'history' || activeHistory < 1);
      if (index < 0) return;
      queue.splice(index, 1)[0].start();
    }
  }
  function bounded(fn, options = {}) {
    if (queue.length >= 64) return Promise.reject(new OverviewError(503, 'OVERVIEW_BUSY'));
    return new Promise((resolve, rejectPromise) => {
      const task = { kind: options.kind || 'normal', started: false, expired: false, start: null };
      const duration = options.timeoutMs ?? timeoutMs;
      const timer = setTimeout(() => {
        task.expired = true;
        const index = queue.indexOf(task);
        if (index !== -1) { queue.splice(index, 1); pump(); }
        options.onTimeout?.();
        rejectPromise(new OverviewError(503, 'OVERVIEW_TIMEOUT'));
      }, duration);
      task.start = function start() {
        task.started = true;
        active++;
        if (task.kind === 'history') activeHistory++;
        Promise.resolve().then(fn).then(value => { if (!task.expired) resolve(value); }, error => { if (!task.expired) rejectPromise(error); }).finally(() => {
          clearTimeout(timer); active--;
          if (task.kind === 'history') activeHistory--;
          pump();
        });
      };
      queue.push(task);
      pump();
    });
  }
  const sign = value => crypto.createHmac('sha256', secret).update(value).digest('base64url');
  const encode = (id, offset) => { const value = `${id}.${offset}`; return `${value}.${sign(value)}`; };
  const summaryCache = new Map(), summaryInflight = new Map();
  const SUMMARY_CACHE_TTL_MS = 60000, SUMMARY_CACHE_LIMIT = 128;

  function pageContext(scope, query, rows, at) {
    const limit = query.limit === undefined ? 24 : typeof query.limit === 'number' ? query.limit : typeof query.limit === 'string' && /^\d+$/.test(query.limit) ? Number(query.limit) : NaN;
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) reject(400, 'OVERVIEW_QUERY_INVALID');
    const binding = crypto.createHash('sha256').update(JSON.stringify([scope.key, scope.generation, scope.demo, limit, rows])).digest('hex');
    for (const [id, snapshot] of snapshots) if (snapshot.expires <= at) snapshots.delete(id);
    if (query.cursor !== undefined) {
      if (typeof query.cursor !== 'string' || query.cursor.length > 200) reject(400, 'OVERVIEW_CURSOR_INVALID');
      const parts = query.cursor.split('.');
      if (parts.length !== 3 || !/^[0-9a-f-]{36}$/.test(parts[0]) || !/^\d+$/.test(parts[1]) || parts[2] !== sign(`${parts[0]}.${parts[1]}`)) reject(400, 'OVERVIEW_CURSOR_INVALID');
      const snapshot = snapshots.get(parts[0]);
      if (!snapshot || snapshot.binding !== binding) reject(409, 'OVERVIEW_CURSOR_EXPIRED');
      return { id: parts[0], offset: Number(parts[1]), limit };
    }
    if (snapshots.size >= 16) snapshots.delete(snapshots.keys().next().value);
    const id = crypto.randomUUID();
    snapshots.set(id, { binding, expires: at + 900000 });
    return { id, offset: 0, limit };
  }

  async function cards(scope, rows, at) {
    // One fleet lookup for this page, awaited before any enclosure task. Sensor, target and
    // media reads then share one service-wide four-slot semaphore; never four per channel.
    let cameras, overloaded = false;
    try { cameras = await bounded(() => readCameras(scope, rows.map(row => row.id))); } catch (_) { cameras = null; }
    const safe = async (fn, convert, code) => {
      try { return convert(await bounded(fn)); } catch (error) {
        if (error instanceof OverviewError && error.code === 'OVERVIEW_BUSY') overloaded = true;
        return { status: 'unavailable', error: { code } };
      }
    };
    const results = [];
    for (let index = 0; index < rows.length; index += 4) results.push(...await Promise.all(rows.slice(index, index + 4).map(async row => {
      const sensorPromise = row.has_sensors ? safe(() => readSensors(scope, row.id), data => sensorChannel(data, at), 'OVERVIEW_SENSORS_UNAVAILABLE') : { status: 'not_configured', source: 'pi_latest', probes: [] };
      const targetPromise = safe(() => readTargets(scope, row.id), targetChannel, 'OVERVIEW_TARGETS_UNAVAILABLE');
      const configPromise = safe(() => readConfig(scope, row.id), config => ({ config }), 'OVERVIEW_CONFIG_UNAVAILABLE');
      const baskingPromise = safe(() => readBaskingProbes(scope, row.id), list => {
        if (!Array.isArray(list)) throw new Error('Invalid basking configuration');
        return { ok: true, list };
      }, 'OVERVIEW_CONFIG_UNAVAILABLE');
      let camera = { status: 'not_configured' }, media = mediaChannel({});
      if (row.has_camera) {
        const input = cameras && Object.hasOwn(cameras, row.id) ? cameras[row.id] : null;
        try { camera = cameraChannel(input, at); } catch (_) { camera = { status: 'unavailable', error: { code: 'OVERVIEW_CAMERA_UNAVAILABLE' } }; }
        if (camera.status === 'available') {
          try { media = mediaChannel(await bounded(() => resolveMedia(scope, row.id, input))); } catch (_) { /* Original/thumbnail remain independently unavailable. */ }
        }
      }
      const sensors = await sensorPromise, configResult = await configPromise, baskingResult = await baskingPromise;
      let selection;
      try {
        if (configResult.error || baskingResult.error) throw new Error('Config unavailable');
        selection = overviewSensorSelection(configResult.config, sensors, row.id, baskingResult.list);
      } catch (_) { selection = { mode: null, selected_probe: null, mean_probes: [], status: 'unavailable', probe: null, mean: null, error: { code: 'OVERVIEW_CONFIG_UNAVAILABLE' }, ...(baskingResult.error ? { reason: 'basking_config_unavailable' } : {}) }; }
      return { terrarium: { id: row.id, name: row.name, icon: row.icon, theme: row.theme, has_live_camera: row.has_live_camera }, sensors: { ...sensors, overview: selection },
        targets: await targetPromise, camera: { ...camera, media } };
    })));
    if (overloaded) reject(503, 'OVERVIEW_BUSY');
    return results;
  }

  async function list(scope, query = {}) {
    if (requests >= 16) return { status: 503, body: { error: { code: 'OVERVIEW_BUSY' } }, retryAfter: 1 };
    requests++;
    try {
      if (!query || typeof query !== 'object' || Array.isArray(query) || Object.keys(query).some(key => !['limit', 'cursor'].includes(key))) reject(400, 'OVERVIEW_QUERY_INVALID');
      if (!scope || typeof scope.key !== 'string' || !scope.key || !['string', 'number'].includes(typeof scope.generation) || scope.generation === '' ||
          (typeof scope.generation === 'number' && !Number.isSafeInteger(scope.generation)) || typeof scope.demo !== 'boolean') reject(503, 'OVERVIEW_SCOPE_UNAVAILABLE');
      const trusted = Object.freeze({ key: scope.key, generation: scope.generation, demo: scope.demo });
      const at = now(); if (!Number.isFinite(at) || at < 0 || at > 8640000000000000) reject(503, 'OVERVIEW_UNAVAILABLE');
      let raw; try { raw = await bounded(() => listTerrariums(trusted)); } catch (_) { reject(503, 'OVERVIEW_REGISTRY_UNAVAILABLE'); }
      const rows = registryRows(raw, maxRegistry), page = pageContext(trusted, query, rows, at);
      const selected = rows.slice(page.offset, page.offset + page.limit);
      const items = selected.length ? await cards(trusted, selected, at) : [];
      if (await bounded(() => validateScope(trusted)) !== true) reject(409, 'OVERVIEW_SCOPE_CHANGED');
      return { status: 200, body: { scope: trusted.demo ? 'demo' : 'real', items, total: rows.length, timezone, checked_at: new Date(at).toISOString(),
        next_cursor: page.offset + page.limit < rows.length ? encode(page.id, page.offset + page.limit) : null } };
    } catch (error) {
      return { status: error instanceof OverviewError ? error.status : 503,
        body: { error: { code: error instanceof OverviewError ? error.code : 'OVERVIEW_UNAVAILABLE' } },
        ...(error instanceof OverviewError && error.code === 'OVERVIEW_BUSY' ? { retryAfter: 1 } : {}) };
    } finally { requests--; }
  }

  function summarySelection(config, terrariumId) {
    let selection;
    try { selection = validateOverviewSensor(config?.overviewSensor === undefined
      ? { mode: 'named', selectedProbe: null } : config.overviewSensor, terrariumId); }
    catch (_) { reject(409, 'OVERVIEW_SELECTION_CHANGED'); }
    if (selection.mode !== 'mean') reject(409, 'OVERVIEW_SELECTION_CHANGED');
    return { selection, key: overviewSensorSummaryKey(selection) };
  }

  async function freshSummarySelection(scope, terrariumId, signal) {
    if (signal?.aborted) reject(503, 'OVERVIEW_TIMEOUT');
    let config;
    try { config = await bounded(() => readConfig(scope, terrariumId)); }
    catch (error) { reject(error instanceof OverviewError ? error.status : 503, error instanceof OverviewError ? error.code : 'OVERVIEW_CONFIG_UNAVAILABLE'); }
    return summarySelection(config, terrariumId);
  }

  async function freshBaskingProbes(scope, terrariumId) {
    try {
      const list = await bounded(() => readBaskingProbes(scope, terrariumId));
      if (!Array.isArray(list)) throw new Error('Invalid basking configuration');
      return list;
    } catch (_) { reject(503, 'OVERVIEW_CONFIG_UNAVAILABLE'); }
  }

  function baskingDigest(probes, terrariumId) {
    const labels = [...new Set(probes.filter(p => p?.terrarium === terrariumId && typeof p.label === 'string').map(p => p.label))].sort();
    return crypto.createHash('sha256').update(JSON.stringify(labels)).digest('hex');
  }

  function evictSummaryCache(at) {
    for (const [key, entry] of summaryCache) if (entry.expiresAt <= at) summaryCache.delete(key);
    while (summaryCache.size > SUMMARY_CACHE_LIMIT) summaryCache.delete(summaryCache.keys().next().value);
  }

  function summaryErrorResult(error) {
    return { status: error instanceof OverviewError ? error.status : 503,
      body: { error: { code: error instanceof OverviewError ? error.code : 'OVERVIEW_SUMMARY_UNAVAILABLE' } },
      ...(error instanceof OverviewError && error.code === 'OVERVIEW_BUSY' ? { retryAfter: 1 } : {}) };
  }

  async function sensorSummary(scope, query = {}) {
    if (summaryRequests >= 16) return { status: 503, body: { error: { code: 'OVERVIEW_BUSY' } }, retryAfter: 1 };
    summaryRequests++;
    const startMs = now();
    const deadlineAt = startMs + summaryDeadlineMs;
    const requestController = new AbortController();
    let deadlineTimer;
    const deadline = new Promise((_, rejectPromise) => {
      deadlineTimer = setTimeout(() => { requestController.abort('request_deadline'); rejectPromise(new OverviewError(503, 'OVERVIEW_TIMEOUT')); }, summaryDeadlineMs);
    });
    const work = (async () => {
      try {
        if (!query || typeof query !== 'object' || Array.isArray(query) || Object.keys(query).some(key => !['terrarium', 'selection'].includes(key)) ||
            typeof query.terrarium !== 'string' || !query.terrarium || typeof query.selection !== 'string' || !/^[a-f0-9]{64}$/.test(query.selection)) reject(400, 'OVERVIEW_SUMMARY_QUERY_INVALID');
        if (!scope || typeof scope.key !== 'string' || !scope.key || !['string', 'number'].includes(typeof scope.generation) || scope.generation === '' ||
            (typeof scope.generation === 'number' && !Number.isSafeInteger(scope.generation)) || typeof scope.demo !== 'boolean') reject(503, 'OVERVIEW_SCOPE_UNAVAILABLE');
        const terrariumId = scope.id || scope.terrariumId;
        if (typeof terrariumId !== 'string' || !terrariumId || terrariumId !== query.terrarium || scope.terrariumId && scope.terrariumId !== terrariumId) reject(400, 'OVERVIEW_SCOPE_REQUIRED');
        const trusted = Object.freeze({ key: scope.key, generation: scope.generation, demo: scope.demo, id: terrariumId, terrariumId });
        if (await bounded(() => validateScope(trusted)) !== true) reject(409, 'OVERVIEW_SCOPE_CHANGED');
        let rows;
        try { rows = registryRows(await bounded(() => listTerrariums(trusted)), maxRegistry); }
        catch (error) { reject(error instanceof OverviewError ? error.status : 503, error instanceof OverviewError ? error.code : 'OVERVIEW_REGISTRY_UNAVAILABLE'); }
        if (!rows.some(row => row.id === terrariumId)) reject(404, 'OVERVIEW_TERRARIUM_UNAVAILABLE');
        const initial = await freshSummarySelection(trusted, terrariumId, requestController.signal);
        if (initial.key !== query.selection) reject(409, 'OVERVIEW_SELECTION_CHANGED');
        const baskingProbes = await freshBaskingProbes(trusted, terrariumId);
        const baskingKey = baskingDigest(baskingProbes, terrariumId);
        const key = JSON.stringify([trusted.key, trusted.generation, trusted.demo, terrariumId, initial.key,
          baskingKey, historySource, 'overview-sensor-summary-v1']);
        const nowMs = now(); evictSummaryCache(nowMs);
        const cached = summaryCache.get(key);
        if (cached && cached.expiresAt > nowMs) {
          const cachedEnd = Date.parse(cached.body?.window?.end_at);
          if (Number.isFinite(cachedEnd) && cachedEnd > nowMs) {
            summaryCache.delete(key);
          } else {
            const current = await freshSummarySelection(trusted, terrariumId, requestController.signal);
            if (current.key !== initial.key || baskingDigest(await freshBaskingProbes(trusted, terrariumId), terrariumId) !== baskingKey ||
                await bounded(() => validateScope(trusted)) !== true) reject(409, 'OVERVIEW_SELECTION_CHANGED');
            summaryCache.delete(key); summaryCache.set(key, cached);
            return { status: 200, body: cached.body };
          }
        }
        const existing = summaryInflight.get(key);
        if (existing && !existing.controller.signal.aborted) {
          const body = await existing.promise;
          const current = await freshSummarySelection(trusted, terrariumId, requestController.signal);
          if (current.key !== initial.key || baskingDigest(await freshBaskingProbes(trusted, terrariumId), terrariumId) !== baskingKey ||
              await bounded(() => validateScope(trusted)) !== true) reject(409, 'OVERVIEW_SELECTION_CHANGED');
          return { status: 200, body };
        }
        if (existing) summaryInflight.delete(key);
        const anchor = now();
        if (!Number.isFinite(anchor) || anchor < 0 || anchor > 8640000000000000) reject(503, 'OVERVIEW_UNAVAILABLE');
        const window = { start_ms: anchor - DAY_MS, end_ms: anchor, start_at: new Date(anchor - DAY_MS).toISOString(),
          end_at: new Date(anchor).toISOString(), duration_ms: DAY_MS, mode: 'rolling_24h', range: '1d', range_days: 1,
          is_rolling: false, timezone, intersecting_dates: [] };
        const controller = new AbortController();
        const cancelFromRequest = () => controller.abort();
        requestController.signal.addEventListener('abort', cancelFromRequest, { once: true });
        const operation = bounded(async () => {
          const remaining = deadlineAt - now();
          if (remaining <= 0) { controller.abort('deadline'); reject(503, 'OVERVIEW_TIMEOUT'); }
          if (await bounded(() => validateScope(trusted)) !== true) reject(409, 'OVERVIEW_SCOPE_CHANGED');
          const beforeHistory = await freshSummarySelection(trusted, terrariumId, controller.signal);
          if (beforeHistory.key !== initial.key) reject(409, 'OVERVIEW_SELECTION_CHANGED');
          if (baskingDigest(await freshBaskingProbes(trusted, terrariumId), terrariumId) !== baskingKey) reject(409, 'OVERVIEW_SELECTION_CHANGED');
          let historyResult = null;
          if (typeof readSensorHistory === 'function') {
            try { historyResult = await readSensorHistory(trusted, terrariumId, window, { signal: controller.signal }); }
            catch (err) {
              if (controller.signal.aborted) throw err;
              historyResult = null;
            }
          }
          if (controller.signal.aborted) reject(controller.signal.reason === 'scope_revoked' ? 409 : 503,
            controller.signal.reason === 'scope_revoked' ? 'OVERVIEW_SCOPE_CHANGED' : 'OVERVIEW_TIMEOUT');
          const body = await buildOverviewSensorSummary({ terrariumId, selection: initial.selection, selectionKey: initial.key,
            window, historyResult, baskingProbes, source: historySource, signal: controller.signal,
            yieldEventLoop: async () => {
              if (controller.signal.aborted) reject(controller.signal.reason === 'scope_revoked' ? 409 : 503,
                controller.signal.reason === 'scope_revoked' ? 'OVERVIEW_SCOPE_CHANGED' : 'OVERVIEW_TIMEOUT');
              await new Promise(resolve => setImmediate(resolve));
            }, batchSize: 128 });
          const after = await freshSummarySelection(trusted, terrariumId, controller.signal);
          if (after.key !== initial.key || baskingDigest(await freshBaskingProbes(trusted, terrariumId), terrariumId) !== baskingKey ||
              await bounded(() => validateScope(trusted)) !== true) reject(409, 'OVERVIEW_SELECTION_CHANGED');
          // Request cancellation forwards to this controller while the operation is active.
          // Check after the final awaited validation, then publish without another async gap.
          if (controller.signal.aborted) reject(controller.signal.reason === 'scope_revoked' ? 409 : 503,
            controller.signal.reason === 'scope_revoked' ? 'OVERVIEW_SCOPE_CHANGED' : 'OVERVIEW_TIMEOUT');
          if (body.source !== 'unavailable' && body.reason !== 'source_unavailable') {
            summaryCache.set(key, { body, scope: trusted, expiresAt: now() + SUMMARY_CACHE_TTL_MS });
            evictSummaryCache(now());
          }
          return body;
        }, { kind: 'history', timeoutMs: Math.max(1, deadlineAt - now()), onTimeout: () => controller.abort('deadline') });
        const record = { scope: trusted, controller, promise: operation };
        summaryInflight.set(key, record);
        try { return { status: 200, body: await operation }; }
        catch (error) {
          if (controller.signal.reason === 'scope_revoked') reject(409, 'OVERVIEW_SCOPE_CHANGED');
          throw error;
        }
        finally {
          requestController.signal.removeEventListener('abort', cancelFromRequest);
          if (summaryInflight.get(key) === record) summaryInflight.delete(key);
        }
      } catch (error) { return summaryErrorResult(error); }
    })();
    try { return await Promise.race([work, deadline]); }
    catch (error) { return summaryErrorResult(error); }
    finally { clearTimeout(deadlineTimer); summaryRequests--; }
  }

  function revokeScope(context) {
    if (!context || typeof context.key !== 'string') return;
    for (const [key, entry] of summaryInflight) {
      if (entry.scope.key === context.key && (context.generation === undefined || entry.scope.generation === context.generation)) {
        entry.controller.abort('scope_revoked'); summaryInflight.delete(key);
      }
    }
    for (const [key, entry] of summaryCache) {
      if (entry.scope?.key === context.key && (context.generation === undefined || entry.scope.generation === context.generation)) summaryCache.delete(key);
    }
  }

  return { list, sensorSummary, revokeScope };
}

module.exports = { createOverviewService };
