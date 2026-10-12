'use strict';

const crypto = require('crypto');

// Signed request v1 (docs/features/blue-whale-bw07-authority.md). This module is pure: it verifies,
// it never touches a database, a credential store, or a nonce ledger. The caller resolves the
// credential secret and owns replay/authorization state, so every rejection here is decidable from
// the request bytes plus that secret, and happens before any mutation.
const PROTOCOL_VERSION = 'v1';
const INGEST_PATH = '/api/node/v1/sensor-batches';
const PROOF_PATH = '/api/node/v1/credentials/proof';
const PROVISIONING_PATH = '/api/node/v1/provisioning';
// The isolated R1 recovery replay route shares the exact v1 signed-request envelope. It is never
// part of the production allowlist: production callers keep the narrow default below and the R1
// dispatcher must opt in explicitly.
const RECOVERY_REPLAY_PATH = '/api/node/r1/recovery-replay';
const PRODUCTION_PATHS = Object.freeze([INGEST_PATH, PROOF_PATH, PROVISIONING_PATH]);
const MAX_SKEW_MS = 30000;
const HEX_64 = /^[0-9a-f]{64}$/;
const UNSIGNED_DECIMAL = /^(0|[1-9][0-9]*)$/;
const MACHINE_ID = /^[A-Za-z0-9_-]{1,64}$/;

// Header name -> canonical line key, in the exact signing order the contract freezes.
const SIGNED_FIELDS = Object.freeze([
  ['x-tt-protocol-version', 'protocol_version'],
  ['x-tt-method', 'method'],
  ['x-tt-path', 'path'],
  ['x-tt-credential-id', 'credential_id'],
  ['x-tt-node-id', 'node_id'],
  ['x-tt-batch-id', 'batch_id'],
  ['x-tt-generation-id', 'generation_id'],
  ['x-tt-fence', 'fence'],
  ['x-tt-body-sha256', 'body_sha256'],
  ['x-tt-timestamp', 'timestamp'],
  ['x-tt-nonce', 'nonce']
]);
const SIGNATURE_HEADER = 'x-tt-signature';
const ALLOWED_HEADERS = new Set([...SIGNED_FIELDS.map(([header]) => header), SIGNATURE_HEADER]);

function authError(code, message, status = 401) {
  return Object.assign(new Error(message), { code, status });
}

// Node lowercases header names and represents a repeated header as an array, so an array is exactly
// the duplicate case the contract requires us to reject rather than silently take the first value.
function singleHeader(headers, name) {
  const value = headers[name];
  if (typeof value !== 'string') throw authError('SENSOR_AUTH_HEADERS_INVALID', 'Signed request headers are invalid.', 400);
  return value;
}

function canonicalSignedRequest(fields) {
  return SIGNED_FIELDS.map(([, key]) => `${key}:${fields[key]}`).join('\n') + '\n';
}

function signSignedRequest(secret, fields, cryptoImpl = crypto) {
  return cryptoImpl.createHmac('sha256', secret).update(canonicalSignedRequest(fields), 'utf8').digest('hex');
}

// Both operands are validated as 64-lowercase-hex by the caller before this runs, so the buffers are
// always equal length and timingSafeEqual cannot throw. Validating shape first is what keeps a
// forged signature a clean refusal rather than a 500.
function constantTimeHexEqual(expected, provided, cryptoImpl) {
  return cryptoImpl.timingSafeEqual(Buffer.from(expected, 'hex'), Buffer.from(provided, 'hex'));
}

