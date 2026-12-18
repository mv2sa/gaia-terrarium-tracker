/* v8 ignore start -- Resident lifecycle dialog DOM orchestration extracted from public/app.js;
   covered by focused Vitest coverage plus smoke/browser journeys. */
// Evergreen EV-01B: one shared modal (`#resident-lifecycle-modal`) hosts four operation-specific
// bodies (archive/reactivate/create/succession) instead of four separate modals, so there is one
// focus-trap/keyboard/backdrop implementation to keep correct (mirrors the onboarding wizard's
// own hand-rolled trap in `public/app/features/onboarding/index.js`, which this deliberately
// copies rather than reaching into `components.js`'s shared system-dialog singleton -- that
// dialog is a plain confirm/alert surface and was never designed to host structured form fields).
import { appState } from '../../app-state.js';
import { releaseFieldDrafts } from '../../core/idle-return.js';
import * as modalFocus from '../core/modal-focus.js';
import {
  LIFECYCLE_ARCHIVE_REASONS,
  MAX_ACTIVE_RESIDENTS,
  normalizedResidentRosterForClient,
  uniqueResidentId
} from './model.js';
import * as lifecycle from './lifecycle.js';

let activeCtx = null;
let isSubmitting = false;

export function init(ctx) {
  activeCtx = ctx;
  isSubmitting = false;
  lifecycle.init(ctx);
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
function renderResidentRoster(...args) { return call('renderResidentRoster', ...args); }
function updateCareSheetLabels(...args) { return call('updateCareSheetLabels', ...args); }
function lockBodyScroll(...args) { return call('lockBodyScroll', ...args); }
function unlockBodyScroll(...args) { return call('unlockBodyScroll', ...args); }
function markSettingsFormClean(...args) { return call('markSettingsFormClean', ...args); }
function confirmDiscardSettingsChanges(...args) { return call('confirmDiscardSettingsChanges', ...args); }

// Finding 7 (Evergreen EV-01B): a successful lifecycle mutation re-renders the whole
// `#resident-roster` DOM from the server's fresh authority (`applyLifecycleSuccess` below) and
// then re-snapshots the *entire* Enclosure Baseline Settings dirty tracker as clean against that
// render, because lifecycle mutations and the ordinary baseline save share one tracked
// container/save button (`#baseline-form` / `enclosureBaseline`) even though lifecycle mutations
// themselves only ever change resident/occupancy topology server-side. Left alone, an unsaved
// keeper edit anywhere in that shared container -- a resident's health/care/profile fields, a
// care profile, or an unrelated environmental/bioactive-inventory field -- would be silently
// absorbed into the fresh "clean" baseline (or discarded outright by the roster re-render) the
// instant a keeper opened one of these dialogs and it succeeded, with no warning ever shown.
//
// Every dialog below gates on this *before* it opens (and therefore before any lifecycle request
// is ever sent), reusing the exact same "Discard unsaved Settings changes?" confirmation every
// other cross-cutting Settings action already uses. When nothing is dirty this resolves
// immediately with no prompt; when something is dirty, the keeper must explicitly save it first
// (Cancel here) or explicitly consent to discard it (Confirm) -- it is never silent.
//
// ora-35 finding 6: `confirmDiscardSettingsChanges()` defaults to resetting the dirty tracker the
// instant the keeper confirms, before anything has actually happened -- but confirming here only
// means "I accept this will eventually replace the roster"; it is not itself a save. If the
// keeper then cancels the lifecycle dialog, or the request fails/is left unsent, the roster DOM
// is completely untouched and still holds the exact same unsaved edit, so the tracker must still
// treat it as dirty. Passing `resetOnConfirm: false` keeps the tracker reporting the true,
// unaltered DOM state through that entire in-between window; the *only* place that ever actually
// clears `enclosureBaseline` is `applyLifecycleSuccess()` below, once the roster has genuinely
// been replaced by a committed server response (including the postcommit-after-reported-error
// branch in `handleLifecycleError()`, which is a real, applied success).
async function confirmProceedWithUnsavedBaseline(reason) {
  const proceed = await confirmDiscardSettingsChanges({ reason, dirtyKeys: ['enclosureBaseline'], resetOnConfirm: false });
  return proceed === true;
}

let previousFocus = null;
// Guards the deferred initial-focus `setTimeout` below against firing after a later open/close
// has already moved on (e.g. a fast submit resolves before the next tick): the scheduled callback
// only acts if this token still matches, so a stale callback from an earlier open can never steal
// focus back into a modal a later interaction has already closed or reopened.
let openGeneration = 0;

function modal() { return document.getElementById('resident-lifecycle-modal'); }
function modalCard() { return modal()?.querySelector('.lifecycle-modal-card') || null; }
function bodyEl() { return document.getElementById('resident-lifecycle-modal-body'); }
function errorEl() { return document.getElementById('resident-lifecycle-modal-error'); }
function submitBtn() { return document.getElementById('resident-lifecycle-modal-submit'); }
function cancelBtn() { return document.getElementById('resident-lifecycle-modal-cancel'); }
function closeBtn() { return document.getElementById('resident-lifecycle-modal-close'); }
function titleEl() { return document.getElementById('resident-lifecycle-modal-title'); }

// A sane UI ceiling for the date pickers below (the server is the exact civil-day/timezone
// authority -- see `lib/resident-lifecycle.js` -- this only keeps the calendar picker from
// inviting an obviously-future date before the request is even sent).
function todayInputValue() {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
}

function dateToggleGroupHtml({ idPrefix, nowLabel, dateLabel }) {
  return `
    <div class="form-group">
      <label class="settings-check-row">
        <input type="checkbox" id="${idPrefix}-now" checked>
        <span>${escapeHtml(nowLabel)}</span>
      </label>
      <div id="${idPrefix}-date-group" hidden>
        <label for="${idPrefix}-date">${escapeHtml(dateLabel)}</label>
        <input type="date" id="${idPrefix}-date" class="custom-date-input" max="${todayInputValue()}">
      </div>
    </div>`;
}

function wireDateToggle(idPrefix) {
  const now = document.getElementById(`${idPrefix}-now`);
  const group = document.getElementById(`${idPrefix}-date-group`);
  if (!now || !group) return;
  now.addEventListener('change', () => { group.hidden = now.checked; });
}

function dateToggleValue(idPrefix) {
  const now = document.getElementById(`${idPrefix}-now`);
  if (!now || now.checked) return null;
  return document.getElementById(`${idPrefix}-date`)?.value || null;
}

function reasonSelectHtml(id) {
  return `
    <div class="form-group">
      <label for="${id}">Reason</label>
      <select id="${id}" class="custom-select">
        <option value="">Choose a reason</option>
        ${LIFECYCLE_ARCHIVE_REASONS.map(r => `<option value="${r.value}">${escapeHtml(r.label)}</option>`).join('')}
      </select>
    </div>`;
}

function setModalError(message) {
  const el = errorEl();
  if (!el) return;
  el.textContent = message || '';
  el.hidden = !message;
}

function setSubmitting(value) {
  isSubmitting = !!value;
  const submit = submitBtn();
  if (submit) submit.disabled = isSubmitting;
  const cancel = cancelBtn();
  if (cancel) cancel.disabled = isSubmitting;
  const close = closeBtn();
  if (close) close.disabled = isSubmitting;
}

function focusableInModal() {
  const card = modalCard();
  if (!card) return [];
  return Array.from(card.querySelectorAll(
    'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [href], [tabindex]:not([tabindex="-1"])'
  ));
}

function onLifecycleModalKeydown(event) {
  const m = modal();
  if (!m || m.hidden) return;
  if (event.key === 'Escape') {
    event.preventDefault();
    if (isSubmitting) return;
    closeLifecycleModal();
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

export function closeLifecycleModal() {
  if (isSubmitting) return;
  const m = modal();
  if (!m || m.hidden) return;
  releaseFieldDrafts(bodyEl(), { owner: 'residents' });
  m.hidden = true;
  document.removeEventListener('keydown', onLifecycleModalKeydown, true);
  unlockBodyScroll('resident-lifecycle');
  setModalError('');
  const restore = previousFocus;
  previousFocus = null;
  // A successful archive/succession removes its own trigger button from the roster (the resident
  // it belonged to is no longer active), so the element that opened the dialog may no longer be
  // in the document by the time it closes. Fall back to the always-present Add Resident control
  // near the roster rather than silently leaving focus wherever the browser last left it.
  if (restore && typeof restore.focus === 'function' && restore.isConnected) restore.focus();
  else document.getElementById('btn-add-resident')?.focus();
}

function openLifecycleModal({ title, bodyHtml, submitLabel, onSubmit }) {
  if (isSubmitting) return;
  const m = modal();
  if (!m) return;
  releaseFieldDrafts(bodyEl(), { owner: 'residents' });
  previousFocus = document.activeElement;
  if (titleEl()) titleEl().textContent = title;
  if (bodyEl()) bodyEl().innerHTML = bodyHtml;
  setModalError('');
  setSubmitting(false);
  const btn = submitBtn();
  if (btn) {
    btn.textContent = submitLabel;
    btn.onclick = () => { onSubmit(); };
  }
  m.hidden = false;
  lockBodyScroll('resident-lifecycle');
  document.addEventListener('keydown', onLifecycleModalKeydown, true);
  // Guard against a fast submit/close resolving before this fires: focusing back into a modal
  // that has already closed (or been reopened for a different action) would silently steal focus
  // from wherever the later interaction already (correctly) placed it.
  const generation = ++openGeneration;
  setTimeout(() => { if (!m.hidden && generation === openGeneration) focusableInModal()[0]?.focus(); }, 0);
}

// Applies a successful (or exact-postcommit) lifecycle response and refreshes every roster-derived
// display without touching unrelated, still-editable Settings sections. `renderResidentRoster()`
// already calls `updateSightingDetectionCapability()` itself as its last step, so this does not
// duplicate that call.
//
// Every caller of this function is reached only through a dialog `open*` function that has already
// awaited `confirmProceedWithUnsavedBaseline()` -- so the keeper has either had nothing unsaved in
// Enclosure Baseline Settings, or explicitly agreed it could eventually be replaced. That consent
// does not itself clear the tracker (ora-35 finding 6: `resetOnConfirm: false`) -- it stays dirty
// through cancellation or a failed request, exactly reflecting the still-unsaved, untouched DOM.
// This is the one and only place `enclosureBaseline` actually gets marked clean, and only because
// the roster DOM immediately above has just been genuinely replaced by a committed server
// response -- never a moment earlier, and never as a side effect of the keeper merely agreeing to
// proceed.
function applyLifecycleSuccess(result) {
  const previousRevision = appState.currentBaseline?.context_epoch;
  lifecycle.applyLifecycleAuthority(result.authority);
  renderResidentRoster(appState.currentBaseline);
  call('acceptCommittedRoster', previousRevision, appState.currentBaseline);
  updateCareSheetLabels();
  // The lifecycle mutation is already durably committed server-side -- re-snapshot the ordinary
  // Enclosure Baseline dirty-tracker against the freshly rendered roster DOM so the keeper never
  // sees a false "unsaved changes" prompt (or gets blocked switching subpages) for a change that
  // is already saved.
  markSettingsFormClean('enclosureBaseline');
}

// The durability contract guarantees `committed: true` means the JSON was already replaced (see
// `.slim/deepwork/evergreen-ev01b.md` "Authoritative commit and derived repair") -- this must apply
// the exact returned authority rather than tell the keeper the change failed and let them retry
// into a duplicate operation-id conflict.
function handleLifecycleError(err) {
  if (err?.committed && err.response?.authority) {
    applyLifecycleSuccess(err.response);
    showToast('Saved. Some background bookkeeping is still catching up; try again if something looks off.', 'info');
    setSubmitting(false);
    closeLifecycleModal();
    return;
  }
  setModalError(err?.message || 'Could not save that change. Try again.');
}

export async function openCreateResidentDialog() {
  const { active, primaryId } = normalizedResidentRosterForClient(appState.currentBaseline);
  if (active.length >= MAX_ACTIVE_RESIDENTS) {
    showToast(`You can add up to ${MAX_ACTIVE_RESIDENTS} active residents.`, 'info');
    return;
  }
  if (!(await confirmProceedWithUnsavedBaseline('add a resident'))) return;
  const hasCurrentPrimary = !!primaryId;
  const html = `
    <p>Add a new active resident to this enclosure.</p>
    <div class="form-grid">
      <div class="form-group">
        <label for="lifecycle-create-name">Name</label>
        <input type="text" id="lifecycle-create-name" placeholder="e.g. Resident name">
      </div>
      <div class="form-group">
        <label for="lifecycle-create-species">Species</label>
        <input type="text" id="lifecycle-create-species" placeholder="e.g. Species" required>
      </div>
    </div>
    ${dateToggleGroupHtml({ idPrefix: 'lifecycle-create', nowLabel: 'Arriving now', dateLabel: 'Arrival date' })}
    ${hasCurrentPrimary
      ? '<label class="settings-check-row"><input type="checkbox" id="lifecycle-create-primary"><span>Make this the primary resident</span></label>'
      : '<p class="section-desc">This will be the primary resident.</p>'}
  `;
  openLifecycleModal({ title: 'Add resident', bodyHtml: html, submitLabel: 'Add resident', onSubmit: submitCreateResident });
  wireDateToggle('lifecycle-create');
}

async function submitCreateResident() {
  const name = document.getElementById('lifecycle-create-name')?.value.trim() || '';
  const species = document.getElementById('lifecycle-create-species')?.value.trim() || '';
  if (!species) { setModalError('Species is required.'); return; }
  const used = new Set((appState.currentBaseline?.residents || []).map(r => r.id));
  const id = uniqueResidentId(name || species, used);
  setSubmitting(true);
  try {
    const result = await lifecycle.createResident({
      resident: { id, name, species },
      arrivalDate: dateToggleValue('lifecycle-create'),
      primary: document.getElementById('lifecycle-create-primary')?.checked === true
    });
    applyLifecycleSuccess(result);
    showToast(`${name || species} added to the roster.`, 'success');
    setSubmitting(false);
    closeLifecycleModal();
  } catch (err) {
    handleLifecycleError(err);
  } finally {
    setSubmitting(false);
  }
}

export async function openArchiveDialog(residentId) {
  const { active, primaryId } = normalizedResidentRosterForClient(appState.currentBaseline);
  const resident = active.find(r => r.id === residentId);
  if (!resident) return;
  if (!(await confirmProceedWithUnsavedBaseline('archive this resident'))) return;
  const name = resident.name || resident.species || 'this resident';
  const others = active.filter(r => r.id !== residentId);
  const needsReplacement = primaryId === residentId && others.length > 0;
  const html = `
    <p>Archiving moves ${escapeHtml(name)} out of the active roster. Historical Timeline and Reports keep the correct resident for evidence recorded before this change.</p>
    ${reasonSelectHtml('lifecycle-archive-reason')}
    ${dateToggleGroupHtml({ idPrefix: 'lifecycle-archive', nowLabel: 'Leaving now', dateLabel: `Last full day with ${escapeHtml(name)}` })}
    ${needsReplacement ? `
      <div class="form-group">
        <label for="lifecycle-archive-replacement">New primary resident</label>
        <select id="lifecycle-archive-replacement" class="custom-select">
          <option value="">Choose a resident</option>
          ${others.map(r => `<option value="${escapeAttr(r.id)}">${escapeHtml(r.name || r.species || r.id)}</option>`).join('')}
        </select>
      </div>` : ''}
  `;
  openLifecycleModal({
    title: `Archive ${name}`,
    bodyHtml: html,
    submitLabel: 'Archive resident',
    onSubmit: () => submitArchive(residentId, needsReplacement)
  });
  wireDateToggle('lifecycle-archive');
}

async function submitArchive(residentId, needsReplacement) {
  const reason = document.getElementById('lifecycle-archive-reason')?.value || '';
  if (!reason) { setModalError('Choose an archive reason before continuing.'); return; }
  const replacementPrimaryId = needsReplacement ? (document.getElementById('lifecycle-archive-replacement')?.value || '') : '';
  if (needsReplacement && !replacementPrimaryId) { setModalError('Choose which resident becomes primary.'); return; }
  setSubmitting(true);
  try {
    const result = await lifecycle.archiveResident(residentId, {
      reason,
      departureDate: dateToggleValue('lifecycle-archive'),
      replacementPrimaryId: replacementPrimaryId || null
    });
    applyLifecycleSuccess(result);
    showToast('Resident archived.', 'success');
    setSubmitting(false);
    closeLifecycleModal();
  } catch (err) {
    handleLifecycleError(err);
  } finally {
    setSubmitting(false);
  }
}

export async function openReactivateDialog(residentId) {
  const { archived, primaryId } = normalizedResidentRosterForClient(appState.currentBaseline);
  const resident = archived.find(r => r.id === residentId);
  if (!resident) return;
  if (!(await confirmProceedWithUnsavedBaseline('reactivate this resident'))) return;
  const name = resident.name || resident.species || 'this resident';
  const isDeceasedCorrection = resident.archive_reason === 'deceased';
  const hasCurrentPrimary = !!primaryId;
  const html = `
    <p>Reactivating brings ${escapeHtml(name)} back onto the active roster with a fresh occupancy period.</p>
    ${isDeceasedCorrection ? `
      <div class="lifecycle-modal-warning">
        <strong>${escapeHtml(name)} was recorded as deceased.</strong>
        <p>Reactivating means that record was made in error. It does not remove the historical record \u2014 it corrects it going forward.</p>
        <label class="settings-check-row">
          <input type="checkbox" id="lifecycle-reactivate-correction">
          <span>I confirm this was recorded in error</span>
        </label>
      </div>` : ''}
    ${dateToggleGroupHtml({ idPrefix: 'lifecycle-reactivate', nowLabel: 'Arriving now', dateLabel: 'Arrival date' })}
    ${hasCurrentPrimary
      ? `<label class="settings-check-row"><input type="checkbox" id="lifecycle-reactivate-primary"><span>Make ${escapeHtml(name)} the primary resident</span></label>`
      : `<p class="section-desc">${escapeHtml(name)} will be the primary resident.</p>`}
  `;
  openLifecycleModal({
    title: `Reactivate ${name}`,
    bodyHtml: html,
    submitLabel: 'Reactivate resident',
    onSubmit: () => submitReactivate(residentId, isDeceasedCorrection)
  });
  wireDateToggle('lifecycle-reactivate');
}

async function submitReactivate(residentId, isDeceasedCorrection) {
  if (isDeceasedCorrection && document.getElementById('lifecycle-reactivate-correction')?.checked !== true) {
    setModalError('Confirm this was recorded in error before reactivating.');
    return;
  }
  setSubmitting(true);
  try {
    const result = await lifecycle.reactivateResident(residentId, {
      arrivalDate: dateToggleValue('lifecycle-reactivate'),
      primary: document.getElementById('lifecycle-reactivate-primary')?.checked === true,
      correctionConfirmation: isDeceasedCorrection ? true : undefined
    });
    applyLifecycleSuccess(result);
    showToast('Resident reactivated.', 'success');
    setSubmitting(false);
    closeLifecycleModal();
  } catch (err) {
    handleLifecycleError(err);
  } finally {
    setSubmitting(false);
  }
}

export async function openSuccessionDialog() {
  const { active, primaryId } = normalizedResidentRosterForClient(appState.currentBaseline);
  const outgoing = active.find(r => r.id === primaryId);
  if (!outgoing) return;
  if (!(await confirmProceedWithUnsavedBaseline('start this succession'))) return;
  const outgoingName = outgoing.name || outgoing.species || 'the current primary resident';
  const html = `
    <p>Succession archives ${escapeHtml(outgoingName)} and installs a new primary resident in one step.</p>
    ${reasonSelectHtml('lifecycle-succession-reason')}
    ${dateToggleGroupHtml({ idPrefix: 'lifecycle-succession-departure', nowLabel: `${escapeHtml(outgoingName)} leaving now`, dateLabel: `Last full day with ${escapeHtml(outgoingName)}` })}
    <div class="form-grid">
      <div class="form-group">
        <label for="lifecycle-succession-name">New resident name</label>
        <input type="text" id="lifecycle-succession-name" placeholder="e.g. Resident name">
      </div>
      <div class="form-group">
        <label for="lifecycle-succession-species">New resident species</label>
        <input type="text" id="lifecycle-succession-species" placeholder="e.g. Species" required>
      </div>
    </div>
    ${dateToggleGroupHtml({ idPrefix: 'lifecycle-succession-arrival', nowLabel: 'New resident arriving now', dateLabel: 'Arrival date' })}
  `;
  openLifecycleModal({
    title: `Replace ${outgoingName}`,
    bodyHtml: html,
    submitLabel: 'Start succession',
    onSubmit: () => submitSuccession(outgoing.id)
  });
  wireDateToggle('lifecycle-succession-departure');
  wireDateToggle('lifecycle-succession-arrival');
}

async function submitSuccession(outgoingResidentId) {
  const reason = document.getElementById('lifecycle-succession-reason')?.value || '';
  if (!reason) { setModalError('Choose a reason before continuing.'); return; }
  const name = document.getElementById('lifecycle-succession-name')?.value.trim() || '';
  const species = document.getElementById('lifecycle-succession-species')?.value.trim() || '';
  if (!species) { setModalError('The new resident\u2019s species is required.'); return; }
  const used = new Set((appState.currentBaseline?.residents || []).map(r => r.id));
  const id = uniqueResidentId(name || species, used);
  setSubmitting(true);
  try {
    const result = await lifecycle.succeedResident({
      outgoingResidentId,
      resident: { id, name, species },
      reason,
      departureDate: dateToggleValue('lifecycle-succession-departure'),
      arrivalDate: dateToggleValue('lifecycle-succession-arrival')
    });
    applyLifecycleSuccess(result);
    showToast('Succession complete.', 'success');
    setSubmitting(false);
    closeLifecycleModal();
  } catch (err) {
    handleLifecycleError(err);
  } finally {
    setSubmitting(false);
  }
}

// Owns only the shared modal's own chrome (close/cancel/backdrop). The roster-level Add Resident
// and Start Succession buttons are wired by `roster.js` alongside the rest of its delegated roster
// listeners, since they live in the roster header rather than inside this modal.
export function setupResidentLifecycleControls() {
  const modalEl = modal();
  if (!modalEl || modalEl.dataset.ready === 'true') return;
  modalEl.dataset.ready = 'true';
  document.getElementById('resident-lifecycle-modal-cancel')?.addEventListener('click', closeLifecycleModal);
  document.getElementById('resident-lifecycle-modal-close')?.addEventListener('click', closeLifecycleModal);
  modalEl.addEventListener('click', event => {
    if (event.target === modalEl) closeLifecycleModal();
  });
}
