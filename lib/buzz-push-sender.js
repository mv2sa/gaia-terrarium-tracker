'use strict';

const dns = require('node:dns');
const https = require('node:https');
const { signVapidJwt, resolveVapidSubject } = require('./buzz-push-vapid');
const { isBlockedIp, validatePushEndpoint } = require('./buzz-push-validation');

const PUSH_TIMEOUT_MS = 10_000;
const PUSH_TTL_SECONDS = 3600;
const PUSH_CONCURRENCY = 4;

function defaultResolveHost(hostname) {
  return dns.promises.lookup(hostname, { all: true, verbatim: true });
}

// Keep the original hostname for TLS and Host, but never resolve it again at connect time.
function pinnedPost(url, { method, signal, headers }, addresses) {
  return new Promise((resolve, reject) => {
    const request = https.request(url, {
      method, signal, headers, agent: false,
      lookup: (_name, options, done) => {
        if (options.all) done(null, addresses);
        else done(null, addresses[0].address, addresses[0].family);
      }
    }, response => {
      response.destroy();
      resolve({ status: response.statusCode });
    });
    request.once('error', reject);
    request.end();
  });
}

function classifyStatus(status) {
  if (status >= 200 && status < 300) return { ok: true, status, category: null };
  if (status === 404 || status === 410) return { ok: false, gone: true, status, category: 'gone' };
  if (status === 429) return { ok: false, status, category: 'http_429' };
  if (status >= 400 && status < 500) return { ok: false, status, category: 'http_4xx' };
  return { ok: false, status, category: 'http_5xx' };
}

