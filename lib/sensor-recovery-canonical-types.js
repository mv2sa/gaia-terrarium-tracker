'use strict';

const crypto = require('crypto');
const canonical = require('./sensor-assignment-canonical');
const { classifyStoredRevisionPair } = require('./sensor-assignment-stored-canonical');

const MAX_SAFE = Number.MAX_SAFE_INTEGER;
const CONTROL_ARTIFACT_MAX_BYTES = 1048576; // 1 MiB
const HISTORICAL_SEALS_MAX_COUNT = 4096;
const ASSIGNMENTS_MAX_COUNT = 8;
const PAIR_DEADLINE_MS = 900000; // 15 minutes

const HEX64 = /^[0-9a-f]{64}$/;
const HEX32 = /^[0-9a-f]{32}$/;
const UUID4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const MACHINE_ID = /^[A-Za-z0-9_-]{1,64}$/;
const BYTE_HEX = /^(?:[0-9a-f]{2})*$/;

const B_KEYS = Object.freeze([
  'recovery_id',
  'recovery_root_id',
  'installation_id',
  'archive_sha256',
  'dla_root_sha256',
  'owner_input_sha256',
  'endpoint',
  'node_id',
  'fresh_credential_id',
  'operation_id'
]);

const fatalUtf8Decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

function canonicalError(message, code = 'SENSOR_RECOVERY_CANONICAL_INVALID') {
  return Object.assign(new Error(message), { code });
}

function decodeFatalUtf8(raw) {
  if (Buffer.isBuffer(raw)) {
    try {
      const decoded = fatalUtf8Decoder.decode(raw);
      if (decoded.charCodeAt(0) === 0xFEFF) {
        throw canonicalError('Input contains forbidden byte-order mark (BOM).');
      }
      return decoded;
    } catch (err) {
      if (err.code === 'SENSOR_RECOVERY_CANONICAL_INVALID') throw err;
      throw canonicalError('Input contains invalid UTF-8 bytes.');
    }
  }
  if (typeof raw === 'string') {
    if (raw.charCodeAt(0) === 0xFEFF) {
      throw canonicalError('Input contains forbidden byte-order mark (BOM).');
    }
    const buf = Buffer.from(raw, 'utf8');
    try {
      const decoded = fatalUtf8Decoder.decode(buf);
      if (decoded !== raw) throw new Error('mismatch');
      return decoded;
    } catch (_) {
      throw canonicalError('Input contains invalid UTF-8 or unpaired surrogates.');
    }
  }
  throw canonicalError('Input must be a string or Buffer.');
}

function exactKeys(value, expectedKeys, name) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw canonicalError(`${name} must be a JSON object.`);
  }
  const actualKeys = Object.keys(value);
  if (actualKeys.length !== expectedKeys.length) {
    throw canonicalError(`${name} has unexpected or missing keys.`);
  }
  for (let i = 0; i < expectedKeys.length; i += 1) {
    if (actualKeys[i] !== expectedKeys[i] || !Object.hasOwn(value, expectedKeys[i])) {
      throw canonicalError(`${name} keys must strictly match expected order.`);
    }
  }
}

function normalizeHex(value, length = 64, name = 'hash') {
  if (typeof value !== 'string') throw canonicalError(`${name} must be a string.`);
  if (length === 64 && !HEX64.test(value)) throw canonicalError(`${name} must be 64 lowercase hexadecimal characters.`);
  if (length === 32 && !HEX32.test(value)) throw canonicalError(`${name} must be 32 lowercase hexadecimal characters.`);
  return value;
}

function normalizeUuid(value, name = 'operation_id') {
  if (typeof value !== 'string') throw canonicalError(`${name} must be a string.`);
  if (!UUID4.test(value)) {
    throw canonicalError(`${name} must be lowercase UUID v4.`);
  }
  return value;
}

function normalizeMachineId(value, name = 'id') {
  if (typeof value !== 'string') throw canonicalError(`${name} must be a string.`);
  if (!MACHINE_ID.test(value)) {
    throw canonicalError(`${name} must be a valid machine identifier.`);
  }
  return value;
}

