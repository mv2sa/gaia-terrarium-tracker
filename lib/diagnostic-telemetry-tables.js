'use strict';

const { escapeReportTableCell } = require('./data-report-period');
const { reportNumber, reportDuration, formatTemperature, formatHumidity } = require('./report-presentation');

function literalNumber(text) {
  return text.replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function metricValue(value, metric, unit) {
  return literalNumber(metric === 'temp_c' ? formatTemperature(value, unit) : formatHumidity(value));
}

function durationValue(milliseconds, options) {
  return options?.structured ? literalNumber(reportDuration(milliseconds)) : `${fmtHours(milliseconds)}h`;
}

function hoursValue(hours, options, digits = 2) {
  return options?.structured ? literalNumber(reportDuration(hours * 3600000)) : `${fmtNumber(hours, digits, options)}h`;
}

function fmtNumber(value, digits = 1, options = {}) {
  if (!Number.isFinite(value)) return "—";
  if (options?.structured) {
    return literalNumber(reportNumber(value, { digits }));
  }
  return Number(value).toFixed(digits);
}

function fmtHours(milliseconds) {
  return (milliseconds / 3600000).toFixed(2);
}

function fmtPercent(value, options) {
  if (!Number.isFinite(value)) return "—";
  if (options?.structured) {
    const str = `${reportNumber(value, { thresholds: [0, 100] })}%`;
    return str.replace(/</g, '&lt;').replace(/>/g, '&gt;');
  }
  return `${Number(value).toFixed(1)}%`;
}

function fmtDuration(milliseconds) {
  if (milliseconds >= 3600000)
    return `${(milliseconds / 3600000).toFixed(1)}h`;
  if (milliseconds > 0 && milliseconds < 60000) return `<1m`;
  return `${Math.round(milliseconds / 60000)}m`;
}

function fmtThresholdRh(value, options) {
  if (!Number.isFinite(value)) return "—";
  if (options?.structured) {
    const str = `${reportNumber(value, { thresholds: [80] })}% RH`;
    return str.replace(/</g, '&lt;').replace(/>/g, '&gt;');
  }
  const rounded = Number(value.toFixed(1));
  if (value < 80 && rounded >= 80) return "<80% RH";
  return `${value.toFixed(1)}% RH`;
}

function fmtTimestamp(iso) {
  const match = iso.match(/^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})/);
  return `${match[1]} ${match[2]}`;
}

function probeName(series) {
  return escapeReportTableCell(series.name);
}

function metricLabel(metric, tempUnit) {
  return metric === "temp_c" ? `Temp ${tempUnit === 'f' ? '°F' : '°C'}` : "RH %";
}

function metricRows(windowEvidence) {
  const rows = [];
  for (const series of windowEvidence.series) {
    for (const metric of ["temp_c", "humidity_pct"]) {
      rows.push([series, metric, series.metrics[metric]]);
    }
  }
  return rows;
}

function exclusionSummary(evidence) {
  const excluded = evidence.hygiene.excluded;
  const reasons = [
    ["heater", excluded.heater_active],
    ["nonfinite", excluded.non_finite],
    ["range", excluded.out_of_range],
    ["conflict", excluded.conflict],
    ["duplicate", excluded.duplicate]
  ].filter(([, count]) => count).map(([reason, count]) => `${reason}:${count}`);
  return reasons.length ? `${excluded.total_excluded} (${reasons.join(", ")})` : "0";
}

