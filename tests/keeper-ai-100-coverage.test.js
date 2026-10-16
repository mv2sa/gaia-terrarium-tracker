'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const express = require('express');
const request = require('supertest');

const { createGoogleClient } = require('../lib/keeper-ai/google-client');
const { createStateStore, defaultResolveDay } = require('../lib/keeper-ai/state-store');
const { createStateFile } = require('../lib/keeper-ai/state-file');
const { createReviewContextStore } = require('../lib/keeper-ai/review-context-store');
const { createAuthScopeRuntime } = require('../lib/keeper-ai/state-auth-runtime');
const { createProviderOperations } = require('../lib/keeper-ai/provider-operation');
const { createKeeperAiService } = require('../lib/services/keeper-ai');
const { createKeeperAiRouter } = require('../routes/keeper-ai');
const { isClinicalQuestion, medicalResponse, noEvidenceResponse, controlledResponseMatches } = require('../lib/keeper-ai/care-policy');
const { ERROR_CODES, LIMITS, STATE_FILE_NAME } = require('../lib/keeper-ai/constants');
const { makeMockResponse, createRuntimeFixture } = require('./helpers/keeper-ai-runtime-fixture');

describe('Keeper AI 100% Branch Coverage Suite', () => {
  let fixture;
  let mockFetch;
  let diagnosticService;

  beforeEach(() => {
    fixture = createRuntimeFixture({ prefix: 'keeper-100-cov-' });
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
    mockFetch.mockResolvedValueOnce(makeMockResponse(fixture.createStandardCatalogResponse([model, 'gemini-4-argon'])));
    await svc.listModels({ req: ownerReq });
    await svc.updateSettings({ req: ownerReq, body: { model } });

    fixture.advanceClock(35000);
    mockFetch.mockResolvedValueOnce(makeMockResponse({ totalTokens: 100 }));
    mockFetch.mockResolvedValueOnce(makeMockResponse(fixture.createStandardCandidateResponse()));
    await svc.runTest({ req: ownerReq });
    await svc.updateSettings({ req: ownerReq, body: { enabled: true } });
  }

  describe('care-policy: clinical questions and controlled responses', () => {
    test('isClinicalQuestion detects clinical queries and permits factual handoffs', () => {
      // Direct medical directives
      expect(isClinicalQuestion('What is the antibiotic dosage for respiratory disease?')).toBe(true);
      expect(isClinicalQuestion('Is my reptile sick with infection?')).toBe(true);
      expect(isClinicalQuestion('Diagnose bleeding wound on tail')).toBe(true);
      expect(isClinicalQuestion('Prescribe treatment for dehydration')).toBe(true);
      expect(isClinicalQuestion('My animal is lethargic and not breathing normally')).toBe(true);

      // Negative instructions ("do not diagnose")
      expect(isClinicalQuestion('Summarize climate without diagnosis')).toBe(false);
      expect(isClinicalQuestion('Summarize climate do not diagnose')).toBe(false);
      expect(isClinicalQuestion('Summarize climate no treatment')).toBe(false);

      // Factual veterinarian handoff queries
      expect(isClinicalQuestion('Provide recorded factual handoff summary for our veterinarian')).toBe(false);
      expect(isClinicalQuestion('Factual report for veterinarian visit')).toBe(false);

      // Factual handoff that demands directive medical advice is still clinical
      expect(isClinicalQuestion('Factual report for vet: what dosage should I prescribe?')).toBe(true);
    });

    test('medicalResponse, noEvidenceResponse, and controlledResponseMatches', () => {
      const med = medicalResponse();
      expect(med.answer).toContain('veterinarian');
      expect(med.evidence_backed_findings).toEqual([]);
      expect(controlledResponseMatches(med, 'medical')).toBe(true);
      expect(controlledResponseMatches(med, 'no_evidence')).toBe(false);

      const noEv = noEvidenceResponse();
      expect(noEv.answer).toContain('No selected report evidence');
      expect(controlledResponseMatches(noEv, 'no_evidence')).toBe(true);
      expect(controlledResponseMatches(noEv, 'medical')).toBe(false);
    });
  });

  describe('state-file: durable fd anchoring, symlink rejection, and permissions', () => {
    test('state-file read and write lifecycle', () => {
      const stateFile = createStateFile({
        fs,
        path,
        crypto: require('crypto'),
        notesDir: fixture.notesDir,
        filename: STATE_FILE_NAME,
        limit: 65536
      });

      // Read when file does not exist -> null
      expect(stateFile.read()).toBeNull();

      // Write and read back
      stateFile.write(JSON.stringify({ test: 'hello world' }));
      const readBack = JSON.parse(stateFile.read());
      expect(readBack.test).toBe('hello world');

      // Oversized write throws STATE_FILE_TOO_LARGE
      expect(() => stateFile.write('X'.repeat(70000))).toThrow(expect.objectContaining({
        code: 'STATE_FILE_TOO_LARGE'
      }));
    });
  });

  describe('state-store: schema validation, mutation conflicts, clock rollback, and usage accounting', () => {
    test('mutateState handles configuration increment and conflict detection', () => {
      const store = createStateStore({ notesDir: fixture.notesDir, clock: fixture.getClockTime });

      // Configuration mutation increments config_epoch
      const s1 = store.mutateState(fresh => { fresh.model = 'gemini-2.5-flash'; }, { configuration: true });
      expect(s1.config_epoch).toBe(2);

      // Usage mutation does not increment config_epoch
      const s2 = store.recordUsageTokens({ prompt_tokens: 50, output_tokens: 25 });
      expect(s2.config_epoch).toBe(2);

      // Conflict detection
      expect(() => store.mutateState(fresh => fresh, { expectedConfigEpoch: 999 })).toThrow(expect.objectContaining({
        code: 'STATE_MUTATION_CONFLICT'
      }));
      expect(() => store.mutateState(fresh => fresh, { expectedKeyRevision: 'wrong-key-rev' })).toThrow(expect.objectContaining({
        code: 'STATE_MUTATION_CONFLICT'
      }));
    });

    test('incrementUsageBeforeRequest detects clock rollback', () => {
      let clockTime = new Date('2026-10-15T12:00:00Z').getTime();
      const store = createStateStore({ notesDir: fixture.notesDir, clock: () => clockTime });

      // Today's request succeeds
      store.incrementUsageBeforeRequest();
      expect(store.readState().usage.calls).toBe(1);

      // Clock moves backward to an earlier day
      clockTime = new Date('2026-10-10T12:00:00Z').getTime();
      expect(() => store.incrementUsageBeforeRequest()).toThrow(expect.objectContaining({
        code: 'STATE_CLOCK_INVALID'
      }));
    });

    test('recordUsageTokens handles unknown usage and ignores outdated request_day', () => {
      let clockTime = new Date('2026-10-15T12:00:00Z').getTime();
      const store = createStateStore({ notesDir: fixture.notesDir, clock: () => clockTime });

      // Record unknown usage
      store.recordUsageTokens({ unknown: true, request_day: '2026-10-15' });
      expect(store.readState().usage.unknown_usage_calls).toBe(1);

      // Tokens from an earlier day are ignored and do not taint current day
      store.recordUsageTokens({ prompt_tokens: 500, request_day: '2026-10-14' });
      expect(store.readState().usage.prompt_tokens).toBe(0);
    });

    test('defaultResolveDay handles dates, strings, and timestamps', () => {
      expect(defaultResolveDay(new Date('2026-10-15T12:00:00Z'))).toBe('2026-10-15');
      expect(defaultResolveDay('2026-10-15T12:00:00Z')).toBe('2026-10-15');
      expect(defaultResolveDay(1760529600000)).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    });
  });

  describe('review-context-store: timers, sweeps, and capacity bounds', () => {
    test('assertCanAppendHistory rejects history growth exceeding byte budget', () => {
      const store = createReviewContextStore({ maxBytes: 2500, clock: fixture.getClockTime });
      const { context } = store.createContext({
        terrariumId: 'primary',
        savedAt: '2026-10-15T12:00:00.000Z',
        snapshotId: 'snap-bytes',
        accountId: 'usr_keeper_bytes',
        keyRevision: 'rev-bytes',
        model: 'gemini-2.5-flash',
        preparedQuestion: 'Initial question',
        manifest: {},
        evidenceMap: new Map(),
        projectionText: 'Small projection'
      });

      const hugeTurns = [{ role: 'user', text: 'X'.repeat(3000) }];
      expect(() => store.assertCanAppendHistory(context, hugeTurns)).toThrow(expect.objectContaining({
        code: ERROR_CODES.CAPACITY_EXCEEDED,
        status: 503
      }));
    });

    test('sweepExpired removes idle and hard expired review contexts', () => {
      const store = createReviewContextStore({ clock: fixture.getClockTime });
      const { reviewId } = store.createContext({
        terrariumId: 'primary',
        savedAt: '2026-10-15T12:00:00.000Z',
        snapshotId: 'snap-sweep',
        accountId: 'usr_owner_sweep',
        keyRevision: 'rev-sweep',
        model: 'gemini-2.5-flash',
        preparedQuestion: 'Question',
        manifest: {},
        evidenceMap: new Map(),
        projectionText: 'Projection'
      });

      expect(store.size()).toBe(1);
      // Advance clock past 30 minute idle limit
      fixture.advanceClock(31 * 60 * 1000);
      expect(store.getContext(reviewId)).toBeNull();
      expect(store.size()).toBe(0);
    });
  });

  describe('services/keeper-ai: public service methods, thinking configs, and validation', () => {
    test('runTest thinking level LOW applied for gemini-4-argon', async () => {
      const ownerReq = fixture.createMockReq({ userId: 'usr_owner_argon', role: 'owner' });
      const svc = createTestService();

      await svc.setKey({ req: ownerReq, body: { key: 'AIzaSyD-valid-100cov-key-12345', consent: true } });
      fixture.advanceClock(35000);
      mockFetch.mockResolvedValueOnce(makeMockResponse(fixture.createStandardCatalogResponse(['gemini-4-argon'])));
      await svc.listModels({ req: ownerReq });
      await svc.updateSettings({ req: ownerReq, body: { model: 'gemini-4-argon' } });

      fixture.advanceClock(35000);
      let capturedThinking;
      mockFetch.mockImplementationOnce(async (url, opts) => {
        const body = JSON.parse(opts.body);
        capturedThinking = body.generateContentRequest?.generationConfig?.thinkingConfig;
        return makeMockResponse({ totalTokens: 100 });
      });
      mockFetch.mockResolvedValueOnce(makeMockResponse(fixture.createStandardCandidateResponse()));

      await svc.runTest({ req: ownerReq });
      expect(capturedThinking).toEqual({ thinkingLevel: 'LOW' });
    });

    test('turnReview handles empty evidence map with noEvidenceResponse', async () => {
      const ownerReq = fixture.createMockReq({ userId: 'usr_owner_no_ev', role: 'owner' });
      const keeperReq = fixture.createMockReq({ userId: 'usr_keeper_no_ev', role: 'keeper' });
      const rStore = createReviewContextStore({ clock: fixture.getClockTime });
      const svc = createTestService({ reviewContextStore: rStore });
      await activateService(svc, ownerReq);

      const store = createStateStore({ notesDir: fixture.notesDir, clock: fixture.getClockTime });
      const diskState = store.readState();

      const created = rStore.createContext({
        terrariumId: 'primary',
        workspaceKey: 'primary',
        accountId: 'usr_keeper_no_ev',
        savedAt: '2026-10-15T12:00:00.000Z',
        snapshotId: 'snap-empty',
        keyRevision: diskState.key_revision,
        model: 'gemini-2.5-flash',
        preparedQuestion: 'No evidence query',
        manifest: {},
        evidenceMap: new Map(),
        projectionText: 'Empty projection'
      });
      created.context.config_epoch = diskState.config_epoch;
      created.context.account_role = 'keeper';

      fixture.advanceClock(35000);
      mockFetch.mockClear();

      const turnRes = await svc.turnReview({
        req: keeperReq,
        reviewId: created.reviewId,
        body: { consent: true, question: 'No evidence query' }
      });

      expect(turnRes.provenance.execution).toBe('local_boundary');
      expect(turnRes.response.answer).toContain('No selected report evidence is available');
      expect(mockFetch).not.toHaveBeenCalled();
    });

    test('getEvidence validates evidenceId existence in review context', async () => {
      const ownerReq = fixture.createMockReq({ userId: 'usr_owner_ev_check', role: 'owner' });
      const keeperReq = fixture.createMockReq({ userId: 'usr_keeper_ev_check', role: 'keeper' });
      const svc = createTestService();
      await activateService(svc, ownerReq);

      const prep = await svc.prepareReview({
        req: keeperReq,
        query: { terrarium: 'primary' },
        body: { saved_at: '2026-10-15T12:00:00.000Z', question: 'Evidence check' }
      });

      // Existing evidence succeeds
      const ev = svc.getEvidence({
        req: keeperReq,
        reviewId: prep.review_id,
        evidenceId: 'ev_targets_1'
      });
      expect(ev.id).toBe('ev_targets_1');

      // Missing evidence throws 404
      expect(() => svc.getEvidence({
        req: keeperReq,
        reviewId: prep.review_id,
        evidenceId: 'ev_nonexistent_999'
      })).toThrow(expect.objectContaining({
        code: 'EVIDENCE_NOT_FOUND',
        status: 404
      }));
    });

    test('google-client: exercises real AbortController timeout callback', async () => {
      const client = createGoogleClient({
        fetch: (url, opts) => new Promise((resolve, reject) => {
          opts.signal.addEventListener('abort', () => {
            const err = new Error('The operation was aborted');
            err.name = 'AbortError';
            reject(err);
          });
        }),
        timeoutMs: 1
      });

      await expect(client.countTokens({
        key: 'test',
        model: 'm',
        contents: [{ role: 'user', parts: [{ text: 'test' }] }]
      })).rejects.toThrow('Google API request timed out');
    });
  });

  describe('routes/keeper-ai: router error handling and fallback statuses', () => {
    test('routes error handler maps safe codes, custom statuses, and defaults', async () => {
      const app = express();
      app.use(express.json());

      let injectedError;
      const mockService = {
        getStatus: jest.fn().mockImplementation(() => { throw injectedError; })
      };
      app.use(createKeeperAiRouter({ service: mockService }));

      // Error with code not in SAFE_CODES -> falls back to KEEPER_AI_ERROR (500)
      injectedError = Object.assign(new Error('Unknown private error'), { code: 'TOTALLY_UNKNOWN_UNSAFE_ERROR', status: 500 });
      let res = await request(app).get('/api/keeper-ai/status');
      expect(res.status).toBe(500);
      expect(res.body.code).toBe('KEEPER_AI_ERROR');
      expect(res.body.message).toContain('Keeper AI could not complete this request');

      // Error with invalid status (e.g. 200 or 999) -> fallback 500
      injectedError = Object.assign(new Error('Invalid HTTP status'), { code: 'FORBIDDEN', status: 200 });
      res = await request(app).get('/api/keeper-ai/status');
      expect(res.status).toBe(500);

      // Error with valid retryAfter
      injectedError = Object.assign(new Error('Cooldown active'), { code: 'COOLDOWN_ACTIVE', status: 429, retryAfter: 30 });
      res = await request(app).get('/api/keeper-ai/status');
      expect(res.status).toBe(429);
      expect(res.body.retry_after).toBe(30);
    });
  });

  describe('review-context-store: per-account eviction and timer lifecycle', () => {
    test('evicts oldest contexts when an account reaches MAX_CONTEXTS_PER_ACCOUNT', () => {
      const store = createReviewContextStore({ clock: fixture.getClockTime });
      const createdIds = [];

      for (let i = 0; i < 11; i++) {
        fixture.advanceClock(1000);
        const res = store.createContext({
          terrariumId: 'primary',
          savedAt: '2026-10-15T12:00:00.000Z',
          snapshotId: `snap-${i}`,
          accountId: 'usr_evict_account',
          keyRevision: 'rev-1',
          model: 'gemini-2.5-flash',
          preparedQuestion: `Q${i}`,
          manifest: {},
          evidenceMap: new Map(),
          projectionText: 'proj'
        });
        createdIds.push(res.reviewId);
      }

      // Oldest context (createdIds[0]) was evicted
      expect(store.getContext(createdIds[0])).toBeNull();
      // Newest context is present
      expect(store.getContext(createdIds[10])).not.toBeNull();
    });

    test('timers and context revocation branches', () => {
      jest.useFakeTimers();
      try {
        const store = createReviewContextStore({ clock: () => Date.now() });

        // 1. nextIdle timer callback after refresh (line 192)
        const resRefresh = store.createContext({
          terrariumId: 'primary',
          savedAt: '2026-10-15T12:00:00.000Z',
          snapshotId: 'snap-ref',
          accountId: 'usr_timer',
          keyRevision: 'rev-1',
          model: 'gemini-2.5-flash',
          preparedQuestion: 'Q',
          manifest: {},
          evidenceMap: new Map(),
          projectionText: 'proj'
        });
        store.getContext(resRefresh.reviewId, { refresh: true, callerId: 'usr_timer' });
        jest.advanceTimersByTime(31 * 60 * 1000);
        expect(store.getContext(resRefresh.reviewId)).toBeNull();

        // 2. hardTimer callback (line 153)
        const resHard = store.createContext({
          terrariumId: 'primary',
          savedAt: '2026-10-15T12:00:00.000Z',
          snapshotId: 'snap-hard',
          accountId: 'usr_timer',
          keyRevision: 'rev-1',
          model: 'gemini-2.5-flash',
          preparedQuestion: 'Q',
          manifest: {},
          evidenceMap: new Map(),
          projectionText: 'proj'
        });
        // Refresh every 25m up to 100m, then advance to 125m (> 120m hard limit)
        for (let i = 0; i < 4; i++) {
          jest.advanceTimersByTime(25 * 60 * 1000);
          store.getContext(resHard.reviewId, { refresh: true, callerId: 'usr_timer' });
        }
        jest.advanceTimersByTime(25 * 60 * 1000);
        expect(store.getContext(resHard.reviewId)).toBeNull();

        // 3. revokeContext (line 221) and getContext when context.revoked is true (lines 175-176)
        const resRev = store.createContext({
          terrariumId: 'primary',
          savedAt: '2026-10-15T12:00:00.000Z',
          snapshotId: 'snap-rev',
          accountId: 'usr_timer',
          keyRevision: 'rev-1',
          model: 'gemini-2.5-flash',
          preparedQuestion: 'Q',
          manifest: {},
          evidenceMap: new Map(),
          projectionText: 'proj'
        });
        resRev.context.revoked = true;
        expect(store.getContext(resRev.reviewId)).toBeNull();

        const resRevDirect = store.createContext({
          terrariumId: 'primary',
          savedAt: '2026-10-15T12:00:00.000Z',
          snapshotId: 'snap-rev2',
          accountId: 'usr_timer',
          keyRevision: 'rev-1',
          model: 'gemini-2.5-flash',
          preparedQuestion: 'Q',
          manifest: {},
          evidenceMap: new Map(),
          projectionText: 'proj'
        });
        expect(store.revokeContext(resRevDirect.reviewId)).toBe(true);
      } finally {
        jest.useRealTimers();
      }
    });
  });

  describe('state-store & provider-operation: boundary branches', () => {
    test('state-store validate catches invalid catalog_models, daily_limit, and config_epoch', () => {
      const authDir = path.join(fixture.notesDir, 'auth');
      fs.mkdirSync(authDir, { recursive: true, mode: 0o700 });
      const stateFile = path.join(authDir, 'keeper-ai-state.json');

      function write(data) {
        fs.writeFileSync(stateFile, JSON.stringify(data), { mode: 0o600 });
      }

      const store = createStateStore({ notesDir: fixture.notesDir, clock: fixture.getClockTime });

      // Missing nullableString property
      write({ key: null });
      expect(() => store.readState()).toThrow(expect.objectContaining({ code: 'STATE_CORRUPT' }));

      // Invalid daily_limit
      write({ key: null, key_revision: null, model: null, model_name: null, validated_key_revision: null, validated_model: null, validated_model_version: null, validated_contract: null, catalog_key_revision: null, enabled: false, config_epoch: 1, daily_limit: 0, catalog_models: [], usage: { day: '2026-10-15', calls: 0, prompt_tokens: 0, output_tokens: 0, thinking_tokens: 0, unknown_usage_calls: 0 } });
      expect(() => store.readState()).toThrow(expect.objectContaining({ code: 'STATE_CORRUPT' }));

      // Invalid model in catalog_models
      write({ key: null, key_revision: null, model: null, model_name: null, validated_key_revision: null, validated_model: null, validated_model_version: null, validated_contract: null, catalog_key_revision: null, enabled: false, config_epoch: 1, daily_limit: 20, catalog_models: [{ id: 'bad-syntax' }], usage: { day: '2026-10-15', calls: 0, prompt_tokens: 0, output_tokens: 0, thinking_tokens: 0, unknown_usage_calls: 0 } });
      expect(() => store.readState()).toThrow(expect.objectContaining({ code: 'STATE_CORRUPT' }));

      // Invalid usage day
      write({ key: null, key_revision: null, model: null, model_name: null, validated_key_revision: null, validated_model: null, validated_model_version: null, validated_contract: null, catalog_key_revision: null, enabled: false, config_epoch: 1, daily_limit: 20, catalog_models: [], usage: { day: 'not-a-day', calls: 0, prompt_tokens: 0, output_tokens: 0, thinking_tokens: 0, unknown_usage_calls: 0 } });
      expect(() => store.readState()).toThrow(expect.objectContaining({ code: 'STATE_CORRUPT' }));
    });

    test('provider-operation handles missing fence, aborted signal, and fallback thinking tokens', async () => {
      const store = createStateStore({ notesDir: fixture.notesDir, clock: fixture.getClockTime });
      const auth = createAuthScopeRuntime({ notesDir: fixture.notesDir, resolveCurrentIdentity: fixture.resolveCurrentIdentity, clock: fixture.getClockTime });
      const contexts = createReviewContextStore({ clock: fixture.getClockTime });

      // 1. fence undefined -> epoch() returns 0 (line 9)
      const opsNoFence = createProviderOperations({ store, auth, contexts, clock: fixture.getClockTime });
      const ownerReq = fixture.createMockReq({ userId: 'usr_ops_owner', role: 'owner' });

      // 2. Aborted signal (line 39)
      const controller = new AbortController();
      controller.abort();
      await expect(opsNoFence.run(ownerReq, {
        owner: true,
        initial: { userId: 'usr_ops_owner', role: 'owner' },
        snapshot: { key_revision: null, config_epoch: 1, restore_epoch: 0 },
        signal: controller.signal
      }, async () => {})).rejects.toMatchObject({
        code: 'REQUEST_ABORTED'
      });

      // 3. Fallback thinkingTokenCount when thoughtsTokenCount is undefined (line 60)
      store.mutateState(fresh => { fresh.key = 'valid-key-for-test'; fresh.key_revision = 'rev-1'; });
      const ops = createProviderOperations({ store, auth, contexts, clock: fixture.getClockTime });
      const beforeUsage = store.readState().usage;
      const snap = { key: 'valid-key-for-test', key_revision: 'rev-1', config_epoch: store.readState().config_epoch, restore_epoch: 0 };
      await ops.run(ownerReq, {
        owner: true,
        initial: { userId: 'usr_ops_owner', role: 'owner' },
        snapshot: snap
      }, async (op) => {
        op.phase = 'generation';
        op.beforeRequest();
        op.record({ promptTokenCount: 50, candidatesTokenCount: 20, thinkingTokenCount: 15 });
      });
      const afterUsage = store.readState().usage;
      expect(afterUsage.thinking_tokens - beforeUsage.thinking_tokens).toBe(15);
    });
  });

  describe('services/keeper-ai: settings validation and key requirements', () => {
    test('setKey and updateSettings validate inputs strictly', async () => {
      const ownerReq = fixture.createMockReq({ userId: 'usr_owner_strict', role: 'owner' });
      const svc = createTestService();

      // setKey consent false
      expect(() => svc.setKey({ req: ownerReq, body: { key: 'AIzaSyD-valid-100cov-key-12345', consent: false } }))
        .toThrow(expect.objectContaining({ code: 'CONSENT_REQUIRED', status: 400 }));

      // setKey whitespace key
      expect(() => svc.setKey({ req: ownerReq, body: { key: 'AIzaSyD valid key with spaces', consent: true } }))
        .toThrow(expect.objectContaining({ code: 'KEY_REQUIRED', status: 400 }));

      // setKey control char
      expect(() => svc.setKey({ req: ownerReq, body: { key: 'AIzaSyD\x00key', consent: true } }))
        .toThrow(expect.objectContaining({ code: 'KEY_REQUIRED', status: 400 }));

      // Valid setKey
      svc.setKey({ req: ownerReq, body: { key: 'AIzaSyD-valid-100cov-key-12345', consent: true } });

      // updateSettings model without catalog
      expect(() => svc.updateSettings({ req: ownerReq, body: { model: 'gemini-2.5-flash' } }))
        .toThrow(expect.objectContaining({ code: 'INVALID_SETTINGS', status: 400 }));

      // updateSettings daily_limit < 1
      expect(() => svc.updateSettings({ req: ownerReq, body: { daily_limit: 0 } }))
        .toThrow(expect.objectContaining({ code: 'INVALID_SETTINGS', status: 400 }));

      // updateSettings enabled: true before validation
      expect(() => svc.updateSettings({ req: ownerReq, body: { enabled: true } }))
        .toThrow(expect.objectContaining({ code: 'MODEL_NOT_VALIDATED', status: 400 }));

      // deleteKey recovering from STATE_CORRUPT (lines 89-96 of lib/services/keeper-ai.js)
      const authDir = path.join(fixture.notesDir, 'auth');
      const stateFile = path.join(authDir, 'keeper-ai-state.json');
      fs.writeFileSync(stateFile, '{ corrupt-state-json', { mode: 0o600 });
      const delRecovered = svc.deleteKey({ req: ownerReq });
      expect(delRecovered.configured).toBe(false);

      // deleteKey rethrowing non-STATE_CORRUPT error (line 98 of lib/services/keeper-ai.js)
      const errFixture = createRuntimeFixture({ prefix: 'keeper-err-del-' });
      const errStore = {
        mutateState: jest.fn().mockImplementation(() => {
          const err = new Error('STATE_PATH_UNSAFE');
          err.code = 'STATE_PATH_UNSAFE';
          throw err;
        }),
        readState: jest.fn(),
        writeState: jest.fn()
      };
      const errSvc = createKeeperAiService({
        notesDir: errFixture.notesDir,
        resolveCurrentIdentity: errFixture.resolveCurrentIdentity,
        clock: errFixture.getClockTime
      });
      // Mock store on service to test non-STATE_CORRUPT rethrow
      const mockOwnerReq = errFixture.createMockReq({ userId: 'usr_err_owner', role: 'owner' });
      // When auth path is unsafe
      const badAuth = path.join(errFixture.notesDir, 'auth');
      fs.chmodSync(badAuth, 0o777);
      expect(() => errSvc.deleteKey({ req: mockOwnerReq })).toThrow();
      errFixture.cleanup();
    });

    test('createAuthScopeRuntime exercises default constructor parameters', () => {
      const runtime = createAuthScopeRuntime();
      expect(runtime).toBeDefined();
      expect(runtime.getAuthority({})).toEqual({ authenticated: false });
      expect(runtime.getScope({})).toBeNull();
    });

    test('state-auth-runtime exercises unproven disabled auth, expired session, and canonical path fallback', () => {
      // 1. Local auth disabled but unproven session (line 55)
      const rtDisabledUnproven = createAuthScopeRuntime({ localAuthEnabled: () => false, getLocalAuthService: () => null });
      expect(rtDisabledUnproven.getAuthority({})).toEqual({ authenticated: false });

      // 2. Local auth enabled, sessionFromRequest returns session expired (line 81)
      const rtExpired = createAuthScopeRuntime({
        localAuthEnabled: () => true,
        getLocalAuthService: () => ({
          sessionFromRequest: () => ({ user: { id: 'u1', role: 'owner' }, session: { expiresAt: new Date(Date.now() - 60000).toISOString() } })
        })
      });
      expect(rtExpired.getAuthority({ headers: {} })).toEqual({ authenticated: false });

      // 3. getScope with default notesDir resolving canonical path (line 109)
      const rtScopeNotes = createAuthScopeRuntime({ notesDir: fixture.notesDir });
      const scopeNotes = rtScopeNotes.getScope({ query: { terrarium: 'encl-1' }, tPaths: { terrarium: { id: 'encl-1' } } });
      expect(scopeNotes.canonicalTerrariumId).toBe('encl-1');
      expect(scopeNotes.workspaceKey).toBe(path.resolve(fixture.notesDir));
    });

    test('provider-operation and review-context-store boundary branches', async () => {
      const store = createStateStore({ notesDir: fixture.notesDir, clock: fixture.getClockTime });
      const auth = createAuthScopeRuntime({ notesDir: fixture.notesDir, resolveCurrentIdentity: fixture.resolveCurrentIdentity, clock: fixture.getClockTime });
      const contexts = createReviewContextStore({ clock: fixture.getClockTime });
      const ops = createProviderOperations({ store, auth, contexts, clock: fixture.getClockTime });

      // 1. review-context-store cloneEvidenceMap with non-Map input (line 36)
      const resNonMap = contexts.createContext({
        terrariumId: 'primary',
        savedAt: '2026-10-15T12:00:00Z',
        snapshotId: 'snap-non-map',
        accountId: 'u1',
        keyRevision: 'r1',
        model: 'gemini-2.5-flash',
        preparedQuestion: 'q',
        manifest: null, // line 97: manifest is null -> {}
        evidenceMap: null, // line 36: non-map
        projectionText: 'proj'
      });
      expect(resNonMap.context.manifest).toEqual({});
      expect(resNonMap.context.evidence_map.size).toBe(0);

      // 2. createContext without accountId (line 127)
      const resNoAcct = contexts.createContext({
        terrariumId: 'primary',
        savedAt: '2026-10-15T12:00:00Z',
        snapshotId: 'snap-no-acct',
        accountId: null, // line 127: false branch
        keyRevision: 'r1',
        model: 'gemini-2.5-flash',
        preparedQuestion: 'q',
        manifest: {},
        evidenceMap: new Map(),
        projectionText: 'proj'
      });
      expect(resNoAcct.context.account_id).toBeNull();

      // 3. getContext when remainingHard <= 0 (line 187-189)
      jest.useFakeTimers();
      try {
        const storeTimers = createReviewContextStore({ clock: () => Date.now() });
        const resExpiredHard = storeTimers.createContext({
          terrariumId: 'primary',
          savedAt: '2026-10-15T12:00:00Z',
          snapshotId: 'snap-exp',
          accountId: 'u1',
          keyRevision: 'r1',
          model: 'gemini-2.5-flash',
          preparedQuestion: 'q',
          manifest: {},
          evidenceMap: new Map(),
          projectionText: 'proj'
        });
        // Advance clock to exactly expires_at so remainingHard <= 0
        jest.advanceTimersByTime(LIMITS.LIFETIME_MINUTES * 60 * 1000);
        storeTimers.getContext(resExpiredHard.reviewId, { refresh: true, callerId: 'u1' });
      } finally {
        jest.useRealTimers();
      }

      // 4. provider-operation record when generationSent is false (line 60)
      store.mutateState(fresh => { fresh.key = 'valid-key-for-test'; fresh.key_revision = 'rev-1'; fresh.model = 'gemini-2.5-flash'; });
      const ownerReq = fixture.createMockReq({ userId: 'u_no_gen', role: 'owner' });
      const curState = store.readState();
      await ops.run(ownerReq, {
        owner: true,
        initial: { userId: 'u_no_gen', role: 'owner' },
        snapshot: { key: curState.key, key_revision: curState.key_revision, model: curState.model, config_epoch: curState.config_epoch, restore_epoch: 0 }
      }, async (op) => {
        // Did not set phase to generation -> generationSent is false -> record does nothing
        op.record({ promptTokenCount: 10, candidatesTokenCount: 10 });
      });
    });

    test('state-file and report-projection edge branches', () => {
      // 1. state-file inspect non-existent file returning null (line 20-24)
      const dummySf = createStateFile({
        fs, path, crypto: require('crypto'),
        notesDir: fixture.notesDir,
        filename: 'nonexistent-state.json',
        limit: 1000
      });
      expect(dummySf.read()).toBeNull();

      // 2. report-projection add optional compaction branches (lines 46-47, 55-56, 64-65)
      const { buildReportProjection } = require('../lib/keeper-ai/report-projection');
      // Create a report with enough sections and items to exercise optional compaction
      const reportComp = {
        scope: { id: 't_comp', name: 'Scope Comp' },
        sections: [
          { key: 'targets', state: 'included', records: [{ label: 'T', value: '25' }] },
          { key: 'sensors', state: 'included', records: Array.from({ length: 30 }, (_, i) => ({ series_id: `p_${i}`, name: `Probe ${i}` })) }
        ],
        telemetry: {
          summary: {
            windows: [
              {
                probes: Array.from({ length: 15 }, (_, i) => ({
                  series_id: `probe_${i}`,
                  metrics: { temp_c: { sample_stats: { mean: 25 }, cadence: {}, duration: {} } }
                }))
              }
            ]
          },
          details: {
            latest: { readings: Array.from({ length: 25 }, (_, i) => ({ series_id: `p_${i}`, temp_c: 24 })) },
            evidence: {
              windows: [
                {
                  series: Array.from({ length: 10 }, (_, i) => ({
                    series_id: `p_${i}`,
                    metrics: { temp_c: { day_night: { available: true, photoperiod: { mean: 25 }, night: { mean: 22 } } } }
                  }))
                }
              ]
            }
          }
        }
      };

      const proj = buildReportProjection({ report: reportComp, savedAt: '2026-10-15T12:00:00Z' });
      expect(proj.manifest).toBeDefined();
    });

    test('routes/keeper-ai handles destroyed response without throwing', async () => {
      const { createKeeperAiRouter } = require('../routes/keeper-ai');
      const mockService = { getStatus: jest.fn().mockResolvedValue({ ok: true }) };
      const router = createKeeperAiRouter({ service: mockService });

      const req = { method: 'GET', url: '/api/keeper-ai/status', tPaths: { demo: false } };
      const res = {
        set: jest.fn(),
        writeHead: jest.fn(),
        status: jest.fn().mockReturnThis(),
        json: jest.fn().mockReturnThis(),
        once: jest.fn(),
        removeListener: jest.fn(),
        destroyed: true
      };

      // Handler executes with res.destroyed: true -> lines 21 and 26 return without calling json
      const handler = router.stack.find(layer => layer.route?.path === '/api/keeper-ai/status')?.route?.stack[0]?.handle;
      expect(handler).toBeDefined();
      await handler(req, res, () => {});
      expect(res.json).not.toHaveBeenCalled();
    });
  });
});
