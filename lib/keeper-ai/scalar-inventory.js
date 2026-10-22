'use strict';

const { ERROR_CODES, INVENTORY_VERSION } = require('./constants');
const { attachRejection } = require('./rejection');

const TOKEN_PATTERN = /\{\{q:([a-zA-Z0-9_.-]+):(\d+)\}\}/g;
const REFERENCE_UNITS = new Set(['', 'c', 'f', 'mg', 'kg', 'g', 'mm', 'h', 'ms', 'min', '%', 'percentage_points']);
const HOURLY_CLAUSE_ATTEMPT = /\bThe recorded\s+(mean|median|min|max|minimum|maximum|iqr|q25|q75)\s+at\s+((?:[01]\d|2[0-3]):[0-5]\d)\s+is\b/i;
const HOURLY_CLOSED_TOKEN_LINE = /^\s*The recorded\s+(mean|median|min|max|minimum|maximum|iqr|q25|q75)\s+at\s+((?:[01]\d|2[0-3]):[0-5]\d)\s+is\s+\{\{q:([a-zA-Z0-9_.-]+):(\d+)\}\}\.?\s*$/i;

const ISO = /\b\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2}))?\b/g;
const CLOCK = /\b(?:[01]\d|2[0-3]):[0-5]\d\b/g;
const PRIVATE = /(?:note|comment|text|care_sheet|instructions|description|observations|summary|metadata|labels|identity|(?:^|_)(?:id|channel|epoch)(?:$|_))/i;
const TEMPORAL = /^(?:date|dates|measured_date|timestamp|captured_at|instant_iso|start_at|end_at|start_date|end_date|from_date|to_date|first_at|last_at|effective_start_date)$/;
const TIME_NUMBER = /^(?:ts_ms|start_ms|end_ms|created_at|last_active_at|expires_at)$/;
const CLOCK_FIELD = /^(?:start_time|end_time|time|on_time|off_time)$/;
const HOURLY_STATS = ['mean', 'median', 'min', 'max', 'iqr', 'q25', 'q75'];

const UNIT = /^\s*(percentage[ -_]points?|percentage-points?|degrees?\s+(?:Celsius|Fahrenheit)|°?\s*[CF]|%\s*RH|%|percent|Celsius|Fahrenheit|millimeters?|mm|milligrams?|mg|kilograms?|kg|grams?|g|milliseconds?|ms|hours?|h|-?\s*(?:minutes?|mins?))(?=\s|$|[,;.!?:)\]}'"”’*_`~>\u2013\u2014\u2212]|-)/i;
const UNSUPPORTED_UNIT = /^\s*(?:[-\u2010\u2011\u2012\u2013\u2014\u2015]\s*)?(?:microseconds?|nanoseconds?|seconds?|secs?|s|weeks?|wks?|centimeters?|centimetres?|cm|kilometers?|kilometres?|km|meters?|metres?|m|feet|foot|ft|inches?|liters?|litres?|l|milliliters?|millilitres?|ml|gallons?|gal|pounds?|lbs?|ounces?|oz|ppm|ppb|mph|kph|fps|µs|us|ns|degrees?|radians?)(?![A-Za-z])/i;

const normalized = key => key.replace(/([a-z\d])([A-Z])/g, '$1_$2').toLowerCase();
const untrusted = value => value.untrusted === true || typeof value.type === 'string' && value.type.startsWith('untrusted_');

