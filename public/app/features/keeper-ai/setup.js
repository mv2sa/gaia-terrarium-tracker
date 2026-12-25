import { requirePorts } from '../../core/ports.js';
import { showStatusToast } from '../../core/ui-primitives.js';
import { applyFieldValidity, clearFieldValidity, trimAsciiWhitespace } from '../../core/form-validation.js';
import { usageText } from './presentation.js';
import { confirmKeeperKeyStorage } from './key-consent.js';
import { cooldownRemaining, enableDisabledReason, testDisabledReason, updateCooldown, validateCatalog, validationText } from './setup-models.js';
import { setupStatus as status, clearSetupFeedback, setupError, preserveKeeperHeading, restoreSetupFocus, setupViewport, revealSetupOutcome } from './setup-feedback.js';
import { experimentalFeatureEnabled } from '../../core/experimental-access.js';
import { selectedProviderSettings, renderProviderSettings } from './provider-settings.js';
import { hostedProvider, knownProvider, providerDisplayName, providerIdOf } from './providers.js';
import { azureDraftPresent, readAzureConnection, refreshAzureField, renderKeyEntry, resetAzureConnection } from './azure-connection.js';

const node = (ctx, id) => ctx.deps.document.getElementById(id);
const state = ctx => ctx.state.keeperSettings;
const authorized = s => s.ports.isAuthenticated() === true && s.ports.isOwner() === true && !s.ports.isDemo();
const accessNotice = s => s.ports.isDemo() ? 'Demo Mode uses local synthetic reviews only. Real keys and provider settings are unavailable.'
  : s.ports.isAuthenticated() !== true ? 'Keeper AI setup requires a signed-in Owner. Reports and other Settings remain available.' : 'Only the Owner can configure Keeper AI.';
const hasCatalog = s => s.catalogState === 'ready' && s.models.length > 0;
const candidate = (s, model) => hasCatalog(s) && s.models.some(item => item.id === model);
const isActive = s => s.envelope?.provider_selection_required !== true && providerIdOf(s.envelope) === s.provider;
const canEnterKey = s => s.data?.configured === false || s.editConnection === true;

function clearKeyEntry(ctx) {
  node(ctx, 'keeper-api-key').value = '';
  node(ctx, 'keeper-key-consent').checked = false;
  for (const id of ['keeper-api-key', 'keeper-key-consent']) clearFieldValidity(node(ctx, id));
}

function canEdit(ctx) {
  const s = state(ctx);
  if (!authorized(s)) { invalidateKeeperSettings(ctx, { access: true }); return false; }
  if (!experimentalFeatureEnabled(ctx, 'keeper_ai')) {
    status(ctx, 'Keeper AI visibility is off or unverified. No setup action was started.', true);
    return false;
  }
  if (s.contextKey !== undefined && s.contextKey !== s.ports.getContextKey()) { invalidateKeeperSettings(ctx); return false; }
  if (s.busy || s.keyConfirmation) return false;
  if (!s.data || !knownProvider(s.provider)) { status(ctx, 'Reload AI settings before changing this configuration.', true); return false; }
  return true;
}

function canEnable(ctx) {
  const s = state(ctx), data = s.data;
  return data?.configured === true && Boolean(data.model) && data.validated === true
    && isActive(s) && !s.editConnection
    && node(ctx, 'keeper-model').value === data.model;
}

