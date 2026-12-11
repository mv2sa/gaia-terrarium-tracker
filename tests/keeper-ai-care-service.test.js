'use strict';

const express = require('express');
const request = require('supertest');
const crypto = require('crypto');
const { createKeeperAiService } = require('../lib/services/keeper-ai');
const { createKeeperAiRouter } = require('../routes/keeper-ai');
const { CARE_ERROR_CODES, CARE_CONTRACT_VERSION } = require('../lib/keeper-ai/care/contract');
const { createRuntimeFixture } = require('./helpers/keeper-ai-runtime-fixture');
const sheetFingerprint = text => crypto.createHash('sha256').update(text.trim(), 'utf8').digest('hex');

function makeMockResponse(data, status = 200) {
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
  text = 'Bearded dragon basking care: Maintain 38-40°C basking surface with 12% UVB.',
  renderedContent = '<div class="chips"><a href="https://www.google.com/search?q=bearded+dragon+care" target="_blank">bearded dragon care</a></div>',
  chunks = [
    { web: { uri: 'https://veterinarypartner.vin.com/doc/?id=4952878', title: 'Bearded Dragon Guidelines' } }
  ],
  toolPromptTokens = 40,
  candidatesTokens = 350,
  thoughtsTokens = 120,
  promptTokens = 100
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
          groundingChunks: chunks,
          groundingSupports: [
            {
              groundingChunkIndices: [0],
              segment: {
                partIndex: 0,
                startIndex: 0,
                endIndex: textBuf.length,
                text
              }
            }
          ]
        }
      }
    ],
    usageMetadata: {
      promptTokenCount: promptTokens,
      toolUsePromptTokenCount: toolPromptTokens,
      thoughtsTokenCount: thoughtsTokens,
      candidatesTokenCount: candidatesTokens,
      totalTokenCount: promptTokens + toolPromptTokens + thoughtsTokens + candidatesTokens
    },
    modelVersion: 'gemini-4-flash-preview'
  };
}