function unitName(unit) {
  return String(unit || '').replace(/[\s°]/g, '').toLowerCase().replace(/%rh/, '%');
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

function renderLiteral(val, unit, fieldName = '') {
  if (unit === 'c') return `${val}C`;
  if (unit === 'f') return `${val}F`;
  if (unit === 'mg') return `${val}mg`;
  if (unit === 'kg') return `${val}kg`;
  if (unit === 'g') return `${val}g`;
  if (unit === 'mm') return `${val}mm`;
  if (unit === 'h') return `${val}h`;
  if (unit === 'ms') return `${val}ms`;
  if (unit === 'min') return `${val} min`;
  if (unit === '%') {
    if (/(?:humidity|rh)/i.test(fieldName)) return `${val}% RH`;
    return `${val}%`;
  }
  if (unit === 'percentage_points') return `${val} percentage points`;
  return `${val}`;
}

function failure(text, stage = 'quantity', reason = 'UNSUPPORTED_QUANTITY') {
  const error = Object.assign(new Error(`Safety policy violation: ${text}.`), { code: 'SAFETY_POLICY_VIOLATION' });
  attachRejection(error, stage, reason);
  return error;
}

function schemaError(message) {
  const error = new Error(message);
  error.code = ERROR_CODES.INVALID_RESPONSE;
  attachRejection(error, 'schema', 'INVALID_SCHEMA');
  return error;
}

function citationError(message, evidenceId) {
  const error = new Error(message);
  error.code = ERROR_CODES.INVALID_EVIDENCE_CITATION;
  if (evidenceId !== undefined) {
    error.evidence_id = evidenceId;
  }
  attachRejection(error, 'citation', 'UNKNOWN_CITATION');
  return error;
}

function extractScalarInventory(evidenceId, value) {
  const inventory = [];
  const identities = new Set();
  const ancestors = new WeakSet();
  let seq = 0;

  function addIdentity(val) {
    if (typeof val !== 'string') return;
    const name = val.trim();
    if (name && name.length <= 128) identities.add(name);
  }

  // One generic walk handles every closed producer field. Hourly bins additionally annotate the
  // seven closed profile statistics once per valid bin (kind 'hourly'); all of their other
  // fields -- window dates/counts/durations and non-statistic bin fields -- keep the same closed
  // rules as every other object, so no producer fact loses numeric/date/clock authority.
  const binPlans = new Map();

  function planHourlyBins(node, currentPath) {
    if (!node || typeof node !== 'object' ||
        node.type !== 'local_hourly_profile' ||
        (node.metric !== 'temp_c' && node.metric !== 'humidity_pct') ||
        !node.profile || typeof node.profile !== 'object' || untrusted(node.profile) ||
        !Array.isArray(node.profile.bins)) return;
    const metricUnit = node.metric === 'temp_c' ? 'c' : '%';
    const binBase = currentPath ? `${currentPath}.profile.bins` : 'profile.bins';
    for (const [binIdx, bin] of node.profile.bins.entries()) {
      if (!bin || typeof bin !== 'object' || untrusted(bin)) continue;
      if (typeof bin.label !== 'string' || !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(bin.label.trim())) continue;
      if (binPlans.has(bin)) continue;
      const clock = bin.label.trim();
      const annotated = new Map();
      const skip = new Set();
      for (const stat of HOURLY_STATS) {
        const statVal = bin[stat];
        if (typeof statVal !== 'number' || !Number.isFinite(statVal)) continue;
        seq++;
        const literal = `${statVal}${metricUnit === 'c' ? 'C' : '% RH'}`;
        inventory.push({
          token: `{{q:${evidenceId}:${seq}}}`,
          evidenceId,
          seq,
          path: `${binBase}[${binIdx}].${stat}`,
          kind: 'hourly',
          value: statVal,
          unit: metricUnit,
          clock,
          stat,
          literal
        });
        annotated.set(stat, `${literal}@${seq}`);
        skip.add(stat);
      }
      if (annotated.size > 0) binPlans.set(bin, { annotated, skip });
    }
  }

  function annotateTypedString(val, kind, pattern, currentPath) {
    let matched = false;
    const out = val.replace(new RegExp(pattern.source, 'g'), match => {
      matched = true;
      seq++;
      inventory.push({
        token: `{{q:${evidenceId}:${seq}}}`,
        evidenceId,
        seq,
        path: currentPath,
        kind,
        value: match,
        unit: null,
        literal: match
      });
      return `${match}@${seq}`;
    });
    return matched ? out : val;
  }

  function annotate(val, key, inherited, currentPath) {
    if (typeof val === 'number') {
      if (Number.isFinite(val) && inherited !== null) {
        seq++;
        const canonUnit = inherited ? canonicalUnit(inherited) : '';
        const literal = renderLiteral(val, canonUnit, key);
        inventory.push({
          token: `{{q:${evidenceId}:${seq}}}`,
          evidenceId,
          seq,
          path: currentPath,
          kind: 'number',
          value: val,
          unit: canonUnit,
          literal
        });
        return `${literal}@${seq}`;
      }
      return val;
    }
    if (typeof val === 'string') {
      if (TEMPORAL.test(key)) return annotateTypedString(val, 'date', ISO, currentPath);
      if (CLOCK_FIELD.test(key)) return annotateTypedString(val, 'clock', CLOCK, currentPath);
      if (inherited !== null && /^[+-]?(?:\d+(?:\.\d+)?|\.\d+)$/.test(val.trim())) {
        seq++;
        const num = Number(val.trim());
        const canonUnit = inherited ? canonicalUnit(inherited) : '';
        const literal = renderLiteral(num, canonUnit, key);
        inventory.push({
          token: `{{q:${evidenceId}:${seq}}}`,
          evidenceId,
          seq,
          path: currentPath,
          kind: 'number',
          value: num,
          unit: canonUnit,
          literal
        });
        return `${literal}@${seq}`;
      }
      return val;
    }
    if (!val || typeof val !== 'object' || ancestors.has(val)) return val;
    if (untrusted(val)) return val;

    addIdentity(val.name);
    addIdentity(val.recorded_label);
    addIdentity(val.series_id);

    ancestors.add(val);
    try {
      if (Array.isArray(val)) {
        // Primitive numeric arrays never confer measurement authority (same closed trust as the
        // pre-change walk); only object items, or typed temporal string items, are visited.
        return val.map((item, idx) => {
          const itemPath = `${currentPath}[${idx}]`;
          if (item && typeof item === 'object') return annotate(item, key, inherited, itemPath);
          if (typeof item === 'string' && TEMPORAL.test(key)) return annotate(item, key, inherited, itemPath);
          return item;
        });
      }

      planHourlyBins(val, currentPath);

      const plan = binPlans.get(val);
      const copy = {};
      if (plan) for (const [name, annotated] of plan.annotated) copy[name] = annotated;
      const contextUnit = val.metric === 'temp_c' ? 'c' : val.metric === 'humidity_pct' ? '%' : canonicalUnit(val.unit || inherited);
      for (const [name, item] of Object.entries(val)) {
        if (plan && plan.skip.has(name)) continue;
        const field = normalized(name);
        if (PRIVATE.test(field) || TIME_NUMBER.test(field)) {
          copy[name] = item;
          continue;
        }
        const childPath = currentPath ? `${currentPath}.${name}` : name;
        const unit = /(?:temp_c|min_c|max_c|median_max_spread_c|min_max_spread_c|max_max_spread_c)$/.test(field) ? 'c'
          : /(?:humidity_pct|min_pct|max_pct|coverage_pct|median_min_rh|min_min_rh|max_min_rh|min_rh)$/.test(field) ? '%'
          : /(?:weight_g|^grams)$/.test(field) ? 'g'
          : /(?:length_mm|^millimetres)$/.test(field) ? 'mm'
          : /(?:duration_hours|photoperiod_hours|night_hours|leading_gap_hours|trailing_gap_hours|total_hours|max_hours)$/.test(field) ? 'h'
          : /(?:cadence_ms|duration_ms|supported_ms|known_duration_ms|covered_duration_ms|leading_gap_ms|trailing_gap_ms|total_ms|max_ms|median_duration_lt_80_ms|min_duration_lt_80_ms|max_duration_lt_80_ms)$/.test(field) ? 'ms'
          : /(?:cadence_minutes)$/.test(field) ? 'min'
          : /^(?:sample_count|count|n|interval_count|comparable_complete_dates|expected_dates|expected_complete_dates|covered_complete_dates|dates_with_any_lt_80|supported_window_count|range_days)$/.test(field) || (field === 'effective_days' && (/(?:^|\.)window$/i.test(currentPath) || /(?:^|_|\.)window$/i.test(val.type || ''))) ? ''
          : field === 'delta' ? canonicalUnit(val.delta_unit || contextUnit)
          : /(?:day_mean_minus_night_mean|day_median_minus_night_median)$/.test(field) ? (contextUnit === '%' ? 'percentage_points' : contextUnit)
          : /^(?:value|min|max|mean|median|q25|q75|iqr)$/.test(field) ? (contextUnit || '')
          : null;
        const childUnit = typeof item === 'object' && item !== null && /^(?:sample_stats|first|latest|from|to|profile|day|night|diurnal_delta|photoperiod|hours|bins|lights_on|lights_off)$/.test(field) ? contextUnit : unit;
        copy[name] = annotate(item, field, childUnit, childPath);
      }
      return copy;
    } finally {
      ancestors.delete(val);
    }
  }

  const annotatedValue = annotate(value, '', null, '');
  return { inventory, identities, annotatedValue };
}

function buildPoolFromInventory(inventoryList, identitiesList) {
  const pool = {
    numbers: new Set(),
    units: new Map(),
    dates: new Set(),
    clocks: new Set(),
    hourlyTuples: [],
    names: new Set()
  };

  function add(number, unit) {
    pool.numbers.add(number);
    if (unit) {
      const key = canonicalUnit(unit);
      if (!pool.units.has(key)) pool.units.set(key, new Set());
      pool.units.get(key).add(number);
    }
  }

  for (const name of identitiesList) {
    if (typeof name === 'string' && name.trim()) pool.names.add(name.trim());
  }

  for (const item of inventoryList) {
    if (item.kind === 'number') {
      add(item.value, item.unit);
    } else if (item.kind === 'date') {
      pool.dates.add(item.value);
      if (typeof item.value === 'string' && item.value.length > 10) {
        pool.dates.add(item.value.slice(0, 10));
      }
    } else if (item.kind === 'clock') {
      pool.clocks.add(item.value);
    } else if (item.kind === 'hourly') {
      // Hourly bin measurements are typed schedule tuples. They still admit their exact
      // literal value/unit so a post-render literal clause keeps validating against the
      // same recorded bin without a second walk of the bin objects.
      add(item.value, item.unit);
      pool.hourlyTuples.push({
        clock: item.clock,
        unit: item.unit,
        stat: item.stat,
        val: item.value
      });
    }
  }

  return pool;
}

function assertNoMalformedMarkers(text) {
  if (typeof text !== 'string' || !text) return;
  TOKEN_PATTERN.lastIndex = 0;
  const validRefs = Array.from(text.matchAll(TOKEN_PATTERN));
  let stripped = text;
  for (let i = validRefs.length - 1; i >= 0; i--) {
    const m = validRefs[i];
    stripped = stripped.slice(0, m.index) + ' '.repeat(m[0].length) + stripped.slice(m.index + m[0].length);
  }
  if (/[{}]|\bq:[a-zA-Z0-9_.-]+:\d+/i.test(stripped)) {
    throw schemaError('Malformed reference token or bracket marker.');
  }
}

function checkReferenceBoundaries(text, matches, tokensByMatch) {
  const startsAt = new Set(matches.map(match => match.index));
  for (let i = 0; i < matches.length; i++) {
    const fullToken = matches[i][0];
    const index = matches[i].index;
    const afterIdx = index + fullToken.length;

    if (index > 0) {
      const prevChar = text[index - 1];
      // A natural hyphen range is the ONLY place a hyphen may touch a reference: it must sit
      // directly between two valid references with nothing else, and both sides must agree on
      // kind and unit so the range cannot invent a conversion.
      if (prevChar === '-') {
        const prevMatch = matches[i - 1];
        const directlyAfter = prevMatch && prevMatch.index + prevMatch[0].length === index - 1;
        if (!directlyAfter) throw failure(`asserts invented numeric stat (${prevChar})`);
        const left = tokensByMatch.get(prevMatch[0]);
        const right = tokensByMatch.get(fullToken);
        if (!left || !right || left.kind !== right.kind || left.unit !== right.unit) {
          throw failure('asserts invented numeric stat (-)');
        }
      } else if (/[a-zA-Z0-9.\-+\u2212]/.test(prevChar)) {
        throw failure(`asserts invented numeric stat (${prevChar})`);
      }
    }

    if (afterIdx < text.length) {
      const nextChar = text[afterIdx];
      if (/[a-zA-Z0-9%°]/.test(nextChar)) {
        throw failure(`asserts invented numeric stat (${nextChar})`);
      }
      if (nextChar === '.' && afterIdx + 1 < text.length && /\d/.test(text[afterIdx + 1])) {
        throw failure('asserts invented numeric stat (.5)');
      }
      if (nextChar === '-') {
        // Hyphen must open a two-reference range; a lone sign, operator or '-F'/'-%' does not.
        if (!startsAt.has(afterIdx + 1)) throw failure(`asserts invented numeric stat (${nextChar})`);
      }
      if (text.slice(afterIdx).startsWith('{{')) {
        throw failure('asserts invented numeric stat');
      }
    }

    const tail = text.slice(afterIdx);
    const unitMatch = tail.match(UNIT);
    if (unitMatch) {
      throw failure(`asserts invented numeric stat (${unitMatch[1].trim()})`);
    }
    const unsuppMatch = tail.match(UNSUPPORTED_UNIT);
    if (unsuppMatch) {
      throw failure(`asserts invented numeric stat (${unsuppMatch[0].trim()})`);
    }
  }
}

function validateHourlyReferenceClause(line, lineMatches, tokensByMatch) {
  // The reference-hourly form is enforced only where the line actually carries references.
  // Lines without references stay literal and are checked by the post-render tuple guard.
  if (lineMatches.length === 0) return;
  const lineItems = lineMatches.map(match => tokensByMatch.get(match[0])).filter(Boolean);

  if (!HOURLY_CLAUSE_ATTEMPT.test(line)) {
    if (lineItems.some(item => item.kind === 'hourly')) {
      throw failure('asserts unsupported schedule time');
    }
    return;
  }

  const tokenMatch = line.match(HOURLY_CLOSED_TOKEN_LINE);
  if (!tokenMatch) {
    throw failure('asserts unsupported schedule time');
  }

  const statRaw = tokenMatch[1].toLowerCase();
  const stat = statRaw === 'minimum' ? 'min' : statRaw === 'maximum' ? 'max' : statRaw;
  const clock = tokenMatch[2];
  const evId = tokenMatch[3];
  const seq = Number(tokenMatch[4]);
  const token = `{{q:${evId}:${seq}}}`;

  const item = tokensByMatch.get(token);
  if (!item || item.kind !== 'hourly' || item.clock !== clock) {
    throw failure('asserts unsupported schedule time');
  }
  if (item.stat !== stat) {
    throw failure(`asserts invented numeric stat (${token})`);
  }
}

function renderTokensInText(text, allowedIds, evidenceMap, validEvidenceIdsSet, contextInfo = {}) {
  if (typeof text !== 'string' || !text) return text;
  assertNoMalformedMarkers(text);

  TOKEN_PATTERN.lastIndex = 0;
  const matches = Array.from(text.matchAll(TOKEN_PATTERN));
  if (matches.length === 0) return text;

  if (!evidenceMap) {
    throw citationError('Evidence map required to resolve reference tokens.');
  }

  const replacements = new Map();
  const tokensByMatch = new Map();
  const derivedCitationIds = new Set();
  const mayDeriveFindingCitations = contextInfo.isFinding === true
    && contextInfo.allowFindingCitationDerivation === true
    && allowedIds instanceof Set
    && contextInfo.derivedCitationIds instanceof Set;

  for (const match of matches) {
    const fullToken = match[0];
    const evId = match[1];

    if (!validEvidenceIdsSet || !validEvidenceIdsSet.has(evId)) {
      throw citationError(`Evidence ID "${evId}" in token "${fullToken}" is not in pinned evidence set.`, evId);
    }

    if (!allowedIds || !allowedIds.has(evId)) {
      if (mayDeriveFindingCitations) {
        derivedCitationIds.add(evId);
      } else {
        const msg = contextInfo.isFinding
          ? `Finding at index ${contextInfo.findingIndex} uses token "${fullToken}" from evidence ID "${evId}" not cited in its own evidence_ids.`
          : `Prose uses token "${fullToken}" from evidence ID "${evId}" not cited in findings or approved_source_views.`;
        throw citationError(msg, evId);
      }
    }

    const fact = evidenceMap.get(evId);
    let inventory = fact?.inventory;
    if (!inventory && fact?.value !== undefined) {
      inventory = extractScalarInventory(evId, fact.value).inventory;
    }

    const item = inventory?.find(entry => entry.token === fullToken);
    if (!item) {
      throw failure(`asserts unknown or omitted evidence reference (${fullToken})`);
    }
    if (item.unit != null && !REFERENCE_UNITS.has(item.unit)) {
      throw failure('uses an unsupported recorded unit');
    }

    replacements.set(fullToken, item.literal);
    tokensByMatch.set(fullToken, item);
  }

  checkReferenceBoundaries(text, matches, tokensByMatch);

  // Validate only the lines that actually contain references. Per line, so an hourly clause in
  // one field/line never forces another line's literal (or unrelated reference) into that form.
  let offset = 0;
  for (const line of text.split('\n')) {
    const start = offset;
    const end = offset + line.length;
    validateHourlyReferenceClause(line, matches.filter(match => match.index >= start && match.index < end), tokensByMatch);
    offset = end + 1;
  }

  for (const evId of derivedCitationIds) contextInfo.derivedCitationIds.add(evId);

  return text.replace(TOKEN_PATTERN, token => replacements.get(token));
}

function validateAndRenderTokens(responseJson, validEvidenceIdsSet, evidenceMap) {
  const renderedFindings = responseJson.evidence_backed_findings.map((f, i) => {
    const findingAllowedIds = new Set(f.evidence_ids);
    const derivedCitationIds = new Set();
    const contextInfo = {
      isFinding: true,
      findingIndex: i,
      allowFindingCitationDerivation: true,
      derivedCitationIds
    };
    const title = renderTokensInText(f.title, findingAllowedIds, evidenceMap, validEvidenceIdsSet, contextInfo);
    const detail = renderTokensInText(f.detail, findingAllowedIds, evidenceMap, validEvidenceIdsSet, contextInfo);
    const evidenceIds = [...f.evidence_ids];
    for (const evId of derivedCitationIds) {
      evidenceIds.push(evId);
    }
    return {
      title,
      detail,
      evidence_ids: evidenceIds,
      review_order: f.review_order,
      confidence: f.confidence
    };
  });

  const unionAllowedIds = new Set([
    ...responseJson.approved_source_views,
    ...renderedFindings.flatMap(f => f.evidence_ids)
  ]);

  const renderedAnswer = renderTokensInText(
    responseJson.answer,
    unionAllowedIds,
    evidenceMap,
    validEvidenceIdsSet,
    { isFinding: false }
  );

  const renderedMissing = responseJson.missing_limited_evidence.map(t =>
    renderTokensInText(t, unionAllowedIds, evidenceMap, validEvidenceIdsSet, { isFinding: false })
  );

  const renderedChecks = responseJson.manual_questions_checks.map(t =>
    renderTokensInText(t, unionAllowedIds, evidenceMap, validEvidenceIdsSet, { isFinding: false })
  );

  return {
    answer: renderedAnswer,
    evidence_backed_findings: renderedFindings,
    missing_limited_evidence: renderedMissing,
    manual_questions_checks: renderedChecks,
    approved_source_views: [...responseJson.approved_source_views]
  };
}

module.exports = {
  INVENTORY_VERSION,
  TOKEN_PATTERN,
  HOURLY_CLOSED_TOKEN_LINE,
  UNIT,
  UNSUPPORTED_UNIT,
  renderLiteral,
  extractScalarInventory,
  buildPoolFromInventory,
  assertNoMalformedMarkers,
  renderTokensInText,
  validateAndRenderTokens
};
