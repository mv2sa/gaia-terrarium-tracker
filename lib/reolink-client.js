'use strict';

const net = require('net');
const dns = require('dns').promises;
const https = require('https');
const tls = require('tls');
const crypto = require('crypto');

const cameraHttpsAgent = new https.Agent({
  keepAlive: false,
  maxCachedSessions: 0,
  maxSockets: 32,
  maxTotalSockets: 128
});

function cameraError(code, message, extra = {}) {
  const err = new Error(message);
  err.code = code;
  Object.assign(err, extra);
  return err;
}

const ALLOWED_PRIVATE_LIST = new net.BlockList();
ALLOWED_PRIVATE_LIST.addSubnet('10.0.0.0', 8, 'ipv4');
ALLOWED_PRIVATE_LIST.addSubnet('172.16.0.0', 12, 'ipv4');
ALLOWED_PRIVATE_LIST.addSubnet('192.168.0.0', 16, 'ipv4');
ALLOWED_PRIVATE_LIST.addSubnet('100.64.0.0', 10, 'ipv4');
ALLOWED_PRIVATE_LIST.addSubnet('fc00::', 7, 'ipv6');

const BLOCKED_LIST = new net.BlockList();
BLOCKED_LIST.addSubnet('0.0.0.0', 8, 'ipv4');
BLOCKED_LIST.addSubnet('127.0.0.0', 8, 'ipv4');
BLOCKED_LIST.addSubnet('169.254.0.0', 16, 'ipv4');
BLOCKED_LIST.addSubnet('224.0.0.0', 4, 'ipv4');
BLOCKED_LIST.addAddress('255.255.255.255', 'ipv4');
BLOCKED_LIST.addAddress('::', 'ipv6');
BLOCKED_LIST.addAddress('::1', 'ipv6');
BLOCKED_LIST.addSubnet('fe80::', 10, 'ipv6');
BLOCKED_LIST.addSubnet('ff00::', 8, 'ipv6');
BLOCKED_LIST.addSubnet('fd00:ec2::', 32, 'ipv6');

function hexMappedToIpv4(value) {
  const match = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(value);
  if (!match) return null;
  const high = parseInt(match[1], 16);
  const low = parseInt(match[2], 16);
  return `${(high >> 8) & 255}.${high & 255}.${(low >> 8) & 255}.${low & 255}`;
}

