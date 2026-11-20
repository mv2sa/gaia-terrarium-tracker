import { experimentalFeatureEnabled } from '../../core/experimental-access.js';
export const providerDisplayName = id => id === 'openai' ? 'OpenAI' : 'Google';

const CARE_VALIDATION_LABELS = new Map([
  ['not_tested', 'Not tested'],
  ['unsupported', 'Not supported'],
  ['contract_changed', 'Retest needed'],
  ['validated', 'Qualified']
]);

export function selectedProviderSettings(s, envelope) {
  s.envelope = envelope;
  s.provider ||= envelope.provider || 'google';
  const active = envelope.provider || 'google';
  const record = envelope.providers?.[s.provider] || (s.provider !== active
    ? { configured: false, model: null, model_name: null, validated: false, validation_state: 'not_tested', capabilities: undefined } : null);
  return { ...envelope, ...(record || {}), provider: s.provider,
    enabled: s.provider === active && envelope.enabled === true,
    ...(record?.care ? { capabilities: { care: record.care } } : {}) };
}

export function renderProviderSettings(ctx) {
  const s = ctx.state.keeperSettings, doc = ctx.deps.document;
  const select = doc.getElementById('keeper-provider'); if (!select) return;
  select.value = s.provider || 'google';
  const active = s.envelope?.provider || 'google';
  const name = providerDisplayName(s.provider);
  const blocked = Boolean(s.busy || s.keyConfirmation || !s.data || !s.ports.isOwner() || !s.ports.isAuthenticated() || s.ports.isDemo() || !experimentalFeatureEnabled(ctx, 'keeper_ai'));
  select.disabled = blocked;
  doc.getElementById('keeper-provider-state').textContent = `Active provider: ${providerDisplayName(active)}. ${['google', 'openai'].map(id => `${providerDisplayName(id)} key: ${s.envelope?.providers?.[id]?.configured === true || (!s.envelope?.providers && id === 'google' && s.envelope?.configured) ? 'saved' : 'not connected'}`).join(' · ')}. No automatic fallback.`;
  const activate = doc.getElementById('keeper-activate-provider');
  activate.disabled = blocked || s.provider === active;
  activate.textContent = s.provider === active ? `${name} is active` : `Make ${name} active`;
  const dataUse = doc.getElementById('keeper-data-use');
  dataUse.querySelector('summary').textContent = `${name} data use and key storage`;
  for (const section of dataUse.querySelectorAll('[data-provider-disclosure]')) section.hidden = section.dataset.providerDisclosure !== s.provider;
  const label = doc.querySelector('label[for="keeper-api-key"]'); if (label) label.textContent = `New ${name} API key`;
  const consent = doc.querySelector('#keeper-key-consent + .keeper-check-label');
  if (consent) consent.textContent = `I have read the ${name} data-use information above and agree to connect this key.`;
  const keyHelp = doc.getElementById('keeper-key-help');
  if (keyHelp) keyHelp.textContent = s.provider === active ? 'Write-only. A changed active key disables AI and requires new model tests.'
    : 'Write-only. This inactive provider’s key does not replace the active key or change its tests and shared allowance.';
  const care = s.data?.capabilities?.care;
  const careState = doc.getElementById('keeper-care-test-state');
  if (careState) {
    const label = CARE_VALIDATION_LABELS.get(care?.validation_state ?? 'not_tested') ?? 'Status unavailable';
    careState.textContent = `Care research: ${label}.`;
  }
  const test = doc.getElementById('keeper-test-care');
  if (test) test.disabled = Boolean(blocked || !s.ports.api.testCare || !s.data?.configured || !s.data?.model || care?.validation_state === 'unsupported');
}
