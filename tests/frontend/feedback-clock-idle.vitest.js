import { afterEach, expect, it, vi } from 'vitest';
import { localClock, clockOptions } from '../../public/app/domain/display-clock.js';
import { bindClockPreference, clockFormat } from '../../public/app/core/clock-preference.js';
import { bindIdleReturn, isAppIdle, reloadBlocked, withoutDate, releaseFieldDrafts } from '../../public/app/core/idle-return.js';
import { registerUnloadGuard } from '../../public/app/core/unload-guard.js';
import { evidenceCaption } from '../../public/app/features/evidence/caption.js';
import { photoCaption } from '../../public/app/domain/photo-caption.js';
import { installScopedFetch } from '../../public/app/core/browser-compatibility.js';

let cleanup;
const DOCUMENT_RELOAD_IDLE_MS = 12 * 60 * 60 * 1000;
afterEach(() => {
  cleanup?.();
  cleanup = null;
  registerUnloadGuard('feature-guard', () => false);
  registerUnloadGuard('test-report-operation', () => false);
  localStorage.clear();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it.each([['00:00:00', '12:00:00 AM'], ['12:00:09', '12:00:09 PM'], ['23:59:59', '11:59:59 PM'], ['01:30', '1:30 AM']])('formats clock %s without creating an instant', (input, output) => {
  expect(localClock(input)).toBe(output);
  expect(localClock(input, '24')).toBe(input);
  expect(clockOptions('24')).toEqual({ hourCycle: 'h23' });
  const item = { type: 'camera', date: '2026-11-01', time: { at: null, precision: 'local_clock', localTime: input } };
  document.body.innerHTML = evidenceCaption(item, 'America/Los_Angeles').html;
  expect(document.querySelector('time').textContent).toBe(output);
  expect(document.querySelector('time').getAttribute('datetime')).toBe(`2026-11-01T${input}`);
  expect(document.querySelector('.photo-caption > p').textContent).toBe('Camera local time');
  expect(document.querySelector('details').open).toBe(false);
  expect(document.querySelector('details').textContent).toContain('Timezone not recorded');
  expect(document.querySelector('details').textContent).toContain('UTC offset not recorded');
});

it('saves only browser display preference, defaults to 12h, and preserves unzoned source clocks', () => {
  document.body.innerHTML = '<select id="clock-format"><option value="12">12</option><option value="24">24</option></select><p id="clock-format-status"></p>';
  bindClockPreference(); bindClockPreference();
  expect(clockFormat()).toBe('12');
  const control = document.querySelector('select');
  control.value = '24'; control.dispatchEvent(new Event('change'));
  expect(clockFormat()).toBe('24');
  expect(document.querySelector('p').textContent).toContain('saved');
  const result = photoCaption({ capturedAt: '2026-03-08T02:30:09' }, { locale: 'en-US', timeZone: 'America/Los_Angeles', format: '24' });
  expect(result.accessible).toContain('02:30:09');
  expect(result.accessible).toContain('timezone not recorded');
  expect(result.html).toContain('datetime="2026-03-08T02:30:09"');
  expect(localClock('invalid')).toBe('invalid');
});

it('handles inaccessible browser storage without falsely claiming persistence', () => {
  document.body.innerHTML = '<select id="clock-format"><option value="12">12</option><option value="24">24</option></select><p id="clock-format-status"></p>';
  vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw Error(); });
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw Error(); });
  bindClockPreference();
  document.querySelector('select').dispatchEvent(new Event('change'));
  expect(clockFormat()).toBe('12');
  expect(document.querySelector('p').textContent).toContain('could not save');
});

it('removes only date, retaining query spelling, repeats and hash', () => {
  expect(withoutDate('https://example/?x=a%20b&date=old&types=&x=2&%64ate=older#photo?date=keep')).toBe('https://example/?x=a%20b&types=&x=2#photo?date=keep');
  expect(withoutDate('/?date=x#hash')).toBe('/#hash');
  expect(withoutDate('/#hash')).toBe('/#hash');
  expect(withoutDate('/?%=keep&date=x')).toBe('/?%=keep');
});

