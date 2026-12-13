'use strict';

const { ERROR_CODES } = require('./constants');
const { attachRejection } = require('./rejection');
const { redactText } = require('./redaction');
const { assertNoMalformedMarkers, renderTokensInText } = require('./scalar-inventory');
const { checkForbiddenPhrases, checkMedicalAndDirectives } = require('./safety-rules');
const { verifyNumericFacts, verifyAllProse } = require('./safety-quantity');

const FLEET_SCHEMA_VERSION = 'fleet-briefing-response-v1';
const FLEET_PROMPT_VERSION = 'fleet-briefing-v1';
const VALID_PATTERN_CATEGORIES = new Set(['room_correlated', 'multi_enclosure_shared', 'enclosure_isolated', 'coverage_gap']);
const VALID_CONFIDENCE_LEVELS = new Set(['High', 'Medium', 'Low']);
const THERMAL_ISSUE_TYPES = new Set(['ambient_temperature', 'basking_temperature', 'ambient_temp', 'basking_temp']);
const HUMIDITY_ISSUE_TYPES = new Set(['ambient_humidity']);
const MANUAL_CHECK_CATALOG = Object.freeze({
  inspect_sensor_probe_connection: 'Inspect the sensor probe wiring, connector seating, and hub power connection.',
  inspect_sensor_placement_airflow: 'Inspect sensor probe placement and surrounding airflow without altering equipment.',
  inspect_lighting_schedule_fixture: 'Inspect the lighting fixture and verify the recorded schedule matches physical timing.',
  inspect_basking_bulb_output: 'Inspect the basking fixture visually and verify probe placement relative to the basking zone.',
  inspect_water_reservoir_misting_lines: 'Inspect the misting reservoir level, tubing, and nozzles for blockages or leaks.',
  inspect_ventilation_airflow: 'Inspect enclosure vents and fans visually for obstructions or unintended airflow changes.',
  inspect_camera_power_network: 'Inspect camera power, lens view, and network connectivity.',
  inspect_room_ambient_hvac: 'Inspect surrounding room ambient conditions, windows, and HVAC airflow near the enclosures.',
  compare_enclosure_vs_room_trend: 'Compare the enclosure climate trend against Room Reference history in Reports.',
  review_recent_config_changes: 'Review recent baseline targets, basking probe assignments, and schedule history in Settings and Reports.'
});
const FLEET_LIMITS_POLICY = Object.freeze({ MAX_SUMMARY_CHARS: 5000, MAX_PATTERNS: 20,
  MAX_TITLE_CHARS: 200, MAX_DETAIL_CHARS: 1500, MAX_UNCERTAINTY_CHARS: 1500,
  MAX_EVIDENCE_IDS_PER_PATTERN: 10, MAX_SCOPE_IDS_PER_PATTERN: 20, MAX_ID_CHARS: 100,
  MAX_ARRAY_ITEMS: 20, MAX_ITEM_CHARS: 500 });
