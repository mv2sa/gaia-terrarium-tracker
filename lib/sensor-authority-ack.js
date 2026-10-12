'use strict';

const crypto = require('crypto');
const { INGEST_PATH } = require('./sensor-authority-auth');

// Shared, pure v1 sensor ACK wire codec (docs/features/blue-whale-bw07-authority.md).
//
// The production ingest route (lib/route-wiring/machine-routes.js) is the only live producer today,
// and the isolated R1 recovery replay plane reuses the exact same bytes and signature base over the
// route `/api/node/r1/recovery-replay`. There is one implementation, so a producer on either plane
// and a verifier on either language agree byte-for-byte.
//
// This module never touches a database, credential store, or delivery state. It serializes exact
// bytes and verifies an ACK signature; every rejection is decidable from bytes plus the resolved
// signer secret.

const ACK_PROTOCOL_VERSION = 'v1';
const ACK_BODY_MAX_BYTES = 4096;

// The frozen nine-key ACK body order. There is deliberately no `final_sequence` and no `events`
// field: `committed_through_sequence` is the batch-covered endpoint, including a gap marker's range
// end, never a generation seal.
const ACK_KEYS = Object.freeze([
  'batch_id',
  'committed_through_sequence',
  'fence',
  'generation_id',
  'node_id',
  'protocol_version',
  'request_body_sha256',
  'request_credential_id',
  'signing_credential_id'
]);

const HEX_64 = /^[0-9a-f]{64}$/;
const MACHINE_ID = /^[A-Za-z0-9_-]{1,64}$/;

class HostileAckError extends Error {
  constructor(message) {
    super(message);
    this.name = 'HostileAckError';
    this.code = 'SENSOR_ACK_HOSTILE';
  }
}

function ackError(code, message, status = 400) {
  return Object.assign(new Error(message), { code, status });
}

function isMachineId(value) {
  return typeof value === 'string' && MACHINE_ID.test(value);
}

function isSafeInt(value) {
  return typeof value === 'number' && Number.isSafeInteger(value);
}

// fence is a positive safe integer; committed_through_sequence is a nonnegative safe integer. A
// boolean, fraction, NaN/Infinity, negative zero, or out-of-safe-range value is never canonical.
function isPositiveSafeInt(value) {
  return isSafeInt(value) && value > 0;
}

function isNonNegativeSafeInt(value) {
  return isSafeInt(value) && value >= 0 && !Object.is(value, -0);
}

// Validates an ACK body object in its exact frozen key order with exact field types. Shared by
// serializeAck, ackSigningBase, and signAckHeaders so a producer can never normalize a malformed
// number or emit a noncanonical body.
function validateAckObject(ack) {
  if (!ack || typeof ack !== 'object' || Array.isArray(ack)) {
    throw ackError('SENSOR_ACK_FIELDS_INVALID', 'ACK body is invalid.');
  }
  const keys = Object.keys(ack);
  if (keys.length !== ACK_KEYS.length || keys.some((key, index) => key !== ACK_KEYS[index])) {
    throw ackError('SENSOR_ACK_FIELDS_INVALID', 'ACK body keys are not the frozen order.');
  }
  if (ack.protocol_version !== ACK_PROTOCOL_VERSION) {
    throw ackError('SENSOR_ACK_FIELDS_INVALID', 'ACK protocol version is invalid.');
  }
  if (!isMachineId(ack.batch_id) || !isMachineId(ack.generation_id) || !isMachineId(ack.node_id)) {
    throw ackError('SENSOR_ACK_FIELDS_INVALID', 'ACK identifiers are invalid.');
  }
  if (!isMachineId(ack.request_credential_id) || !isMachineId(ack.signing_credential_id)) {
    throw ackError('SENSOR_ACK_FIELDS_INVALID', 'ACK credentials are invalid.');
  }
  if (!isPositiveSafeInt(ack.fence) || !isNonNegativeSafeInt(ack.committed_through_sequence)) {
    throw ackError('SENSOR_ACK_FIELDS_INVALID', 'ACK numbers are invalid.');
  }
  if (typeof ack.request_body_sha256 !== 'string' || !HEX_64.test(ack.request_body_sha256)) {
    throw ackError('SENSOR_ACK_FIELDS_INVALID', 'ACK request digest is invalid.');
  }
  return ack;
}

