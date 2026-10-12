import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createOverviewReadingSettings } from '../../public/app/features/settings/overview-reading.js';
import * as settings from '../../public/app/features/settings/state.js';
import { appState, createInitialAppState } from '../../public/app/app-state.js';
import { sensorReadings } from '../../public/app/features/overview/readings.js';
import { deferred } from './evidence-fixture.js';
import { init as initOnboarding, renderOnboardingChecklist } from '../../public/app/features/onboarding/index.js';
import { buildSetupValidationHtml } from '../../public/app/features/setup-validation.js';
import { escapeHtml, escapeAttr } from '../../public/app/domain/html-escape.js';

const pair = label => ({ terrarium: 'custom-a', label });
const named = { mode: 'named', selectedProbe: pair('recorded-top'), meanProbes: [] };
const latest = { probe_series: [{ recorded_label: 'recorded-top', name: 'Upper canopy' }, { recorded_label: 'recorded-bottom', name: 'Lower shelter' }, { recorded_label: 'new-probe', name: 'New probe' }] };
const response = data => ({ ok: true, json: async () => data });
let ctx, feature, config;
beforeEach(() => {
  Object.assign(appState, createInitialAppState(), { activeTerrarium: 'custom-a' });
  document.body.innerHTML = readFileSync('public/html/09-tab-settings-shell-setup-dashboard.html', 'utf8');
  config = { overviewSensor: named };
  ctx = { state: appState, deps: { document, captureRequestContext: () => ({ terrarium: appState.activeTerrarium, epoch: appState.evidenceEpoch }), requestContextIsCurrent: request => request.terrarium === appState.activeTerrarium && request.epoch === appState.evidenceEpoch,
    apiPathForTerrarium: (path, id) => `${path}${path.includes('?') ? '&' : '?'}terrarium=${id}`, hasPendingSettingsWrite: settings.hasPendingSettingsWrite,
    fetch: vi.fn(async path => response(path.includes('latest') ? latest : config)) }, actions: {} };
  settings.init(ctx); feature = createOverviewReadingSettings(ctx);
});
afterEach(() => { vi.restoreAllMocks(); settings.registerDirtySnapshotProvider('overviewReading', null); });
const selectMean = () => { const mode = document.querySelector('[data-reading-mode]'); mode.value = 'mean'; mode.dispatchEvent(new Event('change')); };
const submit = () => document.getElementById('overview-reading-form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));

it('loads saved configuration without unsolicited discovery and skips sensor-disabled enclosures', async () => {
  await feature.load({ discover: false });
  expect(ctx.deps.fetch.mock.calls.map(([url]) => url)).toEqual(['/api/config?terrarium=custom-a']);
  expect(document.querySelector('[data-reading-discover]')).toBeNull();
  appState.terrariumsRegistry = [{ id: 'custom-a', has_sensors: false }];
  await feature.load({ discover: true });
  expect(ctx.deps.fetch.mock.calls.some(([url]) => url.includes('/api/sensors/latest'))).toBe(false);
  expect(document.querySelector('[data-reading-discover]')).toBeNull();
  expect(document.querySelector('#overview-reading-form [role="status"]').textContent).toContain('Sensors are not configured');
});

it('shows the actual default name without dirtying or saving, then concretizes its recorded pair on Save', async () => {
  config = {};
  await feature.load();
  const select = document.querySelector('[data-reading-probe]');
  expect(select.selectedOptions[0].textContent).toContain('Upper canopy');
  expect(select.textContent).not.toContain('Default named probe');
  expect(settings.isSettingsFormDirty('overviewReading')).toBe(false);
  expect(ctx.deps.fetch.mock.calls.some(([, options]) => options.method === 'POST')).toBe(false);
  submit();
  await vi.waitFor(() => expect(document.querySelector('#overview-reading-form [role="status"]').textContent).toContain('saved'));
  const [, options] = ctx.deps.fetch.mock.calls.find(([, options]) => options.method === 'POST');
  expect(JSON.parse(options.body).overviewSensor.selectedProbe).toEqual(pair('recorded-top'));
});

it.each([
  [{ name: 'Missing recorded identity' }, { recorded_label: 'second', name: 'Second' }],
  [{ recorded_label: 'same', name: 'First' }, { recorded_label: 'same', name: 'Duplicate' }]
])('never guesses a replacement default from malformed or duplicate first identities: %j', async (...probes) => {
  config = {};
  ctx.deps.fetch.mockImplementation(async path => response(path.includes('latest') ? { probe_series: probes } : config));
  await feature.load();
  expect(document.querySelector('[data-reading-probe]').value).toBe('');
  submit(); expect(ctx.deps.fetch.mock.calls.some(([, options]) => options.method === 'POST')).toBe(false);
  expect(settings.isSettingsFormDirty('overviewReading')).toBe(false);
});

it('loads actual recorded identities, explicitly selects a cohort, saves only that setting and clears dirty/idle state', async () => {
  await feature.load();
  expect(settings.isSettingsFormDirty('overviewReading')).toBe(false);
  expect(ctx.deps.fetch.mock.calls.every(([, init]) => !init.method)).toBe(true);
  expect(document.querySelector('[data-reading-probe]').textContent).toContain('Upper canopy · Recorded label: recorded-top');
  selectMean();
  expect(document.querySelectorAll('[data-reading-cohort] input:checked')).toHaveLength(0);
  submit(); expect(document.querySelector('[data-reading-error]').hidden).toBe(false);
  document.querySelector('[data-reading-index="0"]').click();
  document.querySelector('[data-reading-index="1"]').click();
  expect(settings.anySettingsFormDirty()).toBe(true);
  expect(document.querySelector('[data-reading-index="2"]').checked).toBe(false);
  submit();
  await vi.waitFor(() => expect(document.querySelector('#overview-reading-form [role="status"]').textContent).toContain('saved'));
  const [, options] = ctx.deps.fetch.mock.calls.find(([, init]) => init.method === 'POST');
  expect(JSON.parse(options.body)).toEqual({ overviewSensor: { mode: 'mean', selectedProbe: pair('recorded-top'), meanProbes: [pair('recorded-top'), pair('recorded-bottom')] } });
  expect(settings.isSettingsFormDirty('overviewReading')).toBe(false);
  expect(appState.pendingSettingsWrites.size).toBe(0);
});

it('discovers on focus or mode editing after a config-only load, preserves the cohort, and shows discovery failures', async () => {
  config = { overviewSensor: { mode: 'mean', selectedProbe: null, meanProbes: [pair('recorded-top')] } };
  await feature.load({ discover: false });
  document.querySelector('[data-reading-mode]').focus();
  await vi.waitFor(() => expect(document.querySelectorAll('[data-reading-cohort] input')).toHaveLength(3));
  expect(document.querySelectorAll('[data-reading-cohort] input:checked')).toHaveLength(1);
  expect(document.querySelector('[data-reading-index="2"]').checked).toBe(false);
  feature.reset({ scopeChanged: true }); await feature.load({ discover: false });
  ctx.deps.fetch.mockImplementation(async path => { if (path.includes('latest')) throw Error('Offline'); return response(config); });
  selectMean();
  await vi.waitFor(() => expect(document.querySelector('[data-reading-retry]').hidden).toBe(false));
  expect(document.querySelector('#overview-reading-form [role="status"]').textContent).toContain('could not be loaded');
  expect(document.querySelectorAll('[data-reading-cohort] input:checked')).toHaveLength(1);
});

it('retains missing saved pairs and does not select newly discovered probes', async () => {
  config = { overviewSensor: { mode: 'mean', selectedProbe: pair('missing'), meanProbes: [pair('missing')] } };
  await feature.load();
  const checked = document.querySelector('[data-reading-cohort] input:checked');
  expect(checked.closest('label').textContent).toContain('missing · Unavailable (saved selection)');
  expect(document.querySelectorAll('[data-reading-cohort] input:checked')).toHaveLength(1);
  await feature.load();
  expect(document.querySelectorAll('[data-reading-cohort] input:checked')).toHaveLength(1);
  expect(settings.isSettingsFormDirty('overviewReading')).toBe(false);
});

it('retry keeps keyboard focus until recovery moves it to the stable mode control', async () => {
  ctx.deps.fetch.mockRejectedValue(new Error('offline'));
  await feature.load();
  const retry = document.querySelector('[data-reading-retry]');
  retry.focus();
  const slow = deferred();
  ctx.deps.fetch.mockImplementation(path => path.includes('latest') ? Promise.resolve(response(latest)) : slow.promise);
  const pending = feature.load();
  expect(retry.hidden).toBe(false);
  expect(document.activeElement).toBe(retry);
  slow.resolve(response(config)); await pending;
  expect(retry.hidden).toBe(true);
  expect(document.activeElement).toBe(document.querySelector('[data-reading-mode]'));
});

it('late config reads preserve edits, retries preserve selections and API save errors do not clear dirty state', async () => {
  await feature.load();
  const slow = deferred(); ctx.deps.fetch.mockImplementationOnce(() => slow.promise);
  const loading = feature.load();
  selectMean(); document.querySelector('[data-reading-index="1"]').click();
  slow.resolve(response({ overviewSensor: named })); await loading;
  expect(document.querySelector('[data-reading-mode]').value).toBe('mean');
  expect(document.querySelector('[data-reading-index="1"]').checked).toBe(true);
  ctx.deps.fetch.mockImplementation(async () => { throw Error('offline'); });
  await feature.load();
  expect(document.querySelector('[data-reading-retry]').hidden).toBe(false);
  expect(document.querySelector('[data-reading-index="1"]').checked).toBe(true);
  submit();
  await vi.waitFor(() => expect(document.querySelector('#overview-reading-form [role="status"]').textContent).toContain('Could not save'));
  expect(settings.isSettingsFormDirty('overviewReading')).toBe(true);
  expect(appState.pendingSettingsWrites.size).toBe(0);
});

it('rejects ABA responses even when abort is ignored and preserves unavailable initial state', async () => {
  const slow = deferred(); ctx.deps.fetch.mockImplementationOnce(() => slow.promise);
  const old = feature.load();
  appState.activeTerrarium = 'custom-b'; appState.evidenceEpoch++; feature.reset();
  appState.activeTerrarium = 'custom-a'; appState.evidenceEpoch++; feature.reset();
  ctx.deps.fetch.mockRejectedValue(new Error('offline'));
  await feature.load(); slow.resolve(response({ overviewSensor: named })); await old;
  expect(document.querySelector('#overview-reading-form [type="submit"]').disabled).toBe(true);
  expect(document.querySelector('[data-reading-retry]').hidden).toBe(false);
});

it('a save fences an older settings read and malformed or foreign selections fail closed', async () => {
  await feature.load();
  const slow = deferred(); ctx.deps.fetch.mockImplementationOnce(() => slow.promise);
  const reading = feature.load();
  selectMean(); document.querySelector('[data-reading-index="0"]').click();
  submit();
  await vi.waitFor(() => expect(document.querySelector('#overview-reading-form [role="status"]').textContent).toContain('saved'));
  slow.resolve(response({ overviewSensor: named })); await reading;
  expect(document.querySelector('[data-reading-mode]').value).toBe('mean');
  expect(settings.isSettingsFormDirty('overviewReading')).toBe(false);
  feature.reset();
  config = { overviewSensor: { mode: 'named', selectedProbe: { terrarium: 'foreign', label: 'private' }, meanProbes: [] } };
  await feature.load();
  expect(document.querySelector('#overview-reading-form [type="submit"]').disabled).toBe(true);
  expect(document.getElementById('overview-reading-form').textContent).not.toContain('private');
});

it('renders server means with converted values/extremes, per-metric partialness and every named probe', () => {
  ctx.deps.convertTempC = value => value * 1.8 + 32; ctx.deps.temperatureUnitLabel = () => '°F';
  const probes = [{ recorded_label: 'top', label: 'Upper canopy', temperature_c: 30, humidity_pct: 60 }, { recorded_label: 'bottom', label: 'Lower shelter', temperature_c: 20, humidity_pct: null }];
  const metric = { count: 2, expected: 3, min: 20, max: 30, min_probe: pair('bottom'), max_probe: pair('top'), status: 'partial' };
  document.body.innerHTML = sensorReadings(ctx, { probes, overview: { mode: 'mean', status: 'partial', mean: { temperature_c: 25, humidity_pct: null, temperature: metric, humidity: { count: 0, expected: 3, status: 'unavailable' }, excluded: [{ ...pair('missing'), metric: 'temperature', reason: 'missing' }] } } });
  const metrics = document.querySelectorAll('.overview-mean-metric');
  expect(metrics[0].textContent).toContain('77°F');
  expect(metrics[0].textContent).toContain('68°F (bottom) – 86°F (top)');
  expect(metrics[0].textContent).toContain('2 of 3');
  expect(metrics[1].textContent).toContain('Not recorded');
  expect(metrics[1].textContent).toContain('0 of 3');
  expect(document.querySelector('.overview-probe-disclosure').textContent).toContain('All probes (2)');
  expect(document.body.textContent).toContain('missing');
});

it('explicit missing named selection never falls back, including mismatched supplied probe', () => {
  ctx.deps.convertTempC = value => value; ctx.deps.temperatureUnitLabel = () => '°C';
  const probes = [{ label: 'First probe', recorded_label: 'first', temperature_c: 20 }];
  document.body.innerHTML = sensorReadings(ctx, { probes, overview: { mode: 'named', selected_probe: pair('missing'), probe: probes[0], status: 'missing' } });
  expect(document.querySelector('.evidence-missing').textContent).toContain('Selected probe missing unavailable');
  expect(document.querySelector(':scope > .overview-probes')).toBeNull();
  expect(document.querySelector('details').textContent).toContain('First probe');
});

it('fleet checklist and Setup Validation distinguish unavailable transport from actionable review', () => {
  document.body.innerHTML = readFileSync('public/html/06-tab-report.html', 'utf8');
  Object.assign(ctx.deps, { escapeHtml, escapeAttr }); initOnboarding(ctx);
  const item = { id: 'sensor', label: 'Example sensors', status: 'needs_review', complete: false, check_state: 'unavailable', review_state: 'unavailable', review_label: 'Check unavailable', action: 'Retry the check.' };
  renderOnboardingChecklist({ scope: 'fleet', items: [item, { id: 'other', complete: true }], summary: { complete: 1, total: 2, status: 'in_progress' } });
  expect(document.querySelector('#onboarding-checklist-context').textContent).toBe('Setup tasks across enclosures');
  expect(document.querySelector('#onboarding-checklist-summary').textContent).toBe('1/2 complete · 1 check unavailable');
  expect(document.querySelector('.onboarding-checklist-item').className).toContain('info');
  expect(document.querySelector('.onboarding-checklist-item').textContent).not.toContain('Needs review');
  document.body.innerHTML = buildSetupValidationHtml({ overall_status: 'warning', global_checks: [], terrariums: [{ name: 'Example', status: 'warning', capability_checks: [{ id: 'sensors', status: 'warning', check_state: 'unavailable' }] }] });
  expect(document.body.textContent).toContain('1 check unavailable');
  expect(document.querySelector('[data-setup-check-id="sensors"]').className).toContain('info');
});

it('a revoked ready flag cannot erase a named draft on retry, while an epoch reset cannot resurrect it', async () => {
  await feature.load();
  const namedControl = document.querySelector('[data-reading-probe]');
  namedControl.value = '1'; namedControl.dispatchEvent(new Event('change'));
  settings.beginSettingsWrite('custom-a'); settings.finishSettingsWrite('custom-a');
  submit();
  expect(ctx.deps.fetch.mock.calls.some(([, options]) => options.method === 'POST')).toBe(false);
  expect(document.querySelector('#overview-reading-form [type="submit"]').disabled).toBe(true);
  ctx.deps.fetch.mockRejectedValueOnce(new Error('offline')).mockRejectedValueOnce(new Error('offline'));
  await feature.load();
  expect(settings.isSettingsFormDirty('overviewReading')).toBe(true);
  expect(namedControl.selectedOptions[0].textContent).toContain('Lower shelter');
  await feature.load();
  expect(namedControl.selectedOptions[0].textContent).toContain('Lower shelter');
  expect(settings.isSettingsFormDirty('overviewReading')).toBe(true);
  // Same enclosure name after a workspace generation change is not the old draft scope.
  appState.evidenceEpoch++;
  ctx.deps.fetch.mockRejectedValueOnce(new Error('offline')).mockRejectedValueOnce(new Error('offline'));
  await feature.load();
  expect(document.querySelector('#overview-reading-form [type="submit"]').disabled).toBe(true);
  expect(namedControl.value).toBe('');
  await feature.load();
  expect(namedControl.selectedOptions[0].textContent).toContain('Upper canopy');
  expect(settings.isSettingsFormDirty('overviewReading')).toBe(false);
});
