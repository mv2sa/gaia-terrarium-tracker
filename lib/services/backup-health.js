'use strict';

const { measureBackupStorage } = require('../backup-health-storage');

const SCHEDULE_UNAVAILABLE = Object.freeze({
  schedule_enabled: false, state: 'journal-unavailable', history_visibility: 'unavailable',
  config_revision: null, code: 'BACKUP_SCHEDULE_JOURNAL_UNAVAILABLE', encryption_mode: null,
  cadence: null, timezone: null, restore_fenced: false, active_run: null,
  latest_verified_cycle: null, rpo_age_seconds: null, due_day: null, next_due_day: null,
  missed_run_pending: false, retry_state: null, reconciliation_latched: null,
  last_attempt: null, recent_runs_count: 0, freshness_policy: 'informational_only_c01_undecided',
  specialized_authorities_excluded: Object.freeze(['protected_resident_profile', 'keeper_continuity'])
});
const CAMERA_DEFAULT = Object.freeze({
  state: 'not_configured', code: null, configured: false, source: 'none', checked_at: null,
  inspection_scope: 'metadata_and_hardlink_usage_not_full_readback_scrub',
  counts_as_complete_recovery_point: false, observed: null, previous_observed: null
});
const CAMERA_UNAVAILABLE = Object.freeze({
  ...CAMERA_DEFAULT, state: 'unavailable', code: 'BACKUP_CAMERA_STATUS_UNAVAILABLE'
});

function buildStorageUnavailableFallback(measuredAt) {
  const items = [
    ['care_records', 'whole_mixed_observation_files_and_enclosure_records'],
    ['media_uploads', 'uploaded_and_reference_media_in_notes_root'],
    ['media_raw_camera', 'raw_camera_frames_only_generated_timelapses_excluded'],
    ['sensor_cache', 'local_sensor_cache_not_canonical_db'],
    ['database_files', 'canonical_sensor_db_and_sidecars_lstat_only_no_db_open']
  ];
  return Object.freeze({
    measurement_unit: 'source_logical_bytes',
    allocation_note: 'logical_file_sizes_not_archive_or_hardlink_allocated_bytes',
    status: 'unavailable', measured_at: measuredAt, truncated: false,
    registry_status: 'unavailable', terrarium_count: 0,
    categories: Object.freeze(items.map(([id, attribution_note]) => ({
      id, status: 'unavailable', logical_bytes: null, file_count: null,
      omitted_entries: 0, reason: 'storage_scan_failed', attribution_note, sub_breakdown: []
    }))),
    pools: [], headroom_note: 'point_in_time_per_pool_not_summed_no_quota_or_completion_guarantee'
  });
}

function createBackupHealthService(deps) {
  const clock = deps.clock || (() => new Date().toISOString());
  const measure = deps.measureBackupStorageFn || measureBackupStorage;
  let storageScanPromise = null;

  async function safeCall(fn, fallback, ...args) {
    try {
      return typeof fn === 'function' ? await fn(...args) : fallback;
    } catch (_) {
      return fallback;
    }
  }

  async function getHealthWithRegistry({ includeCameraStatus = false, signal } = {}) {
    const schedule = await safeCall(deps.inspectScheduleStatus, SCHEDULE_UNAVAILABLE);
    const scheduledDestinationRoot = await safeCall(deps.getScheduleDestinationRoot, null);
    const cameraBackupDestRoot = await safeCall(deps.getCameraDestRoot, null);
    if (!storageScanPromise) {
      let admittedRegistry = null;
      storageScanPromise = Promise.resolve().then(async () => {
        const storage = await measure({
          ...deps, scheduledDestinationRoot, cameraBackupDestRoot, signal: deps.shutdownSignal,
          onAdmittedRegistry: registry => { admittedRegistry = registry; }
        });
        return { storage, registry: admittedRegistry };
      }).catch(() => ({ storage: buildStorageUnavailableFallback(clock()), registry: null }))
        .finally(() => { storageScanPromise = null; });
    }
    const scan = storageScanPromise;
    const cameraFn = includeCameraStatus ? deps.refreshCameraStatus : deps.getCameraStatus;
    const camera = typeof cameraFn === 'function'
      ? safeCall(cameraFn, CAMERA_UNAVAILABLE, ...(includeCameraStatus ? [{ signal }] : []))
      : Promise.resolve(CAMERA_DEFAULT);
    const [result, cameraRepository] = await Promise.all([scan, camera]);
    const health = Object.freeze({
      health_version: 1, generated_at: clock(), schedule, camera_repository: cameraRepository, storage: result.storage
    });
    return Object.freeze({ health, registry: result.registry });
  }

  async function getHealth(options) {
    return (await getHealthWithRegistry(options)).health;
  }
  return Object.freeze({ getHealth, getHealthWithRegistry });
}

module.exports = { createBackupHealthService };
