'use strict';

const { LIMITS, GOOGLE_API_HOST, ERROR_CODES } = require('./constants');
const { redactText } = require('./redaction');
const {
  validateContents,
  validateAndAssembleSystemInstruction,
  assembleGenerationConfig
} = require('./google-request-validation');
const { parseAndFilterCatalogPage } = require('./google-catalog');
const { parseAndValidateGenerationResponse } = require('./google-generation-response');
const { CARE_ERROR_CODES } = require('./care/contract');
const { resolveCareModelCapabilities, buildCareRequest } = require('./care/request');
const { parseAndValidateCareResponse } = require('./care/response');

const GOOGLE_CARE_GENERATION_TIMEOUT_MS = 60_000;

function noop() {}

function safeCancel(reader) {
  if (reader && typeof reader.cancel === 'function') {
    try {
      Promise.resolve(reader.cancel()).catch(noop);
    } catch (_) {}
  }
}

function sanitizeErrorMessage(msg, key) {
  let cleaned = String(msg || '');
  if (key && typeof key === 'string') {
    cleaned = cleaned.replaceAll(key, '[REDACTED_KEY]');
  }
  return redactText(cleaned);
}

const ALLOWED_CARE_CLIENT_KEYS = new Set([
  'key',
  'model',
  'species',
  'careComparison',
  'systemInstruction',
  'outputTokenLimit',
  'output_token_limit',
  'inputTokenLimit',
  'input_token_limit',
  'nativeOutputCap',
  'beforeRequest',
  'signal'
]);

