'use strict';

const crypto = require('crypto');
const { canonicalBytes, parsePlan, parseApproval, validatePlanTiming, validateApproval, semanticIntent, reviewIdentity } = require('./source-push-recovery-policy');

const ID = /^[a-f0-9]{32}$/;
const HASH = /^[a-f0-9]{64}$/;
const REQUEST_IDENTITY = /^[A-Za-z0-9][A-Za-z0-9_.:@+-]{0,255}$/;
const CLAIM_KEYS = ['version', 'kind', 'intentId', 'planId', 'planFileSha256', 'approvalFileSha256',
  'claimedAt', 'bootId', 'operationId', 'requestId', 'requestIdentity', 'owner', 'successorBinding'];
const AUTONOMOUS_CLAIM_KEYS = ['version', 'kind', 'mode', 'intentId', 'planId', 'planFileSha256',
  'claimedAt', 'bootId', 'operationId', 'requestId', 'requestIdentity', 'owner', 'successorBinding'];
const HANDOFF_KEYS = ['version', 'kind', 'intentId', 'planId', 'scopeId', 'predecessorId', 'successorId',
  'previousGeneration', 'generation', 'predecessorBinding', 'predecessorRawSha256', 'reservationRawSha256',
  'nativeProofSha256', 'successorBinding', 'claimSha256', 'releasePolicy', 'predecessorEffect', 'attribution'];
const SAFE_STATES = new Set(['not-started', 'predecessor-current', 'approval-consumed', 'consumed-before-transfer',
  'consumption-uncertain', 'transfer-uncertain', 'transferred-before-intent', 'transferred-blocked',
  'rejection-uncertain', 'intent-uncertain', 'intent-persisted', 'prepared', 'verified-current',
  'verified-released', 'rejected-blocked', 'unknown-blocked', 'historical-noncurrent']);
const SAFE_LOCK_STATES = new Set(['unverified', 'predecessor-current', 'successor-current', 'released', 'not-current', 'uncertain']);

