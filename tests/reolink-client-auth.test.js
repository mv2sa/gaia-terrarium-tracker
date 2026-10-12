'use strict';

const {
  ReolinkClient,
  createReolinkClient,
  defaultRandomNonce,
  mapTransportError,
  cameraError
} = require('../lib/reolink-client');
const {
  VALID_JPEG,
  PINNED_FP,
  mockPeerCert,
  buildTestClient
} = require('./helpers/reolink-test-helpers');

describe('reolink-client authentication, token lifecycle, and lockout safety', () => {
  const password = 'super-secret-password-xyz';

  test('logs in, caches token, and snapshot returns JPEG buffer', async () => {
    let loginCalls = 0;
    let snapCalls = 0;

    const requestImpl = jest.fn(async ({ url, method, body }) => {
      if (url.includes('cmd=Login')) {
        loginCalls += 1;
        expect(method).toBe('POST');
        const parsed = JSON.parse(body);
        expect(parsed[0].param.User.userName).toBe('admin');
        expect(parsed[0].param.User.password).toBe(password);
        return {
          statusCode: 200,
          headers: { 'content-type': 'application/json' },
          body: Buffer.from(JSON.stringify([{
            cmd: 'Login',
            code: 0,
            value: { Token: { name: 'tok_12345', leaseTime: 3600 } }
          }])),
          peerCertificate: mockPeerCert()
        };
      }
      if (url.includes('cmd=Snap')) {
        snapCalls += 1;
        expect(method).toBe('GET');
        expect(url).toContain('token=tok_12345');
        expect(url).toContain('rs=fixed-nonce');
        expect(url).toContain('channel=0');
        return {
          statusCode: 200,
          headers: { 'content-type': 'image/jpeg' },
          body: VALID_JPEG,
          peerCertificate: mockPeerCert()
        };
      }
      throw new Error(`Unexpected url: ${url}`);
    });

    const client = buildTestClient(createReolinkClient, requestImpl);
    const firstImage = await client.getSnapshot();
    expect(firstImage).toEqual(VALID_JPEG);
    expect(loginCalls).toBe(1);
    expect(snapCalls).toBe(1);

    // Second snapshot reuses cached token (exactly one login total)
    const secondImage = await client.getSnapshot();
    expect(secondImage).toEqual(VALID_JPEG);
    expect(loginCalls).toBe(1);
    expect(snapCalls).toBe(2);
  });

  test('two concurrent getSnapshot calls with expired token perform exactly one login request', async () => {
    let loginCalls = 0;
    let snapCalls = 0;

    const requestImpl = jest.fn(async ({ url }) => {
      if (url.includes('cmd=Login')) {
        loginCalls += 1;
        await new Promise(r => setTimeout(r, 20));
        return {
          statusCode: 200,
          headers: { 'content-type': 'application/json' },
          body: Buffer.from(JSON.stringify([{
            cmd: 'Login',
            code: 0,
            value: { Token: { name: 'tok_concurrent', leaseTime: 3600 } }
          }]))
        };
      }
      if (url.includes('cmd=Snap')) {
        snapCalls += 1;
        return {
          statusCode: 200,
          headers: { 'content-type': 'image/jpeg' },
          body: VALID_JPEG
        };
      }
    });

    const client = buildTestClient(createReolinkClient, requestImpl);
    const [img1, img2] = await Promise.all([
      client.getSnapshot(),
      client.getSnapshot()
    ]);

    expect(img1).toEqual(VALID_JPEG);
    expect(img2).toEqual(VALID_JPEG);
    expect(loginCalls).toBe(1);
    expect(snapCalls).toBe(2);
  });

  test('two concurrent login calls perform exactly one login request and return same token', async () => {
    let loginCalls = 0;

    const requestImpl = jest.fn(async () => {
      loginCalls += 1;
      await new Promise(r => setTimeout(r, 20));
      return {
        statusCode: 200,
        headers: { 'content-type': 'application/json' },
        body: Buffer.from(JSON.stringify([{
          cmd: 'Login',
          code: 0,
          value: { Token: { name: 'tok_login_dedup', leaseTime: 3600 } }
        }]))
      };
    });

    const client = buildTestClient(createReolinkClient, requestImpl);
    const [t1, t2] = await Promise.all([
      client.login(),
      client.login()
    ]);

    expect(t1).toBe('tok_login_dedup');
    expect(t2).toBe('tok_login_dedup');
    expect(loginCalls).toBe(1);
  });

  test('re-logins when cached token expires', async () => {
    let now = 1000;
    let loginCalls = 0;

    const requestImpl = jest.fn(async ({ url }) => {
      if (url.includes('cmd=Login')) {
        loginCalls += 1;
        return {
          statusCode: 200,
          headers: { 'content-type': 'application/json' },
          body: Buffer.from(JSON.stringify([{
            cmd: 'Login',
            code: 0,
            value: { Token: { name: `tok_${loginCalls}`, leaseTime: 400 } }
          }]))
        };
      }
      return {
        statusCode: 200,
        headers: { 'content-type': 'image/jpeg' },
        body: VALID_JPEG
      };
    });

    const client = buildTestClient(createReolinkClient, requestImpl, { nowMs: () => now });
    await client.getSnapshot();
    expect(loginCalls).toBe(1);

    // leaseTime 400 - 300 = 100s TTL => 100_000ms. Advance clock past TTL
    now += 150000;
    await client.getSnapshot();
    expect(loginCalls).toBe(2);
  });

  test('credential rejection (-7, -501, -502) is terminal, stops client, and never retries', async () => {
    for (const code of [-7, -501, -502]) {
      let calls = 0;
      const requestImpl = jest.fn(async () => {
        calls += 1;
        return {
          statusCode: 200,
          headers: { 'content-type': 'application/json' },
          body: Buffer.from(JSON.stringify([{
            cmd: 'Login',
            code: 1,
            error: { rspCode: code, detail: 'User or password error' }
          }]))
        };
      });

      const client = buildTestClient(createReolinkClient, requestImpl);
      await expect(client.getSnapshot()).rejects.toMatchObject({
        code: 'CAMERA_AUTH_REJECTED'
      });
      expect(calls).toBe(1);
      expect(client.stopped).toBe(true);

      // Immediate subsequent call fails closed without network call
      await expect(client.getSnapshot()).rejects.toMatchObject({
        code: 'CAMERA_AUTH_REJECTED'
      });
      await expect(client.login()).rejects.toMatchObject({
        code: 'CAMERA_AUTH_REJECTED'
      });
      expect(calls).toBe(1);
    }
  });

  test('account locked (-506) is terminal, surfaces unlock_time, and subsequent call fails fast with zero new requests', async () => {
    let calls = 0;
    const requestImpl = jest.fn(async () => {
      calls += 1;
      return {
        statusCode: 200,
        headers: { 'content-type': 'application/json' },
        body: Buffer.from(JSON.stringify([{
          cmd: 'Login',
          code: 1,
          error: { rspCode: -506, unlock_time: 299 }
        }]))
      };
    });

    const client = buildTestClient(createReolinkClient, requestImpl);
    try {
      await client.getSnapshot();
      throw new Error('Should have thrown');
    } catch (err) {
      expect(err.code).toBe('CAMERA_LOCKED');
      expect(err.unlock_time).toBe(299);
    }
    expect(calls).toBe(1);
    expect(client.stopped).toBe(true);

    // Subsequent call fails fast with CAMERA_LOCKED making zero new requests
    await expect(client.getSnapshot()).rejects.toMatchObject({
      code: 'CAMERA_LOCKED',
      unlock_time: 299
    });
    await expect(client.login()).rejects.toMatchObject({
      code: 'CAMERA_LOCKED',
      unlock_time: 299
    });
    await expect(client.getValidToken()).rejects.toMatchObject({
      code: 'CAMERA_LOCKED',
      unlock_time: 299
    });
    expect(calls).toBe(1);
  });

  test('Login returning -6 rejects with CAMERA_AUTH_REJECTED, client is stopped, and second getSnapshot makes zero new requests (MF2)', async () => {
    let calls = 0;
    const requestImpl = jest.fn(async () => {
      calls += 1;
      return {
        statusCode: 200,
        headers: { 'content-type': 'application/json' },
        body: Buffer.from(JSON.stringify([{
          cmd: 'Login',
          code: 1,
          error: { rspCode: -6, detail: 'session invalid' }
        }]))
      };
    });

    const client = buildTestClient(createReolinkClient, requestImpl);
    await expect(client.getSnapshot()).rejects.toMatchObject({
      code: 'CAMERA_AUTH_REJECTED'
    });
    expect(calls).toBe(1);
    expect(client.stopped).toBe(true);

    // Second getSnapshot makes zero new requests
    await expect(client.getSnapshot()).rejects.toMatchObject({
      code: 'CAMERA_AUTH_REJECTED'
    });
    expect(calls).toBe(1);
  });

  test('Login returning generic non-zero code rejects with CAMERA_AUTH_REJECTED, client is stopped, and second getSnapshot makes zero new requests (MF2)', async () => {
    let calls = 0;
    const requestImpl = jest.fn(async () => {
      calls += 1;
      return {
        statusCode: 200,
        headers: { 'content-type': 'application/json' },
        body: Buffer.from(JSON.stringify([{
          cmd: 'Login',
          code: 1,
          rspCode: -999
        }]))
      };
    });

    const client = buildTestClient(createReolinkClient, requestImpl);
    await expect(client.getSnapshot()).rejects.toMatchObject({
      code: 'CAMERA_AUTH_REJECTED'
    });
    expect(calls).toBe(1);
    expect(client.stopped).toBe(true);

    await expect(client.getSnapshot()).rejects.toMatchObject({
      code: 'CAMERA_AUTH_REJECTED'
    });
    expect(calls).toBe(1);
  });

  test('assertPinConfigured throws CAMERA_PIN_NOT_CONFIGURED when pinnedFingerprint is missing or empty (F5)', () => {
    const unpinned1 = new ReolinkClient({ host: '192.168.1.50', username: 'u', password: 'p', pinnedFingerprint: '' });
    expect(() => unpinned1.assertPinConfigured()).toThrow(expect.objectContaining({
      code: 'CAMERA_PIN_NOT_CONFIGURED'
    }));

    const unpinned2 = new ReolinkClient({ host: '192.168.1.50', username: 'u', password: 'p' });
    expect(() => unpinned2.assertPinConfigured()).toThrow(expect.objectContaining({
      code: 'CAMERA_PIN_NOT_CONFIGURED'
    }));
  });

  test('handles invalid login json response or missing token', async () => {
    const badJsonClient = buildTestClient(createReolinkClient, async () => ({
      statusCode: 200,
      headers: { 'content-type': 'application/json' },
      body: Buffer.from('not json')
    }));
    await expect(badJsonClient.getSnapshot()).rejects.toMatchObject({
      code: 'CAMERA_RESPONSE_INVALID'
    });

    const missingTokenClient = buildTestClient(createReolinkClient, async () => ({
      statusCode: 200,
      headers: { 'content-type': 'application/json' },
      body: Buffer.from(JSON.stringify([{ cmd: 'Login', code: 0, value: {} }]))
    }));
    await expect(missingTokenClient.getSnapshot()).rejects.toMatchObject({
      code: 'CAMERA_RESPONSE_INVALID'
    });
  });

  test('rejects non-200 HTTP status during login', async () => {
    const client = buildTestClient(createReolinkClient, async () => ({
      statusCode: 500,
      headers: {},
      body: Buffer.alloc(0)
    }));
    await expect(client.getSnapshot()).rejects.toMatchObject({
      code: 'CAMERA_UNREACHABLE'
    });
  });

  test('login throws CAMERA_LOCKED without unlock_time if field missing', async () => {
    const client = createReolinkClient({
      host: '192.168.1.50',
      username: 'u',
      password: 'p',
      pinnedFingerprint: PINNED_FP
    }, {
      peerCertificate: mockPeerCert(),
      requestImpl: async () => ({
        statusCode: 200,
        headers: { 'content-type': 'application/json' },
        body: Buffer.from(JSON.stringify([{ cmd: 'Login', code: 1, error: { rspCode: -506 } }]))
      })
    });

    await expect(client.login()).rejects.toMatchObject({
      code: 'CAMERA_LOCKED'
    });
  });

  test('login handles token leaseTime missing defaulting to 3600s', async () => {
    let now = 10000;
    const client = createReolinkClient({
      host: '192.168.1.50',
      username: 'u',
      password: 'p',
      pinnedFingerprint: PINNED_FP
    }, {
      nowMs: () => now,
      peerCertificate: mockPeerCert(),
      requestImpl: async () => ({
        statusCode: 200,
        headers: { 'content-type': 'application/json' },
        body: Buffer.from(JSON.stringify([{ cmd: 'Login', code: 0, value: { Token: { name: 'tok' } } }]))
      })
    });

    const tok = await client.login();
    expect(tok).toBe('tok');
    expect(client.tokenExpiryMs).toBe(now + 3300000);
  });

  test('login rejects redirects (302)', async () => {
    const client = createReolinkClient({
      host: '192.168.1.50',
      username: 'u',
      password: 'p',
      pinnedFingerprint: PINNED_FP
    }, {
      peerCertificate: mockPeerCert(),
      requestImpl: async () => ({
        statusCode: 302,
        headers: { location: 'http://foo' },
        body: Buffer.alloc(0)
      })
    });

    await expect(client.login()).rejects.toMatchObject({
      code: 'CAMERA_RESPONSE_INVALID'
    });
  });

  test('login & getValidToken & getSnapshot with stopReason = null', async () => {
    const stoppedNoReason = new ReolinkClient({ host: '192.168.1.50', username: 'u', password: 'p', pinnedFingerprint: '11:22' });
    stoppedNoReason.stopped = true;
    stoppedNoReason.stopReason = null;
    await expect(stoppedNoReason.login()).rejects.toMatchObject({ code: 'CAMERA_AUTH_REJECTED' });
    await expect(stoppedNoReason.getValidToken()).rejects.toMatchObject({ code: 'CAMERA_AUTH_REJECTED' });
    await expect(stoppedNoReason.getSnapshot()).rejects.toMatchObject({ code: 'CAMERA_AUTH_REJECTED' });
  });

  test('login with single object response (not array)', async () => {
    const objLoginClient = createReolinkClient({
      host: '192.168.1.50',
      username: 'u',
      password: 'p',
      pinnedFingerprint: PINNED_FP
    }, {
      peerCertificate: mockPeerCert(),
      requestImpl: async () => ({
        statusCode: 200,
        headers: { 'content-type': 'application/json' },
        body: Buffer.from(JSON.stringify({ cmd: 'Login', code: 0, value: { Token: { name: 'tok_obj', leaseTime: 3600 } } }))
      })
    });
    const tokObj = await objLoginClient.login();
    expect(tokObj).toBe('tok_obj');
  });

  test('getValidToken throws immediately when client is stopped', async () => {
    const client = createReolinkClient({
      host: '192.168.1.50',
      username: 'u',
      password: 'p',
      pinnedFingerprint: '11:22'
    });
    client.stopped = true;
    client.stopReason = 'CAMERA_AUTH_REJECTED';
    await expect(client.getValidToken()).rejects.toMatchObject({
      code: 'CAMERA_AUTH_REJECTED'
    });
  });

  test('constructor defaults and seam fallback from config', () => {
    const customNow = () => 12345;
    const customNonce = () => 'my-nonce';
    const customLookup = jest.fn();
    const customRequest = jest.fn();

    const client = new ReolinkClient({
      host: '192.168.1.50',
      username: 'u',
      password: 'p',
      pinnedFingerprint: '11:22',
      requestImpl: customRequest,
      nowMs: customNow,
      randomNonce: customNonce,
      dnsLookup: customLookup
    });

    expect(client.port).toBe(443);
    expect(client.channel).toBe(0);
    expect(client.timeoutMs).toBe(5000);
    expect(client.maxBytes).toBe(2000000);
    expect(client.nowMs()).toBe(12345);
    expect(client.randomNonce()).toBe('my-nonce');
    expect(client.requestImpl).toBe(customRequest);
    expect(client.dnsLookup).toBe(customLookup);
  });

  test('defaultRandomNonce generates random hex string', () => {
    const nonce = defaultRandomNonce();
    expect(typeof nonce).toBe('string');
    expect(nonce.length).toBeGreaterThan(0);
  });

  test('default constructor with no arguments', () => {
    const emptyClient = new ReolinkClient();
    expect(emptyClient.port).toBe(443);
    expect(emptyClient.channel).toBe(0);
  });

  test('mapTransportError classifies null, typed errors, timeouts, and others', () => {
    const nullErr = mapTransportError(null);
    expect(nullErr.code).toBe('CAMERA_UNREACHABLE');

    for (const code of [
      'CAMERA_CERTIFICATE_CHANGED',
      'CAMERA_AUTH_REJECTED',
      'CAMERA_LOCKED',
      'CAMERA_TIMEOUT',
      'CAMERA_RESPONSE_INVALID',
      'CAMERA_HOST_INVALID'
    ]) {
      const err = cameraError(code, 'err');
      expect(mapTransportError(err)).toBe(err);
    }

    expect(mapTransportError({ code: 'TIMEOUT' }).code).toBe('CAMERA_TIMEOUT');
    expect(mapTransportError({ code: 'ESOCKETTIMEDOUT' }).code).toBe('CAMERA_TIMEOUT');
    expect(mapTransportError(new Error('generic')).code).toBe('CAMERA_UNREACHABLE');
  });
});
