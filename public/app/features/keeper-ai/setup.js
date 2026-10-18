import { requirePorts } from '../../core/ports.js';
import { applyFieldValidity, clearFieldValidity } from '../../core/form-validation.js';
import { usageText } from './presentation.js';
import { confirmKeeperKeyStorage } from './key-consent.js';
import { clientContractError } from './api.js';
import { setupStatus as status, clearSetupFeedback, setupError, preserveKeeperHeading, restoreSetupFocus, setupViewport, revealSetupOutcome } from './setup-feedback.js';

const node = (ctx, id) => ctx.deps.document.getElementById(id);
const state = ctx => ctx.state.keeperSettings;
const authorized = s => s.ports.isAuthenticated() === true && s.ports.isOwner() === true && !s.ports.isDemo();
const accessNotice = s => s.ports.isDemo() ? 'Demo Mode uses local synthetic reviews only. Real keys and provider settings are unavailable.'
  : s.ports.isAuthenticated() !== true ? 'Keeper AI setup requires a signed-in Owner. Reports and other Settings remain available.' : 'Only the Owner can configure Keeper AI.';
const hasCatalog = s => s.catalogState === 'ready' && s.models.length > 0;
const candidate = (s, model) => hasCatalog(s) && s.models.some(item => item.id === model);

function clearKeyEntry(ctx) {
  node(ctx, 'keeper-api-key').value = '';
  node(ctx, 'keeper-key-consent').checked = false;
  for (const id of ['keeper-api-key', 'keeper-key-consent']) clearFieldValidity(node(ctx, id));
}

function canEdit(ctx) {
  const s = state(ctx);
  if (!authorized(s)) { invalidateKeeperSettings(ctx, { access: true }); return false; }
  if (s.contextKey !== undefined && s.contextKey !== s.ports.getContextKey()) { invalidateKeeperSettings(ctx); return false; }
  if (s.busy || s.keyConfirmation) return false;
  if (!s.data) { status(ctx, 'Reload AI settings before changing this configuration.', true); return false; }
  return true;
}

function canEnable(ctx) {
  const s = state(ctx), data = s.data;
  return data?.configured === true && Boolean(data.model) && data.validated === true
    && node(ctx, 'keeper-model').value === data.model
    && (!['ready', 'empty', 'error'].includes(s.catalogState) || candidate(s, data.model));
}

function availability(ctx) {
  const s = state(ctx), data = s.data || {};
  preserveKeeperHeading(ctx);
  const blocked = Boolean(s.busy || s.keyConfirmation) || !authorized(s) || !s.data;
  for (const control of node(ctx, 'keeper-settings-controls').querySelectorAll('input, select, button')) control.disabled = blocked;
  for (const id of ['keeper-api-key', 'keeper-key-consent', 'keeper-save-key']) node(ctx, id).disabled ||= data.configured !== false;
  node(ctx, 'keeper-remove-key').disabled ||= data.configured !== true;
  node(ctx, 'keeper-refresh-models').disabled ||= data.configured !== true;
  node(ctx, 'keeper-model').disabled ||= data.configured !== true || !hasCatalog(s);
  node(ctx, 'keeper-save-model').disabled ||= !candidate(s, node(ctx, 'keeper-model').value) || node(ctx, 'keeper-model').value === data.model;
  node(ctx, 'keeper-test-model').disabled ||= data.configured !== true || !candidate(s, data.model) || node(ctx, 'keeper-model').value !== data.model;
  node(ctx, 'keeper-enabled').disabled ||= data.enabled !== true && !canEnable(ctx);
  node(ctx, 'keeper-settings-retry').disabled = Boolean(s.busy || s.keyConfirmation);
  node(ctx, 'keeper-ai-settings-section').setAttribute('aria-busy', String(Boolean(s.busy)));
}

