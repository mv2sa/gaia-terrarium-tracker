'use strict';

const fs = require('fs');
const path = require('path');
const { gateStatus } = require('../gate-status');
const { readOnlyReceiptStore, reusableReceipt } = require('../gate-receipt');
const { inspectHeavyRunAdmission } = require('../resource-readiness');

// A null from the receipt reader alone does not distinguish absence from an
// unsafe or unreadable file. Never turn that ambiguity into a fresh worker.
function absent(file) {
  try { fs.lstatSync(file); return false; }
  catch (error) { if (error.code === 'ENOENT') return true; throw error; }
}

function observeNative({ cwd }) {
  const unknown = { gate: null, receipt: null, admission: { status: 'unknown' }, pristine: false };
  try {
    const store = readOnlyReceiptStore(cwd);
    const gate = gateStatus({ cwd });
    const receipt = store.read();
    const admission = inspectHeavyRunAdmission();
    const directory = store.directory;
    const missingDirectory = absent(directory);
    if (!missingDirectory) {
      const stat = fs.lstatSync(directory);
      if (!stat.isDirectory() || stat.isSymbolicLink() || stat.uid !== process.getuid() ||
          (stat.mode & 0o077) || fs.realpathSync(directory) !== directory) return unknown;
    }
    const present = Object.fromEntries(['run.json', 'current.json', 'lock'].map(name =>
      [name, !missingDirectory && !absent(path.join(directory, name))]));
    if (gate?.status === 'refused' ||
        present['run.json'] !== Boolean(gate?.run) ||
        present['current.json'] !== Boolean(receipt) ||
        present['current.json'] !== Boolean(gate?.receipt) ||
        present.lock !== (gate?.ownerLiveness !== 'none')) return unknown;
    const missingRecords = !Object.values(present).some(Boolean);
    const pristine = missingRecords && gate?.status !== 'refused' && gate?.lastPhase === 'none' && gate.run === null &&
      gate.terminal === false && gate.ownerLiveness === 'none' && gate.cleanupUnknown === false &&
      !Object.hasOwn(gate, 'receipt') && receipt === null;
    return { gate, receipt, admission, pristine };
  } catch (_) { return unknown; }
}

const IDENTITIES = ['head', 'candidateTree', 'comparisonBase', 'sourceDigest', 'policyDigest',
  'dependencyDigest', 'toolchainDigest', 'environmentDigest', 'fingerprint'];
const ID = /^[a-zA-Z0-9_-]{1,64}$/;
const unknown = () => ({ outcome: 'unknown', nativeRunId: null, cleanup: 'unknown' });

function samePin(pin, current) {
  return Boolean(pin && current && IDENTITIES.every(key =>
    typeof pin[key] === 'string' && pin[key].length > 0 && pin[key] === current[key]));
}

function cleanAdmission(admission) {
  return admission?.status === 'clear' && admission.lease === 'none';
}

// child is supplied by the supervisor, not by the native gate: settled and
// groupGone must be positive ownership/cleanup observations, not exit alone.
function classifyNative({ before, after, pin, current, child, commands, now, boot }) {
  const gate = after?.gate, run = gate?.run;
  if (before?.pristine !== true || before.receipt !== null ||
      before.gate?.run !== null || before.gate?.ownerLiveness !== 'none' ||
      before.gate?.lastPhase !== 'none' || before.gate?.terminal !== false ||
      before.gate?.cleanupUnknown !== false || before.gate?.receipt || !cleanAdmission(before.admission) ||
      !samePin(pin, current) || !child || child.settled !== true || child.groupGone !== true ||
      typeof boot !== 'string' || !boot ||
      typeof child.timedOut !== 'boolean' || typeof child.aborted !== 'boolean' ||
      !Number.isSafeInteger(child.startedAt) || child.startedAt < 0 ||
      !Number.isSafeInteger(child.exitedAt) || child.exitedAt < child.startedAt ||
      !Number.isSafeInteger(now) || now < child.exitedAt ||
      !Number.isSafeInteger(child.exitCode) && child.exitCode !== null ||
      child.signal !== null && (typeof child.signal !== 'string' || !child.signal) ||
      (child.exitCode === null) === (child.signal === null) ||
      !cleanAdmission(after?.admission) || !run || !ID.test(run.runId || '') ||
      gate.terminal !== true || gate.ownerLiveness !== 'none' || gate.cleanupUnknown !== false ||
      gate.lastPhase !== 'terminal' || run.phase !== 'terminal' || run.terminal !== true ||
      !Number.isSafeInteger(run.startedAt) || run.startedAt < child.startedAt ||
      !Number.isSafeInteger(run.endedAt) || run.endedAt < run.startedAt || run.endedAt > child.exitedAt) return unknown();

  if (run.status === 'passed' && !child.timedOut && !child.aborted && child.exitCode === 0 && child.signal === null &&
      gate.receipt?.runId === run.runId && gate.receipt.startedAt === run.startedAt &&
      after.receipt?.runId === run.runId && after.receipt.startedAt === run.startedAt &&
      gate.receipt.endedAt === after.receipt.endedAt && after.receipt.endedAt <= run.endedAt &&
      reusableReceipt(after.receipt, current, { now, boot, commands })) {
    return { outcome: 'passed', nativeRunId: run.runId, cleanup: 'confirmed' };
  }

  const summary = gate.failureSummary;
  if (['failed', 'aborted'].includes(run.status) && after.receipt === null && !gate.receipt &&
      summary?.runId === run.runId && summary.candidate?.fingerprint === pin.fingerprint &&
      summary.candidate?.candidateTree === pin.candidateTree && summary.cleanupCertain === true &&
      (child.exitCode !== 0 || child.signal !== null)) {
    return { outcome: run.status === 'aborted' ? 'aborted' : 'failed', nativeRunId: run.runId, cleanup: 'confirmed' };
  }
  return unknown();
}

module.exports = { observeNative, classifyNative };
