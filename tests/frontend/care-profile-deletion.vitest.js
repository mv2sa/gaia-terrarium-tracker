import { beforeEach, expect, it, vi } from 'vitest';
import { loadApp } from './helpers/load-app.js';
import shell from '../../public/index.html?raw';

let ctx, ui, state, run, baseline;
const reply = (body, status = 200) => ({ ok: status < 400, status, json: async () => body });
const card = id => document.querySelector(`[data-care-profile-id="${id}"]`);
const control = (id, action, resident = '') => card(id).querySelector(`[data-care-profile-action="${action}"]${resident ? `[data-resident-id="${resident}"]` : ''}`);
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };

beforeEach(async () => {
  const app = await loadApp('?terrarium=synthetic-enclosure');
  app.__setSettingsReadyForTest('synthetic-enclosure');
  const { appState } = await import('../../public/app/app-state.js');
  state = await import('../../public/app/features/settings/state.js');
  ui = await import('../../public/app/features/residents/care-profiles.js');
  ({ runCareProfileAction: run } = await import('../../public/app/features/residents/care-profile-actions.js'));
  const escapes = await import('../../public/app/domain/html-escape.js');
  baseline = {
    context_epoch: '1'.repeat(64), care_profiles: [
      { id: 'shared', common_name: 'Shared guidance', source: 'keeper', care_sheet: 'Synthetic guidance' },
      { id: 'unused', common_name: 'Unused guidance', source: 'keeper', care_sheet: 'Synthetic draft' }
    ],
    residents: [{ id: 'active', name: 'Fern', active: true, care_profile_id: 'shared' }, { id: 'retired', name: 'Moss', active: false, care_profile_id: 'shared' }]
  };
  document.body.innerHTML = '<form id="baseline-form"><div id="care-profiles"></div><textarea id="care-sheet"></textarea><button id="btn-add-care-profile" type="button">Add care profile</button><button type="submit">Save</button></form>';
  ctx = { state: appState, deps: { document, ...escapes, fetch: vi.fn(), apiPathForTerrarium: (path, id) => `${path}?terrarium=${encodeURIComponent(id)}`, showConfirmDialog: vi.fn(async () => true) }, actions: { populateBaselineForm: vi.fn(data => ui.renderCareProfiles(data)), showToast: vi.fn() } };
  appState.currentBaseline = baseline;
  ui.init(ctx);
  ui.renderCareProfiles(baseline);
  state.markSettingsFormClean('enclosureBaseline');
});

it('shows active and retired shared usage; only unused saved profiles offer delete; labels remain associated', () => {
  expect(card('shared').textContent).toContain('Fern');
  expect(card('shared').textContent).toContain('Moss');
  expect(card('shared').textContent).toContain('Retired');
  expect(control('shared', 'delete')).toBeNull();
  expect(card('shared').querySelectorAll('[data-care-profile-action="detach"]')).toHaveLength(2);
  expect(control('unused', 'delete').getAttribute('aria-label')).toContain('Unused guidance');
  for (const field of document.querySelectorAll('[data-care-profile-field]')) expect(field.labels.length).toBe(1);
});

it.each(['delete', 'detach'])('cancel %s sends no request', async action => {
  ctx.deps.showConfirmDialog.mockResolvedValue(false);
  await run(ctx, control(action === 'delete' ? 'unused' : 'shared', action));
  expect(ctx.deps.fetch).not.toHaveBeenCalled();
  expect(ctx.actions.populateBaselineForm).not.toHaveBeenCalled();
});

it.each(['active', 'retired'])('detaches only %s with exact scope, CAS and epoch; reloads shared profile and focuses it', async id => {
  const next = structuredClone(baseline);
  next.residents.find(resident => resident.id === id).care_profile_id = '';
  next.context_epoch = '2'.repeat(64);
  ctx.deps.fetch.mockResolvedValueOnce(reply({ ok: true, profile_removed: false, remaining_reference_count: 1 })).mockResolvedValueOnce(reply(next));
  await run(ctx, control('shared', 'detach', id));
  expect(ctx.deps.fetch).toHaveBeenNthCalledWith(1, `/api/residents/${id}/care-profile?terrarium=synthetic-enclosure`, { method: 'DELETE', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ confirmed: true, profile_id: 'shared', context_epoch: '1'.repeat(64) }) });
  expect(ctx.deps.fetch).toHaveBeenNthCalledWith(2, '/api/baseline?terrarium=synthetic-enclosure');
  expect(ctx.deps.showConfirmDialog.mock.calls[0][0].title).toContain(id === 'active' ? 'Fern' : 'Moss');
  expect(ctx.deps.showConfirmDialog.mock.calls[0][0].message).toContain('every other resident');
  expect(control('shared', 'delete')).toBeNull();
  expect(card('shared').querySelectorAll('[data-care-profile-action="detach"]')).toHaveLength(1);
  expect(document.activeElement).toBe(card('shared').querySelector('h4'));
  expect(ctx.state.currentBaseline.context_epoch).toBe('2'.repeat(64));
  expect(state.isSettingsFormDirty('enclosureBaseline')).toBe(false);
});

