'use strict';

const { isDeepStrictEqual } = require('util');
const { sha256Hex } = require('../archive-helper');

function requiresRestoreBaseline(item, requiredIds) {
  return item && item.role !== 'reference' && (!requiredIds || requiredIds.has(item.id));
}

function zoneSnapshots(preview, registry) {
  const local = new Map(registry.terrariums?.map(item => [item.id, item]));
  return Object.fromEntries(preview.terrariums.map(({ id }) => [
    id, local.has(id) ? sha256Hex(Buffer.from(JSON.stringify(local.get(id)))) : null
  ]));
}

// Compare full registry entries, never just a display name or capability
// summary. Sensor assignments and unknown metadata are part of the identity.
function reviewRestoreZones(preview, incoming, existingRegistry) {
  const existing = new Map(existingRegistry.terrariums?.map(item => [item.id, item]));
  const archived = new Map(incoming.map(item => [item.id, item]));
  for (const zone of preview.terrariums) {
    const local = existing.get(zone.id);
    const entry = archived.get(zone.id);
    if (!local || !entry) continue;
    if ((local.role || 'animal') !== (entry.role || 'animal')) zone.role_conflict = true;
    else if (entry.role === 'reference' && isDeepStrictEqual(local, entry)) zone.action = 'keep';
  }
}

module.exports = { requiresRestoreBaseline, reviewRestoreZones, zoneSnapshots };
