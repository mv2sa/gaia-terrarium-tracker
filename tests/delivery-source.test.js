'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { createSourceDelivery } = require('../scripts/delivery/source-operations');
const { repository, reviewSatisfied, checksSatisfied } = require('../scripts/delivery/source-state');
const { createSourceJournal } = require('../scripts/delivery/source-journal');
const { fail } = require('../scripts/delivery/source-errors');
const { runDeliveryHookEntry } = require('../scripts/delivery/delivery-hook-entry');
const journalRoots = [];
afterEach(() => { while (journalRoots.length) fs.rmSync(journalRoots.pop(), { recursive: true, force: true }); });

const head = 'a'.repeat(40), tree = 'b'.repeat(40), base = 'c'.repeat(40), merged = 'd'.repeat(40);
const other = 'e'.repeat(40), fp = 'f'.repeat(64);
const pin = { repo: 'owner/repo', head, tree, branch: 'topic', base: 'master', baseOid: base };
const ack = { ...pin, owner: 'owner', acknowledged: true, requiredChecks: ['gate'] };
const secret = 'PRIVATE arbitrary child error /home/private no-token-format';

function fixture() {
  const state = {
    head, tree, base, remoteHead: head, receipt: true, merged: false, parent: base, resultTree: tree,
    reviews: [{ id: 1, state: 'APPROVED', commit_id: head, user: { login: 'reviewer', type: 'User' } }],
    runs: [{ id: 1, name: 'gate', status: 'completed', conclusion: 'success', app: { id: 7 } }],
    statuses: [], protection: { required_status_checks: { contexts: ['gate'] },
      required_pull_request_reviews: { required_approving_review_count: 1 }, enforce_admins: { enabled: true } },
    existing: [], created: false
  };
  const pr = () => ({ number: 4, state: 'open', user: { login: 'owner' },
    head: { sha: state.remoteHead, ref: 'topic', repo: { full_name: pin.repo } },
    base: { sha: state.base, ref: 'master', repo: { full_name: pin.repo } },
    merged: state.merged, merge_commit_sha: state.merged ? merged : null });
  const remote = jest.fn(async ({ endpoint, method, fields }) => {
    if (state.remoteError) throw new Error(secret);
    if (endpoint.endsWith('/protection')) {
      if (state.protectionError) throw Object.assign(new Error(secret), { status: state.protectionError });
      return state.protection;
    }
    if (endpoint === 'user') return { login: 'owner' };
    if (endpoint.includes('/rules/branches/')) {
      if (state.rulesError) throw new Error(secret);
      return state.branchRules || [];
    }
    if (endpoint.includes('/collaborators/')) return { permission: state.reviewPermission || 'write' };
    if (endpoint === 'repos/owner/repo') return { owner: { login: 'owner' }, permissions: { admin: true } };
    if (endpoint.includes('/git/ref/heads/')) return { object: { sha: endpoint.endsWith('/master')
      ? state.merged ? merged : state.base : state.remoteHead } };
    if (endpoint.includes('/pulls?')) return state.created ? [{ number: 4 }] : state.existing;
    if (endpoint.includes('/reviews?')) return state.reviews;
    if (endpoint.includes('/check-runs?')) {
      if (state.checksError) throw new Error(secret);
      return { check_runs: state.runs };
    }
    if (endpoint.includes('/statuses?')) return state.statuses;
    if (endpoint.endsWith('/merge') && method === 'PUT') {
      expect(fields).toEqual({ sha: head, merge_method: 'squash' });
      state.merged = true;
      return { merged: true, sha: merged };
    }
    if (endpoint === 'repos/owner/repo/pulls' && method === 'POST') {
      state.body = fields.body; state.created = true;
      if (state.prError) throw new Error(secret);
      return pr();
    }
    if (endpoint.endsWith('/pulls/4')) return pr();
    if (endpoint.includes('/git/commits/')) {
      if (state.postError) throw new Error(secret);
      return { sha: merged, tree: { sha: state.resultTree }, parents: [{ sha: state.parent }] };
    }
    throw new Error(`Unexpected fixture endpoint ${endpoint}`);
  });
  const exec = jest.fn((binary, args, options) => {
    if (options.shell !== undefined) expect(options.shell).toBe(false);
    expect(['/usr/bin/git', '/usr/bin/gh']).toContain(binary);
    if (state.execError) throw new Error(secret);
    if (binary.endsWith('/gh')) {
      expect(args.slice(0, 2)).toEqual(['pr', 'create']);
      const file = args[args.indexOf('--body-file') + 1];
      state.bodyPath = file;
      state.body = fs.readFileSync(file, 'utf8');
      expect(fs.statSync(file).mode & 0o777).toBe(0o600);
      expect(fs.statSync(require('path').dirname(file)).mode & 0o777).toBe(0o700);
      state.created = true;
      if (state.prError) throw new Error(secret);
      return 'https://github.com/owner/repo/pull/4';
    }
    if (args[0] === 'symbolic-ref') return 'topic';
    if (args[0] === 'check-ref-format') return '';
    if (args[0] === 'config') {
      if (args.includes('core.hooksPath')) return '.husky/_\n';
      return '';
    }
    if (args[0] === 'remote') return 'https://github.com/owner/repo.git';
    if (args[0] === 'rev-parse') {
      if (args.includes('--git-dir') || args.includes('--absolute-git-dir')) return gitDir;
      return args[2]?.includes('tree') ? state.tree : state.head;
    }
    if (args[0] === 'ls-remote') {
      if (state.lsError) throw new Error(secret);
      return state.remoteHead ? `${state.remoteHead}\trefs/heads/topic` : '';
    }
    if (args[0] === 'push') { state.remoteHead = head; return ''; }
    if (args.includes('push') && args[0] === '-c') {
      state.remoteHead = head;
      return '';
    }
    throw new Error('Unexpected fixture git');
  });
  const commonDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'source-journal-fixture-')));
  fs.chmodSync(commonDir, 0o700);
  journalRoots.push(commonDir);

  const repoDir = path.join(commonDir, 'repo');
  fs.mkdirSync(path.join(repoDir, '.husky/_'), { recursive: true, mode: 0o700 });
  fs.chmodSync(path.join(repoDir, '.husky/_'), 0o700);
  fs.writeFileSync(path.join(repoDir, '.husky/_/h'), fs.readFileSync(path.join(path.dirname(require.resolve('husky')), 'husky')), { mode: 0o755 });
  fs.writeFileSync(path.join(repoDir, '.husky/_/pre-push'), '#!/usr/bin/env sh\n. "$(dirname "$0")/h"\n', { mode: 0o755 });
  fs.chmodSync(path.join(repoDir, '.husky/_/pre-push'), 0o700);
  fs.writeFileSync(path.join(repoDir, '.husky/_/pre-commit'), '#!/usr/bin/env sh\n. "$(dirname "$0")/h"\n', { mode: 0o755 });
  fs.chmodSync(path.join(repoDir, '.husky/_/pre-commit'), 0o700);
  fs.mkdirSync(path.join(repoDir, '.husky'), { recursive: true, mode: 0o700 });
  fs.chmodSync(path.join(repoDir, '.husky'), 0o700);
  fs.writeFileSync(path.join(repoDir, '.husky/pre-push'), '#!/bin/sh\nset -e\nnode scripts/local-ci/pre-push.js "$@"\n', { mode: 0o755 });
  fs.chmodSync(path.join(repoDir, '.husky/pre-push'), 0o700);
  fs.writeFileSync(path.join(repoDir, '.husky/pre-commit'), '#!/bin/sh\nset -e\nnode scripts/local-ci/commit-checks.js "$@"\n', { mode: 0o755 });
  fs.chmodSync(path.join(repoDir, '.husky/pre-commit'), 0o700);
  fs.mkdirSync(path.join(repoDir, 'scripts/local-ci'), { recursive: true, mode: 0o700 });
  fs.chmodSync(path.join(repoDir, 'scripts/local-ci'), 0o700);
  fs.writeFileSync(path.join(repoDir, 'scripts/local-ci/pre-push.js'), 'module.exports = {};\n', { mode: 0o644 });
  fs.writeFileSync(path.join(repoDir, 'scripts/local-ci/commit-checks.js'), 'module.exports = {};\n', { mode: 0o644 });
  fs.mkdirSync(path.join(repoDir, 'scripts/delivery'), { recursive: true, mode: 0o700 });
  fs.chmodSync(path.join(repoDir, 'scripts/delivery'), 0o700);
  fs.writeFileSync(path.join(repoDir, 'scripts/delivery/delivery-hook-entry.js'), 'module.exports = {};\n', { mode: 0o644 });
  const gitDir = path.join(repoDir, '.git');
  fs.mkdirSync(gitDir, { recursive: true, mode: 0o700 });
  fs.chmodSync(gitDir, 0o700);

  const candidate = {
    fingerprint: fp,
    candidateTree: tree,
    sourceDigest: 'source',
    policyDigest: 'policy',
    dependencyDigest: 'dependencies',
    toolchainDigest: 'toolchain',
    environmentDigest: 'environment',
    comparisonBase: base
  };
  const gateResult = {
    success: true,
    candidateTree: tree,
    fingerprint: fp,
    runId: 'run',
    verifiedCandidate: candidate
  };
  const deps = {
    resolveGithubCliImpl: () => ({ executable: '/usr/bin/gh', verify: () => '/usr/bin/gh' }),
    cwd: repoDir, remote, execFileSyncImpl: exec,
    commandImpl: {
      git: async args => {
        if (args.includes('push') && args[0] === '-c') {
          if (state.execError) throw new Error(secret);
          const hooksPath = args[1].slice('core.hooksPath='.length);
          const descriptor = JSON.parse(fs.readFileSync(path.join(hooksPath, 'descriptor.json'), 'utf8'));
          const remoteRef = descriptor.destination.split(':')[1];
          const oldSha = state.remoteHead || '0'.repeat(40);
          const oldRemote = state.remoteHead;
          await runDeliveryHookEntry({
            cwd: deps.cwd,
            descriptor,
            input: `${remoteRef} ${head} ${remoteRef} ${oldSha}\n`,
            argv: ['origin', 'https://github.com/owner/repo.git'],
            runPrePushImpl: deps.runPrePushImpl,
            receiptStoreImpl: deps.receiptStoreImpl,
            reusableReceiptImpl: deps.reusableReceiptImpl
          });
          if (state.remoteHead !== oldRemote && state.remoteHead !== head) {
            fail('concurrent');
          }
          state.remoteHead = head;
          return '';
        }
        return exec('/usr/bin/git', args, { shell: false });
      },
      gh: async args => exec('/usr/bin/gh', args, { shell: false })
    },
    createSourceJournalImpl: options => createSourceJournal({ ...options, commonDir }),
    onOperationBinding: jest.fn(async () => {}),
    captureCandidateImpl: jest.fn(() => ({ ...candidate, candidateTree: state.tree })),
    receiptStoreImpl: () => ({ read: () => state.receipt ? {
      ...candidate,
      candidateTree: state.tree,
      runId: 'run',
      bootId: 'boot',
      status: 'passed'
    } : null }),
    reusableReceiptImpl: jest.fn(receipt => Boolean(receipt)), bootIdImpl: () => 'boot', now: () => 100,
    ensureFullGateImpl: jest.fn(async () => gateResult),
    runPrePushImpl: jest.fn(async () => ({ ok: true, tree, gate: gateResult }))
  };
  return { state, remote, exec, deps, gateResult, api: createSourceDelivery(deps) };
}
const mutationCount = remote => remote.mock.calls.filter(([call]) => call.method === 'PUT').length;

