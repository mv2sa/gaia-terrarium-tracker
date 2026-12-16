'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const { captureCandidate, observeCommittedCandidate } = require('../local-ci/candidate-inputs');
const { ensureFullGate } = require('../local-ci/full-gate');
const { receiptStore, readOnlyReceiptStore, reusableReceipt, bootId } = require('../local-ci/gate-receipt');
const { ALL_STAGE_COMMANDS, commandIdentity } = require('../local-ci/command-manifest');
const { fail, failure } = require('./source-errors');
const { oid, slug, repository, ref, same, reviewSatisfied, changesRequested, checksSatisfied } = require('./source-state');
const { POLICY, verifyLocalReview, localPolicyAllowed } = require('./source-local-review');
const { standingAcknowledgment } = require('./source-standing-policy');
const { resolveGithubCli } = require('./source-tools');
const { createSourceCommand, sourceEnvironment } = require('./source-command');
const { createSourceLifecycle } = require('./source-lifecycle');
const { exactMergeIdentity } = require('./source-reconcile');
const {
  verifyInstalledRepositoryHook,
  preparePrivateHook,
  verifyHookWitness,
  recoveryTimeCurrent
} = require('./source-hook');
const { normalizeReviewAssertions, reviewAssertionsToEnv } = require('./review-assertions');
const { normalizePrTitle, validatePrIssueDisposition } = require('./pr-input-policy');
const { createSourceAcceptance, checkCloseoutRecoveryEvidence, PROJECT_CLOSEOUT_V2_CLASS } = require('./source-acceptance');
const { RELEASE_RESERVATION_V2_CLASS } = require('./admin-change-policy');
const { attachHookStage } = require('./source-failure-diagnostic');
const { readHookFailureDiagnostic } = require('./source-hook');

/**
 * Async source-only workflow; never publishes releases or deploys.
 * Programmatic test seams: cwd, fsImpl, execFileSyncImpl, env, now, bootIdImpl,
 * captureCandidateImpl, ensureFullGateImpl, runPrePushImpl, receiptStoreImpl,
 * reusableReceiptImpl, resolveGithubCliImpl, remote({endpoint,method?,fields?})->parsed GitHub REST JSON.
 * Network commands use commandImpl.git(argv) / gh(argv,{input?})->Promise<string>, otherwise createSourceCommand;
 * execFileSyncImpl remains LOCAL-only. createSourceJournalImpl must honor its operationId option.
 * stateDir/signal/control/requestId bind journaling and supervision. onOperationBinding receives
 * {cwd,stateDir,operationId,owner,requestId,signal,control} before intent. Otherwise the current
 * authenticated supervision context must acknowledge bindOperation(operationId) or effects refuse.
 * afterOperationId invokes beginAfter; verifyTerminationImpl({cwd,stateDir,operation,signal}) must
 * freshly return the journal's strict termination evidence (default: verifySourceTermination).
 * status/reconcile are non-creating diagnostics, independent of candidate or current acceptance.
 * inspect({base='master',repo?}) is read-only: {ok,pin,acceptance,protection}.
 * validate({force=false,signal?}) awaits coordinator AND checks receipt; permits
 * staged uncommitted candidates: {ok,acceptance,reused}.
 * push({pin}) pushes exact head on origin after existing outgoing-context acceptance.
 * pr({pin,title,body}) creates or returns exact existing PR: {ok,number,created,pin}.
 * merge({pin,number,operatorAcknowledgment?,reviewPolicy?,localReview?}) squash
 * merges with expected-head CAS. reviewPolicy:'local-independent-v1' explicitly
 * selects operator-attested retained artifact review (schema in source-local-review).
 * This is not cryptographic authentication. It never waives configured remote
 * approval/CODEOWNERS/check requirements or active CHANGES_REQUESTED reviews.
 * pin is inspect's exact {repo,head,tree,branch,base,baseOid}.
 * Only master is supported: candidate and receipt comparisonBase must both equal
 * the pinned live remote base before push, PR creation, or merge.
 * Without server enforcement require explicit owner assertion:
 * {repo,head,tree,base,baseOid,owner,acknowledged:true,requiredChecks:[context|{context,app_id}]}.
 * Owner identity/admin permissions are checked; acknowledgment alone NEVER replaces
 * independent review. [] asserts no required contexts,
 * not successful unknown checks. Return enforcement:'operator-only' honestly.
 * Merge returns mergedCommit/mergedTree and releaseHandoffBlocked; base movement,
 * wrong result tree or post-merge uncertainty blocks handoff. All results are {ok,...};
 * error categories are fixed and never include child errors or private paths.
 */
