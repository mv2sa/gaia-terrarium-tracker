import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createKeeperApi } from '../../public/app/features/keeper-ai/api.js';
import { bindKeeperSettings, invalidateKeeperSettings, loadKeeperSettings } from '../../public/app/features/keeper-ai/setup.js';
import { deferred } from './helpers/reports-test-context.js';
import { canUseKeeperProvider, keeperIdentityKey } from '../../public/app/features/keeper-ai/identity.js';

const el = id => document.getElementById(id);
const submit = id => el(id).dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
const settle = async () => { for (let i = 0; i < 40; i++) await Promise.resolve(); };
let ctx, controller, ports, data, requests, fail, owner, demo, key, pending, auth, catalog, testValidates, catalogCalls, cachedCatalog;
beforeEach(() => {
  document.body.innerHTML = readFileSync('public/html/10-tab-settings-system-engine-oracle.html', 'utf8');
  document.getElementById('keeper-ai-settings-section').hidden = false;
  controller = new AbortController();
  data = { configured: false, enabled: false, model: null, model_name: null, validated: false, daily_limit: 20, usage: { day: '2026-10-15', calls: 0, prompt_tokens: 0, output_tokens: 0, thinking_tokens: 0 } };
  requests = []; fail = null; pending = null; owner = true; demo = false; key = 1;
  catalog = [{ id: 'models/gemini-a', name: 'Gemini A', input_token_limit: 32000, output_token_limit: 8000 }, { id: 'models/gemini-b', name: 'Gemini B', input_token_limit: 32000, output_token_limit: 8000 }];
  testValidates = true;
  catalogCalls = 1;
  cachedCatalog = null;
  auth = { enabled: true, authenticated: true, userId: 'synthetic-owner', role: 'owner' };
  const api = createKeeperApi({ apiPathForTerrarium: (path, scope) => `${path}?terrarium=${scope}`, fetch: vi.fn(async (url, init) => {
    const path = new URL(url, 'http://localhost').pathname;
    const body = init.body ? JSON.parse(init.body) : undefined;
    requests.push({ url, ...init, body });
    if (fail && path.endsWith(fail.path) && init.method !== 'GET' && fail.beforeDispatch) {
      return { ok: false, status: 400, json: async () => ({ code: fail.code, rejection: fail.rejection, message: 'raw private failure MUST NOT SHOW' }) };
    }
    if (path.endsWith('/test')) {
      data.enabled = false;
      data.validated = false;
    }
    if (pending && path.endsWith(pending.path)) await pending.promise;
    if (fail && path.endsWith(fail.path) && init.method !== 'GET') return { ok: false, status: 400, json: async () => ({ code: fail.code, rejection: fail.rejection, message: 'raw private failure MUST NOT SHOW' }) };
    let result;
    if (path.endsWith('/key')) { data.configured = init.method === 'PUT'; data.enabled = false; data.validated = false; data.model = null; data.model_name = null; }
    if (path.endsWith('/settings') && init.method === 'PUT') {
      if (body.model && body.model !== data.model) { data.enabled = false; data.validated = false; }
      Object.assign(data, body);
    }
    if (path.endsWith('/models') && init.method === 'GET') {
      result = { models: cachedCatalog || (data.model ? catalog : []), cached: true };
    }
    if (path.endsWith('/models') && init.method === 'POST') { data.usage.calls += catalogCalls; cachedCatalog = catalog; result = { models: catalog }; }
    if (path.endsWith('/test')) { data.validated = testValidates; data.usage.calls += 2; result = { validated: testValidates }; }
    return { ok: true, json: async () => structuredClone(result || data) };
  }) });
  ports = { api, isAuthenticated: () => canUseKeeperProvider(auth), isOwner: () => owner && auth?.role === 'owner', isDemo: () => demo,
    getContextKey: () => `${key}|${keeperIdentityKey(auth)}`, configurationChanged: vi.fn(), showConfirmDialog: vi.fn(async () => true), showToast: vi.fn() };
  ctx = { state: { experimentalFeatures: { features: { keeper_ai: true } } }, deps: { document }, actions: {} };
  bindKeeperSettings(ctx, ports, { signal: controller.signal });
});
afterEach(() => { controller.abort(); document.body.replaceChildren(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe('Keeper AI Enable Feedback and Action Feedback', () => {
  it('names a locally blocked enable action and asks to save an unsaved selection without claiming the tested saved model is invalid', async () => {
    Object.assign(data, { configured: true, model: 'models/gemini-a', validated: true });
    await loadKeeperSettings(ctx);
    el('keeper-model').value = 'models/gemini-b'; el('keeper-model').dispatchEvent(new Event('change'));
    el('keeper-enabled').checked = true; el('keeper-enabled').dispatchEvent(new Event('change')); await settle();
    expect(el('keeper-enable-error').textContent).toBe('Keeper AI could not be enabled. Save the selected model first.');
    expect(el('keeper-enable-error').querySelector('details')).toBeNull();
    expect(el('keeper-enable-help').textContent).toBe('Save the selected model first. Test the saved model before enabling Keeper AI.');
    expect(el('keeper-enabled').checked).toBe(false);
    expect(data.validated).toBe(true);
    expect(requests.some(request => request.body?.enabled === true)).toBe(false);
  });

  it('restores the switch focus after its verified enable request when no other control has taken focus', async () => {
    Object.assign(data, { configured: true, model: 'models/gemini-a', validated: true });
    await loadKeeperSettings(ctx);
    el('keeper-enabled').focus();
    el('keeper-enabled').click(); await settle();
    expect(el('keeper-enabled').checked).toBe(true);
    expect(el('keeper-enable-status').textContent).toBe('Keeper AI enabled.');
    expect(el('keeper-enabled').disabled).toBe(false);
    expect(document.activeElement).toBe(el('keeper-enabled'));
  });

  it('provides independent atomic action-local announcements and alerts beside their controls', () => {
    for (const area of ['key', 'model', 'limit', 'enable']) {
      expect(el(`keeper-${area}-status`).getAttribute('role')).toBe('status');
      expect(el(`keeper-${area}-status`).getAttribute('aria-live')).toBe('polite');
      expect(el(`keeper-${area}-error`).getAttribute('role')).toBe('alert');
      for (const kind of ['status', 'error']) {
        const feedback = el(`keeper-${area}-${kind}`);
        expect(feedback.getAttribute('aria-atomic')).toBe('true');
        expect(feedback.closest('.keeper-setup-step').getAttribute('aria-labelledby')).toBe(`keeper-${['limit', 'enable'].includes(area) ? 'enable' : area}-heading`);
      }
    }
    expect(el('keeper-limit-status').closest('form')).toBe(el('keeper-limit-form'));
    expect(el('keeper-enable-status').parentElement).toBe(el('keeper-enabled').closest('label').parentElement);
  });

  it.each([
    ['key', '/key', 'Saving the key', 'Key saved'],
    ['catalog', '/models', 'Requesting compatible', 'Model candidates loaded'],
    ['model', '/settings', 'Saving the selected model', 'Model saved'],
    ['test', '/test', 'Testing the saved key', 'Test passed'],
    ['limit', '/settings', 'Saving the daily', 'limit saved'],
    ['enable', '/settings', 'Enabling Keeper AI', 'Keeper AI enabled']
  ])('keeps %s progress and completion at the relevant action, preserving busy guards', async (action, path, progress, success) => {
    Object.assign(data, { configured: action !== 'key', model: action !== 'key' ? 'models/gemini-a' : null, validated: true });
    await loadKeeperSettings(ctx);
    if (action !== 'key') { el('keeper-refresh-models').click(); await settle(); }
    const gate = deferred(); pending = { path, ...gate };
    const area = ['catalog', 'test'].includes(action) ? 'model' : action;
    if (action === 'key') { el('keeper-api-key').value = 'synthetic-key'; el('keeper-key-consent').checked = true; submit('keeper-key-form'); }
    if (action === 'catalog') el('keeper-refresh-models').click();
    if (action === 'model') { el('keeper-model').value = 'models/gemini-b'; el('keeper-model').dispatchEvent(new Event('change')); el('keeper-save-model').click(); }
    if (action === 'test') el('keeper-test-model').click();
    if (action === 'limit') { el('keeper-daily-limit').value = '35'; submit('keeper-limit-form'); }
    if (action === 'enable') el('keeper-enabled').click();
    await settle();
    expect(el(`keeper-${area}-status`).textContent).toContain(progress);
    expect(el(`keeper-${area}-error`).hidden).toBe(true);
    expect(el('keeper-settings-status').hidden).toBe(true);
    const count = requests.length;
    submit('keeper-limit-form'); el('keeper-refresh-models').dispatchEvent(new Event('click')); await settle();
    expect(requests).toHaveLength(count);
    gate.resolve(); await settle();
    expect(el(`keeper-${area}-status`).textContent).toContain(success);
    expect(el(`keeper-${area}-error`).hidden).toBe(true);
    expect(el('keeper-settings-status').hidden).toBe(true);
  });

  it('keeps limit and enable results independent instead of overwriting one with the other', async () => {
    Object.assign(data, { configured: true, model: 'models/gemini-a', validated: true });
    await loadKeeperSettings(ctx);
    submit('keeper-limit-form'); await settle();
    el('keeper-enabled').click(); await settle();
    expect(el('keeper-limit-status').textContent).toBe('Daily provider request limit saved.');
    expect(el('keeper-enable-status').textContent).toContain('Keeper AI enabled');
    fail = { path: '/settings', code: 'INVALID_SETTINGS' };
    submit('keeper-limit-form'); await settle();
    expect(el('keeper-limit-error').textContent).toContain('limit could not be saved');
    expect(el('keeper-limit-status').hidden).toBe(true);
    expect(el('keeper-enable-status').textContent).toContain('Keeper AI enabled');
    expect(el('keeper-settings-error').hidden).toBe(true);
  });

  it('restores focus to the compact key state without scrolling when save or removal hides the triggering control', async () => {
    await loadKeeperSettings(ctx);
    const focus = vi.spyOn(el('keeper-key-state'), 'focus');
    el('keeper-api-key').value = 'synthetic-key'; el('keeper-key-consent').checked = true;
    el('keeper-save-key').focus(); submit('keeper-key-form'); await settle();
    expect(document.activeElement).toBe(el('keeper-key-state'));
    expect(focus).toHaveBeenLastCalledWith({ preventScroll: true });
    expect(el('keeper-key-entry').hidden).toBe(true);
    el('keeper-remove-key').focus(); el('keeper-remove-key').click(); await settle();
    expect(document.activeElement).toBe(el('keeper-key-state'));
    expect(focus).toHaveBeenLastCalledWith({ preventScroll: true });
    expect(el('keeper-key-entry').hidden).toBe(false);
  });

  it('keeps the connection form hidden when removal fails, then restores it only after successful removal', async () => {
    data.configured = true;
    await loadKeeperSettings(ctx);
    fail = { path: '/key', code: 'PROVIDER_ERROR' };
    el('keeper-remove-key').click(); await settle();
    expect(el('keeper-key-entry').hidden).toBe(true);
    expect(el('keeper-saved-key-actions').hidden).toBe(false);
    expect(el('keeper-key-error').textContent).toContain('could not be removed');
    expect(el('keeper-key-status').hidden).toBe(true);
    fail = null;
    el('keeper-remove-key').click(); await settle();
    expect(el('keeper-key-entry').hidden).toBe(false);
    expect(el('keeper-key-error').hidden).toBe(true);
    expect(el('keeper-key-status').textContent).toContain('Key removed');
    expect(el('keeper-key-consent').getAttribute('aria-invalid')).not.toBe('true');
  });

  it.each(['TEST_FAILED', 'INVALID_RESPONSE', 'RESPONSE_REJECTED'])('describes %s as synthetic response validation failure, not invalid credentials', async code => {
    Object.assign(data, { configured: true, model: 'models/gemini-a' });
    await loadKeeperSettings(ctx);
    el('keeper-refresh-models').click(); await settle();
    fail = { path: '/test', code, rejection: { stage: 'quantity', reason: 'UNSUPPORTED_QUANTITY', value: 'RAW_SENTINEL_PRIVATE' } };
    el('keeper-test-model').click(); await settle();
    expect(el('keeper-model-error').textContent).toContain('synthetic response failed validation');
    expect(el('keeper-model-error').textContent).toContain('does not mean the saved key is invalid');
    expect(el('keeper-model-error').textContent).toContain('Reference: quantity/UNSUPPORTED_QUANTITY');
    expect(el('keeper-model-error').querySelector('[data-keeper-outcome]').textContent).toBe('Response validation failed.');
    expect(el('keeper-model-error').querySelector('details').open).toBe(false);
    expect(el('keeper-model-error').textContent).not.toMatch(/MUST NOT SHOW|RAW_SENTINEL|must check setup/i);
    expect(el('keeper-model-status').hidden).toBe(true);
    expect(ports.showToast).not.toHaveBeenCalled();
  });

  it('marks an unsuccessful canonical test receipt as an error, never as a success-like notice', async () => {
    Object.assign(data, { configured: true, model: 'models/gemini-a' });
    await loadKeeperSettings(ctx);
    el('keeper-refresh-models').click(); await settle();
    testValidates = false;
    el('keeper-test-model').click(); await settle();
    expect(el('keeper-model-error').textContent).toContain('did not validate');
    expect(el('keeper-model-status').hidden).toBe(true);
    expect(el('keeper-settings-status').hidden).toBe(true);
    expect(ports.showToast).not.toHaveBeenCalled();
  });

  it('clears preexisting enable success feedback and turns switch off when an enabled model is retested successfully', async () => {
    Object.assign(data, { configured: true, model: 'models/gemini-a', validated: true });
    await loadKeeperSettings(ctx);
    el('keeper-refresh-models').click(); await settle();
    el('keeper-enabled').click(); await settle();
    expect(data.enabled).toBe(true); expect(el('keeper-enabled').checked).toBe(true);
    expect(el('keeper-enable-status').textContent).toContain('Keeper AI enabled');
    expect(el('keeper-enable-status').hidden).toBe(false);

    el('keeper-test-model').click(); await settle();
    expect(data.enabled).toBe(false); expect(data.validated).toBe(true);
    expect(el('keeper-enabled').checked).toBe(false);
    expect(el('keeper-enable-status').hidden).toBe(true); expect(el('keeper-enable-error').hidden).toBe(true);
    expect(el('keeper-model-status').textContent).toBe('Test passed. Enable AI when ready.');
    expect(el('keeper-model-status').hidden).toBe(false); expect(el('keeper-model-error').hidden).toBe(true);
    expect(ports.showToast).toHaveBeenCalledWith('Key and model test passed.', 'success');
  });

  it('clears preexisting enable success feedback and turns switch off when an enabled model retest fails', async () => {
    Object.assign(data, { configured: true, model: 'models/gemini-a', validated: true });
    await loadKeeperSettings(ctx);
    el('keeper-refresh-models').click(); await settle();
    el('keeper-enabled').click(); await settle();
    expect(data.enabled).toBe(true); expect(el('keeper-enabled').checked).toBe(true);
    expect(el('keeper-enable-status').textContent).toContain('Keeper AI enabled');
    expect(el('keeper-enable-status').hidden).toBe(false);

    fail = { path: '/test', code: 'TEST_FAILED', rejection: { stage: 'quantity', reason: 'UNSUPPORTED_QUANTITY', value: 'RAW_SENTINEL_PRIVATE' } };
    el('keeper-test-model').click(); await settle();
    expect(data.enabled).toBe(false); expect(data.validated).toBe(false);
    expect(el('keeper-enabled').checked).toBe(false);
    expect(el('keeper-enable-status').hidden).toBe(true); expect(el('keeper-enable-error').hidden).toBe(true);
    expect(el('keeper-model-error').textContent).toContain('synthetic response failed validation');
    expect(el('keeper-model-error').textContent).not.toMatch(/AI is off|remains off/i);
    expect(el('keeper-model-error').textContent).toContain('Reference: quantity/UNSUPPORTED_QUANTITY');
    expect(el('keeper-model-error').querySelector('[data-keeper-outcome]').textContent).toBe('Response validation failed.');
    expect(el('keeper-model-error').textContent).not.toContain('RAW_SENTINEL'); expect(document.body.textContent).not.toContain('RAW_SENTINEL');
    expect(el('keeper-model-status').hidden).toBe(true); expect(ports.showToast).not.toHaveBeenCalled();
  });

  it('keeps switch on and server state intact when a pre-dispatch test failure occurs while enabled', async () => {
    Object.assign(data, { configured: true, model: 'models/gemini-a', validated: true });
    await loadKeeperSettings(ctx);
    el('keeper-refresh-models').click(); await settle();
    el('keeper-enabled').click(); await settle();
    expect(data.enabled).toBe(true); expect(el('keeper-enabled').checked).toBe(true);

    fail = { path: '/test', code: 'COOLDOWN_ACTIVE', beforeDispatch: true };
    el('keeper-test-model').click(); await settle();
    expect(data.enabled).toBe(true); expect(data.validated).toBe(true);
    expect(el('keeper-enabled').checked).toBe(true);
    expect(el('keeper-enable-status').hidden).toBe(true); expect(el('keeper-enable-error').hidden).toBe(true);
    expect(el('keeper-model-error').textContent).toContain('Test could not complete.');
    expect(el('keeper-model-error').textContent).not.toMatch(/AI is off|remains off/i);
  });

  it('displays global fallback notice and locks controls without claiming AI is off when canonical reload fails', async () => {
    Object.assign(data, { configured: true, model: 'models/gemini-a', validated: true });
    await loadKeeperSettings(ctx);
    el('keeper-refresh-models').click(); await settle();
    el('keeper-enabled').click(); await settle();

    fail = { path: '/test', code: 'TEST_FAILED', rejection: { stage: 'quantity', reason: 'UNSUPPORTED_QUANTITY' } };
    bindKeeperSettings(ctx, { ...ports, api: { ...ports.api, settings: vi.fn(async () => { throw new Error('NETWORK_DROP'); }) } }, { signal: controller.signal });

    el('keeper-test-model').click(); await settle();
    expect(el('keeper-settings-controls').hidden).toBe(true); expect(el('keeper-settings-retry').disabled).toBe(false);
    expect(el('keeper-settings-error').textContent).toContain('AI status is unavailable. Reload AI settings before continuing.');
    expect(el('keeper-settings-error').textContent).not.toMatch(/AI is off|remains off/i);
  });

  it('preserves preexisting enable feedback and live context when an invalid action is blocked by guard ordering', async () => {
    Object.assign(data, { configured: true, model: 'models/gemini-a', validated: true });
    await loadKeeperSettings(ctx);
    el('keeper-refresh-models').click(); await settle();
    el('keeper-enabled').click(); await settle();
    expect(el('keeper-enable-status').textContent).toContain('Keeper AI enabled'); expect(el('keeper-enable-status').hidden).toBe(false);

    el('keeper-model').value = 'models/gemini-b';
    el('keeper-test-model').click(); await settle();

    expect(el('keeper-enable-status').textContent).toContain('Keeper AI enabled'); expect(el('keeper-enable-status').hidden).toBe(false);
    expect(el('keeper-model-error').textContent).toContain('Load compatible candidates and save the selected model before testing.');
    expect(data.enabled).toBe(true);
  });

  it('moves an action failure to the global reload notice only when canonical state cannot be recovered', async () => {
    await loadKeeperSettings(ctx);
    bindKeeperSettings(ctx, { ...ports, api: { ...ports.api, settings: vi.fn(async () => { throw new Error('RAW_SENTINEL_PRIVATE'); }) } }, { signal: controller.signal });
    fail = { path: '/settings', code: 'INVALID_SETTINGS' };
    submit('keeper-limit-form'); await settle();
    expect(el('keeper-settings-controls').hidden).toBe(true);
    expect(el('keeper-settings-error').textContent).toContain('daily provider request limit could not be saved');
    expect(el('keeper-settings-error').textContent).toContain('Reload AI settings');
    expect(el('keeper-settings-error').textContent).not.toContain('RAW_SENTINEL');
    expect(el('keeper-settings-status').hidden).toBe(true);
    expect(el('keeper-limit-error').hidden).toBe(true);
    expect(el('keeper-settings-retry').disabled).toBe(false);
  });

  it('clears action-local feedback after an authorization or context change', async () => {
    await loadKeeperSettings(ctx);
    submit('keeper-limit-form'); await settle();
    expect(el('keeper-limit-status').hidden).toBe(false);
    key = 2; invalidateKeeperSettings(ctx);
    for (const area of ['key', 'model', 'limit', 'enable']) {
      expect(el(`keeper-${area}-status`).hidden).toBe(true);
      expect(el(`keeper-${area}-error`).hidden).toBe(true);
    }
    expect(el('keeper-settings-status').textContent).toContain('context changed');
  });

  it('does not steal focus back from another control while an enable request is pending', async () => {
    Object.assign(data, { configured: true, model: 'models/gemini-a', validated: true });
    await loadKeeperSettings(ctx);
    const outside = document.createElement('button'); outside.textContent = 'Other page action'; document.body.append(outside);
    const gate = deferred(); pending = { path: '/settings', ...gate };
    el('keeper-enabled').focus(); el('keeper-enabled').click(); await settle();
    outside.focus(); gate.resolve(); await settle();
    expect(document.activeElement).toBe(outside);
  });
});
