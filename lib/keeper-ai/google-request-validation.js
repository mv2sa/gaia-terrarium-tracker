'use strict';

const { LIMITS, ERROR_CODES } = require('./constants');

const ALLOWED_ROLES = new Set(['user', 'model']);
const ALLOWED_THINKING_LEVELS = new Set(['LOW', 'MEDIUM', 'HIGH', 'MINIMAL']);

function validateContents(contents) {
  if (!contents || !Array.isArray(contents) || contents.length === 0) {
    const err = new Error('Contents array is required and must not be empty.');
    err.code = ERROR_CODES.INVALID_RESPONSE;
    throw err;
  }

  for (const item of contents) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      const err = new Error('Each content item must be an object.');
      err.code = ERROR_CODES.INVALID_RESPONSE;
      throw err;
    }

    if (!ALLOWED_ROLES.has(item.role)) {
      const err = new Error(`Invalid role "${item.role}" in contents; must be "user" or "model".`);
      err.code = ERROR_CODES.INVALID_RESPONSE;
      throw err;
    }

    for (const k of Object.keys(item)) {
      if (k !== 'role' && k !== 'parts') {
        const err = new Error(`Unknown property "${k}" in content item.`);
        err.code = ERROR_CODES.INVALID_RESPONSE;
        throw err;
      }
    }

    if (!Array.isArray(item.parts) || item.parts.length === 0) {
      const err = new Error('Each content item must contain a non-empty parts array.');
      err.code = ERROR_CODES.INVALID_RESPONSE;
      throw err;
    }

    for (const part of item.parts) {
      if (!part || typeof part !== 'object' || Array.isArray(part)) {
        const err = new Error('Each part must be an object.');
        err.code = ERROR_CODES.INVALID_RESPONSE;
        throw err;
      }
      if (typeof part.text !== 'string' || part.text.length === 0) {
        const err = new Error('Each part must contain non-empty plain text.');
        err.code = ERROR_CODES.INVALID_RESPONSE;
        throw err;
      }
      for (const pk of Object.keys(part)) {
        if (pk !== 'text') {
          const err = new Error(`Unexpected field "${pk}" in part; only plain text parts are permitted.`);
          err.code = ERROR_CODES.INVALID_RESPONSE;
          throw err;
        }
      }
    }
  }
}

function validateAndAssembleSystemInstruction(systemInstruction) {
  if (systemInstruction === undefined || systemInstruction === null) {
    return undefined;
  }

  if (typeof systemInstruction === 'string') {
    if (!systemInstruction.trim()) {
      const err = new Error('SystemInstruction text must not be empty.');
      err.code = ERROR_CODES.INVALID_RESPONSE;
      throw err;
    }
    return { parts: [{ text: systemInstruction.trim() }] };
  }

  if (typeof systemInstruction === 'object' && !Array.isArray(systemInstruction)) {
    if (typeof systemInstruction.text === 'string') {
      if (!systemInstruction.text.trim()) {
        const err = new Error('SystemInstruction text must not be empty.');
        err.code = ERROR_CODES.INVALID_RESPONSE;
        throw err;
      }
      for (const k of Object.keys(systemInstruction)) {
        if (k !== 'text') {
          const err = new Error(`Unknown property "${k}" in systemInstruction.`);
          err.code = ERROR_CODES.INVALID_RESPONSE;
          throw err;
        }
      }
      return { parts: [{ text: systemInstruction.text.trim() }] };
    }

    if (Array.isArray(systemInstruction.parts) && systemInstruction.parts.length > 0) {
      for (const k of Object.keys(systemInstruction)) {
        if (k !== 'parts') {
          const err = new Error(`Unknown property "${k}" in systemInstruction.`);
          err.code = ERROR_CODES.INVALID_RESPONSE;
          throw err;
        }
      }
      for (const p of systemInstruction.parts) {
        if (!p || typeof p !== 'object' || Array.isArray(p) || typeof p.text !== 'string' || !p.text.trim()) {
          const err = new Error('Each systemInstruction part must contain non-empty text.');
          err.code = ERROR_CODES.INVALID_RESPONSE;
          throw err;
        }
        for (const pk of Object.keys(p)) {
          if (pk !== 'text') {
            const err = new Error(`Unexpected property "${pk}" in systemInstruction part.`);
            err.code = ERROR_CODES.INVALID_RESPONSE;
            throw err;
          }
        }
      }
      return systemInstruction;
    }
  }

  const err = new Error('Invalid systemInstruction configuration.');
  err.code = ERROR_CODES.INVALID_RESPONSE;
  throw err;
}

function validateAndAssembleThinkingConfig(thinkingConfig) {
  if (thinkingConfig === undefined || thinkingConfig === null) {
    return undefined;
  }

  if (typeof thinkingConfig === 'string') {
    const trimmed = thinkingConfig.trim();
    if (!ALLOWED_THINKING_LEVELS.has(trimmed)) {
      const err = new Error(`Invalid thinkingLevel "${trimmed}"; must be LOW, MEDIUM, HIGH, or MINIMAL.`);
      err.code = ERROR_CODES.INVALID_RESPONSE;
      throw err;
    }
    return { thinkingLevel: trimmed };
  }

  if (typeof thinkingConfig === 'object' && !Array.isArray(thinkingConfig)) {
    const keys = Object.keys(thinkingConfig);
    const hasLevel = 'thinkingLevel' in thinkingConfig;
    const hasBudget = 'thinkingBudget' in thinkingConfig;

    if (hasLevel && hasBudget) {
      const err = new Error('thinkingConfig cannot mix thinkingLevel and thinkingBudget.');
      err.code = ERROR_CODES.INVALID_RESPONSE;
      throw err;
    }

    if (hasLevel) {
      if (keys.length !== 1 || !ALLOWED_THINKING_LEVELS.has(thinkingConfig.thinkingLevel)) {
        const err = new Error('Invalid thinkingConfig: thinkingLevel must be LOW, MEDIUM, HIGH, or MINIMAL with no additional fields.');
        err.code = ERROR_CODES.INVALID_RESPONSE;
        throw err;
      }
      return { thinkingLevel: thinkingConfig.thinkingLevel };
    }

    if (hasBudget) {
      const budget = thinkingConfig.thinkingBudget;
      if (keys.length !== 1 || !Number.isSafeInteger(budget) || budget < 0) {
        const err = new Error('Invalid thinkingConfig: thinkingBudget must be a non-negative safe integer with no additional fields.');
        err.code = ERROR_CODES.INVALID_RESPONSE;
        throw err;
      }
      return { thinkingBudget: budget };
    }
  }

  const err = new Error('Invalid thinkingConfig configuration.');
  err.code = ERROR_CODES.INVALID_RESPONSE;
  throw err;
}

function assembleGenerationConfig({ schema, thinkingConfig }) {
  const config = {
    maxOutputTokens: LIMITS.OUTPUT_TOKENS,
    responseFormat: {
      text: {
        mimeType: 'APPLICATION_JSON'
      }
    }
  };
  if (schema) {
    if (typeof schema !== 'object' || Array.isArray(schema)) {
      const err = new Error('Schema must be a valid JSON Schema object.');
      err.code = ERROR_CODES.INVALID_RESPONSE;
      throw err;
    }
    config.responseFormat.text.schema = schema;
  }
  const assembledThinking = validateAndAssembleThinkingConfig(thinkingConfig);
  if (assembledThinking) {
    config.thinkingConfig = assembledThinking;
  }
  return config;
}

module.exports = {
  validateContents,
  validateAndAssembleSystemInstruction,
  assembleGenerationConfig
};
