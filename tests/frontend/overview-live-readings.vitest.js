import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { bindOverview, loadOverview } from '../../public/app/features/overview/index.js';
import { startOverviewLivePoll, stopOverviewLivePoll } from '../../public/app/features/overview/live-poll.js';
import * as tabUrlController from '../../public/app/features/core/tab-url-controller.js';
import { deferred, enclosure, evidenceFixture, response, stamp } from './evidence-fixture.js';

describe('P1 Issue #747: Live probe readings frontend suite', () => {
  let ctx;

  beforeEach(() => {
    vi.useFakeTimers();
    ctx = evidenceFixture();
    // Load navigation banner + overview tab + timeline tab (after evidenceFixture which overwrites body)
    document.body.innerHTML =
      readFileSync('public/html/04-banners-sidebar-nav.html', 'utf8') +
      readFileSync('public/html/06-tab-report.html', 'utf8') +
      readFileSync('public/html/07-tab-observations-uploads.html', 'utf8');

    tabUrlController.init(ctx);
    ctx.deps.loadOverview = () => loadOverview(ctx);
    ctx.actions.startOverviewLivePoll = () => startOverviewLivePoll(ctx);
    ctx.actions.stopOverviewLivePoll = () => stopOverviewLivePoll();
  });

  afterEach(() => {
    stopOverviewLivePoll();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  const page = (items, next_cursor = null) => ({
    scope: 'installation',
    checked_at: stamp,
    timezone: 'UTC',
    items,
    next_cursor
  });

  const overviewFetchCalls = () =>
    ctx.deps.fetch.mock.calls.filter(c => String(c[0]).includes('/api/overview'));

  it.each(['failure', 'timeout'])('keeps the last grid with a warning and removes live claims after a later page %s', async failure => {
    const first = enclosure('first');
    first.sensors.live_basis = 'live';
    const last = enclosure('last');
    const firstPage = () => response(page([first], 'next'));
    const lastPage = () => response(page([last]));
    ctx.deps.fetch.mockResolvedValueOnce(firstPage()).mockResolvedValueOnce(lastPage());
    await loadOverview(ctx);
    await loadOverview(ctx, { append: true });
    const grid = document.getElementById('overview-grid');
    const status = document.getElementById('overview-status');
    const retry = document.querySelector('[data-overview-refresh]');
    expect(grid.textContent).toContain('Live probe');
    for (let attempt = 0; attempt < 2; attempt++) {
      ctx.deps.fetch.mockResolvedValueOnce(response(page([enclosure('replacement')], 'retry-cursor')))
        .mockImplementationOnce(() => failure === 'failure' ? response({}, 503) : new Promise(() => {}));
      const checking = loadOverview(ctx, { background: true });
      await vi.advanceTimersByTimeAsync(120001);
      await checking;
      expect(status.getAttribute('role')).toBe('alert');
      expect(status.textContent).toMatch(/previous readings/i);
      expect(retry.hidden).toBe(false);
      expect(grid.textContent).not.toContain('Live probe');
      expect(grid.textContent).toContain('Last probe reading');
      expect([...grid.querySelectorAll('[data-enclosure]')].map(card => card.dataset.enclosure)).toEqual(['first', 'last']);
    }
    ctx.deps.fetch.mockResolvedValueOnce(firstPage()).mockResolvedValueOnce(lastPage());
    await loadOverview(ctx);
    expect(status.getAttribute('role')).toBe('status');
    expect(retry.hidden).toBe(true);
    expect(grid.textContent).toContain('Live probe');
  });

  it('allows eight four-second pages and still bounds a stalled refresh', async () => {
    const fixtures = Array.from({ length: 8 }, (_, i) => page([enclosure(`card-${i}`)], i < 7 ? `cursor-${i}` : null));
    for (const [i, data] of fixtures.entries()) {
      ctx.deps.fetch.mockResolvedValueOnce(response(data));
      await loadOverview(ctx, { append: i !== 0 });
    }
    const replies = fixtures.map(() => deferred());
    for (const reply of replies) ctx.deps.fetch.mockReturnValueOnce(reply.promise);
    const firstCard = document.querySelector('[data-enclosure]');
    const pending = loadOverview(ctx, { background: true });
    for (const [index, reply] of replies.entries()) {
      await vi.advanceTimersByTimeAsync(4000);
      expect(document.querySelector('[data-enclosure]')).toBe(firstCard);
      reply.resolve(response(fixtures[index]));
    }
    await pending;
    expect(document.querySelector('[data-enclosure]')).not.toBe(firstCard);
    expect(document.querySelectorAll('[data-enclosure]')).toHaveLength(8);
    ctx.deps.fetch.mockImplementationOnce(() => new Promise(() => {}));
    const stalled = loadOverview(ctx, { background: true });
    await vi.advanceTimersByTimeAsync(120001);
    await stalled;
    expect(document.getElementById('overview-status').getAttribute('role')).toBe('alert');
  });

  describe('status copy rendering for all four live_basis states', () => {
    it.each([
      ['live', 'Live probe · Jul 10, 12:00 PM UTC'],
      ['cycling', 'Sensor cycling · last reading Jul 10, 12:00 PM UTC'],
      ['logged', 'Last probe reading · Jul 10, 12:00 PM UTC'],
      ['offline', 'Sensors offline · last reading Jul 10, 12:00 PM UTC']
    ])('renders %s status copy correctly: "%s"', async (liveBasis, expectedText) => {
      const item = enclosure('test-enclosure');
      item.sensors.live_basis = liveBasis;
      item.sensors.probes[0].observed_at = '2026-07-10T12:00:00Z';
      item.sensors.probes[0].live_basis = liveBasis;

      ctx.deps.fetch.mockResolvedValue(response(page([item])));
      await loadOverview(ctx);

      const probeEl = document.querySelector('.overview-probe');
      expect(probeEl).not.toBeNull();
      expect(probeEl.querySelector('.overview-readings')).not.toBeNull();
      const meta = probeEl.querySelector('p.evidence-meta');
      expect(meta.textContent).toBe(expectedText);
    });

    it.each(['cycling', 'live'])('never labels an empty probe as %s even with a shared clock', async mode => {
      const item = enclosure('test-enclosure');
      item.sensors.live_basis = mode;
      Object.assign(item.sensors.probes[0], { temperature_c: null, humidity_pct: null, live_basis: mode, freshness: 'fresh', observed_at: stamp });
      ctx.deps.fetch.mockResolvedValue(response(page([item]))); await loadOverview(ctx);
      expect(document.querySelector('.overview-probe p.evidence-meta').textContent).toBe('Sensors offline · last reading Time not recorded');
    });

    it('renders offline with invalid/missing timestamp correctly', async () => {
      const item = enclosure('test-enclosure');
      item.sensors.live_basis = 'offline';
      item.sensors.probes[0].observed_at = null;
      item.sensors.probes[0].live_basis = 'offline';

      ctx.deps.fetch.mockResolvedValue(response(page([item])));
      await loadOverview(ctx);

      const probeEl = document.querySelector('.overview-probe');
      const meta = probeEl.querySelector('p.evidence-meta');
      expect(meta.textContent).toBe('Sensors offline · last reading Time not recorded');
    });

    it('keeps latest source status in All probes, never under historical mean labels', async () => {
      const item = enclosure('mean-enclosure');
      item.sensors.live_basis = 'live';
      item.sensors.observed_at = '2026-07-10T12:00:00Z';
      item.sensors.overview = {
        mode: 'mean',
        status: 'available',
        mean: {
          temperature_c: 24.5,
          humidity_pct: 65,
          temperature: { count: 2, expected: 2, min: 24, max: 25 },
          humidity: { count: 2, expected: 2, min: 60, max: 70 }
        }
      };

      ctx.deps.fetch.mockResolvedValue(response(page([item])));
      await loadOverview(ctx);

      const section = document.querySelector('.overview-sensors');
      expect(section.textContent).toContain('Live probe · Jul 10, 12:00 PM UTC');
      expect(section.querySelector('.overview-mean-metric')).not.toBeNull();
      const historical = section.querySelector('[data-overview-summary]');
      expect(historical.textContent).toContain('24 hrs Temperature Mean');
      expect(historical.textContent).toContain('24 hrs Humidity Mean');
      expect(historical.textContent).toContain('24-hour summary unavailable');
      expect(historical.textContent).not.toMatch(/Live probe|24.5|65%/);
    });
  });

  describe('60-second live polling timer start and stop', () => {
    it('starts polling on 60-second intervals and stops when requested', async () => {
      const item = enclosure();
      ctx.deps.fetch.mockResolvedValue(response(page([item])));

      // Initial load
      await loadOverview(ctx);
      expect(overviewFetchCalls()).toHaveLength(1);

      // Start poll
      startOverviewLivePoll(ctx, { intervalMs: 60000 });

      // Advance 59s: no new fetch yet
      await vi.advanceTimersByTimeAsync(59000);
      expect(overviewFetchCalls()).toHaveLength(1);

      // Advance 1s (total 60s): background poll fires
      await vi.advanceTimersByTimeAsync(1000);
      expect(overviewFetchCalls()).toHaveLength(2);

      // Stop polling
      stopOverviewLivePoll();

      // Advance another 120s: no further fetches
      await vi.advanceTimersByTimeAsync(120000);
      expect(overviewFetchCalls()).toHaveLength(2);
    });

    it('wires startOverviewLivePoll from bindOverview when overview tab is active', async () => {
      ctx.deps.fetch.mockResolvedValue(response(page([enclosure()])));
      bindOverview(ctx);

      // Advance 60s: poll timer scheduled from bindOverview should fire
      await vi.advanceTimersByTimeAsync(60000);
      expect(overviewFetchCalls()).toHaveLength(1);
    });
  });

  describe('tab switch and visibility pause / resume', () => {
    it('stops polling when leaving the Overview tab and restarts when returning', async () => {
      const item = enclosure();
      ctx.deps.fetch.mockResolvedValue(response(page([item])));

      await loadOverview(ctx);
      startOverviewLivePoll(ctx, { intervalMs: 60000 });

      expect(overviewFetchCalls()).toHaveLength(1);

      // Switch to Timeline tab
      tabUrlController.switchTab('tab-timeline');

      // Advance 120s: no overview fetch should happen while on timeline tab
      await vi.advanceTimersByTimeAsync(120000);
      expect(overviewFetchCalls()).toHaveLength(1);

      // Switch back to Overview tab
      tabUrlController.switchTab('tab-overview');

      // 60s later on overview tab: poll fires
      await vi.advanceTimersByTimeAsync(60000);
      expect(overviewFetchCalls()).toHaveLength(3); // switchTab loads overview + 60s poll loads overview
    });

    it('pauses when document is not visible and resumes immediately on foreground', async () => {
      const item = enclosure();
      ctx.deps.fetch.mockResolvedValue(response(page([item])));

      await loadOverview(ctx);
      startOverviewLivePoll(ctx, { intervalMs: 60000 });
      expect(overviewFetchCalls()).toHaveLength(1);

      // Simulate document becoming hidden
      vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
      vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
      document.dispatchEvent(new Event('visibilitychange'));

      // Advance 180s in background: timer should not trigger fetches while hidden
      await vi.advanceTimersByTimeAsync(180000);
      expect(overviewFetchCalls()).toHaveLength(1);

      // Return to foreground
      vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
      vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
      document.dispatchEvent(new Event('visibilitychange'));

      // Resumed on foreground: immediately triggers a fetch
      await vi.waitFor(() => expect(overviewFetchCalls()).toHaveLength(2));

      // Continues periodic polling
      await vi.advanceTimersByTimeAsync(60000);
      expect(overviewFetchCalls()).toHaveLength(3);
    });

    it('pauses periodic poll when user is idle per idle-return integration', async () => {
      const item = enclosure();
      ctx.deps.fetch.mockResolvedValue(response(page([item])));

      let isIdle = true;
      startOverviewLivePoll(ctx, { intervalMs: 60000, isIdle: () => isIdle });

      // Advance 60s while idle: no fetch driven
      await vi.advanceTimersByTimeAsync(60000);
      expect(overviewFetchCalls()).toHaveLength(0);

      // User becomes active
      isIdle = false;
      await vi.advanceTimersByTimeAsync(60000);
      expect(overviewFetchCalls()).toHaveLength(1);
    });
  });

  describe('generation guard: late responses ignored', () => {
    it('discards late background response when newer load has already rendered', async () => {
      const slowDef = deferred();
      const fastDef = deferred();

      // Call 1 (slow response from earlier poll)
      ctx.deps.fetch.mockReturnValueOnce(slowDef.promise);
      const slowLoad = loadOverview(ctx, { background: true });

      // Call 2 (user refresh or newer foreground render)
      ctx.deps.fetch.mockReturnValueOnce(fastDef.promise);
      const fastLoad = loadOverview(ctx);

      const fastItem = enclosure('fast-enclosure');
      fastItem.terrarium.name = 'Fresh Generation Enclosure';
      fastDef.resolve(response(page([fastItem])));
      await fastLoad;

      expect(document.querySelector('.overview-card h3').textContent).toBe('Fresh Generation Enclosure');

      // Now earlier Call 1 finally resolves
      const slowItem = enclosure('stale-enclosure');
      slowItem.terrarium.name = 'Old Generation Enclosure';
      slowDef.resolve(response(page([slowItem])));
      await slowLoad;

      // Late response MUST NOT overwrite newer render!
      expect(document.querySelector('.overview-card h3').textContent).toBe('Fresh Generation Enclosure');
      expect(document.querySelector('[data-enclosure="stale-enclosure"]')).toBeNull();
    });
  });

  describe('aria-live="polite" announcements on change only without stealing focus', () => {
    it('announces a probe aging out of live status even when a sibling keeps the channel live', async () => {
      const current = enclosure('mixed-ages');
      current.sensors.live_basis = 'live';
      const first = { ...current.sensors.probes[0], series_id: 'a', live_basis: 'live', freshness: 'fresh' };
      current.sensors.probes = [first, { ...first, label: 'Other probe', series_id: 'b' }];
      ctx.deps.fetch.mockResolvedValueOnce(response(page([current])));
      await loadOverview(ctx);
      const status = document.getElementById('overview-status');
      const heading = document.getElementById('tab-overview-heading');
      heading.focus();
      const aged = structuredClone(current);
      aged.sensors.probes[0].live_basis = 'logged';
      ctx.deps.fetch.mockResolvedValueOnce(response(page([aged])));
      await loadOverview(ctx, { background: true });
      expect(status.textContent).toBe('Sensor readings updated.');
      expect(document.activeElement).toBe(heading);
    });

    it('does not announce when sensor readings/status are identical, announces when changed, without stealing focus', async () => {
      const statusEl = document.getElementById('overview-status');
      expect(statusEl.getAttribute('aria-live')).toBe('polite');

      const initialItem = enclosure('habitat-1');
      initialItem.sensors.live_basis = 'live';
      initialItem.sensors.probes[0].temperature_c = 28;

      ctx.deps.fetch.mockResolvedValue(response(page([initialItem])));

      // Initial load
      await loadOverview(ctx);
      expect(statusEl.textContent).toBe('Enclosures loaded.');

      // Focus heading
      const heading = document.getElementById('tab-overview-heading');
      heading.focus();
      expect(document.activeElement).toBe(heading);

      // Poll tick 1: identical data
      ctx.deps.fetch.mockResolvedValue(response(page([initialItem])));
      await loadOverview(ctx, { background: true });

      // Status text should NOT change; focus must NOT be stolen
      expect(statusEl.textContent).toBe('Enclosures loaded.');
      expect(document.activeElement).toBe(heading);

      // Poll tick 2: temperature changed from 28 to 29
      const updatedItem = enclosure('habitat-1');
      updatedItem.sensors.live_basis = 'live';
      updatedItem.sensors.probes[0].temperature_c = 29;

      ctx.deps.fetch.mockResolvedValue(response(page([updatedItem])));
      await loadOverview(ctx, { background: true });

      // Status text SHOULD announce update
      expect(statusEl.textContent).toBe('Sensor readings updated.');
      // Focus must STILL not be stolen
      expect(document.activeElement).toBe(heading);

      // Poll tick 3: live_basis changed from live to cycling
      const cyclingItem = enclosure('habitat-1');
      cyclingItem.sensors.live_basis = 'cycling';
      cyclingItem.sensors.probes[0].temperature_c = 29;

      ctx.deps.fetch.mockResolvedValue(response(page([cyclingItem])));
      await loadOverview(ctx, { background: true });

      expect(statusEl.textContent).toBe('Sensor readings updated.');
      expect(document.activeElement).toBe(heading);
    });
  });
});
