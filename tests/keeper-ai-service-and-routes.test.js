'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const express = require('express');
const request = require('supertest');

const { createKeeperAiService } = require('../lib/services/keeper-ai');
const { createKeeperAiRouter } = require('../routes/keeper-ai');
const { ERROR_CODES, LIMITS } = require('../lib/keeper-ai/constants');

describe('Keeper AI Service and Routes end-to-end suite', () => {
  let tmpDir;
  let notesDir;
  let currentRestoreEpoch;
  let mockClockTime;
  let localAuthEnabledFlag;
  let mockFetch;
  let diagnosticService;
  let app;
  let keeperAiService;

  const ownerUser = { id: 'usr_owner_1', role: 'owner', name: 'Owner' };
  const keeperUser = { id: 'usr_keeper_1', role: 'keeper', name: 'Keeper' };
  const otherUser = { id: 'usr_keeper_2', role: 'keeper', name: 'Other Keeper' };

  let currentReqUser = ownerUser;
  let currentReqTPaths = { terrariumId: 'primary' };

  const validReportSnapshot = {
    contract_version: 'keeper-report-latest-v1',
    scope: { id: 'primary', kind: 'enclosure' },
    status: 'saved',
    saved_at: '2026-10-15T12:00:00.000Z',
    report: {
      contract_version: 'keeper-report-v1',
      scope: { id: 'primary', name: 'Primary Enclosure', kind: 'enclosure' },
      period: { start: '2026-10-01', end: '2026-10-15' },
      temperature_unit: 'c',
      markdown: 'Markdown report',
      sections: [
        {
          key: 'targets',
          label: 'Environmental targets',
          state: 'included',
          records: [
            { label: 'Daytime temperature', target: '24-28C', temp_c: 26, min_c: 24, max_c: 28 }
          ]
        },
        {
          key: 'notes',
          label: 'Caretaker notes',
          state: 'included',
          records: [
            { date: '2026-10-14', notes: 'Active in evening /tmp/run.log' }
          ]
        }
      ]
    }
  };

  function createValidGenerateResponse(evidenceIds = ['ev_targets_1']) {
    return {
      candidates: [
        {
          finishReason: 'STOP',
          content: {
            parts: [
              {
                text: JSON.stringify({
                  answer: 'Daytime temperature targets are configured between 24C and 28C.',
                  evidence_backed_findings: [
                    {
                      title: 'Thermal target range',
                      detail: 'Targets are configured with min 24C and max 28C.',
                      evidence_ids: evidenceIds,
                      review_order: 'Context',
                      confidence: 'High'
                    }
                  ],
                  missing_limited_evidence: ['Night humidity unrecorded.'],
                  manual_questions_checks: ['Check heat lamp bulb output.'],
                  approved_source_views: evidenceIds
                })
              }
            ]
          },
          modelVersion: 'gemini-2.5-flash-001'
        }
      ],
      usageMetadata: {
        promptTokenCount: 650,
        candidatesTokenCount: 180,
        thoughtsTokenCount: 0,
        thinkingTokenCount: 0
      }
    };
  }

  function makeMockResponse(data, status = 200) {
    const text = typeof data === 'string' ? data : JSON.stringify(data);
    return new Response(text, {
      status,
      headers: {
        'content-type': 'application/json',
        'content-length': String(Buffer.byteLength(text, 'utf8'))
      }
    });
  }

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'keeper-ai-e2e-test-'));
    notesDir = path.join(tmpDir, 'notes');
    fs.mkdirSync(notesDir, { recursive: true });

    currentRestoreEpoch = 1;
    mockClockTime = 1760529600000; // 2026-10-15
    localAuthEnabledFlag = true;
    currentReqUser = ownerUser;
    currentReqTPaths = { terrariumId: 'primary' };

    mockFetch = jest.fn();

    diagnosticService = {
      getLatestReport: jest.fn().mockResolvedValue(validReportSnapshot)
    };

    keeperAiService = createKeeperAiService({
      notesDir,
      diagnosticService,
      reportRestoreFence: {
        epoch: () => currentRestoreEpoch,
        isBlocked: () => false
      },
      localAuthEnabled: () => localAuthEnabledFlag,
      getLocalAuthService: () => ({
        sessionFromRequest: (req) => {
          if (!currentReqUser || !localAuthEnabledFlag) return null;
          if (currentReqUser.disabled || currentReqUser.removed || currentReqUser.revocation_pending) {
            return { user: currentReqUser, session: { expiresAt: new Date(mockClockTime + 86400000).toISOString() } };
          }
          return {
            user: currentReqUser,
            session: {
              id: `ses_${currentReqUser.id}`,
              userId: currentReqUser.id,
              expiresAt: new Date(mockClockTime + 86400000).toISOString()
            }
          };
        }
      }),
      fetch: mockFetch,
      fs,
      path,
      clock: () => mockClockTime
    });

    app = express();
    app.use(express.json());

    // Inject simulated auth & tPaths middleware
    app.use((req, res, next) => {
      req.auth = { user: currentReqUser };
      req.tPaths = currentReqTPaths;
      next();
    });

    const router = createKeeperAiRouter({ service: keeperAiService });
    app.use(router);
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    jest.restoreAllMocks();
  });

  describe('Headers and Status', () => {
    test('enforces private, no-store Cache-Control header on all responses', async () => {
      const res = await request(app).get('/api/keeper-ai/status');
      expect(res.status).toBe(200);
      expect(res.headers['cache-control']).toBe('private, no-store');
    });

    test('returns sanitized DTO for Owner and Keeper', async () => {
      currentReqUser = ownerUser;
      let res = await request(app).get('/api/keeper-ai/status');
      expect(res.status).toBe(200);
      expect(res.body.configured).toBe(false);
      expect(res.body.enabled).toBe(false);
      expect(res.body.limits.input_tokens).toBeNull(); // no model selected yet

      currentReqUser = keeperUser;
      res = await request(app).get('/api/keeper-ai/status');
      expect(res.status).toBe(200);
      expect(res.body.configured).toBe(false);
    });

    test('returns 401 when user is missing or ineligible', async () => {
      currentReqUser = null;
      let res = await request(app).get('/api/keeper-ai/status');
      expect(res.status).toBe(401);
      expect(res.body.code).toBe(ERROR_CODES.AUTH_REQUIRED);

      currentReqUser = { ...keeperUser, disabled: true };
      res = await request(app).get('/api/keeper-ai/status');
      expect(res.status).toBe(401);

      currentReqUser = { ...keeperUser, removed: true };
      res = await request(app).get('/api/keeper-ai/status');
      expect(res.status).toBe(401);

      currentReqUser = { ...keeperUser, revocation_pending: true };
      res = await request(app).get('/api/keeper-ai/status');
      expect(res.status).toBe(401);
    });

    test('returns synthetic-only UI status in demo mode without reading secret', async () => {
      currentReqTPaths = { terrariumId: 'primary', demo: true };
      const res = await request(app).get('/api/keeper-ai/status');
      expect(res.status).toBe(200);
      expect(res.body.demo).toBe(true);
      expect(res.body.synthetic).toBe(true);
      expect(res.body.configured).toBe(false);
      expect(res.body.enabled).toBe(false);
    });
  });

  describe('Key and Settings lifecycle', () => {
    test('PUT /key requires consent: true and valid key, and DELETE /key clears it', async () => {
      currentReqUser = ownerUser;

      // Missing consent
      let res = await request(app).put('/api/keeper-ai/key').send({ key: 'valid-test-key-12345' });
      expect(res.status).toBe(400);
      expect(res.body.code).toBe(ERROR_CODES.CONSENT_REQUIRED);

      // Short/invalid key
      res = await request(app).put('/api/keeper-ai/key').send({ key: 'short', consent: true });
      expect(res.status).toBe(400);
      expect(res.body.code).toBe(ERROR_CODES.KEY_REQUIRED);

      // Keeper role cannot set key
      currentReqUser = keeperUser;
      res = await request(app).put('/api/keeper-ai/key').send({ key: 'AIzaSyD-valid-api-key-12345', consent: true });
      expect(res.status).toBe(403);
      expect(res.body.code).toBe(ERROR_CODES.FORBIDDEN);

      // Owner successfully sets key
      currentReqUser = ownerUser;
      res = await request(app).put('/api/keeper-ai/key').send({ key: 'AIzaSyD-valid-api-key-12345', consent: true });
      expect(res.status).toBe(200);
      expect(res.body.configured).toBe(true);
      expect(res.body.enabled).toBe(false);
      expect(res.body.validated).toBe(false);
      expect(res.body).not.toHaveProperty('key');

      // DELETE /key
      res = await request(app).delete('/api/keeper-ai/key');
      expect(res.status).toBe(200);
      expect(res.body.configured).toBe(false);
    });

    test('PUT /settings validates daily_limit, model, and enabled flag requirements', async () => {
      currentReqUser = ownerUser;

      // Invalid daily limit
      let res = await request(app).put('/api/keeper-ai/settings').send({ daily_limit: -5 });
      expect(res.status).toBe(400);
      expect(res.body.code).toBe(ERROR_CODES.INVALID_SETTINGS);

      // Invalid model
      res = await request(app).put('/api/keeper-ai/settings').send({ model: '   ' });
      expect(res.status).toBe(400);
      expect(res.body.code).toBe(ERROR_CODES.INVALID_SETTINGS);

      // Attempt to enable when unconfigured
      res = await request(app).put('/api/keeper-ai/settings').send({ enabled: true });
      expect(res.status).toBe(400);
      expect(res.body.code).toBe(ERROR_CODES.MODEL_NOT_VALIDATED);

      // Set key first
      await request(app).put('/api/keeper-ai/key').send({ key: 'AIzaSyD-valid-api-key-12345', consent: true });

      // Attempt to enable when model is not set
      res = await request(app).put('/api/keeper-ai/settings').send({ enabled: true });
      expect(res.status).toBe(400);
      expect(res.body.code).toBe(ERROR_CODES.MODEL_NOT_VALIDATED);

      // Populate catalog before setting model
      mockFetch.mockResolvedValueOnce(makeMockResponse({
        models: [
          {
            name: 'models/gemini-2.5-flash',
            displayName: 'Gemini 2.5 Flash',
            supportedGenerationMethods: ['generateContent', 'countTokens'],
            inputTokenLimit: 1000000,
            outputTokenLimit: 8192
          }
        ]
      }));
      mockClockTime += 35000;
      await request(app).post('/api/keeper-ai/models');

      // Set model
      res = await request(app).put('/api/keeper-ai/settings').send({ model: 'gemini-2.5-flash' });
      expect(res.status).toBe(200);
      expect(res.body.model).toBe('gemini-2.5-flash');
      expect(res.body.validated).toBe(false);

      // Attempt to enable when not validated
      res = await request(app).put('/api/keeper-ai/settings').send({ enabled: true });
      expect(res.status).toBe(400);
      expect(res.body.code).toBe(ERROR_CODES.MODEL_NOT_VALIDATED);

      // GET /settings (Owner only)
      res = await request(app).get('/api/keeper-ai/settings');
      expect(res.status).toBe(200);
      expect(res.body.model).toBe('gemini-2.5-flash');

      // Keeper forbidden on GET /settings
      currentReqUser = keeperUser;
      res = await request(app).get('/api/keeper-ai/settings');
      expect(res.status).toBe(403);
    });
  });

  describe('Models catalog and Synthetic testing', () => {
    beforeEach(async () => {
      currentReqUser = ownerUser;
      await request(app).put('/api/keeper-ai/key').send({ key: 'AIzaSyD-valid-api-key-12345', consent: true });
      mockClockTime += 35000;
      mockFetch.mockResolvedValueOnce(makeMockResponse({
        models: [
          {
            name: 'models/gemini-2.5-flash',
            displayName: 'Gemini 2.5 Flash',
            supportedGenerationMethods: ['generateContent', 'countTokens'],
            inputTokenLimit: 1000000,
            outputTokenLimit: 8192
          },
          {
            name: 'models/gemini-2.5-pro',
            displayName: 'Gemini 2.5 Pro',
            supportedGenerationMethods: ['generateContent', 'countTokens'],
            inputTokenLimit: 1000000,
            outputTokenLimit: 8192
          }
        ]
      }));
      await request(app).post('/api/keeper-ai/models');
      await request(app).put('/api/keeper-ai/settings').send({ model: 'gemini-2.5-flash' });
    });

    test('POST /models fetches catalog and respects rate limits', async () => {
      mockClockTime += 35000;
      mockFetch.mockResolvedValueOnce(makeMockResponse({
        models: [
          {
            name: 'models/gemini-2.5-flash',
            displayName: 'Gemini 2.5 Flash',
            supportedGenerationMethods: ['generateContent', 'countTokens'],
            inputTokenLimit: 1000000,
            outputTokenLimit: 8192
          }
        ]
      }));

      const res = await request(app).post('/api/keeper-ai/models');
      expect(res.status).toBe(200);
      expect(res.body.models).toEqual([
        {
          id: 'gemini-2.5-flash',
          name: 'Gemini 2.5 Flash',
          input_token_limit: 1000000,
          output_token_limit: 8192
        }
      ]);

      // Immediate second call triggers 30s cooldown
      const cooldownRes = await request(app).post('/api/keeper-ai/models');
      expect(cooldownRes.status).toBe(429);
      expect(cooldownRes.body.code).toBe(ERROR_CODES.COOLDOWN_ACTIVE);
      expect(cooldownRes.body.retry_after).toBeGreaterThan(0);
    });

    test('POST /test validates model output and permits enabling in settings', async () => {
      mockClockTime += 35000; // pass cooldown

      // countTokens mock
      mockFetch.mockResolvedValueOnce(makeMockResponse({ totalTokens: 150 }));

      // generateContent mock
      mockFetch.mockResolvedValueOnce(makeMockResponse(createValidGenerateResponse(['ev_targets_1'])));

      const testRes = await request(app).post('/api/keeper-ai/test');
      expect(testRes.status).toBe(200);
      expect(testRes.body.success).toBe(true);
      expect(testRes.body.model).toBe('gemini-2.5-flash');

      // Now PUT /settings enabled: true succeeds!
      const enableRes = await request(app).put('/api/keeper-ai/settings').send({ enabled: true });
      expect(enableRes.status).toBe(200);
      expect(enableRes.body.enabled).toBe(true);
      expect(enableRes.body.validated).toBe(true);
    });

    test('POST /test fails on input token limit exceeded', async () => {
      mockClockTime += 35000;

      // The selected model advertises 1,000,000 input tokens; one over it must fail closed.
      mockFetch.mockResolvedValueOnce(makeMockResponse({ totalTokens: 1000001 }));

      const testRes = await request(app).post('/api/keeper-ai/test');
      expect(testRes.status).toBe(400);
      expect(testRes.body.code).toBe(ERROR_CODES.INPUT_TOKEN_LIMIT_EXCEEDED);

      const statusRes = await request(app).get('/api/keeper-ai/status');
      expect(statusRes.body.validated).toBe(false);
      expect(statusRes.body.enabled).toBe(false);
    });

    test('POST /test fails on invalid model citation', async () => {
      mockClockTime += 35000;

      mockFetch.mockResolvedValueOnce(makeMockResponse({ totalTokens: 200 }));

      // Returns hallucinated evidence citation
      mockFetch.mockResolvedValueOnce(makeMockResponse(createValidGenerateResponse(['ev_hallucinated_citation'])));

      const testRes = await request(app).post('/api/keeper-ai/test');
      expect(testRes.status).toBe(500);
      expect(testRes.body.code).toBe(ERROR_CODES.INVALID_EVIDENCE_CITATION);

      const statusRes = await request(app).get('/api/keeper-ai/status');
      expect(statusRes.body.validated).toBe(false);
    });
  });

  describe('Review Preparation and Dialogue Turns', () => {
    let reviewId;

    beforeEach(async () => {
      currentReqUser = ownerUser;
      await request(app).put('/api/keeper-ai/key').send({ key: 'AIzaSyD-valid-api-key-12345', consent: true });
      mockClockTime += 35000;
      mockFetch.mockResolvedValueOnce(makeMockResponse({
        models: [
          {
            name: 'models/gemini-2.5-flash',
            displayName: 'Gemini 2.5 Flash',
            supportedGenerationMethods: ['generateContent', 'countTokens'],
            inputTokenLimit: 1000000,
            outputTokenLimit: 8192
          },
          {
            name: 'models/gemini-2.5-pro',
            displayName: 'Gemini 2.5 Pro',
            supportedGenerationMethods: ['generateContent', 'countTokens'],
            inputTokenLimit: 1000000,
            outputTokenLimit: 8192
          }
        ]
      }));
      await request(app).post('/api/keeper-ai/models');
      await request(app).put('/api/keeper-ai/settings').send({ model: 'gemini-2.5-flash' });

      // Pass test
      mockClockTime += 35000;
      mockFetch.mockResolvedValueOnce(makeMockResponse({ totalTokens: 100 }));
      mockFetch.mockResolvedValueOnce(makeMockResponse(createValidGenerateResponse(['ev_targets_1'])));
      await request(app).post('/api/keeper-ai/test');

      await request(app).put('/api/keeper-ai/settings').send({ enabled: true });
    });

    test('POST /reviews/prepare validates query, body, and snapshot match', async () => {
      currentReqUser = keeperUser;

      // Missing terrarium
      let res = await request(app).post('/api/keeper-ai/reviews/prepare').send({
        saved_at: '2026-10-15T12:00:00.000Z',
        question: 'How is the environment?'
      });
      expect(res.status).toBe(403);
      expect(res.body.code).toBe(ERROR_CODES.FORBIDDEN);

      // Question too long
      res = await request(app).post('/api/keeper-ai/reviews/prepare?terrarium=primary').send({
        saved_at: '2026-10-15T12:00:00.000Z',
        question: 'x'.repeat(1600)
      });
      expect(res.status).toBe(400);
      expect(res.body.code).toBe(ERROR_CODES.QUESTION_TOO_LONG);

      // Snapshot mismatch (saved_at does not match displayed latest)
      res = await request(app).post('/api/keeper-ai/reviews/prepare?terrarium=primary').send({
        saved_at: '2026-10-10T00:00:00.000Z',
        question: 'How is the environment?'
      });
      expect(res.status).toBe(409);
      expect(res.body.code).toBe(ERROR_CODES.SNAPSHOT_MISMATCH);

      // Successful prepare
      res = await request(app).post('/api/keeper-ai/reviews/prepare?terrarium=primary').send({
        saved_at: '2026-10-15T12:00:00.000Z',
        question: 'How is the environment?',
        include_notes: true
      });
      expect(res.status).toBe(200);
      expect(res.body.review_id).toBeDefined();
      expect(res.body.manifest.evidence_count).toBeGreaterThan(0);
      expect(res.body.manifest.snapshot_id).toBeDefined();

      reviewId = res.body.review_id;
    });

    test('POST /reviews/:id/turn executes initial turn and followup turn', async () => {
      // 1. Prepare review
      currentReqUser = keeperUser;
      const prepRes = await request(app).post('/api/keeper-ai/reviews/prepare?terrarium=primary').send({
        saved_at: '2026-10-15T12:00:00.000Z',
        question: 'How is the environment?',
        include_notes: true
      });
      reviewId = prepRes.body.review_id;

      // Missing consent
      let turnRes = await request(app).post(`/api/keeper-ai/reviews/${reviewId}/turn?terrarium=primary`).send({
        question: 'How is the environment?'
      });
      expect(turnRes.status).toBe(400);
      expect(turnRes.body.code).toBe(ERROR_CODES.CONSENT_REQUIRED);

      // Initial turn question mismatch
      turnRes = await request(app).post(`/api/keeper-ai/reviews/${reviewId}/turn?terrarium=primary`).send({
        question: 'Completely different question',
        consent: true
      });
      expect(turnRes.status).toBe(400);
      expect(turnRes.body.code).toBe(ERROR_CODES.QUESTION_MISMATCH);

      // Successful initial turn
      mockClockTime += 35000;
      mockFetch.mockResolvedValueOnce(makeMockResponse({ totalTokens: 400 }));
      mockFetch.mockResolvedValueOnce(makeMockResponse(createValidGenerateResponse(['ev_targets_1'])));

      turnRes = await request(app).post(`/api/keeper-ai/reviews/${reviewId}/turn?terrarium=primary`).send({
        question: 'How is the environment?',
        consent: true
      });
      expect(turnRes.status).toBe(200);
      expect(turnRes.body.review_id).toBe(reviewId);
      expect(turnRes.body.response.answer).toContain('Daytime temperature targets');
      expect(turnRes.body.remaining_followups).toBeNull();

      // 2. Followup turn
      mockClockTime += 35000;
      mockFetch.mockResolvedValueOnce(makeMockResponse({ totalTokens: 800 }));
      mockFetch.mockResolvedValueOnce(makeMockResponse(createValidGenerateResponse(['ev_targets_1'])));

      const followupRes = await request(app).post(`/api/keeper-ai/reviews/${reviewId}/turn?terrarium=primary`).send({
        question: 'What about nighttime temperatures?',
        consent: true
      });
      expect(followupRes.status).toBe(200);
      expect(followupRes.body.remaining_followups).toBeNull();

      // 3. Evidence retrieval
      const evRes = await request(app).get(`/api/keeper-ai/reviews/${reviewId}/evidence/ev_targets_1?terrarium=primary`);
      expect(evRes.status).toBe(200);
      expect(evRes.body.id).toBe('ev_targets_1');
      expect(evRes.body.section).toBe('Environmental targets');

      // Evidence not found
      const badEvRes = await request(app).get(`/api/keeper-ai/reviews/${reviewId}/evidence/ev_missing_999?terrarium=primary`);
      expect(badEvRes.status).toBe(404);

      // 4. Delete review
      const delRes = await request(app).delete(`/api/keeper-ai/reviews/${reviewId}?terrarium=primary`);
      expect(delRes.status).toBe(200);
      expect(delRes.body.success).toBe(true);

      // After delete, turn returns 404
      const afterDelTurn = await request(app).post(`/api/keeper-ai/reviews/${reviewId}/turn?terrarium=primary`).send({
        question: 'Another question',
        consent: true
      });
      expect(afterDelTurn.status).toBe(404);
    });

    test('enforces cross-account isolation on reviews', async () => {
      currentReqUser = keeperUser;
      const prepRes = await request(app).post('/api/keeper-ai/reviews/prepare?terrarium=primary').send({
        saved_at: '2026-10-15T12:00:00.000Z',
        question: 'How is the environment?'
      });
      reviewId = prepRes.body.review_id;

      // Another user attempts turn
      currentReqUser = otherUser;
      let turnRes = await request(app).post(`/api/keeper-ai/reviews/${reviewId}/turn?terrarium=primary`).send({
        question: 'How is the environment?',
        consent: true
      });
      expect(turnRes.status).toBe(403);
      expect(turnRes.body.code).toBe(ERROR_CODES.FORBIDDEN);

      // Another user attempts evidence read
      let evRes = await request(app).get(`/api/keeper-ai/reviews/${reviewId}/evidence/ev_targets_1?terrarium=primary`);
      expect(evRes.status).toBe(403);

      // Another user attempts delete
      let delRes = await request(app).delete(`/api/keeper-ai/reviews/${reviewId}?terrarium=primary`);
      expect(delRes.status).toBe(403);
    });

    test('invalidates context on system restore mutation', async () => {
      currentReqUser = keeperUser;
      const prepRes = await request(app).post('/api/keeper-ai/reviews/prepare?terrarium=primary').send({
        saved_at: '2026-10-15T12:00:00.000Z',
        question: 'How is the environment?'
      });
      reviewId = prepRes.body.review_id;

      // Simulate restore epoch increment
      currentRestoreEpoch += 1;

      mockClockTime += 35000;
      const turnRes = await request(app).post(`/api/keeper-ai/reviews/${reviewId}/turn?terrarium=primary`).send({
        question: 'How is the environment?',
        consent: true
      });
      expect(turnRes.status).toBe(409);
      expect(turnRes.body.code).toBe(ERROR_CODES.CONTEXT_INVALIDATED);
    });

    test('invalidates context if restore occurs during provider await (post-await recheck)', async () => {
      currentReqUser = keeperUser;
      const prepRes = await request(app).post('/api/keeper-ai/reviews/prepare?terrarium=primary').send({
        saved_at: '2026-10-15T12:00:00.000Z',
        question: 'How is the environment?'
      });
      reviewId = prepRes.body.review_id;

      mockClockTime += 35000;
      mockFetch.mockResolvedValueOnce(makeMockResponse({ totalTokens: 100 }));

      // Mock generateContent: during the await, restore epoch changes!
      mockFetch.mockImplementationOnce(async () => {
        currentRestoreEpoch += 1; // restore mutation happens concurrently!
        return makeMockResponse(createValidGenerateResponse(['ev_targets_1']));
      });

      const turnRes = await request(app).post(`/api/keeper-ai/reviews/${reviewId}/turn?terrarium=primary`).send({
        question: 'How is the environment?',
        consent: true
      });
      expect(turnRes.status).toBe(409);
      expect(turnRes.body.code).toBe(ERROR_CODES.CONTEXT_INVALIDATED);
    });

    test('changing model revokes all active review contexts', async () => {
      currentReqUser = keeperUser;
      const prepRes = await request(app).post('/api/keeper-ai/reviews/prepare?terrarium=primary').send({
        saved_at: '2026-10-15T12:00:00.000Z',
        question: 'How is the environment?'
      });
      reviewId = prepRes.body.review_id;

      // Owner changes model
      currentReqUser = ownerUser;
      await request(app).put('/api/keeper-ai/settings').send({ model: 'gemini-2.5-pro' });

      // Keeper tries to turn old review -> revoked
      currentReqUser = keeperUser;
      mockClockTime += 35000;
      const turnRes = await request(app).post(`/api/keeper-ai/reviews/${reviewId}/turn?terrarium=primary`).send({
        question: 'How is the environment?',
        consent: true
      });
      expect([404, 409]).toContain(turnRes.status);
    });

    test('daily limit rollover resets counters and daily limit rejects once exceeded', async () => {
      currentReqUser = ownerUser;
      await request(app).put('/api/keeper-ai/settings').send({ daily_limit: 5 });

      currentReqUser = keeperUser;
      const prepRes = await request(app).post('/api/keeper-ai/reviews/prepare?terrarium=primary').send({
        saved_at: '2026-10-15T12:00:00.000Z',
        question: 'How is the environment?'
      });
      reviewId = prepRes.body.review_id;

      // Turn 1 uses 2 provider calls (countTokens + generateContent) -> total calls reach 5!
      mockClockTime += 35000;
      mockFetch.mockResolvedValueOnce(makeMockResponse({ totalTokens: 100 }));
      mockFetch.mockResolvedValueOnce(makeMockResponse(createValidGenerateResponse(['ev_targets_1'])));

      let turnRes = await request(app).post(`/api/keeper-ai/reviews/${reviewId}/turn?terrarium=primary`).send({
        question: 'How is the environment?',
        consent: true
      });
      expect(turnRes.status).toBe(200);

      // Next turn exceeds limit
      mockClockTime += 35000;
      turnRes = await request(app).post(`/api/keeper-ai/reviews/${reviewId}/turn?terrarium=primary`).send({
        question: 'Next question',
        consent: true
      });
      expect(turnRes.status).toBe(429);
      expect(turnRes.body.code).toBe(ERROR_CODES.DAILY_LIMIT_EXCEEDED);

      // Advance clock to next day -> usage resets and call succeeds on a new review
      mockClockTime += 24 * 60 * 60 * 1000;
      const nextDayPrep = await request(app).post('/api/keeper-ai/reviews/prepare?terrarium=primary').send({
        saved_at: '2026-10-15T12:00:00.000Z',
        question: 'Next day question'
      });
      expect(nextDayPrep.status).toBe(200);
      const newReviewId = nextDayPrep.body.review_id;

      mockFetch.mockResolvedValueOnce(makeMockResponse({ totalTokens: 100 }));
      mockFetch.mockResolvedValueOnce(makeMockResponse(createValidGenerateResponse(['ev_targets_1'])));

      turnRes = await request(app).post(`/api/keeper-ai/reviews/${newReviewId}/turn?terrarium=primary`).send({
        question: 'Next day question',
        consent: true
      });
      expect(turnRes.status).toBe(200);
    });

    test('fails closed when local authentication is disabled and no authentic human session is present', async () => {
      localAuthEnabledFlag = false;
      currentReqUser = null;

      const res = await request(app).post('/api/keeper-ai/models');
      expect(res.status).toBe(401);
      expect(res.body.code).toBe(ERROR_CODES.AUTH_REQUIRED);
    });
  });
});
