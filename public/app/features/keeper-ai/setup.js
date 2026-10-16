import { requirePorts } from '../../core/ports.js';
import { applyFieldValidity, clearFieldValidity } from '../../core/form-validation.js';
import { keeperError, usageText } from './presentation.js';
import { confirmKeeperKeyStorage } from './key-consent.js';

const node = (ctx, id) => ctx.deps.document.getElementById(id);
const state = ctx => ctx.state.keeperSettings;
const authorized = s => s.ports.isAuthenticated() === true && s.ports.isOwner() === true && !s.ports.isDemo();
const accessNotice = s => s.ports.isDemo() ? 'Demo Mode uses local synthetic reviews only. Real keys and provider settings are unavailable.'
  : s.ports.isAuthenticated() !== true ? 'Keeper AI setup requires a signed-in Owner. Reports and other Settings remain available.' : 'Only the Owner can configure Keeper AI.';

function status(ctx, message, error = false) {
  const el = node(ctx, error ? 'keeper-settings-error' : 'keeper-settings-status');
  el.textContent = message;
  el.hidden = !message;
}

function render(ctx) {
  const s = state(ctx), data = s.data;
  if (!data) return;
  node(ctx, 'keeper-settings-controls').hidden = false;
  node(ctx, 'keeper-key-state').textContent = data.configured ? 'A key is saved. Its value is never shown.' : 'No key is connected.';
  node(ctx, 'keeper-model-state').textContent = data.model
    ? `${data.model_name || data.model} (${data.model}) · ${data.validated ? 'Selected key and model passed the synthetic test.' : 'Not tested with this key and model. AI remains off until tested and explicitly enabled.'}`
    : 'No model selected. Refresh compatible candidates to choose one.';
  const select = node(ctx, 'keeper-model');
  select.replaceChildren();
  const placeholder = ctx.deps.document.createElement('option');
  placeholder.value = '';
  placeholder.textContent = s.models?.length ? 'Choose a compatible candidate' : 'Refresh candidates to choose a model';
  select.append(placeholder);
  const models = [...(s.models || [])];
  if (data.model && !models.some(model => model.id === data.model)) models.unshift({ id: data.model, name: data.model_name || data.model });
  for (const model of models) {
    const option = ctx.deps.document.createElement('option');
    option.value = model.id;
    option.textContent = `${model.name || model.id} · ${model.id}${model.input_token_limit ? ` · ${model.input_token_limit} input / ${model.output_token_limit} output tokens` : ''}`;
    select.append(option);
  }
  select.value = data.model || '';
  node(ctx, 'keeper-daily-limit').value = data.daily_limit || 20;
  node(ctx, 'keeper-enabled').checked = data.enabled === true;
  node(ctx, 'keeper-settings-usage').textContent = usageText(data.usage, data.daily_limit);
  availability(ctx);
}

function availability(ctx) {
  const s = state(ctx), data = s.data || {};
  for (const el of node(ctx, 'keeper-settings-controls').querySelectorAll('input, select, button')) el.disabled = Boolean(s.busy || s.keyConfirmation) || !authorized(s);
  node(ctx, 'keeper-remove-key').disabled ||= !data.configured;
  node(ctx, 'keeper-refresh-models').disabled ||= !data.configured;
  node(ctx, 'keeper-test-model').disabled ||= !data.configured || !data.model || node(ctx, 'keeper-model').value !== data.model
    || (s.catalogRefreshed && !s.models?.some(model => model.id === data.model));
  node(ctx, 'keeper-save-model').disabled ||= !data.configured || !node(ctx, 'keeper-model').value || node(ctx, 'keeper-model').value === data.model;
  node(ctx, 'keeper-enabled').disabled ||= !data.validated || !data.configured || !data.model || node(ctx, 'keeper-model').value !== data.model;
  node(ctx, 'keeper-settings-retry').disabled = Boolean(s.busy);
  node(ctx, 'keeper-ai-settings-section').setAttribute('aria-busy', String(Boolean(s.busy)));
}

async function performSetupAction(ctx, message, work, success) {
  const s = state(ctx);
  if (!authorized(s)) { invalidateKeeperSettings(ctx, { access: true }); return; }
  if (s.busy || s.keyConfirmation) return;
  const key = s.ports.getContextKey(), generation = ++s.generation;
  s.contextKey = key;
  const current = () => generation === s.generation && key === s.ports.getContextKey() && authorized(s);
  const controller = new AbortController();
  s.controller = controller;
  s.busy = true;
  status(ctx, '', true);
  status(ctx, message);
  availability(ctx);
  try {
    await work(current, controller.signal);
    if (!current()) return;
    const data = await s.ports.api.settings({ signal: controller.signal });
    if (!current()) return;
    s.data = data;
    render(ctx);
    status(ctx, typeof success === 'function' ? success(data) : success);
  } catch (error) {
    if (current()) {
      status(ctx, keeperError(error), true);
      status(ctx, 'The request did not complete. Review setup before trying again.');
      try {
        const latest = await s.ports.api.settings({ signal: controller.signal });
        if (current()) { s.data = latest; render(ctx); }
      } catch { /* Preserve the explicit error and offer the manual reload control. */ }
    }
  } finally {
    if (generation === s.generation && (!authorized(s) || key !== s.ports.getContextKey())) invalidateKeeperSettings(ctx, { access: !authorized(s) });
    if (current()) { s.busy = false; s.controller = null; availability(ctx); }
  }
}

