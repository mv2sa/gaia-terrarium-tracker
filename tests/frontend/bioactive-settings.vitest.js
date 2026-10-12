import fs from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { appState } from '../../public/app/app-state.js';
import * as baseline from '../../public/app/features/settings/baseline.js';
import * as settings from '../../public/app/features/settings/state.js';
import { renderErrorState } from '../../public/components.js';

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
afterEach(() => vi.unstubAllGlobals());

describe('Bioactive baseline UI', () => {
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
