// Archived-resident "Legacy profile" modal: an optional factual story plus bounded dated/undated
// keeper-entered highlights for one archived resident. Deliberately a separate modal from the
// shared `#resident-lifecycle-modal` (lifecycle-dialogs.js) -- that modal is a compact single-step
// confirm/submit surface, while this one hosts a persistent editor, a media picker, and a
// multi-step protected export flow that all need to coexist without a submit-and-close pattern.
import { appState } from '../../app-state.js';
import { deferPhotoReturn, showStatusToast } from '../../core/ui-primitives.js';
import { revokePhotoAccess } from '../../core/lightbox-recovery.js';
import * as modalFocus from '../core/modal-focus.js';
import { bindLiveValidityClearing, validateFieldGroup } from '../../core/form-validation.js';
import { normalizedResidentRosterForClient } from './model.js';
import {
  buildLegacyProfilePutBody,
  emptyLegacyProfileDraft,
  generateHighlightId,
  highlightTextMessage,
  legacyProfileDraftsEqual,
  lifecycleDateDisplay,
  normalizeLegacyProfileForClient,
  storyMessage
} from './legacy-profile-model.js';
import { archiveReasonLabel } from './model.js';
import {
  init as initMediaExport,
  loadLegacyProfileMedia,
  registerLegacyProfileContextProvider,
  resetLegacyProfileExportState,
  setupLegacyProfileMediaExportControls
} from './legacy-profile-media-export.js';
import { registerUnloadGuard } from '../../core/unload-guard.js';
import { registerSettingsInvalidationHook } from '../settings/state.js';
import { captureRecordActor, recordWriteReady } from '../evidence/record-actor.js';

let activeCtx = null;