// Verifies a signed node request end to end. `secret` is the resolved credential secret; callers
// still own credential state (revoked/unproven), nonce replay, and fence/generation authority.
function verifySignedRequest({ headers, rawBody, path, secret, now, skewMs = MAX_SKEW_MS, cryptoImpl = crypto, allowedPaths = PRODUCTION_PATHS }) {
  if (!Array.isArray(allowedPaths) || !allowedPaths.includes(path)) throw authError('SENSOR_AUTH_ROUTE_INVALID', 'Signed request route is invalid.', 404);
  // The signature covers the exact transmitted bytes, so anything already decoded cannot be
  // re-derived faithfully. Refuse rather than silently re-encoding a string back to bytes.
  if (!Buffer.isBuffer(rawBody)) throw authError('SENSOR_AUTH_BODY_INVALID', 'Signed request body must be exact bytes.', 400);
  // The X-TT-* namespace is exact: an unknown protocol header may mean a different protocol version
  // or an injected field, so fail closed instead of ignoring it. Ordinary HTTP headers are untouched.
  for (const name of Object.keys(headers)) {
    if (name.startsWith('x-tt-') && !ALLOWED_HEADERS.has(name)) throw authError('SENSOR_AUTH_HEADERS_INVALID', 'Signed request headers are invalid.', 400);
  }
  const fields = {};
  for (const [header, key] of SIGNED_FIELDS) fields[key] = singleHeader(headers, header);
  const signature = singleHeader(headers, SIGNATURE_HEADER);

  if (fields.protocol_version !== PROTOCOL_VERSION || fields.method !== 'POST' || fields.path !== path) {
    throw authError('SENSOR_AUTH_REQUEST_INVALID', 'Signed request envelope is invalid.', 400);
  }
  for (const key of ['credential_id', 'node_id', 'batch_id', 'generation_id']) {
    if (!MACHINE_ID.test(fields[key])) throw authError('SENSOR_AUTH_REQUEST_INVALID', 'Signed request identifiers are invalid.', 400);
  }
  if (!UNSIGNED_DECIMAL.test(fields.fence) || !UNSIGNED_DECIMAL.test(fields.timestamp)) {
    throw authError('SENSOR_AUTH_REQUEST_INVALID', 'Signed request numbers are invalid.', 400);
  }
  if (!HEX_64.test(fields.nonce) || !HEX_64.test(fields.body_sha256) || !HEX_64.test(signature)) {
    throw authError('SENSOR_AUTH_REQUEST_INVALID', 'Signed request digests are invalid.', 400);
  }
  // Freshness is decidable from headers alone, so reject before hashing a body up to the size limit.
  // Proxy clocks are not trusted: skew is measured against this server's own clock in both
  // directions, so a replayed old request and a future-dated one are refused alike.
  if (Math.abs(now() - Number(fields.timestamp) * 1000) > skewMs) {
    throw authError('SENSOR_AUTH_REQUEST_STALE', 'Signed request timestamp is outside the freshness window.');
  }
  // Recompute over the exact bytes before anything parses them, so the signature covers what the
  // server will actually read rather than a re-serialized interpretation of it.
  const digest = cryptoImpl.createHash('sha256').update(rawBody).digest('hex');
  if (!constantTimeHexEqual(digest, fields.body_sha256, cryptoImpl)) {
    throw authError('SENSOR_AUTH_BODY_DIGEST_MISMATCH', 'Signed request body digest does not match.', 400);
  }
  if (!constantTimeHexEqual(signSignedRequest(secret, fields, cryptoImpl), signature, cryptoImpl)) {
    throw authError('SENSOR_AUTH_SIGNATURE_INVALID', 'Signed request signature is invalid.');
  }
  return { fields, nonce: fields.nonce, credentialId: fields.credential_id, nodeId: fields.node_id };
}

// Explicit entry point for the isolated recovery replay plane. It reuses the shared verifier but
// allows exactly one non-production route. Production callers use `verifySignedRequest` directly and
// therefore keep the narrow three-path allowlist.
function verifyRecoveryReplayRequest(options) {
  if (!options || options.path !== RECOVERY_REPLAY_PATH) {
    throw authError('SENSOR_AUTH_ROUTE_INVALID', 'Signed request route is invalid.', 404);
  }
  return verifySignedRequest({ ...options, allowedPaths: [RECOVERY_REPLAY_PATH] });
}

module.exports = {
  PROTOCOL_VERSION,
  INGEST_PATH,
  PROOF_PATH,
  PROVISIONING_PATH,
  RECOVERY_REPLAY_PATH,
  SIGNED_FIELDS,
  canonicalSignedRequest,
  signSignedRequest,
  verifySignedRequest,
  verifyRecoveryReplayRequest
};
