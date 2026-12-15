'use strict';

const { createHash } = require('node:crypto');
const { buildMetricSeriesAsync, compareUtf8 } = require('./sensor-report-series');
const { expandMainLightsSchedule } = require('./sensor-report-daily-evidence');
const { sensorEvidenceTime } = require('./sensor-evidence-time');
const { BASKING_WARMUP_GRACE_MS, PROBE_SAFETY_DISCLOSURE, RETROSPECTIVE_SCHEDULE_DISCLOSURE,
  resolveBaskingProbeMatches, resolveEffectivePhotoperiod, applyBaskingWarmupGrace,
  resolveAmbientCohort, validateBaskingProbes } = require('./basking-probes');

const CALIBRATION_VERSION = 'fleet-triage-v1';
const EVALUATION_WINDOW_MS = 86400000;
const CARRY_IN_MS = 86400000;
const SENSOR_STALE_MS = 1800000;
const BUZZ_STALE_MS = 10 * 60 * 1000;
const CAMERA_STALE_MS = 86400000;
const EMPTY_QUEUE_LABEL = 'No active review items';
const MINUTE = 60000;
const THRESHOLDS = Object.freeze({
  ambient_temperature: Object.freeze({ deadband: 0.5, sustainedMinMs: 90 * MINUTE, sustainedShare: 0.15, acuteDelta: 3, acuteMinMs: 30 * MINUTE, minSupportedMs: 60 * MINUTE }),
  ambient_humidity: Object.freeze({ deadband: 3, sustainedMinMs: 120 * MINUTE, sustainedShare: 0.2, acuteDelta: 15, acuteMinMs: 45 * MINUTE, minSupportedMs: 60 * MINUTE }),
  basking_temperature: Object.freeze({ deadband: 1, sustainedMinMs: 60 * MINUTE, sustainedShare: 0.15, acuteDelta: 3, acuteMinMs: 30 * MINUTE })
});

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort(compareUtf8).map(key => [key, canonical(value[key])]));
  return value ?? null;
}
function stableIssueKey(prefix, label, suffix = '') {
  const full = `${prefix}${label}${suffix}`;
  if (full.length <= 160) return full;
  const hash = createHash('sha256').update(full).digest('hex').slice(0, 24);
  return `${full.slice(0, 96)}~${hash}`;
}
function computeEvidenceFingerprint(payload, { occurrenceGeneration = 1 } = {}) {
  const fields = ['calibration_version', 'issue_key', 'issue_type', 'severity', 'direction', 'phase', 'target_band', 'probe_set'];
  const values = Object.fromEntries(fields.map(key => [key, payload[key] ?? (key === 'calibration_version' ? CALIBRATION_VERSION : null)]));
  const peak = payload.peak_exceedance ?? payload.evidence?.peak_exceedance;
  const share = payload.out_share_pct ?? payload.evidence?.out_share_pct;
  values.peak_exceedance = Number.isFinite(peak) ? Math.round(peak * 10) / 10 : null;
  values.out_share_pct = Number.isFinite(share) ? Math.round(share / 5) * 5 : null;
  values.occurrence_generation = occurrenceGeneration;
  return createHash('sha256').update(JSON.stringify(canonical(values))).digest('hex');
}
function isBuzzActive(snapshot) {
  return Boolean(snapshot && snapshot.monitoring === true && snapshot.coverage !== 'unknown' && snapshot.coverage !== 'unconfigured');
}
function isBuzzFresh(snapshot, nowMs) {
  return snapshot?.monitoring === true && Number.isFinite(snapshot?.checkedAt) &&
    nowMs - snapshot.checkedAt <= BUZZ_STALE_MS && snapshot.checkedAt - nowMs <= 5 * MINUTE;
}
function isBuzzFullyCovering(snapshot, nowMs) {
  if (!isBuzzFresh(snapshot, nowMs)) return false;
  return snapshot.domains ? snapshot.domains.sensors === 'available' : snapshot.coverage === 'available';
}
function isBuzzCameraCovered(snapshot, nowMs, terrariumId, coveredCameras) {
  if (coveredCameras?.has(terrariumId)) return true;
  return isBuzzFresh(snapshot, nowMs) && Array.isArray(snapshot?.assessedCameras) &&
    snapshot.assessedCameras.includes(terrariumId);
}
function projectBuzzEpisodes(snapshot, enclosuresById = new Map()) {
  const items = [], coveredProbes = new Set(), coveredCameras = new Set();
  let coveredHub = false, mutedActiveCount = 0;
  if (!isBuzzActive(snapshot)) return { items, coveredHub, coveredProbes, coveredCameras, mutedActiveCount };
  for (const episode of snapshot.episodes || []) {
    if (episode.recoveredAt !== null || episode.retiredAt !== null || episode.historyOnly === true) continue;
    const kind = episode.kind;
    const hub = kind === 'hub';
    const delivery = kind === 'history_delivery';
    const camera = kind === 'camera';
    const firstAffected = Array.isArray(episode.affected) && episode.affected[0] && typeof episode.affected[0] === 'object'
      ? episode.affected[0] : (episode.source && typeof episode.source === 'object' ? episode.source : null);
    const terrarium = hub || delivery ? null : (firstAffected?.terrarium || null);
    const label = hub || delivery || camera ? null : (firstAffected?.label || null);
    if (hub) coveredHub = true;
    if (camera) {
      if (terrarium) coveredCameras.add(terrarium);
    } else if (!delivery) {
      const affected = Array.isArray(episode.affected) ? episode.affected : hub ? [] : [firstAffected];
      for (const pair of affected) {
        if (pair?.terrarium && pair?.label) coveredProbes.add(`${pair.terrarium}\0${pair.label}`);
      }
    }
    if ((snapshot.mutes || []).some(mute => mute.rule === episode.rule)) { mutedActiveCount++; continue; }
    if (episode.grouped === true) continue;
    const rankGroup = hub || delivery ? '1a' : camera ? '1c' : '1b';
    const issueType = hub ? 'buzz_hub_outage' : delivery ? 'buzz_history_delivery_stalled'
      : camera ? 'buzz_camera_frames_missing' : 'buzz_probe_outage';
    const domain = camera ? 'camera' : 'sensor_source';
    const title = hub ? 'Sensor hub unavailable'
      : delivery ? 'Server sensor-history delivery stalled'
      : camera ? 'Camera frames missing'
      : 'Sensor probe unavailable';
    const summary = hub ? 'Monitoring reports an active sensor hub outage.'
      : delivery ? 'Monitoring reports local hub sampling with stalled server sensor-history delivery.'
      : camera ? 'Monitoring reports expected camera frames stopped arriving in storage.'
      : label ? `Monitoring reports an active outage for probe ${label}.` : 'Monitoring reports an active probe outage.';
    const item = { issue_key: `buzz:${episode.id}`, source: 'buzz', tier: 1, rank_group: rankGroup,
      issue_type: issueType, domain, severity: 'source_fault', terrarium_id: terrarium,
      enclosure_name: (terrarium && enclosuresById.get(terrarium)?.name) || (hub || delivery ? 'Sensor hub' : terrarium || 'Enclosure'),
      probe_label: label, metric: null, phase: null, direction: null,
      title, summary,
      evidence: { opened_at: episode.openedAt, rule: episode.rule || null, kind }, disclosures: [],
      buzz_episode_id: episode.id, buzz_revision: episode.revision, reviewed: episode.reviewedAt !== null,
      reviewed_at: episode.reviewedAt, reviewed_by: episode.reviewedBy, resurfaced: false, resurface_reason: null };
    item.evidence_fingerprint = computeEvidenceFingerprint(item); items.push(item);
  }
  return { items, coveredHub, coveredProbes, coveredCameras, mutedActiveCount };
}
function clipSegments(segments, intervals) {
  const result = [];
  for (const segment of segments || []) for (const phase of intervals || []) {
    const start = Math.max(segment.start_ms, phase.start_ms), end = Math.min(segment.end_ms, phase.end_ms);
    if (start < end && Number.isFinite(segment.value)) result.push({ start_ms: start, end_ms: end, value: segment.value });
  }
  return result.sort((a, b) => a.start_ms - b.start_ms || a.end_ms - b.end_ms);
}
function excursionDirection(segments, edge, above, params, supported) {
  let out = 0, peak = 0, continuous = 0, maxContinuous = 0, previousEnd = null;
  for (const segment of segments) {
    const delta = above ? segment.value - edge : edge - segment.value;
    const duration = segment.end_ms - segment.start_ms;
    if (delta > params.deadband) { out += duration; peak = Math.max(peak, delta); }
    if (delta >= params.acuteDelta) {
      continuous = previousEnd === segment.start_ms ? continuous + duration : duration;
      maxContinuous = Math.max(maxContinuous, continuous);
      previousEnd = segment.end_ms;
    } else { continuous = 0; previousEnd = null; }
  }
  const severity = maxContinuous >= params.acuteMinMs ? 'material_acute' :
    out >= params.sustainedMinMs && out / supported >= params.sustainedShare ? 'sustained' : null;
  return { out_ms: out, out_share_pct: supported ? out / supported * 100 : 0, peak_exceedance: peak,
    acute_continuous_max_ms: maxContinuous, severity };
}
function evaluateMetricExcursion(input) {
  const { segments, phaseIntervals, targetMin, targetMax, minSupportedMs, expectedPhaseMs, validSamples, directionFilter = 'both' } = input;
  const clipped = clipSegments(segments, phaseIntervals);
  const supported = clipped.reduce((sum, segment) => sum + segment.end_ms - segment.start_ms, 0);
  const result = { status: 'insufficient_coverage', supported_ms: supported, expected_ms: expectedPhaseMs,
    valid_samples: validSamples, above: null, below: null };
  if (!(expectedPhaseMs > 0) || supported < expectedPhaseMs * 0.5 || validSamples < 4 || supported < minSupportedMs) return result;
  result.status = 'available';
  if (targetMax != null && directionFilter !== 'below') result.above = excursionDirection(clipped, targetMax, true, input, supported);
  if (targetMin != null && directionFilter !== 'above') result.below = excursionDirection(clipped, targetMin, false, input, supported);
  return result;
}
function rankFleetItems(items) {
  const severity = { material_acute: 0, sustained: 1, source_fault: 2 };
  return items.slice().sort((a, b) => a.tier - b.tier || compareUtf8(a.rank_group, b.rank_group) ||
    (severity[a.severity] ?? 3) - (severity[b.severity] ?? 3) ||
    compareUtf8(a.enclosure_name || '', b.enclosure_name || '') || compareUtf8(a.terrarium_id || '', b.terrarium_id || '') ||
    compareUtf8(a.issue_key || '', b.issue_key || ''));
}
function reSurfaceDecision(item, record) {
  const answer = reason => ({ resurface: Boolean(reason), reviewed: !reason, reason });
  if (!record) return { resurface: false, reviewed: false, reason: null };
  if (record.cleared_at !== null) return answer('recurrence');
  const old = record.snapshot || {};
  if (old.severity === 'sustained' && item.severity === 'material_acute') return answer('severity_escalated');
  for (const key of ['condition_key', 'target_key', 'probe_set']) {
    if (JSON.stringify(canonical(item[key])) !== JSON.stringify(canonical(old[key]))) return answer('condition_changed');
  }
  const delta = (item.evidence?.peak_exceedance ?? 0) - (old.peak_exceedance ?? 0);
  if ((item.metric === 'temperature' && delta >= 1 - 1e-9) ||
      (String(item.metric).includes('humidity') && delta >= 5 - 1e-9) ||
      (item.evidence?.out_share_pct ?? 0) - (old.out_share_pct ?? 0) >= 20 - 1e-9) return answer('material_worsening');
  return answer(null);
}

