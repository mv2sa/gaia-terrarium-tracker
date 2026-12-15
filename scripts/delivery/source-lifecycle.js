'use strict';

const crypto = require('crypto');
const { sourceRequestIdentity } = require('./source-request-identity');
const { createSourceJournal } = require('./source-journal');
const { proposeSourceHistoryId } = require('./source-history-control');
const { reconcileSourceOperation } = require('./source-reconcile');
const { fail, failure } = require('./source-errors');
const supervision = require('../local-ci/delivery-supervision');
const { terminalFailureData } = require('./source-failure-diagnostic');

function createSourceLifecycle({ deps, cwd, disk, readRemote, signal }) {
  const store = (operationId, commonDir) => (deps.createSourceJournalImpl || createSourceJournal)({ cwd,
    stateDir: deps.stateDir, fsImpl: disk, ...(commonDir ? { commonDir } : {}),
    ...(operationId ? { operationId } : {}) });
  const cancelled = () => { if (signal()?.aborted) fail('local-state'); };
  function trusted(name) {
    try {
      const method = require('./source-supervision-evidence')[name];
      if (typeof method !== 'function') fail('local-state');
      return method;
    } catch (_) { fail('local-state'); }
  }
  const readonly = {
    status() {
      const journal = store();
      const operations = journal.status().map(record => ({ operationId: record.operationId, kind: record.kind,
        outcome: record.outcome, ownerLiveness: record.ownerLiveness, cleanupState: record.cleanupState,
        cleanupUncertain: record.cleanupUncertain, coordinationState: record.coordinationState,
        authority: false, phases: record.phases.map(({ phase }) => ({ phase })) }));
      const allocationGuard = typeof journal.allocationStatus === 'function' ? journal.allocationStatus() : undefined;
      return { ok: true, readOnly: true, operations, ...(allocationGuard ? { allocationGuard } : {}),
        authority: false, releaseHandoffBlocked: true };
    },
    async reconcile({ operationId } = {}) {
      const observation = await reconcileSourceOperation({ journal: store(), operationId, readRemote });
      return { ok: true, ...observation, readOnly: true, authority: false, releaseHandoffBlocked: true };
    }
  };
  async function run({ kind, pin, number = null, title, body, method, destination, checked, precheck,
    afterOperationId, recovery, recoveryCleanup = () => {}, beforeIntent = () => {}, effect,
    responseMetadata = () => ({}), postcheck }) {
    cancelled();
    if (recovery && afterOperationId !== undefined) fail('argument');
    const injectedJournal = typeof deps.createSourceJournalImpl === 'function';
    const commonDir = injectedJournal ? undefined : require('./source-supervision-admission').sourceSupervisionCommon(cwd);
    const proposedOperationId = injectedJournal ? null : proposeSourceHistoryId(commonDir, 'operation', disk);
    const operationId = proposedOperationId || crypto.randomBytes(16).toString('hex');
    let journal;
    const requestIdentity = sourceRequestIdentity({ kind, pin, number, method, destination, title, body,
      requestId: deps.requestId });
    let handle, recoveryInfo = null, intentAttempted = false, nativeBound = false,
      outcome = null, lockState = 'uncertain', cleanupUncertain = true;
    let failureBoundary = 'unknown';
    const recoveryMeta = () => recoveryInfo || handle?.recovery || null;
    async function fresh(phase = 'before-intent') {
      if (recovery && !['before-guard', 'under-guard', 'before-intent'].includes(phase)) fail('local-state');
      cancelled(); const current = await precheck(phase, { operationId, requestIdentity }); cancelled();
      for (const key of ['acceptanceIdentity', 'reviewIdentity']) {
        if (JSON.stringify(current[key]) !== JSON.stringify(checked[key])) fail(key === 'reviewIdentity' ? 'review' : 'receipt');
      }
      return { authorized: true, operationId, requestIdentity,
        runId: checked.acceptanceIdentity.runId, fingerprint: checked.acceptanceIdentity.fingerprint,
        ...(recovery && checked.acceptanceIdentity.policy === 'project-closeout-v2' ?
          { policy: checked.acceptanceIdentity.policy, receiptId: checked.acceptanceIdentity.receiptId } : {}) };
    }
    function retained() {
      try { outcome = handle?.read().outcome || outcome; } catch (_) { /* durable uncertainty */ }
      const info = recoveryMeta();
      return { ...(!recovery?.clock || nativeBound ? { operationId } : {}), outcome, lockState,
        cleanupUncertain, ...(info ? { recovery: info } : {}) };
    }
    function currentIntentExists(currentHandle) {
      try { return currentHandle?.read()?.phases?.some(phase => phase.phase === 'intent') === true; }
      catch (_) { return intentAttempted; }
    }
    function close() {
      try {
        const result = handle.close();
        if (recovery) {
          recoveryInfo = handle.recovery;
          lockState = result?.released === true ? 'released'
            : result?.released === false && ['unverified', 'predecessor-current', 'successor-current', 'uncertain']
              .includes(recoveryInfo?.lockState) ? recoveryInfo.lockState : 'uncertain';
          cleanupUncertain = recoveryInfo?.cleanupUncertain === true;
        } else { lockState = result.lockState; cleanupUncertain = result.cleanupUncertain; }
      }
      catch (_) {
        lockState = 'uncertain'; cleanupUncertain = true;
        recoveryInfo = recoveryMeta();
        if (recovery && recoveryInfo) recoveryInfo = Object.freeze({ ...recoveryInfo,
          lockState: 'uncertain', cleanupUncertain: true });
        // beginAfter can already have rejected and closed its successor during fresh authorization.
        if (!recovery) {
          try {
            if (journal.status().find(record => record.operationId === operationId)?.cleanupState === 'released') {
              lockState = 'released'; cleanupUncertain = false;
            }
          } catch (_) { /* retain uncertainty if even observational recovery is unavailable */ }
        }
      }
    }
    try {
      journal = store(operationId, commonDir);
      if (afterOperationId !== undefined) {
        const old = journal.read(afterOperationId);
        handle = await journal.beginAfter({ afterOperation: afterOperationId, expectedGeneration: old.generation,
          kind, pin, number, requestIdentity, acceptanceIdentity: checked.acceptanceIdentity,
          reviewIdentity: checked.reviewIdentity, signal: signal(), authorize: fresh, readRemote,
          verifyTermination: operation => (deps.verifyTerminationImpl || trusted('verifySourceTermination'))({ cwd,
            stateDir: deps.stateDir, operation, signal: signal() }) });
      } else if (recovery) {
        handle = await journal.beginPushRecovery({ plan: recovery.plan,
          ...(recovery.approval ? { approval: recovery.approval } : {}),
          execution: { operationId, requestId: deps.requestId, requestIdentity },
          ...(recovery.clock ? { clock: recovery.clock } : {}),
          signal: signal(), authorize: phase => fresh(phase), verifyCurrent: recovery.verifyCurrent,
          verifyTransferred: recovery.verifyTransferred });
      } else handle = journal.begin(kind, pin, number, requestIdentity, checked.acceptanceIdentity, checked.reviewIdentity);
      if (handle.operationId !== operationId) fail('local-state');
      if (deps.onOperationBinding) {
        const operation = handle.read();
        await deps.onOperationBinding({ cwd, stateDir: deps.stateDir,
          operationId, owner: operation.owner, requestId: deps.requestId, signal: signal(), control: deps.control });
      } else {
        const context = supervision.currentSupervision();
        if (typeof context?.bindOperation !== 'function' || context.signal?.aborted) fail('local-state');
        await context.bindOperation(operationId);
        nativeBound = true;
        if (context.signal?.aborted) fail('local-state');
      }
      nativeBound = true;
      cancelled();
      if (afterOperationId === undefined) await fresh(recovery ? 'before-intent' : undefined);
      await beforeIntent({ operationId, requestIdentity }); cancelled();
      intentAttempted = true; await handle.intent(); cancelled();
      failureBoundary = 'effect';
      const response = await effect({ operationId, requestIdentity });
      failureBoundary = 'response';
      handle.response(responseMetadata(response));
      failureBoundary = 'postcheck';
      const observed = await postcheck(response, { operationId, requestIdentity });
      if (observed.verified) handle.verification(observed.evidence || {});
      outcome = observed.verified ? 'verified' : 'unknown';
      const terminalData = observed.verified ? observed.evidence || {} :
        { ...(observed.evidence || {}), ...terminalFailureData(undefined, failureBoundary) };
      handle.finish(outcome, terminalData);
      close();
      return { ...observed.result, ...retained(), ...(cleanupUncertain ? { releaseHandoffBlocked: true } : {}) };
    } catch (error) {
      if (recovery && error?.code === 'SOURCE_PUSH_RECOVERY_REFUSED') {
        error.sourceCategory = 'local-state';
        if (error.recovery) recoveryInfo = error.recovery;
      }
      outcome = intentAttempted ? 'unknown' : 'rejected';
      const failureData = terminalFailureData(error, failureBoundary);
      if (handle) {
        try {
          const currentRecord = handle.read();
          if (currentRecord.outcome) outcome = currentRecord.outcome;
          else handle.finish(outcome, failureData);
        } catch (_) { /* never replace uncertainty with an invented durable outcome */ }
        const alreadyClosed = recovery && error?.code === 'SOURCE_PUSH_RECOVERY_REFUSED'
          && error?.recovery?.recoveryState === 'rejected-blocked';
        if (alreadyClosed) {
          recoveryInfo = error.recovery;
          lockState = recoveryInfo.lockState;
          cleanupUncertain = recoveryInfo.cleanupUncertain;
        } else close();
      } else {
        try { outcome = journal.read(operationId).outcome || 'unknown'; } catch (_) { /* begin may have failed before persistence */ }
        if (recovery && error?.recovery) {
          recoveryInfo = error.recovery;
          lockState = recoveryInfo.lockState;
          cleanupUncertain = recoveryInfo.cleanupUncertain;
        }
      }
      const hasIntent = currentIntentExists(handle);
      if (recovery && !hasIntent) {
        try { recoveryCleanup(); }
        catch (_) {
          cleanupUncertain = true; lockState = 'uncertain';
          if (recoveryInfo) recoveryInfo = Object.freeze({ ...recoveryInfo, cleanupUncertain: true, lockState: 'uncertain' });
        }
      }
      if (recovery && error?.cleanupUncertain === true) {
        cleanupUncertain = true; lockState = 'uncertain';
        const info = recoveryMeta();
        if (info) recoveryInfo = Object.freeze({ ...info, cleanupUncertain: true, lockState: 'uncertain' });
      }
      return { ...failure(error), ...retained() };
    }
  }
  return { ...readonly, run };
}

module.exports = { createSourceLifecycle };