function refuse() { throw new Error('Source push recovery could not safely proceed.'); }
function object(value) { return !!value && typeof value === 'object' && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype; }
function exact(value, allowed, required = allowed) {
  if (!object(value) || Object.keys(value).some(key => !allowed.includes(key)) ||
      required.some(key => !Object.hasOwn(value, key))) refuse();
}
function sha256(bytes) { return crypto.createHash('sha256').update(bytes).digest('hex'); }
function equal(left, right) {
  try { return canonicalBytes(left).equals(canonicalBytes(right)); }
  catch (_) { return false; }
}
function freezeJson(value) {
  if (value && typeof value === 'object') {
    if (Buffer.isBuffer(value) || value instanceof Uint8Array) refuse();
    Object.values(value).forEach(freezeJson);
    Object.freeze(value);
  }
  return value;
}
function safeCall(callback, ...args) {
  if (typeof callback !== 'function') refuse();
  const value = callback(...args);
  if (value && (typeof value === 'object' || typeof value === 'function') && typeof value.then === 'function') refuse();
  return value;
}
function safeBound(bound, parser) {
  exact(bound, ['value', 'file', 'bytes']);
  if (!Buffer.isBuffer(bound.bytes) || (bound.file !== null && (!object(bound.file) || bound.file.sha256 !== sha256(bound.bytes))) ||
      !equal(bound.value, JSON.parse(bound.bytes.toString('utf8')))) refuse();
  const parsed = parser(bound.bytes);
  if (!equal(bound.value, parsed)) refuse();
  return parsed;
}
function claimSchema(value) {
  const autonomous = value?.version === 2;
  exact(value, autonomous ? AUTONOMOUS_CLAIM_KEYS : CLAIM_KEYS);
  exact(value.owner, ['pid', 'boot', 'ticks', 'token']);
  if ((!autonomous && value.version !== 1) || value.kind !== 'push-recovery-claim' ||
      (autonomous && value.mode !== 'autonomous') || !ID.test(value.intentId) ||
      !HASH.test(value.planId) || !HASH.test(value.planFileSha256) ||
      (!autonomous && !HASH.test(value.approvalFileSha256)) ||
      !Number.isSafeInteger(value.claimedAt) || value.claimedAt < 0 || typeof value.bootId !== 'string' ||
      !ID.test(value.operationId) || !ID.test(value.requestId) || !REQUEST_IDENTITY.test(value.requestIdentity) ||
      !Number.isSafeInteger(value.owner.pid) || value.owner.pid < 1 || typeof value.owner.boot !== 'string' ||
      value.owner.boot.length > 256 || !/^[0-9]{1,32}$/.test(value.owner.ticks) ||
      !ID.test(value.owner.token) || !HASH.test(value.successorBinding)) refuse();
}
function handoffSchema(value) {
  exact(value, HANDOFF_KEYS);
  if (value.version !== 1 || value.kind !== 'push-recovery-handoff' || !ID.test(value.intentId) ||
      !HASH.test(value.planId) || !HASH.test(value.scopeId) || !ID.test(value.predecessorId) || !ID.test(value.successorId) ||
      !Number.isSafeInteger(value.previousGeneration) || value.previousGeneration < 1 ||
      value.generation !== value.previousGeneration + 1 ||
      !['predecessorBinding', 'predecessorRawSha256', 'reservationRawSha256', 'nativeProofSha256', 'successorBinding', 'claimSha256']
        .every(key => HASH.test(value[key])) || value.releasePolicy !== 'verified-successor-only' ||
      value.predecessorEffect !== 'unknown' || value.attribution !== 'unproven') refuse();
}
function committedRecovery(facade, intentId) {
  const committed = safeCall(facade.readCommittedRecovery, intentId);
  exact(committed, ['claim', 'plan', 'approval', 'handoff', 'successor', 'reservation']);
  const plan = safeBound(committed.plan, parsePlan);
  const claim = committed.claim;
  const handoff = committed.handoff;
  claimSchema(claim.value); handoffSchema(handoff.value);
  const isAutonomous = claim.value.version === 2;
  if (isAutonomous ? committed.approval !== null : !committed.approval) refuse();
  const approval = isAutonomous ? null : safeBound(committed.approval, parseApproval);
  if (!Buffer.isBuffer(claim.bytes) || !Buffer.isBuffer(handoff.bytes) ||
      !equal(claim.value, JSON.parse(claim.bytes.toString('utf8'))) ||
      !equal(handoff.value, JSON.parse(handoff.bytes.toString('utf8'))) ||
      !canonicalBytes(claim.value).equals(claim.bytes) || !canonicalBytes(handoff.value).equals(handoff.bytes) ||
      claim.file.sha256 !== sha256(claim.bytes) || handoff.file.sha256 !== sha256(handoff.bytes)) refuse();
  const claimValue = claim.value, handoffValue = handoff.value, successor = committed.successor;
  if (!object(successor) || claimValue.intentId !== intentId || handoffValue.intentId !== intentId ||
      claimValue.planId !== plan.planId || handoffValue.planId !== plan.planId ||
      claimValue.planFileSha256 !== sha256(committed.plan.bytes) ||
      (!isAutonomous && claimValue.approvalFileSha256 !== sha256(committed.approval.bytes)) ||
      claimValue.operationId !== successor.operationId || handoffValue.successorId !== successor.operationId ||
      claimValue.requestIdentity !== successor.requestIdentity || claimValue.successorBinding !== successor.bindingDigest ||
      claimValue.successorBinding !== handoffValue.successorBinding || claimValue.owner?.pid !== successor.owner?.pid ||
      !equal(claimValue.owner, successor.owner) || successor.kind !== 'push' ||
      successor.generation !== handoffValue.generation || successor.generation !== handoffValue.previousGeneration + 1 ||
      !equal(successor.pin, plan.successor.pin) || !equal(successor.acceptanceIdentity, plan.successor.acceptance) ||
      !equal(successor.reviewIdentity, reviewIdentity(plan.successor.review)) ||
      handoffValue.scopeId !== plan.journal.scopeId || handoffValue.predecessorId !== plan.predecessor.operationId ||
      handoffValue.previousGeneration !== plan.predecessor.generation ||
      handoffValue.predecessorBinding !== plan.predecessor.bindingDigest ||
      handoffValue.predecessorRawSha256 !== plan.predecessor.raw.sha256 ||
      handoffValue.reservationRawSha256 !== plan.predecessor.reservation.sha256 ||
      handoffValue.nativeProofSha256 !== plan.nativeProof.sha256 ||
      handoffValue.claimSha256 !== sha256(claim.bytes) || handoffValue.releasePolicy !== 'verified-successor-only' ||
      handoffValue.predecessorEffect !== 'unknown' || handoffValue.attribution !== 'unproven') refuse();
  if (claimValue.bootId !== plan.bootId) refuse();
  if (isAutonomous) validatePlanTiming(plan, { planFileSha256: claimValue.planFileSha256,
    now: claimValue.claimedAt, bootId: claimValue.bootId });
  else validateApproval(approval, { plan, planFileSha256: claimValue.planFileSha256,
    now: claimValue.claimedAt, bootId: claimValue.bootId });
  const reservation = committed.reservation;
  if (reservation !== null && (!object(reservation) || reservation.operationId !== successor.operationId ||
      reservation.generation !== successor.generation)) refuse();
  const phases = Array.isArray(successor.phases) ? successor.phases.map(phase => phase.phase) : [];
  let recoveryState = phases.includes('intent') ? 'intent-persisted' : 'prepared';
  const lockState = reservation ? 'successor-current' : 'not-current';
  let cleanupUncertain = false;
  if (successor.outcome === 'verified') recoveryState = reservation ? 'verified-current' : 'verified-released';
  else if (successor.outcome === 'rejected') recoveryState = 'rejected-blocked';
  else if (successor.outcome === 'unknown') recoveryState = 'unknown-blocked';
  else if (!reservation) { recoveryState = 'historical-noncurrent'; cleanupUncertain = true; }
  return { plan, approval, planBytes: committed.plan.bytes,
    approvalBytes: isAutonomous ? null : committed.approval.bytes,
    claim: claimValue, handoff: handoffValue, successor, reservation,
    recoveryState, lockState, cleanupUncertain };
}