function coverageTable(windowEvidence, tempUnit, options = {}) {
  let md =
    `| Probe | Metric | Samples | Coverage | Median int. | First | Last | Leading unknown | Internal unknown | Trailing unknown | Longest gap | Excl. |\n` +
    `|---|---|---|---|---|---|---|---|---|---|---|---|\n`;
  for (const [series, metric, evidence] of metricRows(windowEvidence)) {
    const duration = evidence.duration;
    const first = evidence.first_sample;
    const last = evidence.last_sample;
    const firstVal = first ? (options?.structured ? metricValue(first.value, metric, tempUnit, options) : fmtNumber(first.value, 1, options)) : null;
    const lastVal = last ? (options?.structured ? metricValue(last.value, metric, tempUnit, options) : fmtNumber(last.value, 1, options)) : null;
    md +=
      `| ${probeName(series)} | ${metricLabel(metric, tempUnit)} | ${evidence.sample_stats.count} | ` +
      `${duration.available ? fmtPercent(duration.coverage_pct, options) : `n/a (${duration.reason})`} | ` +
      `${evidence.cadence.available ? (options?.structured ? literalNumber(reportDuration(evidence.cadence.cadence_ms)) : fmtDuration(evidence.cadence.cadence_ms)) : "n/a"} | ` +
      `${first ? `${fmtTimestamp(first.timestamp)} (${firstVal})` : "—"} | ` +
      `${last ? `${fmtTimestamp(last.timestamp)} (${lastVal})` : "—"} | ` +
      `${duration.available ? (options?.structured ? literalNumber(reportDuration(duration.leading_gap_ms)) : fmtDuration(duration.leading_gap_ms)) : "n/a"} | ` +
      `${duration.available ? (options?.structured ? literalNumber(reportDuration(duration.internal_gaps.total_ms)) : fmtDuration(duration.internal_gaps.total_ms)) : "n/a"} | ` +
      `${duration.available ? (options?.structured ? literalNumber(reportDuration(duration.trailing_gap_ms)) : fmtDuration(duration.trailing_gap_ms)) : "n/a"} | ` +
      `${duration.available ? (options?.structured ? literalNumber(reportDuration(duration.internal_gaps.max_ms)) : fmtDuration(duration.internal_gaps.max_ms)) : "n/a"} | ` +
      `${exclusionSummary(evidence)} |\n`;
  }
  return md;
}

function dayNightTable(windowEvidence, tempUnit, options = {}) {
  if (!windowEvidence.schedule.available) {
    return `> Lights-on/lights-off statistics unavailable (${windowEvidence.schedule.reason}).\n`;
  }
  let md =
    `| Probe | Metric | Lights-on mean | Lights-on min | Lights-on max | Lights-on cov | Lights-off mean | Lights-off min | Lights-off max | Lights-off cov |\n` +
    `|---|---|---|---|---|---|---|---|---|---|\n`;
  const isF = tempUnit === 'f';
  for (const [series, metric, evidence] of metricRows(windowEvidence)) {
    const dayNight = evidence.day_night;
    if (!dayNight.available) {
      md += `| ${probeName(series)} | ${metricLabel(metric, tempUnit)} | — | — | — | — | — | — | — | — |\n`;
      continue;
    }
    const coverage = (side) =>
      side.coverage_pct != null
        ? `${fmtPercent(side.coverage_pct, options)} (${hoursValue(side.known_duration_hours, options)})`
        : "—";
    const fmtVal = val => {
      if (options?.structured) return metricValue(val, metric, tempUnit, options);
      return metric === 'temp_c' && isF ? fmtNumber((Number(val) * 9 / 5) + 32, 1) : fmtNumber(val);
    };
    md +=
      `| ${probeName(series)} | ${metricLabel(metric, tempUnit)} | ${fmtVal(dayNight.day.mean)} | ` +
      `${fmtVal(dayNight.day.min)} | ${fmtVal(dayNight.day.max)} | ${coverage(dayNight.day)} | ` +
      `${fmtVal(dayNight.night.mean)} | ${fmtVal(dayNight.night.min)} | ` +
      `${fmtVal(dayNight.night.max)} | ${coverage(dayNight.night)} |\n`;
  }
  return md;
}

