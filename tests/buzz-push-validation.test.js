'use strict';

const crypto = require('node:crypto');
const {
  MAX_ENDPOINT_LENGTH,
  isBlockedIpv4,
  isBlockedIpv6,
  isBlockedIp,
  isValidPublicHostname,
  validatePushEndpoint,
  validatePushKeys,
  hashEndpoint
} = require('../lib/buzz-push-validation');

function validBrowserKeys() {
  const { publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const jwk = publicKey.export({ format: 'jwk' });
  const p256dh = Buffer.concat([
    Buffer.from([0x04]),
    Buffer.from(jwk.x, 'base64url'),
    Buffer.from(jwk.y, 'base64url')
  ]).toString('base64url');
  const auth = crypto.randomBytes(16).toString('base64url');
  return { p256dh, auth };
}

describe('buzz-push-validation (SSRF, endpoint URL, and key validation)', () => {
  test.each([
    'https://fcm.googleapis.com/fcm/send/token-123',
    'https://updates.push.services.mozilla.com/wpush/v2/abc_123-XYZ',
    'https://web.push.apple.com/QBSomeOpaquePushToken',
    'https://wns2-bl2p.notify.windows.com:443/w/?token=opaque'
  ])('accepts valid public HTTPS push endpoint %s', endpoint => {
    const parsed = validatePushEndpoint(endpoint);
    expect(parsed).toMatchObject({
      origin: expect.stringMatching(/^https:\/\//),
      hostname: expect.stringContaining('.')
    });
    expect(hashEndpoint(parsed.href)).toMatch(/^[a-f0-9]{64}$/);
  });

  test.each([
    '', null, 42,
    'https://fcm.googleapis.com/' + 'a'.repeat(MAX_ENDPOINT_LENGTH),
    'https://fcm.googleapis.com/' + 'é'.repeat(800),
    'https://fcm.googleapis.com/token with space',
    'https://fcm.googleapis.com/token\nnewline',
    'not a url',
    'http://fcm.googleapis.com/fcm/send/token',
    'ftp://fcm.googleapis.com/send/token',
    'file:///etc/passwd',
    'javascript:alert(1)',
    'https://user:pass@fcm.googleapis.com/send/token',
    'https://user@fcm.googleapis.com/send/token',
    'https://fcm.googleapis.com/send/token#fragment',
    'https://fcm.googleapis.com:8443/send/token',
    'https://fcm.googleapis.com:8080/send/token',
    'https://fcm.googleapis.com:80/send/token',
    'https://fcm.googleapis.com/',
    'https://fcm.googleapis.com',
    'https://localhost/push',
    'https://sub.localhost/push',
    'https://terra-pi.local/push',
    'https://metadata.internal/push',
    'https://router.home.arpa/push',
    'https://hub.lan/push',
    'https://box.localdomain/push',
    'https://sink.invalid/push',
    'https://host.corp/push',
    'https://app.intranet/push',
    'https://redis/push',
    'https://fcm.googleapis.com./push',
    'https://-bad.example.com/push',
    'https://bad-.example.com/push',
    'https://127.0.0.1/push',
    'https://10.0.0.5/push',
    'https://172.16.0.1/push',
    'https://192.168.1.50/push',
    'https://169.254.169.254/latest/meta-data',
    'https://100.64.0.1/push',
    'https://0.0.0.0/push',
    'https://2130706433/push',
    'https://8.8.8.8/push',
    'https://[::1]/push',
    'https://[::ffff:127.0.0.1]/push',
    'https://[fe80::1]/push',
    'https://[fc00::1]/push',
    'https://[fd12:3456::1]/push'
  ])('rejects unsafe or invalid push endpoint %p', endpoint => {
    expect(validatePushEndpoint(endpoint)).toBeNull();
  });

  test('classifies blocked private/loopback/link-local/CGNAT/reserved IPv4 and IPv6 addresses', () => {
    for (const blocked of [
      '0.0.0.0', '0.1.2.3', '10.0.0.1', '10.255.255.254',
      '100.64.0.1', '100.127.255.254', '127.0.0.1', '127.255.255.254',
      '169.254.169.254', '172.16.0.1', '172.31.255.254',
      '192.168.0.1', '192.0.0.1', '192.0.2.1', '192.88.99.1',
      '198.18.0.1', '198.19.255.254', '198.51.100.1', '203.0.113.1',
      '224.0.0.1', '240.0.0.1', '255.255.255.255',
      '::', '::1', '::127.0.0.1', '::ffff:127.0.0.1', '::ffff:7f00:1',
      '::ffff:10.0.0.1', '::ffff:169.254.169.254', '::ffff:100.64.0.5',
      '64:ff9b::1', '100::1', '2001::1', '2001:db8::1', '2002:c000:0204::1',
      'fc00::1', 'fd12:3456::1', 'fe80::1', 'fe80::1%eth0', 'fec0::1', 'ff02::1',
      '[::1]', '[127.0.0.1]', '', null, 'not-an-ip'
    ]) {
      expect(isBlockedIp(blocked)).toBe(true);
    }

    expect(isBlockedIpv4('bad')).toBe(true);
    expect(isBlockedIpv6('bad')).toBe(true);
    expect(isBlockedIpv6('2001:db8::1::2')).toBe(true);
    expect(isBlockedIpv6('1:2:3:4:5:6:7')).toBe(true);
    expect(isBlockedIpv6('1:2:3:4:5:6:7:8::9')).toBe(true);
    expect(isBlockedIpv6('gggg::1')).toBe(true);

    for (const allowed of [
      '93.184.216.34',
      '142.250.185.78',
      '172.32.0.1',
      '100.63.255.254',
      '100.128.0.1',
      '2606:4700:4700::1111',
      '2001:4860:4860::8888',
      '::ffff:93.184.216.34',
      '2001:4860:4860:0:0:0:0:8888'
    ]) {
      expect(isBlockedIp(allowed)).toBe(false);
    }
    expect(isValidPublicHostname('a'.repeat(254))).toBe(false);
    expect(isValidPublicHostname(null)).toBe(false);
  });

  test('validates P-256 p256dh and 16-byte auth keys strictly', () => {
    const keys = validBrowserKeys();
    expect(validatePushKeys(keys)).toEqual(keys);
    // Optional standard padding is accepted and normalized to unpadded base64url.
    expect(validatePushKeys({ p256dh: `${keys.p256dh}=`, auth: `${keys.auth}==` })).toEqual(keys);

    const badPrefix = Buffer.from(keys.p256dh, 'base64url');
    badPrefix[0] = 0x03;
    const zeroPoint = Buffer.concat([Buffer.from([0x04]), Buffer.alloc(64, 0)]).toString('base64url');

    for (const invalid of [
      null, [], Object.create({ p256dh: keys.p256dh, auth: keys.auth }),
      { p256dh: keys.p256dh },
      { ...keys, extra: 'nope' },
      { p256dh: 'not+valid/base64', auth: keys.auth },
      { p256dh: Buffer.alloc(64, 4).toString('base64url'), auth: keys.auth },
      { p256dh: badPrefix.toString('base64url'), auth: keys.auth },
      { p256dh: zeroPoint, auth: keys.auth },
      { p256dh: keys.p256dh, auth: Buffer.alloc(15, 1).toString('base64url') },
      { p256dh: keys.p256dh, auth: Buffer.alloc(17, 1).toString('base64url') }
    ]) {
      expect(validatePushKeys(invalid)).toBeNull();
    }
  });
});