it('last detach preserves unused profile; a separate confirmation deletes only the saved profile', async () => {
  baseline.residents = [baseline.residents[1]];
  ui.renderCareProfiles(baseline); state.markSettingsFormClean('enclosureBaseline');
  const next = structuredClone(baseline); next.residents[0].care_profile_id = ''; next.context_epoch = '2'.repeat(64);
  ctx.deps.fetch.mockResolvedValueOnce(reply({ ok: true, profile_removed: false, remaining_reference_count: 0 })).mockResolvedValueOnce(reply(next));
  await run(ctx, control('shared', 'detach'));
  expect(control('shared', 'delete')).not.toBeNull();
  const deleted = { ...next, care_profiles: next.care_profiles.filter(profile => profile.id !== 'shared') };
  ctx.deps.fetch.mockResolvedValueOnce(reply({ ok: true, profile_id: 'shared' })).mockResolvedValueOnce(reply(deleted));
  await run(ctx, control('shared', 'delete'));
  expect(ctx.deps.fetch).toHaveBeenNthCalledWith(3, '/api/care-profiles/shared?terrarium=synthetic-enclosure', { method: 'DELETE', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ confirmed: true, context_epoch: '2'.repeat(64) }) });
  expect(ctx.deps.showConfirmDialog.mock.calls[1][0].message).toContain('Residents, history, notes and photos are not deleted');
  expect(card('shared')).toBeNull();
  expect(document.activeElement.id).toBe('btn-add-care-profile');
});

it('deletes last profile without resurrecting a fallback card; legacy requests omit epoch', async () => {
  delete baseline.context_epoch;
  const { populateBaselineForm } = await import('../../public/app/features/settings/baseline.js');
  document.body.innerHTML = new DOMParser().parseFromString(shell, 'text/html').body.innerHTML;
  populateBaselineForm(baseline, '1'.repeat(64));
  state.markSettingsFormClean('enclosureBaseline');
  ctx.deps.fetch.mockResolvedValueOnce(reply({ ok: true })).mockResolvedValueOnce(versioned({ ...baseline, care_profiles: [] }, '2'.repeat(64)));
  await run(ctx, control('unused', 'delete'));
  expect(JSON.parse(ctx.deps.fetch.mock.calls[0][1].body)).toEqual({ confirmed: true });
  expect(ctx.deps.fetch.mock.calls[0][1].headers['X-Baseline-Revision']).toBe('1'.repeat(64));
  expect(document.querySelectorAll('.care-profile-card')).toHaveLength(0);
  expect(document.getElementById('care-profiles').textContent).toBe('No saved profiles.');
});

it('a legacy detach uses the displayed revision and explains an unverified ID without retrying', async () => {
  delete baseline.context_epoch;
  const { populateBaselineForm } = await import('../../public/app/features/settings/baseline.js');
  document.body.innerHTML = new DOMParser().parseFromString(shell, 'text/html').body.innerHTML;
  populateBaselineForm(baseline, 'a'.repeat(64));
  state.markSettingsFormClean('enclosureBaseline');
  ctx.deps.fetch.mockResolvedValueOnce(reply({ code: 'CARE_PROFILE_IDENTITY_CONFLICT' }, 409));
  await run(ctx, control('shared', 'detach', 'retired'));
  expect(ctx.deps.fetch.mock.calls[0][1].headers['X-Baseline-Revision']).toBe('a'.repeat(64));
  expect(card('shared').querySelector('[role="alert"]').textContent).toContain('resident and profile IDs');
  expect(control('shared', 'refresh')).not.toBeNull();
  await run(ctx, control('shared', 'detach', 'active'));
  expect(ctx.deps.fetch).toHaveBeenCalledOnce();
});

