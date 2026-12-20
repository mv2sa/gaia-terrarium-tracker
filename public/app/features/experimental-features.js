import { readAuthState, subscribeAuthState } from './auth/role.js';
import {
  EXPERIMENTAL_STATE_KEY, experimentalFeatureEnabled, experimentalIdentityEligible, experimentalIdentityKey,
  experimentalRecoveryAuthorityVerified, experimentalLocalOwner, hasProtectedRecoveryPointer, hasSelectiveRestoreRecoveryPointer
} from '../core/experimental-access.js';
import { syncBuzz } from './buzz/index.js';
import { initializeSmartPlugSync, syncSmartPlugSync } from './settings/smart-plug-sync.js';
import { syncHardwareCardsSurface } from './settings/hardware-cards.js';

const SETTINGS_URL = '/api/experimental-features';
const ROWS = {
  keeper_ai: { id: 'experimental-keeper-ai', on: 'Shows Keeper AI setup, Reports review and care research where available.' },
  blue_whale: { id: 'experimental-blue-whale', on: 'Shows Backup & Restore, including protected export and recovery tools.' },
  monitoring_incidents: { id: 'experimental-monitoring-incidents', on: 'Shows the shared inbox and monitoring controls.' },
  smart_plug_sync: { id: 'experimental-smart-plug-sync', on: 'Shows plug registration and daily schedule linking for dedicated test bulbs.' },
  hardware_cards: { id: 'experimental-hardware-cards', on: 'Replaces legacy lighting, water, and fan tables with Dynamic Environmental Hardware Cards.' }
};
const LOCAL_OWNER_FLAGS = ['smart_plug_sync', 'monitoring_incidents'];
const OPTIONAL_FLAGS = ['smart_plug_sync', 'monitoring_incidents', 'hardware_cards'];
const RETIRED_FLAGS = new Set(['timelapse_buffer']);
const UNKNOWN = { keeper_ai: null, blue_whale: null };
const READ_ERROR = 'Couldn’t verify the saved setting. Reload to check.';
const WRITE_ERROR = 'Couldn’t confirm the change. Reload to check.';
const AUTHORITY_ERROR = 'Couldn’t verify the account or Demo Mode. Reload to check.';
const SCOPE_CHANGE = 'The account or Demo Mode changed in another page. Reload this page before using experimental features.';

function isOwner(ctx) {
  return ctx.state.auth?.role === 'owner' && experimentalIdentityEligible(ctx);
}

const state = ctx => ctx.state[EXPERIMENTAL_STATE_KEY];
const doc = ctx => ctx.deps?.document || globalThis.document;
const node = (ctx, id) => doc(ctx)?.getElementById(id);

function addRecoveryNotice(section, message) {
  const notices = [...section.querySelectorAll('[data-experimental-recovery-notice]')];
  let notice = notices.shift();
  notices.forEach(duplicate => duplicate.remove());
  if (!message) { notice?.remove(); return; }
  if (!notice) {
    notice = section.ownerDocument.createElement('p');
    notice.dataset.experimentalRecoveryNotice = '';
    notice.className = 'experimental-recovery-notice';
    notice.setAttribute('role', 'status');
    (section.querySelector(':scope > .settings-section-content') || section).prepend(notice);
  }
  if (notice.textContent !== message) notice.textContent = message;
}

function paintSurface(section, eligible, enabled, recoveryMessage) {
  if (!section) return;
  const recovery = eligible && !enabled && Boolean(recoveryMessage);
  section.hidden = !eligible || (!enabled && !recovery);
  section.dataset.experimentalState = recovery ? 'recovery-only' : enabled ? 'on' : 'off';
  addRecoveryNotice(section, recovery ? recoveryMessage : '');
}

function backupRecoveryMessage(ctx, work) {
  const protectedJob = work?.protectedRecoveryOnly || hasProtectedRecoveryPointer(ctx);
  const stagedJob = work?.selectiveRecoveryOnly || hasSelectiveRestoreRecoveryPointer(ctx);
  if (protectedJob && stagedJob) return 'Already-started protected and staged restores remain available. No new upload or backup can start.';
  if (protectedJob) return 'The already-started protected restore remains available to resume or cancel. No new upload or backup can start.';
  if (stagedJob) return 'The already-staged archive remains available to review, finish, resume or cancel. No new upload or restore job can start.';
  return work?.active ? 'Current backup or destination work can finish or be checked. No new jobs can start while this setting is off or unverified.' : '';
}

