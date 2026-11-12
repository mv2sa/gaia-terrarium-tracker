'use strict';

const {
  TREND_RANGE_DAYS,
  TREND_COMPARISON_OPTIONS,
  isValidIanaTimezone,
  resolveInstallationTimezone,
  createTrendWindowResolver,
  normalizeRange,
  rangeDays,
  parseDate,
  partsAt,
  civilDate,
  getUtcOffsetMinutes,
  formatUtcOffset,
  zonedWallTimeToInstant,
  civilDateToMs,
  civilDateStartInstant,
  civilDateEndInstant,
  localDateBoundary,
  civilDateAdd,
  civilMonthAdd,
  civilYearAdd,
  listIntersectingCivilDates,
  resolveTrendWindow,
  resolveComparisonTrendWindow,
  generateHourlyBucketSlots
} = require('../lib/trend-window');

describe('lib/trend-window', () => {
  describe('timezone validation and resolution', () => {
    test('validates standard IANA timezones and rejects invalid names', () => {
      expect(isValidIanaTimezone('America/New_York')).toBe(true);
      expect(isValidIanaTimezone('Europe/London')).toBe(true);
      expect(isValidIanaTimezone('Etc/UTC')).toBe(true);
      expect(isValidIanaTimezone('UTC')).toBe(true);
      expect(isValidIanaTimezone('Asia/Tokyo')).toBe(true);
      expect(isValidIanaTimezone('Australia/Lord_Howe')).toBe(true);

      expect(isValidIanaTimezone('')).toBe(false);
      expect(isValidIanaTimezone('   ')).toBe(false);
      expect(isValidIanaTimezone('Mars/Olympus')).toBe(false);
      expect(isValidIanaTimezone(null)).toBe(false);
      expect(isValidIanaTimezone(123)).toBe(false);
      expect(isValidIanaTimezone({})).toBe(false);
    });

    test('resolveInstallationTimezone falls back to process.env.TZ or Etc/UTC and throws on invalid timezone', () => {
      expect(resolveInstallationTimezone('America/Los_Angeles')).toBe('America/Los_Angeles');
      expect(resolveInstallationTimezone('Etc/UTC')).toBe('Etc/UTC');

      // Evict cache entries by exceeding FORMATTER_CACHE_MAX (64)
      const tzList = [
        'Africa/Abidjan', 'Africa/Accra', 'Africa/Addis_Ababa', 'Africa/Algiers', 'Africa/Asmara',
        'Africa/Bamako', 'Africa/Bangui', 'Africa/Banjul', 'Africa/Bissau', 'Africa/Blantyre',
        'Africa/Brazzaville', 'Africa/Bujumbura', 'Africa/Cairo', 'Africa/Casablanca', 'Africa/Ceuta',
        'Africa/Conakry', 'Africa/Dakar', 'Africa/Dar_es_Salaam', 'Africa/Djibouti', 'Africa/Douala',
        'Africa/El_Aaiun', 'Africa/Freetown', 'Africa/Gaborone', 'Africa/Harare', 'Africa/Johannesburg',
        'Africa/Juba', 'Africa/Kampala', 'Africa/Khartoum', 'Africa/Kigali', 'Africa/Kinshasa',
        'Africa/Lagos', 'Africa/Libreville', 'Africa/Lome', 'Africa/Luanda', 'Africa/Lubumbashi',
        'Africa/Lusaka', 'Africa/Malabo', 'Africa/Maputo', 'Africa/Maseru', 'Africa/Mbabane',
        'Africa/Mogadishu', 'Africa/Monrovia', 'Africa/Nairobi', 'Africa/Ndjamena', 'Africa/Niamey',
        'Africa/Nouakchott', 'Africa/Ouagadougou', 'Africa/Porto-Novo', 'Africa/Sao_Tome', 'Africa/Tripoli',
        'Africa/Tunis', 'Africa/Windhoek', 'America/Anchorage', 'America/Argentina/Buenos_Aires',
        'America/Bogota', 'America/Chicago', 'America/Denver', 'America/Halifax', 'America/Lima',
        'America/Manaus', 'America/Mexico_City', 'America/Phoenix', 'America/Santiago', 'America/Sao_Paulo',
        'America/Toronto', 'America/Vancouver', 'Asia/Bangkok', 'Asia/Dubai', 'Asia/Hong_Kong',
        'Asia/Jerusalem', 'Asia/Kolkata', 'Asia/Seoul', 'Asia/Singapore', 'Asia/Tokyo'
      ];
      for (const tz of tzList) {
        expect(resolveInstallationTimezone(tz)).toBe(tz);
      }

      const originalTz = process.env.TZ;
      try {
        process.env.TZ = 'Europe/Paris';
        expect(resolveInstallationTimezone()).toBe('Europe/Paris');
        expect(resolveInstallationTimezone('')).toBe('Europe/Paris');
      } finally {
        if (originalTz === undefined) {
          delete process.env.TZ;
        } else {
          process.env.TZ = originalTz;
        }
      }

      expect(() => resolveInstallationTimezone('Invalid/Zone')).toThrow('Invalid IANA timezone');
      try {
        resolveInstallationTimezone('Invalid/Zone');
      } catch (err) {
        expect(err.code).toBe('INVALID_TIMEZONE');
      }
    });
  });

  describe('zoned wall-time and boundary primitives', () => {
    test('civilDateStartInstant resolves earliest instant across skipped-midnight DST boundaries', () => {
      // America/Santiago 2018-08-12: clocks jumped from 23:59:59 to 01:00:00 (midnight skipped)
      const santiagoStart = civilDateStartInstant('2018-08-12', 'America/Santiago');
      expect(civilDate(santiagoStart, 'America/Santiago')).toBe('2018-08-12');
      expect(civilDate(santiagoStart - 1, 'America/Santiago')).toBe('2018-08-11');
      expect(santiagoStart).toBe(Date.parse('2018-08-12T04:00:00.000Z')); // 01:00 CLT = 04:00 UTC

      // America/Havana 2000-04-02: midnight skipped
      const havanaStart = civilDateStartInstant('2000-04-02', 'America/Havana');
      expect(civilDate(havanaStart, 'America/Havana')).toBe('2000-04-02');
      expect(civilDate(havanaStart - 1, 'America/Havana')).toBe('2000-04-01');
      expect(havanaStart).toBe(Date.parse('2000-04-02T05:00:00.000Z'));

      // America/Sao_Paulo 2018-11-04: midnight skipped (clocks jumped from 23:59:59 to 01:00:00 BRST UTC-2)
      const saoPauloStart = civilDateStartInstant('2018-11-04', 'America/Sao_Paulo');
      expect(civilDate(saoPauloStart, 'America/Sao_Paulo')).toBe('2018-11-04');
      expect(civilDate(saoPauloStart - 1, 'America/Sao_Paulo')).toBe('2018-11-03');
      expect(saoPauloStart).toBe(Date.parse('2018-11-04T03:00:00.000Z'));

      // Asia/Amman 2021-03-26: clocks jumped from 23:59:59 (March 25) to 01:00:00 (March 26)
      const ammanStart = civilDateStartInstant('2021-03-26', 'Asia/Amman');
      expect(civilDate(ammanStart, 'Asia/Amman')).toBe('2021-03-26');
      expect(civilDate(ammanStart - 1, 'Asia/Amman')).toBe('2021-03-25');
      expect(ammanStart).toBe(Date.parse('2021-03-25T22:00:00.000Z'));
    });

    test('zonedWallTimeToInstant resolves unique, ambiguous, and nonexistent wall-clock times', () => {
      // Unique time
      const noonNy = zonedWallTimeToInstant('2026-06-19', '12:00', 'America/New_York');
      expect(noonNy).toBe(Date.parse('2026-06-19T16:00:00.000Z'));

      // Nonexistent time during spring forward (02:30 skipped on 2026-03-08 in NY)
      const gapNy = zonedWallTimeToInstant('2026-03-08', '02:30', 'America/New_York');
      expect(gapNy).toBeNaN();

      // Ambiguous time during fall back (01:30 repeated on 2026-11-01 in NY)
      const earlierFallBack = zonedWallTimeToInstant('2026-11-01', '01:30', 'America/New_York', { disambiguation: 'earlier' });
      const laterFallBack = zonedWallTimeToInstant('2026-11-01', '01:30', 'America/New_York', { disambiguation: 'later' });
      expect(earlierFallBack).toBe(Date.parse('2026-11-01T05:30:00.000Z')); // EDT UTC-4
      expect(laterFallBack).toBe(Date.parse('2026-11-01T06:30:00.000Z')); // EST UTC-5
      expect(earlierFallBack).not.toBe(laterFallBack);

      // Antarctica/Troll 2026-10-25 01:30 (2h transition between UTC+2 and UTC+0)
      const trollEarlier = zonedWallTimeToInstant('2026-10-25', '01:30', 'Antarctica/Troll', { disambiguation: 'earlier' });
      const trollLater = zonedWallTimeToInstant('2026-10-25', '01:30', 'Antarctica/Troll', { disambiguation: 'later' });
      expect(trollEarlier).toBe(Date.parse('2026-10-24T23:30:00.000Z'));
      expect(trollLater).toBe(Date.parse('2026-10-25T01:30:00.000Z'));

      // Australia/Lord_Howe 30-min DST shifts
      const lordHoweFallBack = zonedWallTimeToInstant('2026-04-05', '01:45', 'Australia/Lord_Howe', { disambiguation: 'earlier' });
      expect(Number.isFinite(lordHoweFallBack)).toBe(true);

      // Out of range wall-clock components
      expect(zonedWallTimeToInstant('2026-06-19', '25:00:00', 'Etc/UTC')).toBeNaN();
      expect(zonedWallTimeToInstant('2026-06-19', '12:60:00', 'Etc/UTC')).toBeNaN();
      expect(zonedWallTimeToInstant('2026-06-19', '12:00:60', 'Etc/UTC')).toBeNaN();
      expect(zonedWallTimeToInstant('2026-06-19', '-1:00:00', 'Etc/UTC')).toBeNaN();
      expect(zonedWallTimeToInstant('2026-06-19', '12:-1:00', 'Etc/UTC')).toBeNaN();
      expect(zonedWallTimeToInstant('2026-06-19', '12:00:-1', 'Etc/UTC')).toBeNaN();

      // Nonexistent time on skipped midnight
      expect(zonedWallTimeToInstant('2018-08-12', '00:30', 'America/Santiago')).toBeNaN();
      expect(zonedWallTimeToInstant('2026-06-19', 'bad-time', 'Etc/UTC')).toBeNaN();
      expect(zonedWallTimeToInstant('bad-date', '12:00', 'Etc/UTC')).toBeNaN();

      // civilDateStartInstant invalid date
      expect(civilDateStartInstant('invalid-date', 'Etc/UTC')).toBeNaN();
      expect(civilDateEndInstant('2026-06-19')).toBe(Date.parse('2026-06-20T00:00:00.000Z'));
      expect(civilDateEndInstant(null)).toBeNaN();
      expect(civilDateEndInstant('invalid-date')).toBeNaN();

      // civilDateToMs helper
      expect(civilDateToMs('2026-06-19', 'America/New_York', 12, 0, 0)).toBe(Date.parse('2026-06-19T16:00:00.000Z'));
      expect(civilDateToMs('2026-06-19', 'Etc/UTC')).toBe(Date.parse('2026-06-19T00:00:00.000Z'));
    });
  });

  describe('civil date and offset helpers', () => {
    test('normalizeRange and rangeDays handle 24h and default 30d', () => {
      expect(normalizeRange('24h')).toBe('1d');
      expect(normalizeRange('1d')).toBe('1d');
      expect(normalizeRange('7d')).toBe('7d');
      expect(normalizeRange('30d')).toBe('30d');
      expect(normalizeRange('unknown')).toBe('30d');
      expect(rangeDays('7d')).toBe(7);
      expect(rangeDays('24h')).toBe(1);
      expect(rangeDays('2y')).toBe(730);
    });

    test('parseDate validates YYYY-MM-DD strings strictly', () => {
      expect(parseDate('2026-06-19')).toBe('2026-06-19');
      expect(parseDate('2026-02-29')).toBeUndefined();
      expect(parseDate('2024-02-29')).toBe('2024-02-29');
      expect(parseDate('bad-date')).toBeUndefined();
      expect(parseDate(null)).toBeNull();
      expect(parseDate(undefined)).toBeUndefined();
    });

    test('civilDate formats UTC timestamps into local civil dates and handles invalid inputs', () => {
      const instant = Date.parse('2026-06-19T01:00:00Z');
      expect(civilDate(instant, 'America/New_York')).toBe('2026-06-18');
      expect(civilDate(instant, 'Etc/UTC')).toBe('2026-06-19');
      expect(civilDate(new Date(instant), 'America/New_York')).toBe('2026-06-18');
      expect(civilDate('2026-06-19', 'Etc/UTC')).toBe('2026-06-19');
      expect(civilDate('2026-06-19T01:00:00Z', 'America/New_York')).toBe('2026-06-18');
      expect(civilDate('not-a-date', 'Etc/UTC')).toBeUndefined();
      expect(civilDate(new Date(NaN), 'Etc/UTC')).toBeUndefined();
      expect(civilDate({}, 'Etc/UTC')).toBeUndefined();
      expect(civilDate(false, 'Etc/UTC')).toBeUndefined();
      expect(localDateBoundary('2026-06-19', 'Etc/UTC')).toBe(Date.parse('2026-06-19T00:00:00.000Z'));
    });

    test('partsAt returns accurate wall-clock fields', () => {
      const instant = Date.parse('2026-06-19T14:30:15Z');
      const parts = partsAt(instant, 'America/New_York');
      expect(parts.year).toBe('2026');
      expect(parts.month).toBe('06');
      expect(parts.day).toBe('19');
      expect(parts.hour).toBe('10');
      expect(parts.minute).toBe('30');
      expect(parts.second).toBe('15');
    });

    test('getUtcOffsetMinutes and formatUtcOffset produce standard offset strings', () => {
      const summerNy = Date.parse('2026-06-19T12:00:00Z');
      const winterNy = Date.parse('2026-01-15T12:00:00Z');
      expect(getUtcOffsetMinutes(summerNy, 'America/New_York')).toBe(-240);
      expect(getUtcOffsetMinutes(new Date(summerNy), 'America/New_York')).toBe(-240);
      expect(formatUtcOffset(-240)).toBe('-04:00');
      expect(getUtcOffsetMinutes(winterNy, 'America/New_York')).toBe(-300);
      expect(formatUtcOffset(-300)).toBe('-05:00');
      expect(formatUtcOffset(120)).toBe('+02:00');
      expect(formatUtcOffset(0)).toBe('+00:00');
    });

    test('civilDate math: civilDateAdd, civilMonthAdd, civilYearAdd', () => {
      expect(civilDateAdd('2026-06-19', 1)).toBe('2026-06-20');
      expect(civilDateAdd('2026-06-19', -10)).toBe('2026-06-09');
      expect(civilDateAdd('2026-02-28', 1)).toBe('2026-03-01');

      expect(civilMonthAdd('2026-05-31', 1)).toBe('2026-06-30');
      expect(civilMonthAdd('2026-03-31', -1)).toBe('2026-02-28');
      expect(civilMonthAdd('2024-03-31', -1)).toBe('2024-02-29');

      expect(civilYearAdd('2026-06-19', 1)).toBe('2027-06-19');
      expect(civilYearAdd('2024-02-29', 1)).toBe('2025-02-28');
    });

    test('listIntersectingCivilDates returns all intersecting local dates and handles edge bounds', () => {
      const startMs = Date.parse('2026-06-18T15:30:00.000Z');
      const endMs = Date.parse('2026-06-19T15:30:00.000Z');
      expect(listIntersectingCivilDates(startMs, endMs, 'Etc/UTC')).toEqual(['2026-06-18', '2026-06-19']);

      const singleDayStart = Date.parse('2026-06-19T00:00:00.000Z');
      const singleDayEnd = Date.parse('2026-06-20T00:00:00.000Z');
      expect(listIntersectingCivilDates(singleDayStart, singleDayEnd, 'Etc/UTC')).toEqual(['2026-06-19']);

      // Skips nonexistent civil date (2011-12-30) across Samoa date line jump
      expect(listIntersectingCivilDates(Date.parse('2011-12-29T10:00:00Z'), Date.parse('2011-12-31T10:00:00Z'), 'Pacific/Apia'))
        .toEqual(['2011-12-29', '2011-12-31']);

      expect(listIntersectingCivilDates(endMs, startMs, 'Etc/UTC')).toEqual([]);
      expect(listIntersectingCivilDates(NaN, endMs, 'Etc/UTC')).toEqual([]);
      expect(listIntersectingCivilDates(startMs, NaN, 'Etc/UTC')).toEqual([]);
      expect(listIntersectingCivilDates(100, 100, 'Etc/UTC')).toEqual([]);
    });
  });

  describe('resolveTrendWindow', () => {
    const NOW_ISO = '2026-06-19T15:30:00.000Z';

    test('omitted date or today selected in installation timezone resolves to rolling_24h', () => {
      const currentOmitted = resolveTrendWindow({
        range: '1d',
        asOf: NOW_ISO,
        timezone: 'Etc/UTC'
      });

      expect(currentOmitted.mode).toBe('rolling_24h');
      expect(currentOmitted.is_rolling).toBe(true);
      expect(currentOmitted.range).toBe('1d');
      expect(currentOmitted.start_at).toBe('2026-06-18T15:30:00.000Z');
      expect(currentOmitted.end_at).toBe(NOW_ISO);
      expect(currentOmitted.duration_ms).toBe(86400000);
      expect(currentOmitted.anchor_at).toBe(NOW_ISO);
      expect(currentOmitted.selected_date).toBe('2026-06-19');
      expect(currentOmitted.intersecting_dates).toEqual(['2026-06-18', '2026-06-19']);

      const currentExplicitDate = resolveTrendWindow({
        range: '24h',
        date: '2026-06-19',
        asOf: NOW_ISO,
        timezone: 'Etc/UTC'
      });
      expect(currentExplicitDate.mode).toBe('rolling_24h');
      expect(currentExplicitDate.is_rolling).toBe(true);
      expect(currentExplicitDate.selected_date).toBe('2026-06-19');
      expect(currentExplicitDate.start_at).toBe('2026-06-18T15:30:00.000Z');
      expect(currentExplicitDate.end_at).toBe(NOW_ISO);
    });

    test('historical selected date resolves to calendar_day from local midnight to next midnight', () => {
      const historical = resolveTrendWindow({
        range: '1d',
        date: '2026-06-10',
        asOf: NOW_ISO,
        timezone: 'America/New_York'
      });

      expect(historical.mode).toBe('calendar_day');
      expect(historical.is_rolling).toBe(false);
      expect(historical.selected_date).toBe('2026-06-10');
      expect(historical.start_at).toBe('2026-06-10T04:00:00.000Z');
      expect(historical.end_at).toBe('2026-06-11T04:00:00.000Z');
      expect(historical.duration_ms).toBe(86400000);
      expect(historical.intersecting_dates).toEqual(['2026-06-10']);
    });

    test('DST spring-forward day produces 23h duration in calendar_day mode', () => {
      const springForward = resolveTrendWindow({
        range: '1d',
        date: '2026-03-08',
        asOf: NOW_ISO,
        timezone: 'America/New_York'
      });

      expect(springForward.mode).toBe('calendar_day');
      expect(springForward.start_at).toBe('2026-03-08T05:00:00.000Z');
      expect(springForward.end_at).toBe('2026-03-09T04:00:00.000Z');
      expect(springForward.duration_ms).toBe(23 * 3600000);
    });

    test('DST fall-back day produces 25h duration in calendar_day mode', () => {
      const fallBack = resolveTrendWindow({
        range: '1d',
        date: '2026-11-01',
        asOf: NOW_ISO,
        timezone: 'America/New_York'
      });

      expect(fallBack.mode).toBe('calendar_day');
      expect(fallBack.start_at).toBe('2026-11-01T04:00:00.000Z');
      expect(fallBack.end_at).toBe('2026-11-02T05:00:00.000Z');
      expect(fallBack.duration_ms).toBe(25 * 3600000);
    });

    test('Australia/Lord_Howe produces 24.5h and 23.5h calendar days', () => {
      const lordHoweFallBack = resolveTrendWindow({
        range: '1d',
        date: '2026-04-05',
        asOf: '2026-06-19T12:00:00Z',
        timezone: 'Australia/Lord_Howe'
      });
      expect(lordHoweFallBack.duration_ms).toBe(24.5 * 3600000);

      const lordHoweSpringForward = resolveTrendWindow({
        range: '1d',
        date: '2026-10-04',
        asOf: '2026-11-01T12:00:00Z',
        timezone: 'Australia/Lord_Howe'
      });
      expect(lordHoweSpringForward.duration_ms).toBe(23.5 * 3600000);
    });

    test('nonexistent civil date in Pacific/Apia (2011-12-30) fails closed with TREND_WINDOW_RANGE_INVALID and produces no malformed windows', () => {
      // 1d calendar day on skipped date
      expect(() => resolveTrendWindow({
        range: '1d',
        date: '2011-12-30',
        timezone: 'Pacific/Apia',
        asOf: '2012-01-15T12:00:00Z'
      })).toThrow('Trend date range is invalid.');

      try {
        resolveTrendWindow({
          range: '1d',
          date: '2011-12-30',
          timezone: 'Pacific/Apia',
          asOf: '2012-01-15T12:00:00Z'
        });
      } catch (err) {
        expect(err.code).toBe('TREND_WINDOW_RANGE_INVALID');
      }

      // Multi-day calendar range ending on skipped date
      expect(() => resolveTrendWindow({
        range: '7d',
        date: '2011-12-30',
        timezone: 'Pacific/Apia',
        asOf: '2012-01-15T12:00:00Z'
      })).toThrow('Trend date range is invalid.');

      // Multi-day explicit range starting on skipped date
      expect(() => resolveTrendWindow({
        range: '7d',
        start: '2011-12-30',
        end: '2012-01-05',
        timezone: 'Pacific/Apia',
        asOf: '2012-01-15T12:00:00Z'
      })).toThrow('Trend date range is invalid.');

      // Valid day immediately before skipped date (2011-12-29) ends at 2011-12-31 00:00 without zero duration
      const dec29 = resolveTrendWindow({
        range: '1d',
        date: '2011-12-29',
        timezone: 'Pacific/Apia',
        asOf: '2012-01-15T12:00:00Z'
      });
      expect(dec29.start_at).toBe('2011-12-29T10:00:00.000Z');
      expect(dec29.end_at).toBe('2011-12-30T10:00:00.000Z');
      expect(dec29.duration_ms).toBe(86400000);
      expect(dec29.intersecting_dates).toEqual(['2011-12-29']);
      expect(dec29.civil_start_date).toBe('2011-12-29');
      expect(dec29.civil_end_date).toBe('2011-12-29');

      // Valid day immediately after skipped date (2011-12-31)
      const dec31 = resolveTrendWindow({
        range: '1d',
        date: '2011-12-31',
        timezone: 'Pacific/Apia',
        asOf: '2012-01-15T12:00:00Z'
      });
      expect(dec31.start_at).toBe('2011-12-30T10:00:00.000Z');
      expect(dec31.end_at).toBe('2011-12-31T10:00:00.000Z');
      expect(dec31.duration_ms).toBe(86400000);
      expect(dec31.intersecting_dates).toEqual(['2011-12-31']);

      // Comparison landing on skipped civil date returns null
      expect(resolveComparisonTrendWindow(dec31, 'previous_day', 'Pacific/Apia')).toBeNull();

      // Invalid date string in 1d calendar day mode
      expect(() => resolveTrendWindow({
        range: '1d',
        date: 'not-a-date',
        timezone: 'Etc/UTC',
        asOf: '2026-06-19T12:00:00Z'
      })).toThrow('Trend date range is invalid.');
    });

    test('multi-day ranges (7d, 30d, 90d, 1y, 2y) resolve calendar_range mode', () => {
      const sevenDay = resolveTrendWindow({
        range: '7d',
        date: '2026-06-19',
        asOf: NOW_ISO,
        timezone: 'Etc/UTC'
      });

      expect(sevenDay.mode).toBe('calendar_range');
      expect(sevenDay.range).toBe('7d');
      expect(sevenDay.range_days).toBe(7);
      expect(sevenDay.start_at).toBe('2026-06-13T00:00:00.000Z');
      expect(sevenDay.end_at).toBe('2026-06-20T00:00:00.000Z');
      expect(sevenDay.intersecting_dates).toHaveLength(7);
    });

    test('throws on invalid anchor timestamp or invalid/out-of-bounds date range', () => {
      expect(() => resolveTrendWindow({ asOf: 'not-a-timestamp' })).toThrow('Invalid anchor timestamp');
      expect(() => resolveTrendWindow({ as_of: 'not-a-timestamp' })).toThrow('Invalid anchor timestamp');
      expect(() => resolveTrendWindow({ now: 'not-a-timestamp' })).toThrow('Invalid anchor timestamp');
      expect(() => resolveTrendWindow({ range: '7d', start: '2026-06-25', end: '2026-06-20', timezone: 'Etc/UTC' })).toThrow('Trend date range is invalid.');
      expect(() => resolveTrendWindow({ range: '7d', start: '2026-06-01', end: '2026-06-20', timezone: 'Etc/UTC' })).toThrow('Trend date range exceeds the 7d limit.');

      // Supports numeric anchor timestamps and default anchor
      expect(resolveTrendWindow({ as_of: 1771340400000 }).anchor_at).toBe(new Date(1771340400000).toISOString());
      expect(resolveTrendWindow({ now: 1771340400000 }).anchor_at).toBe(new Date(1771340400000).toISOString());
      expect(resolveTrendWindow({ asOf: 1771340400000 }).anchor_at).toBe(new Date(1771340400000).toISOString());
      expect(resolveTrendWindow({}).range).toBe('30d');
      expect(resolveTrendWindow().range).toBe('30d');
    });
  });

  describe('comparison resolution and calendar-span preservation', () => {
    const NOW_ISO = '2026-06-19T15:30:00.000Z';

    test('rolling_24h compatibility comparisons align by elapsed shifts', () => {
      const primary = {
        mode: 'rolling_24h', is_rolling: true, range: '1d', range_days: 1,
        start_ms: Date.parse('2026-06-18T15:30:00.000Z'), end_ms: Date.parse(NOW_ISO),
        duration_ms: 86400000, timezone: 'Etc/UTC'
      };

      const previousDay = resolveComparisonTrendWindow(primary, 'previous_day', 'Etc/UTC');
      expect(previousDay.key).toBe('previous_day');
      expect(previousDay.offset).toBe('-1d');
      expect(previousDay.start_at).toBe('2026-06-17T15:30:00.000Z');
      expect(previousDay.end_at).toBe('2026-06-18T15:30:00.000Z');
      expect(previousDay.duration_ms).toBe(86400000);

      const compWeek = resolveComparisonTrendWindow(primary, 'previous_week', 'Etc/UTC');
      expect(compWeek.start_at).toBe('2026-06-11T15:30:00.000Z');
      expect(compWeek.end_at).toBe('2026-06-12T15:30:00.000Z');

      const compObj = resolveComparisonTrendWindow(primary, { key: 'previous_day' });
      expect(compObj.start_at).toBe('2026-06-17T15:30:00.000Z');

      const compMonth = resolveComparisonTrendWindow(primary, 'previous_month', 'Etc/UTC');
      expect(compMonth.start_at).toBe('2026-05-18T15:30:00.000Z');
      expect(compMonth.end_at).toBe('2026-05-19T15:30:00.000Z');

      const compYear = resolveComparisonTrendWindow(primary, 'previous_year', 'Etc/UTC');
      expect(compYear.start_at).toBe('2025-06-18T15:30:00.000Z');
      expect(compYear.end_at).toBe('2025-06-19T15:30:00.000Z');
    });

    test('calendar_day comparisons shift by complete civil days, months, and years', () => {
      const historical = resolveTrendWindow({
        range: '1d',
        date: '2026-06-10',
        asOf: NOW_ISO,
        timezone: 'Etc/UTC',
        comparison: 'previous_day'
      });

      expect(historical.comparison).toBeDefined();
      expect(historical.comparison.start_at).toBe('2026-06-09T00:00:00.000Z');
      expect(historical.comparison.end_at).toBe('2026-06-10T00:00:00.000Z');
      expect(historical.comparison.selected_date).toBe('2026-06-09');

      const monthComp = resolveComparisonTrendWindow(historical, 'previous_month', 'Etc/UTC');
      expect(monthComp.selected_date).toBe('2026-05-10');

      const yearComp = resolveComparisonTrendWindow(historical, 'previous_year', 'Etc/UTC');
      expect(yearComp.selected_date).toBe('2025-06-10');
    });

    test('multi-day comparisons (30d, 90d, 1y, 2y) preserve primary calendar-span length across month-ends and leap years', () => {
      const sevenDay = resolveTrendWindow({
        range: '7d',
        date: '2026-06-19',
        asOf: NOW_ISO,
        timezone: 'Etc/UTC',
        comparison: 'previous_week'
      });
      expect(sevenDay.comparison).toBeDefined();
      expect(sevenDay.comparison.intersecting_dates).toHaveLength(7);

      const thirtyDay = resolveTrendWindow({
        range: '30d',
        date: '2026-03-31',
        asOf: '2026-04-01T12:00:00Z',
        timezone: 'Etc/UTC',
        comparison: 'previous_month'
      });

      expect(thirtyDay.comparison).toBeDefined();
      expect(thirtyDay.comparison.intersecting_dates).toHaveLength(thirtyDay.intersecting_dates.length);

      const leapRange = resolveTrendWindow({
        range: '30d',
        date: '2024-03-15',
        asOf: '2024-03-16T12:00:00Z',
        timezone: 'Etc/UTC',
        comparison: 'previous_year'
      });
      expect(leapRange.comparison.intersecting_dates).toHaveLength(leapRange.intersecting_dates.length);

      const ninetyDay = resolveTrendWindow({
        range: '90d',
        date: '2026-06-19',
        asOf: NOW_ISO,
        timezone: 'Etc/UTC',
        comparison: 'previous_3_months'
      });
      expect(ninetyDay.comparison.intersecting_dates).toHaveLength(ninetyDay.intersecting_dates.length);

      const twoYear = resolveTrendWindow({
        range: '2y',
        date: '2026-06-19',
        asOf: NOW_ISO,
        timezone: 'Etc/UTC',
        comparison: 'previous_2_years'
      });
      expect(twoYear.comparison.intersecting_dates).toHaveLength(twoYear.intersecting_dates.length);
    });

    test('comparison returns null on none or unknown option', () => {
      expect(resolveComparisonTrendWindow({ id: 'x' }, 'none')).toBeNull();
      expect(resolveComparisonTrendWindow({ id: 'x' }, 'invalid_option')).toBeNull();
      expect(resolveComparisonTrendWindow({ id: 'x' }, null)).toBeNull();
      expect(resolveComparisonTrendWindow({ id: 'x' }, undefined)).toBeNull();
      expect(resolveComparisonTrendWindow({ id: 'x' }, { key: null })).toBeNull();
      expect(resolveComparisonTrendWindow({ id: 'x' }, { key: '' })).toBeNull();
    });
  });

  describe('generateHourlyBucketSlots', () => {
    test('generates 24 sequential hourly slots for a current rolling window with stable ISO starts_at keys', () => {
      const rollingWindow = resolveTrendWindow({
        range: '1d',
        asOf: '2026-06-19T15:30:00.000Z',
        timezone: 'Etc/UTC'
      });
      const slots = generateHourlyBucketSlots(rollingWindow);
      expect(slots).toHaveLength(24);
      expect(slots[0].key).toBe('2026-06-18T15:30:00.000Z');
      expect(slots[0].starts_at).toBe('2026-06-18T15:30:00.000Z');
      expect(slots[0].ends_at).toBe('2026-06-18T16:30:00.000Z');
      expect(slots[0].window_offset_index).toBe(0);
      expect(slots[23].starts_at).toBe('2026-06-19T14:30:00.000Z');
      expect(slots[23].ends_at).toBe('2026-06-19T15:30:00.000Z');
      expect(slots[23].window_offset_index).toBe(23);
      expect(slots.reduce((duration, slot) => duration + slot.ends_ms - slot.starts_ms, 0)).toBe(86400000);
      expect(slots[0].is_dst).toBeUndefined(); // removed per contract
    });

    test('generates 23 slots on DST spring-forward day', () => {
      const springForward = resolveTrendWindow({
        range: '1d',
        date: '2026-03-08',
        asOf: '2026-06-19T12:00:00Z',
        timezone: 'America/New_York'
      });
      const slots = generateHourlyBucketSlots(springForward, 'America/New_York');
      expect(slots).toHaveLength(23);
      for (let i = 1; i < slots.length; i++) {
        expect(slots[i].starts_ms).toBe(slots[i - 1].ends_ms);
      }
    });

    test('generates 25 slots on DST fall-back day with both repeated occurrences marked repeated_hour: true', () => {
      const fallBack = resolveTrendWindow({
        range: '1d',
        date: '2026-11-01',
        asOf: '2026-06-19T12:00:00Z',
        timezone: 'America/New_York'
      });
      const slots = generateHourlyBucketSlots(fallBack, 'America/New_York');
      expect(slots).toHaveLength(25);

      const oneAmSlots = slots.filter(s => s.local_time === '01:00');
      expect(oneAmSlots).toHaveLength(2);
      expect(oneAmSlots[0].repeated_hour).toBe(true);
      expect(oneAmSlots[0].utc_offset).toBe('-04:00');
      expect(oneAmSlots[1].repeated_hour).toBe(true);
      expect(oneAmSlots[1].utc_offset).toBe('-05:00');
      expect(oneAmSlots[0].key).toBe('2026-11-01T05:00:00.000Z');
      expect(oneAmSlots[1].key).toBe('2026-11-01T06:00:00.000Z');
    });

    test('generates accurate slots for Australia/Lord_Howe 24.5h and 23.5h days with clipped slot end', () => {
      const lordHoweFallBack = resolveTrendWindow({
        range: '1d',
        date: '2026-04-05',
        asOf: '2026-06-19T12:00:00Z',
        timezone: 'Australia/Lord_Howe'
      });
      const slotsFb = generateHourlyBucketSlots(lordHoweFallBack, 'Australia/Lord_Howe');
      expect(slotsFb.at(-1).ends_ms).toBe(lordHoweFallBack.end_ms);

      const lordHoweSpring = resolveTrendWindow({
        range: '1d',
        date: '2026-10-04',
        asOf: '2026-11-01T12:00:00Z',
        timezone: 'Australia/Lord_Howe'
      });
      const slotsSp = generateHourlyBucketSlots(lordHoweSpring, 'Australia/Lord_Howe');
      expect(slotsSp.at(-1).ends_ms).toBe(lordHoweSpring.end_ms);
    });
  });

  describe('createTrendWindowResolver', () => {
    test('binds and validates timezone once and captures now exactly once when asOf is absent', () => {
      let callCount = 0;
      const injectedNow = () => {
        callCount += 1;
        return Date.parse('2026-06-19T15:30:00.000Z');
      };

      const resolver = createTrendWindowResolver({
        timezone: 'America/New_York',
        now: injectedNow
      });

      expect(resolver.getTimezone()).toBe('America/New_York');

      const window1 = resolver.resolve({ range: '1d' });
      expect(callCount).toBe(1);
      expect(window1.anchor_at).toBe('2026-06-19T15:30:00.000Z');
      expect(window1.timezone).toBe('America/New_York');
      expect(window1.mode).toBe('rolling_24h');
      expect(window1.is_rolling).toBe(true);

      const explicitWindow = resolver.resolve({ range: '1d', asOf: '2026-06-10T12:00:00.000Z' });
      expect(callCount).toBe(1);
      expect(explicitWindow.anchor_at).toBe('2026-06-10T12:00:00.000Z');

      const asOfNumWindow = resolver.resolve({ range: '1d', asOf: 1771340400000 });
      expect(asOfNumWindow.anchor_at).toBe(new Date(1771340400000).toISOString());

      const asOfWindow = resolver.resolve({ range: '1d', as_of: '2026-06-10T12:00:00.000Z' });
      expect(asOfWindow.anchor_at).toBe('2026-06-10T12:00:00.000Z');

      const asOfNumSnake = resolver.resolve({ range: '1d', as_of: 1771340400000 });
      expect(asOfNumSnake.anchor_at).toBe(new Date(1771340400000).toISOString());

      const nowWindow = resolver.resolve({ range: '1d', now: '2026-06-10T12:00:00.000Z' });
      expect(nowWindow.anchor_at).toBe('2026-06-10T12:00:00.000Z');

      const nowNumWindow = resolver.resolve({ range: '1d', now: 1771340400000 });
      expect(nowNumWindow.anchor_at).toBe(new Date(1771340400000).toISOString());

      expect(() => createTrendWindowResolver({ timezone: 'Invalid/Zone' })).toThrow('Invalid IANA timezone');
    });

    test('UTC-bound resolver rejects or prevents per-call timezone overrides and exposes helpers', () => {
      const utcResolver = createTrendWindowResolver({
        timezone: 'Etc/UTC',
        now: () => Date.parse('2026-06-19T15:30:00.000Z')
      });

      expect(utcResolver.getTimezone()).toBe('Etc/UTC');

      // Attempting to override with America/New_York is rejected
      expect(() => utcResolver.resolve({ range: '1d', timezone: 'America/New_York' }))
        .toThrow('cannot be overridden');

      const window = utcResolver.resolve({ range: '1d' });
      expect(window.timezone).toBe('Etc/UTC');
      expect(window.start_at).toBe('2026-06-18T15:30:00.000Z');
      expect(window.end_at).toBe('2026-06-19T15:30:00.000Z');

      const slots = utcResolver.generateHourlyBucketSlots(window);
      expect(slots[0].utc_offset).toBe('+00:00');

      const comp = utcResolver.resolveComparisonTrendWindow(window, 'previous_day');
      expect(comp.key).toBe('previous_day');

      expect(utcResolver.civilDateStartInstant('2026-06-19')).toBe(Date.parse('2026-06-19T00:00:00.000Z'));
      expect(utcResolver.civilDateEndInstant('2026-06-19')).toBe(Date.parse('2026-06-20T00:00:00.000Z'));
      expect(utcResolver.zonedWallTimeToInstant('2026-06-19', '12:00:00')).toBe(Date.parse('2026-06-19T12:00:00.000Z'));
      expect(utcResolver.civilDate(Date.parse('2026-06-19T12:00:00.000Z'))).toBe('2026-06-19');

      // Supports numeric, string, or omitted now configurations
      const numResolver = createTrendWindowResolver({ now: 1771340400000 });
      expect(numResolver.resolve().anchor_at).toBe(new Date(1771340400000).toISOString());
      const strResolver = createTrendWindowResolver({ now: '2026-06-19T15:30:00.000Z' });
      expect(strResolver.resolve().anchor_at).toBe('2026-06-19T15:30:00.000Z');
      const defResolver = createTrendWindowResolver({});
      expect(defResolver.resolve().range).toBe('30d');
      expect(defResolver.resolveTrendWindow().range).toBe('30d');
      expect(createTrendWindowResolver().resolve().range).toBe('30d');
    });
  });
});
