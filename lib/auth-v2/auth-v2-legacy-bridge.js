'use strict';

// Strict versioned scrypt-envelope bridge for Amora 2.0 A2-06.
// Exposes the same verification semantics as lib/local-auth.js verifyPassword() but with an
// explicit, strict envelope contract so Auth v2 can verify legacy Local Auth passwords without
// importing the interim auth service. The bridge is fail-closed: unknown algorithms, missing
// fields, non-string salt/hash, or oversized keylen all reject.

const crypto = require('crypto');

const LEGACY_PASSWORD_ALGORITHM = 'scrypt';
const DEFAULT_SCRYPT_KEYLEN = 32;
const MAX_SCRYPT_KEYLEN = 128;

function isNonEmptyString(value) {
  return typeof value === 'string' && value.length > 0;
}

function isValidKeylen(keylen) {
  const n = Number(keylen);
  return Number.isFinite(n) && n > 0 && n <= MAX_SCRYPT_KEYLEN && Math.floor(n) === n;
}

function isValidScryptEnvelope(envelope) {
  if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope)) return false;
  if (envelope.algorithm !== LEGACY_PASSWORD_ALGORITHM) return false;
  if (!isNonEmptyString(envelope.salt)) return false;
  if (!isNonEmptyString(envelope.hash)) return false;
  return isValidKeylen(envelope.keylen);
}

function timingSafeEqualText(a, b) {
  const left = Buffer.from(String(a || ''), 'utf8');
  const right = Buffer.from(String(b || ''), 'utf8');
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}

function verifyLegacyPassword(password, envelope) {
  if (typeof password !== 'string') return false;
  if (!isValidScryptEnvelope(envelope)) return false;
  try {
    /* istanbul ignore next -- envelope validation already guarantees a positive integer keylen. */
    const keylen = Number(envelope.keylen) || DEFAULT_SCRYPT_KEYLEN;
    const candidate = crypto.scryptSync(password, envelope.salt, keylen).toString('base64url');
    return timingSafeEqualText(candidate, envelope.hash);
  } catch (_err) {
    /* istanbul ignore next -- strict envelope validation guarantees salt/hash/keylen shapes; the catch is defensive for future algorithm changes. */
    return false;
  }
}

module.exports = {
  LEGACY_PASSWORD_ALGORITHM,
  DEFAULT_SCRYPT_KEYLEN,
  MAX_SCRYPT_KEYLEN,
  isValidScryptEnvelope,
  verifyLegacyPassword,
  timingSafeEqualText
};
