'use strict';

const {
  buildEnvironmentAnalysisOccurrences,
  compareAnalysisOccurrence,
  analysisWarningComparator
} = require('../lib/environment-events');
const {
  bundleEventOccurrences,
  annotateBundleConfounding,
  bundleBelongsToWindow,
  stableBundleSignature,
  compoundSignature,
  compareConfounderProvenance
} = require('../lib/sensor-report-event-bundles');

const MINUTE = 60000;
const HOUR = 60 * MINUTE;
const at = text => Date.parse(text);

function occurrence(sourcePath, action, startMs, durationMinutes = 0, system = 'mist') {
  return {
    entry_id: sourcePath.split('/').at(-1),
    system,
    type: system,
    source_path: sourcePath,
    action,
    duration_minutes: durationMinutes,
    start_ms: startMs,
    end_ms: startMs + durationMinutes * MINUTE
  };
}

describe('environment analysis occurrences', () => {
  test('returns hidden full occurrences and unions overlapping/touching effective lighting', () => {
    const baseline = { schedules: {
      main_lights: [
        { id: 'dawn', start_time: '07:00', end_time: '10:00', label: 'Arbitrary dawn', max_intensity_pct: 20 },
        { id: 'day', start_time: '09:00', end_time: '12:00', label: 'Arbitrary day', max_intensity_pct: 80, chart_visible: false },
        { id: 'noon', start_time: '12:00', end_time: '13:00', label: 'Arbitrary noon', max_intensity_pct: 100 }
      ],
      uvb_lights: { timer: [
        { id: 'uv-a', start_time: '08:00', end_time: '09:00', label: 'UV A' },
        { id: 'uv-b', start_time: '09:00', end_time: '10:00', label: 'UV B' }
      ] },
      fogger: [{ id: 'hidden-fog', start_time: '06:30', duration_minutes: 90, chart_visible: false, label: 'Hidden fog' }],
      mist_king: [{ id: 'instant', start_time: '11:00', label: 'Instant rain' }],
      ventilation: { timer: [{ id: 'night', start_time: '23:30', end_time: '00:30', label: 'Night exchange' }] }
    } };
    const result = buildEnvironmentAnalysisOccurrences(baseline, {
      start_ms: at('2026-06-19T00:00:00Z'),
      end_ms: at('2026-06-20T00:00:00Z'),
      timezone: 'UTC',
      terrarium: 'orchid-room'
    });

    expect(result.contract_version).toBe('environment-analysis-v1');
    expect(result.metadata.lookback_days).toBe(2);
    const lights = result.occurrences.filter(item => item.system === 'lights');
    expect(lights).toHaveLength(2);
    expect(lights.map(item => [item.action, item.start_ms])).toEqual([
      ['ON', at('2026-06-19T07:00:00Z')],
      ['OFF', at('2026-06-19T13:00:00Z')]
    ]);
    expect(lights[0].entry_ids).toEqual(['dawn', 'day', 'noon']);
    expect(lights[0].contributors).toHaveLength(3);
    expect(lights[0].contributor_identities).toEqual([
      { entry_id: 'dawn', source_path: 'schedules.main_lights[0]' },
      { entry_id: 'day', source_path: 'schedules.main_lights[1]' },
      { entry_id: 'noon', source_path: 'schedules.main_lights[2]' }
    ]);
    expect(lights[0].max_intensity_pct).toBeNull();
    expect(result.occurrences.filter(item => item.system === 'uvb').map(item => item.action)).toEqual(['ON', 'OFF']);
    expect(result.occurrences.find(item => item.entry_id === 'hidden-fog')).toMatchObject({
      chart_visible: false,
      state: 'duration',
      start_ms: at('2026-06-19T06:30:00Z'),
      end_ms: at('2026-06-19T08:00:00Z'),
      source_path: 'schedules.fogger[0]',
      terrarium: 'orchid-room'
    });
    expect(result.occurrences.find(item => item.entry_id === 'instant')).toMatchObject({
      state: 'instant', is_instant: true, end_ms: at('2026-06-19T11:00:00Z')
    });
    expect(result.occurrences.find(item => item.entry_id === 'night' && item.start_ms === at('2026-06-19T23:30:00Z'))).toMatchObject({
      start_ms: at('2026-06-19T23:30:00Z'), end_ms: at('2026-06-20T00:30:00Z')
    });
    expect(JSON.parse(stableBundleSignature([lights[0]]))).toEqual([expect.objectContaining({
      entry_id: 'dawn+day+noon',
      interval_duration_minutes: 360
    })]);
  });

  test('effective lighting duration participates in stable bundle identity', () => {
    const window = {
      start_ms: at('2026-06-19T00:00:00Z'),
      end_ms: at('2026-06-20T00:00:00Z'),
      timezone: 'UTC'
    };
    const shorter = buildEnvironmentAnalysisOccurrences({ schedules: {
      main_lights: [{ id: 'day', start_time: '08:00', end_time: '10:00' }]
    } }, window).occurrences.find(item => item.system === 'lights' && item.action === 'ON');
    const longer = buildEnvironmentAnalysisOccurrences({ schedules: {
      main_lights: [{ id: 'day', start_time: '08:00', end_time: '11:00' }]
    } }, window).occurrences.find(item => item.system === 'lights' && item.action === 'ON');

    expect(shorter.entry_id).toBe(longer.entry_id);
    expect(shorter.source_path).toBe(longer.source_path);
    expect(stableBundleSignature([shorter])).not.toBe(stableBundleSignature([longer]));
    expect(JSON.parse(stableBundleSignature([shorter]))[0].interval_duration_minutes).toBe(120);
    expect(JSON.parse(stableBundleSignature([longer]))[0].interval_duration_minutes).toBe(180);
  });

  test('suppresses transitions beyond analysis bounds even for recurring long lighting durations', () => {
    const result = buildEnvironmentAnalysisOccurrences({ schedules: {
      main_lights: [
        { id: 'today', start_time: '07:00', end_time: '19:00' },
        { id: 'very-long', start_time: '00:00', duration_minutes: 3000, timing_mode: 'duration' }
      ]
    } }, {
      start_ms: at('2026-06-19T00:00:00Z'), end_ms: at('2026-06-20T00:00:00Z'), timezone: 'UTC'
    });
    const transitions = result.occurrences.filter(item => item.system === 'lights');
    expect(transitions.every(item => item.start_ms >= at('2026-06-19T00:00:00Z') &&
      item.start_ms < at('2026-06-20T00:00:00Z'))).toBe(true);
  });

  test('uses dynamic long-duration lookback and keeps intersecting occurrences unclipped', () => {
    const result = buildEnvironmentAnalysisOccurrences({ schedules: {
      fogger: [{ id: 'long', start_time: '00:00', duration_minutes: 4321, label: 'Long fog' }]
    } }, {
      start_ms: at('2026-06-19T00:00:00Z'),
      end_ms: at('2026-06-20T00:00:00Z'),
      timezone: 'UTC'
    });
    expect(result.metadata.lookback_days).toBe(5);
    const crossing = result.occurrences.find(item => item.start_ms === at('2026-06-16T00:00:00Z'));
    expect(crossing.end_ms).toBe(at('2026-06-19T00:01:00Z'));
    expect(crossing.start_ms).toBeLessThan(result.window.start_ms);
  });

  test('emits an isolated OFF at the analysis start and preserves touching continuity', () => {
    const isolated = buildEnvironmentAnalysisOccurrences({ schedules: {
      main_lights: [{ id: 'before', start_time: '23:00', end_time: '00:00' }]
    } }, {
      start_ms: at('2026-06-19T00:00:00Z'), end_ms: at('2026-06-20T00:00:00Z'), timezone: 'UTC'
    });
    expect(isolated.occurrences.filter(item => item.system === 'lights')).toEqual([
      expect.objectContaining({
      system: 'lights', action: 'OFF', start_ms: at('2026-06-19T00:00:00Z')
      }),
      expect.objectContaining({
        system: 'lights', action: 'ON', start_ms: at('2026-06-19T23:00:00Z')
      })
    ]);

    const touching = buildEnvironmentAnalysisOccurrences({ schedules: {
      main_lights: [
        { id: 'before', start_time: '23:00', end_time: '00:00' },
        { id: 'after', start_time: '00:00', end_time: '01:00' }
      ]
    } }, {
      start_ms: at('2026-06-19T00:00:00Z'), end_ms: at('2026-06-20T00:00:00Z'), timezone: 'UTC'
    });
    const atStart = touching.occurrences.filter(item => item.system === 'lights' &&
      item.start_ms === at('2026-06-19T00:00:00Z'));
    expect(atStart).toEqual([]);
    expect(touching.occurrences).toContainEqual(expect.objectContaining({
      system: 'lights', action: 'OFF', start_ms: at('2026-06-19T01:00:00Z')
    }));
  });

  test('preserves elapsed versus wall-clock DST semantics and deterministic warnings/order', () => {
    const baseline = { schedules: {
      mist_king: [
        { id: 'duration', start_time: '01:30', duration_minutes: 120, label: 'Zulu' },
        { id: 'missing', start_time: '02:30', duration_minutes: 5, label: 'Ä gap' }
      ],
      ventilation: { timer: [{ id: 'wall', start_time: '00:00', end_time: '04:00', label: 'Wall clock' }] }
    } };
    const spring = buildEnvironmentAnalysisOccurrences(baseline, {
      start_ms: at('2026-03-08T05:00:00Z'), end_ms: at('2026-03-09T04:00:00Z'), timezone: 'America/New_York'
    });
    const duration = spring.occurrences.find(item => item.entry_id === 'duration');
    const wall = spring.occurrences.find(item => item.entry_id === 'wall');
    expect(duration.end_ms - duration.start_ms).toBe(120 * MINUTE);
    expect(wall.end_ms - wall.start_ms).toBe(180 * MINUTE);
    expect(spring.warnings.some(item => item.date === '2026-03-08' && item.reason.includes('spring-forward'))).toBe(true);

    const fall = buildEnvironmentAnalysisOccurrences(baseline, {
      start_ms: at('2026-11-01T04:00:00Z'), end_ms: at('2026-11-02T05:00:00Z'), timezone: 'America/New_York'
    });
    expect(fall.occurrences.find(item => item.entry_id === 'wall').end_ms -
      fall.occurrences.find(item => item.entry_id === 'wall').start_ms).toBe(300 * MINUTE);
    expect(fall.warnings).toEqual([]);
    expect(spring.occurrences).toEqual(spring.occurrences.slice().sort((left, right) =>
      left.start_ms - right.start_ms || left.end_ms - right.end_ms ||
      Buffer.compare(Buffer.from(left.system), Buffer.from(right.system)) ||
      Buffer.compare(Buffer.from(left.source_path), Buffer.from(right.source_path)) ||
      Buffer.compare(Buffer.from(left.action), Buffer.from(right.action))));
  });

  test('requires explicit finite bounds and timezone', () => {
    expect(() => buildEnvironmentAnalysisOccurrences()).toThrow('finite start_ms < end_ms');
    expect(() => buildEnvironmentAnalysisOccurrences({}, undefined)).toThrow('finite start_ms < end_ms');
    expect(() => buildEnvironmentAnalysisOccurrences({}, { start_ms: '1', end_ms: 2, timezone: 'UTC' }))
      .toThrow('finite start_ms < end_ms');
    expect(() => buildEnvironmentAnalysisOccurrences({}, { start_ms: 1, end_ms: 1, timezone: 'UTC' }))
      .toThrow('finite start_ms < end_ms');
    expect(() => buildEnvironmentAnalysisOccurrences({}, { start_ms: 1, end_ms: 2 }))
      .toThrow('explicit IANA timezone');
    expect(() => buildEnvironmentAnalysisOccurrences({}, { start_ms: 1, end_ms: 2, timezone: 'Mars/Olympus' }))
      .toThrow('Invalid IANA timezone');
  });

  test('sorts same-time occurrences by end, system, source path, and action with UTF-8 order', () => {
    const result = buildEnvironmentAnalysisOccurrences({ schedules: {
      fogger: [
        { id: 'z', start_time: '08:00', duration_minutes: 10, action: 'z-action' },
        { id: 'a', start_time: '08:00', duration_minutes: 10, action: 'a-action' },
        { id: 'short', start_time: '08:00', duration_minutes: 5 }
      ],
      mist_king: [{ id: 'mist', start_time: '08:00', duration_minutes: 10 }]
    } }, {
      start_ms: at('2026-06-19T00:00:00Z'), end_ms: at('2026-06-20T00:00:00Z'), timezone: 'UTC'
    });
    expect(result.occurrences.filter(item => item.start_ms === at('2026-06-19T08:00:00Z'))
      .map(item => [item.end_ms, item.system, item.source_path, item.action])).toEqual([
      [at('2026-06-19T08:05:00Z'), 'fog', 'schedules.fogger[2]', 'run'],
      [at('2026-06-19T08:10:00Z'), 'fog', 'schedules.fogger[0]', 'z-action'],
      [at('2026-06-19T08:10:00Z'), 'fog', 'schedules.fogger[1]', 'a-action'],
      [at('2026-06-19T08:10:00Z'), 'mist', 'schedules.mist_king[0]', 'run']
    ]);
    const base = { start_ms: 1, end_ms: 2, system: 'fog', source_path: 'p', action: 'a' };
    expect(compareAnalysisOccurrence(base, { ...base, action: 'z' })).toBeLessThan(0);
    expect(compareAnalysisOccurrence(base, { ...base })).toBe(0);
  });

  test('sorts and deduplicates invalid and nonexistent-end warnings', () => {
    const result = buildEnvironmentAnalysisOccurrences({ schedules: {
      main_lights: [{ id: 'end-gap', start_time: '01:00', end_time: '02:30' }],
      fogger: [{ id: 'bad', start_time: '' }]
    } }, {
      start_ms: at('2026-03-08T05:00:00Z'), end_ms: at('2026-03-09T04:00:00Z'), timezone: 'America/New_York'
    });
    expect(result.warnings).toHaveLength(2);
    expect(result.warnings.map(item => item.path)).toEqual([
      'schedules.fogger[0]',
      'schedules.main_lights[0]'
    ]);
    expect(result.warnings[1].reason).toContain('end civil time');
    expect([
      { path: 'same', system: 'mist', date: '2026-01-02', reason: 'b' },
      { path: 'same', system: 'mist', date: '2026-01-01', reason: 'z' },
      { path: 'same', system: 'fog', date: '2026-01-01', reason: 'a' }
    ].sort(analysisWarningComparator).map(item => `${item.system}:${item.date}:${item.reason}`)).toEqual([
      'fog:2026-01-01:a', 'mist:2026-01-01:z', 'mist:2026-01-02:b'
    ]);
    const warning = { path: undefined, system: undefined, date: undefined, reason: undefined };
    expect(analysisWarningComparator(warning, warning)).toBe(0);
    expect(analysisWarningComparator({ ...warning, reason: 'a' }, { ...warning, reason: 'b' })).toBeLessThan(0);
  });
});

