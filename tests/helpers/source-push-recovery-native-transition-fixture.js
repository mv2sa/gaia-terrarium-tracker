'use strict';

const fs = require('fs');
const path = require('path');
const { fork } = require('child_process');
const { waitForChildMessage } = require('./delivery-waits');

const journalPath = require.resolve('../../scripts/delivery/source-journal');
const storePath = require.resolve('../../scripts/delivery/source-push-recovery-store');
const proofPath = require.resolve('../../scripts/delivery/source-supervision-evidence');
const supervisionPath = require.resolve('../../scripts/local-ci/delivery-supervision');

async function startNativeRecoveryTransition({ cwd, planPath, approvalPath, execution, predecessorId,
  intentId, fault = 'none', faultPid } = {}) {
  const workerFile = path.join(cwd, 'recovery-transition-worker.js');
  const supervisorFile = path.join(cwd, 'recovery-transition-supervisor.js');
  fs.writeFileSync(workerFile, `
    const fs = require('fs');
    const path = require('path');
    const { execFileSync } = require('child_process');
    const native = require(${JSON.stringify(supervisionPath)});
    const { createSourceJournal } = require(${JSON.stringify(journalPath)});
    const { createSourcePushRecoveryStore } = require(${JSON.stringify(storePath)});
    const { verifyCurrentPushTermination, verifyTransferredPushTermination } = require(${JSON.stringify(proofPath)});
    process.once('message', async ({ config, control }) => {
      let handle, client, transferredProof, transferredFailure;
      try {
        if (config.faultPid) {
          const identity = native.identity;
          native.identity = pid => pid === config.faultPid
            ? { pid, parent: 1, group: pid, start: '1', state: 'S' } : identity(pid);
        }
        const common = String(execFileSync('/usr/bin/git', ['rev-parse', '--path-format=absolute', '--git-common-dir'],
          { cwd: config.cwd, encoding: 'utf8' })).trim();
        const registry = path.join(common, 'delivery-source-v1');
        const store = createSourcePushRecoveryStore({ commonDir: common, registryDir: registry,
          storeDir: path.join(registry, 'operations') });
        const plan = store.readPrivateRecoveryInput(config.planPath, 'plan');
        const approval = store.readPrivateRecoveryInput(config.approvalPath, 'approval');
        const journal = createSourceJournal({ cwd: config.cwd });
        handle = await journal.beginPushRecovery({ plan, approval, execution: config.execution,
          authorize: async () => ({ authorized: true, operationId: config.execution.operationId,
            requestIdentity: config.execution.requestIdentity, runId: plan.value.successor.acceptance.runId,
            fingerprint: plan.value.successor.acceptance.fingerprint }),
          verifyCurrent: () => verifyCurrentPushTermination({ cwd: config.cwd, operationId: config.predecessorId }),
          verifyTransferred: input => {
            try {
              transferredProof = verifyTransferredPushTermination({ cwd: config.cwd,
                intentId: input.intentId, successorOperationId: input.successorOperationId });
              return { proof: transferredProof };
            } catch (error) { transferredFailure = error.message; throw error; }
          }, signal: new AbortController().signal });
        process.send({ phase: 'transferred', operationId: handle.operationId, recovery: handle.recovery });
        if (config.fault !== 'missing-binding') {
          client = await native.connectSupervision(control);
          await client.run(() => native.currentSupervision().bindOperation(handle.operationId));
          if (config.fault === 'substitute-binding') {
            const bindingPath = path.join(common, 'delivery-supervision-v1', config.execution.requestId, 'binding.json');
            const binding = JSON.parse(fs.readFileSync(bindingPath, 'utf8'));
            binding.operationId = 'f'.repeat(32);
            fs.writeFileSync(bindingPath, JSON.stringify(binding), { mode: 0o600 });
          }
        }
        try {
          await handle.intent({});
          process.send({ phase: 'intent', operationId: handle.operationId, recovery: handle.recovery,
            proofSha256: transferredProof?.sha256 || null, effects: 0 });
        } catch (error) {
          process.send({ phase: 'intent-refused', operationId: handle.operationId,
            recovery: error.recovery || handle.recovery, approvalConsumed: error.approvalConsumed, effects: 0,
            transferredFailure });
        }
        process.on('message', message => {
          if (message?.phase !== 'finish-verified' || handle.recovery?.recoveryState !== 'intent-persisted') return;
          try {
            handle.response({}); handle.verification({}); handle.finish('verified');
            const closed = handle.close();
            client?.close();
            process.send({ phase: 'finished', operationId: handle.operationId, recovery: handle.recovery,
              released: closed.released, proofSha256: transferredProof?.sha256 || null });
          } catch (error) {
            process.send({ phase: 'finish-refused', recovery: error.recovery || handle.recovery });
          }
        });
        setInterval(() => {}, 1000);
      } catch (error) {
        process.send({ phase: 'begin-refused', recovery: error.recovery || null,
          approvalConsumed: error.approvalConsumed ?? false, effects: 0 });
        setInterval(() => {}, 1000);
      }
    });
  `);
  fs.writeFileSync(supervisorFile, `
    const { fork } = require('child_process');
    const { createSupervision } = require(${JSON.stringify(supervisionPath)});
    const { createSourceSupervisionEvidence } = require(${JSON.stringify(proofPath)});
    let worker, supervision, started = false, terminating = false, closing = false;
    async function start(config) {
      if (started) return;
      started = true;
      const recorder = createSourceSupervisionEvidence({ cwd: config.cwd, requestId: config.execution.requestId });
      supervision = await createSupervision({ rootPid: () => worker && worker.pid,
        requestId: config.execution.requestId, termMs: 25, killMs: 500,
        onObservation: value => recorder.onObservation(value),
        onBindOperation: value => recorder.bindOperation(value) });
      worker = fork(${JSON.stringify(workerFile)}, [], { cwd: config.cwd, detached: true, execArgv: [],
        stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
      worker.on('message', value => process.send(value));
      worker.once('error', () => process.send({ phase: 'worker-failed' }));
      worker.send({ config, control: supervision.control });
    }
    process.on('message', async message => {
      try {
        if (message?.phase === 'start') await start(message.config);
        else if (message?.phase === 'finish-verified') worker.send(message);
        else if (message?.phase === 'terminate' && !terminating) {
          terminating = true;
          const result = await supervision.terminate();
          process.send({ phase: 'terminal', cleanup: result.cleanup });
        } else if (message?.phase === 'close' && !closing) {
          closing = true;
          await supervision.close();
          process.send({ phase: 'closed' }, () => process.disconnect());
        }
      } catch (_) { process.send({ phase: 'supervisor-failed' }); }
    });
    process.send({ phase: 'started' });
  `);

  const child = fork(supervisorFile, [], { cwd, execArgv: [], stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
  const messages = [];
  child.on('message', value => messages.push(value));
  async function waitForPhase(...phases) {
    const index = messages.findIndex(value => phases.includes(value?.phase));
    if (index >= 0) return messages.splice(index, 1)[0];
    const value = await waitForChildMessage(child, { accept: message => phases.includes(message?.phase) });
    const received = messages.findIndex(message => message === value);
    if (received >= 0) messages.splice(received, 1);
    return value;
  }
  const started = waitForPhase('started');
  await started;
  const initial = waitForPhase('transferred', 'intent', 'intent-refused', 'begin-refused', 'worker-failed', 'supervisor-failed');
  child.send({ phase: 'start', config: { cwd, planPath, approvalPath, execution, predecessorId, intentId, fault, faultPid } });
  const report = await initial;
  if (['worker-failed', 'supervisor-failed'].includes(report.phase)) throw new Error('Recovery transition fixture failed.');
  async function finishVerified() {
    const finished = waitForPhase('finished', 'finish-refused');
    child.send({ phase: 'finish-verified' });
    return finished;
  }
  async function terminate() {
    const terminal = waitForPhase('terminal', 'supervisor-failed');
    child.send({ phase: 'terminate' });
    return terminal;
  }
  async function close() {
    const closed = waitForPhase('closed', 'supervisor-failed');
    child.send({ phase: 'close' });
    return closed;
  }
  return { child, report, waitForPhase, finishVerified, terminate, close };
}

module.exports = { startNativeRecoveryTransition };
