'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn, execFileSync } = require('child_process');
const { waitForChildClose } = require('./helpers/delivery-waits');
const { writeBestEffortDiagnostic } = require('./helpers/best-effort-ci-diagnostic');
const { validateProjectCloseoutCandidate, verifyProjectCloseoutAcceptance, observeProjectCloseoutForRecovery, MAX_PROJECT_CLOSEOUT_LIFETIME_MS } =
  require('../scripts/delivery/project-closeout-acceptance');
const { gitEnvironment } = require('../scripts/delivery/admin-acceptance-private');
const { PROJECT_CLOSEOUT_CLASS } = require('../scripts/delivery/admin-change-policy');
const { validateAdminCandidate } = require('../scripts/delivery/admin-acceptance');
const { createAdminStore } = require('../scripts/delivery/admin-store');
const { createProjectCloseoutStore, domainHash } = require('../scripts/delivery/project-closeout-store');
const { adminProfileCommandTokens } = require('../scripts/local-ci/admin-profile');
const { verifyLocalReview } = require('../scripts/delivery/source-local-review');
const { validateAdminSelection } = require('../scripts/delivery/source-acceptance');
const { createSourceJournal } = require('../scripts/delivery/source-journal');
const { createProjectCloseoutFixture, sha256, gitRun } = require('./helpers/delivery-project-closeout-v2');
const { closeoutFixtureSourceFiles } = require('./helpers/delivery-project-closeout-v2-source');

const PROJECT_CLOSEOUT_V2_CLASS = 'project-closeout-v2';
const DAY = 24 * 60 * 60 * 1000;
// Repeated Git/source-proof captures need bounded scheduling headroom under full-gate instrumentation.
// This does not change evidence expiry assertions or the independent 10s/5s child teardown bounds.
const REPEATED_SOURCE_PROOF_TEST_BUDGET_MS = 120000;
jest.setTimeout(90000);

function profileReport(binding) {
  return {
    acceptanceClass: PROJECT_CLOSEOUT_V2_CLASS,
    commands: [...binding.commands],
    results: binding.commands.map(id => ({ id, status: 'pass', exitCode: 0, signal: null, durationMs: 5 })),
    wallTimeMs: 30,
    fullRun: false,
    receiptPublished: false,
    authority: false
  };
}

function observeSnapshotChild(child, state) {
  let childError, closeResult;
  child.once('error', error => { childError = error; });
  child.once('close', (code, signal) => {
    state.closedChildPid = child.pid;
    state.childCloseCode = code;
    state.childCloseSignal = signal;
    closeResult = { code, signal };
  });
  const settlement = waitForChildClose(child,
    { timeoutMs: 10000, message: 'Owned fake snapshot child did not close.' });
  settlement.catch(() => {});
  return { settlement, get error() { return childError; }, get closeResult() { return closeResult; } };
}

async function settleSnapshotChild(child, observation) {
  try {
    if (child.stdin && !child.stdin.destroyed && !child.stdin.writableEnded) child.stdin.end();
  } catch (_) { /* The owned child handle below remains the settlement authority. */ }
  try { return { ...await observation.settlement, error: observation.error }; }
  catch (error) {
    if (observation.closeResult) return { ...observation.closeResult, error };
    if (child.exitCode === null && child.signalCode === null) {
      try { child.kill('SIGKILL'); } catch (_) { /* The bounded close observation reports teardown failure. */ }
    }
    try {
      const settled = await waitForChildClose(child,
        { timeoutMs: 5000, message: 'Owned fake snapshot child did not close after bounded teardown.' });
      return { ...settled, error };
    } catch (settlementError) {
      throw new AggregateError([error, settlementError], 'Owned fake snapshot child teardown did not settle.');
    }
  }
}

