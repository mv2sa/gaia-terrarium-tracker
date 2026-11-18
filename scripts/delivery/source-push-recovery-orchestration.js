'use strict';

const crypto = require('crypto');
const path = require('path');
const { createSourceJournal } = require('./source-journal');
const { createSourcePushRecoveryStore } = require('./source-push-recovery-store');
const policy = require('./source-push-recovery-policy');
const { canonicalBytes, domainHash } = require('./source-push-recovery-codec');
const { verifyLocalReview } = require('./source-local-review');
const { fsyncDirectory } = require('../../lib/atomic-write');
const { EVIDENCE_ID, PROJECT_CLOSEOUT_V2_CLASS } = require('./source-acceptance');

const ID = /^[a-f0-9]{32}$/;
const PHASES = new Set(['before-guard', 'under-guard', 'before-intent']);
const PLAN_TTL_MS = 900000;
const MIN_PHASE_MS = 10000;

function closeoutTimeRefusal(reason) {
  throw Object.assign(new Error('Insufficient time to authorize this closeout recovery.'), {
    sourceCategory: 'receipt', closeoutRecoveryReason: reason
  });
}

function monotonicWallClock(now) {
  let latest = -1;
  return () => {
    const sampled = now();
    if (!Number.isSafeInteger(sampled) || sampled < 0 || sampled < latest) closeoutTimeRefusal('clock-unavailable');
    latest = sampled;
    return sampled;
  };
}

