'use strict';

const {
  DATA_REPORT_TIMEFRAMES,
  DATA_REPORT_DEFAULT_TIMEFRAME,
  validateDataReportTimeframe,
  resolveInstallationTimezoneSafe,
  resolveDataReportInstant,
  resolveDataReportPeriod,
  escapeMarkdownLine,
  escapeTableCell,
  escapeMarkdownBlock,
  formatDataReportHeading,
  extractReportCivilDate,
  isDateInRange,
  isRowEligibleForWindow,
  filterObservationFilesByRange,
  filterNarrativeReportsByRange
} = require('../lib/data-report-period');

describe('data-report-period', () => {
  test('constants define supported frames and default', () => {
    expect(DATA_REPORT_TIMEFRAMES).toEqual([3, 7, 14, 30, 90, 365]);
    expect(DATA_REPORT_DEFAULT_TIMEFRAME).toBe(30);
  });

  test('validateDataReportTimeframe canonicalizes supported frames and defaults invalid', () => {
    expect(validateDataReportTimeframe(3)).toBe(3);
    expect(validateDataReportTimeframe('7')).toBe(7);
    expect(validateDataReportTimeframe(14)).toBe(14);
    expect(validateDataReportTimeframe('30')).toBe(30);
    expect(validateDataReportTimeframe('90')).toBe(90);
    expect(validateDataReportTimeframe(365)).toBe(365);
    expect(validateDataReportTimeframe(5)).toBe(30);
    expect(validateDataReportTimeframe('invalid')).toBe(30);
    expect(validateDataReportTimeframe(null)).toBe(30);
    expect(validateDataReportTimeframe(undefined)).toBe(30);
  });

  test('resolveInstallationTimezoneSafe extracts timezone from sensorsService or fails soft to Etc/UTC', () => {
    expect(resolveInstallationTimezoneSafe(null)).toBe('Etc/UTC');
    expect(resolveInstallationTimezoneSafe({})).toBe('Etc/UTC');
    expect(resolveInstallationTimezoneSafe({ trendWindowResolver: null })).toBe('Etc/UTC');
    expect(resolveInstallationTimezoneSafe({ trendWindowResolver: { getTimezone: () => 'America/New_York' } })).toBe('America/New_York');
    expect(resolveInstallationTimezoneSafe({ trendWindowResolver: { getTimezone: () => '   ' } })).toBe('Etc/UTC');
    expect(resolveInstallationTimezoneSafe({ trendWindowResolver: { getTimezone: () => { throw new Error('boom'); } } })).toBe('Etc/UTC');
    expect(resolveInstallationTimezoneSafe({ trendWindowResolver: { getTimezone: () => 'Not/A_Real_Tz' } })).toBe('Etc/UTC');
  });

  test('resolveDataReportInstant resolves dateFactory and Date.now fallback', () => {
    const fixedIso = '2026-08-24T18:00:00.000Z';
    const fixedMs = Date.parse(fixedIso);

    expect(resolveDataReportInstant(() => fixedMs)).toBe(fixedMs);
    expect(resolveDataReportInstant(() => new Date(fixedIso))).toBe(fixedMs);
    expect(resolveDataReportInstant(() => fixedIso)).toBe(fixedMs);
    expect(resolveDataReportInstant(() => 'invalid-date')).toBeGreaterThan(0);
    expect(resolveDataReportInstant(null)).toBeGreaterThan(0);
  });

  test('resolveDataReportPeriod computes exact start/end civil dates and formatted generation time', () => {
    const period = resolveDataReportPeriod({
      dateFactory: () => '2026-08-24T18:00:00.000Z',
      timeframe: '7',
      timezone: 'America/New_York'
    });

    expect(period.timeframe).toBe(7);
    expect(period.timezone).toBe('America/New_York');
    expect(period.instantIso).toBe('2026-08-24T18:00:00.000Z');
    // 2026-08-24T18:00:00Z in America/New_York (UTC-4) is 2026-08-24 14:00:00
    expect(period.endDate).toBe('2026-08-24');
    expect(period.startDate).toBe('2026-08-18');
    expect(period.finalDatePartial).toBe(true);
    expect(period.generatedOn).toBeDefined();

    // Default parameters
    const defaultPeriod = resolveDataReportPeriod();
    expect(defaultPeriod.timeframe).toBe(30);
    expect(defaultPeriod.timezone).toBe('Etc/UTC');
  });

  test('an exact local-midnight report ends on the last date with elapsed time', () => {
    const period = resolveDataReportPeriod({
      dateFactory: () => '2026-08-25T00:00:00.000Z',
      timeframe: 7,
      timezone: 'UTC'
    });
    expect(period.startDate).toBe('2026-08-18');
    expect(period.endDate).toBe('2026-08-24');
    expect(period.finalDatePartial).toBe(false);
    expect(formatDataReportHeading({ period })).not.toContain('final date partial');
  });

  test('formatDataReportHeading formats markdown headers with truthful range metadata', () => {
    const period = {
      generatedOn: '8/24/2026, 2:00:00 PM',
      timeframe: 7,
      startDate: '2026-08-18',
      endDate: '2026-08-24',
      timezone: 'America/New_York'
    };

    const statusHeader = formatDataReportHeading({
      enclosureName: 'Primary Enclosure',
      residentName: 'Gaia',
      period
    });
    expect(statusHeader).toBe(
      '# 📋 Data Report\n\n' +
      'Generated on: 8/24/2026, 2:00:00 PM\n' +
      'Enclosure: Primary Enclosure\n' +
      'Resident: Gaia\n' +
      'Timeframe: 7 local dates (2026-08-18 to 2026-08-24 [America/New_York], final date partial through report instant)\n\n'
    );

    const defaultEnclosure = formatDataReportHeading({ period });
    expect(defaultEnclosure).toContain('Enclosure: Active Enclosure');

    const emptyHeader = formatDataReportHeading({
      enclosureName: '   ',
      period
    });
    expect(emptyHeader).toBe(
      '# 📋 Data Report\n\n' +
      'Generated on: 8/24/2026, 2:00:00 PM\n' +
      'Enclosure: Active Enclosure\n' +
      'Timeframe: 7 local dates (2026-08-18 to 2026-08-24 [America/New_York], final date partial through report instant)\n\n'
    );

    const clampedHeader = formatDataReportHeading({
      period,
      effectiveWindow: { isClamped: true, startDate: '2026-08-20', effectiveDays: 5 }
    });
    expect(clampedHeader).toContain('Note on Data Window');
    expect(clampedHeader).toContain('Effective coverage span is **5 days** (2026-08-20 – 2026-08-24)');
  });

  test('extractReportCivilDate extracts dates from various report file naming conventions', () => {
    expect(extractReportCivilDate('2026-07-10-report.json')).toBe('2026-07-10');
    expect(extractReportCivilDate('2026-07-10-daily-report.json')).toBe('2026-07-10');
    expect(extractReportCivilDate('2026-07-10-weekly-report.json')).toBe('2026-07-10');
    expect(extractReportCivilDate('2026-07-monthly-report.json')).toBe('2026-07-28');
    expect(extractReportCivilDate('2026-Q1-quarterly-report.json')).toBe('2026-03-28');
    expect(extractReportCivilDate('2026-Q4-quarterly-report.json')).toBe('2026-12-28');
    expect(extractReportCivilDate('2026-yearly-report.json')).toBe('2026-12-31');
    expect(extractReportCivilDate('invalid-report.json')).toBeNull();
    expect(extractReportCivilDate(null)).toBeNull();
    expect(extractReportCivilDate(123)).toBeNull();
  });

  test('isDateInRange checks ISO date bounds', () => {
    expect(isDateInRange('2026-08-20', '2026-08-18', '2026-08-24')).toBe(true);
    expect(isDateInRange('2026-08-18', '2026-08-18', '2026-08-24')).toBe(true);
    expect(isDateInRange('2026-08-24', '2026-08-18', '2026-08-24')).toBe(true);
    expect(isDateInRange('2026-08-17', '2026-08-18', '2026-08-24')).toBe(false);
    expect(isDateInRange('2026-08-25', '2026-08-18', '2026-08-24')).toBe(false);
    expect(isDateInRange('bad-date', '2026-08-18', '2026-08-24')).toBe(false);
    expect(isDateInRange(null, '2026-08-18', '2026-08-24')).toBe(false);
  });

  test('filterObservationFilesByRange filters and sorts files within range', () => {
    const files = [
      '2026-08-15-observations.jsonl',
      '2026-08-18-observations.jsonl',
      '2026-08-20-observations.jsonl',
      '2026-08-24-observations.jsonl',
      '2026-08-25-observations.jsonl',
      'not-observations.jsonl',
      '2026-08-20-other.jsonl'
    ];
    const filtered = filterObservationFilesByRange(files, '2026-08-18', '2026-08-24');
    expect(filtered).toEqual([
      '2026-08-24-observations.jsonl',
      '2026-08-20-observations.jsonl',
      '2026-08-18-observations.jsonl'
    ]);
    expect(filterObservationFilesByRange(null, '2026-08-18', '2026-08-24')).toEqual([]);
  });

  test('filterNarrativeReportsByRange filters, sorts, and limits report files within range', () => {
    const files = [
      '2026-08-10-report.json',
      '2026-08-19-daily-report.json',
      '2026-08-20-report.json',
      '2026-08-22-report.json',
      '2026-08-23-report.json',
      '2026-08-24-report.json',
      '2026-08-25-report.json',
      'corrupt.json'
    ];
    const filtered = filterNarrativeReportsByRange(files, '2026-08-18', '2026-08-24', 3);
    expect(filtered).toEqual([
      '2026-08-24-report.json',
      '2026-08-23-report.json',
      '2026-08-22-report.json'
    ]);
    expect(filterNarrativeReportsByRange(null, '2026-08-18', '2026-08-24')).toEqual([]);
  });

  test('isRowEligibleForWindow enforces half-open [startMs, endMs) and preserves undated rows', () => {
    const startMs = Date.parse('2026-07-04T00:00:00.000Z');
    const endMs = Date.parse('2026-07-10T12:00:00.000Z');

    // In-range row
    expect(isRowEligibleForWindow({ image_time: '2026-07-05T10:00:00.000Z' }, startMs, endMs)).toBe(true);

    // Exact start instant (inclusive)
    expect(isRowEligibleForWindow({ observation: { datetime: '2026-07-04T00:00:00.000Z' } }, startMs, endMs)).toBe(true);

    // Exact end instant (exclusive)
    expect(isRowEligibleForWindow({ timestamp: '2026-07-10T12:00:00.000Z' }, startMs, endMs)).toBe(false);

    // After end instant (future)
    expect(isRowEligibleForWindow({ analyzed_at: '2026-07-10T12:00:01.000Z' }, startMs, endMs)).toBe(false);

    // Parseable timestamps without an explicit offset still obey the same bounds.
    expect(isRowEligibleForWindow({ image_time: '2026-07-10T12:00:00' }, startMs, endMs)).toBe(false);

    // Before start instant
    expect(isRowEligibleForWindow({ image_time: '2026-07-03T23:59:59.000Z' }, startMs, endMs)).toBe(false);

    // Undated legacy row (preserved under explicit policy)
    expect(isRowEligibleForWindow({ type: 'caretaker_note', note: 'legacy note' }, startMs, endMs)).toBe(true);

    // Malformed timestamp string (preserved)
    expect(isRowEligibleForWindow({ timestamp: 'not-a-timestamp' }, startMs, endMs)).toBe(true);
    expect(isRowEligibleForWindow({ timestamp: '2026-99-99T12:00:00Z' }, startMs, endMs)).toBe(true);

    // Window bounds missing / non-finite
    expect(isRowEligibleForWindow({ image_time: '2026-07-10T12:00:00.000Z' }, null, null)).toBe(true);
  });

  test('structural markdown escaping neutralizes tags, heading injections, pipes, and control breaks', () => {
    expect(escapeMarkdownLine('Enclosure <script>alert(1)</script>\n# Injected')).toBe('Enclosure Injected');
    expect(escapeMarkdownLine(null)).toBe('');
    expect(escapeMarkdownLine(undefined)).toBe('');

    expect(escapeTableCell('Normal note')).toBe('Normal note');
    expect(escapeTableCell('Notes | Injected column | <svg onload=1>\r\nExtra')).toBe('Notes \\| Injected column \\| Extra');
    expect(escapeTableCell(null)).toBe('');

    expect(escapeMarkdownBlock('Clean note.')).toBe('Clean note.');
    expect(escapeMarkdownBlock('<script>bad()</script>\n# Heading\n> Quote\n- List\n1. Ordered\n```code\nRegular line'))
      .toBe('\\# Heading\n\\> Quote\n\\- List\n\\1. Ordered\n\\```code\nRegular line');
    expect(escapeMarkdownBlock(null)).toBe('');
  });

  describe('EX-06 custom date range resolution and validation', () => {
    const fixedInstant = '2026-08-24T18:00:00.000Z';
    const dateFactory = () => fixedInstant;
    const timezone = 'America/New_York';

    test('resolves an explicit past custom date range with complete final date', () => {
      const period = resolveDataReportPeriod({
        dateFactory,
        timezone,
        startDate: '2026-07-01',
        endDate: '2026-07-31'
      });
      expect(period.startDate).toBe('2026-07-01');
      expect(period.endDate).toBe('2026-07-31');
      expect(period.timeframe).toBe(31);
      expect(period.finalDatePartial).toBe(false);
      // End MS should be midnight start of 2026-08-01 in America/New_York
      expect(new Date(period.endMs).toISOString()).toBe('2026-08-01T04:00:00.000Z');
      expect(new Date(period.startMs).toISOString()).toBe('2026-07-01T04:00:00.000Z');
    });

    test('resolves custom date range ending on today with partial final date through report instant', () => {
      const period = resolveDataReportPeriod({
        dateFactory,
        timezone,
        startDate: '2026-08-01',
        endDate: '2026-08-24'
      });
      expect(period.startDate).toBe('2026-08-01');
      expect(period.endDate).toBe('2026-08-24');
      expect(period.timeframe).toBe(24);
      expect(period.finalDatePartial).toBe(true);
      expect(period.endMs).toBe(Date.parse(fixedInstant));
    });

    test('supports custom date ranges spanning 90 days and 365 days', () => {
      const p90 = resolveDataReportPeriod({ dateFactory, timezone, startDate: '2026-05-27', endDate: '2026-08-24' });
      expect(p90.timeframe).toBe(90);
      expect(p90.startDate).toBe('2026-05-27');
      expect(p90.endDate).toBe('2026-08-24');

      const p365 = resolveDataReportPeriod({ dateFactory, timezone, startDate: '2025-08-25', endDate: '2026-08-24' });
      expect(p365.timeframe).toBe(365);
    });

    test('supports leap-year 366-day custom date range', () => {
      const leapPeriod = resolveDataReportPeriod({
        dateFactory: () => '2024-12-31T23:59:59.000Z',
        timezone: 'UTC',
        startDate: '2024-01-01',
        endDate: '2024-12-31'
      });
      expect(leapPeriod.timeframe).toBe(366);
      expect(leapPeriod.startDate).toBe('2024-01-01');
      expect(leapPeriod.endDate).toBe('2024-12-31');
    });

    test('rejects invalid custom date ranges', () => {
      // Start after end
      expect(() => resolveDataReportPeriod({ dateFactory, timezone, startDate: '2026-08-20', endDate: '2026-08-10' }))
        .toThrow('Start date must be on or before end date.');

      // End date in the future
      expect(() => resolveDataReportPeriod({ dateFactory, timezone, startDate: '2026-08-01', endDate: '2026-08-25' }))
        .toThrow('End date cannot be in the future.');

      // Range exceeds 366 days
      expect(() => resolveDataReportPeriod({ dateFactory, timezone, startDate: '2025-01-01', endDate: '2026-08-24' }))
        .toThrow('Custom date range cannot exceed 366 days.');

      // Only one date provided
      expect(() => resolveDataReportPeriod({ dateFactory, timezone, startDate: '2026-08-01' }))
        .toThrow('Both start and end dates must be provided');
    });
  });
});
