'use strict';

const { cameraOwnershipConfiguration } = require('../camera-filename');
const { cameraFreshness } = require('../camera-freshness');
const { CAMERA_STALE_MS } = require('../fleet-review-rules');
const { createSummaryEnvelope } = require('../overview-summary-envelope');
const { canAccessMonitoring } = require('../application-authorization');
const { createDemoSessionGuard } = require('../keeper-ai/runtime-guards');
const { ARCADIA_DEMO_ACTIVE } = require('../middleware/arcadia-scope-policy');

function strictTerrariumPaths(deps, id) {
  const registry = deps.registry.loadRegistry({ strict: true });
  const exists = deps.registry.getRegistryTerrariums(registry).some(row => row?.id === id);
  const tPaths = exists && deps.registry.getTerrariumPaths(id);
  if (!tPaths || tPaths.terrariumId !== id || tPaths.demo === true) {
    throw Object.assign(new Error('Terrarium scope changed.'), { code: 'FLEET_REVIEW_SCOPE_CHANGED' });
  }
  return tPaths;
}

function historyReader(deps) {
  const sensors = deps.services.sensorsService;
  return async (terrarium, window, { signal }) => {
    if (typeof sensors?.loadSensorHistoryWindow !== 'function') throw new Error('Sensor history unavailable');
    const resolver = sensors.trendWindowResolver;
    const civilDate = at => typeof resolver?.civilDate === 'function' ? resolver.civilDate(at) : new Date(at).toISOString().slice(0, 10);
    const civilStart = civilDate(window.start_ms), civilEnd = civilDate(window.end_ms - 1);
    const intersecting = typeof sensors.dateLabelsBetween === 'function'
      ? sensors.dateLabelsBetween(new Date(window.start_ms), new Date(window.end_ms - 1))
      : [...new Set([civilStart, civilEnd])];
    const explicitWindow = { ...window, start_at: window.start_at || new Date(window.start_ms).toISOString(),
      end_at: window.end_at || new Date(window.end_ms).toISOString(), civil_start_date: civilStart, civil_end_date: civilEnd,
      intersecting_dates: intersecting, include_end_boundary: false };
    const yieldEventLoop = async () => {
      if (signal?.aborted) throw Object.assign(new Error('Summary cancelled'), { code: 'SENSOR_HISTORY_CANCELLED' });
      await new Promise(resolve => setImmediate(resolve));
    };
    return sensors.loadSensorHistoryWindow({ window: explicitWindow, tPaths: strictTerrariumPaths(deps, terrarium.id),
      referenceZoneId: null, isReferenceZone: row => row?.role === 'reference', includeReference: false,
      includeEndBoundary: true, signal, preserveEvidence: true, onProgress: () => {}, yieldEventLoop,
      chunkTimeoutMs: 0, summary: true, envelope: createSummaryEnvelope() });
  };
}

