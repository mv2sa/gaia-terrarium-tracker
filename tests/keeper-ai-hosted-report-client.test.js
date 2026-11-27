'use strict';

const { createHostedReportClient } = require('../lib/keeper-ai/hosted-report-client');
const { buildResponseJsonSchema } = require('../lib/keeper-ai/response-schema');
const { isAzureResource, isAzureDeployment, isHostedModelId, HOSTED_REQUEST_BYTES } = require('../lib/keeper-ai/hosted-provider-policy');

function response(data, status = 200) {
  const bytes = Buffer.from(JSON.stringify(data));
  return { ok: status === 200, status, headers: { get: () => null },
    body: new ReadableStream({ start(c) { c.enqueue(bytes); c.close(); } }) };
}
const schema = buildResponseJsonSchema(['E1']);
const base = { key: 'synthetic-key', model: 'gpt-5.4-mini', contents: [{ role: 'user', parts: [{ text: 'hello' }] }], systemInstruction: 'safe', schema };
const good = { model: 'gpt-5.4-mini-2026-03-17', status: 'completed',
  output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '{"answer":"ok"}' }] }],
  usage: { input_tokens: 10, output_tokens: 5, output_tokens_details: { reasoning_tokens: 2 } } };

test.each(['azure_foundry', 'opencode_zen', 'openrouter'])('%s enforces effective input ceiling before exposing usage', async provider => {
  const model = provider === 'openrouter' ? 'openai/gpt-5.4-mini' : provider === 'azure_foundry' ? 'mini' : 'gpt-5.4-mini';
  const connection = provider === 'azure_foundry' ? { resource: 'sample', deployment: 'mini' } : undefined;
  const router = provider === 'openrouter';
  const make = (input, wrong = false) => router
    ? { model: wrong ? 'wrong' : model, choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: '{"answer":"ok"}' } }], usage: { prompt_tokens: input, completion_tokens: 5 } }
    : { ...good, model: wrong ? 'wrong' : good.model, usage: { input_tokens: input, output_tokens: 5 } };
  const fetch = jest.fn();
  const client = createHostedReportClient({ provider, fetch });
  if (provider !== 'azure_foundry') fetch.mockResolvedValueOnce(response({ data: [{ id: model }] }));
  const cap = (await client.listModels(base.key, { connection })).models[0].input_token_limit;
  for (const wrong of [false, true]) {
    fetch.mockResolvedValueOnce(response(make(cap + 1, wrong)));
    const failure = await client.generateContent({ ...base, model, connection }).catch(e => e);
    expect(failure).toMatchObject({ code: 'INVALID_RESPONSE', status: 502, rejection: { reason: 'INVALID_OUTPUT_USAGE' } });
    expect(failure.usageMetadata).toBeUndefined();
  }
  fetch.mockResolvedValueOnce(response(make(cap)));
  expect((await client.generateContent({ ...base, model, connection })).usageMetadata.promptTokenCount).toBe(cap);
  fetch.mockResolvedValueOnce(response(make(11)));
  await expect(client.generateContent({ ...base, model, connection, inputTokenLimit: 10 })).rejects.toMatchObject({ rejection: { reason: 'INVALID_OUTPUT_USAGE' } });
});

test('policy rejects URLs and bounds resource and deployment', () => {
  for (const value of ['https://evil.test', 'evil.test', 'Aname', 'a', '-evil', 'evil-', 'a'.repeat(64)]) expect(isAzureResource(value)).toBe(false);
  expect(isAzureResource('abc-123')).toBe(true);
  expect(isAzureDeployment('dep_1')).toBe(true);
  expect(isAzureDeployment('gpt-5.4-mini')).toBe(true);
  expect(isAzureDeployment('.invalid')).toBe(false);
  expect(isAzureDeployment('../bad')).toBe(false);
  expect(isHostedModelId('openrouter', 'openai/gpt-5.4-mini')).toBe(true);
  expect(isHostedModelId('constructor', 'gpt-5.4-mini')).toBe(false);
});

test.each(['bad key', 'bad\nkey', 'kéy', '\u007f'])('invalid key cannot debit or dispatch', async key => {
  const fetch = jest.fn(), beforeRequest = jest.fn();
  const client = createHostedReportClient({ provider: 'opencode_zen', fetch });
  await expect(client.generateContent({ ...base, key, beforeRequest })).rejects.toMatchObject({ code: 'KEY_REQUIRED' });
  expect(beforeRequest).not.toHaveBeenCalled();
  expect(fetch).not.toHaveBeenCalled();
});

