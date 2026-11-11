'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { once } = require('events');
const { execFileSync } = require('child_process');
const {
  validateAdminCandidate,
  verifyAdminAcceptance,
  RELEASE_RESERVATION_CLASS,
  PROJECT_CLOSEOUT_CLASS,
  MAX_ADMIN_LIFETIME_MS
} = require('../scripts/delivery/admin-acceptance');
const { createAdminStore, contentHash, canonicalJsonString } = require('../scripts/delivery/admin-store');
const { formatLedgerEntry } = require('../lib/services/release-ledger');
const { receiptStore } = require('../scripts/local-ci/gate-receipt');
const { ALL_STAGE_COMMANDS, commandIdentity } = require('../scripts/local-ci/command-manifest');
const { sourceIdentity } = require('../scripts/local-ci/candidate-inputs');
const { expectedIndex, parseProjectMetadata } = require('../scripts/check-project-docs');
const { adminProfileCommandTokens } = require('../scripts/local-ci/admin-profile');
const { DUAL_IMAGE_REPOSITORIES } = require('../lib/services/release-ledger');
const { checkReleaseAvailability } = require('../scripts/delivery/admin-acceptance-private');
const { runPrePush } = require('../scripts/local-ci/pre-push');
const { runCommitChecks } = require('../scripts/local-ci/commit-checks');

