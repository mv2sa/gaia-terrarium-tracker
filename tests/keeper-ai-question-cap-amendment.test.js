'use strict';

const { createKeeperAiService } = require('../lib/services/keeper-ai');
const { createStateStore } = require('../lib/keeper-ai/state-store');
const { createReviewContextStore } = require('../lib/keeper-ai/review-context-store');
const { ERROR_CODES, LIMITS } = require('../lib/keeper-ai/constants');
const { createRuntimeFixture } = require('./helpers/keeper-ai-runtime-fixture');

const SAVED_AT = '2026-10-15T12:00:00.000Z';

function syntheticPayload() {
  return {
    answer: 'Configured target temperature is 24C to 28C.',
    evidence_backed_findings: [{
      title: 'Configured targets',
      detail: 'Configured daytime minimum 24C and maximum 28C.',
      evidence_ids: ['ev_targets_1'],
      review_order: 'Context',
      confidence: 'High'
    }],
    missing_limited_evidence: [],
    manual_questions_checks: [],
    approved_source_views: ['ev_targets_1']
  };
}

function reviewPayload() {
  return {
    answer: 'Recorded daytime temperature target is 24C to 28C.',
    evidence_backed_findings: [{
      title: 'Recorded target',
      detail: 'The saved target range is 24C to 28C.',
      evidence_ids: ['ev_targets_1'],
      review_order: 'Context',
      confidence: 'High'
    }],
    missing_limited_evidence: [],
    manual_questions_checks: [],
    approved_source_views: ['ev_targets_1']
  };
}

