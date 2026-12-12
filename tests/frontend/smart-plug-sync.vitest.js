import { afterEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { initializeExperimentalFeatures, syncExperimentalIdentity } from '../../public/app/features/experimental-features.js';
import { TARGETS, scheduleInfo } from '../../public/app/features/settings/smart-plug-sync-view.js';
import { smartPlugScheduleSaved, syncSmartPlugSync } from '../../public/app/features/settings/smart-plug-sync.js';
import { collectBaselineDraftForSave, init as initBaseline, populateBaselineForm } from '../../public/app/features/settings/baseline.js';
import { installScopedFetch } from '../../public/app/core/browser-compatibility.js';

const root = '/api/smart-plug-sync';
const flags = '/api/experimental-features';
const enclosure = 'fern-lab';
const other = 'moss-lab';
const timezone = 'America/New_York';
const plug = { id: 'plug-1', name: 'Bench bulb', model: 'S4PL-00116US' };
const spare = { ...plug, id: 'plug-2', name: 'Spare bulb' };
const fan = { id: 'fixed-fan', label: 'Evening circulation', start_time: '17:00', end_time: '18:30', desc: 'Bench timing', max_intensity_pct: 100 };
const link = { id: 'binding-1', terrariumId: enclosure, target: 'ventilation', plugId: plug.id, status: 'pending' };
const setupFragment = readFileSync('public/html/09-tab-settings-shell-setup-dashboard.html', 'utf8');
const fansFragment = readFileSync('public/html/13-tab-settings-environment-schedules-crew.html', 'utf8');
const section = (fragment, id) => fragment.match(new RegExp(`<section[^>]*id="${id}"[\\s\\S]*?<\\/section>`))[0];
const byId = id => document.getElementById(id);
const query = selector => document.querySelector(selector);
const response = (body, status = 200) => ({ ok: status < 400, status, json: async () => body });
const decision = (value) => response({ features: { keeper_ai: false, blue_whale: false, ...(value === undefined ? {} : { smart_plug_sync: value }) } });
const snapshot = (binding = null, plugs = [plug], available = true, zone = timezone) => response({ available, timezone: zone, plugs, bindings: binding ? (Array.isArray(binding) ? binding : [binding]) : [] });
const deferred = () => {
  let release;
  const pending = new Promise(resolve => { release = resolve; });
  return { pending, release };
};

let lifecycle;
afterEach(() => { lifecycle?.abort(); vi.useRealTimers(); });

function fixture({ activeFlag, surface = 'setup', role = 'owner', enabled = true, demo = false, timings = [fan] } = {}) {
  document.body.innerHTML = `<div id="tab-settings" class="active">
    <div id="setup-panel" class="settings-subpage-panel" ${surface === 'setup' ? '' : 'hidden'}>
      ${section(setupFragment, 'experimental-features-section')}${section(setupFragment, 'smart-plug-sync-section')}</div>
    <div id="fan-panel" class="settings-subpage-panel" ${surface === 'fans' ? '' : 'hidden'}>
      <div id="settings-lighting-section"><table id="table-main-lights"><tbody></tbody></table>${section(fansFragment, 'smart-plug-main-lights-section')}<table id="table-uvb-lights"><tbody></tbody></table>${section(fansFragment, 'smart-plug-uvb-lights-section')}</div>
      <div id="settings-water-cycles-section"><table id="table-fogger"><tbody></tbody></table>${section(fansFragment, 'smart-plug-fogger-section')}<table id="table-mist-king"><tbody></tbody></table>${section(fansFragment, 'smart-plug-mist-king-section')}</div>
      <div id="settings-fans-section"><table id="table-ventilation"><tbody></tbody></table>${section(fansFragment, 'smart-plug-fan-section')}</div>
    </div></div>`;
  const table = query('#table-ventilation tbody');
  timings.forEach(row => {
    const tr = table.insertRow();
    if (row.id) tr.dataset.fanTimingId = row.id;
    for (const [field, value] of Object.entries({ label: row.label, start: row.start_time, end: row.end_time, desc: row.desc, 'max-intensity': row.max_intensity_pct })) {
      const element = document.createElement('input');
      element.className = `input-${field}`;
      element.value = value ?? '';
      tr.insertCell().append(element);
    }
  });
  const auth = { enabled, authenticated: enabled, role, userId: enabled ? `synthetic-${role}` : null };
  const readFlags = vi.fn(async () => decision(activeFlag));
  const api = vi.fn(async () => snapshot());
  const confirm = vi.fn(async () => true);
  const switchSettingsSubPage = vi.fn(async () => true);
  const ctx = { state: { auth, demoModeActive: demo, activeTerrarium: enclosure, baselineFormTerrarium: enclosure,
    currentBaseline: { schedules: { ventilation: { timer: timings } } } },
  deps: { document, window, showConfirmDialog: confirm, switchSettingsSubPage, hasPendingSettingsWrite: vi.fn(() => false) } };
  ctx.deps.fetch = (path, options) => {
    if (path === '/api/auth/status') return response({ enabled, authenticated: enabled, user: enabled ? { role, id: auth.userId } : null });
    if (path === '/api/demo/status') return response({ provisioned: ctx.state.demoModeActive });
    if (path === flags) return readFlags(path, options);
    if (path.startsWith(root)) return api(path, options);
    throw new Error('Unexpected mocked path');
  };
  lifecycle = new AbortController();
  const load = () => initializeExperimentalFeatures(ctx, { signal: lifecycle.signal });
  return { ctx, api, readFlags, confirm, switchSettingsSubPage, load };
}

const featureSwitch = () => byId('experimental-smart-plug-sync-enabled');
const fanSwitch = () => query('#smart-plug-fan-section [data-plug-toggle]');
const choosePlug = () => { query('#smart-plug-fan-section [data-plug-choice]').value = plug.id; };
const callsFor = (api, method) => api.mock.calls.filter(([, options]) => options.method === method);
const featureReady = () => vi.waitFor(() => expect(byId('smart-plug-register').hidden).toBe(false));
const fanReady = () => vi.waitFor(() => expect(fanSwitch()?.getAttribute('aria-disabled')).toBe('false'));

describe('Smart Plug Sync admission and installation settings', () => {
  it.each([undefined, false, null])('does not ask for plug data with decision %s', async activeFlag => {
    const { api, load } = fixture({ activeFlag });
    await load();
    expect(api).not.toHaveBeenCalled();
    expect(featureSwitch().checked).toBe(false);
    expect(featureSwitch().getAttribute('aria-disabled')).toBe(String(activeFlag === null));
    expect(byId('smart-plug-sync-section').hidden).toBe(true);
    expect(byId('smart-plug-fan-section').hidden).toBe(true);
  });

  it.each([{ role: 'keeper' }, { enabled: false }, { demo: true }])('does not grant plug data or flag writes in %o', async authority => {
    const { api, load, readFlags } = fixture({ activeFlag: true, ...authority });
    await load();
    featureSwitch().click();
    expect(readFlags.mock.calls.every(([, options]) => !options.method)).toBe(true);
    expect(api).not.toHaveBeenCalled();
    expect(byId('experimental-smart-plug-row').hidden).toBe(true);
    expect(byId('smart-plug-sync-section').hidden).toBe(true);
  });

  it('waits for the saved flag, stays on after a stop refusal, and closes when Off is confirmed', async () => {
    const { api, load, readFlags } = fixture();
    const initial = deferred();
    readFlags.mockReturnValueOnce(initial.pending);
    const loading = load();
    await vi.waitFor(() => expect(readFlags).toHaveBeenCalledTimes(1));
    expect(api).not.toHaveBeenCalled();
    initial.release(decision());
    await loading;
    readFlags.mockResolvedValueOnce(decision(true));
    featureSwitch().click();
    await featureReady();
    expect(readFlags.mock.calls[1][1].body).toBe(JSON.stringify({ feature: 'smart_plug_sync', enabled: true }));
    readFlags.mockResolvedValueOnce(response({ code: 'SMART_PLUG_SYNC_ACTIVE', error: 'private upstream detail' }, 409));
    featureSwitch().click();
    await vi.waitFor(() => expect(byId('experimental-smart-plug-sync-status').textContent).toContain('Stop all linked schedules first.'));
    expect(featureSwitch().checked).toBe(true);
    await featureReady();
    readFlags.mockResolvedValueOnce(decision(false));
    featureSwitch().click();
    await vi.waitFor(() => expect(featureSwitch().getAttribute('aria-disabled')).toBe('false'));
    expect(byId('smart-plug-sync-section').hidden).toBe(true);
    expect(byId('smart-plug-list').textContent).toBe('');
  });

  it('clears sensitive fields at dispatch, keeps errors static, and offers status recovery', async () => {
    const { api, load } = fixture({ activeFlag: true });
    api.mockResolvedValueOnce(snapshot(null, [])).mockResolvedValueOnce(response({ error: 'upstream secret address' }, 422));
    await load();
    await featureReady();
    const form = byId('smart-plug-register');
    const submit = () => form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    submit();
    expect(byId('smart-plug-name').getAttribute('aria-invalid')).toBe('true');
    expect(byId('smart-plug-address').getAttribute('aria-invalid')).toBe('true');
    expect(byId('smart-plug-password').getAttribute('aria-invalid')).toBe('true');
    expect(callsFor(api, 'POST')).toHaveLength(0);
    byId('smart-plug-name').value = ' Bench bulb ';
    byId('smart-plug-address').value = '192.168.254.21';
    const password = byId('smart-plug-password');
    password.value = ' synthetic password as entered ';
    submit();
    expect(password.value).toBe('');
    expect(password.getAttribute('value')).toBeNull();
    expect(form.dataset.draftPolicy).toBe('ignore');
    expect(callsFor(api, 'POST')[0][0]).toBe(`${root}/plugs`);
    expect(JSON.parse(callsFor(api, 'POST')[0][1].body)).toEqual({ name: plug.name, address: '192.168.254.21', password: ' synthetic password as entered ' });
    await vi.waitFor(() => expect(byId('smart-plug-register-status').textContent).toBe('Couldn’t confirm registration. Refresh to check the plug list, then re-enter the password if you retry.'));
    expect(document.body.innerHTML).not.toContain('upstream secret address');
    expect(document.body.innerHTML).not.toContain('synthetic password as entered');
    submit();
    expect(callsFor(api, 'POST')).toHaveLength(1);
    byId('smart-plug-setup-retry').click();
    await vi.waitFor(() => expect(byId('smart-plug-list').textContent).toContain('Bench bulb'));
    expect(byId('smart-plug-address').getAttribute('inputmode')).toBe('decimal');
    const guide = query('.smart-plug-setup-guide');
    expect(guide.open).toBe(false);
    expect(guide.textContent).not.toContain('QR code note:');
    expect(guide.querySelectorAll('li')).toHaveLength(2);
  });

  it.each([
    [400, 'SMART_PLUG_SYNC_INVALID', 'Check the plug name, private IPv4 address, and device password.'],
    [400, 'SMART_PLUG_SYNC_AUTH_REQUIRED', 'Turn on local device authentication in the Shelly web interface first, then try again.'],
    [400, 'SMART_PLUG_SYNC_UNSUPPORTED_DEVICE', 'Only Shelly Plug US Gen4 (S4PL-00116US) is supported. Verify the device model and address.'],
    [400, 'SMART_PLUG_SYNC_AUTH_FAILED', 'The plug rejected the device password. Re-enter the password and try again.'],
    [403, 'SMART_PLUG_SYNC_HOST_NOT_ALLOWED', 'This address isn’t allowed by the server’s bench-host setting.'],
    [409, 'SMART_PLUG_SYNC_CONFLICT', 'A plug with this name, IP address, or device identity is already registered.'],
    [409, 'SMART_PLUG_SYNC_PLUG_LIMIT', 'Up to 20 plugs can be registered. Remove an unused plug before adding another.'],
    [409, 'SMART_PLUG_SYNC_BUSY', 'Smart Plug Sync is busy. Wait a moment, re-enter the password, and try again.'],
    [502, 'SMART_PLUG_SYNC_DEVICE_UNREACHABLE', 'Couldn’t reach a Shelly plug at that address. Check power, Wi-Fi, and the local IPv4 address.']
  ])('keeps registration unlocked for retry after deterministic refusal %s %s', async (status, code, expected) => {
    const { api, load } = fixture({ activeFlag: true });
    api.mockResolvedValueOnce(snapshot(null, []))
      .mockResolvedValueOnce(response({ code, error: 'private upstream error' }, status))
      .mockResolvedValueOnce(snapshot(null, [plug]));
    await load();
    await featureReady();
    const form = byId('smart-plug-register');
    const submit = () => form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    byId('smart-plug-name').value = plug.name;
    byId('smart-plug-address').value = '192.168.1.50';
    byId('smart-plug-password').value = 'first-pass';
    submit();
    expect(byId('smart-plug-password').value).toBe('');
    await vi.waitFor(() => expect(byId('smart-plug-register-status').textContent).toBe(expected));
    expect(byId('smart-plug-register-status').dataset.state).toBe('notice');
    expect(document.body.textContent).not.toContain('private upstream error');
    expect(byId('smart-plug-register-fields').disabled).toBe(false);
    expect(form.querySelector('[type="submit"]').getAttribute('aria-disabled')).toBe('false');
    byId('smart-plug-password').value = 'second-pass';
    submit();
    await vi.waitFor(() => expect(byId('smart-plug-list').textContent).toContain('Bench bulb'));
    expect(callsFor(api, 'POST')).toHaveLength(2);
    expect(byId('smart-plug-inventory-heading').textContent).toBe('Registered plugs (1 of 20)');
  });

  it('latches stale on 403 SMART_PLUG_SYNC_FORBIDDEN, 503, and 15s registration timeout', async () => {
    const { api, load } = fixture({ activeFlag: true });
    api.mockResolvedValueOnce(snapshot(null, []))
      .mockResolvedValueOnce(response({ code: 'SMART_PLUG_SYNC_FORBIDDEN' }, 403))
      .mockResolvedValueOnce(snapshot(null, []))
      .mockResolvedValueOnce(response({ code: 'SMART_PLUG_SYNC_UNAVAILABLE' }, 503))
      .mockResolvedValueOnce(snapshot(null, []));
    await load();
    await featureReady();
    const form = byId('smart-plug-register');
    const submit = () => form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    const fill = () => {
      byId('smart-plug-name').value = plug.name;
      byId('smart-plug-address').value = '192.168.1.50';
      byId('smart-plug-password').value = 'bench-pass';
    };
    fill();
    submit();
    await vi.waitFor(() => expect(byId('smart-plug-register-status').textContent).toBe('Your Owner session could not be verified. Refresh plug status before retrying.'));
    expect(byId('smart-plug-register-fields').disabled).toBe(true);
    byId('smart-plug-setup-retry').click();
    await vi.waitFor(() => expect(byId('smart-plug-register-fields').disabled).toBe(false));

    fill();
    submit();
    await vi.waitFor(() => expect(byId('smart-plug-register-status').textContent).toBe('Couldn’t confirm registration. Refresh to check the plug list, then re-enter the password if you retry.'));
    expect(byId('smart-plug-register-fields').disabled).toBe(true);
    byId('smart-plug-setup-retry').click();
    await vi.waitFor(() => expect(byId('smart-plug-register-fields').disabled).toBe(false));

    vi.useFakeTimers();
    const stuck = deferred();
    api.mockReturnValueOnce(stuck.pending);
    fill();
    submit();
    await vi.advanceTimersByTimeAsync(15000);
    expect(byId('smart-plug-register-status').textContent).toBe('Couldn’t confirm registration. Refresh to check the plug list, then re-enter the password if you retry.');
    expect(byId('smart-plug-register-fields').disabled).toBe(true);
  });

  it('offers sanitized setup readiness and does not expose malformed device responses', async () => {
    const { api, load } = fixture({ activeFlag: true });
    api.mockResolvedValueOnce(snapshot(null, [], false))
      .mockResolvedValueOnce(snapshot(null, [{ ...plug, model: 'private upstream model info' }]));
    await load();
    await vi.waitFor(() => expect(byId('smart-plug-setup-status').textContent).toBe('Smart plug setup is unavailable on this server. Check the server’s local-plug setting, then refresh status.'));
    expect(byId('smart-plug-register').hidden).toBe(true);
    expect(byId('smart-plug-inventory-heading').textContent).toBe('Registered plugs');
    byId('smart-plug-setup-retry').click();
    await vi.waitFor(() => expect(byId('smart-plug-setup-status').textContent).toContain('Couldn’t load plug status'));
    expect(document.body.textContent).not.toContain('private upstream model info');
  });

  it('removes an unlinked plug after confirmation, omits remove on reserved plugs, and restores focus', async () => {
    const { api, confirm, load } = fixture({ activeFlag: true });
    const third = { ...plug, id: 'plug-3', name: 'Third bulb' };
    api.mockResolvedValueOnce(snapshot(link, [plug, spare, third]));
    await load();
    await featureReady();
    expect(byId('smart-plug-setup-status').textContent).toBe('Ready to add a local bench plug.');
    expect(byId('smart-plug-inventory-heading').textContent).toBe('Registered plugs (3 of 20)');
    const items = document.querySelectorAll('#smart-plug-list li');
    expect(items[0].textContent).toContain('S4PL-00116US · Reserved (Ventilation) · Stop sync to remove');
    expect(items[0].querySelector('[data-plug-remove]')).toBeNull();
    expect(items[1].textContent).toContain('S4PL-00116US · Available');
    const removeSpare = items[1].querySelector('[data-plug-remove="plug-2"]');
    expect(removeSpare.getAttribute('aria-label')).toBe('Remove Spare bulb');

    confirm.mockResolvedValueOnce(false);
    removeSpare.focus();
    removeSpare.click();
    await vi.waitFor(() => expect(confirm).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(removeSpare.getAttribute('aria-disabled')).toBe('false'));
    expect(confirm.mock.calls[0][0]).toEqual({
      title: 'Remove registered plug?',
      confirmLabel: 'Remove plug',
      variant: 'danger',
      message: 'Remove “Spare bulb” from Gaia? Its saved local address and password will be deleted from this server. Settings on the plug itself will not change.'
    });
    expect(callsFor(api, 'DELETE')).toHaveLength(0);

    const removing = deferred();
    api.mockReturnValueOnce(removing.pending);
    removeSpare.focus();
    removeSpare.click();
    await vi.waitFor(() => expect(callsFor(api, 'DELETE')).toHaveLength(1));
    expect(callsFor(api, 'DELETE')[0]).toEqual([`${root}/plugs`, expect.objectContaining({ body: JSON.stringify({ plugId: spare.id }) })]);
    expect(byId('smart-plug-inventory-status').textContent).toBe('Removing plug…');
    removing.release(snapshot(link, [plug, third]));
    await vi.waitFor(() => expect(byId('smart-plug-inventory-status').textContent).toBe('Plug removed.'));
    expect(byId('smart-plug-inventory-heading').textContent).toBe('Registered plugs (2 of 20)');
    expect(document.activeElement).toBe(query('[data-plug-remove="plug-3"]'));

    api.mockResolvedValueOnce(snapshot(link, [plug]));
    query('[data-plug-remove="plug-3"]').click();
    await vi.waitFor(() => expect(byId('smart-plug-inventory-heading').textContent).toBe('Registered plugs (1 of 20)'));
    expect(document.activeElement).toBe(byId('smart-plug-name'));

    // When setup is unavailable (register form hidden), focus falls back to Refresh plug status.
    api.mockResolvedValueOnce(snapshot(null, [spare], false))
      .mockResolvedValueOnce(snapshot(null, [], false));
    byId('smart-plug-setup-retry').click();
    await vi.waitFor(() => expect(query('[data-plug-remove="plug-2"]')).not.toBeNull());
    expect(byId('smart-plug-inventory-status').textContent).toBe('');
    query('[data-plug-remove="plug-2"]').focus();
    query('[data-plug-remove="plug-2"]').click();
    await vi.waitFor(() => expect(byId('smart-plug-inventory-status').textContent).toBe('Plug removed.'));
    expect(byId('smart-plug-inventory-heading').textContent).toBe('Registered plugs');
    expect(document.activeElement).toBe(byId('smart-plug-setup-retry'));
  });

  it('handles removal errors and guards confirmation against scope switches', async () => {
    const { api, ctx, confirm, load } = fixture({ activeFlag: true });
    api.mockResolvedValueOnce(snapshot(null, [plug, spare]))
      .mockResolvedValueOnce(response({ code: 'SMART_PLUG_SYNC_BUSY' }, 409))
      .mockResolvedValueOnce(response({ code: 'SMART_PLUG_SYNC_ACTIVE' }, 409))
      .mockResolvedValueOnce(snapshot(null, [plug, spare]))
      .mockResolvedValueOnce(response({ code: 'SMART_PLUG_SYNC_NOT_FOUND' }, 404))
      .mockResolvedValueOnce(snapshot(null, [plug, spare]))
      .mockResolvedValueOnce(response({ error: 'internal failure' }, 500))
      .mockResolvedValueOnce(snapshot(null, [plug, spare]));
    await load();
    await featureReady();

    query('[data-plug-remove="plug-1"]').click();
    await vi.waitFor(() => expect(byId('smart-plug-inventory-status').textContent).toBe('Smart Plug Sync is busy. Wait a moment and try again.'));
    expect(byId('smart-plug-inventory-status').dataset.state).toBe('notice');
    expect(query('[data-plug-remove="plug-1"]').getAttribute('aria-disabled')).toBe('false');

    query('[data-plug-remove="plug-1"]').focus();
    query('[data-plug-remove="plug-1"]').click();
    await vi.waitFor(() => expect(byId('smart-plug-inventory-status').textContent).toBe('Stop the linked schedule and wait for confirmation before removing this plug.'));
    expect(query('[data-plug-remove="plug-1"]').getAttribute('aria-disabled')).toBe('true');
    expect(document.activeElement).toBe(byId('smart-plug-setup-retry'));
    byId('smart-plug-setup-retry').click();
    await vi.waitFor(() => expect(query('[data-plug-remove="plug-1"]').getAttribute('aria-disabled')).toBe('false'));
    expect(byId('smart-plug-inventory-status').textContent).toBe('');

    query('[data-plug-remove="plug-1"]').focus();
    query('[data-plug-remove="plug-1"]').click();
    await vi.waitFor(() => expect(byId('smart-plug-inventory-status').textContent).toBe('This plug is no longer registered. Refresh plug status to check.'));
    expect(query('[data-plug-remove="plug-1"]').getAttribute('aria-disabled')).toBe('true');
    expect(document.activeElement).toBe(byId('smart-plug-setup-retry'));
    byId('smart-plug-setup-retry').click();
    await vi.waitFor(() => expect(query('[data-plug-remove="plug-1"]').getAttribute('aria-disabled')).toBe('false'));

    query('[data-plug-remove="plug-1"]').focus();
    query('[data-plug-remove="plug-1"]').click();
    await vi.waitFor(() => expect(byId('smart-plug-inventory-status').textContent).toBe('Couldn’t confirm plug removal. Refresh plug status to check.'));
    expect(document.body.textContent).not.toContain('internal failure');
    expect(query('[data-plug-remove="plug-1"]').getAttribute('aria-disabled')).toBe('true');
    expect(document.activeElement).toBe(byId('smart-plug-setup-retry'));
    byId('smart-plug-setup-retry').click();
    await vi.waitFor(() => expect(query('[data-plug-remove="plug-1"]').getAttribute('aria-disabled')).toBe('false'));

    // Focus also moves to Refresh plug status on 503 failure.
    api.mockResolvedValueOnce(response({ code: 'SMART_PLUG_SYNC_UNAVAILABLE' }, 503))
      .mockResolvedValueOnce(snapshot(null, [plug, spare]));
    query('[data-plug-remove="plug-1"]').focus();
    query('[data-plug-remove="plug-1"]').click();
    await vi.waitFor(() => expect(byId('smart-plug-inventory-status').textContent).toBe('Couldn’t confirm plug removal. Refresh plug status to check.'));
    expect(document.activeElement).toBe(byId('smart-plug-setup-retry'));
    byId('smart-plug-setup-retry').click();
    await vi.waitFor(() => expect(query('[data-plug-remove="plug-1"]').getAttribute('aria-disabled')).toBe('false'));

    const pendingConfirm = deferred();
    confirm.mockReturnValueOnce(pendingConfirm.pending);
    query('[data-plug-remove="plug-1"]').click();
    ctx.state.activeTerrarium = other;
    syncSmartPlugSync(ctx);
    pendingConfirm.release(true);
    await pendingConfirm.pending;
    expect(callsFor(api, 'DELETE')).toHaveLength(5);
  });

  it('preserves focus on a surviving Remove button across rebuilds and recovers when refreshed away or reserved', async () => {
    const { api, load } = fixture({ activeFlag: true });
    const third = { ...plug, id: 'plug-3', name: 'Third bulb' };
    api.mockResolvedValueOnce(snapshot(null, [plug, spare, third]));
    await load();
    await featureReady();

    // Start removing plug-1, then move focus to surviving plug-2 Remove button while DELETE is in flight.
    const removing = deferred();
    api.mockReturnValueOnce(removing.pending);
    query('[data-plug-remove="plug-1"]').click();
    await vi.waitFor(() => expect(callsFor(api, 'DELETE')).toHaveLength(1));
    query('[data-plug-remove="plug-2"]').focus();
    removing.release(snapshot(null, [spare, third]));
    await vi.waitFor(() => expect(byId('smart-plug-inventory-heading').textContent).toBe('Registered plugs (2 of 20)'));
    expect(document.activeElement).toBe(query('[data-plug-remove="plug-2"]'));

    // External refresh reserves focused plug-2 (removing its Remove button) -> focus moves cleanly to neighbor plug-3.
    const pollRead = deferred();
    api.mockReturnValueOnce(pollRead.pending);
    byId('smart-plug-setup-retry').click();
    query('[data-plug-remove="plug-2"]').focus();
    pollRead.release(snapshot({ ...link, plugId: spare.id }, [spare, third]));
    await vi.waitFor(() => expect(query('[data-plug-remove="plug-2"]')).toBeNull());
    expect(document.activeElement).toBe(query('[data-plug-remove="plug-3"]'));

    // External refresh removes the last removable plug (plug-3) -> focus falls back to #smart-plug-name.
    const pollRead2 = deferred();
    api.mockReturnValueOnce(pollRead2.pending);
    byId('smart-plug-setup-retry').click();
    query('[data-plug-remove="plug-3"]').focus();
    pollRead2.release(snapshot({ ...link, plugId: spare.id }, [spare]));
    await vi.waitFor(() => expect(query('[data-plug-remove="plug-3"]')).toBeNull());
    expect(document.activeElement).toBe(byId('smart-plug-name'));
  });

  it('disambiguates legacy duplicate plug display names across inventory, picker, and danger remove confirmation', async () => {
    const first = { id: 'plug-111111', name: 'Bench bulb', model: 'S4PL-00116US' };
    const second = { id: 'plug-222222', name: 'Bench bulb', model: 'S4PL-00116US' };
    const { api, confirm, load } = fixture({ activeFlag: true });
    api.mockResolvedValueOnce(snapshot(null, [first, second]));
    await load();
    await featureReady();

    const rows = document.querySelectorAll('#smart-plug-list li');
    expect(rows[0].querySelector('strong').textContent).toBe('Bench bulb (111111)');
    expect(rows[1].querySelector('strong').textContent).toBe('Bench bulb (222222)');
    expect(rows[0].querySelector('[data-plug-remove]').getAttribute('aria-label')).toBe('Remove Bench bulb (111111)');
    expect(rows[1].querySelector('[data-plug-remove]').getAttribute('aria-label')).toBe('Remove Bench bulb (222222)');

    confirm.mockResolvedValueOnce(false);
    rows[1].querySelector('[data-plug-remove]').click();
    await vi.waitFor(() => expect(confirm).toHaveBeenCalledTimes(1));
    expect(confirm.mock.calls[0][0]).toEqual({
      title: 'Remove registered plug?',
      confirmLabel: 'Remove plug',
      variant: 'danger',
      message: 'Remove “Bench bulb (222222)” from Gaia? Its saved local address and password will be deleted from this server. Settings on the plug itself will not change.'
    });
    await vi.waitFor(() => expect(rows[1].querySelector('[data-plug-remove]').getAttribute('aria-disabled')).toBe('false'));

    // Also verify Fans & Ventilation picker options use the disambiguated labels.
    api.mockResolvedValueOnce(snapshot(null, [first, second]));
    byId('setup-panel').hidden = true;
    byId('fan-panel').hidden = false;
    await fanReady();
    const options = Array.from(query('#smart-plug-fan-section [data-plug-choice]').options).map(opt => opt.textContent);
    expect(options).toEqual(['Choose a plug', 'Bench bulb (111111)', 'Bench bulb (222222)']);
  });

  it('guarantees unique rendered labels across adversarial collisions in inventory, picker, and confirm dialog', async () => {
    const first = { id: 'p-111111', name: 'Bench bulb', model: 'S4PL-00116US' };
    const second = { id: 'p-222222', name: 'Bench bulb', model: 'S4PL-00116US' };
    const third = { id: 'p-333333', name: 'Bench bulb (111111)', model: 'S4PL-00116US' };
    const { api, confirm, load } = fixture({ activeFlag: true });
    api.mockResolvedValueOnce(snapshot(null, [first, second, third]));
    await load();
    await featureReady();

    const rows = Array.from(document.querySelectorAll('#smart-plug-list li'));
    const labels = rows.map(row => row.querySelector('strong').textContent);
    const ariaLabels = rows.map(row => row.querySelector('[data-plug-remove]').getAttribute('aria-label'));
    expect(new Set(labels.map(label => label.trim().toLowerCase())).size).toBe(3);
    expect(new Set(ariaLabels.map(label => label.trim().toLowerCase())).size).toBe(3);
    expect(labels).toEqual(['Bench bulb (p-111111)', 'Bench bulb (222222)', 'Bench bulb (111111) (p-333333)']);

    confirm.mockResolvedValueOnce(false);
    rows[2].querySelector('[data-plug-remove]').click();
    await vi.waitFor(() => expect(confirm).toHaveBeenCalledTimes(1));
    expect(confirm.mock.calls[0][0].message).toContain(`Remove “${labels[2]}” from Gaia?`);
    await vi.waitFor(() => expect(rows[2].querySelector('[data-plug-remove]').getAttribute('aria-disabled')).toBe('false'));

    api.mockResolvedValueOnce(snapshot(null, [first, second, third]));
    byId('setup-panel').hidden = true;
    byId('fan-panel').hidden = false;
    await fanReady();
    const pickerLabels = Array.from(query('#smart-plug-fan-section [data-plug-choice]').options).slice(1).map(opt => opt.textContent);
    expect(pickerLabels).toEqual(labels);
    expect(new Set(pickerLabels.map(label => label.trim().toLowerCase())).size).toBe(3);

    // Whitespace-equivalent names ('Bench bulb' vs 'Bench  bulb') and 4-plug matching-tail + literal '(#1)' collisions stay strictly unique.
    const normalizeAccName = value => value.trim().replace(/\s+/g, ' ').toLowerCase();
    const wsA = { id: 'ws-111111', name: 'Bench bulb', model: 'S4PL-00116US' };
    const wsB = { id: 'ws-222222', name: 'Bench  bulb', model: 'S4PL-00116US' };
    api.mockResolvedValueOnce(snapshot(null, [wsA, wsB]));
    byId('fan-panel').hidden = true;
    byId('setup-panel').hidden = false;
    await vi.waitFor(() => expect(document.querySelectorAll('#smart-plug-list li')).toHaveLength(2));
    const wsAria = Array.from(document.querySelectorAll('[data-plug-remove]')).map(btn => normalizeAccName(btn.getAttribute('aria-label')));
    expect(new Set(wsAria).size).toBe(2);

    const four = [
      { id: 'a-123456789012', name: 'Bench bulb', model: 'S4PL-00116US' },
      { id: 'b-123456789012', name: 'Bench bulb', model: 'S4PL-00116US' },
      { id: 'c-000000000001', name: 'Bench bulb (a-123456789012)', model: 'S4PL-00116US' },
      { id: 'd-000000000002', name: 'Bench bulb (#1)', model: 'S4PL-00116US' }
    ];
    api.mockResolvedValueOnce(snapshot(null, four));
    byId('smart-plug-setup-retry').click();
    await vi.waitFor(() => expect(document.querySelectorAll('#smart-plug-list li')).toHaveLength(4));
    const fourAria = Array.from(document.querySelectorAll('[data-plug-remove]')).map(btn => normalizeAccName(btn.getAttribute('aria-label')));
    expect(new Set(fourAria).size).toBe(4);
  });

  it('restores focus to the surviving Remove button after cancel or 409 BUSY approval when a background refresh rebuilt the list while the modal was open', async () => {
    const { api, confirm, load } = fixture({ activeFlag: true });
    const third = { ...plug, id: 'plug-3', name: 'Third bulb' };
    api.mockResolvedValueOnce(snapshot(null, [plug, spare, third]));
    await load();
    await featureReady();

    // Start an in-flight status read, then open Remove confirmation before the read settles.
    const inFlightRead = deferred();
    api.mockReturnValueOnce(inFlightRead.pending);
    byId('smart-plug-setup-retry').click();
    await vi.waitFor(() => expect(callsFor(api, 'GET')).toHaveLength(2));

    const modal = deferred();
    confirm.mockReturnValueOnce(modal.pending);
    const originalRemoveSpare = query('[data-plug-remove="plug-2"]');
    originalRemoveSpare.focus();
    originalRemoveSpare.click();
    await vi.waitFor(() => expect(confirm).toHaveBeenCalledTimes(1));

    // In-flight read completes while the dialog is open, dropping plug-3 and detaching originalRemoveSpare.
    inFlightRead.release(snapshot(null, [plug, spare]));
    await vi.waitFor(() => expect(document.querySelectorAll('#smart-plug-list li')).toHaveLength(2));
    expect(originalRemoveSpare.isConnected).toBe(false);
    document.body.focus();

    // Canceling the dialog recovers focus to the new surviving Remove button for plug-2 (not document.body).
    modal.release(false);
    await vi.waitFor(() => expect(query('[data-plug-remove="plug-2"]').getAttribute('aria-disabled')).toBe('false'));
    expect(document.activeElement).toBe(query('[data-plug-remove="plug-2"]'));

    // Same background rebuild race on APPROVAL + 409 SMART_PLUG_SYNC_BUSY -> focus stays on surviving Remove button.
    const inFlightRead2 = deferred();
    api.mockReturnValueOnce(inFlightRead2.pending);
    byId('smart-plug-setup-retry').click();
    await vi.waitFor(() => expect(callsFor(api, 'GET')).toHaveLength(3));

    const modal2 = deferred();
    confirm.mockReturnValueOnce(modal2.pending);
    const secondRemoveSpare = query('[data-plug-remove="plug-2"]');
    secondRemoveSpare.focus();
    secondRemoveSpare.click();
    await vi.waitFor(() => expect(confirm).toHaveBeenCalledTimes(2));

    inFlightRead2.release(snapshot(null, [plug, spare, third]));
    await vi.waitFor(() => expect(document.querySelectorAll('#smart-plug-list li')).toHaveLength(3));
    expect(secondRemoveSpare.isConnected).toBe(false);
    document.body.focus();

    api.mockResolvedValueOnce(response({ code: 'SMART_PLUG_SYNC_BUSY' }, 409));
    modal2.release(true);
    await vi.waitFor(() => expect(byId('smart-plug-inventory-status').textContent).toBe('Smart Plug Sync is busy. Wait a moment and try again.'));
    expect(query('[data-plug-remove="plug-2"]').getAttribute('aria-disabled')).toBe('false');
    expect(document.activeElement).toBe(query('[data-plug-remove="plug-2"]'));
  });

  it('surfaces static host-policy recovery guidance while continuing to drop arbitrary upstream reason strings', async () => {
    const { api, load } = fixture({ activeFlag: true, surface: 'fans' });
    api.mockResolvedValueOnce(snapshot({ ...link, status: 'attention', reason: 'host-policy' }, [plug]));
    await load();
    const status = () => query('#smart-plug-fan-section [data-plug-status]');
    await vi.waitFor(() => expect(status().textContent).toContain('earlier server host list'));
    expect(status().dataset.state).toBe('attention');
    expect(status().textContent).toContain('Needs attention');
    expect(status().textContent).toContain('Isolate the test bulb, click Stop sync first, then restore that host list on the server to verify disarm.');

    // Arbitrary upstream reason strings are never shown and fall back to generic attention guidance.
    api.mockResolvedValueOnce(snapshot({ ...link, status: 'attention', reason: 'sensitive upstream detail' }, [plug]));
    byId('fan-panel').hidden = true;
    byId('setup-panel').hidden = false;
    await vi.waitFor(() => expect(query('#smart-plug-setup-assignment [data-plug-status]').textContent).toContain('Gaia couldn’t verify the schedule.'));
    expect(document.body.textContent).not.toContain('sensitive upstream detail');
  });
});

describe('Smart Plug Sync saved-timing lifecycle', () => {
  it('requires a clean saved daily timing, a registered selection, and an isolated-bulb confirmation', async () => {
    const timings = [fan];
    const { api, confirm, load } = fixture({ activeFlag: true, surface: 'fans', timings });
    await load();
    await fanReady();
    expect(document.querySelectorAll('#smart-plug-fan-section [data-plug-toggle]')).toHaveLength(1);
    fanSwitch().click();
    expect(document.activeElement).toBe(query('#smart-plug-fan-section [data-plug-choice]'));
    expect(confirm).not.toHaveBeenCalled();
    choosePlug();
    const end = query('.input-end');
    end.value = '19:00';
    end.dispatchEvent(new Event('input', { bubbles: true }));
    fanSwitch().click();
    expect(confirm).not.toHaveBeenCalled();
    expect(query('#smart-plug-fan-section [data-plug-help]').textContent).toContain('Save changes to this schedule');
    end.value = fan.end_time;
    end.dispatchEvent(new Event('input', { bubbles: true }));
    api.mockResolvedValueOnce(snapshot(link));
    fanSwitch().click();
    await vi.waitFor(() => expect(query('#smart-plug-fan-section [data-plug-status]').textContent).toContain('Pending'));
    const [url, options] = callsFor(api, 'PUT')[0];
    const body = JSON.parse(options.body);
    expect(url).toBe(`${root}/binding?terrarium=${enclosure}`);
    expect(body).toEqual({ target: 'ventilation', plugId: plug.id, bulbOnly: true,
      expectedSchedule: { intervals: [{ start: fan.start_time, end: fan.end_time }], timezone } });
    const { start: displayedStart, end: displayedEnd } = body.expectedSchedule.intervals[0];
    const displayedZone = body.expectedSchedule.timezone;
    expect(confirm.mock.calls[0][0]).toMatchObject({
      message: expect.stringContaining(`Ventilation (1 daily cycle: ${displayedStart}–${displayedEnd}, ${displayedZone})`),
      acknowledge: { label: expect.stringContaining('physically separate') }
    });
    expect(fanSwitch().checked).toBe(true);
  });

  it.each([undefined, null, 'Invalid/Time_Zone', '+04:00', ' UTC '])('refuses to open an unlinked confirmation with unverified time zone %s', async zone => {
    const { api, confirm, load } = fixture({ activeFlag: true, surface: 'fans' });
    api.mockResolvedValueOnce(response({ available: true, plugs: [plug], bindings: [], ...(zone !== undefined && { timezone: zone }) }));
    await load();
    await vi.waitFor(() => expect(query('#smart-plug-fan-section [data-plug-target-status]').textContent).toMatch(/verified Gaia time zone/));
    choosePlug();
    expect(query('#smart-plug-fan-section [data-plug-choice]').disabled).toBe(true);
    expect(fanSwitch().getAttribute('aria-disabled')).toBe('true');
    fanSwitch().click();
    expect(confirm).not.toHaveBeenCalled();
    expect(callsFor(api, 'PUT')).toHaveLength(0);
  });

  it.each([{ action: 'OFF' }, { max_intensity_pct: 0 }, { timing_mode: 'instant' }])('refuses an unsafe saved timing %o even with a verified time zone', async invalid => {
    const { api, confirm, load } = fixture({ activeFlag: true, surface: 'fans', timings: [{ ...fan, ...invalid }] });
    await load();
    await vi.waitFor(() => expect(query('#smart-plug-fan-section [data-plug-help]').textContent).toMatch(/distinct start and end times and positive intensity/));
    choosePlug();
    expect(fanSwitch().getAttribute('aria-disabled')).toBe('true');
    fanSwitch().click();
    expect(confirm).not.toHaveBeenCalled();
    expect(callsFor(api, 'PUT')).toHaveLength(0);
  });

  it('keeps linked status and safe stop available when the time zone is unavailable', async () => {
    const { api, confirm, load } = fixture({ activeFlag: true, surface: 'fans' });
    api.mockResolvedValueOnce(snapshot({ ...link, status: 'synced' }, [plug], true, null))
      .mockResolvedValueOnce(snapshot({ ...link, status: 'stop_pending' }, [plug], true, null));
    await load();
    await fanReady();
    const status = () => query('#smart-plug-fan-section [data-plug-status]').textContent;
    expect(status()).toContain('Synced');
    fanSwitch().click();
    await vi.waitFor(() => expect(status()).toContain('Stop pending'));
    expect(callsFor(api, 'DELETE')).toHaveLength(1);
    expect(confirm).not.toHaveBeenCalled();
  });

  it('reports an ineligible schedule without exposing upstream details and permits retry', async () => {
    const { api, confirm, load } = fixture({ activeFlag: true, surface: 'fans' });
    api.mockResolvedValueOnce(snapshot()).mockResolvedValueOnce(response({ code: 'SMART_PLUG_SYNC_TIMING_INELIGIBLE', detail: 'private upstream detail' }, 400));
    await load(); await fanReady(); choosePlug(); fanSwitch().click();
    const status = query('#smart-plug-fan-section [data-plug-target-status]');
    await vi.waitFor(() => expect(status.textContent).toBe('This schedule can’t be linked. Update and save the daily cycles, then confirm again.'));
    expect(status.dataset.state).toBe('notice');
    expect(document.body.textContent).not.toContain('private upstream detail');
    api.mockResolvedValueOnce(snapshot(link));
    fanSwitch().click();
    await vi.waitFor(() => expect(fanSwitch().checked).toBe(true));
    expect(confirm).toHaveBeenCalledTimes(2);
  });

  it.each([[400, 'UNKNOWN'], [409, 'SMART_PLUG_SYNC_TIMING_INELIGIBLE']])('retains the refresh requirement for a different refusal (%s, %s)', async (status, code) => {
    const { api, load } = fixture({ activeFlag: true, surface: 'fans' });
    api.mockResolvedValueOnce(snapshot()).mockResolvedValueOnce(response({ code }, status));
    await load();
    await fanReady();
    choosePlug();
    fanSwitch().click();
    await vi.waitFor(() => expect(query('#smart-plug-fan-section [data-plug-target-status]').textContent).toContain('Refresh plug status before trying again.'));
    expect(query('#smart-plug-fan-section [data-plug-retry]').hidden).toBe(false);
    expect(fanSwitch().getAttribute('aria-disabled')).toBe('true');
  });

  it('keeps a timing conflict latched across status refresh and view changes until a fresh page confirms new hours', async () => {
    const { api, ctx, confirm, load } = fixture({ activeFlag: true, surface: 'fans' });
    api.mockResolvedValueOnce(snapshot()).mockResolvedValueOnce(response({ code: 'SMART_PLUG_SYNC_TIMING_CHANGED', error: 'private upstream detail' }, 409));
    await load();
    await fanReady();
    choosePlug();
    fanSwitch().click();
    const status = () => query('#smart-plug-fan-section [data-plug-target-status]').textContent;
    const changed = 'The saved schedule changed. Reload this page to review it and confirm again.';
    await vi.waitFor(() => expect(status()).toBe(changed));
    expect(document.body.textContent).not.toContain('private upstream detail');
    expect(callsFor(api, 'GET')).toHaveLength(1);
    expect(callsFor(api, 'PUT')).toHaveLength(1);

    byId('fan-panel').hidden = true;
    byId('setup-panel').hidden = false;
    await featureReady();
    byId('smart-plug-setup-retry').click();
    await vi.waitFor(() => expect(callsFor(api, 'GET')).toHaveLength(3));
    byId('setup-panel').hidden = true;
    byId('fan-panel').hidden = false;
    await vi.waitFor(() => expect(callsFor(api, 'GET')).toHaveLength(4));
    expect(status()).toBe(changed);
    choosePlug();
    expect(fanSwitch().getAttribute('aria-disabled')).toBe('true');
    fanSwitch().click();
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(callsFor(api, 'PUT')).toHaveLength(1);

    ctx.state.activeTerrarium = other;
    ctx.state.baselineFormTerrarium = other;
    syncSmartPlugSync(ctx);
    await fanReady();
    expect(status()).not.toContain(changed);
    ctx.state.activeTerrarium = enclosure;
    ctx.state.baselineFormTerrarium = enclosure;
    syncSmartPlugSync(ctx);
    await vi.waitFor(() => expect(status()).toBe(changed));

    lifecycle.abort();
    const fresh = fixture({ activeFlag: true, surface: 'fans', timings: [{ ...fan, end_time: '19:00' }] });
    const approval = deferred();
    fresh.confirm.mockReturnValueOnce(approval.pending);
    await fresh.load();
    await fanReady();
    expect(fresh.confirm).not.toHaveBeenCalled();
    choosePlug();
    fresh.api.mockResolvedValueOnce(snapshot(link));
    fanSwitch().click();
    expect(fresh.confirm.mock.calls[0][0].message).toContain(`17:00–19:00, ${timezone}`);
    expect(callsFor(fresh.api, 'PUT')).toHaveLength(0);
    approval.release(true);
    await vi.waitFor(() => expect(callsFor(fresh.api, 'PUT')).toHaveLength(1));
    expect(JSON.parse(callsFor(fresh.api, 'PUT')[0][1].body).expectedSchedule).toEqual({ intervals: [{ start: '17:00', end: '19:00' }], timezone });
  });

  it('does not arm when the timing changes while the confirmation is open', async () => {
    const { api, confirm, load } = fixture({ activeFlag: true, surface: 'fans' });
    const dialog = deferred();
    confirm.mockReturnValueOnce(dialog.pending);
    await load();
    await fanReady();
    choosePlug();
    fanSwitch().click();
    query('.input-end').value = '18:45';
    dialog.release(true);
    await vi.waitFor(() => expect(query('#smart-plug-fan-section [data-plug-help]').textContent).toContain('Save changes to this schedule'));
    expect(callsFor(api, 'PUT')).toHaveLength(0);
  });

  it.each([[409, 'SMART_PLUG_SYNC_TIMING_CHANGED'], [400, 'SMART_PLUG_SYNC_TIMING_INELIGIBLE']])('does not apply a %s timing response that finishes decoding after a scope switch', async (status, code) => {
    const { api, ctx, load } = fixture({ activeFlag: true, surface: 'fans' });
    await load();
    await fanReady();
    const conflict = deferred();
    const json = vi.fn(() => conflict.pending);
    api.mockResolvedValueOnce({ ok: false, status, json });
    choosePlug();
    fanSwitch().click();
    await vi.waitFor(() => expect(json).toHaveBeenCalledTimes(1));
    ctx.state.activeTerrarium = other;
    ctx.state.baselineFormTerrarium = other;
    syncSmartPlugSync(ctx);
    await fanReady();

    conflict.release({ code });
    await conflict.pending;
    for (const id of [other, enclosure]) {
      ctx.state.activeTerrarium = id;
      ctx.state.baselineFormTerrarium = id;
      syncSmartPlugSync(ctx);
      await fanReady();
      expect(query('#smart-plug-fan-section [data-plug-target-status]').textContent).not.toMatch(/Reload this page|can’t be linked/);
    }
    expect(callsFor(api, 'PUT')).toHaveLength(1);
  });

  it('refreshes after a linked save, keeps stop pending reserved, and refreshes boundedly while visible', async () => {
    const { api, ctx, load } = fixture({ activeFlag: true, surface: 'fans' });
    api.mockResolvedValueOnce(snapshot({ ...link, status: 'synced', output: true, reason: 'sensitive device reply' }, [plug, spare]));
    await load();
    await fanReady();
    const status = () => query('#smart-plug-fan-section [data-plug-status]');
    expect(status().textContent).toContain('Synced');
    expect(status().textContent).not.toContain('sensitive device reply');
    const read = deferred();
    api.mockReturnValueOnce(read.pending);
    smartPlugScheduleSaved(ctx, enclosure);
    expect(status().textContent).toContain('Pending');
    expect(status().textContent).not.toContain('Synced');
    read.release(snapshot({ ...link, status: 'attention' }, [plug, spare]));
    await vi.waitFor(() => expect(status().textContent).toContain('Needs attention'));
    vi.useFakeTimers();
    api.mockResolvedValueOnce(snapshot({ ...link, status: 'stop_pending' }, [plug, spare]));
    fanSwitch().click();
    await vi.advanceTimersByTimeAsync(0);
    expect(callsFor(api, 'DELETE')[0]).toEqual([`${root}/binding?terrarium=${enclosure}`, expect.objectContaining({ body: JSON.stringify({ target: 'ventilation', bindingId: 'binding-1' }) })]);
    expect(status().textContent).toContain('Stop pending');
    expect(status().textContent).toContain('Unplug the test load if you need it to stop now.');
    expect(query('#smart-plug-fan-section [data-plug-picker]').hidden).toBe(true);
    expect(fanSwitch().getAttribute('aria-disabled')).toBe('true');
    api.mockResolvedValueOnce(snapshot(null, [plug, spare]));
    await vi.advanceTimersByTimeAsync(7999);
    expect(callsFor(api, 'GET')).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(callsFor(api, 'GET')).toHaveLength(3);
    expect(fanSwitch().checked).toBe(false);
    expect(query('#smart-plug-fan-section [data-plug-picker]').hidden).toBe(false);
  });

  it('ignores a stale binding reply after switching terrariums and aborts when hidden or losing Owner access', async () => {
    const { api, ctx, load } = fixture({ activeFlag: true, surface: 'fans' });
    await load();
    await fanReady();
    const old = deferred();
    api.mockReturnValueOnce(old.pending);
    choosePlug();
    fanSwitch().click();
    await vi.waitFor(() => expect(callsFor(api, 'PUT')).toHaveLength(1));
    api.mockResolvedValueOnce(snapshot({ ...link, status: 'stop_pending' }));
    ctx.state.activeTerrarium = other;
    ctx.state.baselineFormTerrarium = other;
    syncSmartPlugSync(ctx);
    expect(callsFor(api, 'PUT')[0][1].signal.aborted).toBe(true);
    old.release(snapshot({ ...link, status: 'synced' }));
    await vi.waitFor(() => expect(query('#smart-plug-fan-section [data-plug-help]').textContent).toContain('All registered plugs are linked'));
    expect(fanSwitch().checked).toBe(false);
    expect(fanSwitch().getAttribute('aria-disabled')).toBe('true');
    byId('fan-panel').hidden = true;
    await vi.waitFor(() => expect(query('#smart-plug-fan-section [data-plug-target-control]').hidden).toBe(true));
    const last = deferred();
    api.mockReturnValueOnce(last.pending);
    byId('setup-panel').hidden = false;
    await vi.waitFor(() => expect(callsFor(api, 'GET')).toHaveLength(3));
    ctx.state.auth.authenticated = false;
    await syncExperimentalIdentity(ctx);
    expect(callsFor(api, 'GET')[2][1].signal.aborted).toBe(true);
    last.release(snapshot({ ...link, status: 'synced' }));
    expect(byId('smart-plug-sync-section').hidden).toBe(true);
    expect(byId('smart-plug-list').textContent).toBe('');
  });

  it('scopes only binding URLs, not status, registration, or plug removal', async () => {
    const fetch = vi.fn(async () => response({}));
    const browser = { fetch };
    installScopedFetch({ state: { activeTerrarium: other }, deps: { apiPathForTerrarium: (path, id) => path.includes('?') ? path : `${path}?terrarium=${id}` } }, browser);
    await browser.fetch(root);
    await browser.fetch(`${root}/plugs`, { method: 'POST' });
    await browser.fetch(`${root}/plugs`, { method: 'DELETE' });
    await browser.fetch(`${root}/binding?terrarium=${enclosure}`, { method: 'DELETE' });
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([root, `${root}/plugs`, `${root}/plugs`, `${root}/binding?terrarium=${enclosure}`]);
  });

  it('shows the Setup & Hardware shortcut in Fans only when setup is available with no registered plugs', async () => {
    const { api, switchSettingsSubPage, load } = fixture({ activeFlag: true, surface: 'fans' });
    api.mockResolvedValueOnce(snapshot(null, [], true));
    await load();
    const shortcut = query('#smart-plug-fan-section [data-plug-open-setup]');
    await vi.waitFor(() => expect(shortcut.hidden).toBe(false));
    expect(shortcut.getAttribute('aria-disabled')).toBe('false');

    // Declining dirty-switch confirmation leaves focus unchanged.
    switchSettingsSubPage.mockResolvedValueOnce(false);
    shortcut.focus();
    shortcut.click();
    await vi.waitFor(() => expect(switchSettingsSubPage).toHaveBeenCalledWith('setup-hardware', { syncUrl: true, replaceUrl: false }));
    expect(document.activeElement).toBe(shortcut);

    // Confirming switch focuses #smart-plug-sync-heading while register form is still hidden.
    switchSettingsSubPage.mockImplementationOnce(async () => {
      byId('fan-panel').hidden = true;
      byId('setup-panel').hidden = false;
      return true;
    });
    shortcut.click();
    await vi.waitFor(() => expect(document.activeElement).toBe(byId('smart-plug-sync-heading')));

    // Confirming switch when setup status has already rendered the register form focuses #smart-plug-name.
    api.mockResolvedValueOnce(snapshot(null, [], true))
      .mockResolvedValueOnce(snapshot(null, [], true));
    byId('setup-panel').hidden = true;
    byId('fan-panel').hidden = false;
    await vi.waitFor(() => expect(shortcut.hidden).toBe(false));
    switchSettingsSubPage.mockImplementationOnce(async () => {
      byId('fan-panel').hidden = true;
      byId('setup-panel').hidden = false;
      await featureReady();
      return true;
    });
    shortcut.click();
    await vi.waitFor(() => expect(document.activeElement).toBe(byId('smart-plug-name')));

    // Hidden when plugs exist or when unavailable.
    api.mockResolvedValueOnce(snapshot(null, [plug], true));
    byId('setup-panel').hidden = true;
    byId('fan-panel').hidden = false;
    await fanReady();
    expect(shortcut.hidden).toBe(true);
  });

  it('preserves the fan ID on edits and omits new fan IDs without changing other timing IDs', () => {
    document.body.innerHTML = readFileSync('public/html/12-tab-settings-residents-hardware-camera-soil.html', 'utf8') + fansFragment;
    initBaseline({ deps: { escapeAttr: value => String(value ?? ''), temperatureUnit: () => 'c', temperatureUnitLabel: () => '°C', convertTempC: value => value,
      collectResidentsForBaseline: () => ({}), collectCareProfilesForBaseline: () => [] } });
    const baseline = { schedules: { ventilation: { timer: [fan] }, fogger: [{ ...fan, id: 'original-fog', label: 'Morning fog' }] } };
    populateBaselineForm(baseline);
    query('#table-ventilation .input-start').value = '16:00';
    query('[data-schedule-add="table-ventilation"]').click();
    const newRow = query('#table-ventilation tbody tr:last-child');
    newRow.querySelector('.input-start').value = '07:30';
    newRow.querySelector('.input-desc').value = 'Second synthetic fan';
    const { schedules } = collectBaselineDraftForSave(baseline);
    expect(schedules.ventilation.timer[0]).toMatchObject({ id: fan.id, start_time: '16:00' });
    expect(schedules.ventilation.timer[1]).not.toHaveProperty('id');
    expect(schedules.fogger[0].id).toBe('fogger-morning-fog-1700');
  });
});


describe('multi-target schedule projection', () => {
  it.each(TARGETS)('projects the complete $label schedule and detects added or removed drafts', target => {
    const rows = [{ label: 'first', start_time: '08:00', end_time: '09:00', desc: 'test', max_intensity_pct: 100 }, { label: 'second', start_time: '10:00', end_time: '11:00', desc: 'test', max_intensity_pct: 100 }];
    const schedules = { main_lights: rows, uvb_lights: { timer: rows }, fogger: rows, mist_king: rows, ventilation: { timer: rows } };
    document.body.innerHTML = `<table id="${target.tableId}"><tbody></tbody></table>`;
    const tbody = document.querySelector('tbody');
    rows.forEach(row => {
      const tr = tbody.insertRow();
      for (const [key, selector] of Object.entries(target.fields)) {
        const input = document.createElement('input'); input.className = selector.slice(1); input.value = row[key] ?? ''; tr.insertCell().append(input);
      }
    });
    const model = { doc: document, ctx: { state: { baselineFormTerrarium: enclosure, currentBaseline: { schedules } } }, scope: { terrarium: enclosure }, snapshot: { timezone } };
    expect(scheduleInfo(model, target)).toMatchObject({ clean: true, armable: true, hours: '2 daily cycles: 08:00–09:00, 10:00–11:00' });
    tbody.rows[0].querySelector('.input-start').value = '08:30';
    expect(scheduleInfo(model, target).clean).toBe(false);
    tbody.rows[0].querySelector('.input-start').value = '08:00';
    tbody.insertRow(); expect(scheduleInfo(model, target).clean).toBe(false);
    tbody.deleteRow(2); tbody.deleteRow(1); expect(scheduleInfo(model, target).clean).toBe(false);
    rows[1].start_time = '09:00'; expect(scheduleInfo(model, target).reason).toBe('overlap');
    rows.push(...Array.from({ length: 9 }, () => rows[0])); expect(scheduleInfo(model, target).reason).toBe('limit');
  });
});

function setTargetRows(ctx, target, rows) {
  const schedules = ctx.state.currentBaseline.schedules;
  if (target.key === 'uvb_lights') schedules.uvb_lights = { timer: rows };
  else if (target.key === 'ventilation') schedules.ventilation = { timer: rows };
  else schedules[target.key] = rows;
  const tbody = byId(target.tableId).querySelector('tbody');
  tbody.replaceChildren();
  rows.forEach(row => {
    const tr = tbody.insertRow();
    for (const [key, selector] of Object.entries(target.fields)) {
      const input = document.createElement('input'); input.className = selector.slice(1);
      input.value = row[key] ?? ''; tr.insertCell().append(input);
    }
  });
}

describe('multi-schedule binding', () => {
  it.each(TARGETS)('links two daily cycles under the single $label toggle', async target => {
    const { ctx, api, load } = fixture({ activeFlag: true, surface: 'fans' });
    const rows = [{ ...fan, action: ` ${target.expectedAction} `, max_intensity_pct: target.needsIntensity ? 100 : null },
      { ...fan, start_time: '20:00', end_time: '21:00', action: target.expectedAction, max_intensity_pct: target.needsIntensity ? 100 : null }];
    setTargetRows(ctx, target, rows);
    await load();
    const panel = byId(target.sectionId), toggle = panel.querySelector('[data-plug-toggle]');
    await vi.waitFor(() => expect(toggle.getAttribute('aria-disabled')).toBe('false'));
    expect(panel.querySelectorAll('[data-plug-toggle]')).toHaveLength(1);
    expect(panel.querySelector('[data-plug-hours]').textContent).toBe('2 daily cycles: 17:00–18:30, 20:00–21:00');
    panel.querySelector('[data-plug-choice]').value = plug.id;
    api.mockResolvedValueOnce(snapshot({ id: 'binding-1', terrariumId: enclosure, target: target.key, plugId: plug.id, status: 'synced' }));
    toggle.click();
    await vi.waitFor(() => expect(toggle.checked).toBe(true));
    expect(JSON.parse(callsFor(api, 'PUT')[0][1].body)).toEqual({ target: target.key, plugId: plug.id, bulbOnly: true,
      expectedSchedule: { intervals: [{ start: '17:00', end: '18:30' }, { start: '20:00', end: '21:00' }], timezone } });
  });

  it('filters reserved plugs, preserves duplicate labels, and renders local and remote assignments', async () => {
    const same = { ...spare, name: plug.name };
    const bindings = [{ id: 'binding-fogger', terrariumId: enclosure, target: 'fogger', plugId: plug.id, status: 'synced' }];
    const { ctx, api, load } = fixture({ activeFlag: true, surface: 'fans' });
    setTargetRows(ctx, TARGETS[2], [fan]);
    api.mockResolvedValueOnce(snapshot(bindings, [plug, same]));
    await load(); await fanReady();
    const choice = query('#smart-plug-fan-section [data-plug-choice]');
    expect(Array.from(choice.options).map(option => option.value)).toEqual(['', same.id]);
    expect(choice.options[1].textContent).toContain(same.id);
    const both = [...bindings, { id: 'binding-fan', terrariumId: enclosure, target: 'ventilation', plugId: same.id, status: 'attention', reason: 'legacy-binding' }];
    choice.value = same.id;
    api.mockResolvedValueOnce(snapshot(both, [plug, same]));
    fanSwitch().click();
    await vi.waitFor(() => expect(query('#smart-plug-fan-section [data-plug-status]').textContent).toContain('older schedule format'));
    const uvb = TARGETS[1]; setTargetRows(ctx, uvb, [fan]); syncSmartPlugSync(ctx);
    expect(byId(uvb.sectionId).querySelector('[data-plug-help]').textContent).toContain('All registered plugs are linked');
    expect(byId(uvb.sectionId).querySelector('[data-plug-open-setup]').hidden).toBe(false);
    api.mockResolvedValueOnce(snapshot([...both, { id: 'binding-remote', terrariumId: other, target: 'ventilation', plugId: 'plug-3', status: 'synced' }], [plug, same, { ...plug, id: 'plug-3' }]));
    byId('fan-panel').hidden = true; byId('setup-panel').hidden = false;
    await vi.waitFor(() => expect(query('#smart-plug-assignment-list').children).toHaveLength(3));
    expect(query('#smart-plug-assignment-list').querySelectorAll('[data-plug-stop]:not([hidden])')).toHaveLength(2);
    expect(query('#smart-plug-assignment-list').textContent).toContain('Linked in another enclosure');
    expect(byId('smart-plug-list').textContent).toContain('Reserved (Fogger)');
    expect(byId('smart-plug-list').textContent).toContain('Reserved (Ventilation, another enclosure)');
    api.mockResolvedValueOnce(snapshot(both.slice(1), [plug, same, { ...plug, id: 'plug-3' }]));
    query('[data-plug-stop][data-plug-target="fogger"]').click();
    await vi.waitFor(() => expect(callsFor(api, 'DELETE')).toHaveLength(1));
    expect(JSON.parse(callsFor(api, 'DELETE')[0][1].body)).toEqual({ target: 'fogger', bindingId: 'binding-fogger' });
  });
});


describe('binding identity and assignment focus', () => {
  it('rejects a stale displayed binding id and stops only the current identity', async () => {
    const replacement = { ...link, id: 'replacement' };
    const { api, load } = fixture({ activeFlag: true });
    api.mockResolvedValueOnce(snapshot(replacement));
    await load(); await featureReady();
    const button = query('[data-plug-stop]');
    button.dataset.plugBindingId = 'old-binding';
    button.click();
    expect(callsFor(api, 'DELETE')).toHaveLength(0);
    button.dataset.plugBindingId = replacement.id;
    api.mockResolvedValueOnce(snapshot({ ...replacement, status: 'stop_pending' }));
    button.click();
    await vi.waitFor(() => expect(callsFor(api, 'DELETE')).toHaveLength(1));
    expect(JSON.parse(callsFor(api, 'DELETE')[0][1].body)).toEqual({ target: 'ventilation', bindingId: 'replacement' });
  });

  it('preserves the focused live status node through stop and polling, then restores focus', async () => {
    const { api, load } = fixture({ activeFlag: true });
    api.mockResolvedValueOnce(snapshot({ ...link, status: 'synced' }));
    await load(); await featureReady();
    const button = query('[data-plug-stop]');
    const status = query('#smart-plug-assignment-list [data-plug-status]');
    button.focus(); expect(document.activeElement).toBe(button);
    vi.useFakeTimers();
    api.mockResolvedValueOnce(snapshot({ ...link, status: 'stop_pending' }));
    button.click();
    await vi.advanceTimersByTimeAsync(0);
    expect(status.textContent).toContain('Stop pending');
    expect(button.hidden).toBe(true);
    expect(document.activeElement).toBe(status);
    api.mockResolvedValueOnce(snapshot({ ...link, status: 'attention', reason: 'legacy-binding' }));
    await vi.advanceTimersByTimeAsync(8000);
    expect(status.textContent).toContain('older schedule format');
    expect(query('#smart-plug-assignment-list [data-plug-status]')).toBe(status);
    expect(document.activeElement).toBe(status);
    api.mockResolvedValueOnce(snapshot());
    await vi.advanceTimersByTimeAsync(8000);
    expect(query('#smart-plug-assignment-list [data-plug-status]')).toBeNull();
    expect(document.activeElement).toBe(byId('smart-plug-setup-retry'));
  });

  it.each([undefined, '', '   '])('rejects an invalid binding id %j', async id => {
    const { api, load } = fixture({ activeFlag: true });
    api.mockResolvedValueOnce(snapshot({ ...link, id }));
    await load();
    await vi.waitFor(() => expect(byId('smart-plug-setup-status').textContent).toContain('Couldn’t load plug status'));
    expect(byId('smart-plug-setup-assignment').hidden).toBe(true);
  });

  it('keeps focus on a surviving assignment when an earlier assignment completes and disappears', async () => {
    vi.useFakeTimers();
    const first = { id: 'binding-a', terrariumId: enclosure, target: 'ventilation', plugId: plug.id, status: 'stop_pending' };
    const second = { id: 'binding-b', terrariumId: enclosure, target: 'main_lights', plugId: spare.id, status: 'synced' };
    const { api, load } = fixture({ activeFlag: true });
    api.mockResolvedValueOnce(snapshot([first, second], [plug, spare]));
    await load();
    await vi.advanceTimersByTimeAsync(0);
    const secondStatus = query('[data-plug-assignment-id="binding-b"] [data-plug-status]');
    const secondItem = query('[data-plug-assignment-id="binding-b"]');
    secondStatus.focus();
    expect(document.activeElement).toBe(secondStatus);
    api.mockResolvedValueOnce(snapshot([second], [plug, spare]));
    await vi.advanceTimersByTimeAsync(8000);
    expect(byId('smart-plug-assignment-list').children).toHaveLength(1);
    expect(byId('smart-plug-assignment-list').children[0]).toBe(secondItem);
    expect(document.activeElement).toBe(secondStatus);
  });

  it('rejects duplicate binding ids', async () => {
    const { api, load } = fixture({ activeFlag: true });
    api.mockResolvedValueOnce(snapshot([link, { ...link, target: 'fogger', plugId: spare.id }], [plug, spare]));
    await load();
    await vi.waitFor(() => expect(byId('smart-plug-setup-status').textContent).toContain('Couldn’t load plug status'));
  });
});