export function init(ctx) {
  activeCtx = ctx;
  initMediaExport(ctx);
  registerLegacyProfileContextProvider(legacyProfileContext);
  registerSettingsInvalidationHook(closeLegacyProfileModal);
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
function apiPathForTerrarium(...args) { return call('apiPathForTerrarium', ...args); }
function lockBodyScroll(...args) { return call('lockBodyScroll', ...args); }
function unlockBodyScroll(...args) { return call('unlockBodyScroll', ...args); }

// Module-local state for the one legacy profile modal instance. Reset fully on every open so a
// stale prior resident's draft/media/export progress can never leak into the next one.
const state = {
  open: false,
  terrariumId: null,
  residentId: null,
  residentName: '',
  contextEpoch: null,
  lifecycle: { arrival: null, departure: null, reason: null },
  profile: null,
  draft: emptyLegacyProfileDraft(),
  savedDraft: emptyLegacyProfileDraft(),
  loadStatus: 'idle',
  saveStatus: 'idle',
  uncertain: false,
  conflict: false,
  dirty: false
};

// Monotonic generation counter guarding every async profile fetch against a slower, now-superseded
// response: closing this resident's modal and opening a different one (or even the same one again)
// before the in-flight request settles must never let that stale response render its private
// story/highlights, or its stale error/loading text, into whatever is open by the time it resolves
// (mirrors the same `requestId`/`myGeneration` pattern used by
// `public/app/features/settings/vision-replay.js`). `loadLegacyProfile()` is the sole function that
// advances it -- every entry point that can populate the profile editor (initial open, the
// conflict-refresh action, and the retry button) all funnel through it, so guarding just this one
// function is sufficient. `closeLegacyProfileModal()` also advances it so a response that resolves
// after the modal is closed (and never reopened) cannot write into the now-hidden DOM either.
let profileGeneration = 0;

// Read-only context for the sibling media/export module -- deliberately narrow (no direct state
// mutation from outside this file) so profile dirty-tracking stays single-owned. Only referenced
// from this file's own init() via registerLegacyProfileContextProvider(), never imported directly.
function legacyProfileContext() {
  return { terrariumId: state.terrariumId, residentId: state.residentId, residentName: state.residentName,
    dirty: state.dirty, revision: state.profile?.revision,
    unsettled: state.saveStatus === 'saving' || state.uncertain || state.conflict || state.loadStatus !== 'loaded' };
}

function modal() { return document.getElementById('legacy-profile-modal'); }
function modalCard() { return modal()?.querySelector('.legacy-profile-modal-card') || null; }

function eligibleFocus(el) {
  return el?.isConnected && el.tabIndex >= 0 && !el.closest('[hidden], [inert], :disabled, [aria-hidden="true"]') &&
    getComputedStyle(el).visibility !== 'hidden' && el.checkVisibility?.() !== false;
}

function focusableInModal() {
  const card = modalCard();
  if (!card) return [];
  return Array.from(card.querySelectorAll(
    'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])'
  )).filter(eligibleFocus);
}

// True while a higher overlay (the shared photo lightbox or the shared confirm/alert dialog) is
// open above this modal. The legacy profile modal must stand down entirely in that state: Escape
// belongs to the top overlay (closing only the lightbox, or resolving only the dialog), and its
// own Tab trap must not steal focus out of the overlay's card. `#legacy-profile-modal` is still
// visible underneath, so without this guard its document-capture keydown handler would run first
// (capture listeners fire before the overlay's own bubble/capture listeners registered later).
function overlayAboveLegacyProfileOpen() {
  const lightbox = document.getElementById('lightbox');
  if (lightbox && !lightbox.hidden) return true;
  const dialog = document.getElementById('system-dialog-modal');
  return !!dialog && !dialog.hidden;
}

function onLegacyProfileModalKeydown(event) {
  const m = modal();
  if (!m || m.hidden) return;
  if (overlayAboveLegacyProfileOpen()) return;
  if (event.key === 'Escape') {
    event.preventDefault();
    void requestCloseLegacyProfileModal();
    return;
  }
  if (event.key !== 'Tab') return;
  const items = focusableInModal();
  if (!items.length) return;
  const isOutside = !m.contains(document.activeElement);
  const target = modalFocus.nextFocusTarget(items, document.activeElement, event.shiftKey, isOutside);
  if (target) {
    event.preventDefault();
    target.focus();
  }
}

let previousFocus = null;

async function requestCloseLegacyProfileModal() {
  const saving = state.saveStatus === 'saving';
  const generation = profileGeneration;
  if (state.dirty || saving) {
    const proceed = await showConfirmDialog({
      title: saving ? 'Close while saving?' : 'Discard unsaved legacy profile changes?',
      message: saving || state.uncertain ? 'The submitted save may have taken effect. Closing discards any later edits. Reopen the profile to check the result.'
        : 'Your story/highlight edits have not been saved. Closing now discards them.',
      icon: '📜',
      confirmLabel: saving ? 'Close profile' : 'Discard changes',
      cancelLabel: 'Keep editing',
      variant: 'danger'
    });
    if (!proceed || generation !== profileGeneration) return;
  }
  closeLegacyProfileModal();
}

export function closeLegacyProfileModal() {
  const m = modal();
  if (!m || m.hidden) return;
  m.hidden = true;
  state.open = false;
  profileGeneration += 1;
  document.removeEventListener('keydown', onLegacyProfileModalKeydown, true);
  unlockBodyScroll('legacy-profile');
  resetLegacyProfileExportState();
  state.draft = emptyLegacyProfileDraft();
  state.savedDraft = emptyLegacyProfileDraft();
  state.profile = null;
  state.terrariumId = state.residentId = state.contextEpoch = null;
  state.residentName = '';
  state.dirty = false;
  state.saveStatus = 'idle';
  state.uncertain = false;
  const story = document.getElementById('legacy-profile-story');
  if (story) story.value = '';
  for (const id of ['legacy-profile-highlights-list', 'legacy-profile-media-list', 'legacy-profile-modal-title', 'legacy-profile-lifecycle-summary']) {
    document.getElementById(id)?.replaceChildren();
  }
  document.getElementById('legacy-profile-saved-copy')?.remove();
  const restore = previousFocus;
  previousFocus = null;
  if (!deferPhotoReturn(m, restore, activeCtx) && !overlayAboveLegacyProfileOpen() && eligibleFocus(restore)) restore.focus({ preventScroll: true });
}

function lifecycleSummaryHtml() {
  const { arrival, departure, reason } = state.lifecycle;
  return `
    <div class="legacy-profile-lifecycle-row">
      <span class="legacy-profile-lifecycle-label">Archive reason</span>
      <span>${escapeHtml(archiveReasonLabel(reason))}</span>
    </div>
    <div class="legacy-profile-lifecycle-row">
      <span class="legacy-profile-lifecycle-label">Arrival</span>
      <span>${escapeHtml(lifecycleDateDisplay(arrival))}</span>
    </div>
    <div class="legacy-profile-lifecycle-row">
      <span class="legacy-profile-lifecycle-label">Departure</span>
      <span>${escapeHtml(lifecycleDateDisplay(departure))}</span>
    </div>
    <p class="section-desc legacy-profile-detached-note">Archived care remains historical reference and is detached from active enclosure targets.</p>`;
}

function renderLifecycleSummary() {
  const el = document.getElementById('legacy-profile-lifecycle-summary');
  if (el) el.innerHTML = lifecycleSummaryHtml();
}

function highlightRowHtml(highlight) {
  const id = escapeAttr(highlight.id);
  return `
    <div class="legacy-profile-highlight-row" data-highlight-id="${id}">
      <div class="form-group">
        <label for="legacy-highlight-date-${id}">Highlight date <span class="legacy-profile-optional-tag">(optional, exact date)</span></label>
        <input type="date" id="legacy-highlight-date-${id}" class="custom-date-input legacy-highlight-date" data-highlight-field="date" value="${escapeAttr(highlight.date || '')}">
      </div>
      <div class="form-group full-width">
        <label for="legacy-highlight-text-${id}">Highlight</label>
        <textarea id="legacy-highlight-text-${id}" class="legacy-highlight-text" data-highlight-field="text" rows="2" placeholder="A factual event or milestone">${escapeHtml(highlight.text || '')}</textarea>
      </div>
      <button type="button" class="btn danger small legacy-highlight-remove" data-highlight-id="${id}" aria-label="Remove this highlight">Remove</button>
    </div>`;
}

function renderHighlightsList() {
  const list = document.getElementById('legacy-profile-highlights-list');
  if (!list) return;
  list.innerHTML = state.draft.highlights.map(highlightRowHtml).join('') ||
    '<p class="section-desc">No highlights yet. Add a factual event or milestone.</p>';
}

function setLegacyProfileStatus(message, variant = 'info') {
  const el = document.getElementById('legacy-profile-status');
  if (!el) return;
  el.textContent = message || '';
  el.hidden = !message;
  el.dataset.variant = variant;
}

function setSaveState(text) {
  const el = document.getElementById('legacy-profile-save-state');
  if (el) el.textContent = text || '';
}

function setDirty(value) {
  state.dirty = state.uncertain || value === true;
  setSaveState(state.dirty ? 'Unsaved changes' : '');
}

// Recomputes dirty from the actual current draft vs the last-saved draft (rather than latching
// `true` on any keystroke), so an edit that is typed and then reverted -- or Add/Remove Highlight
// followed by an equivalent manual edit -- clears the unsaved-changes state honestly.
function recomputeDirty() {
  readEditorIntoDraft();
  setDirty(!legacyProfileDraftsEqual(state.draft, state.savedDraft));
}

function renderEditor() {
  const editor = document.getElementById('legacy-profile-editor');
  if (!editor) return;
  editor.hidden = false;
  const story = document.getElementById('legacy-profile-story');
  if (story) story.value = state.draft.story;
  renderHighlightsList();
  const conflict = document.getElementById('legacy-profile-conflict');
  if (conflict) conflict.hidden = !state.conflict;
}

function readEditorIntoDraft() {
  const story = document.getElementById('legacy-profile-story');
  const rows = Array.from(document.querySelectorAll('#legacy-profile-highlights-list .legacy-profile-highlight-row'));
  const highlights = rows.map(row => ({
    id: row.dataset.highlightId,
    date: row.querySelector('[data-highlight-field="date"]')?.value || null,
    text: row.querySelector('[data-highlight-field="text"]')?.value || ''
  }));
  state.draft = { story: story ? story.value : state.draft.story, highlights };
}

function highlightFieldsForValidation() {
  return Array.from(document.querySelectorAll('#legacy-profile-highlights-list [data-highlight-field="text"]'));
}

// One shared field-group validation (story, then every highlight text field in DOM order) so the
// Redline "mark every invalid field but focus only the first" contract holds across the whole
// editor, not just within one field type. Both call sites below (`validateEditorFields()` and the
// `bindLiveValidityClearing()` resolver in `setupLegacyProfileControls()`) only ever pass the
// story field or a highlight text field, so there is no third case to fall back on here.
function fieldValidationMessage(field) {
  if (field.id === 'legacy-profile-story') return storyMessage(field.value);
  return highlightTextMessage(field.value);
}

function validateEditorFields() {
  readEditorIntoDraft();
  const story = document.getElementById('legacy-profile-story');
  const fields = [story, ...highlightFieldsForValidation()].filter(Boolean);
  return validateFieldGroup(fields, fieldValidationMessage, { focus: true }).ok;
}

function addLegacyHighlight() {
  readEditorIntoDraft();
  let id;
  try {
    id = generateHighlightId();
  } catch (err) {
    showToast(err.message, 'error');
    return;
  }
  state.draft.highlights.push({ id, date: null, text: '' });
  renderHighlightsList();
  recomputeDirty();
  document.querySelector(`[data-highlight-id="${id}"] [data-highlight-field="text"]`)?.focus();
}

function removeLegacyHighlight(highlightId) {
  readEditorIntoDraft();
  state.draft.highlights = state.draft.highlights.filter(item => item.id !== highlightId);
  renderHighlightsList();
  recomputeDirty();
}

// Returns `true` only once a fetched profile both (a) settled without throwing and (b) is still
// the exact generation+terrarium+resident this call was issued for (`stillCurrent()` below) --
// never merely "the fetch resolved". A caller like `refreshAfterConflict()` uses that to tell a
// genuinely-completed, still-relevant load apart from one that only *looks* finished but was
// actually superseded by a newer close/reopen/re-load, or one that settled but failed.
function lostAccess(response) {
  if (response.status !== 401 && response.status !== 403) return false;
  revokePhotoAccess(activeCtx);
  closeLegacyProfileModal();
  showToast('Access to the legacy profile ended. Unsaved text was cleared.', 'error');
  return true;
}

function showSavedCopy() {
  document.getElementById('legacy-profile-saved-copy')?.remove();
  if (!state.dirty) return;
  const details = document.createElement('details');
  details.id = 'legacy-profile-saved-copy';
  const summary = document.createElement('summary');
  summary.textContent = 'Review the current saved version. Saving replaces it with your draft.';
  details.append(summary);
  for (const text of [state.savedDraft.story || 'No saved story.', ...state.savedDraft.highlights.map(row => [row.date, row.text].filter(Boolean).join(' · '))]) {
    const item = document.createElement('p');
    item.textContent = text;
    details.append(item);
  }
  document.getElementById('legacy-profile-conflict')?.after(details);
}

async function loadLegacyProfile() {
  if (state.saveStatus === 'saving') return false;
  const retain = state.dirty;
  const myGeneration = ++profileGeneration;
  const terrariumId = state.terrariumId;
  const residentId = state.residentId;
  // Bound to the exact generation *and* the exact terrarium/resident this call was issued for --
  // either changing is enough to prove a newer open/close has since superseded this response.
  const stillCurrent = () => myGeneration === profileGeneration && state.terrariumId === terrariumId && state.residentId === residentId && state.sameActor();
  state.loadStatus = 'loading';
  setLegacyProfileStatus('Loading legacy profile…', 'info');
  const editor = document.getElementById('legacy-profile-editor');
  if (editor) editor.hidden = true;
  try {
    // The profile endpoint supplies its revision only. Resolve a roster conflict
    // separately without overwriting the shared Settings editor or any of its drafts.
    if (state.epochConflict) {
      const response = await fetch(apiPathForTerrarium('/api/baseline', terrariumId), { cache: 'no-store' });
      if (!stillCurrent() || lostAccess(response)) return false;
      const body = await response.json();
      if (!stillCurrent()) return false;
      const baseline = body.data || body;
      if (!response.ok || !baseline.context_epoch || !baseline.residents?.some(row => row.id === residentId && row.active === false)) {
        throw new Error('The archived resident could not be verified. Your draft is kept.');
      }
      state.contextEpoch = baseline.context_epoch;
    }
    const resp = await fetch(apiPathForTerrarium(`/api/residents/${encodeURIComponent(residentId)}/profile`, terrariumId));
    if (!stillCurrent() || lostAccess(resp)) return false;
    const data = await resp.json().catch(() => ({}));
    if (!stillCurrent()) return false;
    if (!resp.ok) throw new Error(data.error || 'Failed to load legacy profile.');
    if (!Object.hasOwn(data, 'profile')) throw new Error('Profile unavailable. Retry to check the saved version.');
    state.profile = data.profile || null;
    state.uncertain = false;
    if (!retain) state.draft = normalizeLegacyProfileForClient(state.profile);
    state.savedDraft = normalizeLegacyProfileForClient(state.profile);
    state.loadStatus = 'loaded';
    state.conflict = false;
    state.epochConflict = false;
    setLegacyProfileStatus('');
    setDirty(!legacyProfileDraftsEqual(state.draft, state.savedDraft));
    if (!state.dirty && !state.profile) setSaveState('No legacy profile saved yet.');
    renderEditor();
    showSavedCopy();
    return true;
  } catch (err) {
    if (!stillCurrent()) return false;
    state.loadStatus = 'error';
    if (retain && editor) editor.hidden = false;
    setLegacyProfileStatus(`${err.message} `, 'error');
    const status = document.getElementById('legacy-profile-status');
    if (status) {
      status.innerHTML = `${escapeHtml(err.message)} <button type="button" class="btn secondary small" id="btn-legacy-profile-retry">Retry</button>`;
    }
    return false;
  }
}

// A conflict-refresh must only ever announce "refreshed with the current saved version" once the
// load it triggered both actually succeeded and is still the exact resident/terrarium/generation on
// screen when it settles -- never after this exact modal instance was closed (and possibly
// reopened, for the same or a different resident) while the refresh's own fetch was still in
// flight. `loadLegacyProfile()`'s own `stillCurrent()`/`renderEditor()` already guarantee the DOM
// itself never regresses to stale content in that race; this only guards the toast on top.
async function refreshAfterConflict() {
  if (await loadLegacyProfile()) {
    showToast('Legacy profile refreshed with the current saved version.', 'info');
  }
}

async function saveLegacyProfile() {
  if (state.saveStatus === 'saving' || state.loadStatus !== 'loaded' || state.conflict || !state.sameActor() || !recordWriteReady(activeCtx)) return;
  if (!validateEditorFields()) return;
  // Captured synchronously, before the PUT's first `await`, so a slow save for resident A that is
  // still in flight when B's modal opens can never re-enable/relabel B's Save button once it
  // finally settles. `profileGeneration` alone is sufficient here (not also terrarium/resident,
  // unlike `loadLegacyProfile()`'s belt-and-suspenders check): every path that changes
  // `state.terrariumId`/`state.residentId` is `openLegacyProfileModal()`, which always advances
  // `profileGeneration` (via its own `loadLegacyProfile()` call) in the same synchronous turn
  // before any further `await` runs anywhere else.
  const myGeneration = profileGeneration;
  const stillCurrent = () => myGeneration === profileGeneration && state.sameActor();
  const submitted = state.draft;
  state.saveStatus = 'saving';
  const terrariumId = state.terrariumId;
  const residentId = state.residentId;
  const button = document.getElementById('btn-save-legacy-profile');
  const originalText = button?.textContent;
  if (button) {
    button.disabled = true;
    button.textContent = 'Saving…';
  }
  setSaveState('Saving…');
  let unconfirmed = false;
  try {
    const body = buildLegacyProfilePutBody({
      contextEpoch: state.contextEpoch,
      expectedRevision: state.profile?.revision ?? null,
      story: state.draft.story,
      highlights: state.draft.highlights
    });
    unconfirmed = true;
    const resp = await fetch(apiPathForTerrarium(`/api/residents/${encodeURIComponent(residentId)}/profile`, terrariumId), {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    });
    if (!stillCurrent() || lostAccess(resp)) return;
    const data = await resp.json().catch(() => ({}));
    if (!stillCurrent()) return;
    if (!resp.ok) {
      unconfirmed = resp.status >= 500;
      if (data.code === 'PROFILE_EPOCH_CONFLICT' || data.code === 'PROFILE_REVISION_CONFLICT') {
        state.conflict = true;
        state.epochConflict = data.code === 'PROFILE_EPOCH_CONFLICT';
        const conflict = document.getElementById('legacy-profile-conflict');
        if (conflict) conflict.hidden = false;
        setSaveState('Save blocked: this profile changed elsewhere.');
        return;
      }
      throw new Error(data.error || 'Failed to save legacy profile.');
    }
    if (!data.profile?.revision || data.profile.resident_id !== residentId || data.profile.terrarium_id !== terrariumId) {
      throw new Error('Save status unknown. Your draft is kept.');
    }
    unconfirmed = false;
    state.uncertain = false;
    state.profile = data.profile;
    const newer = !legacyProfileDraftsEqual(state.draft, submitted);
    if (!newer) state.draft = normalizeLegacyProfileForClient(state.profile);
    state.savedDraft = normalizeLegacyProfileForClient(state.profile);
    state.conflict = false;
    setDirty(!legacyProfileDraftsEqual(state.draft, state.savedDraft));
    document.getElementById('legacy-profile-saved-copy')?.remove();
    if (!newer) renderEditor();
    if (state.dirty) showToast('Earlier story saved. New edits are still unsaved.', 'success');
    else showStatusToast(dep('showToast') || action('showToast'), document.getElementById('legacy-profile-save-state'),
      'Legacy profile saved.', 'success', () => setSaveState('Saved.'));
  } catch (err) {
    if (!stillCurrent()) return;
    if (unconfirmed) state.uncertain = true;
    setDirty(state.dirty);
    showToast(err.message, 'error');
  } finally {
    if (stillCurrent()) state.saveStatus = 'idle';
    if (stillCurrent() && button) {
      button.disabled = false;
      button.textContent = originalText || 'Save legacy profile';
    }
  }
}

export async function openLegacyProfileModal(residentId) {
  const baseline = appState.currentBaseline || {};
  const { archived } = normalizedResidentRosterForClient(baseline);
  const resident = archived.find(item => item.id === residentId);
  if (!resident) return;
  const m = modal();
  if (!m) return;

  previousFocus = document.activeElement;
  state.open = true;
  state.sameActor = captureRecordActor(activeCtx);
  state.saveStatus = 'idle';
  state.uncertain = false;
  state.epochConflict = false;
  state.terrariumId = appState.activeTerrarium;
  state.residentId = residentId;
  state.residentName = resident.name || resident.species || 'this resident';
  state.contextEpoch = typeof baseline.context_epoch === 'string' ? baseline.context_epoch : null;
  state.lifecycle = { arrival: resident.arrival_date, departure: resident.departure_date, reason: resident.archive_reason };
  state.profile = null;
  state.draft = emptyLegacyProfileDraft();
  state.savedDraft = emptyLegacyProfileDraft();
  state.conflict = false;
  setDirty(false);
  resetLegacyProfileExportState();
  // A prior resident's in-flight save is now guaranteed to discard its own `finally` button reset
  // (its captured generation/terrarium/resident no longer match), so this open must set the Save
  // button's own baseline state itself rather than depend on that stale save ever settling.
  const saveButton = document.getElementById('btn-save-legacy-profile');
  if (saveButton) {
    saveButton.disabled = false;
    saveButton.textContent = 'Save legacy profile';
  }

  const title = document.getElementById('legacy-profile-modal-title');
  if (title) title.textContent = `Legacy profile \u2014 ${state.residentName}`;
  renderLifecycleSummary();
  const editor = document.getElementById('legacy-profile-editor');
  if (editor) editor.hidden = true;

  m.hidden = false;
  lockBodyScroll('legacy-profile');
  document.addEventListener('keydown', onLegacyProfileModalKeydown, true);
  setTimeout(() => { if (!m.hidden && !overlayAboveLegacyProfileOpen()) focusableInModal()[0]?.focus(); }, 0);

  await Promise.all([loadLegacyProfile(), loadLegacyProfileMedia()]);
}

export function setupLegacyProfileControls() {
  const modalEl = modal();
  if (!modalEl || modalEl.dataset.ready === 'true') return;
  modalEl.dataset.ready = 'true';
  document.getElementById('legacy-profile-modal-close')?.addEventListener('click', requestCloseLegacyProfileModal);
  modalEl.addEventListener('click', event => {
    if (event.target === modalEl) requestCloseLegacyProfileModal();
  });
  document.getElementById('btn-add-legacy-highlight')?.addEventListener('click', addLegacyHighlight);
  document.getElementById('btn-save-legacy-profile')?.addEventListener('click', saveLegacyProfile);
  document.getElementById('btn-legacy-profile-refresh')?.addEventListener('click', refreshAfterConflict);

  const body = document.getElementById('legacy-profile-modal-body');
  if (body) {
    body.addEventListener('click', event => {
      const removeBtn = event.target.closest('.legacy-highlight-remove');
      if (removeBtn) removeLegacyHighlight(removeBtn.dataset.highlightId);
      if (event.target.id === 'btn-legacy-profile-retry') loadLegacyProfile();
    });
    body.addEventListener('input', event => {
      if (event.target.id === 'legacy-profile-story' || event.target.dataset.highlightField) recomputeDirty();
    });
    body.addEventListener('change', event => {
      if (event.target.dataset.highlightField === 'date') recomputeDirty();
    });
    bindLiveValidityClearing(body, target => {
      if (target.id === 'legacy-profile-story' || target.dataset.highlightField === 'text') return fieldValidationMessage(target);
      return null;
    });
  }
  setupLegacyProfileMediaExportControls();

  registerUnloadGuard('legacy-profile', () => Boolean(state.open && (state.dirty || state.saveStatus === 'saving')));
}
