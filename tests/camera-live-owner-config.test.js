'use strict';

const express = require('express');
const request = require('supertest');
const { createCameraLiveRouter } = require('../routes/camera-live');
const { createCameraConfigBarrier } = require('../lib/services/camera-live');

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
  });

  app.use(router);
  return { app, logger, defaultCreateClient, defaultConfigs, defaultTlsConnect };
}

const fence = 'x-camera-revision';
const recover = 'x-camera-recover';
async function revision(app, id = 'gaia') {
  const res = await request(app).get(`/api/cameras/${id}/config`);
  expect(res.status).toBe(200);
  expect(res.headers[fence]).toBeTruthy();
  return res.headers[fence];
}

describe('Camera recovery barrier', () => {
  const path = '/api/cameras/gaia/config';
  const draft = { host: 'replacement.invalid', username: 'keeper', password: 'fixture' };

  test('a post-rename permission failure fences both stale methods until a new read', async () => {
    const fs = require('node:fs');
    const authDir = fs.mkdtempSync(require('node:path').join(require('node:os').tmpdir(), 'camera-rename-'));
    const storage = Object.create(fs);
    let fail = true;
    storage.chmodSync = (file, mode) => {
      if (fail && file.endsWith('/gaia.json')) {
        fail = false;
        throw Object.assign(new Error('Post-rename chmod failed'), { code: 'EACCES' });
      }
      fs.chmodSync(file, mode);
    };
    try {
      const app = express();
      app.use(express.json());
      app.use(createCameraLiveRouter({ authDir, fs: storage, logger: { error: jest.fn() } }));
      const old = await revision(app);
      const failed = await request(app).put(path).set(fence, old).send(draft);
      expect(failed.headers[fence]).toBeUndefined();
      expect((await request(app).put(path).set(fence, old).send({ ...draft, host: 'stale.invalid' })).status).toBe(409);
      expect((await request(app).delete(path).set(fence, old)).status).toBe(409);
      expect(failed.status).toBe(502);
      const fresh = await request(app).get(path);
      expect(fresh.body.host).toBe(draft.host);
      expect(fresh.headers[fence]).not.toBe(old);
      expect((await request(app).delete(path).set(fence, fresh.headers[fence])).status).toBe(200);
    } finally {
      fs.rmSync(authDir, { recursive: true, force: true });
    }
  });

  test.each(['put', 'delete'])('a second GET preserves the first draft until its %s commits', async method => {
    const { app } = createApp();
    const first = await revision(app);
    const second = await revision(app);
    expect(second).toBe(first);
    const committed = await request(app)[method](path).set(fence, first).send(draft);
    expect(committed.status).toBe(200);
    expect(committed.headers[fence]).not.toBe(first);
    expect((await request(app).put(path).set(fence, second).send(draft)).status).toBe(409);
    expect((await request(app).delete(path).set(fence, second)).status).toBe(409);
    const lateRecovery = await request(app).get(path).set(recover, first);
    expect(lateRecovery.headers[fence]).toBe(committed.headers[fence]);
  });

  test('a slow ordinary read neither blocks a save nor pairs old data with a new revision', async () => {
    const entered = Promise.withResolvers();
    const release = Promise.withResolvers();
    const readConfig = jest.fn().mockResolvedValue(null);
    const { app } = createApp({ readConfig });
    const first = await revision(app);
    readConfig.mockImplementationOnce(() => { entered.resolve(); return release.promise; });
    const slow = request(app).get(path).then(res => res.status);
    await entered.promise;
    try {
      expect((await request(app).put(path).set(fence, first).send(draft)).status).toBe(200);
    } finally {
      release.resolve(null);
    }
    expect(await slow).toBe(409);
  });

  test('a quality-only save after another editor removes the camera requires recovery, not a password', async () => {
    const { app, defaultConfigs } = createApp();
    const stale = await revision(app);
    const removed = await request(app).delete(path).set(fence, await revision(app));
    expect(removed.status).toBe(200);
    const save = token => request(app).put(path).set(fence, token).send({
      host: '192.168.1.50', username: 'admin', snapshotQuality: '1080p'
    });
    const conflict = await save(stale);
    expect(conflict.status).toBe(409);
    expect(conflict.body.code).toBe('CAMERA_CONFIG_CONFLICT');
    expect(conflict.headers[fence]).toBeUndefined();
    expect(defaultConfigs.gaia).toBeUndefined();
    const recovered = await revision(app);
    expect((await save(recovered)).status).toBe(400);
    expect((await request(app).put(path).set(fence, recovered).send(draft)).status).toBe(200);
  });

  test('restart and editor eviction fail closed without calling persistence', async () => {
    const barrier = createCameraConfigBarrier();
    const write = jest.fn();
    const { revision: old } = await barrier.read('first', () => null);
    await expect(createCameraConfigBarrier().mutate('first', old, write)).resolves.toBeNull();
    for (let i = 0; i < 256; i++) await barrier.read(`other-${i}`, () => null);
    await expect(barrier.mutate('first', old, write)).resolves.toBeNull();
    await expect(barrier.mutate('first', null, write)).resolves.toBeNull();
    expect(write).not.toHaveBeenCalled();
  });

  test('a PUT paused in credential lookup must recheck after a recovery read', async () => {
    const entered = Promise.withResolvers();
    const release = Promise.withResolvers();
    const writeConfig = jest.fn();
    const readConfig = jest.fn().mockResolvedValue(null);
    const { app } = createApp({ readConfig, writeConfig });
    const token = await revision(app);
    readConfig.mockImplementationOnce(() => {
      entered.resolve();
      return release.promise;
    });
    const writing = request(app).put(path).set(fence, token).send(draft).then(res => res.status);
    await entered.promise;
    try {
      expect((await request(app).get(path).set(recover, token)).status).toBe(200);
    } finally {
      release.resolve(null);
    }
    expect(await writing).toBe(409);
    expect(writeConfig).not.toHaveBeenCalled();
  });

  test.each(['put', 'delete'])('rejects a delayed %s after recovery, including replay and missing revisions', async method => {
    const { app, defaultConfigs } = createApp();
    const old = await revision(app);
    const recovery = await request(app).get(path).set(recover, old);
    const current = recovery.headers[fence];
    expect(current).toBeTruthy();
    expect(current).not.toBe(old);
    const original = { ...defaultConfigs.gaia };
    const send = token => request(app)[method](path).set(fence, token).send(draft);
    expect((await send(old)).status).toBe(409);
    expect((await send(await revision(app, 'another'))).status).toBe(409);
    expect((await request(app)[method](path).send(draft)).status).toBe(409);
    expect(defaultConfigs.gaia).toEqual(original);
    const saved = await send(current);
    expect(saved.status).toBe(200);
    expect(saved.headers[fence]).toBeTruthy();
    expect((await send(current)).status).toBe(409);
    expect((await send(saved.headers[fence])).status).toBe(200);
  });

  test.each(['put', 'delete'])('recovery cannot report success during an admitted %s', async method => {
    const entered = Promise.withResolvers();
    const release = Promise.withResolvers();
    let config = method === 'delete' ? { ...draft, configured: true } : null;
    const commit = async () => {
      entered.resolve();
      await release.promise;
      config = method === 'put' ? { ...draft, configured: true } : null;
    };
    const { app } = createApp({ readConfig: () => config, writeConfig: commit, deleteConfig: commit });
    const token = await revision(app);
    const writing = request(app)[method](path).set(fence, token).send(draft).then(res => res.status);
    await entered.promise;
    try {
      expect((await request(app).get(path)).status).toBe(409);
      expect((await request(app).get(path).set(recover, token)).status).toBe(409);
      expect((await request(app).put(path).set(fence, token).send(draft)).status).toBe(409);
      expect((await request(app).delete(path).set(fence, token)).status).toBe(409);
      await revision(app, 'another');
    } finally {
      release.resolve();
    }
    expect(await writing).toBe(200);
    const recovered = await request(app).get(path);
    expect(recovered.status).toBe(200);
    expect(recovered.body.configured).toBe(method === 'put');
  });
});

