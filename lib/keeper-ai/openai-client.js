'use strict';

const { LIMITS, ERROR_CODES } = require('./constants');
const { CARE_ERROR_CODES } = require('./care/contract');
const { buildCareRequest } = require('./care/request');

const MODELS = Object.freeze({
  'gpt-5.4-mini': { id: 'gpt-5.4-mini', name: 'GPT-5.4 Mini', input_token_limit: 272000, output_token_limit: 128000 },
  'gpt-5.4-mini-2026-03-17': { id: 'gpt-5.4-mini-2026-03-17', name: 'GPT-5.4 Mini (2026-03-17)', input_token_limit: 272000, output_token_limit: 128000 },
  'gpt-6-astra': { id: 'gpt-6-astra', name: 'GPT-6 Astra', input_token_limit: 922000, output_token_limit: 128000 }
});
const HOST = 'https://api.openai.com';
const MAX_BYTES = 2 * 1024 * 1024;
const TIMEOUT = 30000;
const BAD = ERROR_CODES.INVALID_RESPONSE;

function error(message, code = BAD) {
  const e = new Error(message);
  e.code = code;
  return e;
}
function modelId(model) {
  return typeof model === 'string' ? model.trim() : model?.id;
}
function selectedModel(model) {
  const id = modelId(model);
  if (typeof id !== 'string' || !Object.hasOwn(MODELS, id)) throw error('Unknown or unsupported OpenAI model.', CARE_ERROR_CODES.CARE_NATIVE_CAPABILITY_UNKNOWN);
  return MODELS[id];
}
function getModelCapabilities(model) {
  return { ...selectedModel(model), care: true, structuredOutput: true, reasoning: ['high'], webSearch: true };
}
function validateKey(key) {
  if (typeof key !== 'string' || !key.trim()) throw error('OpenAI API key is required.', ERROR_CODES.KEY_REQUIRED);
  return key.trim();
}
function flattenContents(contents) {
  if (!Array.isArray(contents) || contents.length === 0) throw error('Invalid request contents.');
  return contents.map(item => {
    if (!item || !['user', 'model', 'assistant'].includes(item.role) || !Array.isArray(item.parts)) throw error('Invalid request contents.');
    const text = item.parts.map(part => part?.text).join('\n');
    if (!text) throw error('Invalid request contents.');
    return { role: item.role === 'model' ? 'assistant' : item.role, content: text };
  });
}
function strictSchema(schema) {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) throw error('A JSON schema is required.');
  const transform = node => {
    if (Array.isArray(node)) return node.map(transform);
    if (!node || typeof node !== 'object') return node;
    const out = {};
    for (const [k, v] of Object.entries(node)) {
      if (k === 'properties') {
        if (!v || typeof v !== 'object' || Array.isArray(v)) throw error('A JSON schema is required.');
        out.properties = Object.fromEntries(Object.entries(v).map(([name, child]) => [name, transform(child)]));
      } else if (k === 'description' || k === 'enum' || k === 'type' || k === 'items' || k === 'required') out[k] = transform(v);
    }
    if (out.type === 'object') {
      out.additionalProperties = false;
      out.required = Object.keys(out.properties || {});
    }
    return out;
  };
  return transform(schema);
}
function responseSchema(schema) {
  return { type: 'json_schema', name: 'keeper_response', strict: true, schema: strictSchema(schema) };
}
function reportReasoning(model) {
  return { effort: model.id === 'gpt-6-astra' ? 'low' : 'none' };
}
function reportPayload(options, model) {
  return {
    model: model.id,
    input: flattenContents(options.contents),
    reasoning: reportReasoning(model),
    ...(options.systemInstruction ? { instructions: typeof options.systemInstruction === 'string' ? options.systemInstruction : options.systemInstruction.parts?.map(p => p.text).join('\n') } : {}),
    ...(options.schema ? { text: { format: responseSchema(options.schema) } } : {})
  };
}
function offsetToByte(text, offset) {
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > text.length) throw error('Invalid citation offset.', CARE_ERROR_CODES.CARE_INVALID_GROUNDING);
  const prefix = text.slice(0, offset);
  if (/[\uD800-\uDBFF]$/.test(prefix)) throw error('Citation offset splits a Unicode character.', CARE_ERROR_CODES.CARE_INVALID_GROUNDING);
  return Buffer.byteLength(prefix, 'utf8');
}
function utf8Boundary(bytes, offset) {
  return offset === 0 || offset === bytes.length || (bytes[offset] & 0xc0) !== 0x80;
}
function validSourceUrl(value) {
  if (typeof value !== 'string' || /[\s\\\u0000-\u001f\u007f]/u.test(value)) return false;
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.username || url.password || (url.port && url.port !== '443')) return false;
    const host = url.hostname.toLowerCase().replace(/\.$/, '');
    if (!host.includes('.') || /^(\d{1,3}\.){3}\d{1,3}$/.test(host) || host.includes(':') ||
      /(?:^|\.)(?:localhost|local|internal|lan|home|corp|test|invalid)$/.test(host) || host.endsWith('.home.arpa')) return false;
    if (Array.from(url.searchParams.keys()).some(k => /^(key|api_?key|access_?token|token|auth|authorization|secret|password|credential|signature)$/i.test(k))) return false;
    return true;
  } catch (_) { return false; }
}
function parseUsage(usage) {
  if (usage === undefined || usage === null) return null;
  if (!usage || typeof usage !== 'object' || !Number.isSafeInteger(usage.input_tokens) || usage.input_tokens < 0 ||
      !Number.isSafeInteger(usage.output_tokens) || usage.output_tokens < 0) throw error('Invalid OpenAI usage metadata.');
  const rawReasoning = usage.output_tokens_details?.reasoning_tokens;
  const reasoning = rawReasoning === undefined ? 0 : rawReasoning;
  if (!Number.isSafeInteger(reasoning) || reasoning < 0) throw error('Invalid OpenAI reasoning usage.');
  const output = usage.output_tokens - reasoning;
  if (reasoning < 0 || output < 0 || !Number.isSafeInteger(usage.input_tokens + usage.output_tokens)) throw error('Invalid OpenAI usage metadata.');
  return Object.freeze({
    promptTokenCount: usage.input_tokens,
    candidatesTokenCount: output,
    thoughtsTokenCount: reasoning,
    thinkingTokenCount: reasoning,
    totalTokenCount: usage.input_tokens + usage.output_tokens,
    toolUsePromptTokenCount: null
  });
}
function parseCare(data) {
  const usageMetadata = parseUsage(data.usage);
  const fail = (message, code = CARE_ERROR_CODES.CARE_INVALID_RESPONSE) => {
    const e = error(message, code);
    e.usageMetadata = usageMetadata;
    throw e;
  };
  if (!Array.isArray(data.output) || data.status !== 'completed' || data.incomplete_details || data.output.some(x =>
    x?.type === 'refusal' || (x?.type === 'message' && Array.isArray(x.content) && x.content.some(c => c?.type === 'refusal')))) {
    fail('OpenAI care generation was refused or incomplete.', CARE_ERROR_CODES.CARE_OUTPUT_INCOMPLETE);
  }
  const output = Array.isArray(data.output) ? data.output : [];
  if (output.some(x => !x || !['message', 'web_search_call', 'reasoning'].includes(x.type)) ||
      output.some(x => x.type === 'web_search_call' && x.status !== 'completed' && x.status !== 'in_progress')) {
    fail('Unexpected OpenAI care output item.');
  }
  if (!output.some(x => x?.type === 'web_search_call' && x.status === 'completed')) {
    fail('OpenAI care response lacks completed native web search.', CARE_ERROR_CODES.CARE_INVALID_GROUNDING);
  }
  const messages = output.filter(x => x?.type === 'message');
  if (messages.length !== 1 || messages[0].role !== 'assistant' || !Array.isArray(messages[0].content)) fail('Invalid OpenAI care message.');
  const message = messages[0];
  if (message.content.length !== 1 || message.content[0]?.type !== 'output_text') fail('Unexpected or multiple OpenAI care content blocks.');
  const textPart = message.content[0];
  if (typeof textPart.text !== 'string' || !textPart.text.trim()) fail('Invalid OpenAI care output.');
  const text = textPart.text;
  const byUrl = new Map();
  const spans = [];
  if (!Array.isArray(textPart.annotations)) fail('Missing OpenAI citations.', CARE_ERROR_CODES.CARE_INVALID_GROUNDING);
  for (const annotation of textPart.annotations) {
    if (annotation?.type !== 'url_citation') fail('Unexpected OpenAI annotation.', CARE_ERROR_CODES.CARE_INVALID_GROUNDING);
    if (typeof annotation.url !== 'string' || !validSourceUrl(annotation.url)) fail('Invalid OpenAI citation URL.', CARE_ERROR_CODES.CARE_INVALID_GROUNDING);
    const start = offsetToByte(text, annotation.start_index);
    const end = offsetToByte(text, annotation.end_index);
    if (end <= start) fail('Invalid citation range.', CARE_ERROR_CODES.CARE_INVALID_GROUNDING);
    const id = byUrl.get(annotation.url) || `O${byUrl.size + 1}`;
    byUrl.set(annotation.url, id);
    spans.push({ start_byte: start, end_byte: end, source_ids: [id] });
  }
  if (!spans.length) fail('OpenAI care response has no inline citations.', CARE_ERROR_CODES.CARE_INVALID_GROUNDING);
  const sources = Array.from(byUrl, ([uri, id]) => ({ id, title: textPart.annotations.find(a => a.url === uri)?.title?.trim() || uri, uri, verified_publisher: false }));
  const textBytes = Buffer.from(text, 'utf8');
  for (const span of spans) {
    if (span.start_byte >= span.end_byte || span.end_byte > textBytes.length ||
        !utf8Boundary(textBytes, span.start_byte) || !utf8Boundary(textBytes, span.end_byte)) {
      fail('Invalid OpenAI citation byte span.', CARE_ERROR_CODES.CARE_INVALID_GROUNDING);
    }
  }
  const supports = spans;
  return {
    content: text,
    sources,
    supports,
    presentation: { provider: 'openai', citations: supports.map(({ start_byte, end_byte, source_ids }) => ({ start_byte, end_byte, source_ids })) },
    modelVersion: typeof data.model === 'string' && /^[a-z0-9][a-z0-9._-]{0,127}$/i.test(data.model) ? data.model : null,
    usageMetadata
  };
}

