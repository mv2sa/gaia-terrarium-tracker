'use strict';

function canonicalRegistryFromPreparedPlan(registry, incomingTerrariums, preparedPlan, getRegistryTerrariums) {
  const terrariums = getRegistryTerrariums(registry).map(item => {
    const entry = preparedPlan?.entries?.[`notes/${item.id}/enclosure_baseline.json`];
    if (!entry) return item;
    const bytes = entry.buffer;
    try {
      const authority = JSON.parse(bytes.toString('utf8'));
      const primary = authority.primary_resident_id && authority.residents.find(r => r.id === authority.primary_resident_id);
      const result = { ...item };
      if (primary) { result.resident = primary.name; result.species = primary.species; }
      else { delete result.resident; delete result.species; }
      return result;
    } catch (_) { return item; }
  });
  for (const incoming of incomingTerrariums) if (!terrariums.some(item => item.id === incoming.id)) {
    const entry = preparedPlan?.entries?.[`notes/${incoming.id}/enclosure_baseline.json`];
    if (!entry) { terrariums.push(incoming); continue; }
    const item = { ...incoming };
    const bytes = entry.buffer;
    try {
      const authority = JSON.parse(bytes.toString('utf8'));
      const primary = authority.primary_resident_id && authority.residents.find(r => r.id === authority.primary_resident_id);
      if (primary) { item.resident = primary.name; item.species = primary.species; }
      else { delete item.resident; delete item.species; }
    } catch (_) {}
    terrariums.push(item);
  }
  return { ...registry, terrariums };
}

function registryDescriptor(registry, key) {
  return Object.prototype.hasOwnProperty.call(registry, key)
    ? { exists: true, value: registry[key] }
    : { exists: false, value: undefined };
}

function descriptorsMatch(a, b) {
  return a.exists === b.exists && (!a.exists || JSON.stringify(a.value) === JSON.stringify(b.value));
}

function applyRegistryPlan(current, plan, getRegistryTerrariums, { allowPublishedTarget = true } = {}) {
  const byId = new Map(getRegistryTerrariums(current).map(item => [item.id, item]));
  for (const id of plan.repairIds) {
    const now = byId.get(id) || null;
    const expectedMatches = JSON.stringify(now) === JSON.stringify(plan.expected[id]);
    const publishedTargetMatches = allowPublishedTarget && plan.publication.completed &&
      JSON.stringify(now) === JSON.stringify(plan.target[id]);
    if (!expectedMatches && !publishedTargetMatches) {
      throw Object.assign(new Error(`Registry changed during restore apply for terrarium "${id}".`), { code: 'REGISTRY_CAS_MISMATCH', retryable: true });
    }
    byId.set(id, { ...plan.target[id] });
  }
  const next = { ...current, terrariums: [...byId.values()] };
  const expectedDefault = plan.topLevel.default_terrarium;
  const targetDefault = plan.topLevel.target.default_terrarium;
  const actualDefault = registryDescriptor(current, 'default_terrarium');
  const publishedDefaultMatches = allowPublishedTarget && plan.publication.completed &&
    descriptorsMatch(actualDefault, targetDefault);
  if (!descriptorsMatch(actualDefault, expectedDefault) && !publishedDefaultMatches) {
    throw Object.assign(new Error('Registry default terrarium changed during restore apply.'), { code: 'REGISTRY_CAS_MISMATCH', retryable: true });
  }
  if (targetDefault.exists) next.default_terrarium = targetDefault.value;
  else delete next.default_terrarium;
  return next;
}

function resumedRegistryConflictMatches(job, id, existingRegistry, getRegistryTerrariums) {
  if (job.status !== 'interrupted' || !job.registryChange?.registry) return false;
  const expected = getRegistryTerrariums(job.registryChange.registry).find(item => item.id === id);
  const existing = getRegistryTerrariums(existingRegistry).find(item => item.id === id);
  return Boolean(expected && existing && JSON.stringify(expected) === JSON.stringify(existing));
}

function registryEntryMatches(registry, id, target, getRegistryTerrariums) {
  const item = getRegistryTerrariums(registry).find(candidate => candidate.id === id);
  return JSON.stringify(item || null) === JSON.stringify(target || null);
}

function serializeRestoreJob(job) {
  const protectedError = job.protectedPlan || job.protectedArchiveDetected
    ? (job.error ? { code: job.error.code || 'RESTORE_PROTECTED_FAILED', message: 'Protected restore requires review or recovery.' } : null)
    : job.error;
  return {
    id: job.id,
    status: job.status,
    sha256: job.sha256,
    size: job.size,
    created_at: job.createdAt,
    previewed_at: job.previewedAt,
    applied_at: job.appliedAt,
    mode: job.mode,
    error: protectedError,
    files_written_count: Array.isArray(job.filesWritten) ? job.filesWritten.length : 0,
    ...(job.protectedPlan ? {
      recovery_required: Boolean(job.recoveryRequired || job.recoveryAbortRequired),
      protected_scope: job.protectedPlan.archive_scope,
      ...(job.protectedCheckpoint?.phase ? { checkpoint_phase: job.protectedCheckpoint.phase } : {})
    } : {}),
    ...(job.continuityPlan ? {
      restore_scope: 'keeper_continuity',
      recovery_required: job.status === 'interrupted',
      ...(job.continuityCheckpoint?.phase ? { checkpoint_phase: job.continuityCheckpoint.phase } : {})
    } : {})
  };
}

const entryFor = (registry, id, getRegistryTerrariums) =>
  getRegistryTerrariums(registry).find(item => item.id === id) || null;

const makeRegistryPlan = (expected, target, ids, getRegistryTerrariums) => {
  const repairIds = [...new Set(ids)].sort();
  return {
    repairIds,
    expected: Object.fromEntries(repairIds.map(id => [id, entryFor(expected, id, getRegistryTerrariums)])),
    target: Object.fromEntries(repairIds.map(id => [id, entryFor(target, id, getRegistryTerrariums)])),
    targetRegistry: target,
    topLevel: {
      default_terrarium: {
        exists: Object.prototype.hasOwnProperty.call(expected, 'default_terrarium'),
        value: expected.default_terrarium
      },
      target: {
        default_terrarium: {
          exists: Object.prototype.hasOwnProperty.call(target, 'default_terrarium'),
          value: target.default_terrarium
        }
      }
    },
    publication: { completed: false }
  };
};

const plannedRegistry = (raw, plan, getRegistryTerrariums) => {
  if (!plan) return raw;
  const byId = new Map(getRegistryTerrariums(raw).map(item => [item.id, item]));
  for (const id of plan.repairIds) {
    if (plan.expected[id] === null) byId.delete(id);
    else byId.set(id, plan.expected[id]);
  }
  return { ...raw, terrariums: [...byId.values()] };
};

module.exports = {
  canonicalRegistryFromPreparedPlan,
  applyRegistryPlan,
  resumedRegistryConflictMatches,
  registryEntryMatches,
  serializeRestoreJob,
  makeRegistryPlan,
  plannedRegistry
};
