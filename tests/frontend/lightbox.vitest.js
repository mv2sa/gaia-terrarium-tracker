import { describe, expect, it } from 'vitest';
import {
  LIGHTBOX_REGION_CACHE_LIMIT,
  evictOldestUntilWithinLimit,
  cacheRegionForUrl,
  buildLightboxHistoryState,
  shouldCloseLightboxViaHistoryBack
} from '../../public/app/features/core/lightbox.js';

describe('features/core/lightbox', () => {
  it('evicts the oldest entries from a Map until within the given limit', () => {
    const map = new Map([['a', 1], ['b', 2], ['c', 3]]);
    evictOldestUntilWithinLimit(map, 2);
    expect(Array.from(map.keys())).toEqual(['b', 'c']);
    expect(evictOldestUntilWithinLimit(map, 2)).toBe(map);
  });

  it('exposes the default cache limit used by cacheRegionForUrl', () => {
    expect(LIGHTBOX_REGION_CACHE_LIMIT).toBe(200);
  });

  it('caches a region for a url, moving it to most-recent position and trimming to the limit', () => {
    const map = new Map([['a', ['ra']], ['b', ['rb']]]);
    cacheRegionForUrl(map, 'a', ['ra-updated'], 2);
    // 'a' re-inserted at the end (most recent), still within the limit of 2
    expect(Array.from(map.entries())).toEqual([['b', ['rb']], ['a', ['ra-updated']]]);

    cacheRegionForUrl(map, 'c', ['rc'], 2);
    expect(Array.from(map.keys())).toEqual(['a', 'c']);

    expect(cacheRegionForUrl(map, '', ['ignored'], 2)).toBe(map);
    expect(map.has('')).toBe(false);
  });

  it('builds the lightbox-open history.pushState payload', () => {
    expect(buildLightboxHistoryState('2024-05-01', 'tab-report', '/img.jpg', 'caption')).toEqual({
      date: '2024-05-01', tab: 'tab-report', lightboxOpen: true, lightboxUrl: '/img.jpg', lightboxCaption: 'caption'
    });
  });

  it('only closes via history.back when the current history state opened the lightbox', () => {
    expect(shouldCloseLightboxViaHistoryBack({ lightboxOpen: true })).toBe(true);
    expect(shouldCloseLightboxViaHistoryBack({ lightboxOpen: false })).toBe(false);
    expect(shouldCloseLightboxViaHistoryBack(null)).toBe(false);
    expect(shouldCloseLightboxViaHistoryBack(undefined)).toBe(false);
  });
});
