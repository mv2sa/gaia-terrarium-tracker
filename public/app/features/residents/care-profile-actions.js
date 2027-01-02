import { escapeHtml, escapeAttr } from '../../domain/html-escape.js';
import { loadedRevision, hasCollapsedLighting, revisionHeader } from '../settings/baseline-patch.js';
import {
  isSettingsFormDirty, hasPendingSettingsWrite, beginSettingsWrite, finishSettingsWrite,
  captureSettingsContext, settingsContextIsCurrent, markSettingsFormClean, snapshotFormFields, lockBaselineForm, loadedBaselineForms
} from '../settings/state.js';

export function profileResidents(baseline, profileId) {
  const residents = [...(baseline.residents || [])];
  if (baseline.resident?.id && !residents.some(resident => resident.id === baseline.resident.id)) residents.push(baseline.resident);
  return residents.filter(resident => resident.care_profile_id === profileId);
}

export function profileUsageMarkup(baseline, profile, saved) {
  if (!saved) return '<p class="section-desc">Unsaved profile. Save your care and setup edits before managing this profile.</p>';
  const residents = profileResidents(baseline, profile.id);
  const label = profile.common_name || profile.species || profile.id;
  const assignments = residents.map(resident => `
    <li><span>${escapeHtml(resident.name || resident.id)} <span class="care-profile-resident-state">· ${resident.active === false ? 'Retired' : 'Active'}</span></span>
      <button type="button" class="btn secondary small" data-care-profile-action="detach" data-resident-id="${escapeAttr(resident.id)}" aria-label="Detach ${escapeAttr(label)} from ${escapeAttr(resident.name || resident.id)}">Detach profile</button>
    </li>`).join('');
  return `<div class="care-profile-usage">
    <p>${residents.length ? 'Assigned residents (saved)' : 'Unused saved profile'}</p>
    ${residents.length ? `<ul>${assignments}</ul><p class="section-desc">Detach only the selected resident. The shared profile stays available.</p>`
      : `<p class="section-desc">Not assigned to any active or retired resident.</p><button type="button" class="btn danger small" data-care-profile-action="delete" aria-label="Delete care profile ${escapeAttr(label)}">Delete care profile</button>`}
    <div class="care-profile-action-status" aria-live="polite"></div>
  </div>`;
}

function message(card, text, reload = false) {
  const status = card.querySelector('.care-profile-action-status');
  if (status) status.innerHTML = `<p role="alert">${escapeHtml(text)}</p>${reload ? '<button type="button" class="btn secondary small" data-care-profile-action="refresh">Reload saved profiles</button>' : ''}`;
}

function ready(ctx, card, refresh) {
  if (card.closest('[inert]') || ctx.deps.document.getElementById('baseline-form')?.hasAttribute('inert')) return false;
  if (!refresh && isSettingsFormDirty('enclosureBaseline')) {
    const reloadRequired = ctx.state.baselineFormTerrarium !== ctx.state.activeTerrarium;
    message(card, reloadRequired
      ? 'Your unsaved care and setup edits are unchanged. Reload saved profiles to review a discard-and-reload confirmation before continuing.'
      : 'Save your care and setup edits before detaching or deleting profiles. Your draft is unchanged.', reloadRequired);
    return false;
  }
  const state = ctx.state;
  if (!state.activeTerrarium || card.closest('#care-profiles').dataset.terrarium !== state.activeTerrarium || !state.currentBaseline || hasPendingSettingsWrite(state.activeTerrarium)) {
    message(card, 'Wait for the enclosure settings to finish loading or saving, then try again.');
    return false;
  }
  if (!refresh && (state.baselineFormTerrarium !== state.activeTerrarium || card.closest('#care-profiles').dataset.reloadRequired === 'true')) {
    message(card, 'Reload saved profiles and review the latest assignments before making another change.', true);
    return false;
  }
  return true;
}

function errorCopy(response, result) {
  if (result.code === 'CARE_PROFILE_IDENTITY_CONFLICT') return 'Nothing changed. Ask the Owner to check the saved resident and profile IDs.';
  if (result.code === 'CARE_PROFILE_GUIDANCE_CONFLICT') return 'The profile and the enclosure have different guidance. Review both care sheets before detaching.';
  if (result.code === 'CARE_PROFILE_IN_USE') return 'This profile is assigned to an active or retired resident. Reload saved profiles to review its assignments.';
  if (response.status === 401 || response.status === 403) return 'Your session or permissions do not allow this change. Sign in with the required access and try again.';
  if (response.status === 409) return 'These settings changed elsewhere. Reload saved profiles and review the latest assignments before trying again.';
  return 'The change could not be completed. Reload saved profiles before trying again.';
}

