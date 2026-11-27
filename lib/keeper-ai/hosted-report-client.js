'use strict';

const { LIMITS } = require('./constants');
const { HOSTED_REQUEST_BYTES, isHostedProvider, isAzureResource, isAzureDeployment, isHostedModelId } = require('./hosted-provider-policy');
const { buildHostedReportPayload } = require('./hosted-report-payload');
const { createProviderHttpTransport } = require('./provider-http-transport');
const { attachRejection } = require('./rejection');

function error(message, code = 'INVALID_RESPONSE') { return Object.assign(new Error(message), { code }); }
function outputError(message, reason) {
  return attachRejection(Object.assign(error(message), { status: 502 }), 'provider_output', reason);
}
function keyHeader(key, azure = false) {
  if (typeof key !== 'string' || !key.trim() || !/^[\x21-\x7e]+$/.test(key)) throw error('Hosted provider key is required.', 'KEY_REQUIRED');
  return azure ? { 'api-key': key.trim() } : { Authorization: `Bearer ${key.trim()}` };
}
function azureConnection(connection) {
  if (!isAzureResource(connection?.resource) || !isAzureDeployment(connection?.deployment)) throw error('Invalid Azure connection.');
  return connection;
}
const MODEL_INPUT_LIMIT = 272000;
function candidate(id) { return { id, name: 'GPT-5.4 Mini', input_token_limit: MODEL_INPUT_LIMIT, output_token_limit: 128000 }; }
function usageOf(usage, router, inputLimit) {
  const input = router ? usage?.prompt_tokens : usage?.input_tokens;
  const output = router ? usage?.completion_tokens : usage?.output_tokens;
  const reasoning = (router ? usage?.completion_tokens_details?.reasoning_tokens : usage?.output_tokens_details?.reasoning_tokens) ?? 0;
  if (![input, output, reasoning].every(n => Number.isSafeInteger(n) && n >= 0) ||
      input > inputLimit || reasoning > output || output > LIMITS.OUTPUT_TOKENS || !Number.isSafeInteger(input + output)) throw outputError('Invalid hosted provider usage.', 'INVALID_OUTPUT_USAGE');
  return { promptTokenCount: input, candidatesTokenCount: output - reasoning, thoughtsTokenCount: reasoning,
    thinkingTokenCount: reasoning, totalTokenCount: input + output, toolUsePromptTokenCount: null };
}
function parseResult(data, provider, inputLimit) {
  const router = provider === 'openrouter';
  const usageMetadata = usageOf(data?.usage, router, inputLimit);
  try {
    const identities = router ? ['openai/gpt-5.4-mini', 'openai/gpt-5.4-mini-2026-03-17', 'gpt-5.4-mini', 'gpt-5.4-mini-2026-03-17'] :
      ['gpt-5.4-mini', 'gpt-5.4-mini-2026-03-17'];
    if (!identities.includes(data.model) || (router && data.provider != null && (typeof data.provider !== 'string' || data.provider.toLowerCase() !== 'openai'))) throw outputError('Hosted provider model identity mismatch.', 'INVALID_OUTPUT_PARTS');
    let text;
    if (router) {
      if (data.choices?.[0]?.finish_reason === 'length') throw outputError('Hosted provider output was truncated.', 'OUTPUT_TRUNCATED');
      if (!Array.isArray(data.choices) || data.choices.length !== 1 || data.choices[0]?.finish_reason !== 'stop' ||
          data.choices[0]?.message?.role !== 'assistant' || data.choices[0]?.message?.refusal || data.choices[0]?.message?.tool_calls) throw outputError('Invalid hosted provider output.', 'INVALID_OUTPUT_PARTS');
      text = data.choices[0].message.content;
    } else {
      if (data.status === 'incomplete' && data.incomplete_details?.reason === 'max_output_tokens') {
        throw outputError('Hosted provider output was truncated.', 'OUTPUT_TRUNCATED');
      }
      if (data.status !== 'completed' || data.incomplete_details || !Array.isArray(data.output) ||
          data.output.some(item => !['message', 'reasoning'].includes(item?.type))) throw outputError('Invalid hosted provider output.', 'INVALID_OUTPUT_PARTS');
      const messages = data.output.filter(item => item.type === 'message');
      if (messages.length !== 1 || messages[0].role !== 'assistant' || !Array.isArray(messages[0].content) ||
          messages[0].content.length !== 1 || messages[0].content[0]?.type !== 'output_text') throw outputError('Invalid hosted provider output.', 'INVALID_OUTPUT_PARTS');
      text = messages[0].content[0].text;
    }
    let parsedJson;
    try { if (typeof text !== 'string') throw new Error(); parsedJson = JSON.parse(text); } catch (_) { throw outputError('Invalid hosted provider output JSON.', 'INVALID_OUTPUT_JSON'); }
    if (!parsedJson || typeof parsedJson !== 'object' || Array.isArray(parsedJson) || !Object.keys(parsedJson).length) throw outputError('Invalid hosted provider output JSON.', 'INVALID_OUTPUT_JSON');
    return { parsedJson, usageMetadata, modelVersion: data.model };
  } catch (e) { e.usageMetadata = usageMetadata; throw e; }
}

