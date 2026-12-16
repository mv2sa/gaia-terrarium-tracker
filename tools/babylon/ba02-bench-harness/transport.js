'use strict';

const http = require('node:http');
const net = require('node:net');

function isPrivateRfc1918Ipv4(value) {
  if (typeof value !== 'string' || net.isIP(value) !== 4) return false;
  const parts = value.split('.').map(Number);
  return parts[0] === 10 ||
    (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) ||
    (parts[0] === 192 && parts[1] === 168);
}

// Adapter contract for lib/smart-plug-sync/shelly-client.js:
// request({ address, body, headers, timeoutMs, maxBytes }) -> { status, headers, body }.
function defaultHttpRequest({ address, body, headers, timeoutMs, maxBytes }) {
  if (!isPrivateRfc1918Ipv4(address)) {
    return Promise.reject(Object.assign(new Error('Non-RFC1918 target refused.'), { code: 'address' }));
  }
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: address,
      port: 80,
      path: '/rpc',
      method: 'POST',
      headers: {
        ...headers,
        'content-type': 'application/json',
        'content-length': Buffer.byteLength(body)
      },
      agent: false
    }, res => {
      let size = 0;
      const chunks = [];
      res.on('data', chunk => {
        size += chunk.length;
        if (size > maxBytes) req.destroy(new Error('limit'));
        else chunks.push(chunk);
      });
      res.on('end', () => resolve({
        status: res.statusCode,
        headers: res.headers,
        body: Buffer.concat(chunks).toString('utf8')
      }));
      res.on('error', reject);
    });
    const timer = setTimeout(() => req.destroy(new Error('deadline')), timeoutMs);
    req.on('close', () => clearTimeout(timer));
    req.on('error', reject);
    req.end(body);
  });
}

function summarizeRpcParams(method, params) {
  if (!params || typeof params !== 'object') return null;
  if (method === 'Switch.Set') {
    return {
      id: params.id,
      on: typeof params.on === 'boolean' ? params.on : null,
      ...(params.toggle_after !== undefined ? { toggle_after: params.toggle_after } : {})
    };
  }
  if (method === 'Schedule.Create') {
    const call = Array.isArray(params.calls) ? params.calls[0] : null;
    return {
      enable: params.enable,
      timespec: typeof params.timespec === 'string' ? params.timespec : null,
      on: typeof call?.params?.on === 'boolean' ? call.params.on : null,
      hasGaiaTag: /^gaia[0-9a-f]{16}$/.test(call?.params?.tag || '')
    };
  }
  if (method === 'Schedule.Update') {
    return { id: params.id, enable: params.enable };
  }
  if (method === 'Schedule.Delete') {
    return { id: params.id };
  }
  if (method === 'Switch.GetStatus' || method === 'Switch.GetConfig') {
    return { id: params.id };
  }
  return null;
}

function summarizeRpcResult(method, parsed) {
  const result = parsed?.result;
  if (!result || typeof result !== 'object') return null;
  if (method === 'Schedule.Create' && Number.isSafeInteger(result.id)) {
    return { id: result.id };
  }
  if (method === 'Switch.GetStatus' && typeof result.output === 'boolean') {
    return {
      output: result.output,
      hasTimer: result.timer_started_at != null || result.timer_duration != null
    };
  }
  if (method === 'Switch.Set' && typeof result.was_on === 'boolean') {
    return { was_on: result.was_on };
  }
  if (method === 'Sys.GetStatus') {
    return { timePresent: typeof result.time === 'string', unixtimeFinite: Number.isFinite(result.unixtime) };
  }
  return null;
}

function createInstrumentedTransport({ baseRequest = defaultHttpRequest, redactor } = {}) {
  const trace = [];
  const createdGaiaTags = new Set();
  let seq = 0;
  let deviceInfo = null;

  async function request(args) {
    let frame = null;
    try {
      frame = JSON.parse(args.body);
    } catch (_) {
      frame = null;
    }
    const method = typeof frame?.method === 'string' ? frame.method : 'unknown';
    const authenticated = Boolean(args?.headers?.authorization);
    const paramsSummary = summarizeRpcParams(method, frame?.params);
    if (method === 'Schedule.Create') {
      const tag = frame?.params?.calls?.[0]?.params?.tag;
      if (typeof tag === 'string' && /^gaia[0-9a-f]{16}$/.test(tag)) {
        createdGaiaTags.add(tag);
      }
    }
    let response;
    let transportError = false;
    try {
      response = await baseRequest(args);
    } catch (err) {
      transportError = true;
      trace.push({
        seq: ++seq,
        method,
        authenticated,
        status: null,
        transportError: true,
        paramsSummary,
        resultSummary: null
      });
      throw err;
    }

    let resultSummary = null;
    if (response?.status === 200 && typeof response.body === 'string') {
      try {
        const parsed = JSON.parse(response.body);
        if (method === 'Shelly.GetDeviceInfo' && parsed?.result && typeof parsed.result === 'object') {
          const info = parsed.result;
          // Register all identifying device fields with the redactor immediately so none can leak.
          if (redactor) {
            if (typeof info.id === 'string') redactor.addSensitive(info.id, 'deviceId');
            if (typeof parsed.src === 'string') redactor.addSensitive(parsed.src, 'deviceId');
            if (typeof info.auth_domain === 'string') redactor.addSensitive(info.auth_domain, 'deviceId');
            if (typeof info.mac === 'string') redactor.addSensitive(info.mac, 'mac');
            if (typeof info.sn === 'string') redactor.addSensitive(info.sn, 'serial');
            if (typeof info.serial === 'string') redactor.addSensitive(info.serial, 'serial');
          }
          deviceInfo = Object.freeze({
            model: typeof info.model === 'string' ? info.model : null,
            gen: Number.isInteger(info.gen) ? info.gen : null,
            firmwareVersion: typeof info.ver === 'string' ? info.ver : null,
            firmwareId: typeof info.fw_id === 'string' ? info.fw_id : null,
            authEnabled: info.auth_en === true
          });
        }
        resultSummary = summarizeRpcResult(method, parsed);
      } catch (_) {
        resultSummary = null;
      }
    }

    if (!transportError) {
      trace.push({
        seq: ++seq,
        method,
        authenticated,
        status: response?.status ?? null,
        transportError: false,
        paramsSummary,
        resultSummary
      });
    }
    return response;
  }

  return Object.freeze({
    request,
    getDeviceInfoSnapshot: () => deviceInfo,
    getCreatedGaiaTags: () => new Set(createdGaiaTags),
    getTrace: () => trace.map(entry => ({ ...entry })),
    markTrace: () => trace.length,
    getTraceSince: mark => trace.slice(mark).map(entry => ({ ...entry }))
  });
}

module.exports = {
  isPrivateRfc1918Ipv4,
  defaultHttpRequest,
  createInstrumentedTransport
};