function mountFleetReviewRoutes(deps, registerApp) {
  const { fs, path, crypto } = deps.core;
  const cameraOwners = registry => deps.registry.getRegistryTerrariums(registry)
    .filter(item => item && item.role !== 'reference' && !deps.registry.isReferenceZone(item) &&
      (item.has_camera !== false || Boolean(String(item.camera_prefix || '').trim())))
    .map(item => ({ id: item.id, cameraPrefix: String(item.camera_prefix || '').trim() || null }));
  const listTerrariums = () => {
    const registry = deps.registry.loadRegistry({ strict: true });
    const owners = new Set(cameraOwners(registry).map(owner => owner.id));
    return deps.registry.getRegistryTerrariums(registry).map(row => ({ ...row,
      role: deps.registry.isReferenceZone(row) ? 'reference' : row.role,
      has_sensors: row.has_sensors !== false, has_camera: owners.has(row.id) }));
  };
  const registryVersion = () => JSON.stringify(listTerrariums().map(row =>
    [row.id, row.role || null, row.has_sensors, row.has_camera, row.camera_prefix || null])
    .sort((a, b) => String(a[0]).localeCompare(String(b[0]))));
  const readCameras = async (ids, { signal } = {}) => {
    const owners = cameraOwners(deps.registry.loadRegistry({ strict: true }));
    const config = cameraOwnershipConfiguration(owners);
    const results = {}, targets = [];
    for (const id of ids) {
      const owner = owners.find(item => item.id === id);
      if (!owner || config.ambiguousOwnerIds?.includes(id)) results[id] = { status: 'unavailable' };
      else targets.push(owner);
    }
    const freshness = (target, findLatestImage) => {
      try {
        const result = cameraFreshness({ findLatestImage, fs, cameraPrefix: target.cameraPrefix,
          cameraOwners: owners, freshMs: CAMERA_STALE_MS, now: Date.now() });
        return { status: result.status, mtimeMs: result.lastFrameAtMs };
      } catch (_) { return { status: 'unavailable' }; }
    };
    if (typeof deps.timelapse.findLatestImagesAsync === 'function') {
      try {
        const { pathsById, errorsById, aborted } = await deps.timelapse.findLatestImagesAsync(targets, { strict: true, cameraOwners: owners, signal });
        for (const target of targets) results[target.id] = errorsById.has(target.id) || (aborted && !pathsById.has(target.id))
          ? { status: 'unavailable' } : freshness(target, () => pathsById.get(target.id) ?? null);
      } catch (_) { for (const target of targets) results[target.id] = { status: 'unavailable' }; }
    } else {
      for (const target of targets) {
        results[target.id] = signal?.aborted ? { status: 'unavailable' } : freshness(target, deps.timelapse.findLatestImage);
        await new Promise(resolve => setImmediate(resolve));
      }
    }
    return results;
  };
  const service = deps.createFleetReviewService({ fs, path, crypto, notesDir: deps.paths.NOTES_DIR,
    timezone: deps.services.sensorsService?.trendWindowResolver?.getTimezone?.() ||
      deps.constants.INSTALLATION_TIMEZONE || 'Etc/UTC', listTerrariums, readCameras, registryVersion,
    readBaseline: id => {
      try { return JSON.parse(fs.readFileSync(strictTerrariumPaths(deps, id).baselineJsonFile, 'utf8')); }
      catch (error) { if (error.code === 'ENOENT') return null; throw error; }
    },
    readConfig: id => deps.helpers.loadConfig(strictTerrariumPaths(deps, id), { strict: true }),
    readSensors: (terrarium, opts) => deps.services.sensorsService.fetchLatest(
      terrarium,
      opts?.signal ? { format: 'v2', timeoutMs: 4000, signal: opts.signal } : { format: 'v2', timeoutMs: 4000 }
    ),
    readSensorHistory: historyReader(deps),
    readBuzzSnapshot: () => { try { return deps.buzz.snapshot(); } catch (_) { return null; } },
    hardwareCardsEnabled: deps.hardwareCardsEnabled, restoreBlocked: deps.restoreBlocked,
    restoredMode: () => Boolean(deps.restoredInstallationContext?.enabled) });
  const isActiveDemo = createDemoSessionGuard(deps.demoScopeResolver);
  const isDemoRequest = req => Boolean(req.tPaths?.demo || req[ARCADIA_DEMO_ACTIVE] || isActiveDemo(req));
  const authorizeReviewWrite = req => deps.auth.localAuthEnabled?.() === true && !isDemoRequest(req) &&
    Boolean(req.auth?.session?.id) && canAccessMonitoring(req.auth?.user, false);
  registerApp(app => app.use(deps.createFleetReviewRouter({ ...deps.routeRuntime, service, isDemoRequest,
    authorizeReviewWrite, localAuthEnabled: deps.auth.localAuthEnabled })));
  return service;
}

module.exports = { mountFleetReviewRoutes };
