import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import dashboard from '../../public/html/09-tab-settings-shell-setup-dashboard.html?raw';
import { appState, createInitialAppState } from '../../public/app/app-state.js';
import * as settings from '../../public/app/features/settings/state.js';
import * as system from '../../public/app/features/settings/system.js';
import { createOverviewReadingSettings } from '../../public/app/features/settings/overview-reading.js';
import { deferred } from './evidence-fixture.js';

const target = 'synthetic-a';
const pair = label => ({ terrarium: target, label });
const selection = label => ({ mode: 'named', selectedProbe: pair(label), meanProbes: [] });
const original = { temperatureUnit: 'c', overviewSensor: selection('top') };
const changed = { temperatureUnit: 'f', overviewSensor: selection('lower') };
const response = (body, status = 200) => ({ ok: status < 400, status, json: async () => body });
const uncertain = () => response({ code: 'CONFIG_SAVE_UNCONFIRMED', error: 'Configuration changed, but durability is unconfirmed. Check saved settings.' }, 503);
const byId = id => document.getElementById(id);
const submit = id => byId(id).dispatchEvent(new Event('submit', { cancelable: true }));
const unitForm = 'config-form';
const readingForm = 'overview-reading-form';
const status = id => id === unitForm ? byId('config-form-status') : byId(id).querySelector('[role="status"]');
const button = id => byId(id).querySelector('[type="submit"]');
const tracker = id => id === unitForm ? 'systemEngine' : 'overviewReading';
const settle = () => vi.waitFor(() => expect(settings.hasPendingSettingsWrite(target)).toBe(false));
let ctx, reading, transport;
let epoch = 0;

beforeEach(async () => {
  Object.assign(appState, createInitialAppState(), { activeTerrarium: target, currentConfigTerrarium: target, evidenceEpoch: ++epoch,
    currentConfig: structuredClone(original), currentBaseline: { environment_targets: {} }, baselineFormTerrarium: target });
  appState.configCacheByTerrarium.set(target, { config: original, fetchedAt: Date.now() });
  document.body.innerHTML = `${dashboard}<form id="baseline-form"><input id="target-temp-day-min" value="21"></form>`;
  transport = vi.fn(async url => response(url.includes('latest') ? { probe_series: [{ recorded_label: 'top' }, { recorded_label: 'lower' }] } : original));
  vi.stubGlobal('fetch', transport);
  ctx = { state: appState, deps: { document, fetch: transport, showToast: vi.fn(), getActiveTabId: () => 'tab-settings',
    temperatureUnit: () => appState.currentConfig.temperatureUnit, convertTargetTemperatureInputsUnit: vi.fn(),
    populateEnvironmentTargetFields: vi.fn(), hasPendingSettingsWrite: settings.hasPendingSettingsWrite,
    captureRequestContext: () => ({ terrarium: appState.activeTerrarium, evidenceEpoch: appState.evidenceEpoch }),
    requestContextIsCurrent: request => request.terrarium === appState.activeTerrarium && request.evidenceEpoch === appState.evidenceEpoch,
    apiPathForTerrarium: (path, id) => `${path}${path.includes('?') ? '&' : '?'}terrarium=${id}`
  }, actions: {} };
  // bindSettingsControls wraps the original context before initializing System;
  // Overview Reading retains the original. Both share only the application state.
  const settingsContext = { ...ctx, deps: { ...ctx.deps } };
  settings.init(settingsContext); system.init(settingsContext); system.setupSystemSettingsControls();
  reading = createOverviewReadingSettings(ctx);
  await reading.load();
  transport.mockClear();
  for (const owner of ['systemEngine', 'dashboardConfig', 'enclosureBaseline']) settings.markSettingsFormClean(owner);
  byId('terrarium-display-name').value = 'Keep this branding draft';
  byId('target-temp-day-min').value = '24';
  byId('temperature-unit').value = 'f';
  const probe = byId('overview-reading-probe');
  probe.value = '1'; probe.dispatchEvent(new Event('change'));
});

afterEach(() => {
  vi.unstubAllGlobals();
  settings.registerDirtySnapshotProvider('overviewReading', null);
});

