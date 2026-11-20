import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createKeeperApi } from '../../public/app/features/keeper-ai/api.js';
import { bindKeeperSettings, loadKeeperSettings } from '../../public/app/features/keeper-ai/setup.js';
import { manifestHtml, validateTurn, turnHtml } from '../../public/app/features/keeper-ai/presentation.js';

const flush = async () => { for (let i = 0; i < 80; i++) await Promise.resolve(); };
let abort;
afterEach(() => { abort?.abort(); document.body.replaceChildren(); vi.restoreAllMocks(); });
describe('explicit provider selection, credentials and qualification', () => {
  it('scopes every catalog/key/test action explicitly, leaves care draft enclosure-scoped', async () => {
    const fetch = vi.fn(async () => ({ ok: true, json: async () => ({}) }));
    const api = createKeeperApi({ fetch, apiPathForTerrarium: (path, scope) => `${path}?terrarium=${scope}` });
    await api.cachedModels({ provider: 'openai' }); await api.models({ provider: 'openai' }); await api.test({ provider: 'openai' });
    await api.testCare({ provider: 'openai' }); await api.removeKey({ provider: 'openai' });
    expect(fetch.mock.calls.map(([url]) => url)).toEqual(['/api/keeper-ai/models?provider=openai', '/api/keeper-ai/models', '/api/keeper-ai/test', '/api/keeper-ai/care/test', '/api/keeper-ai/key?provider=openai']);
    for (const [, init] of fetch.mock.calls.filter(([, init]) => init.method === 'POST')) expect(JSON.parse(init.body)).toEqual({ provider: 'openai' });
    await api.compareCare({ scopeId: 'custom-habitat', body: { profile_id: 'p' } });
    expect(fetch.mock.calls.at(-1)[0]).toBe('/api/keeper-ai/care/compare?terrarium=custom-habitat');
  });
  it('retains both saved keys, uses selected-provider cached catalogs, changes active only explicitly, and scopes care tests', async () => {
    document.body.innerHTML = readFileSync('public/html/10-tab-settings-system-engine-oracle.html', 'utf8');
    const record = (model, careState = 'not_tested') => ({ configured: true, model, model_name: model, validated: true, validation_state: 'validated', capabilities: { care: { ready: false, validation_state: careState } } });
    const data = { ...record('google-model'), provider: 'google', enabled: true, daily_limit: 20, usage: { calls: 4 }, providers: { google: record('google-model'), openai: record('openai-model', 'contract_changed') } };
    const calls = [];
    const api = createKeeperApi({ apiPathForTerrarium: path => path, fetch: vi.fn(async (url, init) => {
      calls.push({ url, ...init }); const path = new URL(url, 'http://local').pathname;
      if (path.endsWith('/settings') && init.method === 'PUT') {
        const body = JSON.parse(init.body); if (body.provider) { data.provider = body.provider; data.enabled = false; Object.assign(data, data.providers[data.provider]); }
      }
      const provider = new URL(url, 'http://local').searchParams.get('provider') || (init.body && JSON.parse(init.body).provider) || 'google';
      return { ok: true, json: async () => structuredClone(path.endsWith('/models') ? { cached: true, models: [{ id: `${provider}-model`, name: `${provider} model`, input_token_limit: 10000, output_token_limit: 8000 }] } : data) };
    }) });
    const ports = { api, isOwner: () => true, isAuthenticated: () => true, isDemo: () => false, getContextKey: () => 'same', configurationChanged: vi.fn(), showToast: vi.fn(), showConfirmDialog: vi.fn().mockResolvedValue(false) };
    const ctx = { state: { experimentalFeatures: { features: { keeper_ai: true } } }, deps: { document } };
    abort = new AbortController(); bindKeeperSettings(ctx, ports, { signal: abort.signal }); await loadKeeperSettings(ctx);
    const careStatus = document.getElementById('keeper-care-test-state');
    expect(careStatus.textContent).toBe('Care research: Not tested.');
    const select = document.getElementById('keeper-provider'); select.value = 'openai'; select.dispatchEvent(new Event('change')); await flush();
    expect(careStatus.textContent).toBe('Care research: Retest needed.');
    expect(data.provider).toBe('google'); expect(data.enabled).toBe(true);
    expect(calls.at(-1).url).toBe('/api/keeper-ai/models?provider=openai');
    expect(document.getElementById('keeper-model').value).toBe('openai-model');
    expect(document.getElementById('keeper-enabled').disabled).toBe(true);
    document.getElementById('keeper-activate-provider').click(); await flush();
    expect(calls.filter(c => c.method === 'PUT').map(c => JSON.parse(c.body))).toEqual([{ provider: 'openai' }]);
    expect(data.provider).toBe('openai'); expect(data.enabled).toBe(false); expect(data.providers.google.configured).toBe(true); expect(data.providers.openai.configured).toBe(true);
    ports.showConfirmDialog.mockResolvedValue(true); document.getElementById('keeper-test-care').click(); await flush();
    expect(JSON.parse(calls.find(c => c.url.endsWith('/care/test')).body)).toEqual({ provider: 'openai' });
    expect(ports.showConfirmDialog).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining('Sends synthetic species, not your saved care records.') }));
    expect(document.getElementById('keeper-data-use').textContent).toContain('store:false');
  });
  it('retains refreshed inactive-provider candidates when the active provider has no key', async () => {
    document.body.innerHTML = readFileSync('public/html/10-tab-settings-system-engine-oracle.html', 'utf8');
    const data = { provider: 'google', configured: false, enabled: false, model: null, model_name: null, validated: false,
      daily_limit: 20, usage: { calls: 7 }, providers: {
        google: { configured: false, model: null, model_name: null, validated: false },
        openai: { configured: true, model: 'openai-model', model_name: 'OpenAI model', validated: true, validation_state: 'validated' }
      } };
    const model = id => ({ id, name: id, input_token_limit: 128000, output_token_limit: 8000 });
    const calls = [];
    const api = createKeeperApi({ apiPathForTerrarium: path => path, fetch: vi.fn(async (url, init) => {
      calls.push({ url, ...init });
      const path = new URL(url, 'http://local').pathname;
      if (path.endsWith('/models') && init.method === 'POST') data.usage.calls += 1;
      const result = path.endsWith('/models')
        ? { cached: init.method === 'GET', models: init.method === 'GET' ? [model('openai-model')] : [model('openai-model'), model('openai-next')] }
        : data;
      return { ok: true, json: async () => structuredClone(result) };
    }) });
    const ports = { api, isOwner: () => true, isAuthenticated: () => true, isDemo: () => false, getContextKey: () => 'same',
      configurationChanged: vi.fn(), showToast: vi.fn(), showConfirmDialog: vi.fn() };
    const ctx = { state: { experimentalFeatures: { features: { keeper_ai: true } } }, deps: { document } };
    abort = new AbortController(); bindKeeperSettings(ctx, ports, { signal: abort.signal }); await loadKeeperSettings(ctx);
    const provider = document.getElementById('keeper-provider'); provider.value = 'openai'; provider.dispatchEvent(new Event('change')); await flush();
    document.getElementById('keeper-refresh-models').click(); await flush();
    const select = document.getElementById('keeper-model');
    expect([...select.options].map(option => option.value)).toEqual(['', 'openai-model', 'openai-next']);
    expect(select.disabled).toBe(false); expect(select.value).toBe('openai-model');
    expect(ctx.state.keeperSettings.catalogState).toBe('ready');
    expect(ctx.state.keeperSettings.data.usage.calls).toBe(8); expect(ctx.state.keeperSettings.data.daily_limit).toBe(20);
    expect(data.provider).toBe('google'); expect(data.configured).toBe(false); expect(data.enabled).toBe(false);
    expect(data.providers.openai.configured).toBe(true);
    expect(calls.filter(call => call.method === 'POST').map(call => JSON.parse(call.body))).toEqual([{ provider: 'openai' }]);
    expect(calls.some(call => call.method === 'PUT' || call.method === 'DELETE')).toBe(false);
    expect(ports.configurationChanged).not.toHaveBeenCalled();
  });
  it('accepts OpenAI report provenance only against its pinned provider while preserving local evidence findings', () => {
    const prepared = { review_id: 'r', manifest: { provider: 'openai', model: { id: 'm', name: 'Example' }, snapshot_id: 's', period: {}, sections: [], notes_included: false } };
    const data = { review_id: 'r', snapshot_id: 's', remaining_followups: null,
      response: { answer: 'Recorded evidence is limited.', evidence_backed_findings: [], missing_limited_evidence: ['Sensor gap.'], manual_questions_checks: [], approved_source_views: [] },
      provenance: { provider: 'OpenAI', model: 'm', model_version: null, generated_at: '2026-11-16T00:00:00Z', snapshot_id: 's' } };
    expect(validateTurn(data, prepared)).toBe(data); expect(manifestHtml(prepared.manifest, 'Question')).toContain('OpenAI'); expect(turnHtml(data, 'Question', 0)).toContain('OpenAI');
    expect(() => validateTurn({ ...data, provenance: { ...data.provenance, provider: 'Google' } }, prepared)).toThrow();
  });
});
