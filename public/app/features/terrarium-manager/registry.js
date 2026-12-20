import { captureRecordActor } from '../evidence/record-actor.js';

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

// A successful write confirms its own change. Its list is a snapshot that can
// predate another completed write. Only refresh the list in that case, without
// replaying the write, navigating or clearing drafts in the current enclosure.
export function captureRegistryWrite(state, onSelectionRemoved) {
  const sameActor = captureRecordActor({ state });
  const startingList = state.terrariumsRegistry;
  const startingSequence = state.registryRequestSequence;
  async function publish(receipt) {
    if (!sameActor()) return false;
    const currentList = state.terrariumsRegistry;
    const refresh = startingList !== currentList || startingSequence !== state.registryRequestSequence;
    const sequence = state.registryRequestSequence = (state.registryRequestSequence || 0) + 1;
    let data = receipt;
    if (refresh) {
      const response = await fetch('/api/terrariums', { cache: 'no-store' });
      const latest = response.ok ? await response.json() : null;
      if (!sameActor() || sequence !== state.registryRequestSequence || currentList !== state.terrariumsRegistry) return false;
      validateRegistryRead(latest, state.demoModeActive);
      data = latest;
    }
    if (!validList(data?.terrariums) || !data.terrariums.length || data.needs_setup === true) {
      throw new Error('Could not refresh the enclosure list. Reload before making another change.');
    }
    const fallback = registryDefault(data);
    const selected = state.activeTerrarium;
    // Only a previously registered selection can disappear. An unknown explicit
    // URL must never be redirected to the default enclosure's data.
    const removed = currentList.some(row => row.id === selected) && !data.terrariums.some(row => row.id === selected);
    if (removed && !fallback) throw new Error('No remaining enclosure could be verified. Reload the enclosure list.');
    state.terrariumsRegistry = data.terrariums;
    state.defaultTerrarium = fallback;
    if (removed) onSelectionRemoved();
    return { removedSelection: removed };
  }
  return { sameActor, publish };
}
