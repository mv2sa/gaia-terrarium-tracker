import { readFileSync } from 'node:fs';
import { afterEach, beforeAll, expect, it, vi } from 'vitest';
import { appState } from '../../public/app/app-state.js';
import { bindResidentNotes } from '../../public/app/features/resident-notes/index.js';
import { bindResidentWeights } from '../../public/app/features/weights/index.js';
import {
  collectCareProfilesForBaseline, collectResidentsForBaseline, init, renderCareProfiles,
  renderResidentRoster, setupResidentRosterControls, updateCareSheetLabels
} from '../../public/app/features/residents/index.js';
import { normalizedCareProfilesForClient, normalizedResidentRosterForClient } from '../../public/app/features/residents/model.js';
import { stageKeeperCareDraft } from '../../public/app/features/residents/care-profiles.js';
import { setup as setupNotes, history as noteHistory, ready as notesReady, edit, el, submit as submitNote } from './notes-fixture.js';
import { setupLengths, lengthHistory, lengthReady, fillLength, submitLength } from './length-fixture.js';
import { epoch, fill, history as weightHistory, ready as weightReady, response, row, submit as submitWeight } from './weight-fixture.js';

const pair = [
  { id: 'rex--a', name: 'First', species: 'Fixture', active: true },
  { id: 'rex-a', name: 'Second', species: 'Fixture', active: true }
];
const orders = [pair, [...pair].reverse()].map(residents => ({ first: residents[0].id, residents }));
const ctx = { state: appState, deps: { document, window, escapeHtml: String, escapeAttr: String,
  apiPathForTerrarium: (path, terrarium) => `${path}?terrarium=${terrarium}`,
  confirmDiscardSettingsChanges: async () => true, updateCareSheetLabels, renderResidentRoster
}, actions: {} };

beforeAll(() => {
  init(ctx);
  bindResidentNotes(ctx);
  bindResidentWeights(ctx);
});
afterEach(() => {
  vi.unstubAllGlobals();
  document.body.replaceChildren();
  appState.currentBaseline = null;
});

function mount(residents) {
  document.body.innerHTML = `<form id="baseline-form"><div id="resident-roster"></div>
    <div id="resident-roster-archived-section"><div id="resident-roster-archived"></div></div>
    <p id="care-sheet-description"></p><div id="care-profiles"></div><textarea id="care-sheet"></textarea></form>
    ${readFileSync('public/html/15-overlays-lightbox-photo-picker.html', 'utf8')}`;
  appState.activeTerrarium = 'custom';
  appState.currentBaseline = {
    context_epoch: epoch, primary_resident_id: residents[1].id,
    residents: residents.map(row => ({ ...row, care_profile_id: row.id, reference_photos: { head: `${row.name}.jpg` } })),
    care_profiles: residents.map(row => ({ id: row.id, species: row.species, care_sheet: row.name }))
  };
  renderResidentRoster(appState.currentBaseline);
  setupResidentRosterControls();
}

const cardFor = name => [...document.querySelectorAll('.resident-card')]
  .find(card => card.querySelector('[data-resident-field="name"]')?.value === name);

it.each(orders)('round-trips references, primary, assignments and canonical order with $first first', ({ residents }) => {
  mount(residents);
  renderCareProfiles(appState.currentBaseline);
  for (const { name, id } of residents) {
    const card = cardFor(name);
    expect(card.dataset.residentId).toBe(id);
    expect(card.querySelector('[data-resident-field="care_profile_id"]').value).toBe(id);
    card.querySelector('[data-resident-field="origin"]').value = `Origin for ${name}`;
  }
  const collected = collectResidentsForBaseline();
  expect(collected.primary_resident_id).toBe(residents[1].id);
  expect(collected.residents).toMatchObject(residents.map(row => ({ ...row, origin: `Origin for ${row.name}`,
    care_profile_id: row.id, reference_photos: { head: `${row.name}.jpg` } })));
  expect(collectCareProfilesForBaseline()).toMatchObject(appState.currentBaseline.care_profiles);
  expect(el('care-sheet').value).toBe(residents[1].name);
  expect(el('resident-roster').textContent).toContain('older notes or measurements');
  expect(el('care-sheet-description').textContent).toBe('Profiles share species guidance. Edit individual details under Residents and targets in Environmental Setup.');
});

