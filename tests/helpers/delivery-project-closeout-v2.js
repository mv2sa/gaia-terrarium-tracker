'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const { exportAnchor } = require('../../scripts/delivery/admin-anchor');
const { createAdminStore, canonicalJsonString } = require('../../scripts/delivery/admin-store');
const { createSourceJournal } = require('../../scripts/delivery/source-journal');
const { receiptStore } = require('../../scripts/local-ci/gate-receipt');
const { captureCandidate: captureQualifiedCandidate, sourceIdentity } = require('../../scripts/local-ci/candidate-inputs');
const { ALL_STAGE_COMMANDS, commandIdentity } = require('../../scripts/local-ci/command-manifest');
const { expectedIndex, parseProjectMetadata, compareProjectNames } = require('../../scripts/check-project-docs');
const { snapshotFixtureDirectory } = require('./local-ci-snapshot-fixture');

const GIT_ENV = Object.freeze({
  PATH: '/usr/bin:/bin',
  LC_ALL: 'C',
  GIT_OPTIONAL_LOCKS: '0',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_ATTR_NOSYSTEM: '1',
  GIT_AUTHOR_NAME: 'Marcos Santanna',
  GIT_AUTHOR_EMAIL: '2573094+mv2sa@users.noreply.github.com',
  GIT_COMMITTER_NAME: 'Marcos Santanna',
  GIT_COMMITTER_EMAIL: '2573094+mv2sa@users.noreply.github.com'
});

const sha256 = value => crypto.createHash('sha256').update(value).digest('hex');

function tempRoot(rootParent) {
  if (rootParent !== undefined) {
    const { assertOwnedFixtureParent } = require('./delivery-project-closeout-v2-isolation');
    assertOwnedFixtureParent(rootParent);
    const directory = fs.mkdtempSync(path.join(rootParent, 'local-ci-snapshot-test-'));
    fs.chmodSync(directory, 0o700);
    return directory;
  }
  // Nested snapshots must not inherit the outer checkout's installed dependencies.
  // The fixture owns and removes this existing helper's freshly private directory.
  return snapshotFixtureDirectory().directory;
}

function gitRun(cwd, args, encoding = 'utf8') {
  return execFileSync('/bin/sh', ['-c', 'umask 022; exec "$@"', 'fixture-git',
    '/usr/bin/git', '-c', 'core.hooksPath=/dev/null', ...args], {
    cwd,
    env: GIT_ENV,
    encoding,
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 256 * 1024 * 1024
  });
}

function copyWorkingTree(sourceRoot, destination, sourceFiles) {
  const available = gitRun(sourceRoot, ['ls-files', '-co', '--exclude-standard', '-z']).split('\0').filter(Boolean);
  if (sourceFiles !== undefined && !Array.isArray(sourceFiles)) throw new Error('Fixture source selection must be an array.');
  const files = sourceFiles === undefined ? available : [...new Set(sourceFiles)].sort(), availableSet = new Set(available);
  if (files.some(relative => typeof relative !== 'string' || !relative ||
      path.isAbsolute(relative) || relative.split('/').some(part => !part || part === '.' || part === '..' || part === '.git') ||
      !availableSet.has(relative))) {
    throw new Error('Fixture source selection contains an unavailable or unsafe path.');
  }
  for (const relative of files) {
    if (relative.split('/').includes('.git')) throw new Error('Fixture source contains a Git metadata path.');
    const source = path.join(sourceRoot, relative);
    const target = path.join(destination, relative);
    const stat = fs.lstatSync(source);
    fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
    if (stat.isSymbolicLink()) {
      fs.symlinkSync(fs.readlinkSync(source), target);
    } else if (stat.isFile()) {
      fs.copyFileSync(source, target);
      fs.chmodSync(target, stat.mode & 0o777);
    }
  }
}

function indexedProjects(repoDir) {
  const directory = path.join(repoDir, 'docs/projects');
  return fs.readdirSync(directory).filter(name => /^project-[a-z0-9-]+\.md$/.test(name))
    .map(fileName => ({
      ...parseProjectMetadata(fs.readFileSync(path.join(directory, fileName), 'utf8'), fileName),
      fileName
    }))
    .sort(compareProjectNames);
}

function updateProjectIndex(repoDir) {
  const file = path.join(repoDir, 'docs/projects/README.md');
  const baseFraming = fs.readFileSync(file, 'utf8');
  fs.writeFileSync(file, expectedIndex(baseFraming, indexedProjects(repoDir)));
}

