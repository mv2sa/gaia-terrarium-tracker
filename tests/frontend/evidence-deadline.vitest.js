import { afterEach, expect, it, vi } from 'vitest';
import { evidenceFixture, response, timelinePage, cameraEvent, enclosure, deferred } from './evidence-fixture.js';
import { loadTimeline, bindTimeline } from '../../public/app/features/timeline/index.js';
import { loadOverview, bindOverview } from '../../public/app/features/overview/index.js';
import { invalidateEvidenceViews } from '../../public/app/features/evidence/paging.js';

afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

for (const kind of ['timeline', 'overview']) {
  for (const stalled of ['fetch', 'body']) {
    it(`${kind} bounds stalled ${stalled} and ignores its late completion even when abort is ignored`, async () => {
      vi.useFakeTimers();
      const ctx = evidenceFixture(); const late = deferred();
      const data = kind === 'timeline' ? timelinePage([cameraEvent('late')]) : { items: [enclosure('late')] };
      ctx.deps.fetch.mockReturnValue(stalled === 'fetch' ? late.promise : Promise.resolve({ ok: true, status: 200, json: () => late.promise }));
      const load = kind === 'timeline' ? loadTimeline : loadOverview;
      const operation = load(ctx);
      await vi.advanceTimersByTimeAsync(0);
      const signal = ctx.deps.fetch.mock.calls[0][1].signal;
      await vi.advanceTimersByTimeAsync(30000);
      await operation;
      expect(signal.aborted).toBe(true);
      expect(document.querySelector(`[data-${kind}-refresh]`).hidden).toBe(false);
      expect(document.getElementById(`${kind}-status`).textContent).toContain('could not finish loading');
      expect(document.getElementById(kind === 'timeline' ? 'timeline-list' : 'overview-grid')
        .querySelector('.chart-state-spinner')).toBeNull();
      expect(ctx.state.activeTerrarium).toBe('arbitrary-a');
      expect(ctx.state.selectedDate).toBe('2026-07-10');
      expect(ctx.state.timelineTypes).toEqual(['camera', 'upload', 'note']);
      late.resolve(stalled === 'fetch' ? response(data) : data);
      await vi.advanceTimersByTimeAsync(0);
      expect(document.querySelector('[data-event-id="late"], [data-enclosure="late"]')).toBeNull();
      expect(vi.getTimerCount()).toBe(0);
    });
  }
}

it('a stalled poll body shares the original deadline rather than receiving another thirty seconds', async () => {
  vi.useFakeTimers(); const ctx = evidenceFixture(); const body = deferred();
  ctx.deps.fetch.mockResolvedValueOnce(response({ code: 'TIMELINE_PREPARING' }, 202, '10'))
    .mockResolvedValueOnce({ status: 200, ok: true, json: () => body.promise });
  await loadTimeline(ctx, { refresh: true });
  await vi.advanceTimersByTimeAsync(10000);
  expect(ctx.deps.fetch).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(20000);
  expect(ctx.deps.fetch.mock.calls[1][1].signal.aborted).toBe(true);
  expect(document.querySelector('[data-timeline-refresh]').hidden).toBe(false);
  body.resolve(timelinePage([cameraEvent('late')])); await vi.advanceTimersByTimeAsync(0);
  expect(document.querySelector('.timeline-entry')).toBeNull();
  expect(ctx.deps.fetch.mock.calls.filter(([url]) => url.includes('refresh=true'))).toHaveLength(1);
});

it('a stalled poll fetch times out and a new successful request is not overwritten by its late failure', async () => {
  vi.useFakeTimers(); const ctx = evidenceFixture(); const fetchResult = deferred();
  ctx.deps.fetch.mockResolvedValueOnce(response({ code: 'TIMELINE_PREPARING' }, 202, '1'))
    .mockReturnValueOnce(fetchResult.promise).mockResolvedValueOnce(response(timelinePage([cameraEvent('current')])));
  await loadTimeline(ctx);
  await vi.advanceTimersByTimeAsync(30000);
  expect(ctx.deps.fetch.mock.calls[1][1].signal.aborted).toBe(true);
  expect(document.querySelector('[data-timeline-refresh]').hidden).toBe(false);
  await loadTimeline(ctx);
  fetchResult.resolve(response({}, 503));
  await vi.advanceTimersByTimeAsync(0);
  expect(document.querySelector('[data-event-id="current"]')).not.toBeNull();
  expect(document.getElementById('timeline-status').textContent).toBe('Timeline loaded.');
  expect(vi.getTimerCount()).toBe(0);
});

