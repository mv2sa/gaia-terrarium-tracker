const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const SHA256 = /^[0-9a-f]{64}$/;
const STATES = new Set(['disabled', 'not-configured', 'not-initialized', 'ready', 'recovery-required']);
const STATUS_FIELDS = ['enabled', 'state', 'modelId', 'revision', 'keys', 'exports', 'operations', 'recoveryRequired'];
const KEY_FIELDS = ['keyId', 'fingerprint', 'generation', 'role', 'reason'];
const EXPORT_FIELDS = ['modelId', 'purpose', 'keyId', 'fingerprint', 'keyGeneration', 'exportId', 'exportGeneration', 'descriptorVersion', 'descriptorSha256', 'status'];
const RECOVERY_BINDING_FIELDS = Object.freeze(['modelId', 'purpose', 'keyId', 'fingerprint', 'keyGeneration', 'exportId', 'exportGeneration', 'descriptorVersion', 'descriptorSha256']);
const MANAGED_SELECTION_FIELDS = ['mode', 'modelId', 'keyId', 'fingerprint', 'expectedRevision'];

const hasExactKeys = (value, fields) => value !== null && typeof value === 'object' && !Array.isArray(value)
  && Object.keys(value).length === fields.length && fields.every(field => Object.hasOwn(value, field));
const isUuid = value => typeof value === 'string' && UUID.test(value);
const isDigest = value => typeof value === 'string' && SHA256.test(value);
const isRevision = value => Number.isSafeInteger(value) && value >= 0;
const isPositive = value => Number.isSafeInteger(value) && value > 0;

function invalidStatus() {
  throw new Error('Managed key status could not be verified. Refresh before choosing a key action.');
}

function copyKey(value) {
  if (!hasExactKeys(value, KEY_FIELDS) || !isUuid(value.keyId) || !isDigest(value.fingerprint)
      || !isPositive(value.generation) || !['pending', 'active', 'decrypt-only', 'retired'].includes(value.role)) invalidStatus();
  const validReason = value.role === 'retired'
    ? ['cancelled-pending', 'reported-lost'].includes(value.reason)
    : value.reason === null;
  if (!validReason) invalidStatus();
  return Object.freeze({ keyId: value.keyId, fingerprint: value.fingerprint, generation: value.generation, role: value.role, reason: value.reason });
}

function copyExport(value, modelId, keyById) {
  if (!hasExactKeys(value, EXPORT_FIELDS) || !isUuid(value.modelId) || value.modelId !== modelId
      || value.purpose !== 'portable-backup' || !isUuid(value.keyId) || !isDigest(value.fingerprint)
      || !isPositive(value.keyGeneration) || !isUuid(value.exportId) || !isPositive(value.exportGeneration)
      || !isPositive(value.descriptorVersion) || !isDigest(value.descriptorSha256)
      || !['pending', 'published', 'acknowledged'].includes(value.status)) invalidStatus();
  const key = keyById.get(value.keyId);
  if (!key || key.fingerprint !== value.fingerprint || key.generation !== value.keyGeneration) invalidStatus();
  return Object.freeze({ modelId: value.modelId, purpose: value.purpose, keyId: value.keyId,
    fingerprint: value.fingerprint, keyGeneration: value.keyGeneration, exportId: value.exportId,
    exportGeneration: value.exportGeneration, descriptorVersion: value.descriptorVersion,
    descriptorSha256: value.descriptorSha256, status: value.status });
}

