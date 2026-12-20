'use strict';

const nodeFs = require('fs');
const nodePath = require('path');
const { cameraOwnersFromRegistry, cameraOwnershipConfiguration } = require('../camera-filename');
const { cameraFreshness, CAMERA_FRESHNESS_STATUSES } = require('../camera-freshness');
const { sensorEvidenceTime } = require('../sensor-evidence-time');
const { sanitizeStorageDiagnostic } = require('../timelapse-storage-budget');
const { sanitizeStabilization } = require('../timelapse-stabilization-status');
const { SENSOR_STALE_MS, CAMERA_STALE_MS, evaluateLatestSensorFreshness } = require('../fleet-review-rules');
const { SUBSYSTEM_IDS, SYMPTOM_CODES } = require('../keeper-ai/troubleshooter-runbooks');

const PER_COLLECTOR_TIMEOUT_MS = 3000;
const TOTAL_DEADLINE_MS = 8000;
const SENSOR_TAIL_MAX_BYTES = 65536;

const fail = (code, status) => Object.assign(new Error(code), { code, status });

function accessOk(fs, targetPath, mode) {
  if (!targetPath) return false;
  try { fs.accessSync(targetPath, mode); return true; }
  catch (_) { return false; }
}

function withTimeout(promise, ms, signal) {
  let timer;
  const controller = new AbortController();
  const onAbort = () => controller.abort();
  signal?.addEventListener?.('abort', onAbort, { once: true });
  if (signal?.aborted) controller.abort();
  return Promise.race([
    Promise.resolve().then(() => promise(controller.signal)),
    new Promise(resolve => {
      timer = setTimeout(() => { controller.abort(); resolve({ __timedOut: true }); }, ms);
      timer.unref();
    })
  ]).finally(() => {
    clearTimeout(timer);
    signal?.removeEventListener?.('abort', onAbort);
  });
}

async function readBoundedTail(fsp, filePath, signal) {
  let handle = null;
  try {
    handle = await fsp.open(filePath, 'r');
    const stat = await handle.stat();
    const readBytes = Math.min(stat.size, SENSOR_TAIL_MAX_BYTES);
    if (readBytes <= 0 || signal?.aborted) return null;
    const startOffset = stat.size - readBytes;
    const buf = Buffer.allocUnsafe(readBytes);
    let totalRead = 0;
    while (totalRead < readBytes && !signal?.aborted) {
      const { bytesRead } = await handle.read(buf, totalRead, readBytes - totalRead, startOffset + totalRead);
      if (bytesRead <= 0) break;
      totalRead += bytesRead;
    }
    if (signal?.aborted) return null;
    let chunk = buf.subarray(0, totalRead).toString('utf8');
    if (startOffset > 0) {
      const firstNewline = chunk.indexOf('\n');
      chunk = firstNewline >= 0 ? chunk.slice(firstNewline + 1) : '';
    }
    return chunk;
  } catch (_) {
    return null;
  } finally {
    if (handle) {
      try { await handle.close(); } catch (_) {}
    }
  }
}

async function latestCacheFreshness(fs, path, sensorsDir, nowMs, signal) {
  if (!sensorsDir || signal?.aborted) return 'missing';
  let entries;
  try { entries = await fs.promises.readdir(sensorsDir); } catch (_) { return 'missing'; }
  const files = entries.filter(name => /^\d{4}-\d{2}-\d{2}-sensors\.jsonl$/.test(name)).sort((a, b) => b.localeCompare(a));
  for (const file of files.slice(0, 3)) {
    if (signal?.aborted) return 'missing';
    const chunk = await readBoundedTail(fs.promises, path.join(sensorsDir, file), signal);
    if (!chunk) continue;
    const lines = chunk.split('\n');
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      const raw = lines[i].trim();
      if (!raw) continue;
      try {
        const row = JSON.parse(raw);
        if (row?.timestamp) return sensorEvidenceTime(row.timestamp, nowMs, SENSOR_STALE_MS).freshness;
      } catch (_) {}
    }
  }
  return 'missing';
}

