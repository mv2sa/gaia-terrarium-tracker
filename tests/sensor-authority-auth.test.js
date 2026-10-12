'use strict';

const crypto = require('crypto');
const {
  PROTOCOL_VERSION, INGEST_PATH, PROOF_PATH, PROVISIONING_PATH, SIGNED_FIELDS,
  canonicalSignedRequest, signSignedRequest, verifySignedRequest
} = require('../lib/sensor-authority-auth');

const SECRET = Buffer.alloc(32, 9);
const BODY = Buffer.from('{"events":[]}', 'utf8');
const BODY_DIGEST = crypto.createHash('sha256').update(BODY).digest('hex');
const NONCE = 'a'.repeat(64);
const NOW = 1_760_000_000_000;

function fieldsFor(overrides = {}) {
  return {
    protocol_version: PROTOCOL_VERSION,
    method: 'POST',
    path: INGEST_PATH,
    credential_id: 'cred-1',
    node_id: 'node-1',
    batch_id: 'batch-1',
    generation_id: 'gen-1',
    fence: '3',
    body_sha256: BODY_DIGEST,
    timestamp: String(NOW / 1000),
    nonce: NONCE,
    ...overrides
  };
}

function headersFor(overrides = {}, signatureOverride) {
  const fields = fieldsFor(overrides);
  const headers = {};
  for (const [header, key] of SIGNED_FIELDS) headers[header] = fields[key];
  headers['x-tt-signature'] = signatureOverride ?? signSignedRequest(SECRET, fields);
  return headers;
}

const verify = (headers, extra = {}) => verifySignedRequest({ headers, rawBody: BODY, path: INGEST_PATH, secret: SECRET, now: () => NOW, ...extra });
const rejects = (headers, code, extra) => expect(() => verify(headers, extra)).toThrow(expect.objectContaining({ code }));

test('canonical lines are frozen in the contract order and LF terminated', () => {
  expect(canonicalSignedRequest(fieldsFor())).toBe([
    `protocol_version:${PROTOCOL_VERSION}`,
    'method:POST',
    `path:${INGEST_PATH}`,
    'credential_id:cred-1',
    'node_id:node-1',
    'batch_id:batch-1',
    'generation_id:gen-1',
    'fence:3',
    `body_sha256:${BODY_DIGEST}`,
    `timestamp:${NOW / 1000}`,
    `nonce:${NONCE}`
  ].join('\n') + '\n');
});

test('the signature is a frozen HMAC over the canonical lines', () => {
  // Independent expectation: computed here from the contract's canonical bytes, not by calling the
  // production signer, so a change to either the field order or the digest algorithm fails.
  const expected = crypto.createHmac('sha256', SECRET).update(canonicalSignedRequest(fieldsFor()), 'utf8').digest('hex');
  expect(signSignedRequest(SECRET, fieldsFor())).toBe(expected);
  expect(expected).toMatch(/^[0-9a-f]{64}$/);
});

test('accepts a request whose signature verifies against the resolved secret', () => {
  const result = verify(headersFor());
  expect(result).toMatchObject({ credentialId: 'cred-1', nodeId: 'node-1', nonce: NONCE });
  expect(result.fields.batch_id).toBe('batch-1');
  const proofFields = fieldsFor({ path: PROOF_PATH });
  const proofHeaders = {};
  for (const [header, key] of SIGNED_FIELDS) proofHeaders[header] = proofFields[key];
  proofHeaders['x-tt-signature'] = signSignedRequest(SECRET, proofFields);
  expect(verify(proofHeaders, { path: PROOF_PATH }).fields.path).toBe(PROOF_PATH);
  const provisioningFields = fieldsFor({ path: PROVISIONING_PATH, batch_id: 'provision-1', generation_id: 'provision', fence: '0' });
  const provisioningHeaders = {};
  for (const [header, key] of SIGNED_FIELDS) provisioningHeaders[header] = provisioningFields[key];
  provisioningHeaders['x-tt-signature'] = signSignedRequest(SECRET, provisioningFields);
  expect(verify(provisioningHeaders, { path: PROVISIONING_PATH }).fields.path).toBe(PROVISIONING_PATH);
});

test('rejects a correctly shaped but forged or wrong-secret signature', () => {
  rejects(headersFor({}, '0'.repeat(64)), 'SENSOR_AUTH_SIGNATURE_INVALID');
  rejects(headersFor({}, signSignedRequest(Buffer.alloc(32, 1), fieldsFor())), 'SENSOR_AUTH_SIGNATURE_INVALID');
  // A signature valid for different content must not authorize this request.
  rejects(headersFor({}, signSignedRequest(SECRET, fieldsFor({ fence: '9' }))), 'SENSOR_AUTH_SIGNATURE_INVALID');
  rejects(headersFor(), 'SENSOR_AUTH_SIGNATURE_INVALID', { secret: Buffer.alloc(32, 2) });
});

