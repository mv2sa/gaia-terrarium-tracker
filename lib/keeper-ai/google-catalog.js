'use strict';

const { LIMITS, ERROR_CODES } = require('./constants');

const MODEL_RESOURCE_REGEX = /^models\/gemini-[a-z0-9][a-z0-9._-]*$/i;
const EXCLUDE_MODEL_REGEX = /(?:embedding|embed|imagen|image|tts|realtime|live|audio)/i;
const SAFE_MODEL_VERSION_REGEX = /^[a-z0-9][a-z0-9._-]{0,127}$/i;
const MAX_CATALOG_PAGE_SIZE = 100;
const MAX_TOKEN_BYTES = 4096;

function parseAndFilterCatalogPage(bodyText, modelsById) {
  let data;
  try {
    data = JSON.parse(bodyText);
  } catch (_) {
    const error = new Error('Invalid JSON response from Google models endpoint.');
    error.code = ERROR_CODES.INVALID_RESPONSE;
    throw error;
  }

  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    const error = new Error('Invalid catalog response structure from Google API.');
    error.code = ERROR_CODES.INVALID_RESPONSE;
    throw error;
  }

  if (data.models !== undefined && !Array.isArray(data.models)) {
    const error = new Error('Invalid models array in Google API catalog response.');
    error.code = ERROR_CODES.INVALID_RESPONSE;
    throw error;
  }

  const returnedModels = Array.isArray(data.models) ? data.models : [];
  if (returnedModels.length > MAX_CATALOG_PAGE_SIZE) {
    const error = new Error(`Catalog page exceeded maximum items (${returnedModels.length} > ${MAX_CATALOG_PAGE_SIZE}).`);
    error.code = ERROR_CODES.INVALID_RESPONSE;
    throw error;
  }

  for (const m of returnedModels) {
    if (!m || typeof m !== 'object' || Array.isArray(m)) continue;
    if (typeof m.name !== 'string' || m.name.length > 256) continue;

    if (!MODEL_RESOURCE_REGEX.test(m.name)) continue;

    const id = m.name.replace(/^models\//, '');
    const displayName = typeof m.displayName === 'string' && m.displayName.trim() && m.displayName.length <= 256
      ? m.displayName.trim()
      : id;

    if (EXCLUDE_MODEL_REGEX.test(id) || EXCLUDE_MODEL_REGEX.test(displayName)) continue;

    const methods = Array.isArray(m.supportedGenerationMethods) ? m.supportedGenerationMethods : [];
    if (!methods.includes('generateContent') || !methods.includes('countTokens')) continue;

    const inputLimit = m.inputTokenLimit;
    const outputLimit = m.outputTokenLimit;
    if (!Number.isSafeInteger(inputLimit) || inputLimit < LIMITS.MIN_MODEL_INPUT_TOKENS) continue;
    if (!Number.isSafeInteger(outputLimit) || outputLimit < LIMITS.OUTPUT_TOKENS) continue;

    const modelEntry = {
      id,
      name: displayName,
      input_token_limit: inputLimit,
      output_token_limit: outputLimit
    };

    if (typeof m.version === 'string' && m.version.trim() && SAFE_MODEL_VERSION_REGEX.test(m.version.trim())) {
      modelEntry.version = m.version.trim();
    }
    if (typeof m.thinking === 'boolean') {
      modelEntry.thinking = m.thinking;
    }

    if (modelsById.has(id)) {
      const existing = modelsById.get(id);
      if (!existing.version && modelEntry.version) {
        existing.version = modelEntry.version;
      }
      if (existing.thinking === undefined && modelEntry.thinking !== undefined) {
        existing.thinking = modelEntry.thinking;
      }
    } else {
      modelsById.set(id, modelEntry);
    }
  }

  if (typeof data.nextPageToken === 'string' && data.nextPageToken.trim()) {
    const tok = data.nextPageToken.trim();
    if (Buffer.byteLength(tok, 'utf8') > MAX_TOKEN_BYTES) {
      const err = new Error('nextPageToken exceeded maximum allowed length.');
      err.code = ERROR_CODES.INVALID_RESPONSE;
      throw err;
    }
    return tok;
  }

  return '';
}

module.exports = {
  parseAndFilterCatalogPage
};