function renderModels(ctx) {
  const s = state(ctx), select = node(ctx, 'keeper-model'), data = s.data || {};
  const placeholders = { loading: 'Loading compatible models…', empty: 'No compatible models returned', error: 'Model candidates could not be loaded' };
  select.replaceChildren();
  const placeholder = ctx.deps.document.createElement('option');
  placeholder.value = '';
  placeholder.textContent = placeholders[s.catalogState] || (hasCatalog(s) ? 'Choose a compatible candidate' : data.configured ? 'Refresh candidates to choose a model' : 'Connect a key to load model candidates');
  select.append(placeholder);
  const models = [...s.models];
  if (data.model && !models.some(model => model.id === data.model)) models.unshift({ id: data.model, name: data.model_name || data.model, savedOnly: true });
  for (const model of models) {
    const option = ctx.deps.document.createElement('option');
    option.value = model.id;
    option.disabled = model.savedOnly === true;
    option.textContent = `${model.name || model.id} · ${model.id}${model.savedOnly ? ' · saved model (read-only)' : ''}${model.input_token_limit ? ` · ${model.input_token_limit} input / ${model.output_token_limit} output tokens` : ''}`;
    select.append(option);
  }
  select.value = data.model || '';
}

function render(ctx) {
  const s = state(ctx), data = s.data;
  node(ctx, 'keeper-settings-controls').hidden = !data;
  if (!data) { clearKeyEntry(ctx); availability(ctx); return; }
  if (data.configured) clearKeyEntry(ctx);
  node(ctx, 'keeper-key-entry').hidden = data.configured !== false;
  node(ctx, 'keeper-saved-key-actions').hidden = data.configured !== true;
  node(ctx, 'keeper-key-state').textContent = data.configured ? 'A key is saved. Remove it before connecting a different key.' : 'No key is connected.';
  node(ctx, 'keeper-model-state').textContent = data.model
    ? `${data.model_name || data.model} (${data.model}) · ${data.validated ? 'Selected key and model passed the synthetic test.' : 'Not tested with this key and model. AI remains off until tested and explicitly enabled.'}`
    : hasCatalog(s) ? 'Choose a compatible model and save the selection before testing.' : 'Load model candidates to choose one.';
  renderModels(ctx);
  node(ctx, 'keeper-daily-limit').value = data.daily_limit;
  node(ctx, 'keeper-enabled').checked = data.enabled === true;
  node(ctx, 'keeper-settings-usage').textContent = usageText(data.usage, data.daily_limit);
  availability(ctx);
}

async function performSetupAction(ctx, { area = 'settings', action, working, work, success = '', failure = '', recover = true }) {
  const s = state(ctx);
  if (!authorized(s)) { invalidateKeeperSettings(ctx, { access: true }); return; }
  if (s.busy || s.keyConfirmation) return;
  const key = s.ports.getContextKey(), generation = ++s.generation;
  s.contextKey = key;
  const current = () => generation === s.generation && key === s.ports.getContextKey() && authorized(s);
  const controller = new AbortController();
  const previousFocus = ctx.deps.document.activeElement;
  const viewport = setupViewport(ctx);
  s.controller = controller;
  s.busy = true;
  status(ctx, working, false, area);
  availability(ctx);
  try {
    await work(current, controller.signal);
    if (!current()) return;
    const data = await s.ports.api.settings({ signal: controller.signal });
    if (!current()) return;
    s.data = data;
    render(ctx);
    const result = typeof success === 'function' ? success(data) : success;
    status(ctx, result, result.error === true, area);
    return data;
  } catch (error) {
    if (current()) {
      const message = setupError(error, action, failure);
      status(ctx, message, true, area);
      let latest = null;
      if (recover) {
        try { latest = await s.ports.api.settings({ signal: controller.signal }); }
        catch { /* Canonical state is unknown; lock controls until an explicit reload. */ }
      }
      if (current()) {
        s.data = latest;
        render(ctx);
        if (!latest && area !== 'settings') {
          clearSetupFeedback(ctx);
          const fallback = action === 'test'
            ? 'AI status is unavailable. Reload AI settings before continuing.'
            : `${message.message} Reload AI settings before continuing.`;
          status(ctx, { ...message, message: fallback }, true);
        }
      }
    }
  } finally {
    if (generation === s.generation && (!authorized(s) || key !== s.ports.getContextKey())) invalidateKeeperSettings(ctx, { access: !authorized(s) });
    if (current()) {
      s.busy = false;
      s.controller = null;
      availability(ctx);
      restoreSetupFocus(ctx, previousFocus);
      revealSetupOutcome(ctx, area, previousFocus, viewport);
    }
  }
}

