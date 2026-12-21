import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { bindOverview, loadOverview } from '../../public/app/features/overview/index.js';
import { stopOverviewLivePoll } from '../../public/app/features/overview/live-poll.js';
import { invalidateEvidenceViews } from '../../public/app/features/evidence/paging.js';
import { bindEvidenceMedia, mediaMarkup } from '../../public/app/features/evidence/media.js';
import { settleOverviewPreview, settleOverviewPreviews } from '../../public/app/features/evidence/preview-loading.js';
import { preserveDetails } from '../../public/app/features/overview/render-state.js';
import { summaryMarkup } from '../../public/app/features/overview/summary-markup.js';
import { deferred, enclosure, evidenceFixture, response } from './evidence-fixture.js';

const DAY = 86400000, KEY = 'a'.repeat(64);
const detailNames = ['Sources & timing', 'Temperature details', 'Humidity details', 'Methodology', 'Probe coverage & exclusions'];
let ctx, item, readSummary;
const slot = () => document.querySelector('[data-overview-summary]');
const history = () => slot().querySelector('[data-overview-detail="history"]');
const details = () => [...slot().querySelectorAll('.overview-summary-details > details')];
const frames = () => vi.advanceTimersByTimeAsync(40);

function summary() {
  const pair = item.sensors.overview.mean_probes[0];
  const metric = (value, support, unit) => ({ value, unit, status: support === DAY ? 'available' : support ? 'partial' : 'unavailable',
    count: support ? 1 : 0, expected: 1, supported_ms: support, expected_ms: DAY, coverage_pct: support / DAY * 100,
    min: value, max: value, min_probe: support ? pair : null, max_probe: support ? pair : null,
    contributors: [{ ...pair, value, supported_ms: support, coverage_pct: support / DAY * 100, reason: support ? null : 'missing_reading' }],
    excluded: support ? [] : [{ ...pair, reason: 'missing_reading' }] });
  return { contract_version: 'overview-sensor-summary-v1', terrarium_id: item.terrarium.id, selection_key: item.sensors.overview.summary_key,
    method: 'equal_probe_supported_time_means', status: 'partial', source: 'server_sensor_authority',
    window: { start_at: '2026-07-09T12:00:00Z', end_at: '2026-07-10T12:00:00Z', duration_ms: DAY },
    metrics: { temperature: metric(25, DAY / 2, 'C'), humidity: metric(null, 0, '%RH') } };
}

