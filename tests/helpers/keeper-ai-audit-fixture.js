'use strict';

/**
 * Fixture helpers for Keeper AI Audit Regressions test suite.
 */

function createAuditReport({
  scopeId = 'enclosure-audit-1',
  scopeName = 'Audit Rainforest Terrarium',
  temperatureUnit = 'c',
  startDate = '2026-10-01',
  endDate = '2026-10-14',
  sections = [],
  telemetry = null,
  changes = null
} = {}) {
  return {
    contract_version: 'keeper-report-v1',
    scope: { id: scopeId, name: scopeName, kind: 'enclosure' },
    period: {
      startDate,
      endDate,
      timezone: 'America/New_York',
      instantIso: `${endDate}T23:59:59.000Z`,
      finalDatePartial: false
    },
    temperature_unit: temperatureUnit,
    sections: sections.length ? sections : [
      {
        key: 'targets',
        label: 'Environmental targets',
        state: 'included',
        records: [
          {
            temperature_day: { min_c: 24, max_c: 28 },
            temperature_night: { min_c: 20, max_c: 23 },
            temperature_basking: { min_c: 29, max_c: 32 },
            humidity_day: { min_pct: 60, max_pct: 75 },
            humidity_night: { min_pct: 75, max_pct: 90 },
            source: 'manual'
          }
        ]
      },
      {
        key: 'schedules',
        label: 'Schedules',
        state: 'included',
        records: [
          {
            schedules: {
              main_lights: [{ start_time: '08:00', end_time: '20:00' }],
              misters: [{ start_time: '08:00', end_time: '08:15' }, { start_time: '19:45', end_time: '20:00' }]
            }
          }
        ]
      },
      {
        key: 'weights',
        label: 'Weight measurements',
        state: 'included',
        records: [
          { measured_date: '2026-10-12', weight_g: 45.0 }
        ]
      }
    ],
    telemetry: telemetry || {
      summary: {
        windows: [
          {
            window: { mode: 'selected_period', start: startDate, end: endDate },
            schedule: {},
            probes: [
              {
                series_id: 'probe_canopy_temp',
                name: 'Canopy Thermal Probe',
                metrics: {
                  temperature: {
                    sample_count: 1400,
                    sample_stats: { mean: 25.5, min: 21.2, max: 28.1, count: 1400 },
                    cadence: { cadence_ms: 60000 }
                  }
                }
              },
              {
                series_id: 'probe_floor_humidity',
                name: 'Floor Humidity Probe',
                metrics: {
                  humidity: {
                    sample_count: 1400,
                    sample_stats: { mean: 72.0, min: 58.5, max: 88.0, count: 1400 },
                    cadence: { cadence_ms: 60000 }
                  }
                }
              }
            ]
          }
        ]
      },
      details: {
        latest: {
          status: 'ok',
          captured_at: `${endDate}T23:55:00.000Z`,
          heater_active: false,
          readings: [
            { series_id: 'probe_canopy_temp', name: 'Canopy Thermal Probe', temp_c: 24.8, humidity_pct: 68.0 }
          ]
        },
        history: { status: 'ok' },
        event_response: {
          scheduleStatus: 'aligned',
          warnings: ['Minor mist nozzle drop at 19:45']
        }
      }
    },
    changes: changes || {
      climate: {
        status: 'available',
        reason: null,
        comparisons: [
          {
            series_id: 'probe_canopy_temp',
            name: 'Canopy Thermal Probe',
            metric: 'temp_c',
            unit: 'C',
            delta_unit: 'C',
            continuity: 'continuous',
            status: 'available',
            from: { date: startDate, value: 25.5, coverage_pct: 50 },
            to: { date: endDate, value: 25.0, coverage_pct: 75 },
            delta: -0.5,
            limitations: ['limited_temporal_coverage']
          }
        ]
      },
      configuration: {
        events: [
          {
            timestamp: '2026-10-05T10:00:00Z',
            category: 'schedule',
            field: 'schedules.misters',
            action: 'changed',
            summary: 'Extended evening mist duration by 5 minutes',
            old_display: '19:50-20:00',
            new_display: '19:45-20:00'
          }
        ]
      }
    }
  };
}

function createValidAuditResponse({
  answer = 'Canopy temperature and floor humidity stayed within configured target parameters.',
  findings = [
    {
      title: 'Canopy temperature stability',
      detail: 'Canopy temperature was observed at mean 25.5C across observation period.',
      evidence_ids: ['ev_telemetry_1'],
      review_order: 'Context',
      confidence: 'High'
    }
  ],
  missing = ['Nighttime humidity sensor reading not available.'],
  checks = ['Check recorded coverage and inspect probe connectivity at terrarium hub.'],
  views = ['ev_telemetry_1']
} = {}) {
  return {
    answer,
    evidence_backed_findings: findings,
    missing_limited_evidence: missing,
    manual_questions_checks: checks,
    approved_source_views: views
  };
}

function create40ComparisonsFixture() {
  const comparisons = Array.from({ length: 40 }, (_, i) => ({
    series_id: `probe_comp_${i + 1}`,
    name: `Comparison Sensor ${i + 1}`,
    metric: 'temp_c',
    unit: 'C',
    delta_unit: 'C',
    status: 'available',
    continuity: 'continuous',
    delta: 0.5,
    from: { date: '2026-10-01', value: 24.0, coverage_pct: 85 },
    to: { date: '2026-10-14', value: 24.5, coverage_pct: 90 }
  }));

  return createAuditReport({
    changes: {
      climate: {
        status: 'available',
        reason: null,
        comparisons
      }
    }
  });
}

function create7Windows8ProbesFixture() {
  const windows = Array.from({ length: 7 }, (_, wIdx) => {
    const startDay = String(wIdx * 2 + 1).padStart(2, '0');
    const endDay = String(wIdx * 2 + 2).padStart(2, '0');
    return {
      window: {
        id: `win_${wIdx + 1}`,
        mode: 'period_slice',
        start: `2026-10-${startDay}`,
        end: `2026-10-${endDay}`,
        duration_hours: 48
      },
      schedule: { photoperiod_hours: 12, night_hours: 12 },
      probes: Array.from({ length: 8 }, (_, pIdx) => ({
        series_id: `probe_${pIdx + 1}`,
        name: `Probe ${pIdx + 1}`,
        metrics: {
          temp_c: {
            sample_count: 2880,
            sample_stats: { mean: 25.0 + pIdx * 0.5, min: 20.0, max: 30.0 },
            cadence: { cadence_ms: 60000 }
          },
          humidity_pct: {
            sample_count: 2880,
            sample_stats: { mean: 65.0 + pIdx * 1.0, min: 50.0, max: 80.0 },
            cadence: { cadence_ms: 60000 }
          }
        }
      }))
    };
  });

  return createAuditReport({
    telemetry: {
      summary: { windows },
      details: {
        latest: {
          status: 'ok',
          captured_at: '2026-10-14T23:55:00.000Z',
          heater_active: true,
          readings: [
            { series_id: 'probe_1', name: 'Probe 1', temp_c: 25.2, humidity_pct: 66.0 }
          ]
        }
      }
    }
  });
}

module.exports = {
  createAuditReport,
  createValidAuditResponse,
  create40ComparisonsFixture,
  create7Windows8ProbesFixture
};
