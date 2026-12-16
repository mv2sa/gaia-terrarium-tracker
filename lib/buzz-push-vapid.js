'use strict';

const crypto = require('node:crypto');
const { decodeBase64UrlFixed, isValidPublicHostname } = require('./buzz-push-validation');
const { buzzError, timestamp } = require('./buzz-episodes');

const DEFAULT_VAPID_SUBJECT = 'https://github.com/mv2sa/gaia-terrarium-tracker';
const DEFAULT_JWT_TTL_SECONDS = 12 * 60 * 60;
const MIN_JWT_TTL_SECONDS = 60;
const MAX_JWT_TTL_SECONDS = 24 * 60 * 60;
const MAILTO_RE = /^mailto:[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]{1,64}@[A-Za-z0-9.-]{1,180}$/;

function isValidVapidSubject(subject) {
  if (typeof subject !== 'string' || subject.length === 0 || subject.length > 256) return false;
  if (/[\u0000-\u0020\u007f]/.test(subject)) return false;
  if (subject.startsWith('mailto:')) {
    if (!MAILTO_RE.test(subject)) return false;
    const domain = subject.slice(subject.indexOf('@') + 1).toLowerCase();
    return isValidPublicHostname(domain);
  }
  try {
    const parsed = new URL(subject);
    return parsed.protocol === 'https:' && !parsed.username && !parsed.password && !parsed.hash &&
      (parsed.port === '' || parsed.port === '443') && isValidPublicHostname(parsed.hostname.toLowerCase());
  } catch {
    return false;
  }
}

function resolveVapidSubject(candidate) {
  if (candidate === undefined || candidate === null || candidate === '') return DEFAULT_VAPID_SUBJECT;
  return isValidVapidSubject(candidate) ? candidate : DEFAULT_VAPID_SUBJECT;
}

function uncompressedPublicKeyFromJwk(jwk) {
  const x = decodeBase64UrlFixed(jwk?.x, 32);
  const y = decodeBase64UrlFixed(jwk?.y, 32);
  if (!x || !y) return null;
  return Buffer.concat([Buffer.from([0x04]), x.buffer, y.buffer]).toString('base64url');
}

function generateVapidKeypair(nowMs = Date.now()) {
  if (!timestamp(nowMs)) throw buzzError('BUZZ_UNAVAILABLE');
  const { privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const exported = privateKey.export({ format: 'jwk' });
  const privateJwk = {
    kty: 'EC',
    crv: 'P-256',
    x: exported.x,
    y: exported.y,
    d: exported.d
  };
  const publicKey = uncompressedPublicKeyFromJwk(privateJwk);
  return {
    version: 1,
    createdAt: nowMs,
    publicKey,
    privateJwk
  };
}

function hasExactKeys(value, expected) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return false;
  const keys = Object.keys(value);
  return keys.length === expected.length && expected.every(key => Object.hasOwn(value, key));
}

function validateVapidRecord(record) {
  if (!hasExactKeys(record, ['version', 'createdAt', 'publicKey', 'privateJwk'])) throw buzzError('BUZZ_UNAVAILABLE');
  if (record.version !== 1 || !timestamp(record.createdAt)) throw buzzError('BUZZ_UNAVAILABLE');
  const jwk = record.privateJwk;
  if (!hasExactKeys(jwk, ['kty', 'crv', 'x', 'y', 'd']) || jwk.kty !== 'EC' || jwk.crv !== 'P-256') {
    throw buzzError('BUZZ_UNAVAILABLE');
  }
  const x = decodeBase64UrlFixed(jwk.x, 32);
  const y = decodeBase64UrlFixed(jwk.y, 32);
  const d = decodeBase64UrlFixed(jwk.d, 32);
  const pub = decodeBase64UrlFixed(record.publicKey, 65);
  if (!x || !y || !d || !pub || pub.buffer[0] !== 0x04) throw buzzError('BUZZ_UNAVAILABLE');
  const expectedPub = uncompressedPublicKeyFromJwk(jwk);
  if (expectedPub !== record.publicKey) throw buzzError('BUZZ_UNAVAILABLE');
  let privateKey;
  let derivedPub;
  try {
    const ecdh = crypto.createECDH('prime256v1');
    ecdh.setPrivateKey(d.buffer);
    derivedPub = ecdh.getPublicKey(null, 'uncompressed').toString('base64url');
    privateKey = crypto.createPrivateKey({ key: jwk, format: 'jwk' });
  } catch {
    throw buzzError('BUZZ_UNAVAILABLE');
  }
  if (derivedPub !== record.publicKey) throw buzzError('BUZZ_UNAVAILABLE');
  return {
    createdAt: record.createdAt,
    publicKey: record.publicKey,
    privateKey
  };
}

