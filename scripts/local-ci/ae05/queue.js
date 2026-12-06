'use strict';

const PIN = ['head', 'candidateTree', 'comparisonBase', 'sourceDigest', 'policyDigest',
  'dependencyDigest', 'toolchainDigest', 'environmentDigest', 'fingerprint'];
const ID = /^[a-f0-9]{32}$/;
const NATIVE_ID = /^(?:[a-f0-9]{32}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/;
const MAX_REQUESTS = 1024;
const keys = (value, expected) => value && typeof value === 'object' && !Array.isArray(value) &&
  Object.keys(value).sort().join(',') === [...expected].sort().join(',');

function validRequest(r, time) {
  return keys(r, ['id', 'cwd', 'scratchParent', 'candidate', 'expiresAt', 'runtimeMs']) &&
    typeof r.id === 'string' && ID.test(r.id) &&
    [r.cwd, r.scratchParent].every(p => typeof p === 'string' && p.startsWith('/') && p.length <= 4096) &&
    keys(r.candidate, PIN) && PIN.every(k => typeof r.candidate[k] === 'string' &&
      /^[a-f0-9]{40,64}$/.test(r.candidate[k])) &&
    Number.isSafeInteger(r.expiresAt) && r.expiresAt > time &&
    Number.isSafeInteger(r.runtimeMs) && r.runtimeMs >= 3600000 && r.runtimeMs <= 86400000;
}

// The coordinator must independently authorize and canonicalize paths and durably record transitions.
function createQueue({ capacity = 1, now = Date.now } = {}) {
  if (![1, 2].includes(capacity) || typeof now !== 'function') throw new TypeError('invalid queue configuration');
  const entries = new Map();
  const runIds = new Set();
  let armed = true;
  function enqueue(request) {
    const time = now();
    if (!armed || !Number.isSafeInteger(time) || !validRequest(request, time) ||
        entries.size >= MAX_REQUESTS || entries.has(request.id)) throw new Error('QUEUE_REFUSED');
    entries.set(request.id, { request: { ...request, candidate: { ...request.candidate } }, state: 'queued', slot: null });
  }
  function claim(id, preferredSlot) {
    if (!armed) return null;
    const time = now();
    if (!Number.isSafeInteger(time)) { armed = false; return null; }
    const first = [...entries.values()].find(entry => entry.state === 'queued');
    if (!first || first.request.expiresAt <= time || first.request.id !== id) return null;
    const active = [...entries.values()].filter(entry => entry.state === 'claimed');
    if (active.some(entry => entry.request.cwd === first.request.cwd ||
        entry.request.scratchParent === first.request.scratchParent)) return null;
    const eligible = Array.from({ length: capacity }, (_, i) => i + 1);
    const slot = eligible.find(n => (preferredSlot === undefined || preferredSlot === n) && !active.some(e => e.slot === n));
    if (!slot) return null;
    first.state = 'claimed';
    first.slot = slot;
    return { slot, request: { ...first.request, candidate: { ...first.request.candidate } } };
  }
  function cancel(id) {
    const entry = entries.get(id);
    if (!entry || entry.state !== 'queued') return false;
    entry.state = 'cancelled';
    return true;
  }
  function expire(at = now()) {
    if (!Number.isSafeInteger(at) || at < 0) throw new TypeError('invalid expiration time');
    const expired = [];
    for (const entry of entries.values()) {
      if (entry.state === 'queued' && entry.request.expiresAt <= at) {
        entry.state = 'expired';
        expired.push(entry.request.id);
      }
    }
    return expired;
  }
  function finish(id, result) {
    const entry = entries.get(id);
    if (!entry || entry.state !== 'claimed') return false;
    const shape = keys(result, ['outcome', 'cleanup', 'nativeRunId']);
    const nativeId = shape && typeof result.nativeRunId === 'string' && NATIVE_ID.test(result.nativeRunId) ?
      result.nativeRunId.replaceAll('-', '') : null;
    const terminal = shape && ['passed', 'failed', 'cancelled'].includes(result.outcome) &&
      result.cleanup === 'confirmed' && nativeId !== null && !runIds.has(nativeId);
    const notStarted = shape && result.outcome === 'not-started' &&
      result.cleanup === 'confirmed' && result.nativeRunId === null;
    if (!terminal && !notStarted) { armed = false; entry.state = 'unknown'; return false; }
    if (terminal) runIds.add(nativeId);
    entry.state = 'finished';
    entry.slot = null;
    return true;
  }
  function status(id) {
    const entry = entries.get(id);
    return { armed, capacity, slots: [...entries.values()].filter(e => e.slot !== null)
      .map(e => ({ slot: e.slot, own: e.request.id === id })), request: entry ?
      { id, state: entry.state, slot: entry.slot } : null };
  }
  return { enqueue, claim, cancel, expire, finish, disarm: () => { armed = false; }, status };
}

module.exports = { createQueue };
