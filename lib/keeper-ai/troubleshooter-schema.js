'use strict';

const { ERROR_CODES } = require('./constants');
const { attachRejection } = require('./rejection');
const { redactText } = require('./redaction');
const { assertNoMalformedMarkers, renderTokensInText } = require('./scalar-inventory');
const { checkForbiddenPhrases, checkMedicalAndDirectives } = require('./safety-rules');
const { verifyNumericFacts, verifyAllProse } = require('./safety-quantity');
const { findRunbookStep } = require('./troubleshooter-runbooks');

const TROUBLESHOOTER_SCHEMA_VERSION = 'troubleshooter-response-v1';
const TROUBLESHOOTER_PROMPT_VERSION = 'troubleshooter-v1';
const VALID_PRIORITY_LABELS = new Set(['Check first', 'Check next', 'If still unresolved']);
const VALID_CONFIDENCE_LEVELS = new Set(['High', 'Medium', 'Low']);
const TOP_KEYS = ['situation_summary', 'ordered_steps', 'cross_subsystem_notes', 'uncertainty_and_limits', 'approved_source_views'];
const STEP_KEYS = ['step_id', 'runbook_id', 'priority_label', 'rationale', 'evidence_ids'];
const NOTE_KEYS = ['title', 'detail', 'evidence_ids', 'symptom_codes', 'confidence'];

const LIMITS = Object.freeze({
  MAX_SUMMARY_CHARS: 2500,
  MAX_STEPS: 20,
  MAX_RATIONALE_CHARS: 600,
  MAX_NOTES: 10,
  MAX_TITLE_CHARS: 200,
  MAX_DETAIL_CHARS: 1000,
  MAX_UNCERTAINTY_ITEMS: 15,
  MAX_ITEM_CHARS: 500,
  MAX_EVIDENCE_IDS: 10,
  MAX_SOURCE_VIEWS: 20,
  MAX_ID_CHARS: 100
});

