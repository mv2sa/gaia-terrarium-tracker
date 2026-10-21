'use strict';

const { attachRejection } = require('./rejection');
const {
  extractScalarInventory,
  buildPoolFromInventory,
  TOKEN_PATTERN,
  UNIT,
  UNSUPPORTED_UNIT,
  HOURLY_CLOSED_TOKEN_LINE
} = require('./scalar-inventory');

const ISO = /\b\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2}))?\b/g;
const NUMBER = /(?<![\w.])([+\-\u2212]?(?:\d+(?:\.\d+)?|\.\d+)(?:e[+-]?\d+)?)/gi;
const CLOCK = /\b(?:[01]\d|2[0-3]):[0-5]\d\b/g;
const unitName = unit => String(unit || '').replace(/[\s°]/g, '').toLowerCase().replace(/%rh/, '%');
// A statistic word followed by closed measurement nouns is a heading, not a numeric claim.
const LIST_HEADING = /^(?:min|max|minimum|maximum|mean|median|average)\.?\s+(?:(?:air|recorded|reported|daytime|nighttime|overnight|night|day|daily|canopy|ambient|selected|probe|surface)\s+){0,4}(?:temperature|humidity)\b/i;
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
  const allInventory = [];
  const allIdentities = [];
  for (const value of values) {
    const { inventory, identities } = extractScalarInventory('', value);
    allInventory.push(...inventory);
    allIdentities.push(...identities);
  }
  return buildPoolFromInventory(allInventory, allIdentities);
}
function citedPool(ids, map) {
  const allInventory = [];
  const allIdentities = [];
  for (const id of ids) {
    const fact = map?.get ? map.get(id) : null;
    if (!fact) continue;
    if (fact.inventory && fact.identities) {
      allInventory.push(...fact.inventory);
      allIdentities.push(...fact.identities);
    } else {
      const { inventory, identities } = extractScalarInventory(id, fact.value !== undefined ? fact.value : fact);
      allInventory.push(...inventory);
      allIdentities.push(...identities);
    }
  }
  return buildPoolFromInventory(allInventory, allIdentities);
}
function verifyText(text, pool) {
  const validationLines = [];
  for (const rawLine of text.split('\n')) {
    // A reference-bearing hourly clause is validated by the reference layer against the same
    // clock/statistic/kind and rendered before the literal tuple guard runs again. Blank it here
    // so the pre-render pass does not re-read the reference as an unsupported schedule literal.
    if (HOURLY_CLOSED_TOKEN_LINE.test(rawLine)) {
      validationLines.push('');
      continue;
    }
    const line = stripNumericMarkup(removeIdentityPhrases(rawLine.replace(TOKEN_PATTERN, ' '), pool.names));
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

module.exports = {
  extractSignedNumbers,
  extractNumbers: text => extractSignedNumbers(text).map(item => item.val),
  verifyNumericFacts,
  verifyAnswerNumericClaims,
  verifyAllProse,
  extractTrustedNumbersFromValue,
  sourcePool,
  citedPool
};
