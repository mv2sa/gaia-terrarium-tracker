'use strict';

const {
  PASSKEY_SECURE_CONTEXT_ELIGIBLE_CODE,
  PASSKEY_REQUIRES_SECURE_CONTEXT_CODE,
  PASSKEY_CONFIG_UNKNOWN_CODE,
  isLoopbackHostname,
  evaluatePasskeyCapability
} = require('../lib/auth-v2/passkey-capability');

describe('passkey-capability', () => {
  describe('isLoopbackHostname', () => {
    test.each(['localhost', 'LOCALHOST', '127.0.0.1', '::1', '[::1]'])('treats %s as loopback', host => {
      expect(isLoopbackHostname(host)).toBe(true);
    });
    test.each(['192.168.1.10', 'example.com', 'terrarium.local', '', null, undefined])('treats %s as non-loopback', host => {
      expect(isLoopbackHostname(host)).toBe(false);
    });
  });

  describe('evaluatePasskeyCapability', () => {
    test('HTTPS origin is a secure context eligible for passkeys (not a claim they are operational)', () => {
      const cap = evaluatePasskeyCapability('https://terrarium.example.com');
      expect(cap).toEqual({
        secureContextEligible: true,
        code: PASSKEY_SECURE_CONTEXT_ELIGIBLE_CODE,
        message: expect.stringMatching(/can support passkeys once they are enabled/)
      });
      expect(Object.isFrozen(cap)).toBe(true);
      // Never advertises operational availability.
      expect(cap).not.toHaveProperty('available');
    });

    test.each([
      'http://localhost:3003',
      'http://127.0.0.1:8080',
      'http://[::1]:3003'
    ])('loopback HTTP origin %s is secure-context eligible', baseUrl => {
      expect(evaluatePasskeyCapability(baseUrl)).toMatchObject({ secureContextEligible: true, code: PASSKEY_SECURE_CONTEXT_ELIGIBLE_CODE });
    });

    test('plain-HTTP LAN origin is not eligible and returns capability messaging', () => {
      const cap = evaluatePasskeyCapability('http://192.168.1.50:3003');
      expect(cap).toMatchObject({ secureContextEligible: false, code: PASSKEY_REQUIRES_SECURE_CONTEXT_CODE });
      expect(cap.message).toMatch(/Passkeys require HTTPS or a localhost origin/);
    });

    test.each([undefined, null, '', '   ', 42])('missing/blank/non-string base URL fails closed as unknown (%p)', value => {
      const cap = evaluatePasskeyCapability(value);
      expect(cap).toMatchObject({ secureContextEligible: false, code: PASSKEY_CONFIG_UNKNOWN_CODE });
      expect(cap.message).toMatch(/eligibility is unknown/);
    });

    test('an unparseable base URL fails closed as unknown', () => {
      expect(evaluatePasskeyCapability('not a url')).toMatchObject({ secureContextEligible: false, code: PASSKEY_CONFIG_UNKNOWN_CODE });
    });

    test.each(['ftp://host/file', 'file:///etc/passwd', 'ws://192.168.0.9', 'javascript:alert(1)'])(
      'a parseable but non-web scheme (%s) is classified as unknown config, never LAN messaging',
      value => {
        expect(evaluatePasskeyCapability(value)).toMatchObject({ secureContextEligible: false, code: PASSKEY_CONFIG_UNKNOWN_CODE });
      }
    );
  });
});