function normalizeAddress(address) {
  const value = String(address || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (value.startsWith('::ffff:')) {
    const tail = value.slice(7);
    if (net.isIPv4(tail)) return tail;
    const mapped = hexMappedToIpv4(value);
    if (mapped) return mapped;
  }
  return value;
}

function isAllowedAddress(address) {
  const val = normalizeAddress(address);
  if (net.isIPv4(val)) {
    return ALLOWED_PRIVATE_LIST.check(val, 'ipv4') && !BLOCKED_LIST.check(val, 'ipv4');
  }
  if (net.isIPv6(val)) {
    return ALLOWED_PRIVATE_LIST.check(val, 'ipv6') && !BLOCKED_LIST.check(val, 'ipv6');
  }
  return false;
}

async function assertCameraHostAllowed(host, dnsLookup = dns.lookup) {
  if (typeof host !== 'string' || !host.trim()) {
    throw cameraError('CAMERA_HOST_INVALID', 'Camera host is required.');
  }
  const cleanHost = host.trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (cleanHost.includes('/') || cleanHost.includes('?') || cleanHost.includes('#') || cleanHost.includes('@')) {
    throw cameraError('CAMERA_HOST_INVALID', 'Camera host contains invalid characters.');
  }
  if (!net.isIPv6(cleanHost) && cleanHost.includes(':')) {
    throw cameraError('CAMERA_HOST_INVALID', 'Camera host contains invalid characters.');
  }

  if (net.isIP(cleanHost)) {
    if (!isAllowedAddress(cleanHost)) {
      throw cameraError('CAMERA_HOST_INVALID', 'Camera host is outside allowed private ranges.');
    }
    return [cleanHost];
  }

  let records;
  try {
    records = await dnsLookup(cleanHost, { all: true });
  } catch (err) {
    throw cameraError('CAMERA_HOST_INVALID', 'Camera host DNS resolution failed.', { cause: err });
  }

  const addresses = (Array.isArray(records) ? records : [records])
    .map(r => (typeof r === 'string' ? r : r?.address))
    .filter(Boolean);

  if (!addresses.length || addresses.some(addr => !isAllowedAddress(addr))) {
    throw cameraError('CAMERA_HOST_INVALID', 'Camera host is outside allowed private ranges.');
  }

  return addresses;
}

function normalizeFingerprint(fp) {
  if (typeof fp !== 'string') return '';
  return fp.replace(/[:\s-]/g, '').toLowerCase();
}

function extractCertFingerprint(cert) {
  if (!cert) return '';
  if (cert.fingerprint256) {
    return normalizeFingerprint(cert.fingerprint256);
  }
  if (cert.raw && Buffer.isBuffer(cert.raw) && cert.raw.length > 0) {
    return crypto.createHash('sha256').update(cert.raw).digest('hex').toLowerCase();
  }
  return '';
}

function extractRspCode(item) {
  if (!item || typeof item !== 'object') return null;
  if (typeof item.error?.rspCode === 'number') return item.error.rspCode;
  if (typeof item.rspCode === 'number') return item.rspCode;
  if (typeof item.code === 'number' && item.code < 0) return item.code;
  return null;
}

function mapTransportError(err) {
  if (!err) return cameraError('CAMERA_UNREACHABLE', 'Camera is unreachable.');
  if (err.code === 'CAMERA_CERTIFICATE_CHANGED' ||
      err.code === 'CAMERA_AUTH_REJECTED' ||
      err.code === 'CAMERA_LOCKED' ||
      err.code === 'CAMERA_TIMEOUT' ||
      err.code === 'CAMERA_RESPONSE_INVALID' ||
      err.code === 'CAMERA_HOST_INVALID') {
    return err;
  }
  if (err.code === 'ETIMEDOUT' || err.code === 'ESOCKETTIMEDOUT' || err.code === 'TIMEOUT') {
    return cameraError('CAMERA_TIMEOUT', 'Camera request timed out.', { cause: err });
  }
  return cameraError('CAMERA_UNREACHABLE', 'Camera is unreachable.', { cause: err });
}

function defaultRequestImpl({
  url,
  signal,
  method = 'GET',
  headers = {},
  body,
  timeoutMs = 5000,
  maxBytes = 2_000_000,
  pinnedFingerprint,
  validatedAddresses,
  agent = cameraHttpsAgent
}) {
  return new Promise((resolve, reject) => {
    const parsedUrl = new URL(url);
    const options = {
      signal,
      protocol: parsedUrl.protocol,
      hostname: parsedUrl.hostname,
      port: parsedUrl.port || 443,
      path: `${parsedUrl.pathname}${parsedUrl.search}`,
      method,
      headers: { ...headers },
      rejectUnauthorized: false,
      agent
    };

    if (body) {
      if (!options.headers['Content-Length'] && !options.headers['content-length']) {
        options.headers['Content-Length'] = Buffer.byteLength(body);
      }
    }

    const expectedFingerprint = normalizeFingerprint(pinnedFingerprint);
    let settled = false;
    let timer = null;

    const cleanup = () => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
    };

    const finish = (err, result) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (err) reject(err);
      else resolve(result);
    };

    signal?.throwIfAborted();
    const req = https.request(options, res => {
      if (res.statusCode >= 300 && res.statusCode < 400) {
        res.resume();
        return finish(cameraError('CAMERA_RESPONSE_INVALID', 'Camera redirect refused.'));
      }

      const chunks = [];
      let totalBytes = 0;

      res.on('data', chunk => {
        totalBytes += chunk.length;
        if (maxBytes && totalBytes > maxBytes) {
          res.destroy();
          return finish(cameraError('CAMERA_RESPONSE_INVALID', `Camera response exceeded maxBytes (${maxBytes}).`));
        }
        chunks.push(chunk);
      });

      res.on('end', () => {
        finish(null, {
          statusCode: res.statusCode,
          headers: res.headers,
          body: Buffer.concat(chunks)
        });
      });

      res.on('error', err => {
        finish(mapTransportError(err));
      });
    });

    req.on('socket', socket => {
      const onSecure = () => {
        if (signal?.aborted || settled) {
          req.destroy();
          return finish(cameraError('CAMERA_UNAVAILABLE', 'Camera request cancelled.'));
        }
        if (validatedAddresses && Array.isArray(validatedAddresses) && validatedAddresses.length > 0) {
          const remote = normalizeAddress(socket.remoteAddress);
          const allowedSet = new Set(validatedAddresses.map(normalizeAddress));
          if (!allowedSet.has(remote)) {
            const err = new Error('Connected socket remote address does not match validated DNS addresses.');
            err.code = 'CAMERA_HOST_INVALID';
            req.destroy(err);
            finish(err);
            return;
          }
        }

        const cert = socket.getPeerCertificate();
        const actual = extractCertFingerprint(cert);
        if (!actual || !expectedFingerprint || actual !== expectedFingerprint) {
          const err = new Error('Camera certificate fingerprint mismatch.');
          err.code = 'CAMERA_CERTIFICATE_CHANGED';
          req.destroy(err);
          finish(err);
          return;
        }

        if (body) {
          req.write(body);
        }
        req.end();
      };

      if (socket.connecting) {
        socket.once('secureConnect', onSecure);
      } else {
        onSecure();
      }
    });

    if (timeoutMs && timeoutMs > 0) {
      timer = setTimeout(() => {
        if (typeof req.destroy === 'function') {
          req.destroy();
        }
        finish(cameraError('CAMERA_TIMEOUT', 'Camera request timed out.'));
      }, timeoutMs);
    }

    req.on('error', err => {
      finish(mapTransportError(err));
    });
  });
}