const baselineDraft = ctx => JSON.stringify(snapshotFormFields(ctx.deps.document.getElementById('baseline-form')));

async function reloadProfiles(ctx, request, profileId, discardDraft) {
  const response = await ctx.deps.fetch(ctx.deps.apiPathForTerrarium('/api/baseline', request.terrarium));
  if (!response.ok) throw new Error('Reload failed');
  const body = await response.json();
  if (!settingsContextIsCurrent(request)) return;
  const baseline = Object.hasOwn(body, 'outcome') ? body.data : body;
  const revision = loadedRevision(response, baseline);
  const draftChanged = discardDraft === undefined ? isSettingsFormDirty('enclosureBaseline') : baselineDraft(ctx) !== discardDraft;
  if (!revision || !Array.isArray(baseline?.care_profiles) || draftChanged) throw new Error('Baseline unavailable or draft changed');
  ctx.state.currentBaseline = baseline;
  ctx.state.baselineFormTerrarium = request.terrarium;
  ctx.actions.populateBaselineForm(baseline, revision, Object.hasOwn(body, 'outcome'), hasCollapsedLighting(response));
  markSettingsFormClean('enclosureBaseline');
  const cards = [...ctx.deps.document.querySelectorAll('#care-profiles .care-profile-card')];
  const target = cards.find(item => item.dataset.careProfileId === profileId)?.querySelector('h4') || ctx.deps.document.getElementById('btn-add-care-profile');
  return target;
}

// Navigation can invalidate A, skip its loads while a write is pending, then return to A.
// Never apply that old response: release the write first and start fresh scoped reads instead.
async function reloadReturnedEnclosure(ctx, terrarium) {
  if (ctx.state.activeTerrarium !== terrarium || hasPendingSettingsWrite(terrarium)) return;
  const request = captureSettingsContext(['terrarium']);
  const unlock = lockBaselineForm(ctx.deps.document.getElementById('baseline-form'));
  try {
    if (ctx.state.currentConfigTerrarium !== terrarium && !isSettingsFormDirty('systemEngine')) await ctx.actions.fetchConfig();
    if (!settingsContextIsCurrent(request) || hasPendingSettingsWrite(terrarium)) return;
    if (ctx.state.baselineFormTerrarium !== terrarium && !isSettingsFormDirty('enclosureBaseline')) await ctx.actions.loadBaseline();
  } finally { unlock(); }
}

async function recoverProfiles(ctx, card, captured) {
  let discardDraft;
  if (isSettingsFormDirty('enclosureBaseline')) {
    discardDraft = baselineDraft(ctx);
    const confirmed = await ctx.deps.showConfirmDialog({
      title: 'Discard unsaved care and setup changes?',
      message: 'Reloading saved profiles replaces your unsaved care and setup changes in this enclosure with the latest saved settings. Cancel keeps your draft. No additional profile will be detached or deleted.',
      confirmLabel: 'Discard changes and reload', cancelLabel: 'Keep editing', variant: 'danger'
    });
    if (!confirmed || !settingsContextIsCurrent(captured) || baselineDraft(ctx) !== discardDraft) return;
  }
  if (!settingsContextIsCurrent(captured) || !ready(ctx, card, true)) return;
  return performAction(ctx, card, captured, 'refresh', { discardDraft });
}

