'use strict';

const { mockGoogleTurnResponse } = require('./keeper-ai-quantity-fixture');

function candidateEnvelope(payload) {
  return mockGoogleTurnResponse(payload);
}

function baseReportResponse(payload = {}) {
  return {
    answer: payload.answer || 'Default grounded synthesized answer.',
    evidence_backed_findings: payload.findings || [
      {
        title: 'Finding title',
        detail: 'Finding detail grounded in evidence.',
        evidence_ids: payload.evidence_ids || ['ev_test_1'],
        review_order: 'Review first',
        confidence: 'High'
      }
    ],
    missing_limited_evidence: payload.missing || [],
    manual_questions_checks: payload.checks || [],
    approved_source_views: payload.approved_source_views !== undefined
      ? payload.approved_source_views
      : (payload.views !== undefined ? payload.views : ['ev_test_1'])
  };
}

// Dense producer-shaped report: three probes x two metrics of 24 hourly bins plus day/night and
// a comparison. This is the baseline that must retain all 19 facts with no omissions.
function denseHourlyReport() {
  const bins = base => Array.from({ length: 24 }, (_, h) => ({
    label: `${String(h).padStart(2, '0')}:00`,
    mean: base + h / 100,
    median: base,
    min: base - 2.05,
    max: base + 2.31,
    q25: base - 0.6,
    q75: base + 1.2,
    iqr: 1.8,
    n: 12
  }));
  const series = [1, 2, 3].map(i => ({
    series_id: `s${i}`,
    name: `Probe ${i}`,
    metrics: {
      temp_c: {
        day_night: { day: { mean: 25.1, median: 25, n: 40 }, night: { mean: 21.2, median: 21, n: 40 }, day_mean_minus_night_mean: 3.9 },
        local_hourly_profile: { status: 'available', bins: bins(24) }
      },
      humidity_pct: { local_hourly_profile: { status: 'available', bins: bins(70) } }
    }
  }));
  const probes = [1, 2, 3].map(i => ({
    series_id: `s${i}`,
    name: `Probe ${i}`,
    metrics: {
      temp_c: {
        sample_count: 2000,
        sample_stats: { min: 20.1, max: 29.3, mean: 24.37, median: 24.2, q25: 23, q75: 25.6, iqr: 2.6 },
        cadence: { cadence_minutes: 5 },
        duration: { total_hours: 168, leading_gap_hours: 0, trailing_gap_hours: 1.5, internal_gaps: { total_hours: 2, max_hours: 1 } },
        first: { value: 23.1, timestamp: '2026-01-01T00:00:00Z' },
        latest: { value: 24.4, timestamp: '2026-01-07T23:55:00Z' }
      },
      humidity_pct: { sample_count: 2000, sample_stats: { min: 55, max: 91, mean: 72.4, median: 72, q25: 66, q75: 79, iqr: 13 } }
    }
  }));
  return {
    scope: { id: 't1', name: 'T1' },
    period: { startDate: '2026-01-01', endDate: '2026-01-07', timezone: 'UTC' },
    temperature_unit: 'c',
    sections: [{ key: 'targets', label: 'Configured targets', state: 'included',
      records: [{ temperature_day: { min_c: 24, max_c: 28 }, humidity_day: { min_pct: 60, max_pct: 80 } }] }],
    telemetry: {
      summary: { windows: [{ window: '7d', probes }] },
      details: { evidence: { windows: [{ window: '7d', series }] } }
    },
    changes: {
      climate: {
        status: 'available',
        comparisons: [{ series_id: 's1', name: 'Probe 1', metric: 'temp_c', unit: 'C', status: 'available',
          from: { value: 24.1 }, to: { value: 24.9 }, delta: 0.8, comparable_complete_dates: 6, expected_complete_dates: 7 }]
      }
    }
  };
}

module.exports = {
  candidateEnvelope,
  baseReportResponse,
  denseHourlyReport
};