function defaultRandomNonce() {
  return crypto.randomBytes(8).toString('hex');
}

function defaultTlsConnect({ host, port = 443, timeoutMs = 5000, pinnedFingerprint, validatedAddresses, probe = false, signal }) {
  return new Promise((resolve, reject) => {
    const expected = normalizeFingerprint(pinnedFingerprint);
    let settled = false;

    const finish = (err, cert) => {
      if (settled) return;
      settled = true;
      if (err) reject(err);
      else resolve(cert);
    };

    signal?.throwIfAborted();
    const socket = tls.connect({
      signal,
      host,
      port,
      rejectUnauthorized: false,
      timeout: timeoutMs,
      session: undefined
    }, () => {
      if (validatedAddresses && Array.isArray(validatedAddresses) && validatedAddresses.length > 0) {
        const remote = normalizeAddress(socket.remoteAddress);
        const allowedSet = new Set(validatedAddresses.map(normalizeAddress));
        if (!allowedSet.has(remote)) {
          socket.destroy();
          const err = new Error('Connected socket remote address does not match validated DNS addresses.');
          err.code = 'CAMERA_HOST_INVALID';
          return finish(err);
        }
      }

      const cert = socket.getPeerCertificate();
      const actual = extractCertFingerprint(cert);
      socket.destroy();
      if (probe) {
        if (!actual) {
          const err = new Error('Camera peer certificate is empty.');
          err.code = 'CAMERA_CERTIFICATE_CHANGED';
          return finish(err);
        }
        return finish(null, cert);
      }
      if (!actual || !expected || actual !== expected) {
        const err = new Error('Camera certificate fingerprint mismatch.');
        err.code = 'CAMERA_CERTIFICATE_CHANGED';
        return finish(err);
      }
      finish(null, cert);
    });

    socket.on('error', err => {
      finish(mapTransportError(err));
    });

    socket.on('timeout', () => {
      socket.destroy();
      finish(cameraError('CAMERA_TIMEOUT', 'Camera TLS handshake timed out.'));
    });
  });
}

const SNAPSHOT_QUALITY_DIMENSIONS = {
  '720p': { width: 1280, height: 720 },
  '1080p': { width: 1920, height: 1080 },
  '4k': { width: 3840, height: 2160 }
};
const DEFAULT_SNAPSHOT_QUALITY = '720p';