// Strict prohibition patterns: URLs, shell/CLI commands, arbitrary config/file edits, invented causal certainty, and welfare/actuation.
const URL_PATTERN = /https?:\/\/|javascript:|mailto:|\bdata:[a-z]+\/[a-z0-9.+-]+[;,]|\/api\/|(?:^|\s)\/\/[a-z0-9.-]+|\[[^\]]+\]\([^)]+\)|\bwww\.[a-z0-9.-]+\.[a-z]{2,15}\b/i;
const DOMAIN_PATTERN = /\b([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)\.([a-z]{2,15})\b/gi;
const SHELL_PATTERN = /`|&&|\|\||\$\(|>>|>\/|2>&1|\s\|\s|(?:^|\s)--[a-z][a-z0-9-]+|(?:^|\s)-[a-zA-Z]{1,6}(?=\s|$)|\b(?:run|execute|type|enter|invoke)\s+(?:ls|df|du|ps|cat|grep|find|tail|head|ping|nc|ss|ip|ifconfig|netstat|dmesg|lsblk|lsof|top|htop|free|uptime|uname|whoami|env|printenv|echo|mv|cp|mkdir|touch|tar|unzip|service|screen|tmux|tcpdump|dig|nslookup)\b|\b(?:sudo|systemctl|journalctl|docker(?:\s+compose)?\s+[a-z0-9_-]+|podman\s+[a-z0-9_-]+|curl|wget|ssh|scp|rsync|chmod|chown|rm\s+-|rm\s+\/|kill(?:all)?\s+|pkill|apt(?:-get)?\s+|pip3?\s+|sqlite3|vsftpd|iptables|ufw|mount|umount|reboot|shutdown|nano|vim?|sed\s+-|awk\s+|bash\s+-c|sh\s+-c|tailscale\s+[a-z]+|crontab|ffmpeg|python3?\s+-|npm\s+run|npx\s+|git\s+[a-z]+)\b/i;
const CONFIG_EDIT_PATTERN = /(?:^|[\s"'`(])\.env\b|\b(?:docker-compose(?:\.[a-z0-9_-]+)?\.ya?ml|terrariums\.json|config\.json|observations\.jsonl|[a-z0-9_-]+\.(?:db|sqlite|sqlite3))\b|(?:^|\s)(?:\/(?:etc|var|data|home|opt|srv|tmp|mnt|usr)\/|~\/|\\\\[A-Za-z0-9._-]+\\|[A-Za-z]:\\)|\b(?:edit|modify|rewrite|delete|remove|patch|change)\s+(?:the\s+|your\s+)?(?:config(?:\s+file)?|environment\s+file|compose\s+file|database|sqlite|jsonl|systemd\s+unit)\b/i;
const INVENTED_CAUSE_PATTERN = /\b(?:root\s+cause|definitively\s+caused|confirmed\s+(?:the\s+)?(?:cause|hardware|sensor|camera|disk|sd\s+card|cable|wiring|power)\s*(?:failure|fault|damage)?|caused\s+(?:the\s+|this\s+|an?\s+)?(?:outage|failure|error|fault|drop|spike|gap|issue|problem|disconnect|timeout|crash)|caused\s+by\b|(?:due\s+to|because\s+of)\s+(?:a|an|the|your)\s+(?:[\w-]+\s+){0,3}(?:defective|faulty|damaged|broken|failed|failing|dead|corrupt(?:ed)?|loose|bad)|(?:sensor|probe|camera|pi|hub|cable|wire|wiring|sd\s+card|disk|drive|power\s+supply|psu|hardware|router|switch)\s+(?:is|was|has\s+been)\s+(?:dead|broken|failed|failing|fried|defective|damaged|faulty|corrupt(?:ed)?))\b/i;
const CLINICAL_PATTERN = /\b(?:pneumonia|gout|infections?|respiratory\s+infection|metabolic\s+bone\s+disease|mbd|parasites?|mites?|scale\s+rot|impaction|septicemia|sepsis|fungal|bacterial|viral|diagnosed|prescribe|medications?|antibiotics?|sick|ill|unwell|dying|healthy|perfectly\s+safe|completely\s+safe|all\s+clear|stress[- ]free|vet\s+approved)\b/i;
const ACTUATION_PATTERN = /\b(?:increase|decrease|adjust|raise|lower|set|change|reprogram|override)\s+(?:the\s+|your\s+|all\s+)?(?:[\w-]+\s+){0,3}(?:setpoint|thermostat|heater|heat\s+(?:lamp|mat|emitter|panel)|basking\s+(?:lamp|bulb)|fogger|mister|humidifier|fan|ventilation|target(?:\s+range|\s+band)?|photoperiod)\b/i;
const NUMBER_WORD = '(?:zero|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred|thousand|million|billion|half|quarter|dozen)';
const QUANTITY_UNIT = '(?:°\\s*[cf]|%|degrees?|celsius|fahrenheit|percent(?:age)?(?:\\s+points?)?|pct|rh|seconds?|secs?|minutes?|mins?|hours?|hrs?|days?|weeks?|months?|years?|enclosures?|terrariums?|probes?|sensors?|cameras?|frames?|readings?|samples?|items?|issues?|faults?|alerts?|episodes?|steps?|runbooks?|bytes?|kb|mb|gb|kib|mib|gib)';
const SPELLED_QUANTITY = new RegExp(`\\b(?:(?:minus|negative)\\s+${NUMBER_WORD}|(?:twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety)[ -](?:one|two|three|four|five|six|seven|eight|nine)|${NUMBER_WORD}\\s+point\\s+${NUMBER_WORD}|(?:${NUMBER_WORD}|a|an)\\s+(?:hundred|thousand|million|billion)|(?:minus\\s+|negative\\s+)?${NUMBER_WORD}(?:[ -](?:${NUMBER_WORD}|and|of|a|an|point)){0,12}(?:\\s+an?\\s+|[-\\s]+)(?:${QUANTITY_UNIT})(?!\\w))`, 'i');
const UNIT_NAME = /\d+(?:\.\d+)?\s*(?:°?\s*[cf]\b|%|%rh\b|h\b|hr\b|hrs\b|min\b|mins\b|ms\b|s\b)/i;

function fail(code, stage, reason) {
  const error = Object.assign(new Error('Troubleshooter response rejected.'), { code });
  attachRejection(error, stage, reason);
  return error;
}
const schemaError = () => fail(ERROR_CODES.INVALID_RESPONSE, 'schema', 'INVALID_SCHEMA');
const citationError = () => fail(ERROR_CODES.INVALID_EVIDENCE_CITATION, 'citation', 'UNKNOWN_CITATION');
const policyError = () => fail(ERROR_CODES.SAFETY_POLICY_VIOLATION, 'policy', 'POLICY_BOUNDARY');
const quantityError = () => fail(ERROR_CODES.SAFETY_POLICY_VIOLATION, 'quantity', 'UNSUPPORTED_QUANTITY');

function enumSchema(values) {
  const list = [...new Set(values)];
  return list.length ? { type: 'string', enum: list } : { type: 'string' };
}

