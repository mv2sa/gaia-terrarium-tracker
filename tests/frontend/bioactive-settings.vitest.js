import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { appState } from '../../public/app/app-state.js';
import * as baseline from '../../public/app/features/settings/baseline.js';
import { baselinePatch, savedSettings } from '../../public/app/features/settings/baseline-patch.js';
import * as settings from '../../public/app/features/settings/state.js';
import { initHardwareCards, syncHardwareCardsSurface } from '../../public/app/features/settings/hardware-cards.js';
import { renderErrorState } from '../../public/components.js';
import { showToast } from '../../public/app/core/ui-primitives.js';

const html = ['09-tab-settings-shell-setup-dashboard.html', '12-tab-settings-residents-hardware-camera-soil.html', '13-tab-settings-environment-schedules-crew.html', '14-tab-settings-data-protection-support-manage.html']
  .map(file => fs.readFileSync(`public/html/${file}`, 'utf8')).join('');
const inventory = () => [...document.querySelectorAll('[data-bioactive-inventory]')];
const toggle = () => document.getElementById('baseline-bioactive');
const change = value => { toggle().checked = value; toggle().dispatchEvent(new Event('change', { bubbles: true })); };
let ctx;

beforeEach(() => {
  document.body.innerHTML = html;
  Object.assign(appState, { activeTerrarium: 'synthetic-a', currentConfigTerrarium: 'synthetic-a', baselineFormTerrarium: 'synthetic-a', activeSettingsSubPage: 'bioactive-inventory', activeSettingsSection: null, settingsFormGeneration: 0 });
  appState.pendingSettingsWrites.clear();
  ctx = { deps: {
    captureRequestContext: () => ({ terrarium: appState.activeTerrarium }),
    requestContextIsCurrent: context => context.terrarium === appState.activeTerrarium,
    apiPathForTerrarium: (path, id) => `${path}?terrarium=${id}`,
    collectResidentsForBaseline: () => ({ residents: [], resident: null, primary_resident_id: null }),
    collectCareProfilesForBaseline: () => [],
    showToast: vi.fn(),
    renderErrorState,
    escapeAttr: value => String(value ?? ''),
    convertTempC: value => value,
    temperatureUnit: () => 'c'
  }, actions: {} };
  settings.init(ctx);
  baseline.init(ctx);
  settings.setupSettingsSubPages();
  settings.setupSettingsCollapsibles();
  settings.activateSettingsSubPage('bioactive-inventory');
});
afterEach(() => { initHardwareCards(null); vi.unstubAllGlobals(); });

const field = id => document.getElementById(id);
const revision = 'a'.repeat(64);
const next = 'b'.repeat(64);
const response = (body, version = revision) => ({ ok: true, json: async () => body,
  headers: { get: key => key === 'X-Baseline-Revision' ? version : null } });
const empty = { resident: null, residents: [], primary_resident_id: null };

// Exercise the flat GET projection, the real browser form and the versioned POST
// together. A hand-built browser response cannot detect rounding in the reader.
function mountLegacyApi(dir, schedules) {
  const require = createRequire(import.meta.url);
  const { settingsApi } = require('../helpers/settings-api');
  const paths = { notesDir: dir, terrariumId: 'synthetic-a', terrarium: { name: 'Test' }, configFile: path.join(dir, 'config.json'),
    baselineJsonFile: path.join(dir, 'baseline.json'), baselineFile: path.join(dir, 'baseline.txt') };
  fs.writeFileSync(paths.baselineJsonFile, JSON.stringify({ ...empty, schedules }));
  const { http } = settingsApi({ paths, fs, current: false, mock: vi.fn });
  const receipts = [];
  vi.stubGlobal('fetch', vi.fn(async (url, options = {}) => {
    const result = options.method === 'POST' ? await http.post(url).set(options.headers).send(JSON.parse(options.body)) : await http.get(url);
    receipts.push(result.ok ? result.status : result.body);
    return { ok: result.ok, status: result.status, headers: { get: key => result.headers[key.toLowerCase()] }, json: async () => result.body };
  }));
  return { saved: () => JSON.parse(fs.readFileSync(paths.baselineJsonFile)), receipts };
}
const envelope = (data, version) => ({ outcome: 'not_applicable', data: { ...empty, ...data, context_epoch: version }, context: { context_epoch: version } });
async function load(data, version = revision) {
  const mock = vi.fn().mockResolvedValue(response(data, version));
  vi.stubGlobal('fetch', mock);
  await baseline.loadBaseline();
  mock.mockClear();
  return mock;
}