export async function loadKeeperSettings(ctx) {
  const s = state(ctx);
  if (!s || !node(ctx, 'keeper-ai-settings-section')) return;
  if (s.contextKey !== undefined && s.contextKey !== s.ports.getContextKey()) invalidateKeeperSettings(ctx);
  if (!authorized(s)) { invalidateKeeperSettings(ctx, { access: true }); return; }
  if (!s.busy && !s.keyConfirmation) clearSetupFeedback(ctx);
  await performSetupAction(ctx, { working: 'Loading Keeper AI settings…', work: async () => {}, recover: false });
}

export function invalidateKeeperSettings(ctx, { access = false } = {}) {
  const s = state(ctx);
  if (!s) return;
  s.generation++;
  s.controller?.abort();
  Object.assign(s, { controller: null, keyConfirmation: null, busy: false, data: null, models: [], catalogState: 'idle', contextKey: s.ports.getContextKey() });
  if (!node(ctx, 'keeper-settings-controls')) return;
  const restoreFocus = node(ctx, 'keeper-settings-controls').contains(ctx.deps.document.activeElement);
  clearKeyEntry(ctx);
  node(ctx, 'keeper-model').replaceChildren();
  for (const id of ['keeper-key-state', 'keeper-model-state', 'keeper-settings-usage']) node(ctx, id).textContent = '';
  node(ctx, 'keeper-enabled').checked = false;
  render(ctx);
  clearSetupFeedback(ctx);
  status(ctx, access ? accessNotice(s) : 'Configuration context changed. Reload AI settings before continuing.');
  if (restoreFocus) { const heading = node(ctx, 'keeper-ai-settings-section').querySelector('h3'); heading.tabIndex = -1; heading.focus({ preventScroll: true }); }
}

async function refreshCatalog(ctx) {
  const s = state(ctx);
  if (!canEdit(ctx) || s.data.configured !== true) return;
  s.models = [];
  s.catalogState = 'loading';
  renderModels(ctx);
  return performSetupAction(ctx, {
    area: 'model',
    working: 'Requesting compatible Gemini model candidates…',
    failure: 'Model candidates could not be loaded. The key remains saved.',
    work: async (current, signal) => {
      try {
        const catalog = await s.ports.api.models({ signal });
        if (!Array.isArray(catalog?.models) || !catalog.models.every(model => typeof model.id === 'string' && typeof model.name === 'string')) throw clientContractError('Invalid catalog');
        if (current()) { s.models = catalog.models; s.catalogState = catalog.models.length ? 'ready' : 'empty'; }
      } catch (error) {
        if (current()) s.catalogState = 'error';
        throw error;
      }
    },
    success: () => s.models.length ? 'Model candidates loaded. Choose a model, save the selection, then test.' : 'No compatible models were returned. Refresh candidates when ready.'
  });
}

