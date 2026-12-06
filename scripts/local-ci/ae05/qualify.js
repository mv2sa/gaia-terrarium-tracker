'use strict';

const { createPressureGuard } = require('./pressure');
const { createQueue } = require('./queue');
const { monotonicMs } = require('./snapshot-timing');

const NOT_SETTLED = Object.freeze({ outcome: 'unknown', cleanup: 'unknown', nativeRunId: null });
const transportOutcome = { 'not-started': 'refused', cancelled: 'aborted', failed: 'failed', passed: 'passed', unknown: 'unknown' };

// Pure orchestration: injected edges provide real observations and native admission.
// A Dagu connection supplies only an exact ID and never a spec, path, or command.
function createQualification({ entries, capacity = 1, serial = false, persist, sample, confirmBase, native,
  now = Date.now, monotonic = monotonicMs, waitForSample }) {
  const queue = createQueue({ capacity, now });
  const ready = new Map();
  const active = new Map();
  const done = new Set();
  const watch = new Map();
  let actionInProgress = false;
  let disarmed = false;
  let custodyUnknown = false;
  for (const entry of entries) {
    queue.enqueue(entry.request);
    watch.set(entry.request.id, createPressureGuard({ requiredBytes: entry.requiredRAM }));
    persist({ id: entry.request.id, kind: 'queued', at: monotonic() });
  }
  function finish(id, outcome) {
    if (done.has(id)) return;
    done.add(id);
    ready.get(id)?.(outcome);
    ready.delete(id);
  }
  function disarm({ unknown = false } = {}) {
    disarmed = true;
    custodyUnknown ||= unknown;
    queue.disarm();
    for (const { request: { id } } of entries) if (!active.has(id)) finish(id, 'refused');
  }
  function cancel(id) {
    if (active.has(id)) return false;
    if (!queue.cancel(id)) return false;
    persist({ id, kind: 'cancelled', at: monotonic() });
    finish(id, 'refused');
    return true;
  }
  function stop(id) {
    const record = active.get(id);
    if (!record) return false;
    persist({ id, kind: 'stop-requested', at: monotonic() });
    record.abort.abort();
    return true;
  }
  function onRun(id) {
    if (disarmed || done.has(id) || ready.has(id) || queue.status(id).request?.state !== 'queued') return 'refused';
    persist({ id, kind: 'dispatched', at: monotonic() });
    return new Promise(resolve => ready.set(id, resolve));
  }
  function expire() {
    for (const id of queue.expire()) {
      persist({ id, kind: 'terminal', at: monotonic(), outcome: 'expired' });
      finish(id, 'refused');
    }
  }
  function observe(entry) {
    const peers = [...active.values()].filter(record => record.entry.request.id !== entry.request.id)
      .map(record => record.entry);
    const started = monotonic();
    let observation = sample(entry, peers);
    let reserved = 0;
    for (const peer of peers) {
      if (!Number.isSafeInteger(peer.requiredRAM) || peer.requiredRAM <= 0 ||
          !Number.isSafeInteger(reserved + peer.requiredRAM)) {
        observation = null;
        break;
      }
      reserved += peer.requiredRAM;
    }
    if (observation && Number.isSafeInteger(observation.memAvailableBytes) &&
        observation.memAvailableBytes >= reserved) {
      observation = { ...observation, memAvailableBytes: observation.memAvailableBytes - reserved };
    } else observation = null;
    const ended = monotonic();
    return watch.get(entry.request.id).observe(ended >= started && ended - started <= 5000 ? observation : null, ended);
  }
  function claimed(entry) {
    const { request, slot } = entry;
    expire();
    if (!queue.claim(request.id, slot)) { expire(); return; }
    const abort = new AbortController();
    active.set(request.id, { abort, entry });
    persist({ id: request.id, kind: 'claimed', at: monotonic(), slot });
    for (const [id, guard] of watch) if (id !== request.id) guard.reset();
    const beforeHeavyWork = async (stage, { signal = abort.signal, confirmLaunch } = {}) => {
      const eligible = () => {
        const time = now();
        return !custodyUnknown && !abort.signal.aborted && !signal.aborted && active.has(request.id) &&
          Number.isSafeInteger(time) && time < request.expiresAt;
      };
      if (['inspect', 'snapshot', 'run'].includes(stage)) {
        // A synchronous capture or snapshot copy may legitimately exceed the
        // sample-gap limit. Never reuse that streak: wait for a new one or refuse.
        const end = monotonic() + 75000;
        while (eligible()) {
          if (observe(entry) && eligible()) {
            if (confirmLaunch !== undefined) {
              let confirmed = false;
              try { confirmed = typeof confirmLaunch === 'function' && await confirmLaunch() === true; } catch (_) { /* refuse */ }
              if (!confirmed) throw new Error('AE05_LAUNCH_CONFIRMATION_FAILED');
              if (!eligible() || !observe(entry) || !eligible()) throw new Error('AE05_PRESSURE_NOT_READY');
            }
            return;
          }
          if (!waitForSample || monotonic() >= end || !eligible()) break;
          await waitForSample(signal);
          if (monotonic() > end) break;
        }
      }
      throw new Error('AE05_PRESSURE_NOT_READY');
    };
    const execute = async () => {
      let result = NOT_SETTLED;
      try {
        result = await native.run(request, slot, {
          signal: abort.signal, confirmCandidate: () => confirmBase(request),
          requiredBytes: entry.requiredBytes, requiredInodes: entry.requiredInodes,
          beforeHeavyWork,
          onExecution: (kind, at) => {
            if (!Number.isSafeInteger(at) || at < 0) throw new TypeError('AE05_EXECUTION_TIME_INVALID');
            persist({ id: request.id, kind, at, slot });
          },
        });
      } catch (_) { /* Unknown must not free ownership. */ }
      try {
        const liveBaseMatches = result.outcome === 'passed' ? await confirmBase(request) : false;
        const settled = queue.finish(request.id, result);
        persist({ id: request.id, kind: 'terminal', at: monotonic(), slot, ...result, liveBaseMatches });
        if (settled) active.delete(request.id);
        else disarm({ unknown: true });
        const outcome = result.outcome === 'passed' && !liveBaseMatches ? 'refused' : transportOutcome[result.outcome];
        finish(request.id, settled ? outcome : 'unknown');
      } catch (_) {
        disarm({ unknown: true });
        finish(request.id, 'unknown');
      }
    };
    void execute();
  }
  async function tick() {
    if (disarmed || actionInProgress) return;
    actionInProgress = true;
    try {
      expire();
      if (active.size >= (serial ? 1 : capacity)) return;
      const entry = entries.find(item => queue.status(item.request.id).request?.state === 'queued');
      if (!entry || !ready.has(entry.request.id) || [...active.values()].some(record => record.entry.slot === entry.slot)) return;
      if (!observe(entry)) return;
      if (!await confirmBase(entry.request)) { cancel(entry.request.id); return; }
      expire();
      if (!disarmed && !done.has(entry.request.id) && observe(entry)) claimed(entry);
    } catch (_) {
      disarm({ unknown: true });
    } finally {
      actionInProgress = false;
    }
  }
  return {
    cancel, stop, onRun, tick, disarm,
    state: () => ({ drained: active.size === 0 && done.size === entries.length, unresolved: active.size, disarmed }),
    custodyUnknown: () => custodyUnknown,
  };
}

module.exports = { createQualification };
