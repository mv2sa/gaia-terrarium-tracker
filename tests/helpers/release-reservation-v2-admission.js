'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { runDeliveryHookEntry } = require('../../scripts/delivery/delivery-hook-entry');
const { preparePrivateHook, readPrivate, verifyHookWitness } = require('../../scripts/delivery/source-hook');
const { createSourceDelivery } = require('../../scripts/delivery/source-operations');
const { createSourceJournal } = require('../../scripts/delivery/source-journal');
const { assertReservationLineageAvailable } = require('../../scripts/delivery/release-reservation-v2-lineage');
const { git: candidateGit, sourceIdentity, digest } = require('../../scripts/local-ci/candidate-inputs');
const { runPrePush } = require('../../scripts/local-ci/pre-push');
const { checkReleaseAvailability } = require('../../scripts/delivery/admin-acceptance-private');
const { POLICY } = require('../../scripts/delivery/source-local-review');
const { safeResult } = require('../../scripts/delivery/cli-results');

const sha256 = value => crypto.createHash('sha256').update(value).digest('hex');
const POLICY_PATH_PATTERN = /^(?:scripts\/|\.husky\/|\.github\/|package(?:-lock)?\.json$)|(?:config|rc)(?:\.|$)/;

function makeEvidenceBoundCapture(defaultCwd, evidence) {
  if (!evidence || typeof evidence.fingerprint !== 'string' || !evidence.componentDigests) {
    throw new Error('Fixture reservation evidence identity is incomplete.');
  }
  const { dependencyDigest, toolchainDigest, environmentDigest } = evidence.componentDigests;
  return ({ cwd = defaultCwd } = {}) => {
    const resolvedCwd = fs.realpathSync(cwd);
    const source = sourceIdentity(resolvedCwd);
    const head = candidateGit(resolvedCwd, ['rev-parse', 'HEAD^{commit}']).trim();
    const comparisonBase = candidateGit(resolvedCwd, ['rev-parse', 'refs/remotes/origin/master^{commit}']).trim();
    const policyEntries = source.entries.filter(entry => POLICY_PATH_PATTERN.test(entry.path));
    const policyDigest = digest(JSON.stringify(policyEntries));
    const fields = {
      ...source,
      comparisonBase,
      policyDigest,
      dependencyDigest,
      toolchainDigest,
      environmentDigest
    };
    const fingerprint = digest(JSON.stringify(fields));
    if (head !== evidence.head || source.candidateTree !== evidence.tree ||
        comparisonBase !== evidence.comparisonBase ||
        source.sourceDigest !== evidence.componentDigests.sourceDigest ||
        policyDigest !== evidence.componentDigests.policyDigest ||
        fingerprint !== evidence.fingerprint) {
      throw new Error('Fixture reservation candidate no longer matches bound v2 evidence.');
    }
    return {
      ...fields,
      head,
      fingerprint,
      execution: { node: process.execPath, git: '/usr/bin/git', docker: '/usr/bin/docker' },
      environment: { PATH: '/usr/bin:/bin' }
    };
  };
}

function createReview(fixture, evidence, pin) {
  const directory = path.join(fixture.root, 'reservation-review');
  fs.mkdirSync(directory, { mode: 0o700 });
  const artifact = {
    version: 1, policy: POLICY, status: 'terminal', disposition: 'approve',
    report: 'Reviewed the exact release-reservation evidence and proposed source merge.',
    repo: pin.repo, head: pin.head, tree: pin.tree, baseOid: pin.baseOid,
    fingerprint: evidence.fingerprint, runId: evidence.validationRunId,
    reviewerIdentity: 'fixture-independent-reviewer', reviewerSession: 'fixture-reviewer-session',
    operatorIdentity: 'fixture-operator', operatorSession: 'fixture-operator-session',
    authorIdentity: 'fixture-author', authorSession: 'fixture-author-session'
  };
  const bytes = Buffer.from(JSON.stringify(artifact));
  const artifactPath = path.join(directory, 'review.json');
  fs.writeFileSync(artifactPath, bytes, { flag: 'wx', mode: 0o600 });
  return {
    artifactPath, artifactSha256: sha256(bytes),
    reviewerIdentity: artifact.reviewerIdentity, reviewerSession: artifact.reviewerSession,
    operatorSession: artifact.operatorSession, authorSession: artifact.authorSession
  };
}

function noCollisionAvailabilityExec(command, args) {
  if (command === 'git') return { status: 0, stdout: '', stderr: '' };
  if (command === 'docker') return { status: 1, stdout: '', stderr: `ERROR: ${args.at(-1)}: not found` };
  throw new Error('Unexpected availability executable.');
}

