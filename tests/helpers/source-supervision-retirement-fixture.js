'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const { fork } = require('child_process');
const { connectSupervision, createSupervision, currentSupervision } = require('../../scripts/local-ci/delivery-supervision');
const { createSourceSupervisionEvidence } = require('../../scripts/delivery/source-supervision-evidence');
const { createSourceJournal } = require('../../scripts/delivery/source-journal');
const { installWorker } = require('../../scripts/delivery/cli-worker');
const { waitForChildMessage, waitForChildClose } = require('./delivery-waits');

const fixture = require.resolve('./source-supervision-retirement-fixture');
const options = Object.freeze({ detached: true, execArgv: [], stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
const pin = { repo: 'owner/repo', head: 'a'.repeat(40), tree: 'b'.repeat(40), branch: 'fixture-release',
  base: 'master', baseOid: 'c'.repeat(40) };
const accepted = { runId: 'fixture-run', fingerprint: 'fixture-fingerprint', candidateTree: pin.tree, comparisonBase: pin.baseOid };

function assertFixture(cwd) {
  if (path.dirname(cwd) !== os.tmpdir() || !path.basename(cwd).startsWith('supervision-retirement-')) {
    throw new Error('Expected a disposable supervision retirement fixture.');
  }
}

async function seedUnbound(requestId) {
  let child;
  const recorder = createSourceSupervisionEvidence({ cwd: process.cwd(), requestId });
  const supervision = await createSupervision({ requestId, rootPid: () => child?.pid,
    onObservation: recorder.onObservation });
  let closed;
  try {
    child = fork(fixture, ['register'], options);
    closed = waitForChildClose(child);
    closed.catch(() => {});
    const registration = waitForChildMessage(child);
    child.send(supervision.control);
    if ((await registration).registered !== true) throw new Error('Fixture did not register a native group.');
    if ((await supervision.terminate()).cleanup !== 'confirmed') throw new Error('Fixture group did not settle.');
  } finally {
    await supervision.close();
    if (closed) await closed;
  }
}

async function recordedUnbound(cwd, requestId) {
  assertFixture(cwd);
  // The recorder's own supervisor must be absent, not just its child group.
  const child = fork(fixture, ['seed-terminal', requestId], { ...options, cwd });
  const closed = waitForChildClose(child, { timeoutMs: 20000 });
  try {
    const end = await closed;
    if (end.code !== 0 || end.signal !== null) throw new Error('Fixture native recorder did not close normally.');
  } catch (error) {
    if (child.exitCode === null && child.signalCode === null) {
      const settled = waitForChildClose(child);
      child.kill('SIGTERM');
      await settled;
    }
    throw error;
  }
}

function forkFixtureDelivery(_script, args, setup) {
  assertFixture(setup.cwd);
  return fork(fixture, ['journaled-delivery', ...args], { ...setup, env: { ...setup.env, TMPDIR: os.tmpdir() } });
}

async function fixtureOperation(kind, deps) {
  assertFixture(deps.cwd);
  const journal = createSourceJournal({ cwd: deps.cwd });
  const operation = journal.begin(kind, pin, 7, deps.requestId, accepted);
  await currentSupervision().bindOperation(operation.operationId);
  operation.intent();
  // The only effect stands in for transport inside this disposable checkout.
  fs.writeFileSync(path.join(deps.cwd, `fixture-${kind}-effect`), operation.operationId, { flag: 'wx', mode: 0o600 });
  operation.verification();
  operation.finish('verified');
  if (operation.close().lockState !== 'released') throw new Error('Fixture source reservation was not released.');
  return { ok: true, operationId: operation.operationId, number: 7, ...(kind === 'pr' ? { created: true } : { merged: true }) };
}

if (require.main === module) {
  assertFixture(process.cwd());
  const [mode, requestId] = process.argv.slice(2);
  if (mode === 'register') {
    process.once('message', async control => {
      try { await connectSupervision(control); process.send({ registered: true }); }
      catch (_) { process.exitCode = 1; process.disconnect(); }
    });
  } else if (mode === 'seed-terminal') {
    seedUnbound(requestId).catch(() => { process.exitCode = 1; }).finally(() => process.disconnect());
  } else if (mode === 'journaled-delivery') {
    installWorker(process, { createSourceDelivery: deps => ({
      pr: () => fixtureOperation('pr', deps), merge: () => fixtureOperation('merge', deps)
    }) });
  } else throw new Error('Unknown fixture role.');
}

module.exports = { recordedUnbound, forkFixtureDelivery };
