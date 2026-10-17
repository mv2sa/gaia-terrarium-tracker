'use strict';

const { LIMITS, ERROR_CODES } = require('./constants');
const { attachRejection } = require('./rejection');

const SAFE_FINISH_REASONS = new Set([
  'STOP',
  'MAX_TOKENS',
  'SAFETY',
  'RECITATION',
  'OTHER',
  'BLOCKLIST',
  'PROHIBITED_CONTENT',
  'SPII',
  'MALFORMED_FUNCTION_CALL'
]);
const SAFE_MODEL_VERSION_REGEX = /^[a-z0-9][a-z0-9._-]{0,127}$/i;

function validateUsageMetadata(usageMeta) {
  if (!usageMeta || typeof usageMeta !== 'object') {
    const error = new Error('Missing usageMetadata in Google generateContent response.');
    error.code = ERROR_CODES.INVALID_RESPONSE;
    attachRejection(error, 'provider_output', 'INVALID_OUTPUT_USAGE');
    throw error;
  }

  const promptTokens = usageMeta.promptTokenCount;
  const candidateTokens = usageMeta.candidatesTokenCount;
  if (!Number.isSafeInteger(promptTokens) || promptTokens < 0) {
    const error = new Error('Invalid promptTokenCount in usageMetadata.');
    error.code = ERROR_CODES.INVALID_RESPONSE;
    attachRejection(error, 'provider_output', 'INVALID_OUTPUT_USAGE');
    throw error;
  }
  if (!Number.isSafeInteger(candidateTokens) || candidateTokens < 0) {
    const error = new Error('Invalid candidatesTokenCount in usageMetadata.');
    error.code = ERROR_CODES.INVALID_RESPONSE;
    attachRejection(error, 'provider_output', 'INVALID_OUTPUT_USAGE');
    throw error;
  }

  const rawThoughts = usageMeta.thoughtsTokenCount !== undefined ? usageMeta.thoughtsTokenCount : usageMeta.thinkingTokenCount;
  let thoughtsTokens = 0;
  if (rawThoughts !== undefined && rawThoughts !== null) {
    if (!Number.isSafeInteger(rawThoughts) || rawThoughts < 0) {
      const error = new Error('Invalid thoughtsTokenCount in usageMetadata.');
      error.code = ERROR_CODES.INVALID_RESPONSE;
      attachRejection(error, 'provider_output', 'INVALID_OUTPUT_USAGE');
      throw error;
    }
    thoughtsTokens = rawThoughts;
  }

  const expectedTotal = promptTokens + candidateTokens + thoughtsTokens;
  let totalTokens = expectedTotal;
  if (usageMeta.totalTokenCount !== undefined && usageMeta.totalTokenCount !== null) {
    if (!Number.isSafeInteger(usageMeta.totalTokenCount) || usageMeta.totalTokenCount !== expectedTotal) {
      const error = new Error('Invalid totalTokenCount in usageMetadata: does not match sum of prompt, candidate, and thoughts tokens.');
      error.code = ERROR_CODES.INVALID_RESPONSE;
      attachRejection(error, 'provider_output', 'INVALID_OUTPUT_USAGE');
      throw error;
    }
    totalTokens = usageMeta.totalTokenCount;
  }

  const sanitizedUsage = Object.freeze({
    promptTokenCount: promptTokens,
    candidatesTokenCount: candidateTokens,
    thoughtsTokenCount: thoughtsTokens,
    totalTokenCount: totalTokens,
    thinkingTokenCount: thoughtsTokens
  });

  if (candidateTokens + thoughtsTokens > LIMITS.OUTPUT_TOKENS) {
    const error = new Error(`Generation output tokens (${candidateTokens + thoughtsTokens}) exceed maximum limit of ${LIMITS.OUTPUT_TOKENS}.`);
    error.code = ERROR_CODES.INVALID_RESPONSE;
    error.usageMetadata = sanitizedUsage;
    attachRejection(error, 'provider_output', 'INVALID_OUTPUT_USAGE');
    throw error;
  }

  return sanitizedUsage;
}

