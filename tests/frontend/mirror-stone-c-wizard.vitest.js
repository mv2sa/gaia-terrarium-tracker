import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { appState, createInitialAppState } from '../../public/app/app-state.js';
import { init, openOnboarding, setupOnboardingWizard } from '../../public/app/features/onboarding/index.js';
import { init as initResidents, readCareSheetFile } from '../../public/app/features/residents/index.js';

const el = id => document.getElementById(id);
const sheet = '# Keeper sheet\n\nLine two';
const created = { id: 'canopy', name: 'Canopy', resident: 'Fern', species: 'Fixture species' };
const receipt = { created: created.id, default_terrarium: created.id, terrariums: [created], restoredData: false };
let controller, post, toast;

beforeEach(() => {
  document.body.innerHTML = readFileSync('public/html/16-onboarding-wizard-scripts-close.html', 'utf8');
  Object.assign(appState, createInitialAppState());
  controller = new AbortController();
  toast = vi.fn();
  post = vi.fn(async () => ({ ok: true, status: 201, json: async () => receipt }));
  vi.stubGlobal('fetch', post);
  const ctx = { state: appState, deps: { document, window, readCareSheetFile },
    actions: { showToast: toast, confirmDiscardSettingsChanges: async () => true } };
  initResidents(ctx);
  init(ctx);
  setupOnboardingWizard({ signal: controller.signal });
});

afterEach(() => {
  controller.abort();
  delete appState.experimentalFeatures;
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});

function enterResident(initial) {
  openOnboarding(initial);
  el('ob-name').value = 'Canopy';
  el('ob-theme').value = 'savannah';
  el('ob-camera').checked = el('ob-sensors').checked = true;
  el('onboarding-next').click();
  el('ob-resident').value = 'Fern';
  el('ob-species').value = 'Fixture species';
  el('ob-gender').value = 'female';
  el('ob-gender-confirmed').checked = true;
  el('ob-origin').value = 'Rescue';
  el('ob-dob').value = '2024-01-02';
  el('ob-dob-confirmed').checked = true;
  el('ob-diet').value = 'One\nTwo';
  el('onboarding-next').click();
  expect(el('onboarding-create').hidden).toBe(false);
}

it.each(['paste', 'upload'])('submits every occupied wizard field after %s', async mode => {
  enterResident(mode === 'paste');
  expect(el('ob-care-sheet-fields').textContent).toContain('Optional. Paste or upload a care sheet, or add one later in Residents & Care.');
  expect(el('ob-care-sheet').placeholder).toBe('Paste a care sheet here.');
  if (mode === 'upload') {
    const input = el('ob-care-sheet-file');
    Object.defineProperty(input, 'files', { value: [new File([sheet], 'fixture.md', { type: 'text/markdown' })] });
    input.dispatchEvent(new Event('change', { bubbles: true }));
  } else el('ob-care-sheet').value = sheet;
  await vi.waitFor(() => expect(el('ob-care-sheet').value).toBe(sheet));
  el('onboarding-create').click();
  await vi.waitFor(() => expect(el('onboarding-overlay').hidden).toBe(true));
  expect(post).toHaveBeenCalledOnce();
  expect(post.mock.calls[0][0]).toBe('/api/terrariums');
  expect(JSON.parse(post.mock.calls[0][1].body)).toEqual({
    name: 'Canopy', theme: 'savannah', hasCamera: true, hasSensors: true, species: created.species,
    resident: 'Fern', gender: 'female', gender_confirmed: true, origin: 'Rescue', dob: '2024-01-02',
    dob_confirmed: true, diet: 'One\nTwo', careSheet: sheet
  });
  expect(appState.activeTerrarium).toBe(created.id);
  expect(toast).toHaveBeenCalledWith('Created Canopy.', 'success');
});

function pickSheet(text) {
  const input = el('ob-care-sheet-file');
  Object.defineProperty(input, 'files', { configurable: true, value: [new File([text], 'import.md')] });
  input.dispatchEvent(new Event('change', { bubbles: true }));
}

it('a pending account check keeps the wizard draft and sends no creation request', async () => {
  enterResident(false);
  appState.experimentalFeatures = { recordCheckRequired: true, recordProbe: {} };
  el('onboarding-create').click();
  await vi.waitFor(() => expect(el('onboarding-create').disabled).toBe(false));
  expect(post).not.toHaveBeenCalled();
  expect(el('ob-name').value).toBe('Canopy');
  expect(el('onboarding-overlay').hidden).toBe(false);
});