function metadata(progress, plan, execution) {
  return Object.freeze({ ...(progress.mode ? { mode: progress.mode } : {}),
    intentId: plan?.intentId || null, planId: plan?.planId || null,
    predecessorId: plan?.predecessor?.operationId || null, successorId: execution?.operationId || null,
    approvalConsumed: progress.approvalConsumed, recoveryState: SAFE_STATES.has(progress.recoveryState) ? progress.recoveryState : 'not-started',
    lockState: SAFE_LOCK_STATES.has(progress.lockState) ? progress.lockState : 'uncertain',
    cleanupUncertain: progress.cleanupUncertain === true });
}

function refusal(progress, plan, execution, cause) {
  const error = new Error('Source push recovery could not safely proceed.');
  error.code = 'SOURCE_PUSH_RECOVERY_REFUSED';
  error.recovery = metadata(progress, plan, execution);
  error.approvalConsumed = error.recovery.approvalConsumed;
  error.recoveryState = error.recovery.recoveryState;
  error.lockState = error.recovery.lockState;
  error.cleanupUncertain = error.recovery.cleanupUncertain;
  if (plan?.version === 2) error.closeoutRecoveryReason = progress.approvalConsumed !== false
    ? 'execution-retained' : cause?.closeoutRecoveryReason;
  return error;
}

function exactAuth(value, plan, execution) {
  const typed = plan.version === 2;
  exact(value, ['authorized', 'operationId', 'requestIdentity', 'runId', 'fingerprint',
    ...(typed ? ['policy', 'receiptId'] : [])]);
  if (value.authorized !== true || value.operationId !== execution.operationId ||
      value.requestIdentity !== execution.requestIdentity || value.runId !== plan.successor.acceptance.runId ||
      value.fingerprint !== plan.successor.acceptance.fingerprint ||
      (typed && (value.policy !== plan.successor.acceptance.policy ||
        value.receiptId !== plan.successor.acceptance.receiptId))) refuse();
}