function classifyBuzzSymptoms(buzz, facts, symptoms) {
  if (!buzz || buzz.monitoring !== true) return;
  const reason = typeof buzz.coverageReason === 'string' ? buzz.coverageReason : null;
  if (reason === 'pi_unreachable' || reason === 'pi_url_invalid') {
    symptoms.push({ symptom_code: SYMPTOM_CODES.SYM_SEN_PI_UNREACHABLE, severity: 'error', fact_ids: ['sen_hub'], source: 'server' });
  } else if (['pi_http_error', 'pi_invalid_response', 'pi_redirect_rejected', 'pi_node_id_missing'].includes(reason)) {
    symptoms.push({ symptom_code: SYMPTOM_CODES.SYM_SEN_PI_API_ERROR, severity: 'error', fact_ids: ['sen_hub'], source: 'server' });
  } else if (['pi_upgrade_required', 'pi_transition_pending'].includes(reason)) {
    symptoms.push({ symptom_code: SYMPTOM_CODES.SYM_SEN_PI_UPGRADE_OR_TRANSITION, severity: 'warning', fact_ids: ['sen_hub'], source: 'server' });
  } else if (reason === 'pi_inventory_invalid') {
    symptoms.push({ symptom_code: SYMPTOM_CODES.SYM_SEN_PROBE_INVENTORY_OR_BASKING_CONFLICT, severity: 'warning', fact_ids: ['sen_hub'], source: 'server' });
  }
  const active = (buzz.episodes || []).filter(ep => ep && ep.recoveredAt === null && ep.retiredAt === null && ep.historyOnly !== true);
  if (active.some(ep => ep.kind === 'hub')) {
    symptoms.push({ symptom_code: SYMPTOM_CODES.SYM_SEN_PI_UNREACHABLE, severity: 'error', fact_ids: ['sen_hub'], source: 'server' });
  }
  const probeEps = active.filter(ep => ep.kind !== 'hub');
  if (probeEps.length && !facts.some(f => f.local_key === 'sen_buzz_probes')) {
    facts.push({
      local_key: 'sen_buzz_probes', category: 'buzz_probes', label: 'Active monitoring probe outages',
      in_app_target: 'buzz_inbox', value: { active_probe_outage_count: probeEps.length }
    });
    symptoms.push({ symptom_code: SYMPTOM_CODES.SYM_SEN_PROBE_STALE_OR_MISSING, severity: 'warning', fact_ids: ['sen_buzz_probes'], source: 'server' });
  }
}

