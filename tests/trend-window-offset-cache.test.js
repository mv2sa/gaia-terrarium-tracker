'use strict';

const {
  partsAt,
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
  const date = milliseconds instanceof Date ? milliseconds : new Date(Number(milliseconds));
  return formatter.formatToParts(date).reduce((parts, part) => {
    if (part.type !== 'literal') parts[part.type] = part.value;
    return parts;
  }, {});
}

describe('trend-window-offset-cache', () => {
  const originalEnvTz = process.env.TZ;
  afterEach(() => {
    if (originalEnvTz === undefined) {
      delete process.env.TZ;
    } else {
      process.env.TZ = originalEnvTz;
    }
  });

  describe('deterministic replay across 43200 minutes proving bounded Intl calls and reuse', () => {
    test('43200 minutes (30 days) with 4 probes makes <5000 formatToParts calls, and pass 2 makes 0 calls', () => {
      let isolatedTw;
      jest.isolateModules(() => {
        isolatedTw = require('../lib/trend-window');
      });

      const tz = 'America/New_York';
      const startMs = Date.parse('2026-09-18T12:00:00.000Z');
      const totalMinutes = 43200; // 30 days * 24 hours * 60 minutes = 720 hours
      const probes = 4;

      const formatSpy = jest.spyOn(Intl.DateTimeFormat.prototype, 'formatToParts');
      let pass1Calls = 0;

      try {
        // Pass 1: simulate 4 probes reading each minute across 30 days
        for (let m = 0; m < totalMinutes; m++) {
          const minuteMs = startMs + m * 60000;
          for (let p = 0; p < probes; p++) {
            isolatedTw.partsAt(minuteMs, tz);
          }
        }
        pass1Calls = formatSpy.mock.calls.length;

        // 720 hours * 2 calls/hour = 1440 calls
        expect(pass1Calls).toBeLessThan(5000);
        expect(pass1Calls).toBeGreaterThan(1400);

        // Spot-check sample timestamps against uncached Intl reference
        const sampleMinutes = [0, 100, 1440, 10000, 20000, 43199];
        for (const sm of sampleMinutes) {
          const sampleMs = startMs + sm * 60000;
          expect(isolatedTw.partsAt(sampleMs, tz)).toEqual(uncachedPartsAt(sampleMs, tz));
        }

        // Pass 2: repeated replay over all 43200 minutes must make ZERO additional formatToParts calls
        formatSpy.mockClear();
        for (let m = 0; m < totalMinutes; m++) {
          const minuteMs = startMs + m * 60000;
          isolatedTw.partsAt(minuteMs, tz);
        }
        expect(formatSpy.mock.calls.length).toBe(0);
      } finally {
        formatSpy.mockRestore();
      }
    });
  });

  describe('transition fallback branch tests', () => {
    test('transitions within bucket fall back to raw formatter and return exact parts', () => {
      // America/Los_Angeles spring forward: 2026-03-08 02:00:00 PST -> 03:00:00 PDT (10:00:00 UTC)
      const laZone = 'America/Los_Angeles';
      const transitionHourMs = Date.parse('2026-03-08T10:00:00.000Z');

      // Verify minutes across the transition match uncached Intl exactly
      for (let min = 0; min < 60; min += 15) {
        const ms = transitionHourMs + min * 60000;
        expect(partsAt(ms, laZone)).toEqual(uncachedPartsAt(ms, laZone));
      }

      // Australia/Lord_Howe 30-minute transition: 2026-10-03 around 15:30 UTC
      const lhZone = 'Australia/Lord_Howe';
      const lhTransitionMs = Date.parse('2026-10-03T15:00:00.000Z');
      for (let min = 0; min < 60; min += 15) {
        const ms = lhTransitionMs + min * 60000;
        expect(partsAt(ms, lhZone)).toEqual(uncachedPartsAt(ms, lhZone));
      }
    });
  });

  describe('valid TimeClip boundaries, fractional inputs, and invalid input safety', () => {
    test('preserves numeric coercion for strings and empty values', () => {
      for (const value of ['123', '1700000000000', '', null, true]) {
        expect(partsAt(value, 'Etc/UTC')).toEqual(uncachedPartsAt(value, 'Etc/UTC'));
      }
    });

    test('exactparts equality at valid TimeClip boundaries 8.64e15 and -8.64e15', () => {
      const tz = 'Etc/UTC';

      // Exact ECMAScript TimeClip maximum +8.64e15 (year 275760-09-13)
      const maxTimeClip = 8640000000000000;
      const expectedMax = uncachedPartsAt(maxTimeClip, tz);
      expect(expectedMax.year).toBe('275760');
      expect(expectedMax.month).toBe('09');
      expect(expectedMax.day).toBe('13');
      expect(partsAt(maxTimeClip, tz)).toEqual(expectedMax);

      // Exact ECMAScript TimeClip minimum -8.64e15
      const minTimeClip = -8640000000000000;
      const expectedMin = uncachedPartsAt(minTimeClip, tz);
      expect(partsAt(minTimeClip, tz)).toEqual(expectedMin);
    });

    test('fractional Date TimeClip inputs 0.5 and -0.5 match baseline Intl', () => {
      const tz = 'Etc/UTC';
      expect(partsAt(0.5, tz)).toEqual(uncachedPartsAt(0.5, tz));
      expect(partsAt(-0.5, tz)).toEqual(uncachedPartsAt(-0.5, tz));
      expect(partsAt(0.5, 'America/New_York')).toEqual(uncachedPartsAt(0.5, 'America/New_York'));
    });

    test('exceeding TimeClip boundaries and non-finite timestamps throw RangeError identically', () => {
      const tz = 'America/New_York';
      expect(() => partsAt(8640000000000001, tz)).toThrow(RangeError);
      expect(() => partsAt(-8640000000000001, tz)).toThrow(RangeError);
      expect(() => partsAt(1e16, tz)).toThrow(RangeError);
      expect(() => partsAt(-1e16, tz)).toThrow(RangeError);
      expect(() => partsAt(NaN, tz)).toThrow(RangeError);
      expect(() => partsAt(Infinity, tz)).toThrow(RangeError);
      expect(() => partsAt(-Infinity, tz)).toThrow(RangeError);
      expect(() => partsAt('invalid-timestamp-string', tz)).toThrow(RangeError);
    });

    test('BCE, year 0, and years 0..99 fall back safely to raw formatter matching uncached Intl', () => {
      const tz = 'Etc/UTC';

      // Year -500 (BCE)
      const dBce = new Date(0);
      dBce.setUTCFullYear(-500, 5, 15);
      dBce.setUTCHours(10, 0, 0, 0);
      expect(partsAt(dBce, tz)).toEqual(uncachedPartsAt(dBce, tz));

      // Year 0
      const dZero = new Date(0);
      dZero.setUTCFullYear(0, 0, 1);
      dZero.setUTCHours(0, 0, 0, 0);
      expect(partsAt(dZero, tz)).toEqual(uncachedPartsAt(dZero, tz));

      // Year 50 (year 0..99)
      const d50 = new Date(0);
      d50.setUTCFullYear(50, 6, 20);
      d50.setUTCHours(14, 30, 0, 0);
      expect(partsAt(d50, tz)).toEqual(uncachedPartsAt(d50, tz));

      // Negative timestamp before 1970
      const ms = -100000000; // 1969
      expect(partsAt(ms, tz)).toEqual(uncachedPartsAt(ms, tz));

      // Year 12000 (> 9999)
      const d12k = new Date(0);
      d12k.setUTCFullYear(12000, 2, 10);
      d12k.setUTCHours(8, 15, 0, 0);
      expect(partsAt(d12k, tz)).toEqual(uncachedPartsAt(d12k, tz));
    });
  });

  describe('key insertion order and midnight 00/24 semantics', () => {
    test('field object key insertion order matches baseline month/day/year/hour/minute/second', () => {
      const raw = uncachedPartsAt(Date.parse('2026-06-15T12:00:00.000Z'), 'America/New_York');
      const fast = partsAt(Date.parse('2026-06-15T12:00:00.000Z'), 'America/New_York');

      expect(Object.keys(fast)).toEqual(['month', 'day', 'year', 'hour', 'minute', 'second']);
      expect(Object.keys(fast)).toEqual(Object.keys(raw));
    });

    test('midnight in whole-hour zone checks actual formatter metadata', () => {
      // Midnight in America/New_York (04:00:00 UTC)
      const midnightMs = Date.parse('2026-10-18T04:00:00.000Z');
      const expected = uncachedPartsAt(midnightMs, 'America/New_York');
      expect(expected.hour).toBe('00');
      expect(partsAt(midnightMs, 'America/New_York')).toEqual(expected);
    });

    test('midnight in non-integer zone (Kathmandu) safely exercises fallback and matches Intl', () => {
      // Midnight in Asia/Kathmandu (+05:45): 18:15:00 UTC is 00:00:00 local time
      const kathmanduMidnightMs = Date.parse('2026-06-15T18:15:00.000Z');
      const expected = uncachedPartsAt(kathmanduMidnightMs, 'Asia/Kathmandu');
      expect(expected.hour).toBe('00');
      expect(partsAt(kathmanduMidnightMs, 'Asia/Kathmandu')).toEqual(expected);
    });

    test('late hour and extreme timezones match Intl exactly', () => {
      // Pacific/Kiritimati (UTC+14)
      const kiritimatiLate = Date.parse('2026-12-31T23:45:00.000Z');
      expect(partsAt(kiritimatiLate, 'Pacific/Kiritimati')).toEqual(uncachedPartsAt(kiritimatiLate, 'Pacific/Kiritimati'));

      // Pacific/Niue (UTC-11)
      const niueLate = Date.parse('2026-01-01T01:15:00.000Z');
      expect(partsAt(niueLate, 'Pacific/Niue')).toEqual(uncachedPartsAt(niueLate, 'Pacific/Niue'));
    });
  });

  describe('compare exact parts to Intl across relevant transitions and edge inputs', () => {
    test('Pacific/Apia dateline jump skipping 2011-12-30 matches Intl across transition hours', () => {
      const tz = 'Pacific/Apia';
      const start = Date.parse('2011-12-29T20:00:00.000Z');
      const end = Date.parse('2011-12-31T05:00:00.000Z');
      for (let ms = start; ms <= end; ms += 3600000) {
        expect(partsAt(ms, tz)).toEqual(uncachedPartsAt(ms, tz));
      }
    });

    test('Asia/Kathmandu non-hour offset +05:45 matches Intl exactly', () => {
      const tz = 'Asia/Kathmandu';
      const instants = [
        Date.UTC(2026, 0, 1, 0, 0, 0),
        Date.UTC(2026, 5, 15, 12, 34, 56),
        Date.UTC(2026, 11, 31, 23, 59, 59)
      ];
      for (const ms of instants) {
        expect(partsAt(ms, tz)).toEqual(uncachedPartsAt(ms, tz));
      }
    });

    test('fresh return object cannot poison cached state upon mutation', () => {
      const ms = Date.parse('2026-06-15T12:00:00.000Z');
      const tz = 'America/New_York';
      const first = partsAt(ms, tz);
      expect(first.year).toBe('2026');

      first.year = '9999';
      first.month = '99';
      delete first.day;

      const second = partsAt(ms, tz);
      expect(second.year).toBe('2026');
      expect(second.month).toBe('06');
      expect(second.day).toBe('15');
      expect(first).not.toBe(second);
    });
  });

  describe('bounded cache FIFO eviction branch test', () => {
    test('evicts oldest hour bucket when size exceeds 32768', () => {
      let isolatedTw;
      jest.isolateModules(() => {
        isolatedTw = require('../lib/trend-window');
      });

      const tz = 'Etc/UTC';
      const baseMs = 1700000000000;

      // Seed 32768 distinct hour buckets
      for (let i = 0; i < 32768; i++) {
        isolatedTw.partsAt(baseMs + i * 3600000, tz);
      }

      const origFormatToParts = Intl.DateTimeFormat.prototype.formatToParts;
      let intlCalls = 0;
      jest.spyOn(Intl.DateTimeFormat.prototype, 'formatToParts').mockImplementation(function (...args) {
        intlCalls++;
        return origFormatToParts.apply(this, args);
      });

      try {
        // Querying bucket 0 and bucket 100 are cache hits
        isolatedTw.partsAt(baseMs, tz);
        isolatedTw.partsAt(baseMs + 100 * 3600000, tz);
        expect(intlCalls).toBe(0);

        // Adding 32769th entry evicts bucket 0 (FIFO)
        isolatedTw.partsAt(baseMs + 32768 * 3600000, tz);
        expect(intlCalls).toBe(2);

        // Bucket 100 is still cached (0 calls)
        isolatedTw.partsAt(baseMs + 100 * 3600000, tz);
        expect(intlCalls).toBe(2);

        // Bucket 0 was evicted, so querying it recomputes (2 calls)
        isolatedTw.partsAt(baseMs, tz);
        expect(intlCalls).toBe(4);
      } finally {
        jest.restoreAllMocks();
      }
    });
  });
});