describe('Keeper AI question-cap amendment', () => {
  let fixture;
  let notesDir;
  let client;
  let behavior;
  let service;
  let ownerReq;
  let keeperReq;
  let fenceEpoch;

  beforeEach(async () => {
    fixture = createRuntimeFixture({ prefix: 'keeper-ai-question-cap-' });
    notesDir = fixture.notesDir;
    fenceEpoch = 0;
    ownerReq = fixture.createMockReq({ userId: 'usr_owner_qcap', role: 'owner' });
    keeperReq = fixture.createMockReq({ userId: 'usr_keeper_qcap', role: 'keeper' });

    behavior = {
      models: [{ id: 'gemini-cap-1', name: 'Gemini Cap 1', input_token_limit: 1048576, output_token_limit: 8192 }],
      count: async () => ({ totalTokens: 100 }),
      generate: async () => ({
        parsedJson: syntheticPayload(),
        usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 40, thoughtsTokenCount: 0 },
        modelVersion: 'gemini-cap-1'
      })
    };
    client = {
      listModels: jest.fn(async () => ({ models: behavior.models })),
      countTokens: jest.fn(async options => { await options.beforeRequest?.(); return behavior.count(options); }),
      generateContent: jest.fn(async options => { await options.beforeRequest?.(); return behavior.generate(options); })
    };
    service = makeService();
    await configure();
  });

  afterEach(() => {
    fixture.cleanup();
    jest.restoreAllMocks();
  });

  function makeService(overrides = {}) {
    return createKeeperAiService({
      notesDir,
      diagnosticService: { getLatestReport: jest.fn(async (_t, id) => fixture.createStandardReport(id || 'primary')) },
      resolveCurrentIdentity: fixture.resolveCurrentIdentity,
      resolveCurrentScope: fixture.resolveCurrentScope,
      reportRestoreFence: { epoch: () => fenceEpoch, isBlocked: () => false },
      googleClient: client,
      clock: fixture.getClockTime,
      ...overrides
    });
  }

  function advance(ms = LIMITS.COOLDOWN_MS + 1000) {
    fixture.advanceClock(ms);
  }

  function store() {
    return createStateStore({ notesDir, clock: fixture.getClockTime });
  }

  async function configure() {
    await service.setKey({ req: ownerReq, body: { key: 'AIzaSyD-question-cap-key-1234', consent: true } });
    advance();
    await service.listModels({ req: ownerReq });
    await service.updateSettings({ req: ownerReq, body: { model: 'gemini-cap-1', daily_limit: 200 } });
    advance();
    behavior.generate = async () => ({
      parsedJson: syntheticPayload(),
      usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 40, thoughtsTokenCount: 0 },
      modelVersion: 'gemini-cap-1'
    });
    await service.runTest({ req: ownerReq });
    await service.updateSettings({ req: ownerReq, body: { enabled: true } });
  }

  async function prepare(question = 'Review the recorded target.') {
    advance();
    return service.prepareReview({ req: keeperReq, body: { saved_at: SAVED_AT, question, include_notes: false } });
  }

  async function turn(prepared, question) {
    advance();
    return service.turnReview({ req: keeperReq, reviewId: prepared.review_id, body: { question, consent: true } });
  }

  test('prepare, turn and status signal an explicit null question cap without Infinity', async () => {
    const prepared = await prepare();
    expect(prepared.limits.followups).toBeNull();
    expect(JSON.parse(JSON.stringify(prepared.limits)).followups).toBeNull();

    behavior.generate = async () => ({
      parsedJson: reviewPayload(),
      usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 40, thoughtsTokenCount: 0 },
      modelVersion: 'gemini-cap-1'
    });
    const first = await turn(prepared, 'Review the recorded target.');
    expect(first.remaining_followups).toBeNull();
    expect(JSON.parse(JSON.stringify({ remaining_followups: first.remaining_followups })).remaining_followups).toBeNull();
    expect(JSON.stringify(first)).not.toContain('Infinity');

    const status = service.getStatus({ req: ownerReq });
    expect(status.limits.followups).toBeNull();
    expect(status.limits.output_tokens).toBe(2000);
    expect(status.limits.idle_minutes).toBe(30);
    expect(status.limits.lifetime_minutes).toBe(120);
  });

  test('twenty-five follow-ups all succeed with exactly one count and one generation each', async () => {
    const prepared = await prepare();
    behavior.generate = async () => ({
      parsedJson: reviewPayload(),
      usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 40, thoughtsTokenCount: 0 },
      modelVersion: 'gemini-cap-1'
    });
    client.countTokens.mockClear();
    client.generateContent.mockClear();

    await turn(prepared, 'Review the recorded target.');
    for (let i = 1; i <= 25; i++) {
      const result = await turn(prepared, `Question ${i}?`);
      expect(result.remaining_followups).toBeNull();
    }

    expect(client.countTokens).toHaveBeenCalledTimes(26);
    expect(client.generateContent).toHaveBeenCalledTimes(26);
    const context = createStateStore({ notesDir, clock: fixture.getClockTime });
    expect(context.readState().usage.calls).toBeGreaterThanOrEqual(52);
    const live = service.getEvidence({ req: keeperReq, reviewId: prepared.review_id, evidenceId: 'ev_targets_1' });
    expect(live.id).toBe('ev_targets_1');
  });

  test('the daily provider request quota stops further questions without dispatch', async () => {
    const prepared = await prepare();
    behavior.generate = async () => ({
      parsedJson: reviewPayload(),
      usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 40, thoughtsTokenCount: 0 },
      modelVersion: 'gemini-cap-1'
    });
    await turn(prepared, 'Review the recorded target.');
    const consumed = store().readState().usage.calls;
    await service.updateSettings({ req: ownerReq, body: { daily_limit: consumed + 2 } });

    await expect(turn(prepared, 'One more question?')).resolves.toBeTruthy();
    const callsAfterAllowed = store().readState().usage.calls;
    client.generateContent.mockClear();
    client.countTokens.mockClear();

    await expect(turn(prepared, 'Beyond the quota?')).rejects.toMatchObject({ code: ERROR_CODES.DAILY_LIMIT_EXCEEDED, status: 429 });
    expect(store().readState().usage.calls).toBe(callsAfterAllowed);
    expect(client.generateContent).not.toHaveBeenCalled();
  });

  test('the selected model input capacity stops a question before generation', async () => {
    const prepared = await prepare();
    behavior.generate = async () => ({
      parsedJson: reviewPayload(),
      usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 40, thoughtsTokenCount: 0 },
      modelVersion: 'gemini-cap-1'
    });
    await turn(prepared, 'Review the recorded target.');

    behavior.count = async () => ({ totalTokens: 1048577 });
    client.generateContent.mockClear();
    await expect(turn(prepared, 'Too large?')).rejects.toMatchObject({ code: ERROR_CODES.INPUT_TOKEN_LIMIT_EXCEEDED });
    expect(client.generateContent).not.toHaveBeenCalled();
  });

  test('context byte capacity still stops a question fail-closed', async () => {
    const tiny = createReviewContextStore({ clock: fixture.getClockTime, maxBytes: 1024 });
    const tinyService = makeService({ reviewContextStore: tiny });
    await expect(tinyService.prepareReview({
      req: keeperReq,
      body: { saved_at: SAVED_AT, question: 'Review the recorded target.', include_notes: false }
    })).rejects.toMatchObject({ code: ERROR_CODES.CAPACITY_EXCEEDED });
  });

  test('context TTL, auth change, config change and restore epoch still stop questions', async () => {
    const ttlPrepared = await prepare();
    fixture.advanceClock(LIMITS.IDLE_MINUTES * 60 * 1000 + 1000);
    await expect(service.turnReview({ req: keeperReq, reviewId: ttlPrepared.review_id, body: { question: 'Still there?', consent: true } }))
      .rejects.toMatchObject({ code: ERROR_CODES.CONTEXT_NOT_FOUND, status: 404 });

    const prepared = await prepare();
    fixture.registerSession(keeperReq, {
      authenticated: true,
      user: { id: 'usr_other_qcap', role: 'keeper', name: 'Other' },
      session: { id: 'ses_other', userId: 'usr_other_qcap', expiresAt: new Date(fixture.getClockTime() + 86400000).toISOString() }
    });
    await expect(turn(prepared, 'Wrong actor?')).rejects.toMatchObject({ code: ERROR_CODES.FORBIDDEN, status: 403 });

    fixture.registerSession(keeperReq, {
      authenticated: true,
      user: { id: 'usr_keeper_qcap', role: 'keeper', name: 'Keeper' },
      session: { id: 'ses_keeper', userId: 'usr_keeper_qcap', expiresAt: new Date(fixture.getClockTime() + 86400000).toISOString() }
    });
    const configPrepared = await prepare();
    await service.updateSettings({ req: ownerReq, body: { enabled: false } });
    // Disabling is a configuration change that revokes live reviews outright.
    await expect(turn(configPrepared, 'Disabled?')).rejects.toMatchObject({ code: ERROR_CODES.CONTEXT_NOT_FOUND, status: 404 });
    await service.updateSettings({ req: ownerReq, body: { enabled: true } });

    const restorePrepared = await prepare();
    fenceEpoch = 1;
    await expect(turn(restorePrepared, 'Restored?')).rejects.toMatchObject({ code: ERROR_CODES.CONTEXT_INVALIDATED });
  });
});
