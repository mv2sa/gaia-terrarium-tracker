const APP_SHELL_READY_EVENT = 'terrarium-app-shell-ready';
const APP_SHELL_FAILED_EVENT = 'terrarium-app-shell-failed';
let handoffState = 'pending';

export { APP_SHELL_READY_EVENT };

export function isAppShellReady() {
  return handoffState === 'ready';
}

function dispatchShellEvent(name, detail = {}) {
  window.dispatchEvent(new CustomEvent(name, { detail }));
}

export function markAppShellReady() {
  if (handoffState !== 'pending') return false;
  handoffState = 'ready';
  dispatchShellEvent(APP_SHELL_READY_EVENT);
  return true;
}

export function markAppShellFailed(error) {
  if (handoffState !== 'pending') return false;
  handoffState = 'failed';
  dispatchShellEvent(APP_SHELL_FAILED_EVENT, {
    message: error instanceof Error ? error.message : String(error || 'Unknown initialization error')
  });
  return true;
}