it('blocks a legacy action before confirmation when the saved revision is missing', async () => {
  delete baseline.context_epoch;
  await run(ctx, control('shared', 'detach', 'active'));
  expect(ctx.deps.fetch).not.toHaveBeenCalled();
  expect(ctx.deps.showConfirmDialog).not.toHaveBeenCalled();
  expect(control('shared', 'refresh')).not.toBeNull();
});

it('explains why detach cannot remove a distinct copy of the primary guidance', async () => {
  ctx.deps.fetch.mockResolvedValueOnce(reply({ code: 'CARE_PROFILE_GUIDANCE_CONFLICT' }, 409));
  await run(ctx, control('shared', 'detach', 'active'));
  expect(card('shared').querySelector('[role="alert"]').textContent).toContain('different guidance');
  expect(ctx.deps.fetch).toHaveBeenCalledOnce();
});

it.each([401, 409, 500])('keeps %s errors visible and requires canonical reload before a fresh confirmed retry', async status => {
  ctx.deps.fetch.mockResolvedValueOnce(reply({ code: status === 409 ? 'CARE_PROFILE_IN_USE' : 'ERROR' }, status));
  await run(ctx, control('unused', 'delete'));
  expect(card('unused').querySelector('[role="alert"]')).not.toBeNull();
  expect(ctx.state.baselineFormTerrarium).toBeNull();
  await run(ctx, control('unused', 'delete'));
  expect(ctx.deps.fetch).toHaveBeenCalledTimes(1);
  ctx.deps.fetch.mockResolvedValueOnce(reply(baseline));
  await run(ctx, control('unused', 'refresh'));
  ctx.deps.fetch.mockResolvedValueOnce(reply({ ok: true })).mockResolvedValueOnce(reply({ ...baseline, care_profiles: [baseline.care_profiles[0]] }));
  await run(ctx, control('unused', 'delete'));
  expect(card('unused')).toBeNull();
});

function versioned(body, revision) {
  return { ...reply(body), headers: { get: key => key === 'X-Baseline-Revision' ? revision : null } };
}

it.each([null, 'malformed', '3'.repeat(64)])('blocks edits when a profile reload has no usable revision (%s)', async revision => {
  const refreshed = { ...baseline, care_profiles: [baseline.care_profiles[0]] };
  if (revision === null) delete refreshed.context_epoch;
  ctx.deps.fetch.mockResolvedValueOnce(reply({ ok: true, profile_id: 'unused' }))
    .mockResolvedValueOnce(versioned(refreshed, revision));
  await run(ctx, control('unused', 'delete'));
  expect(ctx.state.baselineFormTerrarium).toBeNull();
  expect(ctx.actions.populateBaselineForm).not.toHaveBeenCalled();
  expect(control('unused', 'refresh')).not.toBeNull();
});

it('binds the next Settings edit to the legacy revision loaded after deleting a profile', async () => {
  const { saveBaseline, populateBaselineForm } = await import('../../public/app/features/settings/baseline.js');
  document.body.innerHTML = new DOMParser().parseFromString(shell, 'text/html').body.innerHTML;
  const old = 'a'.repeat(64), fresh = 'b'.repeat(64), saved = 'c'.repeat(64);
  const original = { resident: null, residents: [], primary_resident_id: null, care_profiles: baseline.care_profiles,
    enclosure: { door: 'Sliding', extra: 'retained' } };
  ctx.state.currentBaseline = original;
  ctx.actions.populateBaselineForm = vi.fn(populateBaselineForm);
  populateBaselineForm(original, old);
  state.markSettingsFormClean('enclosureBaseline');
  const afterDelete = { ...original, care_profiles: [original.care_profiles[0]] };
  ctx.deps.fetch.mockResolvedValueOnce(reply({ ok: true, profile_id: 'unused' })).mockResolvedValueOnce(versioned(afterDelete, fresh));
  await run(ctx, control('unused', 'delete'));
  expect(ctx.actions.populateBaselineForm).toHaveBeenCalledWith(afterDelete, fresh, false, false);
  expect(card('unused')).toBeNull();
  document.getElementById('enc-door').value = 'Hinged';
  const next = { ...afterDelete, enclosure: { ...afterDelete.enclosure, door: 'Hinged' } };
  window.fetch = vi.fn().mockResolvedValue(versioned({ ok: true, baseline: next, baseline_markdown_status: 'current' }, saved));
  await saveBaseline();
  expect(window.fetch).toHaveBeenCalledWith('/api/baseline?terrarium=synthetic-enclosure', {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Baseline-Revision': fresh },
    body: JSON.stringify({ enclosure: { door: 'Hinged' } })
  });
  expect(ctx.state.currentBaseline).toEqual(next);
  expect(state.isSettingsFormDirty('enclosureBaseline')).toBe(false);
  expect(card('unused')).toBeNull();
});

