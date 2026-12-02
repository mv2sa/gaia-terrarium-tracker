import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { validateReport } from '../../public/app/features/reports/view-model.js';
import { generateReport } from '../../public/app/features/reports/request.js';
import { report, selected, snapshot, setupReportsTestContext, teardownReportsTestContext } from './helpers/reports-test-context.js';

const START = Date.parse('2026-06-11T00:00:00Z');
const END = Date.parse('2026-07-10T12:00:00Z');
const criteria = {
  max_window_ms: 2_400_000, max_gap_ms: 1_200_000, min_readings: 3, thresholds: { temp_c: 2, humidity_pct: 10 }
};

function measured(start_value, end_value) {
  return {
    status: 'detected', evaluated_ms: 1_200_000,
    changes: [{ start_ms: START, end_ms: START + 600_000, start_value, end_value,
      delta: end_value - start_value, elapsed_ms: 600_000, reading_count: 3 }]
  };
}

const noChanges = { status: 'no_qualifying_changes', evaluated_ms: 60_000, changes: [] };
const insufficient = { status: 'insufficient_evidence', evaluated_ms: 0, changes: [] };

function fixture() {
  const data = report('orchard', { temperature_unit: 'f' });
  Object.assign(data.period, { startMs: START, endMs: END });
  data.telemetry.details.rapid_changes = {
    contract_version: 'report-rapid-changes-v1', criteria,
    probes: [
      { series_id: 'u', name: 'Upper <img src=x>', recorded_label: 'u', metrics: { temp_c: measured(20, 24), humidity_pct: measured(65, 50) } },
      { series_id: 'l', name: 'Lower', recorded_label: 'Lower', metrics: { temp_c: noChanges, humidity_pct: insufficient } }
    ]
  };
  return data;
}

let ctx;
let controller;
beforeEach(() => {
  ({ ctx, controller } = setupReportsTestContext());
  ctx.state.reportsView.ports = { ...ctx.state.reportsView.ports, requestReport: async args => ({
    ...await ctx.deps.requestReport(args), report_id: args.reportId
  }) };
});
afterEach(() => teardownReportsTestContext(controller));

const rapidPanel = () => [...document.querySelectorAll('#reports-summary section > h3')]
  .find(heading => heading.textContent === 'Rapid changes')?.parentElement;

async function generate(data) {
  ctx.deps.requestReport.mockResolvedValue(snapshot(data));
  await generateReport(ctx, selected('orchard'));
  return rapidPanel();
}

it('shows the same measured endpoints, sign, coverage and reading count with the saved display unit', async () => {
  const data = fixture();
  const original = JSON.stringify(data);
  const panel = await generate(data);
  expect(panel.textContent).toContain('Upper <img src=x> (u)');
  expect(panel.querySelector('img')).toBeNull();
  expect(panel.textContent).toContain('3.6 °F or 10 RH percentage points within 40 minutes');
  expect(panel.textContent).toContain('<0.1% of the selected period evaluated.');
  expect(panel.textContent).toContain('No qualifying changes in evaluated intervals.');
  expect(panel.textContent).toContain('Insufficient comparable readings.');
  expect(panel.querySelectorAll('ul li')).toHaveLength(0);
  const disclosures = panel.querySelectorAll('[data-rapid-change-metric]');
  for (const details of disclosures) {
    expect(details.open).toBe(false);
    details.querySelector('summary').click();
  }
  await vi.waitFor(() => expect(panel.querySelectorAll('ul li')).toHaveLength(2));
  const [rise, drop] = panel.querySelectorAll('ul li');
  expect(rise.textContent).toContain('+7.2 °F over 10 min · 3 readings');
  expect(rise.textContent).toContain('2026-06-11T00:00:00.000Z · 68 °F');
  expect(rise.textContent).toContain('2026-06-11T00:10:00.000Z · 75.2 °F');
  expect(drop.textContent).toContain('-15 percentage points over 10 min · 3 readings');
  expect(drop.textContent).toContain('2026-06-11T00:00:00.000Z · 65% RH');
  expect(drop.textContent).toContain('2026-06-11T00:10:00.000Z · 50% RH');
  expect(rise.closest('details').open).toBe(true);
  expect(ctx.state.reportsView.result.markdown).toBe(data.markdown);
  expect(JSON.stringify(data)).toBe(original);
});

