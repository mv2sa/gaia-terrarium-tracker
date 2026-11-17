/* v8 ignore start -- Resident roster DOM orchestration extracted from public/app.js; covered by smoke/visual and app integration tests. */
import { appState } from '../../app-state.js';
import { readCardResearch } from '../../domain/care-research-provenance.js';
import { baselineSaveLabelForSubPage } from '../settings/constants.js';
import {
  MAX_ACTIVE_RESIDENTS,
  archiveReasonLabel,
  careProfileOptionLabel,
  hasLifecycleAuthority,
  normalizedCareProfilesForClient,
  normalizedResidentRosterForClient,
  uniqueResidentId
} from './model.js';
import {
  openArchiveDialog,
  openCreateResidentDialog,
  openReactivateDialog,
  openSuccessionDialog,
  setupResidentLifecycleControls
} from './lifecycle-dialogs.js';
import { openLegacyProfileModal, setupLegacyProfileControls } from './legacy-profile.js';

// Roster editing lives on the Residents & Care baseline sub-page, so keeper guidance names the
// same save action the keeper sees on screen.
const RESIDENTS_CARE_SAVE_LABEL = baselineSaveLabelForSubPage('residents-care');


let activeCtx = null;

export function init(ctx) {
  activeCtx = ctx;
  return ctx;
}

function dep(name) {
  return activeCtx?.deps?.[name];
}

function action(name) {
  return activeCtx?.actions?.[name];
}

function call(name, ...args) {
  const fn = dep(name) || action(name);
  return typeof fn === 'function' ? fn(...args) : undefined;
}

function escapeHtml(...args) { return call('escapeHtml', ...args); }
function escapeAttr(...args) { return call('escapeAttr', ...args); }
function showToast(...args) { return call('showToast', ...args); }
function showConfirmDialog(...args) { return call('showConfirmDialog', ...args); }

function residentFieldId(field, index) {
  const ids = {
    name: 'res-name',
    species: 'res-species',
    gender: 'res-gender',
    gender_confirmed: 'res-gender-confirmed',
    origin: 'res-origin',
    dob: 'res-dob',
    dob_confirmed: 'res-dob-confirmed',
    diet: 'res-diet'
  };
  return index === 0 ? ids[field] : '';
}

function residentInputAttrs(field, index) {
  const id = residentFieldId(field, index);
  return `${id ? ` id="${id}"` : ''} data-resident-field="${field}"`;
}

const RESIDENT_TOPOLOGY_LOCK_NOTE_ID = 'resident-roster-topology-note';
// Evergreen EV-01A2 frozen topology contract: for an existing baseline, resident IDs, active
// flags, membership/order, and primary_resident_id are server-owned and immutable through
// ordinary Settings writes. Add/remove/reactivate/change-primary stay disabled -- with visible
// explanatory copy, not hidden away -- until EV-01B ships lifecycle transitions. Profile fields,
// photos, care profiles/overrides, and every other enclosure setting remain fully editable below.
// The locked controls explain themselves through that persistent note (`aria-describedby`), never
// through a native `title`: disabled controls emit no focus or pointer events, so a hover-only
// tooltip would be unreachable by keyboard and touch and would duplicate the visible copy.

// Evergreen EV-01A2: Sighting Detection (elusive/frequent recognition tuning) is meaningless
// without a current active resident to detect, independent of whether a camera is configured.
// This is the single owner of that section's capability-empty state so the camera-based check
// (terrarium-manager's `applyTerrariumSettings()`) and this resident-based check never clobber
// each other's message -- both call this same function instead of writing to the section
// directly. `hasActiveResident` is passed in explicitly by each caller's own best-known roster
// state rather than re-derived here, so a caller that genuinely doesn't know yet (baseline still
// loading) can pass `true` to avoid a false "No active residents" flash.

