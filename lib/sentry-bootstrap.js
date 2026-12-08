'use strict';

const http = require('node:http');
const https = require('node:https');
const path = require('path');
const { redactDiagnosticsLog, redactKnownValue } = require('./diagnostics-redaction');

let activeSentry = null;
const activeTransportRequests = new Set();

function createAbortableHttpModule(urlString, trackedRequests) {
  const isHttps = String(urlString || '').startsWith('https:');
  const nativeMod = isHttps ? https : http;
  return {
    request(reqOptions, cb) {
      const req = nativeMod.request(reqOptions, cb);
      trackedRequests.add(req);
      const release = () => trackedRequests.delete(req);
      req.once('close', release);
      req.once('error', release);
      return req;
    }
  };
}

function destroyActiveTransportRequests(trackedRequests = activeTransportRequests) {
  for (const req of [...trackedRequests]) {
    try { req.destroy(); } catch (_err) { /* best effort */ }
    trackedRequests.delete(req);
  }
}
const sensitiveHeaders = /^(authorization|cookie|set-cookie|x-forwarded-for|x-real-ip|forwarded|host|proxy-authorization)$/i;
const sensitiveBreadcrumb = /^(cookie|cookies|authorization|body|data|query_string|x-forwarded-for|host)$/i;
const sensitiveLog = /^(cookie|cookies|authorization|body|data|query_string|x-forwarded-for|x-real-ip|forwarded|host|set-cookie|proxy-authorization|(client|server)\.address|network\.(local|peer)\.address|http\.(request|response)\.header\..+)$/i;
const sensitiveSpan = /^(http\.request\.header\..+|http\.response\.header\.(set-cookie|authorization)|(client|server)\.address|network\.(local|peer)\.address|user_agent\.original|url\.query|db\.statement|.*query[_\-.]?(params|parameters|string))$/i;

function scrubString(value, options) {
  const withoutDsn = redactKnownValue(value, options.dsn);
  return redactDiagnosticsLog(redactKnownValue(withoutDsn, options.appRoot, '<APP_ROOT>'), options)
    .replace(/\b[a-z0-9-]+(?:\.[a-z0-9-]+)*\.ts\.net\b/gi, '<TAILSCALE_HOST>')
    .replace(/\b(?:f[cd][0-9a-f]{2}|fe[89ab][0-9a-f]):[0-9a-f:]+\b/gi, '<PRIVATE_IP>');
}

function scrubUrlPath(value, options) {
  try {
    return scrubString(new URL(value).pathname, options);
  } catch (_err) {
    return scrubString(value, options);
  }
}

function scrubDeep(value, options, seen = new WeakSet(), depth = 0, sensitiveKeys = null) {
  if (typeof value === 'string') return scrubString(value, options);
  if (!value || typeof value !== 'object') return value;
  if (seen.has(value) || depth >= 20) return '[REDACTED]';
  seen.add(value);
  for (const key of Object.keys(value)) {
    if (sensitiveKeys && sensitiveKeys.test(key)) delete value[key];
    else value[key] = scrubDeep(value[key], options, seen, depth + 1, sensitiveKeys);
  }
  seen.delete(value);
  return value;
}

function scrubSentryBreadcrumb(breadcrumb, options = {}) {
  if (!breadcrumb || typeof breadcrumb !== 'object') return breadcrumb;
  if (typeof breadcrumb.message === 'string') breadcrumb.message = scrubString(breadcrumb.message, options);
  if (breadcrumb.data && typeof breadcrumb.data === 'object') {
    breadcrumb.data = scrubDeep(breadcrumb.data, options, new WeakSet(), 0, sensitiveBreadcrumb);
  }
  return breadcrumb;
}

function scrubSentrySpan(span, options = {}) {
  if (!span || typeof span !== 'object') return span;
  for (const key of ['name', 'description']) {
    if (typeof span[key] === 'string') span[key] = scrubString(span[key], options);
  }
  for (const key of ['attributes', 'data']) {
    const attributes = span[key];
    if (!attributes || typeof attributes !== 'object') continue;
    if (typeof attributes['url.full'] === 'string') {
      attributes['url.full'] = scrubUrlPath(attributes['url.full'], options);
    }
    span[key] = scrubDeep(attributes, options, new WeakSet(), 0, sensitiveSpan);
  }
  return span;
}

function scrubSentryLog(log, options = {}) {
  if (!log || typeof log !== 'object') return log;
  if (typeof log.body === 'string') log.body = scrubString(log.body, options);
  if (typeof log.message === 'string') log.message = scrubString(log.message, options);
  if (log.attributes && typeof log.attributes === 'object') {
    log.attributes = scrubDeep(log.attributes, options, new WeakSet(), 0, sensitiveLog);
  }
  return log;
}

