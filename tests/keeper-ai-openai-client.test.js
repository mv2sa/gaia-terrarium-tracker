'use strict';

const { createOpenAiClient, OPENAI_MODELS } = require('../lib/keeper-ai/openai-client');

function response(body, status = 200) {
  const bytes = Buffer.from(JSON.stringify(body));
  return {
    ok: status >= 200 && status < 300, status,
    headers: { get: name => name === 'content-length' ? String(bytes.length) : null },
    body: new ReadableStream({ start(controller) { controller.enqueue(bytes); controller.close(); } })
  };
}
function fakeFetch(responses) {
  const calls = [];
  const fetch = async (url, init) => {
    calls.push({ url, init });
    const next = responses.shift();
    if (typeof next === 'function') return next(url, init);
    return next?.body && typeof next.ok === 'boolean' ? next : response(next);
  };
  fetch.calls = calls;
  return fetch;
}
const key = 'sk-test-secret';
const schema = { type: 'object', properties: { answer: { type: 'string' } }, required: ['answer'], additionalProperties: false };
const common = { key, model: 'gpt-5.4-mini', contents: [{ role: 'user', parts: [{ text: 'hello' }] }], systemInstruction: 'Be concise', schema };

test('OpenAI environment and supported key formats are redacted before projection or diagnostics', () => {
  const { redactText } = require('../lib/keeper-ai/redaction');
  const { redactCredentials } = require('../lib/diagnostics-redaction');
  for (const value of ['OPENAI_API_KEY=synthetic-short-key', `sk-${'a'.repeat(48)}`,
    `sk-proj-${'a'.repeat(48)}`, `sk-svcacct-${'a'.repeat(48)}`]) {
    expect(redactText(value)).not.toContain(value);
    expect(redactCredentials(value)).not.toContain(value);
  }
});

