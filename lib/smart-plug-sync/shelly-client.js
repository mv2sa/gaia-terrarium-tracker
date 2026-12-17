'use strict';

const http = require('node:http');
const crypto = require('node:crypto');
const net = require('node:net');

const LIMIT = 65536;
const TIMEOUT = 5000;
class ShellyError extends Error {
  constructor(code) {
    super(code);
    this.name = 'ShellyError';
    this.code = code;
  }
}
const fail = (code) => { throw new ShellyError(code); };
const hash = (value) => crypto.createHash('sha256').update(value).digest('hex');

function privateAddress(value) {
  if (typeof value !== 'string' || net.isIP(value) !== 4) return false;
  const parts = value.split('.').map(Number);
  return parts[0] === 10 || (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) ||
    (parts[0] === 192 && parts[1] === 168);
}

// Adapter contract: request({address, body, headers, timeoutMs, maxBytes}) -> {status, headers, body}.
function httpRequest({ address, body, headers, timeoutMs, maxBytes }) {
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: address, port: 80, path: '/rpc', method: 'POST',
      headers: { ...headers, 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) },
      agent: false }, (res) => {
      let size = 0;
      const chunks = [];
      res.on('data', (chunk) => {
        size += chunk.length;
        if (size > maxBytes) req.destroy(new Error('limit'));
        else chunks.push(chunk);
      });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers,
        body: Buffer.concat(chunks).toString('utf8') }));
      res.on('error', reject);
    });
    const timer = setTimeout(() => req.destroy(new Error('deadline')), timeoutMs);
    req.on('close', () => clearTimeout(timer));
    req.on('error', reject);
    req.end(body);
  });
}

function challenge(header, deviceId) {
  if (typeof header !== 'string' || header.length > 2048 || !/^Digest\s/i.test(header)) fail('challenge');
  const fields = {};
  const text = header.replace(/^Digest\s+/i, '');
  for (const match of text.matchAll(/([a-z]+)\s*=\s*(?:"([^"]*)"|([^,\s]+))/gi)) {
    const key = match[1].toLowerCase();
    if (Object.hasOwn(fields, key)) fail('challenge');
    fields[key] = match[2] ?? match[3];
  }
  if (fields.realm !== deviceId || fields.algorithm?.toUpperCase() !== 'SHA-256' ||
      fields.qop !== 'auth' || !/^[A-Za-z0-9+/=_-]{1,512}$/.test(fields.nonce || '')) fail('challenge');
  return fields.nonce;
}