describe('source handoff consumes the real coordinator receipt schema', () => {
  let f, receipt;
  beforeEach(async () => {
    f = fixture();
    const { commands } = await require('../scripts/local-ci/snapshot-runner').execute('inspect');
    const candidate = { candidateTree: tree, fingerprint: fp, comparisonBase: base,
      sourceDigest: 'source', policyDigest: 'policy', dependencyDigest: 'dependencies',
      toolchainDigest: 'toolchain', environmentDigest: 'environment' };
    receipt = { ...candidate, version: 1, status: 'passed', runId: 'run', bootId: 'boot',
      startedAt: 0, endedAt: 50, commands: commands.map(id => ({ id, status: 'pass' })) };
    f.deps.captureCandidateImpl.mockReturnValue(candidate);
    f.deps.receiptStoreImpl = () => ({ read: () => receipt });
    f.deps.reusableReceiptImpl = require('../scripts/local-ci/gate-receipt').reusableReceipt;
    f.api = createSourceDelivery(f.deps);
  });
  test('inspection recognizes the exact fresh-snapshot command tokens', async () => {
    expect((await f.api.inspect()).acceptance).toMatchObject({ candidateTree: tree, runId: 'run' });
  });
  test.each(['push', 'pr', 'merge'])('%s accepts the complete canonical receipt without relaxing other checks', async method => {
    expect(await f.api[method]({ pin, number: 4, title: 'Delivery', body: 'Reviewed implementation' })).toMatchObject({ ok: true });
  });
  test.each(['Delivery\n', 'Delivery\r\n'])('PR API removes one terminal title newline and preserves body exactly: %j', async title => {
    const body = 'Reviewed implementation.\nKeep this exact body.';
    const result = await f.api.pr({ pin, title, body });
    expect(result).toMatchObject({ ok: true });
    expect(f.state.body).toBe(body);
    expect(f.state.created).toBe(true);
  });
  test('PR API accepts only explicitly authorized closing references and does not rewrite the body', async () => {
    const body = 'Fixes #23, with exact whitespace.\n';
    const result = await f.api.pr({ pin, title: 'Delivery', body, issueDisposition: { close: ['23'], keepOpen: [] } });
    expect(result).toMatchObject({ ok: true });
    expect(f.state.body).toBe(body);
  });
  test('PR API rejects embedded title newlines and negated issue-closing directives before remote effects', async () => {
    f.remote.mockClear(); f.exec.mockClear();
    expect(await f.api.pr({ pin, title: 'Delivery\nInjected', body: 'Reviewed implementation' }))
      .toMatchObject({ ok: false, error: { category: 'argument' } });
    expect(await f.api.pr({ pin, title: 'Delivery', body: 'Do not close #983 because it must remain open.' }))
      .toMatchObject({ ok: false, error: { category: 'argument' } });
    expect(f.remote).not.toHaveBeenCalled();
    expect(f.exec).not.toHaveBeenCalled();
  });
  test.each(['short-id', 'missing', 'reordered', 'argv', 'blocking', 'status', 'source', 'base'])
  ('refuses a %s receipt before any outgoing mutation', async kind => {
    if (kind === 'short-id') receipt.commands = receipt.commands.map(command => ({ ...command, id: JSON.parse(command.id).id }));
    if (kind === 'missing') receipt.commands.pop();
    if (kind === 'reordered') receipt.commands.reverse();
    if (kind === 'argv' || kind === 'blocking') {
      const command = JSON.parse(receipt.commands[0].id);
      if (kind === 'argv') command.run.args.push('--different');
      else command.blocking = false;
      receipt.commands[0].id = JSON.stringify(command);
    }
    if (kind === 'status') receipt.commands[0].status = 'fail';
    if (kind === 'source') receipt.sourceDigest = 'wrong';
    if (kind === 'base') receipt.comparisonBase = other;
    expect((await f.api.inspect()).acceptance).toEqual({ reusable: false });
    expect(await f.api.push({ pin })).toMatchObject({ ok: false, error: { category: 'receipt' } });
    expect(f.deps.runPrePushImpl).not.toHaveBeenCalled();
    expect(f.exec.mock.calls.some(([, args]) => args.includes('push'))).toBe(false);
    expect(mutationCount(f.remote)).toBe(0);
  });
});

