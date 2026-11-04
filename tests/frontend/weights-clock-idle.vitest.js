import { afterEach, expect, it, vi } from 'vitest';
import { formatDisplayDateTime, bindClockPreference } from '../../public/app/core/clock-preference.js';
import { bindIdleReturn, reloadBlocked } from '../../public/app/core/idle-return.js';
import { openWeightHistory } from '../../public/app/features/weights/controller.js';
import { createInitialAppState } from '../../public/app/app-state.js';
import { loadApp } from './helpers/load-app.js';
import { correct } from './weight-fixture.js';

let feature, stopIdle;
const DOCUMENT_RELOAD_IDLE_MS = 12 * 60 * 60 * 1000;
afterEach(() => { feature?.dispose(); feature = null; stopIdle?.(); stopIdle = null; localStorage.clear(); vi.useRealTimers(); vi.restoreAllMocks(); });
const epoch = 'a'.repeat(64);
const record = (id, at, date) => ({ record_id: id, root_record_id: id, effective: true, source_value: '042.500', source_unit: 'g', grams: '42.5', measured_date: date, entered_at: at, note: 'Synthetic note', actor: { label: 'Keeper' } });
const items = [record('midnight', '2026-01-01T00:00:00Z', '2026-01-01'), record('noon', '2026-01-02T12:00:00Z', '2026-01-02')];
function setup() {
  window.Chart = class { destroy() {} };
  document.body.innerHTML = '<button id="weight-trigger">Open weights</button><select id="clock-format"><option value="12">12h</option><option value="24">24h</option></select><p id="clock-format-status"></p>';
  const ctx = { state: { ...createInitialAppState(), activeTerrarium: 'habitat' }, deps: {
    document, window, formatWeightTime: formatDisplayDateTime,
    fetch: vi.fn(async path => { const date = new URL(path, 'http://localhost').searchParams.get('measured_date'); const selected = date ? items.filter(item => item.measured_date === date) : items; return { ok: true, status: 200, json: async () => ({ terrarium_id: 'habitat', resident_id: 'fern', context_epoch: epoch, preferred_unit: 'g', target: null, installation_timezone: 'UTC', items: selected, records: selected, measured_date: date, total: 2, next_offset: null, revision: 'b'.repeat(64), skipped_lines: 0 }) }; }),
    openModal: modal => { modal.hidden = false; }, closeModal: modal => { modal.hidden = true; }, lockBodyScroll: vi.fn(), unlockBodyScroll: vi.fn(), showConfirmDialog: vi.fn(async () => true)
  }, actions: {} };
  bindClockPreference(document);
  return ctx;
}
function open(ctx) { feature = openWeightHistory(ctx, { terrarium: 'habitat', resident: 'fern', name: 'Fern', trigger: document.getElementById('weight-trigger') }); }
const ready = () => vi.waitFor(() => expect(document.getElementById('weight-save').disabled).toBe(false));

it('appContext binds weight formatting to the shared clock preference helper', async () => {
  await loadApp('?terrarium=habitat');
  const { appContext } = await import('../../public/app/runtime-context.js');
  const clock = await import('../../public/app/core/clock-preference.js');
  expect(appContext.deps.formatWeightTime).toBe(clock.formatDisplayDateTime);
  expect(appContext.actions.invalidateResidentWeights).toBeTypeOf('function');
  expect(appContext.actions.resetOverviewReading).toBeTypeOf('function');
});

it('date-only labels ignore clock preference while entry provenance retains the shared 12h/24h format', async () => {
  const ctx = setup(); open(ctx); await ready();
  const before = JSON.stringify(items);
  await correct();
  expect(document.getElementById('weight-amendments').textContent).toContain('12:00 AM');
  expect(formatDisplayDateTime('2026-01-01T00:00:00Z', 'America/Los_Angeles')).toContain('4:00 PM');
  const date = document.getElementById('weight-accessible-values').textContent;
  const control = document.getElementById('clock-format'); control.value = '24'; control.dispatchEvent(new Event('change'));
  await correct();
  expect(document.getElementById('weight-amendments').textContent).toContain('00:00');
  expect(document.getElementById('weight-amendments').textContent).not.toMatch(/AM|PM/);
  expect(formatDisplayDateTime(items[1].entered_at, 'UTC')).toContain('12:00');
  expect(document.getElementById('weight-accessible-values').textContent).toBe(date);
  await vi.waitFor(() => expect(document.getElementById('weight-value').value).toBe('042.500'));
  expect(document.getElementById('weight-unit').value).toBe('g');
  expect(document.getElementById('weight-measured').value).toBe('2026-01-01');
  expect(JSON.stringify(items)).toBe(before);
});

it.each(['discard', 'privacy'])('idle return honors weight-owned drafts then releases after %s without detached generic drafts', async reason => {
  const ctx = setup();
  vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
  let now = 0; const reload = vi.fn();
  stopIdle = bindIdleReturn(ctx, { now: () => now, reload });
  open(ctx); await ready();
  const note = document.getElementById('weight-note'); note.focus(); note.value = 'Private draft'; note.dispatchEvent(new Event('input', { bubbles: true }));
  const preference = document.getElementById('weight-display-unit'); preference.focus(); preference.value = 'lb'; preference.dispatchEvent(new Event('change', { bubbles: true }));
  expect(reloadBlocked(ctx)).toBe(true);
  const requestsBeforeIdle = ctx.deps.fetch.mock.calls.length;
  vi.useFakeTimers(); now = DOCUMENT_RELOAD_IDLE_MS + 1; window.dispatchEvent(new Event('focus'));
  await vi.advanceTimersByTimeAsync(5000); expect(reload).not.toHaveBeenCalled();
  expect(note.value).toBe('Private draft');
  expect(preference.value).toBe('lb');
  expect(ctx.deps.fetch).toHaveBeenCalledTimes(requestsBeforeIdle);
  if (reason === 'privacy') { ctx.state.evidenceEpoch++; feature.invalidate(); expect(document.getElementById('resident-weight-modal').textContent).not.toContain('Private draft'); }
  await feature.close();
  expect(ctx.state.reloadBlockers.size).toBe(0);
  expect(reloadBlocked(ctx)).toBe(false);
  await vi.advanceTimersByTimeAsync(1000); expect(reload).toHaveBeenCalledOnce();
});
