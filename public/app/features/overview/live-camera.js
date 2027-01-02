// Project Iris IR-03: the Overview card's opt-in live camera view.
//
// The live feed never autoplays. Each enclosure's card shows its existing saved snapshot and
// makes no camera request until the keeper activates that card's play control, which starts a
// bounded same-origin snapshot poll (`GET /api/cameras/:terrariumId/live`). Activation is per
// enclosure: starting one card never touches another, and every session tears down on tab
// blur/hidden/leave, modal switch, enclosure switch, and after an idle timeout. A failed live
// path falls back to the saved snapshot with explicit copy — a stale frame is never labelled live.
//
// The browser never contacts the camera: the URL below is a same-origin `/api/...` proxy path.
import { escapeAttr } from '../../domain/html-escape.js';
import { renderIcon } from '../../../components.js';
import { isAppIdle } from '../../core/idle-return.js';
import { displayClockOptions } from '../../core/clock-preference.js';
import { revokePhotoAccess } from '../../core/lightbox-recovery.js';

// Bounded cadence: one frame at a time (a frame is only requested after the previous one settled),
// so a table full of cards cannot overlap requests and a phone on cellular cannot hammer the camera.
const LIVE_FRAME_INTERVAL_MS = 5000;
// Stop an unattended live view well before the app-wide 4h idle reload so it cannot poll forever.
const LIVE_IDLE_TIMEOUT_MS = 5 * 60 * 1000;
const MAX_TRANSIENT_FAILURES = 3;
const OWNER_ROLES = new Set(['owner', 'admin']);

// Camera faults that may clear on their own get a few bounded retries; everything else is a
// configuration/credential/certificate problem that polling cannot fix, so it stops immediately.
const TRANSIENT_CODES = new Set(['CAMERA_TIMEOUT', 'CAMERA_UNREACHABLE', 'CAMERA_RESPONSE_INVALID']);
// These need the Owner to change something in Settings, so the card can offer a direct link.
const FIXABLE_CODES = new Set(['CAMERA_NOT_CONFIGURED', 'CAMERA_CREDENTIAL_MISSING', 'CAMERA_PIN_NOT_CONFIGURED', 'CAMERA_CERTIFICATE_CHANGED', 'CAMERA_AUTH_REJECTED', 'CAMERA_HOST_INVALID']);

const IDLE_COPY = 'Live view stopped after inactivity. Activate it again to keep watching.';

// IR-06 live monitor mode: an install-wide Owner setting makes the Overview auto-start live view
// for every eligible camera. Starts are ramped: at most this many first-frame requests are in
// flight at once, spaced by this stagger, so a wall of 10+ cameras does not log in all at once.
const MONITOR_MAX_CONCURRENT_DEFAULT = 3;
const MONITOR_STAGGER_MS_DEFAULT = 400;

const sessions = new Map();
let activeCtx = null;
let globalsBound = false;
let lastModalOpen = false;

// Monitor-mode state. `monitorEnabled` mirrors the install setting; `monitorStopped`/`monitorFailed`
// remember cards the keeper stopped or that failed fatally so a re-render does not retry them.
// `overviewLoaded` gates the banner: it is a property of a finished Overview, so it must not appear
// while the grid is still in its loading state, before the persisted setting and grid are known.
let monitorEnabled = false;
let monitorPaused = false;
let overviewLoaded = false;
let monitorQueue = [];
let monitorInFlight = 0;
let monitorStaggerTimer = null;
let monitorRead = null;
let blurred = false;
let needsMonitorRead = false;
const monitorStopped = new Set();
const monitorFailed = new Set();
// Per-tile fallback that must outlive its session: a fatal failure deletes the `sessions` entry, but
// its honest status and Owner recovery affordance ("Camera settings") have to survive the monitor
// bar's periodic re-sync (a later tile settling, Pause/Resume, a re-render) or the shortcut vanishes.
// Populated by `stopSession`, consulted by `renderSession`/`applyMonitorTileState`, and cleared when a
// tile goes live again or monitor mode is toggled/resumed.
const fallbacks = new Map();

function docOf(ctx = activeCtx) { return ctx?.deps?.document || (typeof document !== 'undefined' ? document : null); }
function winOf(ctx = activeCtx) { return ctx?.deps?.window || (typeof window !== 'undefined' ? window : null); }

function isOwner(ctx = activeCtx) {
  const role = typeof ctx?.deps?.currentRole === 'function' ? ctx.deps.currentRole() : 'owner';
  return OWNER_ROLES.has(role);
}

// Demo/Arcadia never offers a real live feed (docs/features/live-camera.md, `demo` state).
function isDemoScope(ctx) {
  if (ctx?.state?.experimentalFeatures?.scopeChanged) return true;
  if (ctx?.state?.demoModeActive === true) return true;
  return (typeof ctx?.deps?.currentRole === 'function' ? ctx.deps.currentRole() : 'owner') === 'demo';
}

export function liveCameraEnabled(ctx, item = {}) {
  const enclosure = item.terrarium || {};
  // A stored live-camera configuration is what makes the control real. The Overview payload reports
  // it keeper-safely as `has_live_camera` (never host/credentials); the registry's FTP `has_camera`
  // flag is a separate file-ingestion capability and must not gate live view. An enclosure without a
  // stored live config is simply not offered the control.
  return enclosure.has_live_camera === true && Boolean(enclosure.id) && !isDemoScope(ctx);
}

