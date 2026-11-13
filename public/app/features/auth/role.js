import { appState } from '../../app-state.js';

const DEFAULT_ROLE = 'owner';
const subscribers = new Set();
let requestGeneration = 0;

// Match the existing legacy role names for UI metadata, not server authorization.
// Invalid nonempty values must not inherit the display-only Owner fallback.
function normalizeAuthRole(value) {
  if (value === undefined || value === null) return DEFAULT_ROLE;
  if (typeof value !== 'string') return null;
  const role = value.toLowerCase().trim();
  if (role === '' || role === 'admin') return DEFAULT_ROLE;
  return ['owner', 'keeper', 'demo'].includes(role) ? role : null;
}

export function currentRole() {
  const auth = appState.auth;
  if (auth?.enabled === true && auth.authenticated === true && auth.role === null) return null;
  return normalizeAuthRole(auth?.role);
}

// Evergreen EV-03B: the current Local Auth user's own opaque account id, so Owner-authority UI
// (Settings -> Data & Support -> Account Management) can tell a "self" demote/remove-access/
// disable action apart from acting on someone else, without a second network round trip. `null`
// when unauthenticated/unknown -- never falls back to any other account's id.
export function currentUserId() {
  return appState.auth?.userId ?? null;
}

// Only fetchAuthRole publishes. Subscribers receive no API user record or session credentials.
export function subscribeAuthState(listener, { signal } = {}) {
  if (typeof listener !== 'function') throw new TypeError('An auth-state listener is required.');
  const unsubscribe = () => {
    subscribers.delete(listener);
    signal?.removeEventListener('abort', unsubscribe);
  };
  if (!signal?.aborted) {
    subscribers.add(listener);
    signal?.addEventListener('abort', unsubscribe, { once: true });
  }
  return unsubscribe;
}

function publishAuthState(auth) {
  appState.auth = Object.freeze(auth);
  for (const listener of subscribers) listener(appState.auth);
}

export async function fetchAuthRole() {
  const generation = ++requestGeneration;
  let next = { enabled: false, authenticated: false, role: DEFAULT_ROLE, userId: null };
  try {
    const resp = await fetch('/api/auth/status');
    const auth = resp.ok ? await resp.json() : {};
    const authenticated = auth.enabled === true && auth.authenticated === true;
    const role = authenticated ? normalizeAuthRole(auth.user?.role) : DEFAULT_ROLE;
    const userId = authenticated && typeof auth.user?.id === 'string' ? auth.user.id : null;
    next = { enabled: auth.enabled === true, authenticated: auth.authenticated === true, role, userId };
  } catch (_) { /* Unavailable metadata clears the last known account before notifying subscribers. */ }
  // A slower, older session read cannot replace a newer read (including a loss of access).
  if (generation === requestGeneration) publishAuthState(next);
}