function renderSurfaces(ctx, work) {
  const s = state(ctx);
  const owner = isOwner(ctx);
  const eligible = experimentalIdentityEligible(ctx);
  const keeper = experimentalFeatureEnabled(ctx, 'keeper_ai');
  const backup = experimentalFeatureEnabled(ctx, 'blue_whale');
  const card = node(ctx, 'experimental-features-section');
  if (card) card.hidden = !owner && !(s.scopeChanged && ctx.state.auth?.role === 'owner' && !ctx.state.demoModeActive);
  syncHardwareCardsSurface(ctx);
  syncSmartPlugSync(ctx);
  syncBuzz(ctx);
  const backupRecovery = owner && !backup ? backupRecoveryMessage(ctx, work.blue_whale) : '';
  paintSurface(node(ctx, 'data-protection-section'), owner, backup, backupRecovery);
  paintSurface(node(ctx, 'keeper-ai-settings-section'), owner, keeper, work.keeper_ai?.settings
    ? 'Current Keeper AI setup work and edits are kept. No new setup action can start while this setting is off or unverified.' : '');
  paintSurface(node(ctx, 'keeper-review'), eligible, keeper, work.keeper_ai?.review
    ? 'Outstanding requests can finish, and this review and your question are kept. New requests are paused while this setting is off or unverified.' : '');
  ctx.actions?.syncExperimentalLegacyExport?.();
  const keeperState = keeper ? true : (s.features?.keeper_ai === false ? false : null);
  if (s.keeperAdmission !== keeperState) {
    s.keeperAdmission = keeperState;
    ctx.actions?.syncExperimentalKeeperAvailability?.(keeper);
    if (keeper && !ctx.state.keeperCare?.status) ctx.actions?.enterKeeperCare?.();
  }
  const backupAdmission = JSON.stringify([s.identity, backup, backupRecovery, experimentalRecoveryAuthorityVerified(ctx)]);
  if (s.backupAdmission !== backupAdmission) {
    s.backupAdmission = backupAdmission;
    ctx.actions?.syncExperimentalBackupAvailability?.(backup);
  }
}

function valueFor(s, feature) {
  if (OPTIONAL_FLAGS.includes(feature) && !Object.hasOwn(s.features, feature)) return s.features === UNKNOWN ? null : false;
  return s.features[feature];
}

function canSetFlag(ctx, feature) {
  return LOCAL_OWNER_FLAGS.includes(feature)
    ? experimentalLocalOwner(ctx) && experimentalRecoveryAuthorityVerified(ctx) && doc(ctx)?.visibilityState !== 'hidden'
    : isOwner(ctx);
}

function renderControls(ctx) {
  const s = state(ctx);
  for (const id of ['experimental-smart-plug-row', 'experimental-monitoring-incidents-row']) {
    const row = node(ctx, id);
    if (row) row.hidden = !experimentalLocalOwner(ctx);
  }
  for (const [feature, row] of Object.entries(ROWS)) {
    const input = node(ctx, `${row.id}-enabled`);
    if (!input) continue;
    const value = valueFor(s, feature);
    const error = s.errors[feature] || (OPTIONAL_FLAGS.includes(feature) && s.features === UNKNOWN ? s.errors.keeper_ai : null);
    const saving = s.request?.feature === feature;
    const checking = s.needsRefresh || (value === null && s.request && !s.request.feature);
    const status = node(ctx, `${row.id}-status`);
    const [feedbackState, message] = saving ? ['saving', 'Saving…'] : checking ? ['unknown', 'Checking saved setting…']
      : error ? [error.kind, error.message]
      : value === null ? ['unknown', 'Checking saved setting…']
      : value ? ['on', row.on] : ['off', ''];
    // Keep focus on the native switch during the save. Listeners also enforce aria-disabled.
    input.disabled = false;
    input.checked = value === true;
    input.setAttribute('aria-disabled', String(!canSetFlag(ctx, feature) || value === null || Boolean(s.request)));
    input.setAttribute('aria-busy', String(saving || Boolean(checking)));
    if (status) {
      status.dataset.state = feedbackState;
      // Take the empty Off status out of the layout, not out of the accessibility tree.
      status.classList.toggle('visually-hidden', feedbackState === 'off');
      if (status.textContent !== message) status.textContent = message;
    }
  }
}

function workStatus(ctx) {
  return ctx.deps?.experimentalWorkStatus?.() || {};
}

function render(ctx) {
  renderControls(ctx);
  renderSurfaces(ctx, workStatus(ctx));
}

async function decode(response) {
  if (!response?.ok) throw new Error('Experimental settings unavailable');
  const payload = await response.json();
  const features = payload?.features;
  if (!features || typeof features !== 'object' || Array.isArray(features)
      || Object.keys(payload).length !== 1
      || Object.keys(features).some(key => !Object.hasOwn(ROWS, key) && !RETIRED_FLAGS.has(key))
      || typeof features.keeper_ai !== 'boolean' || typeof features.blue_whale !== 'boolean'
      || [...OPTIONAL_FLAGS, ...RETIRED_FLAGS].some(key => Object.hasOwn(features, key) && features[key] !== null && typeof features[key] !== 'boolean')) {
    throw new Error('Invalid experimental settings');
  }
  return Object.fromEntries(Object.entries(features).filter(([key]) => !RETIRED_FLAGS.has(key)));
}