it('avoids a history warning for unrelated IDs and does not imply an assignment without profiles', () => {
  mount([pair[0], { ...pair[1], id: 'different' }]);
  expect(el('resident-roster').textContent).not.toContain('older notes or measurements');
  renderCareProfiles({ care_profiles: [], residents: [], primary_resident_id: null });
  expect(el('care-profiles').textContent).toBe('No saved profiles.');
  expect(el('care-sheet').value).toBe('');
});

it('reserves saved IDs before assigning new IDs and preserves trailing hyphens', () => {
  const source = [{ name: 'Rex A', species: 'Rex A' }, { id: 'rex-a' }, { id: 'rex-a-' }];
  const expected = ['rex-a-2', 'rex-a', 'rex-a-'];
  expect(normalizedResidentRosterForClient({ residents: source }).residents.map(row => row.id)).toEqual(expected);
  expect(normalizedCareProfilesForClient({ care_profiles: source }).map(row => row.id)).toEqual(expected);
});

it('reserves active and archived links before generating fallback or missing profile IDs', () => {
  const resident = { id: 'owner', species: 'Synthetic' };
  const residents = [{ id: 'past', active: false, care_profile_id: 'primary-care-2' }, resident,
    { id: 'other', active: true, care_profile_id: 'primary-care' }];
  const data = { resident, residents, primary_resident_id: resident.id, care_sheet: 'Guidance' };
  expect(normalizedCareProfilesForClient(data)).toMatchObject([{ id: 'primary-care-3', care_sheet: data.care_sheet }]);
  expect(normalizedCareProfilesForClient({ ...data, care_profiles: [{ species: 'Primary care' }] })[0].id).toBe('primary-care-3');
  resident.care_profile_id = 'keeper--choice';
  expect(normalizedCareProfilesForClient(data)[0].id).toBe('keeper--choice');
});

it('staging an unassigned care draft cannot reuse a missing historical card', () => {
  mount(pair);
  const baseline = appState.currentBaseline;
  baseline.care_profiles = [];
  baseline.residents[0].care_profile_id = 'care-profile-1';
  baseline.residents[0].species = 'Other';
  baseline.residents.push({ id: 'former', active: false, species: 'Former', care_profile_id: 'care-profile-2' });
  renderResidentRoster(baseline);
  renderCareProfiles(baseline);
  const { id, species } = baseline.residents[1];
  const staged = stageKeeperCareDraft(ctx, { action: 'draft', disposition: 'draft_ready', species, content: 'Synthetic guidance' },
    { scopeId: 'custom', baseline, resident_id: id, species });
  expect(staged).toBe(true);
  const [profile] = collectCareProfilesForBaseline();
  expect(baseline.residents.map(row => row.care_profile_id)).not.toContain(profile.id);
});