export async function loadKeeperSettings(ctx) {
  const s = state(ctx);
  if (!s || !node(ctx, 'keeper-ai-settings-section')) return;
  if (s.contextKey !== undefined && s.contextKey !== s.ports.getContextKey()) invalidateKeeperSettings(ctx);
  if (!authorized(s)) {
    invalidateKeeperSettings(ctx, { access: true });
    return;
  }
  await performSetupAction(ctx, 'Loading Keeper AI settings…', async () => {}, 'Configuration loaded. Connect, choose, test, then enable.');
}

export function invalidateKeeperSettings(ctx, { access = false } = {}) {
  const s = state(ctx);
  if (!s) return;
  s.generation++;
  s.controller?.abort();
  s.controller = null;
  s.keyConfirmation = null;
  s.busy = false;
  s.data = null;
  s.models = [];
  s.catalogRefreshed = false;
  s.contextKey = s.ports.getContextKey();
  if (!node(ctx, 'keeper-settings-controls')) return;
  const restoreFocus = node(ctx, 'keeper-settings-controls').contains(ctx.deps.document.activeElement);
  node(ctx, 'keeper-settings-controls').hidden = true;
  node(ctx, 'keeper-api-key').value = '';
  node(ctx, 'keeper-key-consent').checked = false;
  node(ctx, 'keeper-model').replaceChildren();
  for (const id of ['keeper-key-state', 'keeper-model-state', 'keeper-settings-usage']) node(ctx, id).textContent = '';
  node(ctx, 'keeper-enabled').checked = false;
  availability(ctx);
  status(ctx, '', true);
  status(ctx, access ? accessNotice(s) : 'Configuration context changed. Reload AI settings before continuing.');
  if (restoreFocus) {
    const heading = node(ctx, 'keeper-ai-settings-section').querySelector('h3');
    heading.tabIndex = -1;
    heading.focus();
  }
}