describe('operator-attested independent retained artifact', () => {
  let f, dir, artifact, review, options;
  const save = () => {
    const bytes = JSON.stringify(artifact);
    fs.writeFileSync(review.artifactPath, bytes, { mode: 0o600 });
    review.artifactSha256 = crypto.createHash('sha256').update(bytes).digest('hex');
  };
  beforeEach(() => {
    f = fixture(); f.state.protectionError = 403; f.state.reviews = [];
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'source-review-test-'));
    review = { artifactPath: path.join(dir, 'review.json'), reviewerIdentity: 'independent-reviewer',
      reviewerSession: 'session-reviewer', operatorSession: 'session-owner', authorSession: 'session-author' };
    artifact = { version: 1, policy: 'local-independent-v1', status: 'terminal', disposition: 'approve',
      report: 'Independent terminal review: source identity and adverse boundaries examined; approved.',
      repo: pin.repo, head, tree, baseOid: base, fingerprint: fp, runId: 'run',
      reviewerIdentity: review.reviewerIdentity, reviewerSession: review.reviewerSession,
      operatorIdentity: 'owner', operatorSession: review.operatorSession,
      authorIdentity: 'owner', authorSession: review.authorSession };
    save();
    options = { pin, number: 4, reviewPolicy: 'local-independent-v1', localReview: review,
      operatorAcknowledgment: { ...ack, session: review.operatorSession, authorSession: review.authorSession,
        remotePolicyAssurance: 'no-required-github-approvals-or-codeowners', policyObservedAt: 100 } };
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));
  test('explicit policy accepts bound retained artifact and reports operator-only enforcement', async () => {
    expect(await f.api.merge(options)).toMatchObject({ ok: true, enforcement: 'operator-only',
      reviewPolicy: 'local-independent-v1', releaseHandoffBlocked: false });
    expect(fs.existsSync(review.artifactPath)).toBe(true);
  });
  test('artifact alone never selects attested review implicitly', async () => {
    delete options.reviewPolicy;
    expect(await f.api.merge(options)).toMatchObject({ ok: false, error: { category: 'review' } });
  });
  test.each(['required_status_checks', 'required_pull_request_reviews'])('partial policy preserves known requirements when %s is absent', async missing => {
    delete f.state.protectionError;
    f.state.protection.enforce_admins.enabled = false;
    delete f.state.protection[missing];
    options.operatorAcknowledgment.requiredChecks = [];
    const inspected = await f.api.inspect();
    expect(inspected.protection.rules).toEqual(f.state.protection);
    expect(f.remote.mock.calls.some(([call]) => call.endpoint.includes('/rules/branches/'))).toBe(true);
    expect(await f.api.merge(options)).toMatchObject({ ok: false });
    expect(mutationCount(f.remote)).toBe(0);
  });
  test.each(['head', 'tree', 'baseOid', 'repo', 'fingerprint', 'runId', 'reviewerIdentity', 'reviewerSession',
    'operatorIdentity', 'operatorSession', 'authorIdentity', 'authorSession', 'status', 'disposition', 'report'])
  ('artifact %s must match exact terminal independent evidence', async field => {
    artifact[field] = field === 'report' ? '' : 'wrong'; save();
    expect(await f.api.merge(options)).toMatchObject({ ok: false, error: { category: 'review' } });
    expect(mutationCount(f.remote)).toBe(0);
  });
  test.each(['reviewerIdentity', 'reviewerSession'])('self %s is refused even with matching artifact hash', async field => {
    review[field] = field === 'reviewerIdentity' ? 'owner' : 'session-owner';
    artifact[field] = review[field]; save();
    expect(await f.api.merge(options)).toMatchObject({ ok: false, error: { category: 'review' } });
  });
  test.each(['hash', 'public', 'symlink', 'oversize', 'foreign-owner'])('unsafe artifact %s is refused', async kind => {
    if (kind === 'hash') review.artifactSha256 = '0'.repeat(64);
    if (kind === 'public') fs.chmodSync(review.artifactPath, 0o644);
    if (kind === 'symlink') {
      fs.renameSync(review.artifactPath, path.join(dir, 'real.json'));
      fs.symlinkSync(path.join(dir, 'real.json'), review.artifactPath);
    }
    if (kind === 'oversize') { artifact.report = 'x'.repeat(65537); save(); }
    if (kind === 'foreign-owner') f.api = createSourceDelivery({ ...f.deps, getUidImpl: () => process.getuid() + 1 });
    expect(await f.api.merge(options)).toMatchObject({ ok: false, error: { category: 'review' } });
  });
  test('replacement with identical bytes between verification and mutation is refused', async () => {
    const original = f.remote.getMockImplementation();
    f.remote.mockImplementation(async call => {
      if (call.endpoint.includes('/statuses?')) {
        fs.renameSync(review.artifactPath, path.join(dir, 'retained-original.json'));
        save();
      }
      return original(call);
    });
    expect(await f.api.merge(options)).toMatchObject({ ok: false, error: { category: 'review' } });
    expect(mutationCount(f.remote)).toBe(0);
  });
  test('caller mutation cannot replace captured reviewer identity mid-operation', async () => {
    const original = f.remote.getMockImplementation();
    f.remote.mockImplementation(async call => {
      if (call.endpoint.includes('/statuses?')) {
        review.reviewerIdentity = 'replacement-reviewer'; artifact.reviewerIdentity = review.reviewerIdentity; save();
      }
      return original(call);
    });
    expect(await f.api.merge(options)).toMatchObject({ ok: false, error: { category: 'review' } });
  });
  test.each(['configured-approval', 'codeowners', 'ruleset', 'changes-requested', 'checks-unknown', 'stale-assurance',
    'missing-assurance', 'stale-receipt', 'advanced-base'])('attestation never bypasses %s', async kind => {
    if (kind === 'configured-approval' || kind === 'codeowners' || kind === 'ruleset') {
      delete f.state.protectionError;
      f.state.protection.required_pull_request_reviews = { required_approving_review_count: kind === 'configured-approval' ? 1 : 0,
        require_code_owner_reviews: kind === 'codeowners' };
      if (kind === 'ruleset') f.state.branchRules = [{ type: 'pull_request', parameters: {
        required_approving_review_count: 1, require_code_owner_reviews: false } }];
    }
    if (kind === 'changes-requested') f.state.reviews = [{ id: 1, state: 'CHANGES_REQUESTED', user: { login: 'reviewer', type: 'User' } }];
    if (kind === 'checks-unknown') f.state.checksError = true;
    if (kind === 'stale-assurance') options.operatorAcknowledgment.policyObservedAt = -300001;
    if (kind === 'missing-assurance') delete options.operatorAcknowledgment.remotePolicyAssurance;
    if (kind === 'stale-receipt') f.deps.reusableReceiptImpl.mockReturnValue(false);
    if (kind === 'advanced-base') { f.state.base = other; options.pin = { ...pin, baseOid: other }; }
    expect((await f.api.merge(options)).ok).toBe(false);
    expect(mutationCount(f.remote)).toBe(0);
  });
  test('accessible explicit zero remote review requirements allow local policy only with owner acknowledgment', async () => {
    delete f.state.protectionError;
    f.state.protection.required_pull_request_reviews = { required_approving_review_count: 0, require_code_owner_reviews: false };
    expect(await f.api.merge(options)).toMatchObject({ ok: true, enforcement: 'operator-only' });
  });
  test('ruleset CODEOWNERS and last-push approval remain mandatory', async () => {
    delete f.state.protectionError;
    f.state.protection.required_pull_request_reviews = null;
    f.state.branchRules = [{ type: 'pull_request', parameters: {
      required_approving_review_count: 0, require_code_owner_review: true } }];
    expect((await f.api.merge(options)).ok).toBe(false);
    f.state.branchRules[0].parameters.require_code_owner_review = false;
    f.state.branchRules[0].parameters.require_last_push_approval = true;
    expect((await f.api.merge(options)).ok).toBe(false);
    f.state.branchRules[0].parameters.require_last_push_approval = false;
    expect(await f.api.merge(options)).toMatchObject({ ok: true, enforcement: 'operator-only' });
  });
});

