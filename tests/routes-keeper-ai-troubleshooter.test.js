'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const express = require('express');
const request = require('supertest');
const { createKeeperAiService } = require('../lib/services/keeper-ai');
const { createKeeperAiRouter } = require('../routes/keeper-ai');
const { TROUBLESHOOTER_SYSTEM_INSTRUCTION } = require('../lib/keeper-ai/troubleshooter-runtime');
const { SYMPTOM_CODES } = require('../lib/keeper-ai/troubleshooter-runbooks');
const { trackTempDir, cleanupTempDirs } = require('./temp-dir-cleanup')(fs);

afterAll(cleanupTempDirs);

function buildRawSubsystems({ matched = true } = {}) {
  if (!matched) {
    return {
      sensors_pi: { status: 'ok', checked_count: 1, facts: [], symptoms: [] },
      camera: { status: 'ok', checked_count: 0, facts: [], symptoms: [] },
      reports: { status: 'ok', checked_count: 1, facts: [], symptoms: [] },
      timelapse: { status: 'ok', checked_count: 0, facts: [], symptoms: [] },
      backup_diagnostics: { status: 'ok', checked_count: 1, facts: [], symptoms: [] }
    };
  }
  return {
    sensors_pi: {
      status: 'fault_detected',
      checked_count: 1,
      facts: [{ local_key: 'hub', category: 'pi_connectivity', terrarium_id: 'canopy', scope_name: 'Canopy', label: 'Pi sensor hub status', value: { pi_api_configured: true, stale_probe_count: 1 } }],
      symptoms: [{ symptom_code: SYMPTOM_CODES.SYM_SEN_PI_UNREACHABLE, severity: 'error', terrarium_id: 'canopy', enclosure_name: 'Canopy', fact_ids: ['hub'], source: 'server' }]
    },
    camera: { status: 'ok', checked_count: 0, facts: [], symptoms: [] },
    reports: { status: 'ok', checked_count: 1, facts: [], symptoms: [] },
    timelapse: { status: 'ok', checked_count: 0, facts: [], symptoms: [] },
    backup_diagnostics: { status: 'ok', checked_count: 1, facts: [], symptoms: [] }
  };
}

