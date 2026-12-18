'use strict';

const fs = require('fs');
const path = require('path');
const { fork } = require('child_process');
const { waitForChildMessage } = require('./delivery-waits');
const native = require('../../scripts/local-ci/delivery-supervision');

const evidenceModule = require.resolve('../../scripts/delivery/source-supervision-evidence');
const supervisionModule = require.resolve('../../scripts/local-ci/delivery-supervision');
const journalModule = require.resolve('../../scripts/delivery/source-journal');
const waitsModule = require.resolve('./delivery-waits');

function createFixtureRequests(child, { remainingMs = () => native.POLICY.startupMs } = {}) {
  let termination, closure;
  function request(phase, expected) {
    const response = waitForChildMessage(child, {
      accept: value => [expected, 'failed'].includes(value?.phase),
      timeoutMs: Math.max(1, Math.min(native.POLICY.startupMs, remainingMs()))
    });
    try { child.send({ phase }, error => { if (error) child.emit('error', error); }); }
    catch (error) { child.emit('error', error); }
    return response.then(message => {
      if (message.phase !== expected) throw new Error(`Native proof fixture ${phase} failed.`);
      return message;
    });
  }
  return {
    terminate: () => termination ||= request('terminate', 'terminal'),
    close: () => closure ||= request('close', 'closed')
  };
}

function absent(error) { return error.code === 'ENOENT' || error.code === 'ESRCH'; }

async function beforeCleanupDeadline(start, deadline) {
  const remaining = deadline - Date.now();
  if (remaining <= 0) throw new Error('Fixture disposal deadline exhausted.');
  const promise = start();
  let timer;
  try {
    return await Promise.race([promise, new Promise((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error('Fixture disposal deadline exhausted.')), remaining);
    })]);
  } finally { clearTimeout(timer); }
}

async function settleFixtureGroups(groups, members, deadline) {
  const pending = new Map(groups);
  function observedAlive(group) {
    if (!native.groupAlive(group.pid)) return false;
    for (const record of [group, ...members.filter(item => item.group === group.pid)]) {
      try {
        const found = native.identity(record.pid);
        if (found.start === record.start && found.group === group.pid) return true;
      } catch (error) { if (!absent(error)) throw error; }
    }
    throw new Error('Owned fixture group identity unavailable.');
  }
  for (const [signal, budget] of [['SIGTERM', native.POLICY.termMs], ['SIGKILL', native.POLICY.killMs]]) {
    for (const [pid, record] of pending) {
      if (!observedAlive(record)) { pending.delete(pid); continue; }
      try { process.kill(-pid, signal); } catch (error) { if (!absent(error)) throw error; }
    }
    const until = Math.min(deadline, Date.now() + budget);
    while (pending.size) {
      for (const [pid, record] of pending) if (!observedAlive(record)) pending.delete(pid);
      if (!pending.size || Date.now() >= until) break;
      await new Promise(resolve => setTimeout(resolve, native.POLICY.pollMs));
    }
  }
  if (pending.size) throw new Error('Owned fixture group cleanup unconfirmed.');
}

