'use strict';

const {
  CATEGORY_IDS,
  AVAILABLE_CATEGORY_IDS
} = require('../../lib/backup-v2-categories');
const {
  MAX_TOTAL_ENTRIES,
  MAX_FILE_BYTES,
  MAX_TOTAL_BYTES
} = require('../../lib/backup-manifest-v2-validation');
const {
  probePathCapacity,
  estimateSelectionDemand,
  resolveProcessIdentity
} = require('../../lib/backup-capacity-preflight');

const CATEGORY_LABELS = Object.freeze({
  core: 'Enclosure records',
  observations: 'Observations',
  reports: 'Historical reports',
  uploads: 'Uploaded photos',
  sensor_cache: 'Sensor cache',
  sensor_authority: 'Canonical sensor history'
});

// `options.sensor_authority_available` is supplied by composition only when the reviewed
// capability flag is enabled AND a fully operational trusted recovery port was assembled. It never
// widens which categories exist (CATEGORY_IDS stays closed); it only marks the reserved
// `sensor_authority` category as selectable on this specific deployment. An unset/false value
// keeps the previous v2-pr-a behavior exactly.
function getBackupExportOptions(registry = {}, options = {}) {
  const safeRegistry = registry && typeof registry === 'object' ? registry : {};
  const registeredTerrariums = Array.isArray(safeRegistry.terrariums) ? safeRegistry.terrariums : [];
  const terrariums = registeredTerrariums
    .filter(t => t && typeof t.id === 'string' && t.id.trim())
    .map(t => ({
      id: t.id,
      name: t.name || t.id,
      role: t.role || 'animal'
    }));

  const availableSet = new Set(AVAILABLE_CATEGORY_IDS);
  if (options.sensor_authority_available === true) availableSet.add('sensor_authority');

  const categories = CATEGORY_IDS.map(id => {
    const isCore = id === 'core';
    const isAvailable = availableSet.has(id);
    const item = {
      id,
      label: CATEGORY_LABELS[id],
      mandatory: isCore,
      available: isAvailable,
      selected_by_default: isAvailable
    };
    if (!isAvailable) {
      item.reason = 'not-available-in-v2-pr-a';
    }
    return item;
  });

  let capacity;
  if (options.admittedCapacity) {
    capacity = options.admittedCapacity;
  } else if (typeof options.exportStagingDir === 'string' && options.exportStagingDir.trim()) {
    const probe = probePathCapacity(options.exportStagingDir, {
      fs: options.fs,
      clock: options.clock,
      effectiveUid: options.effectiveUid
    });
    capacity = {
      status: probe.status,
      available_bytes: probe.available_bytes,
      identity: probe.identity,
      target_state: probe.target_state,
      provisional: probe.provisional,
      destination_ready: probe.destination_ready,
      checked_at: probe.checked_at,
      demand: estimateSelectionDemand(null),
      ...(probe.reason ? { reason: probe.reason } : {})
    };
  } else {
    const checkedAt = typeof options.clock === 'function' ? options.clock() : new Date().toISOString();
    const identity = resolveProcessIdentity(options.effectiveUid);
    capacity = {
      status: 'unknown',
      available_bytes: null,
      identity,
      target_state: 'unsupported',
      provisional: false,
      destination_ready: false,
      checked_at: checkedAt,
      reason: 'Export staging directory not configured',
      demand: estimateSelectionDemand(null)
    };
  }

  return {
    format_version: 2,
    terrariums,
    categories,
    limits: {
      max_entries: MAX_TOTAL_ENTRIES,
      max_entry_bytes: MAX_FILE_BYTES,
      max_total_bytes: MAX_TOTAL_BYTES
    },
    capacity
  };
}

function parseBackupExportOptionsQuery(query = {}) {
  const health = query.include_health;
  const camera = query.include_camera_status;
  if ((health !== undefined && health !== '1') ||
      (camera !== undefined && camera !== '1') ||
      (camera === '1' && health !== '1')) {
    return { ok: false, status: 400, code: 'BACKUP_HEALTH_QUERY_INVALID', error: 'Invalid backup health query parameter.' };
  }
  return { ok: true, includeHealth: health === '1', includeCameraStatus: camera === '1' };
}

