// Reference images catalogue (zero-to-four keeper-selected checkboxes, never
// preselected) plus the protected-export disclosure/job/download flow. Split out of
// legacy-profile.js so the profile editor's own dirty/conflict state stays simple to reason
// about; this module owns only its own media-selection/export-job state.
import {
  buildProtectedExportRequestBody,
  legacyProfileMediaSlotLabel,
  normalizeMediaCatalogueForClient,
  selectedMediaIds
} from './legacy-profile-model.js';
import {
  formatProtectedExportJobSummary,
  protectedExportAcknowledgeLabel,
  protectedExportDisclosureMessage,
  protectedExportDisclosureSections
} from '../data-protection.js';
import { bindEvidenceMedia, mediaMarkup } from '../evidence/media.js';
import { experimentalFeatureEnabled, experimentalIdentityEligible, experimentalIdentityKey } from '../../core/experimental-access.js';
import { showStatusToast } from '../../core/ui-primitives.js';
import { revokePhotoAccess } from '../../core/lightbox-recovery.js';

function checkPhotoAccess(response, stillCurrent) {
  if (![401, 403].includes(response.status) || !stillCurrent()) return;
  revokePhotoAccess(activeCtx);
  retireCatalogue();
}

function retireCatalogue() {
  mediaGeneration++;
  state.media = [];
  state.mediaStatus = 'error';
  const restore = mediaListEl()?.contains(document.activeElement);
  renderMediaList();
  if (restore) document.getElementById('btn-legacy-media-retry')?.focus();
}

let activeCtx = null;
let contextProvider = null;

export function init(ctx) {
  activeCtx = ctx;
  return ctx;
}

// legacy-profile.js registers itself as the source of the current resident/terrarium context
// after its own `init()` runs -- avoids a circular top-level import between the two sibling
// modules while keeping exactly one owner of "which resident is this modal open for".
export function registerLegacyProfileContextProvider(fn) {
  contextProvider = fn;
}