it('identifies a committed creation when a newer list cannot be read and prevents duplicate submission', async () => {
  const pending = Promise.withResolvers();
  post.mockReturnValueOnce(pending.promise).mockRejectedValue(new Error('Offline'));
  enterResident(false);
  el('onboarding-create').click();
  await vi.waitFor(() => expect(post).toHaveBeenCalledOnce());
  appState.terrariumsRegistry = [{ id: 'west' }];
  pending.resolve({ ok: true, json: async () => receipt });
  await vi.waitFor(() => expect(el('onboarding-error').textContent).toMatch(/Created Canopy.*could not refresh.*reload/i));
  el('onboarding-create').click();
  await vi.waitFor(() => expect(el('onboarding-create').disabled).toBe(false));
  expect(post.mock.calls.map(([, options]) => options.method || 'GET')).toEqual(['POST', 'GET', 'GET']);
  expect(toast).toHaveBeenCalledWith(expect.stringMatching(/Reload the enclosure list/), 'error');
});

it('reconciles a late creation without restoring a removed enclosure or changing the newer selection', async () => {
  const east = { id: 'east', name: 'East' }, west = { id: 'west', name: 'West' };
  Object.assign(appState, { activeTerrarium: 'east', defaultTerrarium: 'east', terrariumsRegistry: [east, west] });
  const pending = Promise.withResolvers();
  post.mockReturnValueOnce(pending.promise).mockResolvedValueOnce({ ok: true,
    json: async () => ({ scope: 'real', default_terrarium: 'west', terrariums: [west, created] }) });
  enterResident(false);
  el('onboarding-create').click();
  await vi.waitFor(() => expect(post).toHaveBeenCalledOnce());
  Object.assign(appState, { activeTerrarium: 'west', defaultTerrarium: 'west', terrariumsRegistry: [west] });
  pending.resolve({ ok: true, json: async () => ({ ...receipt, default_terrarium: 'east', terrariums: [east, west, created] }) });
  await vi.waitFor(() => expect(el('onboarding-overlay').hidden).toBe(true));
  expect(post.mock.calls.map(([, options]) => options.method || 'GET')).toEqual(['POST', 'GET']);
  expect(appState.terrariumsRegistry).toEqual([west, created]);
  expect(appState.activeTerrarium).toBe('west');
  expect(appState.defaultTerrarium).toBe('west');
  expect(toast).toHaveBeenCalledWith('Created Canopy.', 'success');
});

it('blocks Create while importing and submits only the latest completed selection', async () => {
  enterResident(false);
  pickSheet('Earlier selection');
  pickSheet(sheet);
  expect(el('onboarding-create').disabled).toBe(true);
  el('onboarding-create').click();
  await vi.waitFor(() => expect(el('onboarding-create').disabled).toBe(false));
  expect(post).not.toHaveBeenCalled();
  expect(el('ob-care-sheet').value).toBe(sheet);
  el('onboarding-create').click();
  await vi.waitFor(() => expect(el('onboarding-overlay').hidden).toBe(true));
  expect(JSON.parse(post.mock.calls[0][1].body).careSheet).toBe(sheet);
});

it('preserves later typing rather than completing an obsolete care sheet import', async () => {
  enterResident(false);
  pickSheet('Late file');
  const editor = el('ob-care-sheet');
  editor.value = 'Keeper edit';
  editor.dispatchEvent(new Event('input', { bubbles: true }));
  expect(el('onboarding-create').disabled).toBe(false);
  post.mockRejectedValueOnce(new Error('Disconnected'));
  el('onboarding-create').click();
  await vi.waitFor(() => expect(el('onboarding-error').hidden).toBe(false));
  expect(editor.value).toBe('Keeper edit');
  expect(JSON.parse(post.mock.calls[0][1].body).careSheet).toBe('Keeper edit');
});

it.each([{}, { ...receipt, created: 'other' }, { ...receipt, terrariums: [created, created] },
  { ...receipt, terrariums: [{ ...created, name: 'Other' }] }])(
  'keeps the draft and current enclosure when a successful response lacks one matching registration', async data => {
    appState.activeTerrarium = 'existing';
    enterResident(false);
    el('ob-care-sheet').value = sheet;
    post.mockResolvedValueOnce({ ok: true, json: async () => data });
    el('onboarding-create').click();
    await vi.waitFor(() => expect(el('onboarding-create').disabled).toBe(false));
    expect(el('onboarding-overlay').hidden).toBe(false);
    expect(el('onboarding-error').textContent).toMatch(/check.*before trying again/i);
    expect(appState.activeTerrarium).toBe('existing');
    expect(el('ob-care-sheet').value).toBe(sheet);
    expect(toast).not.toHaveBeenCalled();
  }
);

it('retains the draft when a connection is lost without replaying the creation', async () => {
  enterResident(true);
  el('ob-care-sheet').value = sheet;
  post.mockRejectedValueOnce(new Error('Disconnected'));
  el('onboarding-create').click();
  await vi.waitFor(() => expect(el('onboarding-error').textContent).toContain('Could not confirm creation'));
  expect(post).toHaveBeenCalledOnce();
  expect(el('onboarding-overlay').hidden).toBe(false);
  expect(el('ob-care-sheet').value).toBe(sheet);
});
