import { latestBackupKeyExport } from './owner-workflow-contract.js';

const DECIMAL_BYTES = /^\d+$/;
const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;
const SAFE_TOKEN = /^[a-z0-9_-]{1,64}$/i;
const BYTE_UNITS = Object.freeze(['B', 'KiB', 'MiB', 'GiB', 'TiB', 'PiB']);
const KIB = 1024n;

const SCHEDULE_STATES = new Set([
  'ready', 'disabled', 'invalid-configuration', 'unprotected', 'running',
  'failed', 'reconciliation-required', 'restore-fenced', 'journal-unavailable'
]);

const HISTORY_VISIBILITIES = new Set([
  'inspected', 'not_inspected_when_disabled', 'not_inspected_config_invalid', 'unavailable'
]);

const CAMERA_SOURCES = new Set(['standalone_config', 'schedule_config', 'none']);

const CAMERA_STATES = new Set([
  'not_configured', 'invalid_configuration', 'disabled_restored_mode',
  'idle', 'ok', 'attention', 'unavailable'
]);

const STORAGE_STATUSES = new Set(['complete', 'partial', 'unavailable']);
const REGISTRY_STATUSES = new Set(['ok', 'empty', 'unavailable']);
const CATEGORY_IDS = new Set([
  'care_records', 'media_uploads', 'media_raw_camera', 'sensor_cache', 'database_files'
]);
const CATEGORY_STATUSES = new Set(['ok', 'empty', 'missing', 'partial', 'unavailable']);

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function isNullableString(value) {
  return value === null || typeof value === 'string';
}