const methods = () => transport.mock.calls.map(([, options]) => options?.method || 'GET');
function expectDrafts(form) {
  expect(byId('temperature-unit').value).toBe('f');
  expect(byId('overview-reading-probe').selectedOptions[0].textContent).toContain('lower');
  expect(settings.isSettingsFormDirty(form === unitForm ? 'overviewReading' : 'systemEngine')).toBe(true);
  expect(settings.isSettingsFormDirty('enclosureBaseline')).toBe(true);
  expect(settings.isSettingsFormDirty('dashboardConfig')).toBe(true);
  expect(byId('terrarium-display-name').value).toBe('Keep this branding draft');
  expect(ctx.deps.populateEnvironmentTargetFields).not.toHaveBeenCalled();
  expect(ctx.deps.showToast).not.toHaveBeenCalledWith(expect.any(String), 'success');
}

for (const form of [unitForm, readingForm]) {
  const field = form === unitForm ? 'temperatureUnit' : 'overviewSensor';
  const checked = { ...original, [field]: changed[field] };
  const other = form === unitForm ? readingForm : unitForm;

  it.each([502, 504])(`${form} checks a possibly committed write after an unreadable %i before either editor can retry`, async code => {
    const gateway = { ok: false, status: code, json: async () => { throw new SyntaxError('gateway HTML'); } };
    transport.mockResolvedValueOnce(gateway).mockRejectedValueOnce(new Error('still offline'));
    submit(form); await settle();
    expect(methods()).toEqual(['POST', 'GET']);
    expect(transport.mock.calls[1]).toEqual([`/api/config?terrarium=${target}`, { cache: 'no-store' }]);
    expect(appState.configCacheByTerrarium.has(target)).toBe(false);
    expect(settings.isSettingsFormDirty(tracker(form))).toBe(true);
    expect(button(form).textContent).toMatch(/check/i);
    submit(other); await settle();
    expect(methods()).toEqual(['POST', 'GET']);
    transport.mockResolvedValueOnce(response(checked));
    submit(form); await settle();
    expect(methods()).toEqual(['POST', 'GET', 'GET']);
    expect(appState.currentConfig).toEqual(checked);
    expect(status(form).textContent).toContain('restart');
    expectDrafts(form);
  });

  it.each([
    ['unrecognized 500', response({ code: 'UPSTREAM_ERROR' }, 500)],
    ['unexpected 503', response({}, 503)],
    ['redirected rejection', { ...response({ code: 'CONFIG_SAVE_FAILED' }, 500), redirected: true }],
    ['wrong enclosure', { ...response({ code: 'CONFIG_SAVE_FAILED' }, 500), url: '/api/config?terrarium=foreign' }]
  ])(`${form} reconciles the %s response before offering another save`, async (_, reply) => {
    transport.mockResolvedValueOnce(reply).mockResolvedValueOnce(response(original));
    submit(form); await settle();
    expect(methods()).toEqual(['POST', 'GET']);
    expect(status(form).textContent).toMatch(/different/i);
    expect(settings.isSettingsFormDirty(tracker(form))).toBe(true);
    expectDrafts(form);
  });

  it.each(['lost', 'wrong value', 'foreign scope'])(`${form} checks the saved config after a %s receipt`, async reason => {
    if (reason === 'lost') transport.mockRejectedValueOnce(new Error('transport interrupted'));
    else transport.mockResolvedValueOnce(response(reason === 'wrong value' ? original : { ...checked, terrarium: 'foreign' }));
    transport.mockResolvedValueOnce(response(checked));
    submit(form); await settle();
    expect(methods()).toEqual(['POST', 'GET']);
    expect(status(form).textContent).toContain('restart');
    expect(appState.currentConfig).toEqual(checked);
    expectDrafts(form);
  });

  it(`${form} checks a visible replacement before acknowledging the current value without claiming durability`, async () => {
    const wait = deferred();
    transport.mockResolvedValueOnce(uncertain()).mockReturnValueOnce(wait.promise);
    submit(form);
    await vi.waitFor(() => expect(methods()).toEqual(['POST', 'GET']));
    expect(transport.mock.calls[1][0]).toBe(`/api/config?terrarium=${target}`);
    expect(transport.mock.calls[1][1]).toMatchObject({ cache: 'no-store' });
    expect(settings.isSettingsFormDirty(tracker(form))).toBe(true);
    expect(button(form).disabled).toBe(true);
    submit(form); submit(other);
    expect(methods()).toEqual(['POST', 'GET']);
    wait.resolve(response(checked)); await settle();
    expect(appState.currentConfig).toEqual(checked);
    expect(appState.configCacheByTerrarium.has(target)).toBe(false);
    expect(status(form).hidden).toBe(false);
    expect(status(form).textContent).toMatch(/restart/);
    expect(settings.isSettingsFormDirty(tracker(form))).toBe(false);
    expect(ctx.deps.convertTargetTemperatureInputsUnit.mock.calls).toEqual(form === unitForm ? [['c', 'f']] : []);
    expectDrafts(form);
    transport.mockResolvedValueOnce(response(checked));
    submit(form); await settle();
    expect(methods().filter(method => method === 'POST')).toHaveLength(1);
  });

  it(`${form} keeps a differing draft and allows a separate intentional save after the check`, async () => {
    transport.mockResolvedValueOnce(uncertain()).mockResolvedValueOnce(response(original));
    submit(form); await settle();
    expect(methods()).toEqual(['POST', 'GET']);
    expect(status(form).textContent).toMatch(/differ/i);
    expect(settings.isSettingsFormDirty(tracker(form))).toBe(true);
    expect(appState.currentConfig).toEqual(original);
    expectDrafts(form);
    transport.mockResolvedValueOnce(response(checked));
    submit(form); await settle();
    expect(methods()).toEqual(['POST', 'GET', 'POST']);
    expect(settings.isSettingsFormDirty(tracker(form))).toBe(false);
  });

  it(`${form} blocks replay through failed, incomplete and foreign reads, including the other config client`, async () => {
    transport.mockResolvedValueOnce(uncertain()).mockRejectedValueOnce(new Error('offline'));
    submit(form); await settle();
    expect(methods()).toEqual(['POST', 'GET']);
    expect(button(form).textContent).toMatch(/check/i);
    expect(status(form).textContent).toMatch(/may have changed/i);
    submit(other); await settle();
    expect(methods()).toEqual(['POST', 'GET']);
    for (const invalid of [response({}, 503), response({}), response({ ...checked, terrarium: 'foreign' }),
      { ...response(checked), url: 'https://example.test/api/config?terrarium=foreign' },
      { ...response(checked), json: async () => { throw new SyntaxError('truncated'); } },
      response({ ...checked, overviewSensor: selection('top'), temperatureUnit: 'invalid' }),
      response({ ...checked, overviewSensor: { ...selection('top'), selectedProbe: { terrarium: 'foreign', label: 'private' } } })]) {
      transport.mockResolvedValueOnce(invalid);
      submit(form); await settle();
      expect(settings.isSettingsFormDirty(tracker(form))).toBe(true);
      expect(appState.currentConfig).toEqual(original);
      expect(status(form).textContent).not.toContain('private');
      expectDrafts(form);
    }
    transport.mockResolvedValueOnce(response(checked));
    submit(form); await settle();
    expect(methods().filter(method => method === 'POST')).toHaveLength(1);
    expect(appState.currentConfig).toEqual(checked);
    expect(status(form).textContent).toMatch(/restart/);
  });

  it(`${form} distinguishes a rejected request from an unconfirmed replacement`, async () => {
    const code = form === unitForm ? 'CONFIG_SAVE_FAILED' : 'OVERVIEW_CONFIG_INVALID';
    transport.mockResolvedValueOnce(response({ code, error: 'private path' }, form === unitForm ? 500 : 400));
    submit(form); await settle();
    expect(methods()).toEqual(['POST']);
    expect(settings.isSettingsFormDirty(tracker(form))).toBe(true);
    if (form === unitForm) expect(ctx.deps.showToast).toHaveBeenCalledWith('Configuration could not be saved.', 'error');
    else expect(status(form).textContent).toContain('Invalid overview sensor configuration');
    expectDrafts(form);
  });

  it(`${form} cannot apply a late check to another enclosure`, async () => {
    const wait = deferred();
    transport.mockResolvedValueOnce(uncertain()).mockReturnValueOnce(wait.promise);
    submit(form);
    await vi.waitFor(() => expect(methods()).toEqual(['POST', 'GET']));
    appState.activeTerrarium = appState.currentConfigTerrarium = 'synthetic-b';
    appState.evidenceEpoch++;
    const fresh = { temperatureUnit: 'c', overviewSensor: { mode: 'named', selectedProbe: null, meanProbes: [] } };
    appState.currentConfig = structuredClone(fresh);
    status(form).textContent = 'Other enclosure';
    wait.resolve(response(checked)); await settle();
    expect(appState.currentConfig).toEqual(fresh);
    expect(status(form).textContent).toBe('Other enclosure');
    expect(ctx.deps.showToast).not.toHaveBeenCalled();
    expect(methods()).toEqual(['POST', 'GET']);
  });

  it.each(['post', 'read'])(`${form} drops a stale %s across an A–B–A epoch change`, async phase => {
    const wait = deferred();
    if (phase === 'read') transport.mockResolvedValueOnce(uncertain());
    transport.mockReturnValueOnce(wait.promise);
    submit(form);
    await vi.waitFor(() => expect(transport).toHaveBeenCalledTimes(phase === 'read' ? 2 : 1));
    appState.activeTerrarium = 'b'; appState.evidenceEpoch++;
    appState.activeTerrarium = target; appState.evidenceEpoch++;
    status(form).textContent = 'Fresh context';
    wait.resolve(phase === 'post' ? uncertain() : response(checked)); await settle();
    expect(appState.currentConfig).toEqual(original);
    expect(ctx.deps.showToast).not.toHaveBeenCalled();
    expect(ctx.deps.convertTargetTemperatureInputsUnit).not.toHaveBeenCalled();
    expect(status(form).textContent).toBe('Fresh context');
  });
}

