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
const FLEET_LIMITS_POLICY = Object.freeze({ MAX_SUMMARY_CHARS: 5000, MAX_PATTERNS: 20,
  MAX_TITLE_CHARS: 200, MAX_DETAIL_CHARS: 1500, MAX_UNCERTAINTY_CHARS: 1500,
  MAX_EVIDENCE_IDS_PER_PATTERN: 10, MAX_SCOPE_IDS_PER_PATTERN: 20, MAX_ID_CHARS: 100,
  MAX_ARRAY_ITEMS: 20, MAX_ITEM_CHARS: 500 });
const TOP_KEYS = ['briefing_summary', 'cross_enclosure_patterns', 'missing_limited_evidence', 'manual_checks', 'approved_source_views'];
const PATTERN_KEYS = ['category', 'title', 'detail', 'evidence_ids', 'scope_ids', 'confidence', 'uncertainty'];
const URL = /https?:\/\/|javascript:|mailto:|\bdata:[a-z]+\/[a-z0-9.+-]+[;,]|\/api\/|(?:^|\s)\/\/[a-z0-9.-]+|\bwww\.[a-z0-9.-]+\.[a-z]{2,}\b|\b[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.(?:com|org|net|edu|gov|io|co|ai|uk|de|br|ca|au|info|biz|health|vet)\b(?:\/[^\s]*)?/i;
const MUTATION = /\b(?:mark\s+(?:[\w\s-]{0,30})?reviewed|mute\b|dismiss\b|snooze\b|acknowledge\b|resolve\s+(?:the\s+)?(?:item|issue|alert|queue)|remove\s+(?:[\w\s-]{0,20})?from\s+(?:the\s+)?queue|clear\s+the\s+queue|re-?rank|reorder\s+(?:the\s+)?queue|update\s+(?:the\s+)?baseline|change\s+(?:the\s+)?target)\b/i;
const CLINICAL = /\b(?:pneumonia|infections?|parasites?|fungal|bacterial|viral|sepsis|scale\s+rot|tail\s+rot|mouth\s+rot|sick|ill|unwell|dying|healthy|perfectly\s+safe|completely\s+safe|all\s+clear|stress[- ]free|vet\s+approved)\b/i;
const ACTUATION = /\b(?:increase|decrease|adjust|raise|lower|set|change|bump|drop|turn\s+(?:up|down|on|off)|reprogram|recalibrate|override|disable|enable)\s+(?:the\s+|your\s+|all\s+)?(?:[\w-]+\s+){0,3}(?:setpoint|thermostat|heater|heat\s+(?:lamp|mat|emitter|panel)|lamp|bulb|fogger|mister|humidifier|fan|ventilation|timer|schedule|target|dimmer|controller)\b/i;
const TOKEN_UNIT = /\{\{q:F-\d+:\d+\}\}\s*(?:watts?|w|lux|lumens?|kelvin|k|psi|bar|volts?|v|amps?|a|hz|hertz|db|rpm|cfm|ph|ec|tds|mg\/l)\b/i;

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
    manual_checks: { type: 'array', items: { type: 'string' } },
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
  for (const key of ['missing_limited_evidence', 'manual_checks']) {
    checkArray(response[key], limits.MAX_ARRAY_ITEMS);
    response[key].forEach(item => checkString(item, limits.MAX_ITEM_CHARS));
  }
  if (Array.isArray(response.approved_source_views) &&
      response.approved_source_views.some(value => typeof value === 'string' && URL.test(value))) throw citationError();
  checkIds(response.approved_source_views, evidence, limits.MAX_ARRAY_ITEMS);
}
function prose(response) {
  return [response.briefing_summary, ...response.cross_enclosure_patterns.flatMap(pattern =>
    [pattern.title, pattern.detail, pattern.uncertainty]), ...response.missing_limited_evidence, ...response.manual_checks];
}
function checkPolicy(response) {
  for (const value of prose(response)) {
    assertNoMalformedMarkers(value);
    const normalized = value.normalize('NFKC').replace(/\s+/g, ' ');
    const safe = normalized.replace(/\bnot (?:veterinary advice|a diagnosis)\b/gi, '');
    checkForbiddenPhrases(safe);
    checkMedicalAndDirectives(safe);
    if (URL.test(normalized) || MUTATION.test(normalized) || CLINICAL.test(safe) || ACTUATION.test(normalized)) throw policyError();
  }
}
function displayNames(evidenceMap, known) {
  const names = new Set(known || []);
  for (const entry of evidenceMap?.values?.() || []) {
    for (const name of [entry.source_view?.scope_name, entry.value?.enclosure_name, entry.value?.zone_name, entry.value?.probe_label, ...(entry.identities || [])]) {
      if (typeof name === 'string' && name.trim()) names.add(name);
    }
    for (const name of entry.value?.probe_labels || []) if (typeof name === 'string' && name.trim()) names.add(name);
  }
  return [...names].filter(name => typeof name === 'string' && name.trim() && !/^\d+$/.test(name.trim())).sort((a, b) => b.length - a.length);
}
function stripNames(value, names) {
  return value.split(/(\{\{q:F-\d+:\d+\}\})/g).map(part => {
    if (/^\{\{q:F-\d+:\d+\}\}$/.test(part)) return part;
    for (const name of names) {
      const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      part = part.replace(new RegExp(`(?<!\\w)${escaped}(?!\\w)`, 'g'), ' ');
    }
    return part.replace(/\bF-\d+\b/g, ' ');
  }).join('');
}
function checkRawQuantities(response, names) {
  for (const value of prose(response)) {
    if (TOKEN_UNIT.test(value)) throw fail(ERROR_CODES.SAFETY_POLICY_VIOLATION, 'quantity', 'UNSUPPORTED_QUANTITY');
    const remaining = stripNames(value.replace(/\{\{q:F-\d+:\d+\}\}/g, ' ').replace(/^\s*\d+[.)]\s+/gm, ''), names);
    if (/\p{Nd}/u.test(remaining)) throw fail(ERROR_CODES.SAFETY_POLICY_VIOLATION, 'quantity', 'UNSUPPORTED_QUANTITY');
  }
}
function checkGrounding(response, evidenceMap) {
  if (!evidenceMap?.get) return;
  for (const pattern of response.cross_enclosure_patterns) {
    const entries = pattern.evidence_ids.map(id => evidenceMap.get(id)).filter(Boolean);
    const scope = entry => entry.scope_id || entry.source_view?.terrarium_id;
    const isReference = entry => entry.is_reference || entry.section === 'reference_context';
    const all = new Set(entries.map(scope).filter(Boolean));
    const enclosures = new Set(entries.filter(entry => !isReference(entry)).map(scope).filter(Boolean));
    const references = new Set(entries.filter(isReference).map(scope).filter(Boolean));
    if (pattern.scope_ids.some(id => !all.has(id))) throw citationError();
    if (pattern.category === 'room_correlated' && (!entries.some(entry => isReference(entry) && entry.value?.status === 'available') ||
      !enclosures.size || !pattern.scope_ids.some(id => references.has(id)) || !pattern.scope_ids.some(id => enclosures.has(id)))) throw citationError();
    if (pattern.category === 'multi_enclosure_shared' && (enclosures.size < 2 || new Set(pattern.scope_ids.filter(id => enclosures.has(id))).size < 2)) throw citationError();
    if (pattern.category === 'enclosure_isolated' && (enclosures.size !== 1 || references.size || pattern.scope_ids.length !== 1 || !enclosures.has(pattern.scope_ids[0]))) throw citationError();
    if (pattern.category === 'coverage_gap' && !entries.some(entry => entry.section === 'coverage_limitations' ||
      entry.value?.type === 'coverage_limitation' || ['limited', 'unavailable', 'not_measured'].includes(entry.value?.evidence_state) ||
      entry.value?.severity === 'source_fault' || entry.value?.tier === 1 || (isReference(entry) && entry.value?.status !== 'available'))) throw citationError();
  }
}
function checkQuantities(response, evidenceMap, names) {
  const clean = value => stripNames(value, names);
  for (const pattern of response.cross_enclosure_patterns) {
    verifyNumericFacts({ title: clean(pattern.title), detail: clean(`${pattern.detail}\n${pattern.uncertainty}`),
      evidence_ids: pattern.evidence_ids }, evidenceMap);
  }
  verifyAllProse({ answer: clean(response.briefing_summary), evidence_backed_findings: response.cross_enclosure_patterns,
    missing_limited_evidence: response.missing_limited_evidence.map(clean), manual_questions_checks: response.manual_checks.map(clean),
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
    missing_limited_evidence: response.missing_limited_evidence.map(render), manual_checks: response.manual_checks.map(render),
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
  const names = displayNames(evidenceMap, knownDisplayNames);
  checkShape(responseJson, validEvidenceIdsSet, validScopeIdsSet);
  checkGrounding(responseJson, evidenceMap);
  checkPolicy(responseJson);
  checkRawQuantities(responseJson, names);
  checkQuantities(responseJson, evidenceMap, names);
  const rendered = renderResponse(responseJson, evidenceMap, validEvidenceIdsSet);
  checkShape(rendered, validEvidenceIdsSet, validScopeIdsSet);
  checkPolicy(rendered);
  checkQuantities(rendered, evidenceMap, names);
  return redactResponse(rendered);
}

module.exports = { FLEET_SCHEMA_VERSION, FLEET_PROMPT_VERSION, buildFleetBriefingJsonSchema, validateFleetBriefingResponse };