test.each([
  [{ ...good, model: 'private.invalid' }, 'INVALID_OUTPUT_PARTS'],
  [{ ...good, status: 'incomplete' }, 'INVALID_OUTPUT_PARTS'],
  [{ ...good, usage: { input_tokens: 1, output_tokens: -1 } }, 'INVALID_OUTPUT_USAGE'],
  [{ ...good, output: [{ type: 'message', role: 'assistant', content: [{ type: 'refusal', refusal: 'private' }] }] }, 'INVALID_OUTPUT_PARTS'],
  [{ ...good, output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'private non-JSON' }] }] }, 'INVALID_OUTPUT_JSON']
])('hosted rejection uses bounded diagnostic', async (data, reason) => {
  const fetch = jest.fn(async () => response(data));
  const failure = await createHostedReportClient({ provider: 'opencode_zen', fetch }).generateContent(base).catch(e => e);
  expect(failure).toMatchObject({ status: 502, code: 'INVALID_RESPONSE', rejection: { stage: 'provider_output', reason } });
  expect(failure.message).not.toContain('private');
  expect(failure.usageMetadata).toEqual(reason === 'INVALID_OUTPUT_USAGE' ? undefined :
    expect.objectContaining({ promptTokenCount: 10, totalTokenCount: 15 }));
  expect(fetch).toHaveBeenCalledTimes(1);
});

test('Azure local catalog never dispatches and invalid connection cannot send credentials', async () => {
  const fetch = jest.fn(), beforeRequest = jest.fn();
  const client = createHostedReportClient({ provider: 'azure_foundry', fetch });
  expect(await client.listModels('key', { connection: { resource: 'sample', deployment: 'mini' }, beforeRequest })).toEqual({
    models: [{ id: 'mini', name: 'GPT-5.4 Mini', input_token_limit: 272000, output_token_limit: 128000 }]
  });
  await expect(client.generateContent({ ...base, model: 'mini', connection: { resource: 'sample.evil.com', deployment: 'mini' }, beforeRequest })).rejects.toMatchObject({ code: 'INVALID_RESPONSE' });
  expect(fetch).not.toHaveBeenCalled(); expect(beforeRequest).not.toHaveBeenCalled();
});

test.each([
  ['azure_foundry', 'mini', { resource: 'sample', deployment: 'mini' }, 'https://sample.openai.azure.com/openai/v1/responses'],
  ['opencode_zen', 'gpt-5.4-mini', undefined, 'https://opencode.ai/inference/openai/v1/responses']
])('%s sends exact endpoint and preserves complete nested schema', async (provider, model, connection, url) => {
  const fetch = jest.fn(async () => response(good)), beforeRequest = jest.fn();
  const result = await createHostedReportClient({ provider, fetch }).generateContent({ ...base, model, connection, beforeRequest });
  expect(result).toMatchObject({ parsedJson: { answer: 'ok' }, usageMetadata: { candidatesTokenCount: 3, thoughtsTokenCount: 2 } });
  const [actual, init] = fetch.mock.calls[0];
  expect(actual).toBe(url); expect(init.redirect).toBe('error');
  expect(provider === 'azure_foundry' ? init.headers['api-key'] : init.headers.Authorization).toBe(provider === 'azure_foundry' ? base.key : `Bearer ${base.key}`);
  const body = JSON.parse(init.body);
  expect(body).toMatchObject({ store: false, max_output_tokens: 2000, reasoning: { effort: 'none' } });
  expect(Object.keys(body.text.format.schema.properties)).toEqual(Object.keys(schema.properties));
  expect(Object.keys(body.text.format.schema.properties.evidence_backed_findings.items.properties)).toEqual(Object.keys(schema.properties.evidence_backed_findings.items.properties));
  expect(beforeRequest).toHaveBeenCalledTimes(1);
});

