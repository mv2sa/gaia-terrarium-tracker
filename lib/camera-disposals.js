'use strict';

const { disposeRetiredCamera } = require('./camera-retirement-store');

// The registry journal owns the transition until publication. This separate
// record survives the interval between journal removal and request cleanup.
// It contains file identities only, never the credential payload.
function createCameraDisposals({ fs, registryFile, pattern, config, read, write, logger = console }) {
  const file = `${registryFile}.camera-disposals`;
  const invalid = () => new Error('Camera cleanup requires review.');
  function entries() {
    const bytes = read(file);
    if (!bytes) return new Map();
    const rows = JSON.parse(bytes);
    if (!Array.isArray(rows)) throw invalid();
    const map = new Map();
    for (const [id, identity] of rows) {
      if (map.has(id) || typeof id !== 'string' || !pattern.test(id) || !/^\d+:\d+:\d+:\d+$/.test(identity)) throw invalid();
      map.set(id, identity);
    }
    return map;
  }

  function remember(removed, records) {
    if (!records?.length) return;
    const pending = entries();
    for (const [id, identity] of records) {
      if (!removed.includes(id) || typeof identity !== 'string' || !/^\d+:\d+:\d+:\d+$/.test(identity) ||
          (pending.has(id) && pending.get(id) !== identity)) throw invalid();
      pending.set(id, identity);
    }
    write(fs, file, JSON.stringify([...pending]));
  }

  function settled(id, identity) {
    const pending = entries();
    if (!pending.has(id)) return;
    if (pending.get(id) !== identity) throw invalid();
    pending.delete(id);
    write(fs, file, JSON.stringify([...pending]));
  }

  function recover(loadRegistry) {
    const pending = entries();
    if (!pending.size) return;
    const current = new Set(loadRegistry({ strict: true, raw: true }).terrariums.map(item => item.id));
    for (const [id, identity] of pending) {
      try {
        if (current.has(id)) throw invalid();
        disposeRetiredCamera(config(id), identity);
        settled(id, identity);
      } catch {
        // The durable record blocks this ID. Keep unrelated enclosures usable.
        logger.warn?.('[camera] Retired camera cleanup remains pending. Check private camera storage.');
      }
    }
  }
  return { remember, settled, recover, pending: id => entries().has(id) };
}

module.exports = { createCameraDisposals };