function faultItem(terrarium, type, group, label, evidence = {}) {
  const id = terrarium.id || terrarium.terrarium_id;
  const descriptions = {
    sensor_source_unavailable: ['Sensor source unavailable', 'Latest sensor telemetry is unavailable.'],
    sensor_stale: ['Sensor probe stale', `Probe ${label || 'reading'} has no valid telemetry within 30 minutes.`],
    basking_probe_unavailable: ['Basking probe unavailable', `Configured basking probe ${label || 'reading'} could not be matched.`],
    basking_probe_ambiguous: ['Basking probe ambiguous', `Configured basking probe ${label || 'reading'} matches multiple descriptors.`],
    camera_unavailable: ['Camera source unavailable', 'The camera frame source could not be checked.'],
    camera_missing: ['Camera frame missing', 'No camera frame was found in current storage.'],
    camera_stale: ['Camera frame stale', 'The latest camera frame is older than 24 hours.']
  };
  const [title, summary] = descriptions[type];
  const item = { issue_key: stableIssueKey(`ka04:${id}:${type}`, label ? `:${label}` : ''), source: 'ka04', tier: 1, rank_group: group,
    issue_type: type, domain: type.startsWith('camera_') ? 'camera' : type.startsWith('basking_') ? 'basking_inventory' : 'sensor_source',
    severity: 'source_fault', terrarium_id: id, enclosure_name: terrarium.name || id || 'Enclosure',
    probe_label: label || null, metric: null, phase: null, direction: null,
    title, summary, evidence, disclosures: [], condition_key: type, target_key: null,
    probe_set: label ? [{ terrarium: id, label }] : [], buzz_episode_id: null, buzz_revision: null,
    reviewed: false, reviewed_at: null, reviewed_by: null, resurfaced: false, resurface_reason: null };
  item.evidence_fingerprint = computeEvidenceFingerprint(item);
  return item;
}
function sourceChecks(input, items, checks, descriptors) {
  const { terrarium, latestSensors, restoredMode, nowMs } = input;
  const id = terrarium.id || terrarium.terrarium_id, states = input.conditionStates;
  const setFault = (type, group, label, state, evidence) => {
    const item = faultItem(terrarium, type, group, label, evidence);
    states[item.issue_key] = state;
    if (state === 'active') items.push(item);
  };
  const sourceUnknown = terrarium.has_sensors === false || restoredMode || input.buzzFullyCovering === true || input.buzzCoveredHub;
  setFault('sensor_source_unavailable', '1a', null, sourceUnknown ? 'unknown' : 'resolved');
  if (terrarium.has_sensors === false) checks.sensor_source = { status: 'not_measured' };
  else if (restoredMode) checks.sensor_source = { status: 'historical' };
  else if (input.buzzFullyCovering === true) checks.sensor_source = { status: 'available', basis: 'buzz' };
  else {
    const missing = !latestSensors || ['missing', 'unavailable'].includes(latestSensors.status) ||
      descriptors === null || descriptors.filter(probe => probe && probe.role !== 'reference').length === 0;
    checks.sensor_source = { status: missing ? 'unavailable' : 'available', basis: 'telemetry_freshness' };
    if (!sourceUnknown) setFault('sensor_source_unavailable', '1a', null, missing ? 'active' : 'resolved', { basis: 'telemetry_freshness' });
  }
  if (descriptors) {
      for (const probe of descriptors) {
        if (!probe || probe.role === 'reference') continue;
        const label = probe.recorded_label || probe.label || probe.name;
        const reading = latestSensors?.readings?.[probe.series_id];
        const timestamp = Object.hasOwn(reading || {}, 'timestamp') ? reading.timestamp :
          Object.hasOwn(probe, 'timestamp') ? probe.timestamp :
          Object.hasOwn(probe, 'observed_at') ? probe.observed_at : latestSensors?.timestamp;
        const parent = latestSensors?.mode === 'cycling' ? { ...latestSensors, heater_active: false } : latestSensors;
        const usable = reading && (!invalidReading(parent, reading, probe, 'temp_c') || !invalidReading(parent, reading, probe, 'humidity_pct'));
        const freshness = usable ? sensorEvidenceTime(timestamp, nowMs, SENSOR_STALE_MS).freshness : 'unavailable';
        const unknown = terrarium.has_sensors === false || restoredMode || input.buzzFullyCovering === true ||
          input.buzzCoveredProbes?.has(`${id}\0${label}`) || !latestSensors || ['missing', 'unavailable'].includes(latestSensors.status);
        setFault('sensor_stale', '1b', label, unknown ? 'unknown' : freshness === 'fresh' ? 'resolved' : 'active',
          { basis: 'telemetry_freshness', freshness });
      }
  }
  const buzzCameraCovered = Boolean(input.buzzCameraCovered);
  if (terrarium.has_camera !== true) checks.camera = { status: 'not_measured' };
  else if (restoredMode) checks.camera = { status: 'historical' };
  else {
    const camera = input.camera, type = camera?.status === 'unavailable' ? 'camera_unavailable' :
      camera?.status === 'missing' ? 'camera_missing' :
        camera?.status === 'stale' || (Number.isFinite(camera?.mtimeMs) && nowMs - camera.mtimeMs > CAMERA_STALE_MS) ? 'camera_stale' : null;
    if (buzzCameraCovered && (!type || type === 'camera_stale' || type === 'camera_missing')) {
      checks.camera = { status: 'available', basis: 'buzz' };
    } else {
      checks.camera = { status: type || 'available' };
    }
  }
  for (const type of ['camera_unavailable', 'camera_missing', 'camera_stale']) {
    const suppressed = buzzCameraCovered && (type === 'camera_stale' || type === 'camera_missing');
    setFault(type, '1c', null, terrarium.has_camera !== true || restoredMode || suppressed ? 'unknown' : checks.camera.status === type ? 'active' : 'resolved');
  }
}
function evaluateLatestSensorFreshness(latestSensors, { isReference = false, nowMs }) {
  if (!latestSensors || typeof latestSensors !== 'object' || ['missing', 'unavailable'].includes(latestSensors.status)) {
    return { liveStatus: 'unavailable', staleProbeCount: 0, invalidTimestamp: false };
  }
  const descriptors = Array.isArray(latestSensors.probe_series) ? latestSensors.probe_series : null;
  const probes = descriptors ? descriptors.filter(probe => probe && (isReference || probe.role !== 'reference')) : [];
  if (!probes.length) return { liveStatus: 'unavailable', staleProbeCount: 0, invalidTimestamp: false };
  const parent = latestSensors.mode === 'cycling' ? { ...latestSensors, heater_active: false } : latestSensors;
  let usableCount = 0, staleProbeCount = 0, invalidTimestamp = false;
  for (const probe of probes) {
    const reading = latestSensors.readings?.[probe.series_id];
    const timestamp = Object.hasOwn(reading || {}, 'timestamp') ? reading.timestamp :
      Object.hasOwn(probe, 'timestamp') ? probe.timestamp :
      Object.hasOwn(probe, 'observed_at') ? probe.observed_at : latestSensors.timestamp;
    const usable = Boolean(reading) && (!invalidReading(parent, reading, probe, 'temp_c', { allowReference: isReference }) ||
      !invalidReading(parent, reading, probe, 'humidity_pct', { allowReference: isReference }));
    if (usable) usableCount += 1;
    const freshness = usable ? sensorEvidenceTime(timestamp, nowMs, SENSOR_STALE_MS).freshness : 'unavailable';
    if (freshness !== 'fresh') staleProbeCount += 1;
    if (freshness === 'invalid') invalidTimestamp = true;
  }
  if (usableCount === 0) return { liveStatus: 'unavailable', staleProbeCount, invalidTimestamp };
  return { liveStatus: staleProbeCount > 0 ? 'stale' : 'available', staleProbeCount, invalidTimestamp };
}
function invalidReading(row, reading, descriptor, metric, { allowReference = false } = {}) {
  const rejected = value => value === true || (typeof value === 'string' && value.trim()) || (typeof value === 'number' && value !== 0);
  const badMeta = value => ['unmapped', 'ambiguous', 'incompatible'].includes(value);
  const units = metric === 'temp_c' ? ['C', '°C', 'celsius'] : ['%', 'pct', 'percent'];
  const value = reading?.[metric], lineage = reading?._lineage?.[metric] || reading?._lineage?.[metric === 'temp_c' ? 'temperature' : metric];
  const refRejected = !allowReference && (row.role === 'reference' || descriptor.role === 'reference' || reading?.role === 'reference');
  return row.heater_active || descriptor.heater_active || refRejected ||
    badMeta(row.metadata_status) || badMeta(reading?.metadata_status) || badMeta(descriptor.metadata_status) ||
    reading?.heater_active || rejected(row.fault) || rejected(row.fault_code) || rejected(descriptor.fault) || rejected(descriptor.fault_code) || rejected(reading?.fault) ||
    rejected(reading?.fault_code) || reading?.fault_reported || lineage?.conflict || lineage?.available === false ||
    reading?.calibration_available === false || reading?.calibration_conflict || reading?.identity_ambiguous ||
    (Object.hasOwn(reading || {}, 'calibration_revision_id') && (typeof reading.calibration_revision_id !== 'string' || !reading.calibration_revision_id.trim())) ||
    [row.units, reading?.units, descriptor.units].some(unit => unit?.[metric] != null && !units.includes(unit[metric])) ||
    typeof value !== 'number' || !Number.isFinite(value) || value < (metric === 'temp_c' ? -40 : 0) || value > (metric === 'temp_c' ? 85 : 100);
}
async function prepareHistory(history, descriptor, metric, input) {
  const rows = Array.isArray(history) ? history : history?.rows || [], projected = [];
  let lastIdentity = null, lastTime = null;
  for (const [index, row] of rows.entries()) {
    if (index % 256 === 0) {
      if (input.signal?.aborted) throw Object.assign(new Error('Fleet review cancelled'), { code: 'FLEET_REVIEW_CANCELLED' });
      if (index && input.yieldEventLoop) await input.yieldEventLoop();
      if (input.signal?.aborted) throw Object.assign(new Error('Fleet review cancelled'), { code: 'FLEET_REVIEW_CANCELLED' });
    }
    if (!row || typeof row !== 'object') continue;
    const timestamp = row.timestamp || row.ts || row.observed_at_utc;
    const reading = (row.readings || row.probes || {})[descriptor.series_id] || (row.readings || row.probes || {})[descriptor.recorded_label];
    const next = { timestamp, instrumentation_gap: row.instrumentation_gap };
    if (reading || row.heater_active) {
      if (invalidReading(row, reading, descriptor, metric)) next.instrumentation_gap ||= { reason: 'excluded' };
      else {
        const lineage = reading._lineage?.[metric] || reading._lineage?.[metric === 'temp_c' ? 'temperature' : metric];
        const producer = lineage?.producer_id || reading.producer_id || '', calibration = lineage?.calibration_revision_id || reading.calibration_revision_id || '';
        const identity = producer || calibration ? `${producer}::${calibration}` : null;
        const time = typeof timestamp === 'number' ? timestamp : Date.parse(timestamp);
        if (identity && lastIdentity && identity !== lastIdentity && time > lastTime) projected.push({ timestamp: Math.floor((time + lastTime) / 2), instrumentation_gap: { reason: 'lineage_change' } });
        lastIdentity = identity; lastTime = time;
        next.readings = { [descriptor.series_id]: reading };
      }
    }
    projected.push(next);
  }
  return { rows: projected };
}
function createAbortAwareYield(signal, yieldEventLoop) {
  if (!signal && !yieldEventLoop) return undefined;
  const yieldFn = yieldEventLoop || (() => new Promise(resolve => setImmediate(resolve)));
  return async () => {
    const check = () => {
      if (signal?.aborted) throw Object.assign(new Error('Fleet review cancelled'), { code: 'FLEET_REVIEW_CANCELLED' });
    };
    check(); await yieldFn(); check();
  };
}
async function probeSeries(input, descriptor, metric, window) {
  const result = await buildMetricSeriesAsync({ history: await prepareHistory(input.sensorHistory?.terrariumHistory || input.sensorHistory, descriptor, metric, input),
    seriesId: descriptor.series_id, recordedLabel: descriptor.recorded_label, metric, window,
    timezone: input.timezone || 'Etc/UTC', yieldEventLoop: input.yieldEventLoop });
  return { segments: result.supportedIntervals.map(item => ({ start_ms: item.startMs, end_ms: item.endMs, value: item.value })),
    samples: result.samples };
}
async function cohortSegments(series, input) {
  if (!series.length) return [];
  const cuts = [...new Set(series.flatMap(item => item.segments.flatMap(segment => [segment.start_ms, segment.end_ms])))].sort((a, b) => a - b);
  const result = [], cursors = series.map(() => 0);
  for (let i = 0; i + 1 < cuts.length; i++) {
    if (i % 512 === 0) {
      if (input.signal?.aborted) throw Object.assign(new Error('Fleet review cancelled'), { code: 'FLEET_REVIEW_CANCELLED' });
      if (i && input.yieldEventLoop) await input.yieldEventLoop();
      if (input.signal?.aborted) throw Object.assign(new Error('Fleet review cancelled'), { code: 'FLEET_REVIEW_CANCELLED' });
    }
    const start = cuts[i], end = cuts[i + 1], found = series.map((item, k) => {
      while (cursors[k] < item.segments.length && item.segments[cursors[k]].end_ms <= start) cursors[k]++;
      const segment = item.segments[cursors[k]];
      return segment && segment.start_ms <= start && segment.end_ms >= end ? segment : null;
    });
    const present = found.filter(Boolean);
    if (present.length) result.push({ start_ms: start, end_ms: end, value: present.reduce((sum, item) => sum + item.value, 0) / present.length });
  }
  return result;
}
function intervalLength(intervals) { return intervals.reduce((sum, item) => sum + item.end_ms - item.start_ms, 0); }
function complement(intervals, start, end) {
  const result = []; let cursor = start;
  for (const interval of intervals) {
    if (interval.start_ms > cursor) result.push({ start_ms: cursor, end_ms: interval.start_ms });
    cursor = Math.max(cursor, interval.end_ms);
  }
  if (cursor < end) result.push({ start_ms: cursor, end_ms: end });
  return result;
}
function clipIntervals(intervals, start, end) {
  return intervals.map(item => ({ start_ms: Math.max(start, item.start_ms), end_ms: Math.min(end, item.end_ms) })).filter(item => item.start_ms < item.end_ms);
}
function targetBounds(target, metric) {
  const min = metric === 'temp_c' ? target?.min_c : target?.min_pct;
  const max = metric === 'temp_c' ? target?.max_c : target?.max_pct;
  return { min: Number.isFinite(min) ? min : null, max: Number.isFinite(max) ? max : null };
}
async function addExcursion(input, items, checks, task) {
  const expected = intervalLength(task.intervals), params = THRESHOLDS[task.kind], bounds = targetBounds(task.target, task.metric);
  const minSupportedMs = task.kind === 'basking_temperature' ? Math.max(30 * MINUTE, Math.min(60 * MINUTE, expected * 0.5)) : params.minSupportedMs;
  const validSamples = new Set(task.series.flatMap(item => item.samples.filter(sample =>
    task.intervals.some(interval => sample.tsMs >= interval.start_ms && sample.tsMs < interval.end_ms)).map(sample => sample.tsMs))).size;
  const result = evaluateMetricExcursion({ ...params, minSupportedMs, segments: await cohortSegments(task.series, input),
    phaseIntervals: task.intervals, targetMin: bounds.min, targetMax: bounds.max, expectedPhaseMs: expected, validSamples, directionFilter: task.direction });
  checks[task.direction ? `${task.key}:${task.direction}` : task.key] = result;
  for (const direction of ['above', 'below']) {
    if (task.direction && task.direction !== direction) continue;
    if ((direction === 'above' ? bounds.max : bounds.min) === null) continue;
    const evidence = result[direction];
    const id = input.terrarium.id || input.terrarium.terrarium_id;
    const issueKey = stableIssueKey(`ka04:${id}:`, task.key, `:${direction}`);
    input.conditionStates[issueKey] = result.status !== 'available' ? 'unknown' : evidence?.severity ? 'active' : 'resolved';
    if (!evidence?.severity) continue;
    const terrarium = input.terrarium;
    const probeSet = task.probes.map(probe => ({ terrarium: id, label: probe.recorded_label || probe.label || probe.name }));
    const subject = task.kind === 'basking_temperature' ? 'Basking temperature' :
      `${task.phase === 'day' ? 'Day' : task.phase === 'night' ? 'Night' : 'All-day'} ambient ${task.metric === 'temp_c' ? 'temperature' : 'humidity'}`;
    const warmup = task.kind === 'basking_temperature' && direction === 'below';
    const unit = task.metric === 'temp_c' ? '°C' : '%RH';
    const item = { issue_key: issueKey, source: 'ka04', tier: 2, rank_group: task.metric === 'temp_c' ? (direction === 'above' ? '2a' : '2b') : '2c',
      issue_type: task.kind, domain: task.kind === 'basking_temperature' ?
        (task.phase === 'all' ? 'climate_basking_unphased' : 'climate_basking_phased') :
        (task.phase === 'all' ? 'climate_unphased' : 'climate_phased'),
      severity: evidence.severity, terrarium_id: id, enclosure_name: terrarium.name || id,
      probe_label: probeSet.length === 1 ? probeSet[0].label : null, metric: task.metric === 'temp_c' ? 'temperature' : 'humidity',
      phase: task.phase, direction, title: task.kind === 'basking_temperature' && direction === 'above' ?
        `Basking temperature above target (${task.phase === 'day' ? 'lights on' : task.phase === 'night' ? 'lights off' : '24h'})` : `${subject} ${direction} target`,
      summary: `Peak exceedance ${evidence.peak_exceedance.toFixed(1)} ${unit}; ${Math.round(evidence.out_ms / MINUTE)} minutes, ${evidence.out_share_pct.toFixed(1)}% of supported time.${warmup ? ' A 30-minute post-lights-on warm-up grace was applied.' : ''}`,
      target_band: task.metric === 'temp_c' ? { min_c: bounds.min, max_c: bounds.max } : { min_pct: bounds.min, max_pct: bounds.max },
      target_key: JSON.stringify(canonical(task.metric === 'temp_c' ? { min_c: bounds.min, max_c: bounds.max } : { min_pct: bounds.min, max_pct: bounds.max })), condition_key: `${task.kind}:${task.phase}:${direction}`,
      probe_set: probeSet, evidence: { ...evidence, supported_ms: result.supported_ms, expected_ms: expected, valid_samples: validSamples,
        warmup_grace_applied: warmup, schedule_source: task.scheduleSource },
      disclosures: task.kind === 'basking_temperature' ? [RETROSPECTIVE_SCHEDULE_DISCLOSURE, PROBE_SAFETY_DISCLOSURE] : [RETROSPECTIVE_SCHEDULE_DISCLOSURE],
      buzz_episode_id: null, buzz_revision: null, reviewed: false, reviewed_at: null, reviewed_by: null, resurfaced: false, resurface_reason: null };
    item.evidence_fingerprint = computeEvidenceFingerprint(item); items.push(item);
  }
}
function expandSchedule(schedule, timezone, start, end) {
  const clock = minutes => `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`;
  const entries = schedule.entries.map(entry => ({ start_time: clock(entry.startMinutes), end_time: clock(entry.endMinutes),
    timing_mode: entry.timingMode, duration_minutes: entry.durationMinutes }));
  return expandMainLightsSchedule({ schedule: entries, timezone: timezone || 'Etc/UTC', startMs: start, endMs: end });
}
function targetTasks(targets, scheduleAvailable, day, night, all) {
  const tasks = [];
  const add = (key, metric, phase, intervals, target = targets[key]) => {
    const bounds = targetBounds(target, metric);
    if (bounds.min !== null || bounds.max !== null) tasks.push({ key, metric, phase, intervals, target,
      kind: metric === 'temp_c' ? 'ambient_temperature' : 'ambient_humidity' });
  };
  if (scheduleAvailable) {
    add('temperature_day', 'temp_c', 'day', day); add('temperature_night', 'temp_c', 'night', night);
  }
  const legacy = targets.humidity != null && typeof targets.humidity === 'object' ? targets.humidity : null;
  const bandDay = targets.humidity_day != null && typeof targets.humidity_day === 'object' ? targets.humidity_day : legacy;
  const bandNight = targets.humidity_night != null && typeof targets.humidity_night === 'object' ? targets.humidity_night : legacy;
  const dayBounds = targetBounds(bandDay, 'humidity_pct'), nightBounds = targetBounds(bandNight, 'humidity_pct');
  const hasDay = dayBounds.min !== null || dayBounds.max !== null, hasNight = nightBounds.min !== null || nightBounds.max !== null;
  const same = hasDay && hasNight && dayBounds.min === nightBounds.min && dayBounds.max === nightBounds.max;
  if (same) {
    add('humidity', 'humidity_pct', 'all', all, bandDay);
  } else if (scheduleAvailable) {
    add('humidity_day', 'humidity_pct', 'day', day, bandDay); add('humidity_night', 'humidity_pct', 'night', night, bandNight);
  }
  return tasks;
}
function ambientCohort(input, historyDescriptors, liveDescriptors, id, baskingProbes) {
  const overviewSensor = input.config?.overviewSensor || input.config?.overview_sensor;
  if (!input.restoredMode && !overviewSensor?.selectedProbe && overviewSensor?.mode !== 'mean' && liveDescriptors === null) {
    return { status: 'unavailable', reason: 'live_inventory_unavailable', mode: 'named', probes: [], excluded: [] };
  }
  const descriptors = !input.restoredMode && liveDescriptors ? liveDescriptors : historyDescriptors;
  const cohort = resolveAmbientCohort({ descriptors, overviewSensor, baskingProbes, terrariumId: id });
  if (cohort.status !== 'available') return cohort;
  const probes = [];
  for (const selected of cohort.probes) {
    if ([liveDescriptors, historyDescriptors].some(list => list?.filter(desc => desc?.recorded_label === selected.recorded_label).length > 1)) {
      return { status: 'unavailable', reason: 'ambiguous_probe', mode: cohort.mode, probes: [],
        excluded: [{ terrarium: id, label: selected.recorded_label, reason: 'ambiguous_probe' }] };
    }
    const matches = historyDescriptors.filter(desc => desc?.recorded_label === selected.recorded_label &&
      (!desc.terrarium || desc.terrarium === (selected.terrarium || id)));
    const reason = matches.length > 1 ? 'ambiguous_probe' : !matches.length ? 'missing_probe' :
      matches[0].role === 'reference' ? 'reference' :
        ['unmapped', 'ambiguous', 'incompatible'].includes(matches[0].metadata_status) ? 'metadata_unavailable' : null;
    if (reason) return { ...cohort, status: 'unavailable', reason, probes: [],
      excluded: [...cohort.excluded, { terrarium: id, label: selected.recorded_label, reason }] };
    probes.push(matches[0]);
  }
  return { ...cohort, probes };
}
function markTaskUnknown(input, task, checks, reason) {
  const id = input.terrarium.id || input.terrarium.terrarium_id, bounds = targetBounds(task.target, task.metric);
  checks[task.key] = { status: 'unavailable', reason };
  for (const [direction, edge] of [['above', bounds.max], ['below', bounds.min]]) {
    const suffixes = task.key.startsWith('basking_temp:') && direction === 'above' ?
      [':day:above', ':night:above', ':all:above'] : [`:${direction}`];
    if (edge !== null) for (const suffix of suffixes) input.conditionStates[stableIssueKey(`ka04:${id}:`, task.key, suffix)] = 'unknown';
  }
}
async function evaluateClimate(input, items, checks, descriptors, matches) {
  const { baseline = {}, terrarium, nowMs } = input, id = terrarium.id || terrarium.terrarium_id;
  const start = nowMs - EVALUATION_WINDOW_MS, window = { start_ms: start, end_ms: nowMs, duration_ms: EVALUATION_WINDOW_MS, is_rolling: true };
  const photoperiod = resolveEffectivePhotoperiod(baseline, { hardwareCardsEnabled: input.hardwareCardsEnabled });
  const expanded = photoperiod.available ? expandSchedule(photoperiod.schedule, input.timezone, start - BASKING_WARMUP_GRACE_MS, nowMs) : null;
  const available = Boolean(expanded?.available), full = expanded?.fullIntervals || expanded?.intervals || [];
  checks.schedule = { status: available ? 'available' : 'unavailable', source: photoperiod.source, reason: available ? null : 'schedule_unavailable' };
  const day = clipIntervals(full, start, nowMs), night = complement(day, start, nowMs);
  const below = applyBaskingWarmupGrace(full, { graceMs: BASKING_WARMUP_GRACE_MS, windowStartMs: start, windowEndMs: nowMs });
  const all = [{ start_ms: start, end_ms: nowMs }];
  const targets = baseline.environment_targets || baseline.targets || {};
  const cohort = ambientCohort(input, descriptors, Array.isArray(input.latestSensors?.probe_series) ? input.latestSensors.probe_series : null,
    id, baseline.baskingProbes || []);
  checks.ambient_cohort = cohort;
  const tasks = targetTasks(targets, available, day, night, all);
  if (!available) {
    const scheduled = targetTasks(targets, true, day, night, all).filter(task => task.phase === 'day' || task.phase === 'night');
    for (const task of scheduled) markTaskUnknown(input, task, checks, 'schedule_unavailable');
  }
  const cache = new Map();
  async function load(probe, metric) {
    const key = `${probe.series_id}\0${metric}`;
    if (!cache.has(key)) cache.set(key, await probeSeries(input, probe, metric, window));
    return cache.get(key);
  }
  for (const task of tasks) {
    if (cohort.status !== 'available' || !input.historyAvailable) {
      markTaskUnknown(input, task, checks, cohort.reason || 'history_unavailable'); continue;
    }
    const series = await Promise.all(cohort.probes.map(probe => load(probe, task.metric)));
    await addExcursion(input, items, checks, { ...task, series, probes: cohort.probes, scheduleSource: photoperiod.source });
  }
  const bounds = targetBounds(targets.temperature_basking, 'temp_c');
  if (!baseline.baskingProbes?.length || (bounds.min === null && bounds.max === null)) {
    checks.basking = { status: 'not_measured' }; return;
  }
  checks.basking = available ? { status: 'available' } : { status: 'unavailable', reason: 'schedule_unavailable' };
  for (const match of matches.filter(match => match.status !== 'available' || !input.historyAvailable)) {
    markTaskUnknown(input, { key: `basking_temp:${match.label}`, metric: 'temp_c', target: targets.temperature_basking }, checks, 'history_unavailable');
  }
  for (const match of matches.filter(match => match.status === 'available' && input.historyAvailable)) {
    const series = [await load(match.descriptor, 'temp_c')];
    for (const direction of ['above', 'below']) {
      if ((direction === 'above' ? bounds.max : bounds.min) === null) continue;
      if (direction === 'below' && !available) {
        const key = `basking_temp:${match.label}`;
        checks[`${key}:below`] = { status: 'unavailable', reason: 'schedule_unavailable' };
        input.conditionStates[stableIssueKey(`ka04:${id}:`, key, ':below')] = 'unknown';
        continue;
      }
      const phases = direction === 'below' ? [['lights_on', below]] : available ? [['day', day], ['night', night]] : [['all', all]];
      for (const [phase, intervals] of phases) {
        await addExcursion(input, items, checks, { key: `basking_temp:${match.label}${direction === 'above' ? `:${phase}` : ''}`, kind: 'basking_temperature',
          metric: 'temp_c', phase, direction, intervals,
          target: targets.temperature_basking, probes: [match.descriptor], series, scheduleSource: photoperiod.source });
      }
    }
  }
}
async function evaluateEnclosureTriage(input) {
  const { terrarium, baseline = {}, sensorHistory, latestSensors } = input;
  const outerHistoryAvailable = sensorHistory?.metadata?.available !== false;
  const history = sensorHistory?.terrariumHistory || sensorHistory;
  const historyAvailable = Boolean(history && outerHistoryAvailable && history.metadata?.available !== false);
  const conditionStates = {};
  const id = terrarium.id || terrarium.terrarium_id, evaluatedDomains = [];
  input = { ...input, sensorHistory: history, historyAvailable, conditionStates, yieldEventLoop: createAbortAwareYield(input.signal, input.yieldEventLoop) };
  if (input.signal?.aborted) throw Object.assign(new Error('Fleet review cancelled'), { code: 'FLEET_REVIEW_CANCELLED' });
  if (terrarium.role === 'reference') return { items: [], checks: { enclosure: { status: 'not_measured', reason: 'reference' } }, conditionStates, evaluatedDomains, terrariumId: id };
  const liveDescriptors = Array.isArray(latestSensors?.probe_series) ? latestSensors.probe_series : null;
  const descriptors = Array.isArray(history?.probe_series) ? history.probe_series : liveDescriptors || [];
  const items = [], checks = {};
  sourceChecks(input, items, checks, liveDescriptors);
  if (checks.sensor_source.status === 'available' && !input.buzzCoveredHub && !input.buzzCoveredProbes?.size) evaluatedDomains.push('sensor_source');
  if (!['historical', 'not_measured', 'camera_unavailable'].includes(checks.camera.status) && !input.buzzCameraCovered) evaluatedDomains.push('camera');
  if (terrarium.has_sensors === false) { checks.climate = { status: 'not_measured' }; return { items, checks, conditionStates, evaluatedDomains, terrariumId: id }; }
  if (Object.hasOwn(baseline, 'baskingProbes') && baseline.baskingProbes !== undefined) {
    try { validateBaskingProbes(baseline.baskingProbes, id); }
    catch {
      checks.basking = { status: 'unavailable', reason: 'basking_config_unavailable' };
      checks.ambient_cohort = { status: 'unavailable', reason: 'basking_config_unavailable' };
      return { items, checks, conditionStates, evaluatedDomains, terrariumId: id };
    }
  }
  const inventoryAvailable = input.restoredMode ? Boolean(historyAvailable && Array.isArray(history?.probe_series)) :
    Boolean(latestSensors && !['missing', 'unavailable'].includes(latestSensors.status) && liveDescriptors && !(input.buzzActive && input.buzzCoveredHub));
  const inventory = input.restoredMode ? history?.probe_series : liveDescriptors;
  const matches = inventoryAvailable ? resolveBaskingProbeMatches(inventory, baseline.baskingProbes || [], id) :
    (baseline.baskingProbes || []).map(probe => ({ label: typeof probe === 'string' ? probe : probe.label, status: 'unknown', reason: 'live_inventory_unavailable' }));
  checks.basking_probes = matches.map(match => ({ label: match.label, status: match.status, reason: match.reason }));
  if (inventoryAvailable) evaluatedDomains.push('basking_inventory');
  for (const match of matches) {
    for (const type of ['basking_probe_unavailable', 'basking_probe_ambiguous']) {
      const item = faultItem(terrarium, type, '1b', match.label, { reason: match.reason });
      const faultType = match.reason === 'ambiguous_probe' ? 'basking_probe_ambiguous' : 'basking_probe_unavailable';
      conditionStates[item.issue_key] = match.status === 'unknown' ? 'unknown' : match.status === 'available' ? 'resolved' : type === faultType ? 'active' : 'resolved';
      if (conditionStates[item.issue_key] === 'active') items.push(item);
    }
  }
  const historyMatches = resolveBaskingProbeMatches(Array.isArray(history?.probe_series) ? history.probe_series : [], baseline.baskingProbes || [], id);
  await evaluateClimate(input, items, checks, descriptors, historyMatches);
  const clean = keys => keys.every(key => !['unavailable', 'insufficient_coverage'].includes(checks[key]?.status));
  const ambientUnphased = Object.keys(checks).filter(key => key === 'humidity');
  const ambientPhased = Object.keys(checks).filter(key => /^(temperature_(day|night)|humidity_(day|night))$/.test(key));
  const baskingUnphased = Object.keys(checks).filter(key => /^basking_temp:.*:all:above$/.test(key));
  const baskingPhased = Object.keys(checks).filter(key => /^basking_temp:.*:(day:above|night:above|below)$/.test(key));
  if (historyAvailable && checks.ambient_cohort?.status === 'available') {
    if (clean(ambientUnphased)) evaluatedDomains.push('climate_unphased');
    if (checks.schedule.status === 'available' && clean(ambientPhased)) evaluatedDomains.push('climate_phased');
  }
  if (historyAvailable && historyMatches.every(match => match.status === 'available')) {
    if (clean(baskingUnphased)) evaluatedDomains.push('climate_basking_unphased');
    if (checks.schedule.status === 'available' && clean(baskingPhased)) evaluatedDomains.push('climate_basking_phased');
  }
  return { items, checks, conditionStates, evaluatedDomains, terrariumId: id };
}

module.exports = { CALIBRATION_VERSION, EVALUATION_WINDOW_MS, CARRY_IN_MS, SENSOR_STALE_MS, CAMERA_STALE_MS, BUZZ_STALE_MS,
  THRESHOLDS, EMPTY_QUEUE_LABEL, stableIssueKey, computeEvidenceFingerprint, isBuzzActive, isBuzzFullyCovering, isBuzzCameraCovered, projectBuzzEpisodes,
  evaluateLatestSensorFreshness, evaluateMetricExcursion, evaluateEnclosureTriage, rankFleetItems, reSurfaceDecision };