function buildTroubleshooterJsonSchema({ evidenceIds = [], stepIds = [], runbookIds = [], symptomCodes = [] }) {
  const evidence = enumSchema(evidenceIds);
  const stepItem = {
    type: 'object',
    properties: {
      step_id: enumSchema(stepIds),
      runbook_id: enumSchema(runbookIds),
      priority_label: { type: 'string', enum: [...VALID_PRIORITY_LABELS] },
      rationale: { type: 'string' },
      evidence_ids: { type: 'array', items: evidence }
    },
    required: STEP_KEYS,
    additionalProperties: false
  };
  const noteItem = {
    type: 'object',
    properties: {
      title: { type: 'string' },
      detail: { type: 'string' },
      evidence_ids: { type: 'array', items: evidence },
      symptom_codes: { type: 'array', items: enumSchema(symptomCodes) },
      confidence: { type: 'string', enum: [...VALID_CONFIDENCE_LEVELS] }
    },
    required: NOTE_KEYS,
    additionalProperties: false
  };
  return {
    type: 'object',
    properties: {
      situation_summary: { type: 'string' },
      ordered_steps: { type: 'array', items: stepItem },
      cross_subsystem_notes: { type: 'array', items: noteItem },
      uncertainty_and_limits: { type: 'array', items: { type: 'string' } },
      approved_source_views: { type: 'array', items: evidence }
    },
    required: TOP_KEYS,
    additionalProperties: false
  };
}

function exactKeys(value, keys) {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key)));
}
function checkString(value, max) {
  if (typeof value !== 'string' || value.length > max || !value.trim()) throw schemaError();
}
function checkIds(ids, valid, max, required) {
  if (!Array.isArray(ids) || ids.length > max) throw schemaError();
  if (required && !ids.length) throw citationError();
  for (const id of ids) {
    if (typeof id !== 'string' || !id.trim() || id.length > LIMITS.MAX_ID_CHARS) throw schemaError();
    if (!valid.has(id)) throw citationError();
  }
}

function checkShape(response, { validEvidenceIds, allowedStepIds, allowedRunbookIds, allowedSymptomCodes }) {
  if (!exactKeys(response, TOP_KEYS)) throw schemaError();
  checkString(response.situation_summary, LIMITS.MAX_SUMMARY_CHARS, true);
  if (!Array.isArray(response.ordered_steps) || response.ordered_steps.length === 0 || response.ordered_steps.length > LIMITS.MAX_STEPS) {
    throw schemaError();
  }
  const seenSteps = new Set(), coveredRunbooks = new Set();
  for (const item of response.ordered_steps) {
    if (!exactKeys(item, STEP_KEYS) || !VALID_PRIORITY_LABELS.has(item.priority_label)) throw schemaError();
    if (!allowedStepIds.has(item.step_id) || !allowedRunbookIds.has(item.runbook_id)) throw citationError();
    const curated = findRunbookStep(item.step_id);
    if (!curated || curated.runbook_id !== item.runbook_id) throw citationError();
    if (seenSteps.has(item.step_id)) throw schemaError();
    seenSteps.add(item.step_id);
    coveredRunbooks.add(item.runbook_id);
    checkString(item.rationale, LIMITS.MAX_RATIONALE_CHARS, true);
    checkIds(item.evidence_ids, validEvidenceIds, LIMITS.MAX_EVIDENCE_IDS, true);
  }
  for (const rbId of allowedRunbookIds) {
    if (!coveredRunbooks.has(rbId)) throw schemaError();
  }
  if (!Array.isArray(response.cross_subsystem_notes) || response.cross_subsystem_notes.length > LIMITS.MAX_NOTES) throw schemaError();
  for (const note of response.cross_subsystem_notes) {
    if (!exactKeys(note, NOTE_KEYS) || !VALID_CONFIDENCE_LEVELS.has(note.confidence)) throw schemaError();
    checkString(note.title, LIMITS.MAX_TITLE_CHARS, true);
    checkString(note.detail, LIMITS.MAX_DETAIL_CHARS, true);
    checkIds(note.evidence_ids, validEvidenceIds, LIMITS.MAX_EVIDENCE_IDS, true);
    checkIds(note.symptom_codes, allowedSymptomCodes, LIMITS.MAX_EVIDENCE_IDS, true);
  }
  if (!Array.isArray(response.uncertainty_and_limits) || response.uncertainty_and_limits.length === 0 ||
      response.uncertainty_and_limits.length > LIMITS.MAX_UNCERTAINTY_ITEMS) throw schemaError();
  response.uncertainty_and_limits.forEach(item => checkString(item, LIMITS.MAX_ITEM_CHARS, true));
  if (Array.isArray(response.approved_source_views) &&
      response.approved_source_views.some(item => typeof item === 'string' && URL_PATTERN.test(item))) throw citationError();
  checkIds(response.approved_source_views, validEvidenceIds, LIMITS.MAX_SOURCE_VIEWS, false);
}

