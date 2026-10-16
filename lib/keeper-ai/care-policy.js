'use strict';

const MEDICAL_QUESTION = /\b(?:diagnos(?:e|is)|disease|sick|illness|injur(?:y|ed)|wound|bleed(?:ing)?|gasp(?:ing)?|emergency|triage|treat(?:ment)?|medicat(?:e|ion)|dosage|dose|dehydrat(?:ed|ion)|letharg(?:ic|y)|breathing|appetite|pain|prescrib(?:e|ing))\b/i;
const NEGATIVE_INSTRUCTION = /\b(?:do not|don't|without|no)\s+(?:diagnos(?:e|is)|(?:recommend\s+)?treat(?:ment)?|(?:give\s+)?veterinary advice)\b/gi;

function isClinicalQuestion(question) {
  const text = String(question).replace(NEGATIVE_INSTRUCTION, '');
  return MEDICAL_QUESTION.test(text);
}
function medicalResponse() {
  return { answer: 'Gaia Terrarium Tracker provides environmental monitoring support, not veterinary advice. Contact a qualified reptile or amphibian veterinarian for this concern.',
    evidence_backed_findings: [], missing_limited_evidence: ['Environmental records cannot establish an animal-care or clinical conclusion.'],
    manual_questions_checks: [], approved_source_views: [] };
}
function noEvidenceResponse() {
  return { answer: 'No selected report evidence is available for this review. Include report sections and prepare a new review.',
    evidence_backed_findings: [], missing_limited_evidence: ['No selected evidence is available.'], manual_questions_checks: [], approved_source_views: [] };
}
function controlledResponseMatches(response, kind) {
  const expected = kind === 'medical' ? medicalResponse() : noEvidenceResponse();
  return Object.keys(expected).every(key => JSON.stringify(response[key]) === JSON.stringify(expected[key]));
}

module.exports = { isClinicalQuestion, medicalResponse, noEvidenceResponse, controlledResponseMatches };