function currentProof(value, plan, facade) {
  exact(value, ['predecessor', 'proof']);
  const full = value.predecessor;
  exact(full, ['operation', 'locator', 'reservation', 'predecessor', 'journal']);
  const { acceptanceIdentity: oldAcceptance, ...predecessorSnapshot } = plan.predecessor;
  if (!equal(full.predecessor, predecessorSnapshot) || !equal(full.journal, plan.journal) ||
      !equal(value.proof, plan.nativeProof)) refuse();
  const operation = full.operation, pin = operation?.pin;
  if (!object(operation) || !object(pin) || operation.operationId !== plan.predecessor.operationId ||
      operation.generation !== plan.predecessor.generation || operation.bindingDigest !== plan.predecessor.bindingDigest ||
       operation.kind !== 'push' || ![null, 'unknown'].includes(operation.outcome) ||
      !Array.isArray(operation.phases) || !operation.phases.some(phase => phase.phase === 'intent') ||
      typeof pin.repo !== 'string' || pin.repo.toLowerCase() !== plan.successor.pin.repo.toLowerCase() ||
      pin.base !== plan.successor.pin.base || pin.branch === plan.successor.pin.branch ||
       full.locator?.stateDir !== plan.journal.store.path ||
       full.reservation?.operationId !== operation.operationId || full.reservation?.generation !== operation.generation) refuse();
   if (plan.version === 2) {
     if (!oldAcceptance || !equal(operation.acceptanceIdentity, oldAcceptance)) refuse();
   } else if (oldAcceptance !== undefined) refuse();
  const reread = safeCall(facade.assertCurrentPredecessor, full);
  if (!object(reread) || !equal(reread.operation, operation) || !equal(reread.reservation, full.reservation) ||
      reread.scopeId !== plan.journal.scopeId) refuse();
  return full;
}

function transferredProof(value, plan) {
  exact(value, ['proof', ...(plan.version === 2 ? ['acceptanceIdentity'] : [])]);
  if (!equal(value.proof, plan.nativeProof) ||
      (plan.version === 2 && !equal(value.acceptanceIdentity, plan.successor.acceptance))) refuse();
}

function validateBeginInput(input) {
  exact(input, ['plan', 'approval', 'execution', 'authorize', 'verifyCurrent', 'verifyTransferred', 'signal', 'clock'],
    ['plan', 'execution', 'authorize', 'verifyCurrent', 'verifyTransferred']);
  exact(input.execution, ['operationId', 'requestId', 'requestIdentity']);
  if (!ID.test(input.execution.operationId) || !ID.test(input.execution.requestId) ||
      input.execution.operationId === input.execution.requestId || !REQUEST_IDENTITY.test(input.execution.requestIdentity) ||
      typeof input.authorize !== 'function' || typeof input.verifyCurrent !== 'function' ||
      typeof input.verifyTransferred !== 'function' || (input.signal !== undefined &&
      (!input.signal || typeof input.signal.aborted !== 'boolean'))) refuse();
}

function buildClaim({ autonomous, plan, planFileSha256, boundApproval, claimedAt, execution, prepared }) {
  const base = { kind: 'push-recovery-claim', intentId: plan.intentId, planId: plan.planId,
    planFileSha256, claimedAt, bootId: plan.bootId, operationId: execution.operationId,
    requestId: execution.requestId, requestIdentity: execution.requestIdentity,
    owner: prepared.record.owner, successorBinding: prepared.record.bindingDigest };
  const claim = autonomous ? { version: 2, mode: 'autonomous', ...base }
    : { version: 1, ...base, approvalFileSha256: sha256(boundApproval.bytes) };
  claimSchema(claim);
  return claim;
}

function matchesCommitted(committed, { autonomous, plan, approval, boundPlan, boundApproval, operationId }) {
  return equal(committed.plan, plan) && committed.planBytes.equals(boundPlan.bytes) &&
    (autonomous ? committed.approval === null && committed.approvalBytes === null
      : equal(committed.approval, approval) && committed.approvalBytes.equals(boundApproval.bytes)) &&
    committed.successor.operationId === operationId;
}

