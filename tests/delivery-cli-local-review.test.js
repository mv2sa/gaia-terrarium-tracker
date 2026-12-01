'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { runDelivery } = require('../scripts/delivery/cli');
const { createSourceDelivery } = require('../scripts/delivery/source-operations');
const { createSourceJournal } = require('../scripts/delivery/source-journal');

describe('CLI retained independent review contract', () => {
  let dir, pin, ack, review, artifact, files, factory, merge, remote, didMerge, journal, standing, repository, branchRules;
  const fingerprint = 'f'.repeat(64), mergedCommit = 'd'.repeat(40);
  function save(name, value) {
    const file = path.join(dir, name);
    fs.writeFileSync(file, JSON.stringify(value), { mode: 0o600 }); return file;
  }
  function saveReview() {
    save('artifact.json', artifact);
    review.artifactSha256 = crypto.createHash('sha256').update(fs.readFileSync(review.artifactPath)).digest('hex');
    save('review.json', review);
  }
  function args() {
    return ['source', 'merge', '--cwd', dir, '--pin', files.pin, '--number', '4', '--owner-ack', files.ack,
      '--review-policy', 'local-independent-v1', '--local-review', files.review];
  }
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'delivery-cli-review-')); fs.chmodSync(dir, 0o700);
    pin = { repo: 'owner/repo', head: 'a'.repeat(40), tree: 'b'.repeat(40), branch: 'topic', base: 'master', baseOid: 'c'.repeat(40) };
    review = { artifactPath: path.join(dir, 'artifact.json'), artifactSha256: '', reviewerIdentity: 'independent-reviewer',
      reviewerSession: 'review-session', operatorSession: 'owner-session', authorSession: 'author-session' };
    ack = { repo: pin.repo, head: pin.head, tree: pin.tree, base: pin.base, baseOid: pin.baseOid,
      owner: 'owner', acknowledged: true, requiredChecks: [], session: review.operatorSession, authorSession: review.authorSession,
      remotePolicyAssurance: 'no-required-github-approvals-or-codeowners', policyObservedAt: 1000 };
    artifact = { version: 1, policy: 'local-independent-v1', status: 'terminal', disposition: 'approve',
      report: 'Independent review examined the exact source and adverse identity boundaries; approved.',
      repo: pin.repo, head: pin.head, tree: pin.tree, baseOid: pin.baseOid, fingerprint, runId: 'gate-run',
      reviewerIdentity: review.reviewerIdentity, reviewerSession: review.reviewerSession,
      operatorIdentity: 'owner', operatorSession: review.operatorSession, authorIdentity: 'owner', authorSession: review.authorSession };
    saveReview(); files = { pin: save('pin.json', pin), ack: save('ack.json', ack), review: path.join(dir, 'review.json') };
    didMerge = false;
    journal = null;
    standing = undefined;
    repository = { full_name: pin.repo, private: true, owner: { login: 'owner' }, permissions: { admin: true } };
    branchRules = [];
    remote = jest.fn(async ({ endpoint, method, fields }) => {
      if (endpoint.endsWith('/protection')) throw Object.assign(new Error('SECRET remote error'), { status: 403 });
      if (endpoint === 'user') return { login: 'owner' };
      if (endpoint === 'repos/owner/repo') return repository;
      if (endpoint.includes('/rules/branches/')) {
        const page = new URLSearchParams(endpoint.split('?')[1]).get('page');
        const response = typeof branchRules === 'function' ? branchRules(page) : branchRules;
        if (typeof response === 'number') throw Object.assign(new Error('Policy unavailable'), { status: response });
        return response;
      }
      if (endpoint.includes('/git/ref/heads/')) return { object: { sha: didMerge ? mergedCommit : pin.baseOid } };
      if (endpoint.includes('/reviews?') || endpoint.includes('/statuses?')) return [];
      if (endpoint.includes('/check-runs?')) return { check_runs: [] };
      if (endpoint.endsWith('/pulls/4/merge') && method === 'PUT') {
        expect(fields).toEqual({ sha: pin.head, merge_method: 'squash' }); didMerge = true; return { merged: true, sha: mergedCommit };
      }
      if (endpoint.includes('/git/commits/')) return { sha: mergedCommit, tree: { sha: pin.tree }, parents: [{ sha: pin.baseOid }] };
      if (endpoint.endsWith('/pulls/4')) return { state: 'open', draft: false, user: { login: 'owner' },
        head: { sha: pin.head, ref: pin.branch, repo: { full_name: pin.repo } },
        base: { sha: pin.baseOid, ref: pin.base, repo: { full_name: pin.repo } }, merged: didMerge, merge_commit_sha: didMerge ? mergedCommit : null };
      throw new Error('SECRET unexpected endpoint');
    });
    factory = jest.fn(({ cwd }) => {
      const api = createSourceDelivery({ cwd, remote, now: () => 1000,
        createSourceJournalImpl: options => (journal = createSourceJournal({ ...options, commonDir: dir })),
        onOperationBinding: async () => {},
        execFileSyncImpl: (_binary, argv) => {
          if (argv[0] === 'symbolic-ref') return pin.branch;
          if (argv[0] === 'check-ref-format') return '';
          if (argv[0] === 'remote') return 'https://github.com/owner/repo.git';
          if (argv[0] === 'rev-parse') return argv[2].includes('tree') ? pin.tree : pin.head;
          if (standing && argv.join(' ') === `--no-replace-objects show ${pin.baseOid}:.github/local-merge-policy.json`) {
            return JSON.stringify(standing);
          }
          throw new Error('SECRET unexpected git');
        }, captureCandidateImpl: () => ({ candidateTree: pin.tree, fingerprint, comparisonBase: pin.baseOid }),
        receiptStoreImpl: () => ({ read: () => ({ runId: 'gate-run', comparisonBase: pin.baseOid }) }),
        reusableReceiptImpl: () => true, bootIdImpl: () => 'boot' });
      merge = jest.fn(api.merge); return { merge };
    });
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));
  test('real source verifier consumes the exact retained artifact through the injected CLI factory', async () => {
    const createReadonlyRemote = jest.fn(() => jest.fn());
    const exportAnchor = jest.fn(async options => {
      expect(options.mergeOperationId).toMatch(/^[a-f0-9]{32}$/);
      const operation = journal.read(options.mergeOperationId);
      expect(operation.kind).toBe('merge');
      expect(operation.pin).toEqual(pin);
      expect(options.review).toEqual(review);
      expect(options.readRemote).toBe(createReadonlyRemote.mock.results[0].value);
      return { anchorId: 'e'.repeat(64), authority: false };
    });
    const result = await runDelivery(args(), { createSourceDelivery: factory, exportAnchor, createReadonlyRemote });
    expect(result).toMatchObject({ exitCode: 0, result: { ok: true, merged: true, enforcement: 'operator-only',
      reviewPolicy: 'local-independent-v1', remotePolicyState: 'unavailable-403',
      reviewEvidence: { policy: 'local-independent-v1', artifactSha256: review.artifactSha256, reviewerIdentity: review.reviewerIdentity },
      anchorHandoff: { status: 'registered', anchorId: 'e'.repeat(64), authority: false } } });
    expect(merge).toHaveBeenCalledWith({ pin, number: 4, operatorAcknowledgment: ack, reviewPolicy: 'local-independent-v1', localReview: review });
    expect(exportAnchor).toHaveBeenCalledTimes(1);
    expect(createReadonlyRemote).toHaveBeenCalledWith(expect.objectContaining({
      cwd: dir, repository: pin.repo, allowHistorical: true
    }));
    expect(journal.read(exportAnchor.mock.calls[0][0].mergeOperationId)).toMatchObject({ kind: 'merge', pin });
    expect(didMerge).toBe(true); expect(fs.readFileSync(review.artifactPath, 'utf8')).toBe(JSON.stringify(artifact));
  });
  test('no local flags preserves remote GitHub review default, never implicitly uses the file', async () => {
    const remoteArgs = args().slice(0, -4);
    const result = await runDelivery(remoteArgs, { createSourceDelivery: factory });
    expect(result).toMatchObject({ exitCode: 1, result: { error: { category: 'review' } } });
    expect(merge.mock.calls[0][0]).not.toHaveProperty('reviewPolicy'); expect(didMerge).toBe(false);
  });
  test.each(['unpaired-policy', 'unpaired-file', 'unknown-policy'])('%s fails before factory execution', async variant => {
    const command = args();
    if (variant === 'unpaired-policy') command.splice(-2);
    if (variant === 'unpaired-file') command.splice(-4, 2);
    if (variant === 'unknown-policy') command[command.indexOf('--review-policy') + 1] = 'approve-everything';
    expect((await runDelivery(command, { createSourceDelivery: factory })).exitCode).toBe(2); expect(factory).not.toHaveBeenCalled();
  });
  test.each(['approved', 'both endpoints unavailable', 'missing from base', 'different branch', 'public', 'not admin',
    'different owner', 'rules lookup failed', 'required check', 'required CODEOWNERS review', 'stale artifact',
    'second page check', 'second page unavailable', 'required deployment', 'unresolved review threads', 'required team review',
    'extra approval for unattributed changes', 'extra approval disabled'])
  ('standing private merge policy: %s', async condition => {
    standing = { version: 1, repo: pin.repo, base: pin.base, owner: ack.owner,
      assurance: ack.remotePolicyAssurance, requiredChecks: [] };
    if (condition === 'both endpoints unavailable') branchRules = 403;
    if (condition === 'missing from base') standing = undefined;
    if (condition === 'different branch') standing.base = 'develop';
    if (condition === 'public') repository.private = false;
    if (condition === 'not admin') repository.permissions.admin = false;
    if (condition === 'different owner') repository.owner.login = 'another-owner';
    if (condition === 'rules lookup failed') branchRules = 500;
    if (condition === 'required check') branchRules = [{ type: 'required_status_checks',
      parameters: { required_status_checks: [{ context: 'required', integration_id: null }] } }];
    if (condition === 'required CODEOWNERS review') branchRules = [{ type: 'pull_request',
      parameters: { required_approving_review_count: 0, require_code_owner_review: true } }];
    if (condition.startsWith('second page')) {
      const first = Array.from({ length: 100 }, () => ({ type: 'required_status_checks', parameters: { required_status_checks: [] } }));
      const second = [{ type: 'required_status_checks',
        parameters: { required_status_checks: [{ context: 'required', integration_id: null }] } }];
      branchRules = page => page === '1' ? first : condition === 'second page unavailable' ? 403 : second;
    }
    if (condition === 'required deployment') branchRules = [{ type: 'required_deployments', parameters: { required_deployment_environments: ['production'] } }];
    if (['unresolved review threads', 'required team review', 'extra approval for unattributed changes', 'extra approval disabled'].includes(condition)) {
      branchRules = [{ type: 'pull_request', parameters: {
        required_approving_review_count: 0, require_code_owner_review: false,
        required_review_thread_resolution: condition === 'unresolved review threads',
        required_reviewers: condition === 'required team review' ? [{ minimum_approvals: 1 }] : [],
        require_extra_approval_for_unattributed_changes: condition === 'extra approval for unattributed changes'
      } }];
    }
    if (condition === 'stale artifact') { artifact.head = 'e'.repeat(40); saveReview(); }
    const command = args();
    command.splice(command.indexOf('--owner-ack'), 2);
    const result = await runDelivery(command, { createSourceDelivery: factory,
      createReadonlyRemote: () => remote, exportAnchor: async () => ({ anchorId: 'e'.repeat(64), authority: false }) });
    const approved = ['approved', 'both endpoints unavailable', 'extra approval disabled'].includes(condition);
    expect(result).toMatchObject({ exitCode: approved ? 0 : 1, result: { ok: approved } });
    expect(didMerge).toBe(approved);
    expect(result.result.enforcement).toBe(approved ? 'operator-only' : undefined);
  });
  test.each(['descriptor-extra', 'artifact-extra', 'descriptor-session', 'owner-session', 'author-session', 'reviewer-is-owner',
    'reviewer-session-is-author', 'artifact-session', 'artifact-tree', 'bad-hash', 'missing-artifact', 'public-artifact', 'hardlink-artifact',
    'oversized-artifact', 'nonterminal', 'empty-report', 'ack-extra', 'bad-assurance', 'bad-observed-at'])('%s is rejected before action', async variant => {
    if (variant === 'descriptor-extra') review.reviewed = true;
    if (variant === 'artifact-extra') artifact.reviewed = true;
    if (variant === 'descriptor-session') review.reviewerSession = 'invalid session';
    if (variant === 'owner-session') ack.session = 'different-session';
    if (variant === 'author-session') delete ack.authorSession;
    if (variant === 'reviewer-is-owner') { review.reviewerIdentity = 'OWNER'; artifact.reviewerIdentity = 'OWNER'; }
    if (variant === 'reviewer-session-is-author') { review.reviewerSession = review.authorSession; artifact.reviewerSession = review.authorSession; }
    if (variant === 'artifact-session') artifact.reviewerSession = 'different-session';
    if (variant === 'artifact-tree') artifact.tree = 'e'.repeat(40);
    if (variant === 'nonterminal') artifact.status = 'running';
    if (variant === 'empty-report') artifact.report = ' ';
    if (variant === 'ack-extra') ack.reviewed = true;
    if (variant === 'bad-assurance') ack.remotePolicyAssurance = 'SECRET ASSURANCE';
    if (variant === 'bad-observed-at') ack.policyObservedAt = '1000';
    saveReview(); save('ack.json', ack);
    if (variant === 'bad-hash') { review.artifactSha256 = '0'.repeat(64); save('review.json', review); }
    if (variant === 'missing-artifact') fs.unlinkSync(review.artifactPath);
    if (variant === 'public-artifact') fs.chmodSync(review.artifactPath, 0o644);
    if (variant === 'hardlink-artifact') fs.linkSync(review.artifactPath, path.join(dir, 'other-link'));
    if (variant === 'oversized-artifact') fs.writeFileSync(review.artifactPath, 'x'.repeat(65537));
    const result = await runDelivery(args(), { createSourceDelivery: factory });
    expect(result.exitCode).toBe(2); expect(factory).not.toHaveBeenCalled(); expect(JSON.stringify(result)).not.toContain('SECRET');
  });
});
