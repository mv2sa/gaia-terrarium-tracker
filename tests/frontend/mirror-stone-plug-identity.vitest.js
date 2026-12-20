import { readFileSync } from 'node:fs';
import { afterEach, expect, it, vi } from 'vitest';
import { initHardwareCards, populateHardwareCards, syncHardwareCardsSurface } from '../../public/app/features/settings/hardware-cards.js';
import { initializeSmartPlugSync, smartPlugScheduleSaved, syncSmartPlugSync } from '../../public/app/features/settings/smart-plug-sync.js';

const setup = readFileSync('public/html/09-tab-settings-shell-setup-dashboard.html', 'utf8')
  .match(/<section[^>]*id="smart-plug-sync-section"[\s\S]*?<\/section>/)[0];
const environment = readFileSync('public/html/13-tab-settings-environment-schedules-crew.html', 'utf8');
const query = selector => document.querySelector(selector);
const ids = ['hw_11111111', 'hw_22222222', 'hw_33333333'];
const panel = (i = 0) => query(`#smart-plug-hw-${ids[i]}`);
const label = i => panel(i).querySelector('[data-plug-status-label]').textContent;
const relay = i => panel(i).querySelector('[data-plug-steady-summary]').textContent;
const target = i => `hardware:${ids[i]}`;
const baseline = owner => ({ hardware: ids.map((id, i) => ({
  id, type: 'fan', name: `${owner} fan ${i}`, icon: 'fan', mode: 'always_on', timers: [], triggers: []
})) });
const override = { id: 'temporary', state: 'active', output: true, expiresAtMs: Date.now() + 3600000 };
let lifecycle;

afterEach(() => {
  lifecycle?.abort();
  document.body.replaceChildren();
});

async function mount({ withOverride = false, output = true, unlinked = false, legacy = false } = {}) {
  document.body.innerHTML = `<div class="active" id="tab-settings"><div id="setup" hidden>${setup}</div>
    <form id="baseline-form">${environment}</form></div>`;
  const state = { activeTerrarium: 'fern', baselineFormTerrarium: 'fern', currentBaseline: baseline('fern'),
    auth: { enabled: true, authenticated: true, role: 'owner', userId: 'synthetic' },
    experimentalFeatures: { identity: JSON.stringify([true, true, 'owner', 'synthetic', false]),
      features: { smart_plug_sync: true, hardware_cards: !legacy }, authorityVerified: true } };
  const plugs = ids.map((id, i) => ({ id, name: `Bulb ${i}`, model: 'S4PL-00116US' }));
  const snapshot = () => ({ available: true, timezone: 'UTC', plugs, bindings: unlinked ? [] : plugs.map(({ id }, i) => ({
    id: `link-${i}`, terrariumId: state.activeTerrarium, target: legacy && !i ? 'ventilation' : target(i), plugId: id,
    status: 'synced', kind: legacy && !i ? 'schedule' : 'steady', desiredOutput: false, output: false,
    ...(withOverride && i === 1 ? { override: { ...override, output, hardwareTimerExpected: true } } : {})
  })) });
  const read = () => ({ ok: true, json: async () => snapshot() });
  const fetch = vi.fn(async (_url, options) => options.method === 'GET' ? read() : { ok: false, status: 503 });
  const confirm = vi.fn(async () => true);
  const ctx = { state, deps: { document, window, fetch, showConfirmDialog: confirm } };
  lifecycle = new AbortController();
  initHardwareCards(ctx);
  syncHardwareCardsSurface(ctx);
  initializeSmartPlugSync(ctx, { signal: lifecycle.signal });
  const sync = () => syncSmartPlugSync(ctx);
  sync();
  await vi.waitFor(() => expect(query(legacy ? '#smart-plug-fan-section [data-plug-toggle]' : '#hardware-cards-list [data-plug-toggle]')
    .getAttribute('aria-disabled')).toBe('false'));
  return { ctx, state, sync, confirm, fetch, writes: () => fetch.mock.calls.filter(([, options]) => options.method !== 'GET') };
}