it('verifies mean membership and remembered named selection before updating the shared cached reading', async () => {
  const mode = byId('overview-reading-mode');
  mode.value = 'mean'; mode.dispatchEvent(new Event('change'));
  document.querySelector('[data-reading-index="1"]').click();
  const savedMean = { mode: 'mean', selectedProbe: pair('lower'), meanProbes: [pair('lower')] };
  transport.mockResolvedValueOnce(uncertain()).mockResolvedValueOnce(response({ ...original,
    overviewSensor: { ...savedMean, meanProbes: [pair('lower'), pair('lower')] } }));
  submit(readingForm); await settle();
  expect(status(readingForm).textContent).toMatch(/may have changed/i);
  expect(appState.currentConfig.overviewSensor).toEqual(original.overviewSensor);
  const actual = { ...savedMean, meanProbes: [pair('top')] };
  transport.mockResolvedValueOnce(response({ ...original, overviewSensor: actual }));
  submit(readingForm); await settle();
  expect(appState.currentConfig.overviewSensor).toEqual(actual);
  expect(document.querySelector('[data-reading-index="1"]').checked).toBe(true);
  expect(settings.isSettingsFormDirty('overviewReading')).toBe(true);
  expect(methods()).toEqual(['POST', 'GET', 'GET']);
});

