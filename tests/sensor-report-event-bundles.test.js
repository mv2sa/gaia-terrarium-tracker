'use strict';

// Regression test for #983: Ensure loading sensor-report-series first does not
// trigger circular dependency failure in sensor-report-event-bundles when
// compareOccurrences / compareUtf8 is invoked for equal-time occurrences.
const series = require('../lib/sensor-report-series');
const {
  compareOccurrences,
  bundleEventOccurrences,
  stableBundleSignature
} = require('../lib/sensor-report-event-bundles');
const { prepareMetricSeries } = require('../lib/sensor-report-event-metrics');
const { buildEventResponseEvidenceAsync } = require('../lib/sensor-report-event-response');

describe('sensor-report-event-bundles order and circular dependency regressions', () => {
  test('sensor-report-series loaded first does not break compareOccurrences on equal timestamps', () => {
    expect(typeof series.compareUtf8).toBe('function');

    const baseTime = Date.parse('2026-04-15T12:00:00.000Z');
    const occA = {
      start_ms: baseTime,
      end_ms: baseTime + 300000,
      system: 'fog',
      source_path: 'schedules.fog[0]',
      action: 'run'
    };
    const occB = {
      start_ms: baseTime,
      end_ms: baseTime + 300000,
      system: 'mist',
      source_path: 'schedules.mist[0]',
      action: 'run'
    };

    expect(() => compareOccurrences(occA, occB)).not.toThrow();
    expect(compareOccurrences(occA, occB)).toBeLessThan(0);
    expect(compareOccurrences(occB, occA)).toBeGreaterThan(0);
    expect(compareOccurrences(occA, { ...occA })).toBe(0);
  });

  test('sorts and bundles event occurrences with equal timestamps correctly', () => {
    const baseTime = Date.parse('2026-04-15T14:00:00.000Z');
    const occurrences = [
      {
        start_ms: baseTime,
        end_ms: baseTime + 60000,
        system: 'uvb',
        source_path: 'schedules.uvb[0]',
        action: 'run'
      },
      {
        start_ms: baseTime,
        end_ms: baseTime + 60000,
        system: 'lights',
        source_path: 'schedules.lights[0]',
        action: 'run'
      },
      {
        start_ms: baseTime,
        end_ms: baseTime + 60000,
        system: 'fog',
        source_path: 'schedules.fog[0]',
        action: 'run'
      }
    ];

    const bundles = bundleEventOccurrences(occurrences);
    expect(bundles).toHaveLength(1);
    expect(bundles[0].occurrences.map(o => o.system)).toEqual(['fog', 'lights', 'uvb']);
  });

  test('bundleEventOccurrences computes stable signatures for equal-time compound occurrences', () => {
    const baseTime = Date.parse('2026-04-15T08:00:00.000Z');
    const occurrences = [
      {
        start_ms: baseTime,
        end_ms: baseTime + 180000,
        system: 'fan',
        source_path: 'schedules.fan[0]',
        action: 'run'
      },
      {
        start_ms: baseTime,
        end_ms: baseTime + 180000,
        system: 'fog',
        source_path: 'schedules.fog[0]',
        action: 'run'
      }
    ];

    const bundles = bundleEventOccurrences(occurrences);
    expect(bundles).toHaveLength(1);
    expect(bundles[0].compound).toBe(true);
    expect(bundles[0].signature).toBeDefined();
    expect(typeof bundles[0].primary_signature).toBe('string');
    expect(stableBundleSignature(occurrences)).toBe(bundles[0].signature);
  });

  test('prepareMetricSeries covers malformed, inverted, non-numeric, and unsorted interval branches', () => {
    // 1. Inverted interval where endMs <= startMs (line 70)
    const inverted = prepareMetricSeries({
      supportedIntervals: [
        { startMs: 200, endMs: 100, durationMs: 100, value: 20 }
      ]
    });
    expect(inverted.supportedIntervals).toEqual([]);

    // 2. Non-numeric value (line 72)
    const nonNumeric = prepareMetricSeries({
      supportedIntervals: [
        { startMs: 100, endMs: 200, durationMs: 100, value: 'not-a-number' }
      ]
    });
    expect(nonNumeric.supportedIntervals).toEqual([]);

    // 3. Unsorted intervals (line 75) which sorts and returns at line 103
    const unsorted = prepareMetricSeries({
      supportedIntervals: [
        { startMs: 200, endMs: 300, durationMs: 100, value: 25 },
        { startMs: 100, endMs: 200, durationMs: 100, value: 20 }
      ]
    });
    expect(unsorted.supportedIntervals).toHaveLength(2);
    expect(unsorted.supportedIntervals[0].startMs).toBe(100);
    expect(unsorted.supportedIntervals[1].startMs).toBe(200);

    // 4. Equal startMs with descending endMs (line 75 second condition)
    const sameStartInverted = prepareMetricSeries({
      supportedIntervals: [
        { startMs: 100, endMs: 300, durationMs: 200, value: 25 },
        { startMs: 100, endMs: 200, durationMs: 100, value: 20 }
      ]
    });
    expect(sameStartInverted.supportedIntervals).toHaveLength(2);
    expect(sameStartInverted.supportedIntervals[0].endMs).toBe(200);
  });

  test('buildEventResponseEvidenceAsync covers default options and windows without id', async () => {
    // Default options (empty)
    const emptyRes = await buildEventResponseEvidenceAsync();
    expect(emptyRes.contract_version).toBe('sensor-report-event-response-v1');
    expect(emptyRes.windows).toEqual([]);

    // Window without id and with valid occurrences
    const baseTime = Date.parse('2026-04-15T10:00:00.000Z');
    let yields = 0;
    const yieldFn = async () => { yields++; };
    const withWindow = await buildEventResponseEvidenceAsync({
      environmentTargets: { temperature_day: { min_c: 24 } },
      probes: [{ series_id: 'probe-1' }],
      occurrences: [
        {
          start_ms: baseTime + 1000,
          end_ms: baseTime + 60000,
          system: 'fog',
          source_path: 'schedules.fog[0]',
          action: 'run'
        }
      ],
      windows: [
        {
          start_ms: baseTime,
          end_ms: baseTime + 3600000
        }
      ]
    }, yieldFn);

    expect(withWindow.windows).toHaveLength(1);
    expect(withWindow.windows[0].window.id).toBeNull();
    expect(yields).toBeGreaterThanOrEqual(1);

    // Call without environment_targets or environmentTargets (exercises line 116 || {})
    const withoutTargets = await buildEventResponseEvidenceAsync({
      probes: [{ series_id: 'probe-1' }],
      occurrences: [
        {
          start_ms: baseTime + 1000,
          end_ms: baseTime + 60000,
          system: 'fog',
          source_path: 'schedules.fog[0]',
          action: 'run'
        }
      ],
      windows: [
        {
          start_ms: baseTime,
          end_ms: baseTime + 3600000
        }
      ]
    });
    expect(withoutTargets.windows).toHaveLength(1);
  });
});
