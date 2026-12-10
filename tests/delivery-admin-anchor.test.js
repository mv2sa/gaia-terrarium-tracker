'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const { exportAnchor, importAnchor } = require('../scripts/delivery/admin-anchor');
const { createAdminStore, canonicalJsonString, contentHash } = require('../scripts/delivery/admin-store');
const { receiptStore } = require('../scripts/local-ci/gate-receipt');
const { ALL_STAGE_COMMANDS, commandIdentity } = require('../scripts/local-ci/command-manifest');
const { sourceIdentity } = require('../scripts/local-ci/candidate-inputs');
const { createSourceJournal } = require('../scripts/delivery/source-journal');
const { trustedDirectory } = require('../scripts/delivery/admin-store-private');

test('trusted directory reports the exact writable ancestor and its mode', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'admin-ancestry-'));
  try {
    const child = path.join(root, 'child');
    fs.mkdirSync(child, { mode: 0o700 });
    fs.chmodSync(root, 0o775);
    expect(() => trustedDirectory(child)).toThrow(expect.objectContaining({
      message: expect.stringContaining(`${root} (mode 0775 is group/other-writable)`),
      offendingPath: root, reason: 'mode', actualMode: 0o775
    }));
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

function digest(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function makeFixture({ invalidReceipt = false, acceptanceMismatch = false, sameReviewer = false } = {}) {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'admin-anchor-test-'));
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
  fs.writeFileSync(path.join(repoDir, 'source.txt'), 'base\n');
  git(['add', 'source.txt']);
  git(['commit', '-m', 'base']);
  const baseCommit = git(['rev-parse', 'HEAD']);
  const baseTree = git(['rev-parse', 'HEAD^{tree}']);
  git(['update-ref', 'refs/remotes/origin/master', baseCommit]);
  git(['checkout', '-b', 'feature']);
  fs.writeFileSync(path.join(repoDir, 'source.txt'), 'reviewed source\n');
  git(['commit', '-am', 'reviewed source']);
  const head = git(['rev-parse', 'HEAD']);
  const tree = git(['rev-parse', 'HEAD^{tree}']);
  const squashCommit = git(['commit-tree', tree, '-p', baseCommit, '-m', 'verified squash']);
  const gitDir = git(['rev-parse', '--absolute-git-dir']);
  const commonDir = git(['rev-parse', '--path-format=absolute', '--git-common-dir']);
  fs.chmodSync(gitDir, 0o700);
  const source = sourceIdentity(repoDir);
  const runId = crypto.randomUUID();
  const bootId = crypto.randomUUID();
  const components = {
    sourceDigest: source.sourceDigest,
    policyDigest: digest('policy'),
    dependencyDigest: digest('dependencies'),
    toolchainDigest: digest('toolchain'),
    environmentDigest: digest('environment')
  };
  const candidate = {
    ...components,
    head,
    candidateTree: source.candidateTree,
    comparisonBase: baseCommit,
    fingerprint: digest(JSON.stringify({ runId, head, tree, baseCommit, components }))
  };
  const now = Date.now();
  const commands = ALL_STAGE_COMMANDS.map(commandIdentity);
  const receipt = {
    version: 1,
    status: invalidReceipt ? 'failed' : 'passed',
    runId,
    fingerprint: candidate.fingerprint,
    candidateTree: candidate.candidateTree,
    ...components,
    comparisonBase: candidate.comparisonBase,
    startedAt: now - 10000,
    endedAt: now - 5000,
    bootId,
    commands: commands.map(id => ({ id, status: 'pass' }))
  };
  receiptStore(repoDir).publish(receipt);

  const reviewDir = path.join(rootDir, 'reviews');
  fs.mkdirSync(reviewDir, { mode: 0o700 });
  const artifactPath = path.join(reviewDir, 'terminal-review.json');
  const reviewerIdentity = sameReviewer ? 'author-user' : 'reviewer-user';
  const artifact = {
    version: 1,
    policy: 'local-independent-v1',
    status: 'terminal',
    disposition: 'approve',
    report: 'Reviewed the exact source tree, checks and delivery impact.',
    repo: 'owner/repo',
    head,
    tree,
    baseOid: baseCommit,
    fingerprint: candidate.fingerprint,
    runId,
    reviewerIdentity,
    reviewerSession: 'review-session',
    operatorIdentity: 'operator-user',
    operatorSession: 'operator-session',
    authorIdentity: 'author-user',
    authorSession: 'author-session'
  };
  const artifactBytes = Buffer.from(JSON.stringify(artifact));
  fs.writeFileSync(artifactPath, artifactBytes, { mode: 0o600, flag: 'wx' });
  const review = {
    artifactPath,
    artifactSha256: digest(artifactBytes),
    reviewerIdentity,
    reviewerSession: artifact.reviewerSession,
    operatorSession: artifact.operatorSession,
    authorSession: artifact.authorSession
  };
  const accepted = {
    runId: acceptanceMismatch ? crypto.randomUUID() : runId,
    fingerprint: candidate.fingerprint,
    candidateTree: candidate.candidateTree,
    comparisonBase: candidate.comparisonBase
  };
  const journal = createSourceJournal({ cwd: repoDir, commonDir, fsImpl: fs });
  const handle = journal.begin('merge', {
    repo: 'owner/repo', head, tree, branch: 'feature', base: 'master', baseOid: baseCommit
  }, 42, 'fixture-request', accepted, {
    policy: 'local-independent-v1', reviewId: digest('review-id'), artifactDigest: review.artifactSha256
  });
  handle.intent();
  handle.response({ number: 42 });
  handle.verification({ mergedTree: tree, parent: baseCommit });
  handle.finish('verified', { mergedCommit: squashCommit, mergedTree: tree, parent: baseCommit });
  handle.close();

  let remoteCalls = 0;
  const readRemote = async ({ method, endpoint }) => {
    remoteCalls++;
    if (method !== 'GET') throw new Error('test remote only permits GET');
    if (endpoint === 'repos/owner/repo/pulls/42') {
      return {
        merged: true,
        head: { sha: head, ref: 'feature', repo: { full_name: 'owner/repo' } },
        base: { ref: 'master', repo: { full_name: 'owner/repo' } },
        merge_commit_sha: squashCommit
      };
    }
    if (endpoint === `repos/owner/repo/git/commits/${squashCommit}`) {
      return { sha: squashCommit, tree: { sha: tree }, parents: [{ sha: baseCommit }] };
    }
    throw new Error(`unexpected remote endpoint ${endpoint}`);
  };
  const captureCandidateImpl = () => ({ ...candidate });
  const invoke = extra => exportAnchor({
    cwd: repoDir,
    mergeOperationId: handle.operationId,
    review,
    readRemote,
    captureCandidateImpl,
    bootIdImpl: () => bootId,
    now: () => Date.now(),
    ...extra
  });
  return {
    rootDir, repoDir, gitDir, commonDir, baseCommit, baseTree, head, tree, squashCommit,
    runId, bootId, candidate, receipt, review, artifact, artifactPath, handle, readRemote,
    captureCandidateImpl, invoke, git, get remoteCalls() { return remoteCalls; }
  };
}