function context() {
  return typeof contextProvider === 'function' ? contextProvider() : { terrariumId: null, residentId: null, residentName: '', dirty: false };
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
function showConfirmDialog(...args) { return call('showConfirmDialog', ...args); }
function apiPathForTerrarium(...args) { return call('apiPathForTerrarium', ...args); }

const state = {
  // True only between an open's `loadLegacyProfileMedia()` and the matching close/reset. The
  // media list element lives in the static modal shell and outlives every open, so its delegated
  // evidence listener is bound once (see `ensureMediaEvidenceBound`) and this flag is what makes a
  // stale, now-hidden modal's listener a no-op instead of opening a lightbox from behind a closed
  // profile modal.
  modalOpen: false,
  mediaStatus: 'idle', // idle|loading|loaded|error
  media: [],
  exportStatus: 'idle', // idle|running|ready|failed
  exportIdentity: null,
  exportJobId: null,
  exportError: null,
  // The job-progress summary as of the moment the export became ready, kept separately from the
  // status line's live text so a later "Download started." line can be appended to it without
  // needing to re-fetch or re-format the finished job.
  readySummary: null
};

// Monotonic generation counter guarding the media-catalogue fetch against a slower, now-superseded
// response -- the same `requestId`/`myGeneration` pattern used by
// `public/app/features/settings/vision-replay.js` and by the sibling profile-load guard in
// `legacy-profile.js`. `loadLegacyProfileMedia()` advances it on every call (initial open and the
// retry button both funnel through it); `resetLegacyProfileExportState()` (called on modal close)
// also advances it so a response that resolves after close cannot render into hidden DOM.
let mediaGeneration = 0;

// Separate monotonic generation counter guarding the whole protected-export create/poll flow
// against a slower, now-superseded run -- deliberately distinct from `mediaGeneration` above
// (they invalidate independently: a fresh media reload should not itself abort an in-flight
// export, though in practice both only ever advance together via `resetLegacyProfileExportState()`
// on modal close/reopen). `beginProtectedExport()` captures it -- together with the exact
// terrarium/resident this export was started for -- before its very first `await`. Closing this
// modal (and opening a different one, or the same one again) invalidates it via
// `resetLegacyProfileExportState()`, so the create request, every poll tick, and any
// success/error/progress/download-link/toast/button mutation that would otherwise land afterward
// is discarded instead of rendering into whatever modal is open by the time it resolves.
let exportGeneration = 0;

// Thrown internally to unwind `runProtectedExport()`/`pollExportJob()` the instant a generation
// check fails mid-flight -- never surfaced to the keeper (caught and swallowed, not reported as a
// failure) since the export itself may still be running fine for whatever superseded it.
const EXPORT_SUPERSEDED = Symbol('export-superseded');

export function resetLegacyProfileExportState() {
  // Advances past whatever generation an in-flight catalogue fetch was issued under, so a
  // response that resolves after the modal has closed (and is never reopened for the same
  // resident) cannot still pass its own staleness check and write into now-hidden DOM.
  mediaGeneration += 1;
  // Advances past whatever generation an in-flight export create/poll run was issued under, so its
  // create response, every remaining poll tick, and any success/error/progress/download-link/
  // toast/button mutation it would otherwise perform are all discarded instead.
  exportGeneration += 1;
  state.modalOpen = false;
  state.mediaStatus = 'idle';
  state.media = [];
  state.exportStatus = 'idle';
  state.exportIdentity = null;
  state.exportJobId = null;
  state.exportError = null;
  state.readySummary = null;
  // A stale in-flight export's own DOM mutations are now guaranteed to be discarded (guarded by
  // the generation bump above), so this reset must restore the button/status/download-link DOM
  // to their idle baseline itself -- otherwise a resident A export left "Creating export…" or
  // "ready" would leak, unresettable, into resident B's freshly opened modal.
  resetExportButton();
  setExportStatus('');
  const link = downloadLink();
  if (link) link.hidden = true;
}

function mediaListEl() { return document.getElementById('legacy-profile-media-list'); }
function exportStatusEl() { return document.getElementById('legacy-profile-export-status'); }
function exportButton() { return document.getElementById('btn-create-protected-export'); }
function downloadLink() { return document.getElementById('legacy-profile-export-download'); }

// One reference image item: the shared evidence image button (thumbnail preview that opens the
// full-resolution original in the shared lightbox) plus a separate, independently labelled export
// checkbox. They are deliberately NOT nested inside a wrapping <label>: activating the image must
// only open the photo, and checking the box must only toggle export selection.
function mediaItemHtml(item) {
  const slotLabel = legacyProfileMediaSlotLabel(item.slot);
  const residentName = context().residentName || 'This resident';
  return `
    <div class="legacy-profile-media-item">
      ${mediaMarkup(
        { thumbnail_url: item.thumbnail_url, original_url: item.original_url },
        slotLabel,
        `${residentName} ${slotLabel} identity reference photo`, { photoEpoch: state.photoEpoch }
      )}
      <label class="legacy-profile-media-select"${exportEnabled() ? '' : ' hidden'}>
        <input type="checkbox" data-media-id="${escapeAttr(item.media_id)}" aria-label="${escapeAttr(`Include ${slotLabel} in protected export`)}"${item.checked ? ' checked' : ''}>
        <span>${escapeHtml(slotLabel)}</span>
      </label>
    </div>`;
}

// The media list root is part of the static modal shell, so it survives every innerHTML render and
// every open/close. Bind the shared delegated evidence listener once per list element -- never per
// render, so repeated loading/error/retry renders can never stack duplicate listeners -- and guard
// it with `state.modalOpen` so a listener left on a hidden, closed modal cannot open a lightbox
// after close. Tracking the exact element (rather than a one-time boolean) keeps this correct if
// the shell is ever rebuilt, while a persistent element is bound only once.
let mediaEvidenceElement = null;

function ensureMediaEvidenceBound() {
  const list = mediaListEl();
  if (!list || list === mediaEvidenceElement) return;
  mediaEvidenceElement = list;
  bindEvidenceMedia({
    get state() { return activeCtx.state; },
    actions: {
      openImageLightbox: (url, caption) => {
        if (!state.modalOpen) return;
        call('openImageLightbox', url, caption);
      }
    }
  }, list);
}

function renderMediaList() {
  const list = mediaListEl();
  if (!list) return;
  if (state.mediaStatus === 'loading') {
    list.innerHTML = '<p class="section-desc">Loading reference images…</p>';
    return;
  }
  if (state.mediaStatus === 'error') {
    list.innerHTML = '<p class="section-desc">Could not load reference images. <button type="button" class="btn secondary small" id="btn-legacy-media-retry">Retry</button></p>';
    return;
  }
  if (!state.media.length) {
    list.innerHTML = '<p class="section-desc">No reference images are on file for this resident yet.</p>';
    return;
  }
  list.innerHTML = state.media.map(mediaItemHtml).join('');
}

export async function loadLegacyProfileMedia() {
  const { terrariumId, residentId } = context();
  if (!terrariumId || !residentId) return;
  state.modalOpen = true;
  ensureMediaEvidenceBound();
  const myGeneration = ++mediaGeneration;
  const access = activeCtx.state.photoAccessEpoch || 0;
  // Bound to the exact generation *and* the exact terrarium/resident this call was issued for --
  // closing this modal and opening a different one (or the same one again) before this fetch
  // settles must never let it render its resident's private media, or its stale error/loading
  // state, over whatever is open by the time it resolves.
  const stillCurrent = () => {
    if (myGeneration !== mediaGeneration) return false;
    const current = context();
    return current.terrariumId === terrariumId && current.residentId === residentId;
  };
  state.mediaStatus = 'loading';
  renderMediaList();
  try {
    const resp = await fetch(apiPathForTerrarium(`/api/residents/${encodeURIComponent(residentId)}/media-catalogue`, terrariumId));
    checkPhotoAccess(resp, stillCurrent);
    if (!stillCurrent()) return;
    const data = await resp.json().catch(() => ({}));
    if (!stillCurrent()) return;
    if (access !== (activeCtx.state.photoAccessEpoch || 0)) return retireCatalogue();
    if (!resp.ok) throw new Error(data.error || 'Failed to load reference images.');
    // Every row starts unchecked: saved profile content never implies export consent, and the
    // server never returns a path -- only a catalogue id plus the thumbnail/original URLs.
    state.photoEpoch = access;
    state.media = normalizeMediaCatalogueForClient(data.media);
    state.mediaStatus = 'loaded';
  } catch (_err) {
    if (!stillCurrent()) return;
    state.mediaStatus = 'error';
  }
  renderMediaList();
}

function setExportStatus(message) {
  const el = exportStatusEl();
  if (el) el.textContent = message || '';
}

function reportExport(message, type, summary = message) {
  showStatusToast(dep('showToast') || action('showToast'), exportStatusEl(), summary, type, () => setExportStatus(message));
}

function exportEnabled() {
  return activeCtx?.state?.auth?.role === 'owner' && experimentalFeatureEnabled(activeCtx, 'blue_whale');
}

function resetExportButton() {
  const btn = exportButton();
  if (!btn) return;
  btn.disabled = !exportEnabled();
  btn.textContent = 'Create protected export';
}

export function legacyProtectedExportActive() {
  return state.exportStatus === 'running' && state.exportIdentity === experimentalIdentityKey(activeCtx);
}

export function syncExperimentalLegacyExport() {
  const section = document.querySelector('.legacy-profile-export-section');
  if (!section) return;
  const owner = activeCtx?.state?.auth?.role === 'owner' && experimentalIdentityEligible(activeCtx);
  const enabled = exportEnabled();
  const existing = owner && state.exportIdentity === experimentalIdentityKey(activeCtx);
  section.hidden = !enabled && !existing;
  const btn = exportButton();
  if (btn) {
    btn.hidden = !enabled;
    btn.disabled = !enabled || legacyProtectedExportActive();
  }
  for (const label of mediaListEl()?.querySelectorAll('.legacy-profile-media-select') || []) label.hidden = !enabled;
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function exportJobDone(job) {
  return job?.status === 'ready' || job?.status === 'failed';
}

async function pollExportJob(jobId, stillCurrent) {
  while (stillCurrent()) {
    const current = await fetchExportJob(jobId, stillCurrent);
    if (!stillCurrent()) throw EXPORT_SUPERSEDED;
    if (exportJobDone(current)) return current;
    setExportStatus(formatProtectedExportJobSummary(current));
    await sleep(650);
  }
  throw EXPORT_SUPERSEDED;
}

async function fetchExportJob(jobId, stillCurrent) {
  const resp = await fetch(`/api/backup/export/jobs/${encodeURIComponent(jobId)}`);
  checkPhotoAccess(resp, stillCurrent);
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok) throw new Error(data.error || 'Failed to check protected export progress.');
  return data;
}

// Reveals the explicit secondary download link once the job is genuinely `ready` -- this never
// fetches the archive itself, and never triggers a download on its own. It is a real anchor
// pointed straight at the download endpoint (the same pattern as `#link-download-timelapse`):
// the browser only starts the actual file transfer when the keeper clicks it, matching the
// EV-02 UX contract that "ready" and "download started" are two genuinely distinct moments.
function revealDownloadLink(jobId, residentName) {
  const link = downloadLink();
  if (!link) return;
  link.href = `/api/backup/export/jobs/${encodeURIComponent(jobId)}/download`;
  link.download = `terrarium-tracker-protected-${residentName || 'resident'}.zip`;
  link.hidden = false;
  link.textContent = 'Download protected archive';
}

// Only called from the link's own click handler -- never from the job-ready path above -- so the
// status/toast wording "Download started" is truthful: it appears exactly when, and only when,
// the keeper has actually activated the download link.
function markProtectedExportDownloadStarted() {
  if (state.exportStatus !== 'ready') return;
  reportExport(`${state.readySummary || ''}\nDownload started.`, 'success', 'Download started.');
}

async function runProtectedExport(mediaIds, { terrariumId, residentId, residentName, revision }, stillCurrent) {
  const btn = exportButton();
  state.exportStatus = 'running';
  state.exportIdentity = experimentalIdentityKey(activeCtx);
  if (btn) {
    btn.disabled = true;
    btn.textContent = 'Creating export…';
  }
  const link = downloadLink();
  if (link) link.hidden = true;
  setExportStatus('Starting protected export…');
  try {
    const body = buildProtectedExportRequestBody({ terrariumId, residentId, mediaIds, revision });
    const resp = await fetch('/api/backup/export/jobs/protected-resident-profile', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    });
    checkPhotoAccess(resp, stillCurrent);
    const created = await resp.json().catch(() => ({}));
    if (!stillCurrent()) return;
    if (!resp.ok) throw new Error(created.error || 'Failed to start protected export.');
    state.exportJobId = created.job_id;
    const finished = await pollExportJob(created.job_id, stillCurrent);
    if (finished.status === 'failed') throw new Error(finished.error?.message || 'Protected export failed.');
    state.exportStatus = 'ready';
    state.readySummary = formatProtectedExportJobSummary(finished);
    revealDownloadLink(created.job_id, residentName);
    reportExport(`${state.readySummary}\nProtected archive ready.`, 'success', 'Protected archive ready.');
    resetExportButton();
  } catch (err) {
    if (err === EXPORT_SUPERSEDED || !stillCurrent()) return;
    state.exportStatus = 'failed';
    state.exportError = err.message;
    reportExport(`Protected export failed: ${err.message}`, 'error', err.message);
    // Preserve the keeper's media selections on failure/retry; only the acknowledgement resets
    // (a brand-new disclosure dialog is shown, unchecked, the next time Create is pressed).
    resetExportButton();
  }
}

