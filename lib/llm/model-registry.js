'use strict';

// Frozen labels for reading historical generation provenance. No routing,
// eligibility, credentials, endpoints or provider execution belongs here.
const LABELS = Object.freeze({
  gemini: 'Google Gemini', cloudflare: 'Cloudflare Workers AI', nvidia: 'NVIDIA',
  'github-models': 'GitHub Models', mistral: 'Mistral', cerebras: 'Cerebras',
  openrouter: 'OpenRouter', 'agy-cli': 'Agy CLI', 'copilot-cli': 'Copilot CLI', ollama: 'Ollama'
});
const LEGACY_MODES = Object.freeze({
  'agy-gemini-3.5-flash-high': { provider: 'agy-cli', model: 'Gemini 3.5 Flash (High)' },
  'agy-gemini-3.5-flash-medium': { provider: 'agy-cli', model: 'Gemini 3.5 Flash (Medium)' },
  'agy-gemini-3.5-flash-low': { provider: 'agy-cli', model: 'Gemini 3.5 Flash (Low)' },
  'copilot-gpt-5.5-high': { provider: 'copilot-cli', model: 'gpt-5.5' },
  'copilot-claude-opus-4.8-high': { provider: 'copilot-cli', model: 'claude-opus-4.8' }
});

function providerInfo(id) {
  return Object.prototype.hasOwnProperty.call(LABELS, id) ? { id, label: LABELS[id] } : null;
}

function modeInfo(id) {
  return Object.prototype.hasOwnProperty.call(LEGACY_MODES, id) ? { id, ...LEGACY_MODES[id] } : null;
}

module.exports = { providerInfo, modeInfo };
