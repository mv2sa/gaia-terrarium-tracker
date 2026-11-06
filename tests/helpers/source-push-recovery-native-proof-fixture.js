'use strict';

const fs = require('fs');
const path = require('path');
const { fork } = require('child_process');
const { waitForChildMessage } = require('./delivery-waits');

const evidenceModule = require.resolve('../../scripts/delivery/source-supervision-evidence');
const supervisionModule = require.resolve('../../scripts/local-ci/delivery-supervision');
const journalModule = require.resolve('../../scripts/delivery/source-journal');

async function startNativeProofFixture({ root, requestId, pin, acceptance, extraGroups = 0,
  leaveUnregisteredMember = false, hideUnregisteredMember = false }) {
  const workerFile = path.join(root, 'proof-worker.js');
  const supervisorFile = path.join(root, 'proof-supervisor.js');
  fs.writeFileSync(workerFile, `
    const { spawn } = require('child_process');
    const { connectSupervision, currentSupervision } = require(${JSON.stringify(supervisionModule)});
    const { createSourceJournal } = require(${JSON.stringify(journalModule)});
    process.once('message', async control => {
      try {
        const client = await connectSupervision(control);
        const journal = createSourceJournal({ cwd: process.cwd() });
        const handle = journal.begin('push', ${JSON.stringify(pin)}, null, 'push-proof-request', ${JSON.stringify(acceptance)}, {});
        handle.intent();
        handle.finish('unknown');
        const members = [];
        let unregisteredPid = null;
        for (let index = 0; index < ${extraGroups}; index++) {
          await client.registerGroup(process.pid);
          members.push(process.pid);
        }
        if (${leaveUnregisteredMember}) {
          const member = spawn('/bin/sleep', ['300'], { stdio: 'ignore' });
          unregisteredPid = member.pid;
        }
        await client.run(() => currentSupervision().bindOperation(handle.operationId));
        process.send({ operation: journal.read(handle.operationId), members, unregisteredPid });
        setInterval(() => {}, 1000);
      } catch (_) { process.send({ failed: true }); }
    });
  `);
  fs.writeFileSync(supervisorFile, `
    const { fork } = require('child_process');
    const { createSupervision } = require(${JSON.stringify(supervisionModule)});
    const { createSourceSupervisionEvidence } = require(${JSON.stringify(evidenceModule)});
    const requestId = ${JSON.stringify(requestId)};
    let worker, supervision, started = false, terminating = false, closing = false;
    let unregisteredPid = null;
    async function start() {
      if (started) return;
      started = true;
      const recorder = createSourceSupervisionEvidence({ cwd: process.cwd(), requestId });
      supervision = await createSupervision({ rootPid: () => worker && worker.pid, requestId, termMs: 25, killMs: 500,
        onObservation: value => recorder.onObservation(value),
        onBindOperation: value => recorder.bindOperation(value) });
      worker = fork(${JSON.stringify(workerFile)}, [], { cwd: process.cwd(), detached: true, execArgv: [],
        stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
      worker.once('message', value => {
        if (value.failed) process.send({ phase: 'failed' });
        else {
          unregisteredPid = value.unregisteredPid;
          process.send({ phase: 'ready', workerPid: worker.pid, operation: value.operation,
            members: value.members, unregisteredPid });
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
          process.send({ phase: 'terminal', cleanup: result.cleanup });
        } else if (message?.phase === 'close' && !closing) {
          closing = true;
          await supervision.close();
          process.send({ phase: 'closed' }, () => process.disconnect());
        }
      } catch (_) { process.send({ phase: 'failed' }); }
    });
    process.send({ phase: 'started' });
  `);
  const child = fork(supervisorFile, [], { cwd: root, execArgv: [], stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
  const startedMessage = waitForChildMessage(child, { accept: value => value?.phase === 'started' });
  await startedMessage;
  const readyMessage = waitForChildMessage(child, { accept: value => ['ready', 'failed'].includes(value?.phase) });
  child.send({ phase: 'start' });
  const ready = await readyMessage;
  if (ready.phase !== 'ready') throw new Error('Native proof fixture failed to start.');
  async function terminate() {
    const terminalMessage = waitForChildMessage(child, { accept: value => ['terminal', 'failed'].includes(value?.phase) });
    child.send({ phase: 'terminate' });
    const message = await terminalMessage;
    if (message.phase !== 'terminal') throw new Error('Native proof fixture failed to terminate.');
    return message;
  }
  async function close() {
    const closedMessage = waitForChildMessage(child, { accept: value => ['closed', 'failed'].includes(value?.phase) });
    child.send({ phase: 'close' });
    const message = await closedMessage;
    if (message.phase !== 'closed') throw new Error('Native proof fixture failed to close.');
    return message;
  }
  return { child, operation: ready.operation, workerPid: ready.workerPid, members: ready.members,
    unregisteredPid: ready.unregisteredPid, terminate, close };
}

module.exports = { startNativeProofFixture };