function makeEvidenceBoundCapture(defaultCwd, evidence) {
  const { git: candidateGit } = require('../../scripts/local-ci/candidate-inputs');
  if (!evidence || typeof evidence.fingerprint !== 'string' || !evidence.componentDigests) {
    throw new Error('Fixture evidence identity is incomplete.');
  }
  return ({ cwd = defaultCwd } = {}) => {
    cwd = fs.realpathSync(cwd);
    const source = sourceIdentity(cwd);
    const head = candidateGit(cwd, ['rev-parse', 'HEAD^{commit}']).trim();
    const comparisonBase = candidateGit(cwd, ['rev-parse', 'origin/master^{commit}']).trim();
    if (head !== evidence.head || source.candidateTree !== evidence.tree ||
        comparisonBase !== evidence.comparisonBase || source.sourceDigest !== evidence.componentDigests.sourceDigest) {
      throw new Error('Fixture source candidate no longer matches bound v2 evidence.');
    }
    return {
      head,
      candidateTree: source.candidateTree,
      comparisonBase,
      fingerprint: evidence.fingerprint,
      sourceDigest: source.sourceDigest,
      policyDigest: evidence.componentDigests.policyDigest,
      dependencyDigest: evidence.componentDigests.dependencyDigest,
      toolchainDigest: evidence.componentDigests.toolchainDigest,
      environmentDigest: evidence.componentDigests.environmentDigest,
      execution: { node: process.execPath },
      environment: { PATH: '/usr/bin:/bin' }
    };
  };
}

function trackerText() {
  return [
    '---',
    'project: "Closeout Fixture"',
    'description: "Synthetic project tracker for v2 acceptance tests"',
    'status: active',
    'current: "Initial fixture milestone"',
    'next: "Complete the fixture"',
    'updated: "2026-11-06"',
    'availability: "optional"',
    'availability_note: "Synthetic test fixture only"',
    '---',
    '# Closeout Fixture',
    '',
    'Original fixture history.'
  ].join('\n');
}

