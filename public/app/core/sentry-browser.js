export function scrubBrowserString(value) {
  return value
    .replace(/https:\/\/[^\s/@]+@(?:sentry\.io|[a-z0-9.-]*ingest[a-z0-9.-]*\.sentry\.io)\/[^\s"'<>]+/gi, '[Filtered]')
    .replace(/\b(?:sntryu_|sntrys_)[\w.-]+/gi, '[Filtered]')
    .replace(/\b(?:Sentry-)?Bearer\s+[^\s,;]+/gi, 'Bearer [Filtered]')
    .replace(/\b(password|token|secret)=([^&\s]+)/gi, '$1=[Filtered]')
    .replace(/\b(?:10|127)\.\d{1,3}\.\d{1,3}\.\d{1,3}\b|\b172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}\b|\b192\.168\.\d{1,3}\.\d{1,3}\b|\b100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d{1,3}\.\d{1,3}\b/gi, '[Filtered]')
    .replace(/\b[\w-]+(?:\.[\w-]+)*\.local\b/gi, '[Filtered]')
    .replace(/\b[a-z0-9-]+(?:\.[a-z0-9-]+)*\.ts\.net\b/gi, '[Filtered]')
    .replace(/\b(?:f[cd][0-9a-f]{2}|fe[89ab][0-9a-f]):[0-9a-f:]+\b/gi, '[Filtered]')
    .replace(/(https?:\/\/[^\s#"'<>?]+|\/[^\s#"'<>?]+)\?[^\s#"'<>]*/g, '$1');
}

const sensitive = /^(?:user|cookies?|authorization|x-forwarded-for|host|query_string|password|token|secret)$/i;

function scrub(value, seen = new WeakSet()) {
  if (typeof value === 'string') return scrubBrowserString(value);
  if (!value || typeof value !== 'object') return value;
  if (seen.has(value)) return '[Circular]';
  seen.add(value);
  try {
    if (Array.isArray(value)) return value.map(item => scrub(item, seen));
    return Object.fromEntries(Object.entries(value)
      .filter(([key]) => !sensitive.test(key))
      .map(([key, item]) => [key, scrub(item, seen)]));
  } finally {
    seen.delete(value);
  }
}

export function scrubBrowserEvent(event) {
  const result = scrub(event);
  if (result?.request) {
    delete result.request.data;
    if (typeof event?.request?.url === 'string') {
      try { result.request.url = scrubBrowserString(new URL(event.request.url).pathname); } catch { /* keep scrubbed */ }
    }
  }
  return result;
}

const sensitiveSpanAttribute = /^(http\.request\.header\..+|http\.response\.header\.(set-cookie|authorization)|(client|server)\.address|network\.(local|peer)\.address|user_agent\.original|url\.query|db\.statement|.*query[_\-.]?(params|parameters|string))$/i;

function scrubSpanAttributes(attributes) {
  if (!attributes || typeof attributes !== 'object' || Array.isArray(attributes)) return scrub(attributes);
  return Object.fromEntries(Object.entries(attributes)
    .filter(([key]) => !sensitiveSpanAttribute.test(key))
    .map(([key, value]) => {
      if (key.toLowerCase() === 'url.full' && typeof value === 'string') {
        try {
          return [key, scrubBrowserString(new URL(value).pathname)];
        } catch {
          return [key, scrubBrowserString(value)];
        }
      }
      return [key, scrub(value)];
    }));
}

export function scrubBrowserSpan(span) {
  if (!span || typeof span !== 'object') return scrub(span);
  const result = scrub(span);
  for (const key of ['attributes', 'data']) {
    if (key in span) result[key] = scrubSpanAttributes(span[key]);
  }
  return result;
}
export function scrubBrowserBreadcrumb(breadcrumb) { return scrub(breadcrumb); }

export function buildBrowserSentryOptions(config, { origin, sentry } = {}) {
  const rate = Number(config.tracesSampleRate);
  return {
    dsn: config.dsn,
    environment: config.environment || 'production',
    release: config.release || undefined,
    tracesSampleRate: config.tracesSampleRate == null || !Number.isFinite(rate) ? 0.2 : Math.max(0, Math.min(1, rate)),
    integrations: [sentry.browserTracingIntegration()],
    tracePropagationTargets: [origin, /^\//].filter(Boolean),
    dataCollection: {
      userInfo: false, cookies: false, httpHeaders: false, httpBodies: [], urlQueryParams: false,
      graphQL: { document: false, variables: false }, genAI: { inputs: false, outputs: false },
      mcp: { inputs: false, outputs: false }, databaseQueryData: false, queues: false,
      stackFrameVariables: false, frameContextLines: 5
    },
    beforeSend: scrubBrowserEvent,
    beforeSendSpan: scrubBrowserSpan,
    beforeBreadcrumb: scrubBrowserBreadcrumb
  };
}

export async function initBrowserSentry({
  fetchImpl = globalThis.fetch,
  loadSdk = () => import('../../vendor/sentry-browser.esm.min.js'),
  locationObj = globalThis.location
} = {}) {
  try {
    const res = await fetchImpl('/api/diagnostics/client-telemetry', { credentials: 'same-origin', cache: 'no-store' });
    if (!res.ok) return { enabled: false };
    const config = await res.json();
    if (!config?.enabled || !config?.dsn) return { enabled: false };
    const sentry = await loadSdk();
    sentry.init(buildBrowserSentryOptions(config, { origin: locationObj?.origin, sentry }));
    return { enabled: true };
  } catch {
    return { enabled: false };
  }
}
