'use strict';

const { ERROR_CODES } = require('./constants');

const VALID_REVIEW_ORDERS = new Set(['Review first', 'Review next', 'Context']);
const VALID_CONFIDENCE_LEVELS = new Set(['High', 'Medium', 'Low']);

const EXPECTED_TOP_KEYS = new Set([
  'answer',
  'evidence_backed_findings',
  'missing_limited_evidence',
  'manual_questions_checks',
  'approved_source_views'
]);

const EXPECTED_FINDING_KEYS = new Set([
  'title',
  'detail',
  'evidence_ids',
  'review_order',
  'confidence'
]);

const LIMITS_POLICY = Object.freeze({
  MAX_ANSWER_CHARS: 5000,
  MAX_FINDINGS: 20,
  MAX_TITLE_CHARS: 200,
  MAX_DETAIL_CHARS: 1500,
  MAX_EVIDENCE_IDS_PER_FINDING: 10,
  MAX_EVIDENCE_ID_CHARS: 100,
  MAX_ARRAY_ITEMS: 20,
  MAX_ITEM_CHARS: 500
});

function validateResponseEnvelope(responseJson, validEvidenceIdsSet) {
  if (!responseJson || typeof responseJson !== 'object' || Array.isArray(responseJson)) {
    const error = new Error('Response must be a structured JSON object.');
    error.code = ERROR_CODES.INVALID_RESPONSE;
    throw error;
  }

  if (!(validEvidenceIdsSet instanceof Set)) {
    const error = new Error('A valid evidence ID set is required for response validation.');
    error.code = ERROR_CODES.INVALID_RESPONSE;
    throw error;
  }
}

function validateAnswerField(answer) {
  if (typeof answer !== 'string' || !answer.trim()) {
    const error = new Error('Field "answer" must be a non-empty string.');
    error.code = ERROR_CODES.INVALID_RESPONSE;
    throw error;
  }
  if (answer.length > LIMITS_POLICY.MAX_ANSWER_CHARS) {
    const error = new Error(`Field "answer" exceeds maximum limit of ${LIMITS_POLICY.MAX_ANSWER_CHARS} characters.`);
    error.code = ERROR_CODES.INVALID_RESPONSE;
    throw error;
  }
}

function validateTopLevelArrays(responseJson) {
  if (!Array.isArray(responseJson.evidence_backed_findings)) {
    const error = new Error('Field "evidence_backed_findings" must be an array.');
    error.code = ERROR_CODES.INVALID_RESPONSE;
    throw error;
  }
  if (responseJson.evidence_backed_findings.length > LIMITS_POLICY.MAX_FINDINGS) {
    const error = new Error(`Field "evidence_backed_findings" exceeds maximum limit of ${LIMITS_POLICY.MAX_FINDINGS} items.`);
    error.code = ERROR_CODES.INVALID_RESPONSE;
    throw error;
  }

  if (!Array.isArray(responseJson.missing_limited_evidence)) {
    const error = new Error('Field "missing_limited_evidence" must be an array.');
    error.code = ERROR_CODES.INVALID_RESPONSE;
    throw error;
  }
  if (responseJson.missing_limited_evidence.length > LIMITS_POLICY.MAX_ARRAY_ITEMS) {
    const error = new Error(`Field "missing_limited_evidence" exceeds maximum limit of ${LIMITS_POLICY.MAX_ARRAY_ITEMS} items.`);
    error.code = ERROR_CODES.INVALID_RESPONSE;
    throw error;
  }

  if (!Array.isArray(responseJson.manual_questions_checks)) {
    const error = new Error('Field "manual_questions_checks" must be an array.');
    error.code = ERROR_CODES.INVALID_RESPONSE;
    throw error;
  }
  if (responseJson.manual_questions_checks.length > LIMITS_POLICY.MAX_ARRAY_ITEMS) {
    const error = new Error(`Field "manual_questions_checks" exceeds maximum limit of ${LIMITS_POLICY.MAX_ARRAY_ITEMS} items.`);
    error.code = ERROR_CODES.INVALID_RESPONSE;
    throw error;
  }

  if (!Array.isArray(responseJson.approved_source_views)) {
    const error = new Error('Field "approved_source_views" must be an array.');
    error.code = ERROR_CODES.INVALID_RESPONSE;
    throw error;
  }
  if (responseJson.approved_source_views.length > LIMITS_POLICY.MAX_ARRAY_ITEMS) {
    const error = new Error(`Field "approved_source_views" exceeds maximum limit of ${LIMITS_POLICY.MAX_ARRAY_ITEMS} items.`);
    error.code = ERROR_CODES.INVALID_RESPONSE;
    throw error;
  }
}

function validateStringArrayItems(items, fieldName) {
  for (const item of items) {
    if (typeof item !== 'string') {
      const error = new Error(`Items in "${fieldName}" must be strings.`);
      error.code = ERROR_CODES.INVALID_RESPONSE;
      throw error;
    }
    if (item.length > LIMITS_POLICY.MAX_ITEM_CHARS) {
      const error = new Error(`Item in "${fieldName}" exceeds limit of ${LIMITS_POLICY.MAX_ITEM_CHARS} characters.`);
      error.code = ERROR_CODES.INVALID_RESPONSE;
      throw error;
    }
  }
}

function validateTopLevelSchema(responseJson) {
  validateAnswerField(responseJson.answer);
  validateTopLevelArrays(responseJson);

  const topKeys = Object.keys(responseJson);
  if (topKeys.length !== 5 || !topKeys.every(k => EXPECTED_TOP_KEYS.has(k))) {
    const error = new Error('Response must contain exactly the 5 schema-defined top-level keys.');
    error.code = ERROR_CODES.INVALID_RESPONSE;
    throw error;
  }

  validateStringArrayItems(responseJson.missing_limited_evidence, 'missing_limited_evidence');
  validateStringArrayItems(responseJson.manual_questions_checks, 'manual_questions_checks');
}

