'use strict';

const fs = require('fs');
const path = require('path');
const express = require('express');
const request = require('supertest');

const { createKeeperAiService } = require('../lib/services/keeper-ai');
const { createKeeperAiRouter } = require('../routes/keeper-ai');
const { createStateFile } = require('../lib/keeper-ai/state-file');
const { createStateStore } = require('../lib/keeper-ai/state-store');
const { createAuthScopeRuntime } = require('../lib/keeper-ai/state-auth-runtime');
const { createReviewContextStore } = require('../lib/keeper-ai/review-context-store');
const { buildReportProjection } = require('../lib/keeper-ai/report-projection');
const { LIMITS, STATE_FILE_NAME } = require('../lib/keeper-ai/constants');
const { makeMockResponse, createRuntimeFixture } = require('./helpers/keeper-ai-runtime-fixture');

describe('Keeper AI Service & Core Modules Complete Branch Coverage', () => {
  let fixture;
  let mockFetch;
  let diagnosticService;

  beforeEach(() => {
    fixture = createRuntimeFixture({ prefix: 'keeper-svc-cov-' });
    mockFetch = jest.fn();
    diagnosticService = {
      getLatestReport: jest.fn().mockImplementation(async () => fixture.createStandardReport('primary'))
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
      resolveCurrentIdentity: fixture.resolveCurrentIdentity,
      resolveCurrentScope: fixture.resolveCurrentScope,
      fetch: mockFetch,
      clock: fixture.getClockTime,
      ...custom
    });
  }

  async function activateService(svc, ownerReq, model = 'gemini-2.5-flash') {
    await svc.setKey({ req: ownerReq, body: { key: 'AIzaSyD-valid-100cov-key-12345', consent: true } });
    fixture.advanceClock(35000);
    mockFetch.mockResolvedValueOnce(makeMockResponse(fixture.createStandardCatalogResponse([model, 'gemini-1.5-flash'])));
    await svc.listModels({ req: ownerReq });
    await svc.updateSettings({ req: ownerReq, body: { model } });

    fixture.advanceClock(35000);
    mockFetch.mockResolvedValueOnce(makeMockResponse({ totalTokens: 100 }));
    mockFetch.mockResolvedValueOnce(makeMockResponse(fixture.createStandardCandidateResponse()));
    await svc.runTest({ req: ownerReq });
    await svc.updateSettings({ req: ownerReq, body: { enabled: true } });
  }

  test('routes/keeper-ai error handler handles destroyed responses, custom status, and retryAfter', async () => {
    const { createKeeperAiRouter } = require('../routes/keeper-ai');
    let injectedError;
    const mockService = {
      getStatus: jest.fn().mockImplementation(() => { throw injectedError; })
    };
    const router = createKeeperAiRouter({ service: mockService });

    // 1. Error with destroyed response (catch block line 28 if (!res.destroyed) false branch)
    const req = { method: 'GET', url: '/api/keeper-ai/status', tPaths: { demo: false } };
    const destroyedRes = {
      set: jest.fn(),
      status: jest.fn().mockReturnThis(),
      json: jest.fn().mockReturnThis(),
      once: jest.fn(),
      removeListener: jest.fn(),
      destroyed: true
    };
    injectedError = Object.assign(new Error('Test error'), { code: 'TEST_ERROR', status: 400 });
    const handler = router.stack.find(l => l.route?.path === '/api/keeper-ai/status')?.route?.stack[0]?.handle;
    await handler(req, destroyedRes, () => {});
    expect(destroyedRes.json).not.toHaveBeenCalled();

    // 2. GOOGLE_API_ERROR with status 401 mapped to 502 (line 26)
    const app = express();
    app.use(express.json());
    app.use(createKeeperAiRouter({ service: mockService }));
    injectedError = Object.assign(new Error('Google 401'), { code: 'GOOGLE_API_ERROR', status: 401 });
    const res502 = await request(app).get('/api/keeper-ai/status');
    expect(res502.status).toBe(502);

    // 3. Error with status out of range (< 400 or > 599) falls back to 500
    injectedError = Object.assign(new Error('Status 200 error'), { code: 'TEST_ERR', status: 200 });
    const resOutOfRange = await request(app).get('/api/keeper-ai/status');
    expect(resOutOfRange.status).toBe(500);
  });

  test('lib/services/keeper-ai.js exercises candidate lookup, prompt token check, thinking level fallback, and body errors', async () => {
    const ownerReq = fixture.createMockReq({ userId: 'usr_owner_cov', role: 'owner' });
    const keeperReq = fixture.createMockReq({ userId: 'usr_keeper_cov', role: 'keeper' });
    const svc = createTestService();

    // 1. candidate: when state.model is not in catalog -> throws INVALID_SETTINGS (line 46)
    const store = createStateStore({ notesDir: fixture.notesDir, clock: fixture.getClockTime });
    store.mutateState(fresh => {
      fresh.key = 'valid-key';
      fresh.key_revision = 'rev-1';
      fresh.model = 'gemini-nonexistent';
      fresh.catalog_key_revision = 'rev-1';
      fresh.catalog_models = [{ id: 'gemini-2.5-flash', name: 'Gemini', input_token_limit: 1000000, output_token_limit: 8192 }];
    });
    await expect(svc.runTest({ req: ownerReq })).rejects.toMatchObject({ code: 'INVALID_SETTINGS', status: 400 });

    // 2. updateSettings: invalid body (lines 39-40, 107)
    expect(() => svc.updateSettings({ req: ownerReq, body: 'not-an-object' })).toThrow('INVALID_BODY');
    expect(() => svc.updateSettings({ req: ownerReq, body: [1, 2] })).toThrow('INVALID_BODY');
    expect(() => svc.updateSettings({ req: ownerReq, body: { enabled: 'not-a-bool' } })).toThrow('INVALID_SETTINGS');

    // 3. Activate service with gemini-1.5-flash (line 138: model.id without gemini-3/4 or argon thinkingLevel is undefined)
    await activateService(svc, ownerReq, 'gemini-1.5-flash');

    // 4. prepareReview: question too long & include_notes non-boolean (lines 179, 191)
    await expect(svc.prepareReview({
      req: keeperReq,
      query: { terrarium: 'primary' },
      body: { saved_at: '2026-10-15T12:00:00.000Z', question: 'X'.repeat(LIMITS.MAX_QUESTION_CHARS + 1) }
    })).rejects.toMatchObject({ code: 'QUESTION_TOO_LONG' });

    await expect(svc.prepareReview({
      req: keeperReq,
      query: { terrarium: 'primary' },
      body: { saved_at: '2026-10-15T12:00:00.000Z', question: 'Q', include_notes: 'yes' }
    })).rejects.toMatchObject({ code: 'INVALID_BODY' });

    // 5. generate: promptTokenCount exceeds LIMITS.INPUT_TOKENS on candidate result (line 150)
    const prep = await svc.prepareReview({
      req: keeperReq,
      query: { terrarium: 'primary' },
      body: { saved_at: '2026-10-15T12:00:00.000Z', question: 'Valid Q' }
    });

    fixture.advanceClock(35000);
    mockFetch.mockResolvedValueOnce(makeMockResponse({ totalTokens: 100 }));
    mockFetch.mockResolvedValueOnce(makeMockResponse({
      candidates: [{ finishReason: 'STOP', content: { parts: [{ text: JSON.stringify({ answer: 'ok', evidence_backed_findings: [], missing_limited_evidence: [], manual_questions_checks: [], approved_source_views: [] }) }] } }],
      usageMetadata: { promptTokenCount: LIMITS.INPUT_TOKENS + 500, candidatesTokenCount: 10, totalTokenCount: LIMITS.INPUT_TOKENS + 510 }
    }));

    await expect(svc.turnReview({
      req: keeperReq,
      reviewId: prep.review_id,
      body: { consent: true, question: 'Valid Q' }
    })).rejects.toMatchObject({ code: 'INPUT_TOKEN_LIMIT_EXCEEDED', status: 400 });
  });

  test('state-file: exercises write failure and mutation conflict branches', () => {
    // 1. write fails on count <= 0 (line 68)
    const resolvedNotes = path.resolve(fixture.notesDir);
    const resolvedAuth = path.join(resolvedNotes, 'auth');
    let fdSeq = 10;
    const mockFs = {
      constants: fs.constants,
      openSync: jest.fn().mockImplementation(() => ++fdSeq),
      fstatSync: jest.fn().mockImplementation(fd => ({
        isFile: () => fd > 12,
        isDirectory: () => fd <= 12,
        uid: process.getuid(),
        mode: fd <= 12 ? 0o700 : 0o600,
        dev: 1,
        ino: fd,
        nlink: 1,
        size: 0
      })),
      lstatSync: jest.fn().mockImplementation(p => {
        const isDir = !p.includes('state.json') && !p.includes('.tmp');
        return {
          isFile: () => !isDir,
          isDirectory: () => isDir,
          uid: process.getuid(),
          mode: isDir ? 0o700 : 0o600,
          dev: 1,
          ino: 1,
          nlink: 1,
          size: 0
        };
      }),
      readlinkSync: jest.fn().mockImplementation(procPath => {
        if (procPath.endsWith('/11')) return resolvedNotes;
        if (procPath.endsWith('/12')) return resolvedAuth;
        return resolvedAuth;
      }),
      writeSync: jest.fn().mockReturnValue(0), // line 68 triggers STATE_WRITE_FAILED
      closeSync: jest.fn(),
      unlinkSync: jest.fn(),
      realpathSync: jest.fn().mockImplementation(p => path.resolve(p)),
      fsyncSync: jest.fn()
    };

    const sf = createStateFile({
      fs: mockFs,
      path,
      crypto: require('crypto'),
      notesDir: fixture.notesDir,
      filename: STATE_FILE_NAME,
      limit: 1000
    });

    expect(() => sf.write('test data')).toThrow(expect.objectContaining({ code: 'STATE_WRITE_FAILED' }));
  });

  test('state-auth-runtime: exercises getAuthority with role demo and unauthenticated paths', () => {
    // 1. demo in getAuthority (lines 16-18)
    const rtDemo = createAuthScopeRuntime({
      resolveCurrentIdentity: () => ({ isDemo: true })
    });
    expect(rtDemo.getAuthority({ tPaths: { demo: false } })).toEqual({ authenticated: false });
    expect(rtDemo.getAuthority({ tPaths: { demo: true } })).toEqual({ authenticated: false, isDemo: true });

    // 2. null user in resolveCurrentIdentity (lines 19-20)
    const rtNullUser = createAuthScopeRuntime({
      resolveCurrentIdentity: () => ({ authenticated: true, user: null })
    });
    expect(rtNullUser.getAuthority({ tPaths: { demo: false } })).toEqual({ authenticated: false });

    // 3. Local Auth enabled, authSvc without sessionFromRequest function returns unauthenticated (line 19)
    const rtNoFunc = createAuthScopeRuntime({
      localAuthEnabled: () => true,
      getLocalAuthService: () => ({}) // not a function
    });
    expect(rtNoFunc.getAuthority({ user: { id: 'u_user', role: 'keeper' } })).toEqual({
      authenticated: false
    });
  });

  test('report-projection: exercises remaining <= 0 and copyEvidenceValue failure in add()', () => {
    // Create an artificial report with non-optional sections that trigger PROJECTION_TOO_LARGE
    expect(() => buildReportProjection({
      report: {
        scope: { id: 't_huge' },
        sections: [
          {
            key: 'targets',
            state: 'included',
            records: [
              { temperature_day: { min_c: 24, max_c: 28 }, huge: 'Y'.repeat(120000) }
            ]
          }
        ]
      },
      savedAt: '2026-10-15T12:00:00Z'
    })).toThrow('PROJECTION_TOO_LARGE');
  });
});