function createSourceDelivery(deps = {}) {
  const cwd = path.resolve(deps.cwd || process.cwd());
  const disk = deps.fsImpl || fs;
  const exec = deps.execFileSyncImpl || execFileSync;
  const inputEnv = deps.env || process.env;
  let assertions;
  try {
    const rawAssertions = deps.reviewAssertions !== undefined
      ? deps.reviewAssertions
      : (deps.designReviewed !== undefined || deps.designAssertion !== undefined
        ? { designReviewed: deps.designAssertion ?? deps.designReviewed }
        : undefined);
    assertions = normalizeReviewAssertions(rawAssertions, inputEnv);
  } catch (err) {
    err.sourceCategory = 'argument';
    throw err;
  }
  const captureEnv = reviewAssertionsToEnv(assertions);
  const designReviewed = assertions?.designReviewed === true;
  const env = sourceEnvironment({ home: inputEnv.HOME, control: deps.control, designReviewed });
  let signal = deps.signal;
  const cancelled = () => { if (signal?.aborted) fail('local-state'); };
  const run = (binary, args, options = {}) => { cancelled(); return String(exec(binary, args, { cwd, env, encoding: 'utf8',
    stdio: ['pipe', 'pipe', 'pipe'], shell: false, timeout: 30000, maxBuffer: 16 * 1024 * 1024, ...options })).trim(); };
  const git = args => run('/usr/bin/git', args);
  const gitWithoutLazyFetch = args => run('/usr/bin/git', args, { env: { ...env, GIT_NO_LAZY_FETCH: '1' } });
  const command = () => deps.commandImpl || createSourceCommand({ cwd, home: inputEnv.HOME, signal,
    control: deps.control, designReviewed, resolveGithubCliImpl: () => (deps.resolveGithubCliImpl || resolveGithubCli)({ fsImpl: disk }),
    ...(deps.execFileSyncImpl ? { runImpl: async (binary, args) => run(binary, args) } : {}) });
  const networkGit = async args => { cancelled(); return String(await command().git(args)).trim(); };
  const productionRemote = async ({ endpoint, method = 'GET', fields = {} }) => {
    const args = ['api', '--hostname', 'github.com', '--method', method, endpoint];
    const input = method === 'GET' ? undefined : JSON.stringify(fields);
    if (input !== undefined) args.push('--input', '-');
    try { return JSON.parse(await command().gh(args, input === undefined ? undefined : { input })); }
    catch (error) {
      let status;
      try { status = Number(JSON.parse(String(error.stdout)).status); } catch (_) { /* unknown */ }
      const bounded = new Error('Remote unavailable.');
      if ([401, 403, 404, 409, 422].includes(status)) bounded.status = status;
      throw bounded;
    }
  };
  const remote = async request => { cancelled(); return (deps.remote || productionRemote)(request); };
  const readRemote = request => {
    if (request.method && request.method !== 'GET' || request.fields) fail('argument');
    return remote({ endpoint: request.endpoint, method: 'GET' });
  };
  const lifecycle = createSourceLifecycle({ deps, cwd, disk, readRemote, signal: () => signal });
  const capture = () => (deps.captureCandidateImpl || captureCandidate)({ cwd, ...(designReviewed ? { env: captureEnv } : {}) });
  const commands = ALL_STAGE_COMMANDS.map(commandIdentity);
  const now = deps.now || Date.now;
  const acceptanceInputs = {
    cwd, captureCandidate: capture, reusableReceipt: deps.reusableReceiptImpl || reusableReceipt,
    now, bootId: deps.bootIdImpl || bootId, commands, fsImpl: disk, fail,
    verifyAdminAcceptanceImpl: deps.verifyAdminAcceptanceImpl,
    verifyReleaseReservationV2Impl: deps.verifyReleaseReservationV2Impl
  };
  const acceptSource = createSourceAcceptance({ ...acceptanceInputs,
    receiptStore: deps.receiptStoreImpl || receiptStore });
  const acceptRecoverySource = createSourceAcceptance({ ...acceptanceInputs,
    receiptStore: deps.readOnlyReceiptStoreImpl || readOnlyReceiptStore });
  let busy = false;
  function acceptance(candidate, evidenceId, internalContext) { return acceptSource(candidate, evidenceId, internalContext); }
  function recoveryAcceptance(candidate) { return acceptRecoverySource(candidate); }
  async function pinState(options = {}) {
    const base = ref(options.base || 'master');
    if (base !== 'master') fail('base');
    const branch = ref(git(['symbolic-ref', '--short', 'HEAD']));
    git(['check-ref-format', '--branch', base]);
    git(['check-ref-format', '--branch', branch]);
    const repo = repository(git(['remote', 'get-url', 'origin']));
    const pushUrls = git(['remote', 'get-url', '--push', '--all', 'origin']).split('\n');
    if (pushUrls.length !== 1 || repository(pushUrls[0]) !== repo) fail('argument');
    if (options.repo && options.repo !== repo || !slug(repo)) fail('argument');
    const head = git(['rev-parse', '--verify', 'HEAD^{commit}']);
    const tree = git(['rev-parse', '--verify', 'HEAD^{tree}']);
    const data = await remote({ endpoint: `repos/${repo}/git/ref/heads/${encodeURIComponent(base)}` });
    const baseOid = data.object?.sha;
    if (![head, tree, baseOid].every(oid)) fail('local-state');
    return { repo, head, tree, branch, base, baseOid };
  }
  function assertCurrentHead(pin) {
    if (git(['rev-parse', '--verify', 'HEAD^{commit}']) !== pin.head
      || git(['symbolic-ref', '--short', 'HEAD']) !== pin.branch) fail('head');
  }
  function exactRemoteOid(output, destination, oidLength) {
    if (output === '') return null;
    const separator = output.indexOf('\t');
    if (separator <= 0 || output.indexOf('\t', separator + 1) !== -1
      || output.includes('\n') || output.includes('\r')) fail('remote');
    const observed = output.slice(0, separator);
    if (!oid(observed) || observed.length !== oidLength || /^0+$/.test(observed)
      || output.slice(separator + 1) !== destination) fail('remote');
    return observed;
  }
  function assertPushAncestry(observedOld, pinnedHead) {
    let objectType;
    try { objectType = gitWithoutLazyFetch(['cat-file', '-t', observedOld]); }
    catch (_) { fail('head'); }
    if (objectType !== 'commit') fail('head');
    try { gitWithoutLazyFetch(['merge-base', '--is-ancestor', observedOld, pinnedHead]); }
    catch (error) { fail(error?.status === 1 ? 'head' : 'local-state'); }
  }
  function assertPin(pin, candidate, observedPin, evidenceId, internalContext) {
    if (!pin || !slug(pin.repo) || ![pin.head, pin.tree, pin.baseOid].every(oid)) fail('argument');
    if (!candidate || !observedPin) fail('argument');
    same(pin, observedPin);
    assertCurrentHead(pin);
    if (candidate.head !== undefined && candidate.head !== pin.head) fail('head');
    const accepted = acceptance(candidate, evidenceId, internalContext);
    if (accepted.candidateTree !== pin.tree) fail('tree');
    if (accepted.comparisonBase !== pin.baseOid) fail('base');
    return accepted;
  }
  async function observeAcceptedPin(pin, evidenceId, internalContext) {
    const observed = await pinState(pin);
    same(pin, observed); cancelled();
    const candidate = capture();
    // No remote await follows this complete observation. Local identity and
    // receipt verification remain synchronous at the final authorization fence.
    return { candidate, accepted: assertPin(pin, candidate, observed, evidenceId, internalContext) };
  }
  async function operationPrecheck(pin, evidenceId, kind, operationId, mergeContext) {
    const inFlight = { operationId, evidenceId };
    const internalContext = { expectedClass: RELEASE_RESERVATION_V2_CLASS, inFlight, signal };
    const { accepted: acceptanceIdentity } = await observeAcceptedPin(pin, evidenceId,
      mergeContext?.admissionAcceptance?.policy === RELEASE_RESERVATION_V2_CLASS ? internalContext : undefined);
    if (mergeContext?.admissionAcceptance?.policy === RELEASE_RESERVATION_V2_CLASS) {
      await (deps.checkReleaseReservationV2OperationImpl ||
        require('./release-reservation-v2-operation').checkReleaseReservationV2Operation)({
        cwd, evidenceId, pin: kind === 'merge' ? { ...pin, number: mergeContext.number } : pin,
        operationKind: kind, signal, fsImpl: disk, captureCandidateImpl: capture,
        readRemote, commandImpl: command(), now, bootIdImpl: deps.bootIdImpl || bootId,
        gitImpl: (checkout, args) => run('/usr/bin/git', args, { cwd: checkout }), inFlight,
        ...(kind === 'merge' ? { localReview: mergeContext.localReview,
          operatorAcknowledgment: mergeContext.operatorAcknowledgment,
          author: mergeContext.author,
          verifyLocalReviewImpl: deps.verifyLocalReviewImpl, getUidImpl: deps.getUidImpl } : {})
      });
    }
    return { acceptanceIdentity, reviewIdentity: {} };
  }
  function pushLifecycle({ pin, expectedRemoteOid, admissionCandidate, admissionAcceptance, checked,
    precheck, afterOperationId, recovery, recoveryWindow, recoveryClock }) {
    let hookSetup, hookCleanupAttempted = false, hookCleanupFailed = false;
    const cleanupHook = () => {
      if (!hookSetup) return;
      if (hookCleanupAttempted) {
        if (hookCleanupFailed) throw Object.assign(new Error('Private push hook cleanup is uncertain.'), { cleanupUncertain: true });
        return;
      }
      hookCleanupAttempted = true;
      try { hookSetup.cleanup(); }
      catch (_) {
        hookCleanupFailed = true;
        throw Object.assign(new Error('Private push hook cleanup is uncertain.'), { cleanupUncertain: true });
      }
    };
    const remoteRef = `refs/heads/${pin.branch}`;
    return lifecycle.run({ kind: 'push', pin, method: 'PUSH', destination: `${pin.repo}:${remoteRef}`,
      afterOperationId, checked, precheck, ...(recovery ? { recovery, recoveryCleanup: cleanupHook } : {}),
      beforeIntent: ({ operationId, requestIdentity }) => {
        if (admissionAcceptance.policy) {
          if (![PROJECT_CLOSEOUT_V2_CLASS, RELEASE_RESERVATION_V2_CLASS].includes(admissionAcceptance.policy)) fail('receipt');
          // Typed evidence keeps its own witness identity. Independently require native acceptance,
          // including for recovered pushes, before recording any intent.
          acceptance(admissionCandidate);
        }
        hookSetup = (deps.preparePrivateHookImpl || preparePrivateHook)({ cwd, stateDir: deps.stateDir, pin,
          acceptanceIdentity: admissionAcceptance, operationId, requestIdentity, expectedRemoteOid,
          designReviewed, fsImpl: disk, execFileSyncImpl: exec, nodePath: admissionCandidate.execution?.node,
          ...(recoveryWindow ? { recoveryWindow } : {}) });
      },
      effect: async () => {
        try {
          if (recoveryWindow && !recoveryTimeCurrent(recoveryWindow, recoveryClock())) {
            throw Object.assign(new Error('Recovery approval expired before transport.'), {
              sourceCategory: 'receipt', closeoutRecoveryReason: 'execution-retained'
            });
          }
          return await networkGit(['-c', `core.hooksPath=${hookSetup.hooksPath}`, 'push', '--porcelain',
            '--no-force', '--no-mirror', '--no-follow-tags', '--recurse-submodules=no', 'origin', `${pin.head}:${remoteRef}`]);
        } catch (error) {
          try {
            const diagnostic = readHookFailureDiagnostic({ descriptor: hookSetup.descriptor,
              descriptorPath: hookSetup.descriptorPath, fsImpl: disk });
            if (diagnostic) attachHookStage(error, diagnostic.hookStage);
          } catch (_) { /* Invalid or unavailable private diagnostics add no stage evidence. */ }
          cleanupHook();
          throw error;
        }
      },
      postcheck: async () => {
        let verified = false;
        try {
          (deps.verifyHookWitnessImpl || verifyHookWitness)({ witnessPath: hookSetup.witnessPath,
            operationId: hookSetup.descriptor.operationId, requestIdentity: hookSetup.descriptor.requestIdentity,
            pin, acceptanceIdentity: admissionAcceptance, fsImpl: disk, ...(recoveryWindow ? { recoveryWindow } : {}) });
          verified = true;
        } finally { cleanupHook(); }
        if (!verified) fail('push');
        const postOutput = await networkGit(['ls-remote', '--refs', 'origin', remoteRef]);
        if (postOutput.split(/\s+/)[0] !== pin.head) fail('head');
        return { verified: true, result: { ok: true, pushed: true, upToDate: false, mutated: true, pin } };
      } });
  }
  const recoveryOrchestration = require('./source-push-recovery-orchestration').createSourcePushRecoveryOrchestration({
    cwd, moduleRoot: path.resolve(__dirname, '../..'), disk, git, gitWithoutLazyFetch,
    networkGit: (!deps.remote || deps.commandImpl) ? networkGit : undefined,
    remote, cancelled, capture,
    acceptance: recoveryAcceptance, pinState, now, fail, getSignal: () => signal, deps, pushLifecycle,
    closeoutEvidence: (mode, evidenceId, clock) => {
      const captureInputs = mode === 'plan' && !deps.captureCandidateImpl
        ? () => observeCommittedCandidate({ cwd, ...(designReviewed ? { env: captureEnv } : {}) }) : capture;
      let candidate;
      try { candidate = captureInputs(); }
      catch (_) { throw Object.assign(new Error('Current closeout candidate cannot be captured.'), {
        sourceCategory: 'receipt', closeoutRecoveryReason: 'candidate-drift'
      }); }
      return checkCloseoutRecoveryEvidence({ mode, cwd, evidenceId, candidate,
        now: clock, fsImpl: disk, bootIdImpl: deps.bootIdImpl || bootId, captureCandidateImpl: captureInputs, signal });
    },
    verifyRepositoryHook: () => (deps.verifyInstalledRepositoryHookImpl || verifyInstalledRepositoryHook)({
      cwd, fsImpl: disk, execFileSyncImpl: exec, env: inputEnv
    })
  });
  async function protection(pin) {
    let rules, state = 'unknown';
    try {
      rules = await remote({ endpoint: `repos/${pin.repo}/branches/${encodeURIComponent(pin.base)}/protection` });
      if (rules && Object.hasOwn(rules, 'required_status_checks')
        && Object.hasOwn(rules, 'required_pull_request_reviews')) state = 'configured';
    } catch (error) {
      state = error?.status === 403 ? 'unavailable-403' : 'unknown';
    }
    // Rulesets are independent evidence. Missing classic fields must never erase
    // returned requirements, nor prevent querying another applicable policy source.
    const branchRules = await list(`repos/${pin.repo}/rules/branches/${encodeURIComponent(pin.base)}`, { branchPolicy: true });
    if (!branchRules && state === 'configured') state = 'unknown';
    return { state, ...(rules ? { rules } : {}), ...(branchRules ? { branchRules } : {}),
      ...(branchRules === null ? { rulesUnavailable403: true } : {}) };
  }
  async function list(endpoint, { branchPolicy = false } = {}) {
    const result = [];
    for (let page = 1; page <= 20; page++) {
      let entries;
      try {
        const response = await remote({ endpoint: `${endpoint}${endpoint.includes('?') ? '&' : '?'}per_page=100&page=${page}` });
        entries = !branchPolicy && !Array.isArray(response) ? response?.check_runs : response;
        if (!Array.isArray(entries)) fail('remote');
      } catch (error) {
        if (!branchPolicy) throw error;
        if (page > 1) fail('protection');
        return error?.status === 403 ? null : undefined;
      }
      result.push(...entries);
      if (entries.length < 100) return result;
    }
    fail(branchPolicy ? 'protection' : 'remote');
  }
  async function pull(pin, number) {
    if (!Number.isSafeInteger(number) || number <= 0) fail('argument');
    const pr = await remote({ endpoint: `repos/${pin.repo}/pulls/${number}` });
    if (pr.head?.sha !== pin.head || pr.head?.repo?.full_name !== pin.repo || pr.head?.ref !== pin.branch) fail('head');
    if (pr.base?.ref !== pin.base || pr.base?.sha !== pin.baseOid || pr.base?.repo?.full_name !== pin.repo) fail('base');
    if (pr.state !== 'open' || pr.draft) fail('pr');
    return pr;
  }
  const api = {
    status: options => lifecycle.status(options),
    reconcile: options => lifecycle.reconcile(options),
    recoveryPlan: recoveryOrchestration.recoveryPlan,
    recoverPush: recoveryOrchestration.recoverPush,
    async inspect(options = {}) {
      const pin = await pinState(options);
      let accepted;
      try { accepted = acceptance(undefined, options.adminEvidence); }
      catch (error) { if (options.adminEvidence !== undefined) throw error; accepted = { reusable: false }; }
      return { ok: true, pin, acceptance: accepted, protection: await protection(pin) };
    },
    async validate(options = {}) {
      const result = await (deps.ensureFullGateImpl || ensureFullGate)({ cwd,
        force: options.force === true, signal });
      cancelled();
      if (result?.success !== true) fail('receipt');
      const accepted = acceptance();
      if (accepted.candidateTree !== result.candidateTree || accepted.fingerprint !== result.fingerprint
        || accepted.runId !== result.runId) fail('receipt');
      return { ok: true, acceptance: accepted, reused: result.reused === true };
    },
    async push({ pin, adminEvidence, afterOperationId } = {}) {
      if (ref(pin?.base || 'master') !== 'master') fail('base');
      pin = Object.freeze({ ...pin });
      const observedPin = await pinState(pin);
      same(pin, observedPin);
      cancelled();
      const remoteRef = `refs/heads/${pin.branch}`;
      const output = await networkGit(['ls-remote', '--refs', 'origin', remoteRef]);
      cancelled();
      assertCurrentHead(pin);
      const old = exactRemoteOid(output, remoteRef, pin.head.length);
      if (old !== null && old !== pin.head) assertPushAncestry(old, pin.head);
      const admissionCandidate = capture();
      const admissionAcceptance = assertPin(pin, admissionCandidate, observedPin, adminEvidence);
      if (old === pin.head) {
        if (afterOperationId !== undefined) fail('push');
        (deps.verifyInstalledRepositoryHookImpl || verifyInstalledRepositoryHook)({ cwd, fsImpl: disk, execFileSyncImpl: exec, env: inputEnv });
        return { ok: true, pushed: false, upToDate: true, mutated: false, pin };
      }
      (deps.verifyInstalledRepositoryHookImpl || verifyInstalledRepositoryHook)({ cwd, fsImpl: disk, execFileSyncImpl: exec, env: inputEnv });
      if (afterOperationId === undefined && deps.stateDir === undefined &&
          (adminEvidence === undefined || admissionAcceptance.policy === PROJECT_CLOSEOUT_V2_CLASS)) {
        const recoverableOperationId = recoveryOrchestration.findRecoverablePushOperationId(pin, adminEvidence);
        if (recoverableOperationId) {
          return recoveryOrchestration.recoverPush({ operationId: recoverableOperationId, pin, adminEvidence });
        }
      }

      const precheck = async (_phase, { operationId }) => {
        cancelled();
        const currentOutput = await networkGit(['ls-remote', '--refs', 'origin', remoteRef]);
        if (currentOutput !== output) fail('concurrent');
        return operationPrecheck(pin, adminEvidence, 'push', operationId, { admissionAcceptance });
      };
      if (admissionAcceptance.policy === RELEASE_RESERVATION_V2_CLASS && afterOperationId !== undefined) fail('push');
      return pushLifecycle({ pin, expectedRemoteOid: old || '0'.repeat(pin.head.length), admissionCandidate,
        admissionAcceptance, checked: { acceptanceIdentity: admissionAcceptance, reviewIdentity: {} },
        precheck, afterOperationId });
    },
    async pr({ pin, title, body, issueDisposition, adminEvidence, afterOperationId } = {}) {
      if (ref(pin?.base || 'master') !== 'master') fail('base');
      pin = Object.freeze({ ...pin });
      let normalizedTitle;
      try {
        normalizedTitle = normalizePrTitle(title);
      } catch (_) {
        fail('argument');
      }
      if (typeof body !== 'string' || Buffer.byteLength(body) > 1024 * 1024) fail('argument');
      const dispResult = validatePrIssueDisposition({
        body,
        disposition: issueDisposition,
        repository: pin.repo
      });
      if (!dispResult.ok) fail('argument');
      same(pin, await pinState(pin));
      const remoteHead = await remote({ endpoint: `repos/${pin.repo}/git/ref/heads/${encodeURIComponent(pin.branch)}` });
      if (remoteHead.object?.sha !== pin.head) fail('head');
      const query = `repos/${pin.repo}/pulls?state=open&head=${encodeURIComponent(pin.repo.split('/')[0] + ':' + pin.branch)}&base=${encodeURIComponent(pin.base)}`;
      const existing = await list(query);
      if (existing.length > 1) fail('pr');
      if (existing.length) {
        if (afterOperationId !== undefined) fail('pr');
        await pull(pin, existing[0].number);
        return { ok: true, number: existing[0].number, created: false, pin };
      }
      const { accepted: admissionAcceptance } = await observeAcceptedPin(pin, adminEvidence);

      const precheck = async (_phase, { operationId }) => {
        cancelled();
        const currentHead = await remote({ endpoint: `repos/${pin.repo}/git/ref/heads/${encodeURIComponent(pin.branch)}` });
        if (currentHead.object?.sha !== pin.head) fail('head');
        if ((await list(query)).length) fail('concurrent');
        return operationPrecheck(pin, adminEvidence, 'pr', operationId, { admissionAcceptance });
      };
      if (admissionAcceptance.policy === RELEASE_RESERVATION_V2_CLASS && afterOperationId !== undefined) fail('pr');
      return lifecycle.run({ kind: 'pr', pin, title: normalizedTitle, body, method: 'POST', destination: `repos/${pin.repo}/pulls`,
        afterOperationId, checked: { acceptanceIdentity: admissionAcceptance, reviewIdentity: {} }, precheck,
        effect: () => remote({ endpoint: `repos/${pin.repo}/pulls`, method: 'POST',
          fields: { title: normalizedTitle, body, head: pin.branch, base: pin.base } }),
        responseMetadata: result => Number.isSafeInteger(result?.number) && result.number > 0 ? { number: result.number } : {},
        postcheck: async result => {
          if (!Number.isSafeInteger(result?.number) || result.number <= 0) fail('pr');
          const created = await list(query);
          if (created.length !== 1 || created[0].number !== result.number) fail('pr');
          await pull(pin, result.number);
          return { verified: true, evidence: { number: result.number },
            result: { ok: true, number: result.number, created: true, pin } };
        } });
    },
    async merge({ pin, number, operatorAcknowledgment, reviewPolicy, localReview, adminEvidence, afterOperationId } = {}) {
      if (reviewPolicy !== undefined && reviewPolicy !== POLICY) fail('argument');
      if (ref(pin?.base || 'master') !== 'master') fail('base');
      const useLocal = reviewPolicy === POLICY;
      // Snapshot caller-owned bindings before any async remote boundary.
      pin = Object.freeze({ ...pin });
      same(pin, await pinState(pin));
      operatorAcknowledgment = operatorAcknowledgment && Object.freeze({ ...operatorAcknowledgment,
        requiredChecks: operatorAcknowledgment.requiredChecks?.map(check => typeof check === 'object' ? { ...check } : check) });
      localReview = localReview && Object.freeze({ ...localReview });

      async function collectMergePolicy(targetNumber) {
        const pr = await pull(pin, targetNumber);
        const policy = await protection(pin);
        let ack = operatorAcknowledgment;
        let required;
        let count = 1;
        let enforcement = 'server';
        if (policy.rules) {
          count = Math.max(1, policy.rules.required_pull_request_reviews?.required_approving_review_count || 1);
        }
        if (!useLocal && policy.state === 'configured' && policy.rules.required_pull_request_reviews
          && policy.rules.enforce_admins?.enabled === true) {
          const checks = policy.rules.required_status_checks;
          required = checks === null ? [] : checks?.checks || checks?.contexts;
        } else {
          if (!ack && (!useLocal || adminEvidence !== undefined || afterOperationId !== undefined)) fail('protection');
          const user = await remote({ endpoint: 'user' });
          const repo = await remote({ endpoint: `repos/${pin.repo}` });
          if (!ack) ack = standingAcknowledgment({ pin, policy, localReview, repository: repo, user, git, now: now() });
          if (ack.acknowledged !== true || !Array.isArray(ack.requiredChecks)) fail('protection');
          for (const key of ['repo', 'head', 'tree', 'base', 'baseOid']) if (ack[key] !== pin[key]) fail('protection');
          if (ack.owner !== user.login || repo.owner?.login !== user.login || repo.permissions?.admin !== true) fail('protection');
          required = ack.requiredChecks;
          if (policy.rules) {
            const known = policy.rules.required_status_checks;
            if (known !== null && !Array.isArray(known?.checks || known?.contexts)) fail('protection');
            required = required.concat(known?.checks || known?.contexts || []);
            // Operator assertion cannot manufacture CODEOWNERS/team approval evidence.
            if (policy.rules.required_pull_request_reviews?.require_code_owner_reviews) fail('protection');
          }
          enforcement = 'operator-only';
        }
        if (useLocal) localPolicyAllowed(policy, ack, now());
        for (const rule of policy.branchRules || []) {
          if (rule.type === 'required_status_checks') {
            const contexts = rule.parameters?.required_status_checks;
            if (!Array.isArray(contexts)) fail('protection');
            required = required.concat(contexts.map(check => ({ context: check.context, app_id: check.integration_id })));
          }
          if (rule.type === 'pull_request') {
            const minimum = rule.parameters?.required_approving_review_count;
            if (!Number.isSafeInteger(minimum) || minimum < 0) fail('protection');
            count = Math.max(count, minimum);
          }
        }
        const reviews = await list(`repos/${pin.repo}/pulls/${targetNumber}/reviews`);
        if (changesRequested(reviews)) fail('review');
        const eligible = [];
        for (const login of useLocal ? [] : new Set(reviews.filter(review => review.user?.type === 'User').map(review => review.user.login))) {
          const permission = await remote({ endpoint: `repos/${pin.repo}/collaborators/${encodeURIComponent(login)}/permission` });
          if (['admin', 'write', 'maintain'].includes(permission.permission)) {
            eligible.push(...reviews.filter(review => review.user.login === login));
          }
        }
        if (!useLocal && !reviewSatisfied(eligible, pin, pr.user?.login, count)) fail('review');
        let runs, statuses;
        try {
          runs = await list(`repos/${pin.repo}/commits/${pin.head}/check-runs`);
          statuses = await list(`repos/${pin.repo}/commits/${pin.head}/statuses`);
        } catch (_) { fail('checks-unknown'); }
        checksSatisfied(runs, statuses, required);
        return { pr, policy, required, count, enforcement, reviews, eligible, ack };
      }

      const initialPolicy = await collectMergePolicy(number);
      const { policy, enforcement, eligible } = initialPolicy;
      const { accepted: admissionAcceptance } = await observeAcceptedPin(pin, adminEvidence);

      if (admissionAcceptance.policy === RELEASE_RESERVATION_V2_CLASS &&
          (afterOperationId !== undefined || !useLocal || !localReview)) fail('review');
      if (useLocal) localPolicyAllowed(policy, initialPolicy.ack, now());

      const verifyArtifact = (accepted, current) => verifyLocalReview({ disk, review: localReview, pin, accepted,
        ack: current.ack, author: current.pr.user?.login, uid: (deps.getUidImpl || process.getuid)() });

      let artifactIdentity;
      if (useLocal) artifactIdentity = verifyArtifact(admissionAcceptance, initialPolicy);
      const reviewEvidence = useLocal ? { policy: POLICY, artifactSha256: localReview.artifactSha256,
        reviewerIdentity: localReview.reviewerIdentity, reviewerSession: localReview.reviewerSession } : { policy: 'github-independent' };
      const reviewers = useLocal ? [reviewEvidence, artifactIdentity.dev, artifactIdentity.ino]
        : eligible.map(review => [review.id, review.state, review.commit_id, review.user.login]).sort((a, b) => a[0] - b[0]);
      const reviewId = crypto.createHash('sha256').update(JSON.stringify({ reviewers, policy, enforcement })).digest('hex');
      const admissionReviewIdentity = { policy: reviewEvidence.policy, reviewId,
        ...(useLocal ? { artifactDigest: artifactIdentity.sha256 } : {}) };

      const precheck = async (_phase, { operationId }) => {
        cancelled();
        const freshPolicy = await collectMergePolicy(number);
        if (useLocal) {
          if (JSON.stringify(freshPolicy.policy) !== JSON.stringify(policy)) fail('protection');
        }
        const { acceptanceIdentity } = await operationPrecheck(pin, adminEvidence, 'merge', operationId,
          { admissionAcceptance, number, localReview, operatorAcknowledgment, author: freshPolicy.pr.user?.login });

        let freshReviewIdentity;
        if (useLocal) {
          localPolicyAllowed(freshPolicy.policy, freshPolicy.ack, now());
          const retained = verifyArtifact(acceptanceIdentity, freshPolicy);
          if (retained.dev !== artifactIdentity.dev || retained.ino !== artifactIdentity.ino
            || retained.sha256 !== artifactIdentity.sha256) fail('review');
          freshReviewIdentity = admissionReviewIdentity;
        } else {
          const freshReviewers = freshPolicy.eligible.map(review => [review.id, review.state, review.commit_id, review.user.login]).sort((a, b) => a[0] - b[0]);
          const freshReviewId = crypto.createHash('sha256').update(JSON.stringify({ reviewers: freshReviewers, policy: freshPolicy.policy, enforcement: freshPolicy.enforcement })).digest('hex');
          freshReviewIdentity = { policy: reviewEvidence.policy, reviewId: freshReviewId };
        }
        return { acceptanceIdentity, reviewIdentity: freshReviewIdentity, policy: freshPolicy.policy, enforcement: freshPolicy.enforcement, reviewEvidence };
      };

      const checked = { acceptanceIdentity: admissionAcceptance, reviewIdentity: admissionReviewIdentity, policy, enforcement, reviewEvidence };
      return lifecycle.run({ kind: 'merge', pin, number, method: 'PUT', destination: `repos/${pin.repo}/pulls/${number}/merge`,
        afterOperationId, checked, precheck,
        effect: () => remote({ endpoint: `repos/${pin.repo}/pulls/${number}/merge`, method: 'PUT',
          fields: { sha: pin.head, merge_method: 'squash' } }),
        responseMetadata: result => oid(result?.sha) ? { mergedCommit: result.sha } : {},
        postcheck: async result => {
          if (result?.merged !== true || !oid(result.sha)) fail('merge');
          const summary = { ok: true, merged: true, mergedCommit: result.sha, enforcement, reviewEvidence,
            reviewPolicy: reviewEvidence.policy, remotePolicyState: policy.state, releaseHandoffBlocked: true };
          try {
            const merged = await remote({ endpoint: `repos/${pin.repo}/pulls/${number}` });
            const commit = await remote({ endpoint: `repos/${pin.repo}/git/commits/${result.sha}` });
            const verified = merged.merge_commit_sha === result.sha && exactMergeIdentity(pin, merged, commit);
            let currentBase;
            try { currentBase = await remote({ endpoint: `repos/${pin.repo}/git/ref/heads/${encodeURIComponent(pin.base)}` }); } catch (_) { /* historical merge may still be proven */ }
            const evidence = verified ? { number, mergedCommit: result.sha, mergedTree: commit.tree.sha, parent: commit.parents[0].sha } : {};
            return { verified, evidence, result: { ...summary,
              mergedTree: oid(commit.tree?.sha) ? commit.tree.sha : null,
              baseMoved: commit.parents?.length !== 1 || commit.parents[0].sha !== pin.baseOid,
              releaseHandoffBlocked: !verified || currentBase?.object?.sha !== result.sha } };
          } catch (_) { return { verified: false, result: summary }; }
        } });
    }
  };
  return Object.fromEntries(Object.entries(api).map(([name, method]) => [name, async (...args) => {
    if (busy) return failure({ sourceCategory: 'concurrent' });
    busy = true;
    signal = args[0]?.signal || deps.signal;
    try { return await method(...args); } catch (error) {
      const result = failure(error);
      if ((name === 'recoverPush' || name === 'push') && error?.recovery && typeof error.recovery === 'object') {
        result.recovery = error.recovery;
      }
      return result;
    }
    finally { busy = false; }
  }]));
}
module.exports = { createSourceDelivery };
