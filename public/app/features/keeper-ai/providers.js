const LEGACY_PROVIDER = 'google';
const NAMES = new Map([
  ['google', 'Google'], ['openai', 'OpenAI'], ['azure_foundry', 'Azure AI Foundry'],
  ['opencode_zen', 'OpenCode Zen'], ['openrouter', 'OpenRouter']
]);

export const knownProvider = id => NAMES.has(id);
export const providerDisplayName = id => NAMES.get(id) ?? 'Unknown provider';
export const providerIdOf = value => value && Object.hasOwn(value, 'provider') ? value.provider : LEGACY_PROVIDER;
export const canonicalProviderName = id => knownProvider(id) ? providerDisplayName(id)
  : [...NAMES.values()].includes(id) ? id : 'Unknown provider';

const HOSTED = new Map([
  ['azure_foundry', {
    recipient: 'your Azure AI Foundry deployment on Microsoft Azure',
    catalog: 'Gaia lists only the saved deployment as a candidate, without contacting Azure. The model test checks this exact connection.',
    links: [['Data use and retention', 'https://learn.microsoft.com/en-us/azure/ai-foundry/responsible-ai/openai/data-privacy'], ['Azure pricing', 'https://azure.microsoft.com/en-us/pricing/details/cognitive-services/openai-service/']]
  }],
  ['opencode_zen', {
    recipient: 'OpenCode Zen and its upstream model provider',
    catalog: 'Refreshing reads the authenticated OpenCode Zen catalog and lists only Gaia’s supported paid Console model.',
    links: [['Zen billing and data use', 'https://opencode.ai/docs/zen/']]
  }],
  ['openrouter', {
    recipient: 'OpenRouter and its pinned OpenAI upstream',
    catalog: 'Refreshing reads OpenRouter’s public catalog without sending your key. Report sends use only OpenAI’s standard route with no fallback.',
    links: [['Privacy and logging', 'https://openrouter.ai/docs/guides/privacy/data-collection'], ['Pricing', 'https://openrouter.ai/pricing']]
  }]
]);

export const hostedProvider = id => HOSTED.get(id);
export const hostedByName = name => [...HOSTED].find(([id]) => providerDisplayName(id) === name)?.[1];
export const CARE_UNAVAILABLE = 'AI Care research and comparison aren’t available with this provider. Manual care is still available.';
export const retentionCopy = 'Submitted content may be retained under the applicable service terms and account settings. Zero retention is not guaranteed. Charges may apply.';
