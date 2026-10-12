'use strict';

const {
  createReolinkClient,
  extractRspCode
} = require('../lib/reolink-client');
const {
  VALID_JPEG,
  PINNED_FP,
  mockPeerCert,
  buildTestClient
} = require('./helpers/reolink-test-helpers');

describe('reolink-client snapshot fetch and response validation', () => {
  test('re-logins on session invalid (-6 or -21) during snapshot and retries once', async () => {
    let loginCalls = 0;
    let snapCalls = 0;

    const requestImpl = jest.fn(async ({ url }) => {
      if (url.includes('cmd=Login')) {
        loginCalls += 1;
        return {
          statusCode: 200,
          headers: { 'content-type': 'application/json' },
          body: Buffer.from(JSON.stringify([{
            cmd: 'Login',
            code: 0,
            value: { Token: { name: `token_${loginCalls}`, leaseTime: 3600 } }
          }]))
        };
      }
      if (url.includes('cmd=Snap')) {
        snapCalls += 1;
        if (snapCalls === 1) {
          return {
            statusCode: 200,
            headers: { 'content-type': 'application/json' },
            body: Buffer.from(JSON.stringify([{
              cmd: 'Snap',
              code: 1,
              error: { rspCode: -6, detail: 'session invalid' }
            }]))
          };
        }
        return {
          statusCode: 200,
          headers: { 'content-type': 'image/jpeg' },
          body: VALID_JPEG
        };
      }
    });

    const client = buildTestClient(createReolinkClient, requestImpl);
    const img = await client.getSnapshot();
    expect(img).toEqual(VALID_JPEG);
    expect(loginCalls).toBe(2);
    expect(snapCalls).toBe(2);
  });

  test('fails closed with CAMERA_RESPONSE_INVALID if session invalid persists after re-login', async () => {
    const requestImpl = jest.fn(async ({ url }) => {
      if (url.includes('cmd=Login')) {
        return {
          statusCode: 200,
          headers: { 'content-type': 'application/json' },
          body: Buffer.from(JSON.stringify([{
            cmd: 'Login',
            code: 0,
            value: { Token: { name: 'tok_relogin', leaseTime: 3600 } }
          }]))
        };
      }
      return {
        statusCode: 200,
        headers: { 'content-type': 'application/json' },
        body: Buffer.from(JSON.stringify([{
          cmd: 'Snap',
          code: 1,
          error: { rspCode: -21, detail: 'session invalid again' }
        }]))
      };
    });

    const client = buildTestClient(createReolinkClient, requestImpl);
    await expect(client.getSnapshot()).rejects.toMatchObject({
      code: 'CAMERA_RESPONSE_INVALID'
    });
  });

  test('rejects non-JPEG content-type (e.g. text/html login page returned on unauth)', async () => {
    const requestImpl = jest.fn(async ({ url }) => {
      if (url.includes('cmd=Login')) {
        return {
          statusCode: 200,
          headers: { 'content-type': 'application/json' },
          body: Buffer.from(JSON.stringify([{
            cmd: 'Login',
            code: 0,
            value: { Token: { name: 'tok_1', leaseTime: 3600 } }
          }]))
        };
      }
      return {
        statusCode: 200,
        headers: { 'content-type': 'text/html; charset=utf-8' },
        body: Buffer.from('<html><body>Login Page</body></html>')
      };
    });

    const client = buildTestClient(createReolinkClient, requestImpl);
    await expect(client.getSnapshot()).rejects.toMatchObject({
      code: 'CAMERA_RESPONSE_INVALID'
    });
  });

  test('rejects image/jpeg with invalid magic bytes', async () => {
    const requestImpl = jest.fn(async ({ url }) => {
      if (url.includes('cmd=Login')) {
        return {
          statusCode: 200,
          headers: { 'content-type': 'application/json' },
          body: Buffer.from(JSON.stringify([{
            cmd: 'Login',
            code: 0,
            value: { Token: { name: 'tok_1', leaseTime: 3600 } }
          }]))
        };
      }
      return {
        statusCode: 200,
        headers: { 'content-type': 'image/jpeg' },
        body: Buffer.from('GIF89a corrupted image')
      };
    });

    const client = buildTestClient(createReolinkClient, requestImpl);
    await expect(client.getSnapshot()).rejects.toMatchObject({
      code: 'CAMERA_RESPONSE_INVALID'
    });
  });

  test('rejects oversized snapshot body', async () => {
    const requestImpl = jest.fn(async ({ url }) => {
      if (url.includes('cmd=Login')) {
        return {
          statusCode: 200,
          headers: { 'content-type': 'application/json' },
          body: Buffer.from(JSON.stringify([{
            cmd: 'Login',
            code: 0,
            value: { Token: { name: 'tok_1', leaseTime: 3600 } }
          }]))
        };
      }
      const huge = Buffer.concat([VALID_JPEG, Buffer.alloc(1_000_001)]);
      return {
        statusCode: 200,
        headers: { 'content-type': 'image/jpeg' },
        body: huge
      };
    });

    const client = buildTestClient(createReolinkClient, requestImpl, { maxBytes: 500_000 });
    await expect(client.getSnapshot()).rejects.toMatchObject({
      code: 'CAMERA_RESPONSE_INVALID'
    });
  });

  test('maps request timeout to CAMERA_TIMEOUT', async () => {
    const requestImpl = jest.fn(async () => {
      const err = new Error('ETIMEDOUT');
      err.code = 'ETIMEDOUT';
      throw err;
    });

    const client = buildTestClient(createReolinkClient, requestImpl);
    await expect(client.getSnapshot()).rejects.toMatchObject({
      code: 'CAMERA_TIMEOUT'
    });
  });

  test('maps network errors to CAMERA_UNREACHABLE', async () => {
    const requestImpl = jest.fn(async () => {
      const err = new Error('ECONNREFUSED');
      err.code = 'ECONNREFUSED';
      throw err;
    });

    const client = buildTestClient(createReolinkClient, requestImpl);
    await expect(client.getSnapshot()).rejects.toMatchObject({
      code: 'CAMERA_UNREACHABLE'
    });
  });

  test('refuses redirects (HTTP 301/302)', async () => {
    const requestImpl = jest.fn(async () => ({
      statusCode: 302,
      headers: { location: 'https://attacker.com/' },
      body: Buffer.alloc(0)
    }));

    const client = buildTestClient(createReolinkClient, requestImpl);
    await expect(client.getSnapshot()).rejects.toMatchObject({
      code: 'CAMERA_RESPONSE_INVALID'
    });
  });

  test('error messages and objects never leak the password', async () => {
    const sensitivePassword = 'ultra-secret-test-password-12345';
    const failingClient = buildTestClient(createReolinkClient, async () => {
      const err = new Error('Something failed in transport');
      throw err;
    }, { password: sensitivePassword });

    try {
      await failingClient.getSnapshot();
      throw new Error('Should have thrown');
    } catch (err) {
      expect(err.message).not.toContain(sensitivePassword);
      expect(JSON.stringify(err)).not.toContain(sensitivePassword);
    }
  });

  test('auth rejection on snapshot surfaces and stops client', async () => {
    let call = 0;
    const requestImpl = jest.fn(async ({ url }) => {
      call += 1;
      if (url.includes('cmd=Login')) {
        return {
          statusCode: 200,
          headers: { 'content-type': 'application/json' },
          body: Buffer.from(JSON.stringify([{
            cmd: 'Login',
            code: 0,
            value: { Token: { name: 'tok_snap_rej', leaseTime: 3600 } }
          }]))
        };
      }
      return {
        statusCode: 200,
        headers: { 'content-type': 'application/json' },
        body: Buffer.from(JSON.stringify([{
          cmd: 'Snap',
          code: 1,
          error: { rspCode: -7 }
        }]))
      };
    });

    const client = buildTestClient(createReolinkClient, requestImpl);
    await expect(client.getSnapshot()).rejects.toMatchObject({
      code: 'CAMERA_AUTH_REJECTED'
    });
    expect(client.stopped).toBe(true);

    await expect(client.getSnapshot()).rejects.toMatchObject({
      code: 'CAMERA_AUTH_REJECTED'
    });
  });

  test('account locked on snapshot surfaces unlock_time', async () => {
    const requestImpl = jest.fn(async ({ url }) => {
      if (url.includes('cmd=Login')) {
        return {
          statusCode: 200,
          headers: { 'content-type': 'application/json' },
          body: Buffer.from(JSON.stringify([{
            cmd: 'Login',
            code: 0,
            value: { Token: { name: 'tok_snap_lock', leaseTime: 3600 } }
          }]))
        };
      }
      return {
        statusCode: 200,
        headers: { 'content-type': 'application/json' },
        body: Buffer.from(JSON.stringify([{
          cmd: 'Snap',
          code: 1,
          error: { rspCode: -506, unlock_time: 120 }
        }]))
      };
    });

    const client = buildTestClient(createReolinkClient, requestImpl);
    try {
      await client.getSnapshot();
      throw new Error('Should have thrown');
    } catch (err) {
      expect(err.code).toBe('CAMERA_LOCKED');
      expect(err.unlock_time).toBe(120);
    }
  });

  test('snapshot request handles transport failure on snapshot specifically', async () => {
    let call = 0;
    const client = createReolinkClient({
      host: '192.168.1.50',
      username: 'u',
      password: 'p',
      pinnedFingerprint: PINNED_FP
    }, {
      peerCertificate: mockPeerCert(),
      requestImpl: async ({ url }) => {
        call += 1;
        if (url.includes('cmd=Login')) {
          return {
            statusCode: 200,
            headers: { 'content-type': 'application/json' },
            body: Buffer.from(JSON.stringify([{ cmd: 'Login', code: 0, value: { Token: { name: 'tok', leaseTime: 3600 } } }]))
          };
        }
        const err = new Error('ECONNRESET');
        err.code = 'ECONNRESET';
        throw err;
      }
    });

    await expect(client.getSnapshot()).rejects.toMatchObject({
      code: 'CAMERA_UNREACHABLE'
    });
  });

  test('snapshot request handles certificate mismatch on snapshot specifically', async () => {
    const client = createReolinkClient({
      host: '192.168.1.50',
      username: 'u',
      password: 'p',
      pinnedFingerprint: PINNED_FP
    }, {
      peerCertificate: mockPeerCert(),
      requestImpl: async ({ url }) => {
        if (url.includes('cmd=Login')) {
          return {
            statusCode: 200,
            headers: { 'content-type': 'application/json' },
            body: Buffer.from(JSON.stringify([{ cmd: 'Login', code: 0, value: { Token: { name: 'tok', leaseTime: 3600 } } }]))
          };
        }
        return {
          statusCode: 200,
          headers: { 'content-type': 'image/jpeg' },
          body: VALID_JPEG,
          peerCertificate: mockPeerCert('33445566778899aabbccddeeff00112233445566778899aabbccddeeff001122')
        };
      }
    });

    await expect(client.getSnapshot()).rejects.toMatchObject({
      code: 'CAMERA_CERTIFICATE_CHANGED'
    });
  });

  test('snapshot request handles redirect (302) on snapshot specifically', async () => {
    const client = createReolinkClient({
      host: '192.168.1.50',
      username: 'u',
      password: 'p',
      pinnedFingerprint: PINNED_FP
    }, {
      peerCertificate: mockPeerCert(),
      requestImpl: async ({ url }) => {
        if (url.includes('cmd=Login')) {
          return {
            statusCode: 200,
            headers: { 'content-type': 'application/json' },
            body: Buffer.from(JSON.stringify([{ cmd: 'Login', code: 0, value: { Token: { name: 'tok', leaseTime: 3600 } } }]))
          };
        }
        return {
          statusCode: 302,
          headers: { location: 'http://redirect' },
          body: Buffer.alloc(0)
        };
      }
    });

    await expect(client.getSnapshot()).rejects.toMatchObject({
      code: 'CAMERA_RESPONSE_INVALID'
    });
  });

  test('snapshot request handles non-200 status on snapshot specifically', async () => {
    const client = createReolinkClient({
      host: '192.168.1.50',
      username: 'u',
      password: 'p',
      pinnedFingerprint: PINNED_FP
    }, {
      peerCertificate: mockPeerCert(),
      requestImpl: async ({ url }) => {
        if (url.includes('cmd=Login')) {
          return {
            statusCode: 200,
            headers: { 'content-type': 'application/json' },
            body: Buffer.from(JSON.stringify([{ cmd: 'Login', code: 0, value: { Token: { name: 'tok', leaseTime: 3600 } } }]))
          };
        }
        return {
          statusCode: 500,
          headers: {},
          body: Buffer.alloc(0)
        };
      }
    });

    await expect(client.getSnapshot()).rejects.toMatchObject({
      code: 'CAMERA_UNREACHABLE'
    });
  });

  test('snapshot request handles rspCode -501 and -502', async () => {
    for (const rspCode of [-501, -502]) {
      const client = createReolinkClient({
        host: '192.168.1.50',
        username: 'u',
        password: 'p',
        pinnedFingerprint: PINNED_FP
      }, {
        peerCertificate: mockPeerCert(),
        requestImpl: async ({ url }) => {
          if (url.includes('cmd=Login')) {
            return {
              statusCode: 200,
              headers: { 'content-type': 'application/json' },
              body: Buffer.from(JSON.stringify([{ cmd: 'Login', code: 0, value: { Token: { name: 'tok', leaseTime: 3600 } } }]))
            };
          }
          return {
            statusCode: 200,
            headers: { 'content-type': 'application/json' },
            body: Buffer.from(JSON.stringify([{ cmd: 'Snap', code: 1, error: { rspCode } }]))
          };
        }
      });

      await expect(client.getSnapshot()).rejects.toMatchObject({
        code: 'CAMERA_AUTH_REJECTED'
      });
    }
  });

  test('snapshot request handles rspCode -506 without unlock_time', async () => {
    const client = createReolinkClient({
      host: '192.168.1.50',
      username: 'u',
      password: 'p',
      pinnedFingerprint: PINNED_FP
    }, {
      peerCertificate: mockPeerCert(),
      requestImpl: async ({ url }) => {
        if (url.includes('cmd=Login')) {
          return {
            statusCode: 200,
            headers: { 'content-type': 'application/json' },
            body: Buffer.from(JSON.stringify([{ cmd: 'Login', code: 0, value: { Token: { name: 'tok', leaseTime: 3600 } } }]))
          };
        }
        return {
          statusCode: 200,
          headers: { 'content-type': 'application/json' },
          body: Buffer.from(JSON.stringify([{ cmd: 'Snap', code: 1, error: { rspCode: -506 } }]))
        };
      }
    });

    await expect(client.getSnapshot()).rejects.toMatchObject({
      code: 'CAMERA_LOCKED'
    });
  });

  test('snapshot response where body is a string and headers has no content-type', async () => {
    const noHeadersSnapClient = createReolinkClient({
      host: '192.168.1.50',
      username: 'u',
      password: 'p',
      pinnedFingerprint: PINNED_FP
    }, {
      peerCertificate: mockPeerCert(),
      requestImpl: async ({ url }) => {
        if (url.includes('cmd=Login')) {
          return {
            statusCode: 200,
            headers: { 'content-type': 'application/json' },
            body: Buffer.from(JSON.stringify([{ cmd: 'Login', code: 0, value: { Token: { name: 'tok', leaseTime: 3600 } } }]))
          };
        }
        return {
          statusCode: 200,
          headers: {},
          body: 'plain string body'
        };
      }
    });
    await expect(noHeadersSnapClient.getSnapshot()).rejects.toMatchObject({
      code: 'CAMERA_RESPONSE_INVALID',
      message: expect.stringContaining('unknown')
    });
  });

  test('snapshot response where JSON is single object with unlock_time on item directly', async () => {
    const itemUnlockClient = createReolinkClient({
      host: '192.168.1.50',
      username: 'u',
      password: 'p',
      pinnedFingerprint: PINNED_FP
    }, {
      peerCertificate: mockPeerCert(),
      requestImpl: async ({ url }) => {
        if (url.includes('cmd=Login')) {
          return {
            statusCode: 200,
            headers: { 'content-type': 'application/json' },
            body: Buffer.from(JSON.stringify([{ cmd: 'Login', code: 0, value: { Token: { name: 'tok', leaseTime: 3600 } } }]))
          };
        }
        return {
          statusCode: 200,
          headers: { 'content-type': 'application/json' },
          body: Buffer.from(JSON.stringify({ cmd: 'Snap', code: 1, rspCode: -506, unlock_time: 45 }))
        };
      }
    });
    try {
      await itemUnlockClient.getSnapshot();
      throw new Error('Should have thrown');
    } catch (err) {
      expect(err.code).toBe('CAMERA_LOCKED');
      expect(err.unlock_time).toBe(45);
    }
  });

  test('snapshot response where body is undefined', async () => {
    const undefinedBodyClient = createReolinkClient({
      host: '192.168.1.50',
      username: 'u',
      password: 'p',
      pinnedFingerprint: PINNED_FP
    }, {
      peerCertificate: mockPeerCert(),
      requestImpl: async ({ url }) => {
        if (url.includes('cmd=Login')) {
          return {
            statusCode: 200,
            headers: { 'content-type': 'application/json' },
            body: Buffer.from(JSON.stringify([{ cmd: 'Login', code: 0, value: { Token: { name: 'tok', leaseTime: 3600 } } }]))
          };
        }
        return {
          statusCode: 200,
          headers: {},
          body: undefined
        };
      }
    });
    await expect(undefinedBodyClient.getSnapshot()).rejects.toMatchObject({
      code: 'CAMERA_RESPONSE_INVALID'
    });
  });

  test('snapshot response with unhandled rspCode -999', async () => {
    const unhandledRspClient = createReolinkClient({
      host: '192.168.1.50',
      username: 'u',
      password: 'p',
      pinnedFingerprint: PINNED_FP
    }, {
      peerCertificate: mockPeerCert(),
      requestImpl: async ({ url }) => {
        if (url.includes('cmd=Login')) {
          return {
            statusCode: 200,
            headers: { 'content-type': 'application/json' },
            body: Buffer.from(JSON.stringify([{ cmd: 'Login', code: 0, value: { Token: { name: 'tok', leaseTime: 3600 } } }]))
          };
        }
        return {
          statusCode: 200,
          headers: { 'content-type': 'application/json' },
          body: Buffer.from(JSON.stringify([{ cmd: 'Snap', code: 1, error: { rspCode: -999 } }]))
        };
      }
    });
    await expect(unhandledRspClient.getSnapshot()).rejects.toMatchObject({
      code: 'CAMERA_RESPONSE_INVALID'
    });
  });

  test('snapshot request appends width and height matching snapshotQuality with default 720p', async () => {
    const urlsCalled = [];
    const requestImpl = jest.fn(async ({ url }) => {
      urlsCalled.push(url);
      if (url.includes('cmd=Login')) {
        return {
          statusCode: 200,
          headers: { 'content-type': 'application/json' },
          body: Buffer.from(JSON.stringify([{
            cmd: 'Login',
            code: 0,
            value: { Token: { name: 'tok_snap', leaseTime: 3600 } }
          }]))
        };
      }
      return {
        statusCode: 200,
        headers: { 'content-type': 'image/jpeg' },
        body: VALID_JPEG
      };
    });

    // 1. Default (unspecified) -> 720p (width=1280&height=720)
    const clientDefault = buildTestClient(createReolinkClient, requestImpl);
    expect(clientDefault.snapshotQuality).toBe('720p');
    await clientDefault.getSnapshot();
    const snapUrlDefault = urlsCalled.find(u => u.includes('cmd=Snap'));
    expect(snapUrlDefault).toContain('&width=1280&height=720');

    // 2. Explicit 720p
    urlsCalled.length = 0;
    const client720p = buildTestClient(createReolinkClient, requestImpl, { snapshotQuality: '720p' });
    expect(client720p.snapshotQuality).toBe('720p');
    await client720p.getSnapshot();
    const snapUrl720p = urlsCalled.find(u => u.includes('cmd=Snap'));
    expect(snapUrl720p).toContain('&width=1280&height=720');

    // 3. Explicit 1080p -> width=1920&height=1080
    urlsCalled.length = 0;
    const client1080p = buildTestClient(createReolinkClient, requestImpl, { snapshotQuality: '1080p' });
    expect(client1080p.snapshotQuality).toBe('1080p');
    await client1080p.getSnapshot();
    const snapUrl1080p = urlsCalled.find(u => u.includes('cmd=Snap'));
    expect(snapUrl1080p).toContain('&width=1920&height=1080');

    // 4. Explicit 4k -> width=3840&height=2160
    urlsCalled.length = 0;
    const client4k = buildTestClient(createReolinkClient, requestImpl, { snapshotQuality: '4k' });
    expect(client4k.snapshotQuality).toBe('4k');
    await client4k.getSnapshot();
    const snapUrl4k = urlsCalled.find(u => u.includes('cmd=Snap'));
    expect(snapUrl4k).toContain('&width=3840&height=2160');

    // 5. Invalid / unrecognized quality falls back to 720p
    urlsCalled.length = 0;
    const clientInvalid = buildTestClient(createReolinkClient, requestImpl, { snapshotQuality: 'unsupported-res' });
    expect(clientInvalid.snapshotQuality).toBe('720p');
    await clientInvalid.getSnapshot();
    const snapUrlInvalid = urlsCalled.find(u => u.includes('cmd=Snap'));
    expect(snapUrlInvalid).toContain('&width=1280&height=720');

    // 6. Direct instance mutation fallback covers defensive default
    clientDefault.snapshotQuality = 'corrupted-direct';
    urlsCalled.length = 0;
    await clientDefault.getSnapshot();
    const snapUrlMutated = urlsCalled.find(u => u.includes('cmd=Snap'));
    expect(snapUrlMutated).toContain('&width=1280&height=720');
  });

  test('extractRspCode edge cases', () => {
    expect(extractRspCode(null)).toBeNull();
    expect(extractRspCode({})).toBeNull();
    expect(extractRspCode({ code: -6 })).toBe(-6);
    expect(extractRspCode({ rspCode: -7 })).toBe(-7);
    expect(extractRspCode({ error: { rspCode: -506 } })).toBe(-506);
    expect(extractRspCode('primitive')).toBeNull();
    expect(extractRspCode(123)).toBeNull();
    expect(extractRspCode({ code: 0 })).toBeNull();
    expect(extractRspCode({ code: 'not-number' })).toBeNull();
    expect(extractRspCode({ error: { other: 'field' } })).toBeNull();
    expect(extractRspCode({ error: null })).toBeNull();
  });
});