function digest(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function makeFixture() {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'admin-acceptance-test-'));
  const repoDir = path.join(rootDir, 'repo');
  fs.mkdirSync(repoDir, { mode: 0o700 });
  const git = args => execFileSync('/usr/bin/git', args, {
    cwd: repoDir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
    env: { PATH: '/usr/bin:/bin', LC_ALL: 'C', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_AUTHOR_NAME: 'Marcos Santanna', GIT_COMMITTER_NAME: 'Marcos Santanna',
      GIT_AUTHOR_EMAIL: '2573094+mv2sa@users.noreply.github.com', GIT_COMMITTER_EMAIL: '2573094+mv2sa@users.noreply.github.com' }
  }).trim();
  git(['init', '-b', 'master']);
  git(['remote', 'add', 'origin', 'https://github.com/owner/repo.git']);
  fs.mkdirSync(path.join(repoDir, 'docs/projects'), { recursive: true, mode: 0o700 });
  const baseEntry = {
    version: '1.0.0', revision: '0'.repeat(40),
    reserved_at: '2026-01-01T00:00:00Z', reserved_by: 'fixture'
  };
  fs.writeFileSync(path.join(repoDir, 'release-ledger.jsonl'), `${formatLedgerEntry(baseEntry)}\n`);
  const tracker = [
    '---', 'project: "Fixture Project"', 'description: "A delivery test project"',
    'status: active', 'current: "Initial milestone"', 'next: "Reserve release"',
    'updated: "2026-01-01"', 'availability: "current"',
    'availability_note: "Current test fixture"', '---', '# Fixture Project', '', 'Root milestone history.'
  ].join('\n');
  fs.writeFileSync(path.join(repoDir, 'docs/projects/project-fixture.md'), tracker);
  const framing = '# Projects\n\n<!-- project-index:start -->\n<!-- project-index:end -->\n\nRetained project index framing.\n';
  const baseIndex = expectedIndex(framing, [{
    ...parseProjectMetadata(tracker, 'project-fixture.md'), fileName: 'project-fixture.md'
  }]);
  fs.writeFileSync(path.join(repoDir, 'docs/projects/README.md'), baseIndex);
  fs.writeFileSync(path.join(repoDir, 'src.js'), 'module.exports = "base";\n');
  git(['add', '.']);
  git(['commit', '-m', 'base']);
  const baseCommit = git(['rev-parse', 'HEAD']);
  const baseTree = git(['rev-parse', 'HEAD^{tree}']);
  git(['update-ref', 'refs/remotes/origin/master', baseCommit]);
  git(['checkout', '-b', 'feature']);
  fs.writeFileSync(path.join(repoDir, 'src.js'), 'module.exports = "reviewed source";\n');
  git(['commit', '-am', 'reviewed source']);
  const sourceHead = git(['rev-parse', 'HEAD']);
  const sourceTree = git(['rev-parse', 'HEAD^{tree}']);
  const sourceCommit = git(['commit-tree', sourceTree, '-p', baseCommit, '-m', 'source squash F']);
  const gitDir = git(['rev-parse', '--absolute-git-dir']);
  const commonDir = git(['rev-parse', '--path-format=absolute', '--git-common-dir']);
  fs.chmodSync(gitDir, 0o700);

  const rootSource = sourceIdentity(repoDir);
  const rootRunId = crypto.randomUUID();
  const bootId = crypto.randomUUID();
  const times = { startedAt: Date.now() - 15000, endedAt: Date.now() - 10000 };
  const components = {
    sourceDigest: rootSource.sourceDigest,
    policyDigest: digest('root-policy'),
    dependencyDigest: digest('qualified-dependencies'),
    toolchainDigest: digest('qualified-toolchain'),
    environmentDigest: digest('qualified-environment')
  };
  const rootFingerprint = digest(JSON.stringify({ rootRunId, sourceHead, sourceTree, baseCommit, components }));
  const fullCommands = ALL_STAGE_COMMANDS.map(commandIdentity);
  const receipt = {
    version: 1, status: 'passed', runId: rootRunId, fingerprint: rootFingerprint,
    candidateTree: rootSource.candidateTree, ...components, comparisonBase: baseCommit,
    startedAt: times.startedAt, endedAt: times.endedAt, bootId,
    commands: fullCommands.map(id => ({ id, status: 'pass' }))
  };
  const gate = receiptStore(repoDir);
  gate.publish(receipt);

  const review = {
    version: 1, policy: 'local-independent-v1', status: 'terminal', disposition: 'approve',
    report: 'The exact source tree and delivery constraints were independently reviewed.',
    repo: 'owner/repo', head: sourceHead, tree: sourceTree, baseOid: baseCommit,
    fingerprint: rootFingerprint, runId: rootRunId,
    reviewerIdentity: 'reviewer-user', reviewerSession: 'reviewer-session',
    operatorIdentity: 'operator-user', operatorSession: 'operator-session',
    authorIdentity: 'author-user', authorSession: 'author-session'
  };
  const reviewDir = path.join(rootDir, 'review');
  fs.mkdirSync(reviewDir, { mode: 0o700 });
  const reviewPath = path.join(reviewDir, 'terminal.json');
  const reviewBytes = Buffer.from(JSON.stringify(review));
  fs.writeFileSync(reviewPath, reviewBytes, { mode: 0o600, flag: 'wx' });
  const reviewDigest = digest(reviewBytes);
  const rootBody = {
    version: 1, kind: 'delivery-admin-anchor', mergeOperationId: 'a'.repeat(32),
    sourceCommit, sourceTree, baseOid: baseCommit, repo: 'owner/repo', branch: 'feature', base: 'master',
    rootReceipt: {
      receiptSha256: digest(JSON.stringify(receipt)), rawReceipt: JSON.stringify(receipt),
      startedAt: receipt.startedAt, endedAt: receipt.endedAt, runId: rootRunId, bootId,
      fingerprint: rootFingerprint, head: sourceHead, candidateTree: rootSource.candidateTree,
      comparisonBase: baseCommit, ...components
    },
    sourceAcceptance: {
      runId: rootRunId, fingerprint: rootFingerprint,
      candidateTree: rootSource.candidateTree, comparisonBase: baseCommit
    },
    review: {
      artifactSha256: reviewDigest, artifactContents: reviewBytes.toString('utf8'),
      reviewerIdentity: review.reviewerIdentity, reviewerSession: review.reviewerSession,
      operatorIdentity: review.operatorIdentity, operatorSession: review.operatorSession,
      authorIdentity: review.authorIdentity, authorSession: review.authorSession
    },
    proof: {
      repo: 'owner/repo', head: sourceHead, tree: sourceTree, branch: 'feature', base: 'master',
      baseOid: baseCommit, number: 40, mergedCommit: sourceCommit, mergedTree: sourceTree, parent: baseCommit
    },
    originContext: { cwd: repoDir, gitDir, commonDir, bootId, createdAt: Date.now() - 5000 }
  };
  const anchor = { anchorId: contentHash(rootBody), ...rootBody };
  const store = createAdminStore({ commonDir });
  store.writeAnchor(anchor);

  const captureCandidateImpl = () => {
    const source = sourceIdentity(repoDir);
    const head = git(['rev-parse', 'HEAD']);
    const comparisonBase = git(['rev-parse', '--verify', 'origin/master^{commit}']);
    const fields = { head, candidateTree: source.candidateTree, comparisonBase,
      sourceDigest: source.sourceDigest,
      policyDigest: components.policyDigest,
      dependencyDigest: components.dependencyDigest,
      toolchainDigest: components.toolchainDigest,
      environmentDigest: components.environmentDigest };
    return { ...fields, fingerprint: digest(JSON.stringify(fields)),
      execution: { git: '/usr/bin/git', docker: '/usr/bin/docker' }, environment: { PATH: '/usr/bin:/bin' } };
  };
  const availabilityCheckImpl = ({ version, revision, now: checkNow, boot: checkBoot }) => ({
    version: 1,
    releaseVersion: version,
    releaseRevision: revision,
    checkedAt: checkNow(),
    boot: checkBoot,
    gitTagExists: false,
    imageResults: DUAL_IMAGE_REPOSITORIES.map(repository => ({ repository, exists: false }))
  });
  const snapshotImpl = async () => {
    const directory = path.join(rootDir, `snapshot-${crypto.randomUUID()}`);
    const checkout = path.join(directory, 'checkout');
    fs.mkdirSync(checkout, { recursive: true, mode: 0o700 });
    let cleanups = 0;
    return {
      cwd: checkout,
      verify: () => true,
      cleanup: () => { cleanups++; fs.rmSync(directory, { recursive: true, force: true }); }
    };
  };
  const state = { runnerModes: [], cleanupCalls: 0, availabilityCalls: 0, abortAfterRun: null,
    reportTransform: null, mutateDuringRun: null };
  const runSnapshotProcessImpl = async request => {
    state.runnerModes.push(request.mode);
    expect(fs.statSync(request.adminBindingPath).mode & 0o777).toBe(0o600);
    expect(JSON.parse(fs.readFileSync(request.adminBindingPath, 'utf8'))).toEqual(request.adminBinding);
    const child = spawn(process.execPath, ['-e', 'process.stdin.resume()'], {
      detached: true, stdio: ['pipe', 'ignore', 'ignore']
    });
    const release = request.registerConsumer({ pid: child.pid });
    child.stdin.end();
    await once(child, 'close');
    release();
    let report = {
      acceptanceClass: request.adminBinding.acceptanceClass,
      commands: [...request.adminBinding.commands],
      results: request.adminBinding.commands.map(id => ({
        id, status: 'pass', exitCode: 0, signal: null, durationMs: 1
      })),
      wallTimeMs: request.adminBinding.commands.length,
      fullRun: false, receiptPublished: false, authority: false
    };
    if (state.reportTransform) report = state.reportTransform(report);
    if (state.mutateDuringRun) state.mutateDuringRun();
    if (state.abortAfterRun) state.abortAfterRun();
    return report;
  };
  const baseOptions = extra => ({
    cwd: repoDir, anchorId: anchor.anchorId, acceptanceClass: RELEASE_RESERVATION_CLASS,
    fsImpl: fs, captureCandidateImpl, snapshotImpl, runSnapshotProcessImpl,
    checkAvailabilityImpl: input => { state.availabilityCalls++; return availabilityCheckImpl(input); },
    now: () => Date.now(), bootIdImpl: () => bootId,
    ...extra
  });
  return {
    rootDir, repoDir, gitDir, commonDir, anchor, baseCommit, baseTree, sourceCommit,
    sourceHead, sourceTree, rootRunId, bootId, receipt, components, git,
    captureCandidateImpl, snapshotImpl, runSnapshotProcessImpl, state, store,
    baseOptions, reviewPath, rootCandidate: rootSource
  };
}

