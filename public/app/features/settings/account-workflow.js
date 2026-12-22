import { appState } from '../../app-state.js';
import { currentRole, currentUserId, subscribeAuthState } from '../auth/role.js';
import { WebAuthnAbortService } from '../../../vendor/simplewebauthn-browser/helpers/webAuthnAbortService.js';

// Dialogs share one opening generation, including the time spent fetching the
// roster. A later opening must never inherit an earlier dialog's ceremony.
let active;
let dispatched;
let clearRoster;

// Keep the roster UI lazy. Once loaded it must clear synchronously on scope loss.
export function bindRosterCleanup(clear) {
  clearRoster = clear;
}

export function invalidateAccountScope({ signedOut = false } = {}) {
  const onSignOut = signedOut && dispatched?.onSignOut;
  dispatched = null;
  invalidateAccountWorkflow();
  clearRoster?.();
  // A verified sign-out is enough to go to login. It does not prove which
  // operation committed. Never redirect a replacement account or Demo.
  if (onSignOut) onSignOut();
}

export function holdAccountScope() {
  // Dismiss the dialog and discard its inputs. An already dispatched write
  // has a separate receipt, which is usable only by the verified Owner.
  invalidateAccountWorkflow();
  clearRoster?.({ checking: true });
}

export function settleAccountReceipt() {
  if (!dispatched?.reconcile || accountScopeHeld()) return false;
  const receipt = dispatched;
  dispatched = null;
  if (owner() !== receipt.id) return false;
  receipt.reconcile();
  return true;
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

// A dispatched change can outlive its dialog. Keep its deadline separate
// from dismissal and bound the body as well as the connection. The caller
// reconciles a lost reply by reading the roster, never by repeating a write.
export async function accountRequest(url, options) {
  const controller = new AbortController();
  const cancel = () => controller.abort();
  options?.signal?.addEventListener('abort', cancel, { once: true });
  let timer;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => { controller.abort(); reject(new Error('Account request timed out.')); }, 15000);
  });
  async function read() {
    const response = await fetch(url, { ...options, signal: controller.signal });
    if (controller.signal.aborted) throw new Error('Late account response.');
    const data = await response.json();
    return { ok: response.ok, status: response.status, json: async () => data };
  }
  try { return await Promise.race([read(), deadline]); }
  finally {
    clearTimeout(timer);
    options?.signal?.removeEventListener('abort', cancel);
  }
}

export function beginAccountWorkflow(dismiss, busy = () => false) {
  const id = owner();
  if (!id || active?.busy() || dispatched) return null;
  active?.cancel('superseded');
  const abort = new AbortController();
  let owned, authenticating = false;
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
    return accountRequest(url, { ...options, signal: abort.signal });
  }
  async function authenticate(submit) {
    if (!current() || authenticating || busy()) return;
    authenticating = true;
    try { await submit(); }
    finally { authenticating = false; }
  }
  function trackMutation(onSignOut) {
    check();
    const receipt = dispatched = { id, onSignOut };
    return reconcile => {
      if (dispatched !== receipt) return false;
      if (current()) {
        dispatched = null;
        return true;
      }
      receipt.reconcile = reconcile;
      settleAccountReceipt();
      return false;
    };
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
  const workflow = active = { busy, current, cancel, release, fetchImpl, ceremony, authenticate, trackMutation, signal: abort.signal };
  subscribeAuthState(() => { if (!current()) cancel(); }, { signal: abort.signal });
  return workflow;
}
