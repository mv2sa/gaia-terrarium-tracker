import { readFileSync } from 'node:fs';
import { afterEach, expect, it, vi } from 'vitest';
import { initHardwareCards, populateHardwareCards, syncHardwareCardsSurface } from '../../public/app/features/settings/hardware-cards.js';
import {
  initializeSmartPlugSync, smartPlugScheduleSaved, smartPlugScheduleUncertain, syncSmartPlugSync
} from '../../public/app/features/settings/smart-plug-sync.js';
import { loadedBaselineForms } from '../../public/app/features/settings/state.js';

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
  const bindings = unlinked ? [] : plugs.map(({ id }, i) => ({
    id: `link-${i}`, terrariumId: state.activeTerrarium, target: legacy && !i ? 'ventilation' : target(i), plugId: id,
    status: 'synced', kind: legacy && !i ? 'schedule' : 'steady', desiredOutput: false, output: false,
    ...(withOverride && i === 1 ? { override: { ...override, output, hardwareTimerExpected: true } } : {})
  }));
  function sample(i, sampledAtMs, value = bindings[i]?.override?.output ?? bindings[i]?.output ?? false) {
    plugs[i].telemetry = { sampledAtMs, output: value, errors: [] };
    plugs[i].health = { reachability: 'reachable', lastSeenMs: sampledAtMs, lastCheckedMs: sampledAtMs };
    if (bindings[i]?.override) bindings[i].output = value;
  }
  plugs.forEach((_, i) => sample(i, 100));
  const read = () => {
    const snapshot = structuredClone({ available: true, timezone: 'UTC', plugs, bindings });
    return { ok: true, json: async () => snapshot };
  };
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
  return { ctx, state, sync, confirm, fetch, plugs, bindings, sample, read,
    writes: () => fetch.mock.calls.filter(([, options]) => options.method !== 'GET') };
}

it('holds a previous card through a missing baseline, even if the next enclosure reuses every ID', async () => {
  const { state, sync, writes, bindings } = await mount({ withOverride: true });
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
  bindings.forEach(binding => { binding.terrariumId = 'moss'; });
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
  const { state, sync, writes, bindings } = await mount({ legacy: true });
  const old = query('#smart-plug-fan-section');
  const toggle = old.querySelector('[data-plug-toggle]');
  state.activeTerrarium = 'moss';
  bindings.forEach(binding => { binding.terrariumId = 'moss'; });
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
  const { writes, sample } = await mount({ withOverride: action === 'cancel' });
  panel().querySelector('[data-plug-steady-toggle]').click();
  await vi.waitFor(() => expect(label(0)).toBe('Status unverified'));
  panel(1).querySelector(action === 'stop' ? '[data-plug-toggle]' : '[data-plug-override-cancel]').click();
  await vi.waitFor(() => expect(label(1)).toBe('Status unverified'));
  expect(writes()).toHaveLength(2);
  expect(label(0)).toBe('Status unverified');
  expect(relay(0)).toContain('unknown');
  expect(panel().querySelector('[data-plug-target-status]').textContent).toContain('relay change');
  expect(label(2)).toBe('Synced');
  sample(0, 101);
  sample(1, 101);
  panel().querySelector('[data-plug-retry]').click();
  await vi.waitFor(() => expect(label(0)).toBe('Synced'));
  expect(label(1)).toBe(action === 'cancel' ? 'Override On' : 'Synced');
});

