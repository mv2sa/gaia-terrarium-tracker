import { deriveKeyAlerts, formatDecimalBytes, formatDurationAge } from './health-contract.js';

const CATEGORY_LABELS = Object.freeze({
  care_records: 'Care notes & records', media_uploads: 'Keeper uploads',
  media_raw_camera: 'Raw camera media', sensor_cache: 'Sensor history cache', database_files: 'Database files'
});

const SUB_LABELS = Object.freeze({
  core: 'Core enclosure records', observations: 'Observations', reports: 'Reports', history: 'History',
  resident_notes: 'Resident notes', resident_weights: 'Resident weights', resident_lengths: 'Resident lengths',
  care_profiles: 'Care profiles', config: 'Configuration', main: 'Primary database', main_db: 'Primary database',
  wal: 'Write-ahead log', shm: 'Shared-memory index', auth_db: 'Local Auth database', sensor_db: 'Sensor database'
});

const ROLE_LABELS = Object.freeze({
  notes: 'App data & notes', data: 'App data', app_data: 'App data', uploads: 'Keeper uploads',
  timelapse: 'Camera media', camera: 'Camera media', media_raw_camera: 'Camera media',
  scheduled_destination: 'Scheduled destination', backup_destination: 'Backup destination',
  destination: 'Backup destination', camera_backup_dest: 'Camera repository', camera_repository: 'Camera repository',
  export_staging: 'Export staging', staging: 'Export staging', tmp: 'Temporary staging',
  sensor_db: 'Sensor database', database: 'Database files'
});

const AUTHORITY_LABELS = Object.freeze({
  protected_resident_profile: 'Protected archived-resident profiles',
  protected_archived_resident_profiles: 'Protected archived-resident profiles',
  archived_resident_profiles: 'Protected archived-resident profiles',
  keeper_continuity: 'Keeper continuity',
  protected_profiles: 'Protected archived-resident profiles'
});

const NOTE_COPY = Object.freeze({
  logical_file_sizes_not_archive_or_hardlink_allocated_bytes: 'Uncompressed file sizes differ from archive sizes and disk space used.',
  point_in_time_per_pool_not_summed_no_quota_or_completion_guarantee: 'Free space is per pool, not a total, quota or guarantee of completion.',
  recorded_publication_verification_not_full_media_scrub: 'Recorded publication verification only; does not prove a full historical-media readback scrub.',
  whole_mixed_observation_files_and_enclosure_records: 'Includes whole mixed observation files and enclosure care records.',
  uploaded_and_reference_media_in_notes_root: 'Uploaded photos and reference media stored under enclosure records.',
  raw_camera_frames_only_generated_timelapses_excluded: 'Raw camera frames only; generated timelapses are excluded.',
  local_sensor_cache_not_canonical_db: 'Local JSONL sensor cache; excludes the canonical sensor database.',
  canonical_sensor_db_and_sidecars_lstat_only_no_db_open: 'Canonical sensor database and WAL/SHM sidecars measured by lstat without opening the database.',
  root_missing: 'Source directory does not exist yet.',
  stat_failed: 'Could not inspect this directory.',
  scan_limit_reached: 'Directory scan reached its safety limit; some entries were omitted.',
  omitted_non_regular_entries: 'Some non-regular or unreadable entries were omitted.',
  registry_unavailable: 'Enclosure registry could not be read.',
  sensor_authority_not_configured: 'Canonical sensor database is not configured.',
  sensor_authority_disabled: 'Canonical sensor database is disabled.',
  database_missing: 'Canonical sensor database file does not exist yet.',
  divergent_readings: 'Different paths on this pool reported divergent free-space readings.',
  process_identity_root: 'Measured under root process identity; reserved blocks may differ from non-root writes.',
  process_identity_unverified: 'Effective process identity could not be verified.'
});

const SCHEDULE_BADGES = Object.freeze({
  ready: { label: 'Ready', tone: 'ok' }, disabled: { label: 'Disabled', tone: 'info' },
  'invalid-configuration': { label: 'Configuration error', tone: 'error' }, unprotected: { label: 'Not yet verified', tone: 'warning' },
  running: { label: 'Running', tone: 'info' }, failed: { label: 'Failed', tone: 'error' },
  'reconciliation-required': { label: 'Reconciliation required', tone: 'warning' },
  'restore-fenced': { label: 'Restore fenced', tone: 'warning' }, 'journal-unavailable': { label: 'Journal unavailable', tone: 'error' }
});

const CAMERA_BADGES = Object.freeze({
  not_configured: { label: 'Not configured', tone: 'info' }, invalid_configuration: { label: 'Configuration error', tone: 'error' },
  disabled_restored_mode: { label: 'Disabled in restored mode', tone: 'warning' }, idle: { label: 'Not checked yet', tone: 'info' },
  ok: { label: 'Verified points', tone: 'ok' }, attention: { label: 'Needs attention', tone: 'warning' },
  unavailable: { label: 'Unavailable', tone: 'error' }
});

