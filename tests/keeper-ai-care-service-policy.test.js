'use strict';

const express = require('express');
const request = require('supertest');
const { createKeeperAiService } = require('../lib/services/keeper-ai');
const { createKeeperAiRouter } = require('../routes/keeper-ai');
const { CARE_ERROR_CODES } = require('../lib/keeper-ai/care/contract');
const { createRuntimeFixture } = require('./helpers/keeper-ai-runtime-fixture');
const { makeMockResponse, createCareGenerateResponse } = require('./helpers/keeper-ai-care-service-fixture');

describe('Keeper AI Care Policy, Safety & Route Integration', () => {
  let fixture;
  let mockFetch;
  let mockBaseline;
  let careContextReader;
  let service;
  let app;

  const validContextEpoch = 'e1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d7e8f9a0b1c2d3e4f5a6b7c8d9e0f1a2';
  const dummyKey = 'AIzaSyD-dummy-key-for-care-testing-123456';
  const ownerReq = () => fixture.createMockReq({ role: 'owner', userId: 'usr_owner' });
  const keeperReq = () => fixture.createMockReq({ role: 'keeper', userId: 'usr_keeper' });

  beforeEach(() => {
    fixture = createRuntimeFixture({ prefix: 'keeper-care-policy-test-', canonicalProviderState: true });
    mockFetch = jest.fn();

    mockBaseline = {
      context_epoch: validContextEpoch,
      residents: [
        { id: 'res_pogona_1', species: 'Pogona vitticeps', care_profile_id: 'prof_pogona', active: true }
      ],
      care_profiles: [
        { id: 'prof_pogona', species: 'Pogona vitticeps', care_sheet: 'Existing saved care sheet context.' }
      ]
    };

    careContextReader = jest.fn().mockImplementation(async () => mockBaseline);

    service = fixture.createService(createKeeperAiService, {
      fetch: mockFetch,
      careContextReader
    });

    const router = createKeeperAiRouter({ service });
    app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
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
        user: { id: req.headers['x-user-id'] || 'usr_owner', role: req.headers['x-user-role'] || 'owner' }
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
  });

  afterEach(() => {
    fixture.cleanup();
  });

  async function activateFullCare(modelId = 'gemini-4-flash') {
    const req = ownerReq();
    await service.setKey({ req, body: { key: dummyKey, consent: true } });
    fixture.advanceClock(35000);

    mockFetch.mockResolvedValueOnce(makeMockResponse(
      fixture.createStandardCatalogResponse([modelId, 'gemini-3-flash', 'gemini-2.5-flash'])
    ));
    await service.listModels({ req });
    await service.updateSettings({ req, body: { model: modelId } });
    fixture.advanceClock(35000);

    mockFetch.mockResolvedValueOnce(makeMockResponse({ totalTokens: 80 }));
    mockFetch.mockResolvedValueOnce(makeMockResponse(fixture.createStandardCandidateResponse()));
    await service.runTest({ req: ownerReq() });
    await service.updateSettings({ req: ownerReq(), body: { enabled: true } });
    fixture.advanceClock(35000);

    mockFetch.mockResolvedValueOnce(makeMockResponse({ totalTokens: 120 }));
    mockFetch.mockResolvedValueOnce(makeMockResponse(createCareGenerateResponse()));
    await service.testCare({ req: ownerReq() });
  }

  describe('1. Safety and policy enforcement', () => {
    beforeEach(async () => {
      await activateFullCare('gemini-4-flash');
      mockFetch.mockClear();
    });

    test.each([
      ['clinical dosage', 'Administer 5 mg/kg of fenbendazole orally.'],
      ['veterinary prescription drug', 'Treat infection with enrofloxacin daily.'],
      ['clinical diagnosis', 'The lizard is diagnosed with metabolic bone disease.'],
      ['absolute certainty claim', 'This temperature setup is 100% safe and guaranteed to prevent illness.'],
      ['certified healthy claim', 'The resident is certified healthy and verified safe.']
    ])('rejects care content with %s and throws CARE_SAFETY_VIOLATION', async (_, unsafeText) => {
      fixture.advanceClock(35000);

      mockFetch.mockResolvedValueOnce(makeMockResponse({ totalTokens: 100 }));
      mockFetch.mockResolvedValueOnce(makeMockResponse(createCareGenerateResponse({
        text: unsafeText
      })));

      mockBaseline.care_profiles = [{ id: 'prof_blank', species: 'Pogona vitticeps', care_sheet: '' }];
      mockBaseline.residents[0].care_profile_id = 'prof_blank';

      await expect(service.draftCare({
        req: keeperReq(),
        body: {
          resident_id: 'res_pogona_1',
          species: 'Pogona vitticeps',
          context_epoch: mockBaseline.context_epoch,
          consent: true
        }
      })).rejects.toMatchObject({
        code: CARE_ERROR_CODES.CARE_SAFETY_VIOLATION
      });
    });

    test('allows legitimate general husbandry content', async () => {
      fixture.advanceClock(35000);

      const legitimateText = 'Basking temperature: 38-40°C. Feed leafy greens 80% and feeder insects dusted with calcium powder. Consult a qualified reptile veterinarian if appetite decreases.';

      mockFetch.mockResolvedValueOnce(makeMockResponse({ totalTokens: 100 }));
      mockFetch.mockResolvedValueOnce(makeMockResponse(createCareGenerateResponse({
        text: legitimateText
      })));

      mockBaseline.care_profiles = [{ id: 'prof_blank', species: 'Pogona vitticeps', care_sheet: '' }];
      mockBaseline.residents[0].care_profile_id = 'prof_blank';

      const result = await service.draftCare({
        req: keeperReq(),
        body: {
          resident_id: 'res_pogona_1',
          species: 'Pogona vitticeps',
          context_epoch: mockBaseline.context_epoch,
          consent: true
        }
      });

      expect(result.content).toBe(legitimateText);
    });

    test('cooldown rejects immediate successive calls within 30 seconds', async () => {
      fixture.advanceClock(35000);
      mockBaseline.care_profiles = [{ id: 'prof_blank', species: 'Pogona vitticeps', care_sheet: '' }];
      mockBaseline.residents[0].care_profile_id = 'prof_blank';

      mockFetch.mockResolvedValueOnce(makeMockResponse({ totalTokens: 100 }));
      mockFetch.mockResolvedValueOnce(makeMockResponse(createCareGenerateResponse()));

      await service.draftCare({
        req: keeperReq(),
        body: {
          resident_id: 'res_pogona_1',
          species: 'Pogona vitticeps',
          context_epoch: mockBaseline.context_epoch,
          consent: true
        }
      });

      // Second request immediately after (0 seconds elapsed)
      await expect(service.draftCare({
        req: keeperReq(),
        body: {
          resident_id: 'res_pogona_1',
          species: 'Pogona vitticeps',
          context_epoch: mockBaseline.context_epoch,
          consent: true
        }
      })).rejects.toMatchObject({
        code: 'COOLDOWN_ACTIVE',
        status: 429
      });
    });

    test('preflight quota check rejects when daily calls remaining < 2', async () => {
      fixture.advanceClock(35000);
      mockBaseline.care_profiles = [{ id: 'prof_blank', species: 'Pogona vitticeps', care_sheet: '' }];
      mockBaseline.residents[0].care_profile_id = 'prof_blank';

      // Current state calls
      const currentStatus = service.getStatus({ req: ownerReq() });
      // Set daily limit so that remaining calls is exactly 1 (which is < 2)
      await service.updateSettings({ req: ownerReq(), body: { daily_limit: currentStatus.usage.calls + 1 } });

      await expect(service.draftCare({
        req: keeperReq(),
        body: {
          resident_id: 'res_pogona_1',
          species: 'Pogona vitticeps',
          context_epoch: mockBaseline.context_epoch,
          consent: true
        }
      })).rejects.toMatchObject({
        code: 'DAILY_LIMIT_EXCEEDED',
        status: 429
      });
    });
  });

  describe('2. HTTP route integration via Express router', () => {
    beforeEach(async () => {
      await activateFullCare('gemini-4-flash');
      mockFetch.mockClear();
    });

    test('POST /api/keeper-ai/care/draft returns 200 with result DTO', async () => {
      fixture.advanceClock(35000);
      mockBaseline.care_profiles = [{ id: 'prof_b', species: 'Pogona vitticeps', care_sheet: '' }];
      mockBaseline.residents[0].care_profile_id = 'prof_b';

      mockFetch.mockResolvedValueOnce(makeMockResponse({ totalTokens: 90 }));
      mockFetch.mockResolvedValueOnce(makeMockResponse(createCareGenerateResponse()));

      const res = await request(app)
        .post('/api/keeper-ai/care/draft')
        .set('x-user-role', 'keeper')
        .set('x-user-id', 'usr_keeper_http')
        .send({
          resident_id: 'res_pogona_1',
          species: 'Pogona vitticeps',
          context_epoch: mockBaseline.context_epoch,
          consent: true
        });

      expect(res.status).toBe(200);
      expect(res.body.action).toBe('draft');
      expect(res.body.content).toBeDefined();
      expect(res.body.sources).toBeDefined();
    });

    test('POST /api/keeper-ai/care/test returns 200 with full status DTO', async () => {
      fixture.advanceClock(35000);

      mockFetch.mockResolvedValueOnce(makeMockResponse({ totalTokens: 100 }));
      mockFetch.mockResolvedValueOnce(makeMockResponse(createCareGenerateResponse()));

      const res = await request(app)
        .post('/api/keeper-ai/care/test')
        .set('x-user-role', 'owner')
        .set('x-user-id', 'usr_owner_http')
        .send({});

      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
      expect(res.body.capabilities?.care?.ready).toBe(true);
    });

    test('HTTP error responses return safe codes and generic static messages without leaking raw body', async () => {
      fixture.advanceClock(35000);

      const res = await request(app)
        .post('/api/keeper-ai/care/draft')
        .set('x-user-role', 'keeper')
        .send({
          resident_id: 'res_pogona_1',
          species: 'Pogona vitticeps',
          consent: false // invalid
        });

      expect(res.status).toBe(400);
      expect(res.body.code).toBe('CONSENT_REQUIRED');
      expect(res.body.message).toContain('Keeper AI could not complete this request.');
      expect(res.body.message).not.toContain('stack');
    });
  });
});