it('preserves dirty edits without confirmation or fetch, including edits made during confirmation', async () => {
  const field = card('shared').querySelector('textarea');
  field.value = 'Unsaved care notes';
  await run(ctx, control('unused', 'delete'));
  expect(ctx.deps.showConfirmDialog).not.toHaveBeenCalled();
  expect(ctx.deps.fetch).not.toHaveBeenCalled();
  expect(field.value).toBe('Unsaved care notes');
  state.markSettingsFormClean('enclosureBaseline');
  ctx.deps.showConfirmDialog.mockImplementation(async () => { field.value = 'Newer draft'; return true; });
  await run(ctx, control('unused', 'delete'));
  expect(ctx.deps.fetch).not.toHaveBeenCalled();
  expect(field.value).toBe('Newer draft');
});

it.each(['confirmation', 'delete', 'reload'])('ignores scope switches during %s', async phase => {
  const wait = deferred();
  if (phase === 'confirmation') ctx.deps.showConfirmDialog.mockReturnValue(wait.promise);
  else if (phase === 'delete') ctx.deps.fetch.mockReturnValue(wait.promise);
  else ctx.deps.fetch.mockResolvedValueOnce(reply({ ok: true })).mockReturnValueOnce(wait.promise);
  const pending = run(ctx, control('unused', 'delete'));
  if (phase !== 'confirmation') await vi.waitFor(() => expect(ctx.deps.fetch).toHaveBeenCalledTimes(phase === 'delete' ? 1 : 2));
  ctx.state.activeTerrarium = 'different-enclosure';
  ctx.state.settingsFormGeneration += 1;
  wait.resolve(phase === 'confirmation' ? true : reply(phase === 'delete' ? { ok: true } : baseline));
  await pending;
  expect(ctx.actions.populateBaselineForm).not.toHaveBeenCalled();
  expect(ctx.actions.showToast).not.toHaveBeenCalled();
  if (phase === 'confirmation') expect(ctx.deps.fetch).not.toHaveBeenCalled();
  expect(state.hasPendingSettingsWrite('synthetic-enclosure')).toBe(false);
});

it('handles a saved mutation with failed reload and a failed reload retry without repeating DELETE', async () => {
  ctx.deps.fetch.mockResolvedValueOnce(reply({ ok: true })).mockRejectedValueOnce(new Error('offline'));
  await run(ctx, control('unused', 'delete'));
  expect(card('unused').textContent).toContain('change was saved');
  ctx.deps.fetch.mockResolvedValueOnce(reply({}, 500));
  await run(ctx, control('unused', 'refresh'));
  expect(card('unused').textContent).toContain('could not be reloaded');
  expect(ctx.deps.fetch.mock.calls.filter(([, options]) => options?.method === 'DELETE')).toHaveLength(1);
});

it('registers one delegated handler and blocks duplicate in-flight writes', async () => {
  ui.renderCareProfiles(baseline); state.markSettingsFormClean('enclosureBaseline');
  const wait = deferred(); ctx.deps.fetch.mockReturnValue(wait.promise);
  control('unused', 'delete').click();
  await vi.waitFor(() => expect(ctx.deps.fetch).toHaveBeenCalledTimes(1));
  expect(document.getElementById('baseline-form').inert).toBe(true);
  await run(ctx, control('unused', 'delete'));
  expect(ctx.deps.fetch).toHaveBeenCalledTimes(1);
  wait.resolve(reply({}, 500));
  await vi.waitFor(() => expect(state.hasPendingSettingsWrite()).toBe(false));
  expect(document.getElementById('baseline-form').inert).toBeFalsy();
});

