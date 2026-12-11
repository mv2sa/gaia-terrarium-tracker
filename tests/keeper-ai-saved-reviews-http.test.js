'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const request = require('supertest');
const { createKeeperAiService } = require('../lib/services/keeper-ai');
const { createKeeperAiRouter } = require('../routes/keeper-ai');
const { decideWithKeeperAiPolicies } = require('../lib/keeper-ai/authorization-policy');
const { buildReportProjection } = require('../lib/keeper-ai/report-projection');
const { RETENTION_MS } = require('../lib/keeper-ai/artifact-io');

const VALID_KEY = 'AIzaSyTESTKEYVALUE0123456789ABCDEF';
const MODEL_ID = 'gemini-4-argon';
const MODEL_NAME = 'Gemini 4 Argon';

function buildHttpFixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ka03-saved-http-'));
  let now = Date.parse('2026-12-05T13:00:00.000Z');
  let experimentalOn = true;
  let localAuthOn = true;
  const savedAt = '2026-12-05T12:00:00.000Z';
  const scope = { id: 'canopy', kind: 'enclosure', name: 'Canopy' };
  const owner = { id: 'owner-1', role: 'owner', status: 'active' };
  const keeperA = { id: 'keeper-a', role: 'keeper', status: 'active' };
  const keeperB = { id: 'keeper-b', role: 'keeper', status: 'active' };
  const users = { owner, keeperA, keeperB };

  let currentReport = {
    scope,
    period: { startDate: '2026-11-28', endDate: '2026-12-04', timezone: 'Etc/UTC', instantIso: savedAt, finalDatePartial: false },
    temperature_unit: 'c',
    sections: [{ key: 'targets', label: 'Configured targets', state: 'included', records: [{ temperature_day: { min_c: 24, max_c: 28 }, source: 'manual' }] }]
  };

  const diagnosticService = {
    getLatestReportProjection: jest.fn(async (_tPaths, scopeId, opts) => ({
      status: 'saved',
      scope: { id: scopeId, kind: 'enclosure' },
      saved_at: savedAt,
      projection: buildReportProjection({ report: currentReport, savedAt, includeNotes: opts.includeNotes, model: opts.model })
    }))
  };

  const googleClient = {
    listModels: jest.fn(async (_key, opts) => {
      opts.beforeRequest?.();
      return { models: [{ id: MODEL_ID, name: MODEL_NAME, input_token_limit: 32000, output_token_limit: 8192 }] };
    }),
    countTokens: jest.fn(async opts => {
      opts.beforeRequest?.();
      return { totalTokens: 120 };
    }),
    generateContent: jest.fn(async opts => {
      opts.beforeRequest?.();
      return {
        parsedJson: {
          answer: 'The recorded day target range is {{q:ev_targets_1:1}}-{{q:ev_targets_1:2}}.',
          evidence_backed_findings: [{
            title: 'Configured day target',
            detail: 'Saved day target spans {{q:ev_targets_1:1}} to {{q:ev_targets_1:2}}.',
            evidence_ids: ['ev_targets_1'],
            review_order: 'Review first',
            confidence: 'High'
          }],
          missing_limited_evidence: ['No sensor readings included in this minimal fixture.'],
          manual_questions_checks: ['Compare readings against saved targets.'],
          approved_source_views: ['ev_targets_1']
        },
        modelVersion: MODEL_ID,
        usageMetadata: { promptTokenCount: 120, candidatesTokenCount: 60, thoughtsTokenCount: 10, totalTokenCount: 190 }
      };
    })
  };

  const service = createKeeperAiService({
    notesDir: dir,
    diagnosticService,
    reportRestoreFence: { epoch: () => 0, isBlocked: () => false },
    localAuthEnabled: () => localAuthOn,
    resolveCurrentIdentity: req => req.auth ? { authenticated: true, user: req.auth.user, session: req.auth.session } : null,
    resolveCurrentScope: req => {
      const id = req.query?.terrarium;
      if (id !== scope.id || req.tPaths?.demo) return null;
      return { canonicalTerrariumId: scope.id, workspaceKey: dir, isDemo: false, tPaths: { terrarium: scope }, kind: scope.kind, name: scope.name };
    },
    isActiveDemoSession: req => req.headers?.['x-demo'] === '1',
    isExperimentalEnabled: () => experimentalOn,
    listWeeklyScopes: () => [scope],
    pathsForScope: id => (id === scope.id ? { terrarium: scope, demo: false } : null),
    resolveWeeklyScope: (_paths, id) => (id === scope.id ? scope : null),
    googleClient,
    fs, path, crypto, clock: () => now
  });

  const app = express();
  app.use(express.json());
  app.use((req, res, next) => {
    const actor = req.headers['x-actor'];
    const isDemo = req.headers['x-demo'] === '1';
    if (actor && users[actor]) {
      req.auth = { user: users[actor], session: { id: `s-${actor}`, expiresAt: '2028-01-01T00:00:00.000Z' } };
    }
    req.tPaths = isDemo ? { demo: true } : { terrarium: scope, terrariumId: scope.id, demo: false };
    const decision = decideWithKeeperAiPolicies({
      user: req.auth?.user,
      method: req.method,
      path: req.path,
      localAuthEnabled: localAuthOn,
      isDemoScope: isDemo
    });
    if (!decision.allowed) return res.status(decision.status).json(decision.payload);
    next();
  });
  app.use(createKeeperAiRouter({ service }));

  async function enableAi(dailyLimit = 40) {
    await request(app).put('/api/keeper-ai/key').set('x-actor', 'owner').send({ key: VALID_KEY, consent: true }).expect(200);
    await request(app).post('/api/keeper-ai/models').set('x-actor', 'owner').send({}).expect(200);
    now += 35000;
    await request(app).put('/api/keeper-ai/settings').set('x-actor', 'owner').send({ model: MODEL_ID, daily_limit: dailyLimit }).expect(200);
    await request(app).post('/api/keeper-ai/test').set('x-actor', 'owner').send({}).expect(200);
    now += 35000;
    await request(app).put('/api/keeper-ai/settings').set('x-actor', 'owner').send({ enabled: true }).expect(200);
  }

  return {
    app, dir, scope, savedAt, service,
    enableAi,
    advanceNow: ms => { now += ms; },
    setExperimental: v => { experimentalOn = v; },
    setLocalAuth: v => { localAuthOn = v; },
    replaceLatestReport: () => { currentReport = { ...currentReport, sections: [] }; },
    cleanup: () => fs.rmSync(dir, { recursive: true, force: true })
  };
}