function commitReleaseCandidate(fixture) {
  const git = fixture.git;
  git(['checkout', '-B', 'admin-release', fixture.sourceCommit]);
  git(['update-ref', 'refs/remotes/origin/master', fixture.sourceCommit]);
  const entry = {
    version: '1.0.1', revision: fixture.sourceCommit,
    reserved_at: new Date().toISOString(), reserved_by: 'fixture-operator'
  };
  fs.appendFileSync(path.join(fixture.repoDir, 'release-ledger.jsonl'), `${formatLedgerEntry(entry)}\n`);
  git(['add', 'release-ledger.jsonl']);
  git(['commit', '-m', 'reserve 1.0.1']);
  return { entry, head: git(['rev-parse', 'HEAD']), tree: git(['rev-parse', 'HEAD^{tree}']) };
}

function commitCloseoutCandidate(fixture, base) {
  const git = fixture.git;
  git(['checkout', '-B', 'admin-closeout', base]);
  git(['update-ref', 'refs/remotes/origin/master', base]);
  const trackerPath = path.join(fixture.repoDir, 'docs/projects/project-fixture.md');
  const tracker = fs.readFileSync(trackerPath, 'utf8')
    .replace('status: active', 'status: complete')
    .replace('current: "Initial milestone"', 'current: "Completed closeout"')
    .replace('next: "Reserve release"', 'next: "None"')
    .replace('updated: "2026-01-01"', 'updated: "2026-02-01"') + '\n\n## Closeout evidence\n- Final delivery verified.';
  fs.writeFileSync(trackerPath, tracker);
  const readmePath = path.join(fixture.repoDir, 'docs/projects/README.md');
  const baseReadme = fs.readFileSync(readmePath, 'utf8');
  const projects = [{ ...parseProjectMetadata(tracker, 'project-fixture.md'), fileName: 'project-fixture.md' }];
  fs.writeFileSync(readmePath, expectedIndex(baseReadme, projects));
  git(['add', 'docs/projects/']);
  git(['commit', '-m', 'project closeout']);
  return { head: git(['rev-parse', 'HEAD']), tree: git(['rev-parse', 'HEAD^{tree}']) };
}

