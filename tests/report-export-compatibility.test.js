'use strict';

const path = require('path');
const vm = require('vm');
const { execFileSync } = require('child_process');
const tables = require('../lib/diagnostic-telemetry-tables');
const {
  formatConfigurationChangesMarkdown,
  renderReportChangesMarkdown
} = require('../lib/report-changes-markdown');

function loadLegacyTablesModule() {
  const oldModule = { exports: {} };
  const filename = path.resolve('lib/diagnostic-telemetry-tables.js');
  const source = execFileSync(
    'git',
    ['show', 'ffef585d765b980dad48b2ec08585c0ab2a9afde:lib/diagnostic-telemetry-tables.js'],
    { encoding: 'utf8' }
  );
  vm.runInNewContext(source, {
    module: oldModule,
    exports: oldModule.exports,
    require: name => require(path.resolve(path.dirname(filename), name))
  });
  return oldModule.exports;
}

function populatedWindowFixture() {
  const bins = Array.from({ length: 24 }, (_, i) => ({ mean: 20.04 + (i % 5) }));
  return {
    label: '7-local-date window',
    start_at: '2026-10-05T00:00:00Z',
    end_at: '2026-10-12T00:00:00Z',
    schedule: { available: true, photoperiod_hours: 12, night_hours: 12 },
    series: [
      {
        series_id: 'probe-a',
        name: 'Probe A',
        recorded_label: 'Probe A',
        metrics: {
          temp_c: {
            sample_stats: { count: 168, min: 18.5, max: 28.2, mean: 24.04 },
            duration: { available: true, coverage_pct: 99.8, leading_gap_ms: 0, trailing_gap_ms: 0, internal_gaps: { total_ms: 0, max_ms: 0 } },
            cadence: { available: true, cadence_ms: 3600000 },
            first_sample: { timestamp: '2026-10-05T00:00:00Z', value: 24.04 },
            last_sample: { timestamp: '2026-10-12T00:00:00Z', value: 24.04 },
            hygiene: { excluded: { total_excluded: 0 } },
            day_night: {
              available: true,
              day: { mean: 25.5, min: 22.0, max: 28.2, coverage_pct: 100, known_duration_hours: 12 },
              night: { mean: 20.2, min: 18.5, max: 22.1, coverage_pct: 100, known_duration_hours: 12 }
            },
            bands: {
              available: true,
              total_covered_hours: 168,
              bands: {
                lt_20: { duration_ms: 14400000, pct: 8.5 },
                from_20_to_22: { duration_ms: 28800000, pct: 17.1 },
                from_22_to_24: { duration_ms: 43200000, pct: 25.7 },
                from_24_to_27: { duration_ms: 57600000, pct: 34.3 },
                from_27_to_29: { duration_ms: 24000000, pct: 14.3 },
                gt_29: { duration_ms: 0, pct: 0 }
              },
              lights_on: {
                available: true,
                covered_duration_hours: 84,
                coverage_pct: 100,
                bands: {
                  lt_20: { duration_ms: 0, pct: 0 },
                  from_20_to_22: { duration_ms: 0, pct: 0 },
                  from_22_to_24: { duration_ms: 7200000, pct: 8.6 },
                  from_24_to_27: { duration_ms: 57600000, pct: 68.6 },
                  from_27_to_29: { duration_ms: 19200000, pct: 22.8 },
                  gt_29: { duration_ms: 0, pct: 0 }
                }
              },
              lights_off: {
                available: true,
                covered_duration_hours: 84,
                coverage_pct: 100,
                bands: {
                  lt_20: { duration_ms: 14400000, pct: 17.1 },
                  from_20_to_22: { duration_ms: 28800000, pct: 34.3 },
                  from_22_to_24: { duration_ms: 36000000, pct: 42.9 },
                  from_24_to_27: { duration_ms: 4800000, pct: 5.7 },
                  from_27_to_29: { duration_ms: 0, pct: 0 },
                  gt_29: { duration_ms: 0, pct: 0 }
                }
              }
            },
            warm_opportunity: {
              available: true,
              expected_dates: 7,
              covered_dates: 7,
              median_coverage_pct: 100,
              dates_with_ge_24: 7,
              dates_with_gt_29: 0,
              median_hours_ge_24: 10.5,
              min_hours_ge_24: 8.0,
              max_hours_ge_24: 12.0
            },
            local_hourly_profile: {
              available: true,
              bins
            }
          },
          humidity_pct: {
            sample_stats: { count: 168, min: 45.0, max: 85.0, mean: 65.0 },
            duration: { available: true, coverage_pct: 100, leading_gap_ms: 0, trailing_gap_ms: 0, internal_gaps: { total_ms: 0, max_ms: 0 } },
            cadence: { available: true, cadence_ms: 3600000 },
            first_sample: { timestamp: '2026-10-05T00:00:00Z', value: 65.0 },
            last_sample: { timestamp: '2026-10-12T00:00:00Z', value: 65.0 },
            hygiene: { excluded: { total_excluded: 0 } },
            day_night: {
              available: true,
              day: { mean: 60.0, min: 50.0, max: 75.0, coverage_pct: 100, known_duration_hours: 12 },
              night: { mean: 70.0, min: 65.0, max: 85.0, coverage_pct: 100, known_duration_hours: 12 }
            },
            lights_on_rh: {
              available: true,
              day_covered_hours: 84,
              lt_80: { duration_ms: 72000000, pct: 85.7 },
              lt_70: { duration_ms: 36000000, pct: 42.9 }
            },
            local_hourly_profile: {
              available: true,
              bins: bins.map(b => ({ mean: b.mean * 2.5 }))
            }
          }
        }
      }
    ],
    daily_consistency: {
      available: true,
      probes: {
        'probe-a': {
          humidity: {
            available: true,
            expected_complete_dates: 7,
            covered_complete_dates: 7,
            dates_with_any_lt_80: 2,
            median_coverage_pct: 100,
            median_min_rh: 79.96,
            min_min_rh: 79.96,
            max_min_rh: 80.04,
            median_duration_lt_80_ms: 60000,
            min_duration_lt_80_ms: 60000,
            max_duration_lt_80_ms: 60000
          },
          temperature: {
            available: true,
            expected_complete_dates: 7,
            lights_on: {
              covered_complete_dates: 7,
              median_coverage_pct: 100,
              median_max_temp_c: 26.5,
              min_max_temp_c: 25.0,
              max_max_temp_c: 28.0
            },
            lights_off: {
              available: true,
              covered_complete_dates: 7,
              median_coverage_pct: 100,
              median_min_temp_c: 19.5,
              min_min_temp_c: 18.0,
              max_min_temp_c: 21.0
            }
          }
        }
      },
      cross_probe_spread: {
        available: true,
        expected_complete_dates: 7,
        covered_complete_dates: 7,
        median_overlap_coverage_pct: 100,
        median_max_spread_c: 2.5,
        min_max_spread_c: 2.0,
        max_max_spread_c: 3.0
      }
    }
  };
}

