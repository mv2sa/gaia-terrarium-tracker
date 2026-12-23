'use strict';

const crypto = require('crypto');
const { withFileMutationLock, ownerInfo } = require('./fs-mutation-lock');
const { validateRegistryRestoreBinding, registryRepairIntentSha256, registryRepairSetSha256 } = require('./restore-job/registry-publication-proof');

// Call only after restore preflight has validated archive paths. Match the same baseline
// siblings grouped by the restore writer, including Markdown regeneration markers.
function baselineWriteTerrariumIds(writes) {
  return [...new Set(writes.map(file => {
    const match = typeof file?.path === 'string' && file.path.match(/^notes\/([^/]+)\/enclosure_baseline\.(?:json|txt(?:\.regeneration-required)?)$/);
    return match && match[1];
  }).filter(Boolean))];
}

// Restore owns the archive transaction; this adapter owns only the lifecycle fence around it.
// Journals are removed only when a matching replay proves that the old operation is already
// durable and its epoch differs from the restored authority. Everything else remains evidence.
function createRestoreLifecycleAdapter({ fs, lifecycleService, getTerrariumPaths, getTerrariumPathsStrict, loadRegistry,
  mutateRegistryDurably, generateBaselineMarkdown, getRegistryTerrariums, assertSmartPlugRestoreAllowed, retireCompletedRepairs, deferOrdinaryRestoreRepair, isDeferredRestoreRepair,
  lock = withFileMutationLock, nowMs = Date.now }) {
  const ids = (items, registry, incomingTerrariums) => [...new Set(items)].filter(id => {
    const item = incomingTerrariums.find(candidate => candidate?.id === id)
      || getRegistryTerrariums(registry).find(candidate => candidate?.id === id);
    return item && item.role !== 'reference';
  }).sort();
  const fail = (code, message) => Object.assign(new Error(message), { code, status: 409 });
  // Unknown identity, inaccessible /proc, and permission errors are never evidence of death.
  const isLockOwnerAlive = owner => {
    if (!Number.isSafeInteger(owner?.pid) || owner.pid <= 0 || !/^\d+$/.test(owner.start_ticks || '')) return true;
    try {
      const stat = fs.readFileSync(`/proc/${owner.pid}/stat`, 'utf8');
      const end = stat.lastIndexOf(')');
      const fields = stat.slice(end + 2).trim().split(/\s+/);
      if (end < 0 || !/^\d+$/.test(fields[19] || '')) return true;
      return fields[19] === owner.start_ticks;
    } catch (error) {
      if (error.code !== 'ENOENT') return true;
      try { fs.readFileSync('/proc/self/stat', 'utf8'); } catch (_) { return true; }
      try { process.kill(owner.pid, 0); } catch (probeError) { return probeError.code !== 'ESRCH'; }
      return true;
    }
  };
  const lockIds = (terrariumIds, incomingTerrariums, expectedRegistry) => {
    const registry = expectedRegistry || loadRegistry({ strict: true });
    return { registry, ids: ids(terrariumIds, registry, incomingTerrariums) };
  };
  const acquireRestoreLocks = async ({ terrariumIds, incomingTerrariums = [], expectedRegistry = null, preflightOnly = false, baselineWriteIds = [], requireBaselineLeaseFence = false, registryRestoreBinding, registryJob }, callback, beforeLifecycleRepair, abortOnly = false) => {
    const { ids: lifecycleIds } = lockIds(terrariumIds, incomingTerrariums, expectedRegistry);
    const guardedIds = preflightOnly || typeof assertSmartPlugRestoreAllowed !== 'function'
      ? lifecycleIds : [...new Set([...lifecycleIds, ...terrariumIds, ...baselineWriteIds])].sort();
    const lockableIds = abortOnly ? [...new Set(terrariumIds)].sort() : guardedIds;
    const held = new Set(lockableIds);
    const owners = new Map();
    const assertBaselineLocksOwned = () => {
      for (const { file, token } of owners.values()) {
        const owner = ownerInfo(file, fs);
        const expiry = typeof owner?.leaseUntil === 'string' ? Date.parse(owner.leaseUntil) : NaN;
        if (owner?.token !== token || !Number.isFinite(expiry) || expiry <= nowMs()) {
          throw fail('RESTORE_BASELINE_LOCK_LOST', 'Restore baseline lock ownership was lost.');
        }
      }
    };
    const assertFence = requireBaselineLeaseFence ? assertBaselineLocksOwned : () => {};
    const acquire = async index => {
      if (index === lockableIds.length) {
        const orderedApply = !preflightOnly && typeof beforeLifecycleRepair === 'function';
        // An ordinary abort or unrelated apply must not repair the first
        // missing addition independently of its already-visible sibling.
        if (!registryJob && !registryRestoreBinding && lifecycleIds.some(id => isDeferredRestoreRepair?.(id))) {
          throw fail('LIFECYCLE_REPAIR_PENDING', 'A previous restore requires verification.');
        }
        if (orderedApply) {
          assertFence();
          if (typeof assertSmartPlugRestoreAllowed === 'function') await assertSmartPlugRestoreAllowed(lockableIds);
          assertFence();
          await beforeLifecycleRepair();
          assertFence();
        }
        for (const id of abortOnly ? [] : lifecycleIds) {
          assertFence();
          const tPaths = (getTerrariumPathsStrict || getTerrariumPaths)(id);
          if (orderedApply && !requireBaselineLeaseFence && !registryRestoreBinding && registryJob &&
              deferOrdinaryRestoreRepair?.(tPaths, registryJob) === true) continue;
          if (requireBaselineLeaseFence && registryRestoreBinding) await lifecycleService.assertRepairClearLocked(tPaths, assertBaselineLocksOwned, registryRestoreBinding);
          else if (requireBaselineLeaseFence) await lifecycleService.assertRepairClearLocked(tPaths, assertBaselineLocksOwned);
          else await lifecycleService.assertRepairClearLocked(tPaths);
        }
        if (!preflightOnly && !orderedApply && typeof assertSmartPlugRestoreAllowed === 'function') await assertSmartPlugRestoreAllowed(lockableIds);
        assertFence();
        return callback({ baselineLocksHeld: held, ...(requireBaselineLeaseFence ? { assertBaselineLocksOwned } : {}) });
      }
      const id = lockableIds[index];
      const tPaths = (getTerrariumPathsStrict || getTerrariumPaths)(id);
      const file = `${tPaths.baselineJsonFile}.mutation-lock`;
      const token = crypto.randomBytes(24).toString('hex');
      owners.set(id, { file, token });
      return lock(file, () => acquire(index + 1), {
        fsImpl: fs, token, nowMs,
        ...(registryRestoreBinding ? { startupRecovery: true, isOwnerAlive: isLockOwnerAlive } : {}),
        busyError: () => fail('LIFECYCLE_LOCK_BUSY', `Lifecycle lock is busy for ${id}`)
      });
    };
    return acquire(0);
  };
  const withRestoreLocks = (options, callback) => acquireRestoreLocks(options, callback);
  const withRegistryRestoreAbortLocks = (options, callback) => {
    const proofError = () => fail('RESTORE_REGISTRY_PROOF_REQUIRED', 'Restore abort proof is required');
    const { registryRestoreBinding: binding, terrariumIds, incomingTerrariums = [], expectedRegistry = null, baselineSnapshots } = options || {};
    validateRegistryRestoreBinding(binding);
    if (!Array.isArray(terrariumIds) || new Set(terrariumIds).size !== terrariumIds.length ||
        terrariumIds.some(id => typeof id !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(id)) ||
        !Array.isArray(incomingTerrariums) || !baselineSnapshots || typeof baselineSnapshots !== 'object' ||
        Array.isArray(baselineSnapshots) || typeof callback !== 'function' ||
        typeof lifecycleService?.inspectRegistryRestoreRepairIntentLocked !== 'function' ||
        typeof lifecycleService?.inspectRegistryRestoreAbortLocked !== 'function' ||
        typeof lifecycleService?.abandonRegistryRestoreRepairLocked !== 'function') throw proofError();
    const eligible = Object.keys(baselineSnapshots).sort();
    const lifecycleIds = lockIds(terrariumIds, incomingTerrariums, expectedRegistry).ids;
    if (eligible.some(id => !lifecycleIds.includes(id) || !Object.prototype.hasOwnProperty.call(baselineSnapshots, id) ||
        !baselineSnapshots[id] || Object.keys(baselineSnapshots[id]).sort().join(',') !== 'exists,sha256' ||
        typeof baselineSnapshots[id].exists !== 'boolean' ||
        (baselineSnapshots[id].exists ? typeof baselineSnapshots[id].sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(baselineSnapshots[id].sha256) : baselineSnapshots[id].sha256 !== null))) throw proofError();
    const excluded = terrariumIds.filter(id => !eligible.includes(id)).sort();
    const paths = id => (getTerrariumPathsStrict || getTerrariumPaths)(id);
    return acquireRestoreLocks({ terrariumIds, incomingTerrariums, expectedRegistry, preflightOnly: true,
      requireBaselineLeaseFence: true, registryRestoreBinding: binding }, async ({ assertBaselineLocksOwned }) => {
      let active = true;
      const assertOwned = () => { if (!active) throw proofError(); assertBaselineLocksOwned(); };
      const checkExcluded = () => {
        for (const id of excluded) {
          assertOwned();
          if (lifecycleService.inspectRegistryRestoreRepairIntentLocked(paths(id), binding)) throw proofError();
        }
      };
      const inspect = () => {
        checkExcluded();
        return eligible.map(id => {
          assertOwned();
          const intent = lifecycleService.inspectRegistryRestoreAbortLocked(paths(id), {
            binding, expectedBaselineSnapshot: baselineSnapshots[id], assertBaselineLocksOwned: assertOwned
          });
          if (intent && (intent.terrariumId !== id || typeof intent.intentSha256 !== 'string' ||
              !/^[a-f0-9]{64}$/.test(intent.intentSha256))) throw proofError();
          return { terrariumId: id, intentSha256: intent ? intent.intentSha256 : null };
        });
      };
      const abandon = (roster, verifyRegistryRestoreAbort) => {
        if (!Array.isArray(roster) || roster.length !== eligible.length || typeof verifyRegistryRestoreAbort !== 'function') throw proofError();
        const byId = new Map();
        for (const item of roster) {
          if (!item || Object.keys(item).sort().join(',') !== 'intentSha256,terrariumId' ||
              !eligible.includes(item.terrariumId) || byId.has(item.terrariumId) ||
              (item.intentSha256 !== null && (typeof item.intentSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(item.intentSha256)))) throw proofError();
          byId.set(item.terrariumId, item.intentSha256);
        }
        checkExcluded();
        for (const id of eligible) {
          assertOwned();
          lifecycleService.abandonRegistryRestoreRepairLocked(paths(id), { binding,
            expectedBaselineSnapshot: baselineSnapshots[id], expectedIntentSha256: byId.get(id),
            assertBaselineLocksOwned: assertOwned, verifyRegistryRestoreAbort });
        }
      };
      try {
        checkExcluded();
        return await callback({ assertBaselineLocksOwned: assertOwned, inspect, abandon });
      } finally { active = false; }
    }, undefined, true);
  };
  const withOrderedRestoreApplyLocks = (options, callback, beforeLifecycleRepair) => {
    if (typeof beforeLifecycleRepair !== 'function' || options?.preflightOnly) {
      throw Object.assign(new Error('Ordered restore preparation is required.'), { code: 'RESTORE_DLA_ORDERING_REQUIRED' });
    }
    return acquireRestoreLocks(options, callback, beforeLifecycleRepair);
  };
  const forEachLocked = async (terrariumIds, callback, incomingTerrariums, baselineLocksHeld, expectedRegistry = null) => {
    const { ids: lockableIds } = lockIds(terrariumIds, incomingTerrariums, expectedRegistry);
    for (const id of lockableIds) {
      const tPaths = (getTerrariumPathsStrict || getTerrariumPaths)(id);
      await callback(tPaths, id);
    }
  };
  async function preflightRestore({ terrariumIds, incomingTerrariums = [] }) {
    await withRestoreLocks({ terrariumIds, incomingTerrariums, preflightOnly: true }, async () => {});
    return { checked: terrariumIds.length };
  }
  async function prepareRestore({ terrariumIds, restoredEpochs, incomingTerrariums = [], preparedPlan = null, registryPlan = null, baselineLocksHeld = null, expectedRegistry = null, assertBaselineLocksOwned, registryRestoreBinding }) {
    if (registryRestoreBinding) validateRegistryRestoreBinding(registryRestoreBinding);
    const repairIntents = [];
    const work = async held => forEachLocked(terrariumIds, async (tPaths, id) => {
      const epoch = restoredEpochs[id];
      if (typeof epoch !== 'string') return;
      const entry = preparedPlan?.entries?.[`notes/${id}/enclosure_baseline.json`];
      if (!entry) throw fail('LIFECYCLE_REPAIR_PENDING', `Restore authority for ${id} was not prepared`);
      const authority = JSON.parse(entry.buffer.toString('utf8'));
      const markdown = preparedPlan?.entries?.[`notes/${id}/enclosure_baseline.txt`];
      const primary = authority.residents.find(item => item.id === authority.primary_resident_id);
      const rawRegistry = loadRegistry({ raw: true, strict: true });
      if (!registryPlan || !Object.prototype.hasOwnProperty.call(registryPlan.expected || {}, id) ||
          !Object.prototype.hasOwnProperty.call(registryPlan.target || {}, id) || !registryPlan.targetRegistry ||
          !registryPlan.topLevel?.default_terrarium || !registryPlan.topLevel?.target?.default_terrarium) {
        throw fail('LIFECYCLE_REPAIR_PENDING', `Restore registry plan for ${id} was not prepared`);
      }
      const rawEntry = getRegistryTerrariums(rawRegistry).find(item => item.id === id) || null;
      if (JSON.stringify(rawEntry) !== JSON.stringify(registryPlan.expected[id])) {
        throw fail('REGISTRY_CAS_MISMATCH', `Restore registry preimage changed for terrarium "${id}".`);
      }
      const expectedDefault = registryPlan.topLevel?.default_terrarium;
      const liveDefault = Object.prototype.hasOwnProperty.call(rawRegistry, 'default_terrarium')
        ? { exists: true, value: rawRegistry.default_terrarium }
        : { exists: false };
      if (!expectedDefault || JSON.stringify(liveDefault) !== JSON.stringify(expectedDefault)) {
        throw fail('REGISTRY_CAS_MISMATCH', 'Restore registry default terrarium changed before journaling.');
      }
      const target = registryPlan.target[id];
      const targetRegistry = registryPlan.targetRegistry;
      const targetDefault = Object.prototype.hasOwnProperty.call(targetRegistry, 'default_terrarium')
        ? { exists: true, value: targetRegistry.default_terrarium } : { exists: false };
      if (registryRestoreBinding && JSON.stringify(targetDefault) !== JSON.stringify(registryPlan.topLevel.target.default_terrarium)) {
        throw fail('LIFECYCLE_REPAIR_PENDING', 'Restore registry default target was not prepared');
      }
      const plannedTarget = getRegistryTerrariums(targetRegistry).find(item => item.id === id) || null;
      if (JSON.stringify(plannedTarget) !== JSON.stringify(target || null)) {
        throw fail('LIFECYCLE_REPAIR_PENDING', `Restore registry target for ${id} was not prepared`);
      }
      assertBaselineLocksOwned?.();
      const record = lifecycleService.prepareRestoreRepairLocked(tPaths, {
        targetBytes: entry.buffer,
        markdownBytes: markdown?.buffer || null,
        aliasIntent: primary ? { name: primary.name, species: primary.species } : null,
        expectedRegistry: rawRegistry,
        targetRegistry,
        ...(assertBaselineLocksOwned ? { assertBaselineLocksOwned } : {}),
        ...(registryRestoreBinding ? { registryRestoreBinding } : {})
      });
      if (registryRestoreBinding) repairIntents.push({ terrariumId: id, intentSha256: registryRepairIntentSha256(record) });
    }, incomingTerrariums, held, expectedRegistry);
    if (baselineLocksHeld) await work(baselineLocksHeld);
    else await withRestoreLocks({ terrariumIds, incomingTerrariums, expectedRegistry }, ({ baselineLocksHeld: held }) => work(held));
    return registryRestoreBinding ? { prepared: true, repairIntents } : { prepared: true };
  }
  function inspectRegistryRestoreRepairIntents({ terrariumIds, incomingTerrariums = [], expectedRegistry = null, registryRestoreBinding }) {
    validateRegistryRestoreBinding(registryRestoreBinding);
    const { ids: selected } = lockIds(terrariumIds, incomingTerrariums, expectedRegistry);
    return selected.map(id => lifecycleService.inspectRegistryRestoreRepairIntentLocked(
      (getTerrariumPathsStrict || getTerrariumPaths)(id), registryRestoreBinding
    )).filter(Boolean);
  }
  async function abandonRestore({ terrariumIds, incomingTerrariums = [], baselineLocksHeld = null }) {
    const work = async held => forEachLocked(terrariumIds, async tPaths => {
      lifecycleService.abandonRestoreRepairLocked(tPaths);
    }, incomingTerrariums, held);
    if (baselineLocksHeld) return work(baselineLocksHeld);
    return withRestoreLocks({ terrariumIds, incomingTerrariums }, ({ baselineLocksHeld: held }) => work(held));
  }
  async function applyRestore({ terrariumIds, restoredEpochs, incomingTerrariums = [], baselineLocksHeld = null, publishRegistry = true, assertBaselineLocksOwned }) {
    if (!terrariumIds.some(id => typeof restoredEpochs[id] === 'string')) return { checked: 0 };
    const aliasIntents = {};
    const work = async held => forEachLocked(terrariumIds, async (tPaths, id) => {
      const restoredEpoch = restoredEpochs[id];
      // Legacy v1 archives remain readable. They do not carry lifecycle epochs, so the
      // authority-aware supersession lane is intentionally dormant for those restores.
      if (typeof restoredEpoch !== 'string') return;
      assertBaselineLocksOwned?.();
      const result = lifecycleService.completeRestoreRepairLocked
        ? lifecycleService.completeRestoreRepairLocked(tPaths, restoredEpoch)
        : await lifecycleService.completeRestoreLocked(tPaths, restoredEpoch, { repairRegistry: false,
          ...(assertBaselineLocksOwned ? { assertBaselineLocksOwned } : {}) });
      assertBaselineLocksOwned?.();
      if (publishRegistry) aliasIntents[id] = result.alias_intent ?? result.registry_alias;
    }, incomingTerrariums, held);
    if (baselineLocksHeld) await work(baselineLocksHeld);
    else await withRestoreLocks({ terrariumIds, incomingTerrariums }, ({ baselineLocksHeld: held }) => work(held));
    return { checked: Object.keys(aliasIntents).length, aliasIntents };
  }
  async function finalizeRestore({ terrariumIds, restoredEpochs, incomingTerrariums = [], baselineLocksHeld = null, verifyRegistry, registryPlan = null, expectedRegistry = null, assertBaselineLocksOwned, verifyRegistryRestoreReceipt, registryRestoreCleanup }) {
    let expectedIntents;
    if (registryRestoreCleanup !== undefined) {
      const proofError = () => fail('RESTORE_REGISTRY_PROOF_REQUIRED', 'Restore cleanup proof is required');
      if (!registryRestoreCleanup || Object.keys(registryRestoreCleanup).sort().join(',') !== 'binding,repairIntents') throw proofError();
      validateRegistryRestoreBinding(registryRestoreCleanup.binding);
      registryRepairSetSha256(registryRestoreCleanup.repairIntents);
      expectedIntents = new Map(registryRestoreCleanup.repairIntents.map(item => [item.terrariumId, item.intentSha256]));
      const selected = lockIds(terrariumIds, incomingTerrariums, expectedRegistry).ids;
      if (typeof assertBaselineLocksOwned !== 'function' || typeof verifyRegistryRestoreReceipt !== 'function' ||
          !baselineLocksHeld || selected.length !== expectedIntents.size ||
          selected.some(id => !expectedIntents.has(id) || !baselineLocksHeld.has(id) || typeof restoredEpochs[id] !== 'string') ||
          new Set(terrariumIds).size !== expectedIntents.size || terrariumIds.some(id => !expectedIntents.has(id))) throw proofError();
    }
    const work = async held => forEachLocked(terrariumIds, async (tPaths, id) => {
      if (typeof restoredEpochs[id] !== 'string') return;
      assertBaselineLocksOwned?.();
      lifecycleService.finalizeRestoreRepairLocked(tPaths, { epoch: restoredEpochs[id], verifyRegistry: intent => verifyRegistry ? verifyRegistry(id, registryPlan?.target?.[id], intent) : true,
        ...(assertBaselineLocksOwned ? { assertBaselineLocksOwned } : {}),
        ...(verifyRegistryRestoreReceipt ? { verifyRegistryRestoreReceipt } : {}),
        ...(expectedIntents ? { registryRestoreExpectedIntent: { binding: registryRestoreCleanup.binding, intentSha256: expectedIntents.get(id) } } : {}) });
    }, incomingTerrariums, held, expectedRegistry);
    const finish = async held => {
      await work(held);
      if (!registryRestoreCleanup) retireCompletedRepairs?.();
    };
    if (baselineLocksHeld) return finish(baselineLocksHeld);
    return withRestoreLocks({ terrariumIds, incomingTerrariums, expectedRegistry }, ({ baselineLocksHeld: held }) => finish(held));
  }
  async function markRestorePublicationCompleted({ terrariumIds, incomingTerrariums = [], baselineLocksHeld = null, expectedRegistry = null, assertBaselineLocksOwned, verifyRegistryRestoreReceipt }) {
    const work = async held => forEachLocked(terrariumIds, async (tPaths) => {
      assertBaselineLocksOwned?.();
      if (verifyRegistryRestoreReceipt) lifecycleService.markRestorePublicationCompletedLocked(tPaths, assertBaselineLocksOwned, verifyRegistryRestoreReceipt);
      else if (assertBaselineLocksOwned) lifecycleService.markRestorePublicationCompletedLocked(tPaths, assertBaselineLocksOwned);
      else lifecycleService.markRestorePublicationCompletedLocked(tPaths);
    }, incomingTerrariums, held, expectedRegistry);
    if (baselineLocksHeld) return work(baselineLocksHeld);
    return withRestoreLocks({ terrariumIds, incomingTerrariums, expectedRegistry }, ({ baselineLocksHeld: held }) => work(held));
  }
  return { preflightRestore, prepareRestore, inspectRegistryRestoreRepairIntents, applyRestore, finalizeRestore, markRestorePublicationCompleted, abandonRestore, withRestoreLocks, withRegistryRestoreAbortLocks, withOrderedRestoreApplyLocks };
}

module.exports = { createRestoreLifecycleAdapter, baselineWriteTerrariumIds };