const STORAGE_BADGES = Object.freeze({
  complete: { label: 'Complete', tone: 'ok' }, partial: { label: 'Partial', tone: 'warning' }, unavailable: { label: 'Unavailable', tone: 'error' }
});

const CATEGORY_BADGES = Object.freeze({
  empty: { label: 'Empty', tone: 'info' }, missing: { label: 'Missing', tone: 'warning' },
  partial: { label: 'Partial', tone: 'warning' }, unavailable: { label: 'Unavailable', tone: 'error' }
});

const TONE_LABELS = Object.freeze({ error: 'Action needed', warning: 'Warning', info: 'Notice' });

function el(doc, tag, className, text) {
  const node = doc.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = String(text);
  return node;
}

function badge(doc, label, tone = 'info') {
  return el(doc, 'span', `setup-check-badge ${tone}`, label);
}

function humanizeToken(token, map) {
  if (!token) return 'Unknown';
  if (map && Object.hasOwn(map, token)) return map[token];
  const cleaned = String(token).replace(/[_-]+/g, ' ').trim();
  return cleaned ? `${cleaned[0].toUpperCase()}${cleaned.slice(1)}` : 'Unknown';
}

function translateNote(value, fallback = '') {
  if (!value) return fallback;
  if (Object.hasOwn(NOTE_COPY, value)) return NOTE_COPY[value];
  if (/^[a-z0-9_]+$/.test(value)) return `${humanizeToken(value)}.`;
  return value;
}

function formatClock(cadence) {
  if (!cadence) return '';
  return `${String(cadence.hour).padStart(2, '0')}:${String(cadence.minute).padStart(2, '0')}`;
}

function formatTimestamp(iso) {
  if (!iso) return 'Unavailable';
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) ? new Date(parsed).toISOString().replace('T', ' ').replace(/\.\d{3}Z$/, ' UTC') : String(iso);
}

function formatCount(count, singular, plural = `${singular}s`) {
  return Number.isSafeInteger(count) ? `${count.toLocaleString('en-US')} ${count === 1 ? singular : plural}` : 'Unavailable';
}

function formatExcludedAuthorities(list) {
  return Array.isArray(list) && list.length > 0
    ? `${list.map(item => humanizeToken(item, AUTHORITY_LABELS)).join(', ')} remain separate export scopes outside scheduled backups.`
    : 'Protected archived-resident profiles and keeper continuity remain separate export scopes.';
}

function scheduleBadgeFor(schedule) {
  if (schedule.state === 'running' && schedule.active_run?.in_process === false) return { label: 'Unconfirmed prior run record', tone: 'warning' };
  if (schedule.state === 'ready' && schedule.missed_run_pending) return { label: 'Missed run pending', tone: 'warning' };
  return SCHEDULE_BADGES[schedule.state] || { label: 'Unavailable', tone: 'error' };
}

function riskConditionText(condition) {
  if (condition === 'same-filesystem') return 'Same filesystem as source; not independent storage.';
  if (condition === 'different-filesystem-unverified') {
    return 'Different filesystem observed; fault-domain independence remains unverified.';
  }
  return 'Filesystem relationship unknown; fault-domain independence remains unverified.';
}

function addFact(doc, dl, label, value, { code = false } = {}) {
  const row = el(doc, 'div');
  row.appendChild(el(doc, 'dt', '', label));
  const dd = el(doc, 'dd');
  if (code && value) dd.appendChild(el(doc, 'code', '', value));
  else dd.textContent = value || 'Unavailable';
  row.appendChild(dd);
  dl.appendChild(row);
}

function collectScheduleAlerts(schedule, alerts) {
  const code = schedule.last_attempt?.error_code ? ` (${schedule.last_attempt.error_code})` : '';
  if (schedule.state === 'failed') {
    alerts.push({ tone: 'error', title: 'Scheduled backup failed', detail: schedule.latest_verified_cycle
      ? `The latest attempt failed${code}. Your earlier verified cycle remains recorded.`
      : `The latest scheduled attempt failed${code}. No verified scheduled cycle is recorded yet.` });
  } else if (schedule.state === 'reconciliation-required') {
    const latch = schedule.reconciliation_latched?.code ? ` (${schedule.reconciliation_latched.code})` : '';
    alerts.push({ tone: 'warning', title: 'Scheduled backup reconciliation required', detail: `An interrupted or uncertain scheduled cycle is latched for review${latch}.` });
  } else if (schedule.state === 'restore-fenced' || schedule.restore_fenced) {
    alerts.push({ tone: 'warning', title: 'Scheduled backups paused by restore fence', detail: 'A durable restore fence stays active after restore activity until an operator reviews the restored state and clears the fence manually.' });
  } else if (schedule.state === 'invalid-configuration') {
    alerts.push({ tone: 'error', title: 'Backup schedule configuration error', detail: 'Scheduled backup history is not inspected while schedule configuration is invalid. Ask the operator to review settings.' });
  } else if (schedule.state === 'journal-unavailable') {
    alerts.push({ tone: 'error', title: 'Backup schedule journal unavailable', detail: 'The installation could not read scheduled backup history. Refresh or ask the operator to inspect journal storage.' });
  } else if (schedule.state === 'unprotected') {
    alerts.push({ tone: 'warning', title: 'No verified scheduled cycle yet', detail: 'Daily scheduling is enabled, but no complete verified cycle has finished yet.' });
  }
  if (schedule.active_run && schedule.active_run.in_process === false) {
    alerts.push({ tone: 'warning', title: 'Unconfirmed prior run record', detail: 'A prior run record remains on disk and is not running in this process. Reconciliation is required before the next scheduled run.' });
  }
  if (schedule.missed_run_pending && schedule.state !== 'disabled') {
    const overdueCopy = schedule.due_day
      ? `No verified scheduled backup has completed for due day ${schedule.due_day}.`
      : 'A due scheduled backup has not completed yet.';
    alerts.push({ tone: 'warning', title: 'Missed scheduled run pending',
      detail: `${overdueCopy}${schedule.next_due_day ? ` Next scheduled run day: ${schedule.next_due_day}.` : ''}` });
  }
  if (schedule.retry_state?.terminal_for_day) {
    alerts.push({ tone: 'error', title: 'Daily retries exhausted',
      detail: `Retries stopped for ${schedule.retry_state.schedule_day || 'today'} after ${schedule.retry_state.attempts_for_day} attempts.` });
  }
}

