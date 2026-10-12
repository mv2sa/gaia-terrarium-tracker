// Coordinates beforeunload guards across features so live blockers are evaluated
// on unload and their names are recorded, avoiding permanent/invisible refresh leaks.

const STORAGE_KEY = 'gaia:last-unload-block';
const TEN_MINUTES_MS = 10 * 60 * 1000;

// Registry of named unload blockers. Keys are strings, values are reason functions or null.
const guards = new Map();

/**
 * Register an unload blocker. Idempotent by name: subsequent registrations
 * with the same name replace the previous reasonFn.
 *
 * @param {string} name Unique blocker identifier. Ignored if non-string or empty.
 * @param {(() => boolean)|null} reasonFn Function returning truthy if blocking, or null if unconditionally blocking.
 */
export function registerUnloadGuard(name, reasonFn) {
  if (typeof name !== 'string' || !name.trim()) return;
  guards.set(name, reasonFn ?? null);
}

/**
 * Evaluates all registered guards and returns the names of all currently active blockers.
 * Individual throwing reason functions are swallowed so a buggy guard cannot disrupt
 * other guards or break navigation safety.
 *
 * @returns {string[]} Names of currently active blockers.
 */
export function blockingReasons() {
  const active = [];
  for (const [name, reasonFn] of guards.entries()) {
    try {
      if (reasonFn === null || reasonFn === true) {
        active.push(name);
      } else if (typeof reasonFn === 'function') {
        if (reasonFn()) {
          active.push(name);
        }
      }
    } catch {
      // Swallowed: one bad guard must not break the others
    }
  }
  return active;
}

/**
 * Safely persists the list of active blocker names and timestamp to sessionStorage.
 */
function recordUnloadBlock(names, win = (typeof window !== 'undefined' ? window : null)) {
  try {
    const storage = win?.sessionStorage;
    if (!storage || typeof storage.setItem !== 'function') return;
    storage.setItem(STORAGE_KEY, JSON.stringify({
      names,
      at: new Date().toISOString()
    }));
  } catch {
    // Private mode, quota exceeded, or disabled storage must never throw
  }
}

/**
 * Installs a single beforeunload listener on the provided window.
 *
 * @param {Window} [win=window] Window target.
 * @returns {() => void} Teardown function removing the listener.
 */
export function installUnloadGuard(win = (typeof window !== 'undefined' ? window : null)) {
  if (!win || typeof win.addEventListener !== 'function') {
    return () => {};
  }
  const listener = event => {
    const reasons = blockingReasons();
    if (!reasons.length) return;
    recordUnloadBlock(reasons, win);
    event.preventDefault();
    event.returnValue = '';
  };
  win.addEventListener('beforeunload', listener);
  return () => {
    if (typeof win.removeEventListener === 'function') {
      win.removeEventListener('beforeunload', listener);
    }
  };
}

/**
 * Reads and removes the last unload block record from sessionStorage.
 *
 * @param {Storage} [storage] Optional storage override.
 * @returns {{ names: string[], at: string } | null}
 */
export function consumeLastUnloadBlock(storage) {
  try {
    const targetStorage = storage !== undefined
      ? storage
      : (typeof window !== 'undefined' ? window.sessionStorage : null);
    if (!targetStorage || typeof targetStorage.getItem !== 'function') return null;
    const raw = targetStorage.getItem(STORAGE_KEY);
    if (!raw) return null;
    if (typeof targetStorage.removeItem === 'function') {
      targetStorage.removeItem(STORAGE_KEY);
    }
    const parsed = JSON.parse(raw);
    if (parsed && Array.isArray(parsed.names) && typeof parsed.at === 'string') {
      return { names: parsed.names, at: parsed.at };
    }
    return null;
  } catch {
    // Storage read/remove or JSON parsing failures must never throw
    return null;
  }
}

/**
 * Diagnostics check: if an unload was recently blocked (within 10 minutes),
 * surface a toast naming the blockers.
 *
 * @param {object} ctx Application context providing showToast action.
 * @param {Storage} [storage] Storage instance (defaults to sessionStorage).
 */
export function showLastUnloadBlockDiagnostic(ctx, storage) {
  try {
    const record = consumeLastUnloadBlock(storage);
    if (!record) return;
    const atMs = Date.parse(record.at);
    if (Number.isNaN(atMs)) return;
    const age = Date.now() - atMs;
    // Allow small clock skews (-30s) up to 10 minutes
    if (age < -30000 || age > TEN_MINUTES_MS) return;

    const message = `Refresh was blocked by: ${record.names.join(', ')}`;
    const showToast = ctx?.actions?.showToast || (typeof window !== 'undefined' ? window.showToast : null);
    if (typeof showToast === 'function') {
      showToast(message, 'warning');
    }
  } catch {
    // Diagnostics must never disrupt caller
  }
}
