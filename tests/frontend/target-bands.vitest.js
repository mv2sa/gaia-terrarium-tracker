import { describe, expect, it } from 'vitest';
import { lightingWindowMinutes, isDayLabel, tempRangeForLabel, humidityRangeForLabel } from '../../public/app/domain/target-bands.js';

describe('domain/target-bands', () => {
  describe('lightingWindowMinutes', () => {
    it('derives on/off minutes from a start_time+end_time lighting row', () => {
      const baseline = { schedules: { main_lights: [{ start_time: '07:00', end_time: '19:00' }] } };
      expect(lightingWindowMinutes(baseline)).toEqual({ start: 7 * 60, end: 19 * 60 });
    });

    it('derives on/off minutes from separate on/off action rows', () => {
      const baseline = {
        schedules: {
          main_lights: [
            { time: '8am', action: 'on' },
            { time: '8pm', action: 'off' }
          ]
        }
      };
      expect(lightingWindowMinutes(baseline)).toEqual({ start: 8 * 60, end: 20 * 60 });
    });

    it('merges multiple start_time+end_time rows to the widest on/off span, skipping unparseable rows', () => {
      const baseline = {
        schedules: {
          main_lights: [
            { start_time: 'not-a-time' }, // skipped: unparseable start
            { start_time: '07:00', end_time: '18:00' },
            { start_time: '06:00', end_time: '19:00' }
          ]
        }
      };
      expect(lightingWindowMinutes(baseline)).toEqual({ start: 6 * 60, end: 19 * 60 });
    });

    it('falls back to the default 07:00-19:00 window when no rows are configured', () => {
      expect(lightingWindowMinutes({})).toEqual({ start: 7 * 60, end: 19 * 60 });
      expect(lightingWindowMinutes({ schedules: { main_lights: [{ time: 'not-a-time' }] } }))
        .toEqual({ start: 7 * 60, end: 19 * 60 });
    });
  });

  describe('isDayLabel', () => {
    const baseline = { schedules: { main_lights: [{ start_time: '07:00', end_time: '19:00' }] } };

    it('treats hours inside the lighting window as day', () => {
      expect(isDayLabel('12:00', baseline)).toBe(true);
      expect(isDayLabel('06:00', baseline)).toBe(false);
      expect(isDayLabel('19:00', baseline)).toBe(false);
    });

    it('handles an overnight lighting window (start > end)', () => {
      const overnight = { schedules: { main_lights: [{ start_time: '20:00', end_time: '06:00' }] } };
      expect(isDayLabel('22:00', overnight)).toBe(true);
      expect(isDayLabel('12:00', overnight)).toBe(false);
    });

    it('defaults to day for labels without an hour suffix', () => {
      expect(isDayLabel('2024-01-01', baseline)).toBe(true);
      expect(isDayLabel('', baseline)).toBe(true);
    });
  });

  describe('tempRangeForLabel', () => {
    const tempDay = { min: 24, max: 28 };
    const tempNight = { min: 18, max: 22 };
    const baseline = { schedules: { main_lights: [{ start_time: '07:00', end_time: '19:00' }] } };

    it('splits day/night targets by lighting window only in the 24h (1d) view', () => {
      expect(tempRangeForLabel('12:00', { tempDay, tempNight }, baseline, '1d')).toBe(tempDay);
      expect(tempRangeForLabel('02:00', { tempDay, tempNight }, baseline, '1d')).toBe(tempNight);
    });

    it('consumes structured bucket objects with local_minute directly without label parsing', () => {
      const dayBucket = { local_hour: 14, local_minute: 30, label: 'custom label' };
      const nightBucket = { local_hour: 2, local_minute: 15, label: 'custom label' };
      expect(tempRangeForLabel(dayBucket, { tempDay, tempNight }, baseline, '1d')).toBe(tempDay);
      expect(tempRangeForLabel(nightBucket, { tempDay, tempNight }, baseline, '1d')).toBe(tempNight);
    });

    it('does not split day/night targets outside the 24h view', () => {
      expect(tempRangeForLabel('12:00', { tempDay, tempNight }, baseline, '30d')).toBeNull();
    });

    it('treats identical day/night temperature ranges as a single target outside 24h', () => {
      const same = { min: 22, max: 26 };
      expect(tempRangeForLabel('12:00', { tempDay: same, tempNight: same }, baseline, '30d')).toBe(same);
    });

    it('falls back to whichever single target is configured', () => {
      expect(tempRangeForLabel('12:00', { tempDay, tempNight: null }, baseline, '30d')).toBe(tempDay);
      expect(tempRangeForLabel('12:00', { tempDay: null, tempNight }, baseline, '30d')).toBe(tempNight);
    });

    it('returns null when no temp target is configured', () => {
      expect(tempRangeForLabel('12:00', { tempDay: null, tempNight: null }, baseline, '1d')).toBeNull();
    });

    describe('humidityRangeForLabel', () => {
      const humidityDay = { min: 60, max: 75 };
      const humidityNight = { min: 75, max: 90 };
      const baseline = { schedules: { main_lights: [{ start_time: '07:00', end_time: '19:00' }] } };

      it('splits day/night humidity by lighting window only in the 24h view', () => {
        expect(humidityRangeForLabel('12:00', { humidityDay, humidityNight }, baseline, '1d')).toBe(humidityDay);
        expect(humidityRangeForLabel('02:00', { humidityDay, humidityNight }, baseline, '1d')).toBe(humidityNight);
      });

      it('does not split day/night humidity outside the 24h view', () => {
        expect(humidityRangeForLabel('12:00', { humidityDay, humidityNight }, baseline, '30d')).toBeNull();
      });

      it('treats identical day/night humidity ranges as a single target outside 24h', () => {
        const same = { min: 60, max: 80 };
        expect(humidityRangeForLabel('12:00', { humidityDay: same, humidityNight: same }, baseline, '30d')).toBe(same);
      });

      it('falls back to whichever single humidity target is configured', () => {
        expect(humidityRangeForLabel('12:00', { humidityDay, humidityNight: null }, baseline, '30d')).toBe(humidityDay);
        expect(humidityRangeForLabel('12:00', { humidityDay: null, humidityNight }, baseline, '30d')).toBe(humidityNight);
      });
    });
  });
});