test('rejects unknown protocol headers while ignoring ordinary HTTP headers', () => {
  rejects({ ...headersFor(), 'x-tt-unknown': 'x' }, 'SENSOR_AUTH_HEADERS_INVALID');
  expect(verify({ ...headersFor(), 'content-type': 'application/json', 'user-agent': 'node' }).nonce).toBe(NONCE);
});

test('rejects a body that is not exact bytes', () => {
  expect(() => verify(headersFor(), { rawBody: '{"events":[]}' }))
    .toThrow(expect.objectContaining({ code: 'SENSOR_AUTH_BODY_INVALID' }));
});

test('rejects an unknown node route before reading any header', () => {
  expect(() => verifySignedRequest({ headers: {}, rawBody: BODY, path: '/api/node/v1/other', secret: SECRET, now: () => NOW }))
    .toThrow(expect.objectContaining({ code: 'SENSOR_AUTH_ROUTE_INVALID' }));
});

test('rejects missing, duplicated and non-string headers', () => {
  for (const [header] of SIGNED_FIELDS) {
    const headers = headersFor(); delete headers[header];
    rejects(headers, 'SENSOR_AUTH_HEADERS_INVALID');
  }
  const missingSignature = headersFor(); delete missingSignature['x-tt-signature'];
  rejects(missingSignature, 'SENSOR_AUTH_HEADERS_INVALID');
  rejects({ ...headersFor(), 'x-tt-nonce': [NONCE, NONCE] }, 'SENSOR_AUTH_HEADERS_INVALID');
});

test('rejects a mismatched envelope, identifier, number or digest shape', () => {
  rejects(headersFor({ protocol_version: 'v2' }), 'SENSOR_AUTH_REQUEST_INVALID');
  rejects(headersFor({ method: 'PUT' }), 'SENSOR_AUTH_REQUEST_INVALID');
  rejects(headersFor({ path: PROOF_PATH }), 'SENSOR_AUTH_REQUEST_INVALID');
  for (const key of ['credential_id', 'node_id', 'batch_id', 'generation_id']) {
    rejects(headersFor({ [key]: 'has space' }), 'SENSOR_AUTH_REQUEST_INVALID');
    rejects(headersFor({ [key]: 'has.dot' }), 'SENSOR_AUTH_REQUEST_INVALID');
    rejects(headersFor({ [key]: 'ümlaut' }), 'SENSOR_AUTH_REQUEST_INVALID');
    rejects(headersFor({ [key]: 'x'.repeat(65) }), 'SENSOR_AUTH_REQUEST_INVALID');
  }
  rejects(headersFor({ fence: '-1' }), 'SENSOR_AUTH_REQUEST_INVALID');
  rejects(headersFor({ fence: '01' }), 'SENSOR_AUTH_REQUEST_INVALID');
  rejects(headersFor({ timestamp: 'soon' }), 'SENSOR_AUTH_REQUEST_INVALID');
  rejects(headersFor({ nonce: 'ab' }), 'SENSOR_AUTH_REQUEST_INVALID');
  rejects(headersFor({ body_sha256: 'ab' }), 'SENSOR_AUTH_REQUEST_INVALID');
  rejects(headersFor({}, 'A'.repeat(64)), 'SENSOR_AUTH_REQUEST_INVALID');
});

test('accepts only URL-safe machine identifier punctuation', () => {
  for (const key of ['credential_id', 'node_id', 'batch_id', 'generation_id']) {
    expect(verify(headersFor({ [key]: 'A_Z-9' })).fields[key]).toBe('A_Z-9');
    rejects(headersFor({ [key]: 'id/slash' }), 'SENSOR_AUTH_REQUEST_INVALID');
  }
});

test('rejects a body digest that does not cover the exact bytes', () => {
  rejects(headersFor({ body_sha256: crypto.createHash('sha256').update('other').digest('hex') }), 'SENSOR_AUTH_BODY_DIGEST_MISMATCH');
  expect(() => verify(headersFor(), { rawBody: Buffer.from('{"events":[1]}') }))
    .toThrow(expect.objectContaining({ code: 'SENSOR_AUTH_BODY_DIGEST_MISMATCH' }));
});

test('rejects stale and future-dated requests before hashing the body', () => {
  const hashing = { createHash: () => { throw new Error('body must not be hashed for a stale request'); }, createHmac: crypto.createHmac, timingSafeEqual: crypto.timingSafeEqual };
  rejects(headersFor(), 'SENSOR_AUTH_REQUEST_STALE', { now: () => NOW + 30001, cryptoImpl: hashing });
  rejects(headersFor(), 'SENSOR_AUTH_REQUEST_STALE', { now: () => NOW - 30001 });
  expect(verify(headersFor(), { now: () => NOW + 30000 }).nonce).toBe(NONCE);
  expect(verify(headersFor(), { now: () => NOW + 60000, skewMs: 60000 }).nonce).toBe(NONCE);
});
