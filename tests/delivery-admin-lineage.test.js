'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { spawn, execFileSync } = require('child_process');
const { once } = require('events');
const { validateAdminCandidate, verifyAdminAcceptance,
  RELEASE_RESERVATION_CLASS, PROJECT_CLOSEOUT_CLASS } = require('../scripts/delivery/admin-acceptance');
const { createAdminStore, contentHash } = require('../scripts/delivery/admin-store');
const { formatLedgerEntry, DUAL_IMAGE_REPOSITORIES } = require('../lib/services/release-ledger');
const { receiptStore } = require('../scripts/local-ci/gate-receipt');
const { ALL_STAGE_COMMANDS, commandIdentity } = require('../scripts/local-ci/command-manifest');
const { sourceIdentity } = require('../scripts/local-ci/candidate-inputs');
const { expectedIndex, parseProjectMetadata } = require('../scripts/check-project-docs');
const { createSourceJournal } = require('../scripts/delivery/source-journal');
const { EventEmitter } = require('events');
const { installWorker } = require('../scripts/delivery/cli-worker');
const { createReadonlyRemote } = require('../scripts/delivery/readonly-remote');
const { adminProfileCommandTokens } = require('../scripts/local-ci/admin-profile');

const sha = value => crypto.createHash('sha256').update(value).digest('hex');

function makeLineageFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'admin-lineage-test-'));
  const cwd = path.join(root, 'repo');
  fs.mkdirSync(cwd, { mode: 0o700 });
  const git = args => execFileSync('/usr/bin/git', args, {
    cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
    env: { PATH: '/usr/bin:/bin', LC_ALL: 'C', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_AUTHOR_NAME: 'Marcos Santanna', GIT_COMMITTER_NAME: 'Marcos Santanna',
      GIT_AUTHOR_EMAIL: '2573094+mv2sa@users.noreply.github.com', GIT_COMMITTER_EMAIL: '2573094+mv2sa@users.noreply.github.com' }
  }).trim();
  git(['init', '-b', 'master']);
  git(['remote', 'add', 'origin', 'https://github.com/owner/repo.git']);
  fs.mkdirSync(path.join(cwd, 'docs/projects'), { recursive: true, mode: 0o700 });
  const ledger = `${formatLedgerEntry({ version: '1.0.0', revision: '0'.repeat(40),
    reserved_at: '2026-01-01T00:00:00Z', reserved_by: 'fixture' })}\n`;
  const tracker = [
    '---', 'project: "Lineage Project"', 'description: "A lineage fixture"',
    'status: active', 'current: "Initial"', 'next: "Reserve"', 'updated: "2026-01-01"',
    'availability: "current"', 'availability_note: "Fixture"', '---',
    '# Lineage Project', '', 'Root history.'
  ].join('\n');
  fs.writeFileSync(path.join(cwd, 'release-ledger.jsonl'), ledger);
  fs.writeFileSync(path.join(cwd, 'docs/projects/project-lineage.md'), tracker);
  const framing = '# Projects\n\n<!-- project-index:start -->\n<!-- project-index:end -->\n\nRetained framing.\n';
  const readme = expectedIndex(framing, [{
    ...parseProjectMetadata(tracker, 'project-lineage.md'), fileName: 'project-lineage.md'
  }]);
  fs.writeFileSync(path.join(cwd, 'docs/projects/README.md'), readme);
  fs.writeFileSync(path.join(cwd, 'src.js'), 'module.exports = 1;\n');
  git(['add', '.']);
  git(['commit', '-m', 'base']);
  const base = git(['rev-parse', 'HEAD']);
  git(['update-ref', 'refs/remotes/origin/master', base]);
  git(['checkout', '-b', 'source-feature']);
  fs.writeFileSync(path.join(cwd, 'src.js'), 'module.exports = 2;\n');
  git(['commit', '-am', 'reviewed source']);
  const sourceHead = git(['rev-parse', 'HEAD']);
  const sourceTree = git(['rev-parse', 'HEAD^{tree}']);
  const sourceCommit = git(['commit-tree', sourceTree, '-p', base, '-m', 'source squash F']);
  const gitDir = git(['rev-parse', '--absolute-git-dir']);
  const commonDir = git(['rev-parse', '--path-format=absolute', '--git-common-dir']);
  fs.chmodSync(gitDir, 0o700);

  const original = sourceIdentity(cwd);
  const runId = crypto.randomUUID();
  const boot = crypto.randomUUID();
  const components = {
    sourceDigest: original.sourceDigest,
    policyDigest: sha('root-policy'),
    dependencyDigest: sha('root-dependencies'),
    toolchainDigest: sha('root-toolchain'),
    environmentDigest: sha('root-environment')
  };
  const fingerprint = sha(JSON.stringify({ runId, sourceHead, sourceTree, base, components }));
  const now = Date.now();
  const receipt = {
    version: 1, status: 'passed', runId, fingerprint, candidateTree: original.candidateTree,
    ...components, comparisonBase: base, startedAt: now - 10000, endedAt: now - 5000,
    bootId: boot, commands: ALL_STAGE_COMMANDS.map(commandIdentity).map(id => ({ id, status: 'pass' }))
  };
  const gate = receiptStore(cwd);
  gate.publish(receipt);

  const review = {
    version: 1, policy: 'local-independent-v1', status: 'terminal', disposition: 'approve',
    report: 'Reviewed root source and its exact delivery context.', repo: 'owner/repo',
    head: sourceHead, tree: sourceTree, baseOid: base, fingerprint, runId,
    reviewerIdentity: 'reviewer', reviewerSession: 'review-session',
    operatorIdentity: 'operator', operatorSession: 'operator-session',
    authorIdentity: 'author', authorSession: 'author-session'
  };
  const rootBody = {
    version: 1, kind: 'delivery-admin-anchor', mergeOperationId: 'b'.repeat(32),
    sourceCommit, sourceTree, baseOid: base, repo: 'owner/repo', branch: 'source-feature', base: 'master',
    rootReceipt: {
      receiptSha256: sha(JSON.stringify(receipt)), rawReceipt: JSON.stringify(receipt),
      startedAt: receipt.startedAt, endedAt: receipt.endedAt, runId, bootId: boot,
      fingerprint, head: sourceHead, candidateTree: receipt.candidateTree, comparisonBase: base, ...components
    },
    sourceAcceptance: { runId, fingerprint, candidateTree: receipt.candidateTree, comparisonBase: base },
    review: {
      artifactSha256: sha(JSON.stringify(review)), artifactContents: JSON.stringify(review),
      reviewerIdentity: review.reviewerIdentity, reviewerSession: review.reviewerSession,
      operatorIdentity: review.operatorIdentity, operatorSession: review.operatorSession,
      authorIdentity: review.authorIdentity, authorSession: review.authorSession
    },
    proof: { repo: 'owner/repo', head: sourceHead, tree: sourceTree, branch: 'source-feature',
      base: 'master', baseOid: base, number: 31, mergedCommit: sourceCommit, mergedTree: sourceTree, parent: base },
    originContext: { cwd, gitDir, commonDir, bootId: boot, createdAt: now - 1000 }
  };
  const anchor = { anchorId: contentHash(rootBody), ...rootBody };
  const store = createAdminStore({ commonDir });
  store.writeAnchor(anchor);
  const capture = () => {
    const source = sourceIdentity(cwd);
    const fields = {
      head: git(['rev-parse', 'HEAD']), candidateTree: source.candidateTree,
      comparisonBase: git(['rev-parse', '--verify', 'origin/master^{commit}']),
      sourceDigest: source.sourceDigest, policyDigest: components.policyDigest,
      dependencyDigest: components.dependencyDigest, toolchainDigest: components.toolchainDigest,
      environmentDigest: components.environmentDigest
    };
    return { ...fields, fingerprint: sha(JSON.stringify(fields)),
      execution: { git: '/usr/bin/git', docker: '/usr/bin/docker' }, environment: { PATH: '/usr/bin:/bin' } };
  };
  const availability = ({ version, revision, now: checkNow, boot: checkBoot }) => ({ version: 1,
    releaseVersion: version, releaseRevision: revision, checkedAt: checkNow(), boot: checkBoot, gitTagExists: false,
    imageResults: DUAL_IMAGE_REPOSITORIES.map(repository => ({ repository, exists: false })) });
  let runnerCalls = 0;
  const snapshot = async () => {
    const directory = path.join(root, `snapshot-${crypto.randomUUID()}`);
    const checkout = path.join(directory, 'checkout');
    fs.mkdirSync(checkout, { recursive: true, mode: 0o700 });
    return { cwd: checkout, verify: () => true,
      cleanup: () => fs.rmSync(directory, { recursive: true, force: true }) };
  };
  const runner = async request => {
    runnerCalls++;
    const child = spawn(process.execPath, ['-e', 'process.stdin.resume()'], {
      detached: true, stdio: ['pipe', 'ignore', 'ignore']
    });
    const release = request.registerConsumer({ pid: child.pid });
    child.stdin.end();
    await once(child, 'close');
    release();
    return {
      acceptanceClass: request.adminBinding.acceptanceClass,
      commands: [...request.adminBinding.commands],
      results: request.adminBinding.commands.map(id => ({ id, status: 'pass', exitCode: 0, signal: null, durationMs: 1 })),
      wallTimeMs: request.adminBinding.commands.length,
      fullRun: false, receiptPublished: false, authority: false
    };
  };
  const options = extra => ({ cwd, anchorId: anchor.anchorId,
    acceptanceClass: RELEASE_RESERVATION_CLASS, fsImpl: fs, captureCandidateImpl: capture,
    snapshotImpl: snapshot, runSnapshotProcessImpl: runner, checkAvailabilityImpl: availability,
    now: () => Date.now(), bootIdImpl: () => boot, ...extra });
  return { root, cwd, gitDir, commonDir, base, sourceCommit, sourceTree, boot, anchor, store,
    git, capture, options, get runnerCalls() { return runnerCalls; } };
}