describe('Settings save contract', () => {
  it.each(['visible', 'hidden', 'missing'])('one owner owns the announcement across client validation and server rejection: %s', async mode => {
    ctx.deps.showToast = showToast;
    const mock = await load(empty);
    const live = field('baseline-validation-error');
    if (mode === 'hidden') live.hidden = true;
    if (mode === 'missing') live.remove();
    const expected = mode === 'visible' ? null : 'alert';
    const toast = () => document.querySelector('#toast-container .toast.error:last-child');
    const humidity = field('target-humidity-min');
    humidity.value = '101';
    await baseline.saveBaseline();
    expect(mock).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(humidity);
    expect.soft(toast().getAttribute('role')).toBe(expected);
    humidity.value = '40';
    for (const refusal of [
      { code: 'BASELINE_TARGET_INVALID', field: 'environment_targets.temperature_day.min_c', error: 'Check the minimum.' },
      { code: 'BASELINE_TOPOLOGY_CONFLICT', reason: 'resident_identity' },
      { code: 'BASELINE_SCHEDULE_AMBIGUOUS' }
    ]) {
      mock.mockResolvedValueOnce({ ok: false, status: 400, json: async () => refusal });
      await baseline.saveBaseline();
      expect.soft(toast().getAttribute('role')).toBe(expected);
      expect.soft(toast().textContent).toEqual(mode === 'missing' ? expect.any(String) : live.textContent);
      expect(settings.isSettingsFormDirty('enclosureBaseline')).toBe(true);
    }
    expect(mock).toHaveBeenCalledTimes(3);
  });
  it('holds the submitted editor through response parsing without offering to discard a sent save', async () => {
    const mock = await load(empty);
    const form = field('baseline-form');
    field('enc-dim').value = 'Before';
    ctx.deps.showConfirmDialog = vi.fn(async () => true);
    let release;
    const body = new Promise(resolve => { release = resolve; });
    const json = vi.fn(() => body);
    mock.mockResolvedValue({ ...response(null, next), json });
    const saving = baseline.saveBaseline();
    await vi.waitFor(() => expect(json).toHaveBeenCalledOnce());
    expect(form.inert).toBe(true);
    expect(settings.isSettingsFormDirty('enclosureBaseline')).toBe(true);
    expect(await settings.confirmDiscardSettingsChanges({ reason: 'switch terrariums' })).toBe(false);
    expect(ctx.deps.showConfirmDialog).not.toHaveBeenCalled();
    expect(await settings.confirmDiscardSettingsChanges({ dirtyKeys: ['sensorAssignment'] })).toBe(true);
    settings.activateSettingsSubPage('residents-care');
    expect(form.inert).toBe(true);
    release({ ok: true, baseline: { ...empty, enclosure: { dimensions: 'Before' } } });
    await saving;
    expect(form.inert).toBeFalsy();
    expect(settings.isSettingsFormDirty('enclosureBaseline')).toBe(false);
    expect(field('enc-dim').disabled).toBe(true);
    settings.activateSettingsSubPage('environmental-setup');
    expect(field('enc-dim').disabled).toBe(false);
    field('enc-dim').value = 'Second draft';
    expect(settings.isSettingsFormDirty('enclosureBaseline')).toBe(true);
  });

  it('restores the editor on failure and protects the retry while reconciling the first write', async () => {
    const mock = await load(empty);
    field('soil-litter').value = 'Maple';
    const form = field('baseline-form');
    mock.mockRejectedValueOnce(new Error('lost acknowledgement'));
    await baseline.saveBaseline();
    expect(form.inert).toBeFalsy();
    expect(settings.isSettingsFormDirty('enclosureBaseline')).toBe(true);
    mock.mockResolvedValueOnce(response({ ...empty, soil: { leaf_litter: 'Maple' } }, next));
    const retry = baseline.saveBaseline();
    expect(form.inert).toBe(true);
    await retry;
    expect(form.inert).toBeFalsy();
    expect(settings.isSettingsFormDirty('enclosureBaseline')).toBe(false);
    expect(mock.mock.calls.map(([, options]) => options.method || 'GET')).toEqual(['POST', 'GET']);
  });

  it('releasing an overlapping baseline lock cannot unlock a newer operation or a pre-existing lock', () => {
    const form = field('baseline-form');
    for (const initial of [false, true]) {
      form.inert = initial;
      const releaseFirst = settings.lockBaselineForm(form);
      const releaseSecond = settings.lockBaselineForm(form);
      releaseFirst();
      expect(form.inert).toBe(true);
      releaseSecond();
      expect(form.inert).toBe(initial);
    }
  });

  it.each([false, true])('checks legacy UVB/ventilation labels, row identity and timing on recovery=%s', recovery => {
    const a = { id: 'one', start_time: '15:00', end_time: '17:00', label: '', action: 'ON', chart_visible: false };
    const b = { ...a, id: 'two', label: 'Morning', start_time: '07:00', end_time: '08:00' };
    const fan = { desc: 'Vent', label: '', start_time: '10:00', action: 'run' };
    const patch = { schedules: { uvb_lights: { timer: [a, b], bulb: 'New' }, ventilation: { timer: [fan] } } };
    const check = (timer, label = 'Vent', bulb = 'New') => {
      const data = { ...empty, schedules: { uvb_lights: { timer, bulb }, ventilation: { timer: [{ ...fan, label, id: 'server' }] } } };
      return savedSettings(response(data, next), recovery ? data : { ok: true, baseline: data }, { saved: empty }, patch, recovery);
    };
    const canonical = { ...a, label: 'UVB ON' };
    expect(check([b, canonical])?.data.schedules.uvb_lights.timer).toEqual([b, canonical]);
    for (const mismatch of [{ label: 'Unrelated' }, { id: 'two' }, { id: 'different' }, { start_time: '11:30' }, { chart_visible: true }]) {
      expect(check([b, { ...canonical, ...mismatch }])).toBeNull();
    }
    expect(check([b, canonical], 'Wrong')).toBeNull();
    expect(check([b, canonical], 'Vent', 'Other')).toBeNull();
    expect(check([canonical])).toBeNull();
  });

  it('profile receipts require each saved sibling and the edited ID, including explicit attribution removal', () => {
    const profiles = [{ id: 'a', species: 'One' }, { id: 'b', species: 'Two' }];
    const saved = { ...empty, care_profiles: profiles };
    const patch = { care_profiles: [{ id: 'b', species: 'Updated', research_provenance: null }] };
    const updated = { id: 'b', species: 'Updated' };
    const check = rows => savedSettings(response(null, next), { ok: true, baseline: { ...empty, care_profiles: rows } }, { saved }, patch);
    expect(check([updated, profiles[0]])?.revision).toBe(next);
    expect(check([profiles[0], profiles[1]])).toBeNull();
    expect(check([updated])).toBeNull();
    expect(check([updated, updated])).toBeNull();
    expect(check([profiles[0], { ...updated, research_provenance: { old: true } }])).toBeNull();
    expect(check(undefined)).toBeNull();
  });

  it('posts only edited profile fields by immutable ID and verifies the changed sibling, not its position', async () => {
    const profiles = ['care--a', 'care-a'].map(id => ({ id, species: 'Synthetic', care_sheet: 'Old', notes: [{ id }],
      environment_targets: { humidity_day: { min_pct: 60, max_pct: 80, extra: id } } }));
    let draft = profiles.map(profile => ({ ...profile, notes: ['[object Object]'], environment_targets: {} }));
    ctx.deps.collectCareProfilesForBaseline = () => draft;
    const mock = await load({ ...empty, care_profiles: profiles });
    draft = [{ ...draft[1], common_name: 'Second' }, draft[0]];
    const stored = [profiles[0], { ...profiles[1], common_name: 'Second' }];
    mock.mockResolvedValue(response({ ok: true, baseline: { ...empty, care_profiles: stored } }, next));
    await baseline.saveBaseline();
    expect(JSON.parse(mock.mock.calls[0][1].body)).toEqual({ care_profiles: [{ id: 'care-a', common_name: 'Second' }] });
    expect(ctx.deps.showToast).toHaveBeenCalledWith(expect.any(String), 'success');
    expect(appState.currentBaseline.care_profiles).toEqual(stored);
  });

  it('sends the full identity when an inferred care profile is edited for the first time', async () => {
    let profile = { id: 'inferred', species: 'Synthetic', care_sheet: 'Original', source: 'keeper' };
    ctx.deps.collectCareProfilesForBaseline = () => [profile];
    const mock = await load(envelope({ care_sheet: 'Original' }, revision));
    profile = { ...profile, care_sheet: 'Edited' };
    mock.mockResolvedValue(response({ ok: true, ...envelope({ care_profiles: [profile], care_sheet: 'Edited' }, next) }, next));
    await baseline.saveBaseline();
    expect(JSON.parse(mock.mock.calls[0][1].body).care_profiles).toEqual([profile]);
    expect(ctx.deps.showToast).toHaveBeenCalledWith(expect.any(String), 'success');
  });

  it('preserves the original inferred card when adding a sibling but never attaches it on an unrelated edit', () => {
    const raw = { id: 'fern', active: true, species: 'Synthetic' };
    const saved = { resident: raw, residents: [raw], primary_resident_id: raw.id, care_sheet: '    First  \r\nSecond\r\n' };
    const profile = { id: 'inferred', species: raw.species, care_sheet: '    First  \nSecond\n' };
    const sibling = { id: 'sibling', species: 'Other', care_sheet: 'Other guidance' };
    const resident = { ...raw, care_profile_id: profile.id };
    const before = { ...saved, resident, residents: [resident], care_sheet: profile.care_sheet, care_profiles: [profile] };
    expect(baselinePatch({ saved, before }, { ...before, bioactive: false })).toEqual({ bioactive: false });
    const patch = baselinePatch({ saved, before }, { ...before, care_profiles: [profile, sibling] });
    expect(patch.care_profiles).toEqual([{ ...profile, care_sheet: saved.care_sheet }, sibling]);
    expect(patch.residents).toEqual([{ id: raw.id, active: true, care_profile_id: profile.id }]);
    const detached = { ...resident, care_profile_id: '' };
    const unlink = baselinePatch({ saved, before }, { ...before, resident: detached, residents: [detached],
      care_profiles: [{ ...profile, care_sheet: 'Updated' }], care_sheet: '' });
    expect(unlink.residents[0].care_profile_id).toBe('');
    expect(unlink.care_profiles[0].care_sheet).toBe('Updated');
  });

  it.each([undefined, 'keeper--42', ''])('an assignment alone includes the displayed card once and respects primary link %p', link => {
    const primary = { id: 'first', species: 'Synthetic', active: true, care_profile_id: link };
    const second = { id: 'second', species: 'Synthetic', active: true, care_profile_id: '' };
    const saved = { resident: primary, primary_resident_id: primary.id, residents: [second, primary], care_sheet: '  Keep\r\nthis.\r\n' };
    const card = { id: link || 'primary-care', species: primary.species, source: 'keeper', care_sheet: '  Keep\nthis.\n' };
    const resident = { ...primary, care_profile_id: link ?? card.id };
    const before = { ...saved, resident, residents: [second, resident], care_profiles: [card] };
    const edit = { ...before, residents: [{ ...second, care_profile_id: card.id }, resident] };
    const patch = baselinePatch({ saved, before }, edit);
    expect(patch.care_profiles).toEqual([{ ...card, care_sheet: saved.care_sheet }]);
    expect(patch.residents).toEqual([{ id: second.id, active: true, care_profile_id: card.id },
      { id: primary.id, active: true, ...(link == null ? { care_profile_id: card.id } : {}) }]);
    const rename = baselinePatch({ saved, before }, { ...before, residents: [{ ...second, name: 'Changed' }, resident] });
    expect(rename).not.toHaveProperty('care_profiles');
    const unknown = baselinePatch({ saved, before }, { ...before, residents: [{ ...second, care_profile_id: 'missing' }, resident] });
    expect(unknown).not.toHaveProperty('care_profiles');
  });

  it('reports conflicting schedule IDs at load and refuses the save without entering uncertain recovery', async () => {
    const conflict = { ok: false, status: 409, json: async () => ({ code: 'BASELINE_SCHEDULE_AMBIGUOUS' }) };
    const mock = vi.fn().mockResolvedValue(conflict);
    vi.stubGlobal('fetch', mock);
    await baseline.loadBaseline();
    const notice = field('baseline-schedule-error');
    expect(notice.textContent).toMatch(/schedule.*IDs/i);
    expect(notice.textContent).not.toContain('Residents & Care');
    expect(notice.querySelector('button').textContent).toContain('Retry');
    const save = await load(empty);
    expect(field('baseline-schedule-error')).toBeNull();
    field('soil-litter').value = 'Maple';
    save.mockResolvedValue(conflict);
    await baseline.saveBaseline();
    expect(ctx.deps.showToast).toHaveBeenCalledWith(expect.stringMatching(/schedule.*IDs/i), 'error');
    expect(settings.isSettingsFormDirty('enclosureBaseline')).toBe(true);
    await baseline.saveBaseline();
    expect(save.mock.calls.map(([, options]) => options.method)).toEqual(['POST', 'POST']);
  });

  it.each([false, true])('confirms sorted legacy lighting with inferred labels (recovery=%s)', async recovery => {
    const early = { id: 'lamp--a', label: 'Morning', start_time: '08:00', end_time: '10:00', action: 'ON', extra: 'early' };
    const late = { id: 'lamp-a', label: 'Afternoon', start_time: '12:00', end_time: '14:00', action: 'ON', extra: 'late' };
    const mock = await load({ ...empty, schedules: { main_lights: [early, late] } });
    document.querySelector('#table-main-lights .input-label').value = '';
    document.querySelector('#table-main-lights .input-start').value = '15:00';
    document.querySelector('#table-main-lights .input-end').value = '17:00';
    const stored = { ...empty, schedules: { main_lights: [late, { ...early, label: 'Lights ON', start_time: '15:00', end_time: '17:00', timing_mode: 'wall_clock_end' }] } };
    if (recovery) mock.mockRejectedValueOnce(new Error('interrupted')).mockResolvedValueOnce(response(stored, next));
    else mock.mockResolvedValueOnce(response({ ok: true, baseline: stored }, next));
    await baseline.saveBaseline();
    expect(settings.isSettingsFormDirty('enclosureBaseline')).toBe(recovery);
    if (recovery) await baseline.saveBaseline();
    expect(mock.mock.calls.filter(([, opts]) => opts?.method === 'POST')).toHaveLength(1);
    expect(ctx.deps.showToast).toHaveBeenLastCalledWith(expect.any(String), 'success');
    expect(settings.isSettingsFormDirty('enclosureBaseline')).toBe(false);
    expect(appState.currentBaseline).toEqual(stored);
  });

  it('choosing None clears the alias without submitting another species’ guidance or changing shared sheets', async () => {
    const profiles = [{ id: 'p1', species: 'One', care_sheet: 'Indoor' }, { id: 'p2', species: 'Two', care_sheet: 'Outdoor' }];
    const resident = { id: 'r', species: 'Two', care_profile_id: 'p2', active: true };
    let linked = 'p2';
    ctx.deps.collectResidentsForBaseline = () => {
      const row = { ...resident, care_profile_id: linked };
      return { primary_resident_id: 'r', resident: row, residents: [row] };
    };
    ctx.deps.collectCareProfilesForBaseline = () => profiles;
    const data = { ...ctx.deps.collectResidentsForBaseline(), care_profiles: profiles, care_sheet: 'Outdoor' };
    const mock = await load(data);
    linked = '';
    expect(baseline.collectBaselineDraftForSave(data).care_sheet).toBe('');
    await baseline.saveBaseline();
    expect(JSON.parse(mock.mock.calls[0][1].body)).toEqual({ residents: [{ id: 'r', active: true, care_profile_id: '' }] });
  });

  it.each([false, true])('a projected lighting transition cannot be imported, including late feature activation (%s)', async late => {
    const data = { ...empty, schedules: { main_lights: [{ id: 'lamp', action: 'ON', label: 'Light', start_time: '07:00',
      end_time: '19:00', timing_mode: 'wall_clock_end', max_intensity_pct: 100 }] } };
    ctx.state = { activeTerrarium: 'synthetic-a', currentBaseline: data, auth: { enabled: false, role: 'owner' },
      experimentalFeatures: { features: { hardware_cards: !late } } };
    initHardwareCards(ctx);
    const reply = { ...response(data), headers: { get: key => key === 'X-Baseline-Hardware-Import' ? 'lighting-transitions' : revision } };
    const mock = vi.fn().mockResolvedValue(reply);
    vi.stubGlobal('fetch', mock);
    await baseline.loadBaseline();
    ctx.state.experimentalFeatures.features.hardware_cards = true;
    syncHardwareCardsSurface(ctx);
    expect(field('hardware-cards-projection-notice').textContent).toMatch(/Cannot import.*lighting/i);
    expect(field('btn-add-hardware-card').disabled).toBe(true);
    expect(document.querySelectorAll('[data-hw-card]')).toHaveLength(0);
    field('soil-litter').value = 'Maple';
    await baseline.saveBaseline();
    expect(JSON.parse(mock.mock.calls.at(-1)[1].body)).toEqual({ soil: { leaf_litter: 'Maple' } });
  });

  it('does not turn a late hardware preview into a saved schedule during an inventory edit', async () => {
    const data = { ...empty, schedules: {
      main_lights: [{ id: 'main-1', label: 'Daylight', start_time: '08:00', end_time: '20:00',
        action: 'ON', max_intensity_pct: 100, timing_mode: 'wall_clock_end' }]
    } };
    ctx.state = { auth: { enabled: false, role: 'owner' }, experimentalFeatures: { features: {} },
      activeTerrarium: 'synthetic-a', currentBaseline: data };
    initHardwareCards(ctx);
    const mock = await load(data);
    field('soil-litter').value = 'Maple';
    ctx.state.experimentalFeatures.features.hardware_cards = true;
    syncHardwareCardsSurface(ctx);
    expect(document.querySelectorAll('[data-hw-card]')).toHaveLength(1);
    await baseline.saveBaseline();
    expect(JSON.parse(mock.mock.calls[0][1].body)).toEqual({ soil: { leaf_litter: 'Maple' } });
  });

  it('refuses a write without the loaded version, even if another feature updates shared state', async () => {
    const mock = await load(empty, null);
    field('soil-litter').value = 'Maple';
    appState.currentBaseline = { ...empty, context_epoch: next };
    await baseline.saveBaseline();
    expect(mock).not.toHaveBeenCalled();
    expect(settings.isSettingsFormDirty('enclosureBaseline')).toBe(true);
  });

  it('keeps a conflicting form and its original revision through concurrent shared cache refreshes', async () => {
    const mock = await load(envelope({ enclosure: { door: 'Sliding' } }, revision));
    appState.currentBaseline = { ...empty, context_epoch: next, enclosure: { door: 'Hinged' } };
    field('soil-litter').value = 'Maple';
    mock.mockResolvedValue({ ok: false, status: 409, json: async () => ({ outcome: 'conflict', code: 'BASELINE_EPOCH_CONFLICT' }) });
    await baseline.saveBaseline();
    expect(mock.mock.calls[0][1].headers['X-Baseline-Revision']).toBe(revision);
    expect(field('soil-litter').value).toBe('Maple');
    expect(settings.isSettingsFormDirty('enclosureBaseline')).toBe(true);
    expect(ctx.deps.showToast).toHaveBeenCalledWith(expect.stringContaining('changed'), 'error');
  });

  it.each([
    ['legacy_lighting_transitions', 'lighting schedule'],
    ['primary_alias_conflict', 'conflicting saved details'],
    ['resident_identity', 'resident ID'],
    ['profile_identity', 'care profile IDs'],
    ['care_profile_assignment', 'available care profile'],
    ['care_profile_reassignment', 'switch a resident’s care profile'],
    ['care_sheet_divergence', 'different guidance'],
    ['care_sheet_owner', 'care sheet']
  ])('explains a %s refusal without losing this draft or blaming the roster', async (reason, subject) => {
    const mock = await load(empty);
    field('soil-litter').value = 'Maple';
    mock.mockResolvedValue({ ok: false, status: 409, json: async () => ({ outcome: 'conflict', code: 'BASELINE_TOPOLOGY_CONFLICT', reason }) });
    await baseline.saveBaseline();
    expect(ctx.deps.showToast).toHaveBeenCalledWith(expect.stringContaining(subject), 'error');
    expect(ctx.deps.showToast.mock.lastCall[0]).not.toMatch(/roster|reload/i);
    expect(field('soil-litter').value).toBe('Maple');
    expect(settings.isSettingsFormDirty('enclosureBaseline')).toBe(true);
    expect(mock).toHaveBeenCalledOnce();
  });

  it('shows the server range error on the precise control and retains both endpoints', async () => {
    const mock = await load(envelope({ environment_targets: { temperature_day: { min_c: 19, max_c: 28.71 } } }, revision));
    field('target-temp-day-min').value = '32';
    const error = 'The minimum must not exceed the maximum.';
    mock.mockResolvedValue({ ok: false, status: 400, json: async () => ({ code: 'BASELINE_TARGET_INVALID', field: 'environment_targets.temperature_day.min_c', error }) });
    await baseline.saveBaseline();
    expect(field('target-temp-day-min').getAttribute('aria-invalid')).toBe('true');
    expect(field('target-temp-day-min').value).toBe('32');
    expect(field('target-temp-day-max').value).toBe('28.7');
    expect(field('target-temp-day-min-error').textContent).toBe(error);
    expect(settings.isSettingsFormDirty('enclosureBaseline')).toBe(true);
  });

  it('preserves nested records on a resident-only edit and verifies an active authority receipt', async () => {
    const resident = { id: 'r', active: true, species: 'Synthetic', name: 'Before', care_overrides: { extra: [1] } };
    let name = resident.name;
    ctx.deps.collectResidentsForBaseline = () => ({ primary_resident_id: 'r', resident: { ...resident, name },
      residents: [{ ...resident, name, origin: '', care_overrides: { diet: [] } }] });
    const active = (row, version) => ({ outcome: 'active', context: { context_epoch: version, resident_id: 'r' },
      data: { context_epoch: version, primary_resident_id: 'r', resident: row, residents: [row],
        environment_targets: { source: 'care_profile_applied' }, soil: { leaf_litter: '  Oak  ' } } });
    const mock = await load(active(resident, revision));
    name = 'After';
    const updated = { ...resident, name };
    mock.mockResolvedValue(response({ ok: true, ...active(updated, next) }, next));
    await baseline.saveBaseline();
    expect(JSON.parse(mock.mock.calls[0][1].body)).toEqual({ residents: [{ id: 'r', active: true, name }] });
    expect(appState.currentBaseline.resident).toEqual(updated);
  });

  it.each(['main_lights', 'uvb_lights', 'fogger', 'mist_king'])(
    'retains existing %s IDs and allocates distinct new IDs across edits, removal and interrupted save recovery', async key => {
      const prefix = key.replaceAll('_', '-');
      const table = `table-${prefix}`;
      const group = rows => key === 'uvb_lights' ? { timer: rows } : rows;
      const rows = schedules => key === 'uvb_lights' ? schedules[key].timer : schedules[key];
      const previous = { id: `${prefix}-day-0800`, label: 'Day', start_time: '08:00', end_time: '09:00', desc: 'Original', extra: 'keep' };
      const data = { ...empty, schedules: { [key]: group([previous]) } };
      const mock = await load(data);
      settings.activateSettingsSubPage('environmental-setup');
      const before = baseline.collectBaselineDraftForSave(data, { snapshot: true });
      const body = document.querySelector(`#${table} tbody`);
      body.querySelector('.input-label').value = 'Dawn';
      const add = () => {
        document.querySelector(`[data-schedule-add="${table}"]`).click();
        const tr = body.lastElementChild;
        tr.querySelector('.input-label').value = 'Day';
        tr.querySelector('.input-start').value = '08:00';
        tr.querySelector('.input-end').value = '10:00';
        const desc = tr.querySelector('.input-desc');
        if (desc) desc.value = 'Second';
        return tr;
      };
      const removed = add();
      const kept = add();
      expect(body.rows).toHaveLength(3);
      const collect = () => rows(baseline.collectBaselineDraftForSave(data).schedules).map(row => row.id);
      const ids = collect();
      expect(rows(baselinePatch({ saved: data, before }, baseline.collectBaselineDraftForSave(data)).schedules)
        .filter(row => row.id === previous.id)).toHaveLength(1);
      expect(ids[0]).toBe(previous.id);
      expect(new Set(ids).size).toBe(3);
      removed.remove();
      kept.querySelector('.input-label').value = 'Later';
      kept.querySelector('.input-start').value = '08:30';
      expect(collect()).toEqual([previous.id, ids[2]]);
      mock.mockRejectedValueOnce(new Error('lost receipt'));
      await baseline.saveBaseline();
      const payload = JSON.parse(mock.mock.calls[0][1].body);
      const posted = rows(payload.schedules);
      expect(posted[0]).toEqual({ ...previous, label: 'Dawn' });
      expect(posted[1]).toMatchObject({ id: ids[2], label: 'Later', start_time: '08:30' });
      mock.mockResolvedValueOnce(response({ ...empty, schedules: payload.schedules }, next));
      await baseline.saveBaseline();
      expect(mock.mock.calls.map(([, opts]) => opts.method || 'GET')).toEqual(['POST', 'GET']);
      expect(collect()).toEqual([previous.id, ids[2]]);
      expect(settings.isSettingsFormDirty('enclosureBaseline')).toBe(false);
    });

  it('reserves retained IDs and already allocated sibling IDs even if the generator repeats', async () => {
    const day = { id: 'main-lights-0-0-0', label: 'Day', start_time: '08:00', end_time: '20:00' };
    const data = { ...empty, schedules: { main_lights: [day] } };
    await load(data);
    const random = vi.spyOn(crypto, 'getRandomValues').mockImplementation(bytes => bytes.fill(0));
    try {
      const body = document.querySelector('#table-main-lights tbody');
      const add = () => {
        baseline.addLightsRow('table-main-lights');
        body.lastElementChild.querySelector('.input-start').value = '08:00';
        return body.lastElementChild;
      };
      const ids = () => baseline.collectBaselineDraftForSave(data).schedules.main_lights.map(row => row.id);
      const first = add();
      const [savedId, firstId] = ids();
      expect(savedId).toBe(day.id);
      expect(firstId).not.toBe(savedId);
      const second = add();
      body.prepend(second);
      expect(new Set(ids()).size).toBe(3);
      expect(ids().slice(1)).toEqual([savedId, firstId]);
      first.remove();
      expect(ids()[0]).not.toBe(firstId);
    } finally { random.mockRestore(); }
  });

  it('retains exact schedule identities, visibility, duration and unknown fields after sibling removal and editing', async () => {
    const day = { id: 'day-lights', label: 'Day', start_time: '08:00', end_time: '20:00', chart_visible: false, extra: 'keep' };
    const mist = { id: 'fine', label: 'Fine', start_time: '09:00', duration_minutes: 0.25, timing_mode: 'duration', desc: 'Fine mist' };
    const mock = await load(envelope({ schedules: { main_lights: [{ ...day, id: 'other' }, day], mist_king: [mist] } }, revision));
    document.querySelector('#table-main-lights tbody tr').remove();
    document.querySelector('#table-main-lights .input-label').value = 'Renamed';
    document.querySelector('#table-mist-king .input-desc').value = 'Cool mist';
    const schedules = { main_lights: [{ ...day, label: 'Renamed' }], mist_king: [{ ...mist, desc: 'Cool mist' }] };
    mock.mockResolvedValue(response({ ok: true, ...envelope({ schedules }, next) }, next));
    await baseline.saveBaseline();
    expect(JSON.parse(mock.mock.calls[0][1].body)).toEqual({ schedules });
    expect(ctx.deps.showToast).toHaveBeenCalledWith(expect.any(String), 'success');
  });

  it.each(['main_lights', 'uvb_lights', 'fogger', 'mist_king', 'ventilation'])('rejects a start moved onto the existing %s end', async group => {
    const rows = [{ id: 'one', start_time: '08:00', end_time: '08:01', desc: 'Brief', timing_mode: 'wall_clock_end' }];
    const value = ['uvb_lights', 'ventilation'].includes(group) ? { timer: rows } : rows;
    const mock = await load({ ...empty, schedules: { [group]: value } });
    const table = field(`table-${group.replace('_', '-')}`);
    table.querySelector('.input-start').value = '08:01';
    await baseline.saveBaseline();
    expect(mock).not.toHaveBeenCalled();
    expect(table.querySelector('.input-end').getAttribute('aria-invalid')).toBe('true');
    expect(settings.isSettingsFormDirty('enclosureBaseline')).toBe(true);
  });

  it('round trips exact text durations and numeric precedence through the flat API and editor', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'settings-elapsed-'));
    try {
      const rows = [{ duration: '20 seconds' }, { duration: '80 seconds' }, { duration: '20 seconds', duration_minutes: 0.25 }]
        .map((timing, i) => ({ id: `jet-${i}`, time: '8 am', desc: `Jet ${i}`, chart_visible: false, ...timing }));
      const { saved, receipts } = mountLegacyApi(dir, { mist_king: rows });
      await baseline.loadBaseline();
      const values = () => Array.from(document.querySelectorAll('#table-mist-king .input-end'), el => el.value);
      expect(receipts).toEqual([200]);
      expect(saved().schedules.mist_king).toEqual(rows);
      expect(values()).toEqual(['08:00:20', '08:01:20', '08:00:15']);
      for (const input of document.querySelectorAll('#table-mist-king .input-start')) {
        input.value = '23:59';
        input.dispatchEvent(new Event('input', { bubbles: true }));
      }
      await baseline.saveBaseline();
      expect(receipts).toEqual([200, 200]);
      expect(settings.isSettingsFormDirty('enclosureBaseline')).toBe(false);
      expect(saved().schedules.mist_king.map(row => row.duration_minutes)).toEqual([20 / 60, 80 / 60, 0.25]);
      await baseline.loadBaseline();
      expect(receipts).toEqual([200, 200, 200]);
      expect(values()).toEqual(['23:59:20', '00:00:20', '23:59:15']);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  it.each(['main_lights', 'uvb_lights', 'fogger', 'mist_king', 'ventilation'])('an explicit %s end stays wall-clock when moved back to the old preview', async group => {
    const row = { id: 'timed', label: 'Brief', desc: 'Pulse', start_time: '08:00', timing_mode: 'duration', duration_minutes: 30 };
    const nested = ['uvb_lights', 'ventilation'].includes(group);
    const mock = await load(envelope({ schedules: { [group]: nested ? { timer: [row] } : [row] } }, revision));
    const table = field(`table-${group.replace('_', '-')}`);
    for (const [part, value] of [['end', '08:45'], ['start', '08:15'], ['end', '08:30']]) {
      const input = table.querySelector(`.input-${part}`);
      input.value = value;
      input.dispatchEvent(new Event('input', { bubbles: true }));
    }
    await baseline.saveBaseline();
    const posted = JSON.parse(mock.mock.calls[0][1].body).schedules[group];
    const [entry] = nested ? posted.timer : posted;
    expect(entry).toMatchObject({ timing_mode: 'wall_clock_end', start_time: '08:15', end_time: '08:30' });
    expect(entry).not.toHaveProperty('duration_minutes');
  });

  const restoredEnds = ['main_lights', 'uvb_lights', 'fogger', 'mist_king', 'ventilation'].flatMap(group => [
    [group, false], [group, true]
  ]);
  it.each(restoredEnds)('retains a manual %s End at the original clock time through save and reload (rename: %s)', async (group, rename) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'settings-end-'));
    try {
      const row = { id: 'timed', label: 'Brief', desc: 'Pulse', start_time: '08:00', duration: '30 minutes', chart_visible: false };
      const nested = ['uvb_lights', 'ventilation'].includes(group);
      const { saved, receipts } = mountLegacyApi(dir, { [group]: nested ? { timer: [row] } : [row] });
      await baseline.loadBaseline();
      const table = field(`table-${group.replace('_', '-')}`);
      const input = name => table.querySelector(`.input-${name}`);
      const edit = (name, value) => {
        input(name).value = value;
        input(name).dispatchEvent(new Event('input', { bubbles: true }));
      };
      expect(input('end').value).toBe('08:30');
      expect(settings.isSettingsFormDirty('enclosureBaseline')).toBe(false);
      edit('end', '08:45');
      edit('end', '08:30');
      if (rename) edit('label', 'Renamed');
      expect(settings.isSettingsFormDirty('enclosureBaseline')).toBe(true);
      await baseline.saveBaseline();
      expect(receipts).toEqual([200, 200]);
      const stored = saved().schedules[group];
      const [entry] = nested ? stored.timer : stored;
      expect(entry).toMatchObject({ label: rename ? 'Renamed' : 'Brief', start_time: '08:00', end_time: '08:30',
        timing_mode: 'wall_clock_end', chart_visible: false });
      expect(entry).not.toHaveProperty('duration');
      expect(entry).not.toHaveProperty('duration_minutes');
      expect(settings.isSettingsFormDirty('enclosureBaseline')).toBe(false);
      await baseline.loadBaseline();
      expect(receipts).toEqual([200, 200, 200]);
      edit('start', '08:15');
      expect(input('end').value).toBe('08:30');
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  it('keeps a mode-only edit dirty when Hardware Cards hides the original schedule', async () => {
    ctx.state = { activeTerrarium: 'synthetic-a', baselineFormTerrarium: 'synthetic-a', auth: { enabled: false, role: 'owner' },
      experimentalFeatures: { features: { hardware_cards: false } } };
    initHardwareCards(ctx);
    const timer = { id: 'one', label: 'Morning', desc: 'Mist', start_time: '08:00', duration_minutes: 30 };
    const data = { ...empty, schedules: { mist_king: [timer] } };
    ctx.state.currentBaseline = data;
    const mock = await load(data);
    const end = document.querySelector('#table-mist-king .input-end');
    for (const time of ['08:45', '08:30']) {
      end.value = time;
      end.dispatchEvent(new Event('change', { bubbles: true }));
    }
    expect(document.querySelector('#table-mist-king .schedule-preview').textContent).toContain('08:00-08:30');
    ctx.state.experimentalFeatures.features.hardware_cards = true;
    syncHardwareCardsSurface(ctx);
    field('soil-litter').value = 'Maple';
    await baseline.saveBaseline();
    expect(mock).not.toHaveBeenCalled();
    expect(ctx.deps.showToast).toHaveBeenCalledWith(expect.stringContaining('Schedule edits are hidden'), 'error');
    expect(settings.isSettingsFormDirty('enclosureBaseline')).toBe(true);
  });

  const elapsedCases = ['main_lights', 'uvb_lights', 'fogger', 'mist_king', 'ventilation'].flatMap(group => [
    [group, { duration_minutes: 0.5 }, '23:59:30'], [group, { duration: '90 seconds' }, '00:00:30']
  ]);
  it.each(elapsedCases)('keeps an untagged %s interval %j in the submitted patch after moving Start', async (group, elapsed, end) => {
    const row = { id: 'one', start_time: '08:00', label: 'Brief', desc: 'Pulse', chart_visible: false, ...elapsed };
    const schedules = entry => ({ [group]: ['uvb_lights', 'ventilation'].includes(group) ? { timer: [entry] } : [entry] });
    const mock = await load(envelope({ schedules: schedules(row) }, revision));
    const table = field(`table-${group.replace('_', '-')}`);
    const start = table.querySelector('.input-start');
    start.value = '23:59';
    start.dispatchEvent(new Event('input', { bubbles: true }));
    expect(table.querySelector('.input-end').value).toBe(end);
    const expected = schedules({ ...row, start_time: start.value });
    mock.mockResolvedValueOnce(response({ ok: true, ...envelope({ schedules: expected }, next) }, next));
    await baseline.saveBaseline();
    expect(JSON.parse(mock.mock.calls[0][1].body)).toEqual({ schedules: expected });
    expect(table.querySelector('.input-end').value).toBe(end);
    expect(settings.isSettingsFormDirty('enclosureBaseline')).toBe(false);
  });

  it.each([[30, '08:15', '08:45'], [0.5, '23:59', '23:59:30'], [1.5, '23:59', '00:00:30']])(
    'retains the elapsed %s minute interval across a start change until an explicit end edit', async (minutes, start, derived) => {
      const mist = { id: 'mist', label: 'Mist', desc: 'Spray', start_time: '08:00', timing_mode: 'duration', duration_minutes: minutes };
      const mock = await load(envelope({ schedules: { mist_king: [mist] } }, revision));
      const input = document.querySelector('#table-mist-king .input-start');
      const end = document.querySelector('#table-mist-king .input-end');
      input.value = start;
      input.dispatchEvent(new Event('input', { bubbles: true }));
      expect(end.value).toBe(derived);
      mock.mockResolvedValueOnce(response({ code: 'BASELINE_EPOCH_CONFLICT' }, next));
      await baseline.saveBaseline();
      expect(JSON.parse(mock.mock.calls[0][1].body).schedules.mist_king).toEqual([{ ...mist, start_time: start }]);
      end.value = '09:20';
      end.dispatchEvent(new Event('input', { bubbles: true }));
      input.value = '08:30';
      input.dispatchEvent(new Event('input', { bubbles: true }));
      expect(end.value).toBe('09:20');
      const draft = baseline.collectBaselineDraftForSave();
      expect(draft.schedules.mist_king[0]).toMatchObject({ start_time: '08:30', end_time: '09:20' });
      expect(draft.schedules.mist_king[0]).not.toHaveProperty('duration_minutes');
    });

  it('separates a moved short event from a changed wall-clock end, including new rows', async () => {
    const fan = { id: 'fan', label: 'Fan', start_time: '05:00', end_time: '05:00', timing_mode: 'duration', duration_minutes: 0.25, desc: 'Air', chart_visible: false };
    const uvb = { id: 'uvb', label: 'UVB', start_time: '08:00', end_time: '20:00', duration_minutes: 720 };
    const mock = await load(envelope({ schedules: { ventilation: { fans: 'North', timer: [fan] }, uvb_lights: { timer: [uvb] } } }, revision));
    document.querySelector('#table-ventilation .input-start').value = '06:00';
    document.querySelector('#table-uvb-lights .input-end').value = '18:00';
    baseline.addLightsRow('table-main-lights');
    document.querySelector('#table-main-lights .input-start').value = '08:00';
    await baseline.saveBaseline();
    const { schedules } = JSON.parse(mock.mock.calls[0][1].body);
    expect(schedules.ventilation).toEqual({ timer: [{ id: 'fan', label: 'Fan', start_time: '06:00', timing_mode: 'duration', duration_minutes: 0.25, desc: 'Air', chart_visible: false }] });
    expect(schedules.uvb_lights.timer).toEqual([{ id: 'uvb', label: 'UVB', start_time: '08:00', end_time: '18:00', timing_mode: 'wall_clock_end' }]);
    expect(schedules.main_lights[0].start_time).toBe('08:00');
  });

  it('keeps nested override and profile metadata while saving a new profile', async () => {
    const resident = { id: 'r', active: true, species: 'Synthetic', care_overrides: { future: 'retained', health_notes: 'Before', handling_notes: 'Gentle' } };
    const existing = { id: 'p', species: 'Synthetic', notes: ['retained'] };
    let text = 'Before';
    const profiles = [existing];
    ctx.deps.collectCareProfilesForBaseline = () => [...profiles];
    ctx.deps.collectResidentsForBaseline = () => ({ primary_resident_id: 'r', resident,
      residents: [{ ...resident, care_overrides: { health_notes: text, diet: [] } }] });
    const mock = await load({ resident, primary_resident_id: 'r', residents: [resident], care_profiles: [existing] });
    text = 'After';
    profiles.push({ id: 'new', species: 'Other' });
    const updated = { ...resident, care_overrides: { ...resident.care_overrides, health_notes: 'After' } };
    mock.mockResolvedValue(response({ ok: true, baseline: { resident: updated, primary_resident_id: 'r', residents: [updated], care_profiles: profiles } }, next));
    await baseline.saveBaseline();
    const submitted = JSON.parse(mock.mock.calls[0][1].body);
    expect(submitted.residents[0].care_overrides).toEqual({ health_notes: 'After' });
    expect(submitted.care_profiles).toEqual([profiles[1]]);
    expect(appState.currentBaseline.care_profiles).toEqual(profiles);
    expect(appState.currentBaseline.resident.care_overrides).toEqual({ future: 'retained', health_notes: 'After', handling_notes: 'Gentle' });
  });

  it('checks an interrupted uncommitted save before retrying the original revision', async () => {
    const mock = await load(empty);
    field('plant-bg').value = 'Fern';
    mock.mockRejectedValueOnce(new Error('interrupted')).mockResolvedValueOnce(response(empty))
      .mockResolvedValueOnce(response({ ok: true, baseline: { ...empty, plants: { background: ['Fern'] } } }, next));
    await baseline.saveBaseline();
    expect(settings.isSettingsFormDirty('enclosureBaseline')).toBe(true);
    await baseline.saveBaseline();
    expect(mock.mock.calls.map(([, options]) => options.method || 'GET')).toEqual(['POST', 'GET', 'POST']);
    expect(mock.mock.calls[2][1].headers['X-Baseline-Revision']).toBe(revision);
    expect(settings.isSettingsFormDirty('enclosureBaseline')).toBe(false);
  });

  it.each([{ ...empty, bioactive: 'no' }, { ...empty, resident: false }, { ...empty, primary_resident_id: 'r' },
    { ...empty, resident: { id: 'r' }, primary_resident_id: 'r' }, { ...empty, soil: { leaf_litter: 'Oak' } }])('rejects an inconsistent canonical response %j', async data => {
    const mock = await load(empty);
    field('soil-litter').value = 'Maple';
    mock.mockResolvedValue(response({ ok: true, baseline: data }, next));
    await baseline.saveBaseline();
    expect(ctx.deps.showToast).toHaveBeenCalledWith('Save status unknown. Check saved settings.', 'error');
    expect(settings.isSettingsFormDirty('enclosureBaseline')).toBe(true);
  });

  it.each([['c', 28.71], ['f', 28.71], ['c', '28.71'], ['f', '28.71']])('sends just intentional changes, including raw precision in %s for %j', async (unit, max) => {
    ctx.deps.temperatureUnit = () => unit;
    ctx.deps.convertTempC = c => unit === 'f' && c != null ? c * 1.8 + 32 : c;
    const original = { ...empty, environment_targets: { source: 'llm_generated', temperature_day: { min_c: 20.38, max_c: max } },
      enclosure: { door: 'Sliding', custom: 'kept' }, soil: { leaf_litter: 'Oak', deep_soil: '  soil  ' },
      schedules: { main_lights: [{ id: 'custom', chart_visible: false, label: 'Day', start_time: '08:00', end_time: '20:00' }],
        mist_king: [{ start_time: '08:00', duration_minutes: 0.25, desc: 'Mist' }] }, hardware: [{ id: 'hidden' }] };
    const mock = await load(envelope(original, revision));
    field('soil-litter').value = 'Maple';
    field('soil-deep').value = 'soil'; // submit-time whitespace normalization
    const stored = { ...original, soil: { ...original.soil, leaf_litter: 'Maple' } };
    mock.mockResolvedValue(response({ ok: true, ...envelope(stored, next) }, next));
    await baseline.saveBaseline();
    expect(JSON.parse(mock.mock.calls[0][1].body)).toEqual({ soil: { leaf_litter: 'Maple' } });
    expect(mock.mock.calls[0][1].headers['X-Baseline-Revision']).toBe(revision);
    expect(ctx.deps.showToast).toHaveBeenCalledWith(expect.any(String), 'success');
    field('target-temp-day-min').value = unit === 'f' ? '68' : '20';
    mock.mockResolvedValue(response({ ok: true, ...envelope({ ...stored, environment_targets: { source: 'generated_reviewed',
      temperature_day: { min_c: 20, max_c: 28.71 } } }, revision) }, revision));
    await baseline.saveBaseline();
    expect(mock.mock.calls[1][1].headers['X-Baseline-Revision']).toBe(next);
    expect(JSON.parse(mock.mock.calls[1][1].body).environment_targets.temperature_day).toEqual({ min_c: 20, max_c: 28.71 });
    expect(ctx.deps.showToast).toHaveBeenLastCalledWith(expect.any(String), 'success');
  });

  it('clears absent data on a successful switch and binds the draft to the loaded revision', async () => {
    await load({ ...empty, enclosure: { camera: 'A' }, schedules: { ventilation: { fans: 'North', airflow: 'Flow' }, uvb_lights: { bulb: 'A' } },
      environment_targets: { temperature_day: { min_c: 22, max_c: 24 } }, cleanup_crew: { other: ['A'] } });
    appState.activeTerrarium = appState.currentConfigTerrarium = 'synthetic-b';
    const mock = await load(empty, next);
    for (const id of ['fan-desc', 'fan-airflow', 'uvb-bulb', 'enc-camera', 'cc-other', 'target-temp-day-min']) expect(field(id).value).toBe('');
    field('soil-litter').value = 'Maple';
    mock.mockResolvedValue(response({ ok: true, baseline: { ...empty, soil: { leaf_litter: 'Maple' } } }, revision));
    await baseline.saveBaseline();
    expect(mock.mock.calls[0][0]).toBe('/api/baseline?terrarium=synthetic-b');
    expect(mock.mock.calls[0][1].headers['X-Baseline-Revision']).toBe(next);
    expect(JSON.parse(mock.mock.calls[0][1].body)).toEqual({ soil: { leaf_litter: 'Maple' } });
    expect(settings.isSettingsFormDirty('enclosureBaseline')).toBe(false);
  });

  it.each([null, {}, { ok: true, baseline: {} }, { ok: false, baseline: empty }, { ok: true, outcome: 'unavailable', data: null }, 'truncated'])('retains an uncertain draft on %j and checks saved state before a retry', async body => {
    const mock = await load(empty);
    field('soil-litter').value = 'Maple';
    const failed = response(body);
    if (body === 'truncated') failed.json = async () => { throw new SyntaxError(); };
    mock.mockResolvedValueOnce(failed).mockResolvedValue(response({ ...empty, soil: { leaf_litter: 'Maple' } }, next));
    await baseline.saveBaseline();
    expect(ctx.deps.showToast).toHaveBeenCalledWith('Save status unknown. Check saved settings.', 'error');
    expect(settings.isSettingsFormDirty('enclosureBaseline')).toBe(true);
    expect(field('soil-litter').value).toBe('Maple');
    await baseline.saveBaseline();
    expect(mock.mock.calls.filter(([, opts]) => opts?.method === 'POST')).toHaveLength(1);
    expect(mock.mock.calls[1][0]).toBe('/api/baseline?terrarium=synthetic-a');
    expect(settings.isSettingsFormDirty('enclosureBaseline')).toBe(false);
  });
});