function deriveDashboardAlerts(health, keySnapshot) {
  const alerts = [];
  const { schedule, camera_repository: camera, storage } = health;
  collectScheduleAlerts(schedule, alerts);
  if (camera.state === 'attention') {
    const obs = camera.observed;
    const issues = obs ? `${obs.corrupt_point_count} corrupt, ${obs.incomplete_publication_count} incomplete, ${obs.pending_dir_count} pending` : 'repository checks reported issues';
    alerts.push({ tone: 'warning', title: 'Camera repository needs attention', detail: `Recorded camera repository inspection found issues (${issues}). Camera points alone are not a complete recovery point.` });
  } else if (camera.state === 'invalid_configuration') {
    alerts.push({ tone: 'error', title: 'Camera repository configuration error', detail: 'Raw camera repository configuration is invalid. Check camera backup settings.' });
  } else if (camera.state === 'unavailable' && camera.configured) {
    alerts.push({ tone: 'warning', title: 'Camera repository check unavailable',
      detail: camera.previous_observed ? 'The latest camera repository check failed. Older recorded evidence is shown below.' : 'Camera repository status could not be checked right now.' });
  }
  if (storage.status === 'unavailable') {
    alerts.push({ tone: 'error', title: 'Source storage scan unavailable', detail: 'Live source storage could not be measured. Retry to inspect current footprint.' });
  } else if (storage.status === 'partial' || storage.truncated) {
    alerts.push({ tone: 'warning', title: 'Source storage measurement is partial',
      detail: storage.truncated ? 'Directory scanning hit its safety limit, so some entries were omitted from measured logical bytes.' : 'One or more storage categories could not be measured completely.' });
  }
  if (storage.pools.some(pool => pool.status === 'unavailable' || pool.status === 'divergent')) {
    alerts.push({ tone: 'warning', title: 'Filesystem headroom needs review', detail: 'At least one storage pool has unavailable or divergent capacity readings.' });
  }
  for (const keyAlert of deriveKeyAlerts(keySnapshot)) alerts.push(keyAlert);
  return alerts;
}

function renderAlertsSection(doc, alerts) {
  if (!alerts.length) return null;
  const section = el(doc, 'section', 'backup-health-alerts');
  section.setAttribute('aria-label', 'Backup attention alerts');
  const list = el(doc, 'ul', 'backup-health-alert-list');
  for (const alert of alerts) {
    const item = el(doc, 'li', 'backup-health-alert-item');
    item.dataset.tone = alert.tone;
    const head = el(doc, 'div', 'backup-health-alert-head');
    head.appendChild(badge(doc, TONE_LABELS[alert.tone] || 'Notice', alert.tone));
    head.appendChild(el(doc, 'strong', '', alert.title));
    item.appendChild(head);
    item.appendChild(el(doc, 'p', '', alert.detail));
    list.appendChild(item);
  }
  section.appendChild(list);
  return section;
}

