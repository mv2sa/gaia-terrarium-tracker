'use strict';

const express = require('express');
const request = require('supertest');
const { createCameraLiveRouter } = require('../routes/camera-live');

const VALID_JPEG = Buffer.from([0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x10, 0x4A, 0x46, 0x49, 0x46]);
const VALID_HEX64 = '112233445566778899aabbccddeeff00112233445566778899aabbccddeeff00';

function createApp(depsOverrides = {}) {
  const app = express();
  app.use(express.json());
  const logger = {
    error: jest.fn(),
    info: jest.fn(),
    warn: jest.fn()
  };

  const defaultConfigs = {
    gaia: {
      host: '192.168.1.50',
      port: 443,
      channel: 0,
      pinnedFingerprint: VALID_HEX64,
      username: 'admin',
      password: 'secure-camera-password-xyz',
      configured: true
    }
  };

  const defaultCreateClient = jest.fn(config => ({
    config,
    stopped: false,
    stopReason: null,
    getSnapshot: jest.fn(async () => VALID_JPEG)
  }));

  const defaultTlsConnect = jest.fn(async () => ({
    fingerprint256: VALID_HEX64
  }));

  const router = createCameraLiveRouter({
    readConfig: jest.fn(async id => (defaultConfigs[id] ? { ...defaultConfigs[id] } : null)),
    createClient: defaultCreateClient,
    tlsConnect: defaultTlsConnect,
    logger,
    ...depsOverrides
  });

  app.use(router);
  return { app, logger, defaultCreateClient, defaultConfigs, defaultTlsConnect };
}