function isNonNegInt(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

function isNonNegNumberOrNull(value) {
  return value === null || (typeof value === 'number' && Number.isFinite(value) && value >= 0);
}

function invalidHealth(detail) {
  const error = new Error(detail || 'Backup health and storage data could not be verified. Refresh before acting on it.');
  error.code = 'BACKUP_HEALTH_INVALID_PAYLOAD';
  error.safeCopy = true;
  return error;
}

function validateDecimalBytes(value, fieldName, { allowNull = true, allowSafeInt = false } = {}) {
  if (value === null) {
    if (allowNull) return null;
    throw invalidHealth(`Backup health field ${fieldName} cannot be null.`);
  }
  if (typeof value === 'string' && DECIMAL_BYTES.test(value)) return value;
  if (allowSafeInt && isNonNegInt(value)) return String(value);
  throw invalidHealth(`Backup health field ${fieldName} has an invalid byte value.`);
}

function validateStringArray(value, fieldName) {
  if (!Array.isArray(value) || value.length > 128) {
    throw invalidHealth(`Backup health field ${fieldName} must be an array.`);
  }
  return Object.freeze(value.map(item => {
    if (!isNonEmptyString(item)) throw invalidHealth(`Backup health field ${fieldName} contains an invalid entry.`);
    return item;
  }));
}

function validateCadence(value) {
  if (value === null) return null;
  if (!isRecord(value) || value.kind !== 'daily'
      || !Number.isSafeInteger(value.hour) || value.hour < 0 || value.hour > 23
      || !Number.isSafeInteger(value.minute) || value.minute < 0 || value.minute > 59
      || !isNonNegInt(value.app_phase_timeout_seconds)
      || !isNonNegInt(value.camera_phase_timeout_seconds)) {
    throw invalidHealth('Backup schedule cadence could not be verified.');
  }
  return Object.freeze({
    kind: 'daily',
    hour: value.hour,
    minute: value.minute,
    app_phase_timeout_seconds: value.app_phase_timeout_seconds,
    camera_phase_timeout_seconds: value.camera_phase_timeout_seconds
  });
}

function validateActiveRun(value) {
  if (value === null) return null;
  if (!isRecord(value) || !isNonEmptyString(value.cycle_id)
      || !isNullableString(value.schedule_day) || !isNullableString(value.trigger)
      || !isNonEmptyString(value.status) || !isNullableString(value.phase)
      || !isNullableString(value.started_at) || !isNullableString(value.updated_at)
      || typeof value.in_process !== 'boolean') {
    throw invalidHealth('Active backup run details could not be verified.');
  }
  return Object.freeze({
    cycle_id: value.cycle_id,
    schedule_day: value.schedule_day,
    trigger: value.trigger,
    status: value.status,
    phase: value.phase,
    started_at: value.started_at,
    updated_at: value.updated_at,
    in_process: value.in_process
  });
}

function validateTrack1(value) {
  if (value === null) return null;
  if (!isRecord(value) || !isNullableString(value.destination_id)
      || !isNullableString(value.generated_at) || !isNullableString(value.sensor_snapshot_time)
      || !isNullableString(value.verified_at) || !isNullableString(value.risk_condition)
      || !isNullableString(value.independence)) {
    throw invalidHealth('Verified cycle application archive details could not be verified.');
  }
  return Object.freeze({
    destination_id: value.destination_id,
    archive_bytes: validateDecimalBytes(value.archive_bytes, 'track1.archive_bytes', { allowNull: true, allowSafeInt: true }),
    generated_at: value.generated_at,
    sensor_snapshot_time: value.sensor_snapshot_time,
    verified_at: value.verified_at,
    risk_condition: value.risk_condition,
    independence: value.independence
  });
}

function validateCameraPoint(value, prefix) {
  if (value === null) return null;
  if (!isRecord(value) || !isNullableString(value.run_id) || !isNullableString(value.mode)
      || (value.files !== null && !isNonNegInt(value.files))
      || !isNullableString(value.inventory_iso)
      || (value.published_seq !== null && !isNonNegInt(value.published_seq))) {
    throw invalidHealth(`Camera point metadata for ${prefix} could not be verified.`);
  }
  return Object.freeze({
    run_id: value.run_id,
    mode: value.mode,
    files: value.files,
    point_logical_bytes: validateDecimalBytes(value.point_logical_bytes, `${prefix}.point_logical_bytes`, { allowNull: true, allowSafeInt: true }),
    inventory_iso: value.inventory_iso,
    published_seq: value.published_seq
  });
}

function validateTrack2(value) {
  if (value === null) return null;
  const base = validateCameraPoint(value, 'track2');
  if ((value.transferred_files !== null && value.transferred_files !== undefined && !isNonNegInt(value.transferred_files))
      || (value.reused_files !== null && value.reused_files !== undefined && !isNonNegInt(value.reused_files))) {
    throw invalidHealth('Verified cycle camera transfer counts could not be verified.');
  }
  const transferredBytes = value.transferred_bytes === undefined
    ? null
    : validateDecimalBytes(value.transferred_bytes, 'track2.transferred_bytes', { allowNull: true, allowSafeInt: true });
  return Object.freeze({
    ...base,
    transferred_files: value.transferred_files ?? null,
    transferred_bytes: transferredBytes,
    reused_files: value.reused_files ?? null
  });
}

function validateLatestVerifiedCycle(value) {
  if (value === null) return null;
  if (!isRecord(value) || !isNonEmptyString(value.cycle_id)
      || !isNonEmptyString(value.schedule_day) || !ISO_DAY.test(value.schedule_day)
      || !isNullableString(value.started_at) || !isNullableString(value.completed_at)
      || !isNonEmptyString(value.cutoff) || !isNullableString(value.track1_cutoff)
      || !isNullableString(value.track2_cutoff) || !isNonNegNumberOrNull(value.track_skew_seconds)
      || !isNullableString(value.encryption) || !isNullableString(value.app_capture_mode)
      || !isNullableString(value.media_capture_mode) || !isNullableString(value.independence)
      || !isNullableString(value.integrity_basis)) {
    throw invalidHealth('Latest verified scheduled cycle could not be verified.');
  }
  return Object.freeze({
    cycle_id: value.cycle_id,
    schedule_day: value.schedule_day,
    started_at: value.started_at,
    completed_at: value.completed_at,
    cutoff: value.cutoff,
    track1_cutoff: value.track1_cutoff,
    track2_cutoff: value.track2_cutoff,
    track_skew_seconds: value.track_skew_seconds,
    encryption: value.encryption,
    app_capture_mode: value.app_capture_mode,
    media_capture_mode: value.media_capture_mode,
    specialized_authorities_excluded: validateStringArray(
      value.specialized_authorities_excluded, 'latest_verified_cycle.specialized_authorities_excluded'
    ),
    independence: value.independence,
    integrity_basis: value.integrity_basis,
    track1: validateTrack1(value.track1),
    track2: validateTrack2(value.track2)
  });
}

function validateRetryState(value) {
  if (value === null) return null;
  if (!isRecord(value) || !isNullableString(value.schedule_day)
      || !isNonNegInt(value.attempts_for_day) || !isNullableString(value.next_retry_at)
      || typeof value.terminal_for_day !== 'boolean' || !isNullableString(value.last_error_code)
      || !isNullableString(value.updated_at)) {
    throw invalidHealth('Backup retry state could not be verified.');
  }
  return Object.freeze({
    schedule_day: value.schedule_day,
    attempts_for_day: value.attempts_for_day,
    next_retry_at: value.next_retry_at,
    terminal_for_day: value.terminal_for_day,
    last_error_code: value.last_error_code,
    updated_at: value.updated_at
  });
}

function validateReconciliationLatched(value) {
  if (value === null) return null;
  if (!isRecord(value) || !isNullableString(value.schedule_day)
      || !isNullableString(value.code) || !isNullableString(value.latched_at)) {
    throw invalidHealth('Backup reconciliation hold details could not be verified.');
  }
  return Object.freeze({
    schedule_day: value.schedule_day,
    code: value.code,
    latched_at: value.latched_at
  });
}

function validateLastAttempt(value) {
  if (value === null) return null;
  if (!isRecord(value) || !isNullableString(value.cycle_id)
      || !isNullableString(value.schedule_day) || !isNullableString(value.trigger)
      || !isNullableString(value.status) || !isNullableString(value.started_at)
      || !isNullableString(value.ended_at) || !isNullableString(value.error_code)
      || !isNullableString(value.track1_status) || !isNullableString(value.track1_error_code)
      || !isNullableString(value.track2_status) || !isNullableString(value.track2_error_code)) {
    throw invalidHealth('Latest backup attempt details could not be verified.');
  }
  return Object.freeze({
    cycle_id: value.cycle_id,
    schedule_day: value.schedule_day,
    trigger: value.trigger,
    status: value.status,
    started_at: value.started_at,
    ended_at: value.ended_at,
    error_code: value.error_code,
    track1_status: value.track1_status,
    track1_error_code: value.track1_error_code,
    track2_status: value.track2_status,
    track2_error_code: value.track2_error_code
  });
}

function validateSchedule(value) {
  const dueDay = value?.due_day === undefined ? null : value.due_day;
  if (!isRecord(value) || typeof value.schedule_enabled !== 'boolean'
      || !SCHEDULE_STATES.has(value.state) || !HISTORY_VISIBILITIES.has(value.history_visibility)
      || !isNullableString(value.code)
      || (value.encryption_mode !== null && value.encryption_mode !== 'plain')
      || !isNullableString(value.timezone) || typeof value.restore_fenced !== 'boolean'
      || value.freshness_policy !== 'informational_only_c01_undecided'
      || (dueDay !== null && (typeof dueDay !== 'string' || !ISO_DAY.test(dueDay)))
      || (value.next_due_day !== null && (typeof value.next_due_day !== 'string' || !ISO_DAY.test(value.next_due_day)))
      || typeof value.missed_run_pending !== 'boolean'
      || !isNonNegNumberOrNull(value.rpo_age_seconds)
      || !isNonNegInt(value.recent_runs_count)) {
    throw invalidHealth('Backup schedule status could not be verified.');
  }
  return Object.freeze({
    schedule_enabled: value.schedule_enabled,
    state: value.state,
    history_visibility: value.history_visibility,
    code: value.code,
    encryption_mode: value.encryption_mode,
    cadence: validateCadence(value.cadence),
    timezone: value.timezone,
    restore_fenced: value.restore_fenced,
    freshness_policy: value.freshness_policy,
    due_day: dueDay,
    next_due_day: value.next_due_day,
    missed_run_pending: value.missed_run_pending,
    rpo_age_seconds: value.rpo_age_seconds,
    active_run: validateActiveRun(value.active_run),
    latest_verified_cycle: validateLatestVerifiedCycle(value.latest_verified_cycle),
    retry_state: validateRetryState(value.retry_state),
    reconciliation_latched: validateReconciliationLatched(value.reconciliation_latched),
    last_attempt: validateLastAttempt(value.last_attempt),
    recent_runs_count: value.recent_runs_count,
    specialized_authorities_excluded: validateStringArray(
      value.specialized_authorities_excluded, 'schedule.specialized_authorities_excluded'
    )
  });
}

function validateCameraObserved(value, { requireCheckedAt = false } = {}) {
  if (value === null) return null;
  if (!isRecord(value) || !isNonNegInt(value.verified_point_count)
      || !isNonNegNumberOrNull(value.rpo_age_seconds)
      || !isNonNegInt(value.corrupt_point_count)
      || !isNonNegInt(value.incomplete_publication_count)
      || !isNonNegInt(value.pending_dir_count)
      || (value.unique_inodes !== null && !isNonNegInt(value.unique_inodes))
      || !isNullableString(value.bitrot_scrub_note)) {
    throw invalidHealth('Camera repository observation details could not be verified.');
  }
  if (requireCheckedAt && !isNullableString(value.checked_at)) {
    throw invalidHealth('Previous camera repository check timestamp could not be verified.');
  }
  const base = {
    verified_point_count: value.verified_point_count,
    latest_point: validateCameraPoint(value.latest_point, 'camera_repository.latest_point'),
    rpo_age_seconds: value.rpo_age_seconds,
    corrupt_point_count: value.corrupt_point_count,
    incomplete_publication_count: value.incomplete_publication_count,
    pending_dir_count: value.pending_dir_count,
    allocated_bytes: validateDecimalBytes(value.allocated_bytes, 'camera_repository.allocated_bytes', { allowNull: true, allowSafeInt: true }),
    unique_inodes: value.unique_inodes,
    bitrot_scrub_note: value.bitrot_scrub_note
  };
  if (requireCheckedAt) base.checked_at = value.checked_at ?? null;
  return Object.freeze(base);
}

function validateCameraRepository(value) {
  if (!isRecord(value) || typeof value.configured !== 'boolean'
      || !CAMERA_SOURCES.has(value.source) || !CAMERA_STATES.has(value.state)
      || !isNullableString(value.code) || !isNullableString(value.checked_at)
      || typeof value.inspection_scope !== 'string'
      || value.counts_as_complete_recovery_point !== false) {
    throw invalidHealth('Camera repository status could not be verified.');
  }
  return Object.freeze({
    configured: value.configured,
    source: value.source,
    state: value.state,
    code: value.code,
    checked_at: value.checked_at,
    inspection_scope: value.inspection_scope,
    counts_as_complete_recovery_point: false,
    observed: validateCameraObserved(value.observed),
    previous_observed: validateCameraObserved(value.previous_observed, { requireCheckedAt: true })
  });
}

function validateSubBreakdown(list) {
  if (!Array.isArray(list) || list.length > 64) {
    throw invalidHealth('Storage sub-breakdown could not be verified.');
  }
  return Object.freeze(list.map(entry => {
    if (!isRecord(entry) || !isNonEmptyString(entry.id)
        || (entry.file_count !== null && !isNonNegInt(entry.file_count))) {
      throw invalidHealth('Storage sub-breakdown entry could not be verified.');
    }
    return Object.freeze({
      id: entry.id,
      logical_bytes: validateDecimalBytes(entry.logical_bytes, `sub_breakdown.${entry.id}.logical_bytes`, { allowNull: true }),
      file_count: entry.file_count
    });
  }));
}

function validateStorageCategory(value, seen) {
  if (!isRecord(value) || !CATEGORY_IDS.has(value.id) || seen.has(value.id)
      || !CATEGORY_STATUSES.has(value.status)
      || (value.file_count !== null && !isNonNegInt(value.file_count))
      || !isNullableString(value.attribution_note)
      || !isNonNegInt(value.omitted_entries)
      || !isNullableString(value.reason)) {
    throw invalidHealth('Storage category data could not be verified.');
  }
  seen.add(value.id);
  return Object.freeze({
    id: value.id,
    status: value.status,
    logical_bytes: validateDecimalBytes(value.logical_bytes, `categories.${value.id}.logical_bytes`, { allowNull: true }),
    file_count: value.file_count,
    attribution_note: value.attribution_note,
    omitted_entries: value.omitted_entries,
    reason: value.reason,
    sub_breakdown: validateSubBreakdown(value.sub_breakdown)
  });
}

function validateStoragePool(value) {
  if (!isRecord(value) || !isNonEmptyString(value.pool_id)
      || (value.filesystem_identity !== null && typeof value.filesystem_identity !== 'string' && !isRecord(value.filesystem_identity))
      || typeof value.status !== 'string' || !SAFE_TOKEN.test(value.status)
      || !isNullableString(value.process_identity)
      || typeof value.provisional !== 'boolean'
      || !isNullableString(value.reason)) {
    throw invalidHealth('Filesystem headroom pool data could not be verified.');
  }
  const readingsValid = value.capacity_readings === null
    || (typeof value.capacity_readings === 'string' && SAFE_TOKEN.test(value.capacity_readings))
    || (Array.isArray(value.capacity_readings) && value.capacity_readings.length <= 64);
  if (!readingsValid) {
    throw invalidHealth('Filesystem headroom capacity readings could not be verified.');
  }
  const excludedValid = typeof value.provisional_members_excluded === 'boolean'
    || isNonNegInt(value.provisional_members_excluded)
    || (Array.isArray(value.provisional_members_excluded) && value.provisional_members_excluded.every(isNonEmptyString));
  if (!excludedValid) {
    throw invalidHealth('Filesystem pool exclusion metadata could not be verified.');
  }
  const fsIdentity = isRecord(value.filesystem_identity)
    ? Object.freeze({ ...value.filesystem_identity })
    : value.filesystem_identity;
  const excluded = Array.isArray(value.provisional_members_excluded)
    ? Object.freeze([...value.provisional_members_excluded])
    : value.provisional_members_excluded;
  const readings = Array.isArray(value.capacity_readings)
    ? Object.freeze(value.capacity_readings.map(item => (isRecord(item) ? Object.freeze({ ...item }) : item)))
    : value.capacity_readings;
  return Object.freeze({
    pool_id: value.pool_id,
    filesystem_identity: fsIdentity,
    status: value.status,
    available_bytes: validateDecimalBytes(value.available_bytes, `pools.${value.pool_id}.available_bytes`, { allowNull: true }),
    process_identity: value.process_identity,
    capacity_readings: readings,
    provisional: value.provisional,
    provisional_members_excluded: excluded,
    roles: validateStringArray(value.roles, `pools.${value.pool_id}.roles`),
    reason: value.reason
  });
}

function validateStorage(value) {
  if (!isRecord(value) || value.measurement_unit !== 'source_logical_bytes'
      || typeof value.allocation_note !== 'string'
      || !STORAGE_STATUSES.has(value.status)
      || !isNullableString(value.measured_at)
      || typeof value.truncated !== 'boolean'
      || !REGISTRY_STATUSES.has(value.registry_status)
      || !isNonNegInt(value.terrarium_count)
      || !Array.isArray(value.categories) || value.categories.length !== CATEGORY_IDS.size
      || !Array.isArray(value.pools) || value.pools.length > 64
      || typeof value.headroom_note !== 'string') {
    throw invalidHealth('Source storage summary could not be verified.');
  }
  const seen = new Set();
  const categories = Object.freeze(value.categories.map(item => validateStorageCategory(item, seen)));
  const pools = Object.freeze(value.pools.map(validateStoragePool));
  return Object.freeze({
    measurement_unit: 'source_logical_bytes',
    allocation_note: value.allocation_note,
    status: value.status,
    measured_at: value.measured_at,
    truncated: value.truncated,
    registry_status: value.registry_status,
    terrarium_count: value.terrarium_count,
    categories,
    pools,
    headroom_note: value.headroom_note
  });
}

export function validateBackupHealthPayload(payload) {
  const health = payload?.health;
  if (!isRecord(health) || health.health_version !== 1 || !isNonEmptyString(health.generated_at)) {
    throw invalidHealth('Backup health and storage response could not be verified.');
  }
  return Object.freeze({
    health_version: 1,
    generated_at: health.generated_at,
    schedule: validateSchedule(health.schedule),
    camera_repository: validateCameraRepository(health.camera_repository),
    storage: validateStorage(health.storage)
  });
}

export function formatDecimalBytes(decimalString) {
  if (decimalString === null || decimalString === undefined) return 'Unavailable';
  let value;
  if (typeof decimalString === 'string' && DECIMAL_BYTES.test(decimalString)) {
    value = BigInt(decimalString);
  } else if (isNonNegInt(decimalString)) {
    value = BigInt(decimalString);
  } else {
    return 'Unavailable';
  }
  if (value < KIB) return `${value.toString()} B`;
  let unitIndex = 0;
  let divisor = 1n;
  while (unitIndex < BYTE_UNITS.length - 1 && value >= divisor * KIB) {
    divisor *= KIB;
    unitIndex += 1;
  }
  let scaledTenths = (value * 10n + divisor / 2n) / divisor;
  if (scaledTenths >= 10240n && unitIndex < BYTE_UNITS.length - 1) {
    unitIndex += 1;
    divisor *= KIB;
    scaledTenths = (value * 10n + divisor / 2n) / divisor;
  }
  const whole = scaledTenths / 10n;
  const frac = scaledTenths % 10n;
  return frac === 0n
    ? `${whole.toString()} ${BYTE_UNITS[unitIndex]}`
    : `${whole.toString()}.${frac.toString()} ${BYTE_UNITS[unitIndex]}`;
}

export function formatDurationAge(seconds) {
  if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds < 0) return 'Unavailable';
  const totalSeconds = Math.floor(seconds);
  if (totalSeconds < 60) return '< 1m';
  const totalMinutes = Math.floor(totalSeconds / 60);
  if (totalMinutes < 60) return `${totalMinutes}m`;
  const totalHours = Math.floor(totalMinutes / 60);
  const remMinutes = totalMinutes % 60;
  if (totalHours < 24) return remMinutes > 0 ? `${totalHours}h ${remMinutes}m` : `${totalHours}h`;
  const days = Math.floor(totalHours / 24);
  const remHours = totalHours % 24;
  return remHours > 0 ? `${days}d ${remHours}h` : `${days}d`;
}