function renderCycleDetails(doc, schedule, cycle) {
  const details = el(doc, 'details', 'backup-health-details');
  details.dataset.healthDisclosure = 'cycle-details';
  details.appendChild(el(doc, 'summary', '', 'Cycle details & coverage disclosures'));
  const dl = el(doc, 'dl', 'backup-health-facts');
  addFact(doc, dl, 'Cycle cutoff', formatTimestamp(cycle.cutoff));
  addFact(doc, dl, 'Completed', formatTimestamp(cycle.completed_at));
  addFact(doc, dl, 'App & sensor cutoff', formatTimestamp(cycle.track1_cutoff));
  addFact(doc, dl, 'Camera media cutoff', formatTimestamp(cycle.track2_cutoff));
  addFact(doc, dl, 'Track skew', cycle.track_skew_seconds === null ? 'Unavailable' : `${Math.round(cycle.track_skew_seconds)}s`);
  if (cycle.track1) {
    addFact(doc, dl, 'App archive size', formatDecimalBytes(cycle.track1.archive_bytes));
    addFact(doc, dl, 'Destination', cycle.track1.destination_id || 'Unavailable', { code: Boolean(cycle.track1.destination_id) });
    addFact(doc, dl, 'Sensor snapshot', formatTimestamp(cycle.track1.sensor_snapshot_time));
    addFact(doc, dl, 'Filesystem relationship', riskConditionText(cycle.track1.risk_condition));
  }
  if (cycle.track2) {
    addFact(doc, dl, 'Camera point logical size', formatDecimalBytes(cycle.track2.point_logical_bytes));
    addFact(doc, dl, 'Camera files', formatCount(cycle.track2.files, 'file'));
    if (cycle.track2.transferred_files !== null || cycle.track2.reused_files !== null) {
      addFact(doc, dl, 'Camera transfer vs reuse',
        `${formatCount(cycle.track2.transferred_files ?? 0, 'transferred file')} (${formatDecimalBytes(cycle.track2.transferred_bytes)}) · ${formatCount(cycle.track2.reused_files ?? 0, 'reused file')}`);
    }
  }
  addFact(doc, dl, 'Encryption', cycle.encryption === 'plain' ? 'Plain archive · unencrypted' : (cycle.encryption || 'Plain archive · unencrypted'));
  addFact(doc, dl, 'Fault-domain independence', 'Unverified · readback receipts do not prove independent hardware or site.');
  addFact(doc, dl, 'Integrity basis', translateNote(cycle.integrity_basis,
    'Recorded publication verification only; does not prove a full historical-media readback scrub.'));
  addFact(doc, dl, 'Excluded specialized authorities', formatExcludedAuthorities(
    cycle.specialized_authorities_excluded.length ? cycle.specialized_authorities_excluded : schedule.specialized_authorities_excluded
  ));
  addFact(doc, dl, 'Cycle ID', cycle.cycle_id, { code: true });
  details.appendChild(dl);
  return details;
}

function renderLastVerifiedCard(doc, schedule) {
  const card = el(doc, 'article', 'backup-health-card');
  const head = el(doc, 'div', 'backup-health-card-head');
  head.appendChild(el(doc, 'h5', '', 'Last verified scheduled cycle'));
  const cycle = schedule.latest_verified_cycle;
  const emptyStates = {
    not_inspected_when_disabled: ['Not inspected', 'info', 'History not inspected', ''],
    not_inspected_config_invalid: ['Configuration error', 'error', 'History not inspected',
      'Scheduled backup history is not inspected while schedule configuration is invalid.'],
    unavailable: ['Unavailable', 'error', 'Journal unavailable',
      'Scheduled backup history could not be read from the journal.']
  };
  if (Object.hasOwn(emptyStates, schedule.history_visibility)) {
    const [bLabel, bTone, hero, note] = emptyStates[schedule.history_visibility];
    head.appendChild(badge(doc, bLabel, bTone));
    card.appendChild(head);
    card.appendChild(el(doc, 'p', 'backup-health-hero-text', hero));
    if (note) card.appendChild(el(doc, 'p', 'backup-health-note', note));
    return card;
  }
  if (!cycle) {
    head.appendChild(badge(doc, 'Not yet verified', 'warning'));
    card.appendChild(head);
    card.appendChild(el(doc, 'p', 'backup-health-hero-text', 'No verified cycle yet'));
    card.appendChild(el(doc, 'p', 'backup-health-note', 'No complete scheduled application, sensor, and camera cycle has been verified yet.'));
    return card;
  }
  head.appendChild(badge(doc, 'Verified', 'ok'));
  card.appendChild(head);
  card.appendChild(el(doc, 'p', 'backup-health-hero-metric',
    schedule.rpo_age_seconds === null ? 'Verified cycle recorded' : `${formatDurationAge(schedule.rpo_age_seconds)} ago`));
  card.appendChild(el(doc, 'p', 'backup-health-submetric', `Cutoff: ${formatTimestamp(cycle.cutoff)} · Day ${cycle.schedule_day}`));
  card.appendChild(el(doc, 'p', 'backup-health-submetric', `Completed: ${formatTimestamp(cycle.completed_at)}`));
  const chips = el(doc, 'div', 'backup-health-chip-row');
  chips.appendChild(el(doc, 'span', 'backup-health-chip', 'Plain archive · unencrypted'));
  chips.appendChild(el(doc, 'span', 'backup-health-chip', 'Independence unverified'));
  if (cycle.track1?.archive_bytes) chips.appendChild(el(doc, 'span', 'backup-health-chip', `App archive: ${formatDecimalBytes(cycle.track1.archive_bytes)}`));
  if (cycle.track2?.point_logical_bytes) chips.appendChild(el(doc, 'span', 'backup-health-chip', `Camera point: ${formatDecimalBytes(cycle.track2.point_logical_bytes)}`));
  card.appendChild(chips);
  card.appendChild(el(doc, 'p', 'backup-health-note',
    'Actual cycle age shown for information only. Recorded publication checks do not prove a full historical-media readback scrub.'));
  card.appendChild(renderCycleDetails(doc, schedule, cycle));
  return card;
}