const transitions = ['save', 'cancel', 'stop'].flatMap(action => [[action, true], [action, false]]);
it.each(transitions)('withholds override verification during %s until fresh readback (output %s)', async (action, output) => {
  const { ctx, state, fetch, sample } = await mount({ withOverride: true, output });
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
  sample(1, 101);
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
  await refresh(2);
  expect(relay(2)).toContain('unknown');
  expect(relay(2)).toContain('Last verified: Off');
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

async function refresh(i = 0) {
  const retry = panel(i).querySelector('[data-plug-retry]');
  retry.click();
  await vi.waitFor(() => expect(retry.getAttribute('aria-disabled')).toBe('false'));
}

it('retains the verified output through a pending PATCH and a failed refresh, scoped to the binding', async () => {
  const { bindings, fetch, read, sample } = await mount();
  Object.assign(bindings[0], { desiredOutput: true, status: 'pending' });
  delete bindings[0].output;
  fetch.mockResolvedValueOnce(read());
  panel().querySelector('[data-plug-steady-toggle]').click();
  await vi.waitFor(() => expect(panel().querySelector('[data-plug-steady-toggle]').checked).toBe(true));
  expect(relay(0)).toContain('Last verified: Off');
  fetch.mockResolvedValueOnce({ ok: false, status: 503 });
  await refresh();
  expect(relay(0)).toContain('unknown');
  expect(relay(0)).toContain('Last verified: Off');
  Object.assign(bindings[0], { status: 'synced', output: true });
  await refresh();
  expect(relay(0)).toContain('Last verified: Off');
  sample(0, 105);
  await refresh();
  expect(relay(0)).toContain('Verified On');
  Object.assign(bindings[0], { desiredOutput: false, output: false });
  sample(0, 99);
  await refresh();
  expect(relay(0)).toContain('Last verified: On');
  Object.assign(bindings[0], { status: 'pending', id: 'next-link', output: undefined });
  await refresh();
  expect(relay(0)).not.toContain('Last verified');
});

it.each(['stop', 'cancel'])('successful sibling %s and cached or unhealthy GETs cannot confirm a failed relay write', async action => {
  const { bindings, plugs, sample, fetch, read, sync } = await mount({ withOverride: action === 'cancel' });
  panel().querySelector('[data-plug-steady-toggle]').click();
  await vi.waitFor(() => expect(label(0)).toBe('Status unverified'));
  delete bindings[1].override;
  bindings[1].status = action === 'stop' ? 'stop_pending' : 'pending';
  fetch.mockResolvedValueOnce(read());
  panel(1).querySelector(action === 'stop' ? '[data-plug-toggle]' : '[data-plug-override-cancel]').click();
  await vi.waitFor(() => expect(label(1)).toBe(action === 'stop' ? 'Stop pending' : 'Pending'));
  expect(label(0)).toBe('Status unverified');
  await refresh();
  expect(relay(0)).toContain('unknown');
  query('#setup').hidden = false;
  sync();
  await vi.waitFor(() => expect(query('[data-plug-assignment-id="link-0"]').textContent).toContain('Status unverified'));
  query('#setup').hidden = true;
  sync();
  await vi.waitFor(() => expect(label(0)).toBe('Status unverified'));
  sample(0, 101);
  plugs[0].health.reachability = 'unreachable';
  await refresh();
  expect(label(0)).toBe('Status unverified');
  sample(0, 102, true);
  await refresh();
  expect(label(0)).toBe('Status unverified');
  sample(0, 103);
  await refresh();
  expect(relay(0)).toContain('Verified Off');
});

it.each(['identical', 'binding', 'plug', 'pending', 'override', 'fault'])('revalidates an approved override after status refresh: %s', async change => {
  const { confirm, bindings, fetch, plugs, read, writes } = await mount();
  const status = Promise.withResolvers();
  const approval = Promise.withResolvers();
  fetch.mockReturnValueOnce(status.promise);
  panel().querySelector('[data-plug-retry]').click();
  confirm.mockReturnValueOnce(approval.promise);
  panel().querySelector('[data-plug-override-start]').click();
  expect(confirm).toHaveBeenCalledOnce();
  if (change === 'binding') bindings[0].id = 'replaced';
  if (change === 'plug') [bindings[0].plugId, bindings[1].plugId] = [bindings[1].plugId, bindings[0].plugId];
  if (change === 'pending') bindings[0].status = 'pending';
  if (change === 'override') bindings[0].override = override;
  if (change === 'fault') plugs[0].telemetry.errors = ['overtemp'];
  plugs[2].name = 'Read finished';
  status.resolve(read());
  await vi.waitFor(() => expect(panel(2).querySelector('[data-plug-status-detail]').textContent).toContain('Read finished'));
  approval.resolve(true);
  await approval.promise;
  await Promise.resolve();
  expect(writes()).toHaveLength(change === 'identical' ? 1 : 0);
});

it.each(['reload', 'receipt'])('uncertain hours retire old reads until a baseline %s and subsequent status read', async recovery => {
  const { ctx, state, bindings, fetch, read, sync, sample } = await mount({ withOverride: true });
  const form = query('#baseline-form');
  const previous = state.currentBaseline;
  const patch = structuredClone(previous);
  patch.hardware[1].description = 'Revised cycle';
  const loaded = { terrarium: 'fern', saved: previous, uncertain: patch };
  loadedBaselineForms.set(form, loaded);
  panel(1).closest('[data-hw-card]').querySelector('[data-hw-field="name"]').value = 'Changed';
  const delayed = Promise.withResolvers();
  fetch.mockReturnValueOnce(delayed.promise);
  panel(1).querySelector('[data-plug-retry]').click();
  const obsolete = read();
  smartPlugScheduleUncertain(ctx, 'fern', patch, previous);
  expect(fetch.mock.calls[1][1].signal.aborted).toBe(true);
  expect(label(1)).toBe('Status unverified');
  expect(panel(1).textContent).toContain('Save status unknown');
  expect(panel(1).textContent).not.toMatch(/Unsaved schedule|Plug auto-off verified/);
  expect(panel(1).querySelector('[data-plug-hours]').textContent).toBe('');
  expect(panel(1).querySelector('[data-last-reading]').textContent).toBe('Last plug reading');
  expect(panel(1).querySelector('[data-plug-override-countdown]')).toBeNull();
  expect(panel(1).querySelector('[data-plug-override]').textContent).toMatch(/override.*On.*unverified/i);
  expect(panel(1).querySelector('[data-plug-override-start]')).toBeNull();
  expect(label(0)).toBe('Synced');
  delayed.resolve(obsolete);
  await refresh(1);
  expect(label(1)).toBe('Status unverified');
  query('#setup').hidden = false;
  sync();
  await vi.waitFor(() => expect(query('[data-plug-assignment-id="link-1"]').textContent).toContain('Status unverified'));
  expect(query('[data-plug-assignment-id="link-1"]').textContent).toMatch(/override.*On.*unverified/i);
  expect(query('#smart-plug-list li:nth-child(2) [data-last-reading]')).not.toBeNull();
  query('#setup').hidden = true;
  sync();
  await vi.waitFor(() => expect(label(1)).toBe('Status unverified'));
  expect(panel(1).querySelector('[data-plug-override]').textContent).toMatch(/override.*On.*unverified/i);
  const after = Promise.withResolvers();
  fetch.mockReturnValueOnce(after.promise);
  if (recovery === 'receipt') smartPlugScheduleSaved(ctx, 'fern', patch, previous);
  state.currentBaseline = patch;
  loadedBaselineForms.set(form, { terrarium: 'fern', saved: patch });
  populateHardwareCards(patch);
  sync();
  expect(label(1)).toBe('Pending');
  delete bindings[1].override;
  bindings[1].output = false;
  sample(1, 120);
  after.resolve(read());
  await vi.waitFor(() => expect(label(1)).toBe('Synced'));
  expect(relay(1)).toContain('Verified Off');
  expect(panel(1).querySelector('[data-last-reading]')).toBeNull();
});

it('an unknown schedule receipt rejects an open link confirmation without blocking its sibling', async () => {
  const { ctx, state, confirm, writes } = await mount({ unlinked: true });
  const pending = Promise.withResolvers();
  confirm.mockReturnValueOnce(pending.promise);
  panel().querySelector('[data-plug-choice]').value = ids[0];
  panel().querySelector('[data-plug-toggle]').click();
  expect(confirm).toHaveBeenCalledOnce();
  const patch = structuredClone(state.currentBaseline);
  patch.hardware[0].name = 'Renamed';
  smartPlugScheduleUncertain(ctx, 'fern', patch, state.currentBaseline);
  pending.resolve(true);
  await pending.promise;
  await Promise.resolve();
  expect(writes()).toEqual([]);
  expect(panel().querySelector('[data-plug-toggle]').getAttribute('aria-disabled')).toBe('true');
  expect(panel(1).querySelector('[data-plug-toggle]').getAttribute('aria-disabled')).toBe('false');
});

it('retiring the initial read keeps sibling status available and hides uncertain legacy hours', async () => {
  const { ctx, state, fetch, sync, read } = await mount({ legacy: true });
  const fan = query('#smart-plug-fan-section');
  state.currentBaseline.schedules = { ventilation: { timer: [{ start_time: '11:00', end_time: '12:00' }] } };
  const patch = { schedules: { ventilation: { timer: [{ start_time: '12:00', end_time: '13:00' }] } } };
  loadedBaselineForms.set(query('#baseline-form'), { terrarium: 'fern', saved: state.currentBaseline, uncertain: patch });
  query('#tab-settings').hidden = true;
  sync();
  const delayed = Promise.withResolvers();
  fetch.mockReturnValueOnce(delayed.promise);
  query('#tab-settings').hidden = false;
  sync();
  const signal = fetch.mock.calls.at(-1)[1].signal;
  smartPlugScheduleUncertain(ctx, 'fern', patch, state.currentBaseline);
  expect(signal.aborted).toBe(true);
  delayed.resolve(read());
  await vi.waitFor(() => expect(fan.querySelector('[data-plug-status-label]').textContent).toBe('Status unverified'));
  expect(fan.textContent).not.toMatch(/Unsaved schedule|11:00|12:00/);
  expect(query('#smart-plug-main-lights-section [data-plug-target-status]').textContent).not.toContain('Checking plug status');
});