class ReolinkClient {
  constructor(config = {}, deps = {}) {
    this.signal = config.signal;
    this.host = config.host;
    this.port = Number(config.port) || 443;
    this.channel = config.channel !== undefined ? Number(config.channel) : 0;
    this.username = config.username;
    this.password = config.password;
    this.pinnedFingerprint = config.pinnedFingerprint;
    this.snapshotQuality = (typeof config.snapshotQuality === 'string' && SNAPSHOT_QUALITY_DIMENSIONS[config.snapshotQuality])
      ? config.snapshotQuality
      : DEFAULT_SNAPSHOT_QUALITY;
    this.timeoutMs = Math.min(Math.max(1, Number(config.timeoutMs) || 5000), 5000);
    this.maxBytes = Math.min(Math.max(1, Number(config.maxBytes) || 2_000_000), 2_000_000);

    this.requestImpl = deps.requestImpl || config.requestImpl || defaultRequestImpl;
    this.nowMs = deps.nowMs || config.nowMs || Date.now;
    this.randomNonce = deps.randomNonce || config.randomNonce || defaultRandomNonce;
    this.dnsLookup = deps.dnsLookup || config.dnsLookup || dns.lookup;

    this.tlsConnect = deps.tlsConnect || config.tlsConnect;
    if (!this.tlsConnect) {
      if (this.requestImpl === defaultRequestImpl) {
        this.tlsConnect = defaultTlsConnect;
      } else {
        const certToVerify = deps.peerCertificate || config.peerCertificate;
        if (!certToVerify) {
          this.tlsConnect = async () => {
            const err = new Error('Injected transport seam requires either tlsConnect or peerCertificate to verify certificate pin.');
            err.code = 'CAMERA_CERTIFICATE_CHANGED';
            throw err;
          };
        } else {
          this.tlsConnect = async ({ pinnedFingerprint }) => {
            const expected = normalizeFingerprint(pinnedFingerprint);
            const actual = extractCertFingerprint(certToVerify);
            if (actual !== expected) {
              const err = new Error('Camera certificate fingerprint mismatch.');
              err.code = 'CAMERA_CERTIFICATE_CHANGED';
              throw err;
            }
            return { fingerprint256: pinnedFingerprint };
          };
        }
      }
    }

    this.token = null;
    this.tokenExpiryMs = 0;
    this.stopped = false;
    this.stopReason = null;
    this.stopExtra = null;
    this.loginPromise = null;
  }

  async assertHostAllowed() {
    this.signal?.throwIfAborted();
    return assertCameraHostAllowed(this.host, this.dnsLookup);
  }

  assertPinConfigured() {
    if (!this.pinnedFingerprint || !normalizeFingerprint(this.pinnedFingerprint)) {
      throw cameraError('CAMERA_PIN_NOT_CONFIGURED', 'Pinned certificate fingerprint is missing or empty.');
    }
  }

