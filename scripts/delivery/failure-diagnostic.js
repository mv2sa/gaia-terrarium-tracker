'use strict';

const { types } = require('node:util');
const SQLITE_FAILURE_PREFIX = 'GAIA_DELIVERY_FAILURE_V1:';
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const SIGNALS = new Set(['SIGABRT', 'SIGBUS', 'SIGFPE', 'SIGHUP', 'SIGILL', 'SIGINT', 'SIGKILL',
  'SIGPIPE', 'SIGQUIT', 'SIGSEGV', 'SIGTERM']);
const REQUIRED_KEYS = Object.freeze(['version', 'domain', 'stage', 'cause', 'runId', 'outcome',
  'exitCode', 'signal', 'cleanupCertain']);
const SQLITE_DETAIL_KEYS = Object.freeze(['probeLeg', 'sqliteReason', 'inputRole']);
const ALLOWED_KEYS = new Set([...REQUIRED_KEYS, 'commandId', ...SQLITE_DETAIL_KEYS]);
const SQLITE_PROBE_LEGS = new Set(['source', 'target', 'unknown']);
const SQLITE_REASONS = new Set(['unknown', 'clock-invalid', 'clock-backwards', 'elapsed-limit', 'observation-failed',
  'presence-mismatch', 'type-mismatch', 'canonical-path-mismatch', 'metadata-invalid', 'metadata-dev-mismatch',
  'metadata-ino-mismatch', 'metadata-size-mismatch', 'metadata-mtime-mismatch', 'metadata-ctime-mismatch',
  'metadata-mode-mismatch', 'metadata-uid-mismatch', 'metadata-gid-mismatch', 'metadata-nlink-mismatch']);
const SQLITE_INPUT_ROLES = new Set(['auth-parent', 'auth-main', 'auth-wal', 'auth-shm', 'auth-journal',
  'authority-parent', 'authority-main', 'authority-wal', 'authority-shm', 'authority-journal',
  'scratch-parent', 'shared-parent', 'unknown']);
const RULES = Object.freeze([
  { domain: 'image-deployment', stage: 'local-image-inspection', causes: new Set(['unknown', 'local-image-missing', 'local-image-identity-invalid']) },
  { domain: 'image-deployment', stage: 'sqlite-final-verification', causes: new Set(['unknown', 'final-revalidation-failed']) },
  { domain: 'project-closeout-v2', stage: 'profile-command', causes: new Set(['unknown', 'fixed-command-failed']) }
]);
const OBJECT_PROTOTYPE_MARKERS = Object.freeze(['constructor', 'hasOwnProperty', 'propertyIsEnumerable', 'isPrototypeOf', 'toString', 'valueOf']);
const MAX_DIAGNOSTIC_BYTES = 2048;

function ordinaryObjectPrototype(value) {
  try {
    if (types.isProxy(value) || Object.getPrototypeOf(value) !== null) return false;
    return OBJECT_PROTOTYPE_MARKERS.every(key => Object.hasOwn(value, key));
  } catch (_) {
    return false;
  }
}

function plainData(value) {
  try {
    if (!value || typeof value !== 'object' || types.isProxy(value) || Array.isArray(value)) return null;
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== null && !ordinaryObjectPrototype(prototype)) return null;
    const keys = Reflect.ownKeys(value);
    if (keys.length > ALLOWED_KEYS.size || keys.some(key => typeof key !== 'string')) return null;
    const descriptors = Object.getOwnPropertyDescriptors(value);
    const fields = Object.create(null);
    for (const key of keys) {
      const descriptor = descriptors[key];
      if (!descriptor || !Object.hasOwn(descriptor, 'value') || descriptor.enumerable !== true) return null;
      fields[key] = descriptor.value;
    }
    return { keys, fields };
  } catch (_) {
    return null;
  }
}

function isExactKeySet(keys, optionalCommandId, sqliteDetails) {
  const expected = optionalCommandId ? [...REQUIRED_KEYS, 'commandId'] : [...REQUIRED_KEYS];
  if (sqliteDetails) expected.push(...SQLITE_DETAIL_KEYS);
  return keys.length === expected.length && keys.every(key => expected.includes(key));
}

function validCommandIds(commandIds) {
  return Array.isArray(commandIds) && commandIds.length <= 16 &&
    commandIds.every(id => typeof id === 'string' && /^[a-z0-9-]{1,128}$/.test(id)) &&
    new Set(commandIds).size === commandIds.length;
}

