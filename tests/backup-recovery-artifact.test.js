'use strict';

const crypto = require('node:crypto');
const {
  encodeProtectedCandidate, encodeRecoveryCandidate, decodeProtectedCandidate,
  decodeRecoveryCandidate, descriptorSha256, getArtifactFailure, MAX_ARTIFACT_BYTES
} = require('../lib/backup-recovery-artifact');
const { uuid } = require('./helpers/backup-key-material-fixtures');

function generatedMaterial() {
  const raw = crypto.randomBytes(32);
  try { return raw.toString('base64url'); }
  finally { raw.fill(0); }
}

function fingerprint(material) {
  const bytes = Buffer.from(material, 'utf8');
  try { return crypto.createHash('sha256').update(bytes).digest('hex'); }
  finally { bytes.fill(0); }
}

function createCandidate() {
  const material = generatedMaterial();
  const identity = { modelId: uuid(1), purpose: 'portable-backup', keyId: uuid(2), fingerprint: fingerprint(material) };
  const description = { ...identity, keyGeneration: 3, exportId: uuid(4), exportGeneration: 5, descriptorVersion: 1 };
  const protectedBytes = encodeProtectedCandidate(identity, material);
  const recoveryBytes = encodeRecoveryCandidate(description, material);
  const binding = { ...description, descriptorSha256: descriptorSha256(recoveryBytes) };
  return { material, identity, description, protectedBytes, recoveryBytes, binding };
}

function expectCode(action, code) {
  try { action(); throw new Error('expected a fixed codec refusal'); }
  catch (error) {
    expect(error.code).toBe(code);
    expect(error.message).toBe(code);
    expect(error.cause).toBeUndefined();
  }
}

test('canonical protected and recovery candidates round-trip 43-byte passphrase material with fixed field order', () => {
  const fixture = createCandidate();
  const protectedText = fixture.protectedBytes.toString('utf8');
  const recoveryText = fixture.recoveryBytes.toString('utf8');
  expect(protectedText.endsWith('\n')).toBe(true);
  expect(recoveryText.endsWith('\n')).toBe(true);
  expect(Object.keys(JSON.parse(protectedText))).toEqual([
    'format', 'version', 'modelId', 'purpose', 'keyId', 'fingerprint', 'encoding', 'material'
  ]);
  expect(Object.keys(JSON.parse(recoveryText))).toEqual([
    'format', 'version', 'modelId', 'purpose', 'keyId', 'fingerprint', 'keyGeneration',
    'exportId', 'exportGeneration', 'encoding', 'material'
  ]);
  expect(fixture.protectedBytes.length).toBeLessThanOrEqual(MAX_ARTIFACT_BYTES);
  expect(fixture.recoveryBytes.length).toBeLessThanOrEqual(MAX_ARTIFACT_BYTES);
  expect(fixture.binding.descriptorSha256).toBe(descriptorSha256(fixture.recoveryBytes));
  expect(fixture.binding.descriptorSha256).not.toBe(descriptorSha256(fixture.recoveryBytes.subarray(0, -1)));

  const protectedHandle = decodeProtectedCandidate(fixture.protectedBytes, fixture.identity);
  const recoveryHandle = decodeRecoveryCandidate(fixture.recoveryBytes, fixture.binding);
  const protectedPass = protectedHandle.material;
  const recoveryPass = recoveryHandle.material;
  expect(protectedPass.length).toBe(43);
  expect(recoveryPass.length).toBe(43);
  expect(crypto.createHash('sha256').update(protectedPass).digest('hex')).toBe(fixture.identity.fingerprint);
  expect(crypto.createHash('sha256').update(recoveryPass).digest('hex')).toBe(fixture.identity.fingerprint);
  expect(Object.keys(protectedHandle)).not.toContain('material');
  expect(Object.keys(recoveryHandle)).not.toContain('rawMaterial');
  expect(JSON.stringify(protectedHandle)).not.toContain(fixture.material);
  protectedHandle.release();
  protectedHandle.release();
  recoveryHandle.release();
  expect(Uint8Array.prototype.every.call(protectedPass, byte => byte === 0)).toBe(true);
  expect(Uint8Array.prototype.every.call(recoveryPass, byte => byte === 0)).toBe(true);
  fixture.protectedBytes.fill(0);
  fixture.recoveryBytes.fill(0);
});

