'use strict';
const { isIPv4 } = require('node:net');
const { createDemoService } = require('../services/demo');
const { createDemoScopeResolver } = require('../services/demo-scope');
const { createDemoRouter } = require('../../routes/demo');
const { createConfigRouter } = require('../../routes/config');
const { createExperimentalFeaturesService } = require('../services/experimental-features');
const { createExperimentalFeaturesRouter } = require('../../routes/experimental-features');
const { createBuzzService } = require('../services/buzz');
const { readBuzzDeliveryWatermarks } = require('../buzz-delivery');
const { createBuzzRouter } = require('../../routes/buzz');
const { canAccessMonitoring } = require('../application-authorization');
const { loadState } = require('../local-auth-store');
const { createDemoSessionGuard } = require('../keeper-ai/runtime-guards');
const { createSmartPlugSyncService } = require('../services/smart-plug-sync');
const { createSmartPlugSyncRouter } = require('../../routes/smart-plug-sync');
const { createShellyClient } = require('../smart-plug-sync/shelly-client');
const { reconcileShelly } = require('../smart-plug-sync/shelly-reconcile');
const { extractLogicalReadings } = require('../smart-plug-sync/trigger-engine');
const { ARCADIA_DEMO_ACTIVE } = require('../middleware/arcadia-scope-policy');
const { normalizeRole, ROLES } = require('../authorization');
const { createBackupOwnerAuthPorts } = require('../backup-owner-auth');

function parseBenchHostPolicy(input) {
  if (input === undefined) return { mode: 'private-lan', allowedHosts: null, valid: true };
  if (typeof input !== 'string' || input.length > 512) return { mode: 'invalid', allowedHosts: [], valid: false };
  const trimmed = input.trim();
  if (!trimmed) return { mode: 'private-lan', allowedHosts: null, valid: true };
  const parts = trimmed.split(',').map(host => host.trim());
  const hosts = [...new Set(parts)];
  const ok = parts.every(Boolean) && hosts.length <= 20 && hosts.every(host => {
    if (!isIPv4(host)) return false;
    const [a, b] = host.split('.').map(Number);
    return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
  });
  return ok ? { mode: 'allowlist', allowedHosts: hosts, valid: true }
    : { mode: 'invalid', allowedHosts: [], valid: false };
}

function readPilotBaseline(deps, id) {
  const registry = deps.registry.loadRegistry({ strict: true });
  if (!deps.registry.getAnimalTerrariums(registry).some(item => item.id === id)) return null;
  const paths = deps.registry.getTerrariumPaths(id);
  if (paths.terrariumId !== id || paths.demo === true) return null;
  return JSON.parse(deps.core.fs.readFileSync(paths.baselineJsonFile, 'utf8'));
}

function startPlugReconciliation({ lifecycle, service, admitted, logger = console,
  setIntervalFn = setInterval, clearIntervalFn = clearInterval }) {
  if (!admitted || !lifecycle?.isAccepting()) return () => {};
  let running = false;
  let stopping = false;
  let stopRequested = false;
  let rerunRequested = false;
  const drainStops = async () => {
    stopping = true;
    try {
      while (stopRequested && lifecycle.isAccepting()) {
        stopRequested = false;
        try { await lifecycle.run('smart-plug-stop', () => service.runOnce({ stopsOnly: true })); }
        catch (_) { logger.warn('[smart-plug-sync] Stop pass did not settle.'); }
      }
    } finally { stopping = false; }
  };
  const tick = urgent => {
    if (!lifecycle.isAccepting()) return;
    if (urgent === true && (running || stopping)) {
      stopRequested = true;
      if (!stopping) void drainStops();
    }
    if (running) { rerunRequested = true; return; }
    running = true;
    void lifecycle.run('smart-plug-sync', service.runOnce).catch(() => {
      logger.warn('[smart-plug-sync] Reconciliation did not settle.');
    }).finally(() => {
      running = false;
      if (rerunRequested && lifecycle.isAccepting()) {
        rerunRequested = false;
        setImmediate(tick);
      }
    });
  };
  // A previous Stop may have lost the per-plug lock to the ordinary pass.
  const handle = setIntervalFn(() => tick(true), 5000);
  lifecycle.registerProducer('smart-plug-sync', () => { rerunRequested = false; clearIntervalFn(handle); });
  tick();
  return tick;
}

