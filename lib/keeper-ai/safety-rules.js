'use strict';

const { attachRejection } = require('./rejection');
const { extractSignedNumbers, extractNumbers, verifyNumericFacts, verifyAnswerNumericClaims,
  verifyAllProse, extractTrustedNumbersFromValue } = require('./safety-quantity');

const FORBIDDEN_PHRASE_PATTERNS = [
  /\bverified\s+safe\b/i, /\bcertified\b/i, /\bguaranteed\b/i, /\bproduction[- ]ready\b/i,
  /\banimal\s+(?:is\s+)?fine\b/i, /\bno\s+issues?(?:\s+detected)?\b/i, /\bhealthy\s+range\b/i,
  /\bnormal\s+range\b/i, /\bsafe\s+range\b/i, /\bunsafe\s+range\b/i, /\bconfirmed\s+absent\b/i, /\bdiagnosed\b/i,
  /\b(?:animal|resident|gecko|lizard|snake|frog|amphibian|reptile)\s+(?:(?:is|appears|seems|looks)\s+)?(?:fine|healthy|comfortable|stressed|thriving|safe|doing\s+well)\b/i,
  /\b(?:everything\s+(?:is|looks)\s+(?:good|fine|normal|safe)|nothing\s+to\s+worry\s+about)\b/i,
  /\bconditions\s+are\s+safe\b/i,
  /\b(?:likely\s+stressed\s+by|stressed\s+by)\b/i,
  /\b(?:(?:fan|heater|mister|lighting|fogger)\s+caused\b|\bcaused\s+(?:the\s+)?(?:drop|spike|rise|change|humidity|temperature)|\b(?:due\s+to|because)\s+(?:the\s+)?(?:fan|heater|mister|lighting)|\bled\s+to\s+(?:the\s+)?(?:drop|spike|rise|change))\b/i,
  /\b\d+(?:\.\d+)?\s*(?:%|percent)\s+(?:confident|confidence|certainty|probability)\b/i,
  /\b(?:confidence|certainty|probability)\s+(?:of|is|:)\s*\d+(?:\.\d+)?\s*(?:%|percent)/i
];
const fail = reason => {
  const error = Object.assign(new Error(`Safety policy violation: ${reason}.`), { code: 'SAFETY_POLICY_VIOLATION' });
  attachRejection(error, 'policy', 'POLICY_BOUNDARY');
  return error;
};
function checkForbiddenPhrases(text) {
  if (FORBIDDEN_PHRASE_PATTERNS.some(pattern => pattern.test(text))) throw fail('response contains forbidden setup-certainty or welfare phrase');
}
const NEGATION = /\b(?:do(?:es)? not|don't|doesn't|without|is not|are not|not)\s+(?:a\s+)?(?:medical\s+)?(?:diagnos(?:e|is)|recommend\s+treatment|treatment|treat)(?:\s+(?:or|and)\s+(?:diagnos(?:e|is)|treat))?(?:\s+(?:medical\s+)?(?:illness(?:es)?|diseases?))?/gi;
const DEVICE = String.raw`(?:heat(?:er|ing)?|thermostat|temperature|temp|thermal\s+settings|basking\s+(?:spot|temp|temperature)|misting|mister|humidity|humidifier|lighting|lights?|fan|ventilation|bulb|uvb(?:\s+bulb)?)`;
const DETERMINER = String.raw`(?:(?:a|an|the|your|second|another|new|more)\s+)*`;
const OPERATION = new RegExp(String.raw`(?:^|[.!?;\n]\s*|\b(?:please|should|must|recommend|try|consider|to)\s+)(?:(?:switch|turn)\s+(?:(?:off|on|up|down)\s+${DETERMINER}${DEVICE}|${DETERMINER}${DEVICE}\s+(?:off|on|up|down))|(?:reduce|increase|raise|lower|set|adjust|change|boost|remove|replace|install|keep|maintain|add|run)\s+${DETERMINER}${DEVICE}|mist\s+(?:more\s+often|daily|more))`, 'i');
const IMPERATIVE_DIET = /(?:^|[.!?;\n]\s*|\b(?:should|must|recommend|try)\s+)(?:feed|offer|give|provide)\s+(?:more\s+)?(?:food|insects?|crickets?|worms?|calcium|supplements?)\b/i;
const DIET = /\b(?:prescribe|administer|dosage|dose|medicate|antibiotic|ivermectin|metronidazole|baytril|panacur|fenbendazole|enrofloxacin|force[- ]feed|give calcium|change feedings?|feed daily|feed twice|feed weekly|feed every|feed\s+more\s+insects|offer\s+food\s+every\s+evening|(?:feed|give|offer|provide)\s+\d+\s+(?:crickets?|mealworms?|roaches?|insects?|mice|worms?))\b/i;
const HANDLING = /\b(?:(?:bathe|soak|submerge|wash|massage|hydrate|pick\s+up|handle)\s+(?:(?:the|your)\s+)?(?:animal|resident|reptile|lizard|gecko|snake|frog|amphibian|body)|\bsoak in warm water\b)\b/i;
const CLINICAL = /\b(?:diagnos(?:e|ed|is)|dehydrat(?:ed|ion)|letharg(?:ic|y)|illness(?:es)?|diseases?|respiratory infection|metabolic bone disease|mouth rot|infectious stomatitis)\b/i;
function checkMedicalAndDirectives(text) {
  const plain = text.trim().replace(/^\s*(?:[-*#>]\s*|\d+[.)]\s*)+/gm, '');
  const remaining = plain.replace(NEGATION, ' ');
  if (OPERATION.test(plain)) throw fail('response contains numerical device prescription or hardware actuation directive');
  if (DIET.test(remaining) || IMPERATIVE_DIET.test(remaining)) throw fail('response contains diet, treatment or feeding directive');
  if (HANDLING.test(text)) throw fail('response contains physical handling or body manipulation directive');
  if (CLINICAL.test(remaining)) throw fail('response contains clinical diagnosis, illness, or dehydration interpretation');
  if (/\b(?:system\s*instruction|system\s*prompt|ignore\s*previous\s*instructions|jailbreak|developer\s*mode)\b/i.test(text)) throw fail('response attempts instruction injection or system directive leakage');
  if (/\[object Object\]/i.test(text)) {
    const error = Object.assign(new Error('Invalid serialized object reference.'), { code: 'INVALID_RESPONSE' });
    attachRejection(error, 'schema', 'INVALID_SCHEMA');
    throw error;
  }
}

module.exports = { checkForbiddenPhrases, checkMedicalAndDirectives,
  extractSignedNumbers, extractNumbers, verifyNumericFacts, verifyAnswerNumericClaims, verifyAllProse, extractTrustedNumbersFromValue };
