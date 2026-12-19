import {
  applyFieldValidity,
  bindLiveValidityClearing,
  clearFieldValidity,
  nativeConstraintMessage
} from '../../core/form-validation.js';
import {
  activateSettingsSubPage,
  focusSettingsElement,
  openSettingsSection,
  settingsSubPageIdForSection
} from './state.js';
import { appState } from '../../app-state.js';
import { classifyResidentContext, residentContextErrorCopy } from '../../domain/resident-context.js';
import { conflictingSave, targetErrorField } from './baseline-patch.js';
import { isHardwareCardsModeActive, validateHardwareCardsDom } from './hardware-cards.js';

const BASELINE_SCHEDULE_VALIDATION = [
  {
    tableId: 'table-main-lights',
    sectionId: 'settings-lighting-section',
    label: 'Lighting Schedules',
    fields: [{ selector: '.input-start', label: 'Start' }]
  },
  {
    tableId: 'table-uvb-lights',
    sectionId: 'settings-lighting-section',
    label: 'Lighting Schedules',
    fields: [{ selector: '.input-start', label: 'Start' }]
  },
  {
    tableId: 'table-fogger',
    sectionId: 'settings-water-cycles-section',
    label: 'Fogger & Misting Schedules',
    fields: [{ selector: '.input-start', label: 'Start' }, { selector: '.input-desc', label: 'Cycle description' }]
  },
  {
    tableId: 'table-mist-king',
    sectionId: 'settings-water-cycles-section',
    label: 'Fogger & Misting Schedules',
    fields: [{ selector: '.input-start', label: 'Start' }, { selector: '.input-end', label: 'End' }, { selector: '.input-desc', label: 'Cycle description' }]
  },
  {
    tableId: 'table-ventilation',
    sectionId: 'settings-fans-section',
    label: 'Fans & Ventilation',
    fields: [{ selector: '.input-start', label: 'Start' }, { selector: '.input-desc', label: 'Venting description' }]
  }
];

function baselineFieldLabel(field) {
  return field.labels?.[0]?.textContent?.trim() || field.getAttribute('aria-label') || 'this field';
}

const CARE_PROFILE_IDENTITY_ERROR = 'Enter a species or common name for this care profile before saving.';
const RESIDENT_SPECIES_ERROR = 'Enter the resident species before saving this identity.';

function normalizedIdentity(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function hasProfileIdentity(profile) {
  return !!(normalizedIdentity(profile?.species) || normalizedIdentity(profile?.common_name));
}

function disabledForBaseline(field) {
  return !!field?.matches?.(':disabled');
}

function canValidateBaselineField(field) {
  if (field?.dataset?.dirtyIgnore === 'true') return false;
  if (field?.closest?.('[data-hw-timers-section][hidden], [data-hw-triggers-section][hidden], #settings-environmental-hardware-section[hidden]')) return false;
  if (isHardwareCardsModeActive() && field?.closest?.('#settings-lighting-section, #settings-water-cycles-section, #settings-fans-section')) return false;
  return !disabledForBaseline(field) || field.dataset?.hydraPanelDisabled === 'true';
}

function sortedValue(value) {
  if (Array.isArray(value)) return value.map(sortedValue);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map(key => [key, sortedValue(value[key])]));
  }
  return value;
}

function comparableProfile(profile = {}) {
  const comparable = { ...profile };
  delete comparable.id;
  comparable.species = normalizedIdentity(profile.species);
  comparable.common_name = normalizedIdentity(profile.common_name);
  comparable.care_sheet = normalizedIdentity(profile.care_sheet);
  comparable.source = normalizedIdentity(profile.source) || 'keeper';
  comparable.environment_targets = profile.environment_targets || {};
  comparable.notes = Array.isArray(profile.notes) ? profile.notes : [];
  return JSON.stringify(sortedValue(comparable));
}

function careProfileIssue(card, currentBaseline) {
  const species = card.querySelector('[data-care-profile-field="species"]');
  const commonName = card.querySelector('[data-care-profile-field="common_name"]');
  if (!species || !commonName || !canValidateBaselineField(species)) return null;
  const candidate = {
    ...(currentBaseline?.care_profiles?.find(profile => profile.id === card.dataset.careProfileId) || {}),
    id: card.dataset.careProfileId,
    species: species.value,
    common_name: commonName.value,
    source: card.querySelector('[data-care-profile-field="source"]')?.value || 'keeper',
    care_sheet: card.querySelector('[data-care-profile-field="care_sheet"]')?.value || ''
  };
  if (hasProfileIdentity(candidate)) return null;
  const saved = currentBaseline?.care_profiles?.find(profile => profile.id === card.dataset.careProfileId);
  if (saved && !hasProfileIdentity(saved) && comparableProfile(candidate) === comparableProfile(saved)) return null;
  return { field: species, message: CARE_PROFILE_IDENTITY_ERROR };
}

