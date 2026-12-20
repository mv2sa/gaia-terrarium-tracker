import { describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { parseClockRange, scheduleEntryForForm } from '../../public/app/domain/schedule-time.js';
import { reviewHardwareImport } from '../../public/app/domain/hardware-import.js';
import { initializeSmartPlugSync, smartPlugScheduleSaved, syncSmartPlugSync } from '../../public/app/features/settings/smart-plug-sync.js';

describe('Settings duration previews', () => {
  it.each([
    [{ start_time: '08:00', end_time: '08:00', timing_mode: 'duration', duration_minutes: 0.5 }, 480, 480.5, '08:00:30'],
    [{ time: '11:59pm', duration: '90 seconds' }, 1439, 1440.5, '00:00:30'],
    [{ start_time: '00:00', duration_minutes: 0.25 }, 0, 0.25, '00:00:15'],
    [{ start_time: '23:59', end_time: '00:00', timing_mode: 'wall_clock_end' }, 1439, 1440, '00:00']
  ])('retains the exact range for %j', (row, startMin, endMin, end) => {
    expect(scheduleEntryForForm(row).end_time).toBe(end);
    expect(parseClockRange(row)).toEqual({ startMin, endMin });
    expect(parseClockRange(scheduleEntryForForm(row))).toEqual({ startMin, endMin });
  });

  it('keeps hidden pulses editable without plotting them', () => {
    const row = { time: '8am', duration: '30 seconds', chart_visible: false };
    expect(scheduleEntryForForm(row)).toMatchObject({ start_time: '08:00', end_time: '08:00:30', chart_visible: false });
    expect(parseClockRange(row)).toBeNull();
  });
});

describe('Reviewable hardware import', () => {
  const light = { label: 'Night', start_time: '22:00', end_time: '00:00', timing_mode: 'wall_clock_end',
    duration_minutes: 120, max_intensity_pct: 100, action: 'ON', chart_visible: false };

  it('maps midnight and chart visibility without altering the source', () => {
    const result = reviewHardwareImport({ main_lights: [Object.freeze(light)] });
    expect(result.issue).toBe('');
    expect(result.cards[0].timers[0]).toMatchObject({ label: 'Night', start_time: '22:00', end_time: '00:00', chart_visible: false });
  });

  it('retains cycle notes and never infers permanent power from equipment notes alone', () => {
    const result = reviewHardwareImport({ ventilation: { fans: 'Bench fan', timer: [] },
      mist_king: [{ label: 'Morning', start_time: '08:00', end_time: '08:01', desc: 'Test nozzle' }] });
    expect(result.cards[0].description).toContain('Test nozzle');
    expect(result.cards[1]).toMatchObject({ type: 'fan', mode: 'timer', timers: [] });
  });

  it.each([
    { ventilation: { timer: [{ start_time: '12:00', duration_minutes: 0.5 }] } },
    { fogger: [{ start_time: '12:00', end_time: '12:01', timing_mode: 'duration', duration_minutes: 1.25 }] },
    { mist_king: [{ start_time: '23:59', duration_seconds: 90 }] },
    { ventilation: { timer: [{ ...light, action: 'run', max_intensity_pct: 50 }] } },
    { uvb_lights: { timer: [{ ...light, max_intensity_pct: 0 }] } },
    { uvb_lights: { timer: [{ ...light, max_intensity_pct: null }] } },
    { uvb_lights: { timer: [{ ...light, max_intensity_pct: undefined, label: '0%' }] } },
    { uvb_lights: { timer: [{ ...light, action: 'OFF' }] } },
    { uvb_lights: { timer: [{ ...light, label: 'x'.repeat(512) }] } },
    { uvb_lights: { timer: [light, { start_time: '00:00' }] } },
    { uvb_lights: { timer: Array(11).fill(light) } }
  ])('withholds the entire preview when one group is lossy: %j', schedules => {
    const result = reviewHardwareImport({ main_lights: [light], ...schedules });
    expect(result.issue).toBeTruthy();
    expect(result.cards).toEqual([]);
  });
});

it('checks only the changed binding and ignores the obsolete status read', async () => {
  const setup = readFileSync('public/html/09-tab-settings-shell-setup-dashboard.html', 'utf8')
    .match(/<section[^>]*id="smart-plug-sync-section"[\s\S]*?<\/section>/)[0];
  const environment = readFileSync('public/html/13-tab-settings-environment-schedules-crew.html', 'utf8');
  document.body.innerHTML = `<div class="active" id="tab-settings"><div hidden>${setup}</div>${environment}</div>`;
  const plugs = ['a', 'b'].map(id => ({ id, name: `Plug ${id}`, model: 'S4PL-00116US' }));
  const bindings = ['main_lights', 'fogger'].map((target, i) => ({
    id: `link-${i}`, terrariumId: 'fern', target, plugId: plugs[i].id, status: 'synced'
  }));
  const snapshot = { ok: true, json: async () => ({ available: true, timezone: 'UTC', plugs, bindings }) };
  const old = Promise.withResolvers();
  const next = Promise.withResolvers();
  const fetch = vi.fn().mockResolvedValueOnce(snapshot).mockReturnValueOnce(old.promise).mockReturnValueOnce(next.promise);
  const ctx = { state: { activeTerrarium: 'fern', baselineFormTerrarium: 'fern', currentBaseline: {},
    auth: { enabled: true, authenticated: true, role: 'owner', userId: 'synthetic' },
    experimentalFeatures: { identity: JSON.stringify([true, true, 'owner', 'synthetic', false]),
      features: { smart_plug_sync: true }, authorityVerified: true } }, deps: { window, document, fetch } };
  const lifecycle = new AbortController();
  try {
    initializeSmartPlugSync(ctx, { signal: lifecycle.signal });
    syncSmartPlugSync(ctx);
    const label = target => document.querySelector(`[data-plug-target="${target}"] [data-plug-status-label]`).textContent;
    await vi.waitFor(() => expect(label('main_lights')).toBe('Synced'));
    const patch = { schedules: { main_lights: [] } };
    smartPlugScheduleSaved(ctx, 'fern', patch);
    smartPlugScheduleSaved(ctx, 'fern', patch);
    expect(fetch.mock.calls[1][1].signal.aborted).toBe(true);
    old.resolve(snapshot);
    await old.promise;
    expect(label('main_lights')).toBe('Pending');
    expect(label('fogger')).toBe('Synced');
    next.resolve({ ok: false, status: 503 });
    await vi.waitFor(() => expect(label('main_lights')).toBe('Status unverified'));
    expect(fetch.mock.calls.every(([, options]) => options.method === 'GET')).toBe(true);
  } finally {
    lifecycle.abort();
    document.body.replaceChildren();
  }
});