async function collectSensorsPi({ scopes, deps, restoredMode, nowMs, fleetSnapshot, signal }) {
  const { fs, path, getTerrariumPaths, piApiConfigured, sensorHistorySource, readBuzzSnapshot, fetchLatestSensors } = deps;
  const sensorScopes = scopes.filter(t => t.has_sensors !== false);
  if (!sensorScopes.length) return { status: 'not_configured', checked_count: 0, note: 'No scoped enclosures have sensors enabled.', facts: [], symptoms: [] };
  if (restoredMode) {
    return {
      status: 'historical_restored', checked_count: sensorScopes.length,
      note: 'Restored installation: live sensor hardware checks are skipped.',
      facts: [{ local_key: 'sen_restored', category: 'pi_connectivity', label: 'Restored sensor mode', in_app_target: 'reports', value: { restored_mode: true, scope_count: sensorScopes.length } }],
      symptoms: []
    };
  }
  let buzz = null;
  try { buzz = await readBuzzSnapshot(); } catch (_) {}
  const configured = Boolean(piApiConfigured());
  const facts = [{
    local_key: 'sen_hub', category: 'pi_connectivity', label: 'Pi sensor hub status', in_app_target: 'settings_setup',
    value: {
      pi_api_configured: configured,
      history_source: sensorHistorySource(),
      buzz_monitoring: Boolean(buzz?.monitoring),
      buzz_coverage: buzz?.coverage || 'unconfigured',
      buzz_coverage_reason: buzz?.coverageReason || null
    }
  }];
  const symptoms = [];
  if (!configured) {
    symptoms.push({ symptom_code: SYMPTOM_CODES.SYM_SEN_PI_NOT_CONFIGURED, severity: 'warning', fact_ids: ['sen_hub'], source: 'server' });
  }
  classifyBuzzSymptoms(buzz, facts, symptoms);

  const fleetItems = fleetSnapshot
    ? [
      ...(Array.isArray(fleetSnapshot.items) ? fleetSnapshot.items : []),
      ...(Array.isArray(fleetSnapshot.reviewed_items) ? fleetSnapshot.reviewed_items : [])
    ]
    : [];
  const fleetEnclosures = new Map(
    (Array.isArray(fleetSnapshot?.enclosures) ? fleetSnapshot.enclosures : [])
      .map(enc => [enc?.terrarium_id || enc?.id, enc])
  );
  for (const terrarium of sensorScopes) {
    if (signal?.aborted) return { __timedOut: true };
    const id = terrarium.id, name = terrarium.name || id;
    const tPaths = getTerrariumPaths(id);
    const cacheStatus = await latestCacheFreshness(fs, path, tPaths?.sensorsDir, nowMs, signal);
    if (signal?.aborted) return { __timedOut: true };
    const encItems = fleetItems.filter(item => item.terrarium_id === id);
    const sourceDown = encItems.some(item => item.issue_type === 'sensor_source_unavailable' || item.issue_type === 'buzz_hub_outage');
    let staleCount = encItems.filter(item => item.issue_type === 'sensor_stale' || item.issue_type === 'buzz_probe_outage').length;
    const baskingFaults = encItems.filter(item => ['basking_probe_unavailable', 'basking_probe_ambiguous'].includes(item.issue_type)).length;
    const encCheck = fleetEnclosures.get(id)?.checks?.sensor_source?.status || null;
    let liveStatus;
    let liveInvalidTimestamp = false;
    if (sourceDown || encCheck === 'unavailable') {
      liveStatus = 'unavailable';
    } else if (encCheck === 'available') {
      liveStatus = staleCount ? 'stale' : 'available';
    } else if (configured) {
      try {
        const latest = await fetchLatestSensors(terrarium, signal);
        if (signal?.aborted) return { __timedOut: true };
        const evaluated = evaluateLatestSensorFreshness(latest, { isReference: terrarium.role === 'reference', nowMs });
        staleCount = Math.max(staleCount, evaluated.staleProbeCount);
        liveInvalidTimestamp = evaluated.invalidTimestamp;
        liveStatus = evaluated.liveStatus === 'available' && staleCount > 0 ? 'stale' : evaluated.liveStatus;
      } catch (_) {
        if (signal?.aborted) return { __timedOut: true };
        liveStatus = 'unavailable';
      }
    } else {
      liveStatus = 'unavailable';
    }
    const key = `sen_${id}`;
    facts.push({
      local_key: key, category: 'enclosure_sensors', terrarium_id: id, scope_name: name,
      label: 'Enclosure sensor freshness', in_app_target: 'overview',
      value: { has_sensors: true, live_status: liveStatus, cache_status: cacheStatus, stale_probe_count: staleCount, basking_probe_fault_count: baskingFaults }
    });
    if (configured && liveStatus === 'unavailable') {
      symptoms.push({ symptom_code: SYMPTOM_CODES.SYM_SEN_PI_UNREACHABLE, severity: 'error', terrarium_id: id, enclosure_name: name, fact_ids: ['sen_hub', key], source: 'server' });
    }
    if (staleCount > 0) {
      symptoms.push({ symptom_code: SYMPTOM_CODES.SYM_SEN_PROBE_STALE_OR_MISSING, severity: 'warning', terrarium_id: id, enclosure_name: name, fact_ids: [key], source: 'server' });
    }
    if (cacheStatus === 'invalid' || liveInvalidTimestamp) {
      symptoms.push({ symptom_code: SYMPTOM_CODES.SYM_SEN_TIMESTAMP_INVALID, severity: 'warning', terrarium_id: id, enclosure_name: name, fact_ids: [key], source: 'server' });
    }
    if (baskingFaults > 0) {
      symptoms.push({ symptom_code: SYMPTOM_CODES.SYM_SEN_PROBE_INVENTORY_OR_BASKING_CONFLICT, severity: 'warning', terrarium_id: id, enclosure_name: name, fact_ids: [key], source: 'server' });
    }
  }
  return { status: symptoms.length ? 'fault_detected' : 'ok', checked_count: sensorScopes.length, facts, symptoms };
}