describe('native OpenAI Responses adapter', () => {
  test('lists only account-accessible verified registry models with pinned limits', async () => {
    const fetch = fakeFetch([{ data: [{ id: 'gpt-5.4-mini' }, { id: 'unverified' }, { id: 'gpt-6-astra' }] }]);
    const result = await createOpenAiClient({ fetch }).listModels(key);
    expect(result.models.map(x => x.id)).toEqual(['gpt-5.4-mini', 'gpt-6-astra']);
    expect(result.models[0].input_token_limit).toBe(272000);
    expect(OPENAI_MODELS['gpt-6-astra'].output_token_limit).toBe(128000);
    expect(fetch.calls[0].url).toBe('https://api.openai.com/v1/models');
  });

  test('count and report generation use native endpoints, strict output, store:false and charge once', async () => {
    const fetch = fakeFetch([
      { input_tokens: 12 },
      { status: 'completed', model: 'gpt-5.4-mini', output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '{"answer":"ok"}' }] }], usage: { input_tokens: 12, output_tokens: 3, output_tokens_details: { reasoning_tokens: 0 } } }
    ]);
    const client = createOpenAiClient({ fetch });
    const beforeRequest = jest.fn();
    expect(await client.countTokens({ ...common, beforeRequest })).toEqual({ totalTokens: 12 });
    const generated = await client.generateContent({ ...common, thinkingConfig: { thinkingLevel: 'MINIMAL' }, beforeRequest });
    expect(generated.parsedJson).toEqual({ answer: 'ok' });
    expect(generated.usageMetadata).toMatchObject({ promptTokenCount: 12, candidatesTokenCount: 3, totalTokenCount: 15 });
    expect(beforeRequest).toHaveBeenCalledTimes(2);
    expect(fetch.calls.map(x => x.url)).toEqual([
      'https://api.openai.com/v1/responses/input_tokens', 'https://api.openai.com/v1/responses'
    ]);
    const countBody = JSON.parse(fetch.calls[0].init.body);
    const generateBody = JSON.parse(fetch.calls[1].init.body);
    expect(countBody.input).toEqual(generateBody.input);
    expect(countBody).toEqual(Object.fromEntries(Object.entries(generateBody).filter(([k]) => !['store', 'max_output_tokens'].includes(k))));
    expect(countBody.text.format).toMatchObject({ type: 'json_schema', strict: true });
    expect(generateBody).toMatchObject({ store: false, max_output_tokens: 2000, reasoning: { effort: 'none' } });
    expect(fetch.calls[1].init.redirect).toBe('error');
    expect(fetch.calls[1].init.headers.Authorization).toBe(`Bearer ${key}`);
  });

  test('Astra report count and generation have identical low-reasoning request semantics', async () => {
    const fetch = fakeFetch([
      { input_tokens: 3 },
      { status: 'completed', model: 'gpt-6-astra', output: [{ type: 'reasoning', id: 'opaque-reasoning', summary: [] },
        { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '{"answer":"done"}' }] }], usage: { input_tokens: 3, output_tokens: 8, output_tokens_details: { reasoning_tokens: 7 } } }
    ]);
    const client = createOpenAiClient({ fetch });
    const opts = { ...common, model: 'gpt-6-astra' };
    await client.countTokens(opts);
    await client.generateContent(opts);
    const [count, generation] = fetch.calls.map(c => JSON.parse(c.init.body));
    expect(count).toEqual(Object.fromEntries(Object.entries(generation).filter(([k]) => !['store', 'max_output_tokens'].includes(k))));
    expect(generation.reasoning).toEqual({ effort: 'low' });
  });

  test('native care requires web search, HIGH, completed search evidence and normalizes unicode citation bytes', async () => {
    const text = '🐢 Tortoise';
    const fetch = fakeFetch([
      { input_tokens: 50 },
      { status: 'completed', model: 'gpt-5.4-mini', output: [
        { type: 'web_search_call', status: 'completed' },
        { type: 'message', role: 'assistant', content: [{ type: 'output_text', text, annotations: [{ type: 'url_citation', start_index: 3, end_index: 11, url: 'https://example.org/care', title: 'Care guide' }] }] }
      ], usage: { input_tokens: 50, output_tokens: 20, output_tokens_details: { reasoning_tokens: 4 } } }
    ]);
    const client = createOpenAiClient({ fetch });
    const options = { key, model: 'gpt-5.4-mini', species: 'tortoise', careComparison: 'warm side', beforeRequest: jest.fn() };
    expect(await client.countCareTokens(options)).toEqual({ totalTokens: 50 });
    const result = await client.generateCareContent(options);
    expect(result.content).toBe(text);
    expect(result.supports).toEqual([{ start_byte: 5, end_byte: Buffer.byteLength(text), source_ids: ['O1'] }]);
    expect(result.presentation).toEqual({ provider: 'openai', citations: result.supports });
    expect(result.sources[0]).toMatchObject({ id: 'O1', title: 'Care guide', verified_publisher: false });
    expect(result.usageMetadata).toMatchObject({ promptTokenCount: 50, candidatesTokenCount: 16, thoughtsTokenCount: 4, totalTokenCount: 70, toolUsePromptTokenCount: null });
    const a = JSON.parse(fetch.calls[0].init.body);
    const b = JSON.parse(fetch.calls[1].init.body);
    expect(a).toMatchObject({ model: 'gpt-5.4-mini', tools: [{ type: 'web_search' }], tool_choice: 'required', reasoning: { effort: 'high' } });
    expect(a.input).toEqual(b.input);
    expect(b.input).toEqual([{ role: 'user', content: 'Species: tortoise\n\nCare comparison context:\nwarm side' }]);
    expect(a.instructions).toEqual(b.instructions);
    expect(a).not.toHaveProperty('max_output_tokens');
    expect(a).toEqual(Object.fromEntries(Object.entries(b).filter(([name]) => !['store', 'max_output_tokens'].includes(name))));
    expect(b.store).toBe(false);
    expect(options.beforeRequest).toHaveBeenCalledTimes(2);
  });

  test('native care research sends only species and rejects extra history before dispatch', async () => {
    const fetch = fakeFetch([{ input_tokens: 3 }]);
    const client = createOpenAiClient({ fetch });
    const options = { key, model: 'gpt-5.4-mini', species: 'Synthetic gecko' };
    await client.countCareTokens(options);
    expect(JSON.parse(fetch.calls[0].init.body).input)
      .toEqual([{ role: 'user', content: 'Species: Synthetic gecko' }]);
    await expect(client.countCareTokens({ ...options, history: ['synthetic private history'] }))
      .rejects.toMatchObject({ code: 'CARE_INVALID_RESPONSE' });
    expect(fetch.calls).toHaveLength(1);
  });

  test('refuses unknown models and reports sanitized transport failures without retry', async () => {
    const client = createOpenAiClient({ fetch: fakeFetch([]) });
    await expect(client.countTokens({ ...common, model: 'gpt-unlisted' })).rejects.toMatchObject({ code: 'CARE_NATIVE_CAPABILITY_UNKNOWN' });
    const fetch = fakeFetch([response({ error: { message: key } }, 401)]);
    await expect(createOpenAiClient({ fetch }).listModels(key)).rejects.toMatchObject({ status: 401 });
    expect(fetch.calls).toHaveLength(1);
    try { await createOpenAiClient({ fetch: fakeFetch([response({}, 401)]) }).listModels(key); } catch (e) {
      expect(e.message).not.toContain(key);
    }
  });

  test.each([401, 429, 503])('HTTP %i is surfaced without retry and without provider response secrets', async status => {
    const fetch = fakeFetch([response({ error: { message: key } }, status)]);
    await expect(createOpenAiClient({ fetch }).listModels(key)).rejects.toMatchObject({ status });
    expect(fetch.calls).toHaveLength(1);
  });

  test('fails closed for refusal, missing or malformed usage, invalid source and unexpected output blocks', async () => {
    const options = { key, model: 'gpt-5.4-mini', species: 'gecko' };
    const generate = body => createOpenAiClient({ fetch: fakeFetch([body]) }).generateCareContent(options);
    const base = {
      status: 'completed',
      output: [
        { type: 'web_search_call', status: 'completed' },
      { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'care', annotations: [{ type: 'url_citation', start_index: 0, end_index: 4, url: 'https://example.org' }] }] }
      ]
    };
    await expect(generate({ ...base, output: [{ type: 'refusal' }] })).rejects.toMatchObject({ code: 'CARE_OUTPUT_INCOMPLETE' });
    await expect(generate({ ...base, usage: { input_tokens: -1, output_tokens: 3 } })).rejects.toMatchObject({ code: 'INVALID_RESPONSE' });
    await expect(generate({ ...base, usage: { input_tokens: 2, output_tokens: 1, output_tokens_details: { reasoning_tokens: -1 } } })).rejects.toMatchObject({ code: 'INVALID_RESPONSE' });
    await expect(generate({ ...base, usage: { input_tokens: 2, output_tokens: 1 }, output: base.output.map(x => x.type === 'message' ? { ...x, content: [{ type: 'output_text', text: 'care', annotations: [{ type: 'url_citation', start_index: 0, end_index: 4, url: 'http://127.0.0.1/' }] }] } : x) })).rejects.toMatchObject({ code: 'CARE_INVALID_GROUNDING' });
    await expect(generate({ ...base, usage: { input_tokens: 2, output_tokens: 1 }, output: base.output.map(x => x.type === 'message' ? { ...x, content: [...x.content, { type: 'output_text', text: 'extra' }] } : x) })).rejects.toMatchObject({ code: 'CARE_INVALID_RESPONSE' });
    await expect(generate({ ...base, usage: undefined })).resolves.toMatchObject({ usageMetadata: null });
  });

  test('rejects oversized streamed response, aborts before hook without dispatch, and honors read deadlines', async () => {
    const hook = jest.fn();
    const fetch = jest.fn();
    const client = createOpenAiClient({ fetch, timeoutMs: 10, maxResponseBytes: 4 });
    const controller = new AbortController();
    controller.abort();
    await expect(client.listModels(key, { signal: controller.signal, beforeRequest: hook })).rejects.toMatchObject({ code: 'REQUEST_ABORTED' });
    expect(hook).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
    const oversized = createOpenAiClient({ fetch: async () => ({
      ok: true, status: 200, headers: { get: () => null },
      body: new ReadableStream({ start(c) { c.enqueue(new Uint8Array(8)); c.close(); } })
    }), maxResponseBytes: 4 });
    await expect(oversized.listModels(key)).rejects.toMatchObject({ code: 'RESPONSE_TOO_LARGE' });
    const slow = createOpenAiClient({ fetch: async () => ({
      ok: true, status: 200, headers: { get: () => null },
      body: new ReadableStream({ pull() { return new Promise(() => {}); }, cancel() { return Promise.resolve(); } })
    }), timeoutMs: 10 });
    await expect(slow.listModels(key)).rejects.toMatchObject({ code: 'REQUEST_TIMEOUT' });
  });

  test.each(['constructor', '__proto__', 'toString'])('inherited registry name %s refuses before charging or dispatch', async model => {
    const fetch = jest.fn(), beforeRequest = jest.fn();
    const client = createOpenAiClient({ fetch });
    expect(() => client.getModelCapabilities(model)).toThrow(expect.objectContaining({ code: 'CARE_NATIVE_CAPABILITY_UNKNOWN' }));
    await expect(client.countTokens({ ...common, model, beforeRequest })).rejects.toMatchObject({ code: 'CARE_NATIVE_CAPABILITY_UNKNOWN' });
    await expect(client.generateContent({ ...common, model, beforeRequest })).rejects.toMatchObject({ code: 'CARE_NATIVE_CAPABILITY_UNKNOWN' });
    await expect(client.generateCareContent({ key, model, species: 'gecko', beforeRequest })).rejects.toMatchObject({ code: 'CARE_NATIVE_CAPABILITY_UNKNOWN' });
    expect(beforeRequest).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  test.each(['incomplete', 'invalid-json', 'over-output'])('paid %s report rejection retains inclusive known usage', async kind => {
    const body = { status: kind === 'incomplete' ? 'incomplete' : 'completed',
      output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: kind === 'invalid-json' ? 'invalid' : '{}' }] }],
      usage: { input_tokens: 4, output_tokens: kind === 'over-output' ? 2001 : 10,
        output_tokens_details: { reasoning_tokens: 3 } } };
    await expect(createOpenAiClient({ fetch: fakeFetch([body]) }).generateContent(common))
      .rejects.toMatchObject({ code: 'INVALID_RESPONSE',
        usageMetadata: { promptTokenCount: 4, thoughtsTokenCount: 3,
          candidatesTokenCount: body.usage.output_tokens - 3, totalTokenCount: 4 + body.usage.output_tokens } });
  });

  test('async preflight cancellation does not commit a charge or dispatch', async () => {
    let resolve;
    const ready = new Promise(done => { resolve = done; });
    const commit = jest.fn(), fetch = jest.fn(), controller = new AbortController();
    const pending = createOpenAiClient({ fetch }).listModels(key, {
      signal: controller.signal, beforeRequest: () => ready
    });
    controller.abort();
    resolve(commit);
    await expect(pending).rejects.toMatchObject({ code: 'REQUEST_ABORTED' });
    expect(commit).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  test.each(['DAILY_LIMIT_EXCEEDED', 'STATE_MUTATION_CONFLICT', 'FORBIDDEN'])('local deferred %s remains typed without fetch', async code => {
    const fetch = jest.fn();
    const client = createOpenAiClient({ fetch });
    await expect(client.listModels(key, { beforeRequest: async () => () => {
      throw Object.assign(new Error(code), { code, status: code === 'FORBIDDEN' ? 403 : 429 });
    } })).rejects.toMatchObject({ code });
    expect(fetch).not.toHaveBeenCalled();
  });

  test('timeout owns late fetch and cancellation until settlement without consuming late bytes', async () => {
    let resolveFetch, finishCancel;
    const fetch = jest.fn(() => new Promise(done => { resolveFetch = done; }));
    const cancel = jest.fn(() => new Promise(done => { finishCancel = done; }));
    const getReader = jest.fn();
    const failure = await createOpenAiClient({ fetch, timeoutMs: 5 }).listModels(key).catch(error => error);
    expect(failure.code).toBe('REQUEST_TIMEOUT');
    let settled = false;
    failure.providerSettlement.then(() => { settled = true; });
    resolveFetch({ ok: true, body: { cancel, getReader } });
    await Promise.resolve();
    await Promise.resolve();
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(getReader).not.toHaveBeenCalled();
    expect(settled).toBe(false);
    finishCancel();
    await failure.providerSettlement;
    expect(settled).toBe(true);
  });

  test('malformed open stream is cancelled and remains owned until cancellation settles', async () => {
    let finishCancel;
    const cancel = jest.fn(() => new Promise(done => { finishCancel = done; }));
    const body = new ReadableStream({ start(controller) { controller.enqueue('invalid private chunk'); }, cancel });
    const fetch = jest.fn(async () => ({ ok: true, headers: { get: () => null }, body }));
    const failure = await createOpenAiClient({ fetch }).listModels(key).catch(error => error);
    expect(failure.code).toBe('INVALID_RESPONSE');
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(fetch.mock.calls[0][1].signal.aborted).toBe(true);
    let settled = false;
    failure.providerSettlement.then(() => { settled = true; });
    await Promise.resolve();
    expect(settled).toBe(false);
    finishCancel();
    await failure.providerSettlement;
    expect(settled).toBe(true);
  });
});
