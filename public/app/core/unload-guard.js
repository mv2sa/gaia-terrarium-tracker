// Coordinates beforeunload guards across features so live blockers are evaluated
// on unload and their names are recorded, avoiding permanent/invisible refresh leaks.

const STORAGE_KEY = 'gaia:last-unload-block';
const TEN_MINUTES_MS = 10 * 60 * 1000;

const ALLOWED_DRAFT_SURFACES = new Set([
  'settings',
  'sensors',
  'overview',
  'trends',
  'observations',
  'residents',
  'weights',
  'account',
  'onboarding',
  'lifecycle',
  'reports',
  'timelapse',
  'backup-restore',
  'diagnostics',
  'uploads',
  'unknown'
]);
const ALLOWED_SURFACES = new Set(['native-unload', 'internal-confirm', ...ALLOWED_DRAFT_SURFACES]);
const ALLOWED_SOURCES = new Set(['focus', 'pointer', 'key', 'beforeinput', 'input', 'unknown']);
const ALLOWED_OWNERS = new Set(['settings', 'sensors', 'generic-field', 'weights', 'backup-restore', 'reports', 'residents', 'observations', 'timelapse']);
const ALLOWED_REASONS = new Set(['unsaved-changes', 'operation-in-flight', 'draft-present', 'navigation-blocked']);
const ALLOWED_ROLES = new Set(['text', 'number', 'checkbox', 'select', 'textarea', 'schedule', 'settings-form', 'probe', 'dialog', 'password', 'unknown']);
const ALLOWED_LIFECYCLES = new Set(['edit', 'review', 'loading', 'confirming', 'active', 'idle']);

const KNOWN_GUARD_NAMES = new Set([
  'settings-unsaved',
  'unsaved-field-draft',
  'account-operation',
  'timelapse-render',
  'resident-weights',
  'data-protection',
  'upload-batch',
  'data-report',
  'legacy-profile',
  'caretaker-note',
  'resident-notes',
  'sensor-operation',
  'dashboardConfig',
  'systemEngine',
  'liveMonitorMode',
  'enclosureBaseline',
  'sensorAssignment',
  'overviewReading',
  'liveCamera'
]);

// Registry of named unload blockers. Keys are strings, values are reason functions or null.
const guards = new Map();
const guardDetails = new Map();
let accountOperationsInFlight = 0;

registerUnloadGuard('account-operation', () => accountOperationsInFlight > 0);

/**
 * Keeps native unload blocked while an account mutation or its outcome reconciliation is active.
 * The returned release function is idempotent so every async exit can safely use `finally`.
 *
 * @returns {() => void} Release this operation's unload protection.
 */
export function beginAccountOperation() {
  accountOperationsInFlight += 1;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    accountOperationsInFlight = Math.max(0, accountOperationsInFlight - 1);
  };
}

/**
 * Register an unload blocker. Idempotent by name: subsequent registrations
 * with the same name replace the previous reasonFn.
 *
 * @param {string} name Unique blocker identifier. Ignored if non-string or empty.
 * @param {(() => boolean)|null} reasonFn Function returning truthy if blocking, or null if unconditionally blocking.
 */
