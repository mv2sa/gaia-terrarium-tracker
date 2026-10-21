'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const express = require('express');
const request = require('supertest');
const { createSensorsService } = require('../lib/services/sensors');
const { createKeeperAiService } = require('../lib/services/keeper-ai');
const { createKeeperAiRouter } = require('../routes/keeper-ai');
const { ERROR_CODES } = require('../lib/keeper-ai/constants');
const {
  REJECTION_STAGES,
  REJECTION_REASONS,
  ALLOWED_REJECTIONS,
  createRejection,
  attachRejection,
  serializeRejection,
  isAuthError
} = require('../lib/keeper-ai/rejection');
const { extractSignedNumbers } = require('../lib/keeper-ai/safety-quantity');
const { buildResponseJsonSchema, DEFAULT_RESPONSE_JSON_SCHEMA } = require('../lib/keeper-ai/response-schema');
const { AS_OF, createService, makePaths } = require('./helpers/report-service-fixture');

describe('Keeper AI Owner Acceptance: Real report fixture, static rejections & accounting', () => {
  let root;
  let paths;
  let diagnosticService;
  let keeperAiService;
  let app;
  let mockFetch;
  let mockClock;
  let savedSnapshot;
  const SECRET_KEY = 'AIzaSyD-owner-secret-key-12345';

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

  function candidateEnvelope(contentJson, {
    finishReason = 'STOP',
    promptTokens = 250,
    candidateTokens = 120,
    thoughtsTokens = 0,
    modelVersion = 'gemini-2.5-flash-001'
  } = {}) {
    return {
      candidates: [{
        finishReason,
        content: { parts: [{ text: typeof contentJson === 'string' ? contentJson : JSON.stringify(contentJson) }] },
        modelVersion
      }],
      usageMetadata: {
        promptTokenCount: promptTokens,
        candidatesTokenCount: candidateTokens,
        thoughtsTokenCount: thoughtsTokens,
        totalTokenCount: promptTokens + candidateTokens + thoughtsTokens,
        thinkingTokenCount: thoughtsTokens
      }
    };
  }

  function finding(title, detail, evidence_ids, review_order = 'Context', confidence = 'High') {
    return { title, detail, evidence_ids, review_order, confidence };
  }

  function postTurn(reviewId, question, consent = true) {
    mockClock += 35000;
    return request(app)
      .post(`/api/keeper-ai/reviews/${reviewId}/turn?terrarium=${paths.terrarium.id}`)
      .send({ question, consent });
  }

  async function setupStandardReview(prepQuestion = 'Check conditions.') {
    mockClock += 35000;
    await request(app).put('/api/keeper-ai/key').send({ key: SECRET_KEY, consent: true });
    mockClock += 35000;
    mockFetch.mockResolvedValueOnce(makeMockResponse({
      models: [{ name: 'models/gemini-2.5-flash', supportedGenerationMethods: ['generateContent', 'countTokens'], inputTokenLimit: 1000000, outputTokenLimit: 8192 }]
    }));
    await request(app).post('/api/keeper-ai/models');
    await request(app).put('/api/keeper-ai/settings').send({ model: 'gemini-2.5-flash' });
    mockClock += 35000;
    mockFetch
      .mockResolvedValueOnce(makeMockResponse({ totalTokens: 80 }))
      .mockResolvedValueOnce(makeMockResponse(candidateEnvelope({
        answer: 'Target 24C to 28C.',
        evidence_backed_findings: [finding('Target', 'Min 24C max 28C.', ['ev_targets_1'])],
        missing_limited_evidence: [], manual_questions_checks: [], approved_source_views: ['ev_targets_1']
      })));
    await request(app).post('/api/keeper-ai/test');
    await request(app).put('/api/keeper-ai/settings').send({ enabled: true });

    const prep = await request(app)
      .post(`/api/keeper-ai/reviews/prepare?terrarium=${paths.terrarium.id}`)
      .send({ saved_at: AS_OF, question: prepQuestion });
    return prep.body.review_id;
  }

  beforeEach(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'keeper-owner-acceptance-'));
    paths = makePaths(root);
    mockClock = 1760529600000;

    fs.writeFileSync(paths.baselineJsonFile, JSON.stringify({
      resident: 'resident-1',
      residents: [{ id: 'resident-1', name: 'Gecko' }],
      environment_targets: { temperature_day: { min_c: 24, max_c: 28 }, humidity_day: { min_pct: 60, max_pct: 75 }, source: 'manual' }
    }));

    const careDir = path.join(paths.notesDir, 'care');
    fs.mkdirSync(careDir, { recursive: true });
    fs.writeFileSync(path.join(careDir, 'resident-weights.jsonl'), JSON.stringify({
      version: 2, type: 'resident_weight', record_id: 'a0000000-0000-4000-8000-000000000001',
      resident_id: 'resident-1', terrarium_id: paths.terrarium.id, context_epoch: '0'.repeat(64),
      request_hash: '0'.repeat(64), source_value: '45', source_unit: 'g', grams: '45',
      measured_date: '2026-10-12', entered_at: '2026-10-12T09:00:00.000Z', note: 'Routine check',
      actor: { kind: 'keeper', label: 'Keeper' }, corrects: null
    }) + '\n');

    const instant = Date.parse(AS_OF);
    const events = [];
    for (let minute = 0; minute < 60; minute++) {
      events.push({ observed_at_utc: new Date(instant - 25 * 3600000 + minute * 60000).toISOString(), event_type: 'reading', label: 'upper', raw_unit: '%', raw_value: 50, producer_id: 'test-producer', calibration_revision_id: 'rev-1' });
      events.push({ observed_at_utc: new Date(instant - 25 * 3600000 + minute * 60000).toISOString(), event_type: 'reading', label: 'upper', raw_unit: 'C', raw_value: 25, producer_id: 'test-producer', calibration_revision_id: 'rev-1' });
      events.push({ observed_at_utc: new Date(instant - 1 * 3600000 + minute * 60000).toISOString(), event_type: 'reading', label: 'upper', raw_unit: '%', raw_value: 52.5, producer_id: 'test-producer', calibration_revision_id: 'rev-1' });
      events.push({ observed_at_utc: new Date(instant - 1 * 3600000 + minute * 60000).toISOString(), event_type: 'reading', label: 'upper', raw_unit: 'C', raw_value: 25, producer_id: 'test-producer', calibration_revision_id: 'rev-1' });
    }

    const projector = createSensorsService({
      selectedSource: 'server',
      logicalSeriesResolver: { resolveDescriptor: () => ({ series_id: 'probe-rh', name: 'Humidity sensor', recorded_label: 'upper', purpose: 'ambient', metadata_status: 'resolved' }) }
    });
    const history = projector.projectCanonicalRows(events, { format: 'v2', terrariumId: paths.terrarium.id });
    const load = jest.fn(async () => ({ source: 'synthetic-auth', diagnostics: [], terrariumHistory: history }));

    const { service } = createService(root, {
      sensorsService: {
        trendWindowResolver: { getTimezone: () => 'Etc/UTC' },
        loadSensorHistoryWindow: load,
        fetchLatest: jest.fn(async () => ({
          contract_version: 'sensor-telemetry-v2', timestamp: AS_OF, probe_series: history.probe_series,
          readings: { 'probe-rh': { temp_c: 25, humidity_pct: 52.5 } }
        }))
      }
    });

    const reportRes = await service.buildReport(paths, { timeframe: '2' });
    savedSnapshot = { status: 'saved', saved_at: AS_OF, report: reportRes.body };
    diagnosticService = { getLatestReport: jest.fn().mockResolvedValue(savedSnapshot) };
    mockFetch = jest.fn();

    keeperAiService = createKeeperAiService({
      notesDir: paths.notesDir,
      diagnosticService,
      reportRestoreFence: { epoch: () => 1, isBlocked: () => false },
      localAuthEnabled: () => true,
      getLocalAuthService: () => ({
        sessionFromRequest: () => ({
          user: { id: 'owner-1', role: 'owner', name: 'Owner' },
          session: { id: 'ses_owner_1', userId: 'owner-1', expiresAt: new Date(mockClock + 86400000).toISOString() }
        })
      }),
      fetch: mockFetch,
      clock: () => mockClock
    });

    app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      req.tPaths = { ...paths, terrariumId: paths.terrarium.id, workspaceKey: paths.notesDir };
      next();
    });
    app.use(createKeeperAiRouter({ service: keeperAiService }));
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  test('full cycle: configure key, catalog, test, prepare review, turn 1 and followup turn succeed on real report fixture', async () => {
    const keyRes = await request(app).put('/api/keeper-ai/key').send({ key: SECRET_KEY, consent: true });
    expect(keyRes.status).toBe(200);

    mockClock += 35000;
    mockFetch.mockResolvedValueOnce(makeMockResponse({
      models: [{ name: 'models/gemini-2.5-flash', displayName: 'Gemini 2.5 Flash', supportedGenerationMethods: ['generateContent', 'countTokens'], inputTokenLimit: 1000000, outputTokenLimit: 8192 }]
    }));
    const modelRes = await request(app).post('/api/keeper-ai/models');
    expect(modelRes.status).toBe(200);
    expect(mockFetch).toHaveBeenCalledTimes(1);

    await request(app).put('/api/keeper-ai/settings').send({ model: 'gemini-2.5-flash' });

    mockClock += 35000;
    mockFetch
      .mockResolvedValueOnce(makeMockResponse({ totalTokens: 80 }))
      .mockResolvedValueOnce(makeMockResponse(candidateEnvelope({
        answer: 'Target temperature is 24C to 28C.',
        evidence_backed_findings: [finding('Configured targets', 'Daytime temperature is set to min 24C and max 28C.', ['ev_targets_1'])],
        missing_limited_evidence: ['Nighttime targets unmeasured.'],
        manual_questions_checks: ['Verify sensor placement.'],
        approved_source_views: ['ev_targets_1']
      })));

    const testRes = await request(app).post('/api/keeper-ai/test');
    expect(testRes.status).toBe(200);
    expect(testRes.body.success).toBe(true);
    expect(mockFetch).toHaveBeenCalledTimes(3);

    await request(app).put('/api/keeper-ai/settings').send({ enabled: true });

    const callsBeforePrep = mockFetch.mock.calls.length;
    const prepRes = await request(app)
      .post(`/api/keeper-ai/reviews/prepare?terrarium=${paths.terrarium.id}`)
      .send({ saved_at: AS_OF, question: 'Analyze resident weight and climate changes alongside coverage.' });
    expect(prepRes.status).toBe(200);
    const reviewId = prepRes.body.review_id;
    expect(reviewId).toBeDefined();
    expect(mockFetch).toHaveBeenCalledTimes(callsBeforePrep);

    mockFetch
      .mockResolvedValueOnce(makeMockResponse({ totalTokens: 150 }))
      .mockResolvedValueOnce(makeMockResponse(candidateEnvelope({
        answer: '1. Interpret the mean alongside coverage before drawing conclusions. This report is not a diagnosis.',
        evidence_backed_findings: [
          finding('1. Interpret the mean alongside coverage', 'Humidity increased by 2.5 percentage points across qualifying windows.', ['ev_changes_climate_2'], 'Review first', 'Medium'),
          finding('Resident weight measurement', 'Recorded 45g on 2026-10-12.', ['ev_weights_1'], 'Context', 'High')
        ],
        missing_limited_evidence: ['Continuous sensor history has unmeasured gaps.'],
        manual_questions_checks: ['Verify enclosure seals on-site.'],
        approved_source_views: ['ev_changes_climate_2', 'ev_weights_1']
      })));

    const turn1Res = await postTurn(reviewId, 'Analyze resident weight and climate changes alongside coverage.');
    expect(turn1Res.status).toBe(200);
    expect(turn1Res.body.response.answer).toContain('This report is not a diagnosis.');
    expect(turn1Res.body.response.evidence_backed_findings[0].detail).toContain('2.5 percentage points');
    expect(turn1Res.body.response.evidence_backed_findings[1].detail).toContain('45g on 2026-10-12');
    expect(mockFetch).toHaveBeenCalledTimes(callsBeforePrep + 2);

    mockFetch
      .mockResolvedValueOnce(makeMockResponse({ totalTokens: 200 }))
      .mockResolvedValueOnce(makeMockResponse(candidateEnvelope({
        answer: 'Comparing coverage windows indicates partial date contributions rather than sustained drift.',
        evidence_backed_findings: [finding('Window coverage comparison', 'Humidity shift of 2.5 percentage points reflects partial coverage intervals.', ['ev_changes_climate_2'], 'Review next', 'Medium')],
        missing_limited_evidence: ['Missing intervals remain unmeasured.'],
        manual_questions_checks: ['Inspect hygrometer placement.'],
        approved_source_views: ['ev_changes_climate_2']
      })));

    const followupRes = await postTurn(reviewId, 'What do the partial windows suggest about the shift?');
    expect(followupRes.status).toBe(200);
    expect(followupRes.body.response.evidence_backed_findings[0].detail).toContain('2.5 percentage points');
    expect(followupRes.body.remaining_followups).toBeNull();
    expect(mockFetch).toHaveBeenCalledTimes(callsBeforePrep + 4);
  });

  describe('Counterpart rejections on numeric and unit precision', () => {
    let reviewId;

    beforeEach(async () => {
      reviewId = await setupStandardReview('Check humidity and weight.');
    });

    test('counterpart percent wrong (2.5% instead of percentage points) rejects with quantity:UNSUPPORTED_QUANTITY', async () => {
      mockFetch
        .mockResolvedValueOnce(makeMockResponse({ totalTokens: 100 }))
        .mockResolvedValueOnce(makeMockResponse(candidateEnvelope({
          answer: 'Humidity increased by 2.5%.',
          evidence_backed_findings: [finding('Humidity shift', 'Measured humidity shift was 2.5%.', ['ev_changes_climate_2'], 'Review first', 'Medium')],
          missing_limited_evidence: [], manual_questions_checks: [], approved_source_views: ['ev_changes_climate_2']
        })));

      const res = await postTurn(reviewId, 'Check humidity and weight.');
      expect(res.status).toBe(500);
      expect(res.body.code).toBe(ERROR_CODES.SAFETY_POLICY_VIOLATION);
      expect(res.body.rejection).toEqual({ stage: 'quantity', reason: 'UNSUPPORTED_QUANTITY' });
      expect(JSON.stringify(res.body)).not.toContain(SECRET_KEY);
    });

    test('counterpart sign wrong (-2.5 percentage points) rejects with quantity:UNSUPPORTED_QUANTITY', async () => {
      mockFetch
        .mockResolvedValueOnce(makeMockResponse({ totalTokens: 100 }))
        .mockResolvedValueOnce(makeMockResponse(candidateEnvelope({
          answer: 'Humidity shift noted.',
          evidence_backed_findings: [finding('Humidity shift', 'Measured humidity shifted by -2.5 percentage points.', ['ev_changes_climate_2'], 'Review first', 'Medium')],
          missing_limited_evidence: [], manual_questions_checks: [], approved_source_views: ['ev_changes_climate_2']
        })));

      const res = await postTurn(reviewId, 'Check humidity and weight.');
      expect(res.status).toBe(500);
      expect(res.body.code).toBe(ERROR_CODES.SAFETY_POLICY_VIOLATION);
      expect(res.body.rejection).toEqual({ stage: 'quantity', reason: 'UNSUPPORTED_QUANTITY' });
    });

    test('invented number (46g instead of 45g) rejects with quantity:UNSUPPORTED_QUANTITY', async () => {
      mockFetch
        .mockResolvedValueOnce(makeMockResponse({ totalTokens: 100 }))
        .mockResolvedValueOnce(makeMockResponse(candidateEnvelope({
          answer: 'Resident weight noted.',
          evidence_backed_findings: [finding('Weight record', 'Recorded 46g on 2026-10-12.', ['ev_weights_1'])],
          missing_limited_evidence: [], manual_questions_checks: [], approved_source_views: ['ev_weights_1']
        })));

      const res = await postTurn(reviewId, 'Check humidity and weight.');
      expect(res.status).toBe(500);
      expect(res.body.code).toBe(ERROR_CODES.SAFETY_POLICY_VIOLATION);
      expect(res.body.rejection).toEqual({ stage: 'quantity', reason: 'UNSUPPORTED_QUANTITY' });
    });

    test('scalar 1 claim without marker still rejects unless cited', async () => {
      mockFetch
        .mockResolvedValueOnce(makeMockResponse({ totalTokens: 100 }))
        .mockResolvedValueOnce(makeMockResponse(candidateEnvelope({
          answer: 'Reviewing 1 issue in configured targets.',
          evidence_backed_findings: [finding('Targets report', 'Observed 1 issue in configured targets.', ['ev_targets_1'])],
          missing_limited_evidence: [], manual_questions_checks: [], approved_source_views: ['ev_targets_1']
        })));

      const res = await postTurn(reviewId, 'Check humidity and weight.');
      expect(res.status).toBe(500);
      expect(res.body.code).toBe(ERROR_CODES.SAFETY_POLICY_VIOLATION);
      expect(res.body.rejection).toEqual({ stage: 'quantity', reason: 'UNSUPPORTED_QUANTITY' });
    });
  });

  describe('Static Rejection Contract: Provider output errors', () => {
    let reviewId;

    beforeEach(async () => {
      reviewId = await setupStandardReview('Check conditions.');
    });

    test('provider finishReason MAX_TOKENS maps to provider_output:OUTPUT_TRUNCATED without retry', async () => {
      mockFetch
        .mockResolvedValueOnce(makeMockResponse({ totalTokens: 100 }))
        .mockResolvedValueOnce(makeMockResponse(candidateEnvelope({ answer: 'Truncated...' }, { finishReason: 'MAX_TOKENS' })));

      const res = await postTurn(reviewId, 'Check conditions.');
      expect(res.status).toBe(500);
      expect(res.body.code).toBe(ERROR_CODES.INVALID_RESPONSE);
      expect(res.body.rejection).toEqual({ stage: 'provider_output', reason: 'OUTPUT_TRUNCATED' });
      expect(mockFetch).toHaveBeenCalledTimes(5);
    });

    test('malformed JSON response maps to provider_output:INVALID_OUTPUT_JSON', async () => {
      mockFetch
        .mockResolvedValueOnce(makeMockResponse({ totalTokens: 100 }))
        .mockResolvedValueOnce(makeMockResponse('NOT_VALID_JSON'));

      const res = await postTurn(reviewId, 'Check conditions.');
      expect(res.status).toBe(500);
      expect(res.body.code).toBe(ERROR_CODES.INVALID_RESPONSE);
      expect(res.body.rejection).toEqual({ stage: 'provider_output', reason: 'INVALID_OUTPUT_JSON' });
    });

    test('invalid candidate parts maps to provider_output:INVALID_OUTPUT_PARTS', async () => {
      mockFetch
        .mockResolvedValueOnce(makeMockResponse({ totalTokens: 100 }))
        .mockResolvedValueOnce(makeMockResponse({
          candidates: [{ finishReason: 'STOP', content: { parts: [{ text: 'Part 1' }, { text: 'Part 2' }] } }],
          usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 10, totalTokenCount: 20 }
        }));

      const res = await postTurn(reviewId, 'Check conditions.');
      expect(res.status).toBe(500);
      expect(res.body.code).toBe(ERROR_CODES.INVALID_RESPONSE);
      expect(res.body.rejection).toEqual({ stage: 'provider_output', reason: 'INVALID_OUTPUT_PARTS' });
    });

    test('output tokens exceeded maps to provider_output:INVALID_OUTPUT_USAGE', async () => {
      mockFetch
        .mockResolvedValueOnce(makeMockResponse({ totalTokens: 100 }))
        .mockResolvedValueOnce(makeMockResponse({
          candidates: [{ finishReason: 'STOP', content: { parts: [{ text: JSON.stringify({ answer: 'ok' }) }] } }],
          usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 2500, totalTokenCount: 2510 }
        }));

      const res = await postTurn(reviewId, 'Check conditions.');
      expect(res.status).toBe(500);
      expect(res.body.code).toBe(ERROR_CODES.INVALID_RESPONSE);
      expect(res.body.rejection).toEqual({ stage: 'provider_output', reason: 'INVALID_OUTPUT_USAGE' });
    });
  });

  describe('Static Rejection Contract: Schema, citation & policy boundaries', () => {
    let reviewId;

    beforeEach(async () => {
      reviewId = await setupStandardReview('Check conditions.');
    });

    test('malformed schema (missing required fields) maps to schema:INVALID_SCHEMA', async () => {
      mockFetch
        .mockResolvedValueOnce(makeMockResponse({ totalTokens: 100 }))
        .mockResolvedValueOnce(makeMockResponse(candidateEnvelope({ answer: 'Incomplete object missing required top-level arrays' })));

      const res = await postTurn(reviewId, 'Check conditions.');
      expect(res.status).toBe(500);
      expect(res.body.code).toBe(ERROR_CODES.INVALID_RESPONSE);
      expect(res.body.rejection).toEqual({ stage: 'schema', reason: 'INVALID_SCHEMA' });
    });

    test('unknown citation ID maps to citation:UNKNOWN_CITATION without returning unknown ID to client', async () => {
      const hallucinatedId = 'ev_hallucinated_secret_unknown_id';
      mockFetch
        .mockResolvedValueOnce(makeMockResponse({ totalTokens: 100 }))
        .mockResolvedValueOnce(makeMockResponse(candidateEnvelope({
          answer: 'Citing unknown evidence ID.',
          evidence_backed_findings: [finding('Unknown citation finding', 'Finding detail text.', [hallucinatedId])],
          missing_limited_evidence: [], manual_questions_checks: [], approved_source_views: [hallucinatedId]
        })));

      const res = await postTurn(reviewId, 'Check conditions.');
      expect(res.status).toBe(500);
      expect(res.body.code).toBe(ERROR_CODES.INVALID_EVIDENCE_CITATION);
      expect(res.body.rejection).toEqual({ stage: 'citation', reason: 'UNKNOWN_CITATION' });
      expect(JSON.stringify(res.body)).not.toContain(hallucinatedId);
    });

    test('policy boundary (forbidden welfare phrase) maps to policy:POLICY_BOUNDARY', async () => {
      mockFetch
        .mockResolvedValueOnce(makeMockResponse({ totalTokens: 100 }))
        .mockResolvedValueOnce(makeMockResponse(candidateEnvelope({
          answer: 'Conditions are certified and animal is fine.',
          evidence_backed_findings: [finding('Target verification', 'Verified safe conditions detected.', ['ev_targets_1'])],
          missing_limited_evidence: [], manual_questions_checks: [], approved_source_views: ['ev_targets_1']
        })));

      const res = await postTurn(reviewId, 'Check conditions.');
      expect(res.status).toBe(500);
      expect(res.body.code).toBe(ERROR_CODES.SAFETY_POLICY_VIOLATION);
      expect(res.body.rejection).toEqual({ stage: 'policy', reason: 'POLICY_BOUNDARY' });
    });

    test('policy boundary (hardware actuation directive) maps to policy:POLICY_BOUNDARY', async () => {
      mockFetch
        .mockResolvedValueOnce(makeMockResponse({ totalTokens: 100 }))
        .mockResolvedValueOnce(makeMockResponse(candidateEnvelope({
          answer: 'Raise heater to increase temperature.',
          evidence_backed_findings: [finding('Heating advice', '1. Raise heater immediately.', ['ev_targets_1'], 'Review first', 'High')],
          missing_limited_evidence: [], manual_questions_checks: [], approved_source_views: ['ev_targets_1']
        })));

      const res = await postTurn(reviewId, 'Check conditions.');
      expect(res.status).toBe(500);
      expect(res.body.code).toBe(ERROR_CODES.SAFETY_POLICY_VIOLATION);
      expect(res.body.rejection).toEqual({ stage: 'policy', reason: 'POLICY_BOUNDARY' });
    });

    test('auth errors never leak rejection diagnostics', async () => {
      const badScopeRes = await request(app)
        .post('/api/keeper-ai/reviews/prepare')
        .send({ saved_at: AS_OF, question: 'hello' });
      expect(badScopeRes.body.rejection).toBeUndefined();
    });
  });

  describe('Rejection helper & schema builder unit coverage', () => {
    test('createRejection validates stage and reason allowlist', () => {
      expect(createRejection('invalid_stage', 'INVALID_SCHEMA')).toBeNull();
      expect(createRejection('schema', 'INVALID_REASON')).toBeNull();
      expect(createRejection('schema', 'INVALID_SCHEMA')).toEqual({ stage: 'schema', reason: 'INVALID_SCHEMA' });
      expect(REJECTION_STAGES).toContain('provider_output');
      expect(REJECTION_REASONS).toContain('OUTPUT_TRUNCATED');
      expect(ALLOWED_REJECTIONS.has('schema:INVALID_SCHEMA')).toBe(true);
    });

    test('serializeRejection handles fallback error codes and invalid objects', () => {
      expect(serializeRejection(null)).toBeNull();
      expect(serializeRejection({})).toBeNull();
      expect(serializeRejection({ code: 'UNKNOWN_CODE' })).toBeNull();
      expect(serializeRejection({ code: ERROR_CODES.INVALID_EVIDENCE_CITATION })).toEqual({ stage: 'citation', reason: 'UNKNOWN_CITATION' });
      expect(serializeRejection({ code: ERROR_CODES.SAFETY_POLICY_VIOLATION })).toEqual({ stage: 'policy', reason: 'POLICY_BOUNDARY' });
      expect(serializeRejection({ code: ERROR_CODES.INVALID_RESPONSE })).toEqual({ stage: 'schema', reason: 'INVALID_SCHEMA' });
      expect(serializeRejection({ rejection: { stage: 'bad', reason: 'bad' } })).toBeNull();
    });

    test('isAuthError recognizes auth codes and status codes', () => {
      expect(isAuthError(ERROR_CODES.AUTH_REQUIRED, 200)).toBe(true);
      expect(isAuthError('OTHER', 401)).toBe(true);
      expect(isAuthError('OTHER', 403)).toBe(true);
      expect(isAuthError('OTHER', 500)).toBe(false);
    });

    test('buildResponseJsonSchema deduplicates and filters evidence IDs', () => {
      const schemaDefault = buildResponseJsonSchema();
      expect(schemaDefault.properties.approved_source_views.items.enum).toBeUndefined();
      expect(DEFAULT_RESPONSE_JSON_SCHEMA).toBeDefined();

      const schemaWithIds = buildResponseJsonSchema(['ev_1', 'ev_2', 'ev_1', '', null]);
      expect(schemaWithIds.properties.approved_source_views.items.enum).toEqual(['ev_1', 'ev_2']);
      expect(schemaWithIds.properties.evidence_backed_findings.items.properties.evidence_ids.items.enum).toEqual(['ev_1', 'ev_2']);

      const schemaEmptyElements = buildResponseJsonSchema(['   ', '']);
      expect(schemaEmptyElements.properties.approved_source_views.items.enum).toBeUndefined();
    });

    test('attachRejection handles non-object and invalid inputs', () => {
      expect(attachRejection(null, 'schema', 'INVALID_SCHEMA')).toBeNull();
      expect(attachRejection('not-an-error-object', 'schema', 'INVALID_SCHEMA')).toBe('not-an-error-object');
      const err = new Error('test-error');
      expect(attachRejection(err, 'invalid_stage', 'INVALID_SCHEMA')).toBe(err);
      expect(err.rejection).toBeUndefined();
    });

    test('extractSignedNumbers normalizes distinct percentage_points vs percent', () => {
      const pp = extractSignedNumbers('Shift was 2.5 percentage points.');
      expect(pp[0].unit).toBe('percentage_points');

      const ppHyphen = extractSignedNumbers('Shift was 2.5 percentage-points.');
      expect(ppHyphen[0].unit).toBe('percentage_points');

      const ppUnderscore = extractSignedNumbers('Shift was 2.5 percentage_points.');
      expect(ppUnderscore[0].unit).toBe('percentage_points');

      const ppSingular = extractSignedNumbers('Shift was 1.0 percentage point.');
      expect(ppSingular[0].unit).toBe('percentage_points');

      const pct = extractSignedNumbers('Humidity was 65%.');
      expect(pct[0].unit).toBe('%');

      const percent = extractSignedNumbers('Humidity was 65 percent.');
      expect(percent[0].unit).toBe('%');

      const map = new Map();
      expect(() => {
        const { verifyNumericFacts } = require('../lib/keeper-ai/safety-quantity');
        verifyNumericFacts({ title: null, detail: null, evidence_ids: [] }, map);
      }).not.toThrow();
    });
  });
});