function idleFixture({ rendered = () => true } = {}) {
  vi.useFakeTimers();
  document.body.innerHTML = '';
  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
  const ctx = { state: {}, deps: {} };
  const reload = vi.fn();
  cleanup = bindIdleReturn(ctx, { reload, rendered });
  return { ctx, reload, hidden };
}

it('does not reload in background or at exactly twelve hours; reloads once on return after the boundary', async () => {
  const { reload, hidden } = idleFixture();
  hidden.mockReturnValue(true);
  await vi.advanceTimersByTimeAsync(DOCUMENT_RELOAD_IDLE_MS);
  window.dispatchEvent(new Event('focus'));
  expect(reload).not.toHaveBeenCalled();
  hidden.mockReturnValue(false);
  window.dispatchEvent(new Event('focus'));
  await vi.advanceTimersByTimeAsync(1000);
  expect(reload).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  window.dispatchEvent(new Event('focus'));
  await vi.advanceTimersByTimeAsync(1000);
  expect(reload).toHaveBeenCalledOnce();
  window.dispatchEvent(new Event('pageshow'));
  await vi.advanceTimersByTimeAsync(5000);
  expect(reload).toHaveBeenCalledOnce();
});

it('keeps the default application poll-idle threshold at four hours, independently of document reload', async () => {
  const { reload } = idleFixture();
  await vi.advanceTimersByTimeAsync(4 * 60 * 60 * 1000);
  expect(isAppIdle(Date.now)).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  expect(isAppIdle(Date.now)).toBe(true);
  expect(isAppIdle(Date.now, 5 * 60 * 1000)).toBe(true);
  expect(reload).not.toHaveBeenCalled();
});

it('forces refresh immediately on refocus after >12h idle when clean', async () => {
  const { reload } = idleFixture();
  await vi.advanceTimersByTimeAsync(DOCUMENT_RELOAD_IDLE_MS + 1);
  window.dispatchEvent(new Event('focus'));
  expect(reload).toHaveBeenCalledOnce();
});

it('silently defers independent drafts, dialogs and writes, suspends hidden checks, then safely resumes', async () => {
  const { ctx, reload } = idleFixture();
  const fetch = vi.spyOn(globalThis, 'fetch');
  ctx.state.caretakerDrafts = new Map([['enclosure:2026-01-01', 'Private draft']]);
  document.body.insertAdjacentHTML('beforeend', '<div role="dialog"></div>');
  const unchanged = document.body.innerHTML;
  await vi.advanceTimersByTimeAsync(DOCUMENT_RELOAD_IDLE_MS + 1);
  window.dispatchEvent(new Event('focus'));
  await vi.advanceTimersByTimeAsync(5000);
  expect(document.body.innerHTML).toBe(unchanged);
  expect([...ctx.state.caretakerDrafts]).toEqual([['enclosure:2026-01-01', 'Private draft']]);
  expect(fetch).not.toHaveBeenCalled();
  expect(reload).not.toHaveBeenCalled();
  ctx.state.caretakerDrafts.clear();
  await vi.advanceTimersByTimeAsync(1000);
  expect(reload).not.toHaveBeenCalled();
  ctx.state.pendingBrowserWrites = 1;
  document.querySelector('[role="dialog"]').hidden = true;
  document.body.insertAdjacentHTML('beforeend', '<div hidden><div role="dialog">Closed parent</div></div>');
  await vi.advanceTimersByTimeAsync(1000);
  expect(reload).not.toHaveBeenCalled();
  vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
  document.dispatchEvent(new Event('visibilitychange'));
  ctx.state.pendingBrowserWrites = 0;
  await vi.advanceTimersByTimeAsync(5000);
  expect(reload).not.toHaveBeenCalled();
  vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
  document.dispatchEvent(new Event('visibilitychange'));
  await vi.advanceTimersByTimeAsync(1000);
  expect(reload).toHaveBeenCalledOnce();
  expect(fetch).not.toHaveBeenCalled();
});

