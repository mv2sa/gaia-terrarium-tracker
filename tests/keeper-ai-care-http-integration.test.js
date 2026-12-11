'use strict';

jest.setTimeout(15000);

const crypto = require('crypto');

const express = require('express');
const { createStateStore } = require('../lib/keeper-ai/state-store');
const request = require('supertest');
const { createKeeperAiService } = require('../lib/services/keeper-ai');
const { createKeeperAiRouter } = require('../routes/keeper-ai');
const { createGoogleClient } = require('../lib/keeper-ai/google-client');
const { createRuntimeFixture } = require('./helpers/keeper-ai-runtime-fixture');
const { CARE_ERROR_CODES, CARE_CONTRACT_VERSION } = require('../lib/keeper-ai/care/contract');
const sheetFingerprint = text => crypto.createHash('sha256').update(text.trim(), 'utf8').digest('hex');

function makeHttpResponse(data, status = 200) {
  const text = typeof data === 'string' ? data : JSON.stringify(data);
  return new Response(text, {
    status,
    headers: {
      'content-type': 'application/json',
      'content-length': String(Buffer.byteLength(text, 'utf8'))
    }
  });
}

function createCareGenerateResponse({
  text = 'Care sheet for Pogona vitticeps: Basking surface 38-40°C with 12% UVB lighting.',
  renderedContent = '<div class="search-chips"><a href="https://www.google.com/search?q=bearded+dragon+care+guide" target="_blank">bearded dragon care guide</a></div>',
  uri = 'https://veterinarypartner.vin.com/doc/?id=4952878',
  title = 'Veterinary Partner Care Guide'
} = {}) {
  const textBuf = Buffer.from(text, 'utf8');
  return {
    candidates: [
      {
        finishReason: 'STOP',
        content: {
          parts: [{ text }]
        },
        groundingMetadata: {
          searchEntryPoint: { renderedContent },
          groundingChunks: [{ web: { uri, title } }],
          groundingSupports: [
            {
              groundingChunkIndices: [0],
              segment: {
                partIndex: 0,
                // protobuf default 0 for startIndex
                endIndex: textBuf.length,
                text
              }
            }
          ]
        }
      }
    ],
    usageMetadata: {
      promptTokenCount: 150,
      toolUsePromptTokenCount: 60,
      thoughtsTokenCount: 200,
      candidatesTokenCount: 400,
      totalTokenCount: 810
    },
    modelVersion: 'gemini-4-flash'
  };
}

