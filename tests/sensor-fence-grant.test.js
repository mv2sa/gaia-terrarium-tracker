'use strict';

const crypto = require('crypto');
const { CONTRACT_VERSION, ARTIFACT_KEYS, createFenceGrant, verifyFenceGrant, fieldsFromCheckpoint, hmacBase, canonicalArtifact, artifactHash } = require('../lib/sensor-fence-grant');

const secret = Buffer.alloc(32, 0x42);
const fields = fieldsFromCheckpoint({ activationId: 'activation', nodeId: 'node', operationId: 'operation', authorizationSha256: 'a'.repeat(64), premapEvidenceManifestSha256: 'b'.repeat(64), grantedAtMs: 1000, authorizationExpiresAt: 2 });

test('creates the exact canonical v1 grant artifact and envelope', () => {
  const grant = createFenceGrant(fields, 'credential', secret);
  expect(JSON.parse(grant.artifact)).toEqual({ contract_version: CONTRACT_VERSION, ...fields });
  expect(Object.keys(JSON.parse(grant.artifact))).toEqual(ARTIFACT_KEYS);
  expect(grant.artifact.endsWith('\n')).toBe(true);
  expect(grant.artifact).not.toMatch(/\r\n/);
  expect(verifyFenceGrant(grant, secret)).toEqual({ contract_version: CONTRACT_VERSION, ...fields });
});

test('uses the length-prefixed v1 HMAC cross-vector', () => {
  const grant = createFenceGrant(fields, 'credential', secret);
  const expected = crypto.createHmac('sha256', secret).update(hmacBase(grant.artifact_sha256)).digest('hex');
  expect(grant.signature).toBe(expected);
  expect(() => verifyFenceGrant({ ...grant, signature: '0'.repeat(64) }, secret)).toThrow(expect.objectContaining({ code: 'SENSOR_FENCE_GRANT_SIGNATURE_INVALID' }));
});

test.each([
  ['one millisecond before expiry', { granted_at_ms: 1999 }, false],
  ['exact expiry', { granted_at_ms: 2000 }, true]
])('%s boundary', (_name, override, rejected) => {
  if (rejected) expect(() => createFenceGrant({ ...fields, ...override }, 'credential', secret)).toThrow(expect.objectContaining({ code: 'SENSOR_FENCE_GRANT_INVALID' }));
  else expect(() => createFenceGrant({ ...fields, ...override }, 'credential', secret)).not.toThrow();
});

test.each([
  null,
  [],
  { ...fields },
  { contract_version: 'wrong', ...fields },
  { contract_version: CONTRACT_VERSION, ...fields, activation_id: '' },
  { contract_version: CONTRACT_VERSION, ...fields, node_id: 'bad id' },
  { contract_version: CONTRACT_VERSION, ...fields, operation_id: 'x'.repeat(65) },
  { contract_version: CONTRACT_VERSION, ...fields, authorization_sha256: 'A'.repeat(64) },
  { contract_version: CONTRACT_VERSION, ...fields, premap_evidence_manifest_sha256: 'b'.repeat(63) },
  { contract_version: CONTRACT_VERSION, ...fields, granted_at_ms: 1.5 },
  { contract_version: CONTRACT_VERSION, ...fields, granted_at_ms: -1 },
  { contract_version: CONTRACT_VERSION, ...fields, authorization_expires_at: 1.5 },
  { contract_version: CONTRACT_VERSION, ...fields, authorization_expires_at: -1 }
])('rejects a noncanonical grant artifact %#', value => {
  expect(() => canonicalArtifact(value)).toThrow(expect.objectContaining({ code: 'SENSOR_FENCE_GRANT_INVALID' }));
});

test.each([
  ['', secret],
  ['bad id', secret],
  ['credential', 'not-a-buffer'],
  ['credential', Buffer.alloc(31)]
])('rejects invalid grant signer material %#', (credential, key) => {
  expect(() => createFenceGrant(fields, credential, key)).toThrow(expect.objectContaining({ code: 'SENSOR_FENCE_GRANT_SIGNER_INVALID' }));
});

test('rejects malformed, non-JSON, and noncanonical grant envelopes', () => {
  const grant = createFenceGrant(fields, 'credential', secret);
  const malformed = [
    null,
    [],
    { ...grant, extra: true },
    { ...grant, artifact: 1 },
    { ...grant, artifact_sha256: 'A'.repeat(64) },
    { ...grant, signature: 'A'.repeat(64) },
    { ...grant, signing_credential_id: 'bad id' },
    { ...grant, artifact_sha256: '0'.repeat(64) }
  ];
  for (const envelope of malformed) expect(() => verifyFenceGrant(envelope, secret)).toThrow(expect.objectContaining({ code: 'SENSOR_FENCE_GRANT_INVALID' }));

  const invalidJson = { ...grant, artifact: '{\n' };
  invalidJson.artifact_sha256 = artifactHash(invalidJson.artifact);
  invalidJson.signature = crypto.createHmac('sha256', secret).update(hmacBase(invalidJson.artifact_sha256)).digest('hex');
  expect(() => verifyFenceGrant(invalidJson, secret)).toThrow(expect.objectContaining({ code: 'SENSOR_FENCE_GRANT_INVALID' }));

  const noncanonicalArtifact = `${JSON.stringify({ contract_version: CONTRACT_VERSION, ...fields }, null, 1)}\n`;
  const noncanonical = { ...grant, artifact: noncanonicalArtifact, artifact_sha256: artifactHash(noncanonicalArtifact) };
  noncanonical.signature = crypto.createHmac('sha256', secret).update(hmacBase(noncanonical.artifact_sha256)).digest('hex');
  expect(() => verifyFenceGrant(noncanonical, secret)).toThrow(expect.objectContaining({ code: 'SENSOR_FENCE_GRANT_INVALID' }));
});