function projectFailureDiagnostic(value, options = {}) {
  const parsed = plainData(value);
  if (!parsed) return null;
  const fields = parsed.fields;
  const hasCommandId = parsed.keys.includes('commandId');
  const hasAnySqliteDetail = SQLITE_DETAIL_KEYS.some(key => parsed.keys.includes(key));
  const hasAllSqliteDetails = SQLITE_DETAIL_KEYS.every(key => parsed.keys.includes(key));
  const isSqliteVerification = fields.domain === 'image-deployment' && fields.stage === 'sqlite-final-verification';
  if (hasAnySqliteDetail !== hasAllSqliteDetails || hasAnySqliteDetail && !isSqliteVerification ||
      !isExactKeySet(parsed.keys, hasCommandId, hasAllSqliteDetails) || fields.version !== 1 ||
      typeof fields.domain !== 'string' || typeof fields.stage !== 'string' || typeof fields.cause !== 'string') return null;
  const rule = RULES.find(item => item.domain === fields.domain && item.stage === fields.stage);
  if (!rule || !rule.causes.has(fields.cause) ||
      options.expectedDomain !== undefined && fields.domain !== options.expectedDomain ||
      options.expectedStage !== undefined && fields.stage !== options.expectedStage ||
      options.expectedCause !== undefined && fields.cause !== options.expectedCause) return null;
  if (typeof fields.runId !== 'string' || !UUID.test(fields.runId) ||
      options.expectedRunId !== undefined && fields.runId !== options.expectedRunId ||
      typeof fields.cleanupCertain !== 'boolean') return null;
  if (fields.domain === 'image-deployment' && fields.cleanupCertain !== false) return null;
  if (fields.outcome === 'nonzero') {
    if (!Number.isSafeInteger(fields.exitCode) || fields.exitCode < 1 || fields.exitCode > 255 || fields.signal !== null) return null;
  } else if (fields.outcome === 'signaled') {
    if (fields.exitCode !== null || !SIGNALS.has(fields.signal)) return null;
  } else if (['failed', 'unknown'].includes(fields.outcome)) {
    if (fields.exitCode !== null || fields.signal !== null) return null;
  } else return null;

  const isCloseout = fields.domain === 'project-closeout-v2';
  if (isCloseout !== hasCommandId || fields.cause === 'fixed-command-failed' && !hasCommandId) return null;
  let commandIds;
  if (hasCommandId) {
    commandIds = options.commandIds;
    if (!validCommandIds(commandIds) || typeof fields.commandId !== 'string' || !commandIds.includes(fields.commandId)) return null;
  } else if (options.commandIds !== undefined && !validCommandIds(options.commandIds)) return null;

  if (hasAllSqliteDetails && (!SQLITE_PROBE_LEGS.has(fields.probeLeg) || !SQLITE_REASONS.has(fields.sqliteReason) ||
      !SQLITE_INPUT_ROLES.has(fields.inputRole))) return null;

  const safe = {
    version: 1,
    domain: fields.domain,
    stage: fields.stage,
    cause: fields.cause,
    runId: fields.runId,
    outcome: fields.outcome,
    exitCode: fields.exitCode,
    signal: fields.signal,
    cleanupCertain: fields.cleanupCertain
  };
  if (hasCommandId) safe.commandId = fields.commandId;
  if (hasAllSqliteDetails) {
    safe.probeLeg = fields.probeLeg;
    safe.sqliteReason = fields.sqliteReason;
    safe.inputRole = fields.inputRole;
  }
  try {
    if (Buffer.byteLength(JSON.stringify(safe), 'utf8') > MAX_DIAGNOSTIC_BYTES) return null;
  } catch (_) {
    return null;
  }
  return safe;
}

function createFailureDiagnostic(fields = {}, options = {}) {
  const parsed = plainData(fields);
  if (!parsed || parsed.keys.some(key => !ALLOWED_KEYS.has(key) || key === 'version')) return null;
  const input = parsed.fields;
  const value = {
    version: 1,
    domain: input.domain,
    stage: input.stage,
    cause: input.cause === undefined ? 'unknown' : input.cause,
    runId: input.runId,
    outcome: input.outcome === undefined ? 'unknown' : input.outcome,
    exitCode: input.exitCode === undefined ? null : input.exitCode,
    signal: input.signal === undefined ? null : input.signal,
    cleanupCertain: input.cleanupCertain === undefined ? false : input.cleanupCertain
  };
  if (Object.hasOwn(input, 'commandId')) value.commandId = input.commandId;
  for (const key of SQLITE_DETAIL_KEYS) if (Object.hasOwn(input, key)) value[key] = input[key];
  return projectFailureDiagnostic(value, options);
}

function failureDiagnosticProperty(record) {
  try {
    if (!record || (typeof record !== 'object' && typeof record !== 'function')) return { present: false, valid: true };
    if (types.isProxy(record)) return { present: true, valid: false };
    const descriptor = Object.getOwnPropertyDescriptor(record, 'failureDiagnostic');
    if (!descriptor) return { present: false, valid: true };
    if (!Object.hasOwn(descriptor, 'value')) return { present: true, valid: false };
    return { present: true, valid: true, value: descriptor.value };
  } catch (_) {
    return { present: true, valid: false };
  }
}

function projectFailureDiagnosticFrom(record, options = {}) {
  const property = failureDiagnosticProperty(record);
  return property.present && property.valid ? projectFailureDiagnostic(property.value, options) : null;
}