describe('source delivery bounded lifecycle', () => {
  test('inspect is read-only and reports exact reusable state', async () => {
    const f = fixture();
    const result = await f.api.inspect();
    expect(result).toMatchObject({ ok: true, pin, acceptance: { candidateTree: tree }, protection: { state: 'configured' } });
    expect(f.exec.mock.calls.every(([, args]) => !['push', 'fetch'].includes(args[0]))).toBe(true);
    expect(mutationCount(f.remote)).toBe(0);
  });
  test('explicit admin evidence selection is exact, typed, and never reads the full receipt', async () => {
    const f = fixture();
    const evidenceId = 'a'.repeat(64), anchorId = 'b'.repeat(64);
    const unlock = jest.fn();
    const store = { lock: jest.fn(options => { expect(options).toEqual({ reclaim: false }); return unlock; }),
      read: jest.fn(() => { throw new Error('admin selection must not read the full receipt'); }) };
    const candidate = { ...f.deps.captureCandidateImpl(), head };
    f.deps.captureCandidateImpl.mockReturnValue(candidate);
    f.deps.receiptStoreImpl = () => store;
    f.deps.verifyAdminAcceptanceImpl = jest.fn(() => {
      const release = store.lock({ reclaim: false });
      try { return { valid: true, verifiedCandidate: candidate, anchor: { anchorId }, evidence: { evidenceId, anchorId,
        validationRunId: '01234567-89ab-4cde-8f01-23456789abcd', acceptanceClass: 'release-reservation-v1',
        head, tree, comparisonBase: base, fingerprint: fp } }; } finally { release(); }
    });
    f.api = createSourceDelivery(f.deps);
    const result = await f.api.inspect({ adminEvidence: evidenceId });
    expect(result.acceptance).toEqual({ runId: '01234567-89ab-4cde-8f01-23456789abcd', fingerprint: fp,
      candidateTree: tree, comparisonBase: base, policy: 'release-reservation-v1', receiptId: evidenceId });
    expect(store.read).not.toHaveBeenCalled();
    expect(store.lock).toHaveBeenCalledTimes(1);
    expect(unlock).toHaveBeenCalledTimes(1);
    expect(f.remote.mock.calls.some(([request]) => request.method && request.method !== 'GET')).toBe(false);
    expect(mutationCount(f.remote)).toBe(0);
    expect(await f.api.inspect({ adminEvidence: 'invalid' })).toMatchObject({ ok: false, error: { category: 'receipt' } });
  });
  test.each([403, 404, 500])('protection status %s is not enforcement success', async status => {
    const f = fixture(); f.state.protectionError = status;
    expect((await f.api.inspect()).protection.state).toBe(status === 403 ? 'unavailable-403' : 'unknown');
    expect(await f.api.merge({ pin, number: 4 })).toMatchObject({ ok: false, error: { category: 'protection' } });
    expect(mutationCount(f.remote)).toBe(0);
  });
  test('validate waits for terminal coordinator and checks reusable receipt', async () => {
    const f = fixture(); let finish;
    f.deps.ensureFullGateImpl.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
    const pending = f.api.validate({ force: true });
    expect(f.deps.reusableReceiptImpl).not.toHaveBeenCalled();
    expect(await f.api.validate()).toMatchObject({ ok: false, error: { category: 'concurrent' } });
    finish(f.gateResult);
    expect(await pending).toMatchObject({ ok: true });
    expect(f.deps.ensureFullGateImpl).toHaveBeenCalledWith({ cwd: f.deps.cwd, force: true, signal: undefined });
  });
  test.each(['receipt', 'tree', 'fingerprint', 'runId', 'success'])('validate refuses adverse %s', async field => {
    const f = fixture();
    if (field === 'receipt') f.state.receipt = false;
    else if (field === 'tree') f.gateResult.candidateTree = other;
    else f.gateResult[field] = 'wrong';
    expect(await f.api.validate()).toMatchObject({ ok: false, error: { category: 'receipt' } });
  });
  test.each(['head', 'tree', 'base'])('stale %s blocks source mutation', async field => {
    const f = fixture(); f.state[field] = other;
    expect((await f.api.push({ pin })).ok).toBe(false);
    expect(f.deps.runPrePushImpl).not.toHaveBeenCalled();
    expect(f.exec.mock.calls.some(([, args]) => args[0] === 'push')).toBe(false);
  });
  test('push runs actual Git hook context once and verifies witness', async () => {
    const f = fixture(); f.state.remoteHead = null;
    const res = await f.api.push({ pin });
    expect(res).toMatchObject({ ok: true, pushed: true });
    expect(f.deps.runPrePushImpl).toHaveBeenCalledWith(expect.objectContaining({ cwd: f.deps.cwd,
      input: `refs/heads/topic ${head} refs/heads/topic ${'0'.repeat(40)}\n` }));
  });
  test('push handles true noop observed before intent as explicit upToDate and mutated false', async () => {
    const f = fixture(); f.state.remoteHead = head;
    const result = await f.api.push({ pin });
    expect(result).toMatchObject({ ok: true, pushed: false, upToDate: true, mutated: false, pin });
    expect(f.deps.runPrePushImpl).not.toHaveBeenCalled();
    expect(f.exec.mock.calls.some(([, args]) => args.includes('push'))).toBe(false);
  });
  test('positive noop with afterOperation explicitly refuses rather than ignoring successor', async () => {
    const f = fixture(); f.state.remoteHead = head;
    const result = await f.api.push({ pin, afterOperationId: 'e'.repeat(32) });
    expect(result).toMatchObject({ ok: false, error: { category: 'push' } });
    expect(f.deps.runPrePushImpl).not.toHaveBeenCalled();
  });
  test('positive noop refuses if repository hook is missing', async () => {
    const f = fixture(); f.state.remoteHead = head;
    f.deps.verifyInstalledRepositoryHookImpl = jest.fn(() => {
      const err = new Error('Repository hook missing');
      err.sourceCategory = 'local-state';
      throw err;
    });
    f.api = createSourceDelivery(f.deps);
    const result = await f.api.push({ pin });
    expect(result).toMatchObject({ ok: false, error: { category: 'local-state' } });
    expect(f.deps.runPrePushImpl).not.toHaveBeenCalled();
  });
  test('push refuses missing or disabled repository hook before mutation', async () => {
    const f = fixture(); f.state.remoteHead = null;
    f.deps.verifyInstalledRepositoryHookImpl = jest.fn(() => {
      const err = new Error('Repository hook missing');
      err.sourceCategory = 'local-state';
      throw err;
    });
    f.api = createSourceDelivery(f.deps);
    const result = await f.api.push({ pin });
    expect(result).toMatchObject({ ok: false, error: { category: 'local-state' } });
    expect(f.deps.runPrePushImpl).not.toHaveBeenCalled();
  });
  test('push fails if hook finishes without writing witness (race to noop / unverified)', async () => {
    const f = fixture(); f.state.remoteHead = null;
    f.deps.verifyHookWitnessImpl = jest.fn(() => {
      const err = new Error('Witness missing');
      err.sourceCategory = 'push';
      throw err;
    });
    f.api = createSourceDelivery(f.deps);
    const result = await f.api.push({ pin });
    expect(result).toMatchObject({ ok: false, error: { category: 'push' } });
  });
  test('existing PR with afterOperation explicitly refuses rather than ignoring successor', async () => {
    const f = fixture(); f.state.existing = [{ number: 4 }];
    const normal = await f.api.pr({ pin, title: 'Safe', body: 'Safe' });
    expect(normal).toMatchObject({ ok: true, number: 4, created: false });
    const successor = await f.api.pr({ pin, title: 'Safe', body: 'Safe', afterOperationId: 'e'.repeat(32) });
    expect(successor).toMatchObject({ ok: false, error: { category: 'pr' } });
  });
  test('preserves normalized design assertion across factory, capture and command', async () => {
    const f = fixture();
    const captureCandidateImpl = jest.fn(() => ({ ...f.gateResult.verifiedCandidate }));
    const api = createSourceDelivery({ ...f.deps, designReviewed: true, captureCandidateImpl });
    await api.inspect();
    expect(captureCandidateImpl).toHaveBeenCalledWith(expect.objectContaining({ env: { DESIGN_REVIEWED: '1' } }));
  });
  test('enforces capture budgets: normal push <= 4 incl hook, PR <= 2, merge <= 2', async () => {
    // PR
    const fPr = fixture();
    let prCaptures = 0;
    fPr.deps.captureCandidateImpl = jest.fn(() => {
      prCaptures++;
      return { ...fPr.gateResult.verifiedCandidate };
    });
    fPr.api = createSourceDelivery(fPr.deps);
    const prResult = await fPr.api.pr({ pin, title: 'PR title', body: 'PR body' });
    expect(prResult.ok).toBe(true);
    expect(prCaptures).toBeLessThanOrEqual(2);

    // Merge
    const fMerge = fixture();
    let mergeCaptures = 0;
    fMerge.deps.captureCandidateImpl = jest.fn(() => {
      mergeCaptures++;
      return { ...fMerge.gateResult.verifiedCandidate };
    });
    fMerge.api = createSourceDelivery(fMerge.deps);
    const mergeResult = await fMerge.api.merge({ pin, number: 4 });
    expect(mergeResult.ok).toBe(true);
    expect(mergeCaptures).toBeLessThanOrEqual(2);

    // Push
    const fPush = fixture();
    fPush.state.remoteHead = null;
    let pushCaptures = 0;
    fPush.deps.captureCandidateImpl = jest.fn(() => {
      pushCaptures++;
      return { ...fPush.gateResult.verifiedCandidate };
    });
    fPush.deps.runPrePushImpl = jest.fn(async () => {
      pushCaptures += 2;
      return { ok: true, tree, gate: fPush.gateResult };
    });
    fPush.api = createSourceDelivery(fPush.deps);
    const pushResult = await fPush.api.push({ pin });
    expect(pushResult.ok).toBe(true);
    expect(pushCaptures).toBeLessThanOrEqual(4);
  });
  test('remote lookup failure is not mistaken for absent branch', async () => {
    const f = fixture(); f.state.lsError = true;
    expect(JSON.stringify(await f.api.push({ pin }))).not.toContain(secret);
    expect(f.deps.captureCandidateImpl).not.toHaveBeenCalled();
    expect(f.deps.runPrePushImpl).not.toHaveBeenCalled();
  });
  test('outgoing context failure blocks push', async () => {
    const f = fixture(); f.state.remoteHead = null;
    f.deps.runPrePushImpl.mockRejectedValue(new Error(secret));
    expect((await f.api.push({ pin })).ok).toBe(false);
    expect(f.exec.mock.calls.some(([, args]) => args[0] === 'push')).toBe(false);
  });
  test('candidate and remote changes during gate are refused', async () => {
    const f = fixture(); f.state.remoteHead = null;
    f.deps.runPrePushImpl.mockImplementation(async () => { f.state.remoteHead = other; return { ok: true, tree, gate: f.gateResult }; });
    expect(await f.api.push({ pin })).toMatchObject({ ok: false, error: { category: 'concurrent' } });
  });
  test.each([false, true])('PR body uses POST fields without temporary files or command interpolation after failure=%s', async failed => {
    const f = fixture(); f.state.prError = failed;
    const body = '$(touch /NEVER)\n```\n--admin\nSECRET body';
    const result = await f.api.pr({ pin, title: 'Safe title', body });
    expect(result.ok).toBe(!failed);
    expect(f.state.body).toBe(body);
    expect(f.state.bodyPath).toBeUndefined();
    expect(f.exec.mock.calls.every(([, args]) => !args.includes(body))).toBe(true);
    expect(JSON.stringify(result)).not.toContain(secret);
  });
  test('PR query error never falls through into duplicate creation', async () => {
    const f = fixture(); f.state.remoteError = true;
    expect((await f.api.pr({ pin, title: 'Title', body: '' })).ok).toBe(false);
    expect(f.state.created).toBe(false);
  });
  test('merge validates exact review, required checks and expected-head, verifies result', async () => {
    const f = fixture();
    expect(await f.api.merge({ pin, number: 4 })).toMatchObject({ ok: true, merged: true,
      mergedCommit: merged, mergedTree: tree, releaseHandoffBlocked: false, enforcement: 'server' });
    expect(mutationCount(f.remote)).toBe(1);
  });
  test.each(['self', 'stale', 'changes', 'missing'])('independent %s review cannot be assumed', async mode => {
    const f = fixture();
    if (mode === 'self') f.state.reviews[0].user.login = 'owner';
    if (mode === 'stale') f.state.reviews[0].commit_id = other;
    if (mode === 'changes') f.state.reviews[0].state = 'CHANGES_REQUESTED';
    if (mode === 'missing') f.state.reviews = [];
    expect(await f.api.merge({ pin, number: 4, operatorAcknowledgment: ack })).toMatchObject({ ok: false, error: { category: 'review' } });
    expect(mutationCount(f.remote)).toBe(0);
  });
  test.each(['missing', 'inaccessible', 'pending', 'failed', 'unknown'])('checks %s fail closed', async mode => {
    const f = fixture();
    if (mode === 'missing') f.state.runs = [];
    if (mode === 'inaccessible') f.state.checksError = true;
    if (mode === 'pending') f.state.runs[0].status = 'queued';
    if (mode === 'failed') f.state.runs[0].conclusion = 'failure';
    if (mode === 'unknown') f.state.runs[0].conclusion = null;
    const result = await f.api.merge({ pin, number: 4, operatorAcknowledgment: ack });
    expect(result.ok).toBe(false);
    expect(result.error.category).toMatch(/^checks-/);
    expect(mutationCount(f.remote)).toBe(0);
  });
  test('operator-only acknowledgment is pinned and never replaces review or inaccessible checks', async () => {
    const f = fixture(); f.state.protectionError = 403;
    expect(await f.api.merge({ pin, number: 4, operatorAcknowledgment: { ...ack, head: other } }))
      .toMatchObject({ ok: false, error: { category: 'protection' } });
    expect(await f.api.merge({ pin, number: 4, operatorAcknowledgment: ack }))
      .toMatchObject({ ok: true, enforcement: 'operator-only', releaseHandoffBlocked: false });
  });
  test.each(['parent', 'resultTree', 'postError'])('merge result %s blocks release handoff', async field => {
    const f = fixture(); f.state[field] = field === 'postError' ? true : other;
    expect(await f.api.merge({ pin, number: 4 })).toMatchObject({ ok: true, merged: true, releaseHandoffBlocked: true });
  });
  test('stale receipt blocks merge', async () => {
    const f = fixture(); f.state.receipt = false;
    expect(await f.api.merge({ pin, number: 4 })).toMatchObject({ ok: false, error: { category: 'receipt' } });
    expect(mutationCount(f.remote)).toBe(0);
  });
  test('present but nonreusable receipt is not accepted', async () => {
    const f = fixture(); f.deps.reusableReceiptImpl.mockReturnValue(false);
    expect(await f.api.merge({ pin, number: 4 })).toMatchObject({ ok: false, error: { category: 'receipt' } });
    expect(mutationCount(f.remote)).toBe(0);
  });
  test.each(['push', 'pr', 'merge'])('%s rejects locally reusable receipt against advanced live base before mutation', async method => {
    const f = fixture();
    f.state.base = other;
    const advancedPin = { ...pin, baseOid: other };
    expect(await f.api[method]({ pin: advancedPin, number: 4, title: 'Title', body: '' }))
      .toMatchObject({ ok: false, error: { category: 'base' } });
    expect(f.deps.reusableReceiptImpl).toHaveBeenCalled();
    expect(f.deps.runPrePushImpl).not.toHaveBeenCalled();
    expect(mutationCount(f.remote)).toBe(0);
    expect(f.exec.mock.calls.some(([binary, args]) => binary.endsWith('/gh') || args.includes('push'))).toBe(false);
  });
  test.each(['push', 'pr', 'merge'])('%s rejects receipt/candidate comparison base mismatch', async method => {
    const f = fixture();
    f.deps.captureCandidateImpl.mockReturnValue({ candidateTree: tree, fingerprint: 'fingerprint', comparisonBase: other });
    expect(await f.api[method]({ pin, number: 4, title: 'Title', body: '' }))
      .toMatchObject({ ok: false, error: { category: 'receipt' } });
    expect(mutationCount(f.remote)).toBe(0);
  });
  test.each(['inspect', 'push', 'pr', 'merge'])('%s rejects unsupported alternate base', async method => {
    const f = fixture();
    const alternate = { ...pin, base: 'develop' };
    const options = method === 'inspect' ? { base: 'develop' } : { pin: alternate, number: 4, title: 'Title', body: '' };
    expect(await f.api[method](options)).toMatchObject({ ok: false, error: { category: 'base' } });
    expect(f.remote).not.toHaveBeenCalled();
    expect(f.deps.runPrePushImpl).not.toHaveBeenCalled();
  });
  test('default gh runner recognizes only numeric API failure status without child text', async () => {
    const f = fixture();
    const exec = (binary, args, options) => {
      if (binary.endsWith('/git')) return f.exec(binary, args, options);
      expect(options.shell).toBe(false);
      expect(options.stdio).toEqual(['pipe', 'pipe', 'pipe']);
      expect(args.slice(0, 5)).toEqual(['api', '--hostname', 'github.com', '--method', 'GET']);
      if (args[5].endsWith('/protection')) {
        throw Object.assign(new Error(secret), { stdout: '{"status":"403","message":"private arbitrary text"}' });
      }
      return JSON.stringify({ object: { sha: base } });
    };
    const api = createSourceDelivery({ ...f.deps, remote: undefined, execFileSyncImpl: exec,
      commandImpl: { ...f.deps.commandImpl, gh: async args => exec('/usr/bin/gh', args, { shell: false, stdio: ['pipe', 'pipe', 'pipe'] }) } });
    const result = await api.inspect();
    expect(result).toMatchObject({ ok: true, protection: { state: 'unavailable-403' } });
    expect(JSON.stringify(result)).not.toContain('private arbitrary text');
  });
  test('ruleset required checks and review counts cannot be omitted', async () => {
    const f = fixture();
    f.state.branchRules = [{ type: 'required_status_checks', parameters: {
      required_status_checks: [{ context: 'other-check', integration_id: 9 }] } }];
    expect(await f.api.merge({ pin, number: 4 })).toMatchObject({ ok: false, error: { category: 'checks-unknown' } });
    f.state.branchRules = [{ type: 'pull_request', parameters: { required_approving_review_count: 2 } }];
    expect(await f.api.merge({ pin, number: 4 })).toMatchObject({ ok: false, error: { category: 'review' } });
    expect(mutationCount(f.remote)).toBe(0);
  });
  test('inaccessible ruleset cannot advertise server enforcement or waive known checks', async () => {
    const f = fixture(); f.state.rulesError = true;
    expect((await f.api.inspect()).protection.state).toBe('unknown');
    expect(await f.api.merge({ pin, number: 4 })).toMatchObject({ ok: false, error: { category: 'protection' } });
    f.state.runs = [];
    expect(await f.api.merge({ pin, number: 4, operatorAcknowledgment: { ...ack, requiredChecks: [] } }))
      .toMatchObject({ ok: false, error: { category: 'checks-unknown' } });
  });
  test('outside commenter approval is not authorized independent review', async () => {
    const f = fixture(); f.state.reviewPermission = 'read';
    expect(await f.api.merge({ pin, number: 4 })).toMatchObject({ ok: false, error: { category: 'review' } });
  });
  test('owner assertion permits explicitly absent checks, but never inaccessible checks', async () => {
    const f = fixture(); f.state.protectionError = 403; f.state.runs = [];
    f.state.checksError = true;
    const options = { pin, number: 4, operatorAcknowledgment: { ...ack, requiredChecks: [] } };
    expect(await f.api.merge(options)).toMatchObject({ ok: false, error: { category: 'checks-unknown' } });
    f.state.checksError = false;
    expect(await f.api.merge(options)).toMatchObject({ ok: true, enforcement: 'operator-only' });
  });
  test('PR head moved remotely cannot be merged against stale acceptance', async () => {
    const f = fixture(); f.state.remoteHead = other;
    expect(await f.api.merge({ pin, number: 4 })).toMatchObject({ ok: false, error: { category: 'head' } });
    expect(mutationCount(f.remote)).toBe(0);
  });
  test.each(['inspect', 'validate', 'push', 'pr', 'merge'])('%s exceptions are fixed secret-free results', async method => {
    const f = fixture(); f.state.execError = true;
    f.deps.ensureFullGateImpl.mockRejectedValue(new Error(secret));
    const result = await f.api[method]({ pin, number: 4, title: 'x', body: '' });
    expect(result.ok).toBe(false);
    expect(JSON.stringify(result)).not.toContain(secret);
    expect(Object.keys(result.error).sort()).toEqual(['category', 'message']);
  });
});

