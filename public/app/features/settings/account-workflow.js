import { appState } from '../../app-state.js';
import { currentRole, currentUserId, subscribeAuthState } from '../auth/role.js';
import { WebAuthnAbortService } from '../../../vendor/simplewebauthn-browser/helpers/webAuthnAbortService.js';

// Dialogs share one opening generation, including the time spent fetching the
// roster. A later opening must never inherit an earlier dialog's ceremony.
let active;
let dispatched;
let clearRoster;

export function uncertainAccountChange(state, message) {
  state.grant = null;
  state.expiresAt = null;
  state.uncertain = true;
  message('Could not confirm whether that went through. It may still finish. Close this dialog and check the accounts list.');
}

// Keep the roster UI lazy. Once loaded it must clear synchronously on scope loss.
export function bindRosterCleanup(clear) {
  clearRoster = clear;
}

export function invalidateAccountScope({ signedOut = false } = {}) {
  const restoreFocus = accountFocus();
  const onSignOut = signedOut && dispatched?.onSignOut;
  dispatched = null;
  invalidateAccountWorkflow();
  clearRoster?.();
  restoreFocus?.();
  // A verified sign-out is enough to go to login. It does not prove which
  // operation committed. Never redirect a replacement account or Demo.
  if (onSignOut) onSignOut();
}

function accountFocus() {
  const focused = document.activeElement;
  if (!focused?.closest('#account-management-list, [id^="account-"][role="dialog"], #account-management-fault') &&
      !(active?.confirming && focused?.closest('#system-dialog-modal'))) return null;
  const section = document.getElementById('account-management-section');
  const heading = section?.querySelector('.settings-section-toggle') || section?.querySelector('h3');
  return () => {
    if (!heading || heading.closest('[hidden]')) return;
    if (heading.tabIndex < 0) heading.tabIndex = -1;
    heading.focus();
  };
}

export function holdAccountScope({ focus = false } = {}) {
  // Dismiss the dialog and discard its inputs. An already dispatched write
  // has a separate receipt, which is usable only by the verified Owner.
  const prompt = focus && active && (active.prompt || document.activeElement?.matches('[id^="account-"][type="password"]'));
  const restoreFocus = !prompt && accountFocus();
  if (dispatched) dispatched.detached = true;
  if (!prompt) invalidateAccountWorkflow();
  clearRoster?.({ checking: true, prompt });
  if (restoreFocus) restoreFocus();
}

export function settleAccountReceipt() {
  if (!dispatched?.detached || !dispatched.reconcile || accountScopeHeld()) return false;
  const receipt = dispatched;
  if (owner() !== receipt.id) { dispatched = null; return false; }
  if (receipt.reading) return true;
  receipt.reading = true;
  receipt.detached = false;
  const current = () => receipt === dispatched && !receipt.detached && owner() === receipt.id;
  Promise.resolve(receipt.reconcile(current)).finally(() => {
    if (receipt !== dispatched) return;
    receipt.reading = false;
    if (receipt.detached) settleAccountReceipt();
    else dispatched = null;
  });
  return true;
}

export function accountChangePending(target) {
  return Boolean(dispatched && dispatched.target === target && !dispatched.reconcile);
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
  let timer, denial;
  const deadline = new Promise((resolve, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      if (denial && !options?.signal?.aborted) resolve(denial);
      else reject(new Error('Account request timed out.'));
    }, 15000);
  });
  async function read() {
    const response = await fetch(url, { ...options, signal: controller.signal });
    if (controller.signal.aborted) throw new Error('Late account response.');
    if (!response.ok) denial = { ok: false, status: response.status, json: async () => ({}) };
    let data;
    try { data = await response.json(); }
    catch {
      if (response.ok || controller.signal.aborted) throw new Error('Could not confirm the account response.');
      data = {};
    }
    if (controller.signal.aborted) throw new Error('Late account response.');
    return { ok: response.ok, status: response.status, json: async () => data };
  }
  try { return await Promise.race([read(), deadline]); }
  finally {
    clearTimeout(timer);
    options?.signal?.removeEventListener('abort', cancel);
  }
}

// Only these 503 responses explicitly refuse the operation before writing.
function refusedBeforeWrite(url, method, code) {
  if (code === 'AUTH_RECOVERY_REQUIRED') return true;
  if (url.endsWith('/reenable')) return code === 'ACCOUNT_REENABLE_DENIED';
  if (url.endsWith('/promote')) return code === 'OWNER_CONTINUITY_OUTBOX_FULL';
  return (method === 'DELETE' || url.endsWith('/demote')) &&
    ['OWNER_CONTINUITY_OUTBOX_FULL', 'OWNER_OPERATION_CAPACITY', 'OWNER_CREDENTIAL_CLEANUP_UNAVAILABLE', 'OWNER_AUTHORITY_UNAVAILABLE'].includes(code);
}

export async function accountMutation(url, options) {
  const response = await accountRequest(url, options);
  if (response.status === 503 && refusedBeforeWrite(url, options.method, (await response.json())?.code)) return response;
  if (response.status === 408 || response.status >= 500) throw new Error('Account change unconfirmed.');
  return response;
}

export function changeUncertain(result) {
  return !result.ok && (result.code === 'NETWORK_ERROR' || result.code?.endsWith?.('_MALFORMED'));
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
  async function resumePrompt() {
    while (workflow.prompt && active === workflow && appState.experimentalFeatures?.recordProbe) {
      const probe = appState.experimentalFeatures.recordProbe;
      await probe.result;
      if (appState.experimentalFeatures.recordProbe === probe) break;
    }
    check();
  }
  async function fetchImpl(url, options) {
    if (workflow.prompt && accountScopeHeld()) await resumePrompt();
    check();
    if (url === '/api/auth/reauth/password') workflow.prompt = true;
    try { return await accountRequest(url, { ...options, signal: abort.signal }); }
    finally {
      if (workflow.prompt && accountScopeHeld()) await resumePrompt();
      check();
    }
  }
  async function authenticate(submit) {
    if (!current() || authenticating || busy()) return;
    authenticating = true;
    try { await submit(); }
    finally { authenticating = false; workflow.prompt = false; }
  }
  function trackMutation(onSignOut, target) {
    check();
    const receipt = dispatched = { id, onSignOut, target, workflow };
    return reconcile => {
      if (dispatched !== receipt) return false;
      receipt.reconcile = reconcile;
      if (current()) return true;
      receipt.detached = true;
      settleAccountReceipt();
      return false;
    };
  }
  function completed() {
    if (dispatched?.workflow === workflow && !dispatched.detached && !dispatched.reading) dispatched = null;
  }
  async function ceremony(start, options) {
    check();
    workflow.prompt = true;
    const previous = WebAuthnAbortService.controller;
    const result = start(options);
    const controller = WebAuthnAbortService.controller;
    if (controller !== previous) owned = controller;
    try { return await result; }
    finally {
      if (owned === controller) owned = null;
      if (accountScopeHeld()) await resumePrompt();
    }
  }
  const workflow = active = { busy, current, cancel, release, fetchImpl, ceremony, authenticate, trackMutation, completed, signal: abort.signal };
  subscribeAuthState(() => { if (!current()) cancel(); }, { signal: abort.signal });
  return workflow;
}