describe('KA-03 saved on-demand reviews HTTP contract', () => {
  test('saves one selected answer, enforces exact account ownership, survives key deletion/experiment off/report change, and blocks Demo/disabled auth', async () => {
    const h = buildHttpFixture();
    try {
      await h.enableAi();
      const prepared = await request(h.app)
        .post(`/api/keeper-ai/reviews/prepare?terrarium=${h.scope.id}`)
        .set('x-actor', 'keeperA')
        .send({ saved_at: h.savedAt, question: 'Explain configured targets.', include_notes: false })
        .expect(200);

      const turn = await request(h.app)
        .post(`/api/keeper-ai/reviews/${prepared.body.review_id}/turn?terrarium=${h.scope.id}`)
        .set('x-actor', 'keeperA')
        .send({ question: 'Explain configured targets.', consent: true })
        .expect(200);
      expect(turn.body.turn_index).toBe(0);

      // Owner CANNOT save keeperA's ephemeral review turn (no Owner bypass).
      await request(h.app)
        .post(`/api/keeper-ai/reviews/${prepared.body.review_id}/save?terrarium=${h.scope.id}`)
        .set('x-actor', 'owner')
        .send({ turn_index: 0 })
        .expect(403);

      // Missing turn index returns 404.
      await request(h.app)
        .post(`/api/keeper-ai/reviews/${prepared.body.review_id}/save?terrarium=${h.scope.id}`)
        .set('x-actor', 'keeperA')
        .send({ turn_index: 9 })
        .expect(404);

      // KeeperA saves turn 0; duplicate save is idempotent.
      const saved = await request(h.app)
        .post(`/api/keeper-ai/reviews/${prepared.body.review_id}/save?terrarium=${h.scope.id}`)
        .set('x-actor', 'keeperA')
        .send({ turn_index: 0 })
        .expect(200);
      expect(saved.body).toMatchObject({ saved: true, already_saved: false, count: 1, max_saved: 12 });

      const dup = await request(h.app)
        .post(`/api/keeper-ai/reviews/${prepared.body.review_id}/save?terrarium=${h.scope.id}`)
        .set('x-actor', 'keeperA')
        .send({ turn_index: 0 })
        .expect(200);
      expect(dup.body).toMatchObject({ saved: true, already_saved: true, save_id: saved.body.save_id, count: 1 });

      // Delete provider key, turn experiment Off, and replace latest.json -> saved review & frozen evidence stay readable by another Keeper!
      await request(h.app).delete('/api/keeper-ai/key').set('x-actor', 'owner').expect(200);
      h.setExperimental(false);
      h.replaceLatestReport();

      const listed = await request(h.app)
        .get(`/api/keeper-ai/saved-reviews?terrarium=${h.scope.id}`)
        .set('x-actor', 'keeperB')
        .expect(200);
      expect(listed.body.count).toBe(1);
      expect(listed.body.reviews[0].save_id).toBe(saved.body.save_id);

      const detail = await request(h.app)
        .get(`/api/keeper-ai/saved-reviews/${saved.body.save_id}?terrarium=${h.scope.id}`)
        .set('x-actor', 'keeperB')
        .expect(200);
      expect(detail.body.response.answer).toContain('24C');

      const evidence = await request(h.app)
        .get(`/api/keeper-ai/saved-reviews/${saved.body.save_id}/evidence/ev_targets_1?terrarium=${h.scope.id}`)
        .set('x-actor', 'keeperB')
        .expect(200);
      expect(evidence.body.id).toBe('ev_targets_1');

      // No early delete endpoint exists (unknown route fails closed with 403).
      await request(h.app)
        .delete(`/api/keeper-ai/saved-reviews/${saved.body.save_id}?terrarium=${h.scope.id}`)
        .set('x-actor', 'owner')
        .expect(403);

      // Demo scope and disabled Local Auth are forbidden.
      await request(h.app)
        .get(`/api/keeper-ai/saved-reviews?terrarium=${h.scope.id}`)
        .set('x-demo', '1')
        .expect(403);
      h.setLocalAuth(false);
      await request(h.app)
        .get(`/api/keeper-ai/saved-reviews?terrarium=${h.scope.id}`)
        .set('x-actor', 'owner')
        .expect(403);
    } finally { h.cleanup(); }
  });

  test('13th saved review returns 409 SAVED_REVIEW_LIMIT_REACHED with earliest_expiry_at until 12-week expiry', async () => {
    const h = buildHttpFixture();
    try {
      await h.enableAi(100);
      const prepared = await request(h.app)
        .post(`/api/keeper-ai/reviews/prepare?terrarium=${h.scope.id}`)
        .set('x-actor', 'owner')
        .send({ saved_at: h.savedAt, question: 'Explain configured targets.', include_notes: false })
        .expect(200);

      for (let i = 0; i < 13; i++) {
        h.advanceNow(35000);
        await request(h.app)
          .post(`/api/keeper-ai/reviews/${prepared.body.review_id}/turn?terrarium=${h.scope.id}`)
          .set('x-actor', 'owner')
          .send({ question: i === 0 ? 'Explain configured targets.' : `Follow-up ${i}`, consent: true })
          .expect(200);
        const saveRes = await request(h.app)
          .post(`/api/keeper-ai/reviews/${prepared.body.review_id}/save?terrarium=${h.scope.id}`)
          .set('x-actor', 'owner')
          .send({ turn_index: i });
        if (i < 12) {
          expect(saveRes.status).toBe(200);
          expect(saveRes.body.count).toBe(i + 1);
        } else {
          expect(saveRes.status).toBe(409);
          expect(saveRes.body.code).toBe('SAVED_REVIEW_LIMIT_REACHED');
          expect(Number.isFinite(Date.parse(saveRes.body.earliest_expiry_at))).toBe(true);
        }
      }
      // After 12 weeks from generation, list becomes empty cleanly.
      h.advanceNow(RETENTION_MS + 10000);
      const afterExpiry = await request(h.app)
        .get(`/api/keeper-ai/saved-reviews?terrarium=${h.scope.id}`)
        .set('x-actor', 'owner')
        .expect(200);
      expect(afterExpiry.body.count).toBe(0);

      // Exercise weekly HTTP routes through router (summary, scope GET/PUT, enrichment 404, retry validation).
      await request(h.app).get('/api/keeper-ai/weekly/summary').set('x-actor', 'keeperA').expect(200);
      const scopeGet = await request(h.app).get(`/api/keeper-ai/weekly/scope?terrarium=${h.scope.id}`).set('x-actor', 'keeperA').expect(200);
      await request(h.app).put(`/api/keeper-ai/weekly/scope?terrarium=${h.scope.id}`).set('x-actor', 'owner')
        .send({
          enabled: true, confirm_enrichment: true,
          expected_provider: 'google', expected_connection: null,
          expected_consent_revision: scopeGet.body.policy.consent_revision,
          expected_scope_kind: scopeGet.body.scope.kind,
          expected_provider_config_epoch: scopeGet.body.provider_config_epoch
        }).expect(200);
      // Stale provider or consent revision fails closed with 409 CONSENT_STALE.
      await request(h.app).put(`/api/keeper-ai/weekly/scope?terrarium=${h.scope.id}`).set('x-actor', 'owner')
        .send({
          include_notes: true, confirm_notes: true,
          expected_provider: 'openai', expected_connection: null, expected_consent_revision: 1,
          expected_scope_kind: 'enclosure', expected_provider_config_epoch: scopeGet.body.provider_config_epoch
        })
        .expect(409)
        .then(res => expect(res.body.code).toBe('CONSENT_STALE'));
      await request(h.app).put(`/api/keeper-ai/weekly/scope?terrarium=${h.scope.id}`).set('x-actor', 'keeperA')
        .send({ enabled: false }).expect(403);
      await request(h.app).get(`/api/keeper-ai/weekly/enrichments/weekly-enclosure-2026-12-05-1796475600000?terrarium=${h.scope.id}`)
        .set('x-actor', 'keeperA').expect(404);
      await request(h.app).get(`/api/keeper-ai/weekly/enrichments/weekly-enclosure-2026-12-05-1796475600000/evidence/ev_1?terrarium=${h.scope.id}`)
        .set('x-actor', 'keeperA').expect(404);
      await request(h.app).post(`/api/keeper-ai/weekly/retry?terrarium=${h.scope.id}`)
        .set('x-actor', 'keeperA').send({ revision_id: 'weekly-enclosure-2026-12-05-1796475600000', consent: false, expected_consent_revision: 1 }).expect(400);
    } finally { h.cleanup(); }
  });

  test('legacy registered demo-* scope passes through real terrariumScopingMiddleware when Demo session is inactive, while active Demo is denied', async () => {
    const { createTerrariumScopingMiddleware } = require('../lib/middleware/terrarium-scoping');
    const { createExperimentalFeaturesRouter } = require('../routes/experimental-features');
    const { createExperimentalFeaturesService } = require('../lib/services/experimental-features');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ka03-legacy-demo-'));
    try {
      let activeDemoSession = false;
      const legacyScope = { id: 'demo-legacy-1', name: 'Legacy Demo', role: 'enclosure' };
      const app = express();
      app.use(express.json());
      const scoping = createTerrariumScopingMiddleware({
        explicitTerrariumId: req => req.query?.terrarium || null,
        invalidTerrariumId: Symbol('invalid'),
        getTerrariumPaths: id => (id === legacyScope.id ? { terrarium: legacyScope, terrariumId: legacyScope.id, demo: false } : null),
        rejectUnresolvedTerrariumScope: () => false,
        isTerrariumScopedRequestPath: () => true,
        isDemoTerrariumId: id => typeof id === 'string' && id.startsWith('demo-'),
        resolveDemoScope: (_req, res) => { res.status(403).json({ code: 'DEMO_BLOCKED' }); return null; },
        resolveActiveDemoScope: () => ({ active: activeDemoSession, handled: false, tPaths: activeDemoSession ? { demo: true } : null })
      });
      app.use(scoping);
      app.get('/api/keeper-ai/weekly/scope', (req, res) => res.json({ id: req.tPaths?.terrarium?.id, demo: req.tPaths?.demo }));
      app.get('/api/keeper-ai/saved-reviews', (req, res) => res.json({ id: req.tPaths?.terrarium?.id, demo: req.tPaths?.demo }));
      const flagCalls = [];
      const expService = createExperimentalFeaturesService({ fs, path, notesDir: dir });
      app.use(createExperimentalFeaturesRouter({ service: expService, onKeeperAiFlagChanged: enabled => flagCalls.push(enabled) }));

      // Real legacy demo-* with workspace=registered and inactive Demo session resolves to registered scope!
      await request(app).get('/api/keeper-ai/weekly/scope?terrarium=demo-legacy-1&workspace=registered')
        .expect(200, { id: 'demo-legacy-1', demo: false });
      await request(app).get('/api/keeper-ai/saved-reviews?terrarium=demo-legacy-1&workspace=registered')
        .expect(200, { id: 'demo-legacy-1', demo: false });

      // Unknown demo-* even with workspace=registered returns 404.
      await request(app).get('/api/keeper-ai/weekly/scope?terrarium=demo-unknown&workspace=registered')
        .expect(404);

      // Active Demo session denies workspace=registered and routes through Demo denial!
      activeDemoSession = true;
      await request(app).get('/api/keeper-ai/weekly/scope?terrarium=demo-legacy-1&workspace=registered')
        .expect(403, { code: 'DEMO_BLOCKED' });

      // PUT /api/experimental-features directly notifies keeper_ai flag changes without post-mount ordering loss.
      await request(app).put('/api/experimental-features').send({ feature: 'keeper_ai', enabled: true }).expect(200);
      await request(app).put('/api/experimental-features').send({ feature: 'keeper_ai', enabled: false }).expect(200);
      expect(flagCalls).toEqual([true, false]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('completed turns store cited IDs rather than cloned evidence and count receipt bytes against review context memory budget', async () => {
    const { createReviewContextStore } = require('../lib/keeper-ai/review-context-store');
    const store = createReviewContextStore({ maxBytes: 2500 });
    const created = store.createContext({
      terrariumId: 'canopy', workspaceKey: 'ws', accountId: 'owner-1', savedAt: '2026-12-05T12:00:00.000Z',
      snapshotId: 'snap-1', restoreEpoch: 0, keyRevision: 'kr-1', model: MODEL_ID,
      preparedQuestion: 'Check', manifest: { scope_name: 'Canopy' },
      evidenceMap: new Map([['e1', { id: 'e1', label: 'L', value: { mean: 24 }, section: 'S' }]]),
      projectionText: 'x'.repeat(200)
    });
    const bigReceipt = 'r'.repeat(3000);
    expect(() => store.assertCanAppendHistory(created.context, [{ role: 'model', text: '{}' }], bigReceipt.length * 2))
      .toThrow(expect.objectContaining({ code: 'CAPACITY_EXCEEDED', status: 503 }));
    const bytesBefore = created.context.bytes;
    created.context.completed_turns = [{ turn_index: 0, question: 'Q', cited_evidence_ids: ['e1'] }];
    store.updateContextBytes(created.context);
    expect(created.context.bytes).toBeGreaterThan(bytesBefore);
    store.deleteContext(created.reviewId);
    expect(created.context.completed_turns).toEqual([]);
  });

  test('evidence-turn covers hosted path, missing citation, token ceilings, and invalid usageMetadata', async () => {
    const { executeEvidenceTurn, extractCitedEvidence } = require('../lib/keeper-ai/evidence-turn');
    expect(() => extractCitedEvidence({
      evidence_backed_findings: [{ evidence_ids: ['missing'] }],
      approved_source_views: []
    }, new Map())).toThrow(expect.objectContaining({ code: 'INVALID_EVIDENCE_CITATION', status: 502 }));

    const baseArgs = () => ({
      provider: 'google',
      state: { key: 'k', model: MODEL_ID, key_revision: 'kr-1', config_epoch: 1, connection: null },
      client: {
        countTokens: jest.fn(async () => ({ totalTokens: 50000 })),
        generateContent: jest.fn(async () => ({ parsedJson: {}, modelVersion: MODEL_ID, usageMetadata: null }))
      },
      inputLimit: 1000,
      contents: [{ role: 'user', parts: [{ text: 'hi' }] }],
      schema: {},
      question: 'Check',
      evidenceMap: new Map([['e1', { id: 'e1', label: 'L', value: { mean: 24 }, section: 'S' }]]),
      op: { phase: 'count', beforeRequest: jest.fn(), live: jest.fn(), record: jest.fn() }
    });
    // countTokens exceeds inputLimit
    await expect(executeEvidenceTurn(baseArgs())).rejects.toMatchObject({ code: 'INPUT_TOKEN_LIMIT_EXCEEDED' });

    // Hosted provider skips countTokens and attaches status 400 to INPUT_TOKEN_LIMIT_EXCEEDED
    const hostedArgs = baseArgs();
    hostedArgs.provider = 'openrouter';
    hostedArgs.client.generateContent = jest.fn(async () => { throw Object.assign(new Error('too large'), { code: 'INPUT_TOKEN_LIMIT_EXCEEDED' }); });
    await expect(executeEvidenceTurn(hostedArgs)).rejects.toMatchObject({ code: 'INPUT_TOKEN_LIMIT_EXCEEDED', status: 400 });
    expect(hostedArgs.client.countTokens).not.toHaveBeenCalled();

    // Missing usageMetadata throws INVALID_RESPONSE 502
    const noUsage = baseArgs();
    noUsage.provider = 'openrouter';
    await expect(executeEvidenceTurn(noUsage)).rejects.toMatchObject({ code: 'INVALID_RESPONSE', status: 502 });

    // promptTokenCount > inputLimit throws INPUT_TOKEN_LIMIT_EXCEEDED
    const overPrompt = baseArgs();
    overPrompt.provider = 'openrouter';
    overPrompt.client.generateContent = jest.fn(async () => ({ parsedJson: {}, modelVersion: MODEL_ID, usageMetadata: { promptTokenCount: 5000 } }));
    await expect(executeEvidenceTurn(overPrompt)).rejects.toMatchObject({ code: 'INPUT_TOKEN_LIMIT_EXCEEDED' });
  });
});
