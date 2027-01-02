/* v8 ignore start -- Settings DOM orchestration; covered by focused frontend unit tests. */
// Project Iris IR-02: the Owner-only "Live camera" Settings card. It reads and writes the
// dedicated Owner endpoints (`GET/PUT/DELETE /api/cameras/:terrariumId/config` and
// `POST /api/cameras/:terrariumId/test`) rather than the Keeper-managed terrarium record, so a
// Keeper can never repoint the host or replace the pin that the Owner's stored password travels
// to. See docs/features/live-camera.md section 3.
//
// Security boundaries owned here:
//   - The stored password is never rendered back. Once a config has a password the card shows a
//     masked "Saved credentials" state (username shown as locked text, password masked); the input
//     is cleared after every successful save and is never populated from a server response,
//     localStorage, or a log line.
//   - Test connection pins the camera certificate in the background: the first-time probe sends no
//     credential bytes, the discovered fingerprint is persisted, and the connection is then
//     verified. A later fingerprint mismatch still fails closed with the explicit Re-approve path.
//   - The Owner gate is defense in depth. Role-aware Settings navigation already hides Setup &
//     Hardware from Keeper/Demo, but this module also never fetches or reveals the card for a
//     non-Owner or in Demo scope.
import {
  validateFieldGroup,
  applyFieldValidity,
  clearFieldValidity,
  bindLiveValidityClearing,
  trimAsciiWhitespace
} from '../../core/form-validation.js';
import { markSettingsFormClean, registerDirtySnapshotProvider } from './state.js';
import { captureRecordActor, recordWriteReady } from '../evidence/record-actor.js';
import { showStatusToast } from '../../core/ui-primitives.js';
import {
  acceptSnapshot, cameraRevision, recoveryRevision, revisionHeader, trackCameraWrite, waitForCameraWrite
} from './camera-revision.js';

let activeCtx = null;
const OWNER_ROLES = new Set(['owner', 'admin']);
const CREDENTIAL_FIELD_IDS = ['live-camera-host', 'live-camera-port', 'live-camera-username', 'live-camera-password'];
// A standalone Reolink camera is always channel 0 (the CGI snapshot API is 0-based). The field is
// not collected from the form; the constant keeps the API contract unchanged.
const CAMERA_CHANNEL = 0;
// IR-08: the snapshot resolution the app requests from the camera. The camera's default/main stream
// is ~9x the bytes of 720p, which is what made live view lag over the LAN; a lower resolution is the
// lag fix. The server validates this set, and an old or unreadable value falls back to 720p.
const DEFAULT_SNAPSHOT_QUALITY = '720p';
const SNAPSHOT_QUALITIES = new Set(['720p', '1080p', '4k']);

// Per-card state, reset whenever the editor is invalidated. `loadGeneration` is monotonic across
// resets so a late response for a previous enclosure (or a pre-reset request) can never repaint
// the current one.
let panel = createPanelState();
let loadGeneration = 0;
let savedFieldDisabledState = null;

function createPanelState() {
  return {
    terrarium: null,
    revision: null,
    host: '',
    port: 443,
    username: '',
    hasPassword: false,
    configured: false,
    pinnedFingerprint: '',
    snapshotQuality: DEFAULT_SNAPSHOT_QUALITY,
    // Username and password are one credential: while a password is stored they render as a locked
    // saved value, and `credentialsEditing` is true only during an explicit change.
    credentialsEditing: false
  };
}

export function cameraDirtySnapshot() {
  const el = elements();
  if (!el.form) return undefined;
  if (!ownerAllowed() || inDemoScope() || panel.terrarium !== state().activeTerrarium) return null;
  const host = fieldValue('live-camera-host');
  const port = fieldValue('live-camera-port');
  const lockedCredentials = panel.hasPassword && !panel.credentialsEditing;
  const username = lockedCredentials ? panel.username : fieldValue('live-camera-username');
  const password = lockedCredentials ? '' : fieldValue('live-camera-password');
  const quality = draftSnapshotQuality();
  return {
    host: trimAsciiWhitespace(host),
    port: /^\d+$/.test(trimAsciiWhitespace(port)) ? Number(trimAsciiWhitespace(port)) : trimAsciiWhitespace(port),
    username: trimAsciiWhitespace(username),
    password,
    quality
  };
}

export function init(ctx) {
  activeCtx = ctx;
  panel = createPanelState();
  registerDirtySnapshotProvider('liveCamera', cameraDirtySnapshot);
  return ctx;
}