  async login() {
    if (this.stopped) {
      const code = this.stopReason || 'CAMERA_AUTH_REJECTED';
      const msg = code === 'CAMERA_LOCKED'
        ? 'Camera account is locked.'
        : 'Camera client is stopped due to rejected credentials.';
      throw cameraError(code, msg, this.stopExtra || {});
    }

    if (this.loginPromise) {
      return await this.loginPromise;
    }

    this.loginPromise = (async () => {
      try {
        this.assertPinConfigured();
        const validatedAddresses = await this.assertHostAllowed();

        this.signal?.throwIfAborted();
        await this.tlsConnect({
          signal: this.signal,
          host: this.host,
          port: this.port,
          timeoutMs: this.timeoutMs,
          pinnedFingerprint: this.pinnedFingerprint,
          validatedAddresses
        });

        const loginUrl = `https://${this.host}:${this.port}/cgi-bin/api.cgi?cmd=Login`;
        const payload = JSON.stringify([{
          cmd: 'Login',
          action: 0,
          param: {
            User: {
              userName: this.username,
              password: this.password,
              Version: '0'
            }
          }
        }]);

        let response;
        try {
          this.signal?.throwIfAborted();
          response = await this.requestImpl({
            signal: this.signal,
            url: loginUrl,
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: payload,
            timeoutMs: this.timeoutMs,
            maxBytes: this.maxBytes,
            pinnedFingerprint: this.pinnedFingerprint,
            validatedAddresses
          });
        } catch (err) {
          throw mapTransportError(err);
        }

        if (response.peerCertificate) {
          const actual = extractCertFingerprint(response.peerCertificate);
          const expected = normalizeFingerprint(this.pinnedFingerprint);
          if (!expected || actual !== expected) {
            throw cameraError('CAMERA_CERTIFICATE_CHANGED', 'Camera certificate fingerprint mismatch.');
          }
        }

        if (response.statusCode >= 300 && response.statusCode < 400) {
          throw cameraError('CAMERA_RESPONSE_INVALID', 'Camera redirect refused.');
        }
        if (response.statusCode !== 200) {
          throw cameraError('CAMERA_UNREACHABLE', `Camera login returned HTTP ${response.statusCode}.`);
        }

        let parsed;
        try {
          parsed = JSON.parse(response.body.toString('utf8'));
        } catch (err) {
          throw cameraError('CAMERA_RESPONSE_INVALID', 'Camera login response is not valid JSON.', { cause: err });
        }

        const item = Array.isArray(parsed) ? parsed[0] : parsed;
        const rspCode = extractRspCode(item);

        if (rspCode === -506) {
          this.stopped = true;
          this.stopReason = 'CAMERA_LOCKED';
          const unlockTime = item?.error?.unlock_time ?? item?.unlock_time;
          const extra = unlockTime !== undefined ? { unlock_time: unlockTime, unlockTime } : {};
          this.stopExtra = extra;
          throw cameraError('CAMERA_LOCKED', 'Camera account is locked.', extra);
        }

        if (rspCode !== null && rspCode !== 0) {
          this.stopped = true;
          this.stopReason = 'CAMERA_AUTH_REJECTED';
          throw cameraError('CAMERA_AUTH_REJECTED', 'Camera authentication rejected.');
        }

        const tokenName = item?.value?.Token?.name;
        const leaseTimeSeconds = Number(item?.value?.Token?.leaseTime);

        if (!tokenName || typeof tokenName !== 'string') {
          this.stopped = true;
          this.stopReason = 'CAMERA_RESPONSE_INVALID';
          throw cameraError('CAMERA_RESPONSE_INVALID', 'Camera login response did not contain a valid session token.');
        }

        this.token = tokenName;
        const ttlSeconds = Math.max(10, (leaseTimeSeconds || 3600) - 300);
        this.tokenExpiryMs = this.nowMs() + (ttlSeconds * 1000);

        return this.token;
      } finally {
        this.loginPromise = null;
      }
    })();

    return await this.loginPromise;
  }

  async getValidToken() {
    if (this.stopped) {
      const code = this.stopReason || 'CAMERA_AUTH_REJECTED';
      const msg = code === 'CAMERA_LOCKED'
        ? 'Camera account is locked.'
        : 'Camera client is stopped due to rejected credentials.';
      throw cameraError(code, msg, this.stopExtra || {});
    }
    if (this.loginPromise) {
      return await this.loginPromise;
    }
    if (this.token && this.nowMs() < this.tokenExpiryMs) {
      return this.token;
    }
    return await this.login();
  }