function availability(ctx) {
  const s = state(ctx), data = s.data || {};
  preserveKeeperHeading(ctx);
  const admitted = experimentalFeatureEnabled(ctx, 'keeper_ai');
  const blocked = Boolean(s.busy || s.keyConfirmation) || !authorized(s) || !admitted || !s.data;
  for (const control of node(ctx, 'keeper-settings-controls').querySelectorAll('input, select, button')) control.disabled = blocked;
  for (const id of ['keeper-api-key', 'keeper-key-consent', 'keeper-save-key', 'keeper-azure-resource', 'keeper-azure-deployment']) node(ctx, id).disabled ||= !canEnterKey(s);
  node(ctx, 'keeper-remove-key').disabled ||= data.configured !== true;
  node(ctx, 'keeper-refresh-models').disabled ||= data.configured !== true || s.editConnection;
  node(ctx, 'keeper-model').disabled ||= data.configured !== true || !hasCatalog(s) || s.editConnection;
  node(ctx, 'keeper-save-model').disabled ||= !candidate(s, node(ctx, 'keeper-model').value) || node(ctx, 'keeper-model').value === data.model || s.editConnection;
  node(ctx, 'keeper-test-model').disabled ||= data.configured !== true || !candidate(s, data.model) || node(ctx, 'keeper-model').value !== data.model || cooldownRemaining(ctx) > 0 || data.usage?.calls >= data.daily_limit || s.editConnection;
  node(ctx, 'keeper-test-help').textContent = testDisabledReason(ctx, candidate);
  node(ctx, 'keeper-enabled').disabled ||= data.enabled !== true && !canEnable(ctx);
  const enableHelp = node(ctx, 'keeper-enable-help');
  enableHelp.textContent = s.editConnection ? 'Finish or cancel the connection change before enabling Keeper AI.' : s.data && !isActive(s)
    ? 'Make this provider active before enabling Keeper AI. Changing provider leaves AI off.'
    : enableDisabledReason(s.data, node(ctx, 'keeper-model').value);
  enableHelp.hidden = !enableHelp.textContent;
  node(ctx, 'keeper-settings-retry').disabled = !admitted || Boolean(s.busy || s.keyConfirmation);
  node(ctx, 'keeper-ai-settings-section').setAttribute('aria-busy', String(Boolean(s.busy)));
  renderProviderSettings(ctx);
}

export function syncKeeperSettingsAdmission(ctx) {
  if (state(ctx)?.ports && node(ctx, 'keeper-settings-controls')) availability(ctx);
}

export function keeperSettingsHasWork(ctx) {
  const s = state(ctx);
  return Boolean(s?.busy || s?.keyConfirmation || s?.catalogRead || s?.limitDraft != null
    || (s?.selection != null && s.selection !== s.data?.model)
    || node(ctx, 'keeper-api-key')?.value || node(ctx, 'keeper-key-consent')?.checked || azureDraftPresent(ctx));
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
    const label = model.name && model.name !== model.id ? `${model.name} · ${model.id}` : model.id;
    option.textContent = `${label}${model.savedOnly ? ' · saved model (read-only)' : ''}${!hostedProvider(s.provider) && model.input_token_limit ? ` · ${model.input_token_limit} input / ${model.output_token_limit} output tokens` : ''}`;
    select.append(option);
  }
  select.value = candidate(s, s.selection) ? s.selection : data.model || '';
}

function renderModelSelection(ctx) {
  const s = state(ctx), data = s.data;
  node(ctx, 'keeper-model-state').textContent = data.model
    ? `${data.model_name || data.model} · ${validationText(data)}`
    : hasCatalog(s) ? 'Choose a compatible model and save the selection before testing.' : 'Load model candidates to choose one.';
  renderModels(ctx);
}

function render(ctx) {
  const s = state(ctx), data = s.data;
  node(ctx, 'keeper-settings-controls').hidden = !data;
  if (!data) { clearKeyEntry(ctx); resetAzureConnection(ctx); s.editConnection = false; renderKeyEntry(ctx, s); availability(ctx); return; }
  if (data.configured && !s.editConnection) clearKeyEntry(ctx);
  renderKeyEntry(ctx, s);
  renderModelSelection(ctx);
  node(ctx, 'keeper-daily-limit').value = s.limitDraft ?? data.daily_limit;
  node(ctx, 'keeper-enabled').checked = data.enabled === true;
  node(ctx, 'keeper-settings-usage').textContent = usageText(data.usage, data.daily_limit);
  availability(ctx);
}

function cancelCachedModels(ctx) {
  const s = state(ctx), request = s.catalogRead;
  if (!request) return;
  s.catalogRead = null;
  request.controller.abort();
  if (node(ctx, 'keeper-model-status').firstElementChild === request.feedback) status(ctx, '', false, 'model');
}