async function probeIdentity(ctx, fetchImpl, signal) {
  const auth = await readAuthState(fetchImpl, { signal });
  if (signal.aborted) throw new Error('Account check interrupted');
  // An account change is already conclusive. A delayed Demo read must not
  // extend the lifetime of the previous keeper's record editors.
  const account = experimentalIdentityKey({ state: { auth, demoModeActive: ctx.state.demoModeActive } });
  if (account !== experimentalIdentityKey(ctx)) return account;
  let demoModeActive = false;
  if (auth.authenticated) {
    const response = await fetchImpl('/api/demo/status', { cache: 'no-store', signal });
    if (!response?.ok) throw new Error('Demo Mode status unavailable');
    const demo = await response.json();
    if (typeof demo?.provisioned !== 'boolean'
      || (demo.expired !== undefined && typeof demo.expired !== 'boolean')
      || (demo.oversized !== undefined && typeof demo.oversized !== 'boolean')) {
      throw new Error('Demo Mode status unverified');
    }
    demoModeActive = demo.provisioned && !demo.expired && !demo.oversized;
  }
  return experimentalIdentityKey({ state: { auth, demoModeActive } });
}

function closeKeeperScope(ctx) {
  ctx.actions?.invalidateEvidenceViews?.({ accessLost: state(ctx).scopeChanged === true });
  ctx.actions?.invalidateKeeperCare?.();
  ctx.actions?.invalidateKeeperReview?.({ reason: 'auth', refresh: false });
  ctx.actions?.invalidateKeeperSettings?.({ access: true });
  ctx.actions?.invalidateFleetBriefing?.();
}

function setReadError(s, message, kind = 'error') {
  const error = { message, kind };
  s.features = UNKNOWN;
  s.errors = { keeper_ai: error, blue_whale: error };
}

async function requestDecision(ctx, feature, enabled) {
  const s = state(ctx);
  if (!s?.bound || s.suspended || s.scopeChanged || s.identity !== experimentalIdentityKey(ctx)) return;
  if (s.request) {
    // Keep an already-dispatched save in its slot, but close both admissions now.
    if (!feature && s.request.feature && !s.needsRefresh) {
      s.needsRefresh = true;
      s.authorityVerified = false;
      render(ctx);
    }
    return;
  }
  if (feature && !experimentalIdentityEligible(ctx)) return;
  const controller = new AbortController();
  const request = { controller, feature };
  const generation = s.identityGeneration;
  s.request = request;
  const ownsSlot = () => s.request === request && !controller.signal.aborted;
  const current = () => ownsSlot() && !s.suspended && generation === s.identityGeneration && s.identity === experimentalIdentityKey(ctx);
  if (!feature) {
    s.features = UNKNOWN;
    s.authorityVerified = false;
    render(ctx);
  } else if (LOCAL_OWNER_FLAGS.includes(feature)) render(ctx);
  else renderControls(ctx);
  let errorCopy = AUTHORITY_ERROR;
  try {
    const fetchImpl = ctx.deps?.fetch || ctx.deps?.window?.fetch || globalThis.fetch;
    const options = { cache: 'no-store', signal: controller.signal };
    if (!feature) {
      const verified = await probeIdentity(ctx, fetchImpl, controller.signal);
      if (!current()) return;
      if (verified !== s.identity) {
        // This tab still has the old dashboard scope. Don't publish the foreign scope
        // into one subsystem or ship any read to the real flag endpoint from it.
        s.scopeChanged = true;
        setReadError(s, SCOPE_CHANGE, 'blocked');
        closeKeeperScope(ctx);
        return;
      }
      // This check covers the actor and workspace, regardless of whether the
      // optional feature settings can subsequently be read.
      s.recordCheckRequired = false;
      if (!experimentalIdentityEligible(ctx)) return;
      s.authorityVerified = true;
      renderSurfaces(ctx, workStatus(ctx));
    }
    errorCopy = READ_ERROR;
    if (feature) Object.assign(options, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ feature, enabled }) });
    const response = await fetchImpl(SETTINGS_URL, options);
    if ((feature === 'smart_plug_sync' || feature === 'hardware_cards') && !enabled && response?.status === 409) {
      const { code } = (await response.json().catch(() => null)) || {};
      if (current() && !s.needsRefresh) {
        const activeMessage = feature === 'hardware_cards'
          ? 'Stop Smart Plug Sync on all linked hardware cards first. This setting stays on until each plug confirms the stop.'
          : 'Stop all linked schedules first. This setting stays on until each plug confirms the stop.';
        s.errors[feature] = { kind: 'blocked', message: code === 'SMART_PLUG_SYNC_ACTIVE'
          ? activeMessage
          : 'Smart Plug Sync is busy. Check the plug status and try again.' };
      }
      return;
    }
    const features = await decode(response);
    if (!current() || s.needsRefresh) return;
    if (feature && valueFor({ features }, feature) !== enabled) throw new Error('Save not confirmed');
    s.features = features;
    s.errors = Object.fromEntries(OPTIONAL_FLAGS.filter(key => features[key] === null)
      .map(key => [key, { message: READ_ERROR, kind: 'error' }]));
  } catch {
    if (!current() || s.needsRefresh) return;
    if (feature) {
      s.features = { ...s.features, [feature]: null };
      s.errors[feature] = { message: WRITE_ERROR, kind: 'error' };
    } else {
      setReadError(s, errorCopy);
    }
  } finally {
    if (ownsSlot()) {
      const canPaint = current();
      s.request = null;
      // A held PUT can finish while cached, but no decisions or new reads belong here.
      if (!s.suspended && s.needsRefresh) {
        s.needsRefresh = false;
        // The new GET closes the flags synchronously before any completed PUT paint.
        await requestDecision(ctx);
      } else if (canPaint) render(ctx);
    }
  }
}

