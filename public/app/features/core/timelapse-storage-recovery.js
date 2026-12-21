const TARGETS = { scratch: 'Temporary storage', output: 'Video storage' };
const STAGES = {
  preflight: 'Before photo selection', selection: 'Selecting photos', copying: 'Copying selected photos',
  stabilizing: 'Aligning frames', encoding: 'Encoding video', cleanup: 'Cleaning up'
};
const REASONS = ['reserve', 'staging_limit', 'enospc', 'edquot', 'probe_unavailable', 'cleanup_pending'];
const BYTE_FIELDS = ['availableBytes', 'reserveBytes', 'requestedBytes', 'reservedBytes', 'limitBytes'];
const sessions = new WeakMap();
const element = id => document.getElementById(id);

export function sanitizeTimelapseStorage(raw) {
  if (!raw || !Object.hasOwn(TARGETS, raw.target) || !Object.hasOwn(STAGES, raw.stage)
    || !REASONS.includes(raw.reason)) return null;
  const storage = { target: raw.target, stage: raw.stage, reason: raw.reason };
  for (const key of BYTE_FIELDS) {
    storage[key] = Number.isSafeInteger(raw[key]) && raw[key] >= 0 ? raw[key] : null;
  }
  return storage;
}

function session(state) {
  if (!sessions.has(state)) sessions.set(state, { scope: state.activeTerrarium, retired: false, shown: null });
  const current = sessions.get(state);
  if (current.scope !== state.activeTerrarium) {
    current.scope = state.activeTerrarium;
    current.retired = false;
    current.shown = null;
    hidePanel();
  }
  return current;
}

function hidePanel() {
  const panel = element('timelapse-storage-recovery');
  if (panel) { panel.hidden = true; panel.replaceChildren(); }
}

// Retiring a diagnostic also suppresses later polls for the same failed attempt. Only a new attempt
// or a new enclosure can show it again; editing must not resurrect stale advice.
export function clearTimelapseStorageRecovery(state, { retire = true, keepCleanup = false } = {}) {
  const current = session(state);
  if (keepCleanup && current.shown?.cleanup) return;
  current.shown = null;
  current.retired = retire;
  hidePanel();
}

function selectionPressure(storage) {
  return storage.target === 'scratch' && storage.stage !== 'preflight'
    && !(storage.availableBytes !== null && storage.reserveBytes !== null && storage.availableBytes < storage.reserveBytes)
    && (storage.reason === 'staging_limit' || (storage.reason === 'reserve'
      && storage.availableBytes !== null && storage.reserveBytes !== null
      && storage.availableBytes >= storage.reserveBytes && storage.requestedBytes > 0));
}

function storageCopy(storage) {
  const target = TARGETS[storage.target].toLowerCase();
  if (selectionPressure(storage)) return {
    title: 'This selection needs more temporary storage.',
    guidance: 'Free temporary storage on the server, or choose fewer photos before generating again.'
  };
  const copy = {
    reserve: [`${TARGETS[storage.target]} needs more free space.`, `Ask the server operator to free ${target} before trying again. A smaller selection cannot fix the minimum free-space requirement.`],
    staging_limit: ['The temporary storage limit was reached.', 'Ask the server operator to check temporary storage and active timelapse jobs before trying again.'],
    enospc: [`The server ran out of ${target}.`, `Ask the server operator to free ${target} before trying again.`],
    edquot: [`The server reached its ${target} quota.`, 'Ask the server operator to check the storage quota before trying again. Free space alone may not resolve a quota limit.'],
    probe_unavailable: [`${TARGETS[storage.target]} could not be checked.`, 'Try Generate again to recheck. If this continues, ask the server operator to check storage access. This does not mean the disk is full.'],
    cleanup_pending: ['Timelapse cleanup needs attention.', 'Ask the server operator to resolve pending timelapse cleanup before trying again. Changing the photo selection will not resolve cleanup.']
  };
  const reason = storage.reason === 'staging_limit' && storage.availableBytes !== null
    && storage.reserveBytes !== null && storage.availableBytes < storage.reserveBytes ? 'reserve' : storage.reason;
  const [title, guidance] = copy[reason];
  return { title, guidance };
}

function bytes(value) {
  if (value === null) return 'Unknown';
  if (value < 1024) return `${value} B`;
  const units = ['KiB', 'MiB', 'GiB', 'TiB', 'PiB'];
  const power = Math.min(Math.floor(Math.log(value) / Math.log(1024)), units.length);
  return `${(value / (1024 ** power)).toLocaleString('en', { maximumFractionDigits: 2 })} ${units[power - 1]}`;
}

function node(tag, text, className) {
  const el = document.createElement(tag);
  if (text) el.textContent = text;
  if (className) el.className = className;
  return el;
}

function metric(list, label, value) {
  const row = node('div');
  row.append(node('dt', label), node('dd', value));
  list.append(row);
}

function inputSnapshot() {
  return JSON.stringify([...document.querySelectorAll('#timelapse-controls-container input, #timelapse-controls-container select')]
    .filter(el => el.id !== 'timelapse-video-select').map(el => [el.id, el.value, el.checked]));
}

export function showTimelapseStorageRecovery(raw, state) {
  const storage = sanitizeTimelapseStorage(raw);
  const current = session(state);
  const cleanup = storage?.reason === 'cleanup_pending';
  if (!storage || (current.retired && !cleanup)) { current.shown = null; hidePanel(); return null; }
  const copy = storageCopy(storage);
  const panel = element('timelapse-storage-recovery');
  if (!panel) return copy.title;
  // Keep the native disclosure's open state and keyboard focus across identical status polls.
  const key = JSON.stringify(storage);
  const snapshot = inputSnapshot();
  if (!cleanup && current.shown && current.shown.snapshot !== snapshot) {
    clearTimelapseStorageRecovery(state);
    return null;
  }
  if (current.shown?.key === key) return copy.title;
  current.shown = { key, snapshot, cleanup };
  panel.replaceChildren(node('p', copy.guidance));
  const metrics = node('dl', '', 'timelapse-storage-metrics');
  metric(metrics, 'Available at check', bytes(storage.availableBytes));
  metric(metrics, 'Free-space reserve', bytes(storage.reserveBytes));
  panel.append(metrics);
  const details = node('details', '', 'timelapse-storage-details');
  details.append(node('summary', 'Storage details'));
  const list = node('dl');
  metric(list, 'Storage', TARGETS[storage.target]);
  metric(list, 'Stopped during', STAGES[storage.stage]);
  metric(list, 'Requested temporary allocation', bytes(storage.requestedBytes));
  metric(list, 'Logical reservations (not allocated)', bytes(storage.reservedBytes));
  metric(list, 'Temporary staging limit', bytes(storage.limitBytes));
  details.append(list, node('p', 'Available space is a point-in-time check, not a completion guarantee. Requested bytes describe temporary allocation, not an estimated video size.'));
  panel.append(details);
  panel.hidden = false;
  return copy.title;
}

export function initTimelapseStorageRecovery(state) {
  const current = session(state);
  clearTimelapseStorageRecovery(state, { retire: Boolean(current.bound) });
  current.bound = true;
}