function loadCachedModels(ctx) {
  const s = state(ctx);
  cancelCachedModels(ctx);
  const request = { controller: new AbortController(), contextKey: s.ports.getContextKey(), model: s.data.model, provider: s.provider };
  s.catalogRead = request;
  const current = () => s.catalogRead === request && !request.controller.signal.aborted && authorized(s)
    && request.contextKey === s.ports.getContextKey() && s.data?.configured === true && request.model === s.data.model && request.provider === s.provider;
  const ownsFeedback = () => node(ctx, 'keeper-model-status').firstElementChild === request.feedback;
  status(ctx, 'Loading saved model choices…', false, 'model');
  request.feedback = node(ctx, 'keeper-model-status').firstElementChild;
  request.promise = (async () => {
    let timer;
    const timeout = new Promise((_, reject) => { timer = setTimeout(() => reject(Object.assign(new Error('Catalog deadline'), { code: 'TIMEOUT' })), 120000); });
    const cancelled = new Promise(resolve => request.controller.signal.addEventListener('abort', () => resolve(null), { once: true }));
    try {
      const catalog = await Promise.race([s.ports.api.cachedModels({ signal: request.controller.signal, provider: request.provider }), timeout, cancelled]);
      if (!current()) return;
      const models = validateCatalog(catalog, true);
      s.models = models;
      s.catalogState = models.length ? 'ready' : 'empty';
      if (ownsFeedback()) status(ctx, models.length ? '' : 'No saved model choices are available. Refresh the list to choose a model.', false, 'model');
      renderModelSelection(ctx); availability(ctx);
    } catch (error) {
      if (!current()) return;
      if ([401, 403].includes(error?.status)) {
        invalidateKeeperSettings(ctx, { access: true });
        status(ctx, setupError(error), true);
        return;
      }
      if (!hasCatalog(s)) s.catalogState = 'error';
      if (ownsFeedback()) status(ctx, 'Saved model choices could not be loaded. Reload AI settings to try again, or refresh the model list.', true, 'model');
      renderModelSelection(ctx); availability(ctx);
      if (error?.code === 'TIMEOUT') request.controller.abort();
    } finally {
      clearTimeout(timer);
      if (s.catalogRead === request) {
        s.catalogRead = null;
        if (ownsFeedback()) status(ctx, '', false, 'model');
        if (!authorized(s) || request.contextKey !== s.ports.getContextKey()) invalidateKeeperSettings(ctx, { access: !authorized(s) });
      }
    }
  })();
  return request.promise;
}