it('protects untracked text drafts and existing feature unload guards, including failed saves', async () => {
  const { ctx, reload } = idleFixture();
  document.body.insertAdjacentHTML('beforeend', '<form data-draft-policy="fields"><textarea>Saved</textarea></form>');
  const input = document.querySelector('textarea');
  input.focus(); input.value = 'Draft'; input.dispatchEvent(new Event('input', { bubbles: true }));
  await vi.advanceTimersByTimeAsync(DOCUMENT_RELOAD_IDLE_MS + 1);
  window.dispatchEvent(new Event('focus'));
  await vi.advanceTimersByTimeAsync(1000);
  expect(reload).not.toHaveBeenCalled();
  document.querySelector('form').reset();
  registerUnloadGuard('feature-guard', () => true);
  expect(reloadBlocked(ctx)).toBe(true);
  registerUnloadGuard('feature-guard', () => false);
  await vi.advanceTimersByTimeAsync(1000);
  expect(reload).toHaveBeenCalledOnce();
});

it('protects settings live monitor mode via settings-unsaved and maintains operation guard even when modal closed', async () => {
  const { ctx, reload } = idleFixture();
  document.body.insertAdjacentHTML('beforeend', '<form id="live-monitor-mode-form" data-draft-policy="semantic"><input type="checkbox" id="live-monitor-mode-toggle"></form><div id="overview-data-report-modal"><select id="timeframe"><option value="30">30</option><option value="7">7</option></select></div>');

  const toggle = document.getElementById('live-monitor-mode-toggle');
  toggle.focus();
  toggle.checked = true;
  toggle.dispatchEvent(new Event('change', { bubbles: true }));

  // live-monitor-mode-form is excluded from generic drafts; reloadBlocked checks ctx.deps.anySettingsFormDirty
  expect(reloadBlocked(ctx)).toBe(false);

  // Settings dirty tracking reports unsaved change
  ctx.deps.anySettingsFormDirty = () => true;
  expect(reloadBlocked(ctx)).toBe(true);

  // Simulate in-flight or failed write
  ctx.state.pendingSettingsWrites = new Set(['liveMonitorMode']);
  expect(reloadBlocked(ctx)).toBe(true);
  await vi.advanceTimersByTimeAsync(DOCUMENT_RELOAD_IDLE_MS + 1);
  window.dispatchEvent(new Event('focus'));
  await vi.advanceTimersByTimeAsync(1000);
  expect(reload).not.toHaveBeenCalled();

  // Clearing the settings draft cannot bypass its independent in-flight write.
  ctx.deps.anySettingsFormDirty = () => false;
  expect(reloadBlocked(ctx)).toBe(true);
  await vi.advanceTimersByTimeAsync(1000);
  expect(reload).not.toHaveBeenCalled();

  // In-flight operation guard (using dedicated test guard to avoid polluting singleton registry)
  registerUnloadGuard('test-report-operation', () => Boolean(ctx.state.dataReportGenerating));
  ctx.state.dataReportGenerating = true;
  ctx.state.pendingSettingsWrites.clear();
  expect(reloadBlocked(ctx)).toBe(true);

  // Releasing the modal container while operation is generating does not unblock reload
  const modal = document.getElementById('overview-data-report-modal');
  releaseFieldDrafts(modal);
  expect(reloadBlocked(ctx)).toBe(true);
  await vi.advanceTimersByTimeAsync(1000);
  expect(reload).not.toHaveBeenCalled();

  // Once generation finishes, reload is unblocked
  ctx.state.dataReportGenerating = false;
  expect(reloadBlocked(ctx)).toBe(false);
  await vi.advanceTimersByTimeAsync(1000);
  expect(reload).toHaveBeenCalledOnce();
  registerUnloadGuard('test-report-operation', () => false);
});

it('tracks mutation transport and response bodies without treating GET polling as interaction', async () => {
  let finish;
  const ctx = { state: {}, deps: { apiPathForTerrarium: value => value } };
  const win = { fetch: vi.fn(async () => ({ json: () => new Promise(resolve => { finish = resolve; }) })) };
  installScopedFetch(ctx, win);
  const pending = win.fetch('/api/note', { method: 'POST' });
  expect(ctx.state.pendingBrowserWrites).toBe(1);
  const response = await pending;
  const body = response.json();
  await Promise.resolve();
  expect(ctx.state.pendingBrowserWrites).toBe(1);
  finish({}); await body;
  expect(ctx.state.pendingBrowserWrites).toBe(0);
  await win.fetch('/api/status');
  expect(ctx.state.pendingBrowserWrites).toBe(0);
});
