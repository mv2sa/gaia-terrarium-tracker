'use strict';

const http = require('http');
const { Worker } = require('worker_threads');
const { DEFAULT_TERRARIUM_ID } = require('./report-liveness-v10');

const SAMPLER_SOURCE = `
'use strict';
const { parentPort, workerData } = require('node:worker_threads');
const http = require('node:http');
const { performance } = require('node:perf_hooks');
const startedAt = performance.now();
let postIssuedAt = null;
let stopped = false;
let finished = false;
let inFlight = false;
let requestTimer = null;
let nextTimer = null;
let activeRequest = null;
const samples = [];
function finish() {
  if (finished) return;
  finished = true;
  parentPort.postMessage({ type: 'done' });
  parentPort.close();
}
function scheduleNext() {
  if (stopped) return finish();
  nextTimer = setTimeout(poll, workerData.intervalMs);
}
function record(result, requestStartedAt) {
  const receivedAt = performance.now();
  const sample = {
    tMs: Number((receivedAt - startedAt).toFixed(1)),
    postMs: postIssuedAt === null ? null : Number((receivedAt - postIssuedAt).toFixed(1)),
    requestPostMs: postIssuedAt === null ? null : Number((requestStartedAt - postIssuedAt).toFixed(1)),
    requestMs: Number((receivedAt - requestStartedAt).toFixed(1)),
    ...result
  };
  samples.push(sample);
  parentPort.postMessage({ type: 'sample', sample });
}
function poll() {
  if (stopped) return finish();
  inFlight = true;
  const requestStartedAt = performance.now();
  let settled = false;
  function complete(result) {
    if (settled) return;
    settled = true;
    if (requestTimer) clearTimeout(requestTimer);
    requestTimer = null;
    activeRequest = null;
    inFlight = false;
    if (!stopped) record(result, requestStartedAt);
    scheduleNext();
  }
  requestTimer = setTimeout(() => {
    const request = activeRequest;
    complete({ error: 'timeout' });
    if (request) request.destroy();
  }, workerData.deadlineMs);
  const request = http.get(workerData.url, { agent: false }, response => {
    let body = '';
    let byteCount = 0;
    response.setEncoding('utf8');
    response.on('data', chunk => {
      byteCount += Buffer.byteLength(chunk, 'utf8');
      if (byteCount > 16384) {
        response.destroy();
        complete({ error: 'oversize', statusCode: response.statusCode });
        return;
      }
      body += chunk;
    });
    response.on('end', () => {
      let value;
      try { value = JSON.parse(body); }
      catch (_) { complete({ error: 'invalid_json', statusCode: response.statusCode }); return; }
      const valid = value?.contract_version === 'keeper-report-progress-v2'
        && value?.scope?.id === workerData.scopeId && (value.scope.kind === 'enclosure' || value.scope.kind === 'reference')
        && value.report_id === workerData.reportId;
      complete({
        statusCode: response.statusCode,
        valid,
        status: value?.status ?? null,
        stage: value?.stage ?? null,
        pct: typeof value?.pct === 'number' && Number.isFinite(value.pct) ? value.pct : null,
        cursorDate: typeof value?.cursor_date === 'string' ? value.cursor_date : null,
        completedUnits: Number.isFinite(value?.completed_units) ? value.completed_units : null,
        totalUnits: Number.isFinite(value?.total_units) ? value.total_units : null
      });
    });
    response.on('error', () => complete({ error: 'response_error', statusCode: response.statusCode }));
  });
  activeRequest = request;
  request.on('error', error => complete({ error: error.code || 'request_error' }));
}
parentPort.on('message', message => {
  if (message?.type === 'post-issued') {
    postIssuedAt = performance.now();
    parentPort.postMessage({ type: 'post-marked' });
  } else if (message?.type === 'stop') {
    stopped = true;
    if (nextTimer) clearTimeout(nextTimer);
    if (!inFlight) finish();
  }
});
parentPort.postMessage({ type: 'ready' });
poll();
`;

