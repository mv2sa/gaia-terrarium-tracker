'use strict';

const { compareUtf8 } = require('./sensor-report-series');

const MINUTE_MS = 60 * 1000;
const BUNDLE_GAP_MS = 5 * MINUTE_MS;
const BASELINE_MS = 30 * MINUTE_MS;
const RESPONSE_HORIZON_MS = 120 * MINUTE_MS;
const RESPONSE_SYSTEMS = new Set(['lights', 'uvb', 'fog', 'mist', 'fan']);

function occurrenceStart(occurrence) {
  if (Number.isFinite(occurrence?.start_ms)) return occurrence.start_ms;
  return Date.parse(occurrence?.starts_at);
}

function occurrenceEnd(occurrence) {
  if (Number.isFinite(occurrence?.end_ms)) return occurrence.end_ms;
  const parsed = Date.parse(occurrence?.ends_at);
  return Number.isFinite(parsed) ? parsed : occurrenceStart(occurrence);
}

function occurrenceDurationMinutes(occurrence) {
  const configured = Number(occurrence?.duration_minutes);
  if (Number.isFinite(configured) && configured > 0) return configured;
  const elapsed = occurrenceEnd(occurrence) - occurrenceStart(occurrence);
  return elapsed > 0 ? elapsed / MINUTE_MS : 0;
}

function compareOccurrences(left, right) {
  const numeric = occurrenceStart(left) - occurrenceStart(right) || occurrenceEnd(left) - occurrenceEnd(right);
  if (numeric) return numeric;
  const leftSystem = left.system || left.type || '';
  const rightSystem = right.system || right.type || '';
  for (const [leftValue, rightValue] of [
    [leftSystem, rightSystem],
    [left.source_path || '', right.source_path || ''],
    [left.action || '', right.action || '']
  ]) {
    const compared = compareUtf8(leftValue, rightValue);
    if (compared) return compared;
  }
  return 0;
}

function provenanceToken(occurrence, anchorMs) {
  const token = {
    entry_id: String(occurrence.entry_id || ''),
    source_path: String(occurrence.source_path || ''),
    action: String(occurrence.action || ''),
    duration_minutes: occurrenceDurationMinutes(occurrence)
  };
  if (Number.isFinite(occurrence.interval_duration_minutes)) {
    token.interval_duration_minutes = occurrence.interval_duration_minutes;
  }
  if (Number.isFinite(anchorMs)) {
    token.start_offset_minutes = (occurrenceStart(occurrence) - anchorMs) / MINUTE_MS;
  }
  return token;
}

function stableBundleSignature(occurrences) {
  return JSON.stringify((Array.isArray(occurrences) ? occurrences : [])
    .slice()
    .sort(compareOccurrences)
    .map(item => provenanceToken(item)));
}

function finalizeBundle(occurrences) {
  const ordered = occurrences.slice().sort(compareOccurrences);
  const anchorMs = occurrenceStart(ordered[0]);
  const endMs = Math.max(...ordered.map(occurrenceEnd));
  const primarySignature = stableBundleSignature(ordered);
  return {
    anchor_ms: anchorMs,
    end_ms: endMs,
    starts_at: new Date(anchorMs).toISOString(),
    ends_at: new Date(endMs).toISOString(),
    duration_ms: endMs - anchorMs,
    occurrences: ordered,
    primary_signature: primarySignature,
    signature: primarySignature,
    compound: ordered.length > 1,
    confounded: false,
    confounders: []
  };
}

function bundleEventOccurrences(occurrences, options = {}) {
  const maxGapMs = Number.isFinite(options.max_gap_ms) ? options.max_gap_ms : BUNDLE_GAP_MS;
  const ordered = (Array.isArray(occurrences) ? occurrences : [])
    .filter(item => RESPONSE_SYSTEMS.has(item?.system || item?.type) &&
      Number.isFinite(occurrenceStart(item)) && Number.isFinite(occurrenceEnd(item)))
    .slice()
    .sort(compareOccurrences);
  const groups = [];
  let current = [];
  let anchorMs = null;
  for (const occurrence of ordered) {
    const startMs = occurrenceStart(occurrence);
    if (current.length && (startMs - anchorMs > maxGapMs)) {
      groups.push(finalizeBundle(current));
      current = [];
      anchorMs = null;
    }
    current.push(occurrence);
    if (anchorMs === null) {
      anchorMs = startMs;
    }
  }
  if (current.length) groups.push(finalizeBundle(current));
  return groups;
}