function bandTable(windowEvidence, tempUnit, options = {}) {
  const isF = tempUnit === 'f';
  let md = isF
    ? `| Probe | Phase | <68°F | 68-<72°F | 72-<75°F | 75-<81°F | 81-84°F | >84°F | Covered |\n|---|---|---|---|---|---|---|---|---|\n`
    : `| Probe | Phase | <20°C | 20-<22°C | 22-<24°C | 24-<27°C | 27-29°C | >29°C | Covered |\n|---|---|---|---|---|---|---|---|---|\n`;
  for (const series of windowEvidence.series) {
    const bands = series.metrics.temp_c.bands;
    if (!bands?.available) {
      md += `| ${probeName(series)} | All hours | — | — | — | — | — | — | — |\n`;
      continue;
    }
    const cell = (dist, key) =>
      `${durationValue(dist.bands[key].duration_ms, options)} (${fmtPercent(dist.bands[key].pct, options)})`;
    md +=
      `| ${probeName(series)} | All hours | ${cell(bands, "lt_20")} | ${cell(bands, "from_20_to_22")} | ` +
      `${cell(bands, "from_22_to_24")} | ${cell(bands, "from_24_to_27")} | ${cell(bands, "from_27_to_29")} | ` +
      `${cell(bands, "gt_29")} | ${options?.structured ? hoursValue(bands.total_covered_hours, options) : `${bands.total_covered_hours}h`} |\n`;
    if (bands.lights_on?.available) {
      const lo = bands.lights_on;
      md +=
        `| ${probeName(series)} | Lights-on | ${cell(lo, "lt_20")} | ${cell(lo, "from_20_to_22")} | ` +
        `${cell(lo, "from_22_to_24")} | ${cell(lo, "from_24_to_27")} | ${cell(lo, "from_27_to_29")} | ` +
        `${cell(lo, "gt_29")} | ${hoursValue(lo.covered_duration_hours, options)} (${fmtPercent(lo.coverage_pct, options)} cov) |\n`;
    } else {
      md += `| ${probeName(series)} | Lights-on | — | — | — | — | — | — | n/a (${bands.lights_on.reason}) |\n`;
    }
    if (bands.lights_off?.available) {
      const lf = bands.lights_off;
      md +=
        `| ${probeName(series)} | Lights-off | ${cell(lf, "lt_20")} | ${cell(lf, "from_20_to_22")} | ` +
        `${cell(lf, "from_22_to_24")} | ${cell(lf, "from_24_to_27")} | ${cell(lf, "from_27_to_29")} | ` +
        `${cell(lf, "gt_29")} | ${hoursValue(lf.covered_duration_hours, options)} (${fmtPercent(lf.coverage_pct, options)} cov) |\n`;
    } else {
      md += `| ${probeName(series)} | Lights-off | — | — | — | — | — | — | n/a (${bands.lights_off.reason}) |\n`;
    }
  }
  return md;
}

function warmOpportunityTable(windowEvidence, tempUnit, options = {}) {
  if (!windowEvidence.schedule.available) {
    return `> Warm opportunity analysis unavailable (${windowEvidence.schedule.reason}).\n`;
  }
  const isF = tempUnit === 'f';
  let md = isF
    ? `| Probe | Expected light dates | Covered dates | Median cov | Dates with any >=75°F | Median >=75°F | Range >=75°F | Dates with any >84°F |\n|---|---|---|---|---|---|---|---|\n`
    : `| Probe | Expected light dates | Covered dates | Median cov | Dates with any >=24°C | Median >=24°C | Range >=24°C | Dates with any >29°C |\n|---|---|---|---|---|---|---|---|\n`;
  for (const series of windowEvidence.series) {
    const opp = series.metrics.temp_c.warm_opportunity;
    if (!opp.available) {
      md += `| ${probeName(series)} | — | — | — | — | — | — | n/a (${opp.reason}) |\n`;
      continue;
    }
    const medianHrs = opp.median_hours_ge_24 != null ? hoursValue(opp.median_hours_ge_24, options, 1) : "—";
    const rangeHrs = opp.min_hours_ge_24 != null
      ? (options?.structured ? `${hoursValue(opp.min_hours_ge_24, options)} - ${hoursValue(opp.max_hours_ge_24, options)}` : `${fmtNumber(opp.min_hours_ge_24, 1, options)} - ${fmtNumber(opp.max_hours_ge_24, 1, options)}h`)
      : "—";
    md +=
      `| ${probeName(series)} | ${opp.expected_dates} | ${opp.covered_dates} | ` +
      `${fmtPercent(opp.median_coverage_pct, options)} | ${opp.dates_with_ge_24} | ` +
      `${medianHrs} | ${rangeHrs} | ${opp.dates_with_gt_29} |\n`;
  }
  return md;
}