describe('Keeper AI Care Service and Routes Integration Suite', () => {
  let fixture;
  let mockFetch;
  let mockBaseline;
  let careContextReader;
  let service;
  let app;

  const dummyKey = 'AIzaSyD-dummy-key-for-care-testing-123456';
  const ownerReq = () => fixture.createMockReq({ role: 'owner', userId: 'usr_owner' });
  const keeperReq = () => fixture.createMockReq({ role: 'keeper', userId: 'usr_keeper' });

  beforeEach(() => {
    fixture = createRuntimeFixture({ prefix: 'keeper-care-test-', canonicalProviderState: true });
    mockFetch = jest.fn();

    mockBaseline = {
      context_epoch: 'e1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d7e8f9a0b1c2d3e4f5a6b7c8d9e0f1a2',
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
      // Mock session and scope attachment for HTTP routes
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

  async function setupConfiguredModel(modelId = 'gemini-4-flash') {
    const req = ownerReq();
    await service.setKey({ req, body: { key: dummyKey, consent: true } });
    fixture.advanceClock(35000);

    mockFetch.mockResolvedValueOnce(makeMockResponse(
      fixture.createStandardCatalogResponse([modelId, 'gemini-3-flash', 'gemini-2.5-flash'])
    ));
    await service.listModels({ req });
    await service.updateSettings({ req, body: { model: modelId } });
  }

  async function activateReportValidation(modelId = 'gemini-4-flash') {
    await setupConfiguredModel(modelId);
    fixture.advanceClock(35000);

    // 2 calls for report validation (count + generate)
    mockFetch.mockResolvedValueOnce(makeMockResponse({ totalTokens: 80 }));
    mockFetch.mockResolvedValueOnce(makeMockResponse(fixture.createStandardCandidateResponse()));

    await service.runTest({ req: ownerReq() });
    await service.updateSettings({ req: ownerReq(), body: { enabled: true } });
  }

  async function activateFullCare(modelId = 'gemini-4-flash') {
    await activateReportValidation(modelId);
    fixture.advanceClock(35000);

    // 2 calls for care validation (count + generate)
    mockFetch.mockResolvedValueOnce(makeMockResponse({ totalTokens: 120 }));
    mockFetch.mockResolvedValueOnce(makeMockResponse(createCareGenerateResponse()));

    await service.testCare({ req: ownerReq() });
  }

  describe('1. testCare lifecycle and receipt management', () => {
    test('testCare fails closed if AI unconfigured or not enabled', async () => {
      const req = ownerReq();

      // Unconfigured
      await expect(service.testCare({ req })).rejects.toMatchObject({
        code: 'KEEPER_AI_UNCONFIGURED'
      });

      // Configured but not validated
      await setupConfiguredModel('gemini-4-flash');
      await expect(service.testCare({ req })).rejects.toMatchObject({
        code: 'KEEPER_AI_DISABLED'
      });
    });

    test('testCare fails closed on model family < 3', async () => {
      await activateReportValidation('gemini-2.5-flash');
      fixture.advanceClock(35000);

      await expect(service.testCare({ req: ownerReq() })).rejects.toMatchObject({
        code: CARE_ERROR_CODES.CARE_HIGH_UNSUPPORTED
      });
    });

    test('testCare succeeds with 2 provider calls and produces validated care status', async () => {
      await activateReportValidation('gemini-4-flash');
      fixture.advanceClock(35000);

      mockFetch.mockResolvedValueOnce(makeMockResponse({ totalTokens: 100 }));
      mockFetch.mockResolvedValueOnce(makeMockResponse(createCareGenerateResponse()));

      const result = await service.testCare({ req: ownerReq() });

      expect(result.success).toBe(true);
      expect(result.capabilities?.care?.ready).toBe(true);
      expect(result.capabilities?.care?.validation_state).toBe('validated');
      expect(result.capabilities?.care?.thinking_level).toBe('HIGH');
      expect(result.capabilities?.care?.contract_version).toBe(CARE_CONTRACT_VERSION);

      // Verify report validation receipt is unchanged
      expect(result.validated).toBe(true);
      expect(result.enabled).toBe(true);

      // Status DTO reflects the care receipt
      const status = service.getStatus({ req: ownerReq() });
      expect(status.capabilities?.care?.ready).toBe(true);
      expect(status.capabilities?.care?.validation_state).toBe('validated');
    });

    test('definite care contract failure invalidates care receipt but retains report validation receipt', async () => {
      await activateFullCare('gemini-4-flash');
      fixture.advanceClock(35000);

      // Re-run testCare with a malformed grounding response
      const badResponse = createCareGenerateResponse();
      delete badResponse.candidates[0].groundingMetadata; // definite contract error

      mockFetch.mockResolvedValueOnce(makeMockResponse({ totalTokens: 100 }));
      mockFetch.mockResolvedValueOnce(makeMockResponse(badResponse));

      await expect(service.testCare({ req: ownerReq() })).rejects.toMatchObject({
        code: CARE_ERROR_CODES.CARE_INVALID_GROUNDING
      });

      // Care receipt is cleared, but report receipt and global enabled stay intact
      const status = service.getStatus({ req: ownerReq() });
      expect(status.validated).toBe(true);
      expect(status.enabled).toBe(true);
      expect(status.capabilities?.care?.ready).toBe(false);
      expect(status.capabilities?.care?.validation_state).toBe('not_tested');
    });

    test('transient network/timeout failure retains existing care receipt', async () => {
      await activateFullCare('gemini-4-flash');
      fixture.advanceClock(35000);

      // Transient timeout failure
      mockFetch.mockRejectedValueOnce(Object.assign(new Error('timeout'), { name: 'AbortError' }));

      await expect(service.testCare({ req: ownerReq() })).rejects.toMatchObject({
        code: 'REQUEST_ABORTED'
      });

      // Matching care receipt is preserved!
      const status = service.getStatus({ req: ownerReq() });
      expect(status.capabilities?.care?.ready).toBe(true);
      expect(status.capabilities?.care?.validation_state).toBe('validated');
    });

    test('actual model change (A -> B -> A) clears care receipt and does not resurrect it', async () => {
      await activateFullCare('gemini-4-flash');

      // Change model from gemini-4-flash to gemini-3-flash
      fixture.advanceClock(35000);
      await service.updateSettings({ req: ownerReq(), body: { model: 'gemini-3-flash' } });

      const statusAfterB = service.getStatus({ req: ownerReq() });
      expect(statusAfterB.capabilities?.care?.validation_state).toBe('not_tested');

      // Change back to gemini-4-flash: MUST NOT resurrect old receipt
      fixture.advanceClock(35000);
      await service.updateSettings({ req: ownerReq(), body: { model: 'gemini-4-flash' } });

      const statusAfterA = service.getStatus({ req: ownerReq() });
      expect(statusAfterA.capabilities?.care?.validation_state).toBe('not_tested');
      expect(statusAfterA.capabilities?.care?.ready).toBe(false);
    });
  });

  describe('2. draftCare workflows and baseline matching', () => {
    beforeEach(async () => {
      await activateFullCare('gemini-4-flash');
      mockFetch.mockClear();
    });

    test('draftCare succeeds for active resident with blank care profile, records additive tool_input_tokens', async () => {
      fixture.advanceClock(35000);

      // Setup baseline where profile has blank care_sheet
      mockBaseline.care_profiles = [
        { id: 'prof_pogona_blank', species: 'Pogona vitticeps', care_sheet: '' }
      ];
      mockBaseline.residents[0].care_profile_id = 'prof_pogona_blank';

      mockFetch.mockResolvedValueOnce(makeMockResponse({ totalTokens: 110 }));
      mockFetch.mockResolvedValueOnce(makeMockResponse(createCareGenerateResponse({
        text: 'Bearded dragon habitat: Temperature 38°C with UV lighting.',
        toolPromptTokens: 50,
        candidatesTokens: 300,
        promptTokens: 120
      })));

      const req = keeperReq();
      const initialStatus = service.getStatus({ req });

      const result = await service.draftCare({
        req,
        body: {
          resident_id: 'res_pogona_1',
          species: 'Pogona vitticeps',
          context_epoch: mockBaseline.context_epoch,
          consent: true
        }
      });

      expect(result.action).toBe('draft');
      expect(result.species).toBe('Pogona vitticeps');
      expect(result.profile_id).toBe('prof_pogona_blank');
      expect(result.content).toContain('Bearded dragon habitat');
      expect(result.sources).toHaveLength(1);
      expect(result.sources[0].verified_publisher).toBe(false);
      expect(result.usage.tool_input_tokens).toBe(50);
      expect(result.context.fingerprint).toBeDefined();

      // Verify store usage additively accumulated tool_input_tokens and prompt_tokens
      const status = service.getStatus({ req });
      expect(status.usage.tool_input_tokens).toBe(initialStatus.usage.tool_input_tokens + 50);
      expect(status.usage.prompt_tokens).toBe(initialStatus.usage.prompt_tokens + 120);
    });

    test('draftCare returns profile_id: null when no matching care profile exists', async () => {
      fixture.advanceClock(35000);
      mockBaseline.care_profiles = []; // No profiles

      mockFetch.mockResolvedValueOnce(makeMockResponse({ totalTokens: 110 }));
      mockFetch.mockResolvedValueOnce(makeMockResponse(createCareGenerateResponse()));

      const result = await service.draftCare({
        req: keeperReq(),
        body: {
          resident_id: 'res_pogona_1',
          species: 'Pogona vitticeps',
          context_epoch: mockBaseline.context_epoch,
          consent: true
        }
      });

      expect(result.profile_id).toBeNull();
    });

    test('draftCare rejects when non-blank matching care profile already exists for species', async () => {
      fixture.advanceClock(35000);
      // Non-blank profile already exists
      mockBaseline.care_profiles = [
        { id: 'prof_existing', species: 'Pogona vitticeps', care_sheet: 'Non-empty care sheet guidance' }
      ];

      await expect(service.draftCare({
        req: keeperReq(),
        body: {
          resident_id: 'res_pogona_1',
          species: 'Pogona vitticeps',
          context_epoch: mockBaseline.context_epoch,
          consent: true
        }
      })).rejects.toMatchObject({
        code: CARE_ERROR_CODES.CARE_PROFILE_EXISTS
      });

      expect(mockFetch).not.toHaveBeenCalled();
    });

    test('draftCare accepts real 64-hex SHA context_epoch and rejects numeric or stale epochs', async () => {
      fixture.advanceClock(35000);
      mockFetch.mockClear();

      mockBaseline.care_profiles = [{ id: 'prof_pogona_blank', species: 'Pogona vitticeps', care_sheet: '' }];
      mockBaseline.residents[0].care_profile_id = 'prof_pogona_blank';

      // 1. Numeric context_epoch rejects with 400 INVALID_BODY
      await expect(service.draftCare({
        req: keeperReq(),
        body: {
          resident_id: 'res_pogona_1',
          species: 'Pogona vitticeps',
          context_epoch: 12345,
          consent: true
        }
      })).rejects.toMatchObject({
        code: 'INVALID_BODY',
        status: 400
      });

      // 2. Stale 64-hex SHA context_epoch rejects with 409 SNAPSHOT_MISMATCH
      await expect(service.draftCare({
        req: keeperReq(),
        body: {
          resident_id: 'res_pogona_1',
          species: 'Pogona vitticeps',
          context_epoch: 'f'.repeat(64),
          consent: true
        }
      })).rejects.toMatchObject({
        code: 'SNAPSHOT_MISMATCH',
        status: 409
      });

      // 3. Exact matching 64-hex SHA succeeds
      mockFetch.mockResolvedValueOnce(makeMockResponse({ totalTokens: 110 }));
      mockFetch.mockResolvedValueOnce(makeMockResponse(createCareGenerateResponse()));

      const result = await service.draftCare({
        req: keeperReq(),
        body: {
          resident_id: 'res_pogona_1',
          species: 'Pogona vitticeps',
          context_epoch: mockBaseline.context_epoch,
          consent: true
        }
      });
      expect(result.action).toBe('draft');
    });

    test.each([
      ['missing resident', 'res_unknown', 'Pogona vitticeps', 'RESIDENT_NOT_FOUND', 404],
      ['inactive resident (active: false)', 'res_inactive', 'Pogona vitticeps', 'RESIDENT_NOT_FOUND', 404],
      ['species mismatch', 'res_pogona_1', 'Chamaeleo calyptratus', 'SNAPSHOT_MISMATCH', 409]
    ])('draftCare rejects invalid resident state: %s', async (_, resId, species, expectedCode, expectedStatus) => {
      fixture.advanceClock(35000);
      mockFetch.mockClear();
      mockBaseline.residents.push({ id: 'res_inactive', species: 'Pogona vitticeps', active: false });

      await expect(service.draftCare({
        req: keeperReq(),
        body: {
          resident_id: resId,
          species,
          context_epoch: mockBaseline.context_epoch,
          consent: true
        }
      })).rejects.toMatchObject({
        code: expectedCode,
        status: expectedStatus
      });

      expect(mockFetch).not.toHaveBeenCalled();
    });

    test('draftCare rejects when resident becomes inactive mid-flight between count and gen', async () => {
      fixture.advanceClock(35000);
      mockFetch.mockClear();

      mockBaseline.care_profiles = [{ id: 'prof_blank', species: 'Pogona vitticeps', care_sheet: '' }];
      mockBaseline.residents[0].care_profile_id = 'prof_blank';

      // 1 count call succeeds
      mockFetch.mockResolvedValueOnce(makeMockResponse({ totalTokens: 110 }));

      // Before generation call, resident becomes inactive in baseline
      careContextReader.mockImplementation(async () => {
        if (mockFetch.mock.calls.length >= 1) {
          // Changed mid-flight
          return {
            ...mockBaseline,
            residents: [{ ...mockBaseline.residents[0], active: false }]
          };
        }
        return mockBaseline;
      });

      await expect(service.draftCare({
        req: keeperReq(),
        body: {
          resident_id: 'res_pogona_1',
          species: 'Pogona vitticeps',
          context_epoch: mockBaseline.context_epoch,
          consent: true
        }
      })).rejects.toMatchObject({
        code: 'SNAPSHOT_MISMATCH',
        status: 409
      });
    });

    test('draftCare rejects when care profile becomes non-blank mid-flight between count and gen', async () => {
      fixture.advanceClock(35000);
      mockFetch.mockClear();

      mockBaseline.care_profiles = [{ id: 'prof_blank', species: 'Pogona vitticeps', care_sheet: '' }];
      mockBaseline.residents[0].care_profile_id = 'prof_blank';

      mockFetch.mockResolvedValueOnce(makeMockResponse({ totalTokens: 110 }));

      // Before generation call, another process writes to care profile
      careContextReader.mockImplementation(async () => {
        if (mockFetch.mock.calls.length >= 1) {
          return {
            ...mockBaseline,
            care_profiles: [{ id: 'prof_blank', species: 'Pogona vitticeps', care_sheet: 'Concurrent write!' }]
          };
        }
        return mockBaseline;
      });

      await expect(service.draftCare({
        req: keeperReq(),
        body: {
          resident_id: 'res_pogona_1',
          species: 'Pogona vitticeps',
          context_epoch: mockBaseline.context_epoch,
          consent: true
        }
      })).rejects.toMatchObject({
        code: 'SNAPSHOT_MISMATCH',
        status: 409
      });
    });

    test('draftCare rejects unusable redacted-only species', async () => {
      fixture.advanceClock(35000);
      mockFetch.mockClear();

      await expect(service.draftCare({
        req: keeperReq(),
        body: {
          resident_id: 'res_pogona_1',
          species: 'test@example.com', // redacts to [redacted-email]
          consent: true
        }
      })).rejects.toMatchObject({
        code: 'INVALID_BODY',
        status: 400
      });

      await expect(service.draftCare({
        req: keeperReq(),
        body: {
          resident_id: 'res_pogona_1',
          species: '/var/secrets/key.pem', // redacts to [redacted-path]
          consent: true
        }
      })).rejects.toMatchObject({
        code: 'INVALID_BODY',
        status: 400
      });
    });

    test('draftCare rejects when consent is not true or unknown body fields present', async () => {
      fixture.advanceClock(35000);
      const req = keeperReq();

      await expect(service.draftCare({
        req,
        body: { resident_id: 'res_pogona_1', species: 'Pogona vitticeps', consent: false }
      })).rejects.toMatchObject({ code: 'CONSENT_REQUIRED' });

      await expect(service.draftCare({
        req,
        body: { resident_id: 'res_pogona_1', species: 'Pogona vitticeps', consent: true, extraField: 123 }
      })).rejects.toMatchObject({ code: 'INVALID_BODY' });
    });
  });

  describe('3. compareCare workflows and assigned resident matching', () => {
    beforeEach(async () => {
      await activateFullCare('gemini-4-flash');
      mockFetch.mockClear();
    });

    test('compareCare succeeds for assigned profile with exact matching saved expected_sheet', async () => {
      fixture.advanceClock(35000);

      mockFetch.mockResolvedValueOnce(makeMockResponse({ totalTokens: 140 }));
      mockFetch.mockResolvedValueOnce(makeMockResponse(createCareGenerateResponse({
        text: 'Supported: Thermal ranges match.\nConflicting: None.\nUnresolved: Humidity monitoring.'
      })));

      const result = await service.compareCare({
        req: keeperReq(),
        body: {
          profile_id: 'prof_pogona',
          species: 'Pogona vitticeps',
          expected_content_sha256: sheetFingerprint('Existing saved care sheet context.'),
          context_epoch: mockBaseline.context_epoch,
          consent: true
        }
      });

      expect(result.action).toBe('compare');
      expect(result.species).toBe('Pogona vitticeps');
      expect(result.profile_id).toBe('prof_pogona');
      expect(result.content).toContain('Supported: Thermal ranges match.');
    });

    test('compareCare accepts real 64-hex SHA context_epoch and rejects numeric or stale epochs', async () => {
      fixture.advanceClock(35000);
      mockFetch.mockClear();

      // 1. Numeric context_epoch rejects with 400 INVALID_BODY
      await expect(service.compareCare({
        req: keeperReq(),
        body: {
          profile_id: 'prof_pogona',
          species: 'Pogona vitticeps',
          expected_content_sha256: sheetFingerprint('Existing saved care sheet context.'),
          context_epoch: 99999,
          consent: true
        }
      })).rejects.toMatchObject({
        code: 'INVALID_BODY',
        status: 400
      });

      // 2. Stale 64-hex SHA context_epoch rejects with 409 SNAPSHOT_MISMATCH
      await expect(service.compareCare({
        req: keeperReq(),
        body: {
          profile_id: 'prof_pogona',
          species: 'Pogona vitticeps',
          expected_content_sha256: sheetFingerprint('Existing saved care sheet context.'),
          context_epoch: '0'.repeat(64),
          consent: true
        }
      })).rejects.toMatchObject({
        code: 'SNAPSHOT_MISMATCH',
        status: 409
      });

      // 3. Exact matching 64-hex SHA succeeds
      mockFetch.mockResolvedValueOnce(makeMockResponse({ totalTokens: 140 }));
      mockFetch.mockResolvedValueOnce(makeMockResponse(createCareGenerateResponse({
        text: 'Supported: Thermal ranges match.\nConflicting: None.\nUnresolved: None.'
      })));

      const result = await service.compareCare({
        req: keeperReq(),
        body: {
          profile_id: 'prof_pogona',
          species: 'Pogona vitticeps',
          expected_content_sha256: sheetFingerprint('Existing saved care sheet context.'),
          context_epoch: mockBaseline.context_epoch,
          consent: true
        }
      });
      expect(result.action).toBe('compare');
    });

    test('compareCare rejects when profile is not assigned to any active resident (active: false)', async () => {
      fixture.advanceClock(35000);
      mockFetch.mockClear();

      // Assigned resident is inactive
      mockBaseline.residents[0].active = false;

      await expect(service.compareCare({
        req: keeperReq(),
        body: {
          profile_id: 'prof_pogona',
          species: 'Pogona vitticeps',
          expected_content_sha256: sheetFingerprint('Existing saved care sheet context.'),
          consent: true
        }
      })).rejects.toMatchObject({
        code: 'SNAPSHOT_MISMATCH',
        status: 409
      });
    });

    test('compareCare rejects when profile care_sheet changes mid-flight between count and gen', async () => {
      fixture.advanceClock(35000);
      mockFetch.mockClear();

      mockFetch.mockResolvedValueOnce(makeMockResponse({ totalTokens: 140 }));

      // Before generation call, care_sheet modified
      careContextReader.mockImplementation(async () => {
        if (mockFetch.mock.calls.length >= 1) {
          return {
            ...mockBaseline,
            care_profiles: [{ id: 'prof_pogona', species: 'Pogona vitticeps', care_sheet: 'Modified mid-flight!' }]
          };
        }
        return mockBaseline;
      });

      await expect(service.compareCare({
        req: keeperReq(),
        body: {
          profile_id: 'prof_pogona',
          species: 'Pogona vitticeps',
          expected_content_sha256: sheetFingerprint('Existing saved care sheet context.'),
          context_epoch: mockBaseline.context_epoch,
          consent: true
        }
      })).rejects.toMatchObject({
        code: 'SNAPSHOT_MISMATCH',
        status: 409
      });
    });

    test('compareCare rejects when profile is not assigned to any resident', async () => {
      fixture.advanceClock(35000);
      mockFetch.mockClear();
      // Unassign the profile
      mockBaseline.residents[0].care_profile_id = 'other_prof';

      await expect(service.compareCare({
        req: keeperReq(),
        body: {
          profile_id: 'prof_pogona',
          species: 'Pogona vitticeps',
          expected_content_sha256: sheetFingerprint('Existing saved care sheet context.'),
          context_epoch: mockBaseline.context_epoch,
          consent: true
        }
      })).rejects.toMatchObject({
        code: 'SNAPSHOT_MISMATCH',
        status: 409
      });
    });

    test('compareCare rejects when saved expected_sheet does not match request body', async () => {
      fixture.advanceClock(35000);

      await expect(service.compareCare({
        req: keeperReq(),
        body: {
          profile_id: 'prof_pogona',
          species: 'Pogona vitticeps',
          expected_content_sha256: sheetFingerprint('Altered expected sheet content.'),
          context_epoch: mockBaseline.context_epoch,
          consent: true
        }
      })).rejects.toMatchObject({
        code: 'SNAPSHOT_MISMATCH',
        status: 409
      });
    });

    test('compareCare rejects unknown profile_id', async () => {
      fixture.advanceClock(35000);

      await expect(service.compareCare({
        req: keeperReq(),
        body: {
          profile_id: 'prof_nonexistent',
          species: 'Pogona vitticeps',
          expected_content_sha256: sheetFingerprint('Test'),
          context_epoch: mockBaseline.context_epoch,
          consent: true
        }
      })).rejects.toMatchObject({
        code: CARE_ERROR_CODES.CARE_PROFILE_NOT_FOUND,
        status: 404
      });
    });
  });
});
