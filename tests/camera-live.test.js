'use strict';

const express = require('express');
const request = require('supertest');
const { createCameraLiveRouter } = require('../routes/camera-live');

const VALID_JPEG = Buffer.from([0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x10, 0x4A, 0x46, 0x49, 0x46]);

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
      pinnedFingerprint: '11:22:33:44:55:66',
      username: 'admin',
      password: 'secure-camera-password-xyz',
      configured: true
    }
  };

  const defaultCredentials = {
    gaia: {
      username: 'admin',
      password: 'secure-camera-password-xyz'
    }
  };

  let clientInstances = [];
  const defaultCreateClient = jest.fn(config => {
    const client = {
      config,
      stopped: false,
      stopReason: null,
      getSnapshot: jest.fn(async () => VALID_JPEG)
    };
    clientInstances.push(client);
    return client;
  });

  const defaultTlsConnect = jest.fn(async () => ({
    fingerprint256: '11:22:33:44:55:66:77:88:99:aa:bb:cc:dd:ee:ff:00:11:22:33:44:55:66:77:88:99:aa:bb:cc:dd:ee:ff:00'
  }));

  const routerDeps = {
    writeConfig: jest.fn(async opts => {
      defaultConfigs[opts.terrariumId] = { ...opts, configured: true };
      return { terrariumId: opts.terrariumId, config: opts };
    }),
    deleteConfig: jest.fn(async id => {
      const deleted = Boolean(defaultConfigs[id]);
      delete defaultConfigs[id];
      return { terrariumId: id, deleted };
    }),
    createClient: defaultCreateClient,
    tlsConnect: defaultTlsConnect,
    logger,
    ...depsOverrides
  };

  if (!routerDeps.readConfig && !depsOverrides.loadCameraConfig && !depsOverrides.readCredential) {
    routerDeps.readConfig = jest.fn(async id => (defaultConfigs[id] ? { ...defaultConfigs[id] } : null));
  } else if (!routerDeps.readConfig) {
    if (!routerDeps.loadCameraConfig) {
      routerDeps.loadCameraConfig = jest.fn(id => defaultConfigs[id] || null);
    }
    if (!routerDeps.readCredential) {
      routerDeps.readCredential = jest.fn(id => defaultCredentials[id] || null);
    }
  }

  const router = createCameraLiveRouter(routerDeps);

  app.use(router);
  return { app, logger, clientInstances, defaultCreateClient, defaultConfigs, defaultTlsConnect };
}