function dailyHumidityConsistencyTable(windowEvidence, options = {}) {
  if (!windowEvidence.schedule.available) {
    return `> Daily lights-on humidity consistency unavailable (${windowEvidence.schedule.reason}).\n`;
  }
  const consistency = windowEvidence.daily_consistency;
  if (!consistency?.available) {
    return `> Daily lights-on humidity consistency unavailable (${consistency?.reason || 'unavailable'}).\n`;
  }
  let md =
    `| Probe | Dates | Median coverage | Daily min RH median (range) | Daily hours <80% median (range) | Dates with any <80% |\n` +
    `|---|---|---|---|---|---|\n`;
  for (const series of windowEvidence.series) {
    const rh = consistency.probes?.[series.series_id]?.humidity;
    if (!rh?.available) {
      md += `| ${probeName(series)} | — | — | — | — | n/a (${rh?.reason || 'unavailable'}) |\n`;
      continue;
    }
    const medMin = fmtThresholdRh(rh.median_min_rh, options);
    const rangeMin = rh.min_min_rh != null && rh.max_min_rh != null
      ? `${fmtThresholdRh(rh.min_min_rh, options)} - ${fmtThresholdRh(rh.max_min_rh, options)}`
      : "—";
    const minRh = rangeMin === "—" ? medMin : `${medMin} (${rangeMin})`;
    const datesLt80 = rh.covered_complete_dates > 0 ? String(rh.dates_with_any_lt_80) : "—";
    const medLt80 = rh.median_duration_lt_80_ms != null ? fmtDuration(rh.median_duration_lt_80_ms) : "—";
    const rangeLt80 = rh.min_duration_lt_80_ms != null && rh.max_duration_lt_80_ms != null
      ? `${fmtDuration(rh.min_duration_lt_80_ms)} - ${fmtDuration(rh.max_duration_lt_80_ms)}`
      : "—";
    const hoursLt80 = rangeLt80 === "—" ? medLt80 : `${medLt80} (${rangeLt80})`;
    md +=
      `| ${probeName(series)} | ${rh.covered_complete_dates} / ${rh.expected_complete_dates} | ` +
      `${fmtPercent(rh.median_coverage_pct, options)} | ${minRh} | ${hoursLt80} | ${datesLt80} |\n`;
  }
  return md;
}

function dailyAirTemperatureConsistencyTable(windowEvidence, tempUnit, options = {}) {
  if (!windowEvidence.schedule.available) {
    return `> Daily air-temperature consistency unavailable (${windowEvidence.schedule.reason}).\n`;
  }
  const consistency = windowEvidence.daily_consistency;
  if (!consistency?.available) {
    return `> Daily air-temperature consistency unavailable (${consistency?.reason || 'unavailable'}).\n`;
  }
  const isF = tempUnit === 'f';
  const unitLabel = isF ? '°F' : '°C';
  const cvt = c => (isF ? (Number(c) * 9 / 5) + 32 : Number(c));
  let md =
    `| Probe | Lights-on dates / coverage | Daily max air temp median (range) | Lights-off dates / coverage | Daily min air temp median (range) |\n` +
    `|---|---|---|---|---|\n`;
  for (const series of windowEvidence.series) {
    const temp = consistency.probes?.[series.series_id]?.temperature;
    if (!temp?.available) {
      md += `| ${probeName(series)} | — | — | — | n/a (${temp?.reason || 'unavailable'}) |\n`;
      continue;
    }
    const lo = temp.lights_on;
    const lf = temp.lights_off;
    const loDates = lo?.covered_complete_dates != null
      ? `${lo.covered_complete_dates} / ${temp.expected_complete_dates} · ${fmtPercent(lo.median_coverage_pct, options)}`
      : "—";
    const medMax = lo?.median_max_temp_c != null ? `${fmtNumber(cvt(lo.median_max_temp_c), 1, options)} ${unitLabel}` : "—";
    const rangeMax = lo?.min_max_temp_c != null && lo?.max_max_temp_c != null
      ? `${fmtNumber(cvt(lo.min_max_temp_c), 1, options)} - ${fmtNumber(cvt(lo.max_max_temp_c), 1, options)} ${unitLabel}`
      : "—";
    const maxTemp = rangeMax === "—" ? medMax : `${medMax} (${rangeMax})`;

    let lfDates = "—";
    let medMin = "—";
    let rangeMin = "—";
    if (!lf?.available) {
      const reason = lf?.reason || 'unavailable';
      lfDates = `n/a (${reason})`;
      medMin = `n/a (${reason})`;
    } else {
      lfDates = `${lf.covered_complete_dates} / ${temp.expected_complete_dates} · ${fmtPercent(lf.median_coverage_pct, options)}`;
      if (lf.median_min_temp_c != null) medMin = `${fmtNumber(cvt(lf.median_min_temp_c), 1, options)} ${unitLabel}`;
      if (lf.min_min_temp_c != null && lf.max_min_temp_c != null) {
        rangeMin = `${fmtNumber(cvt(lf.min_min_temp_c), 1, options)} - ${fmtNumber(cvt(lf.max_min_temp_c), 1, options)} ${unitLabel}`;
      }
    }
    const minTemp = rangeMin === "—" ? medMin : `${medMin} (${rangeMin})`;

    md +=
      `| ${probeName(series)} | ${loDates} | ${maxTemp} | ${lfDates} | ${minTemp} |\n`;
  }
  return md;
}

