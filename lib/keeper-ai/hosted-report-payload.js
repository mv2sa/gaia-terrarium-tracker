'use strict';

const { LIMITS } = require('./constants');

function invalid() { return Object.assign(new Error('Invalid hosted report request.'), { code: 'INVALID_RESPONSE' }); }

function strictSchema(node) {
  if (!node || typeof node !== 'object' || Array.isArray(node)) throw invalid();
  const out = {};
  for (const key of ['type', 'description', 'enum']) if (node[key] !== undefined) out[key] = node[key];
  if (node.properties !== undefined) {
    if (!node.properties || typeof node.properties !== 'object' || Array.isArray(node.properties)) throw invalid();
    out.properties = Object.fromEntries(Object.entries(node.properties).map(([name, child]) => [name, strictSchema(child)]));
  }
  if (node.items !== undefined) out.items = strictSchema(node.items);
  if (node.type === 'object') {
    out.additionalProperties = false;
    out.required = Object.keys(out.properties || {});
  }
  return out;
}

function buildHostedReportPayload(provider, options, model) {
  if (!Array.isArray(options.contents) || !options.contents.length) throw invalid();
  const messages = options.contents.map(item => {
    if (!item || !['user', 'assistant', 'model'].includes(item.role) || !Array.isArray(item.parts) ||
        !item.parts.length || item.parts.some(part => typeof part?.text !== 'string')) throw invalid();
    const content = item.parts.map(part => part.text).join('\n');
    if (!content) throw invalid();
    return { role: item.role === 'model' ? 'assistant' : item.role, content };
  });
  const instruction = typeof options.systemInstruction === 'string' ? options.systemInstruction :
    options.systemInstruction?.parts?.map(part => part.text).join('\n');
  const schema = strictSchema(options.schema);
  const format = { type: 'json_schema', name: 'keeper_response', strict: true, schema };
  if (provider === 'openrouter') {
    return {
      model, messages: [...(instruction ? [{ role: 'system', content: instruction }] : []), ...messages],
      max_tokens: LIMITS.OUTPUT_TOKENS,
      response_format: { type: 'json_schema', json_schema: { name: format.name, strict: true, schema } },
      provider: { only: ['openai'], allow_fallbacks: false, require_parameters: true, data_collection: 'deny' }
    };
  }
  return { model, input: messages, ...(instruction ? { instructions: instruction } : {}),
    text: { format }, store: false, max_output_tokens: LIMITS.OUTPUT_TOKENS, reasoning: { effort: 'none' } };
}

module.exports = { buildHostedReportPayload };
