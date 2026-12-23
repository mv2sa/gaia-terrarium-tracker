'use strict';

const express = require('express');
const { createCameraConfigBarrier } = require('../lib/services/camera-live');

const {
  createReolinkClient,
  defaultTlsConnect,
  extractCertFingerprint,
  normalizeFingerprint,
  assertCameraHostAllowed
} = require('../lib/reolink-client');
const {
  readCameraLiveConfig,
  writeCameraLiveConfig,
  deleteCameraLiveConfig
} = require('../lib/camera-credentials');

const REVISION = 'X-Camera-Revision';
function conflict(res) {
  return res.status(409).json({ code: 'CAMERA_CONFIG_CONFLICT', status: 'reload' });
}

const STATUS_CODE_MAP = {
  CAMERA_TIMEOUT: 504,
  CAMERA_AUTH_REJECTED: 502,
  CAMERA_LOCKED: 502,
  CAMERA_CERTIFICATE_CHANGED: 502,
  CAMERA_UNREACHABLE: 502,
  CAMERA_RESPONSE_INVALID: 502,
  CAMERA_HOST_INVALID: 502,
  CAMERA_CREDENTIAL_STORAGE_INSECURE: 502,
  CAMERA_PIN_NOT_CONFIGURED: 424,
  CAMERA_CONFIG_UNAVAILABLE: 503
};

function computeConfigKey(config) {
  return JSON.stringify([
    config.host,
    config.port,
    config.channel,
    config.pinnedFingerprint,
    config.username,
    config.password,
    config.snapshotQuality || '720p'
  ]);
}

