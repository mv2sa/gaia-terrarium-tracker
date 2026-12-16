'use strict';

const crypto = require('node:crypto');
const {
  DEFAULT_VAPID_SUBJECT,
  DEFAULT_JWT_TTL_SECONDS,
  MIN_JWT_TTL_SECONDS,
  MAX_JWT_TTL_SECONDS,
  isValidVapidSubject,
  resolveVapidSubject,
  generateVapidKeypair,
  validateVapidRecord,
  signVapidJwt,
  verifyVapidJwt
} = require('../lib/buzz-push-vapid');

const NOW = Date.UTC(2026, 11, 15, 12, 0, 0);

describe('buzz-push-vapid (RFC 8292 P-256 ES256)', () => {
  test('generates a valid P-256 keypair with 65-byte uncompressed base64url public key', () => {
    const generated = generateVapidKeypair(NOW);
    expect(generated.version).toBe(1);
    expect(generated.createdAt).toBe(NOW);
    expect(generated.publicKey).toMatch(/^[A-Za-z0-9_-]{87}$/);
    const rawPub = Buffer.from(generated.publicKey, 'base64url');
    expect(rawPub.length).toBe(65);
    expect(rawPub[0]).toBe(0x04);
    expect(Object.keys(generated.privateJwk).sort()).toEqual(['crv', 'd', 'kty', 'x', 'y']);
    expect(generated.privateJwk.kty).toBe('EC');
    expect(generated.privateJwk.crv).toBe('P-256');
    expect(Buffer.from(generated.privateJwk.x, 'base64url').length).toBe(32);
    expect(Buffer.from(generated.privateJwk.y, 'base64url').length).toBe(32);
    expect(Buffer.from(generated.privateJwk.d, 'base64url').length).toBe(32);

    const validated = validateVapidRecord(generated);
    expect(validated.publicKey).toBe(generated.publicKey);
    expect(validated.createdAt).toBe(NOW);
    expect(validated.privateKey.type).toBe('private');
  });

  test('signs RFC 8292 VAPID ES256 JWT verifiable with node:crypto IEEE-P1363 and verifyVapidJwt', () => {
    const record = generateVapidKeypair(NOW);
    const vapid = validateVapidRecord(record);
    const audience = 'https://fcm.googleapis.com';
    const { jwt, authorization } = signVapidJwt({
      audience,
      privateKey: vapid.privateKey,
      publicKey: vapid.publicKey,
      nowMs: NOW
    });

    expect(authorization).toBe(`vapid t=${jwt}, k=${vapid.publicKey}`);
    const [headerB64, payloadB64, sigB64] = jwt.split('.');
    expect(JSON.parse(Buffer.from(headerB64, 'base64url').toString('utf8'))).toEqual({ typ: 'JWT', alg: 'ES256' });
    expect(JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'))).toEqual({
      aud: audience,
      exp: Math.floor(NOW / 1000) + DEFAULT_JWT_TTL_SECONDS,
      sub: DEFAULT_VAPID_SUBJECT
    });
    const sigBytes = Buffer.from(sigB64, 'base64url');
    expect(sigBytes.length).toBe(64);

    // Independent verification using raw node:crypto public key derived from uncompressed point.
    const rawPub = Buffer.from(vapid.publicKey, 'base64url');
    const pubKeyObj = crypto.createPublicKey({
      key: {
        kty: 'EC',
        crv: 'P-256',
        x: rawPub.subarray(1, 33).toString('base64url'),
        y: rawPub.subarray(33, 65).toString('base64url')
      },
      format: 'jwk'
    });
    expect(crypto.verify(
      'sha256',
      Buffer.from(`${headerB64}.${payloadB64}`, 'utf8'),
      { key: pubKeyObj, dsaEncoding: 'ieee-p1363' },
      sigBytes
    )).toBe(true);

    const verified = verifyVapidJwt(jwt, vapid.publicKey, { audience, nowMs: NOW });
    expect(verified.valid).toBe(true);
    expect(verified.payload.aud).toBe(audience);
  });

  test('clamps JWT TTL bounds and validates mailto/https subjects', () => {
    const vapid = validateVapidRecord(generateVapidKeypair(NOW));
    const minSigned = signVapidJwt({
      audience: 'https://web.push.apple.com',
      subject: 'mailto:alerts@example.org',
      privateKey: vapid.privateKey,
      publicKey: vapid.publicKey,
      nowMs: NOW,
      ttlSeconds: 5
    });
    const minCheck = verifyVapidJwt(minSigned.jwt, vapid.publicKey, { audience: 'https://web.push.apple.com', nowMs: NOW });
    expect(minCheck.valid).toBe(true);
    expect(minCheck.payload.exp).toBe(Math.floor(NOW / 1000) + MIN_JWT_TTL_SECONDS);
    expect(minCheck.payload.sub).toBe('mailto:alerts@example.org');

    const maxSigned = signVapidJwt({
      audience: 'https://web.push.apple.com',
      privateKey: vapid.privateKey,
      publicKey: vapid.publicKey,
      nowMs: NOW,
      ttlSeconds: MAX_JWT_TTL_SECONDS * 5
    });
    const maxCheck = verifyVapidJwt(maxSigned.jwt, vapid.publicKey, { audience: 'https://web.push.apple.com', nowMs: NOW });
    expect(maxCheck.valid).toBe(true);
    expect(maxCheck.payload.exp).toBe(Math.floor(NOW / 1000) + MAX_JWT_TTL_SECONDS);

    const fallbackTtl = signVapidJwt({
      audience: 'https://web.push.apple.com',
      privateKey: vapid.privateKey,
      publicKey: vapid.publicKey,
      nowMs: NOW,
      ttlSeconds: 'invalid'
    });
    expect(verifyVapidJwt(fallbackTtl.jwt, vapid.publicKey, { nowMs: NOW }).payload.exp)
      .toBe(Math.floor(NOW / 1000) + DEFAULT_JWT_TTL_SECONDS);

    expect(isValidVapidSubject('https://example.org/push')).toBe(true);
    expect(isValidVapidSubject('mailto:keeper@example.org')).toBe(true);
    for (const bad of ['', null, 123, 'http://example.org', 'mailto:bad@localhost', 'mailto:no-at',
      'https://127.0.0.1/a', 'https://user:pw@example.org', 'https://example.org:8443/a',
      'https://example.org/a#frag', 'https://example.org/ bad', 'mailto:' + 'a'.repeat(260), 'not a url']) {
      expect(isValidVapidSubject(bad)).toBe(false);
    }
    expect(resolveVapidSubject(undefined)).toBe(DEFAULT_VAPID_SUBJECT);
    expect(resolveVapidSubject('')).toBe(DEFAULT_VAPID_SUBJECT);
    expect(resolveVapidSubject('http://insecure.example')).toBe(DEFAULT_VAPID_SUBJECT);
    expect(resolveVapidSubject('mailto:ops@example.org')).toBe('mailto:ops@example.org');
  });

  test('rejects malformed or inconsistent VAPID records and invalid signing inputs', () => {
    const valid = generateVapidKeypair(NOW);
    const other = generateVapidKeypair(NOW);
    const badPrefixPub = Buffer.from(valid.publicKey, 'base64url');
    badPrefixPub[0] = 0x02;

    expect(() => generateVapidKeypair(-1)).toThrow(expect.objectContaining({ code: 'BUZZ_UNAVAILABLE' }));
    for (const broken of [
      null, [], Object.create({ a: 1 }),
      { ...valid, extra: true },
      { ...valid, version: 2 },
      { ...valid, createdAt: -1 },
      { ...valid, privateJwk: null },
      { ...valid, privateJwk: { ...valid.privateJwk, kty: 'RSA' } },
      { ...valid, privateJwk: { ...valid.privateJwk, crv: 'P-384' } },
      { ...valid, privateJwk: { ...valid.privateJwk, d: 'short' } },
      { ...valid, publicKey: badPrefixPub.toString('base64url') },
      { ...valid, publicKey: other.publicKey },
      { ...valid, privateJwk: { ...valid.privateJwk, d: other.privateJwk.d } },
      { ...valid, privateJwk: { ...valid.privateJwk, x: Buffer.alloc(32, 0).toString('base64url'),
        y: Buffer.alloc(32, 0).toString('base64url'), d: Buffer.alloc(32, 0).toString('base64url') },
        publicKey: Buffer.concat([Buffer.from([0x04]), Buffer.alloc(64, 0)]).toString('base64url') }
    ]) {
      expect(() => validateVapidRecord(broken)).toThrow(expect.objectContaining({ code: 'BUZZ_UNAVAILABLE' }));
    }

    const vapid = validateVapidRecord(valid);
    for (const badSign of [
      { audience: 'http://fcm.googleapis.com', privateKey: vapid.privateKey, publicKey: vapid.publicKey },
      { audience: 'https://[bad', privateKey: vapid.privateKey, publicKey: vapid.publicKey },
      { audience: 'https://fcm.googleapis.com/path', privateKey: vapid.privateKey, publicKey: vapid.publicKey },
      { audience: 'https://127.0.0.1', privateKey: vapid.privateKey, publicKey: vapid.publicKey },
      { audience: 'https://fcm.googleapis.com', subject: 'http://bad.example', privateKey: vapid.privateKey, publicKey: vapid.publicKey },
      { audience: 'https://fcm.googleapis.com', privateKey: null, publicKey: vapid.publicKey },
      { audience: 'https://fcm.googleapis.com', privateKey: vapid.privateKey, publicKey: 'bad' },
      { audience: 'https://fcm.googleapis.com', privateKey: vapid.privateKey, publicKey: vapid.publicKey, nowMs: -5 }
    ]) {
      expect(() => signVapidJwt(badSign)).toThrow(expect.objectContaining({ code: 'BUZZ_INVALID' }));
    }
  });

  test('verifyVapidJwt rejects tampered, expired, wrong-key, wrong-audience, and malformed tokens', () => {
    const a = validateVapidRecord(generateVapidKeypair(NOW));
    const b = validateVapidRecord(generateVapidKeypair(NOW));
    const audience = 'https://updates.push.services.mozilla.com';
    const { jwt } = signVapidJwt({ audience, privateKey: a.privateKey, publicKey: a.publicKey, nowMs: NOW });
    const parts = jwt.split('.');

    expect(verifyVapidJwt(null, a.publicKey).valid).toBe(false);
    expect(verifyVapidJwt('only.two', a.publicKey).valid).toBe(false);
    expect(verifyVapidJwt(jwt, 'bad-key').valid).toBe(false);
    expect(verifyVapidJwt(jwt, b.publicKey, { audience, nowMs: NOW }).valid).toBe(false);
    expect(verifyVapidJwt(jwt, a.publicKey, { audience: 'https://other.example.com', nowMs: NOW }).valid).toBe(false);
    expect(verifyVapidJwt(jwt, a.publicKey, { audience, nowMs: NOW + (DEFAULT_JWT_TTL_SECONDS + 10) * 1000 }).valid).toBe(false);
    expect(verifyVapidJwt(jwt, a.publicKey, { audience, nowMs: NOW - (MAX_JWT_TTL_SECONDS + 10) * 1000 }).valid).toBe(false);

    // Tampered payload
    const badPayload = Buffer.from(JSON.stringify({ aud: audience, exp: Math.floor(NOW / 1000) + 600, sub: 'mailto:a@example.org' })).toString('base64url');
    expect(verifyVapidJwt(`${parts[0]}.${badPayload}.${parts[2]}`, a.publicKey, { audience, nowMs: NOW }).valid).toBe(false);

    // Invalid JSON in header/payload
    expect(verifyVapidJwt(`!!!.${parts[1]}.${parts[2]}`, a.publicKey, { nowMs: NOW }).valid).toBe(false);
    const badHeader = Buffer.from(JSON.stringify({ typ: 'JWT', alg: 'RS256' })).toString('base64url');
    expect(verifyVapidJwt(`${badHeader}.${parts[1]}.${parts[2]}`, a.publicKey, { nowMs: NOW }).valid).toBe(false);
    const badSubPayload = Buffer.from(JSON.stringify({ aud: audience, exp: Math.floor(NOW / 1000) + 600, sub: 'http://bad' })).toString('base64url');
    expect(verifyVapidJwt(`${parts[0]}.${badSubPayload}.${parts[2]}`, a.publicKey, { nowMs: NOW }).valid).toBe(false);

    // Invalid curve point public key
    const invalidPoint = Buffer.concat([Buffer.from([0x04]), Buffer.alloc(64, 0)]).toString('base64url');
    expect(verifyVapidJwt(jwt, invalidPoint, { nowMs: NOW }).valid).toBe(false);
  });
});
