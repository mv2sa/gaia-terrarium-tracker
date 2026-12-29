import { describe, expect, it, vi } from 'vitest';
import { loadApp, loadAppModules } from './helpers/load-app.js';
let careProfileDownloadFilename;
let addResidentRow;
let collectResidentsForBaseline;
let downloadCareProfileMarkdown;
let removeResidentRow;
let renderCareProfiles;
let renderResidentRoster;
let setupResidentRosterControls;
let appState;

async function boot(search = '') {
  const app = await loadApp(search);
  ({ addResidentRow, careProfileDownloadFilename, collectResidentsForBaseline, downloadCareProfileMarkdown, removeResidentRow, renderCareProfiles, renderResidentRoster, setupResidentRosterControls } = await loadAppModules());
  // `loadApp()` calls `vi.resetModules()`, so a stale top-level `appState` import would be a
  // different instance from the one the freshly (re)loaded app graph actually reads/writes.
  // Re-import after boot to get the same live instance `roster.js`/`terrarium-manager` use.
  ({ appState } = await import('../../public/app/app-state.js'));
  return app;
}
describe('Settings resident roster', () => {
    it('renders multiple residents and collects the selected primary resident for save', async () => {
      const app = await boot('?terrarium=gaia');
      document.body.innerHTML += `
        <form id="baseline-form">
          <button type="button" id="btn-add-resident"></button>
          <div id="resident-roster"></div>
          <p id="resident-roster-status"></p>
        </form>
      `;

      const baseline = {
        primary_resident_id: 'picasso',
        residents: [
          {
            id: 'picasso',
            name: 'Picasso',
            species: 'Correlophus ciliatus',
            gender: 'female',
            gender_confirmed: true,
            diet: ['Pangea'],
            identity_notes: 'Bright eye ring and green dorsal markings',
            false_positive_notes: 'Cork bark shadows near the side branch',
            photo: 'residents/picasso/profile.jpg',
            reference_photos: { head: 'residents/picasso/head.jpg', body: 'residents/picasso/body.jpg', side: 'residents/picasso/side.jpg' },
            reference_photo_quality: { profile: 'excellent', head: 'usable', body: 'needs_replacement' },
            reference_photo_scores: {
              profile: { overall: 88, animal_visibility: 92, slot_fit: 85, recognition_helpfulness: 87, notes: 'Clear profile reference.' },
              head: { overall: 64, animal_visibility: 70, slot_fit: 60, recognition_helpfulness: 62, notes: 'Head is partly obscured.' }
            },
            active: true
          },
          { id: 'mango', name: 'Mango', species: 'Correlophus ciliatus', gender: 'male', active: true },
          { id: 'retired', name: 'Retired', species: 'Correlophus ciliatus', active: false }
        ]
      };

      renderResidentRoster(baseline);
      expect(document.querySelectorAll('.resident-card')).toHaveLength(2);
      expect(document.getElementById('res-name').value).toBe('Picasso');
      expect(document.querySelector('[data-resident-photo-preview]')).toBeNull();
      expect(document.querySelector('[data-resident-field="identity_notes"]')).toBeNull();
      expect(collectResidentsForBaseline(baseline).residents[0].reference_photos).toEqual(baseline.residents[0].reference_photos);

      document.querySelector('.resident-card[data-resident-id="mango"] .resident-primary').checked = true;
      document.querySelector('.resident-card[data-resident-id="picasso"]').remove();

      const collected = collectResidentsForBaseline(baseline);
      expect(collected.primary_resident_id).toBe('mango');
      expect(collected.resident).toMatchObject({ id: 'mango', name: 'Mango', active: true });
      expect(collected.residents.find(r => r.id === 'picasso')).toMatchObject({ active: false });
      expect(collected.residents.find(r => r.id === 'retired')).toMatchObject({ active: false });
    });

    it('requires species only for new or changed active resident identities', async () => {
      await boot('?terrarium=gaia');
      document.body.innerHTML = `<form id="baseline-form"><div id="resident-roster"></div><p id="resident-roster-status"></p><div id="care-profiles"></div></form>`;
      const { baselineFieldIssues } = await import('../../public/app/features/settings/baseline-validation.js');
      const baseline = { primary_resident_id: 'legacy', residents: [{ id: 'legacy', name: '', species: '', active: true }] };
      appState.currentBaseline = baseline;
      renderResidentRoster(baseline);
      let draft = collectResidentsForBaseline(baseline);
      expect(baselineFieldIssues({ draftBaseline: draft })).toEqual([]);

      document.querySelector('[data-resident-field="name"]').value = 'New optional name';
      draft = collectResidentsForBaseline(baseline);
      expect(baselineFieldIssues({ draftBaseline: draft })).toContainEqual(expect.objectContaining({
        field: document.querySelector('[data-resident-field="species"]'),
        message: 'Enter the resident species before saving this identity.'
      }));

      document.querySelector('[data-resident-field="species"]').value = '   ';
      document.querySelector('[data-resident-field="name"]').value = '';
      await addResidentRow();
      draft = collectResidentsForBaseline(baseline);
      expect(baselineFieldIssues({ draftBaseline: draft }).filter(issue => issue.message.includes('resident species'))).toHaveLength(1);
      expect(draft.residents.find(resident => resident.id !== 'legacy')).toMatchObject({ name: '', species: '', active: true });
    });

    it('revalidates a cleared resident species on focusout after live correction', async () => {
      await boot('?terrarium=gaia');
      document.body.innerHTML = `<form id="baseline-form"><div id="resident-roster"></div><p id="resident-roster-status"></p><div id="care-profiles"></div></form>`;
      const { bindBaselineValidation } = await import('../../public/app/features/settings/baseline-validation.js');
      const baseline = { primary_resident_id: 'resident', residents: [{ id: 'resident', name: 'Resident', species: 'Species', active: true }] };
      appState.currentBaseline = baseline;
      renderResidentRoster(baseline);
      const species = document.querySelector('[data-resident-field="species"]');
      species.value = '';
      bindBaselineValidation();

      species.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
      expect(species.getAttribute('aria-invalid')).toBe('true');
      species.value = 'Species';
      species.dispatchEvent(new Event('input', { bubbles: true }));
      expect(species.hasAttribute('aria-invalid')).toBe(false);
      species.value = '';
      species.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
      expect(species.getAttribute('aria-invalid')).toBe('true');
    });

    it('collects interleaved residents in server order while keeping primary-first and archived UI order', async () => {
      await boot('?terrarium=gaia');
      document.body.innerHTML = `
        <form id="baseline-form">
          <button type="button" id="btn-add-resident"></button>
          <div id="resident-roster"></div>
          <p id="resident-roster-status"></p>
          <section id="resident-roster-archived-section" hidden><div id="resident-roster-archived"></div></section>
        </form>
      `;
      const baseline = {
        context_epoch: 'a'.repeat(64),
        primary_resident_id: 'primary',
        residents: [
          { id: 'archived-old', name: 'Archived old', active: false, departure_date: '2024-01-01', archive_extension: { keeper_tag: 'old' } },
          { id: 'other', name: 'Other', species: 'Species A', active: true, profile_extension: { retained: ['one', 'two'] } },
          { id: 'archived-new', name: 'Archived new', active: false, departure_date: '2025-01-01', archive_extension: { keeper_tag: 'new' } },
          { id: 'primary', name: 'Primary', species: 'Species B', active: true, profile_extension: { retained: ['three'] } }
        ]
      };
      const originalBaseline = JSON.parse(JSON.stringify(baseline));

      renderResidentRoster(baseline);
      expect([...document.querySelectorAll('#resident-roster > .resident-card')].map(row => row.dataset.residentId)).toEqual(['primary', 'other']);
      expect([...document.querySelectorAll('#resident-roster-archived > .resident-card')].map(row => row.dataset.residentId)).toEqual(['archived-new', 'archived-old']);
      document.querySelector('#resident-roster [data-resident-id="other"] [data-resident-field="name"]').value = 'Edited other';
      document.querySelector('#resident-roster [data-resident-id="primary"] [data-resident-field="name"]').value = 'Edited primary';
      document.querySelector('#resident-roster [data-resident-id="other"] .resident-primary').checked = true;

      const collected = collectResidentsForBaseline(baseline);

      expect(collected.residents.map(resident => resident.id)).toEqual(['archived-old', 'other', 'archived-new', 'primary']);
      expect(collected.residents.find(resident => resident.id === 'other')).toMatchObject({ name: 'Edited other', profile_extension: { retained: ['one', 'two'] } });
      expect(collected.residents.find(resident => resident.id === 'primary')).toMatchObject({ name: 'Edited primary', profile_extension: { retained: ['three'] } });
      expect(collected.residents.find(resident => resident.id === 'archived-old')).toMatchObject({ active: false, archive_extension: { keeper_tag: 'old' } });
      expect(collected.primary_resident_id).toBe('other');
      expect(collected.resident).toMatchObject({ id: 'other', name: 'Edited other', active: true });
      expect([...document.querySelectorAll('#resident-roster > .resident-card')].map(row => row.dataset.residentId)).toEqual(['primary', 'other']);
      document.querySelectorAll('#resident-roster .resident-primary').forEach(radio => { radio.checked = false; });
      const fallback = collectResidentsForBaseline(baseline);
      expect(fallback.primary_resident_id).toBe('primary');
      expect(fallback.resident).toMatchObject({ id: 'primary', name: 'Edited primary' });
      expect(fallback.residents.map(resident => resident.id)).toEqual(['archived-old', 'other', 'archived-new', 'primary']);
      expect(baseline).toEqual(originalBaseline);
    });

    it('keeps archived-only residents in canonical order without inventing an active primary', async () => {
      await boot('?terrarium=gaia');
      document.body.innerHTML = `
        <form id="baseline-form">
          <button type="button" id="btn-add-resident"></button>
          <div id="resident-roster"></div>
          <p id="resident-roster-status"></p>
          <section id="resident-roster-archived-section" hidden><div id="resident-roster-archived"></div></section>
        </form>
      `;
      const baseline = {
        context_epoch: 'b'.repeat(64),
        primary_resident_id: null,
        residents: [
          { id: 'archived-b', active: false, archive_extension: { original_position: 1 } },
          { id: 'archived-a', active: false, archive_extension: { original_position: 2 } },
          { id: 'archived-c', active: false, archive_extension: { original_position: 3 } }
        ]
      };

      renderResidentRoster(baseline);
      const collected = collectResidentsForBaseline(baseline);

      expect(document.querySelector('#resident-roster .empty-state')).not.toBeNull();
      expect(document.getElementById('resident-roster-archived-section').hidden).toBe(false);
      expect(collected.residents.map(resident => resident.id)).toEqual(['archived-b', 'archived-a', 'archived-c']);
      expect(collected.residents.every(resident => resident.active === false)).toBe(true);
      expect(collected.residents.map(resident => resident.archive_extension.original_position)).toEqual([1, 2, 3]);
      expect(collected.primary_resident_id).toBeNull();
      expect(collected.resident).toBeNull();
    });

    it('keeps no-baseline DOM order and exposes unknown IDs plus missing-row fallbacks', async () => {
      await boot('?terrarium=gaia');
      document.body.innerHTML = `
        <form id="baseline-form">
          <button type="button" id="btn-add-resident"></button>
          <div id="resident-roster"></div>
          <p id="resident-roster-status"></p>
        </form>
      `;
      const baseline = {
        primary_resident_id: 'second',
        residents: [
          { id: 'first', name: 'First', species: 'Species', active: true, legacy_extension: { kept: true } },
          { id: 'second', name: 'Second', species: 'Species', active: true }
        ]
      };
      renderResidentRoster(baseline);
      expect(collectResidentsForBaseline(null).residents.map(resident => resident.id)).toEqual(['second', 'first']);

      const firstRow = document.querySelector('#resident-roster [data-resident-id="first"]');
      firstRow.dataset.residentId = 'unknown-current-id';
      firstRow.querySelector('.resident-primary').checked = true;
      const collected = collectResidentsForBaseline(baseline);

      expect(collected.residents.map(resident => resident.id)).toEqual(['first', 'second', 'unknown-current-id']);
      expect(collected.residents[0]).toMatchObject({ active: false, legacy_extension: { kept: true } });
      expect(collected.residents[2]).toMatchObject({ id: 'unknown-current-id', active: true, name: 'First' });
      expect(collected.primary_resident_id).toBe('unknown-current-id');
      expect(collected.resident.id).toBe('unknown-current-id');
    });

    it('keeps dormant add/remove operations compatible with canonical save ordering', async () => {
      await boot('?terrarium=gaia');
      document.body.innerHTML = `
        <form id="baseline-form">
          <button type="button" id="btn-add-resident"></button>
          <div id="resident-roster"></div>
          <p id="resident-roster-status"></p>
        </form>
      `;
      const baseline = {
        primary_resident_id: 'second',
        residents: [
          { id: 'first', name: 'First', species: 'Species', active: true },
          { id: 'second', name: 'Second', species: 'Species', active: true },
          { id: 'retired', name: 'Retired', active: false }
        ]
      };
      appState.currentBaseline = baseline;
      renderResidentRoster(baseline);

      await addResidentRow();
      const addedRow = document.querySelector('#resident-roster > .resident-card:last-child');
      const addedId = addedRow.dataset.residentId;
      expect(collectResidentsForBaseline(baseline).residents.map(resident => resident.id)).toEqual(['first', 'second', 'retired', addedId]);

      const previousConfirm = window.showConfirmDialog;
      window.showConfirmDialog = vi.fn().mockResolvedValue(true);
      await removeResidentRow(document.querySelector('#resident-roster [data-resident-id="first"]'));
      const afterRemoval = collectResidentsForBaseline(baseline);
      window.showConfirmDialog = previousConfirm;

      expect(afterRemoval.residents.map(resident => resident.id)).toEqual(['first', 'second', 'retired', addedId]);
      expect(afterRemoval.residents.find(resident => resident.id === 'first').active).toBe(false);
      expect(afterRemoval.primary_resident_id).toBe('second');
    });

    it('always renders the remove button visible-but-disabled and the primary radio disabled (EV-01A2 topology lock)', async () => {
      const app = await boot('?terrarium=gaia');
      document.body.innerHTML += `
        <form id="baseline-form">
          <button type="button" id="btn-add-resident"></button>
          <div id="resident-roster"></div>
          <p id="resident-roster-status"></p>
        </form>
      `;

      renderResidentRoster({
        primary_resident_id: 'picasso',
        residents: [
          { id: 'picasso', name: 'Picasso', species: 'Correlophus ciliatus', active: true }
        ]
      });
      expect(document.querySelector('.resident-remove').hidden).toBe(false);
      expect(document.querySelector('.resident-remove').disabled).toBe(true);
      expect(document.querySelector('.resident-primary').disabled).toBe(true);
      expect(document.getElementById('btn-add-resident').disabled).toBe(true);

      renderResidentRoster({
        primary_resident_id: 'picasso',
        residents: [
          { id: 'picasso', name: 'Picasso', species: 'Correlophus ciliatus', active: true },
          { id: 'mango', name: 'Mango', species: 'Correlophus ciliatus', active: true }
        ]
      });
      // Still disabled regardless of how many active residents exist -- unlike a plain
      // "hide when only one remains" capacity rule, topology stays locked at every count.
      document.querySelectorAll('.resident-remove').forEach(button => {
        expect(button.hidden).toBe(false);
        expect(button.disabled).toBe(true);
      });
    });

    it('renders an exact "No active residents" empty state without fabricating a blank card', async () => {
      const app = await boot('?terrarium=gaia');
      document.body.innerHTML += `
        <form id="baseline-form">
          <button type="button" id="btn-add-resident"></button>
          <div id="resident-roster"></div>
          <p id="resident-roster-status"></p>
        </form>
      `;

      renderResidentRoster({ primary_resident_id: null, resident: null, residents: [] });

      expect(document.querySelectorAll('.resident-card')).toHaveLength(0);
      const empty = document.querySelector('#resident-roster .empty-state');
      expect(empty).not.toBeNull();
      expect(empty.textContent).toContain('No active residents');
      expect(empty.textContent).not.toContain('This enclosure currently has no active resident');
      expect(empty.textContent).not.toContain('Environment, sensors, schedules');
      expect(document.querySelector('#resident-roster-status .visually-hidden')?.textContent).toBe('0/5 active residents configured.');
      expect(document.getElementById('btn-add-resident').disabled).toBe(true);
    });

    it('renders up to five active residents and keeps Add disabled at the cap (topology stays locked either way)', async () => {
      const app = await boot('?terrarium=gaia');
      document.body.innerHTML += `
        <form id="baseline-form">
          <button type="button" id="btn-add-resident"></button>
          <div id="resident-roster"></div>
          <p id="resident-roster-status"></p>
        </form>
      `;

      renderResidentRoster({
        primary_resident_id: 'resident-1',
        residents: [1, 2, 3, 4, 5].map(n => ({
          id: `resident-${n}`,
          name: `Resident ${n}`,
          species: 'Correlophus ciliatus',
          active: true
        }))
      });

      expect(document.querySelectorAll('.resident-card')).toHaveLength(5);
      const fields = [...document.querySelectorAll('.resident-card [data-resident-field]')];
      expect(fields).toHaveLength(5 * 13);
      expect(new Set(fields.map(field => field.id)).size).toBe(fields.length);
      expect(new Set(fields.map(field => field.labels[0]?.textContent.trim())).size).toBe(fields.length);
      for (const field of fields) {
        expect(field.labels).toHaveLength(1);
        expect(field.labels[0].control).toBe(field);
      }
      expect(document.getElementById('res-name').value).toBe('Resident 1');
      expect(document.querySelector('.resident-primary:checked').value).toBe('resident-1');
      for (const [index, row] of [...document.querySelectorAll('.resident-card')].entries()) {
        for (const field of row.querySelectorAll('[data-resident-field]')) {
          expect(field.labels[0].textContent).toContain(`(Resident ${index + 1})`);
        }
        row.querySelector('[data-resident-field="origin"]').value = `Origin ${index + 1}`;
      }
      expect(collectResidentsForBaseline().residents.map(({ id, origin }) => [id, origin])).toEqual(
        [1, 2, 3, 4, 5].map(n => [`resident-${n}`, `Origin ${n}`]));
      expect(document.getElementById('resident-roster-status').textContent).toBe('5/5 active residents configured.');
      expect(document.getElementById('btn-add-resident').disabled).toBe(true);
    });

    it('renders shared care profiles and resident profile selections', async () => {
      const app = await boot('?terrarium=gaia');
      document.body.innerHTML += `
        <h3 id="care-sheet-title"></h3>
        <p id="care-sheet-description"></p>
        <button type="button" id="btn-generate-care-sheet"></button>
        <p id="sighting-profile-description"></p>
        <label id="sighting-profile-label"></label>
        <form id="baseline-form">
          <div id="resident-roster"></div>
          <div id="care-profiles"></div>
          <div id="care-reconciliation"></div>
          <textarea id="care-sheet"></textarea>
          <p id="resident-roster-status"></p>
        </form>
      `;

      const baseline = {
        primary_resident_id: 'picasso',
        care_profiles: [
          { id: 'correlophus-ciliatus', species: 'Correlophus ciliatus', common_name: 'Crested gecko', care_sheet: 'Shared care', source: 'keeper' }
        ],
        residents: [
          { id: 'picasso', name: 'Picasso', species: 'Correlophus ciliatus', care_profile_id: 'correlophus-ciliatus', care_overrides: { diet: ['extra insects'], health_notes: 'Monitor weight' }, active: true },
          { id: 'mango', name: '', species: 'Correlophus ciliatus', care_profile_id: 'correlophus-ciliatus', active: true }
        ]
      };
      renderResidentRoster(baseline);
      renderCareProfiles(baseline);
      setupResidentRosterControls();
      expect(document.getElementById('care-sheet-title').textContent.trim()).toBe('Care Profiles');
      expect(document.querySelector('#care-sheet-title .ph-book-open-text')).not.toBeNull();
      const guidance = 'Profiles share species guidance. Edit individual details under Residents and targets in Environmental Setup.';
      expect(document.getElementById('care-sheet-description').textContent).toBe(guidance);
      expect(document.querySelectorAll('.care-profile-card')).toHaveLength(1);
      expect(document.querySelector('.care-profile-download').textContent).toContain('Download .md');
      expect(document.querySelector('[data-care-profile-field="care_sheet"]').value).toBe('Shared care');
      expect(document.querySelector('.resident-card[data-resident-id="picasso"] [data-resident-field="care_profile_id"]').value).toBe('correlophus-ciliatus');
      expect(document.querySelector('.resident-card[data-resident-id="picasso"] [data-resident-field="care_profile_id"] option[value=""]').textContent).toBe('None / no care profile');
      expect(document.querySelector('.resident-card[data-resident-id="picasso"] [data-resident-field="override_diet"]').value).toBe('extra insects');
      expect(document.querySelector('.resident-card[data-resident-id="picasso"] [data-resident-field="override_health_notes"]').value).toBe('Monitor weight');
      expect(document.getElementById('sighting-profile-description').textContent).toBe('');
      expect(document.getElementById('sighting-profile-label').textContent).toBe('');

      document.querySelector('.resident-card[data-resident-id="mango"] .resident-primary').checked = true;
      document.querySelector('.resident-card[data-resident-id="mango"] .resident-primary').dispatchEvent(new Event('change', { bubbles: true }));
      expect(document.getElementById('care-sheet-description').textContent).toBe(guidance);
      expect(document.querySelector('[data-resident-id="mango"] [data-resident-field="care_profile_id"]').value).toBe('correlophus-ciliatus');
      expect(document.getElementById('sighting-profile-description').textContent).toBe('');

      document.querySelector('.resident-card[data-resident-id="mango"] input[data-resident-field="name"]').value = '   ';
      document.querySelector('.resident-card[data-resident-id="mango"] input[data-resident-field="name"]').dispatchEvent(new Event('input', { bubbles: true }));
      expect(document.getElementById('care-sheet-description').textContent).toBe(guidance);
    });

    it('downloads the current unsaved care profile Markdown with a safe filename', async () => {
      const app = await boot('?terrarium=gaia');
      document.body.innerHTML += `
        <div id="care-profiles">
          <div class="care-profile-card" data-care-profile-id="crestie">
            <input data-care-profile-field="species" value="Correlophus ciliatus">
            <input data-care-profile-field="common_name" value="Crested Gecko!">
            <textarea data-care-profile-field="care_sheet"># Draft care\n\nUnsaved keeper note.</textarea>
          </div>
        </div>
      `;
      const originalCreate = window.URL.createObjectURL;
      const originalRevoke = window.URL.revokeObjectURL;
      const originalClick = window.HTMLAnchorElement.prototype.click;
      const OriginalBlob = global.Blob;
      let blob;
      global.Blob = vi.fn(function Blob(parts, options) { return { parts, options }; });
      window.URL.createObjectURL = vi.fn(value => {
        blob = value;
        return 'blob:care-profile';
      });
      window.URL.revokeObjectURL = vi.fn();
      window.HTMLAnchorElement.prototype.click = vi.fn(function click() {
        this.dataset.clicked = 'true';
      });

      const card = document.querySelector('.care-profile-card');
      expect(careProfileDownloadFilename(card)).toBe('crested-gecko-care-profile.md');
      expect(downloadCareProfileMarkdown(card)).toBe(true);

      expect(window.URL.createObjectURL).toHaveBeenCalledTimes(1);
      expect(blob).toEqual({
        parts: ['# Draft care\n\nUnsaved keeper note.'],
        options: { type: 'text/markdown;charset=utf-8' }
      });
      expect(window.URL.revokeObjectURL).toHaveBeenCalledWith('blob:care-profile');
      expect(document.querySelector('a[download]')).toBeNull();

      global.Blob = OriginalBlob;
      window.URL.createObjectURL = originalCreate;
      window.URL.revokeObjectURL = originalRevoke;
      window.HTMLAnchorElement.prototype.click = originalClick;
    });

    it('does not download a blank care profile', async () => {
      await boot('?terrarium=gaia');
      document.body.insertAdjacentHTML('beforeend', `
        <div class="care-profile-card" data-care-profile-id="empty-profile">
          <input data-care-profile-field="species" value="">
          <input data-care-profile-field="common_name" value="">
          <textarea data-care-profile-field="care_sheet">   </textarea>
        </div>
      `);
      const card = document.querySelector('.care-profile-card');
      const hub = document.getElementById('toast-container');
      const original = Object.getOwnPropertyDescriptor(window.URL, 'createObjectURL');
      const click = vi.spyOn(window.HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
      const noDownload = () => {
        expect(window.URL.createObjectURL).not.toHaveBeenCalled();
        expect(click).not.toHaveBeenCalled();
        expect(document.querySelector('a[download]')).toBeNull();
      };
      try {
        vi.useFakeTimers();
        window.URL.createObjectURL = vi.fn();
        expect(careProfileDownloadFilename(card)).toBe('empty-profile-care-profile.md');
        expect(downloadCareProfileMarkdown(card)).toBe(false);
        noDownload();
        expect(hub.children).toHaveLength(1);
        const toast = hub.firstElementChild;
        expect(toast.isConnected).toBe(true);
        expect(toast.matches('.toast.info[role="status"]')).toBe(true);
        expect(toast.closest('[hidden], [inert], [aria-hidden="true"]')).toBeNull();
        expect(getComputedStyle(toast).visibility).not.toBe('hidden');
        expect(getComputedStyle(toast).display).not.toBe('none');
        expect(toast.textContent).toBe('');
        vi.advanceTimersToNextFrame();
        expect(toast.textContent).toBe('');
        vi.advanceTimersToNextFrame();
        expect(hub.children).toHaveLength(1);
        expect(hub.firstElementChild).toBe(toast);
        expect(toast.textContent).toBe('Add care sheet text before downloading this care profile.');
        noDownload();
      } finally {
        vi.clearAllTimers();
        vi.useRealTimers();
        click.mockRestore();
        if (original) Object.defineProperty(window.URL, 'createObjectURL', original);
        else delete window.URL.createObjectURL;
        hub.replaceChildren();
        card.remove();
      }
    });

    it('preserves sanitized normalized Oracle provenance on resident reference-photo scores across render and collect', async () => {
      const app = await boot('?terrarium=gaia');
      document.body.innerHTML = `
        <form id="baseline-form">
          <button type="button" id="btn-add-resident"></button>
          <div id="resident-roster"></div>
          <p id="resident-roster-status"></p>
        </form>
      `;

      const baseline = {
        primary_resident_id: 'picasso',
        residents: [
          {
            id: 'picasso',
            name: 'Picasso',
            species: 'Correlophus ciliatus',
            photo: 'residents/picasso/profile.jpg',
            reference_photos: { profile: 'residents/picasso/profile.jpg' },
            reference_photo_scores: {
              profile: {
                overall: 88,
                generation_source: 'llm',
                oracle_provider: { id: 'gemini', label: 'Gemini', model: 'gemini-2.0-flash', task: 'vision', generated_at: '2026-01-15T12:00:00.000Z' },
                safety_outcome: 'partial_safety_fallback',
                cached: true
              }
            },
            active: true
          }
        ]
      };

      renderResidentRoster(baseline);
      const collected = collectResidentsForBaseline(baseline);
      const score = collected.residents[0].reference_photo_scores.profile;
      expect(score.generation_source).toBe(baseline.residents[0].reference_photo_scores.profile.generation_source);
      expect(score.oracle_provider).toEqual(baseline.residents[0].reference_photo_scores.profile.oracle_provider);
      expect(score.safety_outcome).toBe(baseline.residents[0].reference_photo_scores.profile.safety_outcome);
      expect(score.cached).toBe(baseline.residents[0].reference_photo_scores.profile.cached);
    });

    it('does not restore sighting controls when the active roster changes', async () => {
      const app = await boot('?terrarium=gaia');
      appState.terrariumsRegistry = [{ id: 'gaia', name: 'Gaia', has_camera: true }];
      appState.activeTerrarium = 'gaia';
      document.body.innerHTML += `
        <form id="baseline-form">
          <button type="button" id="btn-add-resident"></button>
          <div id="resident-roster"></div>
          <p id="resident-roster-status"></p>
        </form>
        <div class="settings-section" id="sighting-profile-section">
          <select id="sighting-profile"></select>
        </div>
      `;

      renderResidentRoster({ primary_resident_id: null, resident: null, residents: [] });

      const section = document.getElementById('sighting-profile-section');
      const empty = section.querySelector('.settings-capability-empty');
      expect(empty).toBeNull();
      expect(document.getElementById('resident-roster').textContent).toContain('No active residents');

      renderResidentRoster({
        primary_resident_id: 'picasso',
        residents: [{ id: 'picasso', name: 'Picasso', species: 'Correlophus ciliatus', active: true }]
      });
      expect(section.classList.contains('capability-disabled')).toBe(false);
      expect(section.querySelector('.settings-capability-empty')).toBeNull();
    });

    it('keeps manual resident details available without a camera or sighting controls', async () => {
      const app = await boot('?terrarium=gaia');
      appState.terrariumsRegistry = [{ id: 'gaia', name: 'Gaia', has_camera: false }];
      appState.activeTerrarium = 'gaia';
      document.body.innerHTML += `
        <form id="baseline-form">
          <button type="button" id="btn-add-resident"></button>
          <div id="resident-roster"></div>
          <p id="resident-roster-status"></p>
        </form>
        <div class="settings-section" id="sighting-profile-section">
          <select id="sighting-profile"></select>
        </div>
      `;

      renderResidentRoster({
        primary_resident_id: 'picasso',
        residents: [{ id: 'picasso', name: 'Picasso', species: 'Correlophus ciliatus', active: true }]
      });

      const empty = document.getElementById('sighting-profile-section').querySelector('.settings-capability-empty');
      expect(empty).toBeNull();
      expect(document.getElementById('res-name').value).toBe('Picasso');
    });

});
