import { describe, expect, it } from 'vitest';
import {
  formatTimelapseVideoSize,
  formatTimelapseGeneratedAt,
  timelapseUrlWithCacheBust,
  mediaUrlWithCacheBust,
  buildTimelapsePlayerMetaText
} from '../../public/app/features/core/timelapse.js';

describe('features/core/timelapse', () => {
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