function dep(name) { return activeCtx?.deps?.[name]; }
function action(name) { return activeCtx?.actions?.[name]; }
function call(name, ...args) {
  const fn = dep(name) || action(name);
  return typeof fn === 'function' ? fn(...args) : undefined;
}
function showToast(...args) { return call('showToast', ...args); }
function state() { return activeCtx?.state || {}; }
function doc() { return activeCtx?.deps?.document || document; }

function elements() {
  const documentRef = doc();
  const byId = id => documentRef.getElementById(id);
  return {
    section: byId('live-camera-section'),
    demoNote: byId('live-camera-demo-unavailable'),
    controls: byId('live-camera-live-controls'),
    loading: byId('live-camera-loading'),
    error: byId('live-camera-error'),
    errorDetail: byId('live-camera-error-detail'),
    retry: byId('btn-live-camera-retry'),
    form: byId('live-camera-form'),
    usernameInput: byId('live-camera-username'),
    usernameField: byId('live-camera-username-field'),
    passwordInput: byId('live-camera-password'),
    passwordField: byId('live-camera-password-field'),
    passwordClear: byId('btn-live-camera-password-clear'),
    credentialsSaved: byId('live-camera-credentials-saved'),
    savedUsername: byId('live-camera-saved-username'),
    credentialsChange: byId('btn-live-camera-credentials-change'),
    save: byId('btn-live-camera-save'),
    test: byId('btn-live-camera-test'),
    remove: byId('btn-live-camera-remove'),
    statusBlock: byId('live-camera-status-block'),
    status: byId('live-camera-status'),
    statusActions: byId('live-camera-status-actions'),
    reapprove: byId('btn-live-camera-reapprove')
  };
}

function currentRoleName() {
  const role = call('currentRole');
  return typeof role === 'string' && role ? role : 'owner';
}

function ownerAllowed() {
  return OWNER_ROLES.has(currentRoleName()) && !state().experimentalFeatures?.scopeChanged;
}

function inDemoScope() {
  return state().demoModeActive === true;
}

function fieldValue(id) {
  const node = doc().getElementById(id);
  return node ? String(node.value || '') : '';
}

// ── Status / busy helpers ──────────────────────────────────────────────────────────────

function setStatus(message, { withReapprove = false } = {}) {
  const el = elements();
  const text = String(message || '');
  if (el.status) {
    el.status.replaceChildren();
    let cleanText = text;
    let iconClass = '';
    if (text.startsWith('✅ ')) {
      cleanText = text.slice(2).trim();
      iconClass = 'icon ph ph-check-circle';
    } else if (text.startsWith('⚠️ ')) {
      cleanText = text.slice(2).trim();
      iconClass = 'icon ph ph-warning';
    }
    if (iconClass) {
      const icon = doc().createElement('span');
      icon.className = iconClass;
      icon.setAttribute('aria-hidden', 'true');
      el.status.append(icon, ` ${cleanText}`);
    } else {
      el.status.textContent = cleanText;
    }
  }
  // Keep the empty status exposed while the panel is open, including when
  // renderConfig clears the old result just before publishing its successor.
  if (el.statusBlock) {
    el.statusBlock.hidden = false;
    el.statusBlock.classList.toggle('visually-hidden', !text);
  }
  if (el.statusActions) el.statusActions.hidden = !(text && withReapprove);
}

function clearStatus() { setStatus(''); }

function reportCameraResult(message, type, summary = message, options) {
  showStatusToast(dep('showToast') || action('showToast'), elements().status, summary, type, () => {
    setStatus(`${type === 'success' ? '✅' : '⚠️'} ${message}`, options);
  });
}

function setBusy(busy, activeAction = '') {
  const el = elements();
  [el.save, el.test, el.remove, el.credentialsChange, el.passwordClear, el.reapprove]
    .forEach(btn => { if (btn) btn.disabled = busy; });
  if (busy && ['save', 'test', 'remove', 'reapprove'].includes(activeAction) && el.form && !savedFieldDisabledState) {
    savedFieldDisabledState = [...el.form.querySelectorAll('input, select, textarea')]
      .map(field => [field, field.disabled]);
    savedFieldDisabledState.forEach(([field]) => { field.disabled = true; });
  } else if (!busy && savedFieldDisabledState) {
    savedFieldDisabledState.forEach(([field, wasDisabled]) => {
      if (field.isConnected) field.disabled = wasDisabled;
    });
    savedFieldDisabledState = null;
  }
  if (el.form) el.form.setAttribute('aria-busy', busy ? 'true' : 'false');
  if (el.save) el.save.textContent = busy && activeAction === 'save' ? 'Saving…' : 'Save camera';
  if (el.test) el.test.textContent = busy && activeAction === 'test' ? 'Testing…' : 'Test connection';
}

