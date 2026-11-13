import { subscribeAuthState } from '../auth/role.js';

// This only avoids unavailable UI work. Every key request still needs server-side Owner authority.
export function createBackupOwnerAccess(ctx, ports, root) {
  const d = ports.document;
  const win = ports.window;
  const allowed = () => {
    const auth = ctx.state.auth;
    return auth?.enabled === true && auth.authenticated === true
      && typeof auth.userId === 'string' && auth.userId.trim().length > 0
      && ports.currentRole() === 'owner' && ctx.state.backupAvailabilityKnown === true
      && ctx.state.demoModeActive !== true;
  };
  const identity = () => JSON.stringify([ctx.state.auth?.enabled, ctx.state.auth?.authenticated,
    ctx.state.auth?.userId, ctx.state.auth?.role, ports.currentRole(), ctx.state.backupAvailabilityKnown,
    ctx.state.demoModeActive, ctx.state.evidenceEpoch]);
  const active = () => {
    const tab = d.getElementById('tab-settings');
    return ctx.state.activeSettingsSubPage === 'data-support'
      && (!tab || tab.classList.contains('active')) && !root.closest('[hidden]');
  };

  function bind(sync, reset, { signal }) {
    const options = { signal };
    const observer = new win.MutationObserver(sync);
    observer.observe(d.getElementById('tab-settings') || root.parentElement,
      { attributes: true, attributeFilter: ['hidden', 'class'], subtree: true });
    // Even identical public metadata may belong to a refreshed session. Never retain its grant.
    subscribeAuthState(() => { reset(); sync(); }, options);
    win.addEventListener('pagehide', reset, options);
    win.addEventListener('pageshow', sync, options);
    win.addEventListener('focus', sync, options);
    win.addEventListener('terrarium-app-shell-ready', sync, options);
    win.addEventListener('popstate', () => queueMicrotask(sync), options);
    for (const id of ['terrarium-picker-list', 'terrarium-switcher', 'date-select']) {
      d.getElementById(id)?.addEventListener(id === 'terrarium-picker-list' ? 'click' : 'change',
        () => queueMicrotask(sync), options);
    }
    signal.addEventListener('abort', () => observer.disconnect(), { once: true });
  }

  return Object.freeze({ allowed, identity, active, bind });
}
