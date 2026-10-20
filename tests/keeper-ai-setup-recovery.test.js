'use strict';

// Backend setup/status recovery contract:
// - GET /api/keeper-ai/models is Owner-only, serves only the current-key-revision cached
//   catalog, performs zero provider dispatch, and never exposes key/revision/epoch material.
// - Status/settings DTOs expose optional closed validation_state plus account-scoped
//   cooldown_remaining_seconds; a saved validation receipt survives restarts, a contract
//   mismatch reports contract_changed without resetting the key/counters or auto-enabling.
// - Cooldown starts only when an outbound request is actually reserved, survives key removal
//   for the same account, is scoped per account, and fails safe under a backward clock.

const fs = require('fs');
const os = require('os');
const path = require('path');
const express = require('express');
const request = require('supertest');

const { createKeeperAiService } = require('../lib/services/keeper-ai');
const { createKeeperAiRouter } = require('../routes/keeper-ai');
const { createStateStore } = require('../lib/keeper-ai/state-store');
const { createProviderOperations } = require('../lib/keeper-ai/provider-operation');
const { ERROR_CODES, LIMITS } = require('../lib/keeper-ai/constants');

const OWNER_A = { id: 'usr_owner_a', role: 'owner', name: 'Owner A' };
const OWNER_B = { id: 'usr_owner_b', role: 'owner', name: 'Owner B' };
const KEEPER = { id: 'usr_keeper_a', role: 'keeper', name: 'Keeper A' };
const EXISTING_KEY = 'AIzaSyD-setup-recovery-existing-key-0001';
const REPLACEMENT_KEY = 'AIzaSyD-setup-recovery-replacement-key-02';

const CATALOG = {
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
};

const SANITIZED_CATALOG = [
  { id: 'gemini-2.5-flash', name: 'Gemini 2.5 Flash', input_token_limit: 1000000, output_token_limit: 8192 },
  { id: 'gemini-2.5-pro', name: 'Gemini 2.5 Pro', input_token_limit: 1000000, output_token_limit: 8192 }
];

function makeMockResponse(data, status = 200) {
  const text = typeof data === 'string' ? data : JSON.stringify(data);
  return new Response(text, {
    status,
    headers: { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(text, 'utf8')) }
  });
}

function validGenerateResponse() {
  return {
    candidates: [{
      finishReason: 'STOP',
      content: {
        parts: [{
          text: JSON.stringify({
            answer: 'Daytime temperature targets are configured between 24C and 28C.',
            evidence_backed_findings: [{
              title: 'Thermal target range',
              detail: 'Targets are configured with min 24C and max 28C.',
              evidence_ids: ['ev_targets_1'],
              review_order: 'Context',
              confidence: 'High'
            }],
            missing_limited_evidence: ['Night humidity unrecorded.'],
            manual_questions_checks: ['Check heat lamp bulb output.'],
            approved_source_views: ['ev_targets_1']
          })
        }]
      },
      modelVersion: 'gemini-2.5-flash-001'
    }],
    usageMetadata: { promptTokenCount: 650, candidatesTokenCount: 180, thoughtsTokenCount: 0, thinkingTokenCount: 0 }
  };
}