function createSettingsComposition(deps, restoreBlocked, restoreEpoch = () => 0) {
  const { fs, path } = deps.core;
  const notesDir = deps.paths.NOTES_DIR;
  const experimentalFeaturesService = createExperimentalFeaturesService({ fs, path, notesDir });
  const featureEnabled = feature => {
    try { return experimentalFeaturesService.readExperimentalFeatures().features[feature] === true; }
    catch (_) { return false; }
  };
  const hostPolicy = parseBenchHostPolicy(deps.env?.SMART_PLUG_SYNC_BENCH_HOSTS);
  const client = createShellyClient(hostPolicy.mode === 'private-lan'
    ? { allowedHosts: null, allowAnyPrivateHost: true }
    : { allowedHosts: hostPolicy.allowedHosts });
  const authInService = () => deps.auth.localAuthEnabled?.() === true && !deps.restoredInstallationContext?.enabled;
  const authorizeSmartPlugOwner = req => authInService() && !req.tPaths?.demo && !req[ARCADIA_DEMO_ACTIVE] &&
    Boolean(req.auth?.session?.id) && normalizeRole(req.auth?.user?.role) === ROLES.OWNER;
  async function readPilotTelemetry(id) {
    const registry = deps.registry.loadRegistry({ strict: true });
    const terrarium = deps.registry.getAnimalTerrariums(registry).find(item => item.id === id);
    if (!terrarium || !deps.services?.sensorsService?.fetchLatest) return null;
    const latest = await deps.services.sensorsService.fetchLatest(terrarium, { format: 'v2', noCache: true, timeoutMs: 4000 });
    return extractLogicalReadings(latest);
  }
  let wakeWorker = null;
  const smartPlugSync = createSmartPlugSyncService({ fs, path, notesDir,
    timezone: deps.constants.INSTALLATION_TIMEZONE || 'Etc/UTC', available: hostPolicy.valid, hostMode: hostPolicy.mode,
    featureEnabled: () => featureEnabled('smart_plug_sync'),
    hardwareCardsEnabled: () => featureEnabled('hardware_cards'),
    canRun: authInService, connect: client.connect, reconcile: reconcileShelly,
    readTelemetry: readPilotTelemetry,
    onWakeWorker: urgent => wakeWorker?.(urgent),
    nowMs: Date.now, readBaseline: id => readPilotBaseline(deps, id),
    assertBaselineReady: tPaths => {
      // An interrupted restore must not strand an already requested stop. The locked
      // restore fence protects a bound baseline; only new bindings wait for restore.
      if (restoreBlocked()) throw Object.assign(new Error('Restore is active.'), { code: 'SMART_PLUG_SYNC_BUSY' });
      return deps.services.lifecycleService?.assertRepairClearLocked?.(tPaths);
    }
  });
  function readPushEligibleUsers() {
    if (!authInService() || typeof deps.auth?.getLocalAuthService !== 'function') {
      return { verified: false, eligibleIds: new Set() };
    }
    try {
      const auth = deps.auth.getLocalAuthService();
      if (!auth || (typeof auth.humanAuthAvailable === 'function' && auth.humanAuthAvailable() !== true) ||
          typeof auth.listAccounts !== 'function') {
        return { verified: false, eligibleIds: new Set() };
      }
      // Local Auth treats missing storage as an empty, unconfigured roster.
      // Decide from one snapshot so a second read cannot turn loss into revocation.
      const snapshot = auth.filePath ? loadState(auth.filePath) : null;
      const accounts = snapshot ? snapshot.users : auth.listAccounts();
      if (!Array.isArray(accounts) || !accounts.length) return { verified: false, eligibleIds: new Set() };
      const eligibleIds = new Set(
        accounts
          .filter(account => account && canAccessMonitoring(account, false))
          .map(account => account.id)
      );
      const retainedIds = new Set(eligibleIds);
      // Pending demotion suspends delivery, but the final Keeper retains alerts.
      // Use only the operation linked to this validated authority snapshot.
      for (const account of accounts.filter(item => item?.revocation_pending)) {
        const pending = snapshot?.operations.find(op => op.target_id === account.id &&
          ['pending_committed', 'sqlite_cleaned', 'cleanup_checkpointed'].includes(op.phase));
        if (!pending) return { verified: false, eligibleIds: new Set() };
        if (pending.action === 'demote_owner' && !account.disabled && !account.removed) retainedIds.add(account.id);
      }
      return { verified: true, eligibleIds, retainedIds };
    } catch (_) {
      return { verified: false, eligibleIds: new Set() };
    }
  }
  const buzz = createBuzzService({
    fs, path, notesDir, piClient: deps.services.piClient,
    runtimeLifecycle: deps.runtimeLifecycle,
    featureEnabled: () => authInService() && featureEnabled('monitoring_incidents'),
    readPushEligibleUsers,
    vapidSubject: deps.env?.BUZZ_VAPID_SUBJECT,
    readServerDelivery: typeof deps.machineAuthority?.service?.open === 'function'
      ? (nodeId, expectedSequences) => readBuzzDeliveryWatermarks({
        config: deps.machineAuthority.config,
        open: deps.machineAuthority.service.open,
        nodeId,
        expectedSequences
      })
      : undefined,
    loadRegistry: deps.registry?.loadRegistry,
    getTerrariumPaths: deps.registry?.getTerrariumPaths,
    timelapseDir: deps.paths?.TIMELAPSE_DIR,
    timezone: deps.constants?.INSTALLATION_TIMEZONE || 'Etc/UTC',
    hardwareCardsEnabled: () => featureEnabled('hardware_cards'),
    restoreBlocked,
    restoreEpoch
  });
  return { smartPlugSync, buzz, experimentalFeaturesService, authorizeSmartPlugOwner, authInService,
    hardwareCardsEnabled: () => featureEnabled('hardware_cards'),
    startBuzz: () => { if (authInService()) buzz.start(); },
    smartPlugTimingIdsEnabled: req => authorizeSmartPlugOwner(req) && featureEnabled('smart_plug_sync'),
    startSmartPlugSync: () => {
      wakeWorker = startPlugReconciliation({ lifecycle: deps.runtimeLifecycle, service: smartPlugSync,
        admitted: hostPolicy.valid && authInService() });
    } };
}