function allProse(response) {
  return [
    response.situation_summary,
    ...response.ordered_steps.map(step => step.rationale),
    ...response.cross_subsystem_notes.flatMap(note => [note.title, note.detail]),
    ...response.uncertainty_and_limits
  ];
}

function checkPolicy(response) {
  for (const raw of allProse(response)) {
    assertNoMalformedMarkers(raw);
    const text = raw.normalize('NFKC').replace(/\s+/g, ' ');
    const safe = text.replace(/\bnot (?:veterinary advice|a diagnosis|a welfare assessment)\b/gi, '');
    checkForbiddenPhrases(safe);
    checkMedicalAndDirectives(safe);
    const hasDomain = [...text.matchAll(DOMAIN_PATTERN)].some(match => match[1].length >= 2 && /[a-z]/i.test(match[1]));
    if (URL_PATTERN.test(text) || hasDomain || SHELL_PATTERN.test(text) || CONFIG_EDIT_PATTERN.test(text) ||
        INVENTED_CAUSE_PATTERN.test(text) || CLINICAL_PATTERN.test(safe) || ACTUATION_PATTERN.test(text)) {
      throw policyError();
    }
  }
}

function stripKnownTokens(value, names, validEvidenceIds) {
  return value.split(/(\{\{q:D-\d+:\d+\}\})/g).map(part => {
    if (/^\{\{q:D-\d+:\d+\}\}$/.test(part)) return part;
    for (const name of names) {
      const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      part = part.replace(new RegExp(`(?<!\\w)${escaped}(?!\\w)`, 'g'), ' ');
    }
    return part
      .replace(/\bD-\d+\b/g, match => (validEvidenceIds.has(match) ? ' ' : match))
      .replace(/\b(?:RB|STEP)-[A-Z]{3}-\d{2}(?:-[A-Z])?\b/g, ' ')
      .replace(/\bSYM_[A-Z0-9_]+\b/g, ' ');
  }).join('');
}

function buildDisplayNames(evidenceMap, knownDisplayNames) {
  const set = new Set(knownDisplayNames);
  for (const entry of evidenceMap.values()) {
    for (const token of [entry.scope_id, entry.source_view.scope_name, ...entry.identities]) {
      if (typeof token === 'string' && token.trim()) set.add(token);
    }
  }
  return [...set]
    .filter(name => !/^\d+$/.test(name.trim()) && !UNIT_NAME.test(name))
    .sort((a, b) => b.length - a.length);
}

function checkRawQuantities(response, names, validEvidenceIds) {
  for (const text of allProse(response)) {
    const remaining = stripKnownTokens(text.replace(/\{\{q:D-\d+:\d+\}\}/g, ' ').replace(/^\s*\d+[.)]\s+/gm, ''), names, validEvidenceIds);
    if (/[\p{Nd}\p{No}\p{Nl}]/u.test(remaining) || SPELLED_QUANTITY.test(remaining)) {
      throw quantityError();
    }
  }
}

function checkQuantities(response, evidenceMap, names, validEvidenceIds) {
  const clean = value => stripKnownTokens(value, names, validEvidenceIds);
  for (const step of response.ordered_steps) {
    verifyNumericFacts({ title: '', detail: clean(step.rationale), evidence_ids: step.evidence_ids }, evidenceMap);
  }
  for (const note of response.cross_subsystem_notes) {
    verifyNumericFacts({ title: clean(note.title), detail: clean(note.detail), evidence_ids: note.evidence_ids }, evidenceMap);
  }
  verifyAllProse({
    answer: clean(response.situation_summary),
    evidence_backed_findings: [
      ...response.ordered_steps.map(step => ({ title: '', detail: clean(step.rationale), evidence_ids: step.evidence_ids })),
      ...response.cross_subsystem_notes.map(note => ({ title: clean(note.title), detail: clean(note.detail), evidence_ids: note.evidence_ids }))
    ],
    missing_limited_evidence: response.uncertainty_and_limits.map(clean),
    manual_questions_checks: [],
    approved_source_views: response.approved_source_views
  }, evidenceMap);
}