describe('Keeper AI Care - Real Google Client HTTP Integration Suite', () => {
  let fixture;
  let mockFetch;
  let mockBaseline;
  let baselineDeepClone;
  let careContextReader;
  let realGoogleClient;
  let service;
  let app;
  let currentHttpRequest;

  const validContextEpoch = 'e1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d7e8f9a0b1c2d3e4f5a6b7c8d9e0f1a2';
  const dummyKey = 'test-only';

  beforeEach(async () => {
    fixture = createRuntimeFixture({ prefix: 'keeper-care-http-', canonicalProviderState: true });
    mockFetch = jest.fn();

    mockBaseline = {
      context_epoch: validContextEpoch,
      residents: [
        { id: 'res_gecko_1', species: 'Eublepharis macularius', care_profile_id: 'prof_gecko_saved', active: true },
        { id: 'res_pogona_2', species: 'Pogona vitticeps', care_profile_id: 'prof_pogona_blank', active: true },
        { id: 'res_inactive', species: 'Pogona vitticeps', care_profile_id: null, active: false }
      ],
      care_profiles: [
        { id: 'prof_gecko_saved', species: 'Eublepharis macularius', care_sheet: 'Established gecko care sheet.' },
        { id: 'prof_pogona_blank', species: 'Pogona vitticeps', care_sheet: '' }
      ]
    };
    baselineDeepClone = JSON.stringify(mockBaseline);

    careContextReader = jest.fn().mockImplementation(async () => mockBaseline);

    // REAL Google client using mockFetch
    realGoogleClient = createGoogleClient({ fetch: mockFetch });

    service = fixture.createService(createKeeperAiService, {
      googleClient: realGoogleClient,
      careContextReader,
      resolveCurrentScope: fixture.resolveCurrentScope
    });

    const router = createKeeperAiRouter({ service });
    app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      currentHttpRequest = req;
      const query = { ...req.query };
      if (!query.terrarium) query.terrarium = 'primary';
      Object.defineProperty(req, 'query', { value: query, enumerable: true, configurable: true, writable: true });
      req.tPaths = {
        terrarium: { id: 'primary' },
        terrariumId: 'primary',
        workspaceKey: 'primary',
        demo: req.headers['x-demo'] === 'true'
      };
      fixture.registerSession(req, {
        authenticated: true,
        user: {
          id: req.headers['x-user-id'] || 'usr_owner_main',
          role: req.headers['x-user-role'] || 'owner'
        }
      });
      fixture.registerScope(req, {
        canonicalTerrariumId: 'primary',
        workspaceKey: 'primary',
        isDemo: req.headers['x-demo'] === 'true',
        tPaths: req.tPaths
      });
      next();
    });
    app.use(router);

    // 1. Seed valid configured model and report receipt
    const ownerReq = fixture.createMockReq({ role: 'owner', userId: 'usr_owner_main' });
    await service.setKey({ req: ownerReq, body: { key: dummyKey, consent: true } });
    fixture.advanceClock(35000);

    mockFetch.mockResolvedValueOnce(makeHttpResponse(
      fixture.createStandardCatalogResponse(['gemini-4-flash', 'gemini-3-flash'])
    ));
    await service.listModels({ req: ownerReq });
    await service.updateSettings({ req: ownerReq, body: { model: 'gemini-4-flash' } });
    fixture.advanceClock(35000);

    mockFetch.mockResolvedValueOnce(makeHttpResponse({ totalTokens: 80 }));
    mockFetch.mockResolvedValueOnce(makeHttpResponse(fixture.createStandardCandidateResponse()));
    await service.runTest({ req: ownerReq });
    await service.updateSettings({ req: ownerReq, body: { enabled: true } });
    fixture.advanceClock(35000);
    mockFetch.mockClear();
  });

  afterEach(() => {
    fixture.cleanup();
  });

  describe('Owner Care Test via HTTP', () => {
    test.each(['count', 'generation'])('does not qualify a care model after report enablement is revoked during %s', async phase => {
      const store = createStateStore({ notesDir: fixture.notesDir, clock: () => new Date(fixture.getClockTime()) });
      const disableWithoutConfigChange = () => store.mutateState(state => { state.enabled = false; }, { configuration: false });
      mockFetch.mockImplementationOnce(async () => {
        if (phase === 'count') disableWithoutConfigChange();
        return makeHttpResponse({ totalTokens: 110 });
      }).mockImplementationOnce(async () => {
        disableWithoutConfigChange();
        return makeHttpResponse(createCareGenerateResponse());
      });
      const before = store.readState();
      const res = await request(app).post('/api/keeper-ai/care/test').send({});
      expect(res.status).toBe(400);
      expect(res.body.code).toBe('KEEPER_AI_DISABLED');
      expect(mockFetch).toHaveBeenCalledTimes(phase === 'count' ? 1 : 2);
      const after = store.readState();
      expect(after.enabled).toBe(false);
      expect(after.config_epoch).toBe(before.config_epoch);
      expect(after.care_validation).toBeNull();
      expect(after.usage.calls).toBe(before.usage.calls + (phase === 'count' ? 1 : 2));
    });
    test('POST /api/keeper-ai/care/test performs 2 calls with exact HIGH + google_search payload and verifies count/gen parity', async () => {
      let countUrl, countOpts, genUrl, genOpts;

      mockFetch
        .mockImplementationOnce(async (url, opts) => {
          countUrl = url;
          countOpts = opts;
          return makeHttpResponse({ totalTokens: 110 });
        })
        .mockImplementationOnce(async (url, opts) => {
          genUrl = url;
          genOpts = opts;
          return makeHttpResponse(createCareGenerateResponse());
        });

      const res = await request(app)
        .post('/api/keeper-ai/care/test')
        .set('x-user-role', 'owner')
        .set('x-user-id', 'usr_owner_main')
        .send({});

      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
      expect(res.body.capabilities?.care?.ready).toBe(true);
      expect(res.body.capabilities?.care?.validation_state).toBe('validated');
      expect(res.body.capabilities?.care?.thinking_level).toBe('HIGH');
      expect(res.body.capabilities?.care?.contract_version).toBe(CARE_CONTRACT_VERSION);

      // Assert exactly 2 HTTP calls
      expect(mockFetch).toHaveBeenCalledTimes(2);

      // Inspect URL endpoints
      expect(countUrl).toBe('https://generativelanguage.googleapis.com/v1beta/models/gemini-4-flash:countTokens');
      expect(genUrl).toBe('https://generativelanguage.googleapis.com/v1beta/models/gemini-4-flash:generateContent');

      const countBody = JSON.parse(countOpts.body);
      const genBody = JSON.parse(genOpts.body);

      // Count parity: contents, systemInstruction, generationConfig, and tools are identical
      const countReq = countBody.generateContentRequest;
      expect(countReq).toBeDefined();
      expect(countReq.model).toBe('models/gemini-4-flash');
      expect(genBody.model).toBeUndefined();

      expect(countReq.contents).toEqual(genBody.contents);
      expect(countReq.systemInstruction).toEqual(genBody.systemInstruction);
      expect(countReq.generationConfig).toEqual(genBody.generationConfig);
      expect(countReq.tools).toEqual(genBody.tools);

      // Verify generationConfig
      expect(countReq.generationConfig.maxOutputTokens).toBe(8192);
      expect(countReq.generationConfig.thinkingConfig).toEqual({ thinkingLevel: 'HIGH' });
      expect(countReq.generationConfig.responseFormat).toBeUndefined();

      // Verify tools
      expect(countReq.tools).toEqual([{ google_search: {} }]);

      // Verify store: false only in generation
      expect(genBody.store).toBe(false);

      // Assert zero baseline writes
      expect(JSON.stringify(mockBaseline)).toBe(baselineDeepClone);
    });
  });

  describe('Keeper Care Draft and Compare via HTTP', () => {
    beforeEach(async () => {
      // Run owner testCare first to validate care
      mockFetch
        .mockResolvedValueOnce(makeHttpResponse({ totalTokens: 110 }))
        .mockResolvedValueOnce(makeHttpResponse(createCareGenerateResponse()));

      const testRes = await request(app)
        .post('/api/keeper-ai/care/test')
        .set('x-user-role', 'owner')
        .send({});
      expect(testRes.status).toBe(200);

      fixture.advanceClock(35000);
      mockFetch.mockClear();
    });

    test.each(['draft', 'compare'])('requires the current authority epoch for %s before any Google call', async action => {
      const body = action === 'draft'
        ? { resident_id: 'res_pogona_2', species: 'Pogona vitticeps', consent: true }
        : { profile_id: 'prof_gecko_saved', species: 'Eublepharis macularius', expected_content_sha256: sheetFingerprint('Established gecko care sheet.'), consent: true };
      const res = await request(app).post(`/api/keeper-ai/care/${action}`).set('x-user-role', 'keeper').send(body);
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('SNAPSHOT_MISMATCH');
      expect(mockFetch).not.toHaveBeenCalled();
      expect(JSON.stringify(mockBaseline)).toBe(baselineDeepClone);
    });

    test('rejects reordered legacy blank profiles even when the sorted snapshot hash is unchanged', async () => {
      delete mockBaseline.context_epoch;
      mockBaseline.care_profiles = [
        { id: 'blank_a', species: 'Pogona vitticeps', care_sheet: '' },
        { id: 'blank_b', species: 'Pogona vitticeps', care_sheet: '' }
      ];
      mockBaseline.residents = [{ id: 'res_pogona_2', species: 'Pogona vitticeps', active: true, care_profile_id: 'blank_a' }];
      careContextReader.mockImplementation(async () => mockFetch.mock.calls.length
        ? { ...mockBaseline, care_profiles: mockBaseline.care_profiles.filter(profile => profile.id !== 'blank_a') } : mockBaseline);
      mockFetch.mockResolvedValueOnce(makeHttpResponse({ totalTokens: 110 }));
      const res = await request(app).post('/api/keeper-ai/care/draft').set('x-user-role', 'keeper')
        .send({ resident_id: 'res_pogona_2', species: 'Pogona vitticeps', target_profile_id: 'blank_a', consent: true });
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('SNAPSHOT_MISMATCH');
      expect(mockFetch).toHaveBeenCalledTimes(1);
      expect(mockFetch.mock.calls[0][0]).toContain(':countTokens');
      expect(res.body).not.toHaveProperty('content');
      expect(mockBaseline.care_profiles.map(profile => profile.id)).toEqual(['blank_a', 'blank_b']);
    });

    test('rejects a reader that loses its resident list between count and generation', async () => {
      mockFetch.mockResolvedValueOnce(makeHttpResponse({ totalTokens: 110 }));
      careContextReader.mockImplementation(async () => mockFetch.mock.calls.length
        ? { ...mockBaseline, residents: null } : mockBaseline);
      const res = await request(app).post('/api/keeper-ai/care/draft').set('x-user-role', 'keeper')
        .send({ resident_id: 'res_pogona_2', species: 'Pogona vitticeps', context_epoch: validContextEpoch, consent: true });
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('SNAPSHOT_MISMATCH');
      expect(mockFetch).toHaveBeenCalledTimes(1);
      expect(res.body).not.toHaveProperty('content');
      expect(JSON.stringify(mockBaseline)).toBe(baselineDeepClone);
    });

    test.each(['draft', 'compare'])('rejects a same-enclosure workspace change during %s COUNT before generation', async action => {
      const body = action === 'draft'
        ? { resident_id: 'res_pogona_2', species: 'Pogona vitticeps', consent: true }
        : { profile_id: 'prof_gecko_saved', species: 'Eublepharis macularius', expected_content_sha256: sheetFingerprint('Established gecko care sheet.'), consent: true };
      mockFetch.mockImplementationOnce(async () => {
        fixture.registerScope(currentHttpRequest, {
          canonicalTerrariumId: 'primary', workspaceKey: 'replacement-workspace', isDemo: false,
          tPaths: { ...currentHttpRequest.tPaths, workspaceKey: 'replacement-workspace' }
        });
        return makeHttpResponse({ totalTokens: 110 });
      });
      const res = await request(app).post(`/api/keeper-ai/care/${action}`).set('x-user-role', 'keeper')
        .send({ ...body, context_epoch: validContextEpoch });
      expect(res.status).toBe(403);
      expect(res.body.code).toBe('FORBIDDEN');
      expect(mockFetch).toHaveBeenCalledTimes(1);
      expect(mockFetch.mock.calls[0][0]).toContain(':countTokens');
      expect(res.body).not.toHaveProperty('content');
      expect(JSON.stringify(mockBaseline)).toBe(baselineDeepClone);
    });

    test.each(['draft', 'compare'])('withholds %s after a workspace replacement during generation and records dispatched usage', async action => {
      const body = action === 'draft'
        ? { resident_id: 'res_pogona_2', species: 'Pogona vitticeps', consent: true }
        : { profile_id: 'prof_gecko_saved', species: 'Eublepharis macularius', expected_content_sha256: sheetFingerprint('Established gecko care sheet.'), consent: true };
      const before = service.getStatus({ req: fixture.createMockReq() }).usage;
      mockFetch.mockResolvedValueOnce(makeHttpResponse({ totalTokens: 110 }))
        .mockImplementationOnce(async () => {
          fixture.registerScope(currentHttpRequest, {
            canonicalTerrariumId: 'primary', workspaceKey: 'replacement-workspace', isDemo: false,
            tPaths: { ...currentHttpRequest.tPaths, workspaceKey: 'replacement-workspace' }
          });
          return makeHttpResponse(createCareGenerateResponse());
        });
      const res = await request(app).post(`/api/keeper-ai/care/${action}`).set('x-user-role', 'keeper')
        .send({ ...body, context_epoch: validContextEpoch });
      expect(res.status).toBe(403);
      expect(res.body.code).toBe('FORBIDDEN');
      expect(mockFetch).toHaveBeenCalledTimes(2);
      expect(res.body).not.toHaveProperty('content');
      const after = service.getStatus({ req: fixture.createMockReq() }).usage;
      expect(after.calls).toBe(before.calls + 2);
      expect(after.tool_input_tokens).toBe(before.tool_input_tokens + 60);
      expect(JSON.stringify(mockBaseline)).toBe(baselineDeepClone);
    });

    test('POST /api/keeper-ai/care/draft succeeds with real SHA epoch and returns frozen DTO with tool_input_tokens', async () => {
      let countOpts, genOpts;

      mockFetch
        .mockImplementationOnce(async (url, opts) => {
          countOpts = opts;
          return makeHttpResponse({ totalTokens: 120 });
        })
        .mockImplementationOnce(async (url, opts) => {
          genOpts = opts;
          return makeHttpResponse(createCareGenerateResponse({
            text: 'Basking surface 38°C with UVB lighting and daily hydration.',
            renderedContent: '<div><a href="https://www.google.com/search?q=bearded+dragon+care" target="_blank">chips</a></div>'
          }));
        });

      const res = await request(app)
        .post('/api/keeper-ai/care/draft')
        .set('x-user-role', 'keeper')
        .set('x-user-id', 'usr_keeper_actor')
        .send({
          resident_id: 'res_pogona_2',
          species: 'Pogona vitticeps',
          context_epoch: validContextEpoch,
          consent: true
        });

      expect(res.status).toBe(200);
      expect(res.body.action).toBe('draft');
      expect(res.body.species).toBe('Pogona vitticeps');
      expect(res.body.profile_id).toBe('prof_pogona_blank');
      expect(res.body.content).toContain('Basking surface 38°C');
      expect(res.body.sources).toHaveLength(1);
      expect(res.body.sources[0].verified_publisher).toBe(false);
      expect(res.body.supports[0].start_byte).toBe(0); // Protobuf default 0
      expect(res.body.search_suggestions).toContain('chips');
      expect(res.body.provenance.thinking_level).toBe('HIGH');
      expect(res.body.usage.tool_input_tokens).toBe(60);
      expect(res.body.context.fingerprint).toBeDefined();

      // Check request parity
      const countReq = JSON.parse(countOpts.body).generateContentRequest;
      const genBody = JSON.parse(genOpts.body);
      expect(countReq.contents).toEqual(genBody.contents);
      expect(countReq.generationConfig.maxOutputTokens).toBe(8192);
      expect(countReq.tools).toEqual([{ google_search: {} }]);

      // Assert zero baseline writes
      expect(JSON.stringify(mockBaseline)).toBe(baselineDeepClone);
    });

    test('POST /api/keeper-ai/care/compare succeeds with real SHA epoch and returns frozen compare DTO', async () => {
      let countOpts, genOpts;

      mockFetch
        .mockImplementationOnce(async (url, opts) => {
          countOpts = opts;
          return makeHttpResponse({ totalTokens: 150 });
        })
        .mockImplementationOnce(async (url, opts) => {
          genOpts = opts;
          return makeHttpResponse(createCareGenerateResponse({
            text: 'Supported: Thermal ranges match.\nConflicting: None.\nUnresolved: None.'
          }));
        });

      const res = await request(app)
        .post('/api/keeper-ai/care/compare')
        .set('x-user-role', 'keeper')
        .set('x-user-id', 'usr_keeper_actor')
        .send({
          profile_id: 'prof_gecko_saved',
          species: 'Eublepharis macularius',
          expected_content_sha256: sheetFingerprint('Established gecko care sheet.'),
          context_epoch: validContextEpoch,
          consent: true
        });

      expect(res.status).toBe(200);
      expect(res.body.action).toBe('compare');
      expect(res.body.species).toBe('Eublepharis macularius');
      expect(res.body.profile_id).toBe('prof_gecko_saved');
      expect(res.body.content).toContain('Supported: Thermal ranges match.');

      // Check compare instructions in request
      const genBody = JSON.parse(genOpts.body);
      const instructionText = genBody.systemInstruction.parts[0].text;
      expect(instructionText).toContain('Supported, Conflicting, and Unresolved');
      expect(instructionText).toContain('Do not diagnose health, certify welfare, or prescribe medications');

      // Assert zero baseline writes
      expect(JSON.stringify(mockBaseline)).toBe(baselineDeepClone);
    });

    test('reproduces and verifies context_epoch validation: rejects numeric epoch with 400 and stale SHA with 409', async () => {
      // 1. Numeric context_epoch
      const numericRes = await request(app)
        .post('/api/keeper-ai/care/draft')
        .set('x-user-role', 'keeper')
        .send({
          resident_id: 'res_pogona_2',
          species: 'Pogona vitticeps',
          context_epoch: 12345,
          consent: true
        });

      expect(numericRes.status).toBe(400);
      expect(numericRes.body.code).toBe('INVALID_BODY');

      // 2. Stale 64-hex SHA epoch
      const staleRes = await request(app)
        .post('/api/keeper-ai/care/draft')
        .set('x-user-role', 'keeper')
        .send({
          resident_id: 'res_pogona_2',
          species: 'Pogona vitticeps',
          context_epoch: 'f'.repeat(64),
          consent: true
        });

      expect(staleRes.status).toBe(409);
      expect(staleRes.body.code).toBe('SNAPSHOT_MISMATCH');

      expect(mockFetch).not.toHaveBeenCalled();
    });

    test('reproduces and verifies active flag contract: rejects inactive resident (active: false) with 404', async () => {
      const inactiveRes = await request(app)
        .post('/api/keeper-ai/care/draft')
        .set('x-user-role', 'keeper')
        .send({
          resident_id: 'res_inactive',
          species: 'Pogona vitticeps',
          context_epoch: validContextEpoch,
          consent: true
        });

      expect(inactiveRes.status).toBe(404);
      expect(inactiveRes.body.code).toBe('RESIDENT_NOT_FOUND');

      expect(mockFetch).not.toHaveBeenCalled();
    });

    test('reproduces and verifies mid-turn pinning: rejects when resident active becomes false mid-flight', async () => {
      mockFetch.mockResolvedValueOnce(makeHttpResponse({ totalTokens: 110 }));

      careContextReader.mockImplementation(async () => {
        if (mockFetch.mock.calls.length >= 1) {
          // Resident became inactive mid-flight between count and gen
          return {
            ...mockBaseline,
            residents: mockBaseline.residents.map(r => r.id === 'res_pogona_2' ? { ...r, active: false } : r)
          };
        }
        return mockBaseline;
      });

      const res = await request(app)
        .post('/api/keeper-ai/care/draft')
        .set('x-user-role', 'keeper')
        .send({
          resident_id: 'res_pogona_2',
          species: 'Pogona vitticeps',
          context_epoch: validContextEpoch,
          consent: true
        });

      expect(res.status).toBe(409);
      expect(res.body.code).toBe('SNAPSHOT_MISMATCH');
    });
  });
});