// Builds the canonical ACK object in frozen key order. Inputs are the already-resolved producer and
// request facts; validation is intentionally strict so a malformed producer cannot emit noncanonical
// bytes that a peer would reject.
function buildAck({
  batchId,
  committedThroughSequence,
  fence,
  generationId,
  nodeId,
  requestBodySha256,
  requestCredentialId,
  signingCredentialId
}) {
  if (!isMachineId(batchId) || !isMachineId(generationId) || !isMachineId(nodeId)) {
    throw ackError('SENSOR_ACK_FIELDS_INVALID', 'ACK identifiers are invalid.');
  }
  if (!isMachineId(requestCredentialId) || !isMachineId(signingCredentialId)) {
    throw ackError('SENSOR_ACK_FIELDS_INVALID', 'ACK credentials are invalid.');
  }
  if (!isPositiveSafeInt(fence) || !isNonNegativeSafeInt(committedThroughSequence)) {
    throw ackError('SENSOR_ACK_FIELDS_INVALID', 'ACK numbers are invalid.');
  }
  if (typeof requestBodySha256 !== 'string' || !HEX_64.test(requestBodySha256)) {
    throw ackError('SENSOR_ACK_FIELDS_INVALID', 'ACK request digest is invalid.');
  }
  return {
    batch_id: batchId,
    committed_through_sequence: committedThroughSequence,
    fence,
    generation_id: generationId,
    node_id: nodeId,
    protocol_version: ACK_PROTOCOL_VERSION,
    request_body_sha256: requestBodySha256,
    request_credential_id: requestCredentialId,
    signing_credential_id: signingCredentialId
  };
}

// Exact compact UTF-8 JSON, no whitespace, no trailing LF. Callers transmit these exact bytes.
// The size bound is enforced before field validation so an over-quota body is refused without
// parsing; then the body is validated field-by-field, so a malformed number is refused rather than
// silently normalized by JSON.stringify.
function serializeAck(ack) {
  if (!ack || typeof ack !== 'object' || Array.isArray(ack)) {
    throw ackError('SENSOR_ACK_FIELDS_INVALID', 'ACK body is invalid.');
  }
  const bytes = Buffer.from(JSON.stringify(ack), 'utf8');
  if (bytes.length > ACK_BODY_MAX_BYTES) {
    throw ackError('SENSOR_ACK_BODY_TOO_LARGE', 'ACK body exceeds the 4 KiB quota.', 503);
  }
  validateAckObject(ack);
  return bytes;
}

// The exact LF-terminated HMAC base frozen by the authority contract. `path` is the request route:
// the production ingest path or the isolated recovery replay path.
function ackSigningBase(ack, path = INGEST_PATH, cryptoImpl = crypto) {
  validateAckObject(ack);
  return Buffer.from([
    `protocol_version:${ACK_PROTOCOL_VERSION}`,
    'method:POST',
    `path:${path}`,
    `node_id:${ack.node_id}`,
    `batch_id:${ack.batch_id}`,
    `generation_id:${ack.generation_id}`,
    `fence:${ack.fence}`,
    `request_credential_id:${ack.request_credential_id}`,
    `signing_credential_id:${ack.signing_credential_id}`,
    `request_body_sha256:${ack.request_body_sha256}`,
    `committed_through_sequence:${ack.committed_through_sequence}`,
    `body_sha256:${cryptoImpl.createHash('sha256').update(serializeAck(ack)).digest('hex')}`
  ].join('\n') + '\n', 'utf8');
}

