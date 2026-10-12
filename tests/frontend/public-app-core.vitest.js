import { describe, expect, it, vi } from 'vitest';
import { lastLoadedFetchMock, loadApp, loadAppModules } from './helpers/load-app.js';
import { appContext } from '../../public/app/runtime-context.js';
import { escapeAttr, escapeHtml, escapeListItems, escapeWithLineBreaks, jsArg } from '../../public/app/domain/html-escape.js';
import { humidityRangeForLabel, tempRangeForLabel } from '../../public/app/domain/target-bands.js';
import { comparisonSeriesForBuckets, comparisonWindow } from '../../public/app/features/trend-comparison.js';
import { apiPathForTerrarium, getTerrariumIdFromUrl } from '../../public/app/features/terrarium-manager/index.js';
import { renderObservations } from '../../public/app/features/observations/index.js';
describe('public app core helpers', () => {
  it('loads as an ES module bootstrap and bridges inline-handler globals', async () => {
    const app = await loadApp('?terrarium=gaia');

    expect(tempRangeForLabel('12:00', { tempDay: { min: 22, max: 26 }, tempNight: { min: 22, max: 26 } }, {}, '30d')).toEqual({ min: 22, max: 26 });
    expect(humidityRangeForLabel('12:00', { humidityDay: { min: 60, max: 80 }, humidityNight: { min: 60, max: 80 } }, {}, '30d'))
      .toEqual({ min: 60, max: 80 });
    expect(comparisonWindow('2026-03-31', '7d', 'previous_month')).toEqual({ startDate: '2026-02-25', endDate: '2026-03-03' });
    expect(comparisonSeriesForBuckets(
      [{ date: '2026-03-28' }, { date: '2026-03-29' }],
      { label: 'Previous month', key: 'previous_month', currentStartDate: '2026-03-25', startDate: '2026-02-25', buckets: [{ date: '2026-02-28', value: 2 }] },
      'Green %',
      bucket => bucket.value,
      '#00f3ff'
    )[0].data).toEqual([2, null]);

    [
      'removeSensorProbe',
      'openImageLightbox',
      'showToast',
      // Error/empty-state CTA onClick handlers (renderErrorState/renderEmptyState) are also
      // emitted as inline onclick attributes, so they must be bridged too or the retry buttons die.
      'fetchData',
      'loadTrends'
    ].forEach(name => expect(window[name]).toEqual(expect.any(Function)));
  });

  it('does not trigger analysis when rendering a stale pending frame', async () => {
    const app = await loadApp('?date=2026-07-08&terrarium=gaia');
    const fetchMock = lastLoadedFetchMock;
    fetchMock.mockClear();
    fetchMock.mockResolvedValue({
      ok: true,
      json: () => Promise.resolve({ processed: [] })
    });

    app.setCurrentObservationsForTest([{ pending_analysis: true, image_url: '/frames/example.jpg' }]);
    renderObservations(appContext);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(document.body.textContent).not.toContain('Analyzing');
  });

  it('renders history-backed observations for no-camera terrariums with a camera prefix', async () => {
    const app = await loadApp('?date=2026-07-08&terrarium=gaia');
    const { fetchTerrariums } = await loadAppModules();
    lastLoadedFetchMock.mockResolvedValueOnce({
      ok: true,
      json: () => Promise.resolve({
        default_terrarium: 'gaia',
        terrariums: [{ id: 'gaia', name: 'Gaia', has_camera: false, camera_prefix: 'Cloud Forest 4k' }]
      })
    });
    await fetchTerrariums();

    app.setCurrentObservationsForTest([{ pending_analysis: true, image: '/frames/gaia.jpg', observation: { timestamp: '10:00', summary: 'Pending' }, color: {}, condensation: {}, sharpness: {} }]);
    renderObservations(appContext);

    expect(document.getElementById('observations-list').textContent).not.toContain('Camera not configured');
  });

  it('sanitizes strings and API paths', async () => {
    const app = await loadApp('?terrarium=gaia');

    expect(getTerrariumIdFromUrl()).toBe('gaia');
    expect(escapeHtml('<b>"x"</b>')).toBe('&lt;b&gt;&quot;x&quot;&lt;/b&gt;');
    expect(escapeHtml(null)).toBe('');
    expect(escapeAttr('`<x>`')).toBe('&#96;&lt;x&gt;&#96;');
    expect(jsArg('a"b')).toBe('&quot;a\\&quot;b&quot;');
    expect(escapeListItems(['<x>', null])).toContain('&lt;x&gt;');
    expect(escapeWithLineBreaks('a\n<b>')).toBe('a<br>&lt;b&gt;');
    expect(apiPathForTerrarium('/api/config', 'gaia')).toBe('/api/config?terrarium=gaia');
    expect(apiPathForTerrarium('/api/config?x=1', 'gaia')).toBe('/api/config?x=1&terrarium=gaia');
    expect(apiPathForTerrarium('/api/terrariums', 'gaia')).toBe('/api/terrariums');
    expect(apiPathForTerrarium('/assets/app.js', 'gaia')).toBe('/assets/app.js');
  });

});
