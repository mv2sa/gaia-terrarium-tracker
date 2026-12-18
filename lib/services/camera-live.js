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

  function advance(id) {
    const revision = randomUUID();
    // Bound even arbitrary Owner-supplied ids. Eviction only forces a reload.
    revisions.delete(id);
    if (revisions.size >= MAX_EDITORS) revisions.delete(revisions.keys().next().value);
    revisions.set(id, revision);
    return revision;
  }

  async function read(id, operation, recover) {
    if (active.has(id)) return null;
    // Retire only the uncertain revision. A late or repeated recovery cannot
    // invalidate a newer draft. Ordinary reads share the committed revision.
    const current = revisions.get(id);
    const revision = !current || recover === current ? advance(id) : current;
    const value = await operation();
    // A competing commit or recovery may have overtaken the asynchronous read.
    return isCurrent(id, revision) ? { value, revision } : null;
  }

  async function mutate(id, expected, operation) {
    if (!isCurrent(id, expected)) return null;
    active.add(id);
    // A rename or unlink can take effect before persistence reports failure.
    // Consume the revision on admission; only success returns a replacement.
    revisions.delete(id);
    try {
      const value = await operation();
      return { value, revision: advance(id) };
    } finally {
      active.delete(id);
    }
  }

  return { isCurrent, read, mutate };
}

module.exports = { createCameraConfigBarrier };
