'use strict';

const nodeCrypto = require('crypto');
const { redactText } = require('./redaction');
const { copyEvidenceValue } = require('./evidence-value');
const { formatRecordValue, formatRecordLabel, MAX_RECORDS_PER_SECTION } = require('./projection-helpers');
const { dateBounds, createOmissionLedger, priority } = require('./projection-budget');
const { INVENTORY_VERSION, extractScalarInventory } = require('./scalar-inventory');
const { filterObservationFilesByRange } = require('../data-report-period');
const { parseStrictIsoTimestamp } = require('../report-changes');
const { withAnchoredDirs, assertProcFdPath } = require('../resident-care-anchor');

const PROJECTION_VERSION = 'keeper-projection-v4';
const PROMPT_LIMIT_BYTES = 32000;
const MAX_PROJECTION_CHARS = 100000;
// Exact fixed footer charged when any omission exists (disclaimer + its newline).
const OMISSION_FOOTER_BYTES = 72;
const STATES = new Set(['included', 'not_included', 'empty', 'unavailable', 'not_measured', 'not_applicable', 'partial']);
// Closed unit hints for actual configuration producer fields. Only a timer's canonical
// duration_minutes (validated by lib/report-change-fields.js before projection) carries a unit;
// unknown fields remain unitless rather than gaining a guessed measurement unit.
const TIMER_DURATION_FIELDS = /^schedules\.(?:main_lights|fogger|mist_king|uvb_lights\.timer|ventilation\.timer)\[\d+\]\.duration_minutes$/;
const fail = code => Object.assign(new Error(code), { code, status: 413 });
const dateOf = value => typeof value === 'string' ? value : value?.date || value?.timestamp || value?.window?.start_at || value?.from?.date;

function configurationUnit(field, value) {
  return TIMER_DURATION_FIELDS.test(String(field || '')) && typeof value === 'number' && Number.isFinite(value) ? 'min' : null;
}

function configSide(event, side) {
  const explicit = event[`${side}_value_state`];
  const state = explicit || (event[`${side}_value_available`] === false ? 'unavailable' : Object.hasOwn(event, `${side}_value`) ? 'recorded' : 'unavailable');
  const value = state === 'recorded' ? event[`${side}_value`] ?? null : null;
  const unit = state === 'recorded' ? configurationUnit(event.field, value) : null;
  return { state, value, display: state === 'recorded' ? event[`${side}_display`] ?? (event[`${side}_value`] === null ? 'Recorded null' : null) : state,
    ...(unit ? { unit } : {}) };
}

function strictNoteTimestampInWindow(timestamp, startMs, endMs) {
  const parsed = parseStrictIsoTimestamp(timestamp);
  return parsed !== null && parsed.ms >= startMs && parsed.ms < endMs;
}

function readAnchoredObservationText(fs, path, ctx, file) {
  let fd;
  try {
    fd = fs.openSync(`/proc/self/fd/${ctx.dirFd}/${file}`,
      fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  } catch (error) {
    if (error.code === 'ENOENT') return '';
    throw error;
  }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1) throw Object.assign(new Error('Unsafe observation file.'), { code: 'OBSERVATION_PATH_UNSAFE' });
    assertProcFdPath(fs, fd, path.join(ctx.dirWant, file), 'KEEPER_AI_NOTES');
    return fs.readFileSync(fd, 'utf8');
  } finally {
    fs.closeSync(fd);
  }
}