function renderScheduleCard(doc, schedule) {
  const card = el(doc, 'article', 'backup-health-card');
  const head = el(doc, 'div', 'backup-health-card-head');
  head.appendChild(el(doc, 'h5', '', 'Daily schedule'));
  const statusBadge = scheduleBadgeFor(schedule);
  head.appendChild(badge(doc, statusBadge.label, statusBadge.tone));
  card.appendChild(head);
  if (!schedule.schedule_enabled && schedule.state === 'disabled') {
    card.appendChild(el(doc, 'p', 'backup-health-hero-text', 'Scheduling is off'));
    card.appendChild(el(doc, 'p', 'backup-health-note',
      'Manual backups and restores are still available.'));
    return card;
  }
  const cadenceLine = schedule.cadence
    ? `Daily at ${formatClock(schedule.cadence)}${schedule.timezone ? ` (${schedule.timezone})` : ''}`
    : 'Schedule cadence unavailable';
  card.appendChild(el(doc, 'p', 'backup-health-hero-metric', cadenceLine));
  if (schedule.next_due_day) card.appendChild(el(doc, 'p', 'backup-health-submetric', `Next civil run day: ${schedule.next_due_day}`));
  const lines = el(doc, 'ul', 'backup-health-meta-list');
  if (schedule.active_run) {
    lines.appendChild(el(doc, 'li', '', schedule.active_run.in_process
      ? `Backup cycle running: ${humanizeToken(schedule.active_run.phase || schedule.active_run.status)} for ${schedule.active_run.schedule_day || 'current day'} (started ${formatTimestamp(schedule.active_run.started_at)}).`
      : 'Unconfirmed prior run record: a prior run record remains on disk and is not running in this process. Reconciliation is required before the next scheduled run.'));
  }
  if (schedule.missed_run_pending) {
    lines.appendChild(el(doc, 'li', '', schedule.due_day
      ? `Missed run pending: no verified scheduled backup has completed for due day ${schedule.due_day}.`
      : 'Missed run pending: a due scheduled backup has not completed yet.'));
  }
  if (schedule.retry_state) {
    const r = schedule.retry_state;
    lines.appendChild(el(doc, 'li', '', r.terminal_for_day
      ? `Retries exhausted for ${r.schedule_day || 'today'} after ${r.attempts_for_day} attempts${r.last_error_code ? ` (${r.last_error_code})` : ''}.`
      : `Retry pending: attempt ${r.attempts_for_day} failed; next retry ${formatTimestamp(r.next_retry_at)}.`));
  }
  if (schedule.reconciliation_latched) {
    lines.appendChild(el(doc, 'li', '',
      `Reconciliation hold latched for ${schedule.reconciliation_latched.schedule_day || 'recent cycle'} (${schedule.reconciliation_latched.code || 'review required'}).`));
  }
  if (schedule.restore_fenced) {
    lines.appendChild(el(doc, 'li', '',
      'Restore fence active: a durable restore fence stays active after restore activity until an operator reviews the restored state and clears the fence manually.'));
  }
  if (schedule.last_attempt && schedule.last_attempt.status !== 'verified') {
    lines.appendChild(el(doc, 'li', '',
      `Last attempt (${schedule.last_attempt.schedule_day || 'recent'}): ${humanizeToken(schedule.last_attempt.status)}${schedule.last_attempt.error_code ? ` (${schedule.last_attempt.error_code})` : ''}.`));
  }
  lines.appendChild(el(doc, 'li', '',
    `Encryption mode: ${schedule.encryption_mode === 'plain' ? 'Plain archive (unencrypted)' : 'Unavailable'}. ${formatExcludedAuthorities(schedule.specialized_authorities_excluded)}`));
  card.appendChild(lines);
  return card;
}

function sumKnownCategoryBytes(categories) {
  let total = 0n;
  let knownCount = 0;
  for (const cat of categories) {
    if (cat.logical_bytes !== null) { total += BigInt(cat.logical_bytes); knownCount += 1; }
  }
  return { total, knownCount };
}

function sharePercent(bytesString, total) {
  if (bytesString === null || total <= 0n) return 0;
  const part = BigInt(bytesString);
  if (part <= 0n) return 0;
  return Math.max(1, Math.min(100, Number((part * 100n + total / 2n) / total)));
}

