'use strict';

const { buildReportProjection } = require('../lib/keeper-ai/report-projection');
const { validateModelResponse } = require('../lib/keeper-ai/safety-validator');
const {
  extractScalarInventory,
  buildPoolFromInventory,
  renderLiteral
} = require('../lib/keeper-ai/scalar-inventory');
const { denseHourlyReport } = require('./helpers/keeper-ai-grounding-fixture');

describe('Keeper AI Grounding - Scalar Inventory, Reference Clauses & Window/Bin Parity', () => {
  describe('1. Scalar Inventory Extraction & Format', () => {
    test('extracts numbers with canonical units, dates, clocks, and hourly stats', () => {
      const value = {
        metric: 'temp_c',
        sample_stats: { mean: 25.5, min: 20.1, max: 29.8, iqr: 4.2 },
        cadence: { cadence_minutes: 15, cadence_ms: 900000 },
        duration: { duration_hours: 48, coverage_pct: 95.5, trailing_gap_hours: 2 },
        count: 192,
        date: '2026-10-15',
        timestamp: '2026-10-15T12:00:00.000Z',
        time: '14:30',
        name: 'Probe Alpha',
        delta: 1.5,
        delta_unit: 'C'
      };

      const { inventory, identities } = extractScalarInventory('ev_test_1', value);
      expect(identities.has('Probe Alpha')).toBe(true);
      expect(inventory.length).toBeGreaterThan(0);

      const tokens = inventory.map(i => i.token);
      expect(tokens[0]).toBe('{{q:ev_test_1:1}}');

      const meanItem = inventory.find(i => i.path === 'sample_stats.mean');
      expect(meanItem).toMatchObject({
        kind: 'number',
        value: 25.5,
        unit: 'c',
        literal: '25.5C'
      });

      const dateItem = inventory.find(i => i.path === 'date');
      expect(dateItem).toMatchObject({
        kind: 'date',
        value: '2026-10-15',
        literal: '2026-10-15'
      });

      const clockItem = inventory.find(i => i.path === 'time');
      expect(clockItem).toMatchObject({
        kind: 'clock',
        value: '14:30',
        literal: '14:30'
      });
    });

    test('extracts hourly profile bins and builds pool correctly', () => {
      const hourlyValue = {
        type: 'local_hourly_profile',
        metric: 'temp_c',
        profile: {
          bins: [
            { label: '14:00', mean: 26.5, min: 24.0, max: 28.0, iqr: 2.0 },
            { label: '15:00', mean: 27.0, min: 25.0, max: 29.0, iqr: 2.5 }
          ]
        }
      };

      const { inventory } = extractScalarInventory('ev_hourly_1', hourlyValue);
      const hourlyEntries = inventory.filter(i => i.kind === 'hourly');
      expect(hourlyEntries.length).toBe(8); // 4 stats * 2 bins

      const bin14Mean = hourlyEntries.find(i => i.clock === '14:00' && i.stat === 'mean');
      expect(bin14Mean).toMatchObject({
        value: 26.5,
        unit: 'c',
        literal: '26.5C'
      });

      const pool = buildPoolFromInventory(inventory, ['Test Sensor']);
      expect(pool.hourlyTuples.some(t => t.clock === '14:00' && t.stat === 'mean' && t.val === 26.5)).toBe(true);
      expect(pool.names.has('Test Sensor')).toBe(true);
    });

    test('renderLiteral exercises all unit formats and fallbacks', () => {
      expect(renderLiteral(25, 'c')).toBe('25C');
      expect(renderLiteral(65, '%', 'humidity_pct')).toBe('65% RH');
      expect(renderLiteral(95, '%', 'coverage_pct')).toBe('95%');
      expect(renderLiteral(3.5, 'percentage_points')).toBe('3.5 percentage points');
      expect(renderLiteral(45, 'g')).toBe('45g');
      expect(renderLiteral(150, 'mm')).toBe('150mm');
      expect(renderLiteral(12, 'h')).toBe('12h');
      expect(renderLiteral(500, 'ms')).toBe('500ms');
      expect(renderLiteral(15, 'min')).toBe('15 min');
      expect(renderLiteral(42, null)).toBe('42');
      expect(renderLiteral(10, '')).toBe('10');
    });

    test('annotates trusted scalars in place without a duplicate inventory list', () => {
      const value = {
        metric: 'temp_c',
        unit: 'C',
        sample_stats: { mean: 25.5 },
        duration: { total_hours: 168, internal_gaps: { total_hours: 2 } },
        from: { value: 24.1, date: '2026-10-01' },
        to: { value: 24.9, date: '2026-10-07' },
        day: { mean: 25, min: 22 },
        night: { mean: 21, min: 19 }
      };
      const { inventory, annotatedValue } = extractScalarInventory('ev_1', value);

      // Every scalar is annotated inline as "<literal>@<n>" inside its own hierarchy.
      expect(annotatedValue.sample_stats.mean).toBe('25.5C@1');
      expect(annotatedValue.duration.total_hours).toBe('168h@2');
      expect(annotatedValue.duration.internal_gaps.total_hours).toBe('2h@3');
      expect(annotatedValue.from.value).toBe('24.1C@4');
      expect(annotatedValue.to.value).toBe('24.9C@6');
      expect(annotatedValue.day.mean).toBe('25C@8');
      expect(annotatedValue.night.mean).toBe('21C@10');

      // Paths stay distinct for internal gap vs total and day vs night.
      const byPath = Object.fromEntries(inventory.map(i => [i.path, i]));
      expect(byPath['duration.total_hours']).toMatchObject({ value: 168, unit: 'h', literal: '168h', kind: 'number' });
      expect(byPath['duration.internal_gaps.total_hours']).toMatchObject({ value: 2, unit: 'h', literal: '2h', kind: 'number' });
      expect(byPath['from.value'].token).not.toBe(byPath['to.value'].token);
      expect(byPath['day.mean'].token).not.toBe(byPath['night.mean'].token);

      // No separate rendered list: the provider line is the annotated JSON only.
      const line = `  - [ev_1] Temp: ${JSON.stringify(annotatedValue)}`;
      expect(line).not.toContain('[q:');
      expect(line).not.toContain('=25.5C');
    });

    test('never annotates untrusted or freeform fields', () => {
      const untrustedValue = { type: 'untrusted_keeper_note', untrusted: true, content: 'note says 24.5C at 12:00', mean: 24.5 };
      const out = extractScalarInventory('ev_u', untrustedValue);
      expect(out.inventory).toHaveLength(0);
      expect(out.annotatedValue).toEqual(untrustedValue);

      const mixed = extractScalarInventory('ev_m', {
        metric: 'temp_c',
        sample_stats: { mean: 24.5 },
        note: 'keeper wrote 30C',
        metadata: { secret: 42 },
        labels: { degree: 7 }
      });
      expect(mixed.inventory).toHaveLength(1);
      expect(mixed.annotatedValue.sample_stats.mean).toBe('24.5C@1');
      expect(mixed.annotatedValue.note).toBe('keeper wrote 30C');
      expect(mixed.annotatedValue.metadata).toEqual({ secret: 42 });
    });

    test('does not retain a duplicate inventory on the projection fact', () => {
      const report = denseHourlyReport();
      report.scope = { ...report.scope, id: 'primary' };
      const projection = buildReportProjection({ report, savedAt: '2026-01-08T00:00:00Z' });
      for (const fact of projection.evidenceMap.values()) {
        expect(fact).not.toHaveProperty('inventory');
        expect(fact).not.toHaveProperty('identities');
      }
    });

    test('dense 24-bin profiles keep all baseline facts and stay inside the prompt ceiling', () => {
      const report = denseHourlyReport();
      report.scope = { ...report.scope, id: 'primary' };
      const projection = buildReportProjection({ report, savedAt: '2026-01-08T00:00:00Z' });

      // Baseline parity: the old projection retained exactly these 19 facts and omitted none.
      expect(projection.evidenceMap.size).toBe(19);
      expect(projection.manifest.omissions).toHaveLength(0);

      // All six hourly profiles survive even under dense 24-bin pressure.
      const hourly = [...projection.evidenceMap.values()].filter(f => f.value?.type === 'local_hourly_profile');
      expect(hourly).toHaveLength(6);

      // Bounded: never above the 32,000-byte provider ceiling.
      expect(Buffer.byteLength(projection.projectionText)).toBeLessThanOrEqual(32000);
      expect(projection.projectionText).toContain('"mean":"24.13C@');
    });
  });

  describe('1b. Exact hourly reference clause', () => {
    const hourlyValue = {
      type: 'local_hourly_profile',
      metric: 'temp_c',
      unit: 'C',
      profile: { bins: [{ label: '12:00', mean: 24.13, min: 22.05, n: 5 }, { label: '13:00', mean: 25.13, n: 6 }] }
    };
    const hourlyMap = new Map([['ev_h', { id: 'ev_h', label: 'Hourly', value: hourlyValue, section: 'Sensor Telemetry' }]]);
    const ids = new Set(['ev_h']);
    const token = (path) => extractScalarInventory('ev_h', hourlyValue).inventory.find(i => i.path === path).token;

    const ask = (answer) => () => validateModelResponse({
      answer,
      evidence_backed_findings: [{ title: 'Hourly', detail: answer, evidence_ids: ['ev_h'], review_order: 'Context', confidence: 'Low' }],
      missing_limited_evidence: [],
      manual_questions_checks: [],
      approved_source_views: ['ev_h']
    }, ids, { question: 'q', evidenceMap: hourlyMap });

    test('accepts the exact closed reference clause matching clock and statistic', () => {
      const accepted = ask(`The recorded mean at 12:00 is ${token('profile.bins[0].mean')}.`)();
      expect(accepted.answer).toBe('The recorded mean at 12:00 is 24.13C.');
      expect(accepted.answer).not.toContain('{{q:');

      const acceptedMin = ask(`The recorded min at 12:00 is ${token('profile.bins[0].min')}.`)();
      expect(acceptedMin.answer).toBe('The recorded min at 12:00 is 22.05C.');
    });

    test('rejects a wrong bin clock, wrong statistic, non-hourly kind, extra unit and no period', () => {
      const mean12 = token('profile.bins[0].mean');
      const mean13 = token('profile.bins[1].mean');
      const min12 = token('profile.bins[0].min');
      const count = token('profile.bins[0].n');

      expect(ask(`The recorded mean at 13:00 is ${mean12}.`)).toThrow('asserts unsupported schedule time');
      expect(ask(`The recorded min at 12:00 is ${mean12}.`)).toThrow('asserts invented numeric stat');
      expect(ask(`The recorded mean at 12:00 is ${count}.`)).toThrow('asserts unsupported schedule time');
      expect(ask(`The recorded mean at 12:00 is ${mean12} C.`)).toThrow('asserts unsupported schedule time');
      expect(ask(`The recorded mean at 12:00 is ${mean13} with more prose.`)).toThrow('asserts unsupported schedule time');
      expect(ask(`The recorded mean at 12:00 is ${min12}F.`)).toThrow('asserts unsupported schedule time');

      // An hourly reference outside the closed clause confers no clock authority.
      expect(ask(`Peak hourly mean ${mean12}.`)).toThrow('asserts unsupported schedule time');
    });

    test('keeps the literal tuple guard after render', () => {
      expect(ask('The recorded mean at 12:00 is 24.13C.')()).toBeTruthy();
      expect(ask('The recorded mean at 12:00 is 25.13C.')).toThrow('asserts invented numeric stat');
      expect(ask('The recorded mean at 14:00 is 24.13C.')).toThrow('asserts unsupported schedule time');
      expect(ask('The recorded max at 12:00 is 24.13C.')).toThrow('asserts invented numeric stat');
    });
  });

  describe('5d. Producer window/bin parity, mixed lines and hyphen ranges', () => {
    const profileValue = {
      type: 'local_hourly_profile',
      series_id: 's1',
      metric: 'temp_c',
      unit: 'C',
      window: {
        id: 'last_7_days',
        start_at: '2026-01-01T00:00:00Z',
        end_at: '2026-01-08T00:00:00Z',
        start_date: '2026-01-01',
        end_date: '2026-01-07',
        range_days: 7,
        duration_hours: 168
      },
      profile: {
        available: true,
        reason: null,
        bins: [
          { hour: 0, label: '00:00', sample_count: 84, known_duration_ms: 25200000, known_duration_hours: 7, mean: 24.13, median: 24.1, min: 22.05, max: 26.31, iqr: 1.8 },
          { hour: 12, label: '12:00', sample_count: 84, known_duration_ms: 25200000, known_duration_hours: 7, mean: 28.2, median: 28.2, min: 26.1, max: 29.4, iqr: 1.6 }
        ]
      }
    };
    const profileMap = new Map([['ev_p', { id: 'ev_p', label: 'Profile', value: profileValue }]]);
    const profileIds = new Set(['ev_p']);
    const profileInv = () => extractScalarInventory('ev_p', profileValue).inventory;
    const tok = path => profileInv().find(i => i.path === path).token;

    test('annotates window dates, counts and durations plus real bin sample/duration fields', () => {
      const { annotatedValue } = extractScalarInventory('ev_p', profileValue);
      expect(annotatedValue.window.start_at).toContain('2026-01-01T00:00:00Z@');
      expect(annotatedValue.window.end_at).toContain('2026-01-08T00:00:00Z@');
      expect(annotatedValue.window.start_date).toContain('2026-01-01@');
      expect(annotatedValue.window.end_date).toContain('2026-01-07@');
      expect(annotatedValue.window.range_days).toMatch(/^7@\d+$/);
      expect(annotatedValue.window.duration_hours).toMatch(/^168h@\d+$/);
      expect(annotatedValue.profile.bins[0].sample_count).toMatch(/^84@\d+$/);
      expect(annotatedValue.profile.bins[0].known_duration_ms).toMatch(/^25200000ms@\d+$/);
      expect(annotatedValue.profile.bins[0].known_duration_hours).toMatch(/^7h@\d+$/);

      const byPath = Object.fromEntries(profileInv().map(i => [i.path, i]));
      expect(byPath['window.range_days']).toMatchObject({ kind: 'number', unit: '', value: 7 });
      expect(byPath['window.duration_hours']).toMatchObject({ kind: 'number', unit: 'h', literal: '168h' });
      expect(byPath['profile.bins[0].sample_count']).toMatchObject({ kind: 'number', unit: '', value: 84 });
      expect(byPath['profile.bins[0].known_duration_ms']).toMatchObject({ kind: 'number', unit: 'ms', literal: '25200000ms' });
      expect(byPath['profile.bins[0].known_duration_hours']).toMatchObject({ kind: 'number', unit: 'h', literal: '7h' });
    });

    test('raw window/bin prose keeps closed numeric, date and clock authority', () => {
      const response = {
        answer: 'The 7-day window ran from 2026-01-01 to 2026-01-07. Each hourly bin holds 84 samples. Each bin covers 7h of known duration. The window spans 168h.',
        evidence_backed_findings: [{ title: 'Window', detail: 'The window spans 168h and each bin covers 7h.', evidence_ids: ['ev_p'], review_order: 'Context', confidence: 'Low' }],
        missing_limited_evidence: ['84 samples per bin is recorded.'],
        manual_questions_checks: ['Compare 2026-01-01 with 2026-01-07.'],
        approved_source_views: ['ev_p']
      };
      const out = validateModelResponse(response, profileIds, { question: 'q', evidenceMap: profileMap });
      expect(out.answer).toContain('168h');
      expect(out.missing_limited_evidence[0]).toContain('84 samples');
    });

    test('reference window/bin quantities render exact canonical values', () => {
      const out = validateModelResponse({
        answer: `Each hourly bin holds ${tok('profile.bins[0].sample_count')} samples and covers ${tok('profile.bins[0].known_duration_hours')}. The window spans ${tok('window.duration_hours')} from ${tok('window.start_date')} to ${tok('window.end_date')}.`,
        evidence_backed_findings: [{ title: 'Window', detail: `Each bin holds ${tok('profile.bins[1].sample_count')} samples.`, evidence_ids: ['ev_p'], review_order: 'Context', confidence: 'Low' }],
        missing_limited_evidence: [],
        manual_questions_checks: [],
        approved_source_views: ['ev_p']
      }, profileIds, { question: 'q', evidenceMap: profileMap });
      expect(out.answer).toBe('Each hourly bin holds 84 samples and covers 7h. The window spans 168h from 2026-01-01 to 2026-01-07.');
      expect(out.evidence_backed_findings[0].detail).toBe('Each bin holds 84 samples.');
    });

    test('invalid-label bins keep generic quantities but confer no hourly clock authority', () => {
      const invalid = {
        type: 'local_hourly_profile',
        metric: 'temp_c',
        unit: 'C',
        profile: { available: true, bins: [{ label: 'noon', mean: 24.13, sample_count: 10 }] }
      };
      const { inventory, annotatedValue } = extractScalarInventory('ev_i', invalid);
      expect(annotatedValue.profile.bins[0].mean).toBe('24.13C@1');
      expect(inventory.find(i => i.path === 'profile.bins[0].mean').kind).toBe('number');
      expect(inventory.some(i => i.kind === 'hourly')).toBe(false);

      const map = new Map([['ev_i', { id: 'ev_i', label: 'I', value: invalid }]]);
      // Generic value is still citable...
      expect(() => validateModelResponse({
        answer: 'Mean was 24.13C.',
        evidence_backed_findings: [{ title: 'T', detail: 'Mean 24.13C.', evidence_ids: ['ev_i'], review_order: 'Context', confidence: 'Low' }],
        missing_limited_evidence: [], manual_questions_checks: [], approved_source_views: ['ev_i']
      }, new Set(['ev_i']), { question: 'q', evidenceMap: map })).not.toThrow();
      // ...but a clock claim has no authority.
      expect(() => validateModelResponse({
        answer: 'The recorded mean at 12:00 is 24.13C.',
        evidence_backed_findings: [{ title: 'T', detail: 'Mean 24.13C.', evidence_ids: ['ev_i'], review_order: 'Context', confidence: 'Low' }],
        missing_limited_evidence: [], manual_questions_checks: [], approved_source_views: ['ev_i']
      }, new Set(['ev_i']), { question: 'q', evidenceMap: map })).toThrow('asserts unsupported schedule time');
    });

    test('mixed literal and reference lines pass in every prose location', () => {
      const targetValue = { type: 'targets', temperature_day: { min_c: 24, max_c: 28 } };
      const targetMap = new Map([
        ['ev_t', { id: 'ev_t', label: 'T', value: targetValue }],
        ['ev_p', { id: 'ev_p', label: 'Profile', value: profileValue }]
      ]);
      const ids = new Set(['ev_t', 'ev_p']);
      const targetTok = path => extractScalarInventory('ev_t', targetValue).inventory.find(i => i.path === path).token;
      // The literal hourly line is authorised by the cited hourly profile; the other line cites
      // the target fact. Each line keeps its own form: literal tuple vs reference.
      const mixed = `The recorded mean at 00:00 is 24.13C.\nDay target ${targetTok('temperature_day.min_c')}.`;
      const base = {
        answer: mixed,
        evidence_backed_findings: [{ title: 'Mixed', detail: mixed, evidence_ids: ['ev_t', 'ev_p'], review_order: 'Context', confidence: 'Low' }],
        missing_limited_evidence: [mixed],
        manual_questions_checks: [mixed],
        approved_source_views: ['ev_t', 'ev_p']
      };
      const out = validateModelResponse(base, ids, { question: 'q', evidenceMap: targetMap });
      expect(out.answer).toBe('The recorded mean at 00:00 is 24.13C.\nDay target 24C.');
      expect(out.missing_limited_evidence[0]).not.toContain('{{q:');
      expect(out.manual_questions_checks[0]).not.toContain('{{q:');
    });

    test('hyphen ranges are allowed only directly between compatible references', () => {
      const targetValue = { type: 'targets', temperature_day: { min_c: 24, max_c: 28 }, humidity_day: { min_pct: 60, max_pct: 80 } };
      const map = new Map([['ev_t', { id: 'ev_t', label: 'T', value: targetValue }]]);
      const ids = new Set(['ev_t']);
      const t = path => extractScalarInventory('ev_t', targetValue).inventory.find(i => i.path === path).token;
      const build = answer => ({
        answer,
        evidence_backed_findings: [{ title: 'T', detail: answer, evidence_ids: ['ev_t'], review_order: 'Context', confidence: 'Low' }],
        missing_limited_evidence: [], manual_questions_checks: [], approved_source_views: ['ev_t']
      });
      const run = answer => () => validateModelResponse(build(answer), ids, { question: 'q', evidenceMap: map });

      expect(run(`Day range ${t('temperature_day.min_c')}-${t('temperature_day.max_c')}.`)())
        .toMatchObject({ answer: 'Day range 24C-28C.' });
      expect(run(`Humidity ${t('humidity_day.min_pct')}\u2013${t('humidity_day.max_pct')}.`)())
        .toMatchObject({ answer: 'Humidity 60%–80%.' });
      expect(run(`Day range ${t('temperature_day.min_c')} to ${t('temperature_day.max_c')}.`)()).toBeTruthy();

      // Mixed units, a lone sign, a gapped hyphen and a trailing unit must all fail closed.
      expect(run(`Range ${t('temperature_day.min_c')}-${t('humidity_day.min_pct')}.`))
        .toThrow('asserts invented numeric stat (-)');
      expect(run(`Range -${t('temperature_day.min_c')}.`)).toThrow('asserts invented numeric stat');
      expect(run(`Range ${t('temperature_day.min_c')} -${t('temperature_day.max_c')}.`))
        .toThrow('asserts invented numeric stat (-)');
      expect(run(`Range ${t('temperature_day.min_c')}-F.`)).toThrow('asserts invented numeric stat');
      expect(run(`Range ${t('temperature_day.min_c')}${t('temperature_day.max_c')}.`))
        .toThrow('asserts invented numeric stat');
    });

    test('nested hourly profiles keep hierarchical bin paths', () => {
      const value = { metrics: { temp_c: { local_hourly_profile: {
        type: 'local_hourly_profile', metric: 'temp_c', unit: 'C',
        profile: { bins: [{ label: '07:00', mean: 23.75 }] }
      } } } };
      const { inventory, annotatedValue } = extractScalarInventory('ev_nested', value);
      expect(inventory[0].path).toBe('metrics.temp_c.local_hourly_profile.profile.bins[0].mean');
      expect(annotatedValue.metrics.temp_c.local_hourly_profile.profile.bins[0].mean).toBe('23.75C@1');
    });

    test('humidity profiles annotate hourly stats with percent RH', () => {
      const value = {
        type: 'local_hourly_profile',
        metric: 'humidity_pct',
        unit: '%RH',
        profile: { available: true, bins: [{ label: '06:00', mean: 61.37, sample_count: 12 }] }
      };
      const { inventory, annotatedValue } = extractScalarInventory('ev_hum', value);
      expect(annotatedValue.profile.bins[0].mean).toBe('61.37% RH@1');
      expect(inventory.find(i => i.kind === 'hourly')).toMatchObject({ unit: '%', stat: 'mean', clock: '06:00' });
    });

    test('untrusted and repeated bin objects never gain hourly authority', () => {
      const shared = { label: '05:00', mean: 23.5 };
      const value = {
        type: 'local_hourly_profile',
        metric: 'temp_c',
        unit: 'C',
        profile: { bins: [null, 'not-a-bin', { label: '04:00', mean: 23.1, untrusted: true }, shared, shared] }
      };
      const { inventory, annotatedValue } = extractScalarInventory('ev_dup', value);
      expect(inventory.filter(i => i.kind === 'hourly')).toHaveLength(1);
      expect(annotatedValue.profile.bins[0]).toBeNull();
      expect(annotatedValue.profile.bins[1]).toBe('not-a-bin');
      expect(annotatedValue.profile.bins[2]).toEqual({ label: '04:00', mean: 23.1, untrusted: true });
      expect(annotatedValue.profile.bins[3].mean).toBe(annotatedValue.profile.bins[4].mean);
    });

    test('primitive numeric arrays gain no measurement authority', () => {
      const value = { metric: 'temp_c', readings: [24.1, 24.2, 24.3], counts: [1, 2, 3] };
      const { inventory, annotatedValue } = extractScalarInventory('ev_a', value);
      expect(inventory).toHaveLength(0);
      expect(annotatedValue.readings).toEqual([24.1, 24.2, 24.3]);
      expect(annotatedValue.counts).toEqual([1, 2, 3]);
    });

    test('every ISO and clock match in a typed string gets its own reference', () => {
      const value = {
        timestamp: '2026-01-01T00:00:00Z/2026-01-08T00:00:00Z',
        window: { start_at: '2026-01-02T00:00:00Z', end_at: '2026-01-09T00:00:00Z' },
        schedule: { start_time: '08:00 and 20:00' }
      };
      const { inventory, annotatedValue } = extractScalarInventory('ev_m', value);
      expect(annotatedValue.timestamp).toMatch(/^2026-01-01T00:00:00Z@\d+\/2026-01-08T00:00:00Z@\d+$/);
      expect(annotatedValue.schedule.start_time).toMatch(/^08:00@\d+ and 20:00@\d+$/);
      const dates = inventory.filter(i => i.kind === 'date');
      const clocks = inventory.filter(i => i.kind === 'clock');
      expect(dates).toHaveLength(4);
      expect(clocks).toHaveLength(2);
      expect(new Set(inventory.map(i => i.token)).size).toBe(inventory.length);
    });
  });

  describe('5e. Clamped window effective_days grounding and public-API regression', () => {
    const clampedWindow = {
      id: 'selected_7d',
      label: '7-local-date window',
      mode: 'selected_period',
      is_rolling: false,
      range_days: 7,
      start_at: '2026-08-18T00:00:00.000Z',
      end_at: '2026-08-24T18:00:00.000Z',
      start_date: '2026-08-18',
      end_date: '2026-08-24',
      final_date_partial: true,
      is_clamped: true,
      effective_start_date: '2026-08-20',
      effective_days: 5
    };

    const syntheticReport = {
      contract_version: 'keeper-report-v1',
      scope: { id: 'primary', name: 'Main Vivarium', kind: 'enclosure' },
      period: { startDate: '2026-08-18', endDate: '2026-08-24', timezone: 'UTC' },
      temperature_unit: 'c',
      telemetry: {
        summary: {
          windows: [{
            window: clampedWindow,
            probes: [{
              series_id: 'upper',
              name: 'Probe 37',
              purpose: 'Air monitoring',
              metrics: {
                temp_c: {
                  sample_count: 114,
                  sample_stats: { min: 24.13, max: 28.2, mean: 26.2, median: 28.2, iqr: 4.07 }
                }
              }
            }]
          }]
        },
        details: {
          evidence: {
            windows: [{
              window: clampedWindow,
              series: [{
                series_id: 'upper',
                name: 'Probe 37',
                metrics: {
                  temp_c: {
                    day_night: {
                      day: { mean: 28.2, median: 28.2, min: 28.2, max: 28.2, iqr: 0 },
                      night: { mean: 24.13, median: 24.13, min: 24.13, max: 24.13, iqr: 0 },
                      diurnal_delta: { day_mean_minus_night_mean: 4.07 }
                    }
                  }
                }
              }]
            }]
          }
        }
      }
    };

    test('annotates window.effective_days as unitless count at producer paths only', () => {
      // 1. Nested window object (metric_summary, day_night, local_hourly_profile)
      const resWindow = extractScalarInventory('ev_w', { window: { range_days: 7, effective_days: 5 } });
      expect(resWindow.annotatedValue.window.effective_days).toBe('5@2');
      expect(resWindow.inventory.find(i => i.path === 'window.effective_days')).toMatchObject({
        kind: 'number',
        unit: '',
        value: 5,
        literal: '5'
      });

      // 2. Event response window evidence
      const resEventWin = extractScalarInventory('ev_ew', { type: 'event_response_window', range_days: 7, effective_days: 5 });
      expect(resEventWin.annotatedValue.effective_days).toBe('5@2');
      expect(resEventWin.inventory.find(i => i.path === 'effective_days')).toMatchObject({
        kind: 'number',
        unit: '',
        value: 5,
        literal: '5'
      });

      // 3. Untrusted, private metadata, and non-window paths are never annotated
      const resOther = extractScalarInventory('ev_o', { other: { effective_days: 5 } });
      expect(resOther.annotatedValue.other.effective_days).toBe(5);
      expect(resOther.inventory).toHaveLength(0);

      const resUntrusted = extractScalarInventory('ev_u', { untrusted: true, window: { effective_days: 5 } });
      expect(resUntrusted.annotatedValue.window.effective_days).toBe(5);
      expect(resUntrusted.inventory).toHaveLength(0);

      const resMeta = extractScalarInventory('ev_m', { metadata: { effective_days: 5 } });
      expect(resMeta.annotatedValue.metadata.effective_days).toBe(5);
      expect(resMeta.inventory).toHaveLength(0);
    });

    test('public-API synthetic regression: buildReportProjection and validateModelResponse for metric_summary and day_night', () => {
      const projection = buildReportProjection({ report: syntheticReport, savedAt: '2026-08-24T18:00:00.000Z' });
      const ids = new Set(projection.evidenceMap.keys());
      const em = projection.evidenceMap;

      // Prompt projection exposes annotated references, not bare numeric stat
      expect(projection.projectionText).not.toContain('"effective_days":5,');
      expect(projection.projectionText).toContain('"effective_days":"5@');

      const metricFact = [...em.values()].find(f => f.value?.type === 'metric_summary');
      const dayNightFact = [...em.values()].find(f => f.value?.type === 'day_night');
      expect(metricFact).toBeDefined();
      expect(dayNightFact).toBeDefined();

      const metricInv = extractScalarInventory(metricFact.id, metricFact.value).inventory;
      const metricEffTok = metricInv.find(i => i.path === 'window.effective_days')?.token;
      expect(metricEffTok).toMatch(/^\{\{q:ev_telemetry_\d+:\d+\}\}$/);

      const dayNightInv = extractScalarInventory(dayNightFact.id, dayNightFact.value).inventory;
      const dayNightEffTok = dayNightInv.find(i => i.path === 'window.effective_days')?.token;
      expect(dayNightEffTok).toMatch(/^\{\{q:ev_telemetry_\d+:\d+\}\}$/);

      const run = (detail, factId) => validateModelResponse({
        answer: 'Coverage summary.',
        evidence_backed_findings: [{ title: 'Coverage', detail, evidence_ids: [factId], review_order: 'Context', confidence: 'Low' }],
        missing_limited_evidence: [],
        manual_questions_checks: [],
        approved_source_views: [factId]
      }, ids, { question: 'q', evidenceMap: em });

      // Metric summary: valid 5-day claim accepts (literal and reference token)
      expect(run('The effective recorded span was 5 days.', metricFact.id).answer).toBe('Coverage summary.');
      const renderedMetric = run(`The effective recorded span was ${metricEffTok} days.`, metricFact.id);
      expect(renderedMetric.evidence_backed_findings[0].detail).toBe('The effective recorded span was 5 days.');

      // Metric summary: existing range_days (7 days) accepted remains
      expect(run('The recorded window spanned 7 days.', metricFact.id).answer).toBe('Coverage summary.');

      // Metric summary: wrong 6 days and unsupported quantity remain rejected
      expect(() => run('The effective recorded span was 6 days.', metricFact.id))
        .toThrow('asserts invented numeric stat (6)');
      expect(() => run('The effective recorded span was 5C.', metricFact.id))
        .toThrow('asserts invented numeric stat (5)');
      expect(() => run('The effective recorded span was 5%.', metricFact.id))
        .toThrow('asserts invented numeric stat (5)');

      // Day/night: valid 5-day claim accepts (literal and reference token)
      expect(run('The effective recorded span was 5 days.', dayNightFact.id).answer).toBe('Coverage summary.');
      const renderedDn = run(`The effective recorded span was ${dayNightEffTok} days.`, dayNightFact.id);
      expect(renderedDn.evidence_backed_findings[0].detail).toBe('The effective recorded span was 5 days.');

      // Day/night: existing range_days (7 days) accepted remains
      expect(run('The recorded window spanned 7 days.', dayNightFact.id).answer).toBe('Coverage summary.');

      // Day/night: wrong 6 days and unsupported quantity remain rejected
      expect(() => run('The effective recorded span was 6 days.', dayNightFact.id))
        .toThrow('asserts invented numeric stat (6)');
      expect(() => run('The effective recorded span was 5C.', dayNightFact.id))
        .toThrow('asserts invented numeric stat (5)');
      expect(() => run('The effective recorded span was 5%.', dayNightFact.id))
        .toThrow('asserts invented numeric stat (5)');
    });
  });
});