const TOP_KEYS = ['briefing_summary', 'cross_enclosure_patterns', 'missing_limited_evidence', 'manual_checks', 'approved_source_views'];
const PATTERN_KEYS = ['category', 'title', 'detail', 'evidence_ids', 'scope_ids', 'confidence', 'uncertainty'];
const URL = /https?:\/\/|javascript:|mailto:|\bdata:[a-z]+\/[a-z0-9.+-]+[;,]|\/api\/|(?:^|\s)\/\/[a-z0-9.-]+|\[[^\]]+\]\([^)]+\)|\bwww\.[a-z0-9.-]+\.[a-z]{2,15}\b/i;
const DOMAIN = /\b([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)\.([a-z]{2,15})\b/gi;
const MUTATION = /\b(?:mark\s+(?:[\w\s-]{0,30})?reviewed|unmute|mute|dismiss|snooze|acknowledge|resolve\s+(?:the\s+|this\s+)?(?:item|issue|alert|queue)|(?:delete|remove)\s+(?:[\w\s-]{0,24})?(?:alert|item|entry|from\s+(?:the\s+)?queue)|silence\s+(?:[\w\s-]{0,20})?alerts?|clear\s+the\s+queue|re-?rank|reorder\s+(?:the\s+)?queue)\b/i;
const CLINICAL = /\b(?:pneumonia|gout|infections?|respiratory\s+infection|metabolic\s+bone\s+disease|mbd|parasites?|mites?|scale\s+rot|tail\s+rot|mouth\s+rot|stomatitis|impaction|septicemia|sepsis|fungal|bacterial|viral|diagnosed|prescribe|medications?|antibiotics?|sick|ill|unwell|dying|healthy|perfectly\s+safe|completely\s+safe|all\s+clear|stress[- ]free|vet\s+approved)\b/i;
const ACTUATION = /\b(?:unplug|disconnect|rewire)\b|\breset\s+(?:(?:the|your|all)\s+)?(?:[\w-]+\s+){0,3}(?:hardware|thermostat|heater|lamp|bulb|fogger|mister|humidifier|fan|ventilation|vents?|timer|controller|equipment|device|probe|sensor|power)\b|\bpower\s+(?:off|on|down|cycle)\b|\b(?:switch|turn)\s+(?:(?:off|on|up|down)\b|(?:(?:the|your)\s+)?(?:[\w-]+\s+){1,5}(?:off|on|up|down)\b)|\bmove\s+(?:[\w-]+\s+){0,5}(?:heat|basking|uvb|lamp|bulb|heater|fixture|probe|sensor)(?:\s+[\w-]+){0,4}\s+(?:closer|further|farther|away|higher|lower)\b|\b(?:open|close)\s+(?:(?:the|your|all)\s+)?(?:[\w-]+\s+){0,3}vents?\b|\b(?:increase|decrease|adjust|raise|lower|set|change|bump|drop|reprogram|recalibrate|override|disable|enable)\s+(?:the\s+|your\s+|all\s+)?(?:[\w-]+\s+){0,3}(?:setpoint|thermostat|heater|heat\s+(?:lamp|mat|emitter|panel)|lamp|bulb|fogger|mister|humidifier|fan|ventilation|vents?|timer|schedule|dimmer|controller|equipment|device)\b/i;
const TARGET_DIRECTIVE = /(?:^|[.!?;\n]\s*|\b(?:please|should|must|need\s+to|recommend|try|consider|to)\s+)(?:(?:next|then|first|now|also)[,\s]+)?(?:change|edit|modify|update|raise|lower|adjust|set)\s+(?:the\s+|your\s+)?(?:[\w-]+\s+){0,2}(?:target(?:\s+band|\s+range)?|baseline|setpoint)\b/i;
const UNIT_NAME = /\d+(?:\.\d+)?\s*(?:°?\s*[cf]\b|%|%rh\b|ppm\b|ppb\b|mg\b|kg\b|g\b|mm\b|cm\b|m\b|h\b|hr\b|hrs\b|min\b|mins\b|ms\b|s\b|w\b|kw\b|watts?\b|kilowatts?\b|lux\b|lumens?\b|volts?\b|amps?\b|psi\b|ph\b)/i;
const UNSUPPORTED_UNIT = /^\s*(?:°\s*[cf]\b|kwh|wh|mwh|watts?|kilowatts?|megawatts?|kw|mw|w|lux|lumens?|lm|kelvin|k|psi|bar|pa|kpa|volts?|mv|v|amps?|ma|a|hz|khz|mhz|hertz|db|rpm|cfm|ph|ec|tds|mg\/l|m\/s|mph|kph|ppm|ppb|btu|joules?|j)\b/i;
const UNITLESS_UNIT = /^\s*(?:%|°\s*[cf]\b|(?:celsius|fahrenheit|c|f|percent|rh|g|kg|mg|mm|cm|m|km|inch|inches|ft|feet|oz|lb|lbs|ml|l|liters?|gal|gallons?|s|sec|secs|seconds?|min|mins|minutes?|h|hr|hrs|hours?|days?|weeks?|percentage\s+points?)\b)/i;
const NUMBER_WORD = '(?:zero|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred|thousand|million|billion|half|quarter|dozen|score)';
const QUANTITY_UNIT = '(?:°\\s*[cf]|%|degrees?|celsius|fahrenheit|centigrade|kelvin|percent(?:age)?(?:\\s+points?)?|pct|rh|pp|ppm|ppb|watts?|kilowatts?|lux|lumens?|volts?|amps?|grams?|kilograms?|milligrams?|cm|mm|meters?|inches|inch|feet|foot|seconds?|secs?|minutes?|mins?|hours?|hrs?|days?|weeks?|months?|years?|enclosures?|terrariums?|habitats?|tanks?|probes?|sensors?|cameras?|frames?|readings?|samples?|items?|issues?|faults?|alerts?|episodes?|events?|gaps?|outages?|checks?|zones?|hubs?|lights?|times?)';
const SPELLED_QUANTITY = new RegExp(`\\b(?:(?:minus|negative)\\s+${NUMBER_WORD}|(?:twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety)[ -](?:one|two|three|four|five|six|seven|eight|nine)|${NUMBER_WORD}\\s+point\\s+${NUMBER_WORD}|(?:${NUMBER_WORD}|a|an)\\s+(?:hundred|thousand|million|billion)|(?:minus\\s+|negative\\s+)?${NUMBER_WORD}(?:[ -](?:${NUMBER_WORD}|and|of|a|an|point)){0,12}(?:\\s+an?\\s+|[-\\s]+)(?:${QUANTITY_UNIT})(?!\\w))`, 'i');

function fail(code, stage, reason) {
  const error = Object.assign(new Error('Fleet briefing response rejected.'), { code });
  attachRejection(error, stage, reason);
  return error;
}
const schemaError = () => fail(ERROR_CODES.INVALID_RESPONSE, 'schema', 'INVALID_SCHEMA');
const citationError = () => fail(ERROR_CODES.INVALID_EVIDENCE_CITATION, 'citation', 'UNKNOWN_CITATION');
const policyError = () => fail(ERROR_CODES.SAFETY_POLICY_VIOLATION, 'policy', 'POLICY_BOUNDARY');

function idSchema(ids) {
  const values = [...new Set(Array.isArray(ids) ? ids.filter(id => typeof id === 'string' && id.trim()) : [])];
  return values.length ? { type: 'string', enum: values } : { type: 'string' };
}

function buildFleetBriefingJsonSchema(evidenceIds = [], scopeIds = []) {
  const evidence = idSchema(evidenceIds), scope = idSchema(scopeIds);
  const pattern = { type: 'object', properties: {
    category: { type: 'string', enum: [...VALID_PATTERN_CATEGORIES] }, title: { type: 'string' },
    detail: { type: 'string' }, evidence_ids: { type: 'array', items: evidence },
    scope_ids: { type: 'array', items: scope }, confidence: { type: 'string', enum: [...VALID_CONFIDENCE_LEVELS] },
    uncertainty: { type: 'string' }
  }, required: PATTERN_KEYS, additionalProperties: false };
  return { type: 'object', properties: { briefing_summary: { type: 'string' },
    cross_enclosure_patterns: { type: 'array', items: pattern },
    missing_limited_evidence: { type: 'array', items: { type: 'string' } },
    manual_checks: { type: 'array', items: { type: 'string', enum: Object.keys(MANUAL_CHECK_CATALOG) } },
    approved_source_views: { type: 'array', items: evidence }
  }, required: TOP_KEYS, additionalProperties: false };
}

function exactKeys(value, keys) {
  return value && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}
function checkString(value, max, required = false) {
  if (typeof value !== 'string' || value.length > max || (required && !value.trim())) throw schemaError();
}
function checkArray(value, max) {
  if (!Array.isArray(value) || value.length > max) throw schemaError();
}
function checkIds(ids, valid, max, required = false) {
  checkArray(ids, max);
  if (required && !ids.length) throw citationError();
  for (const id of ids) {
    if (typeof id !== 'string' || !id.trim() || id.length > FLEET_LIMITS_POLICY.MAX_ID_CHARS) throw schemaError();
    if (valid && !valid.has(id)) throw citationError();
  }
}
function checkPattern(pattern, evidence, scopes) {
  const limits = FLEET_LIMITS_POLICY;
  if (!exactKeys(pattern, PATTERN_KEYS) || !VALID_PATTERN_CATEGORIES.has(pattern.category) ||
      !VALID_CONFIDENCE_LEVELS.has(pattern.confidence)) throw schemaError();
  checkString(pattern.title, limits.MAX_TITLE_CHARS, true);
  checkString(pattern.detail, limits.MAX_DETAIL_CHARS, true);
  checkString(pattern.uncertainty, limits.MAX_UNCERTAINTY_CHARS, true);
  checkIds(pattern.evidence_ids, evidence, limits.MAX_EVIDENCE_IDS_PER_PATTERN, true);
  checkIds(pattern.scope_ids, scopes, limits.MAX_SCOPE_IDS_PER_PATTERN);
}
function checkShape(response, evidence, scopes) {
  const limits = FLEET_LIMITS_POLICY;
  if (!exactKeys(response, TOP_KEYS) || !(evidence instanceof Set) ||
      (scopes !== null && !(scopes instanceof Set))) throw schemaError();
  checkString(response.briefing_summary, limits.MAX_SUMMARY_CHARS, true);
  checkArray(response.cross_enclosure_patterns, limits.MAX_PATTERNS);
  response.cross_enclosure_patterns.forEach(pattern => checkPattern(pattern, evidence, scopes));
  checkArray(response.missing_limited_evidence, limits.MAX_ARRAY_ITEMS);
  response.missing_limited_evidence.forEach(item => checkString(item, limits.MAX_ITEM_CHARS));
  checkArray(response.manual_checks, limits.MAX_ARRAY_ITEMS);
  if (response.manual_checks.some(item => typeof item !== 'string' || !Object.hasOwn(MANUAL_CHECK_CATALOG, item))) throw schemaError();
  if (Array.isArray(response.approved_source_views) &&
      response.approved_source_views.some(value => typeof value === 'string' && URL.test(value))) throw citationError();
  checkIds(response.approved_source_views, evidence, limits.MAX_ARRAY_ITEMS);
}
function prose(response) {
  return [response.briefing_summary, ...response.cross_enclosure_patterns.flatMap(pattern =>
    [pattern.title, pattern.detail, pattern.uncertainty]), ...response.missing_limited_evidence];
}
function checkPolicy(response) {
  for (const value of prose(response)) {
    assertNoMalformedMarkers(value);
    const normalized = value.normalize('NFKC').replace(/\s+/g, ' ');
    const withoutDescriptiveLights = normalized.replace(/\b(?:after|when|once|before|while|until|since|as)\s+(?:the\s+)?(?:main\s+)?lights?\s+turn(?:s|ed)?\s+(?:on|off)\b/gi, '');
    const safe = normalized.replace(/\bnot (?:veterinary advice|a diagnosis|a welfare assessment)\b/gi, '');
    checkForbiddenPhrases(safe);
    checkMedicalAndDirectives(safe);
    const domain = [...normalized.matchAll(DOMAIN)].some(match => match[1].length >= 2 && /[a-z]/i.test(match[1]));
    if (URL.test(normalized) || domain || MUTATION.test(normalized) || CLINICAL.test(safe) ||
        ACTUATION.test(withoutDescriptiveLights) || TARGET_DIRECTIVE.test(normalized)) throw policyError();
  }
}
function displayNames(evidenceMap, known, validScopeIdsSet) {
  const names = new Set([...(known || []), ...(validScopeIdsSet || [])]);
  for (const entry of evidenceMap?.values?.() || []) {
    for (const name of [entry.source_view?.scope_name, entry.value?.enclosure_name, entry.value?.zone_name, entry.value?.probe_label, ...(entry.identities || [])]) {
      if (typeof name === 'string' && name.trim()) names.add(name);
    }
    for (const name of entry.value?.probe_labels || []) if (typeof name === 'string' && name.trim()) names.add(name);
  }
  return [...names].filter(name => typeof name === 'string' && name.trim() && !/^\d+$/.test(name.trim()) && !UNIT_NAME.test(name)).sort((a, b) => b.length - a.length);
}
function stripNames(value, names, validEvidenceIdsSet) {
  return value.split(/(\{\{q:F-\d+:\d+\}\})/g).map(part => {
    if (/^\{\{q:F-\d+:\d+\}\}$/.test(part)) return part;
    for (const name of names) {
      const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      part = part.replace(new RegExp(`(?<!\\w)${escaped}(?!\\w)`, 'g'), ' ');
    }
    return part.replace(/\bF-\d+\b/g, match => validEvidenceIdsSet?.has(match) ? ' ' : match);
  }).join('');
}
function checkRawQuantities(response, names, evidenceMap, validEvidenceIdsSet) {
  for (const value of prose(response)) {
    for (const match of value.matchAll(/\{\{q:(F-\d+):(\d+)\}\}/g)) {
      const item = evidenceMap?.get(match[1])?.inventory?.find(row => row.token === match[0]);
      const trailing = value.slice(match.index + match[0].length);
      if (UNSUPPORTED_UNIT.test(trailing) || (item?.kind === 'number' && item.unit === '' && UNITLESS_UNIT.test(trailing))) {
        throw fail(ERROR_CODES.SAFETY_POLICY_VIOLATION, 'quantity', 'UNSUPPORTED_QUANTITY');
      }
    }
    const remaining = stripNames(value.replace(/\{\{q:F-\d+:\d+\}\}/g, ' ').replace(/^\s*\d+[.)]\s+/gm, ''), names, validEvidenceIdsSet);
    if (/[\p{Nd}\p{No}\p{Nl}]/u.test(remaining) || SPELLED_QUANTITY.test(remaining)) {
      throw fail(ERROR_CODES.SAFETY_POLICY_VIOLATION, 'quantity', 'UNSUPPORTED_QUANTITY');
    }
  }
}
const isReference = entry => entry.is_reference || entry.section === 'reference_context';
const scope = entry => entry.scope_id || entry.source_view?.terrarium_id;
const isCoverageEvidence = entry => entry.section === 'coverage_limitations' || entry.value?.type === 'coverage_limitation' ||
  ['limited', 'unavailable', 'not_measured'].includes(entry.value?.evidence_state) || entry.value?.severity === 'source_fault' ||
  entry.value?.tier === 1 || (isReference(entry) && entry.value?.status !== 'available');