function collectCamera({ scopes, allTerrariums, deps, restoredMode, nowMs }) {
  const { fs, timelapseDir, timelapseHostDirConfigured, findLatestImage, cameraLiveConfigExists } = deps;
  const owners = cameraOwnersFromRegistry({ terrariums: allTerrariums });
  const ownership = cameraOwnershipConfiguration(owners);
  const cameraScopes = scopes.filter(t => owners.some(owner => owner.id === t.id));
  if (!cameraScopes.length) return { status: 'not_configured', checked_count: 0, note: 'No scoped enclosures have cameras enabled.', facts: [], symptoms: [] };
  if (restoredMode) {
    return {
      status: 'historical_restored', checked_count: cameraScopes.length,
      note: 'Restored installation: live camera capture checks are skipped.',
      facts: [{ local_key: 'cam_restored', category: 'camera_freshness', label: 'Restored camera mode', in_app_target: 'overview', value: { restored_mode: true, camera_owner_count: cameraScopes.length } }],
      symptoms: []
    };
  }
  const storageConfigured = Boolean(timelapseDir.trim());
  const storageReadable = storageConfigured && accessOk(fs, timelapseDir, fs.constants.R_OK);
  const facts = [{
    local_key: 'cam_storage', category: 'camera_storage', label: 'Camera archive storage', in_app_target: 'settings_setup',
    value: {
      storage_configured: storageConfigured,
      storage_readable: storageReadable,
      docker_host_dir_configured: Boolean(timelapseHostDirConfigured),
      ownership_status: ownership.status,
      camera_owner_count: ownership.cameraOwnerCount,
      ambiguous_owner_count: ownership.ambiguousOwnerIds ? ownership.ambiguousOwnerIds.length : 0
    }
  }];
  const symptoms = [];
  if (!storageConfigured || !storageReadable) {
    symptoms.push({ symptom_code: SYMPTOM_CODES.SYM_CAM_STORAGE_UNREADABLE, severity: 'error', fact_ids: ['cam_storage'], source: 'server' });
  }
  for (const terrarium of cameraScopes) {
    const id = terrarium.id, name = terrarium.name || id;
    const key = `cam_${id}`;
    const ambiguous = ownership.status === 'configuration_error' && ownership.ambiguousOwnerIds.includes(id);
    const liveConfigured = Boolean(cameraLiveConfigExists(id));
    let freshnessStatus = 'unavailable', frameAgeHours = null, invalidTime = false;
    if (!ambiguous && storageReadable && findLatestImage) {
      try {
        const res = cameraFreshness({ findLatestImage, fs, cameraPrefix: terrarium.camera_prefix || null, cameraOwners: owners, freshMs: CAMERA_STALE_MS, now: nowMs });
        freshnessStatus = res.status;
        if (Number.isFinite(res.lastFrameAtMs)) frameAgeHours = Math.max(0, Math.round(((nowMs - res.lastFrameAtMs) / 3600000) * 10) / 10);
      } catch (err) {
        invalidTime = err?.code === 'CAMERA_FRAME_TIME_INVALID';
        freshnessStatus = invalidTime ? 'invalid_timestamp' : 'unavailable';
      }
    }
    facts.push({
      local_key: key, category: 'camera_freshness', terrarium_id: id, scope_name: name,
      label: 'Enclosure camera capture status', in_app_target: 'overview',
      value: { has_camera: true, prefix_configured: Boolean(String(terrarium.camera_prefix || '').trim()), freshness_status: freshnessStatus, frame_age_hours: frameAgeHours, live_view_configured: liveConfigured }
    });
    if (ambiguous) symptoms.push({ symptom_code: SYMPTOM_CODES.SYM_CAM_PREFIX_CONFLICT, severity: 'error', terrarium_id: id, enclosure_name: name, fact_ids: ['cam_storage', key], source: 'server' });
    else if (invalidTime) symptoms.push({ symptom_code: SYMPTOM_CODES.SYM_CAM_TIMESTAMP_INVALID, severity: 'warning', terrarium_id: id, enclosure_name: name, fact_ids: [key], source: 'server' });
    else if (storageReadable && freshnessStatus === CAMERA_FRESHNESS_STATUSES.MISSING) symptoms.push({ symptom_code: SYMPTOM_CODES.SYM_CAM_FRAMES_MISSING, severity: 'warning', terrarium_id: id, enclosure_name: name, fact_ids: [key], source: 'server' });
    else if (storageReadable && freshnessStatus === CAMERA_FRESHNESS_STATUSES.STALE) symptoms.push({ symptom_code: SYMPTOM_CODES.SYM_CAM_FRAMES_STALE, severity: 'warning', terrarium_id: id, enclosure_name: name, fact_ids: [key], source: 'server' });
    else if (storageReadable && freshnessStatus === 'unavailable') symptoms.push({ symptom_code: SYMPTOM_CODES.SYM_CAM_STORAGE_UNREADABLE, severity: 'error', terrarium_id: id, enclosure_name: name, fact_ids: ['cam_storage', key], source: 'server' });
  }
  return { status: symptoms.length ? 'fault_detected' : 'ok', checked_count: cameraScopes.length, facts, symptoms };
}

