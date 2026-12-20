'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const express = require('express');
const request = require('supertest');
const { createKeeperAiService } = require('../lib/services/keeper-ai');
const { createKeeperAiRouter } = require('../routes/keeper-ai');
const { buildReportProjection } = require('../lib/keeper-ai/report-projection');

describe('hosted Reports providers over HTTP', () => {
  let dir, app, now, fetchMock, savedAt, demo, user, wrongModel, gate, inputTokens;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'keeper-hosted-'));
    now = Date.UTC(2026, 10, 16, 12);
    savedAt = new Date(now).toISOString();
    demo = false;
    user = { id: 'owner', role: 'owner' };
    wrongModel = false;
    inputTokens = 120;
    gate = null;
    fetchMock = jest.fn(async (url, options) => {
      if (!options.body) return new Response(JSON.stringify({ data: [
        { id: 'gpt-5.4-mini' }, { id: 'openai/gpt-5.4-mini' }
      ] }));
      if (gate) {
        const held = gate;
        gate = null;
        held.started();
        await held.wait;
      }
      const body = JSON.parse(options.body);
      const router = url.includes('openrouter.ai');
      const schema = router ? body.response_format.json_schema.schema : body.text.format.schema;
      const ev = schema.properties.approved_source_views.items.enum[0];
      const output = { answer: 'The recorded configured targets remain available for review.',
        evidence_backed_findings: [{ title: 'Configured targets', detail: 'The recorded target is configured.',
          evidence_ids: [ev], review_order: 'Context', confidence: 'Medium' }],
        missing_limited_evidence: ['Other conditions are not represented in this saved report.'],
        manual_questions_checks: ['Inspect the saved report context.'], approved_source_views: [ev] };
      const model = wrongModel ? 'unrelated-model' : 'gpt-5.4-mini';
      const data = router ? { model, provider: 'openai', choices: [{ finish_reason: 'stop',
        message: { role: 'assistant', content: JSON.stringify(output) } }],
      usage: { prompt_tokens: inputTokens, completion_tokens: 50 } } :
        { status: 'completed', model, output: [{ type: 'message', role: 'assistant',
          content: [{ type: 'output_text', text: JSON.stringify(output) }] }],
        usage: { input_tokens: inputTokens, output_tokens: 50 } };
      return new Response(JSON.stringify(data));
    });
    const service = createKeeperAiService({ notesDir: dir, fs, path, clock: () => now, fetch: fetchMock,
      getLocalAuthService: () => ({ sessionFromRequest: () => user ? { user, session: { id: 'session' } } : null }),
      resolveCurrentScope: req => ({ canonicalTerrariumId: 'primary', workspaceKey: 'primary', tPaths: req.tPaths }),
      diagnosticService: { getLatestReportProjection: async (_paths, id, options) => ({
        status: 'saved', scope: { id }, saved_at: savedAt,
        projection: buildReportProjection({ savedAt, model: options.model, report: {
          scope: { id, name: 'Primary' }, period: { start: '2026-11-15', end: '2026-11-16' }, temperature_unit: 'c',
          sections: [{ key: 'targets', label: 'Environmental targets', state: 'included',
            records: [{ temperature_day: { min_c: 24, max_c: 28 }, source: 'manual' }] }] } })
      }) } });
    app = express();
    app.use(express.json());
    app.use((req, _res, next) => { req.tPaths = { demo, terrariumId: 'primary', workspaceKey: 'primary' }; next(); });
    app.use(createKeeperAiRouter({ service }));
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  async function prepareZen() {
    const provider = 'opencode_zen';
    expect((await request(app).put('/api/keeper-ai/key').send({ provider, key: 'synthetic-key-123', consent: true })).status).toBe(200);
    expect((await request(app).put('/api/keeper-ai/settings').send({ provider })).status).toBe(200);
    expect((await request(app).post('/api/keeper-ai/models').send({ provider })).status).toBe(200);
    expect((await request(app).put('/api/keeper-ai/settings').send({ provider, model: 'gpt-5.4-mini', daily_limit: 100 })).status).toBe(200);
    now += 30000;
    expect((await request(app).post('/api/keeper-ai/test').send({ provider })).status).toBe(200);
    expect((await request(app).put('/api/keeper-ai/settings').send({ provider, enabled: true })).status).toBe(200);
    const prepared = await request(app).post('/api/keeper-ai/reviews/prepare?terrarium=primary')
      .send({ saved_at: savedAt, question: 'Review recorded configured targets.' });
    expect(prepared.status).toBe(200);
    return `/api/keeper-ai/reviews/${prepared.body.review_id}/turn?terrarium=primary`;
  }

  test.each([false, true])('over-ceiling usage with wrong model=%s leaves shared ledger recoverable', async wrong => {
    const url = await prepareZen();
    const catalog = await request(app).get('/api/keeper-ai/models?provider=opencode_zen');
    const limit = catalog.body.models[0].input_token_limit;
    const before = (await request(app).get('/api/keeper-ai/settings')).body.usage;
    const calls = fetchMock.mock.calls.length;
    now += 30000;
    inputTokens = limit + 1;
    wrongModel = wrong;
    const failed = await request(app).post(url).send({ question: 'Review recorded configured targets.', consent: true });
    expect(failed.status).toBe(502);
    expect(failed.body).toMatchObject({ code: 'INVALID_RESPONSE', rejection: { stage: 'provider_output', reason: 'INVALID_OUTPUT_USAGE' } });
    expect(fetchMock).toHaveBeenCalledTimes(calls + 1);
    const after = (await request(app).get('/api/keeper-ai/settings')).body.usage;
    expect(after).toMatchObject({ calls: before.calls + 1, prompt_tokens: before.prompt_tokens,
      output_tokens: before.output_tokens, thinking_tokens: before.thinking_tokens,
      unknown_usage_calls: before.unknown_usage_calls + 1 });
    now += 30000;
    inputTokens = limit;
    wrongModel = false;
    const recovered = await request(app).post(url).send({ question: 'Review recorded configured targets.', consent: true });
    expect(recovered.status).toBe(200);
    const final = (await request(app).get('/api/keeper-ai/settings')).body.usage;
    expect(final).toMatchObject({ calls: after.calls + 1, prompt_tokens: after.prompt_tokens + limit,
      output_tokens: after.output_tokens + 50 });
  });

  test.each([
    ['azure_foundry', 'deployment1', 'Azure AI Foundry'],
    ['azure_foundry', '1234567890', 'Azure AI Foundry'],
    ['opencode_zen', 'gpt-5.4-mini', 'OpenCode Zen'],
    ['openrouter', 'openai/gpt-5.4-mini', 'OpenRouter']
  ])('%s %s setup, synthetic test, review and followup remain Reports-only', async (provider, model, label) => {
    const setup = { provider, key: 'synthetic-key-123', consent: true,
      ...(provider === 'azure_foundry' ? { resource: 'test-resource', deployment: model } : {}) };
    expect((await request(app).put('/api/keeper-ai/key').send(setup)).status).toBe(200);
    expect((await request(app).put('/api/keeper-ai/settings').send({ provider })).status).toBe(200);
    expect((await request(app).post('/api/keeper-ai/models').send({ provider })).status).toBe(200);
    now += 30000;
    expect((await request(app).put('/api/keeper-ai/settings').send({ provider, model })).status).toBe(200);
    const tested = await request(app).post('/api/keeper-ai/test').send({ provider });
    expect(tested.status).toBe(200);
    expect((await request(app).put('/api/keeper-ai/settings').send({ provider, enabled: true })).status).toBe(200);
    const settings = await request(app).get('/api/keeper-ai/settings');
    expect(settings.body.providers[provider].capabilities.care).toMatchObject({ ready: false, validation_state: 'unsupported' });
    const prepared = await request(app).post('/api/keeper-ai/reviews/prepare?terrarium=primary')
      .send({ saved_at: savedAt, question: 'Review recorded configured targets.' });
    expect(prepared.status).toBe(200);
    expect(prepared.body.limits.request_bytes).toBe(65536);
    const status = (await request(app).get('/api/keeper-ai/status')).body;
    expect(status.model).toBe(model);
    expect(prepared.body.manifest.model.id).toBe(status.review_model_id ?? status.model);
    expect(JSON.stringify(prepared.body.manifest)).not.toContain('1234567890');
    now += 30000;
    const url = `/api/keeper-ai/reviews/${prepared.body.review_id}/turn?terrarium=primary`;
    const first = await request(app).post(url).send({ question: 'Review recorded configured targets.', consent: true });
    expect(first.status).toBe(200);
    expect(first.body.provenance.provider).toBe(label);
    expect(first.body.provenance.model).toBe(prepared.body.manifest.model.id);
    now += 30000;
    expect((await request(app).post(url).send({ question: 'What else is recorded?', consent: true })).status).toBe(200);
    const calls = fetchMock.mock.calls.length;
    for (const action of ['test', 'draft', 'compare']) {
      const denied = await request(app).post(`/api/keeper-ai/care/${action}?terrarium=primary`).send({ provider });
      expect(denied.body.code).toBe('CARE_NATIVE_CAPABILITY_UNKNOWN');
    }
    expect(fetchMock).toHaveBeenCalledTimes(calls);
    expect(JSON.stringify(settings.body)).not.toContain('synthetic-key-123');
  });

  test('Azure rejects hostnames and requires consent without writing setup', async () => {
    const body = { provider: 'azure_foundry', key: 'synthetic-key-123', consent: true, resource: 'evil.example.com', deployment: 'one' };
    expect((await request(app).put('/api/keeper-ai/key').send(body)).body.code).toBe('INVALID_SETTINGS');
    expect((await request(app).put('/api/keeper-ai/key').send({ ...body, resource: 'good', consent: false })).body.code).toBe('CONSENT_REQUIRED');
    demo = true;
    expect((await request(app).put('/api/keeper-ai/key').send({ ...body, resource: 'good' })).status).toBe(401);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test('unrelated model output cannot validate a hosted receipt', async () => {
    const provider = 'opencode_zen';
    expect((await request(app).put('/api/keeper-ai/key').send({ provider, key: 'synthetic-key-123', consent: true })).status).toBe(200);
    expect((await request(app).put('/api/keeper-ai/settings').send({ provider })).status).toBe(200);
    expect((await request(app).post('/api/keeper-ai/models').send({ provider })).status).toBe(200);
    expect((await request(app).put('/api/keeper-ai/settings').send({ provider, model: 'gpt-5.4-mini' })).status).toBe(200);
    now += 30000;
    wrongModel = true;
    const calls = fetchMock.mock.calls.length;
    const failed = await request(app).post('/api/keeper-ai/test').send({ provider });
    expect(failed.status).toBe(502);
    expect(failed.body.code).toBe('INVALID_RESPONSE');
    expect(fetchMock).toHaveBeenCalledTimes(calls + 1);
    expect((await request(app).put('/api/keeper-ai/settings').send({ provider, enabled: true })).body.code).toBe('MODEL_NOT_VALIDATED');
  });

  test.each([
    ['non-JSON envelope', 'not JSON with private upstream content', 'INVALID_OUTPUT_JSON'],
    ['bodyless response', null, 'INVALID_OUTPUT_JSON'],
    ['filtered incomplete output', JSON.stringify({ model: 'gpt-5.4-mini', status: 'incomplete', usage: { input_tokens: 3, output_tokens: 4 },
      incomplete_details: { reason: 'content_filter', detail: 'private upstream content' }, output: [] }), 'INVALID_OUTPUT_PARTS'],
    ['output token limit', JSON.stringify({ model: 'gpt-5.4-mini', status: 'incomplete', usage: { input_tokens: 3, output_tokens: 4 },
      incomplete_details: { reason: 'max_output_tokens' }, output: [] }), 'OUTPUT_TRUNCATED'],
    ['malformed output JSON', JSON.stringify({ model: 'gpt-5.4-mini', status: 'completed', usage: { input_tokens: 3, output_tokens: 4 },
      output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'private upstream content' }] }] }), 'INVALID_OUTPUT_JSON'],
    ['wrong model', JSON.stringify({ model: 'private upstream content', status: 'completed', usage: { input_tokens: 3, output_tokens: 4 }, output: [] }), 'INVALID_OUTPUT_PARTS']
  ])('mounted review classifies %s without leaking upstream content', async (_label, raw, reason) => {
    const url = await prepareZen();
    now += 30000;
    fetchMock.mockResolvedValueOnce(new Response(raw, { status: raw === null ? 204 : 200 }));
    const calls = fetchMock.mock.calls.length;
    const failed = await request(app).post(url).send({ question: 'Review recorded configured targets.', consent: true });
    expect(failed.status).toBe(502);
    expect(failed.body).toMatchObject({ code: 'INVALID_RESPONSE', rejection: { stage: 'provider_output', reason } });
    expect(JSON.stringify(failed.body)).not.toContain('private upstream content');
    expect(fetchMock).toHaveBeenCalledTimes(calls + 1);
  });

  test('Azure connection rotation clears catalog and exposes metadata to Owner only', async () => {
    const setup = { provider: 'azure_foundry', key: 'synthetic-key-123', consent: true, resource: 'original', deployment: 'one' };
    expect((await request(app).put('/api/keeper-ai/key').send(setup)).status).toBe(200);
    expect((await request(app).post('/api/keeper-ai/models').send({ provider: setup.provider })).status).toBe(200);
    expect((await request(app).put('/api/keeper-ai/key').send(setup)).status).toBe(200);
    expect((await request(app).get('/api/keeper-ai/models?provider=azure_foundry')).body.models).toHaveLength(1);
    const rotated = await request(app).put('/api/keeper-ai/key').send({ ...setup, resource: 'replacement' });
    expect(rotated.body.providers.azure_foundry.connection).toEqual({ resource: 'replacement', deployment: 'one' });
    expect((await request(app).get('/api/keeper-ai/models?provider=azure_foundry')).body.models).toHaveLength(0);
    user = { id: 'keeper', role: 'keeper' };
    const status = await request(app).get('/api/keeper-ai/status');
    expect(JSON.stringify(status.body)).not.toContain('replacement');
    expect((await request(app).get('/api/keeper-ai/settings')).status).toBe(403);
    user = { id: 'owner', role: 'owner' };
    expect((await request(app).delete('/api/keeper-ai/key').send({ provider: setup.provider })).body.providers.azure_foundry.connection).toBeNull();
  });

  test('provider error is sanitized and never falls back', async () => {
    const provider = 'opencode_zen';
    expect((await request(app).put('/api/keeper-ai/key').send({ provider, key: 'synthetic-key-123', consent: true })).status).toBe(200);
    fetchMock.mockResolvedValueOnce(new Response('private upstream detail', { status: 401 }));
    const failed = await request(app).post('/api/keeper-ai/models').send({ provider });
    expect(failed.status).toBe(502);
    expect(failed.body.code).toBe('HOSTED_PROVIDER_API_ERROR');
    expect(JSON.stringify(failed.body)).not.toContain('private upstream detail');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][0]).toContain('opencode.ai');
  });

  test('stale extension anchor displays disabled legacy projection and requires explicit reselection', async () => {
    await prepareZen();
    const file = path.join(dir, 'auth', 'keeper-ai-state-v2.json');
    const state = JSON.parse(fs.readFileSync(file, 'utf8'));
    state.generation++;
    fs.writeFileSync(file, JSON.stringify(state));
    const calls = fetchMock.mock.calls.length;
    for (const endpoint of ['status', 'settings']) {
      const res = await request(app).get(`/api/keeper-ai/${endpoint}`);
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ provider: 'google', provider_selection_required: true, enabled: false });
      expect(res.body.capabilities.care.ready).toBe(false);
    }
    const denied = await request(app).post('/api/keeper-ai/reviews/prepare?terrarium=primary')
      .send({ saved_at: savedAt, question: 'Review recorded configured targets.' });
    expect(denied.body.code).toBe('KEEPER_AI_DISABLED');
    expect((await request(app).put('/api/keeper-ai/key')
      .send({ provider: 'openai', key: 'synthetic-other-key', consent: true })).status).toBe(200);
    for (const endpoint of ['models', 'test', 'care/test']) {
      const blocked = await request(app).post(`/api/keeper-ai/${endpoint}`).send({ provider: 'opencode_zen' });
      expect(blocked.body.code).toBe('KEEPER_AI_DISABLED');
    }
    expect(fetchMock).toHaveBeenCalledTimes(calls);
    const selected = await request(app).put('/api/keeper-ai/settings').send({ provider: 'opencode_zen' });
    expect(selected.status).toBe(200);
    expect(selected.body).toMatchObject({ provider: 'opencode_zen', enabled: false });
  });

  test('switch during a held generation revokes the turn and preserves dispatched usage', async () => {
    const url = await prepareZen();
    let started, release;
    const entered = new Promise(resolve => { started = resolve; });
    gate = { started, wait: new Promise(resolve => { release = resolve; }) };
    now += 30000;
    const held = request(app).post(url).send({ question: 'Review recorded configured targets.', consent: true }).then(res => res);
    await Promise.race([entered, held.then(res => { throw new Error(`Unexpected early response: ${res.status}`); })]);
    expect((await request(app).put('/api/keeper-ai/settings').send({ provider: 'google' })).status).toBe(200);
    release();
    const failed = await held;
    expect(failed.status).toBe(409);
    expect(failed.body.code).toBe('CONTEXT_INVALIDATED');
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(fetchMock.mock.calls.every(([target]) => target.includes('opencode.ai'))).toBe(true);
    const settings = await request(app).get('/api/keeper-ai/settings');
    expect(settings.body.usage).toMatchObject({ calls: 3, prompt_tokens: 240, output_tokens: 100 });
    expect((await request(app).put('/api/keeper-ai/settings').send({ provider: 'opencode_zen' })).status).toBe(200);
    const stale = await request(app).post(url).send({ question: 'Review recorded configured targets.', consent: true });
    expect(stale.body.code).toBe('CONTEXT_NOT_FOUND');
  });

  test('forged hosted care receipt is rejected without provider work', async () => {
    await prepareZen();
    const calls = fetchMock.mock.calls.length;
    for (const action of ['test', 'draft', 'compare']) {
      const denied = await request(app).post(`/api/keeper-ai/care/${action}?terrarium=primary`)
        .send({ provider: 'google', consent: true, care_validation: { validated: true } });
      expect(denied.body.code).toBe('CARE_NATIVE_CAPABILITY_UNKNOWN');
    }
    expect(fetchMock).toHaveBeenCalledTimes(calls);
    const file = path.join(dir, 'auth', 'keeper-ai-state-v2.json');
    const state = JSON.parse(fs.readFileSync(file, 'utf8'));
    state.provider_extension_v1.providers.opencode_zen.care_validation = { validated: true };
    fs.writeFileSync(file, JSON.stringify(state));
    const corrupt = await request(app).get('/api/keeper-ai/status');
    expect(corrupt.body.code).toBe('STATE_CORRUPT');
    expect(fetchMock).toHaveBeenCalledTimes(calls);
  });

  test('oversized bundled follow-up is rejected locally without quota or history mutation', async () => {
    const url = await prepareZen();
    now += 30000;
    expect((await request(app).post(url).send({ question: 'Review recorded configured targets.', consent: true })).status).toBe(200);
    let rejected = null;
    for (let i = 0; i < 70; i++) {
      now += 30000;
      const before = (await request(app).get('/api/keeper-ai/settings')).body.usage.calls;
      const calls = fetchMock.mock.calls.length;
      const question = `Question ${i}: ${'x'.repeat(1400)}`;
      const res = await request(app).post(url).send({ question, consent: true });
      if (res.status !== 200) {
        rejected = { res, before, calls, question };
        break;
      }
    }
    expect(rejected).not.toBeNull();
    expect(rejected.res.status).toBe(400);
    expect(rejected.res.body.code).toBe('INPUT_TOKEN_LIMIT_EXCEEDED');
    expect(fetchMock).toHaveBeenCalledTimes(rejected.calls);
    expect((await request(app).get('/api/keeper-ai/settings')).body.usage.calls).toBe(rejected.before);
    const short = await request(app).post(url).send({ question: 'Review the evidence.', consent: true });
    expect(short.status).toBe(200);
    const wire = JSON.parse(fetchMock.mock.calls.at(-1)[1].body);
    expect(JSON.stringify(wire)).not.toContain(rejected.question);
  });
});