async function performAction(ctx, card, captured, action, { endpoint, body, headers, discardDraft }) {
  beginSettingsWrite(captured.terrarium);
  const request = captureSettingsContext(['terrarium']);
  const form = ctx.deps.document.getElementById('baseline-form');
  const unlock = lockBaselineForm(form);
  card.setAttribute('aria-busy', 'true');
  let committed = false;
  let focusTarget;
  try {
    if (action !== 'refresh') {
      const response = await ctx.deps.fetch(ctx.deps.apiPathForTerrarium(endpoint, captured.terrarium), {
        method: 'DELETE', headers, body: JSON.stringify(body)
      });
      const result = await response.json().catch(() => ({}));
      if (!settingsContextIsCurrent(request)) return;
      if (!response.ok || result.ok !== true) throw Object.assign(new Error(errorCopy(response, result)), { displayable: true });
      committed = true;
    }
    focusTarget = await reloadProfiles(ctx, request, card.dataset.careProfileId, discardDraft);
    if (settingsContextIsCurrent(request)) {
      card.closest('#care-profiles')?.removeAttribute('data-reload-required');
      ctx.actions.showToast(action === 'delete' ? 'Unused care profile deleted.' : action === 'detach' ? 'Resident detached. The care profile was kept.' : 'Saved care profiles reloaded.', 'success');
    }
  } catch (error) {
    if (settingsContextIsCurrent(request)) {
      // Block baseline saves too: an uncertain result must not re-save a removed assignment.
      ctx.state.baselineFormTerrarium = null;
      card.closest('#care-profiles').dataset.reloadRequired = 'true';
      // Adding a card rebuilds the whole list, including the only reload action.
      // A successful canonical render re-enables Add in updateCareProfileControls.
      const add = ctx.deps.document.getElementById('btn-add-care-profile');
      if (add) {
        delete add.dataset.hydraPanelDisabled;
        add.disabled = true;
      }
      const text = committed ? 'The change was saved, but profiles could not be reloaded. Reload before making another change.'
        : action === 'refresh' ? 'Saved profiles could not be reloaded. Try again.'
          : error.displayable ? error.message
            : 'The result could not be confirmed. Reload saved profiles before trying again.';
      message(card, text, true);
    }
  } finally {
    unlock();
    if (settingsContextIsCurrent(request)) {
      card.removeAttribute('aria-busy');
      if (focusTarget) { focusTarget.tabIndex = -1; focusTarget.focus({ preventScroll: true }); }
    }
    finishSettingsWrite(captured.terrarium);
    if (!settingsContextIsCurrent(request)) await reloadReturnedEnclosure(ctx, captured.terrarium);
  }
}

export async function runCareProfileAction(ctx, button) {
  const card = button.closest('.care-profile-card');
  const action = button.dataset.careProfileAction;
  if (!card || !ready(ctx, card, action === 'refresh')) return;
  const captured = captureSettingsContext(['terrarium']);
  const profileId = card.dataset.careProfileId;
  const baseline = ctx.state.currentBaseline;
  if (action === 'refresh') return recoverProfiles(ctx, card, captured);
  const profile = baseline.care_profiles?.find(item => item.id === profileId);
  if (!profile) { message(card, 'Save this new care profile before managing it.'); return; }
  const residents = profileResidents(baseline, profileId);
  const resident = residents.find(item => item.id === button.dataset.residentId);
  if (action === 'delete' && residents.length) { message(card, 'This profile is still assigned. Detach its active and retired residents before deleting it.', true); return; }
  if (action !== 'delete' && (action !== 'detach' || !resident)) { message(card, 'That assignment changed. Reload the saved profiles before continuing.', true); return; }
  const label = profile.common_name || profile.species || profile.id;
  const headers = { 'Content-Type': 'application/json' };
  if (!baseline.context_epoch) {
    const loaded = loadedBaselineForms.get(ctx.deps.document.getElementById('baseline-form'));
    if (!loaded?.revision || loaded.saved !== baseline || loaded.terrarium !== captured.terrarium) {
      message(card, 'Reload saved profiles to verify this assignment before making changes.', true);
      return;
    }
    headers[revisionHeader] = loaded.revision;
  }
  const body = { confirmed: true, ...(action === 'detach' ? { profile_id: profileId } : {}), ...(baseline.context_epoch ? { context_epoch: baseline.context_epoch } : {}) };
  const endpoint = action === 'delete' ? `/api/care-profiles/${encodeURIComponent(profileId)}` : `/api/residents/${encodeURIComponent(resident.id)}/care-profile`;
  const confirmed = await ctx.deps.showConfirmDialog({
    title: action === 'delete' ? `Delete care profile “${label}”?` : `Detach “${label}” from ${resident.name || resident.id}?`,
    message: action === 'delete'
      ? 'Only this unused saved care profile will be deleted. Residents, history, notes and photos are not deleted.'
      : `This removes only ${resident.name || resident.id}’s assignment${resident.active === false ? ' (retired resident)' : ''}. The care profile and every other resident’s assignment are kept. History, notes and photos are unchanged.`,
    confirmLabel: action === 'delete' ? 'Delete care profile' : 'Detach profile', cancelLabel: 'Cancel', variant: 'danger'
  });
  if (!confirmed || !settingsContextIsCurrent(captured) || ctx.state.currentBaseline !== baseline || !ready(ctx, card, false)) return;
  return performAction(ctx, card, captured, action, { endpoint, body, headers });
}

export function bindCareProfileActions(ctx, container) {
  if (container.dataset.profileActionsBound) return;
  container.dataset.profileActionsBound = 'true';
  container.addEventListener('click', event => {
    const button = event.target.closest('[data-care-profile-action]');
    if (button) void runCareProfileAction(ctx, button);
  });
}