async function saveKey(ctx) {
  const s = state(ctx);
  if (!canEdit(ctx)) return;
  if (s.data.configured !== false) { clearKeyEntry(ctx); status(ctx, 'Remove the saved key before connecting a different key.', true, 'key'); return; }
  status(ctx, '', false, 'key');
  const field = node(ctx, 'keeper-api-key'), consent = node(ctx, 'keeper-key-consent');
  const error = field.value ? '' : 'Enter a new Gemini API key.';
  applyFieldValidity(field, error);
  applyFieldValidity(consent, consent.checked ? '' : 'Review Google’s data-use information and confirm before saving a key.', {
    container: consent.closest('label').querySelector('.keeper-check-label')
  });
  if (error) { field.focus(); return; }
  if (!consent.checked) { node(ctx, 'keeper-data-use').open = true; consent.focus(); return; }
  const confirmation = { contextKey: s.ports.getContextKey(), generation: s.generation };
  const previousFocus = ctx.deps.document.activeElement;
  s.keyConfirmation = confirmation;
  availability(ctx);
  let confirmed;
  try { confirmed = await confirmKeeperKeyStorage({ document: ctx.deps.document, showConfirmDialog: s.ports.showConfirmDialog }); }
  catch { confirmed = false; }
  if (s.keyConfirmation !== confirmation) return;
  if (!authorized(s) || confirmation.contextKey !== s.ports.getContextKey() || confirmation.generation !== s.generation) { invalidateKeeperSettings(ctx, { access: !authorized(s) }); return; }
  s.keyConfirmation = null;
  availability(ctx);
  if (previousFocus?.isConnected) previousFocus.focus({ preventScroll: true });
  if (!confirmed) { status(ctx, 'Key not saved. Your saved configuration is unchanged.', false, 'key'); return; }
  if (!field.value || !consent.checked) { status(ctx, 'Key not saved. Review the key and consent before trying again.', true, 'key'); return; }
  const key = field.value;
  clearKeyEntry(ctx);
  clearSetupFeedback(ctx);
  const write = performSetupAction(ctx, {
    area: 'key', failure: 'The key could not be saved.',
    working: 'Saving the key. AI will remain off…', success: 'Key saved. Loading compatible model candidates next.',
    work: async (current, signal) => {
      await s.ports.api.saveKey({ key, consent: true }, { signal });
      if (current()) { s.models = []; s.catalogState = 'idle'; node(ctx, 'keeper-data-use').open = false; s.ports.configurationChanged(); }
    }
  });
  const writeGeneration = s.generation;
  const saved = await write;
  if (!saved || s.generation !== writeGeneration || !authorized(s) || confirmation.contextKey !== s.ports.getContextKey()) return;
  if (saved.configured !== true) { status(ctx, 'The saved key could not be confirmed. Reload AI settings before continuing.', true, 'key'); return; }
  await refreshCatalog(ctx);
}

async function removeKey(ctx) {
  const s = state(ctx);
  if (!canEdit(ctx) || s.data.configured !== true) return;
  const key = s.ports.getContextKey(), generation = s.generation;
  const confirmed = await s.ports.showConfirmDialog({ title: 'Remove the Keeper AI key?', message: 'This deletes the saved Gemini key, disables Keeper AI, and ends current AI reviews. Saved reports and care records remain unchanged.', confirmLabel: 'Remove key', cancelLabel: 'Keep key', variant: 'danger' });
  if (!confirmed || !canEdit(ctx) || key !== s.ports.getContextKey() || generation !== s.generation) return;
  await performSetupAction(ctx, {
    area: 'key', failure: 'The saved key could not be removed.',
    working: 'Removing the key…', success: 'Key removed. Keeper AI is off. Reports and care records are unchanged.',
    work: async (current, signal) => {
      await s.ports.api.removeKey({ signal });
      if (current()) { clearKeyEntry(ctx); clearSetupFeedback(ctx); s.models = []; s.catalogState = 'idle'; s.ports.configurationChanged(); }
    }
  });
}

function saveModel(ctx) {
  const s = state(ctx), model = node(ctx, 'keeper-model').value;
  if (!canEdit(ctx)) return;
  if (s.data.configured !== true || !candidate(s, model) || model === s.data.model) { status(ctx, 'Choose a compatible model from the loaded candidates first.', true, 'model'); return; }
  return performSetupAction(ctx, {
    area: 'model', failure: 'The selected model could not be saved.',
    working: 'Saving the selected model and disabling AI…', success: 'Model saved. Test this exact key and model, then explicitly enable AI.',
    work: async (current, signal) => { await s.ports.api.updateSettings({ model }, { signal }); if (current()) { status(ctx, '', false, 'enable'); s.ports.configurationChanged(); } }
  });
}

async function testModel(ctx) {
  const s = state(ctx);
  if (!canEdit(ctx)) return;
  const model = s.data.model;
  if (s.data.configured !== true || !candidate(s, model) || node(ctx, 'keeper-model').value !== model) { status(ctx, 'Load compatible candidates and save the selected model before testing.', true, 'model'); return; }
  status(ctx, '', false, 'enable');
  return performSetupAction(ctx, {
    area: 'model', action: 'test',
    working: 'Testing the saved key and exact selected model with synthetic data…',
    work: (_current, signal) => s.ports.api.test({ signal }),
    success: latest => {
      // performSetupAction checks authorization, scope and generation immediately before this callback.
      if (latest.validated && latest.model === model) {
        s.ports.showToast('Key and model test passed.', 'success');
        return 'Test passed. Enable AI when ready.';
      }
      return { message: 'Test not confirmed.', detail: 'The synthetic test did not validate the current saved key and selected model. Reload AI settings before testing again.', error: true };
    }
  });
}