function canStream(ctx) {
  const doc = docOf(ctx);
  return !blurred && !ctx.state.experimentalFeatures?.recordCheckRequired
    && !isDemoScope(ctx) && !doc?.hidden && doc?.visibilityState !== 'hidden'
    && !doc?.body.classList.contains('modal-open') && doc?.getElementById('tab-overview')?.classList.contains('active');
}

function nowClockText() {
  // Minute precision keeps the live bar on one line even at 320px; seconds are not useful here and
  // would only be truncated. The keeper's 12/24-hour preference is preserved.
  const options = { ...displayClockOptions(), hour: 'numeric', minute: '2-digit' };
  try { return new Date().toLocaleTimeString(undefined, options); }
  catch { return new Date().toLocaleTimeString(); }
}

function createObjectUrl(blob) {
  if (typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function') {
    try { return URL.createObjectURL(blob); } catch (_) { /* Fall through to no preview. */ }
  }
  return '';
}

function revokeObjectUrl(url) {
  if (url && typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
    try { URL.revokeObjectURL(url); } catch (_) { /* Already revoked. */ }
  }
}

// ── Keeper-facing copy ─────────────────────────────────────────────────────────────────

function liveFailureCopy(code) {
  switch (code) {
    case 'CAMERA_NOT_CONFIGURED': return 'Live view is not set up for this enclosure. The Owner can enable it in Settings → Setup & Hardware.';
    case 'CAMERA_CREDENTIAL_MISSING': return 'Live view needs camera credentials. The Owner can finish setup in Settings → Setup & Hardware.';
    case 'CAMERA_PIN_NOT_CONFIGURED': return 'Live view needs the camera certificate approved. The Owner can run Test connection in Settings → Setup & Hardware.';
    case 'CAMERA_CERTIFICATE_CHANGED': return 'The camera certificate changed. Live view stays off until the Owner re-approves it in Settings → Setup & Hardware.';
    case 'CAMERA_AUTH_REJECTED': return 'The camera rejected its sign-in. The Owner can check the credentials in Settings → Setup & Hardware.';
    case 'CAMERA_HOST_INVALID': return 'The saved camera address is not allowed. The Owner can review it in Settings → Setup & Hardware.';
    case 'CAMERA_LOCKED': return 'The camera is temporarily locked after a rejected sign-in · Showing last saved snapshot.';
    case 'CAMERA_CONFIG_UNAVAILABLE': return 'Live view settings are unavailable right now · Showing last saved snapshot.';
    case 'CAMERA_CREDENTIAL_STORAGE_INSECURE': return 'Camera settings could not be read securely · Showing last saved snapshot.';
    case 'CAMERA_TIMEOUT': return 'The camera did not respond in time · Showing last saved snapshot.';
    case 'CAMERA_UNREACHABLE': return 'The camera could not be reached · Showing last saved snapshot.';
    case 'CAMERA_RESPONSE_INVALID': return 'The camera returned an unexpected response · Showing last saved snapshot.';
    default: return 'Live feed unavailable · Showing last saved snapshot.';
  }
}

// ── Card markup ────────────────────────────────────────────────────────────────────────

export function overviewLivePlayMarkup(ctx, item = {}) {
  if (!liveCameraEnabled(ctx, item)) return '';
  const { id, name } = item.terrarium;
  return `<button type="button" class="btn secondary overview-live-toggle overview-live-play" data-overview-live data-terrarium="${escapeAttr(id)}" aria-pressed="false" aria-label="Play live view for ${escapeAttr(name || id)}"${monitorEnabled ? ' hidden' : ''}>${renderIcon('play')}<span class="visually-hidden">Play live view</span></button>`;
}

export function overviewLiveControlsMarkup(ctx, item = {}) {
  if (!liveCameraEnabled(ctx, item)) return '';
  const enclosure = item.terrarium || {};
  const id = enclosure.id;
  const title = enclosure.name || id;
  // Share the Camera heading's existing space; idle tiles never reserve a controls band.
  return `<div class="overview-live-bar" data-overview-live-bar hidden data-terrarium="${escapeAttr(id)}">
    <div class="overview-live-meta"><span class="overview-live-indicator" data-overview-live-badge hidden>LIVE</span><span class="overview-live-time evidence-meta" data-overview-live-time></span></div>
    <div class="overview-live-actions">${isOwner(ctx) ? `<button type="button" class="btn secondary small overview-live-settings" data-overview-live-settings data-terrarium="${escapeAttr(id)}" data-terrarium-name="${escapeAttr(title)}" aria-label="Open camera settings for ${escapeAttr(title)}" hidden>Camera settings</button>` : ''}</div>
  </div>`;
}

// Honest fallback copy stays below the image and controls, never covering camera evidence.
export function overviewLiveStatusMarkup() {
  return '<p class="overview-live-status" data-overview-live-status role="status" aria-live="polite" hidden></p><button type="button" class="btn tertiary small overview-live-troubleshoot" data-overview-live-troubleshoot hidden>Troubleshoot camera</button>';
}