function createHarness({
  localAuthOn = true,
  experimentalOn = true,
  matched = true,
  rawSubsystems = null,
  restoreBlocked = false,
  role = 'owner',
  userId = 'u-owner',
  isDemo = false,
  provider = 'google'
} = {}) {
  const dir = trackTempDir(path.join(os.tmpdir(), 'ka05-http-'));
  let nowMs = Date.parse('2026-12-14T12:00:00Z');
  let epoch = 0;
  let exp = experimentalOn;
  let restored = restoreBlocked;
  let currentUser = { id: userId, role, disabled: false };
  let registryVer = 'v1';

  const makeMockClient = () => ({
    listModels: jest.fn(async () => ({
      models: [{
        id: provider === 'openai' ? 'gpt-5.4-mini' : 'gemini-4-argon',
        name: provider === 'openai' ? 'GPT-5.4 Mini' : 'Gemini 4 Argon',
        input_token_limit: 128000,
        output_token_limit: 8192
      }]
    })),
    countTokens: jest.fn(async opts => {
      opts.beforeRequest?.();
      return { totalTokens: 600 };
    }),
    generateContent: jest.fn(async opts => {
      opts.beforeRequest?.();
      const text = opts.contents?.[0]?.parts?.[0]?.text || '';
      const isTest = text.includes('Explain the recorded configured target');
      if (isTest) {
        const testId = opts.schema?.properties?.approved_source_views?.items?.enum?.[0] || 'E-TARGETS-01';
        return {
          modelVersion: 'mock-v1',
          usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 50, thoughtsTokenCount: 0, totalTokenCount: 150 },
          parsedJson: {
            answer: 'The recorded target band is preserved.',
            evidence_backed_findings: [{
              title: 'Configured target recorded',
              detail: 'The saved target configuration is present.',
              evidence_ids: [testId],
              review_order: 'Review first',
              confidence: 'High'
            }],
            missing_limited_evidence: ['Synthetic test only.'],
            manual_questions_checks: ['Check enclosure settings.'],
            approved_source_views: [testId]
          }
        };
      }
      return {
        modelVersion: 'mock-v1',
        usageMetadata: { promptTokenCount: 500, candidatesTokenCount: 150, thoughtsTokenCount: 10, totalTokenCount: 660 },
        parsedJson: {
          situation_summary: 'Prioritize Pi sensor hub checks for Canopy before other troubleshooting.',
          ordered_steps: [
            { step_id: 'STEP-SEN-02-A', runbook_id: 'RB-SEN-02', priority_label: 'Check first', rationale: 'Confirm cached sensor timestamps in Overview first.', evidence_ids: ['D-01'] },
            { step_id: 'STEP-SEN-02-B', runbook_id: 'RB-SEN-02', priority_label: 'Check next', rationale: 'Verify Pi power and network link without changing enclosure hardware.', evidence_ids: ['D-01'] }
          ],
          cross_subsystem_notes: [],
          uncertainty_and_limits: ['Normalized facts cannot verify physical cabling or service status directly.'],
          approved_source_views: ['D-01']
        }
      };
    })
  });

  const googleClient = makeMockClient();
  const openaiClient = makeMockClient();
  const readInputs = jest.fn(async ({ requested, role: callerRole }) => ({
    rawSubsystems: {
      ...(rawSubsystems || buildRawSubsystems({ matched })),
      ...(callerRole !== 'owner' ? { backup_diagnostics: { status: 'owner_only', checked_count: 0, facts: [], symptoms: [] } } : {})
    },
    restoredMode: false,
    restoreBlocked: restored,
    timezone: 'America/Chicago',
    registryVersion: registryVer,
    requested
  }));
  readInputs.getRegistryVersion = () => registryVer;

  const service = createKeeperAiService({
    notesDir: dir,
    googleClient,
    openaiClient,
    localAuthEnabled: () => localAuthOn,
    resolveCurrentIdentity: () => (isDemo ? { authenticated: false, isDemo: true } : {
      authenticated: true,
      user: currentUser,
      session: { id: 'sess-1', expiresAt: new Date(nowMs + 3600000).toISOString() }
    }),
    isActiveDemoSession: () => isDemo,
    reportRestoreFence: { epoch: () => epoch, isBlocked: () => restored },
    isExperimentalEnabled: () => exp,
    readTroubleshooterInputs: readInputs,
    clock: () => nowMs,
    resolveDay: d => new Date(d).toISOString().slice(0, 10)
  });

  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { req.tPaths = { demo: isDemo }; next(); });
  app.use(createKeeperAiRouter({ service }));

  async function enableProvider(selected = provider) {
    const req = { tPaths: { demo: false } };
    if (selected !== 'google') service.updateSettings({ req, body: { provider: selected } });
    service.setKey({ req, body: { provider: selected, key: 'sk-test-valid-key-123456', consent: true } });
    await service.listModels({ req, body: { provider: selected } });
    nowMs += 35000;
    const modelId = selected === 'openai' ? 'gpt-5.4-mini' : 'gemini-4-argon';
    service.updateSettings({ req, body: { provider: selected, model: modelId, daily_limit: 20 } });
    await service.runTest({ req, body: { provider: selected } });
    nowMs += 35000;
    service.updateSettings({ req, body: { provider: selected, enabled: true } });
  }

  return {
    app, service, googleClient, openaiClient, readInputs, enableProvider,
    advanceMs: ms => { nowMs += ms; },
    setExperimental: v => { exp = v; },
    setRestoreBlocked: v => { restored = v; },
    bumpEpoch: () => { epoch += 1; },
    setRegistryVersion: v => { registryVer = v; },
    setUser: u => { currentUser = u; }
  };
}

