'use strict';

const path = require('node:path');

async function prepareOrdinaryCase({ id, workspace, passphrase, baselineMigration, phase,
  makeEnvironment, prepareFixture, attachStorageObserver, prepareTarget, closeOwnedServers }) {
  let environment;
  try {
    environment = await phase('compose-isolated-http-restore-environment', () =>
      makeEnvironment(path.join(workspace, 'installation'), id, {
        interruptAfterSecondWrite: baselineMigration,
        baselineMigration
      }));
    const fixture = await prepareFixture(id, workspace, passphrase, phase);
    attachStorageObserver(environment, fixture.archive.path, workspace);
    prepareTarget(environment);
    return { environment, fixture };
  } catch (error) {
    try { await closeOwnedServers?.(); } catch (_) {}
    throw error;
  }
}

function applyCostProgressCallback({ caseId, phaseProgress, phaseBudget, getSnapshot, getApplyCosts }) {
  return event => {
    try {
      const currentPhase = event.phase;
      const budgetMs = phaseBudget(caseId, currentPhase);
      phaseProgress?.write({ caseId, currentPhase, transition: 'progress', limitMs: budgetMs, budgetMs,
        ...getSnapshot(), applyCosts: getApplyCosts(), applyCostEvent: event });
    } catch (_) {}
  };
}

function installApplyCostObserver({ caseId, currentPhase, phaseProgress, phaseBudget, getSnapshot, getApplyCosts }) {
  const { installApplyCostObservation } = require('./blue-whale-c06b-apply-cost');
  return installApplyCostObservation({
    jobsModule: require('../../lib/restore-jobs'),
    atomicModule: require('../../lib/atomic-write-stream'),
    currentPhase,
    onProgress: applyCostProgressCallback({ caseId, phaseProgress, phaseBudget, getSnapshot, getApplyCosts })
  });
}

module.exports = { prepareOrdinaryCase, installApplyCostObserver };