// Evergreen EV-01B: the primary/remove header controls render differently once real
// lifecycle authority exists for this baseline (`hasLifecycleAuthority`) -- everything else about
// a resident card (profile fields, photos, care, overrides) is identical either way, so this stays
// the single header template both branches of `renderResidentRoster` call into.
function residentCardHeaderHtml(resident, index, primaryId, lifecycleReady) {
  const isPrimary = resident.id === primaryId;
  if (!lifecycleReady) {
    return `
        <div class="resident-card-header">
          <label class="resident-card-title">
            <input type="radio" name="primary_resident_id" class="resident-primary" value="${escapeAttr(resident.id)}" disabled aria-describedby="${RESIDENT_TOPOLOGY_LOCK_NOTE_ID}"${isPrimary ? ' checked' : ''}>
            <span>${index === 0 ? 'Primary resident' : `Resident ${index + 1}`}</span>
          </label>
          <button type="button" class="btn danger small capability-disabled resident-remove" disabled aria-describedby="${RESIDENT_TOPOLOGY_LOCK_NOTE_ID}">Remove resident</button>
        </div>`;
  }
  return `
        <div class="resident-card-header">
          <span class="resident-card-title">
            <input type="radio" name="primary_resident_id" class="resident-primary visually-hidden" value="${escapeAttr(resident.id)}"${isPrimary ? ' checked' : ''} tabindex="-1" aria-hidden="true">
            ${isPrimary ? '<span class="resident-primary-badge">\u2605 Primary</span>' : `<span>Resident ${index + 1}</span>`}
          </span>
        </div>`;
}