function bundleIntersectsHorizon(bundle, startMs, endMs) {
  if (bundle.end_ms === bundle.anchor_ms) {
    return bundle.anchor_ms >= startMs && bundle.anchor_ms < endMs;
  }
  return bundle.end_ms > startMs && bundle.anchor_ms < endMs;
}

function compareConfounderProvenance(left, right) {
  const numeric = left.start_offset_minutes - right.start_offset_minutes;
  if (numeric) return numeric;
  for (const key of ['entry_id', 'source_path', 'action']) {
    const compared = compareUtf8(left[key], right[key]);
    if (compared) return compared;
  }
  return left.duration_minutes - right.duration_minutes;
}

function compoundSignature(primary, confounders) {
  const confoundingProvenance = confounders.flatMap(bundle => bundle.occurrences.map(occurrence =>
    provenanceToken(occurrence, primary.anchor_ms)));
  confoundingProvenance.sort(compareConfounderProvenance);
  return JSON.stringify({
    primary: JSON.parse(primary.primary_signature),
    confounders: confoundingProvenance
  });
}

function compareConfoundingCandidates(left, right) {
  const startDifference = left.anchor_ms - right.anchor_ms;
  if (startDifference) return startDifference;
  const endDifference = left.end_ms - right.end_ms;
  if (endDifference) return endDifference;
  return compareUtf8(left.primary_signature, right.primary_signature);
}

function annotateBundleConfounding(bundles) {
  const ordered = (Array.isArray(bundles) ? bundles : []).slice().sort(compareConfoundingCandidates);
  return ordered.map((primary, primaryIndex) => {
    const horizonStart = primary.anchor_ms - BASELINE_MS;
    const horizonEnd = primary.end_ms + RESPONSE_HORIZON_MS;
    const confoundingBundles = ordered.filter((candidate, candidateIndex) =>
      candidateIndex !== primaryIndex && bundleIntersectsHorizon(candidate, horizonStart, horizonEnd));
    const confounders = confoundingBundles.map(candidate => ({
      anchor_ms: candidate.anchor_ms,
      end_ms: candidate.end_ms,
      start_offset_ms: candidate.anchor_ms - primary.anchor_ms,
      primary_signature: candidate.primary_signature,
      occurrences: candidate.occurrences.map(item => provenanceToken(item, primary.anchor_ms))
    }));
    return {
      ...primary,
      signature: confounders.length ? compoundSignature(primary, confoundingBundles) : primary.primary_signature,
      confounded: confounders.length > 0,
      confounders
    };
  });
}

function buildEventBundles(occurrences, options = {}) {
  return annotateBundleConfounding(bundleEventOccurrences(occurrences, options));
}

function bundleBelongsToWindow(bundle, window) {
  return Number.isFinite(bundle?.anchor_ms) &&
    Number.isFinite(window?.start_ms) &&
    Number.isFinite(window?.end_ms) &&
    bundle.anchor_ms >= window.start_ms && bundle.anchor_ms < window.end_ms;
}

module.exports = {
  MINUTE_MS,
  BUNDLE_GAP_MS,
  BASELINE_MS,
  RESPONSE_HORIZON_MS,
  occurrenceStart,
  occurrenceEnd,
  occurrenceDurationMinutes,
  compareOccurrences,
  provenanceToken,
  stableBundleSignature,
  bundleEventOccurrences,
  annotateBundleConfounding,
  buildEventBundles,
  bundleBelongsToWindow,
  compoundSignature,
  compareConfounderProvenance,
  compareBundles: compareConfoundingCandidates
};