describe('GET /api/cameras/:terrariumId/live', () => {

  test('returns 404 CAMERA_NOT_CONFIGURED when camera is not configured for terrarium', async () => {
    const { app } = createApp();
    const res = await request(app).get('/api/cameras/unknown-enclosure/live');

    expect(res.status).toBe(404);
    expect(res.body).toEqual({ code: 'CAMERA_NOT_CONFIGURED' });
  });

  test('returns 404 CAMERA_NOT_CONFIGURED when config has no host', async () => {
    const { app } = createApp({
      loadCameraConfig: jest.fn(async () => ({ enabled: false }))
    });
    const res = await request(app).get('/api/cameras/gaia/live');

    expect(res.status).toBe(404);
    expect(res.body).toEqual({ code: 'CAMERA_NOT_CONFIGURED' });
  });

  test('returns 503 CAMERA_CONFIG_UNAVAILABLE when loadCameraConfig throws (MF3)', async () => {
    const { app } = createApp({
      loadCameraConfig: jest.fn(async () => {
        throw new Error('Config read failed');
      })
    });
    const res = await request(app).get('/api/cameras/gaia/live');

    expect(res.status).toBe(503);
    expect(res.body).toEqual({ code: 'CAMERA_CONFIG_UNAVAILABLE', status: 'unavailable' });

    // With err.code already set
    const appWithCode = express();
    appWithCode.use(createCameraLiveRouter({
      loadCameraConfig: async () => {
        const err = new Error('Explicit code');
        err.code = 'EXPLICIT_CONFIG_CODE';
        throw err;
      },
      logger: { error: jest.fn() }
    }));
    const resWithCode = await request(appWithCode).get('/api/cameras/gaia/live');
    expect(resWithCode.status).toBe(502);
    expect(resWithCode.body).toEqual({ code: 'EXPLICIT_CONFIG_CODE', status: 'unavailable' });

    // When readConfig throws without code
    const appNoCode = express();
    appNoCode.use(createCameraLiveRouter({
      readConfig: async () => { throw new Error('No code error'); },
      logger: { error: jest.fn() }
    }));
    const resNoCode = await request(appNoCode).get('/api/cameras/gaia/live');
    expect(resNoCode.status).toBe(503);
    expect(resNoCode.body).toEqual({ code: 'CAMERA_CONFIG_UNAVAILABLE', status: 'unavailable' });
  });

  test('returns 502 CAMERA_RESPONSE_INVALID when client returns a non-JPEG buffer (F1)', async () => {
    const { app } = createApp({
      createClient: () => ({
        getSnapshot: jest.fn(async () => Buffer.from('NOT_A_JPEG_BUFFER'))
      })
    });
    const res = await request(app).get('/api/cameras/gaia/live');

    expect(res.status).toBe(502);
    expect(res.body).toEqual({ code: 'CAMERA_RESPONSE_INVALID', status: 'unavailable' });
  });

  test('returns 424 CAMERA_PIN_NOT_CONFIGURED when pin is missing/empty (F5)', async () => {
    const { app } = createApp({
      createClient: () => ({
        getSnapshot: jest.fn(async () => {
          const err = new Error('Pinned fingerprint missing');
          err.code = 'CAMERA_PIN_NOT_CONFIGURED';
          throw err;
        })
      })
    });
    const res = await request(app).get('/api/cameras/gaia/live');

    expect(res.status).toBe(424);
    expect(res.body).toEqual({ code: 'CAMERA_PIN_NOT_CONFIGURED', status: 'unavailable' });
  });

  test('returns 424 CAMERA_CREDENTIAL_MISSING when credentials are not configured', async () => {
    const { app } = createApp({
      readCredential: jest.fn(async () => null)
    });
    const res = await request(app).get('/api/cameras/gaia/live');

    expect(res.status).toBe(424);
    expect(res.body).toEqual({ code: 'CAMERA_CREDENTIAL_MISSING' });
  });

  test('returns 424 CAMERA_CREDENTIAL_MISSING when password is missing', async () => {
    const { app } = createApp({
      readCredential: jest.fn(async () => ({ username: 'admin' }))
    });
    const res = await request(app).get('/api/cameras/gaia/live');

    expect(res.status).toBe(424);
    expect(res.body).toEqual({ code: 'CAMERA_CREDENTIAL_MISSING' });
  });

  test('returns 502 when readCredential throws storage error', async () => {
    const { app, logger } = createApp({
      readCredential: jest.fn(async () => {
        const err = new Error('Insecure file mode');
        err.code = 'CAMERA_CREDENTIAL_STORAGE_INSECURE';
        throw err;
      })
    });
    const res = await request(app).get('/api/cameras/gaia/live');

    expect(res.status).toBe(502);
    expect(res.body).toEqual({ code: 'CAMERA_CREDENTIAL_STORAGE_INSECURE', status: 'unavailable' });
    expect(logger.error).toHaveBeenCalled();
  });

  test('returns 200 with image/jpeg, no-store cache control and JPEG bytes on success', async () => {
    const { app } = createApp();
    const res = await request(app).get('/api/cameras/gaia/live');

    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toContain('image/jpeg');
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.body).toEqual(VALID_JPEG);
  });

  test('reuses cached client across multiple requests to the same terrarium', async () => {
    const { app, defaultCreateClient } = createApp();

    const res1 = await request(app).get('/api/cameras/gaia/live');
    expect(res1.status).toBe(200);

    const res2 = await request(app).get('/api/cameras/gaia/live');
    expect(res2.status).toBe(200);

    expect(defaultCreateClient).toHaveBeenCalledTimes(1);
  });

  test('recreates client when configuration or credentials change', async () => {
    let host = '192.168.1.50';
    const { app, defaultCreateClient } = createApp({
      loadCameraConfig: jest.fn(async () => ({ host, port: 443 }))
    });

    await request(app).get('/api/cameras/gaia/live');
    expect(defaultCreateClient).toHaveBeenCalledTimes(1);

    // Config changes
    host = '192.168.1.51';
    await request(app).get('/api/cameras/gaia/live');
    expect(defaultCreateClient).toHaveBeenCalledTimes(2);
  });

  test('maps CAMERA_TIMEOUT to 504 status', async () => {
    const { app, logger } = createApp({
      createClient: () => ({
        getSnapshot: jest.fn(async () => {
          const err = new Error('Camera timeout');
          err.code = 'CAMERA_TIMEOUT';
          throw err;
        })
      })
    });

    const res = await request(app).get('/api/cameras/gaia/live');
    expect(res.status).toBe(504);
    expect(res.body).toEqual({ code: 'CAMERA_TIMEOUT', status: 'unavailable' });
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('CAMERA_TIMEOUT'));
  });

  test('maps CAMERA_AUTH_REJECTED to 502 status', async () => {
    const { app } = createApp({
      createClient: () => ({
        getSnapshot: jest.fn(async () => {
          const err = new Error('Auth rejected');
          err.code = 'CAMERA_AUTH_REJECTED';
          throw err;
        })
      })
    });

    const res = await request(app).get('/api/cameras/gaia/live');
    expect(res.status).toBe(502);
    expect(res.body).toEqual({ code: 'CAMERA_AUTH_REJECTED', status: 'unavailable' });
  });

  test('maps CAMERA_LOCKED to 502 status', async () => {
    const { app } = createApp({
      createClient: () => ({
        getSnapshot: jest.fn(async () => {
          const err = new Error('Camera locked');
          err.code = 'CAMERA_LOCKED';
          throw err;
        })
      })
    });

    const res = await request(app).get('/api/cameras/gaia/live');
    expect(res.status).toBe(502);
    expect(res.body).toEqual({ code: 'CAMERA_LOCKED', status: 'unavailable' });
  });

  test('maps CAMERA_CERTIFICATE_CHANGED to 502 status', async () => {
    const { app } = createApp({
      createClient: () => ({
        getSnapshot: jest.fn(async () => {
          const err = new Error('Certificate mismatch');
          err.code = 'CAMERA_CERTIFICATE_CHANGED';
          throw err;
        })
      })
    });

    const res = await request(app).get('/api/cameras/gaia/live');
    expect(res.status).toBe(502);
    expect(res.body).toEqual({ code: 'CAMERA_CERTIFICATE_CHANGED', status: 'unavailable' });
  });

  test('maps CAMERA_UNREACHABLE and other camera errors to 502 status', async () => {
    const { app } = createApp({
      createClient: () => ({
        getSnapshot: jest.fn(async () => {
          const err = new Error('Network failure');
          err.code = 'CAMERA_UNREACHABLE';
          throw err;
        })
      })
    });

    const res = await request(app).get('/api/cameras/gaia/live');
    expect(res.status).toBe(502);
    expect(res.body).toEqual({ code: 'CAMERA_UNREACHABLE', status: 'unavailable' });
  });

  test('handles client creation throwing synchronously with 502', async () => {
    const { app } = createApp({
      createClient: () => {
        const err = new Error('Invalid host');
        err.code = 'CAMERA_HOST_INVALID';
        throw err;
      }
    });

    const res = await request(app).get('/api/cameras/gaia/live');
    expect(res.status).toBe(502);
    expect(res.body).toEqual({ code: 'CAMERA_HOST_INVALID', status: 'unavailable' });
  });

  test('never leaks host, credentials, or file paths in response or logs', async () => {
    const sensitiveHost = '192.168.1.99';
    const sensitivePass = 'super-secret-password-xyz';
    const sensitivePath = '/var/secret/auth/camera-credentials/gaia.json';

    const { app, logger } = createApp({
      loadCameraConfig: async () => ({ host: sensitiveHost, port: 443 }),
      readCredential: async () => ({ username: 'admin', password: sensitivePass }),
      createClient: () => ({
        getSnapshot: async () => {
          const err = new Error(`Connection to ${sensitiveHost} failed at ${sensitivePath} using ${sensitivePass}`);
          err.code = 'CAMERA_UNREACHABLE';
          throw err;
        }
      })
    });

    const res = await request(app).get('/api/cameras/gaia/live');
    expect(res.status).toBe(502);

    const bodyString = JSON.stringify(res.body);
    expect(bodyString).not.toContain(sensitiveHost);
    expect(bodyString).not.toContain(sensitivePass);
    expect(bodyString).not.toContain(sensitivePath);

    for (const call of logger.error.mock.calls) {
      const logString = call.join(' ');
      expect(logString).not.toContain(sensitiveHost);
      expect(logString).not.toContain(sensitivePass);
      expect(logString).not.toContain(sensitivePath);
    }
  });

  test('default router instantiation without arguments works', async () => {
    const router = createCameraLiveRouter();
    expect(router).toBeDefined();

    const app = express();
    app.use(router);
    const res = await request(app).get('/api/cameras/any/live');
    expect(res.status).toBe(404);
  });

  test('default readCredential returns null causing 424', async () => {
    const router = createCameraLiveRouter({
      loadCameraConfig: async () => ({ host: '192.168.1.10' })
    });
    const app = express();
    app.use(router);
    const res = await request(app).get('/api/cameras/t1/live');
    expect(res.status).toBe(424);
    expect(res.body).toEqual({ code: 'CAMERA_CREDENTIAL_MISSING' });
  });

  test('handles errors without error.code falling back to default code and 502 status', async () => {
    // 1. readCredential throws without code
    const app1 = express();
    app1.use(createCameraLiveRouter({
      loadCameraConfig: async () => ({ host: '192.168.1.10' }),
      readCredential: async () => { throw new Error('storage died'); },
      logger: { error: jest.fn() }
    }));
    const res1 = await request(app1).get('/api/cameras/t1/live');
    expect(res1.status).toBe(502);
    expect(res1.body).toEqual({ code: 'CAMERA_CREDENTIAL_STORAGE_INSECURE', status: 'unavailable' });

    // 1b. readCredential throws with unmapped code
    const app1b = express();
    app1b.use(createCameraLiveRouter({
      loadCameraConfig: async () => ({ host: '192.168.1.10' }),
      readCredential: async () => {
        const err = new Error('unmapped');
        err.code = 'UNMAPPED_STORAGE_CODE';
        throw err;
      },
      logger: { error: jest.fn() }
    }));
    const res1b = await request(app1b).get('/api/cameras/t1/live');
    expect(res1b.status).toBe(502);
    expect(res1b.body).toEqual({ code: 'UNMAPPED_STORAGE_CODE', status: 'unavailable' });

    // 2. createClient throws without code
    const app2 = express();
    app2.use(createCameraLiveRouter({
      loadCameraConfig: async () => ({ host: '192.168.1.10' }),
      readCredential: async () => ({ username: 'u', password: 'p' }),
      createClient: () => { throw new Error('init failed'); },
      logger: { error: jest.fn() }
    }));
    const res2 = await request(app2).get('/api/cameras/t1/live');
    expect(res2.status).toBe(502);
    expect(res2.body).toEqual({ code: 'CAMERA_UNAVAILABLE', status: 'unavailable' });

    // 3. getSnapshot throws without code
    const app3 = express();
    app3.use(createCameraLiveRouter({
      loadCameraConfig: async () => ({ host: '192.168.1.10' }),
      readCredential: async () => ({ username: 'u', password: 'p' }),
      createClient: () => ({ getSnapshot: async () => { throw new Error('snapshot died'); } }),
      logger: { error: jest.fn() }
    }));
    const res3 = await request(app3).get('/api/cameras/t1/live');
    expect(res3.status).toBe(502);
    expect(res3.body).toEqual({ code: 'CAMERA_UNAVAILABLE', status: 'unavailable' });

    // 4. getSnapshot throws with unknown code
    const app4 = express();
    app4.use(createCameraLiveRouter({
      loadCameraConfig: async () => ({ host: '192.168.1.10' }),
      readCredential: async () => ({ username: 'u', password: 'p' }),
      createClient: () => ({
        getSnapshot: async () => {
          const err = new Error('weird error');
          err.code = 'SOME_CUSTOM_ERROR';
          throw err;
        }
      }),
      logger: { error: jest.fn() }
    }));
    const res4 = await request(app4).get('/api/cameras/t1/live');
    expect(res4.status).toBe(502);
    expect(res4.body).toEqual({ code: 'SOME_CUSTOM_ERROR', status: 'unavailable' });
  });

  test('handles config and credentials with optional or missing fields in computeConfigKey', async () => {
    const app = express();
    app.use(createCameraLiveRouter({
      loadCameraConfig: async () => ({ host: '192.168.1.10' }), // port, channel, pinnedFingerprint missing
      readCredential: async () => ({ password: 'p' }), // username missing
      createClient: () => ({ getSnapshot: async () => VALID_JPEG })
    }));

    const res = await request(app).get('/api/cameras/t1/live');
    expect(res.status).toBe(200);
    expect(res.body).toEqual(VALID_JPEG);
  });

  test('constructs client with configured snapshotQuality and defaults legacy records without snapshotQuality to 720p', async () => {
    let capturedConfig = null;
    const { app } = createApp({
      readConfig: async id => {
        if (id === 'explicit-1080') {
          return {
            host: '192.168.1.50',
            port: 443,
            channel: 0,
            username: 'admin',
            password: 'pwd',
            snapshotQuality: '1080p',
            configured: true
          };
        }
        if (id === 'legacy-no-quality') {
          return {
            host: '192.168.1.50',
            port: 443,
            channel: 0,
            username: 'admin',
            password: 'pwd',
            configured: true
          };
        }
        return null;
      },
      createClient: config => {
        capturedConfig = config;
        return {
          getSnapshot: async () => VALID_JPEG
        };
      }
    });

    // 1. Explicit 1080p
    const res1080 = await request(app).get('/api/cameras/explicit-1080/live');
    expect(res1080.status).toBe(200);
    expect(capturedConfig.snapshotQuality).toBe('1080p');

    // 2. Legacy record without snapshotQuality defaults to 720p
    const resLegacy = await request(app).get('/api/cameras/legacy-no-quality/live');
    expect(resLegacy.status).toBe(200);
    expect(capturedConfig.snapshotQuality).toBe('720p');
  });
});