/** Validate and detach only the frozen, public C07 status fields used by the browser. */
export function validateBackupKeyStatus(value) {
  if (!hasExactKeys(value, STATUS_FIELDS) || typeof value.enabled !== 'boolean' || !STATES.has(value.state)
      || (value.modelId !== null && !isUuid(value.modelId))
      || (value.revision !== null && !isRevision(value.revision))
      || !Array.isArray(value.keys) || value.keys.length > 128
      || !Array.isArray(value.exports) || value.exports.length > 512
      || !Array.isArray(value.operations) || value.operations.length > 4096
      || typeof value.recoveryRequired !== 'boolean') invalidStatus();
  if (value.state === 'disabled' && value.enabled !== false) invalidStatus();
  if (value.state === 'ready' && (!value.enabled || !isUuid(value.modelId) || !isRevision(value.revision))) invalidStatus();
  const keys = value.keys.map(copyKey);
  const keyById = new Map();
  const generations = new Set();
  for (const key of keys) {
    if (keyById.has(key.keyId) || generations.has(key.generation)) invalidStatus();
    keyById.set(key.keyId, key);
    generations.add(key.generation);
  }
  const exports = value.exports.map(item => copyExport(item, value.modelId, keyById));
  const exportIds = new Set();
  const exportGenerations = new Set();
  for (const item of exports) {
    if (exportIds.has(item.exportId) || exportGenerations.has(item.exportGeneration)) invalidStatus();
    exportIds.add(item.exportId);
    exportGenerations.add(item.exportGeneration);
  }
  // Operations are intentionally not retained or rendered: only the server-computed fence bit
  // crosses into the UI, so unrecognized receipt content can never become visible by accident.
  return Object.freeze({ enabled: value.enabled, state: value.state, modelId: value.modelId,
    revision: value.revision, keys: Object.freeze(keys), exports: Object.freeze(exports),
    recoveryRequired: value.recoveryRequired });
}

export function latestBackupKeyExport(status, keyId) {
  let latest = null;
  for (const item of status?.exports || []) {
    if (item.keyId === keyId && (!latest || item.exportGeneration > latest.exportGeneration)) latest = item;
  }
  return latest;
}

export function recoveryBinding(exportRecord) {
  if (!exportRecord || !RECOVERY_BINDING_FIELDS.every(field => Object.hasOwn(exportRecord, field))) return null;
  const binding = {};
  for (const field of RECOVERY_BINDING_FIELDS) binding[field] = exportRecord[field];
  if (!isUuid(binding.modelId) || binding.purpose !== 'portable-backup' || !isUuid(binding.keyId)
      || !isDigest(binding.fingerprint) || !isPositive(binding.keyGeneration) || !isUuid(binding.exportId)
      || !isPositive(binding.exportGeneration) || !isPositive(binding.descriptorVersion)
      || !isDigest(binding.descriptorSha256)) return null;
  return Object.freeze(binding);
}

export function managedSelectionFor(status, key, purpose = 'encrypt') {
  if (!status || !['ready', 'recovery-required'].includes(status.state) || !status.enabled
      || !isUuid(status.modelId) || !isRevision(status.revision)
      || !key || latestBackupKeyExport(status, key.keyId)?.status !== 'acknowledged') return null;
  if (purpose === 'encrypt' && (status.state !== 'ready' || status.recoveryRequired || key.role !== 'active')) return null;
  if (purpose === 'decrypt' && (status.recoveryRequired
      ? status.state !== 'recovery-required' || key.role !== 'decrypt-only'
      : status.state !== 'ready' || !['active', 'decrypt-only'].includes(key.role))) return null;
  if (purpose !== 'encrypt' && purpose !== 'decrypt') return null;
  return Object.freeze({ mode: 'managed-key', modelId: status.modelId, keyId: key.keyId,
    fingerprint: key.fingerprint, expectedRevision: status.revision });
}

export function canonicalManagedSelection(value) {
  if (!hasExactKeys(value, MANAGED_SELECTION_FIELDS) || value.mode !== 'managed-key'
      || !isUuid(value.modelId) || !isUuid(value.keyId) || !isDigest(value.fingerprint)
      || !isRevision(value.expectedRevision)) throw new Error('The selected managed key is unavailable. Refresh key status and choose it again.');
  // The field order is the frozen public selection schema order. The server independently checks
  // this binding against its current installation state; this string contains public metadata only.
  return JSON.stringify({ mode: 'managed-key', modelId: value.modelId, keyId: value.keyId,
    fingerprint: value.fingerprint, expectedRevision: value.expectedRevision });
}

export function restoreKeyChoices(status) {
  if (!status || !['ready', 'recovery-required'].includes(status.state) || !status.enabled
      || !isUuid(status.modelId) || !isRevision(status.revision)) return [];
  return status.keys.filter(key => status.recoveryRequired
    ? key.role === 'decrypt-only'
    : ['active', 'decrypt-only'].includes(key.role))
    .map(key => ({ key, selection: managedSelectionFor(status, key, 'decrypt') }))
    .filter(item => item.selection)
    .sort((left, right) => left.key.generation - right.key.generation)
    .map(({ key, selection }) => Object.freeze({ generation: key.generation, role: key.role,
      fingerprint: key.fingerprint, selection }));
}