function normalizeSafeInt(value, name = 'integer', min = 0, max = MAX_SAFE) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || Object.is(value, -0) || value < min || value > max) {
    throw canonicalError(`${name} must be a safe integer between ${min} and ${max}.`);
  }
  return value;
}

function normalizePositiveSafeInt(value, name = 'fence') {
  return normalizeSafeInt(value, name, 1, MAX_SAFE);
}

function normalizeByteHex(value, name = 'payload_hex') {
  if (typeof value !== 'string') throw canonicalError(`${name} must be a string.`);
  if (!BYTE_HEX.test(value)) {
    throw canonicalError(`${name} must be strict even-length lowercase byte hexadecimal characters.`);
  }
  return value;
}

function normalizeEndpoint(value, { isolatedLoopback = false } = {}) {
  if (typeof value !== 'string') throw canonicalError('endpoint must be a string.');
  const portMatch = /:([0-9]+)$/.exec(value);
  if (portMatch) {
    const portStr = portMatch[1];
    const port = Number(portStr);
    if (port < 1 || port > 65535) throw canonicalError('endpoint port is out of range.');
    if (String(port) !== portStr) throw canonicalError('endpoint port has leading zeros.');
    if (value.startsWith('https://') && port === 443) {
      throw canonicalError('explicit default port 443 is noncanonical for HTTPS endpoint.');
    }
  }
  if (value.startsWith('https://')) {
    if (!/^https:\/\/[a-z0-9.-]+(?::[1-9][0-9]{0,4})?$/.test(value) || value.includes('@')) {
      throw canonicalError('endpoint must be a canonical HTTPS origin.');
    }
    let parsed;
    try {
      parsed = new URL(value);
    } catch (_) {
      throw canonicalError('endpoint must be a canonical HTTPS origin.');
    }
    if (parsed.origin !== value) {
      throw canonicalError('endpoint must be a canonical HTTPS origin with no userinfo, path, query, or fragment.');
    }
    return value;
  }
  if (value.startsWith('http://')) {
    if (isolatedLoopback !== true) {
      throw canonicalError('HTTP endpoint permitted only for explicitly isolated literal-loopback tests.');
    }
    if (!/^http:\/\/(?:127\.0\.0\.1|\[::1\]):[1-9][0-9]{0,4}$/.test(value) || value.includes('@')) {
      throw canonicalError('endpoint must be a literal loopback HTTP origin with explicit port.');
    }
    return value;
  }
  throw canonicalError('endpoint must be a canonical HTTPS origin.');
}

function validateCanonicalTerrarium(value, name = 'terrarium_id') {
  if (typeof value !== 'string') throw canonicalError(`${name} must be a string.`);
  const normalized = canonical.normalizeTerrarium(value);
  if (value !== normalized) {
    throw canonicalError(`${name} must be in exact canonical form.`);
  }
  return value;
}

function validateCanonicalLabel(value, name = 'label') {
  if (typeof value !== 'string') throw canonicalError(`${name} must be a string.`);
  if (value.toLowerCase() === 'heater') {
    throw canonicalError('Heater scope is not permitted as a pointer label.');
  }
  const normalized = canonical.normalizeLabel(value);
  if (value !== normalized) {
    throw canonicalError(`${name} must be in exact canonical form.`);
  }
  return value;
}

function utf8Compare(a, b) {
  return Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
}

function scopeCompare(a, b) {
  return utf8Compare(a.terrarium_id, b.terrarium_id) || utf8Compare(a.label, b.label);
}

function historicalSealCompare(a, b) {
  return scopeCompare(a.pointer, b.pointer) ||
    utf8Compare(a.pointer.producer_id, b.pointer.producer_id) ||
    utf8Compare(a.pointer.generation_id, b.pointer.generation_id);
}