function collectReports({ scopes, deps, restoredMode, restoreBlocked }) {
  const { fs, notesDir, inspectReportDiagnostics } = deps;
  const notesWritable = accessOk(fs, notesDir, fs.constants.W_OK);
  const facts = [{
    local_key: 'rpt_global', category: 'report_storage', label: 'Report storage and restore fence', in_app_target: 'reports',
    value: { notes_storage_writable: notesWritable, restore_blocked: Boolean(restoreBlocked), restored_mode: Boolean(restoredMode) }
  }];
  const symptoms = [];
  if (restoreBlocked || restoredMode) {
    symptoms.push({ symptom_code: SYMPTOM_CODES.SYM_RPT_RESTORE_BLOCKED, severity: 'warning', fact_ids: ['rpt_global'], source: 'server' });
  }
  if (!notesWritable && !restoredMode) {
    symptoms.push({ symptom_code: SYMPTOM_CODES.SYM_RPT_STORAGE_OR_SIZE_LIMIT, severity: 'error', fact_ids: ['rpt_global'], source: 'server' });
  }
  for (const terrarium of scopes) {
    const id = terrarium.id, name = terrarium.name || id, key = `rpt_${id}`;
    const info = inspectReportDiagnostics(id);
    facts.push({
      local_key: key, category: 'report_execution', terrarium_id: id, scope_name: name,
      label: 'Data Report status', in_app_target: 'reports',
      value: {
        active_generation: Boolean(info?.active_generation),
        recent_terminal_status: info?.recent_terminal_status || 'none',
        recent_terminal_code: info?.recent_terminal_code || null,
        weekly_failed_week: info?.weekly_failed_week || null
      }
    });
    const code = info?.recent_terminal_code || null;
    if (info?.recent_terminal_status === 'uncertain') {
      symptoms.push({ symptom_code: SYMPTOM_CODES.SYM_RPT_SAVE_UNCERTAIN_OR_TIMEOUT, severity: 'warning', terrarium_id: id, enclosure_name: name, fact_ids: [key], source: 'server' });
    } else if (info?.recent_terminal_status === 'failed') {
      const sym = ['REPORT_SAVE_FAILED', 'REPORT_SAVE_TOO_LARGE'].includes(code)
        ? SYMPTOM_CODES.SYM_RPT_STORAGE_OR_SIZE_LIMIT
        : ['REPORT_GENERATION_BUSY', 'REPORT_GENERATION_IN_PROGRESS'].includes(code)
          ? SYMPTOM_CODES.SYM_RPT_BUSY_OR_IN_PROGRESS
          : ['RESIDENT_CONTEXT_UNAVAILABLE', 'RESIDENT_CONTEXT_AMBIGUOUS', 'REPORT_SCOPE_REQUIRED', 'REPORT_SCOPE_UNAVAILABLE', 'DATA_REPORT_RANGE_INVALID'].includes(code)
            ? SYMPTOM_CODES.SYM_RPT_CONTEXT_OR_SCOPE_INVALID
            : SYMPTOM_CODES.SYM_RPT_COMPILATION_OR_VALIDATION_FAILED;
      symptoms.push({ symptom_code: sym, severity: 'error', terrarium_id: id, enclosure_name: name, fact_ids: [key], source: 'server' });
    }
    if (info?.weekly_failed_week) {
      symptoms.push({ symptom_code: SYMPTOM_CODES.SYM_RPT_WEEKLY_SWEEP_FAILED, severity: 'warning', terrarium_id: id, enclosure_name: name, fact_ids: [key], source: 'server' });
    }
  }
  return { status: symptoms.length ? 'fault_detected' : 'ok', checked_count: scopes.length, facts, symptoms };
}

