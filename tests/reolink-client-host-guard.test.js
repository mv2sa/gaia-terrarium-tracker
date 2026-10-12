'use strict';

const {
  assertCameraHostAllowed,
  isAllowedAddress,
  normalizeAddress
} = require('../lib/reolink-client');

describe('reolink-client host guard (SSRF protection & net.BlockList)', () => {
  test('allows private LAN and Tailscale IPv4 addresses', async () => {
    const allowed = [
      '192.168.1.10',
      '192.168.0.1',
      '10.0.0.1',
      '10.254.0.1',
      '172.16.0.1',
      '172.31.255.254',
      '100.64.0.1',
      '100.100.100.100'
    ];
    for (const ip of allowed) {
      expect(isAllowedAddress(ip)).toBe(true);
      await expect(assertCameraHostAllowed(ip)).resolves.toEqual([ip]);
    }
  });

  test('allows Unique Local / Tailscale IPv6 addresses', async () => {
    const allowed = ['fc00::1', 'fd00::1', 'fd7a:1111:2222::1'];
    for (const ip of allowed) {
      expect(isAllowedAddress(ip)).toBe(true);
      await expect(assertCameraHostAllowed(ip)).resolves.toEqual([ip]);
    }
  });

  test('rejects loopback addresses (127.0.0.0/8 and ::1) to prevent SSRF', async () => {
    const loopbacks = [
      '127.0.0.1',
      '127.0.0.2',
      '127.255.255.254',
      '::1',
      '::ffff:127.0.0.1'
    ];
    for (const ip of loopbacks) {
      expect(isAllowedAddress(ip)).toBe(false);
      await expect(assertCameraHostAllowed(ip)).rejects.toMatchObject({
        code: 'CAMERA_HOST_INVALID'
      });
    }

    const dnsLookup = jest.fn(async (hostname) => {
      if (hostname === 'localhost') return [{ address: '127.0.0.1' }];
      return [];
    });
    await expect(assertCameraHostAllowed('localhost', dnsLookup)).rejects.toMatchObject({
      code: 'CAMERA_HOST_INVALID'
    });
  });

  test('rejects public internet IPv4 addresses', async () => {
    const publicIps = ['8.8.8.8', '1.1.1.1', '142.250.190.46', '172.32.0.1', '192.169.0.1'];
    for (const ip of publicIps) {
      expect(isAllowedAddress(ip)).toBe(false);
      await expect(assertCameraHostAllowed(ip)).rejects.toMatchObject({
        code: 'CAMERA_HOST_INVALID'
      });
    }
  });

  test('rejects link-local, cloud metadata, multicast, unspecified, and broadcast', async () => {
    const blocked = [
      '0.0.0.0',
      '169.254.169.254',
      '169.254.0.1',
      '224.0.0.1',
      '255.255.255.255',
      '::',
      'fe80::1',
      'ff02::1',
      'fd00:ec2::254'
    ];
    for (const ip of blocked) {
      expect(isAllowedAddress(ip)).toBe(false);
      await expect(assertCameraHostAllowed(ip)).rejects.toMatchObject({
        code: 'CAMERA_HOST_INVALID'
      });
    }
  });

  test('rejects hex-mapped link-local IPv4 in IPv6 (::ffff:a9fe:a9fe)', async () => {
    const mapped = '::ffff:a9fe:a9fe';
    expect(isAllowedAddress(mapped)).toBe(false);
    await expect(assertCameraHostAllowed(mapped)).rejects.toMatchObject({
      code: 'CAMERA_HOST_INVALID'
    });

    const loopbackMapped = '::ffff:7f00:0001';
    expect(isAllowedAddress(loopbackMapped)).toBe(false);

    const allowedMapped = '::ffff:0a00:0001';
    expect(isAllowedAddress(allowedMapped)).toBe(true);

    const dottedMapped = '::ffff:192.168.1.1';
    expect(isAllowedAddress(dottedMapped)).toBe(true);
  });

  test('validates hostnames via DNS lookup seam', async () => {
    const dnsLookup = jest.fn(async (hostname) => {
      if (hostname === 'camera.lan') return [{ address: '192.168.1.50' }];
      if (hostname === 'evil.com') return [{ address: '8.8.8.8' }];
      if (hostname === 'unresolvable.lan') throw new Error('ENOTFOUND');
      return [];
    });

    await expect(assertCameraHostAllowed('camera.lan', dnsLookup)).resolves.toEqual(['192.168.1.50']);
    await expect(assertCameraHostAllowed('evil.com', dnsLookup)).rejects.toMatchObject({
      code: 'CAMERA_HOST_INVALID'
    });
    await expect(assertCameraHostAllowed('unresolvable.lan', dnsLookup)).rejects.toMatchObject({
      code: 'CAMERA_HOST_INVALID'
    });
    await expect(assertCameraHostAllowed('empty.lan', jest.fn(async () => []))).rejects.toMatchObject({
      code: 'CAMERA_HOST_INVALID'
    });
  });

  test('assertCameraHostAllowed with DNS returning a mix of allowed and disallowed addresses rejects with CAMERA_HOST_INVALID', async () => {
    const mixedDns = jest.fn(async () => [
      { address: '192.168.1.50' },
      { address: '8.8.8.8' }
    ]);
    await expect(assertCameraHostAllowed('mixed.lan', mixedDns)).rejects.toMatchObject({
      code: 'CAMERA_HOST_INVALID'
    });
  });

  test('rejects malformed or empty host', async () => {
    await expect(assertCameraHostAllowed('')).rejects.toMatchObject({ code: 'CAMERA_HOST_INVALID' });
    await expect(assertCameraHostAllowed('http://camera.lan')).rejects.toMatchObject({ code: 'CAMERA_HOST_INVALID' });
    await expect(assertCameraHostAllowed('camera.lan/path')).rejects.toMatchObject({ code: 'CAMERA_HOST_INVALID' });
    await expect(assertCameraHostAllowed('user:pass@camera.lan')).rejects.toMatchObject({ code: 'CAMERA_HOST_INVALID' });
    await expect(assertCameraHostAllowed('camera.lan:443')).rejects.toMatchObject({ code: 'CAMERA_HOST_INVALID' });
  });

  test('isAllowedAddress returns false for non-IP strings', () => {
    expect(isAllowedAddress('not-an-ip-address')).toBe(false);
    expect(isAllowedAddress('')).toBe(false);
  });

  test('normalizeAddress with invalid hex mapping', () => {
    expect(normalizeAddress('::ffff:invalid:hex')).toBe('::ffff:invalid:hex');
  });

  test('assertCameraHostAllowed handles DNS records as plain strings', async () => {
    const dnsLookup = jest.fn(async () => ['192.168.1.1']);
    await expect(assertCameraHostAllowed('mycamera.lan', dnsLookup)).resolves.toEqual(['192.168.1.1']);
  });

  test('assertCameraHostAllowed handles DNS returning a single object instead of array', async () => {
    const singleRecordDns = jest.fn(async () => ({ address: '192.168.1.1' }));
    await expect(assertCameraHostAllowed('single.lan', singleRecordDns)).resolves.toEqual(['192.168.1.1']);
  });
});