function showLoading() {
  const el = elements();
  if (el.loading) { el.loading.hidden = false; el.loading.textContent = 'Loading live camera settings…'; }
  if (el.error) el.error.hidden = true;
  if (el.form) el.form.hidden = true;
}

function showLoadError(message) {
  const el = elements();
  if (el.loading) el.loading.hidden = true;
  if (el.error) el.error.hidden = false;
  if (el.errorDetail) el.errorDetail.textContent = message || 'Live camera settings could not be loaded.';
  if (el.form) el.form.hidden = true;
}

// ── Credentials rendering (username + password are one credential) ─────────────────────

// A stored credential is shown as one locked, masked value: the saved username as text beside the
// masked password. The username input and password input are only revealed together when the Owner
// explicitly chooses Change credentials, so the username is never an editable plain field while a
// password is stored.
function renderCredentialsState() {
  const el = elements();
  if (el.passwordInput) el.passwordInput.value = '';
  const locked = panel.hasPassword && !panel.credentialsEditing;
  if (panel.hasPassword && el.usernameInput) el.usernameInput.value = panel.username;
  if (el.usernameField) el.usernameField.hidden = locked;
  if (el.passwordField) el.passwordField.hidden = locked;
  if (el.credentialsSaved) el.credentialsSaved.hidden = !locked;
  if (el.savedUsername) el.savedUsername.textContent = panel.username || '—';
  // Clear abandons an in-progress credential edit; it never deletes the stored secret. It is only
  // meaningful while a stored password exists and the credential fields are open for editing.
  if (el.passwordClear) el.passwordClear.hidden = locked || !panel.hasPassword;
}

function revealCredentials() {
  const el = elements();
  panel.credentialsEditing = true;
  renderCredentialsState();
  if (el.usernameInput) el.usernameInput.focus();
}

function cancelCredentialsEdit() {
  panel.credentialsEditing = false;
  renderCredentialsState();
  elements().credentialsChange?.focus();
}

// ── Validation (mirrors the server rules in routes/camera-live.js) ─────────────────────

function fieldMessage(field, draft = null) {
  if (!field) return '';
  if (field.id === 'live-camera-host') {
    const raw = draft?.host !== undefined ? draft.host : field.value;
    const value = String(raw || '').trim();
    if (!value) return 'Camera address is required.';
    if (/[\x00-\x1F\x7F]/.test(value)) return 'Remove control characters from the camera address.';
    return value.length > 256 ? 'Camera address is too long.' : '';
  }
  if (field.id === 'live-camera-port') {
    const raw = draft?.port !== undefined ? draft.port : field.value;
    const value = String(raw || '').trim();
    const port = Number(value);
    return value && Number.isInteger(port) && port >= 1 && port <= 65535
      ? '' : 'Enter a port between 1 and 65535.';
  }
  if (field.id === 'live-camera-username') {
    const raw = draft?.username !== undefined ? draft.username : field.value;
    return String(raw || '').trim() ? '' : 'Camera username is required.';
  }
  if (field.id === 'live-camera-password') {
    if (panel.hasPassword) return '';
    const raw = draft?.password !== undefined ? draft.password : field.value;
    return raw ? '' : 'Camera password is required.';
  }
  return '';
}

function cameraFields() {
  const documentRef = doc();
  return CREDENTIAL_FIELD_IDS.map(id => documentRef.getElementById(id)).filter(Boolean);
}

function validateCameraDraft(draft, { includeCredentials = true } = {}) {
  const fields = cameraFields();
  const invalid = [];
  for (const field of fields) {
    if (!includeCredentials && (field.id === 'live-camera-username' || field.id === 'live-camera-password')) continue;
    const message = fieldMessage(field, draft);
    if (message) {
      invalid.push({ field, message });
    }
  }
  return {
    ok: invalid.length === 0,
    firstInvalid: invalid[0]?.field || null,
    message: invalid[0]?.message || '',
    invalid
  };
}