export function renderResidentRoster(data = {}) {
  const container = document.getElementById('resident-roster');
  if (!container) return;
  const { active, archived, primaryId } = normalizedResidentRosterForClient(data);
  const careProfiles = Array.isArray(data.care_profiles) && !data.care_profiles.length ? [] : normalizedCareProfilesForClient(data);
  const lifecycleReady = hasLifecycleAuthority(data);
  // Evergreen EV-01A2/B: zero active residents is a real, calm roster state -- never a fabricated
  // blank resident card. `renderEmptyState()` is the shared "nothing here yet" component; the add
  // action stays the single `+ Add Resident` control above rather than a second duplicate CTA.
  if (!active.length) {
    container.innerHTML = call('renderEmptyState', {
      icon: '🌱',
      title: 'No active residents',
      message: ''
    }) || '';
    updateResidentRosterControls(lifecycleReady, primaryId);
    renderArchivedResidentRoster(archived, lifecycleReady);
    call('updateCareSheetLabels', '');
    return;
  }
  const profileOptions = [
    '<option value="">None / no care profile</option>',
    ...careProfiles.map((profile, profileIndex) =>
      `<option value="${escapeAttr(profile.id)}">${escapeHtml(careProfileOptionLabel(profile, profileIndex))}</option>`)
  ].join('');
  container.innerHTML = active.map((resident, index) => {
    const selectedProfileId = Object.prototype.hasOwnProperty.call(resident, 'care_profile_id')
      ? resident.care_profile_id
      : (careProfiles.find(profile => profile.species && profile.species === resident.species)?.id || careProfiles[0]?.id || '');
    return `
      <div class="resident-card" data-resident-id="${escapeAttr(resident.id)}">
        ${residentCardHeaderHtml(resident, index, primaryId, lifecycleReady)}
        <div class="form-grid">
          <div class="form-group">
            <label${residentFieldId('name', index) ? ` for="${residentFieldId('name', index)}"` : ''}>Name</label>
            <input type="text"${residentInputAttrs('name', index)} value="${escapeAttr(resident.name)}" placeholder="e.g. Resident name">
          </div>
          <div class="form-group">
            <label${residentFieldId('species', index) ? ` for="${residentFieldId('species', index)}"` : ''}>Species</label>
            <input type="text"${residentInputAttrs('species', index)} value="${escapeAttr(resident.species)}" placeholder="e.g. Species">
          </div>
          <div class="form-group">
            <label for="resident-care-profile-${index}">Care Profile</label>
            <select id="resident-care-profile-${index}" class="custom-select" data-resident-field="care_profile_id">
              ${profileOptions.replace(`value="${escapeAttr(selectedProfileId)}"`, `value="${escapeAttr(selectedProfileId)}" selected`)}
            </select>
          </div>
          <div class="form-group">
            <label${residentFieldId('gender', index) ? ` for="${residentFieldId('gender', index)}"` : ''}>Gender</label>
            <select${residentInputAttrs('gender', index)} class="custom-select">
              <option value="unknown_unsexed"${resident.gender === 'unknown_unsexed' ? ' selected' : ''}>Unknown / Unsexed</option>
              <option value="female"${resident.gender === 'female' ? ' selected' : ''}>Female</option>
              <option value="male"${resident.gender === 'male' ? ' selected' : ''}>Male</option>
            </select>
            <label class="settings-check-row"${residentFieldId('gender_confirmed', index) ? ` for="${residentFieldId('gender_confirmed', index)}"` : ''}>
              <input type="checkbox"${residentInputAttrs('gender_confirmed', index)}${resident.gender_confirmed ? ' checked' : ''}>
              <span>Gender confirmed</span>
            </label>
          </div>
          <div class="form-group">
            <label${residentFieldId('origin', index) ? ` for="${residentFieldId('origin', index)}"` : ''}>Origin / Breeder</label>
            <input type="text"${residentInputAttrs('origin', index)} value="${escapeAttr(resident.origin)}" placeholder="e.g. Origin, breeder, rescue, or acquisition notes">
          </div>
          <div class="form-group">
            <label${residentFieldId('dob', index) ? ` for="${residentFieldId('dob', index)}"` : ''}>Estimated Date of Birth</label>
            <input type="date"${residentInputAttrs('dob', index)} class="custom-date-input" value="${escapeAttr(resident.dob)}">
            <label class="settings-check-row"${residentFieldId('dob_confirmed', index) ? ` for="${residentFieldId('dob_confirmed', index)}"` : ''}>
              <input type="checkbox"${residentInputAttrs('dob_confirmed', index)}${resident.dob_confirmed ? ' checked' : ''}>
              <span>Date of birth confirmed</span>
            </label>
          </div>
          <div class="form-group full-width">
            <label${residentFieldId('diet', index) ? ` for="${residentFieldId('diet', index)}"` : ''}>Diet (one item per line)</label>
            <textarea${residentInputAttrs('diet', index)} rows="3" placeholder="Staple feeder&#10;Occasional treat&#10;Supplement schedule">${escapeHtml(Array.isArray(resident.diet) ? resident.diet.join('\n') : '')}</textarea>
          </div>
          <fieldset class="resident-care-overrides full-width">
            <legend>Individual care overrides</legend>
            ${[['diet', 'Diet override', 'Diet override notes (one item per line)'], ['health_notes', 'Health or veterinary notes', 'Add keeper or veterinary notes'], ['temperament_notes', 'Temperament notes', 'Add temperament notes'], ['handling_notes', 'Handling notes', 'Add handling notes']].map(([field, label, placeholder]) => {
              const id = `resident-${resident.id}-override-${field}`;
              const value = resident.care_overrides?.[field];
              return `<div class="form-group"><label for="${escapeAttr(id)}">${label}</label><textarea id="${escapeAttr(id)}" data-resident-field="override_${field}" rows="2" placeholder="${placeholder}">${escapeHtml(Array.isArray(value) ? value.join('\n') : value || '')}</textarea></div>`;
            }).join('')}
          </fieldset>
        </div>
        <div class="resident-card-actions">
          <button type="button" class="btn secondary resident-weight-action" data-resident-weights="${escapeAttr(resident.id)}" data-resident-name="${escapeAttr(resident.name || resident.species || 'Resident')}" aria-label="Measurements for ${escapeAttr(resident.name || resident.species || 'Resident')}">Measurements</button>
          <button type="button" class="btn secondary resident-notes-action" data-resident-notes="${escapeAttr(resident.id)}" data-resident-name="${escapeAttr(resident.name || resident.species || 'Resident')}" aria-label="Notes for ${escapeAttr(resident.name || resident.species || 'Resident')}">Notes</button>
          ${lifecycleReady ? `<button type="button" class="btn danger small resident-archive" data-resident-lifecycle-id="${escapeAttr(resident.id)}" aria-label="Archive ${escapeAttr(resident.name || resident.species || 'Resident')}">Archive</button>` : ''}
        </div>
      </div>`;
  }).join('');
  updateResidentRosterControls(lifecycleReady, primaryId);
  renderArchivedResidentRoster(archived, lifecycleReady);
  call('updateCareSheetLabels', careSheetSubjectFromResident(active.find(r => r.id === primaryId) || active[0] || {}));
}

