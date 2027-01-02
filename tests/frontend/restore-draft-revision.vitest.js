import { afterEach, expect, it, vi } from 'vitest';
import { HASH, RESTORE_JOB, html, ownerContextState, response } from './backup-owner-test-fixtures.js';
import { SELECTIVE_RESTORE_STORAGE_KEY as key } from '../../public/app/features/backup-restore/restore-session.js';

const pointer = { id: RESTORE_JOB, sha256: HASH, mode: 'overwrite' };
let owner;
afterEach(() => {
  owner?.abort();
  localStorage.clear();
  document.body.replaceChildren();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function workspace() {
  vi.resetModules();
  const backup = await import('../../public/app/features/backup-restore/index.js');
  const settings = await import('../../public/app/features/settings/state.js');
  const features = await import('../../public/app/features/experimental-features.js');
  const manager = await import('../../public/app/features/terrarium-manager/index.js');
  const { experimentalIdentityKey } = await import('../../public/app/core/experimental-access.js');
  const { appState: state } = await import('../../public/app/app-state.js');
  document.body.innerHTML = `${html}<form id="baseline-form"><input id="care" value="current"></form>
    <form id="overview-reading-form"><input id="reading" value="existing"></form>`;
  document.getElementById('data-protection-section').hidden = false;
  Object.assign(state, ownerContextState(), { activeTerrarium: 'fern', terrariumsRegistry: [{ id: 'fern' }],
    registryReadinessKnown: true, registryReadinessScope: 'real', registryNeedsSetup: false,
    registryReadinessGeneration: 1, registryRequestSequence: 1, settingsFormGeneration: 1 });
  const ctx = { state, deps: { document, window, currentRole: () => 'owner', escapeHtml: String } };
  const actions = ctx.actions = {
    showConfirmDialog: vi.fn(async () => true), showToast: vi.fn(), getActiveTabId: () => 'tab-settings',
    fetchTerrariums: vi.fn(manager.fetchTerrariums), resetOverviewReading: vi.fn(),
    refreshSettingsFormsForTerrarium: vi.fn(async () => true), anySettingsFormDirty: settings.anySettingsFormDirty,
    confirmDiscardSettingsChanges: settings.confirmDiscardSettingsChanges,
    syncExperimentalIdentity: () => features.syncExperimentalIdentity(ctx)
  };
  Object.assign(state.experimentalFeatures, { features: { blue_whale: false }, authorityVerified: true,
    identity: experimentalIdentityKey(ctx), bound: true, demoActive: false, errors: {}, workspaceGeneration: state.demoWorkspaceGeneration });
  ctx.deps.experimentalWorkStatus = () => ({ blue_whale: backup.experimentalBackupWorkStatus() });
  manager.init(ctx);
  settings.init(ctx);
  backup.init(ctx);
  settings.markSettingsFormClean('overviewReading');
  settings.markSettingsFormClean('enclosureBaseline');
  const reading = document.getElementById('reading');
  localStorage.setItem(key, JSON.stringify(pointer));
  settings.setupSettingsCollapsibles();
  settings.openSettingsSection('data-protection-section');
  actions.syncExperimentalBackupAvailability = backup.syncExperimentalBackupAvailability;
  actions.syncExperimentalIdentity();
  owner = new AbortController();
  const start = () => backup.bindBackupRestoreControls(ctx, {}, { signal: owner.signal });
  return { state, settings, actions, reading, start, ctx };
}

it.each(['before', 'during'])('keeps an open Caretaker Log %s the registry read until a safe retry', async when => {
  const { state, actions, start } = await workspace();
  state.selectedDate = '2026-09-11';
  actions.setSelectedDateAndSync = vi.fn(date => { state.selectedDate = date; });
  document.body.insertAdjacentHTML('beforeend', '<div id="caretaker-modal" hidden><textarea id="txt-caretaker-note"></textarea></div>');
  const modal = document.getElementById('caretaker-modal');
  const note = document.getElementById('txt-caretaker-note');
  function open() { modal.hidden = false; note.value = 'unsaved log'; }
  if (when === 'before') open();
  let retry = false;
  vi.stubGlobal('fetch', vi.fn(async url => {
    if (url === `/api/backup/restore/jobs/${pointer.id}`) return response({ ...pointer, status: 'applied', files_written_count: 1 });
    if (url !== '/api/terrariums') throw new Error(`Unexpected request: ${url}`);
    if (!retry && when === 'during') open();
    return response({ needs_setup: false, default_terrarium: 'fern', terrariums: [{ id: 'fern' }] });
  }));
  start();
  await vi.waitFor(() => expect(state.dataProtectionBusy).toBe(false));
  expect(actions.fetchTerrariums).toHaveBeenCalledTimes(Number(when === 'during'));
  expect(actions.refreshSettingsFormsForTerrarium).not.toHaveBeenCalled();
  expect(note.value).toBe('unsaved log');
  expect(state.selectedDate).toBe('2026-09-11');
  expect(document.getElementById('baseline-form').hasAttribute('inert')).toBe(true);
  expect(JSON.parse(localStorage.getItem(key))).toMatchObject(pointer);
  retry = true;
  modal.hidden = true;
  document.getElementById('btn-staged-restore-refresh').click();
  await vi.waitFor(() => expect(localStorage.getItem(key)).toBeNull());
  expect(actions.setSelectedDateAndSync).toHaveBeenCalledExactlyOnceWith(new Date().toLocaleDateString('en-CA'));
  expect(document.getElementById('baseline-form').hasAttribute('inert')).toBe(false);
});

it('keeps a detached applied hold until the open Caretaker Log closes', async () => {
  const { state, actions, start } = await workspace();
  const { detachedRestoreHold } = await import('../../public/app/features/backup-restore/staged-restore.js');
  document.body.insertAdjacentHTML('beforeend', '<div id="caretaker-modal"><textarea id="txt-caretaker-note">open log</textarea></div>');
  actions.setSelectedDateAndSync = vi.fn();
  vi.stubGlobal('fetch', vi.fn(async url => {
    if (url === `/api/backup/restore/jobs/${pointer.id}`) return response({ ...pointer, status: 'applied', files_written_count: 1 });
    if (url === '/api/terrariums') return response({ needs_setup: false, default_terrarium: 'fern', terrariums: [{ id: 'fern' }] });
    throw new Error(`Unexpected request: ${url}`);
  }));
  start();
  await vi.waitFor(() => expect(state.dataProtectionBusy).toBe(false));
  owner.abort();
  const hold = detachedRestoreHold(document);
  expect(hold.pausedArchive.workspaceStatus).toBe('applied');
  localStorage.removeItem(key);
  owner = new AbortController();
  start();
  await vi.waitFor(() => expect(hold.check).toBeUndefined());
  expect(detachedRestoreHold(document)).toBe(hold);
  expect(actions.fetchTerrariums).not.toHaveBeenCalled();
  expect(document.getElementById('txt-caretaker-note').value).toBe('open log');
  expect(document.getElementById('baseline-form').hasAttribute('inert')).toBe(true);
  document.getElementById('caretaker-modal').hidden = true;
  actions.syncExperimentalBackupAvailability();
  await vi.waitFor(() => expect(detachedRestoreHold(document)).toBeNull());
  expect(actions.setSelectedDateAndSync).toHaveBeenCalledExactlyOnceWith(new Date().toLocaleDateString('en-CA'));
  expect(document.getElementById('baseline-form').hasAttribute('inert')).toBe(false);
});

it.each(['editor before', 'editor during', 'new reading', 'timelapse during', 'timelapse clean', 'timelapse consent'])(
  'keeps the applied restore reference and editor pause on %s', async phase => {
    const { state, actions, reading, start } = await workspace();
    if (phase === 'editor before') state.caretakerNoteSaving = true;
    if (phase === 'timelapse consent') {
      reading.value = 'unsaved';
      actions.showConfirmDialog.mockImplementationOnce(async () => { state.timelapseInputRevision = 1; return true; });
    }
    if (phase === 'timelapse during') reading.value = 'unsaved';
    vi.stubGlobal('fetch', vi.fn(async url => {
      if (url === `/api/backup/restore/jobs/${pointer.id}`) return response({ ...pointer, status: 'applied', files_written_count: 1 });
      if (url !== '/api/terrariums') throw new Error(`Unexpected request: ${url}`);
      if (phase === 'editor during') state.caretakerResidentEditor = { view: { confirming: true } };
      if (phase === 'new reading') reading.value = 'newer';
      if (phase === 'timelapse clean' || phase === 'timelapse during') state.timelapseInputRevision = 2;
      return response({ needs_setup: false, default_terrarium: 'fern', terrariums: [{ id: 'fern' }] });
    }));
    start();
    await vi.waitFor(() => expect(state.dataProtectionBusy).toBe(false));
    expect(fetch).toHaveBeenCalled();
    expect(actions.fetchTerrariums).toHaveBeenCalledTimes(['editor before', 'timelapse consent'].includes(phase) ? 0 : 1);
    expect(actions.refreshSettingsFormsForTerrarium).not.toHaveBeenCalled();
    expect(actions.resetOverviewReading).not.toHaveBeenCalled();
    expect(document.getElementById('baseline-form').hasAttribute('inert')).toBe(true);
    expect(JSON.parse(localStorage.getItem(key))).toMatchObject(pointer);
    expect(reading.value).toBe(phase === 'new reading' ? 'newer' : ['timelapse consent', 'timelapse during'].includes(phase) ? 'unsaved' : 'existing');
  });

it('checks the Timelapse revision even for deferred consent on clean Settings', async () => {
  const { state, settings } = await workspace();
  let discard;
  expect(await settings.confirmDiscardSettingsChanges({ deferReset: check => { discard = check; } })).toBe(true);
  expect(discard()).toBe(true);
  state.timelapseInputRevision = 1;
  expect(discard()).toBe(false);
});

it('access loss still clears Overview reading during a preliminary refresh', async () => {
  const { ctx, actions } = await workspace();
  const { invalidateEvidenceViews } = await import('../../public/app/features/evidence/paging.js');
  invalidateEvidenceViews(ctx, { preserveOverviewReading: true, accessLost: true });
  expect(actions.resetOverviewReading).toHaveBeenCalledWith({ scopeChanged: true });
});