// Produces the four mandatory ACK response headers from exact body bytes.
//
// The nine-key body is ALWAYS validated for exact ordered keys, exact field types, and protocol
// version, whether the caller passes `ack` or only the raw bytes. The requested
// `signerCredentialId` must equal the body's own `signing_credential_id`: a mismatch is refused, and
// the field is NEVER overwritten to sign a different body. The signature covers the actual
// validated `ackBytes`, so a whitespace, duplicate-key, wrong-protocol, or unknown-field body cannot
// be signed.
function signAckHeaders({ ackBytes, ack, path = INGEST_PATH, signerCredentialId, signerSecret, cryptoImpl = crypto }) {
  if (!Buffer.isBuffer(ackBytes)) throw ackError('SENSOR_ACK_FIELDS_INVALID', 'ACK bytes must be exact bytes.');
  if (typeof signerCredentialId !== 'string' || !MACHINE_ID.test(signerCredentialId)) {
    throw ackError('SENSOR_ACK_SIGNER_INVALID', 'ACK signer credential is invalid.', 503);
  }
  if (!(typeof signerSecret === 'string' || Buffer.isBuffer(signerSecret))) {
    throw ackError('SENSOR_ACK_SIGNER_INVALID', 'ACK signer secret is unavailable.', 503);
  }

  let fields;
  if (ack !== undefined && ack !== null) {
    fields = validateAckObject(ack);
    if (!serializeAck(fields).equals(ackBytes)) {
      throw ackError('SENSOR_ACK_FIELDS_INVALID', 'ACK body bytes do not match the ACK fields.');
    }
  } else {
    let parsed;
    try {
      parsed = JSON.parse(ackBytes.toString('utf8'));
    } catch (_) {
      throw ackError('SENSOR_ACK_FIELDS_INVALID', 'ACK body bytes are not valid JSON.');
    }
    fields = validateAckObject(parsed);
    if (!serializeAck(fields).equals(ackBytes)) {
      throw ackError('SENSOR_ACK_FIELDS_INVALID', 'ACK body bytes are not canonical.');
    }
  }

  if (fields.signing_credential_id !== signerCredentialId) {
    throw ackError('SENSOR_ACK_SIGNER_INVALID', 'ACK body signer does not match the requested signing credential.', 503);
  }

  const digest = cryptoImpl.createHash('sha256').update(ackBytes).digest('hex');
  const base = ackSigningBase(fields, path, cryptoImpl);
  return {
    'X-TT-ACK-Protocol-Version': ACK_PROTOCOL_VERSION,
    'X-TT-ACK-Body-SHA256': digest,
    'X-TT-ACK-Signing-Credential-Id': signerCredentialId,
    'X-TT-ACK-Signature': cryptoImpl.createHmac('sha256', signerSecret).update(base).digest('hex')
  };
}

function readHeader(headers, name) {
  if (!headers || typeof headers !== 'object') return undefined;
  if (Object.prototype.hasOwnProperty.call(headers, name)) return headers[name];
  const lower = name.toLowerCase();
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === lower) return headers[key];
  }
  return undefined;
}

// Rejects any ACK header that appears twice, whether as a case alias (`X-TT-ACK-Signature` vs
// `x-tt-ack-signature` in a plain mapping) or as a same-name duplicate in the actual HTTP header
// list. `rawHeaders` is the flat `[name, value, name, value, ...]` list Node exposes, or an iterable
// of `[name, value]` pairs (WHATWG `Headers.raw()`/`entries()`). When a raw list is supplied it is
// authoritative because it preserves the real HTTP duplicate information a flattened object loses;
// otherwise the flattened `headers` object is scanned, where a repeated name can only appear as an
// array value. This runs BEFORE any lookup so a hidden duplicate can never be shadowed.
function assertNoDuplicateAckHeaders(headers, rawHeaders) {
  const seen = new Set();
  const record = (name) => {
    if (typeof name !== 'string') throw ackError('SENSOR_ACK_HEADERS_INVALID', 'Raw ACK headers are malformed.', 400);
    const lower = name.toLowerCase();
    if (!lower.startsWith('x-tt-ack-')) return;
    if (seen.has(lower)) {
      throw ackError('SENSOR_ACK_HEADERS_INVALID', 'Duplicate ACK header.', 400);
    }
    seen.add(lower);
  };

  if (rawHeaders !== undefined && rawHeaders !== null) {
    if (Array.isArray(rawHeaders) && !rawHeaders.some(Array.isArray)) {
      if (rawHeaders.length % 2 !== 0) throw ackError('SENSOR_ACK_HEADERS_INVALID', 'Raw ACK headers are malformed.', 400);
      for (let index = 0; index < rawHeaders.length; index += 2) record(rawHeaders[index]);
    } else if (typeof rawHeaders[Symbol.iterator] === 'function' && typeof rawHeaders !== 'string') {
      for (const entry of rawHeaders) {
        if (Array.isArray(entry) && entry.length === 2) record(entry[0]);
        else if (entry && typeof entry[Symbol.iterator] === 'function') {
          const pair = [...entry];
          if (pair.length >= 2) record(pair[0]);
          else throw ackError('SENSOR_ACK_HEADERS_INVALID', 'Raw ACK headers are malformed.', 400);
        } else {
          throw ackError('SENSOR_ACK_HEADERS_INVALID', 'Raw ACK headers are malformed.', 400);
        }
      }
    } else {
      throw ackError('SENSOR_ACK_HEADERS_INVALID', 'Raw ACK headers are malformed.', 400);
    }
    return;
  }

  if (headers && typeof headers === 'object') {
    for (const key of Object.keys(headers)) {
      const value = headers[key];
      // A flattened object can express a duplicate only as an array value; treat it as duplicate.
      if (key.toLowerCase().startsWith('x-tt-ack-') && Array.isArray(value)) throw ackError('SENSOR_ACK_HEADERS_INVALID', 'Duplicate ACK header.', 400);
      record(key);
    }
  }
}

