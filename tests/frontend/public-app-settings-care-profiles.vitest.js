import { describe, expect, it, vi } from 'vitest';
import { loadApp, loadAppModules } from './helpers/load-app.js';

async function setup() {
  const app = await loadApp('?terrarium=custom');
  document.body.innerHTML += `<h3 id="care-sheet-title"></h3><p id="care-sheet-description"></p><button id="btn-add-care-profile"></button><form id="baseline-form"><div id="resident-roster"></div><div id="care-profiles"></div><textarea id="care-sheet"></textarea><p id="resident-roster-status"></p></form>`;
  const modules = await loadAppModules();
  const baseline = { primary_resident_id: 'resident-1', residents: [{ id: 'resident-1', name: 'Example resident', species: 'Example species', care_profile_id: 'profile-1', photo: 'residents/resident-1/profile.jpg', identity_notes: 'Historical note', active: true }], care_profiles: [{ id: 'profile-1', species: 'Example species', care_sheet: 'Existing keeper guidance', source: 'keeper', environment_targets: { humidity_day: { min_pct: 60, max_pct: 80 } }, notes: ['Historical context'] }] };
  app.__setCurrentBaselineForTest(baseline);
  modules.renderResidentRoster(baseline);
  modules.renderCareProfiles(baseline);
  return { app, ...modules, baseline };
}

describe('manual care profiles', () => {
  it('collects per-resident overrides and preserves omitted historical fields verbatim', async () => {
    const { collectResidentsForBaseline, baseline } = await setup();
    document.querySelector('[data-resident-field="override_diet"]').value = 'Staple food\nSupplement';
    document.querySelector('[data-resident-field="override_health_notes"]').value = 'Keeper note';
    const { resident } = collectResidentsForBaseline(baseline);
    expect(resident.care_overrides).toMatchObject({ diet: ['Staple food', 'Supplement'], health_notes: 'Keeper note' });
    expect(resident.photo).toBe(baseline.residents[0].photo);
    expect(resident.identity_notes).toBe('Historical note');
    expect(document.querySelector('.resident-photo-input, .care-profile-generate, .care-profile-target-generate')).toBeNull();
  });
  it('adds a profile without losing draft text or existing resident choices', async () => {
    const { addCareProfile } = await setup();
    const sheet = document.querySelector('[data-care-profile-field="care_sheet"]');
    expect(sheet.dataset.preserveWhitespace).toBe('true');
    sheet.value = 'Keeper draft\nSecond line';
    addCareProfile();
    expect(document.querySelectorAll('.care-profile-card')).toHaveLength(2);
    expect(document.querySelector('[data-care-profile-field="care_sheet"]').value).toBe('Keeper draft\nSecond line');
    expect([...document.querySelectorAll('[data-resident-field="care_profile_id"] option')].map(option => option.value)).toContain('care-profile-2');
  });
  it('keeps explicit no-profile selection and preserves historical target metadata on manual edits', async () => {
    const { collectResidentsForBaseline, collectCareProfilesForBaseline, baseline } = await setup();
    document.querySelector('[data-resident-field="care_profile_id"]').value = '';
    document.querySelector('[data-care-profile-field="care_sheet"]').value = 'Updated manual guidance';
    expect(collectResidentsForBaseline(baseline).resident.care_profile_id).toBe('');
    const [profile] = collectCareProfilesForBaseline();
    expect(profile.care_sheet).toBe('Updated manual guidance');
    expect(profile.environment_targets).toEqual(baseline.care_profiles[0].environment_targets);
    expect(profile.notes).toEqual(baseline.care_profiles[0].notes);
  });
  it('keeps profile choices and avoids inactive resident IDs when adding a resident', async () => {
    const { app, addResidentRow, renderResidentRoster, baseline } = await setup();
    baseline.residents.push({ id: 'resident-2', name: 'Archived', active: false });
    app.__setCurrentBaselineForTest(baseline);
    renderResidentRoster(baseline);
    await addResidentRow();
    const last = document.querySelector('.resident-card:last-child');
    expect(last.dataset.residentId).not.toBe('resident-2');
    expect(last.querySelector('[data-resident-field="care_profile_id"]').value).toBe('profile-1');
  });
  it('preserves the disabled topology fallback and confirmation before dormant removal', async () => {
    const { addResidentRow, removeResidentRow, setupResidentRosterControls } = await setup();
    await addResidentRow();
    setupResidentRosterControls();
    const remove = document.querySelector('.resident-remove');
    expect(remove.disabled).toBe(true);
    expect(remove.getAttribute('aria-describedby')).toBe('resident-roster-topology-note');
    window.showConfirmDialog = vi.fn().mockResolvedValue(false);
    remove.click();
    expect(window.showConfirmDialog).not.toHaveBeenCalled();
    await removeResidentRow(document.querySelector('.resident-card'));
    expect(window.showConfirmDialog).toHaveBeenCalled();
    expect(document.querySelectorAll('.resident-card')).toHaveLength(2);
  });
  it('normalizes a legacy singleton without inventing multiple residents', async () => {
    const { normalizedResidentRosterForClient } = await setup();
    const roster = normalizedResidentRosterForClient({ resident: { name: 'Example', species: 'Example species' } });
    expect(roster.active).toHaveLength(1);
    expect(roster.active[0]).toMatchObject({ name: 'Example', species: 'Example species', active: true });
  });
});