function refSupports(entry, metric) {
  if (Array.isArray(entry.value?.supported_metrics)) return entry.value.supported_metrics.includes(metric);
  const value = entry.value?.[metric];
  return Boolean(value && value.supported !== false && (value.supported_ms === undefined || value.supported_ms > 0) &&
    (value.sample_count === undefined || value.sample_count >= 2));
}
function checkRoomMetrics(entries) {
  const refs = entries.filter(entry => isReference(entry) && entry.value?.status === 'available');
  const items = entries.filter(entry => !isReference(entry));
  if (items.some(entry => entry.value?.severity === 'source_fault' || entry.value?.tier === 1)) throw citationError();
  const isThermal = entry => ['temperature', 'temp_c'].includes(entry.value?.metric) || THERMAL_ISSUE_TYPES.has(entry.value?.issue_type);
  const isHumidity = entry => ['humidity', 'humidity_pct'].includes(entry.value?.metric) || HUMIDITY_ISSUE_TYPES.has(entry.value?.issue_type);
  const thermal = items.some(isThermal), humidity = items.some(isHumidity);
  const unknown = items.some(entry => !isThermal(entry) && !isHumidity(entry));
  if (unknown || (!thermal && !humidity) || (thermal && !refs.some(entry => refSupports(entry, 'temperature'))) ||
      (humidity && !refs.some(entry => refSupports(entry, 'humidity')))) throw citationError();
}
function checkGrounding(response, evidenceMap) {
  if (!evidenceMap?.get) return;
  for (const pattern of response.cross_enclosure_patterns) {
    const entries = pattern.evidence_ids.map(id => evidenceMap.get(id)).filter(Boolean);
    const all = new Set(entries.map(scope).filter(Boolean));
    const declared = new Set(pattern.scope_ids);
    const enclosures = new Set(entries.filter(entry => !isReference(entry)).map(scope).filter(Boolean));
    const references = new Set(entries.filter(isReference).map(scope).filter(Boolean));
    if (pattern.scope_ids.some(id => !all.has(id))) throw citationError();
    if ([...all].some(id => !declared.has(id))) throw citationError();
    if (pattern.category === 'room_correlated' && (!entries.some(entry => isReference(entry) && entry.value?.status === 'available') ||
      !enclosures.size || !pattern.scope_ids.some(id => references.has(id)) || !pattern.scope_ids.some(id => enclosures.has(id)))) throw citationError();
    if (pattern.category === 'room_correlated') checkRoomMetrics(entries);
    if (pattern.category === 'multi_enclosure_shared' && (enclosures.size < 2 || new Set(pattern.scope_ids.filter(id => enclosures.has(id))).size < 2)) throw citationError();
    if (pattern.category === 'enclosure_isolated' && (enclosures.size !== 1 || references.size || pattern.scope_ids.length !== 1 || !enclosures.has(pattern.scope_ids[0]))) throw citationError();
    const coverageScopes = new Set(entries.filter(isCoverageEvidence).map(scope).filter(Boolean));
    if (pattern.category === 'coverage_gap' && (!coverageScopes.size || !pattern.scope_ids.length ||
        pattern.scope_ids.some(id => !coverageScopes.has(id)))) throw citationError();
  }
}
function checkQuantities(response, evidenceMap, names, validEvidenceIdsSet) {
  const clean = value => stripNames(value, names, validEvidenceIdsSet);
  for (const pattern of response.cross_enclosure_patterns) {
    verifyNumericFacts({ title: clean(pattern.title), detail: clean(`${pattern.detail}\n${pattern.uncertainty}`),
      evidence_ids: pattern.evidence_ids }, evidenceMap);
  }
  verifyAllProse({ answer: clean(response.briefing_summary), evidence_backed_findings: response.cross_enclosure_patterns,
    missing_limited_evidence: response.missing_limited_evidence.map(clean), manual_questions_checks: [],
    approved_source_views: response.approved_source_views }, evidenceMap);
}
function renderPattern(pattern, index, evidenceMap, valid) {
  const allowed = new Set(pattern.evidence_ids), derived = new Set();
  const context = { isFinding: true, findingIndex: index, allowFindingCitationDerivation: true, derivedCitationIds: derived };
  const render = value => renderTokensInText(value, allowed, evidenceMap, valid, context);
  const result = { ...pattern, title: render(pattern.title), detail: render(pattern.detail),
    uncertainty: render(pattern.uncertainty) };
  result.evidence_ids = [...new Set([...pattern.evidence_ids, ...derived])];
  return result;
}
function renderResponse(response, evidenceMap, valid) {
  const patterns = response.cross_enclosure_patterns.map((pattern, index) => renderPattern(pattern, index, evidenceMap, valid));
  const allowed = new Set([...response.approved_source_views, ...patterns.flatMap(pattern => pattern.evidence_ids)]);
  const render = value => renderTokensInText(value, allowed, evidenceMap, valid);
  return { briefing_summary: render(response.briefing_summary), cross_enclosure_patterns: patterns,
    missing_limited_evidence: response.missing_limited_evidence.map(render), manual_checks: [...response.manual_checks],
    approved_source_views: [...response.approved_source_views] };
}
function redactResponse(response) {
  return { briefing_summary: redactText(response.briefing_summary), cross_enclosure_patterns:
    response.cross_enclosure_patterns.map(pattern => ({ ...pattern, title: redactText(pattern.title),
      detail: redactText(pattern.detail), uncertainty: redactText(pattern.uncertainty),
      category: redactText(pattern.category), confidence: redactText(pattern.confidence),
      evidence_ids: pattern.evidence_ids.map(redactText), scope_ids: pattern.scope_ids.map(redactText) })),
  missing_limited_evidence: response.missing_limited_evidence.map(redactText),
  manual_checks: response.manual_checks.map(redactText), approved_source_views: response.approved_source_views.map(redactText) };
}
function validateFleetBriefingResponse(responseJson, validEvidenceIdsSet, { evidenceMap, validScopeIdsSet = null, knownDisplayNames } = {}) {
  const names = displayNames(evidenceMap, knownDisplayNames, validScopeIdsSet);
  checkShape(responseJson, validEvidenceIdsSet, validScopeIdsSet);
  const original = responseJson;
  responseJson = { ...responseJson, briefing_summary: responseJson.briefing_summary.normalize('NFKC'),
    cross_enclosure_patterns: responseJson.cross_enclosure_patterns.map(pattern => ({ ...pattern,
      title: pattern.title.normalize('NFKC'), detail: pattern.detail.normalize('NFKC'),
      uncertainty: pattern.uncertainty.normalize('NFKC') })),
    missing_limited_evidence: responseJson.missing_limited_evidence.map(value => value.normalize('NFKC')) };
  checkGrounding(responseJson, evidenceMap);
  checkPolicy(responseJson);
  checkRawQuantities(original, names, evidenceMap, validEvidenceIdsSet);
  checkRawQuantities(responseJson, names, evidenceMap, validEvidenceIdsSet);
  checkQuantities(responseJson, evidenceMap, names, validEvidenceIdsSet);
  const rendered = renderResponse(responseJson, evidenceMap, validEvidenceIdsSet);
  checkShape(rendered, validEvidenceIdsSet, validScopeIdsSet);
  checkGrounding(rendered, evidenceMap);
  checkPolicy(rendered);
  checkQuantities(rendered, evidenceMap, names, validEvidenceIdsSet);
  const result = redactResponse(rendered);
  result.manual_checks = [...new Set(responseJson.manual_checks)].map(id => MANUAL_CHECK_CATALOG[id]);
  return result;
}

module.exports = { FLEET_SCHEMA_VERSION, FLEET_PROMPT_VERSION, buildFleetBriefingJsonSchema, validateFleetBriefingResponse };