// Evergreen EV-01B: archived residents are durable history, not a discard pile. The section stays
// entirely hidden (not an empty state -- there is nothing to explain to a terrarium that has never
// had a departure) until there is at least one archived entry, and only ever renders once real
// lifecycle authority exists (a compatibility-fallback baseline has no reachable archive action to
// have produced archived history from in the first place).
function renderArchivedResidentRoster(archived, lifecycleReady) {
  const section = document.getElementById('resident-roster-archived-section');
  const container = document.getElementById('resident-roster-archived');
  if (!section || !container) return;
  if (!lifecycleReady || !archived.length) {
    section.hidden = true;
    container.innerHTML = '';
    return;
  }
  section.hidden = false;
  container.innerHTML = archived.map(resident => {
    const name = resident.name || resident.species || 'Unnamed resident';
    const dateRange = [resident.arrival_date, resident.departure_date].filter(Boolean).join(' \u2192 ');
    // Evergreen EV-02: the Legacy profile action reaches real protected-profile/media/export
    // endpoints, so it is omitted entirely in Demo Mode (mirrors the DEMO_GLOBAL_SURFACES pattern
    // for other Owner-only real-data controls) rather than risk a synthetic Arcadia session ever
    // reading or writing that separate protected-profile authority store.
    const legacyProfileButton = appState.demoModeActive
      ? ''
      : `<button type="button" class="btn secondary small resident-legacy-profile" data-resident-lifecycle-id="${escapeAttr(resident.id)}"><span class="icon ph ph-scroll" aria-hidden="true"></span> Legacy profile</button>`;
    return `
      <div class="resident-card resident-card-archived" data-resident-id="${escapeAttr(resident.id)}">
        <div class="resident-card-header">
          <span class="resident-card-title">${escapeHtml(name)}${resident.species && resident.name ? ` <span class="resident-archived-species">(${escapeHtml(resident.species)})</span>` : ''}</span>
          <div class="resident-archived-actions">
            ${legacyProfileButton}
            <button type="button" class="btn secondary small resident-reactivate" data-resident-lifecycle-id="${escapeAttr(resident.id)}">Reactivate</button>
          </div>
        </div>
        <p class="section-desc">Reason: ${escapeHtml(archiveReasonLabel(resident.archive_reason))}${dateRange ? ` \u00b7 ${escapeHtml(dateRange)}` : ''}</p>
        <button type="button" class="btn secondary resident-weight-action" data-resident-weights="${escapeAttr(resident.id)}" data-resident-name="${escapeAttr(name)}" data-archived="true" aria-label="Measurements for archived resident ${escapeAttr(name)}">Measurements</button>
        <button type="button" class="btn secondary resident-notes-action" data-resident-notes="${escapeAttr(resident.id)}" data-resident-name="${escapeAttr(name)}" data-archived="true" aria-label="Notes for ${escapeAttr(name)}">Notes</button>
      </div>`;
  }).join('');
}

