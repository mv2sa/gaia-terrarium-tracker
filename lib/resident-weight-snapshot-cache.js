'use strict';

// Retention accounting, not a claim about V8 heap usage. Charge all occurrences
// (including shared references), UTF-16 strings, object slots and collection space.
function freezeAndCharge(value) {
  if (typeof value === 'string') return 48 + value.length * 2;
  if (value === null || typeof value !== 'object') return 16;
  let charge = 96;
  for (const [key, child] of Object.entries(value)) charge += 48 + key.length * 2 + freezeAndCharge(child);
  Object.freeze(value);
  return charge;
}

function createResidentWeightSnapshotCache({ nowMs, maxNamespaces = 8, maxProjections = 8,
  maxBytes = 256 * 1024 * 1024, maxNamespaceBytes = 192 * 1024 * 1024, ttlMs = 5 * 60 * 1000 }) {
  const namespaces = new Map();
  let retained = 0, lastClock = null;
  function remove(key) {
    const entry = namespaces.get(key);
    if (entry) { retained -= entry.charge; namespaces.delete(key); }
  }
  function clock() {
    const now = nowMs();
    if (!Number.isFinite(now) || lastClock !== null && now < lastClock) {
      namespaces.clear(); retained = 0; lastClock = Number.isFinite(now) ? now : null;
      return null;
    }
    lastClock = now;
    for (const [key, entry] of namespaces) if (now - entry.created >= ttlMs) remove(key);
    return now;
  }
  function trim() {
    while (namespaces.size > maxNamespaces || retained > maxBytes) remove(namespaces.keys().next().value);
  }
  function snapshot(key, revision, load) {
    const now = clock();
    const prior = namespaces.get(key);
    if (prior && prior.revision === revision) {
      namespaces.delete(key); namespaces.set(key, prior);
      return prior.value;
    }
    remove(key);
    const value = load();
    const charge = freezeAndCharge(value) + 512 + 2 * (key.length + revision.length);
    if (now !== null && charge <= maxNamespaceBytes && charge <= maxBytes) {
      namespaces.set(key, { revision, value, charge, created: now, projections: new Map() });
      retained += charge; trim();
    }
    return value;
  }
  function projection(key, revision, residentId, build) {
    const now = clock();
    const entry = namespaces.get(key);
    if (!entry || entry.revision !== revision || now === null) return build();
    const prior = entry.projections.get(residentId);
    if (prior) {
      entry.projections.delete(residentId); entry.projections.set(residentId, prior);
      return prior.value;
    }
    const value = build(), charge = freezeAndCharge(value) + 256 + residentId.length * 2;
    // Oversized projections remain servable, but never evict the validated event
    // snapshot just to repeatedly replace it with an oversized projection.
    if (entry.charge + charge > maxNamespaceBytes || charge > maxBytes) return value;
    entry.projections.set(residentId, { value, charge }); entry.charge += charge; retained += charge;
    trimProjections(entry);
    trim();
    return value;
  }
  function trimProjections(entry) {
    if (entry.projections.size > maxProjections) {
      const oldest = entry.projections.keys().next().value;
      const dropped = entry.projections.get(oldest);
      entry.projections.delete(oldest); entry.charge -= dropped.charge; retained -= dropped.charge;
    }
  }
  return { snapshot, projection, invalidate: remove };
}
module.exports = { createResidentWeightSnapshotCache };