function canonicalBytes(value) {
  return canonical.jsonBytes(value);
}

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function normalizeBindingB(input, { isolatedLoopback = false, standalone = true } = {}) {
  if (standalone) {
    exactKeys(input, B_KEYS, 'common_binding_B');
  }
  const recovery_id = normalizeHex(input.recovery_id, 32, 'recovery_id');
  const recovery_root_id = normalizeUuid(input.recovery_root_id, 'recovery_root_id');
  const installation_id = normalizeUuid(input.installation_id, 'installation_id');
  const archive_sha256 = normalizeHex(input.archive_sha256, 64, 'archive_sha256');
  const dla_root_sha256 = normalizeHex(input.dla_root_sha256, 64, 'dla_root_sha256');
  const owner_input_sha256 = normalizeHex(input.owner_input_sha256, 64, 'owner_input_sha256');
  const endpoint = normalizeEndpoint(input.endpoint, { isolatedLoopback });
  const node_id = normalizeMachineId(input.node_id, 'node_id');
  const fresh_credential_id = normalizeMachineId(input.fresh_credential_id, 'fresh_credential_id');
  const operation_id = normalizeUuid(input.operation_id, 'operation_id');

  return {
    recovery_id,
    recovery_root_id,
    installation_id,
    archive_sha256,
    dla_root_sha256,
    owner_input_sha256,
    endpoint,
    node_id,
    fresh_credential_id,
    operation_id
  };
}

function normalizeRevision(input, { kind = 'current', role = 'config' } = {}) {
  exactKeys(input, ['id', 'sha256', 'payload_hex'], 'revision');
  const id = normalizeMachineId(input.id, 'revision id');
  const hashVal = normalizeHex(input.sha256, 64, 'revision sha256');
  const payloadHex = normalizeByteHex(input.payload_hex, 'revision payload_hex');
  const payloadBytes = Buffer.from(payloadHex, 'hex');
  const expectedHash = sha256(payloadBytes);
  if (hashVal !== expectedHash) {
    throw canonicalError('Revision sha256 does not match recomputed payload hash.');
  }

  const payloadText = decodeFatalUtf8(payloadBytes);

  if (kind === 'current') {
    const maxBytes = role === 'calibration' ? 128 : 512;
    if (payloadBytes.length > maxBytes) {
      throw canonicalError(`${role} revision payload exceeds maximum of ${maxBytes} bytes.`);
    }
  }

  return {
    id,
    sha256: expectedHash,
    payload_hex: payloadHex,
    _payloadText: payloadText
  };
}

function normalizePointer(input, { kind = 'current' } = {}) {
  exactKeys(input, ['terrarium_id', 'label', 'producer_id', 'generation_id', 'fence', 'config_revision', 'calibration_revision'], 'pointer');
  const terrarium_id = validateCanonicalTerrarium(input.terrarium_id);
  const label = validateCanonicalLabel(input.label);
  const producer_id = normalizeMachineId(input.producer_id, 'producer_id');
  const generation_id = normalizeMachineId(input.generation_id, 'generation_id');
  const fence = normalizePositiveSafeInt(input.fence, 'fence');

  const config_revision = normalizeRevision(input.config_revision, { kind, role: 'config' });
  const calibration_revision = normalizeRevision(input.calibration_revision, { kind, role: 'calibration' });

  let channel = null;
  if (kind === 'current') {
    let decoded;
    try {
      decoded = JSON.parse(config_revision._payloadText);
    } catch (_) {
      throw canonicalError('Config revision payload is invalid JSON.');
    }
    channel = decoded && Number.isInteger(decoded.channel) ? decoded.channel : -1;
    classifyStoredRevisionPair(
      { id: config_revision.id, sha256: config_revision.sha256, payload: config_revision._payloadText },
      { id: calibration_revision.id, sha256: calibration_revision.sha256, payload: calibration_revision._payloadText },
      { channel, terrarium: terrarium_id, label }
    );
  }

  const pointer = {
    terrarium_id,
    label,
    producer_id,
    generation_id,
    fence,
    config_revision: {
      id: config_revision.id,
      sha256: config_revision.sha256,
      payload_hex: config_revision.payload_hex
    },
    calibration_revision: {
      id: calibration_revision.id,
      sha256: calibration_revision.sha256,
      payload_hex: calibration_revision.payload_hex
    }
  };
  if (kind === 'current') {
    // Physical channel is derived from the current config revision profile and is never serialized.
    Object.defineProperty(pointer, '_channel', { value: channel, enumerable: false });
  }
  return pointer;
}