async function admitReservationThroughSource({ fixture, evidence, rootReceiptBefore,
  captureCandidateImpl = fixture.captureCandidateImpl }) {
  const pin = {
    repo: 'owner/repo', head: evidence.head, tree: evidence.tree, branch: 'admin-reservation',
    base: 'master', baseOid: evidence.sourceCommit
  };
  const mergeCommit = fixture.git(['commit-tree', evidence.tree, '-p', evidence.sourceCommit,
    '-m', 'fixture v2 reservation squash']);
  const state = { branchHead: null, pullCreated: false, merged: false, mergeCalls: 0,
    pushCalls: 0, prCalls: 0, imageAvailabilityQueries: [], witness: null, hook: null };
  const pull = () => ({
    number: 42, state: state.merged ? 'closed' : 'open', draft: false, merged: state.merged,
    merge_commit_sha: state.merged ? mergeCommit : null,
    user: { login: 'fixture-author' },
    head: { sha: pin.head, ref: pin.branch, repo: { full_name: pin.repo } },
    base: { ref: pin.base, sha: pin.baseOid, repo: { full_name: pin.repo } }
  });
  const protection = {
    required_pull_request_reviews: {
      required_approving_review_count: 0, require_code_owner_reviews: false,
      require_last_push_approval: false
    },
    required_status_checks: null, enforce_admins: { enabled: true }
  };
  const remote = async ({ endpoint, method = 'GET' } = {}) => {
    if (endpoint === 'repos/owner/repo/git/ref/heads/master' && method === 'GET') {
      return { object: { sha: state.merged ? mergeCommit : fixture.sourceCommit } };
    }
    if (endpoint === `repos/owner/repo/git/ref/heads/${pin.branch}` && method === 'GET') {
      return { object: { sha: state.branchHead } };
    }
    if (endpoint === 'repos/owner/repo/branches/master/protection' && method === 'GET') return protection;
    if (endpoint === 'repos/owner/repo/rules/branches/master?per_page=100&page=1' && method === 'GET') return [];
    if (endpoint === 'repos/owner/repo/pulls?state=open&head=owner%3Aadmin-reservation&base=master&per_page=100&page=1' &&
        method === 'GET') return state.pullCreated ? [pull()] : [];
    if (endpoint === 'repos/owner/repo/pulls' && method === 'POST') {
      state.prCalls++;
      state.pullCreated = true;
      return { number: 42 };
    }
    if (endpoint === 'repos/owner/repo/pulls/42' && method === 'GET') return pull();
    if (endpoint === 'repos/owner/repo/pulls/42/reviews?per_page=100&page=1' && method === 'GET') return [];
    if (endpoint === `repos/owner/repo/commits/${pin.head}/check-runs?per_page=100&page=1` &&
        method === 'GET') return { check_runs: [] };
    if (endpoint === `repos/owner/repo/commits/${pin.head}/statuses?per_page=100&page=1` &&
        method === 'GET') return [];
    if (endpoint === 'user' && method === 'GET') return { login: 'fixture-operator' };
    if (endpoint === 'repos/owner/repo' && method === 'GET') {
      return { owner: { login: 'fixture-operator' }, permissions: { admin: true } };
    }
    if (endpoint === 'repos/owner/repo/pulls/42/merge' && method === 'PUT') {
      state.mergeCalls++;
      state.merged = true;
      return { merged: true, sha: mergeCommit };
    }
    if (endpoint === `repos/owner/repo/git/commits/${mergeCommit}` && method === 'GET') {
      return { sha: mergeCommit, tree: { sha: evidence.tree }, parents: [{ sha: evidence.sourceCommit }] };
    }
    throw new Error(`Unmodeled local source request: ${method} ${endpoint}`);
  };

  const commandImpl = {
    git: async args => {
      if (args[0] === 'ls-remote') {
        const remoteRef = args.at(-1);
        return state.branchHead ? `${state.branchHead}\t${remoteRef}` : '';
      }
      if (args.includes('push')) {
        state.pushCalls++;
        const hooksArg = args.find(value => value.startsWith('core.hooksPath='));
        if (!hooksArg || !state.hook) throw new Error('Private hook path is absent.');
        const input = `${pin.head} ${pin.head} refs/heads/${pin.branch} ${'0'.repeat(40)}\n`;
        await runDeliveryHookEntry({
          cwd: fixture.cwd, descriptorPath: state.hook.descriptorPath,
          input, argv: ['origin', 'https://github.com/owner/repo.git'],
          runPrePushImpl: options => runPrePush({ ...options, captureCandidateImpl })
        });
        state.branchHead = pin.head;
        return `To https://github.com/owner/repo.git\n * [new branch] ${pin.branch} -> ${pin.branch}\n`;
      }
      throw new Error(`Unexpected controlled transport command: ${args.join(' ')}`);
    }
  };
  const source = createSourceDelivery({
    cwd: fixture.cwd, env: { ...process.env, HOME: fixture.root },
    remote, commandImpl, captureCandidateImpl,
    verifyInstalledRepositoryHookImpl: () => ({ verified: true }),
    preparePrivateHookImpl: options => {
      const hook = preparePrivateHook(options);
      state.hook = hook;
      return hook;
    },
    verifyHookWitnessImpl: options => {
      state.witness = readPrivate(options.witnessPath);
      return verifyHookWitness(options);
    },
    onOperationBinding: () => {},
    checkReleaseReservationV2OperationImpl: options => require('../../scripts/delivery/release-reservation-v2-operation')
      .checkReleaseReservationV2Operation({
        ...options,
        checkAvailabilityImpl: checkReleaseAvailability,
        availabilityExecImpl: (binary, args) => {
          if (binary === 'docker') state.imageAvailabilityQueries.push(args.at(-1));
          return noCollisionAvailabilityExec(binary, args);
        }
      })
  });

  const inspected = safeResult(await source.inspect({ adminEvidence: evidence.evidenceId }), 'source inspect');
  if (!inspected.ok || inspected.acceptance?.policy !== 'release-reservation-v2' ||
      inspected.acceptance.receiptId !== evidence.evidenceId ||
      inspected.acceptance.candidateTree !== evidence.tree) {
    throw new Error('Native reservation evidence failed the source inspect admission check.');
  }
  const pushed = await source.push({ pin, adminEvidence: evidence.evidenceId });
  if (!pushed.ok || !pushed.pushed || !state.witness ||
      state.witness.version !== 4 || state.witness.operationId !== pushed.operationId ||
      state.witness.evidenceId !== evidence.evidenceId || state.witness.head !== pin.head) {
    throw new Error(`Real v4 pre-push witness was not verified: ${JSON.stringify(pushed)}`);
  }
  const journal = createSourceJournal({ cwd: fixture.cwd, commonDir: fixture.commonDir });
  const pushRecord = journal.read(pushed.operationId);
  if (pushRecord.outcome !== 'verified') throw new Error('Native push journal did not verify its witnessed effect.');

  const pr = await source.pr({ pin, adminEvidence: evidence.evidenceId,
    title: 'Reserve release candidate', body: 'Native release reservation validation.' });
  if (!pr.ok || pr.number !== 42 || !pr.created) throw new Error('Native reservation PR creation failed.');

  const localReview = createReview(fixture, evidence, pin);
  const operatorAcknowledgment = {
    repo: pin.repo, head: pin.head, tree: pin.tree, base: pin.base, baseOid: pin.baseOid,
    owner: 'fixture-operator', acknowledged: true, requiredChecks: [],
    session: 'fixture-operator-session', authorSession: 'fixture-author-session'
  };
  const merged = await source.merge({
    pin, number: pr.number, adminEvidence: evidence.evidenceId,
    operatorAcknowledgment, reviewPolicy: POLICY, localReview
  });
  if (!merged.ok || !merged.merged || state.mergeCalls !== 1) {
    throw new Error(`Native reservation squash merge failed: ${JSON.stringify(merged)}`);
  }
  const mergeRecord = journal.read(merged.operationId);
  if (mergeRecord.outcome !== 'verified' || mergeRecord.reviewIdentity?.policy !== POLICY) {
    throw new Error('Native merge journal did not preserve the terminal independent review identity.');
  }
  const lineageError = (() => {
    try { assertReservationLineageAvailable({ cwd: fixture.cwd, anchorId: evidence.sourceAnchorId }); }
    catch (error) { return error; }
    return null;
  })();
  if (lineageError?.category !== 'lineage-exhausted') {
    throw new Error('Verified native reservation merge did not exhaust the F transition.');
  }
  const receiptPath = path.join(fixture.gitDir, 'ex02-full-gate', 'current.json');
  if (rootReceiptBefore) {
    if (!fs.existsSync(receiptPath) || fs.readFileSync(receiptPath).compare(rootReceiptBefore) !== 0) {
      throw new Error('Native source admission changed the full-gate receipt.');
    }
  } else if (fs.existsSync(receiptPath)) {
    throw new Error('Native source admission unexpectedly published a full-gate receipt.');
  }
  return { inspected, pushed, pr, merged, pushRecord, mergeRecord, witness: state.witness, state };
}

module.exports = { admitReservationThroughSource, makeEvidenceBoundCapture, noCollisionAvailabilityExec };
