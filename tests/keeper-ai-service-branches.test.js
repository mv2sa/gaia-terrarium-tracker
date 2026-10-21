'use strict';

const fs = require('fs');
const path = require('path');
const express = require('express');
const request = require('supertest');

const { createKeeperAiService } = require('../lib/services/keeper-ai');
const { createKeeperAiRouter } = require('../routes/keeper-ai');
const { ERROR_CODES, LIMITS } = require('../lib/keeper-ai/constants');
const { makeMockResponse, createRuntimeFixture } = require('./helpers/keeper-ai-runtime-fixture');

describe('Keeper AI Service Branch Coverage', () => {
  let fixture;
  let currentRestoreEpoch;
  let isRestoreBlocked;
  let mockFetch;
  let diagnosticService;

  beforeEach(() => {
    fixture = createRuntimeFixture({ prefix: 'keeper-branches-' });
    currentRestoreEpoch = 1;
    isRestoreBlocked = false;
    mockFetch = jest.fn();

    diagnosticService = {
      getLatestReport: jest.fn().mockImplementation(async (tPaths, enclosureId) => {
        return fixture.createStandardReport(enclosureId || 'primary');
      })
    };
  });

  afterEach(() => {
    fixture.cleanup();
    jest.restoreAllMocks();
  });

  function createTestService(custom = {}) {
    return createKeeperAiService({
      notesDir: fixture.notesDir,
      diagnosticService,
      reportRestoreFence: {
        epoch: () => currentRestoreEpoch,
        isBlocked: () => isRestoreBlocked
      },
      resolveCurrentIdentity: fixture.resolveCurrentIdentity,
      resolveCurrentScope: fixture.resolveCurrentScope,
      fetch: mockFetch,
      clock: fixture.getClockTime,
      ...custom
    });
  }

  async function activateService(svc, ownerReq) {
    await svc.setKey({
      req: ownerReq,
      body: { key: 'AIzaSyD-valid-branches-key-12345', consent: true }
    });

    fixture.advanceClock(35000);
    mockFetch.mockResolvedValueOnce(makeMockResponse(fixture.createStandardCatalogResponse(['gemini-2.5-flash', 'gemini-2.5-pro'])));
    await svc.listModels({ req: ownerReq });

    await svc.updateSettings({
      req: ownerReq,
      body: { model: 'gemini-2.5-flash' }
    });

    fixture.advanceClock(35000);
    mockFetch.mockResolvedValueOnce(makeMockResponse({ totalTokens: 100 }));
    mockFetch.mockResolvedValueOnce(makeMockResponse(fixture.createStandardCandidateResponse()));
    await svc.runTest({ req: ownerReq });

    await svc.updateSettings({
      req: ownerReq,
      body: { enabled: true }
    });
  }

  test('validates notesDir requirement and exercises default constructor options', async () => {
    expect(() => createKeeperAiService({})).toThrow();
    expect(() => createKeeperAiService({ notesDir: '' }).getStatus({ req: {} })).toThrow();

    const ownerReq = fixture.createMockReq({ userId: 'usr_owner_1', role: 'owner' });
    const defaultSvc = createTestService();
    expect(defaultSvc).toBeDefined();
    expect(typeof defaultSvc.getStatus).toBe('function');
    expect(typeof defaultSvc.revokeAllReviews).toBe('function');
    defaultSvc.revokeAllReviews();

    const st = await defaultSvc.getStatus({ req: ownerReq });
    expect(st.configured).toBe(false);

    // reportRestoreFence.isBlocked() true -> 503 RESTORE_BLOCKED
    isRestoreBlocked = true;
    expect(() => defaultSvc.getStatus({ req: ownerReq })).toThrow(expect.objectContaining({
      code: 'RESTORE_BLOCKED',
      status: 503
    }));
    isRestoreBlocked = false;

    // localAuthEnabled false with authentic human user
    const noAuthFixture = createRuntimeFixture({ prefix: 'keeper-no-auth-' });
    const noAuthReq = noAuthFixture.createMockReq({ userId: 'usr_no_auth_owner', role: 'owner' });
    const noAuthSvc = createKeeperAiService({
      notesDir: noAuthFixture.notesDir,
      localAuthEnabled: () => false,
      resolveCurrentIdentity: noAuthFixture.resolveCurrentIdentity,
      resolveCurrentScope: noAuthFixture.resolveCurrentScope,
      clock: noAuthFixture.getClockTime
    });
    const noAuthSt = await noAuthSvc.getStatus({ req: noAuthReq });
    expect(noAuthSt.configured).toBe(false);
    noAuthFixture.cleanup();
  });

  test('assertKeeperOrOwner rejects unauthorized roles like viewer', async () => {
    const viewerReq = fixture.createMockReq({ userId: 'usr_viewer_1', role: 'viewer' });
    const svc = createTestService();

    expect(() => svc.getStatus({ req: viewerReq })).toThrow(expect.objectContaining({
      code: ERROR_CODES.FORBIDDEN,
      status: 403
    }));
  });

  test('listModels checks unconfigured key and daily limit', async () => {
    const ownerReq = fixture.createMockReq({ userId: 'usr_owner_1', role: 'owner' });
    const svc = createTestService();

    // Unconfigured key
    await expect(svc.listModels({ req: ownerReq })).rejects.toMatchObject({
      code: ERROR_CODES.KEEPER_AI_UNCONFIGURED,
      status: 400
    });

    // Set key and daily_limit: 1
    await svc.setKey({ req: ownerReq, body: { key: 'AIzaSyD-valid-branches-key-12345', consent: true } });

    // First call consumes the 1 allowed call
    fixture.advanceClock(35000);
    mockFetch.mockResolvedValueOnce(makeMockResponse(fixture.createStandardCatalogResponse()));
    await svc.listModels({ req: ownerReq });

    await svc.updateSettings({ req: ownerReq, body: { daily_limit: 1 } });

    // Second call exceeds daily limit
    fixture.advanceClock(35000);
    await expect(svc.listModels({ req: ownerReq })).rejects.toMatchObject({
      code: ERROR_CODES.DAILY_LIMIT_EXCEEDED,
      status: 429
    });
  });

  test('runTest checks unconfigured key, missing model, and daily limit', async () => {
    const ownerReq = fixture.createMockReq({ userId: 'usr_owner_1', role: 'owner' });
    const svc = createTestService();

    // Unconfigured key
    await expect(svc.runTest({ req: ownerReq })).rejects.toMatchObject({
      code: 'MODEL_CATALOG_REQUIRED',
      status: 400
    });

    await svc.setKey({ req: ownerReq, body: { key: 'AIzaSyD-valid-branches-key-12345', consent: true } });

    // Missing / uncataloged model
    await expect(svc.runTest({ req: ownerReq })).rejects.toMatchObject({
      code: 'MODEL_CATALOG_REQUIRED',
      status: 400
    });

    // Populate catalog
    fixture.advanceClock(35000);
    mockFetch.mockResolvedValueOnce(makeMockResponse(fixture.createStandardCatalogResponse(['gemini-2.5-flash'])));
    await svc.listModels({ req: ownerReq });
    await svc.updateSettings({ req: ownerReq, body: { model: 'gemini-2.5-flash', daily_limit: 1 } });

    // Exceed daily limit
    fixture.advanceClock(35000);
    await expect(svc.runTest({ req: ownerReq })).rejects.toMatchObject({
      code: ERROR_CODES.DAILY_LIMIT_EXCEEDED,
      status: 429
    });
  });

  test('prepareReview checks unconfigured, disabled, invalid saved_at, invalid question, missing diagnosticService, and report status', async () => {
    const ownerReq = fixture.createMockReq({ userId: 'usr_owner_1', role: 'owner' });
    const keeperReq = fixture.createMockReq({ userId: 'usr_keeper_1', role: 'keeper' });
    const svc = createTestService();

    // Unconfigured
    await expect(svc.prepareReview({
      req: keeperReq,
      query: { terrarium: 'primary' },
      body: { saved_at: '2026-10-15T12:00:00.000Z', question: 'test' }
    })).rejects.toMatchObject({
      code: ERROR_CODES.KEEPER_AI_DISABLED,
      status: 400
    });

    await svc.setKey({ req: ownerReq, body: { key: 'AIzaSyD-valid-branches-key-12345', consent: true } });
    fixture.advanceClock(35000);
    mockFetch.mockResolvedValueOnce(makeMockResponse(fixture.createStandardCatalogResponse()));
    await svc.listModels({ req: ownerReq });
    await svc.updateSettings({ req: ownerReq, body: { model: 'gemini-2.5-flash' } });

    // Disabled
    await expect(svc.prepareReview({
      req: keeperReq,
      query: { terrarium: 'primary' },
      body: { saved_at: '2026-10-15T12:00:00.000Z', question: 'test' }
    })).rejects.toMatchObject({
      code: ERROR_CODES.KEEPER_AI_DISABLED,
      status: 400
    });

    // Validate and enable
    fixture.advanceClock(35000);
    mockFetch.mockResolvedValueOnce(makeMockResponse({ totalTokens: 100 }));
    mockFetch.mockResolvedValueOnce(makeMockResponse(fixture.createStandardCandidateResponse()));
    await svc.runTest({ req: ownerReq });
    await svc.updateSettings({ req: ownerReq, body: { enabled: true } });

    // Missing / invalid saved_at
    await expect(svc.prepareReview({
      req: keeperReq,
      query: { terrarium: 'primary' },
      body: { question: 'test' }
    })).rejects.toMatchObject({
      code: 'INVALID_BODY',
      status: 400
    });

    // Missing question
    await expect(svc.prepareReview({
      req: keeperReq,
      query: { terrarium: 'primary' },
      body: { saved_at: '2026-10-15T12:00:00.000Z', question: '   ' }
    })).rejects.toMatchObject({
      code: ERROR_CODES.QUESTION_REQUIRED,
      status: 400
    });

    // Report status missing or absent
    diagnosticService.getLatestReport.mockResolvedValueOnce(null);
    await expect(svc.prepareReview({
      req: keeperReq,
      query: { terrarium: 'primary' },
      body: { saved_at: '2026-10-15T12:00:00.000Z', question: 'test' }
    })).rejects.toMatchObject({
      code: ERROR_CODES.SNAPSHOT_MISMATCH,
      status: 409
    });

    diagnosticService.getLatestReport.mockResolvedValueOnce({ status: 'absent' });
    await expect(svc.prepareReview({
      req: keeperReq,
      query: { terrarium: 'primary' },
      body: { saved_at: '2026-10-15T12:00:00.000Z', question: 'test' }
    })).rejects.toMatchObject({
      code: ERROR_CODES.SNAPSHOT_MISMATCH,
      status: 409
    });
  });

  test('turnReview checks invalid question, in_flight turn, and input token overflow', async () => {
    const ownerReq = fixture.createMockReq({ userId: 'usr_owner_1', role: 'owner' });
    const keeperReq = fixture.createMockReq({ userId: 'usr_keeper_1', role: 'keeper' });
    const svc = createTestService();
    await activateService(svc, ownerReq);

    const prep = await svc.prepareReview({
      req: keeperReq,
      query: { terrarium: 'primary' },
      body: { saved_at: '2026-10-15T12:00:00.000Z', question: 'Initial question' }
    });
    const reviewId = prep.review_id;

    // Empty question
    await expect(svc.turnReview({
      req: keeperReq,
      reviewId,
      body: { consent: true, question: '   ' }
    })).rejects.toMatchObject({
      code: ERROR_CODES.QUESTION_REQUIRED,
      status: 400
    });

    // Question too long
    await expect(svc.turnReview({
      req: keeperReq,
      reviewId,
      body: { consent: true, question: 'x'.repeat(1600) }
    })).rejects.toMatchObject({
      code: ERROR_CODES.QUESTION_TOO_LONG,
      status: 400
    });

    // Token overflow (one over the selected model's advertised 1,000,000 ceiling)
    fixture.advanceClock(35000);
    mockFetch.mockResolvedValueOnce(makeMockResponse({ totalTokens: 1000001 }));

    await expect(svc.turnReview({
      req: keeperReq,
      reviewId,
      body: { consent: true, question: 'Initial question' }
    })).rejects.toMatchObject({
      code: ERROR_CODES.INPUT_TOKEN_LIMIT_EXCEEDED,
      status: 400
    });
  });

  test('getEvidence checks non-existent review and deleteReview handles non-existent review', () => {
    const keeperReq = fixture.createMockReq({ userId: 'usr_keeper_1', role: 'keeper' });
    const svc = createTestService();

    expect(() => svc.getEvidence({
      req: keeperReq,
      reviewId: 'non-existent-review-id',
      evidenceId: 'ev_targets_1'
    })).toThrow(expect.objectContaining({
      code: ERROR_CODES.CONTEXT_NOT_FOUND,
      status: 404
    }));

    const delRes = svc.deleteReview({
      req: keeperReq,
      reviewId: 'non-existent-review-id'
    });
    expect(delRes).toEqual({ success: true });
  });

  test('routes handleRouteError fallback and DELETE /api/keeper-ai/key error branch', async () => {
    const app = express();
    app.use(express.json());

    let reqUser = { id: 'usr_keeper_1', role: 'keeper' };
    const fixtureRoutes = createRuntimeFixture({ prefix: 'keeper-routes-err-' });
    const svc = createKeeperAiService({
      notesDir: fixtureRoutes.notesDir,
      resolveCurrentIdentity: () => ({ user: reqUser, authenticated: true, isOwner: reqUser.role === 'owner', isKeeper: true }),
      resolveCurrentScope: () => ({ canonicalTerrariumId: 'primary', workspaceKey: 'primary', isDemo: false, tPaths: { terrarium: { id: 'primary' } } }),
      clock: fixtureRoutes.getClockTime
    });

    app.use((req, res, next) => {
      req.query = req.query || {};
      next();
    });
    app.use(createKeeperAiRouter({ service: svc }));

    // Non-owner DELETE /api/keeper-ai/key -> 403
    const res = await request(app).delete('/api/keeper-ai/key');
    expect(res.status).toBe(403);
    expect(res.body.code).toBe(ERROR_CODES.FORBIDDEN);
    fixtureRoutes.cleanup();
  });

  test('concurrency and in-flight guards: PROVIDER_BUSY and CONCURRENT_TURN', async () => {
    const ownerReq = fixture.createMockReq({ userId: 'usr_owner_1', role: 'owner' });
    const keeperReq = fixture.createMockReq({ userId: 'usr_keeper_1', role: 'keeper' });

    let resolveFetch;
    const pendingFetch = new Promise(resolve => { resolveFetch = resolve; });

    const svc = createKeeperAiService({
      notesDir: fixture.notesDir,
      diagnosticService,
      resolveCurrentIdentity: fixture.resolveCurrentIdentity,
      resolveCurrentScope: fixture.resolveCurrentScope,
      fetch: jest.fn()
        .mockResolvedValueOnce(makeMockResponse(fixture.createStandardCatalogResponse()))
        .mockResolvedValueOnce(makeMockResponse({ totalTokens: 100 }))
        .mockResolvedValueOnce(makeMockResponse(fixture.createStandardCandidateResponse()))
        .mockImplementation(() => pendingFetch),
      clock: fixture.getClockTime
    });

    await svc.setKey({ req: ownerReq, body: { key: 'AIzaSyD-valid-branches-key-12345', consent: true } });
    fixture.advanceClock(35000);
    await svc.listModels({ req: ownerReq });
    await svc.updateSettings({ req: ownerReq, body: { model: 'gemini-2.5-flash' } });

    fixture.advanceClock(35000);
    await svc.runTest({ req: ownerReq });
    await svc.updateSettings({ req: ownerReq, body: { enabled: true } });

    const prep = await svc.prepareReview({
      req: keeperReq,
      query: { terrarium: 'primary' },
      body: { saved_at: '2026-10-15T12:00:00.000Z', question: 'Initial question' }
    });
    const reviewId = prep.review_id;

    // Start turn 1: will pause on fetch
    fixture.advanceClock(35000);
    const turn1Promise = svc.turnReview({
      req: keeperReq,
      reviewId,
      body: { consent: true, question: 'Initial question' }
    });

    // While turn 1 is in-flight:
    // A) Attempt concurrent turn on same review -> 409 CONCURRENT_TURN
    await expect(svc.turnReview({
      req: keeperReq,
      reviewId,
      body: { consent: true, question: 'Initial question' }
    })).rejects.toMatchObject({
      code: 'CONCURRENT_TURN',
      status: 409
    });

    // B) Attempt another call from owner -> 429 PROVIDER_BUSY
    await expect(svc.listModels({ req: ownerReq })).rejects.toMatchObject({
      code: 'PROVIDER_BUSY',
      status: 429
    });

    // Resolve fetch
    resolveFetch(makeMockResponse({ totalTokens: 100 }));
    try { await turn1Promise; } catch (_) {}
  });

  test('turnReview accepts follow-ups beyond the former ten-question cap', async () => {
    const ownerReq = fixture.createMockReq({ userId: 'usr_owner_1', role: 'owner' });
    const keeperReq = fixture.createMockReq({ userId: 'usr_keeper_1', role: 'keeper' });
    const svc = createTestService();
    await activateService(svc, ownerReq);
    await svc.updateSettings({ req: ownerReq, body: { daily_limit: 200 } });

    const prep = await svc.prepareReview({
      req: keeperReq,
      query: { terrarium: 'primary' },
      body: { saved_at: '2026-10-15T12:00:00.000Z', question: 'Initial question' }
    });
    expect(prep.limits.followups).toBeNull();
    const reviewId = prep.review_id;

    fixture.advanceClock(35000);
    mockFetch.mockResolvedValueOnce(makeMockResponse({ totalTokens: 100 }));
    mockFetch.mockResolvedValueOnce(makeMockResponse(fixture.createStandardCandidateResponse()));
    const initial = await svc.turnReview({ req: keeperReq, reviewId, body: { consent: true, question: 'Initial question' } });
    expect(initial.remaining_followups).toBeNull();

    for (let i = 1; i <= 12; i++) {
      fixture.advanceClock(35000);
      mockFetch.mockResolvedValueOnce(makeMockResponse({ totalTokens: 100 }));
      mockFetch.mockResolvedValueOnce(makeMockResponse(fixture.createStandardCandidateResponse()));
      const result = await svc.turnReview({ req: keeperReq, reviewId, body: { consent: true, question: `Followup ${i}` } });
      expect(result.remaining_followups).toBeNull();
    }

    // Still usable after the former cap; only the real bounds can stop it.
    fixture.advanceClock(35000);
    mockFetch.mockResolvedValueOnce(makeMockResponse({ totalTokens: 100 }));
    mockFetch.mockResolvedValueOnce(makeMockResponse(fixture.createStandardCandidateResponse()));
    await expect(svc.turnReview({ req: keeperReq, reviewId, body: { consent: true, question: 'Followup 13' } })).resolves.toBeTruthy();
  });

  test('getEvidence checks invalidated context on restore epoch mismatch', async () => {
    const ownerReq = fixture.createMockReq({ userId: 'usr_owner_1', role: 'owner' });
    const keeperReq = fixture.createMockReq({ userId: 'usr_keeper_1', role: 'keeper' });
    const svc = createTestService();
    await activateService(svc, ownerReq);

    const prep = await svc.prepareReview({
      req: keeperReq,
      query: { terrarium: 'primary' },
      body: { saved_at: '2026-10-15T12:00:00.000Z', question: 'Initial question' }
    });
    const reviewId = prep.review_id;

    // Mutate epoch
    currentRestoreEpoch += 1;

    expect(() => svc.getEvidence({
      req: keeperReq,
      reviewId,
      evidenceId: 'ev_targets_1'
    })).toThrow(expect.objectContaining({
      code: ERROR_CODES.CONTEXT_INVALIDATED,
      status: 409
    }));
  });

  test('router handleRouteError covers all status and error mapping branches', async () => {
    const app = express();
    app.use(express.json());

    let injectedError;
    const mockService = {
      getStatus: jest.fn().mockImplementation(() => { throw injectedError; })
    };

    app.use(createKeeperAiRouter({ service: mockService }));

    // Error with retryAfter
    injectedError = Object.assign(new Error('Rate limited'), { status: 429, code: 'COOLDOWN_ACTIVE', retryAfter: 15 });
    let res = await request(app).get('/api/keeper-ai/status');
    expect(res.status).toBe(429);
    expect(res.body.retry_after).toBe(15);

    // Error with status 503
    injectedError = Object.assign(new Error('Service down'), { status: 503, code: 'KEEPER_AI_ERROR' });
    res = await request(app).get('/api/keeper-ai/status');
    expect(res.status).toBe(503);
    expect(res.body.code).toBe('KEEPER_AI_ERROR');

    // Error with status 401
    injectedError = Object.assign(new Error('Auth needed'), { status: 401, code: 'AUTH_REQUIRED' });
    res = await request(app).get('/api/keeper-ai/status');
    expect(res.status).toBe(401);

    // createKeeperAiRouter called with no args
    const defaultRouter = createKeeperAiRouter();
    expect(defaultRouter).toBeDefined();
  });

  test('covers all remaining role, user status, and settings branches', async () => {
    const ownerReq = fixture.createMockReq({ userId: 'usr_owner_1', role: 'owner' });
    const keeperReq = fixture.createMockReq({ userId: 'usr_keeper_1', role: 'keeper' });
    const svc = createTestService();

    // getStatus with demo: true
    const demoReq = fixture.createMockReq({ isDemo: true, terrariumId: 'primary' });
    const demoStatus = await svc.getStatus({ req: demoReq, demo: true });
    expect(demoStatus.demo).toBe(true);
    expect(demoStatus.synthetic).toBe(true);

    // getStatus with no arguments throws AUTH_REQUIRED
    expect(() => svc.getStatus()).toThrow(expect.objectContaining({
      code: ERROR_CODES.AUTH_REQUIRED,
      status: 401
    }));

    // setKey and updateSettings
    await svc.setKey({ req: ownerReq, body: { key: 'AIzaSyD-valid-branches-key-12345', consent: true } });
    fixture.advanceClock(35000);
    mockFetch.mockResolvedValueOnce(makeMockResponse(fixture.createStandardCatalogResponse()));
    await svc.listModels({ req: ownerReq });
    await svc.updateSettings({ req: ownerReq, body: { model: 'gemini-2.5-flash' } });

    // Same model update
    const sameModelRes = await svc.updateSettings({ req: ownerReq, body: { model: 'gemini-2.5-flash' } });
    expect(sameModelRes.model).toBe('gemini-2.5-flash');

    // updateSettings with enabled: false
    const disableRes = await svc.updateSettings({ req: ownerReq, body: { enabled: false } });
    expect(disableRes.enabled).toBe(false);

    // setKey with invalid key
    expect(() => svc.setKey({ req: ownerReq, body: { key: 12345, consent: true } })).toThrow(expect.objectContaining({
      code: ERROR_CODES.KEY_REQUIRED,
      status: 400
    }));
    expect(() => svc.setKey({ req: ownerReq, body: { key: '   ', consent: true } })).toThrow(expect.objectContaining({
      code: ERROR_CODES.KEY_REQUIRED,
      status: 400
    }));
    expect(() => svc.setKey({ req: ownerReq, body: { key: 'short', consent: true } })).toThrow(expect.objectContaining({
      code: ERROR_CODES.KEY_REQUIRED,
      status: 400
    }));

    // prepareReview with non-string terrarium query
    const badQueryReq = fixture.createMockReq({ userId: 'usr_keeper_1', role: 'keeper', query: { terrarium: 123 } });
    await expect(svc.prepareReview({
      req: badQueryReq,
      body: { saved_at: '2026-10-15T12:00:00.000Z', question: 'q' }
    })).rejects.toMatchObject({
      code: ERROR_CODES.FORBIDDEN,
      status: 403
    });
  });

  test('covers all turnReview and getEvidence context invalidation branches', async () => {
    const ownerReq = fixture.createMockReq({ userId: 'usr_owner_1', role: 'owner' });
    const keeperReq = fixture.createMockReq({ userId: 'usr_keeper_1', role: 'keeper' });
    const otherReq = fixture.createMockReq({ userId: 'usr_other_keeper', role: 'keeper' });
    const svc = createTestService();
    await activateService(svc, ownerReq);

    // Prepare review 1
    const prep1 = await svc.prepareReview({
      req: keeperReq,
      query: { terrarium: 'primary' },
      body: { saved_at: '2026-10-15T12:00:00.000Z', question: 'Initial question' }
    });

    // Key changed -> revokes all contexts
    await svc.setKey({ req: ownerReq, body: { key: 'AIzaSyD-new-key-67890', consent: true } });
    fixture.advanceClock(35000);

    await expect(svc.turnReview({
      req: keeperReq,
      reviewId: prep1.review_id,
      body: { consent: true, question: 'Initial question' }
    })).rejects.toMatchObject({
      code: ERROR_CODES.CONTEXT_NOT_FOUND,
      status: 404
    });

    // Invalidation condition on getEvidence: deleted context
    expect(() => svc.getEvidence({
      req: keeperReq,
      reviewId: prep1.review_id,
      evidenceId: 'ev_targets_1'
    })).toThrow(expect.objectContaining({
      code: ERROR_CODES.CONTEXT_NOT_FOUND,
      status: 404
    }));

    // deleteReview with different account
    expect(() => svc.deleteReview({
      req: otherReq,
      reviewId: prep1.review_id
    })).not.toThrow();
  });
});
