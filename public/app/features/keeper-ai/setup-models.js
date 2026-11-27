import { clientContractError } from './api.js';
import { hostedProvider } from './providers.js';

const node = (ctx, id) => ctx.deps.document.getElementById(id);
const now = ctx => ctx.deps.document.defaultView.performance.now();

export function validateCatalog(catalog, cached = false) {
  if ((cached && catalog?.cached !== true) || !Array.isArray(catalog?.models)
    || !catalog.models.every(model => typeof model?.id === 'string' && model.id.length > 0 && typeof model.name === 'string'
      && Number.isSafeInteger(model.input_token_limit) && model.input_token_limit > 0
      && Number.isSafeInteger(model.output_token_limit) && model.output_token_limit > 0)) throw clientContractError('Invalid catalog');
  return catalog.models;
}

export function validationText(data) {
  if (data.validated) return 'Selected key and model passed the synthetic test.';
  const reasons = {
    contract_changed: 'Keeper AI was updated. Your key and model are still saved, but the response checks changed. Test again, then enable AI.',
    key_changed: 'The key changed. Test the saved model with this key, then enable AI.',
    model_changed: 'The model changed. Test this selection, then enable AI.'
  };
  return reasons[data.validation_state] || 'Not tested with this key and model. Test it, then enable AI.';
}

export function cooldownRemaining(ctx) {
  const s = ctx.state.keeperSettings;
  return Math.max(0, Math.ceil(((s.cooldownUntil || 0) - now(ctx)) / 1000));
}

// Server duration, measured only with monotonic elapsed time. Ticks never contact a provider.
export function updateCooldown(ctx, data, refresh) {
  const s = ctx.state.keeperSettings;
  clearTimeout(s.cooldownTimer);
  s.cooldownUntil = now(ctx) + (data.cooldown_remaining_seconds || 0) * 1000;
  const tick = () => {
    refresh();
    if (cooldownRemaining(ctx)) s.cooldownTimer = setTimeout(tick, 250);
  };
  tick();
}

export function testDisabledReason(ctx, candidate) {
  const s = ctx.state.keeperSettings, data = s.data;
  if (s.editConnection) return 'Finish or cancel the connection change before testing.';
  if (!data?.configured) return 'Connect a key before testing.';
  if (!data.model) return 'Choose and save a model before testing.';
  if (node(ctx, 'keeper-model').value !== data.model) return 'Save your selected model before testing.';
  if (!candidate(s, data.model)) return 'Reload saved choices or refresh the model list to test this model.';
  const remaining = cooldownRemaining(ctx);
  if (remaining) return `Test available in ${remaining}s · pause after the last AI request on this account.`;
  if (data.usage.calls >= data.daily_limit) return 'Daily request limit reached. Review the limit below or wait until the next usage day.';
  const requests = hostedProvider(s.provider) ? 'one provider request' : 'two provider requests';
  return s.busy ? 'Finish the current action before testing.' : `Test uses synthetic data and ${requests}. It leaves AI off.`;
}

export function enableDisabledReason(data, selection) {
  if (!data || data.enabled === true) return '';
  const prerequisite = !data.configured ? 'Connect a key and save a model first. '
    : !data.model ? 'Choose and save a model first. '
      : selection !== data.model ? 'Save the selected model first. ' : '';
  if (!prerequisite && data.validated === true) return '';
  return `${prerequisite}Test the saved model before enabling Keeper AI.`;
}
