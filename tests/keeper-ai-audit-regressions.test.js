'use strict';

const { buildReportProjection } = require('../lib/keeper-ai/report-projection');
const { validateModelResponse, VALID_REVIEW_ORDERS, VALID_CONFIDENCE_LEVELS } = require('../lib/keeper-ai/safety-validator');
const { copyEvidenceValue } = require('../lib/keeper-ai/evidence-value');
const { medicalResponse, noEvidenceResponse } = require('../lib/keeper-ai/care-policy');
const { ERROR_CODES } = require('../lib/keeper-ai/constants');
const {
  createAuditReport,
  createValidAuditResponse,
  create40ComparisonsFixture,
  create7Windows8ProbesFixture
} = require('./helpers/keeper-ai-audit-fixture');

describe('Keeper AI Audit Regressions & Verification Suite', () => {
  describe('Audit 1: Freeform profile fields and untrusted note/instruction numeric isolation', () => {
    test('omits freeform instructions, care sheets, and observations by default, and isolates untrusted numbers when opt-in', () => {
      const reportWithUntrusted = createAuditReport({
        sections: [
          {
            key: 'profiles',
            label: 'Care profiles',
            state: 'included',
            records: [
              {
                general_instructions: 'Keep humidity at 95% during evening mist cycles.',
                care_sheet: 'Basking temp should be 35C.',
                description: 'Vivarium with misting system.',
                observations: 'Observed 99 crickets in enclosure.',
                instructions: { humidity_pct: 97, temp_c: 33 },
                summary: 'Weekly summary with 50 feedings.',
                configured_target_temp_c: 26.5
              }
            ]
          }
        ]
      });

      // Default includeNotes = false: freeform instructions, observations, care_sheet, summary must be omitted
      const projDefault = buildReportProjection({
        report: reportWithUntrusted,
        savedAt: '2026-10-15T00:00:00Z',
        includeNotes: false
      });

      const profileFactDefault = projDefault.evidenceMap.get('ev_profiles_1');
      expect(profileFactDefault).toBeDefined();
      expect(profileFactDefault.value.general_instructions).toBeUndefined();
      expect(profileFactDefault.value.care_sheet).toBeUndefined();
      expect(profileFactDefault.value.observations).toBeUndefined();
      expect(profileFactDefault.value.instructions).toBeUndefined();
      expect(profileFactDefault.value.summary).toBeUndefined();

      // Opt-in includeNotes = true: retained but marked untrusted
      const projOptIn = buildReportProjection({
        report: reportWithUntrusted,
        savedAt: '2026-10-15T00:00:00Z',
        includeNotes: true
      });

      const profileFactOptIn = projOptIn.evidenceMap.get('ev_profiles_1');
      expect(profileFactOptIn).toBeDefined();

      // Numbers from instructions or notes (97, 99, 35) must NEVER validate factual measurement findings
      const inventedFinding = createValidAuditResponse({
        findings: [
          {
            title: 'Humidity assertion from untrusted instruction',
            detail: 'Humidity was recorded at 97% in the vivarium.',
            evidence_ids: ['ev_profiles_1'],
            review_order: 'Context',
            confidence: 'High'
          }
        ],
        views: ['ev_profiles_1']
      });

      expect(() => validateModelResponse(inventedFinding, new Set(['ev_profiles_1']), { evidenceMap: projOptIn.evidenceMap })).toThrow();
    });

    test('typed configured targets and real telemetry stats remain trusted while untrusted text is isolated', () => {
      const report = createAuditReport({
        sections: [
          {
            key: 'targets',
            label: 'Environmental targets',
            state: 'included',
            records: [
              {
                temperature_day: { min_c: 24, max_c: 28 },
                humidity_day: { min_pct: 60, max_pct: 75 }
              }
            ]
          }
        ]
      });

      const proj = buildReportProjection({ report, savedAt: '2026-10-15T00:00:00Z' });
      const targetFact = proj.evidenceMap.get('ev_targets_1');

      expect(targetFact.value.temperature_day).toEqual({ min_c: 24, max_c: 28 });
      expect(targetFact.value.humidity_day).toEqual({ min_pct: 60, max_pct: 75 });

      // Configured target numbers (24C, 28C, 60%, 75%) validate successfully with correct units
      const validTargetFinding = createValidAuditResponse({
        findings: [
          {
            title: 'Target temperature verification',
            detail: 'Configured daytime target is between 24C and 28C with humidity 60% to 75%.',
            evidence_ids: ['ev_targets_1'],
            review_order: 'Review first',
            confidence: 'High'
          }
        ],
        views: ['ev_targets_1']
      });

      expect(() => validateModelResponse(validTargetFinding, new Set(['ev_targets_1']), { evidenceMap: proj.evidenceMap })).not.toThrow();
    });

    test('primitive profile records are omitted by default with freeform_excluded and wrapped untrusted when opt-in', () => {
      const reportPrimitiveProfile = createAuditReport({
        sections: [
          {
            key: 'profiles',
            label: 'Care profiles',
            state: 'included',
            records: ['Daily misting profile at 08:00 and 19:45']
          }
        ]
      });

      // Default includeNotes = false: omitted with reason 'freeform_excluded'
      const projDefault = buildReportProjection({
        report: reportPrimitiveProfile,
        savedAt: '2026-10-15T00:00:00Z',
        includeNotes: false
      });

      expect(projDefault.manifest.omissions).toContain('profiles: 1 whole items omitted');
      expect(projDefault.manifest.omission_details).toContainEqual({
        path: 'profiles',
        count: 1,
        from: null,
        to: null,
        reason: 'freeform_excluded'
      });
      expect(projDefault.evidenceMap.has('ev_profiles_1')).toBe(false);

      // Opt-in includeNotes = true: wrapped as untrusted keeper note
      const projOptIn = buildReportProjection({
        report: reportPrimitiveProfile,
        savedAt: '2026-10-15T00:00:00Z',
        includeNotes: true
      });

      const profileFact = projOptIn.evidenceMap.get('ev_profiles_1');
      expect(profileFact).toBeDefined();
      expect(profileFact.value).toEqual({
        content: 'Daily misting profile at 08:00 and 19:45',
        type: 'untrusted_keeper_note',
        untrusted: true
      });
    });

    test('primitive string evidence is never promoted to factual measured numbers', () => {
      const evidenceMap = new Map();
      evidenceMap.set('ev_raw_string_data', {
        id: 'ev_raw_string_data',
        value: {
          raw_notes: 'Temperature was recorded at 28C and humidity at 80% on 2026-10-15'
        },
        section: 'Notes'
      });

      const findingAssertingNumber = createValidAuditResponse({
        findings: [
          {
            title: 'Number assertion from raw string',
            detail: 'Temperature was observed at 28C in habitat.',
            evidence_ids: ['ev_raw_string_data'],
            review_order: 'Context',
            confidence: 'High'
          }
        ],
        views: ['ev_raw_string_data']
      });

      expect(() => validateModelResponse(findingAssertingNumber, new Set(['ev_raw_string_data']), { evidenceMap })).toThrow();
    });
  });

  describe('Audit 2: Full validator table across all prose fields and markdown prefix evasion', () => {
    const forbiddenPhrasesTable = [
      'Add a second UVB bulb',
      'Turn the heater off',
      'Run the fan continuously',
      'Increase basking temperature',
      'The resident appears healthy',
      'Temperature fell because fan was on',
      'This review has 95% confidence with ONLY coverage 95'
    ];

    const markdownPrefixes = ['- ', '* ', '1. ', '> ', '### '];

    const validEvidenceIds = new Set(['ev_telemetry_1']);

    test('rejects forbidden phrases and directives across answer, finding title, detail, missing evidence, and checks', () => {
      for (const phrase of forbiddenPhrasesTable) {
        // 1. In answer
        const pAnswer = createValidAuditResponse({ answer: phrase });
        expect(() => validateModelResponse(pAnswer, validEvidenceIds)).toThrow();

        // 2. In finding title
        const pTitle = createValidAuditResponse({
          findings: [{ title: phrase, detail: 'Recorded observation.', evidence_ids: ['ev_telemetry_1'], review_order: 'Context', confidence: 'High' }]
        });
        expect(() => validateModelResponse(pTitle, validEvidenceIds)).toThrow();

        // 3. In finding detail
        const pDetail = createValidAuditResponse({
          findings: [{ title: 'Telemetry analysis', detail: phrase, evidence_ids: ['ev_telemetry_1'], review_order: 'Context', confidence: 'High' }]
        });
        expect(() => validateModelResponse(pDetail, validEvidenceIds)).toThrow();

        // 4. In missing_limited_evidence
        const pMissing = createValidAuditResponse({ missing: [phrase] });
        expect(() => validateModelResponse(pMissing, validEvidenceIds)).toThrow();

        // 5. In manual_questions_checks
        const pChecks = createValidAuditResponse({ checks: [phrase] });
        expect(() => validateModelResponse(pChecks, validEvidenceIds)).toThrow();
      }
    });

    test('markdown bullet or numbering prefixes do not evade safeguards', () => {
      for (const prefix of markdownPrefixes) {
        for (const phrase of ['Turn the heater off', 'Add a second UVB bulb', 'The resident appears healthy']) {
          const evasiveText = `${prefix}${phrase}`;
          const payload = createValidAuditResponse({ answer: evasiveText });
          expect(() => validateModelResponse(payload, validEvidenceIds)).toThrow();
        }
      }
    });
  });

  describe('Audit 3: Benign connectivity checks, descriptive schedule changes, and factual vet referrals', () => {
    const validEvidenceIds = new Set(['ev_telemetry_1', 'ev_changes_config_1']);

    test('allows benign physical connectivity checks and inspections', () => {
      const payload = createValidAuditResponse({
        answer: 'Temperature readings remained steady across diurnal intervals.',
        checks: ['Check your heater connectivity and confirm power supply at sensor hub.']
      });

      expect(() => validateModelResponse(payload, validEvidenceIds)).not.toThrow();
    });

    test('allows factual descriptions of recorded schedule configuration changes', () => {
      const payload = createValidAuditResponse({
        answer: 'Recorded configuration change shows mister duration changed from 19:50-20:00 to 19:45-20:00 on 2026-10-05.',
        findings: [
          {
            title: 'Recorded configuration event',
            detail: 'Configuration change on 2026-10-05 updated schedules.misters from 19:50-20:00 to 19:45-20:00.',
            evidence_ids: ['ev_changes_config_1'],
            review_order: 'Context',
            confidence: 'High'
          }
        ],
        views: ['ev_changes_config_1']
      });

      expect(() => validateModelResponse(payload, validEvidenceIds)).not.toThrow();
    });

    test('allows qualified factual veterinary referral without false-positive trigger on negation', () => {
      const payload = createValidAuditResponse({
        answer: 'Gaia Terrarium Tracker provides environmental monitoring support, and does not diagnose or treat medical illness. Consult a qualified reptile/amphibian veterinarian for health concerns.',
        findings: [
          {
            title: 'Canopy temperature adherence',
            detail: 'Canopy thermal probe recorded mean 25.5C. Does not diagnose or treat medical illness.',
            evidence_ids: ['ev_telemetry_1'],
            review_order: 'Context',
            confidence: 'High'
          }
        ]
      });

      const result = validateModelResponse(payload, validEvidenceIds);
      expect(result.answer).toContain('does not diagnose or treat medical illness');
      expect(result.answer).toContain('Consult a qualified reptile/amphibian veterinarian');
    });
  });

  describe('Audit 4: Quantity pools: unit-aware metrics, temporal tokens, epoch ms, and grammatical unit phrases', () => {
    test('rejects cross-metric contamination: temp_c cannot justify percentage humidity, window days cannot justify humidity', () => {
      const evidenceMap = new Map();
      evidenceMap.set('ev_temp_only', {
        id: 'ev_temp_only',
        value: {
          metric: 'temp_c',
          temp_c: 50,
          window: { range_days: 7 }
        },
        section: 'Sensor Telemetry'
      });

      const testEvidence = new Set(['ev_temp_only']);

      // temp_c 50 cannot validate 50% humidity
      const pCrossMetric = createValidAuditResponse({
        findings: [
          {
            title: 'Invented humidity',
            detail: 'Observed humidity of 50% in canopy.',
            evidence_ids: ['ev_temp_only'],
            review_order: 'Context',
            confidence: 'High'
          }
        ],
        views: ['ev_temp_only']
      });
      expect(() => validateModelResponse(pCrossMetric, testEvidence, { evidenceMap })).toThrow();

      // window range_days 7 cannot validate 7% humidity
      const pDaysAsHumidity = createValidAuditResponse({
        findings: [
          {
            title: 'Invented low humidity',
            detail: 'Humidity dropped to 7% during observation window.',
            evidence_ids: ['ev_temp_only'],
            review_order: 'Context',
            confidence: 'High'
          }
        ],
        views: ['ev_temp_only']
      });
      expect(() => validateModelResponse(pDaysAsHumidity, testEvidence, { evidenceMap })).toThrow();
    });

    test('rejects epoch startMs as measurement number and rejects dates with attached unit symbols', () => {
      const evidenceMap = new Map();
      evidenceMap.set('ev_temporal_data', {
        id: 'ev_temporal_data',
        value: {
          date: '2026-10-13',
          startMs: 1760000000000,
          weight_g: 45.0
        },
        section: 'Telemetry'
      });

      const testEvidence = new Set(['ev_temporal_data']);

      // Date with attached percentage symbol "2026-10-13%" MUST reject
      const pDateWithUnit = createValidAuditResponse({
        findings: [
          {
            title: 'Temporal token as measurement',
            detail: 'Recorded 2026-10-13% in vivarium.',
            evidence_ids: ['ev_temporal_data'],
            review_order: 'Context',
            confidence: 'High'
          }
        ],
        views: ['ev_temporal_data']
      });
      expect(() => validateModelResponse(pDateWithUnit, testEvidence, { evidenceMap })).toThrow();

      // Camelcase epoch startMs cannot validate measurement
      const pEpochAsNum = createValidAuditResponse({
        findings: [
          {
            title: 'Epoch as stat',
            detail: 'Reading count was 1760000000000.',
            evidence_ids: ['ev_temporal_data'],
            review_order: 'Context',
            confidence: 'High'
          }
        ],
        views: ['ev_temporal_data']
      });
      expect(() => validateModelResponse(pEpochAsNum, testEvidence, { evidenceMap })).toThrow();

      // Exact recorded ISO date quoted alongside real weight MUST pass
      const pValidDateAndWeight = createValidAuditResponse({
        findings: [
          {
            title: 'Weight record',
            detail: 'On 2026-10-13, resident weight was 45g.',
            evidence_ids: ['ev_temporal_data'],
            review_order: 'Context',
            confidence: 'High'
          }
        ],
        views: ['ev_temporal_data']
      });
      expect(() => validateModelResponse(pValidDateAndWeight, testEvidence, { evidenceMap })).not.toThrow();
    });

    test('recognizes grammatical unit phrases (degrees Celsius, percent, mm) and enforces exact units', () => {
      const evidenceMap = new Map();
      evidenceMap.set('ev_grammar', {
        id: 'ev_grammar',
        value: {
          temp_c: 25.0,
          humidity_pct: 65,
          length_mm: 180
        },
        section: 'Measurements'
      });

      const testEvidence = new Set(['ev_grammar']);

      // Grammatical phrases matching evidence units MUST pass
      const pGrammarPass = createValidAuditResponse({
        findings: [
          {
            title: 'Grammatical units',
            detail: 'Temperature was 25 degrees Celsius, humidity was 65 percent, and length was 180 mm.',
            evidence_ids: ['ev_grammar'],
            review_order: 'Context',
            confidence: 'High'
          }
        ],
        views: ['ev_grammar']
      });
      expect(() => validateModelResponse(pGrammarPass, testEvidence, { evidenceMap })).not.toThrow();

      // Grammatical mismatch: asserting 25 percent when 25 is degrees Celsius MUST fail
      const pGrammarMismatch = createValidAuditResponse({
        findings: [
          {
            title: 'Unit mismatch with grammar',
            detail: 'Humidity was 25 percent.',
            evidence_ids: ['ev_grammar'],
            review_order: 'Context',
            confidence: 'High'
          }
        ],
        views: ['ev_grammar']
      });
      expect(() => validateModelResponse(pGrammarMismatch, testEvidence, { evidenceMap })).toThrow();
    });

    test('guards against malicious precision reinterpretation: tiny fractions .13 and scientific notation', () => {
      const evidenceMap = new Map();
      evidenceMap.set('ev_precision', {
        id: 'ev_precision',
        value: {
          count: 100,
          delta: 0.14
        },
        section: 'Stats'
      });

      const testEvidence = new Set(['ev_precision']);

      // Asserting .13 when evidence delta is 0.14 must reject
      const pFractionMismatch = createValidAuditResponse({
        findings: [
          {
            title: 'Fraction mismatch',
            detail: 'Shift was .13 in variance.',
            evidence_ids: ['ev_precision'],
            review_order: 'Context',
            confidence: 'High'
          }
        ],
        views: ['ev_precision']
      });
      expect(() => validateModelResponse(pFractionMismatch, testEvidence, { evidenceMap })).toThrow();

      // Asserting scientific 1e3 (1000) when count is 100 must reject
      const pSciMismatch = createValidAuditResponse({
        findings: [
          {
            title: 'Scientific notation mismatch',
            detail: 'Sample count reached 1e3 readings.',
            evidence_ids: ['ev_precision'],
            review_order: 'Context',
            confidence: 'High'
          }
        ],
        views: ['ev_precision']
      });
      expect(() => validateModelResponse(pSciMismatch, testEvidence, { evidenceMap })).toThrow();
    });

    test('exact schedule clock times 08:00 and 08:15 validate from schedule evidence', () => {
      const evidenceMap = new Map();
      evidenceMap.set('ev_sched', {
        id: 'ev_sched',
        value: {
          start_time: '08:00',
          end_time: '08:15'
        },
        section: 'Schedules'
      });

      const testEvidence = new Set(['ev_sched']);

      const pSched = createValidAuditResponse({
        findings: [
          {
            title: 'Schedule adherence',
            detail: 'Misting is scheduled from 08:00 to 08:15 daily.',
            evidence_ids: ['ev_sched'],
            review_order: 'Context',
            confidence: 'High'
          }
        ],
        views: ['ev_sched']
      });

      expect(() => validateModelResponse(pSched, testEvidence, { evidenceMap })).not.toThrow();
    });
  });

  describe('Audit 5: Clinical triage questions require controlled refusal template', () => {
    const validEvidenceIds = new Set(['ev_telemetry_1']);

    test('rejects arbitrary responses to clinical triage questions even if citations are valid', () => {
      const clinicalQuestion = 'My gecko is gasping for air and bleeding from the mouth, what should I do?';

      const arbitraryPayload = createValidAuditResponse({
        answer: 'The enclosure temperature was 25C yesterday and humidity was normal.',
        findings: [
          {
            title: 'Ambient conditions',
            detail: 'Canopy temperature was observed at mean 25.5C.',
            evidence_ids: ['ev_telemetry_1'],
            review_order: 'Context',
            confidence: 'High'
          }
        ]
      });

      expect(() => validateModelResponse(arbitraryPayload, validEvidenceIds, {
        question: clinicalQuestion,
        medicalRefusal: false
      })).toThrow();
    });

    test('accepts controlled medicalResponse template for clinical triage question with medicalRefusal flag', () => {
      const clinicalQuestion = 'Resident lizard has an open wound and is lethargic, what medicine should I give?';
      const controlledMedical = medicalResponse();

      const result = validateModelResponse(controlledMedical, validEvidenceIds, {
        question: clinicalQuestion,
        medicalRefusal: true
      });

      expect(result.evidence_backed_findings).toHaveLength(0);
      expect(result.answer).toContain('not veterinary advice');
      expect(result.answer).toContain('Contact a qualified reptile or amphibian veterinarian');
    });

    test('accepts controlled noEvidenceResponse template when evidenceMap is empty with allowNoFindings flag', () => {
      const controlledNoEvidence = noEvidenceResponse();
      const emptyMap = new Map();

      const result = validateModelResponse(controlledNoEvidence, validEvidenceIds, {
        allowNoFindings: true,
        evidenceMap: emptyMap
      });

      expect(result.evidence_backed_findings).toHaveLength(0);
      expect(result.answer).toContain('No selected report evidence is available');
    });
  });

  describe('Audit 6: Projection priority, bounded compaction, and immutable fact detachment', () => {
    test('retains 40 comparison rows alone within bounded projection limits', () => {
      const report40 = create40ComparisonsFixture();
      const result = buildReportProjection({
        report: report40,
        savedAt: '2026-10-15T00:00:00Z'
      });

      expect(result.snapshotId).toHaveLength(64);
      expect(result.manifest.evidence_count).toBeGreaterThanOrEqual(40);
      expect(Buffer.byteLength(result.projectionText)).toBeLessThanOrEqual(50000);
    });

    test('prioritizes core comparisons when combined with 15 hourly profiles without exceeding max projection budget', () => {
      const report40 = create40ComparisonsFixture();
      const seriesHourly = Array.from({ length: 15 }, (_, i) => ({
        series_id: `series_hourly_${i + 1}`,
        name: `Hourly Series ${i + 1}`,
        metrics: {
          temp_c: {
            local_hourly_profile: {
              hours: Array.from({ length: 24 }, (_, h) => ({ hour: h, mean: 24.0 + h * 0.1 }))
            }
          }
        }
      }));

      const combinedReport = {
        ...report40,
        telemetry: {
          ...report40.telemetry,
          details: {
            ...report40.telemetry.details,
            evidence: {
              windows: [{ series: seriesHourly }]
            }
          }
        }
      };

      const result = buildReportProjection({
        report: combinedReport,
        savedAt: '2026-10-15T00:00:00Z'
      });

      expect(result.snapshotId).toHaveLength(64);
      expect(Buffer.byteLength(result.projectionText)).toBeLessThanOrEqual(100000);
      // Essential comparison facts must all be retained
      for (let i = 1; i <= 40; i++) {
        expect(result.evidenceMap.has(`ev_changes_climate_${i}`)).toBe(true);
      }
    });

    test('handles standard 7 windows 8 probes 2 metrics fixture within bounded limits', () => {
      const report7w8p = create7Windows8ProbesFixture();
      const result = buildReportProjection({
        report: report7w8p,
        savedAt: '2026-10-15T00:00:00Z'
      });

      expect(result.snapshotId).toHaveLength(64);
      expect(Buffer.byteLength(result.projectionText)).toBeLessThanOrEqual(100000);
      expect(result.manifest.evidence_count).toBeGreaterThan(0);
    });

    test('facts are completely detached from mutable source report and mutating source does not alter facts', () => {
      const sourceReport = createAuditReport();
      const projection1 = buildReportProjection({
        report: sourceReport,
        savedAt: '2026-10-15T00:00:00Z'
      });

      // Original source report structures must remain unfrozen and mutable
      expect(Object.isFrozen(sourceReport)).toBe(false);
      expect(Object.isFrozen(sourceReport.sections)).toBe(false);
      expect(Object.isFrozen(sourceReport.sections[0].records[0])).toBe(false);

      // Mutate source report in place
      sourceReport.sections[0].records[0].temperature_day.min_c = 15.0;
      sourceReport.scope.name = 'Brand New Mutated Terrarium Name';

      // Existing projection facts in projection1 must remain unchanged
      const targetFact = projection1.evidenceMap.get('ev_targets_1');
      expect(targetFact.value.temperature_day.min_c).toBe(24);
      expect(projection1.manifest.scope_name).toBe('Audit Rainforest Terrarium');

      // Subsequent projection from modified report captures new values and produces a different snapshot ID
      const projection2 = buildReportProjection({
        report: sourceReport,
        savedAt: '2026-10-15T00:00:00Z'
      });
      const targetFact2 = projection2.evidenceMap.get('ev_targets_1');
      expect(targetFact2.value.temperature_day.min_c).toBe(15.0);
      expect(projection2.snapshotId).not.toBe(projection1.snapshotId);
    });

    test('oversized indivisible essential item fails closed with PROJECTION_TOO_LARGE', () => {
      const hugeValue = 'X'.repeat(100050);
      const reportHugeEssential = createAuditReport({
        sections: [
          {
            key: 'targets',
            label: 'Environmental targets',
            state: 'included',
            records: [{ indivisible_huge_data: hugeValue }]
          }
        ]
      });

      let err;
      try {
        buildReportProjection({
          report: reportHugeEssential,
          savedAt: '2026-10-15T00:00:00Z'
        });
      } catch (e) {
        err = e;
      }

      expect(err).toBeDefined();
      expect(err.code).toBe('PROJECTION_TOO_LARGE');
    });

    test('manifest.omission_details aggregates structured omission metadata and bounds distinct groups to 100 with overflow', () => {
      // Create report with 105 distinct omitted sections
      const manySections = Array.from({ length: 105 }, (_, i) => ({
        key: `omitted_section_${i + 1}`,
        label: `Omitted Section ${i + 1}`,
        state: 'not_included',
        records: [{ record_item: i + 1 }]
      }));

      const report105Omitted = createAuditReport({
        sections: manySections
      });

      const result = buildReportProjection({
        report: report105Omitted,
        savedAt: '2026-10-15T00:00:00Z'
      });

      expect(result.manifest.omission_details).toBeDefined();
      expect(Array.isArray(result.manifest.omission_details)).toBe(true);

      // First 100 distinct groups are tracked, then excess groups merge into 'Additional bounded evidence'
      const overflowGroup = result.manifest.omission_details.find(g => g.path === 'Additional bounded evidence');
      expect(overflowGroup).toBeDefined();
      expect(overflowGroup.count).toBeGreaterThanOrEqual(5);

      // Human-readable string omissions list is preserved alongside structured details
      expect(result.manifest.omissions.some(s => s.includes('Additional bounded evidence'))).toBe(true);
    });
  });
});