describe('Keeper AI setup/status recovery contract', () => {
  let tmpDir;
  let notesDir;
  let app;
  let service;
  let currentUser;
  let currentTPaths;
  let now;
  let mockFetch;
  let localAuthEnabled;

  function buildService(overrides = {}) {
    return createKeeperAiService({
      notesDir,
      reportRestoreFence: { epoch: () => 1, isBlocked: () => false },
      localAuthEnabled: () => localAuthEnabled,
      getLocalAuthService: () => ({
        sessionFromRequest: () => (currentUser
          ? { user: currentUser, session: { id: `ses_${currentUser.id}`, userId: currentUser.id,
            expiresAt: new Date(now + 86400000).toISOString() } }
          : null)
      }),
      fetch: mockFetch,
      fs,
      path,
      clock: () => now,
      ...overrides
    });
  }

  function mount(instance) {
    const instanceApp = express();
    instanceApp.use(express.json());
    instanceApp.use((req, _res, next) => {
      req.auth = { user: currentUser };
      req.tPaths = currentTPaths;
      next();
    });
    instanceApp.use(createKeeperAiRouter({ service: instance }));
    return instanceApp;
  }

  function store() {
    return createStateStore({ notesDir, clock: () => new Date(now) });
  }

  function seedValidated({ contract = null, catalog = true, enabled = true, calls = 2 } = {}) {
    store().mutateState(state => {
      state.key = EXISTING_KEY;
      state.key_revision = 'rev-existing';
      state.model = 'gemini-2.5-flash';
      state.model_name = 'Gemini 2.5 Flash';
      if (catalog) {
        state.catalog_key_revision = 'rev-existing';
        state.catalog_models = [
          { id: 'gemini-2.5-flash', name: 'Gemini 2.5 Flash', input_token_limit: 1000000, output_token_limit: 8192 },
          { id: 'gemini-2.5-pro', name: 'Gemini 2.5 Pro', input_token_limit: 1000000, output_token_limit: 8192 }
        ];
      }
      state.validated_key_revision = 'rev-existing';
      state.validated_model = 'gemini-2.5-flash';
      state.validated_model_version = 'gemini-2.5-flash-001';
      state.validated_contract = contract || store().validationContract;
      state.enabled = enabled;
      state.usage.calls = calls;
      state.usage.prompt_tokens = 11;
      state.usage.output_tokens = 7;
    });
  }

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'keeper-ai-setup-recovery-'));
    notesDir = path.join(tmpDir, 'notes');
    fs.mkdirSync(notesDir, { recursive: true });
    now = 1760529600000; // 2026-10-15T12:00:00.000Z
    currentUser = OWNER_A;
    currentTPaths = { terrariumId: 'primary' };
    localAuthEnabled = true;
    mockFetch = jest.fn();
    service = buildService();
    app = mount(service);
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    jest.restoreAllMocks();
  });

  describe('cached model catalog', () => {
    test('owner GET returns the current-revision catalog with zero provider dispatch and no secret fields', async () => {
      currentUser = OWNER_A;
      let res = await request(app).put('/api/keeper-ai/key').send({ key: EXISTING_KEY, consent: true });
      expect(res.status).toBe(200);

      mockFetch.mockResolvedValueOnce(makeMockResponse(CATALOG));
      res = await request(app).post('/api/keeper-ai/models');
      expect(res.status).toBe(200);
      const dispatched = mockFetch.mock.calls.length;
      expect(dispatched).toBe(1);

      res = await request(app).get('/api/keeper-ai/models');
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ models: SANITIZED_CATALOG, cached: true });
      expect(mockFetch).toHaveBeenCalledTimes(dispatched);

      const serialized = JSON.stringify(res.body);
      expect(serialized).not.toContain(EXISTING_KEY);
      expect(serialized).not.toContain('rev-existing');
      expect(serialized).not.toContain('key_revision');
      expect(serialized).not.toContain('catalog_key_revision');
      expect(serialized).not.toContain('config_epoch');
    });

    test('cached catalog is Owner-only and demo scope cannot read it', async () => {
      seedValidated();

      currentUser = OWNER_A;
      let res = await request(app).get('/api/keeper-ai/models');
      expect(res.status).toBe(200);
      expect(res.body.models).toEqual(SANITIZED_CATALOG);

      currentUser = KEEPER;
      res = await request(app).get('/api/keeper-ai/models');
      expect(res.status).toBe(403);
      expect(res.body.code).toBe(ERROR_CODES.FORBIDDEN);

      currentUser = OWNER_A;
      currentTPaths = { terrariumId: 'primary', demo: true };
      res = await request(app).get('/api/keeper-ai/models');
      expect(res.status).toBe(401);
      expect(res.body.code).toBe(ERROR_CODES.AUTH_REQUIRED);
      expect(mockFetch).not.toHaveBeenCalled();
    });

    test('absent, stale-revision, and removed-key caches return empty without dispatch', async () => {
      currentUser = OWNER_A;
      let res = await request(app).get('/api/keeper-ai/models');
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ models: [], cached: true });

      seedValidated();
      res = await request(app).get('/api/keeper-ai/models');
      expect(res.body.models).toHaveLength(2);

      // Key rotation invalidates the cache revision.
      res = await request(app).put('/api/keeper-ai/key').send({ key: REPLACEMENT_KEY, consent: true });
      expect(res.status).toBe(200);
      res = await request(app).get('/api/keeper-ai/models');
      expect(res.body).toEqual({ models: [], cached: true });

      // A catalog saved under any other key revision is never served.
      store().mutateState(state => {
        state.catalog_key_revision = 'rev-some-other-key';
        state.catalog_models = [{ id: 'gemini-2.5-pro', name: 'Gemini 2.5 Pro',
          input_token_limit: 1000000, output_token_limit: 8192 }];
      });
      res = await request(app).get('/api/keeper-ai/models');
      expect(res.body).toEqual({ models: [], cached: true });

      // Key removal clears the cache outright.
      seedValidated();
      res = await request(app).delete('/api/keeper-ai/key');
      expect(res.status).toBe(200);
      res = await request(app).get('/api/keeper-ai/models');
      expect(res.body).toEqual({ models: [], cached: true });
      expect(mockFetch).not.toHaveBeenCalled();
    });

    test('cached model names are defensively redacted when read back', async () => {
      seedValidated();
      store().mutateState(state => {
        state.catalog_models = [{
          id: 'gemini-2.5-flash',
          name: 'Gemini ops@example.com 192.168.1.10',
          input_token_limit: 1000000,
          output_token_limit: 8192
        }];
      });
      currentUser = OWNER_A;
      const res = await request(app).get('/api/keeper-ai/models');
      expect(res.status).toBe(200);
      expect(res.body.models).toHaveLength(1);
      expect(res.body.models[0].name).toContain('[redacted-email]');
      expect(res.body.models[0].name).not.toContain('ops@example.com');
      expect(res.body.models[0].name).not.toContain('192.168.1.10');
      expect(mockFetch).not.toHaveBeenCalled();
    });

    test('POST /models remains explicit paid discovery, not a cache read', async () => {
      seedValidated();
      currentUser = OWNER_A;

      mockFetch.mockResolvedValueOnce(makeMockResponse(CATALOG));
      const res = await request(app).post('/api/keeper-ai/models');
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ models: SANITIZED_CATALOG });
      expect(mockFetch).toHaveBeenCalledTimes(1);
    });
  });

  describe('validation receipt persistence', () => {
    test('a matching receipt stays validated across a service restart', async () => {
      seedValidated({ calls: 3 });

      service = buildService();
      app = mount(service);
      const res = await request(app).get('/api/keeper-ai/status');
      expect(res.status).toBe(200);
      expect(res.body.validated).toBe(true);
      expect(res.body.enabled).toBe(true);
      expect(res.body.configured).toBe(true);
      expect(res.body.validation_state).toBe('validated');
      expect(res.body.cooldown_remaining_seconds).toBe(0);
      expect(res.body.usage.calls).toBe(3);
      expect(res.body.model).toBe('gemini-2.5-flash');
    });

    test('a contract mismatch reports contract_changed without resetting key, counters, or auto-enabling', async () => {
      seedValidated({ contract: 'keeper-ai-turn-old:keeper-ai-response-old', calls: 4 });
      const before = store().readState();

      service = buildService();
      app = mount(service);
      currentUser = OWNER_A;
      let res = await request(app).get('/api/keeper-ai/status');
      expect(res.status).toBe(200);
      expect(res.body.validation_state).toBe('contract_changed');
      expect(res.body.validated).toBe(false);
      expect(res.body.enabled).toBe(false);
      expect(res.body.configured).toBe(true);
      expect(res.body.model).toBe('gemini-2.5-flash');
      expect(res.body.usage.calls).toBe(4);

      // A read is not a write: the key, counters, and prior receipt remain on disk.
      const after = store().readState();
      expect(after.key).toBe(before.key);
      expect(after.key_revision).toBe(before.key_revision);
      expect(after.usage.calls).toBe(4);
      expect(after.validated_contract).toBe('keeper-ai-turn-old:keeper-ai-response-old');
      expect(after.enabled).toBe(true);

      // The mismatch persists across another restart rather than being silently repaired.
      service = buildService();
      app = mount(service);
      res = await request(app).get('/api/keeper-ai/status');
      expect(res.body.validation_state).toBe('contract_changed');
      expect(res.body.enabled).toBe(false);

      // Enabling requires a fresh successful test; it is never automatic.
      res = await request(app).put('/api/keeper-ai/settings').send({ enabled: true });
      expect(res.status).toBe(400);
      expect(res.body.code).toBe(ERROR_CODES.MODEL_NOT_VALIDATED);
      const final = store().readState();
      expect(final.key).toBe(before.key);
      expect(final.usage.calls).toBe(4);
    });

    test('changed model and changed key are reported without losing the saved key or counters', async () => {
      seedValidated({ calls: 2 });
      currentUser = OWNER_A;

      let res = await request(app).put('/api/keeper-ai/settings').send({ model: 'gemini-2.5-pro' });
      expect(res.status).toBe(200);
      expect(res.body.validation_state).toBe('model_changed');
      expect(res.body.validated).toBe(false);
      expect(res.body.enabled).toBe(false);
      expect(res.body.configured).toBe(true);
      expect(res.body.usage.calls).toBe(2);
      expect(store().readState().key).toBe(EXISTING_KEY);

      seedValidated({ calls: 2 });
      res = await request(app).put('/api/keeper-ai/key').send({ key: REPLACEMENT_KEY, consent: true });
      expect(res.status).toBe(200);
      expect(res.body.validation_state).toBe('key_changed');
      expect(res.body.validated).toBe(false);
      expect(res.body.enabled).toBe(false);
      expect(res.body.configured).toBe(true);
      expect(res.body.usage.calls).toBe(2);
      expect(store().readState().key).toBe(REPLACEMENT_KEY);
      expect(store().readState().key_revision).not.toBe('rev-existing');
    });

    test('a fresh key without a receipt is not_tested and cannot be enabled', async () => {
      currentUser = OWNER_A;
      let res = await request(app).put('/api/keeper-ai/key').send({ key: EXISTING_KEY, consent: true });
      expect(res.status).toBe(200);
      expect(res.body.validation_state).toBe('not_tested');
      expect(res.body.enabled).toBe(false);

      res = await request(app).put('/api/keeper-ai/settings').send({ enabled: true });
      expect(res.status).toBe(400);
      expect(res.body.code).toBe(ERROR_CODES.MODEL_NOT_VALIDATED);
    });

    test('a pre-v4 receipt reports contract_changed and requires the Owner retest', async () => {
      seedValidated({ contract: 'keeper-ai-turn-v3:keeper-ai-response-v2', calls: 2 });
      currentUser = OWNER_A;
      const res = await request(app).get('/api/keeper-ai/status');
      expect(res.status).toBe(200);
      expect(res.body.validation_state).toBe('contract_changed');
      expect(res.body.validated).toBe(false);
      expect(res.body.enabled).toBe(false);
      expect(res.body.usage.calls).toBe(2);
      expect(store().readState().validated_contract).toBe('keeper-ai-turn-v3:keeper-ai-response-v2');
    });

    test('saving the same model preserves a matching receipt', async () => {
      seedValidated({ calls: 2 });
      currentUser = OWNER_A;
      const res = await request(app).put('/api/keeper-ai/settings').send({ model: 'gemini-2.5-flash' });
      expect(res.status).toBe(200);
      expect(res.body.validation_state).toBe('validated');
      expect(res.body.validated).toBe(true);
      expect(res.body.enabled).toBe(true);
      expect(res.body.usage.calls).toBe(2);
      expect(store().readState().validated_model).toBe('gemini-2.5-flash');
    });

    test('switching model away and back still requires a new successful test', async () => {
      seedValidated({ calls: 2 });
      currentUser = OWNER_A;

      let res = await request(app).put('/api/keeper-ai/settings').send({ model: 'gemini-2.5-pro' });
      expect(res.status).toBe(200);
      expect(res.body.validation_state).toBe('model_changed');
      expect(store().readState().validation_block_reason).toBe('model_changed');
      expect(store().readState().validated_model).toBeNull();

      // Returning to the previously tested model must not restore the cleared receipt.
      res = await request(app).put('/api/keeper-ai/settings').send({ model: 'gemini-2.5-flash' });
      expect(res.status).toBe(200);
      expect(res.body.validation_state).toBe('model_changed');
      expect(res.body.validated).toBe(false);
      expect(res.body.enabled).toBe(false);
      expect(store().readState().validated_model).toBeNull();
      expect(store().readState().validation_block_reason).toBe('model_changed');

      res = await request(app).put('/api/keeper-ai/settings').send({ enabled: true });
      expect(res.status).toBe(400);
      expect(res.body.code).toBe(ERROR_CODES.MODEL_NOT_VALIDATED);

      // A successful test is the only way back; enabling stays explicit afterwards.
      mockFetch.mockResolvedValueOnce(makeMockResponse({ totalTokens: 150 }))
        .mockResolvedValueOnce(makeMockResponse(validGenerateResponse()));
      res = await request(app).post('/api/keeper-ai/test');
      expect(res.status).toBe(200);
      expect(store().readState().validation_block_reason).toBeNull();

      res = await request(app).put('/api/keeper-ai/settings').send({ enabled: true });
      expect(res.status).toBe(200);
      expect(res.body.validation_state).toBe('validated');
      expect(res.body.enabled).toBe(true);
    });
  });

  describe('account-scoped cooldown', () => {
    test('cooldown starts only on outbound reservation and preserves the 30s boundary', async () => {
      currentUser = OWNER_A;
      let res = await request(app).get('/api/keeper-ai/settings');
      expect(res.body.cooldown_remaining_seconds).toBe(0);

      res = await request(app).put('/api/keeper-ai/key').send({ key: EXISTING_KEY, consent: true });
      expect(res.body.cooldown_remaining_seconds).toBe(0);

      res = await request(app).put('/api/keeper-ai/settings').send({ daily_limit: 12 });
      expect(res.body.cooldown_remaining_seconds).toBe(0);

      res = await request(app).get('/api/keeper-ai/status');
      expect(res.body.cooldown_remaining_seconds).toBe(0);

      mockFetch.mockResolvedValueOnce(makeMockResponse(CATALOG));
      res = await request(app).post('/api/keeper-ai/models');
      expect(res.status).toBe(200);

      res = await request(app).get('/api/keeper-ai/settings');
      expect(res.body.cooldown_remaining_seconds).toBe(Math.ceil(LIMITS.COOLDOWN_MS / 1000));

      now += 15000;
      res = await request(app).get('/api/keeper-ai/settings');
      expect(res.body.cooldown_remaining_seconds).toBe(15);

      now += 14999;
      res = await request(app).get('/api/keeper-ai/settings');
      expect(res.body.cooldown_remaining_seconds).toBe(1);

      now += 1;
      res = await request(app).get('/api/keeper-ai/settings');
      expect(res.body.cooldown_remaining_seconds).toBe(0);
    });

    test('a synthetic test starts cooldown and blocks immediate dispatch', async () => {
      seedValidated();
      currentUser = OWNER_A;

      mockFetch.mockResolvedValueOnce(makeMockResponse({ totalTokens: 150 }))
        .mockResolvedValueOnce(makeMockResponse(validGenerateResponse()));
      let res = await request(app).post('/api/keeper-ai/test');
      expect(res.status).toBe(200);

      res = await request(app).get('/api/keeper-ai/settings');
      expect(res.body.cooldown_remaining_seconds).toBe(30);
      expect(res.body.validated).toBe(true);
      expect(res.body.validation_state).toBe('validated');

      res = await request(app).post('/api/keeper-ai/models');
      expect(res.status).toBe(429);
      expect(res.body.code).toBe(ERROR_CODES.COOLDOWN_ACTIVE);
      expect(res.body.retry_after).toBeGreaterThan(0);
      expect(mockFetch).toHaveBeenCalledTimes(2);
    });

    test('cooldown survives key removal and stays scoped to the requesting account', async () => {
      seedValidated();
      currentUser = OWNER_A;
      now += 1;
      mockFetch.mockResolvedValueOnce(makeMockResponse(CATALOG));
      let res = await request(app).post('/api/keeper-ai/models');
      expect(res.status).toBe(200);

      res = await request(app).delete('/api/keeper-ai/key');
      expect(res.status).toBe(200);
      expect(res.body.cooldown_remaining_seconds).toBeGreaterThan(0);

      res = await request(app).get('/api/keeper-ai/status');
      expect(res.body.cooldown_remaining_seconds).toBeGreaterThan(0);

      currentUser = OWNER_B;
      res = await request(app).get('/api/keeper-ai/settings');
      expect(res.status).toBe(200);
      expect(res.body.cooldown_remaining_seconds).toBe(0);

      currentUser = KEEPER;
      res = await request(app).get('/api/keeper-ai/status');
      expect(res.status).toBe(200);
      expect(res.body.cooldown_remaining_seconds).toBe(0);

      currentUser = OWNER_A;
      res = await request(app).get('/api/keeper-ai/settings');
      expect(res.body.cooldown_remaining_seconds).toBeGreaterThan(0);
    });

    test('backward clock fails safe, then recovers once real time passes', async () => {
      seedValidated();
      currentUser = OWNER_A;
      mockFetch.mockResolvedValueOnce(makeMockResponse(CATALOG));
      let res = await request(app).post('/api/keeper-ai/models');
      expect(res.status).toBe(200);
      const dispatchedAt = now;

      now = dispatchedAt - 5000;
      res = await request(app).get('/api/keeper-ai/settings');
      expect(res.body.cooldown_remaining_seconds).toBe(30);

      res = await request(app).post('/api/keeper-ai/models');
      expect(res.status).toBe(429);
      expect(res.body.code).toBe(ERROR_CODES.COOLDOWN_ACTIVE);
      expect(res.body.retry_after).toBe(30);

      now = dispatchedAt + LIMITS.COOLDOWN_MS;
      mockFetch.mockResolvedValueOnce(makeMockResponse(CATALOG));
      res = await request(app).post('/api/keeper-ai/models');
      expect(res.status).toBe(200);
      expect(mockFetch).toHaveBeenCalledTimes(2);
    });
  });

  describe('status/settings DTO privacy', () => {
    test('never exposes key, key revision, catalog revision, config epoch, or contract', async () => {
      seedValidated();
      currentUser = OWNER_A;
      for (const [method, url] of [['get', '/api/keeper-ai/status'], ['get', '/api/keeper-ai/settings']]) {
        const res = await request(app)[method](url);
        expect(res.status).toBe(200);
        const serialized = JSON.stringify(res.body);
        expect(serialized).not.toContain(EXISTING_KEY);
        expect(serialized).not.toContain('rev-existing');
        for (const field of ['key_revision', 'catalog_key_revision', 'config_epoch', 'validated_contract',
          'validated_key_revision', 'validated_model_version']) {
          expect(serialized).not.toContain(field);
        }
        expect(res.body.validation_state).toBe('validated');
        expect(Number.isSafeInteger(res.body.cooldown_remaining_seconds)).toBe(true);
        expect(res.body.cooldown_remaining_seconds).toBeGreaterThanOrEqual(0);
      }
    });

    test('demo status stays synthetic with no account cooldown or receipt', async () => {
      seedValidated();
      currentTPaths = { terrariumId: 'primary', demo: true };
      const res = await request(app).get('/api/keeper-ai/status');
      expect(res.status).toBe(200);
      expect(res.body.demo).toBe(true);
      expect(res.body.synthetic).toBe(true);
      expect(res.body.configured).toBe(false);
      expect(res.body.enabled).toBe(false);
      expect(res.body.validated).toBe(false);
      expect(res.body.validation_state).toBe('not_tested');
      expect(res.body.cooldown_remaining_seconds).toBe(0);
      const serialized = JSON.stringify(res.body);
      expect(serialized).not.toContain(EXISTING_KEY);
      expect(serialized).not.toContain('rev-existing');
    });
  });

  describe('public state-store validation state', () => {
    const base = () => ({
      key: 'k', key_revision: 'rev-1', model: 'gemini-2.5-flash',
      validated_key_revision: 'rev-1', validated_model: 'gemini-2.5-flash'
    });

    test('precedence and closed values', () => {
      const factory = createStateStore({ notesDir });
      const contract = factory.validationContract;
      const compute = state => factory.computeValidationState({
        key: 'k', key_revision: 'rev-1', model: 'gemini-2.5-flash',
        validated_key_revision: null, validated_model: null, validated_contract: null,
        ...state
      });

      expect(compute({})).toBe('not_tested');
      expect(compute({ key: null, key_revision: null })).toBe('not_tested');
      expect(compute({ ...base(), validated_contract: contract })).toBe('validated');
      expect(compute({ ...base(), validated_contract: 'old' })).toBe('contract_changed');
      expect(compute({ ...base(), validated_key_revision: 'rev-old', validated_contract: contract })).toBe('key_changed');
      expect(compute({ ...base(), model: 'gemini-2.5-pro', validated_contract: contract })).toBe('model_changed');
      // Key change wins over a simultaneous model change or contract mismatch.
      expect(compute({ ...base(), validated_key_revision: 'rev-old', model: 'gemini-2.5-pro', validated_contract: 'old' }))
        .toBe('key_changed');
      // A closed persisted reason survives after the receipt itself was cleared.
      expect(compute({ validation_block_reason: 'model_changed' })).toBe('model_changed');
      expect(compute({ validation_block_reason: 'key_changed' })).toBe('key_changed');
      // An effective receipt outranks a stale block reason.
      expect(compute({ ...base(), validated_contract: contract, validation_block_reason: 'model_changed' })).toBe('validated');
      // A legacy receipt without a validated model is not reusable but is not a "change".
      expect(compute({ model: null, validated_model: null, validated_contract: contract })).toBe('not_tested');
      expect(factory.computeValidationState(null)).toBe('not_tested');
      expect(factory.computeValidationState('corrupt-state')).toBe('not_tested');
    });

    test('validation state is always derived, never overridable by DTO options', () => {
      const factory = createStateStore({ notesDir });
      const state = { ...factory.readState(), ...base(), enabled: true, validated_contract: 'old' };
      const dto = factory.toSanitizedDTO(state, { cooldown_remaining_seconds: -5 });
      expect(dto.validation_state).toBe('contract_changed');
      expect(dto.cooldown_remaining_seconds).toBe(0);
      expect(dto.enabled).toBe(false);
      const overridden = factory.toSanitizedDTO(state, { validation_state: 'validated', cooldown_remaining_seconds: 4.5 });
      expect(overridden.validation_state).toBe('contract_changed');
      expect(overridden.cooldown_remaining_seconds).toBe(0);
    });

    test('legacy state files without a block reason remain readable and keep their receipt', () => {
      seedValidated({ calls: 2 });
      const file = path.join(notesDir, 'auth', 'keeper-ai-state.json');
      const legacy = JSON.parse(fs.readFileSync(file, 'utf8'));
      delete legacy.validation_block_reason;
      fs.writeFileSync(file, JSON.stringify(legacy));

      const factory = createStateStore({ notesDir });
      expect(factory.readState().validation_block_reason).toBeNull();
      expect(factory.readState().validated_model).toBe('gemini-2.5-flash');
      expect(factory.computeValidationState(factory.readState())).toBe('validated');

      // Unknown persisted reasons are corrupt rather than an open extension point.
      legacy.validation_block_reason = 'PRIVATE_SENTINEL';
      fs.writeFileSync(file, JSON.stringify(legacy));
      expect(() => factory.readState()).toThrow('STATE_CORRUPT');
    });
  });

  describe('provider operation cooldown clock', () => {
    test('reports zero for unknown identities and fails safe on backward time', async () => {
      let current = 100000;
      const operations = createProviderOperations({
        store: { incrementUsageBeforeRequest: () => ({ usage: { day: '2026-10-15' } }),
          readState: () => ({ key: 'k', key_revision: 'rev', config_epoch: 1 }) },
        auth: { assertOwnerAuthority: () => ({ userId: 'usr_clock', role: 'owner' }) },
        contexts: {},
        clock: () => current
      });

      expect(operations.getCooldownRemainingSeconds(undefined)).toBe(0);
      expect(operations.getCooldownRemainingSeconds('usr_unknown')).toBe(0);

      await operations.run({}, {
        owner: true,
        initial: { userId: 'usr_clock', role: 'owner' },
        snapshot: { key_revision: 'rev', config_epoch: 1, restore_epoch: 0 }
      }, async op => {
        op.beforeRequest();
      });
      expect(operations.getCooldownRemainingSeconds('usr_clock')).toBe(30);

      current -= 1000;
      expect(operations.getCooldownRemainingSeconds('usr_clock')).toBe(30);
      await expect(operations.run({}, {
        owner: true,
        initial: { userId: 'usr_clock', role: 'owner' },
        snapshot: { key_revision: 'rev', config_epoch: 1, restore_epoch: 0 }
      }, async () => {})).rejects.toMatchObject({ code: ERROR_CODES.COOLDOWN_ACTIVE, retryAfter: 30 });

      current += LIMITS.COOLDOWN_MS + 1000;
      expect(operations.getCooldownRemainingSeconds('usr_clock')).toBe(0);
    });

    test('accepts Date clocks without changing the 30s boundary', async () => {
      const current = 500000;
      const store = { incrementUsageBeforeRequest: () => ({ usage: { day: '2026-10-15' } }),
        readState: () => ({ key: 'k', key_revision: 'rev', config_epoch: 1 }) };
      const operations = createProviderOperations({
        store,
        auth: { assertOwnerAuthority: () => ({ userId: 'usr_date_clock', role: 'owner' }) },
        contexts: {},
        clock: () => new Date(current)
      });
      await operations.run({}, {
        owner: true,
        initial: { userId: 'usr_date_clock', role: 'owner' },
        snapshot: { key_revision: 'rev', config_epoch: 1, restore_epoch: 0 }
      }, async op => { op.beforeRequest(); });
      expect(operations.getCooldownRemainingSeconds('usr_date_clock')).toBe(30);
    });
  });
});