it('holds a previous card through a missing baseline, even if the next enclosure reuses every ID', async () => {
  const { state, sync, writes } = await mount({ withOverride: true });
  const old = panel();
  const power = old.querySelector('[data-plug-steady-toggle]');
  const stop = old.querySelector('[data-plug-toggle]');
  const cancel = panel(1).querySelector('[data-plug-override-cancel]');
  state.activeTerrarium = 'moss';
  state.baselineFormTerrarium = null;
  state.currentBaseline = null;
  sync();
  expect(old.hidden).toBe(true);
  expect(label(0)).toBe('');
  expect(relay(0)).toBe('');
  expect(old.querySelector('[data-plug-target-name]').textContent).toBe('');
  for (const control of [power, stop, cancel]) control.click();
  state.baselineFormTerrarium = 'moss';
  state.currentBaseline = baseline('moss');
  sync();
  await Promise.resolve();
  expect(old.hidden).toBe(true);
  for (const control of [power, stop, cancel]) control.click();
  expect(writes()).toEqual([]);
  populateHardwareCards(state.currentBaseline);
  sync();
  await vi.waitFor(() => expect(label(0)).toBe('Synced'));
  expect(panel().hidden).toBe(false);
  expect(panel().querySelector('[data-plug-target-name]').textContent).toBe('moss fan 0');
  panel().querySelector('[data-plug-toggle]').click();
  expect(writes()[0][0]).toContain('terrarium=moss');
});

it('suppresses legacy schedule controls while retaining independent Setup inventory and scoped stop', async () => {
  const { state, sync, writes } = await mount({ legacy: true });
  const old = query('#smart-plug-fan-section');
  const toggle = old.querySelector('[data-plug-toggle]');
  state.activeTerrarium = 'moss';
  sync();
  expect(old.hidden).toBe(true);
  expect(old.querySelector('[data-plug-hours]').textContent).toBe('');
  query('#setup').hidden = false;
  sync();
  await vi.waitFor(() => expect(query('#smart-plug-list').textContent).toContain('Bulb 0'));
  expect(query('#smart-plug-list').textContent).not.toContain('fern fan');
  toggle.click();
  expect(writes()).toEqual([]);
  query('[data-plug-stop]').click();
  expect(writes()[0][0]).toContain('terrarium=moss');
});

it.each(['power', 'stop', 'cancel'])('rejects a stale %s event before the next paint', async action => {
  const { state, writes } = await mount({ withOverride: true });
  state.baselineFormTerrarium = null;
  const controls = { power: panel().querySelector('[data-plug-steady-toggle]'), stop: panel().querySelector('[data-plug-toggle]'),
    cancel: panel(1).querySelector('[data-plug-override-cancel]') };
  controls[action].click();
  expect(writes()).toEqual([]);
});

it.each(['arm', 'override'])('drops a confirmed %s when the matching card was replaced during review', async action => {
  const { state, sync, confirm, writes } = await mount({ unlinked: action === 'arm' });
  const pending = Promise.withResolvers();
  confirm.mockReturnValueOnce(pending.promise);
  if (action === 'arm') panel().querySelector('[data-plug-choice]').value = ids[0];
  panel().querySelector(action === 'arm' ? '[data-plug-toggle]' : '[data-plug-override-start]').click();
  expect(confirm).toHaveBeenCalledTimes(1);
  populateHardwareCards(state.currentBaseline);
  sync();
  pending.resolve(true);
  await pending.promise;
  await Promise.resolve();
  expect(writes()).toEqual([]);
  expect(panel().querySelector('[data-plug-toggle]').getAttribute('aria-disabled')).toBe('false');
});

