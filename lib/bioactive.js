'use strict';

// Missing is legacy applicability, not a value to materialize in authority JSON.
function bioactiveState(baseline) {
  if (!Object.prototype.hasOwnProperty.call(Object(baseline), 'bioactive')) return { valid: true, effective: true };
  return typeof baseline.bioactive === 'boolean'
    ? { valid: true, effective: baseline.bioactive }
    : { valid: false, effective: null };
}

// Inventory object patches retain omitted keys (including future extensions). Arrays are
// explicit list replacements; turning applicability off never implies an inventory edit.
function mergeInventoryValue(previous, incoming) {
  const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
  if (!object(previous) || !object(incoming)) return incoming;
  return Object.fromEntries([...new Set([...Object.keys(previous), ...Object.keys(incoming)])]
    .map(key => [key, Object.prototype.hasOwnProperty.call(incoming, key)
      ? mergeInventoryValue(Object.prototype.hasOwnProperty.call(previous, key) ? previous[key] : undefined, incoming[key]) : previous[key]]));
}

function mergeBaselineInventory(previous, incoming) {
  const next = { ...previous, ...incoming };
  for (const key of ['soil', 'plants', 'cleanup_crew']) {
    if (Object.prototype.hasOwnProperty.call(incoming, key)) {
      next[key] = mergeInventoryValue(previous[key], incoming[key]);
    }
  }
  return next;
}

const BIOACTIVE_OFF_NOTICE = 'Bioactive off — retained inventory; not presented as active.';

module.exports = { bioactiveState, mergeBaselineInventory, BIOACTIVE_OFF_NOTICE };