function deriveOptInStagingCapacity(storage, clock, effectiveUid) {
  const checkedAt = storage?.measured_at || clock();
  const pool = Array.isArray(storage?.pools)
    ? storage.pools.find(item => Array.isArray(item.roles) && item.roles.includes('export_staging'))
    : null;
  if (!pool || pool.available_bytes === null || pool.status === 'unavailable' || pool.status === 'divergent') {
    return {
      status: 'unknown',
      available_bytes: null,
      identity: pool?.process_identity || resolveProcessIdentity(effectiveUid),
      target_state: 'unsupported',
      provisional: false,
      destination_ready: false,
      checked_at: checkedAt,
      demand: estimateSelectionDemand(null),
      reason: pool?.reason || 'Export staging headroom is unavailable'
    };
  }
  return {
    status: 'advisory',
    available_bytes: pool.available_bytes,
    identity: pool.process_identity || resolveProcessIdentity(effectiveUid),
    target_state: pool.provisional ? 'missing_target' : 'ready',
    provisional: Boolean(pool.provisional),
    destination_ready: !pool.provisional,
    checked_at: checkedAt,
    demand: estimateSelectionDemand(null),
    ...(pool.reason ? { reason: pool.reason } : {})
  };
}

function createBackupExportOptionsHandler({
  loadRegistry,
  sensorAuthorityAvailable,
  exportStagingDir,
  fs,
  dateFactory,
  effectiveUid,
  backupHealth,
  authorizeBackupHealth
}) {
  return async (req, res, next) => {
    try {
      res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
      const parsed = parseBackupExportOptionsQuery(req.query);
      if (!parsed.ok) {
        return res.status(parsed.status).json({ error: parsed.error, code: parsed.code });
      }
      if (parsed.includeHealth) {
        if (typeof authorizeBackupHealth !== 'function') {
          return res.status(403).json({ error: 'Owner authorization is required.', code: 'OWNER_AUTHORITY_REQUIRED' });
        }
        const decision = await authorizeBackupHealth(req);
        if (!decision || decision.ok !== true) {
          return res.status(decision?.status || 403).json({
            error: decision?.error || 'Owner authorization is required.', code: decision?.code || 'OWNER_AUTHORITY_REQUIRED'
          });
        }
        if (!backupHealth || (typeof backupHealth.getHealth !== 'function' &&
            typeof backupHealth.getHealthWithRegistry !== 'function')) {
          return res.status(503).json({ error: 'Backup health inspection is unavailable.', code: 'BACKUP_HEALTH_UNAVAILABLE' });
        }
      }
      const exportOptions = {
        sensor_authority_available: sensorAuthorityAvailable,
        exportStagingDir,
        fs,
        clock: () => dateFactory().toISOString(),
        ...(effectiveUid ? { effectiveUid } : {})
      };
      if (!parsed.includeHealth) {
        return res.json(getBackupExportOptions(loadRegistry(), exportOptions));
      }
      const controller = new AbortController();
      const onClose = () => { if (!res.writableEnded) controller.abort(); };
      res.on?.('close', onClose);
      try {
        const request = {
          includeCameraStatus: parsed.includeCameraStatus,
          signal: controller.signal
        };
        const result = typeof backupHealth.getHealthWithRegistry === 'function'
          ? await backupHealth.getHealthWithRegistry(request)
          : { health: await backupHealth.getHealth(request), registry: null };
        if (res.headersSent) return undefined;
        const admittedCapacity = deriveOptInStagingCapacity(result.health?.storage, exportOptions.clock, effectiveUid);
        return res.json({
          ...getBackupExportOptions(result.registry || {}, { ...exportOptions, admittedCapacity }),
          health: result.health
        });
      } finally {
        res.off?.('close', onClose);
      }
    } catch (error) {
      return next(error);
    }
  };
}

module.exports = {
  CATEGORY_LABELS,
  getBackupExportOptions,
  parseBackupExportOptionsQuery,
  createBackupExportOptionsHandler
};