function snapshotDependencies(fixture, { controller, releaseConsumer = true, transformReport } = {}) {
  const state = { modes: [], cleanupCalls: 0, bindingPath: null, childPid: null,
    closedChildPid: null, childCloseCode: null, childCloseSignal: null };
  return {
    state,
    snapshotImpl: async () => {
      const directory = path.join(fixture.rootDir, `fake-snapshot-${crypto.randomUUID()}`);
      const cwd = path.join(directory, 'checkout');
      fs.mkdirSync(cwd, { recursive: true, mode: 0o700 });
      return {
        cwd,
        verify: () => true,
        cleanup: () => { state.cleanupCalls++; fs.rmSync(directory, { recursive: true, force: true }); }
      };
    },
    runSnapshotProcessImpl: async request => {
      state.modes.push(request.mode);
      state.bindingPath = request.adminBindingPath;
      expect(fs.statSync(request.adminBindingPath).mode & 0o777).toBe(0o600);
      expect(JSON.parse(fs.readFileSync(request.adminBindingPath, 'utf8'))).toEqual(request.adminBinding);
      const child = spawn(process.execPath, ['-e', 'process.stdin.resume()'], {
        detached: true, stdio: ['pipe', 'ignore', 'ignore']
      });
      state.childPid = child.pid;
      const observation = observeSnapshotChild(child, state);
      let release;
      try { release = request.registerConsumer({ pid: child.pid }); }
      catch (error) {
        try { await settleSnapshotChild(child, observation); }
        catch (settlementError) {
          throw new AggregateError([error, settlementError], 'Consumer registration failed before child teardown completed.');
        }
        throw error;
      }
      const settled = await settleSnapshotChild(child, observation);
      if (settled.error) throw settled.error;
      if (releaseConsumer) release();
      if (controller?.abortAfterProfile) controller.abortAfterProfile();
      const report = profileReport(request.adminBinding);
      return transformReport ? transformReport(report) : report;
    }
  };
}

async function validateFixture(fixture, options = {}) {
  const controller = options.controller;
  const snapshots = snapshotDependencies(fixture, {
    controller,
    releaseConsumer: options.releaseConsumer,
    transformReport: options.transformReport
  });
  const nowValue = options.nowValue ?? fixture.createdAt + 2 * DAY;
  const boot = options.boot || crypto.randomUUID();
  const captureCandidateImpl = options.captureCandidateImpl || fixture.captureCandidate;
  const now = options.now || (() => nowValue);
  const bootIdImpl = options.bootIdImpl || (() => boot);
  const result = await validateProjectCloseoutCandidate({
    cwd: fixture.repoDir,
    acceptanceClass: PROJECT_CLOSEOUT_V2_CLASS,
    captureCandidateImpl,
    readRemote: fixture.readRemote,
    now,
    bootIdImpl,
    snapshotImpl: snapshots.snapshotImpl,
    runSnapshotProcessImpl: snapshots.runSnapshotProcessImpl,
    ...(options.signal ? { signal: options.signal } : {})
  });
  return { ...result, boot, nowValue, snapshots: snapshots.state };
}

function finalProofGit(qualification, captureCandidateImpl, afterProof) {
  let captures = 0;
  let sourceTreeProofReads = 0;
  const capture = options => { captures++; return captureCandidateImpl(options); };
  const gitImpl = (cwd, args) => {
    const output = execFileSync('/usr/bin/git',
      ['-c', 'core.hooksPath=/dev/null', ...args], {
        cwd, env: gitEnvironment(), encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe']
      });
    if (captures === 2 && args[0] === 'rev-parse' &&
        args[1] === `${qualification.sourceCommit}^{tree}`) {
      sourceTreeProofReads++;
      if (sourceTreeProofReads === 2) afterProof?.();
    }
    return output;
  };
  return { captureCandidateImpl: capture, gitImpl,
    captures: () => captures, sourceTreeProofReads: () => sourceTreeProofReads };
}

