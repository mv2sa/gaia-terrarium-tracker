'use strict';

const {
  safeTableCell,
  formatEndpointSummary,
  formatComparisonsTable,
  formatClimateComparisonsMarkdown,
  formatReferenceComparisonsMarkdown,
  formatConfigurationChangesMarkdown,
  renderReportChangesMarkdown
} = require('../lib/report-changes-markdown');

describe('report-changes-markdown', () => {
  describe('safeTableCell', () => {
    test('handles null and undefined', () => {
      expect(safeTableCell(null)).toBe('');
      expect(safeTableCell(undefined)).toBe('');
    });

    test('protects literal inequalities before escaping table cells', () => {
      expect(safeTableCell('<80% RH')).toBe('&lt;80% RH');
      expect(safeTableCell('>80% RH')).toBe('&gt;80% RH');
      expect(safeTableCell('+<0.1')).toBe('+&lt;0.1');
      expect(safeTableCell('<100%')).toBe('&lt;100%');
    });
  });

  describe('formatEndpointSummary', () => {
    test('returns em-dash for null or non-finite endpoint', () => {
      expect(formatEndpointSummary(null, 'temp_c', 'c')).toBe('—');
      expect(formatEndpointSummary({}, 'temp_c', 'c')).toBe('—');
      expect(formatEndpointSummary({ value: NaN }, 'temp_c', 'c')).toBe('—');
    });

    test('formats valid endpoint summary for temperature and humidity', () => {
      const endpoint = {
        date: '2026-10-01',
        value: 24.5,
        n: 100,
        coverage_pct: 99.8,
        supported_ms: 86400000,
        duration_ms: 86400000
      };
      expect(formatEndpointSummary(endpoint, 'temp_c', 'c'))
        .toBe('24.5 °C (n=100, 99.8% cov, 24 h/24 h)');
      expect(formatEndpointSummary(endpoint, 'temp_c', 'f'))
        .toBe('76.1 °F (n=100, 99.8% cov, 24 h/24 h)');
      expect(formatEndpointSummary({ value: 65, n: 50 }, 'humidity_pct', 'c'))
        .toBe('65% RH (n=50, — cov, —/—)');
    });
  });

  describe('formatComparisonsTable', () => {
    test('formats comparisons table with default options', () => {
      const comparisons = [
        {
          series_id: 'probe-1',
          name: 'Basking Probe',
          metric: 'temp_c',
          continuity: 'continuous',
          expected_complete_dates: 7,
          comparable_complete_dates: 7,
          from: { date: '2026-10-01', value: 24.0, n: 288, coverage_pct: 100, supported_ms: 86400000, duration_ms: 86400000 },
          to: { date: '2026-10-07', value: 26.5, n: 288, coverage_pct: 99.5, supported_ms: 86400000, duration_ms: 86400000 },
          delta: 2.5,
          status: 'available'
        }
      ];
      const table = formatComparisonsTable(comparisons);
      expect(table).toContain('Basking Probe');
      expect(table).toContain('+2.5 °C');
    });

    test('handles fallback series names and missing from/to date and n', () => {
      const emptyTable = formatComparisonsTable(null);
      expect(emptyTable).toContain('| Series | Metric |');

      const comparisons = [
        {
          name: '',
          series_id: '',
          metric: 'temp_c',
          continuity: 'continuous',
          expected_complete_dates: null,
          comparable_complete_dates: null,
          from: { date: '', value: 24.0, n: null, coverage_pct: null },
          to: { date: '', value: 26.5, n: null, coverage_pct: null },
          delta: 2.5,
          status: 'available'
        }
      ];
      const table = formatComparisonsTable(comparisons, { temperatureUnit: 'c' });
      expect(table).toContain('unknown');
      expect(table).toContain('n=0');
    });
  });

  describe('formatClimateComparisonsMarkdown', () => {
    test('handles not_included status with and without reason', () => {
      expect(formatClimateComparisonsMarkdown(null)).toContain('Climate comparisons not included');
      expect(formatClimateComparisonsMarkdown({ status: 'not_included' })).toContain('Climate comparisons not included');
      expect(formatClimateComparisonsMarkdown({ status: 'not_included', reason: 'deselected' })).toContain('(deselected)');
    });

    test('handles not_measured status with and without reason', () => {
      expect(formatClimateComparisonsMarkdown({ status: 'not_measured' })).toContain('Climate comparisons not measured');
      expect(formatClimateComparisonsMarkdown({ status: 'not_measured', reason: 'not_configured' })).toContain('(not_configured)');
      expect(formatClimateComparisonsMarkdown({ status: 'not_measured', reason: '' })).toBe('- *Climate comparisons not measured.*\n\n');
    });

    test('handles unavailable status without comparisons', () => {
      expect(formatClimateComparisonsMarkdown({ status: 'unavailable', comparisons: [] })).toContain('Climate comparisons unavailable');
      expect(formatClimateComparisonsMarkdown({ status: 'unavailable', reason: 'source_unavailable', comparisons: [] })).toContain('(source_unavailable)');
      expect(formatClimateComparisonsMarkdown({ status: 'unavailable', reason: '', comparisons: [] })).toBe('- *Climate comparisons unavailable.*\n\n');
    });

    test('handles empty status', () => {
      expect(formatClimateComparisonsMarkdown({ status: 'empty' })).toContain('No sensor readings in this range to compare');
    });

    test('renders comparisons table even when unavailable if comparisons exist (e.g. series_changed)', () => {
      const climate = {
        status: 'unavailable',
        reason: 'series_changed',
        comparisons: [
          {
            series_id: 'probe-changed',
            name: 'Changed Probe',
            metric: 'temp_c',
            continuity: 'series_changed',
            expected_complete_dates: 7,
            comparable_complete_dates: 7,
            from: { date: '2026-10-01', value: 24.0, n: 24, coverage_pct: 100, supported_ms: 86400000, duration_ms: 86400000 },
            to: { date: '2026-10-07', value: 26.0, n: 24, coverage_pct: 100, supported_ms: 86400000, duration_ms: 86400000 },
            delta: null,
            status: 'unavailable',
            reason: 'series_changed'
          }
        ]
      };
      const md = formatClimateComparisonsMarkdown(climate);
      expect(md).toContain('### Sensor Climate Comparisons');
      expect(md).toContain('Changed Probe');
      expect(md).toContain('Unavailable (series_changed)');
    });

    test('renders comparisons table with temperatures and humidity in Celsius and Fahrenheit', () => {
      const climate = {
        status: 'available',
        comparisons: [
          {
            series_id: 'probe-1',
            name: 'Basking Probe',
            metric: 'temp_c',
            continuity: 'continuous',
            expected_complete_dates: 7,
            comparable_complete_dates: 7,
            from: { date: '2026-10-01', value: 24.0, n: 288, coverage_pct: 100 },
            to: { date: '2026-10-07', value: 26.5, n: 288, coverage_pct: 99.5 },
            delta: 2.5,
            status: 'available'
          },
          {
            series_id: 'probe-2',
            name: 'Cool Probe',
            metric: 'humidity_pct',
            continuity: 'continuous',
            expected_complete_dates: 7,
            comparable_complete_dates: 6,
            from: { date: '2026-10-01', value: 65, n: 280 },
            to: { date: '2026-10-07', value: 60, n: 280 },
            delta: -5,
            status: 'available'
          },
          {
            series_id: 'probe-3',
            metric: 'temp_c',
            continuity: 'series_changed',
            expected_complete_dates: 7,
            comparable_complete_dates: 5,
            from: null,
            to: null,
            delta: null,
            status: 'unavailable',
            reason: 'series_changed'
          },
          {
            series_id: 'probe-4',
            name: null,
            metric: 'temp_c',
            continuity: null,
            expected_complete_dates: null,
            comparable_complete_dates: null,
            from: { date: null, value: null },
            to: { date: null, value: null },
            delta: null,
            status: 'unavailable',
            reason: null
          }
        ]
      };

      const mdC = formatClimateComparisonsMarkdown(climate, { temperatureUnit: 'c' });
      expect(mdC).toContain('### Sensor Climate Comparisons');
      expect(mdC).toContain('Basking Probe');
      expect(mdC).toContain('Air temp (°C)');
      expect(mdC).toContain('+2.5 °C');
      expect(mdC).toContain('Relative humidity');
      expect(mdC).toContain('-5 percentage points');
      expect(mdC).toContain('Unavailable (series_changed)');

      const mdF = formatClimateComparisonsMarkdown(climate, { temperatureUnit: 'f' });
      expect(mdF).toContain('Air temp (°F)');
      expect(mdF).toContain('+4.5 °F');

      const nonArray = formatClimateComparisonsMarkdown({ status: 'available', comparisons: null });
      expect(nonArray).toContain('### Sensor Climate Comparisons');
    });
  });

  describe('formatReferenceComparisonsMarkdown', () => {
    test('handles not_included and not_measured with and without reason', () => {
      expect(formatReferenceComparisonsMarkdown(null)).toContain('Room reference comparisons not included');
      expect(formatReferenceComparisonsMarkdown({ status: 'not_included' })).toContain('Room reference comparisons not included');
      expect(formatReferenceComparisonsMarkdown({ status: 'not_included', reason: 'reference_scope' })).toContain('(reference_scope)');
      expect(formatReferenceComparisonsMarkdown({ status: 'not_measured' })).toContain('Room reference comparisons not measured');
      expect(formatReferenceComparisonsMarkdown({ status: 'not_measured', reason: 'not_configured' })).toContain('(not_configured)');
      expect(formatReferenceComparisonsMarkdown({ status: 'not_measured', reason: '' })).toBe('- *Room reference comparisons not measured.*\n\n');
    });

    test('handles unavailable and empty statuses without comparisons with and without source metadata and reason', () => {
      const unavailableWithReason = formatReferenceComparisonsMarkdown({
        status: 'unavailable',
        source_name: 'Room Ambient',
        reason: 'no_rows',
        comparisons: []
      });
      expect(unavailableWithReason).toContain('**Source:** Room Ambient');
      expect(unavailableWithReason).toContain('Room reference comparisons unavailable (no_rows)');

      const unavailableWithoutReason = formatReferenceComparisonsMarkdown({
        status: 'unavailable',
        comparisons: []
      });
      expect(unavailableWithoutReason).toBe('### Room Reference (Ambient) Comparisons\n\n- *Room reference comparisons unavailable.*\n\n');

      const empty = formatReferenceComparisonsMarkdown({
        status: 'empty',
        source_id: 'ambient-ref',
        comparisons: []
      });
      expect(empty).toContain('**Source:** ambient-ref');
      expect(empty).toContain('No room reference readings in this range to compare');

      const emptyNoSource = formatReferenceComparisonsMarkdown({
        status: 'empty'
      });
      expect(emptyNoSource).toBe('### Room Reference (Ambient) Comparisons\n\n- *No room reference readings in this range to compare.*\n\n');
    });

    test('renders available ambient comparisons table', () => {
      const reference = {
        status: 'available',
        source_name: 'Room Sensor',
        comparisons: [
          {
            series_id: 'ambient-probe',
            name: 'Ambient Room',
            metric: 'temp_c',
            continuity: 'continuous',
            expected_complete_dates: 7,
            comparable_complete_dates: 7,
            from: { date: '2026-10-01', value: 20.0, n: 288, coverage_pct: 100 },
            to: { date: '2026-10-07', value: 21.0, n: 288, coverage_pct: 100 },
            delta: 1.0,
            status: 'available'
          }
        ]
      };

      const md = formatReferenceComparisonsMarkdown(reference, { temperatureUnit: 'c' });
      expect(md).toContain('### Room Reference (Ambient) Comparisons');
      expect(md).toContain('**Source:** Room Sensor');
      expect(md).toContain('Ambient Room');
      expect(md).toContain('+1 °C');
    });
  });

  describe('formatConfigurationChangesMarkdown', () => {
    test('handles not_included, unavailable, and empty statuses with and without reason', () => {
      expect(formatConfigurationChangesMarkdown(null)).toContain('Configuration change events not included');
      expect(formatConfigurationChangesMarkdown({ status: 'not_included' })).toContain('Configuration change events not included');
      expect(formatConfigurationChangesMarkdown({ status: 'not_included', reason: 'deselected' })).toContain('(deselected)');
      expect(formatConfigurationChangesMarkdown({ status: 'unavailable' })).toContain('Configuration change events unavailable');
      expect(formatConfigurationChangesMarkdown({ status: 'unavailable', reason: 'baseline_unavailable' })).toContain('(baseline_unavailable)');
      expect(formatConfigurationChangesMarkdown({ status: 'unavailable', reason: '' })).toBe('- *Configuration change events unavailable.*\n\n');
      expect(formatConfigurationChangesMarkdown({ status: 'unavailable', reason: 'source_unavailable', provenance: { source: 'enclosure_change_log', retained_count: 5 } }))
        .toContain('> Provenance: source enclosure_change_log, limit 100, retained 5, excluded 0, invalid timestamps 0, completeness unknown.');
      expect(formatConfigurationChangesMarkdown({ status: 'empty' })).toContain('No retained configuration changes recorded in this range.');
      expect(formatConfigurationChangesMarkdown({ status: 'empty', provenance: { source: 'enclosure_change_log', retained_count: 100 } }))
        .toContain('> Provenance: source enclosure_change_log, limit 100, retained 100, excluded 0, invalid timestamps 0, completeness unknown.');
    });

    test('renders configuration events table with display strings and provenance', () => {
      const configuration = {
        status: 'available',
        events: [
          {
            timestamp: '2026-10-02T12:00:00Z',
            category: 'schedule',
            field: 'schedules.main_lights',
            action: 'changed',
            old_value: '08:00 - 20:00',
            old_value_state: 'recorded',
            new_value: '07:30 - 19:30',
            new_value_state: 'recorded',
            old_display: '08:00 - 20:00',
            new_display: '07:30 - 19:30',
            summary: 'Adjusted photoperiod'
          },
          {
            timestamp: null,
            category: null,
            field: 'enclosure.environment_targets.temperature_day.min_c',
            action: null,
            old_value: 20,
            old_value_state: 'recorded',
            old_value_available: true,
            new_value: 22.22,
            new_value_state: 'recorded',
            new_value_available: true,
            summary: null
          }
        ],
        provenance: {
          source: 'enclosure_change_log',
          retention_limit: 100,
          retained_count: 5,
          excluded_count: 0,
          invalid_timestamp_count: 0,
          history_completeness: 'complete'
        }
      };

      const md = formatConfigurationChangesMarkdown(configuration, { temperatureUnit: 'f' });
      expect(md).toContain('### Configuration & Baseline Changes');
      expect(md).toContain('08:00 - 20:00 → 07:30 - 19:30');
      expect(md).toContain('Adjusted photoperiod');
      expect(md).toContain('68 °F → 72 °F');
      expect(md).toContain('> Provenance: source enclosure_change_log, limit 100, retained 5, excluded 0, invalid timestamps 0, completeness complete.');

      const withEmptyProv = formatConfigurationChangesMarkdown({
        status: 'available',
        events: [
          {
            field: null
          }
        ],
        provenance: {}
      });
      expect(withEmptyProv).toContain('> Provenance: source enclosure_change_log, limit 100, retained 0, excluded 0, invalid timestamps 0, completeness unknown.');

      const nonArrayEvents = formatConfigurationChangesMarkdown({ status: 'available', events: null });
      expect(nonArrayEvents).toContain('### Configuration & Baseline Changes');

      const withoutProv = formatConfigurationChangesMarkdown({ status: 'available', events: [] });
      expect(withoutProv).toContain('### Configuration & Baseline Changes');
      expect(withoutProv).not.toContain('Provenance');
    });
  });

  describe('renderReportChangesMarkdown', () => {
    test('returns empty string for missing or invalid changes object', () => {
      expect(renderReportChangesMarkdown(null)).toBe('');
      expect(renderReportChangesMarkdown(undefined)).toBe('');
      expect(renderReportChangesMarkdown('string')).toBe('');
    });

    test('combines climate, reference, and configuration changes into structured markdown', () => {
      const changes = {
        climate: { status: 'empty' },
        reference: { status: 'not_measured', reason: 'not_configured' },
        configuration: { status: 'empty' }
      };

      const md = renderReportChangesMarkdown(changes);
      expect(md).toContain('## 🔄 Environmental & Configuration Changes');
      expect(md).toContain('No sensor readings in this range to compare');
      expect(md).toContain('Room reference comparisons not measured (not_configured)');
      expect(md).toContain('No retained configuration changes recorded in this range.');
    });
  });
});
