'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const express = require('express');
const request = require('supertest');

const { createKeeperAiService } = require('../lib/services/keeper-ai');
const { createKeeperAiRouter } = require('../routes/keeper-ai');
const { ERROR_CODES, LIMITS } = require('../lib/keeper-ai/constants');
const {
  PREPARATION_REASONS,
  PREPARATION_REASON_SET,
  createPreparationFailure,
  attachPreparation,
  serializePreparation
} = require('../lib/keeper-ai/preparation-failure');

describe('Keeper AI Preparation Failures and Serialization', () => {
  describe('Preparation Failure Unit Helper', () => {
    test('freezes the reason enum set with all 6 allowed reasons', () => {
      expect(Object.isFrozen(PREPARATION_REASONS)).toBe(true);
      expect(Object.isFrozen(PREPARATION_REASON_SET)).toBe(true);
      expect([...PREPARATION_REASONS]).toEqual([
        'saved_report_changed',
        'saved_report_missing',
        'saved_report_unavailable',
        'settings_changed',
        'restore_changed',
        'workspace_changed'
      ]);
    });

    test('createPreparationFailure returns frozen { reason } for allowed reasons and null otherwise', () => {
      for (const reason of PREPARATION_REASONS) {
        const failure = createPreparationFailure(reason);
        expect(failure).toEqual({ reason });
        expect(Object.isFrozen(failure)).toBe(true);
      }

      expect(createPreparationFailure('unknown_reason')).toBeNull();
      expect(createPreparationFailure('')).toBeNull();
      expect(createPreparationFailure(null)).toBeNull();
      expect(createPreparationFailure(undefined)).toBeNull();
      expect(createPreparationFailure(123)).toBeNull();
      expect(createPreparationFailure({})).toBeNull();
    });

    test('attachPreparation attaches preparation only when reason is valid and error is an object', () => {
      const err = new Error('Test');
      const attached = attachPreparation(err, 'settings_changed');
      expect(attached).toBe(err);
      expect(attached.preparation).toEqual({ reason: 'settings_changed' });

      const err2 = new Error('Test 2');
      attachPreparation(err2, 'invalid_reason');
      expect(err2.preparation).toBeUndefined();

      expect(attachPreparation(null, 'settings_changed')).toBeNull();
      expect(attachPreparation('not-an-object', 'settings_changed')).toBe('not-an-object');
      expect(attachPreparation([1, 2], 'settings_changed')).toEqual([1, 2]);
    });

    test('serializePreparation extracts only known reason for SNAPSHOT_MISMATCH non-auth 409 and sanitizes raw fields', () => {
      const err = {
        code: 'SNAPSHOT_MISMATCH',
        status: 409,
        preparation: {
          reason: 'saved_report_changed',
          raw_path: '/secret/path/to/report.json',
          raw_timestamp: '2026-10-15T12:00:00.000Z',
          leak: 'raw-data'
        }
      };

      const serialized = serializePreparation(err, 409, 'SNAPSHOT_MISMATCH');
      expect(serialized).toEqual({ reason: 'saved_report_changed' });
      expect(serialized.raw_path).toBeUndefined();
      expect(serialized.raw_timestamp).toBeUndefined();
      expect(serialized.leak).toBeUndefined();

      // Uses error.status when status param is not an integer
      expect(serializePreparation(err, null, 'SNAPSHOT_MISMATCH')).toEqual({ reason: 'saved_report_changed' });
      // Uses error.code when code param is not a string
      expect(serializePreparation(err, 409, null)).toEqual({ reason: 'saved_report_changed' });

      // Reject non-409 status
      expect(serializePreparation(err, 401)).toBeNull();
      expect(serializePreparation(err, 403)).toBeNull();
      expect(serializePreparation(err, 500)).toBeNull();

      // Reject non-SNAPSHOT_MISMATCH code
      expect(serializePreparation({ ...err, code: 'AUTH_REQUIRED' }, 409, 'AUTH_REQUIRED')).toBeNull();
      expect(serializePreparation({ ...err, code: 'FORBIDDEN' }, 409, 'FORBIDDEN')).toBeNull();
      expect(serializePreparation({ ...err, code: 'INVALID_BODY' }, 409, 'INVALID_BODY')).toBeNull();

      // Reject unknown reason or invalid preparation payload
      expect(serializePreparation({ ...err, preparation: { reason: 'unknown_reason' } }, 409)).toBeNull();
      expect(serializePreparation({ ...err, preparation: null }, 409)).toBeNull();
      expect(serializePreparation({ ...err, preparation: 'not-an-object' }, 409)).toBeNull();
      expect(serializePreparation({ ...err, preparation: [1, 2] }, 409)).toBeNull();
      expect(serializePreparation({ ...err, preparation: { reason: 123 } }, 409)).toBeNull();

      // Reject invalid error object
      expect(serializePreparation(null, 409)).toBeNull();
      expect(serializePreparation('error', 409)).toBeNull();
      expect(serializePreparation([], 409)).toBeNull();
    });
  });

  describe('End-to-End Preparation Lifecycle and Failure Reasons', () => {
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
    const viewerUser = { id: 'usr_viewer_1', role: 'viewer', name: 'Viewer' };

    let currentReqUser = ownerUser;
    let currentReqTPaths = { terrariumId: 'primary' };
    let scopeWithoutPaths = false;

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
              { date: '2026-10-14', notes: 'Active in evening' }
            ]
          }
        ]
      }
    };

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

    beforeEach(async () => {
      tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'keeper-ai-prep-test-'));
      notesDir = path.join(tmpDir, 'notes');
      fs.mkdirSync(notesDir, { recursive: true });

      currentRestoreEpoch = 1;
      mockClockTime = 1760529600000;
      localAuthEnabledFlag = true;
      currentReqUser = ownerUser;
      currentReqTPaths = { terrariumId: 'primary' };
      scopeWithoutPaths = false;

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
        resolveCurrentScope: req => ({ canonicalTerrariumId: req.tPaths.terrariumId || req.tPaths.terrarium?.id,
          workspaceKey: req.tPaths.workspaceKey || path.resolve(notesDir), ...(scopeWithoutPaths ? {} : { tPaths: req.tPaths }) }),
        getLocalAuthService: () => ({
          sessionFromRequest: (req) => {
            const user = req?.auth?.user || currentReqUser;
            if (!user || !localAuthEnabledFlag) return null;
            if (user.disabled || user.removed || user.revocation_pending) {
              return { user, session: { expiresAt: new Date(mockClockTime + 86400000).toISOString() } };
            }
            return {
              user,
              session: {
                id: `ses_${user.id}`,
                userId: user.id,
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
      app.use((req, res, next) => {
        req.auth = { user: currentReqUser };
        req.tPaths = currentReqTPaths;
        next();
      });

      const router = createKeeperAiRouter({ service: keeperAiService });
      app.use(router);

      // Set up genuine key, models, validation, and enable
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

      mockClockTime += 35000;
      mockFetch.mockResolvedValueOnce(makeMockResponse({ totalTokens: 100 }));
      mockFetch.mockResolvedValueOnce(makeMockResponse(createValidGenerateResponse(['ev_targets_1'])));
      await request(app).post('/api/keeper-ai/test');
      await request(app).put('/api/keeper-ai/settings').send({ enabled: true });

      mockFetch.mockClear();
    });

    afterEach(() => {
      fs.rmSync(tmpDir, { recursive: true, force: true });
      jest.restoreAllMocks();
    });

    test('exact stable success produces review context with ZERO Google provider calls', async () => {
      currentReqUser = keeperUser;

      const res = await request(app).post('/api/keeper-ai/reviews/prepare?terrarium=primary').send({
        saved_at: '2026-10-15T12:00:00.000Z',
        question: 'Are environmental parameters in target range?',
        include_notes: true
      });

      expect(res.status).toBe(200);
      expect(res.body.review_id).toBeDefined();
      expect(typeof res.body.review_id).toBe('string');
      expect(res.body.manifest).toBeDefined();
      expect(res.body.manifest.snapshot_id).toBeDefined();
      expect(res.body.manifest.evidence_count).toBeGreaterThan(0);
      expect(res.body.expires_at).toBeDefined();
      expect(res.body.limits).toBeDefined();
      expect(res.body.limits.input_tokens).toBe(1000000);
      expect(res.body.limits.output_tokens).toBe(LIMITS.OUTPUT_TOKENS);
      expect(res.body.limits.idle_minutes).toBe(LIMITS.IDLE_MINUTES);
      expect(res.body.limits.lifetime_minutes).toBe(LIMITS.LIFETIME_MINUTES);

      // ZERO calls to Google during prepare
      expect(mockFetch).not.toHaveBeenCalled();

      // Context is created and retrievable via getEvidence (verifies created, not replaced)
      const evidenceRes = await request(app).get(`/api/keeper-ai/reviews/${res.body.review_id}/evidence/ev_targets_1?terrarium=primary`);
      expect(evidenceRes.status).toBe(200);
      expect(evidenceRes.body.id).toBe('ev_targets_1');
    });

    test('failure reason: restore_changed', async () => {
      currentReqUser = keeperUser;
      diagnosticService.getLatestReport.mockImplementation(async () => {
        currentRestoreEpoch++; // Restore occurs concurrently during retrieval
        return validReportSnapshot;
      });

      const res = await request(app).post('/api/keeper-ai/reviews/prepare?terrarium=primary').send({
        saved_at: '2026-10-15T12:00:00.000Z',
        question: 'Are targets met?'
      });

      expect(res.status).toBe(409);
      expect(res.body.code).toBe(ERROR_CODES.SNAPSHOT_MISMATCH);
      expect(res.body.preparation).toEqual({ reason: 'restore_changed' });
      expect(mockFetch).not.toHaveBeenCalled();
    });

    test('failure reason: workspace_changed', async () => {
      currentReqUser = keeperUser;
      diagnosticService.getLatestReport.mockImplementation(async (tPaths) => {
        if (tPaths) tPaths.workspaceKey = 'changed-workspace-key';
        return validReportSnapshot;
      });

      const res = await request(app).post('/api/keeper-ai/reviews/prepare?terrarium=primary').send({
        saved_at: '2026-10-15T12:00:00.000Z',
        question: 'Are targets met?'
      });

      expect(res.status).toBe(409);
      expect(res.body.code).toBe(ERROR_CODES.SNAPSHOT_MISMATCH);
      expect(res.body.preparation).toEqual({ reason: 'workspace_changed' });
      expect(mockFetch).not.toHaveBeenCalled();
    });

    test('failure reason: settings_changed', async () => {
      currentReqUser = keeperUser;
      diagnosticService.getLatestReport.mockImplementation(async () => {
        // Change settings concurrently during report fetch
        await keeperAiService.updateSettings({
          req: { auth: { user: ownerUser } },
          body: { enabled: false }
        });
        return validReportSnapshot;
      });

      const res = await request(app).post('/api/keeper-ai/reviews/prepare?terrarium=primary').send({
        saved_at: '2026-10-15T12:00:00.000Z',
        question: 'Are targets met?'
      });

      expect(res.status).toBe(409);
      expect(res.body.code).toBe(ERROR_CODES.SNAPSHOT_MISMATCH);
      expect(res.body.preparation).toEqual({ reason: 'settings_changed' });
      expect(mockFetch).not.toHaveBeenCalled();
    });

    test('failure reason: saved_report_missing (null, absent, missing)', async () => {
      currentReqUser = keeperUser;

      // 1. null report
      diagnosticService.getLatestReport.mockResolvedValueOnce(null);
      let res = await request(app).post('/api/keeper-ai/reviews/prepare?terrarium=primary').send({
        saved_at: '2026-10-15T12:00:00.000Z',
        question: 'Are targets met?'
      });
      expect(res.status).toBe(409);
      expect(res.body.code).toBe(ERROR_CODES.SNAPSHOT_MISMATCH);
      expect(res.body.preparation).toEqual({ reason: 'saved_report_missing' });

      // 2. status absent
      diagnosticService.getLatestReport.mockResolvedValueOnce({ status: 'absent' });
      res = await request(app).post('/api/keeper-ai/reviews/prepare?terrarium=primary').send({
        saved_at: '2026-10-15T12:00:00.000Z',
        question: 'Are targets met?'
      });
      expect(res.status).toBe(409);
      expect(res.body.code).toBe(ERROR_CODES.SNAPSHOT_MISMATCH);
      expect(res.body.preparation).toEqual({ reason: 'saved_report_missing' });

      // 3. status missing
      diagnosticService.getLatestReport.mockResolvedValueOnce({ status: 'missing' });
      res = await request(app).post('/api/keeper-ai/reviews/prepare?terrarium=primary').send({
        saved_at: '2026-10-15T12:00:00.000Z',
        question: 'Are targets met?'
      });
      expect(res.status).toBe(409);
      expect(res.body.code).toBe(ERROR_CODES.SNAPSHOT_MISMATCH);
      expect(res.body.preparation).toEqual({ reason: 'saved_report_missing' });
    });

    test('failure reason: saved_report_unavailable (unavailable or non-saved status)', async () => {
      currentReqUser = keeperUser;

      // 1. status unavailable
      diagnosticService.getLatestReport.mockResolvedValueOnce({ status: 'unavailable' });
      let res = await request(app).post('/api/keeper-ai/reviews/prepare?terrarium=primary').send({
        saved_at: '2026-10-15T12:00:00.000Z',
        question: 'Are targets met?'
      });
      expect(res.status).toBe(409);
      expect(res.body.code).toBe(ERROR_CODES.SNAPSHOT_MISMATCH);
      expect(res.body.preparation).toEqual({ reason: 'saved_report_unavailable' });

      // 2. unexpected non-saved status
      diagnosticService.getLatestReport.mockResolvedValueOnce({ status: 'error' });
      res = await request(app).post('/api/keeper-ai/reviews/prepare?terrarium=primary').send({
        saved_at: '2026-10-15T12:00:00.000Z',
        question: 'Are targets met?'
      });
      expect(res.status).toBe(409);
      expect(res.body.code).toBe(ERROR_CODES.SNAPSHOT_MISMATCH);
      expect(res.body.preparation).toEqual({ reason: 'saved_report_unavailable' });
    });

    test('failure reason: saved_report_changed (timestamp or terrarium mismatch)', async () => {
      currentReqUser = keeperUser;

      // 1. timestamp mismatch
      let res = await request(app).post('/api/keeper-ai/reviews/prepare?terrarium=primary').send({
        saved_at: '2026-10-14T10:00:00.000Z',
        question: 'Are targets met?'
      });
      expect(res.status).toBe(409);
      expect(res.body.code).toBe(ERROR_CODES.SNAPSHOT_MISMATCH);
      expect(res.body.preparation).toEqual({ reason: 'saved_report_changed' });

      // 2. scope id mismatch in saved report
      diagnosticService.getLatestReport.mockResolvedValueOnce({
        ...validReportSnapshot,
        report: {
          ...validReportSnapshot.report,
          scope: { id: 'other-terrarium', kind: 'enclosure' }
        }
      });
      res = await request(app).post('/api/keeper-ai/reviews/prepare?terrarium=primary').send({
        saved_at: '2026-10-15T12:00:00.000Z',
        question: 'Are targets met?'
      });
      expect(res.status).toBe(409);
      expect(res.body.code).toBe(ERROR_CODES.SNAPSHOT_MISMATCH);
      expect(res.body.preparation).toEqual({ reason: 'saved_report_changed' });
    });

    test('invalid transported projection is rejected before context creation or provider work', async () => {
      currentReqUser = keeperUser;
      scopeWithoutPaths = true;
      const releaseLease = jest.fn();
      diagnosticService.getLatestReportProjection = jest.fn().mockResolvedValue({
        status: 'saved', scope: { id: 'primary', kind: 'enclosure' }, saved_at: '2026-10-15T12:00:00.000Z',
        projection: { snapshotId: 'snapshot-id', projectionText: 'bounded', evidenceMap: new Map(),
          manifest: { snapshot_id: 'snapshot-id', model: { id: 'gemini-other', name: 'Other model' } } },
        releaseLease
      });

      const res = await request(app).post('/api/keeper-ai/reviews/prepare?terrarium=primary').send({
        saved_at: '2026-10-15T12:00:00.000Z', question: 'Are targets met?'
      });

      expect(res.status).toBe(409);
      expect(res.body.code).toBe(ERROR_CODES.SNAPSHOT_MISMATCH);
      expect(res.body.preparation).toEqual({ reason: 'saved_report_unavailable' });
      expect(diagnosticService.getLatestReportProjection).toHaveBeenCalledWith(expect.anything(), 'primary', expect.objectContaining({
        includeNotes: false, model: { id: 'gemini-2.5-flash', name: 'Gemini 2.5 Flash' }
      }));
      expect(mockFetch).not.toHaveBeenCalled();
      expect(releaseLease).toHaveBeenCalledTimes(1);
      scopeWithoutPaths = false;
    });

    test('unconfirmed executor descriptor closure cannot create a Keeper review', async () => {
      currentReqUser = keeperUser;
      diagnosticService.getLatestReportProjection = jest.fn().mockRejectedValue(
        Object.assign(new Error('projection descriptor close is unconfirmed'), { code: 'REPORT_STREAM_FAILED' }));

      const res = await request(app).post('/api/keeper-ai/reviews/prepare?terrarium=primary').send({
        saved_at: '2026-10-15T12:00:00.000Z', question: 'Are targets met?'
      });

      expect(res.status).toBe(500);
      expect(res.body.review_id).toBeUndefined();
      expect(diagnosticService.getLatestReportProjection).toHaveBeenCalledTimes(1);
      expect(mockFetch).not.toHaveBeenCalled();
    });

    test('rejects auth diagnostic leak: auth and forbidden errors never return preparation', async () => {
      // 1. Missing auth
      currentReqUser = null;
      let res = await request(app).post('/api/keeper-ai/reviews/prepare?terrarium=primary').send({
        saved_at: '2026-10-15T12:00:00.000Z',
        question: 'Are targets met?'
      });
      expect(res.status).toBe(401);
      expect(res.body.code).toBe(ERROR_CODES.AUTH_REQUIRED);
      expect(res.body.preparation).toBeUndefined();

      // 2. Insufficient role (viewer)
      currentReqUser = viewerUser;
      res = await request(app).post('/api/keeper-ai/reviews/prepare?terrarium=primary').send({
        saved_at: '2026-10-15T12:00:00.000Z',
        question: 'Are targets met?'
      });
      expect(res.status).toBe(403);
      expect(res.body.code).toBe(ERROR_CODES.FORBIDDEN);
      expect(res.body.preparation).toBeUndefined();

      // 3. Missing terrarium scope parameter
      currentReqUser = keeperUser;
      res = await request(app).post('/api/keeper-ai/reviews/prepare').send({
        saved_at: '2026-10-15T12:00:00.000Z',
        question: 'Are targets met?'
      });
      expect(res.status).toBe(403);
      expect(res.body.code).toBe(ERROR_CODES.FORBIDDEN);
      expect(res.body.preparation).toBeUndefined();
    });

    test('generic and validation errors do not include preparation', async () => {
      currentReqUser = keeperUser;

      // INVALID_BODY: missing saved_at
      let res = await request(app).post('/api/keeper-ai/reviews/prepare?terrarium=primary').send({
        question: 'Are targets met?'
      });
      expect(res.status).toBe(400);
      expect(res.body.code).toBe('INVALID_BODY');
      expect(res.body.preparation).toBeUndefined();

      // QUESTION_REQUIRED
      res = await request(app).post('/api/keeper-ai/reviews/prepare?terrarium=primary').send({
        saved_at: '2026-10-15T12:00:00.000Z',
        question: '   '
      });
      expect(res.status).toBe(400);
      expect(res.body.code).toBe(ERROR_CODES.QUESTION_REQUIRED);
      expect(res.body.preparation).toBeUndefined();

      // KEEPER_AI_DISABLED
      currentReqUser = ownerUser;
      await request(app).put('/api/keeper-ai/settings').send({ enabled: false });

      currentReqUser = keeperUser;
      res = await request(app).post('/api/keeper-ai/reviews/prepare?terrarium=primary').send({
        saved_at: '2026-10-15T12:00:00.000Z',
        question: 'Are targets met?'
      });
      expect(res.status).toBe(400);
      expect(res.body.code).toBe(ERROR_CODES.KEEPER_AI_DISABLED);
      expect(res.body.preparation).toBeUndefined();
    });
  });
});