it('uses canonical envelope after a Markdown partial-success and handles assignment conflicts', async () => {
  ctx.deps.fetch.mockResolvedValueOnce(reply({ code: 'CARE_PROFILE_ASSIGNMENT_CHANGED' }, 409));
  await run(ctx, control('shared', 'detach'));
  expect(card('shared').textContent).toContain('changed elsewhere');
  ctx.deps.fetch.mockResolvedValueOnce(reply({ outcome: 'resolved', data: baseline }));
  await run(ctx, control('shared', 'refresh'));
  const next = structuredClone(baseline); next.residents[0].care_profile_id = '';
  ctx.deps.fetch.mockResolvedValueOnce(reply({ ok: true, baseline_markdown_status: 'regeneration_required' })).mockResolvedValueOnce(reply({ outcome: 'resolved', data: next }));
  await run(ctx, control('shared', 'detach', 'active'));
  expect(control('shared', 'detach', 'active')).toBeNull();
  expect(ctx.actions.showToast).toHaveBeenLastCalledWith('Resident detached. The care profile was kept.', 'success');
});

it('does not refresh an old enclosure card or overwrite a draft changed while reading canonical data', async () => {
  ctx.state.activeTerrarium = 'different-enclosure';
  const button = control('unused', 'delete'); button.dataset.careProfileAction = 'refresh';
  await run(ctx, button);
  expect(ctx.deps.fetch).not.toHaveBeenCalled();
  ctx.state.activeTerrarium = 'synthetic-enclosure';
  const wait = deferred(); ctx.deps.fetch.mockReturnValue(wait.promise);
  const pending = run(ctx, button);
  card('shared').querySelector('textarea').value = 'Programmatic newer draft';
  wait.resolve(reply(baseline));
  await pending;
  expect(ctx.actions.populateBaselineForm).not.toHaveBeenCalled();
  expect(card('shared').querySelector('textarea').value).toBe('Programmatic newer draft');
});

it.each(['delete', 'detach'])('reloads fresh config and authority after A–B–A while %s is pending', async action => {
  const { fetchConfig } = await import('../../public/app/features/terrarium-manager/index.js');
  const { loadBaseline, populateBaselineForm } = await import('../../public/app/features/settings/baseline.js');
  document.body.innerHTML = new DOMParser().parseFromString(shell, 'text/html').body.innerHTML;
  ctx.actions.populateBaselineForm = vi.fn(populateBaselineForm);
  ctx.actions.fetchConfig = vi.fn(fetchConfig);
  ctx.actions.loadBaseline = vi.fn(loadBaseline);
  populateBaselineForm(baseline); state.markSettingsFormClean('enclosureBaseline');
  const wait = deferred(); ctx.deps.fetch.mockReturnValue(wait.promise);
  const pending = run(ctx, control(action === 'delete' ? 'unused' : 'shared', action));
  await vi.waitFor(() => expect(ctx.deps.fetch).toHaveBeenCalledTimes(1));
  ctx.state.activeTerrarium = 'different-enclosure'; state.invalidateSettingsForms();
  ctx.state.activeTerrarium = 'synthetic-enclosure'; state.invalidateSettingsForms();
  const fresh = structuredClone(baseline); fresh.context_epoch = 'f'.repeat(64);
  if (action === 'delete') fresh.care_profiles.pop();
  else fresh.residents[0].care_profile_id = '';
  window.fetch = vi.fn(async url => reply(url.includes('/api/config') ? { temperatureUnit: 'c' } : fresh));
  // Real loaders refuse this navigation attempt until the pending write is released.
  await fetchConfig(); await loadBaseline();
  expect(window.fetch).not.toHaveBeenCalled();
  wait.resolve(reply({ ok: true, context_epoch: 'stale-response-epoch' }));
  await pending;
  expect(window.fetch).toHaveBeenCalledWith('/api/config?terrarium=synthetic-enclosure');
  expect(window.fetch).toHaveBeenCalledWith('/api/baseline?terrarium=synthetic-enclosure');
  expect(ctx.actions.fetchConfig).toHaveBeenCalledTimes(1);
  expect(ctx.actions.loadBaseline).toHaveBeenCalledTimes(1);
  expect(ctx.state.currentBaseline.context_epoch).toBe('f'.repeat(64));
  expect(state.activeSettingsFormsAreReady()).toBe(true);
  expect(document.getElementById('btn-save-baseline').disabled).toBe(false);
  expect(ctx.actions.showToast).not.toHaveBeenCalled();
});