async function createProjectCloseoutFixture({
  sourceRoot = path.resolve(__dirname, '../..'),
  registerHistoricalAnchor = true,
  advanceBeforeAnchorExport = false,
  sourceFiles,
  rootParent
} = {}) {
  const rootDir = tempRoot(rootParent);
  const repoDir = path.join(rootDir, 'repo');
  fs.mkdirSync(repoDir, { mode: 0o700 });
  copyWorkingTree(sourceRoot, repoDir, sourceFiles);
  const git = (args, encoding = 'utf8') => gitRun(repoDir, args, encoding).toString().trim();
  git(['init', '-b', 'master']);
  git(['remote', 'add', 'origin', 'https://github.com/owner/repo.git']);

  const trackerPath = path.join(repoDir, 'docs/projects/project-closeout-fixture.md');
  fs.writeFileSync(trackerPath, trackerText());
  updateProjectIndex(repoDir);
  git(['add', '.']);
  git(['commit', '-m', 'fixture base']);
  const baseCommit = git(['rev-parse', 'HEAD']);
  git(['update-ref', 'refs/remotes/origin/master', baseCommit]);
  const baseTree = git(['rev-parse', 'HEAD^{tree}']);

  git(['checkout', '-b', 'fixture-source']);
  fs.writeFileSync(path.join(repoDir, 'source-qualification-fixture.txt'), 'Synthetic historical source merge.\n');
  git(['add', 'source-qualification-fixture.txt']);
  git(['commit', '-m', 'qualified source fixture']);
  const sourceHead = git(['rev-parse', 'HEAD']);
  const sourceTree = git(['rev-parse', 'HEAD^{tree}']);
  const sourceCommit = git(['commit-tree', sourceTree, '-p', baseCommit, '-m', 'verified source squash']);
  const gitDir = git(['rev-parse', '--absolute-git-dir']);
  const commonDir = git(['rev-parse', '--path-format=absolute', '--git-common-dir']);
  fs.chmodSync(gitDir, 0o700);

  const source = sourceIdentity(repoDir);
  const sourceRunId = crypto.randomUUID();
  const rootBoot = crypto.randomUUID();
  const createdAt = Date.now();
  const components = {
    sourceDigest: source.sourceDigest,
    policyDigest: sha256('historical full-gate policy fixture'),
    dependencyDigest: sha256('retired dependency installation'),
    toolchainDigest: sha256('retired qualified toolchain'),
    environmentDigest: sha256('retired source environment')
  };
  const sourceCandidateFields = {
    head: sourceHead,
    candidateTree: source.candidateTree,
    comparisonBase: baseCommit,
    sourceDigest: source.sourceDigest,
    ...components
  };
  const fingerprint = sha256(JSON.stringify(sourceCandidateFields));
  const receipt = {
    version: 1,
    status: 'passed',
    runId: sourceRunId,
    fingerprint,
    candidateTree: source.candidateTree,
    ...components,
    comparisonBase: baseCommit,
    startedAt: createdAt - 10000,
    endedAt: createdAt - 5000,
    bootId: rootBoot,
    commands: ALL_STAGE_COMMANDS.map(commandIdentity).map(id => ({ id, status: 'pass' }))
  };
  receiptStore(repoDir).publish(receipt);

  const reviewDirectory = path.join(rootDir, 'review');
  fs.mkdirSync(reviewDirectory, { mode: 0o700 });
  const reviewArtifact = {
    version: 1,
    policy: 'local-independent-v1',
    status: 'terminal',
    disposition: 'approve',
    report: 'Fixture seam: independently reviewed the exact qualified checker source and its delivery impact.',
    repo: 'owner/repo',
    head: sourceHead,
    tree: sourceTree,
    baseOid: baseCommit,
    fingerprint,
    runId: sourceRunId,
    reviewerIdentity: 'fixture-reviewer',
    reviewerSession: 'fixture-review-session',
    operatorIdentity: 'fixture-operator',
    operatorSession: 'fixture-operator-session',
    authorIdentity: 'fixture-author',
    authorSession: 'fixture-author-session'
  };
  const reviewBytes = Buffer.from(JSON.stringify(reviewArtifact));
  const reviewPath = path.join(reviewDirectory, 'historical-review.json');
  fs.writeFileSync(reviewPath, reviewBytes, { flag: 'wx', mode: 0o600 });
  const review = {
    artifactPath: reviewPath,
    artifactSha256: sha256(reviewBytes),
    reviewerIdentity: reviewArtifact.reviewerIdentity,
    reviewerSession: reviewArtifact.reviewerSession,
    operatorSession: reviewArtifact.operatorSession,
    authorSession: reviewArtifact.authorSession
  };
  const acceptance = { runId: sourceRunId, fingerprint, candidateTree: source.candidateTree, comparisonBase: baseCommit };
  const journal = createSourceJournal({ cwd: repoDir, commonDir, fsImpl: fs });
  const operation = journal.begin('merge', {
    repo: 'owner/repo', head: sourceHead, tree: sourceTree, branch: 'fixture-source', base: 'master', baseOid: baseCommit
  }, 41, sha256('fixture source request'), acceptance, {
    policy: 'local-independent-v1', reviewId: sha256('fixture source review'), artifactDigest: review.artifactSha256
  });
  operation.intent();
  operation.response({ number: 41 });
  operation.verification({ mergedCommit: sourceCommit, mergedTree: sourceTree, parent: baseCommit });
  operation.finish('verified', { number: 41, mergedCommit: sourceCommit, mergedTree: sourceTree, parent: baseCommit });
  operation.close();

  const remoteHistory = async request => {
    if (!request || request.method !== 'GET' || Object.keys(request).some(key => !['method', 'endpoint'].includes(key))) {
      throw new Error('Fixture remote only permits bounded GET requests.');
    }
    if (request.endpoint === 'repos/owner/repo/pulls/41') {
      return {
        merged: true,
        head: { sha: sourceHead, ref: 'fixture-source', repo: { full_name: 'owner/repo' } },
        base: { ref: 'master', repo: { full_name: 'owner/repo' } },
        merge_commit_sha: sourceCommit
      };
    }
    if (request.endpoint === `repos/owner/repo/git/commits/${sourceCommit}`) {
      return { sha: sourceCommit, tree: { sha: sourceTree }, parents: [{ sha: baseCommit }] };
    }
    throw new Error('Fixture remote request outside the historical proof seam.');
  };
  const sourceCapture = () => {
    const currentSource = sourceIdentity(repoDir);
    const fields = {
      head: sourceHead,
      candidateTree: currentSource.candidateTree,
      comparisonBase: baseCommit,
      sourceDigest: currentSource.sourceDigest,
      ...components
    };
    return { ...fields, fingerprint: sha256(JSON.stringify(fields)) };
  };
  if (advanceBeforeAnchorExport) git(['update-ref', 'refs/remotes/origin/master', sourceCommit]);
  const exported = registerHistoricalAnchor ? await exportAnchor({
    cwd: repoDir,
    mergeOperationId: operation.operationId,
    review,
    readRemote: remoteHistory,
    captureCandidateImpl: sourceCapture,
    now: () => createdAt,
    bootIdImpl: () => rootBoot
  }) : null;
  const anchor = exported ? createAdminStore({ commonDir }).readAnchor(exported.anchorId) : null;

  git(['checkout', '-B', 'master', sourceCommit]);
  git(['update-ref', 'refs/remotes/origin/master', sourceCommit]);
  const rootReceiptPath = path.join(gitDir, 'ex02-full-gate', 'current.json');
  const rootReceiptBytes = fs.readFileSync(rootReceiptPath);
  const baseIndex = fs.readFileSync(path.join(repoDir, 'docs/projects/README.md'), 'utf8');

  function commitCloseout() {
    const tracker = fs.readFileSync(trackerPath, 'utf8')
      .replace('status: active', 'status: complete')
      .replace('current: "Initial fixture milestone"', 'current: "Completed closeout fixture"')
      .replace('next: "Complete the fixture"', 'next: "None"') +
      '\n\n## Closeout evidence\n\n- Independent fixture review completed for this exact closeout candidate.\n';
    fs.writeFileSync(trackerPath, tracker);
    const projects = indexedProjects(repoDir);
    fs.writeFileSync(path.join(repoDir, 'docs/projects/README.md'), expectedIndex(baseIndex, projects));
    git(['add', 'docs/projects/project-closeout-fixture.md', 'docs/projects/README.md']);
    git(['commit', '-m', 'close out synthetic project']);
    return {
      head: git(['rev-parse', 'HEAD']),
      tree: git(['rev-parse', 'HEAD^{tree}']),
      base: sourceCommit,
      baseTree: git(['rev-parse', `${sourceCommit}^{tree}`])
    };
  }

  function captureCandidate({ cwd = repoDir, tools = null, componentsOverride = null } = {}) {
    if (tools) {
      return require('../../scripts/local-ci/candidate-inputs').captureCandidate({
        cwd,
        resolveToolset: options => {
          if (options?.readOnly !== true) throw new Error('Fixture toolset resolution must be read-only.');
          return tools;
        }
      });
    }
    const currentSource = sourceIdentity(cwd);
    const currentHead = git(['rev-parse', 'HEAD']);
    const currentBase = git(['rev-parse', 'origin/master']);
    const activeComponents = componentsOverride || {
      sourceDigest: currentSource.sourceDigest,
      policyDigest: sha256('current policy identity'),
      dependencyDigest: sha256('fresh pinned dependencies'),
      toolchainDigest: sha256('fresh controlled toolchain'),
      environmentDigest: sha256('fresh controlled environment')
    };
    const fields = { head: currentHead, candidateTree: currentSource.candidateTree,
      comparisonBase: currentBase, ...activeComponents };
    return { ...fields, fingerprint: sha256(JSON.stringify(fields)), execution: {}, environment: { PATH: '/usr/bin:/bin' } };
  }

  function makeReadRemote(baseRef = () => git(['rev-parse', 'refs/remotes/origin/master'])) {
    return async request => {
      if (!request || request.method !== 'GET' ||
          request.endpoint !== 'repos/owner/repo/git/ref/heads/master' ||
          Object.keys(request).some(key => !['method', 'endpoint'].includes(key))) {
        throw new Error('Fixture remote only permits the exact current default-ref observation.');
      }
      return { object: { sha: baseRef() } };
    };
  }

  return {
    rootDir,
    repoDir,
    gitDir,
    commonDir,
    git,
    sourceCommit,
    baseCommit,
    baseTree,
    sourceHead,
    sourceTree,
    rootBoot,
    createdAt,
    rootReceipt: receipt,
    rootReceiptBytes,
    rootReceiptPath,
    anchor,
    reviewArtifact,
    trackerPath,
    captureCandidate,
    commitCloseout,
    readRemote: makeReadRemote(),
    makeReadRemote,
    cleanup() { fs.rmSync(rootDir, { recursive: true, force: true }); }
  };
}

module.exports = {
  createProjectCloseoutFixture,
  tempRoot,
  gitRun,
  copyWorkingTree,
  indexedProjects,
  updateProjectIndex,
  makeEvidenceBoundCapture,
  sha256,
  canonicalJsonString
};
