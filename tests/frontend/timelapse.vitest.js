import { describe, expect, it, vi } from 'vitest';
import {
  formatTimelapseVideoSize,
  formatTimelapseGeneratedAt,
  timelapseUrlWithCacheBust,
  mediaUrlWithCacheBust,
  buildTimelapsePlayerMetaText,
  formatTimelapseCameraTimestamp,
  buildTimelapseCoverage,
  buildTimelapseQualityText
} from '../../public/app/features/core/timelapse.js';

describe('features/core/timelapse', () => {
  it('preserves camera date-only, minute and second precision without parsing an instant', () => {
    vi.stubGlobal('Date', class { constructor() { throw new Error('Camera clocks must not be parsed as instants'); } });
    try {
      expect(formatTimelapseCameraTimestamp('2026-10-01T00:05:09')).toBe('2026-10-01 00:05:09');
      expect(formatTimelapseCameraTimestamp('2026-10-01T00:05')).toBe('2026-10-01 00:05');
      expect(formatTimelapseCameraTimestamp('2026-10-01')).toBe('2026-10-01 (date only)');
      expect(formatTimelapseCameraTimestamp('2024-02-29')).toBe('2024-02-29 (date only)');
      for (const value of [null, '2026-10-01T00:05:09Z', '2026-10-01T00:05Z', '2026-10-01T00:60', '2026-10-01T00:05:9', '2026-02-29', '2026-13-01', '2026-10-00', '2026-10-01T24:00:00', '<img>']) {
        expect(formatTimelapseCameraTimestamp(value)).toBe('');
      }
    } finally { vi.unstubAllGlobals(); }
  });

  it.each(['archive_budget', 'unavailable'])('preserves known selected coverage without a global inventory for %s', availabilityReason => {
    const coverage = { clock: 'camera_filename_wall_time', selected: { count: 2, firstTimestamp: '2026-10-01T08:15', lastTimestamp: '2026-10-05T17:40:09', unknownTimestampCount: 0 }, available: null, excludedRange: null, availabilityReason, encodedFrameCount: 90 };
    const quality = { considered: 7, excluded_legacy: 1, excluded_quality: 2, unavailable: 2, included: 2 };
    const model = buildTimelapseCoverage(coverage, quality);
    expect(model.selected).toBe('2');
    expect(model.encoded).toBe('90');
    expect(model.range).toBe('Selected photo range: 2026-10-01 08:15 → 2026-10-05 17:40:09.');
    expect(model.availability).toContain('Archive availability unavailable.');
    expect(model.availability).toContain(availabilityReason === 'archive_budget' ? 'Inventory scan limit reached.' : 'Inventory could not be completed.');
    expect(model.rows).toContainEqual(['Available photo range', 'Unavailable']);
    expect(model.rows).toContainEqual(['Outside requested range', 'Unavailable']);
    expect(model.rows).toContainEqual(['Photos considered in requested range', '7']);
    expect(model.rows).toContainEqual(['Daily Best alternatives not selected', '0']);
    expect(model.rows).toContainEqual(['Cannot group by date', '0']);
  });

  it('handles older or partial coverage fields without inventing inventory or leaking unknown reasons', () => {
    const coverage = { clock: 'camera_filename_wall_time', selected: { count: 1 }, encodedFrameCount: 30 };
    const model = buildTimelapseCoverage(coverage);
    expect(model.selected).toBe('1');
    expect(model.encoded).toBe('30');
    expect(model.availability).toBe('Archive availability unavailable. Inventory could not be completed.');
    expect(model.rows).toContainEqual(['Available photos with unknown timestamps', 'Unavailable']);
    expect(model.rows).toContainEqual(['Selected photos with unknown timestamps', 'Unavailable']);
    const partial = buildTimelapseCoverage({ ...coverage, available: { count: 10, firstTimestamp: '2026-01-01', lastTimestamp: '2026-10-01' }, availabilityReason: 'private/path/error', excludedRange: 0 });
    expect(partial.selected).toBe('1');
    expect(JSON.stringify(partial)).not.toContain('private/path/error');
    expect(JSON.stringify(partial)).not.toContain('2026-01-01');
    expect(partial.rows).toContainEqual(['Outside requested range', 'Unavailable']);
  });

  it('keeps Daily Best sampling distinct and defaults additive categories for older quality fixtures', () => {
    const quality = { enabled: true, considered: 10, included: 2, excluded_legacy: 1, excluded_quality: 3, unavailable: 4 };
    expect(buildTimelapseQualityText(quality)).toContain('0 Daily Best alternatives not selected, 0 cannot group by date');
    expect(buildTimelapseQualityText({ ...quality, excluded_sampling: 5, excluded_timestamp: 2 })).toContain('5 Daily Best alternatives not selected, 2 cannot group by date');
    expect(buildTimelapseQualityText(null)).toBe('');
  });

  it('describes inclusive partial daily ranges without reinterpreting them as endpoint instants', () => {
    const coverage = { clock: 'camera_filename_wall_time', selected: { count: 2, unknownTimestampCount: 2 }, available: { count: 4, unknownTimestampCount: 3 }, encodedFrameCount: null, excludedRange: 0 };
    const model = buildTimelapseCoverage(coverage);
    expect(model.selected).toBe('2 of 4');
    expect(model.encoded).toBe('Unavailable');
    expect(model.range).toContain('Source timestamps unavailable');
    expect(model.unknown).toBe('2 selected photos have unknown timestamps.');
    expect(model.rows).toContainEqual(['Requested range', 'Any date · All day · inclusive']);
    coverage.requested = { startDate: '2026-10-01', startMinute: 0 };
    expect(buildTimelapseCoverage(coverage).rows).toContainEqual(['Requested range', 'From 2026-10-01 · From 00:00 each day · inclusive']);
    coverage.requested = { endDate: '2026-10-05', endMinute: 1439 };
    expect(buildTimelapseCoverage(coverage).rows).toContainEqual(['Requested range', 'Through 2026-10-05 · Through 23:59 each day · inclusive']);
    expect(buildTimelapseCoverage({ ...coverage, clock: 'utc' })).toBeNull();
    expect(buildTimelapseCoverage(null)).toBeNull();
  });
  it('formats video size in the largest sensible unit, blank for non-finite/zero/negative', () => {
    expect(formatTimelapseVideoSize(500)).toBe('500 B');
    expect(formatTimelapseVideoSize(2048)).toBe('2.0 KB');
    expect(formatTimelapseVideoSize(5 * 1024 * 1024)).toBe('5.0 MB');
    expect(formatTimelapseVideoSize(3 * 1024 * 1024 * 1024)).toBe('3.0 GB');
    expect(formatTimelapseVideoSize(0)).toBe('');
    expect(formatTimelapseVideoSize(-5)).toBe('');
    expect(formatTimelapseVideoSize(NaN)).toBe('');
    expect(formatTimelapseVideoSize(undefined)).toBe('');
  });

  it('formats a generated-at timestamp, blank when missing/invalid', () => {
    expect(formatTimelapseGeneratedAt(null)).toBe('');
    expect(formatTimelapseGeneratedAt('not-a-date')).toBe('');
    expect(formatTimelapseGeneratedAt('2024-05-01T12:00:00Z')).toMatch(/May/);
  });

  it('appends a cache-busting query param using mtime, size, or Date.now as fallback', () => {
    expect(timelapseUrlWithCacheBust('/timelapse.mp4', { mtime: 123 })).toBe('/timelapse.mp4?v=123');
    expect(timelapseUrlWithCacheBust('/timelapse.mp4?x=1', { mtime: 123 })).toBe('/timelapse.mp4?x=1&v=123');
    expect(timelapseUrlWithCacheBust('/timelapse.mp4', { size: 456 })).toBe('/timelapse.mp4?v=456');
    expect(timelapseUrlWithCacheBust('/timelapse.mp4', {})).toMatch(/^\/timelapse\.mp4\?v=\d+$/);
  });

  it('appends a cache-busting query param to a media URL, blank for empty input', () => {
    expect(mediaUrlWithCacheBust('/poster.jpg', 789)).toBe('/poster.jpg?v=789');
    expect(mediaUrlWithCacheBust('/poster.jpg?x=1', 789)).toBe('/poster.jpg?x=1&v=789');
    expect(mediaUrlWithCacheBust('')).toBe('');
    expect(mediaUrlWithCacheBust(null)).toBe('');
  });

  it('builds the player meta text from generated-at/resolution/size, falling back when all are blank', () => {
    expect(buildTimelapsePlayerMetaText({ mtime: '2024-05-01T12:00:00Z', size: 2048 }, true))
      .toMatch(/^Generated .* · HD 1080p · 2\.0 KB$/);
    expect(buildTimelapsePlayerMetaText({ mtime: '2024-05-01T12:00:00Z', size: 2048 }, false))
      .toMatch(/Original resolution/);
    // downscaleHd/Original-resolution text is always present, so the
    // "Latest generated video is ready." fallback only appears if callers
    // pass a falsy downscaleHd label too — mirrors updateTimelapsePlayer,
    // which always includes one of "HD 1080p"/"Original resolution".
    expect(buildTimelapsePlayerMetaText(null, false)).toBe('Original resolution');
  });
});