// ── DOM helpers ────────────────────────────────────────────────────────────────────────

function findCard(ctx, id) {
  const doc = docOf(ctx);
  if (!doc) return null;
  for (const card of doc.querySelectorAll('#overview-grid .overview-card')) {
    if (card.dataset.enclosure === id) return card;
  }
  return null;
}

function parts(ctx, id, card = findCard(ctx, id)) {
  if (!card) return null;
  const camera = card.querySelector('[data-overview-camera]') || card;
  return {
    card,
    camera,
    media: camera.querySelector('.overview-camera-media'),
    actions: camera.querySelector('.overview-live-actions'),
    snapshot: camera.querySelector('[data-overview-snapshot-frame]'),
    liveFrame: camera.querySelector('[data-overview-live-frame]'),
    image: camera.querySelector('[data-overview-live-image]'),
    imageButton: camera.querySelector('[data-overview-live-frame] .evidence-image-button'),
    badge: camera.querySelector('[data-overview-live-badge]'),
    time: camera.querySelector('[data-overview-live-time]'),
    bar: camera.querySelector('[data-overview-live-bar]'),
    toggle: camera.querySelector('[data-overview-live]'),
    settings: camera.querySelector('[data-overview-live-settings]'),
    status: camera.querySelector('[data-overview-live-status]'),
    troubleshoot: camera.querySelector('[data-overview-live-troubleshoot]')
  };
}

function renderSession(ctx, session, card) {
  const el = parts(ctx, session.id, card);
  if (!el) return;
  const showing = Boolean(session.showingLive && session.objectUrl && session.photoEpoch === ctx.state.photoAccessEpoch);
  const settingsVisible = session.settingsVisible && isOwner(ctx);
  const focused = docOf(ctx)?.activeElement;

  if (el.liveFrame) el.liveFrame.hidden = !showing;
  if (el.snapshot) el.snapshot.hidden = showing;
  if (el.badge) el.badge.hidden = !showing;
  if (el.time) el.time.textContent = showing ? session.timeText : '';
  if (el.toggle) {
    const label = session.active ? 'Stop live view' : 'Play live view';
    const destination = session.active ? el.actions : el.media;
    // Keep one native control (never inside the photo button). Moving it can blur focus in browsers,
    // so restore focus after the move only if the keeper was already using this control.
    if (destination && el.toggle.parentElement !== destination) destination.append(el.toggle);
    el.toggle.classList.toggle('overview-live-play', !session.active);
    el.toggle.classList.toggle('overview-live-stop', session.active);
    el.toggle.classList.toggle('tertiary', session.active);
    el.toggle.classList.toggle('secondary', !session.active);
    el.toggle.innerHTML = session.active ? 'Stop' : `${renderIcon('play')}<span class="visually-hidden">Play live view</span>`;
    el.toggle.setAttribute('aria-pressed', session.active ? 'true' : 'false');
    el.toggle.setAttribute('aria-label', `${label} for ${session.title}`);
    // Monitor mode owns starting; paused, queued, failed and hand-stopped tiles never offer play.
    el.toggle.hidden = monitorEnabled && !session.active;
  }
  if (el.bar) el.bar.hidden = !session.active && !settingsVisible;
  if (focused === el.toggle || (focused === el.imageButton && !showing)) {
    const focusTarget = el.toggle.hidden ? el.snapshot?.querySelector('button') || el.camera : el.toggle;
    focusTarget?.focus({ preventScroll: true });
  }
  if (el.status) {
    el.status.textContent = session.statusText || '';
    el.status.hidden = !session.statusText;
  }
  // The Owner's Settings action only appears when the meta (badge/time) is already cleared, and the
  // action row never wraps, so revealing it cannot reflow the row or the card.
  if (el.settings) el.settings.hidden = !settingsVisible;
  const errorCode = session.errorCode || '';
  if (el.troubleshoot) {
    const showTroubleshoot = Boolean(!session.active && errorCode);
    el.troubleshoot.hidden = !showTroubleshoot;
    el.troubleshoot.dataset.terrarium = session.id;
    el.troubleshoot.dataset.triggerCode = errorCode;
  }
  if ((focused === el.troubleshoot || focused === el.settings) && focused.hidden) {
    (el.toggle.hidden ? el.camera : el.toggle).focus({ preventScroll: true });
  }

  if (showing && el.image) {
    el.image.src = session.objectUrl;
    el.image.hidden = false;
    const error = el.liveFrame?.querySelector('.evidence-thumbnail-error');
    if (error) {
      error.hidden = true;
      error.textContent = 'Live frame unavailable · Open photo';
    }
  }
  if (el.imageButton) {
    if (showing && session.frameUrl) {
      el.imageButton.removeAttribute('aria-disabled');
      el.imageButton.setAttribute('aria-label', `${session.title} live camera frame`);
      el.imageButton.dataset.photoEpoch = String(session.photoEpoch || 0);
      el.imageButton.dataset.evidenceOriginal = session.frameUrl;
      el.imageButton.dataset.caption = `${session.title} live camera · ${session.timeText}`;
    } else {
      delete el.imageButton.dataset.evidenceOriginal;
      delete el.imageButton.dataset.caption;
    }
  }
}