function signVapidJwt({
  audience,
  subject = DEFAULT_VAPID_SUBJECT,
  privateKey,
  publicKey,
  nowMs = Date.now(),
  ttlSeconds = DEFAULT_JWT_TTL_SECONDS
}) {
  if (typeof audience !== 'string' || !audience.startsWith('https://')) throw buzzError('BUZZ_INVALID');
  let parsedAudience;
  try {
    parsedAudience = new URL(audience);
  } catch {
    throw buzzError('BUZZ_INVALID');
  }
  if (parsedAudience.origin !== audience || !isValidPublicHostname(parsedAudience.hostname.toLowerCase())) {
    throw buzzError('BUZZ_INVALID');
  }
  if (!isValidVapidSubject(subject)) throw buzzError('BUZZ_INVALID');
  if (!privateKey || !decodeBase64UrlFixed(publicKey, 65) || !timestamp(nowMs)) throw buzzError('BUZZ_INVALID');
  const ttl = Number.isSafeInteger(ttlSeconds)
    ? Math.min(MAX_JWT_TTL_SECONDS, Math.max(MIN_JWT_TTL_SECONDS, ttlSeconds))
    : DEFAULT_JWT_TTL_SECONDS;
  const headerB64 = Buffer.from(JSON.stringify({ typ: 'JWT', alg: 'ES256' }), 'utf8').toString('base64url');
  const payloadB64 = Buffer.from(JSON.stringify({
    aud: audience,
    exp: Math.floor(nowMs / 1000) + ttl,
    sub: subject
  }), 'utf8').toString('base64url');
  const signingInput = `${headerB64}.${payloadB64}`;
  const signature = crypto.sign('sha256', Buffer.from(signingInput, 'utf8'), {
    key: privateKey,
    dsaEncoding: 'ieee-p1363'
  });
  const jwt = `${signingInput}.${signature.toString('base64url')}`;
  return {
    jwt,
    authorization: `vapid t=${jwt}, k=${publicKey}`
  };
}

function verifyVapidJwt(jwt, publicKeyBase64Url, { audience, nowMs = Date.now() } = {}) {
  if (typeof jwt !== 'string') return { valid: false };
  const parts = jwt.split('.');
  if (parts.length !== 3) return { valid: false };
  const pub = decodeBase64UrlFixed(publicKeyBase64Url, 65);
  const sig = decodeBase64UrlFixed(parts[2], 64);
  if (!pub || pub.buffer[0] !== 0x04 || !sig) return { valid: false };
  let header;
  let payload;
  try {
    header = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'));
    payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
  } catch {
    return { valid: false };
  }
  if (header?.typ !== 'JWT' || header?.alg !== 'ES256') return { valid: false };
  if (audience && payload?.aud !== audience) return { valid: false };
  const nowSec = Math.floor(nowMs / 1000);
  if (!Number.isSafeInteger(payload?.exp) || payload.exp <= nowSec || payload.exp > nowSec + MAX_JWT_TTL_SECONDS) {
    return { valid: false };
  }
  if (!isValidVapidSubject(payload?.sub)) return { valid: false };
  let keyObject;
  try {
    keyObject = crypto.createPublicKey({
      key: {
        kty: 'EC',
        crv: 'P-256',
        x: pub.buffer.subarray(1, 33).toString('base64url'),
        y: pub.buffer.subarray(33, 65).toString('base64url')
      },
      format: 'jwk'
    });
  } catch {
    return { valid: false };
  }
  const ok = crypto.verify(
    'sha256',
    Buffer.from(`${parts[0]}.${parts[1]}`, 'utf8'),
    { key: keyObject, dsaEncoding: 'ieee-p1363' },
    sig.buffer
  );
  return ok ? { valid: true, header, payload } : { valid: false };
}

module.exports = {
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
};