function scrubSentryEvent(event, options = {}) {
  if (!event || typeof event !== 'object') return event;
  delete event.user;
  delete event.server_name;
  if (event.request) {
    for (const key of ['data', 'cookies', 'query_string', 'env']) delete event.request[key];
    if (typeof event.request.url === 'string') event.request.url = scrubUrlPath(event.request.url, options);
    if (event.request.headers && typeof event.request.headers === 'object') {
      event.request.headers = scrubDeep(event.request.headers, options, new WeakSet(), 0, sensitiveHeaders);
    }
  }
  if (typeof event.message === 'string') event.message = scrubString(event.message, options);
  if (event.exception?.values) {
    for (const exception of event.exception.values) {
      if (typeof exception.value === 'string') exception.value = scrubString(exception.value, options);
      for (const frame of exception.stacktrace?.frames || []) {
        for (const key of ['context_line', 'pre_context', 'post_context']) delete frame[key];
        for (const key of ['filename', 'abs_path']) {
          if (frame[key]) frame[key] = scrubDeep(frame[key], options);
        }
      }
    }
  }
  if (Array.isArray(event.breadcrumbs)) event.breadcrumbs = event.breadcrumbs.map(b => scrubSentryBreadcrumb(b, options));
  for (const key of ['tags', 'extra', 'contexts']) {
    if (event[key]) event[key] = scrubDeep(event[key], options);
  }
  return event;
}

function parseTracesSampleRate(raw) {
  const rate = raw == null || String(raw).trim() === '' ? 0.2 : Number(raw);
  return Number.isFinite(rate) ? Math.max(0, Math.min(1, rate)) : 0.2;
}

function isRestoredMode(env) {
  return Boolean(env.GAIA_RESTORED_JOB);
}

function matchesNoProxyHost(hostname, entry) {
  const raw = String(entry || '').trim().toLowerCase();
  if (!raw || raw.includes('/') || raw.includes('*')) return false;
  const target = raw.startsWith('.') ? raw.slice(1) : raw;
  if (!target || target.includes(':')) return false;
  const host = String(hostname || '').toLowerCase();
  return host === target || host.endsWith(`.${target}`);
}

function hasUnsupportedProxy(env) {
  let dsnUrl;
  try { dsnUrl = new URL(String(env.SENTRY_DSN || '').trim()); } catch (_err) { return false; }
  const isHttps = dsnUrl.protocol === 'https:';
  const proxy = (isHttps ? (env.https_proxy || env.HTTPS_PROXY) : '') || env.http_proxy || env.HTTP_PROXY;
  if (!proxy || !String(proxy).trim()) return false;
  const noProxy = String(env.no_proxy || env.NO_PROXY || '').split(',').map(v => v.trim()).filter(Boolean);
  if (noProxy.some(exemption => matchesNoProxyHost(dsnUrl.hostname, exemption))) return false;
  return true;
}

function sanitizePublicSentryDsn(raw) {
  try {
    const url = new URL(String(raw || '').trim());
    if (!['http:', 'https:'].includes(url.protocol) || !url.username || url.password || !url.hostname || url.pathname === '/') return null;
    url.search = '';
    url.hash = '';
    return url.href;
  } catch (_err) {
    return null;
  }
}

function resolveBrowserSentryConfig(env = process.env, { allowInTest = false } = {}) {
  if (isRestoredMode(env) || env.SENTRY_BROWSER_ENABLED === '0' || (!allowInTest && env.JEST_WORKER_ID)) return { enabled: false };
  const dsn = sanitizePublicSentryDsn(env.SENTRY_BROWSER_DSN || env.SENTRY_DSN);
  if (!dsn) return { enabled: false };
  return { enabled: true, dsn, environment: env.SENTRY_ENVIRONMENT || env.NODE_ENV || 'production',
    release: env.IMAGE_VERSION || env.IMAGE_REVISION || null,
    tracesSampleRate: parseTracesSampleRate(env.SENTRY_TRACES_SAMPLE_RATE) };
}

