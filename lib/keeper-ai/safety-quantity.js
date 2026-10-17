'use strict';

const { attachRejection } = require('./rejection');

const ISO = /\b\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2}))?\b/g;
const NUMBER = /(?<![\w.])([+-]?(?:\d+(?:\.\d+)?|\.\d+)(?:e[+-]?\d+)?)/gi;
const PRIVATE = /(?:note|comment|text|care_sheet|instructions|description|observations|summary|metadata|labels|identity|(?:^|_)(?:id|channel|epoch)(?:$|_))/i;
const TEMPORAL = /^(?:date|dates|measured_date|timestamp|captured_at|instant_iso|start_at|end_at|start_date|end_date|from_date|to_date)$/;
const TIME_NUMBER = /^(?:ts_ms|start_ms|end_ms|created_at|last_active_at|expires_at)$/;
const CLOCK = /\b(?:[01]\d|2[0-3]):[0-5]\d\b/g;
const CLOCK_FIELD = /^(?:start_time|end_time|time|on_time|off_time)$/;
const normalized = key => key.replace(/([a-z\d])([A-Z])/g, '$1_$2').toLowerCase();
const unitName = unit => String(unit || '').replace(/[\s°]/g, '').toLowerCase().replace(/%rh/, '%');
const UNIT = /^\s*(percentage[ -_]points?|percentage-points?|degrees?\s+(?:Celsius|Fahrenheit)|°?\s*[CF]|%\s*RH|%|percent|Celsius|Fahrenheit|millimeters?|mm|milligrams?|mg|kilograms?|kg|grams?|g|milliseconds?|ms|hours?|h)(?=\s|$|[,;.!?])/i;
function stripListMarkers(text) {
  if (typeof text !== 'string') return '';
  return text.replace(/(^|\n)\s*\d+\.\s+/g, (match, prefix, offset) => {
    const remainder = text.slice(offset + match.length);
    if (UNIT.test(remainder)) return match;
    return prefix;
  });
}
function canonicalUnit(unit) {
  const raw = String(unit || '').trim().toLowerCase().replace(/°/g, '');
  if (/^percentage[ -_]?points?$/.test(raw)) return 'percentage_points';
  const text = unitName(raw);
  if (/^(?:percent|%|%rh)$/.test(text)) return '%';
  if (/(?:celsius)$/.test(text)) return 'c';
  if (/(?:fahrenheit)$/.test(text)) return 'f';
  return ({ millimeter: 'mm', millimeters: 'mm', milligram: 'mg', milligrams: 'mg', kilogram: 'kg', kilograms: 'kg', gram: 'g', grams: 'g', millisecond: 'ms', milliseconds: 'ms', hour: 'h', hours: 'h' })[text] || text;
}
function failure(text) {
  const error = Object.assign(new Error(`Safety policy violation: ${text}.`), { code: 'SAFETY_POLICY_VIOLATION' });
  attachRejection(error, 'quantity', 'UNSUPPORTED_QUANTITY');
  return error;
}
function extractSignedNumbers(text) {
  if (typeof text !== 'string') return [];
  return Array.from(text.matchAll(NUMBER), match => ({ raw: match[1], val: Number(match[1]),
    unit: canonicalUnit(text.slice(match.index + match[0].length).match(UNIT)?.[1]) }))
    .filter(item => Number.isFinite(item.val));
}
function sourcePool(values) {
  const pool = { numbers: new Set(), units: new Map(), dates: new Set(), clocks: new Set() };
  const ancestors = new WeakSet();
  function add(number, unit) {
    pool.numbers.add(number);
    if (unit) {
      const key = canonicalUnit(unit);
      if (!pool.units.has(key)) pool.units.set(key, new Set());
      pool.units.get(key).add(number);
    }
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
    if (value.untrusted === true || typeof value.type === 'string' && value.type.startsWith('untrusted_')) return;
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
        const unit = /(?:temp_c|min_c|max_c)$/.test(field) ? 'c' : /(?:humidity_pct|min_pct|max_pct|coverage_pct)$/.test(field) ? '%'
          : /(?:weight_g|^grams)$/.test(field) ? 'g' : /(?:length_mm)$/.test(field) ? 'mm'
          : /(?:duration_hours|photoperiod_hours|night_hours)/.test(field) ? 'h'
          : /(?:cadence_ms|duration_ms|supported_ms|known_duration_ms|covered_duration_ms)/.test(field) ? 'ms'
          : /^(?:sample_count|count|n|interval_count|comparable_complete_dates|expected_complete_dates|supported_window_count)$/.test(field) ? ''
          : field === 'delta' ? canonicalUnit(value.delta_unit || contextUnit)
          : /^(?:value|min|max|mean|median|q25|q75)$/.test(field) ? (contextUnit || '')
          : null;
        const childUnit = typeof item === 'object' && item !== null && /^(?:sample_stats|first|latest|from|to|profile|photoperiod|night|hours)$/.test(field) ? contextUnit : unit;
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
  const withoutDates = text.replace(ISO, (token, offset) => {
    if (UNIT.test(text.slice(offset + token.length))) throw failure('uses a temporal token as a measurement');
    if (!pool.dates.has(token)) throw failure('asserts unsupported date or timestamp');
    return ' ';
  }).replace(CLOCK, token => {
    if (!pool.clocks.has(token)) throw failure('asserts unsupported schedule time');
    return ' ';
  });
  for (const claim of extractSignedNumbers(withoutDates)) {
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