function createHostedReportClient({ provider, fetch = globalThis.fetch } = {}) {
  if (!isHostedProvider(provider)) throw error('Unsupported hosted provider.');
  const request = createProviderHttpTransport({ fetch });
  async function listModels(key, { connection, beforeRequest, signal } = {}) {
    if (signal?.aborted) throw error('Request aborted.', 'REQUEST_ABORTED');
    if (provider === 'azure_foundry') return { models: [candidate(azureConnection(connection).deployment)] };
    const router = provider === 'openrouter';
    const headers = { Accept: 'application/json', ...(router ? {} : keyHeader(key)) };
    const data = await request(router ? 'https://openrouter.ai/api/v1/models' : 'https://opencode.ai/inference/v1/models',
      { headers, beforeRequest, signal });
    if (!Array.isArray(data?.data)) throw outputError('Invalid hosted provider catalog.', 'INVALID_OUTPUT_PARTS');
    const id = router ? 'openai/gpt-5.4-mini' : 'gpt-5.4-mini';
    return { models: data.data.some(model => model?.id === id) ? [candidate(id)] : [] };
  }
  async function generateContent(options = {}) {
    const id = typeof options.model === 'string' ? options.model : options.model?.id;
    if (!isHostedModelId(provider, id)) throw error('Unsupported hosted provider model.', 'CARE_NATIVE_CAPABILITY_UNKNOWN');
    const azure = provider === 'azure_foundry', router = provider === 'openrouter';
    const connection = azure ? azureConnection(options.connection) : null;
    if (azure && id !== connection.deployment) throw error('Azure deployment does not match selected model.');
    const inputLimit = options.inputTokenLimit === undefined ? MODEL_INPUT_LIMIT : options.inputTokenLimit;
    if (!Number.isSafeInteger(inputLimit) || inputLimit <= 0) throw error('Invalid hosted model input limit.');
    const headers = { ...keyHeader(options.key, azure), Accept: 'application/json', 'Content-Type': 'application/json' };
    let body;
    try { body = JSON.stringify(buildHostedReportPayload(provider, options, id)); } catch (e) {
      if (e?.code) throw e;
      throw error('Invalid hosted report request.');
    }
    if (Buffer.byteLength(body, 'utf8') > HOSTED_REQUEST_BYTES) throw error('Hosted report request exceeds byte limit.', 'INPUT_TOKEN_LIMIT_EXCEEDED');
    const url = azure ? `https://${connection.resource}.openai.azure.com/openai/v1/responses` :
      router ? 'https://openrouter.ai/api/v1/chat/completions' : 'https://opencode.ai/inference/openai/v1/responses';
    const data = await request(url, { method: 'POST', headers, body, beforeRequest: options.beforeRequest, signal: options.signal });
    return parseResult(data, provider, Math.min(inputLimit, MODEL_INPUT_LIMIT));
  }
  return { listModels, generateContent };
}

module.exports = { createHostedReportClient };