describe('Bioactive baseline UI', () => {
  it.each([['cleanup_crew', 'springtails', 'cc-springtails'], ['cleanup_crew', 'isopods', 'cc-isopods'], ['cleanup_crew', 'other', 'cc-other'],
    ['plants', 'background', 'plant-bg'], ['plants', 'cork_mounted', 'plant-cork'], ['plants', 'ground', 'plant-ground']])('preserves scalar and legacy root values for %s.%s', (root, key, id) => {
    const data = { [root]: { [key]: '  Fern  ' } };
    baseline.populateBaselineForm(data);
    expect(field(id).value).toBe('  Fern  ');
    field(id).value = 'Fern';
    expect(baseline.collectBaselineDraftForSave(data)[root]).toEqual(data[root]);
    field(id).value = 'Fern\nMoss';
    expect(baseline.collectBaselineDraftForSave(data)[root][key]).toEqual(['  Fern  ', 'Moss']);
    field(id).value = '';
    expect(baseline.collectBaselineDraftForSave(data)[root][key]).toEqual([]);
    for (const value of [null, ['Fern'], 'Fern', 4]) {
      baseline.populateBaselineForm({ [root]: value });
      expect(field(id).readOnly).toBe(true);
      expect(field(`${id}-retained`).textContent).toContain('read only');
      field(id).value = 'Moss';
      expect(baseline.collectBaselineDraftForSave({ [root]: value })[root]).toEqual(value);
    }
  });
  it.each([undefined, true, false])('loads %s without changing the saved authority or dirty boundary', value => {
    const data = value === undefined ? {} : { bioactive: value };
    baseline.populateBaselineForm(data);
    settings.markSettingsFormClean('enclosureBaseline');
    expect(toggle().checked).toBe(value !== false);
    expect(settings.isSettingsFormDirty('enclosureBaseline')).toBe(false);
    expect(data).toEqual(value === undefined ? {} : { bioactive: value });
    expect(toggle().closest('.settings-section-content')).toBeNull();
    expect(inventory().every(section => section.hidden === (value === false))).toBe(true);
  });

  it('preserves unsaved fields and off state through Hydra navigation and keyboard-equivalent changes', () => {
    baseline.populateBaselineForm({ bioactive: true, soil: { leaf_litter: 'Saved' } });
    settings.markSettingsFormClean('enclosureBaseline');
    const field = document.getElementById('soil-litter');
    field.value = 'Unsaved litter';
    change(false);
    expect(settings.isSettingsFormDirty('enclosureBaseline')).toBe(true);
    for (const page of ['residents-care', 'environmental-setup', 'bioactive-inventory']) settings.activateSettingsSubPage(page, { sectionId: null });
    expect(field.disabled).toBe(true);
    expect(field.value).toBe('Unsaved litter');
    expect(toggle().disabled).toBe(false);
    settings.activateSettingsSubPage('bioactive-inventory', { sectionId: 'settings-plant-inventory-section', focusPanel: true });
    expect(document.activeElement).toBe(toggle());
    expect(appState.activeSettingsSection).toBe('settings-bioactive-section');
    change(true);
    expect(field.disabled).toBe(false);
    expect(field.value).toBe('Unsaved litter');
    expect(inventory().every(section => !section.hidden)).toBe(true);
  });

  it('round-trips unknown and nested inventory without destructive string reconstruction', () => {
    const data = { bioactive: true, soil: { leaf_litter: '  saved spacing  ', deep_soil: { depth: 8 }, future: { keep: [1, 2] } }, cleanup_crew: { springtails: [{ species: 'Synthetic', count: 3 }], future: ['kept'] }, plants: { ground: ['Plant'], nested: { keep: true } } };
    baseline.populateBaselineForm(data);
    change(false);
    let draft = baseline.collectBaselineDraftForSave(data);
    expect(draft.bioactive).toBe(false);
    for (const key of ['soil', 'cleanup_crew', 'plants']) expect(draft[key]).toEqual(data[key]);
    change(true);
    document.getElementById('plant-ground').value = 'Edited plant';
    change(false);
    draft = baseline.collectBaselineDraftForSave(data);
    expect(draft.plants).toEqual({ ground: ['Edited plant'], nested: { keep: true } });
    expect(draft.cleanup_crew).toEqual(data.cleanup_crew);
    expect(data.plants.ground).toEqual(['Plant']);
  });

  it('edits the mixed list itself without converting or removing retained entries', () => {
    const record = { species: 'Synthetic crew', count: 3, metadata: { note: '<img src=x onerror=alert(1)>', observations: [null, false, 2] } };
    const second = { arbitrary: ['untouched'] };
    const data = { cleanup_crew: { springtails: [record, 'text', second, 'last'], metadata: { kept: true } } };
    baseline.populateBaselineForm(data);
    const field = document.getElementById('cc-springtails');
    expect(field.value).toBe('text\nlast');
    const retained = document.getElementById('cc-springtails-retained');
    expect(field.getAttribute('aria-describedby')).toContain(retained.id);
    expect(retained.textContent).toContain('Synthetic crew');
    expect(retained.textContent).toContain('<img src=x onerror=alert(1)>');
    expect(retained.querySelector('img, script, input, textarea')).toBeNull();
    expect(document.body.textContent).not.toContain('[object Object]');
    field.value = 'edited\nlast\nappended';
    change(false); change(true);
    let draft = baseline.collectBaselineDraftForSave(data);
    expect(draft.cleanup_crew).toEqual({ springtails: [record, 'edited', second, 'last', 'appended'], metadata: { kept: true } });
    baseline.populateBaselineForm(JSON.parse(JSON.stringify(draft)));
    expect(field.value).toBe('edited\nlast\nappended');
    expect(document.querySelectorAll('#cc-springtails-retained')).toHaveLength(1);
    field.value = '';
    draft = baseline.collectBaselineDraftForSave(draft);
    expect(draft.cleanup_crew.springtails).toEqual([record, second]);
    expect(data.cleanup_crew.springtails).toEqual([record, 'text', second, 'last']);
  });

  it('keeps structured soil read-only and preserves it even if its DOM value is changed', () => {
    const data = { soil: { leaf_litter: { description: 'Synthetic litter', layers: [{ depth: 8 }], extra: true }, deep_soil: 'text' } };
    baseline.populateBaselineForm(data);
    const field = document.getElementById('soil-litter');
    expect(field.readOnly).toBe(true);
    expect(field.value).toBe('');
    expect(document.getElementById('soil-litter-retained').textContent).toContain('Synthetic litter');
    field.value = 'cannot replace retained object';
    document.getElementById('soil-deep').value = 'edited';
    change(false); change(true);
    expect(field.readOnly).toBe(true);
    expect(baseline.collectBaselineDraftForSave(data).soil).toEqual({ ...data.soil, deep_soil: 'edited' });
    baseline.populateBaselineForm({ soil: { leaf_litter: 'Plain replacement from authority' } });
    expect(field.readOnly).toBe(false);
    expect(document.getElementById('soil-litter-retained')).toBeNull();
    expect(field.hasAttribute('aria-describedby')).toBe(false);
  });

  it('preserves non-string list entries and plain fields without adding unnecessary notices', () => {
    const data = { plants: { ground: ['first', null, 3, false, ['nested'], 'last'], background: ['plain'] }, cleanup_crew: { other: { arbitrary: 'record' } } };
    baseline.populateBaselineForm(data);
    expect(document.getElementById('plant-bg-retained')).toBeNull();
    expect(document.getElementById('cc-other').readOnly).toBe(true);
    document.getElementById('plant-ground').value = 'edited';
    document.getElementById('cc-other').value = 'must not replace object';
    const draft = baseline.collectBaselineDraftForSave(data);
    expect(draft.plants.ground).toEqual(['edited', null, 3, false, ['nested']]);
    expect(draft.cleanup_crew.other).toEqual(data.cleanup_crew.other);
    expect(draft.plants.background).toEqual(['plain']);
  });

  it.each([null, [], { bioactive: 'false' }, { outcome: 'unavailable', data: null }])('blocks unavailable/malformed authority %j instead of loading empty data', async data => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, json: async () => data }));
    await baseline.loadBaseline();
    expect(appState.baselineFormTerrarium).toBeNull();
    expect(document.getElementById('btn-save-baseline').disabled).toBe(true);
    // The failure is reported inline and retryably in the roster area, never as a fleeting toast.
    expect(document.getElementById('resident-roster').querySelector('.error-state')).not.toBeNull();
    expect(ctx.deps.showToast).not.toHaveBeenCalled();
  });

  it('does not publish a delayed read after a restore generation or terrarium switch', async () => {
    let resolve;
    vi.stubGlobal('fetch', vi.fn(() => new Promise(done => { resolve = done; })));
    baseline.populateBaselineForm({ bioactive: false });
    const pending = baseline.loadBaseline();
    settings.invalidateSettingsForms();
    appState.activeTerrarium = 'synthetic-b';
    resolve({ ok: true, json: async () => ({ bioactive: true }) });
    await pending;
    expect(toggle().checked).toBe(false);
    expect(appState.baselineFormTerrarium).toBeNull();
  });
});
