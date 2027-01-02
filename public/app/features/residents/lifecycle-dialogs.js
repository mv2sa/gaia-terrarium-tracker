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
import { deferPhotoReturn } from '../../core/ui-primitives.js';
import { registerUnloadGuard } from '../../core/unload-guard.js';
import { applyFieldValidity } from '../../core/form-validation.js';
import { registerSettingsInvalidationHook } from '../settings/state.js';
import { installationDate, validDate } from '../weights/values.js';
import { captureRosterScope } from './roster-scope.js';
import * as modalFocus from '../core/modal-focus.js';
import {
  LIFECYCLE_ARCHIVE_REASONS,
  MAX_ACTIVE_RESIDENTS,
  hasLifecycleAuthority,
  normalizedResidentRosterForClient,
  uniqueResidentId
} from './model.js';
import * as lifecycle from './lifecycle.js';

let activeCtx = null;
let isSubmitting = false;

export function init(ctx) {
  activeCtx = ctx;
  isSubmitting = false;
  registerUnloadGuard('resident-lifecycle', () => Boolean(modal() && !modal().hidden && (isSubmitting || bodyEl()?.dataset.retry === 'true')));
  registerSettingsInvalidationHook(invalidateLifecycleDialog);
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
async function confirmProceedWithUnsavedBaseline(reason, resident, archived) {
  const scope = captureRosterScope(appState, resident, archived);
  if (isSubmitting || !hasLifecycleAuthority(appState.currentBaseline) || !scope.current()) return null;
  const generation = openGeneration;
  const instance = modal();
  const proceed = await confirmDiscardSettingsChanges({ reason, dirtyKeys: ['enclosureBaseline'], resetOnConfirm: false });
  return proceed === true && generation === openGeneration && instance === modal() && scope.current() ? scope : null;
}

let previousFocus = null;
// Consent, submission, completion and deferred focus all belong to one opening
// of the shared modal. A close or scope invalidation retires every callback.
let openGeneration = 0;

function modal() { return document.getElementById('resident-lifecycle-modal'); }
function modalCard() { return modal()?.querySelector('.lifecycle-modal-card') || null; }
function bodyEl() { return document.getElementById('resident-lifecycle-modal-body'); }
function errorEl() { return document.getElementById('resident-lifecycle-modal-error'); }
function submitBtn() { return document.getElementById('resident-lifecycle-modal-submit'); }
function cancelBtn() { return document.getElementById('resident-lifecycle-modal-cancel'); }
function closeBtn() { return document.getElementById('resident-lifecycle-modal-close'); }
function titleEl() { return document.getElementById('resident-lifecycle-modal-title'); }

function dateToggleGroupHtml({ idPrefix, nowLabel, dateLabel, kind = 'arrival' }) {
  return `
    <div class="form-group">
      <label class="settings-check-row">
        <input type="checkbox" id="${idPrefix}-now" checked>
        <span>${escapeHtml(nowLabel)}</span>
      </label>
      <div id="${idPrefix}-date-group" class="form-group" hidden>
        <label for="${idPrefix}-date">${escapeHtml(dateLabel)}</label>
        <input type="date" id="${idPrefix}-date" class="custom-date-input" data-lifecycle-date="${kind}" disabled>
      </div>
    </div>`;
}

// Null is the API's explicit Now. A blank or partial calendar entry must never
// take that path, including either half of a succession. A departure closes
// at the start of the *next* installation day; arrivals can start today.
function lifecycleDateError(value, field, departure, lastDay) {
  if (value === null) return '';
  if (!validDate(value) || value > field.max) {
    return departure ? 'Enter a date before today.' : 'Enter today’s date or an earlier date.';
  }
  if (!departure && (lastDay === null || (lastDay && value <= lastDay))) {
    return lastDay === null ? 'For a departure now, select Arriving now.' : 'Choose an arrival date after the last full day.';
  }
  return '';
}

function bindLifecycleDates(root, timezone) {
  const choices = Array.from(root.querySelectorAll('[data-lifecycle-date]'), field => ({
    field, kind: field.dataset.lifecycleDate, now: document.getElementById(field.id.replace(/-date$/, '-now'))
  }));
  function read({ submit = false, blurred } = {}) {
    const today = installationDate(new Date(), timezone);
    const dates = {};
    let firstInvalid;
    for (const { field, kind, now } of choices) {
      if (!root.contains(field) || !root.contains(now)) return null;
      const departure = kind === 'departure';
      field.max = departure ? new Date(Date.parse(today) - 86400000).toISOString().slice(0, 10) : today;
      field.parentElement.hidden = field.disabled = now.checked;
      field.required = !now.checked;
      const value = now.checked ? null : field.value;
      dates[`${kind}Date`] = value;
      const message = lifecycleDateError(value, field, departure, dates.departureDate);
      if (submit || field === blurred || field.hasAttribute('aria-invalid')) applyFieldValidity(field, message);
      if (message) firstInvalid ||= field;
    }
    if (submit && firstInvalid) firstInvalid.focus();
    return firstInvalid ? null : dates;
  }
  for (const { field, now } of choices) {
    now.addEventListener('change', () => read());
    field.addEventListener('input', () => read());
    field.addEventListener('change', () => read());
    field.addEventListener('blur', () => read({ blurred: field }));
  }
  read();
  return () => read({ submit: true });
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
  const body = bodyEl();
  if (body) body.inert = isSubmitting || body.dataset.retry === 'true';
  const submit = submitBtn();
  if (submit) submit.disabled = isSubmitting;
  const cancel = cancelBtn();
  if (cancel) cancel.disabled = isSubmitting;
  const close = closeBtn();
  if (close) close.disabled = isSubmitting;
  if (modal()?.inert || document.querySelector('#system-dialog-modal:not([hidden])')) return;
  if (isSubmitting) {
    const card = modalCard();
    card.tabIndex = -1;
    card.focus();
  } else if (body?.dataset.retry === 'true' || document.activeElement === modalCard()) submit?.focus();
}

function focusableInModal() {
  const card = modalCard();
  if (!card) return [];
  return Array.from(card.querySelectorAll(
    'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [href], [tabindex]:not([tabindex="-1"])'
  )).filter(item => !item.closest('[hidden], [inert]') && !item.matches(':disabled, input[type="hidden"]'));
}

async function requestLifecycleClose() {
  if (isSubmitting) return;
  if (bodyEl()?.dataset.retry === 'true') {
    const generation = openGeneration;
    const abandon = await call('showConfirmDialog', {
      title: 'Stop retrying this resident change?',
      message: 'The change may already be saved. Closing removes the exact retry. Check the roster before starting another change.',
      confirmLabel: 'Close without retrying', cancelLabel: 'Keep retry', variant: 'danger'
    });
    if (!abandon || generation !== openGeneration || isSubmitting) return;
  }
  closeLifecycleModal();
}

function onLifecycleModalKeydown(event) {
  const m = modal();
  if (!m || m.hidden || m.inert || document.querySelector('#system-dialog-modal:not([hidden])')) return;
  if (event.key === 'Escape') {
    event.preventDefault();
    void requestLifecycleClose();
    return;
  }
  if (event.key !== 'Tab') return;
  const items = focusableInModal();
  if (!items.length) {
    event.preventDefault();
    modalCard()?.focus();
    return;
  }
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
  openGeneration++;
  if (submitBtn()) submitBtn().onclick = null;
  releaseFieldDrafts(bodyEl(), { owner: 'residents' });
  m.hidden = true;
  document.removeEventListener('keydown', onLifecycleModalKeydown, true);
  unlockBodyScroll('resident-lifecycle');
  setModalError('');
  const restore = previousFocus;
  previousFocus = null;
  if (deferPhotoReturn(m, restore, activeCtx) || m.inert) return;
  // A roster refresh may remove the launcher and disable Add Resident at capacity.
  for (const target of [restore, document.getElementById('btn-add-resident'), document.querySelector('.tab-btn.active')]) {
    if (!target?.isConnected || target.matches(':disabled') || target.closest('[hidden], [inert]')) continue;
    target.focus();
    if (document.activeElement === target) break;
  }
}

export function invalidateLifecycleDialog() {
  openGeneration++;
  if (!modal() || modal().hidden) return;
  setSubmitting(false);
  closeLifecycleModal();
  bodyEl()?.replaceChildren();
  if (titleEl()) titleEl().textContent = '';
}

function openLifecycleModal({ scope, title, bodyHtml, submitLabel, onSubmit }) {
  if (isSubmitting) return;
  const m = modal();
  if (!m || !scope.current() || !bodyEl()) return;
  releaseFieldDrafts(bodyEl(), { owner: 'residents' });
  previousFocus = document.activeElement;
  if (titleEl()) titleEl().textContent = title;
  bodyEl().innerHTML = bodyHtml;
  delete bodyEl().dataset.retry;
  const readDates = bindLifecycleDates(bodyEl(), appState.currentBaseline.installation_timezone);
  const generation = ++openGeneration;
  const ownsDialog = () => generation === openGeneration && m === modal() && !m.hidden;
  setModalError('');
  setSubmitting(false);
  const btn = submitBtn();
  if (btn) {
    btn.textContent = submitLabel;
    btn.onclick = () => {
      if (!ownsDialog() || isSubmitting) return;
      if (!scope.current()) return invalidateLifecycleDialog();
      setModalError('');
      const dates = readDates();
      if (dates) return submitLifecycleChange(scope, ownsDialog, () => onSubmit({ scope, ...dates }));
    };
  }
  m.hidden = false;
  lockBodyScroll('resident-lifecycle');
  document.addEventListener('keydown', onLifecycleModalKeydown, true);
  // Guard against a fast submit/close resolving before this fires: focusing back into a modal
  // that has already closed (or been reopened for a different action) would silently steal focus
  // from wherever the later interaction already (correctly) placed it.
  setTimeout(() => {
    if (ownsDialog() && !m.inert && !m.contains(document.activeElement) &&
        !document.querySelector('#system-dialog-modal:not([hidden])')) focusableInModal()[0]?.focus();
  }, 0);
}

async function submitLifecycleChange(scope, ownsDialog, prepare) {
  const change = prepare();
  if (!change) return;
  setSubmitting(true);
  try {
    const result = await change.request;
    if (!ownsDialog() || !scope.current()) return;
    applyLifecycleSuccess(result);
    showToast(change.message, 'success');
    setSubmitting(false);
    closeLifecycleModal();
  } catch (err) {
    if (ownsDialog() && scope.current()) {
      if (!err.uncertain && bodyEl().dataset.retry) {
        delete bodyEl().dataset.retry;
        submitBtn().textContent = submitBtn().dataset.originalLabel;
      }
      handleLifecycleError(err);
    }
  } finally {
    if (ownsDialog()) {
      if (scope.current()) setSubmitting(false);
      else invalidateLifecycleDialog();
    }
  }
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
  if (err?.uncertain) {
    if (!bodyEl().dataset.retry) submitBtn().dataset.originalLabel = submitBtn().textContent;
    bodyEl().dataset.retry = 'true';
    submitBtn().textContent = 'Retry same change';
  }
  setModalError(err?.message || 'Could not save that change. Try again.');
}

export async function openCreateResidentDialog() {
  const { active, primaryId } = normalizedResidentRosterForClient(appState.currentBaseline || {});
  if (active.length >= MAX_ACTIVE_RESIDENTS) {
    showToast(`You can add up to ${MAX_ACTIVE_RESIDENTS} active residents.`, 'info');
    return;
  }
  const scope = await confirmProceedWithUnsavedBaseline('add a resident');
  if (!scope) return;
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
  openLifecycleModal({ scope, title: 'Add resident', bodyHtml: html, submitLabel: 'Add resident', onSubmit: submitCreateResident });
}

function submitCreateResident(options) {
  const name = document.getElementById('lifecycle-create-name')?.value.trim() || '';
  const species = document.getElementById('lifecycle-create-species')?.value.trim() || '';
  if (!species) { setModalError('Species is required.'); return; }
  const used = new Set((appState.currentBaseline?.residents || []).map(r => r.id));
  const id = uniqueResidentId(name || species, used);
  return {
    request: lifecycle.createResident({
      ...options, resident: { id, name, species },
      primary: document.getElementById('lifecycle-create-primary')?.checked === true
    }),
    message: `${name || species} added to the roster.`
  };
}

export async function openArchiveDialog(residentId) {
  const { active, primaryId } = normalizedResidentRosterForClient(appState.currentBaseline || {});
  const resident = active.find(r => r.id === residentId);
  if (!resident) return;
  const scope = await confirmProceedWithUnsavedBaseline('archive this resident', residentId);
  if (!scope) return;
  const name = resident.name || resident.species || 'this resident';
  const others = active.filter(r => r.id !== residentId);
  const needsReplacement = primaryId === residentId && others.length > 0;
  const html = `
    <p>Archiving moves ${escapeHtml(name)} out of the active roster. Historical Timeline and Reports keep the correct resident for evidence recorded before this change.</p>
    ${reasonSelectHtml('lifecycle-archive-reason')}
    ${dateToggleGroupHtml({ idPrefix: 'lifecycle-archive', kind: 'departure', nowLabel: 'Leaving now', dateLabel: `Last full day with ${name}` })}
    ${needsReplacement ? `
      <div class="form-group">
        <p class="section-desc">${escapeHtml(name)} is the primary resident. Choose who becomes primary when you archive them.</p>
        <label for="lifecycle-archive-replacement">New primary resident</label>
        <select id="lifecycle-archive-replacement" class="custom-select">
          <option value="">Choose a resident</option>
          ${others.map(r => `<option value="${escapeAttr(r.id)}">${escapeHtml(r.name || r.species || r.id)}</option>`).join('')}
        </select>
      </div>` : ''}
  `;
  openLifecycleModal({
    scope,
    title: `Archive ${name}`,
    bodyHtml: html,
    submitLabel: 'Archive resident',
    onSubmit: options => submitArchive(options, needsReplacement)
  });
}

function submitArchive(options, needsReplacement) {
  const reason = document.getElementById('lifecycle-archive-reason')?.value || '';
  if (!reason) { setModalError('Choose an archive reason before continuing.'); return; }
  const replacementPrimaryId = needsReplacement ? (document.getElementById('lifecycle-archive-replacement')?.value || '') : '';
  if (needsReplacement && !replacementPrimaryId) { setModalError('Choose which resident becomes primary.'); return; }
  return {
    request: lifecycle.archiveResident(options.scope.resident, { ...options, reason, replacementPrimaryId }),
    message: 'Resident archived.'
  };
}

export async function openReactivateDialog(residentId) {
  const { archived, primaryId } = normalizedResidentRosterForClient(appState.currentBaseline || {});
  const resident = archived.find(r => r.id === residentId);
  if (!resident) return;
  const scope = await confirmProceedWithUnsavedBaseline('reactivate this resident', residentId, true);
  if (!scope) return;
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
    scope,
    title: `Reactivate ${name}`,
    bodyHtml: html,
    submitLabel: 'Reactivate resident',
    onSubmit: options => submitReactivate(options, isDeceasedCorrection)
  });
}

