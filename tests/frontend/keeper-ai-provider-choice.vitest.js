import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createKeeperApi } from '../../public/app/features/keeper-ai/api.js';
import { bindKeeperSettings, loadKeeperSettings } from '../../public/app/features/keeper-ai/setup.js';
import { keeperError, manifestHtml, validateTurn, turnHtml } from '../../public/app/features/keeper-ai/presentation.js';
import { refreshAzureField } from '../../public/app/features/keeper-ai/azure-connection.js';
import { confirmKeeperKeyStorage } from '../../public/app/features/keeper-ai/key-consent.js';
import { bindKeeperReview, enterKeeperReview } from '../../public/app/features/keeper-ai/review.js';
import { element, snapshot } from './helpers/reports-test-context.js';

const flush = async () => { for (let i = 0; i < 80; i++) await Promise.resolve(); };
const providers = [['google', 'Google'], ['openai', 'OpenAI']];
const hosted = [
  ['azure_foundry', 'Azure AI Foundry', 'your Azure AI Foundry deployment on Microsoft Azure', 'without contacting Azure'],
  ['opencode_zen', 'OpenCode Zen', 'OpenCode Zen and its upstream model provider', 'authenticated OpenCode Zen catalog'],
  ['openrouter', 'OpenRouter', 'OpenRouter and its pinned OpenAI upstream', 'public catalog without sending your key']
];
const allProviders = [...providers.map(([id, name]) => [id, name, name]), ...hosted];
let abort;
afterEach(() => { abort?.abort(); document.body.replaceChildren(); vi.restoreAllMocks(); });
describe('explicit provider selection, credentials and qualification', () => {
  it.each(providers)('discloses %s authentication, data use, and separate tests during setup', async (provider, name) => {
    document.body.innerHTML = readFileSync('public/html/10-tab-settings-system-engine-oracle.html', 'utf8');
    const showConfirmDialog = vi.fn().mockResolvedValue(false);
    await confirmKeeperKeyStorage({ document, showConfirmDialog, provider });
    const [dialog] = showConfirmDialog.mock.calls[0];
    expect(dialog.title).toBe(`Confirm ${name} data use before saving a key`);
    const details = document.querySelector(`[data-provider-disclosure="${provider}"]`).textContent;
    for (const copy of [details, dialog.sections.map(section => section.body).join(' ')]) {
      expect(copy).toContain('stores the key on this installation and never returns it to the browser');
      expect(copy).toContain(`to ${name} over HTTPS to authenticate API requests`);
      expect(copy).toContain('Notes, saved care sheets, and general instructions require opt-in');
      expect(copy).toContain('Other selected fields, such as resident origin, can contain text even without that opt-in');
      expect(copy).toContain('if they’re in the saved report and fit the review limits');
      expect(copy).toContain('Redaction is limited');
      expect(copy).toContain('selected saved species');
      expect(copy).toContain('redacted saved care sheet');
      expect(copy).toContain(`${name} may run web searches`);
      expect(copy).toMatch(/store:false on generation requests.*does not promise zero retention/s);
      expect(copy).toContain(provider === 'openai' ? 'not used for training by default unless you opt in' : 'human reviewers may read them');
    }
    expect(dialog.sections[0].body).toContain('one model list refresh, which may use several requests');
    expect(dialog.sections.at(-1).body).toContain('does not enable Keeper AI or switch providers');
    expect(dialog.sections.at(-1).body).toContain('Pass the report test, explicitly enable Keeper AI, then optionally test native-search care');
    expect(element('keeper-model-heading').parentElement.textContent).toContain('It sends synthetic report data to the selected provider and does not use web search');
    const careHelp = element('keeper-test-care').closest('.keeper-stack').textContent;
    expect(careHelp).toContain('Pass the report test and enable Keeper AI in step 3 before returning here for this optional test');
    expect(careHelp).toContain('sends synthetic species, not saved care records, to test the active provider’s native web search');
  });

  it.each(hosted)('gives %s specific key consent without promising Care, discovery or zero retention', async (provider, name, recipient, catalog) => {
    const showConfirmDialog = vi.fn().mockResolvedValue(false);
    await confirmKeeperKeyStorage({ document, showConfirmDialog, provider });
    const [dialog] = showConfirmDialog.mock.calls[0];
    expect(dialog.title).toBe(`Confirm ${name} data use before saving a key`);
    const copy = dialog.sections.map(section => section.body).join(' ');
    for (const phrase of [recipient, catalog, 'Zero retention is not guaranteed.', 'Charges may apply.', 'does not enable Keeper AI or switch providers', 'AI Care research and comparison aren’t available with this provider.']) expect(copy).toContain(phrase);
    expect(copy).not.toContain('synthetic species');
    expect(copy).not.toContain('Google');
  });

  it.each(allProviders)('names the pinned %s provider and discloses what each report send shares', async (provider, name, recipient) => {
    document.body.innerHTML = readFileSync('public/html/06-tab-report.html', 'utf8');
    const saved = snapshot();
    const model = 'example-model';
    const limits = hosted.some(([id]) => id === provider) ? { request_bytes: 65536, input_tokens: 272000, output_tokens: 2000 } : undefined;
    const api = {
      status: vi.fn().mockResolvedValue({ provider, configured: true, model, validated: true, enabled: true, daily_limit: 20, usage: { calls: 0 } }),
      prepare: vi.fn().mockResolvedValue({ review_id: 'r', expires_at: new Date(Date.now() + 1800000).toISOString(), limits,
        manifest: { provider, model: { id: model }, snapshot_id: 's', scope_name: saved.report.scope.name,
          period: saved.report.period, sections: ['Sensors'], evidence_count: 1, record_count: 1, notes_included: false } }),
      turn: vi.fn().mockResolvedValue({ review_id: 'r', snapshot_id: 's', remaining_followups: null,
        response: { answer: 'Recorded evidence is limited.', evidence_backed_findings: [], missing_limited_evidence: [], manual_questions_checks: [], approved_source_views: [] },
        provenance: { provider: name, model, generated_at: '2026-11-16T00:00:00Z', snapshot_id: 's' }, usage: { calls: limits ? 1 : 2 } }),
      evidence: vi.fn(), end: vi.fn().mockResolvedValue({})
    };
    const ctx = { state: { experimentalFeatures: { features: { keeper_ai: true } } }, deps: { document } };
    const reportContext = { snapshot: saved, scopeId: saved.scope.id, epoch: 1 };
    abort = new AbortController();
    bindKeeperReview(ctx, { api, getReportContext: () => reportContext, getActiveTabId: () => 'tab-reports',
      canUseProvider: () => true, getIdentityKey: () => 'synthetic-owner' }, { signal: abort.signal });
    await enterKeeperReview(ctx);
    expect(element('keeper-prepare').parentElement.textContent).toContain('Nothing is sent to a provider at this step');
    element('keeper-prepare-form').dispatchEvent(new Event('submit', { cancelable: true })); await flush();
    expect(api.turn).not.toHaveBeenCalled();
    expect(element('keeper-send-description').textContent).toContain(`your question and the selected report evidence with ${recipient}`);
    expect(element('keeper-send-description').textContent).toContain('does not attach photos or add private file paths');
    expect(element('keeper-send-description').textContent).toContain('You have not opted in to notes, care sheets, or instructions');
    expect(element('keeper-send-description').textContent).toContain('Other selected fields, such as resident origin, can still contain text that is sent');
    expect(element('keeper-manifest-content').textContent).toContain('Not opted in');
    expect(element('keeper-consent-label').textContent).toContain(`to ${recipient}`);
    element('keeper-send-consent').click(); element('keeper-generate').click(); await flush();
    expect(element('keeper-conversation').hidden).toBe(false);
    expect(element('keeper-followup').getAttribute('aria-describedby')).toBe('keeper-followup-help');
    expect(element('keeper-followup-help').textContent).toContain(`Pressing Send follow-up can send ${recipient} your new question`);
    expect(element('keeper-followup-help').textContent).toContain('resend the same report evidence, including any notes or other text it contains');
    expect(element('keeper-followup-help').textContent).toContain('The original question and earlier questions and answers can also be sent again, within review limits and with limited redaction');
    expect(api.turn).toHaveBeenCalledOnce();
    if (limits) {
      for (const id of ['keeper-send-description', 'keeper-followup-help']) {
        expect(element(id).textContent).toContain('one provider request');
        expect(element(id).textContent).toContain('Zero retention is not guaranteed. Charges may apply.');
      }
      expect(element('keeper-conversation-limits').textContent).toContain('64 KiB (not a token count)');
      expect(element('keeper-conversation-limits').textContent).not.toContain('272000');
      element('keeper-followup').value = 'Which gap should I check first?';
      element('keeper-followup-form').dispatchEvent(new Event('submit', { cancelable: true })); await flush();
      expect(api.turn).toHaveBeenLastCalledWith(expect.objectContaining({ reviewId: 'r', question: 'Which gap should I check first?' }));
      element('keeper-followup').value = 'Can you explain that gap?';
      api.turn.mockRejectedValueOnce({ code: 'INVALID_RESPONSE' });
      element('keeper-followup-form').dispatchEvent(new Event('submit', { cancelable: true })); await flush();
      expect(element('keeper-error').textContent).not.toContain('request limits');
      expect(element('keeper-send-followup').disabled).toBe(false);
      api.turn.mockRejectedValueOnce({ code: 'INPUT_TOKEN_LIMIT_EXCEEDED' });
      element('keeper-followup-form').dispatchEvent(new Event('submit', { cancelable: true })); await flush();
      expect(element('keeper-error').textContent).toContain(`This review exceeded the request limits for ${name}.`);
      expect(element('keeper-error').textContent).not.toMatch(/larger input limit|nothing was sent/i);
      expect(element('keeper-send-followup').disabled).toBe(true);
      api.status.mockResolvedValue({ provider: 'google', configured: true, model, validated: true, enabled: true, daily_limit: 20, usage: { calls: 2 } });
      await enterKeeperReview(ctx);
      expect(element('keeper-conversation').hidden).toBe(true);
      expect(api.end).toHaveBeenCalledWith(expect.objectContaining({ reviewId: 'r' }));
    } else {
      expect(element('keeper-conversation-limits').textContent).not.toContain('not a token count');
    }
  });

  it('keeps the legacy input-token recovery advice', () => {
    expect(keeperError({ code: 'INPUT_TOKEN_LIMIT_EXCEEDED' }, 'OpenAI')).toContain('Choose a model with a larger input limit.');
    expect(keeperError({ code: 'INPUT_TOKEN_LIMIT_EXCEEDED' }, 'Google')).toContain('Choose a model with a larger input limit.');
  });

  it.each([['gpt-5.4-mini', true], ['A.1_b-c', true], ['9', true], ['.preview', false], ['_preview', false], ['-preview', false], ['a/b', false]])('validates Azure deployment %s against the binding rules', (value, valid) => {
    document.body.innerHTML = readFileSync('public/html/10-tab-settings-system-engine-oracle.html', 'utf8');
    const field = element('keeper-azure-deployment'); field.value = value;
    expect(refreshAzureField(field)).toBe(valid);
    const error = document.getElementById('keeper-azure-deployment-error')?.textContent ?? '';
    expect(error.includes('Start with a letter or number.')).toBe(!valid);
  });

  it('accepts known status IDs and fails closed on unknown explicit IDs and invalid size caps', async () => {
    const data = { configured: true, enabled: true, validated: true, model: 'm', daily_limit: 20, usage: { calls: 0 }, limits: { request_bytes: 65536 } };
    const fetch = vi.fn(), api = createKeeperApi({ fetch, apiPathForTerrarium: value => value });
    const read = provider => fetch.mockResolvedValueOnce({ ok: true, json: async () => ({ ...data, provider }) });
    for (const [provider] of hosted) {
      read(provider); await expect(api.status()).resolves.toMatchObject({ provider });
    }
    for (const provider of ['__proto__', 'future_provider', '', null]) {
      read(provider); await expect(api.status()).rejects.toMatchObject({ code: 'RESPONSE_INVALID' });
      await expect(confirmKeeperKeyStorage({ document, provider, showConfirmDialog: vi.fn() })).resolves.toBe(false);
    }
    data.limits.request_bytes = '65536'; read('azure_foundry');
    await expect(api.status()).rejects.toMatchObject({ code: 'RESPONSE_INVALID' });
  });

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
        const body = JSON.parse(init.body);
        if (body.provider && Object.keys(body).length === 1) { data.provider = body.provider; data.enabled = false; Object.assign(data, data.providers[data.provider]); }
        if (typeof body.enabled === 'boolean') data.enabled = body.enabled;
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
    expect(data.validated).toBe(true); // This saved model already passed the report test.
    document.getElementById('keeper-enabled').click(); await flush();
    expect(data.enabled).toBe(true);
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

  it('validates, cancels and replaces an Azure connection atomically without reusing its saved key', async () => {
    document.body.innerHTML = readFileSync('public/html/10-tab-settings-system-engine-oracle.html', 'utf8');
    const google = { configured: true, model: 'google-m', validated: true };
    const azure = { configured: true, model: 'reports-main', validated: true, connection: { resource: 'gaia-lab', deployment: 'reports-main' },
      capabilities: { care: { validation_state: 'unsupported', ready: false } } };
    const envelope = { ...google, provider: 'google', enabled: true, daily_limit: 20, usage: { calls: 4 }, providers: { google, azure_foundry: azure } };
    const model = id => ({ id, name: id, input_token_limit: 272000, output_token_limit: 128000 });
    const api = { settings: vi.fn(async () => structuredClone(envelope)),
      cachedModels: vi.fn(async ({ provider }) => ({ cached: true, models: [model(envelope.providers[provider].model)] })),
      models: vi.fn(async () => ({ models: [model(azure.connection.deployment)] })),
      saveKey: vi.fn(async ({ resource, deployment }) => Object.assign(azure, { connection: { resource, deployment }, model: null, validated: false })),
      removeKey: vi.fn(), updateSettings: vi.fn(), test: vi.fn(), testCare: vi.fn() };
    const ports = { api, isOwner: () => true, isAuthenticated: () => true, isDemo: () => false, getContextKey: () => 'same',
      configurationChanged: vi.fn(), showToast: vi.fn(), showConfirmDialog: vi.fn().mockResolvedValue(true) };
    const ctx = { state: { experimentalFeatures: { features: { keeper_ai: true } } }, deps: { document } };
    abort = new AbortController(); bindKeeperSettings(ctx, ports, { signal: abort.signal }); await loadKeeperSettings(ctx);
    const selectProvider = async provider => { element('keeper-provider').value = provider; element('keeper-provider').dispatchEvent(new Event('change')); await flush(); };
    await selectProvider('azure_foundry');
    expect(element('keeper-azure-saved-deployment').textContent).toBe('reports-main');
    expect(element('keeper-model').value).toBe('reports-main');
    expect(element('keeper-model').textContent).not.toContain('272000');
    expect(element('keeper-care-test-actions').hidden).toBe(true);
    expect(element('keeper-care-test-state').textContent).toContain('AI Care research and comparison aren’t available with this provider.');
    element('keeper-test-care').dispatchEvent(new Event('click')); await flush();
    expect(api.testCare).not.toHaveBeenCalled();
    element('keeper-edit-connection').click();
    const resource = element('keeper-azure-resource'), deployment = element('keeper-azure-deployment'), key = element('keeper-api-key');
    const submit = async () => { element('keeper-key-form').dispatchEvent(new Event('submit', { cancelable: true })); await flush(); };
    expect(document.activeElement).toBe(resource);
    expect(resource.value).toBe('gaia-lab'); expect(deployment.value).toBe('reports-main'); expect(key.value).toBe('');
    resource.value = 'https://gaia-lab.openai.azure.com'; deployment.value = 'not/a/deployment';
    await submit();
    for (const field of [resource, deployment, key]) expect(field.getAttribute('aria-invalid')).toBe('true');
    expect(document.activeElement).toBe(resource);
    expect(api.saveKey).not.toHaveBeenCalled(); expect(ports.showConfirmDialog).not.toHaveBeenCalled();
    element('keeper-cancel-connection').click();
    expect(document.activeElement).toBe(element('keeper-edit-connection'));
    expect(element('keeper-azure-saved-deployment').textContent).toBe('reports-main');
    element('keeper-edit-connection').click();
    resource.value = ' gaia-lab '; deployment.value = ' gpt-5.4-mini ';
    element('keeper-key-consent').click(); await submit();
    expect(document.activeElement).toBe(key); expect(api.saveKey).not.toHaveBeenCalled();
    key.value = 'synthétic-only'; await submit();
    expect(key.getAttribute('aria-invalid')).toBe('true');
    expect(api.saveKey).not.toHaveBeenCalled(); expect(ports.showConfirmDialog).not.toHaveBeenCalled();
    key.value = 'synthetic-only'; await submit();
    expect(api.saveKey.mock.calls.map(([body]) => body)).toEqual([{ provider: 'azure_foundry', resource: 'gaia-lab', deployment: 'gpt-5.4-mini', key: 'synthetic-only', consent: true }]);
    expect(api.models).toHaveBeenCalledWith(expect.objectContaining({ provider: 'azure_foundry' }));
    expect(api.removeKey).not.toHaveBeenCalled(); expect(api.test).not.toHaveBeenCalled(); expect(ports.configurationChanged).not.toHaveBeenCalled();
    expect(JSON.stringify(ports.showConfirmDialog.mock.calls)).not.toContain('synthetic-only');
    expect(element('keeper-key-entry').hidden).toBe(true);
    expect(key.value).toBe(''); expect(element('keeper-azure-saved-deployment').textContent).toBe('gpt-5.4-mini');
    expect([...element('keeper-model').options].map(({ value }) => value)).toEqual(['', 'gpt-5.4-mini']);
    await selectProvider('opencode_zen');
    expect(element('keeper-azure-fields').hidden).toBe(true);
    expect(element('keeper-azure-saved-deployment').textContent).toBe('');
    expect([...element('keeper-model').options].map(({ value }) => value)).toEqual(['']);
    expect(envelope.enabled).toBe(true);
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