describe('source evidence helpers', () => {
  test.each(['https://evil.example/owner/repo.git', 'https://credential@github.com/owner/repo', 'owner/repo'])('rejects unpinned host/credential URL %s', url => {
    expect(() => repository(url)).toThrow();
  });
  test('latest decisive review is independent and bound to exact head', () => {
    const user = { login: 'reviewer', type: 'User' };
    expect(reviewSatisfied([{ id: 2, user, state: 'DISMISSED' },
      { id: 1, user, state: 'APPROVED', commit_id: head }], pin, 'owner')).toBe(false);
  });
  test('old successful rerun cannot hide newer failed check or status', () => {
    expect(() => checksSatisfied([
      { id: 2, name: 'gate', status: 'completed', conclusion: 'failure' },
      { id: 1, name: 'gate', status: 'completed', conclusion: 'success' }
    ], [], ['gate'])).toThrow();
    expect(() => checksSatisfied([{ name: 'gate', status: 'completed', conclusion: 'success' }],
      [{ id: 1, context: 'gate', state: 'error' }], ['gate'])).toThrow();
  });
});

describe('release-reservation-v2 source operation fencing', () => {
  const evidenceId = '9'.repeat(64);
  const validationRunId = '12345678-1234-4234-8234-123456789abc';
  const v2Class = 'release-reservation-v2';

  function prepareV2({ observerImpl } = {}) {
    const f = fixture();
    const adminStore = require('../scripts/delivery/admin-store');
    const closeoutStore = require('../scripts/delivery/project-closeout-store');
    const reservationStore = require('../scripts/delivery/release-reservation-v2-store');
    const candidateInputs = require('../scripts/local-ci/candidate-inputs');
    jest.spyOn(candidateInputs, 'git').mockReturnValue(`${path.dirname(f.deps.cwd)}\n`);
    jest.spyOn(adminStore, 'createAdminStore').mockReturnValue({ hasEvidence: () => false });
    jest.spyOn(closeoutStore, 'createProjectCloseoutStore').mockReturnValue({ hasEvidence: () => false });
    jest.spyOn(reservationStore, 'createReleaseReservationV2Store').mockReturnValue({ hasEvidence: id => id === evidenceId });
    const receipt = { runId: 'unchanged-full-receipt', fingerprint: fp, candidateTree: tree, comparisonBase: base };
    const receiptRead = jest.fn(() => receipt);
    f.deps.receiptStoreImpl = jest.fn(() => ({ read: receiptRead }));
    f.deps.verifyReleaseReservationV2Impl = jest.fn(({ candidate, evidenceId: id }) => ({
      valid: true, authority: false, verifiedCandidate: candidate,
      evidence: { evidenceId: id, acceptanceClass: v2Class, kind: `${v2Class}-evidence`,
        validationRunId, head: candidate.head, tree: candidate.candidateTree,
        comparisonBase: candidate.comparisonBase, fingerprint: candidate.fingerprint }
    }));
    const observe = observerImpl || jest.fn(async options => {
      const operationId = options.inFlight.operationId;
      const journal = f.deps.createSourceJournalImpl({ cwd: f.deps.cwd, fsImpl: fs, operationId });
      const record = journal.read(operationId);
      const status = journal.status().find(item => item.operationId === operationId);
      expect(options.inFlight).toEqual({ operationId, evidenceId });
      expect(options.operationKind).toMatch(/^(push|pr|merge)$/);
      expect(status.coordinationState).toBe('current');
      expect(record.phases.some(item => item.phase === 'intent')).toBe(false);
      expect(record.acceptanceIdentity).toEqual({ runId: validationRunId, fingerprint: fp,
        candidateTree: tree, comparisonBase: base, policy: v2Class, receiptId: evidenceId });
    });
    f.deps.checkReleaseReservationV2OperationImpl = observe;
    f.api = createSourceDelivery(f.deps);
    return { f, observe, receiptRead };
  }

  function mergeOptions(f) {
    if (f.v2MergeOptions) return f.v2MergeOptions;
    const fAck = { ...pin, owner: 'owner', session: 'operator-session', authorSession: 'author-session',
      acknowledged: true, requiredChecks: ['gate'] };
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'reservation-source-review-'));
    fs.chmodSync(directory, 0o700);
    journalRoots.push(directory);
    const review = { artifactPath: path.join(directory, 'review.json'), reviewerIdentity: 'independent-reviewer',
      reviewerSession: 'review-session', operatorSession: fAck.session, authorSession: fAck.authorSession };
    const bytes = JSON.stringify({ version: 1, policy: 'local-independent-v1', status: 'terminal',
      disposition: 'approve', report: 'Synthetic independent review of the exact reservation run.',
      repo: pin.repo, head, tree, baseOid: base, fingerprint: fp, runId: validationRunId,
      reviewerIdentity: review.reviewerIdentity, reviewerSession: review.reviewerSession,
      operatorIdentity: 'owner', operatorSession: review.operatorSession,
      authorIdentity: 'owner', authorSession: review.authorSession });
    fs.writeFileSync(review.artifactPath, bytes, { mode: 0o600, flag: 'wx' });
    review.artifactSha256 = crypto.createHash('sha256').update(bytes).digest('hex');
    f.v2MergeOptions = { pin, number: 4, adminEvidence: evidenceId, reviewPolicy: 'local-independent-v1',
      operatorAcknowledgment: fAck, localReview: review };
    return f.v2MergeOptions;
  }

  async function runOperation(f, kind) {
    if (kind === 'push') {
      f.state.remoteHead = null;
      const git = f.deps.commandImpl.git;
      f.deps.commandImpl.git = jest.fn(async args => {
        if (args.includes('push')) { f.state.pushEffects = (f.state.pushEffects || 0) + 1; f.state.remoteHead = head; return ''; }
        return git(args);
      });
      f.deps.verifyInstalledRepositoryHookImpl = jest.fn();
      f.deps.preparePrivateHookImpl = jest.fn(({ operationId, requestIdentity }) => ({
        hooksPath: '/private/test-hooks', witnessPath: '/private/test-witness',
        descriptor: { operationId, requestIdentity }, cleanup: jest.fn()
      }));
      f.deps.verifyHookWitnessImpl = jest.fn();
      return f.api.push({ pin, adminEvidence: evidenceId });
    }
    if (kind === 'pr') return f.api.pr({ pin, adminEvidence: evidenceId,
      title: 'Release candidate', body: 'Reviewed changes' });
    f.state.protection = { required_status_checks: { contexts: ['gate'] },
      required_pull_request_reviews: { required_approving_review_count: 0,
        require_code_owner_reviews: false }, enforce_admins: { enabled: true } };
    return f.api.merge(mergeOptions(f));
  }

  afterEach(() => jest.restoreAllMocks());

  test.each(['push', 'pr', 'merge'])('%s checks registered operation under its current lock before intent, then effects once', async kind => {
    const { f, observe, receiptRead } = prepareV2();
    const result = await runOperation(f, kind);
    expect(result.ok).toBe(true);
    expect(observe).toHaveBeenCalledTimes(1);
    expect(observe.mock.calls[0][0]).toMatchObject({ evidenceId, operationKind: kind,
      inFlight: { operationId: expect.stringMatching(/^[a-f0-9]{32}$/), evidenceId } });
    expect(f.deps.verifyReleaseReservationV2Impl.mock.calls.some(([args]) =>
      args.inFlight?.evidenceId === evidenceId && args.inFlight.operationId === observe.mock.calls[0][0].inFlight.operationId)).toBe(true);
    const expectedContext = kind === 'merge' ? {
      localReview: expect.any(Object), operatorAcknowledgment: expect.any(Object), author: 'owner'
    } : { operationKind: kind };
    expect(observe.mock.calls[0][0]).toMatchObject(expectedContext);
    expect({ push: f.state.pushEffects || 0, pr: f.remote.mock.calls.filter(([request]) =>
      request.endpoint === 'repos/owner/repo/pulls' && request.method === 'POST').length,
    merge: mutationCount(f.remote) }).toEqual({
      push: kind === 'push' ? 1 : 0, pr: kind === 'pr' ? 1 : 0, merge: kind === 'merge' ? 1 : 0
    });
    expect(receiptRead).toHaveBeenCalledTimes(kind === 'push' ? 1 : 0);
  });

  test('a typed push without native acceptance stops before intent and transport', async () => {
    const { f, receiptRead } = prepareV2();
    receiptRead.mockReturnValue(null);
    expect(await runOperation(f, 'push')).toMatchObject({ ok: false });
    expect(receiptRead).toHaveBeenCalled();
    expect(f.deps.preparePrivateHookImpl).not.toHaveBeenCalled();
    expect(f.state.pushEffects).toBeUndefined();
  });

  test.each(['push', 'pr', 'merge'])('%s observer refusal is durably rejected before intent and mutation', async kind => {
    const observer = jest.fn(async options => {
      const journal = options && f.deps.createSourceJournalImpl({ cwd: f.deps.cwd,
        fsImpl: fs, operationId: options.inFlight.operationId });
      const record = journal.read(options.inFlight.operationId);
      expect(journal.status().find(item => item.operationId === options.inFlight.operationId).coordinationState)
        .toBe('current');
      expect(record.phases.some(item => item.phase === 'intent')).toBe(false);
      throw new Error('reservation observation refused');
    });
    const { f, receiptRead } = prepareV2({ observerImpl: observer });
    const result = await runOperation(f, kind);
    expect(result.ok).toBe(false);
    expect(observer).toHaveBeenCalledTimes(1);
    const status = f.deps.createSourceJournalImpl({ cwd: f.deps.cwd, fsImpl: fs }).status();
    const rejected = status.find(item => item.outcome === 'rejected');
    expect(rejected).toBeDefined();
    expect(rejected.phases.some(item => item.phase === 'intent')).toBe(false);
    expect(f.state.pushEffects || 0).toBe(0);
    expect(f.remote.mock.calls.filter(([request]) => request.method === 'POST')).toHaveLength(0);
    expect(mutationCount(f.remote)).toBe(0);
    expect(receiptRead).not.toHaveBeenCalled();
  });

  test('v2 rejects successor operations and GitHub-review-only merges before journaling', async () => {
    const { f, observe } = prepareV2();
    f.state.remoteHead = null;
    f.deps.verifyInstalledRepositoryHookImpl = jest.fn();
    expect(await f.api.push({ pin, adminEvidence: evidenceId, afterOperationId: 'a'.repeat(32) })).toMatchObject({ ok: false });
    expect(await f.api.pr({ pin, adminEvidence: evidenceId, afterOperationId: 'a'.repeat(32),
      title: 'Release candidate', body: '' })).toMatchObject({ ok: false });
    expect(await f.api.merge({ pin, number: 4, adminEvidence: evidenceId })).toMatchObject({ ok: false });
    expect(observe).not.toHaveBeenCalled();
    expect(f.remote.mock.calls.filter(([request]) => ['POST', 'PUT'].includes(request.method))).toHaveLength(0);
  });

  test('unknown v2 merge retains its current lock and cannot replay the mutation', async () => {
    const { f, observe } = prepareV2();
    f.state.protection = { required_status_checks: { contexts: ['gate'] },
      required_pull_request_reviews: { required_approving_review_count: 0,
        require_code_owner_reviews: false }, enforce_admins: { enabled: true } };
    const remoteImpl = f.remote.getMockImplementation();
    f.remote.mockImplementation(async request => {
      if (request.endpoint.endsWith('/merge') && request.method === 'PUT') {
        f.state.unknownMergeEffects = (f.state.unknownMergeEffects || 0) + 1;
        throw new Error(secret);
      }
      return remoteImpl(request);
    });
    const options = mergeOptions(f);
    const first = await f.api.merge(options);
    expect(first).toMatchObject({ ok: false, outcome: 'unknown', lockState: 'retained' });
    const status = f.deps.createSourceJournalImpl({ cwd: f.deps.cwd, fsImpl: fs }).status();
    expect(status).toContainEqual(expect.objectContaining({ outcome: 'unknown', coordinationState: 'current' }));
    const second = await f.api.merge(options);
    expect(second.ok).toBe(false);
    expect(f.state.unknownMergeEffects).toBe(1);
    expect(observe).toHaveBeenCalledTimes(1);
  });
});
