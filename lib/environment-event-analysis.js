'use strict';

const {
  resolveInstallationTimezone,
  civilDateToMs,
  civilDateAdd,
  civilDate
} = require('./trend-window');

const ANCHOR_DATE = Symbol('environment-event-anchor-date');

function compareUtf8(left, right) {
  return Buffer.compare(Buffer.from(String(left), 'utf8'), Buffer.from(String(right), 'utf8'));
}

function compareAnalysisOccurrence(left, right) {
  const numeric = left.start_ms - right.start_ms || left.end_ms - right.end_ms;
  if (numeric) return numeric;
  for (const key of ['system', 'source_path', 'action']) {
    const compared = compareUtf8(left[key], right[key]);
    if (compared) return compared;
  }
  return 0;
}

function analysisWarningComparator(left, right) {
  for (const key of ['path', 'system', 'date', 'reason']) {
    const compared = compareUtf8(left[key] || '', right[key] || '');
    if (compared) return compared;
  }
  return 0;
}

function dstWarning(path, system, date, isEnd = false) {
  return { warning: {
    path, system, date,
    reason: `Configured ${isEnd ? 'end ' : ''}civil time does not exist due to DST spring-forward transition`
  } };
}

function configuredLookbackDays(collections, parseCanonicalTime, durationBetween) {
  let maximumMinutes = 0;
  for (const collection of collections) {
    for (const entry of collection.entries) {
      let duration = Number(entry.duration_minutes);
      if (entry.timing_mode === 'wall_clock_end') {
        duration = durationBetween(
          parseCanonicalTime(entry.start_time),
          parseCanonicalTime(entry.end_time)
        );
      }
      if (Number.isFinite(duration) && duration > maximumMinutes) maximumMinutes = duration;
    }
  }
  return Math.max(1, Math.ceil(maximumMinutes / 1440) + 1);
}

function materializeOccurrence({
  system, entry, pathName, dateStr, validation, timezone, terrarium, systems
}) {
  const startMs = civilDateToMs(dateStr, timezone,
    Math.floor(validation.startMin / 60), validation.startMin % 60, 0);
  if (!Number.isFinite(startMs)) return dstWarning(pathName, system, dateStr);

  let endMs = startMs;
  const wallClockEnd = entry.timing_mode === 'wall_clock_end' ||
    (entry.end_time && entry.timing_mode !== 'duration');
  if (wallClockEnd) {
    const endDate = validation.endMin <= validation.startMin ? civilDateAdd(dateStr, 1) : dateStr;
    endMs = civilDateToMs(endDate, timezone,
      Math.floor(validation.endMin / 60), validation.endMin % 60, 0);
    if (!Number.isFinite(endMs)) return dstWarning(pathName, system, endDate, true);
  } else if (entry.duration_minutes !== null && Number(entry.duration_minutes) > 0) {
    endMs += Number(entry.duration_minutes) * 60000;
  }

  const instant = endMs === startMs;
  const occurrence = {
    id: `${terrarium || 'default'}:${system}:${entry.id}:${dateStr}`, entry_id: entry.id,
    terrarium: terrarium || null, source: 'scheduled', source_path: pathName,
    system, type: system, system_label: systems[system].label,
    label: entry.label, desc: entry.desc || '', action: entry.action,
    max_intensity_pct: entry.max_intensity_pct, timing_mode: entry.timing_mode,
    duration_minutes: entry.duration_minutes, start_ms: startMs, end_ms: endMs,
    starts_at: new Date(startMs).toISOString(), ends_at: new Date(endMs).toISOString(),
    state: instant ? 'instant' : 'duration', is_instant: instant, is_duration: !instant,
    chart_visible: entry.chart_visible
  };
  Object.defineProperty(occurrence, ANCHOR_DATE, { value: dateStr });
  return { occurrence };
}

function contributorDetails(occurrences) {
  return occurrences.slice().sort(compareAnalysisOccurrence).map(item => ({
    entry_id: item.entry_id,
    source_path: item.source_path,
    action: item.action,
    timing_mode: item.timing_mode,
    duration_minutes: item.duration_minutes,
    label: item.label,
    desc: item.desc,
    max_intensity_pct: item.max_intensity_pct
  }));
}

function unionLightingIntervals(intervals) {
  const ordered = intervals.slice().sort(compareAnalysisOccurrence);
  const unions = [];
  for (const occurrence of ordered) {
    const current = unions.at(-1);
    if (!current || occurrence.start_ms > current.end_ms) {
      unions.push({
        start_ms: occurrence.start_ms,
        end_ms: occurrence.end_ms,
        contributors: [occurrence]
      });
    } else {
      current.end_ms = Math.max(current.end_ms, occurrence.end_ms);
      current.contributors.push(occurrence);
    }
  }
  return unions;
}