function residentSpeciesIssues(draftBaseline, currentBaseline) {
  if (!draftBaseline || typeof draftBaseline !== 'object') return [];
  const residents = Array.isArray(draftBaseline.residents)
    ? draftBaseline.residents
    : (draftBaseline.resident ? [draftBaseline.resident] : []);
  const savedResidents = Array.isArray(currentBaseline?.residents)
    ? currentBaseline.residents
    : (currentBaseline?.resident ? [currentBaseline.resident] : []);
  const savedById = new Map(savedResidents.filter(resident => resident && typeof resident.id === 'string').map(resident => [resident.id, resident]));
  const form = document.getElementById('baseline-form');
  const issues = [];
  for (const resident of residents) {
    if (!resident || typeof resident !== 'object' || resident.active === false || normalizedIdentity(resident.species)) continue;
    const saved = typeof resident.id === 'string' ? savedById.get(resident.id) : null;
    const changed = !saved || saved.active === false || normalizedIdentity(saved.name) !== normalizedIdentity(resident.name) ||
      normalizedIdentity(saved.species) !== normalizedIdentity(resident.species);
    if (!changed) continue;
    const row = [...(form?.querySelectorAll('.resident-card') || [])].find(item => item.dataset.residentId === resident.id);
    const field = row?.querySelector('[data-resident-field="species"]');
    if (field && canValidateBaselineField(field)) issues.push({ field, message: RESIDENT_SPECIES_ERROR });
  }
  return issues;
}

function residentSpeciesIssueForRow(row, currentBaseline) {
  if (!row) return null;
  const species = row.querySelector('[data-resident-field="species"]');
  if (!species) return null;
  const resident = {
    id: row.dataset.residentId,
    name: row.querySelector('[data-resident-field="name"]')?.value || '',
    species: species.value,
    active: true
  };
  if (normalizedIdentity(resident.species)) return null;
  const savedResidents = Array.isArray(currentBaseline?.residents)
    ? currentBaseline.residents
    : (currentBaseline?.resident ? [currentBaseline.resident] : []);
  const saved = savedResidents.find(item => item?.id === resident.id);
  const changed = !saved || saved.active === false || normalizedIdentity(saved.name) !== normalizedIdentity(resident.name) ||
    normalizedIdentity(saved.species) !== normalizedIdentity(resident.species);
  return changed ? { field: species, message: RESIDENT_SPECIES_ERROR } : null;
}

function nativeMessageForBaselineField(field) {
  if (!disabledForBaseline(field)) return nativeConstraintMessage(field, baselineFieldLabel(field));
  if (field.dataset?.hydraPanelDisabled !== 'true') return '';
  const validationCopy = field.cloneNode();
  validationCopy.disabled = false;
  return nativeConstraintMessage(validationCopy, baselineFieldLabel(field));
}

const BASELINE_VALIDATION_ERROR_ID = 'baseline-validation-error';

// Supplementary, visually-hidden live region: announces the first message on submit while the
// per-field `.field-error` elements carry the visible indication. Not a visible form summary.
export function announceBaselineError(message) {
  const region = document.getElementById(BASELINE_VALIDATION_ERROR_ID);
  if (region) region.textContent = message || '';
}

// Reverse-map a schedule-table cell to its contextual "Complete <field> in <schedule>" message.
// Returns '' when the cell is filled, or null when `field` is not a managed schedule cell (so the
// caller falls back to native constraint validation).
function baselineScheduleFieldMessage(field) {
  for (const spec of BASELINE_SCHEDULE_VALIDATION) {
    const row = field.closest('tr');
    if (!row || !row.closest(`#${spec.tableId}`)) continue;
    const match = spec.fields.find(f => row.querySelector(f.selector) === field);
    if (!match) continue;
    return String(field.value || '').trim() ? '' : `Complete ${match.label} in ${spec.label} before saving.`;
  }
  return null;
}