it('loads additional saved events locally in order and leaves focus on the newly visible evidence', async () => {
  const data = fixture();
  const metric = data.telemetry.details.rapid_changes.probes[0].metrics.temp_c;
  const [first] = metric.changes;
  metric.changes = Array.from({ length: 52 }, (_, i) => ({
    ...first, start_ms: first.start_ms + i * 3_600_000, end_ms: first.end_ms + i * 3_600_000
  }));
  metric.evaluated_ms = 52 * first.elapsed_ms;
  const panel = await generate(data);
  const details = panel.querySelector('[data-rapid-change-metric="temp_c"]');
  expect(details.querySelector('summary').textContent).toBe('52 measured changes');
  details.querySelector('summary').click();
  await vi.waitFor(() => expect(details.querySelectorAll('li')).toHaveLength(50));
  details.querySelector('button').click();
  expect(details.querySelectorAll('li')).toHaveLength(52);
  expect(details.querySelector('button').hidden).toBe(true);
  expect(document.activeElement).toBe(details.querySelectorAll('li')[50]);
  expect(document.activeElement.querySelector('time').dateTime).toBe(new Date(metric.changes[50].start_ms).toISOString());
  expect(ctx.deps.requestReport).toHaveBeenCalledTimes(1);
});

it('shows the insufficient state with no historical probe evidence and accepts older snapshots', async () => {
  const data = fixture();
  data.telemetry.details.rapid_changes.probes = [];
  expect((await generate(data)).textContent).toContain('Insufficient comparable readings in the selected period.');
  expect(await generate(report('orchard'))).toBeUndefined();
});

it('rejects malformed present evidence rather than constructing inconsistent cards', () => {
  const incorrect = [
    data => { data.period.startMs = null; },
    data => { data.telemetry.details.rapid_changes = null; },
    data => { data.telemetry.details.rapid_changes.criteria.thresholds.temp_c = NaN; },
    data => { data.telemetry.details.rapid_changes.probes[0].metrics.temp_c.status = 'insufficient_evidence'; },
    data => { data.telemetry.details.rapid_changes.probes[0].metrics.temp_c.changes[0].start_ms = -1; },
    data => { data.telemetry.details.rapid_changes.probes[1].metrics.humidity_pct = null; },
    data => { data.telemetry.details.rapid_changes.probes[1].metrics.humidity_pct.status = 'no_qualifying_changes'; }
  ];
  for (const mutate of incorrect) {
    const data = structuredClone(fixture());
    mutate(data);
    expect(() => validateReport(data, 'orchard')).toThrow('REPORT_RESPONSE_INVALID');
  }
});

it('renders drift and saved targets before contextual rapid events', async () => {
  const data = structuredClone(fixture());
  const evidence = data.telemetry.details.rapid_changes;
  evidence.contract_version = 'report-rapid-changes-v2';
  for (const { metrics } of evidence.probes) for (const metric of Object.values(metrics)) {
    Object.assign(metric, { candidate_count: metric.changes.length, compared_count: metric.changes.length, drift: [] });
    for (const change of metric.changes) Object.assign(change, { baseline_days: 12, baseline_upper: 1 });
  }
  const humidity = evidence.probes[0].metrics.humidity_pct;
  humidity.drift.push({
    phase: 'day', status: 'available', target: { min: 60, max: 80 }, from: 68, to: 58, expected_days: 9,
    early_days: 8, late_days: 9, early_start: '2026-06-11', early_end: '2026-06-19', late_start: '2026-07-01', late_end: '2026-07-09'
  });
  humidity.candidate_count += 2;
  Object.assign(evidence.probes[1].metrics.temp_c, { status: 'insufficient_history', candidate_count: 1 });
  await generate(data);
  const sections = [...document.querySelectorAll('#reports-summary section > h3')];
  const driftIndex = sections.findIndex(heading => heading.textContent === 'Temperature and humidity drift');
  expect(driftIndex).toBeGreaterThanOrEqual(0);
  const drift = sections[driftIndex].parentElement;
  expect(drift.textContent).toContain('68% RH → 58% RH · -10 percentage points');
  expect(drift.textContent).toContain('Currently saved target · 60% RH to 80% RH');
  expect(drift.textContent).toContain('8/9 days');
  expect(sections[driftIndex + 1].textContent).toBe('Unexpected rapid changes');
  const panel = sections[driftIndex + 1].parentElement;
  expect(panel.textContent).toContain('Insufficient comparable history to judge 2 rapid changes.');
  expect(panel.textContent).toContain('Insufficient comparable history to judge 1 rapid change.');
  expect(panel.textContent).not.toContain('No unexpected rapid changes identified');
  panel.querySelector('[data-rapid-change-metric="humidity_pct"] summary').click();
  await vi.waitFor(() => expect(panel.textContent).toContain('12 comparable days'));
});