describe('GET /api/cameras/:terrariumId/config (OWNER)', () => {
  test('returns configured: false and empty defaults when camera is not configured', async () => {
    const { app } = createApp();
    const res = await request(app).get('/api/cameras/unconfigured/config');

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      configured: false,
      host: '',
      port: 443,
      channel: 0,
      pinnedFingerprint: '',
      snapshotQuality: '720p',
      username: '',
      hasPassword: false
    });
  });

  test('returns non-secret configuration view and never exposes the password', async () => {
    const { app } = createApp();
    const res = await request(app).get('/api/cameras/gaia/config');

    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.body).toEqual({
      configured: true,
      host: '192.168.1.50',
      port: 443,
      channel: 0,
      pinnedFingerprint: VALID_HEX64,
      snapshotQuality: '720p',
      username: 'admin',
      hasPassword: true
    });
    expect(res.body).not.toHaveProperty('password');
    expect(JSON.stringify(res.body)).not.toContain('secure-camera-password-xyz');
  });

  test('maps storage/read errors to 503 CAMERA_CONFIG_UNAVAILABLE when code is absent', async () => {
    const { app } = createApp({
      readConfig: jest.fn(async () => {
        throw new Error('EIO read failed');
      })
    });
    const res = await request(app).get('/api/cameras/gaia/config');

    expect(res.status).toBe(503);
    expect(res.body).toEqual({ code: 'CAMERA_CONFIG_UNAVAILABLE', status: 'unavailable' });
  });

  test('maps storage/read errors with explicit code or unmapped code to status', async () => {
    const { app } = createApp({
      readConfig: jest.fn(async () => {
        const err = new Error('Insecure file mode');
        err.code = 'CAMERA_CREDENTIAL_STORAGE_INSECURE';
        throw err;
      })
    });
    const res = await request(app).get('/api/cameras/gaia/config');
    expect(res.status).toBe(502);
    expect(res.body).toEqual({ code: 'CAMERA_CREDENTIAL_STORAGE_INSECURE', status: 'unavailable' });

    // With unmapped error code falling back to 503
    const appUnmapped = express();
    appUnmapped.use(createCameraLiveRouter({
      readConfig: async () => {
        const err = new Error('Unmapped storage err');
        err.code = 'SOME_UNMAPPED_ERROR';
        throw err;
      },
      logger: { error: jest.fn() }
    }));
    const resUnmapped = await request(appUnmapped).get('/api/cameras/gaia/config');
    expect(resUnmapped.status).toBe(503);
    expect(resUnmapped.body).toEqual({ code: 'SOME_UNMAPPED_ERROR', status: 'unavailable' });
  });
});