export function registerUnloadGuard(name, reasonFn, detailsFn) {
  if (typeof name !== 'string' || !name.trim()) return;
  guards.set(name, reasonFn ?? null);
  if (typeof detailsFn === 'function') guardDetails.set(name, detailsFn);
  else guardDetails.delete(name);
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
 * Safely persists a bounded diagnostic block record with finite static enums only,
 * redacting any arbitrary IDs, names, labels, values, URLs, or errors.
 */
export function recordLastBlock({
  surface = 'native-unload',
  draftSurface = 'unknown',
  owner = 'settings',
  reason = 'unsaved-changes',
  fieldRole = 'unknown',
  lifecycle = 'active',
  source = 'unknown',
  connected = true,
  visible = true,
  names = []
} = {}, win = (typeof window !== 'undefined' ? window : null)) {
  try {
    const storage = win?.sessionStorage;
    if (!storage || typeof storage.setItem !== 'function') return;

    const safeSurface = ALLOWED_SURFACES.has(surface) ? surface : 'native-unload';
    const safeDraftSurface = ALLOWED_DRAFT_SURFACES.has(draftSurface)
      ? draftSurface
      : (ALLOWED_DRAFT_SURFACES.has(surface) ? surface : 'unknown');
    const safeOwner = ALLOWED_OWNERS.has(owner) ? owner : 'settings';
    const safeReason = ALLOWED_REASONS.has(reason) ? reason : 'unsaved-changes';
    const safeRole = ALLOWED_ROLES.has(fieldRole) ? fieldRole : 'unknown';
    const safeLifecycle = ALLOWED_LIFECYCLES.has(lifecycle) ? lifecycle : 'active';
    const safeSource = ALLOWED_SOURCES.has(source) ? source : 'unknown';
    const safeConnected = typeof connected === 'boolean' ? connected : true;
    const safeVisible = typeof visible === 'boolean' ? visible : true;
    const safeNames = Array.isArray(names)
      ? names.filter(n => typeof n === 'string' && KNOWN_GUARD_NAMES.has(n)).slice(0, 10)
      : [];

    const record = {
      surface: safeSurface,
      draftSurface: safeDraftSurface,
      owner: safeOwner,
      reason: safeReason,
      fieldRole: safeRole,
      lifecycle: safeLifecycle,
      source: safeSource,
      connected: safeConnected,
      visible: safeVisible,
      names: safeNames,
      at: new Date().toISOString()
    };
    storage.setItem(STORAGE_KEY, JSON.stringify(record));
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
    const rawReasons = blockingReasons();
    if (!rawReasons.length) return;

    const reasons = rawReasons.filter(r => KNOWN_GUARD_NAMES.has(r));

    let owner = 'settings';
    let reason = 'unsaved-changes';
    let fieldRole = 'unknown';
    let lifecycle = 'active';

    let draftSurface = 'unknown';
    let source = 'unknown';
    let connected = true;
    let visible = true;

    if (rawReasons.includes('account-operation')) {
      owner = 'settings';
      reason = 'operation-in-flight';
      fieldRole = 'dialog';
      lifecycle = 'active';
    } else if (rawReasons.includes('timelapse-render')) {
      owner = 'timelapse';
      reason = 'operation-in-flight';
      lifecycle = 'active';
    } else if (rawReasons.includes('data-protection')) {
      owner = 'backup-restore';
      reason = 'operation-in-flight';
      lifecycle = 'active';
    } else if (rawReasons.includes('upload-batch')) {
      owner = 'observations';
      draftSurface = 'uploads';
      reason = 'operation-in-flight';
    } else if (rawReasons.includes('data-report')) {
      owner = 'reports';
      reason = 'operation-in-flight';
      lifecycle = 'active';
    } else if (rawReasons.includes('sensor-operation')) {
      owner = 'sensors';
      reason = 'operation-in-flight';
      fieldRole = 'probe';
      lifecycle = 'active';
    } else if (rawReasons.includes('unsaved-field-draft')) {
      owner = 'generic-field';
      reason = 'draft-present';
      fieldRole = 'unknown';
      lifecycle = 'edit';
      try {
        const details = guardDetails.get('unsaved-field-draft')?.();
        if (details) {
          if (ALLOWED_OWNERS.has(details.owner)) owner = details.owner;
          if (ALLOWED_REASONS.has(details.reason)) reason = details.reason;
          if (ALLOWED_ROLES.has(details.fieldRole)) fieldRole = details.fieldRole;
          if (ALLOWED_LIFECYCLES.has(details.lifecycle)) lifecycle = details.lifecycle;
          if (ALLOWED_DRAFT_SURFACES.has(details.surface)) draftSurface = details.surface;
          if (ALLOWED_SOURCES.has(details.source)) source = details.source;
          if (typeof details.connected === 'boolean') connected = details.connected;
          if (typeof details.visible === 'boolean') visible = details.visible;
        }
      } catch { /* Attribution failure must not weaken protection. */ }
    } else if (rawReasons.includes('resident-weights')) {
      owner = 'weights';
      reason = 'unsaved-changes';
      fieldRole = 'number';
      lifecycle = 'edit';
    } else if (rawReasons.includes('caretaker-note')) {
      owner = 'observations';
      reason = 'unsaved-changes';
      fieldRole = 'text';
      lifecycle = 'edit';
    } else if (rawReasons.includes('resident-notes') || rawReasons.includes('legacy-profile')) {
      owner = 'residents';
      reason = 'unsaved-changes';
      fieldRole = 'text';
      lifecycle = 'edit';
    } else if (rawReasons.includes('settings-unsaved')) {
      owner = 'settings';
      reason = 'unsaved-changes';
      fieldRole = 'text';
      lifecycle = 'edit';
    }

    if (rawReasons.includes('settings-unsaved')) {
      try {
        const details = guardDetails.get('settings-unsaved')?.();
        if (details) {
          reasons.push(...(Array.isArray(details.names) ? details.names : []));
          if (reason === 'unsaved-changes') {
            owner = details.owner;
            fieldRole = details.fieldRole;
            lifecycle = details.lifecycle;
          }
        }
      } catch { /* Attribution failure must not weaken protection. */ }
    }
    recordLastBlock({
      surface: 'native-unload',
      draftSurface,
      owner,
      reason,
      fieldRole,
      lifecycle,
      source,
      connected,
      visible,
      names: reasons
    }, win);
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
 * @returns {{ names: string[], at: string, surface?: string, owner?: string, reason?: string, fieldRole?: string, lifecycle?: string } | null}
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
      const safeNames = parsed.names.filter(n => typeof n === 'string' && KNOWN_GUARD_NAMES.has(n)).slice(0, 10);
      return {
        names: safeNames,
        at: parsed.at,
        surface: ALLOWED_SURFACES.has(parsed.surface) ? parsed.surface : 'native-unload',
        draftSurface: ALLOWED_DRAFT_SURFACES.has(parsed.draftSurface)
          ? parsed.draftSurface
          : (ALLOWED_DRAFT_SURFACES.has(parsed.surface) ? parsed.surface : 'unknown'),
        owner: ALLOWED_OWNERS.has(parsed.owner) ? parsed.owner : 'settings',
        reason: ALLOWED_REASONS.has(parsed.reason) ? parsed.reason : 'unsaved-changes',
        fieldRole: ALLOWED_ROLES.has(parsed.fieldRole) ? parsed.fieldRole : 'unknown',
        lifecycle: ALLOWED_LIFECYCLES.has(parsed.lifecycle) ? parsed.lifecycle : 'active',
        source: ALLOWED_SOURCES.has(parsed.source) ? parsed.source : 'unknown',
        connected: typeof parsed.connected === 'boolean' ? parsed.connected : true,
        visible: typeof parsed.visible === 'boolean' ? parsed.visible : true
      };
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

    const surface = record.surface === 'internal-confirm' ? 'Navigation was interrupted by' : 'Refresh was blocked by';
    const blockers = record.names.join(', ') || 'an unnamed blocker';
    const attribution = [record.owner, record.reason, record.fieldRole, record.lifecycle].join('/');
    const hasExtended = (record.draftSurface && record.draftSurface !== 'unknown')
      || (record.source && record.source !== 'unknown');
    const extra = hasExtended
      ? ` [${record.draftSurface || 'unknown'}/${record.source || 'unknown'}/${record.visible ? 'visible' : 'hidden'}/${record.connected ? 'connected' : 'detached'}]`
      : '';
    const message = `${surface}: ${blockers} (${attribution})${extra}`;
    const showToast = ctx?.actions?.showToast || (typeof window !== 'undefined' ? window.showToast : null);
    if (typeof showToast === 'function') {
      showToast(message, 'warning');
    }
  } catch {
    // Diagnostics must never disrupt caller
  }
}