function createOpenAiClient({ fetch = globalThis.fetch, timeoutMs = TIMEOUT, maxResponseBytes = MAX_BYTES } = {}) {
  if (typeof fetch !== 'function') throw new Error('fetch implementation is required for OpenAI client');
  async function request(path, { key, method = 'POST', payload, beforeRequest, signal } = {}) {
    if (signal?.aborted) throw error('OpenAI request aborted.', 'REQUEST_ABORTED');
    const authorization = `Bearer ${validateKey(key)}`;
    let body;
    try { body = payload ? JSON.stringify(payload) : undefined; } catch (_) { throw error('Invalid OpenAI request payload.'); }
    if (payload && typeof body !== 'string') throw error('Invalid OpenAI request payload.');
    let commit;
    if (typeof beforeRequest === 'function') {
      const approval = beforeRequest();
      commit = approval && typeof approval.then === 'function' ? await approval : approval;
    }
    if (signal?.aborted) throw error('OpenAI request aborted.', 'REQUEST_ABORTED');
    const controller = new AbortController();
    let timedOut = false;
    let reader;
    let cancellation = Promise.resolve();
    let cancelStarted = false;
    let rejectInterruption;
    const interrupted = new Promise((_, reject) => { rejectInterruption = reject; });
    const cancelReader = () => {
      if (reader && !cancelStarted) {
        cancelStarted = true;
        try { cancellation = Promise.resolve(reader.cancel()).catch(() => {}); } catch (_) {}
      }
    };
    const abort = () => {
      controller.abort();
      cancelReader();
      rejectInterruption(error('OpenAI request aborted.', 'REQUEST_ABORTED'));
    };
    signal?.addEventListener('abort', abort, { once: true });
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
      cancelReader();
      rejectInterruption(error('OpenAI request timed out.', 'REQUEST_TIMEOUT'));
    }, timeoutMs);
    const work = (async () => {
      let res;
      // Trusted local admission failures must retain their typed code, not be
      // mistaken for remote network failures.
      if (typeof commit === 'function') {
        try { commit(); } catch (failure) { failure.localAdmission = true; throw failure; }
      }
      try {
        // Async preflight returns a synchronous commit closure: admission/charge and
        // actual fetch invocation then share one uninterrupted dispatch boundary.
        res = await fetch(`${HOST}${path}`, {
          method, headers: { Authorization: authorization, Accept: 'application/json', ...(payload ? { 'Content-Type': 'application/json' } : {}) },
          ...(payload ? { body } : {}), signal: controller.signal, redirect: 'error'
        });
      } catch (_) {
        if (timedOut || signal?.aborted) throw error(timedOut ? 'OpenAI request timed out.' : 'OpenAI request aborted.', timedOut ? 'REQUEST_TIMEOUT' : 'REQUEST_ABORTED');
        throw error('OpenAI network error.', 'NETWORK_ERROR');
      }
      if (controller.signal.aborted) {
        try { await res?.body?.cancel?.(); } catch (_) {}
        throw error('OpenAI request interrupted.', timedOut ? 'REQUEST_TIMEOUT' : 'REQUEST_ABORTED');
      }
      if (!res || typeof res !== 'object') throw error('Invalid OpenAI response.');
      if (!res.ok) {
        try { await res.body?.cancel?.(); } catch (_) {}
        const e = error(`OpenAI request failed (${res.status}).`, 'OPENAI_API_ERROR');
        e.status = res.status;
        const retry = Number(res.headers?.get?.('retry-after'));
        if (Number.isSafeInteger(retry) && retry >= 0) e.retryAfter = retry;
        throw e;
      }
      const length = res.headers?.get?.('content-length');
      if (length !== null && length !== undefined && length !== '' && (!/^\d+$/.test(length) || Number(length) > maxResponseBytes)) {
        try { await res.body?.cancel?.(); } catch (_) {}
        throw error('OpenAI response exceeded maximum allowed size.', 'RESPONSE_TOO_LARGE');
      }
      if (!res.body?.getReader) throw error('OpenAI response body is not readable.');
      reader = res.body.getReader();
      const chunks = []; let bytes = 0;
      while (true) {
        const { done, value } = await reader.read();
        if (controller.signal.aborted) throw error('OpenAI request interrupted.', timedOut ? 'REQUEST_TIMEOUT' : 'REQUEST_ABORTED');
        if (done) break;
        if (!(value instanceof Uint8Array)) throw error('Invalid OpenAI response chunk.');
        bytes += value.byteLength;
        if (bytes > maxResponseBytes) { cancelReader(); throw error('OpenAI response exceeded maximum allowed size.', 'RESPONSE_TOO_LARGE'); }
        chunks.push(Buffer.from(value));
      }
      const raw = Buffer.concat(chunks);
      const text = new TextDecoder('utf-8', { fatal: true }).decode(raw);
      try { return JSON.parse(text); } catch (_) { throw error('Malformed JSON response from OpenAI.'); }
    })();
    try {
      return await Promise.race([work, interrupted]);
    } catch (failure) {
      controller.abort();
      cancelReader();
      const safeCodes = new Set([BAD, 'OPENAI_API_ERROR', 'REQUEST_TIMEOUT', 'REQUEST_ABORTED', 'NETWORK_ERROR', 'RESPONSE_TOO_LARGE']);
      const wrapped = safeCodes.has(failure?.code) || failure?.localAdmission === true ? failure : error('Invalid OpenAI response transport.', 'NETWORK_ERROR');
      wrapped.providerSettlement = work.catch(() => {}).then(() => cancellation).finally(() => { try { reader?.releaseLock?.(); } catch (_) {} });
      throw wrapped;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      if (!controller.signal.aborted) { try { reader?.releaseLock?.(); } catch (_) {} }
    }
  }
  async function listModels(key, opts = {}) {
    const data = await request('/v1/models', { key, method: 'GET', ...opts });
    if (!Array.isArray(data.data)) throw error('Invalid OpenAI model catalog.');
    const account = new Set(data.data.map(x => x?.id));
    return { models: Object.values(MODELS).filter(x => account.has(x.id)).map(x => ({ ...x })) };
  }
  async function countTokens(options = {}) {
    const m = selectedModel(options.model);
    const body = reportPayload(options, m);
    const data = await request('/v1/responses/input_tokens', { key: options.key, payload: body, beforeRequest: options.beforeRequest, signal: options.signal });
    if (!Number.isSafeInteger(data.input_tokens) || data.input_tokens < 0) throw error('Invalid OpenAI input token count.');
    return { totalTokens: data.input_tokens };
  }
  async function generateContent(options = {}) {
    const m = selectedModel(options.model);
    const reportRequest = reportPayload(options, m);
    const data = await request('/v1/responses', { key: options.key, beforeRequest: options.beforeRequest, signal: options.signal, payload: {
      ...reportRequest, store: false, max_output_tokens: LIMITS.OUTPUT_TOKENS
    } });
    const usageMetadata = parseUsage(data.usage);
    try {
    if (data.status !== 'completed' || data.incomplete_details || data.output?.some(x => x.type === 'refusal')) throw error('OpenAI report generation was refused or incomplete.');
    if (!usageMetadata || usageMetadata.candidatesTokenCount + usageMetadata.thoughtsTokenCount > LIMITS.OUTPUT_TOKENS) throw error('OpenAI report output exceeded its token bound or usage was unavailable.');
    const messages = data.output?.filter(x => x?.type === 'message') || [];
    if (!Array.isArray(data.output) || data.output.some(item => !['message', 'reasoning'].includes(item?.type)) ||
      messages.length !== 1 || messages[0].role !== 'assistant' || !Array.isArray(messages[0].content) ||
      messages[0].content.length !== 1 || messages[0].content[0]?.type !== 'output_text') throw error('Invalid OpenAI structured report response.');
    const txt = messages[0].content[0].text;
    let parsedJson;
    try { parsedJson = JSON.parse(txt); } catch (_) { throw error('Invalid OpenAI structured report output.'); }
    if (!parsedJson || typeof parsedJson !== 'object' || Array.isArray(parsedJson) || !Object.keys(parsedJson).length) throw error('Invalid OpenAI structured report output.');
    return { parsedJson, usageMetadata, modelVersion: typeof data.model === 'string' && /^[a-z0-9][a-z0-9._-]{0,127}$/i.test(data.model) ? data.model : null };
    } catch (failure) {
      failure.usageMetadata = usageMetadata;
      throw failure;
    }
  }
  async function care(options = {}, generate = false) {
    const allowed = new Set(['key', 'model', 'species', 'careComparison', 'systemInstruction', 'outputTokenLimit', 'output_token_limit', 'inputTokenLimit', 'input_token_limit', 'nativeOutputCap', 'beforeRequest', 'signal']);
    for (const field of Object.keys(options)) if (!allowed.has(field)) throw error(`Unknown care option "${field}".`, CARE_ERROR_CODES.CARE_INVALID_RESPONSE);
    const m = selectedModel(options.model);
    const cap = Object.values(MODELS).find(x => x.id === m.id);
    const effectiveInputLimit = Math.min(options.inputTokenLimit || cap.input_token_limit, 128000);
    const nativeOutputCap = cap.output_token_limit;
    const built = buildCareRequest({
      species: options.species, careComparison: options.careComparison,
      systemInstruction: options.systemInstruction, nativeOutputCap
    });
    const input = flattenContents(built.contents);
    const instructions = built.systemInstruction.parts.map(p => p.text).join('\n');
    const common = {
      model: m.id, input, instructions, tools: [{ type: 'web_search' }],
      tool_choice: 'required', reasoning: { effort: 'high' }
    };
    const payload = generate ? { ...common, store: false, max_output_tokens: nativeOutputCap } : common;
    const data = await request(generate ? '/v1/responses' : '/v1/responses/input_tokens', {
      key: options.key, payload, beforeRequest: options.beforeRequest, signal: options.signal
    });
    if (!generate) {
      if (!Number.isSafeInteger(data.input_tokens) || data.input_tokens < 0) throw error('Invalid OpenAI input token count.');
      if (data.input_tokens > effectiveInputLimit) throw error('OpenAI care input exceeds verified native capacity.', ERROR_CODES.INPUT_TOKEN_LIMIT_EXCEEDED);
      return { totalTokens: data.input_tokens };
    }
    try {
    const result = parseCare(data);
    if (result.usageMetadata && (result.usageMetadata.promptTokenCount > effectiveInputLimit ||
      result.usageMetadata.candidatesTokenCount + result.usageMetadata.thoughtsTokenCount > cap.output_token_limit)) {
      throw error('OpenAI care usage exceeds verified model capacity.', ERROR_CODES.INPUT_TOKEN_LIMIT_EXCEEDED);
    }
    return result;
    } catch (failure) {
      if (!failure.usageMetadata) failure.usageMetadata = parseUsage(data.usage);
      throw failure;
    }
  }
  return {
    listModels, countTokens, generateContent,
    countCareTokens: opts => care(opts, false),
    generateCareContent: opts => care(opts, true),
    getModelCapabilities
  };
}

module.exports = { createOpenAiClient, getModelCapabilities, OPENAI_MODELS: MODELS };