function parseAndValidateGenerationResponse(bodyText) {
  let data;
  try {
    data = JSON.parse(bodyText);
  } catch (_) {
    const error = new Error('Malformed JSON response from Google generateContent.');
    error.code = ERROR_CODES.INVALID_RESPONSE;
    attachRejection(error, 'provider_output', 'INVALID_OUTPUT_JSON');
    throw error;
  }

  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    const error = new Error('Invalid JSON response object from Google generateContent.');
    error.code = ERROR_CODES.INVALID_RESPONSE;
    attachRejection(error, 'provider_output', 'INVALID_OUTPUT_JSON');
    throw error;
  }

  const sanitizedUsage = validateUsageMetadata(data.usageMetadata);

  const candidates = Array.isArray(data.candidates) ? data.candidates : [];
  if (candidates.length !== 1) {
    const error = new Error(`Expected exactly 1 candidate from Google API, received ${candidates.length}.`);
    error.code = ERROR_CODES.INVALID_RESPONSE;
    error.usageMetadata = sanitizedUsage;
    attachRejection(error, 'provider_output', 'INVALID_OUTPUT_PARTS');
    throw error;
  }

  const candidate = candidates[0];
  if (!candidate || typeof candidate !== 'object') {
    const error = new Error('Candidate in Google API response is invalid.');
    error.code = ERROR_CODES.INVALID_RESPONSE;
    error.usageMetadata = sanitizedUsage;
    attachRejection(error, 'provider_output', 'INVALID_OUTPUT_PARTS');
    throw error;
  }

  if (candidate.finishReason !== 'STOP') {
    const error = new Error('Candidate generation finished with non-STOP finishReason.');
    error.code = ERROR_CODES.INVALID_RESPONSE;
    error.finishReason = (typeof candidate.finishReason === 'string' && SAFE_FINISH_REASONS.has(candidate.finishReason))
      ? candidate.finishReason
      : 'UNKNOWN';
    error.usageMetadata = sanitizedUsage;
    const reason = candidate.finishReason === 'MAX_TOKENS' ? 'OUTPUT_TRUNCATED' : 'INVALID_OUTPUT_PARTS';
    attachRejection(error, 'provider_output', reason);
    throw error;
  }

  const parts = Array.isArray(candidate.content?.parts) ? candidate.content.parts : [];
  if (parts.length !== 1) {
    const error = new Error(`Expected exactly 1 text part in candidate, received ${parts.length}.`);
    error.code = ERROR_CODES.INVALID_RESPONSE;
    error.usageMetadata = sanitizedUsage;
    attachRejection(error, 'provider_output', 'INVALID_OUTPUT_PARTS');
    throw error;
  }

  const part = parts[0];
  if (!part || typeof part !== 'object' || typeof part.text !== 'string' || part.thought || part.functionCall || part.functionResponse || part.inlineData || part.fileData || part.executableCode || part.codeExecutionResult) {
    const error = new Error('Candidate contains invalid, non-text, or unexpected part.');
    error.code = ERROR_CODES.INVALID_RESPONSE;
    error.usageMetadata = sanitizedUsage;
    attachRejection(error, 'provider_output', 'INVALID_OUTPUT_PARTS');
    throw error;
  }

  let parsedJson;
  try {
    parsedJson = JSON.parse(part.text);
  } catch (_) {
    const error = new Error('Failed to parse candidate text as JSON.');
    error.code = ERROR_CODES.INVALID_RESPONSE;
    error.usageMetadata = sanitizedUsage;
    attachRejection(error, 'provider_output', 'INVALID_OUTPUT_JSON');
    throw error;
  }

  if (!parsedJson || typeof parsedJson !== 'object' || Array.isArray(parsedJson)) {
    const error = new Error('Candidate JSON must be a non-null object.');
    error.code = ERROR_CODES.INVALID_RESPONSE;
    error.usageMetadata = sanitizedUsage;
    attachRejection(error, 'provider_output', 'INVALID_OUTPUT_JSON');
    throw error;
  }

  const rawVersion = typeof data.modelVersion === 'string' && data.modelVersion.trim()
    ? data.modelVersion.trim()
    : (typeof candidate.modelVersion === 'string' && candidate.modelVersion.trim()
      ? candidate.modelVersion.trim()
      : null);

  const modelVersion = (rawVersion && SAFE_MODEL_VERSION_REGEX.test(rawVersion)) ? rawVersion : null;

  return {
    parsedJson,
    usageMetadata: sanitizedUsage,
    modelVersion
  };
}

module.exports = {
  parseAndValidateGenerationResponse
};
