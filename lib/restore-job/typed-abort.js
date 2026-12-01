'use strict';

const { isDeepStrictEqual } = require('util');
const { applyRegistryPlan, plannedRegistry } = require('./registry-plan');
const { registryRestoreJobMatches } = require('./registry-recovery');

const own = (value, key) => Object.prototype.hasOwnProperty.call(value, key);
const fail = () => Object.assign(new Error('Registry restore recovery evidence requires verification.'), {
  code: 'RESTORE_REGISTRY_PROOF_REQUIRED'
});
const equal = (a, b) => isDeepStrictEqual(JSON.parse(JSON.stringify(a)), JSON.parse(JSON.stringify(b)));

async function abortTypedRestore(job, { recovery, engine, readLock, persistJob, releaseLock, getRegistryTerrariums }) {
  if (!recovery || typeof recovery.verifyAbortTerminal !== 'function') throw fail();
  const fresh = () => {
    const proof = recovery.probe(), lock = readLock();
    if (!registryRestoreJobMatches(proof, job, job.mode) ||
        !lock || lock.jobId !== job.id || lock.token !== proof.lockToken || lock.operationToken !== undefined ||
        proof.pending || proof.receipt || !proof.registrySnapshot) throw fail();
    const state = job.registryRestoreState;
    if (state && (state.participant || own(state, 'unchangedRegistrySha256') ||
        own(state, 'cleanupAuthorization') || own(state, 'cleanupCompleted') ||
        job.registryPlan.publication.completed || job.registryPublication || job.lifecycleCheckpoint)) throw fail();
    if (proof.job.status === 'applied') throw fail();
    if (state) applyRegistryPlan(proof.registrySnapshot.registry, job.registryPlan, getRegistryTerrariums, { allowPublishedTarget: false });
    return { proof, lock };
  };
  const checkpoint = (status, abort) => {
    const durable = fresh().proof.job;
    persistJob({ ...durable, status, registryRestoreAbort: abort });
    job.status = status;
    job.registryRestoreAbort = abort;
  };
  const finish = () => {
    const { proof: terminal, lock } = fresh();
    if (!recovery.verifyAbortTerminal(terminal.job, lock)) throw fail();
    releaseLock(lock);
    job.status = terminal.job.status;
  };
  let { proof } = fresh();
  if (proof.job.status === 'aborted') { finish(); return; }
  if (!proof.binding) {
    if (!job.registryRestoreAbort) {
      if (proof.abort || proof.job.status === 'aborting') throw fail();
      checkpoint('aborting', { version: 1, planSha256: null, registrySha256: proof.registrySnapshot.sha256, repairIntents: [] });
    }
    proof = fresh().proof;
    if (!proof.abort || proof.job.status !== 'aborting' || job.registryRestoreAbort.registrySha256 !== proof.registrySnapshot.sha256) throw fail();
    checkpoint('aborted', { ...job.registryRestoreAbort, cleanupCompleted: true });
    finish();
    return;
  }
  const plan = job.registryPlan;
  const ids = plan.repairIds;
  const incomingTerrariums = ids.map(id => plan.target[id]).filter(Boolean);
  const eligible = ids.filter(id => own(job.restoredEpochs || {}, id) && plan.target[id]?.role !== 'reference');
  const baselineSnapshots = Object.fromEntries(eligible.map(id => [id, job.baselineJsonSnapshots?.[`notes/${id}/enclosure_baseline.json`]]));
  const expectedRegistry = plannedRegistry(proof.registrySnapshot.registry, plan, getRegistryTerrariums);
  await engine.withRegistryRestoreAbortLocks({ registryRestoreBinding: proof.binding, terrariumIds: ids,
    incomingTerrariums, expectedRegistry, baselineSnapshots }, async ({ assertBaselineLocksOwned, inspect, abandon }) => {
    assertBaselineLocksOwned();
    proof = fresh().proof;
    const inspected = inspect();
    let authorization = job.registryRestoreAbort;
    if (!authorization) {
      if (proof.abort || proof.job.status === 'aborting') throw fail();
      const original = job.registryRestoreState.repairIntents;
      if (original && !equal(original, inspected)) throw fail();
      authorization = { version: 1, planSha256: job.registryRestoreState.planSha256,
        registrySha256: proof.registrySnapshot.sha256, repairIntents: inspected };
      checkpoint('aborting', authorization);
    }
    const verify = (id, sha, binding) => {
      assertBaselineLocksOwned();
      const current = fresh().proof;
      if (current.job.status !== 'aborting' || !current.abort || !equal(current.binding, binding) ||
          !equal(job.registryRestoreAbort, authorization) || current.registrySnapshot.sha256 !== authorization.registrySha256 ||
          !authorization.repairIntents.some(item => item.terrariumId === id && item.intentSha256 === sha)) throw fail();
      const now = inspect();
      if (now.some((item, index) => item.terrariumId !== authorization.repairIntents[index]?.terrariumId ||
          (item.intentSha256 !== null && item.intentSha256 !== authorization.repairIntents[index].intentSha256))) throw fail();
      return true;
    };
    const current = fresh().proof;
    if (!current.abort || current.job.status !== 'aborting' || current.registrySnapshot.sha256 !== authorization.registrySha256 ||
        inspected.length !== authorization.repairIntents.length ||
        inspected.some((item, index) => item.terrariumId !== authorization.repairIntents[index].terrariumId ||
          (item.intentSha256 !== null && item.intentSha256 !== authorization.repairIntents[index].intentSha256))) throw fail();
    abandon(authorization.repairIntents, verify);
    assertBaselineLocksOwned();
    fresh();
    if (inspect().some(item => item.intentSha256 !== null)) throw fail();
    checkpoint('aborted', { ...authorization, cleanupCompleted: true });
    finish();
  });
}

module.exports = { abortTypedRestore };
