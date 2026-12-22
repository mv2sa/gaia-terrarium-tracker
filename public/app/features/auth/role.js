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

function normalizedAuthState(auth = {}) {
  const authenticated = auth.enabled === true && auth.authenticated === true;
  const role = authenticated ? normalizeAuthRole(auth.user?.role) : DEFAULT_ROLE;
  const userId = authenticated && typeof auth.user?.id === 'string' ? auth.user.id : null;
  return { enabled: auth.enabled === true, authenticated, role, userId };
}

function hasAccountStatus(auth) {
  return typeof auth?.enabled === 'boolean' && typeof auth.authenticated === 'boolean' &&
    (!auth.authenticated || (auth.enabled && typeof auth.user?.role === 'string' && auth.user.role.trim() !== '' &&
      typeof auth.user?.id === 'string' && auth.user.id.trim() !== ''));
}

// Side-effect-free authority probe: transport failures cannot become a local-disabled Owner
// fallback, and unchanged metadata must not notify subscribers that own active work/grants.
export async function readAuthState(fetchImpl, { signal } = {}) {
  const generation = requestGeneration;
  const response = await fetchImpl('/api/auth/status', { cache: 'no-store', signal });
  if (!response?.ok) throw new Error('Account status unavailable');
  const auth = await response.json();
  if (signal?.aborted || generation !== requestGeneration || !hasAccountStatus(auth)) {
    throw new Error('Account status unverified');
  }
  return normalizedAuthState(auth);
}

// Only the first successful identity check can replace the failed boot
// placeholder. A subsequent verified account change requires a reload.
export function acceptInitialAuth(auth) {
  if (appState.authStatusAvailable !== false) return false;
  appState.authStatusAvailable = true;
  publishAuthState(auth);
  return true;
}

export async function fetchAuthRole() {
  const generation = ++requestGeneration;
  let next = normalizedAuthState();
  let statusAvailable = false;
  let restoredMode = 'unknown';
  try {
    const resp = await fetch('/api/auth/status');
    if (resp.ok) restoredMode = resp.headers?.get?.('x-gaia-restored-mode') === 'read-only';
    const auth = resp.ok ? await resp.json() : {};
    next = normalizedAuthState(auth);
    statusAvailable = hasAccountStatus(auth);
  } catch (_) { restoredMode = 'unknown'; }
  // A slower, older session read cannot replace a newer read (including a loss of access).
  if (generation === requestGeneration) {
    if (restoredMode === 'unknown' && appState.restoredReadOnly === true) restoredMode = true;
    appState.restoredReadOnly = restoredMode;
    appState.authStatusAvailable = statusAvailable;
    publishAuthState(next);
  }
}