describe('project-closeout-v2 fresh acceptance and source admission', () => {
  let fixture, fixtureSourceRoot, fixtureSourceFiles, sharedFixtureMode = false;
  beforeAll(() => {
    fixtureSourceRoot = fs.realpathSync(path.resolve(__dirname, '..'));
    fixtureSourceFiles = closeoutFixtureSourceFiles(fixtureSourceRoot);
  });
  beforeEach(async () => {
    if (!sharedFixtureMode) fixture = await createProjectCloseoutFixture({
      sourceRoot: fixtureSourceRoot, sourceFiles: fixtureSourceFiles
    });
  });
  afterEach(() => {
    if (!sharedFixtureMode) { fixture?.cleanup(); fixture = null; }
  });

  describe('independent evidence runs on an immutable native anchor', () => {
    let sharedFixture, candidateCommit, first, firstEvidence, rootReceiptBefore;
    let timingStart = process.hrtime.bigint();
    const phase = name => {
      writeBestEffortDiagnostic(`ACCEPTANCE_PHASE ${name} ${Number(process.hrtime.bigint() - timingStart) / 1e6}ms\n`);
    };
    beforeAll(async () => {
      sharedFixtureMode = true;
      phase('fixture-create-start');
      sharedFixture = await createProjectCloseoutFixture({ sourceRoot: fixtureSourceRoot, sourceFiles: fixtureSourceFiles });
      phase('fixture-create-done');
      candidateCommit = sharedFixture.commitCloseout();
      rootReceiptBefore = fs.readFileSync(sharedFixture.rootReceiptPath);
    });
    afterAll(() => {
      sharedFixture?.cleanup();
      sharedFixture = null;
      fixture = null;
      sharedFixtureMode = false;
    });

    test('qualifies the unchanged checker from registered historical proof after the old root expires', async () => {
      const oldRootVerifier = validateAdminCandidate({
        cwd: sharedFixture.repoDir,
        acceptanceClass: PROJECT_CLOSEOUT_CLASS,
        anchorId: sharedFixture.anchor.anchorId,
        now: () => sharedFixture.createdAt + 2 * DAY,
        bootIdImpl: () => sharedFixture.rootBoot
      });
      await expect(oldRootVerifier).rejects.toThrow(/Root administrative acceptance has expired/);

      const boot = crypto.randomUUID();
      expect(boot).not.toBe(sharedFixture.rootBoot);
      first = await validateFixture(sharedFixture, { boot });
      const store = createProjectCloseoutStore({ commonDir: sharedFixture.commonDir });
      firstEvidence = store.readEvidence(first.evidenceId);
      const qualification = store.readQualification(firstEvidence.qualificationId);
      expect(first).toMatchObject({ authority: false, snapshots: { modes: ['admin-project-closeout-v2'] } });
      expect(firstEvidence).toMatchObject({ version: 2, kind: 'project-closeout-v2-evidence',
        acceptanceClass: PROJECT_CLOSEOUT_V2_CLASS, head: candidateCommit.head, tree: candidateCommit.tree,
        comparisonBase: sharedFixture.sourceCommit, qualificationId: qualification.qualificationId,
        fullRun: false, receiptPublished: false, authority: false, boot });
      expect(firstEvidence.componentDigests.toolchainDigest).not.toBe(sharedFixture.anchor.rootReceipt.toolchainDigest);
      expect(firstEvidence.componentDigests.dependencyDigest).not.toBe(sharedFixture.anchor.rootReceipt.dependencyDigest);
      expect(firstEvidence.commands).toEqual(adminProfileCommandTokens('project-closeout-v1'));
      expect(firstEvidence.commands.some(id => /^(?:test|test-coverage|test-visual)/.test(id))).toBe(false);
      expect(qualification).toMatchObject({ kind: 'project-closeout-v2-checker-qualification',
        sourceAnchorId: sharedFixture.anchor.anchorId, sourceCommit: sharedFixture.sourceCommit,
        sourceOperationId: sharedFixture.anchor.mergeOperationId });
      expect(qualification.checkerClosure.entries.map(entry => entry.path)).toContain('scripts/delivery/project-closeout-acceptance.js');
      expect(qualification.checkerClosure.entries.map(entry => entry.path)).toContain('scripts/local-ci/snapshot-runner.js');
      expect(fs.readFileSync(sharedFixture.rootReceiptPath)).toEqual(rootReceiptBefore);
      expect(fs.existsSync(path.join(sharedFixture.gitDir, 'ex02-full-gate/lock'))).toBe(false);
    });

    test('a repeated and refreshed documentation run issues distinct evidence without rerunning the application gate', async () => {
      timingStart = process.hrtime.bigint();
      phase('original-verification-start');
      const store = createProjectCloseoutStore({ commonDir: sharedFixture.commonDir });
      const originalEvidence = firstEvidence;
      const originalCandidate = sharedFixture.captureCandidate();
      const verifyOptions = { cwd: sharedFixture.repoDir, candidate: originalCandidate,
        evidenceId: originalEvidence.evidenceId, captureCandidateImpl: sharedFixture.captureCandidate,
        bootIdImpl: () => first.boot, now: () => first.nowValue };
      expect(verifyProjectCloseoutAcceptance(verifyOptions).valid).toBe(true);
      const observation = observeProjectCloseoutForRecovery({ ...verifyOptions,
        receiptStoreImpl: () => { throw new Error('must not access receipt store'); } });
      expect(observation).toMatchObject({ authority: false, candidate: originalCandidate });
      expect(observation.valid).toBeUndefined();
      expect(() => verifyProjectCloseoutAcceptance({ ...verifyOptions,
        now: () => originalEvidence.times.expiresAt + 1 })).toThrow(/expired/);
      expect(() => verifyProjectCloseoutAcceptance({ ...verifyOptions,
        bootIdImpl: () => crypto.randomUUID() })).toThrow(/different system boot/);

      phase('git-advance-start');
      const advancedBase = sharedFixture.git(['commit-tree', sharedFixture.sourceTree, '-p', sharedFixture.sourceCommit,
        '-m', 'fixture base advance']);
      sharedFixture.git(['update-ref', 'refs/remotes/origin/master', advancedBase]);
      expect(() => verifyProjectCloseoutAcceptance(verifyOptions))
        .toThrow(/candidate differs from the exact project closeout v2 evidence/);
      sharedFixture.git(['checkout', '-B', 'master', advancedBase]);
      candidateCommit = sharedFixture.commitCloseout();
      phase('refresh-validation-start');
      const refreshed = await validateFixture(sharedFixture, { boot: first.boot, nowValue: first.nowValue + 1 });
      phase('refresh-validation-done');
      const evidence = store.readEvidence(refreshed.evidenceId);
      const candidate = sharedFixture.captureCandidate();
      expect(evidence.comparisonBase).toBe(advancedBase);
      expect(evidence.head).toBe(candidateCommit.head);
      expect(refreshed.evidenceId).not.toBe(firstEvidence.evidenceId);
      expect(evidence.validationRunId).not.toBe(firstEvidence.validationRunId);
      expect(evidence.qualificationId).toBe(firstEvidence.qualificationId);
      expect(store.readEvidence(firstEvidence.evidenceId).validationRunId).not.toBe(evidence.validationRunId);

      phase('forged-refusal-start');
      const verifyOptionsAfterRefresh = { ...verifyOptions, candidate, evidenceId: refreshed.evidenceId,
        now: () => refreshed.nowValue };
      const qualification = store.readQualification(evidence.qualificationId);
      const forgedQualificationBody = { ...qualification, sourceAnchorId: 'f'.repeat(64) };
      delete forgedQualificationBody.qualificationId;
      const forgedQualification = { qualificationId: domainHash('qualification', forgedQualificationBody, 'qualificationId'),
        ...forgedQualificationBody };
      store.writeQualification(forgedQualification);
      const forgedEvidenceBody = { ...evidence, qualificationId: forgedQualification.qualificationId };
      delete forgedEvidenceBody.evidenceId;
      const forgedEvidence = { evidenceId: domainHash('evidence', forgedEvidenceBody, 'evidenceId'), ...forgedEvidenceBody };
      store.writeEvidence(forgedEvidence);
      expect(() => verifyProjectCloseoutAcceptance({ ...verifyOptionsAfterRefresh, evidenceId: forgedEvidence.evidenceId }))
        .toThrow(/Registered historical checker qualification source is unavailable/);

      phase('review-verification-start');
      const reviewDirectory = path.join(sharedFixture.rootDir, 'review-reuse');
      fs.mkdirSync(reviewDirectory, { mode: 0o700 });
      const artifact = { version: 1, policy: 'local-independent-v1', status: 'terminal', disposition: 'approve',
        report: 'This report is bound to the exact original candidate and validation run.', repo: 'owner/repo',
        head: candidateCommit.head, tree: candidateCommit.tree, baseOid: evidence.comparisonBase,
        fingerprint: evidence.fingerprint, runId: evidence.validationRunId,
        reviewerIdentity: 'fixture-reviewer', reviewerSession: 'fixture-review-session',
        operatorIdentity: 'fixture-operator', operatorSession: 'fixture-operator-session',
        authorIdentity: 'fixture-author', authorSession: 'fixture-author-session' };
      const artifactBytes = Buffer.from(JSON.stringify(artifact));
      const artifactPath = path.join(reviewDirectory, 'artifact.json');
      fs.writeFileSync(artifactPath, artifactBytes, { flag: 'wx', mode: 0o600 });
      const review = { artifactPath, artifactSha256: sha256(artifactBytes), reviewerIdentity: artifact.reviewerIdentity,
        reviewerSession: artifact.reviewerSession, operatorSession: artifact.operatorSession, authorSession: artifact.authorSession };
      const pin = { repo: 'owner/repo', head: candidateCommit.head, tree: candidateCommit.tree,
        branch: 'fixture-closeout', base: 'master', baseOid: evidence.comparisonBase };
      const acceptedIdentity = { fingerprint: evidence.fingerprint, runId: evidence.validationRunId };
      const ack = { owner: 'fixture-operator', session: artifact.operatorSession, authorSession: artifact.authorSession };
      expect(() => verifyLocalReview({ disk: fs, review, pin, accepted: acceptedIdentity, ack,
        author: artifact.authorIdentity, uid: process.getuid() })).not.toThrow();
      const reusedHead = sharedFixture.git(['commit-tree', candidateCommit.tree, '-p', evidence.comparisonBase,
        '-m', 'same tree new head']);
      expect(() => verifyLocalReview({ disk: fs, review, pin: { ...pin, head: reusedHead }, accepted: acceptedIdentity,
        ack, author: artifact.authorIdentity, uid: process.getuid() })).toThrow();
      phase('finish');
    }, REPEATED_SOURCE_PROOF_TEST_BUDGET_MS);
  });

  test('does not publish when the final synchronous capture crosses expiry', async () => {
    fixture.commitCloseout();
    const boot = crypto.randomUUID();
    const startedAt = fixture.createdAt + 2 * DAY;
    let clock = startedAt;
    let captures = 0;
    const captureAtFinalFence = updateClock => options => {
      const candidate = fixture.captureCandidate(options);
      captures++;
      if (captures === 3) updateClock();
      return candidate;
    };

    const rootReceiptBefore = fs.readFileSync(fixture.rootReceiptPath);
    const snapshots = snapshotDependencies(fixture);
    await expect(validateProjectCloseoutCandidate({
      cwd: fixture.repoDir,
      acceptanceClass: PROJECT_CLOSEOUT_V2_CLASS,
      readRemote: fixture.readRemote,
      now: () => clock,
      bootIdImpl: () => boot,
      captureCandidateImpl: captureAtFinalFence(() => { clock = startedAt + MAX_PROJECT_CLOSEOUT_LIFETIME_MS + 1; }),
      snapshotImpl: snapshots.snapshotImpl,
      runSnapshotProcessImpl: snapshots.runSnapshotProcessImpl
    })).rejects.toThrow(/one-hour evidence window/);
    expect(captures).toBe(3);
    expect(snapshots.state.modes).toEqual(['admin-project-closeout-v2']);
    expect(createProjectCloseoutStore({ commonDir: fixture.commonDir }).listEvidence()).toEqual([]);
    expect(fs.readFileSync(fixture.rootReceiptPath)).toEqual(rootReceiptBefore);
    expect(fs.existsSync(path.join(fixture.gitDir, 'ex02-full-gate/lock'))).toBe(false);
  });

  test.each([
    ['clock rollback', state => { state.clock = state.startedAt - 1; }, /clock moved backwards/],
    ['boot drift', state => { state.boot = crypto.randomUUID(); }, /System boot changed/]
  ])('does not publish when %s occurs during the final issuance capture', async (_name, mutate, refusal) => {
    fixture.commitCloseout();
    const state = {
      startedAt: fixture.createdAt + 2 * DAY,
      clock: fixture.createdAt + 2 * DAY,
      boot: crypto.randomUUID(),
      captures: 0
    };
    const captureCandidateImpl = options => {
      const candidate = fixture.captureCandidate(options);
      state.captures++;
      if (state.captures === 3) mutate(state);
      return candidate;
    };
    const snapshots = snapshotDependencies(fixture);
    const rootReceiptBefore = fs.readFileSync(fixture.rootReceiptPath);
    await expect(validateProjectCloseoutCandidate({
      cwd: fixture.repoDir,
      acceptanceClass: PROJECT_CLOSEOUT_V2_CLASS,
      readRemote: fixture.readRemote,
      now: () => state.clock,
      bootIdImpl: () => state.boot,
      captureCandidateImpl,
      snapshotImpl: snapshots.snapshotImpl,
      runSnapshotProcessImpl: snapshots.runSnapshotProcessImpl
    })).rejects.toThrow(refusal);
    expect(state.captures).toBe(3);
    expect(snapshots.state.modes).toEqual(['admin-project-closeout-v2']);
    expect(createProjectCloseoutStore({ commonDir: fixture.commonDir }).listEvidence()).toEqual([]);
    expect(fs.readFileSync(fixture.rootReceiptPath)).toEqual(rootReceiptBefore);
    expect(fs.existsSync(path.join(fixture.gitDir, 'ex02-full-gate/lock'))).toBe(false);
  });

  test('records terminal end time and rejects admission before a future completion time', async () => {
    fixture.commitCloseout();
    const boot = crypto.randomUUID();
    const startedAt = fixture.createdAt + 2 * DAY;
    let clock = startedAt;
    let captures = 0;
    const captureAtFinalFence = updateClock => options => {
      const candidate = fixture.captureCandidate(options);
      captures++;
      if (captures === 3) updateClock();
      return candidate;
    };
    const completed = await validateFixture(fixture, {
      boot,
      nowValue: startedAt,
      now: () => clock,
      captureCandidateImpl: captureAtFinalFence(() => { clock = startedAt + 10; })
    });
    const store = createProjectCloseoutStore({ commonDir: fixture.commonDir });
    const evidence = store.readEvidence(completed.evidenceId);
    expect(evidence.times.endedAt).toBe(startedAt + 10);
    expect(() => verifyProjectCloseoutAcceptance({
      cwd: fixture.repoDir,
      candidate: fixture.captureCandidate(),
      evidenceId: evidence.evidenceId,
      captureCandidateImpl: fixture.captureCandidate,
      bootIdImpl: () => boot,
      now: () => evidence.times.startedAt + 5
    })).toThrow(/not yet complete/);
    expect(store.listEvidence()).toEqual([evidence.evidenceId]);
  });

  test.each([
    ['expiry', (state, evidence) => { state.now = evidence.times.expiresAt + 1; }, /evidence expired during final source validation/],
    ['clock rollback', (state, evidence) => { state.now = evidence.times.startedAt - 1; }, /clock moved backwards/],
    ['boot drift', state => { state.boot = crypto.randomUUID(); }, /System boot changed/]
  ])('verification rechecks %s after the terminal native qualification proof', async (_name, mutate, refusal) => {
    fixture.commitCloseout();
    const issued = await validateFixture(fixture);
    const store = createProjectCloseoutStore({ commonDir: fixture.commonDir });
    const evidence = store.readEvidence(issued.evidenceId);
    const qualification = store.readQualification(evidence.qualificationId);
    const candidate = fixture.captureCandidate();
    const verify = (state, fence) => verifyProjectCloseoutAcceptance({
      cwd: fixture.repoDir,
      candidate,
      evidenceId: evidence.evidenceId,
      captureCandidateImpl: fence.captureCandidateImpl,
      gitImpl: fence.gitImpl,
      now: () => state.now,
      bootIdImpl: () => state.boot
    });

    const controlState = { now: issued.nowValue, boot: evidence.boot };
    const controlFence = finalProofGit(qualification, fixture.captureCandidate);
    expect(verify(controlState, controlFence).valid).toBe(true);
    expect(controlFence.captures()).toBe(2);
    expect(controlFence.sourceTreeProofReads()).toBe(2);

    const state = { now: issued.nowValue, boot: evidence.boot };
    const fence = finalProofGit(qualification, fixture.captureCandidate, () => mutate(state, evidence));
    const rootReceiptBefore = fs.readFileSync(fixture.rootReceiptPath);
    expect(() => verify(state, fence)).toThrow(refusal);
    expect(fence.captures()).toBe(2);
    expect(fence.sourceTreeProofReads()).toBe(2);
    expect(store.readEvidence(evidence.evidenceId)).toEqual(evidence);
    expect(store.listEvidence()).toEqual([evidence.evidenceId]);
    expect(fs.readFileSync(fixture.rootReceiptPath)).toEqual(rootReceiptBefore);
  }, REPEATED_SOURCE_PROOF_TEST_BUDGET_MS);

  test('fake snapshot child settles before a consumer-registration failure escapes', async () => {
    const snapshots = snapshotDependencies(fixture);
    const binding = { commands: [] };
    const bindingPath = path.join(fixture.rootDir, 'registration-failure-binding.json');
    fs.writeFileSync(bindingPath, JSON.stringify(binding), { flag: 'wx', mode: 0o600 });
    const registrationError = new Error('Fixture consumer registration failed.');

    await expect(snapshots.runSnapshotProcessImpl({ adminBinding: binding, adminBindingPath: bindingPath,
      registerConsumer: () => { throw registrationError; } })).rejects.toBe(registrationError);
    expect(snapshots.state.childPid).toBeGreaterThan(1);
    expect(snapshots.state.closedChildPid).toBe(snapshots.state.childPid);
    expect(snapshots.state.childCloseCode).toBe(0);
    expect(snapshots.state.childCloseSignal).toBeNull();
  });

  test('a close deadline stays failed after bounded owned-child teardown', async () => {
    const report = jest.fn(value => value);
    const snapshots = snapshotDependencies(fixture, { transformReport: report });
    const binding = { commands: [] };
    const bindingPath = path.join(fixture.rootDir, 'close-deadline-binding.json');
    fs.writeFileSync(bindingPath, JSON.stringify(binding), { flag: 'wx', mode: 0o600 });
    jest.useFakeTimers();
    try {
      const running = snapshots.runSnapshotProcessImpl({ adminBinding: binding, adminBindingPath: bindingPath,
        registerConsumer: () => () => {} });
      jest.advanceTimersByTime(10000);
      await expect(running).rejects.toThrow('Owned fake snapshot child did not close.');
      expect(snapshots.state.closedChildPid).toBe(snapshots.state.childPid);
      expect(report).not.toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
    }
  });

  test('cancellation after the fake profile child closes never issues evidence or releases coordination', async () => {
    fixture.commitCloseout();
    const controller = new AbortController();
    const snapshots = snapshotDependencies(fixture, { controller: { abortAfterProfile: () => controller.abort() } });
    await expect(validateProjectCloseoutCandidate({
      cwd: fixture.repoDir,
      acceptanceClass: PROJECT_CLOSEOUT_V2_CLASS,
      captureCandidateImpl: fixture.captureCandidate,
      readRemote: fixture.readRemote,
      now: () => fixture.createdAt + 2 * DAY,
      bootIdImpl: () => crypto.randomUUID(),
      snapshotImpl: snapshots.snapshotImpl,
      runSnapshotProcessImpl: snapshots.runSnapshotProcessImpl,
      signal: controller.signal
    })).rejects.toThrow(/cancelled/);
    expect(createProjectCloseoutStore({ commonDir: fixture.commonDir }).listEvidence()).toEqual([]);
    expect(fs.existsSync(path.join(fixture.gitDir, 'ex02-full-gate/lock'))).toBe(false);
  });

  test('unknown snapshot release consumer stays owned and blocks evidence publication', async () => {
    fixture.commitCloseout();
    const unknown = snapshotDependencies(fixture, { releaseConsumer: false });
    await expect(validateProjectCloseoutCandidate({
      cwd: fixture.repoDir,
      acceptanceClass: PROJECT_CLOSEOUT_V2_CLASS,
      captureCandidateImpl: fixture.captureCandidate,
      readRemote: fixture.readRemote,
      now: () => fixture.createdAt + 2 * DAY,
      bootIdImpl: () => crypto.randomUUID(),
      snapshotImpl: unknown.snapshotImpl,
      runSnapshotProcessImpl: unknown.runSnapshotProcessImpl
    })).rejects.toMatchObject({ cleanupUnknown: true });
    expect(createProjectCloseoutStore({ commonDir: fixture.commonDir }).listEvidence()).toEqual([]);
    expect(fs.existsSync(path.join(fixture.gitDir, 'ex02-full-gate/lock'))).toBe(true);
  });

  test('does not bootstrap checker qualification from current source bytes without registered historical proof', async () => {
    fixture.cleanup();
    fixture = await createProjectCloseoutFixture({ sourceRoot: fixtureSourceRoot, sourceFiles: fixtureSourceFiles,
      registerHistoricalAnchor: false });
    fixture.commitCloseout();
    const snapshots = snapshotDependencies(fixture);
    await expect(validateProjectCloseoutCandidate({
      cwd: fixture.repoDir,
      acceptanceClass: PROJECT_CLOSEOUT_V2_CLASS,
      captureCandidateImpl: fixture.captureCandidate,
      readRemote: fixture.readRemote,
      now: () => fixture.createdAt + 2 * DAY,
      bootIdImpl: () => crypto.randomUUID(),
      snapshotImpl: snapshots.snapshotImpl,
      runSnapshotProcessImpl: snapshots.runSnapshotProcessImpl
    })).rejects.toThrow(/No registered historical full qualification/);
    const store = createProjectCloseoutStore({ commonDir: fixture.commonDir });
    expect(store.listQualifications()).toEqual([]);
    expect(store.listEvidence()).toEqual([]);
    expect(snapshots.state.modes).toEqual([]);
  });

  test('checker-profile tamper in a new base cannot inherit the prior qualification', async () => {
    fixture.commitCloseout();
    const accepted = await validateFixture(fixture);
    const before = fs.readFileSync(fixture.rootReceiptPath);
    fixture.git(['checkout', '-B', 'checker-tamper', fixture.sourceCommit]);
    fixture.git(['update-ref', 'refs/remotes/origin/master', fixture.sourceCommit]);
    const profilePath = path.join(fixture.repoDir, 'scripts/delivery/project-closeout-profile.js');
    fs.appendFileSync(profilePath, '\n// synthetic checker profile drift fixture\n');
    fixture.git(['add', 'scripts/delivery/project-closeout-profile.js']);
    fixture.git(['commit', '-m', 'tamper v2 checker profile fixture']);
    const tamperedBase = fixture.git(['rev-parse', 'HEAD']);
    fixture.git(['update-ref', 'refs/remotes/origin/master', tamperedBase]);
    fixture.commitCloseout();
    const snapshots = snapshotDependencies(fixture);
    await expect(validateProjectCloseoutCandidate({
      cwd: fixture.repoDir,
      acceptanceClass: PROJECT_CLOSEOUT_V2_CLASS,
      captureCandidateImpl: fixture.captureCandidate,
      readRemote: fixture.readRemote,
      now: () => accepted.nowValue + 1,
      bootIdImpl: () => accepted.boot,
      snapshotImpl: snapshots.snapshotImpl,
      runSnapshotProcessImpl: snapshots.runSnapshotProcessImpl
    })).rejects.toThrow(/No registered historical full qualification/);
    expect(snapshots.state.modes).toEqual([]);
    expect(createProjectCloseoutStore({ commonDir: fixture.commonDir }).listEvidence()).toEqual([
      accepted.evidenceId
    ]);
    expect(fs.readFileSync(fixture.rootReceiptPath)).toEqual(before);
  });

  test('keeps v2 evidence in its common-directory namespace and preserves pending source ownership on downgrade refusal', async () => {
    fixture.commitCloseout();
    const issued = await validateFixture(fixture);
    const v2Store = createProjectCloseoutStore({ commonDir: fixture.commonDir });
    const v1Store = createAdminStore({ commonDir: fixture.commonDir });
    const evidence = v2Store.readEvidence(issued.evidenceId);
    expect(v1Store.hasEvidence(evidence.evidenceId)).toBe(false);

    const otherRepo = path.join(fixture.rootDir, 'other-scope');
    fs.mkdirSync(otherRepo, { mode: 0o700 });
    gitRun(otherRepo, ['init', '-b', 'master']);
    fs.writeFileSync(path.join(otherRepo, 'scope.txt'), 'unrelated repository scope\n', { mode: 0o600 });
    gitRun(otherRepo, ['add', 'scope.txt']);
    gitRun(otherRepo, ['commit', '-m', 'other scope']);
    const otherCommon = gitRun(otherRepo, ['rev-parse', '--path-format=absolute', '--git-common-dir']).trim();
    fs.chmodSync(path.join(otherRepo, '.git'), 0o700);
    expect(createProjectCloseoutStore({ commonDir: otherCommon }).hasEvidence(evidence.evidenceId)).toBe(false);

    const journal = createSourceJournal({ cwd: fixture.repoDir, commonDir: fixture.commonDir });
    const candidate = fixture.captureCandidate();
    const pin = { repo: evidence.repository, head: candidate.head, tree: candidate.candidateTree,
      branch: 'master', base: 'master', baseOid: candidate.comparisonBase };
    const accepted = { runId: evidence.validationRunId, fingerprint: evidence.fingerprint,
      candidateTree: evidence.tree, comparisonBase: evidence.comparisonBase,
      policy: evidence.acceptanceClass, receiptId: evidence.evidenceId };
    const pending = journal.begin('push', pin, null, sha256('unresolved fixture ownership'), accepted, {});
    const before = journal.read(pending.operationId);
    expect(before.outcome).toBe(null);
    expect(() => validateAdminSelection({ kind: 'admin', acceptanceClass: PROJECT_CLOSEOUT_V2_CLASS,
      evidenceId: evidence.evidenceId })).toThrow('Source acceptance refused.');
    expect(journal.read(pending.operationId)).toEqual(before);
    expect(journal.status().some(operation => operation.operationId === pending.operationId && operation.outcome === null)).toBe(true);
    expect(v2Store.hasEvidence(evidence.evidenceId)).toBe(true);
    expect(() => journal.begin('push', pin, null, sha256('attempted downgrade operation'), accepted, {})).toThrow();
    expect(journal.read(pending.operationId)).toEqual(before);
  });
});