function submitReactivate(options, isDeceasedCorrection) {
  if (isDeceasedCorrection && document.getElementById('lifecycle-reactivate-correction')?.checked !== true) {
    setModalError('Confirm this was recorded in error before reactivating.');
    return;
  }
  return {
    request: lifecycle.reactivateResident(options.scope.resident, {
      ...options,
      primary: document.getElementById('lifecycle-reactivate-primary')?.checked === true,
      correctionConfirmation: isDeceasedCorrection ? true : undefined
    }),
    message: 'Resident reactivated.'
  };
}

export async function openSuccessionDialog() {
  const { active, primaryId } = normalizedResidentRosterForClient(appState.currentBaseline || {});
  const outgoing = active.find(r => r.id === primaryId);
  if (!outgoing) return;
  const scope = await confirmProceedWithUnsavedBaseline('start this succession', outgoing.id);
  if (!scope) return;
  const outgoingName = outgoing.name || outgoing.species || 'the current primary resident';
  const html = `
    <p>Succession archives ${escapeHtml(outgoingName)} and installs a new primary resident in one step.</p>
    ${reasonSelectHtml('lifecycle-succession-reason')}
    ${dateToggleGroupHtml({ idPrefix: 'lifecycle-succession-departure', kind: 'departure', nowLabel: `${outgoingName} leaving now`, dateLabel: `Last full day with ${outgoingName}` })}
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
    scope,
    title: `Replace ${outgoingName}`,
    bodyHtml: html,
    submitLabel: 'Start succession',
    onSubmit: submitSuccession
  });
}

function submitSuccession(options) {
  const reason = document.getElementById('lifecycle-succession-reason')?.value || '';
  if (!reason) { setModalError('Choose a reason before continuing.'); return; }
  const name = document.getElementById('lifecycle-succession-name')?.value.trim() || '';
  const species = document.getElementById('lifecycle-succession-species')?.value.trim() || '';
  if (!species) { setModalError('The new resident\u2019s species is required.'); return; }
  const used = new Set((appState.currentBaseline?.residents || []).map(r => r.id));
  const id = uniqueResidentId(name || species, used);
  return {
    request: lifecycle.succeedResident({ ...options, outgoingResidentId: options.scope.resident, resident: { id, name, species }, reason }),
    message: 'Succession complete.'
  };
}

// Owns only the shared modal's own chrome (close/cancel/backdrop). The roster-level Add Resident
// and Start Succession buttons are wired by `roster.js` alongside the rest of its delegated roster
// listeners, since they live in the roster header rather than inside this modal.
export function setupResidentLifecycleControls() {
  const modalEl = modal();
  if (!modalEl || modalEl.dataset.ready === 'true') return;
  modalEl.dataset.ready = 'true';
  cancelBtn()?.addEventListener('click', requestLifecycleClose);
  closeBtn()?.addEventListener('click', requestLifecycleClose);
  modalEl.addEventListener('click', event => {
    if (event.target === modalEl) void requestLifecycleClose();
  });
}