it.each(['stop', 'cancel'])('retains both unknown targets after a failed relay change and a failed sibling %s', async action => {
  const { writes } = await mount({ withOverride: action === 'cancel' });
  panel().querySelector('[data-plug-steady-toggle]').click();
  await vi.waitFor(() => expect(label(0)).toBe('Status unverified'));
  panel(1).querySelector(action === 'stop' ? '[data-plug-toggle]' : '[data-plug-override-cancel]').click();
  await vi.waitFor(() => expect(label(1)).toBe('Status unverified'));
  expect(writes()).toHaveLength(2);
  expect(label(0)).toBe('Status unverified');
  expect(relay(0)).toContain('unknown');
  expect(panel().querySelector('[data-plug-target-status]').textContent).toContain('relay change');
  expect(label(2)).toBe('Synced');
  panel().querySelector('[data-plug-retry]').click();
  await vi.waitFor(() => expect(label(0)).toBe('Synced'));
  expect(label(1)).toBe(action === 'cancel' ? 'Override On' : 'Synced');
});

const transitions = ['save', 'cancel', 'stop'].flatMap(action => [[action, true], [action, false]]);
it.each(transitions)('withholds override verification during %s until fresh readback (output %s)', async (action, output) => {
  const { ctx, state, fetch } = await mount({ withOverride: true, output });
  const meta = () => panel(1).querySelector('.smart-plug-override-meta').textContent;
  const verified = output ? 'Plug auto-off verified' : 'Plug auto-resume verified';
  expect(meta()).toContain(verified);
  const response = Promise.withResolvers();
  fetch.mockReturnValueOnce(response.promise);
  if (action === 'save') {
    const prior = state.currentBaseline;
    state.currentBaseline = baseline('fern');
    state.currentBaseline.hardware[1].description = 'New hours';
    smartPlugScheduleSaved(ctx, 'fern', state.currentBaseline, prior);
  } else {
    panel(1).querySelector(action === 'cancel' ? '[data-plug-override-cancel]' : '[data-plug-toggle]').click();
  }
  expect(label(1)).toBe(action === 'stop' ? 'Requesting stop' : 'Pending');
  expect(meta()).toContain('unverified');
  expect(meta()).not.toContain(verified);
  expect(panel(1).querySelector('.smart-plug-override-active').dataset.state).toBe('pending');
  expect(label(2)).toBe('Synced');
  response.resolve({ ok: false, status: 503 });
  await vi.waitFor(() => expect(label(1)).toBe('Status unverified'));
  expect(meta()).not.toContain(verified);
  panel(1).querySelector('[data-plug-retry]').click();
  await vi.waitFor(() => expect(meta()).toContain(verified));
});

it('keeps a failed global read in force when a subsequent stop fails', async () => {
  const { fetch } = await mount();
  fetch.mockResolvedValueOnce({ ok: false, status: 503 });
  panel().querySelector('[data-plug-retry]').click();
  await vi.waitFor(() => expect(label(2)).toBe('Status unverified'));
  panel().querySelector('[data-plug-toggle]').click();
  await vi.waitFor(() => expect(panel().querySelector('[data-plug-target-status]').textContent).toContain('confirm the stop'));
  expect(label(2)).toBe('Status unverified');
  expect(relay(2)).toContain('unknown');
});

it('rejects a replaced legacy row during an override confirmation even with identical saved hours', async () => {
  const { confirm, writes } = await mount({ legacy: true });
  const table = query('#table-ventilation tbody');
  const row = table.insertRow();
  row.dataset.fanTimingId = 'same-id';
  const pending = Promise.withResolvers();
  confirm.mockReturnValueOnce(pending.promise);
  query('#smart-plug-fan-section [data-plug-override-start]').click();
  expect(confirm).toHaveBeenCalledTimes(1);
  row.replaceWith(row.cloneNode(true));
  pending.resolve(true);
  await pending.promise;
  await Promise.resolve();
  expect(writes()).toEqual([]);
});

it('a malformed refresh cannot resolve a previous failed mutation', async () => {
  const { fetch } = await mount();
  panel().querySelector('[data-plug-steady-toggle]').click();
  await vi.waitFor(() => expect(label(0)).toBe('Status unverified'));
  fetch.mockResolvedValueOnce({ ok: true, json: async () => ({ available: true }) });
  panel().querySelector('[data-plug-retry]').click();
  await vi.waitFor(() => expect(label(2)).toBe('Status unverified'));
  expect(panel().querySelector('[data-plug-target-status]').textContent).toContain('relay change');
  expect(relay(0)).toContain('unknown');
});