async function performSetupAction(ctx, { area = 'settings', action, working, work, success = '', failure = '', recover = true, supersedeCatalog = false }) {
  const s = state(ctx);
  if (!authorized(s)) { invalidateKeeperSettings(ctx, { access: true }); return; }
  if (!experimentalFeatureEnabled(ctx, 'keeper_ai')) return;
  if (s.busy || s.keyConfirmation) return;
  if (supersedeCatalog) cancelCachedModels(ctx);
  const key = s.ports.getContextKey(), generation = ++s.generation;
  s.contextKey = key;
  const current = () => generation === s.generation && key === s.ports.getContextKey() && authorized(s);
  s.controller?.abort();
  const controller = new AbortController();
  const previousFocus = ctx.deps.document.activeElement;
  const viewport = setupViewport(ctx);
  s.controller = controller;
  s.busy = true;
  status(ctx, working, false, area);
  availability(ctx);
  let workCompleted = false;
  try {
    await work(current, controller.signal);
    workCompleted = true;
    if (!current()) return;
    const data = await s.ports.api.settings({ signal: controller.signal });
    if (!current()) return;
    const selected = selectedProviderSettings(s, data);
    if (s.catalogRead && (!selected?.configured || s.catalogRead.model !== selected.model)) cancelCachedModels(ctx);
    s.data = selected;
    if (!selected?.configured) { s.models = []; s.catalogState = 'idle'; s.selection = null; }
    updateCooldown(ctx, data, () => availability(ctx));
    render(ctx);
    const result = typeof success === 'function' ? success(s.data) : success;
    const publish = () => status(ctx, result, result.error === true, area);
    if (result.toast) showStatusToast(s.ports.showToast, node(ctx, `keeper-${area}-status`), result.toast, 'success', publish);
    else publish();
    return s.data;
  } catch (error) {
    if (current()) {
      // A timeout reading settings after a completed care test is not a test timeout.
      const message = setupError(error, action === 'care-test' && workCompleted ? undefined : action, failure);
      status(ctx, message, true, area);
      let latest = null;
      if (recover) {
        try { latest = await s.ports.api.settings({ signal: controller.signal }); }
        catch { /* Canonical state is unknown; lock controls until an explicit reload. */ }
      }
      if (current()) {
        const selected = latest ? selectedProviderSettings(s, latest) : null;
        if (s.catalogRead && (!selected?.configured || s.catalogRead.model !== selected.model)) cancelCachedModels(ctx);
        s.data = selected;
        if (latest) updateCooldown(ctx, latest, () => availability(ctx));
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
  if (!experimentalFeatureEnabled(ctx, 'keeper_ai')) return;
  if (!s.busy && !s.keyConfirmation) { cancelCachedModels(ctx); clearSetupFeedback(ctx); }
  const data = await performSetupAction(ctx, { working: 'Loading Keeper AI settings…', work: async () => {}, recover: false });
  if (data?.configured && s.data === data && authorized(s) && s.contextKey === s.ports.getContextKey()
    && experimentalFeatureEnabled(ctx, 'keeper_ai')) await loadCachedModels(ctx);
}

export function invalidateKeeperSettings(ctx, { access = false } = {}) {
  const s = state(ctx);
  if (!s) return;
  s.generation++;
  s.controller?.abort();
  cancelCachedModels(ctx);
  clearTimeout(s.cooldownTimer);
  Object.assign(s, { controller: null, keyConfirmation: null, busy: false, data: null, envelope: null, provider: null, editConnection: false, models: [], selection: null, limitDraft: null, cooldownUntil: 0, catalogState: 'idle', contextKey: s.ports.getContextKey() });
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
  if (!canEdit(ctx) || s.data.configured !== true || s.editConnection) return;
  const azure = s.provider === 'azure_foundry';
  cancelCachedModels(ctx);
  s.catalogState = 'loading';
  renderModels(ctx);
  return performSetupAction(ctx, {
    area: 'model',
    working: azure ? 'Loading the saved Azure deployment locally…' : `Requesting compatible ${providerDisplayName(s.provider)} model candidates…`,
    failure: 'Model candidates could not be loaded. The key remains saved.',
    work: async (current, signal) => {
      try {
        const catalog = await s.ports.api.models({ signal, provider: s.provider });
        const models = validateCatalog(catalog);
        if (current()) { s.models = models; s.catalogState = models.length ? 'ready' : 'empty'; }
      } catch (error) {
        if (current()) s.catalogState = s.models.length ? 'ready' : 'error';
        throw error;
      }
    },
    success: () => s.models.length ? (azure ? 'Saved deployment loaded. Select it, save, then test the connection.' : 'Model candidates loaded. Choose a model, save the selection, then test.')
      : 'No compatible models were returned. Refresh candidates when ready.'
  });
}

function readKeyDraft(ctx) {
  const s = state(ctx);
  const field = node(ctx, 'keeper-api-key'), consent = node(ctx, 'keeper-key-consent');
  const { connection, invalid } = s.provider === 'azure_foundry' ? readAzureConnection(ctx) : {};
  const error = !field.value ? `Enter a new ${providerDisplayName(s.provider)} API key.`
    : hostedProvider(s.provider) && (field.value.length < 8 || field.value.length > 512 || /[^\x21-\x7e]/.test(field.value))
      ? 'Paste the full key as issued (8–512 standard letters, numbers or symbols; no spaces or line breaks).' : '';
  applyFieldValidity(field, error);
  applyFieldValidity(consent, consent.checked ? '' : `Review ${providerDisplayName(s.provider)} data-use information and confirm before saving a key.`, {
    container: consent.closest('label').querySelector('.keeper-check-label')
  });
  if (invalid || error) { (invalid || field).focus(); return; }
  if (!consent.checked) { node(ctx, 'keeper-data-use').open = true; consent.focus(); return; }
  return { provider: s.provider, key: field.value, consent: true, ...connection };
}

async function saveKey(ctx) {
  const s = state(ctx);
  if (!canEdit(ctx)) return;
  if (!canEnterKey(s)) { clearKeyEntry(ctx); status(ctx, 'Remove the saved key before connecting a different key.', true, 'key'); return; }
  status(ctx, '', false, 'key');
  const draft = readKeyDraft(ctx);
  if (!draft) return;
  const confirmation = { contextKey: s.ports.getContextKey(), generation: s.generation };
  const previousFocus = ctx.deps.document.activeElement;
  s.keyConfirmation = confirmation;
  availability(ctx);
  let confirmed;
  try { confirmed = await confirmKeeperKeyStorage({ document: ctx.deps.document, showConfirmDialog: s.ports.showConfirmDialog, provider: draft.provider }); }
  catch { confirmed = false; }
  if (s.keyConfirmation !== confirmation) return;
  if (!authorized(s) || confirmation.contextKey !== s.ports.getContextKey() || confirmation.generation !== s.generation) { invalidateKeeperSettings(ctx, { access: !authorized(s) }); return; }
  s.keyConfirmation = null;
  availability(ctx);
  if (previousFocus?.isConnected) previousFocus.focus({ preventScroll: true });
  if (!confirmed) { status(ctx, 'Key not saved. Your saved configuration is unchanged.', false, 'key'); return; }
  if (!experimentalFeatureEnabled(ctx, 'keeper_ai')) {
    status(ctx, 'Key not sent. Keeper AI visibility is off or unverified. Your key entry and consent selection are kept in this tab.', true, 'key');
    return;
  }
  const currentDraft = readKeyDraft(ctx);
  if (!currentDraft || Object.keys(draft).some(key => draft[key] !== currentDraft[key])) {
    status(ctx, 'Key not saved. Review the connection details and consent before trying again.', true, 'key'); return;
  }
  await writeKey(ctx, draft, confirmation.contextKey);
}

async function writeKey(ctx, draft, contextKey) {
  const s = state(ctx);
  const azure = draft.provider === 'azure_foundry';
  clearKeyEntry(ctx);
  clearSetupFeedback(ctx);
  const write = performSetupAction(ctx, {
    area: 'key', failure: 'The key could not be saved.', supersedeCatalog: true,
    working: `Saving the ${azure ? 'connection' : 'key'} for ${providerDisplayName(draft.provider)}. No automatic enablement…`,
    success: azure ? 'Connection saved. Loading the saved deployment locally next.' : 'Key saved. Loading compatible model candidates next.',
    work: async (current, signal) => {
      await s.ports.api.saveKey(draft, { signal });
      if (current()) {
        s.models = []; s.selection = null; s.catalogState = 'idle'; s.editConnection = false;
        resetAzureConnection(ctx); node(ctx, 'keeper-data-use').open = false;
        if (isActive(s)) s.ports.configurationChanged();
      }
    }
  });
  const writeGeneration = s.generation;
  const saved = await write;
  if (!saved || s.generation !== writeGeneration || !authorized(s) || contextKey !== s.ports.getContextKey()) return;
  if (saved.configured !== true || (azure && (saved.connection?.resource !== draft.resource || saved.connection?.deployment !== draft.deployment))) {
    status(ctx, `The saved ${azure ? 'connection' : 'key'} could not be confirmed. Reload AI settings before continuing.`, true, 'key'); return;
  }
  await refreshCatalog(ctx);
}

function editAzureConnection(ctx, edit) {
  const s = state(ctx);
  if (!canEdit(ctx) || s.provider !== 'azure_foundry' || s.data.configured !== true) return;
  clearKeyEntry(ctx); clearSetupFeedback(ctx);
  s.editConnection = edit;
  resetAzureConnection(ctx, edit ? s.data.connection : null);
  render(ctx);
  node(ctx, edit ? 'keeper-azure-resource' : 'keeper-edit-connection').focus();
}

async function removeKey(ctx) {
  const s = state(ctx);
  if (!canEdit(ctx) || s.data.configured !== true || s.editConnection) return;
  const key = s.ports.getContextKey(), generation = s.generation, provider = s.provider;
  const confirmed = await s.ports.showConfirmDialog({ title: `Remove the ${providerDisplayName(s.provider)} key?`, message: 'This deletes only this provider’s saved key. If active, Keeper AI is disabled and current requests are revoked. Another saved key is never promoted automatically. Saved reports, care records and shared allowance remain unchanged.', confirmLabel: 'Remove key', cancelLabel: 'Keep key', variant: 'danger' });
  if (!confirmed || !canEdit(ctx) || key !== s.ports.getContextKey() || generation !== s.generation || provider !== s.provider || s.editConnection) return;
  await performSetupAction(ctx, {
    area: 'key', failure: 'The saved key could not be removed.', supersedeCatalog: true,
    working: 'Removing the key…', success: 'Key removed for the selected provider. Other saved keys, the shared allowance, reports and care records are unchanged.',
    work: async (current, signal) => {
      await s.ports.api.removeKey({ signal, provider });
      if (current()) { clearKeyEntry(ctx); clearSetupFeedback(ctx); s.models = []; s.selection = null; s.catalogState = 'idle'; if (isActive(s)) s.ports.configurationChanged(); }
    }
  });
}

function saveModel(ctx) {
  const s = state(ctx), model = node(ctx, 'keeper-model').value;
  if (!canEdit(ctx) || s.editConnection) return;
  if (s.data.configured !== true || !candidate(s, model) || model === s.data.model) { status(ctx, 'Choose a compatible model from the loaded candidates first.', true, 'model'); return; }
  return performSetupAction(ctx, {
    area: 'model', failure: 'The selected model could not be saved.', supersedeCatalog: true,
    working: `Saving the selected model for ${providerDisplayName(s.provider)}…`, success: 'Model saved. Test this exact key and model, then explicitly enable AI.',
    work: async (current, signal) => { await s.ports.api.updateSettings({ model, provider: s.provider }, { signal }); if (current()) { s.selection = model; status(ctx, '', false, 'enable'); if (isActive(s)) s.ports.configurationChanged(); } }
  });
}

async function testModel(ctx) {
  const s = state(ctx);
  if (!canEdit(ctx) || s.editConnection) return;
  const model = s.data.model;
  if (s.data.configured !== true || !candidate(s, model) || node(ctx, 'keeper-model').value !== model) { status(ctx, 'Load compatible candidates and save the selected model before testing.', true, 'model'); return; }
  if (cooldownRemaining(ctx) || s.data.usage.calls >= s.data.daily_limit) { availability(ctx); return; }
  status(ctx, '', false, 'enable');
  return performSetupAction(ctx, {
    area: 'model', action: 'test',
    working: 'Testing the saved key and exact selected model with synthetic data…',
    work: (_current, signal) => s.ports.api.test({ signal, provider: s.provider }),
    success: latest => {
      // performSetupAction checks authorization, scope and generation immediately before this callback.
      if (latest.validated && latest.model === model) {
        return { message: 'Test passed. Enable AI when ready.', toast: 'Key and model test passed.' };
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
  return performSetupAction(ctx, { area: 'limit', failure: 'The daily provider request limit could not be saved.', working: 'Saving the daily provider request limit…', success: 'Daily provider request limit saved.', work: async (current, signal) => { await state(ctx).ports.api.updateSettings({ daily_limit: dailyLimit }, { signal }); if (current()) state(ctx).limitDraft = null; } });
}

function toggleEnabled(ctx) {
  const s = state(ctx), field = node(ctx, 'keeper-enabled'), enabled = field.checked;
  field.checked = s.data?.enabled === true;
  if (!canEdit(ctx)) return;
  if (enabled && !canEnable(ctx)) {
    const next = !s.data.configured ? 'Connect a key first.' : !s.data.model ? 'Choose and save a model first.'
      : node(ctx, 'keeper-model').value !== s.data.model ? 'Save the selected model first.' : 'Test the saved model first.';
    status(ctx, `Keeper AI could not be enabled. ${next}`, true, 'enable');
    return;
  }
  if (!enabled && !s.data.enabled) return;
  return performSetupAction(ctx, {
    area: 'enable', failure: enabled ? 'Keeper AI could not be enabled.' : 'Keeper AI could not be disabled.',
    working: enabled ? 'Enabling Keeper AI…' : 'Disabling Keeper AI…',
    success: latest => latest.enabled !== enabled ? { message: 'The setting could not be confirmed. Reload AI settings before continuing.', error: true }
      : enabled ? 'Keeper AI enabled.' : 'Keeper AI disabled. Saved reports remain available.',
    work: async (current, signal) => { await s.ports.api.updateSettings({ enabled, provider: s.provider }, { signal }); if (current()) s.ports.configurationChanged(); }
  });
}

async function testCareModel(ctx) {
  const s = state(ctx);
  if (!canEdit(ctx) || !s.data.configured || !s.data.model || !s.ports.api.testCare
    || hostedProvider(s.provider) || s.data.capabilities?.care?.validation_state === 'unsupported') return;
  const confirmation = { contextKey: s.ports.getContextKey(), generation: s.generation, provider: s.provider };
  s.keyConfirmation = confirmation; availability(ctx);
  let confirmed = false;
  try {
    confirmed = await s.ports.showConfirmDialog({ title: `Test care research with ${providerDisplayName(s.provider)}?`,
      message: `${providerDisplayName(s.provider)} · ${s.data.model} · HIGH reasoning with native search. Sends synthetic species, not your saved care records. Uses up to 2 shared daily provider requests; native search may have separate charges. This does not replace report qualification, enable AI or save a care sheet.`,
      confirmLabel: 'Test care research', cancelLabel: 'Cancel', variant: 'primary' });
  } catch { /* No confirmation means no provider send. */ }
  if (s.keyConfirmation !== confirmation) return;
  s.keyConfirmation = null; availability(ctx);
  if (!confirmed || confirmation.contextKey !== s.ports.getContextKey() || confirmation.generation !== s.generation || !canEdit(ctx)) return;
  return performSetupAction(ctx, { area: 'model', action: 'care-test', working: `Testing ${providerDisplayName(s.provider)} native search and HIGH reasoning with synthetic species…`,
    work: (_current, signal) => s.ports.api.testCare({ provider: confirmation.provider, signal }),
    success: 'Care test finished. Qualification is shown below; no care sheet was saved and AI was not enabled.' });
}

export function bindKeeperSettings(ctx, ports, { signal } = {}) {
  ctx.state.keeperSettings ||= { generation: 0, busy: false, data: null, models: [], catalogState: 'idle' };
  const s = state(ctx);
  s.ports = Object.freeze({ ...requirePorts('Keeper settings', ports, ['isAuthenticated', 'isOwner', 'isDemo', 'getContextKey', 'configurationChanged', 'showConfirmDialog', 'showToast']),
    context: ctx,
    api: Object.freeze({ ...requirePorts('Keeper settings API', ports.api, ['settings', 'saveKey', 'removeKey', 'models', 'cachedModels', 'updateSettings', 'test']),
      ...(typeof ports.api.testCare === 'function' ? { testCare: ports.api.testCare } : {}) }) });
  const root = node(ctx, 'keeper-ai-settings-section');
  if (!root || s.bound || signal?.aborted) return;
  s.bound = true;
  const options = signal ? { signal } : undefined;
  availability(ctx);
  node(ctx, 'keeper-settings-retry').addEventListener('click', () => { void loadKeeperSettings(ctx); }, options);
  node(ctx, 'keeper-key-form').addEventListener('submit', event => { event.preventDefault(); void saveKey(ctx); }, options);
  node(ctx, 'keeper-edit-connection').addEventListener('click', () => editAzureConnection(ctx, true), options);
  node(ctx, 'keeper-cancel-connection').addEventListener('click', () => editAzureConnection(ctx, false), options);
  node(ctx, 'keeper-remove-key').addEventListener('click', () => { void removeKey(ctx); }, options);
  node(ctx, 'keeper-refresh-models').addEventListener('click', () => { void refreshCatalog(ctx); }, options);
  node(ctx, 'keeper-save-model').addEventListener('click', () => { void saveModel(ctx); }, options);
  node(ctx, 'keeper-test-model').addEventListener('click', () => { void testModel(ctx); }, options);
  node(ctx, 'keeper-provider')?.addEventListener('change', () => {
    if (!canEdit(ctx)) return;
    const provider = node(ctx, 'keeper-provider').value;
    if (!knownProvider(provider)) { availability(ctx); return; }
    cancelCachedModels(ctx); clearKeyEntry(ctx); clearSetupFeedback(ctx);
    resetAzureConnection(ctx); s.editConnection = false;
    node(ctx, 'keeper-data-use').open = false;
    s.provider = provider;
    s.models = []; s.selection = null; s.catalogState = 'idle';
    s.data = selectedProviderSettings(s, s.envelope); render(ctx);
    if (s.data?.configured) void loadCachedModels(ctx);
  }, options);
  node(ctx, 'keeper-activate-provider')?.addEventListener('click', () => {
    if (!canEdit(ctx) || s.editConnection || isActive(s)) return;
    void performSetupAction(ctx, { working: `Selecting ${providerDisplayName(s.provider)} and turning AI off…`,
      work: async (_current, signal) => { await s.ports.api.updateSettings({ provider: s.provider }, { signal }); s.ports.configurationChanged(); },
      success: 'Active provider changed. Saved keys and shared allowance are retained. Test if needed, then explicitly enable Keeper AI.' });
  }, options);
  node(ctx, 'keeper-test-care')?.addEventListener('click', () => { void testCareModel(ctx); }, options);
  node(ctx, 'keeper-enabled').addEventListener('change', () => { void toggleEnabled(ctx); }, options);
  node(ctx, 'keeper-limit-form').addEventListener('submit', event => { event.preventDefault(); void saveLimit(ctx); }, options);
  node(ctx, 'keeper-model').addEventListener('change', () => {
    if (!canEdit(ctx)) return;
    s.selection = node(ctx, 'keeper-model').value;
    availability(ctx);
    status(ctx, node(ctx, 'keeper-model').value !== s.data.model ? 'Selection not saved. Saving a different model disables AI and requires a new test.' : 'The saved model is selected.', false, 'model');
  }, options);
  root.addEventListener('input', event => {
    if (event.target.matches('#keeper-azure-fields input')) {
      if (event.target.getAttribute('aria-invalid') === 'true') refreshAzureField(event.target, { live: true });
    } else if (event.target.matches('input')) clearFieldValidity(event.target);
    if (event.target.id === 'keeper-daily-limit') s.limitDraft = event.target.value;
  }, options);
  node(ctx, 'keeper-azure-fields').addEventListener('focusout', ({ target, relatedTarget }) => {
    if (!target.matches('input:enabled')) return;
    target.value = trimAsciiWhitespace(target.value);
    // Let submit validate the whole form. A new inline error during pointer-down can move
    // the action button before pointer-up, swallowing the click.
    if (target.value && !relatedTarget?.closest('#keeper-key-form button')) refreshAzureField(target);
  }, options);
  signal?.addEventListener('abort', () => { s.bound = false; invalidateKeeperSettings(ctx); }, { once: true });
}