function reservation(fixture) {
  fixture.git(['checkout', '-B', 'admin-release', fixture.sourceCommit]);
  fixture.git(['update-ref', 'refs/remotes/origin/master', fixture.sourceCommit]);
  const file = path.join(fixture.cwd, 'release-ledger.jsonl');
  fs.appendFileSync(file, `${formatLedgerEntry({ version: '1.0.1', revision: fixture.sourceCommit,
    reserved_at: new Date().toISOString(), reserved_by: 'lineage-test' })}\n`);
  fixture.git(['add', 'release-ledger.jsonl']);
  fixture.git(['commit', '-m', 'reservation']);
  return { head: fixture.git(['rev-parse', 'HEAD']), tree: fixture.git(['rev-parse', 'HEAD^{tree}']) };
}

function sourceOperation(fixture, evidence, candidate, proofCommit, { receiptId, wrongPin = false } = {}) {
  const branch = 'reservation-source';
  fixture.git(['checkout', '-B', branch, candidate.head]);
  const pin = { repo: 'owner/repo', head: candidate.head, tree: candidate.tree,
    branch, base: 'master', baseOid: evidence.comparisonBase };
  const operationAccepted = {
    runId: evidence.validationRunId,
    fingerprint: wrongPin ? 'f'.repeat(64) : evidence.fingerprint,
    candidateTree: evidence.tree,
    comparisonBase: evidence.comparisonBase,
    policy: evidence.acceptanceClass,
    receiptId: receiptId || evidence.evidenceId
  };
  const journal = createSourceJournal({ cwd: fixture.cwd, commonDir: fixture.commonDir });
  const handle = journal.begin('merge', pin, 49, 'lineage-request', operationAccepted,
    { policy: 'local-independent-v1', reviewId: sha('predecessor-review'), artifactDigest: sha('review-artifact') });
  handle.intent();
  handle.response({ number: 49 });
  handle.verification({ mergedTree: candidate.tree });
  handle.finish('verified', { mergedCommit: proofCommit });
  handle.close();
  fixture.git(['update-ref', 'refs/remotes/origin/master', proofCommit]);
  return handle.operationId;
}

function readRemoteFor(fixture, operationId, candidate, squash, override = {}) {
  const journal = createSourceJournal({ cwd: fixture.cwd, commonDir: fixture.commonDir });
  const operation = journal.read(operationId);
  return async ({ method, endpoint }) => {
    if (method !== 'GET') throw new Error('test accepts GET only');
    if (endpoint === `repos/owner/repo/pulls/${operation.number}`) return {
      merged: true,
      head: { sha: operation.pin.head, ref: operation.pin.branch, repo: { full_name: 'owner/repo' } },
      base: { ref: 'master', repo: { full_name: 'owner/repo' } }, merge_commit_sha: squash
    };
    if (endpoint === `repos/owner/repo/git/commits/${squash}`) return {
      sha: squash, tree: { sha: override.tree || candidate.tree },
      parents: [{ sha: override.parent || operation.pin.baseOid }]
    };
    throw new Error('unexpected GET');
  };
}

