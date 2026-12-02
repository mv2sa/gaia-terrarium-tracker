'use strict';

const RAPID_CHANGE_CRITERIA = Object.freeze({
  max_window_ms: 40 * 60_000,
  max_gap_ms: 20 * 60_000,
  min_readings: 3,
  thresholds: Object.freeze({ temp_c: 2, humidity_pct: 10 })
});
const BATCH_SIZE = 1000;
const NUMERIC_TOLERANCE = 1e-9;

function meetsRapidChangeThreshold(magnitude, metric) {
  return magnitude + NUMERIC_TOLERANCE >= RAPID_CHANGE_CRITERIA.thresholds[metric];
}

function rapidChangeStatus(evaluatedMs, count, unassessed = false) {
  if (count > 0) return 'detected';
  if (unassessed) return 'insufficient_history';
  return evaluatedMs > 0 ? 'no_qualifying_changes' : 'insufficient_evidence';
}

function knownLineage(entry) {
  return entry?.available && !entry.conflict;
}

function sameLineage(left, right) {
  return knownLineage(left) && knownLineage(right) && left.producer_id === right.producer_id &&
    left.calibration_revision_id === right.calibration_revision_id;
}

// A run uses only selected-window samples. Exact supported intervals connect adjacent points,
// and every recorded lineage entry between them must agree, even for a rejected reading.
function* comparableRuns(series) {
  if (!series?.supportedIntervals.length || !series._lineage?.entries.length) return;
  const { samples, supportedIntervals, barrierTimestamps } = series;
  const lineage = series._lineage.entries.filter(entry => Number.isFinite(entry.tsMs)).sort((a, b) => a.tsMs - b.tsMs);
  let lineageIndex = 0;
  let lastLineage = null;
  let intervalIndex = 0;
  let start = null;
  let epoch = 0;
  let runEpoch = 0;

  for (let i = 0; i < samples.length; i++) {
    if ((i + 1) % BATCH_SIZE === 0) yield null;
    const at = samples[i].tsMs;
    let continuous = true;
    let atSample = null;
    while (lineageIndex < lineage.length && lineage[lineageIndex].tsMs <= at) {
      const first = lineage[lineageIndex++];
      let group = knownLineage(first) ? first : null;
      while (lineageIndex < lineage.length && lineage[lineageIndex].tsMs === first.tsMs) {
        if (!sameLineage(group, lineage[lineageIndex++])) group = null;
      }
      continuous &&= sameLineage(lastLineage, group);
      lastLineage = group;
      if (first.tsMs === at) atSample = group;
    }
    while (intervalIndex < supportedIntervals.length && supportedIntervals[intervalIndex].endMs < at) intervalIndex++;
    const interval = supportedIntervals[intervalIndex];
    const verified = atSample !== null && !barrierTimestamps.has(at);
    const linked = verified && start !== null && continuous && interval?.endMs === at &&
      interval.startMs === samples[i - 1].tsMs && interval.durationMs <= RAPID_CHANGE_CRITERIA.max_gap_ms;
    if (linked) continue;
    if (start !== null && i - start >= RAPID_CHANGE_CRITERIA.min_readings) yield { start, end: i, epoch: runEpoch };
    if (!continuous || atSample === null) epoch++;
    runEpoch = epoch;
    start = verified ? i : null;
  }
  if (start !== null && samples.length - start >= RAPID_CHANGE_CRITERIA.min_readings) yield { start, end: samples.length, epoch: runEpoch };
}

function measuredChange(samples, start, end) {
  const first = samples[start];
  const last = samples[end];
  return {
    start_ms: first.tsMs,
    end_ms: last.tsMs,
    start_value: first.value,
    end_value: last.value,
    delta: last.value - first.value,
    elapsed_ms: last.tsMs - first.tsMs,
    reading_count: end - start + 1
  };
}

function* collectDirectionalChanges(samples, run, metric, direction, changes) {
  let starts = [];
  let head = 0;
  let strongest = null;
  let lastEnd = -1;
  const skipped = RAPID_CHANGE_CRITERIA.min_readings - 1;

  for (let end = run.start + skipped; end < run.end; end++) {
    if ((end + 1) % BATCH_SIZE === 0) yield;
    const next = end - skipped;
    const cutoff = samples[end].tsMs - RAPID_CHANGE_CRITERIA.max_window_ms;
    // Keep the eligible minima for rises or maxima for drops in a monotone queue.
    // A later equal value permits a shorter window and expires later.
    while (starts.length > head && direction * (samples[starts.at(-1)].value - samples[next].value) >= 0) starts.pop();
    // The newest start is always in range: two allowed gaps fit inside the window.
    starts.push(next);
    while (samples[starts[head]].tsMs < cutoff) head++;
    const start = starts[head];
    if (head >= BATCH_SIZE && head * 2 >= starts.length) {
      starts = starts.slice(head);
      head = 0;
    }

    const magnitude = direction * (samples[end].value - samples[start].value);
    if (!meetsRapidChangeThreshold(magnitude, metric)) continue;
    if (strongest && start >= lastEnd) {
      changes.push(strongest);
      strongest = null;
    }
    lastEnd = end;
    const magnitudeGain = strongest ? magnitude - Math.abs(strongest.delta) : Infinity;
    const elapsed = samples[end].tsMs - samples[start].tsMs;
    if (magnitudeGain > NUMERIC_TOLERANCE || (Math.abs(magnitudeGain) <= NUMERIC_TOLERANCE && elapsed < strongest.elapsed_ms)) {
      strongest = measuredChange(samples, start, end);
    }
  }
  if (strongest) changes.push(strongest);
}

async function detectRapidChanges(series, metric, yieldEventLoop, onRun) {
  const changes = [];
  let evaluatedMs = 0;
  for (const run of comparableRuns(series)) {
    if (run === null) {
      await yieldEventLoop?.();
      continue;
    }
    const { samples } = series;
    onRun?.(run);
    evaluatedMs += samples[run.end - 1].tsMs - samples[run.start].tsMs;
    for (const direction of [1, -1]) {
      for (const _ of collectDirectionalChanges(samples, run, metric, direction, changes)) await yieldEventLoop?.();
    }
  }
  changes.sort((a, b) => a.start_ms - b.start_ms || a.end_ms - b.end_ms);
  return { status: rapidChangeStatus(evaluatedMs, changes.length), evaluated_ms: evaluatedMs, changes };
}

module.exports = { RAPID_CHANGE_CRITERIA, detectRapidChanges, meetsRapidChangeThreshold, rapidChangeStatus };