function samePrimary(left, right) {
  return ['version', 'domain', 'stage', 'cause', 'runId', 'outcome', 'exitCode', 'signal', 'commandId',
    ...SQLITE_DETAIL_KEYS]
    .every(key => left[key] === right[key]);
}

function attachFailureDiagnostic(error, value, options = {}) {
  if (!error || (typeof error !== 'object' && typeof error !== 'function')) return false;
  if (types.isProxy(error)) return false;
  const diagnostic = projectFailureDiagnostic(value, options);
  if (!diagnostic) return false;
  const previous = failureDiagnosticProperty(error);
  if (previous.present) {
    if (!options.replaceSamePrimary || !previous.valid) return false;
    const priorDiagnostic = projectFailureDiagnostic(previous.value, options);
    if (!priorDiagnostic || !samePrimary(priorDiagnostic, diagnostic)) return false;
  }
  try {
    Object.defineProperty(error, 'failureDiagnostic', {
      value: diagnostic,
      configurable: true,
      enumerable: false
    });
    return true;
  } catch (_) {
    return false;
  }
}

function observedFailureStatus(record) {
  try {
    if (record && (typeof record === 'object' || typeof record === 'function') && types.isProxy(record)) {
      return { outcome: 'failed', exitCode: null, signal: null };
    }
    const codeDescriptor = record && Object.getOwnPropertyDescriptor(record, 'code');
    const signalDescriptor = record && Object.getOwnPropertyDescriptor(record, 'signal');
    const code = codeDescriptor && Object.hasOwn(codeDescriptor, 'value') ? codeDescriptor.value : undefined;
    const signal = signalDescriptor && Object.hasOwn(signalDescriptor, 'value') ? signalDescriptor.value : undefined;
    if (typeof signal === 'string' && SIGNALS.has(signal) && (code === undefined || code === null)) {
      return { outcome: 'signaled', exitCode: null, signal };
    }
    if (Number.isSafeInteger(code) && code >= 1 && code <= 255 && (signal === null || signal === undefined)) {
      return { outcome: 'nonzero', exitCode: code, signal: null };
    }
  } catch (_) {
    // Unknown is safer than projecting accessor-backed or contradictory status.
  }
  return { outcome: 'failed', exitCode: null, signal: null };
}

function sqliteFailureFromChildOutput(output, { runId, status = {}, probeLeg } = {}) {
  if (typeof output !== 'string') return null;
  try {
    if (Buffer.byteLength(output, 'utf8') > MAX_DIAGNOSTIC_BYTES * 2 || !output.startsWith(SQLITE_FAILURE_PREFIX)) return null;
    const encoded = output.slice(SQLITE_FAILURE_PREFIX.length);
    const parsed = JSON.parse(encoded);
    const child = projectFailureDiagnostic(parsed, {
      expectedDomain: 'image-deployment',
      expectedStage: 'sqlite-final-verification',
      expectedCause: 'final-revalidation-failed',
      expectedRunId: runId
    });
    if (!child || child.outcome !== 'failed' || child.exitCode !== null || child.signal !== null ||
        JSON.stringify(child) !== encoded) return null;
    const statusRecord = plainData(status);
    const statusFields = statusRecord?.fields;
    const observed = statusFields?.outcome && ['failed', 'nonzero', 'signaled', 'unknown'].includes(statusFields.outcome)
      ? { outcome: statusFields.outcome, exitCode: statusFields.exitCode, signal: statusFields.signal }
      : observedFailureStatus(null);
    const hasSqliteDetails = SQLITE_DETAIL_KEYS.every(key => Object.hasOwn(child, key));
    const trustedLeg = SQLITE_PROBE_LEGS.has(probeLeg) ? probeLeg : 'unknown';
    if (hasSqliteDetails && child.probeLeg !== 'unknown' && child.probeLeg !== trustedLeg) return null;
    return createFailureDiagnostic({
      domain: child.domain,
      stage: child.stage,
      cause: child.cause,
      runId: child.runId,
      outcome: observed.outcome,
      exitCode: observed.exitCode ?? null,
      signal: observed.signal ?? null,
      cleanupCertain: false,
      probeLeg: hasSqliteDetails ? child.probeLeg : 'unknown',
      sqliteReason: hasSqliteDetails ? child.sqliteReason : 'unknown',
      inputRole: hasSqliteDetails ? child.inputRole : 'unknown'
    }, { expectedRunId: runId, expectedDomain: 'image-deployment', expectedStage: 'sqlite-final-verification' });
  } catch (_) {
    return null;
  }
}

module.exports = {
  SQLITE_FAILURE_PREFIX,
  createFailureDiagnostic,
  projectFailureDiagnostic,
  failureDiagnosticProperty,
  projectFailureDiagnosticFrom,
  attachFailureDiagnostic,
  observedFailureStatus,
  sqliteFailureFromChildOutput
};