function applyValidationResult(validation, { focus = true } = {}) {
  const fields = cameraFields();
  const invalidMap = new Map((validation.invalid || []).map(item => [item.field, item.message]));
  for (const field of fields) {
    const message = invalidMap.get(field);
    if (message) {
      applyFieldValidity(field, message);
    } else {
      clearFieldValidity(field);
    }
  }
  if (focus && validation.firstInvalid) {
    validation.firstInvalid.focus({ preventScroll: true });
  }
}

function validateCameraForm({ includeCredentials = true, draft = null } = {}) {
  if (draft || savedFieldDisabledState) {
    return validateCameraDraft(draft || collectDraft(), { includeCredentials });
  }
  return validateFieldGroup(cameraFields(), field => {
    if (!includeCredentials && (field.id === 'live-camera-username' || field.id === 'live-camera-password')) return '';
    return fieldMessage(field);
  });
}

function bindValidation() {
  const el = elements();
  if (!el.form || el.form.dataset.liveCameraValidation === 'true') return;
  el.form.dataset.liveCameraValidation = 'true';
  bindLiveValidityClearing(el.form, target => (
    target && CREDENTIAL_FIELD_IDS.includes(target.id) ? fieldMessage(target) : null
  ));
}

// ── Rendering ──────────────────────────────────────────────────────────────────────────

function renderConfig(data, { markClean = false } = {}) {
  const el = elements();
  const config = data || {};
  panel.configured = config.configured === true;
  panel.host = typeof config.host === 'string' ? config.host : '';
  panel.port = Number.isInteger(config.port) ? config.port : 443;
  panel.username = typeof config.username === 'string' ? config.username : '';
  panel.hasPassword = config.hasPassword === true;
  panel.pinnedFingerprint = typeof config.pinnedFingerprint === 'string' ? config.pinnedFingerprint : '';
  panel.snapshotQuality = SNAPSHOT_QUALITIES.has(config.snapshotQuality) ? config.snapshotQuality : DEFAULT_SNAPSHOT_QUALITY;
  panel.credentialsEditing = false;

  const host = doc().getElementById('live-camera-host');
  const port = doc().getElementById('live-camera-port');
  const username = doc().getElementById('live-camera-username');
  const quality = doc().getElementById('live-camera-quality');
  if (host) host.value = panel.host;
  if (port) port.value = String(panel.port);
  if (username) username.value = panel.username;
  if (quality) quality.value = panel.snapshotQuality;

  renderCredentialsState();
  clearStatus();
  if (el.remove) el.remove.hidden = !panel.host;
  if (el.loading) el.loading.hidden = true;
  if (el.error) el.error.hidden = true;
  if (el.form) el.form.hidden = false;
  bindValidation();
  if (markClean) markSettingsFormClean('liveCamera');
}

// ── Draft / destination comparison ─────────────────────────────────────────────────────

function collectDraft() {
  return {
    host: fieldValue('live-camera-host').trim(),
    port: Number(fieldValue('live-camera-port').trim()),
    username: fieldValue('live-camera-username').trim(),
    // Passwords are byte-exact: never trimmed, and only ever read straight from the input.
    password: fieldValue('live-camera-password'),
    quality: draftSnapshotQuality()
  };
}

function draftSnapshotQuality() {
  const value = fieldValue('live-camera-quality');
  return SNAPSHOT_QUALITIES.has(value) ? value : DEFAULT_SNAPSHOT_QUALITY;
}

function destinationChanged() {
  const draft = collectDraft();
  return draft.host !== panel.host || draft.port !== Number(panel.port);
}

// ── Error copy (honest, never echoes a secret) ─────────────────────────────────────────

function configLoadErrorMessage(status, data) {
  if (status === 409) return 'Camera settings are still being updated. Retry before making changes.';
  if (status === 403) return 'Only the Owner can manage live camera settings.';
  if (status === 503) return 'Live camera settings are unavailable right now. Try again.';
  return data?.error || 'Live camera settings could not be loaded.';
}

function configWriteErrorMessage(status, data) {
  if (status === 403) return 'Only the Owner can manage live camera settings.';
  if (data?.code === 'CAMERA_CREDENTIAL_STORAGE_INSECURE') return 'The installation could not securely store the camera credential.';
  return data?.error || 'The live camera settings could not be saved.';
}

