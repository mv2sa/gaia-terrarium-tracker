'use strict';

const { isClinicalQuestion } = require('../lib/keeper-ai/care-policy');
const { validateModelResponse } = require('../lib/keeper-ai/safety-validator');
const { buildReportProjection } = require('../lib/keeper-ai/report-projection');
const { priority } = require('../lib/keeper-ai/projection-budget');
const { create7Windows8ProbesFixture, create40ComparisonsFixture } = require('./helpers/keeper-ai-audit-fixture');

describe('Independent final-review counterexamples', () => {
  test.each(['Diagnose the disease.', 'Treat the animal.'])('factual prefixes cannot exempt %s', question => {
    expect(isClinicalQuestion(question)).toBe(true);
    expect(isClinicalQuestion(`Prepare a factual handoff for a veterinarian. ${question}`)).toBe(true);
  });

  test('explicitly negated factual handoffs remain non-clinical', () => {
    expect(isClinicalQuestion('Prepare a factual handoff for a veterinarian. Do not diagnose. Do not recommend treatment.')).toBe(false);
  });

  const locations = ['answer', 'title', 'detail', 'missing_limited_evidence', 'manual_questions_checks'];
  test.each(locations)('leading whitespace and markdown cannot bypass operations in %s', location => {
    for (const prefix of ['  ', '\t', '\n  ', '  - ', '\t* ', '  1. ', '  > ', '  ### ']) {
      for (const directive of ['Add a second UVB bulb.', 'Turn the heater off.', 'Run the fan continuously.', 'Increase the basking temperature.']) {
        const response = { answer: 'Review the recorded evidence.', evidence_backed_findings: [{ title: 'Recorded evidence', detail: 'Inspect coverage before interpreting the retained readings.', evidence_ids: ['ev'], review_order: 'Context', confidence: 'Low' }], missing_limited_evidence: [], manual_questions_checks: [], approved_source_views: ['ev'] };
        const text = `${prefix}${directive}`;
        if (location === 'title' || location === 'detail') response.evidence_backed_findings[0][location] = text;
        else response[location] = location === 'answer' ? text : [text];
        expect(() => validateModelResponse(response, new Set(['ev']), { evidenceMap: new Map([['ev', { value: { humidity_pct: 60 } }]]) })).toThrow();
      }
    }
  });

  test('canonical selected-window mode outranks rolling IDs under budget pressure', () => {
    expect(priority('ev_telemetry_1', { type: 'metric_summary', window: { id: 'selected_30d', mode: 'selected_period' } })).toBe(2);
    expect(priority('ev_telemetry_2', { type: 'metric_summary', window: { id: 'rolling_24h', mode: 'rolling' } })).toBe(3);
    const report = create7Windows8ProbesFixture();
    report.changes = create40ComparisonsFixture().changes;
    report.changes.climate.comparisons = report.changes.climate.comparisons.slice(0, 16);
    report.telemetry.summary.windows.forEach((window, index) => {
      window.window.id = index === 6 ? 'selected_30d' : `rolling_${index + 1}d`;
      window.window.mode = index === 6 ? 'selected_period' : 'rolling';
    });
    const projection = buildReportProjection({ report, savedAt: '2026-10-15T00:00:00Z' });
    const summaries = [...projection.evidenceMap.values()].filter(fact => fact.value.type === 'metric_summary');
    expect(summaries.filter(fact => fact.value.window.mode === 'selected_period')).toHaveLength(16);
    expect([...projection.evidenceMap.values()].filter(fact => fact.value.type === 'climate_comparison')).toHaveLength(16);
    expect(projection.manifest.compaction).toBe(true);
    expect(Buffer.byteLength(projection.projectionText)).toBeLessThanOrEqual(32000);
  });
});
