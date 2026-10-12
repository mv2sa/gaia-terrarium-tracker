'use strict';

const { withFileMutationLock } = require('./fs-mutation-lock');

// Restore owns the archive transaction; this adapter owns only the lifecycle fence around it.
// Journals are removed only when a matching replay proves that the old operation is already
// durable and its epoch differs from the restored authority. Everything else remains evidence.
function createRestoreLifecycleAdapter({ fs, lifecycleService, getTerrariumPaths, getTerrariumPathsStrict, loadRegistry,
  mutateRegistryDurably, generateBaselineMarkdown, getRegistryTerrariums, lock = withFileMutationLock }) {
  const ids = (items, registry, incomingTerrariums) => [...new Set(items)].filter(id => {
    const item = incomingTerrariums.find(candidate => candidate?.id === id)
      || getRegistryTerrariums(registry).find(candidate => candidate?.id === id);
    return item && item.role !== 'reference';
  }).sort();
  const fail = (code, message) => Object.assign(new Error(message), { code, status: 409 });
  const lockIds = (terrariumIds, incomingTerrariums, expectedRegistry) => {
    const registry = expectedRegistry || loadRegistry({ strict: true });
    return { registry, ids: ids(terrariumIds, registry, incomingTerrariums) };
  };
  const withRestoreLocks = async ({ terrariumIds, incomingTerrariums, expectedRegistry = null }, callback) => {
    const { ids: lockableIds } = lockIds(terrariumIds, incomingTerrariums, expectedRegistry);
    const held = new Set(lockableIds);
    const acquire = async index => {
      if (index === lockableIds.length) {
        for (const id of lockableIds) {
          await lifecycleService.assertRepairClearLocked((getTerrariumPathsStrict || getTerrariumPaths)(id));
        }
        return callback({ baselineLocksHeld: held });
      }
      const id = lockableIds[index];
      const tPaths = (getTerrariumPathsStrict || getTerrariumPaths)(id);
      return lock(`${tPaths.baselineJsonFile}.mutation-lock`, () => acquire(index + 1), { fsImpl: fs,
        busyError: () => fail('LIFECYCLE_LOCK_BUSY', `Lifecycle lock is busy for ${id}`) });
    };
    return acquire(0);
  };
  const forEachLocked = async (terrariumIds, callback, incomingTerrariums, baselineLocksHeld, expectedRegistry = null) => {
    const { ids: lockableIds } = lockIds(terrariumIds, incomingTerrariums, expectedRegistry);
    for (const id of lockableIds) {
      const tPaths = (getTerrariumPathsStrict || getTerrariumPaths)(id);
      await callback(tPaths, id);
    }
  };
  async function preflightRestore({ terrariumIds, incomingTerrariums = [] }) {
    await withRestoreLocks({ terrariumIds, incomingTerrariums }, async () => {});
    return { checked: terrariumIds.length };
  }
  async function prepareRestore({ terrariumIds, restoredEpochs, incomingTerrariums = [], preparedPlan = null, registryPlan = null, baselineLocksHeld = null, expectedRegistry = null }) {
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
      const plannedTarget = getRegistryTerrariums(targetRegistry).find(item => item.id === id) || null;
      if (JSON.stringify(plannedTarget) !== JSON.stringify(target || null)) {
        throw fail('LIFECYCLE_REPAIR_PENDING', `Restore registry target for ${id} was not prepared`);
      }
      lifecycleService.prepareRestoreRepairLocked(tPaths, {
        targetBytes: entry.buffer,
        markdownBytes: markdown?.buffer || null,
        aliasIntent: primary ? { name: primary.name, species: primary.species } : null,
        expectedRegistry: rawRegistry,
        targetRegistry
      });
    }, incomingTerrariums, held, expectedRegistry);
    if (baselineLocksHeld) await work(baselineLocksHeld);
    else await withRestoreLocks({ terrariumIds, incomingTerrariums, expectedRegistry }, ({ baselineLocksHeld: held }) => work(held));
    return { prepared: true };
  }
  async function abandonRestore({ terrariumIds, incomingTerrariums = [], baselineLocksHeld = null }) {
    const work = async held => forEachLocked(terrariumIds, async tPaths => {
      lifecycleService.abandonRestoreRepairLocked(tPaths);
    }, incomingTerrariums, held);
    if (baselineLocksHeld) return work(baselineLocksHeld);
    return withRestoreLocks({ terrariumIds, incomingTerrariums }, ({ baselineLocksHeld: held }) => work(held));
  }
  async function applyRestore({ terrariumIds, restoredEpochs, incomingTerrariums = [], baselineLocksHeld = null, publishRegistry = true }) {
    if (!terrariumIds.some(id => typeof restoredEpochs[id] === 'string')) return { checked: 0 };
    const aliasIntents = {};
    const work = async held => forEachLocked(terrariumIds, async (tPaths, id) => {
      const restoredEpoch = restoredEpochs[id];
      // Legacy v1 archives remain readable. They do not carry lifecycle epochs, so the
      // authority-aware supersession lane is intentionally dormant for those restores.
      if (typeof restoredEpoch !== 'string') return;
      const result = lifecycleService.completeRestoreRepairLocked
        ? lifecycleService.completeRestoreRepairLocked(tPaths, restoredEpoch)
        : await lifecycleService.completeRestoreLocked(tPaths, restoredEpoch, { repairRegistry: false });
      if (publishRegistry) aliasIntents[id] = result.alias_intent ?? result.registry_alias;
    }, incomingTerrariums, held);
    if (baselineLocksHeld) await work(baselineLocksHeld);
    else await withRestoreLocks({ terrariumIds, incomingTerrariums }, ({ baselineLocksHeld: held }) => work(held));
    return { checked: Object.keys(aliasIntents).length, aliasIntents };
  }
  async function finalizeRestore({ terrariumIds, restoredEpochs, incomingTerrariums = [], baselineLocksHeld = null, verifyRegistry, registryPlan = null, expectedRegistry = null }) {
    const work = async held => forEachLocked(terrariumIds, async (tPaths, id) => {
      if (typeof restoredEpochs[id] !== 'string') return;
      lifecycleService.finalizeRestoreRepairLocked(tPaths, { epoch: restoredEpochs[id], verifyRegistry: intent => verifyRegistry ? verifyRegistry(id, registryPlan?.target?.[id], intent) : true });
    }, incomingTerrariums, held, expectedRegistry);
    if (baselineLocksHeld) return work(baselineLocksHeld);
    return withRestoreLocks({ terrariumIds, incomingTerrariums, expectedRegistry }, ({ baselineLocksHeld: held }) => work(held));
  }
  async function markRestorePublicationCompleted({ terrariumIds, incomingTerrariums = [], baselineLocksHeld = null, expectedRegistry = null }) {
    const work = async held => forEachLocked(terrariumIds, async (tPaths) => {
      lifecycleService.markRestorePublicationCompletedLocked(tPaths);
    }, incomingTerrariums, held, expectedRegistry);
    if (baselineLocksHeld) return work(baselineLocksHeld);
    return withRestoreLocks({ terrariumIds, incomingTerrariums, expectedRegistry }, ({ baselineLocksHeld: held }) => work(held));
  }
  return { preflightRestore, prepareRestore, applyRestore, finalizeRestore, markRestorePublicationCompleted, abandonRestore, withRestoreLocks };
}

module.exports = { createRestoreLifecycleAdapter };