describe('POST /api/cameras/:terrariumId/test (OWNER)', () => {
  test.each(['live', 'test'].flatMap(route => ['probe', 'login', 'snapshot'].map(step => [route, step])))(
    'removal during %s %s prevents any later client dispatch', async (route, step) => {
      const started = Promise.withResolvers(), release = Promise.withResolvers();
      const calls = [];
      const pause = async phase => {
        calls.push(phase);
        if (step === phase) { started.resolve(); await release.promise; }
      };
      const cameras = require('../lib/camera-retirement').createCameraRetirement({
        loadRegistry: () => ({ terrariums: [{ id: 'gaia' }] }), stageConfig: jest.fn()
      });
      const { app } = createApp({ cameraRetirement: cameras, assertCameraHostAllowed: async () => ['192.168.1.50'],
        createClient: config => require('../lib/reolink-client').createReolinkClient(config, {
          dnsLookup: async () => [{ address: '192.168.1.50', family: 4 }],
          tlsConnect: () => pause('probe'),
          requestImpl: async ({ method }) => {
            await pause(method === 'POST' ? 'login' : 'snapshot');
            const value = method === 'POST' ? { code: 0, value: { Token: { name: 'fixture', leaseTime: 60 } } }
              : { code: 1, error: { rspCode: -6 } };
            return { statusCode: 200, headers: { 'content-type': 'application/json' }, body: Buffer.from(JSON.stringify([value])) };
          }
        }) });
      const pending = (route === 'live' ? request(app).get('/api/cameras/gaia/live') :
        request(app).post('/api/cameras/gaia/test').send({ host: '192.168.1.50', pinnedFingerprint: VALID_HEX64 })).then(res => res);
      await started.promise;
      const before = [...calls];
      cameras.retire('gaia');
      release.resolve();
      const response = await pending;
      expect(calls).toEqual(before);
      expect(response.status).toBe(404);
    });

  test.each(['read', 'host', 'probe', 'snapshot'])('retirement during %s suppresses the result and later camera calls', async phase => {
    const started = Promise.withResolvers(), release = Promise.withResolvers();
    const steps = [];
    const step = async (name, result) => {
      steps.push(name);
      if (phase === name) { started.resolve(); await release.promise; }
      return result;
    };
    const cameras = require('../lib/camera-retirement').createCameraRetirement({
      loadRegistry: () => ({ terrariums: [{ id: 'garden' }] }), stageConfig: () => null
    });
    const { app } = createApp({ cameraRetirement: cameras,
      readConfig: () => step('read', { host: 'fixture.invalid', username: 'sample', password: 'fixture' }),
      assertCameraHostAllowed: () => step('host', []),
      tlsConnect: () => step('probe', { fingerprint256: VALID_HEX64 }),
      createClient: () => ({ getSnapshot: () => step('snapshot', VALID_JPEG) }) });
    const body = phase === 'snapshot' ? { pinnedFingerprint: VALID_HEX64 } : {};
    const pending = request(app).post('/api/cameras/garden/test').send(body).then(res => res);
    await started.promise;
    cameras.stage('garden', { terrariums: [{ id: 'garden' }] }).commit();
    release.resolve();
    const result = await pending;
    expect(result.status).toBe(404);
    expect(result.body).toEqual({ code: 'CAMERA_NOT_CONFIGURED' });
    expect(steps).toEqual({ read: ['read'], host: ['read', 'host'], probe: ['read', 'host', 'probe'],
      snapshot: ['read', 'host', 'snapshot'] }[phase]);
  });

  describe('Probe mode (no candidate pin)', () => {
    test('retirement cancels a pending certificate probe and suppresses a late failure', async () => {
      const started = Promise.withResolvers(), release = Promise.withResolvers();
      const cameras = require('../lib/camera-retirement').createCameraRetirement({
        loadRegistry: () => ({ terrariums: [{ id: 'garden' }] }), stageConfig: () => null
      });
      const { app, defaultCreateClient } = createApp({ cameraRetirement: cameras,
        assertCameraHostAllowed: async () => [], tlsConnect: ({ signal }) => { started.resolve(signal); return release.promise; } });
      const response = request(app).post('/api/cameras/garden/test').send({ host: 'fixture.invalid' }).then(res => res);
      const signal = await started.promise;
      cameras.retire('garden');
      release.reject(new Error('synthetic failure'));
      const result = await response;
      expect(result.status).toBe(404);
      expect(result.body).toEqual({ code: 'CAMERA_NOT_CONFIGURED' });
      expect(signal?.aborted).toBe(true);
      expect(defaultCreateClient).not.toHaveBeenCalled();
    });

    test('performs TLS-only probe with NO credentials sent and returns requiresPinApproval', async () => {
      const { app, defaultCreateClient, defaultTlsConnect } = createApp();
      const res = await request(app)
        .post('/api/cameras/unpinned/test')
        .send({
          host: '192.168.1.75',
          port: 443
        });

      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        requiresPinApproval: true,
        fingerprint: VALID_HEX64
      });
      expect(defaultCreateClient).toHaveBeenCalledTimes(0);
      expect(defaultTlsConnect).toHaveBeenCalledTimes(1);
      expect(defaultTlsConnect).toHaveBeenCalledWith(expect.objectContaining({
        host: '192.168.1.75',
        probe: true
      }));
    });

    test('handles TLS-only probe failure returning mapped or default error code', async () => {
      // 1. With mapped code CAMERA_TIMEOUT -> 504
      const { app: appTimeout } = createApp({
        tlsConnect: jest.fn(async () => {
          const err = new Error('TLS connect timeout');
          err.code = 'CAMERA_TIMEOUT';
          throw err;
        })
      });

      const resTimeout = await request(appTimeout)
        .post('/api/cameras/unpinned/test')
        .send({ host: '192.168.1.75' });

      expect(resTimeout.status).toBe(504);
      expect(resTimeout.body).toEqual({
        ok: false,
        code: 'CAMERA_TIMEOUT',
        status: 'unavailable'
      });

      // 2. Without code -> defaults to CAMERA_UNREACHABLE -> 502
      const { app: appNoCode } = createApp({
        tlsConnect: jest.fn(async () => {
          throw new Error('TLS connect socket closed');
        })
      });

      const resNoCode = await request(appNoCode)
        .post('/api/cameras/unpinned/test')
        .send({ host: '192.168.1.75' });

      expect(resNoCode.status).toBe(502);
      expect(resNoCode.body).toEqual({
        ok: false,
        code: 'CAMERA_UNREACHABLE',
        status: 'unavailable'
      });

      // 3. With unmapped code -> defaults to 502
      const { app: appUnmapped } = createApp({
        tlsConnect: jest.fn(async () => {
          const err = new Error('Unknown TLS err');
          err.code = 'UNKNOWN_TLS_ERROR';
          throw err;
        })
      });

      const resUnmapped = await request(appUnmapped)
        .post('/api/cameras/unpinned/test')
        .send({ host: '192.168.1.75' });

      expect(resUnmapped.status).toBe(502);
      expect(resUnmapped.body).toEqual({
        ok: false,
        code: 'UNKNOWN_TLS_ERROR',
        status: 'unavailable'
      });
    });

    test('handles null and empty string pinnedFingerprint in test body', async () => {
      const { app } = createApp({
        readConfig: async () => null
      });
      const res1 = await request(app).post('/api/cameras/empty/test').send({
        host: '192.168.1.80',
        pinnedFingerprint: null
      });
      expect(res1.status).toBe(200);
      expect(res1.body.requiresPinApproval).toBe(true);

      const res2 = await request(app).post('/api/cameras/empty/test').send({
        host: '192.168.1.80',
        pinnedFingerprint: ''
      });
      expect(res2.status).toBe(200);
      expect(res2.body.requiresPinApproval).toBe(true);
    });

    test('uses default 443 and 0 when port and channel are null and stored is null', async () => {
      const { app, defaultTlsConnect } = createApp({
        readConfig: async () => null
      });
      const res = await request(app).post('/api/cameras/empty/test').send({
        host: '192.168.1.80',
        port: null,
        channel: null
      });
      expect(res.status).toBe(200);
      expect(res.body.requiresPinApproval).toBe(true);
      expect(defaultTlsConnect).toHaveBeenCalledWith(expect.objectContaining({
        port: 443
      }));
    });
  });

  describe('Verification mode (with candidate pin)', () => {
    test('with matching candidate pin from body: performs ONE login + snapshot and returns ok: true', async () => {
      const { app, defaultCreateClient } = createApp();
      const res = await request(app)
        .post('/api/cameras/gaia/test')
        .send({
          pinnedFingerprint: VALID_HEX64
        });

      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        ok: true,
        fingerprint: VALID_HEX64
      });
      expect(defaultCreateClient).toHaveBeenCalledTimes(1);
    });

    test('with candidate pin resolved from stored config when omitted in body: tests with stored pin', async () => {
      const { app, defaultCreateClient } = createApp();
      const res = await request(app)
        .post('/api/cameras/gaia/test')
        .send({});

      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        ok: true,
        fingerprint: VALID_HEX64
      });
      expect(defaultCreateClient).toHaveBeenCalledTimes(1);
    });

    test('uses stored host, port, channel, username, password when omitted in test body', async () => {
      const { app, defaultCreateClient } = createApp({
        readConfig: async () => ({
          host: '192.168.1.80',
          port: 8443,
          channel: 2,
          username: 'op',
          password: 'pwd',
          pinnedFingerprint: VALID_HEX64
        })
      });
      const res = await request(app).post('/api/cameras/gaia/test').send({
        port: null,
        channel: null
      });
      expect(res.status).toBe(200);
      expect(res.body.ok).toBe(true);
      expect(defaultCreateClient).toHaveBeenCalledWith(expect.objectContaining({
        host: '192.168.1.80',
        port: 8443,
        channel: 2,
        username: 'op',
        password: 'pwd'
      }));
    });

    test('with mismatching pin: fails closed with 502 CAMERA_CERTIFICATE_CHANGED', async () => {
      const { app } = createApp({
        createClient: () => ({
          getSnapshot: jest.fn(async () => {
            const err = new Error('Pin mismatch');
            err.code = 'CAMERA_CERTIFICATE_CHANGED';
            throw err;
          })
        })
      });

      const res = await request(app)
        .post('/api/cameras/gaia/test')
        .send({
          pinnedFingerprint: VALID_HEX64
        });

      expect(res.status).toBe(502);
      expect(res.body).toEqual({
        ok: false,
        code: 'CAMERA_CERTIFICATE_CHANGED',
        status: 'unavailable'
      });
    });

    test('respects camera lockout on -506 returning locked without retry', async () => {
      let attempts = 0;
      const { app } = createApp({
        createClient: () => ({
          getSnapshot: jest.fn(async () => {
            attempts += 1;
            const err = new Error('Account locked');
            err.code = 'CAMERA_LOCKED';
            err.unlock_time = 300;
            throw err;
          })
        })
      });

      const res = await request(app)
        .post('/api/cameras/gaia/test')
        .send({
          pinnedFingerprint: VALID_HEX64
        });

      expect(res.status).toBe(502);
      expect(res.body).toEqual({
        ok: false,
        code: 'CAMERA_LOCKED',
        status: 'unavailable',
        unlock_time: 300
      });
      expect(attempts).toBe(1);
    });

    test('maps snapshot failure without code or with unmapped code in test to 502', async () => {
      // 1. Without code
      const { app: appNoCode } = createApp({
        createClient: () => ({
          getSnapshot: async () => {
            throw new Error('uncoded snapshot fail');
          }
        })
      });
      const resNoCode = await request(appNoCode).post('/api/cameras/gaia/test').send({
        pinnedFingerprint: VALID_HEX64
      });
      expect(resNoCode.status).toBe(502);
      expect(resNoCode.body).toEqual({
        ok: false,
        code: 'CAMERA_UNAVAILABLE',
        status: 'unavailable'
      });
      expect(resNoCode.body).not.toHaveProperty('unlock_time');

      // 2. With unmapped code and without unlock_time
      const { app: appUnmapped } = createApp({
        createClient: () => ({
          getSnapshot: async () => {
            const err = new Error('Unmapped snapshot err');
            err.code = 'UNMAPPED_SNAPSHOT_CODE';
            throw err;
          }
        })
      });
      const resUnmapped = await request(appUnmapped).post('/api/cameras/gaia/test').send({
        pinnedFingerprint: VALID_HEX64
      });
      expect(resUnmapped.status).toBe(502);
      expect(resUnmapped.body).toEqual({
        ok: false,
        code: 'UNMAPPED_SNAPSHOT_CODE',
        status: 'unavailable'
      });
    });

    test('rejects with pin when password or username missing in both body and stored', async () => {
      const { app } = createApp({
        readConfig: async () => null
      });
      const res1 = await request(app).post('/api/cameras/empty/test').send({
        host: '192.168.1.80',
        pinnedFingerprint: VALID_HEX64,
        username: 'admin'
      });
      expect(res1.status).toBe(400);
      expect(res1.body.code).toBe('CAMERA_CONFIG_INVALID');

      const res2 = await request(app).post('/api/cameras/empty/test').send({
        host: '192.168.1.80',
        pinnedFingerprint: VALID_HEX64,
        password: 'pwd'
      });
      expect(res2.status).toBe(400);
      expect(res2.body.code).toBe('CAMERA_CONFIG_INVALID');
    });
  });

  describe('Input validation and host checks', () => {
    test('handles omitted body completely without crashing', async () => {
      const app = express();
      // Intentionally no express.json() so req.body is undefined
      app.use(createCameraLiveRouter({
        readConfig: async () => null,
        logger: { error: jest.fn() }
      }));
      const res = await request(app).post('/api/cameras/t1/test');
      expect(res.status).toBe(400);
      expect(res.body.code).toBe('CAMERA_CONFIG_INVALID');
    });

    test('rejects test connection with 400 when host is missing or invalid', async () => {
      const { app } = createApp();
      const res1 = await request(app)
        .post('/api/cameras/unconfigured/test')
        .send({ host: '' });
      expect(res1.status).toBe(400);
      expect(res1.body.code).toBe('CAMERA_CONFIG_INVALID');

      const res2 = await request(app)
        .post('/api/cameras/unconfigured/test')
        .send({ host: 'host\0null' });
      expect(res2.status).toBe(400);
      expect(res2.body.code).toBe('CAMERA_CONFIG_INVALID');
    });

    test('rejects test when host is omitted in body and stored config is null', async () => {
      const { app } = createApp({
        readConfig: async () => null
      });
      const res = await request(app).post('/api/cameras/empty/test').send({});
      expect(res.status).toBe(400);
      expect(res.body.code).toBe('CAMERA_CONFIG_INVALID');
    });

    test('handles readConfig throwing during test request', async () => {
      const { app } = createApp({
        readConfig: async () => { throw new Error('config fail'); }
      });
      const res = await request(app).post('/api/cameras/gaia/test').send({
        host: '192.168.1.80',
        port: null,
        channel: null
      });
      expect(res.status).toBe(200);
      expect(res.body.requiresPinApproval).toBe(true);
    });

    test('rejects test connection with 400 when port is invalid', async () => {
      const { app } = createApp();
      const res1 = await request(app)
        .post('/api/cameras/gaia/test')
        .send({ port: 70000 });
      expect(res1.status).toBe(400);
      expect(res1.body.code).toBe('CAMERA_CONFIG_INVALID');

      const res2 = await request(app)
        .post('/api/cameras/gaia/test')
        .send({ port: 'not-a-number' });
      expect(res2.status).toBe(400);
      expect(res2.body.code).toBe('CAMERA_CONFIG_INVALID');
    });

    test('rejects test connection with 400 when channel is invalid', async () => {
      const { app } = createApp();
      const res1 = await request(app)
        .post('/api/cameras/gaia/test')
        .send({ channel: -1 });
      expect(res1.status).toBe(400);
      expect(res1.body.code).toBe('CAMERA_CONFIG_INVALID');

      const res2 = await request(app)
        .post('/api/cameras/gaia/test')
        .send({ channel: 'not-a-number' });
      expect(res2.status).toBe(400);
      expect(res2.body.code).toBe('CAMERA_CONFIG_INVALID');
    });

    test('rejects test connection with 400 when candidate pin is invalid string format', async () => {
      const { app } = createApp();
      const res = await request(app)
        .post('/api/cameras/gaia/test')
        .send({ pinnedFingerprint: 'not-valid-hex' });

      expect(res.status).toBe(400);
      expect(res.body.code).toBe('CAMERA_CONFIG_INVALID');
    });

    test('rejects test connection with 502 CAMERA_HOST_INVALID when host is blocked by SSRF guard', async () => {
      const { app } = createApp();
      const res = await request(app)
        .post('/api/cameras/ssrf/test')
        .send({
          host: '127.0.0.1'
        });

      expect(res.status).toBe(502);
      expect(res.body).toEqual({
        ok: false,
        code: 'CAMERA_HOST_INVALID',
        status: 'unavailable'
      });
    });

    test('handles assertHostAllowed error without code or with unmapped code', async () => {
      // 1. Without code -> defaults to CAMERA_HOST_INVALID
      const { app: appNoCode } = createApp({
        assertCameraHostAllowed: async () => {
          throw new Error('Host resolution failure');
        }
      });
      const resNoCode = await request(appNoCode).post('/api/cameras/t1/test').send({
        host: '192.168.1.1'
      });
      expect(resNoCode.status).toBe(502);
      expect(resNoCode.body).toEqual({
        ok: false,
        code: 'CAMERA_HOST_INVALID',
        status: 'unavailable'
      });

      // 2. With unmapped code -> defaults to 502
      const { app: appUnmapped } = createApp({
        assertCameraHostAllowed: async () => {
          const err = new Error('Custom host error');
          err.code = 'CUSTOM_HOST_CODE';
          throw err;
        }
      });
      const resUnmapped = await request(appUnmapped).post('/api/cameras/t1/test').send({
        host: '192.168.1.1'
      });
      expect(resUnmapped.status).toBe(502);
      expect(resUnmapped.body).toEqual({
        ok: false,
        code: 'CUSTOM_HOST_CODE',
        status: 'unavailable'
      });
    });
  });
});
