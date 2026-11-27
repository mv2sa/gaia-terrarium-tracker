'use strict';

const HOSTED_PROVIDER_IDS = Object.freeze(['azure_foundry', 'opencode_zen', 'openrouter']);
const HOSTED_REQUEST_BYTES = 65536;

function isHostedProvider(id) {
  return HOSTED_PROVIDER_IDS.includes(id);
}
function isAzureResource(value) {
  return typeof value === 'string' && /^(?=.{2,63}$)[a-z0-9](?:[a-z0-9-]*[a-z0-9])$/.test(value);
}
function isAzureDeployment(value) {
  return typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(value);
}
function isHostedModelId(provider, id) {
  if (provider === 'azure_foundry') return isAzureDeployment(id);
  if (provider === 'opencode_zen') return id === 'gpt-5.4-mini';
  if (provider === 'openrouter') return id === 'openai/gpt-5.4-mini';
  return false;
}

module.exports = { HOSTED_PROVIDER_IDS, HOSTED_REQUEST_BYTES, isHostedProvider, isAzureResource, isAzureDeployment, isHostedModelId };