// The protected export always reads the *persisted, server-saved* legacy profile (the export job
// builds its archive from the resident-profile authority store, never from anything sitting
// unsaved in this browser tab) -- so a dirty editor's visible-but-unsaved story/highlight edits
// would silently be left out of an export the keeper just watched them "confirm" from. Save-first
// is required rather than auto-saving on the keeper's behalf, so the export the keeper reviews and
// confirms is always the export they actually get.
const UNSAVED_PROFILE_EXPORT_MESSAGE = 'Save your legacy profile before creating a protected export.';

function focusSaveLegacyProfileButton() {
  document.getElementById('btn-save-legacy-profile')?.focus();
}

async function beginProtectedExport() {
  if (!exportEnabled()) {
    setExportStatus('Backup & Restore visibility is off or unverified. Protected export was not started.');
    return;
  }
  if (legacyProtectedExportActive()) return;
  const reviewed = context();
  const { dirty, unsettled, revision } = reviewed;
  if (unsettled) {
    setExportStatus('Check the saved profile before creating a protected export.');
    return;
  }
  if (dirty) {
    reportExport(UNSAVED_PROFILE_EXPORT_MESSAGE, 'error');
    focusSaveLegacyProfileButton();
    return;
  }
  // Captured *before* the confirm dialog's own await (let alone the export's). `exportGeneration`
  // alone is sufficient here: `resetLegacyProfileExportState()` unconditionally advances it on
  // every modal close *and* every open (same or different resident), so a stale generation alone
  // already proves this export has been superseded -- no separate terrarium/resident comparison
  // is needed on top of it.
  const myExportGeneration = exportGeneration;
  const identity = experimentalIdentityKey(activeCtx);
  const stillCurrent = () => myExportGeneration === exportGeneration && identity === experimentalIdentityKey(activeCtx);
  const mediaIds = selectedMediaIds(state.media);
  const { photoEpoch } = state;
  const currentMedia = () => !mediaIds.length || photoEpoch === (activeCtx.state.photoAccessEpoch || 0);
  if (!currentMedia()) return retireCatalogue();
  const confirmed = await showConfirmDialog({
    title: 'Create protected export?',
    message: protectedExportDisclosureMessage(),
    sections: protectedExportDisclosureSections(),
    scrollable: true,
    reviewLabel: 'Protected export disclosure',
    acknowledge: { id: 'protected-export-acknowledge', label: protectedExportAcknowledgeLabel() },
    icon: '⚠️',
    confirmLabel: 'Create protected export',
    cancelLabel: 'Cancel',
    variant: 'danger'
  });
  if (!confirmed || !stillCurrent() || !exportEnabled()) return;
  const current = context();
  if (!currentMedia() || current.dirty || current.unsettled || current.revision !== revision) {
    setExportStatus('The profile changed. Review the saved version and start the export again.');
    return;
  }
  await runProtectedExport(mediaIds, reviewed, stillCurrent);
}

export function setupLegacyProfileMediaExportControls() {
  const body = document.getElementById('legacy-profile-modal-body');
  if (!body || body.dataset.mediaExportReady === 'true') return;
  body.dataset.mediaExportReady = 'true';
  body.addEventListener('click', event => {
    if (event.target.id === 'btn-legacy-media-retry') loadLegacyProfileMedia();
    if (event.target.closest('#btn-create-protected-export')) beginProtectedExport();
    if (event.target.closest('#legacy-profile-export-download')) markProtectedExportDownloadStarted();
  });
  body.addEventListener('change', event => {
    const checkbox = event.target.closest('[data-media-id]');
    if (!checkbox || !exportEnabled()) return;
    const item = state.media.find(candidate => candidate.media_id === checkbox.dataset.mediaId);
    if (item) item.checked = checkbox.checked;
  });
}
