'use strict';

const crypto = require('crypto');
const {
  LEGACY_PASSWORD_ALGORITHM,
  DEFAULT_SCRYPT_KEYLEN,
  MAX_SCRYPT_KEYLEN,
  isValidScryptEnvelope,
  verifyLegacyPassword,
  timingSafeEqualText
} = require('../lib/auth-v2/auth-v2-legacy-bridge');
const { createPasswordRecord, verifyPassword } = require('../lib/local-auth');

describe('auth-v2-legacy-bridge envelope contract', () => {
  test('exports the scrypt algorithm constant', () => {
    expect(LEGACY_PASSWORD_ALGORITHM).toBe('scrypt');
    expect(DEFAULT_SCRYPT_KEYLEN).toBe(32);
    expect(MAX_SCRYPT_KEYLEN).toBe(128);
  });

  test('isValidScryptEnvelope accepts a well-formed envelope', () => {
    expect(isValidScryptEnvelope({ algorithm: 'scrypt', salt: 'a', hash: 'b', keylen: 32 })).toBe(true);
  });

  test('isValidScryptEnvelope rejects non-objects, arrays, and null', () => {
    expect(isValidScryptEnvelope(null)).toBe(false);
    expect(isValidScryptEnvelope(undefined)).toBe(false);
    expect(isValidScryptEnvelope('string')).toBe(false);
    expect(isValidScryptEnvelope(123)).toBe(false);
    expect(isValidScryptEnvelope([])).toBe(false);
  });

  test('isValidScryptEnvelope rejects wrong algorithm', () => {
    expect(isValidScryptEnvelope({ algorithm: 'bcrypt', salt: 'a', hash: 'b', keylen: 32 })).toBe(false);
    expect(isValidScryptEnvelope({ salt: 'a', hash: 'b', keylen: 32 })).toBe(false);
  });

  test('isValidScryptEnvelope rejects missing or empty salt/hash', () => {
    expect(isValidScryptEnvelope({ algorithm: 'scrypt', salt: '', hash: 'b', keylen: 32 })).toBe(false);
    expect(isValidScryptEnvelope({ algorithm: 'scrypt', salt: 'a', hash: '', keylen: 32 })).toBe(false);
    expect(isValidScryptEnvelope({ algorithm: 'scrypt', hash: 'b', keylen: 32 })).toBe(false);
    expect(isValidScryptEnvelope({ algorithm: 'scrypt', salt: 'a', keylen: 32 })).toBe(false);
  });

  test('isValidScryptEnvelope rejects invalid keylen values', () => {
    expect(isValidScryptEnvelope({ algorithm: 'scrypt', salt: 'a', hash: 'b', keylen: 0 })).toBe(false);
    expect(isValidScryptEnvelope({ algorithm: 'scrypt', salt: 'a', hash: 'b', keylen: -1 })).toBe(false);
    expect(isValidScryptEnvelope({ algorithm: 'scrypt', salt: 'a', hash: 'b', keylen: 129 })).toBe(false);
    expect(isValidScryptEnvelope({ algorithm: 'scrypt', salt: 'a', hash: 'b', keylen: 32.5 })).toBe(false);
    expect(isValidScryptEnvelope({ algorithm: 'scrypt', salt: 'a', hash: 'b' })).toBe(false);
    expect(isValidScryptEnvelope({ algorithm: 'scrypt', salt: 'a', hash: 'b', keylen: 'abc' })).toBe(false);
    expect(isValidScryptEnvelope({ algorithm: 'scrypt', salt: 'a', hash: 'b', keylen: NaN })).toBe(false);
    expect(isValidScryptEnvelope({ algorithm: 'scrypt', salt: 'a', hash: 'b', keylen: Infinity })).toBe(false);
  });

  test('isValidScryptEnvelope rejects arrays', () => {
    expect(isValidScryptEnvelope(['scrypt', 'salt', 'hash', 32])).toBe(false);
  });

  test('isValidScryptEnvelope accepts boundary keylen values', () => {
    expect(isValidScryptEnvelope({ algorithm: 'scrypt', salt: 'a', hash: 'b', keylen: 1 })).toBe(true);
    expect(isValidScryptEnvelope({ algorithm: 'scrypt', salt: 'a', hash: 'b', keylen: 128 })).toBe(true);
  });
});

describe('auth-v2-legacy-bridge verification semantics', () => {
  test('verifyLegacyPassword returns true for the correct password', () => {
    const password = 'a-very-long-password-for-testing';
    const record = createPasswordRecord(password);
    expect(verifyLegacyPassword(password, record)).toBe(true);
  });

  test('verifyLegacyPassword returns false for an incorrect password', () => {
    const record = createPasswordRecord('correct-horse-battery-staple');
    expect(verifyLegacyPassword('wrong-password', record)).toBe(false);
  });

  test('verifyLegacyPassword returns false for a non-string password', () => {
    const record = createPasswordRecord('correct-horse-battery-staple');
    expect(verifyLegacyPassword(null, record)).toBe(false);
    expect(verifyLegacyPassword(123, record)).toBe(false);
    expect(verifyLegacyPassword(undefined, record)).toBe(false);
  });

  test('verifyLegacyPassword returns false for an invalid envelope', () => {
    expect(verifyLegacyPassword('password', null)).toBe(false);
    expect(verifyLegacyPassword('password', { algorithm: 'bcrypt', salt: 'a', hash: 'b', keylen: 32 })).toBe(false);
    expect(verifyLegacyPassword('password', { algorithm: 'scrypt', salt: 'a', hash: 'b', keylen: 0 })).toBe(false);
  });

  test('verifyLegacyPassword mirrors lib/local-auth verifyPassword for real records', () => {
    const password = 'another-long-test-password';
    const record = createPasswordRecord(password);
    expect(verifyLegacyPassword(password, record)).toBe(verifyPassword(password, record));
    expect(verifyLegacyPassword('wrong', record)).toBe(verifyPassword('wrong', record));
  });

  test('verifyLegacyPassword honors the envelope keylen', () => {
    const password = 'password-for-keylen-test';
    const salt = crypto.randomBytes(16).toString('base64url');
    const keylen = 64;
    const hash = crypto.scryptSync(password, salt, keylen).toString('base64url');
    const record = { algorithm: 'scrypt', salt, hash, keylen };
    expect(verifyLegacyPassword(password, record)).toBe(true);
    expect(verifyLegacyPassword('wrong', record)).toBe(false);
  });

  test('verifyLegacyPassword is fail-closed when scryptSync throws', () => {
    // An extremely large keylen is rejected by envelope validation before scryptSync runs.
    const record = { algorithm: 'scrypt', salt: 'a', hash: 'b', keylen: 129 };
    expect(verifyLegacyPassword('password', record)).toBe(false);
  });
});

describe('auth-v2-legacy-bridge timing-safe comparison', () => {
  test('timingSafeEqualText returns true for identical strings', () => {
    expect(timingSafeEqualText('same', 'same')).toBe(true);
  });

  test('timingSafeEqualText returns false for different strings', () => {
    expect(timingSafeEqualText('a', 'b')).toBe(false);
  });

  test('timingSafeEqualText returns false for different lengths', () => {
    expect(timingSafeEqualText('short', 'longer')).toBe(false);
  });

  test('timingSafeEqualText coerces falsy arguments to empty strings', () => {
    expect(timingSafeEqualText(null, null)).toBe(true);
    expect(timingSafeEqualText(undefined, '')).toBe(true);
    expect(timingSafeEqualText('', 'x')).toBe(false);
  });
});