function reportResultTransform(result, change) {
  const copy = structuredClone(result);
  change(copy);
  return copy;
}

describe('delivery-admin-acceptance', () => {
  let fixture;
  beforeEach(() => { fixture = makeFixture(); });
  afterEach(() => { if (fixture?.rootDir) fs.rmSync(fixture.rootDir, { recursive: true, force: true }); });

  test('runs release validation through the fixed snapshot mode, stores real outcomes and verifies with a fresh candidate', async () => {
    const committed = commitReleaseCandidate(fixture);
    const result = await validateAdminCandidate(fixture.baseOptions());
    expect(result).toMatchObject({ evidenceId: expect.stringMatching(/^[a-f0-9]{64}$/), authority: false,
      captureMetrics: { schemaVersion: 1, durationUnit: 'ms', captureCount: 3, completedCaptureCount: 3 } });
    expect(result.captureMetrics.captures.map(item => item.phase)).toEqual([
      'initialCandidate', 'publicationCandidate', 'evidenceFenceCandidate'
    ]);
    expect(fixture.state.runnerModes).toEqual(['admin-release-reservation-v1']);
    expect(fixture.state.availabilityCalls).toBe(2);
    const evidence = fixture.store.readEvidence(result.evidenceId);
    expect(evidence).not.toHaveProperty('captureMetrics');
    expect(evidence).toMatchObject({
      kind: 'administrative-acceptance', acceptanceClass: RELEASE_RESERVATION_CLASS,
      head: committed.head, tree: committed.tree, comparisonBase: fixture.sourceCommit,
      predecessorOperationId: null, predecessorEvidenceId: null, status: 'passed'
    });
    expect(evidence.commands).toEqual(adminProfileCommandTokens(RELEASE_RESERVATION_CLASS));
    expect(evidence.outcomes).toHaveLength(evidence.commands.length);
    expect(evidence.outcomes.every(item => item.status === 'pass' && item.exitCode === 0 && item.signal === null)).toBe(true);
    expect(evidence.availability).toMatchObject({ releaseVersion: '1.0.1', gitTagExists: false });
    expect(verifyAdminAcceptance({ cwd: fixture.repoDir, evidenceId: result.evidenceId,
      candidate: fixture.captureCandidateImpl(), captureCandidateImpl: fixture.captureCandidateImpl,
      bootIdImpl: () => fixture.bootId }).valid).toBe(true);
  });

  test('allows project closeout directly from F without release availability checks', async () => {
    const committed = commitCloseoutCandidate(fixture, fixture.sourceCommit);
    const result = await validateAdminCandidate(fixture.baseOptions({ acceptanceClass: PROJECT_CLOSEOUT_CLASS }));
    const evidence = fixture.store.readEvidence(result.evidenceId);
    expect(fixture.state.runnerModes).toEqual(['admin-project-closeout-v1']);
    expect(fixture.state.availabilityCalls).toBe(0);
    expect(evidence).toMatchObject({ acceptanceClass: PROJECT_CLOSEOUT_CLASS,
      head: committed.head, comparisonBase: fixture.sourceCommit, predecessorProof: null, availability: null });
  });

  test('allows revalidation and a corrected unmerged reservation before direct closeout from F', async () => {
    commitReleaseCandidate(fixture);
    const first = await validateAdminCandidate(fixture.baseOptions());
    const second = await validateAdminCandidate(fixture.baseOptions());
    expect(second.evidenceId).not.toBe(first.evidenceId);

    fixture.git(['checkout', '-B', 'corrected-release', fixture.sourceCommit]);
    fixture.git(['update-ref', 'refs/remotes/origin/master', fixture.sourceCommit]);
    fs.appendFileSync(path.join(fixture.repoDir, 'release-ledger.jsonl'), `${formatLedgerEntry({
      version: '1.0.1', revision: fixture.sourceCommit,
      reserved_at: new Date().toISOString(), reserved_by: 'corrected-operator'
    })}\n`);
    fixture.git(['add', 'release-ledger.jsonl']);
    fixture.git(['commit', '-m', 'correct unmerged reservation']);
    const corrected = await validateAdminCandidate(fixture.baseOptions());
    expect(corrected.evidenceId).not.toBe(first.evidenceId);

    commitCloseoutCandidate(fixture, fixture.sourceCommit);
    const closeout = await validateAdminCandidate(fixture.baseOptions({ acceptanceClass: PROJECT_CLOSEOUT_CLASS }));
    expect(fixture.store.readEvidence(closeout.evidenceId)).toMatchObject({
      acceptanceClass: PROJECT_CLOSEOUT_CLASS, comparisonBase: fixture.sourceCommit,
      predecessorOperationId: null, predecessorEvidenceId: null
    });
  }, 15000);

  test.each([
    ['missing', report => { report.results.pop(); }],
    ['reordered', report => { report.results.reverse(); }],
    ['duplicate', report => { report.results[1].id = report.results[0].id; }],
    ['failed', report => { report.results[0].status = 'fail'; }],
    ['signalled', report => { report.results[0].signal = 'SIGTERM'; }]
  ])('does not issue evidence for %s profile outcomes', async (_name, mutate) => {
    commitReleaseCandidate(fixture);
    fixture.state.reportTransform = report => reportResultTransform(report, mutate);
    await expect(validateAdminCandidate(fixture.baseOptions())).rejects.toThrow();
    expect(fixture.store.listEvidence()).toEqual([]);
    expect(fs.existsSync(path.join(fixture.gitDir, 'ex02-full-gate', 'lock'))).toBe(false);
  });

  test('does not issue evidence when the qualified toolchain drifts during snapshot execution', async () => {
    commitReleaseCandidate(fixture);
    let captures = 0;
    const capture = () => {
      const value = fixture.captureCandidateImpl();
      if (++captures >= 2) value.toolchainDigest = digest('drifted-toolchain');
      return value;
    };
    await expect(validateAdminCandidate(fixture.baseOptions({ captureCandidateImpl: capture })))
      .rejects.toThrow(/candidate drifted|toolchainDigest changed/);
    expect(fixture.store.listEvidence()).toEqual([]);
  });

  test('does not issue evidence on cancellation or root receipt/run revocation during execution', async () => {
    commitReleaseCandidate(fixture);
    const controller = new AbortController();
    fixture.state.abortAfterRun = () => controller.abort();
    await expect(validateAdminCandidate(fixture.baseOptions({ signal: controller.signal }))).rejects.toThrow(/cancelled/);
    expect(fixture.store.listEvidence()).toEqual([]);

    fixture.state.abortAfterRun = null;
    fixture.state.mutateDuringRun = () => {
      fs.writeFileSync(path.join(fixture.gitDir, 'ex02-full-gate', 'current.json'),
        JSON.stringify({ ...fixture.receipt, status: 'failed' }), { mode: 0o600 });
    };
    await expect(validateAdminCandidate(fixture.baseOptions())).rejects.toThrow(/full-gate receipt changed/);
    expect(fixture.store.listEvidence()).toEqual([]);
  });

  test('run.json reuse metadata is not authority and may change while the original receipt remains exact', async () => {
    commitReleaseCandidate(fixture);
    const receiptPath = path.join(fixture.gitDir, 'ex02-full-gate', 'current.json');
    const originalReceipt = fs.readFileSync(receiptPath);
    const runPath = path.join(fixture.gitDir, 'ex02-full-gate', 'run.json');
    fs.writeFileSync(runPath, JSON.stringify({ status: 'passed' }), { mode: 0o600, flag: 'wx' });
    fixture.state.mutateDuringRun = () => fs.writeFileSync(runPath, JSON.stringify({
      status: 'reused', runId: crypto.randomUUID(), changedAt: Date.now()
    }), { mode: 0o600 });

    const result = await validateAdminCandidate(fixture.baseOptions());
    expect(result.authority).toBe(false);
    expect(fs.readFileSync(receiptPath).equals(originalReceipt)).toBe(true);
    expect(fixture.store.readEvidence(result.evidenceId).status).toBe('passed');
  });

  test('refuses boot changes, clock reversal and expired root receipts before issuing evidence', async () => {
    commitReleaseCandidate(fixture);
    await expect(validateAdminCandidate(fixture.baseOptions({ bootIdImpl: () => crypto.randomUUID() })))
      .rejects.toThrow(/boot identity changed/);
    expect(fixture.store.listEvidence()).toEqual([]);

    let calls = 0;
    const time = Date.now();
    const backwards = () => (++calls >= 5 ? time - 1 : time);
    await expect(validateAdminCandidate(fixture.baseOptions({ now: backwards })))
      .rejects.toThrow(/Clock moved backwards/);
    expect(fixture.store.listEvidence()).toEqual([]);

    await expect(validateAdminCandidate(fixture.baseOptions({ now: () => Date.now() + 86400001 })))
      .rejects.toThrow(/expired|root acceptance/);
    expect(fixture.store.listEvidence()).toEqual([]);
  });

  test('retains the root exclusion and publishes no evidence after confirmed storage failure', async () => {
    commitReleaseCandidate(fixture);
    fixture.state.mutateDuringRun = () => {
      const lock = path.join(fixture.commonDir, 'delivery-admin-v1', 'publisher.lock');
      fs.mkdirSync(lock, { mode: 0o700 });
    };
    await expect(validateAdminCandidate(fixture.baseOptions())).rejects.toThrow(/publisher is active|EEXIST|exists/);
    expect(fs.existsSync(fixture.store.evidenceDir) ? fs.readdirSync(fixture.store.evidenceDir) : []).toEqual([]);
    expect(fs.existsSync(path.join(fixture.gitDir, 'ex02-full-gate', 'lock'))).toBe(false);
  });

  test('refuses origin checkout relocation during the profile run and retains the moved owner lock', async () => {
    commitReleaseCandidate(fixture);
    const relocated = `${fixture.repoDir}-relocated`;
    fixture.state.mutateDuringRun = () => fs.renameSync(fixture.repoDir, relocated);
    await expect(validateAdminCandidate(fixture.baseOptions())).rejects.toThrow();
    expect(fs.existsSync(path.join(relocated, '.git', 'ex02-full-gate', 'lock'))).toBe(true);
    const evidenceDirectory = path.join(relocated, '.git', 'delivery-admin-v1', 'evidence');
    expect(fs.existsSync(evidenceDirectory) ? fs.readdirSync(evidenceDirectory) : []).toEqual([]);
  });

  test('refuses an unrelated parent and unknown/colliding release availability before snapshot execution', async () => {
    fixture.git(['checkout', '-B', 'unrelated-base', fixture.sourceCommit]);
    fs.writeFileSync(path.join(fixture.repoDir, 'unrelated.txt'), 'unrelated advance\n');
    fixture.git(['add', 'unrelated.txt']);
    fixture.git(['commit', '-m', 'unrelated base advance']);
    const fakeBase = fixture.git(['rev-parse', 'HEAD']);
    fixture.git(['update-ref', 'refs/remotes/origin/master', fakeBase]);
    fs.appendFileSync(path.join(fixture.repoDir, 'release-ledger.jsonl'), `${formatLedgerEntry({
      version: '1.0.1', revision: fixture.sourceCommit,
      reserved_at: new Date().toISOString(), reserved_by: 'fixture-operator'
    })}\n`);
    fixture.git(['add', 'release-ledger.jsonl']);
    fixture.git(['commit', '-m', 'reserve on unrelated base']);
    await expect(validateAdminCandidate(fixture.baseOptions())).rejects.toThrow(/current pinned comparison base/);
    expect(fixture.state.runnerModes).toEqual([]);

    fixture.git(['checkout', '-B', 'admin-release', fixture.sourceCommit]);
    fixture.git(['update-ref', 'refs/remotes/origin/master', fixture.sourceCommit]);
    const entryLine = fs.readFileSync(path.join(fixture.repoDir, 'release-ledger.jsonl'), 'utf8');
    fs.writeFileSync(path.join(fixture.repoDir, 'release-ledger.jsonl'), `${entryLine}${formatLedgerEntry({
      version: '1.0.1', revision: fixture.sourceCommit, reserved_at: new Date().toISOString(), reserved_by: 'fixture-operator'
    })}\n`);
    fixture.git(['add', 'release-ledger.jsonl']);
    fixture.git(['commit', '-m', 'reserve after reset']);
    fixture.state.runnerModes.length = 0;
    const collision = ({ version, now, boot }) => ({ version: 1, releaseVersion: version,
      checkedAt: now(), boot, gitTagExists: true,
      imageResults: DUAL_IMAGE_REPOSITORIES.map(repository => ({ repository, exists: false })) });
    await expect(validateAdminCandidate(fixture.baseOptions({ checkAvailabilityImpl: collision })))
      .rejects.toThrow(/availability/);
    expect(fixture.store.listEvidence()).toEqual([]);
    expect(fixture.state.runnerModes).toEqual([]);
  });

  test('requires a current supplied candidate and refuses source or root-context drift at the synchronous fence', async () => {
    const committed = commitReleaseCandidate(fixture);
    const result = await validateAdminCandidate(fixture.baseOptions());
    expect(() => verifyAdminAcceptance({ cwd: fixture.repoDir, evidenceId: result.evidenceId,
      bootIdImpl: () => fixture.bootId })).toThrow(/locally captured candidate/);
    const fresh = fixture.captureCandidateImpl();
    expect(() => verifyAdminAcceptance({ cwd: fixture.repoDir, evidenceId: result.evidenceId,
      candidate: { ...fresh, head: 'f'.repeat(40) }, captureCandidateImpl: fixture.captureCandidateImpl,
      bootIdImpl: () => fixture.bootId })).toThrow(/Fresh qualified candidate identity/);
    expect(committed.head).toBe(fresh.head);
  });

  test('verifyAdminAcceptance owns one root lock, invokes the synchronous outgoing-context callback once, and recaptures', async () => {
    commitReleaseCandidate(fixture);
    const result = await validateAdminCandidate(fixture.baseOptions());
    const inputCandidate = fixture.captureCandidateImpl();
    let captures = 0;
    const capture = () => { captures++; return fixture.captureCandidateImpl(); };
    const callback = jest.fn(fresh => ({ ok: fresh.head === inputCandidate.head }));
    let lockCalls = 0;
    const verify = verifyAdminAcceptance({
      cwd: fixture.repoDir,
      evidenceId: result.evidenceId,
      candidate: inputCandidate,
      captureCandidateImpl: capture,
      validateCandidate: callback,
      receiptStoreImpl: cwd => {
        const store = receiptStore(cwd);
        return { ...store, lock: options => { lockCalls++; return store.lock(options); } };
      },
      bootIdImpl: () => fixture.bootId
    });
    expect(verify).toMatchObject({ valid: true, authority: false, verifiedCandidate: inputCandidate });
    expect(callback).toHaveBeenCalledTimes(1);
    expect(captures).toBe(2);
    expect(verify.captureMetrics).toMatchObject({ schemaVersion: 1, durationUnit: 'ms', captureCount: 2,
      completedCaptureCount: 2 });
    expect(verify.captureMetrics.captures.map(item => item.phase)).toEqual(['freshCandidate', 'outgoingFenceCandidate']);
    expect(lockCalls).toBe(1);

    expect(() => verifyAdminAcceptance({
      cwd: fixture.repoDir, evidenceId: result.evidenceId, candidate: inputCandidate,
      captureCandidateImpl: fixture.captureCandidateImpl,
      validateCandidate: () => Promise.resolve({ ok: true }),
      bootIdImpl: () => fixture.bootId
    })).toThrow(/must not return a promise/);
  });

  test('invalid measurement clocks do not change admission and capture failures retain their original exception', async () => {
    commitReleaseCandidate(fixture);
    const result = await validateAdminCandidate(fixture.baseOptions());
    const candidate = fixture.captureCandidateImpl();
    const invalidClock = () => { throw new Error('private measurement clock detail'); };
    const verified = verifyAdminAcceptance({ cwd: fixture.repoDir, evidenceId: result.evidenceId, candidate,
      captureCandidateImpl: fixture.captureCandidateImpl, bootIdImpl: () => fixture.bootId, metricsClock: invalidClock });
    expect(verified.valid).toBe(true);
    expect(verified.captureMetrics.captureCount).toBe(2);
    expect(verified.captureMetrics.captures.every(item => item.timingStatus === 'unknown' && item.durationMs === null)).toBe(true);
    expect(JSON.stringify(verified.captureMetrics)).not.toContain('private measurement clock detail');

    const primary = new Error('primary candidate capture failure');
    let observed;
    try {
      verifyAdminAcceptance({ cwd: fixture.repoDir, evidenceId: result.evidenceId, candidate,
        captureCandidateImpl: () => { throw primary; }, bootIdImpl: () => fixture.bootId,
        metricsClock: invalidClock });
    } catch (error) { observed = error; }
    expect(observed).toBe(primary);
  });

  test.each([RELEASE_RESERVATION_CLASS, PROJECT_CLOSEOUT_CLASS])('the actual %s engine/verifier composes with fresh outgoing Git context checks', async acceptanceClass => {
    if (acceptanceClass === RELEASE_RESERVATION_CLASS) commitReleaseCandidate(fixture);
    else commitCloseoutCandidate(fixture, fixture.sourceCommit);
    const issued = await validateAdminCandidate(fixture.baseOptions({ acceptanceClass }));
    const captured = fixture.captureCandidateImpl();
    const receiptPath = path.join(fixture.gitDir, 'ex02-full-gate/current.json');
    const before = fs.readFileSync(receiptPath);
    const contexts = jest.fn(input => runCommitChecks(input));
    const ensureFullGateImpl = jest.fn(() => { throw new Error('Administrative selection must not execute the full gate.'); });
    const verifier = jest.fn(options => verifyAdminAcceptance({ ...options, bootIdImpl: () => fixture.bootId }));
    const result = await runPrePush({ cwd: fixture.repoDir,
      input: `refs/heads/admin ${captured.head} refs/heads/admin ${'0'.repeat(40)}\n`,
      captureCandidateImpl: fixture.captureCandidateImpl, contextChecksImpl: contexts, ensureFullGateImpl,
      verifyAdminAcceptanceImpl: verifier, acceptanceSelection: { kind: 'admin', acceptanceClass, evidenceId: issued.evidenceId } });
    expect(result).toMatchObject({ ok: true, tree: captured.candidateTree, gate: { success: true,
      fullRun: false, receiptPublished: false, acceptanceClass, evidenceId: issued.evidenceId,
      verifiedCandidate: captured } });
    expect(contexts).toHaveBeenCalledTimes(1);
    expect(verifier).toHaveBeenCalledTimes(1);
    expect(ensureFullGateImpl).not.toHaveBeenCalled();
    expect(fs.readFileSync(receiptPath)).toEqual(before);
    expect(fs.existsSync(path.join(fixture.gitDir, 'ex02-full-gate/lock'))).toBe(false);
  });

  test('the original exclusion remains owned through the final evidence-publication capture', async () => {
    commitReleaseCandidate(fixture);
    let captures = 0;
    const result = await validateAdminCandidate(fixture.baseOptions({ captureCandidateImpl: () => {
      captures++;
      expect(fs.existsSync(path.join(fixture.gitDir, 'ex02-full-gate/lock'))).toBe(true);
      return fixture.captureCandidateImpl();
    } }));
    expect(captures).toBe(3);
    expect(fixture.store.readEvidence(result.evidenceId).status).toBe('passed');
    expect(fs.existsSync(path.join(fixture.gitDir, 'ex02-full-gate/lock'))).toBe(false);
  });

  test('cancellation in the final synchronous publication capture issues no evidence', async () => {
    commitReleaseCandidate(fixture);
    const controller = new AbortController();
    let captures = 0;
    await expect(validateAdminCandidate(fixture.baseOptions({ signal: controller.signal, captureCandidateImpl: () => {
      if (++captures === 3) controller.abort();
      return fixture.captureCandidateImpl();
    } }))).rejects.toThrow(/cancelled/);
    expect(fixture.store.listEvidence()).toEqual([]);
  });

  test('refuses previous evidence reuse and never extends the one-hour lifetime', async () => {
    commitReleaseCandidate(fixture);
    const result = await validateAdminCandidate(fixture.baseOptions());
    const evidence = fixture.store.readEvidence(result.evidenceId);
    expect(evidence.times.expiresAt).toBeLessThanOrEqual(evidence.times.startedAt + MAX_ADMIN_LIFETIME_MS);
    expect(() => verifyAdminAcceptance({ cwd: fixture.repoDir, evidenceId: result.evidenceId,
      candidate: fixture.captureCandidateImpl(), captureCandidateImpl: fixture.captureCandidateImpl,
      bootIdImpl: () => fixture.bootId,
      now: () => evidence.times.expiresAt + 1 })).toThrow(/expired|lifetime/);
  });

  test('release availability reuses strict Git/GHCR authorities for both image repositories and fails closed', () => {
    const calls = [];
    const execImpl = (command, args) => {
      calls.push({ command, args });
      if (command === 'git') return { status: 0, stdout: '', stderr: '' };
      const repository = args.at(-1).slice(0, -':1.0.1'.length);
      return { status: 1, stdout: '', stderr: `ERROR: ${repository}:1.0.1: not found\n` };
    };
    const result = checkReleaseAvailability({
      candidate: { execution: { git: '/usr/bin/git', docker: '/usr/bin/docker' } },
      version: '1.0.1', revision: fixture.sourceCommit, anchorRevision: fixture.sourceCommit,
      cwd: fixture.repoDir, now: () => 10, boot: fixture.bootId, execImpl
    });
    expect(result.imageResults.map(item => item.repository)).toEqual(DUAL_IMAGE_REPOSITORIES);
    expect(result.gitTagExists).toBe(false);
    expect(calls.map(call => call.command)).toEqual(['git', 'docker', 'docker']);
    expect(calls[0].args).toEqual(['ls-remote', '--tags', 'origin', 'refs/tags/v1.0.1']);

    expect(() => checkReleaseAvailability({
      candidate: { execution: { git: '/usr/bin/git', docker: '/usr/bin/docker' } },
      version: '1.0.1', revision: fixture.sourceCommit, anchorRevision: fixture.sourceCommit,
      cwd: fixture.repoDir, now: () => 10, boot: fixture.bootId,
      execImpl: () => ({ status: null, stdout: '', stderr: 'network unavailable' })
    })).toThrow(/availability is unknown/);
  });
});