describe('delivery-admin-lineage', () => {
  let fixture;
  beforeEach(() => { fixture = makeLineageFixture(); });
  afterEach(() => fs.rmSync(fixture.root, { recursive: true, force: true }));

  test.each(['valid', 'wrong-proof', 'wrong-repository'])('the public worker binds historical GETs to real registered lineage: %s', async variant => {
    const releaseCandidate = reservation(fixture);
    const issued = await validateAdminCandidate(fixture.options());
    const evidence = fixture.store.readEvidence(issued.evidenceId);
    const squash = fixture.git(['commit-tree', releaseCandidate.tree, '-p', fixture.sourceCommit, '-m', 'worker reservation squash']);
    const operationId = sourceOperation(fixture, evidence, releaseCandidate, squash);
    const remote = readRemoteFor(fixture, operationId, releaseCandidate, squash,
      variant === 'wrong-proof' ? { parent: 'f'.repeat(40) } : {});
    commitCloseoutCandidate(fixture, squash);
    if (variant === 'wrong-repository') fixture.git(['remote', 'set-url', 'origin', 'https://github.com/other/repo.git']);
    const calls = [];
    const createRemote = jest.fn(options => createReadonlyRemote({ ...options,
      resolveGithubCliImpl: () => ({ verify: () => '/usr/bin/gh' }),
      runImpl: async (_executable, args) => {
        const request = { method: args[args.indexOf('--method') + 1], endpoint: args.at(-1) };
        calls.push(request);
        return JSON.stringify(await remote(request));
      } }));
    const channel = new EventEmitter(); channel.connected = true;
    channel.send = jest.fn((value, callback) => callback?.());
    const closed = new Promise(resolve => { channel.disconnect = () => { channel.connected = false; resolve(); }; });
    installWorker(channel, { createReadonlyRemote: createRemote,
      validateAdminCandidate: options => validateAdminCandidate(fixture.options(options)),
      connectSupervision: async (_control, { signal }) => ({ signal, run: action => action(), close: jest.fn() }) });
    channel.emit('message', { version: 1, requestId: 'd'.repeat(32), type: 'start', action: 'admin', method: 'validate', control: {},
      options: { cwd: fixture.cwd, anchorId: fixture.anchor.anchorId,
        acceptanceClass: PROJECT_CLOSEOUT_CLASS, predecessorOperationId: operationId } });
    await closed;
    const result = channel.send.mock.calls.find(([message]) => message.type === 'result')[0].value;
    expect(result.ok).toBe(variant === 'valid');
    expect(fixture.runnerCalls).toBe(variant === 'valid' ? 2 : 1);
    expect(createRemote).toHaveBeenCalledTimes(variant === 'wrong-repository' ? 0 : 1);
    expect(createRemote.mock.calls.map(([options]) => ({ cwd: options.cwd, repository: options.repository,
      allowHistorical: options.allowHistorical, signal: options.signal }))).toEqual(variant === 'wrong-repository' ? [] : [
      { cwd: fixture.cwd, repository: 'owner/repo', allowHistorical: true, signal: expect.any(AbortSignal) }
    ]);
    expect(calls).toEqual(variant === 'wrong-repository' ? [] : [
      { method: 'GET', endpoint: 'repos/owner/repo/pulls/49' },
      { method: 'GET', endpoint: `repos/owner/repo/git/commits/${squash}` }
    ]);
    expect(fixture.store.listEvidence()).toHaveLength(variant === 'valid' ? 2 : 1);
    expect(channel.exitCode).toBe(variant === 'valid' ? 0 : 1);
  }, 15000);

  test('accepts only F -> reservation -> verified squash R -> closeout and binds source operation IDs separately from evidence IDs', async () => {
    const releaseCandidate = reservation(fixture);
    const releaseResult = await validateAdminCandidate(fixture.options());
    const releaseEvidence = fixture.store.readEvidence(releaseResult.evidenceId);
    const releaseTree = fixture.git(['rev-parse', `${releaseCandidate.head}^{tree}`]);
    const squashR = fixture.git(['commit-tree', releaseTree, '-p', fixture.sourceCommit, '-m', 'reservation squash R']);
    const operationId = sourceOperation(fixture, releaseEvidence, releaseCandidate, squashR);
    const remote = readRemoteFor(fixture, operationId, releaseCandidate, squashR);

    const closeoutCandidate = commitCloseoutCandidate(fixture, squashR);
    const closeResult = await validateAdminCandidate(fixture.options({
      acceptanceClass: PROJECT_CLOSEOUT_CLASS,
      predecessorOperationId: operationId,
      readRemote: remote
    }));
    const closeEvidence = fixture.store.readEvidence(closeResult.evidenceId);
    expect(closeEvidence).toMatchObject({
      predecessorOperationId: operationId,
      predecessorEvidenceId: releaseResult.evidenceId,
      predecessorProof: { operationId, evidenceId: releaseResult.evidenceId,
        mergedCommit: squashR, mergedTree: releaseCandidate.tree, parent: fixture.sourceCommit },
      comparisonBase: squashR,
      head: closeoutCandidate.head
    });
    expect(operationId).toHaveLength(32);
    expect(releaseResult.evidenceId).toHaveLength(64);
    expect(verifyAdminAcceptance({ cwd: fixture.cwd, evidenceId: closeResult.evidenceId,
      candidate: fixture.capture(), captureCandidateImpl: fixture.capture,
      bootIdImpl: () => fixture.boot }).valid).toBe(true);

    const closeoutSquash = fixture.git(['commit-tree', closeoutCandidate.tree, '-p', squashR, '-m', 'closeout squash P']);
    sourceOperation(fixture, closeEvidence, closeoutCandidate, closeoutSquash);
    const repeated = reservation(fixture);
    await expect(validateAdminCandidate(fixture.options())).rejects.toThrow(/merged lineage is exhausted or repeated/);
    expect(fixture.store.listEvidence()).toHaveLength(2);
    expect(repeated.head).toMatch(/^[a-f0-9]{40}$/);
  }, 15000);

  test('rejects a 64-hex evidence ID masquerading as a source operation ID', async () => {
    reservation(fixture);
    await expect(validateAdminCandidate(fixture.options({ acceptanceClass: PROJECT_CLOSEOUT_CLASS,
      predecessorOperationId: 'f'.repeat(64) }))).rejects.toThrow(/32-hex source-journal/);
    expect(fixture.store.listEvidence()).toEqual([]);
    expect(fixture.runnerCalls).toBe(0);
  }, 15000);

  test('rejects source operation acceptance that names another evidence identity before GET or snapshot', async () => {
    const releaseCandidate = reservation(fixture);
    const releaseResult = await validateAdminCandidate(fixture.options());
    const evidence = fixture.store.readEvidence(releaseResult.evidenceId);
    const tree = fixture.git(['rev-parse', `${releaseCandidate.head}^{tree}`]);
    const squash = fixture.git(['commit-tree', tree, '-p', fixture.sourceCommit, '-m', 'R']);
    const opId = sourceOperation(fixture, evidence, releaseCandidate, squash, { receiptId: 'f'.repeat(64) });
    const closeout = commitCloseoutCandidate(fixture, squash);
    await expect(validateAdminCandidate(fixture.options({ acceptanceClass: PROJECT_CLOSEOUT_CLASS,
      predecessorOperationId: opId, readRemote: readRemoteFor(fixture, opId, releaseCandidate, squash) })))
      .rejects.toThrow(/does not name a verified reservation merge/);
    expect(fixture.store.listEvidence()).toHaveLength(1);
    expect(fixture.runnerCalls).toBe(1);
    expect(closeout.head).toMatch(/^[a-f0-9]{40}$/);
  }, 15000);

  test('rejects a root receipt A paired with a reservation source acceptance B', async () => {
    const candidate = reservation(fixture);
    const result = await validateAdminCandidate(fixture.options());
    const evidence = fixture.store.readEvidence(result.evidenceId);
    const tree = fixture.git(['rev-parse', `${candidate.head}^{tree}`]);
    const squash = fixture.git(['commit-tree', tree, '-p', fixture.sourceCommit, '-m', 'R']);
    const operationId = sourceOperation(fixture, evidence, candidate, squash, { wrongPin: true });
    const remote = readRemoteFor(fixture, operationId, candidate, squash);
    commitCloseoutCandidate(fixture, squash);
    await expect(validateAdminCandidate(fixture.options({ acceptanceClass: PROJECT_CLOSEOUT_CLASS,
      predecessorOperationId: operationId, readRemote: remote }))).rejects.toThrow(/not bound to the exact locally issued/);
    expect(fixture.store.listEvidence()).toHaveLength(1);
    expect(fixture.runnerCalls).toBe(1);
  }, 15000);

  test.each(['tree', 'parent'])('refuses predecessor proof with wrong %s and never runs closeout profile', async field => {
    const candidate = reservation(fixture);
    const result = await validateAdminCandidate(fixture.options());
    const evidence = fixture.store.readEvidence(result.evidenceId);
    const tree = fixture.git(['rev-parse', `${candidate.head}^{tree}`]);
    const squash = fixture.git(['commit-tree', tree, '-p', fixture.sourceCommit, '-m', 'R']);
    const operationId = sourceOperation(fixture, evidence, candidate, squash);
    const badRemote = readRemoteFor(fixture, operationId, candidate, squash,
      field === 'tree' ? { tree: 'f'.repeat(40) } : { parent: 'e'.repeat(40) });
    commitCloseoutCandidate(fixture, squash);
    await expect(validateAdminCandidate(fixture.options({ acceptanceClass: PROJECT_CLOSEOUT_CLASS,
      predecessorOperationId: operationId, readRemote: badRemote }))).rejects.toThrow(/proof/);
    expect(fixture.store.listEvidence()).toHaveLength(1);
    expect(fixture.runnerCalls).toBe(1);
  }, 15000);

  test('rejects a repeated merged reservation and direct F closeout after its merge', async () => {
    const candidate = reservation(fixture);
    const result = await validateAdminCandidate(fixture.options());
    const evidence = fixture.store.readEvidence(result.evidenceId);
    const tree = fixture.git(['rev-parse', `${candidate.head}^{tree}`]);
    const squash = fixture.git(['commit-tree', tree, '-p', fixture.sourceCommit, '-m', 'reservation R']);
    sourceOperation(fixture, evidence, candidate, squash);

    reservation(fixture);
    await expect(validateAdminCandidate(fixture.options())).rejects.toThrow(/not a valid repeated/);
    commitCloseoutCandidate(fixture, fixture.sourceCommit);
    await expect(validateAdminCandidate(fixture.options({ acceptanceClass: PROJECT_CLOSEOUT_CLASS })))
      .rejects.toThrow(/requires its exact source operation/);
    expect(fixture.store.listEvidence()).toEqual([result.evidenceId]);
    expect(fixture.runnerCalls).toBe(1);
  }, 15000);
});

function commitCloseoutCandidate(fixture, base) {
  const git = fixture.git;
  git(['checkout', '-B', 'admin-closeout', base]);
  git(['update-ref', 'refs/remotes/origin/master', base]);
  const file = path.join(fixture.cwd, 'docs/projects/project-lineage.md');
  const tracker = fs.readFileSync(file, 'utf8').replace('status: active', 'status: complete')
    .replace('current: "Initial"', 'current: "Completed"')
    .replace('next: "Reserve"', 'next: "None"')
    .replace('updated: "2026-01-01"', 'updated: "2026-02-01"') + '\n\n## Closeout\n- Evidence retained.';
  fs.writeFileSync(file, tracker);
  const indexFile = path.join(fixture.cwd, 'docs/projects/README.md');
  const baseIndex = fs.readFileSync(indexFile, 'utf8');
  fs.writeFileSync(indexFile, expectedIndex(baseIndex, [{
    ...parseProjectMetadata(tracker, 'project-lineage.md'), fileName: 'project-lineage.md'
  }]));
  git(['add', 'docs/projects/']);
  git(['commit', '-m', 'lineage closeout']);
  return { head: git(['rev-parse', 'HEAD']), tree: git(['rev-parse', 'HEAD^{tree}']) };
}
