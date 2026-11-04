import { afterEach, expect, it, vi } from 'vitest';
import { bindIdleReturn, isAppIdle } from '../../public/app/core/idle-return.js';

const DOCUMENT_RELOAD_IDLE_MS = 12 * 60 * 60 * 1000;
let cleanup;

afterEach(() => {
  cleanup?.();
  cleanup = null;
  document.body.innerHTML = '';
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it('ignores synthetic activity and preserves the pending reload until the blocker releases', async () => {
  vi.useFakeTimers();
  vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
  document.body.innerHTML = '<p>Unchanged page</p>';
  const originalBody = document.body.innerHTML;
  const fetch = vi.spyOn(globalThis, 'fetch');
  let blocked = true;
  const ctx = { state: { reloadBlockers: new Set([() => blocked]) }, deps: {} };
  const reload = vi.fn();
  cleanup = bindIdleReturn(ctx, { reload });

  await vi.advanceTimersByTimeAsync(DOCUMENT_RELOAD_IDLE_MS + 1);
  expect(isAppIdle(Date.now, DOCUMENT_RELOAD_IDLE_MS)).toBe(true);
  window.dispatchEvent(new Event('focus'));
  await vi.advanceTimersByTimeAsync(1000);
  expect(reload).not.toHaveBeenCalled();

  // jsdom-generated events are untrusted; they must not reset activity or cancel the retry.
  document.dispatchEvent(new Event('input', { bubbles: true }));
  expect(isAppIdle(Date.now, DOCUMENT_RELOAD_IDLE_MS)).toBe(true);
  expect(document.body.innerHTML).toBe(originalBody);
  expect(fetch).not.toHaveBeenCalled();

  blocked = false;
  await vi.advanceTimersByTimeAsync(1000);
  expect(reload).toHaveBeenCalledOnce();
  expect(fetch).not.toHaveBeenCalled();
});
