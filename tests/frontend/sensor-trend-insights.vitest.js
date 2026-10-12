import { describe, expect, it } from 'vitest';
import { sensorTrendLabels, pctInRange, tempTargetSummary, humidityTargetSummary } from '../../public/app/features/sensor-trend-insights.js';

describe('features/sensor-trend-insights', () => {
  describe('sensorTrendLabels', () => {
    it('shortens hourly "YYYY-MM-DD HH:00" labels to just the time', () => {
      expect(sensorTrendLabels([{ label: '2024-05-01 14:00' }])).toEqual(['2:00 PM']);
    });

    it('formats daily "YYYY-MM-DD" labels as month/day', () => {
      expect(sensorTrendLabels([{ label: '2024-05-01' }])).toEqual(
        [new Date(2024, 4, 1).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })]
      );
    });

    it('formats monthly "YYYY-MM" labels as month/year', () => {
      expect(sensorTrendLabels([{ label: '2024-05' }])).toEqual(
        [new Date(2024, 4, 1).toLocaleDateString(undefined, { month: 'short', year: '2-digit' })]
      );
    });

    it('passes through unrecognized/missing labels unchanged', () => {
      expect(sensorTrendLabels([{ label: 'custom' }, {}])).toEqual(['custom', '']);
    });
  });

  describe('pctInRange', () => {
    it('returns null when no target range is configured (missing data stays visible, not hidden)', () => {
      expect(pctInRange([1, 2, 3], null)).toBeNull();
    });

    it('returns null when there are no finite values to compare', () => {
      expect(pctInRange([NaN, undefined], { min: 0, max: 10 })).toBeNull();
    });

    it('computes the percentage of finite values within [min, max]', () => {
      expect(pctInRange([1, 5, 20], { min: 0, max: 10 })).toBe(67);
      expect(pctInRange([1, 2, 3], { min: 0, max: 10 })).toBe(100);
    });

    it('applies a converter before comparing against the range', () => {
      const toFahrenheit = c => (c * 9) / 5 + 32;
      // 0°C -> 32°F (within [32,122]), 100°C -> 212°F (outside) => 1/2 = 50%.
      expect(pctInRange([0, 100], { min: 0, max: 50 }, toFahrenheit)).toBe(50);
    });
  });

  describe('tempTargetSummary', () => {
    const buckets = [
      { label: '02:00', temp_c: 20 },
      { label: '14:00', temp_c: 26 },
      { label: '15:00', temp_c: 40 }
    ];
    const baseline = { schedules: { main_lights: [{ start_time: '07:00', end_time: '19:00' }] } };

    it('reports "not configured" when neither day nor night targets exist', () => {
      expect(tempTargetSummary(buckets, {}, baseline)).toEqual({ pct: null, note: 'Temp target not configured' });
    });

    it('asks the keeper to switch to 24h view when both day/night targets exist outside 1d', () => {
      const targets = { tempDay: { min: 24, max: 28 }, tempNight: { min: 18, max: 22 } };
      expect(tempTargetSummary(buckets, targets, baseline, { activeTrendRange: '30d' }))
        .toEqual({ pct: null, note: 'Use 24h view for day/night temp target split' });
    });

    it('treats identical day/night temperature as one comparable target outside 24h', () => {
      const same = { min: 18, max: 28 };
      const result = tempTargetSummary(buckets, { tempDay: same, tempNight: same }, baseline, { activeTrendRange: '30d' });
      expect(result).toEqual({ pct: 67, note: null });
    });

    it('computes the day/night-aware in-range percentage for the 1d view', () => {
      const targets = { tempDay: { min: 24, max: 28 }, tempNight: { min: 18, max: 22 } };
      const result = tempTargetSummary(buckets, targets, baseline, { activeTrendRange: '1d' });
      // 02:00 (night, 20 in [18,22] ok), 14:00 (day, 26 in [24,28] ok), 15:00 (day, 40 not in range)
      expect(result.pct).toBe(67);
      expect(result.note).toBeNull();
    });

    it('applies a temperature unit converter when comparing buckets against the target', () => {
      const targets = { tempDay: { min: 20, max: 30 }, tempNight: null };
      const toFahrenheit = c => (c * 9) / 5 + 32;
      const result = tempTargetSummary(buckets, targets, baseline, { activeTrendRange: '30d', convertTempC: toFahrenheit });
      expect(result.note).toBeNull();
      expect(typeof result.pct).toBe('number');
    });

    it('reports "no comparable buckets" when no bucket has a finite value in a configured range', () => {
      const targets = { tempDay: { min: 24, max: 28 }, tempNight: null };
      const result = tempTargetSummary([{ label: '02:00', temp_c: NaN }], targets, baseline, { activeTrendRange: '30d' });
      expect(result).toEqual({ pct: null, note: 'No comparable temp buckets' });
    });

    describe('humidityTargetSummary', () => {
      const buckets = [
        { label: '02:00', humidity_pct: 82 },
        { label: '14:00', humidity_pct: 65 },
        { label: '15:00', humidity_pct: 40 }
      ];
      const baseline = { schedules: { main_lights: [{ start_time: '07:00', end_time: '19:00' }] } };

      it('reports "not configured" when neither day nor night humidity targets exist', () => {
        expect(humidityTargetSummary(buckets, {}, baseline)).toEqual({ pct: null, note: 'Humidity target not configured' });
      });

      it('asks for 24h view when both day/night humidity targets exist outside 1d', () => {
        const targets = { humidityDay: { min: 60, max: 75 }, humidityNight: { min: 75, max: 90 } };
        expect(humidityTargetSummary(buckets, targets, baseline, { activeTrendRange: '30d' }))
          .toEqual({ pct: null, note: 'Use 24h view for day/night humidity target split' });
      });

      it('treats identical day/night humidity as one comparable target outside 24h', () => {
        const same = { min: 60, max: 90 };
        const result = humidityTargetSummary(buckets, { humidityDay: same, humidityNight: same }, baseline, { activeTrendRange: '30d' });
        expect(result).toEqual({ pct: 67, note: null });
      });

      it('computes day/night humidity in-range percentage for the 1d view', () => {
        const targets = { humidityDay: { min: 60, max: 75 }, humidityNight: { min: 75, max: 90 } };
        const result = humidityTargetSummary(buckets, targets, baseline, { activeTrendRange: '1d' });
        expect(result).toEqual({ pct: 67, note: null });
      });
    });
  });
});
