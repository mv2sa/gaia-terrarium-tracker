'use strict';

const { sensor, behavior, diag, trends, sensorTrends, envEvents } = require('./helpers');

describe('environment-events', () => {
  test.each([
    { duration_minutes: -720, duration: '12 hours' },
    { duration_minutes: '−720', duration: '12 hours' },
    { duration: '-12 hours' },
    { duration: '−12 hours' },
    { duration_minutes: -720, duration: '-12 hours' }
  ])('strict timing rejects negative duration input %#', row => {
    expect(() => envEvents.canonicalizeEntry('lights', { start_time: '08:00', ...row }, 0, true)).toThrow(TypeError);
    expect(envEvents.canonicalizeEntry('lights', { start_time: '08:00', ...row }, 0, false))
      .toMatchObject({ start_time: '08:00', end_time: '20:00', duration_minutes: 720 });
  });

  test.each([['−0,5 hours', 300], ['-1e1 hours', 60]])('strict timing rejects partial duration %s', (duration, legacyMinutes) => {
    expect(() => envEvents.canonicalizeEntry('lights', { start_time: '08:00', duration }, 0, true)).toThrow(TypeError);
    expect(envEvents.parseDurationMinutes(duration)).toBe(legacyMinutes);
  });

  test('strict timing retains positive durations, blank ends and overnight transitions', () => {
    for (const row of [
      { start_time: '08:00', end_time: '', duration_minutes: 720 },
      { start_time: '08:00', duration: '12 hours' }
    ]) expect(envEvents.canonicalizeEntry('lights', row, 0, true)).toMatchObject({
      start_time: '08:00', end_time: '20:00', duration_minutes: 720
    });
    expect(() => envEvents.canonicalizeEntry('lights', { start_time: '08:00', end_time: '25:00', duration_minutes: 720 }, 0, true))
      .toThrow(TypeError);
    const baseline = { schedules: { main_lights: [{ time: '23:00', action: 'ON' }, { time: '01:00', action: 'OFF' }] } };
    expect(envEvents.canonicalizeBaselineSchedules(baseline, { strictTiming: true }).schedules.main_lights)
      .toMatchObject([{ start_time: '23:00', end_time: '01:00' }]);
  });

  test.each([
    ['7:45 am to 8am', '07:45', '08:00'],
    ['7 to 8pm', '19:00', '20:00'],
    ['7pm to 8', '19:00', '20:00'],
    ['8 AM – 8 PM', '08:00', '20:00'],
    ['8am-20:00', '08:00', '20:00'],
    ['23:00 to 1am', '23:00', '01:00'],
    ['00:00 to 1pm', '00:00', '13:00'],
    ['1pm to 00:30', '13:00', '00:30'],
    ['12 to 1pm', '12:00', '13:00'],
    ['12 to 1am', '00:00', '01:00'],
    ['23:00-1:00', '23:00', '01:00'],
    ['10am', '10:00', '']
  ])('normalizes complete legacy schedule timing %s in strict mode', (time, start_time, end_time) => {
    const baseline = { schedules: { mist_king: [{ time }] } };
    const strict = envEvents.canonicalizeBaselineSchedules(baseline, { strictTiming: true });
    expect(strict.schedules.mist_king[0]).toMatchObject({ start_time, end_time });
    expect(strict).toEqual(envEvents.canonicalizeBaselineSchedules(baseline));
  });

  test.each(['at 10:00', '10:0', '10:00-11:00-12:00', '10:00-', '1000', '13pm', '0am', '8am-20:00pm', '24:00 to 1am', 10])(
    'rejects malformed legacy schedule timing %s in strict mode',
    time => {
      const baseline = { schedules: { mist_king: [{ time, duration_minutes: 1 }] } };
      expect(() => envEvents.canonicalizeBaselineSchedules(baseline, { strictTiming: true })).toThrow(TypeError);
    }
  );

  test('range, time, duration, and entry helpers cover canonical and invalid cases', () => {
    expect(envEvents.normalizeRange()).toBe('30d');
    expect(envEvents.normalizeRange('24h')).toBe('1d');
    expect(envEvents.normalizeRange('bad')).toBe('30d');
    expect(envEvents.rangeDays('2y')).toBe(730);
    expect(envEvents.parseClockParts('7', '30', 'pm')).toBe(1170);
    expect(envEvents.parseClockParts('12', '00', 'am')).toBe(0);
    expect(envEvents.parseClockParts('24', '00', '')).toBeNull();
    expect(envEvents.parseClockParts('x', '00', '')).toBeNull();
    expect(envEvents.parseClockParts('7', '60', '')).toBeNull();
    expect(envEvents.parseClockMinutes('7:45 am to 8am')).toBe(465);
    expect(envEvents.parseClockMinutes('not a time')).toBeNull();
    expect(envEvents.parseDurationMinutes('90 seconds')).toBe(1.5);
    expect(envEvents.parseDurationMinutes('2 hours')).toBe(120);
    expect(envEvents.parseDurationMinutes('0 minutes')).toBeNull();
    expect(envEvents.parseDurationMinutes('bad')).toBeNull();
    expect(envEvents.minutesToTime(-15)).toBe('23:45');
    expect(envEvents.durationBetween(null, 60)).toBeNull();
    expect(envEvents.durationBetween(120, null)).toBeNull();

    const canonical = envEvents.canonicalizeEntry('fog', { time: '7:45 am to 8am', desc: 'Morning Viewing' }, 0);
    expect(canonical).toMatchObject({
      id: 'fog-morning-viewing-0745',
      label: 'Morning Viewing',
      start_time: '07:45',
      end_time: '08:00',
      duration_minutes: 15,
      action: 'run',
      chart_visible: true
    });
    expect(envEvents.canonicalizeEntry('lights', { start_time: '10:30', end_time: '14:00', action: '100%', label: 'Basking peak', chart_visible: false }, 1)).toMatchObject({
      id: 'lights-basking-peak-1030',
      action: 'ON',
      max_intensity_pct: 100,
      chart_visible: false
    });
    expect(envEvents.canonicalizeEntry('uvb', { start_time: '12:00', action: '40%', label: 'UVB 40%' }, 1)).toMatchObject({
      label: 'UVB ON',
      action: 'ON',
      max_intensity_pct: 40
    });
    expect(envEvents.canonicalizeEntry('uvb', { start_time: '12:00', action: '0.5%' })).toMatchObject({
      action: 'ON',
      max_intensity_pct: 0.5
    });
    expect(envEvents.canonicalizeEntry('uvb', { start_time: '17:00', action: '0.0%' }).action).toBe('OFF');
    expect(envEvents.canonicalizeEntry('fan', { start_time: '08:15', end_time: '09:00', label: 'Post-rain clean' }, 1)).toMatchObject({
      action: 'run',
      max_intensity_pct: 100
    });
    expect(envEvents.canonicalizeEntry('fan', { start_time: '08:15', max_intensity_pct: 55 }, 1)).toMatchObject({
      max_intensity_pct: 55
    });
    expect(envEvents.canonicalizeEntry('fan', { start_time: '08:15', label: 'Fan 150%' }, 1)).toMatchObject({
      max_intensity_pct: 100
    });
    expect(envEvents.canonicalizeEntry('mist', { start_time: '08:00', duration_minutes: '3', desc: 'Short rain' }, 6)).toMatchObject({
      end_time: '08:03',
      duration_minutes: 3
    });
    expect(envEvents.canonicalizeEntry('mist', { start_time: '08:00', duration_minutes: 'bad', duration: '5 minutes', desc: 'Fallback rain' }, 7)).toMatchObject({
      end_time: '08:05',
      duration_minutes: 5
    });
    expect(envEvents.canonicalizeEntry('lights', { start_time: '07:00' }, 2)).toMatchObject({
      label: 'Lights ON',
      action: 'ON'
    });
    expect(envEvents.canonicalizeEntry('weird', { start_time: '07:00' }, 0)).toMatchObject({
      label: 'Event'
    });
    expect(envEvents.canonicalizeEntry('fog', { id: '!!!', time: '7 to 8pm' }, 3)).toMatchObject({
      id: 'event',
      start_time: '19:00',
      end_time: '20:00'
    });
    expect(envEvents.canonicalizeEntry('fog', { time: '7pm to 8' }, 4)).toMatchObject({
      start_time: '19:00',
      end_time: '20:00'
    });
    expect(envEvents.canonicalizeEntry('fog', { time: '7 to 8' }, 8)).toMatchObject({
      start_time: '07:00',
      end_time: '08:00'
    });
    expect(envEvents.canonicalizeEntry('fan', { start_time: '23:00', end_time: '01:00', label: 'Overnight purge' }, 5)).toMatchObject({
      duration_minutes: 120
    });
    expect(envEvents.canonicalizeEntry('mist')).toMatchObject({
      start_time: '',
      label: 'Mist/Rain run'
    });
    expect(envEvents.validateEntry('unknown', canonical, 'x').warning.reason).toBe('Unknown event system');
    expect(envEvents.validateEntry('fog', { start_time: '' }, 'x').warning.reason).toBe('Start time is required');
    expect(envEvents.validateEntry('fog', { start_time: '07:00', end_time: 'bad' }, 'x').warning.reason).toBe('End time is invalid');
    expect(envEvents.validateEntry('fog', { start_time: '07:00', duration_minutes: -1 }, 'x').warning.reason).toBe('Duration must be a positive number of minutes');
    expect(envEvents.validateEntry('fan', { start_time: '07:00', max_intensity_pct: 101 }, 'x').warning.reason).toBe('Max intensity must be between 0 and 100%');
    expect(envEvents.validateEntry('lights', { start_time: '07:00' }, 'x').warning.reason).toBe('End time is required for lighting ranges');
    expect(envEvents.validateEntry('fog', { start_time: '07:00' })).toMatchObject({ ok: true, startMin: 420 });
    expect(envEvents.validateEntry('fog', { start_time: '07:00', duration_minutes: null }, 'x')).toMatchObject({ ok: true });
    expect(envEvents.formatScheduleEntry({ start_time: '08:00', duration_minutes: 2, action: 'run', desc: 'Full Soil Soak' })).toBe('08:00 for 2 minutes run (Full Soil Soak)');
    expect(envEvents.formatScheduleEntry({ start_time: '08:15', end_time: '09:00', max_intensity_pct: 80, action: 'run', desc: 'Fan cleanout' })).toBe('08:15-09:00 max 80% run (Fan cleanout)');
    expect(envEvents.formatScheduleEntry({ end_time: '09:00', action: 'OFF', desc: 'No start' })).toBe('-09:00 OFF (No start)');
    expect(envEvents.formatScheduleEntry({ time: '8:00am', duration: '2 minutes' })).toBe('8:00am for 2 minutes');
    expect(envEvents.formatScheduleEntry({ start_time: '23:59', end_time: '23:59', timing_mode: 'duration',
      duration_minutes: 20 / 60, duration: '20 seconds' })).toBe('23:59 for 20 seconds');
    expect(envEvents.formatScheduleEntry({ start_time: '23:59', timing_mode: 'duration',
      duration_minutes: 0.25, duration: '20 seconds' })).toBe('23:59 for 15 seconds');
    expect(envEvents.formatScheduleEntry(null)).toBe('Not configured');
    expect(envEvents.formatScheduleEntry()).toBe('Not configured');
  });

  test('canonicalizes baseline schedules and builds recurring event responses with warnings', () => {
    const baseline = {
      schedules: {
        main_lights: [{ time: '7:00am', action: 'ON' }, { time: '10:30am-2:00pm', action: '100%' }],
        uvb_lights: { bulb: 'Forest 6%', timer: [{ time: '9:00am', action: 'ON' }] },
        fogger: [{ time: '7:45 am to 8am', desc: 'Morning Viewing' }],
        mist_king: [{ time: '8:00am', duration: '2 minutes', desc: 'Full Soil Soak' }],
        ventilation: { fans: '2x', timer: [{ start_time: '08:15', end_time: '09:00', label: 'Post-rain clean', action: 'run' }, { start_time: 'bad', label: 'Broken' }] }
      }
    };
    const canonical = envEvents.canonicalizeBaselineSchedules(baseline);
    expect(canonical.schedules.main_lights.find(row => row.start_time === '10:30')).toMatchObject({ label: 'Lights ON', action: 'ON', max_intensity_pct: 100, start_time: '10:30', end_time: '14:00', duration_minutes: 210 });
    expect(canonical.schedules.mist_king[0]).toMatchObject({ start_time: '08:00', end_time: '08:02', duration_minutes: 2 });
    expect(canonical.schedules.ventilation.timer[0]).toMatchObject({ start_time: '08:15', end_time: '09:00', max_intensity_pct: 100 });
    expect(baseline.schedules.main_lights[0].start_time).toBeUndefined();

    const response = envEvents.buildEnvironmentEventsResponse(baseline, { range: '7d', date: '2026-07-01', terrarium: 'gaia' });
    expect(response).toMatchObject({
      range: '7d',
      date: '2026-07-01',
      source: 'baseline_schedules',
      metadata: { range_days: 7, recurring: true, expanded_occurrences: false }
    });
    expect(response.events).toHaveLength(4);
    expect(response.events[0]).toMatchObject({ terrarium: 'gaia', source: 'scheduled', type: 'lights', max_intensity_pct: 100, chart_visible: true });
    expect(response.events.some(event => event.is_duration && event.type === 'mist')).toBe(true);
    expect(response.warnings).toHaveLength(3);
    expect(envEvents.dateRange('2026-07-01', 2)).toEqual(['2026-06-30', '2026-07-01']);
    expect(envEvents.canonicalizeBaselineSchedules(null).schedules.main_lights).toEqual([]);
    expect(envEvents.canonicalizeBaselineSchedules().schedules.fogger).toEqual([]);

    const paired = envEvents.canonicalizeBaselineSchedules({
      schedules: {
        main_lights: [{ time: '7:00am', action: 'ON' }, { time: '7:00pm', action: 'OFF' }],
        uvb_lights: { timer: [{ time: '9:00am', action: 'ON' }, { time: '12:00pm', action: '40%' }, { time: '5:00pm', action: 'OFF' }] }
      }
    });
    expect(paired.schedules.main_lights).toMatchObject([{ start_time: '07:00', end_time: '19:00', duration_minutes: 720 }]);
    expect(paired.schedules.uvb_lights.timer).toMatchObject([{ start_time: '09:00', end_time: '17:00', duration_minutes: 480 }]);
    const lightingEdges = envEvents.canonicalizeBaselineSchedules({
      schedules: {
        main_lights: [
          { time: '7:00pm', action: 'OFF' },
          { time: 'bad', action: 'ON' },
          { start_time: '08:00', end_time: '09:00', action: 'OFF' },
          { start_time: '10:00', end_time: '11:00', action: 'ON' }
        ]
      }
    });
    expect(lightingEdges.schedules.main_lights).toHaveLength(2);
    expect(lightingEdges.schedules.main_lights[0].start_time).toBe('10:00');
    expect(lightingEdges.schedules.main_lights[1].start_time).toBe('');
    expect(envEvents.canonicalizeBaselineSchedules({
      schedules: { main_lights: [{ time: '7:00pm', action: 'OFF' }] }
    }).schedules.main_lights).toEqual([]);

    const hidden = envEvents.buildEnvironmentEventsResponse({
      schedules: { main_lights: [{ start_time: '07:00', label: 'Hidden', chart_visible: false }] }
    });
    expect(hidden.events).toEqual([]);
    expect(hidden.warnings).toEqual([]);
    expect(hidden.terrarium).toBeUndefined();

    const empty = envEvents.buildEnvironmentEventsResponse();
    expect(empty.events).toEqual([]);
    expect(empty.metadata.systems).toEqual(['lights', 'uvb', 'fog', 'mist', 'fan']);

    const noTerrarium = envEvents.buildEnvironmentEventsResponse({
      schedules: {
        main_lights: [{ start_time: '07:00', end_time: '19:00', label: 'No terrarium event' }],
        uvb_lights: null,
        fogger: 'not-array',
        mist_king: null,
        ventilation: null
      }
    }, { range: '1d', date: '2026-07-01' });
    expect(noTerrarium.events[0]).toMatchObject({
      id: 'default:lights:lights-no-terrarium-event-0700:2026-07-01',
      terrarium: null,
      action: 'ON',
      max_intensity_pct: 100,
      desc: '',
      is_duration: true
    });
    const instant = envEvents.buildEnvironmentEventsResponse({
      schedules: { fogger: [{ start_time: '07:00', label: 'Fog pulse', action: 'run' }] }
    }, { range: '1d', date: '2026-07-01' });
    expect(instant.events[0]).toMatchObject({ ends_at: null, is_duration: false });
    const dedupedWarning = envEvents.buildEnvironmentEventsResponse({
      schedules: { main_lights: [{ start_time: '07:00', label: 'Incomplete light range' }] }
    }, { range: '1d', date: '2026-07-01' });
    expect(dedupedWarning.warnings).toHaveLength(1);

    const overnight = envEvents.buildEnvironmentEventsResponse({
      schedules: {
        ventilation: { timer: [{ start_time: '23:00', end_time: '01:00', label: 'Night fan burst', action: 'run' }] }
      }
    }, { range: '1d', date: '2026-07-01' });
    expect(overnight.metadata.expanded_occurrences).toBe(true);
    expect(overnight.events).toHaveLength(2);
    expect(overnight.events.map(event => new Date(event.starts_at).getHours())).toEqual([0, 23]);
    expect(overnight.events.map(event => new Date(event.ends_at).getHours())).toEqual([1, 0]);
  });

  describe('window-aware environment occurrences', () => {
    const { resolveTrendWindow } = require('../../lib/trend-window');
    const envLib = require('../../lib/environment-events');

    test('elapsed text keeps the exact seconds on either side of midnight and in the recurring summary', () => {
      const baseline = { schedules: { mist_king: [{ time: '11:59 pm', duration: '80 seconds', desc: 'Evening pulse' }] } };
      const opts = { date: '2026-06-19', asOf: '2026-06-21T12:00:00Z', timezone: 'UTC' };
      const window = resolveTrendWindow({ ...opts, range: '1d' });
      const result = envLib.buildEnvironmentOccurrencesForWindow(baseline, window);
      expect(result.warnings).toEqual([]);
      expect(result.events.map(event => [event.starts_at, event.ends_at])).toEqual([
        ['2026-06-19T00:00:00.000Z', '2026-06-19T00:00:20.000Z'],
        ['2026-06-19T23:59:00.000Z', '2026-06-20T00:00:00.000Z']
      ]);
      const summary = envLib.buildEnvironmentEventsResponse(baseline, { ...opts, range: '7d' });
      expect(summary.events).toHaveLength(1);
      expect(Date.parse(summary.events[0].ends_at) - Date.parse(summary.events[0].starts_at)).toBe(80000);
    });

    test('card timers reject equal clocks and missing spring-forward endpoints without dropping a valid sibling', () => {
      const timers = [['07:00', '07:00'], ['02:30', '03:45'], ['01:00', '02:15'], ['10:00', '10:01']]
        .map(([start_time, end_time], index) => ({ id: `row-${index}`, start_time, end_time }));
      const baseline = { hardware: [{ id: 'mist', type: 'mister', mode: 'timer', name: 'Mister', timers }] };
      const opts = { date: '2026-03-08', hardwareCardsEnabled: true };
      const summary = envLib.buildEnvironmentEventsResponse(baseline, { ...opts, range: '7d' });
      expect(summary.warnings).toMatchObject([{ path: 'hardware[0].timers[0]' }]);
      expect(summary.events).toHaveLength(3);
      const day = envLib.buildEnvironmentEventsResponse(baseline, { ...opts, range: '1d' });
      expect(day.warnings).toEqual(summary.warnings);
      const window = resolveTrendWindow({ range: '1d', date: opts.date, asOf: '2026-06-19T12:00:00Z', timezone: 'America/New_York' });
      const result = envLib.buildEnvironmentOccurrencesForWindow(baseline, window, opts);
      expect(result.warnings.map(item => item.path)).toEqual(['hardware[0].timers[0]', 'hardware[0].timers[1]', 'hardware[0].timers[2]']);
      expect(result.events).toMatchObject([{ starts_at: '2026-03-08T14:00:00.000Z', ends_at: '2026-03-08T14:01:00.000Z' }]);
    });

    test('buildEnvironmentOccurrencesForWindow keeps events within the selected calendar day', () => {
      const window = resolveTrendWindow({
        range: '1d',
        date: '2026-06-19',
        asOf: '2026-06-20T15:30:00.000Z',
        timezone: 'Etc/UTC'
      });

      const baseline = {
        schedules: {
          main_lights: [{ start_time: '07:00', end_time: '19:00', label: 'Daylight' }],
          ventilation: { timer: [{ start_time: '23:00', end_time: '01:00', label: 'Night fan' }] },
          mist_king: [{ start_time: '15:00', duration_minutes: 60, label: 'Afternoon soak' }]
        }
      };

      const res = envLib.buildEnvironmentOccurrencesForWindow(baseline, window, { terrarium: 'gaia' });
      expect(res.contract_version).toBe('trend-window-v1');
      expect(res.window.is_rolling).toBe(false);
      expect(res.window.mode).toBe('calendar_day');

      const daylight = res.events.find(e => e.type === 'lights' && e.id.endsWith('2026-06-19'));
      expect(daylight.starts_at).toBe('2026-06-19T07:00:00.000Z');
      expect(daylight.ends_at).toBe('2026-06-19T19:00:00.000Z');

      const nightFan = res.events.find(e => e.type === 'fan' && e.id.endsWith('2026-06-19'));
      expect(nightFan.starts_at).toBe('2026-06-19T23:00:00.000Z');
      expect(nightFan.ends_at).toBe('2026-06-20T00:00:00.000Z');

      const soak = res.events.find(e => e.type === 'mist' && e.id.endsWith('2026-06-19'));
      expect(soak.starts_at).toBe('2026-06-19T15:00:00.000Z');
      expect(soak.ends_at).toBe('2026-06-19T16:00:00.000Z');
    });

    test('DST spring-forward non-existent civil time produces warning and is omitted', () => {
      const window = resolveTrendWindow({
        range: '1d',
        date: '2026-03-08',
        asOf: '2026-06-19T12:00:00Z',
        timezone: 'America/New_York'
      });

      const baseline = {
        schedules: {
          fogger: [{ start_time: '02:30', duration_minutes: 15, label: 'DST gap pulse' }],
          ventilation: { timer: [{ start_time: '01:00', end_time: '02:30', label: 'DST gap end' }] }
        }
      };

      const res = envLib.buildEnvironmentOccurrencesForWindow(baseline, window);
      expect(res.events).toHaveLength(0);
      expect(res.warnings).toHaveLength(2);
      expect(res.warnings.some(w => w.reason.includes('DST spring-forward'))).toBe(true);
    });

    test('wall-clock end_time resolution across NY 00:00-04:00 spring forward (3h) and fall back (5h)', () => {
      const springWindow = resolveTrendWindow({
        range: '1d',
        date: '2026-03-08',
        asOf: '2026-06-19T12:00:00Z',
        timezone: 'America/New_York'
      });
      const baseline = {
        schedules: {
          main_lights: [{ start_time: '00:00', end_time: '04:00', label: 'Night/Morning lighting' }]
        }
      };
      const springRes = envLib.buildEnvironmentOccurrencesForWindow(baseline, springWindow);
      expect(springRes.events).toHaveLength(1);
      expect(springRes.events[0].starts_at).toBe('2026-03-08T05:00:00.000Z'); // 00:00 EST
      expect(springRes.events[0].ends_at).toBe('2026-03-08T08:00:00.000Z');   // 04:00 EDT (3h elapsed)

      const fallWindow = resolveTrendWindow({
        range: '1d',
        date: '2026-11-01',
        asOf: '2026-11-02T12:00:00Z',
        timezone: 'America/New_York'
      });
      const fallRes = envLib.buildEnvironmentOccurrencesForWindow(baseline, fallWindow);
      expect(fallRes.events).toHaveLength(1);
      expect(fallRes.events[0].starts_at).toBe('2026-11-01T04:00:00.000Z');   // 00:00 EDT
      expect(fallRes.events[0].ends_at).toBe('2026-11-01T09:00:00.000Z');     // 04:00 EST (5h elapsed)
    });

    test('duration-only schedules maintain exact elapsed duration across NY spring/fall transitions', () => {
      const springWindow = resolveTrendWindow({
        range: '1d',
        date: '2026-03-08',
        asOf: '2026-06-19T12:00:00Z',
        timezone: 'America/New_York'
      });
      const baseline = {
        schedules: {
          mist_king: [{ start_time: '01:30', duration_minutes: 120, label: 'Deep mist' }]
        }
      };
      const springRes = envLib.buildEnvironmentOccurrencesForWindow(baseline, springWindow);
      expect(springRes.events).toHaveLength(1);
      const startMs = Date.parse(springRes.events[0].starts_at);
      const endMs = Date.parse(springRes.events[0].ends_at);
      expect(endMs - startMs).toBe(120 * 60000); // exactly 120 elapsed minutes!

      const fallWindow = resolveTrendWindow({
        range: '1d',
        date: '2026-11-01',
        asOf: '2026-11-02T12:00:00Z',
        timezone: 'America/New_York'
      });
      const fallRes = envLib.buildEnvironmentOccurrencesForWindow(baseline, fallWindow);
      expect(fallRes.events).toHaveLength(1);
      const fallStartMs = Date.parse(fallRes.events[0].starts_at);
      const fallEndMs = Date.parse(fallRes.events[0].ends_at);
      expect(fallEndMs - fallStartMs).toBe(120 * 60000); // exactly 120 elapsed minutes!
    });

    test('timing semantics survive repeated JSON persistence round-trips', () => {
      const baseline = {
        schedules: {
          mist_king: [{ start_time: '01:30', duration_minutes: 120, label: 'Elapsed mist' }],
          ventilation: { timer: [{ start_time: '00:00', end_time: '04:00', label: 'Wall fan' }] }
        }
      };
      const once = envLib.canonicalizeBaselineSchedules(baseline);
      const twice = envLib.canonicalizeBaselineSchedules(JSON.parse(JSON.stringify(once)));
      const thrice = envLib.canonicalizeBaselineSchedules(JSON.parse(JSON.stringify(twice)));

      expect(twice).toEqual(once);
      expect(thrice).toEqual(once);
      expect(once.schedules.mist_king[0]).toMatchObject({
        end_time: '03:30', duration_minutes: 120, timing_mode: 'duration'
      });
      expect(once.schedules.ventilation.timer[0]).toMatchObject({
        end_time: '04:00', duration_minutes: 240, timing_mode: 'wall_clock_end'
      });

      for (const [date, expectedDuration] of [['2026-03-08', 3 * 60], ['2026-11-01', 5 * 60]]) {
        const window = resolveTrendWindow({
          range: '1d', date, asOf: '2026-12-01T12:00:00Z', timezone: 'America/New_York'
        });
        const occurrences = envLib.buildEnvironmentOccurrencesForWindow(twice, window);
        const mist = occurrences.events.find(event => event.type === 'mist');
        const fan = occurrences.events.find(event => event.type === 'fan');
        expect(Date.parse(mist.ends_at) - Date.parse(mist.starts_at)).toBe(120 * 60000);
        expect(Date.parse(fan.ends_at) - Date.parse(fan.starts_at)).toBe(expectedDuration * 60000);
      }
    });

    test('performance regression: expands 5 schedules over 2y in America/New_York within runtime ceiling', () => {
      const window = resolveTrendWindow({
        range: '2y',
        date: '2026-06-19',
        asOf: '2026-06-19T12:00:00.000Z',
        timezone: 'America/New_York'
      });

      const baseline = {
        schedules: {
          main_lights: [{ start_time: '07:00', end_time: '19:00', label: 'Daylight' }],
          uvb_lights: { timer: [{ start_time: '09:00', end_time: '17:00', label: 'UVB' }] },
          fogger: [{ start_time: '07:45', duration_minutes: 15, label: 'Morning Fog' }],
          mist_king: [{ start_time: '08:00', duration_minutes: 3, label: 'Morning Mist' }],
          ventilation: { timer: [{ start_time: '23:00', end_time: '01:00', label: 'Night Fan' }] }
        }
      };

      const start = Date.now();
      const res = envLib.buildEnvironmentOccurrencesForWindow(baseline, window);
      const elapsedMs = Date.now() - start;

      // 730 days * 5 schedules = ~3,650 events
      expect(res.events.length).toBeGreaterThanOrEqual(3600);
      expect(res.events.length).toBeLessThanOrEqual(3700);

      // Enforce runtime ceiling: prior defect took >120s; must finish well under 5s
      expect(elapsedMs).toBeLessThan(5000);
    });

    test('buildEnvironmentOccurrencesForWindow handles invalid schedule entries and instantaneous events', () => {
      const window = resolveTrendWindow({
        range: '1d',
        date: '2026-06-19',
        asOf: '2026-06-19T12:00:00.000Z',
        timezone: 'Etc/UTC',
        comparison: 'previous_day'
      });

      const baseline = {
        schedules: {
          main_lights: [
            // invalid: lights missing end_time -> fails validation
            { start_time: '07:00', label: 'Broken light' },
            // duplicate invalid to test warningKey deduplication
            { start_time: '07:00', label: 'Broken light' },
            // chart_visible: false skipped
            { start_time: '08:00', end_time: '18:00', label: 'Hidden light', chart_visible: false }
          ],
          fogger: [
            // instantaneous event: duration_minutes is null, end_time is null
            { start_time: '10:00', duration_minutes: null, end_time: null, label: 'Instant pulse' }
          ]
        }
      };

      const res = envLib.buildEnvironmentOccurrencesForWindow(baseline, window, { terrarium: 'gaia' });
      expect(res.warnings).toHaveLength(1);
      expect(res.warnings[0].reason).toContain('End time is required');
      expect(res.window.comparison).toBeDefined();
      const instantEvent = res.events.find(e => e.label === 'Instant pulse');
      expect(instantEvent).toBeDefined();
      expect(instantEvent.ends_at).toBeNull();
      expect(instantEvent.is_duration).toBe(false);

      // Instantaneous event without terrarium
      const resNoTerr = envLib.buildEnvironmentOccurrencesForWindow(baseline, window);
      const instantNoTerr = resNoTerr.events.find(e => e.label === 'Instant pulse');
      expect(instantNoTerr.terrarium).toBeNull();
      expect(instantNoTerr.id.startsWith('default:')).toBe(true);

      // Explicit duration mode with end_time present
      const durationModeBaseline = {
        schedules: {
          mist_king: [{ start_time: '08:00', end_time: '09:00', timing_mode: 'duration', duration_minutes: 60, label: 'Explicit duration mist' }]
        }
      };
      const customWindowWithoutTz = {
        id: 'custom-window',
        range: '1d',
        range_days: 1,
        is_rolling: false,
        start_ms: Date.parse('2026-06-19T00:00:00.000Z'),
        end_ms: Date.parse('2026-06-20T00:00:00.000Z'),
        start_at: '2026-06-19T00:00:00.000Z',
        end_at: '2026-06-20T00:00:00.000Z',
        selected_date: '2026-06-19',
        civil_start_date: '2026-06-19',
        civil_end_date: '2026-06-19',
        intersecting_dates: ['2026-06-19']
      };
      const customRes = envLib.buildEnvironmentOccurrencesForWindow(durationModeBaseline, customWindowWithoutTz, { timezone: 'Etc/UTC' });
      expect(customRes.events).toHaveLength(1);

      // Default arguments and option-object resolution branches
      const defRes = envLib.buildEnvironmentOccurrencesForWindow();
      expect(defRes.events).toEqual([]);
      const optsRes = envLib.buildEnvironmentOccurrencesForWindow({}, { range: '1d' });
      expect(optsRes.contract_version).toBe('trend-window-v1');
    });
  });
});
