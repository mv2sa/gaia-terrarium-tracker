'use strict';

const express = require('express');
const Database = require('better-sqlite3');
const { createOverviewService } = require('../services/overview');
const { createTimelineService } = require('../services/timeline');
const { createMediaThumbnails } = require('../services/media-thumbnails');
const { buildDemoTPaths } = require('../services/demo-scope');
const { createOverviewRouter } = require('../../routes/overview');
const { createTimelineRouter } = require('../../routes/timeline');
const { createMediaThumbnailsRouter } = require('../../routes/media-thumbnails');
const { createTimelineIndex } = require('../timeline-index');
const { createTimelineSources } = require('../timeline-sources');
const { createMediaOriginals } = require('../media-originals');
const { createMediaReferences } = require('../media-references');
const { sendMediaOriginal } = require('../media-http');
const { createOverviewTimelineScope } = require('../overview-timeline-scope');
const { createOverviewTimelineCameras } = require('../overview-timeline-cameras');
const { createOverviewTimelineDemo } = require('../overview-timeline-demo');
const { createSummaryEnvelope } = require('../overview-summary-envelope');
const { isWithinPath } = require('../path-safety');
const { terrariumHasCameraCapability } = require('../camera-filename');
const { cameraLiveConfigExists } = require('../camera-credentials');
const { validateBaskingProbes } = require('../basking-probes');

function canonicalRoot(fs, path, value) {
  let existing = path.resolve(value);
  const missing = [];
  for (;;) {
    try { return path.join(fs.realpathSync(existing), ...missing); }
    catch (error) {
      if (error.code !== 'ENOENT') throw error;
      missing.unshift(path.basename(existing)); existing = path.dirname(existing);
    }
  }
}

function cacheParent(deps) {
  const { fs, path, os } = deps.core;
  if (!Array.isArray(deps.persistentRoots) || !deps.persistentRoots.length) throw new Error('Persistent root inventory required');
  const parent = fs.realpathSync(os.tmpdir()), prefix = 'gaia-overview-timeline-';
  for (const root of deps.persistentRoots) {
    const canonical = canonicalRoot(fs, path, root);
    const relative = path.relative(parent, canonical);
    // Parent inside a persistent root is forbidden. A persistent child whose first
    // component occupies our allocation namespace is forbidden before mkdtemp.
    if (isWithinPath(canonical, parent) || (isWithinPath(parent, canonical) && relative.split(path.sep)[0].startsWith(prefix))) {
      throw new Error('Cache allocation overlaps persistent roots');
    }
  }
  return parent;
}

function cleanupThumbnails(fs, path, root, expectedRoot, expected) {
  const descriptors = [];
  const flags = fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW;
  try {
    let parent = '/';
    for (const component of root.slice(1).split('/')) {
      const fd = fs.openSync(path.join(parent, component), flags);
      descriptors.push(fd); parent = `/proc/self/fd/${fd}`;
    }
    const pinnedRoot = fs.fstatSync(descriptors[descriptors.length - 1]);
    if (pinnedRoot.ino !== expectedRoot.ino || pinnedRoot.dev !== expectedRoot.dev) throw new Error('Cache root changed');
    const directory = path.join(parent, 'thumbnails');
    const fd = fs.openSync(directory, flags); descriptors.push(fd);
    const stat = fs.fstatSync(fd);
    if (!expected || stat.ino !== expected.ino || stat.dev !== expected.dev) throw new Error('Thumbnail directory changed');
    const pinned = `/proc/self/fd/${fd}`;
    for (const name of fs.readdirSync(pinned)) {
      if (!/^(?:camera-upload-jpeg-thumb-v1-pillow1230-[a-f0-9]{64}-[a-f0-9]{64}\.jpg|\.thumbnail-[a-f0-9]{32}\.tmp)$/.test(name)) throw new Error('Foreign cache entry');
      const file = path.join(pinned, name), item = fs.lstatSync(file);
      if (!item.isFile() || item.nlink !== 1 || item.uid !== process.getuid() || (item.mode & 0o077)) throw new Error('Foreign cache file');
      fs.unlinkSync(file);
    }
    const current = fs.lstatSync(directory);
    if (current.ino !== stat.ino || current.dev !== stat.dev) throw new Error('Thumbnail directory changed');
    fs.rmdirSync(directory); fs.rmdirSync(path.join(parent, 'index'));
  } finally { for (const fd of descriptors.reverse()) fs.closeSync(fd); }
}

