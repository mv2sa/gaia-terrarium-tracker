'use strict';

const { AsyncLocalStorage } = require('node:async_hooks');
const { performance } = require('node:perf_hooks');

// Ownership is explicit: run() retains the returned promise, and defer() reserves
// ownership before dispatch. Neither HTTP response events nor socket counts settle work.
function createRuntimeLifecycle({ timeoutMs = 25000, cancelReserveMs = 5000,
  now = () => performance.now(), setTimeoutFn = setTimeout, clearTimeoutFn = clearTimeout } = {}) {
  if (!Number.isFinite(timeoutMs) || !Number.isFinite(cancelReserveMs) ||
      timeoutMs <= 0 || cancelReserveMs < 0 || cancelReserveMs >= timeoutMs) {
    throw new RangeError('Invalid shutdown budget');
  }
  const context = new AsyncLocalStorage(), pending = new Set();
  const producers = [], cancellations = [], resources = [], failures = [];
  let phase = 'running', cancelling = false, deadline = null, signal;
  let resultPromise, resolveResult, wake, deadlineTimer, cancellationTimer;

  function changed() {
    if (wake) { const notify = wake; wake = null; notify(); }
  }

  function unavailable() {
    return Object.assign(new Error('Runtime is shutting down'), { code: 'RUNTIME_SHUTTING_DOWN', status: 503 });
  }

  function reserve(label, internal = false) {
    if (!internal && phase !== 'running' && !(phase === 'stopping' && context.getStore()?.active)) throw unavailable();
    const entry = { label, active: true };
    pending.add(entry);
    let resolve, reject;
    let started = false;
    const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
    const settle = () => { entry.active = false; pending.delete(entry); changed(); };
    // Observe both outcomes without creating an unhandled rejected finally() promise.
    promise.then(settle, settle);
    return {
      promise,
      reject(error) {
        if (started) { failures.push(`${label}:dispatch`); return; }
        started = true; reject(error);
      },
      execute(fn) {
        if (started || phase === 'timed_out') return;
        started = true;
        try { resolve(context.run(entry, fn)); }
        catch (error) { reject(error); }
      }
    };
  }

  function run(label, fn) {
    const ticket = reserve(label);
    ticket.execute(fn);
    return ticket.promise;
  }

  function defer(label, dispatch, fn) {
    const ticket = reserve(label);
    try { dispatch(() => ticket.execute(fn)); }
    catch (error) { ticket.reject(error); }
    return ticket.promise;
  }

  function invoke({ label, fn }) {
    const ticket = reserve(label, true);
    ticket.execute(fn);
    return ticket.promise.then(value => {
      if (value && Number(value.status) >= 400) { failures.push(label); return false; }
      return true;
    }, () => { failures.push(label); return false; });
  }

  function register(list, label, fn, after = []) {
    if (phase !== 'running' && phase !== 'stopping') throw unavailable();
    if (list.some(hook => hook.label === label)) throw new Error(`Duplicate lifecycle hook: ${label}`);
    const hook = { label, fn, after };
    list.push(hook);
    if (phase === 'stopping' && (list === producers || (list === cancellations && cancelling))) void invoke(hook);
  }

  async function closeResources() {
    const remaining = new Set(resources), outcomes = new Map();
    while (remaining.size && phase === 'closing') {
      const ready = [...remaining].find(hook => hook.after.every(label => outcomes.has(label)));
      // Unknown dependencies and cycles fail closed, never close a provider under consumers.
      if (!ready) { for (const hook of remaining) failures.push(hook.label); return; }
      remaining.delete(ready);
      if (ready.after.some(label => !outcomes.get(label))) {
        failures.push(ready.label); outcomes.set(ready.label, false);
      } else outcomes.set(ready.label, await invoke(ready));
    }
  }

  function finish(status) {
    phase = status === 'timed_out' ? 'timed_out' : 'closed';
    clearTimeoutFn(deadlineTimer);
    clearTimeoutFn(cancellationTimer);
    changed();
    resolveResult({ status, signal, deadline, pending: [...pending].map(entry => entry.label), failures: [...failures] });
  }

  async function drain() {
    // Recheck after every settlement: an accepted operation can enqueue descendants
    // while stopping. A single Promise.all snapshot would lose those descendants.
    while (pending.size && phase === 'stopping') await new Promise(resolve => { wake = resolve; });
    if (phase !== 'stopping') return;
    phase = 'closing';
    clearTimeoutFn(cancellationTimer);
    await closeResources();
    if (phase === 'closing') finish(failures.length ? 'failed' : 'drained');
  }

  function shutdown(reason) {
    if (resultPromise) return resultPromise;
    // Fence synchronously, before any stop callback or promise continuation runs.
    phase = 'stopping'; signal = reason; deadline = now() + timeoutMs;
    resultPromise = new Promise(resolve => { resolveResult = resolve; });
    deadlineTimer = setTimeoutFn(() => finish('timed_out'), timeoutMs);
    cancellationTimer = setTimeoutFn(() => {
      cancelling = true;
      for (const hook of [...cancellations]) void invoke(hook);
    }, timeoutMs - cancelReserveMs);
    for (const hook of [...producers]) void invoke(hook);
    void drain();
    return resultPromise;
  }

  function admission(req, res, next) {
    if (phase === 'running') return next();
    res.setHeader('Connection', 'close');
    res.setHeader('Cache-Control', 'no-store');
    return res.status(503).json({ code: 'RUNTIME_SHUTTING_DOWN' });
  }

  return {
    run, defer, shutdown, admission,
    isAccepting: () => phase === 'running',
    registerProducer: (label, fn) => register(producers, label, fn),
    registerCancellation: (label, fn) => register(cancellations, label, fn),
    registerResource: (label, fn, { after = [] } = {}) => register(resources, label, fn, [...after]),
    reportFailure: label => { failures.push(label); }
  };
}

module.exports = { createRuntimeLifecycle };
