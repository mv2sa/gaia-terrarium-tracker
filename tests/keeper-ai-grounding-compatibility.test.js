'use strict';

const express = require('express');
const request = require('supertest');
const { createKeeperAiService } = require('../lib/services/keeper-ai');
const { createKeeperAiRouter } = require('../routes/keeper-ai');
const { ERROR_CODES, PROMPT_VERSION, VALIDATION_CONTRACT_VERSION, INVENTORY_VERSION } = require('../lib/keeper-ai/constants');
const { buildReportProjection } = require('../lib/keeper-ai/report-projection');
const { validateModelResponse } = require('../lib/keeper-ai/safety-validator');
const {
  extractScalarInventory,
  buildPoolFromInventory,
  assertNoMalformedMarkers,
  renderTokensInText,
  validateAndRenderTokens
} = require('../lib/keeper-ai/scalar-inventory');
const {
  verifyNumericFacts,
  verifyAllProse,
  extractNumbers,
  sourcePool
} = require('../lib/keeper-ai/safety-quantity');
const { createRuntimeFixture, makeMockResponse } = require('./helpers/keeper-ai-runtime-fixture');
const {
  candidateEnvelope,
  baseReportResponse,
  denseHourlyReport
} = require('./helpers/keeper-ai-grounding-fixture');

