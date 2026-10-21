'use strict';

const { ERROR_CODES } = require('./constants');
const { attachRejection } = require('./rejection');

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

function validateResponseEnvelope(responseJson, validEvidenceIdsSet) {
  if (!responseJson || typeof responseJson !== 'object' || Array.isArray(responseJson)) {
    throw schemaError('Response must be a structured JSON object.');
  }

  if (!(validEvidenceIdsSet instanceof Set)) {
    throw schemaError('A valid evidence ID set is required for response validation.');
  }
}

function validateAnswerField(answer) {
  if (typeof answer !== 'string' || !answer.trim()) {
    throw schemaError('Field "answer" must be a non-empty string.');
  }
  if (answer.length > LIMITS_POLICY.MAX_ANSWER_CHARS) {
    throw schemaError(`Field "answer" exceeds maximum limit of ${LIMITS_POLICY.MAX_ANSWER_CHARS} characters.`);
  }
}

function validateTopLevelArrays(responseJson) {
  if (!Array.isArray(responseJson.evidence_backed_findings)) {
    throw schemaError('Field "evidence_backed_findings" must be an array.');
  }
  if (responseJson.evidence_backed_findings.length > LIMITS_POLICY.MAX_FINDINGS) {
    throw schemaError(`Field "evidence_backed_findings" exceeds maximum limit of ${LIMITS_POLICY.MAX_FINDINGS} items.`);
  }

  if (!Array.isArray(responseJson.missing_limited_evidence)) {
    throw schemaError('Field "missing_limited_evidence" must be an array.');
  }
  if (responseJson.missing_limited_evidence.length > LIMITS_POLICY.MAX_ARRAY_ITEMS) {
    throw schemaError(`Field "missing_limited_evidence" exceeds maximum limit of ${LIMITS_POLICY.MAX_ARRAY_ITEMS} items.`);
  }

  if (!Array.isArray(responseJson.manual_questions_checks)) {
    throw schemaError('Field "manual_questions_checks" must be an array.');
  }
  if (responseJson.manual_questions_checks.length > LIMITS_POLICY.MAX_ARRAY_ITEMS) {
    throw schemaError(`Field "manual_questions_checks" exceeds maximum limit of ${LIMITS_POLICY.MAX_ARRAY_ITEMS} items.`);
  }

  if (!Array.isArray(responseJson.approved_source_views)) {
    throw schemaError('Field "approved_source_views" must be an array.');
  }
  if (responseJson.approved_source_views.length > LIMITS_POLICY.MAX_ARRAY_ITEMS) {
    throw schemaError(`Field "approved_source_views" exceeds maximum limit of ${LIMITS_POLICY.MAX_ARRAY_ITEMS} items.`);
  }
}

function validateStringArrayItems(items, fieldName) {
  for (const item of items) {
    if (typeof item !== 'string') {
      throw schemaError(`Items in "${fieldName}" must be strings.`);
    }
    if (item.length > LIMITS_POLICY.MAX_ITEM_CHARS) {
      throw schemaError(`Item in "${fieldName}" exceeds limit of ${LIMITS_POLICY.MAX_ITEM_CHARS} characters.`);
    }
  }
}

function validateTopLevelSchema(responseJson) {
  validateAnswerField(responseJson.answer);
  validateTopLevelArrays(responseJson);

  const topKeys = Object.keys(responseJson);
  if (topKeys.length !== 5 || !topKeys.every(k => EXPECTED_TOP_KEYS.has(k))) {
    throw schemaError('Response must contain exactly the 5 schema-defined top-level keys.');
  }

  validateStringArrayItems(responseJson.missing_limited_evidence, 'missing_limited_evidence');
  validateStringArrayItems(responseJson.manual_questions_checks, 'manual_questions_checks');
}

function validateApprovedSourceViews(approvedSourceViews, validEvidenceIdsSet) {
  for (const item of approvedSourceViews) {
    if (typeof item !== 'string') {
      throw schemaError('Items in "approved_source_views" must be strings.');
    }
    if (!item.trim() || item.length > LIMITS_POLICY.MAX_EVIDENCE_ID_CHARS) {
      throw schemaError('Items in "approved_source_views" must be non-empty strings within size limits.');
    }
    // Must be a valid evidence ID string from validEvidenceIdsSet, NOT a label or URL
    if (!validEvidenceIdsSet.has(item)) {
      throw citationError(`Approved source view "${item}" is not a valid evidence ID in pinned evidence set.`, item);
    }
  }
}

function validateFindingShape(f, i) {
  if (!f || typeof f !== 'object' || Array.isArray(f)) {
    throw schemaError(`Finding at index ${i} must be an object.`);
  }

  const fKeys = Object.keys(f);
  if (fKeys.length !== 5 || !fKeys.every(k => EXPECTED_FINDING_KEYS.has(k))) {
    throw schemaError(`Finding at index ${i} must contain exactly the 5 schema-defined keys.`);
  }

  if (typeof f.title !== 'string' || !f.title.trim()) {
    throw schemaError(`Finding at index ${i} missing valid "title".`);
  }
  if (f.title.length > LIMITS_POLICY.MAX_TITLE_CHARS) {
    throw schemaError(`Finding at index ${i} title exceeds limit of ${LIMITS_POLICY.MAX_TITLE_CHARS} characters.`);
  }

  if (typeof f.detail !== 'string' || !f.detail.trim()) {
    throw schemaError(`Finding at index ${i} missing valid "detail".`);
  }
  if (f.detail.length > LIMITS_POLICY.MAX_DETAIL_CHARS) {
    throw schemaError(`Finding at index ${i} detail exceeds limit of ${LIMITS_POLICY.MAX_DETAIL_CHARS} characters.`);
  }

  if (!Array.isArray(f.evidence_ids)) {
    throw schemaError(`Finding at index ${i} field "evidence_ids" must be an array.`);
  }

  if (f.evidence_ids.length === 0) {
    throw citationError(`Finding at index ${i} must cite at least one non-empty evidence ID.`);
  }
  if (f.evidence_ids.length > LIMITS_POLICY.MAX_EVIDENCE_IDS_PER_FINDING) {
    throw schemaError(`Finding at index ${i} exceeds citation limit of ${LIMITS_POLICY.MAX_EVIDENCE_IDS_PER_FINDING} IDs.`);
  }

  if (!VALID_REVIEW_ORDERS.has(f.review_order)) {
    throw schemaError(`Finding at index ${i} has invalid review_order: ${f.review_order}`);
  }

  if (!VALID_CONFIDENCE_LEVELS.has(f.confidence)) {
    throw schemaError(`Finding at index ${i} has invalid confidence: ${f.confidence}`);
  }
}

function validateFindingEvidenceIds(f, i, validEvidenceIdsSet) {
  for (const evId of f.evidence_ids) {
    if (typeof evId !== 'string' || !evId.trim() || evId.length > LIMITS_POLICY.MAX_EVIDENCE_ID_CHARS) {
      throw citationError(`Finding at index ${i} contains non-string evidence ID.`);
    }
    if (!validEvidenceIdsSet.has(evId)) {
      throw citationError(`Evidence ID "${evId}" cited in finding "${f.title}" is not in pinned evidence set.`, evId);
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
  LIMITS_POLICY,
  schemaError,
  validateResponseEnvelope,
  validateTopLevelSchema,
  validateApprovedSourceViews,
  validateFindingStructure
};
