'use strict';

const { attachRejection } = require('./rejection');

function failure(message, code = 'INVALID_RESPONSE') {
  return Object.assign(new Error(message), { code });
}

function invalidBody() {
  return attachRejection(Object.assign(failure('Invalid hosted provider response body.'), { status: 502 }), 'provider_output', 'INVALID_OUTPUT_JSON');
}

function createProviderHttpTransport({ fetch, timeoutMs = 30000, maxResponseBytes = 2 * 1024 * 1024 }) {
  if (typeof fetch !== 'function') throw new Error('fetch implementation is required');
  return async function request(url, { headers, method = 'GET', body, beforeRequest, signal } = {}) {
    if (signal?.aborted) throw failure('Request aborted.', 'REQUEST_ABORTED');
    let commit;
    if (typeof beforeRequest === 'function') {
      const approval = beforeRequest();
      commit = approval && typeof approval.then === 'function' ? await approval : approval;
    }
    if (signal?.aborted) throw failure('Request aborted.', 'REQUEST_ABORTED');
    const controller = new AbortController();
    let reader, cancelPromise = Promise.resolve(), cancelled = false, timedOut = false, rejectInterrupt;
    const interrupted = new Promise((_, reject) => { rejectInterrupt = reject; });
    const cancel = () => {
      if (reader && !cancelled) {
        cancelled = true;
        try { cancelPromise = Promise.resolve(reader.cancel()).catch(() => {}); } catch (_) {}
      }
    };
    const interrupt = code => {
      controller.abort(); cancel();
      rejectInterrupt(failure(code === 'REQUEST_TIMEOUT' ? 'Request timed out.' : 'Request aborted.', code));
    };
    const onAbort = () => interrupt('REQUEST_ABORTED');
    signal?.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => { timedOut = true; interrupt('REQUEST_TIMEOUT'); }, timeoutMs);
    const work = (async () => {
      if (typeof commit === 'function') {
        try { commit(); } catch (e) { e.localAdmission = true; throw e; }
      }
      let res;
      try {
        res = await fetch(url, { method, headers, ...(body !== undefined ? { body } : {}), signal: controller.signal, redirect: 'error' });
      } catch (_) {
        throw failure('Hosted provider network error.', timedOut ? 'REQUEST_TIMEOUT' : signal?.aborted ? 'REQUEST_ABORTED' : 'NETWORK_ERROR');
      }
      if (controller.signal.aborted) {
        try { await res?.body?.cancel?.(); } catch (_) {}
        throw failure('Request interrupted.', timedOut ? 'REQUEST_TIMEOUT' : 'REQUEST_ABORTED');
      }
      if (!res || typeof res !== 'object') throw failure('Invalid hosted provider response.');
      if (!res.ok) {
        try { await res.body?.cancel?.(); } catch (_) {}
        const status = Number.isInteger(res.status) && res.status >= 100 && res.status <= 599 ? res.status : 502;
        throw Object.assign(failure(`Hosted provider request failed (${status}).`, 'HOSTED_PROVIDER_API_ERROR'), { status });
      }
      const length = res.headers?.get?.('content-length');
      if (length != null && length !== '' && (!/^\d+$/.test(length) || Number(length) > maxResponseBytes)) {
        try { await res.body?.cancel?.(); } catch (_) {}
        throw failure('Hosted provider response too large.', 'RESPONSE_TOO_LARGE');
      }
      if (!res.body?.getReader) throw invalidBody();
      reader = res.body.getReader();
      const chunks = []; let bytes = 0;
      while (true) {
        const { done, value } = await reader.read();
        if (controller.signal.aborted) throw failure('Request interrupted.', timedOut ? 'REQUEST_TIMEOUT' : 'REQUEST_ABORTED');
        if (done) break;
        if (!(value instanceof Uint8Array)) throw failure('Invalid hosted provider response chunk.');
        bytes += value.byteLength;
        if (bytes > maxResponseBytes) throw failure('Hosted provider response too large.', 'RESPONSE_TOO_LARGE');
        chunks.push(Buffer.from(value));
      }
      try { return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))); }
      catch (_) { throw invalidBody(); }
    })();
    try { return await Promise.race([work, interrupted]); }
    catch (e) {
      controller.abort(); cancel();
      const safe = ['INVALID_RESPONSE', 'HOSTED_PROVIDER_API_ERROR', 'REQUEST_TIMEOUT', 'REQUEST_ABORTED', 'NETWORK_ERROR', 'RESPONSE_TOO_LARGE'];
      const wrapped = safe.includes(e?.code) || e?.localAdmission ? e : failure('Hosted provider transport error.', 'NETWORK_ERROR');
      wrapped.providerSettlement = work.catch(() => {}).then(() => cancelPromise).finally(() => { try { reader?.releaseLock?.(); } catch (_) {} });
      throw wrapped;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      if (!controller.signal.aborted) { try { reader?.releaseLock?.(); } catch (_) {} }
    }
  };
}

module.exports = { createProviderHttpTransport };
