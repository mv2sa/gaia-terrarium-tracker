import { appState } from '../../app-state.js';

const DEFAULT_ROLE = 'owner';

export function currentRole() {
  return appState.auth?.role || DEFAULT_ROLE;
}

// Evergreen EV-03B: the current Local Auth user's own opaque account id, so Owner-authority UI
// (Settings -> Data & Support -> Account Management) can tell a "self" demote/remove-access/
// disable action apart from acting on someone else, without a second network round trip. `null`
// when unauthenticated/unknown -- never falls back to any other account's id.
export function currentUserId() {
  return appState.auth?.userId ?? null;
}

export async function fetchAuthRole() {
  try {
    const resp = await fetch('/api/auth/status');
    const auth = resp.ok ? await resp.json() : {};
    const authenticated = auth.enabled === true && auth.authenticated === true;
    const role = authenticated && auth.user?.role ? auth.user.role : DEFAULT_ROLE;
    const userId = authenticated && typeof auth.user?.id === 'string' ? auth.user.id : null;
    appState.auth = { enabled: auth.enabled === true, authenticated: auth.authenticated === true, role, userId };
  } catch (_) {
    appState.auth = { enabled: false, authenticated: false, role: DEFAULT_ROLE, userId: null };
  }
}
