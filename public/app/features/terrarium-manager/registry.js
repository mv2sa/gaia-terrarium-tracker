import { captureRecordActor, recordWriteReady } from '../evidence/record-actor.js';

export function registryDefault({ terrariums, default_terrarium: preferred }) {
  const animals = terrariums.filter(row => row && row.role !== 'reference');
  return animals.find(row => row.id === preferred)?.id || animals[0]?.id || null;
}

function validList(rows) {
  return Array.isArray(rows) && rows.every(row => typeof row?.id === 'string' && row.id.length > 0);
}

export function validateRegistryRead(data, demo) {
  if (!validList(data?.terrariums) ||
      (data.default_terrarium != null && typeof data.default_terrarium !== 'string') ||
      (data.needs_setup !== undefined && typeof data.needs_setup !== 'boolean')) {
    throw new Error('Terrarium registry response is invalid');
  }
  if (Boolean(demo) !== (data.scope === 'demo')) {
    throw new Error('Trusted demo fleet is unavailable. Real enclosure data was not loaded.');
  }
}

// Only repeat the read, never the mutation. A newer publication can supersede
// either attempt, including while a response body is being decoded.
async function refreshAfterWrite(current, demo) {
  for (let attempt = 0; attempt < 2 && current(); attempt++) {
    try {
      const response = await fetch('/api/terrariums', { cache: 'no-store' });
      if (!current() || [401, 403].includes(response.status)) break;
      if (!response.ok) continue;
      const data = await response.json();
      validateRegistryRead(data, demo);
      if (data.terrariums.length && !data.needs_setup) return data;
    } catch { /* A transient read failure may recover on the second attempt. */ }
  }
  return null;
}

// A successful write confirms its own change. Its list is a snapshot that can
// predate another completed write. Only refresh the list in that case, without
// replaying the write, navigating or clearing drafts in the current enclosure.
export function captureRegistryWrite(state, onSelectionRemoved) {
  const sameActor = captureRecordActor({ state });
  const startingList = state.terrariumsRegistry;
  const startingSequence = state.registryRequestSequence;
  function ready(ctx) {
    if (!sameActor() || !recordWriteReady({ ...ctx, state })) return false;
    if (!state.registryRefreshRequired) return true;
    (ctx?.actions?.showToast || ctx?.deps?.showToast)?.('Reload the enclosure list before making another change.', 'error');
    return false;
  }
  async function publish(receipt, savedMessage) {
    if (!sameActor()) return false;
    const currentList = state.terrariumsRegistry;
    const refresh = state.registryRefreshRequired || startingList !== currentList || startingSequence !== state.registryRequestSequence;
    const sequence = state.registryRequestSequence = (state.registryRequestSequence || 0) + 1;
    const current = () => sameActor() && sequence === state.registryRequestSequence && currentList === state.terrariumsRegistry;
    const data = refresh ? await refreshAfterWrite(current, state.demoModeActive) : receipt;
    if (!current()) return false;
    const fallback = validList(data?.terrariums) && !data.needs_setup && registryDefault(data);
    if (!fallback) {
      state.registryRefreshRequired = true;
      throw new Error(`${savedMessage} Could not refresh the enclosure list. Reload before making another change.`);
    }
    const selected = state.activeTerrarium;
    // Only a previously registered selection can disappear. An unknown explicit
    // URL must never be redirected to the default enclosure's data.
    const removed = currentList.some(row => row.id === selected) && !data.terrariums.some(row => row.id === selected);
    state.registryRefreshRequired = false;
    state.terrariumsRegistry = data.terrariums;
    state.defaultTerrarium = fallback;
    if (removed) onSelectionRemoved();
    return { removedSelection: removed };
  }
  return { sameActor, ready, publish };
}
