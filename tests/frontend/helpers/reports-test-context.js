import { readFileSync } from 'node:fs';
import { vi } from 'vitest';
import { createInitialAppState } from '../../../public/app/app-state.js';
import { bindReports, enterReports } from '../../../public/app/features/reports/index.js';
import { REPORT_SECTIONS } from '../../../public/app/features/reports/view-model.js';

export const element = id => document.getElementById(id);

export const deferred = () => {
  let resolve;
  let reject;
  const promise = new Promise((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
};

export const selected = scopeId => ({
  scopeId,
  range: { timeframe: '30' },
  sections: Object.fromEntries(REPORT_SECTIONS.map(([key]) => [key, true]))
});

export const metric = (min, max, mean = 24) => ({
  sample_count: 12,
  sample_stats: { count: 12, min, max, mean, median: mean, iqr: 2 },
  cadence: { available: true, cadence_ms: 7200000 },
  duration: { available: true, coverage_pct: 85, known_duration_ms: 73440000, known_duration_hours: 20.4 },
  first: { timestamp: '2026-07-09T12:00:00Z', value: min },
  latest: { timestamp: '2026-07-10T10:00:00Z', value: max }
});

export function changes() {
  const comparison = {
    series_id: 'upper',
    name: 'Upper air',
    status: 'available',
    reason: null,
    metric: 'temp_c',
    unit: 'C',
    delta_unit: 'C',
    continuity: 'continuous',
    expected_complete_dates: 29,
    comparable_complete_dates: 2,
    from: { date: '2026-06-11', value: 24, n: 10, supported_ms: 43200000, duration_ms: 86400000, coverage_pct: 50 },
    to: { date: '2026-07-09', value: 24.04, n: 12, supported_ms: 64800000, duration_ms: 86400000, coverage_pct: 75 },
    delta: 0.04
  };
  return {
    climate: { status: 'partial', reason: 'partial_measurement_coverage', comparisons: [comparison] },
    reference: { status: 'unavailable', reason: 'not_configured', source_id: null, source_name: null, comparisons: [] },
    configuration: {
      status: 'available',
      reason: null,
      events: [{
        timestamp: '2026-07-01T12:00:00Z',
        category: 'schedules',
        field: 'fans.schedule',
        action: 'update',
        old_value: null,
        new_value: 'Keeper note 2.345',
        old_value_available: true,
        new_value_available: true
      }],
      provenance: {
        source: 'enclosure_change_log',
        retention_limit: 100,
        retained_count: 100,
        invalid_timestamp_count: 1,
        historic_completeness: 'unknown'
      }
    }
  };
}

export function report(scopeId = 'orchard', overrides = {}) {
  return {
    contract_version: 'keeper-report-v1',
    scope: { id: scopeId, name: 'Example orchard', kind: 'enclosure' },
    period: {
      startDate: '2026-06-11',
      endDate: '2026-07-10',
      timezone: 'Etc/UTC',
      instantIso: '2026-07-10T12:00:00Z',
      finalDatePartial: true
    },
    temperature_unit: 'c',
    markdown: '# Exact evidence\n\nKeep every line.\n',
    sections: REPORT_SECTIONS.map(([key, label]) => ({
      key,
      label,
      state: 'included',
      reason: null,
      records: [],
      markdown: `## ${label}\n`
    })),
    telemetry: {
      summary: {
        as_of: '2026-07-10T12:00:00Z',
        timezone: 'Etc/UTC',
        selected_days: 30,
        history_status: 'ok',
        latest_status: 'unavailable',
        probe_count: 1,
        windows: [{
          window: { id: 'rolling_24h', label: 'Rolling 24h', available: true, start_at: '2026-07-09T12:00:00Z', end_at: '2026-07-10T12:00:00Z' },
          schedule: { available: false, reason: 'no_saved_schedules' },
          probes: [{
            series_id: 'upper',
            name: 'Upper ledge',
            purpose: null,
            recorded_label: 'upper',
            metrics: { temp_c: metric(21.1, 28.2), humidity_pct: metric(65.2, 79.999, 72) }
          }]
        }]
      },
      details: { history: { status: 'ok' }, latest: { status: 'unavailable' }, evidence: { windows: [] } }
    },
    ...overrides
  };
}

export const snapshot = (data = report(), overrides = {}) => ({
  contract_version: 'keeper-report-latest-v1', scope: { id: data.scope.id, kind: data.scope.kind },
  status: 'saved', saved_at: '2026-07-10T12:00:01Z', report: data, ...overrides
});
export const absent = (scopeId = 'orchard') => ({ contract_version: 'keeper-report-latest-v1',
  scope: { id: scopeId, kind: 'enclosure' }, status: 'absent', saved_at: null, report: null });

export function setupReportsTestContext({ auth, requestWeeklyReport } = {}) {
  localStorage.clear();
  document.body.innerHTML = readFileSync('public/html/06-tab-report.html', 'utf8');
  const ctx = {
    state: createInitialAppState(),
    deps: {
      document,
      window,
      requestWeeklyReport,
       requestReport: vi.fn(async () => snapshot()),
       requestLatestReport: vi.fn(async ({ scopeId }) => absent(scopeId)),
      requestReportProgress: vi.fn(async () => ({
        status: 'generating',
        step: 2,
        total_steps: 5,
        action: 'Reading retained telemetry…'
      })),
      syncReportsScopeToUrl: vi.fn(),
      getActiveTabId: vi.fn(() => 'tab-reports')
    },
    actions: {}
  };
  if (auth) ctx.state.auth = auth;
  ctx.state.activeTerrarium = 'orchard';
  ctx.state.terrariumsRegistry = [
    { id: 'orchard', name: 'Example orchard' },
    { id: 'room', name: 'Room reference', role: 'reference' }
  ];
  const controller = new AbortController();
  bindReports(ctx, ctx.deps, { signal: controller.signal });
  enterReports(ctx);
  URL.createObjectURL = vi.fn(() => 'blob:report');
  URL.revokeObjectURL = vi.fn();
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
  return { ctx, controller };
}

export function teardownReportsTestContext(controller) {
  controller?.abort();
  vi.restoreAllMocks();
  vi.useRealTimers();
}

export function change(id, value) {
  const field = element(id);
  if (field.type === 'checkbox') field.checked = value;
  else field.value = value;
  field.dispatchEvent(new Event('change', { bubbles: true }));
}

export function submit() {
  element('reports-form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
}