function saveLimit(ctx) {
  if (!canEdit(ctx)) return;
  status(ctx, '', false, 'limit');
  const field = node(ctx, 'keeper-daily-limit'), dailyLimit = Number(field.value);
  const error = Number.isSafeInteger(dailyLimit) && dailyLimit > 0 ? '' : 'Enter a positive whole number of provider requests per day.';
  applyFieldValidity(field, error);
  if (error) { field.focus(); return; }
  return performSetupAction(ctx, { area: 'limit', failure: 'The daily provider request limit could not be saved.', working: 'Saving the daily provider request limit…', success: 'Daily provider request limit saved.', work: (_current, signal) => state(ctx).ports.api.updateSettings({ daily_limit: dailyLimit }, { signal }) });
}

function toggleEnabled(ctx) {
  const s = state(ctx), field = node(ctx, 'keeper-enabled'), enabled = field.checked;
  if (!canEdit(ctx)) return;
  field.checked = s.data.enabled === true;
  if (enabled && !canEnable(ctx)) { status(ctx, 'The saved key and selected model must pass the exact synthetic test before enabling.', true, 'enable'); return; }
  if (!enabled && !s.data.enabled) return;
  return performSetupAction(ctx, {
    area: 'enable', failure: enabled ? 'Keeper AI could not be enabled.' : 'Keeper AI could not be disabled.',
    working: enabled ? 'Enabling Keeper AI…' : 'Disabling Keeper AI…',
    success: enabled ? 'Keeper AI enabled. Reviews run only when a keeper explicitly sends a question.' : 'Keeper AI disabled. Saved reports remain available.',
    work: async (current, signal) => { await s.ports.api.updateSettings({ enabled }, { signal }); if (current()) s.ports.configurationChanged(); }
  });
}

export function bindKeeperSettings(ctx, ports, { signal } = {}) {
  ctx.state.keeperSettings ||= { generation: 0, busy: false, data: null, models: [], catalogState: 'idle' };
  const s = state(ctx);
  s.ports = Object.freeze({ ...requirePorts('Keeper settings', ports, ['isAuthenticated', 'isOwner', 'isDemo', 'getContextKey', 'configurationChanged', 'showConfirmDialog', 'showToast']),
    api: requirePorts('Keeper settings API', ports.api, ['settings', 'saveKey', 'removeKey', 'models', 'updateSettings', 'test']) });
  const root = node(ctx, 'keeper-ai-settings-section');
  if (!root || s.bound || signal?.aborted) return;
  s.bound = true;
  const options = signal ? { signal } : undefined;
  availability(ctx);
  node(ctx, 'keeper-settings-retry').addEventListener('click', () => { void loadKeeperSettings(ctx); }, options);
  node(ctx, 'keeper-key-form').addEventListener('submit', event => { event.preventDefault(); void saveKey(ctx); }, options);
  node(ctx, 'keeper-remove-key').addEventListener('click', () => { void removeKey(ctx); }, options);
  node(ctx, 'keeper-refresh-models').addEventListener('click', () => { void refreshCatalog(ctx); }, options);
  node(ctx, 'keeper-save-model').addEventListener('click', () => { void saveModel(ctx); }, options);
  node(ctx, 'keeper-test-model').addEventListener('click', () => { void testModel(ctx); }, options);
  node(ctx, 'keeper-enabled').addEventListener('change', () => { void toggleEnabled(ctx); }, options);
  node(ctx, 'keeper-limit-form').addEventListener('submit', event => { event.preventDefault(); void saveLimit(ctx); }, options);
  node(ctx, 'keeper-model').addEventListener('change', () => {
    if (!canEdit(ctx)) return;
    availability(ctx);
    status(ctx, node(ctx, 'keeper-model').value !== s.data.model ? 'Selection not saved. Saving a different model disables AI and requires a new test.' : 'The saved model is selected.', false, 'model');
  }, options);
  root.addEventListener('input', event => { if (event.target.matches('input')) clearFieldValidity(event.target); }, options);
  signal?.addEventListener('abort', () => { s.bound = false; invalidateKeeperSettings(ctx); }, { once: true });
}