export function deriveKeyAlerts(keySnapshot) {
  if (!isRecord(keySnapshot)) return Object.freeze([]);
  const alerts = [];
  const { freshness, status } = keySnapshot;
  if (freshness === 'unavailable') {
    alerts.push(Object.freeze({
      tone: 'warning',
      title: 'Managed key status unavailable',
      detail: 'Managed encryption status could not be checked. Plain scheduled backups remain separate; refresh key status before managing keys.'
    }));
  }
  if (status?.state === 'disabled') return Object.freeze(alerts);
  if (status?.state === 'recovery-required' || status?.recoveryRequired === true) {
    alerts.push(Object.freeze({
      tone: 'error',
      title: 'Managed key recovery required',
      detail: 'A durable managed key operation needs review. This dashboard cannot clear holds; review Managed Backup Keys below.'
    }));
  }
  if (status?.state === 'not-configured') {
    alerts.push(Object.freeze({
      tone: 'warning',
      title: 'Managed key configuration needs review',
      detail: 'Managed backup keys are enabled but not configured. Ask the server operator to review installation configuration.'
    }));
  }
  const keys = Array.isArray(status?.keys) ? status.keys : [];
  if (keys.some(key => key?.role === 'retired' && key?.reason === 'reported-lost')) {
    alerts.push(Object.freeze({
      tone: 'warning',
      title: 'Managed key reported lost',
      detail: 'A managed key was reported lost; older archives encrypted with it still need their matching recovery file.'
    }));
  }
  const pendingKey = keys.find(key => key?.role === 'pending' && typeof key.keyId === 'string');
  if (pendingKey && latestBackupKeyExport(status, pendingKey.keyId)?.status === 'published') {
    alerts.push(Object.freeze({
      tone: 'info',
      title: 'Recovery file awaiting acknowledgement',
      detail: 'A published recovery file is awaiting Owner acknowledgement before its managed key can be activated.'
    }));
  }
  return Object.freeze(alerts);
}
