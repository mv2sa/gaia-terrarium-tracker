import { afterEach, expect, it, vi } from 'vitest';
import { startOverviewLivePoll, stopOverviewLivePoll } from '../../public/app/features/overview/live-poll.js';

afterEach(() => {
  stopOverviewLivePoll();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it.each(['stop', 'replace', 'hide'])('does not rearm an overdue Overview tick after %s', async transition => {
  vi.useFakeTimers();
  document.body.innerHTML = '<section id="tab-overview" class="active"></section>';
  const prior = Promise.withResolvers();
  const run = vi.fn().mockReturnValueOnce(prior.promise);
  const next = vi.fn();
  const ctx = { deps: { document } };
  const options = { intervalMs: 100, isIdle: () => false, loadOverview: run };
  startOverviewLivePoll(ctx, options);
  await vi.advanceTimersByTimeAsync(100);
  expect(run).toHaveBeenCalledOnce();
  if (transition === 'replace') startOverviewLivePoll(ctx, { ...options, loadOverview: next });
  if (transition === 'stop') stopOverviewLivePoll();
  if (transition === 'hide') {
    vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
    document.dispatchEvent(new Event('visibilitychange'));
  }
  prior.resolve();
  await vi.advanceTimersByTimeAsync(0);
  expect(vi.getTimerCount()).toBe(transition === 'replace' ? 1 : 0);
  await vi.advanceTimersByTimeAsync(100);
  expect(run).toHaveBeenCalledOnce();
  expect(next).toHaveBeenCalledTimes(transition === 'replace' ? 1 : 0);
});