function mountOverviewTimelineRoutes(deps, registerApp) {
  const { runtimeLifecycle } = deps;
  const ownedRead = operation => (...args) => runtimeLifecycle
    ? runtimeLifecycle.run('overview-source', () => operation(...args)) : operation(...args);
  const { fs, path, crypto, spawn } = deps.core;
  const now = () => Date.now(), timezone = deps.constants.INSTALLATION_TIMEZONE || 'UTC';
  const scopes = createOverviewTimelineScope({ ...deps, fs, path, crypto, now, buildDemoTPaths,
    restoreBlocked: deps.restoreBlocked || (() => true) });
  const originals = createMediaOriginals({ fs, path });
  const cameras = createOverviewTimelineCameras({ fs, path, root: deps.paths.TIMELAPSE_DIR, scope: scopes, originals });
  const demo = createOverviewTimelineDemo({ fs, path, originals, now });
  const mediaService = deps.protectedResidentProfileGroup?.mediaService;
  const mediaUnavailable = (code = 'MEDIA_NOT_FOUND') => Object.assign(new Error('Media unavailable.'), { code });
  // The generic media layer already rejects a demo scope and guarantees a non-empty string
  // relativePath for `resident_reference`, so this adapter only has to enforce the canonical slot
  // shape and delegate to the trusted resolver.
  const resolveResidentReference = (context, reference) => {
    if (!mediaService || typeof mediaService.referenceFor !== 'function') throw mediaUnavailable();
    const relative = reference?.relativePath;
    const match = /^residents\/([^/]+)\/([^/]+)\.jpg$/.exec(relative);
    if (!match) throw mediaUnavailable();
    const [, residentId, slot] = match;
    const ref = mediaService.referenceFor({ terrariumId: context.id, residentId, slot });
    if (!ref) throw mediaUnavailable();
    return { root: ref.root, relativePath: ref.relativePath, identity: ref.identity };
  };
  const references = createMediaReferences({ path, originals, now, resolveScope: scope => scopes.hydrate(scope),
    validateScope: scope => scopes.validate(scope), resolveCamera: cameras.resolve, resolveDemoAsset: demo.asset,
    resolveResidentReference });
  let index, thumbnails, cacheRoot, thumbnailIdentity;
  try {
    const parent = cacheParent(deps);
    cacheRoot = fs.mkdtempSync(path.join(parent, 'gaia-overview-timeline-'));
    fs.chmodSync(cacheRoot, 0o700);
    for (const name of ['index', 'thumbnails']) fs.mkdirSync(path.join(cacheRoot, name), { mode: 0o700 });
    thumbnailIdentity = fs.lstatSync(path.join(cacheRoot, 'thumbnails'));
    const sources = createTimelineSources({ fs, path, openOriginal: originals, timezone, now,
      readCameraFrames: async function* (context) {
        for await (const frame of cameras.frames(context, context.query)) if (frame.ownerId === context.id) {
          if (frame.status === 'unavailable') throw new Error('Camera source unavailable');
          yield frame;
        }
      },
      readDemoFrames: demo.frames,
      makeMedia: (scope, ref) => references.issue({ ...scope, id: scope.terrariumId }, ref),
      resolveResidents: scope => {
        const lifecycle = deps.services?.lifecycleService;
        if (!lifecycle || typeof lifecycle.load !== 'function') {
          throw new Error('Lifecycle service unavailable');
        }
        const context = scopes.hydrate(scope);
        const authority = lifecycle.load(context.tPaths);
        if (!authority || !Array.isArray(authority.residents)) {
          throw new Error('Resident authority unavailable');
        }
        const map = new Map(authority.residents.map(r => [r.id, {
          id: r.id,
          name: typeof r.name === 'string' ? r.name : null,
          context_epoch: authority.context_epoch,
          archived: r.active === false
        }]));
        return residentId => map.get(residentId) || { id: residentId ?? null, name: null, archived: false };
      }
    });
    const sourceReaders = Object.fromEntries(['camera', 'upload', 'note'].map(type => [type, async function* (scope, options) {
      const context = { ...scopes.hydrate(scope), query: options.query, signal: options.signal };
      yield* sources[type](context, options);
      if (!scopes.validate(scope)) throw new Error('Scope changed');
    }]));
    index = createTimelineIndex({ fs, path, Database, cacheRoot: path.join(cacheRoot, 'index'), sourceReaders, now, runtimeLifecycle });
    thumbnails = createMediaThumbnails({ fs, path, spawn, cacheRoot: path.join(cacheRoot, 'thumbnails'), now, runtimeLifecycle });
  } catch (_) {
    index?.close(); index = null;
    thumbnails = { getThumbnail: async ({ source }) => { source.close(); return { state: 'failed' }; } };
  }
  const unavailable = () => ({ status: 503, body: { state: 'unavailable', code: 'TIMELINE_CACHE_UNAVAILABLE' } });
  const timeline = createTimelineService({ index: index || { ensureSnapshot: unavailable, readPage: unavailable, invalidateScope: unavailable }, now, timezone, validateScope: scopes.validate, runtimeLifecycle });
  const checkLiveCamera = id => {
    try {
      const checker = deps.cameras?.cameraLiveConfigExists || deps.cameraLiveConfigExists;
      if (typeof checker === 'function') return Boolean(checker(id));
      if (deps.cameras?.authDir) return Boolean(cameraLiveConfigExists({ authDir: deps.cameras.authDir, terrariumId: id, fs, path }));
      return false;
    } catch (_) {
      return false;
    }
  };
  const sensorsService = deps.services.sensorsService;
  const overview = createOverviewService({ now, timezone, validateScope: scopes.validate,
    readConfig: (scope, id) => deps.helpers.loadConfig(scopes.hydrate({ ...scope, id }).tPaths, { strict: true }),
    readBaskingProbes: (scope, id) => {
      const context = scopes.hydrate({ ...scope, id });
      try {
        const baseline = JSON.parse(fs.readFileSync(context.tPaths.baselineJsonFile, 'utf8'));
        return baseline.baskingProbes === undefined ? [] : validateBaskingProbes(baseline.baskingProbes, id);
      }
      catch (error) { if (error.code === 'ENOENT') return []; throw error; }
    },
    listTerrariums: scope => scopes.current(scope).raw.terrariums.map(row => ({ ...row,
      role: deps.registry.isReferenceZone(row) ? 'reference' : row.role,
      has_camera: scope.demo ? row.has_camera !== false : terrariumHasCameraCapability(row),
      has_live_camera: Boolean(!scope.demo && checkLiveCamera(row.id)),
      has_sensors: row.has_sensors !== false })),
    readSensors: ownedRead((scope, id) => {
      const context = scopes.hydrate({ ...scope, id });
      return context.demo ? demo.sensors(context) : deps.services.sensorsService.fetchLatest(context.terrarium, { format: 'v2', timeoutMs: 4000 });
    }),
    historySource: sensorsService?.historySource || 'unavailable',
    readSensorHistory: ownedRead(async (scope, id, window, { signal }) => {
      if (!sensorsService || typeof sensorsService.loadSensorHistoryWindow !== 'function') throw new Error('Sensor history unavailable');
      const context = scopes.hydrate({ ...scope, id });
      const resolver = sensorsService.trendWindowResolver;
      const civilDate = at => typeof resolver?.civilDate === 'function' ? resolver.civilDate(at) : new Date(at).toISOString().slice(0, 10);
      const civilStart = civilDate(window.start_ms), civilEnd = civilDate(window.end_ms - 1);
      const intersecting = typeof sensorsService.dateLabelsBetween === 'function'
        ? sensorsService.dateLabelsBetween(new Date(window.start_ms), new Date(window.end_ms - 1))
        : [...new Set([civilStart, civilEnd])];
      const explicitWindow = { ...window, civil_start_date: civilStart, civil_end_date: civilEnd,
        intersecting_dates: intersecting, include_end_boundary: false };
      const yieldEventLoop = async () => {
        if (signal?.aborted) throw Object.assign(new Error('Summary cancelled'), { code: 'SENSOR_HISTORY_CANCELLED' });
        await new Promise(resolve => setImmediate(resolve));
      };
      const envelope = createSummaryEnvelope();
      return sensorsService.loadSensorHistoryWindow({ window: explicitWindow, tPaths: context.tPaths,
        referenceZoneId: null, isReferenceZone: terrarium => terrarium?.role === 'reference',
        includeReference: false, includeEndBoundary: true, signal, preserveEvidence: true, onProgress: () => {}, yieldEventLoop,
        chunkTimeoutMs: 0, summary: true, envelope });
    }),
    readTargets: (scope, id) => {
      const context = scopes.hydrate({ ...scope, id });
      let baseline;
      try { baseline = JSON.parse(fs.readFileSync(context.tPaths.baselineJsonFile, 'utf8')); }
      catch (error) { if (error.code === 'ENOENT') return null; throw error; }
      return deps.services.careService.sanitizeEnvironmentTargets(baseline.environment_targets || {});
    },
    readCameras: ownedRead(async (scope, ids) => scope.demo
      ? Object.fromEntries(await Promise.all(ids.map(async id => {
        try { return [id, await demo.latest(scopes.hydrate({ ...scope, id }))]; }
        catch (_) { return [id, { status: 'unavailable' }]; }
      })))
      : cameras.latest(scope, ids)),
    resolveMedia: (scope, id, frame) => {
      const ref = references.issue({ ...scope, id }, { kind: scope.demo ? 'demo_asset' : 'camera', relativePath: frame.relativePath, identity: frame.identity });
      return { id: ref.id, originalUrl: ref.original_url, thumbnailUrl: ref.thumbnail_url };
     } });
  if (runtimeLifecycle) {
    for (const name of ['list', 'sensorSummary']) {
      const operation = overview[name];
      overview[name] = (...args) => runtimeLifecycle.run('overview-reader', () => operation(...args));
    }
  }
  const controllers = new Set(), pending = new Set();
  let closed = false;
  const thumbnailService = { getThumbnail(args) {
    if (closed) { args.source.close(); return Promise.resolve({ state: 'failed' }); }
    const controller = new AbortController(); controllers.add(controller);
    const abort = () => controller.abort(); args.signal?.addEventListener('abort', abort, { once: true });
    if (args.signal?.aborted) controller.abort();
    const operation = thumbnails.getThumbnail({ ...args, signal: controller.signal }).finally(() => {
      controllers.delete(controller); args.signal?.removeEventListener('abort', abort);
      pending.delete(operation);
    });
    pending.add(operation); return operation;
  } };
  scopes.onRevoke(context => {
    for (const controller of controllers) controller.abort();
    overview.revokeScope(context);
    for (const row of context.raw.terrariums) {
      index?.invalidateScope({ key: context.key, generation: context.generation, terrariumId: row.id }, { hard: true });
      references.invalidateScope({ key: context.key, id: row.id });
    }
  });
  registerApp(app => {
    app.use((req, res, next) => {
      const url = req.path;
      res.once('finish', () => {
        if (res.statusCode < 200 || res.statusCode >= 300) return;
        if (url === '/api/auth/logout') scopes.logout(req);
        if (req.method === 'GET' || req.method === 'HEAD') return;
        if (/^\/api\/(terrariums|demo)(\/|$)/.test(url)) scopes.revokeAll();
        else if (/^\/api\/(upload|uploads|caretaker-note|baseline|resident-notes|residents|care-profiles)(\/|$)/.test(url)) {
          try {
            const scope = scopes.request(req);
            index?.invalidateScope(scope, { hard: false });
            if (/^\/api\/(baseline|residents|care-profiles)(\/|$)/.test(url)) overview.revokeScope(scope);
          } catch (_) {}
        }
      });
      next();
    });
    app.use(createOverviewRouter({ ...deps.routeRuntime, express, overviewService: overview,
      resolveScope: req => scopes.request(req, true),
      resolveSummaryScope: req => {
        try {
          return scopes.request(req, false);
        } catch (_error) {
          try {
            const fleetContext = scopes.request(req, true);
            const current = scopes.current(fleetContext);
            const id = req.query?.terrarium;
            if (id && current?.raw?.terrariums && !current.raw.terrariums.some(row => row.id === id && row.role !== 'reference')) {
              const notFound = new Error('Overview terrarium unavailable');
              notFound.status = 404;
              notFound.code = 'OVERVIEW_TERRARIUM_UNAVAILABLE';
              throw notFound;
            }
          } catch (inner) {
            if (inner.status === 404) throw inner;
          }
          const unavailable = new Error('Overview summary scope unavailable');
          unavailable.status = 503;
          unavailable.code = 'OVERVIEW_SUMMARY_UNAVAILABLE';
          throw unavailable;
        }
      } }));
    app.use(createTimelineRouter({ ...deps.routeRuntime, express, timelineService: timeline, resolveScope: req => scopes.request(req) }));
    app.use(createMediaThumbnailsRouter({ ...deps.routeRuntime, express, references, thumbnails: thumbnailService, resolveScope: req => scopes.request(req), sendMediaOriginal }));
  });
  const cacheIdentity = cacheRoot && fs.existsSync(cacheRoot) ? fs.lstatSync(cacheRoot) : null;
  async function close() {
     closed = true; scopes.close();
    await Promise.allSettled([...pending]);
    if (index && index.close().status !== 200) return { status: 503 };
    if (!cacheIdentity || !fs.existsSync(cacheRoot)) return { status: 200 };
    const current = fs.lstatSync(cacheRoot);
    if (!current.isDirectory() || current.isSymbolicLink() || current.ino !== cacheIdentity.ino || current.dev !== cacheIdentity.dev) return { status: 503 };
    try {
      cleanupThumbnails(fs, path, cacheRoot, cacheIdentity, thumbnailIdentity);
      fs.rmdirSync(cacheRoot);
      return { status: 200 };
    } catch (_) { return { status: 503 }; }
  }
  runtimeLifecycle?.registerResource('overview-timeline', close);
  return { scopes, references, originals, overview, timeline, cacheRoot, close };
}
module.exports = { mountOverviewTimelineRoutes };
