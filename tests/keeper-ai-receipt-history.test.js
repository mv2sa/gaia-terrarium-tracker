'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const { createKeeperAiService } = require('../lib/services/keeper-ai');
const { createStateStore } = require('../lib/keeper-ai/state-store');
const { createReviewContextStore } = require('../lib/keeper-ai/review-context-store');
const { ERROR_CODES, LIMITS } = require('../lib/keeper-ai/constants');
const { createRuntimeFixture } = require('./helpers/keeper-ai-runtime-fixture');

const SAVED_AT = '2026-10-15T12:00:00.000Z';

function syntheticPayload(overrides = {}) {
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
    approved_source_views: ['ev_targets_1'],
    ...overrides
  };
}

function reviewPayload(overrides = {}) {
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
    approved_source_views: ['ev_targets_1'],
    ...overrides
  };
}

describe('Keeper AI receipt retention and bounded provider history', () => {
  let fixture;
  let notesDir;
  let service;
  let client;
  let behavior;
  let contextsSpy;
  let fenceEpoch;
  let ownerReq;
  let keeperReq;
  let now;

  beforeEach(async () => {
    fixture = createRuntimeFixture({ prefix: 'keeper-ai-receipt-history-' });
    notesDir = fixture.notesDir;
    fenceEpoch = 0;
    now = fixture.getClockTime();
    ownerReq = fixture.createMockReq({ userId: 'usr_owner_rh', role: 'owner' });
    keeperReq = fixture.createMockReq({ userId: 'usr_keeper_rh', role: 'keeper' });

    behavior = {
      count: async () => ({ totalTokens: 100 }),
      generate: async () => ({ parsedJson: syntheticPayload(), usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 40, thoughtsTokenCount: 0 }, modelVersion: 'gemini-2.5-flash' })
    };
    client = {
      listModels: jest.fn(async () => ({ models: [
        { id: 'gemini-2.5-flash', name: 'Gemini 2.5 Flash', input_token_limit: 1000000, output_token_limit: 8192 },
        { id: 'gemini-2.5-pro', name: 'Gemini 2.5 Pro', input_token_limit: 1000000, output_token_limit: 8192 }
      ] })),
      countTokens: jest.fn(async options => {
        await options.beforeRequest?.();
        return behavior.count(options);
      }),
      generateContent: jest.fn(async options => {
        await options.beforeRequest?.();
        return behavior.generate(options);
      })
    };
    const realContexts = createReviewContextStore({ clock: fixture.getClockTime });
    contextsSpy = {
      createContext: jest.fn(realContexts.createContext),
      getContext: jest.fn(realContexts.getContext),
      deleteContext: jest.fn(realContexts.deleteContext),
      revokeContext: jest.fn(realContexts.revokeContext),
      revokeAll: jest.fn(realContexts.revokeAll),
      sweepExpired: jest.fn(realContexts.sweepExpired),
      totalBytes: jest.fn(realContexts.totalBytes),
      size: jest.fn(realContexts.size),
      assertCanAppendHistory: jest.fn(realContexts.assertCanAppendHistory),
      updateContextBytes: jest.fn(realContexts.updateContextBytes)
    };

    service = createKeeperAiService({
      notesDir,
      diagnosticService: {
        getLatestReport: jest.fn(async (_tPaths, enclosureId) => fixture.createStandardReport(enclosureId || 'primary'))
      },
      resolveCurrentIdentity: fixture.resolveCurrentIdentity,
      resolveCurrentScope: fixture.resolveCurrentScope,
      reportRestoreFence: { epoch: () => fenceEpoch, isBlocked: () => false },
      reviewContextStore: contextsSpy,
      googleClient: client,
      clock: fixture.getClockTime
    });
  });

  afterEach(() => {
    fixture.cleanup();
    jest.restoreAllMocks();
  });

  function advance(ms = LIMITS.COOLDOWN_MS + 1000) {
    now = fixture.advanceClock(ms);
    return now;
  }

  function stateStore() {
    return createStateStore({ notesDir, clock: fixture.getClockTime });
  }

  function receiptOf() {
    const state = stateStore().readState();
    return {
      validated: state.validated_key_revision,
      model: state.validated_model,
      contract: state.validated_contract,
      block: state.validation_block_reason,
      enabled: state.enabled,
      keyRevision: state.key_revision,
      configEpoch: state.config_epoch
    };
  }

  async function configureAndValidate() {
    await service.setKey({ req: ownerReq, body: { key: 'AIzaSyD-receipt-key-123456', consent: true } });
    advance();
    await service.listModels({ req: ownerReq });
    await service.updateSettings({ req: ownerReq, body: { model: 'gemini-2.5-flash', daily_limit: 100 } });
    advance();
    await service.runTest({ req: ownerReq });
    await service.updateSettings({ req: ownerReq, body: { enabled: true } });
  }

  async function prepare(question = 'How is the recorded target?') {
    advance();
    return service.prepareReview({ req: keeperReq, body: { saved_at: SAVED_AT, question, include_notes: false } });
  }

  async function turn(prepared, question) {
    advance();
    return service.turnReview({ req: keeperReq, reviewId: prepared.review_id, body: { question, consent: true } });
  }

  describe('runTest receipt contract', () => {
    test('success stamps the current receipt and never auto-enables', async () => {
      await configureAndValidate();
      await service.updateSettings({ req: ownerReq, body: { enabled: false } });
      const before = receiptOf();
      advance();
      const result = await service.runTest({ req: ownerReq });
      expect(result.success).toBe(true);
      const after = receiptOf();
      expect(after.validated).toBe(before.validated);
      expect(after.contract).toBe(before.contract);
      expect(after.block).toBeNull();
      expect(after.enabled).toBe(false);
    });

    test('count-phase network failure preserves the matching receipt with AI off', async () => {
      await configureAndValidate();
      const before = receiptOf();
      expect(before.enabled).toBe(true);
      advance();
      behavior.count = async () => { throw Object.assign(new Error('network'), { code: 'NETWORK_ERROR' }); };
      await expect(service.runTest({ req: ownerReq })).rejects.toMatchObject({ code: 'NETWORK_ERROR' });
      const after = receiptOf();
      expect(after.validated).toBe(before.validated);
      expect(after.contract).toBe(before.contract);
      expect(after.block).toBeNull();
      expect(after.enabled).toBe(false);
      expect(contextsSpy.revokeAll).toHaveBeenCalled();
      expect(service.getStatus({ req: ownerReq })).toMatchObject({ validated: true, enabled: false });
      // The retained receipt can be re-enabled without a redundant retest.
      await service.updateSettings({ req: ownerReq, body: { enabled: true } });
      expect(service.getStatus({ req: ownerReq })).toMatchObject({ validated: true, enabled: true });
    });

    test('count-phase malformed count INVALID_RESPONSE preserves the receipt', async () => {
      await configureAndValidate();
      const before = receiptOf();
      advance();
      behavior.count = async () => {
        throw Object.assign(new Error('Invalid totalTokens returned by Google countTokens.'), { code: ERROR_CODES.INVALID_RESPONSE });
      };
      await expect(service.runTest({ req: ownerReq })).rejects.toMatchObject({ code: ERROR_CODES.INVALID_RESPONSE });
      expect(receiptOf().validated).toBe(before.validated);
      expect(receiptOf().enabled).toBe(false);
    });

    test('count-phase input-cap rejection preserves the receipt', async () => {
      await configureAndValidate();
      const before = receiptOf();
      advance();
      behavior.count = async () => ({ totalTokens: 1000001 });
      behavior.generate = async () => { throw new Error('generation must not run'); };
      client.generateContent.mockClear();
      await expect(service.runTest({ req: ownerReq })).rejects.toMatchObject({ code: ERROR_CODES.INPUT_TOKEN_LIMIT_EXCEEDED });
      expect(client.generateContent).not.toHaveBeenCalled();
      expect(receiptOf().validated).toBe(before.validated);
      expect(receiptOf().enabled).toBe(false);
    });

    test('count-phase provider credential/model rejections clear the matching receipt', async () => {
      for (const status of [401, 403, 404]) {
        behavior.count = async () => ({ totalTokens: 100 });
        await configureAndValidate();
        expect(receiptOf().validated).toBeTruthy();
        advance();
        behavior.count = async () => {
          throw Object.assign(new Error(`Google API countTokens failed (${status}).`), { code: 'GOOGLE_API_ERROR', status });
        };
        await expect(service.runTest({ req: ownerReq })).rejects.toMatchObject({ code: 'GOOGLE_API_ERROR' });
        const after = receiptOf();
        expect(after.validated).toBeNull();
        expect(after.model).toBeNull();
        expect(after.contract).toBeNull();
        expect(after.block).toBeNull();
        expect(after.enabled).toBe(false);
      }
    });

    test('count-phase non-credential provider failures preserve the receipt', async () => {
      for (const status of [400, 429, 500, 503]) {
        behavior.count = async () => ({ totalTokens: 100 });
        await configureAndValidate();
        const before = receiptOf();
        advance();
        behavior.count = async () => {
          throw Object.assign(new Error(`Google API countTokens failed (${status}).`), { code: 'GOOGLE_API_ERROR', status });
        };
        await expect(service.runTest({ req: ownerReq })).rejects.toMatchObject({ code: 'GOOGLE_API_ERROR' });
        expect(receiptOf().validated).toBe(before.validated);
        expect(receiptOf().contract).toBe(before.contract);
        expect(receiptOf().enabled).toBe(false);
      }
    });

    test('generic app/auth/scope failures during count never count as provider key rejection', async () => {
      for (const code of [ERROR_CODES.AUTH_REQUIRED, ERROR_CODES.FORBIDDEN, 'CONTEXT_INVALIDATED', 'STATE_MUTATION_CONFLICT']) {
        behavior.count = async () => ({ totalTokens: 100 });
        await configureAndValidate();
        const before = receiptOf();
        advance();
        behavior.count = async () => {
          throw Object.assign(new Error(code), { code, status: code === ERROR_CODES.AUTH_REQUIRED ? 401 : 403 });
        };
        await expect(service.runTest({ req: ownerReq })).rejects.toMatchObject({ code });
        expect(receiptOf().validated).toBe(before.validated);
        expect(receiptOf().contract).toBe(before.contract);
      }
    });

    test('a non-matching receipt keeps its closed block reason on a provider key rejection', async () => {
      await configureAndValidate();
      // Replace the key: the previous receipt is cleared with the closed key_changed reason.
      await service.setKey({ req: ownerReq, body: { key: 'AIzaSyD-other-key-888888', consent: true } });
      expect(receiptOf().block).toBe('key_changed');
      advance();
      await service.listModels({ req: ownerReq });
      await service.updateSettings({ req: ownerReq, body: { model: 'gemini-2.5-flash' } });
      advance();
      behavior.count = async () => {
        throw Object.assign(new Error('Google API countTokens failed (401).'), { code: 'GOOGLE_API_ERROR', status: 401 });
      };
      await expect(service.runTest({ req: ownerReq })).rejects.toMatchObject({ code: 'GOOGLE_API_ERROR' });
      // Nothing matched, so the closed retest reason is preserved rather than rewritten.
      expect(receiptOf().block).toBe('key_changed');
      expect(receiptOf().enabled).toBe(false);
    });

    test('count-phase credential rejection during a concurrent key replacement is fenced', async () => {
      await configureAndValidate();
      const oldRevision = receiptOf().keyRevision;
      advance();
      let release;
      const gate = new Promise(resolve => { release = resolve; });
      behavior.count = async () => {
        await gate;
        throw Object.assign(new Error('Google API countTokens failed (401).'), { code: 'GOOGLE_API_ERROR', status: 401 });
      };
      const pending = service.runTest({ req: ownerReq });
      await service.setKey({ req: ownerReq, body: { key: 'AIzaSyD-replacement-key-777777', consent: true } });
      const replaced = receiptOf();
      release();
      await expect(pending).rejects.toMatchObject({ code: 'STATE_MUTATION_CONFLICT', status: 409 });
      const after = receiptOf();
      expect(after.keyRevision).toBe(replaced.keyRevision);
      expect(after.keyRevision).not.toBe(oldRevision);
      expect(after.validated).toBeNull();
      expect(after.enabled).toBe(false);
    });

    test('generation-phase schema/citation rejection clears the receipt', async () => {
      await configureAndValidate();
      expect(receiptOf().validated).toBeTruthy();
      advance();
      behavior.generate = async () => ({
        parsedJson: syntheticPayload({ approved_source_views: ['ev_missing'], evidence_backed_findings: [], answer: 'Bad.' }),
        usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 40, thoughtsTokenCount: 0 },
        modelVersion: 'gemini-2.5-flash'
      });
      await expect(service.runTest({ req: ownerReq })).rejects.toMatchObject({ code: ERROR_CODES.INVALID_EVIDENCE_CITATION });
      const after = receiptOf();
      expect(after.validated).toBeNull();
      expect(after.model).toBeNull();
      expect(after.contract).toBeNull();
      expect(after.enabled).toBe(false);
      expect(service.getStatus({ req: ownerReq })).toMatchObject({ validated: false, validation_state: 'not_tested' });
      // A cleared receipt cannot be re-enabled without a fresh successful test.
      expect(() => service.updateSettings({ req: ownerReq, body: { enabled: true } })).toThrow('MODEL_NOT_VALIDATED');
    });

    test('generation-phase policy rejection clears the receipt', async () => {
      await configureAndValidate();
      advance();
      behavior.generate = async () => ({
        parsedJson: syntheticPayload({ answer: 'The enclosure is verified safe at 24C.' }),
        usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 40, thoughtsTokenCount: 0 },
        modelVersion: 'gemini-2.5-flash'
      });
      await expect(service.runTest({ req: ownerReq })).rejects.toMatchObject({ code: ERROR_CODES.SAFETY_POLICY_VIOLATION });
      expect(receiptOf().validated).toBeNull();
      expect(receiptOf().enabled).toBe(false);
    });

    test('generation-phase malformed output INVALID_RESPONSE clears the receipt', async () => {
      await configureAndValidate();
      advance();
      behavior.generate = async () => {
        throw Object.assign(new Error('Invalid JSON response from Google generateContent.'), { code: ERROR_CODES.INVALID_RESPONSE });
      };
      await expect(service.runTest({ req: ownerReq })).rejects.toMatchObject({ code: ERROR_CODES.INVALID_RESPONSE });
      expect(receiptOf().validated).toBeNull();
    });

    test('generation 400 and 5xx stay infrastructure and preserve; definite 401/403/404 clear', async () => {
      await configureAndValidate();
      const baseline = receiptOf().validated;
      expect(baseline).toBeTruthy();
      for (const status of [400, 429, 500, 503]) {
        advance();
        behavior.generate = async () => {
          throw Object.assign(new Error(`Google API generation failed (${status}).`), { code: 'GOOGLE_API_ERROR', status });
        };
        await expect(service.runTest({ req: ownerReq })).rejects.toMatchObject({ code: 'GOOGLE_API_ERROR' });
        expect(receiptOf().validated).toBe(baseline);
        expect(receiptOf().enabled).toBe(false);
      }
    });

    test('definite generation credential rejection clears; generation 5xx preserves', async () => {
      await configureAndValidate();
      advance();
      behavior.generate = async () => {
        throw Object.assign(new Error('Google API generation failed (403).'), { code: 'GOOGLE_API_ERROR', status: 403 });
      };
      await expect(service.runTest({ req: ownerReq })).rejects.toMatchObject({ code: 'GOOGLE_API_ERROR' });
      expect(receiptOf().validated).toBeNull();

      await service.setKey({ req: ownerReq, body: { key: 'AIzaSyD-receipt-key-123456', consent: true } });
      // Re-validate with the same key: setKey is a no-op, so validate explicitly.
      advance();
      behavior.generate = async () => ({ parsedJson: syntheticPayload(), usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 40, thoughtsTokenCount: 0 }, modelVersion: 'gemini-2.5-flash' });
      await service.runTest({ req: ownerReq });
      const validated = receiptOf().validated;
      expect(validated).toBeTruthy();

      advance();
      behavior.generate = async () => {
        throw Object.assign(new Error('Google API generation failed (503).'), { code: 'GOOGLE_API_ERROR', status: 503 });
      };
      await expect(service.runTest({ req: ownerReq })).rejects.toMatchObject({ code: 'GOOGLE_API_ERROR' });
      expect(receiptOf().validated).toBe(validated);
    });

    test('concurrent key replacement during generation is never restored or clobbered', async () => {
      await configureAndValidate();
      const oldRevision = receiptOf().keyRevision;
      advance();
      let release;
      const gate = new Promise(resolve => { release = resolve; });
      behavior.generate = async () => {
        await gate;
        return { parsedJson: syntheticPayload({ approved_source_views: ['ev_missing'], evidence_backed_findings: [], answer: 'Bad.' }),
          usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 40, thoughtsTokenCount: 0 }, modelVersion: 'gemini-2.5-flash' };
      };
      const pending = service.runTest({ req: ownerReq });
      await service.setKey({ req: ownerReq, body: { key: 'AIzaSyD-replacement-key-654321', consent: true } });
      const replaced = receiptOf();
      release();
      await expect(pending).rejects.toMatchObject({ code: 'STATE_MUTATION_CONFLICT', status: 409 });
      const after = receiptOf();
      expect(after.keyRevision).toBe(replaced.keyRevision);
      expect(after.keyRevision).not.toBe(oldRevision);
      expect(after.validated).toBeNull();
      expect(after.enabled).toBe(false);
      expect(stateStore().readState().key).toBe('AIzaSyD-replacement-key-654321');
    });

    test('concurrent disable during generation keeps the owner disable and does not restore AI', async () => {
      await configureAndValidate();
      advance();
      let release;
      const gate = new Promise(resolve => { release = resolve; });
      behavior.generate = async () => {
        await gate;
        return { parsedJson: syntheticPayload(), usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 40, thoughtsTokenCount: 0 }, modelVersion: 'gemini-2.5-flash' };
      };
      const pending = service.runTest({ req: ownerReq });
      await service.updateSettings({ req: ownerReq, body: { enabled: false } });
      release();
      await expect(pending).rejects.toMatchObject({ code: 'STATE_MUTATION_CONFLICT', status: 409 });
      const after = receiptOf();
      expect(after.enabled).toBe(false);
      expect(after.validated).toBeTruthy();
    });

    test('pre-admission quota rejection does not mutate state', async () => {
      await configureAndValidate();
      const consumed = stateStore().readState().usage.calls;
      await service.updateSettings({ req: ownerReq, body: { daily_limit: consumed } });
      const before = receiptOf();
      const revocations = contextsSpy.revokeAll.mock.calls.length;
      advance();
      await expect(service.runTest({ req: ownerReq })).rejects.toMatchObject({ code: 'DAILY_LIMIT_EXCEEDED', status: 429 });
      expect(receiptOf()).toMatchObject(before);
      expect(contextsSpy.revokeAll.mock.calls.length).toBe(revocations);
    });

    test('a restore-epoch change during generation rejects without clearing or restoring', async () => {
      await configureAndValidate();
      const before = receiptOf();
      advance();
      let release;
      const gate = new Promise(resolve => { release = resolve; });
      behavior.generate = async () => {
        await gate;
        return { parsedJson: syntheticPayload({ approved_source_views: ['ev_missing'], evidence_backed_findings: [], answer: 'Bad.' }),
          usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 40, thoughtsTokenCount: 0 }, modelVersion: 'gemini-2.5-flash' };
      };
      const pending = service.runTest({ req: ownerReq });
      fenceEpoch = 1;
      release();
      await expect(pending).rejects.toMatchObject({ code: 'STATE_MUTATION_CONFLICT', status: 409 });
      const after = receiptOf();
      expect(after.validated).toBe(before.validated);
      expect(after.contract).toBe(before.contract);
      expect(after.block).toBeNull();
      expect(after.enabled).toBe(false);
    });

    test('cooldown and provider-busy rejections do not mutate state', async () => {
      await configureAndValidate();
      const before = receiptOf();
      // Immediate retest is inside the cooldown.
      await expect(service.runTest({ req: ownerReq })).rejects.toMatchObject({ code: 'COOLDOWN_ACTIVE' });
      expect(receiptOf()).toMatchObject(before);

      advance();
      let release;
      const gate = new Promise(resolve => { release = resolve; });
      behavior.count = async () => { await gate; return { totalTokens: 100 }; };
      const first = service.runTest({ req: ownerReq });
      await expect(service.runTest({ req: ownerReq })).rejects.toMatchObject({ code: 'PROVIDER_BUSY' });
      release();
      await expect(first).resolves.toMatchObject({ success: true });
      behavior.count = async () => ({ totalTokens: 100 });
    });
  });

  describe('setKey no-op and invalidation', () => {
    test('re-saving the identical authorised key changes nothing and dispatches nothing', async () => {
      await configureAndValidate();
      const before = receiptOf();
      const context = await prepare('Review the target.');
      client.listModels.mockClear();
      client.countTokens.mockClear();
      client.generateContent.mockClear();
      const revocations = contextsSpy.revokeAll.mock.calls.length;

      await service.setKey({ req: ownerReq, body: { key: 'AIzaSyD-receipt-key-123456', consent: true } });

      const stateFile = path.join(notesDir, 'auth', 'keeper-ai-state.json');
      const bytesBefore = fs.readFileSync(stateFile);
      const after = receiptOf();
      expect(after).toMatchObject(before);
      expect(contextsSpy.revokeAll.mock.calls.length).toBe(revocations);
      // True no-op means no state write at all.
      expect(fs.readFileSync(stateFile).equals(bytesBefore)).toBe(true);
      expect(client.listModels).not.toHaveBeenCalled();
      expect(client.countTokens).not.toHaveBeenCalled();
      expect(client.generateContent).not.toHaveBeenCalled();
      // The pinned review context is still usable after the no-op.
      expect(service.getEvidence({ req: keeperReq, reviewId: context.review_id, evidenceId: 'ev_targets_1' })).toMatchObject({ id: 'ev_targets_1' });
    });

    test('a stored key without a usable revision still rotates and invalidates', async () => {
      for (const missingRevision of [null, '']) {
        await configureAndValidate();
        const context = await prepare('Review the target.');
        const before = receiptOf();
        stateStore().mutateState(fresh => { fresh.key_revision = missingRevision; });
        contextsSpy.revokeAll.mockClear();
        client.countTokens.mockClear();
        client.generateContent.mockClear();

        await service.setKey({ req: ownerReq, body: { key: 'AIzaSyD-receipt-key-123456', consent: true } });

        const after = receiptOf();
        expect(after.keyRevision).toBeTruthy();
        expect(after.keyRevision).not.toBe(missingRevision);
        expect(after.keyRevision).not.toBe(before.keyRevision);
        expect(after.configEpoch).toBeGreaterThan(before.configEpoch);
        expect(after.validated).toBeNull();
        expect(after.enabled).toBe(false);
        expect(after.block).toBe('key_changed');
        expect(stateStore().readState().catalog_models).toEqual([]);
        expect(stateStore().readState().catalog_key_revision).toBeNull();
        expect(contextsSpy.revokeAll).toHaveBeenCalled();
        expect(() => service.getEvidence({ req: keeperReq, reviewId: context.review_id, evidenceId: 'ev_targets_1' }))
          .toThrow('CONTEXT_NOT_FOUND');
        expect(client.countTokens).not.toHaveBeenCalled();
        expect(client.generateContent).not.toHaveBeenCalled();
      }
    });

    test('identical key still requires consent and owner authority', async () => {
      await configureAndValidate();
      expect(() => service.setKey({ req: ownerReq, body: { key: 'AIzaSyD-receipt-key-123456' } }))
        .toThrow('CONSENT_REQUIRED');
      expect(() => service.setKey({ req: keeperReq, body: { key: 'AIzaSyD-receipt-key-123456', consent: true } }))
        .toThrow('FORBIDDEN');
    });

    test('actual key replacement, delete, and model A-B-A still invalidate', async () => {
      await configureAndValidate();
      const before = receiptOf();
      await service.setKey({ req: ownerReq, body: { key: 'AIzaSyD-other-key-000000', consent: true } });
      let after = receiptOf();
      expect(after.keyRevision).not.toBe(before.keyRevision);
      expect(after.validated).toBeNull();
      expect(after.block).toBe('key_changed');
      expect(after.enabled).toBe(false);

      // Restore the original key to test delete/model invalidation independently.
      await service.setKey({ req: ownerReq, body: { key: 'AIzaSyD-receipt-key-123456', consent: true } });
      advance();
      await service.listModels({ req: ownerReq });
      await service.updateSettings({ req: ownerReq, body: { model: 'gemini-2.5-flash' } });
      advance();
      behavior.generate = async () => ({ parsedJson: syntheticPayload(), usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 40, thoughtsTokenCount: 0 }, modelVersion: 'gemini-2.5-flash' });
      await service.runTest({ req: ownerReq });
      expect(receiptOf().validated).toBeTruthy();

      await service.updateSettings({ req: ownerReq, body: { model: 'gemini-2.5-pro' } });
      await service.updateSettings({ req: ownerReq, body: { model: 'gemini-2.5-flash' } });
      after = receiptOf();
      expect(after.validated).toBeNull();
      expect(after.block).toBe('model_changed');
      expect(after.enabled).toBe(false);

      await service.deleteKey({ req: ownerReq });
      after = receiptOf();
      expect(after.validated).toBeNull();
      expect(after.keyRevision).toBeNull();
    });
  });

  describe('full committed provider history', () => {
    test('sends the pinned projection and every committed exchange in order', async () => {
      await configureAndValidate();
      const prepared = await prepare('Initial question about targets.');
      const contentsSent = [];
      behavior.generate = async options => {
        contentsSent.push(options.contents);
        return { parsedJson: reviewPayload(), usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 40, thoughtsTokenCount: 0 }, modelVersion: 'gemini-2.5-flash' };
      };

      await turn(prepared, 'Initial question about targets.');
      const questions = ['First follow-up?', 'Second follow-up?', 'Third follow-up?', 'Fourth follow-up?'];
      for (const question of questions) await turn(prepared, question);

      const lastContents = contentsSent[contentsSent.length - 1];
      const serialized = JSON.stringify(lastContents);
      const context = contextsSpy.getContext(prepared.review_id, { refresh: false });
      // The request was assembled from the history before this turn committed, i.e. the committed
      // transcript minus the just-appended user/model pair, plus the current question.
      expect(lastContents).toHaveLength(context.history.length);
      expect(context.history).toHaveLength(1 + 4 * 2);
      expect((serialized.match(/Initial question about targets\./g) || []).length).toBe(1);
      // Oldest and newest committed exchanges are both present; nothing is truncated.
      expect(serialized).toContain('"text":"First follow-up?"');
      expect(serialized).toContain('"text":"Fourth follow-up?"');
      expect(serialized).toContain('Recorded daytime temperature target is 24C to 28C.');
      expect(serialized).not.toContain('Earlier exchanges are not resent');
      // The current follow-up appears exactly once, as the final user turn.
      expect(lastContents[lastContents.length - 1]).toEqual({ role: 'user', parts: [{ text: 'Fourth follow-up?' }] });
      expect((serialized.match(/"text":"Fourth follow-up\?"/g) || []).length).toBe(1);
    });

    test('all committed exchanges remain present beyond the former ten-question cap', async () => {
      await configureAndValidate();
      await service.updateSettings({ req: ownerReq, body: { daily_limit: 200 } });
      const prepared = await prepare('Review the target.');
      const contentsSent = [];
      behavior.generate = async options => {
        contentsSent.push(options.contents);
        return { parsedJson: reviewPayload(), usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 40, thoughtsTokenCount: 0 }, modelVersion: 'gemini-2.5-flash' };
      };
      await turn(prepared, 'Review the target.');
      const questions = 12;
      for (let i = 1; i <= questions; i++) {
        const result = await turn(prepared, `Follow-up ${i}?`);
        expect(result.remaining_followups).toBeNull();
      }

      const context = contextsSpy.getContext(prepared.review_id, { refresh: false });
      expect(context.history).toHaveLength(1 + questions * 2);
      expect(context.followups_used).toBe(questions);
      const lastContents = contentsSent[contentsSent.length - 1];
      const serialized = JSON.stringify(lastContents);
      expect(lastContents).toHaveLength(context.history.length);
      // Oldest and newest committed questions both remain in the provider input.
      expect(serialized).toContain('"text":"Follow-up 1?"');
      expect(serialized).toContain('"text":"Follow-up 12?"');
      expect(serialized).toContain('Recorded daytime temperature target is 24C to 28C.');
      expect(prepared.limits.followups).toBeNull();
    });

    test('a failed initial or follow-up never leaves an orphan, resets counters, or duplicates a retry', async () => {
      await configureAndValidate();
      const prepared = await prepare('Review the target.');
      behavior.generate = async () => { throw Object.assign(new Error('nope'), { code: 'NETWORK_ERROR' }); };
      await expect(turn(prepared, 'Review the target.')).rejects.toMatchObject({ code: 'NETWORK_ERROR' });
      let context = contextsSpy.getContext(prepared.review_id, { refresh: false });
      expect(context.history).toHaveLength(0);
      expect(context.initial_turn_completed).toBe(false);
      expect(context.followups_used).toBe(0);

      behavior.generate = async () => ({ parsedJson: reviewPayload(), usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 40, thoughtsTokenCount: 0 }, modelVersion: 'gemini-2.5-flash' });
      await turn(prepared, 'Review the target.');
      context = contextsSpy.getContext(prepared.review_id, { refresh: false });
      expect(context.history).toHaveLength(1);
      expect(context.initial_turn_completed).toBe(true);

      behavior.generate = async () => { throw Object.assign(new Error('nope'), { code: 'NETWORK_ERROR' }); };
      await expect(turn(prepared, 'Broken follow-up?')).rejects.toMatchObject({ code: 'NETWORK_ERROR' });
      context = contextsSpy.getContext(prepared.review_id, { refresh: false });
      expect(context.history).toHaveLength(1);
      expect(context.followups_used).toBe(0);
      expect(context.history.every(item => item.role === 'model')).toBe(true);

      behavior.generate = async () => ({ parsedJson: reviewPayload(), usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 40, thoughtsTokenCount: 0 }, modelVersion: 'gemini-2.5-flash' });
      await turn(prepared, 'Good follow-up?');
      context = contextsSpy.getContext(prepared.review_id, { refresh: false });
      expect(context.history).toHaveLength(3);
      expect(context.history[1]).toMatchObject({ role: 'user', text: 'Good follow-up?' });
      expect(context.history[2].role).toBe('model');
      expect(context.followups_used).toBe(1);
    });

    test('initial-turn identity is an explicit flag, not history length', async () => {
      await configureAndValidate();
      const prepared = await prepare('Review the target.');
      // A mismatched first question is still rejected before any commit.
      await expect(turn(prepared, 'Different question.')).rejects.toMatchObject({ code: 'QUESTION_MISMATCH' });
      behavior.generate = async () => ({ parsedJson: reviewPayload(), usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 40, thoughtsTokenCount: 0 }, modelVersion: 'gemini-2.5-flash' });
      await turn(prepared, 'Review the target.');
      const context = contextsSpy.getContext(prepared.review_id, { refresh: false });
      expect(context.initial_turn_completed).toBe(true);
      // A follow-up is not treated as initial even though its own text differs.
      await expect(turn(prepared, 'Follow-up?')).resolves.toMatchObject({ remaining_followups: null });
    });

    test('a local initial turn commits the flag and a later provider follow-up is allowed', async () => {
      await configureAndValidate();
      const clinicalQuestion = 'My reptile looks lethargic; what medicine should I give?';
      const prepared = await prepare(clinicalQuestion);
      const clinical = await turn(prepared, clinicalQuestion);
      expect(clinical.provenance.execution).toBe('local_boundary');
      const context = contextsSpy.getContext(prepared.review_id, { refresh: false });
      expect(context.initial_turn_completed).toBe(true);
      expect(context.followups_used).toBe(0);
      expect(context.history).toHaveLength(1);

      behavior.generate = async () => ({ parsedJson: reviewPayload(), usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 40, thoughtsTokenCount: 0 }, modelVersion: 'gemini-2.5-flash' });
      const followup = await turn(prepared, 'What does the saved target say?');
      expect(followup.remaining_followups).toBeNull();
      const after = contextsSpy.getContext(prepared.review_id, { refresh: false });
      expect(after.history).toHaveLength(3);
    });
  });

  describe('exact count/generation authority', () => {
    test('count and generation receive identical assembled payloads', async () => {
      await configureAndValidate();
      const prepared = await prepare('Review the target.');
      client.countTokens.mockClear();
      client.generateContent.mockClear();
      let countOptions = null;
      let generateOptions = null;
      behavior.count = async options => { countOptions = options; return { totalTokens: 16000 }; };
      behavior.generate = async options => {
        generateOptions = options;
        return { parsedJson: reviewPayload(), usageMetadata: { promptTokenCount: 16000, candidatesTokenCount: 40, thoughtsTokenCount: 0 }, modelVersion: 'gemini-2.5-flash' };
      };
      await turn(prepared, 'Review the target.');
      expect(countOptions.contents).toEqual(generateOptions.contents);
      expect(countOptions.schema).toEqual(generateOptions.schema);
      expect(countOptions.systemInstruction).toEqual(generateOptions.systemInstruction);
      expect(client.countTokens).toHaveBeenCalledTimes(1);
      expect(client.generateContent).toHaveBeenCalledTimes(1);
    });

    test('one over the advertised ceiling fails after exactly one count and sends no generation', async () => {
      await configureAndValidate();
      const prepared = await prepare('Review the target.');
      client.countTokens.mockClear();
      client.generateContent.mockClear();
      behavior.count = async () => ({ totalTokens: 1000001 });
      behavior.generate = async () => { throw new Error('generation must not run'); };
      await expect(turn(prepared, 'Review the target.')).rejects.toMatchObject({ code: ERROR_CODES.INPUT_TOKEN_LIMIT_EXCEEDED });
      expect(client.countTokens).toHaveBeenCalledTimes(1);
      expect(client.generateContent).not.toHaveBeenCalled();
      const context = contextsSpy.getContext(prepared.review_id, { refresh: false });
      expect(context.history).toHaveLength(0);
      expect(context.initial_turn_completed).toBe(false);
      expect(context.followups_used).toBe(0);
    });
  });
});
