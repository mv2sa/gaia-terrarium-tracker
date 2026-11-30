'use strict';

const INITIALIZATION_FAILURE_PREFIX = '[runtime] initialization-failure ';

const VALID_PHASES = new Set(['composition', 'startup', 'http-listen']);

const CODE_TO_CATEGORY = Object.freeze({
  EADDRINUSE: 'address-in-use',
  EACCES: 'permission',
  EPERM: 'permission',
  EMFILE: 'resource-limit',
  ENFILE: 'resource-limit',
  ENOSPC: 'resource-limit',
  ENOMEM: 'resource-limit',
  ENOENT: 'filesystem',
  BIND_HOST_INVALID: 'configuration',
  NOTES_DIR_REQUIRED: 'configuration',
  SENSOR_HISTORY_SOURCE_INVALID: 'configuration',
  PROFILE_AUTHORITY_UNAVAILABLE: 'configuration',
  RESIDENT_PROFILE_AUTHORITY_ROOT_UNSAFE: 'configuration',
  SENSOR_TERRARIUM_VALIDATOR_UNAVAILABLE: 'configuration',
  SENSOR_HISTORY_NOT_READY: 'configuration'
});

const STATIC_UNKNOWN_RECORDS = Object.freeze({
  composition: Object.freeze({ phase: 'composition', category: 'unknown', code: 'UNKNOWN' }),
  startup: Object.freeze({ phase: 'startup', category: 'unknown', code: 'UNKNOWN' }),
  'http-listen': Object.freeze({ phase: 'http-listen', category: 'unknown', code: 'UNKNOWN' })
});

function extractSafeCode(error) {
  if (!error || (typeof error !== 'object' && typeof error !== 'function')) {
    return 'UNKNOWN';
  }
  let rawCode;
  try {
    rawCode = error.code;
  } catch {
    return 'UNKNOWN';
  }
  if (typeof rawCode === 'string' && Object.prototype.hasOwnProperty.call(CODE_TO_CATEGORY, rawCode)) {
    return rawCode;
  }
  return 'UNKNOWN';
}

function resolveInitializationDiagnostic(phase, error) {
  if (typeof phase !== 'string' || !VALID_PHASES.has(phase)) {
    throw new RangeError('Invalid initialization phase');
  }
  const code = extractSafeCode(error);
  if (code === 'UNKNOWN') {
    return STATIC_UNKNOWN_RECORDS[phase];
  }
  return {
    phase,
    category: CODE_TO_CATEGORY[code],
    code
  };
}

function formatInitializationDiagnostic(phaseOrOptions, maybeError) {
  let phase;
  let error;
  if (phaseOrOptions && typeof phaseOrOptions === 'object' && ('phase' in phaseOrOptions)) {
    phase = phaseOrOptions.phase;
    error = 'error' in phaseOrOptions ? phaseOrOptions.error : phaseOrOptions;
  } else {
    phase = phaseOrOptions;
    error = maybeError;
  }
  const diagnostic = resolveInitializationDiagnostic(phase, error);
  return `${INITIALIZATION_FAILURE_PREFIX}${JSON.stringify({
    phase: diagnostic.phase,
    category: diagnostic.category,
    code: diagnostic.code
  })}`;
}

const MAX_DIAGNOSTIC_LINE_LENGTH = 1024;

function parseInitializationDiagnostic(line) {
  if (typeof line !== 'string' || line.length === 0 || line.length > MAX_DIAGNOSTIC_LINE_LENGTH) {
    return null;
  }
  let cleanLine = line;
  if (cleanLine.endsWith('\r\n')) {
    cleanLine = cleanLine.slice(0, -2);
  } else if (cleanLine.endsWith('\n')) {
    cleanLine = cleanLine.slice(0, -1);
  }
  if (cleanLine.includes('\n') || cleanLine.includes('\r')) {
    return null;
  }
  if (!cleanLine.startsWith(INITIALIZATION_FAILURE_PREFIX)) {
    return null;
  }
  const payload = cleanLine.slice(INITIALIZATION_FAILURE_PREFIX.length);
  let parsed;
  try {
    parsed = JSON.parse(payload);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return null;
  }
  const keys = Object.keys(parsed);
  if (keys.length !== 3 || !keys.includes('phase') || !keys.includes('category') || !keys.includes('code')) {
    return null;
  }
  if (typeof parsed.phase !== 'string' || typeof parsed.category !== 'string' || typeof parsed.code !== 'string') {
    return null;
  }
  if (!VALID_PHASES.has(parsed.phase)) {
    return null;
  }
  if (Object.prototype.hasOwnProperty.call(CODE_TO_CATEGORY, parsed.code)) {
    const expectedCategory = CODE_TO_CATEGORY[parsed.code];
    if (parsed.category !== expectedCategory) {
      return null;
    }
    return {
      phase: parsed.phase,
      category: expectedCategory,
      code: parsed.code
    };
  }
  return STATIC_UNKNOWN_RECORDS[parsed.phase];
}

module.exports = {
  INITIALIZATION_FAILURE_PREFIX,
  formatInitializationDiagnostic,
  parseInitializationDiagnostic
};
