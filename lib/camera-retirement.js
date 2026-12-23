'use strict';

// One instance per application. The object identity separates old editors and in-flight reads
// from a later registration with the same ID. No camera credentials are kept in this map.
function createCameraRetirement({ loadRegistry, stageConfig, hasConfig, isHeld = () => false, hold, settled, ambiguousPair }) {
  const registrations = new Map();
  const staged = new Map();
  const uncertain = new Set();
  const held = id => uncertain.has(id) || isHeld(id);

  function registration(id) {
    const registry = loadRegistry({ strict: true });
    if (!registry.terrariums.some(item => item.id === id)) return null;
    // A replacement alongside the detached original is itself persistent
    // evidence of ambiguity, even if recording a hold also failed.
    if (held(id) || ambiguousPair?.(id)) throw new Error('Camera ownership requires review.');
    if (!registrations.has(id)) registrations.set(id, { key: Symbol(), retired: false, writing: false, controller: new AbortController() });
    return registrations.get(id);
  }

  function assertIdle(id) {
    const current = registrations.get(id);
    if (current?.writing) throw Object.assign(new Error('Camera update in progress.'), { code: 'CAMERA_BUSY' });
  }

  function invalidate(id) {
    const current = registrations.get(id);
    if (current) {
      current.retired = true;
      current.controller.abort();
    }
    registrations.delete(id);
  }

  function assertVacant(id) {
    assertIdle(id);
    if (id.length <= 64 && (held(id) || hasConfig(id))) {
      throw Object.assign(new Error('Camera ownership requires review.'), { code: 'CAMERA_REVIEW_REQUIRED' });
    }
  }

  function holdUncertain(id) {
    uncertain.add(id);
    invalidate(id);
    try { hold?.(id); } catch { /* Keep the process-local denial if storage also failed. */ }
  }

  function stage(id, registry, restoring = false) {
    assertIdle(id);
    const before = JSON.stringify(registry);
    let finish;
    try {
      // Longer registry IDs cannot own a file in the camera store.
      if (held(id)) throw Object.assign(new Error('Camera ownership requires review.'), { code: 'CAMERA_REVIEW_REQUIRED' });
      if (id.length <= 64) finish = stageConfig(id, false, restoring);
    } catch (error) {
      if (error.code === 'CAMERA_RECOVERY_REQUIRED') { holdUncertain(id); throw error; }
      if (error.code === 'CAMERA_REVIEW_REQUIRED') throw error;
      throw Object.assign(new Error('Camera storage unavailable.'), { code: 'CAMERA_RETIREMENT_FAILED' });
    }
    staged.set(id, finish?.identity);
    return {
      commit() {
        staged.delete(id);
        invalidate(id);
        try {
          finish?.('discard');
          if (finish?.identity && !restoring) settled?.(id, finish.identity);
          return true;
        }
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
        catch { holdUncertain(id); unchanged = false; }
        if (!unchanged) invalidate(id);
        return unchanged;
      }
    };
  }

  function retire(id) {
    if (!stage(id, undefined, true).commit()) throw new Error('Camera cleanup incomplete.');
  }

  function prepareSave(id) {
    if (held(id) || ambiguousPair?.(id)) throw new Error('Camera ownership requires review.');
    return stageConfig(id, true);
  }

  return { registration, assertIdle, assertVacant, stage, retire, isHeld: held, invalidate,
    stagedIdentity: id => staged.get(id), prepareSave };
}

module.exports = { createCameraRetirement };
