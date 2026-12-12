'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');

function sha256Hex(bytes) {
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

function parseSessionCookie(setCookieHeader) {
  const values = Array.isArray(setCookieHeader)
    ? setCookieHeader
    : (typeof setCookieHeader === 'string' ? [setCookieHeader] : []);
  for (const raw of values) {
    const first = String(raw || '').split(';')[0].trim();
    if (/^tt_session=[A-Za-z0-9_%._-]+$/.test(first)) {
      return first;
    }
  }
  return null;
}

function rawHttpRequest({ baseUrl, method, urlPath, headers = {}, body = null }) {
  const target = new URL(urlPath, baseUrl);
  return new Promise((resolve, reject) => {
    const req = http.request({
      protocol: target.protocol,
      hostname: target.hostname,
      port: target.port,
      path: `${target.pathname}${target.search}`,
      method,
      headers
    }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(Buffer.from(chunk)));
      res.on('end', () => {
        resolve({
          status: res.statusCode || 0,
          headers: res.headers,
          buffer: Buffer.concat(chunks)
        });
      });
    });
    req.setTimeout(30000, () => {
      req.destroy(new Error(`Loopback HTTP request timed out: ${method} ${urlPath}`));
    });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

function createLoopbackClient(baseUrl, initialCookie = null) {
  let cookie = initialCookie;

  function buildHeaders(extraHeaders = {}) {
    const headers = { ...extraHeaders };
    if (cookie && !headers.Cookie && !headers.cookie) {
      headers.Cookie = cookie;
    }
    return headers;
  }

  function captureCookie(headers) {
    const next = parseSessionCookie(headers['set-cookie']);
    if (next) cookie = next;
  }

  async function requestBuffer(method, urlPath, payload = undefined, extraHeaders = {}) {
    let body = null;
    let allocatedBody = false;
    const headers = buildHeaders(extraHeaders);
    if (payload !== undefined) {
      if (Buffer.isBuffer(payload)) {
        body = payload;
      } else {
        body = Buffer.from(JSON.stringify(payload), 'utf8');
        allocatedBody = true;
        headers['Content-Type'] = headers['Content-Type'] || 'application/json';
      }
      headers['Content-Length'] = String(body.length);
    }
    try {
      const response = await rawHttpRequest({ baseUrl, method, urlPath, headers, body });
      captureCookie(response.headers);
      return response;
    } finally {
      if (allocatedBody && body) body.fill(0);
    }
  }

  async function requestJson(method, urlPath, payload = undefined, extraHeaders = {}) {
    const response = await requestBuffer(method, urlPath, payload, extraHeaders);
    const rawText = response.buffer.toString('utf8');
    let parsed = null;
    if (rawText.length > 0) {
      try {
        parsed = JSON.parse(rawText);
      } catch (_) {
        parsed = null;
      }
    }
    return {
      status: response.status,
      headers: response.headers,
      body: parsed,
      rawText
    };
  }

  async function uploadMultipart(urlPath, fieldName, filename, buffer) {
    const boundary = `----GaiaBwC18Boundary${crypto.randomBytes(8).toString('hex')}`;
    const safeName = String(filename).replace(/["\r\n]/g, '_');
    const head = Buffer.from(
      `--${boundary}\r\n` +
      `Content-Disposition: form-data; name="${fieldName}"; filename="${safeName}"\r\n` +
      'Content-Type: application/zip\r\n\r\n',
      'utf8'
    );
    const tail = Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8');
    const body = Buffer.concat([head, buffer, tail]);
    return requestJson('POST', urlPath, body, {
      'Content-Type': `multipart/form-data; boundary=${boundary}`
    });
  }

  return {
    baseUrl,
    getCookie: () => cookie,
    requestBuffer,
    requestJson,
    uploadMultipart
  };
}

async function setupFreshOwner(baseUrl, notesDir, credentials) {
  const tokenPath = path.join(notesDir, 'setup-token.txt');
  const setupToken = fs.readFileSync(tokenPath, 'utf8').trim();
  const client = createLoopbackClient(baseUrl);
  const res = await client.requestJson('POST', '/api/auth/setup', {
    setupToken,
    username: credentials.username,
    email: credentials.email,
    password: credentials.password,
    confirmPassword: credentials.password
  });
  if (res.status !== 200 || !client.getCookie()) {
    throw new Error(`Owner setup failed (${res.status}): ${res.rawText}`);
  }
  return { client, user: res.body?.user || null };
}

async function loginOwner(baseUrl, credentials) {
  const client = createLoopbackClient(baseUrl);
  const res = await client.requestJson('POST', '/api/auth/login', {
    email: credentials.email || credentials.username,
    password: credentials.password
  });
  return { status: res.status, body: res.body, rawText: res.rawText, client };
}

async function confirmBackupKeyAction(client, password, request) {
  const res = await client.requestJson('POST', '/api/backup/keys/confirm', { request, password });
  if (res.status !== 200 || typeof res.body?.grant !== 'string' || !res.body.grant) {
    throw new Error(`Backup key confirmation failed (${res.status}): ${res.rawText}`);
  }
  return res.body.grant;
}

async function operateBackupKey(client, password, request) {
  const grant = await confirmBackupKeyAction(client, password, request);
  const res = await client.requestJson('POST', '/api/backup/keys/operations', { request, grant });
  if (res.status !== 200) {
    throw new Error(`Backup key operation ${request.type} failed (${res.status}): ${res.rawText}`);
  }
  return res.body;
}

async function downloadRecoveryKey(client, password, binding, exportId, expectedRevision) {
  const request = {
    opId: crypto.randomUUID(),
    expectedRevision,
    type: 'DOWNLOAD_RECOVERY',
    binding
  };
  const grant = await confirmBackupKeyAction(client, password, request);
  const res = await client.requestBuffer('POST', `/api/backup/keys/exports/${exportId}/download`, {
    request,
    grant
  });
  if (res.status !== 200 || res.buffer.length === 0 || res.buffer.length > 8 * 1024) {
    throw new Error(`Recovery key download failed (${res.status})`);
  }
  return res.buffer;
}

async function runExportJob(client, exportBody) {
  const createRes = await client.requestJson('POST', '/api/backup/export/jobs', exportBody);
  const jobId = createRes.body?.job_id || createRes.body?.id;
  if (createRes.status !== 202 || !jobId) {
    throw new Error(`Export job creation failed (${createRes.status}): ${createRes.rawText}`);
  }
  let settled = null;
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const statusRes = await client.requestJson('GET', `/api/backup/export/jobs/${jobId}`);
    if (statusRes.status === 200 && ['ready', 'failed'].includes(statusRes.body?.status)) {
      settled = statusRes.body;
      break;
    }
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  if (!settled || settled.status !== 'ready') {
    throw new Error(`Export job ${jobId} did not succeed: ${JSON.stringify(settled)}`);
  }
  const downloadRes = await client.requestBuffer('GET', `/api/backup/export/jobs/${jobId}/download`);
  if (downloadRes.status !== 200 || downloadRes.buffer.length === 0) {
    throw new Error(`Export download failed (${downloadRes.status})`);
  }
  const headerHash = downloadRes.headers['x-backup-sha256'];
  const actualHash = sha256Hex(downloadRes.buffer);
  if (headerHash && headerHash !== actualHash) {
    throw new Error(`Export download SHA-256 mismatch: header=${headerHash} actual=${actualHash}`);
  }
  return { job: settled, buffer: downloadRes.buffer, sha256: actualHash };
}

async function uploadRestoreArchive(client, filename, buffer) {
  const res = await client.uploadMultipart('/api/backup/restore/jobs', 'archive', filename, buffer);
  if (res.status !== 201 || !res.body?.id || !res.body?.sha256) {
    throw new Error(`Restore upload failed (${res.status}): ${res.rawText}`);
  }
  return res.body;
}

async function previewRestoreJob(client, jobId, body = {}) {
  return client.requestJson('POST', `/api/backup/restore/jobs/${jobId}/preview`, body);
}

async function applyRestoreJob(client, jobId, body) {
  return client.requestJson('POST', `/api/backup/restore/jobs/${jobId}/apply`, body);
}

async function abortRestoreJob(client, jobId) {
  return client.requestJson('POST', `/api/backup/restore/jobs/${jobId}/abort`, {});
}

module.exports = {
  sha256Hex,
  createLoopbackClient,
  setupFreshOwner,
  loginOwner,
  confirmBackupKeyAction,
  operateBackupKey,
  downloadRecoveryKey,
  runExportJob,
  uploadRestoreArchive,
  previewRestoreJob,
  applyRestoreJob,
  abortRestoreJob
};
