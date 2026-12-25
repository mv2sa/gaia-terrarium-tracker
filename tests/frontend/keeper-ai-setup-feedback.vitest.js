import { readFileSync } from 'node:fs';
import { showToast } from '../../public/app/core/ui-primitives.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { revealSetupOutcome, setupStatus, setupError, clearSetupFeedback } from '../../public/app/features/keeper-ai/setup-feedback.js';
import { installScopedFetch } from '../../public/app/core/browser-compatibility.js';
import { createKeeperApi } from '../../public/app/features/keeper-ai/api.js';
import { bindKeeperSettings, loadKeeperSettings } from '../../public/app/features/keeper-ai/setup.js';
import { deferred } from './helpers/reports-test-context.js';

const el = id => document.getElementById(id);
const settle = async () => { for (let i = 0; i < 40; i++) await Promise.resolve(); };

describe('Keeper saved choices and retest feedback', () => {
  let ctx, controller, data, requests, ports, catalog, cacheFailure, key, cacheGate, careTestFailure, settingsGate;
  beforeEach(() => {
    document.body.innerHTML = readFileSync('public/html/10-tab-settings-system-engine-oracle.html', 'utf8');
    controller = new AbortController(); cacheFailure = false; key = 1; requests = []; cacheGate = null; careTestFailure = null; settingsGate = null;
    data = { configured: true, enabled: false, validated: false, model: 'models/gemini-a', model_name: 'Gemini A', daily_limit: 20, usage: { calls: 0 } };
    catalog = ['a', 'b'].map(id => ({ id: `models/gemini-${id}`, name: `Gemini ${id.toUpperCase()}`, input_token_limit: 32000, output_token_limit: 8000 }));
    const api = createKeeperApi({ apiPathForTerrarium: path => path, fetch: vi.fn(async (url, init) => {
      url = url.replace(/\?provider=google$/, '');
      requests.push({ url, ...init });
      if (url.endsWith('/settings') && settingsGate) await settingsGate.promise;
      if (url.endsWith('/models') && cacheFailure) throw new Error('Synthetic cache read unavailable');
      if (url.endsWith('/models') && init.method === 'GET' && cacheGate) {
        const saved = structuredClone(catalog);
        await cacheGate.promise;
        return { ok: true, json: async () => ({ models: saved, cached: true }) };
      }
      if (url.endsWith('/settings') && init.method === 'PUT') {
        const body = JSON.parse(init.body);
        if (body.model && body.model !== data.model) Object.assign(data, { enabled: false, validated: false });
        Object.assign(data, body);
      }
      if (url.endsWith('/key') && init.method === 'DELETE') Object.assign(data, { configured: false, enabled: false, validated: false, model: null });
      if (url.endsWith('/care/test')) {
        if (careTestFailure === 'TIMEOUT') return new Promise(() => {});
        if (careTestFailure) return { ok: false, status: 504, json: async () => ({ code: careTestFailure, message: 'Stale migration diagnosis' }) };
        return { ok: true, json: async () => ({}) };
      }
      if (url.endsWith('/test')) { data.validated = true; data.usage.calls += 2; }
      return { ok: true, json: async () => structuredClone(url.endsWith('/models') ? { models: catalog, cached: true } : data) };
    }) });
    ports = { api, isAuthenticated: () => true, isOwner: () => true, isDemo: () => false, getContextKey: () => key,
      configurationChanged: vi.fn(), showConfirmDialog: vi.fn(), showToast: vi.fn() };
    ctx = { state: { experimentalFeatures: { features: { keeper_ai: true } } }, deps: { document }, actions: {} };
    bindKeeperSettings(ctx, ports, { signal: controller.signal });
  });
  afterEach(() => { controller.abort(); document.body.replaceChildren(); vi.restoreAllMocks(); vi.useRealTimers(); });

  it.each(['success', 'changed', 'unconfirmed', 'abort', 'failure'])('publishes model test feedback only after a current settings read: %s', async mode => {
    await loadKeeperSettings(ctx);
    const local = el('keeper-model-status');
    el('keeper-ai-settings-section').hidden = false;
    settingsGate = deferred();
    const atDispatch = [];
    ports.showToast.mockImplementation(() => atDispatch.push(local.textContent));
    el('keeper-test-model').click();
    await settle();
    expect(requests.at(-1).url).toMatch(/\/settings$/);
    expect(ports.showToast).not.toHaveBeenCalled();
    if (mode === 'changed') key++;
    if (mode === 'abort') controller.abort();
    data.validated = mode !== 'unconfirmed';
    if (mode === 'failure') settingsGate.reject(new Error('Synthetic read failed'));
    else settingsGate.resolve();
    await settle();
    if (mode !== 'success') {
      expect(ports.showToast).not.toHaveBeenCalled();
      expect(document.querySelector('.toast')).toBeNull();
      expect(el('keeper-model-error').textContent.includes('Test not confirmed')).toBe(mode === 'unconfirmed');
    } else {
      expect(atDispatch).toEqual(['Test passed. Enable AI when ready.']);
      expect(ports.showToast).toHaveBeenCalledExactlyOnceWith('Key and model test passed.', 'success');
    }
  });

  it.each([true, false])('uses the local model result only when the section is visible: %s', async visible => {
    vi.useFakeTimers();
    ports.showToast = showToast;
    bindKeeperSettings(ctx, ports, { signal: controller.signal });
    await loadKeeperSettings(ctx);
    el('keeper-ai-settings-section').hidden = !visible;
    el('keeper-test-model').click();
    await settle();
    const local = el('keeper-model-status');
    expect(local.textContent).toContain('Test passed.');
    expect(Boolean(local.closest('[hidden]'))).toBe(!visible);
    const toast = document.querySelector('.toast.success');
    const initial = visible ? 'Key and model test passed.' : '';
    expect(toast.textContent).toBe(initial);
    vi.advanceTimersToNextFrame();
    expect(toast.textContent).toBe(initial);
    vi.advanceTimersToNextFrame();
    expect(toast.textContent).toBe('Key and model test passed.');
    expect(toast.getAttribute('role')).toBe(visible ? null : 'status');
    expect(toast.getAttribute('aria-hidden')).toBe(visible ? 'true' : null);
  });

  it('restores saved choices and selected-model testing after reload without paid catalog discovery', async () => {
    await loadKeeperSettings(ctx);
    expect(el('keeper-model').value).toBe('models/gemini-a');
    expect(el('keeper-model').disabled).toBe(false);
    expect(el('keeper-test-model').disabled).toBe(false);
    expect(requests.filter(request => request.url.endsWith('/models')).map(request => request.method)).toEqual(['GET']);
    el('keeper-test-model').click(); await settle();
    expect(data.validated).toBe(true);
    expect(data.enabled).toBe(false);
    await loadKeeperSettings(ctx);
    expect(el('keeper-enabled').disabled).toBe(false);
    expect(requests.some(request => request.url.endsWith('/models') && request.method === 'POST')).toBe(false);
  });

  it.each([false, null])('keeps unsent key and consent drafts when Keeper visibility becomes %s during confirmation', async decision => {
    Object.assign(data, { configured: false, model: null, model_name: null });
    const confirmation = deferred();
    ports.showConfirmDialog.mockReturnValue(confirmation.promise);
    await loadKeeperSettings(ctx);
    const keyField = el('keeper-api-key'), consent = el('keeper-key-consent');
    keyField.value = 'synthetic-unsent-key';
    consent.checked = true;
    el('keeper-key-form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    await settle();
    expect(ports.showConfirmDialog).toHaveBeenCalledOnce();
    ctx.state.experimentalFeatures.features.keeper_ai = decision;
    confirmation.resolve(true);
    await settle();

    expect(requests.filter(request => request.method !== 'GET')).toEqual([]);
    expect(keyField.value).toBe('synthetic-unsent-key');
    expect(consent.checked).toBe(true);
    expect(el('keeper-key-error').hidden).toBe(false);
    expect(el('keeper-key-error').textContent).toContain('Key not sent. Keeper AI visibility is off or unverified.');
    expect(el('keeper-key-error').textContent).not.toContain(keyField.value);
  });

  it.each(['REQUEST_TIMEOUT', 'TIMEOUT'])('shows %s beside the care test without success, migration advice, or a retry', async code => {
    vi.useFakeTimers();
    Object.assign(data, { enabled: true, validated: true, capabilities: { care: { ready: false, validation_state: 'not_tested' } } });
    careTestFailure = code;
    const confirmation = deferred();
    ports.showConfirmDialog.mockReturnValue(confirmation.promise);
    await loadKeeperSettings(ctx);
    el('keeper-test-care').click(); await settle();
    expect(requests.every(request => request.method === 'GET')).toBe(true);
    confirmation.resolve(true); await settle();
    if (code === 'TIMEOUT') await vi.advanceTimersByTimeAsync(120000);

    const error = el('keeper-model-error');
    expect(error.hidden).toBe(false);
    expect(error.getAttribute('role')).toBe('alert');
    expect(error.closest('.keeper-setup-step').contains(el('keeper-test-care'))).toBe(true);
    expect(error.querySelector('[data-keeper-outcome]').textContent).toBe('Care research test timed out. If a request was sent, the provider may still charge.');
    expect(error.querySelector('details p').textContent).toBe('No care sheet changed.');
    expect(error.textContent).not.toMatch(/migration|nothing was sent/i);
    expect(el('keeper-care-test-state').textContent).toBe('Care research: Not tested.');
    expect(el('keeper-model-status').hidden).toBe(true);
    expect(el('keeper-settings-error').hidden).toBe(true);
    expect(el('keeper-enabled').checked).toBe(true);
    expect(el('keeper-test-care').disabled).toBe(false);
    const writes = requests.filter(request => request.method !== 'GET');
    expect(writes.map(request => [request.method, request.url])).toEqual([['POST', '/api/keeper-ai/care/test']]);
    expect(writes[0].signal.aborted).toBe(code === 'TIMEOUT');
    expect(ports.showToast).not.toHaveBeenCalled();
  });

  it('does not report a test timeout when only the settings read timed out', async () => {
    Object.assign(data, { enabled: true, validated: true });
    const settings = vi.fn(ports.api.settings).mockImplementationOnce(ports.api.settings)
      .mockRejectedValueOnce(Object.assign(new Error('Settings read deadline'), { code: 'TIMEOUT' }));
    bindKeeperSettings(ctx, { ...ports, api: { ...ports.api, settings } }, { signal: controller.signal });
    ports.showConfirmDialog.mockResolvedValue(true);
    await loadKeeperSettings(ctx);
    el('keeper-test-care').click(); await settle();
    expect(el('keeper-model-error').hidden).toBe(false);
    expect(el('keeper-model-error').textContent).not.toContain('Care research test timed out.');
    expect(el('keeper-model-status').hidden).toBe(true);
    expect(settings).toHaveBeenCalledTimes(3);
    expect(requests.filter(request => request.method === 'POST').map(request => request.url)).toEqual(['/api/keeper-ai/care/test']);
  });

  it('distinguishes an upgrade retest from an untested model and exposes a monotonic countdown before dispatch', async () => {
    vi.useFakeTimers();
    Object.assign(data, { validation_state: 'contract_changed', cooldown_remaining_seconds: 3 });
    await loadKeeperSettings(ctx);
    expect(el('keeper-model-state').textContent).toContain('response checks changed');
    expect(el('keeper-test-help').textContent).toContain('Test available in 3s');
    vi.setSystemTime(Date.now() + 3600000);
    expect(el('keeper-test-help').textContent).toContain('Test available in 3s');
    expect(el('keeper-test-model').disabled).toBe(true);
    el('keeper-test-model').dispatchEvent(new Event('click')); await settle();
    expect(requests.some(request => request.url.endsWith('/test'))).toBe(false);
    await vi.advanceTimersByTimeAsync(3000);
    expect(el('keeper-test-model').disabled).toBe(false);
    expect(el('keeper-test-help').textContent).toContain('two provider requests');
    expect(data.enabled).toBe(false);
    expect(requests.every(request => request.method === 'GET')).toBe(true);
  });

  it('preserves unsaved model and daily-limit drafts on reopening and does not spend requests', async () => {
    data.validated = true;
    await loadKeeperSettings(ctx);
    el('keeper-model').value = 'models/gemini-b'; el('keeper-model').dispatchEvent(new Event('change'));
    el('keeper-daily-limit').value = '42'; el('keeper-daily-limit').dispatchEvent(new Event('input', { bubbles: true }));
    await loadKeeperSettings(ctx);
    expect(el('keeper-model').value).toBe('models/gemini-b');
    expect(el('keeper-save-model').disabled).toBe(false);
    expect(el('keeper-daily-limit').value).toBe('42');
    expect(el('keeper-enabled').disabled).toBe(true);
    expect(requests.every(request => request.method === 'GET')).toBe(true);
  });

  it('keeps validated enablement usable if cached choices cannot load and offers explicit recovery without a paid refresh', async () => {
    data.validated = true; cacheFailure = true;
    await loadKeeperSettings(ctx);
    expect(el('keeper-model-error').textContent).toContain('Reload AI settings');
    expect(el('keeper-enabled').disabled).toBe(false);
    expect(el('keeper-refresh-models').disabled).toBe(false);
    expect(el('keeper-test-help').textContent).toContain('Reload saved choices');
    cacheFailure = false;
    await loadKeeperSettings(ctx);
    expect(el('keeper-model-error').hidden).toBe(true);
    expect(el('keeper-test-model').disabled).toBe(false);
    expect(requests.every(request => request.method === 'GET')).toBe(true);
  });

  it('does not lock independent settings while a saved-choice read is slow or unavailable', async () => {
    data.validated = true;
    const gate = deferred();
    bindKeeperSettings(ctx, { ...ports, api: { ...ports.api, cachedModels: vi.fn(() => gate.promise) } }, { signal: controller.signal });
    const loading = loadKeeperSettings(ctx); await settle();
    expect(el('keeper-settings-controls').hidden).toBe(false);
    expect(el('keeper-daily-limit').disabled).toBe(false);
    expect(el('keeper-enabled').disabled).toBe(false);
    expect(el('keeper-refresh-models').disabled).toBe(false);
    expect(el('keeper-test-model').disabled).toBe(true);
    gate.reject(new Error('Synthetic cache unavailable')); await loading;
    expect(el('keeper-enabled').disabled).toBe(false);
    expect(el('keeper-model-error').textContent).toContain('Reload AI settings');
    expect(requests.every(request => request.method === 'GET')).toBe(true);
  });

  it.each(['limit', 'enable'])('finishes a slow real API cached GET after an independent %s write, preserving its outcome and drafts', async action => {
    data.validated = true; cacheGate = deferred();
    const loading = loadKeeperSettings(ctx); await settle();
    const read = requests.find(request => request.url.endsWith('/models'));
    if (action === 'limit') {
      el('keeper-daily-limit').value = '35';
      el('keeper-save-limit').focus();
      el('keeper-limit-form').dispatchEvent(new Event('submit', { cancelable: true }));
    } else { el('keeper-enabled').focus(); el('keeper-enabled').click(); }
    await settle();
    expect(el(`keeper-${action}-status`).textContent).toContain(action === 'limit' ? 'limit saved' : 'Keeper AI enabled');
    const focus = document.activeElement;
    el('keeper-daily-limit').value = '42'; el('keeper-daily-limit').dispatchEvent(new Event('input', { bubbles: true }));
    cacheGate.resolve(); await loading; await settle();
    expect(read.signal.aborted).toBe(false);
    expect(el('keeper-model').disabled).toBe(false);
    expect(el('keeper-test-model').disabled).toBe(false);
    expect(el('keeper-model-status').textContent).not.toContain('Loading saved');
    expect(el(`keeper-${action}-status`).textContent).toContain(action === 'limit' ? 'limit saved' : 'Keeper AI enabled');
    expect(el('keeper-daily-limit').value).toBe('42');
    expect(document.activeElement).toBe(focus);
    expect(data.daily_limit).toBe(action === 'limit' ? 35 : 20);
    expect(data.enabled).toBe(action === 'enable');
    expect(requests.filter(request => request.url.endsWith('/models')).map(request => request.method)).toEqual(['GET']);
  });

  it('does not restart the current cooldown or overwrite an unsaved model outcome when the independent cached read completes', async () => {
    vi.useFakeTimers(); await loadKeeperSettings(ctx);
    cacheGate = deferred(); const loading = loadKeeperSettings(ctx); await settle();
    el('keeper-model').value = 'models/gemini-b'; el('keeper-model').dispatchEvent(new Event('change'));
    data.cooldown_remaining_seconds = 5;
    el('keeper-daily-limit').value = '35'; el('keeper-limit-form').dispatchEvent(new Event('submit', { cancelable: true })); await settle();
    await vi.advanceTimersByTimeAsync(2000);
    cacheGate.resolve(); await loading;
    expect(el('keeper-model').value).toBe('models/gemini-b');
    expect(el('keeper-model-status').textContent).toContain('Selection not saved');
    el('keeper-model').value = 'models/gemini-a'; el('keeper-model').dispatchEvent(new Event('change'));
    expect(el('keeper-test-help').textContent).toContain('Test available in 3s');
    expect(el('keeper-limit-status').textContent).toContain('limit saved');
    await vi.advanceTimersByTimeAsync(3000);
    expect(el('keeper-test-model').disabled).toBe(false);
    expect(requests.filter(request => request.url.endsWith('/models')).every(request => request.method === 'GET')).toBe(true);
  });

  it.each(['refresh', 'remove-key', 'account', 'unbind'])('supersedes a delayed cached response after %s without stale loading or repaint', async action => {
    cacheGate = deferred(); const gate = cacheGate;
    const loading = loadKeeperSettings(ctx); await settle();
    const read = requests.find(request => request.url.endsWith('/models'));
    catalog = [{ ...catalog[0], name: 'Current choices' }];
    if (action === 'refresh') { el('keeper-refresh-models').click(); await settle(); }
    if (action === 'remove-key') { ports.showConfirmDialog.mockResolvedValue(true); el('keeper-remove-key').click(); await settle(); }
    if (action === 'account') { key = 2; cacheGate = null; await loadKeeperSettings(ctx); }
    if (action === 'unbind') controller.abort();
    gate.resolve(); await loading; await settle();
    expect(read.signal.aborted).toBe(true);
    expect(el('keeper-model-status').textContent).not.toContain('Loading saved');
    expect(el('keeper-model').textContent).not.toContain('Gemini B');
    if (['refresh', 'account'].includes(action)) {
      expect(el('keeper-model').textContent).toContain('Current choices');
      expect(el('keeper-model').disabled).toBe(false);
      if (action === 'refresh') expect(el('keeper-model-status').textContent).toContain('Model candidates loaded');
    } else {
      expect(ctx.state.keeperSettings.models).toEqual([]);
      expect(el('keeper-model').disabled).toBe(true);
      if (action === 'unbind') expect(el('keeper-settings-controls').hidden).toBe(true);
      else expect(el('keeper-key-status').textContent).toContain('Key removed');
    }
    expect(requests.filter(request => request.url.endsWith('/models') && request.method === 'POST')).toHaveLength(action === 'refresh' ? 1 : 0);
  });

  it('rejects a delayed old-model catalog without overwriting a newer saved-model outcome', async () => {
    await loadKeeperSettings(ctx);
    catalog = [{ ...catalog[0], id: 'models/old-only', name: 'Stale choices' }];
    cacheGate = deferred(); const loading = loadKeeperSettings(ctx); await settle();
    const read = requests.findLast(request => request.url.endsWith('/models'));
    el('keeper-model').value = 'models/gemini-b'; el('keeper-model').dispatchEvent(new Event('change')); el('keeper-save-model').click(); await settle();
    cacheGate.resolve(); await loading; await settle();
    expect(read.signal.aborted).toBe(true);
    expect(data.model).toBe('models/gemini-b');
    expect(el('keeper-model').value).toBe('models/gemini-b');
    expect(el('keeper-model-status').textContent).toContain('Model saved');
    expect(el('keeper-model').textContent).not.toContain('Stale choices');
    expect(requests.filter(request => request.url.endsWith('/models')).every(request => request.method === 'GET')).toBe(true);
  });

  it('ends a hung cached read with zero-provider recovery even when an injected port ignores abort', async () => {
    vi.useFakeTimers();
    const cachedModels = vi.fn(() => new Promise(() => {}));
    bindKeeperSettings(ctx, { ...ports, api: { ...ports.api, cachedModels } }, { signal: controller.signal });
    const loading = loadKeeperSettings(ctx); await settle();
    await vi.advanceTimersByTimeAsync(120001); await loading;
    expect(ctx.state.keeperSettings.catalogRead).toBeNull();
    expect(el('keeper-model-error').textContent).toContain('Reload AI settings');
    expect(el('keeper-model-status').textContent).not.toContain('Loading saved');
    expect(el('keeper-daily-limit').disabled).toBe(false);
    expect(cachedModels).toHaveBeenCalledTimes(1);
    expect(cachedModels.mock.calls[0][0].signal.aborted).toBe(true);
    expect(requests.every(request => request.method === 'GET')).toBe(true);
  });

  it('does not let an old account’s delayed saved choices replace a new account’s selection', async () => {
    const gate = deferred();
    const cachedModels = vi.fn().mockReturnValueOnce(gate.promise).mockImplementation(ports.api.cachedModels);
    bindKeeperSettings(ctx, { ...ports, api: { ...ports.api, cachedModels } }, { signal: controller.signal });
    const loading = loadKeeperSettings(ctx); await settle();
    key = 2; data.model = 'models/gemini-b';
    await loadKeeperSettings(ctx);
    gate.resolve({ models: [{ id: 'models/old-account', name: 'Old account', input_token_limit: 32000, output_token_limit: 8000 }], cached: true });
    await loading;
    expect(el('keeper-model').value).toBe('models/gemini-b');
    expect(el('keeper-model').textContent).not.toContain('Old account');
    expect(ctx.state.keeperSettings.models).toEqual(catalog);
  });
});

describe('Keeper AI Setup Feedback and Outcome Reveal', () => {
  let ctx;

  beforeEach(() => {
    document.body.innerHTML = readFileSync('public/html/10-tab-settings-system-engine-oracle.html', 'utf8');
    document.getElementById('keeper-ai-settings-section').hidden = false;
    document.getElementById('keeper-settings-controls').hidden = false;
    ctx = { state: { experimentalFeatures: { features: { keeper_ai: true } } }, deps: { document } };
  });

  afterEach(() => {
    document.body.replaceChildren();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it.each(['reveal', 'already-visible', 'scrolled-away', 'focus-moved', 'collapsed', 'modal', 'toast'])('reveals only the current concise outcome when appropriate: %s', async scenario => {
    setupStatus(ctx, 'Daily provider request limit saved.', false, 'limit');
    const button = document.getElementById('keeper-save-limit');
    const outcome = document.getElementById('keeper-limit-status').querySelector('[data-keeper-outcome]');
    button.focus();
    outcome.style.fontSize = '32px';
    vi.stubGlobal('innerHeight', 900);
    vi.stubGlobal('scrollY', scenario === 'scrolled-away' ? 100 : 0);
    vi.stubGlobal('scrollX', 0);
    const scroll = vi.spyOn(window, 'scrollBy').mockImplementation(() => {});
    vi.spyOn(button, 'getBoundingClientRect').mockReturnValue({ top: 600, bottom: 680, left: 40, right: 280, height: 80 });
    vi.spyOn(outcome, 'getBoundingClientRect').mockReturnValue({ top: 700, bottom: scenario === 'already-visible' ? 800 : 1000, left: 40, right: 280, height: 300 });
    const header = document.createElement('header');
    header.className = 'app-header';
    header.style.position = 'sticky';
    document.body.prepend(header);
    vi.spyOn(header, 'getBoundingClientRect').mockReturnValue({ top: 0, bottom: 250, left: 0, right: 320, height: 250 });
    if (scenario === 'focus-moved') {
      const outside = document.createElement('button');
      document.body.append(outside);
      outside.focus();
    }
    if (scenario === 'collapsed') {
      document.getElementById('keeper-ai-settings-section').classList.add('collapsed');
    }
    if (scenario === 'modal') {
      const modal = document.createElement('div');
      modal.className = 'system-dialog-modal';
      document.body.append(modal);
    }
    if (scenario === 'toast') {
      const toasts = document.createElement('div');
      toasts.className = 'toast-container';
      toasts.append(document.createElement('div'));
      document.body.append(toasts);
      vi.spyOn(toasts, 'getBoundingClientRect').mockReturnValue({ top: 800, bottom: 880, left: 0, right: 320, height: 80 });
    }
    revealSetupOutcome(ctx, 'limit', button, { x: 0, y: 0 });
    if (['reveal', 'toast'].includes(scenario)) {
      expect(scroll).toHaveBeenCalledWith({ top: scenario === 'toast' ? 216 : 116, left: 0, behavior: 'instant' });
    } else {
      expect(scroll).not.toHaveBeenCalled();
    }
  });

  it('formats setupError without unconditional AI off claims', () => {
    expect(setupError({ code: 'MODEL_NOT_VALIDATED', message: 'RAW_PRIVATE_DATA' }, 'enable', 'Could not enable')).toEqual({ message: 'Keeper AI could not be enabled. Test the saved model first.' });
    expect(setupError({ code: 'MODEL_NOT_VALIDATED_UNKNOWN' }, 'enable', 'Could not enable').message).toBe('Could not enable');
    const validationErr = setupError({ code: 'TEST_FAILED' }, 'test', 'Test failed');
    expect(validationErr.message).toBe('Response validation failed.');
    expect(validationErr.detail).toContain('synthetic response failed validation');
    expect(validationErr.detail).toContain('does not mean the saved key is invalid');
    expect(validationErr.detail).not.toMatch(/AI is off|remains off/i);

    const genericErr = setupError(new Error('Network drop'), 'test', 'Test failed');
    expect(genericErr.message).toBe('Test could not complete.');
    expect(genericErr.message).not.toMatch(/AI is off|remains off/i);

    for (const code of ['REQUEST_TIMEOUT', 'TIMEOUT']) {
      expect(setupError({ code }, 'test')).toEqual({ message: 'Test could not complete.', detail: 'The request did not finish in time. You can try again.' });
    }
    expect(setupError({ code: 'STATE_MIGRATION_PENDING' }, 'care-test').detail).toContain('Owner-reviewed state migration');
  });

  it('clears all setup feedback areas via clearSetupFeedback', () => {
    setupStatus(ctx, 'Key status', false, 'key');
    setupStatus(ctx, 'Model error', true, 'model');
    expect(document.getElementById('keeper-key-status').hidden).toBe(false);
    expect(document.getElementById('keeper-model-error').hidden).toBe(false);

    clearSetupFeedback(ctx);
    expect(document.getElementById('keeper-key-status').hidden).toBe(true);
    expect(document.getElementById('keeper-model-error').hidden).toBe(true);
  });

  it('keeps installation setup endpoints unscoped while preserving an explicit review scope through the global wrapper', async () => {
    const fetch = vi.fn(async () => ({ ok: true }));
    const windowObj = { fetch };
    installScopedFetch({ state: { activeTerrarium: 'other' }, deps: { apiPathForTerrarium: (url, id) => url.includes('terrarium=') ? url : `${url}?terrarium=${id}` } }, windowObj);
    for (const path of ['status', 'settings', 'key', 'models', 'test']) {
      await windowObj.fetch(`/api/keeper-ai/${path}`);
      expect(fetch).toHaveBeenLastCalledWith(`/api/keeper-ai/${path}`, undefined);
    }
    await windowObj.fetch('/api/keeper-ai/reviews/prepare?terrarium=orchard', { method: 'POST' });
    expect(fetch).toHaveBeenLastCalledWith('/api/keeper-ai/reviews/prepare?terrarium=orchard', {
      method: 'POST', headers: expect.any(Headers)
    });
    expect(Object.fromEntries(fetch.mock.lastCall[1].headers)).toEqual({ 'x-gaia-workspace': 'real' });
  });
});