function updateResidentRosterControls(lifecycleReady = false, primaryId = null) {
  const rows = Array.from(document.querySelectorAll('#resident-roster .resident-card'));
  const note = document.getElementById(RESIDENT_TOPOLOGY_LOCK_NOTE_ID);
  const add = document.getElementById('btn-add-resident');
  const status = document.getElementById('resident-roster-status');
  if (lifecycleReady) {
    if (note) note.hidden = true;
    if (add) {
      add.disabled = rows.length >= MAX_ACTIVE_RESIDENTS;
      add.removeAttribute('aria-describedby');
    }
    const succession = document.getElementById('btn-start-succession');
    if (succession) succession.hidden = !primaryId;
    if (status) {
      status.textContent = rows.length
        ? `${rows.length}/${MAX_ACTIVE_RESIDENTS} active residents configured.`
        : 'No active residents configured.';
    }
    return;
  }
  if (note) note.hidden = false;
  const succession = document.getElementById('btn-start-succession');
  if (succession) succession.hidden = true;
  // Topology stays server-owned/immutable in the EV-01A2 compatibility fallback (see the frozen
  // contract note above): Remove is always disabled, never conditionally hidden by remaining count.
  rows.forEach(row => {
    const remove = row.querySelector('.resident-remove');
    if (remove) remove.disabled = true;
  });
  if (add) {
    add.disabled = true;
    add.setAttribute('aria-describedby', RESIDENT_TOPOLOGY_LOCK_NOTE_ID);
  }
  if (status) {
    status.textContent = rows.length
      ? `${rows.length}/${MAX_ACTIVE_RESIDENTS} active residents configured.`
      : 'No active residents configured.';
  }
}

function getResidentRows() {
  return Array.from(document.querySelectorAll('#resident-roster .resident-card'));
}

function getPrimaryResidentRow() {
  return getResidentRows().find(row => row.querySelector('.resident-primary')?.checked) || getResidentRows()[0] || null;
}

function residentRowValue(row, field) {
  const el = row?.querySelector(`[data-resident-field="${field}"]`);
  if (!el) return '';
  if (el.type === 'checkbox') return el.checked;
  return el.value || '';
}

function primaryResidentFieldValue(field) {
  const row = getPrimaryResidentRow();
  return row ? residentRowValue(row, field) : '';
}

function careSheetSubjectFromResident(resident = {}) {
  const name = String(resident.name || '').trim();
  const species = String(resident.species || '').trim();
  return name || species;
}

export function careSheetSubjectFromForm() {
  const name = String(primaryResidentFieldValue('name') || '').trim();
  const species = String(primaryResidentFieldValue('species') || '').trim();
  return name || species;
}

export function collectResidentsForBaseline(previousBaseline = appState.currentBaseline) {
  const rows = getResidentRows();
  const used = new Set();
  const residents = rows.map((row, index) => {
    const id = uniqueResidentId(row.dataset.residentId || residentRowValue(row, 'name') || residentRowValue(row, 'species') || `resident-${index + 1}`, used);
    const previous = previousBaseline?.residents?.find(resident => resident.id === id) || {};
    row.dataset.residentId = id;
    return {
      ...previous,
      id,
      name: String(residentRowValue(row, 'name')).trim(),
      species: String(residentRowValue(row, 'species')).trim(),
      gender: residentRowValue(row, 'gender') || 'unknown_unsexed',
      gender_confirmed: residentRowValue(row, 'gender_confirmed') === true,
      origin: String(residentRowValue(row, 'origin')).trim(),
      dob: residentRowValue(row, 'dob') || '',
      dob_confirmed: residentRowValue(row, 'dob_confirmed') === true,
      diet: String(residentRowValue(row, 'diet')).split('\n').map(line => line.trim()).filter(Boolean),
      identity_notes: previous.identity_notes || '',
      false_positive_notes: previous.false_positive_notes || '',
      photo: previous.photo || '',
      reference_photos: previous.reference_photos || {},
      reference_photo_quality: previous.reference_photo_quality || {},
      reference_photo_scores: previous.reference_photo_scores || {},
      care_profile_id: residentRowValue(row, 'care_profile_id') || '',
      care_overrides: {
        diet: String(residentRowValue(row, 'override_diet')).split('\n').map(line => line.trim()).filter(Boolean),
        health_notes: String(residentRowValue(row, 'override_health_notes')).trim(),
        temperament_notes: String(residentRowValue(row, 'override_temperament_notes')).trim(),
        handling_notes: String(residentRowValue(row, 'override_handling_notes')).trim()
      },
      active: true
    };
  });
  const previousResidents = Array.isArray(previousBaseline?.residents) ? previousBaseline.residents : [];
  const collectedById = new Map(residents.map(resident => [resident.id, resident]));
  const previousIds = new Set();
  const orderedResidents = [];
  previousResidents.forEach(prev => {
    if (!prev || !prev.id) return;
    previousIds.add(prev.id);
    // Keep saved profile edits keyed to their resident, but send every known row back in the
    // server's canonical order rather than the primary-first DOM order. Missing rows retain the
    // existing inactive fallback so collection never silently restores a removed resident.
    orderedResidents.push(collectedById.get(prev.id) || { ...prev, active: false });
  });
  residents.forEach(resident => {
    if (!previousIds.has(resident.id)) orderedResidents.push(resident);
  });
  // Evergreen EV-01A2 canonical null contract: with zero active resident rows (the roster's
  // topology is server-owned/immutable, so this can only happen when the server itself sent an
  // empty active roster -- see the frozen contract note above the renderer), the collected save
  // payload must round-trip exactly `resident: null` / `primary_resident_id: null`, never a
  // fabricated placeholder id. Archived/inactive entries above are still preserved.
  const checked = rows.find(row => row.querySelector('.resident-primary')?.checked);
  const primaryId = checked?.dataset.residentId || residents.find(r => r.active !== false)?.id || null;
  const primary = primaryId ? (residents.find(r => r.id === primaryId) || null) : null;
  return {
    resident: primary ? { ...primary, active: true } : null,
    residents: orderedResidents,
    primary_resident_id: primary ? (primary.id || primaryId) : null
  };
}

