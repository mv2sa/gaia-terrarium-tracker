'use strict';

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { createSourceJournal } = require('../../scripts/delivery/source-journal');
const { createSourcePushRecoveryStore } = require('../../scripts/delivery/source-push-recovery-store');
const { createSourcePushRecoveryOrchestration } = require('../../scripts/delivery/source-push-recovery-orchestration');
const { canonicalBytes, domainHash } = require('../../scripts/delivery/source-push-recovery-codec');
const cliInputs = require('../../scripts/delivery/cli-inputs');

const hash = value => crypto.createHash('sha256').update(value).digest('hex');
const id = () => crypto.randomBytes(16).toString('hex');
const env = { PATH: '/usr/bin:/bin', LC_ALL: 'C', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_ATTR_NOSYSTEM: '1', GIT_OPTIONAL_LOCKS: '0' };

function createSourcePushRecoveryOrchestrationFixture({ closeout = false } = {}) {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'source-recovery-orchestration-'));
  const cwd = path.join(parent, 'checkout'), inputsDir = path.join(parent, 'inputs'), outputDir = path.join(parent, 'output');
  fs.mkdirSync(cwd, { mode: 0o700 }); fs.mkdirSync(inputsDir, { mode: 0o700 }); fs.mkdirSync(outputDir, { mode: 0o700 });
  function git(args) {
    return String(execFileSync('/usr/bin/git', args, { cwd, env, encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'] })).trim();
  }
  function writeGit(args) {
    execFileSync('/usr/bin/git', args, { cwd, env, stdio: ['ignore', 'ignore', 'pipe'] });
  }
  writeGit(['init', '-b', 'master']);
  writeGit(['config', 'user.name', 'Recovery Test']);
  writeGit(['config', 'user.email', 'recovery-test@example.invalid']);
  fs.writeFileSync(path.join(cwd, 'tracked.txt'), 'base\n');
  writeGit(['add', 'tracked.txt']); writeGit(['commit', '-m', 'base']);
  const baseOid = git(['rev-parse', 'HEAD^{commit}']);
  writeGit(['checkout', '-b', 'feature']);
  fs.writeFileSync(path.join(cwd, 'tracked.txt'), 'candidate\n');
  writeGit(['add', 'tracked.txt']); writeGit(['commit', '-m', 'candidate']);
  const head = git(['rev-parse', 'HEAD^{commit}']), tree = git(['rev-parse', 'HEAD^{tree}']);
  writeGit(['remote', 'add', 'origin', 'https://github.com/example/recovery.git']);
  writeGit(['update-ref', 'refs/remotes/origin/master', baseOid]);
  fs.chmodSync(path.join(cwd, '.git'), 0o700);

  const common = path.resolve(git(['rev-parse', '--path-format=absolute', '--git-common-dir']));
  function privateGitDirectories(directory) {
    fs.chmodSync(directory, 0o700);
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const child = path.join(directory, entry.name);
      if (entry.isDirectory()) privateGitDirectories(child);
    }
  }
  privateGitDirectories(common);
  const repo = 'example/recovery', oldPin = { repo, head: baseOid, tree: git(['rev-parse', `${baseOid}^{tree}`]),
    branch: 'stranded', base: 'master', baseOid };
  const journal = createSourceJournal({ cwd });
  const typed = closeout ? { policy: 'project-closeout-v2', receiptId: hash('closeout-evidence') } : {};
  const old = journal.begin('push', oldPin, null, `prior-${id()}`, { runId: 'old-run', fingerprint: hash('old-receipt'),
    candidateTree: oldPin.tree, comparisonBase: baseOid, ...typed }, {});
  old.intent(); old.finish('unknown'); old.close();
  const predecessorId = old.operationId;
  const predecessor = journal.inspectCurrentPush(predecessorId);
  const store = createSourcePushRecoveryStore({ commonDir: common, registryDir: predecessor.journal.registry.path,
    storeDir: predecessor.journal.store.path });

  // This proof callback intentionally supplies synthetic native evidence; it is a component seam only.
  const requestId = id(), registryId = id();
  const nativeRoot = path.join(common, 'delivery-supervision-v1', requestId);
  fs.mkdirSync(path.dirname(nativeRoot), { recursive: true, mode: 0o700 });
  fs.mkdirSync(nativeRoot, { mode: 0o700 });
  const nativeFiles = ['registry.json', 'binding.json', 'head.json', 'seal.json', '1.json']
    .map(name => path.join(nativeRoot, name));
  nativeFiles.forEach((file, index) => fs.writeFileSync(file, `synthetic native record ${index}\n`, { mode: 0o600 }));
  const owner = predecessor.operation.owner;
  const proof = { policy: 'absent-same-boot-v1', bootId: owner.boot, requestId, registryId,
    registryDigest: hash('synthetic registry'),
    supervisor: { pid: process.pid + 200000, pgid: process.pid + 200000, bootId: owner.boot, start: '991' },
    owner: { pid: owner.pid, pgid: owner.pid, bootId: owner.boot, start: owner.ticks }, groups: [], coordinators: [],
    manifest: store.captureSnapshot(nativeFiles).snapshot, sha256: '' };
  proof.sha256 = domainHash('source-push-recovery-proof-v1', Object.fromEntries(
    Object.entries(proof).filter(([key]) => key !== 'sha256')));

  const pin = { repo, head, tree, branch: 'feature', base: 'master', baseOid };
  const accepted = { runId: 'full-run-1', fingerprint: hash('full receipt'), candidateTree: tree, comparisonBase: baseOid, ...typed };
  const candidate = { head, candidateTree: tree, comparisonBase: baseOid, sourceDigest: hash('source bytes'),
    policyDigest: hash('policy bytes'), fingerprint: accepted.fingerprint };
  const descriptor = { artifactPath: path.join(inputsDir, 'terminal-review.json'), artifactSha256: '',
    reviewerIdentity: 'independent-reviewer', reviewerSession: 'review-session',
    operatorSession: 'owner-session', authorSession: 'author-session' };
  const artifact = { version: 1, policy: 'local-independent-v1', status: 'terminal', disposition: 'approve',
    report: 'Reviewed the exact accepted candidate independently.', repo, head, tree, baseOid,
    fingerprint: accepted.fingerprint, runId: accepted.runId,
    reviewerIdentity: descriptor.reviewerIdentity, reviewerSession: descriptor.reviewerSession,
    operatorIdentity: 'repository-owner', operatorSession: descriptor.operatorSession,
    authorIdentity: 'source-author', authorSession: descriptor.authorSession };
  const artifactBytes = Buffer.from(JSON.stringify(artifact));
  descriptor.artifactSha256 = hash(artifactBytes);
  fs.writeFileSync(descriptor.artifactPath, artifactBytes, { mode: 0o600 });
  const pinPath = path.join(inputsDir, 'pin.json'), reviewPath = path.join(inputsDir, 'review-descriptor.json');
  fs.writeFileSync(pinPath, JSON.stringify(pin), { mode: 0o600 });
  fs.writeFileSync(reviewPath, JSON.stringify(descriptor), { mode: 0o600 });

  const remoteRequests = [];
  let onRemoteRequest = () => {}, nativeProof = proof;
  const remoteState = { expectedRemoteOid: closeout ? null : baseOid,
    baseOid, operatorIdentity: 'repository-owner', admin: true };
  async function remote(request) {
    remoteRequests.push(request.endpoint);
    onRemoteRequest(request);
    if (request.endpoint === 'user') return { login: remoteState.operatorIdentity };
    if (request.endpoint === `repos/${repo}`) return { owner: { login: 'repository-owner' }, permissions: { admin: remoteState.admin } };
    if (request.endpoint === `repos/${repo}/git/ref/heads/master`) return { object: { sha: remoteState.baseOid } };
    if (request.endpoint === `repos/${repo}/git/ref/heads/feature` && remoteState.expectedRemoteOid) {
      return { object: { sha: remoteState.expectedRemoteOid } };
    }
    const error = new Error('unexpected endpoint'); error.status = 404; throw error;
  }
  const candidateCapture = () => ({ ...candidate });
  const acceptedCapture = () => ({ ...accepted });
  const previousCwd = process.cwd();
  let active = false, hookAvailable = true, hookChecks = 0;
  function enter() { process.chdir(cwd); active = true; return () => { if (active) process.chdir(previousCwd); active = false; }; }
  function orchestration(pushLifecycle = async () => ({ ok: false }), overrides = {}) {
    const verifyRepositoryHook = overrides.verifyRepositoryHook || (() => {
      hookChecks++;
      if (!hookAvailable) throw new Error('synthetic hook refusal');
    });
    return createSourcePushRecoveryOrchestration({ cwd, moduleRoot: overrides.moduleRoot || cwd, disk: fs, git,
      ...(overrides.networkGit ? { networkGit: overrides.networkGit } : {}),
      remote,
      cancelled() {}, capture: overrides.capture || candidateCapture, acceptance: overrides.acceptance || acceptedCapture,
      closeoutEvidence: overrides.closeoutEvidence || ((_mode, evidenceId) => {
        if (!closeout || evidenceId !== accepted.receiptId) throw new Error('Fixture refuses evidence mismatch.');
        return { candidate: candidateCapture(), accepted: acceptedCapture(), expiresAt: Date.now() + 3600000 };
      }),
      pinState: async () => ({ ...pin }),
      now: overrides.now || Date.now, fail(category) { throw Object.assign(new Error('synthetic refusal'), { sourceCategory: category }); },
      getSignal: () => undefined, pushLifecycle,
      verifyRepositoryHook,
      deps: {
        verifyCurrentPushTerminationImpl: overrides.verifyCurrentPushTerminationImpl || (({ operationId }) => (
          { predecessor: journal.inspectCurrentPush(operationId), proof: nativeProof }
        )),
        verifyTransferredPushTerminationImpl: overrides.verifyTransferredPushTerminationImpl || (() => nativeProof)
      } });
  }
  function createRealLifecycleRecovery({ capture = candidateCapture, now = Date.now, effect,
    verifyRepositoryHook, networkGit, closeoutEvidence, verifyCurrentPushTerminationImpl } = {}) {
    if (typeof effect !== 'function') throw new Error('Recovery lifecycle needs an explicit bounded effect stop.');
    const { createSourceLifecycle } = require('../../scripts/delivery/source-lifecycle');
    const { createSourceJournal: createRealSourceJournal } = require('../../scripts/delivery/source-journal');
    const requestId = id();
    let beginPushRecoveryCalls = 0, operationBindingCalls = 0;
    const createSourceJournalImpl = options => {
      const current = createRealSourceJournal(options), begin = current.beginPushRecovery;
      current.beginPushRecovery = input => { beginPushRecoveryCalls++; return begin(input); };
      return current;
    };
    const lifecycle = createSourceLifecycle({ cwd, disk: fs, readRemote: remote, signal: () => undefined,
      deps: { requestId, createSourceJournalImpl, onOperationBinding({ cwd: bindingCwd, operationId, owner,
        requestId: boundRequestId }) {
        const record = createRealSourceJournal({ cwd: bindingCwd, fsImpl: fs }).read(operationId);
        if (bindingCwd !== cwd || boundRequestId !== requestId || record.operationId !== operationId ||
            record.owner.pid !== owner.pid || record.owner.ticks !== owner.ticks) {
          throw new Error('Recovery fixture operation binding mismatch.');
        }
        operationBindingCalls++;
      } } });
    // Production lifecycle/journal keep prechecks, transfer and intent; capture, native proof,
    // remote and binding remain fixture seams. Hook preparation/cleanup are no-ops; the caller
    // stops the effect before push, so postcheck must never run.
    const pushLifecycle = options => lifecycle.run({ kind: 'push', pin: options.pin, method: 'PUSH',
      destination: `${options.pin.repo}:refs/heads/${options.pin.branch}`, checked: options.checked,
      precheck: options.precheck, recovery: options.recovery, beforeIntent: async () => {}, effect,
      postcheck: async () => { throw new Error('Synthetic effect stop should precede postcheck.'); } });
    const recovery = orchestration(pushLifecycle, { capture, now, verifyRepositoryHook, networkGit,
      closeoutEvidence, verifyCurrentPushTerminationImpl });
    return { recoverPush: recovery.recoverPush, findRecoverablePushOperationId: recovery.findRecoverablePushOperationId,
      counters: () => ({ beginPushRecoveryCalls, operationBindingCalls, hookChecks }) };
  }
  function writeApproval(plan, { createdAt = plan.createdAt, expiresAt = plan.expiresAt === null ? null : plan.expiresAt - 100 } = {}) {
    const planBytes = fs.readFileSync(outputPath);
    const planHash = hash(planBytes);
    const approval = { version: plan.version, kind: 'source-push-recovery-approval', scope: plan.scope,
      planId: plan.planId, planFileSha256: planHash, intentId: plan.intentId,
      owner: { identity: 'repository-owner', sessionId: descriptor.operatorSession, attested: true },
      createdAt, expiresAt,
      acknowledgments: { predecessorOutcome: 'unknown', predecessorAttribution: 'unproven', predecessorNoEffectProven: false,
        noPredecessorReplay: true, noPredecessorRefWrites: true, oneUse: true,
        postTransferFailure: 'retain-successor-reservation', unmergedBootstrap: plan.bootstrap.unmerged } };
    const approvalPath = path.join(inputsDir, 'approval.json');
    fs.writeFileSync(approvalPath, canonicalBytes(approval), { mode: 0o600 });
    return { approvalPath, approvalInput: cliInputs.privateFileIdentity(approvalPath, 16384) };
  }
  const outputPath = path.join(outputDir, 'recovery-plan.json');
  function planOptions() {
    return { operationId: predecessorId, pinPath, pinInput: cliInputs.privateFileIdentity(pinPath, 65536),
      localReviewPath: reviewPath, localReviewInput: cliInputs.privateFileIdentity(reviewPath, 65536), output: outputPath,
      ...(closeout ? { adminEvidence: accepted.receiptId } : {}) };
  }
  const oldFiles = { operation: fs.readFileSync(path.join(predecessor.journal.store.path, `${predecessorId}.json`)),
    locator: fs.readFileSync(path.join(predecessor.journal.registry.path, `${predecessorId}.locator`, 'binding.json')),
    reservation: fs.readFileSync(path.join(predecessor.journal.registry.path,
      `${predecessor.journal.scopeId}.lock`, 'owner.json')) };
  function cleanup() { if (active) process.chdir(previousCwd); fs.rmSync(parent, { recursive: true, force: true }); }
  return { cwd, parent, common, inputsDir, outputDir, outputPath, pinPath, reviewPath, descriptor, pin, accepted,
    candidate, proof, predecessorId, predecessor, journal, store, remoteRequests, remoteState, oldFiles, orchestration,
    getHookChecks() { return hookChecks; }, setHookAvailable(value) { hookAvailable = value; },
    setNativeProof(value) { nativeProof = value; }, setRemoteRequestHook(value) { onRemoteRequest = value; },
    planOptions, writeApproval, createRealLifecycleRecovery, enter, cleanup };
}

module.exports = { createSourcePushRecoveryOrchestrationFixture };