describe('PUT /api/cameras/:terrariumId/config (OWNER)', () => {
  test('writes full configuration and returns non-secret view with hasPassword: true', async () => {
    const { app } = createApp();
    const res = await request(app)
      .put('/api/cameras/woodland/config')
      .set(fence, await revision(app, 'woodland'))
      .send({
        host: '192.168.1.60',
        port: 8443,
        channel: 1,
        username: 'operator',
        password: 'new-camera-password-123',
        pinnedFingerprint: '11:22:33:44:55:66:77:88:99:aa:bb:cc:dd:ee:ff:00:11:22:33:44:55:66:77:88:99:aa:bb:cc:dd:ee:ff:00'
      });

    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.body).toEqual({
      configured: true,
      host: '192.168.1.60',
      port: 8443,
      channel: 1,
      username: 'operator',
      pinnedFingerprint: VALID_HEX64,
      snapshotQuality: '720p',
      hasPassword: true
    });
    expect(res.body).not.toHaveProperty('password');
  });

  test('preserves existing stored password and pin when omitted in credential-only PUT', async () => {
    const { app, defaultConfigs } = createApp();
    const res = await request(app)
      .put('/api/cameras/gaia/config')
      .set(fence, await revision(app))
      .send({
        host: '192.168.1.50',
        port: 443,
        channel: 0,
        username: 'admin-renamed'
      });

    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.body.hasPassword).toBe(true);
    expect(res.body.username).toBe('admin-renamed');
    expect(res.body.pinnedFingerprint).toBe(VALID_HEX64);
    expect(defaultConfigs.gaia.password).toBe('secure-camera-password-xyz');
    expect(defaultConfigs.gaia.pinnedFingerprint).toBe(VALID_HEX64);
  });

  test('explicit empty string pinnedFingerprint with unchanged host and port clears stored pin', async () => {
    const { app, defaultConfigs } = createApp();
    const res = await request(app)
      .put('/api/cameras/gaia/config')
      .set(fence, await revision(app))
      .send({
        host: '192.168.1.50',
        port: 443,
        channel: 0,
        username: 'admin',
        pinnedFingerprint: ''
      });

    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.body.pinnedFingerprint).toBe('');
    expect(defaultConfigs.gaia.pinnedFingerprint).toBe('');
  });

  test('forces pinnedFingerprint to empty string when host or port differs from stored config', async () => {
    const { app, defaultConfigs } = createApp();

    // 1. Host differs: 192.168.1.50 -> 192.168.1.99
    const resHostChanged = await request(app)
      .put('/api/cameras/gaia/config')
      .set(fence, await revision(app))
      .send({
        host: '192.168.1.99',
        port: 443,
        channel: 0,
        username: 'admin',
        password: 'pwd',
        pinnedFingerprint: VALID_HEX64
      });
    expect(resHostChanged.status).toBe(200);
    expect(resHostChanged.headers['cache-control']).toBe('no-store');
    expect(resHostChanged.body.pinnedFingerprint).toBe('');
    expect(defaultConfigs.gaia.pinnedFingerprint).toBe('');

    // 2. Port differs: 443 -> 8443
    const resPortChanged = await request(app)
      .put('/api/cameras/gaia/config')
      .set(fence, resHostChanged.headers[fence])
      .send({
        host: '192.168.1.50',
        port: 8443,
        channel: 0,
        username: 'admin',
        password: 'pwd',
        pinnedFingerprint: VALID_HEX64
      });
    expect(resPortChanged.status).toBe(200);
    expect(resPortChanged.headers['cache-control']).toBe('no-store');
    expect(resPortChanged.body.pinnedFingerprint).toBe('');
    expect(defaultConfigs.gaia.pinnedFingerprint).toBe('');
  });

  test('rejects with 400 when password is omitted on new configuration (no stored password)', async () => {
    const { app } = createApp();
    const res = await request(app)
      .put('/api/cameras/new-enclosure/config')
      .set(fence, await revision(app, 'new-enclosure'))
      .send({
        host: '192.168.1.60',
        username: 'admin'
      });

    expect(res.status).toBe(400);
    expect(res.body).toEqual({
      error: expect.any(String),
      code: 'CAMERA_CONFIG_INVALID'
    });
  });

  test('handles omitted body, omitted username, and null defaults in PUT', async () => {
    const app = express();
    // Intentionally no express.json() so req.body is undefined
    app.use(createCameraLiveRouter({
      readConfig: async () => null,
      logger: { error: jest.fn() }
    }));

    // Missing body completely (req.body is undefined)
    const resNoBody = await request(app).put('/api/cameras/t1/config');
    expect(resNoBody.status).toBe(400);
    expect(resNoBody.body.code).toBe('CAMERA_CONFIG_INVALID');

    // Missing username in body (with parsed JSON)
    const { app: jsonApp } = createApp();
    const resNoUser = await request(jsonApp).put('/api/cameras/t1/config').send({
      host: '192.168.1.50',
      password: 'pwd'
    });
    expect(resNoUser.status).toBe(400);
    expect(resNoUser.body.code).toBe('CAMERA_CONFIG_INVALID');
  });

  test('defaults port and channel when set to null in PUT', async () => {
    const { app } = createApp();
    const res = await request(app).put('/api/cameras/gaia/config').set(fence, await revision(app)).send({
      host: '192.168.1.50',
      port: null,
      channel: null,
      username: 'admin',
      password: 'pwd'
    });
    expect(res.status).toBe(200);
    expect(res.body.port).toBe(443);
    expect(res.body.channel).toBe(0);
  });

  test('handles readConfig error or missing password in existing record when password omitted in PUT', async () => {
    const { app } = createApp({
      readConfig: jest.fn().mockResolvedValueOnce(null).mockRejectedValueOnce(new Error('read failed'))
    });
    const res = await request(app).put('/api/cameras/gaia/config').set(fence, await revision(app)).send({
      host: '192.168.1.50',
      username: 'admin'
    });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('CAMERA_CONFIG_INVALID');

    const appEmptyPass = express();
    appEmptyPass.use(express.json());
    appEmptyPass.use(createCameraLiveRouter({
      readConfig: async () => ({ host: '192.168.1.50', password: '' }),
      logger: { error: jest.fn() }
    }));
    const resEmptyPass = await request(appEmptyPass).put('/api/cameras/gaia/config').set(fence, await revision(appEmptyPass)).send({
      host: '192.168.1.50',
      username: 'admin'
    });
    expect(resEmptyPass.status).toBe(400);
    expect(resEmptyPass.body.code).toBe('CAMERA_CONFIG_INVALID');
  });

  test('rejects invalid inputs with 400 CAMERA_CONFIG_INVALID', async () => {
    const { app } = createApp();
    const token = await revision(app, 't1');
    const put = body => request(app).put('/api/cameras/t1/config').set(fence, token).send(body);

    const res1 = await request(app).put('/api/cameras/t1/config').send({ host: '', username: 'u', password: 'p' });
    expect(res1.status).toBe(400);
    expect(res1.body.code).toBe('CAMERA_CONFIG_INVALID');

    const res2 = await request(app).put('/api/cameras/t1/config').send({ host: '192.168.1.1', port: 70000, username: 'u', password: 'p' });
    expect(res2.status).toBe(400);
    expect(res2.body.code).toBe('CAMERA_CONFIG_INVALID');

    const res3 = await request(app).put('/api/cameras/t1/config').send({ host: '192.168.1.1', channel: -1, username: 'u', password: 'p' });
    expect(res3.status).toBe(400);
    expect(res3.body.code).toBe('CAMERA_CONFIG_INVALID');

    const res4 = await request(app).put('/api/cameras/t1/config').send({ host: '192.168.1.1', username: '', password: 'p' });
    expect(res4.status).toBe(400);
    expect(res4.body.code).toBe('CAMERA_CONFIG_INVALID');

    const res5 = await put({ host: '192.168.1.1', username: 'u', password: 'p\0bad' });
    expect(res5.status).toBe(400);
    expect(res5.body.code).toBe('CAMERA_CONFIG_INVALID');

    const res6 = await put({ host: '192.168.1.1', username: 'u', password: 'p', pinnedFingerprint: 'invalid-hex' });
    expect(res6.status).toBe(400);
    expect(res6.body.code).toBe('CAMERA_CONFIG_INVALID');

    const res7 = await put({ host: '192.168.1.1', username: 'u', password: 'p', pinnedFingerprint: 12345 });
    expect(res7.status).toBe(400);
    expect(res7.body.code).toBe('CAMERA_CONFIG_INVALID');

    const res8 = await put({ host: '192.168.1.1', username: 'u', password: 'p', snapshotQuality: '480p' });
    expect(res8.status).toBe(400);
    expect(res8.body.code).toBe('CAMERA_CONFIG_INVALID');

    const res9 = await put({ host: '192.168.1.1', username: 'u', password: 'p', snapshotQuality: 1080 });
    expect(res9.status).toBe(400);
    expect(res9.body.code).toBe('CAMERA_CONFIG_INVALID');
  });

  test('writes explicit snapshotQuality and preserves existing snapshotQuality when omitted in update', async () => {
    const { app, defaultConfigs } = createApp();

    // Write with explicit 1080p
    const res1080 = await request(app)
      .put('/api/cameras/gaia/config')
      .set(fence, await revision(app))
      .send({
        host: '192.168.1.50',
        port: 443,
        channel: 0,
        username: 'admin',
        password: 'secure-camera-password-xyz',
        snapshotQuality: '1080p'
      });
    expect(res1080.status).toBe(200);
    expect(res1080.body.snapshotQuality).toBe('1080p');
    expect(defaultConfigs.gaia.snapshotQuality).toBe('1080p');

    // GET returns configured 1080p
    const getRes = await request(app).get('/api/cameras/gaia/config');
    expect(getRes.status).toBe(200);
    expect(getRes.body.snapshotQuality).toBe('1080p');

    // PUT omitting snapshotQuality preserves existing 1080p
    const resPreserved = await request(app)
      .put('/api/cameras/gaia/config')
      .set(fence, getRes.headers[fence])
      .send({
        host: '192.168.1.50',
        port: 443,
        channel: 0,
        username: 'admin'
      });
    expect(resPreserved.status).toBe(200);
    expect(resPreserved.body.snapshotQuality).toBe('1080p');
    expect(defaultConfigs.gaia.snapshotQuality).toBe('1080p');

    // Write with 4k
    const res4k = await request(app)
      .put('/api/cameras/gaia/config')
      .set(fence, resPreserved.headers[fence])
      .send({
        host: '192.168.1.50',
        port: 443,
        channel: 0,
        username: 'admin',
        snapshotQuality: '4k'
      });
    expect(res4k.status).toBe(200);
    expect(res4k.body.snapshotQuality).toBe('4k');
    expect(defaultConfigs.gaia.snapshotQuality).toBe('4k');
  });

  test('reports an uncertain storage outcome for a write failure without a code', async () => {
    const { app } = createApp({
      writeConfig: jest.fn(async () => {
        throw new Error('Generic write error');
      })
    });
    const res = await request(app).put('/api/cameras/gaia/config').set(fence, await revision(app)).send({
      host: '192.168.1.50',
      username: 'u',
      password: 'p'
    });
    expect(res.status).toBe(502);
    expect(res.body).toEqual({ code: 'CAMERA_CONFIG_UNAVAILABLE', status: 'unavailable' });
  });

  test('maps storage failure to 502 CAMERA_CREDENTIAL_STORAGE_INSECURE', async () => {
    const { app } = createApp({
      writeConfig: jest.fn(async () => {
        const err = new Error('Insecure permissions');
        err.code = 'CAMERA_CREDENTIAL_STORAGE_INSECURE';
        throw err;
      })
    });

    const res = await request(app).put('/api/cameras/gaia/config').set(fence, await revision(app)).send({
      host: '192.168.1.50',
      username: 'u',
      password: 'p'
    });
    expect(res.status).toBe(502);
    expect(res.body).toEqual({ code: 'CAMERA_CREDENTIAL_STORAGE_INSECURE', status: 'unavailable' });
  });
});