export function collectCareProfilesForBaseline() {
  return Array.from(document.querySelectorAll('.care-profile-card')).map(card => ({
    id: card.dataset.careProfileId,
    species: card.querySelector('[data-care-profile-field="species"]')?.value.trim() || '',
    common_name: card.querySelector('[data-care-profile-field="common_name"]')?.value.trim() || '',
    source: card.querySelector('[data-care-profile-field="source"]')?.value || 'keeper',
    care_sheet: card.querySelector('[data-care-profile-field="care_sheet"]')?.value.trim() || '',
    card,
    previous: appState.currentBaseline?.care_profiles?.find(profile => profile.id === card.dataset.careProfileId) || null
  })).filter(profile => profile.id).map(({ previous, card, ...profile }) => {
    return {
      ...previous,
      ...profile,
      ...(readCardResearch(card) !== undefined ? { research_provenance: readCardResearch(card) } : {}),
      environment_targets: previous?.environment_targets || {},
      notes: previous?.notes || []
    };
  });
}

export function addCareProfile() {
  const residents = collectResidentsForBaseline(appState.currentBaseline);
  const profiles = collectCareProfilesForBaseline();
  const used = new Set(profiles.map(profile => profile.id));
  const newId = uniqueResidentId(`care-profile-${profiles.length + 1}`, used);
  profiles.push({
    id: newId,
    species: '',
    common_name: '',
    source: 'missing',
    care_sheet: '',
    environment_targets: {},
    notes: []
  });
  const next = {
    ...(appState.currentBaseline || {}),
    residents: residents.residents,
    resident: residents.resident,
    primary_resident_id: residents.primary_resident_id,
    care_profiles: profiles,
    care_sheet: profiles.find(profile => profile.id === residents.resident?.care_profile_id)?.care_sheet || profiles[0]?.care_sheet || ''
  };
  renderResidentRoster(next);
  call('renderCareProfiles', next);
  document.querySelector(`.care-profile-card[data-care-profile-id="${newId}"] [data-care-profile-field="species"]`)?.focus();
}

