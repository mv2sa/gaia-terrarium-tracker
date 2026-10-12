import { describe, expect, it } from 'vitest';
import {
  minutesToInputTime,
  eventLabelForMinutes,
  parseClockParts,
  parseClockMinutes,
  clockMatches,
  parseDurationMinutes,
  parseClockRange,
  parseOptionalRowPercent,
  scheduleEntryForForm
} from '../../public/app/domain/schedule-time.js';

describe('domain/schedule-time', () => {
  it('formats minute-of-day as HH:MM, wrapping negative/overflowing values', () => {
    expect(minutesToInputTime(90)).toBe('01:30');
    expect(minutesToInputTime(-30)).toBe('23:30');
    expect(minutesToInputTime('bad')).toBe('');
    expect(eventLabelForMinutes(90)).toBe('01:30');
  });

  it('parses 12-hour clock parts', () => {
    expect(parseClockParts('7', '30', 'am')).toBe(450);
    expect(parseClockParts('7', '30', 'pm')).toBe(19 * 60 + 30);
    expect(parseClockParts('12', '0', 'am')).toBe(0);
    expect(parseClockParts('25', '0', '')).toBeNull();
    expect(parseClockParts('7', '75', '')).toBeNull();
  });

  it('parses a single clock time from free text', () => {
    expect(parseClockMinutes('7:30am')).toBe(450);
    expect(parseClockMinutes('7:30pm')).toBe(19 * 60 + 30);
    expect(parseClockMinutes('12am')).toBe(0);
    expect(parseClockMinutes('bad')).toBeNull();
  });

  it('finds all clock-like matches in text', () => {
    expect(clockMatches('7am-9am')).toHaveLength(2);
    expect(clockMatches('no times here')).toHaveLength(0);
  });

  it('parses durations in seconds/minutes/hours', () => {
    expect(parseDurationMinutes('90 minutes')).toBe(90);
    expect(parseDurationMinutes('2 hours')).toBe(120);
    expect(parseDurationMinutes('30 seconds')).toBe(0.5);
    expect(parseDurationMinutes('bad')).toBeNull();
    expect(parseDurationMinutes('0 minutes')).toBeNull();
  });

  it('parses a start/end clock range from a schedule row', () => {
    const range = parseClockRange({ time: '7am-9am' });
    expect(range).toEqual({ startMin: 420, endMin: 540 });
    expect(parseClockRange({ time: '10pm', duration: '2 hours' })).toEqual({ startMin: 1320, endMin: 1440 });
    expect(parseClockRange({ time: '' })).toBeNull();
  });

  it('clamps optional row percentages to 0-100, falling back when invalid', () => {
    expect(parseOptionalRowPercent('50')).toBe(50);
    expect(parseOptionalRowPercent('150')).toBe(100);
    expect(parseOptionalRowPercent('bad', 42)).toBe(42);
  });

  it('builds a normalized schedule-form entry from a raw row', () => {
    const entry = scheduleEntryForForm({ time: '7am-9am', label: 'Main', action: 'on' });
    expect(entry).toMatchObject({ label: 'Main', start_time: '07:00', end_time: '09:00', action: 'on' });
    expect(scheduleEntryForForm()).toMatchObject({ label: '', start_time: '' });
  });
});