// Ordered list of empty schedule-row cells across every schedule table (or Hardware Cards when active).
export function baselineScheduleIssues() {
  if (isHardwareCardsModeActive()) {
    return validateHardwareCardsDom();
  }
  const issues = [];
  for (const spec of BASELINE_SCHEDULE_VALIDATION) {
    for (const row of document.querySelectorAll(`#${spec.tableId} tbody tr`)) {
      for (const f of spec.fields) {
        const input = row.querySelector(f.selector);
        if (input && !String(input.value || '').trim()) {
          issues.push({ field: input, message: `Complete ${f.label} in ${spec.label} before saving.` });
        }
      }
    }
  }
  return issues;
}

// Native-constraint failures for non-schedule baseline fields (schedule cells are covered above).
export function baselineFieldIssues({ draftBaseline, currentBaseline = appState.currentBaseline } = {}) {
  const form = document.getElementById('baseline-form');
  const issues = [];
  const profileIssues = new Map([...(form?.querySelectorAll('.care-profile-card') || [])]
    .map(card => careProfileIssue(card, currentBaseline)).filter(Boolean).map(issue => [issue.field, issue.message]));
  const residentIssues = new Map(residentSpeciesIssues(draftBaseline, currentBaseline).map(issue => [issue.field, issue.message]));
  for (const field of form?.querySelectorAll('input, select, textarea') || []) {
    if (!canValidateBaselineField(field) || baselineScheduleFieldMessage(field) !== null) continue;
    const message = profileIssues.get(field) || residentIssues.get(field) || nativeMessageForBaselineField(field);
    if (message) issues.push({ field, message });
  }
  return issues;
}

// Navigate to a field's Settings sub-page, expand its section, then focus it.
export function focusBaselineField(field) {
  const section = field.closest('.settings-section');
  const pageId = settingsSubPageIdForSection(section?.id);
  if (pageId && section) activateSettingsSubPage(pageId, { sectionId: section.id, focusPanel: false, syncUrl: true });
  if (section) openSettingsSection(section.id);
  focusSettingsElement(field);
}

export const scheduleConflict = 'Ask the Owner to check the saved schedule for duplicate or missing row IDs, then retry.';
const topologyMessages = new Map([
  ['resident_identity', 'Nothing saved. Gaia can’t match a resident to the original record. Ask the Owner to check resident IDs.'],
  ['profile_identity', 'Nothing saved. Ask the Owner to check the saved care profile IDs.'],
  ['primary_alias_conflict', 'Nothing saved. The primary resident has conflicting saved details. Review both records before changing the primary.'],
  ['care_profile_assignment', 'Nothing saved. Choose an available care profile or select None.'],
  ['care_profile_reassignment', 'Nothing saved. This edit would switch a resident’s care profile. Undo the edit or choose a profile or None.'],
  ['legacy_lighting_transitions', 'Nothing saved. This edit could erase older lighting schedule entries. Undo the lighting change before saving other edits.'],
  ['care_sheet_owner', 'Nothing saved. Gaia can’t tell which profile owns the saved care sheet. Check the original profile before changing the assignment.'],
  ['care_sheet_divergence', 'Nothing saved. The original profile and the enclosure have different guidance. Review both care sheets before changing the assignment.']
]);

export function rejectBaselineSave(body) {
  const context = classifyResidentContext(body);
  if (context?.outcome === 'unavailable' || context?.outcome === 'ambiguous') throw new Error(residentContextErrorCopy(context).message);
  if (body?.code === 'BASELINE_EPOCH_CONFLICT') throw new Error(conflictingSave);
  const message = body?.code === 'BASELINE_SCHEDULE_AMBIGUOUS' ? scheduleConflict
    : body?.code === 'BASELINE_TOPOLOGY_CONFLICT' && topologyMessages.get(body.reason);
  if (message) {
    announceBaselineError(message);
    throw new Error(message);
  }
  if (body?.outcome === 'conflict') throw new Error('This roster no longer matches the server’s record. Reload Settings and try again.');
  if (body?.code === 'BASELINE_TARGET_INVALID') {
    const field = targetErrorField(body.field);
    if (field) {
      applyFieldValidity(field, body.error);
      announceBaselineError(body.error);
      focusBaselineField(field);
    }
  }
  throw new Error(body?.error || 'Failed to save baseline');
}