function cameraTestErrorMessage(data, status) {
  const code = data?.code;
  if (code === 'CAMERA_CERTIFICATE_CHANGED') return 'The camera certificate changed. Re-approve it before using live view.';
  if (code === 'CAMERA_LOCKED') return 'The camera locked sign-ins after a rejected attempt. Wait, then try again with the correct password.';
  if (code === 'CAMERA_AUTH_REJECTED') return 'The camera rejected that username or password.';
  if (code === 'CAMERA_TIMEOUT') return 'The camera did not respond in time.';
  if (code === 'CAMERA_UNREACHABLE') return 'The camera could not be reached on the network.';
  if (code === 'CAMERA_RESPONSE_INVALID') return 'The camera returned an unexpected response.';
  if (code === 'CAMERA_HOST_INVALID') return 'That address is not allowed. Use the camera’s private-LAN address.';
  if (code === 'CAMERA_PIN_NOT_CONFIGURED') return 'This camera’s certificate is not approved yet.';
  if (status === 403) return 'Only the Owner can test the camera connection.';
  if (status === 400) return data?.error || 'Add the camera address, username, and password before testing.';
  return data?.error || 'The camera connection could not be verified.';
}

// ── Network actions ────────────────────────────────────────────────────────────────────

async function readJson(response) {
  return response.json().catch(() => ({}));
}

function cameraOperation() {
  const terrarium = state().activeTerrarium;
  const generation = loadGeneration;
  const check = state().experimentalFeatures?.recordCheckGeneration;
  const isCurrent = () => Boolean(terrarium) && panel.terrarium === terrarium && panel.generation === generation &&
    terrarium === state().activeTerrarium && generation === loadGeneration && ownerAllowed() && !inDemoScope() && panel.sameActor();
  const canContinue = (interrupted = 'The account check interrupted this action. Review the settings and try again.') => {
    if (!isCurrent()) return false;
    const gate = state().experimentalFeatures;
    if (!gate?.recordCheckRequired && check === gate?.recordCheckGeneration) return true;
    setStatus(interrupted);
    return false;
  };
  return { terrarium, isCurrent, canContinue };
}

// A reload invalidates presentation, but cannot cancel a write already sent to the server.
async function writeConfig(terrarium, options) {
  const { isCurrent } = cameraOperation();
  const ctx = activeCtx;
  const sameActor = panel.sameActor;
  const { response, data } = await trackCameraWrite(terrarium, panel.revision, async () => {
    let response, data;
    try {
      const headers = { ...options.headers, [revisionHeader]: panel.revision };
      response = await call('fetch', `/api/cameras/${encodeURIComponent(terrarium)}/config`, { ...options, headers });
      data = await response.json();
      if (response.status === 409) throw new Error('Stale camera settings');
      // A gateway can fail while the upstream request is still in flight.
      if (response.status >= 500) throw new Error('Camera write was not confirmed');
      if (response.ok && ctx === activeCtx && sameActor() && ownerAllowed() && !inDemoScope()) {
        const revision = cameraRevision(response);
        if (isCurrent()) panel.revision = revision;
        (state().changedLiveCameras ||= new Set()).add(terrarium);
      }
      return { response, data };
    } catch (error) {
      // Transport failure does not mean the server rolled back. Only a fresh
      // config read can make this editor writable again.
      if (isCurrent()) {
        panel.generation = null;
        showLoadError(response?.status === 409
          ? 'Camera settings changed or are being updated. Retry to load the saved settings.'
          : 'The camera update outcome is unknown. Retry to reload the saved settings before making changes.');
      }
      throw error;
    }
  });
  if (!response.ok) throw new Error(configWriteErrorMessage(response.status, data));
  return data;
}

function putConfig(terrarium, body) {
  return writeConfig(terrarium, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  });
}

async function postTest(terrarium, body) {
  const response = await call('fetch', `/api/cameras/${encodeURIComponent(terrarium)}/test`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  });
  const data = await readJson(response);
  return { response, data };
}