function withWeeklyNotes({ report, scope, fs, path, notesDir }) {
  const section = report.sections?.find(item => item.key === 'notes');
  if (!section || section.state === 'not_applicable') return report;
  const period = report.period, logs = [];
  let state = 'empty', reason = null;
  try {
    if (!Number.isSafeInteger(period?.startMs) || !Number.isSafeInteger(period?.endMs)) {
      throw new Error('Invalid weekly period bounds.');
    }
    withAnchoredDirs(fs, path, notesDir, [scope.id, 'observations'], false, ctx => {
      if (!ctx) return;
      const files = fs.readdirSync(`/proc/self/fd/${ctx.dirFd}`);
      for (const file of filterObservationFilesByRange(files, period.startDate, period.endDate)) {
        const content = readAnchoredObservationText(fs, path, ctx, file);
        for (const line of content.split('\n')) {
          if (!line.trim()) continue;
          try {
            const entry = JSON.parse(line);
            if (entry?.type === 'caretaker_note' && typeof entry.note === 'string' &&
                strictNoteTimestampInWindow(entry.timestamp, period.startMs, period.endMs)) {
              logs.push({ date: file.slice(0, 10), timestamp: entry.timestamp, note: entry.note });
            }
          } catch (_) {}
        }
      }
      ctx.recheck();
    }, 'KEEPER_AI_NOTES');
    if (logs.length) state = 'included';
  } catch (_) { state = 'unavailable'; reason = 'source_unavailable'; logs.length = 0; }
  return { ...report, sections: report.sections.map(item => item === section ? { ...item, state, reason, records: logs } : item) };
}

function projectWeeklyGaps(gaps) {
  if (!Array.isArray(gaps)) return [];
  return gaps.filter(g => g && typeof g === 'object' && typeof g.reason === 'string' && g.reason.trim() &&
    Number.isSafeInteger(g.count) && g.count > 0 && typeof g.first_at === 'string' && typeof g.last_at === 'string')
    .map(g => ({ reason: g.reason, count: g.count, first_at: g.first_at, last_at: g.last_at }));
}

function projectWeeklyComparisons({ report, includedSections, collection, add }) {
  if (!Array.isArray(report.weekly?.periods)) return;
  if (!includedSections.includes('Weekly Comparisons')) includedSections.push('Weekly Comparisons');
  collection(report.weekly.periods, 'weekly.periods', periodItem => {
    const probes = periodItem.probes || [];
    add(`ev_weekly_${periodItem.key}_status`, `Weekly ${periodItem.key} status`, {
      type: 'weekly_period_status', period_key: periodItem.key, start_date: periodItem.startDate,
      end_date: periodItem.endDate, status: periodItem.status, probe_count: probes.length,
      coverage_gap_provenance: projectWeeklyGaps(periodItem.coverage_gap_provenance)
    }, 'Weekly Comparisons');
    collection(probes, 'weekly.probes', (probe, index) => {
      for (const metric of ['temp_c', 'humidity_pct']) {
        const data = probe[metric] || {};
        add(`ev_weekly_${periodItem.key}_${index + 1}_${metric}`, `Weekly ${periodItem.key} ${probe.label} ${metric}`, {
          type: 'weekly_comparison_metric', period_key: periodItem.key, start_date: periodItem.startDate,
          end_date: periodItem.endDate, recorded_label: probe.label, name: probe.label, series_id: probe.series_id,
          metric, unit: metric === 'temp_c' ? 'C' : '%RH', sample_count: data.samples, mean: data.mean,
          coverage_pct: data.coverage_pct, basis: 'sample_mean_over_full_7_day_period',
          continuity: 'unverified_across_periods'
        }, 'Weekly Comparisons');
      }
    });
  });
}

