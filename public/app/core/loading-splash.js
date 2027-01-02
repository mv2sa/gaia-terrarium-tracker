const APP_SHELL_READY_EVENT = 'terrarium-app-shell-ready';
const APP_SHELL_FAILED_EVENT = 'terrarium-app-shell-failed';
let handoffState = 'pending';

export { APP_SHELL_READY_EVENT };

export function isAppShellReady() {
  return handoffState === 'ready';
}

// The ready event can precede the visible shell: the splash still waits for
// the stylesheet and minimum display time. Both status and toast are hidden then.
export function whenShellVisible(publish) {
  const splash = document.getElementById('app-loading-splash');
  if (!splash || splash.hidden) {
    publish();
    return;
  }
  if (splash.dataset.state === 'failed') return;
  const observer = new MutationObserver(() => {
    if (!splash.hidden && splash.dataset.state !== 'failed') return;
    observer.disconnect();
    if (splash.hidden && splash.dataset.state !== 'failed') publish();
  });
  observer.observe(splash, { attributes: true, attributeFilter: ['hidden', 'data-state'] });
  return () => observer.disconnect();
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