function createProgressSampler({ url, scopeId, reportId, intervalMs = 1000, deadlineMs = 2000 }) {
  let resolveReady;
  let resolvePostMarked;
  let resolveDone;
  let rejectFailure;
  const samples = [];
  const ready = new Promise((resolve, reject) => { resolveReady = resolve; rejectFailure = reject; });
  const postMarked = new Promise((resolve, reject) => { resolvePostMarked = resolve; rejectFailure = reject; });
  const done = new Promise((resolve, reject) => { resolveDone = resolve; rejectFailure = reject; });
  const worker = new Worker(SAMPLER_SOURCE, {
    eval: true,
    workerData: { url, scopeId, reportId, intervalMs, deadlineMs }
  });
  worker.on('message', message => {
    if (message?.type === 'ready') resolveReady();
    else if (message?.type === 'post-marked') resolvePostMarked();
    else if (message?.type === 'sample') samples.push(message.sample);
    else if (message?.type === 'done') resolveDone(samples);
  });
  let isTerminating = false;
  worker.on('error', rejectFailure);
  worker.on('exit', code => {
    if (!isTerminating && code !== 0) {
      rejectFailure(new Error(`Progress sampler worker exited with code ${code}.`));
    }
  });
  return {
    ready,
    markPostIssued() { worker.postMessage({ type: 'post-issued' }); return postMarked; },
    async stop() { worker.postMessage({ type: 'stop' }); return done; },
    terminate() {
      isTerminating = true;
      return worker.terminate();
    }
  };
}

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', reject);
      resolve(`http://127.0.0.1:${server.address().port}`);
    });
  });
}

function reportUrl(baseURL, route, reportIdOrOptions = null) {
  let terrariumId = DEFAULT_TERRARIUM_ID;
  let reportId = null;
  if (typeof reportIdOrOptions === 'string') {
    reportId = reportIdOrOptions;
  } else if (reportIdOrOptions && typeof reportIdOrOptions === 'object') {
    terrariumId = reportIdOrOptions.terrariumId || DEFAULT_TERRARIUM_ID;
    reportId = reportIdOrOptions.reportId || null;
  }
  const query = new URLSearchParams({ terrarium: terrariumId });
  if (reportId) query.set('reportId', reportId);
  return `${baseURL}${route}?${query}`;
}

function postUrl(baseURL, reportIdOrOptions = null) {
  let terrariumId = DEFAULT_TERRARIUM_ID;
  let reportId = null;
  let timeframe = '30';
  let extraParams = {};
  if (typeof reportIdOrOptions === 'string') {
    reportId = reportIdOrOptions;
  } else if (reportIdOrOptions && typeof reportIdOrOptions === 'object') {
    terrariumId = reportIdOrOptions.terrariumId || DEFAULT_TERRARIUM_ID;
    reportId = reportIdOrOptions.reportId || null;
    timeframe = reportIdOrOptions.timeframe || '30';
    extraParams = reportIdOrOptions.extraParams || {};
  }
  const query = new URLSearchParams({ terrarium: terrariumId, timeframe, ...extraParams });
  if (reportId) query.set('reportId', reportId);
  return `${baseURL}/api/reports?${query}`;
}

function postReport(baseURL, reportIdOrOptions = null) {
  const targetUrl = new URL(postUrl(baseURL, reportIdOrOptions));
  return new Promise((resolve, reject) => {
    const req = http.request(targetUrl, { method: 'POST', agent: false }, res => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', chunk => { body += chunk; });
      res.on('end', () => {
        resolve({
          status: res.statusCode,
          headers: res.headers,
          async json() {
            return JSON.parse(body);
          },
          async text() {
            return body;
          }
        });
      });
    });
    req.on('error', reject);
    req.end();
  });
}

function resetMetrics(metrics) {
  for (const key of Object.keys(metrics)) metrics[key] = 0;
}

module.exports = {
  createProgressSampler,
  listen,
  reportUrl,
  postUrl,
  postReport,
  resetMetrics
};