async function saveCameraConfig() {
  const { terrarium, isCurrent } = cameraOperation();
  if (!isCurrent() || !recordWriteReady(activeCtx)) return;
  const validation = validateCameraForm({ includeCredentials: true });
  if (!validation.ok) {
    showToast(validation.message, 'error');
    return;
  }
  const draft = collectDraft();
  const hostChanged = destinationChanged();
  const hadPin = Boolean(panel.pinnedFingerprint);
  const body = {
    host: draft.host,
    port: draft.port,
    channel: CAMERA_CHANNEL,
    username: draft.username,
    snapshotQuality: draft.quality,
    // Omitting the password keeps the stored one; a changed destination drops the host-scoped pin
    // so the next Test performs trust-on-first-use for the new camera.
    pinnedFingerprint: hostChanged ? '' : panel.pinnedFingerprint
  };
  if (draft.password) body.password = draft.password;

  setBusy(true, 'save');
  try {
    const data = await putConfig(terrarium, body);
    if (!isCurrent()) return;
    renderConfig(data, { markClean: true });
    // A saved config with no approved fingerprint is not usable yet: live view fails closed with
    // CAMERA_PIN_NOT_CONFIGURED until the Owner runs Test connection, which pins the certificate
    // in the background.
    if (!panel.pinnedFingerprint) {
      const message = hostChanged && hadPin
        ? 'Saved. Camera address changed — run Test connection to pin the new certificate before live view works.'
        : 'Saved. Run Test connection to pin the camera’s certificate before live view works.';
      reportCameraResult(message, 'success', 'Camera saved. Run Test connection to pin the certificate.');
    } else {
      reportCameraResult('Live camera settings saved.', 'success');
    }
  } catch (err) {
    if (isCurrent()) {
      reportCameraResult(err.message, 'error');
    }
  } finally {
    if (isCurrent()) setBusy(false);
  }
}

// Background pinning: persist the fingerprint the TLS-only probe discovered against the tested
// destination, then verify. An already-stored password is preserved by omitting it; a freshly typed
// one is saved with the rest of the draft. Only the current editor can render the response.
function persistPinnedFingerprint(terrarium, fingerprint, draft) {
  const body = {
    host: draft.host,
    port: draft.port,
    channel: CAMERA_CHANNEL,
    username: draft.username,
    snapshotQuality: draft.quality,
    pinnedFingerprint: fingerprint
  };
  if (draft.password) body.password = draft.password;
  return putConfig(terrarium, body);
}

async function verifyConnection(terrarium, fingerprint, draft, isCurrent) {
  const body = { host: draft.host, port: draft.port, channel: CAMERA_CHANNEL, pinnedFingerprint: fingerprint };
  if (draft.username) body.username = draft.username;
  if (draft.password) body.password = draft.password;
  const { response, data } = await postTest(terrarium, body);
  if (!isCurrent()) return;
  if (response.ok && data && data.ok === true) {
    panel.pinnedFingerprint = typeof data.fingerprint === 'string' && data.fingerprint ? data.fingerprint : fingerprint;
    reportCameraResult('Connected. Camera certificate pinned.', 'success', 'Camera certificate pinned. Connection verified.');
    return;
  }
  // A later mismatch still fails closed: the honest changed-certificate copy keeps the explicit
  // Re-approve action, which clears the stale pin and re-runs discovery.
  const message = cameraTestErrorMessage(data, response.status);
  reportCameraResult(message, 'error', message, { withReapprove: data?.code === 'CAMERA_CERTIFICATE_CHANGED' });
}