function renderStorageCategoryRow(doc, cat, total) {
  const row = el(doc, 'div', 'backup-health-storage-row');
  const rowHead = el(doc, 'div', 'backup-health-storage-row-head');
  const labelWrap = el(doc, 'div', 'backup-health-storage-label');
  const labelText = CATEGORY_LABELS[cat.id] || humanizeToken(cat.id);
  labelWrap.appendChild(el(doc, 'strong', '', labelText));
  if (cat.status !== 'ok' && CATEGORY_BADGES[cat.status]) {
    labelWrap.appendChild(badge(doc, CATEGORY_BADGES[cat.status].label, CATEGORY_BADGES[cat.status].tone));
  }
  if (cat.omitted_entries > 0) labelWrap.appendChild(badge(doc, `${cat.omitted_entries} omitted`, 'warning'));
  rowHead.appendChild(labelWrap);
  const metrics = el(doc, 'div', 'backup-health-storage-metrics');
  metrics.appendChild(el(doc, 'span', 'backup-health-bytes', formatDecimalBytes(cat.logical_bytes)));
  if (cat.file_count !== null) metrics.appendChild(el(doc, 'span', 'backup-health-count', formatCount(cat.file_count, 'file')));
  rowHead.appendChild(metrics);
  row.appendChild(rowHead);

  if (cat.status !== 'unavailable' && cat.logical_bytes !== null && total > 0n) {
    const bar = el(doc, 'progress', 'backup-health-bar');
    bar.max = 100;
    bar.value = sharePercent(cat.logical_bytes, total);
    bar.setAttribute('aria-label', `${labelText} share of measured source logical bytes`);
    row.appendChild(bar);
  }

  const disabledDatabase = cat.id === 'database_files'
    && (cat.reason === 'sensor_authority_disabled' || cat.reason === 'sensor_authority_not_configured');
  if (disabledDatabase) {
    row.appendChild(el(doc, 'p', 'backup-health-row-note', translateNote(cat.reason)));
    const inspectionDetail = translateNote(cat.attribution_note);
    if (inspectionDetail) {
      const inspection = el(doc, 'details', 'backup-health-subdetails');
      inspection.dataset.healthDisclosure = `inspection-${cat.id}`;
      inspection.appendChild(el(doc, 'summary', '', 'File inspection details'));
      inspection.appendChild(el(doc, 'p', 'backup-health-row-note', inspectionDetail));
      row.appendChild(inspection);
    }
  } else {
    const notes = [translateNote(cat.attribution_note), translateNote(cat.reason)].filter(Boolean);
    if (notes.length) row.appendChild(el(doc, 'p', 'backup-health-row-note', notes.join(' ')));
  }
  if (cat.sub_breakdown.length > 0) {
    const subDetails = el(doc, 'details', 'backup-health-subdetails');
    subDetails.dataset.healthDisclosure = `sub-${cat.id}`;
    subDetails.appendChild(el(doc, 'summary', '', `${labelText} breakdown (${cat.sub_breakdown.length})`));
    const subList = el(doc, 'ul', 'backup-health-sub-list');
    for (const sub of cat.sub_breakdown) {
      const subItem = el(doc, 'li', 'backup-health-sub-item');
      subItem.appendChild(el(doc, 'span', '', humanizeToken(sub.id, SUB_LABELS)));
      subItem.appendChild(el(doc, 'span', 'backup-health-bytes',
        `${formatDecimalBytes(sub.logical_bytes)}${sub.file_count !== null ? ` · ${formatCount(sub.file_count, 'file')}` : ''}`));
      subList.appendChild(subItem);
    }
    subDetails.appendChild(subList);
    row.appendChild(subDetails);
  }
  return row;
}

function renderStorageSection(doc, storage) {
  const panel = el(doc, 'section', 'backup-health-panel');
  panel.setAttribute('aria-label', 'Source storage breakdown');
  const head = el(doc, 'div', 'backup-health-panel-head');
  const titleGroup = el(doc, 'div', 'backup-health-panel-title');
  titleGroup.appendChild(el(doc, 'h5', '', 'Source storage breakdown'));
  titleGroup.appendChild(el(doc, 'span', 'backup-health-unit-chip', 'Source logical bytes'));
  head.appendChild(titleGroup);
  const badgeGroup = el(doc, 'div', 'backup-health-badge-group');
  const stBadge = STORAGE_BADGES[storage.status] || STORAGE_BADGES.unavailable;
  badgeGroup.appendChild(badge(doc, stBadge.label, stBadge.tone));
  if (storage.truncated) badgeGroup.appendChild(badge(doc, 'Truncated', 'warning'));
  head.appendChild(badgeGroup);
  panel.appendChild(head);

  const { total, knownCount } = sumKnownCategoryBytes(storage.categories);
  const totalStr = knownCount > 0 ? formatDecimalBytes(total.toString()) : 'Unavailable';
  const terrariumNote = storage.registry_status === 'unavailable'
    ? 'Enclosure registry unavailable' : formatCount(storage.terrarium_count, 'enclosure');
  const measuredNote = storage.measured_at ? ` · Measured ${formatTimestamp(storage.measured_at)}` : '';
  panel.appendChild(el(doc, 'p', 'backup-health-submetric',
    `Measured source logical total: ${totalStr} · ${terrariumNote}${measuredNote}`));
  panel.appendChild(el(doc, 'p', 'backup-health-note',
    translateNote(storage.allocation_note, NOTE_COPY.logical_file_sizes_not_archive_or_hardlink_allocated_bytes)));

  const list = el(doc, 'div', 'backup-health-storage-list');
  for (const cat of storage.categories) list.appendChild(renderStorageCategoryRow(doc, cat, total));
  panel.appendChild(list);
  return panel;
}