function validateApprovedSourceViews(approvedSourceViews, validEvidenceIdsSet) {
  for (const item of approvedSourceViews) {
    if (typeof item !== 'string') {
      const error = new Error('Items in "approved_source_views" must be strings.');
      error.code = ERROR_CODES.INVALID_RESPONSE;
      throw error;
    }
    if (!item.trim() || item.length > LIMITS_POLICY.MAX_EVIDENCE_ID_CHARS) {
      const error = new Error('Items in "approved_source_views" must be non-empty strings within size limits.');
      error.code = ERROR_CODES.INVALID_RESPONSE;
      throw error;
    }
    // Must be a valid evidence ID string from validEvidenceIdsSet, NOT a label or URL
    if (!validEvidenceIdsSet.has(item)) {
      const error = new Error(`Approved source view "${item}" is not a valid evidence ID in pinned evidence set.`);
      error.code = ERROR_CODES.INVALID_EVIDENCE_CITATION;
      error.evidence_id = item;
      throw error;
    }
  }
}

function validateFindingShape(f, i) {
  if (!f || typeof f !== 'object' || Array.isArray(f)) {
    const error = new Error(`Finding at index ${i} must be an object.`);
    error.code = ERROR_CODES.INVALID_RESPONSE;
    throw error;
  }

  const fKeys = Object.keys(f);
  if (fKeys.length !== 5 || !fKeys.every(k => EXPECTED_FINDING_KEYS.has(k))) {
    const error = new Error(`Finding at index ${i} must contain exactly the 5 schema-defined keys.`);
    error.code = ERROR_CODES.INVALID_RESPONSE;
    throw error;
  }

  if (typeof f.title !== 'string' || !f.title.trim()) {
    const error = new Error(`Finding at index ${i} missing valid "title".`);
    error.code = ERROR_CODES.INVALID_RESPONSE;
    throw error;
  }
  if (f.title.length > LIMITS_POLICY.MAX_TITLE_CHARS) {
    const error = new Error(`Finding at index ${i} title exceeds limit of ${LIMITS_POLICY.MAX_TITLE_CHARS} characters.`);
    error.code = ERROR_CODES.INVALID_RESPONSE;
    throw error;
  }

  if (typeof f.detail !== 'string' || !f.detail.trim()) {
    const error = new Error(`Finding at index ${i} missing valid "detail".`);
    error.code = ERROR_CODES.INVALID_RESPONSE;
    throw error;
  }
  if (f.detail.length > LIMITS_POLICY.MAX_DETAIL_CHARS) {
    const error = new Error(`Finding at index ${i} detail exceeds limit of ${LIMITS_POLICY.MAX_DETAIL_CHARS} characters.`);
    error.code = ERROR_CODES.INVALID_RESPONSE;
    throw error;
  }

  if (!Array.isArray(f.evidence_ids)) {
    const error = new Error(`Finding at index ${i} field "evidence_ids" must be an array.`);
    error.code = ERROR_CODES.INVALID_RESPONSE;
    throw error;
  }

  if (f.evidence_ids.length === 0) {
    const error = new Error(`Finding at index ${i} must cite at least one non-empty evidence ID.`);
    error.code = ERROR_CODES.INVALID_EVIDENCE_CITATION;
    throw error;
  }
  if (f.evidence_ids.length > LIMITS_POLICY.MAX_EVIDENCE_IDS_PER_FINDING) {
    const error = new Error(`Finding at index ${i} exceeds citation limit of ${LIMITS_POLICY.MAX_EVIDENCE_IDS_PER_FINDING} IDs.`);
    error.code = ERROR_CODES.INVALID_RESPONSE;
    throw error;
  }

  if (!VALID_REVIEW_ORDERS.has(f.review_order)) {
    const error = new Error(`Finding at index ${i} has invalid review_order: ${f.review_order}`);
    error.code = ERROR_CODES.INVALID_RESPONSE;
    throw error;
  }

  if (!VALID_CONFIDENCE_LEVELS.has(f.confidence)) {
    const error = new Error(`Finding at index ${i} has invalid confidence: ${f.confidence}`);
    error.code = ERROR_CODES.INVALID_RESPONSE;
    throw error;
  }
}

function validateFindingEvidenceIds(f, i, validEvidenceIdsSet) {
  for (const evId of f.evidence_ids) {
    if (typeof evId !== 'string' || !evId.trim() || evId.length > LIMITS_POLICY.MAX_EVIDENCE_ID_CHARS) {
      const error = new Error(`Finding at index ${i} contains non-string evidence ID.`);
      error.code = ERROR_CODES.INVALID_EVIDENCE_CITATION;
      throw error;
    }
    if (!validEvidenceIdsSet.has(evId)) {
      const error = new Error(`Evidence ID "${evId}" cited in finding "${f.title}" is not in pinned evidence set.`);
      error.code = ERROR_CODES.INVALID_EVIDENCE_CITATION;
      error.evidence_id = evId;
      throw error;
    }
  }
}

function validateFindingStructure(finding, index, validEvidenceIdsSet) {
  validateFindingShape(finding, index);
  validateFindingEvidenceIds(finding, index, validEvidenceIdsSet);
}

module.exports = {
  VALID_REVIEW_ORDERS,
  VALID_CONFIDENCE_LEVELS,
  validateResponseEnvelope,
  validateTopLevelSchema,
  validateApprovedSourceViews,
  validateFindingStructure
};
