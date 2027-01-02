const PREFERENCE_PREFIX = 'gaia:timelapse-stabilize:';

// An explicit active ID is required. A missing ID never borrows another enclosure's preference.
function activeId(state) {
  return typeof state?.activeTerrarium === 'string' && state.activeTerrarium.trim()
    ? state.activeTerrarium : null;
}

function preferences(state) {
  if (!state.timelapseStabilizationPreferences) {
    state.timelapseStabilizationPreferences = { values: new Map(), tabOnly: new Set(), id: null, input: null };
  }
  return state.timelapseStabilizationPreferences;
}

function showTiming(prefs, id) {
  const timing = document.getElementById('timelapse-stabilize-timing');
  const message = !id || prefs.tabOnly.has(id) ? 'Unsaved. Only in this tab until reload.'
    : 'Browser saves per enclosure.';
  if (timing && timing.textContent !== message) timing.textContent = message;
}

function readPreference(id, prefs) {
  if (!id) return true;
  try {
    // Only an explicit stored false turns the default off; corrupt/legacy values do not.
    return window.localStorage.getItem(`${PREFERENCE_PREFIX}${id}`) !== 'false';
  } catch (_) {
    prefs.tabOnly.add(id);
    return true;
  }
}

export function syncTimelapseStabilizationPreference(state, { force = false } = {}) {
  const input = document.getElementById('timelapse-stabilize');
  if (!state || !input) return;
  const prefs = preferences(state);
  const id = activeId(state);
  if (!force && prefs.id === id && prefs.input === input) return;
  if (!prefs.values.has(id)) prefs.values.set(id, readPreference(id, prefs));
  showTiming(prefs, id);
  input.checked = prefs.values.get(id);
  prefs.id = id;
  prefs.input = input;
}

export function bindTimelapseStabilizationPreference(state, { signal } = {}) {
  syncTimelapseStabilizationPreference(state, { force: true });
  const input = document.getElementById('timelapse-stabilize');
  if (!state || !input) return;
  const options = signal ? { signal } : undefined;
  const binding = {};
  preferences(state).binding = binding;
  const isCurrent = () => preferences(state).binding === binding && !signal?.aborted;
  input.addEventListener('change', () => {
    if (!isCurrent()) return;
    const prefs = preferences(state);
    const id = activeId(state);
    if (prefs.id !== id || state.timelapseControlsLocked) {
      syncTimelapseStabilizationPreference(state);
      input.checked = prefs.values.get(id) ?? true;
      return;
    }
    prefs.values.set(id, input.checked);
    if (!id) return;
    try {
      window.localStorage.setItem(`${PREFERENCE_PREFIX}${id}`, String(input.checked));
      prefs.tabOnly.delete(id);
    } catch (_) {
      prefs.tabOnly.add(id);
    }
    showTiming(prefs, id);
  }, options);
  window.addEventListener('storage', event => {
    if (!isCurrent()) return;
    const id = activeId(state);
    if (!event.key?.startsWith(PREFERENCE_PREFIX)) return;
    const changedId = event.key.slice(PREFERENCE_PREFIX.length);
    if (!changedId) return;
    const enabled = event.newValue !== 'false';
    const prefs = preferences(state);
    prefs.values.set(changedId, enabled);
    prefs.tabOnly.delete(changedId);
    if (changedId === id && !state.timelapseControlsLocked) {
      input.checked = enabled;
      showTiming(prefs, id);
    }
  }, options);
}

const BYPASS_REASONS = {
  unsupported_frames: 'These frames do not support alignment.',
  crop_budget_exceeded: 'Alignment would crop too much of the image.',
  runner_busy: 'The alignment worker is busy.',
  timed_out: 'Alignment took too long.'
};

export function formatTimelapseStabilization(result) {
  if (!result || typeof result !== 'object' || Array.isArray(result)) return '';
  if (result.status === 'off') return 'Stabilization off';
  if (result.status === 'pending') return 'Aligning frames…';
  if (result.status === 'aligned') {
    if (result.alignedFrames === 0) return 'Original framing kept · no framing shift detected';
    const details = ['Stabilized'];
    if (Number.isSafeInteger(result.alignedFrames) && result.alignedFrames >= 0) {
      details.push(`${result.alignedFrames} frames aligned`);
    }
    if (typeof result.retainedArea === 'number' && Number.isFinite(result.retainedArea)
      && result.retainedArea >= 0 && result.retainedArea <= 1) {
      details.push(`${Math.round(result.retainedArea * 100)}% image retained`);
    }
    return details.join(' · ');
  }
  if (result.status === 'bypassed') {
    const reason = typeof result.reason === 'string' && result.reason.length <= 64
      && Object.hasOwn(BYPASS_REASONS, result.reason) ? BYPASS_REASONS[result.reason] : '';
    return `Original framing used · alignment unavailable${reason ? `. ${reason}` : ''}`;
  }
  return 'Stabilization result unavailable';
}