async function testConnection() {
  const { terrarium, isCurrent, canContinue } = cameraOperation();
  if (!isCurrent() || !recordWriteReady(activeCtx)) return;
  const pinTrusted = Boolean(panel.pinnedFingerprint);
  // The first-time TLS-only probe sends no credential bytes, so only the destination is required
  // for it; credentials are validated before the pin is persisted.
  const validation = validateCameraForm({ includeCredentials: pinTrusted });
  if (!validation.ok) {
    showToast(validation.message, 'error');
    return;
  }
  // A pin is host-scoped: changing the address requires saving it first, then testing again.
  if (panel.host && destinationChanged()) {
    setStatus('⚠️ Save the new camera address, then Test connection to pin its certificate.');
    return;
  }
  setBusy(true, 'test');
  setStatus('Testing the camera connection…');
  try {
    const draft = collectDraft();
    const probeBody = { host: draft.host, port: draft.port, channel: CAMERA_CHANNEL };
    // Only send credential bytes when a fingerprint is already trusted (the verify branch). A
    // first-time TLS probe sends none, matching the server's zero-credential TOFU guarantee.
    if (pinTrusted) {
      if (draft.username) probeBody.username = draft.username;
      if (draft.password) probeBody.password = draft.password;
    }
    const { response, data } = await postTest(terrarium, probeBody);
    if (!isCurrent()) return;

    // Trust on first use: the probe above sent no credentials. Pin the discovered certificate in
    // the background, then continue straight to verification with credentials.
    if (data && data.requiresPinApproval === true) {
      if (!canContinue()) return;
      const fingerprint = typeof data.fingerprint === 'string' ? data.fingerprint : '';
      if (!fingerprint) {
        reportCameraResult('The camera did not return a certificate to pin. Try again.', 'error',
          'The camera did not return a certificate to pin.');
        return;
      }
      const credentialValidation = validateCameraForm({ includeCredentials: true, draft });
      if (!credentialValidation.ok) {
        setBusy(false);
        applyValidationResult(credentialValidation);
        setStatus('⚠️ Enter the camera username and password, then Test connection again to pin the certificate.');
        showToast(credentialValidation.message, 'error');
        return;
      }
      const saved = await persistPinnedFingerprint(terrarium, fingerprint, draft);
      if (!isCurrent()) return;
      renderConfig(saved, { markClean: true });
      if (panel.pinnedFingerprint !== fingerprint) {
        setStatus('⚠️ The camera address changed. Save it, then Test connection again to pin the certificate.');
        return;
      }
      if (!canContinue()) return;
      setStatus('Certificate pinned. Verifying the connection…');
      await verifyConnection(terrarium, fingerprint, draft, isCurrent);
      return;
    }

    if (response.ok && data && data.ok === true) {
      if (typeof data.fingerprint === 'string' && data.fingerprint) panel.pinnedFingerprint = data.fingerprint;
      reportCameraResult('Connection verified. Live view is ready for this enclosure.', 'success', 'Camera connection verified.');
      return;
    }
    const message = cameraTestErrorMessage(data, response.status);
    reportCameraResult(message, 'error', message, { withReapprove: data?.code === 'CAMERA_CERTIFICATE_CHANGED' });
  } catch (err) {
    if (!isCurrent()) return;
    const message = err?.message || 'The camera connection could not be tested.';
    reportCameraResult(message, 'error');
  } finally {
    if (isCurrent()) setBusy(false);
  }
}

async function reapproveCertificate() {
  const { terrarium, isCurrent, canContinue } = cameraOperation();
  if (!isCurrent() || !recordWriteReady(activeCtx)) return;
  const validation = validateCameraForm({ includeCredentials: true });
  if (!validation.ok) {
    showToast(validation.message, 'error');
    return;
  }
  if (destinationChanged()) {
    setStatus('⚠️ Save the new camera address before re-approving its certificate.');
    return;
  }
  setBusy(true, 'reapprove');
  try {
    const draft = collectDraft();
    const body = {
      host: draft.host,
      port: draft.port,
      channel: CAMERA_CHANNEL,
      username: draft.username,
      snapshotQuality: draft.quality,
      pinnedFingerprint: ''
    };
    if (draft.password) body.password = draft.password;
    const saved = await putConfig(terrarium, body);
    if (!isCurrent()) return;
    renderConfig(saved, { markClean: true });
  } catch (err) {
    if (!isCurrent()) return;
    reportCameraResult(err.message, 'error');
    setBusy(false);
    return;
  }
  setBusy(false);
  // The stale pin is cleared; Test connection now runs discovery and pins the new certificate.
  if (canContinue('The old certificate pin was cleared. After account verification, run Test connection to restore live view.')) {
    await testConnection();
  }
}

async function removeCameraConfig() {
  const { terrarium, isCurrent, canContinue } = cameraOperation();
  if (!isCurrent() || !recordWriteReady(activeCtx)) return;
  const name = call('getTerrariumName') || terrarium;
  const review = panel.removal = new AbortController();
  const confirmed = await call('showConfirmDialog', {
    title: 'Remove live camera configuration?',
    signal: review.signal,
    message: `This removes the saved host, username, password, and approved certificate for ${name}. Saved camera files, timelapse, and timeline history are not affected.`,
    icon: '⚠️',
    confirmLabel: 'Remove camera',
    cancelLabel: 'Keep camera',
    variant: 'danger'
  });
  if (panel.removal === review) panel.removal = null;
  if (!confirmed || review.signal.aborted || !canContinue()) return;
  setBusy(true, 'remove');
  try {
    await writeConfig(terrarium, { method: 'DELETE' });
    if (!isCurrent()) return;
    renderConfig({ configured: false, host: '', port: 443, username: '', hasPassword: false, pinnedFingerprint: '' }, { markClean: true });
    reportCameraResult('Live camera configuration removed.', 'success');
  } catch (err) {
    if (!isCurrent()) return;
    reportCameraResult(err.message, 'error');
  } finally {
    if (isCurrent()) setBusy(false);
  }
}