function effectiveTransitions(unions, system, systems, startMs, endMs, firstDate, lastDate) {
  return unions.filter(union => union.end_ms >= startMs && union.start_ms < endMs)
    .flatMap((union, unionIndex) => {
    const contributors = contributorDetails(union.contributors);
    const contributorIdentities = contributors.map(item => ({
      entry_id: item.entry_id,
      source_path: item.source_path
    }));
    const sourcePaths = Array.from(new Set(contributors.map(item => item.source_path))).sort(compareUtf8);
    const entryIds = Array.from(new Set(contributors.map(item => item.entry_id))).sort(compareUtf8);
    const touchesStartEdge = union.contributors.some(item => item[ANCHOR_DATE] === firstDate);
    const touchesEndEdge = union.contributors.some(item => item[ANCHOR_DATE] === lastDate);
    return [['ON', union.start_ms, touchesStartEdge], ['OFF', union.end_ms, touchesEndEdge]]
      .filter(([, atMs, synthetic]) => !synthetic && atMs >= startMs && atMs < endMs)
      .map(([action, atMs]) => ({
        id: `effective:${system}:${union.start_ms}:${union.end_ms}:${unionIndex}:${action}`,
        entry_id: entryIds.join('+'), terrarium: union.contributors[0].terrarium,
        source: 'scheduled_effective_transition', source_path: sourcePaths.join('+'),
        source_paths: sourcePaths, entry_ids: entryIds, contributor_identities: contributorIdentities,
        contributors, system, type: system, system_label: systems[system].label,
        label: `${systems[system].label} ${action}`, desc: '', action,
        max_intensity_pct: null, timing_mode: 'instant', duration_minutes: 0,
        interval_duration_minutes: (union.end_ms - union.start_ms) / 60000,
        start_ms: atMs, end_ms: atMs,
        starts_at: new Date(atMs).toISOString(), ends_at: new Date(atMs).toISOString(),
        state: 'instant', is_instant: true, is_duration: false,
        chart_visible: union.contributors.some(item => item.chart_visible)
      }));
    });
}

function isAnalysisRelevantOccurrence(item, startMs, endMs) {
  if (item.is_instant) return item.start_ms >= startMs && item.start_ms < endMs;
  if (item.end_ms > startMs && item.start_ms < endMs) return true;
  return item.start_ms >= startMs && item.start_ms < endMs;
}

function uniqueWarnings(warnings) {
  return Array.from(new Map(warnings.map(warning => [
    `${warning.path}\0${warning.system}\0${warning.date || ''}\0${warning.reason}`,
    warning
  ])).values()).sort(analysisWarningComparator);
}

function createEnvironmentAnalysisApi({
  systems,
  canonicalizeBaselineSchedules,
  scheduleCollections,
  validateEntry,
  parseCanonicalTime,
  durationBetween
}) {
  function buildEnvironmentAnalysisOccurrences(baseline, opts) {
    baseline = baseline ?? {};
    opts = opts ?? {};
    const startMs = opts.start_ms;
    const endMs = opts.end_ms;
    if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) {
      const error = new Error('Event analysis requires finite start_ms < end_ms.');
      error.code = 'EVENT_ANALYSIS_WINDOW_INVALID';
      throw error;
    }
    if (typeof opts.timezone !== 'string' || !opts.timezone.trim()) {
      const error = new Error('Event analysis requires an explicit IANA timezone.');
      error.code = 'INVALID_TIMEZONE';
      throw error;
    }

    const timezone = resolveInstallationTimezone(opts.timezone);
    const collections = scheduleCollections(canonicalizeBaselineSchedules(baseline, { strictTiming: opts.strict_timing === true }));
    const lookbackDays = configuredLookbackDays(collections, parseCanonicalTime, durationBetween);
    const firstDate = civilDateAdd(civilDate(startMs, timezone), -lookbackDays);
    const lastDate = civilDateAdd(civilDate(endMs - 1, timezone), lookbackDays);
    const dates = [];
    for (let dateStr = firstDate; dateStr <= lastDate; dateStr = civilDateAdd(dateStr, 1)) {
      dates.push(dateStr);
    }

    const expanded = [];
    const warnings = [];
    for (const collection of collections) {
      collection.entries.forEach((entry, index) => {
        const sourcePath = `${collection.path}[${index}]`;
        const validation = validateEntry(collection.system, entry, sourcePath);
        if (!validation.ok) {
          warnings.push(validation.warning);
          return;
        }
        for (const dateStr of dates) {
          const result = materializeOccurrence({
            system: collection.system,
            entry,
            pathName: sourcePath,
            dateStr,
            validation,
            timezone,
            terrarium: opts.terrarium,
            systems
          });
          if (result.warning) warnings.push(result.warning);
          if (result.occurrence) expanded.push(result.occurrence);
        }
      });
    }

    const transients = expanded
      .filter(item => item.system !== 'lights' && item.system !== 'uvb')
      .filter(item => isAnalysisRelevantOccurrence(item, startMs, endMs));
    const lighting = ['lights', 'uvb'].flatMap(system => effectiveTransitions(
      unionLightingIntervals(expanded.filter(item => item.system === system)),
      system,
      systems,
      startMs,
      endMs,
      firstDate,
      lastDate
    ));
    const occurrences = [...transients, ...lighting].sort(compareAnalysisOccurrence);

    return {
      contract_version: 'environment-analysis-v1',
      source: 'baseline_schedules',
      window: { start_ms: startMs, end_ms: endMs, timezone },
      terrarium: opts.terrarium || null,
      occurrences,
      warnings: uniqueWarnings(warnings),
      metadata: {
        lookback_days: lookbackDays,
        full_occurrences: true,
        chart_visibility_ignored: true,
        systems: Object.keys(systems)
      }
    };
  }

  return {
    buildEnvironmentAnalysisOccurrences,
    compareAnalysisOccurrence,
    analysisWarningComparator
  };
}

module.exports = {
  createEnvironmentAnalysisApi
};
