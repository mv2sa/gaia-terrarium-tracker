import { appState } from '../../app-state.js';
import { currentRole, currentUserId, subscribeAuthState } from '../auth/role.js';
import { WebAuthnAbortService } from '../../../vendor/simplewebauthn-browser/helpers/webAuthnAbortService.js';

// Dialogs share one opening generation, including the time spent fetching the
// roster. A later opening must never inherit an earlier dialog's ceremony.
let active;
let clearRoster;

// Keep the roster UI lazy. Once loaded it must clear synchronously on scope loss.
export function bindRosterCleanup(clear) {
  clearRoster = clear;
}

export function invalidateAccountScope() {
  invalidateAccountWorkflow();
  clearRoster?.();
}

export function holdAccountScope() {
  // Retire the confirmation now. A disable that was already sent can still
  // reconcile its receipt after the same Owner is verified again.
  invalidateAccountWorkflow();
  clearRoster?.({ checking: true });
}

export function accountScopeHeld() {
  const state = appState.experimentalFeatures;
  return Boolean(state?.scopeChanged || state?.recordCheckRequired || state?.recordProbe || state?.suspended);
}

function owner() {
  if (accountScopeHeld()) return null;
  const auth = appState.auth;
  return auth?.enabled === true && auth.authenticated === true && currentRole() === 'owner' && !appState.demoModeActive
    ? currentUserId() : null;
}

export function invalidateAccountWorkflow() {
  active?.cancel('scope');
}

export function beginAccountWorkflow(dismiss, busy = () => false) {
  const id = owner();
  if (!id || active?.busy()) return null;
  active?.cancel('superseded');
  const abort = new AbortController();
  let owned;
  const current = () => active === workflow && id === owner();
  function release() {
    if (active !== workflow) return;
    active = null;
    abort.abort();
    if (owned && owned === WebAuthnAbortService.controller) WebAuthnAbortService.cancelCeremony();
  }
  function cancel(reason) {
    if (active !== workflow) return;
    release();
    dismiss(reason);
  }
  function check() {
    if (!current()) throw new Error('Account action cancelled.');
  }
  function fetchImpl(url, options) {
    check();
    return fetch(url, { ...options, signal: abort.signal });
  }
  async function ceremony(start, options) {
    check();
    const previous = WebAuthnAbortService.controller;
    const result = start(options);
    const controller = WebAuthnAbortService.controller;
    if (controller !== previous) owned = controller;
    try { return await result; }
    finally { if (owned === controller) owned = null; }
  }
  const workflow = active = { busy, current, cancel, release, fetchImpl, ceremony, signal: abort.signal };
  subscribeAuthState(() => { if (!current()) cancel(); }, { signal: abort.signal });
  return workflow;
}
