'use strict';

// One instance per application. The object identity separates old editors and in-flight reads
// from a later registration with the same ID. No camera credentials are kept in this map.
function createCameraRetirement({ loadRegistry, stageConfig, hasConfig, isHeld = () => false }) {
  const registrations = new Map();
  const staged = new Set();

  function registration(id) {
    const registry = loadRegistry({ strict: true });
    if (!registry.terrariums.some(item => item.id === id)) return null;
    if (isHeld(id)) throw new Error('Camera ownership requires review.');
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

  function assertVacant(id) {
    assertIdle(id);
    if (id.length <= 64 && (isHeld(id) || hasConfig(id))) {
      throw Object.assign(new Error('Camera ownership requires review.'), { code: 'CAMERA_REVIEW_REQUIRED' });
    }
  }

  function stage(id, registry, restoring = false) {
    assertIdle(id);
    const before = JSON.stringify(registry);
    let finish;
    try {
      // Longer registry IDs cannot own a file in the camera store.
      if (isHeld(id)) throw Object.assign(new Error('Camera ownership requires review.'), { code: 'CAMERA_REVIEW_REQUIRED' });
      if (id.length <= 64) finish = stageConfig(id, false, restoring);
    } catch (error) {
      if (error.code === 'CAMERA_RECOVERY_REQUIRED') { invalidate(id); throw error; }
      if (error.code === 'CAMERA_REVIEW_REQUIRED') throw error;
      throw Object.assign(new Error('Camera storage unavailable.'), { code: 'CAMERA_RETIREMENT_FAILED' });
    }
    staged.add(id);
    return {
      commit() {
        staged.delete(id);
        invalidate(id);
        try { finish?.('discard'); return true; }
        catch { return false; }
      },
      cancel() {
        staged.delete(id);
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
    if (!stage(id, undefined, true).commit()) throw new Error('Camera cleanup incomplete.');
  }

  return { registration, assertIdle, assertVacant, stage, retire, isHeld, invalidate,
    isStaged: id => staged.has(id), prepareSave: id => stageConfig(id, true) };
}

module.exports = { createCameraRetirement };