function poolIdentityBadge(identity) {
  if (typeof identity === 'string') {
    if (identity === 'verified' || identity === 'verified_device' || identity === 'verified_common_device') {
      return { label: 'Verified device', tone: 'ok' };
    }
    if (identity === 'unpooled') return { label: 'Unpooled', tone: 'warning' };
    return { label: humanizeToken(identity), tone: 'info' };
  }
  if (identity && typeof identity === 'object' && (identity.verified === true || (identity.verified !== false && identity.dev !== undefined))) {
    return { label: 'Verified device', tone: 'ok' };
  }
  return { label: 'Unpooled', tone: 'warning' };
}

function poolStatusBadge(status, provisional) {
  if (status === 'ready' || status === 'ok' || status === 'available' || status === 'sufficient') {
    return provisional ? { label: 'Provisional', tone: 'warning' } : { label: 'Available', tone: 'ok' };
  }
  if (status === 'provisional' || status === 'divergent') return { label: humanizeToken(status), tone: 'warning' };
  if (status === 'unavailable' || status === 'unknown') return { label: 'Unavailable', tone: 'error' };
  return { label: humanizeToken(status), tone: 'warning' };
}

function renderHeadroomSection(doc, storage) {
  const panel = el(doc, 'section', 'backup-health-panel');
  panel.setAttribute('aria-label', 'Filesystem headroom');
  const head = el(doc, 'div', 'backup-health-panel-head');
  const titleGroup = el(doc, 'div', 'backup-health-panel-title');
  titleGroup.appendChild(el(doc, 'h5', '', 'Filesystem headroom'));
  titleGroup.appendChild(el(doc, 'span', 'backup-health-unit-chip', 'Point-in-time check'));
  head.appendChild(titleGroup);
  panel.appendChild(head);
  panel.appendChild(el(doc, 'p', 'backup-health-note',
    translateNote(storage.headroom_note, NOTE_COPY.point_in_time_per_pool_not_summed_no_quota_or_completion_guarantee)));
  if (!storage.pools.length) {
    panel.appendChild(el(doc, 'p', 'backup-health-row-note', 'No filesystem headroom pools were reported for this snapshot.'));
    return panel;
  }
  const grid = el(doc, 'div', 'backup-health-pool-grid');
  for (const pool of storage.pools) {
    const card = el(doc, 'article', 'backup-health-pool-card');
    const poolHead = el(doc, 'div', 'backup-health-pool-head');
    poolHead.appendChild(el(doc, 'strong', '', humanizeToken(pool.pool_id)));
    const badges = el(doc, 'div', 'backup-health-badge-group');
    const idBadge = poolIdentityBadge(pool.filesystem_identity);
    badges.appendChild(badge(doc, idBadge.label, idBadge.tone));
    const statusBadge = poolStatusBadge(pool.status, pool.provisional);
    badges.appendChild(badge(doc, statusBadge.label, statusBadge.tone));
    poolHead.appendChild(badges);
    card.appendChild(poolHead);
    const availableCopy = pool.available_bytes === null || pool.status === 'unavailable'
      ? 'Free space unavailable'
      : pool.status === 'divergent'
        ? `${formatDecimalBytes(pool.available_bytes)} (divergent readings)`
        : `${formatDecimalBytes(pool.available_bytes)} available`;
    card.appendChild(el(doc, 'p', 'backup-health-pool-available', availableCopy));
    if (pool.roles.length > 0) {
      const roles = el(doc, 'div', 'backup-health-chip-row');
      for (const role of pool.roles) roles.appendChild(el(doc, 'span', 'backup-health-chip', humanizeToken(role, ROLE_LABELS)));
      card.appendChild(roles);
    }
    const notes = [];
    if (pool.process_identity) notes.push(`Process identity: ${humanizeToken(pool.process_identity)}.`);
    if (pool.provisional) notes.push('Provisional reading; target path may not exist yet.');
    if (pool.provisional_members_excluded === true) notes.push('Provisional members were excluded from pool grouping.');
    else if (typeof pool.provisional_members_excluded === 'number' && pool.provisional_members_excluded > 0) {
      notes.push(`${formatCount(pool.provisional_members_excluded, 'provisional member')} excluded from pool grouping.`);
    } else if (Array.isArray(pool.provisional_members_excluded) && pool.provisional_members_excluded.length > 0) {
      notes.push(`Excluded provisional members: ${pool.provisional_members_excluded.join(', ')}.`);
    }
    if (pool.reason) notes.push(translateNote(pool.reason));
    if (notes.length > 0) card.appendChild(el(doc, 'p', 'backup-health-row-note', notes.join(' ')));
    grid.appendChild(card);
  }
  panel.appendChild(grid);
  return panel;
}