it('an overdue poll callback refuses to start a request before the delayed deadline callback runs', async () => {
  vi.useFakeTimers(); const ctx = evidenceFixture(); const callbacks = [];
  const realTimer = globalThis.setTimeout;
  vi.spyOn(globalThis, 'setTimeout').mockImplementation((callback, delay, ...args) => {
    callbacks.push({ callback, delay }); return realTimer(callback, delay, ...args);
  });
  ctx.deps.fetch.mockResolvedValue(response({ code: 'TIMELINE_PREPARING' }, 202, '1'));
  await loadTimeline(ctx);
  const poll = callbacks.find(entry => entry.delay === 1000);
  vi.setSystemTime(Date.now() + 31000);
  poll.callback();
  await Promise.resolve();
  expect(ctx.deps.fetch).toHaveBeenCalledOnce();
  expect(document.querySelector('[data-timeline-refresh]').hidden).toBe(false);
  expect(vi.getTimerCount()).toBe(0);
});

for (const exit of ['scope', 'filter', 'unmount']) {
  it(`clears the deadline and fences abort-ignoring completion on ${exit}`, async () => {
    vi.useFakeTimers(); const ctx = evidenceFixture(); const late = deferred();
    ctx.deps.fetch.mockReturnValueOnce(late.promise).mockResolvedValue(response(timelinePage()));
    bindTimeline(ctx); const operation = loadTimeline(ctx);
    if (exit === 'scope') { invalidateEvidenceViews(ctx); ctx.state.selectedDate = '2026-07-11'; }
    if (exit === 'filter') document.querySelector('[data-timeline-type="camera"]').click();
    if (exit === 'unmount') document.getElementById('timeline-list').remove();
    await vi.advanceTimersByTimeAsync(0); await operation;
    expect(vi.getTimerCount()).toBe(0);
    late.resolve(response(timelinePage([cameraEvent('late')])));
    await vi.advanceTimersByTimeAsync(31000);
    expect(document.querySelector('[data-event-id="late"]')).toBeNull();
    expect(document.getElementById('timeline-status').textContent).not.toContain('could not finish');
  });
}

for (const kind of ['overview', 'timeline', 'overview-card']) {
  it(`focused ${kind} Retry moves to a stable heading through pending, success and repeated failure`, async () => {
    const ctx = evidenceFixture(); const overview = kind.startsWith('overview');
    const load = overview ? loadOverview : loadTimeline;
    (overview ? bindOverview : bindTimeline)(ctx);
    const good = overview ? { items: [enclosure()] } : timelinePage([cameraEvent()]);
    const partial = enclosure(); partial.camera.status = 'unavailable';
    ctx.deps.fetch.mockResolvedValueOnce(kind === 'overview-card' ? response({ items: [partial] }) : response({}, 503));
    await load(ctx);
    const retry = document.querySelector(kind === 'overview-card' ? '[data-overview-source-retry]' : `[data-${kind}-refresh]`);
    const pending = deferred(); ctx.deps.fetch.mockReturnValueOnce(pending.promise);
    retry.focus(); retry.click();
    const view = overview ? 'overview' : 'timeline';
    const heading = document.getElementById(`tab-${view}-heading`);
    expect(document.activeElement).toBe(heading);
    pending.resolve(response(good));
    await vi.waitFor(() => expect(ctx.state[`${view}View`].busy).toBe(false));
    expect(document.activeElement).toBe(heading);
    expect(document.querySelector(`[data-${view}-refresh]`).hidden).toBe(true);
    ctx.deps.fetch.mockResolvedValue(response({}, 503)); await load(ctx);
    const globalRetry = document.querySelector(`[data-${view}-refresh]`);
    globalRetry.focus(); globalRetry.click();
    await vi.waitFor(() => expect(ctx.state[`${view}View`].busy).toBe(false));
    expect(document.activeElement).toBe(heading);
    expect(globalRetry.hidden).toBe(false);
  });
}

it('automatic loads and source toggles never steal focus to a recovery heading', async () => {
  const ctx = evidenceFixture(); bindTimeline(ctx);
  ctx.deps.fetch.mockResolvedValue(response(timelinePage()));
  const toggle = document.querySelector('[data-timeline-type="camera"]'); toggle.focus();
  await loadTimeline(ctx); expect(document.activeElement).toBe(toggle);
  toggle.click(); await vi.waitFor(() => expect(ctx.state.timelineView.busy).toBe(false));
  expect(document.activeElement).toBe(toggle);
});