function crossProbeSpreadTable(windowEvidence, tempUnit, options = {}) {
  if (!windowEvidence.schedule.available) {
    return `> Cross-probe air-temperature spread unavailable (${windowEvidence.schedule.reason}).\n`;
  }
  const spread = windowEvidence.daily_consistency?.cross_probe_spread;
  if (!spread?.available) {
    return `> Cross-probe air-temperature spread unavailable (${spread?.reason || 'unavailable'}).\n`;
  }
  const isF = tempUnit === 'f';
  const unitLabel = isF ? '°F' : '°C';
  const cvtDelta = c => (isF ? Number(c) * 9 / 5 : Number(c));
  let md =
    `| Dates with overlap / expected | Median overlap coverage | Daily max spread median (range) |\n` +
    `|---|---|---|\n`;
  const medSpread = spread.median_max_spread_c != null ? `${fmtNumber(cvtDelta(spread.median_max_spread_c), 1, options)} ${unitLabel}` : "—";
  const rangeSpread = spread.min_max_spread_c != null && spread.max_max_spread_c != null
    ? `${fmtNumber(cvtDelta(spread.min_max_spread_c), 1, options)} - ${fmtNumber(cvtDelta(spread.max_max_spread_c), 1, options)} ${unitLabel}`
    : "—";
  const spreadValue = rangeSpread === "—" ? medSpread : `${medSpread} (${rangeSpread})`;
  md += `| ${spread.covered_complete_dates} / ${spread.expected_complete_dates} | ` +
    `${fmtPercent(spread.median_overlap_coverage_pct, options)} | ${spreadValue} |\n`;
  return md;
}

function humidityTable(windowEvidence, options = {}) {
  let md = `| Probe | Lights-on covered | <80% | <70% |\n|---|---|---|---|\n`;
  const isStructured = Boolean(options?.structured);
  for (const series of windowEvidence.series) {
    const humidity = series.metrics.humidity_pct.lights_on_rh;
    if (!humidity.available) {
      md += `| ${probeName(series)} | — | — | — |\n`;
      continue;
    }
    const formatDurationThreshold = (threshold) => {
      if (isStructured) return reportDuration(threshold.duration_ms);
      return `${fmtHours(threshold.duration_ms)}h`;
    };
    const cell = (threshold) =>
      `${formatDurationThreshold(threshold)} (${fmtPercent(threshold.pct, options)})`;
    md +=
      `| ${probeName(series)} | ${isStructured ? hoursValue(humidity.day_covered_hours, options) : `${humidity.day_covered_hours}h`} | ` +
      `${cell(humidity.lt_80)} | ${cell(humidity.lt_70)} |\n`;
  }
  return md;
}

function profileTable(windowEvidence, metric, tempUnit, options = {}) {
  const probes = windowEvidence.series.map((series) => [
    probeName(series),
    series.metrics[metric]
  ]);
  let md =
    `| Hour | ${probes.map((probe) => probe[0]).join(" | ")} |\n` +
    `|---|${probes.map(() => "---").join("|")}|\n`;
  for (let hour = 0; hour < 24; hour++) {
    const cells = probes.map(([, evidence]) => {
      const profile = evidence.local_hourly_profile;
      const bin = profile.available ? profile.bins[hour] : null;
      if (!bin || bin.mean == null) return "—";
      if (options?.structured) return metricValue(bin.mean, metric, tempUnit, options);
      if (metric === "temp_c" && tempUnit === "f") {
        return fmtNumber((Number(bin.mean) * 9 / 5) + 32, 0, options);
      }
      return fmtNumber(bin.mean, 1, options);
    });
    md += `| ${String(hour).padStart(2, "0")}:00 | ${cells.join(" | ")} |\n`;
  }
  return md;
}

module.exports = {
  fmtNumber,
  fmtDuration,
  coverageTable,
  dayNightTable,
  bandTable,
  warmOpportunityTable,
  dailyHumidityConsistencyTable,
  dailyAirTemperatureConsistencyTable,
  crossProbeSpreadTable,
  humidityTable,
  profileTable
};
