import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createKeeperApi } from '../../public/app/features/keeper-ai/api.js';
import { bindKeeperSettings, invalidateKeeperSettings, loadKeeperSettings } from '../../public/app/features/keeper-ai/setup.js';
import { showConfirmDialog } from '../../public/components.js';
import { deferred } from './helpers/reports-test-context.js';
import { SETTINGS_SUBPAGES } from '../../public/app/features/settings/constants.js';
import { canUseKeeperProvider, keeperIdentityKey } from '../../public/app/features/keeper-ai/identity.js';
import { setupSettingsCollapsibles } from '../../public/app/features/settings/state.js';

const el = id => document.getElementById(id);
const submit = id => el(id).dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
const settle = async () => { for (let i = 0; i < 40; i++) await Promise.resolve(); };
let ctx, controller, ports, data, requests, fail, owner, demo, key, pending, auth, catalog, testValidates, catalogCalls;
beforeEach(() => {
  document.body.innerHTML = readFileSync('public/html/10-tab-settings-system-engine-oracle.html', 'utf8');
  controller = new AbortController();
  data = { configured: false, enabled: false, model: null, model_name: null, validated: false, daily_limit: 20, usage: { day: '2026-10-15', calls: 0, prompt_tokens: 0, output_tokens: 0, thinking_tokens: 0 } };
  requests = []; fail = null; pending = null; owner = true; demo = false; key = 1;
  catalog = [{ id: 'models/gemini-a', name: 'Gemini A', input_token_limit: 32000, output_token_limit: 8000 }, { id: 'models/gemini-b', name: 'Gemini B', input_token_limit: 32000, output_token_limit: 8000 }];
  testValidates = true;
  catalogCalls = 1;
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
    if (path.endsWith('/models')) { data.usage.calls += catalogCalls; result = { models: catalog }; }
    if (path.endsWith('/test')) { data.validated = testValidates; data.usage.calls += 2; result = { validated: testValidates }; }
    return { ok: true, json: async () => structuredClone(result || data) };
  }) });
  ports = { api, isAuthenticated: () => canUseKeeperProvider(auth), isOwner: () => owner && auth?.role === 'owner', isDemo: () => demo,
    getContextKey: () => `${key}|${keeperIdentityKey(auth)}`, configurationChanged: vi.fn(), showConfirmDialog: vi.fn(async () => true), showToast: vi.fn() };
  ctx = { state: {}, deps: { document }, actions: {} };
  bindKeeperSettings(ctx, ports, { signal: controller.signal });
});
afterEach(() => { controller.abort(); document.body.replaceChildren(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe('Keeper AI Owner Settings', () => {
  it('uses the shared collapsed Settings card and loads no provider catalog on ordinary open or expansion', async () => {
    setupSettingsCollapsibles();
    const section = el('keeper-ai-settings-section'), toggle = section.querySelector('.settings-section-toggle');
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(section.querySelector('.settings-section-content').hidden).toBe(true);
    await loadKeeperSettings(ctx);
    expect(toggle.querySelector('.settings-section-title [aria-hidden="true"]').classList.contains('ph-robot')).toBe(true);
    expect(el('keeper-settings-status').hidden).toBe(true);
    toggle.click(); await settle();
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    expect(section.querySelector('.settings-section-content').hidden).toBe(false);
    expect(requests.map(request => request.url)).toEqual(['/api/keeper-ai/settings']);
  });

  it('locks unknown and already-saved key entry, including synthetic replacement attempts, until explicit removal', async () => {
    expect(el('keeper-api-key').disabled).toBe(true);
    el('keeper-api-key').value = 'synthetic-unknown-config'; el('keeper-key-consent').checked = true;
    submit('keeper-key-form'); await settle();
    expect(requests).toEqual([]);
    data.configured = true;
    await loadKeeperSettings(ctx);
    expect(el('keeper-key-entry').hidden).toBe(true);
    expect(el('keeper-saved-key-actions').hidden).toBe(false);
    expect(el('keeper-remove-key').closest('form')).toBeNull();
    expect(el('keeper-data-use').closest('.keeper-setup-step')).toBeNull();
    expect(el('keeper-data-use').closest('[hidden]')).toBeNull();
    for (const id of ['keeper-api-key', 'keeper-key-consent', 'keeper-save-key']) expect(el(id).disabled).toBe(true);
    expect(el('keeper-api-key').value).toBe('');
    el('keeper-api-key').value = 'synthetic-replacement'; el('keeper-key-consent').checked = true;
    submit('keeper-key-form'); await settle();
    expect(requests.filter(request => request.url.endsWith('/key'))).toEqual([]);
    expect(ports.showConfirmDialog).not.toHaveBeenCalled();
    expect(el('keeper-api-key').value).toBe('');
    el('keeper-remove-key').click(); await settle();
    expect(el('keeper-key-entry').hidden).toBe(false);
    expect(el('keeper-saved-key-actions').hidden).toBe(true);
    expect(el('keeper-api-key').disabled).toBe(false);
    expect(el('keeper-key-consent').checked).toBe(false);
    expect(el('keeper-model').disabled).toBe(true);
    expect(el('keeper-enabled').disabled).toBe(true);
    expect(data).toMatchObject({ configured: false, model: null, validated: false, enabled: false });
    expect(requests.some(request => request.url.endsWith('/models'))).toBe(false);
  });

  it('keeps a successfully saved key locked after catalog failure and recovers only through manual refresh', async () => {
    await loadKeeperSettings(ctx);
    fail = { path: '/models', code: 'PROVIDER_ERROR' };
    el('keeper-api-key').value = 'synthetic-key'; el('keeper-key-consent').checked = true;
    submit('keeper-key-form'); await settle();
    expect(data.configured).toBe(true);
    expect(data.enabled).toBe(false);
    expect(el('keeper-api-key').disabled).toBe(true);
    expect(el('keeper-model').disabled).toBe(true);
    expect(el('keeper-model').options[0].textContent).toContain('could not be loaded');
    expect(el('keeper-model-error').textContent).toContain('key remains saved');
    expect(el('keeper-model-status').hidden).toBe(true);
    expect(el('keeper-settings-status').hidden).toBe(true);
    expect(el('keeper-settings-error').hidden).toBe(true);
    expect(requests.filter(request => request.url.endsWith('/models'))).toHaveLength(1);
    expect(requests.filter(request => request.url.endsWith('/key'))).toHaveLength(1);
    expect(requests.some(request => request.url.endsWith('/test') || request.method === 'DELETE')).toBe(false);
    fail = null;
    el('keeper-refresh-models').click(); await settle();
    expect(el('keeper-model').disabled).toBe(false);
    expect(requests.filter(request => request.url.endsWith('/models'))).toHaveLength(2);
    expect(requests.filter(request => request.url.endsWith('/key'))).toHaveLength(1);
  });

  it('shows honest loading and empty catalog states and refuses testing or enabling without a saved compatible model', async () => {
    data.configured = true;
    await loadKeeperSettings(ctx);
    expect(el('keeper-model').disabled).toBe(true);
    const gate = deferred(); pending = { path: '/models', ...gate };
    el('keeper-refresh-models').click(); await settle();
    expect(el('keeper-model').options[0].textContent).toContain('Loading compatible models');
    expect(el('keeper-model').disabled).toBe(true);
    catalog = []; gate.resolve(); await settle(); pending = null;
    expect(el('keeper-model').options[0].textContent).toBe('No compatible models returned');
    expect(el('keeper-model').disabled).toBe(true);
    el('keeper-test-model').dispatchEvent(new Event('click'));
    el('keeper-enabled').checked = true; el('keeper-enabled').dispatchEvent(new Event('change')); await settle();
    expect(requests.some(request => request.url.endsWith('/test') || (request.method === 'PUT' && request.body?.enabled))).toBe(false);
    expect(el('keeper-enabled').checked).toBe(false);
    expect(ports.showToast).not.toHaveBeenCalled();
  });

  it('reports malformed successful catalog data as a local client-contract failure without exposing rejected fields', async () => {
    data.configured = true;
    await loadKeeperSettings(ctx);
    catalog = [{ id: { private: 'RAW_SENTINEL' }, name: 'RAW_SENTINEL' }];
    el('keeper-refresh-models').click(); await settle();
    expect(el('keeper-model-error').textContent).toContain('Reference: client_contract/CLIENT_CONTRACT');
    expect(el('keeper-model-error').textContent).not.toContain('RAW_SENTINEL');
    expect(el('keeper-model').textContent).not.toContain('RAW_SENTINEL');
    expect(el('keeper-model').disabled).toBe(true);
    expect(data.configured).toBe(true);
    expect(data.enabled).toBe(false);
  });

  it('displays an existing selected model read-only before catalog refresh without fetching paid candidates', async () => {
    Object.assign(data, { configured: true, model: 'models/gemini-a', model_name: 'Gemini A' });
    await loadKeeperSettings(ctx);
    expect(el('keeper-model').value).toBe('models/gemini-a');
    expect(el('keeper-model').textContent).toContain('saved model (read-only)');
    expect(el('keeper-model').disabled).toBe(true);
    expect(el('keeper-test-model').disabled).toBe(true);
    expect(requests.some(request => request.url.endsWith('/models'))).toBe(false);
  });

  it('displays the server request total for a paginated catalog rather than equating one app refresh with one provider call', async () => {
    catalogCalls = 3;
    await loadKeeperSettings(ctx);
    el('keeper-api-key').value = 'synthetic-key'; el('keeper-key-consent').checked = true;
    submit('keeper-key-form'); await settle();
    expect(requests.filter(request => request.url.endsWith('/models'))).toHaveLength(1);
    expect(el('keeper-settings-usage').textContent).toContain('3 / 20 provider requests');
    el('keeper-model').value = 'models/gemini-a'; el('keeper-model').dispatchEvent(new Event('change'));
    el('keeper-save-model').click(); await settle();
    el('keeper-test-model').click(); await settle();
    expect(el('keeper-settings-usage').textContent).toContain('5 / 20 provider requests');
    expect(ports.showToast).toHaveBeenCalledTimes(1);
    expect(data.enabled).toBe(false);
  });

  it.each(['revoked', 'identity-change', 'model-change'])('does not announce a test success after %s and never enables on test completion', async outcome => {
    Object.assign(data, { configured: true, model: 'models/gemini-a' });
    await loadKeeperSettings(ctx);
    el('keeper-refresh-models').click(); await settle();
    if (outcome === 'revoked') testValidates = false;
    const gate = deferred(); pending = { path: '/test', ...gate };
    el('keeper-test-model').click(); await settle();
    if (outcome === 'identity-change') { key = 2; await loadKeeperSettings(ctx); }
    if (outcome === 'model-change') data.model = 'models/gemini-b';
    gate.resolve(); await settle();
    expect(ports.showToast).not.toHaveBeenCalled();
    expect(data.enabled).toBe(false);
    expect(requests.some(request => request.method === 'PUT' && request.body?.enabled === true)).toBe(false);
  });

  it.each([undefined, { enabled: false, authenticated: false, role: 'owner', userId: null }, { enabled: true, authenticated: false, role: 'owner', userId: 'synthetic-owner' }])('makes no setup or provider requests for an unverified display Owner %j', async identity => {
    auth = identity;
    await loadKeeperSettings(ctx);
    submit('keeper-key-form'); submit('keeper-limit-form');
    for (const id of ['keeper-refresh-models', 'keeper-test-model', 'keeper-save-model', 'keeper-remove-key']) el(id).dispatchEvent(new Event('click'));
    el('keeper-enabled').dispatchEvent(new Event('change')); await settle();
    expect(requests).toEqual([]);
    expect(el('keeper-settings-controls').hidden).toBe(true);
    expect(el('keeper-settings-status').textContent).toContain('requires a signed-in Owner');
  });

  it('does not fetch Owner settings for an authenticated Keeper', async () => {
    auth = { enabled: true, authenticated: true, role: 'keeper', userId: 'synthetic-keeper' };
    await loadKeeperSettings(ctx);
    expect(requests).toEqual([]);
    expect(el('keeper-settings-status').textContent).toContain('Only the Owner');
    expect(el('keeper-api-key').disabled).toBe(true);
  });

  it('clears sensitive fields and aborts a pending settings read on logout, ignoring its late response', async () => {
    await loadKeeperSettings(ctx);
    el('keeper-api-key').value = 'synthetic-private-key-draft';
    const gate = deferred(); pending = { path: '/settings', ...gate };
    const loading = loadKeeperSettings(ctx); await settle();
    const signal = requests.at(-1).signal, count = requests.length;
    auth = { enabled: true, authenticated: false, role: 'owner', userId: null };
    await loadKeeperSettings(ctx);
    expect(signal.aborted).toBe(true);
    expect(el('keeper-api-key').value).toBe('');
    expect(el('keeper-model').options).toHaveLength(0);
    gate.resolve(); await loading;
    expect(requests).toHaveLength(count);
    expect(el('keeper-settings-controls').hidden).toBe(true);
    expect(ctx.state.keeperSettings.data).toBeNull();
  });

  it('preserves Data Protection as the default Data & Support card, with Keeper setup added after existing cards', () => {
    const sections = SETTINGS_SUBPAGES.find(page => page.id === 'data-support').sections;
    expect(sections[0]).toBe('data-protection-section');
    expect(sections).toEqual(['data-protection-section', 'support-diagnostics-section', 'historical-archive-section', 'account-management-section', 'keeper-ai-settings-section']);
  });
  it('requires setup consent, saves a byte-exact write-only key without enabling, then explicitly refreshes, selects, tests and enables', async () => {
    expect(requests).toHaveLength(0);
    await loadKeeperSettings(ctx);
    expect(el('keeper-settings-status').hidden).toBe(true);
    expect(requests.some(request => request.url.endsWith('/models'))).toBe(false);
    expect(el('keeper-enabled').disabled).toBe(true);
    el('keeper-api-key').value = '  synthetic-only-key  ';
    submit('keeper-key-form'); await settle();
    expect(requests).toHaveLength(1);
    expect(el('keeper-key-consent').getAttribute('aria-invalid')).toBe('true');
    expect(document.querySelector('details').open).toBe(true);
    expect(ports.showConfirmDialog).not.toHaveBeenCalled();
    el('keeper-key-consent').click();
    const confirmation = deferred();
    ports.showConfirmDialog.mockReturnValueOnce(confirmation.promise);
    submit('keeper-key-form'); await settle();
    expect(requests.some(request => request.url.endsWith('/key'))).toBe(false);
    expect(ports.showConfirmDialog).toHaveBeenCalledWith(expect.objectContaining({ title: 'Confirm Google data use before saving a key', scrollable: true, confirmLabel: 'Save key' }));
    expect(JSON.stringify(ports.showConfirmDialog.mock.calls)).not.toContain('synthetic-only-key');
    confirmation.resolve(true); await settle();
    expect(requests.find(r => r.url.endsWith('/key')).body).toEqual({ key: '  synthetic-only-key  ', consent: true });
    expect(el('keeper-api-key').value).toBe('');
    expect(el('keeper-enabled').checked).toBe(false);
    expect(requests.filter(r => r.url.endsWith('/models'))).toHaveLength(1);
    expect(requests.some(r => r.url.endsWith('/test'))).toBe(false);
    expect(document.body.textContent).not.toContain('synthetic-only-key');
    expect(el('keeper-model').options).toHaveLength(3);
    expect(el('keeper-model').disabled).toBe(false);
    expect(el('keeper-api-key').disabled).toBe(true);
    expect(el('keeper-key-consent').disabled).toBe(true);
    expect(el('keeper-save-key').disabled).toBe(true);
    expect(el('keeper-model').textContent).toContain('32000 input / 8000 output tokens');
    el('keeper-model').value = 'models/gemini-a'; el('keeper-model').dispatchEvent(new Event('change'));
    expect(el('keeper-test-model').disabled).toBe(true);
    el('keeper-save-model').click(); await settle();
    expect(data.model).toBe('models/gemini-a');
    expect(el('keeper-enabled').disabled).toBe(true);
    el('keeper-test-model').click(); await settle();
    expect(data.validated).toBe(true);
    expect(ports.showToast).toHaveBeenCalledWith('Key and model test passed.', 'success');
    expect(el('keeper-enabled').checked).toBe(false);
    expect(el('keeper-enabled').disabled).toBe(false);
    el('keeper-enabled').click(); await settle();
    expect(data.enabled).toBe(true);
    expect(requests.filter(r => r.url.endsWith('/settings') && r.method === 'PUT').map(r => r.body)).toEqual([{ model: 'models/gemini-a' }, { enabled: true }]);
    expect(el('keeper-settings-usage').textContent).toContain('3 / 20 provider requests');
    expect(ports.configurationChanged).toHaveBeenCalledTimes(3);
    expect(requests.every(r => !r.url.includes('terrarium='))).toBe(true);
  });

  it('cancels key storage without mutation and preserves the field only for the same authorized Owner', async () => {
    await loadKeeperSettings(ctx);
    el('keeper-api-key').value = 'synthetic-cancelled-key';
    el('keeper-key-consent').checked = true;
    ports.showConfirmDialog.mockResolvedValueOnce(false);
    submit('keeper-key-form'); await settle();
    expect(requests.some(request => request.url.endsWith('/key'))).toBe(false);
    expect(el('keeper-api-key').value).toBe('synthetic-cancelled-key');
    expect(el('keeper-key-consent').checked).toBe(true);
    expect(el('keeper-key-status').textContent).toContain('Key not saved');
  });

  it('places the missing-consent error inside the wrapped label while preserving its validation link and blocking storage', async () => {
    await loadKeeperSettings(ctx);
    el('keeper-api-key').value = 'synthetic-unconfirmed-key';
    submit('keeper-key-form'); await settle();
    const consent = el('keeper-key-consent'), label = consent.closest('label'), error = label.querySelector('.field-error');
    expect(error.parentElement).toBe(label.querySelector('.keeper-check-label'));
    expect(consent.getAttribute('aria-describedby').split(/\s+/)).toContain(error.id);
    expect(consent.getAttribute('aria-invalid')).toBe('true');
    expect(ports.showConfirmDialog).not.toHaveBeenCalled();
    expect(requests.filter(request => request.url.endsWith('/key'))).toHaveLength(0);
  });

  it('uses the shared focus-trapped structured modal, links official terms, excludes the key and restores focus on Cancel', async () => {
    await loadKeeperSettings(ctx);
    ports.showConfirmDialog.mockImplementation(showConfirmDialog);
    el('keeper-api-key').value = 'synthetic-modal-private-key';
    el('keeper-key-consent').checked = true;
    el('keeper-save-key').focus();
    submit('keeper-key-form'); await settle();
    await new Promise(resolve => setTimeout(resolve, 0));
    const modal = el('system-dialog-modal'), review = el('system-dialog-message');
    expect(modal.hidden).toBe(false);
    expect(modal.querySelector('[role="dialog"]').getAttribute('aria-modal')).toBe('true');
    expect(modal.innerHTML).not.toContain('synthetic-modal-private-key');
    expect(modal.textContent).toContain('Paid services and retention');
    expect(modal.textContent).toContain('human reviewers');
    expect(modal.textContent).toContain('does not enable Keeper AI');
    expect([...modal.querySelectorAll('a')].map(link => link.href)).toContain('https://ai.google.dev/gemini-api/terms');
    expect(review.getAttribute('role')).toBe('region');
    expect(document.activeElement).toBe(review);
    el('system-dialog-confirm').focus();
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true }));
    expect(document.activeElement).toBe(review);
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true, cancelable: true }));
    expect(document.activeElement).toBe(el('system-dialog-confirm'));
    el('system-dialog-cancel').click(); await settle();
    expect(modal.hidden).toBe(true);
    expect(document.activeElement).toBe(el('keeper-save-key'));
    expect(el('keeper-api-key').value).toBe('synthetic-modal-private-key');
    expect(requests.some(request => request.url.endsWith('/key'))).toBe(false);
  });

  it.each(['role-loss', 'new-owner', 'scope', 'pagehide'])('a pending key-storage modal cannot authorize a mutation after %s', async transition => {
    await loadKeeperSettings(ctx);
    const confirmation = deferred();
    ports.showConfirmDialog.mockReturnValueOnce(confirmation.promise);
    el('keeper-api-key').value = 'synthetic-old-owner-key';
    el('keeper-key-consent').checked = true;
    submit('keeper-key-form'); await settle();
    expect(requests.some(request => request.url.endsWith('/key'))).toBe(false);
    if (transition === 'role-loss') auth = { ...auth, role: 'keeper' };
    if (transition === 'new-owner') { auth = { ...auth, userId: 'another-owner' }; await loadKeeperSettings(ctx); }
    if (transition === 'scope') { key = 2; invalidateKeeperSettings(ctx); }
    if (transition === 'pagehide') controller.abort();
    if (transition === 'new-owner') el('keeper-api-key').value = 'synthetic-new-owner-draft';
    confirmation.resolve(true); await settle();
    expect(requests.some(request => request.url.endsWith('/key'))).toBe(false);
    expect(el('keeper-api-key').value).toBe(transition === 'new-owner' ? 'synthetic-new-owner-draft' : '');
    expect(el('keeper-key-consent').checked).toBe(false);
  });

  it('does not open duplicate key confirmations or run other setup requests while consent is pending', async () => {
    await loadKeeperSettings(ctx);
    const confirmation = deferred();
    ports.showConfirmDialog.mockReturnValueOnce(confirmation.promise);
    el('keeper-api-key').value = 'synthetic-key'; el('keeper-key-consent').checked = true;
    submit('keeper-key-form'); submit('keeper-key-form');
    el('keeper-refresh-models').dispatchEvent(new Event('click')); await settle();
    expect(ports.showConfirmDialog).toHaveBeenCalledTimes(1);
    expect(requests).toHaveLength(1);
    confirmation.resolve(false); await settle();
  });

  it('a model change disables AI and requires a fresh selected-model test, with no fallback', async () => {
    Object.assign(data, { configured: true, model: 'models/gemini-a', validated: true, enabled: true });
    await loadKeeperSettings(ctx);
    el('keeper-refresh-models').click(); await settle();
    el('keeper-model').value = 'models/gemini-b'; el('keeper-model').dispatchEvent(new Event('change'));
    expect(el('keeper-model-status').textContent).toContain('Selection not saved');
    el('keeper-save-model').click(); await settle();
    expect(data).toMatchObject({ model: 'models/gemini-b', enabled: false, validated: false });
    expect(el('keeper-enabled').disabled).toBe(true);
    expect(requests.filter(r => r.url.endsWith('/test'))).toHaveLength(0);
  });

  it('restores the switch focus after its verified enable request when no other control has taken focus', async () => {
    Object.assign(data, { configured: true, model: 'models/gemini-a', validated: true });
    await loadKeeperSettings(ctx);
    el('keeper-enabled').focus();
    el('keeper-enabled').click(); await settle();
    expect(el('keeper-enabled').checked).toBe(true);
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

  it('does not reveal, announce or toast a delayed test result after scope changes', async () => {
    Object.assign(data, { configured: true, model: 'models/gemini-a' });
    await loadKeeperSettings(ctx);
    el('keeper-refresh-models').click(); await settle();
    const gate = deferred(); pending = { path: '/test', ...gate };
    const scroll = vi.spyOn(window, 'scrollBy').mockImplementation(() => {});
    el('keeper-test-model').focus(); el('keeper-test-model').click(); await settle();
    key = 2; invalidateKeeperSettings(ctx);
    gate.resolve(); await settle();
    expect(el('keeper-model-status').hidden).toBe(true);
    expect(el('keeper-model-error').hidden).toBe(true);
    expect(el('keeper-settings-status').textContent).toContain('context changed');
    expect(scroll).not.toHaveBeenCalled();
    expect(ports.showToast).not.toHaveBeenCalled();
  });

  it('validates the positive daily provider-request limit and saves it independently', async () => {
    await loadKeeperSettings(ctx);
    for (const value of ['0', '-1', '2.5', '']) {
      el('keeper-daily-limit').value = value;
      submit('keeper-limit-form'); await settle();
      expect(el('keeper-daily-limit').getAttribute('aria-invalid')).toBe('true');
      expect(document.activeElement).toBe(el('keeper-daily-limit'));
    }
    expect(requests).toHaveLength(1);
    el('keeper-daily-limit').value = '35';
    el('keeper-daily-limit').dispatchEvent(new Event('input', { bubbles: true }));
    submit('keeper-limit-form'); await settle();
    expect(data.daily_limit).toBe(35);
    expect(requests.find(r => r.method === 'PUT').body).toEqual({ daily_limit: 35 });
    expect(data.enabled).toBe(false);
  });

  it.each(['TEST_FAILED', 'MODEL_INCOMPATIBLE', 'PROVIDER_ERROR', 'DAILY_LIMIT'])('shows safe explicit setup errors and does not enable on %s', async code => {
    Object.assign(data, { configured: true, model: 'models/gemini-a' });
    await loadKeeperSettings(ctx);
    el('keeper-refresh-models').click(); await settle();
    fail = { path: '/test', code };
    el('keeper-test-model').click(); await settle();
    expect(el('keeper-model-error').hidden).toBe(false);
    expect(el('keeper-model-error').textContent).not.toContain('MUST NOT SHOW');
    expect(el('keeper-model-status').hidden).toBe(true);
    expect(el('keeper-settings-error').hidden).toBe(true);
    expect(el('keeper-settings-status').hidden).toBe(true);
    expect(el('keeper-enabled').disabled).toBe(true);
    expect(data.enabled).toBe(false);
    expect(requests.filter(r => r.url.endsWith('/test'))).toHaveLength(1);
  });

  it('never reads provider settings in demo or for non-Owners', async () => {
    demo = true;
    await loadKeeperSettings(ctx);
    expect(requests).toHaveLength(0);
    expect(el('keeper-settings-controls').hidden).toBe(true);
    expect(el('keeper-settings-status').textContent).toContain('local synthetic');
    demo = false; owner = false;
    await loadKeeperSettings(ctx);
    expect(requests).toHaveLength(0);
    expect(el('keeper-settings-status').textContent).toContain('Only the Owner');
  });

  it('rejects empty key input and clears entered keys after failed save too', async () => {
    await loadKeeperSettings(ctx);
    submit('keeper-key-form');
    expect(document.activeElement).toBe(el('keeper-api-key'));
    el('keeper-api-key').value = 'synthetic-never-a-live-key';
    el('keeper-key-consent').checked = true;
    fail = { path: '/key', code: 'KEY_INVALID' };
    submit('keeper-key-form'); await settle();
    expect(el('keeper-api-key').value).toBe('');
    expect(el('keeper-key-error').textContent).toContain('key');
  });

  it('removal names what remains and does not remove on cancel', async () => {
    data.configured = true;
    await loadKeeperSettings(ctx);
    ports.showConfirmDialog.mockResolvedValueOnce(false);
    el('keeper-remove-key').click(); await settle();
    expect(requests.some(r => r.method === 'DELETE')).toBe(false);
    el('keeper-remove-key').click(); await settle();
    expect(ports.showConfirmDialog).toHaveBeenLastCalledWith(expect.objectContaining({ message: expect.stringContaining('Saved reports and care records remain unchanged') }));
    expect(requests.filter(r => r.method === 'DELETE')).toHaveLength(1);
    expect(data.configured).toBe(false);
  });

  it('does not repaint stale account or restore-epoch results', async () => {
    const gate = deferred(); pending = { path: '/settings', ...gate };
    const loading = loadKeeperSettings(ctx);
    await settle(); key = 2; owner = false;
    await loadKeeperSettings(ctx);
    gate.resolve(); await loading;
    expect(el('keeper-settings-controls').hidden).toBe(true);
    expect(el('keeper-settings-status').textContent).toContain('Only the Owner');
  });

  it('a stale key save cannot clear the new Owner’s candidates or invalidate their review context', async () => {
    await loadKeeperSettings(ctx);
    const gate = deferred();
    bindKeeperSettings(ctx, { ...ports, api: { ...ports.api, saveKey: vi.fn(() => gate.promise) } }, { signal: controller.signal });
    el('keeper-api-key').value = 'synthetic-old-owner-key';
    el('keeper-key-consent').checked = true;
    submit('keeper-key-form'); await settle();
    expect(el('keeper-api-key').value).toBe('');
    key = 2;
    Object.assign(data, { configured: true, model: 'models/gemini-a', validated: true, enabled: true });
    await loadKeeperSettings(ctx);
    el('keeper-refresh-models').click(); await settle();
    expect(el('keeper-model').options).toHaveLength(3);
    gate.resolve({ configured: true }); await settle();
    expect(el('keeper-model').options).toHaveLength(3);
    expect(el('keeper-enabled').checked).toBe(true);
    expect(ports.configurationChanged).not.toHaveBeenCalled();
    expect(el('keeper-model-status').textContent).toContain('Model candidates loaded');
  });

  it('does not turn an old Owner’s delayed removal confirmation into a new Owner’s delete', async () => {
    data.configured = true;
    await loadKeeperSettings(ctx);
    const confirmation = deferred();
    ports.showConfirmDialog.mockReturnValueOnce(confirmation.promise);
    el('keeper-remove-key').click(); await settle();
    key = 2;
    await loadKeeperSettings(ctx);
    confirmation.resolve(true); await settle();
    expect(requests.some(request => request.method === 'DELETE')).toBe(false);
    expect(ports.configurationChanged).not.toHaveBeenCalled();
  });

  it.each([['model', 'keeper-save-model'], ['enabled', 'keeper-enabled']])('a late %s write cannot invalidate a new account’s context', async (kind, control) => {
    Object.assign(data, { configured: true, model: 'models/gemini-a', validated: true, enabled: false });
    await loadKeeperSettings(ctx);
    el('keeper-refresh-models').click(); await settle();
    const gate = deferred();
    bindKeeperSettings(ctx, { ...ports, api: { ...ports.api, updateSettings: vi.fn(() => gate.promise) } }, { signal: controller.signal });
    if (kind === 'model') { el('keeper-model').value = 'models/gemini-b'; el('keeper-model').dispatchEvent(new Event('change')); }
    el(control).click(); await settle();
    key = 2;
    await loadKeeperSettings(ctx);
    gate.resolve({}); await settle();
    expect(ports.configurationChanged).not.toHaveBeenCalled();
    expect(el('keeper-model').value).toBe('models/gemini-a');
    expect(el('keeper-settings-status').hidden).toBe(true);
  });

  it('blocks synthetic events after a role/demo transition, not only native disabled controls', async () => {
    Object.assign(data, { configured: true, model: 'models/gemini-a', validated: true, enabled: true });
    await loadKeeperSettings(ctx);
    requests.length = 0;
    owner = false;
    for (const id of ['keeper-key-form', 'keeper-limit-form']) submit(id);
    for (const id of ['keeper-remove-key', 'keeper-save-model', 'keeper-refresh-models', 'keeper-test-model']) el(id).dispatchEvent(new Event('click'));
    el('keeper-model').dispatchEvent(new Event('change'));
    el('keeper-enabled').dispatchEvent(new Event('change'));
    await settle();
    expect(requests).toHaveLength(0);
    owner = true; demo = true;
    submit('keeper-key-form'); submit('keeper-limit-form');
    el('keeper-refresh-models').dispatchEvent(new Event('click')); await settle();
    expect(requests).toHaveLength(0);
  });
});