// Re-apply live session state after the Overview grid re-renders (background refresh, pagination).
export function syncLiveCameraCards(ctx = activeCtx) {
  if (!ctx) return;
  syncLiveCameraAccess(ctx);
  const eligible = new Set(eligibleMonitorIds(docOf(ctx)));
  monitorQueue = monitorQueue.filter(id => eligible.has(id));
  for (const id of ctx.state.changedLiveCameras || []) {
    monitorFailed.delete(id);
    fallbacks.delete(id);
  }
  ctx.state.changedLiveCameras?.clear();
  for (const session of [...sessions.values()]) {
    if (!eligible.has(session.id) || !canStream(ctx)) stopSession(ctx, session.id, {});
    else renderSession(ctx, session);
  }
  applyMonitorTileState(ctx);
}

// ── Session lifecycle ──────────────────────────────────────────────────────────────────

function stopSession(ctx, id, { statusText = '', settingsVisible = false, errorCode = '' } = {}) {
  const session = sessions.get(id);
  if (!session) return;
  session.active = false;
  const win = winOf(ctx);
  if (session.timer && win) win.clearTimeout(session.timer);
  session.timer = null;
  if (session.controller) {
    try { session.controller.abort(); } catch (_) { /* Already settled. */ }
  }
  session.controller = null;
  revokeObjectUrl(session.objectUrl);
  session.objectUrl = '';
  sessions.delete(id);
  session.statusText = statusText || '';
  session.settingsVisible = settingsVisible;
  session.errorCode = errorCode || '';
  session.showingLive = false;
  // The session entry is gone, so stash any honest fallback for the monitor bar's later re-syncs.
  if (session.statusText || session.settingsVisible || session.errorCode) {
    fallbacks.set(id, { statusText: session.statusText, settingsVisible: session.settingsVisible, errorCode: session.errorCode });
  } else {
    fallbacks.delete(id);
  }
  renderSession(ctx, session);
  if (session.initialPending) settleMonitorSlot(ctx, session);
  else if (monitorEnabled) updateOverviewMonitorBar(ctx);
}

export function stopLiveCameraFeeds() {
  const ctx = activeCtx;
  const left = !docOf(ctx)?.getElementById('tab-overview')?.classList.contains('active') || isDemoScope(ctx);
  if (left || blurred) {
    needsMonitorRead = true;
    monitorRead?.controller.abort();
    monitorRead = null;
  }
  if (left) overviewLoaded = false;
  resetMonitorSchedule(ctx);
  for (const id of [...sessions.keys()]) stopSession(ctx, id, {});
  updateOverviewMonitorBar(ctx);
}

function stopLiveCameraFeed(id) {
  if (!sessions.has(id)) return false;
  stopSession(activeCtx, id, {});
  return true;
}

function isIdle(ctx) {
  if (typeof ctx?.deps?.isIdle === 'function') return ctx.deps.isIdle();
  return isAppIdle(Date.now, LIVE_IDLE_TIMEOUT_MS);
}

function schedule(ctx, session) {
  if (!session.active) return;
  if (!findCard(ctx, session.id)) { stopSession(ctx, session.id, {}); return; }
  const win = winOf(ctx);
  if (!win) return;
  const intervalMs = Number(ctx?.deps?.liveFrameIntervalMs) || LIVE_FRAME_INTERVAL_MS;
  session.timer = win.setTimeout(() => {
    session.timer = null;
    if (!session.active) return;
    if (!findCard(ctx, session.id)) { stopSession(ctx, session.id, {}); return; }
    if (!canStream(ctx)) { stopSession(ctx, session.id, {}); return; }
    if (isIdle(ctx)) { stopSession(ctx, session.id, { statusText: IDLE_COPY, settingsVisible: false }); return; }
    fetchFrame(ctx, session);
  }, intervalMs);
}

function handleFailure(ctx, session, code) {
  const transient = TRANSIENT_CODES.has(code) || code === '';
  session.failures += 1;
  // A camera fault that may clear on its own gets a bounded number of attempts; once exhausted
  // (or immediately for a configuration problem) the feed stops rather than hammering the camera.
  if (transient && session.failures < MAX_TRANSIENT_FAILURES) {
    session.showingLive = false;
    session.statusText = liveFailureCopy(code);
    session.settingsVisible = false;
    renderSession(ctx, session);
    if (monitorEnabled) updateOverviewMonitorBar(ctx);
    schedule(ctx, session);
    return;
  }
  // A fatal fault on an auto-started tile keeps its honest fallback and is not retried on the next
  // re-render, so one unreachable camera cannot churn logins while the rest of the wall runs.
  if (session.monitor) monitorFailed.add(session.id);
  stopSession(ctx, session.id, {
    statusText: liveFailureCopy(code),
    settingsVisible: FIXABLE_CODES.has(code) && isOwner(ctx),
    errorCode: code || 'CAMERA_UNREACHABLE'
  });
}

async function decodeFrame(url, signal) {
  const image = new Image();
  const cancel = () => { image.src = ''; };
  signal?.addEventListener('abort', cancel, { once: true });
  try {
    image.src = url;
    await image.decode();
    return !signal?.aborted;
  } catch {
    return false;
  } finally {
    signal?.removeEventListener('abort', cancel);
  }
}