function collectTimelapse({ scopes, deps }) {
  const { fs, path, publicDir, peekRenderState } = deps;
  const outputWritable = accessOk(fs, path.join(publicDir, 'timelapse'), fs.constants.W_OK);
  const facts = [{
    local_key: 'tlp_global', category: 'timelapse_storage', label: 'Timelapse output storage', in_app_target: 'settings_timelapse',
    value: { output_storage_writable: outputWritable }
  }];
  const symptoms = [];
  if (!outputWritable) {
    symptoms.push({ symptom_code: SYMPTOM_CODES.SYM_TLP_STORAGE_QUOTA_OR_ACCESS, severity: 'error', fact_ids: ['tlp_global'], source: 'server' });
  }
  const cameraScopes = scopes.filter(t => t.role !== 'reference' && (t.has_camera !== false || Boolean(String(t.camera_prefix || '').trim())));
  for (const terrarium of cameraScopes) {
    const id = terrarium.id, name = terrarium.name || id, key = `tlp_${id}`;
    const rawState = peekRenderState(id);
    const storage = sanitizeStorageDiagnostic(rawState?.storage);
    const stab = rawState?.stabilization ? sanitizeStabilization(rawState.stabilization, rawState.stabilize) : null;
    const errorCode = typeof rawState?.errorCode === 'string' && /^[A-Z0-9_]{1,64}$/.test(rawState.errorCode) ? rawState.errorCode : null;
    facts.push({
      local_key: key, category: 'timelapse_render', terrarium_id: id, scope_name: name,
      label: 'Timelapse render state', in_app_target: 'settings_timelapse',
      value: {
        render_status: rawState?.status || 'idle',
        error_code: errorCode,
        storage_target: storage?.target || null,
        storage_stage: storage?.stage || null,
        storage_reason: storage?.reason || null,
        stabilization_status: stab?.status || null,
        stabilization_bypass_reason: stab?.reason || null
      }
    });
    if (storage?.reason === 'cleanup_pending') {
      symptoms.push({ symptom_code: SYMPTOM_CODES.SYM_TLP_CLEANUP_PENDING, severity: 'error', terrarium_id: id, enclosure_name: name, fact_ids: [key], source: 'server' });
    } else if (storage && ['reserve', 'staging_limit', 'enospc'].includes(storage.reason)) {
      symptoms.push({ symptom_code: SYMPTOM_CODES.SYM_TLP_STORAGE_PRESSURE, severity: 'error', terrarium_id: id, enclosure_name: name, fact_ids: [key], source: 'server' });
    } else if (storage && ['edquot', 'probe_unavailable'].includes(storage.reason)) {
      symptoms.push({ symptom_code: SYMPTOM_CODES.SYM_TLP_STORAGE_QUOTA_OR_ACCESS, severity: 'error', terrarium_id: id, enclosure_name: name, fact_ids: [key], source: 'server' });
    } else if (rawState?.status === 'error') {
      const sym = ['TIMELAPSE_FRAMES_UNAVAILABLE', 'TIMELAPSE_NO_MATCHING_FRAMES', 'TIMELAPSE_RANGE_INVALID'].includes(errorCode)
        ? SYMPTOM_CODES.SYM_TLP_FRAMES_MISSING_OR_FILTERED
        : ['TIMELAPSE_QUALITY_BUSY', 'TIMELAPSE_QUALITY_CACHE_UNAVAILABLE'].includes(errorCode)
          ? SYMPTOM_CODES.SYM_TLP_QUALITY_CACHE_OR_BUSY
          : errorCode === 'TIMELAPSE_STAGING_ISOLATION'
            ? SYMPTOM_CODES.SYM_TLP_STORAGE_QUOTA_OR_ACCESS
            : errorCode === 'CAMERA_PREFIX_REQUIRED'
              ? SYMPTOM_CODES.SYM_CAM_PREFIX_CONFLICT
              : SYMPTOM_CODES.SYM_TLP_ENCODE_FAILED;
      symptoms.push({ symptom_code: sym, severity: 'error', terrarium_id: id, enclosure_name: name, fact_ids: [key], source: 'server' });
    } else if (stab?.status === 'bypassed') {
      symptoms.push({ symptom_code: SYMPTOM_CODES.SYM_TLP_STABILIZATION_BYPASSED, severity: 'info', terrarium_id: id, enclosure_name: name, fact_ids: [key], source: 'server' });
    }
  }
  return { status: symptoms.length ? 'fault_detected' : 'ok', checked_count: cameraScopes.length, facts, symptoms };
}

