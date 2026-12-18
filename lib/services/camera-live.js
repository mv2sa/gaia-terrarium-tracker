'use strict';

const { randomUUID } = require('node:crypto');
const MAX_EDITORS = 256;

// The single camera router owns these revisions. A restart forgets all of
// them, so a delayed request cannot reuse a pre-restart editor.
function createCameraConfigBarrier() {
  const revisions = new Map();
  const active = new Set();

  async function run(id, expected, operation) {
    if (active.has(id)) return null;
    if (expected !== null && (!expected || expected !== revisions.get(id))) return null;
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
    read: (id, operation) => run(id, null, operation),
    mutate: (id, revision, operation) => run(id, revision || '', operation)
  };
}

module.exports = { createCameraConfigBarrier };