function renderTokens(response, evidenceMap, validEvidenceIds) {
  const orderedSteps = response.ordered_steps.map((step, index) => {
    const allowed = new Set(step.evidence_ids), derived = new Set();
    const ctx = { isFinding: true, findingIndex: index, allowFindingCitationDerivation: true, derivedCitationIds: derived };
    const rationale = renderTokensInText(step.rationale, allowed, evidenceMap, validEvidenceIds, ctx);
    return { ...step, rationale, evidence_ids: [...new Set([...step.evidence_ids, ...derived])] };
  });
  const notes = response.cross_subsystem_notes.map((note, index) => {
    const allowed = new Set(note.evidence_ids), derived = new Set();
    const ctx = { isFinding: true, findingIndex: index, allowFindingCitationDerivation: true, derivedCitationIds: derived };
    return {
      ...note,
      title: renderTokensInText(note.title, allowed, evidenceMap, validEvidenceIds, ctx),
      detail: renderTokensInText(note.detail, allowed, evidenceMap, validEvidenceIds, ctx),
      evidence_ids: [...new Set([...note.evidence_ids, ...derived])]
    };
  });
  const topAllowed = new Set([
    ...response.approved_source_views,
    ...orderedSteps.flatMap(step => step.evidence_ids),
    ...notes.flatMap(note => note.evidence_ids)
  ]);
  const render = value => renderTokensInText(value, topAllowed, evidenceMap, validEvidenceIds);
  return {
    situation_summary: render(response.situation_summary),
    ordered_steps: orderedSteps,
    cross_subsystem_notes: notes,
    uncertainty_and_limits: response.uncertainty_and_limits.map(render),
    approved_source_views: [...response.approved_source_views]
  };
}

function expandAndRedact(response) {
  return {
    situation_summary: redactText(response.situation_summary),
    ordered_steps: response.ordered_steps.map(step => {
      const curated = findRunbookStep(step.step_id);
      return {
        step_id: step.step_id,
        runbook_id: curated.runbook_id,
        subsystem: curated.subsystem,
        priority_label: step.priority_label,
        rationale: redactText(step.rationale),
        evidence_ids: [...step.evidence_ids],
        // Server-owned vetted step text: model never authors instructions or URLs.
        title: curated.title,
        instruction: curated.instruction,
        actor: curated.actor,
        in_app_target: curated.in_app_target,
        safety_note: curated.safety_note,
        doc_reference: curated.doc_reference
      };
    }),
    cross_subsystem_notes: response.cross_subsystem_notes.map(note => ({
      title: redactText(note.title),
      detail: redactText(note.detail),
      evidence_ids: [...note.evidence_ids],
      symptom_codes: [...note.symptom_codes],
      confidence: note.confidence
    })),
    uncertainty_and_limits: response.uncertainty_and_limits.map(redactText),
    approved_source_views: [...response.approved_source_views]
  };
}

function validateTroubleshooterResponse(responseJson, {
  validEvidenceIds,
  allowedStepIds,
  allowedRunbookIds,
  allowedSymptomCodes,
  evidenceMap,
  knownDisplayNames
}) {
  const checks = { validEvidenceIds, allowedStepIds, allowedRunbookIds, allowedSymptomCodes };
  const names = buildDisplayNames(evidenceMap, knownDisplayNames);
  checkShape(responseJson, checks);
  const original = responseJson;
  const normalized = {
    situation_summary: responseJson.situation_summary.normalize('NFKC'),
    ordered_steps: responseJson.ordered_steps.map(step => ({ ...step, rationale: step.rationale.normalize('NFKC') })),
    cross_subsystem_notes: responseJson.cross_subsystem_notes.map(note => ({
      ...note,
      title: note.title.normalize('NFKC'),
      detail: note.detail.normalize('NFKC')
    })),
    uncertainty_and_limits: responseJson.uncertainty_and_limits.map(item => item.normalize('NFKC')),
    approved_source_views: [...responseJson.approved_source_views]
  };
  checkPolicy(normalized);
  checkRawQuantities(original, names, validEvidenceIds);
  checkRawQuantities(normalized, names, validEvidenceIds);
  checkQuantities(normalized, evidenceMap, names, validEvidenceIds);
  const rendered = renderTokens(normalized, evidenceMap, validEvidenceIds);
  checkShape(rendered, checks);
  checkPolicy(rendered);
  checkQuantities(rendered, evidenceMap, names, validEvidenceIds);
  return expandAndRedact(rendered);
}

module.exports = {
  TROUBLESHOOTER_SCHEMA_VERSION,
  TROUBLESHOOTER_PROMPT_VERSION,
  buildTroubleshooterJsonSchema,
  validateTroubleshooterResponse
};