function createShellyClient({ allowedHosts = null, allowAnyPrivateHost = false, request = httpRequest, nowMs = Date.now } = {}) {
  const hostListMode = Array.isArray(allowedHosts) && allowAnyPrivateHost === false;
  const privateLanMode = allowedHosts === null && allowAnyPrivateHost === true;
  if ((!hostListMode && !privateLanMode) || typeof request !== 'function' || typeof nowMs !== 'function') fail('configuration');
  async function connect({ address, password, deviceId: expected }) {
    if (!privateAddress(address) || (hostListMode && !allowedHosts.includes(address))) fail('address');
    if (typeof password !== 'string' || !password.length || Buffer.byteLength(password) > 256 ||
        /[\x00-\x1f\x7f]/.test(password)) fail('credentials');
    let id = 0;
    let nonce;
    let nc = 0;
    async function send(method, params, auth, targetId) {
      const frame = { id: ++id, method, ...(params === undefined ? {} : { params }) };
      const headers = {};
      if (auth) {
        if (++nc > 0xffffffff) fail('auth');
        const count = nc.toString(16).padStart(8, '0');
        const cnonce = crypto.randomBytes(16).toString('hex');
        const response = hash(`${hash(`admin:${targetId}:${password}`)}:${nonce}:${count}:${cnonce}:auth:${hash('POST:/rpc')}`);
        headers.authorization = `Digest username="admin", realm="${targetId}", nonce="${nonce}", uri="/rpc", algorithm=SHA-256, response="${response}", qop=auth, nc=${count}, cnonce="${cnonce}"`;
      }
      const started = nowMs();
      let response;
      let timer;
      try {
        response = await Promise.race([
          request({ address, body: JSON.stringify(frame), headers, timeoutMs: TIMEOUT, maxBytes: LIMIT }),
          new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('deadline')), TIMEOUT); }),
        ]);
      } catch (_) { fail('transport'); } finally { clearTimeout(timer); }
      if (nowMs() - started > TIMEOUT || !response || typeof response.body !== 'string' ||
          Buffer.byteLength(response.body) > LIMIT) fail('transport');
      if (response.status === 401) return { unauthorized: true, challenge: response.headers?.['www-authenticate'] };
      if (response.status !== 200) fail('transport');
      let data;
      try { data = JSON.parse(response.body); } catch (_) { fail('response'); }
      if (!data || data.id !== frame.id || (targetId && data.src !== targetId) ||
          !data.result || typeof data.result !== 'object' || Array.isArray(data.result) || data.error) fail('response');
      return { result: data.result, src: data.src };
    }
    const infoFrame = await send('Shelly.GetDeviceInfo');
    const info = infoFrame.result;
    if (!info || typeof info.id !== 'string' || !/^[a-z0-9-]{1,100}$/.test(info.id) ||
        infoFrame.src !== info.id || (expected !== undefined && expected !== info.id)) fail('identity');
    if (info.gen !== 4 || info.model !== 'S4PL-00116US') fail('model');
    if (info.auth_en !== true) fail('auth-disabled');
    if (info.auth_domain !== info.id) fail('identity');
    const deviceId = info.id;
    const initial = await send('Switch.GetStatus', { id: 0 }, false, deviceId);
    nonce = challenge(initial.challenge, deviceId);
    let verified;
    try {
      verified = await send('Switch.GetStatus', { id: 0 }, true, deviceId);
    } catch (err) {
      if (err.code === 'transport') err.statusReadDeviceId = deviceId;
      throw err;
    }
    if (verified.unauthorized) fail('auth');
    if (verified.result?.id !== 0 || typeof verified.result.output !== 'boolean') fail('response');
    async function rpc(method, params, valid, beforeSend) {
      // A fresh, read-only challenge immediately before every operation ensures writes
      // are never sent without authorization even if the device reboots or auth changes.
      const probe = await send('Switch.GetStatus', { id: 0 }, false, deviceId);
      const nextNonce = challenge(probe.challenge, deviceId);
      if (nextNonce !== nonce) nc = 0;
      nonce = nextNonce;
      if (typeof beforeSend === 'function' && await beforeSend() !== true) fail('aborted');
      const requestParams = typeof params === 'function' ? params() : params;
      const result = (await send(method, requestParams, true, deviceId)).result;
      if (!result || !valid(result)) fail('response');
      return result;
    }
    const rev = (x) => Number.isSafeInteger(x.rev) && x.rev >= 0;
    const jobId = (x) => Number.isSafeInteger(x) && x >= 0;
    return Object.freeze({
      deviceId, model: info.model,
      initialSwitch: Object.freeze({ ...verified.result }),
      getSwitch: () => rpc('Switch.GetStatus', { id: 0 }, (x) => x.id === 0 && typeof x.output === 'boolean'),
      getConfig: async () => {
        const sw = await rpc('Switch.GetConfig', { id: 0 }, (x) => x.id === 0 &&
          typeof x.initial_state === 'string' && typeof x.auto_on === 'boolean' && typeof x.auto_off === 'boolean');
        const sys = await rpc('Sys.GetConfig', undefined, (x) => typeof x.location?.tz === 'string');
        return { initial_state: sw.initial_state, auto_on: sw.auto_on, auto_off: sw.auto_off, timezone: sys.location.tz };
      },
      getClock: () => rpc('Sys.GetStatus', undefined, (x) =>
        (x.time === null || typeof x.time === 'string') && (x.unixtime === null || Number.isFinite(x.unixtime))),
      listJobs: () => rpc('Schedule.List', undefined, (x) => rev(x) && Array.isArray(x.jobs) && x.jobs.length <= 100 &&
        x.jobs.every((j) => j && typeof j === 'object' && !Array.isArray(j) && jobId(j.id) &&
          typeof j.enable === 'boolean' && typeof j.timespec === 'string' && Array.isArray(j.calls)) &&
        new Set(x.jobs.map((j) => j.id)).size === x.jobs.length),
      createJob: (job, beforeSend) => {
        const call = job?.calls?.[0];
        if (job?.enable !== false || !/^0 (?:[0-9]|[1-5][0-9]) (?:[0-9]|1[0-9]|2[0-3]) \* \* \*$/.test(job.timespec || '') ||
            !Array.isArray(job.calls) || job.calls.length !== 1 || call?.method !== 'Switch.Set' ||
            call.params?.id !== 0 || typeof call.params.on !== 'boolean' ||
            !/^gaia[0-9a-f]{16}$/.test(call.params.tag || '') ||
            Object.keys(call.params).sort().join(',') !== 'id,on,tag') fail('arguments');
        return rpc('Schedule.Create', { enable: false, timespec: job.timespec,
          calls: [{ method: 'Switch.Set', params: { id: 0, on: call.params.on, tag: call.params.tag } }] },
        (x) => jobId(x.id) && rev(x), beforeSend);
      },
      updateJob: (job, enable, beforeSend) => {
        if (!jobId(job) || typeof enable !== 'boolean') fail('arguments');
        return rpc('Schedule.Update', { id: job, enable }, rev, beforeSend);
      },
      deleteJob: (job, beforeSend) => {
        if (!jobId(job)) fail('arguments');
        return rpc('Schedule.Delete', { id: job }, rev, beforeSend);
      },
      setOutput: (on, beforeSend, options = {}) => {
        if (typeof on !== 'boolean') fail('arguments');
        const paramsFor = seconds => {
          if (seconds === undefined) return { id: 0, on };
          if (!Number.isInteger(seconds) || seconds < 1 || seconds > 3600) fail('arguments');
          return { id: 0, on, toggle_after: seconds };
        };
        const duration = options?.toggleAfterSec;
        const params = typeof duration === 'function' ? () => paramsFor(duration(TIMEOUT)) : paramsFor(duration);
        return rpc('Switch.Set', params, (x) => typeof x.was_on === 'boolean', beforeSend);
      },
    });
  }
  return Object.freeze({ connect });
}

module.exports = { createShellyClient, SHELLY_WRITE_TIMEOUT_MS: TIMEOUT };
