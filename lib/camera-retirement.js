'use strict';

// One instance per application. The object identity separates old editors and in-flight reads
// from a later registration with the same ID. No camera credentials are kept in this map.
function createCameraRetirement({ loadRegistry, stageConfig }) {
  const registrations = new Map();

  function registration(id) {
    const registry = loadRegistry({ strict: true });
    if (!registry.terrariums.some(item => item.id === id)) return null;
    if (!registrations.has(id)) registrations.set(id, { key: Symbol(), retired: false, writing: false });
    return registrations.get(id);
  }

  function assertIdle(id) {
    const current = registrations.get(id);
    if (current?.writing) throw Object.assign(new Error('Camera update in progress.'), { code: 'CAMERA_BUSY' });
  }

  function invalidate(id) {
    const current = registrations.get(id);
    if (current) current.retired = true;
    registrations.delete(id);
  }

  function stage(id, registry) {
    assertIdle(id);
    const before = JSON.stringify(registry);
    let finish;
    try {
      // Longer registry IDs cannot own a file in the camera store.
      if (id.length <= 64) finish = stageConfig(id);
    } catch (error) {
      if (error.code === 'CAMERA_RECOVERY_REQUIRED') { invalidate(id); throw error; }
      throw Object.assign(new Error('Camera storage unavailable.'), { code: 'CAMERA_RETIREMENT_FAILED' });
    }
    return {
      commit() {
        invalidate(id);
        try { finish?.('discard'); return true; }
        catch { return false; }
      },
      cancel() {
        // A throw can follow a durable journal or even a committed registry.
        // Strict reads reject pending publication. Never revive on ID alone.
        let unchanged = false;
        try { unchanged = JSON.stringify(loadRegistry({ strict: true, raw: true })) === before; }
        catch { /* Leave the camera inactive until the registry is recovered. */ }
        try { finish?.(unchanged ? 'restore' : 'hold'); }
        catch { unchanged = false; }
        if (!unchanged) invalidate(id);
        return unchanged;
      }
    };
  }

  function retire(id) {
    if (!stage(id).commit()) throw new Error('Camera cleanup incomplete.');
  }

  function retireNewIds(present, target) {
    for (const { id } of target.terrariums) {
      if (!present.has(id)) retire(id);
    }
  }

  return { registration, assertIdle, stage, retire, retireNewIds, prepareSave: id => stageConfig(id, true) };
}

// Restore can reintroduce an ID deleted by a version that left the camera
// configured. Compare inside the registry lock, after plan validation but
// before either publisher can journal the new registration. Never act on
// existing IDs, including when a completed plan is reconciled on retry.
function protectRestoreMutation(mutate, cameras) {
  if (!cameras || !mutate) return mutate;
  return (apply, options) => mutate(async current => {
    const present = new Set(current.terrariums.map(item => item.id));
    const next = await apply(current);
    cameras.retireNewIds(present, next.registry ?? next);
    return next;
  }, options);
}

module.exports = { createCameraRetirement, protectRestoreMutation };
