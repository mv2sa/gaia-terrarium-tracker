'use strict';

const KEYS = ['targets', 'schedules', 'residents', 'profiles', 'notes', 'weights', 'lengths', 'sensors', 'plants', 'cleanup_crew', 'substrate'];
const LABELS = ['Environmental targets', 'Schedules', 'Residents', 'Care profiles', 'Caretaker notes', 'Weight measurements',
  'Length measurements', 'Sensor telemetry', 'Plants', 'Cleanup crew', 'Substrate'];

function validReport(id = 'fixture-enclosure', kind = 'enclosure') {
  const instantMs = Date.parse('2026-10-15T12:00:00.000Z');
  const field = 'schedules.main_lights[0].start_time';
  const endpoint = {
    date: '2026-10-14', value: 24, n: 1, supported_ms: 86400000, duration_ms: 86400000,
    coverage_pct: 100, start_ms: Date.parse('2026-10-14T00:00:00.000Z'),
    end_ms: Date.parse('2026-10-15T00:00:00.000Z'), partial_date: false
  };
  return {
    contract_version: 'keeper-report-v1',
    scope: { id, name: 'Fixture habitat', kind },
    period: {
      timeframe: 2, timezone: 'Etc/UTC', instantMs, instantIso: new Date(instantMs).toISOString(),
      startMs: Date.parse('2026-10-14T00:00:00.000Z'), endMs: instantMs, startDate: '2026-10-14', endDate: '2026-10-15',
      finalDatePartial: true, generatedOn: 'Fixture date'
    },
    temperature_unit: 'c',
    sections: KEYS.map((key, index) => ({
      key, label: LABELS[index], state: key === 'notes' ? 'not_included' : 'included',
      reason: key === 'notes' ? 'deselected' : null,
      records: key === 'notes' ? [] : [{ evidence: `${key}-fixture` }],
      markdown: key === 'notes' ? '' : `## ${LABELS[index]}\r\nFixture evidence — ${key}\n`
    })),
    telemetry: {
      summary: {
        as_of: new Date(instantMs).toISOString(), timezone: 'Etc/UTC', selected_days: 3, temperature_unit: 'c',
        history_status: 'ok', latest_status: 'ok', probe_count: 1,
        windows: [{ window: { id: 'window-1' }, schedule: { available: true }, probes: [{
          series_id: 'probe-1', name: 'Probe 1', metrics: {
            temp_c: { sample_count: 1, sample_stats: { count: 1, mean: 24, median: 24, min: 24, max: 24, iqr: null },
              cadence: { available: true }, duration: { coverage_ms: 1 },
              latest: { timestamp: new Date(instantMs).toISOString(), ts_ms: instantMs, value: 24 },
              first: { timestamp: new Date(instantMs).toISOString(), ts_ms: instantMs, value: 24 } }
          }
        }] }]
      },
      details: {
        history: { status: 'ok', diagnostics: [] }, latest: { status: 'ok', readings: [] }, descriptors: [], evidence: null,
        event_response: null, source_exclusion_provenance: [{ reason: 'fixture-evidence', hidden: { count: 2 } }]
      }
    },
    changes: {
      climate: { status: 'unavailable', reason: 'insufficient_qualifying_dates', comparisons: [{
        series_id: 'probe-1', name: 'Probe 1', metric: 'temp_c', unit: 'C', delta_unit: 'C',
        continuity: 'continuous', status: 'unavailable', reason: 'insufficient_qualifying_dates',
        expected_complete_dates: 1, comparable_complete_dates: 1, supported_window_count: 1,
        comparison_basis: 'limited_windows', coverage_limited: true,
        limitations: ['limited_temporal_coverage', 'insufficient_qualifying_dates'],
        from: endpoint, to: null, delta: null
      }] },
      reference: { status: 'not_measured', reason: 'not_configured', comparisons: [] },
      configuration: {
        status: 'available', reason: null,
        events: [{ timestamp: '2026-10-14T12:00:00.000Z', category: 'schedule', field, action: 'added',
          summary: `Added ${field}: 08:00`, old_value: null, old_value_available: true, old_value_state: 'unset',
          new_value: '08:00', new_value_available: true, new_value_state: 'recorded' }],
        provenance: { source: 'enclosure_change_log', retention_limit: 100, retained_count: 1,
          invalid_timestamp_count: 0, excluded_count: 0, history_completeness: 'unknown' }
      }
    },
    markdown: '# Report\r\n\nExact Markdown bytes 🐸\n'
  };
}

module.exports = { validReport };