function normalizeActiveObservation(input) {
  exactKeys(input, ['pointer', 'counter_at_attestation'], 'active_observation');
  const pointer = normalizePointer(input.pointer, { kind: 'current' });
  const counter_at_attestation = normalizeSafeInt(input.counter_at_attestation, 'counter_at_attestation', 0);
  return { pointer, counter_at_attestation };
}

function normalizeTailSeal(input) {
  exactKeys(input, ['pointer', 'final_sequence'], 'tail_seal');
  const pointer = normalizePointer(input.pointer, { kind: 'historical' });
  const final_sequence = normalizeSafeInt(input.final_sequence, 'final_sequence', 0);
  return { pointer, final_sequence };
}

function normalizeMaximumFence(input) {
  exactKeys(input, ['terrarium_id', 'label', 'max_known_fence'], 'max_known_fence');
  const terrarium_id = validateCanonicalTerrarium(input.terrarium_id);
  const label = validateCanonicalLabel(input.label);
  const max_known_fence = normalizeSafeInt(input.max_known_fence, 'max_known_fence', 0);
  return { terrarium_id, label, max_known_fence };
}

function normalizeApprovedScope(input) {
  exactKeys(input, ['terrarium_id', 'label', 'max_archived_fence', 'config_revision', 'calibration_revision'], 'approved_scope');
  const terrarium_id = validateCanonicalTerrarium(input.terrarium_id);
  const label = validateCanonicalLabel(input.label);
  const max_archived_fence = normalizeSafeInt(input.max_archived_fence, 'max_archived_fence', 0);
  const config_revision = normalizeRevision(input.config_revision, { kind: 'current', role: 'config' });
  const calibration_revision = normalizeRevision(input.calibration_revision, { kind: 'current', role: 'calibration' });

  let decoded;
  try {
    decoded = JSON.parse(config_revision._payloadText);
  } catch (_) {
    throw canonicalError('Config revision payload is invalid JSON.');
  }
  const channel = decoded && Number.isInteger(decoded.channel) ? decoded.channel : -1;
  if (channel < 0 || channel > 7) {
    throw canonicalError('Config payload channel must be an integer between 0 and 7.');
  }
  classifyStoredRevisionPair(
    { id: config_revision.id, sha256: config_revision.sha256, payload: config_revision._payloadText },
    { id: calibration_revision.id, sha256: calibration_revision.sha256, payload: calibration_revision._payloadText },
    { channel, terrarium: terrarium_id, label }
  );

  return {
    terrarium_id,
    label,
    max_archived_fence,
    config_revision: {
      id: config_revision.id,
      sha256: config_revision.sha256,
      payload_hex: config_revision.payload_hex
    },
    calibration_revision: {
      id: calibration_revision.id,
      sha256: calibration_revision.sha256,
      payload_hex: calibration_revision.payload_hex
    },
    _channel: channel
  };
}

module.exports = {
  MAX_SAFE,
  CONTROL_ARTIFACT_MAX_BYTES,
  HISTORICAL_SEALS_MAX_COUNT,
  ASSIGNMENTS_MAX_COUNT,
  PAIR_DEADLINE_MS,
  HEX64,
  HEX32,
  UUID4,
  MACHINE_ID,
  BYTE_HEX,
  B_KEYS,
  canonicalError,
  decodeFatalUtf8,
  exactKeys,
  normalizeHex,
  normalizeUuid,
  normalizeMachineId,
  normalizeSafeInt,
  normalizePositiveSafeInt,
  normalizeByteHex,
  normalizeEndpoint,
  validateCanonicalTerrarium,
  validateCanonicalLabel,
  normalizeBindingB,
  normalizeRevision,
  normalizePointer,
  normalizeActiveObservation,
  normalizeTailSeal,
  normalizeMaximumFence,
  normalizeApprovedScope,
  utf8Compare,
  scopeCompare,
  historicalSealCompare,
  canonicalBytes,
  sha256
};
