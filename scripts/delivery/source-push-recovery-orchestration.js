'use strict';

const crypto = require('crypto');
const path = require('path');
const { createSourceJournal } = require('./source-journal');
const { createSourcePushRecoveryStore } = require('./source-push-recovery-store');
const policy = require('./source-push-recovery-policy');
const { canonicalBytes, domainHash } = require('./source-push-recovery-codec');
const { verifyLocalReview } = require('./source-local-review');
const { fsyncDirectory } = require('../../lib/atomic-write');

const ID = /^[a-f0-9]{32}$/;
const PHASES = new Set(['before-guard', 'under-guard', 'before-intent']);
const PLAN_TTL_MS = 900000;

function createSourcePushRecoveryOrchestration({ cwd, moduleRoot, disk, git, remote, cancelled, capture,
  acceptance, pinState, now, fail, getSignal, deps = {}, pushLifecycle, verifyRepositoryHook }) {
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
  function currentCandidate(pin, expected) {
    const candidate = capture();
    const accepted = fullAcceptance(candidate);
    if (candidate.head !== pin.head || candidate.candidateTree !== pin.tree || candidate.comparisonBase !== pin.baseOid ||
        (expected && !same(accepted, expected)) || git(['rev-parse', '--verify', 'HEAD^{commit}']) !== pin.head ||
        git(['rev-parse', '--verify', 'HEAD^{tree}']) !== pin.tree || git(['symbolic-ref', '--short', 'HEAD']) !== pin.branch) fail('receipt');
    return { candidate, accepted };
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

  async function recoveryPlan({ operationId, pinPath, pinInput, localReviewPath, localReviewInput, output } = {}) {
    assertRoot(); cancelled();
    if (!ID.test(operationId || '') || !pinPath || !localReviewPath || !output || deps.stateDir) fail('argument');
    const paths = storage();
    const predecessor = paths.journal.inspectCurrentPush(operationId);
    const initialNative = checkPredecessor(operationId);
    if (!same(predecessor, initialNative.predecessor) || predecessor.journal.common.path !== paths.common ||
        predecessor.journal.store.path !== paths.storeDir) fail('local-state');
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
    const { candidate, accepted } = currentCandidate(pin);
    const boundArtifact = store.readPrivateRecoveryInput(descriptor.artifactPath, 'review');
    if (boundArtifact.file.sha256 !== descriptor.artifactSha256) fail('review');
    const checkLocal = currentOperator => {
      assertRoot(); cancelled();
      assertBound(store, pinBound, 'review', pinInput);
      assertBound(store, descriptorBound, 'review', localReviewInput);
      assertBound(store, boundArtifact, 'review', boundArtifact.file);
      currentCandidate(pin, accepted);
      if (currentOperator) validateReview(pin, accepted, boundArtifact, descriptor, currentOperator);
      if (!same(checkPredecessor(operationId), initialNative)) fail('local-state');
    };
    const operatorIdentity = await ownerIdentity(pin, checkLocal);
    validateReview(pin, accepted, boundArtifact, descriptor, operatorIdentity);
    const remoteBase = await pinState(pin);
    checkLocal(operatorIdentity);
    if (!same(pin, remoteBase)) fail('base');
    const expectedRemoteOid = await currentRemoteRef(pin, pin.branch, () => checkLocal(operatorIdentity));
    if (expectedRemoteOid === pin.head) fail('push');
    const finalBase = await remote({ endpoint: `repos/${pin.repo}/git/ref/heads/${encodeURIComponent(pin.base)}` });
    checkLocal(operatorIdentity);
    if (finalBase?.object?.sha !== pin.baseOid) fail('base');
    const finalOwner = await ownerIdentity(pin, checkLocal);
    if (finalOwner !== operatorIdentity) fail('review');
    const finalRemoteOid = await currentRemoteRef(pin, pin.branch, () => checkLocal(operatorIdentity));
    if (finalRemoteOid !== expectedRemoteOid) fail('concurrent');
    const finalNative = checkPredecessor(operationId);
    if (!same(finalNative.predecessor.predecessor, initialNative.predecessor.predecessor) ||
        !same(finalNative.predecessor.journal, initialNative.predecessor.journal) ||
        !same(finalNative.proof, initialNative.proof)) fail('local-state');
    checkLocal(operatorIdentity);
    const finalState = currentCandidate(pin, accepted);
    if (!sameCandidate(finalState.candidate, candidate)) fail('receipt');
    const review = validateReview(pin, accepted, boundArtifact, descriptor, finalOwner);
    const implementationInput = { head: finalState.candidate.head, tree: finalState.candidate.candidateTree,
      sourceDigest: finalState.candidate.sourceDigest, policyDigest: finalState.candidate.policyDigest };
    const implementation = { checkout: store.directoryMetadata(cwd),
      gitDir: store.directoryMetadata(path.resolve(git(['rev-parse', '--absolute-git-dir']))), ...implementationInput,
      sha256: domainHash('source-push-recovery-implementation-v1', implementationInput) };
    const createdAt = now();
    if (!Number.isSafeInteger(createdAt) || createdAt < 0) fail('local-state');
    const fields = { version: 1, kind: 'source-push-recovery-plan', scope: 'terminated-ambiguous-push-successor-v1',
      intentId: crypto.randomBytes(16).toString('hex'), createdAt, expiresAt: createdAt + PLAN_TTL_MS,
      bootId: finalNative.proof.bootId, journal: predecessor.journal, predecessor: predecessor.predecessor,
      nativeProof: finalNative.proof, successor: { kind: 'push', pin, destinationRef: `refs/heads/${pin.branch}`,
        expectedRemoteOid, acceptance: accepted, review }, implementation,
      bootstrap: { unmerged: bootstrapState(pin), publicationHead: pin.head }, releasePolicy: 'verified-successor-only' };
    const plan = policy.parsePlan(canonicalBytes({ ...fields, planId: domainHash('source-push-recovery-plan-v1', fields) }));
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
      const current = checkPredecessor(plan.predecessor.operationId);
      if (!same(current.predecessor.predecessor, plan.predecessor) ||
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
      policy.validateApproval(approval, { plan, planFileSha256: boundPlan.file.sha256, now: now(), bootId: proof.bootId });
      return { proof, reviewIdentity: policy.reviewIdentity(plan.successor.review) };
    }
    function completeFence(phase, context) {
      cancelled();
      const state = currentCandidate(pin, plan.successor.acceptance);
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
      localFence(phase, context, plan.successor.acceptance);
      const observedPin = await pinState(pin);
      localFence(phase, context, plan.successor.acceptance);
      if (!same(pin, observedPin)) fail('base');
      const operator = await ownerIdentity(pin, () => localFence(phase, context, plan.successor.acceptance));
      if (operator !== plan.successor.review.operatorIdentity) fail('review');
      localFence(phase, context, plan.successor.acceptance);
      const base = await remote({ endpoint: `repos/${pin.repo}/git/ref/heads/${encodeURIComponent(pin.base)}` });
      localFence(phase, context, plan.successor.acceptance);
      if (base?.object?.sha !== pin.baseOid) fail('base');
      const remoteOid = await currentRemoteRef(pin, pin.branch, () => localFence(phase, context, plan.successor.acceptance));
      if (remoteOid !== plan.successor.expectedRemoteOid || remoteOid === pin.head) fail('concurrent');
      const state = completeFence(phase, context);
      return { acceptanceIdentity: state.accepted, reviewIdentity: state.reviewIdentity, candidate: state.candidate };
    }
    const checked = await precheck('before-guard');
    const recovery = { plan: boundPlan, approval: boundApproval,
      verifyCurrent: () => native('verifyCurrentPushTermination', { cwd, operationId: plan.predecessor.operationId, signal: getSignal() }),
      verifyTransferred: input => ({ proof: native('verifyTransferredPushTermination', { cwd, intentId: input.intentId,
        successorOperationId: input.successorOperationId, signal: getSignal() }) }) };
    safeRecovery = { ...safeRecovery, approvalConsumed: null, recoveryState: 'consumption-uncertain',
      lockState: 'uncertain', cleanupUncertain: true };
    return await pushLifecycle({ pin, expectedRemoteOid: plan.successor.expectedRemoteOid,
      admissionCandidate: checked.candidate, admissionAcceptance: checked.acceptanceIdentity,
      checked, precheck, recovery });
    } catch (error) {
      if (error && typeof error === 'object' && !error.recovery) error.recovery = safeRecovery;
      throw error;
    }
  }
  return Object.freeze({ recoveryPlan, recoverPush });
}

module.exports = { createSourcePushRecoveryOrchestration };