function collectBackupDiagnostics({ role, deps, restoredMode, restoreBlocked }) {
  if (role !== 'owner') {
    return { status: 'owner_only', checked_count: 0, note: 'Backup and diagnostics operations require Owner access.', facts: [], symptoms: [] };
  }
  const { fs, notesDir, registryFile, inspectBackupSchedule, isManualBackupExportActive } = deps;
  const notesWritable = accessOk(fs, notesDir, fs.constants.W_OK);
  const registryPresent = Boolean(registryFile && fs.existsSync(registryFile));
  const schedule = inspectBackupSchedule();
  const rpoAgeHours = Number.isSafeInteger(schedule?.rpo_age_seconds) ? Math.round((schedule.rpo_age_seconds / 3600) * 10) / 10 : null;
  const scheduleError = schedule?.retry_state?.last_error_code || schedule?.last_attempt?.error_code || schedule?.code || null;
  const facts = [{
    local_key: 'bkp_status', category: 'backup_health', label: 'Backup and diagnostics readiness', in_app_target: 'settings_backup',
    value: {
      restore_blocked: Boolean(restoreBlocked),
      restored_mode: Boolean(restoredMode),
      manual_export_active: Boolean(isManualBackupExportActive()),
      notes_writable: notesWritable,
      registry_present: registryPresent,
      schedule_enabled: Boolean(schedule?.schedule_enabled),
      schedule_state: schedule?.state || 'unavailable',
      schedule_error_code: scheduleError,
      missed_run_pending: Boolean(schedule?.missed_run_pending),
      reconciliation_latched: Boolean(schedule?.reconciliation_latched),
      restore_fenced: Boolean(schedule?.restore_fenced),
      rpo_age_hours: rpoAgeHours
    }
  }];
  const symptoms = [];
  if (restoreBlocked || schedule?.restore_fenced || schedule?.state === 'restore-fenced') {
    symptoms.push({ symptom_code: SYMPTOM_CODES.SYM_BKP_RESTORE_FENCED, severity: 'warning', fact_ids: ['bkp_status'], source: 'server' });
  }
  if (schedule?.reconciliation_latched || schedule?.state === 'reconciliation-required') {
    symptoms.push({ symptom_code: SYMPTOM_CODES.SYM_BKP_RECONCILIATION_REQUIRED, severity: 'error', fact_ids: ['bkp_status'], source: 'server' });
  }
  if (['invalid-configuration', 'journal-unavailable'].includes(schedule?.state)) {
    symptoms.push({ symptom_code: SYMPTOM_CODES.SYM_BKP_SCHEDULE_CONFIG_OR_JOURNAL_FAULT, severity: 'error', fact_ids: ['bkp_status'], source: 'server' });
  }
  if (schedule?.state === 'failed' || schedule?.missed_run_pending) {
    symptoms.push({ symptom_code: SYMPTOM_CODES.SYM_BKP_SCHEDULE_FAILED_OR_MISSED, severity: 'warning', fact_ids: ['bkp_status'], source: 'server' });
  }
  if (!notesWritable && !restoredMode) {
    symptoms.push({ symptom_code: SYMPTOM_CODES.SYM_BKP_CAPACITY_OR_WRITE_FAULT, severity: 'error', fact_ids: ['bkp_status'], source: 'server' });
  }
  return { status: symptoms.length ? 'fault_detected' : 'ok', checked_count: 1, facts, symptoms };
}