test('OpenRouter catalog is public, inference is pinned and rejects other providers', async () => {
  const result = { model: 'openai/gpt-5.4-mini', provider: 'OpenAI', choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: '{"answer":"ok"}' } }], usage: { prompt_tokens: 2, completion_tokens: 4, completion_tokens_details: { reasoning_tokens: 1 } } };
  const fetch = jest.fn().mockResolvedValueOnce(response({ data: [{ id: 'other' }, { id: 'openai/gpt-5.4-mini' }] })).mockResolvedValueOnce(response(result)).mockResolvedValueOnce(response({ ...result, provider: 'evil' }));
  const client = createHostedReportClient({ provider: 'openrouter', fetch });
  expect((await client.listModels('secret')).models).toHaveLength(1);
  expect(fetch.mock.calls[0][1].headers).not.toHaveProperty('Authorization');
  const opts = { ...base, model: 'openai/gpt-5.4-mini' };
  expect((await client.generateContent(opts)).parsedJson.answer).toBe('ok');
  const [url, init] = fetch.mock.calls[1];
  expect(url).toBe('https://openrouter.ai/api/v1/chat/completions');
  expect(JSON.parse(init.body).provider).toEqual({ only: ['openai'], allow_fallbacks: false, require_parameters: true, data_collection: 'deny' });
  await expect(client.generateContent(opts)).rejects.toMatchObject({ code: 'INVALID_RESPONSE' });
});

test('Zen catalog filters model and uses authenticated endpoint', async () => {
  const fetch = jest.fn(async () => response({ data: [{ id: 'gpt-5.4-mini' }, { id: 'arbitrary' }] }));
  const models = await createHostedReportClient({ provider: 'opencode_zen', fetch }).listModels('key');
  expect(models.models.map(x => x.id)).toEqual(['gpt-5.4-mini']);
  expect(fetch.mock.calls[0][0]).toBe('https://opencode.ai/inference/v1/models');
  expect(fetch.mock.calls[0][1].headers.Authorization).toBe('Bearer key');
});

test('exact UTF-8 serialized request bound is enforced before charge and dispatch', async () => {
  const fetch = jest.fn(async () => response(good)), beforeRequest = jest.fn();
  const client = createHostedReportClient({ provider: 'opencode_zen', fetch });
  await client.generateContent({ ...base, beforeRequest, contents: [{ role: 'user', parts: [{ text: 'é' }] }] });
  const overhead = Buffer.byteLength(fetch.mock.calls[0][1].body) - 2;
  const exact = 'é'.repeat(Math.floor((HOSTED_REQUEST_BYTES - overhead) / 2)) + 'x'.repeat((HOSTED_REQUEST_BYTES - overhead) % 2);
  await client.generateContent({ ...base, beforeRequest, contents: [{ role: 'user', parts: [{ text: exact }] }] });
  expect(Buffer.byteLength(fetch.mock.calls[1][1].body)).toBe(HOSTED_REQUEST_BYTES);
  await expect(client.generateContent({ ...base, beforeRequest, contents: [{ role: 'user', parts: [{ text: exact + 'x' }] }] })).rejects.toMatchObject({ code: 'INPUT_TOKEN_LIMIT_EXCEEDED' });
  expect(fetch).toHaveBeenCalledTimes(2); expect(beforeRequest).toHaveBeenCalledTimes(2);
});

test.each([
  { ...good, model: 'deployment-alias' },
  { ...good, model: 'https://evil.test' },
  { ...good, usage: { input_tokens: -1, output_tokens: 1 } },
  { ...good, usage: { input_tokens: 1, output_tokens: 2001 } },
  { ...good, usage: { input_tokens: 1, output_tokens: 2, output_tokens_details: { reasoning_tokens: 3 } } },
  { ...good, status: 'incomplete' }
])('rejects malformed identity, output or usage', async data => {
  const client = createHostedReportClient({ provider: 'opencode_zen', fetch: async () => response(data) });
  await expect(client.generateContent(base)).rejects.toMatchObject({ code: 'INVALID_RESPONSE' });
});

test('sanitized HTTP failure does not retry and abort skips admission', async () => {
  const fetch = jest.fn(async () => response({ secret: base.key }, 429)), beforeRequest = jest.fn();
  const client = createHostedReportClient({ provider: 'opencode_zen', fetch });
  const failure = await client.generateContent({ ...base, beforeRequest }).catch(e => e);
  expect(failure).toMatchObject({ code: 'HOSTED_PROVIDER_API_ERROR', status: 429 });
  expect(failure.message).not.toContain(base.key);
  expect(fetch).toHaveBeenCalledTimes(1);
  const controller = new AbortController(); controller.abort();
  await expect(client.generateContent({ ...base, signal: controller.signal, beforeRequest })).rejects.toMatchObject({ code: 'REQUEST_ABORTED' });
  expect(beforeRequest).toHaveBeenCalledTimes(1);
});

