'use strict';

const { attachRejection } = require('./rejection');

const ISO = /\b\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2}))?\b/g;
const NUMBER = /(?<![\w.])([+\-\u2212]?(?:\d+(?:\.\d+)?|\.\d+)(?:e[+-]?\d+)?)/gi;
const PRIVATE = /(?:note|comment|text|care_sheet|instructions|description|observations|summary|metadata|labels|identity|(?:^|_)(?:id|channel|epoch)(?:$|_))/i;
const TEMPORAL = /^(?:date|dates|measured_date|timestamp|captured_at|instant_iso|start_at|end_at|start_date|end_date|from_date|to_date|first_at|last_at|effective_start_date)$/;
const TIME_NUMBER = /^(?:ts_ms|start_ms|end_ms|created_at|last_active_at|expires_at)$/;
const CLOCK = /\b(?:[01]\d|2[0-3]):[0-5]\d\b/g;
const CLOCK_FIELD = /^(?:start_time|end_time|time|on_time|off_time)$/;
const normalized = key => key.replace(/([a-z\d])([A-Z])/g, '$1_$2').toLowerCase();
const untrusted = value => value.untrusted === true || typeof value.type === 'string' && value.type.startsWith('untrusted_');
const unitName = unit => String(unit || '').replace(/[\s°]/g, '').toLowerCase().replace(/%rh/, '%');
const UNIT = /^\s*(percentage[ -_]points?|percentage-points?|degrees?\s+(?:Celsius|Fahrenheit)|°?\s*[CF]|%\s*RH|%|percent|Celsius|Fahrenheit|millimeters?|mm|milligrams?|mg|kilograms?|kg|grams?|g|milliseconds?|ms|hours?|h|-?\s*(?:minutes?|mins?))(?=\s|$|[,;.!?:)\]}'"”’*_`~>\u2013\u2014\u2212]|-)/i;
// Explicit unit words that this bounded guard cannot verify against recorded typed evidence.
// A number followed by one of these is rejected instead of silently treated as unitless.
const UNSUPPORTED_UNIT = /^\s*(?:[-\u2010\u2011\u2012\u2013\u2014\u2015]\s*)?(?:microseconds?|nanoseconds?|seconds?|secs?|s|weeks?|wks?|centimeters?|centimetres?|cm|kilometers?|kilometres?|km|meters?|metres?|m|feet|foot|ft|inches?|liters?|litres?|l|milliliters?|millilitres?|ml|gallons?|gal|pounds?|lbs?|ounces?|oz|ppm|ppb|mph|kph|fps|µs|us|ns|degrees?|radians?)(?![A-Za-z])/i;
// A statistic word followed by closed measurement nouns is a heading, not a numeric claim.
const LIST_HEADING = /^(?:min|max|minimum|maximum|mean|median|average)\.?\s+(?:(?:air|recorded|reported|daytime|nighttime|overnight|night|day|daily|canopy|ambient|selected|probe|surface)\s+){0,4}(?:temperature|humidity)\b/i;
const HOURLY_STATS = ['mean', 'median', 'min', 'max', 'iqr', 'q25', 'q75'];
const HOURLY_CLAUSE_ATTEMPT = /\bThe recorded\s+(mean|median|min|max|minimum|maximum|iqr|q25|q75)\s+at\s+((?:[01]\d|2[0-3]):[0-5]\d)\s+is\b/i;
const HOURLY_CLOSED_LINE = /^\s*The recorded\s+(mean|median|min|max|minimum|maximum|iqr|q25|q75)\s+at\s+((?:[01]\d|2[0-3]):[0-5]\d)\s+is\s+([+-]?(?:\d+(?:\.\d+)?|\.\d+)(?:e[+-]?\d+)?)\s*(.*?)\.?\s*$/i;
const HOURLY_UNIT_RE = /^(?:°?\s*C|degrees?\s+Celsius|Celsius|%\s*RH|%|percent)$/i;
const IDENTITY_PHRASE = /\bThe sensor named\s+"([^"\n]{1,128})"/gi;
function stripListMarkers(text) {
  if (typeof text !== 'string') return '';
  return text.replace(/(^|\n)\s*\d+[.)]\s+/g, (match, prefix, offset) => {
    const remainder = text.slice(offset + match.length);
    if (LIST_HEADING.test(remainder)) return prefix;
    // A marker directly followed by an explicit unit (for example "99. min ...") remains a
    // numeric claim; syntactic headings above are the only markers removed unconditionally.
    if (UNIT.test(remainder)) return match;
    return prefix;
  });
}
function removeIdentityPhrases(text, names) {
  if (!names || names.size === 0) return text;
  return text.replace(IDENTITY_PHRASE, (match, name) => names.has(name) ? ' ' : match);
}
// Remove leading markdown emphasis only at a token boundary and only before a numeric token.
// This keeps identifier-like prose ("lt_80") intact while letting "_27.17C_" be read as a reading.
function stripNumericMarkup(text) {
  return text.replace(/(^|[^\w])[*_]+(?=[+\-\u2212]?\d)/g, '$1');
}
function canonicalUnit(unit) {
  const raw = String(unit || '').trim().toLowerCase().replace(/^[-\s]+/, '').replace(/°/g, '');
  if (/^percentage[ -_]?points?$/.test(raw)) return 'percentage_points';
  const text = unitName(raw);
  if (/^(?:percent|%|%rh)$/.test(text)) return '%';
  if (/(?:celsius)$/.test(text)) return 'c';
  if (/(?:fahrenheit)$/.test(text)) return 'f';
  return ({
    millimeter: 'mm', millimeters: 'mm',
    milligram: 'mg', milligrams: 'mg',
    kilogram: 'kg', kilograms: 'kg',
    gram: 'g', grams: 'g',
    millisecond: 'ms', milliseconds: 'ms',
    hour: 'h', hours: 'h',
    minute: 'min', minutes: 'min', min: 'min', mins: 'min'
  })[text] || text;
}
function failure(text) {
  const error = Object.assign(new Error(`Safety policy violation: ${text}.`), { code: 'SAFETY_POLICY_VIOLATION' });
  attachRejection(error, 'quantity', 'UNSUPPORTED_QUANTITY');
  return error;
}
function extractSignedNumbers(text) {
  if (typeof text !== 'string') return [];
  return Array.from(text.matchAll(NUMBER), match => {
    const raw = match[1].replace(/\u2212/g, '-');
    const tail = text.slice(match.index + match[0].length);
    const unitMatch = tail.match(UNIT);
    return { raw, val: Number(raw), unit: canonicalUnit(unitMatch?.[1]), unsupported: !unitMatch && UNSUPPORTED_UNIT.test(tail) };
  }).filter(item => Number.isFinite(item.val));
}
function sourcePool(values) {
  const pool = { numbers: new Set(), units: new Map(), dates: new Set(), clocks: new Set(), hourlyTuples: [], names: new Set() };
  const ancestors = new WeakSet();
  function add(number, unit) {
    pool.numbers.add(number);
    if (unit) {
      const key = canonicalUnit(unit);
      if (!pool.units.has(key)) pool.units.set(key, new Set());
      pool.units.get(key).add(number);
    }
  }
  function addIdentity(value) {
    if (typeof value !== 'string') return;
    const name = value.trim();
    if (name && name.length <= 128 && !pool.names.has(name)) pool.names.add(name);
  }
  function visit(value, key, inherited, top) {
    if (typeof value === 'number') { if (Number.isFinite(value) && inherited !== null) add(value, inherited); return; }
    if (typeof value === 'string') {
      if (TEMPORAL.test(key)) {
        const tokens = value.match(ISO) || [];
        for (const token of tokens) { pool.dates.add(token); pool.dates.add(token.slice(0, 10)); }
      } else if (CLOCK_FIELD.test(key)) {
        for (const token of value.match(CLOCK) || []) pool.clocks.add(token);
      } else if (inherited !== null && /^[+-]?(?:\d+(?:\.\d+)?|\.\d+)$/.test(value.trim())) {
        add(Number(value), inherited);
      }
      return;
    }
    if (!value || typeof value !== 'object' || ancestors.has(value)) return;
    if (untrusted(value)) return;
    // Only closed producer identity fields may name a sensor; freeform labels never do.
    addIdentity(value.name);
    addIdentity(value.recorded_label);
    addIdentity(value.series_id);
    if (value.type === 'local_hourly_profile' &&
        (value.metric === 'temp_c' || value.metric === 'humidity_pct') &&
        value.profile && typeof value.profile === 'object' && !untrusted(value.profile) &&
        Array.isArray(value.profile.bins)) {
      const metricUnit = value.metric === 'temp_c' ? 'c' : '%';
      for (const bin of value.profile.bins) {
        if (!bin || typeof bin !== 'object' || untrusted(bin)) continue;
        if (typeof bin.label !== 'string' || !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(bin.label.trim())) continue;
        const clock = bin.label.trim();
        for (const stat of HOURLY_STATS) {
          const statVal = bin[stat];
          if (typeof statVal === 'number' && Number.isFinite(statVal)) {
            pool.hourlyTuples.push({ clock, unit: metricUnit, stat, val: statVal });
          }
        }
      }
    }
    ancestors.add(value);
    try {
      if (Array.isArray(value)) {
        for (const item of value) if (typeof item === 'object' || TEMPORAL.test(key)) visit(item, key, inherited, false);
        return;
      }
      const contextUnit = value.metric === 'temp_c' ? 'c' : value.metric === 'humidity_pct' ? '%' : canonicalUnit(value.unit || inherited);
      for (const [name, item] of Object.entries(value)) {
        const field = normalized(name);
        if (PRIVATE.test(field) || TIME_NUMBER.test(field)) continue;
        const unit = /(?:temp_c|min_c|max_c|median_max_spread_c|min_max_spread_c|max_max_spread_c)$/.test(field) ? 'c'
          : /(?:humidity_pct|min_pct|max_pct|coverage_pct|median_min_rh|min_min_rh|max_min_rh|min_rh)$/.test(field) ? '%'
          : /(?:weight_g|^grams)$/.test(field) ? 'g'
          : /(?:length_mm|^millimetres)$/.test(field) ? 'mm'
          : /(?:duration_hours|photoperiod_hours|night_hours|leading_gap_hours|trailing_gap_hours|total_hours|max_hours)$/.test(field) ? 'h'
          : /(?:cadence_ms|duration_ms|supported_ms|known_duration_ms|covered_duration_ms|leading_gap_ms|trailing_gap_ms|total_ms|max_ms|median_duration_lt_80_ms|min_duration_lt_80_ms|max_duration_lt_80_ms)$/.test(field) ? 'ms'
          : /(?:cadence_minutes)$/.test(field) ? 'min'
          : /^(?:sample_count|count|n|interval_count|comparable_complete_dates|expected_dates|expected_complete_dates|covered_complete_dates|dates_with_any_lt_80|supported_window_count|range_days)$/.test(field) ? ''
          : field === 'delta' ? canonicalUnit(value.delta_unit || contextUnit)
          : /(?:day_mean_minus_night_mean|day_median_minus_night_median)$/.test(field) ? (contextUnit === '%' ? 'percentage_points' : contextUnit)
          : /^(?:value|min|max|mean|median|q25|q75|iqr)$/.test(field) ? (contextUnit || '')
          : null;
        const childUnit = typeof item === 'object' && item !== null && /^(?:sample_stats|first|latest|from|to|profile|day|night|diurnal_delta|photoperiod|hours|bins|lights_on|lights_off)$/.test(field) ? contextUnit : unit;
        visit(item, field, childUnit, false);
      }
    } finally { ancestors.delete(value); }
  }
  for (const value of values) visit(value, '', null, true);
  return pool;
}
function citedPool(ids, map) {
  return sourcePool(ids.map(id => map.get(id)?.value).filter(value => value !== undefined));
}
function verifyText(text, pool) {
  const lines = stripNumericMarkup(removeIdentityPhrases(text, pool.names)).split('\n');
  const validationLines = [];
  for (const line of lines) {
    if (HOURLY_CLAUSE_ATTEMPT.test(line)) {
      const match = line.match(HOURLY_CLOSED_LINE);
      if (!match) {
        throw failure('asserts unsupported schedule time');
      }
      const statRaw = match[1].toLowerCase();
      const stat = statRaw === 'minimum' ? 'min' : statRaw === 'maximum' ? 'max' : statRaw;
      const clock = match[2];
      const valRaw = match[3];
      const unitRaw = match[4].trim();

      if (!HOURLY_UNIT_RE.test(unitRaw)) {
        throw failure('asserts unsupported schedule time');
      }
      const unit = canonicalUnit(unitRaw);
      const val = Number(valRaw);
      const clockInProfile = pool.hourlyTuples.some(t => t.clock === clock);
      if (!clockInProfile) {
        throw failure('asserts unsupported schedule time');
      }
      const tupleMatches = pool.hourlyTuples.some(t =>
        t.clock === clock &&
        t.stat === stat &&
        t.unit === unit &&
        Math.abs(t.val - val) < 1e-6 &&
        (t.val === 0 && val === 0 || Math.sign(t.val) === Math.sign(val))
      );
      if (!tupleMatches) {
        throw failure(`asserts invented numeric stat (${valRaw})`);
      }
      const clockIdx = line.indexOf(clock);
      validationLines.push(line.slice(0, clockIdx) + ' '.repeat(clock.length) + line.slice(clockIdx + clock.length));
    } else {
      validationLines.push(line);
    }
  }
  const validationCopy = validationLines.join('\n');
  const withoutDates = validationCopy.replace(ISO, (token, offset) => {
    if (UNIT.test(validationCopy.slice(offset + token.length))) throw failure('uses a temporal token as a measurement');
    if (!pool.dates.has(token)) throw failure('asserts unsupported date or timestamp');
    return ' ';
  }).replace(CLOCK, token => {
    if (!pool.clocks.has(token)) throw failure('asserts unsupported schedule time');
    return ' ';
  });
  for (const claim of extractSignedNumbers(withoutDates)) {
    if (claim.unsupported) throw failure(`asserts invented numeric stat (${claim.raw})`);
    const possible = claim.unit ? pool.units.get(claim.unit) : pool.numbers;
    if (!possible || !Array.from(possible).some(number => Math.abs(number - claim.val) < 1e-6 &&
        (number === 0 && claim.val === 0 || Math.sign(number) === Math.sign(claim.val)))) {
      throw failure(`asserts invented numeric stat (${claim.raw})`);
    }
  }
}
function verifyNumericFacts(finding, evidenceMap) {
  if (!evidenceMap?.get) return;
  const pool = citedPool(finding.evidence_ids, evidenceMap);
  verifyText(stripListMarkers(finding.title), pool);
  verifyText(stripListMarkers(finding.detail), pool);
}
function verifyAnswerNumericClaims(answer, findings, evidenceMap) {
  if (!evidenceMap?.get) return;
  const ids = [...new Set(findings.flatMap(finding => finding.evidence_ids))];
  verifyText(stripListMarkers(answer), citedPool(ids, evidenceMap));
}
function verifyAllProse(response, evidenceMap) {
  if (!evidenceMap?.get) return;
  const ids = [...new Set([...response.approved_source_views, ...response.evidence_backed_findings.flatMap(finding => finding.evidence_ids)])];
  const pool = citedPool(ids, evidenceMap);
  verifyText(stripListMarkers(response.answer), pool);
  for (const text of response.missing_limited_evidence) verifyText(stripListMarkers(text), pool);
  for (const text of response.manual_questions_checks) verifyText(stripListMarkers(text), pool);
}
function extractTrustedNumbersFromValue(value, set) { for (const number of sourcePool([value]).numbers) set.add(number); }

module.exports = { extractSignedNumbers, extractNumbers: text => extractSignedNumbers(text).map(item => item.val),
  verifyNumericFacts, verifyAnswerNumericClaims, verifyAllProse, extractTrustedNumbersFromValue };
