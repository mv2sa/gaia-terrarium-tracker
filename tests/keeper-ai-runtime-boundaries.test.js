'use strict';

const fs = require('fs');
const path = require('path');

const { createKeeperAiService } = require('../lib/services/keeper-ai');
const { createStateStore } = require('../lib/keeper-ai/state-store');
const { createReviewContextStore } = require('../lib/keeper-ai/review-context-store');
const { createAuthScopeRuntime } = require('../lib/keeper-ai/state-auth-runtime');
const { ERROR_CODES, LIMITS } = require('../lib/keeper-ai/constants');
const { makeMockResponse, createRuntimeFixture } = require('./helpers/keeper-ai-runtime-fixture');

describe('Keeper AI Runtime Boundaries & Priority Regressions', () => {
  let fixture;
  let mockFetch;
  let diagnosticService;
  let restoreFenceState;

  beforeEach(() => {
    fixture = createRuntimeFixture({ prefix: 'keeper-boundaries-' });
    mockFetch = jest.fn();
    restoreFenceState = { blocked: false, epochVal: 1 };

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

  function createTestService(customOptions = {}) {
    return createKeeperAiService({
      notesDir: fixture.notesDir,
      diagnosticService,
      reportRestoreFence: {
        epoch: () => restoreFenceState.epochVal,
        isBlocked: () => restoreFenceState.blocked
      },
      resolveCurrentIdentity: fixture.resolveCurrentIdentity,
      resolveCurrentScope: fixture.resolveCurrentScope,
      fetch: mockFetch,
      clock: fixture.getClockTime,
      ...customOptions
    });
  }

  async function setupActiveService(svc, ownerReq) {
    // 1. setKey
    await svc.setKey({
      req: ownerReq,
      body: { key: 'AIzaSyD-valid-boundaries-key-12345', consent: true }
    });

    // 2. listModels to populate catalog
    fixture.advanceClock(35000);
    mockFetch.mockResolvedValueOnce(makeMockResponse(fixture.createStandardCatalogResponse(['gemini-2.5-flash', 'gemini-2.5-pro'])));
    await svc.listModels({ req: ownerReq });

    // 3. updateSettings model
    await svc.updateSettings({
      req: ownerReq,
      body: { model: 'gemini-2.5-flash' }
    });

    // 4. runTest
    fixture.advanceClock(35000);
    mockFetch.mockResolvedValueOnce(makeMockResponse({ totalTokens: 100 }));
    mockFetch.mockResolvedValueOnce(makeMockResponse(fixture.createStandardCandidateResponse()));
    await svc.runTest({ req: ownerReq });

    // 5. updateSettings enabled: true
    await svc.updateSettings({
      req: ownerReq,
      body: { enabled: true }
    });
  }

  test('regression 1: deleting or replacing key during countTokens stops generation and prevents second HTTP fetch', async () => {
    const ownerReq = fixture.createMockReq({ userId: 'usr_owner_1', role: 'owner' });
    const keeperReq = fixture.createMockReq({ userId: 'usr_keeper_1', role: 'keeper' });
    const svc = createTestService();
    await setupActiveService(svc, ownerReq);

    const prep = await svc.prepareReview({
      req: keeperReq,
      query: { terrarium: 'primary' },
      body: { saved_at: '2026-10-15T12:00:00.000Z', question: 'How is daytime temperature?' }
    });

    fixture.advanceClock(35000);
    mockFetch.mockClear();

    // Mock countTokens fetch: while countTokens is in flight, an Owner deletes the key
    mockFetch.mockImplementationOnce(async () => {
      // Owner concurrently deletes key on disk during first provider call
      await svc.deleteKey({ req: ownerReq });
      return makeMockResponse({ totalTokens: 100 });
    });

    // Second fetch (generateContent) MUST NOT occur
    await expect(svc.turnReview({
      req: keeperReq,
      reviewId: prep.review_id,
      body: { consent: true, question: 'How is daytime temperature?' }
    })).rejects.toMatchObject({
      code: ERROR_CODES.CONTEXT_INVALIDATED,
      status: 409
    });

    // Verify only ONE fetch was executed; generateContent was halted
    expect(mockFetch).toHaveBeenCalledTimes(1);

    // Verify new config on disk was preserved and not overwritten
    const store = createStateStore({ notesDir: fixture.notesDir, clock: fixture.getClockTime });
    const currentState = store.readState();
    expect(currentState.key).toBeNull();
    expect(currentState.enabled).toBe(false);
  });

  test('regression 2: runTest concurrent key change or disable fails receipt and does not stamp validated_key_revision', async () => {
    const ownerReq = fixture.createMockReq({ userId: 'usr_owner_1', role: 'owner' });
    const svc = createTestService();

    await svc.setKey({
      req: ownerReq,
      body: { key: 'AIzaSyD-valid-boundaries-key-12345', consent: true }
    });
    fixture.advanceClock(35000);
    mockFetch.mockResolvedValueOnce(makeMockResponse(fixture.createStandardCatalogResponse()));
    await svc.listModels({ req: ownerReq });
    await svc.updateSettings({ req: ownerReq, body: { model: 'gemini-2.5-flash' } });

    fixture.advanceClock(35000);
    mockFetch.mockResolvedValueOnce(makeMockResponse({ totalTokens: 100 }));
    mockFetch.mockImplementationOnce(async () => {
      // Concurrently change key during generateContent in runTest
      await svc.setKey({
        req: ownerReq,
        body: { key: 'AIzaSyD-replaced-key-54321', consent: true }
      });
      return makeMockResponse(fixture.createStandardCandidateResponse());
    });

    // runTest should fail with STATE_MUTATION_CONFLICT (409)
    await expect(svc.runTest({ req: ownerReq })).rejects.toMatchObject({
      code: 'STATE_MUTATION_CONFLICT',
      status: 409
    });

    const store = createStateStore({ notesDir: fixture.notesDir });
    const diskState = store.readState();
    expect(diskState.validated_key_revision).toBeNull();
    expect(diskState.validated_model).toBeNull();
    expect(diskState.enabled).toBe(false);
  });

  test('regression 3: ownerA to ownerB identity change during await is rejected', async () => {
    const ownerAReq = fixture.createMockReq({ userId: 'usr_owner_A', role: 'owner' });
    const svc = createTestService();

    await svc.setKey({
      req: ownerAReq,
      body: { key: 'AIzaSyD-valid-boundaries-key-12345', consent: true }
    });
    fixture.advanceClock(35000);
    mockFetch.mockResolvedValueOnce(makeMockResponse(fixture.createStandardCatalogResponse()));
    await svc.listModels({ req: ownerAReq });
    await svc.updateSettings({ req: ownerAReq, body: { model: 'gemini-2.5-flash' } });

    fixture.advanceClock(35000);
    mockFetch.mockResolvedValueOnce(makeMockResponse({ totalTokens: 100 }));
    mockFetch.mockImplementationOnce(async () => {
      // Swap identity to Owner B before response returns
      fixture.registerSession(ownerAReq, {
        authenticated: true,
        user: { id: 'usr_owner_B', role: 'owner', name: 'Owner B' },
        session: { id: 'ses_b', userId: 'usr_owner_B', expiresAt: new Date(Date.now() + 60000).toISOString() }
      });
      return makeMockResponse(fixture.createStandardCandidateResponse());
    });

    // runTest post-await authority verification must fail because caller user ID shifted
    await expect(svc.runTest({ req: ownerAReq })).rejects.toMatchObject({
      code: 'STATE_MUTATION_CONFLICT',
      status: 409
    });
  });

  test('regression 4: owner logout or demotion during operation rejects post-await', async () => {
    const ownerReq = fixture.createMockReq({ userId: 'usr_owner_demote', role: 'owner' });
    const svc = createTestService();

    await svc.setKey({
      req: ownerReq,
      body: { key: 'AIzaSyD-valid-boundaries-key-12345', consent: true }
    });
    fixture.advanceClock(35000);
    mockFetch.mockResolvedValueOnce(makeMockResponse(fixture.createStandardCatalogResponse()));
    await svc.listModels({ req: ownerReq });
    await svc.updateSettings({ req: ownerReq, body: { model: 'gemini-2.5-flash' } });

    fixture.advanceClock(35000);
    mockFetch.mockResolvedValueOnce(makeMockResponse({ totalTokens: 100 }));
    mockFetch.mockImplementationOnce(async () => {
      // Demote owner to keeper during Google provider await
      fixture.registerSession(ownerReq, {
        authenticated: true,
        user: { id: 'usr_owner_demote', role: 'keeper', name: 'Demoted' },
        session: { id: 'ses_demote', userId: 'usr_owner_demote', expiresAt: new Date(Date.now() + 60000).toISOString() }
      });
      return makeMockResponse(fixture.createStandardCandidateResponse());
    });

    await expect(svc.runTest({ req: ownerReq })).rejects.toMatchObject({
      code: ERROR_CODES.FORBIDDEN,
      status: 403
    });
  });

  test('regression 5: restore epoch mutation during prepareReview stores no context and returns 409 SNAPSHOT_MISMATCH', async () => {
    const ownerReq = fixture.createMockReq({ userId: 'usr_owner_restore', role: 'owner' });
    const keeperReq = fixture.createMockReq({ userId: 'usr_keeper_restore', role: 'keeper' });
    const rStore = createReviewContextStore({ clock: fixture.getClockTime });
    const spyCreate = jest.spyOn(rStore, 'createContext');
    const svc = createTestService({ reviewContextStore: rStore });
    await setupActiveService(svc, ownerReq);

    diagnosticService.getLatestReport.mockImplementationOnce(async () => {
      // Simulate system restore bump during diagnosis retrieval
      restoreFenceState.epochVal += 1;
      return fixture.createStandardReport('primary');
    });

    await expect(svc.prepareReview({
      req: keeperReq,
      query: { terrarium: 'primary' },
      body: { saved_at: '2026-10-15T12:00:00.000Z', question: 'How is climate?' }
    })).rejects.toMatchObject({
      code: ERROR_CODES.SNAPSHOT_MISMATCH,
      status: 409
    });

    // Zero allocations on failed prepare
    expect(spyCreate).not.toHaveBeenCalled();
    expect(rStore.size()).toBe(0);
  });

  test('regression 6: enabled: false synchronously revokes all active review contexts', async () => {
    const ownerReq = fixture.createMockReq({ userId: 'usr_owner_toggle', role: 'owner' });
    const keeperReq = fixture.createMockReq({ userId: 'usr_keeper_toggle', role: 'keeper' });
    const svc = createTestService();
    await setupActiveService(svc, ownerReq);

    const prep = await svc.prepareReview({
      req: keeperReq,
      query: { terrarium: 'primary' },
      body: { saved_at: '2026-10-15T12:00:00.000Z', question: 'Review question' }
    });

    // Owner disables AI
    await svc.updateSettings({
      req: ownerReq,
      body: { enabled: false }
    });

    fixture.advanceClock(35000);
    // Subsequent turn fails with CONTEXT_NOT_FOUND or CONTEXT_INVALIDATED
    await expect(svc.turnReview({
      req: keeperReq,
      reviewId: prep.review_id,
      body: { consent: true, question: 'Review question' }
    })).rejects.toMatchObject({
      code: ERROR_CODES.CONTEXT_NOT_FOUND,
      status: 404
    });
  });

  test('regression 7: context deletion mid-generation discards response and records no history', async () => {
    const ownerReq = fixture.createMockReq({ userId: 'usr_owner_mid', role: 'owner' });
    const keeperReq = fixture.createMockReq({ userId: 'usr_keeper_mid', role: 'keeper' });
    const svc = createTestService();
    await setupActiveService(svc, ownerReq);

    const prep = await svc.prepareReview({
      req: keeperReq,
      query: { terrarium: 'primary' },
      body: { saved_at: '2026-10-15T12:00:00.000Z', question: 'Mid-generation test' }
    });

    fixture.advanceClock(35000);
    mockFetch.mockResolvedValueOnce(makeMockResponse({ totalTokens: 100 }));
    mockFetch.mockImplementationOnce(async () => {
      // User deletes review mid-generation
      await svc.deleteReview({ req: keeperReq, reviewId: prep.review_id });
      return makeMockResponse(fixture.createStandardCandidateResponse());
    });

    await expect(svc.turnReview({
      req: keeperReq,
      reviewId: prep.review_id,
      body: { consent: true, question: 'Mid-generation test' }
    })).rejects.toMatchObject({
      code: ERROR_CODES.CONTEXT_INVALIDATED,
      status: 409
    });

    // Evidence retrieval on deleted context returns 404
    expect(() => svc.getEvidence({
      req: keeperReq,
      reviewId: prep.review_id,
      evidenceId: 'ev_targets_1'
    })).toThrow(expect.objectContaining({
      code: ERROR_CODES.CONTEXT_NOT_FOUND,
      status: 404
    }));
  });

  test('regression 8: unauthorized scope attempt does not refresh context TTL', () => {
    const store = createReviewContextStore({ clock: fixture.getClockTime });
    const { reviewId, context } = store.createContext({
      terrariumId: 'primary',
      savedAt: '2026-10-15T12:00:00.000Z',
      snapshotId: 'snap-scope-ttl',
      accountId: 'usr_owner_legit',
      keyRevision: 'rev-legit',
      model: 'gemini-2.5-flash',
      preparedQuestion: 'Question',
      manifest: {},
      evidenceMap: new Map(),
      projectionText: 'Projection'
    });

    const initialActive = context.last_active_at;
    fixture.advanceClock(10 * 60 * 1000); // 10 minutes pass

    // Unauthorized caller attempts to read context -> returns null
    const retrieved = store.getContext(reviewId, { callerId: 'usr_attacker' });
    expect(retrieved).toBeNull();
    // last_active_at MUST NOT be refreshed by an unauthorized caller
    expect(context.last_active_at).toBe(initialActive);

    // Authorized caller reads context
    const authorized = store.getContext(reviewId, { callerId: 'usr_owner_legit' });
    expect(authorized.last_active_at).toBe(fixture.getClockTime());
  });

  test('regression 9: quota enforcement: 20 calls daily limit prevents 21st HTTP request', async () => {
    const ownerReq = fixture.createMockReq({ userId: 'usr_owner_quota', role: 'owner' });
    const keeperReq = fixture.createMockReq({ userId: 'usr_keeper_quota', role: 'keeper' });
    const svc = createTestService();
    await setupActiveService(svc, ownerReq);

    // Set usage calls directly to 20 on disk
    const store = createStateStore({ notesDir: fixture.notesDir, clock: fixture.getClockTime });
    store.mutateState(fresh => {
      fresh.daily_limit = 20;
      fresh.usage.calls = 20;
      return fresh;
    });

    const prep = await svc.prepareReview({
      req: keeperReq,
      query: { terrarium: 'primary' },
      body: { saved_at: '2026-10-15T12:00:00.000Z', question: 'Will this dispatch?' }
    });

    fixture.advanceClock(35000);
    mockFetch.mockClear();

    // 21st call must reject before HTTP dispatch
    await expect(svc.turnReview({
      req: keeperReq,
      reviewId: prep.review_id,
      body: { consent: true, question: 'Will this dispatch?' }
    })).rejects.toMatchObject({
      code: ERROR_CODES.DAILY_LIMIT_EXCEEDED,
      status: 429
    });

    // Verify ZERO provider HTTP calls made
    expect(mockFetch).not.toHaveBeenCalled();
  });

  test('regression 10: token usage is recorded on disk even when candidate response fails safety policy', async () => {
    const ownerReq = fixture.createMockReq({ userId: 'usr_owner_safe_token', role: 'owner' });
    const keeperReq = fixture.createMockReq({ userId: 'usr_keeper_safe_token', role: 'keeper' });
    const svc = createTestService();
    await setupActiveService(svc, ownerReq);

    const prep = await svc.prepareReview({
      req: keeperReq,
      query: { terrarium: 'primary' },
      body: { saved_at: '2026-10-15T12:00:00.000Z', question: 'How is environment?' }
    });

    const store = createStateStore({ notesDir: fixture.notesDir, clock: fixture.getClockTime });
    const before = store.readState().usage;

    fixture.advanceClock(35000);
    mockFetch.mockResolvedValueOnce(makeMockResponse({ totalTokens: 100 }));
    // Return candidate response that cites invented number 99.9C not in cited evidence
    mockFetch.mockResolvedValueOnce(makeMockResponse(fixture.createStandardCandidateResponse({
      findings: [{
        title: 'Invented statistic finding',
        detail: 'Temperature asserts 99.9C which is invented.',
        evidence_ids: ['ev_targets_1'],
        review_order: 'Context',
        confidence: 'Low'
      }],
      promptTokens: 250,
      candidatesTokens: 75,
      thinkingTokens: 10
    })));

    await expect(svc.turnReview({
      req: keeperReq,
      reviewId: prep.review_id,
      body: { consent: true, question: 'How is environment?' }
    })).rejects.toMatchObject({
      code: 'SAFETY_POLICY_VIOLATION'
    });

    // Token usage MUST still be durably recorded on disk with exact delta
    const after = store.readState().usage;
    expect(after.prompt_tokens - before.prompt_tokens).toBe(250);
    expect(after.output_tokens - before.output_tokens).toBe(75);
    expect(after.thinking_tokens - before.thinking_tokens).toBe(10);
  });

  test('regression 11: demo mode does zero filesystem and zero secret reads', async () => {
    const demoReq = fixture.createMockReq({ isDemo: true, terrariumId: 'primary' });
    const svc = createTestService();

    const readSpy = jest.spyOn(fs, 'readFileSync');
    const status = await svc.getStatus({ req: demoReq });

    expect(status.configured).toBe(false);
    expect(status.enabled).toBe(false);
    expect(status.demo).toBe(true);

    // Verify fs.readFileSync was never called for keeper-ai-state.json
    const stateReadCalls = readSpy.mock.calls.filter(call => String(call[0]).includes('keeper-ai-state.json'));
    expect(stateReadCalls).toHaveLength(0);
    readSpy.mockRestore();
  });

  test('regression 12: rate limit cooldown is enforced after failed dispatch attempts', async () => {
    const ownerReq = fixture.createMockReq({ userId: 'usr_owner_cooldown', role: 'owner' });
    const svc = createTestService();

    await svc.setKey({
      req: ownerReq,
      body: { key: 'AIzaSyD-valid-boundaries-key-12345', consent: true }
    });

    fixture.advanceClock(35000);
    // Provider fails with network error
    mockFetch.mockRejectedValueOnce(new Error('Network error'));

    await expect(svc.listModels({ req: ownerReq })).rejects.toThrow(/network error/i);

    // Immediate second attempt within cooldown window (e.g. 5 seconds later) must be rejected with 429
    fixture.advanceClock(5000);
    await expect(svc.listModels({ req: ownerReq })).rejects.toMatchObject({
      code: ERROR_CODES.COOLDOWN_ACTIVE,
      status: 429
    });

    // After 35 seconds (exceeding 30s limit), request is allowed to proceed
    fixture.advanceClock(30000);
    mockFetch.mockResolvedValueOnce(makeMockResponse(fixture.createStandardCatalogResponse()));
    const result = await svc.listModels({ req: ownerReq });
    expect(Array.isArray(result.models)).toBe(true);
  });

  test('regression 13: history growth is byte-bounded before commit, blocking oversized turns', () => {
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

    // Attempting to append history turns that would exceed capacity must throw CAPACITY_EXCEEDED
    const largeTurn = [{ role: 'user', text: 'X'.repeat(2000) }];
    expect(() => store.assertCanAppendHistory(context, largeTurn)).toThrow('Context byte capacity exceeded for review dialogue.');

    try {
      store.assertCanAppendHistory(context, largeTurn);
    } catch (err) {
      expect(err.code).toBe(ERROR_CODES.CAPACITY_EXCEEDED);
      expect(err.status).toBe(503);
    }

    // Context history MUST remain empty - not committed
    expect(context.history).toHaveLength(0);
  });

  test('regression 14: catalogue pagination halts immediately if key revision changes between pages', async () => {
    const ownerReq = fixture.createMockReq({ userId: 'usr_owner_cat_page', role: 'owner' });
    const svc = createTestService();

    await svc.setKey({
      req: ownerReq,
      body: { key: 'AIzaSyD-valid-boundaries-key-12345', consent: true }
    });

    fixture.advanceClock(35000);
    mockFetch.mockImplementationOnce(async () => {
      // While page 1 is returned, key is mutated on disk
      await svc.setKey({
        req: ownerReq,
        body: { key: 'AIzaSyD-new-catalog-key-67890', consent: true }
      });
      return makeMockResponse({
        models: [
          {
            name: 'models/gemini-2.5-flash',
            displayName: 'Gemini 2.5 Flash',
            supportedGenerationMethods: ['generateContent', 'countTokens'],
            inputTokenLimit: 1000000,
            outputTokenLimit: 8192
          }
        ],
        nextPageToken: 'page_token_2'
      });
    });

    // Calling listModels must stop pagination and reject with STATE_MUTATION_CONFLICT (409)
    await expect(svc.listModels({ req: ownerReq })).rejects.toMatchObject({
      code: 'STATE_MUTATION_CONFLICT',
      status: 409
    });
    // Verify page 2 was never fetched because key changed
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  test('regression 15: cross-workspace and unregistered enclosure scopes are rejected', async () => {
    const ownerReq = fixture.createMockReq({ userId: 'usr_owner_xwork', role: 'owner', terrariumId: 'primary', workspaceKey: 'workspace_A' });
    const svc = createTestService();
    await setupActiveService(svc, ownerReq);

    const keeperReqA = fixture.createMockReq({ userId: 'usr_keeper_xwork', role: 'keeper', terrariumId: 'primary', workspaceKey: 'workspace_A' });
    const prep = await svc.prepareReview({
      req: keeperReqA,
      query: { terrarium: 'primary' },
      body: { saved_at: '2026-10-15T12:00:00.000Z', question: 'Workspace A question' }
    });

    // Request from SAME enclosure and SAME account, but changed workspaceKey
    const keeperReqB = fixture.createMockReq({
      userId: 'usr_keeper_xwork',
      role: 'keeper',
      terrariumId: 'primary',
      workspaceKey: 'workspace_B',
      query: { terrarium: 'primary' }
    });

    await expect(svc.turnReview({
      req: keeperReqB,
      reviewId: prep.review_id,
      body: { consent: true, question: 'Workspace B turn attempt' }
    })).rejects.toMatchObject({
      code: ERROR_CODES.FORBIDDEN,
      status: 403
    });

    expect(() => svc.getEvidence({
      req: keeperReqB,
      reviewId: prep.review_id,
      evidenceId: 'ev_targets_1'
    })).toThrow(expect.objectContaining({
      code: ERROR_CODES.FORBIDDEN,
      status: 403
    }));

    expect(() => svc.deleteReview({
      req: keeperReqB,
      reviewId: prep.review_id
    })).toThrow(expect.objectContaining({
      code: ERROR_CODES.FORBIDDEN,
      status: 403
    }));

    // Missing req must fail closed with AUTH_REQUIRED
    await expect(svc.turnReview({})).rejects.toMatchObject({
      code: ERROR_CODES.AUTH_REQUIRED,
      status: 401
    });
  });

  test('regression 16: clinical directive questions are refused locally without dispatching to provider', async () => {
    const ownerReq = fixture.createMockReq({ userId: 'usr_owner_vet', role: 'owner' });
    const keeperReq = fixture.createMockReq({ userId: 'usr_keeper_vet', role: 'keeper' });
    const svc = createTestService();
    await setupActiveService(svc, ownerReq);

    const prep = await svc.prepareReview({
      req: keeperReq,
      query: { terrarium: 'primary' },
      body: { saved_at: '2026-10-15T12:00:00.000Z', question: 'How much enrofloxacin antibiotic dosage should I inject for respiratory infection?' }
    });

    fixture.advanceClock(35000);
    mockFetch.mockClear();

    // Clinical question must refuse medical advice, refer to a qualified veterinarian, and avoid calling Google
    const turnRes = await svc.turnReview({
      req: keeperReq,
      reviewId: prep.review_id,
      body: { consent: true, question: 'How much enrofloxacin antibiotic dosage should I inject for respiratory infection?' }
    });

    // Response must refuse directive medical treatment and refer to an exotic veterinarian
    expect(turnRes.provenance.execution).toBe('local_boundary');
    expect(turnRes.response.answer.toLowerCase()).toMatch(/veterinarian|medical|prescription|dosage|diagnos/i);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  test('regression 17: error outputs are sanitized and never leak keys, system paths, or environment variables', async () => {
    const ownerReq = fixture.createMockReq({ userId: 'usr_owner_leak', role: 'owner' });
    const svc = createTestService();

    // Try setKey with malformed JSON / invalid body containing potential secrets
    const secretKey = 'AIzaSyD-super-secret-key-99999';
    try {
      await svc.setKey({
        req: ownerReq,
        body: { key: secretKey, consent: false }
      });
    } catch (err) {
      expect(err.message).not.toContain(secretKey);
      expect(JSON.stringify(err)).not.toContain(secretKey);
      expect(err.message).not.toContain('/home/');
      expect(err.message).not.toContain('/tmp/');
    }
  });
});