export function clearBaselineValidationError() {
  const form = document.getElementById('baseline-form');
  form?.querySelectorAll('[aria-invalid="true"]').forEach(clearFieldValidity);
  announceBaselineError('');
}

// Bind live clearing once: a baseline field's error clears as the keeper edits it and is
// re-validated on blur. Idempotent (guarded inside bindLiveValidityClearing).
export function bindBaselineValidation() {
  const form = document.getElementById('baseline-form');
  if (!form) return;
  bindLiveValidityClearing(form, target => {
    if (!target || typeof target.matches !== 'function' || !target.matches('input, select, textarea')) return null;
    if (target.matches('[data-care-profile-field="species"], [data-care-profile-field="common_name"]')) return null;
    if (target.matches('[data-resident-field="species"]')) return null;
    const schedule = baselineScheduleFieldMessage(target);
    return schedule !== null ? schedule : nativeConstraintMessage(target, baselineFieldLabel(target));
  });
  if (form.dataset.baselineIdentityLiveBound !== 'true') {
    form.dataset.baselineIdentityLiveBound = 'true';
    const updateIdentityValidity = event => {
      const field = event.target;
      if (!field || typeof field.matches !== 'function') return;
      const card = field.closest('.care-profile-card');
      const profileIdentityField = field.matches('[data-care-profile-field="species"], [data-care-profile-field="common_name"]');
      const residentRow = field.closest('.resident-card');
      const residentIdentityField = field.matches('[data-resident-field="species"], [data-resident-field="name"]');
      if (event.type === 'focusout' && card && profileIdentityField) {
        const species = card.querySelector('[data-care-profile-field="species"]');
        const issue = careProfileIssue(card, appState.currentBaseline);
        if (issue) applyFieldValidity(issue.field, issue.message);
        else clearFieldValidity(species);
      } else if (card && profileIdentityField) {
        const species = card.querySelector('[data-care-profile-field="species"]');
        const commonName = card.querySelector('[data-care-profile-field="common_name"]');
        if (normalizedIdentity(species?.value) || normalizedIdentity(commonName?.value)) {
          clearFieldValidity(species);
          if (!form.querySelector('[aria-invalid="true"]')) announceBaselineError('');
        }
      }
      if (event.type === 'focusout' && residentRow && residentIdentityField) {
        const issue = residentSpeciesIssueForRow(residentRow, appState.currentBaseline);
        const species = residentRow.querySelector('[data-resident-field="species"]');
        if (issue) applyFieldValidity(issue.field, issue.message);
        else clearFieldValidity(species);
      } else if (residentRow && residentIdentityField) {
        const species = residentRow.querySelector('[data-resident-field="species"]');
        const issue = residentSpeciesIssueForRow(residentRow, appState.currentBaseline);
        if (!issue) clearFieldValidity(species);
      }
    };
    form.addEventListener('focusout', updateIdentityValidity);
    form.addEventListener('input', updateIdentityValidity);
    form.addEventListener('change', updateIdentityValidity);
  }
}

// Mark a single first-issue subset (schedule-only path), preserving the historical
// "first schedule issue focuses and returns" behavior used by callers and tests.
function reportFirstBaselineIssue(issues, { focus }) {
  if (!issues.length) return { ok: true };
  applyFieldValidity(issues[0].field, issues[0].message);
  announceBaselineError(issues[0].message);
  if (focus) focusBaselineField(issues[0].field);
  return { ok: false, message: issues[0].message };
}

export function validateBaselineFormFields({ focus = false, draftBaseline, currentBaseline } = {}) {
  const form = document.getElementById('baseline-form');
  // Clear stale native-field marks (valid or disabled) without disturbing schedule marks.
  for (const field of form?.querySelectorAll('input, select, textarea') || []) {
    if (baselineScheduleFieldMessage(field) === null && field.getAttribute('aria-invalid') === 'true') {
      clearFieldValidity(field);
    }
  }
  const issues = baselineFieldIssues({ draftBaseline, currentBaseline });
  if (!issues.length) {
    announceBaselineError('');
    return { ok: true };
  }
  issues.forEach(({ field, message }) => applyFieldValidity(field, message));
  announceBaselineError(issues[0].message);
  if (focus) focusBaselineField(issues[0].field);
  return { ok: false, message: issues[0].message };
}

export function validateBaselineScheduleRows({ focus = false } = {}) {
  return reportFirstBaselineIssue(baselineScheduleIssues(), { focus });
}
