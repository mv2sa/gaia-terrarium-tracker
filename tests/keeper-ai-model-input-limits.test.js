'use strict';

const fs = require('fs');

const { createKeeperAiService } = require('../lib/services/keeper-ai');
const { createStateStore } = require('../lib/keeper-ai/state-store');
const { createReviewContextStore } = require('../lib/keeper-ai/review-context-store');
const { parseAndFilterCatalogPage } = require('../lib/keeper-ai/google-catalog');
const {
  LIMITS,
  ERROR_CODES,
  PROMPT_VERSION,
  SCHEMA_VERSION,
  VALIDATION_CONTRACT_VERSION,
  INVENTORY_VERSION
} = require('../lib/keeper-ai/constants');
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

function catalogPage(...limits) {
  return JSON.stringify({
    models: limits.map((entry, index) => ({
      name: `models/gemini-limit-${index + 1}`,
      displayName: `Gemini Limit ${index + 1}`,
      supportedGenerationMethods: ['generateContent', 'countTokens'],
      inputTokenLimit: entry,
      outputTokenLimit: 8192
    }))
  });
}

describe('Keeper AI selected-model input ceiling', () => {
  let fixture;
  let notesDir;
  let service;
  let client;
  let behavior;
  let ownerReq;
  let keeperReq;
  let now;

  beforeEach(async () => {
    fixture = createRuntimeFixture({ prefix: 'keeper-ai-model-limits-' });
    notesDir = fixture.notesDir;
    now = fixture.getClockTime();
    ownerReq = fixture.createMockReq({ userId: 'usr_owner_limits', role: 'owner' });
    keeperReq = fixture.createMockReq({ userId: 'usr_keeper_limits', role: 'keeper' });

    behavior = {
      models: [{ id: 'gemini-limit-1', name: 'Gemini Limit 1', input_token_limit: 32000, output_token_limit: 8192 }],
      count: async () => ({ totalTokens: 100 }),
      generate: async () => ({
        parsedJson: syntheticPayload(),
        usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 40, thoughtsTokenCount: 0 },
        modelVersion: 'gemini-limit-1'
      })
    };
    client = {
      listModels: jest.fn(async () => ({ models: behavior.models })),
      countTokens: jest.fn(async options => { await options.beforeRequest?.(); return behavior.count(options); }),
      generateContent: jest.fn(async options => { await options.beforeRequest?.(); return behavior.generate(options); })
    };
    service = createKeeperAiService({
      notesDir,
      diagnosticService: { getLatestReport: jest.fn(async (_t, id) => fixture.createStandardReport(id || 'primary')) },
      resolveCurrentIdentity: fixture.resolveCurrentIdentity,
      resolveCurrentScope: fixture.resolveCurrentScope,
      googleClient: client,
      clock: fixture.getClockTime
    });
    await configure('gemini-limit-1');
  });

  afterEach(() => {
    fixture.cleanup();
    jest.restoreAllMocks();
  });

  function advance(ms = LIMITS.COOLDOWN_MS + 1000) {
    now = fixture.advanceClock(ms);
    return now;
  }

  function store() {
    return createStateStore({ notesDir, clock: fixture.getClockTime });
  }

  function stateStoreState() {
    return store().readState();
  }

  async function configure(modelId, { validate = true } = {}) {
    const model = behavior.models.find(item => item.id === modelId);
    if (!store().readState().key) {
      await service.setKey({ req: ownerReq, body: { key: 'AIzaSyD-model-limits-key-1234', consent: true } });
    }
    advance();
    await service.listModels({ req: ownerReq });
    await service.updateSettings({ req: ownerReq, body: { model: model.id, daily_limit: 100 } });
    if (validate) {
      advance();
      const priorCount = behavior.count;
      const priorGenerate = behavior.generate;
      behavior.count = async () => ({ totalTokens: 100 });
      behavior.generate = async () => ({
        parsedJson: syntheticPayload(),
        usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 40, thoughtsTokenCount: 0 },
        modelVersion: model.id
      });
      try {
        await service.runTest({ req: ownerReq });
      } finally {
        behavior.count = priorCount;
        behavior.generate = priorGenerate;
      }
      await service.updateSettings({ req: ownerReq, body: { enabled: true } });
    }
  }

  async function prepare(question = 'Review the recorded target.') {
    advance();
    return service.prepareReview({ req: keeperReq, body: { saved_at: SAVED_AT, question, include_notes: false } });
  }

  async function turn(prepared, question) {
    advance();
    return service.turnReview({ req: keeperReq, reviewId: prepared.review_id, body: { question, consent: true } });
  }

  describe('catalog capability floor', () => {
    test('keeps the minimum supported capability but accepts larger advertised limits', () => {
      const models = new Map();
      parseAndFilterCatalogPage(catalogPage(15999, 16000, 32000, 1048576), models);
      expect([...models.values()].map(m => m.input_token_limit)).toEqual([16000, 32000, 1048576]);
      expect(LIMITS.MIN_MODEL_INPUT_TOKENS).toBe(16000);
      expect(LIMITS.INPUT_TOKENS).toBeUndefined();
      expect(LIMITS.OUTPUT_TOKENS).toBe(2000);
      expect(LIMITS.FOLLOWUPS).toBeUndefined();
      // Budget policy change only: grounding/editorial/compatibility identities are unchanged.
      expect(PROMPT_VERSION).toBe('keeper-ai-turn-v5');
      expect(SCHEMA_VERSION).toBe('keeper-ai-response-v2');
      expect(VALIDATION_CONTRACT_VERSION).toBe('keeper-ai-validation-v3');
      expect(INVENTORY_VERSION).toBe('keeper-inventory-v1');
    });
  });

  describe('effective ceiling follows the selected model', () => {
    test('32000 model accepts 16001 counted tokens and reports 32000 in DTO and review limits', async () => {
      behavior.count = async () => ({ totalTokens: 16001 });
      behavior.generate = async () => ({
        parsedJson: reviewPayload(),
        usageMetadata: { promptTokenCount: 16001, candidatesTokenCount: 40, thoughtsTokenCount: 0 },
        modelVersion: 'gemini-limit-1'
      });
      expect(service.getStatus({ req: ownerReq }).limits.input_tokens).toBe(32000);
      const prepared = await prepare();
      expect(prepared.limits.input_tokens).toBe(32000);
      expect(prepared.manifest.snapshot_id).toHaveLength(64);
      const result = await turn(prepared, 'Review the recorded target.');
      expect(result.response.answer).toContain('24C');
      expect(client.countTokens).toHaveBeenCalled();
    });

    test('32001 counted tokens on a 32000 model fails before generation; 16001 on a 16000 model also fails', async () => {
      behavior.models = [
        { id: 'gemini-limit-1', name: 'Gemini Limit 1', input_token_limit: 32000, output_token_limit: 8192 },
        { id: 'gemini-limit-2', name: 'Gemini Limit 2', input_token_limit: 16000, output_token_limit: 8192 }
      ];
      behavior.count = async () => ({ totalTokens: 32001 });
      const prepared = await prepare();
      client.generateContent.mockClear();
      await expect(turn(prepared, 'Review the recorded target.')).rejects.toMatchObject({ code: ERROR_CODES.INPUT_TOKEN_LIMIT_EXCEEDED });
      expect(client.generateContent).not.toHaveBeenCalled();

      await configure('gemini-limit-2');
      behavior.count = async () => ({ totalTokens: 16001 });
      const smaller = await prepare();
      client.generateContent.mockClear();
      await expect(turn(smaller, 'Review the recorded target.')).rejects.toMatchObject({ code: ERROR_CODES.INPUT_TOKEN_LIMIT_EXCEEDED });
      expect(client.generateContent).not.toHaveBeenCalled();
    });

    test('16000 tokens is accepted on a 16000 model', async () => {
      behavior.models = [{ id: 'gemini-limit-2', name: 'Gemini Limit 2', input_token_limit: 16000, output_token_limit: 8192 }];
      behavior.models.unshift({ id: 'gemini-limit-1', name: 'Gemini Limit 1', input_token_limit: 32000, output_token_limit: 8192 });
      await configure('gemini-limit-2');
      behavior.count = async () => ({ totalTokens: 16000 });
      behavior.generate = async () => ({
        parsedJson: reviewPayload(),
        usageMetadata: { promptTokenCount: 16000, candidatesTokenCount: 40, thoughtsTokenCount: 0 },
        modelVersion: 'gemini-limit-2'
      });
      const prepared = await prepare();
      expect(prepared.limits.input_tokens).toBe(16000);
      await expect(turn(prepared, 'Review the recorded target.')).resolves.toBeTruthy();
    });

    test('one-million model accepts 16001 and rejects 1000001 before generation', async () => {
      behavior.models = [{ id: 'gemini-limit-1', name: 'Gemini Limit 1', input_token_limit: 1048576, output_token_limit: 8192 }];
      await configure('gemini-limit-1');
      behavior.count = async () => ({ totalTokens: 16001 });
      behavior.generate = async () => ({
        parsedJson: reviewPayload(),
        usageMetadata: { promptTokenCount: 16001, candidatesTokenCount: 40, thoughtsTokenCount: 0 },
        modelVersion: 'gemini-limit-1'
      });
      const prepared = await prepare();
      expect(prepared.limits.input_tokens).toBe(1048576);
      await expect(turn(prepared, 'Review the recorded target.')).resolves.toBeTruthy();

      behavior.count = async () => ({ totalTokens: 1048577 });
      client.generateContent.mockClear();
      const second = await prepare();
      await expect(turn(second, 'Review the recorded target.')).rejects.toMatchObject({ code: ERROR_CODES.INPUT_TOKEN_LIMIT_EXCEEDED });
      expect(client.generateContent).not.toHaveBeenCalled();
    });

    test('provider usage over the advertised limit is rejected after usage is recorded', async () => {
      behavior.count = async () => ({ totalTokens: 32000 });
      behavior.generate = async () => ({
        parsedJson: reviewPayload(),
        usageMetadata: { promptTokenCount: 32001, candidatesTokenCount: 40, thoughtsTokenCount: 0 },
        modelVersion: 'gemini-limit-1'
      });
      const prepared = await prepare();
      const before = store().readState().usage;
      await expect(turn(prepared, 'Review the recorded target.')).rejects.toMatchObject({ code: ERROR_CODES.INPUT_TOKEN_LIMIT_EXCEEDED });
      const usage = store().readState().usage;
      expect(usage.calls).toBe(before.calls + 2);
      expect(usage.prompt_tokens).toBe(before.prompt_tokens + 32001);
      expect(usage.unknown_usage_calls).toBe(0);
      expect(client.countTokens).toHaveBeenCalledTimes(2);
      expect(client.generateContent).toHaveBeenCalledTimes(2);
    });

    test('settings/model change moves the reported ceiling to the newly selected model', async () => {
      behavior.models = [
        { id: 'gemini-limit-1', name: 'Gemini Limit 1', input_token_limit: 32000, output_token_limit: 8192 },
        { id: 'gemini-limit-2', name: 'Gemini Limit 2', input_token_limit: 65536, output_token_limit: 8192 }
      ];
      expect(service.getStatus({ req: ownerReq }).limits.input_tokens).toBe(32000);
      advance();
      await service.listModels({ req: ownerReq });
      await service.updateSettings({ req: ownerReq, body: { model: 'gemini-limit-2' } });
      expect(service.getStatus({ req: ownerReq }).limits.input_tokens).toBe(65536);
      expect(service.getStatus({ req: ownerReq }).validated).toBe(false);
    });
  });

  describe('missing, stale or invalid cached limits fail closed', () => {
    test('no selected model reports null and no invented ceiling', () => {
      const fresh = createRuntimeFixture({ prefix: 'keeper-ai-empty-limits-' });
      try {
        const empty = createKeeperAiService({
          notesDir: fresh.notesDir,
          resolveCurrentIdentity: fresh.resolveCurrentIdentity,
          resolveCurrentScope: fresh.resolveCurrentScope,
          clock: fresh.getClockTime
        });
        const req = fresh.createMockReq({ userId: 'usr_owner_empty', role: 'owner' });
        expect(empty.getStatus({ req }).limits.input_tokens).toBeNull();
        expect(empty.getStatus({ req }).limits.output_tokens).toBe(2000);
        expect(empty.getStatus({ req }).limits.followups).toBeNull();
        expect(empty.getStatus({ req }).limits.idle_minutes).toBe(30);
        expect(empty.getStatus({ req }).limits.lifetime_minutes).toBe(120);
      } finally {
        fresh.cleanup();
      }
    });

    test('stale catalog key revision reports null and prepare fails without changing state', async () => {
      const preparedBefore = service.getStatus({ req: ownerReq });
      expect(preparedBefore.limits.input_tokens).toBe(32000);
      store().mutateState(fresh => { fresh.catalog_key_revision = 'stale-revision'; });
      expect(service.getStatus({ req: ownerReq }).limits.input_tokens).toBeNull();
      const before = store().readState();
      await expect(prepare()).rejects.toMatchObject({ code: 'MODEL_CATALOG_REQUIRED' });
      const after = store().readState();
      expect(after.config_epoch).toBe(before.config_epoch);
      expect(after.enabled).toBe(before.enabled);
      expect(after.validated_contract).toBe(before.validated_contract);
      expect(after.validation_block_reason).toBeNull();
    });

    test('invalid cached limit values never become an effective ceiling', () => {
      const state = store().readState();
      for (const invalid of [0, -5, 1.5, '32000', null, undefined, Number.NaN]) {
        const model = { ...state.catalog_models[0], input_token_limit: invalid };
        expect(store().selectedInputTokenLimit({ ...state, catalog_models: [model] })).toBeNull();
      }
      expect(store().selectedInputTokenLimit({ ...state, catalog_key_revision: 'other' })).toBeNull();
      expect(store().selectedInputTokenLimit({ ...state, model: 'gemini-missing' })).toBeNull();
      expect(store().selectedInputTokenLimit(null)).toBeNull();
      expect(store().selectedInputTokenLimit({ ...state, model: null })).toBeNull();
    });

    test('zero cached limit fails closed without enabling or deleting validation', async () => {
      store().mutateState(fresh => {
        fresh.catalog_models = fresh.catalog_models.map(model => ({ ...model, input_token_limit: 0 }));
      });
      expect(service.getStatus({ req: ownerReq }).limits.input_tokens).toBeNull();
      const before = store().readState();
      await expect(prepare()).rejects.toMatchObject({ code: ERROR_CODES.INVALID_SETTINGS });
      const after = store().readState();
      expect(after.enabled).toBe(before.enabled);
      expect(after.validated_contract).toBe(before.validated_contract);
      expect(after.config_epoch).toBe(before.config_epoch);
      expect(after.validation_block_reason).toBeNull();
    });

    test('runTest with a selected model missing from a stale catalog fails closed without admitting', async () => {
      await service.updateSettings({ req: ownerReq, body: { enabled: false } });
      const before = store().readState();
      store().mutateState(fresh => {
        fresh.catalog_models = [];
      });
      const revocations = client.countTokens.mock.calls.length;
      advance();
      await expect(service.runTest({ req: ownerReq })).rejects.toMatchObject({ code: 'INVALID_SETTINGS' });
      const after = store().readState();
      expect(after.enabled).toBe(false);
      expect(after.validated_contract).toBe(before.validated_contract);
      expect(client.countTokens.mock.calls.length).toBe(revocations);
    });
  });

  describe('catalog refresh during the prepare await', () => {
    function raceService(diagnosticService, contexts) {
      return createKeeperAiService({
        notesDir,
        diagnosticService,
        resolveCurrentIdentity: fixture.resolveCurrentIdentity,
        resolveCurrentScope: fixture.resolveCurrentScope,
        googleClient: client,
        reviewContextStore: contexts,
        clock: fixture.getClockTime
      });
    }

    test('a catalog refresh that lowers the selected ceiling is reflected in prepare and generation', async () => {
      let release;
      const gate = new Promise(resolve => { release = resolve; });
      const contexts = createReviewContextStore({ clock: fixture.getClockTime });
      const svc = raceService({ getLatestReport: async () => { await gate; return fixture.createStandardReport('primary'); } }, contexts);
      const preparedPromise = svc.prepareReview({
        req: keeperReq,
        body: { saved_at: SAVED_AT, question: 'Review the recorded target.', include_notes: false }
      });

      // Real catalog refresh through the service while the report fetch is pending.
      advance();
      behavior.models = [{ id: 'gemini-limit-1', name: 'Gemini Limit 1', input_token_limit: 16000, output_token_limit: 8192 }];
      await service.listModels({ req: ownerReq });
      release();

      const prepared = await preparedPromise;
      expect(prepared.limits.input_tokens).toBe(16000);
      expect(svc.getStatus({ req: ownerReq }).limits.input_tokens).toBe(16000);
      expect(contexts.size()).toBe(1);

      behavior.count = async () => ({ totalTokens: 16001 });
      client.generateContent.mockClear();
      await expect(svc.turnReview({
        req: keeperReq, reviewId: prepared.review_id, body: { question: 'Review the recorded target.', consent: true }
      })).rejects.toMatchObject({ code: ERROR_CODES.INPUT_TOKEN_LIMIT_EXCEEDED });
      expect(client.generateContent).not.toHaveBeenCalled();

      advance();
      behavior.count = async () => ({ totalTokens: 16000 });
      behavior.generate = async () => ({
        parsedJson: reviewPayload(),
        usageMetadata: { promptTokenCount: 16000, candidatesTokenCount: 40, thoughtsTokenCount: 0 },
        modelVersion: 'gemini-limit-1'
      });
      await expect(svc.turnReview({
        req: keeperReq, reviewId: prepared.review_id, body: { question: 'Review the recorded target.', consent: true }
      })).resolves.toBeTruthy();
    });

    test('a catalog refresh that removes the selected model fails prepare closed without a context or provider call', async () => {
      let release;
      const gate = new Promise(resolve => { release = resolve; });
      const contexts = createReviewContextStore({ clock: fixture.getClockTime });
      const svc = raceService({ getLatestReport: async () => { await gate; return fixture.createStandardReport('primary'); } }, contexts);
      const preparedPromise = svc.prepareReview({
        req: keeperReq,
        body: { saved_at: SAVED_AT, question: 'Review the recorded target.', include_notes: false }
      });

      advance();
      behavior.models = [{ id: 'gemini-limit-other', name: 'Gemini Other', input_token_limit: 64000, output_token_limit: 8192 }];
      await service.listModels({ req: ownerReq });
      const before = stateStoreState();
      const counts = client.countTokens.mock.calls.length;
      const generates = client.generateContent.mock.calls.length;
      release();

      await expect(preparedPromise).rejects.toMatchObject({ code: ERROR_CODES.INVALID_SETTINGS });
      expect(contexts.size()).toBe(0);
      expect(client.countTokens.mock.calls.length).toBe(counts);
      expect(client.generateContent.mock.calls.length).toBe(generates);
      const after = stateStoreState();
      expect(after.config_epoch).toBe(before.config_epoch);
      expect(after.enabled).toBe(before.enabled);
      expect(after.validated_contract).toBe(before.validated_contract);
      expect(after.validation_block_reason).toBeNull();
      // The previously selected model no longer exists in the refreshed catalog.
      expect(service.getStatus({ req: ownerReq }).limits.input_tokens).toBeNull();
    });
  });

  describe('assembled dense review under each ceiling', () => {
    async function denseReport() {
      const records = Array.from({ length: 40 }, (_, i) => ({
        label: `Target ${i + 1}`,
        temperature_day: { min_c: 24 + (i % 3) / 10, max_c: 28 + (i % 4) / 10 }
      }));
      const report = fixture.createStandardReport('primary').report;
      report.sections[0].records = records;
      return report;
    }

    test('16001 assembled tokens pass on a 32000 model and the same count fails on a 16000 model', async () => {
      const report = await denseReport();
      service = createKeeperAiService({
        notesDir,
        diagnosticService: { getLatestReport: jest.fn(async () => ({ status: 'saved', saved_at: SAVED_AT, report })) },
        resolveCurrentIdentity: fixture.resolveCurrentIdentity,
        resolveCurrentScope: fixture.resolveCurrentScope,
        googleClient: client,
        clock: fixture.getClockTime
      });
      behavior.count = async () => ({ totalTokens: 16001 });
      behavior.generate = async () => ({
        parsedJson: reviewPayload(),
        usageMetadata: { promptTokenCount: 16001, candidatesTokenCount: 40, thoughtsTokenCount: 0 },
        modelVersion: 'gemini-limit-1'
      });
      const prepared = await prepare('Summarise this dense saved report.');
      expect(prepared.manifest.evidence_count).toBeGreaterThan(1);
      expect(service.getStatus({ req: ownerReq }).limits.input_tokens).toBe(prepared.limits.input_tokens);
      const result = await turn(prepared, 'Summarise this dense saved report.');
      expect(result.response.answer).toContain('24C');
      expect(result.provenance.snapshot_id).toBe(prepared.manifest.snapshot_id);
      expect(Object.keys(result)).toEqual(expect.arrayContaining(['review_id', 'snapshot_id', 'response', 'provenance', 'usage', 'remaining_followups']));

      behavior.models = [
        { id: 'gemini-limit-1', name: 'Gemini Limit 1', input_token_limit: 16000, output_token_limit: 8192 }
      ];
      await configure('gemini-limit-1');
      const smaller = await prepare('Summarise this dense saved report.');
      expect(smaller.limits.input_tokens).toBe(16000);
      expect(service.getStatus({ req: ownerReq }).limits.input_tokens).toBe(smaller.limits.input_tokens);
      // The same pinned evidence and snapshot are used; only the request capacity differs.
      expect(smaller.manifest.snapshot_id).toBe(prepared.manifest.snapshot_id);
      expect(smaller.manifest.evidence_count).toBe(prepared.manifest.evidence_count);
      await expect(turn(smaller, 'Summarise this dense saved report.'))
        .rejects.toMatchObject({ code: ERROR_CODES.INPUT_TOKEN_LIMIT_EXCEEDED });
    });

    test('repeated follow-ups retain full committed history at every ceiling', async () => {
      behavior.count = async () => ({ totalTokens: 16001 });
      behavior.generate = async () => ({
        parsedJson: reviewPayload(),
        usageMetadata: { promptTokenCount: 16001, candidatesTokenCount: 40, thoughtsTokenCount: 0 },
        modelVersion: 'gemini-limit-1'
      });
      const prepared = await prepare('Review the target.');
      const sent = [];
      const seen = [];
      const originalGenerate = behavior.generate;
      behavior.generate = async options => {
        sent.push(options.contents.length);
        seen.push(JSON.stringify(options.contents));
        return originalGenerate(options);
      };
      await turn(prepared, 'Review the target.');
      for (let i = 1; i <= 4; i++) await turn(prepared, `Follow-up ${i}?`);
      // Base + every committed exchange + the current question: history is never truncated.
      expect(sent).toEqual([1, 3, 5, 7, 9]);
      expect(seen.at(-1)).toContain('"text":"Follow-up 1?"');
      expect(seen.at(-1)).toContain('"text":"Follow-up 4?"');
      const context = await service.getEvidence({ req: keeperReq, reviewId: prepared.review_id, evidenceId: 'ev_targets_1' });
      expect(context.id).toBe('ev_targets_1');
    });
  });
});
