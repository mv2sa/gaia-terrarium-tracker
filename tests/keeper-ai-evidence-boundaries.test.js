'use strict';

const { buildReportProjection } = require('../lib/keeper-ai/report-projection');
const { validateModelResponse } = require('../lib/keeper-ai/safety-validator');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createKeeperAiService } = require('../lib/services/keeper-ai');
const { createOpenAiClient } = require('../lib/keeper-ai/openai-client');
const { createSampleCareResponse } = require('./helpers/keeper-ai-care-fixture');
const {
  extractNumbers,
  extractSignedNumbers,
  verifyNumericFacts,
  verifyAnswerNumericClaims,
  extractTrustedNumbersFromValue,
  checkMedicalAndDirectives
} = require('../lib/keeper-ai/safety-rules');
const {
  deepFreeze,
  deepCloneJsonSafe,
  formatTargetRange,
  formatTargetRecord,
  formatRecordValue,
  extractRecordDate,
  compactSectionRecords,
  sanitizeRecordForFact
} = require('../lib/keeper-ai/projection-helpers');

describe('provider HTTP report evidence boundaries', () => {
  test.each(['google', 'openai'])('%s sends the pinned opt-in projection and committed follow-up history', async provider => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'keeper-boundary-'));
    let now = Date.UTC(2026, 10, 16);
    const savedAt = new Date(now).toISOString();
    const model = provider === 'google' ? 'gemini-4-argon' : 'gpt-5.4-mini';
    const modelName = provider === 'google' ? 'Gemini 4 Argon' : 'GPT-5.4 Mini';
    const residentOrigin = 'Synthetic captive origin';
    const report = { scope: { id: 'primary', name: 'Synthetic enclosure', kind: 'enclosure' },
      period: { startDate: '2026-11-15', endDate: '2026-11-16', timezone: 'UTC' },
      temperature_unit: 'c', sections: [
        { key: 'targets', label: 'Configured targets', state: 'included', records: [{
          temperature_day: { min_c: 24, max_c: 28 }, photo: 'Synthetic photo attachment',
          path: '/fixture/never-send-path', api_key: 'synthetic-embedded-key'
        }] },
        { key: 'notes', label: 'Caretaker notes', state: 'included', records: [{ notes: 'Synthetic opt-in note' }] },
        { key: 'residents', label: 'Residents', state: 'included', records: [{ origin: residentOrigin }] },
        // Matches profileSectionRecords in lib/report-model.js:94-101.
        { key: 'profiles', label: 'Care profiles', state: 'included', records: [
          { care_sheet: 'Synthetic saved care sheet' },
          { general_instructions: 'Synthetic general instructions contact synthetic@example.com' }
        ] }
      ] };
    const answer = { answer: 'The configured targets are available for review.',
      evidence_backed_findings: [{ title: 'Targets', detail: 'The target is configured.',
        evidence_ids: ['ev_targets_1'], review_order: 'Context', confidence: 'Medium' }],
      missing_limited_evidence: ['Other conditions are not represented.'],
      manual_questions_checks: ['Inspect the saved report.'], approved_source_views: ['ev_targets_1'] };
    const calls = [];
    const response = body => new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } });
    const fetch = jest.fn(async (url, init) => {
      const body = init.body ? JSON.parse(init.body) : null;
      calls.push({ url, body, method: init.method, headers: new Headers(init.headers) });
      if (url.endsWith('/v1/models')) return response({ data: [{ id: model }] });
      if (url.includes('/v1beta/models?')) return response({ models: [{ name: `models/${model}`, displayName: modelName,
        supportedGenerationMethods: ['generateContent', 'countTokens'], inputTokenLimit: 1000000, outputTokenLimit: 32768 }] });
      if (url.includes(':countTokens')) return response({ totalTokens: 100 });
      if (url.endsWith('/input_tokens')) return response({ input_tokens: 100 });
      if (provider === 'google') {
        if (body.tools) return response(createSampleCareResponse());
        return response({ candidates: [{ finishReason: 'STOP', content: { parts: [{ text: JSON.stringify(answer) }] } }],
          usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 20, thoughtsTokenCount: 0 } });
      }
      if (body.tools) return response({ status: 'completed', output: [
        { type: 'web_search_call', status: 'completed' },
        { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Care guidance.',
          annotations: [{ type: 'url_citation', start_index: 0, end_index: 14, url: 'https://example.org/care' }] }] }
      ], usage: { input_tokens: 100, output_tokens: 20 } });
      return response({ status: 'completed', output: [{ type: 'message', role: 'assistant',
        content: [{ type: 'output_text', text: JSON.stringify(answer) }] }], usage: { input_tokens: 100, output_tokens: 20 } });
    });
    try {
      const owner = { id: 'owner-boundary', role: 'owner' };
      const req = { auth: { user: owner }, query: { terrarium: 'primary' }, tPaths: { terrariumId: 'primary' } };
      const service = createKeeperAiService({ notesDir: root, fs, path, clock: () => now, fetch,
        openaiClient: createOpenAiClient({ fetch }), localAuthEnabled: () => true,
        getLocalAuthService: () => ({ sessionFromRequest: () => ({ user: owner,
          session: { id: 'session-boundary', userId: owner.id, expiresAt: new Date(now + 60000) } }) }),
        diagnosticService: { getLatestReport: async () => ({ status: 'saved', saved_at: savedAt, report }) } });
      const selected = { provider };
      service.setKey({ req, body: { ...selected, key: 'synthetic-provider-key', consent: true } });
      expect(calls).toHaveLength(0);
      await service.listModels({ req, body: selected });
      expect(calls[0]).toMatchObject({ method: 'GET', body: null });
      expect(calls[0].headers.get(provider === 'google' ? 'x-goog-api-key' : 'authorization'))
        .toBe(provider === 'google' ? 'synthetic-provider-key' : 'Bearer synthetic-provider-key');
      now += 35000;
      service.updateSettings({ req, body: selected });
      service.updateSettings({ req, body: { ...selected, model } });
      await service.runTest({ req, body: selected });
      const synthetic = calls.filter(call => call.body && (call.url.includes(':generateContent') || call.url.endsWith('/v1/responses'))).at(-1);
      expect(JSON.stringify(synthetic.body)).toContain('ENCLOSURE SNAPSHOT: Synthetic test');
      expect(JSON.stringify(synthetic.body)).not.toContain('Synthetic opt-in note');
      const callsBeforeEnable = calls.length;
      await expect(service.testCare({ req, body: selected })).rejects.toMatchObject({ code: 'KEEPER_AI_DISABLED' });
      expect(calls).toHaveLength(callsBeforeEnable);
      service.updateSettings({ req, body: { ...selected, enabled: true } });
      now += 35000;
      await service.testCare({ req, body: selected });
      const care = calls.filter(call => call.body && (call.url.includes(':generateContent') || call.url.endsWith('/v1/responses'))).at(-1);
      expect(JSON.stringify(care.body)).toContain('Species: Pogona vitticeps');
      expect(JSON.stringify(care.body)).not.toContain('Synthetic opt-in note');
      const question = 'Review the configured targets.';
      const followup = 'What else is recorded?';
      const freeText = ['Synthetic opt-in note', 'Synthetic saved care sheet', 'Synthetic general instructions'];
      const wireText = call => JSON.stringify(provider === 'google'
        ? (call.body.generateContentRequest?.contents ?? call.body.contents) : call.body.input);
      const beforePrepare = calls.length;
      const defaultNotes = await service.prepareReview({ req, body: { saved_at: savedAt, question } });
      expect(calls).toHaveLength(beforePrepare);
      await expect(service.turnReview({ req, reviewId: defaultNotes.review_id, body: { question } }))
        .rejects.toMatchObject({ code: 'CONSENT_REQUIRED' });
      expect(calls).toHaveLength(beforePrepare);
      now += 35000;
      await service.turnReview({ req, reviewId: defaultNotes.review_id, body: { question, consent: true } });
      const defaultCalls = calls.slice(beforePrepare);
      expect(defaultCalls).toHaveLength(2);
      for (const call of defaultCalls) {
        for (const text of freeText) expect(wireText(call)).not.toContain(text);
        expect(wireText(call)).toContain(residentOrigin);
      }
      const projection = buildReportProjection({ report, savedAt, includeNotes: true, model: { id: model, name: modelName } });
      const prepared = await service.prepareReview({ req, body: { saved_at: savedAt, question, include_notes: true } });
      expect(projection.projectionText).toContain('Synthetic opt-in note');
      expect(projection.evidenceMap.get('ev_profiles_1').value.care_sheet)
        .toEqual({ untrusted: true, text: 'Synthetic saved care sheet' });
      expect(projection.evidenceMap.get('ev_profiles_2').value.general_instructions)
        .toEqual({ untrusted: true, text: 'Synthetic general instructions contact [redacted-email]' });
      const beforeOptInTurn = calls.length;
      now += 35000;
      const initial = await service.turnReview({ req, reviewId: prepared.review_id, body: { question, consent: true } });
      now += 35000;
      await service.turnReview({ req, reviewId: prepared.review_id, body: { question: followup, consent: true } });
      const optedInCalls = calls.slice(beforeOptInTurn);
      expect(optedInCalls).toHaveLength(4);
      for (const call of optedInCalls) {
        for (const text of freeText) expect(wireText(call)).toContain(text);
        expect(wireText(call)).toContain(residentOrigin);
        expect(wireText(call)).toContain('[redacted-email]');
        expect(wireText(call)).not.toContain('synthetic@example.com');
      }
      const generations = calls.filter(call => call.body && !call.body.tools &&
        (call.url.includes(':generateContent') || call.url.endsWith('/v1/responses')));
      const [first, second] = generations.slice(-2).map(call => call.body);
      const asTurns = body => provider === 'google'
        ? body.contents.map(item => ({ role: item.role, text: item.parts[0].text }))
        : body.input.map(item => ({ role: item.role === 'assistant' ? 'model' : item.role, text: item.content }));
      const firstText = `${projection.projectionText}\nQuestion: ${question}`;
      expect(asTurns(first)).toEqual([{ role: 'user', text: firstText }]);
      expect(asTurns(second)).toEqual([{ role: 'user', text: firstText },
        { role: 'model', text: JSON.stringify(initial.response) }, { role: 'user', text: followup }]);
      expect(first.store).toBe(false);
      expect(second.store).toBe(false);
      const allBodies = JSON.stringify(calls.map(call => call.body));
      for (const excluded of ['Synthetic photo attachment', '/fixture/never-send-path', 'synthetic-embedded-key', 'synthetic-provider-key']) {
        expect(allBodies).not.toContain(excluded);
      }
      expect(calls.every(call => call.url.includes(provider === 'google' ? 'googleapis.com' : 'api.openai.com'))).toBe(true);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('Keeper AI Evidence Boundaries & Exhaustive Branch Coverage', () => {
  describe('Safety rules numeric extraction and verification boundaries', () => {
    test('extractNumbers and extractSignedNumbers edge inputs', () => {
      expect(extractNumbers(null)).toEqual([]);
      expect(extractNumbers(12345)).toEqual([]);
      expect(extractNumbers('no numbers here')).toEqual([]);
      expect(extractNumbers('26C, 45.2g, 70%')).toEqual([26, 45.2, 70]);
      // Number overflow to Infinity covers line 108 false branch of Number.isFinite
      expect(extractSignedNumbers('1' + '0'.repeat(400))).toEqual([]);
    });

    test('extractTrustedNumbersFromValue handles primitives, arrays, circular objects, and ignores notes', () => {
      const sSet = new Set();
      extractTrustedNumbersFromValue(null, sSet);
      extractTrustedNumbersFromValue(undefined, sSet);
      extractTrustedNumbersFromValue('plain-string', sSet);
      extractTrustedNumbersFromValue(42, sSet);
      expect(sSet.has(42)).toBe(false);

      // Array coverage (lines 138-141)
      extractTrustedNumbersFromValue([55, 65, { temp_c: 24 }], sSet);
      expect(sSet.has(55)).toBe(false);
      expect(sSet.has(65)).toBe(false);
      expect(sSet.has(24)).toBe(true);

      const circularTargetObj = { mean: 25 };
      circularTargetObj.self = circularTargetObj;
      extractTrustedNumbersFromValue(circularTargetObj, sSet);
      expect(sSet.has(25)).toBe(true);

      // Note keys are ignored, nested trusted keys are extracted
      // Notice: date strings are NOT parsed into trusted measurement numbers (numeric date guard)
      extractTrustedNumbersFromValue({
        keeper_note: 100,
        observation_date: '2026-10-15',
        not_date: 'abc',
        nested: { mean: 30 }
      }, sSet);
      expect(sSet.has(30)).toBe(true);
      expect(sSet.has(100)).toBe(false);
    });

    test('verifyNumericFacts and verifyAnswerNumericClaims boundary cases', () => {
      // Missing or non-map evidenceMap
      expect(() => verifyNumericFacts({ title: 't', detail: 'd', evidence_ids: [] }, null)).not.toThrow();
      expect(() => verifyNumericFacts({ title: 't', detail: 'd', evidence_ids: [] }, {})).not.toThrow();

      // Citing ID not found in map
      const mapWithMissing = new Map();
      expect(() => verifyNumericFacts({
        title: 'Missing check',
        detail: 'Observing climate condition.',
        evidence_ids: ['ev_nonexistent']
      }, mapWithMissing)).not.toThrow();

      // Evidence with object value and null label
      const mapWithObj = new Map();
      mapWithObj.set('ev_obj_1', {
        id: 'ev_obj_1',
        label: null,
        value: { temp_c: 25.5, max_c: 28 },
        section: 'Telemetry'
      });

      expect(() => verifyNumericFacts({
        title: 'Thermal finding',
        detail: 'Observed 28C.',
        evidence_ids: ['ev_obj_1']
      }, mapWithObj)).not.toThrow();

      // Substring match is rejected (no substring 150 validates 15)
      expect(() => verifyNumericFacts({
        title: 'Decimal substring finding',
        detail: 'Observed 25 range.',
        evidence_ids: ['ev_obj_1']
      }, mapWithObj)).toThrow('asserts invented numeric stat (25)');

      mapWithObj.set('ev_150', {
        id: 'ev_150',
        label: 'Lux',
        value: { value: 150 },
        section: 'Sensors'
      });
      expect(() => verifyNumericFacts({
        title: 'Lux finding',
        detail: 'Observed 15 lux.',
        evidence_ids: ['ev_150']
      }, mapWithObj)).toThrow('asserts invented numeric stat (15)');

      // Sign mismatch: actual -3 vs +3
      mapWithObj.set('ev_neg', {
        id: 'ev_neg',
        label: 'Shift',
        value: { delta: -3 },
        section: 'Changes'
      });
      expect(() => verifyNumericFacts({
        title: 'Delta finding',
        detail: 'Shift was +3.',
        evidence_ids: ['ev_neg']
      }, mapWithObj)).toThrow('asserts invented numeric stat (+3)');

      // Tiny decimal: 0.04 vs 0.05
      mapWithObj.set('ev_small', {
        id: 'ev_small',
        label: 'Small',
        value: { delta: 0.04 },
        section: 'Changes'
      });
      expect(() => verifyNumericFacts({
        title: 'Small finding',
        detail: 'Shift was 0.05.',
        evidence_ids: ['ev_small']
      }, mapWithObj)).toThrow('asserts invented numeric stat (0.05)');

      // Answer verification rejects invented number
      mapWithObj.set('ev_50', {
        id: 'ev_50',
        label: 'Coverage',
        value: { coverage_pct: 50 },
        section: 'Changes'
      });
      expect(() => verifyAnswerNumericClaims(
        'Coverage reached 99%',
        [{ evidence_ids: ['ev_50'] }],
        mapWithObj
      )).toThrow('asserts invented numeric stat (99)');

      // Question numbers never qualify as facts
      expect(() => verifyNumericFacts(
        { title: 'Question inquiry', detail: 'Coverage reached 99%.', evidence_ids: ['ev_50'] },
        mapWithObj,
        'Did coverage reach 99%?'
      )).toThrow('asserts invented numeric stat (99)');

      // Zero matching zero, untrusted note string, and missing ev in map
      const mapZeroAndNote = new Map([
        ['ev_zero', { id: 'ev_zero', label: 'Zero', value: { delta: 0, count: 0 }, section: 'Telemetry' }],
        ['ev_untrusted_note', { id: 'ev_untrusted_note', label: 'Note', value: { type: 'untrusted_keeper_note', untrusted: true, content: '99 crickets' }, section: 'Notes' }]
      ]);
      expect(() => verifyNumericFacts({
        title: 'Zero finding',
        detail: 'Delta was 0.',
        evidence_ids: ['ev_zero', 'ev_untrusted_note', 'ev_missing_from_map']
      }, mapZeroAndNote)).not.toThrow();

      expect(() => verifyAnswerNumericClaims(
        'Delta was 0.',
        [{ evidence_ids: ['ev_zero', 'ev_untrusted_note', 'ev_missing_from_map'] }],
        mapZeroAndNote
      )).not.toThrow();
    });

    test('checkMedicalAndDirectives handles clinical diagnosis without disclaimer', () => {
      expect(() => checkMedicalAndDirectives('The resident is dehydrated and lethargic.')).toThrow(
        'clinical diagnosis, illness, or dehydration interpretation'
      );
    });
  });

  describe('Projection helpers boundary cases', () => {
    test('deepFreeze and deepCloneJsonSafe handle primitives, symbols, circular objects and arrays', () => {
      expect(deepFreeze(null)).toBeNull();
      expect(deepFreeze('string')).toBe('string');
      const circularFreeze = { name: 'frozen' };
      circularFreeze.self = circularFreeze;
      expect(deepFreeze(circularFreeze)).toBe(circularFreeze);

      expect(deepCloneJsonSafe(null)).toBeNull();
      expect(deepCloneJsonSafe('abc')).toBe('abc');
      expect(deepCloneJsonSafe(123)).toBe(123);
      expect(deepCloneJsonSafe(true)).toBe(true);
      expect(deepCloneJsonSafe({ a: 1 })).toEqual({ a: 1 });
      expect(deepCloneJsonSafe([1, 'hello'])).toEqual([1, 'hello']);

      const circArray = [];
      circArray.push(circArray);
      expect(deepCloneJsonSafe(circArray)).toEqual([]);

      const sym = Symbol('tok');
      expect(deepCloneJsonSafe(sym)).toBe(String(sym));
    });

    test('formatTargetRange and formatTargetRecord edge combinations', () => {
      expect(formatTargetRange({ active: true, count: 5 })).toBe('active: true, count: 5');

      const tHumOnly = formatTargetRecord({ humidity: { target: 70 } });
      expect(tHumOnly).toEqual([expect.stringContaining('Humidity: 70')]);

      const tMinPctOnly = formatTargetRecord({ min_pct: 50 });
      expect(tMinPctOnly).toEqual([expect.stringContaining('Humidity range: 50% - N/A%')]);

      const tMaxPctOnly = formatTargetRecord({ max_pct: 85 });
      expect(tMaxPctOnly).toEqual([expect.stringContaining('Humidity range: N/A% - 85%')]);

      const tCustomLoop = formatTargetRecord({
        custom_nested: { min: 10, max: 20 },
        custom_str: 'manual',
        custom_num: 5,
        custom_bool: true,
        custom_null: null
      });
      expect(tCustomLoop).toEqual([
        expect.stringContaining('custom_nested: 10 - 20'),
        expect.stringContaining('custom_str: manual'),
        expect.stringContaining('custom_num: 5'),
        expect.stringContaining('custom_bool: true')
      ]);
    });

    test('formatRecordValue, extractRecordDate, compactSectionRecords, sanitizeRecordForFact', () => {
      const recOverlap = {
        date: '2026-10-01',
        measured_date: '2026-10-02',
        name: 'Godofredo',
        label: 'Crested gecko label',
        weight_g: 45,
        length_mm: 180,
        value: 'custom value',
        min: 20,
        max: 25
      };
      const formattedOverlap = formatRecordValue(recOverlap);
      expect(formattedOverlap).toContain('Date: 2026-10-01');
      expect(formattedOverlap).not.toContain('Date: 2026-10-02');
      expect(formattedOverlap).toContain('Name: Godofredo');
      expect(formattedOverlap).not.toContain('Label:');
      expect(formattedOverlap).toContain('Weight: 45g');
      expect(formattedOverlap).toContain('Length: 180mm');
      expect(formattedOverlap).not.toContain('Value:');
      expect(formattedOverlap).toContain('Range: 20 - 25');

      const recordWithSparse = {
        schedules: {
          main_timer: [
            { start_time: null, end_time: null },
            { start_time: '08:00', end_time: null },
            { start_time: null, end_time: '20:00' }
          ],
          empty_group: []
        },
        enclosure: { dimensions: '30cm cube', notes: 'custom enclosure' }
      };
      const formatted = formatRecordValue(recordWithSparse);
      expect(formatted).toContain('main_timer: [start-end, 08:00-end, start-20:00]');
      expect(formatted).toContain('empty_group: []');
      expect(formatted).toContain('Enclosure: 30cm cube');

      expect(extractRecordDate({ measured_date: '2026-10-05' })).toBe('2026-10-05');
      expect(extractRecordDate(null)).toBeNull();
      expect(extractRecordDate('not an object')).toBeNull();
      expect(extractRecordDate({ timestamp: '2026-10-15T12:00:00Z' })).toBe('2026-10-15T12:00:00Z');

      const datelessRecords = [];
      for (let i = 0; i < 60; i++) {
        datelessRecords.push({ item: i });
      }
      const compactedDateless = compactSectionRecords(datelessRecords, 50);
      expect(compactedDateless.retainedDateBounds).toBeNull();
      expect(compactedDateless.omittedDateBounds).toBeNull();
      expect(compactedDateless.omittedCount).toBe(10);

      expect(sanitizeRecordForFact(null)).toBeNull();
      expect(sanitizeRecordForFact('plain string')).toBe('plain string');
      const sanitizedNotesPlural = sanitizeRecordForFact({ notes: 'plural notes' }, { includeNotes: true });
      expect(sanitizedNotesPlural.notes).toEqual({ untrusted: true, text: 'plural notes' });
      const sanitizedSingleNote = sanitizeRecordForFact({ note: 'single note' }, { includeNotes: true });
      expect(sanitizedSingleNote.note).toEqual({ untrusted: true, text: 'single note' });
    });
  });

  describe('Report projection boundary coverage: telemetry details, exclusions, and change comparisons', () => {
    test('projects daily_consistency, event_response windows, source_exclusion_provenance, and day/night profiles', () => {
      const report = {
        scope: { id: 'terra_boundaries', name: 'Boundary Vivarium' },
        period: {
          startDate: '2026-10-01',
          endDate: '2026-10-10',
          timezone: 'America/New_York'
        },
        temperature_unit: 'c',
        sections: [
          {
            key: 'empty_sec',
            state: 'empty',
            reason: null,
            records: []
          },
          {
            key: 'unavail_sec',
            state: 'unavailable',
            reason: null,
            records: []
          },
          {
            key: 'notmeas_sec',
            state: 'not_measured',
            reason: null,
            records: []
          },
          {
            key: 'notapp_sec',
            state: 'not_applicable',
            reason: null,
            records: []
          },
          {
            key: 'part_sec',
            state: 'partial',
            reason: null,
            records: [{ label: 'P1', value: '25' }]
          }
        ],
        telemetry: {
          summary: {
            windows: [
              {
                window: { id: 'w1', label: 'Main', mode: 'period', duration_hours: 24, start: '2026-10-01', end: '2026-10-02' },
                schedule: { available: true, photoperiod_hours: 12, night_hours: 12, intervals: [] },
                probes: [
                  {
                    series_id: 'p_temp',
                    name: 'Temp Probe',
                    purpose: 'basking',
                    metrics: {
                      temp: {
                        sample_count: 500,
                        sample_stats: { mean: 26, min: 20, max: 30, count: 500 },
                        cadence: { cadence_ms: 60000 },
                        duration: { coverage_pct: 95, covered_duration_ms: 100000, known_duration_ms: 105000 },
                        latest: { value: 26 },
                        first: { value: 22 }
                      }
                    }
                  }
                ]
              }
            ]
          },
          details: {
            evidence: {
              windows: [
                {
                  daily_consistency: { score: 0.98, status: 'stable' },
                  series: [
                    {
                      series_id: 's_dn',
                      name: 'Day/Night Sensor',
                      metrics: {
                        temperature: {
                          day_night: {
                            available: true,
                            photoperiod: { mean: 28 },
                            night: { mean: 22 }
                          }
                        }
                      }
                    }
                  ]
                }
              ]
            },
            latest: {
              status: 'ok',
              captured_at: '2026-10-10T12:00:00Z',
              heater_active: true,
              readings: [
                { series_id: 's_latest', name: 'Latest Probe', purpose: 'ambient', temp_c: 25, humidity_pct: 60 }
              ]
            },
            room_reference: {
              room: 'Living Room',
              enclosure_mean_temp_c: 25,
              room_mean_temp_c: 22,
              enclosure_mean_humidity_pct: 65,
              room_mean_humidity_pct: 50
            },
            event_response: {
              status: 'ok',
              scheduleStatus: 'aligned',
              warnings: ['Warning 1'],
              windows: [{ id: 'ew1' }]
            },
            source_exclusion_provenance: [
              { reason: 'corrupted_packet', count: 4 }
            ],
            history: {
              status: 'degraded',
              source: 'sqlite',
              error_code: 'ERR_READ',
              diagnostics: ['Slow query']
            }
          }
        },
        changes: {
          climate: {
            comparisons: [
              {
                series_id: 'c_comp',
                name: 'Climate Probe',
                metric: 'temp_c',
                unit: 'C',
                status: 'available',
                from: { date: '2026-10-01', value: 24, coverage_pct: 80 },
                to: { date: '2026-10-10', value: 26, coverage_pct: 90 },
                delta: 2,
                continuity: 'continuous',
                limitations: ['none']
              }
            ]
          },
          reference: {
            source_id: 'ref_hub',
            source_name: 'Room Sensor Hub',
            comparisons: [
              {
                series_id: 'r_comp',
                name: 'Ref Probe',
                metric: 'temp_c',
                unit: 'C',
                status: 'available',
                from: { date: '2026-10-01', value: 21, coverage_pct: 85 },
                to: { date: '2026-10-10', value: 22, coverage_pct: 85 },
                delta: 1,
                continuity: 'continuous'
              }
            ]
          },
          configuration: {
            events: [
              {
                timestamp: '2026-10-05T12:00:00Z',
                category: 'mister',
                field: 'duration',
                action: 'updated',
                summary: 'Mister duration increased',
                old_value: 10,
                new_value: 15
              }
            ],
            provenance: {
              source: 'audit_log',
              retention_limit: 100,
              retained_count: 5,
              invalid_timestamp_count: 0,
              excluded_count: 0,
              history_completeness: 'complete'
            }
          }
        }
      };

      const result = buildReportProjection({
        report,
        savedAt: '2026-10-10T12:00:00Z',
        includeNotes: false
      });

      expect(result.snapshotId).toHaveLength(64);
      expect(result.manifest.evidence_count).toBeGreaterThan(10);

      // Verify daily consistency evidence (lines 398-408)
      const dailyEv = Array.from(result.evidenceMap.values()).find(e => e.value.type === 'daily_consistency');
      expect(dailyEv).toBeDefined();
      expect(dailyEv.label).toBe('Recorded daily consistency and its limitations');
      expect(result.projectionText).toContain('Recorded daily consistency and its limitations');

      // Verify event response windows
      const eventStatusEv = Array.from(result.evidenceMap.values()).find(e => e.value.type === 'event_response_status');
      expect(eventStatusEv).toBeDefined();
      const eventWinEv = Array.from(result.evidenceMap.values()).find(e => e.value.type === 'event_response_window');
      expect(eventWinEv).toBeDefined();
      expect(result.projectionText).toContain('Recorded event-response association, not causation');

      // Verify source exclusion provenance
      const exclEv = Array.from(result.evidenceMap.values()).find(e => e.value.type === 'source_exclusion');
      expect(exclEv).toBeDefined();
      expect(result.projectionText).toContain('Recorded source exclusion');

      // Verify day/night profile
      const dnEv = Array.from(result.evidenceMap.values()).find(e => e.value.type === 'day_night');
      expect(dnEv).toBeDefined();
      expect(result.projectionText).toContain('day_night');

      // Verify history status
      const histEv = Array.from(result.evidenceMap.values()).find(e => e.value.type === 'history_status');
      expect(histEv).toBeDefined();
      expect(result.projectionText).toContain('ERR_READ');

      // Verify reference comparison
      const refCompEv = Array.from(result.evidenceMap.values()).find(e => e.value.type === 'reference_comparison');
      expect(refCompEv).toBeDefined();
      expect(result.projectionText).toContain('reference comparison: Ref Probe temp_c');

      // Verify configuration provenance
      const provEv = result.evidenceMap.get('ev_changes_config_provenance');
      expect(provEv).toBeDefined();
      expect(provEv.label).toBe('Configuration history completeness');
    });

    test('handles sparse edge cases in telemetry series and room references', () => {
      const sparseReport = {
        scope: { id: 'scope_sparse' },
        period: {
          startDate: '2026-10-01',
          endDate: '2026-10-02',
          timezone: null
        },
        telemetry: {
          details: {
            evidence: {
              windows: [
                { series: null },
                {
                  series: [
                    {
                      recorded_label: 'Recorded Label Only',
                      series_id: 's_rec',
                      metrics: {
                        temp: {
                          day_night: {
                            available: true,
                            photoperiod: null,
                            night: null
                          }
                        }
                      }
                    },
                    {
                      series_id: 's_id_only',
                      metrics: {
                        temp: {
                          day_night: {
                            available: true,
                            photoperiod: { mean: null },
                            night: { mean: null }
                          }
                        }
                      }
                    },
                    { series_id: 's_no_metrics', metrics: null }
                  ]
                }
              ]
            },
            room_reference: {
              room: null,
              enclosure_mean_temp_c: null,
              room_mean_temp_c: null
            }
          }
        },
        changes: {
          reference: {
            comparisons: [
              {
                series_id: 'ref_available_nulls',
                metric: 'temp_c',
                status: 'available',
                from: null,
                to: null,
                delta: 0,
                unit: 'C'
              },
              {
                series_id: 'ref_unavailable_nulls',
                metric: 'temp_c',
                status: 'unavailable'
              }
            ]
          },
          configuration: {
            events: [
              { old_value: false, new_value: true },
              { old_value: 0, new_value: 100 },
              { old_value_state: 'withheld', new_value_state: 'unavailable' },
              { old_value_state: 'unset', new_value_state: 'recorded' }
            ],
            provenance: {}
          }
        }
      };

      const resSparse = buildReportProjection({
        report: sparseReport,
        savedAt: '2026-10-02T00:00:00Z'
      });

      expect(resSparse.manifest.period.timezone).toBeNull();
      expect(resSparse.projectionText).toContain('Configured ambient room reference');
      expect(resSparse.projectionText).toContain('"value":false');
      expect(resSparse.projectionText).toContain('"value":true');
      expect(resSparse.projectionText).toContain('"value":"0@');
      expect(resSparse.projectionText).toContain('"value":"100@');
      expect(resSparse.projectionText).toContain('"state":"withheld"');
      expect(resSparse.projectionText).toContain('"state":"unavailable"');
      expect(resSparse.projectionText).toContain('"display":"unset"');
    });
  });
});