async function startNativeProofFixture({ root, requestId, pin, acceptance, extraGroups = 0,
  leaveUnregisteredMember = false, hideUnregisteredMember = false, distinctRoles = false,
  reportUnknownCleanup = false, failStartupAfterSpawn = false, failClose = false, ignoreWorkerSigterm = false,
  closeDelayMs = 0, disposalTimeoutMs = native.POLICY.startupMs }) {
  if (!Number.isSafeInteger(disposalTimeoutMs) || disposalTimeoutMs < 1 || disposalTimeoutMs > native.POLICY.startupMs) {
    throw new Error('Invalid fixture disposal budget.');
  }
  const workerFile = path.join(root, 'proof-worker.js');
  const supervisorFile = path.join(root, 'proof-supervisor.js');
  const coordinatorFile = path.join(root, 'proof-coordinator.js');
  if (distinctRoles) fs.writeFileSync(coordinatorFile, `
    const { connectSupervision } = require(${JSON.stringify(supervisionModule)});
    process.once('message', async control => {
      try {
        const client = await connectSupervision(control);
        client.close();
        process.send({ phase: 'registered' }, () => process.disconnect());
      } catch (_) { process.send({ phase: 'failed' }, () => process.disconnect()); }
    });
  `);
  fs.writeFileSync(workerFile, `
    const { fork, spawn } = require('child_process');
    const { connectSupervision, currentSupervision } = require(${JSON.stringify(supervisionModule)});
    const { createSourceJournal } = require(${JSON.stringify(journalModule)});
    const { waitForChildMessage, waitForChildClose } = require(${JSON.stringify(waitsModule)});
    if (${ignoreWorkerSigterm}) process.on('SIGTERM', () => {});
    process.once('message', async control => {
      let roleGroup, roleGroupClosed, roleCoordinator, roleCoordinatorClosed;
      try {
        const client = await connectSupervision(control);
        const journal = createSourceJournal({ cwd: process.cwd() });
        const handle = journal.begin('push', ${JSON.stringify(pin)}, null, 'push-proof-request', ${JSON.stringify(acceptance)}, {});
        handle.intent();
        handle.finish('unknown');
        const members = [];
        const distinctRolePids = { group: null, coordinator: null };
        let unregisteredPid = null;
        for (let index = 0; index < ${extraGroups}; index++) {
          await client.registerGroup(process.pid);
          members.push(process.pid);
        }
        if (${distinctRoles}) {
          roleGroup = spawn('/bin/cat', [], { detached: true, stdio: ['pipe', 'ignore', 'ignore'] });
          roleGroupClosed = waitForChildClose(roleGroup);
          await client.registerGroup(roleGroup.pid);
          distinctRolePids.group = roleGroup.pid;
          roleGroup.stdin.end();
          const groupClose = await roleGroupClosed;
          if (groupClose.code !== 0 || groupClose.signal !== null) throw new Error('Distinct group fixture failed to close.');

          roleCoordinator = fork(${JSON.stringify(coordinatorFile)}, [], { detached: false, execArgv: [],
            stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
          roleCoordinatorClosed = waitForChildClose(roleCoordinator);
          const registration = waitForChildMessage(roleCoordinator, { accept: value =>
            value?.phase === 'registered' || value?.phase === 'failed' });
          roleCoordinator.send(control);
          const coordinatorReady = await registration;
          if (coordinatorReady.phase !== 'registered') throw new Error('Distinct coordinator fixture failed to register.');
          const coordinatorClose = await roleCoordinatorClosed;
          if (coordinatorClose.code !== 0 || coordinatorClose.signal !== null) throw new Error('Distinct coordinator fixture failed to close.');
          distinctRolePids.coordinator = roleCoordinator.pid;
        }
        if (${leaveUnregisteredMember}) {
          const member = spawn('/bin/sleep', ['300'], { stdio: 'ignore' });
          unregisteredPid = member.pid;
        }
        await client.run(() => currentSupervision().bindOperation(handle.operationId));
        process.send({ operation: journal.read(handle.operationId), members, unregisteredPid, distinctRolePids });
        setInterval(() => {}, 1000);
      } catch (_) {
        if (roleGroup && roleGroup.stdin && !roleGroup.stdin.destroyed) roleGroup.stdin.end();
        if (roleGroupClosed) await roleGroupClosed.catch(() => {});
        if (roleCoordinator && roleCoordinator.connected) roleCoordinator.disconnect();
        if (roleCoordinatorClosed) await roleCoordinatorClosed.catch(() => {});
        process.send({ failed: true });
      }
    });
  `);
  fs.writeFileSync(supervisorFile, `
    const { fork } = require('child_process');
    const { createSupervision, identity } = require(${JSON.stringify(supervisionModule)});
    const { createSourceSupervisionEvidence } = require(${JSON.stringify(evidenceModule)});
    const requestId = ${JSON.stringify(requestId)};
    let worker, supervision, started = false, terminating = false, closing = false;
    let unregisteredPid = null;
    async function start() {
      if (started) return;
      started = true;
      const recorder = createSourceSupervisionEvidence({ cwd: process.cwd(), requestId });
      supervision = await createSupervision({ rootPid: () => worker && worker.pid, requestId,
        onObservation: value => {
          recorder.onObservation(value);
          process.send({ phase: 'owned-groups', groups: value.groups });
        },
        onBindOperation: value => recorder.bindOperation(value) });
      worker = fork(${JSON.stringify(workerFile)}, [], { cwd: process.cwd(), detached: true, execArgv: [],
        stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
      process.send({ phase: 'worker-started', identity: identity(worker.pid) });
      if (${failStartupAfterSpawn}) { process.send({ phase: 'failed' }); return; }
      worker.once('message', value => {
        if (value.failed) process.send({ phase: 'failed' });
        else {
          unregisteredPid = value.unregisteredPid;
          process.send({ phase: 'ready', workerPid: worker.pid, operation: value.operation,
            members: value.members, unregisteredPid, distinctRolePids: value.distinctRolePids });
        }
      });
      worker.once('error', () => process.send({ phase: 'failed' }));
      worker.send(supervision.control);
    }
    process.on('message', async message => {
      try {
        if (message?.phase === 'start') await start();
        else if (message?.phase === 'terminate' && !terminating) {
          terminating = true;
          if (${hideUnregisteredMember} && unregisteredPid) {
            const io = require('fs'), originalReadDir = io.readdirSync, originalKill = process.kill;
            io.readdirSync = (target, ...args) => {
              const entries = originalReadDir(target, ...args);
              return target === '/proc' ? entries.filter(entry => String(entry) !== String(unregisteredPid)) : entries;
            };
            process.kill = (pid, signal) => pid === -worker.pid
              ? originalKill(worker.pid, signal) : originalKill(pid, signal);
          }
          const result = await supervision.terminate();
          process.send({ phase: 'terminal', cleanup: ${reportUnknownCleanup} ? 'unknown' : result.cleanup });
        } else if (message?.phase === 'close' && !closing) {
          closing = true;
          if (${failClose}) { process.send({ phase: 'failed' }); return; }
          await supervision.close();
          if (${closeDelayMs} > 0) await new Promise(resolve => setTimeout(resolve, ${closeDelayMs}));
          process.send({ phase: 'closed' }, () => process.disconnect());
        }
      } catch (_) { process.send({ phase: 'failed' }); }
    });
    process.send({ phase: 'started' });
  `);
  const bootId = fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8');
  const child = fork(supervisorFile, [], { cwd: root, execArgv: [], stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
  const childClosed = new Promise(resolve => child.once('close', (code, signal) => resolve({ code, signal })));
  child.on('error', () => {}); // The guarded startup/request waits report errors while ownership stays reachable.
  const groups = new Map(), members = [];
  let ownershipUnknown = false, disposal, supervisor = null, disposalDeadline = null, workerRequested = false;
  const requests = createFixtureRequests(child, {
    remainingMs: () => disposalDeadline === null ? native.POLICY.startupMs : disposalDeadline - Date.now()
  });
  child.on('message', value => {
    if (value?.phase === 'worker-started') groups.set(value.identity.pid, value.identity);
    if (value?.phase === 'owned-groups') for (const record of value.groups || []) {
      groups.set(record.pid, { ...record, group: record.pgid });
    }
    if (value?.phase === 'ready' && value.unregisteredPid) {
      try { members.push(native.identity(value.unregisteredPid)); }
      catch (_) { ownershipUnknown = true; }
    }
  });

  function dispose() {
    return disposal ||= (async () => {
      const deadline = Date.now() + disposalTimeoutMs;
      disposalDeadline = deadline;
      try {
        if (fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8') !== bootId) throw new Error('Fixture boot identity changed.');
        if (child.exitCode === null && child.signalCode === null) {
          try {
            // Only an observed terminal response (even unknown) permits close.
            // A rejected timer can leave a millisecond on the wall clock.
            await beforeCleanupDeadline(() => requests.terminate(), deadline);
            await beforeCleanupDeadline(() => requests.close(), deadline);
          } catch (_) { /* Anchored physical disposal below does not create termination proof. */ }
          if (child.exitCode === null && child.signalCode === null) {
            try {
              if (!supervisor || native.identity(supervisor.pid).start !== supervisor.start) throw new Error('Supervisor identity unavailable or changed.');
              child.kill('SIGTERM');
            } catch (error) { if (!absent(error)) throw error; }
          }
        }
        await settleFixtureGroups(groups, members, deadline);
        if (ownershipUnknown) throw new Error('Fixture ownership unavailable.');
        await beforeCleanupDeadline(() => childClosed, deadline);
        return { cleanup: 'confirmed' };
      } catch (error) {
        error.cleanupUnknown = true;
        throw error;
      }
    })();
  }

  const api = { child, childClosed, ...requests, dispose };
  try {
    supervisor = native.identity(child.pid);
    if (fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8') !== bootId) throw new Error('Fixture boot identity changed.');
    await waitForChildMessage(child, { accept: value => value?.phase === 'started' });
    const readyMessage = waitForChildMessage(child, { accept: value => ['ready', 'failed'].includes(value?.phase) });
    workerRequested = true;
    child.send({ phase: 'start' });
    const ready = await readyMessage;
    if (ready.phase !== 'ready') throw new Error('Native proof fixture failed to start.');
    return Object.assign(api, { operation: ready.operation, workerPid: ready.workerPid, members: ready.members,
      unregisteredPid: ready.unregisteredPid, distinctRolePids: ready.distinctRolePids });
  } catch (error) {
    if (workerRequested && !groups.size) ownershipUnknown = true;
    Object.defineProperty(error, 'fixture', { value: api });
    try { error.fixtureCleanup = await dispose(); }
    catch (_) { error.cleanupUnknown = true; }
    error.fixtureOwnedGroups = [...groups.keys()];
    throw error;
  }
}

module.exports = { createFixtureRequests, startNativeProofFixture };