function createBuzzPushSender({
  fetchImpl = pinnedPost,
  resolveHost = defaultResolveHost,
  subject,
  now = Date.now,
  logger = console,
  timeoutMs = PUSH_TIMEOUT_MS,
  concurrency = PUSH_CONCURRENCY,
  setTimeoutFn = setTimeout,
  clearTimeoutFn = clearTimeout
} = {}) {
  const vapidSubject = resolveVapidSubject(subject);
  const workerLimit = Number.isInteger(concurrency) && concurrency > 0 ? Math.min(concurrency, 8) : PUSH_CONCURRENCY;
  const requestTimeoutMs = Number.isInteger(timeoutMs) && timeoutMs > 0 ? timeoutMs : PUSH_TIMEOUT_MS;
  let lastFailureKey = null;

  function resetLogState() {
    lastFailureKey = null;
  }

  async function hostResolvesPublicOnly(hostname, signal) {
    let onAbort;
    try {
      const lookupPromise = Promise.resolve().then(() => resolveHost(hostname));
      lookupPromise.catch(() => {});
      const abortPromise = new Promise((_resolve, reject) => {
        onAbort = () => reject(Object.assign(new Error('Aborted'), { code: 'BUZZ_PUSH_ABORTED' }));
        signal.addEventListener('abort', onAbort, { once: true });
      });
      const addresses = await Promise.race([lookupPromise, abortPromise]);
      if (!Array.isArray(addresses) || addresses.length === 0) return { ok: false, aborted: false };
      const allPublic = addresses.every(entry => typeof entry?.address === 'string' && !isBlockedIp(entry.address));
      return { ok: allPublic, aborted: false, addresses };
    } catch (error) {
      if (error?.code === 'BUZZ_PUSH_ABORTED' || signal.aborted) {
        return { ok: false, aborted: true };
      }
      return { ok: false, aborted: false };
    } finally {
      signal.removeEventListener('abort', onAbort);
    }
  }

  async function sendOne(subscription, vapid, { signal, canSend, onGone } = {}) {
    if (signal?.aborted || (canSend && !canSend(subscription))) {
      return { ok: false, skipped: true, category: 'aborted' };
    }
    const parsed = validatePushEndpoint(subscription?.endpoint);
    if (!parsed) return { ok: false, category: 'endpoint_rejected' };
    const controller = new AbortController();
    let timedOut = false;
    const onParentAbort = () => controller.abort();
    signal?.addEventListener('abort', onParentAbort, { once: true });
    const timer = setTimeoutFn(() => {
      timedOut = true;
      controller.abort();
    }, requestTimeoutMs);
    timer?.unref?.();
    try {
      // Single deadline covers both DNS resolution and outbound HTTP delivery.
      const resolved = await hostResolvesPublicOnly(parsed.hostname, controller.signal);
      if (resolved.aborted) {
        if (signal?.aborted) return { ok: false, skipped: true, category: 'aborted' };
        return { ok: false, category: 'timeout' };
      }
      if (!resolved.ok) return { ok: false, category: 'endpoint_rejected' };
      if (signal?.aborted || (canSend && !canSend(subscription))) {
        return { ok: false, skipped: true, category: 'aborted' };
      }
      if (typeof fetchImpl !== 'function') return { ok: false, category: 'network' };
      const { authorization } = signVapidJwt({
        audience: parsed.origin,
        subject: vapidSubject,
        privateKey: vapid.privateKey,
        publicKey: vapid.publicKey,
        nowMs: now()
      });
      // Strictly payloadless RFC 8030 tickle push: zero enclosure names, readings, notes, or secrets.
      const response = await fetchImpl(parsed.href, {
        method: 'POST',
        redirect: 'error',
        signal: controller.signal,
        headers: {
          Authorization: authorization,
          TTL: String(PUSH_TTL_SECONDS),
          Urgency: 'high',
          'Content-Length': '0'
        }
      }, resolved.addresses);
      const result = classifyStatus(Number(response?.status));
      if (result.gone) onGone?.(subscription.endpointHash);
      response?.body?.cancel?.().catch(() => {});
      return result;
    } catch {
      if (signal?.aborted) return { ok: false, skipped: true, category: 'aborted' };
      return { ok: false, category: timedOut ? 'timeout' : 'network' };
    } finally {
      clearTimeoutFn(timer);
      signal?.removeEventListener('abort', onParentAbort);
    }
  }

  async function sendBatch(subscriptions, vapid, { signal, canSend, onGone } = {}) {
    const items = Array.isArray(subscriptions) ? subscriptions : [];
    if (items.length === 0) {
      return { sent: 0, failed: 0, skipped: 0, goneIds: [], categories: [] };
    }
    let nextIndex = 0;
    let sent = 0;
    let failed = 0;
    let skipped = 0;
    const goneIds = [];
    const categorySet = new Set();

    async function worker() {
      while (nextIndex < items.length) {
        const current = items[nextIndex];
        nextIndex += 1;
        const delivery = current.deliverySignal;
        const combined = delivery && signal ? AbortSignal.any([delivery, signal]) : delivery || signal;
        const result = await sendOne(current, vapid, { signal: combined, canSend, onGone });
        if (result.ok) {
          sent += 1;
        } else if (result.gone) {
          goneIds.push(current.id);
        } else if (result.skipped) {
          skipped += 1;
        } else {
          failed += 1;
          categorySet.add(result.category || 'network');
        }
      }
    }

    const workers = Array.from({ length: Math.min(workerLimit, items.length) }, () => worker());
    await Promise.all(workers);

    const categories = [...categorySet].sort();
    if (failed > 0) {
      const key = categories.join(',');
      if (key !== lastFailureKey) {
        lastFailureKey = key;
        logger.warn?.(`[buzz-push] Closed-tab push delivery failed (${key}; failed: ${failed}).`);
      }
    } else if (sent > 0 && lastFailureKey !== null) {
      lastFailureKey = null;
      logger.info?.('[buzz-push] Closed-tab push delivery restored.');
    }
    return { sent, failed, skipped, goneIds, categories };
  }

  return {
    sendOne,
    sendBatch,
    resetLogState
  };
}

module.exports = {
  PUSH_TTL_SECONDS,
  createBuzzPushSender
};
