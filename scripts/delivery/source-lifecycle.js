'use strict';

const crypto = require('crypto');
const { createSourceJournal } = require('./source-journal');
const { reconcileSourceOperation } = require('./source-reconcile');
const { fail, failure } = require('./source-errors');
const supervision = require('../local-ci/delivery-supervision');

const hash = value => crypto.createHash('sha256').update(value).digest('hex');
function createSourceLifecycle({ deps, cwd, disk, readRemote, signal }) {
  const store = operationId => (deps.createSourceJournalImpl || createSourceJournal)({ cwd,
    stateDir: deps.stateDir, fsImpl: disk, ...(operationId ? { operationId } : {}) });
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
      const operations = store().status().map(record => ({ operationId: record.operationId, kind: record.kind,
        outcome: record.outcome, ownerLiveness: record.ownerLiveness, cleanupState: record.cleanupState,
        cleanupUncertain: record.cleanupUncertain, coordinationState: record.coordinationState,
        authority: false, phases: record.phases.map(({ phase }) => ({ phase })) }));
      return { ok: true, readOnly: true, operations, authority: false, releaseHandoffBlocked: true };
    },
    async reconcile({ operationId } = {}) {
      const observation = await reconcileSourceOperation({ journal: store(), operationId, readRemote });
      return { ok: true, ...observation, readOnly: true, authority: false, releaseHandoffBlocked: true };
    }
  };
  async function run({ kind, pin, number = null, title, body, method, destination, checked, precheck,
    afterOperationId, beforeIntent = () => {}, effect, responseMetadata = () => ({}), postcheck }) {
    cancelled();
    const operationId = crypto.randomBytes(16).toString('hex');
    let journal;
    const pinnedIdentity = Object.fromEntries(['repo', 'head', 'tree', 'branch', 'base', 'baseOid'].map(key => [key, pin[key]]));
    const requestIdentity = hash(JSON.stringify({ kind, pin: pinnedIdentity, number, method, destination,
      titleHash: title === undefined ? null : hash(title), bodyHash: body === undefined ? null : hash(body),
      requestId: deps.requestId || null }));
    let handle, intentAttempted = false, outcome = null, lockState = 'uncertain', cleanupUncertain = true;
    async function fresh() {
      cancelled(); const current = await precheck(); cancelled();
      for (const key of ['acceptanceIdentity', 'reviewIdentity']) {
        if (JSON.stringify(current[key]) !== JSON.stringify(checked[key])) fail(key === 'reviewIdentity' ? 'review' : 'receipt');
      }
      return { authorized: true, operationId, requestIdentity,
        runId: checked.acceptanceIdentity.runId, fingerprint: checked.acceptanceIdentity.fingerprint };
    }
    function retained() {
      try { outcome = handle?.read().outcome || outcome; } catch (_) { /* durable uncertainty */ }
      return { operationId, outcome, lockState, cleanupUncertain };
    }
    function close() {
      try { const result = handle.close(); lockState = result.lockState; cleanupUncertain = result.cleanupUncertain; }
      catch (_) {
        lockState = 'uncertain'; cleanupUncertain = true;
        // beginAfter can already have rejected and closed its successor during fresh authorization.
        try {
          if (journal.status().find(record => record.operationId === operationId)?.cleanupState === 'released') {
            lockState = 'released'; cleanupUncertain = false;
          }
        } catch (_) { /* retain uncertainty if even observational recovery is unavailable */ }
      }
    }
    try {
      journal = store(operationId);
      if (afterOperationId !== undefined) {
        const old = journal.read(afterOperationId);
        handle = await journal.beginAfter({ afterOperation: afterOperationId, expectedGeneration: old.generation,
          kind, pin, number, requestIdentity, acceptanceIdentity: checked.acceptanceIdentity,
          reviewIdentity: checked.reviewIdentity, signal: signal(), authorize: fresh, readRemote,
          verifyTermination: operation => (deps.verifyTerminationImpl || trusted('verifySourceTermination'))({ cwd,
            stateDir: deps.stateDir, operation, signal: signal() }) });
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
        if (context.signal?.aborted) fail('local-state');
      }
      cancelled();
      if (afterOperationId === undefined) await fresh();
      await beforeIntent({ operationId, requestIdentity }); cancelled();
      intentAttempted = true; await handle.intent(); cancelled();
      const response = await effect({ operationId, requestIdentity });
      handle.response(responseMetadata(response));
      const observed = await postcheck(response, { operationId, requestIdentity });
      if (observed.verified) handle.verification(observed.evidence || {});
      outcome = observed.verified ? 'verified' : 'unknown'; handle.finish(outcome, observed.evidence || {});
      close();
      return { ...observed.result, ...retained(), ...(cleanupUncertain ? { releaseHandoffBlocked: true } : {}) };
    } catch (error) {
      outcome = intentAttempted ? 'unknown' : 'rejected';
      if (handle) {
        try {
          const record = handle.read();
          if (record.outcome) outcome = record.outcome;
          else handle.finish(outcome);
        } catch (_) { /* never replace uncertainty with an invented durable outcome */ }
        close();
      } else {
        try { outcome = journal.read(operationId).outcome || 'unknown'; } catch (_) { /* begin may have failed before persistence */ }
      }
      return { ...failure(error), ...retained() };
    }
  }
  return { ...readonly, run };
}

module.exports = { createSourceLifecycle };