beforeEach(() => {
  vi.useFakeTimers(); ctx = evidenceFixture(); item = enclosure();
  item.sensors.overview = { mode: 'mean', summary_key: KEY, mean_probes: [{ terrarium: item.terrarium.id, label: 'Upper ledge' }] };
  readSummary = () => response(summary());
  ctx.deps.fetch.mockImplementation(url => url.includes('/sensor-summary?') ? readSummary() : response({ items: [item], timezone: 'UTC' }));
});
afterEach(() => { invalidateEvidenceViews(ctx); stopOverviewLivePoll(); vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('compact progressive Overview details', () => {
  it('renders five independent details inside initially closed History summary while pending and settled', async () => {
    const held = deferred(); readSummary = () => held.promise;
    await loadOverview(ctx);
    expect(details().map(detail => detail.querySelector('summary').textContent)).toEqual(detailNames);
    expect(details().every(detail => !detail.open && detail.tagName === 'DETAILS')).toBe(true);
    expect(details()[4].dataset.overviewDetail).toBe('coverage');
    expect(details()[4].classList.contains('overview-mean-details')).toBe(true);
    expect(history().open).toBe(false);
    expect(history().querySelectorAll('details')).toHaveLength(5);
    expect(details().flatMap(detail => [...detail.querySelectorAll('details')])).toHaveLength(0);
    expect(slot().querySelectorAll('[data-summary-metric]')).toHaveLength(2);
    expect(slot().textContent).toContain('Loading…');
    expect(slot().textContent).not.toContain('Unavailable');
    expect(slot().querySelector('[data-overview-detail="sources"]').textContent).toContain('Pi sensor source');
    await frames();
    history().open = true;
    const temperature = details()[1]; temperature.querySelector('summary').focus(); temperature.querySelector('summary').click();
    expect(temperature.open).toBe(true); expect(details()[2].open).toBe(false);
    held.resolve(response(summary())); await vi.advanceTimersByTimeAsync(0);
    expect(details().map(detail => detail.querySelector('summary').textContent)).toEqual(detailNames);
    expect(details()[1].open).toBe(true); expect(details()[2].open).toBe(false);
    expect(document.activeElement).toBe(details()[1].querySelector('summary'));
    expect(slot().querySelector('[data-summary-metric="temperature"] dd').textContent).toBe('25°C');
    expect(slot().querySelector('[data-summary-metric="temperature"]').textContent).toContain('Partial history');
    expect(slot().querySelector('[data-summary-metric="humidity"] dd').textContent).toBe('Unavailable');
    expect(details()[1].textContent).toContain('50% selected probe-time coverage');
    expect(details()[2].textContent).toContain('0 of 1 selected probes contributing');
    expect(details()[4].textContent).toContain('Probe coverage & exclusions');
    expect(details()[4].querySelectorAll('ul')).toHaveLength(2);
    expect(details()[3].querySelector('ul')).toBeNull();
    expect(details()[3].textContent).not.toContain('Probe coverage & exclusions');
    expect(details()[3].textContent).toContain('equal weight');
    expect(details()[0].textContent).toContain('24 elapsed hours');
    expect(slot().querySelectorAll('[data-summary-latest]')).toHaveLength(1);
  });

  it('retains the actual committed window and same-domain open/focus state across refresh, not new timestamps', async () => {
    await loadOverview(ctx); await frames();
    const historical = slot();
    history().open = true;
    details()[0].open = true; details()[2].open = true; details()[4].open = true;
    document.querySelector('.overview-probe-disclosure').open = true;
    document.querySelector('.overview-targets').open = true;
    const held = deferred(); readSummary = () => held.promise;
    const fleet = deferred(); ctx.deps.fetch.mockImplementation(url => url.includes('/sensor-summary?') ? readSummary() : fleet.promise);
    const refreshing = loadOverview(ctx, { background: true });
    expect(slot()).toBe(historical); expect(slot().textContent).toContain('Refreshing');
    expect(slot().querySelector('dd').textContent).toBe('25°C');
    // Focus changes made during the pending refresh are captured at publication, not request start.
    details()[4].querySelector('summary').focus();
    const refreshedItem = structuredClone(item); refreshedItem.sensors.checked_at = '2026-07-11T12:00:00Z';
    fleet.resolve(response({ items: [refreshedItem], timezone: 'UTC' })); await refreshing; await frames();
    expect(slot()).toBe(historical); expect(details()[0].open).toBe(true); expect(details()[2].open).toBe(true);
    expect(details()[4].open).toBe(true);
    expect(document.activeElement).toBe(details()[4].querySelector('summary'));
    expect(document.querySelector('.overview-probe-disclosure').open).toBe(true);
    expect(document.querySelector('.overview-targets').open).toBe(true);
    expect([...slot().querySelectorAll('time')].map(time => time.dateTime)).toEqual(['2026-07-09T12:00:00Z', '2026-07-10T12:00:00Z']);
    expect(slot().querySelector('[data-summary-latest]').textContent).toContain('Jul 11');
    held.resolve(response(summary())); await vi.advanceTimersByTimeAsync(0);
    expect(details()[2].open).toBe(true); expect(slot().textContent).not.toContain('Refreshing');
    expect(details()[4].open).toBe(true);
    expect(document.activeElement).toBe(details()[4].querySelector('summary'));
  });

  it.each([0, 1])('resumes a committed refresh when append interrupts after %i deferred paint frames', async paintFrames => {
    ctx.deps.fetch.mockImplementation(url => url.includes('/sensor-summary?') ? readSummary()
      : response({ items: url.includes('cursor=') ? [] : [item], timezone: 'UTC', next_cursor: url.includes('cursor=') ? null : 'next' }));
    await loadOverview(ctx); await frames();
    const historical = slot(), held = deferred(); readSummary = () => held.promise;
    const callbacks = new Map(); let frameId = 0;
    vi.spyOn(document.defaultView, 'requestAnimationFrame').mockImplementation(callback => {
      callbacks.set(++frameId, callback); return frameId;
    });
    vi.spyOn(document.defaultView, 'cancelAnimationFrame').mockImplementation(id => callbacks.delete(id));
    const paint = () => {
      const current = [...callbacks.entries()]; callbacks.clear();
      current.forEach(([, callback]) => callback(0));
    };
    await loadOverview(ctx, { background: true });
    Array.from({ length: paintFrames }).forEach(paint);
    expect(slot()).toBe(historical); expect(slot().dataset.summaryState).toBe('refreshing');
    await loadOverview(ctx, { append: true });
    expect(slot()).toBe(historical); expect(slot().querySelector('dd').textContent).toBe('25°C');
    paint(); paint(); await vi.advanceTimersByTimeAsync(0);
    expect(ctx.deps.fetch.mock.calls.filter(([url]) => url.includes('/sensor-summary?'))).toHaveLength(2);
    expect(slot().dataset.summaryState).toBe('refreshing'); expect(slot().getAttribute('aria-busy')).toBe('true');
    held.resolve(response(summary())); await vi.advanceTimersByTimeAsync(0);
    expect(slot().dataset.summaryState).toBe('partial'); expect(slot().getAttribute('aria-busy')).toBe('false');
    expect(slot().querySelector('[data-summary-phase]').textContent).toBe('History checked');
  });

  it.each(['refresh', 'append'])('never presents cancelled uncommitted history as unavailable during same-context %s reacquisition', async operation => {
    const oldBody = deferred(), nextBody = deferred(), fleet = deferred();
    readSummary = () => oldBody.promise;
    ctx.deps.fetch.mockImplementation(url => url.includes('/sensor-summary?') ? readSummary()
      : response({ items: [item], timezone: 'UTC', next_cursor: 'next' }));
    await loadOverview(ctx); await frames();
    const uncommitted = slot(); history().open = true; details()[4].open = true; details()[4].querySelector('summary').focus();
    readSummary = () => nextBody.promise;
    ctx.deps.fetch.mockImplementation(url => url.includes('/sensor-summary?') ? readSummary() : fleet.promise);
    const next = loadOverview(ctx, operation === 'append' ? { append: true } : { background: true });
    expect(uncommitted.querySelector('dd').textContent).toBe('Loading…');
    expect(slot().textContent).not.toContain('Unavailable'); expect(slot().getAttribute('aria-busy')).toBe('true');
    fleet.resolve(response({ items: [item], timezone: 'UTC' })); await next;
    expect(slot().querySelector('dd').textContent).toBe('Loading…'); expect(slot().textContent).not.toContain('Unavailable');
    expect(slot() === uncommitted).toBe(operation === 'append');
    expect(details()[4].open).toBe(true); expect(document.activeElement).toBe(details()[4].querySelector('summary'));
    await vi.advanceTimersByTimeAsync(16);
    expect(slot().querySelector('dd').textContent).toBe('Loading…'); expect(slot().textContent).not.toContain('Unavailable');
    await vi.advanceTimersByTimeAsync(24);
    expect(slot().querySelector('dd').textContent).toBe('Loading…'); expect(slot().textContent).not.toContain('Unavailable');
    expect(ctx.deps.fetch.mock.calls.filter(([url]) => url.includes('/sensor-summary?'))).toHaveLength(2);
    oldBody.resolve(response(summary())); await vi.advanceTimersByTimeAsync(0);
    expect(slot().querySelector('dd').textContent).toBe('Loading…');
    nextBody.resolve(response(summary())); await vi.advanceTimersByTimeAsync(0);
    expect(slot().querySelector('dd').textContent).toBe('25°C'); expect(details()[4].open).toBe(true);
  });

  it.each(['[data-evidence-original]', '[data-scoped-view="tab-trends"]'])('restores the same-domain %s action focus to its current card after refresh', async selector => {
    await loadOverview(ctx); await frames();
    const previous = document.querySelector(selector); previous.focus();
    item.camera.media.original_url = '/api/media/original/current-reference';
    await loadOverview(ctx, { background: true }); await frames();
    const current = document.querySelector(selector);
    expect(current).not.toBe(previous); expect(document.activeElement).toBe(current);
    expect(document.querySelector('[data-evidence-original]').dataset.evidenceOriginal).toBe('/api/media/original/current-reference');
    expect(slot().querySelector('dd').textContent).toBe('25°C');
  });

  it('keeps live-image focus on the replacement button without relying on its temporary image URL', () => {
    const root = document.createElement('section'); document.body.append(root);
    const markup = '<div data-overview-live-frame><button class="evidence-image-button" aria-label="Enclosure live frame"><img alt="Enclosure live frame"></button></div>';
    root.innerHTML = markup;
    const previous = root.querySelector('button'); previous.focus();
    const restore = preserveDetails(root);
    root.innerHTML = markup; restore(root);
    expect(document.activeElement).toBe(root.querySelector('button'));
    expect(document.activeElement).not.toBe(previous);
    expect(document.activeElement.getAttribute('aria-label')).toBe('Enclosure live frame');
  });

  it('preserves the same card action while replacing its selected reading and summary', async () => {
    await loadOverview(ctx); await frames();
    const action = '[data-scoped-view="tab-trends"]';
    document.querySelector(action).focus();
    item.sensors.overview.summary_key = 'b'.repeat(64);
    await loadOverview(ctx, { background: true });
    expect(document.activeElement).toBe(document.querySelector(action));
    expect(history().open).toBe(false);
    expect(slot().querySelector('dd').textContent).toBe('Loading…');
  });

  it('restores a troubleshooting action only if it is still visible', () => {
    const root = document.createElement('article');
    document.body.append(root);
    const button = document.createElement('button');
    button.dataset.overviewLiveTroubleshoot = '';
    root.append(button);
    button.focus();
    const restore = preserveDetails(root);
    const next = button.cloneNode();
    root.replaceChildren(next);
    restore(root);
    expect(document.activeElement).toBe(next);
    next.blur();
    next.hidden = true;
    restore(root);
    expect(document.activeElement).toBe(document.body);
  });

  it('leaves unrelated and removed actions unfocused rather than reviving stale card focus', () => {
    const root = document.createElement('section'); document.body.append(root);
    root.innerHTML = '<button data-scoped-view="tab-trends">Trends</button><button>Unrelated</button>';
    root.querySelector('[data-scoped-view]').focus();
    const restoreMissing = preserveDetails(root); root.innerHTML = '<button>Unrelated</button>'; restoreMissing(root);
    expect(document.activeElement).toBe(document.body);
    root.querySelector('button').focus();
    const restoreUnrelated = preserveDetails(root); root.innerHTML = '<button>New unrelated action</button>'; restoreUnrelated(root);
    expect(document.activeElement).toBe(document.body);
  });

  it('settles retained uncommitted history when the foreground fleet request fails before reacquisition', async () => {
    const held = deferred(); readSummary = () => held.promise;
    await loadOverview(ctx); await frames();
    const retainedCard = slot().closest('[data-enclosure]'); details()[4].open = true;
    ctx.deps.fetch.mockImplementation(url => url.includes('/sensor-summary?') ? readSummary() : response({}, 503));
    await loadOverview(ctx);
    expect(slot().closest('[data-enclosure]')).toBe(retainedCard);
    expect(slot().dataset.summaryState).toBe('unavailable'); expect(slot().getAttribute('aria-busy')).toBe('false');
    expect(slot().querySelector('[data-summary-message]').textContent).toContain('interrupted');
    expect(slot().querySelector('[data-summary-message]').hidden).toBe(false);
    expect(details()[4].open).toBe(true);
    held.resolve(response(summary())); await vi.advanceTimersByTimeAsync(0);
    expect(slot().querySelector('dd').textContent).toBe('Unavailable');
    expect(document.getElementById('overview-status').getAttribute('role')).toBe('alert');
  });

  it('retires a focused successful summary Retry only on blur, keeping all disclosures reachable', async () => {
    bindOverview(ctx); readSummary = () => response({}, 503);
    await loadOverview(ctx); await frames();
    const retry = slot().querySelector('[data-summary-retry]'); retry.focus();
    readSummary = () => response(summary()); retry.click(); await vi.advanceTimersByTimeAsync(0);
    expect(document.activeElement).toBe(retry); expect(retry.hidden).toBe(false);
    expect(retry.textContent).toBe('Summary updated'); expect(retry.getAttribute('aria-disabled')).toBe('true');
    history().open = true;
    details()[4].querySelector('summary').focus();
    expect(retry.hidden).toBe(true); expect(document.activeElement).toBe(details()[4].querySelector('summary'));
    expect(slot().querySelector('dd').textContent).toBe('25°C');
  });

  it('retains exact calculation instants when the requested display timezone cannot be formatted', () => {
    const data = summary(), unchanged = JSON.stringify(data);
    document.body.innerHTML = summaryMarkup(ctx, data, 'Invalid/Timezone');
    expect([...document.querySelectorAll('time')].map(time => time.textContent)).toEqual([data.window.start_at, data.window.end_at]);
    expect([...document.querySelectorAll('time')].map(time => time.dateTime)).toEqual([data.window.start_at, data.window.end_at]);
    expect(JSON.stringify(data)).toBe(unchanged);
  });

  it.each(['epoch ABA', 'tab generation', 'selection'])('starts closed with no retained result after %s changes', async change => {
    await loadOverview(ctx); await frames(); history().open = true; details().forEach(detail => { detail.open = true; });
    if (change === 'selection') item.sensors.overview.summary_key = 'b'.repeat(64);
    else {
      invalidateEvidenceViews(ctx, { scopeChanged: change !== 'tab generation' });
      if (change === 'epoch ABA') { ctx.state.activeTerrarium = 'b'; invalidateEvidenceViews(ctx); ctx.state.activeTerrarium = item.terrarium.id; }
    }
    const held = deferred(); readSummary = () => held.promise;
    await loadOverview(ctx); await frames();
    expect(history().open).toBe(false);
    expect(details().every(detail => !detail.open)).toBe(true);
    expect(slot().querySelector('dd').textContent).toBe('Loading…');
    expect(slot().textContent).not.toContain('25°C');
    held.resolve(response(summary())); await vi.advanceTimersByTimeAsync(0);
  });

  it('keeps terminal failure and Retry visible without changing all five disclosure affordances', async () => {
    bindOverview(ctx); readSummary = () => response({}, 503);
    await loadOverview(ctx); await frames();
    expect(details().every(detail => !detail.open)).toBe(true);
    expect(details().map(detail => detail.querySelector('summary').textContent)).toEqual(detailNames);
    expect(slot().querySelector('dd').textContent).toBe('Unavailable');
    expect(slot().querySelector('[data-summary-message]').hidden).toBe(false);
    expect(slot().querySelector('[data-summary-retry]').hidden).toBe(false);
    expect(slot().textContent).not.toMatch(/\/api\/|http:|private|NaN/);
  });
});

describe('Overview-only thumbnail preparation', () => {
  function preview(overview = true) {
    document.body.innerHTML = `<div id="preview-root">${mediaMarkup({ thumbnail_url: '/api/media/thumb/opaque', original_url: '/api/media/original/opaque' }, 'File modified · test time', 'Enclosure camera preview', { overview })}</div>`;
    const root = document.getElementById('preview-root'); bindEvidenceMedia(ctx, root);
    return { root, image: root.querySelector('img'), button: root.querySelector('button') };
  }
  function decoded(image, width = 128) {
    Object.defineProperties(image, { complete: { configurable: true, value: true }, naturalWidth: { configurable: true, value: width } });
  }
  it('covers a delayed preview without removing its accessible name, then uncovers loaded pixels', () => {
    const { root, image, button } = preview();
    expect(button.dataset.overviewPreviewState).toBe('loading');
    expect(button.getAttribute('aria-label')).toContain('Enclosure camera preview');
    expect(image.alt).toBe('Enclosure camera preview');
    expect(root.querySelector('[data-overview-preview-placeholder]').hidden).toBe(false);
    decoded(image); image.dispatchEvent(new Event('load'));
    expect(button.dataset.overviewPreviewState).toBe('ready');
    expect(root.querySelector('[data-overview-preview-placeholder]').hidden).toBe(true);
    expect(image.src).toContain('/thumb/opaque');
  });
  it.each([128, 0])('settles cached complete insertion including decode failure (%s px)', width => {
    const { root, image, button } = preview(); decoded(image, width); settleOverviewPreviews(root);
    expect(button.dataset.overviewPreviewState).toBe(width ? 'ready' : 'unavailable');
    expect(image.hidden).toBe(!width);
  });
  it('retains the same original action after thumbnail error and ignores detached completion', () => {
    const { root, image, button } = preview(); image.dispatchEvent(new Event('error'));
    expect(button.dataset.overviewPreviewState).toBe('unavailable');
    expect(root.querySelector('.evidence-thumbnail-error').hidden).toBe(false);
    button.click(); expect(ctx.actions.openImageLightbox).toHaveBeenCalledWith('/api/media/original/opaque', 'File modified · test time');
    root.remove(); decoded(image); image.dispatchEvent(new Event('load'));
    expect(button.dataset.overviewPreviewState).toBe('unavailable');
    expect(image.getAttribute('src')).toBe('/api/media/thumb/opaque');
    expect(ctx.deps.fetch).not.toHaveBeenCalled();
  });
  it('leaves default Timeline media unscoped with the original image/error behavior', () => {
    const { root, image, button } = preview(false);
    expect(button.hasAttribute('data-overview-preview-state')).toBe(false);
    expect(root.querySelector('[data-overview-preview-placeholder]')).toBeNull();
    expect(image.hasAttribute('data-overview-preview')).toBe(false);
    image.dispatchEvent(new Event('error')); expect(image.hidden).toBe(true);
    expect(root.querySelector('.evidence-thumbnail-error').hidden).toBe(false);
  });

  it('ignores a decoded preview whose owned frame wrapper is absent', () => {
    const image = document.createElement('img'); image.setAttribute('data-overview-preview', '');
    image.alt = 'Enclosure camera preview'; document.body.append(image); decoded(image);
    expect(settleOverviewPreview(image)).toBe(false);
    expect(image.hidden).toBe(false); expect(image.alt).toBe('Enclosure camera preview');
    expect(ctx.deps.fetch).not.toHaveBeenCalled();
  });
});
