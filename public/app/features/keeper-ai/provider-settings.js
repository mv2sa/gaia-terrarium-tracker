import { experimentalFeatureEnabled } from '../../core/experimental-access.js';
import { disclosureLinks, hostedKeySections } from './key-consent.js';
import { CARE_UNAVAILABLE, hostedProvider, knownProvider, providerDisplayName, providerIdOf } from './providers.js';

const CARE_VALIDATION_LABELS = new Map([
  ['not_tested', 'Not tested'],
  ['unsupported', 'Not supported'],
  ['contract_changed', 'Retest needed'],
  ['validated', 'Qualified']
]);

export function selectedProviderSettings(s, envelope) {
  s.envelope = envelope;
  const active = providerIdOf(envelope);
  s.provider ??= active;
  if (!knownProvider(active) || !knownProvider(s.provider)) return null;
  if (!envelope.providers && s.provider === active) return { ...envelope, provider: active };
  const record = envelope.providers?.[s.provider];
  if (record && Object.hasOwn(record, 'provider') && record.provider !== s.provider) return null;
  // Only allowance and cooldown are shared. Do not inherit a missing field from the active provider.
  const { usage, daily_limit, cooldown_remaining_seconds } = envelope;
  return { configured: false, model: null, model_name: null, validated: false, validation_state: 'not_tested',
    ...record, usage, daily_limit, cooldown_remaining_seconds, provider: s.provider,
    enabled: envelope.provider_selection_required !== true && s.provider === active && envelope.enabled === true,
    capabilities: record?.capabilities ?? (record?.care ? { care: record.care } : undefined) };
}

export function renderProviderSettings(ctx) {
  const s = ctx.state.keeperSettings, doc = ctx.deps.document;
  const select = doc.getElementById('keeper-provider'); if (!select) return;
  const provider = s.provider ?? providerIdOf(s.envelope), active = providerIdOf(s.envelope);
  const isActive = s.envelope?.provider_selection_required !== true && provider === active;
  select.value = provider;
  const name = providerDisplayName(provider), hosted = hostedProvider(provider);
  const blocked = Boolean(s.busy || s.keyConfirmation || !s.data || !s.ports.isOwner() || !s.ports.isAuthenticated() || s.ports.isDemo() || !experimentalFeatureEnabled(ctx, 'keeper_ai'));
  select.disabled = blocked;
  const activeCopy = s.envelope?.provider_selection_required === true ? 'No active provider. Choose one to continue.' : `Active provider: ${providerDisplayName(active)}.`;
  const activeState = doc.getElementById('keeper-provider-state');
  if (activeState.textContent !== activeCopy) activeState.textContent = activeCopy;
  doc.getElementById('keeper-provider-keys').textContent = [...select.options].map(({ value: id }) =>
    `${providerDisplayName(id)} key: ${s.envelope?.providers?.[id]?.configured === true || (!s.envelope?.providers && id === active && s.envelope?.configured) ? 'saved' : 'not connected'}`).join(' · ');
  const activate = doc.getElementById('keeper-activate-provider');
  activate.disabled = blocked || isActive || s.editConnection;
  activate.textContent = isActive ? `${name} is active` : `Make ${name} active`;
  const dataUse = doc.getElementById('keeper-data-use');
  dataUse.querySelector('summary').textContent = `${name} data use and key storage`;
  dataUse.querySelector('[data-provider-disclosure="hosted"]').hidden = !hosted;
  for (const section of dataUse.querySelectorAll('[data-provider-disclosure]:not([data-provider-disclosure="hosted"])')) section.hidden = section.dataset.providerDisclosure !== provider;
  if (hosted) renderHostedDisclosure(doc, provider, hosted);
  const label = doc.querySelector('label[for="keeper-api-key"]'); if (label) label.textContent = `New ${name} API key`;
  const consent = doc.querySelector('#keeper-key-consent + .keeper-check-label');
  if (consent) consent.textContent = `I have read the ${name} data-use information above and agree to connect this key.`;
  const keyHelp = doc.getElementById('keeper-key-help');
  const keyEffects = s.editConnection ? 'A new key entry is required to save either name. Your saved connection stays in place until you save.'
    : isActive ? 'Write-only. A changed active key disables AI and requires new model tests.'
    : 'Write-only. This inactive provider’s key does not replace the active key or change its tests and shared allowance.';
  if (keyHelp) keyHelp.textContent = hosted ? `Paste the full key as issued, with no spaces or line breaks. ${keyEffects}` : keyEffects;
  renderProviderActions(doc, s, provider, hosted, blocked);
}

function renderHostedDisclosure(doc, provider, hosted) {
  const entry = doc.querySelector('[data-provider-disclosure="hosted"]');
  if (entry.dataset.shownProvider === provider) return;
  entry.replaceChildren(...hostedKeySections(provider).map(({ body }) => Object.assign(doc.createElement('p'), { textContent: body })), disclosureLinks(doc, hosted.links));
  entry.dataset.shownProvider = provider;
}

function renderProviderActions(doc, s, provider, hosted, blocked) {
  const azure = provider === 'azure_foundry';
  doc.getElementById('keeper-refresh-models-label').textContent = azure ? 'Load saved deployment' : 'Refresh model candidates';
  doc.getElementById('keeper-model-intro').textContent = azure
    ? 'Gaia can load the saved deployment without contacting Azure. Select and save it, then test the connection with synthetic report data.'
    : 'Saved model choices load without contacting the provider. Choose and save a model, then run the report test. It sends synthetic report data to the selected provider and does not use web search.';
  doc.getElementById('keeper-catalog-help').textContent = hosted ? `${hosted.catalog} A report test uses one provider request.`
    : 'Refreshing the list contacts the selected provider and may use several requests. Each synthetic model test uses up to two requests.';
  const care = s.data?.capabilities?.care;
  const supported = !hosted && care?.validation_state !== 'unsupported';
  const careState = doc.getElementById('keeper-care-test-state');
  const label = CARE_VALIDATION_LABELS.get(care?.validation_state ?? 'not_tested') ?? 'Status unavailable';
  careState.textContent = hosted ? CARE_UNAVAILABLE : `Care research: ${label}.`;
  doc.getElementById('keeper-care-test-heading').textContent = hosted ? 'AI care tools' : 'Separate care research qualification';
  doc.getElementById('keeper-care-test-actions').hidden = Boolean(hosted);
  const test = doc.getElementById('keeper-test-care');
  test.disabled = Boolean(blocked || !supported || !s.ports.api.testCare || !s.data?.configured || !s.data?.model);
}