function buildSentryOptions({ env = process.env, transport } = {}) {
  const redactionOptions = {
    notesDir: env.NOTES_DIR, timelapseDir: env.TIMELAPSE_DIR,
    timelapseHostDir: env.TIMELAPSE_HOST_DIR, publicDir: env.PUBLIC_DIR,
    appRoot: path.resolve(__dirname, '..'), dsn: env.SENTRY_DSN
  };
  return {
    dsn: env.SENTRY_DSN,
    environment: env.SENTRY_ENVIRONMENT || env.NODE_ENV || 'production',
    release: env.IMAGE_VERSION || env.IMAGE_REVISION || undefined,
    tracesSampleRate: parseTracesSampleRate(env.SENTRY_TRACES_SAMPLE_RATE),
    enableLogs: true,
    includeServerName: false,
    transport: transportOptions => {
      const resolvedOptions = transport ? transportOptions : {
        ...transportOptions,
        keepAlive: false,
        proxy: false,
        httpModule: createAbortableHttpModule(transportOptions.url, activeTransportRequests)
      };
      const inner = (transport || require('@sentry/node').makeNodeTransport)(resolvedOptions);
      return {
        ...inner,
        send(envelope) {
          if (typeof envelope[0]?.trace?.transaction === 'string') {
            envelope[0].trace.transaction = scrubString(envelope[0].trace.transaction, redactionOptions);
          }
          return inner.send(envelope);
        }
      };
    },
    dataCollection: {
      userInfo: false, cookies: false,
      httpHeaders: { request: { allow: ['content-type', 'accept'] }, response: { allow: ['content-type', 'cache-control'] } },
      httpBodies: [], urlQueryParams: false, graphQL: { document: false, variables: false },
      genAI: { inputs: false, outputs: false }, mcp: { inputs: false, outputs: false },
      databaseQueryData: false, queues: false, stackFrameVariables: false, frameContextLines: 5
    },
    beforeSend: event => scrubSentryEvent(event, redactionOptions),
    beforeSendSpan: span => scrubSentrySpan(span, redactionOptions),
    beforeBreadcrumb: breadcrumb => scrubSentryBreadcrumb(breadcrumb, redactionOptions),
    beforeSendLog: log => scrubSentryLog(log, redactionOptions)
  };
}

function initializeSentry({ env = process.env, sentryImpl, allowInTest = false } = {}) {
  if (isRestoredMode(env) || env.TERRARIUM_HELPERS_ONLY === '1' || !env.SENTRY_DSN ||
      !String(env.SENTRY_DSN).trim() || hasUnsupportedProxy(env) || (!allowInTest && env.JEST_WORKER_ID)) return null;
  if (activeSentry && !sentryImpl) return activeSentry;
  try {
    const sentry = sentryImpl || require('@sentry/node');
    sentry.init(buildSentryOptions({ env }));
    activeSentry = sentry;
    return sentry;
  } catch (_err) {
    activeSentry = null;
    return null;
  }
}

function getSentry() {
  return activeSentry;
}

function createSentryDiagnosticsSink(sentry = getSentry()) {
  if (!sentry?.logger) return null;
  return (level, scope, message) => {
    try {
      if (level === 'warn') sentry.logger.warn(message, { scope });
      if (level === 'error') sentry.logger.error(message, { scope });
    } catch (_err) {
      // Observability must never interfere with application logging.
    }
  };
}

async function closeSentry(timeoutMs = 1500) {
  if (!activeSentry) return true;
  const sentry = activeSentry;
  let timer;
  try {
    return await Promise.race([sentry.close(timeoutMs), new Promise(resolve => {
      timer = setTimeout(() => resolve(false), timeoutMs);
      timer.unref();
    })]);
  } catch (_err) {
    return false;
  } finally {
    clearTimeout(timer);
    destroyActiveTransportRequests();
    if (activeSentry === sentry) activeSentry = null;
  }
}

function createMonitoredCronRunner(task, { monitorSlug, schedule, sentry = getSentry() }) {
  return async (...args) => {
    let checkInId;
    try { checkInId = sentry?.captureCheckIn({ monitorSlug, status: 'in_progress' }, { schedule: { type: 'crontab', value: schedule } }); } catch (_err) { /* best effort */ }
    try {
      const result = await task(...args);
      try { sentry?.captureCheckIn({ checkInId, monitorSlug, status: 'ok' }); } catch (_err) { /* best effort */ }
      return result;
    } catch (error) {
      try { sentry?.captureCheckIn({ checkInId, monitorSlug, status: 'error' }); } catch (_err) { /* best effort */ }
      throw error;
    }
  };
}

module.exports = { buildSentryOptions, scrubSentryEvent, scrubSentrySpan, scrubSentryBreadcrumb, scrubSentryLog,
  initializeSentry, getSentry, closeSentry, createMonitoredCronRunner, createSentryDiagnosticsSink, resolveBrowserSentryConfig };