describe('Report Export Compatibility & Signature Parity', () => {
  let legacyTables;

  beforeAll(() => {
    legacyTables = loadLegacyTablesModule();
  });

  describe('Issue A: humidityTable and profileTable legacy signatures and byte parity', () => {
    test('dailyHumidityConsistencyTable(window) retains exact legacy bytes with available selected-period evidence', () => {
      const window = populatedWindowFixture();
      expect(tables.dailyHumidityConsistencyTable(window)).toBe(legacyTables.dailyHumidityConsistencyTable(window));
    });
    test('humidityTable(window) matches exact legacy bytes from ffef585d when options is omitted', () => {
      const window = populatedWindowFixture();
      const currentOutput = tables.humidityTable(window);
      const expectedLegacyOutput = legacyTables.humidityTable(window);
      expect(currentOutput).toBe(expectedLegacyOutput);
      expect(currentOutput).toBe(
        '| Probe | Lights-on covered | <80% | <70% |\n' +
        '|---|---|---|---|\n' +
        '| Probe A | 84h | 20.00h (85.7%) | 10.00h (42.9%) |\n'
      );
    });

    test('humidityTable(window) handles unavailable lights_on_rh and matches legacy output', () => {
      const window = populatedWindowFixture();
      window.series[0].metrics.humidity_pct.lights_on_rh.available = false;
      const currentOutput = tables.humidityTable(window);
      const expectedLegacyOutput = legacyTables.humidityTable(window);
      expect(currentOutput).toBe(expectedLegacyOutput);
      expect(currentOutput).toContain('| Probe A | — | — | — |');
    });

    test('profileTable(window, metric, tempUnit) matches exact legacy bytes for temp_c Celsius', () => {
      const window = populatedWindowFixture();
      const currentOutput = tables.profileTable(window, 'temp_c', 'c');
      const expectedLegacyOutput = legacyTables.profileTable(window, 'temp_c', 'c');
      expect(currentOutput).toBe(expectedLegacyOutput);
      expect(currentOutput).toContain('| 00:00 | 20.0 |');
      expect(currentOutput).toContain('| 01:00 | 21.0 |');
      expect(currentOutput).toContain('| 23:00 | 23.0 |');
    });

    test('profileTable(window, metric, tempUnit) matches exact legacy bytes for temp_c Fahrenheit', () => {
      const window = populatedWindowFixture();
      const currentOutput = tables.profileTable(window, 'temp_c', 'f');
      const expectedLegacyOutput = legacyTables.profileTable(window, 'temp_c', 'f');
      expect(currentOutput).toBe(expectedLegacyOutput);
      expect(currentOutput).toContain('| 00:00 | 68 |');
      expect(currentOutput).toContain('| 01:00 | 70 |');
    });

    test('profileTable(window, metric, tempUnit) matches exact legacy bytes for humidity_pct', () => {
      const window = populatedWindowFixture();
      const currentOutput = tables.profileTable(window, 'humidity_pct', 'c');
      const expectedLegacyOutput = legacyTables.profileTable(window, 'humidity_pct', 'c');
      expect(currentOutput).toBe(expectedLegacyOutput);
      expect(currentOutput).toContain('| 00:00 | 50.1 |');
    });

    test('profileTable handles null bin mean and unavailable profiles identically to legacy', () => {
      const window = populatedWindowFixture();
      window.series[0].metrics.temp_c.local_hourly_profile.bins[5] = { mean: null };
      expect(tables.profileTable(window, 'temp_c', 'c')).toBe(legacyTables.profileTable(window, 'temp_c', 'c'));
      expect(tables.profileTable(window, 'temp_c', 'c')).toContain('| 05:00 | — |');

      window.series[0].metrics.temp_c.local_hourly_profile.available = false;
      expect(tables.profileTable(window, 'temp_c', 'c')).toBe(legacyTables.profileTable(window, 'temp_c', 'c'));
      expect(tables.profileTable(window, 'temp_c', 'c')).toContain('| 00:00 | — |');
    });

    test('structured options apply structured formatting when explicitly enabled', () => {
      const window = populatedWindowFixture();
      const structuredProfile = tables.profileTable(window, 'temp_c', 'f', { structured: true });
      expect(structuredProfile).toContain('68.1 °F');

      const structuredHumidityProfile = tables.profileTable(window, 'humidity_pct', 'c', { structured: true });
      expect(structuredHumidityProfile).toContain('50.1% RH');

      const structuredHumidityTable = tables.humidityTable(window, { structured: true });
      expect(structuredHumidityTable).toContain('84 h');
      expect(structuredHumidityTable).toContain('20 h');
      expect(structuredHumidityTable).toContain('85.7%');

      expect(tables.fmtNumber(24.04, 1, { structured: true })).toBe('24');
      const structuredConsistency = tables.dailyHumidityConsistencyTable(window, { structured: true });
      expect(structuredConsistency).toContain('&lt;80% RH');
    });
  });

  describe('Issue B: Empty and unavailable configuration exports retain provenance independently', () => {
    test('empty configuration export retains exact wording and full provenance context', () => {
      const configuration = {
        status: 'empty',
        reason: null,
        events: [],
        provenance: {
          source: 'enclosure_change_log',
          retention_limit: 100,
          retained_count: 100,
          excluded_count: 2,
          invalid_timestamp_count: 0,
          history_completeness: 'unknown'
        }
      };

      const md = formatConfigurationChangesMarkdown(configuration);
      expect(md).toBe(
        '- *No retained configuration changes recorded in this range.*\n\n' +
        '> Provenance: source enclosure_change_log, limit 100, retained 100, excluded 2, invalid timestamps 0, completeness unknown.\n\n'
      );
    });

    test('unavailable configuration export includes reason and provided provenance', () => {
      const configuration = {
        status: 'unavailable',
        reason: 'source_unavailable',
        events: [],
        provenance: {
          source: 'enclosure_change_log',
          retention_limit: 100,
          retained_count: 100,
          excluded_count: 0,
          invalid_timestamp_count: 1,
          history_completeness: 'unknown'
        }
      };

      const md = formatConfigurationChangesMarkdown(configuration);
      expect(md).toBe(
        '- *Configuration change events unavailable (source_unavailable).*\n\n' +
        '> Provenance: source enclosure_change_log, limit 100, retained 100, excluded 0, invalid timestamps 1, completeness unknown.\n\n'
      );
    });

    test('not_included configuration export preserves noDeselectHistoryLeak without provenance dump', () => {
      const configuration = {
        status: 'not_included',
        reason: 'deselected',
        events: [],
        provenance: {
          source: 'enclosure_change_log',
          retention_limit: 100,
          retained_count: 100,
          excluded_count: 0,
          invalid_timestamp_count: 0,
          history_completeness: 'unknown'
        }
      };

      const md = formatConfigurationChangesMarkdown(configuration);
      expect(md).toBe('- *Configuration change events not included (deselected).*\n\n');
      expect(md).not.toContain('Provenance');
      expect(md).not.toContain('100');
    });

    test('renderReportChangesMarkdown renders empty configuration changes with full provenance', () => {
      const changes = {
        climate: { status: 'empty' },
        reference: { status: 'not_measured', reason: 'not_configured' },
        configuration: {
          status: 'empty',
          reason: null,
          events: [],
          provenance: {
            source: 'enclosure_change_log',
            retention_limit: 100,
            retained_count: 100,
            excluded_count: 0,
            invalid_timestamp_count: 0,
            history_completeness: 'unknown'
          }
        }
      };

      const md = renderReportChangesMarkdown(changes);
      expect(md).toContain('## 🔄 Environmental & Configuration Changes');
      expect(md).toContain('- *No retained configuration changes recorded in this range.*');
      expect(md).toContain('> Provenance: source enclosure_change_log, limit 100, retained 100, excluded 0, invalid timestamps 0, completeness unknown.');
    });
  });
});
