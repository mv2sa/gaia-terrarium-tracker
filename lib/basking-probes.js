'use strict';

const { resolvePhotoperiodIntervals, canonicalClock } = require('./hardware-cards');
const { normalizeMainLightsSchedule } = require('./sensor-report-daily-evidence');
const { PROBE_SAFETY_DISCLOSURE, RETROSPECTIVE_SCHEDULE_DISCLOSURE } = require('./sensor-report-telemetry');

const BASKING_PROBES_MAX = 16;
const BASKING_WARMUP_GRACE_MS = 30 * 60 * 1000;
const BAD_METADATA = ['unmapped', 'ambiguous', 'incompatible'];

function validateBaskingProbes(raw, terrariumId) {
  const invalid = () => { throw Object.assign(new Error('Invalid basking probes.'), { status: 400, code: 'BASELINE_BASKING_PROBES_INVALID' }); };
  if (!Array.isArray(raw) || raw.length > BASKING_PROBES_MAX || typeof terrariumId !== 'string' || !terrariumId.trim()) invalid();
  const seen = new Set();
  return raw.map(item => {
    if (!item || typeof item !== 'object' || Object.getPrototypeOf(item) !== Object.prototype ||
        Reflect.ownKeys(item).length !== 2 || !Object.hasOwn(item, 'terrarium') || !Object.hasOwn(item, 'label') ||
        typeof item.terrarium !== 'string' || item.terrarium !== terrariumId || typeof item.label !== 'string' ||
        item.label.length > 200 || /[\u0000-\u001f\u007f]/.test(item.label)) invalid();
    const label = item.label.trim();
    if (!label || seen.has(label)) invalid();
    seen.add(label);
    return { terrarium: item.terrarium, label };
  });
}

function normalizeBaskingProbes(raw, terrariumId) {
  return raw === undefined ? undefined : validateBaskingProbes(raw, terrariumId);
}

function baskingLabelSet(baskingProbes, terrariumId) {
  return new Set((Array.isArray(baskingProbes) ? baskingProbes : [])
    .filter(entry => typeof entry?.label === 'string' && (!terrariumId || entry.terrarium === terrariumId))
    .map(entry => entry.label));
}

function descriptorReason(matches) {
  if (!matches.length) return 'missing_probe';
  if (matches.length > 1) return 'ambiguous_probe';
  if (matches[0].role === 'reference') return 'reference';
  if (BAD_METADATA.includes(matches[0].metadata_status)) return 'metadata_unavailable';
  return null;
}

function resolveBaskingProbeMatches(descriptors, baskingProbes, terrariumId) {
  return (Array.isArray(baskingProbes) ? baskingProbes : []).filter(entry => entry && (!terrariumId || entry.terrarium === terrariumId))
    .map(entry => {
      const matches = (Array.isArray(descriptors) ? descriptors : []).filter(desc =>
        desc?.recorded_label === entry.label && (!desc.terrarium || desc.terrarium === entry.terrarium));
      const reason = descriptorReason(matches) || null;
      return { terrarium: entry.terrarium, label: entry.label, status: reason ? 'unavailable' : 'available',
        reason: reason === 'missing_probe' ? 'basking_probe_unavailable' : reason, descriptor: reason ? null : matches[0] };
    });
}

function validTimer(timer) {
  const start = canonicalClock(timer?.start_time), end = canonicalClock(timer?.end_time);
  return Boolean(start && end && start !== end);
}

function hardwareSchedule(baseline) {
  const cards = baseline.hardware.filter(card => card?.type === 'light' && Array.isArray(card.timers) && card.timers.some(validTimer));
  if (!cards.length) return null;
  const primary = cards.filter(card => card.photoperiod_primary === true);
  const spans = resolvePhotoperiodIntervals({ hardware: primary.length ? primary : [cards[0]] });
  if (!spans?.length) return null;
  const entries = spans.map(span => ({ startMinutes: span.start_min, endMinutes: span.end_min % 1440,
    durationMinutes: null, timingMode: 'wall_clock_end' }));
  if (spans.length > 1 && spans[0].start_min === 0 && spans.at(-1).end_min === 1440) {
    entries[0].startMinutes = spans.at(-1).start_min;
    entries.pop();
  }
  return { available: true, reason: null, entries };
}