it.each(['draft', 'pending'])('A–B–A recovery respects a newer %s', async guard => {
  ctx.actions.fetchConfig = vi.fn(); ctx.actions.loadBaseline = vi.fn();
  const wait = deferred(); ctx.deps.fetch.mockReturnValue(wait.promise);
  const pending = run(ctx, control('unused', 'delete'));
  await vi.waitFor(() => expect(ctx.deps.fetch).toHaveBeenCalledTimes(1));
  ctx.state.activeTerrarium = 'different-enclosure'; state.invalidateSettingsForms();
  ctx.state.activeTerrarium = 'synthetic-enclosure'; state.invalidateSettingsForms();
  if (guard === 'pending') state.beginSettingsWrite('synthetic-enclosure');
  else {
    ctx.state.currentConfigTerrarium = 'synthetic-enclosure';
    state.markSettingsFormClean('enclosureBaseline');
    card('shared').querySelector('textarea').value = 'Newer draft';
  }
  wait.resolve(reply({ ok: true })); await pending;
  expect(ctx.actions.fetchConfig).not.toHaveBeenCalled();
  expect(ctx.actions.loadBaseline).not.toHaveBeenCalled();
  if (guard === 'pending') state.finishSettingsWrite('synthetic-enclosure');
  else expect(card('shared').querySelector('textarea').value).toBe('Newer draft');
});

async function failReloadThenEdit() {
  ctx.deps.fetch.mockResolvedValueOnce(reply({ ok: true })).mockRejectedValueOnce(new Error('offline'));
  await run(ctx, control('unused', 'delete'));
  card('shared').querySelector('textarea').value = 'Recovery draft';
  expect(ctx.state.baselineFormTerrarium).toBeNull();
  expect(state.isSettingsFormDirty('enclosureBaseline')).toBe(true);
}

it('failed canonical reload plus edits offers cancel-preserving and confirmed discard recovery', async () => {
  await failReloadThenEdit();
  ctx.deps.showConfirmDialog.mockResolvedValueOnce(false);
  await run(ctx, control('unused', 'refresh'));
  expect(ctx.deps.showConfirmDialog).toHaveBeenLastCalledWith(expect.objectContaining({ title: 'Discard unsaved care and setup changes?', confirmLabel: 'Discard changes and reload' }));
  expect(ctx.deps.fetch).toHaveBeenCalledTimes(2);
  expect(card('shared').querySelector('textarea').value).toBe('Recovery draft');
  expect(state.isSettingsFormDirty('enclosureBaseline')).toBe(true);
  // An attempted delete must not remove the reload escape route.
  await run(ctx, control('unused', 'delete'));
  expect(control('unused', 'refresh')).not.toBeNull();
  ctx.deps.fetch.mockResolvedValueOnce(reply({ ...baseline, care_profiles: [baseline.care_profiles[0]], context_epoch: 'c'.repeat(64) }));
  await run(ctx, control('unused', 'refresh'));
  expect(card('unused')).toBeNull();
  expect(ctx.state.currentBaseline.context_epoch).toBe('c'.repeat(64));
  expect(state.activeSettingsFormsAreReady()).toBe(true);
  expect(state.isSettingsFormDirty('enclosureBaseline')).toBe(false);
  expect(ctx.deps.fetch.mock.calls.filter(([, options]) => options?.method === 'DELETE')).toHaveLength(1);
});

it.each(['confirmation', 'read', 'failed-read', 'newer-draft'])('discard recovery preserves state on %s interruption', async phase => {
  await failReloadThenEdit();
  const wait = deferred();
  if (phase === 'confirmation') ctx.deps.showConfirmDialog.mockReturnValue(wait.promise);
  else ctx.deps.fetch.mockReturnValue(wait.promise);
  const pending = run(ctx, control('unused', 'refresh'));
  if (phase !== 'confirmation') await vi.waitFor(() => expect(ctx.deps.fetch).toHaveBeenCalledTimes(3));
  if (phase === 'confirmation' || phase === 'read') {
    ctx.state.activeTerrarium = 'different-enclosure'; ctx.state.settingsFormGeneration += 1;
  }
  if (phase === 'newer-draft') card('shared').querySelector('textarea').value = 'Later draft';
  wait.resolve(phase === 'confirmation' ? true : reply(baseline, phase === 'failed-read' ? 500 : 200));
  await pending;
  expect(ctx.actions.populateBaselineForm).not.toHaveBeenCalled();
  expect(card('shared').querySelector('textarea').value).toBe(phase === 'newer-draft' ? 'Later draft' : 'Recovery draft');
  expect(state.isSettingsFormDirty('enclosureBaseline')).toBe(true);
  if (phase === 'confirmation') expect(ctx.deps.fetch).toHaveBeenCalledTimes(2);
});