describe('Keeper AI Grounding - Validation Compatibility, Producer Journeys & Provider Budget', () => {
  let fixture;
  let ownerReq;
  let keeperReq;
  let terrariumId;

  beforeEach(() => {
    terrariumId = 'primary';
    fixture = createRuntimeFixture({ prefix: 'keeper-ai-grounding-' });
    ownerReq = fixture.createMockReq({ role: 'owner', terrariumId, userId: 'usr_owner_g' });
    keeperReq = fixture.createMockReq({ role: 'keeper', terrariumId, userId: 'usr_keeper_g' });
  });

  describe('4. Validation Compatibility & Receipt Lifecycle', () => {
    let app;
    let keeperAiService;
    let notesDir;
    let diagnosticService;
    let mockFetch;
    let now;

    beforeEach(() => {
      notesDir = fixture.authDir.replace(/\/auth$/, '');
      now = 1760529600000;
      mockFetch = jest.fn();
      diagnosticService = { getLatestReport: jest.fn() };
      keeperAiService = createKeeperAiService({
        notesDir,
        diagnosticService,
        fetch: mockFetch,
        clock: () => now,
        localAuthEnabled: () => true,
        getLocalAuthService: () => ({
          sessionFromRequest: req => ({
            user: { id: req.userId || 'usr_owner_g', role: req.role || 'owner', name: 'Owner' },
            session: { id: 'ses_1', userId: req.userId || 'usr_owner_g', expiresAt: new Date(now + 86400000).toISOString() }
          })
        })
      });
      app = express();
      app.use(express.json());
      app.use((req, _res, next) => {
        req.tPaths = { notesDir, terrariumId: 'primary', workspaceKey: 'primary' };
        req.userId = 'usr_owner_g';
        req.role = 'owner';
        next();
      });
      app.use(createKeeperAiRouter({ service: keeperAiService }));
    });

    test('legacy prompt and validation receipts report contract_changed and require retest', async () => {
      const stateStore = fixture.createMockStateStore
        ? fixture.createMockStateStore()
        : require('../lib/keeper-ai/state-store').createStateStore({ notesDir, clock: () => new Date(now) });

      // Seed old v2 receipt
      stateStore.mutateState(s => {
        s.key = 'AIzaSyD-dummy-key-for-test';
        s.key_revision = 'rev-1';
        s.model = 'gemini-4-argon';
        s.model_name = 'Gemini 4 Argon';
        s.validated_key_revision = 'rev-1';
        s.validated_model = 'gemini-4-argon';
        s.validated_contract = 'keeper-ai-turn-v2:keeper-ai-response-v2';
        s.enabled = true;
      });

      let res = await request(app).get('/api/keeper-ai/status');
      expect(res.status).toBe(200);
      expect(res.body.validation_state).toBe('contract_changed');
      expect(res.body.validated).toBe(false);
      expect(res.body.enabled).toBe(false);

      // Seed the previous validator contract; the new citation boundary requires an Owner retest.
      stateStore.mutateState(s => {
        s.validated_contract = 'keeper-ai-validation-v3';
        s.enabled = true;
      });

      res = await request(app).get('/api/keeper-ai/status');
      expect(res.status).toBe(200);
      expect(res.body.validation_state).toBe('contract_changed');
      expect(res.body.validated).toBe(false);
      expect(res.body.enabled).toBe(false);
    });

    test('retesting validates with VALIDATION_CONTRACT_VERSION and survives restart', async () => {
      await keeperAiService.setKey({ req: ownerReq, body: { key: 'AIzaSyD-new-key-12345', consent: true } });
      now += 35000;

      mockFetch.mockResolvedValueOnce(makeMockResponse(fixture.createStandardCatalogResponse(['gemini-4-argon'])));
      await keeperAiService.listModels({ req: ownerReq });
      await keeperAiService.updateSettings({ req: ownerReq, body: { model: 'gemini-4-argon' } });
      now += 35000;

      mockFetch
        .mockResolvedValueOnce(makeMockResponse({ totalTokens: 100 }))
        .mockResolvedValueOnce(makeMockResponse(candidateEnvelope(baseReportResponse({
          answer: 'Configured target temperature is 24C to 28C.',
          findings: [{ title: 'Targets', detail: 'Configured daytime minimum 24C and maximum 28C.', evidence_ids: ['ev_targets_1'], review_order: 'Review first', confidence: 'High' }],
          missing_limited_evidence: [], manual_questions_checks: [], approved_source_views: ['ev_targets_1']
        }))));

      const testRes = await keeperAiService.runTest({ req: ownerReq });
      expect(testRes.success).toBe(true);

      const statusRes = await keeperAiService.getStatus({ req: ownerReq });
      expect(statusRes.validation_state).toBe('validated');
      expect(statusRes.validated).toBe(true);

      // Receipts are stamped with the compatibility contract, never the editorial prompt
      // version, so a prompt-only edit cannot invalidate a tested setup.
      const stateStore = require('../lib/keeper-ai/state-store').createStateStore({ notesDir, clock: () => new Date(now) });
      const saved = stateStore.readState();
      expect(saved.validated_contract).toBe(VALIDATION_CONTRACT_VERSION);
      expect(saved.validated_contract).not.toContain('keeper-ai-turn-');
      expect(stateStore.isEffectivelyValidated({ ...saved, validated_contract: VALIDATION_CONTRACT_VERSION })).toBe(true);
    });

    test('switching model A -> B -> A clears validation and requires fresh test', async () => {
      await keeperAiService.setKey({ req: ownerReq, body: { key: 'AIzaSyD-model-switch-key', consent: true } });
      now += 35000;
      mockFetch.mockResolvedValueOnce(makeMockResponse(fixture.createStandardCatalogResponse(['gemini-4-argon', 'gemini-2.5-flash'])));
      await keeperAiService.listModels({ req: ownerReq });
      await keeperAiService.updateSettings({ req: ownerReq, body: { model: 'gemini-4-argon' } });
      now += 35000;

      mockFetch
        .mockResolvedValueOnce(makeMockResponse({ totalTokens: 100 }))
        .mockResolvedValueOnce(makeMockResponse(candidateEnvelope(baseReportResponse({
          answer: 'Target 24C to 28C.',
          findings: [{ title: 'T', detail: '24C to 28C.', evidence_ids: ['ev_targets_1'], review_order: 'Context', confidence: 'High' }],
          missing_limited_evidence: [], manual_questions_checks: [], approved_source_views: ['ev_targets_1']
        }))));
      await keeperAiService.runTest({ req: ownerReq });

      let status = await keeperAiService.getStatus({ req: ownerReq });
      expect(status.validated).toBe(true);

      // Switch to model B
      await keeperAiService.updateSettings({ req: ownerReq, body: { model: 'gemini-2.5-flash' } });
      status = await keeperAiService.getStatus({ req: ownerReq });
      expect(status.validated).toBe(false);
      expect(status.validation_state).toBe('model_changed');

      // Switch back to model A: MUST NOT resurrect previous receipt
      await keeperAiService.updateSettings({ req: ownerReq, body: { model: 'gemini-4-argon' } });
      status = await keeperAiService.getStatus({ req: ownerReq });
      expect(status.validated).toBe(false);
      expect(status.validation_state).toBe('model_changed');
    });
  });

  describe('5. Seeded Randomized Producer Compatibility Cases', () => {
    test('seeded synthetic producer reports extract, render, and validate reliably', () => {
      // Deterministic LCG: reproducible without depending on Math.random ordering.
      let seed = 20261021;
      const next = () => {
        seed = (seed * 1664525 + 1013904223) >>> 0;
        return seed / 0x100000000;
      };
      for (let run = 0; run < 8; run++) {
        const randTempMean = Number((22.0 + next() * 8.0).toFixed(2));
        const randTempMin = Number((randTempMean - 2.0).toFixed(2));
        const randTempMax = Number((randTempMean + 2.5).toFixed(2));
        const randHumidity = Number((50.0 + next() * 30.0).toFixed(1));
        const randCadence = [5, 10, 15, 30, 60][run % 5];
        const randGapHours = run + 1;
        const randLengthMm = Number((120.0 + run * 10.5).toFixed(1));
        const randDelta = Number((0.5 + run * 0.4).toFixed(2));

        const syntheticReport = {
          contract_version: 'keeper-report-v1',
          scope: { id: `synthetic_terra_${run}`, name: `Terra ${run}` },
          period: { startDate: '2026-10-01', endDate: '2026-10-08', timezone: 'UTC' },
          temperature_unit: 'c',
          sections: [
            { key: 'targets', label: 'Targets', state: 'included', records: [{ temperature_day: { min_c: randTempMin, max_c: randTempMax } }] },
            { key: 'lengths', label: 'Lengths', state: 'included', records: [{ millimetres: String(randLengthMm), date: '2026-10-05' }] }
          ],
          telemetry: {
            summary: {
              windows: [
                {
                  window: { id: 'selected_period', mode: 'selected_period' },
                  probes: [
                    {
                      series_id: `probe_${run}`,
                      name: `Probe ${run}`,
                      metrics: {
                        temp_c: {
                          sample_count: 500,
                          sample_stats: { mean: randTempMean, min: randTempMin, max: randTempMax },
                          cadence: { cadence_minutes: randCadence },
                          duration: { duration_hours: 168, internal_gaps: { count: 1, total_hours: randGapHours } }
                        },
                        humidity_pct: {
                          sample_count: 500,
                          sample_stats: { mean: randHumidity }
                        }
                      }
                    }
                  ]
                }
              ]
            }
          },
          changes: {
            climate: {
              status: 'available',
              comparisons: [
                {
                  series_id: `probe_${run}`,
                  name: `Probe ${run}`,
                  metric: 'temp_c',
                  status: 'available',
                  continuity: 'continuous',
                  delta: randDelta,
                  from: { date: '2026-10-01', value: randTempMin },
                  to: { date: '2026-10-08', value: randTempMax }
                }
              ]
            }
          }
        };

        const projection = buildReportProjection({ report: syntheticReport, savedAt: '2026-10-08T12:00:00Z' });
        const em = projection.evidenceMap;
        const validIds = new Set(em.keys());

        // Find telemetry fact and length fact
        const teleFact = [...em.values()].find(f => f.value?.type === 'metric_summary' && f.value.metric === 'temp_c');
        const lengthFact = [...em.values()].find(f => f.value && typeof f.value === 'object' && Object.hasOwn(f.value, 'millimetres'));
        expect(teleFact).toBeDefined();
        expect(lengthFact).toBeDefined();

        const meanTok = extractScalarInventory(teleFact.id, teleFact.value).inventory.find(i => i.path === 'sample_stats.mean').token;
        const lengthTok = extractScalarInventory(lengthFact.id, lengthFact.value).inventory.find(i => i.path === 'millimetres').token;

        const responsePayload = {
          answer: `The sensor named "Probe ${run}" recorded mean of ${meanTok} and resident length was ${lengthTok}.`,
          evidence_backed_findings: [
            {
              title: 'Telemetry observation',
              detail: `The sensor named "Probe ${run}" recorded mean of ${meanTok}.`,
              evidence_ids: [teleFact.id],
              review_order: 'Review first',
              confidence: 'High'
            },
            {
              title: 'Resident growth',
              detail: `Length measured at ${lengthTok}.`,
              evidence_ids: [lengthFact.id],
              review_order: 'Context',
              confidence: 'Medium'
            }
          ],
          missing_limited_evidence: [],
          manual_questions_checks: [],
          approved_source_views: [teleFact.id, lengthFact.id]
        };

        const validated = validateModelResponse(responsePayload, validIds, { evidenceMap: em });
        expect(validated.answer).toContain(`${randTempMean}C`);
        expect(validated.answer).toContain(`${randLengthMm}mm`);
        expect(validated.answer).not.toContain('{{q:');

        // Negative test on tampered value: claiming wrong sign
        const tamperedPayload = {
          ...responsePayload,
          answer: `Mean temperature was -${randTempMean}C.`
        };
        expect(() => validateModelResponse(tamperedPayload, validIds, { evidenceMap: em })).toThrow(
          'asserts invented numeric stat'
        );
      }
    });
  });

  describe('5e. Assembled countTokens request and input cap', () => {
    let app;
    let keeperAiService;
    let mockFetch;
    let now;

    beforeEach(async () => {
      now = 1760529600000;
      mockFetch = jest.fn();
      const notesDir = fixture.authDir.replace(/\/auth$/, '');
      const report = denseHourlyReport();
      report.scope = { ...report.scope, id: 'primary' };
      const savedAt = '2026-01-08T00:00:00Z';
      keeperAiService = createKeeperAiService({
        notesDir,
        diagnosticService: { getLatestReport: async () => ({ status: 'saved', saved_at: savedAt, report }) },
        fetch: mockFetch,
        clock: () => now,
        localAuthEnabled: () => true,
        getLocalAuthService: () => ({
          sessionFromRequest: req => ({
            user: { id: req.userId || 'usr_owner_g', role: req.role || 'owner', name: 'Owner' },
            session: { id: 'ses_e', userId: req.userId || 'usr_owner_g', expiresAt: new Date(now + 86400000).toISOString() }
          })
        })
      });
      app = express();
      app.use(express.json());
      app.use((req, _res, next) => {
        req.tPaths = { notesDir, terrariumId: 'primary', workspaceKey: 'primary' };
        req.userId = 'usr_owner_g';
        req.role = 'owner';
        next();
      });
      app.use(createKeeperAiRouter({ service: keeperAiService }));

      await keeperAiService.setKey({ req: ownerReq, body: { key: 'AIzaSyD-count-key-12345', consent: true } });
      now += 35000;
      mockFetch.mockResolvedValueOnce(makeMockResponse(fixture.createStandardCatalogResponse(['gemini-4-argon'])));
      await keeperAiService.listModels({ req: ownerReq });
      await keeperAiService.updateSettings({ req: ownerReq, body: { model: 'gemini-4-argon', daily_limit: 100 } });
      now += 35000;
      mockFetch
        .mockResolvedValueOnce(makeMockResponse({ totalTokens: 100 }))
        .mockResolvedValueOnce(makeMockResponse(candidateEnvelope(baseReportResponse({
          answer: 'Target 24C to 28C.',
          findings: [{ title: 'T', detail: '24C to 28C.', evidence_ids: ['ev_targets_1'], review_order: 'Context', confidence: 'High' }],
          missing_limited_evidence: [], manual_questions_checks: [], approved_source_views: ['ev_targets_1']
        }))));
      await keeperAiService.runTest({ req: ownerReq });
      await keeperAiService.updateSettings({ req: ownerReq, body: { enabled: true } });
      mockFetch.mockReset();
    });

    const prepare = async () => {
      now += 35000;
      return keeperAiService.prepareReview({ req: keeperReq, body: { saved_at: '2026-01-08T00:00:00Z', question: 'Find patterns.', include_notes: false } });
    };

    test('the assembled countTokens body carries the annotated projection and pinned-id schema', async () => {
      const prepared = await prepare();
      mockFetch
        .mockResolvedValueOnce(makeMockResponse({ totalTokens: 900 }))
        .mockResolvedValueOnce(makeMockResponse(candidateEnvelope(baseReportResponse({
          answer: 'Recorded target range is 24C to 28C.',
          findings: [{ title: 'Targets', detail: 'Recorded target range is 24C to 28C.', evidence_ids: ['ev_targets_1'], review_order: 'Context', confidence: 'High' }],
          missing_limited_evidence: [], manual_questions_checks: [], approved_source_views: ['ev_targets_1']
        }))));
      await keeperAiService.turnReview({ req: keeperReq, reviewId: prepared.review_id, body: { question: 'Find patterns.', consent: true } });

      const countCall = mockFetch.mock.calls.find(([url]) => String(url).includes(':countTokens'));
      expect(countCall).toBeDefined();
      const body = JSON.parse(countCall[1].body);
      const promptText = body.generateContentRequest.contents[0].parts[0].text;
      // The exact annotated provider projection is what gets counted -- no local token guessing.
      expect(promptText).toContain('"mean":"24.13C@');
      expect(promptText).toContain('"sample_count":"');
      const projectionPart = promptText.split('\nQuestion:')[0];
      expect(Buffer.byteLength(projectionPart, 'utf8')).toBeLessThanOrEqual(32000);
      const schema = body.generateContentRequest.generationConfig.responseFormat.text.schema;
      const enumIds = schema.properties.evidence_backed_findings.items.properties.evidence_ids.items.enum;
      expect(enumIds.every(id => prepared.manifest && typeof id === 'string')).toBe(true);
      expect(JSON.stringify(enumIds)).not.toContain('ev_notes_1');
      expect(Buffer.byteLength(countCall[1].body, 'utf8')).toBeGreaterThan(0);
    });

    test('an assembled request over the input-token cap fails closed before generation', async () => {
      const prepared = await prepare();
      // The dense-fixture model advertises 1,000,000 input tokens; one over it fails closed.
      mockFetch.mockResolvedValueOnce(makeMockResponse({ totalTokens: 1000001 }));
      await expect(keeperAiService.turnReview({
        req: keeperReq, reviewId: prepared.review_id, body: { question: 'Find patterns.', consent: true }
      })).rejects.toMatchObject({ code: ERROR_CODES.INPUT_TOKEN_LIMIT_EXCEEDED });
      expect(mockFetch.mock.calls.some(([url]) => String(url).includes(':generateContent'))).toBe(false);
    });
  });

  describe('5c. Version identity is singular and independent of editorial prompt edits', () => {
    test('prompt and validator compatibility versions come from constants', () => {
      expect(PROMPT_VERSION).toBe('keeper-ai-turn-v6');
      expect(VALIDATION_CONTRACT_VERSION).toBe('keeper-ai-validation-v4');
      expect(INVENTORY_VERSION).toBe('keeper-inventory-v1');

      // The modules re-export the same single definition rather than declaring their own.
      const inventoryModule = require('../lib/keeper-ai/scalar-inventory');
      const constantsModule = require('../lib/keeper-ai/constants');
      expect(inventoryModule.INVENTORY_VERSION).toBe(constantsModule.INVENTORY_VERSION);
    });

    test('duplicate declared version literals are absent outside constants', () => {
      const fs = require('fs');
      const path = require('path');
      const root = path.join(__dirname, '..', 'lib', 'keeper-ai');
      const offenders = [];
      for (const file of fs.readdirSync(root)) {
        if (!file.endsWith('.js') || file === 'constants.js') continue;
        const src = fs.readFileSync(path.join(root, file), 'utf8');
        if (/['"]keeper-ai-validation-v\d+['"]/.test(src) || /['"]keeper-inventory-v\d+['"]/.test(src)) offenders.push(file);
      }
      expect(offenders).toEqual([]);
    });
  });

  describe('6. Helper branch coverage', () => {
    test('covers safety-quantity citedPool and verifyText branches', () => {
      const map = new Map();
      map.set('ev_plain', { value: { temp_c: 24, humidity_pct: 55 } });
      const pool = require('../lib/keeper-ai/safety-quantity').citedPool(['ev_plain'], map);
      expect(pool.numbers.has(24)).toBe(true);
      expect(pool.units.get('c').has(24)).toBe(true);

      // verifyNumericFacts with finding and evidenceMap
      expect(() => verifyNumericFacts({ title: 'Heading', detail: 'Recorded 24C in range.', evidence_ids: ['ev_plain'] }, map)).not.toThrow();

      // verifyAllProse with null views and empty sections
      expect(() => verifyAllProse({ approved_source_views: [], evidence_backed_findings: [], answer: '' }, null)).not.toThrow();

      // extractNumbers helper
      expect(extractNumbers('Recorded 25.5C and 60% RH')).toEqual([25.5, 60]);
    });

    test('covers malformed-marker and renderTokensInText edge cases', () => {
      // null or non-string text
      expect(assertNoMalformedMarkers(null)).toBeUndefined();
      expect(renderTokensInText(null)).toBeNull();
      expect(renderTokensInText('')).toBe('');

      // text without tokens passes through verbatim
      expect(renderTokensInText('Plain text without tokens.')).toBe('Plain text without tokens.');

      // canonicalUnit celsius and fahrenheit branches via public extractScalarInventory API
      expect(extractScalarInventory('ev_c', { value: 25, unit: 'degrees celsius' }).inventory[0].unit).toBe('c');
      expect(extractScalarInventory('ev_f', { value: 98.6, unit: 'degrees fahrenheit' }).inventory[0].unit).toBe('f');

      // buildPoolFromInventory with diverse identities, clocks, and empty items
      const poolMixed = buildPoolFromInventory([
        { kind: 'clock', value: '14:30' },
        { kind: 'other', value: 'ignored' }
      ], [null, '', '   ', ' Valid Named Sensor ']);
      expect(poolMixed.clocks.has('14:30')).toBe(true);
      expect(poolMixed.names.has('Valid Named Sensor')).toBe(true);

      // validateAndRenderTokens with base response
      const resMinimal = validateAndRenderTokens(baseReportResponse({ answer: 'Minimal answer', findings: [] }), new Set(), new Map());
      expect(resMinimal.answer).toBe('Minimal answer');
      expect(resMinimal.evidence_backed_findings).toEqual([]);

      // Hourly profile with humidity_pct
      const { inventory: invHumHourly } = extractScalarInventory('ev_h', {
        type: 'local_hourly_profile',
        metric: 'humidity_pct',
        profile: { bins: [{ label: '12:00', mean: 65 }] }
      });
      expect(invHumHourly[0].literal).toBe('65% RH');

      // A lone brace with no valid reference fails closed without stripping content.
      expect(() => assertNoMalformedMarkers('A { marker')).toThrow('Malformed reference token');
      expect(() => assertNoMalformedMarkers('q:e1:1}}')).toThrow('Malformed reference token');

      // Adjacent references and decimal suffixes are rejected at the boundary layer directly.
      const boundaryMap = new Map([['ev_1', { value: { metric: 'temp_c', sample_stats: { mean: 24.5 } } }]]);
      expect(() => renderTokensInText('Mean {{q:ev_1:1}}{{q:ev_1:1}}.', new Set(['ev_1']), boundaryMap, new Set(['ev_1'])))
        .toThrow('asserts invented numeric stat');
      expect(() => renderTokensInText('Mean {{q:ev_1:1}}.5', new Set(['ev_1']), boundaryMap, new Set(['ev_1'])))
        .toThrow('asserts invented numeric stat (.5)');

      // A token-bearing hourly attempt with trailing prose is not the closed clause.
      const hourlyMap = new Map([['ev_h2', { value: { type: 'local_hourly_profile', metric: 'temp_c',
        profile: { bins: [{ label: '12:00', mean: 24.13 }] } } }]]);
      const hourlyTok = extractScalarInventory('ev_h2', hourlyMap.get('ev_h2').value).inventory[0].token;
      expect(() => renderTokensInText(`The recorded mean at 12:00 is ${hourlyTok} with prose.`,
        new Set(['ev_h2']), hourlyMap, new Set(['ev_h2'])))
        .toThrow('asserts unsupported schedule time');

      // Numeric strings, non-finite numbers and a token at index 0 exercise remaining branches.
      const numericString = extractScalarInventory('ev_ns', { metric: 'temp_c', sample_stats: { mean: '24.5' } });
      expect(numericString.inventory[0]).toMatchObject({ value: 24.5, unit: 'c', literal: '24.5C' });
      expect(extractScalarInventory('ev_nan', { metric: 'temp_c', sample_stats: { mean: Number.NaN } }).inventory).toHaveLength(0);
      const leading = new Map([['ev_1', { value: { metric: 'temp_c', sample_stats: { mean: 24.5 } } }]]);
      expect(renderTokensInText('{{q:ev_1:1}} at start.', new Set(['ev_1']), leading, new Set(['ev_1'])))
        .toBe('24.5C at start.');

      // Alias statistic words in the closed hourly clause are canonicalised before matching.
      const hourlyAlias = new Map([['ev_ha', { value: { type: 'local_hourly_profile', metric: 'temp_c',
        profile: { bins: [{ label: '09:00', min: 22.05 }] } } }]]);
      const aliasTok = extractScalarInventory('ev_ha', hourlyAlias.get('ev_ha').value).inventory[0].token;
      expect(renderTokensInText(`The recorded minimum at 09:00 is ${aliasTok}.`, new Set(['ev_ha']), hourlyAlias, new Set(['ev_ha'])))
        .toBe('The recorded minimum at 09:00 is 22.05C.');
      const hourlyMax = new Map([['ev_hm', { value: { type: 'local_hourly_profile', metric: 'temp_c',
        profile: { bins: [{ label: '10:00', max: 26.31 }] } } }]]);
      const maxTok = extractScalarInventory('ev_hm', hourlyMax.get('ev_hm').value).inventory[0].token;
      expect(renderTokensInText(`The recorded maximum at 10:00 is ${maxTok}.`, new Set(['ev_hm']), hourlyMax, new Set(['ev_hm'])))
        .toBe('The recorded maximum at 10:00 is 26.31C.');

      // Legacy callers that already carry an inventory still resolve through citedPool.
      const carried = extractScalarInventory('ev_carry', { metric: 'temp_c', sample_stats: { mean: 30 } });
      const carriedPool = require('../lib/keeper-ai/safety-quantity').citedPool(['ev_carry'], new Map([['ev_carry', {
        value: { metric: 'temp_c', sample_stats: { mean: 30 } }, inventory: carried.inventory, identities: [...carried.identities] }]]));
      expect(carriedPool.numbers.has(30)).toBe(true);
      expect(carriedPool.units.get('c').has(30)).toBe(true);
      // renderTokensInText also accepts a pre-carried inventory on the fact.
      const carriedRender = new Map([['ev_carry2', {
        value: { metric: 'temp_c', sample_stats: { mean: 31 } }, inventory: extractScalarInventory('ev_carry2', { metric: 'temp_c', sample_stats: { mean: 31 } }).inventory }]]);
      expect(renderTokensInText('Mean {{q:ev_carry2:1}}.', new Set(['ev_carry2']), carriedRender, new Set(['ev_carry2'])))
        .toBe('Mean 31C.');

      // renderTokensInText when validEvidenceIdsSet is null or allowedIds is null
      expect(() => renderTokensInText('Value is {{q:ev_1:1}}.', null, new Map([['ev_1', { value: 24 }]]), null))
        .toThrow('is not in pinned evidence set');
      expect(() => renderTokensInText('Value is {{q:ev_1:1}}.', null, new Map([['ev_1', { value: 24 }]]), new Set(['ev_1'])))
        .toThrow('not cited in findings or approved_source_views');

      // renderTokensInText resolving fact without precomputed inventory
      const mapNoInv = new Map([['ev_dyn', { value: { temp_c: 24 } }]]);
      const out = renderTokensInText('Temp {{q:ev_dyn:1}}.', new Set(['ev_dyn']), mapNoInv, new Set(['ev_dyn']));
      expect(out).toBe('Temp 24C.');

      // safety-quantity citedPool with null map, raw fact without .value property
      const { citedPool } = require('../lib/keeper-ai/safety-quantity');
      expect(citedPool(['ev_any'], null).numbers.size).toBe(0);
      const poolRaw = citedPool(['ev_raw'], new Map([['ev_raw', { temp_c: 26 }]]));
      expect(poolRaw.numbers.has(26)).toBe(true);

      // extractScalarInventory on raw scalar number without path
      const { inventory: invRaw } = extractScalarInventory('ev_single', 42);
      expect(invRaw.length).toBe(0);
    });
  });
});