function resolveEffectivePhotoperiod(baseline, { hardwareCardsEnabled = false } = {}) {
  if (hardwareCardsEnabled === true && Array.isArray(baseline?.hardware) && baseline.hardware.length) {
    const schedule = hardwareSchedule(baseline);
    if (schedule) return { available: true, source: 'hardware_cards', reason: null, schedule, disclosure: RETROSPECTIVE_SCHEDULE_DISCLOSURE };
    return { available: false, source: null, reason: 'schedule_unavailable', schedule: null, disclosure: RETROSPECTIVE_SCHEDULE_DISCLOSURE };
  }
  const schedule = normalizeMainLightsSchedule(baseline?.schedules?.main_lights);
  if (schedule.available) return { available: true, source: 'legacy_main_lights', reason: null, schedule, disclosure: RETROSPECTIVE_SCHEDULE_DISCLOSURE };
  return { available: false, source: null, reason: 'schedule_unavailable', schedule: null, disclosure: RETROSPECTIVE_SCHEDULE_DISCLOSURE };
}

function applyBaskingWarmupGrace(lightsOnIntervals, { graceMs = BASKING_WARMUP_GRACE_MS, windowStartMs, windowEndMs } = {}) {
  return lightsOnIntervals.map(interval => ({
    start_ms: Math.max(interval.start_ms + graceMs, windowStartMs ?? -Infinity),
    end_ms: Math.min(interval.end_ms, windowEndMs ?? Infinity)
  })).filter(interval => interval.start_ms < interval.end_ms);
}

function resolveAmbientCohort({ descriptors = [], overviewSensor = null, baskingProbes = [], terrariumId } = {}) {
  const baskingSet = baskingLabelSet(baskingProbes, terrariumId);
  const mean = overviewSensor?.mode === 'mean' && Array.isArray(overviewSensor.meanProbes) && overviewSensor.meanProbes.length > 0;
  const selected = mean ? overviewSensor.meanProbes : overviewSensor?.selectedProbe ? [overviewSensor.selectedProbe] : null;
  const mode = mean ? 'mean' : 'named', probes = [], excluded = [];
  if (selected) {
    for (const pair of selected) {
      const reason = baskingSet.has(pair.label) ? (mean ? 'basking_probe_excluded' : 'selected_probe_is_basking') :
        descriptorReason(descriptors.filter(desc => desc?.recorded_label === pair.label));
      if (reason) excluded.push({ terrarium: pair.terrarium, label: pair.label, reason });
      else probes.push(descriptors.find(desc => desc?.recorded_label === pair.label));
    }
    const reason = probes.length ? null : mean && excluded.every(e => e.reason === 'basking_probe_excluded') ?
      'selected_probe_is_basking' : (excluded[0]?.reason || 'no_ambient_probes');
    return { status: probes.length ? 'available' : 'unavailable', reason, mode, probes, excluded };
  }
  const counts = new Map();
  for (const desc of descriptors) if (desc) counts.set(desc.recorded_label, (counts.get(desc.recorded_label) || 0) + 1);
  for (const desc of descriptors) {
    if (baskingSet.has(desc?.recorded_label)) excluded.push({ terrarium: desc.terrarium, label: desc.recorded_label, reason: 'basking_probe_excluded' });
    else if (desc && counts.get(desc.recorded_label) > 1) excluded.push({ terrarium: desc.terrarium, label: desc.recorded_label, reason: 'ambiguous_probe' });
    else if (desc && !descriptorReason([desc])) probes.push(desc);
  }
  return { status: probes.length ? 'available' : 'unavailable',
    reason: probes.length ? null : excluded.some(e => e.reason === 'basking_probe_excluded') ? 'no_ambient_probes' :
      excluded[0]?.reason || 'missing_probe', mode, probes, excluded };
}

function renderMarkdownBaskingProbes(baskingProbes) {
  if (!Array.isArray(baskingProbes) || !baskingProbes.length) return '';
  const bullets = baskingProbes.map(entry => `*   ${String(entry?.label || '').replace(/[\\`*_{}\[\]()#+|>~<>]/g, '\\$&').replace(/[\u0000-\u001f\u007f]/g, ' ')}`).join('\n');
  return `##Basking Probes##\n\n${bullets}\n\n> ${PROBE_SAFETY_DISCLOSURE}\n\n`;
}

module.exports = { BASKING_PROBES_MAX, BASKING_WARMUP_GRACE_MS, PROBE_SAFETY_DISCLOSURE, RETROSPECTIVE_SCHEDULE_DISCLOSURE,
  validateBaskingProbes, normalizeBaskingProbes, baskingLabelSet, resolveBaskingProbeMatches, resolveEffectivePhotoperiod,
  applyBaskingWarmupGrace, resolveAmbientCohort, renderMarkdownBaskingProbes };
