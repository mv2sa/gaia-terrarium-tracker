'use strict';

const https = require('https');
const tls = require('tls');
const {
  createReolinkClient,
  normalizeFingerprint,
  extractCertFingerprint,
  defaultRequestImpl,
  defaultTlsConnect,
  cameraError,
  cameraHttpsAgent
} = require('../lib/reolink-client');
const {
  VALID_JPEG,
  PINNED_FP,
  mockPeerCert,
  buildTestClient
} = require('./helpers/reolink-test-helpers');
const { key, cert, fingerprint256 } = require('./fixtures/camera-tls-fixture');

describe('reolink-client TLS certificate pinning and verification', () => {
  describe('fingerprint handling', () => {
    test('normalizes fingerprint string formatting', () => {
      expect(normalizeFingerprint('AA:BB:CC')).toBe('aabbcc');
      expect(normalizeFingerprint('aa bb cc')).toBe('aabbcc');
      expect(normalizeFingerprint('aa-bb-cc')).toBe('aabbcc');
      expect(normalizeFingerprint(null)).toBe('');
      expect(normalizeFingerprint(12345)).toBe('');
    });

    test('extractCertFingerprint handles null, empty, raw and fingerprint256', () => {
      expect(extractCertFingerprint(null)).toBe('');
      expect(extractCertFingerprint({})).toBe('');
      expect(extractCertFingerprint({ raw: Buffer.alloc(0) })).toBe('');
      expect(extractCertFingerprint({ fingerprint256: '' })).toBe('');
      const rawBuf = Buffer.from('cert-data');
      const hash = require('crypto').createHash('sha256').update(rawBuf).digest('hex').toLowerCase();
      expect(extractCertFingerprint({ raw: rawBuf })).toBe(hash);
      expect(extractCertFingerprint({ fingerprint256: 'AA:BB:CC' })).toBe('aabbcc');
    });

    test('cameraHttpsAgent disables keepAlive and TLS session resumption caching, and bounds socket concurrency', () => {
      expect(cameraHttpsAgent).toBeDefined();
      expect(cameraHttpsAgent.options.keepAlive).toBe(false);
      expect(cameraHttpsAgent.options.maxCachedSessions).toBe(0);
      expect(cameraHttpsAgent.options.maxSockets).toBe(32);
      expect(cameraHttpsAgent.options.maxTotalSockets).toBe(128);
    });
  });

  describe('real HTTPS server TLS certificate pin verification (no injected seams)', () => {
    let server;
    let serverPort;
    let serverReceivedRequest = false;
    let serverReceivedBytes = 0;

    beforeAll(done => {
      server = https.createServer({ key, cert }, (req, res) => {
        serverReceivedRequest = true;
        req.on('data', chunk => {
          serverReceivedBytes += chunk.length;
        });
        req.on('end', () => {
          res.writeHead(200, { 'Content-Type': 'image/jpeg' });
          res.end(VALID_JPEG);
        });
      });

      server.listen(0, '127.0.0.1', () => {
        serverPort = server.address().port;
        done();
      });
    });

    afterAll(done => {
      server.close(done);
    });

    beforeEach(() => {
      serverReceivedRequest = false;
      serverReceivedBytes = 0;
    });

    test('real HTTPS defaultRequestImpl: matching pin succeeds and response body is returned', async () => {
      const res = await defaultRequestImpl({
        url: `https://127.0.0.1:${serverPort}/snap`,
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{"username":"admin","password":"my-secret-password"}',
        pinnedFingerprint: fingerprint256,
        timeoutMs: 3000
      });

      expect(res.statusCode).toBe(200);
      expect(res.body).toEqual(VALID_JPEG);
      expect(serverReceivedRequest).toBe(true);
      expect(serverReceivedBytes).toBe('{"username":"admin","password":"my-secret-password"}'.length);
    });

    test('real HTTPS defaultRequestImpl: mismatching pin rejects with CAMERA_CERTIFICATE_CHANGED and server receives zero request bytes', async () => {
      const mismatchPin = '00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF';
      const secretPayload = '{"username":"admin","password":"SECRET_NEVER_TRANSMITTED"}';

      await expect(defaultRequestImpl({
        url: `https://127.0.0.1:${serverPort}/login`,
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: secretPayload,
        pinnedFingerprint: mismatchPin,
        timeoutMs: 3000
      })).rejects.toMatchObject({
        code: 'CAMERA_CERTIFICATE_CHANGED'
      });

      await new Promise(r => setTimeout(r, 50));
      expect(serverReceivedRequest).toBe(false);
      expect(serverReceivedBytes).toBe(0);
    });

    test('real HTTPS defaultRequestImpl: POST with credentials on session-resumed connection (empty cert) rejects with CAMERA_CERTIFICATE_CHANGED and server receives zero request bytes', async () => {
      const resumingAgent = new https.Agent({ keepAlive: false, maxCachedSessions: 10 });
      try {
        // 1. Initial request to establish and cache the TLS session
        await defaultRequestImpl({
          url: `https://127.0.0.1:${serverPort}/snap`,
          method: 'GET',
          pinnedFingerprint: fingerprint256,
          timeoutMs: 3000,
          agent: resumingAgent
        });

        // Reset server tracking flags after warm-up
        serverReceivedRequest = false;
        serverReceivedBytes = 0;

        // 2. Subsequent POST with credentials using the same resuming agent.
        // The resumed TLS handshake omits the peer certificate -> extractCertFingerprint returns '' ->
        // rejects with CAMERA_CERTIFICATE_CHANGED and sends zero request bytes.
        const secretPayload = '{"username":"admin","password":"SECRET_NEVER_TRANSMITTED_ON_RESUMED"}';

        await expect(defaultRequestImpl({
          url: `https://127.0.0.1:${serverPort}/login`,
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: secretPayload,
          pinnedFingerprint: fingerprint256,
          timeoutMs: 3000,
          agent: resumingAgent
        })).rejects.toMatchObject({
          code: 'CAMERA_CERTIFICATE_CHANGED'
        });

        await new Promise(r => setTimeout(r, 50));
        expect(serverReceivedRequest).toBe(false);
        expect(serverReceivedBytes).toBe(0);
      } finally {
        resumingAgent.destroy();
      }
    });

    test('real HTTPS defaultRequestImpl: GET request without body succeeds when pin matches', async () => {
      const res = await defaultRequestImpl({
        url: `https://127.0.0.1:${serverPort}/snap`,
        method: 'GET',
        pinnedFingerprint: fingerprint256,
        timeoutMs: 3000
      });

      expect(res.statusCode).toBe(200);
      expect(res.body).toEqual(VALID_JPEG);
      expect(serverReceivedRequest).toBe(true);
      expect(serverReceivedBytes).toBe(0);
    });

    test('real HTTPS defaultRequestImpl: GET with query token and mismatching pin rejects with CAMERA_CERTIFICATE_CHANGED and server receives zero request bytes', async () => {
      const mismatchPin = '00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF';
      await expect(defaultRequestImpl({
        url: `https://127.0.0.1:${serverPort}/cgi-bin/api.cgi?cmd=Snap&channel=0&rs=12345&token=SECRET_SESSION_TOKEN_IN_QUERY`,
        method: 'GET',
        pinnedFingerprint: mismatchPin,
        timeoutMs: 3000
      })).rejects.toMatchObject({
        code: 'CAMERA_CERTIFICATE_CHANGED'
      });

      await new Promise(r => setTimeout(r, 50));
      expect(serverReceivedRequest).toBe(false);
      expect(serverReceivedBytes).toBe(0);
    });

    test('real HTTPS defaultRequestImpl: rejects with CAMERA_HOST_INVALID when socket remoteAddress is outside validated addresses', async () => {
      await expect(defaultRequestImpl({
        url: `https://127.0.0.1:${serverPort}/snap`,
        method: 'GET',
        pinnedFingerprint: fingerprint256,
        validatedAddresses: ['192.168.1.99'],
        timeoutMs: 3000
      })).rejects.toMatchObject({
        code: 'CAMERA_HOST_INVALID'
      });

      await new Promise(r => setTimeout(r, 50));
      expect(serverReceivedRequest).toBe(false);
    });

    test('real HTTPS defaultRequestImpl: succeeds when socket remoteAddress is inside validated addresses', async () => {
      const res = await defaultRequestImpl({
        url: `https://127.0.0.1:${serverPort}/snap`,
        method: 'GET',
        pinnedFingerprint: fingerprint256,
        validatedAddresses: ['127.0.0.1'],
        timeoutMs: 3000
      });

      expect(res.statusCode).toBe(200);
      expect(res.body).toEqual(VALID_JPEG);
      expect(serverReceivedRequest).toBe(true);
    });

    test('real HTTPS defaultRequestImpl: concurrent requests after warm-up all succeed with pinned fingerprint without TLS session resumption failure', async () => {
      // Ensure clean state on global agent so pooled sockets cannot mask a revert
      https.globalAgent.destroy();
      if (https.globalAgent._sessionCache) {
        https.globalAgent._sessionCache.map = {};
        https.globalAgent._sessionCache.list = [];
      }

      try {
        // 1. Warm-up request to populate any initial session cache
        const warmup = await defaultRequestImpl({
          url: `https://127.0.0.1:${serverPort}/snap`,
          method: 'GET',
          pinnedFingerprint: fingerprint256,
          timeoutMs: 3000
        });
        expect(warmup.statusCode).toBe(200);

        // 2. Fire several concurrent requests; with session resumption disabled (maxCachedSessions: 0),
        // all connections perform a full TLS handshake and receive the certificate.
        const concurrentCount = 6;
        const requests = Array.from({ length: concurrentCount }, (_, i) =>
          defaultRequestImpl({
            url: `https://127.0.0.1:${serverPort}/snap?concurrent=${i}`,
            method: 'GET',
            pinnedFingerprint: fingerprint256,
            timeoutMs: 3000
          })
        );

        const results = await Promise.all(requests);
        expect(results).toHaveLength(concurrentCount);
        for (const res of results) {
          expect(res.statusCode).toBe(200);
          expect(res.body).toEqual(VALID_JPEG);
        }
      } finally {
        https.globalAgent.destroy();
      }
    });

    test('reproduction: defaultRequestImpl with an agent with session cache enabled reproduces CAMERA_CERTIFICATE_CHANGED under concurrency', async () => {
      const resumingAgent = new https.Agent({ maxCachedSessions: 10 });
      try {
        await defaultRequestImpl({
          url: `https://127.0.0.1:${serverPort}/snap`,
          method: 'GET',
          pinnedFingerprint: fingerprint256,
          timeoutMs: 3000,
          agent: resumingAgent
        });

        const promises = [1, 2, 3, 4].map(i =>
          defaultRequestImpl({
            url: `https://127.0.0.1:${serverPort}/snap?repro=${i}`,
            method: 'GET',
            pinnedFingerprint: fingerprint256,
            timeoutMs: 3000,
            agent: resumingAgent
          })
        );
        const results = await Promise.allSettled(promises);
        const hasCertChanged = results.some(r => r.status === 'rejected' && r.reason?.code === 'CAMERA_CERTIFICATE_CHANGED');
        expect(hasCertChanged).toBe(true);
      } finally {
        resumingAgent.destroy();
      }
    });

    test('real HTTPS defaultTlsConnect: matching pin succeeds and returns peer certificate', async () => {
      const peerCert = await defaultTlsConnect({
        host: '127.0.0.1',
        port: serverPort,
        pinnedFingerprint: fingerprint256,
        timeoutMs: 3000
      });

      expect(peerCert).toBeDefined();
      expect(normalizeFingerprint(peerCert.fingerprint256)).toBe(normalizeFingerprint(fingerprint256));
    });

    test('real HTTPS defaultTlsConnect: probe mode returns peer certificate without pinned fingerprint', async () => {
      const peerCert = await defaultTlsConnect({
        host: '127.0.0.1',
        port: serverPort,
        probe: true,
        timeoutMs: 3000
      });

      expect(peerCert).toBeDefined();
      expect(normalizeFingerprint(peerCert.fingerprint256)).toBe(normalizeFingerprint(fingerprint256));
    });

    test('real HTTPS defaultTlsConnect: empty pin without probe rejects with CAMERA_CERTIFICATE_CHANGED', async () => {
      await expect(defaultTlsConnect({
        host: '127.0.0.1',
        port: serverPort,
        pinnedFingerprint: '',
        probe: false,
        timeoutMs: 3000
      })).rejects.toMatchObject({
        code: 'CAMERA_CERTIFICATE_CHANGED'
      });
    });

    test('real HTTPS defaultTlsConnect: succeeds when socket remoteAddress is inside validated addresses', async () => {
      const peerCert = await defaultTlsConnect({
        host: '127.0.0.1',
        port: serverPort,
        pinnedFingerprint: fingerprint256,
        validatedAddresses: ['127.0.0.1'],
        timeoutMs: 3000
      });

      expect(peerCert).toBeDefined();
      expect(normalizeFingerprint(peerCert.fingerprint256)).toBe(normalizeFingerprint(fingerprint256));
    });

    test('real HTTPS defaultTlsConnect: mismatching pin rejects with CAMERA_CERTIFICATE_CHANGED before credentials', async () => {
      const mismatchPin = '00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF';

      await expect(defaultTlsConnect({
        host: '127.0.0.1',
        port: serverPort,
        pinnedFingerprint: mismatchPin,
        timeoutMs: 3000
      })).rejects.toMatchObject({
        code: 'CAMERA_CERTIFICATE_CHANGED'
      });
    });

    test('real HTTPS defaultTlsConnect: rejects with CAMERA_HOST_INVALID when socket remoteAddress is outside validated addresses', async () => {
      await expect(defaultTlsConnect({
        host: '127.0.0.1',
        port: serverPort,
        pinnedFingerprint: fingerprint256,
        validatedAddresses: ['192.168.1.99'],
        timeoutMs: 3000
      })).rejects.toMatchObject({
        code: 'CAMERA_HOST_INVALID'
      });
    });
  });

  describe('TLS pin mismatch fail closed and seam enforcement', () => {
    test('TLS pin mismatch fails closed before sending credentials with zero calls to request seam', async () => {
      const requestImpl = jest.fn();
      const client = createReolinkClient({
        host: '192.168.1.50',
        username: 'admin',
        password: 'super-secret-password-xyz',
        pinnedFingerprint: PINNED_FP
      }, {
        requestImpl,
        tlsConnect: jest.fn(async () => {
          const err = new Error('Camera certificate fingerprint mismatch.');
          err.code = 'CAMERA_CERTIFICATE_CHANGED';
          throw err;
        })
      });

      await expect(client.getSnapshot()).rejects.toMatchObject({
        code: 'CAMERA_CERTIFICATE_CHANGED'
      });
      expect(requestImpl).toHaveBeenCalledTimes(0);
    });

    test('TLS pin mismatch via peerCertificate fails closed before request seam is called', async () => {
      const requestImpl = jest.fn();
      const client = createReolinkClient({
        host: '192.168.1.50',
        username: 'admin',
        password: 'super-secret-password-xyz',
        pinnedFingerprint: PINNED_FP,
        peerCertificate: mockPeerCert('2233445566778899aabbccddeeff00112233445566778899aabbccddeeff0011')
      }, {
        requestImpl
      });

      await expect(client.getSnapshot()).rejects.toMatchObject({
        code: 'CAMERA_CERTIFICATE_CHANGED'
      });
      expect(requestImpl).toHaveBeenCalledTimes(0);
    });

    test('injected transport seam without tlsConnect or peerCertificate fails closed with CAMERA_CERTIFICATE_CHANGED', async () => {
      const requestImpl = jest.fn();
      const client = createReolinkClient({
        host: '192.168.1.50',
        username: 'admin',
        password: 'password',
        pinnedFingerprint: PINNED_FP
      }, {
        requestImpl
      });

      await expect(client.getSnapshot()).rejects.toMatchObject({
        code: 'CAMERA_CERTIFICATE_CHANGED'
      });
      expect(requestImpl).toHaveBeenCalledTimes(0);
    });

    test('fails closed with CAMERA_CERTIFICATE_CHANGED on fingerprint mismatch and CAMERA_PIN_NOT_CONFIGURED on missing pin', async () => {
      const client = buildTestClient(createReolinkClient, async () => ({
        statusCode: 200,
        headers: { 'content-type': 'application/json' },
        body: Buffer.from(JSON.stringify([{
          cmd: 'Login',
          code: 0,
          value: { Token: { name: 'tok_1', leaseTime: 3600 } }
        }])),
        peerCertificate: mockPeerCert('2233445566778899aabbccddeeff00112233445566778899aabbccddeeff0011')
      }));

      await expect(client.getSnapshot()).rejects.toMatchObject({
        code: 'CAMERA_CERTIFICATE_CHANGED'
      });

      const unpinned = buildTestClient(createReolinkClient, jest.fn(), { pinnedFingerprint: '' });
      await expect(unpinned.getSnapshot()).rejects.toMatchObject({
        code: 'CAMERA_PIN_NOT_CONFIGURED'
      });
    });

    test('peerCertificate matching pin succeeds without error', async () => {
      const requestImpl = jest.fn(async () => ({
        statusCode: 200,
        headers: { 'content-type': 'application/json' },
        body: Buffer.from(JSON.stringify([{ cmd: 'Login', code: 0, value: { Token: { name: 'tok', leaseTime: 3600 } } }]))
      }));

      const client = createReolinkClient({
        host: '192.168.1.50',
        username: 'admin',
        password: 'password',
        pinnedFingerprint: PINNED_FP,
        peerCertificate: mockPeerCert('112233445566778899aabbccddeeff00112233445566778899aabbccddeeff00')
      }, {
        requestImpl
      });

      const token = await client.login();
      expect(token).toBe('tok');
      expect(requestImpl).toHaveBeenCalledTimes(1);
    });

    test('defaultTlsConnect compares peer certificate on secureConnect and handles handshake errors', async () => {
      const originalConnect = tls.connect;

      tls.connect = jest.fn((options, cb) => {
        const { EventEmitter } = require('events');
        const socket = new EventEmitter();
        socket.destroy = jest.fn();
        socket.getPeerCertificate = jest.fn(() => mockPeerCert('999999999999999999aabbccddeeff00112233445566778899aabbccddeeff00'));
        setTimeout(() => cb(), 1);
        return socket;
      });

      try {
        await expect(defaultTlsConnect({
          host: '192.168.1.50',
          port: 443,
          pinnedFingerprint: PINNED_FP,
          timeoutMs: 1000
        })).rejects.toMatchObject({ code: 'CAMERA_CERTIFICATE_CHANGED' });
      } finally {
        tls.connect = originalConnect;
      }

      tls.connect = jest.fn((options, cb) => {
        const { EventEmitter } = require('events');
        const socket = new EventEmitter();
        socket.destroy = jest.fn();
        socket.getPeerCertificate = jest.fn(() => mockPeerCert('112233445566778899aabbccddeeff00112233445566778899aabbccddeeff00'));
        setTimeout(() => cb(), 1);
        return socket;
      });

      try {
        const cert = await defaultTlsConnect({
          host: '192.168.1.50',
          port: 443,
          pinnedFingerprint: PINNED_FP,
          timeoutMs: 1000
        });
        expect(cert).toBeDefined();
      } finally {
        tls.connect = originalConnect;
      }

      tls.connect = jest.fn(() => {
        const { EventEmitter } = require('events');
        const socket = new EventEmitter();
        socket.destroy = jest.fn();
        setTimeout(() => socket.emit('timeout'), 5);
        return socket;
      });

      try {
        await expect(defaultTlsConnect({
          host: '192.168.1.50',
          pinnedFingerprint: PINNED_FP,
          timeoutMs: 1000
        })).rejects.toMatchObject({ code: 'CAMERA_TIMEOUT' });
      } finally {
        tls.connect = originalConnect;
      }

      tls.connect = jest.fn(() => {
        const { EventEmitter } = require('events');
        const socket = new EventEmitter();
        socket.destroy = jest.fn();
        setTimeout(() => {
          const err = new Error('ECONNREFUSED');
          err.code = 'ECONNREFUSED';
          socket.emit('error', err);
        }, 5);
        return socket;
      });

      try {
        await expect(defaultTlsConnect({
          host: '192.168.1.50',
          pinnedFingerprint: PINNED_FP,
          timeoutMs: 1000
        })).rejects.toMatchObject({ code: 'CAMERA_UNREACHABLE' });
      } finally {
        tls.connect = originalConnect;
      }

      tls.connect = jest.fn((options, cb) => {
        const { EventEmitter } = require('events');
        const socket = new EventEmitter();
        socket.destroy = jest.fn();
        socket.getPeerCertificate = jest.fn(() => mockPeerCert('112233445566778899aabbccddeeff00112233445566778899aabbccddeeff00'));
        setTimeout(() => {
          cb();
          socket.emit('error', new Error('late socket error'));
        }, 1);
        return socket;
      });

      try {
        const cert = await defaultTlsConnect({
          host: '192.168.1.50',
          pinnedFingerprint: PINNED_FP
        });
        expect(cert).toBeDefined();
      } finally {
        tls.connect = originalConnect;
      }
    });

    test('defaultRequestImpl fails closed with CAMERA_CERTIFICATE_CHANGED when socket peer certificate is empty', async () => {
      const originalHttpsRequest = https.request;
      const { EventEmitter } = require('events');

      // Case 1: socket.getPeerCertificate returns empty object {}
      https.request = jest.fn(() => {
        const req = new EventEmitter();
        req.destroy = jest.fn();
        req.write = jest.fn();
        req.end = jest.fn();
        setTimeout(() => {
          const socket = new EventEmitter();
          socket.connecting = true;
          socket.getPeerCertificate = jest.fn(() => ({}));
          req.emit('socket', socket);
          setTimeout(() => socket.emit('secureConnect'), 2);
        }, 2);
        return req;
      });

      try {
        await expect(defaultRequestImpl({
          url: 'https://192.168.1.50/snap',
          pinnedFingerprint: PINNED_FP,
          timeoutMs: 1000
        })).rejects.toMatchObject({
          code: 'CAMERA_CERTIFICATE_CHANGED'
        });
      } finally {
        https.request = originalHttpsRequest;
      }

      // Case 2: socket.getPeerCertificate returns raw buffer with length 0
      https.request = jest.fn(() => {
        const req = new EventEmitter();
        req.destroy = jest.fn();
        req.write = jest.fn();
        req.end = jest.fn();
        setTimeout(() => {
          const socket = new EventEmitter();
          socket.connecting = true;
          socket.getPeerCertificate = jest.fn(() => ({ raw: Buffer.alloc(0) }));
          req.emit('socket', socket);
          setTimeout(() => socket.emit('secureConnect'), 2);
        }, 2);
        return req;
      });

      try {
        await expect(defaultRequestImpl({
          url: 'https://192.168.1.50/snap',
          pinnedFingerprint: PINNED_FP,
          timeoutMs: 1000
        })).rejects.toMatchObject({
          code: 'CAMERA_CERTIFICATE_CHANGED'
        });
      } finally {
        https.request = originalHttpsRequest;
      }
    });

    test('defaultRequestImpl verifies certificate immediately when socket already has raw peer certificate', async () => {
      const originalHttpsRequest = https.request;
      const { EventEmitter } = require('events');

      https.request = jest.fn((options, cb) => {
        const req = new EventEmitter();
        req.destroy = jest.fn();
        req.write = jest.fn();
        req.end = jest.fn();
        setTimeout(() => {
          const socket = new EventEmitter();
          socket.connecting = false;
          socket.getPeerCertificate = jest.fn(() => mockPeerCert());
          req.emit('socket', socket);
          const res = new EventEmitter();
          res.statusCode = 200;
          res.headers = {};
          cb(res);
          res.emit('data', VALID_JPEG);
          res.emit('end');
        }, 2);
        return req;
      });

      try {
        const res = await defaultRequestImpl({
          url: 'https://192.168.1.50/snap',
          pinnedFingerprint: PINNED_FP,
          timeoutMs: 1000
        });
        expect(res.statusCode).toBe(200);
      } finally {
        https.request = originalHttpsRequest;
      }
    });

    test('defaultRequestImpl fast-fails an already-secure socket with empty peer certificate without hanging and sends zero request bytes', async () => {
      const originalHttpsRequest = https.request;
      const { EventEmitter } = require('events');

      let reqInstance;
      https.request = jest.fn(() => {
        const req = new EventEmitter();
        req.destroy = jest.fn();
        req.write = jest.fn();
        req.end = jest.fn();
        reqInstance = req;
        setTimeout(() => {
          const socket = new EventEmitter();
          socket.connecting = false;
          socket.getPeerCertificate = jest.fn(() => ({}));
          req.emit('socket', socket);
        }, 2);
        return req;
      });

      try {
        const start = Date.now();
        await expect(defaultRequestImpl({
          url: 'https://192.168.1.50/snap',
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: '{"username":"admin","password":"SECRET_PASSWORD"}',
          pinnedFingerprint: PINNED_FP,
          timeoutMs: 5000
        })).rejects.toMatchObject({
          code: 'CAMERA_CERTIFICATE_CHANGED'
        });

        expect(Date.now() - start).toBeLessThan(1000);
        expect(reqInstance.write).not.toHaveBeenCalled();
        expect(reqInstance.end).not.toHaveBeenCalled();
      } finally {
        https.request = originalHttpsRequest;
      }
    });

    test('defaultTlsConnect fails closed with CAMERA_CERTIFICATE_CHANGED when peer certificate is empty', async () => {
      const originalConnect = tls.connect;

      tls.connect = jest.fn((options, cb) => {
        const { EventEmitter } = require('events');
        const socket = new EventEmitter();
        socket.destroy = jest.fn();
        socket.getPeerCertificate = jest.fn(() => ({}));
        setTimeout(() => cb(), 1);
        return socket;
      });

      try {
        await expect(defaultTlsConnect({
          host: '192.168.1.50',
          pinnedFingerprint: PINNED_FP,
          timeoutMs: 1000
        })).rejects.toMatchObject({ code: 'CAMERA_CERTIFICATE_CHANGED' });

        await expect(defaultTlsConnect({
          host: '192.168.1.50',
          probe: true,
          timeoutMs: 1000
        })).rejects.toMatchObject({ code: 'CAMERA_CERTIFICATE_CHANGED' });
      } finally {
        tls.connect = originalConnect;
      }
    });
  });
});
