'use strict';

const { randomUUID } = require('node:crypto');
const MAX_EDITORS = 256;

// The single camera router owns these revisions. A restart forgets all of
// them, so a delayed request cannot reuse a pre-restart editor.
function createCameraConfigBarrier() {
  const revisions = new Map();
  const active = new Set();

  function isCurrent(id, revision) {
    return Boolean(revision) && revision === revisions.get(id) && !active.has(id);
  }

  async function run(id, operation) {
    active.add(id);
    try {
      const value = await operation();
      const revision = randomUUID();
      // Bound even arbitrary Owner-supplied ids. Eviction only forces a reload.
      revisions.delete(id);
      if (revisions.size >= MAX_EDITORS) revisions.delete(revisions.keys().next().value);
      revisions.set(id, revision);
      return { value, revision };
    } finally {
      active.delete(id);
    }
  }

  return {
    isCurrent,
    read: async (id, operation) => active.has(id) ? null : run(id, operation),
    mutate: async (id, revision, operation) => isCurrent(id, revision) ? run(id, operation) : null
  };
}

module.exports = { createCameraConfigBarrier };