async function fetchFrame(ctx, session) {
  if (!session.active) return;
  if (!findCard(ctx, session.id)) { stopSession(ctx, session.id, {}); return; }
  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  session.controller = controller;
  const frame = ++session.frameCount;
  const access = ctx.state.photoAccessEpoch;
  const url = `/api/cameras/${encodeURIComponent(session.id)}/live?frame=${frame}`;
  const win = winOf(ctx);
  let frameTimeoutTimer = null;
  let timedOut = false;
  if (win && controller) {
    const intervalMs = Number(ctx?.deps?.liveFrameIntervalMs) || LIVE_FRAME_INTERVAL_MS;
    const timeoutMs = Number(ctx?.deps?.liveFrameTimeoutMs) || (intervalMs * 2);
    frameTimeoutTimer = win.setTimeout(() => {
      timedOut = true;
      try { controller.abort(); } catch (_) {}
    }, timeoutMs);
    controller.signal.addEventListener('abort', () => win.clearTimeout(frameTimeoutTimer), { once: true });
  }
  try {
    const response = await ctx.deps.fetch(url, {
      signal: controller ? controller.signal : undefined,
      cache: 'no-store'
    });
    if (!session.active) return;
    if (!findCard(ctx, session.id)) { stopSession(ctx, session.id, {}); return; }
    if (!response.ok) {
      if ([401, 403].includes(response.status)) revokePhotoAccess(ctx);
      let payload = {};
      try { payload = await response.json(); } catch (_) { /* Non-JSON error body. */ }
      if (!session.active) return;
      handleFailure(ctx, session, payload?.code || '');
      return;
    }
    const blob = await response.blob();
    if (!session.active) return;
    if (!findCard(ctx, session.id)) { stopSession(ctx, session.id, {}); return; }
    const objectUrl = createObjectUrl(blob);
    // Keep the old frame until the browser has decoded the replacement. The
    // camera proxy can reject a bad header but cannot verify the entire JPEG.
    const decoded = objectUrl && !timedOut && await decodeFrame(objectUrl, controller?.signal);
    if (access !== ctx.state.photoAccessEpoch && session.active) {
      revokeObjectUrl(objectUrl);
      return stopSession(ctx, session.id, {});
    }
    if (!decoded || !session.active || !canStream(ctx) || !findCard(ctx, session.id)) {
      revokeObjectUrl(objectUrl);
      if (!session.active) return;
      if (!canStream(ctx) || !findCard(ctx, session.id)) stopSession(ctx, session.id, {});
      else handleFailure(ctx, session, timedOut ? 'CAMERA_TIMEOUT' : 'CAMERA_RESPONSE_INVALID');
      return;
    }
    // Hand the new frame to the <img> before releasing the previous object URL. Revoking first can
    // blank a tile between polls (the wall screenshots showed black tiles): the browser may still be
    // painting the old blob URL when it is revoked. `renderSession` below sets the new `src`; only
    // then does the old URL become unreferenced and safe to revoke.
    const previousUrl = session.objectUrl;
    session.objectUrl = objectUrl;
    session.photoEpoch = access;
    session.frameUrl = url;
    const wasLive = session.showingLive;
    session.showingLive = true;
    session.failures = 0;
    session.timeText = `Updated ${nowClockText()}`;
    session.statusText = '';
    session.settingsVisible = false;
    fallbacks.delete(session.id);
    renderSession(ctx, session);
    if (monitorEnabled && wasLive !== session.showingLive) updateOverviewMonitorBar(ctx);
    if (previousUrl) revokeObjectUrl(previousUrl);
    schedule(ctx, session);
  } catch (error) {
    if (!session.active) return;
    if (timedOut) {
      handleFailure(ctx, session, 'CAMERA_TIMEOUT');
      return;
    }
    if (error?.name === 'AbortError') return;
    handleFailure(ctx, session, '');
  } finally {
    if (frameTimeoutTimer && win) win.clearTimeout(frameTimeoutTimer);
    session.controller = null;
    if (session.monitor) settleMonitorSlot(ctx, session);
  }
}

function startSession(ctx, id, { monitor = false } = {}) {
  if (sessions.has(id) || !canStream(ctx)) return null;
  const card = findCard(ctx, id);
  if (!card?.querySelector('[data-overview-live]')) return null;
  const title = card?.querySelector('.overview-card-heading h3')?.textContent || id;
  const session = {
    id,
    title,
    monitor,
    active: true,
    failures: 0,
    frameCount: 0,
    // A monitor start holds one ramp slot until its first frame settles.
    initialPending: monitor,
    objectUrl: '',
    frameUrl: '',
    timeText: '',
    statusText: 'Starting live view…',
    settingsVisible: false,
    showingLive: false,
    controller: null,
    timer: null
  };
  sessions.set(id, session);
  // A fresh start supersedes any fallback left by an earlier failed session.
  fallbacks.delete(id);
  renderSession(ctx, session);
  fetchFrame(ctx, session);
  return session;
}

// ── Live monitor mode (IR-06) ───────────────────────────────────────────────────────────

function monitorMaxConcurrent(ctx) {
  const value = Number(ctx?.deps?.liveMonitorMaxConcurrent);
  return Number.isFinite(value) && value >= 1 ? Math.min(Math.floor(value), 8) : MONITOR_MAX_CONCURRENT_DEFAULT;
}