function createCameraLiveRouter(deps = {}) {
  const router = (deps.createRouter || express.Router)();
  const barrier = createCameraConfigBarrier();

  const readConfig = deps.readConfig || (async (terrariumId) => {
    if (deps.loadCameraConfig) {
      let cfg;
      try {
        cfg = await deps.loadCameraConfig(terrariumId);
      } catch (err) {
        if (!err.code) err.code = 'CAMERA_CONFIG_UNAVAILABLE';
        throw err;
      }
      if (!cfg || !cfg.host) return null;
      let cred = null;
      if (deps.readCredential) {
        try {
          cred = await deps.readCredential(terrariumId);
        } catch (err) {
          if (!err.code) err.code = 'CAMERA_CREDENTIAL_STORAGE_INSECURE';
          throw err;
        }
      }
      return {
        host: cfg.host,
        port: cfg.port || 443,
        channel: cfg.channel !== undefined ? cfg.channel : 0,
        pinnedFingerprint: cfg.pinnedFingerprint || '',
        snapshotQuality: cfg.snapshotQuality || '720p',
        username: cred?.username || '',
        password: cred?.password || '',
        configured: Boolean(cfg.host && cred?.username && cred?.password)
      };
    }
    if (!deps.authDir) return null;
    return readCameraLiveConfig({ authDir: deps.authDir, terrariumId, fs: deps.fs });
  });

  const writeConfig = deps.writeConfig || (async (opts) => {
    if (!deps.authDir) return null;
    return writeCameraLiveConfig({ authDir: deps.authDir, ...opts, fs: deps.fs });
  });

  const deleteConfig = deps.deleteConfig || (async (terrariumId) => {
    if (!deps.authDir) return { terrariumId, deleted: false };
    return deleteCameraLiveConfig({ authDir: deps.authDir, terrariumId, fs: deps.fs });
  });

  const createClient = deps.createClient || createReolinkClient;
  const tlsConnect = deps.tlsConnect || defaultTlsConnect;
  const assertHostAllowed = deps.assertCameraHostAllowed || assertCameraHostAllowed;
  const logger = deps.logger || console;

  const clients = deps.cameraRetirement ? new WeakMap() : new Map();

  function unavailable(res) {
    return res.status(404).json({ code: 'CAMERA_NOT_CONFIGURED' });
  }

  // Camera routes identify their own target. A default tPaths or another enclosure's query
  // does not establish that this path ID still exists. Keep live camera independent of FTP.
  router.use('/api/cameras/:terrariumId', (req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    if (req.tPaths?.demo === true) return unavailable(res);
    if (deps.cameraRetirement) {
      try {
        req.cameraRegistration = deps.cameraRetirement.registration(req.params.terrariumId);
      } catch {
        return res.status(503).json({ code: 'CAMERA_CONFIG_UNAVAILABLE', status: 'unavailable' });
      }
      if (!req.cameraRegistration) return unavailable(res);
    }
    return next();
  });

  async function mutate(req, operation) {
    const scope = req.cameraRegistration;
    if (scope?.retired) return null;
    return barrier.mutate(scope?.key ?? req.params.terrariumId, req.get(REVISION), async () => {
      if (scope) scope.writing = true;
      try { return await operation(); }
      finally { if (scope) scope.writing = false; }
    });
  }

  function sendMutation(res, terrariumId, committed, body) {
    if (!committed) return conflict(res);
    clients.delete(terrariumId);
    res.setHeader(REVISION, committed.revision);
    return res.status(200).json(body);
  }

  function resolveClient(terrariumId, config) {
    const configKey = computeConfigKey(config);
    const existing = clients.get(terrariumId);

    if (existing && existing.configKey === configKey) {
      return existing.client;
    }

    const client = createClient({
      signal: terrariumId?.controller?.signal,
      host: config.host,
      port: config.port,
      channel: config.channel,
      pinnedFingerprint: config.pinnedFingerprint,
      snapshotQuality: config.snapshotQuality || '720p',
      timeoutMs: config.timeoutMs,
      maxBytes: config.maxBytes,
      username: config.username,
      password: config.password
    });

    clients.set(terrariumId, { client, configKey });
    return client;
  }

  // ── KEEPER: Live camera frame ────────────────────────────────────────────────────────
  router.get('/api/cameras/:terrariumId/live', async (req, res) => {
    const { terrariumId } = req.params;

    let config;
    try {
      config = await readConfig(terrariumId);
      if (req.cameraRegistration?.retired) return unavailable(res);
    } catch (err) {
      const code = err?.code || 'CAMERA_CONFIG_UNAVAILABLE';
      logger.error(`[camera-live] Config load failed for enclosure: ${code}`);
      const status = STATUS_CODE_MAP[code] || 502;
      return res.status(status).json({ code, status: 'unavailable' });
    }

    if (!config || !config.host) {
      return res.status(404).json({ code: 'CAMERA_NOT_CONFIGURED' });
    }

    if (!config.password) {
      return res.status(424).json({ code: 'CAMERA_CREDENTIAL_MISSING' });
    }

    let client;
    try {
      client = resolveClient(req.cameraRegistration ?? terrariumId, config);
    } catch (err) {
      const code = err.code || 'CAMERA_UNAVAILABLE';
      logger.error(`[camera-live] Client instantiation failed: ${code}`);
      const status = STATUS_CODE_MAP[code] || 502;
      return res.status(status).json({ code, status: 'unavailable' });
    }

    try {
      const image = await client.getSnapshot();
      if (req.cameraRegistration?.retired) return unavailable(res);
      if (!Buffer.isBuffer(image) || image.length < 3 || image[0] !== 0xFF || image[1] !== 0xD8 || image[2] !== 0xFF) {
        logger.error('[camera-live] Snapshot validation failed: invalid JPEG format');
        return res.status(502).json({ code: 'CAMERA_RESPONSE_INVALID', status: 'unavailable' });
      }
      res.status(200);
      res.setHeader('Content-Type', 'image/jpeg');
      res.setHeader('Cache-Control', 'no-store');
      return res.send(image);
    } catch (err) {
      if (req.cameraRegistration?.retired) return unavailable(res);
      const code = err.code || 'CAMERA_UNAVAILABLE';
      logger.error(`[camera-live] Snapshot fetch failed for enclosure: ${code}`);
      const status = STATUS_CODE_MAP[code] || 502;
      return res.status(status).json({ code, status: 'unavailable' });
    }
  });

  // ── OWNER: Read camera live configuration ───────────────────────────────────────────
  router.get('/api/cameras/:terrariumId/config', async (req, res) => {
    const { terrariumId } = req.params;
    res.setHeader('Cache-Control', 'no-store');
    let config = null;
    try {
      const snapshot = await barrier.read(req.cameraRegistration?.key ?? terrariumId, () => readConfig(terrariumId), req.get('X-Camera-Recover'));
      if (req.cameraRegistration?.retired) return unavailable(res);
      if (!snapshot) return conflict(res);
      res.setHeader(REVISION, snapshot.revision);
      config = snapshot.value;
    } catch (err) {
      const code = err?.code || 'CAMERA_CONFIG_UNAVAILABLE';
      logger.error(`[camera-live] Config read failed for enclosure: ${code}`);
      const status = STATUS_CODE_MAP[code] || 503;
      return res.status(status).json({ code, status: 'unavailable' });
    }

    if (!config || !config.host) {
      return res.status(200).json({
        configured: false,
        host: '',
        port: 443,
        channel: 0,
        pinnedFingerprint: '',
        snapshotQuality: '720p',
        username: '',
        hasPassword: false
      });
    }

    return res.status(200).json({
      configured: Boolean(config.configured && config.host && config.username && config.password),
      host: config.host,
      port: config.port,
      channel: config.channel,
      pinnedFingerprint: config.pinnedFingerprint,
      snapshotQuality: config.snapshotQuality || '720p',
      username: config.username,
      hasPassword: Boolean(config.password)
    });
  });

  // ── OWNER: Write camera live configuration ──────────────────────────────────────────
  router.put('/api/cameras/:terrariumId/config', async (req, res) => {
    const { terrariumId } = req.params;
    res.setHeader('Cache-Control', 'no-store');
    const body = req.body || {};

    const host = typeof body.host === 'string' ? body.host.trim() : '';
    if (!host || host.length > 256 || /[\x00-\x1F\x7F]/.test(host)) {
      return res.status(400).json({ error: 'Valid camera host is required', code: 'CAMERA_CONFIG_INVALID' });
    }

    const port = body.port == null ? 443 : Number(body.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      return res.status(400).json({ error: 'Port must be between 1 and 65535', code: 'CAMERA_CONFIG_INVALID' });
    }

    const channel = body.channel == null ? 0 : Number(body.channel);
    if (!Number.isInteger(channel) || channel < 0) {
      return res.status(400).json({ error: 'Channel must be an integer >= 0', code: 'CAMERA_CONFIG_INVALID' });
    }

    const username = typeof body.username === 'string' ? body.username.trim() : '';
    if (!username || username.length > 256 || /[\x00-\x1F\x7F]/.test(username)) {
      return res.status(400).json({ error: 'Valid username is required', code: 'CAMERA_CONFIG_INVALID' });
    }

    let existing = null;
    try {
      existing = await readConfig(terrariumId);
    } catch (_) {}

    // A removed camera is a conflict for an older editor, not a missing password.
    const revision = req.get(REVISION);
    if (req.cameraRegistration?.retired || !barrier.isCurrent(req.cameraRegistration?.key ?? terrariumId, revision)) return conflict(res);

    let password = typeof body.password === 'string' ? body.password : '';
    if (!password) {
      if (existing && existing.password) {
        password = existing.password;
      } else {
        return res.status(400).json({ error: 'Password is required for new camera configuration', code: 'CAMERA_CONFIG_INVALID' });
      }
    } else {
      if (password.length > 256 || /[\x00-\x1F\x7F]/.test(password)) {
        return res.status(400).json({ error: 'Valid password is required', code: 'CAMERA_CONFIG_INVALID' });
      }
    }

    const ALLOWED_SNAPSHOT_QUALITIES = new Set(['720p', '1080p', '4k']);
    let snapshotQuality = '720p';
    if (body.snapshotQuality !== undefined && body.snapshotQuality !== null) {
      if (typeof body.snapshotQuality !== 'string' || !ALLOWED_SNAPSHOT_QUALITIES.has(body.snapshotQuality.trim())) {
        return res.status(400).json({ error: 'snapshotQuality must be one of: 720p, 1080p, 4k', code: 'CAMERA_CONFIG_INVALID' });
      }
      snapshotQuality = body.snapshotQuality.trim();
    } else if (existing?.snapshotQuality) {
      snapshotQuality = existing.snapshotQuality;
    }

    let pinnedFingerprint = '';
    const hasPinField = Object.prototype.hasOwnProperty.call(body, 'pinnedFingerprint');
    if (hasPinField && body.pinnedFingerprint !== null && body.pinnedFingerprint !== '') {
      if (typeof body.pinnedFingerprint !== 'string') {
        return res.status(400).json({ error: 'Pinned fingerprint must be a string', code: 'CAMERA_CONFIG_INVALID' });
      }
      pinnedFingerprint = normalizeFingerprint(body.pinnedFingerprint);
      if (pinnedFingerprint.length !== 64 || !/^[0-9a-f]{64}$/.test(pinnedFingerprint)) {
        return res.status(400).json({ error: 'Pinned fingerprint must be a valid 64-character hex SHA-256 string', code: 'CAMERA_CONFIG_INVALID' });
      }
    } else if (!hasPinField && existing?.pinnedFingerprint && existing.host === host && existing.port === port) {
      pinnedFingerprint = existing.pinnedFingerprint;
    }

    // Host-scoped pin: if host or port differs from stored config, force pin dropped so Owner must re-approve via Test
    if (existing && existing.host && (existing.host !== host || existing.port !== port)) {
      pinnedFingerprint = '';
    }

    try {
      const saved = await mutate(req, () => {
        deps.cameraRetirement?.prepareSave(terrariumId);
        return writeConfig({ authDir: deps.authDir, terrariumId, host, port, channel,
          username, password, pinnedFingerprint, snapshotQuality });
      });
      return sendMutation(res, req.cameraRegistration ?? terrariumId, saved, {
        configured: true,
        host,
        port,
        channel,
        pinnedFingerprint,
        snapshotQuality,
        username,
        hasPassword: true
      });
    } catch (err) {
      clients.delete(req.cameraRegistration ?? terrariumId);
      const code = err.code === 'CAMERA_CREDENTIAL_STORAGE_INSECURE' ? err.code : 'CAMERA_CONFIG_UNAVAILABLE';
      logger.error(`[camera-live] Config write failed for enclosure: ${code}`);
      return res.status(502).json({ code, status: 'unavailable' });
    }
  });

  // ── OWNER: Delete camera live configuration ─────────────────────────────────────────
  router.delete('/api/cameras/:terrariumId/config', async (req, res) => {
    const { terrariumId } = req.params;
    res.setHeader('Cache-Control', 'no-store');
    try {
      const removed = await mutate(req, () => deleteConfig(terrariumId));
      return sendMutation(res, req.cameraRegistration ?? terrariumId, removed, { ok: true, deleted: Boolean(removed?.value?.deleted) });
    } catch (err) {
      clients.delete(req.cameraRegistration ?? terrariumId);
      const code = err.code || 'CAMERA_CONFIG_UNAVAILABLE';
      logger.error(`[camera-live] Config delete failed for enclosure: ${code}`);
      return res.status(502).json({ code, status: 'unavailable' });
    }
  });

  // ── OWNER: Test camera connection (TOFU fingerprint discovery or verification) ──────
  router.post('/api/cameras/:terrariumId/test', async (req, res) => {
    const { terrariumId } = req.params;
    res.setHeader('Cache-Control', 'no-store');
    const body = req.body || {};

    let stored = null;
    try {
      stored = await readConfig(terrariumId);
    } catch (_) {}
    if (req.cameraRegistration?.retired) return unavailable(res);

    const host = typeof body.host === 'string' ? body.host.trim() : (stored?.host || '');
    if (!host || host.length > 256 || /[\x00-\x1F\x7F]/.test(host)) {
      return res.status(400).json({ error: 'Valid host is required to test camera', code: 'CAMERA_CONFIG_INVALID' });
    }

    const port = body.port == null ? (stored?.port ?? 443) : Number(body.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      return res.status(400).json({ error: 'Port must be between 1 and 65535', code: 'CAMERA_CONFIG_INVALID' });
    }

    const channel = body.channel == null ? (stored?.channel ?? 0) : Number(body.channel);
    if (!Number.isInteger(channel) || channel < 0) {
      return res.status(400).json({ error: 'Channel must be an integer >= 0', code: 'CAMERA_CONFIG_INVALID' });
    }

    let candidatePin = '';
    if (body.pinnedFingerprint !== undefined && body.pinnedFingerprint !== null && body.pinnedFingerprint !== '') {
      candidatePin = normalizeFingerprint(body.pinnedFingerprint);
      if (candidatePin.length !== 64 || !/^[0-9a-f]{64}$/.test(candidatePin)) {
        return res.status(400).json({ error: 'Pinned fingerprint must be a valid 64-character hex SHA-256 string', code: 'CAMERA_CONFIG_INVALID' });
      }
    } else if (stored?.pinnedFingerprint) {
      candidatePin = normalizeFingerprint(stored.pinnedFingerprint);
    }

    let validatedAddresses;
    try {
      validatedAddresses = await assertHostAllowed(host);
      if (req.cameraRegistration?.retired) return unavailable(res);
    } catch (err) {
      const code = err.code || 'CAMERA_HOST_INVALID';
      logger.error(`[camera-live] Host validation failed during test: ${code}`);
      const status = STATUS_CODE_MAP[code] || 502;
      return res.status(status).json({ ok: false, code, status: 'unavailable' });
    }

    // Branch A: No candidate pin -> TLS-only probe (NO credentials sent)
    if (!candidatePin) {
      try {
        const cert = await tlsConnect({
          signal: req.cameraRegistration?.controller?.signal,
          host,
          port,
          timeoutMs: 5000,
          pinnedFingerprint: '',
          validatedAddresses,
          probe: true
        });
        if (req.cameraRegistration?.retired) return unavailable(res);
        const fingerprint = extractCertFingerprint(cert);
        return res.status(200).json({
          requiresPinApproval: true,
          fingerprint
        });
      } catch (err) {
        if (req.cameraRegistration?.retired) return unavailable(res);
        const code = err.code || 'CAMERA_UNREACHABLE';
        logger.error(`[camera-live] TLS probe failed for enclosure: ${code}`);
        const status = STATUS_CODE_MAP[code] || 502;
        return res.status(status).json({ ok: false, code, status: 'unavailable' });
      }
    }

    // Branch B: Candidate pin present -> verify pin, then ONE login + snapshot
    const username = typeof body.username === 'string' ? body.username.trim() : (stored?.username || '');
    const password = typeof body.password === 'string' ? body.password : (stored?.password || '');

    if (!username || !password) {
      return res.status(400).json({ error: 'Username and password required to test camera with pin', code: 'CAMERA_CONFIG_INVALID' });
    }

    try {
      const testClient = createClient({
        signal: req.cameraRegistration?.controller?.signal,
        host,
        port,
        channel,
        username,
        password,
        pinnedFingerprint: candidatePin,
        timeoutMs: 5000
      });

      await testClient.getSnapshot();
      if (req.cameraRegistration?.retired) return unavailable(res);
      return res.status(200).json({
        ok: true,
        fingerprint: candidatePin
      });
    } catch (err) {
      if (req.cameraRegistration?.retired) return unavailable(res);
      const code = err.code || 'CAMERA_UNAVAILABLE';
      logger.error(`[camera-live] Connection test failed for enclosure: ${code}`);
      const status = STATUS_CODE_MAP[code] || 502;
      return res.status(status).json({
        ok: false,
        code,
        status: 'unavailable',
        ...(err.unlock_time !== undefined ? { unlock_time: err.unlock_time } : {})
      });
    }
  });

  return router;
}

module.exports = {
  createCameraLiveRouter
};