function buildReportProjection({ report, savedAt, includeNotes = false, model = { id: 'unknown', name: 'Unknown' }, crypto = nodeCrypto }) {
  if (!report || typeof report.scope?.id !== 'string' || !report.scope.id.trim()) throw fail('PROJECTION_INVALID_SCOPE');
  const scopeName = redactText(report.scope.name || report.scope.id);
  const period = report.period || {};
  const periodMeta = copyEvidenceValue({ startDate: period.startDate ?? period.start ?? null, endDate: period.endDate ?? period.end ?? null,
    timezone: period.timezone ?? null, instantIso: period.instantIso ?? savedAt ?? null, finalDatePartial: period.finalDatePartial ?? null });
  const evidenceMap = new Map(), candidates = [], ledger = createOmissionLedger(), manifestSections = [], includedSections = [];
  let records = 0;
  const tempUnit = report.temperature_unit || 'c';
  const lines = [
    `=== ENCLOSURE SNAPSHOT: ${scopeName} ===`,
    `Period: ${JSON.stringify(periodMeta)}`,
    `Temperature unit: ${tempUnit}`,
    `Measurements: canonical temp_c values are recorded in Celsius (C) despite any report display unit preference (${tempUnit}); use recorded values directly without AI conversion.`
  ];
  function add(id, label, value, section, note = false, _optional = false) {
    if (candidates.length >= 1000) throw fail('PROJECTION_TOO_LARGE');
    candidates.push({ id, label: redactText(String(label)), value, section: redactText(section), note, priority: priority(id, value) });
  }
  function collection(array, name, visit) {
    if (!Array.isArray(array)) return;
    records += array.length;
    if (array.length > MAX_RECORDS_PER_SECTION) {
      ledger.add({ path: name, count: array.length - MAX_RECORDS_PER_SECTION, ...dateBounds(array, MAX_RECORDS_PER_SECTION, dateOf) });
    }
    array.slice(0, MAX_RECORDS_PER_SECTION).forEach(visit);
  }
  add('ev_report_period', 'Recorded report interval', periodMeta, 'Report context');
  for (const section of report.sections || []) {
    if (!STATES.has(section.state)) throw fail('PROJECTION_INVALID_STATE');
    const key = String(section.key), label = redactText(section.label || key), list = section.records || [];
    const state = key === 'notes' && !includeNotes ? 'not_included' : section.state;
    const reason = state === 'not_included' && key === 'notes' ? 'notes_excluded' : section.reason ?? null;
    manifestSections.push(copyEvidenceValue({ key, label, state, reason, record_count: list.length }));
    if (state === 'not_included') { ledger.add({ path: key, count: list.length, reason: 'not_included' }); continue; }
    includedSections.push(label); lines.push(`[SECTION: ${label} (State: ${state})]`);
    if (state !== 'included') add(`ev_${key}_${state}`, `${label} status`, { state, reason }, label);
    if (['included', 'partial'].includes(state)) collection(list, key, (record, index) => {
      const freeform = key === 'notes' || typeof record === 'string';
      if (freeform && !includeNotes) {
        ledger.add({ path: key, count: 1, reason: 'freeform_excluded' });
        return;
      }
      const value = freeform ? { ...(typeof record === 'string' ? { content: record } : record), type: 'untrusted_keeper_note', untrusted: true } : record;
      add(`ev_${key}_${index + 1}`, formatRecordLabel(label, record, index), value, label, freeform);
    });
  }
  projectWeeklyComparisons({ report, includedSections, collection, add });
  const telemetry = report.telemetry;
  let telemetryIndex = 0;
  function tele(label, value, optional) { add(`ev_telemetry_${++telemetryIndex}`, label, value, 'Sensor Telemetry', false, optional); }
  if (telemetry) {
    includedSections.push('Sensor Telemetry');
    collection(telemetry.summary?.windows, 'telemetry.windows', window => {
      collection(window.probes, 'telemetry.probes', probe => {
        for (const [metric, data] of Object.entries(probe.metrics || {})) {
          tele(`${probe.name || probe.series_id} ${metric}`, { type: 'metric_summary', series_id: probe.series_id, name: probe.name,
            purpose: probe.purpose ?? null, metric, unit: ['temp_c', 'temperature'].includes(metric) ? 'C' : ['humidity_pct', 'humidity'].includes(metric) ? '%RH' : null,
            window: window.window ?? null, schedule: window.schedule ?? null, sample_count: data.sample_count ?? null,
            sample_stats: data.sample_stats ?? null, cadence: data.cadence ?? null, duration: data.duration ?? null,
            first: data.first ?? null, latest: data.latest ?? null }, false);
        }
      });
    });
    collection(telemetry.details?.evidence?.windows, 'telemetry.evidence_windows', window => {
      if (window.daily_consistency) tele('Recorded daily consistency and its limitations', { type: 'daily_consistency', ...window.daily_consistency }, true);
      collection(window.series, 'telemetry.series', series => {
        for (const [metric, data] of Object.entries(series.metrics || {})) {
          for (const key of ['day_night', 'local_hourly_profile']) if (data[key]) {
            tele(`${series.name || series.series_id} ${metric} ${key}`, { type: key, series_id: series.series_id, metric,
              unit: metric === 'temp_c' ? 'C' : metric === 'humidity_pct' ? '%RH' : null, window: window.window, profile: data[key] }, true);
          }
        }
      });
    });
    collection(telemetry.details?.latest?.readings, 'telemetry.latest', reading => {
      tele(`Latest recorded reading: ${reading.name || reading.series_id}`, { type: 'latest_reading', ...reading,
        captured_at: Object.hasOwn(reading, 'captured_at') ? reading.captured_at : telemetry.details.latest.captured_at ?? null,
        heater_active: typeof telemetry.details.latest.heater_active === 'boolean' ? telemetry.details.latest.heater_active : null }, true);
    });
    if (telemetry.details?.room_reference) {
      const rr = telemetry.details.room_reference;
      const roomName = rr.room && typeof rr.room === 'object' ? (rr.room.name || rr.room.id || 'ambient') : String(rr.room || 'ambient');
      tele(`Configured ambient room reference (${roomName})`, { type: 'room_reference', ...rr, room: roomName }, true);
    }
    if (telemetry.details?.event_response) {
      const events = telemetry.details.event_response;
      tele('Recorded event-response availability', { type: 'event_response_status', status: events.status ?? null, schedule_status: events.scheduleStatus ?? null }, false);
      collection(events.windows, 'telemetry.event_windows', window => tele('Recorded event-response association, not causation', { type: 'event_response_window', ...window }, true));
    }
    if (telemetry.details?.history) tele('Recorded sensor history status', { type: 'history_status', ...telemetry.details.history }, false);
    collection(telemetry.details?.source_exclusion_provenance, 'telemetry.exclusions', exclusion => tele('Recorded source exclusion', { type: 'source_exclusion', ...exclusion }, true));
  }
  for (const kind of ['climate', 'reference']) {
    const container = report.changes?.[kind];
    if (!container) continue;
    if (!includedSections.includes('Report Changes')) includedSections.push('Report Changes');
    add(`ev_changes_${kind}_status`, `${kind} comparison availability`, { state: container.status ?? 'unknown', reason: container.reason ?? null }, 'Report Changes', false, false);
    collection(container.comparisons, `changes.${kind}`, (row, index) => {
      add(`ev_changes_${kind}_${index + 1}`, `${kind} comparison: ${row.name || row.series_id} ${row.metric}`, { type: `${kind}_comparison`,
        series_id: row.series_id, name: row.name, metric: row.metric, unit: row.unit, delta_unit: row.delta_unit,
        status: row.status, reason: row.reason ?? null, continuity: row.continuity ?? 'unknown', from: row.from ?? null, to: row.to ?? null,
        delta: row.delta ?? null, expected_complete_dates: row.expected_complete_dates ?? null,
        comparable_complete_dates: row.comparable_complete_dates ?? null, supported_window_count: row.supported_window_count ?? null,
        comparison_basis: row.comparison_basis ?? null, coverage_limited: row.coverage_limited ?? null, limitations: row.limitations ?? [] }, 'Report Changes', false, false);
    });
  }
  const configuration = report.changes?.configuration;
  if (configuration) {
    if (!includedSections.includes('Report Changes')) includedSections.push('Report Changes');
    collection(configuration.events, 'changes.configuration', (event, index) => {
      add(`ev_changes_config_${index + 1}`, `Recorded configuration change: ${event.field || event.category}`, { type: 'configuration_change',
        timestamp: event.timestamp, field: event.field, category: event.category, action: event.action,
        ...(includeNotes && event.summary ? { summary: redactText(event.summary) } : {}),
        old: configSide(event, 'old'), new: configSide(event, 'new') }, 'Report Changes', false, false);
    });
    add('ev_changes_config_provenance', 'Configuration history completeness', { state: configuration.status ?? 'unknown',
      reason: configuration.reason ?? null, provenance: configuration.provenance ?? null }, 'Report Changes', false, false);
  }
  let promptBytes = Buffer.byteLength(lines.join('\n')), retainedBytes = 0;
  for (const item of candidates.sort((left, right) => left.priority - right.priority)) {
    const buffered = [];
    let value;
    try {
      value = copyEvidenceValue(item.note ? { ...item.value, type: 'untrusted_keeper_note', untrusted: true } : item.value,
        { includeNotes, maxBytes: MAX_PROJECTION_CHARS, onOmit: omitted => buffered.push({ ...omitted, path: `${item.section}.${omitted.path}` }) });
    } catch (error) {
      if (item.priority === 0 || error.code !== 'PROJECTION_TOO_LARGE') throw error;
      ledger.add({ path: item.section, count: 1, reason: 'item_exceeds_budget' });
      continue;
    }
    const { annotatedValue } = extractScalarInventory(item.id, value);
    const fact = Object.freeze({ id: item.id, label: item.label, value, section: item.section });
    const line = `  - [${item.id}] ${item.label}: ${JSON.stringify(annotatedValue)}`;
    const charge = Buffer.byteLength(line) + 1, factCharge = Buffer.byteLength(JSON.stringify(fact));
    if (promptBytes + charge > PROMPT_LIMIT_BYTES - OMISSION_FOOTER_BYTES || retainedBytes + factCharge > MAX_PROJECTION_CHARS) {
      if (item.priority === 0) throw fail('PROJECTION_TOO_LARGE');
      ledger.add({ path: item.section, count: 1, ...dateBounds([item.value], 0, dateOf) });
      continue;
    }
    promptBytes += charge; retainedBytes += factCharge;
    for (const omitted of buffered) ledger.add(omitted);
    evidenceMap.set(item.id, fact); lines.push(line);
  }
  const omissions = ledger.descriptions();
  const omissionDetails = ledger.details();
  // Account for omitted facts in the provider prompt as well as the consent manifest.
  if (omissions.length) lines.push('Omitted evidence exists; do not infer completeness from retained facts.');
  const projectionText = lines.join('\n');
  // Every committed line is charged above; the reserved footer space exceeds this fixed disclaimer.
  const snapshotId = crypto.createHash('sha256').update(JSON.stringify({ version: PROJECTION_VERSION, inventory_version: INVENTORY_VERSION, scope: { id: report.scope.id, name: scopeName },
    savedAt, period: periodMeta, unit: report.temperature_unit || 'c', includeNotes, projectionText, facts: [...evidenceMap.values()], omissions })).digest('hex');
  const manifest = copyEvidenceValue({ scope_name: scopeName, period: periodMeta, model, sections: includedSections,
    manifest_sections: manifestSections, evidence_count: evidenceMap.size, record_count: records,
    compaction: omissions.length > 0, notes_included: includeNotes, snapshot_id: snapshotId }, { arrayLimit: 1000 });
  // The hash is provenance, not a credential; keep it intact outside text redaction.
  const publicManifest = Object.freeze({ ...manifest, omissions, omission_details: omissionDetails, snapshot_id: snapshotId });
  return { manifest: publicManifest, evidenceMap, projectionText, snapshotId };
}

module.exports = { buildReportProjection, formatRecordValue, formatRecordLabel,
  MAX_RECORDS_PER_SECTION, MAX_PROJECTION_CHARS, withWeeklyNotes };