function monitorStaggerMs(ctx) {
  const value = Number(ctx?.deps?.liveMonitorStaggerMs);
  return Number.isFinite(value) && value >= 0 ? value : MONITOR_STAGGER_MS_DEFAULT;
}

// Eligible tiles are exactly the rendered cards that carry the live control (liveCameraEnabled
// already requires a stored live config via `has_live_camera` and excludes Demo scope; the FTP
// `has_camera` flag does not gate it).
function eligibleMonitorIds(doc) {
  const ids = [];
  for (const card of doc.querySelectorAll('#overview-grid .overview-card[data-enclosure]')) {
    if (card.querySelector('[data-overview-live]')) ids.push(card.dataset.enclosure);
  }
  return ids;
}

function countMonitorSessions() {
  let count = 0;
  for (const session of sessions.values()) if (session.active && session.showingLive && session.objectUrl) count += 1;
  return count;
}

export function syncLiveCameraAccess(ctx) {
  const doc = docOf(ctx);
  const panel = doc?.getElementById('overview-camera-check');
  if (!panel) return;
  const gate = ctx.state.experimentalFeatures;
  const retry = doc.getElementById('btn-overview-camera-recheck');
  const status = doc.getElementById('overview-camera-check-status');
  const checking = Boolean(gate?.recordProbe);
  const needed = gate?.recordCheckRequired && !isDemoScope(ctx) && doc.querySelector('#overview-grid [data-overview-live]');
  if (!needed && doc.activeElement === retry) doc.getElementById('tab-overview-heading')?.focus();
  panel.hidden = !needed;
  retry.hidden = !needed || (checking && doc.activeElement !== retry);
  retry.setAttribute('aria-disabled', String(checking));
  status.textContent = !needed ? '' : checking ? 'Checking your account before starting live cameras…'
    : 'Live view is paused. Recheck your account to use the cameras.';
}

function monitorBar(ctx) {
  const doc = docOf(ctx);
  return {
    bar: doc?.getElementById('overview-monitor-bar') || null,
    text: doc?.getElementById('overview-monitor-text') || null,
    toggle: doc?.getElementById('btn-overview-monitor-toggle') || null
  };
}

// Keep every rendered tile's live controls consistent with monitor mode. `renderSession` owns the
// cards that have a session; this covers the tiles that do not (queued, hand-stopped, or freshly
// rendered) so a monitor toggle never leaves a stale play control behind. A tile whose
// session already stopped with a fixable failure keeps its fallback affordance via `fallbacks`.
function applyMonitorTileState(ctx = activeCtx) {
  const doc = docOf(ctx);
  if (!doc) return;
  for (const card of doc.querySelectorAll('#overview-grid .overview-card[data-enclosure]')) {
    const id = card.dataset.enclosure;
    const toggle = card.querySelector('[data-overview-live]');
    if (!toggle || sessions.has(id)) continue;
    const title = card.querySelector('.overview-card-heading h3')?.textContent || id;
    renderSession(ctx, { id, title, active: false, ...fallbacks.get(id) }, card);
  }
}

// The Overview owns when the banner may appear: only once it has finished loading and the persisted
// setting is known. Called from `loadOverview` around its loading and settled states.
export function setOverviewLoaded(loaded, ctx = activeCtx) {
  overviewLoaded = loaded === true;
  updateOverviewMonitorBar(ctx);
}

// The banner exists only while the persisted install setting is genuinely on and the Overview has
// finished loading. When it is on but no rendered enclosure carries a live camera, the copy says so
// plainly instead of implying a live wall exists, and the Pause control is hidden because there is
// nothing running to pause.
function updateOverviewMonitorBar(ctx = activeCtx) {
  const { bar, text, toggle } = monitorBar(ctx);
  if (!bar) return;
  const active = monitorEnabled && overviewLoaded && !isDemoScope(ctx);
  bar.hidden = !active;
  if (!active) return;
  const doc = docOf(ctx);
  const eligible = doc ? eligibleMonitorIds(doc).length : 0;
  const live = countMonitorSessions();
  const pending = monitorQueue.length + monitorInFlight;
  let message;
  if (monitorPaused) message = `Live monitor mode paused · ${live} live`;
  else if (pending > 0) message = `Live monitor mode · starting live view (${live} live, ${pending} to start)`;
  else if (live > 0) message = `Live monitor mode · ${live} live`;
  else if (eligible === 0) message = 'Live monitor mode is on · no enclosure has a live camera set up yet';
  else message = 'Live monitor mode is on · no live view available';
  if (text && text.textContent !== message) text.textContent = message;
  if (toggle) {
    const showToggle = eligible > 0;
    toggle.hidden = !showToggle;
    if (showToggle) {
      const label = monitorPaused ? 'Resume' : 'Pause';
      toggle.textContent = label;
      toggle.setAttribute('aria-pressed', monitorPaused ? 'true' : 'false');
      toggle.setAttribute('aria-label', monitorPaused ? 'Resume live monitor mode' : 'Pause live monitor mode');
    }
  }
}