it('an unreadable success receipt is reconciled without replacing a newer draft', async () => {
  const check = deferred();
  transport.mockResolvedValueOnce({ ok: true, json: async () => { throw new SyntaxError('incomplete receipt'); } })
    .mockReturnValueOnce(check.promise);
  submit(unitForm);
  await vi.waitFor(() => expect(methods()).toEqual(['POST', 'GET']));
  byId('temperature-unit').value = 'c';
  check.resolve(response({ temperatureUnit: 'f' })); await settle();
  expect(appState.currentConfig.temperatureUnit).toBe('f');
  expect(byId('temperature-unit').value).toBe('c');
  expect(settings.isSettingsFormDirty('systemEngine')).toBe(true);
  expect(status(unitForm).textContent).toMatch(/restart/);
  expect(ctx.deps.showToast).not.toHaveBeenCalled();
});

it('a fresh scope does not inherit an earlier check or its selection even when a reading load needs retry', async () => {
  transport.mockResolvedValueOnce(uncertain()).mockResolvedValueOnce(response({}, 503));
  submit(readingForm); await settle();
  expect(button(readingForm).textContent).toMatch(/check/i);
  appState.evidenceEpoch++;
  reading.reset({ scopeChanged: true });
  transport.mockRejectedValueOnce(new Error('offline'));
  await reading.load({ discover: false });
  expect(button(readingForm).disabled).toBe(true);
  expect(button(readingForm).textContent).toBe('Save reading display');
  const retry = document.querySelector('[data-reading-retry]');
  expect(retry.hidden).toBe(false);
  retry.click();
  await vi.waitFor(() => expect(button(readingForm).disabled).toBe(false));
  expect(byId('overview-reading-probe').selectedOptions[0].textContent).toContain('top');
  expect(settings.isSettingsFormDirty('overviewReading')).toBe(false);
  expect(methods().filter(method => method === 'POST')).toHaveLength(1);
});
