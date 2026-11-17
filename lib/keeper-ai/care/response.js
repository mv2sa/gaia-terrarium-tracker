'use strict';

const { CARE_ERROR_CODES, CARE_LIMITS, SAFE_MODEL_VERSION_REGEX } = require('./contract');
const { validateAndExtractGrounding } = require('./grounding');

function createResponseError(message, code) {
  const err = new Error(message);
  err.code = code;
  return err;
}

function validateCareUsageMetadata(usageMeta, nativeOutputCap) {
  if (!usageMeta || typeof usageMeta !== 'object' || Array.isArray(usageMeta)) {
    throw createResponseError('Missing or invalid usageMetadata in Google Care response.', CARE_ERROR_CODES.CARE_INVALID_RESPONSE);
  }

  const promptTokens = usageMeta.promptTokenCount;
  const candidateTokens = usageMeta.candidatesTokenCount;

  if (!Number.isSafeInteger(promptTokens) || promptTokens < 0) {
    throw createResponseError('Invalid promptTokenCount in usageMetadata.', CARE_ERROR_CODES.CARE_INVALID_RESPONSE);
  }

  if (!Number.isSafeInteger(candidateTokens) || candidateTokens < 0) {
    throw createResponseError('Invalid candidatesTokenCount in usageMetadata.', CARE_ERROR_CODES.CARE_INVALID_RESPONSE);
  }

  const toolPromptTokens = usageMeta.toolUsePromptTokenCount !== undefined && usageMeta.toolUsePromptTokenCount !== null
    ? usageMeta.toolUsePromptTokenCount
    : 0;

  if (!Number.isSafeInteger(toolPromptTokens) || toolPromptTokens < 0) {
    throw createResponseError('Invalid toolUsePromptTokenCount in usageMetadata.', CARE_ERROR_CODES.CARE_INVALID_RESPONSE);
  }

  const rawThoughts = usageMeta.thoughtsTokenCount !== undefined && usageMeta.thoughtsTokenCount !== null
    ? usageMeta.thoughtsTokenCount
    : (usageMeta.thinkingTokenCount !== undefined && usageMeta.thinkingTokenCount !== null ? usageMeta.thinkingTokenCount : 0);

  if (!Number.isSafeInteger(rawThoughts) || rawThoughts < 0) {
    throw createResponseError('Invalid thoughtsTokenCount in usageMetadata.', CARE_ERROR_CODES.CARE_INVALID_RESPONSE);
  }
  const thoughtsTokens = rawThoughts;

  const expectedTotal = promptTokens + toolPromptTokens + thoughtsTokens + candidateTokens;
  if (!Number.isSafeInteger(usageMeta.totalTokenCount) || usageMeta.totalTokenCount !== expectedTotal) {
    throw createResponseError('Invalid totalTokenCount in usageMetadata: does not match sum of prompt, toolUse, thoughts, and candidate tokens.', CARE_ERROR_CODES.CARE_INVALID_RESPONSE);
  }

  const sanitized = Object.freeze({
    promptTokenCount: promptTokens,
    candidatesTokenCount: candidateTokens,
    toolUsePromptTokenCount: toolPromptTokens,
    thoughtsTokenCount: thoughtsTokens,
    totalTokenCount: usageMeta.totalTokenCount,
    thinkingTokenCount: thoughtsTokens
  });

  if (nativeOutputCap && (candidateTokens + thoughtsTokens > nativeOutputCap)) {
    const err = createResponseError(`Care output tokens (${candidateTokens + thoughtsTokens}) exceed native output capacity of ${nativeOutputCap}.`, CARE_ERROR_CODES.CARE_OUTPUT_INCOMPLETE);
    err.usageMetadata = sanitized;
    throw err;
  }

  return sanitized;
}

function parseAndValidateCareResponse(bodyText, { nativeOutputCap } = {}) {
  if (typeof bodyText !== 'string' || Buffer.byteLength(bodyText, 'utf8') > CARE_LIMITS.MAX_RESPONSE_BYTES) {
    throw createResponseError('Response exceeded maximum allowed size.', CARE_ERROR_CODES.CARE_INVALID_RESPONSE);
  }

  let data;
  try {
    data = JSON.parse(bodyText);
  } catch (_) {
    throw createResponseError('Malformed JSON response from Google Care API.', CARE_ERROR_CODES.CARE_INVALID_RESPONSE);
  }

  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw createResponseError('Invalid JSON response structure from Google Care API.', CARE_ERROR_CODES.CARE_INVALID_RESPONSE);
  }

  const sanitizedUsage = validateCareUsageMetadata(data.usageMetadata, nativeOutputCap);

  const candidates = Array.isArray(data.candidates) ? data.candidates : [];
  if (candidates.length !== 1) {
    const err = createResponseError(`Expected exactly 1 candidate from Google Care API, received ${candidates.length}.`, CARE_ERROR_CODES.CARE_INVALID_RESPONSE);
    err.usageMetadata = sanitizedUsage;
    throw err;
  }

  const candidate = candidates[0];
  if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) {
    const err = createResponseError('Candidate in Google Care API response is invalid.', CARE_ERROR_CODES.CARE_INVALID_RESPONSE);
    err.usageMetadata = sanitizedUsage;
    throw err;
  }

  if (candidate.finishReason !== 'STOP') {
    const err = createResponseError('Google Care generation did not complete with STOP finishReason.', CARE_ERROR_CODES.CARE_OUTPUT_INCOMPLETE);
    err.finishReason = typeof candidate.finishReason === 'string' ? candidate.finishReason : 'UNKNOWN';
    err.usageMetadata = sanitizedUsage;
    throw err;
  }

  const parts = Array.isArray(candidate.content?.parts) ? candidate.content.parts : [];
  if (parts.length !== 1) {
    const err = createResponseError(`Expected exactly 1 text part in Care candidate, received ${parts.length}.`, CARE_ERROR_CODES.CARE_INVALID_RESPONSE);
    err.usageMetadata = sanitizedUsage;
    throw err;
  }

  const part = parts[0];
  if (
    !part ||
    typeof part !== 'object' ||
    Array.isArray(part) ||
    typeof part.text !== 'string' ||
    !part.text.trim() ||
    part.thought ||
    part.functionCall ||
    part.functionResponse ||
    part.inlineData ||
    part.fileData ||
    part.executableCode ||
    part.codeExecutionResult
  ) {
    const err = createResponseError('Candidate contains invalid, non-text, or unexpected part.', CARE_ERROR_CODES.CARE_INVALID_RESPONSE);
    err.usageMetadata = sanitizedUsage;
    throw err;
  }

  const visibleText = part.text;

  const rawGrounding = candidate.groundingMetadata || data.groundingMetadata;
  let groundingResult;
  try {
    groundingResult = validateAndExtractGrounding(rawGrounding, visibleText);
  } catch (err) {
    err.usageMetadata = sanitizedUsage;
    throw err;
  }

  const rawVersion = typeof data.modelVersion === 'string' && data.modelVersion.trim()
    ? data.modelVersion.trim()
    : (typeof candidate.modelVersion === 'string' && candidate.modelVersion.trim()
      ? candidate.modelVersion.trim()
      : null);

  const modelVersion = (rawVersion && SAFE_MODEL_VERSION_REGEX.test(rawVersion)) ? rawVersion : null;

  return {
    content: visibleText,
    sources: groundingResult.sources,
    supports: groundingResult.supports,
    search_suggestions: groundingResult.search_suggestions,
    modelVersion,
    usageMetadata: sanitizedUsage
  };
}

module.exports = {
  parseAndValidateCareResponse
};