function write(ctx, feature, enabled) {
  const s = state(ctx);
  const value = valueFor(s, feature);
  if (!canSetFlag(ctx, feature) || s.request || typeof value !== 'boolean' || value === enabled) {
    renderControls(ctx);
    return;
  }
  const work = !enabled && workStatus(ctx)[feature];
  if (work?.active || work?.legacyActive) {
    s.errors[feature] = { message: work.message, kind: 'blocked' };
    renderControls(ctx);
    return;
  }
  void requestDecision(ctx, feature, enabled);
}

function detachRead(s) {
  if (!s.request || s.request.feature) return;
  const request = s.request;
  s.request = null;
  request.controller.abort();
}

export function syncExperimentalIdentity(ctx) {
  const s = state(ctx);
  if (!s?.bound) return;
  const next = experimentalIdentityKey(ctx);
  if (s.identity === next) { render(ctx); return; }
  if (s.scopeChanged) return;
  s.identityGeneration++;
  detachRead(s);
  Object.assign(s, { identity: next, features: UNKNOWN, errors: {}, authorityVerified: false });
  closeKeeperScope(ctx);
  render(ctx);
  if (experimentalIdentityEligible(ctx)) return requestDecision(ctx);
}

export function initializeExperimentalFeatures(ctx, { signal } = {}) {
  if (signal?.aborted || state(ctx)?.bound) return;
  const s = ctx.state[EXPERIMENTAL_STATE_KEY] = {
    bound: true, request: null, features: UNKNOWN, errors: {}, identity: experimentalIdentityKey(ctx), identityGeneration: 0,
    authorityVerified: false, suspended: false
  };
  const options = signal ? { signal } : undefined;
  for (const [feature, row] of Object.entries(ROWS)) {
    const input = node(ctx, `${row.id}-enabled`);
    input?.addEventListener('click', event => { if (input.getAttribute('aria-disabled') === 'true') event.preventDefault(); }, options);
    input?.addEventListener('change', () => write(ctx, feature, input.checked), options);
  }
  subscribeAuthState(() => { void syncExperimentalIdentity(ctx); }, { signal });
  let returning = false;
  const refresh = () => {
    if (returning || s.suspended || s.scopeChanged || doc(ctx)?.visibilityState === 'hidden') return;
    // Coalesce notifications from the same return, never two different visits.
    // A previous GET can still be waiting on either identity or feature settings.
    returning = true;
    queueMicrotask(() => { returning = false; });
    s.recordCheckRequired = true;
    detachRead(s);
    void requestDecision(ctx);
  };
  ctx.deps?.window?.addEventListener('focus', refresh, options);
  ctx.deps?.window?.addEventListener('pagehide', event => {
    if (!event.persisted || s.suspended) return;
    s.identityGeneration++;
    returning = false;
    Object.assign(s, { suspended: true, features: UNKNOWN, authorityVerified: false, needsRefresh: false, recordCheckRequired: true });
    detachRead(s);
    render(ctx);
  }, options);
  ctx.deps?.window?.addEventListener('pageshow', event => {
    if (!s.suspended) { refresh(); return; }
    if (!event.persisted) return;
    s.suspended = false;
    refresh();
  }, options);
  doc(ctx)?.addEventListener('visibilitychange', refresh, options);
  initializeSmartPlugSync(ctx, { signal });
  signal?.addEventListener('abort', () => {
    s.request?.controller.abort();
    Object.assign(s, { bound: false, request: null, features: UNKNOWN, authorityVerified: false });
    render(ctx);
  }, { once: true });
  render(ctx);
  return requestDecision(ctx);
}
