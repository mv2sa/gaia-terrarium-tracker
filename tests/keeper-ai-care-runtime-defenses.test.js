'use strict';

const crypto = require('crypto');
const { createCareRuntime } = require('../lib/keeper-ai/care/runtime');
const { CARE_CONTRACT_VERSION } = require('../lib/keeper-ai/care/contract');
const { createStateStore } = require('../lib/keeper-ai/state-store');
const { createAuthScopeRuntime } = require('../lib/keeper-ai/state-auth-runtime');
const { createReviewContextStore } = require('../lib/keeper-ai/review-context-store');
const { createProviderOperations } = require('../lib/keeper-ai/provider-operation');
const { createRuntimeFixture } = require('./helpers/keeper-ai-runtime-fixture');
const sheetFingerprint = text => crypto.createHash('sha256').update(text.trim(), 'utf8').digest('hex');

describe('Keeper AI Care Runtime Defenses Suite', () => {
  let fixture;
  let store;
  let auth;
  let contexts;
  let operations;
  let mockClient;

  const validEpoch = 'a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2';
  const dummyKey = 'AIzaSyD-dummy-key-for-care-testing-123456';

  function createValidGenerateResult(overrides = {}) {
    return {
      content: 'Care sheet content grounded in veterinary medicine.',
      sources: [{ title: 'VIN Guidelines', uri: 'https://veterinarypartner.vin.com/doc/?id=123' }],
      supports: [{ indices: [0], text: 'Care sheet content' }],
      search_suggestions: 'bearded dragon care',
      modelVersion: 'gemini-4-flash-preview',
      usageMetadata: {
        promptTokenCount: 100,
        toolUsePromptTokenCount: 20,
        candidatesTokenCount: 300,
        thoughtsTokenCount: 50,
        totalTokenCount: 470
      },
      ...overrides
    };
  }

  function setupState(custom = {}) {
    return store.mutateState(s => {
      s.key = dummyKey;
      s.key_revision = 'rev_1';
      s.enabled = true;
      s.model = 'gemini-4-flash-preview';
      s.model_name = 'Gemini 4 Flash Preview';
      s.validated_key_revision = 'rev_1';
      s.validated_model = 'gemini-4-flash-preview';
      s.validated_model_version = 'gemini-4-flash-preview';
      s.validated_contract = store.validationContract;
      s.catalog_key_revision = 'rev_1';
      s.catalog_models = [{
        id: 'gemini-4-flash-preview',
        name: 'Gemini 4 Flash Preview',
        input_token_limit: 1000000,
        output_token_limit: 8192
      }];
      s.usage.calls = 0;
      s.care_validation = {
        key_revision: 'rev_1',
        model: 'gemini-4-flash-preview',
        model_version: 'gemini-4-flash-preview',
        contract_version: CARE_CONTRACT_VERSION,
        thinking_level: 'HIGH',
        native_output_cap: 8192,
        native_input_cap: 1000000,
        source_policy: 'google_search_grounding'
      };
      if (custom.mutate) custom.mutate(s);
    }, { configuration: true });
  }

  beforeEach(() => {
    fixture = createRuntimeFixture({ prefix: 'care-runtime-defenses-' });
    store = createStateStore({ notesDir: fixture.notesDir, clock: fixture.getClockTime });
    auth = createAuthScopeRuntime({
      notesDir: fixture.notesDir,
      resolveCurrentIdentity: fixture.resolveCurrentIdentity,
      resolveCurrentScope: fixture.resolveCurrentScope,
      clock: fixture.getClockTime
    });
    contexts = createReviewContextStore({ clock: fixture.getClockTime });
    operations = createProviderOperations({ store, auth, contexts, clock: fixture.getClockTime });

    mockClient = {
      countCareTokens: jest.fn().mockImplementation(async opts => {
        if (opts.beforeRequest) await opts.beforeRequest();
        return { totalTokens: 100 };
      }),
      generateCareContent: jest.fn().mockImplementation(async opts => {
        if (opts.beforeRequest) await opts.beforeRequest();
        return createValidGenerateResult();
      })
    };

    setupState();
  });

  afterEach(() => {
    fixture.cleanup();
  });

  describe('Factory and Argument Defaults', () => {
    test('instantiates with complete defaults and runs fallback reader', async () => {
      expect.assertions(4);
      const runtimeDefaults = createCareRuntime();
      expect(typeof runtimeDefaults.testCare).toBe('function');
      expect(typeof runtimeDefaults.draftCare).toBe('function');
      expect(typeof runtimeDefaults.compareCare).toBe('function');

      const runtimeNoReader = createCareRuntime({ store, auth, operations, client: mockClient });
      const req = fixture.createMockReq({ role: 'keeper' });
      await expect(runtimeNoReader.draftCare({
        req,
        body: { consent: true, resident_id: 'r1', species: 'pogona' }
      })).rejects.toMatchObject({ code: 'CARE_CONTEXT_UNAVAILABLE', status: 409 });
    });

    test('methods reject with AUTH_REQUIRED when req is absent', async () => {
      expect.assertions(6);
      const runtime = createCareRuntime({ store, auth, operations, client: mockClient });
      await expect(runtime.testCare()).rejects.toMatchObject({ code: 'AUTH_REQUIRED', status: 401 });
      await expect(runtime.testCare({})).rejects.toMatchObject({ code: 'AUTH_REQUIRED', status: 401 });
      await expect(runtime.draftCare()).rejects.toMatchObject({ code: 'AUTH_REQUIRED', status: 401 });
      await expect(runtime.draftCare({})).rejects.toMatchObject({ code: 'AUTH_REQUIRED', status: 401 });
      await expect(runtime.compareCare()).rejects.toMatchObject({ code: 'AUTH_REQUIRED', status: 401 });
      await expect(runtime.compareCare({})).rejects.toMatchObject({ code: 'AUTH_REQUIRED', status: 401 });
    });
  });

  describe('assertBodyAllowedKeys and Body Contract Defenses', () => {
    test('rejects non-object or array body across methods', async () => {
      expect.assertions(6);
      const runtime = createCareRuntime({ store, auth, operations, client: mockClient });
      const req = fixture.createMockReq({ role: 'owner' });

      await expect(runtime.testCare({ req, body: 'str' })).rejects.toMatchObject({ code: 'INVALID_BODY', status: 400 });
      await expect(runtime.testCare({ req, body: [1] })).rejects.toMatchObject({ code: 'INVALID_BODY', status: 400 });
      await expect(runtime.draftCare({ req, body: 'str' })).rejects.toMatchObject({ code: 'INVALID_BODY', status: 400 });
      await expect(runtime.draftCare({ req, body: [] })).rejects.toMatchObject({ code: 'INVALID_BODY', status: 400 });
      await expect(runtime.compareCare({ req, body: 'str' })).rejects.toMatchObject({ code: 'INVALID_BODY', status: 400 });
      await expect(runtime.compareCare({ req, body: [] })).rejects.toMatchObject({ code: 'INVALID_BODY', status: 400 });
    });

    test('rejects disallowed extra keys in request body', async () => {
      expect.assertions(3);
      const runtime = createCareRuntime({ store, auth, operations, client: mockClient });
      const req = fixture.createMockReq({ role: 'owner' });

      await expect(runtime.testCare({ req, body: { extra: 1 } })).rejects.toMatchObject({ code: 'INVALID_BODY', status: 400 });
      await expect(runtime.draftCare({ req, body: { resident_id: 'r', species: 's', consent: true, x: 1 } })).rejects.toMatchObject({ code: 'INVALID_BODY', status: 400 });
      await expect(runtime.compareCare({ req, body: { profile_id: 'p', species: 's', expected_content_sha256: sheetFingerprint(''), consent: true, x: 1 } })).rejects.toMatchObject({ code: 'INVALID_BODY', status: 400 });
    });

    test('falls back to req.body or empty object across methods when params.body is undefined', async () => {
      expect.assertions(5);
      const runtime = createCareRuntime({ store, auth, operations, client: mockClient });

      const reqNoBodyOwner = fixture.createMockReq({ role: 'owner' });
      delete reqNoBodyOwner.body;
      const testRes = await runtime.testCare({ req: reqNoBodyOwner });
      expect(testRes.success).toBe(true);

      const reqWithConsent = fixture.createMockReq({ role: 'keeper', body: { consent: false } });
      await expect(runtime.draftCare({ req: reqWithConsent })).rejects.toMatchObject({ code: 'CONSENT_REQUIRED', status: 400 });

      const reqNoBodyKeeper = fixture.createMockReq({ role: 'keeper' });
      delete reqNoBodyKeeper.body;
      await expect(runtime.draftCare({ req: reqNoBodyKeeper })).rejects.toMatchObject({ code: 'CONSENT_REQUIRED', status: 400 });

      await expect(runtime.compareCare({ req: reqWithConsent })).rejects.toMatchObject({ code: 'CONSENT_REQUIRED', status: 400 });
      await expect(runtime.compareCare({ req: reqNoBodyKeeper })).rejects.toMatchObject({ code: 'CONSENT_REQUIRED', status: 400 });
    });
  });

  describe('Global AI and Care Capability Validation Guards', () => {
    test('rejects when key is missing or AI is disabled', async () => {
      expect.assertions(4);
      store.mutateState(s => { s.key = null; }, { configuration: true });
      const runtime = createCareRuntime({ store, auth, operations, client: mockClient });
      const req = fixture.createMockReq({ role: 'owner' });
      await expect(runtime.testCare({ req })).rejects.toMatchObject({ code: 'KEEPER_AI_UNCONFIGURED', status: 400 });
      await expect(runtime.draftCare({ req, body: { consent: true, resident_id: 'r', species: 's' } })).rejects.toMatchObject({ code: 'KEEPER_AI_UNCONFIGURED', status: 400 });

      setupState({ mutate: s => { s.enabled = false; } });
      await expect(runtime.testCare({ req })).rejects.toMatchObject({ code: 'KEEPER_AI_DISABLED', status: 400 });
      await expect(runtime.draftCare({ req, body: { consent: true, resident_id: 'r', species: 's' } })).rejects.toMatchObject({ code: 'KEEPER_AI_DISABLED', status: 400 });
    });

    test('rejects draft and compare when care validation receipt is missing or not validated', async () => {
      expect.assertions(2);
      store.mutateState(s => { s.care_validation = null; }, { configuration: false });
      const runtime = createCareRuntime({ store, auth, operations, client: mockClient });
      const req = fixture.createMockReq({ role: 'keeper' });

      await expect(runtime.draftCare({ req, body: { consent: true, resident_id: 'r', species: 's' } })).rejects.toMatchObject({ code: 'CARE_NOT_VALIDATED', status: 400 });
      await expect(runtime.compareCare({ req, body: { consent: true, profile_id: 'p', species: 's', expected_content_sha256: sheetFingerprint('') } })).rejects.toMatchObject({ code: 'CARE_NOT_VALIDATED', status: 400 });
    });
  });

  describe('testCare Preflight, Execution, and Recovery Defenses', () => {
    test('rejects unsupported or unknown model families', async () => {
      expect.assertions(4);
      const runtime = createCareRuntime({ store, auth, operations, client: mockClient });
      const req = fixture.createMockReq({ role: 'owner' });

      store.mutateState(s => {
        s.model = 'gemini-custom';
        s.validated_model = 'gemini-custom';
        s.catalog_models = [{ id: 'gemini-custom', name: 'Gemini Custom', input_token_limit: 1000000, output_token_limit: 8192 }];
      }, { configuration: true });
      await expect(runtime.testCare({ req })).rejects.toMatchObject({ code: 'CARE_NATIVE_CAPABILITY_UNKNOWN', status: 400 });

      store.mutateState(s => {
        s.model = 'gemini-2.5-flash';
        s.validated_model = 'gemini-2.5-flash';
        s.catalog_models = [{ id: 'gemini-2.5-flash', name: 'Gemini 2.5 Flash', input_token_limit: 1000000, output_token_limit: 8192 }];
      }, { configuration: true });
      await expect(runtime.testCare({ req })).rejects.toMatchObject({ code: 'CARE_HIGH_UNSUPPORTED', status: 400 });

      store.mutateState(s => {
        s.model = 'gemini-5-flash';
        s.validated_model = 'gemini-5-flash';
        s.catalog_models = [{ id: 'gemini-5-flash', name: 'Gemini 5 Flash', input_token_limit: 1000000, output_token_limit: 8192 }];
      }, { configuration: true });
      await expect(runtime.testCare({ req })).rejects.toMatchObject({ code: 'CARE_NATIVE_CAPABILITY_UNKNOWN', status: 400 });

      const customStore = {
        ...store,
        readState: () => ({ ...store.readState(), model: '' }),
        isEffectivelyValidated: () => true
      };
      const runtimeEmptyModel = createCareRuntime({ store: customStore, auth, operations, client: mockClient });
      await expect(runtimeEmptyModel.testCare({ req })).rejects.toMatchObject({ code: 'CARE_NATIVE_CAPABILITY_UNKNOWN', status: 400 });
    });

    test('rejects testCare on quota exhaustion or missing input token limit', async () => {
      expect.assertions(2);
      store.mutateState(s => { s.usage.calls = s.daily_limit - 1; }, { configuration: false });
      const runtime = createCareRuntime({ store, auth, operations, client: mockClient });
      const req = fixture.createMockReq({ role: 'owner' });
      await expect(runtime.testCare({ req })).rejects.toMatchObject({ code: 'DAILY_LIMIT_EXCEEDED', status: 429 });

      setupState({ mutate: s => { s.catalog_models = []; } });
      await expect(runtime.testCare({ req })).rejects.toMatchObject({ code: 'INVALID_SETTINGS', status: 400 });
    });

    test('rejects testCare when token counts are non-positive or exceed limits', async () => {
      expect.assertions(3);
      const runtime = createCareRuntime({ store, auth, operations, client: mockClient });
      const req = fixture.createMockReq({ role: 'owner' });

      mockClient.countCareTokens.mockResolvedValueOnce({ totalTokens: 0 });
      await expect(runtime.testCare({ req })).rejects.toMatchObject({ code: 'INPUT_TOKEN_LIMIT_EXCEEDED', status: 400 });

      mockClient.countCareTokens.mockResolvedValueOnce({ totalTokens: 2000000 });
      await expect(runtime.testCare({ req })).rejects.toMatchObject({ code: 'INPUT_TOKEN_LIMIT_EXCEEDED', status: 400 });

      mockClient.generateCareContent.mockResolvedValueOnce(createValidGenerateResult({
        usageMetadata: { promptTokenCount: 600000, toolUsePromptTokenCount: 500000, candidatesTokenCount: 100, thoughtsTokenCount: 0, totalTokenCount: 1100100 }
      }));
      await expect(runtime.testCare({ req })).rejects.toMatchObject({ code: 'INPUT_TOKEN_LIMIT_EXCEEDED', status: 400 });
    });

    test('testCare provider 401/403/404 clears receipt while 500 retains receipt', async () => {
      expect.assertions(4);
      const runtime = createCareRuntime({ store, auth, operations, client: mockClient });
      const req = fixture.createMockReq({ role: 'owner' });

      mockClient.countCareTokens.mockRejectedValueOnce(Object.assign(new Error('Auth failed'), { code: 'GOOGLE_API_ERROR', status: 401 }));
      await expect(runtime.testCare({ req })).rejects.toMatchObject({ code: 'GOOGLE_API_ERROR', status: 401 });
      expect(store.readState().care_validation).toBeNull();

      setupState();
      mockClient.countCareTokens.mockRejectedValueOnce(Object.assign(new Error('Network error'), { code: 'GOOGLE_API_ERROR', status: 500 }));
      await expect(runtime.testCare({ req })).rejects.toMatchObject({ code: 'GOOGLE_API_ERROR', status: 500 });
      expect(store.readState().care_validation).not.toBeNull();
    });

    test('absorbs receipt clear mutation conflict on provider failure', async () => {
      expect.assertions(1);
      const runtime = createCareRuntime({ store, auth, operations, client: mockClient });
      const req = fixture.createMockReq({ role: 'owner' });

      mockClient.countCareTokens.mockImplementationOnce(async () => {
        store.mutateState(s => { s.config_epoch += 1; }, { configuration: true });
        const err = new Error('Auth forbidden');
        err.code = 'GOOGLE_API_ERROR';
        err.status = 403;
        throw err;
      });

      await expect(runtime.testCare({ req })).rejects.toMatchObject({ code: 'GOOGLE_API_ERROR', status: 403 });
    });

    test('testCare throws KEEPER_AI_DISABLED when disabled mid-flight in liveEnabled', async () => {
      expect.assertions(1);
      const runtime = createCareRuntime({ store, auth, operations, client: mockClient });
      const req = fixture.createMockReq({ role: 'owner' });

      mockClient.countCareTokens.mockImplementationOnce(async opts => {
        store.mutateState(s => { s.enabled = false; }, { expectedKeyRevision: 'rev_1', expectedConfigEpoch: store.readState().config_epoch, configuration: false });
        if (opts.beforeRequest) await opts.beforeRequest();
        return { totalTokens: 100 };
      });

      await expect(runtime.testCare({ req })).rejects.toMatchObject({ code: 'KEEPER_AI_DISABLED', status: 400 });
    });

    test('testCare clears receipt on definite care output failures after generation sent', async () => {
      expect.assertions(8);
      const runtime = createCareRuntime({ store, auth, operations, client: mockClient });
      const failureCodes = ['CARE_INVALID_RESPONSE', 'CARE_INVALID_GROUNDING', 'CARE_OUTPUT_INCOMPLETE', 'CARE_SAFETY_VIOLATION'];
      for (let i = 0; i < failureCodes.length; i++) {
        setupState();
        fixture.advanceClock(35000);
        const req = fixture.createMockReq({ role: 'owner', userId: `usr_out_fail_${i}` });
        const code = failureCodes[i];
        mockClient.generateCareContent.mockImplementationOnce(async opts => {
          if (opts.beforeRequest) await opts.beforeRequest();
          const err = new Error(code);
          err.code = code;
          throw err;
        });
        await expect(runtime.testCare({ req })).rejects.toMatchObject({ code });
        expect(store.readState().care_validation).toBeNull();
      }
    });

    test('succeeds and saves receipt with fallback modelVersion and inputLimit fallback', async () => {
      expect.assertions(4);
      const customStore = {
        ...store,
        selectedModel: state => ({ id: state.model, output_token_limit: 8192 })
      };
      const runtime = createCareRuntime({ store: customStore, auth, operations, client: mockClient });
      const req = fixture.createMockReq({ role: 'owner' });

      mockClient.generateCareContent.mockResolvedValueOnce(createValidGenerateResult({ modelVersion: undefined }));
      const result = await runtime.testCare({ req });

      expect(result.success).toBe(true);
      const saved = store.readState().care_validation;
      expect(saved.model_version).toBe('unknown');
      expect(saved.thinking_level).toBe('HIGH');
      expect(saved.native_input_cap).toBe(1000000);
    });
  });

  describe('draftCare Request, Scope, Reader, and Matching Defenses', () => {
    const validBaseline = () => ({
      context_epoch: validEpoch,
      residents: [
        { id: 'res_1', species: 'Pogona vitticeps', active: true, care_profile_id: null },
        { id: 'res_other', species: 'Eublepharis macularius', active: true, care_profile_id: 'prof_euble' }
      ],
      care_profiles: [
        { id: 'prof_euble', species: 'Eublepharis macularius', care_sheet: 'Keep humidity at 40%' }
      ]
    });

    test('validates required fields, consent, species redaction, and epoch format', async () => {
      expect.assertions(7);
      const runtime = createCareRuntime({ store, auth, operations, client: mockClient });
      const req = fixture.createMockReq({ role: 'keeper' });

      await expect(runtime.draftCare({ req, body: { consent: false, resident_id: 'r1', species: 's' } })).rejects.toMatchObject({ code: 'CONSENT_REQUIRED', status: 400 });
      await expect(runtime.draftCare({ req, body: { consent: true, resident_id: '', species: 's' } })).rejects.toMatchObject({ code: 'INVALID_BODY', status: 400 });
      await expect(runtime.draftCare({ req, body: { consent: true, resident_id: '   ', species: 's' } })).rejects.toMatchObject({ code: 'INVALID_BODY', status: 400 });
      await expect(runtime.draftCare({ req, body: { consent: true, resident_id: 'r1', species: '' } })).rejects.toMatchObject({ code: 'INVALID_BODY', status: 400 });
      await expect(runtime.draftCare({ req, body: { consent: true, resident_id: 'r1', species: '   ' } })).rejects.toMatchObject({ code: 'INVALID_BODY', status: 400 });
      await expect(runtime.draftCare({ req, body: { consent: true, resident_id: 'r1', species: '[redacted-name]' } })).rejects.toMatchObject({ code: 'INVALID_BODY', status: 400 });
      await expect(runtime.draftCare({ req, body: { consent: true, resident_id: 'r1', species: 's', context_epoch: 'invalid' } })).rejects.toMatchObject({ code: 'INVALID_BODY', status: 400 });
    });

    test('rejects draftCare when quota has less than 2 calls remaining', async () => {
      expect.assertions(1);
      store.mutateState(s => { s.usage.calls = s.daily_limit - 1; }, { configuration: false });
      const runtime = createCareRuntime({ store, auth, operations, client: mockClient });
      const req = fixture.createMockReq({ role: 'keeper' });
      await expect(runtime.draftCare({ req, body: { consent: true, resident_id: 'r1', species: 's' } })).rejects.toMatchObject({ code: 'DAILY_LIMIT_EXCEEDED', status: 429 });
    });

    test('rejects draftCare when reader is invalid, returns null/array, or workspace mutated', async () => {
      expect.assertions(4);
      const runtimeNoReader = createCareRuntime({ store, auth, operations, client: mockClient, careContextReader: null });
      const req = fixture.createMockReq({ role: 'keeper' });
      await expect(runtimeNoReader.draftCare({ req, body: { consent: true, resident_id: 'r1', species: 's' } })).rejects.toMatchObject({ code: 'CARE_CONTEXT_UNAVAILABLE', status: 503 });

      const careContextReader = jest.fn();
      const runtime = createCareRuntime({ store, auth, operations, client: mockClient, careContextReader });
      careContextReader.mockResolvedValueOnce(null);
      await expect(runtime.draftCare({ req, body: { consent: true, resident_id: 'res_1', species: 'Pogona vitticeps' } })).rejects.toMatchObject({ code: 'CARE_CONTEXT_UNAVAILABLE', status: 409 });

      careContextReader.mockResolvedValueOnce([]);
      await expect(runtime.draftCare({ req, body: { consent: true, resident_id: 'res_1', species: 'Pogona vitticeps' } })).rejects.toMatchObject({ code: 'CARE_CONTEXT_UNAVAILABLE', status: 409 });

      careContextReader.mockImplementationOnce(async r => {
        fixture.registerScope(r, { canonicalTerrariumId: 'primary', workspaceKey: 'changed', isDemo: false, tPaths: r.tPaths });
        return validBaseline();
      });
      await expect(runtime.draftCare({ req, body: { consent: true, resident_id: 'res_1', species: 'Pogona vitticeps' } })).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
    });

    test('rejects on context_epoch mismatches between request and baseline', async () => {
      expect.assertions(3);
      const careContextReader = jest.fn();
      const runtime = createCareRuntime({ store, auth, operations, client: mockClient, careContextReader });
      const req = fixture.createMockReq({ role: 'keeper' });

      careContextReader.mockResolvedValueOnce({ ...validBaseline(), context_epoch: validEpoch });
      await expect(runtime.draftCare({ req, body: { consent: true, resident_id: 'res_1', species: 'Pogona vitticeps' } })).rejects.toMatchObject({ code: 'SNAPSHOT_MISMATCH', status: 409 });

      careContextReader.mockResolvedValueOnce({ ...validBaseline(), context_epoch: null });
      await expect(runtime.draftCare({ req, body: { consent: true, resident_id: 'res_1', species: 'Pogona vitticeps', context_epoch: validEpoch } })).rejects.toMatchObject({ code: 'SNAPSHOT_MISMATCH', status: 409 });

      careContextReader.mockResolvedValueOnce({ ...validBaseline(), context_epoch: 'b'.repeat(64) });
      await expect(runtime.draftCare({ req, body: { consent: true, resident_id: 'res_1', species: 'Pogona vitticeps', context_epoch: 'c'.repeat(64) } })).rejects.toMatchObject({ code: 'SNAPSHOT_MISMATCH', status: 409 });
    });

    test('rejects when resident is not found, inactive, or species mismatched', async () => {
      expect.assertions(5);
      const careContextReader = jest.fn();
      const runtime = createCareRuntime({ store, auth, operations, client: mockClient, careContextReader });
      const req = fixture.createMockReq({ role: 'keeper' });

      careContextReader.mockResolvedValueOnce({ context_epoch: null, residents: 'not-array' });
      await expect(runtime.draftCare({ req, body: { consent: true, resident_id: 'res_1', species: 'Pogona vitticeps' } })).rejects.toMatchObject({ code: 'RESIDENT_NOT_FOUND', status: 404 });

      careContextReader.mockResolvedValueOnce({ context_epoch: null, residents: [{ id: 'res_other', species: 'Pogona vitticeps', active: true }] });
      await expect(runtime.draftCare({ req, body: { consent: true, resident_id: 'res_1', species: 'Pogona vitticeps' } })).rejects.toMatchObject({ code: 'RESIDENT_NOT_FOUND', status: 404 });

      careContextReader.mockResolvedValueOnce({ context_epoch: null, residents: [{ id: 'res_1', species: 'Pogona vitticeps', active: false }] });
      await expect(runtime.draftCare({ req, body: { consent: true, resident_id: 'res_1', species: 'Pogona vitticeps' } })).rejects.toMatchObject({ code: 'RESIDENT_NOT_FOUND', status: 404 });

      careContextReader.mockResolvedValueOnce({ context_epoch: null, residents: [{ id: 'res_1', species: 'Other species', active: true }] });
      await expect(runtime.draftCare({ req, body: { consent: true, resident_id: 'res_1', species: 'Pogona vitticeps' } })).rejects.toMatchObject({ code: 'SNAPSHOT_MISMATCH', status: 409 });

      careContextReader.mockResolvedValueOnce({ context_epoch: null, residents: [{ id: 'res_1', species: '', active: true }] });
      await expect(runtime.draftCare({ req, body: { consent: true, resident_id: 'res_1', species: 'Pogona vitticeps' } })).rejects.toMatchObject({ code: 'SNAPSHOT_MISMATCH', status: 409 });
    });

    test('rejects when non-blank care profile already exists for species', async () => {
      expect.assertions(1);
      const careContextReader = jest.fn().mockResolvedValue({
        context_epoch: null,
        residents: [{ id: 'res_1', species: 'Pogona vitticeps', active: true }],
        care_profiles: [{ id: 'prof_1', species: 'Pogona vitticeps', care_sheet: 'Populated care sheet' }]
      });
      const runtime = createCareRuntime({ store, auth, operations, client: mockClient, careContextReader });
      const req = fixture.createMockReq({ role: 'keeper' });

      await expect(runtime.draftCare({ req, body: { consent: true, resident_id: 'res_1', species: 'Pogona vitticeps' } })).rejects.toMatchObject({ code: 'CARE_PROFILE_EXISTS', status: 409 });
    });

    test('succeeds draftCare binding blank profile or null when profile absent', async () => {
      expect.assertions(4);
      const careContextReader = jest.fn().mockResolvedValue({
        context_epoch: validEpoch,
        residents: [
          { id: 'res_1', species: 'Pogona vitticeps', active: true, care_profile_id: 'prof_blank' },
          { id: '', species: '', active: true, care_profile_id: null }
        ],
        care_profiles: [
          { id: 'prof_blank', species: 'Pogona vitticeps', care_sheet: '   ' },
          { id: '', species: '', care_sheet: null }
        ]
      });
      const runtime = createCareRuntime({ store, auth, operations, client: mockClient, careContextReader });
      const req = fixture.createMockReq({ role: 'keeper', userId: 'usr_draft_bind_1' });

      const res = await runtime.draftCare({ req, body: { consent: true, resident_id: 'res_1', species: 'Pogona vitticeps', context_epoch: validEpoch } });
      expect(res.action).toBe('draft');
      expect(res.profile_id).toBe('prof_blank');

      fixture.advanceClock(35000);
      const req2 = fixture.createMockReq({ role: 'keeper', userId: 'usr_draft_bind_2' });
      careContextReader.mockResolvedValue({
        context_epoch: null,
        residents: [{ id: 'res_1', species: 'Pogona vitticeps', active: true }]
      });
      const resNull = await runtime.draftCare({ req: req2, body: { consent: true, resident_id: 'res_1', species: 'Pogona vitticeps' } });
      expect(resNull.action).toBe('draft');
      expect(resNull.profile_id).toBeNull();
    });

    test('detects baseline mutation in-flight across verification points', async () => {
      expect.assertions(4);
      const baseline = {
        context_epoch: null,
        residents: [{ id: 'res_1', species: 'Pogona vitticeps', active: true }],
        care_profiles: []
      };

      let callCount = 0;
      const careContextReader = jest.fn().mockImplementation(async () => {
        callCount++;
        if (callCount === 2) return null;
        return baseline;
      });
      let runtime = createCareRuntime({ store, auth, operations, client: mockClient, careContextReader });
      let req = fixture.createMockReq({ role: 'keeper', userId: 'usr_keeper_m1' });
      await expect(runtime.draftCare({ req, body: { consent: true, resident_id: 'res_1', species: 'Pogona vitticeps' } })).rejects.toMatchObject({ code: 'CARE_CONTEXT_UNAVAILABLE', status: 409 });

      fixture.advanceClock(35000);
      callCount = 0;
      careContextReader.mockImplementation(async () => {
        callCount++;
        if (callCount === 3) return { ...baseline, care_profiles: [{ id: 'prof_race', species: 'Pogona vitticeps', care_sheet: 'Inserted' }] };
        return baseline;
      });
      runtime = createCareRuntime({ store, auth, operations, client: mockClient, careContextReader });
      req = fixture.createMockReq({ role: 'keeper', userId: 'usr_keeper_m2' });
      await expect(runtime.draftCare({ req, body: { consent: true, resident_id: 'res_1', species: 'Pogona vitticeps' } })).rejects.toMatchObject({ code: 'SNAPSHOT_MISMATCH', status: 409 });

      fixture.advanceClock(35000);
      callCount = 0;
      careContextReader.mockImplementation(async () => {
        callCount++;
        if (callCount === 4) return { ...baseline, residents: [{ id: 'res_1', species: 'Changed species', active: true }] };
        return baseline;
      });
      runtime = createCareRuntime({ store, auth, operations, client: mockClient, careContextReader });
      req = fixture.createMockReq({ role: 'keeper', userId: 'usr_keeper_m3' });
      await expect(runtime.draftCare({ req, body: { consent: true, resident_id: 'res_1', species: 'Pogona vitticeps' } })).rejects.toMatchObject({ code: 'SNAPSHOT_MISMATCH', status: 409 });

      const profA = { id: 'prof_a', species: 'Pogona vitticeps', care_sheet: '' };
      const profB = { id: 'prof_b', species: 'Pogona vitticeps', care_sheet: '' };
      fixture.advanceClock(35000);
      let targetCalls = 0;
      careContextReader.mockImplementation(async () => {
        targetCalls++;
        if (targetCalls > 1) {
          return {
            context_epoch: null,
            residents: [{ id: 'res_1', species: 'Pogona vitticeps', active: true }],
            care_profiles: [profB]
          };
        }
        return {
          context_epoch: null,
          residents: [{ id: 'res_1', species: 'Pogona vitticeps', active: true }],
          care_profiles: [profA, profB]
        };
      });
      runtime = createCareRuntime({ store, auth, operations, client: mockClient, careContextReader });
      req = fixture.createMockReq({ role: 'keeper', userId: 'usr_keeper_m4' });
      await expect(runtime.draftCare({ req, body: { consent: true, resident_id: 'res_1', species: 'Pogona vitticeps', target_profile_id: 'prof_a' } })).rejects.toMatchObject({ code: 'SNAPSHOT_MISMATCH', status: 409 });
    });

    test('enforces token limits and missing input limit in draftCare', async () => {
      expect.assertions(3);
      const careContextReader = jest.fn().mockResolvedValue({
        context_epoch: null,
        residents: [{ id: 'res_1', species: 'Pogona vitticeps', active: true }]
      });
      const runtime = createCareRuntime({ store, auth, operations, client: mockClient, careContextReader });
      const body = { consent: true, resident_id: 'res_1', species: 'Pogona vitticeps' };

      const req1 = fixture.createMockReq({ role: 'keeper', userId: 'usr_d_tok_1' });
      mockClient.countCareTokens.mockResolvedValueOnce({ totalTokens: 0 });
      await expect(runtime.draftCare({ req: req1, body })).rejects.toMatchObject({ code: 'INPUT_TOKEN_LIMIT_EXCEEDED', status: 400 });

      fixture.advanceClock(35000);
      const req2 = fixture.createMockReq({ role: 'keeper', userId: 'usr_d_tok_2' });
      mockClient.generateCareContent.mockResolvedValueOnce(createValidGenerateResult({
        usageMetadata: { promptTokenCount: 900000, toolUsePromptTokenCount: 200000, candidatesTokenCount: 100, thoughtsTokenCount: 0, totalTokenCount: 1100100 }
      }));
      await expect(runtime.draftCare({ req: req2, body })).rejects.toMatchObject({ code: 'INPUT_TOKEN_LIMIT_EXCEEDED', status: 400 });

      const customStore = { ...store, selectedInputTokenLimit: () => null };
      const runtimeNoLimit = createCareRuntime({ store: customStore, auth, operations, client: mockClient, careContextReader });
      const req3 = fixture.createMockReq({ role: 'keeper', userId: 'usr_d_tok_3' });
      await expect(runtimeNoLimit.draftCare({ req: req3, body })).rejects.toMatchObject({ code: 'INVALID_SETTINGS', status: 400 });
    });
  });

  describe('compareCare Request, Reader, and Matching Defenses', () => {
    const validCompareBaseline = () => ({
      context_epoch: validEpoch,
      residents: [
        { id: 'res_1', species: 'Pogona vitticeps', care_profile_id: 'prof_1', active: true }
      ],
      care_profiles: [
        { id: 'prof_1', species: 'Pogona vitticeps', care_sheet: 'Saved expected care sheet.' }
      ]
    });

    test('validates compareCare input fields, consent, species redaction, and sheet', async () => {
      expect.assertions(7);
      const runtime = createCareRuntime({ store, auth, operations, client: mockClient });
      const req = fixture.createMockReq({ role: 'keeper' });

      await expect(runtime.compareCare({ req, body: { consent: false, profile_id: 'p', species: 's', expected_content_sha256: sheetFingerprint('') } })).rejects.toMatchObject({ code: 'CONSENT_REQUIRED', status: 400 });
      await expect(runtime.compareCare({ req, body: { consent: true, profile_id: '', species: 's', expected_content_sha256: sheetFingerprint('') } })).rejects.toMatchObject({ code: 'INVALID_BODY', status: 400 });
      await expect(runtime.compareCare({ req, body: { consent: true, profile_id: '   ', species: 's', expected_content_sha256: sheetFingerprint('') } })).rejects.toMatchObject({ code: 'INVALID_BODY', status: 400 });
      await expect(runtime.compareCare({ req, body: { consent: true, profile_id: 'p', species: '', expected_content_sha256: sheetFingerprint('') } })).rejects.toMatchObject({ code: 'INVALID_BODY', status: 400 });
      await expect(runtime.compareCare({ req, body: { consent: true, profile_id: 'p', species: 's', expected_content_sha256: 123 } })).rejects.toMatchObject({ code: 'INVALID_BODY', status: 400 });
      await expect(runtime.compareCare({ req, body: { consent: true, profile_id: 'p', species: '[redacted-name]', expected_content_sha256: sheetFingerprint('') } })).rejects.toMatchObject({ code: 'INVALID_BODY', status: 400 });
      await expect(runtime.compareCare({ req, body: { consent: true, profile_id: 'p', species: 's', expected_content_sha256: sheetFingerprint(''), context_epoch: 'invalid' } })).rejects.toMatchObject({ code: 'INVALID_BODY', status: 400 });
    });

    test('rejects compareCare when quota exhausted, reader invalid, or baseline null/array', async () => {
      expect.assertions(4);
      store.mutateState(s => { s.usage.calls = s.daily_limit - 1; }, { configuration: false });
      const runtime = createCareRuntime({ store, auth, operations, client: mockClient });
      const req = fixture.createMockReq({ role: 'keeper' });
      const body = { consent: true, profile_id: 'p', species: 's', expected_content_sha256: sheetFingerprint('') };

      await expect(runtime.compareCare({ req, body })).rejects.toMatchObject({ code: 'DAILY_LIMIT_EXCEEDED', status: 429 });

      setupState();
      const runtimeNoReader = createCareRuntime({ store, auth, operations, client: mockClient, careContextReader: null });
      await expect(runtimeNoReader.compareCare({ req, body })).rejects.toMatchObject({ code: 'CARE_CONTEXT_UNAVAILABLE', status: 503 });

      const careContextReader = jest.fn();
      const runtimeWithReader = createCareRuntime({ store, auth, operations, client: mockClient, careContextReader });
      careContextReader.mockResolvedValueOnce(null);
      await expect(runtimeWithReader.compareCare({ req, body })).rejects.toMatchObject({ code: 'CARE_CONTEXT_UNAVAILABLE', status: 409 });

      careContextReader.mockResolvedValueOnce([]);
      await expect(runtimeWithReader.compareCare({ req, body })).rejects.toMatchObject({ code: 'CARE_CONTEXT_UNAVAILABLE', status: 409 });
    });

    test('rejects on context_epoch mismatches in compareCare', async () => {
      expect.assertions(3);
      const careContextReader = jest.fn();
      const runtime = createCareRuntime({ store, auth, operations, client: mockClient, careContextReader });
      const req = fixture.createMockReq({ role: 'keeper' });

      careContextReader.mockResolvedValueOnce({ ...validCompareBaseline(), context_epoch: validEpoch });
      await expect(runtime.compareCare({ req, body: { consent: true, profile_id: 'prof_1', species: 'Pogona vitticeps', expected_content_sha256: sheetFingerprint('Saved expected care sheet.') } })).rejects.toMatchObject({ code: 'SNAPSHOT_MISMATCH', status: 409 });

      careContextReader.mockResolvedValueOnce({ ...validCompareBaseline(), context_epoch: null });
      await expect(runtime.compareCare({ req, body: { consent: true, profile_id: 'prof_1', species: 'Pogona vitticeps', expected_content_sha256: sheetFingerprint('Saved expected care sheet.'), context_epoch: validEpoch } })).rejects.toMatchObject({ code: 'SNAPSHOT_MISMATCH', status: 409 });

      careContextReader.mockResolvedValueOnce({ ...validCompareBaseline(), context_epoch: 'd'.repeat(64) });
      await expect(runtime.compareCare({ req, body: { consent: true, profile_id: 'prof_1', species: 'Pogona vitticeps', expected_content_sha256: sheetFingerprint('Saved expected care sheet.'), context_epoch: 'e'.repeat(64) } })).rejects.toMatchObject({ code: 'SNAPSHOT_MISMATCH', status: 409 });
    });

    test('rejects compareCare when profile is missing or species mismatched', async () => {
      expect.assertions(4);
      const careContextReader = jest.fn();
      const runtime = createCareRuntime({ store, auth, operations, client: mockClient, careContextReader });
      const req = fixture.createMockReq({ role: 'keeper' });
      const body = { consent: true, profile_id: 'prof_1', species: 'Pogona vitticeps', expected_content_sha256: sheetFingerprint('Saved') };

      careContextReader.mockResolvedValueOnce({ context_epoch: null, care_profiles: 'not-array' });
      await expect(runtime.compareCare({ req, body })).rejects.toMatchObject({ code: 'CARE_PROFILE_NOT_FOUND', status: 404 });

      careContextReader.mockResolvedValueOnce({ context_epoch: null, care_profiles: [{ id: 'prof_other' }] });
      await expect(runtime.compareCare({ req, body })).rejects.toMatchObject({ code: 'CARE_PROFILE_NOT_FOUND', status: 404 });

      careContextReader.mockResolvedValueOnce({ context_epoch: null, care_profiles: [{ id: 'prof_1', species: 'Different species' }] });
      await expect(runtime.compareCare({ req, body })).rejects.toMatchObject({ code: 'SNAPSHOT_MISMATCH', status: 409 });

      careContextReader.mockResolvedValueOnce({ context_epoch: null, care_profiles: [{ id: 'prof_1', species: '' }] });
      await expect(runtime.compareCare({ req, body })).rejects.toMatchObject({ code: 'SNAPSHOT_MISMATCH', status: 409 });
    });

    test('rejects compareCare when assigned resident is missing, inactive, or sheet differs', async () => {
      expect.assertions(4);
      const careContextReader = jest.fn();
      const runtime = createCareRuntime({ store, auth, operations, client: mockClient, careContextReader });
      const req = fixture.createMockReq({ role: 'keeper' });
      const body = { consent: true, profile_id: 'prof_1', species: 'Pogona vitticeps', expected_content_sha256: sheetFingerprint('Saved') };

      careContextReader.mockResolvedValueOnce({ context_epoch: null, care_profiles: [{ id: 'prof_1', species: 'Pogona vitticeps', care_sheet: 'Saved' }], residents: 'not-array' });
      await expect(runtime.compareCare({ req, body })).rejects.toMatchObject({ code: 'SNAPSHOT_MISMATCH', status: 409 });

      careContextReader.mockResolvedValueOnce({ context_epoch: null, care_profiles: [{ id: 'prof_1', species: 'Pogona vitticeps', care_sheet: 'Saved' }], residents: [{ id: 'r1', care_profile_id: 'prof_1', species: 'Pogona vitticeps', active: false }] });
      await expect(runtime.compareCare({ req, body })).rejects.toMatchObject({ code: 'SNAPSHOT_MISMATCH', status: 409 });

      careContextReader.mockResolvedValueOnce({ context_epoch: null, care_profiles: [{ id: 'prof_1', species: 'Pogona vitticeps', care_sheet: 'Expected A' }], residents: [{ id: 'r1', care_profile_id: 'prof_1', species: 'Pogona vitticeps', active: true }] });
      await expect(runtime.compareCare({ req, body: { consent: true, profile_id: 'prof_1', species: 'Pogona vitticeps', expected_content_sha256: sheetFingerprint('Expected B') } })).rejects.toMatchObject({ code: 'SNAPSHOT_MISMATCH', status: 409 });

      careContextReader.mockResolvedValueOnce({ context_epoch: null, care_profiles: [{ id: 'prof_1', species: 'Pogona vitticeps', care_sheet: undefined }], residents: [{ id: 'r1', care_profile_id: 'prof_1', species: 'Pogona vitticeps', active: true }] });
      await expect(runtime.compareCare({ req, body: { consent: true, profile_id: 'prof_1', species: 'Pogona vitticeps', expected_content_sha256: sheetFingerprint('Non-empty') } })).rejects.toMatchObject({ code: 'SNAPSHOT_MISMATCH', status: 409 });
    });

    test('succeeds compareCare evaluating legacy baseline and resident species null in roster', async () => {
      expect.assertions(3);
      const careContextReader = jest.fn().mockResolvedValue({
        context_epoch: validEpoch,
        care_profiles: [{ id: 'prof_1', species: 'Pogona vitticeps', care_sheet: 'Exact saved sheet.' }],
        residents: [
          { id: 'r_empty_spec', care_profile_id: 'prof_1', species: null, active: true },
          { id: 'res_1', species: 'Pogona vitticeps', care_profile_id: 'prof_1', active: true }
        ]
      });
      const runtime = createCareRuntime({ store, auth, operations, client: mockClient, careContextReader });
      const req = fixture.createMockReq({ role: 'keeper' });

      const res = await runtime.compareCare({
        req,
        body: { consent: true, profile_id: 'prof_1', species: 'Pogona vitticeps', expected_content_sha256: sheetFingerprint('Exact saved sheet.'), context_epoch: validEpoch }
      });
      expect(res.action).toBe('compare');
      expect(res.profile_id).toBe('prof_1');
      expect(res.provenance.provider).toBe('Google');
    });

    test('detects compareCare baseline mutation in-flight across verification points', async () => {
      expect.assertions(2);
      const baseline = {
        context_epoch: null,
        residents: [{ id: 'res_1', species: 'Pogona vitticeps', care_profile_id: 'prof_1', active: true }],
        care_profiles: [{ id: 'prof_1', species: 'Pogona vitticeps', care_sheet: 'Exact sheet' }]
      };

      let count = 0;
      const careContextReader = jest.fn().mockImplementation(async () => {
        count++;
        if (count === 2) return null;
        return baseline;
      });
      let runtime = createCareRuntime({ store, auth, operations, client: mockClient, careContextReader });
      let req = fixture.createMockReq({ role: 'keeper', userId: 'usr_compare_1' });
      await expect(runtime.compareCare({ req, body: { consent: true, profile_id: 'prof_1', species: 'Pogona vitticeps', expected_content_sha256: sheetFingerprint('Exact sheet') } })).rejects.toMatchObject({ code: 'CARE_CONTEXT_UNAVAILABLE', status: 409 });

      fixture.advanceClock(35000);
      count = 0;
      careContextReader.mockImplementation(async () => {
        count++;
        if (count === 3) return { ...baseline, care_profiles: [{ id: 'prof_1', species: 'Pogona vitticeps', care_sheet: 'Mutated in flight' }] };
        return baseline;
      });
      runtime = createCareRuntime({ store, auth, operations, client: mockClient, careContextReader });
      req = fixture.createMockReq({ role: 'keeper', userId: 'usr_compare_2' });
      await expect(runtime.compareCare({ req, body: { consent: true, profile_id: 'prof_1', species: 'Pogona vitticeps', expected_content_sha256: sheetFingerprint('Exact sheet') } })).rejects.toMatchObject({ code: 'SNAPSHOT_MISMATCH', status: 409 });
    });

    test('enforces token limits and missing input limit in compareCare', async () => {
      expect.assertions(3);
      const careContextReader = jest.fn().mockResolvedValue({
        context_epoch: null,
        residents: [{ id: 'res_1', species: 'Pogona vitticeps', care_profile_id: 'prof_1', active: true }],
        care_profiles: [{ id: 'prof_1', species: 'Pogona vitticeps', care_sheet: 'Exact sheet' }]
      });
      const runtime = createCareRuntime({ store, auth, operations, client: mockClient, careContextReader });
      const body = { consent: true, profile_id: 'prof_1', species: 'Pogona vitticeps', expected_content_sha256: sheetFingerprint('Exact sheet') };

      const req1 = fixture.createMockReq({ role: 'keeper', userId: 'usr_c_tok_1' });
      mockClient.countCareTokens.mockResolvedValueOnce({ totalTokens: -5 });
      await expect(runtime.compareCare({ req: req1, body })).rejects.toMatchObject({ code: 'INPUT_TOKEN_LIMIT_EXCEEDED', status: 400 });

      fixture.advanceClock(35000);
      const req2 = fixture.createMockReq({ role: 'keeper', userId: 'usr_c_tok_2' });
      mockClient.generateCareContent.mockResolvedValueOnce(createValidGenerateResult({
        usageMetadata: { promptTokenCount: 800000, toolUsePromptTokenCount: 300000, candidatesTokenCount: 100, thoughtsTokenCount: 0, totalTokenCount: 1100100 }
      }));
      await expect(runtime.compareCare({ req: req2, body })).rejects.toMatchObject({ code: 'INPUT_TOKEN_LIMIT_EXCEEDED', status: 400 });

      const customStore = { ...store, selectedInputTokenLimit: () => null };
      const runtimeNoLimit = createCareRuntime({ store: customStore, auth, operations, client: mockClient, careContextReader });
      const req3 = fixture.createMockReq({ role: 'keeper', userId: 'usr_c_tok_3' });
      await expect(runtimeNoLimit.compareCare({ req: req3, body })).rejects.toMatchObject({ code: 'INVALID_SETTINGS', status: 400 });
    });
  });
});
