'use strict';

jest.setTimeout(15000);

const fs = require('fs');
const os = require('os');
const path = require('path');
const express = require('express');
const crypto = require('crypto');
const request = require('supertest');
const { createKeeperAiService } = require('../lib/services/keeper-ai');
const { createStateStore } = require('../lib/keeper-ai/state-store');

const OWNER = { id: 'usr_provider_owner', role: 'owner', name: 'Provider Owner' };
const GOOGLE_KEY = 'AIzaSy-provider-google-synthetic-001';
const OPENAI_KEY = 'sk-provider-openai-synthetic-001';

function response(data, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } });
}

describe('Keeper AI provider choice public workflows', () => {
  let tmp;
  let notesDir;
  let app;
  let user;
  let now;
  let fetchMock;
  let openAiFetch;
  let service;
  let reportProjection;
  let savedAt;
  let careBaseline;
  let reviewContextStore;
  let nextInputGate = null;

  function createService() {
    return createKeeperAiService({
      notesDir, fs, path, clock: () => now, localAuthEnabled: () => true,
      getLocalAuthService: () => ({ sessionFromRequest: () => user
        ? { user, session: { id: 'ses_provider_owner', userId: user.id, expiresAt: new Date(now + 60000) } } : null }),
      fetch: fetchMock, openaiClient: require('../lib/keeper-ai/openai-client').createOpenAiClient({ fetch: openAiFetch }),
      diagnosticService: { getLatestReportProjection: async (_paths, id, options) => ({
        status: 'saved', scope: { id }, saved_at: savedAt, projection: reportProjection(options.model)
      }) },
      resolveCurrentScope: req => ({ canonicalTerrariumId: 'primary', workspaceKey: 'primary',
        isDemo: false, tPaths: req.tPaths }),
      careContextReader: async () => careBaseline, reviewContextStore
    });
  }
  function mount() {
    const instance = express();
    instance.use(express.json());
    instance.use((req, _res, next) => {
      req.auth = { user };
      req.tPaths = { terrariumId: 'primary', workspaceKey: 'primary', notesDir,
        baselineJsonFile: path.join(notesDir, 'enclosure_baseline.json'), terrarium: { id: 'primary' } };
      next();
    });
    instance.use(require('../routes/keeper-ai').createKeeperAiRouter({ service }));
    return instance;
  }
  function legacyStore() { return createStateStore({ notesDir, clock: () => new Date(now) }); }
  function migrateStoppedFixture() {
    require('../lib/keeper-ai/provider-state').createProviderState({ notesDir, fs, path, crypto, clock: () => now })
      .ensure({ legacyRuntimeStopped: true });
  }

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'keeper-ai-provider-choice-'));
    notesDir = path.join(tmp, 'notes');
    fs.mkdirSync(notesDir, { recursive: true });
    user = OWNER;
    now = Date.UTC(2026, 10, 16, 12);
    fetchMock = jest.fn()
      .mockResolvedValue(response({ models: [{ name: 'models/gemini-2.5-flash', displayName: 'Gemini Flash',
        supportedGenerationMethods: ['generateContent', 'countTokens'], inputTokenLimit: 1000000, outputTokenLimit: 8192 }] }));
    savedAt = new Date(now).toISOString();
    const report = { contract_version: 'keeper-report-v1', scope: { id: 'primary', name: 'Primary', kind: 'enclosure' },
      period: { start: '2026-11-15', end: '2026-11-16' }, temperature_unit: 'c',
      sections: [{ key: 'targets', label: 'Environmental targets', state: 'included',
        records: [{ temperature_day: { min_c: 24, max_c: 28 }, source: 'manual' }] }] };
    reportProjection = model => require('../lib/keeper-ai/report-projection').buildReportProjection({
      report, savedAt, model: { id: model.id, name: model.name }
    });
    careBaseline = { context_epoch: 'a'.repeat(64),
      residents: [{ id: 'resident-1', species: 'Pogona vitticeps', care_profile_id: 'profile-1', active: true }],
      care_profiles: [{ id: 'profile-1', species: 'Pogona vitticeps', care_sheet: '' }] };
    reviewContextStore = require('../lib/keeper-ai/review-context-store').createReviewContextStore({ clock: () => now });
    nextInputGate = null;
    openAiFetch = jest.fn(async (url, options) => {
      if (url.endsWith('/v1/models')) return response({ data: [{ id: 'gpt-5.4-mini' }] });
      const payload = JSON.parse(options.body);
      if (url.endsWith('/v1/responses/input_tokens')) {
        if (nextInputGate) {
          const gate = nextInputGate;
          nextInputGate = null;
          gate.started();
          await gate.wait;
        }
        return response({ input_tokens: 120 });
      }
      if (payload.tools?.some(tool => tool.type === 'web_search')) {
        const text = 'Research outcome: Draft for review\n\nPogona vitticeps care guidance with cited context.';
        return response({ status: 'completed', model: 'gpt-5.4-mini-2026-03-17',
          output: [{ type: 'web_search_call', status: 'completed' }, { type: 'message', role: 'assistant', content: [{
            type: 'output_text', text, annotations: [{ type: 'url_citation', start_index: 0,
              end_index: Buffer.byteLength(text), url: 'https://veterinarypartner.vin.com/care', title: 'Veterinary guidance' }]
          }] }], usage: { input_tokens: 120, output_tokens: 30, output_tokens_details: { reasoning_tokens: 7 } } });
      }
      const projected = reportProjection({ id: 'gpt-5.4-mini', name: 'GPT-5.4 Mini' });
      const ev = [...projected.evidenceMap.keys()][0];
      const output = { answer: 'The recorded configured targets remain available for review.',
        evidence_backed_findings: [{ title: 'Configured targets', detail: 'The recorded target is configured.',
          evidence_ids: [ev], review_order: 'Context', confidence: 'Medium' }],
        missing_limited_evidence: ['Other conditions are not represented in this saved report.'],
        manual_questions_checks: ['Inspect the saved report context.'], approved_source_views: [ev] };
      return response({ status: 'completed', model: 'gpt-5.4-mini-2026-03-17',
        output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: JSON.stringify(output) }] }],
        usage: { input_tokens: 120, output_tokens: 50, output_tokens_details: { reasoning_tokens: 10 } } });
    });
    service = createService();
    app = mount();
  });
  afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

  test('omitted selectors retain Google while explicit OpenAI credentials and catalog stay provider-local', async () => {
    let res = await request(app).put('/api/keeper-ai/key').send({ key: GOOGLE_KEY, consent: true });
    expect(res.status).toBe(200);
    res = await request(app).post('/api/keeper-ai/models');
    expect(res.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(openAiFetch).not.toHaveBeenCalled();
    migrateStoppedFixture();
    res = await request(app).put('/api/keeper-ai/key').send({ provider: 'openai', key: OPENAI_KEY, consent: true });
    expect(res.status).toBe(200);
    expect(res.body.provider).toBe('google');
    res = await request(app).post('/api/keeper-ai/models').send({ provider: 'openai' });
    expect(res.status).toBe(429);
    expect(res.body.code).toBe('COOLDOWN_ACTIVE');
    expect(openAiFetch).not.toHaveBeenCalled();
    now += 30000;
    res = await request(app).post('/api/keeper-ai/models').send({ provider: 'openai' });
    expect(res.status).toBe(200);
    expect(openAiFetch).toHaveBeenCalledTimes(1);
    expect(openAiFetch.mock.calls[0][0]).toBe('https://api.openai.com/v1/models');

    res = await request(app).get('/api/keeper-ai/settings');
    expect(res.status).toBe(200);
    expect(res.body.provider).toBe('google');
    expect(res.body.providers.google.configured).toBe(true);
    expect(res.body.providers.openai.configured).toBe(true);
    expect(JSON.stringify(res.body)).not.toContain(GOOGLE_KEY);
    expect(JSON.stringify(res.body)).not.toContain(OPENAI_KEY);
    expect((await request(app).get('/api/keeper-ai/models?provider=openai')).body.models)
      .toEqual([{ id: 'gpt-5.4-mini', name: 'GPT-5.4 Mini', input_token_limit: 272000, output_token_limit: 128000 }]);
  });

  test('explicit provider selection disables global enablement and invalidates contexts across providers', async () => {
    const store = legacyStore();
    store.mutateState(state => {
      state.key = GOOGLE_KEY; state.key_revision = 'google-rev'; state.model = 'gemini-2.5-flash';
      state.model_name = 'Gemini Flash'; state.catalog_key_revision = 'google-rev';
      state.catalog_models = [{ id: 'gemini-2.5-flash', name: 'Gemini Flash', input_token_limit: 1000000, output_token_limit: 8192 }];
      state.validated_key_revision = 'google-rev'; state.validated_model = 'gemini-2.5-flash';
      state.validated_contract = store.validationContract; state.enabled = true; state.usage.calls = 4;
    });
    require('../lib/keeper-ai/provider-state').createProviderState({ notesDir, fs, path, crypto, clock: () => now })
      .ensure({ recover: true, legacyRuntimeStopped: true });
    let res = await request(app).put('/api/keeper-ai/key').send({ provider: 'openai', key: OPENAI_KEY, consent: true });
    expect(res.status).toBe(200);
    res = await request(app).put('/api/keeper-ai/settings').send({ provider: 'openai' });
    expect(res.status).toBe(200);
    expect(res.body.provider).toBe('openai');
    expect(res.body.enabled).toBe(false);
    expect(res.body.providers.google.validated).toBe(true);
    expect(res.body.providers.openai.enabled).toBe(false);
    expect(legacyStore().readState().usage.calls).toBe(4);
  });

  test('a real pinned review context cannot turn after active-provider A-to-B-to-A switching', async () => {
    const store = legacyStore();
    store.mutateState(state => {
      state.key = GOOGLE_KEY; state.key_revision = 'google-rev'; state.model = 'gemini-2.5-flash';
      state.model_name = 'Gemini Flash'; state.catalog_key_revision = 'google-rev';
      state.catalog_models = [{ id: 'gemini-2.5-flash', name: 'Gemini Flash', input_token_limit: 1000000, output_token_limit: 8192 }];
      state.validated_key_revision = 'google-rev'; state.validated_model = 'gemini-2.5-flash';
      state.validated_contract = store.validationContract; state.enabled = true;
    });
    require('../lib/keeper-ai/provider-state').createProviderState({ notesDir, fs, path, crypto, clock: () => now })
      .ensure({ recover: true, legacyRuntimeStopped: true });
    const prepared = await request(app).post('/api/keeper-ai/reviews/prepare?terrarium=primary')
      .send({ saved_at: savedAt, question: 'Review recorded configured targets.' });
    expect(prepared.status).toBe(200);
    expect(reviewContextStore.getContext(prepared.body.review_id, { refresh: false })).not.toBeNull();
    expect((await request(app).put('/api/keeper-ai/key')
      .send({ provider: 'openai', key: OPENAI_KEY, consent: true })).status).toBe(200);
    expect((await request(app).put('/api/keeper-ai/settings').send({ provider: 'openai' })).status).toBe(200);
    expect((await request(app).put('/api/keeper-ai/settings').send({ provider: 'google' })).status).toBe(200);
    expect(reviewContextStore.getContext(prepared.body.review_id, { refresh: false })).toBeNull();
    const turn = await request(app).post(`/api/keeper-ai/reviews/${prepared.body.review_id}/turn?terrarium=primary`)
      .send({ question: 'Review recorded configured targets.', consent: true });
    expect(turn.status).toBe(404);
    expect(turn.body.code).toBe('CONTEXT_NOT_FOUND');
    expect(fetchMock).not.toHaveBeenCalled();
    expect(openAiFetch).not.toHaveBeenCalled();
  });

  test('inactive-key rotation leaves active receipt and shared usage intact', async () => {
    const store = legacyStore();
    store.mutateState(state => {
      state.key = GOOGLE_KEY; state.key_revision = 'google-rev'; state.model = 'gemini-2.5-flash';
      state.model_name = 'Gemini Flash'; state.catalog_key_revision = 'google-rev';
      state.catalog_models = [{ id: 'gemini-2.5-flash', name: 'Gemini Flash', input_token_limit: 1000000, output_token_limit: 8192 }];
      state.validated_key_revision = 'google-rev'; state.validated_model = 'gemini-2.5-flash';
      state.validated_contract = store.validationContract; state.enabled = true; state.usage.calls = 9;
    });
    require('../lib/keeper-ai/provider-state').createProviderState({ notesDir, fs, path, crypto, clock: () => now })
      .ensure({ recover: true, legacyRuntimeStopped: true });
    expect((await request(app).put('/api/keeper-ai/key').send({ provider: 'openai', key: OPENAI_KEY, consent: true })).status).toBe(200);
    let settings = await request(app).get('/api/keeper-ai/settings');
    expect(settings.body.providers.google.validated).toBe(true);
    expect(settings.body.providers.google.enabled).toBe(true);
    expect(settings.body.usage.calls).toBe(9);

    expect((await request(app).put('/api/keeper-ai/key')
      .send({ provider: 'openai', key: 'sk-provider-openai-replacement-002', consent: true })).status).toBe(200);
    settings = await request(app).get('/api/keeper-ai/settings');
    expect(settings.body.providers.google.validated).toBe(true);
    expect(settings.body.providers.google.enabled).toBe(true);
    expect(settings.body.usage.calls).toBe(9);
  });

  test('daily request quota is shared across Google and OpenAI provider admissions', async () => {
    expect((await request(app).put('/api/keeper-ai/key').send({ key: GOOGLE_KEY, consent: true })).status).toBe(200);
    expect((await request(app).put('/api/keeper-ai/settings').send({ daily_limit: 1 })).status).toBe(200);
    expect((await request(app).post('/api/keeper-ai/models')).status).toBe(200);
    require('../lib/keeper-ai/provider-state').createProviderState({ notesDir, fs, path, crypto, clock: () => now })
      .ensure({ recover: true, legacyRuntimeStopped: true });
    now += 30000;
    expect((await request(app).put('/api/keeper-ai/key')
      .send({ provider: 'openai', key: OPENAI_KEY, consent: true })).status).toBe(200);
    const before = openAiFetch.mock.calls.length;
    const denied = await request(app).post('/api/keeper-ai/models').send({ provider: 'openai' });
    expect(denied.status).toBe(429);
    expect(denied.body.code).toBe('DAILY_LIMIT_EXCEEDED');
    expect(openAiFetch).toHaveBeenCalledTimes(before);
    expect((await request(app).get('/api/keeper-ai/settings')).body.usage.calls).toBe(1);
  });

  test('active provider blocks automatic fallback even when the other provider has a key', async () => {
    expect((await request(app).put('/api/keeper-ai/key').send({ key: GOOGLE_KEY, consent: true })).status).toBe(200);
    migrateStoppedFixture();
    expect((await request(app).put('/api/keeper-ai/key')
      .send({ provider: 'openai', key: OPENAI_KEY, consent: true })).status).toBe(200);
    expect((await request(app).put('/api/keeper-ai/settings').send({ provider: 'openai' })).status).toBe(200);
    const res = await request(app).put('/api/keeper-ai/settings').send({ enabled: true });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('MODEL_NOT_VALIDATED');
    expect(fetchMock).not.toHaveBeenCalled();
    expect(openAiFetch).not.toHaveBeenCalled();
  });

  test('OpenAI HTTP flow qualifies reports, explicitly enables, then tests and drafts native cited care', async () => {
    let res = await request(app).put('/api/keeper-ai/key').send({ provider: 'openai', key: OPENAI_KEY, consent: true });
    expect(res.status).toBe(200);
    res = await request(app).post('/api/keeper-ai/models').send({ provider: 'openai' });
    expect(res.status).toBe(200);
    now += 30000;
    res = await request(app).put('/api/keeper-ai/settings').send({ provider: 'openai' });
    expect(res.status).toBe(200);
    res = await request(app).put('/api/keeper-ai/settings').send({ provider: 'openai', model: 'gpt-5.4-mini' });
    expect(res.status).toBe(200);
    now += 30000;
    res = await request(app).post('/api/keeper-ai/test').send({ provider: 'openai' });
    expect(res.status).toBe(200);
    res = await request(app).put('/api/keeper-ai/settings').send({ provider: 'openai', enabled: true });
    expect(res.status).toBe(200);

    res = await request(app).post('/api/keeper-ai/reviews/prepare?terrarium=primary')
      .send({ saved_at: savedAt, question: 'Review recorded configured targets.' });
    expect(res.status).toBe(200);
    const reviewId = res.body.review_id;
    now += 30000;
    res = await request(app).post(`/api/keeper-ai/reviews/${reviewId}/turn?terrarium=primary`)
      .send({ question: 'Review recorded configured targets.', consent: true });
    expect(res.status).toBe(200);
    expect(res.body.provenance.provider).toBe('OpenAI');

    now += 30000;
    res = await request(app).post('/api/keeper-ai/care/test').send({ provider: 'openai' });
    expect(res.status).toBe(200);
    expect(res.body.capabilities.care).toMatchObject({ ready: true, validation_state: 'validated', thinking_level: 'HIGH' });
    const nativeCareCalls = openAiFetch.mock.calls.filter(([url]) => url.endsWith('/v1/responses'));
    const careCall = nativeCareCalls.find(([, options]) => JSON.parse(options.body).tools?.some(tool => tool.type === 'web_search'));
    expect(careCall).toBeDefined();
    expect(JSON.parse(careCall[1].body).reasoning.effort).toBe('high');

    now += 30000;
    res = await request(app).post('/api/keeper-ai/care/draft?terrarium=primary')
      .send({ resident_id: 'resident-1', species: 'Pogona vitticeps', context_epoch: 'a'.repeat(64), consent: true });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      action: 'draft', disposition: 'draft_ready', presentation: { provider: 'openai' },
      provenance: { provider: 'OpenAI', thinking_level: 'HIGH' }
    });
    expect(res.body.content).toMatch(/^Research outcome: Draft for review\n/);
    expect(res.body.presentation.citations).toHaveLength(1);
    expect(res.body.sources[0].verified_publisher).toBe(false);
    expect(res.body.usage.thinking_tokens).toBe(7);
    expect(res.body.usage.output_tokens).toBe(23);
    const status = await request(app).get('/api/keeper-ai/settings');
    expect(status.body.usage).toMatchObject({ calls: 9, prompt_tokens: 480,
      output_tokens: 126, thinking_tokens: 34, unknown_usage_calls: 4 });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(openAiFetch.mock.calls.every(([url]) => url.startsWith('https://api.openai.com/'))).toBe(true);

    now += 30000;
    careBaseline.care_profiles[0].care_sheet = ' \nSaved guidance α\n ';
    const fingerprint = crypto.createHash('sha256').update('Saved guidance α').digest('hex');
    const comparison = await request(app).post('/api/keeper-ai/care/compare?terrarium=primary')
      .send({ profile_id: 'profile-1', species: 'Pogona vitticeps', expected_content_sha256: fingerprint,
        context_epoch: 'a'.repeat(64), consent: true });
    expect(comparison.status).toBe(200);
    expect(comparison.body).toMatchObject({ action: 'compare', disposition: 'review_only',
      provenance: { provider: 'OpenAI' } });
    careBaseline.care_profiles[0].care_sheet = '';

    now += 30000;
    let markStarted;
    let release;
    const started = new Promise(resolve => { markStarted = resolve; });
    const gate = new Promise(resolve => { release = resolve; });
    nextInputGate = { started: markStarted, wait: gate };
    const heldDraft = request(app).post('/api/keeper-ai/care/draft?terrarium=primary')
      .send({ resident_id: 'resident-1', species: 'Pogona vitticeps', context_epoch: 'a'.repeat(64), consent: true }).then(value => value);
    await Promise.race([started, heldDraft.then(response => {
      throw new Error(`Care returned before the test barrier (${response.status}/${response.body.code}).`);
    })]);
    const generationBeforeSwitch = openAiFetch.mock.calls.filter(([url]) => url.endsWith('/v1/responses')).length;
    try {
      expect((await request(app).put('/api/keeper-ai/settings').send({ provider: 'google' })).status).toBe(200);
    } finally { release(); }
    const heldResponse = await heldDraft;
    expect(heldResponse.status).toBe(409);
    expect(heldResponse.body.code).toBe('STATE_MUTATION_CONFLICT');
    expect(openAiFetch.mock.calls.filter(([url]) => url.endsWith('/v1/responses')).length).toBe(generationBeforeSwitch);
  });
});