function resetMonitorSchedule(ctx = activeCtx) {
  monitorQueue = [];
  monitorInFlight = 0;
  const win = winOf(ctx);
  if (monitorStaggerTimer && win) win.clearTimeout(monitorStaggerTimer);
  monitorStaggerTimer = null;
}

// A monitor start holds one ramp slot until its first frame settles (success or handled failure).
function settleMonitorSlot(ctx, session) {
  if (!session?.initialPending) return;
  session.initialPending = false;
  monitorInFlight = Math.max(0, monitorInFlight - 1);
  updateOverviewMonitorBar(ctx);
  // pumpMonitorQueue applies the enabled/paused/demo/hidden guards, so a slot freed during teardown
  // or a pause simply does not start anything.
  pumpMonitorQueue(ctx);
}

function pumpMonitorQueue(ctx) {
  if (!monitorEnabled || monitorPaused || monitorRead || needsMonitorRead || !overviewLoaded || !canStream(ctx) || isIdle(ctx)) return;
  if (monitorStaggerTimer) return;
  if (monitorInFlight >= monitorMaxConcurrent(ctx)) return;
  const id = monitorQueue.shift();
  if (id === undefined) { updateOverviewMonitorBar(ctx); return; }
  if (sessions.has(id) || monitorStopped.has(id) || monitorFailed.has(id)) { pumpMonitorQueue(ctx); return; }
  monitorInFlight += 1;
  if (!startSession(ctx, id, { monitor: true })) {
    monitorInFlight--;
    pumpMonitorQueue(ctx);
    return;
  }
  const win = winOf(ctx);
  const stagger = monitorStaggerMs(ctx);
  if (win && stagger > 0) {
    monitorStaggerTimer = win.setTimeout(() => { monitorStaggerTimer = null; pumpMonitorQueue(ctx); }, stagger);
  } else {
    pumpMonitorQueue(ctx);
  }
}

// Queue every eligible tile that is not already live, stopped by the keeper, or failed. The banner
// is refreshed first, so it always reflects the persisted setting and the current grid (including
// when the setting is off, paused, or demo-scoped, where it stays hidden).
export function scheduleMonitorFromGrid(ctx = activeCtx) {
  if (!ctx) return;
  updateOverviewMonitorBar(ctx);
  if (!monitorEnabled || monitorPaused || monitorRead || needsMonitorRead || !overviewLoaded || !canStream(ctx) || isIdle(ctx)) return;
  const doc = docOf(ctx);
  for (const id of eligibleMonitorIds(doc)) {
    if (sessions.has(id) || monitorStopped.has(id) || monitorFailed.has(id)) continue;
    if (!monitorQueue.includes(id)) monitorQueue.push(id);
  }
  pumpMonitorQueue(ctx);
  updateOverviewMonitorBar(ctx);
}

// Overview activation: read the install setting (Keeper-readable) and start the wall if enabled.
export async function startLiveMonitorMode(ctx = activeCtx) {
  if (!ctx || ctx.state.experimentalFeatures?.recordCheckRequired) return false;
  activeCtx = ctx;
  if (isDemoScope(ctx)) {
    syncLiveMonitorMode(false);
    return false;
  }
  const generation = ctx.state.experimentalFeatures?.recordCheckGeneration;
  if (monitorRead?.ctx === ctx && monitorRead.generation === generation) return monitorRead.promise;
  monitorRead?.controller.abort();
  const read = { ctx, generation, controller: new AbortController() };
  monitorRead = read;
  read.promise = (async () => {
    let enabled = false;
    try {
      const response = await ctx.deps.fetch('/api/live-monitor-mode', { signal: read.controller.signal });
      const data = response && response.ok ? await response.json().catch(() => ({})) : {};
      enabled = data?.enabled === true;
    } catch (_) { /* Leave auto-start off. */ }
    if (monitorRead !== read) return false;
    monitorRead = null;
    if (ctx.state.experimentalFeatures?.recordCheckRequired || generation !== ctx.state.experimentalFeatures?.recordCheckGeneration) {
      needsMonitorRead = true;
      return false;
    }
    needsMonitorRead = false;
    if (isDemoScope(ctx)) enabled = false;
    if (enabled !== monitorEnabled) {
      syncLiveMonitorMode(enabled);
      return monitorEnabled;
    }
    // A same-setting Overview activation only starts tiles the keeper has not stopped by hand and
    // that have not failed: those stay stopped until monitor mode is toggled or resumed, matching
    // the contract. A fresh page load resets this module state naturally.
    updateOverviewMonitorBar(ctx);
    if (monitorEnabled && !monitorPaused) scheduleMonitorFromGrid(ctx);
    return monitorEnabled;
  })();
  return read.promise;
}

function stopMonitorSessions(ctx = activeCtx) {
  for (const id of [...sessions.keys()]) {
    if (sessions.get(id)?.monitor) stopSession(ctx, id, {});
  }
}

export function pauseLiveMonitorMode() {
  monitorPaused = true;
  resetMonitorSchedule(activeCtx);
  stopMonitorSessions(activeCtx);
  updateOverviewMonitorBar(activeCtx);
}

export function resumeLiveMonitorMode() {
  monitorPaused = false;
  monitorStopped.clear();
  monitorFailed.clear();
  fallbacks.clear();
  applyMonitorTileState();
  scheduleMonitorFromGrid(activeCtx);
  updateOverviewMonitorBar(activeCtx);
}

