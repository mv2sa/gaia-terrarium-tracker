'use strict';

const LIMITS = Object.freeze({
  INPUT_TOKENS: 16000,
  OUTPUT_TOKENS: 2000,
  FOLLOWUPS: 10,
  IDLE_MINUTES: 30,
  LIFETIME_MINUTES: 120,
  MAX_QUESTION_CHARS: 1500,
  DEFAULT_DAILY_LIMIT: 20,
  COOLDOWN_MS: 30000,
  MAX_CONTEXT_BYTES: 20 * 1024 * 1024,
  MAX_ACTIVE_CONTEXTS: 50,
  MAX_CATALOG_PAGES: 5,
  REQUEST_TIMEOUT_MS: 30000,
  MAX_RESPONSE_BYTES: 2 * 1024 * 1024
});

const STATE_FILE_NAME = 'keeper-ai-state.json';

const ERROR_CODES = Object.freeze({
  KEEPER_AI_UNCONFIGURED: 'KEEPER_AI_UNCONFIGURED',
  KEEPER_AI_DISABLED: 'KEEPER_AI_DISABLED',
  AUTH_REQUIRED: 'AUTH_REQUIRED',
  FORBIDDEN: 'FORBIDDEN',
  TERRARIUM_REQUIRED: 'TERRARIUM_REQUIRED',
  SNAPSHOT_MISMATCH: 'SNAPSHOT_MISMATCH',
  CONTEXT_NOT_FOUND: 'CONTEXT_NOT_FOUND',
  CONTEXT_EXPIRED: 'CONTEXT_EXPIRED',
  CONTEXT_INVALIDATED: 'CONTEXT_INVALIDATED',
  CONCURRENT_TURN: 'CONCURRENT_TURN',
  PROVIDER_BUSY: 'PROVIDER_BUSY',
  COOLDOWN_ACTIVE: 'COOLDOWN_ACTIVE',
  DAILY_LIMIT_EXCEEDED: 'DAILY_LIMIT_EXCEEDED',
  INPUT_TOKEN_LIMIT_EXCEEDED: 'INPUT_TOKEN_LIMIT_EXCEEDED',
  INVALID_RESPONSE: 'INVALID_RESPONSE',
  INVALID_EVIDENCE_CITATION: 'INVALID_EVIDENCE_CITATION',
  SAFETY_POLICY_VIOLATION: 'SAFETY_POLICY_VIOLATION',
  MODEL_NOT_VALIDATED: 'MODEL_NOT_VALIDATED',
  INVALID_SETTINGS: 'INVALID_SETTINGS',
  CAPACITY_EXCEEDED: 'CAPACITY_EXCEEDED',
  CONSENT_REQUIRED: 'CONSENT_REQUIRED',
  QUESTION_TOO_LONG: 'QUESTION_TOO_LONG',
  QUESTION_REQUIRED: 'QUESTION_REQUIRED',
  QUESTION_MISMATCH: 'QUESTION_MISMATCH',
  MAX_FOLLOWUPS_EXCEEDED: 'MAX_FOLLOWUPS_EXCEEDED',
  KEY_REQUIRED: 'KEY_REQUIRED'
});

const PROMPT_VERSION = 'keeper-ai-turn-v1';
const SCHEMA_VERSION = 'keeper-ai-response-v1';
const GOOGLE_API_HOST = 'generativelanguage.googleapis.com';

const RESPONSE_JSON_SCHEMA = Object.freeze({
  type: 'object',
  description: 'Structured response containing synthesized answer, evidence-backed findings citing projected facts, explicit limitations, manual checks, and cited evidence IDs.',
  properties: {
    answer: {
      type: 'string',
      description: 'Direct synthesized keeper response strictly grounded in cited evidence facts without veterinary claims or device directives.'
    },
    evidence_backed_findings: {
      type: 'array',
      description: 'Structured findings strictly supported by cited evidence IDs.',
      items: {
        type: 'object',
        properties: {
          title: {
            type: 'string',
            description: 'Concise summary title of the finding.'
          },
          detail: {
            type: 'string',
            description: 'Specific factual observation referencing cited evidence IDs; use explicit coverage or uncalibrated labels when applicable.'
          },
          evidence_ids: {
            type: 'array',
            description: 'Array of valid evidence IDs (e.g. ev_targets_1, ev_telemetry_1) directly supporting this finding.',
            items: { type: 'string' }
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
        required: ['title', 'detail', 'evidence_ids', 'review_order', 'confidence']
      }
    },
    missing_limited_evidence: {
      type: 'array',
      description: 'Explicit statements of missing, partial, or unmeasured data; do not claim missing data as normal or safe.',
      items: { type: 'string' }
    },
    manual_questions_checks: {
      type: 'array',
      description: 'Actionable manual or physical checks for the caretaker to inspect on-site.',
      items: { type: 'string' }
    },
    approved_source_views: {
      type: 'array',
      description: 'Array of approved evidence ID strings referenced in the review (must be valid evidence IDs, not section labels or URLs).',
      items: { type: 'string' }
    }
  },
  required: [
    'answer',
    'evidence_backed_findings',
    'missing_limited_evidence',
    'manual_questions_checks',
    'approved_source_views'
  ]
});

module.exports = {
  LIMITS,
  STATE_FILE_NAME,
  ERROR_CODES,
  PROMPT_VERSION,
  SCHEMA_VERSION,
  GOOGLE_API_HOST,
  RESPONSE_JSON_SCHEMA
};