describe('DELETE /api/cameras/:terrariumId/config (OWNER)', () => {
  test('clears record and is idempotent', async () => {
    const { app } = createApp();

    const res1 = await request(app).delete('/api/cameras/gaia/config').set(fence, await revision(app));
    expect(res1.status).toBe(200);
    expect(res1.headers['cache-control']).toBe('no-store');
    expect(res1.body).toEqual({ ok: true, deleted: true });

    const res2 = await request(app).delete('/api/cameras/gaia/config').set(fence, res1.headers[fence]);
    expect(res2.status).toBe(200);
    expect(res2.body).toEqual({ ok: true, deleted: false });
  });

  test('maps storage failure with code to 502', async () => {
    const { app } = createApp({
      deleteConfig: jest.fn(async () => {
        const err = new Error('Delete failed');
        err.code = 'CAMERA_CONFIG_UNAVAILABLE';
        throw err;
      })
    });

    const res = await request(app).delete('/api/cameras/gaia/config').set(fence, await revision(app));
    expect(res.status).toBe(502);
    expect(res.body).toEqual({ code: 'CAMERA_CONFIG_UNAVAILABLE', status: 'unavailable' });
  });

  test('maps storage failure without code to 502 CAMERA_CONFIG_UNAVAILABLE', async () => {
    const { app } = createApp({
      deleteConfig: jest.fn(async () => {
        throw new Error('Delete failed uncoded');
      })
    });

    const old = await revision(app);
    const res = await request(app).delete('/api/cameras/gaia/config').set(fence, old);
    expect(res.status).toBe(502);
    expect(res.body).toEqual({ code: 'CAMERA_CONFIG_UNAVAILABLE', status: 'unavailable' });
    expect((await request(app).delete('/api/cameras/gaia/config').set(fence, old)).status).toBe(409);
    expect(await revision(app)).not.toBe(old);
  });
});