function createGoogleClient({
  fetch = globalThis.fetch,
  timeoutMs,
  maxResponseBytes = LIMITS.MAX_RESPONSE_BYTES,
  apiHost = GOOGLE_API_HOST
} = {}) {
  const defaultTimeoutMs = timeoutMs === undefined ? LIMITS.REQUEST_TIMEOUT_MS : timeoutMs;
  if (typeof fetch !== 'function') {
    throw new Error('fetch implementation is required for Google client');
  }
  if (!apiHost || typeof apiHost !== 'string' || !apiHost.trim()) {
    throw new Error('Valid apiHost is required');
  }

  const targetHost = apiHost.trim();

  async function executeBoundedRequest({
    url,
    method,
    headers,
    body,
    signal: callerSignal,
    actionName,
    requestTimeoutMs = defaultTimeoutMs
  }) {
    if (callerSignal?.aborted) {
      const err = new Error('Google API request aborted.');
      err.code = 'REQUEST_ABORTED';
      throw err;
    }

    const controller = new AbortController();
    let timedOut = false;
    let activeReader = null;
    let timerId = null;

    let abortReject;
    const abortPromise = new Promise((_, reject) => {
      abortReject = reject;
    });

    const onCallerAbort = () => {
      controller.abort();
      safeCancel(activeReader);
      const err = new Error('Google API request aborted.');
      err.code = 'REQUEST_ABORTED';
      abortReject(err);
    };

    if (callerSignal) {
      callerSignal.addEventListener('abort', onCallerAbort, { once: true });
    }

    const timeoutPromise = new Promise((_, reject) => {
      timerId = setTimeout(() => {
        timedOut = true;
        controller.abort();
        safeCancel(activeReader);
        const err = new Error('Google API request timed out.');
        err.code = 'REQUEST_TIMEOUT';
        reject(err);
      }, requestTimeoutMs);
    });

    const workPromise = (async () => {
      let res;
      try {
        res = await fetch(url, {
          method,
          headers,
          body,
          signal: controller.signal,
          redirect: 'error'
        });
      } catch (fetchErr) {
        if (timedOut) {
          const err = new Error('Google API request timed out.');
          err.code = 'REQUEST_TIMEOUT';
          throw err;
        }
        if (callerSignal?.aborted || fetchErr.name === 'AbortError') {
          const err = new Error('Google API request aborted.');
          err.code = 'REQUEST_ABORTED';
          throw err;
        }
        const err = new Error('Google API network error.');
        err.code = 'NETWORK_ERROR';
        throw err;
      }

      if (!res || typeof res !== 'object') {
        const err = new Error('Invalid response from Google API.');
        err.code = ERROR_CODES.INVALID_RESPONSE;
        throw err;
      }

      if (!res.ok) {
        safeCancel(res.body?.getReader?.());
        const error = new Error(`Google API ${actionName} failed (${res.status}).`);
        error.code = 'GOOGLE_API_ERROR';
        error.status = res.status;
        const retryHeader = res.headers?.get?.('retry-after');
        if (retryHeader) {
          const retryNum = Number(retryHeader);
          if (Number.isSafeInteger(retryNum) && retryNum >= 0) {
            error.retryAfter = retryNum;
          }
        }
        throw error;
      }

      const clHeader = res.headers?.get?.('content-length');
      let cl = null;
      if (clHeader !== null && clHeader !== undefined && clHeader !== '') {
        const parsedCl = Number(clHeader);
        if (!Number.isSafeInteger(parsedCl) || parsedCl < 0) {
          safeCancel(res.body?.getReader?.());
          const err = new Error('Invalid Content-Length header.');
          err.code = ERROR_CODES.INVALID_RESPONSE;
          throw err;
        }
        if (parsedCl > maxResponseBytes) {
          safeCancel(res.body?.getReader?.());
          const err = new Error('Response exceeded maximum allowed size.');
          err.code = 'RESPONSE_TOO_LARGE';
          throw err;
        }
        cl = parsedCl;
      }

      let bodyText;
      if (res.body?.getReader) {
        const reader = res.body.getReader();
        activeReader = reader;
        const chunks = [];
        let totalBytes = 0;
        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            if (value !== undefined && value !== null) {
              if (!(value instanceof Uint8Array)) {
                safeCancel(reader);
                const err = new Error('Invalid chunk received from stream.');
                err.code = ERROR_CODES.INVALID_RESPONSE;
                throw err;
              }
              const chunkLen = value.byteLength !== undefined ? value.byteLength : value.length;
              totalBytes += chunkLen;
              if (totalBytes > maxResponseBytes) {
                safeCancel(reader);
                const err = new Error('Response exceeded maximum allowed size.');
                err.code = 'RESPONSE_TOO_LARGE';
                throw err;
              }
              chunks.push(Buffer.isBuffer(value) ? value : Buffer.from(value.buffer, value.byteOffset, value.byteLength));
            }
          }
        } finally {
          activeReader = null;
        }
        bodyText = Buffer.concat(chunks).toString('utf8');
      } else if (typeof res.text === 'function') {
        if (cl === null) {
          const err = new Error('Content-Length header required for non-streaming response.');
          err.code = ERROR_CODES.INVALID_RESPONSE;
          throw err;
        }
        bodyText = await res.text();
        if (Buffer.byteLength(bodyText, 'utf8') > maxResponseBytes) {
          const err = new Error('Response exceeded maximum allowed size.');
          err.code = 'RESPONSE_TOO_LARGE';
          throw err;
        }
      } else {
        const err = new Error('Response body is not readable.');
        err.code = ERROR_CODES.INVALID_RESPONSE;
        throw err;
      }

      if (!bodyText || !bodyText.trim()) {
        const err = new Error('Empty response received from Google API.');
        err.code = ERROR_CODES.INVALID_RESPONSE;
        throw err;
      }

      return bodyText;
    })();

    try {
      return await Promise.race([workPromise, timeoutPromise, abortPromise]);
    } finally {
      clearTimeout(timerId);
      if (callerSignal) {
        callerSignal.removeEventListener('abort', onCallerAbort);
      }
    }
  }

  async function listModels(key, { beforeRequest, signal } = {}) {
    if (!key || typeof key !== 'string' || !key.trim()) {
      const err = new Error('Google API key is required.');
      err.code = ERROR_CODES.KEY_REQUIRED;
      throw err;
    }

    const seenPageTokens = new Set();
    const modelsById = new Map();
    let pageToken = '';
    let pageCount = 0;

    while (true) {
      if (signal?.aborted) {
        const err = new Error('Google API request aborted.');
        err.code = 'REQUEST_ABORTED';
        throw err;
      }

      if (pageToken) {
        if (seenPageTokens.has(pageToken)) {
          const err = new Error('Model catalog pagination cycle detected.');
          err.code = ERROR_CODES.INVALID_RESPONSE;
          throw err;
        }
        seenPageTokens.add(pageToken);
      }

      if (pageCount >= LIMITS.MAX_CATALOG_PAGES) {
        const err = new Error('Model catalog exceeded maximum allowed pages.');
        err.code = ERROR_CODES.INVALID_RESPONSE;
        throw err;
      }
      pageCount++;

      if (typeof beforeRequest === 'function') {
        await beforeRequest();
      }

      let url = `https://${targetHost}/v1beta/models?pageSize=100`;
      if (pageToken) {
        url += `&pageToken=${encodeURIComponent(pageToken)}`;
      }

      const bodyText = await executeBoundedRequest({
        url,
        method: 'GET',
        headers: {
          'x-goog-api-key': key.trim(),
          Accept: 'application/json'
        },
        signal,
        actionName: 'models listing'
      });

      pageToken = parseAndFilterCatalogPage(bodyText, modelsById);

      if (!pageToken) {
        break;
      }
    }

    return { models: Array.from(modelsById.values()) };
  }

  async function countTokens({
    key,
    model,
    contents,
    systemInstruction,
    schema,
    thinkingConfig,
    beforeRequest,
    signal
  } = {}) {
    if (signal?.aborted) {
      const err = new Error('Google API request aborted.');
      err.code = 'REQUEST_ABORTED';
      throw err;
    }
    if (!key || typeof key !== 'string' || !key.trim()) {
      const err = new Error('Google API key is required.');
      err.code = ERROR_CODES.KEY_REQUIRED;
      throw err;
    }
    if (!model || typeof model !== 'string' || !model.trim()) {
      const err = new Error('Model ID is required for countTokens.');
      err.code = 'MODEL_REQUIRED';
      throw err;
    }

    validateContents(contents);
    const parsedSystemInstruction = validateAndAssembleSystemInstruction(systemInstruction);
    const assembledGenerationConfig = assembleGenerationConfig({ schema, thinkingConfig });

    const cleanModelId = model.replace(/^models\//, '');
    const modelResource = `models/${cleanModelId}`;
    const generateContentRequest = {
      model: modelResource,
      contents,
      generationConfig: assembledGenerationConfig
    };
    if (parsedSystemInstruction) {
      generateContentRequest.systemInstruction = parsedSystemInstruction;
    }

    const payload = { generateContentRequest };
    let serializedPayload;
    try {
      serializedPayload = JSON.stringify(payload);
    } catch (_) {
      const err = new Error('Failed to serialize countTokens payload as JSON.');
      err.code = ERROR_CODES.INVALID_RESPONSE;
      throw err;
    }

    if (typeof beforeRequest === 'function') {
      await beforeRequest();
    }

    const url = `https://${targetHost}/v1beta/models/${encodeURIComponent(cleanModelId)}:countTokens`;

    const bodyText = await executeBoundedRequest({
      url,
      method: 'POST',
      headers: {
        'x-goog-api-key': key.trim(),
        'Content-Type': 'application/json',
        Accept: 'application/json'
      },
      body: serializedPayload,
      signal,
      actionName: 'countTokens'
    });

    let data;
    try {
      data = JSON.parse(bodyText);
    } catch (_) {
      const error = new Error('Invalid JSON response from Google countTokens.');
      error.code = ERROR_CODES.INVALID_RESPONSE;
      throw error;
    }

    const total = data?.totalTokens;
    if (!Number.isSafeInteger(total) || total < 0) {
      const error = new Error('Invalid totalTokens returned by Google countTokens.');
      error.code = ERROR_CODES.INVALID_RESPONSE;
      throw error;
    }

    return {
      totalTokens: total
    };
  }

  async function generateContent({
    key,
    model,
    contents,
    systemInstruction,
    schema,
    thinkingConfig,
    beforeRequest,
    signal
  } = {}) {
    if (signal?.aborted) {
      const err = new Error('Google API request aborted.');
      err.code = 'REQUEST_ABORTED';
      throw err;
    }
    if (!key || typeof key !== 'string' || !key.trim()) {
      const err = new Error('Google API key is required.');
      err.code = ERROR_CODES.KEY_REQUIRED;
      throw err;
    }
    if (!model || typeof model !== 'string' || !model.trim()) {
      const err = new Error('Model ID is required.');
      err.code = 'MODEL_REQUIRED';
      throw err;
    }

    validateContents(contents);
    const parsedSystemInstruction = validateAndAssembleSystemInstruction(systemInstruction);
    const generationConfig = assembleGenerationConfig({ schema, thinkingConfig });

    const cleanModelId = model.replace(/^models\//, '');
    const payload = {
      contents,
      generationConfig,
      store: false
    };
    if (parsedSystemInstruction) {
      payload.systemInstruction = parsedSystemInstruction;
    }

    let serializedPayload;
    try {
      serializedPayload = JSON.stringify(payload);
    } catch (_) {
      const err = new Error('Failed to serialize generateContent payload as JSON.');
      err.code = ERROR_CODES.INVALID_RESPONSE;
      throw err;
    }

    if (typeof beforeRequest === 'function') {
      await beforeRequest();
    }

    const url = `https://${targetHost}/v1beta/models/${encodeURIComponent(cleanModelId)}:generateContent`;

    const bodyText = await executeBoundedRequest({
      url,
      method: 'POST',
      headers: {
        'x-goog-api-key': key.trim(),
        'Content-Type': 'application/json',
        Accept: 'application/json'
      },
      body: serializedPayload,
      signal,
      actionName: 'generation'
    });

    return parseAndValidateGenerationResponse(bodyText);
  }

  async function countCareTokens(options = {}) {
    for (const k of Object.keys(options)) {
      if (!ALLOWED_CARE_CLIENT_KEYS.has(k)) {
        const err = new Error(`Unknown option "${k}" passed to care client.`);
        err.code = CARE_ERROR_CODES.CARE_INVALID_RESPONSE;
        throw err;
      }
    }
    const {
      key,
      model,
      species,
      careComparison,
      systemInstruction,
      outputTokenLimit,
      inputTokenLimit,
      beforeRequest,
      signal
    } = options;
    if (signal?.aborted) {
      const err = new Error('Google API request aborted.');
      err.code = 'REQUEST_ABORTED';
      throw err;
    }
    if (!key || typeof key !== 'string' || !key.trim()) {
      const err = new Error('Google API key is required.');
      err.code = ERROR_CODES.KEY_REQUIRED;
      throw err;
    }

    const { cleanModelId, nativeOutputCap } = resolveCareModelCapabilities({
      model,
      outputTokenLimit,
      inputTokenLimit,
      nativeOutputCap: options.nativeOutputCap
    });

    const careRequestConfig = buildCareRequest({
      species,
      careComparison,
      systemInstruction,
      nativeOutputCap
    });

    const modelResource = `models/${cleanModelId}`;
    const generateContentRequest = {
      model: modelResource,
      contents: careRequestConfig.contents,
      systemInstruction: careRequestConfig.systemInstruction,
      generationConfig: careRequestConfig.generationConfig,
      tools: careRequestConfig.tools
    };

    const payload = { generateContentRequest };
    let serializedPayload;
    try {
      serializedPayload = JSON.stringify(payload);
    } catch (_) {
      const err = new Error('Failed to serialize countCareTokens payload as JSON.');
      err.code = ERROR_CODES.INVALID_RESPONSE;
      throw err;
    }

    if (typeof beforeRequest === 'function') {
      await beforeRequest();
    }

    const url = `https://${targetHost}/v1beta/models/${encodeURIComponent(cleanModelId)}:countTokens`;

    const bodyText = await executeBoundedRequest({
      url,
      method: 'POST',
      headers: {
        'x-goog-api-key': key.trim(),
        'Content-Type': 'application/json',
        Accept: 'application/json'
      },
      body: serializedPayload,
      signal,
      actionName: 'countTokens'
    });

    let data;
    try {
      data = JSON.parse(bodyText);
    } catch (_) {
      const error = new Error('Invalid JSON response from Google countTokens.');
      error.code = ERROR_CODES.INVALID_RESPONSE;
      throw error;
    }

    const total = data?.totalTokens;
    if (!Number.isSafeInteger(total) || total < 0) {
      const error = new Error('Invalid totalTokens returned by Google countTokens.');
      error.code = ERROR_CODES.INVALID_RESPONSE;
      throw error;
    }

    return {
      totalTokens: total
    };
  }

  async function generateCareContent(options = {}) {
    for (const k of Object.keys(options)) {
      if (!ALLOWED_CARE_CLIENT_KEYS.has(k)) {
        const err = new Error(`Unknown option "${k}" passed to care client.`);
        err.code = CARE_ERROR_CODES.CARE_INVALID_RESPONSE;
        throw err;
      }
    }
    const {
      key,
      model,
      species,
      careComparison,
      systemInstruction,
      outputTokenLimit,
      inputTokenLimit,
      beforeRequest,
      signal
    } = options;
    if (signal?.aborted) {
      const err = new Error('Google API request aborted.');
      err.code = 'REQUEST_ABORTED';
      throw err;
    }
    if (!key || typeof key !== 'string' || !key.trim()) {
      const err = new Error('Google API key is required.');
      err.code = ERROR_CODES.KEY_REQUIRED;
      throw err;
    }

    const { cleanModelId, nativeOutputCap } = resolveCareModelCapabilities({
      model,
      outputTokenLimit,
      inputTokenLimit,
      nativeOutputCap: options.nativeOutputCap
    });

    const careRequestConfig = buildCareRequest({
      species,
      careComparison,
      systemInstruction,
      nativeOutputCap
    });

    const payload = {
      contents: careRequestConfig.contents,
      systemInstruction: careRequestConfig.systemInstruction,
      generationConfig: careRequestConfig.generationConfig,
      tools: careRequestConfig.tools,
      store: false
    };

    let serializedPayload;
    try {
      serializedPayload = JSON.stringify(payload);
    } catch (_) {
      const err = new Error('Failed to serialize generateCareContent payload as JSON.');
      err.code = ERROR_CODES.INVALID_RESPONSE;
      throw err;
    }

    if (typeof beforeRequest === 'function') {
      await beforeRequest();
    }

    const url = `https://${targetHost}/v1beta/models/${encodeURIComponent(cleanModelId)}:generateContent`;

    const bodyText = await executeBoundedRequest({
      url,
      method: 'POST',
      headers: {
        'x-goog-api-key': key.trim(),
        'Content-Type': 'application/json',
        Accept: 'application/json'
      },
      body: serializedPayload,
      signal,
      actionName: 'generation',
      requestTimeoutMs: timeoutMs === undefined
        ? GOOGLE_CARE_GENERATION_TIMEOUT_MS
        : defaultTimeoutMs
    });

    return parseAndValidateCareResponse(bodyText, { nativeOutputCap });
  }

  return {
    listModels,
    countTokens,
    generateContent,
    countCareTokens,
    generateCareContent
  };
}

module.exports = {
  createGoogleClient,
  sanitizeErrorMessage
};