function createSourcePushRecoveryOrchestration({ cwd, moduleRoot, disk, git, remote, cancelled, capture,
  acceptance, closeoutEvidence, pinState, now, fail, getSignal, deps = {}, pushLifecycle, verifyRepositoryHook }) {
  const same = (left, right) => {
    try { return canonicalBytes(left).equals(canonicalBytes(right)); } catch (_) { return false; }
  };
  const sameCandidate = (left, right) => {
    const authoritativeFields = candidate => {
      if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate) ||
          Object.getPrototypeOf(candidate) !== Object.prototype) throw new Error('Invalid candidate.');
      const value = { ...candidate };
      delete value.captureMetrics;
      return value;
    };
    try { return canonicalBytes(authoritativeFields(left)).equals(canonicalBytes(authoritativeFields(right))); }
    catch (_) { return false; }
  };
  function trusted(name) {
    try {
      const method = require('./source-supervision-evidence')[name];
      if (typeof method !== 'function') fail('local-state');
      return method;
    } catch (_) { fail('local-state'); }
  }
  function native(name, input) {
    const method = name === 'verifyCurrentPushTermination'
      ? deps.verifyCurrentPushTerminationImpl || trusted(name)
      : deps.verifyTransferredPushTerminationImpl || trusted(name);
    let value;
    try { value = method(input); } catch (_) { fail('local-state'); }
    if (value && typeof value.then === 'function') fail('local-state');
    return value;
  }
  function storage() {
    const common = path.resolve(git(['rev-parse', '--path-format=absolute', '--git-common-dir']));
    const registry = path.join(common, 'delivery-source-v1'), storeDir = path.join(registry, 'operations');
    const recoveryStore = createSourcePushRecoveryStore({ fsImpl: disk, commonDir: common, registryDir: registry, storeDir });
    const journal = (deps.createSourceJournalImpl || createSourceJournal)({ cwd, fsImpl: disk });
    return { common, registry, storeDir, recoveryStore, journal };
  }
  function assertRoot() {
    const loadedRoot = path.resolve(moduleRoot);
    if (disk.realpathSync(cwd) !== cwd || disk.realpathSync(process.cwd()) !== cwd ||
        loadedRoot !== cwd || disk.realpathSync(loadedRoot) !== cwd || git(['rev-parse', '--show-toplevel']) !== cwd) fail('local-state');
  }
  function assertBound(store, bound, kind, expected) {
    if (!expected || !same(bound.file, expected)) fail('local-state');
    store.assertBoundPrivateFile(bound, { kind });
  }
  function fullAcceptance(candidate) {
    const result = acceptance(candidate);
    if (!result || Object.keys(result).sort().join(',') !== 'candidateTree,comparisonBase,fingerprint,runId' ||
        result.candidateTree !== candidate.candidateTree || result.fingerprint !== candidate.fingerprint ||
        result.comparisonBase !== candidate.comparisonBase || typeof result.runId !== 'string' || !result.runId) fail('receipt');
    return { runId: result.runId, fingerprint: result.fingerprint,
      candidateTree: result.candidateTree, comparisonBase: result.comparisonBase };
  }
  function currentCandidate(pin, expected, selection) {
    let state;
    if (selection === undefined) {
      const candidate = capture();
      state = { candidate, accepted: fullAcceptance(candidate) };
    } else {
      // Planning observes registered evidence; execution always takes the normal v2 gate lock.
      state = closeoutEvidence(selection.mode, selection.evidenceId, selection.clock);
      if (state?.accepted?.policy !== PROJECT_CLOSEOUT_V2_CLASS ||
          state.accepted.receiptId !== selection.evidenceId || !Number.isSafeInteger(state.expiresAt)) fail('receipt');
    }
    const { candidate, accepted } = state;
    assertLocalPin(pin);
    if (candidate.head !== pin.head || candidate.candidateTree !== pin.tree || candidate.comparisonBase !== pin.baseOid ||
        (expected && !same(accepted, expected))) fail('receipt');
    return state;
  }
  function assertLocalPin(pin) {
    if (git(['rev-parse', '--verify', 'HEAD^{commit}']) !== pin.head ||
        git(['rev-parse', '--verify', 'HEAD^{tree}']) !== pin.tree || git(['symbolic-ref', '--short', 'HEAD']) !== pin.branch) fail('head');
  }
  function requireLocalObjects() {
    let names = '';
    try { names = git(['config', '--get-regexp', '^(extensions\\.partialclone|remote\\..*\\.promisor)$']); }
    catch (error) { if (error?.status !== 1) fail('local-state'); }
    if (names) fail('local-state');
  }
  function assertImplementation(plan, store) {
    const gitDir = path.resolve(git(['rev-parse', '--absolute-git-dir']));
    const checkout = store.directoryMetadata(cwd), metadata = store.directoryMetadata(gitDir);
    if (!same(plan.implementation.checkout, checkout) || !same(plan.implementation.gitDir, metadata) ||
        plan.implementation.head !== git(['rev-parse', '--verify', 'HEAD^{commit}']) ||
        plan.implementation.tree !== git(['rev-parse', '--verify', 'HEAD^{tree}'])) fail('head');
    return { gitDir, checkout, metadata };
  }
  function validatedToolRoot(candidate, store) {
    if (candidate.dependencyRoot === undefined) return null;
    const dependencyRoot = candidate.dependencyRoot;
    if (typeof dependencyRoot !== 'string' || !path.isAbsolute(dependencyRoot) || path.normalize(dependencyRoot) !== dependencyRoot ||
        path.basename(dependencyRoot) !== 'node_modules' || path.basename(path.dirname(dependencyRoot)) !== 'dependencies') fail('local-state');
    const root = path.dirname(path.dirname(dependencyRoot));
    if (disk.realpathSync(root) !== root) fail('local-state');
    store.directoryMetadata(root);
    store.directoryMetadata(dependencyRoot);
    return root;
  }
  function bootstrapState(pin) {
    try { git(['merge-base', '--is-ancestor', pin.baseOid, pin.head]); }
    catch (_) { fail('base'); }
    try { git(['merge-base', '--is-ancestor', pin.head, pin.baseOid]); return false; }
    catch (error) { if (error?.status === 1) return true; fail('base'); }
  }
  async function currentRemoteRef(pin, branch, fence = () => {}) {
    let response;
    try { response = await remote({ endpoint: `repos/${pin.repo}/git/ref/heads/${encodeURIComponent(branch)}` }); }
    catch (error) {
      if (error?.status === 404) { fence(); return '0'.repeat(pin.head.length); }
      fail('remote');
    }
    fence();
    const value = response?.object?.sha;
    if (typeof value !== 'string' || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value) || value.length !== pin.head.length) fail('remote');
    return value;
  }
  async function ownerIdentity(pin, fence) {
    const user = await remote({ endpoint: 'user' }); fence(user?.login);
    const repo = await remote({ endpoint: `repos/${pin.repo}` }); fence(user?.login);
    if (typeof user?.login !== 'string' || !user.login || repo?.owner?.login !== user.login || repo?.permissions?.admin !== true) fail('protection');
    return user.login;
  }
  function validateReview(pin, accepted, boundArtifact, descriptor, operatorIdentity, expectedReview) {
    const authorIdentity = boundArtifact.value?.authorIdentity;
    if (typeof authorIdentity !== 'string' || !authorIdentity || expectedReview &&
        (expectedReview.operatorIdentity !== operatorIdentity || expectedReview.authorIdentity !== authorIdentity ||
         !same(expectedReview.file, boundArtifact.file))) fail('review');
    const artifactIdentity = verifyLocalReview({ disk, review: descriptor, pin, accepted,
      ack: { owner: operatorIdentity, session: descriptor.operatorSession, authorSession: descriptor.authorSession },
      author: authorIdentity, uid: (deps.getUidImpl || process.getuid)() });
    if (String(artifactIdentity.dev) !== boundArtifact.file.device || String(artifactIdentity.ino) !== boundArtifact.file.inode ||
        artifactIdentity.sha256 !== boundArtifact.file.sha256) fail('review');
    return { descriptor, operatorIdentity, authorIdentity, file: boundArtifact.file };
  }
  function writePlan(file, bytes, protectedPaths) {
    require('./cli-inputs').outputPath(file);
    const target = path.resolve(file), parent = path.dirname(target);
    const parentStat = disk.lstatSync(parent);
    if (target !== file || disk.realpathSync(parent) !== parent || !parentStat.isDirectory() ||
        parentStat.uid !== process.getuid() || (parentStat.mode & 0o7777) !== 0o700 || disk.existsSync(target)) fail('local-state');
    const inside = (root, candidate) => candidate === root || candidate.startsWith(`${root}${path.sep}`);
    if (protectedPaths.some(root => typeof root === 'string' && path.isAbsolute(root) &&
        (inside(root, target) || inside(target, root)))) fail('local-state');
    const fd = disk.openSync(target, disk.constants.O_WRONLY | disk.constants.O_CREAT | disk.constants.O_EXCL | disk.constants.O_NOFOLLOW, 0o600);
    try {
      let offset = 0;
      while (offset < bytes.length) {
        const count = disk.writeSync(fd, bytes, offset, bytes.length - offset, offset);
        if (!count) fail('local-state');
        offset += count;
      }
      disk.fsyncSync(fd);
      const stat = disk.fstatSync(fd);
      if (!stat.isFile() || stat.uid !== process.getuid() || (stat.mode & 0o7777) !== 0o600 || stat.nlink !== 1 || stat.size !== bytes.length) fail('local-state');
    } finally { disk.closeSync(fd); }
    fsyncDirectory(disk, parent);
    return crypto.createHash('sha256').update(bytes).digest('hex');
  }
  function checkPredecessor(operationId, expected) {
    const result = native('verifyCurrentPushTermination', { cwd, operationId, signal: getSignal() });
    if (!result || !result.predecessor || !result.proof) fail('local-state');
    if (expected && Object.hasOwn(expected, 'journal')) {
      if (!same(result.predecessor.predecessor, expected.predecessor) ||
          !same(result.predecessor.journal, expected.journal) || !same(result.proof, expected.proof)) fail('local-state');
    } else if (expected && !same(result, expected)) fail('local-state');
    return result;
  }

  function readPredecessor(operationId, typed) {
    try { return checkPredecessor(operationId); }
    catch (error) {
      if (typed) error.closeoutRecoveryReason = 'ownership-unproven';
      throw error;
    }
  }

  async function recoveryPlan({ operationId, pinPath, pinInput, localReviewPath, localReviewInput, output, adminEvidence } = {}) {
    assertRoot(); cancelled();
    const typed = adminEvidence !== undefined;
    if (!ID.test(operationId || '') || !pinPath || !localReviewPath || !output || deps.stateDir ||
        typed && (typeof adminEvidence !== 'string' || !EVIDENCE_ID.test(adminEvidence))) fail('argument');
    const clock = typed ? monotonicWallClock(now) : now;
    const selection = typed ? { mode: 'plan', evidenceId: adminEvidence, clock } : undefined;
    if (typed) requireLocalObjects();
    const paths = storage();
    const initialNative = readPredecessor(operationId, typed);
    const predecessor = paths.journal.inspectCurrentPush(operationId);
    if (!same(predecessor, initialNative.predecessor) || predecessor.journal.common.path !== paths.common ||
        predecessor.journal.store.path !== paths.storeDir) fail('local-state');
    if (typed) {
      try { policy.assertCloseoutAcceptance(predecessor.operation.acceptanceIdentity); }
      catch (_) { fail('receipt'); }
    }
    const store = paths.recoveryStore;
    const pinBound = store.readPrivateRecoveryInput(pinPath, 'review');
    assertBound(store, pinBound, 'review', pinInput);
    const descriptorBound = store.readPrivateRecoveryInput(localReviewPath, 'review');
    assertBound(store, descriptorBound, 'review', localReviewInput);
    let pin, descriptor;
    try {
      const inputs = require('./cli-inputs');
      pin = inputs.pin(pinBound.value);
      descriptor = inputs.localReview(descriptorBound.value);
    } catch (_) { fail('argument'); }
    if (pin.base !== 'master' || pin.branch === pin.base || pin.repo.toLowerCase() !== predecessor.operation.pin.repo.toLowerCase() ||
        pin.base !== predecessor.operation.pin.base || pin.branch === predecessor.operation.pin.branch) fail('argument');
    const preparationStarted = typed ? clock() : null;
    const { candidate, accepted } = currentCandidate(pin, undefined, selection);
    const boundArtifact = store.readPrivateRecoveryInput(descriptor.artifactPath, 'review');
    if (boundArtifact.file.sha256 !== descriptor.artifactSha256) fail('review');
    const checkLocal = currentOperator => {
      assertRoot(); cancelled();
      assertBound(store, pinBound, 'review', pinInput);
      assertBound(store, descriptorBound, 'review', localReviewInput);
      assertBound(store, boundArtifact, 'review', boundArtifact.file);
      if (typed) {
        assertLocalPin(pin);
        if (git(['rev-parse', '--verify', 'origin/master^{commit}']) !== pin.baseOid) fail('base');
      } else currentCandidate(pin, accepted);
      if (currentOperator) validateReview(pin, accepted, boundArtifact, descriptor, currentOperator);
      if (!same(readPredecessor(operationId, typed), initialNative)) fail('local-state');
    };
    const operatorIdentity = await ownerIdentity(pin, checkLocal);
    validateReview(pin, accepted, boundArtifact, descriptor, operatorIdentity);
    const remoteBase = await pinState(pin);
    checkLocal(operatorIdentity);
    if (!same(pin, remoteBase)) fail('base');
    const expectedRemoteOid = await currentRemoteRef(pin, pin.branch, () => checkLocal(operatorIdentity));
    if (expectedRemoteOid === pin.head || typed && expectedRemoteOid !== '0'.repeat(pin.head.length)) fail('push');
    const finalBase = await remote({ endpoint: `repos/${pin.repo}/git/ref/heads/${encodeURIComponent(pin.base)}` });
    checkLocal(operatorIdentity);
    if (finalBase?.object?.sha !== pin.baseOid) fail('base');
    const finalOwner = await ownerIdentity(pin, checkLocal);
    if (finalOwner !== operatorIdentity) fail('review');
    const finalRemoteOid = await currentRemoteRef(pin, pin.branch, () => checkLocal(operatorIdentity));
    if (finalRemoteOid !== expectedRemoteOid) fail('concurrent');
    if (typed) {
      const finalDefault = await remote({ endpoint: `repos/${pin.repo}/git/ref/heads/${encodeURIComponent(pin.base)}` });
      if (finalDefault?.object?.sha !== pin.baseOid) fail('base');
    }
    const finalNative = readPredecessor(operationId, typed);
    if (!same(finalNative.predecessor.predecessor, initialNative.predecessor.predecessor) ||
        !same(finalNative.predecessor.journal, initialNative.predecessor.journal) ||
        !same(finalNative.proof, initialNative.proof)) fail('local-state');
    checkLocal(operatorIdentity);
    const finalState = currentCandidate(pin, accepted, selection);
    if (typed) checkLocal(finalOwner);
    if (!sameCandidate(finalState.candidate, candidate)) fail('receipt');
    const review = validateReview(pin, accepted, boundArtifact, descriptor, finalOwner);
    const implementationInput = { head: finalState.candidate.head, tree: finalState.candidate.candidateTree,
      sourceDigest: finalState.candidate.sourceDigest, policyDigest: finalState.candidate.policyDigest };
    const implementation = { checkout: store.directoryMetadata(cwd),
      gitDir: store.directoryMetadata(path.resolve(git(['rev-parse', '--absolute-git-dir']))), ...implementationInput,
      sha256: domainHash('source-push-recovery-implementation-v1', implementationInput) };
    const createdAt = clock();
    if (!Number.isSafeInteger(createdAt) || createdAt < 0) fail('local-state');
    const expiresAt = typed ? Math.min(createdAt + PLAN_TTL_MS, finalState.expiresAt) : createdAt + PLAN_TTL_MS;
    if (typed && (createdAt < preparationStarted || expiresAt - createdAt <= 7 * MIN_PHASE_MS)) {
      closeoutTimeRefusal('insufficient-evidence-window');
    }
    const fields = { version: typed ? 2 : 1, kind: 'source-push-recovery-plan',
      scope: typed ? policy.CLOSEOUT_RECOVERY_SCOPE : 'terminated-ambiguous-push-successor-v1',
      intentId: crypto.randomBytes(16).toString('hex'), createdAt, expiresAt,
      bootId: finalNative.proof.bootId, journal: predecessor.journal, predecessor: typed
        ? { ...predecessor.predecessor, acceptanceIdentity: predecessor.operation.acceptanceIdentity } : predecessor.predecessor,
      nativeProof: finalNative.proof, successor: { kind: 'push', pin, destinationRef: `refs/heads/${pin.branch}`,
        expectedRemoteOid, acceptance: accepted, review }, implementation,
      bootstrap: { unmerged: bootstrapState(pin), publicationHead: pin.head }, releasePolicy: 'verified-successor-only' };
    const plan = policy.parsePlan(canonicalBytes({ ...fields, planId: domainHash(`source-push-recovery-plan-v${fields.version}`, fields) }));
    const outputBytes = canonicalBytes(plan);
    const toolRoot = validatedToolRoot(finalState.candidate, store);
    writePlan(output, outputBytes, [cwd, paths.common, paths.registry, paths.storeDir,
      path.join(paths.common, 'delivery-supervision-v1'), toolRoot,
      candidate.execution?.node ? path.dirname(candidate.execution.node) : undefined]);
    return { ok: true, planId: plan.planId, intentId: plan.intentId, expiresAt: plan.expiresAt,
      authority: false, approvalRequired: true, journalReadOnly: true };
  }

  async function recoverPush({ planPath, planInput, approvalPath, approvalInput } = {}) {
    let safeRecovery = { intentId: null, planId: null, predecessorId: null, successorId: null,
      approvalConsumed: false, recoveryState: 'not-started', lockState: 'unverified', cleanupUncertain: false };
    try {
    assertRoot(); cancelled();
    if (!planPath || !approvalPath || deps.stateDir) fail('argument');
    const paths = storage(), store = paths.recoveryStore;
    const boundPlan = store.readPrivateRecoveryInput(planPath, 'plan');
    const boundApproval = store.readPrivateRecoveryInput(approvalPath, 'approval');
    assertBound(store, boundPlan, 'plan', planInput);
    assertBound(store, boundApproval, 'approval', approvalInput);
    const plan = policy.parsePlan(boundPlan.bytes), approval = policy.parseApproval(boundApproval.bytes);
    const typed = policy.isCloseoutRecoveryPlan(plan);
    const clock = typed ? monotonicWallClock(now) : now;
    const selection = typed ? { mode: 'execute', evidenceId: plan.successor.acceptance.receiptId, clock } : undefined;
    let checksCompleted = 0, slowestCheck = MIN_PHASE_MS;
    safeRecovery = { ...safeRecovery, intentId: plan.intentId, planId: plan.planId,
      predecessorId: plan.predecessor.operationId };
    if (paths.common !== plan.journal.common.path || paths.registry !== plan.journal.registry.path || paths.storeDir !== plan.journal.store.path ||
        boundPlan.file.sha256 !== crypto.createHash('sha256').update(boundPlan.bytes).digest('hex') ||
        boundApproval.file.sha256 !== crypto.createHash('sha256').update(boundApproval.bytes).digest('hex')) fail('local-state');
    const boundArtifact = store.readPrivateRecoveryInput(plan.successor.review.descriptor.artifactPath, 'review');
    if (!same(boundArtifact.file, plan.successor.review.file)) fail('review');
    const pin = plan.successor.pin, descriptor = plan.successor.review.descriptor;
    function checkInputs() {
      assertBound(store, boundPlan, 'plan', planInput);
      assertBound(store, boundApproval, 'approval', approvalInput);
      assertBound(store, boundArtifact, 'review', plan.successor.review.file);
    }
    function checkNative(phase, operationId) {
      if (!PHASES.has(phase)) fail('local-state');
      if (phase === 'before-intent') {
        if (!ID.test(operationId || '')) fail('local-state');
        const proof = native('verifyTransferredPushTermination', { cwd, intentId: plan.intentId,
          successorOperationId: operationId, signal: getSignal() });
        if (!proof || !same(proof, plan.nativeProof)) fail('local-state');
        return proof;
      }
      const current = readPredecessor(plan.predecessor.operationId, typed);
      const snapshot = typed ? { ...current.predecessor.predecessor,
        acceptanceIdentity: current.predecessor.operation.acceptanceIdentity } : current.predecessor.predecessor;
      if (!same(snapshot, plan.predecessor) ||
          !same(current.predecessor.journal, plan.journal) || !same(current.proof, plan.nativeProof)) fail('local-state');
      return current.proof;
    }
    function localFence(phase, context, accepted) {
      cancelled(); assertRoot(); checkInputs();
      if (typeof verifyRepositoryHook !== 'function') fail('local-state');
      try {
        const hookState = verifyRepositoryHook();
        if (hookState && typeof hookState.then === 'function') fail('local-state');
      } catch (_) { fail('local-state'); }
      const proof = checkNative(phase, context.operationId);
      const implementation = assertImplementation(plan, store);
      if (!same(implementation.checkout, plan.implementation.checkout) || !same(implementation.metadata, plan.implementation.gitDir)) fail('head');
      let branch, upstreamBase;
      try { branch = git(['symbolic-ref', '--short', 'HEAD']); } catch (_) { fail('head'); }
      if (branch !== pin.branch) fail('head');
      try { upstreamBase = git(['rev-parse', '--verify', 'origin/master^{commit}']); } catch (_) { fail('base'); }
      if (upstreamBase !== pin.baseOid) fail('base');
      if (bootstrapState(pin) !== plan.bootstrap.unmerged) fail('receipt');
      const actualReview = validateReview(pin, accepted, boundArtifact, descriptor,
        plan.successor.review.operatorIdentity, plan.successor.review);
      if (!same(actualReview, plan.successor.review)) fail('review');
      const checkedAt = clock();
      if (typed && checkedAt >= approval.expiresAt) closeoutTimeRefusal('approval-expired');
      policy.validateApproval(approval, { plan, planFileSha256: boundPlan.file.sha256, now: checkedAt, bootId: proof.bootId });
      return { proof, reviewIdentity: policy.reviewIdentity(plan.successor.review) };
    }
    function completeFence(phase, context) {
      cancelled();
      const state = currentCandidate(pin, plan.successor.acceptance, selection);
      cancelled();
      const implementationInput = { head: state.candidate.head, tree: state.candidate.candidateTree,
        sourceDigest: state.candidate.sourceDigest, policyDigest: state.candidate.policyDigest };
      if (!same(implementationInput, { head: plan.implementation.head, tree: plan.implementation.tree,
        sourceDigest: plan.implementation.sourceDigest, policyDigest: plan.implementation.policyDigest }) ||
        domainHash('source-push-recovery-implementation-v1', implementationInput) !== plan.implementation.sha256) fail('receipt');
      const local = localFence(phase, context, state.accepted);
      return { ...state, reviewIdentity: local.reviewIdentity };
    }
    async function precheck(phase = 'before-guard', context = {}) {
      if (!PHASES.has(phase)) fail('local-state');
      const started = typed ? clock() : 0;
      localFence(phase, context, plan.successor.acceptance);
      const observedPin = await pinState(pin);
      localFence(phase, context, plan.successor.acceptance);
      if (!same(pin, observedPin)) fail('base');
      const operator = await ownerIdentity(pin, () => localFence(phase, context, plan.successor.acceptance));
      if (operator !== plan.successor.review.operatorIdentity) fail('review');
      localFence(phase, context, plan.successor.acceptance);
      const checkBase = async () => {
        const base = await remote({ endpoint: `repos/${pin.repo}/git/ref/heads/${encodeURIComponent(pin.base)}` });
        localFence(phase, context, plan.successor.acceptance);
        if (base?.object?.sha !== pin.baseOid) fail('base');
      };
      if (!typed) await checkBase();
      const remoteOid = await currentRemoteRef(pin, pin.branch, () => localFence(phase, context, plan.successor.acceptance));
      if (remoteOid !== plan.successor.expectedRemoteOid || remoteOid === pin.head) fail('concurrent');
      if (typed) await checkBase();
      const state = completeFence(phase, context);
      if (typed) {
        const ended = clock();
        if (!Number.isSafeInteger(started) || !Number.isSafeInteger(ended) || ended < started) fail('receipt');
        slowestCheck = Math.max(slowestCheck, ended - started);
        // Six existing phase checks, then a witnessed Git hook/transport. Fail before spending
        // one-use authority when observed cost cannot fit; never extend any of the clocks.
        const remaining = Math.min(plan.expiresAt, approval.expiresAt, state.expiresAt) - ended;
        if (remaining <= (7 - ++checksCompleted) * slowestCheck || checksCompleted > 6) {
          closeoutTimeRefusal('insufficient-execution-window');
        }
      }
      return { acceptanceIdentity: state.accepted, reviewIdentity: state.reviewIdentity, candidate: state.candidate,
        ...(typed ? { expiresAt: state.expiresAt } : {}) };
    }
    const checked = await precheck('before-guard');
    const recovery = { plan: boundPlan, approval: boundApproval,
      ...(typed ? { clock } : {}),
      verifyCurrent: () => native('verifyCurrentPushTermination', { cwd, operationId: plan.predecessor.operationId, signal: getSignal() }),
      verifyTransferred: input => {
        const proof = native('verifyTransferredPushTermination', { cwd, intentId: input.intentId,
          successorOperationId: input.successorOperationId, signal: getSignal() });
        return { proof, ...(typed ? { acceptanceIdentity: paths.journal.read(input.successorOperationId).acceptanceIdentity } : {}) };
      } };
    safeRecovery = { ...safeRecovery, approvalConsumed: null, recoveryState: 'consumption-uncertain',
      lockState: 'uncertain', cleanupUncertain: true };
    return await pushLifecycle({ pin, expectedRemoteOid: plan.successor.expectedRemoteOid,
      admissionCandidate: checked.candidate, admissionAcceptance: checked.acceptanceIdentity,
      checked, precheck, recovery, ...(typed ? { recoveryWindow: { issuedAt: approval.createdAt,
        expiresAt: Math.min(plan.expiresAt, approval.expiresAt, checked.expiresAt) }, recoveryClock: clock } : {}) });
    } catch (error) {
      if (error && typeof error === 'object' && !error.recovery) error.recovery = safeRecovery;
      throw error;
    }
  }
  return Object.freeze({ recoveryPlan, recoverPush });
}

module.exports = { createSourcePushRecoveryOrchestration };
