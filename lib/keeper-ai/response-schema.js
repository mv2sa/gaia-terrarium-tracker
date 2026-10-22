'use strict';

function buildEvidenceIdItem(validEvidenceIds) {
  if (Array.isArray(validEvidenceIds) && validEvidenceIds.length > 0) {
    const uniqueIds = Array.from(new Set(validEvidenceIds.filter(id => typeof id === 'string' && id.trim())));
    if (uniqueIds.length > 0) {
      return { type: 'string', enum: uniqueIds };
    }
  }
  return { type: 'string' };
}

function buildResponseJsonSchema(validEvidenceIds = []) {
  const evidenceIdItem = buildEvidenceIdItem(validEvidenceIds);

  return {
    type: 'object',
    description: 'Structured response containing synthesized answer, evidence-backed findings citing projected facts, explicit limitations, manual checks, and cited evidence IDs.',
    properties: {
      answer: {
        type: 'string',
        description: 'Direct synthesized keeper response strictly grounded in cited evidence facts without veterinary claims or device directives. Up to 5000 characters (prefer one concise paragraph).'
      },
      evidence_backed_findings: {
        type: 'array',
        description: 'Two to four structured findings strictly supported by cited evidence IDs; each finding keeps its own citation scope.',
        minItems: 1,
        maxItems: 4,
        items: {
          type: 'object',
          properties: {
            title: {
              type: 'string',
              description: 'Concise summary title of the finding (up to 200 characters).'
            },
            detail: {
              type: 'string',
              description: 'Specific factual observation grounded in this finding’s cited evidence; use explicit coverage or uncalibrated labels when applicable. An exact scalar token here may supply only this finding’s citation metadata (up to 1500 characters).'
            },
            evidence_ids: {
              type: 'array',
              description: 'Array of valid evidence IDs directly supporting this finding; exact scalar tokens in this finding are normalized into this array after validation.',
              minItems: 1,
              maxItems: 4,
              items: evidenceIdItem
            },
            review_order: {
              type: 'string',
              enum: ['Review first', 'Review next', 'Context'],
              description: 'Prioritized review order for keeper triage.'
            },
            confidence: {
              type: 'string',
              enum: ['High', 'Medium', 'Low'],
              description: 'Confidence tier reflecting evidence depth, sample continuity, and coverage.'
            }
          },
          required: ['title', 'detail', 'evidence_ids', 'review_order', 'confidence'],
          additionalProperties: false
        }
      },
      missing_limited_evidence: {
        type: 'array',
        description: 'Short statements of missing, partial, or unmeasured data; do not claim missing data as normal or safe.',
        maxItems: 4,
        items: { type: 'string' }
      },
      manual_questions_checks: {
        type: 'array',
        description: 'Actionable manual or physical checks for the caretaker to inspect on-site.',
        maxItems: 4,
        items: { type: 'string' }
      },
      approved_source_views: {
        type: 'array',
        description: 'Array of approved evidence ID strings referenced in the review (must be valid evidence IDs, not section labels or URLs); top-level prose is limited to these IDs and the union of finding citations.',
        maxItems: 4,
        items: evidenceIdItem
      }
    },
    required: [
      'answer',
      'evidence_backed_findings',
      'missing_limited_evidence',
      'manual_questions_checks',
      'approved_source_views'
    ],
    additionalProperties: false
  };
}

const DEFAULT_RESPONSE_JSON_SCHEMA = Object.freeze(buildResponseJsonSchema());

module.exports = {
  buildResponseJsonSchema,
  DEFAULT_RESPONSE_JSON_SCHEMA
};