export async function addResidentRow() {
  const rows = getResidentRows();
  if (rows.length >= MAX_ACTIVE_RESIDENTS) {
    showToast(`You can add up to ${MAX_ACTIVE_RESIDENTS} active residents.`, 'info');
    return;
  }
  const roster = collectResidentsForBaseline();
  const careProfiles = collectCareProfilesForBaseline();
  const newId = uniqueResidentId(`resident-${roster.residents.length + 1}`, new Set(roster.residents.map(r => r.id)));
  roster.residents.push({ id: newId, name: '', species: '', gender: 'unknown_unsexed', gender_confirmed: false, origin: '', dob: '', dob_confirmed: false, diet: [], identity_notes: '', false_positive_notes: '', photo: '', reference_photos: {}, reference_photo_quality: {}, reference_photo_scores: {}, care_profile_id: careProfiles[0]?.id || '', care_overrides: { diet: [], health_notes: '', temperament_notes: '', handling_notes: '' }, active: true });
  renderResidentRoster({ ...roster, care_profiles: careProfiles });
  getResidentRows().find(row => row.dataset.residentId === newId)?.querySelector('input[data-resident-field="name"]')?.focus();
}

// Not reachable from the UI in EV-01A2: the `.resident-remove` button is always rendered
// `disabled` (see the frozen topology-lock note above). Exported so the underlying removal
// mechanics -- still real, dormant logic that EV-01B re-enables -- keep direct regression
// coverage rather than only ever being exercised through a synthetic, disabled-blocked click.
export async function removeResidentRow(row) {
  if (!row || getResidentRows().length <= 1) return;
  const name = residentRowValue(row, 'name') || 'this resident';
  const confirmed = await showConfirmDialog({
    title: `Remove ${name}?`,
    message: `This removes the resident from the active roster. ${RESIDENTS_CARE_SAVE_LABEL} to apply the change; historical data can still keep the resident id for future per-resident features.`,
    icon: '🦎',
    confirmLabel: 'Remove resident',
    cancelLabel: 'Cancel',
    variant: 'danger'
  });
  if (!confirmed) return;
  const wasPrimary = row.querySelector('.resident-primary')?.checked;
  row.remove();
  if (wasPrimary) {
    const first = getResidentRows()[0]?.querySelector('.resident-primary');
    if (first) first.checked = true;
  }
  updateResidentRosterControls();
  call('updateCareSheetLabels');
}

export function setupResidentRosterControls() {
  document.getElementById('btn-add-resident')?.addEventListener('click', () => {
    if (hasLifecycleAuthority(appState.currentBaseline)) openCreateResidentDialog();
    else addResidentRow();
  });
  document.getElementById('btn-start-succession')?.addEventListener('click', openSuccessionDialog);
  setupResidentLifecycleControls();
  const roster = document.getElementById('resident-roster');
  if (roster && roster.dataset.ready !== 'true') {
    roster.dataset.ready = 'true';
    roster.addEventListener('click', async (event) => {
      const row = event.target.closest('.resident-card');
      if (event.target.closest('.resident-remove')) {
        await removeResidentRow(row);
      } else if (event.target.closest('.resident-archive')) {
        openArchiveDialog(event.target.closest('.resident-archive')?.dataset.residentLifecycleId);
      }
    });
    roster.addEventListener('change', (event) => {
      if (event.target.classList.contains('resident-primary') || event.target.dataset.residentField === 'gender') {
        call('updateCareSheetLabels');
      } else if (event.target.dataset.residentField === 'care_profile_id') {
      }
    });
    roster.addEventListener('input', (event) => {
      if (event.target.dataset.residentField === 'name' || event.target.dataset.residentField === 'species') {
        call('updateCareSheetLabels');
      }
    });
  }
  const archivedRoster = document.getElementById('resident-roster-archived');
  if (archivedRoster && archivedRoster.dataset.ready !== 'true') {
    archivedRoster.dataset.ready = 'true';
    archivedRoster.addEventListener('click', (event) => {
      const reactivateButton = event.target.closest('.resident-reactivate');
      if (reactivateButton) openReactivateDialog(reactivateButton.dataset.residentLifecycleId);
      const legacyProfileButton = event.target.closest('.resident-legacy-profile');
      if (legacyProfileButton) openLegacyProfileModal(legacyProfileButton.dataset.residentLifecycleId);
    });
  }
  setupLegacyProfileControls();
}
