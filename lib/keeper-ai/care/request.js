'use strict';

const {
  CARE_ERROR_CODES,
  CARE_LIMITS,
  CARE_SYSTEM_INSTRUCTION,
  SAFE_MODEL_ID_REGEX
} = require('./contract');
const { redactText } = require('../redaction');

function createCareError(message, code) {
  const err = new Error(message);
  err.code = code;
  return err;
}

const ALLOWED_CAPABILITY_KEYS = new Set([
  'model',
  'outputTokenLimit',
  'output_token_limit',
  'inputTokenLimit',
  'input_token_limit',
  'nativeOutputCap'
]);

function resolveCareModelCapabilities(options = {}) {
  if (!options || typeof options !== 'object' || Array.isArray(options)) {
    throw createCareError('Options object required for care capabilities resolution.', CARE_ERROR_CODES.CARE_NATIVE_CAPABILITY_UNKNOWN);
  }

  for (const k of Object.keys(options)) {
    if (options[k] !== undefined && !ALLOWED_CAPABILITY_KEYS.has(k)) {
      throw createCareError(`Unknown capability option "${k}".`, CARE_ERROR_CODES.CARE_NATIVE_CAPABILITY_UNKNOWN);
    }
  }

  const { model, outputTokenLimit, output_token_limit, inputTokenLimit, input_token_limit } = options;

  let modelId = null;
  let modelObj = null;

  if (typeof model === 'string') {
    modelId = model.trim();
  } else if (model && typeof model === 'object' && !Array.isArray(model)) {
    modelObj = model;
    modelId = (typeof model.id === 'string' ? model.id : (typeof model.name === 'string' ? model.name : '')).trim();
  }

  if (!modelId) {
    throw createCareError('Valid model identifier is required for Care.', CARE_ERROR_CODES.CARE_NATIVE_CAPABILITY_UNKNOWN);
  }

  const cleanModelId = modelId.replace(/^models\//, '');
  if (!SAFE_MODEL_ID_REGEX.test(cleanModelId) || cleanModelId.length > 128) {
    throw createCareError('Invalid or unsafe model identifier.', CARE_ERROR_CODES.CARE_NATIVE_CAPABILITY_UNKNOWN);
  }

  const familyMatch = cleanModelId.match(/^gemini-([1-9][0-9]*)(?:\.([0-9]+))?(?:-|$)/i);
  if (!familyMatch) {
    throw createCareError('Unknown model family capability.', CARE_ERROR_CODES.CARE_NATIVE_CAPABILITY_UNKNOWN);
  }

  const major = parseInt(familyMatch[1], 10);

  if (major < 3) {
    throw createCareError('Model family does not support HIGH thinking level for Care.', CARE_ERROR_CODES.CARE_HIGH_UNSUPPORTED);
  }

  let nativeOutputCap;
  if (options.nativeOutputCap !== undefined && options.nativeOutputCap !== null) {
    if (!Number.isSafeInteger(options.nativeOutputCap) || options.nativeOutputCap <= 0) {
      throw createCareError('Invalid native output capacity specified.', CARE_ERROR_CODES.CARE_NATIVE_CAPABILITY_UNKNOWN);
    }
    nativeOutputCap = options.nativeOutputCap;
  } else {
    const advertisedCap = outputTokenLimit ?? output_token_limit ?? modelObj?.outputTokenLimit ?? modelObj?.output_token_limit;

    if (major === 4) {
      if (Number.isSafeInteger(advertisedCap) && advertisedCap > 0) {
        nativeOutputCap = Math.min(advertisedCap, CARE_LIMITS.MODEL_4_NATIVE_OUTPUT_CAP);
      } else {
        nativeOutputCap = CARE_LIMITS.MODEL_4_NATIVE_OUTPUT_CAP;
      }
    } else if (major === 3) {
      if (!Number.isSafeInteger(advertisedCap) || advertisedCap <= 0) {
        throw createCareError('Model 3 requires valid advertised native output capacity.', CARE_ERROR_CODES.CARE_NATIVE_CAPABILITY_UNKNOWN);
      }
      nativeOutputCap = advertisedCap;
    } else {
      throw createCareError('Unknown model native capability.', CARE_ERROR_CODES.CARE_NATIVE_CAPABILITY_UNKNOWN);
    }
  }

  let nativeInputCap = null;
  const rawInputCap = inputTokenLimit ?? input_token_limit ?? modelObj?.inputTokenLimit ?? modelObj?.input_token_limit;
  if (rawInputCap !== undefined && rawInputCap !== null) {
    if (!Number.isSafeInteger(rawInputCap) || rawInputCap <= 0) {
      throw createCareError('Invalid native input capacity specified.', CARE_ERROR_CODES.CARE_NATIVE_CAPABILITY_UNKNOWN);
    }
    nativeInputCap = rawInputCap;
  }

  return {
    cleanModelId,
    nativeOutputCap,
    nativeInputCap
  };
}

const ALLOWED_REQUEST_KEYS = new Set([
  'species',
  'careComparison',
  'nativeOutputCap',
  'systemInstruction'
]);

function buildCareRequest(options = {}) {
  if (!options || typeof options !== 'object' || Array.isArray(options)) {
    throw createCareError('Options object required for care request building.', CARE_ERROR_CODES.CARE_INVALID_RESPONSE);
  }

  for (const k of Object.keys(options)) {
    if (!ALLOWED_REQUEST_KEYS.has(k)) {
      throw createCareError(`Unknown care request option "${k}".`, CARE_ERROR_CODES.CARE_INVALID_RESPONSE);
    }
  }

  const { species, careComparison, nativeOutputCap, systemInstruction } = options;

  if (typeof species !== 'string' || !species.trim()) {
    throw createCareError('Selected species must be a non-empty string.', CARE_ERROR_CODES.CARE_INVALID_RESPONSE);
  }

  const cleanSpecies = redactText(species).trim();
  const isPurelyRedacted = /^(\[(?:redacted-[a-z0-9_-]+)\]\s*)+$/i.test(cleanSpecies);
  if (!cleanSpecies || isPurelyRedacted) {
    throw createCareError('Species identifier is invalid or unusable after redaction.', CARE_ERROR_CODES.CARE_INVALID_RESPONSE);
  }

  let promptText;
  if (careComparison !== undefined && careComparison !== null) {
    if (typeof careComparison !== 'string') {
      throw createCareError('Care comparison must be a string.', CARE_ERROR_CODES.CARE_INVALID_RESPONSE);
    }
    const redactedComp = redactText(careComparison).trim();
    promptText = redactedComp
      ? `Species: ${cleanSpecies}\n\nCare comparison context:\n${redactedComp}`
      : `Species: ${cleanSpecies}`;
  } else {
    promptText = `Species: ${cleanSpecies}`;
  }

  let instructionText = CARE_SYSTEM_INSTRUCTION;
  if (systemInstruction !== undefined && systemInstruction !== null) {
    if (typeof systemInstruction !== 'string' || !systemInstruction.trim()) {
      throw createCareError('System instruction must be a non-empty string.', CARE_ERROR_CODES.CARE_INVALID_RESPONSE);
    }
    instructionText = systemInstruction.trim();
  }

  if (!Number.isSafeInteger(nativeOutputCap) || nativeOutputCap <= 0) {
    throw createCareError('Valid native output capacity is required to build Care request.', CARE_ERROR_CODES.CARE_NATIVE_CAPABILITY_UNKNOWN);
  }

  return {
    contents: [
      {
        role: 'user',
        parts: [{ text: promptText }]
      }
    ],
    systemInstruction: {
      parts: [{ text: instructionText }]
    },
    generationConfig: {
      maxOutputTokens: nativeOutputCap,
      thinkingConfig: {
        thinkingLevel: 'HIGH'
      }
    },
    tools: [
      {
        google_search: {}
      }
    ]
  };
}

module.exports = {
  resolveCareModelCapabilities,
  buildCareRequest
};