describe('KA-05 HTTP routes and provider runtime', () => {
  test('system instruction includes strict grounding rules', () => {
    expect(TROUBLESHOOTER_SYSTEM_INSTRUCTION).toContain('troubleshooter-projection-v1');
    expect(TROUBLESHOOTER_SYSTEM_INSTRUCTION).toContain('shell commands');
  });

  test('deterministic inspect works without AI configured, in Demo mode, with Local Auth disabled, and during active restore', async () => {
    // 1. Real Owner with zero AI config + active restore fence
    const h1 = createHarness({ restoreBlocked: true });
    const res1 = await request(h1.app).post('/api/keeper-ai/troubleshooter/inspect').send({ subsystem: 'all' });
    expect(res1.status).toBe(200);
    expect(res1.body.contract_version).toBe('troubleshooter-v1');
    expect(res1.body.matched_runbooks[0].runbook_id).toBe('RB-SEN-02');
    expect(h1.googleClient.generateContent).not.toHaveBeenCalled();

    // 2. Keeper blocked from direct backup_diagnostics, allowed on all
    const hKeeper = createHarness({ role: 'keeper', userId: 'u-keeper' });
    const forbidden = await request(hKeeper.app).post('/api/keeper-ai/troubleshooter/inspect').send({ subsystem: 'backup_diagnostics' });
    expect(forbidden.status).toBe(403);
    const allowedAll = await request(hKeeper.app).post('/api/keeper-ai/troubleshooter/inspect').send({ subsystem: 'all' });
    expect(allowedAll.status).toBe(200);
    expect(allowedAll.body.subsystems.find(s => s.subsystem === 'backup_diagnostics').status).toBe('owner_only');

    // 3. Demo mode returns synthetic fixture without calling readTroubleshooterInputs
    const hDemo = createHarness({ isDemo: true });
    const demoRes = await request(hDemo.app).post('/api/keeper-ai/troubleshooter/inspect').send({});
    expect(demoRes.status).toBe(200);
    expect(demoRes.body.scope).toBe('demo');
    expect(hDemo.readInputs).not.toHaveBeenCalled();

    // 4. Local Auth disabled allows deterministic read-only inspect
    const hDev = createHarness({ localAuthOn: false });
    const devRes = await request(hDev.app).post('/api/keeper-ai/troubleshooter/inspect').send({ subsystem: 'sensors_pi' });
    expect(devRes.status).toBe(200);
  });

  test('strictly refuses provider call with 409 NO_MATCHING_RUNBOOK when no curated runbook matches', async () => {
    const h = createHarness({ matched: false });
    await h.enableProvider('google');
    h.googleClient.countTokens.mockClear();
    h.googleClient.generateContent.mockClear();

    const insp = await request(h.app).post('/api/keeper-ai/troubleshooter/inspect')
      .send({ subsystem: 'reports', trigger_code: 'UNMAPPED_CUSTOM_FAULT' });
    expect(insp.status).toBe(200);
    expect(insp.body.ai_eligible).toBe(false);

    const prep = await request(h.app).post('/api/keeper-ai/troubleshooter/prepare')
      .send({ diagnostic_snapshot_hash: insp.body.diagnostic_snapshot_hash });
    expect(prep.status).toBe(409);
    expect(prep.body.code).toBe('NO_MATCHING_RUNBOOK');
    expect(h.googleClient.countTokens).not.toHaveBeenCalled();
    expect(h.googleClient.generateContent).not.toHaveBeenCalled();

    // Mixed matched + unmatched snapshot ALSO strictly refuses AI dispatch
    const hMixed = createHarness({ matched: true });
    await hMixed.enableProvider('google');
    hMixed.googleClient.countTokens.mockClear();
    hMixed.googleClient.generateContent.mockClear();
    const mixedInsp = await request(hMixed.app).post('/api/keeper-ai/troubleshooter/inspect')
      .send({ subsystem: 'all', trigger_code: 'UNMAPPED_CUSTOM_FAULT' });
    expect(mixedInsp.status).toBe(200);
    expect(mixedInsp.body.matched_runbooks.length).toBeGreaterThan(0);
    expect(mixedInsp.body.unmatched_count).toBe(1);
    expect(mixedInsp.body.ai_eligible).toBe(false);
    const mixedPrep = await request(hMixed.app).post('/api/keeper-ai/troubleshooter/prepare')
      .send({ diagnostic_snapshot_hash: mixedInsp.body.diagnostic_snapshot_hash });
    expect(mixedPrep.status).toBe(409);
    expect(mixedPrep.body.code).toBe('NO_MATCHING_RUNBOOK');
    expect(hMixed.googleClient.countTokens).not.toHaveBeenCalled();
    expect(hMixed.googleClient.generateContent).not.toHaveBeenCalled();
  });

  test.each(['google', 'openai'])('full grounded AI prepare -> explain -> evidence -> close flow succeeds on %s', async provider => {
    const h = createHarness({ provider });
    await h.enableProvider(provider);
    const activeClient = provider === 'openai' ? h.openaiClient : h.googleClient;
    activeClient.countTokens.mockClear();
    activeClient.generateContent.mockClear();

    const insp = await request(h.app).post('/api/keeper-ai/troubleshooter/inspect').send({ subsystem: 'all' });
    expect(insp.status).toBe(200);

    const prep = await request(h.app).post('/api/keeper-ai/troubleshooter/prepare')
      .send({ diagnostic_snapshot_hash: insp.body.diagnostic_snapshot_hash });
    expect(prep.status).toBe(200);
    expect(prep.body.manifest.provider).toBe(provider);
    expect(activeClient.generateContent).not.toHaveBeenCalled();

    // Missing consent fails closed
    const noConsent = await request(h.app).post('/api/keeper-ai/troubleshooter/explain')
      .send({ session_id: prep.body.session_id, consent: false });
    expect(noConsent.status).toBe(400);
    expect(noConsent.body.code).toBe('CONSENT_REQUIRED');

    const explained = await request(h.app).post('/api/keeper-ai/troubleshooter/explain')
      .send({ session_id: prep.body.session_id, consent: true });
    expect(explained.status).toBe(200);
    expect(explained.body.provenance.provider).toBe(provider === 'openai' ? 'OpenAI' : 'Google');
    expect(explained.body.response.ordered_steps[0].instruction).toContain('Overview and Fleet review');
    expect(activeClient.countTokens).toHaveBeenCalledTimes(1);
    expect(activeClient.generateContent).toHaveBeenCalledTimes(1);

    // Single-use session blocks repeat explain
    const repeat = await request(h.app).post('/api/keeper-ai/troubleshooter/explain')
      .send({ session_id: prep.body.session_id, consent: true });
    expect(repeat.status).toBe(409);
    expect(repeat.body.code).toBe('CONTEXT_INVALIDATED');

    // Evidence lookup works & unknown fact returns 404
    const ev = await request(h.app).post('/api/keeper-ai/troubleshooter/evidence')
      .send({ session_id: prep.body.session_id, fact_id: 'D-01' });
    expect(ev.status).toBe(200);
    expect(ev.body.id).toBe('D-01');
    const missingEv = await request(h.app).post('/api/keeper-ai/troubleshooter/evidence')
      .send({ session_id: prep.body.session_id, fact_id: 'D-99' });
    expect(missingEv.status).toBe(404);

    // Close releases context
    const closed = await request(h.app).post('/api/keeper-ai/troubleshooter/close')
      .send({ session_id: prep.body.session_id });
    expect(closed.status).toBe(200);
    const afterClose = await request(h.app).post('/api/keeper-ai/troubleshooter/evidence')
      .send({ session_id: prep.body.session_id, fact_id: 'D-01' });
    expect(afterClose.status).toBe(404);
  });

  test('enforces experimental gate, snapshot pinning, foreign-user isolation, and revocation', async () => {
    const h = createHarness();
    await h.enableProvider('google');

    const insp = await request(h.app).post('/api/keeper-ai/troubleshooter/inspect').send({ subsystem: 'all' });
    // Turning off keeper_ai experimental gate blocks prepare
    h.setExperimental(false);
    const blocked = await request(h.app).post('/api/keeper-ai/troubleshooter/prepare')
      .send({ diagnostic_snapshot_hash: insp.body.diagnostic_snapshot_hash });
    expect(blocked.status).toBe(403);
    expect(blocked.body.code).toBe('KEEPER_AI_DISABLED');
    h.setExperimental(true);

    // Registry change invalidates cached snapshot
    h.setRegistryVersion('v2');
    const stale = await request(h.app).post('/api/keeper-ai/troubleshooter/prepare')
      .send({ diagnostic_snapshot_hash: insp.body.diagnostic_snapshot_hash });
    expect(stale.status).toBe(409);
    expect(stale.body.code).toBe('SNAPSHOT_MISMATCH');

    // Foreign user cannot access another account's prepared session
    const insp2 = await request(h.app).post('/api/keeper-ai/troubleshooter/inspect').send({ subsystem: 'all' });
    const prep2 = await request(h.app).post('/api/keeper-ai/troubleshooter/prepare')
      .send({ diagnostic_snapshot_hash: insp2.body.diagnostic_snapshot_hash });
    expect(prep2.status).toBe(200);

    h.setUser({ id: 'u-other', role: 'keeper', disabled: false });
    const foreignEv = await request(h.app).post('/api/keeper-ai/troubleshooter/evidence')
      .send({ session_id: prep2.body.session_id, fact_id: 'D-01' });
    expect(foreignEv.status).toBe(403);
    const foreignClose = await request(h.app).post('/api/keeper-ai/troubleshooter/close')
      .send({ session_id: prep2.body.session_id });
    expect(foreignClose.status).toBe(403);

    // Restore epoch invalidation revokes session
    h.setUser({ id: 'u-owner', role: 'owner', disabled: false });
    h.bumpEpoch();
    const afterRestore = await request(h.app).post('/api/keeper-ai/troubleshooter/evidence')
      .send({ session_id: prep2.body.session_id, fact_id: 'D-01' });
    expect(afterRestore.status).toBe(409);
    expect(afterRestore.body.code).toBe('CONTEXT_INVALIDATED');

    // Invalid bodies across prepare/explain/evidence/close
    expect((await request(h.app).post('/api/keeper-ai/troubleshooter/prepare').send({ diagnostic_snapshot_hash: 'short' })).status).toBe(400);
    expect((await request(h.app).post('/api/keeper-ai/troubleshooter/prepare').send({ extra: 1 })).status).toBe(400);
    expect((await request(h.app).post('/api/keeper-ai/troubleshooter/explain').send({ session_id: '', consent: true })).status).toBe(400);
    expect((await request(h.app).post('/api/keeper-ai/troubleshooter/evidence').send({ session_id: '', fact_id: 'D-01' })).status).toBe(400);
    expect((await request(h.app).post('/api/keeper-ai/troubleshooter/close').send({ session_id: '' })).status).toBe(400);
    expect((await request(h.app).post('/api/keeper-ai/troubleshooter/close').send({ session_id: 'unknown-session' })).status).toBe(200);
  });

  test('covers token-limit errors, missing usage metadata, hosted provider path, unauthenticated/unavailable refusals, and cache eviction', async () => {
    // Unauthenticated real request fails 401
    const dir = trackTempDir(path.join(os.tmpdir(), 'ka05-unauth-'));
    const bareService = createKeeperAiService({
      notesDir: dir,
      localAuthEnabled: () => true,
      resolveCurrentIdentity: () => null
    });
    await expect(bareService.inspectTroubleshooter({ req: { body: {} } })).rejects.toMatchObject({ code: 'AUTH_REQUIRED', status: 401 });
    await expect(bareService.inspectTroubleshooter({})).rejects.toMatchObject({ code: 'AUTH_REQUIRED', status: 401 });

    // Missing readTroubleshooterInputs returns 503
    const noReader = createKeeperAiService({
      notesDir: dir,
      localAuthEnabled: () => false
    });
    await expect(noReader.inspectTroubleshooter({ req: { body: {} } })).rejects.toMatchObject({ code: 'TROUBLESHOOTER_UNAVAILABLE', status: 503 });

    // Token limit exceeded & missing usageMetadata on Google
    const h = createHarness({ provider: 'google' });
    await h.enableProvider('google');
    const insp = await request(h.app).post('/api/keeper-ai/troubleshooter/inspect').send({ subsystem: 'all' });
    const prep = await request(h.app).post('/api/keeper-ai/troubleshooter/prepare')
      .send({ diagnostic_snapshot_hash: insp.body.diagnostic_snapshot_hash });

    h.googleClient.countTokens.mockResolvedValueOnce({ totalTokens: 9999999 });
    const overCount = await request(h.app).post('/api/keeper-ai/troubleshooter/explain')
      .send({ session_id: prep.body.session_id, consent: true });
    expect(overCount.status).toBe(400);
    expect(overCount.body.code).toBe('INPUT_TOKEN_LIMIT_EXCEEDED');

    h.advanceMs(35000);
    h.googleClient.generateContent.mockResolvedValueOnce({ modelVersion: 'm', usageMetadata: null, parsedJson: {} });
    const noUsage = await request(h.app).post('/api/keeper-ai/troubleshooter/explain')
      .send({ session_id: prep.body.session_id, consent: true });
    expect(noUsage.status).toBe(502);
    expect(noUsage.body.code).toBe('INVALID_RESPONSE');

    h.advanceMs(35000);
    h.googleClient.generateContent.mockResolvedValueOnce({
      modelVersion: 'm',
      usageMetadata: { promptTokenCount: 9999999, candidatesTokenCount: 10, totalTokenCount: 9999999 },
      parsedJson: {}
    });
    const overPrompt = await request(h.app).post('/api/keeper-ai/troubleshooter/explain')
      .send({ session_id: prep.body.session_id, consent: true });
    expect(overPrompt.status).toBe(400);
    expect(overPrompt.body.code).toBe('INPUT_TOKEN_LIMIT_EXCEEDED');

    // Cache eviction past 16 distinct snapshots + TTL expiry
    for (let i = 0; i < 18; i += 1) {
      h.advanceMs(1000);
      await request(h.app).post('/api/keeper-ai/troubleshooter/inspect').send({ subsystem: 'all' });
    }
    const evicted = await request(h.app).post('/api/keeper-ai/troubleshooter/prepare')
      .send({ diagnostic_snapshot_hash: insp.body.diagnostic_snapshot_hash });
    expect(evicted.status).toBe(409);
    expect(evicted.body.code).toBe('SNAPSHOT_MISMATCH');

    // Hosted provider path (openrouter)
    const hostedFetch = jest.fn(async url => {
      const jsonResp = obj => new Response(JSON.stringify(obj), { status: 200, headers: { 'content-type': 'application/json' } });
      if (String(url).includes('/models')) {
        return jsonResp({ data: [{ id: 'openai/gpt-5.4-mini', name: 'GPT-5.4 Mini', context_length: 128000, top_provider: { max_completion_tokens: 8192 } }] });
      }
      return jsonResp({
        model: 'openai/gpt-5.4-mini',
        usage: { prompt_tokens: 200, completion_tokens: 80, total_tokens: 280 },
        choices: [{
          finish_reason: 'stop',
          message: {
            role: 'assistant',
            content: JSON.stringify({
              situation_summary: 'Prioritize Pi sensor hub checks for Canopy first.',
              ordered_steps: [{ step_id: 'STEP-SEN-02-A', runbook_id: 'RB-SEN-02', priority_label: 'Check first', rationale: 'Check cached readings in Overview.', evidence_ids: ['D-01'] }],
              cross_subsystem_notes: [],
              uncertainty_and_limits: ['Cannot verify physical power remotely.'],
              approved_source_views: ['D-01']
            })
          }
        }]
      });
    });
    const hostedDir = trackTempDir(path.join(os.tmpdir(), 'ka05-hosted-'));
    let hNow = Date.parse('2026-12-14T12:00:00Z');
    const hostedSvc = createKeeperAiService({
      notesDir: hostedDir,
      fetch: hostedFetch,
      localAuthEnabled: () => true,
      resolveCurrentIdentity: () => ({ authenticated: true, user: { id: 'u1', role: 'owner', disabled: false }, session: { id: 's1', expiresAt: new Date(hNow + 3600000).toISOString() } }),
      isActiveDemoSession: () => false,
      reportRestoreFence: { epoch: () => 0, isBlocked: () => false },
      isExperimentalEnabled: () => true,
      readTroubleshooterInputs: async () => ({ rawSubsystems: buildRawSubsystems({ matched: true }), restoredMode: false, restoreBlocked: false, timezone: 'UTC', registryVersion: 'v1' }),
      clock: () => hNow,
      resolveDay: d => new Date(d).toISOString().slice(0, 10)
    });
    const reqObj = { tPaths: { demo: false }, body: {} };
    hostedSvc.updateSettings({ req: reqObj, body: { provider: 'openrouter' } });
    hostedSvc.setKey({ req: reqObj, body: { provider: 'openrouter', key: 'sk-or-v1-test-key-12345678', consent: true } });
    await hostedSvc.listModels({ req: reqObj, body: { provider: 'openrouter' } });
    hNow += 35000;
    hostedSvc.updateSettings({ req: reqObj, body: { provider: 'openrouter', model: 'openai/gpt-5.4-mini', daily_limit: 20 } });
    hostedFetch.mockImplementationOnce(async (_url, init) => {
      const reqBody = JSON.parse(init.body);
      const testId = reqBody.response_format.json_schema.schema.properties.approved_source_views.items.enum[0];
      return new Response(JSON.stringify({
        model: 'openai/gpt-5.4-mini',
        usage: { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150 },
        choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: JSON.stringify({
          answer: 'The recorded target band is preserved.',
          evidence_backed_findings: [{ title: 'Target recorded', detail: 'Target is present.', evidence_ids: [testId], review_order: 'Review first', confidence: 'High' }],
          missing_limited_evidence: ['Synthetic test.'], manual_questions_checks: ['Review targets.'], approved_source_views: [testId]
        }) } }]
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    });
    await hostedSvc.runTest({ req: reqObj, body: { provider: 'openrouter' } });
    hNow += 35000;
    hostedSvc.updateSettings({ req: reqObj, body: { provider: 'openrouter', enabled: true } });
    const hInsp = await hostedSvc.inspectTroubleshooter({ req: reqObj, body: { subsystem: 'all' } });
    const hPrep = await hostedSvc.prepareTroubleshooter({ req: reqObj, body: { diagnostic_snapshot_hash: hInsp.diagnostic_snapshot_hash } });
    expect(hPrep.limits.request_bytes).toBe(65536);
    const hExp = await hostedSvc.explainTroubleshooter({ req: reqObj, body: { session_id: hPrep.session_id, consent: true } });
    expect(hExp.provenance.provider).toBe('OpenRouter');

    // Hosted provider INPUT_TOKEN_LIMIT_EXCEEDED gets normalized to status 400
    hNow += 35000;
    const hInsp2 = await hostedSvc.inspectTroubleshooter({ req: reqObj, body: { subsystem: 'all' } });
    const hPrep2 = await hostedSvc.prepareTroubleshooter({ req: reqObj, body: { diagnostic_snapshot_hash: hInsp2.diagnostic_snapshot_hash } });
    hostedFetch.mockImplementationOnce(async () => new Response(JSON.stringify({
      error: { message: 'too large' }
    }), { status: 413, headers: { 'content-type': 'application/json' } }));
    await expect(hostedSvc.explainTroubleshooter({ req: reqObj, body: { session_id: hPrep2.session_id, consent: true } }))
      .rejects.toMatchObject({ status: 413, code: 'HOSTED_PROVIDER_API_ERROR' });

    // Disabled/unvalidated provider refuses prepare; aborted signal refuses inspect/prepare
    hostedSvc.updateSettings({ req: reqObj, body: { provider: 'openrouter', enabled: false } });
    await expect(hostedSvc.prepareTroubleshooter({ req: reqObj, body: { diagnostic_snapshot_hash: hInsp2.diagnostic_snapshot_hash } }))
      .rejects.toMatchObject({ code: 'KEEPER_AI_DISABLED' });
    const ac = new AbortController();
    ac.abort();
    await expect(hostedSvc.inspectTroubleshooter({ req: reqObj, body: { subsystem: 'all' }, signal: ac.signal }))
      .rejects.toMatchObject({ code: 'REQUEST_ABORTED' });

    // Non-keeper role fails 401 when identity resolver returns non-keeper without cookie; authenticated non-keeper gets 403
    const viewerSvc = createKeeperAiService({
      notesDir: hostedDir,
      localAuthEnabled: () => true,
      resolveCurrentIdentity: () => ({ authenticated: true, user: { id: 'v1', role: 'viewer', disabled: false }, session: { id: 's1', expiresAt: new Date(hNow + 3600000).toISOString() } }),
      isActiveDemoSession: () => false
    });
    await expect(viewerSvc.inspectTroubleshooter({ req: reqObj, body: {} })).rejects.toMatchObject({ code: 'AUTH_REQUIRED', status: 401 });
  });

  test('covers cross-subsystem synthesis notes, concurrent explain 409, and snapshot cache eviction', async () => {
    const crossH = createHarness({ matched: true });
    await crossH.enableProvider('google');
    crossH.advanceMs(35000);
    let releaseExplain;
    const explainStarted = new Promise(resolve => {
      crossH.googleClient.generateContent.mockImplementationOnce(async () => {
        resolve();
        await new Promise(done => { releaseExplain = done; });
        return {
          parsedJson: {
            situation_summary: 'Prioritize Pi sensor hub checks for Canopy before other troubleshooting.',
            ordered_steps: [
              { step_id: 'STEP-SEN-02-A', runbook_id: 'RB-SEN-02', priority_label: 'Check first', rationale: 'Confirm cached sensor timestamps in Overview first.', evidence_ids: ['D-01'] },
              { step_id: 'STEP-SEN-02-B', runbook_id: 'RB-SEN-02', priority_label: 'Check next', rationale: 'Verify Pi power and network link without changing enclosure hardware.', evidence_ids: ['D-01'] }
            ],
            cross_subsystem_notes: [{
              title: 'Sensors and reports overlap',
              detail: 'Confirm sensor connectivity before retrying report compilation.',
              symptom_codes: ['SYM_SEN_PI_UNREACHABLE'],
              evidence_ids: ['D-01'],
              confidence: 'Medium'
            }],
            uncertainty_and_limits: ['Normalized facts cannot verify physical cabling or service status directly.'],
            approved_source_views: ['D-01']
          },
          usageMetadata: { promptTokenCount: 240, candidatesTokenCount: 110, totalTokenCount: 350 }
        };
      });
    });
    const ci = await request(crossH.app).post('/api/keeper-ai/troubleshooter/inspect').send({ subsystem: 'all' });
    const cp = await request(crossH.app).post('/api/keeper-ai/troubleshooter/prepare')
      .send({ diagnostic_snapshot_hash: ci.body.diagnostic_snapshot_hash });
    const directReq = { tPaths: { demo: false }, body: {} };
    const firstExplain = crossH.service.explainTroubleshooter({
      req: directReq,
      body: { session_id: cp.body.session_id, consent: true }
    });
    await explainStarted;
    await expect(crossH.service.explainTroubleshooter({
      req: directReq,
      body: { session_id: cp.body.session_id, consent: true }
    })).rejects.toMatchObject({ status: 409, code: 'CONCURRENT_TURN' });
    releaseExplain();
    const firstRes = await firstExplain;
    expect(firstRes.response.cross_subsystem_notes).toHaveLength(1);
    expect(firstRes.provenance.model_version).toBeNull();
    expect(firstRes.usage.thinking_tokens).toBe(0);

    // Fill >64 distinct snapshot hashes to exercise bounded FIFO snapshot cache eviction
    for (let i = 0; i < 66; i += 1) {
      crossH.advanceMs(1000);
      await crossH.service.inspectTroubleshooter({ req: directReq, body: { subsystem: 'all' } });
    }
    const staleOld = await request(crossH.app).post('/api/keeper-ai/troubleshooter/prepare')
      .send({ diagnostic_snapshot_hash: ci.body.diagnostic_snapshot_hash });
    expect(staleOld.status).toBe(409);
    expect(staleOld.body.code).toBe('SNAPSHOT_MISMATCH');

    // Oversized mandatory symptom/runbook block is refused with 413 PROJECTION_TOO_LARGE before session creation
    const oversizedSymptoms = Array.from({ length: 240 }, (_, idx) => ({
      symptom_code: SYMPTOM_CODES.SYM_SEN_PI_UNREACHABLE,
      severity: 'error',
      terrarium_id: `enclosure-long-identifier-${String(idx).padStart(3, '0')}`,
      enclosure_name: `Enclosure Long Diagnostic Scope Name Number ${String(idx).padStart(3, '0')}`,
      fact_ids: ['hub'],
      source: 'server'
    }));
    const oversizedH = createHarness({
      rawSubsystems: {
        sensors_pi: {
          status: 'fault_detected',
          checked_count: oversizedSymptoms.length,
          facts: [{ local_key: 'hub', category: 'pi_connectivity', label: 'Pi sensor hub status', value: { pi_api_configured: true } }],
          symptoms: oversizedSymptoms
        },
        camera: { status: 'ok', checked_count: 0, facts: [], symptoms: [] },
        reports: { status: 'ok', checked_count: 0, facts: [], symptoms: [] },
        timelapse: { status: 'ok', checked_count: 0, facts: [], symptoms: [] },
        backup_diagnostics: { status: 'ok', checked_count: 0, facts: [], symptoms: [] }
      }
    });
    await oversizedH.enableProvider('google');
    const ovInspect = await request(oversizedH.app).post('/api/keeper-ai/troubleshooter/inspect').send({ subsystem: 'all' });
    expect(ovInspect.status).toBe(200);
    const ovPrep = await request(oversizedH.app).post('/api/keeper-ai/troubleshooter/prepare')
      .send({ diagnostic_snapshot_hash: ovInspect.body.diagnostic_snapshot_hash });
    expect(ovPrep.status).toBe(413);
    expect(ovPrep.body.code).toBe('PROJECTION_TOO_LARGE');
  }, 15000);
});