  async fetchSnapshotRequest(tokenToUse) {
    const validatedAddresses = await this.assertHostAllowed();
    const nonce = this.randomNonce();
    const dims = SNAPSHOT_QUALITY_DIMENSIONS[this.snapshotQuality] || SNAPSHOT_QUALITY_DIMENSIONS[DEFAULT_SNAPSHOT_QUALITY];
    const snapUrl = `https://${this.host}:${this.port}/cgi-bin/api.cgi?cmd=Snap&channel=${encodeURIComponent(this.channel)}&rs=${encodeURIComponent(nonce)}&token=${encodeURIComponent(tokenToUse)}&width=${dims.width}&height=${dims.height}`;

    let response;
    try {
      this.signal?.throwIfAborted();
      response = await this.requestImpl({
        signal: this.signal,
        url: snapUrl,
        method: 'GET',
        headers: {},
        timeoutMs: this.timeoutMs,
        maxBytes: this.maxBytes,
        pinnedFingerprint: this.pinnedFingerprint,
        validatedAddresses
      });
    } catch (err) {
      throw mapTransportError(err);
    }

    if (response.peerCertificate) {
      const actual = extractCertFingerprint(response.peerCertificate);
      const expected = normalizeFingerprint(this.pinnedFingerprint);
      if (!expected || actual !== expected) {
        throw cameraError('CAMERA_CERTIFICATE_CHANGED', 'Camera certificate fingerprint mismatch.');
      }
    }

    if (response.statusCode >= 300 && response.statusCode < 400) {
      throw cameraError('CAMERA_RESPONSE_INVALID', 'Camera redirect refused.');
    }
    if (response.statusCode !== 200) {
      throw cameraError('CAMERA_UNREACHABLE', `Camera snapshot returned HTTP ${response.statusCode}.`);
    }

    const contentType = String(response.headers?.['content-type'] || '').toLowerCase();
    const body = Buffer.isBuffer(response.body) ? response.body : Buffer.from(response.body || '');

    if (contentType.startsWith('image/jpeg')) {
      if (body.length > this.maxBytes) {
        throw cameraError('CAMERA_RESPONSE_INVALID', `Snapshot exceeded maxBytes (${this.maxBytes}).`);
      }
      if (body.length < 3 || body[0] !== 0xFF || body[1] !== 0xD8 || body[2] !== 0xFF) {
        throw cameraError('CAMERA_RESPONSE_INVALID', 'Snapshot body does not start with JPEG magic bytes.');
      }
      return { success: true, image: body };
    }

    let parsedJson = null;
    try {
      parsedJson = JSON.parse(body.toString('utf8'));
    } catch (_) {
      // Body may be HTML or text
    }

    if (parsedJson) {
      const item = Array.isArray(parsedJson) ? parsedJson[0] : parsedJson;
      const rspCode = extractRspCode(item);
      if (rspCode === -6 || rspCode === -21) {
        return { sessionInvalid: true };
      }
      if (rspCode === -7 || rspCode === -501 || rspCode === -502) {
        this.stopped = true;
        this.stopReason = 'CAMERA_AUTH_REJECTED';
        throw cameraError('CAMERA_AUTH_REJECTED', 'Camera authentication rejected.');
      }
      if (rspCode === -506) {
        this.stopped = true;
        this.stopReason = 'CAMERA_LOCKED';
        const unlockTime = item?.error?.unlock_time ?? item?.unlock_time;
        const extra = unlockTime !== undefined ? { unlock_time: unlockTime, unlockTime } : {};
        this.stopExtra = extra;
        throw cameraError('CAMERA_LOCKED', 'Camera account is locked.', extra);
      }
    }

    throw cameraError('CAMERA_RESPONSE_INVALID', `Camera snapshot returned non-JPEG response (${contentType || 'unknown'}).`);
  }

  async getSnapshot() {
    if (this.stopped) {
      const code = this.stopReason || 'CAMERA_AUTH_REJECTED';
      const msg = code === 'CAMERA_LOCKED'
        ? 'Camera account is locked.'
        : 'Camera client is stopped due to rejected credentials.';
      throw cameraError(code, msg, this.stopExtra || {});
    }
    this.assertPinConfigured();
    await this.assertHostAllowed();

    let token = await this.getValidToken();
    let outcome = await this.fetchSnapshotRequest(token);

    if (outcome.sessionInvalid) {
      this.token = null;
      this.tokenExpiryMs = 0;
      token = await this.login();
      outcome = await this.fetchSnapshotRequest(token);
      if (outcome.sessionInvalid) {
        throw cameraError('CAMERA_RESPONSE_INVALID', 'Camera session remained invalid after re-login.');
      }
    }

    return outcome.image;
  }
}

function createReolinkClient(config, deps = {}) {
  return new ReolinkClient(config, deps);
}

module.exports = {
  ReolinkClient,
  createReolinkClient,
  assertCameraHostAllowed,
  isAllowedAddress,
  normalizeAddress,
  normalizeFingerprint,
  extractCertFingerprint,
  extractRspCode,
  defaultRequestImpl,
  defaultTlsConnect,
  defaultRandomNonce,
  mapTransportError,
  cameraError,
  cameraHttpsAgent
};