it.each(orders)('submits notes and both measurements to the named resident with $first first', async ({ residents }) => {
  for (const { id, name } of residents) {
    const notes = setupNotes(noteHistory([], { resident_id: id }));
    const lengths = [];
    const { handlers, weightHandlers, ctx: measurements } = setupLengths(lengths);
    weightHandlers.history.mockResolvedValueOnce(response(weightHistory([], { resident_id: id })))
      .mockResolvedValue(response(weightHistory([row('saved', '2026-01-03')], { resident_id: id })));
    weightHandlers.date.mockImplementation(async measured_date => response(weightHistory([], { resident_id: id, measured_date })));
    handlers.history.mockImplementation(async () => response(lengthHistory(lengths, 'total', { resident_id: id })));
    handlers.date.mockImplementation(async measured_date => response(lengthHistory([], 'total', { resident_id: id, measured_date })));
    Object.assign(ctx.deps, measurements.deps, { fetch: (path, options) => path.startsWith('/api/resident-notes')
      ? notes.ctx.deps.fetch(path, options) : measurements.deps.fetch(path, options) });
    mount(residents);
    const card = cardFor(name);
    card.querySelector('.resident-notes-action').click();
    await notesReady();
    expect(el('notes-title').textContent).toBe(`Notes: ${name}`);
    el('notes-add').click();
    edit('notes-date', '2026-01-03');
    edit('notes-text', `Note for ${name}`);
    submitNote();
    await vi.waitFor(() => expect(el('notes-save-status').textContent).toBe('Note saved.'));
    expect(JSON.parse(notes.handlers.post.mock.calls[0][1].body).note).toBe(`Note for ${name}`);
    document.querySelector('[data-notes-close]').click();
    card.querySelector('.resident-weight-action').click();
    await weightReady();
    expect(el('weight-title').textContent).toBe(`Measurements: ${name}`);
    fill();
    submitWeight();
    await vi.waitFor(() => expect(el('weight-save-status').textContent).toBe('Weight saved.'));
    el('length-tab').click();
    await lengthReady();
    fillLength('total');
    submitLength();
    await vi.waitFor(() => expect(el('length-save-status').textContent).toBe('Length saved.'));
    for (const action of [notes.handlers, weightHandlers, handlers]) {
      expect(action.post).toHaveBeenCalledOnce();
      for (const [url] of [...action.history.mock.calls, ...action.post.mock.calls]) {
        const query = new URL(url, 'http://localhost').searchParams;
        expect(query.get('resident_id')).toBe(id);
        expect(query.get('terrarium')).toBe('custom');
      }
    }
    document.querySelector('[data-weight-close]').click();
  }
});

it.each(orders)('archives the named primary and opens its exact saved profile and references with $first first', async ({ residents }) => {
  mount(residents);
  const [other, primary] = residents;
  const archived = residents.map(row => row === primary ? { ...row, active: false, archive_reason: 'rehomed' } : row);
  const fetch = vi.fn(async (url, options) => {
    if (url.includes('/archive?')) return response({ ok: true, operation_id: JSON.parse(options.body).operation_id, context_epoch: 'b'.repeat(64),
      authority: { residents: archived, primary_resident_id: other.id, context_epoch: 'b'.repeat(64) } });
    if (options?.method === 'PUT') {
      const { story, highlights } = JSON.parse(options.body);
      return response({ profile: { terrarium_id: 'custom', resident_id: primary.id, revision: 'c'.repeat(64), story, highlights } });
    }
    return response(url.includes('/profile?') ? { profile: null } : { media: [] });
  });
  vi.stubGlobal('fetch', fetch);
  cardFor(primary.name).querySelector('.resident-archive').click();
  await vi.waitFor(() => expect(el('resident-lifecycle-modal-title').textContent).toBe(`Archive ${primary.name}`));
  el('lifecycle-archive-reason').value = 'rehomed';
  el('lifecycle-archive-replacement').value = other.id;
  el('resident-lifecycle-modal-submit').click();
  await vi.waitFor(() => expect(el('resident-lifecycle-modal').hidden).toBe(true));
  expect(fetch.mock.calls[0][0]).toBe(`/api/residents/${primary.id}/archive?terrarium=custom`);
  expect(JSON.parse(fetch.mock.calls[0][1].body)).toMatchObject({ replacement_primary_id: other.id, reason: 'rehomed' });
  document.querySelector('.resident-legacy-profile').click();
  await vi.waitFor(() => expect(el('legacy-profile-editor').hidden).toBe(false));
  expect(fetch.mock.calls.map(([url]) => url)).toEqual(expect.arrayContaining([
    `/api/residents/${primary.id}/profile?terrarium=custom`, `/api/residents/${primary.id}/media-catalogue?terrarium=custom`
  ]));
  edit('legacy-profile-story', `Story for ${primary.name}`);
  el('btn-save-legacy-profile').click();
  await vi.waitFor(() => expect(el('legacy-profile-save-state').textContent).toBe('Saved.'));
  const [url, options] = fetch.mock.calls.find(([, request]) => request?.method === 'PUT');
  expect(url).toBe(`/api/residents/${primary.id}/profile?terrarium=custom`);
  expect(JSON.parse(options.body).story).toBe(`Story for ${primary.name}`);
  el('legacy-profile-modal-close').click();
});