function createPushRecoveryJournal(facade) {
  const facadeMethods = ['assertCurrentPredecessor', 'assertInputBindings', 'underAllocationGuard', 'prepareSuccessor',
    'claimIntent', 'persistInputs', 'persistSuccessor', 'persistHandoff', 'replaceReservation',
    'readCommittedRecovery', 'makeVerifiedOnlyHandle'];
  if (!object(facade) || facadeMethods.some(method => typeof facade[method] !== 'function')) refuse();

  function readPushRecovery(intentId) {
    try {
      if (!ID.test(intentId)) refuse();
      const { plan, approval, claim, handoff, successor, reservation } = committedRecovery(facade, intentId);
      return freezeJson({ plan, approval, claim, handoff, successor, reservation });
    } catch (_) { throw new Error('Source push recovery history is unavailable.'); }
  }

  async function beginPushRecovery(input) {
    const progress = { mode: null, approvalConsumed: false, recoveryState: 'not-started', lockState: 'unverified', cleanupUncertain: false };
    let plan, execution, lastNow;
    let claimAttempted = false, transferred = false, writeUncertain = false, guardActionCompleted = false,
      guardReturned = false, guardEntered = false, guardActionError;
    try {
      validateBeginInput(input);
      execution = input.execution;
      const boundPlan = input.plan;
      const autonomous = input.approval === undefined || input.approval === null;
      const boundApproval = autonomous ? null : input.approval;
      progress.mode = autonomous ? 'autonomous' : 'approved';
      if (!object(boundPlan) || !Buffer.isBuffer(boundPlan.bytes) ||
          (!autonomous && (!object(boundApproval) || !Buffer.isBuffer(boundApproval.bytes)))) refuse();
      const inputBindingPayload = autonomous ? { plan: boundPlan } : { plan: boundPlan, approval: boundApproval };
      safeCall(facade.assertInputBindings, inputBindingPayload);
      plan = safeBound(boundPlan, parsePlan);
      const typed = plan.version === 2;
      if (typed ? typeof input.clock !== 'function' : Object.hasOwn(input, 'clock')) refuse();
      const wallClock = typed ? input.clock : () => Date.now();
      const approval = autonomous ? null : safeBound(boundApproval, parseApproval);
      const planFileSha256 = sha256(boundPlan.bytes);
      if ((boundPlan.file !== null && boundPlan.file.sha256 !== planFileSha256) ||
          (!autonomous && boundApproval.file.sha256 !== sha256(boundApproval.bytes)) ||
          execution.requestIdentity === semanticIntent(plan)) refuse();
      lastNow = wallClock();
      if (!Number.isSafeInteger(lastNow)) refuse();
      const clock = () => {
        const now = wallClock();
        if (!Number.isSafeInteger(now) || now < lastNow) refuse();
        lastNow = now;
        return now;
      };
      const checkSignal = () => { if (input.signal?.aborted) refuse(); };
      const checkInputs = () => safeCall(facade.assertInputBindings, inputBindingPayload);
      const checkAuthority = (now, bootId) => (autonomous
        ? validatePlanTiming(plan, { planFileSha256, now, bootId })
        : validateApproval(approval, { plan, planFileSha256, now, bootId }));
      const verifyCurrent = () => {
        const value = safeCall(input.verifyCurrent);
        const full = currentProof(value, plan, facade);
        progress.recoveryState = 'predecessor-current';
        progress.lockState = 'predecessor-current';
        checkAuthority(clock(), value.proof.bootId);
        return full;
      };
      const authorizeFence = async phase => {
        checkSignal(); clock();
        const authorized = await input.authorize(phase);
        checkSignal(); clock();
        exactAuth(authorized, plan, execution);
        checkInputs();
        return verifyCurrent();
      };
      const authorizeOnly = async phase => {
        checkSignal(); clock();
        const authorized = await input.authorize(phase);
        checkSignal(); clock();
        exactAuth(authorized, plan, execution);
        checkInputs();
        return authorized;
      };

      checkInputs();
      await authorizeFence('before-guard');
      progress.lockState = 'predecessor-current';
      guardEntered = true;
      const handle = await facade.underAllocationGuard(async () => {
        try {
        let current = await authorizeFence('under-guard');
        progress.lockState = 'predecessor-current';
        const prepared = safeCall(facade.prepareSuccessor, { execution,
          pin: plan.successor.pin, acceptanceIdentity: plan.successor.acceptance,
          reviewIdentity: reviewIdentity(plan.successor.review), generation: plan.predecessor.generation + 1 });
        if (!object(prepared) || !object(prepared.record) || prepared.record.operationId !== execution.operationId ||
            prepared.record.generation !== plan.predecessor.generation + 1 || prepared.record.kind !== 'push' ||
            !equal(prepared.record.pin, plan.successor.pin) || !equal(prepared.record.acceptanceIdentity, plan.successor.acceptance) ||
            !equal(prepared.record.reviewIdentity, reviewIdentity(plan.successor.review)) ||
            prepared.record.requestIdentity !== execution.requestIdentity) refuse();

        const claimedAt = clock();
        checkAuthority(claimedAt, current.operation.owner.boot);
        const claim = buildClaim({ autonomous, plan, planFileSha256, boundApproval, claimedAt, execution, prepared });
        const claimBytes = canonicalBytes(claim);
        claimAttempted = true;
        let claimFile;
        try { claimFile = safeCall(facade.claimIntent, claim); }
        catch (_) { progress.approvalConsumed = null; progress.recoveryState = 'consumption-uncertain';
          progress.cleanupUncertain = true; throw refusal(progress, plan, execution); }
        if (!object(claimFile) || claimFile.sha256 !== sha256(claimBytes)) { progress.approvalConsumed = null; progress.recoveryState = 'consumption-uncertain';
          progress.cleanupUncertain = true; throw refusal(progress, plan, execution); }
        progress.approvalConsumed = true;
        progress.recoveryState = 'approval-consumed';

        try {
          const persistedInputs = safeCall(facade.persistInputs,
            { intentId: plan.intentId, planBytes: boundPlan.bytes, approvalBytes: autonomous ? null : boundApproval.bytes });
          exact(persistedInputs, ['plan', 'approval']);
          if (persistedInputs.plan?.sha256 !== sha256(boundPlan.bytes) ||
              (autonomous ? persistedInputs.approval !== null : persistedInputs.approval?.sha256 !== sha256(boundApproval.bytes))) refuse();
          const persistedRecord = safeCall(facade.persistSuccessor, prepared);
          if (!equal(persistedRecord, prepared.record)) refuse();
          const handoff = { version: 1, kind: 'push-recovery-handoff', intentId: plan.intentId, planId: plan.planId,
            scopeId: plan.journal.scopeId, predecessorId: plan.predecessor.operationId, successorId: execution.operationId,
            previousGeneration: plan.predecessor.generation, generation: prepared.record.generation,
            predecessorBinding: plan.predecessor.bindingDigest, predecessorRawSha256: plan.predecessor.raw.sha256,
            reservationRawSha256: plan.predecessor.reservation.sha256, nativeProofSha256: plan.nativeProof.sha256,
            successorBinding: prepared.record.bindingDigest, claimSha256: sha256(claimBytes),
            releasePolicy: 'verified-successor-only', predecessorEffect: 'unknown', attribution: 'unproven' };
          handoffSchema(handoff);
          const handoffFile = safeCall(facade.persistHandoff, handoff);
          if (!object(handoffFile) || handoffFile.sha256 !== sha256(canonicalBytes(handoff))) refuse();
        } catch (_) {
          writeUncertain = true;
          progress.recoveryState = 'consumed-before-transfer';
          progress.cleanupUncertain = true;
          throw refusal(progress, plan, execution);
        }
        progress.recoveryState = 'consumed-before-transfer';
        current = await authorizeFence('under-guard');
        checkSignal();
        const committed = committedRecovery(facade, plan.intentId);
        if (!matchesCommitted(committed, { autonomous, plan, approval, boundPlan, boundApproval, operationId: execution.operationId }) ||
            committed.reservation !== null) refuse();
        progress.recoveryState = 'transfer-uncertain'; progress.lockState = 'uncertain'; progress.cleanupUncertain = true;
        safeCall(facade.replaceReservation, { expected: current, next: prepared,
          ...(typed ? { beforeWrite: () => {
            checkSignal(); checkInputs();
            checkAuthority(clock(), current.operation.owner.boot);
          } } : {}) });
        transferred = true;
        progress.recoveryState = 'transferred-before-intent'; progress.lockState = 'successor-current'; progress.cleanupUncertain = false;
        const handle = safeCall(facade.makeVerifiedOnlyHandle, prepared);
        if (!object(handle) || typeof handle.intent !== 'function' || typeof handle.finish !== 'function' || typeof handle.close !== 'function') refuse();
        const decorated = decorateHandle(handle, { facade, input, autonomous, plan, approval, boundPlan, boundApproval,
          checkAuthority, execution, progress, clock, checkSignal, checkInputs, authorizeOnly });
        guardActionCompleted = true;
        return decorated;
        } catch (error) {
          guardActionError = error;
          throw error;
        }
      });
      guardReturned = true;
      checkSignal(); checkInputs();
      checkAuthority(clock(), plan.bootId);
      return handle;
    } catch (caughtError) {
      const allocationCleanupUncertain = guardEntered && !guardReturned &&
        (!guardActionError || guardActionCompleted || guardActionError !== caughtError);
      if (allocationCleanupUncertain) { progress.lockState = 'uncertain'; progress.cleanupUncertain = true; }
      if (claimAttempted && !progress.approvalConsumed && progress.recoveryState === 'not-started') {
        progress.approvalConsumed = null; progress.recoveryState = 'consumption-uncertain'; progress.cleanupUncertain = true;
      } else if (transferred && progress.recoveryState !== 'intent-persisted') {
        progress.recoveryState = progress.recoveryState === 'transfer-uncertain' ? 'transfer-uncertain' : 'transferred-blocked';
        progress.lockState = progress.lockState === 'uncertain' || allocationCleanupUncertain ? 'uncertain' : 'successor-current';
        progress.cleanupUncertain = progress.cleanupUncertain || writeUncertain || allocationCleanupUncertain;
      } else if (claimAttempted && progress.approvalConsumed === true && !transferred && progress.recoveryState !== 'transfer-uncertain') {
        progress.recoveryState = 'consumed-before-transfer';
        if (!allocationCleanupUncertain) progress.lockState = 'predecessor-current';
        progress.cleanupUncertain = progress.cleanupUncertain || writeUncertain;
      }
      throw refusal(progress, plan, execution, caughtError);
    }
  }

  function decorateHandle(handle, context) {
    const { facade, input, autonomous, plan, approval, boundPlan, boundApproval, checkAuthority, execution,
      progress, clock, checkSignal, checkInputs, authorizeOnly } = context;
    const originalIntent = handle.intent, originalFinish = handle.finish, originalClose = handle.close;
    let attempted = false, intentStarted = false;
    Object.defineProperty(handle, 'recovery', { enumerable: true, get: () => metadata(progress, plan, execution) });
    handle.finish = function finishRecovery(outcome, data) {
      try {
        const result = safeCall(originalFinish.bind(handle), outcome, data);
        if (outcome === 'verified') progress.recoveryState = 'verified-current';
        else if (outcome === 'rejected') progress.recoveryState = 'rejected-blocked';
        else if (outcome === 'unknown') progress.recoveryState = 'unknown-blocked';
        return result;
      } catch (error) {
        progress.cleanupUncertain = true; progress.lockState = 'uncertain';
        throw refusal(progress, plan, execution, error);
      }
    };
    handle.close = function closeRecovery() {
      try {
        const result = safeCall(originalClose.bind(handle));
        if (!object(result) || result.released !== false && result.released !== true) refuse();
        progress.lockState = result.released ? 'released' : 'successor-current';
        if (result.released) progress.recoveryState = 'verified-released';
        return result;
      } catch (_) {
        progress.cleanupUncertain = true; progress.lockState = 'uncertain';
        throw refusal(progress, plan, execution);
      }
    };
    handle.intent = async function intentRecovery(data) {
      if (attempted) throw refusal(progress, plan, execution);
      attempted = true;
      try {
        await authorizeOnly('before-intent');
        checkSignal(); checkInputs();
        const result = safeCall(input.verifyTransferred, { intentId: plan.intentId, successorOperationId: execution.operationId });
        transferredProof(result, plan);
        checkAuthority(clock(), result.proof.bootId);
        const committed = committedRecovery(facade, plan.intentId);
        if (!matchesCommitted(committed, { autonomous, plan, approval, boundPlan, boundApproval, operationId: execution.operationId }) ||
            committed.reservation === null || committed.reservation.operationId !== execution.operationId ||
            committed.reservation.generation !== handle.generation) refuse();
        checkSignal(); checkInputs();
        const finalAt = clock();
        if (plan.version === 2) checkAuthority(finalAt, result.proof.bootId);
        intentStarted = true;
        const args = plan.version === 2 ? [data, () => {
          checkSignal(); checkInputs();
          checkAuthority(clock(), result.proof.bootId);
        }] : [data];
        const completed = safeCall(originalIntent.bind(handle), ...args);
        progress.recoveryState = 'intent-persisted'; progress.lockState = 'successor-current';
        return completed;
      } catch (_) {
        if (intentStarted) {
          progress.recoveryState = 'intent-uncertain'; progress.lockState = 'successor-current';
          progress.cleanupUncertain = true;
        } else {
          try {
            handle.finish('rejected');
            const closed = handle.close();
            if (closed.released !== false) refuse();
            progress.recoveryState = 'rejected-blocked'; progress.lockState = 'successor-current';
          } catch (_) {
            progress.recoveryState = 'rejection-uncertain'; progress.lockState = 'uncertain';
            progress.cleanupUncertain = true;
          }
        }
        throw refusal(progress, plan, execution);
      }
    };
    return handle;
  }

  return Object.freeze({ readPushRecovery, beginPushRecovery });
}

module.exports = { createPushRecoveryJournal };