test('canonical encoding rejects duplicate fields, alternate order/whitespace, BOM, trailing data, invalid UTF-8, and oversize', () => {
  const fixture = createCandidate();
  const base = fixture.protectedBytes.toString('utf8');
  const variants = [
    Buffer.from(base.replace('"version":1', '"version":1,"version":1')),
    Buffer.from(`${base.slice(0, -1)} ` + '\n'),
    Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), fixture.protectedBytes]),
    Buffer.from(`${base}trailing`),
    Buffer.from([0xff, 0xfe, 0xfd]),
    Buffer.alloc(MAX_ARTIFACT_BYTES + 1)
  ];
  const reordered = JSON.parse(base);
  const differentOrder = Object.create(null);
  for (const key of ['version', 'format', 'modelId', 'purpose', 'keyId', 'fingerprint', 'encoding', 'material']) {
    differentOrder[key] = reordered[key];
  }
  variants.push(Buffer.from(`${JSON.stringify(differentOrder)}\n`));
  const pretty = JSON.parse(base);
  variants.push(Buffer.from(`${JSON.stringify(pretty, null, 2)}\n`));
  const extra = JSON.parse(base);
  extra.extra = 'not-allowed';
  variants.push(Buffer.from(`${JSON.stringify(extra)}\n`));
  const wrongFormat = JSON.parse(base);
  wrongFormat.format = 'other-candidate';
  variants.push(Buffer.from(`${JSON.stringify(wrongFormat)}\n`));
  const badPurposeType = JSON.parse(base);
  badPurposeType.purpose = { value: 'portable-backup' };
  variants.push(Buffer.from(`${JSON.stringify(badPurposeType)}\n`));
  const badIdentity = JSON.parse(base);
  badIdentity.keyId = 'not-a-uuid';
  variants.push(Buffer.from(`${JSON.stringify(badIdentity)}\n`));
  for (const bytes of variants) expectCode(() => decodeProtectedCandidate(bytes, fixture.identity), 'C07B_INVALID_ARTIFACT');
  expectCode(() => decodeProtectedCandidate({ toJSON() { throw new Error('hostile bytes'); } }, fixture.identity),
    'C07B_INVALID_ARTIFACT');
});

test('unsupported numeric artifact versions are distinct from malformed versions', () => {
  const fixture = createCandidate();
  const record = JSON.parse(fixture.protectedBytes.toString('utf8'));
  record.version = 2;
  const unsupported = Buffer.from(`${JSON.stringify(record)}\n`);
  expectCode(() => decodeProtectedCandidate(unsupported, fixture.identity), 'C07B_VERSION_UNSUPPORTED');
  record.version = '1';
  expectCode(() => decodeProtectedCandidate(Buffer.from(`${JSON.stringify(record)}\n`), fixture.identity),
    'C07B_INVALID_ARTIFACT');
});