// Settings propagation: enabling starts the wall; disabling stops only the auto-started tiles and
// leaves any manually opened live view running.
export function syncLiveMonitorMode(enabled) {
  const ctx = activeCtx;
  monitorRead?.controller.abort();
  monitorRead = null;
  needsMonitorRead = false;
  monitorEnabled = enabled === true;
  monitorStopped.clear();
  monitorFailed.clear();
  fallbacks.clear();
  applyMonitorTileState(ctx);
  if (monitorEnabled) {
    monitorPaused = false;
    scheduleMonitorFromGrid(ctx);
  } else {
    monitorPaused = false;
    resetMonitorSchedule(ctx);
    stopMonitorSessions(ctx);
  }
  updateOverviewMonitorBar(ctx);
}

// In the app, the account check explicitly calls startLiveMonitorMode after
// verification. Only standalone views without that listener read it here.
function resumeMonitor() {
  const ctx = activeCtx;
  if (!ctx || docOf(ctx).hidden || (!blurred && !needsMonitorRead)) return;
  blurred = false;
  if (!ctx.state.experimentalFeatures?.bound && docOf(ctx).getElementById('tab-overview')?.classList.contains('active')) {
    void startLiveMonitorMode(ctx);
  }
}

// ── Wiring ─────────────────────────────────────────────────────────────────────────────

export function bindLiveCamera(ctx, root) {
  if (activeCtx !== ctx) blurred = false;
  activeCtx = ctx;
  if (!root || root.dataset.liveCameraBound === 'true') return;
  root.dataset.liveCameraBound = 'true';

  root.addEventListener('click', async event => {
    const monitorToggle = event.target.closest('#btn-overview-monitor-toggle');
    if (monitorToggle) {
      event.preventDefault();
      if (monitorPaused) resumeLiveMonitorMode();
      else pauseLiveMonitorMode();
      return;
    }
    const toggle = event.target.closest('[data-overview-live]');
    if (toggle) {
      event.preventDefault();
      const id = toggle.dataset.terrarium;
      if (!id) return;
      if (sessions.has(id)) {
        const wasMonitor = Boolean(sessions.get(id)?.monitor);
        stopSession(ctx, id, { statusText: 'Live view stopped.', settingsVisible: false });
        // A tile the keeper stops by hand stays stopped until monitor mode is toggled or resumed.
        if (wasMonitor) monitorStopped.add(id);
        updateOverviewMonitorBar(ctx);
      } else {
        if (ctx.state.experimentalFeatures?.recordCheckRequired) {
          syncLiveCameraAccess(ctx);
          const retry = docOf(ctx).getElementById('btn-overview-camera-recheck');
          if (retry && !retry.hidden) retry.focus();
          else ctx.actions?.showToast?.('Checking your account. Try Play again when the check finishes.', 'info');
          return;
        }
        monitorStopped.delete(id);
        monitorFailed.delete(id);
        startSession(ctx, id);
      }
      return;
    }
    const settings = event.target.closest('[data-overview-live-settings]');
    if (settings) {
      event.preventDefault();
      const id = settings.dataset.terrarium;
      if (!id) return;
      stopLiveCameraFeed(id);
      if (typeof ctx.deps.switchActiveTerrarium !== 'function') return;
      if (!await ctx.deps.switchActiveTerrarium(id)) return;
      ctx.deps.switchTab?.('tab-settings');
      ctx.deps.activateSettingsSubPage?.('setup-hardware', { sectionId: 'live-camera-section', focusPanel: true, syncUrl: true });
      return;
    }
    const troubleshoot = event.target.closest('[data-overview-live-troubleshoot]');
    if (troubleshoot) {
      event.preventDefault();
      const id = troubleshoot.dataset.terrarium;
      if (!id) return;
      stopLiveCameraFeed(id);
      void ctx.actions?.openDiagnosticTroubleshooter?.({
        subsystem: 'camera',
        terrariumId: id,
        triggerCode: troubleshoot.dataset.triggerCode || null,
        sourceLabel: 'Overview live camera'
      });
    }
  });

  if (globalsBound) return;
  globalsBound = true;
  const doc = docOf(ctx);
  const win = winOf(ctx);
  const leave = () => { blurred = true; stopLiveCameraFeeds(); };
  doc?.addEventListener('visibilitychange', () => { if (doc.hidden) leave(); else void resumeMonitor(); });
  win?.addEventListener('blur', leave);
  win?.addEventListener('pagehide', leave);
  win?.addEventListener('focus', resumeMonitor);
  win?.addEventListener('pageshow', resumeMonitor);
  if (doc?.body && typeof MutationObserver !== 'undefined') {
    lastModalOpen = doc.body.classList.contains('modal-open');
    new MutationObserver(() => {
      const open = doc.body.classList.contains('modal-open');
      if (open && !lastModalOpen) stopLiveCameraFeeds();
      // Closing a modal is not a fresh activation, but the monitor wall should resume.
      else if (!open && lastModalOpen && monitorEnabled && !monitorPaused) scheduleMonitorFromGrid();
      lastModalOpen = open;
    }).observe(doc.body, { attributes: true, attributeFilter: ['class'] });
  }
}