test('local validation refuses malformed contents, schema, selection and connection before admission', async () => {
  const fetch = jest.fn(), beforeRequest = jest.fn();
  const client = createHostedReportClient({ provider: 'opencode_zen', fetch });
  for (const patch of [
    { model: 'unknown' }, { contents: [] }, { contents: [{}] },
    { contents: [{ role: 'user', parts: [{ text: 1 }] }] },
    { contents: [{ role: 'user', parts: [{ text: '' }] }] },
    { schema: null }, { schema: { type: 'object', properties: null } }, { schema: { type: 'array', items: null } }
  ]) await expect(client.generateContent({ ...base, ...patch, beforeRequest })).rejects.toHaveProperty('code');
  await expect(createHostedReportClient({ provider: 'azure_foundry', fetch }).generateContent({
    ...base, model: 'other', connection: { resource: 'sample', deployment: 'mini' }, beforeRequest
  })).rejects.toHaveProperty('code');
  expect(() => createHostedReportClient({ provider: 'unknown', fetch })).toThrow();
  expect(fetch).not.toHaveBeenCalled(); expect(beforeRequest).not.toHaveBeenCalled();
});

test('router rejects truncation, refusal, tool calls, malformed usage and output', async () => {
  const goodRouter = { model: 'openai/gpt-5.4-mini', provider: 'openai', choices: [{ finish_reason: 'stop',
    message: { role: 'assistant', content: '{"answer":"ok"}' } }], usage: { prompt_tokens: 2, completion_tokens: 4 } };
  const cases = [
    [{ ...goodRouter, choices: [{ finish_reason: 'length' }] }, 'OUTPUT_TRUNCATED'],
    [{ ...goodRouter, choices: [{ finish_reason: 'stop', message: { role: 'assistant', refusal: 'private' } }] }, 'INVALID_OUTPUT_PARTS'],
    [{ ...goodRouter, choices: [{ finish_reason: 'stop', message: { role: 'assistant', tool_calls: [{}] } }] }, 'INVALID_OUTPUT_PARTS'],
    [{ ...goodRouter, choices: [] }, 'INVALID_OUTPUT_PARTS'],
    [{ ...goodRouter, usage: null }, 'INVALID_OUTPUT_USAGE'],
    [{ ...goodRouter, choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: '[]' } }] }, 'INVALID_OUTPUT_JSON']
  ];
  for (const [value, reason] of cases) {
    const client = createHostedReportClient({ provider: 'openrouter', fetch: async () => response(value) });
    await expect(client.generateContent({ ...base, model: 'openai/gpt-5.4-mini' })).rejects.toMatchObject({ rejection: { reason } });
  }
});

test('catalog errors and absent curated model fail safely', async () => {
  const client = createHostedReportClient({ provider: 'opencode_zen', fetch: jest.fn()
    .mockResolvedValueOnce(response({ data: [{ id: 'untrusted' }] })).mockResolvedValueOnce(response({ data: 'private' })) });
  expect(await client.listModels('key')).toEqual({ models: [] });
  await expect(client.listModels('key')).rejects.toMatchObject({ status: 502, rejection: { reason: 'INVALID_OUTPUT_PARTS' } });
  const aborted = new AbortController(); aborted.abort();
  await expect(client.listModels('key', { signal: aborted.signal })).rejects.toMatchObject({ code: 'REQUEST_ABORTED' });
});

test('structured instruction parts and assistant history survive the serialized payload', async () => {
  const fetch = jest.fn(async () => response(good));
  const client = createHostedReportClient({ provider: 'opencode_zen', fetch });
  await client.generateContent({ ...base, model: { id: 'gpt-5.4-mini' },
    systemInstruction: { parts: [{ text: 'one' }, { text: 'two' }] },
    contents: [{ role: 'model', parts: [{ text: 'previous' }] }, { role: 'user', parts: [{ text: 'follow-up' }] }] });
  expect(JSON.parse(fetch.mock.calls[0][1].body)).toMatchObject({
    instructions: 'one\ntwo', input: [{ role: 'assistant', content: 'previous' }, { role: 'user', content: 'follow-up' }]
  });
  await client.generateContent({ ...base, systemInstruction: undefined });
  expect(JSON.parse(fetch.mock.calls[1][1].body)).not.toHaveProperty('instructions');
  const cyclicSchema = { type: 'string', enum: [] }; cyclicSchema.enum.push(cyclicSchema);
  await expect(client.generateContent({ ...base, schema: cyclicSchema })).rejects.toMatchObject({ code: 'INVALID_RESPONSE' });
});
