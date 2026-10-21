'use strict';

const {
  partsAt,
  zonedWallTimeToInstant,
  isValidIanaTimezone,
  resolveInstallationTimezone
} = require('../lib/trend-window');

function uncachedPartsAt(milliseconds, timezone) {
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone: timezone,
    hour12: false,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit'
  });
  const date = new Date(Number(milliseconds instanceof Date ? milliseconds.getTime() : milliseconds));
  return formatter.formatToParts(date).reduce((parts, part) => {
    if (part.type !== 'literal') parts[part.type] = part.value;
    return parts;
  }, {});
}

describe('trend-window-cache', () => {
  const originalEnvTz = process.env.TZ;
  afterEach(() => {
    if (originalEnvTz === undefined) {
      delete process.env.TZ;
    } else {
      process.env.TZ = originalEnvTz;
    }
  });

  describe('adversarial reference equivalence across timezones, transitions and edge cases', () => {
    const scenarios = [
      {
        zone: 'America/Los_Angeles',
        instants: [
          Date.UTC(2026, 2, 8, 9, 30), // Spring forward 02:00 -> 03:00 (UTC 10:00 is 03:00 PDT)
          Date.UTC(2026, 2, 8, 10, 0),
          Date.UTC(2026, 10, 1, 8, 30), // Fall back 02:00 -> 01:00
          Date.UTC(2026, 10, 1, 9, 30)
        ]
      },
      {
        zone: 'Europe/London',
        instants: [
          Date.UTC(2026, 2, 29, 0, 30), // GMT -> BST (01:00 -> 02:00)
          Date.UTC(2026, 2, 29, 1, 30),
          Date.UTC(2026, 9, 25, 0, 30), // BST -> GMT (02:00 -> 01:00)
          Date.UTC(2026, 9, 25, 1, 30)
        ]
      },
      {
        zone: 'Australia/Lord_Howe', // 30-minute DST transition (+10:30 to +11:00)
        instants: [
          Date.UTC(2026, 9, 3, 15, 15),
          Date.UTC(2026, 9, 3, 16, 15),
          Date.UTC(2026, 3, 4, 15, 45),
          Date.UTC(2026, 3, 4, 16, 45)
        ]
      },
      {
        zone: 'Asia/Kathmandu', // Fixed +05:45 non-hour offset
        instants: [
          Date.UTC(2026, 0, 1, 0, 0),
          Date.UTC(2026, 5, 15, 6, 15),
          Date.UTC(2026, 11, 31, 23, 45)
        ]
      },
      {
        zone: 'Pacific/Apia', // 2011 International Date Line shift skipping 2011-12-30
        instants: [
          Date.UTC(2011, 11, 29, 23, 59),
          Date.UTC(2011, 11, 31, 0, 1)
        ]
      }
    ];

    const verifiedWallTimes = [
      {
        zone: 'America/Los_Angeles',
        date: '2026-03-08',
        time: '02:30:00',
        earlier: NaN,
        later: NaN
      },
      {
        zone: 'America/Los_Angeles',
        date: '2026-11-01',
        time: '01:30:00',
        earlier: Date.parse('2026-11-01T08:30:00.000Z'),
        later: Date.parse('2026-11-01T09:30:00.000Z')
      },
      {
        zone: 'Europe/London',
        date: '2026-03-29',
        time: '01:30:00',
        earlier: NaN,
        later: NaN
      },
      {
        zone: 'Europe/London',
        date: '2026-10-25',
        time: '01:30:00',
        earlier: Date.parse('2026-10-25T00:30:00.000Z'),
        later: Date.parse('2026-10-25T01:30:00.000Z')
      },
      {
        zone: 'Australia/Lord_Howe',
        date: '2026-10-04',
        time: '02:15:00',
        earlier: NaN,
        later: NaN
      },
      {
        zone: 'Australia/Lord_Howe',
        date: '2026-10-04',
        time: '02:30:00',
        earlier: Date.parse('2026-10-03T15:30:00.000Z'),
        later: Date.parse('2026-10-03T15:30:00.000Z')
      },
      {
        zone: 'Australia/Lord_Howe',
        date: '2026-04-05',
        time: '01:45:00',
        earlier: Date.parse('2026-04-04T14:45:00.000Z'),
        later: Date.parse('2026-04-04T15:15:00.000Z')
      },
      {
        zone: 'Australia/Lord_Howe',
        date: '2026-04-05',
        time: '02:00:00',
        earlier: Date.parse('2026-04-04T15:30:00.000Z'),
        later: Date.parse('2026-04-04T15:30:00.000Z')
      },
      {
        zone: 'Asia/Kathmandu',
        date: '2026-06-15',
        time: '12:00:00',
        earlier: Date.parse('2026-06-15T06:15:00.000Z'),
        later: Date.parse('2026-06-15T06:15:00.000Z')
      },
      {
        zone: 'Pacific/Apia',
        date: '2011-12-30',
        time: '12:00:00',
        earlier: NaN,
        later: NaN
      },
      {
        zone: 'Pacific/Apia',
        date: '2011-12-29',
        time: '12:00:00',
        earlier: Date.parse('2011-12-29T22:00:00.000Z'),
        later: Date.parse('2011-12-29T22:00:00.000Z')
      },
      {
        zone: 'Pacific/Apia',
        date: '2011-12-31',
        time: '12:00:00',
        earlier: Date.parse('2011-12-30T22:00:00.000Z'),
        later: Date.parse('2011-12-30T22:00:00.000Z')
      }
    ];

    test('cold and warm partsAt exactly matches uncached Intl reference', () => {
      for (const scenario of scenarios) {
        for (const ms of scenario.instants) {
          const expected = uncachedPartsAt(ms, scenario.zone);
          // Cold call
          const cold = partsAt(ms, scenario.zone);
          expect(cold).toEqual(expected);
          // Warm call (from cache)
          const warm = partsAt(ms, scenario.zone);
          expect(warm).toEqual(expected);
        }
      }
    });

    test('cold and warm zonedWallTimeToInstant handles gap and overlap times against explicit reference', () => {
      for (const wt of verifiedWallTimes) {
        // Cold earlier
        const coldEarlier = zonedWallTimeToInstant(wt.date, wt.time, wt.zone, { disambiguation: 'earlier' });
        // Warm earlier
        const warmEarlier = zonedWallTimeToInstant(wt.date, wt.time, wt.zone, { disambiguation: 'earlier' });
        if (Number.isNaN(wt.earlier)) {
          expect(coldEarlier).toBeNaN();
          expect(warmEarlier).toBeNaN();
        } else {
          expect(coldEarlier).toBe(wt.earlier);
          expect(warmEarlier).toBe(wt.earlier);
        }

        // Cold later
        const coldLater = zonedWallTimeToInstant(wt.date, wt.time, wt.zone, { disambiguation: 'later' });
        // Warm later
        const warmLater = zonedWallTimeToInstant(wt.date, wt.time, wt.zone, { disambiguation: 'later' });
        if (Number.isNaN(wt.later)) {
          expect(coldLater).toBeNaN();
          expect(warmLater).toBeNaN();
        } else {
          expect(coldLater).toBe(wt.later);
          expect(warmLater).toBe(wt.later);
        }
      }
    });
  });

  describe('cache isolation, safety and boundary behavior', () => {
    test('returned object copy does not poison cache when mutated', () => {
      const ms = 1700000000000;
      const tz = 'America/Los_Angeles';
      const first = partsAt(ms, tz);
      expect(first.year).toBe('2023');

      // Attempt to poison the cached entry
      first.year = '9999';
      first.month = '99';
      delete first.day;

      const second = partsAt(ms, tz);
      expect(second.year).toBe('2023');
      expect(second.month).toBe('11');
      expect(second.day).toBe('14');
    });

    test('same instant across different zones produces distinct cached results', () => {
      const ms = 1700000000000;
      const la = partsAt(ms, 'America/Los_Angeles');
      const london = partsAt(ms, 'Europe/London');
      const tokyo = partsAt(ms, 'Asia/Tokyo');
      const utc = partsAt(ms, 'Etc/UTC');

      expect(la.hour).not.toBe(london.hour);
      expect(london.hour).not.toBe(tokyo.hour);
      expect(la.year).toBe('2023');
      expect(tokyo.year).toBe('2023');
      expect(utc.hour).toBe(london.hour); // In Nov, London is GMT (+00:00)
    });

    test('Date object and numeric timestamp are completely equivalent', () => {
      const ms = 1720000000000;
      const tz = 'Europe/Paris';
      const fromNumber = partsAt(ms, tz);
      const fromDate = partsAt(new Date(ms), tz);
      expect(fromNumber).toEqual(fromDate);
    });

    test('NaN, out-of-range dates and malformed timestamps throw every time without error caching', () => {
      const tz = 'UTC';
      // NaN throws
      expect(() => partsAt(NaN, tz)).toThrow(RangeError);
      expect(() => partsAt(NaN, tz)).toThrow(RangeError);

      // Finite out of range throws
      expect(() => partsAt(1e16, tz)).toThrow(RangeError);
      expect(() => partsAt(1e16, tz)).toThrow(RangeError);

      // Non-date string throws
      expect(() => partsAt('invalid-date', tz)).toThrow(RangeError);
      expect(() => partsAt('invalid-date', tz)).toThrow(RangeError);
    });

    test('>32768 entries FIFO eviction removes first key correctly', () => {
      let isolatedTw;
      jest.isolateModules(() => {
        isolatedTw = require('../lib/trend-window');
      });
      const tz = 'Etc/UTC';
      const baseMs = 1600000000000;

      // Seed 32768 distinct hour entries: keys 0 to 32767
      for (let i = 0; i < 32768; i++) {
        isolatedTw.partsAt(baseMs + i * 3600000, tz);
      }

      // FormatToParts spy to measure underlying Intl calls
      const origFormatToParts = Intl.DateTimeFormat.prototype.formatToParts;
      let intlCalls = 0;
      jest.spyOn(Intl.DateTimeFormat.prototype, 'formatToParts').mockImplementation(function (...args) {
        intlCalls++;
        return origFormatToParts.apply(this, args);
      });

      try {
        // Querying key 0 and key 500 initially should be hits (0 Intl calls)
        isolatedTw.partsAt(baseMs, tz);
        isolatedTw.partsAt(baseMs + 500 * 3600000, tz);
        expect(intlCalls).toBe(0);

        // Now add entry 32768 (32769th entry total) -> evicts key 0 (FIFO)
        // Cache miss reads bucket start and end (2 formatToParts calls)
        isolatedTw.partsAt(baseMs + 32768 * 3600000, tz);
        expect(intlCalls).toBe(2);

        // Key 500 is still cached, so querying key 500 does not call formatToParts
        isolatedTw.partsAt(baseMs + 500 * 3600000, tz);
        expect(intlCalls).toBe(2);

        // Key 0 was evicted, so querying it now must call formatToParts (2 calls: start and end)
        isolatedTw.partsAt(baseMs, tz);
        expect(intlCalls).toBe(4);

        // Key 500 is still cached
        isolatedTw.partsAt(baseMs + 500 * 3600000, tz);
        expect(intlCalls).toBe(4);
      } finally {
        jest.restoreAllMocks();
      }
    });
  });

  describe('resolveInstallationTimezone and isValidIanaTimezone semantics', () => {
    test('honors process.env.TZ changes between calls in fallback branch', () => {
      delete process.env.TZ;
      expect(resolveInstallationTimezone(undefined)).toBe('Etc/UTC');

      process.env.TZ = 'Asia/Tokyo';
      expect(resolveInstallationTimezone(undefined)).toBe('Asia/Tokyo');
      expect(resolveInstallationTimezone(null)).toBe('Asia/Tokyo');
      expect(resolveInstallationTimezone('')).toBe('Asia/Tokyo');

      process.env.TZ = 'America/New_York';
      expect(resolveInstallationTimezone(undefined)).toBe('America/New_York');

      // 'undefined' string sentinel falls back to Etc/UTC
      process.env.TZ = 'undefined';
      expect(resolveInstallationTimezone(undefined)).toBe('Etc/UTC');
    });

    test('explicit zone parameter ignores process.env.TZ', () => {
      process.env.TZ = 'Asia/Tokyo';
      expect(resolveInstallationTimezone('Europe/Berlin')).toBe('Europe/Berlin');
      expect(resolveInstallationTimezone('  UTC  ')).toBe('UTC');
    });

    test('isValidIanaTimezone strictly rejects non-strings, whitespace and invalid names', () => {
      expect(isValidIanaTimezone(null)).toBe(false);
      expect(isValidIanaTimezone(undefined)).toBe(false);
      expect(isValidIanaTimezone(123)).toBe(false);
      expect(isValidIanaTimezone({})).toBe(false);
      expect(isValidIanaTimezone('')).toBe(false);
      expect(isValidIanaTimezone('   ')).toBe(false);
      expect(isValidIanaTimezone('Invalid/Nonexistent_Timezone')).toBe(false);
      expect(isValidIanaTimezone('Etc/UTC')).toBe(true);
      expect(isValidIanaTimezone('America/Los_Angeles')).toBe(true);
      expect(isValidIanaTimezone('  UTC  ')).toBe(true);
    });

    test('resolveInstallationTimezone throws INVALID_TIMEZONE on invalid candidates', () => {
      try {
        resolveInstallationTimezone('Invalid/Zone');
        throw new Error('should have thrown');
      } catch (e) {
        expect(e.code).toBe('INVALID_TIMEZONE');
        expect(e.message).toContain('Invalid IANA timezone');
      }

      process.env.TZ = 'Invalid/EnvZone';
      try {
        resolveInstallationTimezone();
        throw new Error('should have thrown');
      } catch (e) {
        expect(e.code).toBe('INVALID_TIMEZONE');
        expect(e.message).toContain('Invalid IANA timezone');
      }
    });
  });

  describe('CPU-independent formatToParts ratio and format getter avoidance across DST', () => {
    test('real formatToParts calls remain <= 2 * rows (576) and format getter reads === 0', () => {
      let isolatedTw;
      jest.isolateModules(() => {
        isolatedTw = require('../lib/trend-window');
      });

      const tz = 'America/Los_Angeles';
      const dates = ['2026-10-31', '2026-11-01', '2026-11-02'];

      const partsSpy = jest.spyOn(Intl.DateTimeFormat.prototype, 'formatToParts');
      const formatGetterSpy = jest.spyOn(Intl.DateTimeFormat.prototype, 'format', 'get');

      try {
        let rows = 0;
        for (const date of dates) {
          for (let h = 0; h < 24; h++) {
            for (const m of [0, 15, 30, 45]) {
              rows++;
              const timeStr = `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:00`;
              const instant = isolatedTw.zonedWallTimeToInstant(date, timeStr, tz);
              if (Number.isFinite(instant)) {
                isolatedTw.getUtcOffsetMinutes(instant, tz);
              }
            }
          }
        }

        expect(rows).toBe(288);
        expect(partsSpy.mock.calls.length).toBeLessThanOrEqual(rows * 2); // <= 576 (actual ~392-400 vs unpatched 2000)
        expect(formatGetterSpy.mock.calls.length).toBe(0); // 0 getter reads (vs unpatched 3888)
      } finally {
        partsSpy.mockRestore();
        formatGetterSpy.mockRestore();
      }
    });
  });
});
