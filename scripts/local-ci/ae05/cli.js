'use strict';

const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { readPrivateRegularFile } = require('../../delivery/admin-store-private');
const { confirmLiveBase } = require('../ae03/live-base');
const { createIngress, requestOutcome } = require('./dagu-bridge');
const { prepareProfile, loadProfile } = require('./managed-profile');
const { measureWindowPressure, readGrantPlan, persistObservation, recordTelemetry } = require('./window-plan');
const { createQualification } = require('./qualify');
const { evaluateTrials } = require('./trial-evidence');
const { openLeaseWindow } = require('./lease-window');
const { bindDispatcher, dispatcherSettled } = require('./dispatcher');
const { assertCoordinatorHost, assertDispatcherHost } = require('./host-custody');

async function confirmBase({ id, cwd, candidate }) {
  try {
    const readyAt = Date.now();
    const proof = await confirmLiveBase({ id, cwd, store: {
      startInput: () => ({ nonce: id, comparisonBase: candidate.comparisonBase, readyAt }),
      confirmStart: (request, result) => request === id && result.nonce === id &&
        result.comparisonBase === candidate.comparisonBase && result.observedAt > readyAt,
    } });
    return proof === true;
  } catch (_) { return false; }
}

function applyActions(plan, broker, checked) {
  for (const { request: { id } } of plan.entries) {
    for (const action of ['cancel', 'stop']) {
      const key = `${action}-${id}`;
      if (checked.has(key)) continue;
      const file = path.join(plan.inputDirectory, key);
      let input;
      try { input = JSON.parse(readPrivateRegularFile(file, { maxBytes: 1024 }).text); }
      catch (error) { if (error.code === 'ENOENT') continue; throw error; }
      if (input?.id !== id || input?.action !== action || input?.boot !== plan.boot) throw new Error('AE05_ACTION_INVALID');
      checked.add(key);
      broker[action](id);
    }
  }
}

async function coordinate(plan) {
  assertCoordinatorHost(plan.hostView, plan.boot);
  const profile = loadProfile(plan, __filename);
  const dispatcher = bindDispatcher(plan);
  let ingress, loopStarted = false, workAdmitted = false, ingressClosed = false, nativeClosed = false;
  let buffering = true;
  const queued = [];
  const broker = createQualification({
    entries: plan.entries, capacity: plan.capacity, serial: plan.serial,
    native: { run(...args) {
      workAdmitted = true;
      return native.run(...args);
    } }, confirmBase,
    sample: (waiting, active) => measureWindowPressure(plan.inputDirectory, waiting, active),
    persist: observation => {
      if (!buffering) return persistObservation(plan.stateDirectory, observation);
      if (observation.kind !== 'queued' || queued.length >= 3) throw new Error('AE05_SETUP_EVENTS_INVALID');
      queued.push(observation);
    },
    waitForSample: signal => delay(1000, undefined, { signal }),
  });
  const ids = new Set(plan.entries.map(entry => entry.request.id));
  const actions = new Set();
  const end = Math.max(...plan.entries.map(({ request }) => request.expiresAt + request.runtimeMs)) + 180000;
  const checkExpiry = () => {
    if (plan.entries.some(({ request }) => request.expiresAt <= Date.now())) throw new Error('AE05_GRANT_WINDOW_INVALID');
  };
  checkExpiry();
  const native = openLeaseWindow({ directory: plan.stateDirectory, commonDirectory: plan.commonDirectory,
    capacity: plan.capacity, cgroupParent: plan.cgroupParent, hostView: plan.hostView, boot: plan.boot,
    verifyDispatcher: () => assertDispatcherHost(dispatcher, plan.hostView, plan.boot) });
  // Already-admitted gates keep their targeted AbortSignal. A coordinator
  // signal only disarms future claims and lets the current slots drain.
  const stop = () => broker.disarm();
  let ticker;
  try {
    profile.consume();
    for (const event of queued) persistObservation(plan.stateDirectory, event);
    buffering = false;
    ingress = createIngress({ address: profile.bridgeAddress, onRun: async id =>
      ids.has(id) && await profile.status(id) ? broker.onRun(id) : 'refused' });
    checkExpiry();
    await ingress.listen();
    checkExpiry();
    process.on('SIGTERM', stop);
    process.on('SIGINT', stop);
    ticker = setInterval(() => {
      try { recordTelemetry(plan); }
      catch (_) { broker.disarm({ unknown: true }); }
    }, 1000);
    loopStarted = true;
    while (!broker.state().drained && Date.now() < end) {
      applyActions(plan, broker, actions);
      await broker.tick();
      if (broker.custodyUnknown()) break;
      if (!broker.state().drained) await delay(1000);
    }
    if (!broker.state().drained) throw new Error('AE05_DRAIN_UNKNOWN');
    broker.disarm();
    await ingress.close();
    ingressClosed = true;
    persistObservation(plan.stateDirectory, { kind: 'native-drained' });
    // No replacement dispatcher is accepted. Delayed queued records have no
    // route to native admission once the bridge has closed.
    const settleAt = Date.now() + 180000;
    while (!dispatcherSettled(dispatcher) && Date.now() < settleAt) await delay(1000);
    if (!dispatcherSettled(dispatcher)) throw new Error('AE05_DAGU_CLEANUP_UNKNOWN');
    native.close();
    nativeClosed = true;
  } finally {
    clearInterval(ticker);
    broker.disarm();
    process.off('SIGTERM', stop);
    process.off('SIGINT', stop);
    if (ingress && !ingressClosed) {
      await ingress.close();
      ingressClosed = true;
    }
    if (!loopStarted && !workAdmitted && !nativeClosed && (!ingress || ingressClosed)) native.close();
  }
}

async function main([operation, argument, ...extra]) {
  if (extra.length || typeof argument !== 'string' || path.resolve(argument) !== argument) throw new Error('AE05_USAGE');
  switch (operation) {
    case 'dagu-worker': return await requestOutcome(argument, process.env.DAG_RUN_ID) === 'passed' ? 0 : 1;
    case 'prepare': prepareProfile(readGrantPlan(argument), __filename); return 0;
    case 'coordinate': await coordinate(readGrantPlan(argument)); return 0;
    case 'evaluate': {
      const result = evaluateTrials(JSON.parse(readPrivateRegularFile(argument, { maxBytes: 65536 }).text));
      process.stdout.write(`${JSON.stringify(result)}\n`);
      return result.accepted ? 0 : 1;
    }
    default: throw new Error('AE05_USAGE');
  }
}

if (require.main === module) {
  Promise.resolve().then(() => main(process.argv.slice(2))).then(code => { process.exitCode = code; }, error => {
    process.stderr.write(`${/^AE05_[A-Z_]+$/.test(error?.message || '') ? error.message : 'AE05_REFUSED_OR_UNKNOWN'}\n`);
    process.exitCode = 1;
  });
}

module.exports = { coordinate };
