import { describe, expect, it, vi } from 'vitest';
import { loadApp, loadAppModules } from './helpers/load-app.js';

async function setup() {
  const app = await loadApp('?terrarium=custom');
  document.body.innerHTML += `<h3 id="care-sheet-title"></h3><p id="care-sheet-description"></p><button id="btn-add-care-profile"></button><form id="baseline-form"><p id="baseline-validation-error" role="alert"></p><div id="resident-roster"></div><div id="care-profiles"></div><textarea id="care-sheet"></textarea><p id="resident-roster-status"></p></form>`;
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
    sheet.value = '    Keeper draft\nSecond line  \n';
    addCareProfile();
    expect(document.querySelectorAll('.care-profile-card')).toHaveLength(2);
    expect(document.querySelector('[data-care-profile-field="care_sheet"]').value).toBe('    Keeper draft\nSecond line  \n');
    expect([...document.querySelectorAll('[data-resident-field="care_profile_id"] option')].map(option => option.value)).toContain('care-profile-2');
  });
  it('manual creation reserves active and archived links even when their cards are absent', async () => {
    const { addCareProfile, baseline, renderResidentRoster, collectCareProfilesForBaseline } = await setup();
    baseline.residents.push({ id: 'second', active: true, species: 'Other', care_profile_id: 'care-profile-2' },
      { id: 'former', active: false, species: 'Former', care_profile_id: 'care-profile-2-2' });
    renderResidentRoster(baseline);
    addCareProfile();
    const [{ id }, added] = collectCareProfilesForBaseline();
    expect(id).toBe('profile-1');
    expect(baseline.residents.map(row => row.care_profile_id)).not.toContain(added.id);
  });
  it('keeps explicit no-profile selection and preserves historical target metadata on manual edits', async () => {
    const { collectResidentsForBaseline, collectCareProfilesForBaseline, baseline } = await setup();
    document.querySelector('[data-resident-field="care_profile_id"]').value = '';
    document.querySelector('[data-care-profile-field="care_sheet"]').value = '    Updated manual guidance  \n';
    expect(collectResidentsForBaseline(baseline).resident.care_profile_id).toBe('');
    const [profile] = collectCareProfilesForBaseline();
    expect(profile.care_sheet).toBe('    Updated manual guidance  \n');
    expect(profile.environment_targets).toEqual(baseline.care_profiles[0].environment_targets);
    expect(profile.notes).toEqual(baseline.care_profiles[0].notes);
  });
  it('does not render a generated blank profile or block unrelated residentless baseline validation', async () => {
    const { app, collectCareProfilesForBaseline, renderCareProfiles } = await setup();
    const residentless = { primary_resident_id: null, resident: null, residents: [] };
    app.__setCurrentBaselineForTest(residentless);
    renderCareProfiles(residentless);

    expect(document.querySelectorAll('.care-profile-card')).toHaveLength(0);
    expect(collectCareProfilesForBaseline()).toEqual([]);

    const { bindBaselineValidation, validateBaselineFormFields } = await import('../../public/app/features/settings/baseline-validation.js');
    bindBaselineValidation();
    expect(validateBaselineFormFields({ draftBaseline: residentless, currentBaseline: residentless })).toEqual({ ok: true });
  });
  it('marks a blank profile inline, preserves its draft, and clears the cross-field issue when either identity is entered', async () => {
    const { app, baseline } = await setup();
    const { baselineFieldIssues, bindBaselineValidation, validateBaselineFormFields } = await import('../../public/app/features/settings/baseline-validation.js');
    const species = document.querySelector('[data-care-profile-field="species"]');
    const commonName = document.querySelector('[data-care-profile-field="common_name"]');
    const sheet = document.querySelector('[data-care-profile-field="care_sheet"]');
    species.value = '  ';
    commonName.value = '\t';
    sheet.value = 'Unsaved keeper draft';

    bindBaselineValidation();
    const issues = baselineFieldIssues();
    expect(issues).toContainEqual({ field: species, message: 'Enter a species or common name for this care profile before saving.' });
    expect(validateBaselineFormFields()).toMatchObject({ ok: false });
    expect(species.getAttribute('aria-invalid')).toBe('true');
    expect(sheet.value).toBe('Unsaved keeper draft');
    expect(baseline.care_profiles[0].care_sheet).toBe('Existing keeper guidance');

    commonName.value = 'Keeper name';
    commonName.dispatchEvent(new Event('input', { bubbles: true }));
    expect(species.hasAttribute('aria-invalid')).toBe(false);
    expect(document.getElementById('baseline-validation-error').textContent).toBe('');
  });
  it('revalidates cross-field identity errors on blur after corrections are reverted', async () => {
    await setup();
    const { bindBaselineValidation } = await import('../../public/app/features/settings/baseline-validation.js');
    const species = document.querySelector('[data-care-profile-field="species"]');
    const commonName = document.querySelector('[data-care-profile-field="common_name"]');
    species.value = '';
    commonName.value = '';
    bindBaselineValidation();

    species.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
    expect(species.getAttribute('aria-invalid')).toBe('true');
    species.value = 'Species';
    species.dispatchEvent(new Event('input', { bubbles: true }));
    expect(species.hasAttribute('aria-invalid')).toBe(false);
    species.value = '';
    species.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
    expect(species.getAttribute('aria-invalid')).toBe('true');

    commonName.value = 'Common name';
    commonName.dispatchEvent(new Event('input', { bubbles: true }));
    expect(species.hasAttribute('aria-invalid')).toBe(false);
    commonName.value = '';
    commonName.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
    expect(species.getAttribute('aria-invalid')).toBe('true');
  });
  it('allows an unchanged saved legacy blank-identity card but rejects edits and new blank cards', async () => {
    const { app } = await setup();
    const { baselineFieldIssues } = await import('../../public/app/features/settings/baseline-validation.js');
    const legacy = { primary_resident_id: 'resident-1', residents: [{ id: 'resident-1', name: 'Example resident', species: 'Example species', active: true }],
      care_profiles: [{ id: 'legacy-profile', species: ' ', common_name: '', care_sheet: 'Legacy guidance', source: 'missing', environment_targets: {}, notes: [], keeper_extension: { retained: true } }] };
    app.__setCurrentBaselineForTest(legacy);
    const modules = await loadAppModules();
    modules.renderCareProfiles(legacy);
    expect(baselineFieldIssues().some(issue => issue.field.matches('[data-care-profile-field="species"]'))).toBe(false);

    document.querySelector('[data-care-profile-field="care_sheet"]').value = 'Edited legacy guidance';
    expect(baselineFieldIssues()).toContainEqual(expect.objectContaining({ message: 'Enter a species or common name for this care profile before saving.' }));

    document.querySelector('[data-care-profile-field="care_sheet"]').value = 'Legacy guidance';
    const card = document.createElement('div');
    card.className = 'care-profile-card';
    card.dataset.careProfileId = 'new-blank';
    card.innerHTML = '<input data-care-profile-field="species" value=" "><input data-care-profile-field="common_name" value=""><select data-care-profile-field="source"><option value="keeper" selected>keeper</option></select><textarea data-care-profile-field="care_sheet"></textarea>';
    document.getElementById('care-profiles').appendChild(card);
    expect(baselineFieldIssues().filter(issue => issue.message.includes('species or common name'))).toHaveLength(1);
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
