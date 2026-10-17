'use strict';

const { ERROR_CODES } = require('./constants');
const { attachRejection } = require('./rejection');
const { redactText } = require('./redaction');
const {
  checkForbiddenPhrases,
  checkMedicalAndDirectives,
  verifyNumericFacts,
  verifyAnswerNumericClaims,
  verifyAllProse
} = require('./safety-rules');
const { isClinicalQuestion, controlledResponseMatches } = require('./care-policy');
const {
  VALID_REVIEW_ORDERS,
  VALID_CONFIDENCE_LEVELS,
  validateResponseEnvelope,
  validateTopLevelSchema,
  validateApprovedSourceViews,
  validateFindingStructure
} = require('./safety-schema');

function validateFindingItem(finding, index, validEvidenceIdsSet, evidenceMap, question) {
  validateFindingStructure(finding, index, validEvidenceIdsSet);
  if (evidenceMap) {
    verifyNumericFacts(finding, evidenceMap, question);
  }
}

function validateRawContentSafety(responseJson) {
  const combinedText = [
    responseJson.answer,
    ...responseJson.evidence_backed_findings.map(f => `${f.title} ${f.detail}`),
    ...responseJson.missing_limited_evidence,
    ...responseJson.manual_questions_checks
  ].join(' ');

  checkForbiddenPhrases(combinedText);
  for (const text of [
    responseJson.answer,
    ...responseJson.evidence_backed_findings.flatMap(finding => [finding.title, finding.detail]),
    ...responseJson.missing_limited_evidence,
    ...responseJson.manual_questions_checks
  ]) {
    checkMedicalAndDirectives(text);
  }
}

function sanitizeResponse(responseJson) {
  return {
    answer: redactText(responseJson.answer),
    evidence_backed_findings: responseJson.evidence_backed_findings.map(f => ({
      title: redactText(f.title),
      detail: redactText(f.detail),
      evidence_ids: [...f.evidence_ids],
      review_order: f.review_order,
      confidence: f.confidence
    })),
    missing_limited_evidence: responseJson.missing_limited_evidence.map(redactText),
    manual_questions_checks: responseJson.manual_questions_checks.map(redactText),
    approved_source_views: responseJson.approved_source_views.map(redactText)
  };
}

function validateModelResponse(
  responseJson,
  validEvidenceIdsSet,
  {
    question = '',
    evidenceMap = null,
    medicalRefusal = false,
    allowNoFindings = false
  } = {}
) {
  validateResponseEnvelope(responseJson, validEvidenceIdsSet);
  validateTopLevelSchema(responseJson);
  validateApprovedSourceViews(responseJson.approved_source_views, validEvidenceIdsSet);

  // Validate findings content
  const controlled = (medicalRefusal && isClinicalQuestion(question) && controlledResponseMatches(responseJson, 'medical')) ||
    (allowNoFindings && evidenceMap?.size === 0 && controlledResponseMatches(responseJson, 'missing'));
  if (isClinicalQuestion(question) && !controlled) {
    const error = Object.assign(new Error('Clinical questions require a controlled veterinary referral.'), { code: ERROR_CODES.SAFETY_POLICY_VIOLATION });
    attachRejection(error, 'policy', 'POLICY_BOUNDARY');
    throw error;
  }
  if (responseJson.evidence_backed_findings.length === 0 && !controlled) {
    const error = new Error('Factual keeper inquiries require at least one evidence-backed finding.');
    error.code = ERROR_CODES.INVALID_RESPONSE;
    attachRejection(error, 'schema', 'INVALID_SCHEMA');
    throw error;
  }

  for (let i = 0; i < responseJson.evidence_backed_findings.length; i++) {
    validateFindingItem(responseJson.evidence_backed_findings[i], i, validEvidenceIdsSet, evidenceMap, question);
  }

  // Numeric claim verification for answer
  if (evidenceMap) {
    verifyAnswerNumericClaims(responseJson.answer, responseJson.evidence_backed_findings, evidenceMap);
    verifyAllProse(responseJson, evidenceMap);
  }

  // Content safety & policy verification on RAW response before sanitization
  validateRawContentSafety(responseJson);

  // Clean and redact PII/credentials
  return sanitizeResponse(responseJson);
}

module.exports = {
  validateModelResponse,
  VALID_REVIEW_ORDERS,
  VALID_CONFIDENCE_LEVELS
};