describe('Fallback wiring and router defaults', () => {
  test('router with empty deps returns defaults and handles unconfigured operations cleanly', async () => {
    const app = express();
    app.use(express.json());
    app.use(createCameraLiveRouter());

    const getRes = await request(app).get('/api/cameras/t1/config');
    expect(getRes.status).toBe(200);
    expect(getRes.body.configured).toBe(false);

    const delRes = await request(app).delete('/api/cameras/t1/config').set(fence, getRes.headers[fence]);
    expect(delRes.status).toBe(200);
    expect(delRes.body).toEqual({ ok: true, deleted: false });

    const putRes = await request(app).put('/api/cameras/t1/config').set(fence, delRes.headers[fence]).send({
      host: '192.168.1.50',
      username: 'u',
      password: 'p'
    });
    expect(putRes.status).toBe(200);
  });

  test('router with authDir uses store methods for live config', async () => {
    const os = require('os');
    const path = require('path');
    const fs = require('fs');
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'router-authdir-test-'));
    const authDir = path.join(root, 'auth');
    fs.mkdirSync(authDir, { recursive: true, mode: 0o700 });

    try {
      const app = express();
      app.use(express.json());
      app.use(createCameraLiveRouter({ authDir }));

      const putRes = await request(app).put('/api/cameras/t1/config').set(fence, await revision(app, 't1')).send({
        host: '192.168.1.50',
        username: 'admin',
        password: 'pass',
        pinnedFingerprint: VALID_HEX64
      });
      expect(putRes.status).toBe(200);
      expect(putRes.body.configured).toBe(true);

      const getRes = await request(app).get('/api/cameras/t1/config');
      expect(getRes.status).toBe(200);
      expect(getRes.body.configured).toBe(true);
      expect(getRes.body.host).toBe('192.168.1.50');

      const delRes = await request(app).delete('/api/cameras/t1/config').set(fence, getRes.headers[fence]);
      expect(delRes.status).toBe(200);
      expect(delRes.body.deleted).toBe(true);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('Keeper terrarium PATCH protection (field whitelist)', () => {
  test('confirm Keeper PATCH /api/terrariums/:id cannot set or mutate live-camera fields', () => {
    const { createTerrariumsService } = require('../lib/services/terrariums');
    let existingRegistry = {
      default_terrarium: 't1',
      terrariums: [
        { id: 't1', name: 'Original', theme: 'tropical', has_camera: false, has_sensors: false }
      ]
    };
    let writtenRegistry = null;
    const service = createTerrariumsService({
      loadRegistry: () => existingRegistry,
      getRegistryTerrariums: r => r?.terrariums || [],
      mutateRegistryDurablySync: mutator => {
        const outcome = mutator(existingRegistry);
        writtenRegistry = outcome.registry || outcome;
        existingRegistry = writtenRegistry;
        outcome.publish?.(writtenRegistry, () => {});
        return writtenRegistry;
      },
      cameraConfigurationValidation: () => null,
      terrariumThemes: new Set(['tropical']),
      terrariumThemeError: 'Invalid theme',
      singleEmojiPattern: /^\p{Emoji}$/u,
      logger: { error: jest.fn() }
    });

    const updateResult = service.updateTerrarium('t1', {
      name: 'Updated Name',
      live_camera: { host: 'attacker.com', port: 443 },
      host: 'attacker.com',
      password: 'hacked-password',
      pinnedFingerprint: 'hacked-fingerprint'
    });

    expect(updateResult.body).toBeDefined();
    const updated = writtenRegistry.terrariums.find(t => t.id === 't1');
    expect(updated.name).toBe('Updated Name');
    expect(updated).not.toHaveProperty('live_camera');
    expect(updated).not.toHaveProperty('host');
    expect(updated).not.toHaveProperty('password');
    expect(updated).not.toHaveProperty('pinnedFingerprint');
  });
});