// Verifies a v1 ACK end to end against pinned request/attempt facts.
//
// Returns the parsed ACK object on success. Returns null for an ACK that is malformed, unsigned,
// noncanonical, or bound to a different request/attempt; those are simply "not this ACK" and the
// caller acknowledges nothing. Raises HostileAckError when the claimed signer, signature encoding,
// or signature value is wrong, which is an active attack rather than a stale/mismatched response.
// Decodes exact bytes as fatal UTF-8, returning null on any malformed sequence (including a
// truncated multi-byte lead, overlong form, or unpaired surrogate encoded by a peer). A lone
// surrogate is also rejected: JSON.parse would silently accept it as a code unit, so the decode is
// the gate that a raw UTF-8 payload cannot smuggle through.
function decodeFatalUtf8OrNull(bytes) {
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch (_) {
    return null;
  }
}

function hasLoneSurrogate(text) {
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      if (index + 1 >= text.length) return true;
      const next = text.charCodeAt(index + 1);
      if (next < 0xdc00 || next > 0xdfff) return true;
      index += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

function verifyAckResponse({
  ackBytes,
  headers,
  rawHeaders,
  requestBytes,
  path = INGEST_PATH,
  batchId,
  nodeId,
  generationId,
  fence,
  requestCredentialId,
  signerCredentialId,
  signerSecret,
  cryptoImpl = crypto
}) {
  if (!Buffer.isBuffer(ackBytes) || !Buffer.isBuffer(requestBytes)) {
    throw ackError('SENSOR_ACK_FIELDS_INVALID', 'ACK and request bytes must be exact bytes.');
  }
  // Bound the received ACK before any hash or parse so an oversized response cannot force work.
  if (ackBytes.length > ACK_BODY_MAX_BYTES) return null;
  // Duplicate headers are rejected before any lookup, preserving raw HTTP duplicate information.
  assertNoDuplicateAckHeaders(headers, rawHeaders);

  const ackSha = readHeader(headers, 'X-TT-ACK-Body-SHA256');
  const protocolVersion = readHeader(headers, 'X-TT-ACK-Protocol-Version');
  if (protocolVersion !== ACK_PROTOCOL_VERSION || typeof ackSha !== 'string') return null;
  const digest = cryptoImpl.createHash('sha256').update(ackBytes).digest('hex');
  if (ackSha !== digest) return null;

  const claimedSigner = readHeader(headers, 'X-TT-ACK-Signing-Credential-Id');
  const claimedSignature = readHeader(headers, 'X-TT-ACK-Signature');
  if (claimedSigner !== signerCredentialId || typeof claimedSignature !== 'string' || !HEX_64.test(claimedSignature)) {
    throw new HostileAckError('Sensor ACK signer or signature encoding is invalid');
  }

  const requestDigest = cryptoImpl.createHash('sha256').update(requestBytes).digest('hex');

  const text = decodeFatalUtf8OrNull(ackBytes);
  if (text === null || hasLoneSurrogate(text)) return null;
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (_) {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  if (Object.keys(parsed).join('\0') !== ACK_KEYS.join('\0')) return null;
  if (!Buffer.from(JSON.stringify(parsed), 'utf8').equals(ackBytes)) return null;
  if (
    parsed.batch_id !== batchId ||
    parsed.generation_id !== generationId ||
    parsed.node_id !== nodeId ||
    parsed.fence !== fence ||
    parsed.protocol_version !== ACK_PROTOCOL_VERSION ||
    parsed.request_body_sha256 !== requestDigest ||
    parsed.request_credential_id !== requestCredentialId ||
    parsed.signing_credential_id !== claimedSigner ||
    !isNonNegativeSafeInt(parsed.committed_through_sequence)
  ) {
    return null;
  }

  const base = ackSigningBase(parsed, path, cryptoImpl);
  const expected = cryptoImpl.createHmac('sha256', signerSecret).update(base).digest('hex');
  if (!cryptoImpl.timingSafeEqual(Buffer.from(expected, 'hex'), Buffer.from(claimedSignature, 'hex'))) {
    throw new HostileAckError('Sensor ACK signature verification failed');
  }
  return parsed;
}

module.exports = {
  ACK_PROTOCOL_VERSION,
  ACK_BODY_MAX_BYTES,
  ACK_KEYS,
  HostileAckError,
  buildAck,
  serializeAck,
  ackSigningBase,
  signAckHeaders,
  verifyAckResponse
};