test('invalid material spellings and inconsistent fingerprints are rejected without returning the material', () => {
  const fixture = createCandidate();
  for (const material of ['A'.repeat(42), 'A'.repeat(43) + '=', 'A'.repeat(42) + 'B']) {
    const record = JSON.parse(fixture.protectedBytes.toString('utf8'));
    record.material = material;
    expectCode(() => decodeProtectedCandidate(Buffer.from(`${JSON.stringify(record)}\n`), fixture.identity),
      'C07B_INVALID_ARTIFACT');
  }
  const inconsistent = JSON.parse(fixture.protectedBytes.toString('utf8'));
  inconsistent.fingerprint = 'f'.repeat(64);
  expectCode(() => decodeProtectedCandidate(Buffer.from(`${JSON.stringify(inconsistent)}\n`), fixture.identity),
    'C07B_INVALID_ARTIFACT');
  expectCode(() => encodeProtectedCandidate({ ...fixture.identity, fingerprint: '0'.repeat(64) }, fixture.material),
    'C07B_BINDING_MISMATCH');
  expectCode(() => encodeProtectedCandidate({ ...fixture.identity, fingerprint: 'not-a-fingerprint' }, fixture.material),
    'C07B_INVALID_INPUT');
  expectCode(() => encodeProtectedCandidate({ ...fixture.identity, purpose: 'restic' }, fixture.material),
    'C07B_BINDING_MISMATCH');
  expectCode(() => encodeProtectedCandidate(fixture.identity, `${'A'.repeat(42)}B`), 'C07B_INVALID_INPUT');
  expectCode(() => encodeProtectedCandidate(fixture.identity, null), 'C07B_INVALID_INPUT');
  expectCode(() => encodeRecoveryCandidate({ ...fixture.description, descriptorVersion: 2 }, fixture.material),
    'C07B_BINDING_MISMATCH');
  expectCode(() => encodeRecoveryCandidate(fixture.description, generatedMaterial()), 'C07B_BINDING_MISMATCH');
  expectCode(() => decodeRecoveryCandidate(fixture.recoveryBytes,
    { ...fixture.binding, descriptorSha256: 'not-a-digest' }), 'C07B_INVALID_INPUT');
  const nullPrototypeIdentity = Object.assign(Object.create(null), fixture.identity);
  const nullPrototypeArtifact = encodeProtectedCandidate(nullPrototypeIdentity, fixture.material);
  expect(nullPrototypeArtifact.length).toBeGreaterThan(0);
  nullPrototypeArtifact.fill(0);
});

test('each well-formed recovery binding mutation is rejected and the unchanged tuple is accepted', () => {
  const fixture = createCandidate();
  const mutations = [
    ['modelId', uuid(9)], ['purpose', 'restic'], ['keyId', uuid(9)], ['fingerprint', 'a'.repeat(64)],
    ['keyGeneration', 4], ['exportId', uuid(9)], ['exportGeneration', 6], ['descriptorVersion', 2],
    ['descriptorSha256', 'e'.repeat(64)]
  ];
  for (const [field, value] of mutations) {
    expectCode(() => decodeRecoveryCandidate(fixture.recoveryBytes, { ...fixture.binding, [field]: value }),
      'C07B_BINDING_MISMATCH');
  }
  const handle = decodeRecoveryCandidate(fixture.recoveryBytes, fixture.binding);
  expect(handle.exportId).toBe(fixture.binding.exportId);
  expect(handle.exportGeneration).toBe(fixture.binding.exportGeneration);
  handle.release();
  expectCode(() => decodeProtectedCandidate(fixture.protectedBytes,
    { ...fixture.identity, keyId: uuid(99) }), 'C07B_BINDING_MISMATCH');
  const invalidRecords = [
    { ...JSON.parse(fixture.recoveryBytes.toString('utf8')), keyGeneration: 0 },
    { ...JSON.parse(fixture.recoveryBytes.toString('utf8')), exportId: 'not-a-uuid' },
    { ...JSON.parse(fixture.recoveryBytes.toString('utf8')), exportGeneration: 0 }
  ];
  for (const record of invalidRecords) expectCode(() => decodeRecoveryCandidate(
    Buffer.from(`${JSON.stringify(record)}\n`), fixture.binding), 'C07B_INVALID_ARTIFACT');
});