// ── Load / reset ───────────────────────────────────────────────────────────────────────

export function resetCameraLiveConfig() {
  panel.removal?.abort();
  panel = createPanelState();
  loadGeneration += 1;
  setBusy(false);
  const el = elements();
  if (!el.section) return;
  el.section.hidden = true;
  clearStatus();
  if (el.form) {
    el.form.hidden = true;
    el.form.reset();
    for (const id of CREDENTIAL_FIELD_IDS) {
      const field = doc().getElementById(id);
      if (!field) continue;
      field.value = '';
      clearFieldValidity(field);
    }
    if (el.savedUsername) el.savedUsername.textContent = '';
    if (el.credentialsSaved) el.credentialsSaved.hidden = true;
    markSettingsFormClean('liveCamera');
  }
  if (el.error) el.error.hidden = true;
  if (el.errorDetail) el.errorDetail.textContent = '';
  if (el.loading) { el.loading.hidden = false; el.loading.textContent = 'Loading live camera settings…'; }
}

export function loadCameraLiveConfig() {
  return loadCameraSettings(false);
}

async function loadCameraSettings(retry) {
  const el = elements();
  if (!el.section) return false;
  const generation = ++loadGeneration;
  setBusy(false);
  if (!ownerAllowed()) {
    resetCameraLiveConfig();
    return false;
  }
  if (inDemoScope()) {
    resetCameraLiveConfig();
    el.section.hidden = false;
    if (el.demoNote) el.demoNote.hidden = false;
    if (el.controls) el.controls.hidden = true;
    return false;
  }
  el.section.hidden = false;
  if (el.demoNote) el.demoNote.hidden = true;
  if (el.controls) el.controls.hidden = false;

  const terrarium = state().activeTerrarium;
  if (!terrarium) {
    showLoadError('Choose an enclosure to configure its live camera.');
    return false;
  }
  const sameActor = captureRecordActor(activeCtx);
  const isCurrent = () => generation === loadGeneration && sameActor()
    && terrarium === state().activeTerrarium
    && ownerAllowed()
    && !inDemoScope();
  showLoading();
  try {
    if (recoveryRevision(terrarium)) await waitForCameraWrite(terrarium);
    if (!isCurrent()) return false;
    const recovering = recoveryRevision(terrarium);
    // Recovery retires a revision on the server. Leave the marker in place
    // until the Owner explicitly retries with verified account authority.
    if (recovering && (!retry || !recordWriteReady(activeCtx))) {
      showLoadError(retry ? 'Verify your account first, then retry to reload the saved camera settings.'
        : 'The camera update outcome is unknown. Retry to check the saved settings before editing.');
      return false;
    }
    const url = `/api/cameras/${encodeURIComponent(terrarium)}/config`;
    const response = recovering
      ? await call('fetch', url, { headers: { 'X-Camera-Recover': recovering } })
      : await call('fetch', url);
    const data = await readJson(response);
    if (!isCurrent()) return false;
    if (!response.ok) throw new Error(configLoadErrorMessage(response.status, data));
    if (typeof data?.configured !== 'boolean') throw new Error('Live camera settings could not be read. Retry loading.');
    panel.revision = acceptSnapshot(terrarium, response, recovering);
    panel.terrarium = terrarium;
    panel.generation = generation;
    panel.sameActor = sameActor;
    renderConfig(data, { markClean: true });
    return true;
  } catch (err) {
    if (!isCurrent()) return false;
    showLoadError(err.message || 'Live camera settings could not be loaded.');
    return false;
  }
}

export function setupCameraLiveControls() {
  const el = elements();
  if (!el.form || el.form.dataset.liveCameraBound === 'true') return;
  el.form.dataset.liveCameraBound = 'true';
  el.form.addEventListener('submit', event => { event.preventDefault(); saveCameraConfig(); });
  el.test?.addEventListener('click', testConnection);
  el.remove?.addEventListener('click', removeCameraConfig);
  el.reapprove?.addEventListener('click', reapproveCertificate);
  el.credentialsChange?.addEventListener('click', revealCredentials);
  // Clear abandons an in-progress credential edit and never deletes the stored secret; deleting the
  // stored credential remains the confirmed Remove action.
  el.passwordClear?.addEventListener('click', cancelCredentialsEdit);
  el.retry?.addEventListener('click', () => loadCameraSettings(true));
}