export function bindKeeperSettings(ctx, ports, { signal } = {}) {
  ctx.state.keeperSettings ||= { generation: 0, busy: false, data: null };
  const s = state(ctx);
  s.ports = Object.freeze({ ...requirePorts('Keeper settings', ports, ['isAuthenticated', 'isOwner', 'isDemo', 'getContextKey', 'configurationChanged', 'showConfirmDialog']),
    api: requirePorts('Keeper settings API', ports.api, ['settings', 'saveKey', 'removeKey', 'models', 'updateSettings', 'test']) });
  const root = node(ctx, 'keeper-ai-settings-section');
  if (!root || s.bound || signal?.aborted) return;
  s.bound = true;
  const options = signal ? { signal } : undefined;
  const canEdit = () => {
    if (!authorized(s)) { invalidateKeeperSettings(ctx, { access: true }); return false; }
    return !s.busy && !s.keyConfirmation;
  };
  const run = (message, work, success) => { void performSetupAction(ctx, message, work, success); };
  node(ctx, 'keeper-settings-retry').addEventListener('click', () => { void loadKeeperSettings(ctx); }, options);
  node(ctx, 'keeper-key-form').addEventListener('submit', async event => {
    event.preventDefault();
    if (!canEdit()) return;
    const field = node(ctx, 'keeper-api-key'), consent = node(ctx, 'keeper-key-consent');
    const error = field.value ? '' : 'Enter a new Gemini API key. Leave this form unchanged to keep the saved key.';
    applyFieldValidity(field, error);
    applyFieldValidity(consent, consent.checked ? '' : 'Review Google’s data-use information and confirm before saving a key.');
    if (error) { field.focus(); return; }
    if (!consent.checked) { root.querySelector('details').open = true; consent.focus(); return; }
    const confirmation = { contextKey: s.ports.getContextKey(), generation: s.generation };
    const previousFocus = ctx.deps.document.activeElement;
    s.keyConfirmation = confirmation;
    availability(ctx);
    let confirmed;
    try { confirmed = await confirmKeeperKeyStorage({ document: ctx.deps.document, showConfirmDialog: s.ports.showConfirmDialog }); }
    catch { confirmed = false; }
    if (s.keyConfirmation !== confirmation) return;
    if (!authorized(s) || confirmation.contextKey !== s.ports.getContextKey() || confirmation.generation !== s.generation) {
      invalidateKeeperSettings(ctx, { access: !authorized(s) });
      return;
    }
    s.keyConfirmation = null;
    availability(ctx);
    if (previousFocus?.isConnected) previousFocus.focus();
    if (!confirmed) { status(ctx, 'Key not saved. Your saved configuration is unchanged.'); return; }
    if (!field.value || !consent.checked) { status(ctx, 'Key not saved. Review the key and consent before trying again.', true); return; }
    const key = field.value;
    field.value = '';
    consent.checked = false;
    const write = performSetupAction(ctx, 'Saving the key. AI will remain off…', async (current, signal) => {
      await s.ports.api.saveKey({ key, consent: true }, { signal });
      if (!current()) return;
      s.models = [];
      s.catalogRefreshed = false;
      s.ports.configurationChanged();
    }, 'Key saved. Refresh candidates, choose a model, and test before enabling AI.');
    const writeGeneration = s.generation;
    await write;
    if (s.generation === writeGeneration && authorized(s) && confirmation.contextKey === s.ports.getContextKey()
      && ctx.deps.document.activeElement === ctx.deps.document.body && previousFocus?.isConnected) previousFocus.focus();
  }, options);
  node(ctx, 'keeper-remove-key').addEventListener('click', async () => {
    if (!canEdit()) return;
    const contextKey = s.ports.getContextKey(), generation = s.generation;
    const confirmed = await s.ports.showConfirmDialog({ title: 'Remove the Keeper AI key?', message: 'This deletes the saved Gemini key, disables Keeper AI, and ends current AI reviews. Saved reports and care records remain unchanged.', confirmLabel: 'Remove key', cancelLabel: 'Keep key', variant: 'danger' });
    if (confirmed && canEdit() && contextKey === s.ports.getContextKey() && generation === s.generation) run('Removing the key…', async (current, signal) => {
      await s.ports.api.removeKey({ signal });
      if (current()) { s.models = []; s.catalogRefreshed = false; s.ports.configurationChanged(); }
    }, 'Key removed. Keeper AI is off. Reports and care records are unchanged.');
  }, options);
  node(ctx, 'keeper-refresh-models').addEventListener('click', () => run('Requesting compatible Gemini model candidates…', async (current, signal) => {
    const catalog = await s.ports.api.models({ signal });
    if (!Array.isArray(catalog?.models) || !catalog.models.every(model => typeof model.id === 'string' && typeof model.name === 'string')) throw Object.assign(new Error('Invalid catalog'), { code: 'RESPONSE_INVALID' });
    if (current()) { s.models = catalog.models; s.catalogRefreshed = true; }
  }, 'Candidates refreshed. Select a model, save the selection, then test. An empty list means no compatible candidates were returned.'), options);
  node(ctx, 'keeper-model').addEventListener('change', () => {
    if (!canEdit()) return;
    availability(ctx);
    status(ctx, node(ctx, 'keeper-model').value !== s.data?.model ? 'Selection not saved. Saving a different model disables AI and requires a new test.' : 'The saved model is selected.');
  }, options);
  node(ctx, 'keeper-save-model').addEventListener('click', () => {
    if (!canEdit()) return;
    const model = node(ctx, 'keeper-model').value;
    if (!s.models?.some(item => item.id === model)) { status(ctx, 'Refresh candidates and choose a compatible model first.', true); return; }
    run('Saving the selected model and disabling AI…', async (current, signal) => { await s.ports.api.updateSettings({ model }, { signal }); if (current()) s.ports.configurationChanged(); }, 'Model saved. Test this exact key and model, then explicitly enable AI.');
  }, options);
  node(ctx, 'keeper-test-model').addEventListener('click', () => run('Testing the saved key and exact selected model with synthetic data…', async (_current, signal) => {
    await s.ports.api.test({ signal });
  }, latest => latest.validated ? 'Synthetic test passed for the saved key and selected model. You can now explicitly enable Keeper AI.' : 'The synthetic test did not pass. Keeper AI remains off. Review the key and selected model before testing again.'), options);
  node(ctx, 'keeper-limit-form').addEventListener('submit', event => {
    event.preventDefault();
    if (!canEdit()) return;
    const field = node(ctx, 'keeper-daily-limit'), dailyLimit = Number(field.value);
    const error = Number.isSafeInteger(dailyLimit) && dailyLimit > 0 ? '' : 'Enter a positive whole number of provider requests per day.';
    applyFieldValidity(field, error);
    if (error) { field.focus(); return; }
    run('Saving the daily provider request limit…', (_current, signal) => s.ports.api.updateSettings({ daily_limit: dailyLimit }, { signal }), 'Daily provider request limit saved.');
  }, options);
  node(ctx, 'keeper-enabled').addEventListener('change', event => {
    if (!canEdit()) return;
    const enabled = event.target.checked;
    event.target.checked = s.data?.enabled === true;
    run(enabled ? 'Enabling Keeper AI…' : 'Disabling Keeper AI…', async (current, signal) => { await s.ports.api.updateSettings({ enabled }, { signal }); if (current()) s.ports.configurationChanged(); }, enabled ? 'Keeper AI enabled. Reviews run only when a keeper explicitly sends a question.' : 'Keeper AI disabled. Saved reports remain available.');
  }, options);
  root.addEventListener('input', event => { if (event.target.matches('input')) clearFieldValidity(event.target); }, options);
  signal?.addEventListener('abort', () => { s.bound = false; invalidateKeeperSettings(ctx); }, { once: true });
}