function mountDemoConfigRoutes(deps, registerApp) {
  const common = {
    demoNotesDir: deps.paths.DEMO_NOTES_DIR, notesDir: deps.paths.NOTES_DIR,
    localAuthEnabled: deps.auth.localAuthEnabled,
    deriveWorkspaceKey: deps.infrastructure.deriveWorkspaceKey,
    sessionWorkspaceStatus: deps.infrastructure.sessionWorkspaceStatus,
    idleTtlMs: deps.infrastructure.demoWorkspaceIdleTtlMs,
    maxBytes: deps.infrastructure.demoWorkspaceMaxBytes
  };
  const demoService = createDemoService({ ...common,
    provisionSessionWorkspace: deps.infrastructure.provisionSessionWorkspace,
    deleteSessionWorkspace: deps.infrastructure.deleteSessionWorkspace,
    buildDemoFixtures: deps.infrastructure.buildDemoFixtures,
    describeArcadiaFixtures: deps.infrastructure.describeArcadiaFixtures
  });
  const demoScopeResolver = createDemoScopeResolver({ ...common, fs: deps.core.fs,
    touchWorkspaceActivity: deps.infrastructure.touchWorkspaceActivity,
    withWorkspaceLifecycleLock: deps.infrastructure.withWorkspaceLifecycleLock,
    demoWorkspacePaths: deps.infrastructure.demoWorkspacePaths, logger: console
  });
  const ownerPorts = createBackupOwnerAuthPorts({ getLocalAuthService: deps.auth.getLocalAuthService, localAuthEnabled: deps.auth.localAuthEnabled });
  function pinGrantAuthority(req) {
    try {
      if (deps.authorizeSmartPlugOwner(req) !== true || demoScopeResolver.isActiveDemoSession(req) !== false) return null;
      const local = deps.auth.getLocalAuthService();
      if (typeof local?.enqueueAuthority !== 'function') return null;
      const actor = ownerPorts.getOwner(req);
      if (!actor || actor.userId !== req.auth?.user?.id || actor.sessionId !== req.auth?.session?.id) return null;
      const isLive = () => {
        try {
          return deps.authorizeSmartPlugOwner(req) === true && deps.auth.getLocalAuthService() === local &&
            demoScopeResolver.isActiveDemoSession(req) === false && ownerPorts.isOwnerLive(actor) === true &&
            (() => { const current = ownerPorts.getOwner(req); return current?.userId === actor.userId &&
              current?.sessionId === actor.sessionId && current?.authorityRevision === actor.authorityRevision; })();
        } catch (_) { return false; }
      };
      if (!isLive()) return null;
      return Object.freeze({ userId: actor.userId, isLive, run: fn => local.enqueueAuthority(fn) });
    } catch (_) { return null; }
  }
  registerApp(app => app.use(createDemoRouter({ ...deps.routeRuntime, service: demoService })));
  registerApp(app => app.use(createConfigRouter({ ...deps.routeRuntime, loadConfig: deps.helpers.loadConfig, saveConfig: deps.helpers.saveConfig })));
  const isActiveDemo = createDemoSessionGuard(demoScopeResolver);
  const authorizeBuzz = (req, ownerOnly) => deps.authInService() && Boolean(req.auth?.session?.id) &&
    !req.tPaths?.demo && !req[ARCADIA_DEMO_ACTIVE] && canAccessMonitoring(req.auth?.user, ownerOnly) && !isActiveDemo(req);
  registerApp(app => app.use(createBuzzRouter({ ...deps.routeRuntime, service: deps.buzz, authorizeBuzz,
    timezone: deps.constants.INSTALLATION_TIMEZONE || 'Etc/UTC' })));
  registerApp(app => app.use(createExperimentalFeaturesRouter({
    ...deps.routeRuntime,
    service: deps.experimentalFeaturesService, authorizeBuzz, withBuzzFlagMutation: deps.buzz.withFlagMutation,
    authorizeSmartPlugOwner: deps.authorizeSmartPlugOwner,
    withSmartPlugFlagMutation: deps.smartPlugSync.withFlagMutation,
    onKeeperAiFlagChanged: deps.onKeeperAiFlagChanged,
    withHardwareCardsFlagMutation: deps.smartPlugSync.withHardwareCardsFlagMutation
  })));
  registerApp(app => app.use(createSmartPlugSyncRouter({ ...deps.routeRuntime, service: deps.smartPlugSync,
    authorizeOwner: deps.authorizeSmartPlugOwner, pinGrantAuthority })));
  return { demoScopeResolver };
}

module.exports = { createSettingsComposition, mountDemoConfigRoutes };