describe('event bundle identity and membership', () => {
  test('5-minute boundary connects while one millisecond beyond starts another bundle', () => {
    const anchor = at('2026-06-19T08:00:00Z');
    const bundles = bundleEventOccurrences([
      occurrence('z/source', 'run', anchor, 10),
      occurrence('a/source', 'run', anchor + 5 * MINUTE, 5),
      occurrence('third/source', 'run', anchor + 5 * MINUTE + 1, 1)
    ]);
    expect(bundles).toHaveLength(2);
    expect(bundles[0].occurrences).toHaveLength(2);
    expect(bundles[0]).toMatchObject({ compound: true, confounded: false });
    expect(bundles[0].anchor_ms).toBe(anchor);
    expect(bundles[0].end_ms).toBe(anchor + 10 * MINUTE);
    expect(JSON.parse(stableBundleSignature(bundles[0].occurrences))).toEqual([
      { entry_id: 'source', source_path: 'z/source', action: 'run', duration_minutes: 10 },
      { entry_id: 'source', source_path: 'a/source', action: 'run', duration_minutes: 5 }
    ]);
    expect(stableBundleSignature([
      { ...occurrence('same/path', 'run', anchor, 1), entry_id: 'one' }
    ])).not.toBe(stableBundleSignature([
      { ...occurrence('same/path', 'run', anchor, 1), entry_id: 'two' }
    ]));
    expect(bundleEventOccurrences([
      occurrence('first', 'run', anchor, 0),
      occurrence('custom-gap', 'run', anchor + 2 * MINUTE, 0)
    ], { max_gap_ms: MINUTE })).toHaveLength(2);
    expect(bundleEventOccurrences([occurrence('isolated', 'run', anchor, 0)])[0])
      .toMatchObject({ compound: false, confounded: false });
    expect(bundleEventOccurrences([{ type: 'unknown', start_ms: anchor, end_ms: anchor }])).toEqual([]);
  });

  test('Option A strict concurrency isolates non-concurrent transitions and avoids long-event swallowing', () => {
    // 15:00-16:00 Fan followed by 17:00 UVB OFF: must be 2 separate bundles (no S4 ghost pairing)
    const t1500 = at('2026-06-19T15:00:00Z');
    const t1700 = at('2026-06-19T17:00:00Z');
    const s4Bundles = bundleEventOccurrences([
      occurrence('ventilation', 'run', t1500, 60, 'fan'),
      occurrence('uvb', 'off', t1700, 0, 'uvb')
    ]);
    expect(s4Bundles).toHaveLength(2);
    expect(s4Bundles[0].occurrences[0].system).toBe('fan');
    expect(s4Bundles[1].occurrences[0].system).toBe('uvb');

    // Morning schedule: 07:00 Lights, 07:45 Fog (15m), 08:00 Mist (2m), 08:15 Fan (75m), 09:00 UVB:
    // must be 5 separate bundles (no S3 mega-bundle)
    const t0700 = at('2026-06-19T07:00:00Z');
    const t0745 = at('2026-06-19T07:45:00Z');
    const t0800 = at('2026-06-19T08:00:00Z');
    const t0815 = at('2026-06-19T08:15:00Z');
    const t0900 = at('2026-06-19T09:00:00Z');
    const s3Bundles = bundleEventOccurrences([
      occurrence('lights', 'on', t0700, 0, 'lights'),
      occurrence('fogger', 'run', t0745, 15, 'fog'),
      occurrence('mist', 'run', t0800, 2, 'mist'),
      occurrence('fan', 'run', t0815, 75, 'fan'),
      occurrence('uvb', 'on', t0900, 0, 'uvb')
    ]);
    expect(s3Bundles).toHaveLength(5);

    // Truly concurrent events (<= 5m start difference) bundle as compound
    const concurrentBundles = bundleEventOccurrences([
      occurrence('lights', 'on', t0700, 0, 'lights'),
      occurrence('uvb', 'on', t0700 + 3 * MINUTE, 0, 'uvb')
    ]);
    expect(concurrentBundles).toHaveLength(1);
    expect(concurrentBundles[0].compound).toBe(true);
  });

  test('confounding inspects the full horizon and preserves the primary anchor', () => {
    const anchor = at('2026-06-19T08:00:00Z');
    const bundles = bundleEventOccurrences([
      occurrence('primary/mist', 'run', anchor, 5),
      occurrence('later/fan', 'run', anchor + 100 * MINUTE, 1, 'fan')
    ]);
    const annotated = annotateBundleConfounding(bundles);
    expect(annotated).toHaveLength(2);
    expect(annotated[0].confounded).toBe(true);
    expect(JSON.parse(annotated[0].signature)).toEqual({
      primary: [{ entry_id: 'mist', source_path: 'primary/mist', action: 'run', duration_minutes: 5 }],
      confounders: [{ entry_id: 'fan', source_path: 'later/fan', action: 'run', duration_minutes: 1, start_offset_minutes: 100 }]
    });
    expect(annotated[1].confounded).toBe(false);
    expect(annotated[0].signature).not.toBe(annotated[1].signature);
    const primary = { anchor_ms: anchor, primary_signature: stableBundleSignature([occurrence('primary', 'run', anchor)]) };
    const sameOffset = [
      { occurrences: [occurrence('b', 'z', anchor + 2 * HOUR, 2)] },
      { occurrences: [occurrence('a', 'z', anchor + 2 * HOUR, 2)] },
      { occurrences: [occurrence('a', 'a', anchor + 2 * HOUR, 2)] },
      { occurrences: [occurrence('a', 'a', anchor + 2 * HOUR, 1)] }
    ];
    expect(JSON.parse(compoundSignature(primary, sameOffset)).confounders.map(item =>
      `${item.source_path}:${item.action}:${item.duration_minutes}`)).toEqual(['a:a:1', 'a:a:2', 'a:z:2', 'b:z:2']);
    expect(compareConfounderProvenance(
      { start_offset_minutes: -1, source_path: 'z', action: 'z', duration_minutes: 2 },
      { start_offset_minutes: 1, source_path: 'a', action: 'a', duration_minutes: 1 }
    )).toBeLessThan(0);
  });

  test('window membership is anchor-based and half-open without duplicates', () => {
    const bundle = bundleEventOccurrences([occurrence('crossing', 'run', 1000, 10)])[0];
    expect(bundleBelongsToWindow(bundle, { start_ms: 1000, end_ms: 2000 })).toBe(true);
    expect(bundleBelongsToWindow(bundle, { start_ms: 0, end_ms: 1000 })).toBe(false);
    expect(bundleBelongsToWindow(bundle, { start_ms: 2000, end_ms: 3000 })).toBe(false);
  });

  test('confounding horizon is half-open at its recovery cap', () => {
    const anchor = at('2026-06-19T08:00:00Z');
    const annotated = annotateBundleConfounding(bundleEventOccurrences([
      occurrence('primary', 'run', anchor, 0),
      occurrence('at-cap', 'run', anchor + 120 * MINUTE, 0)
    ]));
    expect(annotated[0].confounded).toBe(false);
  });
});
