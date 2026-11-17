'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { createStateStore, defaultResolveDay } = require('../lib/keeper-ai/state-store');
const { createKeeperAiService } = require('../lib/services/keeper-ai');
const { createCareContextReader } = require('../lib/route-wiring/keeper-ai-care-context');
const { CARE_CONTRACT_VERSION, CARE_LIMITS } = require('../lib/keeper-ai/care/contract');
const { LIMITS, STATE_FILE_NAME, VALIDATION_CONTRACT_VERSION } = require('../lib/keeper-ai/constants');
const { createRuntimeFixture } = require('./helpers/keeper-ai-runtime-fixture');

describe('Keeper AI Care Shared Defenses Suite', () => {
  let tmpDir;
  let notesDir;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'keeper-care-shared-defenses-'));
    notesDir = path.join(tmpDir, 'notes');
    fs.mkdirSync(notesDir, { recursive: true });
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  describe('careCapability model matrix, token limits, and receipt validation', () => {
    function buildBaseState(overrides = {}) {
      const today = '2026-10-15';
      return {
        key: 'AIzaSyFakeKeyForCareCapabilityTesting1234',
        key_revision: 'rev-care-1',
        model: 'gemini-4-flash',
        model_name: 'Gemini 4 Flash',
        validated_key_revision: 'rev-care-1',
        validated_model: 'gemini-4-flash',
        validated_model_version: '1.0',
        validated_contract: VALIDATION_CONTRACT_VERSION,
        validation_block_reason: null,
        care_validation: null,
        enabled: true,
        daily_limit: 20,
        config_epoch: 1,
        catalog_key_revision: 'rev-care-1',
        catalog_models: [
          {
            id: 'gemini-4-flash',
            name: 'Gemini 4 Flash',
            input_token_limit: 1000000,
            output_token_limit: 8192
          },
          {
            id: 'gemini-3-pro',
            name: 'Gemini 3 Pro',
            input_token_limit: 500000,
            output_token_limit: 4096
          }
        ],
        usage: {
          day: today,
          calls: 0,
          prompt_tokens: 0,
          tool_input_tokens: 0,
          output_tokens: 0,
          thinking_tokens: 0,
          unknown_usage_calls: 0
        },
        ...overrides
      };
    }

    test('handles demo mode correctly by returning not_tested and not ready', () => {
      const store = createStateStore({ notesDir });
      const state = buildBaseState();
      const cap = store.computeCareCapability(state, { demo: true });
      expect(cap).toEqual({
        ready: false,
        validation_state: 'not_tested',
        thinking_level: 'HIGH',
        contract_version: CARE_CONTRACT_VERSION
      });
      const dto = store.toSanitizedDTO(state, { demo: true });
      expect(dto.capabilities.care).toEqual(cap);
    });

    test('rejects non-object, missing model, or non-gemini model as unsupported', () => {
      const store = createStateStore({ notesDir });
      expect(store.computeCareCapability(null).validation_state).toBe('unsupported');
      expect(store.computeCareCapability({}).validation_state).toBe('unsupported');
      expect(store.computeCareCapability({ model: 12345 }).validation_state).toBe('unsupported');
      expect(store.computeCareCapability({ model: 'claude-3-5-sonnet' }).validation_state).toBe('unsupported');
      expect(store.computeCareCapability({ model: 'gemini-invalid' }).validation_state).toBe('unsupported');
    });

    test('rejects gemini models with major < 3 or major > 4 as unsupported', () => {
      const store = createStateStore({ notesDir });
      const s1 = buildBaseState({ model: 'gemini-1.5-flash' });
      expect(store.computeCareCapability(s1).validation_state).toBe('unsupported');

      const s2 = buildBaseState({ model: 'gemini-2.5-flash' });
      expect(store.computeCareCapability(s2).validation_state).toBe('unsupported');

      const s5 = buildBaseState({ model: 'gemini-5-preview' });
      expect(store.computeCareCapability(s5).validation_state).toBe('unsupported');
    });

    test('handles model not found in catalog or stale catalog revision as unsupported', () => {
      const store = createStateStore({ notesDir });
      const sNotFound = buildBaseState({ model: 'gemini-4-ultra' });
      expect(store.computeCareCapability(sNotFound).validation_state).toBe('unsupported');

      const sStaleCatalog = buildBaseState({ catalog_key_revision: 'stale-rev' });
      expect(store.computeCareCapability(sStaleCatalog).validation_state).toBe('unsupported');
    });

    test('rejects catalog models with invalid or zero input_token_limit', () => {
      const store = createStateStore({ notesDir });
      const sZeroInput = buildBaseState({
        catalog_models: [{ id: 'gemini-4-flash', name: 'G4', input_token_limit: 0, output_token_limit: 8192 }]
      });
      expect(store.computeCareCapability(sZeroInput).validation_state).toBe('unsupported');

      const sNegInput = buildBaseState({
        catalog_models: [{ id: 'gemini-4-flash', name: 'G4', input_token_limit: -5, output_token_limit: 8192 }]
      });
      expect(store.computeCareCapability(sNegInput).validation_state).toBe('unsupported');
    });

    test('validates major === 3 output_token_limit requirement', () => {
      const store = createStateStore({ notesDir });
      const s3Invalid = buildBaseState({
        model: 'gemini-3-pro',
        catalog_models: [{ id: 'gemini-3-pro', name: 'G3', input_token_limit: 500000, output_token_limit: 0 }]
      });
      expect(store.computeCareCapability(s3Invalid).validation_state).toBe('unsupported');

      const s3Valid = buildBaseState({
        model: 'gemini-3-pro',
        catalog_models: [{ id: 'gemini-3-pro', name: 'G3', input_token_limit: 500000, output_token_limit: 4096 }]
      });
      expect(store.computeCareCapability(s3Valid).validation_state).toBe('not_tested');
    });

    test('cannot establish a supported catalog when key or key_revision is unconfigured', () => {
      const store = createStateStore({ notesDir });
      const sNoKey = buildBaseState({ key: null });
      expect(store.computeCareCapability(sNoKey)).toEqual({
        ready: false,
        validation_state: 'unsupported',
        thinking_level: 'HIGH',
        contract_version: CARE_CONTRACT_VERSION
      });

      const sNoRev = buildBaseState({ key_revision: null });
      expect(store.computeCareCapability(sNoRev).validation_state).toBe('unsupported');
    });

    test('evaluates care_validation receipt with expected caps and mismatches', () => {
      const store = createStateStore({ notesDir });
      const baseState = buildBaseState();

      // Valid receipt for gemini-4-flash
      const validReceipt = {
        key_revision: 'rev-care-1',
        model: 'gemini-4-flash',
        contract_version: CARE_CONTRACT_VERSION,
        thinking_level: 'HIGH',
        source_policy: 'google_search_grounding',
        native_input_cap: 1000000,
        native_output_cap: 8192
      };

      const sValid = buildBaseState({ care_validation: validReceipt });
      const capValid = store.computeCareCapability(sValid);
      expect(capValid.validation_state).toBe('validated');
      expect(capValid.ready).toBe(true);

      // Disabled state -> ready: false even if validated
      const sDisabled = buildBaseState({ care_validation: validReceipt, enabled: false });
      expect(store.computeCareCapability(sDisabled).ready).toBe(false);

      // Report validation mismatch -> ready: false
      const sReportInvalid = buildBaseState({ care_validation: validReceipt, validated_contract: 'old_contract' });
      expect(store.computeCareCapability(sReportInvalid).ready).toBe(false);

      // Contract version mismatch in receipt -> 'contract_changed'
      const sContractMismatch = buildBaseState({
        care_validation: { ...validReceipt, contract_version: 'v0' }
      });
      expect(store.computeCareCapability(sContractMismatch).validation_state).toBe('contract_changed');

      // Key revision mismatch in receipt -> 'not_tested'
      const sKeyMismatch = buildBaseState({
        care_validation: { ...validReceipt, key_revision: 'other-rev' }
      });
      expect(store.computeCareCapability(sKeyMismatch).validation_state).toBe('not_tested');

      // Model mismatch in receipt -> 'not_tested'
      const sModelMismatch = buildBaseState({
        care_validation: { ...validReceipt, model: 'gemini-other' }
      });
      expect(store.computeCareCapability(sModelMismatch).validation_state).toBe('not_tested');

      // Source policy mismatch -> 'not_tested'
      const sPolicyMismatch = buildBaseState({
        care_validation: { ...validReceipt, source_policy: 'unrestricted' }
      });
      expect(store.computeCareCapability(sPolicyMismatch).validation_state).toBe('not_tested');

      // Thinking level mismatch -> 'not_tested'
      const sThinkingMismatch = buildBaseState({
        care_validation: { ...validReceipt, thinking_level: 'LOW' }
      });
      expect(store.computeCareCapability(sThinkingMismatch).validation_state).toBe('not_tested');

      // Native output cap mismatch -> 'not_tested'
      const sOutCapMismatch = buildBaseState({
        care_validation: { ...validReceipt, native_output_cap: 9999 }
      });
      expect(store.computeCareCapability(sOutCapMismatch).validation_state).toBe('not_tested');

      // Native input cap mismatch -> 'not_tested'
      const sInCapMismatch = buildBaseState({
        care_validation: { ...validReceipt, native_input_cap: 9999 }
      });
      expect(store.computeCareCapability(sInCapMismatch).validation_state).toBe('not_tested');
    });

    test('computes expected caps for major 4 when output limit exceeds MODEL_4_NATIVE_OUTPUT_CAP', () => {
      const store = createStateStore({ notesDir });
      const bigCapState = buildBaseState({
        catalog_models: [
          {
            id: 'gemini-4-flash',
            name: 'Gemini 4 Flash',
            input_token_limit: 1000000,
            output_token_limit: CARE_LIMITS.MODEL_4_NATIVE_OUTPUT_CAP + 5000
          }
        ],
        care_validation: {
          key_revision: 'rev-care-1',
          model: 'gemini-4-flash',
          contract_version: CARE_CONTRACT_VERSION,
          thinking_level: 'HIGH',
          source_policy: 'google_search_grounding',
          native_input_cap: 1000000,
          native_output_cap: CARE_LIMITS.MODEL_4_NATIVE_OUTPUT_CAP
        }
      });
      expect(store.computeCareCapability(bigCapState).validation_state).toBe('validated');

      // Also when catModel output_token_limit is missing / 0 on major 4
      const defaultCapState = buildBaseState({
        catalog_models: [
          {
            id: 'gemini-4-flash',
            name: 'Gemini 4 Flash',
            input_token_limit: 1000000,
            output_token_limit: 0
          }
        ],
        care_validation: {
          key_revision: 'rev-care-1',
          model: 'gemini-4-flash',
          contract_version: CARE_CONTRACT_VERSION,
          thinking_level: 'HIGH',
          source_policy: 'google_search_grounding',
          native_input_cap: 1000000,
          native_output_cap: CARE_LIMITS.MODEL_4_NATIVE_OUTPUT_CAP
        }
      });
      expect(store.computeCareCapability(defaultCapState).validation_state).toBe('validated');
    });

    test('computes expected caps for major 3 matching catModel output_token_limit directly', () => {
      const store = createStateStore({ notesDir });
      const s3 = buildBaseState({
        model: 'gemini-3-pro',
        catalog_key_revision: 'rev-care-1',
        care_validation: {
          key_revision: 'rev-care-1',
          model: 'gemini-3-pro',
          contract_version: CARE_CONTRACT_VERSION,
          thinking_level: 'HIGH',
          source_policy: 'google_search_grounding',
          native_input_cap: 500000,
          native_output_cap: 4096
        }
      });
      expect(store.computeCareCapability(s3).validation_state).toBe('validated');
    });
  });

  describe('state-store defenses: normalization, strict validation, and error guards', () => {
    test('normalize rejects null, primitives, and arrays with STATE_CORRUPT', () => {
      const store = createStateStore({ notesDir });
      const authDir = path.join(notesDir, 'auth');
      fs.mkdirSync(authDir, { recursive: true, mode: 0o700 });
      const file = path.join(authDir, STATE_FILE_NAME);

      fs.writeFileSync(file, 'null', { mode: 0o600 });
      expect(() => store.readState()).toThrow('STATE_CORRUPT');

      fs.writeFileSync(file, '42', { mode: 0o600 });
      expect(() => store.readState()).toThrow('STATE_CORRUPT');

      fs.writeFileSync(file, 'true', { mode: 0o600 });
      expect(() => store.readState()).toThrow('STATE_CORRUPT');

      fs.writeFileSync(file, '[]', { mode: 0o600 });
      expect(() => store.readState()).toThrow('STATE_CORRUPT');
    });

    test('writeState rejects null, primitives, arrays, and invalid usage counters', () => {
      const store = createStateStore({ notesDir });
      expect(() => store.writeState(null)).toThrow('STATE_CORRUPT');
      expect(() => store.writeState(12345)).toThrow('STATE_CORRUPT');
      expect(() => store.writeState('string')).toThrow('STATE_CORRUPT');
      expect(() => store.writeState([])).toThrow('STATE_CORRUPT');

      const sBadCounter = store.readState();
      sBadCounter.usage.tool_input_tokens = -1;
      expect(() => store.writeState(sBadCounter)).toThrow('STATE_CORRUPT');

      const sNullCounter = store.readState();
      sNullCounter.usage.tool_input_tokens = null;
      expect(() => store.writeState(sNullCounter)).toThrow('STATE_CORRUPT');

      const sNaNCounter = store.readState();
      sNaNCounter.usage.tool_input_tokens = NaN;
      expect(() => store.writeState(sNaNCounter)).toThrow('STATE_CORRUPT');
    });

    test('validate catches invalid care_validation shapes and missing string fields', () => {
      const store = createStateStore({ notesDir });
      const authDir = path.join(notesDir, 'auth');
      fs.mkdirSync(authDir, { recursive: true, mode: 0o700 });
      const file = path.join(authDir, STATE_FILE_NAME);

      function testInvalidCareVal(careVal) {
        const state = {
          key: null, key_revision: null, model: null, model_name: null,
          validated_key_revision: null, validated_model: null, validated_model_version: null, validated_contract: null,
          validation_block_reason: null, care_validation: careVal,
          catalog_key_revision: null, enabled: false, config_epoch: 1, daily_limit: 20,
          catalog_models: [],
          usage: { day: '2026-10-15', calls: 0, prompt_tokens: 0, tool_input_tokens: 0, output_tokens: 0, thinking_tokens: 0, unknown_usage_calls: 0 }
        };
        fs.writeFileSync(file, JSON.stringify(state), { mode: 0o600 });
        expect(() => store.readState()).toThrow('STATE_CORRUPT');
      }

      testInvalidCareVal('not-an-object');
      testInvalidCareVal(12345);
      testInvalidCareVal([]);
      testInvalidCareVal({ key_revision: 123, model: 'm', contract_version: 'v1', thinking_level: 'HIGH' });
      testInvalidCareVal({ key_revision: 'r', model: '', contract_version: 'v1', thinking_level: 'HIGH' });
      testInvalidCareVal({ key_revision: 'r', model: 'm', contract_version: '', thinking_level: 'HIGH' });
      testInvalidCareVal({ key_revision: 'r', model: 'm', contract_version: 'v1', thinking_level: '' });
    });

    test('validate catches invalid validation_block_reason and missing required string fields', () => {
      const store = createStateStore({ notesDir });
      const authDir = path.join(notesDir, 'auth');
      fs.mkdirSync(authDir, { recursive: true, mode: 0o700 });
      const file = path.join(authDir, STATE_FILE_NAME);

      const stateBadReason = {
        key: null, key_revision: null, model: null, model_name: null,
        validated_key_revision: null, validated_model: null, validated_model_version: null, validated_contract: null,
        validation_block_reason: 'unrecognized_reason', care_validation: null,
        catalog_key_revision: null, enabled: false, config_epoch: 1, daily_limit: 20,
        catalog_models: [],
        usage: { day: '2026-10-15', calls: 0, prompt_tokens: 0, tool_input_tokens: 0, output_tokens: 0, thinking_tokens: 0, unknown_usage_calls: 0 }
      };
      fs.writeFileSync(file, JSON.stringify(stateBadReason), { mode: 0o600 });
      expect(() => store.readState()).toThrow('STATE_CORRUPT');

      const stateMissingProp = { ...stateBadReason, validation_block_reason: null };
      delete stateMissingProp.model;
      fs.writeFileSync(file, JSON.stringify(stateMissingProp), { mode: 0o600 });
      expect(() => store.readState()).toThrow('STATE_CORRUPT');

      const stateNonStringProp = { ...stateBadReason, validation_block_reason: null, model: 12345 };
      fs.writeFileSync(file, JSON.stringify(stateNonStringProp), { mode: 0o600 });
      expect(() => store.readState()).toThrow('STATE_CORRUPT');
    });

    test('covers mutateState conflict on expectedKeyRevision', () => {
      const store = createStateStore({ notesDir });
      const initial = store.readState();
      initial.key = 'initial-key';
      initial.key_revision = 'rev-1';
      store.writeState(initial);

      expect(() => {
        store.mutateState(fresh => { fresh.daily_limit = 30; }, { expectedKeyRevision: 'rev-mismatch' });
      }).toThrow('STATE_MUTATION_CONFLICT');
    });

    test('covers incrementUsageBeforeRequest daily limit exceeded error code and status', () => {
      const store = createStateStore({ notesDir, resolveDay: () => '2026-10-15' });
      const initial = store.readState();
      initial.daily_limit = 1;
      initial.usage.calls = 1;
      store.writeState(initial);

      try {
        store.incrementUsageBeforeRequest();
        throw new Error('Should have thrown');
      } catch (err) {
        expect(err.code).toBe('DAILY_LIMIT_EXCEEDED');
        expect(err.status).toBe(429);
      }
    });

    test('covers computeValidationState branches: null state, block reasons, and contract change', () => {
      const store = createStateStore({ notesDir });
      expect(store.computeValidationState(null)).toBe('not_tested');

      // key_changed block reason
      const sKeyChanged = {
        key: 'k', key_revision: 'r1', model: 'm',
        validation_block_reason: 'key_changed'
      };
      expect(store.computeValidationState(sKeyChanged)).toBe('key_changed');

      // model_changed block reason
      const sModelChanged = {
        key: 'k', key_revision: 'r1', model: 'm',
        validation_block_reason: 'model_changed'
      };
      expect(store.computeValidationState(sModelChanged)).toBe('model_changed');

      // Validated contract mismatch
      const sContractChanged = {
        key: 'k', key_revision: 'r1', model: 'm',
        validated_key_revision: 'r1',
        validated_model: 'm',
        validated_contract: 'contract-old'
      };
      expect(store.computeValidationState(sContractChanged)).toBe('contract_changed');

      // No validated receipts at all
      const sNoReceipts = {
        key: 'k', key_revision: 'r1', model: 'm',
        validated_key_revision: null,
        validated_model: null,
        validated_contract: null
      };
      expect(store.computeValidationState(sNoReceipts)).toBe('not_tested');
    });

    test('selectedModel and selectedInputTokenLimit handle edge cases', () => {
      const store = createStateStore({ notesDir });
      expect(store.selectedModel(null)).toBeNull();
      expect(store.selectedInputTokenLimit(null)).toBeNull();

      // catalog_models not an array
      const sNotArray = {
        key: 'k', key_revision: 'r1', catalog_key_revision: 'r1',
        model: 'gemini-4-flash', catalog_models: null
      };
      expect(store.selectedModel(sNotArray)).toBeNull();

      // Model in catalog has non-safeInteger input_token_limit
      const sBadLimit = {
        key: 'k', key_revision: 'r1', catalog_key_revision: 'r1',
        model: 'gemini-4-flash',
        catalog_models: [{ id: 'gemini-4-flash', input_token_limit: 'invalid' }]
      };
      expect(store.selectedInputTokenLimit(sBadLimit)).toBeNull();
    });

    test('toSanitizedDTO normalizes cooldown_remaining_seconds and hides secrets', () => {
      const store = createStateStore({ notesDir });
      const state = store.readState();
      state.key = 'secret-key-123';
      const dto1 = store.toSanitizedDTO(state, { cooldown_remaining_seconds: -10 });
      expect(dto1.cooldown_remaining_seconds).toBe(0);
      expect(dto1.key).toBeUndefined();

      const dto2 = store.toSanitizedDTO(state, { cooldown_remaining_seconds: 'not-int' });
      expect(dto2.cooldown_remaining_seconds).toBe(0);

      const dto3 = store.toSanitizedDTO(state, { cooldown_remaining_seconds: 45 });
      expect(dto3.cooldown_remaining_seconds).toBe(45);
    });
  });

  describe('createKeeperAiService with default careContextReader and negative care validation', () => {
    test('default careContextReader fails closed without revoking healthy report context or bumping epoch', async () => {
      const fixture = createRuntimeFixture({ prefix: 'keeper-care-defenses-', canonicalProviderState: true });
      const store = createStateStore({ notesDir: fixture.notesDir });

      // Establish a validated report context
      const initial = store.readState();
      initial.key = 'AIzaSyFakeKeyForServiceDefensesTesting12';
      initial.key_revision = 'rev-service-1';
      initial.model = 'gemini-4-flash';
      initial.model_name = 'Gemini 4 Flash';
      initial.validated_key_revision = 'rev-service-1';
      initial.validated_model = 'gemini-4-flash';
      initial.validated_model_version = '1.0';
      initial.validated_contract = store.validationContract;
      initial.enabled = true;
      initial.care_validation = {
        key_revision: initial.key_revision, model: initial.model,
        contract_version: CARE_CONTRACT_VERSION, thinking_level: 'HIGH',
        source_policy: 'google_search_grounding', native_input_cap: 1000000, native_output_cap: 8192
      };
      initial.config_epoch = 1;
      initial.catalog_key_revision = 'rev-service-1';
      initial.catalog_models = [
        { id: 'gemini-4-flash', name: 'Gemini 4 Flash', input_token_limit: 1000000, output_token_limit: 8192 }
      ];
      store.writeState(initial);

      // Create service without passing careContextReader (exercises default async () => null)
      const fetch = jest.fn();
      const service = createKeeperAiService({
        notesDir: fixture.notesDir,
        resolveCurrentIdentity: fixture.resolveCurrentIdentity,
        fetch,
        clock: fixture.getClockTime
      });

      const ownerReq = fixture.createMockReq({ role: 'owner', userId: 'usr_owner' });
      fixture.registerSession(ownerReq, { authenticated: true, user: { id: 'usr_owner', role: 'owner' } });
      fixture.registerScope(ownerReq, {
        canonicalTerrariumId: 'primary',
        workspaceKey: 'primary',
        isDemo: false,
        tPaths: { terrariumId: 'primary', baselineJsonFile: '/fake/baseline.json' }
      });

      // Verify initial report context is validated
      const statusBefore = await service.getStatus({ req: ownerReq });
      expect(statusBefore.validated).toBe(true);
      expect(statusBefore.enabled).toBe(true);

      // The real draft entrypoint invokes the default null reader and never dispatches Google.
      await expect(service.draftCare({
        req: ownerReq,
        body: { resident_id: 'res_fixture', species: 'Pogona vitticeps', consent: true }
      })).rejects.toMatchObject({ code: 'CARE_CONTEXT_UNAVAILABLE', status: 409 });
      expect(fetch).not.toHaveBeenCalled();

      // Negative care validation MUST NEVER revoke healthy report contexts or bump config_epoch
      const stateAfter = store.readState();
      expect(stateAfter.config_epoch).toBe(1);
      expect(stateAfter.key).toBe('AIzaSyFakeKeyForServiceDefensesTesting12');
      expect(stateAfter.model).toBe('gemini-4-flash');
      expect(store.isEffectivelyValidated(stateAfter)).toBe(true);
      expect(stateAfter.validation_block_reason).toBeNull();

      const statusAfter = await service.getStatus({ req: ownerReq });
      expect(statusAfter.validated).toBe(true);
      expect(statusAfter.enabled).toBe(true);

      fs.rmSync(fixture.tmpDir, { recursive: true, force: true });
    });
  });

  describe('createCareContextReader factory closed behavior and synthetic fixture invocation', () => {
    test('enforces closed validation on missing or mismatched query and scope params', async () => {
      const fakeBaseline = {
        context_epoch: 'e1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d7e8f9a0b1c2d3e4f5a6b7c8d9e0f1a2',
        residents: [{ id: 'res_1', species: 'Pogona vitticeps', active: true }],
        care_profiles: []
      };

      const mockBaselineService = {
        authorityRead: jest.fn().mockReturnValue({ data: fakeBaseline })
      };

      const reader = createCareContextReader({
        baselineService: mockBaselineService,
        capabilities: { nullable_wire_contract: true },
        fs
      });

      // Missing req.query.terrarium
      await expect(reader({}, { canonicalTerrariumId: 'primary' }))
        .rejects.toMatchObject({ code: 'CARE_CONTEXT_UNAVAILABLE', status: 409 });

      // Demo scope rejected
      const demoScope = {
        isDemo: true,
        canonicalTerrariumId: 'primary',
        workspaceKey: 'primary',
        tPaths: { baselineJsonFile: '/fake/baseline.json' }
      };
      await expect(reader({ query: { terrarium: 'primary' } }, demoScope))
        .rejects.toMatchObject({ code: 'CARE_CONTEXT_UNAVAILABLE', status: 409 });

      // Scope terrarium mismatch
      const mismatchScope = {
        isDemo: false,
        canonicalTerrariumId: 'secondary',
        workspaceKey: 'primary',
        tPaths: { baselineJsonFile: '/fake/baseline.json' }
      };
      await expect(reader({ query: { terrarium: 'primary' } }, mismatchScope))
        .rejects.toMatchObject({ code: 'CARE_CONTEXT_UNAVAILABLE', status: 409 });

      // Missing tPaths.baselineJsonFile
      const noFileScope = {
        isDemo: false,
        canonicalTerrariumId: 'primary',
        workspaceKey: 'primary',
        tPaths: {}
      };
      await expect(reader({ query: { terrarium: 'primary' } }, noFileScope))
        .rejects.toMatchObject({ code: 'CARE_CONTEXT_UNAVAILABLE', status: 409 });

      // Valid scope returns synthetic baseline
      const validScope = {
        isDemo: false,
        canonicalTerrariumId: 'primary',
        workspaceKey: 'primary',
        tPaths: { baselineJsonFile: '/fake/baseline.json' }
      };
      const result = await reader({ query: { terrarium: 'primary' } }, validScope);
      expect(result).toBe(fakeBaseline);
      expect(mockBaselineService.authorityRead).toHaveBeenCalledTimes(1);
    });
  });
});