test('identity and byte admission rejects accessors, revoked proxies, and proxied buffers before traps', () => {
  const fixture = createCandidate();
  let getterCalls = 0;
  const identity = { ...fixture.identity };
  Object.defineProperty(identity, 'keyId', { enumerable: true, get() { getterCalls++; throw new Error('secret'); } });
  expectCode(() => encodeProtectedCandidate(identity, fixture.material), 'C07B_INVALID_INPUT');
  const symbolIdentity = { ...fixture.identity };
  delete symbolIdentity.fingerprint;
  symbolIdentity[Symbol('hidden')] = fixture.identity.fingerprint;
  expectCode(() => encodeProtectedCandidate(symbolIdentity, fixture.material), 'C07B_INVALID_INPUT');
  expectCode(() => decodeProtectedCandidate(fixture.protectedBytes, new Date()), 'C07B_INVALID_INPUT');
  expectCode(() => decodeProtectedCandidate(fixture.protectedBytes,
    Object.assign(Object.create(null), fixture.identity, { unexpected: true })), 'C07B_INVALID_INPUT');
  expectCode(() => decodeProtectedCandidate(fixture.protectedBytes,
    { ...fixture.identity, purpose: 'restic' }), 'C07B_BINDING_MISMATCH');

  let traps = 0;
  const proxiedBytes = new Proxy(fixture.protectedBytes, {
    get() { traps++; throw new Error('secret bytes'); },
    getPrototypeOf() { traps++; throw new Error('secret prototype'); },
    ownKeys() { traps++; throw new Error('secret keys'); },
    getOwnPropertyDescriptor() { traps++; throw new Error('secret descriptor'); }
  });
  expectCode(() => decodeProtectedCandidate(proxiedBytes, fixture.identity), 'C07B_INVALID_ARTIFACT');
  const revoked = Proxy.revocable(Buffer.from(fixture.protectedBytes), {});
  revoked.revoke();
  expectCode(() => decodeProtectedCandidate(revoked.proxy, fixture.identity), 'C07B_INVALID_ARTIFACT');
  const identityProxy = new Proxy(fixture.identity, {
    getPrototypeOf() { traps++; throw new Error('identity proxy'); },
    ownKeys() { traps++; throw new Error('identity keys'); }
  });
  expectCode(() => decodeProtectedCandidate(fixture.protectedBytes, identityProxy), 'C07B_INVALID_INPUT');
  expect(getArtifactFailure(new Error('forged'))).toBeUndefined();
  expect(traps).toBe(0);
  expect(getterCalls).toBe(0);
  fixture.protectedBytes.fill(0);
  fixture.recoveryBytes.fill(0);
});

test('owned mutable codec copies are wiped after decoding while the caller buffer remains detached', () => {
  const fixture = createCandidate();
  const copied = [];
  const originalSet = Uint8Array.prototype.set;
  const setSpy = jest.spyOn(Uint8Array.prototype, 'set').mockImplementation(function set(source, offset) {
    const result = originalSet.call(this, source, offset);
    if (source === fixture.protectedBytes) copied.push(this);
    return result;
  });
  try {
    const handle = decodeProtectedCandidate(fixture.protectedBytes, fixture.identity);
    expect(copied).toHaveLength(1);
    expect(Uint8Array.prototype.every.call(copied[0], byte => byte === 0)).toBe(true);
    expect(handle.material.length).toBe(43);
    handle.release();
  } finally { setSpy.mockRestore(); }
  fixture.protectedBytes.fill(0);
  fixture.recoveryBytes.fill(0);
});

test('detached typed-array storage and inherited byte containers are rejected with fixed artifact codes', () => {
  const fixture = createCandidate();
  const detached = Buffer.allocUnsafeSlow(32);
  detached.fill(0);
  structuredClone(detached.buffer, { transfer: [detached.buffer] });
  expectCode(() => decodeProtectedCandidate(detached, fixture.identity), 'C07B_INVALID_ARTIFACT');
  expectCode(() => decodeProtectedCandidate(Object.create(Buffer.prototype), fixture.identity),
    'C07B_INVALID_ARTIFACT');
  const typed = new Uint8Array(fixture.protectedBytes.length);
  expectCode(() => decodeProtectedCandidate(typed, fixture.identity), 'C07B_INVALID_ARTIFACT');
  const wrongPrototype = Buffer.from(fixture.protectedBytes);
  Object.setPrototypeOf(wrongPrototype, Object.create(Buffer.prototype));
  expectCode(() => decodeProtectedCandidate(wrongPrototype, fixture.identity), 'C07B_INVALID_ARTIFACT');
  fixture.protectedBytes.fill(0);
  fixture.recoveryBytes.fill(0);
});
