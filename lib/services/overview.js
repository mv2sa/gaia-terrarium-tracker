'use strict';

const crypto = require('crypto');
const { sensorChannel, targetChannel, cameraChannel, mediaChannel } = require('../overview-channels');
const { overviewSensorSelection } = require('../overview-sensor-selection');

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

function createOverviewService({ listTerrariums, readSensors, readTargets, readCameras, resolveMedia, readConfig = () => ({}), now, timezone, limits = {}, validateScope = () => true } = {}) {
  for (const dependency of [listTerrariums, readSensors, readTargets, readCameras, resolveMedia, readConfig, now]) {
    if (typeof dependency !== 'function') throw new TypeError('Overview dependencies must be explicit functions');
  }
  if (typeof timezone !== 'string' || !timezone) throw new TypeError('Overview timezone is required');
  new Intl.DateTimeFormat('en', { timeZone: timezone });
  const maxRegistry = limits.maxRegistry ?? 10000, timeoutMs = limits.timeoutMs ?? 5000;
  if (!Number.isInteger(maxRegistry) || maxRegistry < 1 || maxRegistry > 10000 || !Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 5000 ||
      typeof validateScope !== 'function' || Object.keys(limits).some(key => !['maxRegistry', 'timeoutMs'].includes(key))) throw new TypeError('Invalid overview limits');
  const secret = crypto.randomBytes(32), snapshots = new Map();
  let active = 0, requests = 0;
  const queue = [];
  function bounded(fn) {
    if (queue.length >= 64) return Promise.reject(new OverviewError(503, 'OVERVIEW_BUSY'));
    return new Promise((resolve, rejectPromise) => {
      const timer = setTimeout(() => {
        const index = queue.indexOf(start); if (index !== -1) queue.splice(index, 1);
        rejectPromise(new OverviewError(503, 'OVERVIEW_TIMEOUT'));
      }, timeoutMs);
      function start() {
        active++;
        Promise.resolve().then(fn).then(resolve, rejectPromise).finally(() => {
          clearTimeout(timer); active--;
          const next = queue.shift(); if (next) next();
        });
      }
      if (active < 4) start(); else queue.push(start);
    });
  }
  const sign = value => crypto.createHmac('sha256', secret).update(value).digest('base64url');
  const encode = (id, offset) => { const value = `${id}.${offset}`; return `${value}.${sign(value)}`; };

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
      let camera = { status: 'not_configured' }, media = mediaChannel({});
      if (row.has_camera) {
        const input = cameras && Object.hasOwn(cameras, row.id) ? cameras[row.id] : null;
        try { camera = cameraChannel(input, at); } catch (_) { camera = { status: 'unavailable', error: { code: 'OVERVIEW_CAMERA_UNAVAILABLE' } }; }
        if (camera.status === 'available') {
          try { media = mediaChannel(await bounded(() => resolveMedia(scope, row.id, input))); } catch (_) { /* Original/thumbnail remain independently unavailable. */ }
        }
      }
      const sensors = await sensorPromise, configResult = await configPromise;
      let selection;
      try {
        if (configResult.error) throw new Error('Config unavailable');
        selection = overviewSensorSelection(configResult.config, sensors, row.id);
      } catch (_) { selection = { mode: null, selected_probe: null, mean_probes: [], status: 'unavailable', probe: null, mean: null, error: { code: 'OVERVIEW_CONFIG_UNAVAILABLE' } }; }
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
  return { list };
}

module.exports = { createOverviewService };
