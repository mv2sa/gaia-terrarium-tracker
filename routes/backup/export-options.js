'use strict';

const {
  CATEGORY_IDS,
  AVAILABLE_CATEGORY_IDS
} = require('../../lib/backup-v2-categories');
const {
  MAX_TOTAL_ENTRIES,
  MAX_FILE_BYTES,
  MAX_TOTAL_BYTES
} = require('../../lib/backup-manifest-v2-validation');
const {
  probePathCapacity,
  estimateSelectionDemand,
  resolveProcessIdentity
} = require('../../lib/backup-capacity-preflight');

const CATEGORY_LABELS = Object.freeze({
  core: 'Enclosure records',
  observations: 'Observations',
  reports: 'Historical reports',
  uploads: 'Uploaded photos',
  sensor_cache: 'Sensor cache',
  sensor_authority: 'Canonical sensor history'
});

// `options.sensor_authority_available` is supplied by composition only when the reviewed
// capability flag is enabled AND a fully operational trusted recovery port was assembled. It never
// widens which categories exist (CATEGORY_IDS stays closed); it only marks the reserved
// `sensor_authority` category as selectable on this specific deployment. An unset/false value
// keeps the previous v2-pr-a behavior exactly.
function getBackupExportOptions(registry = {}, options = {}) {
  const registeredTerrariums = Array.isArray(registry.terrariums) ? registry.terrariums : [];
  const terrariums = registeredTerrariums
    .filter(t => t && typeof t.id === 'string' && t.id.trim())
    .map(t => ({
      id: t.id,
      name: t.name || t.id,
      role: t.role || 'animal'
    }));

  const availableSet = new Set(AVAILABLE_CATEGORY_IDS);
  if (options.sensor_authority_available === true) availableSet.add('sensor_authority');

  const categories = CATEGORY_IDS.map(id => {
    const isCore = id === 'core';
    const isAvailable = availableSet.has(id);
    const item = {
      id,
      label: CATEGORY_LABELS[id],
      mandatory: isCore,
      available: isAvailable,
      selected_by_default: isAvailable
    };
    if (!isAvailable) {
      item.reason = 'not-available-in-v2-pr-a';
    }
    return item;
  });

  let capacity;
  if (typeof options.exportStagingDir === 'string' && options.exportStagingDir.trim()) {
    const probe = probePathCapacity(options.exportStagingDir, {
      fs: options.fs,
      clock: options.clock,
      effectiveUid: options.effectiveUid
    });
    capacity = {
      status: probe.status,
      available_bytes: probe.available_bytes,
      identity: probe.identity,
      target_state: probe.target_state,
      provisional: probe.provisional,
      destination_ready: probe.destination_ready,
      checked_at: probe.checked_at,
      demand: estimateSelectionDemand(null),
      ...(probe.reason ? { reason: probe.reason } : {})
    };
  } else {
    const checkedAt = typeof options.clock === 'function' ? options.clock() : new Date().toISOString();
    const identity = resolveProcessIdentity(options.effectiveUid);
    capacity = {
      status: 'unknown',
      available_bytes: null,
      identity,
      target_state: 'unsupported',
      provisional: false,
      destination_ready: false,
      checked_at: checkedAt,
      reason: 'Export staging directory not configured',
      demand: estimateSelectionDemand(null)
    };
  }

  return {
    format_version: 2,
    terrariums,
    categories,
    limits: {
      max_entries: MAX_TOTAL_ENTRIES,
      max_entry_bytes: MAX_FILE_BYTES,
      max_total_bytes: MAX_TOTAL_BYTES
    },
    capacity
  };
}

module.exports = {
  CATEGORY_LABELS,
  getBackupExportOptions
};