function createTroubleshooterContextReader({
  fs = nodeFs,
  path = nodePath,
  registry,
  getFleetReviewService = () => null,
  sensorsService = null,
  diagnosticService = null,
  backupScheduler = null,
  backupExportState = null,
  timelapse = null,
  readBuzzSnapshot = () => null,
  cameraLiveConfigExists = () => false,
  notesDir = '',
  publicDir = '',
  timelapseDir = '',
  timelapseHostDirConfigured = false,
  registryFile = '',
  piApiConfigured = () => false,
  restoreBlocked = () => false,
  restoredMode = () => false,
  timezone = 'Etc/UTC',
  now = Date.now,
  perCollectorTimeoutMs = PER_COLLECTOR_TIMEOUT_MS,
  totalDeadlineMs = TOTAL_DEADLINE_MS
}) {
  const boolFrom = val => (typeof val === 'function' ? Boolean(val()) : Boolean(val));

  function loadAllTerrariums() {
    const loaded = registry.loadRegistry({ strict: true });
    return registry.getRegistryTerrariums(loaded).map(row => ({
      ...row,
      role: registry.isReferenceZone(row) ? 'reference' : row.role
    }));
  }

  function versionFromTerrariums(rows) {
    return JSON.stringify(rows.map(row =>
      [row.id, row.role || null, row.has_sensors !== false, row.has_camera !== false, row.camera_prefix || null])
      .sort((a, b) => String(a[0]).localeCompare(String(b[0]))));
  }

  function getRegistryVersion() {
    return versionFromTerrariums(loadAllTerrariums());
  }

  async function readTroubleshooterInputs({ requested, role, signal }) {
    const allTerrariums = loadAllTerrariums();
    const startRegistryVersion = versionFromTerrariums(allTerrariums);
    let scopes = allTerrariums;
    if (requested.terrarium_id) {
      const match = allTerrariums.find(item => item.id === requested.terrarium_id);
      if (!match) throw fail('TROUBLESHOOTER_SCOPE_INVALID', 400);
      scopes = [match];
    }

    const isRestored = boolFrom(restoredMode);
    const isRestoreBlocked = boolFrom(restoreBlocked);
    const targetSubsystems = requested.subsystem === 'all' ? [...SUBSYSTEM_IDS] : [requested.subsystem];
    const nowMs = now();

    const collectorDeps = {
      fs, path, notesDir, publicDir, timelapseDir, timelapseHostDirConfigured, registryFile,
      piApiConfigured: () => boolFrom(piApiConfigured), readBuzzSnapshot, cameraLiveConfigExists,
      getTerrariumPaths: id => registry.getTerrariumPaths(id),
      sensorHistorySource: () => sensorsService?.historySource || 'pi',
      fetchLatestSensors: (terrarium, sig) => sensorsService?.fetchLatest?.(terrarium, { format: 'v2', timeoutMs: Math.min(2500, perCollectorTimeoutMs), signal: sig }),
      findLatestImage: timelapse?.findLatestImage,
      peekRenderState: id => (timelapse?.peekRenderState ? timelapse.peekRenderState(id) : timelapse?.renderStates?.get?.(id) || null),
      inspectReportDiagnostics: id => diagnosticService?.inspectReportDiagnostics?.(id) || null,
      inspectBackupSchedule: () => backupScheduler?.inspectStatus?.() || null,
      isManualBackupExportActive: () => Boolean(backupExportState?.activeJobId)
    };

    const rawSubsystems = {};
    await withTimeout(async totalSignal => {
      let fleetSnapshot = null;
      if (targetSubsystems.includes('sensors_pi')) {
        const fleet = getFleetReviewService();
        if (fleet) {
          const res = await withTimeout(sig => fleet.getSnapshot({ demo: false, readOnly: true, signal: sig }).catch(() => null), perCollectorTimeoutMs, totalSignal);
          if (res && !res.__timedOut) fleetSnapshot = res;
        }
      }
      if (totalSignal.aborted) return;
      const runOne = async id => {
        const res = await withTimeout(async sig => {
          if (id === 'sensors_pi') return collectSensorsPi({ scopes, deps: collectorDeps, restoredMode: isRestored, nowMs, fleetSnapshot, signal: sig });
          if (id === 'camera') return collectCamera({ scopes, allTerrariums, deps: collectorDeps, restoredMode: isRestored, nowMs });
          if (id === 'reports') return collectReports({ scopes, deps: collectorDeps, restoredMode: isRestored, restoreBlocked: isRestoreBlocked });
          if (id === 'timelapse') return collectTimelapse({ scopes, deps: collectorDeps });
          return collectBackupDiagnostics({ role, deps: collectorDeps, restoredMode: isRestored, restoreBlocked: isRestoreBlocked });
        }, perCollectorTimeoutMs, totalSignal);
        rawSubsystems[id] = res?.__timedOut
          ? { status: 'timed_out', checked_count: 0, note: 'Diagnostic collector timed out before finishing.', facts: [], symptoms: [] }
          : res;
      };
      await Promise.all(targetSubsystems.map(id => runOne(id).catch(() => {
        rawSubsystems[id] = { status: 'unavailable', checked_count: 0, note: 'Diagnostic collector could not read this subsystem.', facts: [], symptoms: [] };
      })));
    }, totalDeadlineMs, signal);

    if (getRegistryVersion() !== startRegistryVersion) {
      throw fail('SNAPSHOT_MISMATCH', 409);
    }

    for (const id of targetSubsystems) {
      rawSubsystems[id] ||= { status: 'timed_out', checked_count: 0, note: 'Diagnostic collector exceeded total inspection deadline.', facts: [], symptoms: [] };
    }

    return {
      rawSubsystems,
      navigationIds: new Set(scopes.map(item => item.id)),
      restoredMode: isRestored,
      restoreBlocked: isRestoreBlocked,
      timezone,
      registryVersion: startRegistryVersion
    };
  }

  readTroubleshooterInputs.getRegistryVersion = getRegistryVersion;
  return readTroubleshooterInputs;
}

module.exports = { createTroubleshooterContextReader };