function renderObservedCameraFacts(doc, observed, { olderEvidence = false, checkedAt = null } = {}) {
  const wrap = el(doc, 'div', olderEvidence ? 'backup-health-camera-older' : 'backup-health-camera-observed');
  if (olderEvidence) {
    wrap.appendChild(el(doc, 'p', 'backup-health-older-banner',
      `Older evidence: the latest camera repository check failed or is unavailable. Showing recorded observation from ${formatTimestamp(observed.checked_at || checkedAt)}.`));
  }
  const dl = el(doc, 'dl', 'backup-health-facts');
  addFact(doc, dl, 'Verified camera points', formatCount(observed.verified_point_count, 'point'));
  addFact(doc, dl, 'Latest point age', observed.rpo_age_seconds === null ? 'Unavailable' : `${formatDurationAge(observed.rpo_age_seconds)} ago`);
  addFact(doc, dl, 'Last checked', formatTimestamp(observed.checked_at || checkedAt));
  addFact(doc, dl, 'Latest point cutoff', formatTimestamp(observed.latest_point?.inventory_iso));
  addFact(doc, dl, 'Latest point logical size', formatDecimalBytes(observed.latest_point?.point_logical_bytes ?? null));
  addFact(doc, dl, 'Hardlink-deduplicated allocated size', formatDecimalBytes(observed.allocated_bytes));
  addFact(doc, dl, 'Unique stored files (inodes)', observed.unique_inodes === null ? 'Unavailable' : observed.unique_inodes.toLocaleString('en-US'));
  addFact(doc, dl, 'Repository findings',
    `${observed.corrupt_point_count} corrupt · ${observed.incomplete_publication_count} incomplete · ${observed.pending_dir_count} pending`);
  wrap.appendChild(dl);
  wrap.appendChild(el(doc, 'p', 'backup-health-row-note',
    translateNote(observed.bitrot_scrub_note, 'Recorded publication metadata is checked here; this does not prove a full historical-media readback scrub.')));
  return wrap;
}

function renderCameraSection(doc, camera, { cameraChecking = false, refreshing = false } = {}) {
  const panel = el(doc, 'section', 'backup-health-panel');
  panel.setAttribute('aria-label', 'Raw camera repository');
  const head = el(doc, 'div', 'backup-health-panel-head');
  const titleGroup = el(doc, 'div', 'backup-health-panel-title');
  titleGroup.appendChild(el(doc, 'h5', '', 'Raw camera repository'));
  const camBadge = camera.state === 'ok' && (!camera.observed || camera.observed.verified_point_count === 0)
    ? { label: 'No verified points', tone: 'info' }
    : (CAMERA_BADGES[camera.state] || CAMERA_BADGES.unavailable);
  titleGroup.appendChild(badge(doc, camBadge.label, camBadge.tone));
  head.appendChild(titleGroup);

  const checkBtn = el(doc, 'button', 'btn secondary small', cameraChecking ? 'Checking camera repository…' : 'Check camera repository');
  checkBtn.type = 'button';
  checkBtn.id = 'backup-health-camera-refresh';
  checkBtn.disabled = cameraChecking || refreshing || !camera.configured
    || camera.state === 'disabled_restored_mode' || camera.state === 'invalid_configuration';
  head.appendChild(checkBtn);
  panel.appendChild(head);
  panel.appendChild(el(doc, 'p', 'backup-health-note',
    'Camera media only. This is not a complete Gaia backup.'));
  if (cameraChecking) panel.appendChild(el(doc, 'p', 'backup-health-submetric', 'Checking camera repository… Other backup health details stay visible.'));

  const emptyNotes = {
    not_configured: 'No standalone or scheduled raw camera repository is configured on this installation.',
    disabled_restored_mode: 'Camera repository checks are disabled while this installation is in restored mode.',
    invalid_configuration: 'Camera repository configuration is invalid. Ask the operator to review configuration before checking.',
    idle: 'Not inspected during initial load. Use Check camera repository to inspect recorded camera points and deduplicated allocation.'
  };
  if (camera.observed) panel.appendChild(renderObservedCameraFacts(doc, camera.observed, { olderEvidence: false, checkedAt: camera.checked_at }));
  else if (camera.previous_observed) panel.appendChild(renderObservedCameraFacts(doc, camera.previous_observed, { olderEvidence: true, checkedAt: camera.previous_observed.checked_at }));
  else panel.appendChild(el(doc, 'p', 'backup-health-row-note', emptyNotes[camera.state] || 'Camera repository status is currently unavailable. Retry when repository storage is reachable.'));
  return panel;
}

export function renderBackupHealthDashboard(doc, container, health, { keySnapshot = null, cameraChecking = false, refreshing = false } = {}) {
  container.replaceChildren();
  if (!health) return;
  const alertsNode = renderAlertsSection(doc, deriveDashboardAlerts(health, keySnapshot));
  if (alertsNode) container.appendChild(alertsNode);
  const summaryGrid = el(doc, 'div', 'backup-health-summary-grid');
  summaryGrid.appendChild(renderLastVerifiedCard(doc, health.schedule));
  summaryGrid.appendChild(renderScheduleCard(doc, health.schedule));
  container.appendChild(summaryGrid);
  container.appendChild(renderStorageSection(doc, health.storage));
  container.appendChild(renderHeadroomSection(doc, health.storage));
  container.appendChild(renderCameraSection(doc, health.camera_repository, { cameraChecking, refreshing }));
}
