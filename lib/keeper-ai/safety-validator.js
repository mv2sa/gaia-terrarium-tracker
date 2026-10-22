'use strict';

const { ERROR_CODES } = require('./constants');
const { attachRejection } = require('./rejection');
const { redactText } = require('./redaction');
const {
  checkForbiddenPhrases,
  checkMedicalAndDirectives,
  verifyNumericFacts,
  verifyAllProse
} = require('./safety-rules');
const { isClinicalQuestion, controlledResponseMatches } = require('./care-policy');
const {
  VALID_REVIEW_ORDERS,
  VALID_CONFIDENCE_LEVELS,
  LIMITS_POLICY,
  schemaError,
  validateResponseEnvelope,
  validateTopLevelSchema,
  validateApprovedSourceViews,
  validateFindingStructure
} = require('./safety-schema');
const { validateAndRenderTokens, assertNoMalformedMarkers } = require('./scalar-inventory');

function validateExpandedCharCaps(rendered) {
  if (rendered.answer.length > LIMITS_POLICY.MAX_ANSWER_CHARS) {
    throw schemaError(`Field "answer" exceeds maximum limit of ${LIMITS_POLICY.MAX_ANSWER_CHARS} characters.`);
  }
  for (let i = 0; i < rendered.evidence_backed_findings.length; i++) {
    const f = rendered.evidence_backed_findings[i];
    if (f.title.length > LIMITS_POLICY.MAX_TITLE_CHARS) {
      throw schemaError(`Finding at index ${i} title exceeds limit of ${LIMITS_POLICY.MAX_TITLE_CHARS} characters.`);
    }
    if (f.detail.length > LIMITS_POLICY.MAX_DETAIL_CHARS) {
      throw schemaError(`Finding at index ${i} detail exceeds limit of ${LIMITS_POLICY.MAX_DETAIL_CHARS} characters.`);
    }
  }
  for (const item of rendered.missing_limited_evidence) {
    if (item.length > LIMITS_POLICY.MAX_ITEM_CHARS) {
      throw schemaError(`Item in "missing_limited_evidence" exceeds limit of ${LIMITS_POLICY.MAX_ITEM_CHARS} characters.`);
    }
  }
  for (const item of rendered.manual_questions_checks) {
    if (item.length > LIMITS_POLICY.MAX_ITEM_CHARS) {
      throw schemaError(`Item in "manual_questions_checks" exceeds limit of ${LIMITS_POLICY.MAX_ITEM_CHARS} characters.`);
    }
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
    validateFindingStructure(responseJson.evidence_backed_findings[i], i, validEvidenceIdsSet);
  }

  assertNoMalformedMarkers(responseJson.answer);
  for (let i = 0; i < responseJson.evidence_backed_findings.length; i++) {
    assertNoMalformedMarkers(responseJson.evidence_backed_findings[i].title);
    assertNoMalformedMarkers(responseJson.evidence_backed_findings[i].detail);
  }
  for (const item of responseJson.missing_limited_evidence) assertNoMalformedMarkers(item);
  for (const item of responseJson.manual_questions_checks) assertNoMalformedMarkers(item);

  // Content safety & policy verification on RAW response BEFORE render
  validateRawContentSafety(responseJson);

  // Numeric claim verification for answer and prose on RAW response BEFORE render
  if (evidenceMap) {
    for (let i = 0; i < responseJson.evidence_backed_findings.length; i++) {
      verifyNumericFacts(responseJson.evidence_backed_findings[i], evidenceMap, question);
    }
    verifyAllProse(responseJson, evidenceMap);
  }

  // Token validation & deterministic rendering into canonical literals
  const renderedResponse = validateAndRenderTokens(
    responseJson,
    validEvidenceIdsSet,
    evidenceMap
  );

  // Enforce expanded character caps AFTER render (no partial answer publication)
  validateExpandedCharCaps(renderedResponse);

  // Token-derived finding citations are normalized only after exact token resolution; recheck
  // the normalized arrays against the existing finding schema limits before publication.
  for (let i = 0; i < renderedResponse.evidence_backed_findings.length; i++) {
    validateFindingStructure(renderedResponse.evidence_backed_findings[i], i, validEvidenceIdsSet);
  }

  // Content safety & policy verification on RENDERED response AFTER render
  validateRawContentSafety(renderedResponse);

  // Exact numeric guard on RENDERED response AFTER render
  if (evidenceMap) {
    for (let i = 0; i < renderedResponse.evidence_backed_findings.length; i++) {
      verifyNumericFacts(renderedResponse.evidence_backed_findings[i], evidenceMap, question);
    }
    verifyAllProse(renderedResponse, evidenceMap);
  }

  // Clean and redact PII/credentials
  return sanitizeResponse(renderedResponse);
}

module.exports = {
  validateModelResponse,
  VALID_REVIEW_ORDERS,
  VALID_CONFIDENCE_LEVELS
};
