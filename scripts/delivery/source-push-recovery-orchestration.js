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

function createSourcePushRecoveryOrchestration({ cwd, moduleRoot, disk, git, gitWithoutLazyFetch, networkGit, remote,
  cancelled, capture, acceptance, closeoutEvidence, pinState, now, fail, getSignal, deps = {}, pushLifecycle,
  verifyRepositoryHook }) {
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
  function exactRemoteOid(output, destination, oidLength) {
    if (output === '') return '0'.repeat(oidLength);
    const separator = output.indexOf('\t');
    if (separator <= 0 || output.indexOf('\t', separator + 1) !== -1 ||
        output.includes('\n') || output.includes('\r')) fail('remote');
    const observed = output.slice(0, separator);
    if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(observed) || observed.length !== oidLength ||
        /^0+$/.test(observed) || output.slice(separator + 1) !== destination) fail('remote');
    return observed;
  }
  function assertPushAncestry(observedOld, pinnedHead) {
    const runLocalGit = gitWithoutLazyFetch || git;
    let objectType;
    try { objectType = runLocalGit(['cat-file', '-t', observedOld]); }
    catch (_) { fail('head'); }
    if (objectType !== 'commit') fail('head');
    try { runLocalGit(['merge-base', '--is-ancestor', observedOld, pinnedHead]); }
    catch (error) { fail(error?.status === 1 ? 'head' : 'local-state'); }
  }
  function assertSafeRemoteOid(observedOid, pin, typed, conflictCategory = 'push') {
    const zero = '0'.repeat(pin.head.length);
    if (observedOid === pin.head) fail(conflictCategory);
    if (typed && observedOid !== zero) fail(conflictCategory);
    if (observedOid !== zero) assertPushAncestry(observedOid, pin.head);
  }
  async function currentRemoteRef(pin, branch, fence = () => {}) {
    if (typeof networkGit === 'function') {
      const destination = `refs/heads/${branch}`;
      let output;
      try { output = await networkGit(['ls-remote', '--refs', 'origin', destination]); }
      catch (_) { fail('remote'); }
      fence();
      if (typeof output !== 'string') fail('remote');
      return exactRemoteOid(output, destination, pin.head.length);
    }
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
  function resolveOperationId(pin, explicitOperationId, paths) {
    if (explicitOperationId !== undefined) {
      if (!ID.test(explicitOperationId || '')) fail('argument');
      return explicitOperationId;
    }
    if (typeof paths.journal?.inspectScopeCurrentPush !== 'function') fail('local-state');
    let current;
    try { current = paths.journal.inspectScopeCurrentPush(pin); }
    catch (_) { fail('local-state'); }
    if (!current || !ID.test(current.operation?.operationId || '')) fail('local-state');
    return current.operation.operationId;
  }
  function findRecoverablePushOperationId(pin, adminEvidence) {
    if (deps.stateDir) return null;
    let common;
    try { common = path.resolve(git(['rev-parse', '--path-format=absolute', '--git-common-dir'])); }
    catch (_) { return null; }
    const scopeId = crypto.createHash('sha256').update(JSON.stringify([pin.repo.toLowerCase(), pin.base])).digest('hex');
    try { disk.lstatSync(path.join(common, 'delivery-source-v1', `${scopeId}.lock`)); }
    catch (_) { return null; }
    let paths;
    try { paths = storage(); }
    catch (_) { return null; }
    if (typeof paths.journal?.inspectScopeCurrentPush !== 'function') return null;
    let predecessor;
    try { predecessor = paths.journal.inspectScopeCurrentPush(pin); }
    catch (_) { return null; }
    if (!predecessor || predecessor.operation.pin.repo.toLowerCase() !== pin.repo.toLowerCase() ||
        predecessor.operation.pin.base !== pin.base || predecessor.operation.pin.branch === pin.branch) return null;
    if (adminEvidence !== undefined) {
      try { policy.assertCloseoutAcceptance(predecessor.operation.acceptanceIdentity); }
      catch (_) { return null; }
    }
    return predecessor.operation.operationId;
  }
  function readPinAndReviewInputs(store, { pin, pinPath, pinInput, localReviewPath, localReviewInput }) {
    const inputs = require('./cli-inputs');
    let pinBound = null, resolvedPin;
    if (pinPath) {
      pinBound = store.readPrivateRecoveryInput(pinPath, 'review');
      assertBound(store, pinBound, 'review', pinInput);
      try { resolvedPin = inputs.pin(pinBound.value); } catch (_) { fail('argument'); }
    } else if (pin) {
      try { resolvedPin = inputs.pin(pin); } catch (_) { fail('argument'); }
    } else fail('argument');
    let descriptorBound = null, descriptor = null;
    if (localReviewPath || localReviewInput) {
      if (!localReviewPath || !localReviewInput) fail('argument');
      descriptorBound = store.readPrivateRecoveryInput(localReviewPath, 'review');
      assertBound(store, descriptorBound, 'review', localReviewInput);
      try { descriptor = inputs.localReview(descriptorBound.value); } catch (_) { fail('argument'); }
    }
    return { pin: resolvedPin, pinBound, descriptor, descriptorBound };
  }

  async function assemblePlan({ operationId, pin, pinBound, pinInput, descriptor, descriptorBound, localReviewInput,
    adminEvidence, selectionMode, paths, clock }) {
    const typed = adminEvidence !== undefined;
    if (typed && (typeof adminEvidence !== 'string' || !EVIDENCE_ID.test(adminEvidence))) fail('argument');
    const selection = typed ? { mode: selectionMode, evidenceId: adminEvidence, clock } : undefined;
    if (typed) requireLocalObjects();
    const resolvedOperationId = resolveOperationId(pin, operationId, paths);
    const initialNative = readPredecessor(resolvedOperationId, typed);
    const predecessor = paths.journal.inspectCurrentPush(resolvedOperationId);
    if (!same(predecessor, initialNative.predecessor) || predecessor.journal.common.path !== paths.common ||
        predecessor.journal.store.path !== paths.storeDir) fail('local-state');
    if (typed) {
      try { policy.assertCloseoutAcceptance(predecessor.operation.acceptanceIdentity); }
      catch (_) { fail('receipt'); }
    }
    if (pin.base !== 'master' || pin.branch === pin.base || pin.repo.toLowerCase() !== predecessor.operation.pin.repo.toLowerCase() ||
        pin.base !== predecessor.operation.pin.base || pin.branch === predecessor.operation.pin.branch) fail('argument');
    const store = paths.recoveryStore;
    const preparationStarted = typed ? clock() : null;
    const { candidate, accepted } = currentCandidate(pin, undefined, selection);
    let boundArtifact = null;
    if (descriptor) {
      boundArtifact = store.readPrivateRecoveryInput(descriptor.artifactPath, 'review');
      if (boundArtifact.file.sha256 !== descriptor.artifactSha256) fail('review');
    }
    const checkLocal = currentOperator => {
      assertRoot(); cancelled();
      if (pinBound) assertBound(store, pinBound, 'review', pinInput);
      if (descriptorBound) assertBound(store, descriptorBound, 'review', localReviewInput);
      if (boundArtifact) assertBound(store, boundArtifact, 'review', boundArtifact.file);
      if (typed) {
        assertLocalPin(pin);
        if (git(['rev-parse', '--verify', 'origin/master^{commit}']) !== pin.baseOid) fail('base');
      } else currentCandidate(pin, accepted);
      if (descriptor && currentOperator) validateReview(pin, accepted, boundArtifact, descriptor, currentOperator);
      if (!same(readPredecessor(resolvedOperationId, typed), initialNative)) fail('local-state');
    };
    let operatorIdentity = null;
    if (descriptor) {
      operatorIdentity = await ownerIdentity(pin, checkLocal);
      validateReview(pin, accepted, boundArtifact, descriptor, operatorIdentity);
    }
    const remoteBase = await pinState(pin);
    checkLocal(operatorIdentity);
    if (!same(pin, remoteBase)) fail('base');
    const expectedRemoteOid = await currentRemoteRef(pin, pin.branch, () => checkLocal(operatorIdentity));
    assertSafeRemoteOid(expectedRemoteOid, pin, typed, 'push');
    const finalBase = await remote({ endpoint: `repos/${pin.repo}/git/ref/heads/${encodeURIComponent(pin.base)}` });
    checkLocal(operatorIdentity);
    if (finalBase?.object?.sha !== pin.baseOid) fail('base');
    if (descriptor) {
      const finalOwner = await ownerIdentity(pin, checkLocal);
      if (finalOwner !== operatorIdentity) fail('review');
    }
    const finalRemoteOid = await currentRemoteRef(pin, pin.branch, () => checkLocal(operatorIdentity));
    if (finalRemoteOid !== expectedRemoteOid) fail('concurrent');
    assertSafeRemoteOid(finalRemoteOid, pin, typed, 'push');
    if (typed) {
      const finalDefault = await remote({ endpoint: `repos/${pin.repo}/git/ref/heads/${encodeURIComponent(pin.base)}` });
      if (finalDefault?.object?.sha !== pin.baseOid) fail('base');
    }
    const finalNative = readPredecessor(resolvedOperationId, typed);
    if (!same(finalNative.predecessor.predecessor, initialNative.predecessor.predecessor) ||
        !same(finalNative.predecessor.journal, initialNative.predecessor.journal) ||
        !same(finalNative.proof, initialNative.proof)) fail('local-state');
    checkLocal(operatorIdentity);
    const finalState = currentCandidate(pin, accepted, selection);
    if (typed) checkLocal(operatorIdentity);
    if (!sameCandidate(finalState.candidate, candidate)) fail('receipt');
    const review = descriptor ? validateReview(pin, accepted, boundArtifact, descriptor, operatorIdentity) : null;
    const implementationInput = { head: finalState.candidate.head, tree: finalState.candidate.candidateTree,
      sourceDigest: finalState.candidate.sourceDigest, policyDigest: finalState.candidate.policyDigest };
    const implementation = { checkout: store.directoryMetadata(cwd),
      gitDir: store.directoryMetadata(path.resolve(git(['rev-parse', '--absolute-git-dir']))), ...implementationInput,
      sha256: domainHash('source-push-recovery-implementation-v1', implementationInput) };
    const createdAt = clock();
    if (!Number.isSafeInteger(createdAt) || createdAt < 0) fail('local-state');
    const expiresAt = typed ? finalState.expiresAt : null;
    if (typed && (createdAt < preparationStarted || !Number.isSafeInteger(expiresAt) ||
        expiresAt <= createdAt || expiresAt - createdAt <= 7 * MIN_PHASE_MS)) {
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
    return { plan, planBytes: canonicalBytes(plan), candidate: finalState.candidate, boundArtifact };
  }

  async function recoveryPlan({ operationId, pinPath, pinInput, localReviewPath, localReviewInput, output, adminEvidence } = {}) {
    assertRoot(); cancelled();
    const typed = adminEvidence !== undefined;
    if (!ID.test(operationId || '') || !pinPath || !output || deps.stateDir ||
        typed && (typeof adminEvidence !== 'string' || !EVIDENCE_ID.test(adminEvidence))) fail('argument');
    const clock = typed ? monotonicWallClock(now) : now;
    const paths = storage(), store = paths.recoveryStore;
    const { pin, pinBound, descriptor, descriptorBound } = readPinAndReviewInputs(store,
      { pinPath, pinInput, localReviewPath, localReviewInput });
    const assembled = await assemblePlan({ operationId, pin, pinBound, pinInput, descriptor, descriptorBound,
      localReviewInput, adminEvidence, selectionMode: 'plan', paths, clock });
    const toolRoot = validatedToolRoot(assembled.candidate, store);
    writePlan(output, assembled.planBytes, [cwd, paths.common, paths.registry, paths.storeDir,
      path.join(paths.common, 'delivery-supervision-v1'), toolRoot,
      assembled.candidate.execution?.node ? path.dirname(assembled.candidate.execution.node) : undefined]);
    return { ok: true, planId: assembled.plan.planId, intentId: assembled.plan.intentId,
      expiresAt: assembled.plan.expiresAt, authority: false, approvalRequired: false, journalReadOnly: true };
  }

  async function executeRecovery({ boundPlan, planInput, boundApproval, approvalInput, plan, approval,
    pinBound, pinInput, descriptorBound, localReviewInput, boundArtifact, paths, clock, updateSafeRecovery }) {
    const store = paths.recoveryStore;
    const typed = policy.isCloseoutRecoveryPlan(plan);
    const autonomous = approval === null;
    const hasReview = plan.successor.review !== null;
    const selection = typed ? { mode: 'execute', evidenceId: plan.successor.acceptance.receiptId, clock } : undefined;
    const planFileSha256 = crypto.createHash('sha256').update(boundPlan.bytes).digest('hex');
    let checksCompleted = 0, slowestCheck = MIN_PHASE_MS;
    updateSafeRecovery({ mode: autonomous ? 'autonomous' : 'approved', intentId: plan.intentId,
      planId: plan.planId, predecessorId: plan.predecessor.operationId });
    if (paths.common !== plan.journal.common.path || paths.registry !== plan.journal.registry.path || paths.storeDir !== plan.journal.store.path ||
        (boundPlan.file !== null && boundPlan.file.sha256 !== planFileSha256) ||
        (!autonomous && boundApproval.file.sha256 !== crypto.createHash('sha256').update(boundApproval.bytes).digest('hex'))) fail('local-state');
    let artifact = boundArtifact || null;
    if (hasReview && !artifact) {
      artifact = store.readPrivateRecoveryInput(plan.successor.review.descriptor.artifactPath, 'review');
      if (!same(artifact.file, plan.successor.review.file)) fail('review');
    }
    const pin = plan.successor.pin, descriptor = hasReview ? plan.successor.review.descriptor : null;
    function checkInputs() {
      if (boundPlan.file !== null) assertBound(store, boundPlan, 'plan', planInput);
      else store.assertBoundPrivateFile(boundPlan, { kind: 'plan' });
      if (boundApproval) assertBound(store, boundApproval, 'approval', approvalInput);
      if (pinBound) assertBound(store, pinBound, 'review', pinInput);
      if (descriptorBound) assertBound(store, descriptorBound, 'review', localReviewInput);
      if (artifact) assertBound(store, artifact, 'review', plan.successor.review.file);
    }
    function checkAuthority(checkedAt, bootId) {
      if (autonomous) {
        if (typed && checkedAt >= plan.expiresAt) closeoutTimeRefusal('evidence-expired');
        policy.validatePlanTiming(plan, { planFileSha256, now: checkedAt, bootId });
        return;
      }
      if (typed && approval.expiresAt !== null && checkedAt >= approval.expiresAt) closeoutTimeRefusal('approval-expired');
      if (typed && checkedAt >= plan.expiresAt) closeoutTimeRefusal('evidence-expired');
      policy.validateApproval(approval, { plan, planFileSha256, now: checkedAt, bootId });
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
      if (hasReview) {
        const actualReview = validateReview(pin, accepted, artifact, descriptor,
          plan.successor.review.operatorIdentity, plan.successor.review);
        if (!same(actualReview, plan.successor.review)) fail('review');
      }
      checkAuthority(clock(), proof.bootId);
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
      if (hasReview) {
        const operator = await ownerIdentity(pin, () => localFence(phase, context, plan.successor.acceptance));
        if (operator !== plan.successor.review.operatorIdentity) fail('review');
        localFence(phase, context, plan.successor.acceptance);
      }
      const checkBase = async () => {
        const base = await remote({ endpoint: `repos/${pin.repo}/git/ref/heads/${encodeURIComponent(pin.base)}` });
        localFence(phase, context, plan.successor.acceptance);
        if (base?.object?.sha !== pin.baseOid) fail('base');
      };
      if (!typed) await checkBase();
      const remoteOid = await currentRemoteRef(pin, pin.branch, () => localFence(phase, context, plan.successor.acceptance));
      if (remoteOid !== plan.successor.expectedRemoteOid || remoteOid === pin.head) fail('concurrent');
      assertSafeRemoteOid(remoteOid, pin, typed, 'concurrent');
      if (typed) await checkBase();
      const state = completeFence(phase, context);
      if (typed) {
        const ended = clock();
        if (!Number.isSafeInteger(started) || !Number.isSafeInteger(ended) || ended < started) fail('receipt');
        slowestCheck = Math.max(slowestCheck, ended - started);
        const upperBound = approval && approval.expiresAt !== null
          ? Math.min(plan.expiresAt, approval.expiresAt, state.expiresAt)
          : Math.min(plan.expiresAt, state.expiresAt);
        const remaining = upperBound - ended;
        if (remaining <= (7 - ++checksCompleted) * slowestCheck || checksCompleted > 6) {
          closeoutTimeRefusal('insufficient-execution-window');
        }
      }
      return { acceptanceIdentity: state.accepted, reviewIdentity: state.reviewIdentity, candidate: state.candidate,
        ...(typed ? { expiresAt: state.expiresAt } : {}) };
    }
    const checked = await precheck('before-guard');
    const recovery = { plan: boundPlan, ...(boundApproval ? { approval: boundApproval } : {}),
      ...(typed ? { clock } : {}),
      verifyCurrent: () => native('verifyCurrentPushTermination', { cwd, operationId: plan.predecessor.operationId, signal: getSignal() }),
      verifyTransferred: input => {
        const proof = native('verifyTransferredPushTermination', { cwd, intentId: input.intentId,
          successorOperationId: input.successorOperationId, signal: getSignal() });
        return { proof, ...(typed ? { acceptanceIdentity: paths.journal.read(input.successorOperationId).acceptanceIdentity } : {}) };
      } };
    updateSafeRecovery({ approvalConsumed: null, recoveryState: 'consumption-uncertain',
      lockState: 'uncertain', cleanupUncertain: true });
    const recoveryWindow = typed ? {
      issuedAt: approval ? approval.createdAt : plan.createdAt,
      expiresAt: approval && approval.expiresAt !== null
        ? Math.min(plan.expiresAt, approval.expiresAt, checked.expiresAt)
        : Math.min(plan.expiresAt, checked.expiresAt)
    } : undefined;
    return await pushLifecycle({ pin, expectedRemoteOid: plan.successor.expectedRemoteOid,
      admissionCandidate: checked.candidate, admissionAcceptance: checked.acceptanceIdentity,
      checked, precheck, recovery, ...(typed ? { recoveryWindow, recoveryClock: clock } : {}) });
  }

  async function recoverPush(options = {}) {
    const { planPath, planInput, approvalPath, approvalInput, pin, pinPath, pinInput,
      operationId, localReviewPath, localReviewInput, adminEvidence } = options;
    const hasApproval = Boolean(approvalPath || approvalInput);
    let safeRecovery = { mode: hasApproval ? 'approved' : 'autonomous', intentId: null, planId: null,
      predecessorId: operationId && ID.test(operationId) ? operationId : null, successorId: null,
      approvalConsumed: false, recoveryState: 'not-started', lockState: 'unverified', cleanupUncertain: false };
    const updateSafeRecovery = patch => { safeRecovery = { ...safeRecovery, ...patch }; };
    try {
      assertRoot(); cancelled();
      if (deps.stateDir) fail('argument');
      const planMode = Boolean(planPath || planInput);
      const directMode = Boolean(pinPath || pinInput || pin);
      if (planMode === directMode) fail('argument');
      const paths = storage(), store = paths.recoveryStore;
      if (planMode) {
        if (!planPath || !planInput || operationId !== undefined || localReviewPath || localReviewInput || adminEvidence !== undefined) {
          fail('argument');
        }
        if (Boolean(approvalPath) !== Boolean(approvalInput)) fail('argument');
        const boundPlan = store.readPrivateRecoveryInput(planPath, 'plan');
        assertBound(store, boundPlan, 'plan', planInput);
        const plan = policy.parsePlan(boundPlan.bytes);
        let boundApproval = null, approval = null;
        if (approvalPath) {
          boundApproval = store.readPrivateRecoveryInput(approvalPath, 'approval');
          assertBound(store, boundApproval, 'approval', approvalInput);
          approval = policy.parseApproval(boundApproval.bytes);
        }
        const clock = policy.isCloseoutRecoveryPlan(plan) ? monotonicWallClock(now) : now;
        return await executeRecovery({ boundPlan, planInput, boundApproval, approvalInput, plan, approval,
          paths, clock, updateSafeRecovery });
      }
      if (hasApproval) fail('argument');
      const typed = adminEvidence !== undefined;
      const clock = typed ? monotonicWallClock(now) : now;
      const { pin: resolvedPin, pinBound, descriptor, descriptorBound } = readPinAndReviewInputs(store,
        { pin, pinPath, pinInput, localReviewPath, localReviewInput });
      const assembled = await assemblePlan({ operationId, pin: resolvedPin, pinBound, pinInput, descriptor, descriptorBound,
        localReviewInput, adminEvidence, selectionMode: 'execute', paths, clock });
      const boundPlan = store.bindAutonomousRecoveryPlan(assembled.planBytes);
      return await executeRecovery({ boundPlan, boundApproval: null, plan: assembled.plan, approval: null,
        pinBound, pinInput, descriptorBound, localReviewInput, boundArtifact: assembled.boundArtifact,
        paths, clock, updateSafeRecovery });
    } catch (error) {
      if (error && typeof error === 'object' && !error.recovery) error.recovery = safeRecovery;
      throw error;
    }
  }

  return Object.freeze({ recoveryPlan, recoverPush, findRecoverablePushOperationId });
}

module.exports = { createSourcePushRecoveryOrchestration };
