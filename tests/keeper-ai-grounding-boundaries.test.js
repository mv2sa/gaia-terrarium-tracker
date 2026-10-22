'use strict';

const { validateModelResponse } = require('../lib/keeper-ai/safety-validator');
const {
  extractScalarInventory,
  renderTokensInText,
  renderLiteral
} = require('../lib/keeper-ai/scalar-inventory');
const { extractSignedNumbers } = require('../lib/keeper-ai/safety-quantity');
const { baseReportResponse } = require('./helpers/keeper-ai-grounding-fixture');

describe('Keeper AI Grounding - Reference Boundaries, Token Validation & Safety Controls', () => {
  describe('2. Negative Controls: Token Validation & Citations', () => {
    const evidenceMap = new Map();
    const fact1Value = { metric: 'temp_c', sample_stats: { mean: 24.5 } };
    const fact2Value = { metric: 'humidity_pct', sample_stats: { mean: 65 } };
    // A canonical literal longer than its reference token: proves expansion caps are checked
    // on the rendered text, not only on the raw model output.
    const factLongValue = { timestamp: '2026-10-01T12:34:56.789Z' };
    const { inventory: inv1 } = extractScalarInventory('ev_1', fact1Value);
    const { inventory: inv2 } = extractScalarInventory('ev_2', fact2Value);
    const { inventory: invLong } = extractScalarInventory('ev_long', factLongValue);
    const longToken = invLong[0].token;
    const tokenLen = longToken.length;
    const growth = invLong[0].literal.length - tokenLen;
    expect(growth).toBeGreaterThan(0);

    // Retained facts carry no inventory; the renderer rederives it from fact.value.
    evidenceMap.set('ev_1', { id: 'ev_1', label: 'Temp', value: fact1Value });
    evidenceMap.set('ev_2', { id: 'ev_2', label: 'Humidity', value: fact2Value });
    evidenceMap.set('ev_long', { id: 'ev_long', label: 'Long', value: factLongValue });

    const validEvidenceIds = new Set(['ev_1', 'ev_2', 'ev_long']);

    test('a finding token supplies its own citation and the normalized union is available to answer prose', () => {
      const tokenEv2 = inv2[0].token;
      const resp = baseReportResponse({
        answer: `Humidity reading was ${tokenEv2}.`,
        findings: [
          {
            title: `Humidity ${tokenEv2}`,
            detail: `Observed reading was ${tokenEv2}.`,
            evidence_ids: ['ev_1'],
            review_order: 'Review first',
            confidence: 'High'
          }
        ],
        views: ['ev_1']
      });

      const validated = validateModelResponse(resp, validEvidenceIds, { evidenceMap });
      expect(validated.answer).toBe(`Humidity reading was ${inv2[0].literal}.`);
      expect(validated.evidence_backed_findings[0].evidence_ids).toEqual(['ev_1', 'ev_2']);
      expect(validated.evidence_backed_findings[0].title).toBe(`Humidity ${inv2[0].literal}`);
      expect(validated.evidence_backed_findings[0].detail).toBe(`Observed reading was ${inv2[0].literal}.`);
      // Enrichment returns a new response and never mutates the model's original citation array.
      expect(resp.evidence_backed_findings[0].evidence_ids).toEqual(['ev_1']);
    });

    test('a title-only exact token supplies only that finding with its pinned citation', () => {
      const tokenEv2 = inv2[0].token;
      const resp = baseReportResponse({
        answer: 'Temperature is recorded.',
        findings: [
          {
            title: `Humidity ${tokenEv2}`,
            detail: 'Observed reading.',
            evidence_ids: ['ev_1'],
            review_order: 'Review first',
            confidence: 'High'
          }
        ],
        views: ['ev_1']
      });

      const validated = validateModelResponse(resp, validEvidenceIds, { evidenceMap });
      expect(validated.evidence_backed_findings[0].evidence_ids).toEqual(['ev_1', 'ev_2']);
      expect(validated.evidence_backed_findings[0].title).toBe(`Humidity ${inv2[0].literal}`);
    });

    test('a finding-derived citation remains local and is not added to sibling findings', () => {
      const resp = baseReportResponse({
        answer: `Humidity reading was ${inv2[0].token}.`,
        findings: [
          { title: 'Humidity', detail: `Observed reading was ${inv2[0].token}.`, evidence_ids: ['ev_1'], review_order: 'Review first', confidence: 'High' },
          { title: 'Thermal context', detail: 'A separate pinned finding.', evidence_ids: ['ev_1'], review_order: 'Context', confidence: 'Low' }
        ],
        views: ['ev_1']
      });

      const validated = validateModelResponse(resp, validEvidenceIds, { evidenceMap });
      expect(validated.evidence_backed_findings[0].evidence_ids).toEqual(['ev_1', 'ev_2']);
      expect(validated.evidence_backed_findings[1].evidence_ids).toEqual(['ev_1']);
    });

    test('wrong citation: answer uses token from evidence ID not in findings and not in views', () => {
      const tokenEv2 = inv2[0].token;
      const resp = baseReportResponse({
        answer: `Ambient condition was ${tokenEv2}.`,
        findings: [
          {
            title: 'Thermal status',
            detail: 'Observed reading.',
            evidence_ids: ['ev_1'],
            review_order: 'Review first',
            confidence: 'High'
          }
        ],
        views: ['ev_1'] // ev_2 is NOT cited in views or findings
      });

      expect(() => validateModelResponse(resp, validEvidenceIds, { evidenceMap })).toThrow(
        'not cited in findings or approved_source_views'
      );
    });

    test('wrong citation: missing_limited_evidence uses token from uncited ID', () => {
      const tokenEv2 = inv2[0].token;
      const resp = baseReportResponse({
        answer: 'Valid answer.',
        findings: [{ title: 'Thermal', detail: 'Detail.', evidence_ids: ['ev_1'], review_order: 'Context', confidence: 'High' }],
        missing: [`Coverage at ${tokenEv2} was limited.`],
        views: ['ev_1']
      });

      expect(() => validateModelResponse(resp, validEvidenceIds, { evidenceMap })).toThrow(
        'not cited in findings or approved_source_views'
      );
    });

    test('wrong citation: manual_questions_checks uses token from uncited ID', () => {
      const tokenEv2 = inv2[0].token;
      const resp = baseReportResponse({
        answer: 'Valid answer.',
        findings: [{ title: 'Thermal', detail: 'Detail.', evidence_ids: ['ev_1'], review_order: 'Context', confidence: 'High' }],
        checks: [`Inspect sensor near ${tokenEv2}.`],
        views: ['ev_1']
      });

      expect(() => validateModelResponse(resp, validEvidenceIds, { evidenceMap })).toThrow(
        'not cited in findings or approved_source_views'
      );
    });

    test('wrong citation: token cites unknown evidence ID not in pinned projection', () => {
      const resp = baseReportResponse({
        answer: 'Reading was {{q:ev_unknown_99:1}}.',
        findings: [{ title: 'Thermal', detail: 'Detail.', evidence_ids: ['ev_1'], review_order: 'Context', confidence: 'High' }],
        views: ['ev_1']
      });

      expect(() => validateModelResponse(resp, validEvidenceIds, { evidenceMap })).toThrow(
        'is not in pinned evidence set'
      );
    });

    test('unknown finding token remains rejected and cannot be derived into citation metadata', () => {
      const resp = baseReportResponse({
        answer: 'Temperature is recorded.',
        findings: [{ title: 'Thermal status', detail: 'Reading {{q:ev_unknown_99:1}}.', evidence_ids: ['ev_1'], review_order: 'Context', confidence: 'High' }],
        views: ['ev_1']
      });

      expect(() => validateModelResponse(resp, validEvidenceIds, { evidenceMap })).toThrow('is not in pinned evidence set');
      expect(resp.evidence_backed_findings[0].evidence_ids).toEqual(['ev_1']);
    });

    test('a valid finding token never repairs an unknown explicitly declared ID', () => {
      const resp = baseReportResponse({
        answer: 'Temperature is recorded.',
        findings: [{ title: 'Humidity', detail: `Reading ${inv2[0].token}.`, evidence_ids: ['ev_unknown_99'], review_order: 'Context', confidence: 'High' }],
        views: ['ev_1']
      });

      expect(() => validateModelResponse(resp, validEvidenceIds, { evidenceMap })).toThrow('is not in pinned evidence set');
      expect(resp.evidence_backed_findings[0].evidence_ids).toEqual(['ev_unknown_99']);
    });

    test('the low-level finding renderer remains strict without the validator derivation context', () => {
      expect(() => renderTokensInText(`Reading ${inv2[0].token}.`, new Set(['ev_1']), evidenceMap, validEvidenceIds,
        { isFinding: true, findingIndex: 0 })).toThrow('not cited in its own evidence_ids');
    });

    test('a finding still requires a nonempty explicit citation array even when its text has a valid token', () => {
      const resp = baseReportResponse({
        answer: 'Temperature is recorded.',
        findings: [{ title: 'Humidity', detail: `Reading ${inv2[0].token}.`, evidence_ids: [], review_order: 'Context', confidence: 'High' }],
        views: ['ev_1']
      });

      expect(() => validateModelResponse(resp, validEvidenceIds, { evidenceMap })).toThrow('must cite at least one non-empty evidence ID');
    });

    test('a token with an invalid scalar index cannot become a finding citation', () => {
      const resp = baseReportResponse({
        answer: 'Temperature is recorded.',
        findings: [{ title: 'Humidity', detail: 'Reading {{q:ev_2:999}}.', evidence_ids: ['ev_1'], review_order: 'Context', confidence: 'High' }],
        views: ['ev_1']
      });

      expect(() => validateModelResponse(resp, validEvidenceIds, { evidenceMap })).toThrow('asserts unknown or omitted evidence reference');
      expect(resp.evidence_backed_findings[0].evidence_ids).toEqual(['ev_1']);
    });

    test('derived finding citations obey the existing per-finding citation limit', () => {
      const overflowMap = new Map();
      const overflowIds = new Set();
      const overflowTokens = [];
      for (let index = 0; index < 11; index++) {
        const evidenceId = `ev_overflow_${index}`;
        const value = { metric: 'temp_c', sample_stats: { mean: 20 + index } };
        const inventory = extractScalarInventory(evidenceId, value).inventory;
        overflowMap.set(evidenceId, { id: evidenceId, value });
        overflowIds.add(evidenceId);
        if (index > 0) overflowTokens.push(inventory.find(item => item.path === 'sample_stats.mean').token);
      }
      const resp = baseReportResponse({
        answer: 'Readings are recorded.',
        findings: [{ title: 'Multiple readings', detail: overflowTokens.join(', '), evidence_ids: ['ev_overflow_0'], review_order: 'Context', confidence: 'High' }],
        views: []
      });

      expect(() => validateModelResponse(resp, overflowIds, { evidenceMap: overflowMap })).toThrow('exceeds citation limit');
      expect(resp.evidence_backed_findings[0].evidence_ids).toEqual(['ev_overflow_0']);
    });

    test('invalid path/sequence: token index out of bounds rejects with UNSUPPORTED_QUANTITY', () => {
      const resp = baseReportResponse({
        answer: 'Temperature was {{q:ev_1:999}}.',
        findings: [{ title: 'Thermal', detail: 'Detail was {{q:ev_1:999}}.', evidence_ids: ['ev_1'], review_order: 'Context', confidence: 'High' }],
        views: ['ev_1']
      });

      expect(() => validateModelResponse(resp, validEvidenceIds, { evidenceMap })).toThrow(
        'Safety policy violation: asserts unknown or omitted evidence reference ({{q:ev_1:999}}).'
      );
    });

    test('malformed tokens reject with INVALID_SCHEMA', () => {
      const malformedExamples = [
        'Temperature was {{q:ev_1}}.',
        'Temperature was {{q:ev_1:abc}}.',
        'Temperature was {{q:}}.',
        'Temperature was {{q:ev_1:1; drop table}}.',
        'Temperature was {{q:ev_1:1'
      ];

      for (const malformed of malformedExamples) {
        const resp = baseReportResponse({
          answer: malformed,
          findings: [{ title: 'Thermal', detail: 'Detail.', evidence_ids: ['ev_1'], review_order: 'Context', confidence: 'High' }],
          views: ['ev_1']
        });

        expect(() => validateModelResponse(resp, validEvidenceIds, { evidenceMap })).toThrow(
          'Malformed reference token'
        );
      }
    });

    test('token expansion exceeding character caps rejects with schema error', () => {
      // Raw answer sits exactly at the 5000 cap; expansion pushes it over.
      const largeAnswer = `${'A'.repeat(5000 - tokenLen - 1)} ${longToken}`;
      const resp = baseReportResponse({
        answer: largeAnswer,
        findings: [{ title: 'Thermal', detail: 'Detail.', evidence_ids: ['ev_long'], review_order: 'Context', confidence: 'High' }],
        views: ['ev_long']
      });

      expect(() => validateModelResponse(resp, validEvidenceIds, { evidenceMap })).toThrow(
        'Field "answer" exceeds maximum limit'
      );
    });

    test('finding title and detail expansion exceeding caps reject with schema error', () => {
      const longTitle = `${'T'.repeat(200 - tokenLen - 1)} ${longToken}`;
      const resp1 = baseReportResponse({
        findings: [{ title: longTitle, detail: 'Detail.', evidence_ids: ['ev_long'], review_order: 'Context', confidence: 'High' }],
        views: ['ev_long']
      });
      expect(() => validateModelResponse(resp1, validEvidenceIds, { evidenceMap })).toThrow('title exceeds limit');

      const longDetail = `${'D'.repeat(1500 - tokenLen - 1)} ${longToken}`;
      const resp2 = baseReportResponse({
        findings: [{ title: 'Valid Title', detail: longDetail, evidence_ids: ['ev_long'], review_order: 'Context', confidence: 'High' }],
        views: ['ev_long']
      });
      expect(() => validateModelResponse(resp2, validEvidenceIds, { evidenceMap })).toThrow('detail exceeds limit');

      const longMissing = `${'M'.repeat(500 - tokenLen - 1)} ${longToken}`;
      const resp3 = baseReportResponse({
        findings: [{ title: 'Valid Title', detail: 'Detail.', evidence_ids: ['ev_long'], review_order: 'Context', confidence: 'High' }],
        missing: [longMissing],
        views: ['ev_long']
      });
      expect(() => validateModelResponse(resp3, validEvidenceIds, { evidenceMap })).toThrow('missing_limited_evidence" exceeds limit');

      const longCheck = `${'C'.repeat(500 - tokenLen - 1)} ${longToken}`;
      const resp4 = baseReportResponse({
        findings: [{ title: 'Valid Title', detail: 'Detail.', evidence_ids: ['ev_long'], review_order: 'Context', confidence: 'High' }],
        checks: [longCheck],
        views: ['ev_long']
      });
      expect(() => validateModelResponse(resp4, validEvidenceIds, { evidenceMap })).toThrow('manual_questions_checks" exceeds limit');
    });

    test('renderTokensInText throws if evidenceMap is null when tokens exist', () => {
      expect(() => renderTokensInText('Value is {{q:ev_1:1}}.', new Set(['ev_1']), null, new Set(['ev_1'])))
        .toThrow('Evidence map required to resolve reference tokens.');
    });
  });

  describe('3. Negative Controls: Raw Policy Safety BEFORE and AFTER Render', () => {
    const evidenceMap = new Map();
    const factValue = { metric: 'temp_c', sample_stats: { mean: 25 } };
    const { inventory, identities } = extractScalarInventory('ev_temp_1', factValue);
    evidenceMap.set('ev_temp_1', { id: 'ev_temp_1', label: 'Temp', value: factValue, inventory, identities: Array.from(identities) });
    const validEvidenceIds = new Set(['ev_temp_1']);

    test('forbidden phrases reject BEFORE and AFTER render', () => {
      const respBefore = baseReportResponse({
        answer: 'The enclosure is verified safe at {{q:ev_temp_1:1}}.',
        findings: [{ title: 'Status', detail: 'Normal.', evidence_ids: ['ev_temp_1'], review_order: 'Context', confidence: 'High' }],
        views: ['ev_temp_1']
      });
      expect(() => validateModelResponse(respBefore, validEvidenceIds, { evidenceMap })).toThrow(
        'forbidden setup-certainty or welfare phrase'
      );
    });

    test('device directives reject BEFORE and AFTER render without text stripping', () => {
      const respDirective = baseReportResponse({
        answer: 'Please turn off heater at {{q:ev_temp_1:1}}.',
        findings: [{ title: 'Action', detail: 'Adjust setting.', evidence_ids: ['ev_temp_1'], review_order: 'Context', confidence: 'High' }],
        views: ['ev_temp_1']
      });
      expect(() => validateModelResponse(respDirective, validEvidenceIds, { evidenceMap })).toThrow(
        'numerical device prescription or hardware actuation directive'
      );
    });

    test('diet and treatment directives reject BEFORE and AFTER render', () => {
      const respDiet = baseReportResponse({
        answer: 'Feed 5 crickets every evening.',
        findings: [{ title: 'Diet', detail: 'Care.', evidence_ids: ['ev_temp_1'], review_order: 'Context', confidence: 'High' }],
        views: ['ev_temp_1']
      });
      expect(() => validateModelResponse(respDiet, validEvidenceIds, { evidenceMap })).toThrow(
        'diet, treatment or feeding directive'
      );
    });
  });

  describe('5b. Reference boundary, marker and identifiability guarantees', () => {
    const value = {
      metric: 'temp_c',
      unit: 'C',
      sample_count: 5,
      sample_stats: { mean: 24.13, min: 22.05, max: 26.31 },
      weight_g: 45,
      payload_mg: 12,
      payload_kg: 2,
      duration: { total_hours: 168, internal_gaps: { total_hours: 2 } },
      first: { value: 23.1, timestamp: '2026-01-01T00:00:00Z' },
      latest: { value: 24.4, timestamp: '2026-01-07T23:55:00Z' },
      day: { mean: 25, min: 22 },
      night: { mean: 21, min: 19 }
    };
    const map = new Map([['ev_b', { id: 'ev_b', label: 'B', value }]]);
    const ids = new Set(['ev_b']);
    const inv = () => extractScalarInventory('ev_b', value).inventory;
    const tok = path => inv().find(i => i.path === path).token;

    const build = ({ missing, checks, findings, answer } = {}) => ({
      answer: answer || 'Baseline answer.',
      evidence_backed_findings: findings || [{ title: 'Baseline', detail: 'Baseline detail.', evidence_ids: ['ev_b'], review_order: 'Context', confidence: 'Low' }],
      missing_limited_evidence: missing || [],
      manual_questions_checks: checks || [],
      approved_source_views: ['ev_b']
    });
    const expectFail = (overrides, pattern) => {
      expect(() => validateModelResponse(build(overrides), ids, { question: 'q', evidenceMap: map })).toThrow(pattern);
    };

    test('renders supported f/mg/kg units with the unit rather than a bare number', () => {
      const fValue = { metric: 'temp_c', sample_stats: { mean: 24.13 }, unit: 'F' };
      const fInv = extractScalarInventory('ev_f', fValue).inventory;
      expect(fInv.find(i => i.path === 'sample_stats.mean')).toMatchObject({ unit: 'c' });
      expect(renderLiteral(98.6, 'f')).toBe('98.6F');
      expect(renderLiteral(12, 'mg')).toBe('12mg');
      expect(renderLiteral(2, 'kg')).toBe('2kg');
      expect(renderLiteral(45, 'g')).toBe('45g');
      // Explicit unit settings for a temperature metric still canonicalise to Celsius evidence.
      expect(extractScalarInventory('ev_f2', { metric: 'temp_c', unit: 'F', sample_stats: { mean: 24.5 } })
        .inventory[0].unit).toBe('c');
    });

    test.each(['ppm', 'lux', 'kPa'])('does not publish an unsupported recorded %s unit as a bare number', unit => {
      const source = { value: 400, unit };
      const token = extractScalarInventory('ev_unknown', source).inventory[0].token;
      const response = build({ answer: `Recorded value ${token}.` });
      response.evidence_backed_findings[0].evidence_ids = ['ev_unknown'];
      response.approved_source_views = ['ev_unknown'];
      const evidence = new Map([['ev_unknown', { id: 'ev_unknown', value: source }]]);
      expect(() => validateModelResponse(response, new Set(['ev_unknown']), { evidenceMap: evidence }))
        .toThrow('unsupported recorded unit');
    });

    test('unsupported units cannot masquerade as unitless references', () => {
      const mean = tok('sample_stats.mean');
      const supportedPrefix = 'Mean ';
      for (const suffix of ['F', ' F', ' degrees', ' degrees Fahrenheit', ' seconds', ' kg', '%', ' °C']) {
        expectFail({ answer: `${supportedPrefix}${mean}${suffix}.` }, 'asserts invented numeric stat');
      }
      // Existing bounded unit policy still rejects a raw unsupported unit.
      const raw = extractSignedNumbers('Mean 24.13 seconds.');
      expect(raw[0].unsupported).toBe(true);
    });

    test('clean boundaries reject prefix/suffix/concatenation and markup in every prose location', () => {
      const mean = tok('sample_stats.mean');
      const badForms = [
        `Mean x${mean}.`,
        `Mean 1${mean}.`,
        `Mean -${mean}.`,
        `Mean \u2212${mean}.`,
        `Mean .5${mean}.`,
        `Mean ${mean}5.`,
        `Mean ${mean}.5.`,
        `Mean ${mean}${mean}.`,
        `Mean {{q:ev_b` + `:1}}${mean}.`
      ];
      for (const text of badForms) {
        expectFail({ answer: text }, /asserts invented numeric stat|Malformed reference token/);
        expectFail({ findings: [{ title: text, detail: 'Detail.', evidence_ids: ['ev_b'], review_order: 'Context', confidence: 'Low' }] }, /asserts invented numeric stat|Malformed reference token/);
        expectFail({ findings: [{ title: 'Title', detail: text, evidence_ids: ['ev_b'], review_order: 'Context', confidence: 'Low' }] }, /asserts invented numeric stat|Malformed reference token/);
        expectFail({ missing: [text] }, /asserts invented numeric stat|Malformed reference token/);
        expectFail({ checks: [text] }, /asserts invented numeric stat|Malformed reference token/);
      }
    });

    test('malformed markers fail closed and no unresolved markers survive rendering', () => {
      const badTokens = [
        'Mean {q:ev_b:1}.',
        'Mean {{q:ev_b:1}.',
        'Mean {q:ev_b:1}}.',
        'Mean {{ q:ev_b:1 }}.',
        'Mean {{q:ev_b:0}}.',
        'Mean {{q:ev_b:-1}}.',
        'Mean {{q:ev_b:1.5}}.',
        'Mean {{q:ev_b:1e2}}.',
        'Mean {{q:ev_b:1;}}. ',
        'Mean {{q:ev_b:1\n}}.',
        'Mean {{q:ev_b:1',
        'Mean q:ev_b:1}}.'
      ];
      for (const text of badTokens) {
        expectFail({ answer: text }, /Malformed reference token|asserts invented numeric stat|asserts unknown or omitted evidence reference/);
      }
    });

    test('distinct hierarchy paths identify total vs internal gap, from/to, first/latest and day/night', () => {
      const total = tok('duration.total_hours');
      const internal = tok('duration.internal_gaps.total_hours');
      const from = tok('first.value');
      const to = tok('latest.value');
      const day = tok('day.mean');
      const night = tok('night.mean');

      const out = validateModelResponse(build({
        answer: `Duration was ${total} with internal gap ${internal}. First was ${from} and latest was ${to}. Day mean ${day} and night mean ${night}.`,
        findings: [{
          title: `Day ${day} night ${night}`,
          detail: `Gap was ${internal}.`,
          evidence_ids: ['ev_b'],
          review_order: 'Context',
          confidence: 'Low'
        }]
      }), ids, { question: 'q', evidenceMap: map });

      expect(out.answer).toBe('Duration was 168h with internal gap 2h. First was 23.1C and latest was 24.4C. Day mean 25C and night mean 21C.');
      expect(out.evidence_backed_findings[0].title).toBe('Day 25C night 21C');
      expect(out.evidence_backed_findings[0].detail).toBe('Gap was 2h.');

      // Reference pointing beyond the extracted count fails closed with unsupported quantity.
      const absent = inv().length + 1;
      expectFail({ answer: `Mean {{q:ev_b:${absent}}}.` }, 'asserts unknown or omitted evidence reference');
    });
  });
});