describe('delivery-admin-anchor', () => {
  let fixture;
  beforeEach(() => { fixture = makeFixture(); });
  afterEach(() => { if (fixture?.rootDir) fs.rmSync(fixture.rootDir, { recursive: true, force: true }); });

  test('exports exact local provenance, retains actual review bytes, and import recognizes only that record', async () => {
    const output = path.join(fixture.rootDir, 'reviews', 'anchor.bundle.json');
    const result = await fixture.invoke({ output });
    expect(result).toEqual({ anchorId: expect.stringMatching(/^[a-f0-9]{64}$/), authority: false });

    const raw = fs.readFileSync(output, 'utf8');
    expect(fs.statSync(output).mode & 0o777).toBe(0o600);
    const bundle = JSON.parse(raw);
    const store = createAdminStore({ commonDir: fixture.commonDir });
    const registered = store.readAnchor(result.anchorId);
    expect(registered.anchorId).toBe(result.anchorId);
    expect(registered.rootReceipt.rawReceipt).toBe(fs.readFileSync(path.join(fixture.gitDir, 'ex02-full-gate', 'current.json'), 'utf8'));
    expect(registered.review.artifactContents).toBe(fs.readFileSync(fixture.artifactPath, 'utf8'));
    expect(registered.proof).toMatchObject({ mergedCommit: fixture.squashCommit, mergedTree: fixture.tree, parent: fixture.baseCommit });
    expect(canonicalJsonString(bundle)).toBe(raw);

    await expect(importAnchor({ cwd: fixture.repoDir, input: output,
      captureCandidateImpl: fixture.captureCandidateImpl, bootIdImpl: () => fixture.bootId })).resolves.toEqual({
      anchorId: result.anchorId, authority: false
    });
  });

  test('joins the receipt and reviewed merge operation before proof requests', async () => {
    const mismatch = makeFixture({ acceptanceMismatch: true });
    try {
      await expect(mismatch.invoke()).rejects.toThrow(/do not share one accepted identity/);
      expect(mismatch.remoteCalls).toBe(0);
      expect(createAdminStore({ commonDir: mismatch.commonDir }).listAnchors()).toEqual([]);
    } finally {
      fs.rmSync(mismatch.rootDir, { recursive: true, force: true });
    }
  });

  test.each([undefined, { env: { DESIGN_REVIEWED: '1' } }])(
    'default exporter captures twice with only the verified base and permitted assertion: %j', async captureOptions => {
      const capture = jest.fn(() => ({ ...fixture.candidate }));
      let isolatedExport;
      jest.isolateModules(() => {
        jest.doMock('../scripts/local-ci/candidate-inputs', () => ({
          ...jest.requireActual('../scripts/local-ci/candidate-inputs'), captureCandidateAtAcceptedBase: capture
        }));
        isolatedExport = require('../scripts/delivery/admin-anchor').exportAnchor;
      });
      try {
        await isolatedExport({ cwd: fixture.repoDir, mergeOperationId: fixture.handle.operationId,
          review: fixture.review, readRemote: fixture.readRemote, bootIdImpl: () => fixture.bootId,
          ...(captureOptions ? { captureOptions } : {}) });
        expect(capture).toHaveBeenCalledTimes(2);
        for (const [options, context] of capture.mock.calls) {
          expect(options).toEqual({ cwd: fixture.repoDir, ...captureOptions });
          expect(context).toEqual({ acceptedBase: fixture.baseCommit, observeSharedBase: expect.any(Function) });
          expect(context.observeSharedBase()).toBeUndefined();
        }
      } finally { jest.dontMock('../scripts/local-ci/candidate-inputs'); }
    });

  test.each([{ env: { DESIGN_REVIEWED: '0' } }, { env: { DESIGN_REVIEWED: '1', PRIVATE: 'hidden' } },
    { env: { DESIGN_REVIEWED: '1' }, comparisonBase: 'f'.repeat(40) }])(
    'rejects unsupported default-capture options before invoking capture: %j', async captureOptions => {
      const capture = jest.fn(() => ({ ...fixture.candidate }));
      let isolatedExport;
      jest.isolateModules(() => {
        jest.doMock('../scripts/local-ci/candidate-inputs', () => ({
          ...jest.requireActual('../scripts/local-ci/candidate-inputs'), captureCandidateAtAcceptedBase: capture
        }));
        isolatedExport = require('../scripts/delivery/admin-anchor').exportAnchor;
      });
      try {
        await expect(isolatedExport({ cwd: fixture.repoDir, mergeOperationId: fixture.handle.operationId,
          review: fixture.review, readRemote: fixture.readRemote, bootIdImpl: () => fixture.bootId, captureOptions }))
          .rejects.toThrow();
        expect(capture).not.toHaveBeenCalled();
        expect(fixture.remoteCalls).toBe(0);
        expect(createAdminStore({ commonDir: fixture.commonDir }).listAnchors()).toEqual([]);
      } finally { jest.dontMock('../scripts/local-ci/candidate-inputs'); }
    });

  test.each(['receipt-base', 'pin-base', 'acceptance-base', 'terminal-parent', 'terminal-tree'])(
    'rejects the contradictory %s native join before fetch or GET', async field => {
      const operation = JSON.parse(JSON.stringify(fixture.handle.read()));
      if (field === 'receipt-base') receiptStore(fixture.repoDir).publish({
        ...fixture.receipt, comparisonBase: 'f'.repeat(40)
      });
      if (field === 'pin-base') operation.pin.baseOid = 'f'.repeat(40);
      if (field === 'acceptance-base') operation.acceptanceIdentity.comparisonBase = 'f'.repeat(40);
      if (field === 'terminal-parent') operation.phases.at(-1).data.parent = 'f'.repeat(40);
      if (field === 'terminal-tree') operation.phases.at(-1).data.mergedTree = 'f'.repeat(40);
      const fetchObjectImpl = jest.fn();
      await expect(fixture.invoke({ createSourceJournalImpl: () => ({ read: () => operation }), fetchObjectImpl }))
        .rejects.toMatchObject({ code: 'ADMIN_ANCHOR_CONTEXT_CONTRADICTORY' });
      expect(fetchObjectImpl).not.toHaveBeenCalled();
      expect(fixture.remoteCalls).toBe(0);
      expect(createAdminStore({ commonDir: fixture.commonDir }).listAnchors()).toEqual([]);
    });

  test.each(['wrong-repository', 'multiple-push-urls'])('rejects %s origin before fetch or GET', async kind => {
    if (kind === 'wrong-repository') fixture.git(['remote', 'set-url', 'origin', 'https://github.com/other/repo.git']);
    else {
      fixture.git(['config', '--add', 'remote.origin.pushurl', 'https://github.com/owner/repo.git']);
      fixture.git(['config', '--add', 'remote.origin.pushurl', 'git@github.com:owner/repo.git']);
    }
    const fetchObjectImpl = jest.fn();
    await expect(fixture.invoke({ fetchObjectImpl })).rejects.toThrow(/origin/i);
    expect(fetchObjectImpl).not.toHaveBeenCalled();
    expect(fixture.remoteCalls).toBe(0);
    expect(createAdminStore({ commonDir: fixture.commonDir }).listAnchors()).toEqual([]);
  });

  test('fetch cancellation retains its cancellation category and writes no anchor', async () => {
    const controller = new AbortController();
    const gitImpl = args => {
      if (args[0] === 'cat-file') throw new Error('Missing object.');
      return fixture.git(args);
    };
    const fetchObjectImpl = jest.fn(async (_sha, signal) => {
      expect(signal).toBe(controller.signal);
      controller.abort();
      throw new Error('Fetch aborted.');
    });
    await expect(fixture.invoke({ gitImpl, fetchObjectImpl, signal: controller.signal })).rejects.toMatchObject({
      code: 'ADMIN_ANCHOR_CANCELLED'
    });
    expect(fetchObjectImpl).toHaveBeenCalledTimes(1);
    expect(fixture.remoteCalls).toBe(0);
    expect(createAdminStore({ commonDir: fixture.commonDir }).listAnchors()).toEqual([]);
  });

  test.each(['before', 'during'])('exports genuine provenance when the shared ref advances %s remote proof', async when => {
    const advance = () => fixture.git(['update-ref', 'refs/remotes/origin/master', fixture.squashCommit]);
    if (when === 'before') advance();
    const readRemote = async request => {
      if (when === 'during') advance();
      return fixture.readRemote(request);
    };
    const exported = await fixture.invoke({ readRemote });
    const anchor = createAdminStore({ commonDir: fixture.commonDir }).readAnchor(exported.anchorId);
    expect(anchor.baseOid).toBe(fixture.baseCommit);
    expect(anchor.sourceCommit).toBe(fixture.squashCommit);
    expect(anchor.rootReceipt.comparisonBase).toBe(fixture.baseCommit);
  });

  test('retrieves the verified immutable object before checking an advanced shared ref', async () => {
    fixture.git(['update-ref', 'refs/remotes/origin/master', fixture.squashCommit]);
    const object = path.join(fixture.gitDir, 'objects', fixture.squashCommit.slice(0, 2), fixture.squashCommit.slice(2));
    const retained = path.join(fixture.rootDir, 'retained-squash-object');
    fs.renameSync(object, retained);
    const fetchObjectImpl = jest.fn(async sha => {
      expect(sha).toBe(fixture.squashCommit);
      fs.renameSync(retained, object);
    });
    await expect(fixture.invoke({ fetchObjectImpl })).resolves.toMatchObject({ authority: false });
    expect(fetchObjectImpl).toHaveBeenCalledTimes(1);
  });

  test('refuses a rewound shared ref without writing an anchor', async () => {
    const unrelated = fixture.git(['commit-tree', fixture.baseTree, '-m', 'unrelated root']);
    fixture.git(['update-ref', 'refs/remotes/origin/master', unrelated]);
    await expect(fixture.invoke()).rejects.toMatchObject({ code: 'ADMIN_ANCHOR_SHARED_BASE_DIVERGED' });
    expect(createAdminStore({ commonDir: fixture.commonDir }).listAnchors()).toEqual([]);
  });

  test('does not substitute a different remote squash for the native merged commit', async () => {
    const readHistoricalMergeProofImpl = async () => ({
      repo: 'owner/repo', head: fixture.head, tree: fixture.tree, branch: 'feature',
      base: 'master', baseOid: fixture.baseCommit, number: 42, mergedCommit: 'f'.repeat(40),
      mergedTree: fixture.tree, parent: fixture.baseCommit
    });
    await expect(fixture.invoke({ readHistoricalMergeProofImpl })).rejects.toMatchObject({
      code: 'ADMIN_ANCHOR_CONTEXT_CONTRADICTORY'
    });
    expect(createAdminStore({ commonDir: fixture.commonDir }).listAnchors()).toEqual([]);
  });

  test('rejects a receipt that is failed rather than the passed local full receipt', async () => {
    const invalid = makeFixture({ invalidReceipt: true });
    try {
      await expect(invalid.invoke()).rejects.toThrow(/receipt is not reusable/);
      expect(invalid.remoteCalls).toBe(0);
    } finally {
      fs.rmSync(invalid.rootDir, { recursive: true, force: true });
    }
  });

  test('rejects root-receipt replacement while the remote proof is awaited', async () => {
    const original = fixture.readRemote;
    const driftingRemote = async request => {
      const result = await original(request);
      if (request.endpoint.endsWith('/pulls/42')) {
        const file = path.join(fixture.gitDir, 'ex02-full-gate', 'current.json');
        fs.writeFileSync(file, JSON.stringify({ ...fixture.receipt, status: 'failed' }), { mode: 0o600 });
      }
      return result;
    };
    await expect(fixture.invoke({ readRemote: driftingRemote })).rejects.toThrow(/receipt changed during remote proof/);
    expect(createAdminStore({ commonDir: fixture.commonDir }).listAnchors()).toEqual([]);
  });

  test('cancellation during the GET-only proof prevents issuance', async () => {
    const controller = new AbortController();
    const remote = async request => {
      const result = await fixture.readRemote(request);
      controller.abort();
      return result;
    };
    await expect(fixture.invoke({ readRemote: remote, signal: controller.signal })).rejects.toThrow(/cancelled/);
    expect(createAdminStore({ commonDir: fixture.commonDir }).listAnchors()).toEqual([]);
  });

  test('refuses a shared ref on the feature head rather than the verified squash lineage', async () => {
    fixture.git(['update-ref', 'refs/remotes/origin/master', fixture.head]);
    await expect(fixture.invoke()).rejects.toMatchObject({ code: 'ADMIN_ANCHOR_SHARED_BASE_DIVERGED' });
    expect(fixture.remoteCalls).toBe(0);
  });

  test.each(['tree', 'parent'])('rejects a merge proof with a wrong %s', async field => {
    const remote = async request => {
      const value = await fixture.readRemote(request);
      if (request.endpoint.includes('/git/commits/')) {
        return field === 'tree'
          ? { ...value, tree: { sha: 'f'.repeat(40) } }
          : { ...value, parents: [{ sha: 'e'.repeat(40) }] };
      }
      return value;
    };
    await expect(fixture.invoke({ readRemote: remote })).rejects.toThrow(/GET-only|merge proof/);
    expect(createAdminStore({ commonDir: fixture.commonDir }).listAnchors()).toEqual([]);
  });

  test('reports an unavailable immutable merge object without issuing an anchor or remote proof', async () => {
    const output = path.join(fixture.rootDir, 'reviews', 'missing-object.json');
    const gitImpl = args => {
      if (args[0] === 'cat-file' && args[1] === '-e' && args[2] === `${fixture.squashCommit}^{commit}`) {
        throw new Error('PRIVATE missing-object path');
      }
      return execFileSync('/usr/bin/git', ['-c', 'core.hooksPath=/dev/null', ...args], {
        cwd: fixture.repoDir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
        env: { PATH: '/usr/bin:/bin', LC_ALL: 'C', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
          GIT_ATTR_NOSYSTEM: '1', GIT_NO_LAZY_FETCH: '1' }
      }).trim();
    };
    const fetchObjectImpl = jest.fn(async () => { throw new Error('Fixture object unavailable.'); });
    await expect(fixture.invoke({ gitImpl, output, fetchObjectImpl })).rejects.toMatchObject({
      code: 'ADMIN_ANCHOR_IMMUTABLE_OBJECT_UNAVAILABLE'
    });
    expect(fetchObjectImpl).toHaveBeenCalledWith(fixture.squashCommit, undefined);
    expect(fixture.remoteCalls).toBe(0);
    expect(createAdminStore({ commonDir: fixture.commonDir }).listAnchors()).toEqual([]);
    expect(fs.existsSync(output)).toBe(false);
  });

  test('rejects wrong review digest and reviewer/author identity collision', async () => {
    const wrongHash = { ...fixture.review, artifactSha256: 'f'.repeat(64) };
    await expect(fixture.invoke({ review: wrongHash })).rejects.toThrow(/Review artifact digest/);

    const collision = makeFixture({ sameReviewer: true });
    try {
      await expect(collision.invoke()).rejects.toThrow(/Source-local independent review verification failed/);
      expect(collision.remoteCalls).toBe(0);
    } finally {
      fs.rmSync(collision.rootDir, { recursive: true, force: true });
    }
  });

  test('refuses existing output without overwriting it or issuing an anchor', async () => {
    const output = path.join(fixture.rootDir, 'reviews', 'existing.json');
    fs.writeFileSync(output, 'keep me', { mode: 0o600, flag: 'wx' });
    await expect(fixture.invoke({ output })).rejects.toThrow(/output already exists/);
    expect(fs.readFileSync(output, 'utf8')).toBe('keep me');
    expect(fixture.remoteCalls).toBe(0);
  });

  test('import refuses altered unregistered records, cross-scope records, and missing root context', async () => {
    const output = path.join(fixture.rootDir, 'reviews', 'anchor.json');
    const { anchorId } = await fixture.invoke({ output });
    const incomplete = path.join(fixture.rootDir, 'reviews', 'incomplete.json');
    fs.writeFileSync(incomplete, '{"version":1}', { mode: 0o600, flag: 'wx' });
    await expect(importAnchor({ cwd: fixture.repoDir, input: incomplete })).rejects.toThrow(/invalid field set/);
    const original = JSON.parse(fs.readFileSync(output, 'utf8'));
    const altered = { ...original, originContext: { ...original.originContext, createdAt: original.originContext.createdAt + 1 } };
    altered.anchorId = contentHash(altered, 'anchorId');
    const forged = path.join(fixture.rootDir, 'reviews', 'forged.json');
    fs.writeFileSync(forged, canonicalJsonString(altered), { mode: 0o600, flag: 'wx' });
    await expect(importAnchor({ cwd: fixture.repoDir, input: forged,
      captureCandidateImpl: fixture.captureCandidateImpl, bootIdImpl: () => fixture.bootId })).rejects.toThrow(/not registered in this Git common scope/);

    const otherRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'admin-anchor-other-'));
    const otherRepo = path.join(otherRoot, 'repo');
    fs.mkdirSync(otherRepo, { mode: 0o700 });
    execFileSync('/usr/bin/git', ['init', '-b', 'master'], { cwd: otherRepo, stdio: 'ignore' });
    fs.writeFileSync(path.join(otherRepo, 'x'), 'x');
    execFileSync('/usr/bin/git', ['add', 'x'], { cwd: otherRepo, stdio: 'ignore' });
    execFileSync('/usr/bin/git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', 'base'], { cwd: otherRepo, stdio: 'ignore' });
    const otherGitDir = execFileSync('/usr/bin/git', ['rev-parse', '--absolute-git-dir'], {
      cwd: otherRepo, encoding: 'utf8'
    }).trim();
    fs.chmodSync(otherGitDir, 0o700);
    await expect(importAnchor({ cwd: otherRepo, input: output })).rejects.toThrow(/Original active origin checkout context is unavailable/);
    fs.rmSync(otherRoot, { recursive: true, force: true });

    const receiptPath = path.join(fixture.gitDir, 'ex02-full-gate', 'current.json');
    fs.writeFileSync(receiptPath, '{}', { mode: 0o600 });
    await expect(importAnchor({ cwd: fixture.repoDir, input: output,
      captureCandidateImpl: fixture.captureCandidateImpl, bootIdImpl: () => fixture.bootId })).rejects.toThrow(/Default full-gate receipt is/);
    expect(anchorId).toMatch(/^[a-f0-9]{64}$/);
  });
});
